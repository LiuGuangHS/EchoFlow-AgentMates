import { describe, expect, test } from 'bun:test'
import { parseCronExpression } from './cron.js'
import { buildCron, dateTimeInZone, isReviewBranch, isReviewCommit, isValidCron, parseCron, phoneTaskBinding, taskIsActive, upcomingTaskRun, zonedDateTimeToIso } from './taskSchedule.js'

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
  for (const state of [{ enabled: false }, { scheduleState: 'paused' }, { scheduleState: 'completed' }] as const) {
    expect(taskIsActive(state)).toBe(false)
    expect(upcomingTaskRun({ ...state, schedule, nextRunAt: at }, at - 1)).toBeNull()
  }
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
