import { describe, expect, test } from 'bun:test'
import { parseCronExpression } from './cron.js'
import {
  buildCron, dateTimeInZone, hostClockNotes, isReviewBranch, isReviewCommit, isValidCron, parseCron,
  parseTaskCron, pendingTaskRun, phoneTaskBinding, taskIsActive, upcomingTaskRun, validScheduleInstant,
  taskRunNotificationAllowed, validScheduleTimeZone, zonedDateTimeToIso,
} from './taskSchedule.js'

test('scheduled notifications apply the same policy to success, failure, timeout and a skipped review', () => {
  const success = { status: 'completed', notificationDecision: 'silent' }
  const outcomes = [success, { status: 'failed' }, { status: 'timeout' }, { ...success, review: { outcome: 'skipped' } }]
  expect(outcomes.map(run => taskRunNotificationAllowed('all', run))).toEqual([true, true, true, false])
  expect(outcomes.map(run => taskRunNotificationAllowed('none', run))).toEqual([false, false, false, false])
  expect(outcomes.map(run => taskRunNotificationAllowed('failed', run))).toEqual([false, true, true, false])
  expect(outcomes.map(run => taskRunNotificationAllowed('important', run))).toEqual([false, true, true, false])
  expect(taskRunNotificationAllowed('important', { status: 'completed' })).toBe(true)
  expect(taskRunNotificationAllowed(undefined, success)).toBe(true)
})

test('desktop and mobile only project future, eligible occurrences from the same snapshot', () => {
  const schedule = { kind: 'once' as const, runAt: '2030-12-31T10:00:00Z', timeZone: 'UTC' }
  const at = Date.parse(schedule.runAt)
  expect(taskIsActive({})).toBe(true)
  expect(upcomingTaskRun({ schedule }, at - 1)).toBe(at)
  expect(upcomingTaskRun({ schedule }, at)).toBeNull()
  expect(upcomingTaskRun({ schedule, revision: 1 }, at - 1)).toBeNull()
  expect(upcomingTaskRun({ schedule, lastFiredAt: schedule.runAt }, at - 1)).toBeNull()
  expect(upcomingTaskRun({ schedule, scheduleState: 'active' }, at - 1)).toBeNull()
  expect(upcomingTaskRun({ schedule, revision: 1, nextRunAt: at }, at - 1)).toBe(at)
  expect(upcomingTaskRun({ nextRunAt: Infinity }, at)).toBeNull()
  expect(upcomingTaskRun({ nextRunAt: at }, -Infinity)).toBeNull()
  for (const state of [{ enabled: false }, { scheduleState: 'paused' }, { scheduleState: 'completed' }] as const) {
    expect(taskIsActive(state)).toBe(false)
    expect(upcomingTaskRun({ ...state, schedule, nextRunAt: at }, at - 1)).toBeNull()
  }
})

describe('schedule deferral', () => {
  const runAt = '2026-10-23T00:35:05.123Z'
  const at = Date.parse(runAt)
  const observed = {
    execution: { kind: 'session' as const, targetSessionId: 'chat' },
    schedule: { kind: 'once' as const, runAt, timeZone: 'Asia/Shanghai' },
    nextRunAt: at, deferredReason: 'session_busy' as const,
  }

  test('requires a due, unconsumed server projection and a bound session to report busy', () => {
    expect(pendingTaskRun([observed], at - 1)).toBeNull()
    expect(pendingTaskRun([observed], NaN)).toBeNull()
    expect(pendingTaskRun([observed], at)).toEqual({ kind: 'session_busy', at, timeZone: 'Asia/Shanghai' })
    expect(pendingTaskRun([{ ...observed, execution: { kind: 'new-session' } }], at)).toEqual({ kind: 'due' })
    expect(pendingTaskRun([{ ...observed, execution: { kind: 'session', targetSessionId: ' ' } }], at)).toEqual({ kind: 'due' })
    expect(pendingTaskRun([{ ...observed, execution: undefined }], at)).toEqual({ kind: 'due' })
    expect(pendingTaskRun([{ ...observed, schedule: undefined, deferredReason: undefined }], at)).toBeNull()
    expect(pendingTaskRun([{ ...observed, schedule: undefined }], at)).toEqual({ kind: 'session_busy', at })
    for (const state of [
      { enabled: false }, { scheduleState: 'paused' }, { scheduleState: 'completed' },
      { lastFiredAt: runAt }, { nextRunAt: at - 1 }, { nextRunAt: undefined },
      { schedule: { ...observed.schedule, timeZone: 'Mars/Orbit' } },
    ] as const) expect(pendingTaskRun([{ ...observed, ...state }], at)).toBeNull()
    for (const nextRunAt of [NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER, at - 0.5]) {
      expect(pendingTaskRun([{ ...observed, schedule: undefined, nextRunAt }], at)).toBeNull()
      expect(upcomingTaskRun({ nextRunAt }, at - 1)).toBeNull()
    }
  })

  test('a later busy task or an earlier unconfirmed due time cannot hide the oldest busy occurrence', () => {
    const due = {
      ...observed, nextRunAt: at - 60_000, deferredReason: undefined,
      schedule: { kind: 'cron' as const, expression: '* * * * *', timeZone: 'UTC' },
    }
    const later = { ...observed, nextRunAt: at + 60_000, schedule: undefined }
    expect(pendingTaskRun([due], at)).toEqual({ kind: 'due' })
    for (const tasks of [[due, later, observed], [observed, later, due]]) {
      expect(pendingTaskRun(tasks, later.nextRunAt)).toEqual({ kind: 'session_busy', at, timeZone: 'Asia/Shanghai' })
    }
  })
})

describe('schedule editor contract', () => {
  test('review input uses local branch names and full commit IDs only', () => {
    for (const branch of ['main', 'release/2.0', '修复/导出', 'feat/a+b']) expect(isReviewBranch(branch)).toBe(true)
    for (const branch of ['', 'HEAD', '@{-1}', '--all', 'main^2', 'a..b', 'main.lock', 'trunk/', 'a//b', '/topic', 'a b']) {
      expect(isReviewBranch(branch)).toBe(false)
    }
    for (const size of [40, 64]) expect(isReviewCommit('a'.repeat(size))).toBe(true)
    for (const ref of ['trunk', '0123456', 'g'.repeat(40), '0'.repeat(41)]) expect(isReviewCommit(ref)).toBe(false)
  })

  test('phone tasks inherit the target chat or bind an explicit model in a private project', () => {
    const runtime = { providerId: 'saved', modelId: 'fast' }
    const existing = { kind: 'session' as const, targetSessionId: 'existing' }
    expect(phoneTaskBinding(existing, '/other', runtime)).toEqual({ execution: existing, notificationPolicy: 'none' })
    const fresh = { kind: 'new-session' as const }
    expect(phoneTaskBinding(fresh, '', { ...runtime, providerId: null })).toBeNull()
    expect(phoneTaskBinding(fresh, '', { ...runtime, modelId: ' ' })).toBeNull()
    expect(phoneTaskBinding(fresh, '/project', runtime)).toEqual({
      execution: fresh, notificationPolicy: 'none', folderPath: '/project', providerId: 'saved', model: 'fast',
    })
  })

  test('round trips every repeat mode through the same expression used by the scheduler', () => {
    for (const expression of [
      '*/15 * * * *', '30 */4 * * *', '5 9 * * *', '5 9 * * 1-5',
      '0 18 * * 1,3,5', '30 8 28 * *', '0 9 29 2 *',
    ]) {
      const parsed = parseCron(expression)
      expect(buildCron(parsed.frequency, parsed.time, parsed), expression).toBe(expression)
      expect(isValidCron(expression), expression).toBe(true)
    }
    expect(parseCron('0 9 29 2 *').frequency).toBe('customCron')
  })

  test('building selected weekdays does not reorder the editor selection', () => {
    const parsed = parseCron('5 9 * * 5,1,3')
    expect(buildCron(parsed.frequency, parsed.time, parsed)).toBe('5 9 * * 1,3,5')
    expect(parsed.selectedDays).toEqual([5, 1, 3])
  })

  test('only zoned weekday pickers alias 7 to Sunday and host edits keep the original literal', () => {
    const expression = '0 9 * * 1,07,1'
    const host = parseTaskCron(expression, true)
    expect(host).toMatchObject({ frequency: 'customCron', selectedDays: [1] })
    expect(buildCron(host.frequency, host.time, host)).toBe(expression)
    expect(parseTaskCron('0 9 * * 7', true).selectedDays).toEqual([])
    expect(parseTaskCron('0 9 * * 0,7', true).selectedDays).toEqual([0])
    expect(parseTaskCron(expression)).toMatchObject({ frequency: 'specificDays', selectedDays: [1, 0] })
    expect(parseCron(expression).selectedDays).toEqual([1, 7, 1])
  })

  test('conversion notes explain only Sunday aliases actually selected by a list or stepped range', () => {
    const host = '0 9 * * 0-7/2'
    const zoned = { kind: 'cron' as const, timeZone: 'UTC', expression: host }
    expect(hostClockNotes(host, zoned)).toEqual(['rangeStep'])
    for (const day of ['7', '0,07', '5-7/2', '0-7/7', '1,7-7']) {
      const expression = '0 9 * * ' + day
      expect(hostClockNotes(expression, zoned)).toEqual(['hostSunday', 'rangeStep'])
      expect(hostClockNotes(host, { ...zoned, expression })).toEqual(['zonedSunday', 'rangeStep'])
    }
  })

  test('conversion notes distinguish host calendar steps, zoned steps and a fixed instant', () => {
    const host = '*/7 9 */2 */3 1-5'
    const once = { kind: 'once' as const, timeZone: 'UTC', runAt: '2099-12-01T12:00:00Z' }
    expect(hostClockNotes(host, once)).toEqual(['hostCalendarStep', 'zeroStep', 'dayIntersection'])
    expect(hostClockNotes('0 9 * * *', once)).toEqual([])
    expect(hostClockNotes(host, { kind: 'cron', timeZone: 'UTC', expression: host }))
      .toEqual(['hostCalendarStep', 'zonedCalendarStep', 'zeroStep', 'dayIntersection'])
  })

  test('client validation agrees with the runtime and preserves custom expressions for editing', () => {
    for (const expression of [
      '*/0 * * * *', '0 9 * * 5-1', '0/2 9 * * *', '0 9 * * 8',
      '0-30/10 9 * * *', '0 9 * * 5-7', '*/5,30 9 * * *',
    ]) {
      expect(isValidCron(expression), expression).toBe(parseCronExpression(expression) !== null)
      expect(buildCron('customCron', '09:00', { ...parseCron(''), customCron: ` ${expression} ` })).toBe(expression)
    }
    expect(parseCron('0 24 * * *')).toMatchObject({ frequency: 'customCron', customCron: '0 24 * * *' })
  })
})

describe('schedule wall times', () => {
  test('keeps damaged plans out of upcoming runs even when the server projected a time', () => {
    const once = { kind: 'once' as const, runAt: '2032-02-29T09:00:12.375+05:45', timeZone: 'Asia/Kathmandu' }
    const now = Date.parse('2030-01-01T00:00Z')
    for (const schedule of [
      { ...once, timeZone: '' },
      { ...once, timeZone: 'Mars/Orbit' },
      { ...once, runAt: '2030-02-29T09:00+05:45' },
      { ...once, runAt: '2032-02-29T09:00' },
      { kind: 'cron' as const, expression: '0 9 * * *', timeZone: 'Mars/Orbit' },
      { kind: 'cron' as const, expression: '0 25 * * *', timeZone: 'UTC' },
      JSON.parse('{"kind":"cron","timeZone":"UTC","expression":{}}'),
    ]) {
      expect(upcomingTaskRun({ schedule }, now)).toBeNull()
      expect(upcomingTaskRun({ schedule, nextRunAt: Date.parse(once.runAt) }, now)).toBeNull()
      expect(pendingTaskRun([{ schedule, nextRunAt: Date.parse(once.runAt) }], Date.parse(once.runAt))).toBeNull()
    }
    expect(upcomingTaskRun({ schedule: once }, now)).toBe(Date.parse(once.runAt))
    const missingZone = JSON.parse('{"runAt":"2032-02-29T09:00Z"}')
    expect(dateTimeInZone(missingZone.runAt, missingZone.timeZone)).toBe('')
    expect(zonedDateTimeToIso('2032-02-29T09:00', missingZone.timeZone)).toBeNull()
  })

  test('checks the written day before applying the offset and accepts saved time zone aliases', () => {
    for (const zone of [undefined, null, ['UTC'], '', 'Mars/Orbit']) expect(validScheduleTimeZone(zone)).toBe(false)
    for (const zone of ['UTC', 'Asia/Kathmandu', 'US/Eastern']) expect(validScheduleTimeZone(zone)).toBe(true)
    for (const instant of [
      undefined, ['2030-04-01T10:00Z'], '2030-02-30T00:10+14:00', '2030-04-31T00:00Z',
      '2030-03-01T24:00Z', '2030-04-01', '2030-04-01T10:00', '2030-04-01T10:00:60Z',
    ]) expect(validScheduleInstant(instant)).toBe(false)
    expect(validScheduleInstant('2032-02-29T00:10+14:00')).toBe(true)
    expect(validScheduleInstant('2030-11-03T01:30:34.567-05:00')).toBe(true)
  })

  test('converts the selected timezone independently of the client or host zone', () => {
    expect(zonedDateTimeToIso('2030-10-26T09:00', 'Asia/Shanghai')).toBe('2030-10-26T01:00:00.000Z')
    expect(dateTimeInZone('2030-10-26T01:00:00.000Z', 'Asia/Shanghai')).toBe('2030-10-26T09:00')
    expect(zonedDateTimeToIso('2030-10-26T09:00', 'Asia/Kathmandu')).toBe('2030-10-26T03:15:00.000Z')
    expect(zonedDateTimeToIso('2030-10-26T23:00', 'America/Los_Angeles')).toBe('2030-10-27T06:00:00.000Z')
  })

  test('rejects impossible calendar times, nonexistent DST wall times and invalid zones', () => {
    for (const value of ['2030-02-30T09:00', '2030-13-01T09:00', '2030-10-26T25:00', '2030-10-26', '']) {
      expect(zonedDateTimeToIso(value, 'UTC'), value).toBeNull()
    }
    expect(zonedDateTimeToIso('2030-03-10T02:30', 'America/New_York')).toBeNull()
    expect(zonedDateTimeToIso('2030-10-26T09:00', 'invalid')).toBeNull()
    expect(dateTimeInZone('not-a-date', 'Asia/Shanghai')).toBe('')
  })
})
