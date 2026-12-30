import { listMobileSessionActivity } from '../ws/handler.js'
import { cronScheduler } from './cronScheduler.js'
import { readSessionCompletionStates } from './sessionCollaborationHost.js'
import { loadMobileSessionActivity } from './mobileSessionActivity.js'
import type { ProjectSessionPreviews } from './projectSessionHistory.js'
import { sessionService } from './sessionService.js'
import { listTeamPlansAwaitingReview } from '../../utils/swarm/teamPlanStore.js'

/** Reuse the sidebar's hydrated rows. Only older leads need a local summary. */
export async function getTeamReviewSessions(
  preview?: ProjectSessionPreviews,
  archivedSessionIds?: readonly string[],
) {
  if (preview?.total === 0) return []
  const plans = await listTeamPlansAwaitingReview()
  if (!plans.length) return []
  const known = new Map(preview?.sessions.map(session => [session.id, session]))
  const archived = new Set(archivedSessionIds)
  const roots = preview && new Set(preview.projects.filter(project => project.total > 0).map(project => project.projectRoot))
  const resolved = await Promise.allSettled(plans.map(async plan => {
    if (archived.has(plan.sessionId)) return null
    const row = known.get(plan.sessionId)
    if (row) return row.archived ? null : { plan, session: row, inPreview: true }
    if (preview && preview.total === preview.sessions.length) return null
    const session = await sessionService.getSessionSummary(plan.sessionId)
    if (!session || session.archived || session.id !== plan.sessionId) return null
    // A stale plan must never introduce a project absent from the sidebar.
    if (roots && !roots.has(session.projectRoot || session.workDir || session.projectPath || 'unknown')) return null
    return { plan, session, inPreview: false }
  }))
  return resolved.flatMap(result =>
    result.status === 'fulfilled' && result.value ? [result.value] : [],
  )
}

/** Shared by the authenticated phone snapshot and background push delivery. */
export function getMobileSessionActivity() {
  return loadMobileSessionActivity({
    live: listMobileSessionActivity,
    completions: readSessionCompletionStates,
    runs: options => cronScheduler.getRunsPage(options),
    teamReviews: async () => (await getTeamReviewSessions()).map(({ plan }) => ({
      sessionId: plan.sessionId, addition: !!plan.parentPlanId,
    })),
  })
}
