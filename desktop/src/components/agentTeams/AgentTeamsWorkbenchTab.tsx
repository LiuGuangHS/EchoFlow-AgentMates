import { useEffect, useLayoutEffect, useReducer, useRef } from 'react'
import { ArrowLeft } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { useTranslation } from '../../i18n'
import { getPhoneWorkspace } from '../../lib/phoneWorkspace'
import { subscribeConnection } from '../../api/connectionLifetime'
import { getTabLifetime, takeReturningTeamMember, useTabStore } from '../../stores/tabStore'
import { teamIdentityKey, useTeamStore } from '../../stores/teamStore'
import { AgentTeamsWorkbench } from './AgentTeamsWorkbench'

/**
 * The detached, full-window form of the workbench. It reads the same
 * per-session timeline the docked panel does, so switching between the two
 * keeps history position and the selected member.
 */
export function AgentTeamsWorkbenchTab({
  tabId,
  leadSessionId,
}: {
  tabId: string
  leadSessionId: string
}) {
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
    const snapshots = workbenchesBySession[leadSessionId]?.snapshots
    const team = snapshots?.at(-1)?.team
    const openedTeam = memberTeamBySession[member.sessionId]
    if (!team || teamIdentityKey(team) !== member.teamIncarnationId) return
    if (openedTeam) {
      if (openedTeam.name !== team.name) return
      const opened = openedTeam.members.find(row => row.agentId === member.teamMemberAgentId)
      const index = workbenchHistoryIndexBySession[leadSessionId]
      const selected = index == null ? team : snapshots?.[index]?.team
      const current = selected?.members.find(row => row.agentId === member.teamMemberAgentId)
      if (current && opened?.sessionId !== current.sessionId) return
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
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--color-border)] px-3 py-1.5">
        <Button
          variant="ghost"
          size="sm"
          icon={<ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />}
          onClick={() => useTabStore.getState().returnFromTeamWorkbench(tabId)}
        >
          {t('agentTeams.backToSession')}
        </Button>
      </div>
      <AgentTeamsWorkbench key={`${connection}:${view?.openedAt}`} sessionId={leadSessionId} tabView={view} />
    </div>
  )
}
