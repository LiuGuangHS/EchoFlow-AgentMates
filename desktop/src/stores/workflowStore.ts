import { create } from 'zustand'
import { workflowsApi } from '../api/workflows'
import type {
  ReconstructedWorkflowRun,
  WorkflowAgentEvent,
  WorkflowDefinition,
  WorkflowPhaseGroup,
  WorkflowProgressEvent,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowRunSummary,
} from '../types/workflow'

/** Cap kept in sync with the CLI's own progress-row budget. */
const MAX_PROGRESS_ROWS = 500
const MAX_HISTORY_RUNS = 50

let historyRequest: { sessionId?: string } | undefined
// A delayed update may carry a retired task id without a workflow id.
const retiredTaskIds = new WeakMap<WorkflowRun, ReadonlySet<string>>()

/** Latest hydrate request allowed to write each session's reconstructed runs. */
const hydrateEpochBySession = new Map<string, symbol>()

/** Latest owner hydrate allowed to write a given source/target tab pair. */
const ownerHydrateEpochByScope = new Map<string, symbol>()

/** Object identity distinguishes disk snapshots from live WebSocket runs. */
const reconstructedRuns = new WeakSet<WorkflowRun>()

/** Exact task-output snapshots must not be downgraded by a transient read miss. */
const authoritativeProgressRuns = new WeakSet<WorkflowRun>()

type TrackedRun = WorkflowRun & {
  /** Local receipt time is only for display, never for ordering attempts. */
  estimatedStart?: boolean
  activeTaskIds?: readonly string[]
}

type WorkflowStore = {
  /** Runs keyed by source session, transcript owner, and CLI task id. */
  runs: Record<string, TrackedRun>
  definitions: WorkflowDefinition[]
  definitionsLoading: boolean
  definitionsError: string | null
  history: WorkflowRunSummary[]
  historyLoading: boolean
  /** Task id of the run the workflow panel is showing, if any. */
  openRunId: string | null

  /** Return the accepted attempt, false for a rejected frame, or undefined for an ordinary task. */
  handleTaskEvent(
    sessionId: string,
    subtype: 'task_started' | 'task_progress' | 'task_notification',
    data: unknown,
  ): WorkflowRun | false | undefined
  syncActiveTasks(sessionId: string, taskIds: string[]): string[]
  clearSession(sessionId: string): void
  hydrateSession(sessionId: string): Promise<void>
  hydrateOwnerSession(
    sourceSessionId: string,
    ownerAliases: string[],
    targetSessionId: string,
    options?: { includeRoot?: boolean },
  ): Promise<void>
  openRun(taskId: string | null): void
  loadDefinitions(cwd?: string): Promise<void>
  loadHistory(sessionId?: string): Promise<void>
}

export function workflowRunIdentity(
  sourceSessionId: string,
  ownerAgentId: string | undefined,
  taskId: string,
): string {
  return JSON.stringify([sourceSessionId, ownerAgentId ?? null, taskId])
}

export const useWorkflowStore = create<WorkflowStore>((set, get) => ({
  runs: {},
  definitions: [],
  definitionsLoading: false,
  definitionsError: null,
  history: [],
  historyLoading: false,
  openRunId: null,

  handleTaskEvent(sessionId, subtype, data) {
    // A run we already track is identified by its task id alone. The terminal
    // `task_notification` the CLI emits carries no task_type, workflow_name or
    // workflow_progress (print.ts builds it from the notification XML), so
    // re-deriving "is this a workflow" from the payload would drop it and the
    // run would sit at "running" forever.
    if (!data || typeof data !== 'object') return
    const payload = data as Record<string, unknown>
    const taskId = readString(payload.task_id ?? payload.taskId)
    if (!taskId) return
    const owner = readString(payload.owner_agent_id ?? payload.ownerAgentId)
    const state = get()
    const key = workflowRunIdentity(sessionId, owner, taskId)
    const existing = state.runs[key]
    const scope = Object.entries(state.runs).filter(([, run]) => run.sourceSessionId === sessionId)
    if (!existing && scope.some(([, run]) => run.ownerAgentId === owner && retiredTaskIds.get(run)?.has(taskId))) return false
    const event = parseWorkflowTaskEvent(sessionId, subtype, data, !!existing)
    if (!owner && !existing && subtype !== 'task_started' &&
        scope.some(([, run]) => run.ownerAgentId && run.taskId === taskId)) return false
    if (!event) return
    const source = readString(payload.session_id ?? payload.sessionId)
    if (source && source !== sessionId) return false
    if (subtype === 'task_notification' && event.status === 'running' && payload.status !== 'running') return false
    if (existing?.runId && event.runId && existing.runId !== event.runId) return false
    if (existing && existing.status !== 'running') return event.status === existing.status ? existing : false
    if (existing && event.status === 'running' && !visibleAttempt(existing)) return false
    const peers = scope.filter(([id, run]) => id !== key && run.ownerAgentId === owner && event.runId && run.runId === event.runId)
    if (!owner && !existing && !peers.length && subtype !== 'task_started' && event.runId &&
        scope.some(([, run]) => run.ownerAgentId && run.runId === event.runId)) return false
    if (peers.length && (existing || !peers.every(([, run]) =>
      replacesAttempt(state.runs, run, taskId, event.startedAt, subtype === 'task_started')))) return false

    event.workflowName ??= peers[0]?.[1].workflowName
    const merged = mergeRun(existing, event)
    if (merged === existing) return existing
    const runs = { ...state.runs, [key]: merged }
    for (const [id] of peers) delete runs[id]
    rememberAttempts(merged, existing ? [[key, existing]] : peers)
    const movePanel = peers.some(([, run]) => run.taskId === state.openRunId) &&
      !Object.values(runs).some(run => run.taskId === state.openRunId)
    set({ runs, openRunId: movePanel ? taskId : state.openRunId })
    return merged
  },

  syncActiveTasks(sessionId, taskIds) {
    const runs = { ...get().runs }
    const scope = Object.values(runs).filter(run => run.sourceSessionId === sessionId)
    const active = new Set(taskIds)
    // A delayed snapshot containing a retired id cannot settle its replacement.
    // The id may still be in use by another owner in this session.
    for (const run of scope) {
      const retired = retiredTaskIds.get(run)
      if (run.status !== 'running' || !retired || !visibleAttempt(run)) continue
      if (taskIds.some(id => retired.has(id) && !scope.some(other => other.taskId === id))) active.add(run.taskId)
    }
    const current = [...active]
    let changed = false
    for (const [key, run] of Object.entries(runs)) {
      if (run.sourceSessionId !== sessionId || !run.runId) continue
      const previous = run.activeTaskIds
      if (previous?.length === current.length && previous.every((id, i) => id === current[i])) continue
      const updated = { ...run, activeTaskIds: current }
      if (isReconstructedRun(run)) reconstructedRuns.add(updated)
      if (authoritativeProgressRuns.has(run)) authoritativeProgressRuns.add(updated)
      rememberAttempts(updated, [[key, run]])
      runs[key] = updated
      changed = true
    }
    if (changed) set({ runs })
    return current
  },

  /**
   * Load a session's finished runs from disk.
   *
   * Live progress only exists while a run is happening, so a session reopened
   * later showed no workflow at all. This fills that in from the per-agent
   * sidecars the CLI persisted. A matching terminal receipt settles a live
   * attempt that missed its last event during a disconnect.
   */
  async hydrateSession(sessionId) {
    const requestEpoch = Symbol()
    hydrateEpochBySession.set(sessionId, requestEpoch)
    try {
      const { runs } = await workflowsApi.sessionRuns(sessionId)
      if (hydrateEpochBySession.get(sessionId) !== requestEpoch) return
      const rootRuns = runs.filter(run => !run.ownerAgentId)
      if (rootRuns.length === 0) return
      set(state => {
        const next = { ...state.runs }
        let changed = false
        let openRunId = state.openRunId
        for (const run of rootRuns) {
          const update = upsertReconstructedRun(next, sessionId, sessionId, run)
          if (!update.changed) continue
          changed = true
          if (openRunId && update.replacedTaskIds.includes(openRunId)) {
            openRunId = run.taskId
          }
        }
        return changed ? { runs: next, openRunId } : state
      })
    } catch {
      // History is an enhancement; a session that cannot load it still works.
    } finally {
      if (hydrateEpochBySession.get(sessionId) === requestEpoch) hydrateEpochBySession.delete(sessionId)
    }
  },

  async hydrateOwnerSession(sourceSessionId, ownerAliases, targetSessionId, options) {
    if (ownerAliases.length === 0 && !options?.includeRoot) return
    const scopeKey = workflowOwnerHydrateScope(sourceSessionId, targetSessionId)
    const requestEpoch = Symbol()
    ownerHydrateEpochByScope.set(scopeKey, requestEpoch)
    try {
      const { runs } = await workflowsApi.sessionRuns(sourceSessionId)
      if (ownerHydrateEpochByScope.get(scopeKey) !== requestEpoch) return
      const aliases = new Set(ownerAliases)
      const ownerRuns = runs.filter(run => (
        (run.ownerAgentId !== undefined && aliases.has(run.ownerAgentId)) ||
        (options?.includeRoot === true && run.ownerAgentId === undefined)
      ))
      if (ownerRuns.length === 0) return
      set(state => {
        const next = { ...state.runs }
        let changed = false
        let openRunId = state.openRunId
        for (const run of ownerRuns) {
          const update = upsertReconstructedRun(
            next,
            targetSessionId,
            sourceSessionId,
            run,
          )
          if (!update.changed) continue
          changed = true
          if (openRunId && update.replacedTaskIds.includes(openRunId)) {
            openRunId = run.taskId
          }
        }
        return changed ? { runs: next, openRunId } : state
      })
    } catch {
      // Agent history remains usable when workflow reconstruction is absent.
    } finally {
      if (ownerHydrateEpochByScope.get(scopeKey) === requestEpoch) ownerHydrateEpochByScope.delete(scopeKey)
    }
  },

  clearSession(sessionId) {
    hydrateEpochBySession.delete(sessionId)
    const cancelHistory = historyRequest && (!historyRequest.sessionId || historyRequest.sessionId === sessionId)
    if (cancelHistory) historyRequest = undefined
    for (const scopeKey of ownerHydrateEpochByScope.keys()) {
      const [sourceSessionId, targetSessionId] = JSON.parse(scopeKey) as [string, string]
      if (sourceSessionId === sessionId || targetSessionId === sessionId) {
        ownerHydrateEpochByScope.delete(scopeKey)
      }
    }
    set(state => {
      const kept: Record<string, WorkflowRun> = {}
      let removed = false
      for (const [taskId, run] of Object.entries(state.runs)) {
        if (run.sessionId === sessionId || run.sourceSessionId === sessionId) {
          removed = true
          continue
        }
        kept[taskId] = run
      }
      const history = state.history.filter(run => run.sessionId !== sessionId)
      if (!removed && history.length === state.history.length && !cancelHistory) return state
      const keepOpen = Object.values(kept).some(run => run.taskId === state.openRunId)
      return {
        runs: removed ? kept : state.runs,
        openRunId: keepOpen ? state.openRunId : null,
        history,
        historyLoading: cancelHistory ? false : state.historyLoading,
      }
    })
  },

  openRun(taskId) {
    set({ openRunId: taskId })
  },

  async loadDefinitions(cwd) {
    set({ definitionsLoading: true, definitionsError: null })
    try {
      const { workflows } = await workflowsApi.list(cwd)
      set({ definitions: workflows, definitionsLoading: false })
    } catch (error) {
      set({
        definitionsLoading: false,
        definitionsError:
          error instanceof Error ? error.message : 'Failed to load workflows',
      })
    }
  },

  async loadHistory(sessionId) {
    const request = { sessionId }
    historyRequest = request
    set({ historyLoading: true })
    try {
      const { runs } = await workflowsApi.listRuns({ sessionId, limit: MAX_HISTORY_RUNS })
      if (historyRequest !== request) return
      const unique = new Map<string, WorkflowRunSummary>()
      for (const run of runs) {
        const key = JSON.stringify([run.sessionId, run.runId])
        const previous = unique.get(key)
        if (!previous || previous.startedAt < run.startedAt) unique.set(key, run)
      }
      const history = [...unique.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, MAX_HISTORY_RUNS)
      set({ history, historyLoading: false })
    } catch {
      if (historyRequest === request) set({ historyLoading: false })
    } finally {
      if (historyRequest === request) historyRequest = undefined
    }
  },
}))

function workflowOwnerHydrateScope(
  sourceSessionId: string,
  targetSessionId: string,
): string {
  return JSON.stringify([sourceSessionId, targetSessionId])
}


/**
 * Turn a disk-reconstructed run into the shape the panel renders.
 *
 * Run and agent lifecycle state comes from the server's transcript/journal
 * reconstruction. Per-agent token counts are not durably available, so they
 * remain empty instead of being invented.
 */
function reconstructedToRun(
  sessionId: string,
  sourceSessionId: string,
  run: ReconstructedWorkflowRun,
): WorkflowRun {
  const phases = new Map<number, string | undefined>()
  const progress: WorkflowProgressEvent[] = run.progress?.length ? [...run.progress] : []
  const memberIds = new Map<number, string | null>()
  for (const agent of run.agents) {
    const previous = memberIds.get(agent.agentIndex)
    memberIds.set(agent.agentIndex, previous === undefined || previous === agent.agentId ? agent.agentId : null)
  }

  if (progress.length === 0) {
    for (const agent of run.agents) {
      if (!phases.has(agent.phaseIndex)) {
        phases.set(agent.phaseIndex, agent.phaseTitle)
      }
    }
    for (const [index, title] of [...phases.entries()].sort(([a], [b]) => a - b)) {
      progress.push({
        type: 'workflow_phase',
        index,
        // Left empty rather than invented when the run never recorded a phase
        // title, so the renderer can fall back to something meaningful. Filling
        // in "Phase 0" here hid that the title was simply unknown.
        title: title ?? '',
      })
    }
    for (const agent of run.agents) {
      progress.push({
        type: 'workflow_agent',
        index: agent.agentIndex,
        label: agent.label,
        state: agent.state,
        phaseIndex: agent.phaseIndex,
        ...(agent.phaseTitle ? { phaseTitle: agent.phaseTitle } : {}),
        agentId: agent.agentId,
        // Legacy sidecars copied the workflow summary to every unfinished row.
        ...(agent.error && agent.error !== run.error ? { error: agent.error } : {}),
        ...(agent.skipped ? { skipped: true } : {}),
      })
    }
  }

  const agentCount = new Set(
    progress
      .filter((event): event is WorkflowAgentEvent => event.type === 'workflow_agent')
      .map(event => event.index),
  ).size

  const reconstructed: WorkflowRun = {
    taskId: run.taskId,
    sourceSessionId,
    ...(run.ownerAgentId ? { ownerAgentId: run.ownerAgentId } : {}),
    sessionId,
    runId: run.runId,
    workflowName: run.workflowName,
    status: run.status,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
    agentCount,
    totalTokens: 0,
    toolCalls: 0,
    progress: mergeProgress([], progress, run.status, memberIds),
    ...(run.result ? { result: run.result } : {}),
    ...(run.error ? { error: run.error } : {}),
  }
  reconstructedRuns.add(reconstructed)
  if (hasAuthoritativeProgress(run)) {
    authoritativeProgressRuns.add(reconstructed)
  }
  return reconstructed
}

function isReconstructedRun(run: WorkflowRun): boolean {
  return reconstructedRuns.has(run)
}

function rememberAttempts(run: WorkflowRun, entries: Array<[string, WorkflowRun]>) {
  const retired = new Set<string>()
  for (const [, previous] of entries) {
    for (const id of retiredTaskIds.get(previous) ?? []) retired.add(id)
    if (run.taskId !== previous.taskId) retired.add(previous.taskId)
  }
  if (retired.size > 0) retiredTaskIds.set(run, retired)
}

function launchTime(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < 8.64e15 ? value : undefined
}

// Called only after matching the source session, transcript owner and run.
// A bare task id in the snapshot can belong to another workflow or worker.
function replacesAttempt(
  runs: Record<string, TrackedRun>, previous: TrackedRun, taskId: string, startedAt: number | undefined, started: boolean,
): boolean {
  if (retiredTaskIds.get(previous)?.has(taskId)) return false
  if (!previous.estimatedStart && launchTime(previous.startedAt) && startedAt) return startedAt > previous.startedAt
  if (started) return true
  const active = previous.activeTaskIds
  return !!active?.includes(taskId) && !active.includes(previous.taskId) &&
    !Object.values(runs).some(run => run.sourceSessionId === previous.sourceSessionId && run.taskId === taskId)
}

function upsertReconstructedRun(
  next: Record<string, TrackedRun>,
  targetSessionId: string,
  sourceSessionId: string,
  run: ReconstructedWorkflowRun,
): { changed: boolean; replacedTaskIds: string[] } {
  const sameRunEntries = Object.entries(next).filter(([, candidate]) => (
    candidate.sourceSessionId === sourceSessionId &&
    candidate.ownerAgentId === run.ownerAgentId &&
    candidate.runId === run.runId
  ))
  const unchanged = { changed: false, replacedTaskIds: [] }
  const key = workflowRunIdentity(sourceSessionId, run.ownerAgentId, run.taskId)
  const exact = next[key]
  if (exact && exact.runId !== run.runId) return unchanged
  const existing = exact ?? sameRunEntries[0]?.[1]
  if (existing && retiredTaskIds.get(existing)?.has(run.taskId)) return unchanged
  if (exact && exact.status !== 'running' && exact.status !== run.status) return unchanged
  if (existing && !exact) {
    // Older sidecars can reuse a run's original timestamp. Only compare
    // durable updates in that case, never a WebSocket receipt time.
    const updatedSnapshot = isReconstructedRun(existing) && existing.status === run.status && existing.startedAt === run.startedAt &&
      launchTime(run.startedAt) && run.updatedAt > existing.updatedAt && hasAuthoritativeProgress(run)
    if (run.taskId === run.runId ||
        (!updatedSnapshot && !replacesAttempt(next, existing, run.taskId, launchTime(run.startedAt), false))) return unchanged
  }
  const reconstructed: TrackedRun = reconstructedToRun(targetSessionId, sourceSessionId, run)
  if (run.taskId === run.runId) reconstructed.estimatedStart = true
  if (exact?.activeTaskIds) reconstructed.activeTaskIds = exact.activeTaskIds
  if (exact && !isReconstructedRun(exact)) {
    const learnedStart = exact.estimatedStart && run.taskId !== run.runId && launchTime(run.startedAt)
    const live = learnedStart ? { ...exact, startedAt: run.startedAt, estimatedStart: false } : exact
    if (exact.status !== 'running' || run.status === 'running') {
      // A notification can precede the exact output on disk. Only fill gaps
      // for this same terminal attempt, never revive it or replay a task.
      const progress = live.status !== 'running' && hasAuthoritativeProgress(run)
        ? mergeProgress(live.progress, reconstructed.progress, live.status)
        : live.progress
      if (live === exact && progress === exact.progress) return unchanged
      const updated = { ...live, progress }
      rememberAttempts(updated, [[key, exact]])
      next[key] = updated
      return { changed: true, replacedTaskIds: [] }
    }
    const progress = !exact.progress.length
      ? reconstructed.progress
      : mergeProgress(exact.progress, hasAuthoritativeProgress(run) ? reconstructed.progress : [], run.status)
    const settled = {
      ...live,
      status: run.status,
      updatedAt: run.updatedAt,
      endedAt: run.endedAt,
      result: run.result,
      error: run.error,
      progress,
      agentCount: Math.max(exact.agentCount, reconstructed.agentCount),
    }
    rememberAttempts(settled, sameRunEntries)
    next[key] = settled
    return { changed: true, replacedTaskIds: [] }
  }

  // Keep an exact task-output snapshot through a transient output-file read
  // miss. A resumed attempt has a different task id, so its newer sidecar
  // shape still replaces the previous attempt.
  if (
    existing &&
    existing.taskId === run.taskId &&
    authoritativeProgressRuns.has(existing) &&
    !hasAuthoritativeProgress(run)
  ) {
    reconstructed.progress = mergeProgress(existing.progress, [], run.status)
    reconstructed.agentCount = existing.agentCount
    authoritativeProgressRuns.add(reconstructed)
  }

  if (
    sameRunEntries.length === 1 &&
    sameRunEntries[0]?.[0] === key &&
    existing &&
    sameReconstructedRun(existing, reconstructed)
  ) {
    return { changed: false, replacedTaskIds: [] }
  }

  const replacedTaskIds = sameRunEntries.map(([, candidate]) => candidate.taskId)
  for (const [candidateKey] of sameRunEntries) delete next[candidateKey]
  rememberAttempts(reconstructed, sameRunEntries)
  next[key] = reconstructed
  return { changed: true, replacedTaskIds }
}

function hasAuthoritativeProgress(run: ReconstructedWorkflowRun): boolean {
  return Boolean(
    run.progress?.some(event => event.type === 'workflow_agent'),
  )
}

function sameReconstructedRun(before: WorkflowRun, after: WorkflowRun): boolean {
  return (
    before.taskId === after.taskId &&
    before.sourceSessionId === after.sourceSessionId &&
    before.ownerAgentId === after.ownerAgentId &&
    before.sessionId === after.sessionId &&
    before.runId === after.runId &&
    before.workflowName === after.workflowName &&
    before.status === after.status &&
    before.startedAt === after.startedAt &&
    before.updatedAt === after.updatedAt &&
    before.endedAt === after.endedAt &&
    before.agentCount === after.agentCount &&
    before.result === after.result &&
    before.error === after.error &&
    sameProgress(before.progress, after.progress)
  )
}

function sameProgress(
  before: WorkflowProgressEvent[],
  after: WorkflowProgressEvent[],
): boolean {
  if (before.length !== after.length) return false
  return before.every(
    (event, index) => JSON.stringify(event) === JSON.stringify(after[index]),
  )
}

// ── Selectors ────────────────────────────────────────────────────────────────

export function visibleAttempt(run: TrackedRun) {
  return run.status !== 'running' || !run.activeTaskIds?.length || run.activeTaskIds.includes(run.taskId)
}

export type WorkflowMemberStatus = 'pending' | 'queued' | 'running' | 'completed' | 'failed'
  | 'skipped' | 'interrupted' | 'notStarted'

/** The run receipt also settles unfinished slots, without a member result. */
export function workflowMemberStatus(agent: WorkflowAgentEvent, status: WorkflowRunStatus): WorkflowMemberStatus {
  if (agent.blocked === true) return 'failed'
  if (agent.state === 'done' && agent.skipped !== true) return 'completed'
  const started = launchTime(agent.startedAt)
  const queued = launchTime(agent.queuedAt) && !started
  if (agent.state === 'error') {
    const error = readString(agent.error)
    if (agent.skipped === true && (error === 'skipped by user' || (!error && status !== 'stopped'))) return 'skipped'
    if (error || (agent.skipped !== true && status !== 'failed')) return 'failed'
  } else if (status === 'running' && agent.state !== 'done') {
    if (agent.state === 'progress' || started) return 'running'
    return queued ? 'queued' : 'pending'
  }
  return queued ? 'notStarted' : 'interrupted'
}

/** Check legacy root receipts against the same attempts used by the panel. */
export function rootWorkflowTaskFilter(sessionId: string) {
  const runs = Object.values(useWorkflowStore.getState().runs).filter(run => run.sourceSessionId === sessionId)
  return (task: { taskId: string; workflowRunId?: string; status: WorkflowRunStatus }) => {
    if (!task.workflowRunId) return true
    const current = runs.find(run => !run.ownerAgentId && run.runId === task.workflowRunId)
    if (current) return current.taskId === task.taskId && visibleAttempt(current) &&
      (current.status === 'running' || task.status === current.status)
    return !runs.some(run => run.taskId === task.taskId && (run.ownerAgentId || run.runId))
  }
}

export function runsForSession(
  state: Pick<WorkflowStore, 'runs'>,
  sessionId: string,
): WorkflowRun[] {
  return Object.values(state.runs)
    .filter(run => run.sourceSessionId === sessionId && !run.ownerAgentId && visibleAttempt(run))
    .sort((a, b) => b.startedAt - a.startedAt)
}

export function runsForOwner(
  state: Pick<WorkflowStore, 'runs'>,
  sourceSessionId: string,
  ownerAliases: string[],
): WorkflowRun[] {
  const aliases = new Set(ownerAliases)
  return Object.values(state.runs)
    .filter(run => (
      run.sourceSessionId === sourceSessionId &&
      run.ownerAgentId !== undefined &&
      aliases.has(run.ownerAgentId) && visibleAttempt(run)
    ))
    .sort((a, b) => b.startedAt - a.startedAt)
}

export function activeRunForSession(
  state: Pick<WorkflowStore, 'runs'>,
  sessionId: string,
): WorkflowRun | null {
  return (
    runsForSession(state, sessionId).find(run => run.status === 'running') ?? null
  )
}

/**
 * Fold a run's flat progress rows into phases.
 *
 * Agents emitted before any `phase()` call carry no `phaseIndex`; they are
 * grouped under a synthetic phase rather than dropped, so a script that never
 * calls `phase()` still shows all of its agents.
 */
export function groupRunPhases(run: WorkflowRun): {
  phases: WorkflowPhaseGroup[]
  ungrouped: WorkflowAgentEvent[]
} {
  const byIndex = new Map<number, WorkflowPhaseGroup>()
  const ungrouped: WorkflowAgentEvent[] = []

  for (const event of run.progress) {
    if (event.type === 'workflow_phase') {
      if (!byIndex.has(event.index)) {
        byIndex.set(event.index, {
          index: event.index,
          title: event.title,
          agents: [],
        })
      }
      continue
    }
    if (event.phaseIndex === undefined) {
      ungrouped.push(event)
      continue
    }
    const group = byIndex.get(event.phaseIndex) ?? {
      index: event.phaseIndex,
      title: event.phaseTitle ?? `Phase ${event.phaseIndex}`,
      agents: [],
    }
    group.agents.push(event)
    byIndex.set(event.phaseIndex, group)
  }

  return {
    phases: [...byIndex.values()].sort((a, b) => a.index - b.index),
    ungrouped,
  }
}

/** Fraction of a run's agents that have settled, for the progress bar. */
export function runCompletion(run: WorkflowRun): number {
  const agents = run.progress.filter(
    (event): event is WorkflowAgentEvent => event.type === 'workflow_agent',
  )
  if (agents.length === 0) return run.status === 'running' ? 0 : 1
  const settled = agents.filter(
    agent => agent.state === 'done' || agent.state === 'error',
  ).length
  return settled / agents.length
}

// ── Event parsing ────────────────────────────────────────────────────────────

type ParsedEvent = {
  subtype: 'task_started' | 'task_progress' | 'task_notification'
  taskId: string
  sessionId: string
  sourceSessionId: string
  ownerAgentId?: string
  runId?: string
  startedAt?: number
  workflowName?: string
  description?: string
  status?: WorkflowRunStatus
  progress: WorkflowProgressEvent[]
  totalTokens?: number
  toolCalls?: number
  result?: string
  error?: string
}

/**
 * Read a CLI task event, keeping only the ones that belong to a workflow.
 *
 * `task_progress` does not carry `task_type`, and the terminal
 * `task_notification` carries neither that nor `workflow_progress`. A run is
 * therefore recognised either by its workflow markers or — once `task_started`
 * has registered it — by its task id alone.
 */
export function parseWorkflowTaskEvent(
  sessionId: string,
  subtype: 'task_started' | 'task_progress' | 'task_notification',
  data: unknown,
  /** True when a run with this task id is already tracked. */
  known = false,
): ParsedEvent | null {
  if (typeof data !== 'object' || data === null) return null
  const payload = data as Record<string, unknown>
  const taskId = readString(payload.task_id ?? payload.taskId)
  if (!taskId) return null

  const taskType = readString(payload.task_type ?? payload.taskType)
  const workflowName = readString(payload.workflow_name ?? payload.workflowName)
  const runId = readString(payload.workflow_run_id ?? payload.workflowRunId)
  const progress = readProgress(payload.workflow_progress ?? payload.workflowProgress)
  const ownerAgentId = readString(payload.owner_agent_id ?? payload.ownerAgentId)
  const isWorkflow =
    known ||
    taskType === 'local_workflow' ||
    Boolean(workflowName) ||
    Boolean(runId) ||
    progress.length > 0
  if (!isWorkflow) return null

  const usage =
    typeof payload.usage === 'object' && payload.usage !== null
      ? (payload.usage as Record<string, unknown>)
      : undefined

  const terminal = subtype === 'task_notification'
  const status = terminal
    ? normalizeStatus(readString(payload.status))
    : 'running'
  const summary = readString(payload.summary)

  return {
    subtype,
    taskId,
    sessionId,
    sourceSessionId: sessionId,
    ...(ownerAgentId ? { ownerAgentId } : {}),
    runId,
    startedAt: launchTime(payload.started_at ?? payload.startedAt),
    workflowName,
    // A terminal notification's `summary` describes the outcome, not the run.
    // Letting it through as the description replaced "Survey Express
    // request/response helpers…" with `Dynamic workflow "…" failed: …` in a
    // single truncated line.
    description: terminal ? undefined : (summary ?? readString(payload.description)),
    status,
    progress,
    totalTokens: readNumber(usage?.total_tokens),
    toolCalls: readNumber(usage?.tool_uses),
    result: readString(payload.result),
    // The CLI's terminal event carries no `error` field — the reason a run
    // failed only ever arrives inside `summary`. Without this a failed run
    // showed a red badge and no explanation anywhere.
    error:
      readString(payload.error) ??
      (status === 'failed' || status === 'stopped' ? summary : undefined),
  }
}

/**
 * Apply one event to a run.
 *
 * Agent and phase rows are keyed by `type:index` and replaced in place, so a
 * run that emits thousands of token-count updates for twenty agents keeps
 * twenty rows. Returning the previous object unchanged when nothing moved is
 * what stops zustand subscribers from re-rendering on every heartbeat.
 */
function mergeRun(
  existing: TrackedRun | undefined,
  event: ParsedEvent,
): TrackedRun {
  const now = Date.now()
  const base: TrackedRun = existing ?? {
    taskId: event.taskId,
    sourceSessionId: event.sourceSessionId,
    ...(event.ownerAgentId ? { ownerAgentId: event.ownerAgentId } : {}),
    sessionId: event.sessionId,
    runId: event.runId,
    workflowName: event.workflowName ?? 'workflow',
    description: event.description,
    status: 'running',
    startedAt: event.startedAt ?? now,
    estimatedStart: !event.startedAt,
    updatedAt: now,
    agentCount: 0,
    totalTokens: 0,
    toolCalls: 0,
    progress: [],
  }

  if (base.status !== 'running') return base
  const status = event.status ?? base.status
  const progress = mergeProgress(base.progress, event.progress, status)

  const agentCount = progress.reduce(
    (max, row) => (row.type === 'workflow_agent' ? Math.max(max, row.index) : max),
    0,
  )
  const isTerminal = status !== 'running'

  const merged: TrackedRun = {
    ...base,
    ...(base.estimatedStart && event.startedAt ? { startedAt: event.startedAt, estimatedStart: false } : {}),
    runId: event.runId ?? base.runId,
    workflowName: event.workflowName ?? base.workflowName,
    description: event.description ?? base.description,
    status,
    updatedAt: now,
    endedAt: isTerminal ? (base.endedAt ?? now) : undefined,
    agentCount: Math.max(base.agentCount, agentCount),
    totalTokens: event.totalTokens ?? base.totalTokens,
    toolCalls: event.toolCalls ?? base.toolCalls,
    progress,
    result: event.result ?? base.result,
    error: event.error ?? base.error,
  }

  return hasChanged(base, merged) || base.estimatedStart !== merged.estimatedStart ? merged : base
}

function mergeProgress(
  before: WorkflowProgressEvent[],
  incoming: WorkflowProgressEvent[],
  status: WorkflowRunStatus,
  memberIds?: Map<number, string | null>,
): WorkflowProgressEvent[] {
  if (!incoming.length && status === 'running') return before
  const rows = new Map<string, WorkflowProgressEvent>()
  for (const row of [...before, ...incoming]) {
    const key = row.type + ':' + row.index
    const previous = rows.get(key)
    if (previous?.type === 'workflow_agent' && row.type === 'workflow_agent') {
      if (previous.agentId && row.agentId && previous.agentId !== row.agentId) {
        if (memberIds?.get(row.index) !== row.agentId) continue
      } else if (previous.state === 'progress' && row.state === 'start') {
        continue
      } else if (previous.state === 'done' || previous.state === 'error') {
        if (row.state === 'start' || row.state === 'progress') continue
        const outcome = workflowMemberStatus(previous, status)
        if (outcome !== 'interrupted' && outcome !== 'notStarted') continue
        const incomingStatus = workflowMemberStatus(row, status)
        if (incomingStatus === 'interrupted' || incomingStatus === 'notStarted') continue
      }
    }
    rows.set(key, row)
  }
  const next = [...rows.values()].slice(-MAX_PROGRESS_ROWS)
  // Mirror sidecar reconstruction when the last snapshot predates the
  // terminal receipt. Explicit results and cache hits take precedence.
  if (status !== 'running') {
    for (const [index, row] of next.entries()) {
      if (row.type !== 'workflow_agent' || row.state === 'done' || row.state === 'error') continue
      next[index] = {
        ...row,
        state: status === 'completed' ? 'done' : 'error',
        ...(status !== 'failed' ? { skipped: true } : {}),
      }
    }
  }
  return sameProgress(before, next) ? before : next
}

function hasChanged(before: WorkflowRun, after: WorkflowRun): boolean {
  return (
    before.progress !== after.progress ||
    before.status !== after.status ||
    before.totalTokens !== after.totalTokens ||
    before.toolCalls !== after.toolCalls ||
    before.agentCount !== after.agentCount ||
    before.result !== after.result ||
    before.error !== after.error ||
    before.workflowName !== after.workflowName ||
    before.description !== after.description ||
    before.runId !== after.runId
  )
}

function readProgress(value: unknown): WorkflowProgressEvent[] {
  if (!Array.isArray(value)) return []
  const rows: WorkflowProgressEvent[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const row = entry as Record<string, unknown>
    const index = readNumber(row.index)
    if (index === undefined || !Number.isSafeInteger(index) || index < 0) continue
    if (row.type === 'workflow_phase' && typeof row.title === 'string') {
      rows.push({
        type: 'workflow_phase',
        index,
        title: row.title,
        kind: row.kind === 'meta' || row.kind === 'script' ? row.kind : undefined,
      })
      continue
    }
    if (row.type === 'workflow_agent' && typeof row.label === 'string' &&
        (row.state === 'start' || row.state === 'progress' || row.state === 'done' || row.state === 'error')) {
      rows.push({ ...(row as unknown as WorkflowAgentEvent), index })
    }
  }
  return rows
}

function normalizeStatus(value: string | undefined): WorkflowRunStatus {
  switch (value) {
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'killed':
    case 'stopped':
      return 'stopped'
    default:
      return 'running'
  }
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
