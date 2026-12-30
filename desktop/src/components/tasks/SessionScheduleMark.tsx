import { Clock } from 'lucide-react'
import { useTranslation } from '@/i18n'
import { useTaskStore } from '@/stores/taskStore'
import { describePendingRun, formatTaskDate, taskIsActive, taskIsAttached, upcomingTaskRun } from '@/lib/scheduledTask'

/** A noninteractive mark: session rows themselves are buttons. */
export function SessionScheduleMark({ sessionId }: { sessionId: string }) {
  const tasks = useTaskStore(state => state.tasks)
  const rowStates = useTaskStore(state => state.rowStates)
  const t = useTranslation()
  const attached = tasks.filter(task => taskIsAttached(task, sessionId))
  if (!attached.length) return null
  const enabled = attached.filter(taskIsActive)
  const now = Date.now()
  const pending = describePendingRun(enabled.filter(task => !rowStates.get(task.id)?.run), now, t)
  const parts = [t('scheduledChat.attached', { count: attached.length })]
  if (!enabled.length) parts.push(t('scheduledChat.paused'))
  else if (pending) parts.push(pending)
  else {
    let next: { at: number; timeZone?: string } | undefined
    for (const task of enabled) {
      const at = upcomingTaskRun(task, now)
      if (at !== null && (!next || at < next.at)) {
        next = { at, timeZone: task.schedule?.timeZone }
      }
    }
    if (next) {
      parts.push(t('scheduledChat.nextRun', { time: formatTaskDate(next.at, next.timeZone) }))
      if (next.timeZone) parts.push(next.timeZone)
    }
  }
  const label = parts.join(' · ')
  const Icon = Clock
  return <span role="img" aria-label={label} title={label} className="inline-flex shrink-0 text-[var(--color-text-tertiary)]"><Icon size={13} strokeWidth={1.75} aria-hidden="true" /></span>
}
