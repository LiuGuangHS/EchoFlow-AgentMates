import { useShallow } from 'zustand/react/shallow'
import { StatusDot } from '@/components/ui/Badge'
import { useTranslation } from '../../i18n'
import { getPhoneWorkspace } from '../../lib/phoneWorkspace'
import { collectAttentionIds, useTeamReviewIds } from '../../lib/sessionAttention'
import { useChatStore } from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import type { LiveActivityMap } from '../mobile/useLiveSessionActivity'
import { readStoredProjectHidden } from './sidebarProjectPreferenceStorage'
import { getSessionProjectCompareKey, normalizePathKey } from './sidebarTaskGroups'

/**
 * A dot in the corner of the phone header's hamburger when a session other than
 * the one on screen is waiting for the person.
 *
 * The drawer (or Back on H5) leads to the marked row even for an unopened
 * session. The current session already has its card on screen.
 */
export function MobileAttentionDot({ activeSessionId, liveActivity }: {
  activeSessionId: string | null
  liveActivity?: LiveActivityMap
}) {
  const t = useTranslation()
  const reviews = useTeamReviewIds()
  const sessions = useSessionStore(state => state.sessions)
  const socketIds = useChatStore(useShallow(state => collectAttentionIds(state.sessions)))
  const waiting = new Set([...socketIds, ...reviews])
  liveActivity?.forEach((activity, id) => {
    if (activity === 'waiting') waiting.add(id)
  })
  if (activeSessionId) waiting.delete(activeSessionId)
  if (!waiting.size) return null

  const hidden = new Set([...readStoredProjectHidden()].map(normalizePathKey))
  const visible = sessions.some(row => waiting.has(row.id) && !row.archived &&
    !hidden.has(getSessionProjectCompareKey(row)))
  // H5 can receive a socket card before its session list has loaded.
  const unlistedCard = !visible && !getPhoneWorkspace() && socketIds.some(id =>
    waiting.has(id) && !sessions.some(row => row.id === id))
  if (!visible && !unlistedCard) return null

  return (
    <>
      <StatusDot
        tone="warning"
        size="md"
        data-testid="mobile-attention-dot"
        className="pointer-events-none absolute right-2 top-2"
      />
      <span className="sr-only">{t('sidebar.sessionNeedsAttention')}</span>
    </>
  )
}
