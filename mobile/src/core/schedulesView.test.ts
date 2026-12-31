import { expect, test } from 'bun:test'
import { dailyCron } from './operations'
import {
  dayTimeLabel,
  isClockValid,
  latestByTask,
  latestRunLine,
  legacyConversionSummary,
  newestFirst,
  nextDayLabel,
  nextRunAt,
  parseDailyCron,
  projectLabel,
  reviewRangeLabel,
  runDuration,
  runResultLine,
  scheduleParts,
  taskScheduleParts,
  taskNextRunLabel,
  type RunSummary,
} from './schedulesView'

// 2026-10-23 是周五。全部用本地时间构造，测试不依赖运行机器的时区。
const at = (day: number, hour: number, minute = 0, month = 9, year = 2026) =>
  new Date(year, month, day, hour, minute, 0, 0)
const run = (patch: Partial<RunSummary>): RunSummary => ({
  id: 'r',
  taskId: 't',
  startedAt: at(23, 9).toISOString(),
  status: 'completed',
  ...patch,
})

test('schedule captions cover desktop frequencies without changing their meaning', () => {
  expect(parseDailyCron('0 9 * * *')).toEqual({ hour: 9, minute: 0, weekdays: false })
  expect(parseDailyCron('30 23 * * 1-5')).toEqual({ hour: 23, minute: 30, weekdays: true })
  for (const cron of ['0 10 * * 1', '*/15 * * * *', '0 9 1 * *', '60 9 * * *', '0 24 * * *', ''])
    expect(parseDailyCron(cron)).toBeNull()
  expect(scheduleParts('5 9 * * 1-5')).toEqual({ repeat: '工作日', time: '09:05' })
  expect(scheduleParts('0 18 * * 5')).toEqual({ repeat: '每周五', time: '18:00' })
  expect(scheduleParts('0 10 * * 1,3,5')).toEqual({ repeat: '每周一、三、五', time: '10:00' })
  expect(scheduleParts('0 10 * * 0,6')).toEqual({ repeat: '每周六、日', time: '10:00' })
  expect(scheduleParts('*/15 * * * *')).toEqual({ repeat: '每 15 分钟', time: '' })
  expect(scheduleParts('30 */4 * * *')).toEqual({ repeat: '每 4 小时', time: '第 30 分钟' })
  expect(scheduleParts('0 9 28 * *')).toEqual({ repeat: '每月 28 号', time: '09:00' })
  expect(scheduleParts('0 9 1,15 * *')).toBeNull()
})

test('旧计划摘要只在完整快照中区分单次与循环，保留匹配条件', () => {
  const task = { id: 'old', name: '检查', prompt: '检查', createdAt: 0, cron: '0 9 * * *' }
  for (const once of [task, { ...task, recurring: false }]) {
    expect(taskScheduleParts(once)).toEqual({ repeat: '仅一次', time: '09:00' })
    expect(taskScheduleParts({ ...once, cron: '0 9 * * 0' })).toEqual({ repeat: '仅一次 · 周日', time: '09:00' })
    expect(taskScheduleParts({ ...once, cron: '0 9 * * 1-5' })).toEqual({ repeat: '仅一次 · 工作日', time: '09:00' })
    expect(taskScheduleParts({ ...once, cron: '0 9 31 * *' })).toEqual({ repeat: '仅一次 · 31 号', time: '09:00' })
    for (const cron of ['*/7 * * * *', '13 */5 * * *', '00 09  13 * 5'])
      expect(taskScheduleParts({ ...once, cron })).toEqual({ repeat: '仅一次', time: cron })
  }
  expect(taskScheduleParts({ ...task, recurring: true })).toEqual({ repeat: '每天', time: '09:00' })
  expect(taskScheduleParts({ ...task, recurring: true, cron: '0 9 * * 0' })).toEqual({ repeat: '每周日', time: '09:00' })
  const projected = { id: task.id, name: task.name, cron: task.cron, promptPreview: task.prompt, revision: 3 }
  for (const partial of [projected, { ...projected, prompt: task.prompt }, { ...projected, createdAt: 0 }])
    expect(taskScheduleParts(partial)).toEqual(scheduleParts(task.cron))
})

test('旧计划摘要原样显示含星期 7 的表达式，结构化和独立字符串仍可识别周日', () => {
  for (const days of ['7', '07', '1,7', '0,7', '7,0', '5-7']) {
    const cron = '00 09 * * ' + days
    const task = { id: 'old', prompt: '检查', createdAt: 1, cron }
    expect(taskScheduleParts(task)).toEqual({ repeat: '仅一次', time: cron })
    expect(taskScheduleParts({ ...task, recurring: true })).toBeNull()
    const schedule = { kind: 'cron' as const, timeZone: 'UTC', expression: cron }
    expect(taskScheduleParts({ ...task, schedule, cron: '0 1 * * *', recurring: false })).toEqual(scheduleParts(cron))
    expect(taskScheduleParts({ cron })).toEqual(scheduleParts(cron))
  }
  expect(scheduleParts('0 9 * * 0,7')).toEqual({ repeat: '每周日', time: '09:00' })
})

test('一次性 Cron 的显式投影区分指定时区和主机时钟，缺省次数不替代标记', () => {
  const schedule = { kind: 'cron' as const, expression: '00 09 * * 0,7', timeZone: 'Asia/Kathmandu' }
  const summary = { id: 'one', cron: '0 1 * * *', promptPreview: '检查', revision: 4 }
  const marked = { ...summary, cronRunsOnce: true as const }
  const full = { ...summary, prompt: '检查', createdAt: 1, schedule }
  for (const task of [{ ...marked, schedule }, { ...full, ...marked }, { ...full, ...marked, recurring: false }]) {
    expect(taskScheduleParts(task)).toEqual({ repeat: '仅一次 · 周日', time: '09:00' })
  }
  const expression = '00 09 */2 */3 0,5-7/2'
  expect(taskScheduleParts({ ...marked, schedule: { ...schedule, expression } })).toEqual({ repeat: '仅一次', time: expression })
  expect(taskScheduleParts({ ...marked, cron: '0 9 * * 7' })).toEqual({ repeat: '仅一次', time: '0 9 * * 7' })
  expect(taskScheduleParts(summary)).toEqual(scheduleParts(summary.cron))
  for (const task of [full, { ...full, recurring: false }, { ...summary, schedule: { ...schedule, cronRunsOnce: true } }]) {
    expect(taskScheduleParts(task)).toEqual({ repeat: '每周日', time: '09:00' })
  }
  for (const cronRunsOnce of [false, 1, 'true']) {
    const wire = JSON.parse(JSON.stringify({ ...full, cronRunsOnce }))
    expect(taskScheduleParts(wire)).toEqual({ repeat: '每周日', time: '09:00' })
  }
})

test('转换说明区分电脑与指定时区的星期 7、日期步长及日期交集', () => {
  const cron = '0 9 */2 */3 0,5-7/2'
  const task = { id: 'old', prompt: '检查', createdAt: 1, cron }
  const plan = { kind: 'cron' as const, expression: cron, timeZone: 'Asia/Kathmandu' }
  const review = legacyConversionSummary(task, plan)
  expect(review).toContain('原规则 · 电脑本地时间 · 仅一次')
  expect(review).toContain('新规则 · Asia/Kathmandu · 循环')
  expect(review.split(cron)).toHaveLength(3)
  expect(review).toContain('星期 7 不匹配')
  expect(review).toContain('与 0 合并为周日')
  expect(review).toContain('从 N 起算')
  expect(review).toContain('从 1 起算')
  expect(review).toContain('范围起点')
  expect(review).toContain('日期和星期必须同时满足')
  expect(review).not.toContain('下次')
  const interval = legacyConversionSummary({ ...task, cron: '*/7 * * * *', recurring: true }, { ...plan, expression: '13 */5 * * *' })
  expect(interval).toContain('原规则 · 电脑本地时间 · 循环')
  expect(interval).toContain('从 0 起算')
  expect(interval).not.toMatch(/星期 7|从 1 起算|同时满足/)
})

test.each(['5-7/3', '1-07/4', '0,0-7/2'])('只在范围步长实际选中 7 时说明周日别名：%s', weekdays => {
  const cron = '0 9 * * ' + weekdays
  const review = legacyConversionSummary({ cron, recurring: false }, { kind: 'cron', expression: cron, timeZone: 'UTC' })
  expect(review).toContain('范围起点')
  expect(review).not.toContain('星期 7')
})

test('转换为单次标明所选时区和绝对时刻，旧记录次数不明时不推断', () => {
  const task = { id: 'old', prompt: '检查', createdAt: 1, cron: '0 9 * * 07' }
  const schedule = { kind: 'once' as const, runAt: '2030-11-03T06:30:00.000Z', timeZone: 'America/New_York' }
  const review = legacyConversionSummary(task, schedule)
  expect(review).toContain('星期 7 不匹配')
  expect(review).not.toContain('合并为周日')
  expect(review).toContain('新规则 · America/New_York · 仅一次')
  expect(review).toContain('2030-11-03 01:30')
  expect(review).toContain(schedule.runAt)
  expect(legacyConversionSummary({ cron: task.cron }, schedule)).toContain('原规则 · 电脑本地时间 · 次数未提供')
})

test('next run rolls to tomorrow once today has passed, and skips weekends for workdays', () => {
  expect(nextRunAt('0 9 * * *', at(23, 8, 59))).toEqual(at(23, 9))
  // Exactly at the trigger minute counts as already fired.
  expect(nextRunAt('0 9 * * *', at(23, 9))).toEqual(at(24, 9))
  expect(nextRunAt('30 23 * * *', at(23, 23, 40))).toEqual(at(24, 23, 30))
  // Friday evening → Monday morning.
  expect(nextRunAt('0 9 * * 1-5', at(23, 10))).toEqual(at(26, 9))
  // Saturday → Monday; Monday before the time → same day.
  expect(nextRunAt('0 9 * * 1-5', at(24, 7))).toEqual(at(26, 9))
  expect(nextRunAt('0 9 * * 1-5', at(26, 7))).toEqual(at(26, 9))
  // Month rollover.
  expect(nextRunAt('0 9 * * *', at(31, 12))).toEqual(at(1, 9, 0, 10))
  // Weekly: Friday morning → next Monday; same weekday before the time → today.
  expect(nextRunAt('0 10 * * 1', at(23, 8))).toEqual(at(26, 10))
  expect(nextRunAt('0 18 * * 5', at(23, 8))).toEqual(at(23, 18))
  expect(nextRunAt('0 18 * * 5', at(23, 18))).toEqual(at(30, 18))
  expect(nextRunAt('0 9 * * 7', at(23, 8))).toEqual(at(25, 9))
  expect(nextRunAt('*/15 * * * *', at(23, 8))).toBeNull()
})

test('day/time labels say today, yesterday, tomorrow, otherwise M/D', () => {
  const now = at(23, 12)
  expect(dayTimeLabel(at(23, 9), now)).toBe('今天 09:00')
  expect(dayTimeLabel(at(22, 23, 30), now)).toBe('昨天 23:30')
  expect(dayTimeLabel(at(24, 9), now)).toBe('明天 09:00')
  expect(dayTimeLabel(at(21, 23, 30), now)).toBe('10/21 23:30')
  expect(dayTimeLabel(at(1, 0, 5, 0), now)).toBe('1/1 00:05')
  expect(dayTimeLabel(at(31, 8, 0, 11, 2025), now)).toBe('2025/12/31 08:00')
  expect(dayTimeLabel(at(22, 23, 59).toISOString(), at(23, 0, 1))).toBe('昨天 23:59')
  expect(dayTimeLabel('not a date', now)).toBe('')
})

test('next-day label only names the day', () => {
  const now = at(23, 12)
  expect(nextDayLabel(at(23, 23, 30), now)).toBe('今晚')
  expect(nextDayLabel(at(23, 14), now)).toBe('今天')
  expect(nextDayLabel(at(24, 9), now)).toBe('明天')
  expect(nextDayLabel(at(26, 9), now)).toBe('周一')
  expect(nextDayLabel(at(3, 9, 0, 10), now)).toBe('11/3')
})

test('latest run line covers never-run, success with next, failure and running', () => {
  const now = at(23, 12)
  expect(latestRunLine(undefined, '0 9 * * *', now)).toEqual({ tone: 'none', text: '还没有执行记录' })
  expect(latestRunLine(run({}), '0 9 * * *', now)).toEqual({
    tone: 'ok',
    text: '今天 09:00 完成 · 下次明天 09:00',
  })
  expect(latestRunLine(run({}), '0 10 * * 1', now)).toEqual({
    tone: 'ok',
    text: '今天 09:00 完成 · 下次周一 10:00',
  })
  expect(latestRunLine(run({}), '*/15 * * * *', now)).toEqual({ tone: 'ok', text: '今天 09:00 完成' })
  expect(
    latestRunLine(run({ status: 'failed', startedAt: at(22, 23, 30).toISOString() }), '30 23 * * *', now)
  ).toEqual({ tone: 'err', text: '昨天 23:30 失败 · 点开看结果' })
  expect(latestRunLine(run({ status: 'timeout' }), '0 9 * * *', now).tone).toBe('err')
  expect(latestRunLine(run({ status: 'running' }), '0 9 * * *', now)).toEqual({
    tone: 'run',
    text: '今天 09:00 开始 · 正在执行',
  })
})

test('run result line uses real previews when the computer sends them', () => {
  expect(runResultLine(run({}))).toEqual({ tone: 'ok', text: '完成' })
  expect(runResultLine(run({ outputPreview: '\n  全部通过\n第二行' }))).toEqual({
    tone: 'ok',
    text: '完成 · 全部通过',
  })
  expect(runResultLine(run({ status: 'failed' }))).toEqual({ tone: 'err', text: '失败 · 点开看结果' })
  expect(runResultLine(run({ status: 'failed', error: '2 个用例没过' }))).toEqual({
    tone: 'err',
    text: '失败 · 2 个用例没过',
  })
  expect(runResultLine(run({ status: 'timeout' })).tone).toBe('attn')
  expect(runResultLine(run({ status: 'running' }))).toEqual({ tone: 'run', text: '正在执行' })
})

test('Git 审查摘要按实际结果区分跳过、未确认、分叉和已审查，旧记录沿用执行状态', () => {
  const now = at(23, 12)
  for (const [status, outcome, tone, label] of [
    ['completed', 'skipped', 'none', '无新提交，已跳过'],
    ['timeout', 'uncertain', 'attn', '审查结果未确认'],
    ['failed', 'diverged', 'attn', '审查基线已偏离分支'],
    ['completed', 'reviewed', 'ok', '已审查'],
    ['failed', 'failed', 'err', '审查失败'],
    ['timeout', 'failed', 'attn', '审查超时'],
    ['running', 'running', 'run', '正在审查'],
    ['completed', undefined, 'ok', '完成'],
  ] as const) {
    const summary = run({ status, ...(outcome && { review: { outcome } }) })
    for (const line of [latestRunLine(summary, '0 9 * * *', now), runResultLine(summary)]) {
      expect(line.tone).toBe(tone)
      expect(line.text).toContain(label)
      if (outcome === 'skipped') expect(line.text).not.toContain('完成')
    }
  }
})

test('Git 审查暂停原因来自本次任务快照，历史未确认不代表任务仍被阻塞', () => {
  const task = { id: 't', cron: '0 9 * * *', prompt: '检查', createdAt: 1, review: { branch: 'main' } }
  const previous = run({ status: 'failed', review: { outcome: 'uncertain' } })
  for (const reason of ['uncertain', 'diverged'] as const) {
    const blocked = { ...task, reviewState: { blocked: { reason, runId: 'other' } } }
    for (const latest of [undefined, run({}), previous]) {
      const line = latestRunLine(latest, blocked)
      expect(line.tone).toBe('attn')
      expect(line.text).toContain('暂停')
      expect(line.text).toContain(reason === 'diverged' ? '偏离' : '未确认')
    }
  }
  expect(latestRunLine(previous, task).text).not.toContain('暂停')
})

test('Git 审查只显示记录中的有效范围，首提交和空范围保留实际数量', () => {
  const first = { branch: 'release/v2', head: 'a'.repeat(64), count: 1 }
  expect(reviewRangeLabel(first)).toBe('release/v2 · aaaaaaaaaaaa · 1 个提交')
  expect(reviewRangeLabel({ ...first, base: first.head, count: 0 })).toBe('release/v2 · aaaaaaaaaaaa · 0 个提交')
  expect(reviewRangeLabel()).toBe('')
  for (const patch of [{ branch: 'HEAD' }, { head: 'abc' }, { base: 'main' }, { count: -1 }, { count: 1.5 }])
    expect(reviewRangeLabel({ ...first, ...patch })).toBe('')
})

test('run duration prefers durationMs, then timestamps, and counts running runs to now', () => {
  expect(runDuration(run({ durationMs: 521000 }))).toBe('8:41')
  expect(
    runDuration(run({ durationMs: undefined, completedAt: at(23, 9, 7).toISOString() }))
  ).toBe('7:00')
  expect(runDuration(run({ durationMs: undefined }))).toBe('')
  expect(
    runDuration(run({ status: 'running' }), at(23, 10, 1).getTime())
  ).toBe('1:01:00')
})

test('project label falls back to the computer default directory', () => {
  expect(projectLabel('/Users/me/code/agentmates/')).toBe('agentmates')
  expect(projectLabel('C:\\work\\blog')).toBe('blog')
  expect(projectLabel(undefined)).toBe('电脑默认目录')
  expect(projectLabel('')).toBe('电脑默认目录')
})

test('runs are shown newest first', () => {
  const runs = [
    run({ id: 'old', startedAt: at(21, 9).toISOString() }),
    run({ id: 'new', startedAt: at(23, 9).toISOString() }),
    run({ id: 'mid', startedAt: at(22, 9).toISOString() }),
  ]
  expect(newestFirst(runs).map((item) => item.id)).toEqual(['new', 'mid', 'old'])
})

test('time validation matches the cron builder exactly', () => {
  for (const time of ['09:00', '9:05', '0:00', '23:59', ' 07:30 '])
    expect(isClockValid(time)).toBe(true)
  for (const time of ['24:00', '12:60', '9', '09:0', 'ab:cd', '', '123:00'])
    expect(isClockValid(time)).toBe(false)
  for (const time of ['09:00', '24:00', '9:5', '23:59'])
    expect(isClockValid(time)).toBe((() => {
      try {
        dailyCron(time, false)
        return true
      } catch {
        return false
      }
    })())
})

test('explicit plans display their own timezone and use server occurrences, including one-time completion', () => {
  const schedule = { kind: 'once' as const, runAt: '2035-10-27T01:00:00Z', timeZone: 'Asia/Shanghai' }
  const task = { id: 'once', prompt: 'check', cron: '', schedule, createdAt: 0 }
  expect(taskScheduleParts(task)).toEqual({ repeat: '仅一次', time: '2035-10-27 09:00' })
  const now = new Date('2035-10-26T00:00:00Z')
  expect(nextRunAt(task, now)).toEqual(new Date(schedule.runAt))
  expect(nextRunAt({ ...task, scheduleState: 'completed' }, now)).toBeNull()
  expect(nextRunAt({ ...task, enabled: false }, now)).toBeNull()
  expect(nextRunAt({ ...task, schedule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'America/New_York' }, nextRunAt: Date.parse('2035-10-26T13:00:00Z') }, now)).toEqual(new Date('2035-10-26T13:00:00Z'))
  // An older computer without an occurrence must not be guessed using the phone's timezone.
  expect(nextRunAt({ ...task, schedule: undefined, cron: '0 9 * * *' }, now)).toBeNull()
  const boundary = new Date('2035-10-26T23:00:00Z')
  expect(taskNextRunLabel(task, new Date(schedule.runAt), boundary)).toBe('今天 09:00')
  expect(latestRunLine(run({}), task, boundary).text.endsWith('下次今天 09:00')).toBe(true)
})

test('invalid structured clocks never label a phone-local or normalized occurrence as the next run', () => {
  const now = new Date('2035-10-26T23:00:00Z')
  const next = new Date('2036-03-01T01:30:00Z')
  const task = { id: 'invalid', prompt: 'check', cron: '0 9 * * *', createdAt: 0, nextRunAt: next.getTime() }
  for (const timeZone of [undefined as unknown as string, '', 'No/Such']) {
    for (const schedule of [
      { kind: 'once', runAt: next.toISOString(), timeZone },
      { kind: 'cron', expression: task.cron, timeZone },
    ] as const) {
      const invalid = { ...task, schedule }
      expect(taskScheduleParts(invalid)?.repeat).toContain('时区')
      expect(nextRunAt(invalid, now)).toBeNull()
      expect(taskNextRunLabel(invalid, next, now)).toBe('')
      expect(latestRunLine(run({}), invalid, now).text).not.toContain('下次')
    }
  }
  const schedule = { kind: 'once' as const, runAt: '2036-02-30T01:30:00Z', timeZone: 'UTC' }
  expect(taskScheduleParts({ ...task, schedule })?.time).toContain('日期')
  expect(nextRunAt({ ...task, schedule, nextRunAt: undefined }, now)).toBeNull()
  expect(nextRunAt({ ...task, nextRunAt: Number.MAX_VALUE }, now)).toBeNull()
})

test('only an unclaimed legacy one-time plan can supply its own next run', () => {
  const now = new Date('2035-10-26T23:00:00Z')
  const schedule = { kind: 'once' as const, runAt: '2035-10-27T09:00:00+08:00', timeZone: 'Asia/Shanghai' }
  const task = { id: 'once', prompt: 'check', cron: '', createdAt: 0, schedule }
  const lastFiredAt = '2035-10-26T22:00:00Z'
  expect(nextRunAt(task, now)).toEqual(new Date('2035-10-27T01:00:00Z'))
  expect(latestRunLine(run({}), task, now).text).toEndWith('下次今天 09:00')
  expect(nextRunAt({ ...task, lastFiredAt }, now)).toBeNull()
  expect(nextRunAt({ ...task, revision: 1 }, now)).toBeNull()
  expect(nextRunAt({ ...task, scheduleState: 'active' }, now)).toBeNull()
  const claimed = { ...task, revision: 2, scheduleState: 'active' as const, lastFiredAt }
  expect(nextRunAt(claimed, now)).toBeNull()
  expect(latestRunLine(run({}), claimed, now).text).not.toContain('下次')
  const nextRun = Date.parse('2035-10-27T02:00:00Z')
  expect(nextRunAt({ ...claimed, nextRunAt: nextRun }, now)).toEqual(new Date(nextRun))
  expect(nextRunAt({ ...claimed, scheduleState: 'paused', nextRunAt: nextRun }, now)).toBeNull()
  expect(nextRunAt({ ...claimed, nextRunAt: now.getTime() }, now)).toBeNull()
})

test('schedule deferral: the first one-shot waits until its exact due instant and keeps the time observed by the host', () => {
  const runAt = '2035-10-27T09:12:42.345+08:00'
  const original = new Date(runAt)
  const task = {
    id: 't', prompt: '检查', createdAt: 1, cron: '', revision: 3,
    schedule: { kind: 'once' as const, runAt, timeZone: 'Asia/Shanghai' },
    execution: { kind: 'session' as const, targetSessionId: 'chat' },
    nextRunAt: original.getTime(),
  }
  expect(nextRunAt(task, new Date(task.nextRunAt - 1))).toEqual(original)
  expect(nextRunAt(task, original)).toBeNull()
  expect(latestRunLine(undefined, task, original).text).toBe('等待调度')
  expect(taskNextRunLabel(task, original, original)).toBe('等待调度')

  const busy = { ...task, deferredReason: 'session_busy' as const }
  const now = new Date('2035-10-27T02:00:00Z')
  for (const text of [latestRunLine(undefined, busy, now).text, taskNextRunLabel(busy, original, now)]) {
    expect(text).toMatch(/会话.*忙.*顺延.*原定.*09:12/)
    expect(text).not.toContain('下次')
  }
  for (const snapshot of [
    { ...busy, nextRunAt: task.nextRunAt - 1 },
    { ...busy, schedule: { ...task.schedule, timeZone: 'No/Such' } },
    { ...busy, schedule: { ...task.schedule, runAt: 'bad-date' } },
    { ...busy, lastFiredAt: runAt, nextRunAt: undefined },
  ]) {
    expect(taskNextRunLabel(snapshot, null, now)).toBe('')
    expect(latestRunLine(undefined, snapshot, now).text).not.toMatch(/顺延|等待调度|下次/)
  }
})

test('schedule deferral: a busy occurrence takes precedence over history but never over a running or claimed task', () => {
  const now = at(23, 12)
  const task = {
    id: 't', prompt: '检查', createdAt: 1, cron: '0 * * * *', recurring: true,
    execution: { kind: 'session' as const, targetSessionId: 'chat' },
    nextRunAt: at(23, 11).getTime(), deferredReason: 'session_busy' as const,
  }
  expect(latestRunLine(run({}), task, now).text).toMatch(/原定.*11:00/)
  expect(latestRunLine(run({ status: 'running' }), task, now).text).toContain('正在执行')
  const lastFiredAt = at(23, 11).toISOString()
  for (const snapshot of [
    { ...task, enabled: false }, { ...task, scheduleState: 'paused' as const },
    { ...task, scheduleState: 'completed' as const }, { ...task, lastFiredAt },
    { ...task, nextRunAt: NaN }, { ...task, nextRunAt: task.nextRunAt + 0.5 },
    { ...task, nextRunAt: -Number.MAX_VALUE },
  ]) {
    expect(latestRunLine(undefined, snapshot, now).text).not.toMatch(/顺延|等待调度|下次/)
  }
})

test('schedule deferral: a due cron needs a busy session projection before showing a delay', () => {
  const due = {
    id: 't', prompt: '检查', createdAt: 1, cron: '*/5 * * * *', recurring: true,
    execution: { kind: 'session' as const, targetSessionId: 'chat' },
    schedule: { kind: 'cron' as const, expression: '*/5 * * * *', timeZone: 'Asia/Shanghai' },
    scheduleState: 'active' as const, revision: 2, nextRunAt: Date.parse('2026-10-23T00:35:00Z'),
  }
  const now = new Date('2026-10-23T01:00:00Z')
  const busy = { ...due, deferredReason: 'session_busy' as const }
  expect(latestRunLine(undefined, due, new Date(due.nextRunAt)).text).toBe('等待调度')
  expect(latestRunLine(undefined, due, now).text).toBe('等待调度')
  expect(latestRunLine(undefined, { ...busy, execution: { kind: 'new-session' } }, now).text).toBe('等待调度')
  for (const latest of [undefined, run({ startedAt: '2026-10-23T00:30:00Z' })]) {
    const line = latestRunLine(latest, busy, now)
    expect(line.tone).toBe('attn')
    expect(line.text).toMatch(/会话.*忙.*顺延.*原定.*08:35/)
    expect(line.text).not.toMatch(/下次|还没有执行记录/)
  }
  expect(nextRunAt(busy, now)).toBeNull()
  const future = { ...busy, nextRunAt: Date.parse('2026-10-23T01:05:00Z') }
  expect(latestRunLine(run({}), future, now).text).toContain('下次今天 09:05')
})

test('latest run per task keeps the newest start', () => {
  const latest = latestByTask([
    run({ id: 'a1', taskId: 'a', startedAt: at(21, 9).toISOString() }),
    run({ id: 'b1', taskId: 'b', startedAt: at(22, 9).toISOString() }),
    run({ id: 'a2', taskId: 'a', startedAt: at(23, 9).toISOString() }),
    run({ id: 'a0', taskId: 'a', startedAt: at(20, 9).toISOString() }),
  ])
  expect(latest.get('a')?.id).toBe('a2')
  expect(latest.get('b')?.id).toBe('b1')
  expect(latest.has('c')).toBe(false)
})
