import {
  decisionIdentity, permissionDecision, teamPlanDecision,
  type AttentionDecision, type SessionAttention,
} from '../../../../src/shared/sessionAttentionSnapshot'
import { buildSidebarTaskGroups, getSessionModifiedTime, type SidebarTaskGroupId } from '@/components/layout/sidebarTaskGroups'
import type { PendingPermission } from '@/stores/chatStore'
import type { TeamPlanEntry } from '@/stores/teamPlanStore'
import type { SessionListItem } from '@/types/session'
import { isReminderQuiet, type InboxReminder } from './inboxReminders'

export type TaskInboxItem = {
  session: SessionListItem
  execution: 'idle' | 'running' | 'waiting_team' | 'failed' | 'completed'
  decisions: AttentionDecision[]
  uncertain: boolean
  reviewCount: number
  signals: string[]
  reminder?: InboxReminder
}

export type TaskInboxGroup = {
  id: SidebarTaskGroupId | 'attention' | 'review' | 'failed' | 'completed' | 'later'
  sessions: SessionListItem[]
}

export type LocalInboxState = {
  permissions: PendingPermission[]
  synced: boolean
  waitingTeam: boolean
  failure?: string
}

type ItemInput = {
  session: SessionListItem
  local?: LocalInboxState
  host?: SessionAttention
  /** A full snapshot can also assert absence, including for a closed tab. */
  complete?: boolean
  plan?: TeamPlanEntry['plan']
  running: boolean
  reviewCount: number
  reminder?: InboxReminder
  now: number
}

function currentPlan(input: ItemInput) {
  const { plan, host } = input
  const remote = host?.decisions.find(decision => decision.kind === 'team_plan')
  if (!remote && input.complete) return
  if (remote && (!plan || plan.planId !== remote.planId || plan.incarnationId !== remote.incarnationId ||
    plan.revision < remote.revision)) return remote
  if (plan?.state === 'review_pending') return teamPlanDecision(plan)
}

/** A synchronized socket owns both the presence and absence of approval cards.
 * Team plans are a separate decision stream, even for a connected session. */
export function taskInboxItem(input: ItemInput): TaskInboxItem {
  const { session, local, host, reviewCount, reminder, now } = input
  const cards = local?.permissions ?? []
  const useCards = !!local?.synced || (!input.complete && !host?.complete && cards.length > 0)
  const decisions: AttentionDecision[] = useCards
    ? cards.filter(card => !card.sourceConflict).map(permissionDecision)
    : host?.decisions.filter(decision => decision.kind !== 'team_plan') ?? []
  const plan = currentPlan(input)
  if (plan) decisions.push(plan)

  const uncertain = (useCards && cards.some(card => card.sourceConflict)) ||
    (host?.activityState === 'waiting' && !host.complete && (!local?.synced || cards.length > 0))
  const hostFailed = host?.activityState === 'failed'
  const failure = hostFailed || !!local?.failure
  const signals = decisions.map(decisionIdentity)
  // Remember both identities of a failure. Closing a tab only removes one
  // signal, while either a new turn or a new error before the next poll wakes it.
  if (hostFailed) signals.push('failure:' + (host.startedAt ?? 'unknown'))
  if (local?.failure) signals.push('failure:' + local.failure)
  if (uncertain) signals.push('uncertain')

  let execution: TaskInboxItem['execution'] = 'idle'
  if (local?.waitingTeam && !failure) execution = 'waiting_team'
  else if (input.running || host?.activityState === 'running') execution = 'running'
  else if (failure) execution = 'failed'
  else if (host?.activityState === 'completed') execution = 'completed'

  return {
    session, execution, decisions, uncertain, reviewCount, signals,
    reminder: reminder && isReminderQuiet(reminder, signals, now) ? reminder : undefined,
  }
}

export function needsDecision(item: TaskInboxItem) {
  return item.decisions.length > 0 || item.uncertain
}

function inboxGroup(item: TaskInboxItem): TaskInboxGroup['id'] | undefined {
  if (item.reminder) return 'later'
  if (needsDecision(item)) return 'attention'
  if (item.execution === 'failed') return 'failed'
  if (item.reviewCount) return 'review'
  if (item.execution === 'waiting_team') return 'running'
  return item.execution === 'idle' ? undefined : item.execution
}

const ORDER = ['attention', 'failed', 'review', 'running', 'completed', 'later'] as const
const NO_RUNNING = new Set<string>()

/** Give each task a single place in the list while keeping all its actions. */
export function groupTaskInbox(items: readonly TaskInboxItem[], now: number): TaskInboxGroup[] {
  const buckets = new Map<TaskInboxGroup['id'], TaskInboxItem[]>()
  const history: SessionListItem[] = []
  for (const item of items) {
    if (item.session.archived) continue
    const group = inboxGroup(item)
    if (!group) {
      history.push(item.session)
      continue
    }
    const rows = buckets.get(group)
    if (rows) rows.push(item)
    else buckets.set(group, [item])
  }
  const groups: TaskInboxGroup[] = []
  for (const id of ORDER) {
    const rows = buckets.get(id)
    if (!rows) continue
    rows.sort((a, b) => a.reminder && b.reminder
      ? a.reminder.until - b.reminder.until
      : getSessionModifiedTime(b.session) - getSessionModifiedTime(a.session))
    groups.push({ id, sessions: rows.map(row => row.session) })
  }
  return groups.concat(buildSidebarTaskGroups(history, NO_RUNNING, now))
}
