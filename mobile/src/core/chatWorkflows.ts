import type { ApiClient } from './client'
import { sessionPath } from './operations'

type RunStatus = 'running' | 'completed' | 'failed' | 'stopped'
type WorkflowAgent = {
  type: 'workflow_agent'
  agentId?: string
  index: number
  label: string
  state: 'start' | 'progress' | 'done' | 'error'
  phaseIndex?: number
  phaseTitle?: string
  skipped?: boolean
  error?: string
}
type Progress = WorkflowAgent | { type: 'workflow_phase'; index: number; title: string }

export type ChatWorkflow = {
  taskId: string
  runId?: string
  ownerAgentId?: string
  name: string
  status: RunStatus
  startedAt?: number
  progress: Progress[]
  result?: string
  error?: string
  previousTasks?: string[]
  /** Seen before the current full resynchronization. A restart may have created another task. */
  beforeSync?: boolean
  /** The last server snapshot for this attempt, before subsequent notification deltas. */
  activeTaskIds?: string[]
}

const MAX_RUNS = 50
const MAX_ROWS = 500
const record = (item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
  ? item as Record<string, unknown> : undefined
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined
const index = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const launchTime = (value: unknown) => index(value) && value > 0 && value < 8.64e15 ? value : undefined

// Compare only attempts of the same owner and logical run. A session's active
// ids carry no owner or run, so a known collision cannot establish a resume.
function replacesAttempt(
  runs: ChatWorkflow[], previous: ChatWorkflow, taskId: string, startedAt: number | undefined, started: boolean,
): boolean {
  if (previous.previousTasks?.includes(taskId)) return false
  if (previous.startedAt && startedAt) return startedAt > previous.startedAt
  if (started) return true
  const active = previous.activeTaskIds
  return !!active?.includes(taskId) && !active.includes(previous.taskId) &&
    !runs.some(run => run !== previous && run.taskId === taskId)
}

function retiredTasks(previous: ChatWorkflow) {
  return [...(previous.previousTasks ?? []), previous.taskId].slice(-16)
}

function awaitingAttempt(run: ChatWorkflow) {
  return run.status === 'running' && !!run.activeTaskIds?.length && !run.activeTaskIds.includes(run.taskId)
}

function status(value: unknown): RunStatus | undefined {
  if (value === 'killed') return 'stopped'
  if (value === 'running' || value === 'completed' || value === 'failed' || value === 'stopped') return value
}

function progressRow(value: unknown, sidecar: boolean): Progress | undefined {
  const row = record(value)
  if (!row) return
  const position = sidecar ? row.agentIndex : row.index
  if (!index(position)) return
  const title = text(row.title)
  if (!sidecar && row.type === 'workflow_phase' && title) {
    return { type: 'workflow_phase', index: position, title: title.slice(0, 256) }
  }
  if (!sidecar && row.type !== 'workflow_agent') return
  const { state } = row
  const label = text(row.label)
  if (!label || !(state === 'start' || state === 'progress' || state === 'done' || state === 'error')) return
  return {
    type: 'workflow_agent', index: position, label: label.slice(0, 256), state,
    phaseIndex: index(row.phaseIndex) ? row.phaseIndex : undefined,
    phaseTitle: text(row.phaseTitle)?.slice(0, 256),
    skipped: row.skipped === true,
    error: text(row.error)?.slice(0, 512),
  }
}

function mergeProgress(previous: Progress[], updates: unknown, sidecar = false): Progress[] {
  if (!Array.isArray(updates) || !updates.length) return previous
  const rows = new Map(previous.map(row => [row.type + ':' + row.index, row]))
  for (const item of updates) {
    const row = progressRow(item, sidecar)
    if (!row) continue
    const key = row.type + ':' + row.index
    const before = rows.get(key)
    if (before?.type === 'workflow_agent' && (before.state === 'done' || before.state === 'error') &&
        row.type === 'workflow_agent' && (row.state === 'start' || row.state === 'progress')) continue
    if (before?.type === 'workflow_agent' && before.agentId && row.type === 'workflow_agent') row.agentId = before.agentId
    rows.set(key, row)
    if (rows.size > MAX_ROWS) rows.delete(rows.keys().next().value!)
  }
  return [...rows.values()]
}

// Match the desktop and sidecar fallback when the final member update was lost.
function settleProgress(progress: Progress[], state: RunStatus): Progress[] {
  if (state === 'running') return progress
  return progress.map(row => {
    if (row.type !== 'workflow_agent' || row.state === 'done' || row.state === 'error') return row
    return { ...row, state: state === 'completed' ? 'done' : 'error', skipped: state !== 'failed' }
  })
}

/** A resumed run gets a new task id. An old bookend cannot finish the new attempt. */
export function workflowEvent(
  runs: ChatWorkflow[],
  subtype: string,
  data: Record<string, unknown> | null,
): ChatWorkflow[] {
  if (!data || !['task_started', 'task_progress', 'task_notification'].includes(subtype)) return runs
  const taskId = text(data.task_id) ?? text(data.taskId)
  if (!taskId) return runs
  const runId = text(data.workflow_run_id) ?? text(data.workflowRunId)
  const owner = text(data.owner_agent_id) ?? text(data.ownerAgentId)
  const name = text(data.workflow_name) ?? text(data.workflowName)
  const updates = data.workflow_progress ?? data.workflowProgress
  const matches = runs.filter(run => owner === run.ownerAgentId &&
    (run.taskId === taskId || (runId && run.runId === runId)))
  if (matches.length > 1) return runs
  const previous = matches[0]
  if (!previous && !name && !runId && (data.task_type ?? data.taskType) !== 'local_workflow' && !Array.isArray(updates)) return runs
  if (!owner && subtype !== 'task_started' && previous?.taskId !== taskId &&
      runs.some(run => run.ownerAgentId && (run.taskId === taskId || (!previous && runId && run.runId === runId)))) return runs
  if (runs.some(run => run.ownerAgentId === owner && run.previousTasks?.includes(taskId))) return runs
  const startedAt = launchTime(data.started_at ?? data.startedAt)
  const resumed = previous && previous.taskId !== taskId
  if (resumed && !replacesAttempt(runs, previous, taskId, startedAt, subtype === 'task_started')) return runs
  const current = resumed ? undefined : previous
  if (current && (current.status !== 'running' || (runId && current.runId && runId !== current.runId))) return runs
  const nextStatus = subtype === 'task_notification' ? status(data.status) : 'running'
  if (!nextStatus) return runs
  if (current && nextStatus === 'running' && awaitingAttempt(current)) return runs
  const next: ChatWorkflow = {
    taskId, runId: runId ?? current?.runId, ownerAgentId: owner ?? previous?.ownerAgentId,
    name: name?.slice(0, 256) ?? previous?.name ?? '工作流',
    status: nextStatus,
    startedAt: current?.startedAt ?? startedAt,
    progress: settleProgress(mergeProgress(current?.progress ?? [], updates), nextStatus),
    result: text(data.result)?.slice(0, 4096),
    error: (text(data.error) ?? (nextStatus === 'failed' || nextStatus === 'stopped' ? text(data.summary) : undefined))?.slice(0, 1024),
    previousTasks: resumed ? retiredTasks(previous) : current?.previousTasks,
    activeTaskIds: current?.activeTaskIds,
  }
  return [next, ...runs.filter(run => run !== previous)].slice(0, MAX_RUNS)
}

export function parseWorkflowHistory(raw: unknown): ChatWorkflow[] {
  const runs = record(raw)?.runs
  if (!Array.isArray(runs)) throw new Error('Invalid workflow history')
  const results: ChatWorkflow[] = []
  const seen = new Set<string>()
  // reconstructSessionRuns returns the newest attempt first.
  for (const item of runs) {
    const row = record(item)
    const runId = text(row?.runId)
    const taskId = text(row?.taskId)
    const ownerAgentId = text(row?.ownerAgentId)
    const state = status(row?.status)
    if (!row || !runId || !taskId || !state) continue
    const key = JSON.stringify([ownerAgentId, runId])
    if (seen.has(key)) continue
    seen.add(key)
    const persisted = mergeProgress([], row.progress)
    const progress = persisted.some(entry => entry.type === 'workflow_agent')
      ? persisted : mergeProgress(persisted, row.agents, true)
    // A transcript has no parent tool call. Match the sidecar within this attempt only.
    const identities = new Map<number, string | null>()
    for (const agent of Array.isArray(row.agents) ? row.agents : []) {
      if (!index(agent?.agentIndex)) continue
      const id = agent.agentId
      const valid = typeof id === 'string' && /^[\w-]{1,256}$/.test(id)
      const previous = identities.get(agent.agentIndex)
      identities.set(agent.agentIndex, valid && (previous === undefined || previous === id) ? id : null)
    }
    for (const step of progress) {
      const id = identities.get(step.index)
      if (step.type === 'workflow_agent' && id && !step.skipped) step.agentId = id
    }
    results.push({
      taskId, runId, ownerAgentId, name: text(row.workflowName)?.slice(0, 256) ?? '工作流',
      status: state, startedAt: taskId !== runId ? launchTime(row.startedAt) : undefined,
      progress: settleProgress(progress, state),
      result: text(row.result)?.slice(0, 4096), error: text(row.error)?.slice(0, 1024),
    })
    if (results.length === MAX_RUNS) break
  }
  return results
}

export function fetchWorkflowHistory(client: Pick<ApiClient, 'get' | 'host'>, sessionId: string, signal: AbortSignal) {
  const path = client.host.auth === 'remote'
    ? sessionPath(sessionId) + '/workflows'
    : '/api/workflows/session-runs/' + encodeURIComponent(sessionId)
  return client.get<{ runs: { startedAt: number; updatedAt?: number }[] }>(path, { signal })
}

export async function loadWorkflowHistory(client: Pick<ApiClient, 'get' | 'host'>, sessionId: string, signal: AbortSignal) {
  return parseWorkflowHistory(await fetchWorkflowHistory(client, sessionId, signal))
}

/** Older hosts also attach terminal notices to transcript pages, oldest first. */
export function workflowNotifications(notifications?: unknown[]): ChatWorkflow[] {
  const results: ChatWorkflow[] = []
  const seen = new Set<string>()
  for (let i = (notifications?.length ?? 0) - 1; i >= 0 && results.length < MAX_RUNS; i--) {
    const row = record(notifications?.[i])
    const runId = text(row?.workflowRunId)
    if (!runId || !row || !status(row.status) || row.status === 'running') continue
    const key = JSON.stringify([text(row.ownerAgentId), runId])
    if (seen.has(key)) continue
    const [run] = workflowEvent([], 'task_notification', row)
    if (!run) continue
    seen.add(key)
    results.push(run)
  }
  return results
}

export function mergeWorkflowHistory(live: ChatWorkflow[], history: ChatWorkflow[]): ChatWorkflow[] {
  const remaining = new Set(history)
  const merged: ChatWorkflow[] = []
  for (const run of live) {
    const saved = history.find(item => item.ownerAgentId === run.ownerAgentId &&
      (run.runId ? item.runId === run.runId : item.taskId === run.taskId))
    if (saved) remaining.delete(saved)
    if (saved && saved.taskId !== run.taskId) {
      // Legacy hosts may reconstruct a running task without an active-id snapshot.
      const restored = run.beforeSync && !run.activeTaskIds && !run.startedAt && saved.startedAt &&
        saved.status === 'running' && !run.previousTasks?.includes(saved.taskId)
      if (saved.taskId !== saved.runId && (restored || replacesAttempt(live, run, saved.taskId, saved.startedAt, false))) {
        merged.push({ ...saved, previousTasks: retiredTasks(run) })
        continue
      }
    }
    // Keep the original in the reducer for later matching, but don't offer a
    // stale member or its cached receipt while the next attempt is unresolved.
    if (awaitingAttempt(run)) continue
    if (!saved || saved.taskId !== run.taskId || (run.status !== 'running' && run.status !== saved.status)) {
      merged.push(run)
      continue
    }
    const last = run.status === 'running' && saved.status !== 'running' ? saved : run
    merged.push({
      ...last, runId: saved.runId, startedAt: run.startedAt ?? saved.startedAt, previousTasks: run.previousTasks,
      name: saved.name === '工作流' ? run.name : saved.name,
      result: last.result ?? saved.result, error: last.error ?? saved.error,
      progress: settleProgress(mergeProgress(saved.progress, run.progress), last.status),
    })
  }
  for (const item of remaining) {
    const collision = live.some(run => run.taskId === item.taskId &&
      ((!item.ownerAgentId && !item.startedAt) || item.ownerAgentId === run.ownerAgentId))
    if (!collision) merged.push(item)
  }
  return merged.slice(0, MAX_RUNS)
}
