import { formatDuration } from './dashboard'
import type { ScheduledTask as Task, TaskRun } from './operations'
import {
  dateTimeInZone,
  hostClockNotes,
  isReviewBranch,
  isReviewCommit,
  parseCron,
  pendingTaskRun,
  upcomingTaskRun,
  validScheduleInstant,
  validScheduleTimeZone,
  type TaskReview,
  type TaskReviewRange,
  type TaskReviewRun,
  type TaskReviewState,
} from '../../../src/shared/taskSchedule'
export { taskIsActive } from '../../../src/shared/taskSchedule'

/**
 * Scheduled plans use their explicit timezone and the server's next occurrence.
 * Legacy string helpers remain available for older callers and fixtures.
 */

export type DailySchedule = { hour: number; minute: number; weekdays: boolean }

/** 电脑维护审查进度，停用审查后旧运行记录仍可核对。 */
export type ScheduledTask = Task & {
  readonly review?: TaskReview | null
  readonly reviewState?: TaskReviewState
}

/** 运行记录摘要：summaryOnly 列表不带 taskName/output/error，详情接口才带。 */
export type RunSummary = Pick<TaskRun, 'id' | 'taskId' | 'startedAt' | 'status'> &
  Partial<
    Pick<
      TaskRun,
      | 'taskName'
      | 'completedAt'
      | 'durationMs'
      | 'sessionId'
      | 'output'
      | 'error'
      | 'outputPreview'
      | 'errorPreview'
    >
  > & { hasOutput?: boolean; hasError?: boolean; review?: TaskReviewRun }

export type Tone = 'ok' | 'err' | 'attn' | 'run' | 'none'

export function parseDailyCron(cron: string): DailySchedule | null {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5)$/.exec(cron.trim())
  if (!match) return null
  const minute = Number(match[1])
  const hour = Number(match[2])
  if (hour > 23 || minute > 59) return null
  return { hour, minute, weekdays: match[3] === '1-5' }
}

/** 每周固定几天：m h * * d[,d…]。结构化计划兼容 0 和 7 表示周日。 */
export type WeeklySchedule = { hour: number; minute: number; days: number[] }
export function parseWeeklyCron(cron: string, legacyClock = false): WeeklySchedule | null {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* ([0-7](?:,[0-7])*)$/.exec(cron.trim())
  if (!match) return null
  const minute = Number(match[1])
  const hour = Number(match[2])
  if (hour > 23 || minute > 59) return null
  const weekdays = match[3]!.split(',').map(Number)
  // The original host compares Date.getDay() directly. Preserve the whole rule if it contains 7.
  if (legacyClock && weekdays.includes(7)) return null
  const days = [...new Set(weekdays.map(day => day % 7))].sort(
    (a, b) => ((a + 6) % 7) - ((b + 6) % 7)
  )
  return { hour, minute, days }
}
const weekdayDigits = ['日', '一', '二', '三', '四', '五', '六']

const pad = (value: number) => String(value).padStart(2, '0')
export const clockLabel = (date: Date) =>
  `${pad(date.getHours())}:${pad(date.getMinutes())}`

/** 与 operations.dailyCron 同一规则：H:mm 或 HH:mm，0–23 时、0–59 分。 */
export function isClockValid(time: string) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim())
  return !!match && Number(match[1]) <= 23 && Number(match[2]) <= 59
}

export type LegacyTaskMode = 'once' | 'recurring'

/** Only full host records have a default when the projection is absent. */
export function legacyTaskMode(task: Partial<ScheduledTask>): LegacyTaskMode | undefined {
  if (task.schedule !== undefined) return
  if (task.cronRunsOnce === true) return 'once'
  if (typeof task.id !== 'string' || !task.id ||
      typeof task.prompt !== 'string' || !Number.isFinite(task.createdAt) || !task.cron) return
  if (task.recurring === true) return 'recurring'
  if (task.recurring === false || task.recurring === undefined) return 'once'
}

/** Compare the rules themselves. Only the host knows its local clock. */
export function legacyConversionSummary(task: Pick<ScheduledTask, 'cron'> & Partial<ScheduledTask>, schedule: NonNullable<ScheduledTask['schedule']>) {
  const original = task.schedule?.kind === 'cron' ? task.schedule : undefined
  const zone = original ? original.timeZone || '时区无效' : '电脑本地时间'
  const mode = task.cronRunsOnce === true ? 'once' : legacyTaskMode(task)
  const current = mode === 'once' ? '仅一次' : mode === 'recurring' ? '循环' : '次数未提供'
  const lines = [
    `原规则 · ${zone} · ${current}\n${original?.expression ?? task.cron}`,
    schedule.kind === 'once'
      ? `新规则 · ${schedule.timeZone} · 仅一次\n${dateTimeInZone(schedule.runAt, schedule.timeZone).replace('T', ' ')}（${schedule.runAt}）`
      : `新规则 · ${schedule.timeZone} · 循环\n${schedule.expression}`,
  ]
  // Both structured rules already use the same weekday and calendar semantics.
  if (original) return lines.join('\n')
  const notes = {
    hostSunday: '原规则的星期 7 不匹配，周日用 0 表示。',
    zonedSunday: '新规则中，选中的星期 7 与 0 合并为周日。',
    hostCalendarStep: '原规则的日期和月份步长 */N 从 N 起算。',
    zonedCalendarStep: '新规则的日期和月份步长 */N 从 1 起算。',
    zeroStep: '分钟、小时和星期的步长 */N 从 0 起算。',
    rangeStep: '范围步长从范围起点算起。',
    dayIntersection: '同时指定日期和星期时，日期和星期必须同时满足。',
  }
  for (const key of hostClockNotes(task.cron, schedule)) lines.push(notes[key])
  return lines.join('\n')
}

/** Separate recurrence and clock captions; preserve unknown expressions verbatim. */
export function scheduleParts(cron: string, legacy?: LegacyTaskMode, cronRunsOnce = false) {
  const once = legacy === 'once' || cronRunsOnce === true
  const parsed = parseDailyCron(cron)
  if (!parsed) {
    const weekly = parseWeeklyCron(cron, legacy !== undefined)
    if (weekly) return {
      repeat: `${once ? '仅一次 · ' : '每'}周${weekly.days.map((day) => weekdayDigits[day]).join('、')}`,
      time: `${pad(weekly.hour)}:${pad(weekly.minute)}`,
    }
    const parsed = parseCron(cron)
    if (parsed.frequency === 'monthly') return { repeat: `${once ? '仅一次 ·' : '每月'} ${parsed.monthDay} 号`, time: parsed.time }
    if (once) return { repeat: '仅一次', time: cron }
    if (parsed.frequency === 'everyNMinutes') return { repeat: `每 ${parsed.minuteInterval} 分钟`, time: '' }
    if (parsed.frequency === 'everyNHours') return { repeat: `每 ${parsed.hourInterval} 小时`, time: parsed.minuteOffset ? `第 ${parsed.minuteOffset} 分钟` : '整点' }
    return null
  }
  const repeat = parsed.weekdays ? '工作日' : '每天'
  const single = parsed.weekdays ? '仅一次 · 工作日' : '仅一次'
  return { repeat: once ? single : repeat, time: `${pad(parsed.hour)}:${pad(parsed.minute)}` }
}

const isWorkday = (date: Date) => date.getDay() >= 1 && date.getDay() <= 5

function scheduleClockError(schedule: ScheduledTask['schedule']) {
  if (!schedule) return
  if (!validScheduleTimeZone(schedule.timeZone)) return { repeat: '时区无效', time: schedule.kind === 'cron' ? schedule.expression : '' }
  if (schedule.kind === 'once' && !validScheduleInstant(schedule.runAt)) return { repeat: '仅一次', time: '日期无效' }
}

/** 任务沿用服务端的下次时间，旧 Cron 字符串按手机本地时区计算。 */
export function nextRunAt(cron: string | ScheduledTask, now = new Date()): Date | null {
  if (typeof cron !== 'string') {
    const at = upcomingTaskRun(cron, now.getTime())
    return at === null ? null : toDate(at)
  }
  const parsed = parseDailyCron(cron)
  if (!parsed) {
    const weekly = parseWeeklyCron(cron)
    if (!weekly) return null
    const candidate = new Date(now)
    candidate.setHours(weekly.hour, weekly.minute, 0, 0)
    for (let index = 0; index < 8; index += 1) {
      if (candidate.getTime() > now.getTime() && weekly.days.includes(candidate.getDay()))
        return candidate
      candidate.setDate(candidate.getDate() + 1)
    }
    return null
  }
  const candidate = new Date(now)
  candidate.setHours(parsed.hour, parsed.minute, 0, 0)
  if (candidate.getTime() <= now.getTime())
    candidate.setDate(candidate.getDate() + 1)
  for (let index = 0; index < 7; index += 1) {
    if (!parsed.weekdays || isWorkday(candidate)) return candidate
    candidate.setDate(candidate.getDate() + 1)
  }
  return null
}

const dayStart = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
/** 相差的自然日：0 今天，-1 昨天，1 明天。按日历日算，不受夏令时影响。 */
function dayOffset(date: Date, now: Date) {
  return Math.round((dayStart(date) - dayStart(now)) / 86400000)
}

function toDate(value: Date | string | number) {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date : null
}

/** 今天 09:00 · 昨天 23:30 · 明天 09:00 · 10/23 23:30（跨年带年份）。 */
export function dayTimeLabel(value: Date | string | number, now = new Date()) {
  const date = toDate(value)
  if (!date) return ''
  const offset = dayOffset(date, now)
  const time = clockLabel(date)
  if (offset === 0) return `今天 ${time}`
  if (offset === -1) return `昨天 ${time}`
  if (offset === 1) return `明天 ${time}`
  const day = `${date.getMonth() + 1}/${date.getDate()}`
  return date.getFullYear() === now.getFullYear()
    ? `${day} ${time}`
    : `${date.getFullYear()}/${day} ${time}`
}

const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 只说哪一天（时间已经在计划里写了）：今天 / 今晚 / 明天 / 周一 / 10/27。 */
export function nextDayLabel(value: Date, now = new Date()) {
  const offset = dayOffset(value, now)
  if (offset === 0) return value.getHours() >= 18 ? '今晚' : '今天'
  if (offset === 1) return '明天'
  if (offset > 1 && offset < 7) return weekdayNames[value.getDay()]!
  return `${value.getMonth() + 1}/${value.getDate()}`
}

/** 列表和详情已展示计划时区，设备摘要需要单独标出。 */
export function pendingRunLabel(tasks: readonly ScheduledTask[], now: Date, summary = false) {
  const pending = pendingTaskRun(tasks, now.getTime())
  if (!pending) return ''
  if (pending.kind === 'due') return '等待调度'
  const { at, timeZone } = pending
  const original = new Date(at)
  let time: string
  if (timeZone) {
    const wall = dateTimeInZone(original.toISOString(), timeZone)
    const today = dateTimeInZone(now.toISOString(), timeZone)
    if (!wall || !today) return ''
    time = wall.slice(0, 10) === today.slice(0, 10) ? wall.slice(11) : wall.replace('T', ' ')
    if (summary) time += ` ${timeZone}`
  } else {
    time = dayOffset(original, now) === 0 ? clockLabel(original) : dayTimeLabel(original, now)
  }
  return summary ? `会话忙，已顺延 · 原定${time}` : `会话忙碌，已顺延 · 原定 ${time}`
}

/** The next occurrence caption uses the plan's timezone, like its clock above it. */
export function taskNextRunLabel(task: ScheduledTask, next: Date | null, now = new Date()) {
  if (!next || next <= now) return pendingRunLabel([task], now)
  if (!toDate(next) || !toDate(now) || scheduleClockError(task.schedule)) return ''
  if (!task.schedule) return `${nextDayLabel(next, now)} ${clockLabel(next)}`
  const wall = dateTimeInZone(next.toISOString(), task.schedule.timeZone)
  const today = dateTimeInZone(now.toISOString(), task.schedule.timeZone)
  if (!wall || !today) return ''
  const offset = (Date.parse(wall.slice(0, 10)) - Date.parse(today.slice(0, 10))) / 86400000
  const date = new Date(`${wall}:00Z`)
  const day = offset === 0 ? (date.getUTCHours() >= 18 ? '今晚' : '今天') : offset === 1 ? '明天'
    : offset > 1 && offset < 7 ? weekdayNames[date.getUTCDay()] : `${date.getUTCMonth() + 1}/${date.getUTCDate()}`
  return `${day} ${wall.slice(11)}`
}

const reviewReasons = {
  uncertain: '审查结果未确认',
  diverged: '审查基线已偏离分支',
}

/** 摘要只有 outcome。历史范围只取本次运行记录，不能用当前任务的游标替代。 */
export function reviewRangeLabel(range?: TaskReviewRange) {
  if (!range || !isReviewBranch(range.branch) || !isReviewCommit(range.head) ||
      (range.base !== undefined && !isReviewCommit(range.base)) ||
      !Number.isSafeInteger(range.count) || range.count < 0) return ''
  const base = range.base && range.base !== range.head ? range.base.slice(0, 12) + '..' : ''
  return `${range.branch} · ${base}${range.head.slice(0, 12)} · ${range.count} 个提交`
}

export function reviewResult(run: RunSummary): { tone: Tone; text: string } | undefined {
  const outcome = run.review?.outcome
  switch (outcome) {
    case 'skipped': return { tone: 'none', text: '无新提交，已跳过' }
    case 'uncertain':
    case 'diverged': return { tone: 'attn', text: reviewReasons[outcome] }
    case 'running': return { tone: 'run', text: '正在审查' }
    case 'reviewed': return { tone: 'ok', text: '已审查' }
    case 'failed': return run.status === 'timeout'
      ? { tone: 'attn', text: '审查超时' }
      : { tone: 'err', text: '审查失败' }
  }
}

/** 列表里每个任务的“最近运行”一行。 */
export function latestRunLine(
  run: RunSummary | undefined,
  cron: string | ScheduledTask,
  now = new Date()
): { tone: Tone; text: string } {
  if (typeof cron !== 'string' && cron.reviewState?.blocked) {
    return { tone: 'attn', text: reviewReasons[cron.reviewState.blocked.reason] + '，已暂停' }
  }
  if (typeof cron !== 'string' && run?.status !== 'running') {
    if (cron.reviewState?.pending) return { tone: 'run', text: '正在等待审查回执' }
    const pending = pendingRunLabel([cron], now)
    if (pending) return { tone: 'attn', text: pending }
  }
  if (!run) return { tone: 'none', text: '还没有执行记录' }
  const at = dayTimeLabel(run.startedAt, now)
  const review = reviewResult(run)
  if (review && run.status !== 'completed') return { tone: review.tone, text: at + ' ' + review.text }
  if (run.status === 'failed')
    return { tone: 'err', text: `${at} 失败 · 点开看结果` }
  if (run.status === 'timeout')
    return { tone: 'err', text: `${at} 超时 · 点开看结果` }
  if (run.status === 'running')
    return { tone: 'run', text: `${at} 开始 · 正在执行` }
  const next = nextRunAt(cron, now)
  const label = at + ' ' + (review?.text ?? '完成')
  return {
    tone: review?.tone ?? 'ok',
    text: next ? `${label} · 下次${typeof cron === 'string' ? `${nextDayLabel(next, now)} ${clockLabel(next)}` : taskNextRunLabel(cron, next, now)}` : label,
  }
}

export function taskScheduleParts(task: Pick<ScheduledTask, 'cron'> & Partial<ScheduledTask>) {
  const error = scheduleClockError(task.schedule)
  if (error) return error
  if (task.schedule?.kind === 'once') return { repeat: '仅一次', time: dateTimeInZone(task.schedule.runAt, task.schedule.timeZone).replace('T', ' ') }
  return scheduleParts(task.schedule?.expression ?? task.cron, legacyTaskMode(task), task.cronRunsOnce)
}

const firstLine = (text?: string) =>
  text
    ?.split('\n')
    .map((line) => line.trim())
    .find(Boolean)

/** 详情页“最近运行”的结果一行：有电脑给的预览就带上，没有就只说状态。 */
export function runResultLine(run: RunSummary): { tone: Tone; text: string } {
  const review = reviewResult(run)
  if (review) return review
  if (run.status === 'running') return { tone: 'run', text: '正在执行' }
  if (run.status === 'completed') {
    const preview = firstLine(run.outputPreview ?? run.output)
    return { tone: 'ok', text: preview ? `完成 · ${preview}` : '完成' }
  }
  const label = run.status === 'timeout' ? '超时' : '失败'
  const preview = firstLine(run.errorPreview ?? run.error)
  return {
    tone: run.status === 'timeout' ? 'attn' : 'err',
    text: preview ? `${label} · ${preview}` : `${label} · 点开看结果`,
  }
}

/** 运行时长：结束的用 durationMs（或起止时间），运行中的算到现在。 */
export function runDuration(run: RunSummary, now = Date.now()) {
  if (typeof run.durationMs === 'number' && Number.isFinite(run.durationMs))
    return formatDuration(run.durationMs / 1000)
  const start = Date.parse(run.startedAt)
  if (!Number.isFinite(start)) return ''
  const end =
    run.status === 'running'
      ? now
      : run.completedAt
        ? Date.parse(run.completedAt)
        : NaN
  return Number.isFinite(end) ? formatDuration((end - start) / 1000) : ''
}

/** 项目名 = 目录最后一段；没指定目录时电脑在用户主目录执行。 */
export function projectLabel(folderPath?: string) {
  const name = folderPath?.split(/[\\/]/).filter(Boolean).pop()
  return name || '电脑默认目录'
}

export function newestFirst<T extends { startedAt: string }>(runs: T[]) {
  return [...runs].sort(
    (a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0)
  )
}

/** 每个任务最近的一次运行（summaryOnly 记录也适用）。 */
export function latestByTask<T extends { taskId: string; startedAt: string }>(runs: T[]) {
  const result = new Map<string, T>()
  for (const run of runs) {
    const current = result.get(run.taskId)
    if (!current || (Date.parse(run.startedAt) || 0) > (Date.parse(current.startedAt) || 0))
      result.set(run.taskId, run)
  }
  return result
}
