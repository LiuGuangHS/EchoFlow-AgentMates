import { useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'

import { MarkdownRenderer } from '@/components/markdown/MarkdownRenderer'
import { AgentTeamsHandoff, useTeamHandoffs, type OpenHandoffTask } from '@/components/agentTeams/AgentTeamsHandoff'
import { AgentTeamsRevealMore } from '@/components/agentTeams/AgentTeamsRevealMore'
import { MEMBER_AVATARS, memberAccentColor } from '@/components/agentTeams/agentTeamsAvatars'
import {
  currentTaskForMember,
  formatWorkbenchMessageTime,
  getMemberAvatarKey,
  getMemberWorkState,
  getWorkbenchTaskInfo,
  inferTaskOwner,
  isStalledState,
  memberHitContextLimit,
  memberWaitingDependency,
  parseCommunicationMessage,
  resolveMemberModel,
  sameWorkbenchRun,
  taskOwnerDisplayState,
  type MemberWorkState,
  type WorkbenchTaskInfo,
  type WorkbenchTaskState,
} from '@/components/agentTeams/agentTeamsModel'
import { handoffMember, timestampMs, type TeamTaskHandoff } from '@/components/agentTeams/teamHandoffModel'
import { useProgressiveReveal } from '@/components/agentTeams/useProgressiveReveal'
import { useTranscriptFind, useTranscriptScroll, type TranscriptPosition } from '@/components/agentTeams/useTranscriptFind'
import { Badge, StatusDot, type Tone } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { useTranslation, type TranslationKey } from '@/i18n'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { isTouchH5Document } from '@/lib/touchH5'
import { getActionablePermission, useChatStore, type PerSessionState } from '@/stores/chatStore'
import { canControlTeamPlan, useTeamPlanStore, type TeamPlanEntry } from '@/stores/teamPlanStore'
import type {
  TeamMember,
  TeamMemberAutoRetry,
  TeamWorkbenchMessage,
  TeamWorkbenchSnapshot,
  TeamWorkbenchTask,
} from '@/types/team'

export type AgentTeamsMemberInspectorProps = {
  snapshots: TeamWorkbenchSnapshot[]
  selectedIndex: number
  snapshot: TeamWorkbenchSnapshot
  member: TeamMember
  positions?: Map<string, TranscriptPosition>
  viewingLatest?: boolean
  isLead: boolean
  leadIsStreaming: boolean
  readOnly?: boolean
  /**
   * The live clock, for the time left until an automatic retry. Omitted while
   * replaying, where a countdown from the present would describe nothing.
   */
  now?: number
  onBack: () => void
  onClose: () => void
  onOpenExecution: () => void
  onOpenTask?: OpenHandoffTask
  messageTarget?: { messageId: string }
}

type TranslationFn = ReturnType<typeof useTranslation>

type TaskHistoryEntry = WorkbenchTaskInfo & {
  startedAt: number | null
  durationMs: number | null
}

type MemberMessage = {
  message: TeamWorkbenchMessage
  body: ReturnType<typeof parseCommunicationMessage>['body']
  direction: 'sent' | 'received'
  peerName: string
}

function memberName(member: TeamMember, snapshot: TeamWorkbenchSnapshot): string {
  if (member.name && handoffMember(snapshot.team, member.name)?.agentId !== member.agentId) return member.agentId
  return member.name || member.role || member.agentId.split('@')[0] || member.agentId
}

function visibleSnapshots(
  snapshots: TeamWorkbenchSnapshot[],
  selectedIndex: number,
  snapshot: TeamWorkbenchSnapshot,
): TeamWorkbenchSnapshot[] {
  if (snapshots.length === 0) return [snapshot]
  const clampedIndex = Math.max(0, Math.min(selectedIndex, snapshots.length - 1))
  let first = clampedIndex
  while (first > 0 && sameWorkbenchRun(snapshots[first - 1]!.team, snapshot.team)) first--
  const visible = snapshots.slice(first, clampedIndex + 1)
  // `snapshotWithHistoricalMembers` returns a reconstructed object. Keep that
  // roster while retaining the original earlier frames used for timing.
  visible[visible.length - 1] = snapshot
  return visible
}

function deriveTaskHistory(
  snapshots: TeamWorkbenchSnapshot[],
  selectedIndex: number,
  snapshot: TeamWorkbenchSnapshot,
  member: TeamMember,
  handoffs: Map<string, TeamTaskHandoff>,
) {
  type MutableTaskHistory = {
    task: TeamWorkbenchTask
    startedAt: number | null
    completedAt: number | null
  }

  const history = new Map<string, MutableTaskHistory>()
  const frames = visibleSnapshots(snapshots, selectedIndex, snapshot)

  frames.forEach((frame) => {
    const frameTime = timestampMs(frame.generatedAt)
    frame.tasks.forEach((task) => {
      const owner = frame === snapshot
        ? handoffs.get(task.id)?.owner?.member
        : handoffMember(frame.team, inferTaskOwner(task, frame)?.identity)
      if (owner?.agentId !== member.agentId || owner.sessionId !== member.sessionId) {
        history.delete(task.id)
        return
      }
      const previous = history.get(task.id)
      if (previous && (previous.task.taskListId !== task.taskListId ||
          (previous.task.status === 'completed' && task.status !== 'completed'))) history.delete(task.id)
      const entry = history.get(task.id) ?? {
        task,
        startedAt: null,
        completedAt: null,
      }
      entry.task = task
      if (entry.startedAt === null && task.status !== 'pending') entry.startedAt = frameTime
      if (entry.completedAt === null && task.status === 'completed') entry.completedAt = frameTime
      history.set(task.id, entry)
    })
  })

  const tasksById = new Map(snapshot.tasks.map(task => [task.id, task]))
  const selectedTime = timestampMs(snapshot.generatedAt)

  const taskHistory = Array.from(history.values())
    // A reassignment must not leave the former owner's last frame in the
    // upcoming/running queue. Replay still shows it before the hand-off, and
    // the communication history retains the assignment messages.
    .filter(entry => tasksById.has(entry.task.id) || entry.task.status === 'completed')
    .map((entry): TaskHistoryEntry => {
      const durationEnd = entry.completedAt ?? selectedTime
      const durationMs = entry.startedAt !== null && durationEnd !== null
        ? Math.max(0, durationEnd - entry.startedAt)
        : null
      return {
        ...(handoffs.get(entry.task.id) ?? getWorkbenchTaskInfo(entry.task, tasksById)),
        startedAt: entry.startedAt,
        durationMs,
      }
    })
    .sort((left, right) => {
      // A task authored up-front is merely future work until it actually
      // leaves `pending`; do not place it before work the member already ran.
      const leftTime = left.startedAt ?? Number.MAX_SAFE_INTEGER
      const rightTime = right.startedAt ?? Number.MAX_SAFE_INTEGER
      return leftTime - rightTime || left.task.id.localeCompare(right.task.id, undefined, { numeric: true })
    })
  const current = currentTaskForMember(frames, frames.length - 1, member)
  const runningTask = current && history.has(current.id)
    ? current
    : taskHistory.find(entry => entry.state === 'running')?.task
  return { taskHistory, runningTask }
}

function formatDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function formatTaskSpan(entry: TaskHistoryEntry): string {
  if (entry.startedAt === null || entry.durationMs === null) return '—'
  const start = formatWorkbenchMessageTime(new Date(entry.startedAt).toISOString())
  // Times come from polled frames: a task that started and ended between two
  // of them has an unknown duration, not a zero one.
  return entry.durationMs < 1000 ? start : `${start} +${formatDuration(entry.durationMs)}`
}

type TaskGroup = 'running' | 'upcoming' | 'completed'

const TASK_GROUPS: Array<{ group: TaskGroup; label: TranslationKey }> = [
  { group: 'running', label: 'agentTeams.inspector.groupRunning' },
  { group: 'upcoming', label: 'agentTeams.inspector.groupUpcoming' },
  { group: 'completed', label: 'agentTeams.inspector.groupCompleted' },
]

function taskGroup(state: WorkbenchTaskState): TaskGroup {
  if (state === 'running') return 'running'
  if (state === 'completed') return 'completed'
  return 'upcoming'
}

function taskTone(state: WorkbenchTaskState): Tone {
  if (state === 'running') return 'info'
  if (state === 'completed') return 'success'
  if (state === 'open') return 'warning'
  return 'neutral'
}

function memberStateLabel(state: MemberWorkState, member: TeamMember, t: TranslationFn): string {
  return state === 'retrying'
    ? t('agentTeams.member.retrying', {
        attempt: member.autoRetry?.attempt ?? '?',
        max: member.autoRetry?.max ?? '?',
      })
    : t(`agentTeams.member.${state}` as TranslationKey)
}

function memberTone(state: MemberWorkState): Tone {
  if (state === 'error') return 'danger'
  if (state === 'retrying') return 'warning'
  if (state === 'exited' || state === 'stopped') return 'neutral'
  return 'info'
}

/** Container and foreground pairs, the same ones `Badge` uses for these tones. */
function recoveryNoticeClasses(tone: Tone): string {
  if (tone === 'danger') return 'bg-[var(--color-error-container)] text-[var(--color-on-error-container)]'
  if (tone === 'warning') return 'bg-[var(--color-warning-container)] text-[var(--color-on-warning-container)]'
  return 'bg-[var(--color-surface-container)] text-[var(--color-text-secondary)]'
}

function retryCountdown(autoRetry: TeamMemberAutoRetry, now: number, t: TranslationFn): string {
  const seconds = Math.ceil((autoRetry.nextAt - now) / 1000)
  if (seconds <= 0) return t('agentTeams.member.retryNow')
  if (seconds < 60) return t('agentTeams.member.retryInSeconds', { n: seconds })
  return t('agentTeams.member.retryInMinutes', { n: Math.round(seconds / 60) })
}

type MemberGuidance = { label?: string; tone?: Tone; hint?: string }

function memberGuidance(
  entry: TeamPlanEntry | undefined,
  leader: PerSessionState | undefined,
  frame: TeamWorkbenchSnapshot,
  member: TeamMember,
  state: MemberWorkState,
  now: number | undefined,
  t: TranslationFn,
): MemberGuidance {
  if (entry?.loading || entry?.busy || entry?.error || entry?.conflict) return {}
  if (entry?.plan) {
    const { plan, control } = entry
    const { team } = frame
    if (!control || plan.state !== 'running' || plan.sessionId !== team.leadSessionId ||
        !team.incarnationId || plan.incarnationId !== team.incarnationId || plan.teamName !== team.name ||
        control.state === 'pausing' || control.state === 'resuming' || !member.sessionId) return {}
    // The same version and timestamp can be reused after a roster change.
    if (entry.controlFrame?.deref() !== frame) return {}

    // An incremental launch can retain a member from the parent plan.
    const [row, duplicate] = control.members.filter(item => item.sessionId === member.sessionId)
    if (!row || duplicate || row.name !== member.name) return {}
    if (row.state === 'waiting_approval') {
      if (!row.requestIds.length || row.selectable) return {}
      // A restored roster can retain resolved IDs. Only the leader owns the
      // live requests, including questions that need an answer first.
      let hint: string | undefined
      for (const id of row.requestIds) {
        if (typeof id !== 'string' || !id.trim() || id.startsWith('runtime:')) continue
        const request = getActionablePermission(leader, id)
        if (!request || request.agentId !== member.agentId ||
            control.members.some(other => other !== row && other.requestIds.includes(id))) continue
        if (request.toolName === 'AskUserQuestion') {
          return { label: t('delegation.blocked'), tone: 'warning', hint: t('agentTeams.member.planQuestionHint') }
        }
        hint = t('agentTeams.member.planApprovalHint')
      }
      return { label: t('permission.awaitingApproval'), tone: 'warning', hint }
    }
    if (row.requestIds.length) return {}
    if (row.state === 'paused' || row.state === 'start_failed') {
      if (state !== 'stopped') return {}
      const failed = row.state === 'start_failed'
      const hint = canControlTeamPlan(team.name, 'resume') ? 'agentTeams.member.planResumeHint' : 'settings.agents.readOnly'
      return {
        label: t(failed ? 'delegation.state.failed' : 'delegation.paused'),
        tone: failed ? 'danger' : 'neutral',
        hint: row.selectable ? t(hint) : undefined,
      }
    }
    if (row.state === 'unknown' || row.state === 'resuming' || row.state === 'completed' ||
        (state === 'stopped' && row.state !== 'stopped')) return {}
  }

  // A scheduled retry still runs when this client can only read the member.
  if (state === 'retrying' && member.autoRetry && now !== undefined) {
    return { hint: retryCountdown(member.autoRetry, now, t) }
  }
  if (state !== 'stopped' && state !== 'error') return {}
  if (getPhoneWorkspace()) return { hint: t('settings.agents.readOnly') }
  if (memberHitContextLimit(member)) return { hint: t('agentTeams.member.contextLimitHint') }
  return { hint: t(state === 'stopped' ? 'agentTeams.member.stoppedHint' : 'agentTeams.member.errorHint') }
}

function leadStatusLabel(snapshot: TeamWorkbenchSnapshot, t: TranslationFn): string {
  if (snapshot.deletedAt) return t('agentTeams.lead.archived')
  if (snapshot.tasks.length === 0) return t('agentTeams.lead.forming')
  if (snapshot.tasks.every(task => task.status === 'completed')) {
    return t('agentTeams.lead.finishing')
  }
  return t('agentTeams.lead.coordinating')
}

function displayIdentity(
  identity: string,
  snapshot: TeamWorkbenchSnapshot,
  t: TranslationFn,
): string {
  if (identity === '*') return t('agentTeams.communication.everyone')
  const member = handoffMember(snapshot.team, identity)
  return member ? memberName(member, snapshot) : identity
}

function deriveMemberMessages(
  snapshot: TeamWorkbenchSnapshot,
  member: TeamMember,
  t: TranslationFn,
): MemberMessage[] {
  const matches = (identity: string) => handoffMember(snapshot.team, identity)?.agentId === member.agentId
  return snapshot.messages
    .filter(message => matches(message.from) || matches(message.to) || message.recipients.some(matches) || message.to === '*')
    .map((message): MemberMessage => {
      const direction = matches(message.from) ? 'sent' : 'received'
      const recipient = message.to === '*'
        ? '*'
        : message.recipients[0] ?? message.to
      return {
        message,
        body: parseCommunicationMessage(message).body,
        direction,
        peerName: direction === 'sent'
          ? displayIdentity(recipient, snapshot, t)
          : displayIdentity(message.from, snapshot, t),
      }
    })
    .reverse()
}

function protocolNarration(
  row: MemberMessage,
  snapshot: TeamWorkbenchSnapshot,
  t: TranslationFn,
): string {
  if (row.body.kind === 'lifecycle') {
    const label = t(`agentTeams.communication.lifecycle.${row.body.type}` as TranslationKey)
    const { idleReason, detail, failureReason, result, summary } = row.body
    return [...new Set([label, idleReason, detail, failureReason, result, summary].filter(Boolean))].join(' · ')
  }
  if (row.body.kind === 'assignment') {
    const taskId = row.body.taskId ?? row.message.taskId
    const name = row.body.selfClaim
      ? displayIdentity(row.message.from, snapshot, t)
      : displayIdentity(row.message.recipients[0] ?? row.message.to, snapshot, t)
    return t(
      row.body.selfClaim
        ? 'agentTeams.communication.taskClaimed'
        : 'agentTeams.communication.taskAssignment',
      {
        task: taskId ? `#${taskId}` : '',
        subject: row.body.subject ?? '',
        name,
      },
    )
  }
  return row.body.text
}

/**
 * Right-hand transcript drawer for one Agent Teams participant. The board
 * remains visible; this panel explains the teammate's serial task history and
 * all communication at the currently selected replay frame.
 */
export function AgentTeamsMemberInspector(props: AgentTeamsMemberInspectorProps) {
  const { member, snapshot: { team } } = props
  const scope = JSON.stringify([
    team.leadSessionId, team.name, team.incarnationId ?? team.createdAt,
    props.viewingLatest ?? (props.now !== undefined),
  ])
  // Switching members keeps a bookmark. Entering or leaving replay starts
  // another reading session, even when the selected frame is still the latest.
  const reader = useMemo(() => ({
    scope, positions: props.positions ?? new Map<string, TranscriptPosition>(),
  }), [scope, props.positions])
  const readerKey = JSON.stringify([reader.scope, member.agentId, member.sessionId])
  const restoreFocus = useRef(false)
  return <MemberReader key={readerKey} {...props} readerKey={readerKey} positions={reader.positions} restoreFocus={restoreFocus} />
}

function MemberReader({
  readerKey,
  positions,
  restoreFocus,
  snapshots,
  selectedIndex,
  snapshot,
  member,
  isLead,
  leadIsStreaming,
  viewingLatest,
  readOnly,
  now,
  onBack,
  onClose,
  onOpenExecution,
  onOpenTask,
  messageTarget,
}: AgentTeamsMemberInspectorProps & {
  readerKey: string
  positions: Map<string, TranscriptPosition>
  restoreFocus: MutableRefObject<boolean>
}) {
  const t = useTranslation()
  const headingId = useId()
  const panel = useRef<HTMLElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  // A roster refresh can replace the focused execution. Restore navigation
  // only if the old panel held focus and nothing else has taken it.
  useLayoutEffect(() => {
    const element = panel.current
    if (restoreFocus.current && document.activeElement === document.body) back.current?.focus({ preventScroll: true })
    return () => { restoreFocus.current = Boolean(element?.contains(document.activeElement)) }
  }, [restoreFocus])
  const touchH5 = isTouchH5Document()
  const name = memberName(member, snapshot)
  const memberIndex = Math.max(0, snapshot.team.members.findIndex(candidate => (
    candidate.agentId === member.agentId
  )))
  const avatarKey = getMemberAvatarKey(member, isLead)
  const accent = memberAccentColor(member.color, memberIndex)
  const workState = snapshot.deletedAt
    ? 'exited'
    : getMemberWorkState(member, { isLead, leadIsStreaming })
  const leadMember = snapshot.team.members.find(candidate => candidate.agentId === snapshot.team.leadAgentId)
  const model = resolveMemberModel(member, isLead ? undefined : leadMember?.model)
  const handoffs = useTeamHandoffs(snapshot, snapshots, selectedIndex, member.agentId)
  const [expandedTask, setExpandedTask] = useState<string | null>(null)
  const { taskHistory, runningTask } = useMemo(
    () => deriveTaskHistory(snapshots, selectedIndex, snapshot, member, handoffs),
    [handoffs, member, selectedIndex, snapshot, snapshots],
  )
  const messages = useMemo(
    () => deriveMemberMessages(snapshot, member, t),
    [member, snapshot, t],
  )
  const [initial] = useState(() => positions.get(readerKey))
  const reveal = useProgressiveReveal(messages.length, readerKey, true, initial?.limit)
  const { limit, revealThrough, scrollRootRef } = reveal
  const { anchor, rememberScroll } = useTranscriptScroll(messages, reveal, initial)
  const [target, setTarget] = useState<{ messageId: string }>()
  useLayoutEffect(() => {
    if (messageTarget) setTarget(messageTarget)
  }, [messageTarget])
  useLayoutEffect(() => {
    if (!target) return
    const index = messages.findIndex(row => row.message.id === target.messageId)
    if (index >= limit) {
      revealThrough(index)
      return
    }
    const row = scrollRootRef.current?.querySelector<HTMLElement>('[data-find-transcript]')?.children.item(index)
    if (row instanceof HTMLElement && row.dataset.findRow === target.messageId) {
      row.focus({ preventScroll: true })
      row.scrollIntoView?.({ block: 'center' })
    }
    setTarget(undefined)
  }, [limit, messages, revealThrough, scrollRootRef, target])
  const find = useTranscriptFind({
    initialPosition: initial?.find,
    rows: messages,
    rowKey: (row) => row.message.id,
    rowText: (row) => [
      t(row.direction === 'sent' ? 'agentTeams.inspector.sent' : 'agentTeams.inspector.received'),
      row.peerName,
      formatWorkbenchMessageTime(row.message.timestamp),
      row.body.kind === 'text' ? row.body.text : protocolNarration(row, snapshot, t),
    ].join('\n'),
    revealThrough: reveal.revealThrough,
    anchorRef: scrollRootRef,
  })
  useLayoutEffect(() => {
    const list = scrollRootRef.current
    if (!list) return
    return () => {
      positions.set(readerKey, { limit, scrollTop: list.scrollTop, anchor: anchor.current, find: find.current })
    }
  }, [anchor, find, limit, positions, readerKey, scrollRootRef])
  const completedTasks = taskHistory.filter(entry => entry.state === 'completed').length
  const waitingDependency = memberWaitingDependency(taskHistory)
  // A reconstructed roster retains departed workers for transcript access.
  const latest = snapshots.at(-1) ?? snapshot
  const [current, duplicate] = latest.team.members.filter(row =>
    row.agentId === member.agentId || (member.sessionId && row.sessionId === member.sessionId))
  const live = !isLead && !readOnly && viewingLatest !== false && selectedIndex === Math.max(0, snapshots.length - 1) &&
    !latest.native && !latest.deletedAt && sameWorkbenchRun(snapshot.team, latest.team) && current && !duplicate &&
    current.agentId === member.agentId && current.sessionId === member.sessionId &&
    current.status !== 'completed' && current.activity !== 'exited' && current.activity !== 'unknown' &&
    current.activity !== 'restarting'
  const lead = live ? latest.team.leadSessionId : undefined
  const entry = useTeamPlanStore(store => lead ? store.bySession[lead] : undefined)
  const guidance = useChatStore(useShallow((store): MemberGuidance => live
    ? memberGuidance(entry, lead ? store.sessions[lead] : undefined, latest, member, workState, now, t)
    : {}))
  const failedExit = member.status === 'error' && member.activity === 'exited'
  const tone = failedExit ? 'danger' : guidance.tone ?? memberTone(workState)
  const recoveryHint = guidance.hint
  const currentStatusLabel = isLead
    ? leadStatusLabel(snapshot, t)
    : workState === 'working' && runningTask
      ? t('agentTeams.member.executingTask', { task: runningTask.id })
      : workState === 'idle' && taskHistory.length > 0 && completedTasks === taskHistory.length
        ? t('agentTeams.member.waitingForClose')
        : workState === 'idle' && waitingDependency
          ? t('agentTeams.member.waitingForDependency', { task: waitingDependency })
          : workState === 'idle'
            ? t('agentTeams.member.waitingForTask')
            : (workState === 'stopped' || workState === 'error' || workState === 'retrying') && runningTask
              ? t('agentTeams.member.stalledOnTask', { state: memberStateLabel(workState, member, t), task: runningTask.id })
              : memberStateLabel(workState, member, t)
  const awaitsRecovery = !isLead && (
    workState === 'stopped' || workState === 'retrying' || workState === 'error'
  )
  const failureReason = awaitsRecovery || failedExit ? member.lastError : undefined

  return (
    <section
      ref={panel}
      data-testid="agent-teams-member-inspector"
      data-member-id={member.agentId}
      aria-labelledby={headingId}
      className="flex h-full min-h-0 w-full flex-col bg-[var(--color-surface)] text-[var(--color-text-primary)]"
    >
      <header className="shrink-0 border-b border-[var(--color-border)] px-3.5 py-3">
        <div className="flex items-center justify-between gap-2">
          <Button
            ref={back}
            variant="secondary"
            size="sm"
            className={touchH5 ? 'min-h-11 min-w-11' : undefined}
            icon={<ChevronLeft aria-hidden="true" />}
            onClick={onBack}
          >
            {t('agentTeams.communication.backToFeed')}
          </Button>
          <IconButton
            icon={<ChevronRight aria-hidden="true" />}
            label={t('agentTeams.communication.close')}
            size={touchH5 ? '2xl' : 'sm'}
            tone="muted"
            bordered
            onClick={onClose}
          />
        </div>

        <div className="mt-2.5 flex min-w-0 items-center gap-2.5">
          <span className="relative h-11 w-11 shrink-0" data-avatar-key={avatarKey}>
            <img
              src={MEMBER_AVATARS[avatarKey]}
              alt=""
              draggable={false}
              className="h-11 w-11 select-none object-contain drop-shadow-[0_3px_3px_var(--color-border-strong)]"
            />
            <span
              aria-hidden="true"
              className="absolute bottom-0 left-1/2 h-1.5 w-5 -translate-x-1/2 rounded-full border border-[var(--color-surface)]"
              style={{ background: accent }}
            />
          </span>
          <div className="min-w-0">
            <h2 id={headingId} className="truncate text-sm font-semibold">
              {name}
            </h2>
            <p className="truncate text-[11px] text-[var(--color-text-secondary)]">
              {t('agentTeams.inspector.independentContext', { role: member.role })}
            </p>
          </div>
        </div>

        <dl className="mt-3 grid grid-cols-3 gap-4 text-xs">
          <div className="min-w-0">
            <dt className="text-[11px] font-semibold text-[var(--color-text-tertiary)]">
              {t('agentTeams.inspector.current')}
            </dt>
            <dd className="mt-0.5 flex min-w-0 items-center gap-1.5 font-semibold">
              <StatusDot tone={tone} pulse={workState === 'working' && !guidance.label} />
              <span className="truncate">
                {failedExit ? `${t('agentTeams.member.error')} · ${t('agentTeams.member.exited')}` : guidance.label ?? currentStatusLabel}
              </span>
            </dd>
          </div>
          <div>
            <dt className="text-[11px] font-semibold text-[var(--color-text-tertiary)]">
              {t('agentTeams.inspector.completedTasks')}
            </dt>
            <dd className="mt-0.5 font-semibold tabular-nums">{completedTasks}/{taskHistory.length}</dd>
          </div>
          <div>
            <dt className="text-[11px] font-semibold text-[var(--color-text-tertiary)]">
              {t('agentTeams.inspector.messages')}
            </dt>
            <dd className="mt-0.5 font-semibold tabular-nums">{messages.length}</dd>
          </div>
          {/* Model spans the full width: a model id plus an "inherited from" prefix
              does not fit a third of the drawer, and truncating it would cut the
              model name itself — the one part that matters. */}
          <div className="col-span-3 min-w-0">
            <dt className="text-[11px] font-semibold text-[var(--color-text-tertiary)]">
              {t('agentTeams.model.label')}
            </dt>
            <dd
              className="mt-0.5 truncate font-semibold"
              title={model?.full}
              data-testid="agent-teams-member-model"
              data-model-inherited={model?.inherited ? 'true' : 'false'}
            >
              {model === undefined
                ? t('agentTeams.model.unknown')
                : model.inherited
                  ? t('agentTeams.model.inheritFromLead', { model: model.full })
                  : model.full}
            </dd>
          </div>
          {(member.providerName || member.providerId !== undefined) && <div className="col-span-3 min-w-0">
            <dt className="text-[11px] font-semibold text-[var(--color-text-tertiary)]">{t('teamPlan.provider')}</dt>
            <dd className="mt-0.5 truncate font-semibold" data-testid="agent-teams-member-provider">{member.providerName || member.providerId || t('teamPlan.official')}</dd>
          </div>}
        </dl>

        {failureReason || recoveryHint ? (
          <div
            data-testid="agent-teams-member-recovery"
            data-member-state={workState}
            className={`mt-3 min-w-0 rounded-[var(--radius-md)] px-2.5 py-2 text-[11px] leading-[1.45] ${recoveryNoticeClasses(tone)}`}
          >
            {failureReason ? (
              <p className="flex min-w-0 items-baseline gap-1.5">
                <span className="shrink-0 font-semibold">{t('agentTeams.inspector.failureReason')}</span>
                <span
                  data-testid="agent-teams-member-last-error"
                  className="min-w-0 truncate font-mono"
                  title={failureReason}
                >
                  {failureReason}
                </span>
              </p>
            ) : null}
            {recoveryHint ? (
              <p data-testid="agent-teams-member-recovery-hint" className={failureReason ? 'mt-0.5' : undefined}>
                {recoveryHint}
              </p>
            ) : null}
          </div>
        ) : null}
      </header>

      <div
        ref={scrollRootRef}
        tabIndex={0}
        aria-labelledby={headingId}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--color-border-focus)]"
        onScroll={event => rememberScroll(event.currentTarget)}
      >
        <section
          aria-labelledby={`${headingId}-tasks`}
          className="border-b border-[var(--color-border)] px-3.5 py-3"
        >
          <h3
            id={`${headingId}-tasks`}
            className="text-[11px] font-semibold text-[var(--color-text-tertiary)]"
          >
            {t('agentTeams.inspector.taskHistory')}
            <span className="ml-1 normal-case tracking-normal">
              · {t('agentTeams.inspector.taskHistoryHint')}
            </span>
          </h3>
          {taskHistory.length > 0 ? (
            <div data-testid="agent-teams-member-task-history">
              {TASK_GROUPS.map(({ group, label }) => {
                const entries = taskHistory.filter(entry => taskGroup(entry.state) === group)
                if (entries.length === 0) return null
                // Up next reads in the order the work unblocks, not by when
                // (never) it started.
                if (group === 'upcoming') entries.sort((left, right) => left.task.id.localeCompare(right.task.id, undefined, { numeric: true }))
                return (
                  <section key={group} data-testid={`agent-teams-member-task-group-${group}`} className="mt-2">
                    <h4 className="text-[11px] font-semibold text-[var(--color-text-secondary)]">
                      {t(label)} · {entries.length}
                    </h4>
                    <ol className="mt-0.5">
                      {entries.map(entry => {
                        const handoff = handoffs.get(entry.task.id)
                        const expanded = expandedTask === entry.task.id
                        const ownerState = taskOwnerDisplayState(entry.task, snapshot)
                        const ended = entry.state === 'running' && workState === 'exited'
                        const statusLabel = ownerState
                          ? memberStateLabel(ownerState, member, t)
                          : ended
                            ? t(snapshot.deletedAt ? 'agentTeams.read.archived' : 'agentTeams.member.exited')
                            : t(`agentTeams.task.${entry.state}` as TranslationKey)
                        const aside = entry.state === 'blocked'
                          ? `${t('agentTeams.task.dependsOn')} ${entry.dependencyIds.map(id => `#${id}`).join(' ')}`
                          : formatTaskSpan(entry)
                        return (
                          <li
                            key={entry.task.id}
                            data-testid={`agent-teams-member-task-${entry.task.id}`}
                            data-task-state={entry.state}
                            data-task-stalled={isStalledState(ownerState) ? ownerState : undefined}
                            className="@container min-w-0 border-b border-[var(--color-border)] py-1.5 last:border-b-0"
                          >
                            <div className="grid min-w-0 grid-cols-[26px_minmax(0,1fr)_auto_82px_auto] items-center gap-x-2 @max-[330px]:grid-cols-[26px_minmax(0,1fr)_auto_auto]">
                              <span className="truncate font-mono text-[11px] font-medium text-[var(--color-text-tertiary)]" title={`#${entry.task.id}`}>
                                #{entry.task.id}
                              </span>
                              <span className={`min-w-0 text-xs leading-[1.3] ${expanded ? '[overflow-wrap:anywhere]' : 'truncate'}`} title={entry.task.subject}>
                                {entry.task.subject}
                              </span>
                              <Badge
                                data-testid={`agent-teams-member-task-${entry.task.id}-state`}
                                tone={ownerState ? memberTone(ownerState) : ended ? 'neutral' : taskTone(entry.state)}
                                size="xs"
                                bordered
                              >
                                {statusLabel}
                              </Badge>
                              <time
                                dateTime={entry.startedAt === null ? undefined : new Date(entry.startedAt).toISOString()}
                                className="truncate text-right font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)] @max-[330px]:col-span-2 @max-[330px]:col-start-2 @max-[330px]:row-start-2 @max-[330px]:text-left"
                                title={aside}
                              >
                                {aside}
                              </time>
                              {handoff && (
                                <IconButton
                                  icon={<ChevronRight aria-hidden="true" strokeWidth={1.75} className={expanded ? 'rotate-90' : undefined} />}
                                  label={t('agentTeams.handoff.expand', { task: entry.task.id })}
                                  size={touchH5 ? '2xl' : 'xs'}
                                  tone="secondary"
                                  aria-expanded={expanded}
                                  onClick={() => setExpandedTask(expanded ? null : entry.task.id)}
                                />
                              )}
                            </div>
                            {expanded && handoff && (
                              <AgentTeamsHandoff
                                handoff={handoff}
                                onOpenTask={onOpenTask}
                                onShowMessage={messageId => setTarget({ messageId })}
                                showTaskLink
                              />
                            )}
                          </li>
                        )
                      })}
                    </ol>
                  </section>
                )
              })}
            </div>
          ) : (
            <p className="mt-2 text-[11px] text-[var(--color-text-tertiary)]">
              {t('agentTeams.noMemberTasks')}
            </p>
          )}
        </section>

        <section aria-labelledby={`${headingId}-messages`} className="px-3.5 py-3">
          <h3
            id={`${headingId}-messages`}
            className="text-[11px] font-semibold text-[var(--color-text-tertiary)]"
          >
            {t('agentTeams.inspector.messages')}
          </h3>
          {messages.length > 0 ? (
            <ol className="mt-2" data-testid="agent-teams-member-messages" data-find-transcript="">
              {messages.slice(0, reveal.limit).map(row => {
                const sent = row.direction === 'sent'
                return (
                  <li
                    key={row.message.id}
                    data-testid={`agent-teams-member-message-${row.message.id}`}
                    data-find-row={row.message.id}
                    data-message-direction={row.direction}
                    data-message-body={row.body.kind}
                    tabIndex={-1}
                    className={`mb-2 border-l-2 pb-2 pl-2.5 last:mb-0 focus:ring-2 focus:ring-[var(--color-border-focus)] ${sent ? 'border-l-[var(--color-info)]' : 'border-l-[var(--color-tertiary)]'}`}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className={`shrink-0 text-[11px] font-semibold ${sent ? 'text-[var(--color-info)]' : 'text-[var(--color-tertiary)]'}`}>
                        {t(sent ? 'agentTeams.inspector.sent' : 'agentTeams.inspector.received')}
                      </span>
                      {sent
                        ? <ArrowRight size={11} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
                        : <ArrowLeft size={11} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />}
                      <span className="min-w-0 truncate font-mono text-[11px] text-[var(--color-text-tertiary)]">
                        {row.peerName}
                      </span>
                      <time
                        dateTime={row.message.timestamp}
                        className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]"
                      >
                        {formatWorkbenchMessageTime(row.message.timestamp)}
                      </time>
                    </div>
                    {row.body.kind === 'text' ? (
                      <MarkdownRenderer
                        content={row.body.text}
                        variant="compact"
                        className="mt-1 text-[13px] leading-[1.55] text-[var(--color-text-primary)]"
                      />
                    ) : (
                      <p className="mt-1 whitespace-pre-wrap text-xs leading-[1.5] text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">
                        {protocolNarration(row, snapshot, t)}
                      </p>
                    )}
                  </li>
                )
              })}
            </ol>
          ) : (
            <p className="mt-2 text-[11px] text-[var(--color-text-tertiary)]">
              {t('agentTeams.noMemberMessages')}
            </p>
          )}
          <AgentTeamsRevealMore reveal={reveal} remaining={messages.length - reveal.limit} />
        </section>
      </div>

      <footer className="shrink-0 border-t border-[var(--color-border)] bg-[var(--color-surface)] px-3.5 py-3">
        <Button variant="primary" size="base" block className={touchH5 ? 'min-h-11' : undefined} onClick={onOpenExecution}>
          {t('agentTeams.openExecution', { name })}
        </Button>
      </footer>
    </section>
  )
}
