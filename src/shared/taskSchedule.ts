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

type ScheduleSnapshot = {
  enabled?: boolean
  scheduleState?: 'active' | 'paused' | 'completed'
  schedule?: TaskSchedule
  revision?: number
  lastFiredAt?: string
  nextRunAt?: number
}

export function taskIsActive(task: ScheduleSnapshot): boolean {
  return task.enabled !== false && task.scheduleState !== 'paused' && task.scheduleState !== 'completed'
}

/** A claimed one-shot can still be active. Only legacy snapshots lack a server projection. */
export function upcomingTaskRun(task: ScheduleSnapshot, now: number): number | null {
  if (!taskIsActive(task)) return null
  let at = task.nextRunAt
  if (at === undefined) {
    if (task.schedule?.kind !== 'once' || task.scheduleState !== undefined ||
        task.revision !== undefined || task.lastFiredAt !== undefined) return null
    at = Date.parse(task.schedule.runAt)
  }
  return Number.isFinite(at) && at > now ? at : null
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
  return parseCronExpression(cron) !== null
}

export function dateTimeInZone(value: string, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value))
    const get = (type: string) => parts.find(p => p.type === type)?.value
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`
  } catch { return '' }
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
