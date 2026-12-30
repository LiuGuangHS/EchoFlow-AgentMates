// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
// Background memory consolidation. Fires the /dream prompt as a forked
// subagent when time-gate passes AND enough sessions have accumulated.
//
// Gate order (cheapest first):
//   1. Time: hours since lastConsolidatedAt >= minHours
//   2. Sessions: enough candidate files before reading transcript contents
//   3. Lock: establish the scan boundary, then verify eligible transcripts
//
// State is closure-scoped inside initAutoDream() rather than module-level
// (tests call initAutoDream() in beforeEach for a fresh closure).

import { realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { REPLHookContext } from '../../utils/hooks/postSamplingHooks.js'
import {
  createCacheSafeParams,
  runForkedAgent,
} from '../../utils/forkedAgent.js'
import {
  createUserMessage,
  createMemorySavedMessage,
} from '../../utils/messages.js'
import type { Message } from '../../types/message.js'
import { logForDebugging } from '../../utils/debug.js'
import type { ToolUseContext } from '../../Tool.js'
import { logEvent } from '../analytics/index.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { isAutoMemoryEnabled, getAutoMemPath } from '../../memdir/paths.js'
import { collectMemoryMarkdown } from '../../memdir/memoryScan.js'
import { ENTRYPOINT_NAME } from '../../memdir/memdir.js'
import { createChildAbortController } from '../../utils/abortController.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { readSessionArchiveSnapshot } from '../../utils/sessionArchiveStore.js'
import { settingsChangeDetector } from '../../utils/settings/changeDetector.js'
import { isAutoDreamEnabled } from './config.js'
import { getProjectDir } from '../../utils/sessionStorage.js'
import {
  getOriginalCwd,
  getProjectRoot,
  getKairosActive,
  getIsRemoteMode,
  getSessionId,
} from '../../bootstrap/state.js'
import { memoryForkTools } from '../extractMemories/extractMemories.js'
import { MemoryWriteLog } from '../extractMemories/memoryWrites.js'
import { buildConsolidationPrompt } from './consolidationPrompt.js'
import { type DreamSession, hasDreamCandidates, selectDreamSessions } from './dreamSessions.js'
import {
  readLastConsolidatedAt,
  tryAcquireConsolidationLock,
  rollbackConsolidationLock,
  completeConsolidationLock,
} from './consolidationLock.js'
import {
  registerDreamTask,
  addDreamTurn,
  completeDreamTask,
  failDreamTask,
  DreamTask,
} from '../../tasks/DreamTask/DreamTask.js'

// Scan throttle: when time-gate passes but session-gate doesn't, the lock
// mtime doesn't advance, so the time-gate keeps passing every turn.
const SESSION_SCAN_INTERVAL_MS = 10 * 60 * 1000

type AutoDreamConfig = {
  minHours: number
  minSessions: number
}

const DEFAULTS: AutoDreamConfig = {
  minHours: 24,
  minSessions: 5,
}

/**
 * Thresholds from tengu_onyx_plover. The enabled gate lives in config.ts
 * (isAutoDreamEnabled); this returns only the scheduling knobs. Defensive
 * per-field validation since GB cache can return stale wrong-type values.
 */
function getConfig(): AutoDreamConfig {
  const raw =
    getFeatureValue_CACHED_MAY_BE_STALE<Partial<AutoDreamConfig> | null>(
      'tengu_onyx_plover',
      null,
    )
  return {
    minHours:
      typeof raw?.minHours === 'number' &&
      Number.isFinite(raw.minHours) &&
      raw.minHours > 0
        ? raw.minHours
        : DEFAULTS.minHours,
    minSessions:
      typeof raw?.minSessions === 'number' &&
      Number.isFinite(raw.minSessions) &&
      raw.minSessions > 0
        ? raw.minSessions
        : DEFAULTS.minSessions,
  }
}

function isGateOpen(): boolean {
  if (getKairosActive()) return false // KAIROS mode uses disk-skill dream
  if (getIsRemoteMode()) return false
  if (!isAutoMemoryEnabled()) return false
  return isAutoDreamEnabled()
}

// A disable followed by a quick re-enable must retire this attempt even if
// both changes arrive during the same await, before a DreamTask exists.
function watchDreamSettings(controller: AbortController, force: boolean) {
  const { signal } = controller
  function enabled() {
    // Tool admission also calls this directly for settings cache updates
    // that do not produce a file watcher notification.
    if (!signal.aborted && !force && !isGateOpen()) controller.abort()
    return !signal.aborted
  }
  const unsubscribe = settingsChangeDetector.subscribe(enabled)
  signal.addEventListener('abort', unsubscribe, { once: true })
  return {
    enabled,
    // Task and lock settlement run first. Closing this private scope also
    // detaches createChildAbortController's link to the foreground turn.
    [Symbol.dispose]() {
      controller.abort()
    },
  }
}

// Ant-build-only test override. Bypasses enabled/time/session gates but NOT
// the lock (so repeated turns don't pile up dreams) or the memory-dir
// precondition. Still scans sessions so the prompt's session-hint is populated.
function isForced(): boolean {
  return false
}

type AppendSystemMessageFn = NonNullable<ToolUseContext['appendSystemMessage']>

let runner:
  | ((
      context: REPLHookContext,
      appendSystemMessage?: AppendSystemMessageFn,
    ) => Promise<void>)
  | null = null

/**
 * Call once at startup (from backgroundHousekeeping alongside
 * initExtractMemories), or per-test in beforeEach for a fresh closure.
 */
export function initAutoDream(): void {
  let lastSessionScanAt = 0
  let lastMemoryRoot: string | undefined

  runner = async function runAutoDream(context, appendSystemMessage) {
    const parent = context.toolUseContext.abortController
    if (parent.signal.aborted || context.toolUseContext.agentId) return
    const session = getSessionId()
    const project = getProjectRoot()
    const cfg = getConfig()
    const force = isForced()
    if (!force && !isGateOpen()) return
    const abortController = createChildAbortController(parent)
    const { signal } = abortController
    using settings = watchDreamSettings(abortController, force)

    // --- Time gate ---
    let lastAt: number
    let memoryRoot: string
    try {
      memoryRoot = getAutoMemPath()
      lastAt = await readLastConsolidatedAt()
    } catch (e: unknown) {
      logForDebugging(
        `[autoDream] readLastConsolidatedAt failed: ${(e as Error).message}`,
      )
      return
    }
    const hoursSince = (Date.now() - lastAt) / 3_600_000
    if (!settings.enabled() || (!force && hoursSince < cfg.minHours)) return
    const current = () => settings.enabled() && getSessionId() === session &&
      getProjectRoot() === project && getAutoMemPath() === memoryRoot

    // --- Scan throttle ---
    const sinceScanMs = Date.now() - lastSessionScanAt
    if (!force && lastMemoryRoot === memoryRoot && sinceScanMs < SESSION_SCAN_INTERVAL_MS) {
      logForDebugging(
        `[autoDream] scan throttle — time-gate passed but last scan was ${Math.round(sinceScanMs / 1000)}s ago`,
      )
      return
    }
    lastMemoryRoot = memoryRoot
    lastSessionScanAt = Date.now()

    // --- Session gate ---
    if (!force && !(await hasDreamCandidates(lastAt, cfg.minSessions, signal))) return
    if (!current()) return

    // --- Lock ---
    // Under force, skip acquire entirely — use the existing mtime so
    // kill's rollback is a no-op (rewinds to where it already is).
    // The lock file stays untouched; next non-force turn sees it as-is.
    let priorMtime: number | null
    if (force) {
      priorMtime = lastAt
    } else {
      try {
        priorMtime = await tryAcquireConsolidationLock(abortController, lastAt)
      } catch (e: unknown) {
        logForDebugging(
          `[autoDream] lock acquire failed: ${(e as Error).message}`,
        )
        return
      }
      if (priorMtime === null) return
    }

    const setAppState =
      context.toolUseContext.setAppStateForTasks ??
      context.toolUseContext.setAppState
    const selected = new Map<string, DreamSession>()
    const writes = new MemoryWriteLog('fork', selected)
    let taskId: string | undefined
    let completed = false
    try {
      if (!current()) return
      // Success records the lock's acquisition time. Enumerate *after* that
      // boundary so arrivals during preflight cannot fall between two scans.
      const sessions = await selectDreamSessions(priorMtime, signal)
      if (!current() || (!force && sessions.length < cfg.minSessions)) return
      const memories = await collectMemoryMarkdown(await realpath(memoryRoot), {
        limit: 200,
        signal,
      })
      // Files at the start of a long scan may already have changed.
      const configDir = getClaudeConfigHomeDir()
      const { revision } = readSessionArchiveSnapshot(configDir)
      for (const candidate of sessions) {
        if (signal.aborted) return
        if (await candidate.isCurrent()) selected.set(candidate.path, candidate)
      }
      if (!force && selected.size < cfg.minSessions) return
      // An earlier candidate may have been archived while checking later files.
      if (!current() || readSessionArchiveSnapshot(configDir).revision !== revision) return
      const prompt = buildConsolidationPrompt(memoryRoot, getProjectDir(getOriginalCwd()), '', {
        memories: memories.map(file => join(memoryRoot, file.relativePath)),
        transcripts: [...selected.keys()],
      })
      const tools = memoryForkTools(context.toolUseContext.options, memoryRoot, {
        current,
        writes,
        canReadTranscript: async path => selected.get(path)?.isCurrent().catch(() => false) ?? false,
      })
      taskId = registerDreamTask(setAppState, {
        sessionsReviewing: selected.size,
        priorMtime,
        abortController,
      })
      logEvent('tengu_auto_dream_fired', {
        hours_since: Math.round(hoursSince),
        sessions_since: selected.size,
      })

      const result = await runForkedAgent({
        promptMessages: [createUserMessage({ content: prompt })],
        cacheSafeParams: createCacheSafeParams(context),
        canUseTool: tools.canUseTool,
        querySource: 'auto_dream',
        forkLabel: 'auto_dream',
        skipTranscript: true,
        overrides: { ...tools.overrides, abortController },
        onMessage: writes.watchFork(context.messages, signal, makeDreamProgressWatcher(taskId, setAppState)),
      })

      if (!current()) return
      if (writes.incomplete) throw new Error('Memory consolidation did not finish')
      if (!force && !(await completeConsolidationLock(abortController))) {
        throw new Error('Consolidation stamp changed before completion')
      }
      if (!current()) return
      completed = true
      completeDreamTask(taskId, setAppState)
      logForDebugging(
        `[autoDream] completed — cache: read=${result.totalUsage.cache_read_input_tokens} created=${result.totalUsage.cache_creation_input_tokens}`,
      )
      logEvent('tengu_auto_dream_completed', {
        cache_read: result.totalUsage.cache_read_input_tokens,
        cache_created: result.totalUsage.cache_creation_input_tokens,
        output: result.totalUsage.output_tokens,
        sessions_reviewed: selected.size,
      })
    } catch (e: unknown) {
      if (signal.aborted || completed) return
      logForDebugging(`[autoDream] fork failed: ${(e as Error).message}`)
      logEvent('tengu_auto_dream_failed', {})
    } finally {
      if (!completed) {
        try {
          if (taskId && signal.aborted) {
            // A parent abort and the task dialog share the same idempotent stop.
            await DreamTask.kill(taskId, setAppState)
          } else if (taskId) {
            failDreamTask(taskId, setAppState)
          }
        } finally {
          // The task may already have left the store during a session switch.
          if (!force) await rollbackConsolidationLock(priorMtime, abortController)
        }
      }
    }

    // Successful edits are real even when another topic needs a later retry.
    const topics = writes.paths.filter(path => basename(path) !== ENTRYPOINT_NAME)
    if (topics.length && current()) {
      appendSystemMessage?.({ ...createMemorySavedMessage(topics), verb: 'Improved' })
    }
  }
}

/**
 * Watch the forked agent's messages. For each assistant turn, extracts any
 * text blocks (the agent's reasoning/summary — what the user wants to see)
 * and collapses tool_use blocks to a count. Only a paired tool result
 * can change the phase or add a file to the completion message.
 */
function makeDreamProgressWatcher(
  taskId: string,
  setAppState: import('../../Task.js').SetAppState,
): (msg: Message, paths: string[]) => void {
  return (msg, paths) => {
    if (paths.length) {
      addDreamTurn(taskId, { text: '', toolUseCount: 0 }, paths, setAppState)
    }
    if (msg.type !== 'assistant') return
    let text = ''
    let toolUseCount = 0
    for (const block of msg.message.content) {
      if (block.type === 'text') {
        text += block.text
      } else if (block.type === 'tool_use') {
        toolUseCount++
      }
    }
    addDreamTurn(
      taskId,
      { text: text.trim(), toolUseCount },
      [],
      setAppState,
    )
  }
}

/**
 * Entry point from stopHooks. No-op until initAutoDream() has been called.
 * The time gate runs before any session scan.
 */
export async function executeAutoDream(
  context: REPLHookContext,
  appendSystemMessage?: AppendSystemMessageFn,
): Promise<void> {
  try {
    await runner?.(context, appendSystemMessage)
  } catch (error) {
    // A changed project or a disposed UI must not reject the turn-end hook.
    logForDebugging(`[autoDream] stopped: ${error}`)
  }
}
