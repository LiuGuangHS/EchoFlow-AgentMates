import { describePendingRun, describeTaskSchedule, oneTimeRunClaimed, sameTaskTiming, taskIsActive } from '@/lib/scheduledTask'
import { Menu } from '@base-ui/react/menu'
import { Fragment, useId, useState, useRef } from 'react'
import { CirclePause, CirclePlay, Clock, Ellipsis, Pencil, Play, ScrollText, Trash2, type LucideIcon } from 'lucide-react'
import { ApiError } from '@/api/client'
import { connectionSignal } from '@/api/connectionLifetime'
import { useUIStore } from '@/stores/uiStore'
import type { CronTask } from '../../types/task'
import { isOneTimeTask, useTaskStore } from '../../stores/taskStore'
import { useTranslation } from '../../i18n'
import { TaskRunsPanel } from './TaskRunsPanel'
import { ConfirmPopover, TaskActionPopover } from './ConfirmPopover'
import { useTaskTouchLayout } from './useTaskTouchLayout'
import { Badge, StatusDot } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Spinner } from '@/components/ui/Spinner'
import { IconButton } from '@/components/ui/IconButton'

type Props = {
  task: CronTask
  showLogs: boolean
  onToggleLogs: () => void
  onDeleted?: (trigger: HTMLButtonElement) => void
}

type Confirmation = {
  task: CronTask
  enabled: boolean
  action: 'run' | 'delete' | 'toggle'
  owner: AbortSignal
}

function TaskMenuItem({ touch, icon: Icon, label, busy, danger, onSelect }: {
  touch: boolean
  icon: LucideIcon
  label: string
  busy?: boolean
  danger?: boolean
  onSelect: () => void
}) {
  const button = (
    <Button
      role={touch ? undefined : 'menuitem'}
      onClick={touch ? onSelect : undefined}
      variant={danger ? 'danger-ghost' : 'ghost'}
      size="base"
      block
      loading={busy}
      icon={<Icon size={14} strokeWidth={1.75} aria-hidden="true" />}
      className={touch ? 'min-h-11' : 'focus-visible:ring-inset focus-visible:ring-offset-0 forced-colors:data-[highlighted]:underline [[data-touch-h5]_&]:min-h-11'}
    >
      <span className="flex-1 text-left">{label}</span>
    </Button>
  )
  // Busy commands stay natively disabled and out of arrow navigation.
  return touch || busy ? button : <Menu.Item nativeButton label={label} render={button} onClick={onSelect} />
}

export function TaskRow({ task, showLogs, onToggleLogs, onDeleted }: Props) {
  const { deleteTask, updateTask, runTask, fetchTasks, rowStates, setRowState } = useTaskStore()
  const owner = connectionSignal()
  const addToast = useUIStore(state => state.addToast)
  const t = useTranslation()
  const openTaskEditor = useTaskStore(state => state.openTaskEditor)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const {
    run: isRunning, delete: isDeleting, toggle: isToggling,
    unconfirmedRun, logsVersion = 0,
  } = rowStates.get(task.id) ?? {}
  // Only launches settling during this visit should start the panel's fast polling.
  const [initialLogsVersion] = useState(logsVersion)
  const touch = useTaskTouchLayout()
  const [showMenu, setShowMenu] = useState(false)
  const popoverId = useId()
  const logsId = useId()
  const runOpen = confirmation?.action === 'run'
  const moreOpen = showMenu || (confirmation !== null && !runOpen)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  const runTrigger = useRef<HTMLButtonElement>(null)
  const logsTrigger = useRef<HTMLButtonElement>(null)
  const returnToMenu = useRef(false)
  const closeConfirm = () => setConfirmation(null)

  const enabled = taskIsActive(task)
  const oneTime = isOneTimeTask(task)
  const pending = isRunning ? '' : describePendingRun([task], Date.now(), t)
  const scheduleTitle = task.schedule
    ? (task.schedule.kind === 'once' ? task.schedule.runAt : task.schedule.expression)
    : task.cron
  const openConfirm = (action: Confirmation['action']) => {
    setShowMenu(false)
    setConfirmation({ action, owner, task, enabled })
  }

  // A finished one-time task has no future run to resume; it is not "disabled".
  const finished = task.scheduleState === 'completed'
  const reviewBlock = task.reviewState?.blocked
  // A claimed one-shot has no next run, even before its terminal revision arrives.
  const canRun = enabled && !oneTimeRunClaimed(task) && !reviewBlock
  const showUnconfirmedRun = unconfirmedRun && unconfirmedRun.revision === task.revision &&
    unconfirmedRun.createdAt === task.createdAt && unconfirmedRun.scheduleAnchorAt === task.scheduleAnchorAt
  const prompts = {
    run: { message: oneTime ? 'tasks.confirmRunOnce' : 'tasks.confirmRun', label: 'tasks.runNow' },
    delete: { message: 'tasks.confirmDelete', label: 'common.delete' },
    toggle: {
      message: enabled ? 'tasks.confirmDisable' : 'tasks.confirmEnable',
      label: enabled ? 'common.disable' : 'common.enable',
    },
  } as const
  // Retire the old confirmation before a refreshed row can act on another task or revision.
  if (confirmation && (
    confirmation.owner.aborted ||
    confirmation.task.id !== task.id ||
    confirmation.task.createdAt !== task.createdAt ||
    confirmation.task.revision !== task.revision ||
    confirmation.enabled !== enabled ||
    !sameTaskTiming(confirmation.task, task) ||
    (confirmation.action === 'run' && (!canRun || isOneTimeTask(confirmation.task) !== oneTime)) ||
    (confirmation.action === 'toggle' && (finished || reviewBlock))
  )) {
    setConfirmation(null)
  }

  const handleRunNow = async ({ task: confirmed, owner }: Confirmation) => {
    const { id, revision, createdAt, scheduleAnchorAt } = confirmed
    // Manual admission also consumes a deferred occurrence without changing its revision.
    let refreshTask = oneTime || !!confirmed.review || !!pending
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
      else if (!refused) setRowState(id, { unconfirmedRun: { revision, createdAt, scheduleAnchorAt } })
      addToast({ type: 'error', message })
    } finally {
      if (!owner.aborted) {
        setRowState(id, { logsVersion: logsVersion + 1 })
        if (refreshTask) await fetchTasks()
      }
    }
  }

  const handleChange = async ({ action, task: { id, revision }, enabled, owner }: Confirmation) => {
    try {
      if (action === 'toggle') {
        await updateTask(id, revision === undefined ? { enabled: !enabled } : { enabled: !enabled, revision })
      } else if (action === 'delete') {
        const trigger = menuTrigger.current
        if (revision === undefined) await deleteTask(id)
        else await deleteTask(id, revision)
        if (trigger && !owner.aborted && (document.activeElement === trigger ||
          (!trigger.isConnected && document.activeElement === document.body))) onDeleted?.(trigger)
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
    const { action, task: { id } } = confirmation
    if (action === 'run' && !canRun) return
    // Read synchronously so even two clicks in the same render batch share the lock.
    if (useTaskStore.getState().rowStates.get(id)?.[action]) return
    setConfirmation(null)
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
    ...(task.review ? [{ key: 'review', label: t('newTask.review') + ' · ', value: task.review.branch, mono: true }] : []),
    { key: 'created', label: t('tasks.createdAt'), value: new Date(task.createdAt).toLocaleDateString(), mono: true },
    ...(task.lastFiredAt
      ? [{ key: 'last', label: t('tasks.lastRunAt'), value: new Date(task.lastFiredAt).toLocaleDateString(), mono: true }]
      : []),
    ...(task.description ? [{ key: 'desc', value: task.description, mono: false }] : []),
  ]

  const menuItems = (
    <>
      <TaskMenuItem
        touch={touch}
        icon={Pencil}
        label={t('tasks.edit')}
        onSelect={() => {
          setShowMenu(false)
          // Modal restores focus to the element active when it opens.
          menuTrigger.current?.focus({ preventScroll: true })
          openTaskEditor(task.id)
        }}
      />
      {!finished && !reviewBlock && (
        <TaskMenuItem
          touch={touch}
          icon={enabled ? CirclePause : CirclePlay}
          label={t(enabled ? 'common.disable' : 'common.enable')}
          busy={isToggling}
          onSelect={() => openConfirm('toggle')}
        />
      )}
      {touch
        ? <div className="mx-1 my-1 h-px bg-[var(--color-border)]" />
        : <Menu.Separator className="mx-1 my-1 h-px bg-[var(--color-border)]" />}
      <TaskMenuItem
        touch={touch}
        icon={Trash2}
        label={t('common.delete')}
        busy={isDeleting}
        danger
        onSelect={() => openConfirm('delete')}
      />
    </>
  )

  return (
    <div className="@container">
      <div
        role="group"
        aria-label={task.name}
        className="group grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 px-3 py-3 transition-colors hover:bg-[var(--color-surface-hover)] @xl:flex @xl:gap-3 @xl:px-4"
      >
        {/* Left: status + info */}
        <StatusDot
          tone={reviewBlock ? 'warning' : enabled ? 'success' : 'neutral'}
          size="md"
          label={reviewBlock ? t('tasks.reviewBlocked') : finished ? t('scheduledChat.completed') : enabled ? t('tasks.active') : t('tasks.disabled')}
        />
        <div className="min-w-0 flex-1 @max-xl:contents">
          <div className="text-sm font-medium text-[var(--color-text-primary)] [overflow-wrap:anywhere] @xl:truncate">{task.name}</div>
          <div className="col-start-2 col-end-4 row-start-2 text-xs text-[var(--color-text-tertiary)] @max-xl:[overflow-wrap:anywhere] @xl:mt-0.5 @xl:truncate">
            {meta.map((part, index) => (
              <Fragment key={part.key}>
                {index > 0 && ' · '}
                {part.label}
                {part.mono ? (
                  <span className="font-mono text-[11px] tabular-nums" title={part.key === 'review' ? part.value : undefined}>
                    {part.value}
                  </span>
                ) : part.value}
              </Fragment>
            ))}
          </div>
          {pending && (
            <div className="col-start-2 col-end-4 row-start-4 text-xs text-[var(--color-text-secondary)] [overflow-wrap:anywhere] @xl:mt-0.5">
              {pending}
            </div>
          )}
        </div>

        {/* Keep the original execution time or rule available on hover. */}
        <Badge
          title={scheduleTitle}
          icon={<Clock size={11} strokeWidth={2} aria-hidden="true" className="shrink-0" />}
          className="col-start-2 col-end-4 row-start-3 max-w-full justify-self-start @max-xl:whitespace-normal @max-xl:[overflow-wrap:anywhere]"
        >
          {describeTaskSchedule(task, t)}
        </Badge>

        <div className="flex shrink-0 items-center gap-0.5 [[data-touch-h5]_&>button]:min-h-11 [[data-touch-h5]_&>button]:min-w-11">
          <IconButton
            ref={runTrigger}
            icon={isRunning
              ? <Spinner className="text-[var(--color-info)]" />
              : <Play size={16} strokeWidth={1.75} aria-hidden="true" />}
            label={t('tasks.runNow')}
            className="@max-xl:min-h-11 @max-xl:min-w-11"
            showTooltip={canRun}
            size={touch ? '2xl' : 'sm'}
            tone="secondary"
            aria-busy={isRunning || undefined}
            aria-haspopup="dialog"
            aria-expanded={runOpen}
            aria-controls={runOpen ? popoverId : undefined}
            disabled={isRunning || !canRun}
            onClick={() => runOpen ? closeConfirm() : openConfirm('run')}
          />

          <IconButton
            ref={logsTrigger}
            icon={<ScrollText size={16} strokeWidth={1.75} aria-hidden="true" />}
            label={t('tasks.viewLogs')}
            className="@max-xl:min-h-11 @max-xl:min-w-11"
            size={touch ? '2xl' : 'sm'}
            tone="secondary"
            pressed={showLogs}
            aria-expanded={showLogs}
            aria-controls={showLogs ? logsId : undefined}
            onClick={onToggleLogs}
          />
          {touch ? (
            <>
              <IconButton
                ref={menuTrigger}
                data-task-actions=""
                icon={<Ellipsis size={16} strokeWidth={1.75} aria-hidden="true" />}
                label={t('tasks.moreActions')}
                className="@max-xl:min-h-11 @max-xl:min-w-11"
                size="2xl"
                tone="secondary"
                aria-haspopup="dialog"
                aria-expanded={moreOpen}
                aria-controls={moreOpen ? popoverId : undefined}
                onClick={() => {
                  setShowMenu(!moreOpen)
                  closeConfirm()
                }}
              />
              {showMenu && (
                <TaskActionPopover
                  id={popoverId}
                  label={t('tasks.moreActions')}
                  anchor={menuTrigger}
                  onCancel={() => setShowMenu(false)}
                >
                  {menuItems}
                </TaskActionPopover>
              )}
            </>
          ) : (
            <Menu.Root
              modal={false}
              onOpenChange={(open, { reason }) => {
                returnToMenu.current = !open && (reason === 'escape-key' || reason === 'trigger-press')
                if (open) closeConfirm()
              }}
            >
              <Menu.Trigger render={
                <IconButton
                  ref={menuTrigger}
                  data-task-actions=""
                  icon={<Ellipsis size={16} strokeWidth={1.75} aria-hidden="true" />}
                  label={t('tasks.moreActions')}
                  className="@max-xl:min-h-11 @max-xl:min-w-11"
                  size="sm"
                  tone="secondary"
                />
              } />
              <Menu.Portal>
                <Menu.Positioner
                  positionMethod="fixed"
                  align="end"
                  sideOffset={6}
                  collisionPadding={8}
                  className="z-[var(--z-dropdown)]"
                >
                  <Menu.Popup
                    aria-label={t('tasks.moreActions')}
                    finalFocus={() => returnToMenu.current}
                    className="glass-panel max-h-[var(--available-height)] w-44 max-w-[var(--available-width)] overflow-y-auto overscroll-contain rounded-[var(--radius-lg)] p-1"
                  >
                    {menuItems}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          )}
          {confirmation && (
            <ConfirmPopover
              key={confirmation.action}
              touch={touch}
              id={popoverId}
              anchor={runOpen ? runTrigger : menuTrigger}
              fallbackFocus={logsTrigger}
              taskName={task.name || task.id}
              message={t(prompts[confirmation.action].message)}
              confirmLabel={t(prompts[confirmation.action].label)}
              confirmVariant={confirmation.action === 'delete' ? 'danger' : 'primary'}
              onConfirm={handleConfirm}
              onCancel={closeConfirm}
              cancelLabel={t('common.cancel')}
            />
          )}
        </div>
      </div>

      {reviewBlock && (
        <p role="status" className="mx-3 mb-3 rounded-[var(--radius-sm)] bg-[var(--color-warning-container)] px-2 py-1 text-[13px] leading-5 text-[var(--color-on-warning-container)] @xl:mx-4">
          {t(reviewBlock.reason === 'diverged' ? 'tasks.reviewDiverged' : 'tasks.reviewUncertain')}
        </p>
      )}
      {showUnconfirmedRun && (
        <p role="status" className="px-4 pb-3 text-xs text-[var(--color-warning)]">
          {t('tasks.runUnconfirmed')}
        </p>
      )}

      {/* Runs panel — full-bleed inside the list card, so it reads as a drawer
          under the row rather than a second card floating inside it. */}
      {showLogs && (
        <TaskRunsPanel
          id={logsId}
          taskId={task.id}
          review={task.review !== undefined}
          onClose={() => {
            onToggleLogs()
            logsTrigger.current?.focus()
          }}
          refreshKey={logsVersion - initialLogsVersion}
        />
      )}
    </div>
  )
}
