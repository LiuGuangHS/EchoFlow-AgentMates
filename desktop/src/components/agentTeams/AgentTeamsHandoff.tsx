import { useMemo } from 'react'
import { Button } from '@/components/ui/Button'
import { useTranslation } from '@/i18n'
import { teamIdentityKey, useTeamStore } from '@/stores/teamStore'
import { teamMemberSessionId, type TeamWorkbenchSnapshot } from '@/types/team'
import { formatWorkbenchMessageTime } from './agentTeamsModel'
import { buildTeamHandoffs, type TeamTaskHandoff } from './teamHandoffModel'

/** Reuse only the already opened execution's cached TaskUpdate references. */
export function useTeamHandoffs(
  snapshot: TeamWorkbenchSnapshot,
  snapshots: TeamWorkbenchSnapshot[],
  selectedIndex: number,
  agentId?: string,
) {
  const session = agentId && teamMemberSessionId(agentId, teamIdentityKey(snapshot.team))
  const team = useTeamStore(state => session ? state.memberTeamBySession[session] : undefined)
  const anchors = useTeamStore(state => session ? state.memberTaskAnchorsBySession[session] : undefined)
  return useMemo(() => buildTeamHandoffs(snapshot, {
    previousSnapshots: snapshots.slice(0, Math.max(0, selectedIndex)),
    execution: agentId && team && anchors ? { agentId, team, anchors } : undefined,
  }), [agentId, anchors, selectedIndex, snapshot, snapshots, team])
}

export type OpenHandoffTask = (taskId: string, trigger: HTMLButtonElement) => void

function TaskLinks({ ids, onOpenTask }: { ids: string[]; onOpenTask?: OpenHandoffTask }) {
  const t = useTranslation()
  if (!ids.length) return <>—</>
  return ids.map(id => onOpenTask ? (
    <Button
      key={id}
      size="sm"
      variant="link"
      className="[[data-touch-h5]_&]:min-h-11 [[data-touch-h5]_&]:min-w-11"
      aria-label={t('agentTeams.handoff.viewTask', { task: id })}
      onClick={event => onOpenTask(id, event.currentTarget)}
    >
      #{id}
    </Button>
  ) : <span key={id}>#{id}</span>)
}

export function AgentTeamsHandoff({
  handoff, onOpenTask, onShowMessage, showTaskLink = false,
}: {
  handoff: TeamTaskHandoff
  onOpenTask?: OpenHandoffTask
  onShowMessage: (messageId: string) => void
  showTaskLink?: boolean
}) {
  const t = useTranslation()
  const { owner, assignment, report, update } = handoff
  const unknown = t('agentTeams.handoff.unknown')
  const name = owner?.inferred ? t('agentTeams.task.inferredOwner', { name: owner.label }) : owner?.label
  const sender = assignment?.selfClaim
    ? t('agentTeams.handoff.claimed')
    : assignment && t('agentTeams.handoff.from', { name: assignment.from })
  return (
    <section
      aria-label={t('agentTeams.handoff.title')}
      className="min-w-0 py-2 text-xs leading-relaxed text-[var(--color-text-secondary)] [overflow-wrap:anywhere]"
    >
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 [&_dd]:text-[var(--color-text-primary)]">
        <dt>{t('agentTeams.task.ownerLabel')}</dt>
        <dd>{name ?? (handoff.task.owner?.trim() ? `${handoff.task.owner} · ${unknown}` : unknown)}</dd>
        <dt>{t('agentTeams.handoff.status')}</dt>
        <dd>{t(`agentTeams.task.${handoff.state}`)}</dd>
        <dt>{t('agentTeams.task.dependsOn')}</dt>
        <dd className="flex flex-wrap gap-x-2"><TaskLinks ids={handoff.dependencyIds} onOpenTask={onOpenTask} /></dd>
        <dt>{t('agentTeams.handoff.downstream')}</dt>
        <dd className="flex flex-wrap gap-x-2"><TaskLinks ids={handoff.downstreamIds} onOpenTask={onOpenTask} /></dd>
        <dt>{t('agentTeams.handoff.assignment')}</dt>
        <dd>{sender ?? unknown}</dd>
        <dt>{t('agentTeams.handoff.receipt')}</dt>
        <dd>{t(`agentTeams.handoff.${handoff.receipt}`)}</dd>
        <dt>{t('agentTeams.handoff.acceptance')}</dt>
        <dd>{t(`agentTeams.handoff.${handoff.humanAcceptance}`)}</dd>
        {update && (
          <>
            <dt>{t('agentTeams.handoff.update')}</dt>
            <dd><time dateTime={update.timestamp}>{formatWorkbenchMessageTime(update.timestamp)}</time></dd>
          </>
        )}
        <dt>{t('agentTeams.handoff.report')}</dt>
        <dd>{report?.summary ?? unknown}</dd>
      </dl>
      {handoff.partial && <p className="mt-1 text-[11px]">{t('agentTeams.handoff.partial')}</p>}
      <div className="flex flex-wrap gap-x-3">
        {assignment && (
          <Button size="sm" variant="link" className="[[data-touch-h5]_&]:min-h-11" onClick={() => onShowMessage(assignment.messageId)}>
            {t('agentTeams.handoff.viewAssignment')}
          </Button>
        )}
        {report && (
          <Button size="sm" variant="link" className="[[data-touch-h5]_&]:min-h-11" onClick={() => onShowMessage(report.messageId)}>
            {t('agentTeams.handoff.viewReport')}
          </Button>
        )}
        {showTaskLink && onOpenTask && (
          <Button
            size="sm"
            variant="link"
            className="[[data-touch-h5]_&]:min-h-11"
            onClick={event => onOpenTask(handoff.task.id, event.currentTarget)}
          >
            {t('agentTeams.handoff.viewTask', { task: handoff.task.id })}
          </Button>
        )}
      </div>
    </section>
  )
}
