import { ApiError } from '../middleware/errorHandler.js'
import { taskRunNotificationAllowed, type ScheduledRunNotice } from '../../shared/taskSchedule.js'
import type { SessionCompletionState } from './sessionCollaborationService.js'
import type { CronScheduler } from './cronScheduler.js'

export type MobileSessionActivity = {
  id: string
  activityState: 'running' | 'waiting' | 'failed' | 'idle' | 'review'
  completedAt?: number
  terminalOutcome?: 'completed' | 'failed' | 'stopped'
  scheduledResult?: true
  scheduledRuns?: ScheduledRunNotice[]
  startedAt?: number
  lastProgressAt?: number
  stalled?: boolean
  requestId?: string
  requestInstanceId?: string
  toolName?: string
  preview?: string
  autoAnswerDeadline?: number | null
  /** A decision that is not a tool permission: the lead's team plan waits for approval. */
  decision?: 'team_plan'
}
/** A team plan the lead submitted; its lead does nothing more until a person decides. */
export type TeamPlanReview = { sessionId: string; addition: boolean }
type ScheduledRun = Awaited<ReturnType<CronScheduler['getRunsPage']>>['runs'][number]
type Dependencies = {
  live(): MobileSessionActivity[]
  completions(): Promise<SessionCompletionState[]>
  runs: CronScheduler['getRunsPage']
  teamReviews?: () => Promise<TeamPlanReview[]>
  now?: () => number
}

// The host observes a result before it reaches the collaboration store's
// write queue. Keep this read barrier scoped to the installed host.
let terminalWrites: ReadonlyMap<string, Promise<void>> | undefined

export function bindMobileTerminalWrites(writes: ReadonlyMap<string, Promise<void>>) {
  terminalWrites = writes
  return () => {
    if (terminalWrites === writes) terminalWrites = undefined
  }
}

async function waitForTerminalWrites(live: MobileSessionActivity[]) {
  if (!terminalWrites?.size || live.some(item => item.activityState === 'waiting')) return
  const pending = new Map(terminalWrites)
  for (const item of live) {
    if (item.activityState === 'running' || item.activityState === 'failed') pending.delete(item.id)
  }
  if (!pending.size) return
  // A host event can also dispatch unrelated inbox work. Bound the extra
  // wait to a fraction of a dashboard poll and always re-read live state.
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.all(pending.values()),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 500) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function scheduledNotice(run: ScheduledRun, since: number): ScheduledRunNotice | undefined {
  const { id, status } = run
  if (status !== 'completed' && status !== 'failed' && status !== 'timeout') return
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) return
  const completedAt = Date.parse(run.completedAt ?? '')
  const startedAt = Date.parse(run.startedAt)
  if (!Number.isFinite(completedAt) || completedAt < since ||
      !Number.isFinite(startedAt) || startedAt > completedAt) return

  // Legacy runs without a saved policy continue using ordinary session notices.
  const notify = 'notificationAllowed' in run ? run.notificationAllowed
    : 'notificationPolicy' in run && run.notificationPolicy !== undefined
      ? taskRunNotificationAllowed(run.notificationPolicy, run) : undefined
  if (typeof notify !== 'boolean') return
  return { runId: id, status, completedAt, notify }
}

/** Durable completion evidence supplements live state; it never invents running work. */
export function projectMobileSessionActivity(
  live: MobileSessionActivity[],
  completions: SessionCompletionState[],
  runs: ScheduledRun[],
  since: number,
  reviews: TeamPlanReview[] = [],
  pending?: ReadonlyMap<string, Promise<void>>,
): MobileSessionActivity[] {
  const rows = new Map<string, MobileSessionActivity>()
  const outcomes = new Map<string, MobileSessionActivity['terminalOutcome']>()
  const latestRun = new Map<string, ScheduledRun>()
  const notices = new Map<string, Map<string, ScheduledRunNotice>>()
  for (const run of runs) {
    if (!run.sessionId) continue
    const previous = latestRun.get(run.sessionId)
    if (!previous || Date.parse(run.startedAt) > Date.parse(previous.startedAt)) latestRun.set(run.sessionId, run)
    const notice = scheduledNotice(run, since)
    if (!notice) continue
    const group = notices.get(run.sessionId) ?? new Map<string, ScheduledRunNotice>()
    group.set(notice.runId, notice)
    notices.set(run.sessionId, group)
  }
  for (const [id, run] of latestRun) {
    if (pending?.has(id)) continue
    const completedAt = Date.parse(run.completedAt ?? '')
    if (run.status === 'completed' && Number.isFinite(completedAt) && completedAt >= since) {
      rows.set(id, {
        id, activityState: 'idle', terminalOutcome: 'completed', completedAt,
        ...(notices.get(id)?.has(run.id) && { scheduledResult: true }),
      })
    }
  }
  for (const completion of completions) {
    if (pending?.has(completion.id)) continue
    const completedAt = Date.parse(completion.completedAt ?? '')
    if (completion.state === 'completed' && Number.isFinite(completedAt) && completedAt >= since) {
      rows.set(completion.id, {
        id: completion.id, activityState: 'idle', terminalOutcome: 'completed', completedAt,
        ...(completion.scheduledResult && { scheduledResult: true }),
      })
    } else if (completion.state !== 'idle' && completion.state !== 'completed') {
      // A newer failed/stopped/in-flight foreground turn must not inherit the
      // scheduled run's earlier success on the same session.
      rows.delete(completion.id)
    }
    if (completion.state === 'failed' || completion.state === 'stopped') outcomes.set(completion.id, completion.state)
  }
  for (const activity of live) {
    // The runtime clock also finishes failed/stopped work. Only the persistent
    // successful-result projection may supply the dashboard completion field.
    const { completedAt: _runtimeFinishedAt, terminalOutcome: _runtimeOutcome, ...current } = activity
    const persisted = rows.get(activity.id)
    const success = persisted?.completedAt
    const completedAt = success !== undefined && activity.startedAt !== undefined && success < activity.startedAt
      ? undefined : success
    const settled = ['idle', 'review', 'failed'].includes(activity.activityState)
    const terminalOutcome = activity.activityState === 'failed' ? 'failed'
      : completedAt !== undefined ? 'completed' : outcomes.get(activity.id)
    rows.set(activity.id, {
      ...current,
      ...(settled && terminalOutcome ? { terminalOutcome } : {}),
      ...(settled && terminalOutcome === 'completed' && persisted?.scheduledResult && { scheduledResult: true }),
      ...(['idle', 'review'].includes(activity.activityState) && completedAt !== undefined ? { completedAt } : {}),
    })
  }
  for (const review of reviews) {
    const current = rows.get(review.sessionId)
    // A pending tool permission is answerable from the list itself; keep it.
    if (current?.activityState === 'waiting' && current.requestId) continue
    // The lead's turn may have ended ("completed"), but nothing runs until the
    // plan is approved, so the session waits on the user rather than being done.
    rows.set(review.sessionId, {
      id: review.sessionId,
      activityState: 'waiting',
      decision: 'team_plan',
      preview: review.addition ? '要追加的成员等你确认' : '团队组好了，等你确认',
      ...(current?.startedAt !== undefined ? { startedAt: current.startedAt } : {}),
      ...(current?.lastProgressAt !== undefined ? { lastProgressAt: current.lastProgressAt } : {}),
    })
  }
  // Preserve the single dashboard row and its current approval. Delivery
  // needs every result, even when two executions finish between polls.
  for (const [id, group] of notices) {
    const row = rows.get(id) ?? { id, activityState: 'idle' }
    const scheduledRuns = [...group.values()].sort((a, b) => a.completedAt - b.completedAt)
    rows.set(id, { ...row, scheduledRuns })
  }
  return [...rows.values()]
}

export async function loadMobileSessionActivity(deps: Dependencies): Promise<MobileSessionActivity[]> {
  // Covers today's local date in every phone timezone, including DST, without
  // loading the entire scheduled execution history on every foreground poll.
  const since = (deps.now?.() ?? Date.now()) - 48 * 60 * 60 * 1000
  const runs: ScheduledRun[] = []
  const cursors = new Set<string>()
  let cursor: string | undefined
  let revision: string | undefined
  do {
    const page = await deps.runs({ summaryOnly: true, completedAfterMs: since, limit: 500, ...(cursor ? { cursor } : {}) })
    if (page.reset || (revision !== undefined && page.revisionToken !== revision)) {
      throw ApiError.conflict('Scheduled history changed while reading mobile activity')
    }
    revision = page.revisionToken
    runs.push(...page.runs)
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) throw ApiError.conflict('Scheduled history cursor did not advance')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  // Read live state last so history I/O cannot age an approval snapshot.
  const reviews = deps.teamReviews ? await deps.teamReviews() : []
  if (terminalWrites?.size && !reviews.length) await waitForTerminalWrites(deps.live())
  const completions = await deps.completions()
  // If an approval bypassed the wait or the host is still busy, neither an
  // old foreground result nor a scheduled fallback proves this turn finished.
  // Individual durable runs remain available when a newer turn is settling.
  return projectMobileSessionActivity(deps.live(), completions, runs, since, reviews, terminalWrites)
}
