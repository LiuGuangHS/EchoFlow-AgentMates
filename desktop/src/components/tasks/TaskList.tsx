import { useRef, useState, type RefObject } from 'react'
import { taskIsActive } from '@/lib/scheduledTask'
import type { CronTask } from '../../types/task'
import { TaskRow } from './TaskRow'
import { Card } from '@/components/ui/Card'
import { useTranslation } from '../../i18n'

type Props = {
  tasks: CronTask[]
  createButton?: RefObject<HTMLButtonElement>
}

export function TaskList({ tasks, createButton }: Props) {
  const t = useTranslation()
  const enabledCount = tasks.filter(taskIsActive).length
  const completedCount = tasks.filter(task => task.scheduleState === 'completed').length
  const [expandedLogsId, setExpandedLogsId] = useState<string | null>(null)
  const list = useRef<HTMLDivElement>(null)

  const focusAfterDelete = (index: number, trigger: HTMLButtonElement) => {
    // The store can remove the row before the delete promise settles.
    const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('[data-task-actions]') ?? [])
      .filter(button => button !== trigger)
    const target = buttons[index] ?? buttons.at(-1) ?? createButton?.current
    target?.focus()
  }

  return (
    <div ref={list} className="@container">
      {/* Stats */}
      <div className={`grid gap-3 ${completedCount ? 'grid-cols-2 @xl:grid-cols-4' : 'grid-cols-3'}`}>
        <StatCard label={t('tasks.totalTasks')} value={String(tasks.length)} />
        <StatCard label={t('tasks.active')} value={String(enabledCount)} />
        <StatCard label={t('tasks.disabled')} value={String(tasks.length - enabledCount - completedCount)} />
        {completedCount > 0 && <StatCard label={t('tasks.completed')} value={String(completedCount)} />}
      </div>

      {/* Only one run history panel is open at a time. */}
      <Card
        radius="lg"
        surface="lowest"
        padding="none"
        className="mt-4 divide-y divide-[var(--color-border)] [&>*:first-child>*:first-child]:rounded-t-[var(--radius-lg)] [&>*:last-child>*:last-child]:rounded-b-[var(--radius-lg)]"
      >
        {tasks.map((task, index) => (
          <TaskRow
            key={task.id}
            task={task}
            onDeleted={trigger => focusAfterDelete(index, trigger)}
            showLogs={expandedLogsId === task.id}
            onToggleLogs={() => setExpandedLogsId(expandedLogsId === task.id ? null : task.id)}
          />
        ))}
      </Card>
    </div>
  )
}

/** Label above, figure below: the figure is what the eye lands on. */
function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <Card radius="lg" surface="lowest" padding="none" className="flex flex-col gap-1 px-4 py-3.5">
      <div className="text-xs text-[var(--color-text-tertiary)]">{label}</div>
      <div className="text-[22px] font-semibold leading-[1.2] tabular-nums text-[var(--color-text-primary)]">
        {value}
      </div>
    </Card>
  )
}
