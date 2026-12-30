import { expect, test } from 'bun:test'
import { applySchedulePreset, createScheduleInput, newScheduleDraft, scheduleDraftForTask, scheduleFromDraft, scheduleUpdate, type ScheduleCreateOptions } from './scheduleDraft'
import type { ScheduledTask } from './operations'

const now = Date.parse('2035-10-26T18:00:00Z')
const options: ScheduleCreateOptions = { name: '', prompt: '检查构建\n报告结果', execution: { kind: 'new-session' }, folderPath: '/fixture/project', runtime: { providerId: 'fixture', modelId: 'fast' }, useWorktree: false, notificationPolicy: 'none', channels: [] }

test('quick presets use the selected timezone and tomorrow crosses months safely', () => {
  const draft = newScheduleDraft('Asia/Shanghai', now)
  expect(scheduleFromDraft(applySchedulePreset(draft, 'halfHour', now), now)).toEqual({ kind: 'once', runAt: '2035-10-26T18:30:00.000Z', timeZone: 'Asia/Shanghai' })
  expect(applySchedulePreset(draft, 'tomorrow', now).runAt).toBe('2035-10-28T09:00')
  expect(applySchedulePreset(draft, 'tomorrow', Date.parse('2035-12-31T08:00Z')).runAt).toBe('2036-01-01T09:00')
  expect(scheduleFromDraft(applySchedulePreset(draft, 'workdays', now), now)).toEqual({ kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' })
})

test.each(['2026-11-01T05:45:00Z', '2026-11-01T06:15:00Z', '2026-04-04T14:45:00Z'])('half-hour preset preserves its instant across a DST overlap at %s', instant => {
  const at = Date.parse(instant)
  const zone = instant.startsWith('2026-04') ? 'Australia/Lord_Howe' : 'America/New_York'
  const draft = applySchedulePreset(newScheduleDraft(zone, at), 'halfHour', at)
  expect(scheduleFromDraft(draft, at)).toEqual({ kind: 'once', runAt: new Date(at + 30 * 60_000).toISOString(), timeZone: zone })
})

test('an unchanged one-time draft preserves seconds and the later side of a DST overlap', () => {
  const task: ScheduledTask = { id: 'overlap', prompt: 'check', cron: '', createdAt: 0, revision: 3, schedule: { kind: 'once', runAt: '2026-11-01T06:15:23Z', timeZone: 'America/New_York' } }
  const draft = scheduleDraftForTask(task)
  expect(scheduleFromDraft(draft, Date.parse('2026-11-01T05:45Z'))).toEqual(task.schedule!)
  expect(scheduleUpdate(draft, task, Date.parse('2026-11-01T05:45Z'))).toBeNull()
  // Editing either wall time or timezone must invalidate the preset's instant.
  const preset = applySchedulePreset(newScheduleDraft('UTC', now), 'halfHour', now)
  expect(scheduleFromDraft({ ...preset, runAt: '2035-10-27T09:00' }, now)).toEqual({ kind: 'once', runAt: '2035-10-27T09:00:00.000Z', timeZone: 'UTC' })
  expect(() => scheduleFromDraft({ ...preset, timeZone: 'Asia/Shanghai' }, now)).toThrow('未来')
})

test('a new quick choice replaces an old instant even when its repeated wall time is identical', () => {
  const at = Date.parse('2026-11-01T05:45:00Z')
  const task: ScheduledTask = { id: 'old-overlap', prompt: 'check', cron: '', createdAt: 0, revision: 3,
    schedule: { kind: 'once', runAt: '2026-11-01T05:15:23Z', timeZone: 'America/New_York' } }
  const draft = applySchedulePreset(scheduleDraftForTask(task), 'halfHour', at)
  expect(draft.runAt).toBe('2026-11-01T01:15')
  expect(scheduleFromDraft(draft, at, task.schedule)).toEqual({ kind: 'once', runAt: '2026-11-01T06:15:00.000Z', timeZone: 'America/New_York' })
  expect(scheduleUpdate(draft, task, at)).toEqual({ schedule: { kind: 'once', runAt: '2026-11-01T06:15:00.000Z', timeZone: 'America/New_York' }, recurring: false, expectedRevision: 3 })
})

test('following the native desktop runtime omits an explicit OAuth provider selection', () => {
  const input = createScheduleInput({ ...options, followDefaultRuntime: true, runtime: { providerId: null, modelId: 'native-api-model' } }, newScheduleDraft('UTC', now), now)
  expect(input.execution).toEqual({ kind: 'new-session' })
  expect(input).not.toHaveProperty('providerId')
  expect(input).not.toHaveProperty('model')
})

test('本机新会话绑定已配置的模型，默认项目省略路径，权限和通知不带入电脑设置', () => {
  const draft = newScheduleDraft('UTC', now)
  const local: ScheduleCreateOptions = {
    ...options, local: true, folderPath: '', followDefaultRuntime: true, useWorktree: true,
    notificationPolicy: 'all', channels: ['desktop', 'feishu'],
  }
  const input = createScheduleInput(local, draft, now)
  expect(input).toEqual({
    name: '检查构建', prompt: options.prompt, enabled: true,
    schedule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' },
    execution: { kind: 'new-session' }, providerId: 'fixture', model: 'fast', notificationPolicy: 'none',
  })
  expect(createScheduleInput({ ...local, folderPath: '/private/project/笔记' }, draft, now))
    .toEqual({ ...input, folderPath: '/private/project/笔记' })
  for (const runtime of [undefined, { providerId: null, modelId: 'fallback' }, { providerId: 'p', modelId: '' }])
    expect(() => createScheduleInput({ ...local, runtime }, draft, now)).toThrow('配置')
})

test('本机已有会话仅指定会话，忽略新会话的目录、模型和通知渠道', () => {
  const execution = { kind: 'session' as const, targetSessionId: 'existing' }
  const draft = applySchedulePreset(newScheduleDraft('UTC', now), 'halfHour', now)
  const input = createScheduleInput({ ...options, local: true, execution, notificationPolicy: 'all' }, draft, now)
  expect(input).toEqual({
    name: '检查构建', prompt: options.prompt, enabled: true, execution, notificationPolicy: 'none',
    schedule: { kind: 'once', runAt: '2035-10-26T18:30:00.000Z', timeZone: 'UTC' },
  })
})

test.each([
  ['*/15 * * * *', 'everyNMinutes'], ['30 */4 * * *', 'everyNHours'],
  ['5 9 * * *', 'daily'], ['0 8 * * 1-5', 'weekdays'],
  ['0 18 * * 1,3,5', 'specificDays'], ['0 9 28 * *', 'monthly'],
  ['0 9 1,15 * *', 'customCron'], ['0 9 * * 1-4', 'customCron'],
] as const)('desktop schedule %s survives a mobile edit', (expression, frequency) => {
  const task: ScheduledTask = { id: 'task', prompt: 'check', cron: '0 1 * * *', schedule: { kind: 'cron', expression, timeZone: 'America/New_York' }, createdAt: 0, revision: 3 }
  const draft = scheduleDraftForTask(task)
  expect(draft.frequency).toBe(frequency)
  expect(scheduleFromDraft(draft, now)).toEqual(task.schedule!)
  expect(scheduleUpdate(draft, task, now)).toBeNull()
  const update = scheduleUpdate({ ...draft, timeZone: 'Asia/Shanghai' }, task, now)
  expect(update).toEqual({ schedule: { kind: 'cron', expression, timeZone: 'Asia/Shanghai' }, cron: expression, recurring: true, expectedRevision: 3 })
})

test.each(['7', '1,7', '0,7', '07', '1,7,1'])('weekday %s keeps host-local matching separate from a zoned schedule', days => {
  const expression = '00 09 * * ' + days
  const task: ScheduledTask = { id: 'old', prompt: 'check', cron: expression, createdAt: 0, revision: 3 }
  const legacy = scheduleDraftForTask(task)
  expect(legacy).toMatchObject({ frequency: 'customCron', customCron: expression, legacy: true })
  expect(scheduleUpdate(legacy, task, now)).toBeNull()
  expect(scheduleUpdate({ ...legacy, customCron: '00 10 * * ' + days }, task, now)).toEqual({
    cron: '00 10 * * ' + days, expectedRevision: 3,
  })

  const schedule = { kind: 'cron' as const, expression, timeZone: 'Asia/Tokyo' }
  const zoned = { ...task, schedule, cron: '0 18 * * *' }
  const draft = scheduleDraftForTask(zoned)
  const selectedDays = days.includes('1') ? [1, 0] : [0]
  expect(draft).toMatchObject({ frequency: 'specificDays', selectedDays })
  expect(scheduleUpdate(draft, { ...zoned, name: 'Renamed' }, now)).toBeNull()
  const cron = days.includes('1') ? '30 10 * * 0,1' : '30 10 * * 0'
  expect(scheduleUpdate({ ...draft, time: '10:30' }, zoned, now)).toEqual({
    cron, schedule: { ...schedule, expression: cron }, recurring: true, expectedRevision: 3,
  })
})

test.each(['*/07 * * * *', '013 */05 * * *', '00 09 31 * *', '00 09 * * 7,1,0', '00 09  13 * 5', '0 9 * * 5-7', '0 9 * * 1-5/2'])(
  'retains the saved expression %s through re-open and edits to other fields', expression => {
    const schedule = { kind: 'cron' as const, expression, timeZone: 'UTC' }
    const task: ScheduledTask = { id: 'old', prompt: 'check', cron: '0 1 * * *', schedule, createdAt: 1, revision: 4 }
    const draft = scheduleDraftForTask(task)
    expect(scheduleUpdate(draft, task, now)).toBeNull()
    expect(scheduleFromDraft(draft, now, schedule)).toEqual(schedule)
    const update = scheduleUpdate({ ...draft, timeZone: 'Asia/Tokyo' }, task, now)
    expect(update).toEqual({ schedule: { ...schedule, timeZone: 'Asia/Tokyo' }, cron: expression, recurring: true, expectedRevision: 4 })
    const reopened = { ...task, ...update, revision: 5, name: 'Renamed' }
    expect(scheduleUpdate(scheduleDraftForTask(reopened), reopened, now)).toBeNull()
  }
)

test('single execution is sent using the same explicit schedule and execution target as desktop', () => {
  const draft = applySchedulePreset(newScheduleDraft('UTC', now), 'halfHour', now)
  const input = createScheduleInput(options, draft, now)
  expect(input).toMatchObject({ name: '检查构建', recurring: false, execution: { kind: 'new-session' }, folderPath: '/fixture/project', model: 'fast', providerId: 'fixture', permissionMode: 'bypassPermissions', schedule: { kind: 'once', runAt: '2035-10-26T18:30:00.000Z', timeZone: 'UTC' }, notificationPolicy: 'none', notification: { enabled: false, channels: [] } })
  expect(input).not.toHaveProperty('cron')
  const attached = createScheduleInput({ ...options, execution: { kind: 'session', targetSessionId: 'chat' }, notificationPolicy: 'failed', channels: ['desktop'] }, draft, now)
  expect(attached.execution).toEqual({ kind: 'session', targetSessionId: 'chat' })
  for (const key of ['folderPath', 'permissionMode', 'model', 'providerId', 'useWorktree']) expect(attached).not.toHaveProperty(key)
})

test('completed one-time edits preserve seconds without rearming, while changed times must be future', () => {
  const task: ScheduledTask = { id: 'once', prompt: 'check', cron: '', createdAt: 0, revision: 9, schedule: { kind: 'once', runAt: '2030-01-01T00:00:23Z', timeZone: 'UTC' } }
  const draft = scheduleDraftForTask(task)
  expect(scheduleUpdate(draft, task, now)).toBeNull()
  expect(() => scheduleUpdate({ ...draft, runAt: '2030-01-01T00:01' }, task, now)).toThrow('未来')
})

test('property order cannot rearm an unchanged recurring task', () => {
  const task: ScheduledTask = { id: 'cron', prompt: 'check', cron: '0 9 * * *', createdAt: 0, schedule: { timeZone: 'UTC', expression: '0 9 * * *', kind: 'cron' } }
  expect(scheduleUpdate(scheduleDraftForTask(task), task, now)).toBeNull()
  expect(() => applySchedulePreset({ ...newScheduleDraft('UTC', now), timeZone: 'invalid' }, 'tomorrow', now)).toThrow('时区')
})

test('structured snapshots with a missing or invalid zone never inherit the phone clock', () => {
  const task = { id: 'broken', prompt: 'check', cron: '00 09 * * 5,1', createdAt: 0, revision: 4 }
  for (const invalid of [undefined, null, ['UTC'], '', 'No/Such']) {
    const timeZone = invalid as string
    for (const schedule of [
      { kind: 'cron', expression: task.cron, timeZone },
      { kind: 'once', runAt: '2036-01-01T08:00:27.123Z', timeZone },
    ] as const) {
      const broken = { ...task, schedule }
      const draft = scheduleDraftForTask(broken)
      expect(() => scheduleUpdate(draft, broken, now)).toThrow('时区')
      expect(() => applySchedulePreset({ ...draft, timeZone }, 'tomorrow', now)).toThrow('时区')
      expect(() => scheduleFromDraft({ ...draft, timeZone }, now)).toThrow('时区')
      expect(draft.timeZone).toBe(typeof invalid === 'string' ? invalid : '')
      if (schedule.kind === 'once') expect(draft.runAt).toBe('')
      else expect(scheduleUpdate({ ...draft, timeZone: 'Etc/UTC' }, broken, now)).toEqual({
        schedule: { ...schedule, timeZone: 'Etc/UTC' }, cron: task.cron, recurring: true, expectedRevision: 4,
      })
    }
  }
})

test.each(['bad-date', '2036-02-30T03:00:00+05:30', '2036-01-31T24:00Z', '2036-03-10T09:00:00'])(
  'a malformed saved instant %s cannot anchor a one-time edit', runAt => {
    const task: ScheduledTask = { id: 'broken', prompt: 'check', cron: '', createdAt: 0,
      schedule: { kind: 'once', runAt, timeZone: 'UTC' } }
    const draft = scheduleDraftForTask(task)
    expect(() => scheduleUpdate(draft, task, now)).toThrow('日期')
    expect(() => scheduleUpdate({ ...draft, timeZone: 'Asia/Tokyo' }, task, now)).toThrow('日期')
    expect(draft.runAt).toBe('')
    expect(scheduleUpdate({ ...draft, runAt: '2036-02-29T03:00' }, task, now)).toEqual({
      schedule: { kind: 'once', runAt: '2036-02-29T03:00:00.000Z', timeZone: 'UTC' }, recurring: false,
    })
  }
)

test('an alias and a later overlap instant keep the original offset and milliseconds after reopening', () => {
  const schedule = { kind: 'once' as const, runAt: '2030-11-03T01:30:27.123-05:00', timeZone: 'US/Eastern' }
  const task = { id: 'once', prompt: 'check', cron: '', createdAt: 0, name: 'Renamed', schedule }
  const draft = scheduleDraftForTask(task)
  expect(draft.runAt).toBe('2030-11-03T01:30')
  expect(scheduleFromDraft(draft, Date.parse('2030-11-03T06:00Z'))).toEqual(schedule)
  expect(scheduleUpdate({ ...draft, runAtInstant: undefined }, task, now)).toBeNull()
})

test('legacy edits retain computer-local timing and one-shot recurrence until explicitly converted', () => {
  const task: ScheduledTask = { id: 'legacy', prompt: 'check', cron: '0 9 * * 5,1', createdAt: 0, recurring: false, revision: 3 }
  const draft = scheduleDraftForTask(task)
  expect(scheduleUpdate(draft, task, now)).toBeNull()
  expect(scheduleUpdate({ ...draft, time: '10:30' }, task, now)).toEqual({ cron: '30 10 * * 1,5', expectedRevision: 3 })
  expect(scheduleUpdate({ ...draft, legacy: false, timeZone: 'UTC' }, task, now)).toMatchObject({ schedule: { kind: 'cron', expression: '0 9 * * 1,5', timeZone: 'UTC' }, recurring: true })
  const scheduled = { ...task, schedule: { kind: 'cron' as const, expression: task.cron, timeZone: 'UTC' } }
  expect(scheduleUpdate(scheduleDraftForTask(scheduled), scheduled, now)).toBeNull()
})

test('validation rejects past, invalid calendar dates, DST gaps, invalid zones and unsupported cron', () => {
  const draft = newScheduleDraft('America/New_York', now)
  for (const runAt of ['2030-01-01T09:00', '2036-02-30T09:00', '2036-03-09T02:30']) expect(() => scheduleFromDraft({ ...draft, frequency: 'once', runAt }, now)).toThrow()
  expect(() => scheduleFromDraft({ ...draft, timeZone: 'Mars/Test' }, now)).toThrow('时区')
  expect(() => scheduleFromDraft({ ...draft, frequency: 'specificDays', selectedDays: [] }, now)).toThrow('一天')
  for (const customCron of ['*/0 * * * *', '0 24 * * *', '0 9 * * 5-1', '0/5 * * * *']) expect(() => scheduleFromDraft({ ...draft, frequency: 'customCron', customCron }, now)).toThrow()
  expect(() => createScheduleInput({ ...options, folderPath: '' }, draft, now)).toThrow('项目目录')
  expect(() => createScheduleInput({ ...options, notificationPolicy: 'all' }, draft, now)).toThrow('渠道')
})
