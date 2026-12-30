import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useTranslation, type TranslationKey } from '../../i18n'
import type {
  TeamMember,
  TeamWorkbenchMessage,
  TeamWorkbenchSnapshot,
  TeamWorkbenchTask,
} from '../../types/team'
import { MEMBER_AVATARS, memberAccentColor } from './agentTeamsAvatars'
import {
  currentTaskForMember,
  getMemberAvatarKey,
  getMemberWorkState,
  getWorkbenchRoster,
  getWorkbenchTaskInfo,
  inferTaskOwner,
  isStalledState,
  layoutWorkbenchTasks,
  memberName,
  memberWaitingDependency,
  parseWorkbenchMessageBody,
  resolveMemberModel,
  resolveTeamMemberIdentity,
  sameWorkbenchRun,
  taskOwnedByMember,
  taskOwnerDisplayState,
  WORKBENCH_TASK_HEIGHT as TASK_HEIGHT,
  WORKBENCH_TASK_WIDTH as TASK_WIDTH,
  type MemberWorkState,
  type PositionedWorkbenchTask,
  type StalledTaskOwnerState,
  type WorkbenchTaskState,
} from './agentTeamsModel'

export type AgentTeamsCanvasProps = {
  snapshots: TeamWorkbenchSnapshot[]
  selectedIndex: number
  snapshot: TeamWorkbenchSnapshot
  previousSnapshot?: TeamWorkbenchSnapshot
  leadIsStreaming: boolean
  splitView?: boolean
  activeMessageId: string | null
  focusedTaskId?: string | null
  selectedMemberId?: string | null
  onSelectMember: (member: TeamMember, isLead: boolean) => void
  onSelectTask: (task: TeamWorkbenchTask) => void
}

type TranslationFn = ReturnType<typeof useTranslation>

type MemberPosition = {
  member: TeamMember
  isLead: boolean
  centerX: number
  accent: string
  workState: MemberWorkState
  currentTask?: TeamWorkbenchTask
  waitingDependency?: string
  completed: number
  total: number
  percent: number
  inbox: number
  recentTasks: TeamWorkbenchTask[]
  /** The first of the member's tasks that has not started yet. */
  nextTask?: TeamWorkbenchTask
}

type OwnerVisual = {
  member: TeamMember
  isLead: boolean
  name: string
  avatar: string
  accent: string
  inferred: boolean
}

type FlightRoute = {
  key: string
  path: string
  channel: 'claim' | 'lead' | 'peer'
  color: string
  label: string
}

const CANVAS_MIN_WIDTH = 1280
const FORMATION_TITLE_X = 14
const FORMATION_TITLE_Y = 12
const TASKS_TITLE_Y = 388
const LEAD_TOP = 20
const LEAD_FOOT = 150
const LEAD_BUS_Y = 196
const MEMBER_TOP = 222
const MEMBER_FOOT = 352
const PEER_BUS_Y = 372
const MEMBER_PITCH = 200
const MEMBER_SLOT_WIDTH = 176
const LANE_TOP = 410

function revealOffset(start: number, size: number, available: number): number {
  // Leave room for the focus ring. In very small panes keep the leading edge visible.
  const margin = Math.min(8, Math.max(0, (available - size) / 2))
  if (start < margin || size > available) return start - margin
  return Math.max(0, start + size + margin - available)
}

function frameTask(left: number, width: number, memberCenters: number[]): number {
  // A teammate and a task can fit even when centering either would clip the other.
  for (const center of memberCenters) {
    const start = Math.min(left, center - MEMBER_SLOT_WIDTH / 2)
    const end = Math.max(left + TASK_WIDTH, center + MEMBER_SLOT_WIDTH / 2)
    if (end - start <= width) return Math.max(0, Math.round((start + end - width) / 2))
  }
  return left + (TASK_WIDTH - width) / 2
}

function aliases(value: string | undefined): string[] {
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return []
  const short = normalized.split('@')[0] ?? normalized
  return normalized === short ? [normalized] : [normalized, short]
}

function memberMatches(member: TeamMember, identity: string | undefined): boolean {
  const identityAliases = aliases(identity)
  if (identityAliases.length === 0) return false
  const memberAliases = [
    ...aliases(member.agentId),
    ...aliases(member.name),
  ]
  return identityAliases.some(alias => memberAliases.includes(alias))
}

function isSelectedMember(member: TeamMember, selectedMemberId: string | null | undefined): boolean {
  return memberMatches(member, selectedMemberId ?? undefined)
}

function memberStatusColor(state: MemberWorkState): string {
  if (state === 'working' || state === 'error') return 'var(--color-text-primary)'
  return 'var(--color-text-secondary)'
}

function memberDotColor(state: MemberWorkState): string {
  if (state === 'error') return 'var(--color-error)'
  if (state === 'exited' || state === 'stopped') return 'var(--color-text-tertiary)'
  if (state === 'working') return 'var(--color-info)'
  if (state === 'restarting') return 'var(--color-info)'
  // The raw warning accent is too light for label text, but reads as a fill.
  if (state === 'retrying') return 'var(--color-warning)'
  return memberStatusColor(state)
}

const UNOWNED_TASK_LABEL: Record<WorkbenchTaskState, TranslationKey> = {
  open: 'agentTeams.task.unclaimed',
  blocked: 'teamPlan.unassigned',
  running: 'agentTeams.task.runningNoOwner',
  completed: 'agentTeams.task.completedNoOwner',
}

function taskStateLabel(state: WorkbenchTaskState, t: TranslationFn): string {
  return t(`agentTeams.task.${state}` as TranslationKey)
}

function memberStateLabel(state: MemberWorkState, member: TeamMember, t: TranslationFn): string {
  if (state === 'retrying') {
    return t('agentTeams.member.retrying', {
      attempt: member.autoRetry?.attempt ?? '?',
      max: member.autoRetry?.max ?? '?',
    })
  }
  return t(`agentTeams.member.${state}` as TranslationKey)
}

function stalledColors(state: StalledTaskOwnerState) {
  if (state === 'error') {
    return { background: 'var(--color-error-container)', foreground: 'var(--color-on-error-container)', border: 'var(--color-error)' }
  }
  if (state === 'retrying') {
    return { background: 'var(--color-warning-container)', foreground: 'var(--color-on-warning-container)', border: 'var(--color-warning)' }
  }
  return { background: 'var(--color-surface-container-high)', foreground: 'var(--color-text-primary)', border: 'var(--color-border-strong)' }
}

function memberTaskChipStyle(task: TeamWorkbenchTask, next: boolean, accent: string) {
  if (next) {
    // Opaque like the other chips: the formation's connector line runs
    // behind this row and would cut through the label.
    return { borderStyle: 'dashed', borderColor: 'var(--color-outline)', backgroundColor: 'var(--color-background)', color: 'var(--color-text-tertiary)' }
  }
  if (task.status === 'completed') {
    return { borderColor: 'var(--color-border)', backgroundColor: 'var(--color-success-container)', color: 'var(--color-on-success-container)' }
  }
  return { borderColor: accent, backgroundColor: 'var(--color-surface-container-lowest)', color: 'var(--color-text-primary)' }
}

function leadStatusLabel(snapshot: TeamWorkbenchSnapshot, t: TranslationFn): string {
  if (snapshot.deletedAt) return t('agentTeams.lead.archived')
  if (snapshot.tasks.length === 0) return t('agentTeams.lead.forming')
  if (snapshot.tasks.every(task => task.status === 'completed')) {
    return t('agentTeams.lead.finishing')
  }
  return t('agentTeams.lead.coordinating')
}

function taskStateColors(state: WorkbenchTaskState, accent: string) {
  if (state === 'completed') {
    return {
      background: 'var(--color-surface-container-low)',
      border: 'var(--color-border)',
      pillBackground: 'var(--color-success-container)',
      pillForeground: 'var(--color-on-success-container)',
      title: 'var(--color-text-secondary)',
      progress: 'var(--color-success)',
    }
  }
  if (state === 'running') {
    return {
      background: 'var(--color-surface-container-lowest)',
      border: accent,
      // Running is the app-wide "in progress" tone, never the brand.
      pillBackground: 'var(--color-info-container)',
      pillForeground: 'var(--color-on-info-container)',
      title: 'var(--color-text-primary)',
      progress: accent,
    }
  }
  if (state === 'open') {
    return {
      background: 'var(--color-surface-container-lowest)',
      border: 'var(--color-outline)',
      pillBackground: 'var(--color-surface-container-high)',
      pillForeground: 'var(--color-text-secondary)',
      title: 'var(--color-text-primary)',
      progress: accent,
    }
  }
  return {
    background: 'var(--color-background)',
    border: 'var(--color-border)',
    pillBackground: 'var(--color-background)',
    pillForeground: 'var(--color-text-secondary)',
    title: 'var(--color-text-secondary)',
    progress: accent,
  }
}

function metadataNumber(metadata: Record<string, unknown> | undefined, key: string): number | null {
  const value = metadata?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Only renders determinate work when the task source supplied a real value. */
function taskProgress(task: TeamWorkbenchTask): number | null {
  if (task.status === 'completed') return 100
  if (task.status !== 'in_progress') return 0

  const explicit = metadataNumber(task.metadata, 'progressPercent')
    ?? metadataNumber(task.metadata, 'percentComplete')
    ?? metadataNumber(task.metadata, 'percent')
  if (explicit !== null) return Math.max(0, Math.min(100, explicit))

  const progress = metadataNumber(task.metadata, 'progress')
  if (progress !== null) {
    const normalized = progress >= 0 && progress <= 1 ? progress * 100 : progress
    return Math.max(0, Math.min(100, normalized))
  }

  const completedSteps = metadataNumber(task.metadata, 'completedSteps')
  const totalSteps = metadataNumber(task.metadata, 'totalSteps')
  if (completedSteps !== null && totalSteps !== null && totalSteps > 0) {
    return Math.max(0, Math.min(100, (completedSteps / totalSteps) * 100))
  }
  return null
}

function taskOwnerVisual(
  task: TeamWorkbenchTask,
  snapshot: TeamWorkbenchSnapshot,
  members: TeamMember[],
  fallbackIndex: number,
): OwnerVisual | undefined {
  const attribution = inferTaskOwner(task, snapshot)
  if (!attribution) return undefined
  const { member, isLead } = resolveTeamMemberIdentity(snapshot.team, attribution.identity)
  const memberIndex = members.findIndex(candidate => memberMatches(candidate, member.agentId))
  return {
    member,
    isLead,
    name: memberName(member),
    avatar: MEMBER_AVATARS[getMemberAvatarKey(member, isLead)],
    accent: memberAccentColor(member.color, memberIndex >= 0 ? memberIndex : fallbackIndex),
    inferred: attribution.inferred,
  }
}

function taskBelongsToMember(
  task: TeamWorkbenchTask,
  member: TeamMember,
  snapshot: TeamWorkbenchSnapshot,
): boolean {
  return taskOwnedByMember(task, member, snapshot)
}

function memberInboxCount(member: TeamMember, messages: TeamWorkbenchMessage[]): number {
  return messages.filter(message => (
    memberMatches(member, message.to) ||
    message.recipients.some(recipient => memberMatches(member, recipient))
  )).length
}

/**
 * The chips under a member card: what it has done and is doing, then the next
 * task waiting for it, within the four chips the card has room for.
 */
function memberTaskChips(ownedTasks: TeamWorkbenchTask[]): Pick<MemberPosition, 'recentTasks' | 'nextTask'> {
  const nextTask = ownedTasks
    .filter(task => task.status === 'pending')
    .sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }))[0]
  const started = ownedTasks.filter(task => task.status !== 'pending')
  return { recentTasks: started.slice(nextTask ? -3 : -4), nextTask }
}

function workState(
  member: TeamMember,
  snapshot: TeamWorkbenchSnapshot,
  isLead: boolean,
  leadIsStreaming: boolean,
): MemberWorkState {
  if (snapshot.deletedAt) return 'exited'
  return getMemberWorkState(member, { isLead, leadIsStreaming })
}

function dependencyChain(taskId: string | null, tasks: TeamWorkbenchTask[]): Set<string> | null {
  if (!taskId) return null
  const upstream = new Map(tasks.map(task => [task.id, task.blockedBy]))
  if (!upstream.has(taskId)) return null
  const downstream = new Map<string, string[]>()
  for (const task of tasks) {
    for (const dependencyId of task.blockedBy) {
      const children = downstream.get(dependencyId)
      if (children) children.push(task.id)
      else downstream.set(dependencyId, [task.id])
    }
  }

  // Changing direction at a shared prerequisite would highlight its other branches.
  const chain = new Set<string>()
  for (const links of [upstream, downstream]) {
    const visited = new Set<string>()
    const queue = [taskId]
    while (queue.length > 0) {
      const current = queue.pop()!
      if (visited.has(current) || !upstream.has(current)) continue
      visited.add(current)
      chain.add(current)
      queue.push(...(links.get(current) ?? []))
    }
  }
  return chain
}

function cubicTether(memberX: number, task: PositionedWorkbenchTask): string {
  const taskX = task.x + TASK_WIDTH / 2
  return `M ${memberX},${MEMBER_FOOT} C ${memberX},${MEMBER_FOOT + 70} ${taskX},${task.y - 80} ${taskX},${task.y}`
}

function claimFlightPath(memberX: number, task: PositionedWorkbenchTask): string {
  const taskX = task.x + TASK_WIDTH / 2
  return `M ${taskX},${task.y} C ${taskX},${task.y - 80} ${memberX},${MEMBER_FOOT + 70} ${memberX},${MEMBER_FOOT}`
}

function dependencyPath(from: PositionedWorkbenchTask, to: PositionedWorkbenchTask): string {
  const fromX = from.x + TASK_WIDTH
  const fromY = from.y + TASK_HEIGHT / 2
  const toX = to.x
  const toY = to.y + TASK_HEIGHT / 2
  const middle = fromX + (toX - fromX) / 2
  return `M ${fromX},${fromY} C ${middle},${fromY} ${middle},${toY} ${toX - 5},${toY}`
}

function polylinePath(points: Array<[number, number]>): string {
  return points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'} ${x},${y}`).join(' ')
}

function memberForIdentity(members: MemberPosition[], identity: string | undefined): MemberPosition | undefined {
  return members.find(position => memberMatches(position.member, identity))
}

function semanticFlightLabel(
  message: TeamWorkbenchMessage,
  body: ReturnType<typeof parseWorkbenchMessageBody>,
  sender: MemberPosition,
  recipient: MemberPosition,
  t: TranslationFn,
): string {
  if (body.kind === 'assignment') return t('agentTeams.communication.assignment')
  if (body.kind === 'lifecycle' || message.kind === 'system' || message.protocolType) {
    return t('agentTeams.communication.system')
  }
  if (sender.isLead) return t('agentTeams.communication.assignment')
  if (recipient.isLead || message.kind === 'broadcast') {
    return t('agentTeams.communication.report')
  }
  return t('agentTeams.communication.direct')
}

function flightRouteToRecipient(
  message: TeamWorkbenchMessage | undefined,
  positions: MemberPosition[],
  layoutById: Map<string, PositionedWorkbenchTask>,
  lead: MemberPosition | undefined,
  recipientIdentity: string | undefined,
  t: TranslationFn,
): FlightRoute | null {
  if (!message) return null
  const body = parseWorkbenchMessageBody(message)
  const taskId = body.kind === 'assignment' ? (body.taskId ?? message.taskId) : message.taskId
  const sender = memberForIdentity(positions, message.from)
  const recipient = memberForIdentity(positions, recipientIdentity)

  if (body.kind === 'assignment' && body.selfClaim && taskId && sender && !sender.isLead) {
    const task = layoutById.get(taskId)
    if (!task) return null
    return {
      key: `claim-${sender.member.agentId}-${taskId}`,
      path: claimFlightPath(sender.centerX, task),
      channel: 'claim',
      color: sender.accent,
      label: `#${taskId}`,
    }
  }

  if (lead && sender && recipient && (sender.isLead || recipient.isLead)) {
    const worker = sender.isLead ? recipient : sender
    if (worker.isLead) return null
    const leadToWorker: Array<[number, number]> = [
      [lead.centerX, LEAD_FOOT],
      [lead.centerX, LEAD_BUS_Y],
      [worker.centerX, LEAD_BUS_Y],
      [worker.centerX, MEMBER_TOP],
    ]
    const points = sender.isLead ? leadToWorker : leadToWorker.slice().reverse()
    return {
      key: `lead-${sender.member.agentId}-${recipient.member.agentId}`,
      path: polylinePath(points),
      channel: 'lead',
      color: sender.accent,
      label: semanticFlightLabel(message, body, sender, recipient, t),
    }
  }

  if (sender && recipient && !sender.isLead && !recipient.isLead) {
    return {
      key: `peer-${sender.member.agentId}-${recipient.member.agentId}`,
      path: polylinePath([
        [sender.centerX, MEMBER_FOOT],
        [sender.centerX, PEER_BUS_Y],
        [recipient.centerX, PEER_BUS_Y],
        [recipient.centerX, MEMBER_FOOT],
      ]),
      channel: 'peer',
      color: sender.accent,
      label: semanticFlightLabel(message, body, sender, recipient, t),
    }
  }
  return null
}

function flightRoutes(
  message: TeamWorkbenchMessage | undefined,
  positions: MemberPosition[],
  layoutById: Map<string, PositionedWorkbenchTask>,
  lead: MemberPosition | undefined,
  t: TranslationFn,
): FlightRoute[] {
  if (!message) return []
  const body = parseWorkbenchMessageBody(message)
  if (body.kind === 'assignment' && body.selfClaim) {
    const route = flightRouteToRecipient(
      message,
      positions,
      layoutById,
      lead,
      message.from,
      t,
    )
    return route ? [route] : []
  }

  const isBroadcast = message.kind === 'broadcast' || message.to === '*'
  const explicitRecipients = isBroadcast
    ? message.recipients.filter(identity => identity !== '*')
    : [message.to]
  const recipientPositions = explicitRecipients.length > 0
    ? explicitRecipients
        .map(identity => memberForIdentity(positions, identity))
        .filter((position): position is MemberPosition => Boolean(position))
    : positions.filter(position => !memberMatches(position.member, message.from))
  const uniqueRecipients = Array.from(new Map(
    recipientPositions
      .filter(position => !memberMatches(position.member, message.from))
      .map(position => [position.member.agentId, position]),
  ).values())

  return uniqueRecipients.flatMap((position) => {
    const route = flightRouteToRecipient(
      message,
      positions,
      layoutById,
      lead,
      position.member.agentId,
      t,
    )
    return route ? [route] : []
  })
}

function MemberNode({
  position,
  selected,
  hasActiveMessage,
  leadStatus,
  leadModel,
  onSelect,
  t,
}: {
  position: MemberPosition
  selected: boolean
  hasActiveMessage: boolean
  leadStatus?: string
  leadModel?: string
  onSelect: () => void
  t: TranslationFn
}) {
  const { member, isLead, centerX, accent, workState: state, waitingDependency } = position
  const failedExit = member.status === 'error' && member.activity === 'exited'
  const model = resolveMemberModel(member, isLead ? undefined : leadModel)
  const top = isLead ? LEAD_TOP : MEMBER_TOP
  const avatarSize = isLead ? 96 : 84
  const identityWidth = isLead ? 28 : 24
  const stateLabel = isLead && leadStatus
    ? leadStatus
    : state === 'working' && position.currentTask
      ? t('agentTeams.member.executingTask', { task: position.currentTask.id })
      : state === 'idle' && !isLead
        ? position.total > 0 && position.completed === position.total
          ? t('agentTeams.member.waitingForClose')
          : waitingDependency
            ? t('agentTeams.member.waitingForDependency', { task: waitingDependency })
            : t('agentTeams.member.waitingForTask')
        : isStalledState(state) && position.currentTask
          ? t('agentTeams.member.stalledOnTask', { state: memberStateLabel(state, member, t), task: position.currentTask.id })
          : memberStateLabel(state, member, t)
  const characterClass = state === 'working'
    ? 'agent-teams-character-working'
    : state === 'idle' || state === 'retrying' || state === 'restarting'
      ? 'agent-teams-character-idle'
      : state === 'exited'
        ? 'agent-teams-character-archived'
        : ''

  return (
    <button
      type="button"
      data-testid={`agent-teams-canvas-member-${member.agentId}`}
      data-member-id={member.agentId}
      data-member-state={state}
      data-avatar-key={getMemberAvatarKey(member, isLead)}
      aria-pressed={selected}
      onClick={onSelect}
      className="agent-teams-person absolute z-[var(--z-sticky)] flex w-[176px] cursor-pointer flex-col items-center rounded-[var(--radius-lg)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-background)]"
      style={{ left: centerX - MEMBER_SLOT_WIDTH / 2, top }}
    >
      <span className="agent-teams-avatar relative block" style={{ width: avatarSize, height: avatarSize }}>
        <img
          aria-hidden="true"
          alt=""
          draggable={false}
          src={MEMBER_AVATARS[getMemberAvatarKey(member, isLead)]}
          className={`agent-teams-character h-full w-full object-contain drop-shadow-md ${characterClass}`}
        />
        <span
          aria-hidden="true"
          className="absolute bottom-0 left-1/2 h-[6px] -translate-x-1/2 rounded-full border border-[var(--color-surface-container-lowest)]"
          style={{ width: identityWidth, backgroundColor: accent }}
        />
        {hasActiveMessage ? (
          <span
            aria-hidden="true"
            className="agent-teams-member-ring absolute -inset-[6px] rounded-full border-2 border-[var(--color-info)]"
          />
        ) : null}
        {!isLead && state === 'idle' ? (
          <span
            aria-hidden="true"
            className="agent-teams-zz absolute -right-1 -top-1 text-[11px] font-semibold text-[var(--color-text-tertiary)]"
          >
            zZ
          </span>
        ) : null}
      </span>

      <span
        className="mt-0.5 flex max-w-[168px] items-center gap-1.5 overflow-hidden rounded-[var(--radius-lg)] border bg-[var(--color-surface-container-lowest)] px-2.5 py-1 shadow-[var(--shadow-card)]"
        style={{ borderColor: selected ? 'var(--color-brand)' : 'var(--color-border)' }}
      >
        <span className="truncate font-mono text-[11px] font-medium text-[var(--color-text-primary)]">
          {memberName(member)}
        </span>
        {model ? (
          <span
            className="max-w-[54px] shrink-0 truncate rounded-full border border-[var(--color-border)] px-1.5 py-px text-[11px] font-semibold text-[var(--color-text-tertiary)]"
            title={model.full}
            data-testid={`agent-teams-canvas-member-model-${member.agentId}`}
            data-model-inherited={model.inherited ? 'true' : 'false'}
          >
            {model.label}
          </span>
        ) : null}
        {isLead ? (
          <span className="shrink-0 rounded-full bg-[var(--color-surface-container)] px-1.5 py-px text-[11px] font-medium text-[var(--color-text-secondary)]">
            {t('agentTeams.leader')}
          </span>
        ) : null}
      </span>

      <span
        className="mt-1 flex max-w-[172px] items-center gap-1.5 text-[11px] font-semibold"
        style={{ color: isLead ? 'var(--color-text-secondary)' : memberStatusColor(state) }}
      >
        {!isLead ? (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: memberDotColor(failedExit ? 'error' : state) }}
          />
        ) : null}
        <span
          className="truncate"
          title={failedExit || isStalledState(state) ? member.lastError : undefined}
        >
          {failedExit ? `${t('agentTeams.member.error')} · ${t('agentTeams.member.exited')}` : stateLabel}
        </span>
        {isLead ? (
          <span className="shrink-0">
            · {t('agentTeams.member.inbox', { count: position.inbox })}
          </span>
        ) : null}
      </span>

      {!isLead ? (
        <>
          <span className="mt-1.5 block h-1 w-[150px] overflow-hidden rounded-full bg-[var(--color-surface-container-high)]">
            <span className="block h-full rounded-full" style={{ width: `${position.percent}%`, backgroundColor: accent }} />
          </span>
          <span className="mt-1.5 flex max-w-[172px] items-center justify-center gap-1 overflow-hidden">
            {[...position.recentTasks, ...(position.nextTask ? [position.nextTask] : [])].map(task => {
              const next = task === position.nextTask
              return (
                <span
                  key={task.id}
                  data-member-task={task.id}
                  data-task-status={task.status}
                  data-task-next={next ? 'true' : undefined}
                  title={task.subject}
                  className="rounded-full border px-1.5 py-px font-mono text-[11px] font-medium"
                  style={memberTaskChipStyle(task, next, accent)}
                >
                  #{task.id}
                </span>
              )
            })}
          </span>
        </>
      ) : null}
    </button>
  )
}

function TaskCard({
  positioned,
  snapshot,
  members,
  focused,
  justUnlocked,
  onHover,
  onHoverEnd,
  onFocus,
  onBlur,
  onSelect,
  t,
}: {
  positioned: PositionedWorkbenchTask
  snapshot: TeamWorkbenchSnapshot
  members: TeamMember[]
  focused: boolean
  justUnlocked: boolean
  onHover: () => void
  onHoverEnd: () => void
  onFocus: () => void
  onBlur: () => void
  onSelect: () => void
  t: TranslationFn
}) {
  const { task, state, depth, x, y } = positioned
  const owner = taskOwnerVisual(task, snapshot, members, depth)
  const accent = owner?.accent ?? 'var(--color-info)'
  const colors = taskStateColors(state, accent)
  const ownerState = owner && taskOwnerDisplayState(task, snapshot)
  const stalled = isStalledState(ownerState) ? ownerState : undefined
  const stall = stalled ? stalledColors(stalled) : undefined
  const progress = taskProgress(task)
  const ended = state === 'running' && (
    snapshot.deletedAt || (owner && !owner.isLead && getMemberWorkState(owner.member) === 'exited')
  )
  const statusLabel = ownerState && owner
    ? memberStateLabel(ownerState, owner.member, t)
    : ended
      ? t(snapshot.deletedAt ? 'agentTeams.read.archived' : 'agentTeams.member.exited')
      : taskStateLabel(state, t)
  const dependencies = positioned.dependencyIds.map(id => `#${id}`).join(' ')
  const ownerLabel = owner?.name ?? t(UNOWNED_TASK_LABEL[state])

  return (
    <button
      type="button"
      data-testid={`agent-teams-canvas-task-${task.id}`}
      data-state={state}
      data-depth={depth}
      data-chain-active={focused ? 'true' : 'false'}
      data-stalled={stalled}
      onClick={onSelect}
      onMouseEnter={onHover}
      onMouseLeave={onHoverEnd}
      onFocus={onFocus}
      onBlur={onBlur}
      className="agent-teams-task absolute z-[var(--z-sticky)] flex h-[92px] w-[200px] cursor-pointer flex-col gap-[5px] rounded-[var(--radius-md)] border p-[9px_10px] text-left shadow-none outline-none hover:-translate-y-px hover:shadow-[var(--shadow-card)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-background)] active:translate-y-0"
      style={{
        left: x,
        top: y,
        backgroundColor: focused ? 'var(--color-surface-container-lowest)' : colors.background,
        borderColor: justUnlocked ? 'var(--color-success)' : stall?.border ?? (focused ? 'var(--color-border-focus)' : colors.border),
      }}
    >
      <span className="flex items-center justify-between gap-1.5">
        <span data-task-id={task.id} className="shrink-0 font-mono text-[11px] font-medium text-[var(--color-text-secondary)]">
          #{task.id}
        </span>
        <span
          className={`shrink-0 rounded-full border px-1.5 py-px text-[11px] font-semibold ${justUnlocked ? 'agent-teams-unlocked' : ''}`}
          style={{
            backgroundColor: justUnlocked ? 'var(--color-success-container)' : stall?.background ?? colors.pillBackground,
            borderColor: justUnlocked ? 'var(--color-success)' : stall?.border ?? colors.border,
            color: justUnlocked ? 'var(--color-on-success-container)' : stall?.foreground ?? colors.pillForeground,
          }}
        >
          {justUnlocked ? t('agentTeams.task.unlocked') : statusLabel}
        </span>
      </span>

      <span className="line-clamp-2 min-h-0 flex-1 text-[12px] font-medium leading-[1.35]" style={{ color: colors.title }}>
        {task.subject}
      </span>

      <span className="flex h-5 min-w-0 items-center justify-between gap-1 text-[11px] text-[var(--color-text-secondary)]">
        <span
          className="flex min-w-0 max-w-[75%] shrink-0 items-center font-medium"
          title={owner?.inferred ? t('agentTeams.task.reconstructedOwner') : owner?.name}
        >
          {owner && (
            <img aria-hidden="true" alt="" src={owner.avatar} className="mr-1 h-5 w-5 shrink-0 object-contain" />
          )}
          <span className={owner ? 'truncate font-mono' : 'truncate'}>{ownerLabel}</span>
          {owner?.inferred && (
            <span className="shrink-0 whitespace-pre font-sans">{t('agentTeams.task.inferredOwner', { name: '' })}</span>
          )}
        </span>
        <span className="min-w-0 truncate" title={dependencies || undefined}>
          {dependencies ? (
            <>
              {state === 'blocked' ? t('agentTeams.task.dependsOn') : '←'} <span className="font-mono">{dependencies}</span>
            </>
          ) : t('agentTeams.task.start')}
        </span>
      </span>

      <span
        className="block h-[3px] overflow-hidden rounded-full"
        style={{
          backgroundColor: state === 'blocked'
            ? 'transparent'
            : 'var(--color-surface-container-high)',
        }}
      >
        {progress === null && !ownerState && !ended && (
          <span
            data-progress="indeterminate"
            className="agent-teams-task-running-fill block h-full rounded-full"
            style={{ backgroundColor: colors.progress }}
          />
        )}
        {progress !== null && (
          <span
            data-progress={Math.round(progress)}
            className="block h-full rounded-full"
            style={{ width: `${progress}%`, backgroundColor: stall ? stall.border : colors.progress }}
          />
        )}
      </span>
    </button>
  )
}

export function AgentTeamsCanvas({
  snapshots,
  selectedIndex,
  snapshot,
  previousSnapshot,
  leadIsStreaming,
  splitView = false,
  activeMessageId,
  focusedTaskId: externallyFocusedTaskId,
  selectedMemberId,
  onSelectMember,
  onSelectTask,
}: AgentTeamsCanvasProps) {
  const t = useTranslation()
  const [hoveredTaskId, setHoveredTaskId] = useState<string | null>(null)
  const [keyboardFocusedTaskId, setKeyboardFocusedTaskId] = useState<string | null>(null)
  const { uniqueMembers, leadMember, workers } = useMemo(() => getWorkbenchRoster(snapshot.team), [snapshot.team])
  const leadModel = leadMember?.model
  const naturalWidth = Math.max(CANVAS_MIN_WIDTH, 460 + Math.max(0, workers.length - 1) * MEMBER_PITCH)
  const layout = useMemo(
    () => layoutWorkbenchTasks(snapshot.tasks, naturalWidth),
    [naturalWidth, snapshot.tasks],
  )
  const viewportRef = useRef<HTMLDivElement>(null)
  const view = useRef({ left: 0, top: 0, splitView, positioned: false, manual: false })
  // Layout orders tasks by lane. Parallel tasks may share a single off-screen lane.
  const firstTask = layout.tasks[0]
  const leadCenter = layout.width / 2
  const workerStart = leadCenter - Math.max(0, workers.length - 1) * MEMBER_PITCH / 2

  function revealKeyboardFocus(viewport: HTMLDivElement) {
    const target = viewport.ownerDocument.activeElement
    if (!target || !viewport.contains(target) || !target.matches('button:is(:focus-visible)')) return false
    if (!viewport.clientWidth || !viewport.clientHeight) return false

    // Leave the surrounding workspace in place while revealing the focus ring.
    const frame = viewport.getBoundingClientRect()
    const card = target.getBoundingClientRect()
    const dx = revealOffset(card.left - frame.left, card.width, viewport.clientWidth)
    const dy = revealOffset(card.top - frame.top, card.height, viewport.clientHeight)
    if (dx) viewport.scrollLeft += dx
    if (dy) viewport.scrollTop += dy

    // Widening can clamp both offsets even when the card is already visible.
    // Remember the actual position so the next resize can follow focus again.
    view.current.left = viewport.scrollLeft
    view.current.top = viewport.scrollTop
    view.current.manual = false
    return true
  }

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    const positionInitialView = (width: number) => {
      // Widening the viewport can clamp the browser's scroll position.
      const previous = view.current
      const clamped = Math.min(previous.left, Math.max(0, layout.width - width))
      if (previous.manual) {
        if (viewport.scrollLeft !== clamped) viewport.scrollLeft = clamped
        return
      }
      const height = viewport.clientHeight
      const clampedTop = Math.min(previous.top, Math.max(0, layout.height - height))
      if (viewport.scrollTop !== clampedTop || (viewport.scrollLeft !== previous.left && viewport.scrollLeft !== clamped)) return
      if (revealKeyboardFocus(viewport)) return

      // The playback toolbar can wrap onto another line. Follow its height
      // until the reader pans, without recentering the lane on each frame.
      if (firstTask && height > 0) {
        const bottom = firstTask.y + TASK_HEIGHT
        const top = bottom > height ? Math.max(LEAD_BUS_Y - 12, bottom + 6 - height) : 0
        if (viewport.scrollTop !== top) viewport.scrollTop = top
        previous.top = viewport.scrollTop
      }
      if (!splitView && !previous.splitView && previous.positioned) return

      const active = firstTask?.state === 'completed' ? layout.tasks.find(item => item.state === 'running') : undefined
      const entry = active ?? firstTask
      let left = 0
      if (splitView) {
        // Center small teams in the remaining space, keeping the first lane in reach.
        left = Math.max(0, Math.min((layout.width - width) / 2, layout.lanes[0]?.x ?? layout.width))
      } else if (entry && entry.x + TASK_WIDTH > width) {
        const centers = workers.map((_, index) => workerStart + index * MEMBER_PITCH)
        if (leadMember) centers.unshift(leadCenter)
        left = frameTask(entry.x, width, centers)
      } else if (!entry && leadMember && leadCenter + MEMBER_SLOT_WIDTH / 2 > width) {
        left = leadCenter - width / 2
      }
      if (viewport.scrollLeft !== left) viewport.scrollLeft = left
      previous.left = viewport.scrollLeft
      previous.splitView = splitView
      previous.positioned = !!firstTask
    }

    const width = viewport.clientWidth
    if (width > 0) {
      positionInitialView(width)
      if (!splitView && !viewport.clientHeight) return
    }
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const measuredWidth = viewport.clientWidth
      if (measuredWidth === 0) return
      if (!splitView && !viewport.clientHeight) observer.disconnect()
      positionInitialView(measuredWidth)
    })
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [firstTask, layout, leadCenter, leadMember, splitView, workerStart, workers])

  const timeline = snapshots.length > 0 ? snapshots : [snapshot]
  const timelineIndex = snapshots.length > 0
    ? Math.max(0, Math.min(selectedIndex, snapshots.length - 1))
    : 0
  const membersByPosition = useMemo(() => {
    const result: MemberPosition[] = []
    const addMember = (member: TeamMember, isLead: boolean, centerX: number, index: number) => {
      const ownedTasks = snapshot.tasks.filter(task => taskBelongsToMember(task, member, snapshot))
      const completed = ownedTasks.filter(task => task.status === 'completed').length
      const current = isLead
        ? undefined
        : currentTaskForMember(timeline, timelineIndex, member)
      const currentTask = current ? snapshot.tasks.find(task => task.id === current.id) ?? current : undefined
      result.push({
        member,
        isLead,
        centerX,
        accent: memberAccentColor(member.color, index),
        workState: workState(member, snapshot, isLead, leadIsStreaming),
        currentTask,
        waitingDependency: memberWaitingDependency(ownedTasks.map(task => layout.byId.get(task.id)!)),
        completed,
        total: ownedTasks.length,
        percent: ownedTasks.length === 0 ? 0 : Math.round((completed / ownedTasks.length) * 100),
        inbox: memberInboxCount(member, snapshot.messages),
        ...memberTaskChips(ownedTasks),
      })
    }

    if (leadMember) addMember(leadMember, true, leadCenter, uniqueMembers.indexOf(leadMember))
    workers.forEach((member, index) => addMember(member, false, workerStart + index * MEMBER_PITCH, uniqueMembers.indexOf(member)))
    return result
  }, [
    layout,
    leadCenter,
    leadIsStreaming,
    leadMember,
    snapshot,
    timeline,
    timelineIndex,
    uniqueMembers,
    workerStart,
    workers,
  ])
  const leadPosition = membersByPosition.find(position => position.isLead)
  const workerPositions = membersByPosition.filter(position => !position.isLead)
  const focusedTaskId = hoveredTaskId ?? keyboardFocusedTaskId ?? externallyFocusedTaskId ?? null
  const focusedChain = useMemo(
    () => dependencyChain(focusedTaskId, snapshot.tasks),
    [focusedTaskId, snapshot.tasks],
  )
  const clearedBlockers = useMemo(() => {
    const cleared = new Map<string, Set<string>>()
    if (!previousSnapshot || !sameWorkbenchRun(previousSnapshot.team, snapshot.team)) return cleared
    const previousTasks = new Map(previousSnapshot.tasks.map(task => [task.id, task]))
    for (const { task, dependencyIds } of layout.tasks) {
      const previous = previousTasks.get(task.id)
      if (!previous || previous.taskListId !== task.taskListId) continue
      const before = getWorkbenchTaskInfo(previous, previousTasks)
      if (before.state !== 'blocked') continue
      // A task may have started between frames. Only its former blockers can
      // light up, and only when all surviving prerequisites are complete.
      if (dependencyIds.every(id => layout.byId.get(id)?.state === 'completed')) {
        cleared.set(task.id, new Set(before.dependencyIds))
      }
    }
    return cleared
  }, [layout, previousSnapshot, snapshot.team])
  const activeMessage = activeMessageId
    ? snapshot.messages.find(message => message.id === activeMessageId)
    : undefined
  const routes = flightRoutes(activeMessage, membersByPosition, layout.byId, leadPosition, t)
  const activeParticipants = new Set<string>()
  if (activeMessage) {
    const broadcastsToAll = (activeMessage.kind === 'broadcast' || activeMessage.to === '*') &&
      activeMessage.recipients.every(recipient => recipient === '*')
    for (const position of membersByPosition) {
      if (
        broadcastsToAll ||
        memberMatches(position.member, activeMessage.from) ||
        memberMatches(position.member, activeMessage.to) ||
        activeMessage.recipients.some(recipient => memberMatches(position.member, recipient))
      ) {
        activeParticipants.add(position.member.agentId)
      }
    }
  }
  const activeTethers = workerPositions
    .filter(position => (
      position.workState === 'working' &&
      position.currentTask?.status === 'in_progress' &&
      layout.byId.has(position.currentTask.id)
    ))

  return (
    <div
      ref={viewportRef}
      data-testid="agent-teams-canvas-viewport"
      onFocus={event => revealKeyboardFocus(event.currentTarget)}
      onScroll={({ currentTarget }) => {
        // Preserve the requested offset across a temporary clamp when the rail closes.
        const limit = Math.max(0, layout.width - currentTarget.clientWidth)
        if (currentTarget.scrollLeft !== Math.min(view.current.left, limit)) {
          view.current.left = currentTarget.scrollLeft
          view.current.manual = true
        }
        const bottom = Math.max(0, layout.height - currentTarget.clientHeight)
        if (currentTarget.scrollTop !== Math.min(view.current.top, bottom)) view.current.manual = true
      }}
      className="h-full min-h-0 min-w-0 overflow-auto bg-[var(--color-background)] text-[var(--color-text-primary)] [container-type:size]"
    >
      <div
        data-testid="agent-teams-canvas"
        className="relative mx-auto"
        style={{ width: layout.width, minWidth: naturalWidth, height: layout.height }}
      >
        <div
          data-testid="agent-teams-formation-layer"
          role="group"
          aria-label={t('agentTeams.canvas.formation')}
          className="pointer-events-none absolute inset-x-0 top-0 h-[388px]"
        />
        <div
          data-testid="agent-teams-task-layer"
          role="group"
          aria-label={t('agentTeams.canvas.tasks')}
          className="pointer-events-none absolute inset-x-0"
          style={{ top: TASKS_TITLE_Y, height: layout.height - TASKS_TITLE_Y }}
        />

        <svg
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0"
          width={layout.width}
          height={layout.height}
        >
          {layout.lanes.map((lane, index) => (
            <g key={lane.depth} data-testid={`agent-teams-canvas-lane-${lane.depth}`}>
              <rect
                x={lane.x}
                y={lane.y}
                width={lane.width}
                height={lane.height}
                rx={14}
                fill={index % 2 === 0 ? 'var(--color-surface-container-low)' : 'var(--color-surface-container-high)'}
                fillOpacity={0.62}
                stroke="var(--color-outline)"
              />
              <path
                d={`M ${lane.x + 12},436 L ${lane.x + lane.width - 12},436`}
                stroke="var(--color-outline)"
              />
            </g>
          ))}

          {leadPosition && workerPositions.length > 0 ? (
            <g data-channel="lead">
              <path
                d={`M ${leadPosition.centerX},${LEAD_FOOT} L ${leadPosition.centerX},${LEAD_BUS_Y}`}
                fill="none"
                stroke="var(--color-border)"
                strokeWidth={2}
                strokeDasharray="6 6"
              />
              <path
                d={`M ${workerPositions[0]!.centerX},${LEAD_BUS_Y} L ${workerPositions.at(-1)!.centerX},${LEAD_BUS_Y}`}
                fill="none"
                stroke="var(--color-border)"
                strokeWidth={2}
                strokeDasharray="6 6"
              />
              {workerPositions.map(position => (
                <path
                  key={position.member.agentId}
                  d={`M ${position.centerX},${LEAD_BUS_Y} L ${position.centerX},${MEMBER_TOP}`}
                  fill="none"
                  stroke="var(--color-outline)"
                  strokeWidth={2}
                  strokeDasharray="6 6"
                />
              ))}
            </g>
          ) : null}

          {workerPositions.length > 0 ? (
            <g data-channel="peer">
              <path
                d={`M ${workerPositions[0]!.centerX},${MEMBER_FOOT} L ${workerPositions[0]!.centerX},${PEER_BUS_Y} L ${workerPositions.at(-1)!.centerX},${PEER_BUS_Y} L ${workerPositions.at(-1)!.centerX},${MEMBER_FOOT}`}
                fill="none"
                stroke="var(--color-border)"
                strokeWidth={2}
                strokeDasharray="4 7"
              />
              {workerPositions.slice(1, -1).map(position => (
                <path
                  key={position.member.agentId}
                  d={`M ${position.centerX},${MEMBER_FOOT} L ${position.centerX},${PEER_BUS_Y}`}
                  fill="none"
                  stroke="var(--color-border)"
                  strokeWidth={2}
                  strokeDasharray="4 7"
                />
              ))}
            </g>
          ) : null}

          {layout.tasks.flatMap(to => to.task.blockedBy.map(dependencyId => {
            const from = layout.byId.get(dependencyId)
            if (!from) return null
            const satisfied = from.task.status === 'completed'
            const fresh = clearedBlockers.get(to.task.id)?.has(dependencyId) === true
            const owner = taskOwnerVisual(from.task, snapshot, uniqueMembers, from.depth)
            const related = !focusedChain || (focusedChain.has(from.task.id) && focusedChain.has(to.task.id))
            return (
              <g key={`${dependencyId}-${to.task.id}`}>
                <path
                  data-testid={`agent-teams-canvas-edge-${dependencyId}-${to.task.id}`}
                  data-edge-satisfied={satisfied ? 'true' : 'false'}
                  data-edge-fresh={fresh ? 'true' : 'false'}
                  data-edge-active={focusedChain && related ? 'true' : 'false'}
                  d={dependencyPath(from, to)}
                  fill="none"
                  stroke={fresh ? 'var(--color-success)' : satisfied ? owner?.accent ?? 'var(--color-text-secondary)' : 'var(--color-border)'}
                  strokeWidth={fresh ? 3 : focusedChain && related ? 2.5 : 2}
                  strokeDasharray="7 7"
                  opacity={related ? (satisfied ? 0.95 : 0.8) : 0.2}
                  className={`${satisfied ? 'agent-teams-flow' : ''} ${fresh && related ? 'agent-teams-unlocked' : ''}`}
                />
                <circle
                  cx={to.x - 4}
                  cy={to.y + TASK_HEIGHT / 2}
                  r={3.2}
                  fill={fresh ? 'var(--color-success)' : satisfied ? owner?.accent ?? 'var(--color-text-secondary)' : 'var(--color-border)'}
                  opacity={related ? 1 : 0.2}
                />
              </g>
            )
          }))}

          {activeTethers.map(position => {
            const task = layout.byId.get(position.currentTask!.id)!
            return (
              <path
                key={position.member.agentId}
                data-testid={`agent-teams-canvas-tether-${position.member.agentId}`}
                data-task-id={task.task.id}
                d={cubicTether(position.centerX, task)}
                fill="none"
                stroke={position.accent}
                strokeWidth={2.5}
                strokeDasharray="8 6"
                opacity={0.95}
                className="agent-teams-flow"
              />
            )
          })}

          {routes.map(route => (
            <path
              key={route.key}
              data-testid="agent-teams-active-flight-path"
              data-flight-channel={route.channel}
              d={route.path}
              fill="none"
              stroke={route.color}
              strokeWidth={2.5}
              strokeDasharray="7 7"
              className="agent-teams-flow"
            />
          ))}
        </svg>

        <div hidden={splitView} className={layout.columns === 1 ? '@max-[740px]:hidden' : undefined} aria-hidden="true">
          <div
            className="absolute z-[var(--z-raised)] whitespace-nowrap text-[11px] font-semibold text-[var(--color-text-tertiary)]"
            style={{ left: FORMATION_TITLE_X, top: FORMATION_TITLE_Y }}
          >
            {t('agentTeams.canvas.formation')}
          </div>
          <div
            className="absolute z-[var(--z-raised)] whitespace-nowrap text-[11px] font-semibold text-[var(--color-text-tertiary)]"
            style={{ left: FORMATION_TITLE_X, top: TASKS_TITLE_Y }}
          >
            {t('agentTeams.canvas.tasks')}
          </div>
        </div>

        {layout.lanes.map(lane => {
          if (lane.count === 0) return null
          const completed = layout.tasks.filter(task => task.depth === lane.depth && task.state === 'completed').length
          return (
            <div
              key={lane.depth}
              className="absolute z-[var(--z-raised)] flex items-center justify-between px-3"
              style={{ left: lane.x, top: LANE_TOP + 8, width: lane.width }}
            >
              <span className="truncate text-[11px] font-semibold text-[var(--color-text-secondary)]">
                {t('agentTeams.canvas.laneDepth', { layer: lane.depth + 1 })}
              </span>
              <span className="shrink-0 font-mono text-[11px] font-medium text-[var(--color-text-secondary)]">
                {completed}/{lane.count}
              </span>
            </div>
          )
        })}

        {membersByPosition.map(position => (
          <MemberNode
            key={position.member.agentId}
            position={position}
            selected={isSelectedMember(position.member, selectedMemberId)}
            hasActiveMessage={activeParticipants.has(position.member.agentId)}
            leadStatus={position.isLead ? leadStatusLabel(snapshot, t) : undefined}
            leadModel={leadModel}
            onSelect={() => onSelectMember(position.member, position.isLead)}
            t={t}
          />
        ))}

        {layout.tasks.map(positioned => (
          <TaskCard
            key={positioned.task.id}
            positioned={positioned}
            snapshot={snapshot}
            members={uniqueMembers}
            focused={Boolean(focusedChain?.has(positioned.task.id))}
            justUnlocked={positioned.state === 'open' && clearedBlockers.has(positioned.task.id)}
            onHover={() => setHoveredTaskId(positioned.task.id)}
            onHoverEnd={() => setHoveredTaskId(current => current === positioned.task.id ? null : current)}
            onFocus={() => setKeyboardFocusedTaskId(positioned.task.id)}
            onBlur={() => setKeyboardFocusedTaskId(current => current === positioned.task.id ? null : current)}
            onSelect={() => onSelectTask(positioned.task)}
            t={t}
          />
        ))}

        {routes.map(route => (
          <div
            key={route.key}
            aria-hidden="true"
            data-testid="agent-teams-active-flight"
            data-flight-channel={route.channel}
            className="agent-teams-flight pointer-events-none absolute z-[var(--z-nav)] flex items-center gap-1.5 whitespace-nowrap rounded-full border-[1.5px] bg-[var(--color-surface-container-lowest)] px-2 py-1 shadow-[var(--shadow-card)]"
            style={{
              borderColor: route.color,
              color: route.color,
              offsetPath: `path('${route.path}')`,
              offsetDistance: '50%',
              offsetRotate: '0deg',
            } as CSSProperties}
          >
            <span className="h-[7px] w-[7px] rounded-full" style={{ backgroundColor: route.color }} />
            <span className="font-mono text-[11px] font-medium">{route.label}</span>
          </div>
        ))}

        <div
          data-testid="agent-teams-legend"
          className="absolute inset-x-0 z-[var(--z-raised)]"
          style={{ top: layout.legendY }}
        >
          <div className="sticky left-0 flex w-[min(100cqw,100%)] flex-wrap items-center gap-x-4 gap-y-1.5 px-3.5 pb-3 text-[11px] font-semibold text-[var(--color-text-secondary)] @min-[960px]:gap-x-[22px] @min-[960px]:px-8">
            <span className="flex items-center gap-1.5">
              <svg aria-hidden="true" width="26" height="6"><path d="M 0,3 L 26,3" stroke="var(--color-border)" strokeWidth="2" strokeDasharray="7 7" /></svg>
              {t('agentTeams.legend.unmet')}
            </span>
            <span className="flex items-center gap-1.5">
              <svg aria-hidden="true" width="26" height="6"><path d="M 0,3 L 26,3" stroke="var(--color-text-secondary)" strokeWidth="2" strokeDasharray="7 7" className="agent-teams-flow" /></svg>
              {t('agentTeams.legend.satisfied')}
            </span>
            <span className="flex items-center gap-1.5">
              <svg aria-hidden="true" width="26" height="6"><path d="M 0,3 L 26,3" stroke="var(--color-info)" strokeWidth="2.5" strokeDasharray="8 6" className="agent-teams-flow" /></svg>
              {t('agentTeams.legend.tether')}
            </span>
            <span className="flex items-center gap-1.5">
              <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full bg-[var(--color-success)]" />
              {t('agentTeams.legend.unlocked')}
            </span>
            <span className="flex items-center gap-1.5">
              <span aria-hidden="true" className="h-4 w-4 rounded-full border-[1.5px] border-[var(--color-info)]" />
              {t('agentTeams.legend.flight')}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
