import { teamPlanDecision, type AttentionSnapshot, type SessionAttention } from '../../shared/sessionAttentionSnapshot.js'
import { listTeamPlansAwaitingReview } from '../../utils/swarm/teamPlanStore.js'
import { listSessionAttention, isSessionTurnStopped } from '../ws/handler.js'
import { isSideChatId } from './sideChatRegistry.js'
import { readSessionCompletionStates } from './sessionCollaborationHost.js'
import { sessionService } from './sessionService.js'
import { remoteHostIdentity } from './remoteHostDiagnostics.js'

const RECENT_COMPLETION_MS = 48 * 60 * 60 * 1000

/** No chat histories, scheduler pages, action payloads or execution bindings. */
export async function getSessionAttention(): Promise<AttentionSnapshot> {
  let complete = true
  const incomplete = () => { complete = false }
  const unavailable = (): never[] => {
    incomplete()
    return []
  }
  const [plans, completions] = await Promise.all([
    listTeamPlansAwaitingReview(incomplete).catch(unavailable),
    readSessionCompletionStates().catch(unavailable),
  ])
  const reviews = await Promise.all(plans.map(async plan => {
    try {
      const summary = await sessionService.getSessionSummary(plan.sessionId)
      if (summary && !summary.archived) return plan
    } catch {
      incomplete()
    }
  }))

  // Take the live snapshot after disk I/O. An older success cannot override
  // a failure, a more recent turn, or a decision that arrived during the read.
  const rows = new Map<string, SessionAttention>()
  const archived = new Set(sessionService.listArchivedSessionIds())
  for (const row of listSessionAttention()) {
    if (archived.has(row.id)) continue
    if (!row.complete) incomplete()
    rows.set(row.id, row)
  }
  for (const plan of reviews) {
    if (!plan) continue
    const id = plan.sessionId
    if (archived.has(id) || isSideChatId(id) || isSessionTurnStopped(id)) continue
    const row: SessionAttention = rows.get(id) ?? { id, activityState: 'waiting', decisions: [], complete: true }
    row.decisions.push(teamPlanDecision(plan))
    rows.set(id, row)
  }
  const since = Date.now() - RECENT_COMPLETION_MS
  for (const { id, state, completedAt } of completions) {
    if (state !== 'completed' || !completedAt || rows.has(id) || archived.has(id) ||
        isSideChatId(id) || isSessionTurnStopped(id)) continue
    const at = Date.parse(completedAt)
    if (at >= since) rows.set(id, { id, activityState: 'completed', completedAt: at, decisions: [], complete: true })
  }

  // A read-only installation can still show the list without durable reminders.
  let hostId: string | undefined
  try { hostId = remoteHostIdentity() } catch { /* No stable storage scope. */ }
  return { scope: 'attention', version: 1, hostId, complete, sessions: [...rows.values()] }
}
