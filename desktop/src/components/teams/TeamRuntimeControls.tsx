import { useState } from 'react'
import { ModelSelector } from '@/components/controls/ModelSelector'
import { Button } from '@/components/ui/Button'
import { Checkbox } from '@/components/ui/Checkbox'
import { useTranslation, type TranslationKey } from '@/i18n'
import { CLAUDE_OFFICIAL_PROVIDER_ID } from '@/constants/openaiOfficialProvider'
import { useTeamPlanStore, type TeamPlanEntry } from '@/stores/teamPlanStore'
import { useTeamStore } from '@/stores/teamStore'
import { formatDurationMs } from '@/lib/backgroundTasks'
import { captureTeamStop, isSessionTeamRunning, isTeamMemberHeld } from '@/lib/teamRunning'
import type { TeamMemberChoice, TeamRuntimeControl } from '@/api/teamPlans'
import type { RuntimeSelection } from '@/types/runtime'

const memberStatus: Record<TeamRuntimeControl['members'][number]['state'], TranslationKey> = {
  completed: 'agentTeams.phase.completed',
  waiting_approval: 'permission.awaitingApproval',
  start_failed: 'delegation.state.failed',
  resuming: 'delegation.launching',
  stopped: 'agentTeams.member.stopped',
  unknown: 'session.activity.status.unknown',
  idle: 'agentTeams.member.idle',
  running: 'agentTeams.member.working',
  paused: 'delegation.paused',
}

function selection(runtime: Required<TeamMemberChoice>['runtime']): RuntimeSelection {
  return {
    modelId: runtime.modelId,
    providerId: runtime.providerId === CLAUDE_OFFICIAL_PROVIDER_ID ? null : runtime.providerId,
    effortLevel: runtime.effortLevel as RuntimeSelection['effortLevel'],
  }
}

function selectionKey(entry: TeamPlanEntry) {
  return JSON.stringify([entry.plan?.sessionId, entry.plan?.teamName, captureTeamStop(entry), entry.plan?.revision])
}

/** Mounted alongside the plan card, which owns the session's plan refresh. */
export function TeamRuntimeControls({ sessionId }: { sessionId: string }) {
  const entry = useTeamPlanStore(state => state.bySession[sessionId])
  const running = useTeamStore(state => isSessionTeamRunning(sessionId, entry, state.workbenchesBySession[sessionId]))
  if (!entry?.control || entry.plan?.state !== 'running' || entry.plan.sessionId !== sessionId) return null
  const key = selectionKey(entry)
  const apply = (action: 'pause' | 'resume', members?: TeamMemberChoice[]) => {
    // The store takes its target from the current entry, which may have been
    // replaced between rendering this button and dispatching the click.
    const store = useTeamPlanStore.getState()
    const current = store.bySession[sessionId]
    if (!current?.control || current.control.state !== entry.control?.state || selectionKey(current) !== key) return
    if (action === 'pause' && !isSessionTeamRunning(sessionId, current, useTeamStore.getState().workbenchesBySession[sessionId])) return
    void store.control(sessionId, action, members)
  }
  return <MemberSelection key={key} apply={apply} running={running}
    control={entry.control} busy={entry.busy} error={entry.error}
    confirmed={!entry.loading && !entry.conflict && !entry.error} />
}

function MemberSelection({ apply, running, control, busy, error, confirmed }: {
  apply: (action: 'pause' | 'resume', members?: TeamMemberChoice[]) => void
  running: boolean
  control: TeamRuntimeControl
  busy: boolean
  error: string | null
  confirmed: boolean
}) {
  const t = useTranslation()
  const [choices, setChoices] = useState<TeamMemberChoice[]>([])
  const selected = choices.filter(choice => control.members.some(member =>
    member.id === choice.id && member.sessionId === choice.sessionId && member.selectable))
  const disabled = busy || control.state === 'pausing' || control.state === 'resuming'
  const partial = control.state === 'partial' || (control.state === 'paused' && running)
  const canPause = running && (control.state === 'running' || partial)
  const held = control.members.filter(isTeamMemberHeld)
  const showRoster = !running || held.length > 0 || control.members.some(member => member.state === 'unknown') ||
    partial || control.state === 'resuming'
  const resumableCount = control.members.filter(member => member.selectable).length
  return (
    <section className="@container min-w-0 rounded-[var(--radius-lg)] border border-[var(--color-border)] p-3"
      aria-label={t('teamPlan.roster')} aria-busy={disabled}>
      <div className="flex flex-wrap items-center gap-2">
        <span role="status" className="mr-auto text-xs text-[var(--color-text-secondary)]">
          {partial ? `${t('delegation.paused')} · ${held.length}/${control.members.length}`
            : control.state === 'paused' ? t('delegation.paused') : disabled ? t('common.loading')
            : !running ? t('agentTeams.member.stopped')
            : t('teamPlan.memberCount', { count: control.members.length })}
          {held.length > 0 && confirmed && !disabled && (
            <span className="inline-block"> · {t('teamPlan.resumableCount', { count: resumableCount })}</span>
          )}
        </span>
        {canPause && <Button size="sm" variant="secondary" disabled={disabled} onClick={() => apply('pause')}>
          {t('agentTeams.replay.pause')}
        </Button>}
        {resumableCount > 0 && <Button size="sm" disabled={disabled || !selected.length}
          onClick={() => apply('resume', selected)}>
          {t('scheduledChat.resume')} · {t('teamPlan.selectedCount', { count: selected.length })}
        </Button>}
      </div>
      {error && <p className="mt-2 text-xs text-[var(--color-error)] [overflow-wrap:anywhere]" role="alert">{error}</p>}
      <div className="max-h-[min(40vh,24rem)] overflow-y-auto">
      {showRoster && control.members.map(member => {
        const choice = selected.find(item => item.sessionId === member.sessionId)
        const runtime = choice?.runtime ?? member.runtime
        const elapsed = member.startedAt !== undefined && member.finishedAt !== undefined
          ? formatDurationMs(member.finishedAt - member.startedAt, t) : null
        const status = t(memberStatus[member.state])
        return (
          <div key={member.sessionId} className="mt-2 grid min-w-0 items-center gap-2 @min-[480px]:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
            <Checkbox size="sm" label={member.name} checked={!!choice} description={elapsed ? `${status} · ${elapsed}` : status}
              disabled={disabled || !member.selectable} containerClassName="min-w-0 [overflow-wrap:anywhere]"
              onChange={event => setChoices(event.target.checked
                ? [...selected, { id: member.id, sessionId: member.sessionId }]
                : selected.filter(item => item.sessionId !== member.sessionId))} />
            {choice ? <ModelSelector appearance="field" fluid effortEditable disabled={disabled}
              ariaLabel={`${member.name} · ${t('teamPlan.model')}`} runtimeSelection={selection(runtime)}
              onRuntimeSelectionChange={next => setChoices(selected.map(item => item === choice
                ? { ...item, runtime: {
                  modelId: next.modelId, providerId: next.providerId ?? CLAUDE_OFFICIAL_PROVIDER_ID,
                  ...(next.effortLevel ? { effortLevel: next.effortLevel } : {}),
                } } : item))} />
              : <span className="min-w-0 truncate text-xs text-[var(--color-text-secondary)]" title={runtime.modelId}>{runtime.modelId}</span>}
          </div>
        )
      })}
      </div>
    </section>
  )
}
