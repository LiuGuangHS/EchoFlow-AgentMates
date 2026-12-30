import { ArrowUpRight, Clock } from 'lucide-react'
import { Card } from '@/components/ui/Card'
import { Button } from '@/components/ui/Button'
import { useTranslation } from '@/i18n'
import { useTaskStore } from '@/stores/taskStore'
import { describeTaskSchedule, formatTaskDate, taskIsActive, type ScheduledTaskResult, type ScheduledTaskRunsResult, type ScheduledTaskListResult } from '@/lib/scheduledTask'
import { openDesktopNotificationTarget } from '@/lib/desktopNotificationNavigation'
import { isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'
import { useTabStore } from '@/stores/tabStore'
import type { TaskRun } from '@/types/task'
import { TaskRunStatusBadge } from './TaskRunStatusBadge'

/** A run may acquire its session before it finishes, or never have one. */
export function TaskRunSessionButton({ run, inChat = false }: { run: TaskRun; inChat?: boolean }) {
  const t = useTranslation()
  const { sessionId, taskName } = run
  if (!sessionId?.trim()) return null

  const open = () => {
    const existing = useTabStore.getState().tabs.find(tab => tab.sessionId === sessionId)
    // The summary-only projection omits the task name.
    const title = existing?.title || taskName || useTaskStore.getState().tasks.find(task => task.id === run.taskId)?.name
    openDesktopNotificationTarget({ type: 'session', sessionId, title })
  }

  return (
    <Button
      variant={inChat ? 'secondary' : 'ghost'}
      size="sm"
      className={isPhoneWorkspaceMode() ? 'min-h-11 min-w-11 max-w-full' : 'max-w-full'}
      icon={inChat ? undefined : <ArrowUpRight size={12} strokeWidth={1.75} aria-hidden="true" />}
      iconPosition="end"
      onClick={open}
    >
      {inChat
        ? <span className="truncate">{t('chat.openReferencedSession', { id: taskName || sessionId })}</span>
        : t('tasks.openSession')}
    </Button>
  )
}

export function ScheduledTaskCard({ result }: { result: ScheduledTaskResult | ScheduledTaskRunsResult | ScheduledTaskListResult }) {
  const { tasks, loaded, isLoading, error, openTaskEditor } = useTaskStore()
  const t = useTranslation()
  const scheduleStatus = (task: ScheduledTaskListResult['tasks'][number]) => {
    if (task.scheduleState === 'completed') return t('scheduledChat.completed')
    return taskIsActive(task) ? '' : t('scheduledChat.paused')
  }
  if (result.kind === 'scheduled_task_list') return <Card padding="sm" className="space-y-2">
    <p className="text-[13px] font-medium">{t('scheduledPage.title')} · {result.totalCount ?? result.tasks.length}</p>
    {result.tasks.map(task => <div key={task.id} className="flex items-center gap-2 text-[12px]">
      <Clock size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="truncate">{task.name || task.promptPreview || task.id}</p>
        <p className="text-[var(--color-text-secondary)]">{[describeTaskSchedule(task, t), scheduleStatus(task)].filter(Boolean).join(' · ')}</p>
      </div>
      <Button size="sm" variant="secondary" onClick={() => openTaskEditor(task.id)}>{t('scheduledChat.open')}</Button>
    </div>)}
  </Card>
  if (result.kind === 'scheduled_task_runs') return <Card padding="sm" className="space-y-2">
    <p className="text-[13px] font-medium">{t('scheduledChat.results')}</p>
    {result.runs.length === 0 ? <p className="text-[12px] text-[var(--color-text-secondary)]">{t('scheduledChat.noRuns')}</p> : null}
    {result.runs.map(run => <div key={run.id} className="flex flex-wrap items-center gap-2 text-[12px]">
      <span className="min-w-0 [overflow-wrap:anywhere]">{run.taskName || run.taskId}{run.startedAt && ` · ${formatTaskDate(run.startedAt)}`}</span>
      <TaskRunStatusBadge status={run.status} review={run.review} />
      <TaskRunSessionButton run={run} inChat />
      {run.output || run.error || run.outputPreview || run.errorPreview ? <details className="w-full"><summary className="cursor-pointer">{t('scheduledChat.results')}</summary><pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[12px]">{run.error || run.errorPreview || run.output || run.outputPreview}</pre></details> : null}
    </div>)}
  </Card>
  const liveTask = result.operation === 'deleted' ? undefined : tasks.find(task => task.id === result.taskId)
  const task = liveTask ?? result.task
  const deleted = result.operation === 'deleted' || (loaded && !isLoading && !error && !liveTask)
  const status = deleted ? t('scheduledChat.deleted') : scheduleStatus(task)
  return <Card padding="md" className="flex items-center gap-3" data-testid="scheduled-task-card">
    <Clock size={22} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-secondary)]" />
    <div className="min-w-0 flex-1">
      <p className="truncate text-[14px] font-medium text-[var(--color-text-primary)]">{task.name || task.prompt}</p>
      <p className="text-[12px] text-[var(--color-text-secondary)]">{describeTaskSchedule(task, t)}</p>
      {status ? <p className="text-[12px] text-[var(--color-text-tertiary)]">{status}</p> : null}
    </div>
    <Button size="sm" variant="secondary" disabled={deleted} onClick={() => openTaskEditor(result.taskId)}>{t('scheduledChat.open')}</Button>
  </Card>
}
