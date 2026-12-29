import type { ApiClient } from './client'
import { sessionPath } from './operations'

type RunStatus = 'running' | 'completed' | 'failed' | 'stopped'
type WorkflowAgent = {
  type: 'workflow_agent'
  /** Only an unambiguous sidecar can supply a transcript link. */
  agentId?: string
  reportedAgentId?: string | null
  index: number
  label: string
  state: 'start' | 'progress' | 'done' | 'error'
  phaseIndex?: number
  phaseTitle?: string
  queuedAt?: number
  startedAt?: number
  cached?: boolean
  blocked?: boolean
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

// A run receipt can settle a slot without supplying the member's own outcome.
export function workflowMemberStatus(agent: WorkflowAgent, run: RunStatus) {
  if (agent.blocked) return 'failed'
  if (agent.state === 'done' && !agent.skipped) return agent.cached ? 'cached' : 'completed'
  const queued = !!agent.queuedAt && !agent.startedAt
  if (agent.state === 'error') {
    if (agent.skipped && (agent.error === 'skipped by user' || (!agent.error && run !== 'stopped'))) return 'skipped'
    if (agent.error || (!agent.skipped && run !== 'failed')) return 'failed'
  } else if (run === 'running' && agent.state !== 'done') {
    if (agent.state === 'progress' || agent.startedAt) return 'running'
    return queued ? 'queued' : 'pending'
  }
  return queued ? 'notStarted' : 'interrupted'
}

function progressRow(value: unknown, sidecar: boolean, identities?: Map<number, string | null>): Progress | undefined {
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
  const owner = identities?.get(position)
  const id = row.agentId
  const invalid = id !== undefined && (typeof id !== 'string' || !/^[\w-]{1,256}$/.test(id) || (owner && id !== owner))
  return {
    type: 'workflow_agent', index: position, label: label.slice(0, 256), state,
    reportedAgentId: invalid ? null : text(id),
    ...(owner && !invalid && !row.skipped && !row.cached && !row.blocked && { agentId: owner }),
    phaseIndex: index(row.phaseIndex) ? row.phaseIndex : undefined,
    phaseTitle: text(row.phaseTitle)?.slice(0, 256),
    queuedAt: launchTime(row.queuedAt),
    startedAt: launchTime(row.startedAt),
    cached: row.cached === true,
    blocked: row.blocked === true,
    skipped: row.skipped === true,
    error: text(row.error)?.slice(0, 512),
  }
}

function* readProgress(updates: unknown, identities?: Map<number, string | null>, sidecar = false) {
  if (!Array.isArray(updates)) return
  for (const item of updates) {
    const row = progressRow(item, sidecar, identities)
    if (row) yield row
  }
}

function mergeAgent(before: WorkflowAgent, next: WorkflowAgent, run: RunStatus, fromHistory: boolean) {
  // Reused indexes can leave a snapshot for an older member in either order.
  if (next.reportedAgentId === null) return before
  if (before.reportedAgentId === null) return next
  const previousId = before.agentId ?? before.reportedAgentId
  const nextId = next.agentId ?? next.reportedAgentId
  if (previousId && nextId && previousId !== nextId) return before
  const outcome = workflowMemberStatus(before, run)
  const incoming = workflowMemberStatus(next, run)
  const terminal = before.state === 'done' || before.state === 'error'
  const inferred = outcome === 'interrupted' || outcome === 'notStarted'
  const keep = terminal
    ? !inferred || next.state === 'start' || next.state === 'progress' || incoming === 'interrupted' || incoming === 'notStarted'
    : (before.state === 'progress' && next.state === 'start') || (fromHistory && before.state === next.state)
  const chosen = keep ? before : next
  const link = before.agentId ?? next.agentId
  return {
    ...chosen,
    reportedAgentId: previousId ?? nextId,
    queuedAt: before.queuedAt ?? next.queuedAt,
    startedAt: before.startedAt ?? next.startedAt,
    ...(link && !chosen.skipped && !chosen.cached && !chosen.blocked && { agentId: link }),
  }
}

function mergeProgress(previous: Progress[], updates: Iterable<Progress>, run: RunStatus, fromHistory = false): Progress[] {
  const rows = new Map(previous.map(row => [row.type + ':' + row.index, row]))
  for (const row of updates) {
    const key = row.type + ':' + row.index
    const before = rows.get(key)
    if (fromHistory && before?.type === 'workflow_phase') continue
    rows.set(key, before?.type === 'workflow_agent' && row.type === 'workflow_agent'
      ? mergeAgent(before, row, run, fromHistory) : row)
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
    progress: settleProgress(mergeProgress(current?.progress ?? [], readProgress(updates), nextStatus), nextStatus),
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
    // A transcript has no parent tool call. Match the sidecar within this attempt only.
    const identities = new Map<number, string | null>()
    for (const agent of Array.isArray(row.agents) ? row.agents : []) {
      if (!index(agent?.agentIndex)) continue
      const id = agent.agentId
      const valid = typeof id === 'string' && /^[\w-]{1,256}$/.test(id)
      const previous = identities.get(agent.agentIndex)
      identities.set(agent.agentIndex, valid && (previous === undefined || previous === id) ? id : null)
    }
    const persisted = mergeProgress([], readProgress(row.progress, identities), state)
    const progress = persisted.some(entry => entry.type === 'workflow_agent')
      ? persisted : mergeProgress(persisted, readProgress(row.agents, identities, true), state)
    if (progress !== persisted) {
      // Older hosts copied the run summary onto every unfinished sidecar.
      for (const step of progress) {
        if (step.type === 'workflow_agent' && step.error === text(row.error)?.slice(0, 512)) delete step.error
      }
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
      progress: settleProgress(mergeProgress(run.progress, saved.progress, last.status, true), last.status),
    })
  }
  for (const item of remaining) {
    const collision = live.some(run => run.taskId === item.taskId &&
      ((!item.ownerAgentId && !item.startedAt) || item.ownerAgentId === run.ownerAgentId))
    if (!collision) merged.push(item)
  }
  return merged.slice(0, MAX_RUNS)
}
