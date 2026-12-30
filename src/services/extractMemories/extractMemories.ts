/**
 * Extracts durable memories from the current session transcript
 * and writes them to the project's selected auto-memory directory.
 *
 * It runs once at the end of each complete query loop (when the model produces
 * a final response with no tool calls) via handleStopHooks in stopHooks.ts.
 *
 * Uses the forked agent pattern (runForkedAgent) — a perfect fork of the main
 * conversation that shares the parent's prompt cache.
 *
 * State is closure-scoped inside initExtractMemories() rather than module-level,
 * following the same pattern as confidenceRating.ts. Tests call
 * initExtractMemories() in beforeEach to get a fresh closure.
 */

import { feature } from 'bun:bundle'
import { realpath, stat } from 'node:fs/promises'
import { basename, normalize, sep } from 'node:path'
import { getIsRemoteMode, getProjectRoot, getSessionId } from '../../bootstrap/state.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { ENTRYPOINT_NAME } from '../../memdir/memdir.js'
import {
  formatMemoryManifest,
  scanMemoryFiles,
} from '../../memdir/memoryScan.js'
import {
  getAutoMemPath,
  isAutoMemoryEnabled,
  isAutoMemPath,
} from '../../memdir/paths.js'
import type { Tool, ToolUseContext } from '../../Tool.js'
import { FILE_EDIT_TOOL_NAME } from '../../tools/FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from '../../tools/FileReadTool/prompt.js'
import { FILE_WRITE_TOOL_NAME } from '../../tools/FileWriteTool/prompt.js'
import { GREP_TOOL_NAME } from '../../tools/GrepTool/prompt.js'
import { isReplModeEnabled, REPL_TOOL_NAME } from '../../tools/REPLTool/constants.js'
import type {
  Message,
  SystemLocalCommandMessage,
  SystemMessage,
} from '../../types/message.js'
import { createChildAbortController } from '../../utils/abortController.js'
import { count } from '../../utils/array.js'
import { logForDebugging } from '../../utils/debug.js'
import {
  createCacheSafeParams,
  runForkedAgent,
} from '../../utils/forkedAgent.js'
import type { REPLHookContext } from '../../utils/hooks/postSamplingHooks.js'
import {
  createMemorySavedMessage,
  createUserMessage,
} from '../../utils/messages.js'
import { settingsChangeDetector } from '../../utils/settings/changeDetector.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { logEvent } from '../analytics/index.js'
import { sanitizeToolNameForAnalytics } from '../analytics/metadata.js'
import { MemoryWriteLog } from './memoryWrites.js'
import {
  buildExtractAutoOnlyPrompt,
  buildExtractCombinedPrompt,
} from './prompts.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const teamMemPaths = feature('TEAMMEM')
  ? (require('../../memdir/teamMemPaths.js') as typeof import('../../memdir/teamMemPaths.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

// ============================================================================
// Helpers
// ============================================================================

/**
 * Returns true if a message is visible to the model (sent in API calls).
 * Excludes progress, system, and attachment messages.
 */
function isModelVisibleMessage(message: Message): boolean {
  return message.type === 'user' || message.type === 'assistant'
}

function hasMemoryWritesSince(messages: Message[]): boolean {
  const writes = new MemoryWriteLog('conversation')
  for (const message of messages) writes.observe(message)
  return !writes.incomplete && writes.paths.length > 0
}

// ============================================================================
// Tool Permissions
// ============================================================================

function denyAutoMemTool(tool: Tool, reason: string) {
  logForDebugging(`[autoMem] denied ${tool.name}: ${reason}`)
  logEvent('tengu_auto_mem_tool_denied', {
    tool_name: sanitizeToolNameForAnalytics(tool.name),
  })
  return {
    behavior: 'deny' as const,
    message: reason,
    decisionReason: { type: 'other' as const, reason },
  }
}

type MemoryAccess = {
  current(): boolean
  writes?: MemoryWriteLog
  canReadTranscript?(path: string): Promise<boolean>
}

// Background forks get an explicit file list. Directory searches and shell
// commands cannot be limited to the verified transcripts in a shared slug.
async function inMemoryScope(
  memoryDir: string,
  tool: Tool,
  input: Record<string, unknown>,
  access?: MemoryAccess,
): Promise<boolean> {
  if (tool.isMcp || tool.requiresUserInteraction?.() || (access && !access.current())) return false
  // REPL checks the individual primitive through canUseTool again.
  if (tool.name === REPL_TOOL_NAME) return isReplModeEnabled()
  const reading = tool.name === FILE_READ_TOOL_NAME || tool.name === GREP_TOOL_NAME
  if (!reading && tool.name !== FILE_EDIT_TOOL_NAME && tool.name !== FILE_WRITE_TOOL_NAME) return false
  const value = tool.name === GREP_TOOL_NAME ? input.path : input.file_path
  if (typeof value !== 'string' || value.trim() !== value || value.includes('\0')) return false
  if (value.split(sep).includes('..')) return false
  const file = normalize(value)
  if (!file.startsWith(memoryDir)) {
    return reading && !!access?.canReadTranscript && access.canReadTranscript(file)
  }
  if (!file.endsWith('.md') || !isAutoMemPath(file)) return false
  try {
    const entry = await stat(file)
    return entry.isFile() && entry.nlink === 1 && (await realpath(file)).endsWith('.md')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export function createAutoMemCanUseTool(
  memoryDir: string,
  access?: MemoryAccess,
): CanUseToolFn {
  return async (tool, input, context, _assistant, toolUseID, forced) => {
    access?.writes?.setTarget(toolUseID, input)
    if (context.abortController.signal.aborted || forced ||
        !(await inMemoryScope(memoryDir, tool, input, access))) {
      return denyAutoMemTool(tool, 'Use individual memory files and the listed read-only transcripts.')
    }
    const { checkRuleBasedPermissions } = await import('../../utils/permissions/permissions.js')
    const blocked = await checkRuleBasedPermissions(tool, input, context)
    if (blocked) return denyAutoMemTool(tool, blocked.message)
    if (context.abortController.signal.aborted || (access && !access.current())) {
      return denyAutoMemTool(tool, 'Memory task is no longer active.')
    }
    return { behavior: 'allow', updatedInput: input }
  }
}

export function memoryForkTools(
  options: ToolUseContext['options'],
  memoryDir: string,
  access: MemoryAccess,
) {
  // Edit validates by reading its target before canUseTool. Apply the same
  // scope there and to the final input after any PreToolUse rewrites.
  const tools = options.tools.map((tool): Tool => ({
    ...tool,
    async validateInput(input, context) {
      if (context.abortController.signal.aborted ||
          !(await inMemoryScope(memoryDir, tool, input, access))) {
        return { result: false, message: 'Outside background memory scope', errorCode: 1 }
      }
      return tool.validateInput ? tool.validateInput(input, context) : { result: true }
    },
  }))
  return {
    canUseTool: createAutoMemCanUseTool(memoryDir, access),
    overrides: { requireCanUseTool: true, options: { ...options, tools, refreshTools: undefined } },
  }
}

// ============================================================================
// Initialization & Closure-scoped State
// ============================================================================

type AppendSystemMessageFn = (
  msg: Exclude<SystemMessage, SystemLocalCommandMessage>,
) => void

type ExtractionRequest = {
  context: REPLHookContext
  appendSystemMessage?: AppendSystemMessageFn
  memoryDir: string
  project: string
  session: string
}

/** The active extractor function, set by initExtractMemories(). */
let extractor:
  | ((
      context: REPLHookContext,
      appendSystemMessage?: AppendSystemMessageFn,
    ) => Promise<void>)
  | null = null

/** The active drain function, set by initExtractMemories(). No-op until init. */
let drainer: (timeoutMs?: number) => Promise<void> = async () => {}

function canExtractMemory(): boolean {
  return isAutoMemoryEnabled() && !getIsRemoteMode()
}

/**
 * Initialize the memory extraction system.
 * Creates a fresh closure that captures all mutable state (cursor position,
 * overlap guard, pending context). Call once at startup alongside
 * initConfidenceRating/initPromptCoaching, or per-test in beforeEach.
 */
export function initExtractMemories(): void {
  // --- Closure-scoped mutable state ---

  /** Every promise handed out by the extractor that hasn't settled yet.
   *  Coalesced calls that stash-and-return add fast-resolving promises
   *  (harmless); the call that starts real work adds a promise covering the
   *  full trailing-run chain via runExtraction's recursive finally. */
  const inFlightExtractions = new Set<Promise<void>>()

  let cursor: {
    session: string
    project: string
    memoryDir: string
    uuid?: string
    retry: boolean
    turns: number
  } | undefined

  /** One-shot flag: once we log that the gate is disabled, don't repeat. */
  let hasLoggedGateFailure = false

  /** True while runExtraction is executing — prevents overlapping runs. */
  let inProgress = false

  /** When a call arrives during an in-progress run, we stash the context here
   *  and run one trailing extraction after the current one finishes. */
  let pendingContext: ExtractionRequest | undefined

  // --- Inner extraction logic ---

  async function runExtraction(request: ExtractionRequest, isTrailingRun = false): Promise<void> {
    const { context, appendSystemMessage, memoryDir, project, session } = request
    const { messages } = context
    const parent = context.toolUseContext.abortController
    const sameProject = () => session === getSessionId() &&
      project === getProjectRoot() && memoryDir === getAutoMemPath()
    if (parent.signal.aborted || !canExtractMemory() || !sameProject()) return
    if (!cursor || cursor.session !== session || cursor.project !== project || cursor.memoryDir !== memoryDir) {
      cursor = { session, project, memoryDir, retry: false, turns: 0 }
    }
    const previous = cursor.uuid
    const index = previous ? messages.findIndex(message => message.uuid === previous) : -1
    const range = index < 0 ? messages : messages.slice(index + 1)
    const newMessageCount = count(range, isModelVisibleMessage)
    if (!newMessageCount) return

    // Compaction can retain older writes while dropping our exact cursor.
    // Those writes cannot acknowledge the new range, nor can a later direct
    // write acknowledge a fork that only partially succeeded.
    if (!cursor.retry && (!previous || index >= 0) && hasMemoryWritesSince(range)) {
      logForDebugging(
        '[extractMemories] skipping — conversation already wrote to memory files',
      )
      cursor.uuid = messages.at(-1)?.uuid
      logEvent('tengu_extract_memories_skipped_direct_write', {
        message_count: newMessageCount,
      })
      return
    }

    const teamMemoryEnabled = feature('TEAMMEM')
      ? teamMemPaths!.isTeamMemoryEnabled()
      : false

    const skipIndex = getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_moth_copse',
      false,
    )

    // Only run extraction every N eligible turns (tengu_bramble_lintel, default 1).
    // Trailing extractions (from stashed contexts) skip this check since they
    // process already-committed work that should not be throttled.
    if (!isTrailingRun) {
      cursor.turns++
      if (
        cursor.turns <
        (getFeatureValue_CACHED_MAY_BE_STALE('tengu_bramble_lintel', null) ?? 1)
      ) {
        return
      }
    }
    cursor.turns = 0
    cursor.retry = true

    inProgress = true
    const startTime = Date.now()
    const writes = new MemoryWriteLog('fork')
    const abortController = createChildAbortController(parent)
    const { signal } = abortController
    // Revocation also retires work queued under the previous setting. A
    // quick re-enable may admit a new turn, never the old pending request.
    function enabled() {
      if (!canExtractMemory()) {
        pendingContext = undefined
        abortController.abort()
      }
      return !signal.aborted
    }
    const current = () => enabled() && sameProject()
    const unsubscribe = settingsChangeDetector.subscribe(enabled)
    try {
      logForDebugging(
        `[extractMemories] starting — ${newMessageCount} new messages, memoryDir=${memoryDir}`,
      )

      // Pre-inject the memory directory manifest so the agent doesn't spend
      // a turn on `ls`. Reuses findRelevantMemories' frontmatter scan.
      // Placed after the throttle gate so skipped turns don't pay the scan cost.
      const existingMemories = formatMemoryManifest(
        await scanMemoryFiles(memoryDir, signal),
      )
      if (!current()) return

      const userPrompt =
        feature('TEAMMEM') && teamMemoryEnabled
          ? buildExtractCombinedPrompt(
              newMessageCount,
              existingMemories,
              skipIndex,
            )
          : buildExtractAutoOnlyPrompt(
              newMessageCount,
              existingMemories,
              skipIndex,
            )

      const tools = memoryForkTools(context.toolUseContext.options, memoryDir, { current, writes })
      const result = await runForkedAgent({
        promptMessages: [createUserMessage({ content: userPrompt })],
        cacheSafeParams: createCacheSafeParams(context),
        canUseTool: tools.canUseTool,
        overrides: { ...tools.overrides, abortController },
        onMessage: writes.watchFork(context.messages, signal),
        querySource: 'extract_memories',
        forkLabel: 'extract_memories',
        // The extractMemories subagent does not need to record to transcript.
        // Doing so can create race conditions with the main thread.
        skipTranscript: true,
        // Well-behaved extractions complete in 2-4 turns (read → write).
        // A hard cap prevents verification rabbit-holes from burning turns.
        maxTurns: 5,
      }).catch((error): undefined => {
        // A subsequent stream error cannot undo already confirmed writes.
        logForDebugging(`[extractMemories] fork failed: ${error}`)
        return undefined
      })

      if (!current()) return
      const writtenPaths = writes.paths
      // The index is a mechanical update, not a separate saved topic.
      const memoryPaths = writtenPaths.filter(p => basename(p) !== ENTRYPOINT_NAME)
      const teamCount = feature('TEAMMEM')
        ? count(memoryPaths, teamMemPaths!.isTeamMemPath)
        : 0
      if (result && !writes.incomplete) {
        cursor.uuid = messages.at(-1)?.uuid
        cursor.retry = false
      }
      if (memoryPaths.length > 0) {
        const msg = createMemorySavedMessage(memoryPaths)
        if (feature('TEAMMEM')) msg.teamCount = teamCount
        appendSystemMessage?.(msg)
      }
      if (!result || writes.incomplete) {
        logEvent('tengu_extract_memories_error', { duration_ms: Date.now() - startTime })
        return
      }

      const turnCount = count(result.messages, m => m.type === 'assistant')

      const totalInput =
        result.totalUsage.input_tokens +
        result.totalUsage.cache_creation_input_tokens +
        result.totalUsage.cache_read_input_tokens
      const hitPct =
        totalInput > 0
          ? (
              (result.totalUsage.cache_read_input_tokens / totalInput) *
              100
            ).toFixed(1)
          : '0.0'
      logForDebugging(
        `[extractMemories] finished — ${writtenPaths.length} files written, cache: read=${result.totalUsage.cache_read_input_tokens} create=${result.totalUsage.cache_creation_input_tokens} input=${result.totalUsage.input_tokens} (${hitPct}% hit)`,
      )

      if (writtenPaths.length > 0) {
        logForDebugging(
          `[extractMemories] memories saved: ${writtenPaths.join(', ')}`,
        )
      } else {
        logForDebugging('[extractMemories] no memories saved this run')
      }

      // Log extraction event with usage from the forked agent
      logEvent('tengu_extract_memories_extraction', {
        input_tokens: result.totalUsage.input_tokens,
        output_tokens: result.totalUsage.output_tokens,
        cache_read_input_tokens: result.totalUsage.cache_read_input_tokens,
        cache_creation_input_tokens:
          result.totalUsage.cache_creation_input_tokens,
        message_count: newMessageCount,
        turn_count: turnCount,
        files_written: writtenPaths.length,
        memories_saved: memoryPaths.length,
        team_memories_saved: teamCount,
        duration_ms: Date.now() - startTime,
      })

      logForDebugging(
        `[extractMemories] writtenPaths=${writtenPaths.length} memoryPaths=${memoryPaths.length} appendSystemMessage defined=${appendSystemMessage != null}`,
      )
    } catch (error) {
      // Extraction is best-effort and must not interrupt the main turn.
      logForDebugging(`[extractMemories] error: ${error}`)
      logEvent('tengu_extract_memories_error', {
        duration_ms: Date.now() - startTime,
      })
    } finally {
      unsubscribe()
      inProgress = false

      // If a call arrived while we were running, run a trailing extraction
      // with the latest stashed context. The trailing run will compute its
      // newMessageCount relative to the cursor we just advanced — so it only
      // picks up messages added between the two calls, not the full history.
      const trailing = pendingContext
      pendingContext = undefined
      if (trailing) {
        logForDebugging(
          '[extractMemories] running trailing extraction for stashed context',
        )
        await runExtraction(trailing, true)
      }
    }
  }

  // --- Public entry point (captured by extractor) ---

  async function executeExtractMemoriesImpl(
    context: REPLHookContext,
    appendSystemMessage?: AppendSystemMessageFn,
  ): Promise<void> {
    // Only run for the main agent, not subagents
    if (context.toolUseContext.agentId) {
      return
    }

    if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_passport_quail', false)) {
      if (process.env.USER_TYPE === 'ant' && !hasLoggedGateFailure) {
        hasLoggedGateFailure = true
        logEvent('tengu_extract_memories_gate_disabled', {})
      }
      return
    }

    if (!canExtractMemory() || context.toolUseContext.abortController.signal.aborted) {
      return
    }

    const request = {
      context: { ...context, messages: context.messages.slice() },
      appendSystemMessage,
      memoryDir: getAutoMemPath(),
      project: getProjectRoot(),
      session: getSessionId(),
    }
    // If an extraction is already in progress, stash this context for a
    // trailing run (overwrites any previously stashed context — only the
    // latest matters since it has the most messages).
    if (inProgress) {
      logForDebugging(
        '[extractMemories] extraction in progress — stashing for trailing run',
      )
      logEvent('tengu_extract_memories_coalesced', {})
      pendingContext = request
      return
    }

    await runExtraction(request)
  }

  extractor = async (context, appendSystemMessage) => {
    const p = executeExtractMemoriesImpl(context, appendSystemMessage).catch(error => {
      // Project selection can change before a queued turn enters the fork.
      logForDebugging(`[extractMemories] skipped: ${error}`)
    })
    inFlightExtractions.add(p)
    try {
      await p
    } finally {
      inFlightExtractions.delete(p)
    }
  }

  drainer = async (timeoutMs = 60_000) => {
    if (inFlightExtractions.size === 0) return
    await Promise.race([
      Promise.all(inFlightExtractions).catch(() => {}),
      // eslint-disable-next-line no-restricted-syntax -- sleep() has no .unref(); timer must not block exit
      new Promise<void>(r => setTimeout(r, timeoutMs).unref()),
    ])
  }
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Run memory extraction at the end of a query loop.
 * Called fire-and-forget from handleStopHooks, alongside prompt suggestion/coaching.
 * No-ops until initExtractMemories() has been called.
 */
export async function executeExtractMemories(
  context: REPLHookContext,
  appendSystemMessage?: AppendSystemMessageFn,
): Promise<void> {
  await extractor?.(context, appendSystemMessage)
}

/**
 * Awaits all in-flight extractions (including trailing stashed runs) with a
 * soft timeout. Called by print.ts after the response is flushed but before
 * gracefulShutdownSync, so the forked agent completes before the 5s shutdown
 * failsafe kills it. No-op until initExtractMemories() has been called.
 */
export async function drainPendingExtraction(
  timeoutMs?: number,
): Promise<void> {
  await drainer(timeoutMs)
}
