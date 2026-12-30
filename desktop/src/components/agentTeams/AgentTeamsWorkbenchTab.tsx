import { useEffect, useLayoutEffect, useReducer, useRef } from 'react'
import { ArrowLeft } from 'lucide-react'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { useTranslation } from '../../i18n'
import { getPhoneWorkspace } from '../../lib/phoneWorkspace'
import { subscribeConnection } from '../../api/connectionLifetime'
import { getActionablePermission, useChatStore } from '../../stores/chatStore'
import { getTabLifetime, takeReturningTeamMember, useTabStore } from '../../stores/tabStore'
import { teamIdentityKey, useTeamStore } from '../../stores/teamStore'
import { AgentTeamsWorkbench } from './AgentTeamsWorkbench'
import { snapshotWithHistoricalMembers } from './agentTeamsModel'

type WorkbenchTabProps = {
  tabId: string
  leadSessionId: string
}

function NativeTeamRequests({ tabId, leadSessionId }: WorkbenchTabProps) {
  const t = useTranslation()
  const requests = useTeamStore(state => {
    const timeline = state.workbenchesBySession[leadSessionId]
    if (state.workbenchHistoryIndexBySession[leadSessionId] != null || timeline?.source !== 'live' ||
        timeline.loading || timeline.error || timeline.disconnected) return
    const frame = timeline.snapshots.at(-1)
    if (!frame?.team.incarnationId || frame.team.name !== timeline.teamName ||
        frame.team.leadSessionId !== leadSessionId || frame.deletedAt || frame.native?.state !== 'running') return
    return frame.native.pendingApprovalIds
  })
  const canReturn = useTabStore(state => state.activeTabId === tabId &&
    state.tabs.some(tab => tab.sessionId === tabId && tab.type === 'team' && tab.sourceSessionId === leadSessionId) &&
    state.tabs.some(tab => tab.sessionId === leadSessionId && tab.type === 'session'))
  const count = useChatStore(state => {
    if (!canReturn || !requests?.length) return 0
    // The native projection can outlive a response. Only the leader's
    // synchronized permission list can tell which decisions remain open.
    const session = state.sessions[leadSessionId]
    let pending = 0
    for (const id of new Set(requests)) {
      if (typeof id !== 'string' || !id.startsWith('runtime:')) continue
      const request = getActionablePermission(session, id)
      if (request && request.agentId === undefined) pending++
    }
    return pending
  })
  return count > 0 ? (
    <Badge role="status" tone="warning" wrap>{t('agentTeams.pendingCount', { count })}</Badge>
  ) : null
}

/**
 * The detached, full-window form of the workbench. It reads the same
 * per-session timeline the docked panel does, so switching between the two
 * keeps history position and the selected member.
 */
export function AgentTeamsWorkbenchTab({ tabId, leadSessionId }: WorkbenchTabProps) {
  const t = useTranslation()
  const workbench = useRef<HTMLDivElement>(null)
  const view = useTabStore(() => getTabLifetime(tabId))
  const [connection, reset] = useReducer(value => value + 1, 0)
  useLayoutEffect(() => subscribeConnection(reset), [])
  const phone = !!getPhoneWorkspace()
  const needsRefresh = useTeamStore((state) =>
    phone || !state.workbenchesBySession[leadSessionId]?.snapshots.length,
  )
  const fetchTeamForSession = useTeamStore((state) => state.fetchTeamForSession)

  useLayoutEffect(() => {
    const member = takeReturningTeamMember(tabId)
    if (!member || member.teamLeadSessionId !== leadSessionId) return

    // Match the workbench's run even when replay is on a frame without an identity.
    const { workbenchesBySession, memberTeamBySession, workbenchHistoryIndexBySession } = useTeamStore.getState()
    const snapshots = workbenchesBySession[leadSessionId]?.snapshots ?? []
    const team = snapshots.at(-1)?.team
    const openedTeam = memberTeamBySession[member.sessionId]
    if (!team || teamIdentityKey(team) !== member.teamIncarnationId) return
    if (openedTeam) {
      if (openedTeam.name !== team.name) return
      const opened = openedTeam.members.find(row => row.agentId === member.teamMemberAgentId)
      // Match the canvas's historical roster when the displayed execution has exited.
      const index = workbenchHistoryIndexBySession[leadSessionId] ?? snapshots.length - 1
      const selected = snapshotWithHistoricalMembers(snapshots, index)
      const current = selected?.team.members.find(row => row.agentId === member.teamMemberAgentId)
      if (!opened || !current || opened.sessionId !== current.sessionId) return
    }

    const buttons = workbench.current?.querySelectorAll<HTMLButtonElement>('button[data-member-id]')
    Array.from(buttons ?? []).find(button => button.dataset.memberId === member.teamMemberAgentId)?.focus()
  }, [tabId, leadSessionId, view])

  // The phone may have missed events while the workbench was closed. Keep the
  // cached canvas visible while rechecking this lead when the tab opens.
  useEffect(() => {
    if (!needsRefresh || (phone && useTeamStore.getState().workbenchesBySession[leadSessionId]?.loading)) return
    void fetchTeamForSession(leadSessionId, { force: true, explicit: true })
  }, [fetchTeamForSession, needsRefresh, leadSessionId, phone])

  return (
    <div ref={workbench} className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--color-surface)]">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--color-border)] px-3 py-1.5">
        <Button
          variant="ghost"
          size="sm"
          icon={<ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />}
          onClick={() => useTabStore.getState().returnFromTeamWorkbench(tabId)}
        >
          {t('agentTeams.backToSession')}
        </Button>
        <NativeTeamRequests tabId={tabId} leadSessionId={leadSessionId} />
      </div>
      <AgentTeamsWorkbench key={`${connection}:${view?.openedAt}`} sessionId={leadSessionId} tabView={view} />
    </div>
  )
}
