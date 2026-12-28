import { describeTaskSchedule } from '@/lib/scheduledTask'
import { Fragment, useCallback, useState, useRef } from 'react'
import { CirclePause, CirclePlay, Clock, Ellipsis, Pencil, Play, ScrollText, Trash2 } from 'lucide-react'
import { ApiError } from '@/api/client'
import { connectionSignal } from '@/api/connectionLifetime'
import { useUIStore } from '@/stores/uiStore'
import type { CronTask } from '../../types/task'
import { isOneTimeTask, useTaskStore } from '../../stores/taskStore'
import { useTranslation } from '../../i18n'
import { TaskRunsPanel } from './TaskRunsPanel'
import { ConfirmPopover } from '@/components/tasks/ConfirmPopover'
import { Badge, StatusDot } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Spinner } from '@/components/ui/Spinner'
import { IconButton } from '@/components/ui/IconButton'
import { useDismissable } from '@/hooks/useDismissable'

type Props = {
  task: CronTask
  showLogs: boolean
  onToggleLogs: () => void
}

type Confirmation = Pick<CronTask, 'id' | 'revision' | 'enabled'> & {
  action: 'run' | 'delete' | 'toggle'
  owner: AbortSignal
}

export function TaskRow({ task, showLogs, onToggleLogs }: Props) {
  const { deleteTask, updateTask, runTask, fetchTasks, rowStates, setRowState } = useTaskStore()
  const owner = connectionSignal()
  const addToast = useUIStore(state => state.addToast)
  const t = useTranslation()
  const openTaskEditor = useTaskStore(state => state.openTaskEditor)
  const [showMenu, setShowMenu] = useState(false)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const {
    run: isRunning, delete: isDeleting, toggle: isToggling,
    unconfirmedRun, logsVersion = 0,
  } = rowStates.get(task.id) ?? {}
  // Only launches settling during this visit should start the panel's fast polling.
  const [initialLogsVersion] = useState(logsVersion)
  const menuRef = useRef<HTMLDivElement>(null)
  const confirmRef = useRef<HTMLDivElement>(null)

  // Two overlays with independent open states, so two subscriptions rather
  // than one handler branching on both. The hand-rolled version listened on
  // `mousedown`, which does not fire reliably for touch — on the H5 build
  // tapping outside left this menu open. Escape now closes them too; neither
  // overlay lives inside a dialog, so no propagation guard is needed.
  const closeMenu = useCallback(() => setShowMenu(false), [])
  const closeConfirm = useCallback(() => setConfirmation(null), [])

  useDismissable({ open: showMenu, refs: [menuRef], onDismiss: closeMenu })
  useDismissable({ open: confirmation !== null, refs: [confirmRef], onDismiss: closeConfirm })

  const openConfirm = (action: Confirmation['action']) => {
    closeMenu()
    setConfirmation({ action, owner, id: task.id, revision: task.revision, enabled: task.enabled })
  }

  // A finished one-time task has no future run to resume; it is not "disabled".
  const finished = task.scheduleState === 'completed'
  const oneTime = isOneTimeTask(task)
  // A claimed one-shot has no next run, even before its terminal revision arrives.
  const claimed = task.schedule?.kind === 'once' && !!task.lastFiredAt && task.nextRunAt === undefined
  const canRun = task.enabled && !finished && !claimed
  // Retire the old confirmation before a refreshed row can act on another task or revision.
  if (confirmation && (
    confirmation.owner.aborted ||
    confirmation.id !== task.id ||
    confirmation.revision !== task.revision ||
    confirmation.enabled !== task.enabled ||
    (confirmation.action === 'run' && !canRun) ||
    (confirmation.action === 'toggle' && finished)
  )) {
    setConfirmation(null)
  }

  const handleRunNow = async ({ id, revision, owner }: Confirmation) => {
    let refreshTask = oneTime
    try {
      if (!showLogs) onToggleLogs() // open logs panel (accordion will close others)
      if (revision === undefined) await runTask(id)
      else await runTask(id, revision)
    } catch (error) {
      if (owner.aborted) return
      const status = error instanceof ApiError ? error.status : undefined
      const body = error instanceof ApiError ? error.body : null
      const code = body && typeof body === 'object' && 'error' in body ? body.error : undefined
      if (status === 409 && code === 'CONFLICT') {
        refreshTask = true
        addToast({ type: 'warning', message: t('tasks.toggleConflict') })
        return
      }
      const refused = (status === 400 && code === 'BAD_REQUEST') ||
        (status === 404 && code === 'NOT_FOUND') ||
        (status === 503 && (code === 'SCHEDULED_TASK_UNAVAILABLE' || code === 'MIGRATION_IN_PROGRESS'))
      let message = t('scheduledChat.unavailable')
      if (status === 409 && code === 'SCHEDULED_SESSION_BUSY') message += ` · ${t('sidebar.sessionRunning')}`
      else if (status === 409 && code === 'SCHEDULED_TASK_RUNNING') message += ` · ${t('session.activity.task.inProgress')}`
      else if (!refused) setRowState(id, { unconfirmedRun: { revision } })
      addToast({ type: 'error', message })
    } finally {
      if (!owner.aborted) {
        setRowState(id, { logsVersion: logsVersion + 1 })
        if (refreshTask) await fetchTasks()
      }
    }
  }

  const handleChange = async ({ action, id, revision, enabled, owner }: Confirmation) => {
    try {
      if (action === 'toggle') {
        await updateTask(id, revision === undefined ? { enabled: !enabled } : { enabled: !enabled, revision })
      } else if (action === 'delete') {
        if (revision === undefined) await deleteTask(id)
        else await deleteTask(id, revision)
      }
    } catch (err) {
      if (owner.aborted) return
      if (err instanceof ApiError && err.status === 409) {
        addToast({ type: 'warning', message: t('tasks.toggleConflict') })
        await fetchTasks()
      } else if (action === 'toggle') {
        console.error('Failed to update task:', err)
        addToast({ type: 'error', message: t('tasks.toggleFailed') })
      } else {
        addToast({ type: 'error', message: t('tasks.deleteFailed') })
      }
    }
  }

  const handleConfirm = async () => {
    if (!confirmation || confirmation.owner.aborted) return
    const { action, id } = confirmation
    if (action === 'run' && !canRun) return
    // Read synchronously so even two clicks in the same render batch share the lock.
    if (useTaskStore.getState().rowStates.get(id)?.[action]) return
    closeConfirm()
    setRowState(id, action === 'run' ? { run: true, unconfirmedRun: undefined } : { [action]: true })
    try {
      if (action === 'run') await handleRunNow(confirmation)
      else await handleChange(confirmation)
    } finally {
      if (!confirmation.owner.aborted) setRowState(id, { [action]: false })
    }
  }

  // One meta line rather than three stacked fragments, per the handoff: the
  // row is scanned for its name and its schedule, and the rest reads as a
  // single caption. Dates sit in tabular mono so they line up down the list;
  // the labels and the free-text description stay in the UI face.
  const meta: Array<{ key: string; label?: string; value: string; mono: boolean }> = [
    { key: 'created', label: t('tasks.createdAt'), value: new Date(task.createdAt).toLocaleDateString(), mono: true },
    ...(task.lastFiredAt
      ? [{ key: 'last', label: t('tasks.lastRunAt'), value: new Date(task.lastFiredAt).toLocaleDateString(), mono: true }]
      : []),
    ...(task.description ? [{ key: 'desc', value: task.description, mono: false }] : []),
  ]

  return (
    <div className="@container">
      <div
        role="group"
        aria-label={task.name}
        className="group grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 px-3 py-3 transition-colors hover:bg-[var(--color-surface-hover)] @xl:flex @xl:gap-3 @xl:px-4"
      >
        {/* Left: status + info */}
        <StatusDot
          tone={task.enabled ? 'success' : 'neutral'}
          size="md"
          label={finished ? t('scheduledChat.completed') : task.enabled ? t('tasks.active') : t('tasks.disabled')}
        />
        <div className="min-w-0 flex-1 @max-xl:contents">
          <div className="text-sm font-medium text-[var(--color-text-primary)] [overflow-wrap:anywhere] @xl:truncate">{task.name}</div>
          <div className="col-start-2 col-end-4 row-start-2 truncate text-xs text-[var(--color-text-tertiary)] @xl:mt-0.5">
            {meta.map((part, index) => (
              <Fragment key={part.key}>
                {index > 0 && ' · '}
                {part.label}
                {part.mono
                  ? <span className="font-mono text-[11px] tabular-nums">{part.value}</span>
                  : part.value}
              </Fragment>
            ))}
          </div>
        </div>

        {/* Right: schedule + actions. The schedule is a sentence, not code, so
            it is not set in mono; the raw cron stays on hover. */}
        <Badge
          title={task.cron}
          icon={<Clock size={11} strokeWidth={2} aria-hidden="true" className="shrink-0" />}
          className="col-start-2 col-end-4 row-start-3 max-w-full justify-self-start @max-xl:whitespace-normal @max-xl:[overflow-wrap:anywhere]"
        >
          {describeTaskSchedule(task, t)}
        </Badge>

        <div className="relative flex shrink-0 items-center gap-0.5">
          {/* Run Now */}
          <div className="@xl:relative" ref={confirmation?.action === 'run' ? confirmRef : undefined}>
            <IconButton
              icon={isRunning
                ? <Spinner className="text-[var(--color-info)]" />
                : <Play size={16} strokeWidth={1.75} aria-hidden="true" />}
              label={t('tasks.runNow')}
              className="@max-xl:min-h-11 @max-xl:min-w-11"
              showTooltip={canRun}
              size="sm"
              tone="secondary"
              aria-busy={isRunning || undefined}
              disabled={isRunning || !canRun}
              onClick={() => confirmation?.action === 'run' ? closeConfirm() : openConfirm('run')}
            />
            {confirmation?.action === 'run' && (
              <ConfirmPopover
                message={oneTime ? t('tasks.confirmRunOnce') : t('tasks.confirmRun')}
                confirmLabel={t('tasks.runNow')}
                onConfirm={handleConfirm}
                onCancel={closeConfirm}
                cancelLabel={t('common.cancel')}
              />
            )}
          </div>

          {/* View Logs — `pressed` carries both the resting fill and the
              `aria-pressed` state the hand-rolled className could not. The
              tone is the same quiet `secondary` as its neighbours in both
              states; no className color override, since two `text-[…]` values
              would be resolved by stylesheet order. */}
          <IconButton
            icon={<ScrollText size={16} strokeWidth={1.75} aria-hidden="true" />}
            label={t('tasks.viewLogs')}
            className="@max-xl:min-h-11 @max-xl:min-w-11"
            size="sm"
            tone="secondary"
            pressed={showLogs}
            onClick={onToggleLogs}
          />

          {/* More menu */}
          <div className="relative" ref={menuRef}>
            <IconButton
              icon={<Ellipsis size={16} strokeWidth={1.75} aria-hidden="true" />}
              label={t('tasks.moreActions')}
              className="@max-xl:min-h-11 @max-xl:min-w-11"
              size="sm"
              tone="secondary"
              aria-haspopup="menu"
              aria-expanded={showMenu}
              onClick={() => { setShowMenu(!showMenu); closeConfirm() }}
            />

            {showMenu && !confirmation && (
              <div className="glass-panel absolute right-0 top-full z-[var(--z-dropdown)] mt-1.5 w-44 rounded-[var(--radius-lg)] p-1">
                {/* Edit */}
                <Button
                  variant="ghost"
                  size="base"
                  block
                  onClick={() => {
                    setShowMenu(false)
                    openTaskEditor(task.id)
                  }}
                  icon={<Pencil size={14} strokeWidth={1.75} aria-hidden="true" />}
                >
                  <span className="flex-1 text-left">{t('tasks.edit')}</span>
                </Button>

                {!finished && (
                  <Button
                    variant="ghost"
                    size="base"
                    block
                    loading={isToggling}
                    onClick={() => openConfirm('toggle')}
                    icon={task.enabled
                      ? <CirclePause size={14} strokeWidth={1.75} aria-hidden="true" />
                      : <CirclePlay size={14} strokeWidth={1.75} aria-hidden="true" />}
                  >
                    <span className="flex-1 text-left">{task.enabled ? t('common.disable') : t('common.enable')}</span>
                  </Button>
                )}

                <div className="mx-1 my-1 h-px bg-[var(--color-border)]" />

                <Button
                  variant="danger-ghost"
                  size="base"
                  block
                  loading={isDeleting}
                  onClick={() => openConfirm('delete')}
                  icon={<Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />}
                >
                  <span className="flex-1 text-left">{t('common.delete')}</span>
                </Button>
              </div>
            )}

            {/* Confirm popovers for menu actions */}
            {confirmation?.action === 'toggle' && (
              <div ref={confirmRef}>
                <ConfirmPopover
                  message={confirmation.enabled ? t('tasks.confirmDisable') : t('tasks.confirmEnable')}
                  confirmLabel={confirmation.enabled ? t('common.disable') : t('common.enable')}
                  onConfirm={handleConfirm}
                  onCancel={closeConfirm}
                  cancelLabel={t('common.cancel')}
                />
              </div>
            )}
            {confirmation?.action === 'delete' && (
              <div ref={confirmRef}>
                <ConfirmPopover
                  message={t('tasks.confirmDelete')}
                  confirmLabel={t('common.delete')}
                  onConfirm={handleConfirm}
                  onCancel={closeConfirm}
                  cancelLabel={t('common.cancel')}
                  confirmVariant="danger"
                />
              </div>
            )}
          </div>
        </div>
      </div>

      {unconfirmedRun && unconfirmedRun.revision === task.revision && (
        <p role="status" className="px-4 pb-3 text-xs text-[var(--color-warning)]">
          {t('tasks.runUnconfirmed')}
        </p>
      )}

      {/* Runs panel — full-bleed inside the list card, so it reads as a drawer
          under the row rather than a second card floating inside it. */}
      {showLogs && (
        <TaskRunsPanel taskId={task.id} onClose={onToggleLogs} refreshKey={logsVersion - initialLogsVersion} />
      )}

      {/* Edit modal */}

    </div>
  )
}
