import { useShallow } from 'zustand/react/shallow'
import { listPendingPermissions, type PerSessionState } from '../stores/chatStore'
import { useSessionStore } from '../stores/sessionStore'
import { useTeamPlanStore } from '../stores/teamPlanStore'
import { getPhoneWorkspace } from './phoneWorkspace'

type AttentionSource = Pick<PerSessionState, 'pendingPermission' | 'pendingPermissions'> &
  Partial<Pick<PerSessionState, 'pendingComputerUsePermission' | 'pendingComputerUsePermissions'>>

/** Older paired computers can still have a pending request during global setup. */
export function pairedComputerUseRequests(session: AttentionSource | undefined) {
  const workspace = getPhoneWorkspace()
  if (!session || !workspace?.connected || workspace.projectRoot !== undefined) return []
  const requests = Object.values(session.pendingComputerUsePermissions ?? {})
  const mirror = session.pendingComputerUsePermission
  if (mirror && !session.pendingComputerUsePermissions?.[mirror.requestId]) requests.push(mirror)
  return requests
}

/**
 * Whether a session is parked on a decision only the user can make: a tool
 * approval, an AskUserQuestion card or an ExitPlanMode review. All three arrive
 * as `permission_request` and land in the same records that PermissionDialog,
 * AskUserQuestion and the composer render from, so a marker built on this can
 * never disagree with the card behind the tab.
 *
 * It reads the records, not `chatState`. `status(tool_executing)`,
 * `session_state(running)` and `content_start` overwrite `chatState` while the
 * request is still open. The paired workspace also exposes outstanding legacy
 * Computer Use requests in the session decision dock.
 */
export function sessionNeedsAttention(session: AttentionSource | undefined): boolean {
  return listPendingPermissions(session).length > 0 || pairedComputerUseRequests(session).length > 0
}

/** Team reviews can outlive the lead's turn. A resolved card supersedes a late
 * sidebar response only within the same plan and incarnation. */
export function useTeamReviewIds(): ReadonlySet<string> {
  const reviews = useSessionStore(state => state.teamReviews)
  return useTeamPlanStore(useShallow(({ bySession }) => {
    const ids = new Set<string>()
    for (const review of reviews ?? []) {
      const plan = bySession[review.sessionId]?.plan
      if (plan && plan.sessionId === review.sessionId &&
          plan.planId === review.planId && plan.incarnationId === review.incarnationId &&
          plan.revision >= review.revision && plan.state !== 'review_pending') continue
      ids.add(review.sessionId)
    }
    return ids
  }))
}

/** The ids among `ids` (every session by default) that are waiting on the user. */
export function collectAttentionIds(
  sessions: Readonly<Record<string, AttentionSource | undefined>>,
  ids: readonly string[] = Object.keys(sessions),
): string[] {
  return ids.filter((id) => sessionNeedsAttention(sessions[id]))
}

/**
 * The next waiting session after `activeId` in strip order, wrapping past the
 * end and never returning `activeId` itself. An `activeId` that is not in the
 * strip (Settings, a session with no tab) starts from the first entry.
 */
export function nextAttentionSessionId(
  orderedIds: readonly string[],
  attentionIds: ReadonlySet<string>,
  activeId: string | null,
): string | null {
  const start = activeId ? orderedIds.indexOf(activeId) : -1
  for (let step = 1; step <= orderedIds.length; step += 1) {
    const id = orderedIds[(start + step) % orderedIds.length]
    if (id !== undefined && id !== activeId && attentionIds.has(id)) return id
  }
  return null
}
