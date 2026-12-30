import { AlarmClock, ClockPlus, ListChecks } from 'lucide-react'
import { Dropdown } from '@/components/ui/Dropdown'
import { IconButton } from '@/components/ui/IconButton'
import { useTranslation, type TranslationKey } from '@/i18n'
import { decisionIdentity, type AttentionDecision } from '../../../../src/shared/sessionAttentionSnapshot'
import type { TaskInboxItem } from './taskInboxModel'

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string

export type TaskInboxActions = {
  items: ReadonlyMap<string, TaskInboxItem>
  complete: boolean
  open: (item: TaskInboxItem, target: AttentionDecision | 'review') => void
  remind?: (item: TaskInboxItem, until: number | null) => boolean
}

function decisionLabel(decision: AttentionDecision, t: Translate) {
  switch (decision.kind) {
    case 'question': return t('inbox.question')
    case 'tool': return t('inbox.tool', { tool: decision.toolName })
    case 'team_plan': return t('inbox.teamPlan')
    case 'plan_exit': return t('inbox.planExit')
  }
}

export function taskInboxLabel(item: TaskInboxItem, complete: boolean, t: Translate) {
  if (item.reminder) {
    return t('inbox.until', { time: new Date(item.reminder.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })
  }
  if (item.uncertain) return t('inbox.uncertain')
  if (item.decisions.length > 1) {
    return complete ? t('inbox.pendingCount', { count: item.decisions.length }) : t('mobile.group.attention')
  }
  if (item.decisions[0]) return decisionLabel(item.decisions[0], t)
  if (item.execution === 'failed') return t('inbox.failed')
  if (item.reviewCount) return t('inbox.reviewNotes', { count: item.reviewCount })
  if (item.execution === 'waiting_team') return t('chat.activeGoal.waitingTeam')
}

type PanelProps = { item: TaskInboxItem; actions: TaskInboxActions; touch?: boolean }

export function TaskInboxPanel({ item, actions, touch }: PanelProps) {
  const t = useTranslation()
  const Icon = item.reminder ? AlarmClock : item.decisions.length || item.reviewCount ? ListChecks : ClockPlus
  const label = t('inbox.itemMenu', { name: item.session.title || t('tabs.untitled') })
  const menu = item.decisions.map((decision, index) => ({
    value: decisionIdentity(decision),
    label: (item.decisions.length > 1 ? (index + 1) + '. ' : '') + decisionLabel(decision, t),
  }))
  if (item.reviewCount) menu.push({ value: 'review', label: t('inbox.reviewNotes', { count: item.reviewCount }) })
  if (actions.remind) {
    if (item.reminder) menu.push({ value: 'cancel', label: t('inbox.cancel') })
    else menu.push(
      { value: 'short', label: t('inbox.remindShort') },
      { value: 'hour', label: t('inbox.remindHour') },
    )
  }
  if (!actions.remind && menu.length <= 1) return null

  function choose(action: string) {
    if (action === 'review') return actions.open(item, 'review')
    if (action === 'cancel') return actions.remind?.(item, null)
    if (action === 'short' || action === 'hour') {
      const minutes = action === 'short' ? 15 : 60
      return actions.remind?.(item, Date.now() + minutes * 60_000)
    }
    const target = item.decisions.find(decision => decisionIdentity(decision) === action)
    if (target) actions.open(item, target)
  }

  return (
    <Dropdown
      align="right"
      width={240}
      label={label}
      value=""
      items={menu}
      onChange={choose}
      trigger={(
        <IconButton
          size={touch ? '2xl' : 'sm'}
          data-task-inbox-menu={item.session.id}
          surface="sidebar"
          tone="muted"
          label={label}
          icon={<Icon size={15} aria-hidden="true" />}
        />
      )}
    />
  )
}
