import { useEffect } from 'react'
import { NewTaskModal, TaskEditorDialog } from '@/components/tasks/NewTaskModal'
import { useTaskTouchLayout } from './useTaskTouchLayout'
import { ErrorState } from '@/components/ui/ErrorState'
import { Spinner } from '@/components/ui/Spinner'
import { useTaskStore } from '@/stores/taskStore'
import { useTranslation } from '@/i18n'

/** One editor shared by task rows, transcript cards and schedule triggers. */
export function TaskEditorHost() {
  const { editorTaskId, closeTaskEditor, tasks, loaded, isLoading, error, fetchTasks } = useTaskStore()
  const t = useTranslation()
  const touch = useTaskTouchLayout()
  useEffect(() => {
    if (editorTaskId) void fetchTasks()
  }, [editorTaskId, fetchTasks])
  if (!editorTaskId) return null
  const task = tasks.find(entry => entry.id === editorTaskId)
  if (task) return <NewTaskModal key={editorTaskId} open editTask={task} onClose={closeTaskEditor} />
  return <TaskEditorDialog touch={touch} open onClose={closeTaskEditor} title={t('tasks.editTitle')}>
    {isLoading || (!loaded && !error) ? <Spinner label={t('common.loading')} /> :
      <ErrorState className={touch ? '[&>button]:min-h-11' : undefined} title={error ? t('scheduledChat.unavailable') : t('scheduledChat.deleted')} detail={error ?? undefined} onRetry={() => void fetchTasks()} retryLabel={t('common.retry')} />}
  </TaskEditorDialog>
}
