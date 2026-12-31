import type { CronTask, ScheduledTaskTrigger, TaskRun, TaskSchedule } from '@/types/task'
import { describeCron, isValidCron, parseCron } from '@/lib/cronDescribe'
import type { TranslationKey } from '@/i18n/locales/en'
import { pendingTaskRun, validScheduleInstant, validScheduleTimeZone } from '../../../src/shared/taskSchedule'

export type ScheduledTaskResult = {
  schemaVersion: 1
  kind: 'scheduled_task'
  operation: 'created' | 'updated' | 'viewed' | 'deleted'
  taskId: string
  task: CronTask
}

export type ScheduledTaskRunsResult = {
  schemaVersion: 1
  kind: 'scheduled_task_runs'
  runs: TaskRun[]
}

export type ScheduledTaskListResult = {
  schemaVersion: 1
  kind: 'scheduled_task_list'
  tasks: Array<Pick<CronTask, 'id' | 'cron'> & Partial<CronTask> & { promptPreview?: string }>
  totalCount?: number
}

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try { return record(JSON.parse(value)) } catch { return null }
  }
  if (Array.isArray(value)) {
    if (value.length !== 1) return null
    return record(value[0]?.text)
  }
  return isRecord(value) ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validSchedule(schedule: unknown): schedule is TaskSchedule | undefined {
  if (schedule === undefined) return true
  return isRecord(schedule) && typeof schedule.timeZone === 'string' && (
    schedule.kind === 'once' ? typeof schedule.runAt === 'string' : schedule.kind === 'cron' && typeof schedule.expression === 'string'
  )
}

function readTaskSummary(task: unknown, allowMissingCron: boolean): Record<string, unknown> | null {
  if (!isRecord(task) || typeof task.id !== 'string' || !validSchedule(task.schedule) ||
      (task.name !== undefined && typeof task.name !== 'string') ||
      (task.enabled !== undefined && typeof task.enabled !== 'boolean')) return null
  if (typeof task.cron === 'string') return task

  const { schedule } = task
  if (!allowMissingCron || task.cron !== undefined || !task.id.trim() || !schedule) return null
  // Both v1 schedule variants have exactly kind, timeZone and their single timing field.
  if (Object.keys(schedule).length !== 3 || !validScheduleTimeZone(schedule.timeZone)) return null
  if (schedule.kind === 'cron') {
    if (schedule.expression.length > 200 || !isValidCron(schedule.expression)) return null
    return { ...task, cron: schedule.expression }
  }
  if (!validScheduleInstant(schedule.runAt)) return null
  return { ...task, cron: '' }
}

/** Only the named tool's successful, versioned protocol produces UI cards. */
export function parseScheduledTaskResult(
  toolName: string,
  content: unknown,
  isError = false,
  source: 'content' | 'history' = 'content',
): ScheduledTaskResult | ScheduledTaskRunsResult | ScheduledTaskListResult | null {
  if (toolName !== 'ScheduledTask' || isError) return null
  const result = record(content)
  if (result?.schemaVersion !== 1) return null
  const body = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : content
  // Only history paired with the original call can supply a raw schedule-only snapshot.
  const allowMissingCron = (source === 'history' && isRecord(content)) ||
    (typeof body === 'string' && body.trimStart().startsWith('{'))
  if (result.kind === 'scheduled_task_list' && Array.isArray(result.tasks)) {
    const { totalCount } = result
    if (totalCount !== undefined && (typeof totalCount !== 'number' || !Number.isSafeInteger(totalCount) || totalCount < 0)) return null
    const tasks: Record<string, unknown>[] = []
    for (const task of result.tasks) {
      const entry = readTaskSummary(task, allowMissingCron)
      if (!entry || (entry.promptPreview !== undefined && typeof entry.promptPreview !== 'string')) return null
      tasks.push(entry)
    }
    return { ...result, tasks } as ScheduledTaskListResult
  }
  if (result.kind === 'scheduled_task_runs' && Array.isArray(result.runs) && result.runs.every(run => {
    const entry = record(run)
    return entry && typeof entry.id === 'string' && typeof entry.taskId === 'string' && typeof entry.status === 'string' &&
      ['taskName', 'startedAt', 'sessionId', 'output', 'error', 'outputPreview', 'errorPreview'].every(key => entry[key] === undefined || typeof entry[key] === 'string')
  })) return result as ScheduledTaskRunsResult
  if (result.kind !== 'scheduled_task' || typeof result.taskId !== 'string' ||
    typeof result.operation !== 'string' || !['created', 'updated', 'viewed', 'deleted'].includes(result.operation)) return null
  const task = readTaskSummary(result.task, allowMissingCron)
  if (!task || task.id !== result.taskId || typeof task.prompt !== 'string') return null
  return { ...result, task } as ScheduledTaskResult
}

export function validScheduledTaskTrigger(value: unknown): value is ScheduledTaskTrigger {
  const entry = record(value)
  return !!entry && ['taskId', 'runId', 'scheduledFor', 'taskName'].every(key => typeof entry[key] === 'string' && entry[key] !== '')
}

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string

/** Tool lists omit recurring even for repeats. Only full legacy snapshots have a default. */
export function isLegacyOneTimeTask(task: Partial<CronTask>): boolean {
  return task.schedule === undefined && (task.recurring === undefined || task.recurring === false) &&
    typeof task.id === 'string' && !!task.id.trim() && typeof task.prompt === 'string' &&
    Number.isFinite(task.createdAt) && typeof task.cron === 'string' && !!task.cron.trim()
}

function describeOneTimeCron(cron: string, t: Translate, legacyClock: boolean): string {
  const { frequency, time, selectedDays } = parseCron(cron, legacyClock)
  if (frequency === 'daily') return time
  if (frequency === 'weekdays') return `${t('newTask.weekdays')} · ${time}`
  if (frequency === 'specificDays') {
    const days = selectedDays.map(day => t(`cron.dow.${day}` as TranslationKey))
    return `${days.join(t('toolGroup.separator'))} · ${time}`
  }
  return cron
}

export function describeTaskSchedule(task: Pick<CronTask, 'cron'> & Partial<CronTask>, t: Translate): string {
  const { schedule } = task
  if (schedule && !validScheduleTimeZone(schedule.timeZone)) return t('scheduledChat.invalidZone')
  if (schedule?.kind === 'once') {
    if (!validScheduleInstant(schedule.runAt)) return t('scheduledChat.invalidDate')
    return `${t('scheduledChat.once')} · ${formatTaskDate(schedule.runAt, schedule.timeZone)}`
  }
  const cron = schedule ? schedule.expression : task.cron
  // Old host rules can contain literal N/S steps outside the zoned grammar.
  if (typeof cron !== 'string' || (schedule && !isValidCron(cron))) return t('newTask.invalidCron')
  const rule = task.cronRunsOnce === true || isLegacyOneTimeTask(task)
    ? `${t('scheduledChat.once')} · ${describeOneTimeCron(cron, t, !schedule)}`
    : describeCron(cron, t, !schedule)
  return schedule ? `${rule} · ${schedule.timeZone}` : rule
}

/** A host can refresh the projected timing without advancing the edit revision. */
export function sameTaskTiming(previous: CronTask, current: CronTask): boolean {
  const saved = previous.schedule
  const next = current.schedule
  if ((previous.cronRunsOnce === true) !== (current.cronRunsOnce === true) ||
      previous.scheduleAnchorAt !== current.scheduleAnchorAt || saved?.timeZone !== next?.timeZone) return false
  if (saved?.kind === 'once') {
    if (next?.kind !== 'once') return false
    if (saved.runAt === next.runAt) return true
    return validScheduleInstant(saved.runAt) && validScheduleInstant(next.runAt) &&
      Date.parse(saved.runAt) === Date.parse(next.runAt)
  }
  if (saved?.kind === 'cron') return next?.kind === 'cron' && saved.expression === next.expression
  return !next && previous.cron === current.cron && !!previous.recurring === !!current.recurring
}

/** A rearm keeps the previous run in history and advances the inclusive lower bound. */
export function runBelongsToSchedule(task: CronTask, startedAt: number): boolean {
  return startedAt >= (task.scheduleAnchorAt ?? task.createdAt)
}

export function oneTimeRunClaimed(task: CronTask): boolean {
  if (!task.lastFiredAt || task.nextRunAt !== undefined) return false
  if (task.schedule?.kind === 'once') return true
  return task.cronRunsOnce === true && runBelongsToSchedule(task, Date.parse(task.lastFiredAt))
}

export function formatTaskDate(value: string | number, timeZone?: string): string {
  try { return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(value)) }
  catch { return String(value) }
}

export function describePendingRun(tasks: readonly CronTask[], now: number, t: Translate): string {
  const pending = pendingTaskRun(tasks, now)
  if (!pending) return ''
  if (pending.kind === 'due') return t('scheduledChat.waiting')
  const { at, timeZone } = pending
  const time = [formatTaskDate(at, timeZone), timeZone].filter(Boolean).join(' · ')
  return t('scheduledChat.deferred', { time })
}

export function taskIsAttached(task: CronTask, sessionId: string): boolean {
  return task.execution?.kind === 'session' && task.execution.targetSessionId === sessionId &&
    task.scheduleState !== 'completed'
}

export { dateTimeInZone, taskIsActive, upcomingTaskRun, zonedDateTimeToIso } from '../../../src/shared/taskSchedule'
