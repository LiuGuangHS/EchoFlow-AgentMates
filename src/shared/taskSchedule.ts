import { parseCronExpression } from './cron'

export type TaskSchedule =
  | { kind: 'once'; runAt: string; timeZone: string }
  | { kind: 'cron'; expression: string; timeZone: string }

export type TaskExecution = { kind: 'session'; targetSessionId: string } | { kind: 'new-session' }

/** A local branch and an optional exclusive starting point, never a revision expression. */
export type TaskReview = { branch: string; startAfter?: string }
export type TaskReviewRange = { branch: string; base?: string; head: string; count: number }
export type TaskReviewRun = {
  outcome: 'running' | 'reviewed' | 'failed' | 'skipped' | 'diverged' | 'uncertain'
  range?: TaskReviewRange
}
/** Only the server owns these fields. An admitted range fences subsequent occurrences. */
export type TaskReviewState = {
  cursor?: string
  firstCommit?: string
  pending?: { occurrenceId: string; runId: string; range: TaskReviewRange }
  blocked?: { runId: string; reason: 'diverged' | 'uncertain' }
}

export function isReviewBranch(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    value !== 'HEAD' && value !== '@' && !value.startsWith('-') && !value.startsWith('refs/') &&
    !value.endsWith('.') && !value.includes('..') && /^[\p{L}\p{M}\p{N}._+@/-]+$/u.test(value) &&
    value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
}

export function isReviewCommit(value: string): boolean {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
}

export type TaskNotificationPolicy = 'important' | 'all' | 'failed' | 'none'
export type TaskNotificationConfig = {
  enabled: boolean
  channels: ('desktop' | 'telegram' | 'feishu')[]
}

/** Result metadata for a phone that already has access to the linked session. */
export type ScheduledRunNotice = {
  runId: string
  completedAt: number
  status: 'completed' | 'failed' | 'timeout'
  notify: boolean
}

/** The policy belongs to a run. Each delivery channel still checks its own permissions. */
export function taskRunNotificationAllowed(
  policy: unknown,
  run: { status: string; notificationDecision?: unknown; review?: { outcome?: unknown } | null },
): boolean {
  if (run.review?.outcome === 'skipped') return false
  if (policy === 'failed') return run.status === 'failed' || run.status === 'timeout'
  if (policy === 'important') return run.status !== 'completed' || run.notificationDecision !== 'silent'
  // Older tasks had no policy. An unrecognized policy must not enable a delivery.
  return policy === 'all' || policy === undefined
}

type ScheduleSnapshot = {
  enabled?: boolean
  scheduleState?: 'active' | 'paused' | 'completed'
  schedule?: TaskSchedule
  execution?: TaskExecution
  revision?: number
  lastFiredAt?: string
  nextRunAt?: number
  readonly deferredReason?: 'session_busy'
}

export function taskIsActive(task: ScheduleSnapshot): boolean {
  return task.enabled !== false && task.scheduleState !== 'paused' && task.scheduleState !== 'completed'
}

function validOccurrence(at: number | undefined): at is number {
  return at !== undefined && Number.isSafeInteger(at) && Number.isFinite(new Date(at).getTime())
}

function canProjectRun(task: ScheduleSnapshot): boolean {
  if (!taskIsActive(task)) return false
  const { schedule } = task
  if (!schedule) return true
  if (!validScheduleTimeZone(schedule.timeZone)) return false
  if (schedule.kind === 'once') return validScheduleInstant(schedule.runAt)
  return schedule.kind === 'cron' && isValidCron(schedule.expression)
}

/** A claimed one-shot can still be active. Only legacy snapshots lack a server projection. */
export function upcomingTaskRun(task: ScheduleSnapshot, now: number): number | null {
  if (!Number.isFinite(now) || !canProjectRun(task)) return null
  const { schedule } = task
  let at = task.nextRunAt
  if (at === undefined) {
    if (schedule?.kind !== 'once' || task.scheduleState !== undefined ||
        task.revision !== undefined || task.lastFiredAt !== undefined) return null
    at = Date.parse(schedule.runAt)
  }
  return validOccurrence(at) && at > now ? at : null
}

type PendingRun = { kind: 'due' } | { kind: 'session_busy'; at: number; timeZone?: string }

/** A due time alone cannot explain a delay. Prefer the earliest busy occurrence observed by the host. */
export function pendingTaskRun(tasks: readonly ScheduleSnapshot[], now: number): PendingRun | null {
  if (!Number.isFinite(now)) return null
  let pending: PendingRun | null = null
  for (const task of tasks) {
    const { nextRunAt: at, schedule, execution } = task
    if (!validOccurrence(at) || at > now || !canProjectRun(task)) continue
    if (task.lastFiredAt && Date.parse(task.lastFiredAt) >= at) continue
    if (schedule?.kind === 'once' && Date.parse(schedule.runAt) !== at) continue
    if (task.deferredReason === 'session_busy' && execution?.kind === 'session' &&
        typeof execution.targetSessionId === 'string' && execution.targetSessionId.trim()) {
      if (pending?.kind !== 'session_busy' || at < pending.at) {
        pending = { kind: 'session_busy', at, timeZone: schedule?.timeZone }
      }
    } else if (schedule) {
      pending ??= { kind: 'due' }
    }
  }
  return pending
}

/** A phone task inherits an existing chat or pins the selected saved model at creation. */
export function phoneTaskBinding(
  execution: TaskExecution,
  folderPath: string,
  runtime?: { providerId: string | null; modelId: string },
) {
  const binding = { execution, notificationPolicy: 'none' as const }
  if (execution.kind === 'session') return binding
  if (!runtime?.providerId?.trim() || !runtime.modelId?.trim()) return null
  return {
    ...binding,
    ...(folderPath ? { folderPath } : {}),
    providerId: runtime.providerId,
    model: runtime.modelId,
  }
}

function formatTime(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/**
 * Reverse-parse a cron expression back into UI-friendly state
 * for the task edit modal.
 */
export type FrequencyKey = 'everyNMinutes' | 'everyNHours' | 'daily' | 'weekdays' | 'specificDays' | 'monthly' | 'customCron'

export type ParsedCron = {
  frequency: FrequencyKey
  time: string
  minuteInterval: number
  hourInterval: number
  minuteOffset: number
  selectedDays: number[]
  monthDay: number
  customCron: string
}

const DEFAULTS: ParsedCron = {
  frequency: 'customCron',
  time: '09:00',
  minuteInterval: 15,
  hourInterval: 1,
  minuteOffset: 0,
  selectedDays: [1],
  monthDay: 1,
  customCron: '',
}

export function parseCron(cron: string): ParsedCron {
  const fields = cron.trim().split(/\s+/)
  if (!parseCronExpression(cron)) return { ...DEFAULTS, customCron: cron }

  const min = fields[0]!
  const hour = fields[1]!
  const dom = fields[2]!
  const month = fields[3]!
  const dow = fields[4]!

  // */N * * * * → everyNMinutes
  if (/^\*\/\d+$/.test(min) && hour === '*' && dom === '*' && month === '*' && dow === '*') {
    return { ...DEFAULTS, frequency: 'everyNMinutes', minuteInterval: parseInt(min.split('/')[1]!) }
  }

  // M */N * * * → everyNHours
  if (/^\d+$/.test(min) && /^\*\/\d+$/.test(hour) && dom === '*' && month === '*' && dow === '*') {
    return { ...DEFAULTS, frequency: 'everyNHours', minuteOffset: parseInt(min), hourInterval: parseInt(hour.split('/')[1]!) }
  }

  // M H ... patterns need time
  if (/^\d+$/.test(min) && /^\d+$/.test(hour)) {
    const time = formatTime(parseInt(hour), parseInt(min))

    // M H * * * → daily
    if (dom === '*' && month === '*' && dow === '*') {
      return { ...DEFAULTS, frequency: 'daily', time }
    }
    // M H * * 1-5 → weekdays
    if (dom === '*' && month === '*' && dow === '1-5') {
      return { ...DEFAULTS, frequency: 'weekdays', time }
    }
    // M H * * <list> → specificDays
    if (dom === '*' && month === '*' && /^[\d,]+$/.test(dow)) {
      return { ...DEFAULTS, frequency: 'specificDays', time, selectedDays: dow.split(',').map(Number) }
    }
    // M H D * * → monthly
    if (/^\d+$/.test(dom) && month === '*' && dow === '*') {
      return { ...DEFAULTS, frequency: 'monthly', time, monthDay: parseInt(dom) }
    }
  }

  return { ...DEFAULTS, customCron: cron }
}

/** Match the running host's clock while keeping only visible weekdays in the picker. */
export function parseTaskCron(expression: string, legacyClock = false): ParsedCron {
  const parsed = parseCron(expression)
  if (parsed.frequency !== 'specificDays') return parsed
  if (legacyClock && parsed.selectedDays.includes(7)) {
    // The host compares Date.getDay() directly. Preserve the literal 7 until
    // the user explicitly replaces this custom rule.
    const selectedDays = [...new Set(parsed.selectedDays.filter(day => day !== 7))]
    return { ...parsed, frequency: 'customCron', customCron: expression, selectedDays }
  }
  return { ...parsed, selectedDays: [...new Set(parsed.selectedDays.map(day => day % 7))] }
}

export type HostClockNote =
  | 'hostSunday' | 'zonedSunday' | 'hostCalendarStep' | 'zonedCalendarStep'
  | 'zeroStep' | 'rangeStep' | 'dayIntersection'

// A range ending at 7 need not select it. In 5-7/3 only Friday matches.
function selectsSeven(weekday = ''): boolean {
  return weekday.split(',').some(part => {
    const [range = '', step = '1'] = part.split('/')
    const [first, last = first] = range.split('-')
    return Number(last) === 7 && (7 - Number(first)) % Number(step) === 0
  })
}

/** Explain the conversion without assuming the remote host's time zone. */
export function hostClockNotes(cron: string, next: TaskSchedule): HostClockNote[] {
  const rules = next.kind === 'cron' ? [cron, next.expression] : [cron]
  const fields = rules.map(rule => rule.trim().split(/\s+/))
  const calendarStep = (parts: string[]) => parts.slice(2, 4).some(field => field.includes('*/'))
  const notes: HostClockNote[] = []
  if (selectsSeven(fields[0]![4])) notes.push('hostSunday')
  if (selectsSeven(fields[1]?.[4])) notes.push('zonedSunday')
  if (calendarStep(fields[0]!)) notes.push('hostCalendarStep')
  if (fields[1] && calendarStep(fields[1])) notes.push('zonedCalendarStep')
  if (fields.some(([minute, hour, , , week]) => [minute, hour, week].some(field => field?.includes('*/')))) notes.push('zeroStep')
  if (rules.some(rule => /\d+-\d+\//.test(rule))) notes.push('rangeStep')
  if (fields.some(([, , day, , week]) => day && day !== '*' && week && week !== '*')) notes.push('dayIntersection')
  return notes
}

export function buildCron(
  freq: FrequencyKey,
  time: string,
  opts: {
    minuteInterval: number
    hourInterval: number
    minuteOffset: number
    selectedDays: number[]
    monthDay: number
    customCron: string
  },
): string {
  const [hours, minutes] = time.split(':').map(Number)
  switch (freq) {
    case 'everyNMinutes':
      return `*/${opts.minuteInterval} * * * *`
    case 'everyNHours':
      return `${opts.minuteOffset} */${opts.hourInterval} * * *`
    case 'daily':
      return `${minutes} ${hours} * * *`
    case 'weekdays':
      return `${minutes} ${hours} * * 1-5`
    case 'specificDays':
      return `${minutes} ${hours} * * ${[...opts.selectedDays].sort((a, b) => a - b).join(',')}`
    case 'monthly':
      return `${minutes} ${hours} ${opts.monthDay} * *`
    case 'customCron':
      return opts.customCron.trim()
  }
}

/** Match the exact grammar accepted by the scheduler. */
export function isValidCron(cron: string): boolean {
  return typeof cron === 'string' && parseCronExpression(cron) !== null
}

const scheduleFormatters = new Map<string, Intl.DateTimeFormat>()

/** Intl silently uses the device clock for undefined and coerces non-string values. */
export function scheduleFormatter(timeZone: unknown): Intl.DateTimeFormat | null {
  if (typeof timeZone !== 'string' || !timeZone || timeZone.length > 100) return null
  const cached = scheduleFormatters.get(timeZone)
  if (cached) return cached
  try {
    const formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
    if (scheduleFormatters.size >= 128) scheduleFormatters.clear()
    scheduleFormatters.set(timeZone, formatter)
    return formatter
  } catch { return null }
}

export function validScheduleTimeZone(timeZone: unknown): timeZone is string {
  return scheduleFormatter(timeZone) !== null
}

export function validScheduleInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false
  // Check the written date before applying the offset. Date.parse rolls February 30 into March.
  const wall = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)?.[1]
  if (!wall || !Number.isFinite(Date.parse(value))) return false
  return new Date(wall + 'Z').toISOString().slice(0, 16) === wall
}

export function dateTimeInZone(value: string, timeZone: string): string {
  const formatter = scheduleFormatter(timeZone)
  if (!formatter || typeof value !== 'string') return ''
  const instant = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value + 'T00:00Z' : value
  if (!validScheduleInstant(instant)) return ''
  const parts = formatter.formatToParts(new Date(instant))
  const get = (type: string) => parts.find(p => p.type === type)?.value
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`
}

/** Reject nonexistent wall times (DST gaps) rather than silently moving a task. */
export function zonedDateTimeToIso(value: string, timeZone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null
  const wall = Date.parse(`${value}:00Z`)
  if (!Number.isFinite(wall)) return null
  let candidate = wall
  for (let attempt = 0; attempt < 4; attempt++) {
    const displayed = dateTimeInZone(new Date(candidate).toISOString(), timeZone)
    if (!displayed) return null
    if (displayed === value) return new Date(candidate).toISOString()
    candidate += wall - Date.parse(`${displayed}:00Z`)
  }
  return null
}
