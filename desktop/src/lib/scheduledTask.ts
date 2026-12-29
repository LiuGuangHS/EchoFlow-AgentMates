import type { CronTask, ScheduledTaskTrigger, TaskRun, TaskSchedule } from '@/types/task'
import { describeCron, isValidCron, parseCron } from '@/lib/cronDescribe'
import type { TranslationKey } from '@/i18n/locales/en'
import { dateTimeInZone } from '../../../src/shared/taskSchedule'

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
  if (Object.keys(schedule).length !== 3 || !schedule.timeZone || schedule.timeZone.length > 100) return null
  if (schedule.kind === 'cron') {
    if (schedule.expression.length > 200 || !isValidCron(schedule.expression) || !dateTimeInZone('1970-01-01', schedule.timeZone)) return null
    return { ...task, cron: schedule.expression }
  }
  // Check the written calendar date before applying the offset: Date.parse normalizes February 30.
  const wall = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(schedule.runAt)?.[1]
  if (!wall || dateTimeInZone(wall + 'Z', 'UTC') !== wall || !dateTimeInZone(schedule.runAt, schedule.timeZone)) return null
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
    const tasks = []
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

function describeLegacyClock(cron: string, t: Translate): string {
  const { frequency, time, selectedDays } = parseCron(cron, true)
  if (frequency === 'daily') return time
  if (frequency === 'weekdays') return `${t('newTask.weekdays')} · ${time}`
  if (frequency === 'specificDays') {
    const days = selectedDays.map(day => t(`cron.dow.${day}` as TranslationKey))
    return `${days.join(t('toolGroup.separator'))} · ${time}`
  }
  return cron
}

export function describeTaskSchedule(task: Pick<CronTask, 'cron'> & Partial<CronTask>, t: Translate): string {
  if (task.schedule?.kind === 'once') {
    return `${t('scheduledChat.once')} · ${formatTaskDate(task.schedule.runAt, task.schedule.timeZone)}`
  }
  if (isLegacyOneTimeTask(task)) {
    return `${t('scheduledChat.once')} · ${describeLegacyClock(task.cron, t)}`
  }
  const cron = task.schedule?.kind === 'cron' ? task.schedule.expression : task.cron
  return describeCron(cron, t, !task.schedule) + (task.schedule?.timeZone ? ` · ${task.schedule.timeZone}` : '')
}

export function formatTaskDate(value: string | number, timeZone?: string): string {
  try { return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(value)) }
  catch { return String(value) }
}

export function taskIsAttached(task: CronTask, sessionId: string): boolean {
  return task.execution?.kind === 'session' && task.execution.targetSessionId === sessionId &&
    task.scheduleState !== 'completed'
}

export { dateTimeInZone, taskIsActive, upcomingTaskRun, zonedDateTimeToIso } from '../../../src/shared/taskSchedule'
