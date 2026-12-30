import { describe, expect, it } from 'vitest'
import {
  dateTimeInZone, describeTaskSchedule, oneTimeRunClaimed, parseScheduledTaskResult,
  sameTaskTiming, taskIsAttached, zonedDateTimeToIso,
} from './scheduledTask'
import { translate } from '@/i18n'
import type { CronTask } from '@/types/task'

const task: CronTask = { id: 'task-1', name: 'Check build', prompt: 'Check build', cron: '0 9 * * *', enabled: true, createdAt: 1 }

it('labels broken plans without using the local clock, normalizing dates or showing a stale cron mirror', () => {
  const t = translate.bind(null, 'en')
  const cron = { kind: 'cron' as const, expression: '60 9 * * *', timeZone: 'UTC' }
  const once = { kind: 'once' as const, runAt: '2030-02-30T09:00Z', timeZone: 'UTC' }
  expect(describeTaskSchedule({ ...task, schedule: cron }, t)).toBe('Invalid cron expression')
  expect(describeTaskSchedule({ ...task, schedule: { ...cron, timeZone: '' } }, t)).toBe('Invalid time zone')
  const missingZone = JSON.parse(JSON.stringify({ ...task, schedule: { ...once, timeZone: undefined } }))
  expect(describeTaskSchedule(missingZone, t)).toBe('Invalid time zone')
  expect(describeTaskSchedule({ ...task, schedule: once }, t)).toBe('Invalid date')
  expect(describeTaskSchedule({ ...task, schedule: { ...once, timeZone: 'Mars/Orbit' } }, t)).toBe('Invalid time zone')
})

describe('legacy one-time schedules', () => {
  const t = translate.bind(null, 'en')
  const legacy = { id: 'old', prompt: 'Check', createdAt: 0, cron: '0 9 * * *' }

  it('shows one occurrence without promising a repeating clock', () => {
    expect(describeTaskSchedule(legacy, t)).toBe('Once · 09:00')
    expect(describeTaskSchedule({ ...legacy, recurring: false, cron: '5 8 * * 1-5' }, t)).toBe('Once · Weekdays (Mon–Fri) · 08:05')
    expect(describeTaskSchedule({ ...legacy, cron: '0 9 * * 0,2' }, t)).toBe('Once · Sun, Tue · 09:00')
    for (const cron of ['0 9 * * 7', '0 9 * * 0,7', '0 9 * * 5-7', '00 09 * * 07', '10 */3 * * *', '0 9 15 * *', '5/2 * * * *']) {
      expect(describeTaskSchedule({ ...legacy, cron }, t)).toBe('Once · ' + cron)
    }
    expect(legacy).not.toHaveProperty('recurring')
  })

  it('preserves partial records, explicit repeats and structured Sunday rules', () => {
    for (const patch of [{ id: '' }, { createdAt: undefined }, { createdAt: NaN }, { prompt: undefined }, { recurring: true }]) {
      expect(describeTaskSchedule({ ...legacy, ...patch }, t)).toBe('Runs daily at 09:00')
    }
    const cron = '0 9 * * 0,7'
    expect(describeTaskSchedule({ ...legacy, cron, recurring: true }, t)).toBe('Custom: ' + cron)
    const schedule = { kind: 'cron' as const, expression: cron, timeZone: 'UTC' }
    expect(describeTaskSchedule({ ...legacy, schedule, recurring: false }, t)).toBe('Runs every Sun at 09:00 · UTC')
  })
})

describe('one-shot cron snapshots', () => {
  const t = translate.bind(null, 'en')
  const schedule = { kind: 'cron' as const, expression: '0 9 * * 7,0,2', timeZone: 'Asia/Tokyo' }
  const summary = { id: 'summary', cron: '0 18 * * *', schedule, cronRunsOnce: true as const }

  it('uses the execution clock and the literal top-level projection even in a partial receipt', () => {
    expect(describeTaskSchedule(summary, t)).toBe('Once · Sun, Tue · 09:00 · Asia/Tokyo')
    expect(describeTaskSchedule({ ...summary, schedule: undefined }, t)).toBe('Once · 18:00')
    expect(describeTaskSchedule({ ...summary, schedule: { ...schedule, timeZone: '' } }, t)).toBe('Invalid time zone')
    for (const cronRunsOnce of [undefined, false, 'true', 1, {}]) {
      const old = JSON.parse(JSON.stringify({ ...summary, schedule: { ...schedule, cronRunsOnce: true }, cronRunsOnce }))
      expect(describeTaskSchedule(old, t)).toBe('Runs every Sun, Tue at 09:00 · Asia/Tokyo')
    }
  })

  it('uses the projected clock for edit conflicts and ignores a stale mirror and run progress', () => {
    const saved = { ...task, ...summary, scheduleAnchorAt: 123 }
    expect(sameTaskTiming(saved, {
      ...saved, cron: schedule.expression, recurring: true, schedule: { ...schedule }, lastFiredAt: '2031-01-01T00:00Z',
    })).toBe(true)
    for (const patch of [
      { cronRunsOnce: undefined }, { scheduleAnchorAt: 124 }, { schedule: undefined },
      { schedule: { ...schedule, timeZone: 'UTC' } }, { schedule: { ...schedule, expression: task.cron } },
    ]) expect(sameTaskTiming(saved, { ...saved, ...patch })).toBe(false)
  })

  it('only attributes a launch to the current plan from its anchor or creation time', () => {
    const lastFiredAt = '2031-01-01T00:00:00Z'
    const fired = Date.parse(lastFiredAt)
    const claimed = { ...task, ...summary, lastFiredAt, createdAt: fired }
    expect(oneTimeRunClaimed(claimed)).toBe(true)
    expect(oneTimeRunClaimed({ ...claimed, createdAt: fired + 1 })).toBe(false)
    expect(oneTimeRunClaimed({ ...claimed, scheduleAnchorAt: fired + 1 })).toBe(false)
    expect(oneTimeRunClaimed({ ...claimed, nextRunAt: fired + 1 })).toBe(false)
    expect(oneTimeRunClaimed({ ...claimed, cronRunsOnce: undefined, recurring: false })).toBe(false)
  })
})

it('compares the original host clock separately from a zoned plan or a fixed instant', () => {
  const host = { ...task, cron: '0 9 * * 7' }
  expect(sameTaskTiming(host, { ...host, recurring: false })).toBe(true)
  expect(sameTaskTiming(host, { ...host, cron: '0 9 * * 0' })).toBe(false)
  const schedule = { kind: 'once' as const, runAt: '2031-01-01T01:00:00.123+01:00', timeZone: 'UTC' }
  const once = { ...task, schedule }
  expect(sameTaskTiming(once, { ...once, schedule: { ...schedule, runAt: '2031-01-01T00:00:00.123Z' } })).toBe(true)
  expect(sameTaskTiming(once, { ...once, schedule: { ...schedule, runAt: '2031-01-01T00:00:00.124Z' } })).toBe(false)
  expect(sameTaskTiming(once, { ...once, schedule: { ...schedule, timeZone: 'Asia/Tokyo' } })).toBe(false)
})

it('describes Sunday aliases only for clocks that support them', () => {
  const cron = '0 9 * * 5-7'
  const t = translate.bind(null, 'en')
  expect(describeTaskSchedule({ cron }, t)).toBe('Custom: ' + cron)
  const schedule = { kind: 'cron' as const, timeZone: 'UTC', expression: cron }
  expect(describeTaskSchedule({ cron: '0 18 * * *', schedule }, t)).toMatch(/Sun.*09:00.*UTC/)
})
const result = { schemaVersion: 1, kind: 'scheduled_task', operation: 'created', taskId: task.id, task }

describe('scheduled task protocol', () => {
  it('accepts successful named tool JSON and rejects text, errors, wrong versions and mismatched IDs', () => {
    expect(parseScheduledTaskResult('ScheduledTask', JSON.stringify(result))).toEqual(result)
    expect(parseScheduledTaskResult('ScheduledTask', [{ type: 'text', text: JSON.stringify(result) }])).toEqual(result)
    expect(parseScheduledTaskResult('Bash', result)).toBeNull()
    expect(parseScheduledTaskResult('ScheduledTask', result, true)).toBeNull()
    expect(parseScheduledTaskResult('ScheduledTask', 'Task created')).toBeNull()
    expect(parseScheduledTaskResult('ScheduledTask', { ...result, schemaVersion: 2 })).toBeNull()
    expect(parseScheduledTaskResult('ScheduledTask', { ...result, taskId: 'other' })).toBeNull()
  })

  it('reads missing cron mirrors from recorded task JSON and single text blocks without rewriting history', () => {
    const once = { kind: 'once', runAt: '2024-02-29T09:15:34.123+08:00', timeZone: 'Asia/Shanghai' }
    const old = { ...task, cron: undefined, schedule: once, scheduleState: 'completed', extra: 'preserved' }
    const body = JSON.stringify({ ...result, operation: 'viewed', task: old })
    const block = Object.freeze([Object.freeze({ type: 'text', text: body })])
    for (const content of [body, block]) {
      expect(parseScheduledTaskResult('ScheduledTask', content)).toEqual({
        ...result, operation: 'viewed', task: { ...old, cron: '' },
      })
    }
    expect(block[0]?.text).toBe(body)
    const schedule = { kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'Asia/Tokyo' }
    const summary = { id: 'other', schedule, promptPreview: 'Short' }
    const conflict = { ...task, id: 'conflict', schedule, cron: '0 18 * * *' }
    const list = { schemaVersion: 1, kind: 'scheduled_task_list', totalCount: 5, tasks: [old, summary, task, conflict] }
    expect(parseScheduledTaskResult('ScheduledTask', JSON.stringify(list))).toEqual({
      ...list, tasks: [{ ...old, cron: '' }, { ...summary, cron: schedule.expression }, task, conflict],
    })
    const single = { ...result, task: { ...task, schedule, cron: undefined } }
    expect(parseScheduledTaskResult('ScheduledTask', JSON.stringify(single))).toEqual({
      ...single, task: { ...single.task, cron: schedule.expression },
    })
  })

  it('keeps unverified tool metadata and disguised envelopes out of the historical fallback', () => {
    const schedule = { kind: 'once', runAt: '2031-01-01T09:00Z', timeZone: 'UTC' }
    const raw = { ...result, task: { id: task.id, prompt: task.prompt, schedule } }
    const body = JSON.stringify(raw)
    expect(parseScheduledTaskResult('Bash', body)).toBeNull()
    expect(parseScheduledTaskResult('ScheduledTask', body, true)).toBeNull()
    for (const content of [
      raw, { schemaVersion: 1, kind: 'scheduled_task_list', tasks: [raw.task] },
      JSON.stringify(body), [{ type: 'image', text: body }], [{ type: 'text', text: raw }],
      [{ type: 'text', text: body }, { type: 'text', text: body }],
      ...[{ schemaVersion: 2 }, { operation: ['viewed'] }, { taskId: 'other' }, { task: JSON.stringify(raw.task) }]
        .map(change => JSON.stringify({ ...raw, ...change })),
    ]) expect(parseScheduledTaskResult('ScheduledTask', content)).toBeNull()
  })

  it('only projects raw historical snapshots for successful, matching calls', () => {
    const schedule = { kind: 'cron', expression: '0 9 * * 1', timeZone: 'UTC' }
    const raw = { ...result, task: { id: task.id, prompt: task.prompt, schedule } }
    expect(parseScheduledTaskResult('ScheduledTask', raw, false, 'history')).toEqual({
      ...raw, task: { ...raw.task, cron: schedule.expression },
    })
    expect(parseScheduledTaskResult('Bash', raw, false, 'history')).toBeNull()
    expect(parseScheduledTaskResult('ScheduledTask', raw, true, 'history')).toBeNull()
    expect(parseScheduledTaskResult('ScheduledTask', { ...raw, taskId: 'wrong' }, false, 'history')).toBeNull()
    expect(parseScheduledTaskResult('ScheduledTask', [{ type: 'image', text: JSON.stringify(raw) }], false, 'history')).toBeNull()
    expect(raw.task).not.toHaveProperty('cron')
  })

  it('rejects incomplete or invalid plans and mixed lists containing a malformed entry', () => {
    const once = { kind: 'once', runAt: '2031-01-01T09:00:00Z', timeZone: 'UTC' }
    const cron = { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' }
    const old = { id: task.id, prompt: task.prompt, schedule: once }
    const list = { schemaVersion: 1, kind: 'scheduled_task_list', tasks: [task, { ...old, id: 'other' }] }
    for (const schedule of [
      undefined, null, JSON.stringify(once), [once], { ...once, kind: 'future' }, { ...once, expression: cron.expression },
      { ...once, timeZone: '' }, { ...once, runAt: '2031-02-29T09:00:00Z' }, { ...once, runAt: '2031-01-01T09:00' },
      { ...once, runAt: 'now' }, { ...cron, timeZone: 'Invalid/Zone' }, { ...cron, expression: '61 9 * * *' },
      { ...cron, expression: undefined }, { ...cron, expression: {} },
    ]) {
      const bad = { ...old, schedule }
      expect(parseScheduledTaskResult('ScheduledTask', JSON.stringify({ ...result, task: bad }))).toBeNull()
      expect(parseScheduledTaskResult('ScheduledTask', JSON.stringify({ ...list, tasks: [task, { ...bad, id: 'other' }] }))).toBeNull()
    }
    for (const change of [{ cron: null }, { cron: 0 }, { enabled: 'true' }, { name: {} }, { prompt: [] }]) {
      expect(parseScheduledTaskResult('ScheduledTask', JSON.stringify({ ...result, task: { ...old, ...change } }))).toBeNull()
    }
    expect(parseScheduledTaskResult('ScheduledTask', JSON.stringify({ ...list, totalCount: {} }))).toBeNull()
    expect(parseScheduledTaskResult('ScheduledTask', JSON.stringify({ ...list, tasks: [{ ...old, promptPreview: {} }] }))).toBeNull()
  })

  it('does not confuse run sessions with a live task attachment', () => {
    expect(taskIsAttached(task, 'session-1')).toBe(false)
    const attached = { ...task, execution: { kind: 'session' as const, targetSessionId: 'session-1' } }
    expect(taskIsAttached(attached, 'session-1')).toBe(true)
    expect(taskIsAttached({ ...attached, enabled: false }, 'session-1')).toBe(true)
    expect(taskIsAttached({ ...attached, scheduleState: 'completed' }, 'session-1')).toBe(false)
  })

  it('keeps run results distinct and rejects malformed session IDs', () => {
    const runs = { schemaVersion: 1, kind: 'scheduled_task_runs', runs: [{ id: 'run', taskId: 'task', status: 'completed', sessionId: 'session' }] }
    expect(parseScheduledTaskResult('ScheduledTask', runs)).toEqual(runs)
    expect(parseScheduledTaskResult('ScheduledTask', { ...runs, runs: [{ ...runs.runs[0], sessionId: {} }] })).toBeNull()
  })
})

describe('scheduled task time zones', () => {
  it('round trips the requested zone independently of the computer zone', () => {
    expect(zonedDateTimeToIso('2030-10-26T09:00', 'Asia/Shanghai')).toBe('2030-10-26T01:00:00.000Z')
    expect(dateTimeInZone('2030-10-26T01:00:00.000Z', 'Asia/Shanghai')).toBe('2030-10-26T09:00')
  })

  it('rejects invalid zones, dates and nonexistent spring-forward times', () => {
    expect(zonedDateTimeToIso('2030-10-26T09:00', 'invalid')).toBeNull()
    expect(zonedDateTimeToIso('2030-02-30T09:00', 'UTC')).toBeNull()
    expect(zonedDateTimeToIso('2030-03-10T02:30', 'America/New_York')).toBeNull()
  })
})
