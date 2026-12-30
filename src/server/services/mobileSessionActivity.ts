import { ApiError } from '../middleware/errorHandler.js'
import type { SessionCompletionState } from './sessionCollaborationService.js'
import type { CronScheduler } from './cronScheduler.js'

export type MobileSessionActivity = {
  id: string
  activityState: 'running' | 'waiting' | 'failed' | 'idle' | 'review'
  completedAt?: number
  terminalOutcome?: 'completed' | 'failed' | 'stopped'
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

/** Durable completion evidence supplements live state; it never invents running work. */
export function projectMobileSessionActivity(
  live: MobileSessionActivity[],
  completions: SessionCompletionState[],
  runs: ScheduledRun[],
  since: number,
  reviews: TeamPlanReview[] = [],
): MobileSessionActivity[] {
  const rows = new Map<string, MobileSessionActivity>()
  const outcomes = new Map<string, MobileSessionActivity['terminalOutcome']>()
  const latestRun = new Map<string, ScheduledRun>()
  for (const run of runs) {
    if (!run.sessionId) continue
    const previous = latestRun.get(run.sessionId)
    if (!previous || Date.parse(run.startedAt) > Date.parse(previous.startedAt)) latestRun.set(run.sessionId, run)
  }
  for (const [id, run] of latestRun) {
    const completedAt = Date.parse(run.completedAt ?? '')
    if (run.status === 'completed' && Number.isFinite(completedAt) && completedAt >= since) {
      rows.set(id, { id, activityState: 'idle', terminalOutcome: 'completed', completedAt })
    }
  }
  for (const completion of completions) {
    const completedAt = Date.parse(completion.completedAt ?? '')
    if (completion.state === 'completed' && Number.isFinite(completedAt) && completedAt >= since) {
      rows.set(completion.id, { id: completion.id, activityState: 'idle', terminalOutcome: 'completed', completedAt })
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
    const success = rows.get(activity.id)?.completedAt
    const completedAt = success !== undefined && activity.startedAt !== undefined && success < activity.startedAt
      ? undefined : success
    const settled = ['idle', 'review', 'failed'].includes(activity.activityState)
    const terminalOutcome = activity.activityState === 'failed' ? 'failed'
      : completedAt !== undefined ? 'completed' : outcomes.get(activity.id)
    rows.set(activity.id, {
      ...current,
      ...(settled && terminalOutcome ? { terminalOutcome } : {}),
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
  const pending = terminalWrites
  return projectMobileSessionActivity(
    deps.live(),
    pending?.size ? completions.filter(item => !pending.has(item.id)) : completions,
    pending?.size ? runs.filter(run => !run.sessionId || !pending.has(run.sessionId)) : runs,
    since,
    reviews,
  )
}
