import { mkdir, writeFile } from 'fs/promises'
import { LRUCache } from 'lru-cache'
import { dirname } from 'path'
import type vm from 'vm'
import {
  getCurrentTurnTokenBudget,
  getSessionId,
  getTurnOutputTokens,
} from '../../bootstrap/state.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import type { SetAppState } from '../../Task.js'
import type { ToolUseContext } from '../../Tool.js'
import {
  completeWorkflowTask,
  enqueueWorkflowNotification,
  failWorkflowTask,
  isLocalWorkflowTask,
  registerWorkflowTask,
  updateWorkflowProgressBatch,
  type LocalWorkflowTaskState,
} from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import { toAgentId } from '../../types/ids.js'
import type { Message } from '../../types/message.js'
import { logForDebugging } from '../../utils/debug.js'
import {
  getTranscriptPath,
  loadTranscriptFile,
  readAgentMetadata,
} from '../../utils/sessionStorage.js'
import { releaseTaskOutputPath } from '../../utils/task/diskOutput.js'
import { registerTask, updateTaskState } from '../../utils/task/framework.js'
import { emitTaskProgress } from '../../utils/task/sdkProgress.js'
import {
  WORKFLOW_PANEL_EMIT_INTERVAL_MS,
  WORKFLOW_PROGRESS_BATCH_MS,
} from '../../utils/workflows/constants.js'
import { createWorkflowSharedCounters } from '../../utils/workflows/harness.js'
import { createRunJournal } from '../../utils/workflows/journal.js'
import {
  getWorkflowTranscriptDir,
  getWorkflowScriptPath,
} from '../../utils/workflows/paths.js'
import { executeWorkflowScript } from '../../utils/workflows/runtime.js'
import { WORKFLOW_TOOL_NAME } from './constants.js'
import { createNestedWorkflowRunner } from './runNestedWorkflow.js'
import type { Output } from './WorkflowTool.js'
import {
  isDurableWorkflowEvent,
  type WorkflowMeta,
  type WorkflowProgressEvent,
} from '../../utils/workflows/types.js'

export type LaunchWorkflowParams = {
  taskId: string
  workflowRunId: string
  script: string
  scriptPath?: string
  args?: unknown
  meta: WorkflowMeta
  vmScript: vm.Script
  toolUseContext: ToolUseContext
  canUseTool: CanUseToolFn
  toolUseId?: string
  isResume: boolean
  runNestedWorkflow?: (nameOrRef: unknown, args: unknown) => Promise<unknown>
}

export type LaunchedWorkflow = {
  task: LocalWorkflowTaskState
  transcriptDir: string
  scriptPath: string
}

// Task eviction discards progress, not ownership. Keep only identities, keyed
// by the full project/session/run path. A cache miss requires durable proof.
const recentRuns = new LRUCache<string, {
  ownerAgentId?: string
  agentIds: ReadonlySet<string>
  indices: Map<string, number>
  workflowNames: Map<string, string>
}>({ max: 128 })

type ReceiptMessage = Message & { sessionId?: string; isSidechain?: boolean; agentId?: string }

function hasRootLaunch(messages: Iterable<ReceiptMessage>, runId: string, dir: string): boolean {
  const sessionId = getSessionId()
  const launches = new Map<string, string>()
  for (const row of messages) {
    if (row.sessionId !== sessionId || row.isSidechain || row.agentId !== undefined) continue
    if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
      for (const block of row.message.content) {
        if (
          block?.type !== 'tool_use' || block.name !== WORKFLOW_TOOL_NAME ||
          typeof block.id !== 'string' || !block.id
        ) continue
        const input = block.input
        // A resume receipt can be the result of the very bug being repaired.
        if (
          input && typeof input === 'object' && !('resumeFromRunId' in input) &&
          ('script' in input || 'scriptPath' in input || 'name' in input)
        ) {
          launches.set(block.id, row.uuid)
        }
      }
    }
    if (row.type !== 'user' || !row.sourceToolAssistantUUID || !Array.isArray(row.message?.content)) continue
    const output = row.toolUseResult as Partial<Output> | undefined
    if (
      output?.status !== 'async_launched' || output.taskType !== 'local_workflow' ||
      typeof output.taskId !== 'string' || !output.taskId ||
      output.runId !== runId || output.transcriptDir !== dir
    ) continue
    if (row.message.content.some(block =>
      block?.type === 'tool_result' && !block.is_error &&
      launches.get(block.tool_use_id) === row.sourceToolAssistantUUID,
    )) return true
  }
  return false
}

async function verifyRecordedOwner(
  { workflowRunId, toolUseContext }: LaunchWorkflowParams,
  dir: string,
  agentIds: ReadonlySet<string>,
  indices: Map<string, number>,
  workflowNames: Map<string, string>,
): Promise<void> {
  const owner = toolUseContext.agentId
  if (!agentIds.size) throw new Error('Cannot verify workflow owner without journal evidence')
  const transcriptPath = getTranscriptPath()
  for (const id of agentIds) {
    toolUseContext.abortController?.signal.throwIfAborted()
    if (getWorkflowTranscriptDir(workflowRunId) !== dir) throw new Error('Workflow session changed')
    const agentId = toAgentId(id)
    const saved = agentId && !/[/\\]/.test(agentId) ? await readAgentMetadata(agentId) : null
    if (saved?.ownerAgentId !== owner || (owner !== undefined && !saved?.workflow)) {
      throw new Error('Cannot verify workflow owner for every journal agent')
    }
    if (saved?.workflow) {
      if (saved.workflow.runId !== workflowRunId) {
        throw new Error('Cannot resume workflow: the journal refers to another run.')
      }
      if (!Number.isSafeInteger(saved.workflow.agentIndex) || saved.workflow.agentIndex < 1) {
        throw new Error('Cannot verify workflow owner: invalid journal agent position')
      }
      indices.set(id, saved.workflow.agentIndex)
      if (saved.workflow.name) workflowNames.set(id, saved.workflow.name)
    }
  }
  // Missing ownerAgentId also occurs in old child metadata. A paired original
  // launch proves a root run and rules out a competing claim from a child.
  toolUseContext.abortController?.signal.throwIfAborted()
  const rootLaunch = hasRootLaunch(toolUseContext.messages ?? [], workflowRunId, dir) ||
    hasRootLaunch((await loadTranscriptFile(transcriptPath)).messages.values(), workflowRunId, dir)
  if (rootLaunch !== (owner === undefined)) {
    throw new Error('Cannot verify workflow owner from the original session launch')
  }
}

/**
 * Register the background task for a run and start executing its script.
 *
 * Verify a cold resume before publishing any task or receipt. Execution still
 * runs on the detached promise below.
 */
export async function launchWorkflow(params: LaunchWorkflowParams): Promise<LaunchedWorkflow> {
  const {
    taskId,
    workflowRunId,
    script,
    args,
    meta,
    vmScript,
    toolUseContext,
    canUseTool,
    toolUseId,
    isResume,
  } = params

  const setAppState: SetAppState =
    toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState
  const transcriptDir = getWorkflowTranscriptDir(workflowRunId)
  // A caller-supplied path is read-only: it is the user's file, and a resume
  // is supposed to pick up their edits, not overwrite them.
  const callerSuppliedPath = params.scriptPath !== undefined
  const scriptPath =
    params.scriptPath ?? getWorkflowScriptPath(workflowRunId, meta.name)

  toolUseContext.abortController?.signal.throwIfAborted()
  const ownerAgentId = toolUseContext.agentId
  const knownRun = recentRuns.get(transcriptDir)
  if (knownRun && (!isResume || knownRun.ownerAgentId !== ownerAgentId)) {
    throw new Error('Workflow owner or run does not match')
  }
  const previousIndices = knownRun?.indices ?? new Map<string, number>()
  const workflowNames = knownRun?.workflowNames ?? new Map<string, string>()
  const journal = createRunJournal(workflowRunId)
  const coldSnapshot = isResume && !knownRun ? await journal.load() : undefined
  function checkBinding(): void {
    if (getWorkflowTranscriptDir(workflowRunId) !== transcriptDir || toolUseContext.agentId !== ownerAgentId) {
      throw new Error('Workflow session or owner changed during resume')
    }
  }
  if (coldSnapshot) {
    checkBinding()
    toolUseContext.abortController?.signal.throwIfAborted()
    await verifyRecordedOwner(params, transcriptDir, journal.agentIds, previousIndices, workflowNames)
    checkBinding()
    toolUseContext.abortController?.signal.throwIfAborted()
    // Another resume may have launched and even been evicted during I/O.
    if (recentRuns.has(transcriptDir)) throw new Error('Workflow changed during resume')
  }
  const task = registerWorkflowTask({
    taskId,
    script,
    scriptPath,
    args,
    summary: meta.description,
    workflowName: meta.name,
    title: meta.title,
    phases: meta.phases,
    defaultModel: toolUseContext.options.mainLoopModel,
    workflowRunId,
    ownerAgentId,
    toolUseId,
  })
  // The registration and replacement must see the same task store, including
  // when a nested tool has its own getAppState but writes through to the root.
  const replacedIds: string[] = []
  registerTask(task, register => setAppState(prev => {
    if (prev.tasks[taskId]) throw new Error('Workflow task id is already in use')
    if (!isResume) return register(prev)
    const tasks = { ...prev.tasks }
    for (const [id, previous] of Object.entries(tasks)) {
      if (!isLocalWorkflowTask(previous) || previous.workflowRunId !== workflowRunId) continue
      if (previous.ownerAgentId !== task.ownerAgentId) {
        releaseTaskOutputPath(taskId)
        throw new Error('Workflow owner does not match')
      }
      if (previous.status === 'running' || previous.status === 'pending' || !previous.notified) {
        releaseTaskOutputPath(taskId)
        throw new Error('Workflow is already running or completing')
      }
      for (const row of previous.workflowProgress) {
        if (row.type === 'workflow_agent' && row.agentId) previousIndices.set(row.agentId, row.index)
      }
      delete tasks[id]
      replacedIds.push(id)
    }
    return register({ ...prev, tasks })
  }))
  for (const id of replacedIds) releaseTaskOutputPath(id)
  recentRuns.set(transcriptDir, knownRun ?? {
    ownerAgentId, agentIds: journal.agentIds, indices: previousIndices, workflowNames,
  })

  const budgetTotal = getCurrentTurnTokenBudget()
  const spentBeforeRun = getTurnOutputTokens()
  const tokenBudget = {
    total: budgetTotal,
    getTurnSpent: () => getTurnOutputTokens() - spentBeforeRun,
  }

  const getTask = (): LocalWorkflowTaskState | undefined => {
    let active: LocalWorkflowTaskState | undefined
    updateTaskState<LocalWorkflowTaskState>(taskId, setAppState, current => {
      if (current.type === 'local_workflow' && current.abortController === task.abortController) active = current
      return current
    })
    return active
  }
  const batcher = createProgressBatcher({
    taskId,
    toolUseId,
    setAppState,
    getTask,
    fallbackDescription: task.description,
    startTime: task.startTime,
    summary: meta.description,
  })

  const signal = task.abortController!.signal
  signal.addEventListener('abort', batcher.cancel, { once: true })
  void (async () => {
    const journalSnapshot = coldSnapshot ?? (isResume ? await journal.load() : undefined)
    if (signal.aborted) return
    if (knownRun) {
      checkBinding()
      if (
        knownRun.agentIds.size !== journal.agentIds.size ||
        [...knownRun.agentIds].some(id => !journal.agentIds.has(id))
      ) {
        throw new Error('Cannot resume workflow: the journal no longer matches the dispatched agents.')
      }
      knownRun.agentIds = journal.agentIds
    }
    const shared = createWorkflowSharedCounters()
    shared.cache.workflowNames = workflowNames
    const calls = journalSnapshot?.callsInStartOrder
    // Two starts with the same key could be retries. Only independent
    // workflow names and a complete sequence of sidecar positions prove
    // the old per-VM ordering. Otherwise retain the reducer's retry rules.
    const splitWorkflows = calls !== undefined && new Set(workflowNames.values()).size > 1
    if (
      splitWorkflows && calls.every(({ agentId }, index) =>
        previousIndices.get(agentId) === index + 1 && workflowNames.has(agentId))
    ) {
      shared.cache.legacyCalls = calls
    } else if (journalSnapshot?.chain?.some((key, offset) => {
      const cached = journalSnapshot.results.get(key)
      // After an edit, the reducer can still identify a complete current chain.
      // A surviving result with no scope could instead be a displaced child.
      if (splitWorkflows && cached && !workflowNames.has(cached.agentId)) return true
      const index = cached && previousIndices.get(cached.agentId)
      return index !== undefined && index !== offset + 1
    })) {
      throw new Error('Cannot resume workflow: journal results do not match the previous agent positions. Check the agent transcripts.')
    }
    // Preserve the saved script until replay authorizes live work or finishes
    // without a conflict. A pause during a live edit still needs the new copy.
    let needsScript = !callerSuppliedPath
    function saveScriptOnce(): void {
      if (!needsScript) return
      needsScript = false
      void persistScript(scriptPath, script)
    }
    if (!isResume) saveScriptOnce()
    const onProgress = (event: WorkflowProgressEvent) => {
      if (event.type === 'workflow_agent' && event.agentId) previousIndices.set(event.agentId, event.index)
      batcher.push(event)
    }
    const nestedContext = {
      ...toolUseContext,
      abortController: task.abortController ?? toolUseContext.abortController,
    }
    const onAgentController = (
      agentKey: string,
      controller: AbortController | undefined,
    ) => {
      if (controller) saveScriptOnce()
      updateTaskState<LocalWorkflowTaskState>(taskId, setAppState, current => {
        if (current.abortController !== task.abortController || !current.agentControllers) return current
        if (controller) current.agentControllers.set(agentKey, controller)
        else current.agentControllers.delete(agentKey)
        return current
      })
    }

    const outcome = await executeWorkflowScript({
      vmScript,
      toolUseContext: nestedContext,
      canUseTool,
      runId: workflowRunId,
      workflowName: meta.name,
      args,
      seedPhaseTitles: meta.phases?.map(phase => phase.title),
      tokenBudget,
      journal,
      journalSnapshot,
      shared,
      onProgress,
      onAgentController,
      runNestedWorkflow:
        params.runNestedWorkflow ??
        createNestedWorkflowRunner({
          toolUseContext: nestedContext,
          canUseTool,
          runId: workflowRunId,
          tokenBudget,
          journal,
          journalSnapshot,
          shared,
          onProgress,
          onAgentController,
        }),
    })

    if (signal.aborted) return
    if (!shared.resumeError) saveScriptOnce()
    batcher.flush()
    const settled = getTask()
    if (!settled || settled.status !== 'running') return
    const { totalTokens, totalToolCalls } = settled
    const status = outcome.error !== undefined ? 'failed' : 'completed'

    if (outcome.error !== undefined) {
      await failWorkflowTask(
        taskId,
        outcome.error,
        outcome.agentCount,
        outcome.logs,
        setAppState,
      )
    } else {
      await completeWorkflowTask(
        taskId,
        outcome.result,
        outcome.agentCount,
        outcome.logs,
        setAppState,
      )
    }

    enqueueWorkflowNotification({
      taskId,
      summary: meta.description,
      status,
      result: status === 'completed' ? outcome.result : undefined,
      error: outcome.error,
      failures: outcome.failures,
      agentCount: outcome.agentCount,
      totalTokens,
      totalToolCalls,
      durationMs: outcome.durationMs,
      toolUseId,
      transcriptDir,
      scriptPath,
      workflowRunId,
      args,
      setAppState,
    })
  })().catch(async error => {
    if (signal.aborted || getTask()?.status !== 'running') return
    const message = error instanceof Error ? error.message : String(error)
    logForDebugging(`Workflow ${workflowRunId} crashed: ${message}`)
    await failWorkflowTask(taskId, message, 0, [], setAppState)
    enqueueWorkflowNotification({
      taskId,
      summary: meta.description,
      status: 'failed',
      error: message,
      agentCount: 0,
      totalTokens: 0,
      totalToolCalls: 0,
      durationMs: Date.now() - task.startTime,
      toolUseId,
      transcriptDir,
      scriptPath,
      workflowRunId,
      args,
      setAppState,
    })
  }).finally(() => {
    signal.removeEventListener('abort', batcher.cancel)
    batcher.cancel()
  })

  return { task, transcriptDir, scriptPath }
}

/**
 * Coalesce progress events before they touch AppState.
 *
 * A 40-agent run emits thousands of token-count updates; applying each one
 * would re-render the whole task list per event. Batching on a short timer
 * keeps the view live without making the UI the bottleneck.
 */
function createProgressBatcher(params: {
  taskId: string
  toolUseId?: string
  setAppState: SetAppState
  getTask: () => LocalWorkflowTaskState | undefined
  fallbackDescription: string
  startTime: number
  summary?: string
}) {
  let pending: WorkflowProgressEvent[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastPanelEmit = 0
  let cancelled = false

  const drain = (): void => {
    timer = undefined
    if (cancelled || pending.length === 0) return
    const before = params.getTask()
    if (before?.status !== 'running') return
    const batch = pending
    pending = []
    updateWorkflowProgressBatch(params.taskId, batch, params.setAppState)
    const current = params.getTask()
    if (current && current.progressVersion !== before.progressVersion) emitPanelProgress(batch, current)
  }

  const emitPanelProgress = (batch: WorkflowProgressEvent[], task: LocalWorkflowTaskState): void => {
    const durable = batch.filter(isDurableWorkflowEvent)
    if (durable.length === 0) return
    if (task.status !== 'running') return

    const lastAgent = [...durable]
      .reverse()
      .find(event => event.type === 'workflow_agent')
    // Token-count churn is throttled; anything else (an agent finishing, a new
    // phase) goes out immediately so the panel is never visibly behind.
    const onlyTokenChurn = durable.every(
      event => event.type === 'workflow_agent' && event.state === 'progress',
    )
    const now = Date.now()
    if (onlyTokenChurn && now - lastPanelEmit < WORKFLOW_PANEL_EMIT_INTERVAL_MS) {
      return
    }
    lastPanelEmit = now

    emitTaskProgress({
      taskId: params.taskId,
      toolUseId: params.toolUseId,
      description:
        lastAgent?.type === 'workflow_agent'
          ? lastAgent.phaseTitle
            ? `${lastAgent.phaseTitle}: ${lastAgent.label}`
            : lastAgent.label
          : params.fallbackDescription,
      startTime: params.startTime,
      totalTokens: task.totalTokens,
      toolUses: task.totalToolCalls,
      lastToolName:
        lastAgent?.type === 'workflow_agent' ? lastAgent.label : undefined,
      summary: params.summary,
      workflowRunId: task.workflowRunId,
      workflowProgress: task.workflowProgress.filter(isDurableWorkflowEvent),
      ownerAgentId: task.ownerAgentId,
    })
  }

  return {
    push(event: WorkflowProgressEvent): void {
      if (cancelled) return
      pending.push(event)
      if (!timer) {
        timer = setTimeout(drain, WORKFLOW_PROGRESS_BATCH_MS)
        timer.unref?.()
      }
    },
    flush(): void {
      if (timer) clearTimeout(timer)
      drain()
    },
    cancel(): void {
      cancelled = true
      if (timer) clearTimeout(timer)
      timer = undefined
      pending = []
    },
  }
}

async function persistScript(path: string, script: string): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, script, 'utf8')
  } catch (error) {
    logForDebugging(
      `Failed to persist workflow script to ${path}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
