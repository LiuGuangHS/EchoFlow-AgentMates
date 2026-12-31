import { TextArea } from '@/components/ui/TextArea'
import { ApiError } from '@/api/client'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { newTaskRequestId, tasksApi } from '@/api/tasks'
import { phoneProjectWorkDir } from '@/components/chat/PhoneProjectPicker'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { hasPhoneProviderKey } from '@/lib/providerModels'
import {
  isReviewBranch, isReviewCommit, parseTaskCron, phoneTaskBinding, validScheduleInstant, validScheduleTimeZone,
  type TaskExecution, type TaskNotificationConfig,
} from '../../../../src/shared/taskSchedule'
import {
  dateTimeInZone, describeTaskSchedule, formatTaskDate, isLegacyOneTimeTask, sameTaskTiming, taskIsActive,
  zonedDateTimeToIso,
} from '@/lib/scheduledTask'
import { reconcileRuntimeSelection, resolveDefaultRuntimeSelection } from '@/lib/runtimeSelection'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useState, useEffect, useId, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { Clock, Info, TriangleAlert } from 'lucide-react'
import { useTaskStore } from '../../stores/taskStore'
import { useSessionStore } from '../../stores/sessionStore'
import { Modal } from '@/components/ui/Modal'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { Badge } from '@/components/ui/Badge'
import { Card } from '@/components/ui/Card'
import { Checkbox } from '@/components/ui/Checkbox'
import { Input } from '@/components/ui/Input'
import { SelectField } from '@/components/ui/SelectField'
import { Button } from '@/components/ui/Button'
import { PromptEditor } from './PromptEditor'
import { DayOfWeekPicker } from './DayOfWeekPicker'
import { ScheduleConversion } from './ScheduleConversion'
import { TimeZoneField } from './TimeZoneField'
import { useTaskTouchLayout } from './useTaskTouchLayout'
import { useTranslation } from '../../i18n'
import { cx } from '@/lib/cx'
import { buildCron, describeCron, isValidCron, type FrequencyKey } from '@/lib/cronDescribe'
import { getSessionBrowsablePath, getSessionSeedWorkDir } from '../../lib/sessionWorkspace'
import type { CronTask, TaskNotificationPolicy, TaskSchedule } from '@/types/task'

type NotificationChannel = TaskNotificationConfig['channels'][number]
type SubmitAction = 'save' | 'toggle'

type Props = {
  open: boolean
  onClose: () => void
  editTask?: CronTask
}

const MINUTE_INTERVALS = [5, 10, 15, 20, 30]
const HOUR_INTERVALS = [1, 2, 3, 4, 6, 8, 12]
const MINUTE_OFFSETS = [0, 15, 30, 45]
const DEFAULT_TIME = '09:00'
const DEFAULT_CRON = '0 9 * * *'
const REVIEW_FIELD_CLASS = cx(
  '[&>[role=alert]]:rounded-[var(--radius-sm)] [&>[role=alert]]:px-2 [&>[role=alert]]:py-1',
  '[&>[role=alert]]:bg-[var(--color-error-container)] [&>[role=alert]]:text-[var(--color-on-error-container)]',
)

function includeSavedValue(options: number[], value?: number) {
  return value === undefined || options.includes(value) ? options : [...options, value].sort((a, b) => a - b)
}

type TaskEditorDialogProps = Pick<Props, 'open' | 'onClose'> & {
  title: string
  touch: boolean
  width?: number
  footer?: ReactNode
  children: ReactNode
}

export function TaskEditorDialog({ touch, title, open, onClose, width, children, footer }: TaskEditorDialogProps) {
  const t = useTranslation()
  const panelRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const footerRef = useRef<HTMLElement>(null)

  // The sheet is portaled outside the app shell. Follow the visible keyboard
  // edge and pan only the sheet body, keeping the draft and its focus mounted.
  useLayoutEffect(() => {
    const panel = panelRef.current
    const body = contentRef.current?.parentElement
    if (!open || !touch || !panel || !body) return
    const viewport = window.visualViewport
    const fit = () => {
      if ((viewport?.scale ?? 1) !== 1) return
      const height = viewport?.height || window.innerHeight
      panel.style.bottom = `calc(100% - ${height + (viewport?.offsetTop ?? 0)}px)`
      panel.style.maxHeight = `calc(${height}px - 8px - env(safe-area-inset-top, 0px))`
      const actions = footerRef.current
      // Leave room for the title and a multi-line input even if actions wrap.
      const actionHeight = actions?.offsetHeight ?? 0
      const pin = height - actionHeight >= 240
      if (actions) actions.style.position = pin ? 'sticky' : 'static'
      const field = document.activeElement
      if (!field || !body.contains(field) || actions?.contains(field)) return
      const bounds = body.getBoundingClientRect()
      const bottom = bounds.bottom - (pin ? actionHeight : 0) - 8
      const rect = field.getBoundingClientRect()
      if (rect.top < bounds.top + 8) body.scrollTop += rect.top - bounds.top - 8
      else if (rect.bottom > bottom) body.scrollTop += Math.min(rect.bottom - bottom, rect.top - bounds.top - 8)
    }
    fit()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(fit)
    if (footerRef.current) observer?.observe(footerRef.current)
    body.addEventListener('focusin', fit)
    viewport?.addEventListener('resize', fit)
    viewport?.addEventListener('scroll', fit)
    window.addEventListener('resize', fit)
    return () => {
      observer?.disconnect()
      body.removeEventListener('focusin', fit)
      viewport?.removeEventListener('resize', fit)
      viewport?.removeEventListener('scroll', fit)
      window.removeEventListener('resize', fit)
    }
  }, [open, touch])

  if (!touch) {
    return <Modal open={open} onClose={onClose} title={title} width={width} footer={footer}>{children}</Modal>
  }
  return (
    <MobileBottomSheet
      open={open}
      onClose={onClose}
      title={<h2 className="text-[15px] font-semibold">{title}</h2>}
      ariaLabel={title}
      closeLabel={t('common.close')}
      panelRef={panelRef}
      panelClassName="mx-auto max-w-[760px] [&>div:first-child]:py-1 [&>div:first-child_button]:min-h-11 [&>div:first-child_button]:min-w-11"
      contentClassName="overscroll-contain px-4"
      tall
    >
      <div ref={contentRef} className="min-w-0 py-3 [overflow-wrap:anywhere]">{children}</div>
      {footer && (
        <footer ref={footerRef} className="bottom-0 bg-[var(--color-surface-container-lowest)] pb-[calc(env(safe-area-inset-bottom,0px)+8px)]">
          {footer}
        </footer>
      )}
    </MobileBottomSheet>
  )
}

export function NewTaskModal({ open, onClose, editTask }: Props) {
  const [reload, setReload] = useState(0)
  useLayoutEffect(() => {
    if (open && !editTask) return subscribeConnection(() => setReload(value => value + 1))
  }, [open, editTask])
  if (!open) return null
  return <TaskForm
    key={`${editTask?.id}:${reload}`}
    editTask={editTask}
    onClose={onClose}
    onReload={() => setReload(value => value + 1)}
  />
}

function TaskForm({ editTask: latestTask, onClose, onReload }: Omit<Props, 'open'> & { onReload: () => void }) {
  const t = useTranslation()
  const touch = useTaskTouchLayout()
  const fieldSize = touch ? 'xl' : 'md'
  const actionClass = touch ? 'min-h-11 min-w-11' : undefined
  const { createTask, updateTask, fetchTasks } = useTaskStore()
  // Save, pause and resume all belong to the version the user actually opened.
  const [editTask] = useState(latestTask)
  const [owner] = useState(connectionSignal)
  const creation = useRef<{ signature: string; id: string } | null>(null)
  const [rejected, setRejected] = useState(false)
  const revision = editTask?.revision ?? 1
  const completed = editTask?.scheduleState === 'completed'
  const latestCompleted = latestTask?.scheduleState === 'completed'
  const active = editTask && taskIsActive(editTask)
  const changed = editTask && latestTask && (
    (latestTask.revision ?? 1) !== revision || latestTask.createdAt !== editTask.createdAt ||
    !sameTaskTiming(editTask, latestTask) ||
    taskIsActive(latestTask) !== active || latestCompleted !== completed ||
    latestTask.execution?.kind !== editTask.execution?.kind ||
    (latestTask.execution?.kind === 'session' && editTask.execution?.kind === 'session' &&
      latestTask.execution.targetSessionId !== editTask.execution.targetSessionId) ||
    latestTask.sourceSessionId !== editTask.sourceSessionId || latestTask.folderPath !== editTask.folderPath ||
    latestTask.reviewState?.blocked?.runId !== editTask.reviewState?.blocked?.runId ||
    latestTask.model !== editTask.model || latestTask.providerId !== editTask.providerId ||
    latestTask.permissionMode !== editTask.permissionMode
  )
  const conflict = rejected || changed
  // A save can outlive this dialog and the next editor can have the same task ID.
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const sessions = useSessionStore((s) => s.sessions)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const activeSession = sessions.find((s) => s.id === activeSessionId)
  const projectRoot = getPhoneWorkspace()?.projectRoot
  const phoneEdit = !!projectRoot && !!editTask
  const defaultWorkDir = projectRoot
    ? phoneProjectWorkDir(projectRoot, getSessionBrowsablePath(activeSession) ?? '')
    : getSessionSeedWorkDir(activeSession) || ''
  const phoneProjects = useMemo(() => {
    if (!projectRoot) return
    // Scheduling cannot create a directory. Offer only the root and existing chat projects.
    const paths = new Set([projectRoot])
    for (const session of sessions) {
      const path = getSessionBrowsablePath(session)
      if (path && phoneProjectWorkDir(projectRoot, path) === path) paths.add(path)
    }
    return Array.from(paths, path => ({
      value: path,
      label: path === projectRoot ? t('mobile.workspace.defaultProject') : path.slice(projectRoot.length + 1),
    }))
  }, [projectRoot, sessions, t])

  const isEdit = !!editTask
  const hostTask = !!editTask && !editTask.schedule
  const singleCron = !!editTask && (editTask.cronRunsOnce === true || isLegacyOneTimeTask(editTask))
  const savedOnce = editTask?.schedule?.kind === 'once' ? editTask.schedule : undefined
  const savedRule = editTask?.schedule?.kind === 'cron' ? editTask.schedule.expression : editTask?.cron
  // A damaged cron needs an explicit replacement. Only new or dated plans start with a default.
  const originalCron = typeof savedRule === 'string' && !savedOnce ? savedRule : ''
  const [parsed] = useState(() => parseTaskCron(!editTask || savedOnce ? DEFAULT_CRON : originalCron, hostTask))

  const FREQUENCY_OPTIONS: Array<{ value: FrequencyKey | 'once'; label: string }> = [
    { value: 'once', label: t('scheduledChat.once') },
    { value: 'everyNMinutes', label: t('newTask.everyNMinutes') },
    { value: 'everyNHours',   label: t('newTask.everyNHours') },
    { value: 'daily',         label: t('newTask.daily') },
    { value: 'weekdays',      label: t('newTask.weekdays') },
    { value: 'specificDays',  label: t('newTask.specificDays') },
    { value: 'monthly',       label: t('newTask.monthly') },
    { value: 'customCron',    label: t('newTask.customCron') },
  ]

  const initialName = editTask?.name ?? ''
  const [name, setName] = useState(initialName)
  const [description, setDescription] = useState(editTask?.description || '')
  const [prompt, setPrompt] = useState(editTask?.prompt || '')
  const originalFrequency = savedOnce ? 'once' : parsed.frequency
  const [once, setOnce] = useState(!!savedOnce)
  const [cronDraft, setCronDraft] = useState(() => parsed.frequency === 'customCron' ? parsed : { ...parsed, customCron: DEFAULT_CRON })
  // Switching back to device time restores edits made before trying a zoned rule.
  const [hostDraft, setHostDraft] = useState<typeof cronDraft>()
  const legacyClock = hostTask && !hostDraft && !once
  const frequency = once ? 'once' : cronDraft.frequency
  const { time, minuteInterval, hourInterval, minuteOffset, selectedDays, monthDay, customCron } = cronDraft
  const clockHintId = useId()
  const [initialRuntime] = useState(() => ({
    model: editTask?.model || '',
    providerId: editTask?.providerId,
    // A source-inherited task must never pick up the unrelated active chat.
    // Display the source directory when available, but keep inheritance until edited.
    folderPath: editTask?.folderPath || (editTask?.sourceSessionId
      ? sessions.find(session => session.id === editTask.sourceSessionId)?.workDir || ''
      : defaultWorkDir),
  }))
  const [model, setModel] = useState(initialRuntime.model)
  const [providerId, setProviderId] = useState<string | null | undefined>(initialRuntime.providerId)
  const [folderPath, setFolderPath] = useState(initialRuntime.folderPath)
  const [useWorktree, setUseWorktree] = useState(editTask?.useWorktree || false)
  const [notifyEnabled, setNotifyEnabled] = useState(editTask?.notification?.enabled || false)
  const [notifyChannels, setNotifyChannels] = useState<NotificationChannel[]>(editTask?.notification?.channels || [])
  const [pendingAction, setPendingAction] = useState<SubmitAction | null>(null)
  const isSubmitting = pendingAction !== null
  const toggleHintId = useId()
  const workspaceErrorId = useId()
  const modelErrorId = useId()
  const conflictErrorId = useId()
  const submitErrorId = useId()
  const [submitError, setSubmitError] = useState<{ action: SubmitAction; message: string } | null>(null)
  const errorRef = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (touch && submitError) errorRef.current?.focus()
  }, [touch, submitError])
  const [timeZone, setTimeZone] = useState(() => {
    if (!editTask?.schedule) return Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof editTask.schedule.timeZone === 'string' ? editTask.schedule.timeZone : ''
  })
  const zoneValid = validScheduleTimeZone(timeZone)
  const savedInstant = validScheduleInstant(savedOnce?.runAt) ? savedOnce.runAt : undefined
  const savedWallTime = useMemo(() => savedInstant && zoneValid
    ? dateTimeInZone(savedInstant, timeZone) : '', [savedInstant, zoneValid, timeZone])
  // An invalid zone has no wall time. Keep projecting the saved instant during
  // repair until the user supplies a date or explicitly clears the field.
  const [draftTime, setRunAt] = useState<string | undefined>(savedWallTime || undefined)
  const runAt = draftTime ?? savedWallTime
  const [executionMode, setExecutionMode] = useState<'legacy' | 'session' | 'new-session'>(editTask ? editTask.execution?.kind ?? 'legacy' : 'new-session')
  const [targetSessionId, setTargetSessionId] = useState(editTask?.execution?.kind === 'session' ? editTask.execution.targetSessionId : activeSessionId ?? '')
  const [reviewEnabled, setReviewEnabled] = useState(!!editTask?.review)
  const [branch, setBranch] = useState(editTask?.review?.branch ?? 'main')
  const [startAfter, setStartAfter] = useState(editTask?.review?.startAfter ?? '')
  const [resetReview, setResetReview] = useState(false)
  const reviewHintId = useId()
  const reviewBlockedId = useId()
  const blocked = editTask?.reviewState?.blocked
  const canReview = !projectRoot && executionMode !== 'legacy'
  const review = canReview && reviewEnabled ? {
    branch: branch.trim(),
    ...(startAfter.trim() && { startAfter: startAfter.trim().toLowerCase() }),
  } : null
  const reviewChanged = !!review !== !!editTask?.review || review?.branch !== editTask?.review?.branch ||
    review?.startAfter !== editTask?.review?.startAfter
  const invalidBranch = review && !isReviewBranch(review.branch)
  const invalidStart = review?.startAfter && !isReviewCommit(review.startAfter)
  const [notificationPolicy, setNotificationPolicy] = useState<TaskNotificationPolicy>(editTask?.notificationPolicy ?? 'all')
  const [channelStatus, setChannelStatus] = useState<Record<NotificationChannel, boolean> | 'loading' | 'failed'>('loading')
  const channels = typeof channelStatus === 'object' ? channelStatus : undefined
  const channelStatusId = useId()
  const channelErrorId = useId()
  useEffect(() => {
    if (projectRoot || !notifyEnabled || channelStatus !== 'loading') return
    const controller = new AbortController()
    tasksApi.notificationCapabilities(controller.signal).then(result => {
      if (!controller.signal.aborted) setChannelStatus(result.channels)
    }).catch(() => {
      if (!controller.signal.aborted) setChannelStatus('failed')
    })
    return () => controller.abort()
  }, [projectRoot, notifyEnabled, channelStatus])

  const runAtIso = once && zoneValid && runAt
    ? savedInstant && runAt === savedWallTime
      ? savedInstant
      : zonedDateTimeToIso(runAt, timeZone)
    : null
  const onceValid = !!runAtIso && (runAtIso === savedInstant || Date.parse(runAtIso) > Date.now())
  const invalidDate = zoneValid && !onceValid && (!!savedOnce || draftTime !== undefined)

  const showTime = ['daily', 'weekdays', 'specificDays', 'monthly'].includes(frequency)
  const missingTime = showTime && !time
  const missingDays = frequency === 'specificDays' && !selectedDays.length
  const invalidCron = frequency === 'customCron' && !isValidCron(customCron)

  const draftCron = buildCron(once ? 'daily' : cronDraft.frequency, time || DEFAULT_TIME, cronDraft)
  // Formatting a saved cron (leading zeros, day order) must not re-arm a one-shot.
  const cronValue = originalCron && draftCron === buildCron(parsed.frequency, parsed.time, parsed)
    ? originalCron : draftCron
  const schedule = useMemo<TaskSchedule | undefined>(() => {
    if (legacyClock) return
    if (once) return runAtIso ? { kind: 'once', runAt: runAtIso, timeZone } : undefined
    return { kind: 'cron', expression: cronValue, timeZone }
  }, [legacyClock, once, runAtIso, timeZone, cronValue])
  const scheduleChanged = !!schedule && (!editTask || !sameTaskTiming(editTask, { ...editTask, schedule }))
  const startsRepeating = scheduleChanged && !once && (singleCron || !!savedOnce)
  const [pendingConversion, setPendingConversion] = useState<TaskSchedule>()

  // Snapshot the model shown by the picker even when the user never opens it.
  const needsStandaloneRuntime = executionMode === 'new-session' && (
    !editTask || (editTask.execution?.kind === 'session' && !editTask.sourceSessionId)
  )
  // Only a newly selected standalone runtime gets the editor's creation default.
  // An omitted permission on a saved task follows settings at execution time.
  const createWithBypass = needsStandaloneRuntime && editTask?.permissionMode === undefined
  const permissionMode = executionMode === 'legacy' || createWithBypass ? 'bypassPermissions' : editTask?.permissionMode
  const { providers, activeId, hasLoadedProviders } = useProviderStore()
  const { activeProviderName, currentModel, effortLevel } = useSettingsStore()
  const defaultRuntime = needsStandaloneRuntime && !model
    ? reconcileRuntimeSelection(resolveDefaultRuntimeSelection(activeId, activeProviderName, providers, currentModel?.id), {
      providers, activeId, hasLoadedProviders, currentModelId: currentModel?.id, defaultEffortLevel: effortLevel,
    })
    : undefined
  const execution: TaskExecution = executionMode === 'session'
    ? { kind: 'session', targetSessionId }
    : { kind: 'new-session' }
  const runtime = model ? { providerId: providerId ?? null, modelId: model } : defaultRuntime
  const configured = providers.some(provider => provider.id === runtime?.providerId && hasPhoneProviderKey(provider))
  const phoneBinding = projectRoot && !editTask
    ? phoneTaskBinding(execution, folderPath, configured ? runtime : undefined)
    : undefined
  const needsWorkspace = executionMode === 'new-session' && !editTask?.sourceSessionId && !folderPath.trim()
  const needsPhoneModel = phoneBinding === null && hasLoadedProviders
  const bindingErrorIds = [
    needsWorkspace && workspaceErrorId,
    needsPhoneModel && modelErrorId,
  ].filter(Boolean).join(' ') || undefined
  const canSubmit =
    name.trim() &&
    prompt.trim() &&
    !invalidBranch && !invalidStart &&
    (!blocked || resetReview || !!projectRoot) &&
    !missingTime &&
    (legacyClock || zoneValid) &&
    !needsWorkspace &&
    phoneBinding !== null &&
    (frequency !== 'once' || onceValid) &&
    (executionMode !== 'session' || !!targetSessionId) &&
    !invalidCron &&
    !missingDays &&
    (!!projectRoot || !notifyEnabled || notifyChannels.length > 0)

  const executionChanged = executionMode !== (editTask?.execution?.kind ?? 'legacy') ||
    (editTask?.execution?.kind === 'session' && targetSessionId !== editTask.execution.targetSessionId)
  const previousChannels = editTask?.notification?.channels ?? []
  const notificationChanged = !editTask || notifyEnabled !== !!editTask.notification?.enabled ||
    (notifyEnabled && (notificationPolicy !== (editTask.notificationPolicy ?? 'all') ||
      notifyChannels.length !== previousChannels.length ||
      notifyChannels.some(channel => !previousChannels.includes(channel))))
  const modelChanged = model !== initialRuntime.model || providerId !== initialRuntime.providerId
  const folderChanged = folderPath !== initialRuntime.folderPath
  const showToggle = !!editTask && !completed && !latestCompleted && !blocked
  const dirty = !!editTask && (
    name !== initialName || description !== (editTask.description ?? '') || prompt !== editTask.prompt ||
    frequency !== originalFrequency || missingTime || missingDays || executionChanged ||
    (legacyClock ? cronValue !== originalCron : scheduleChanged || !schedule) ||
    modelChanged || folderChanged || useWorktree !== !!editTask.useWorktree || notificationChanged ||
    reviewChanged || resetReview
  )
  const showToggleHint = showToggle && dirty && !conflict

  // A temporary projection change also invalidates the decision if the original
  // timing returns at the same revision.
  if (pendingConversion && (pendingConversion !== schedule || conflict || !canSubmit || owner.aborted)) {
    setPendingConversion(undefined)
  }

  const submit = async (action: SubmitAction, write: () => Promise<void>) => {
    if (conflict || owner.aborted || isSubmitting || (action === 'toggle' && dirty)) return
    setPendingAction(action)
    setSubmitError(null)
    try {
      await write()
      if (mounted.current) onClose()
    } catch (error) {
      if (!mounted.current) return
      if (editTask && error instanceof ApiError && error.status === 409) {
        setRejected(true)
        await fetchTasks()
      } else {
        const message = error instanceof Error ? error.message : String(error)
        setSubmitError(message ? { action, message } : null)
      }
    } finally {
      if (mounted.current) setPendingAction(null)
    }
  }

  const handleSubmit = (confirmed?: TaskSchedule) => {
    if (!canSubmit || owner.aborted || conflict || isSubmitting || confirmed !== pendingConversion) return
    if (!confirmed && scheduleChanged && (hostTask || startsRepeating)) {
      setPendingConversion(schedule)
      return
    }
    setPendingConversion(undefined)
    if (confirmed?.kind === 'once' && Date.parse(confirmed.runAt) <= Date.now()) return
    return submit('save', async () => {
      // Phone edits keep the original execution binding, even if its model is no longer listed.
      const binding = projectRoot ? phoneBinding : {
        // Keep metadata-only edits away from stored binding extensions. Replans
        // and target changes send only the fields accepted by the strict API.
        ...(executionMode !== 'legacy' && (executionChanged || scheduleChanged) ? { execution } : {}),
        ...(reviewChanged ? { review } : {}),
        ...(blocked && resetReview ? { reviewResetRunId: blocked.runId } : {}),
        ...(executionMode !== 'session' ? {
          ...(!editTask || needsStandaloneRuntime || modelChanged
            ? { model: model || defaultRuntime?.modelId || undefined, providerId: providerId === undefined ? defaultRuntime?.providerId : providerId }
            : {}),
          ...(createWithBypass ? { permissionMode } : {}),
          ...(!editTask || needsStandaloneRuntime || folderChanged
            ? { folderPath: folderPath.trim() || undefined }
            : {}),
          useWorktree: useWorktree || undefined,
        } : {}),
        ...(notificationChanged ? {
          notificationPolicy: notifyEnabled ? notificationPolicy : 'none' as const,
          notification: { enabled: notifyEnabled, channels: notifyEnabled ? notifyChannels : [] },
        } : {}),
      }
      const payload = {
        name: name.trim(),
        description: description.trim(),
        ...(!editTask || (frequency !== 'once' && cronValue !== originalCron) ? { cron: cronValue } : {}),
        prompt: prompt.trim(),
        ...binding,
        ...(!scheduleChanged ? {} : {
          schedule,
          recurring: frequency !== 'once',
        }),
      }
      if (editTask) {
        await updateTask(editTask.id, { ...payload, revision })
      } else {
        const input = { ...payload, cron: cronValue, enabled: true, recurring: frequency !== 'once' }
        // Retain the key across an unknown outcome only for the same submitted body.
        const signature = JSON.stringify(input)
        if (creation.current?.signature !== signature) {
          creation.current = { signature, id: newTaskRequestId() }
        }
        const request = { ...input, requestId: creation.current.id }
        await createTask(request)
        creation.current = null
      }
    })
  }

  function schedulePreview() {
    if (once) {
      return `${t('scheduledChat.once')} · ${runAtIso ? formatTaskDate(runAtIso, timeZone) : t('scheduledChat.runAt')}`
    }
    if (invalidCron) return t('newTask.invalidCron')
    if (singleCron && !scheduleChanged) {
      if (legacyClock && frequency === 'customCron') {
        return <>{t('scheduledChat.once')} · <span>{t('cron.customSchedule', { cron: cronValue })}</span></>
      }
      return describeTaskSchedule({ ...editTask, cron: cronValue }, t)
    }
    return describeCron(cronValue, t, legacyClock)
  }

  const promptFields = (
    <>
      {executionMode === 'session' || phoneEdit ?
        <TextArea
          label={t('scheduledChat.prompt')}
          placeholder={t('newTask.promptPlaceholder')}
          value={prompt}
          onChange={event => setPrompt(event.target.value)}
          aria-required="true"
        />
      : <div
        role="group"
        aria-label={t(executionMode === 'legacy' ? 'scheduledChat.legacy' : 'scheduledChat.newChat')}
        aria-describedby={bindingErrorIds}
        className="min-w-0"
      >
        <PromptEditor
          touch={touch}
          label={t('scheduledChat.prompt')}
          value={prompt}
          onChange={setPrompt}
          placeholder={t('newTask.promptPlaceholder')}
          modelId={model}
          modelDescribedBy={needsPhoneModel ? modelErrorId : undefined}
          onModelChange={setModel}
          providerId={providerId}
          onProviderIdChange={setProviderId}
          folderPath={folderPath}
          folderDescribedBy={needsWorkspace ? workspaceErrorId : undefined}
          onFolderPathChange={setFolderPath}
          phoneProjects={phoneProjects}
          permissionMode={permissionMode}
          inheritsPermissions={executionMode === 'new-session' && !!editTask?.sourceSessionId}
          useWorktree={useWorktree}
          onUseWorktreeChange={setUseWorktree}
        />
      </div>}

      {needsWorkspace ? <p id={workspaceErrorId} role="alert" className="text-[13px] text-[var(--color-error)]">{t('scheduledChat.workspaceRequired')}</p> : null}
      {needsPhoneModel && <p id={modelErrorId} role="alert" className="text-xs text-[var(--color-error)]">{t('mobile.workspace.taskModel')}</p>}
    </>
  )
  const zoneField = (
    <div className="flex min-w-0 flex-col gap-1.5">
      {legacyClock ? (
        <p id={clockHintId} className="text-[13px] text-[var(--color-text-secondary)]">
          {t(singleCron ? 'scheduledChat.hostOnce' : 'scheduledChat.hostTime')}
        </p>
      ) : (
        <TimeZoneField
          value={timeZone}
          onChange={setTimeZone}
          valid={zoneValid}
          disabled={isSubmitting}
          touch={touch}
          describedBy={startsRepeating ? clockHintId : undefined}
        />
      )}
      {hostTask && (
        <Button
          variant="secondary"
          size="base"
          className={cx('self-start', actionClass)}
          onClick={() => {
            if (legacyClock) {
              setHostDraft(cronDraft)
            } else {
              if (hostDraft) setCronDraft(hostDraft)
              setHostDraft(undefined)
              setOnce(false)
            }
          }}
        >
          {t(legacyClock ? 'scheduledChat.setZone' : 'scheduledChat.useDevice')}
        </Button>
      )}
    </div>
  )
  const formColumns = touch
    ? 'flex flex-col gap-4'
    : 'grid min-w-0 grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)_minmax(0,1.2fr)]'
  const scheduleColumns = {
    monthly: 'grid min-w-0 grid-cols-1 gap-3 md:grid-cols-[minmax(0,0.75fr)_minmax(0,0.8fr)_minmax(0,1.3fr)_minmax(0,1.15fr)]',
    everyNHours: 'grid min-w-0 grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_minmax(0,1fr)]',
  }
  const scheduleLayout = !touch && (frequency === 'monthly' || frequency === 'everyNHours')
    ? scheduleColumns[frequency]
    : formColumns

  return (
    <TaskEditorDialog
      touch={touch}
      open
      onClose={onClose}
      width={760}
      title={isEdit ? t('tasks.editTitle') : t('newTask.title')}
      footer={
        <div className="flex w-full flex-wrap items-center gap-2 border-t border-[var(--color-border)] pt-2 sm:pt-3">
          {conflict ? <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <span id={conflictErrorId} role="alert" className="text-[13px] text-[var(--color-text-primary)]">{t('scheduledChat.changed')}</span>
            <Button
              variant="secondary"
              size="sm"
              className={actionClass}
              aria-describedby={conflictErrorId}
              disabled={isSubmitting}
              onClick={changed ? onReload : () => void fetchTasks()}
            >
              {changed ? t('scheduledChat.reload') : t('common.retry')}
            </Button>
          </div> : (
            <div className="min-w-0 flex-[1_1_12rem] space-y-1 text-[13px] text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">
              {!missingTime && !missingDays && (legacyClock || zoneValid) && <div className="flex items-center gap-1.5">
                <Clock size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
                <span>{schedulePreview()}</span>
              </div>}
              {showToggleHint && <p id={toggleHintId} role="status">{t('newTask.saveBeforeToggle')}</p>}
            </div>
          )}
          <div className="ml-auto flex max-w-full flex-wrap justify-end gap-2">
            {showToggle && <Button
              variant="secondary"
              size="base"
              className={actionClass}
              disabled={isSubmitting || conflict || dirty}
              aria-describedby={[showToggleHint && toggleHintId, submitError?.action === 'toggle' && submitErrorId].filter(Boolean).join(' ') || undefined}
              loading={pendingAction === 'toggle'}
              onClick={() => submit('toggle', () => updateTask(editTask.id, { enabled: !active, revision }))}
            >
              {active ? t('scheduledChat.pause') : t('scheduledChat.resume')}
            </Button>}
            <Button variant="secondary" size="base" className={actionClass} onClick={onClose}>{t('common.cancel')}</Button>
            <Button
              size="base"
              className={actionClass}
              aria-describedby={[bindingErrorIds, submitError?.action === 'save' && submitErrorId].filter(Boolean).join(' ') || undefined}
              onClick={() => handleSubmit()}
              disabled={!canSubmit || conflict || isSubmitting}
              loading={pendingAction === 'save'}
            >
              {isEdit ? t('tasks.saveChanges') : t('newTask.create')}
            </Button>
          </div>
        </div>
      }
    >
      <div className={cx(
        'flex items-center gap-2 text-[13px]',
        touch
          ? 'mb-5 rounded-[var(--radius-md)] bg-[var(--color-info-container)] px-3 py-2 text-[var(--color-on-info-container)]'
          : 'mb-3 text-[var(--color-text-secondary)]',
      )}>
        <Info size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
        <span>{t(projectRoot ? 'mobile.workspace.scheduleNotice' : 'newTask.localWarning')}</span>
      </div>

      <fieldset
        disabled={isSubmitting}
        className={cx('flex min-w-0 flex-col', touch ? 'gap-4' : 'gap-3')}
        onChangeCapture={() => { if (pendingConversion) setPendingConversion(undefined) }}
      >
        {submitError ? <p id={submitErrorId} ref={errorRef} role="alert" tabIndex={-1} className="text-[13px] text-[var(--color-error)]">{submitError.message}</p> : null}
        <div className={formColumns}>
          <Input
            size={fieldSize}
            label={t('newTask.name')}
            required
            value={name}
            onChange={event => setName(event.target.value)}
            placeholder={t('newTask.namePlaceholder')}
          />
          <Input
            size={fieldSize}
            label={t('newTask.description')}
            value={description}
            onChange={event => setDescription(event.target.value)}
            placeholder={t('newTask.descPlaceholder')}
          />
          <SelectField
            size={fieldSize}
            label={t('scheduledChat.execution')}
            aria-describedby={bindingErrorIds}
            value={executionMode}
            disabled={phoneEdit}
            onChange={setExecutionMode}
            options={[
              ...(isEdit && !editTask.execution ? [{ value: 'legacy' as const, label: t('scheduledChat.legacy') }] : []),
              { value: 'session' as const, label: t('scheduledChat.session') },
              { value: 'new-session' as const, label: t('scheduledChat.newChat') },
            ]}
          />
        </div>
        {executionMode === 'session' && (
          <div className={touch ? 'flex flex-col gap-4' : 'grid min-w-0 grid-cols-1 items-end gap-3 md:grid-cols-2'}>
            <SelectField
              size={fieldSize}
              label={t('scheduledChat.runIn')}
              value={targetSessionId}
              disabled={phoneEdit}
              onChange={setTargetSessionId}
              options={[
                { value: '', label: t('scheduledChat.selectSession') },
                ...(!sessions.some(session => session.id === targetSessionId) && targetSessionId ? [{ value: targetSessionId, label: targetSessionId }] : []),
                ...sessions.map(session => ({ value: session.id, label: session.title || t('tabs.untitled') })),
              ]}
            />
            <p className="text-[13px] text-[var(--color-text-secondary)]">{t('scheduledChat.inherited')}</p>
          </div>
        )}
        {phoneEdit && executionMode !== 'session' && (
          <div className="flex flex-wrap gap-2 break-all text-sm text-[var(--color-text-secondary)]">
            <span>{folderPath === projectRoot ? t('mobile.workspace.defaultProject') : folderPath.split('/').pop()}</span>
            <span>{model}</span>
          </div>
        )}
        {canReview && (
          <div className="min-w-0 space-y-2">
            <Checkbox
              label={t('newTask.review')}
              checked={reviewEnabled}
              containerClassName={touch ? 'min-h-11 py-2' : undefined}
              onChange={event => {
                const enabled = event.target.checked
                setReviewEnabled(enabled)
                if (enabled && !prompt.trim()) setPrompt(t('newTask.reviewPrompt'))
                if (!enabled && !editTask?.review && prompt === t('newTask.reviewPrompt')) setPrompt('')
              }}
            />
            {reviewEnabled && (
              <>
                <div className={touch ? 'flex flex-col gap-3' : 'grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2'}>
                  <Input
                    size={fieldSize}
                    label={t('newTask.reviewBranch')}
                    containerClassName={REVIEW_FIELD_CLASS}
                    value={branch}
                    onChange={event => setBranch(event.target.value)}
                    required
                    spellCheck={false}
                    error={invalidBranch ? t('newTask.reviewInvalidBranch') : undefined}
                  />
                  <Input
                    size={fieldSize}
                    label={t('newTask.reviewStart')}
                    containerClassName={REVIEW_FIELD_CLASS}
                    aria-describedby={reviewHintId}
                    value={startAfter}
                    onChange={event => setStartAfter(event.target.value)}
                    spellCheck={false}
                    error={invalidStart ? t('newTask.reviewInvalidSha') : undefined}
                  />
                </div>
                <p id={reviewHintId} className="text-[13px] text-[var(--color-text-secondary)]">{t('newTask.reviewHint')}</p>
                {editTask?.reviewState?.cursor && (
                  <p className="text-[13px] text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">
                    {t('newTask.reviewCursor', { sha: editTask.reviewState.cursor })}
                  </p>
                )}
                {editTask?.review && !blocked && (
                  <p className="text-[13px] text-[var(--color-text-secondary)]">{t('newTask.reviewChanged')}</p>
                )}
              </>
            )}
            {blocked && (
              <>
                <p id={reviewBlockedId} role="alert" className="rounded-[var(--radius-sm)] bg-[var(--color-warning-container)] px-2 py-1 text-[13px] leading-5 text-[var(--color-on-warning-container)]">
                  {t(blocked.reason === 'diverged' ? 'tasks.reviewDiverged' : 'tasks.reviewUncertain')}
                </p>
                <Checkbox
                  label={t('newTask.reviewReset')}
                  aria-describedby={reviewBlockedId}
                  checked={resetReview}
                  onChange={event => setResetReview(event.target.checked)}
                  containerClassName={touch ? 'min-h-11 py-2' : undefined}
                />
              </>
            )}
          </div>
        )}
        {touch && promptFields}

        <div className={scheduleLayout}>
          <div className={touch ? 'flex flex-wrap items-end gap-2.5' : 'contents'}>
            <SelectField<FrequencyKey | 'once'>
              size={fieldSize}
              containerClassName={touch ? 'grow basis-[220px]' : undefined}
              label={t('newTask.frequency')}
              aria-describedby={legacyClock || startsRepeating ? clockHintId : undefined}
              value={frequency}
              onChange={value => {
                setOnce(value === 'once')
                if (value !== 'once') setCronDraft({ ...cronDraft, frequency: value })
              }}
              options={FREQUENCY_OPTIONS}
            />
            {showTime && (
              <Input
                size={fieldSize}
                type="time"
                label={touch ? undefined : t('newTask.time')}
                aria-label={touch ? t('newTask.time') : undefined}
                error={missingTime ? t('newTask.timeRequired') : undefined}
                value={time}
                onChange={event => setCronDraft({ ...cronDraft, time: event.target.value })}
                containerClassName={touch ? 'w-full sm:w-40' : undefined}
                className="font-mono tabular-nums"
              />
            )}
          </div>

          {touch && zoneField}
          {frequency === 'once' && (
            <Input
              size={fieldSize}
              type="datetime-local"
              label={t('scheduledChat.runAt')}
              value={runAt}
              onChange={event => setRunAt(event.target.value)}
              error={invalidDate ? t('scheduledChat.invalidTime') : undefined}
            />
          )}
          {frequency === 'everyNMinutes' && (
            <SelectField
              size={fieldSize}
              label={t('newTask.everyNMinutes')}
              labelHidden
              containerClassName={touch ? undefined : 'md:pt-6'}
              value={String(minuteInterval)}
              onChange={value => setCronDraft({ ...cronDraft, minuteInterval: Number(value) })}
              options={includeSavedValue(MINUTE_INTERVALS, parsed.minuteInterval).map(interval => ({
                value: String(interval), label: t('newTask.intervalMinutes', { n: interval }),
              }))}
            />
          )}
          {frequency === 'everyNHours' && (
            <div className={touch ? 'flex flex-col gap-2.5 sm:flex-row sm:flex-wrap' : 'grid min-w-0 grid-cols-2 gap-2 md:pt-6'}>
              <SelectField
                size={fieldSize}
                containerClassName={touch ? 'sm:flex-[1_1_150px]' : undefined}
                label={t('newTask.everyNHours')}
                labelHidden
                value={String(hourInterval)}
                onChange={value => setCronDraft({ ...cronDraft, hourInterval: Number(value) })}
                options={includeSavedValue(HOUR_INTERVALS, parsed.hourInterval).map(interval => ({
                  value: String(interval), label: t('newTask.intervalHours', { n: interval }),
                }))}
              />
              <SelectField
                size={fieldSize}
                containerClassName={touch ? 'sm:flex-[1_1_150px]' : undefined}
                label={t('newTask.atMinute', { m: '00' })}
                labelHidden
                value={String(minuteOffset)}
                onChange={value => setCronDraft({ ...cronDraft, minuteOffset: Number(value) })}
                options={includeSavedValue(MINUTE_OFFSETS, parsed.minuteOffset).map(offset => ({
                  value: String(offset),
                  label: t('newTask.atMinute', { m: offset.toString().padStart(2, '0') }),
                }))}
              />
            </div>
          )}
          {frequency === 'monthly' && (
            <SelectField
              size={fieldSize}
              label={t('newTask.monthly')}
              labelHidden
              containerClassName={touch ? undefined : 'md:pt-6'}
              value={String(monthDay)}
              onChange={value => setCronDraft({ ...cronDraft, monthDay: Number(value) })}
              hint={monthDay > 28 ? t('newTask.shortMonth') : undefined}
              options={Array.from({ length: 31 }, (_, index) => ({
                value: String(index + 1),
                label: t('newTask.onMonthDay', { d: index + 1 }),
              }))}
            />
          )}
          {frequency === 'customCron' && (
            <Input
              size={fieldSize}
              label={touch ? undefined : t('newTask.customCron')}
              aria-label={touch ? t('newTask.customCron') : undefined}
              value={customCron}
              onChange={event => setCronDraft({ ...cronDraft, customCron: event.target.value })}
              placeholder={t('newTask.cronFormatHint')}
              className="font-mono"
              hint={t('newTask.cronFormatHint')}
              error={invalidCron ? t('newTask.invalidCron') : undefined}
            />
          )}
          {!touch && zoneField}
        </div>
        {frequency === 'specificDays' && (
          <DayOfWeekPicker
            touch={touch}
            selected={selectedDays}
            onChange={days => setCronDraft({ ...cronDraft, selectedDays: days })}
          />
        )}
        {startsRepeating && (
          <p id={clockHintId} role="status" className="rounded-[var(--radius-sm)] bg-[var(--color-warning-container)] px-2 py-1 text-[13px] leading-5 text-[var(--color-on-warning-container)]">
            {t('scheduledChat.toRepeating')}
          </p>
        )}

        {!touch && promptFields}

        {!projectRoot && <Card
          radius="lg"
          surface={touch ? 'lowest' : 'none'}
          border={touch ? 'solid' : 'none'}
          padding="none"
          className={cx('flex min-w-0 flex-col gap-3', touch && 'px-4 py-3.5')}
        >
          <Checkbox
            containerClassName={actionClass}
            label={t('newTask.notifyOnComplete')}
            description={t('newTask.notifyHint')}
            checked={notifyEnabled}
            onChange={event => {
              setNotifyEnabled(event.target.checked)
              if (event.target.checked) {
                setChannelStatus('loading')
                if (notifyChannels.length === 0) setNotifyChannels(['desktop'])
              }
            }}
          />
          {notifyEnabled && (
            <div className={touch ? 'flex min-w-0 flex-col gap-2 sm:pl-6' : 'grid min-w-0 grid-cols-1 gap-3 pl-6 md:grid-cols-[12rem_minmax(0,1fr)]'}>
              <SelectField<TaskNotificationPolicy>
                size={fieldSize}
                label={t('scheduledChat.policy')}
                value={notificationPolicy}
                onChange={setNotificationPolicy}
                options={[
                  { value: 'important', label: t('scheduledChat.important') },
                  { value: 'all', label: t('scheduledChat.all') },
                  { value: 'failed', label: t('scheduledChat.failed') },
                  { value: 'none', label: t('scheduledChat.none') },
                ]}
              />
              <fieldset className="min-w-0" aria-describedby={notifyChannels.length === 0 ? channelErrorId : undefined}>
                <legend className={touch ? 'sr-only' : 'mb-1 text-sm font-medium text-[var(--color-text-primary)]'}>
                  {t('newTask.notifyChannels')}
                </legend>
                <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1">
                  {(['desktop', 'feishu', 'telegram'] as const).map(channel => (
                    <Checkbox
                      key={channel}
                      containerClassName={actionClass}
                      size="sm"
                      label={channel === 'desktop' ? t('newTask.notifyDesktop') :
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          {t(`settings.adapters.${channel}`)}
                          {channels?.[channel] === false && <Badge tone="warning">{t('newTask.notConfigured')}</Badge>}
                        </span>
                      }
                      checked={notifyChannels.includes(channel)}
                      disabled={channel !== 'desktop' && !channels?.[channel]}
                      aria-describedby={channel === 'desktop' || channels ? undefined : channelStatusId}
                      onChange={event => {
                        const checked = event.target.checked
                        setNotifyChannels(previous => checked ? [...previous, channel] : previous.filter(selected => selected !== channel))
                      }}
                    />
                  ))}
                </div>
                {channelStatus === 'loading' && (
                  <p id={channelStatusId} role="status" className="text-[13px] text-[var(--color-text-secondary)]">{t('common.loading')}</p>
                )}
                {channelStatus === 'failed' && (
                  <div className="flex flex-wrap items-center gap-2">
                    <p id={channelStatusId} role="alert" className="text-[13px] text-[var(--color-error)]">{t('newTask.notifyChannelsLoadFailed')}</p>
                    <Button variant="secondary" size="sm" className={actionClass} onClick={() => setChannelStatus('loading')}>
                      {t('common.retry')}
                    </Button>
                  </div>
                )}
              </fieldset>
              {notifyChannels.length === 0 && (
                <Badge
                  id={channelErrorId}
                  tone="warning"
                  size="sm"
                  wrap
                  pill={false}
                  role="alert"
                  className="col-span-full justify-self-start"
                  icon={<TriangleAlert size={12} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />}
                >
                  {t('newTask.noChannelSelected')}
                </Badge>
              )}
            </div>
          )}
        </Card>}
      </fieldset>
      {pendingConversion && editTask && (
        <ScheduleConversion
          task={editTask}
          next={pendingConversion}
          touch={touch}
          onClose={() => setPendingConversion(undefined)}
          onConfirm={() => handleSubmit(pendingConversion)}
        />
      )}
    </TaskEditorDialog>
  )
}
