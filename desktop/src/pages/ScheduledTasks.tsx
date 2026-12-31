import { useEffect, useRef } from 'react'
import { Info } from 'lucide-react'
import { useTaskStore } from '../stores/taskStore'
import { useUIStore } from '../stores/uiStore'
import { useTranslation } from '../i18n'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { Button } from '@/components/ui/Button'
import { ErrorState } from '@/components/ui/ErrorState'
import { Spinner } from '@/components/ui/Spinner'
import { TaskList } from '../components/tasks/TaskList'
import { TaskEmptyState } from '../components/tasks/TaskEmptyState'
import { NewTaskModal } from '../components/tasks/NewTaskModal'
import { useTaskTouchLayout } from '../components/tasks/useTaskTouchLayout'

export function ScheduledTasks() {
  const { tasks, fetchTasks, loaded, isLoading, error } = useTaskStore()
  const activeModal = useUIStore((s) => s.activeModal)
  const openModal = useUIStore((s) => s.openModal)
  const closeModal = useUIStore((s) => s.closeModal)
  const t = useTranslation()
  const createButton = useRef<HTMLButtonElement>(null)
  const touch = useTaskTouchLayout()

  useEffect(() => {
    void fetchTasks()
  }, [fetchTasks])

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--color-surface)]">
      <div className="mx-auto max-w-[960px] px-4 pb-16 pt-5 sm:px-10 sm:pt-9">
        {/* Page head: 22 semibold title, 13 tertiary description, the one
            primary action on the right — the same head every list page uses. */}
        <header className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 sm:flex sm:items-end sm:gap-4">
          <div className="contents sm:block sm:min-w-0 sm:flex-1">
            <h1 className="text-[22px] font-semibold leading-[1.3] text-[var(--color-text-primary)]">
              {t('scheduledPage.title')}
            </h1>
            <p className="col-span-2 row-start-2 text-[13px] leading-[1.6] text-[var(--color-text-tertiary)] sm:mt-1.5">
              {(() => {
                const parts = t('scheduledPage.subtitle').split('{code}')
                return (
                  <>
                    {parts[0]}
                    <code className="rounded-[var(--radius-xs)] bg-[var(--color-surface-container)] px-1.5 py-px font-mono text-[12px] text-[var(--color-text-primary)]">
                      /schedule
                    </code>
                    {parts[1]}
                  </>
                )
              })()}
            </p>
          </div>
          {/* The label carries its own "+", so no icon beside it. */}
          <Button ref={createButton} size="base" className={touch ? 'min-h-11 shrink-0' : 'shrink-0'} onClick={() => openModal('new-task')}>
            {t('tasks.newTask')}
          </Button>
        </header>

        {/* Desktop-online notice: a standing condition, not a fault, so it is
            the light info strip rather than a warning or the brand wash. */}
        <div className="mt-5 flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--color-info-container)] px-3 py-2 text-[13px] leading-[1.5] text-[var(--color-on-info-container)]">
          <Info size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
          <span>{t(getPhoneWorkspace()?.projectRoot ? 'mobile.workspace.scheduleNotice' : 'scheduledPage.desktopNotice')}</span>
        </div>

        {/* Content */}
        <div className="mt-5">
          {error && (
            <ErrorState
              title={tasks.length ? t('scheduledPage.refreshFailed') : t('common.error')}
              detail={error}
              onRetry={() => void fetchTasks()}
              retryLabel={t('common.retry')}
              className={touch ? 'mb-4 [overflow-wrap:anywhere] [&>button]:min-h-11' : 'mb-4 [overflow-wrap:anywhere]'}
            />
          )}
          {tasks.length > 0 ? (
            <TaskList tasks={tasks} createButton={createButton} />
          ) : isLoading || (!loaded && !error) ? (
            <div className="flex items-center justify-center py-16">
              <Spinner size={20} tone="brand" label={t('common.loading')} />
            </div>
          ) : !error && (
            <TaskEmptyState touch={touch} onCreateTask={() => openModal('new-task')} />
          )}
        </div>
      </div>

      {/* New Task Modal */}
      {activeModal === 'new-task' && (
        <NewTaskModal
          open
          onClose={closeModal}
        />
      )}
    </div>
  )
}
