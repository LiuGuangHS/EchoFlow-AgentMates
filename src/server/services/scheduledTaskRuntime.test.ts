import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { CronService, type CronTask } from './cronService.js'
import { CronScheduler, shouldNotifyScheduledRun, type TaskRun } from './cronScheduler.js'
import { setScheduledSessionTaskExecutor, withScheduledTaskExecution, type ScheduledSessionTaskExecutor } from './scheduledTaskExecution.js'
import { nextScheduledTime, validateTaskSchedule } from './scheduledTaskSchedule.js'
import { claimScheduledTaskReceipt, finishScheduledTaskReceipt, readScheduledTaskReceipts, scheduledTaskReceiptsDir } from './scheduledTaskReceipts.js'
import { ensurePersistentStorageUpgraded, resetPersistentStorageMigrationsForTests } from './persistentStorageMigrations.js'
import { powerActivityClock } from './powerActivityClock.js'
import { deleteEnvWithLegacy, readLegacyProductEnv } from '../../shared/brandCompatibility.js'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import { handleScheduledTasksApi } from '../api/scheduled-tasks.js'
import * as receipts from './scheduledTaskReceipts.js'

let directory: string
let service: CronService
let scheduler: CronScheduler
let dispose: (() => void) | undefined
const previousConfig = process.env.CLAUDE_CONFIG_DIR
const previousIndex = readLegacyProductEnv('LOCAL_INDEX')
const originalReadFile = fs.readFile.bind(fs)
const originalWriteFile = fs.writeFile.bind(fs)
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'scheduled-session-test-'))
  process.env.CLAUDE_CONFIG_DIR = directory
  process.env.ECHOFLOW_LOCAL_INDEX = 'off'
  service = new CronService()
  scheduler = new CronScheduler(service)
})
afterEach(async () => {
  scheduler.stop()
  await migrationMaintenance.drain()
  dispose?.()
  dispose = undefined
  resetPersistentStorageMigrationsForTests()
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  if (previousIndex === undefined) deleteEnvWithLegacy(process.env, 'LOCAL_INDEX')
  else process.env.ECHOFLOW_LOCAL_INDEX = previousIndex
  await fs.rm(directory, { recursive: true, force: true })
})
function install(executor: ScheduledSessionTaskExecutor) { dispose = setScheduledSessionTaskExecutor(executor) }

async function restart() {
  const next = new CronScheduler(new CronService())
  next.start()
  try {
    await migrationMaintenance.drain()
  } finally {
    await next.stopAndWait()
    await migrationMaintenance.drain()
  }
}

async function runDetails(runId: string) {
  const url = new URL('http://localhost/api/scheduled-tasks/runs/' + runId)
  const response = await handleScheduledTasksApi(new Request(url), url, url.pathname.split('/').filter(Boolean))
  expect(response.status).toBe(200)
  return (await response.json() as { run: TaskRun }).run
}

async function reminderTask() {
  return service.createTask({
    prompt: 'private action', name: 'Original action',
    schedule: { kind: 'once', runAt: '2099-01-01T01:00:00Z', timeZone: 'UTC' },
    execution: { kind: 'session', targetSessionId: 'fixture' },
    notification: { enabled: true, channels: ['telegram', 'feishu', 'telegram'] },
  })
}

async function interruptAfterResult(created: Awaited<ReturnType<typeof reminderTask>>) {
  const persist = receipts.finishScheduledTaskReceipt
  const finish = spyOn(receipts, 'finishScheduledTaskReceipt').mockImplementationOnce(async (...args) => {
    await persist(...args)
    throw new Error('fixture: exit after result')
  })
  try {
    await expect(scheduler.executeTask(created)).rejects.toThrow('fixture: exit after result')
  } finally {
    finish.mockRestore()
  }
}

async function task() {
  return service.createTask({
    name: 'Fixture reminder', prompt: 'Check fixture', permissionMode: 'ask',
    schedule: { kind: 'once', runAt: '2099-01-01T01:00:00Z', timeZone: 'Asia/Shanghai' },
    execution: { kind: 'session', targetSessionId: 'fixture-session' },
  })
}
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) { if (await check()) return; await Bun.sleep(2) }
  throw new Error('Timed out waiting for fixture')
}
function gateFirstRunLogRead() {
  let enter!: () => void
  let release!: () => void
  let gated = false
  let readCount = 0
  const entered = new Promise<void>(resolve => { enter = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const read = spyOn(fs, 'readFile').mockImplementation(async (...args: any[]) => {
    if (String(args[0]).endsWith('scheduled_tasks_log.json')) readCount++
    const result = await (originalReadFile as any)(...args)
    if (!gated && String(args[0]).endsWith('scheduled_tasks_log.json')) {
      gated = true
      enter()
      await gate
    }
    return result as never
  })
  return { entered, release, readCount: () => readCount, restore: () => read.mockRestore() }
}

test('power ownership spans scheduled admission and receipt/history finalization', async () => {
  let admit!: () => void
  let persist!: () => void
  let bookkeeping = false
  const admission = new Promise<void>(resolve => { admit = resolve })
  const persistence = new Promise<void>(resolve => { persist = resolve })
  const originalUpdate = service.updateTask.bind(service)
  const update = spyOn(service, 'updateTask').mockImplementation(async (...args) => {
    bookkeeping = true
    await persistence
    return originalUpdate(...args)
  })
  install({ canStart: async () => { await admission; return true }, execute: async () => ({ status: 'completed' }) })
  const input = await task()
  const baseline = powerActivityClock.read(false)
  const running = scheduler.executeTask(input)
  try {
    expect(scheduler.hasActiveWork()).toBe(true)
    expect(powerActivityClock.read(false).scheduledCompletionSequence).toBe(baseline.scheduledCompletionSequence)
    admit()
    await until(async () => bookkeeping)
    expect(scheduler.hasActiveWork()).toBe(true)
    expect(powerActivityClock.read(false).scheduledCompletionSequence).toBe(baseline.scheduledCompletionSequence)
    persist()
    expect((await running).status).toBe('completed')
    await until(async () => !scheduler.hasActiveWork())
    expect(powerActivityClock.read(false).scheduledCompletionSequence).toBe(baseline.scheduledCompletionSequence + 1)
  } finally {
    admit(); persist()
    await running
    update.mockRestore()
  }
})

test.each(['failed', 'timeout'] as const)('scheduled %s terminal state changes revision without arming completion', async status => {
  install({ canStart: async () => true, execute: async () => ({ status }) })
  const baseline = powerActivityClock.read(false)
  await scheduler.executeTask(await task())
  await until(async () => !scheduler.hasActiveWork())
  const final = powerActivityClock.read(false)
  expect(final.revision).toBeGreaterThan(baseline.revision)
  expect(final.scheduledCompletionSequence).toBe(baseline.scheduledCompletionSequence)
})

describe('scheduled task persistence', () => {
  test('creates idempotently, rejects changed retries and stale edits without elevating permissions', async () => {
    const input = { prompt: 'Fixture', schedule: { kind: 'once' as const, runAt: '2099-01-01T00:00:00Z', timeZone: 'UTC' }, execution: { kind: 'session' as const, targetSessionId: 'fixture' }, permissionMode: 'ask' }
    const options = { sourceSessionId: 'caller', requestId: 'request-1' }
    const a = await service.createTask(input, options)
    const b = await service.createTask(input, options)
    expect(b.id).toBe(a.id)
    expect((await service.listTasks())).toHaveLength(1)
    expect(b.permissionMode).toBe('ask')
    expect(b.nextRunAt).toBe(Date.parse(input.schedule.runAt))
    await expect(service.createTask({ ...input, prompt: 'Different' }, options)).rejects.toThrow('different task input')
    const edited = await service.updateTask(a.id, { name: 'Edited' }, { expectedRevision: 1 })
    expect(edited.revision).toBe(2)
    expect(edited.permissionMode).toBe('ask')
    await expect(service.updateTask(a.id, { name: 'Stale' }, { expectedRevision: 1 })).rejects.toThrow('changed')
    await expect(service.deleteTask(a.id, { expectedRevision: 1 })).rejects.toThrow('changed')
  })

  test('migration preserves old independent tasks and unknown fields, with a backup', async () => {
    const original = { futureRoot: { keep: true }, tasks: [{ id: 'old', cron: '0 9 * * *', prompt: 'old fixture', createdAt: 1, recurring: true, future: 'keep' }] }
    const file = path.join(directory, 'scheduled_tasks.json')
    await fs.writeFile(file, JSON.stringify(original))
    resetPersistentStorageMigrationsForTests()
    const report = await ensurePersistentStorageUpgraded()
    expect(report.failures).toEqual([])
    expect(report.migratedEntries).toContain('scheduled_tasks.json')
    const migrated = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(migrated).toMatchObject({ schemaVersion: 1, futureRoot: { keep: true }, tasks: [{ revision: 1, future: 'keep' }] })
    expect(migrated.tasks[0].execution).toBeUndefined()
    expect(migrated.tasks[0].schedule).toBeUndefined()
    expect((await fs.readdir(directory)).some(name => name.startsWith('scheduled_tasks.json.bak-before-migration'))).toBe(true)
    await service.updateTask('old', { name: 'new' })
    expect(JSON.parse(await fs.readFile(file, 'utf8')).futureRoot).toEqual({ keep: true })
    expect((await service.getTask('old'))?.permissionMode).toBe('bypassPermissions')
  })

  test('malformed task migration preserves the original bytes', async () => {
    const file = path.join(directory, 'scheduled_tasks.json')
    await fs.writeFile(file, '{unfinished')
    resetPersistentStorageMigrationsForTests()
    expect((await ensurePersistentStorageUpgraded()).failures).toHaveLength(1)
    expect(await fs.readFile(file, 'utf8')).toBe('{unfinished')
  })

  test.each([
    Buffer.from('{"schemaVersion":2,"tasks":{"next":true}}'),
    Buffer.from('{"schemaVersion":1,"tasks":null,"keep":true}'),
    Buffer.concat([Buffer.from('{"tasks":[],"keep":"'), Buffer.from([0xff]), Buffer.from('"}')]),
  ])('cannot replace an unrecognized task file with a new reminder (%#)', async original => {
    const file = path.join(directory, 'scheduled_tasks.json')
    await fs.writeFile(file, original)
    const report = await ensurePersistentStorageUpgraded()
    expect(report.failures).toHaveLength(1)
    await expect(task()).rejects.toThrow(/read scheduled tasks/)
    expect(await fs.readFile(file)).toEqual(original)
  })

  test('upgrades a PowerShell task document and preserves its byte-exact backup', async () => {
    const file = path.join(directory, 'scheduled_tasks.json')
    const original = Buffer.from('\uFEFF{"tasks":[],"extension":true}')
    await fs.writeFile(file, original)
    expect((await ensurePersistentStorageUpgraded()).failures).toEqual([])
    const backup = (await fs.readdir(directory)).find(name => name.startsWith('scheduled_tasks.json.bak-'))
    expect(await fs.readFile(path.join(directory, backup!))).toEqual(original)
    await task()
    expect(JSON.parse(await fs.readFile(file, 'utf8')).extension).toBe(true)
  })

  test('future or malformed task schema is never rewritten or consumed', async () => {
    const file = path.join(directory, 'scheduled_tasks.json')
    const original = JSON.stringify({
      schemaVersion: 2,
      futureRoot: { keep: true },
      tasks: [{ id: 'future', prompt: 'preserve me' }],
    })
    await fs.writeFile(file, original)
    resetPersistentStorageMigrationsForTests()

    expect((await ensurePersistentStorageUpgraded()).failures).toEqual([
      expect.stringContaining('scheduled_tasks.json: Unsupported scheduled task storage version'),
    ])
    expect(await fs.readFile(file, 'utf8')).toBe(original)
    await expect(service.listTasks()).rejects.toThrow('Unsupported scheduled task storage version')
    expect(await fs.readFile(file, 'utf8')).toBe(original)

    const malformed = JSON.stringify({ schemaVersion: -1, tasks: [] })
    await fs.writeFile(file, malformed)
    resetPersistentStorageMigrationsForTests()
    expect((await ensurePersistentStorageUpgraded()).failures).toEqual([
      expect.stringContaining('scheduled_tasks.json: Unsupported scheduled task storage version'),
    ])
    expect(await fs.readFile(file, 'utf8')).toBe(malformed)
    await expect(service.listTasks()).rejects.toThrow('Unsupported scheduled task storage version')
  })
})

describe('schedule instants', () => {
  test('requires valid timezone and unambiguous one-time instant', () => {
    expect(() => validateTaskSchedule({ kind: 'once', runAt: '2099-01-01T09:00:00', timeZone: 'Asia/Shanghai' })).toThrow('offset')
    expect(() => validateTaskSchedule({ kind: 'cron', expression: '0 9 * * *', timeZone: 'Mars/Test' })).toThrow('timeZone')
  })
  test('uses the task timezone regardless of host timezone and preserves the year for once', () => {
    expect(nextScheduledTime({ kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Shanghai' }, Date.parse('2026-10-25T02:00:00Z'))).toBe(Date.parse('2026-10-26T01:00:00Z'))
    expect(nextScheduledTime({ kind: 'once', runAt: '2099-01-01T09:00:00+08:00', timeZone: 'Asia/Shanghai' }, 0)).toBe(Date.parse('2099-01-01T01:00:00Z'))
  })
  test('skips a nonexistent DST local time and finds the second overlap occurrence', () => {
    expect(nextScheduledTime({ kind: 'cron', expression: '30 2 * * *', timeZone: 'America/New_York' }, Date.parse('2026-03-08T05:00:00Z'))).toBe(Date.parse('2026-03-09T06:30:00Z'))
    expect(nextScheduledTime({ kind: 'cron', expression: '30 1 * * *', timeZone: 'America/New_York' }, Date.parse('2026-11-01T05:30:00Z'))).toBe(Date.parse('2026-11-01T06:30:00Z'))
  })
})

describe('session occurrence order', () => {
  const nine = Date.parse('2031-01-05T09:00:00Z')
  const execution = { kind: 'session' as const, targetSessionId: 'shared' }
  const everyMinute = { kind: 'cron' as const, expression: '* * * * *', timeZone: 'UTC' }
  // January 5 is a Sunday. Zoned day steps start at 1 and 7 aliases Sunday.
  const sunday = { kind: 'cron' as const, expression: '0 17 */2 * 7', timeZone: 'Asia/Shanghai' }
  const scanAt = (minute: number) => nine + minute * 60_000 + 17_000
  const file = () => path.join(directory, 'scheduled_tasks.json')
  const deliveries: { prompt: string; scheduledFor: string }[] = []

  beforeEach(() => {
    setSystemTime(nine - 60_000)
    deliveries.length = 0
    install({ canStart: async () => true, execute: async input => {
      if (!await input.canSend()) throw new Error('Unexpected refusal')
      deliveries.push({ prompt: input.task.prompt, scheduledFor: input.scheduledFor })
      return { status: 'completed' }
    } })
  })
  afterEach(() => { setSystemTime() })

  async function scan(minute: number) {
    setSystemTime(scanAt(minute))
    await scheduler.tick()
    await migrationMaintenance.drain()
  }

  test.each(['both zoned', 'legacy first', 'legacy second'])('an older occurrence gets the next idle turn after restart (%s)', async variant => {
    const host = new Date(nine)
    const fixed = `${host.getMinutes()} ${host.getHours()} * * ${host.getDay()}`
    const schedule = variant === 'both zoned' ? { ...everyMinute, expression: '0 9 * * *' } : sunday
    await service.createTask({
      prompt: 'A', execution, recurring: true,
      ...(variant === 'legacy first' ? { cron: '* * * * *' } : { schedule: everyMinute }),
    })
    const second = await service.createTask({
      prompt: 'B', execution, recurring: true,
      ...(variant === 'legacy second' ? { cron: fixed } : { schedule }),
    })
    await scan(0)
    expect(await service.getTask(second.id)).toMatchObject({ nextRunAt: nine, deferredReason: 'session_busy' })
    await scheduler.stopAndWait()
    scheduler = new CronScheduler(new CronService())
    for (let minute = 1; minute <= 4; minute++) await scan(minute)
    expect(deliveries.map(item => item.prompt)).toEqual(['A', 'B', 'A', 'A', 'A'])
    expect(deliveries[1]?.scheduledFor).toBe(new Date(nine).toISOString())
    expect(deliveries[2]?.scheduledFor).toBe(new Date(nine + 60_000).toISOString())
    expect(await scheduler.getTaskRuns(second.id)).toHaveLength(1)
  })

  test('a fresh host minute precedes a later one-shot in that minute, which runs once', async () => {
    const runAt = new Date(nine + 5_123).toISOString()
    const once = await service.createTask({ prompt: 'once', execution, schedule: { kind: 'once', runAt, timeZone: 'UTC' } })
    await service.createTask({ prompt: 'host', execution, recurring: true, cron: '* * * * *' })
    await scan(0)
    await scan(1)
    await scan(2)
    expect(deliveries.map(item => item.prompt)).toEqual(['host', 'once', 'host'])
    expect(deliveries[1]?.scheduledFor).toBe(runAt)
    expect(await service.getTask(once.id)).toMatchObject({ enabled: false, scheduleState: 'completed' })
  })

  test('an overdue zoned occurrence outranks a fresh match before either has a busy record', async () => {
    await service.createTask({ prompt: 'fresh', execution, recurring: true, cron: '* * * * *' })
    await service.createTask({ prompt: 'catch-up', execution, schedule: sunday })
    await scan(4)
    expect(deliveries).toEqual([{ prompt: 'catch-up', scheduledFor: new Date(nine).toISOString() }])
  })

  test('a competing target lease defers mixed rules without consuming an occurrence', async () => {
    await service.createTask({ prompt: 'fresh', execution, recurring: true, cron: '* * * * *' })
    await service.createTask({ prompt: 'waiting', execution, schedule: sunday })
    // Move the clock before taking the lease so the holder never appears stale.
    setSystemTime(scanAt(2))
    await withScheduledTaskExecution(scheduledTaskReceiptsDir(), { id: 'peer', execution }, async () => {
      await scan(2)
      expect(deliveries).toEqual([])
      expect(await readScheduledTaskReceipts()).toEqual([])
    })
    await scan(3)
    await scan(4)
    expect(deliveries).toEqual([
      { prompt: 'waiting', scheduledFor: new Date(nine).toISOString() },
      { prompt: 'fresh', scheduledFor: new Date(nine + 120_000).toISOString() },
    ])
  })

  test.each([0, 1, 2])('isolates a numeric cron at position %i and preserves it on neighbor writes', async position => {
    const original = { id: 'broken', cron: 42, createdAt: Date.now(), prompt: 'bad', extension: { keep: true } }
    const tasks: unknown[] = ['left', 'right'].map(id => ({
      id, prompt: id, cron: '* * * * *', createdAt: Date.now(), recurring: true,
      execution: { kind: 'session', targetSessionId: id },
    }))
    tasks.splice(position, 0, original)
    await fs.writeFile(file(), JSON.stringify({ tasks, extra: 'keep' }))
    expect((await ensurePersistentStorageUpgraded()).failures).toEqual([])
    await scan(0)
    expect(deliveries.map(item => item.prompt).sort()).toEqual(['left', 'right'])
    const saved = JSON.parse(await fs.readFile(file(), 'utf8'))
    expect(saved.extra).toBe('keep')
    expect(saved.tasks[position]).toEqual(original)
    expect((await readScheduledTaskReceipts()).map(item => item.taskId).sort()).toEqual(['left', 'right'])
  })

  test('upgrades a legacy row without a schedule but never runs it or a damaged neighbor', async () => {
    const legacy = { id: 'old', extension: { keep: true } }
    const damaged = { id: 'broken', cron: 42 }
    await fs.writeFile(file(), JSON.stringify({ tasks: [legacy, damaged] }))
    expect((await ensurePersistentStorageUpgraded()).failures).toEqual([])
    await scan(0)
    expect(deliveries).toEqual([])
    expect(JSON.parse(await fs.readFile(file(), 'utf8')).tasks).toEqual([{ ...legacy, revision: 1 }, damaged])
  })

  test('a malformed legacy rule cannot claim a stored wait on a healthy target', async () => {
    const bad = {
      id: 'broken', revision: 1, execution, prompt: 'bad', cron: 42, createdAt: Date.now(),
      deferredScheduledFor: { at: nine, revision: 1, targetSessionId: execution.targetSessionId, cron: 42 },
    }
    await fs.writeFile(file(), JSON.stringify({ schemaVersion: 1, tasks: [bad] }))
    await service.createTask({ prompt: 'healthy', execution, schedule: everyMinute })
    await scan(0)
    expect(deliveries.map(item => item.prompt)).toEqual(['healthy'])
    expect(JSON.parse(await fs.readFile(file(), 'utf8')).tasks[0]).toEqual(bad)
  })
})

describe('observed schedule deferral', () => {
  const noon = new Date(2026, 0, 7, 12).getTime()
  const execution = { kind: 'session' as const, targetSessionId: 'shared' }
  const legacy = { execution, prompt: 'Check fixture', cron: '0,2 12 * * *', recurring: true }
  beforeEach(() => { setSystemTime(noon - 60_000) })
  afterEach(() => { setSystemTime() })

  async function tick(minute: number) {
    setSystemTime(noon + minute * 60_000 + 17_000)
    await scheduler.tick()
    await migrationMaintenance.drain()
  }

  async function listed() {
    const url = new URL('http://localhost/api/scheduled-tasks')
    const response = await handleScheduledTasksApi(new Request(url), url, ['api', 'scheduled-tasks'])
    expect(response.status).toBe(200)
    const { tasks } = await response.json() as { tasks: CronTask[] }
    return tasks[0]!
  }

  test.each(['legacy', 'once', 'cron'] as const)('%s reports only an automatically observed busy occurrence across restart', async kind => {
    const at = kind === 'once' ? noon + 5_123 : noon
    const file = path.join(directory, 'scheduled_tasks.json')
    if (kind === 'legacy') {
      await fs.writeFile(file, JSON.stringify({
        extra: 'keep', tasks: [{ ...legacy, id: 'original', createdAt: Date.now(), extension: 42 }],
      }))
    } else {
      await service.createTask({
        execution, prompt: legacy.prompt,
        schedule: kind === 'once'
          ? { kind, runAt: new Date(at).toISOString(), timeZone: 'UTC' }
          : { kind, expression: '* * * * *', timeZone: 'UTC' },
      })
    }
    let busy = true
    const runs: string[] = []
    install({ canStart: async () => !busy, execute: async input => {
      runs.push(input.scheduledFor)
      return { status: 'completed' }
    } })
    setSystemTime(noon + 17_000)
    const due = await listed()
    expect(due).not.toHaveProperty('deferredReason')
    expect(due.nextRunAt).toBe(kind === 'legacy' ? undefined : at)
    const url = new URL('http://localhost/api/scheduled-tasks/' + due.id + '/run')
    const refused = await handleScheduledTasksApi(new Request(url, { method: 'POST' }), url, url.pathname.slice(1).split('/'))
    expect(refused.status).toBe(409)
    expect(await listed()).toEqual(due)
    await tick(0)
    const rename = spyOn(fs, 'rename')
    try {
      await tick(2)
      expect(rename.mock.calls.some(([, to]) => String(to) === file)).toBe(false)
    } finally {
      rename.mockRestore()
    }
    await scheduler.stopAndWait()
    scheduler = new CronScheduler(new CronService())
    const waiting = await listed()
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
    expect(await scheduler.getTaskRuns(due.id)).toHaveLength(0)
    busy = false
    await tick(3)
    expect(runs).toEqual([new Date(at).toISOString()])
    expect(waiting).toEqual({ ...due, nextRunAt: at, deferredReason: 'session_busy' })
    const after = await listed()
    expect(after).not.toHaveProperty('deferredReason')
    expect(after.nextRunAt).toBe(kind === 'cron' ? noon + 240_000 : undefined)
    expect(after.scheduleState).toBe(kind === 'once' ? 'completed' : 'active')
    if (kind === 'legacy') {
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({ extra: 'keep', tasks: [{ extension: 42 }] })
    }
  })

  test('a stale wait preserved by an older editor cannot take the session from a current wait', async () => {
    const waiting = {
      ...legacy, id: 'current', revision: 1, createdAt: noon - 60_000,
      deferredScheduledFor: { at: noon, revision: 1, cron: legacy.cron, targetSessionId: execution.targetSessionId },
    }
    // An older editor echoed the public fields and kept the previous revision's private wait.
    const edited = { ...waiting, id: 'edited', revision: 2, nextRunAt: noon, deferredReason: 'session_busy' }
    const file = path.join(directory, 'scheduled_tasks.json')
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 1, tasks: [edited, waiting] }))
    const deliveries: { id: string; scheduledFor: string }[] = []
    install({ canStart: async () => true, execute: async ({ task, scheduledFor }) => {
      deliveries.push({ id: task.id, scheduledFor })
      return { status: 'completed' }
    } })

    setSystemTime(noon + 60_000)
    const restored = await service.getTask(edited.id)
    await tick(1)
    expect(deliveries).toEqual([{ id: waiting.id, scheduledFor: new Date(noon).toISOString() }])
    expect(restored).toMatchObject({ revision: 2 })
    expect(restored?.nextRunAt).toBeUndefined()
    expect(restored).not.toHaveProperty('deferredReason')
  })

  test('a fresh match yields to the earlier waiting plan on the same session', async () => {
    const repeating = await service.createTask({ ...legacy, cron: '* * * * *' })
    const once = await service.createTask({ ...legacy, recurring: false })
    const runs: string[] = []
    install({ canStart: async () => true, execute: async input => {
      runs.push(input.task.id)
      return { status: 'completed' }
    } })
    await tick(0)
    await tick(1)
    await tick(2)
    expect(runs).toEqual([repeating.id, once.id, repeating.id])
    expect((await service.getTask(once.id))?.enabled).toBe(false)
  })

  test('a tick during the startup busy write can deliver the next occurrence after claim recovery', async () => {
    setSystemTime(noon - 120_000)
    const created = await service.createTask({
      execution, prompt: legacy.prompt, schedule: { kind: 'cron', expression: '* * * * *', timeZone: 'UTC' },
    })
    const previous = new Date(noon - 60_000).toISOString()
    await claimScheduledTaskReceipt({
      version: 1, taskId: created.id, taskRevision: 1, runId: 'interrupted', ownerPid: 2147483647,
      occurrenceId: created.id + ':1:' + previous, scheduledFor: previous, claimedAt: previous, state: 'claimed',
    })
    const delivered: string[] = []
    let busy = true
    install({ canStart: async () => !busy, execute: async input => {
      delivered.push(input.scheduledFor)
      return { status: 'completed', output: 'next occurrence' }
    } })
    const writing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const persist = service.deferSessionRun.bind(service)
    const blocked = spyOn(service, 'deferSessionRun').mockImplementationOnce(async (...args) => {
      writing.resolve()
      await release.promise
      await persist(...args)
    })
    try {
      setSystemTime(noon + 17_000)
      scheduler.start()
      await writing.promise
      expect(await service.getTask(created.id)).toMatchObject({ lastFiredAt: previous, nextRunAt: noon })
      busy = false
      await scheduler.tick()
      expect(delivered).toEqual([])
      release.resolve()
      await migrationMaintenance.drain()
      expect(delivered).toEqual([new Date(noon).toISOString()])
      expect(await service.getTask(created.id)).not.toHaveProperty('deferredReason')
      expect(await scheduler.getTaskRuns(created.id)).toHaveLength(2)
    } finally {
      release.resolve()
      blocked.mockRestore()
      await scheduler.stopAndWait()
    }
  })

  test('a stale busy observation cannot follow a rebind or survive manual admission', async () => {
    const created = await service.createTask(legacy)
    let busy = true
    install({ canStart: async () => !busy, execute: async input => {
      if (!await input.canSend()) throw new Error('Delivery refused')
      return { status: 'completed' }
    } })
    const stale = await service.listTasks()
    const replacement = await service.updateTask(created.id, { execution: { kind: 'session', targetSessionId: 'other' } })
    const late = spyOn(service, 'listTasks').mockResolvedValueOnce(stale)
    try {
      await tick(0)
    } finally {
      late.mockRestore()
    }
    expect(await listed()).not.toHaveProperty('deferredReason')
    await tick(0)
    await service.updateLastFired(created.id, new Date(noon - 1_000).toISOString(), { expectedRevision: 2 })
    expect(await listed()).toMatchObject({ revision: 2, deferredReason: 'session_busy', nextRunAt: noon })
    busy = false
    await scheduler.startManualTask(replacement)
    expect(await listed()).not.toHaveProperty('deferredReason')
    await migrationMaintenance.drain()
    await tick(3)
    expect(await scheduler.getTaskRuns(created.id)).toHaveLength(1)
  })

  test('caller-supplied projections and wait records cannot manufacture an offline run', async () => {
    const forged = {
      nextRunAt: noon, deferredReason: 'session_busy' as const, cronRunsOnce: true, scheduleState: 'completed' as const,
      deferredScheduledFor: { at: noon, targetSessionId: execution.targetSessionId, cron: legacy.cron, revision: 1 },
    }
    const first = await service.createTask({ ...legacy, ...forged })
    const second = await service.createTask(legacy)
    const edit = { ...forged, name: 'Edited', deferredScheduledFor: { ...forged.deferredScheduledFor, revision: 2 } }
    await service.updateTask(second.id, edit)
    const stored = JSON.parse(await fs.readFile(path.join(directory, 'scheduled_tasks.json'), 'utf8'))
    for (const item of stored.tasks) {
      expect(item).not.toHaveProperty('cronRunsOnce')
      expect(item).not.toHaveProperty('scheduleState')
      expect(item).not.toHaveProperty('nextRunAt')
      expect(item).not.toHaveProperty('deferredScheduledFor')
      expect(item).not.toHaveProperty('deferredReason')
    }
    install({ canStart: async () => true, execute: async () => ({ status: 'completed' }) })
    await tick(3)
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
    for (const id of [first.id, second.id]) {
      const saved = await service.getTask(id)
      expect(saved).not.toHaveProperty('deferredReason')
      expect(saved).not.toHaveProperty('deferredScheduledFor')
      expect(saved?.nextRunAt).toBeUndefined()
    }
  })

  test('a stopped manual admission restores an observed wait until the user pauses the plan', async () => {
    const created = await service.createTask(legacy)
    let busy = true
    install({ canStart: async () => !busy, execute: async input => {
      await input.canSend()
      return { status: 'failed' }
    } })
    await tick(0)
    busy = false
    const admit = service.admitManualRun.bind(service)
    const stop = spyOn(service, 'admitManualRun').mockImplementationOnce(async (...args) => {
      const result = await admit(...args)
      scheduler.stop()
      return result
    })
    try {
      await expect(scheduler.startManualTask(created)).rejects.toMatchObject({ statusCode: 503 })
    } finally {
      stop.mockRestore()
    }
    expect(await listed()).toMatchObject({ revision: 1, nextRunAt: noon, deferredReason: 'session_busy' })
    await service.updateTask(created.id, { enabled: false }, { expectedRevision: 1 })
    expect(await listed()).not.toHaveProperty('deferredReason')
    await service.updateTask(created.id, { enabled: true })
    await tick(3)
    expect(await scheduler.getTaskRuns(created.id)).toHaveLength(1)
  })
})

describe('session execution', () => {
  test.each([
    ['00 09 * * 5,3,3', '0 9 * * 3,5'],
    ['0 09 * * 1-5', '0 9 * * 1,2,3,4,5'],
  ])('an echoed legacy one-shot %s cannot rearm an admitted run', async (cron, echo) => {
    setSystemTime(new Date('2031-01-01T08:00:00Z'))
    const saved = {
      id: 'old', cron, createdAt: 1, prompt: 'Check', lastFiredAt: new Date().toISOString(),
      execution: { kind: 'session', targetSessionId: 'fixture' },
    }
    let deliveries = 0
    install({ canStart: async () => true, execute: async () => {
      deliveries++
      return { status: 'completed' }
    } })
    try {
      await fs.writeFile(path.join(directory, 'scheduled_tasks.json'), JSON.stringify({ tasks: [saved] }))
      const renamed = await service.updateTask(saved.id, { name: 'Renamed', cron: echo })
      setSystemTime(new Date('2031-01-01T09:00:00Z'))
      await scheduler.tick()
      await migrationMaintenance.drain()
      expect(deliveries).toBe(0)
      expect(renamed.scheduleAnchorAt).toBeUndefined()
      expect(renamed.cron).toBe(cron)
      await scheduler.executeTask(renamed)
      expect(deliveries).toBe(1)
      expect((await service.getTask(saved.id))?.enabled).toBe(false)
    } finally {
      await migrationMaintenance.drain()
      setSystemTime()
    }
  })

  test.each([
    ['0 9 * * 7', '0 9 * * 0'],
    ['0 9 */2 * *', '0 9 1-31/2 * *'],
    ['0 9 * */2 *', '0 9 * 1-12/2 *'],
  ])('a distinct host clock edit from %s to %s still rearms a one-shot', async (cron, changed) => {
    const task = await service.createTask({ cron, prompt: 'Check', execution: { kind: 'new-session' } })
    const moved = await service.updateTask(task.id, { cron: changed })
    expect(moved.cron).toBe(changed)
    expect(moved.scheduleAnchorAt).toBeGreaterThanOrEqual(task.createdAt)
  })

  test.each(['legacy', 'zoned'])('an admitted %s session cron cannot replay if the pause write is lost', async kind => {
    setSystemTime(new Date('2031-01-01T08:00:00Z'))
    const due = new Date('2031-01-01T09:00:00Z')
    const cron = kind === 'zoned' ? '0 9 * * *' : `${due.getMinutes()} ${due.getHours()} * * *`
    const saved = {
      id: 'one-shot', createdAt: Date.now(), cron, prompt: 'Check', enabled: true,
      execution: { kind: 'session', targetSessionId: 'fixture' },
      ...(kind === 'zoned' ? { schedule: { kind: 'cron', expression: cron, timeZone: 'UTC' }, recurring: false } : {}),
    }
    const calls: string[] = []
    const other = new CronScheduler(new CronService())
    const completion = spyOn(service, 'updateTask').mockRejectedValueOnce(new Error('fixture: pause write lost'))
    install({ canStart: async () => true, execute: async input => {
      calls.push(input.runId)
      return { status: 'completed' }
    } })
    try {
      await fs.writeFile(path.join(directory, 'scheduled_tasks.json'), JSON.stringify({ tasks: [saved] }))
      const snapshot = await service.getTask(saved.id)
      await expect(scheduler.executeTask(snapshot!)).rejects.toThrow('pause write lost')
      expect(await service.getTask(saved.id)).toMatchObject({ enabled: true, lastFiredAt: '2031-01-01T08:00:00.000Z' })
      expect((await scheduler.getTaskRuns(saved.id)).map(run => run.status)).toEqual(['completed'])
      setSystemTime(new Date('2031-01-01T09:00:00Z'))
      await other.tick()
      await migrationMaintenance.drain()
      expect(calls).toHaveLength(1)
      await scheduler.tick()
      await migrationMaintenance.drain()
      expect(await service.getTask(saved.id)).toMatchObject({ enabled: false, scheduleState: 'paused' })
      expect(calls).toHaveLength(1)
    } finally {
      completion.mockRestore()
      other.stop()
      await migrationMaintenance.drain()
      setSystemTime()
    }
  })

  test('resuming a legacy session cron and running it in the same millisecond consumes the new occurrence', async () => {
    setSystemTime(new Date('2031-01-01T08:00:00Z'))
    const created = await service.createTask({
      cron: '* * * * *', prompt: 'Check', recurring: false, execution: { kind: 'new-session' },
    })
    let deliveries = 0
    install({ canStart: async () => true, execute: async () => {
      deliveries++
      return { status: 'completed' }
    } })
    const other = new CronScheduler(new CronService())
    const update = spyOn(service, 'updateTask')
    try {
      await scheduler.executeTask(created)
      const resumed = await service.updateTask(created.id, { enabled: true })
      update.mockRejectedValueOnce(new Error('fixture: pause write lost'))
      await expect(scheduler.executeTask(resumed)).rejects.toThrow('pause write lost')
      setSystemTime(new Date('2031-01-01T09:00:00Z'))
      await other.tick()
      await migrationMaintenance.drain()
      expect(deliveries).toBe(2)
      const history = await other.getTaskRuns(created.id)
      expect(history).toHaveLength(2)
      expect(history.every(run => run.completedAt! >= run.startedAt)).toBe(true)
    } finally {
      update.mockRestore()
      other.stop()
      await migrationMaintenance.drain()
      setSystemTime()
    }
  })

  test('a deliberate legacy session replan survives the previous run even on a coarse clock', async () => {
    setSystemTime(new Date('2031-01-01T08:00:00Z'))
    const created = await service.createTask({
      cron: '0 9 * * *', prompt: 'Check', enabled: true, recurring: false,
      execution: { kind: 'session', targetSessionId: 'fixture' },
    })
    let calls = 0
    install({ canStart: async () => true, execute: async () => {
      if (++calls === 1) await service.updateTask(created.id, { cron: '* * * * *' })
      return { status: 'completed' }
    } })
    try {
      const first = await scheduler.executeTask(created)
      expect(first.status).toBe('completed')
      const updated = await service.getTask(created.id)
      expect(updated?.scheduleAnchorAt).toBeGreaterThan(Date.parse(first.startedAt))
      expect(updated?.enabled).toBe(true)
      setSystemTime(new Date('2031-01-01T09:15:00Z'))
      await scheduler.tick()
      await migrationMaintenance.drain()
      expect(calls).toBe(2)
      expect((await service.getTask(created.id))?.enabled).toBe(false)
    } finally {
      await migrationMaintenance.drain()
      setSystemTime()
    }
  })

  test.each([undefined, false])('a stored one-shot cron reports the same count the scheduler delivers (recurring=%s)', async recurring => {
    const file = path.join(directory, 'scheduled_tasks.json')
    const schedule = { kind: 'cron' as const, expression: '0 9 * * *', timeZone: 'UTC' }
    const saved = {
      id: 'mirror', prompt: 'Check', createdAt: Date.parse('2031-01-01T00:00:00Z'),
      execution: { kind: 'session', targetSessionId: 'fixture' }, cron: '0 18 * * *', schedule, recurring,
    }
    const calls: string[] = []
    const pending = Promise.withResolvers<void>()
    install({ canStart: async () => true, execute: async input => {
      calls.push(input.scheduledFor)
      await pending.promise
      return { status: 'completed' }
    } })
    try {
      await fs.writeFile(file, JSON.stringify({ tasks: [saved] }))
      const renamed = await service.updateTask(saved.id, { name: 'Renamed' })
      expect(renamed).toMatchObject({ cronRunsOnce: true, nextRunAt: Date.parse('2031-01-01T09:00:00Z') })
      setSystemTime(new Date('2031-01-01T09:00:00Z'))
      await scheduler.tick()
      await until(async () => calls.length === 1)
      const started = await service.getTask(saved.id)
      expect(started?.lastFiredAt).toBe('2031-01-01T09:00:00.000Z')
      expect(started?.nextRunAt).toBeUndefined()
      pending.resolve()
      await migrationMaintenance.drain()
      expect(await service.getTask(saved.id)).toMatchObject({ scheduleState: 'paused', cronRunsOnce: true })
      setSystemTime(new Date('2031-01-02T09:00:00Z'))
      await scheduler.tick()
      await migrationMaintenance.drain()
      expect(calls).toEqual(['2031-01-01T09:00:00.000Z'])
      const stored = JSON.parse(await fs.readFile(file, 'utf8')).tasks[0]
      expect(stored).not.toHaveProperty('cronRunsOnce')
      expect(stored.recurring).toBe(recurring)
      const rearmed = await service.updateTask(saved.id, { enabled: true })
      expect(rearmed).toMatchObject({ cronRunsOnce: true, nextRunAt: Date.parse('2031-01-03T09:00:00Z') })
      const moved = await service.updateTask(saved.id, { schedule: { ...schedule, expression: '15 9 * * *' } })
      expect(moved.recurring).toBe(true)
      expect(moved.cronRunsOnce).toBeUndefined()
    } finally {
      pending.resolve()
      await migrationMaintenance.drain()
      setSystemTime()
    }
  })

  test('a sparse task created years earlier fires at successive leap-day occurrences', async () => {
    try {
      setSystemTime(new Date('2026-10-26T00:00:00Z'))
      const created = await service.createTask({
        prompt: 'Leap-day fixture',
        schedule: { kind: 'cron', expression: '0 9 29 2 *', timeZone: 'UTC' },
        execution: { kind: 'session', targetSessionId: 'fixture-session' },
      })
      let calls = 0
      install({ canStart: async () => true, execute: async () => {
        calls++
        return { status: 'completed', sessionId: 'fixture-session', output: 'Done' }
      } })
      expect(created.nextRunAt).toBe(Date.parse('2028-02-29T09:00:00Z'))
      setSystemTime(new Date('2028-02-29T09:00:00Z'))
      await scheduler.tick()
      await migrationMaintenance.drain()
      expect(calls).toBe(1)
      expect((await service.getTask(created.id))?.nextRunAt).toBe(Date.parse('2032-02-29T09:00:00Z'))
      setSystemTime(new Date('2032-02-29T09:00:00Z'))
      await scheduler.tick()
      await migrationMaintenance.drain()
      expect(calls).toBe(2)
      expect(await scheduler.getTaskRuns(created.id)).toHaveLength(2)
    } finally {
      await migrationMaintenance.drain()
      setSystemTime()
    }
  })

  test('defers while busy then executes exactly once across two scheduler instances', async () => {
    const created = await task()
    let busy = true
    let calls = 0
    install({ canStart: async () => !busy, execute: async input => {
      calls++
      expect(input.task.permissionMode).toBe('ask')
      expect(await input.canSend()).toBe(true)
      return { status: 'completed', sessionId: 'fixture-session', output: 'fixture result' }
    } })
    const due = new Date('2099-01-01T01:00:01Z')
    await scheduler.tick(due)
    await Bun.sleep(10)
    expect(calls).toBe(0)
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
    busy = false
    await Promise.all([scheduler.tick(due), new CronScheduler(service).tick(due)])
    await until(async () => (await service.getTask(created.id))?.enabled === false)
    expect(calls).toBe(1)
    const runs = await scheduler.getTaskRuns(created.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ status: 'completed', sessionId: 'fixture-session', output: 'fixture result', scheduledFor: '2099-01-01T01:00:00.000Z' })
    await scheduler.tick(due)
    expect(calls).toBe(1)
  })

  test('two due tasks sharing a session defer the second without claiming or failing it', async () => {
    const first = await task()
    const second = await task()
    let running = false
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    install({ canStart: async () => !running, execute: async () => {
      calls++
      if (running) throw new Error('Session already has an active turn')
      running = true
      await gate
      running = false
      return { status: 'completed', sessionId: 'fixture-session' }
    } })
    const due = new Date('2099-01-01T01:00:01Z')
    await scheduler.tick(due)
    try {
      await until(async () => running)
      await Bun.sleep(15)
      expect(calls).toBe(1)
      expect(await readScheduledTaskReceipts()).toHaveLength(1)
      expect((await service.getTask(second.id))?.lastFiredAt).toBeUndefined()
    } finally { release(); await migrationMaintenance.drain() }
    expect((await service.getTask(first.id))?.enabled).toBe(false)
    await scheduler.tick(due)
    await until(async () => (await service.getTask(second.id))?.enabled === false)
    expect(calls).toBe(2)
    expect((await scheduler.getTaskRuns(second.id))[0]?.status).toBe('completed')
  })

  test('records a new session while running and a rename cannot retrigger a one-shot', async () => {
    const created = await task()
    let entered = false
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    install({ canStart: async () => true, execute: async input => {
      calls++
      await input.onSessionResolved?.('new-fixture-session')
      entered = true
      await gate
      return { status: 'completed', sessionId: 'new-fixture-session', output: 'done' }
    } })
    const runPromise = scheduler.executeTask(created)
    await until(async () => entered)
    expect((await scheduler.getTaskRuns(created.id))[0]).toMatchObject({ status: 'running', sessionId: 'new-fixture-session' })
    await service.updateTask(created.id, { name: 'Renamed while running' })
    await new CronScheduler(service).tick(new Date('2099-01-01T01:00:01Z'))
    await Bun.sleep(5)
    expect(calls).toBe(1)
    release()
    await runPromise
    expect((await service.getTask(created.id))?.scheduleState).toBe('completed')
  })

  test.each(['original', 'equivalent offset'])('resending the %s one-shot during execution cannot cause another delivery', async variant => {
    const created = await task()
    const schedule = variant === 'original' ? created.schedule
      : { kind: 'once' as const, runAt: '2099-01-01T09:00:00+08:00', timeZone: 'Asia/Taipei' }
    let calls = 0
    install({ canStart: async () => true, execute: async () => {
      if (++calls === 1) await service.updateTask(created.id, { name: 'Edited', schedule })
      return { status: 'completed' }
    } })
    const run = await scheduler.executeTask(created)
    expect(run.status).toBe('completed')
    await new CronScheduler(service).tick(new Date('2099-01-01T01:00:01Z'))
    await migrationMaintenance.drain()
    expect(calls).toBe(1)
    const done = await service.getTask(created.id)
    expect(done).toMatchObject({ name: 'Edited', schedule, scheduleState: 'completed', completedAt: run.completedAt })
    expect(done?.scheduleAnchorAt).toBe(created.scheduleAnchorAt)
    const edited = await service.updateTask(created.id, { schedule: created.schedule })
    expect(edited).toMatchObject({ completedAt: run.completedAt, scheduleState: 'completed' })
    await expect(service.updateTask(created.id, { enabled: true })).rejects.toMatchObject({ statusCode: 400 })
    expect((await scheduler.executeTask(edited)).status).toBe('completed')
    expect(calls).toBe(2)
    expect(await service.getTask(created.id)).toMatchObject({ enabled: false, completedAt: run.completedAt })
  })

  test('an in-flight one-shot cannot retire an explicitly rescheduled occurrence', async () => {
    const created = await task()
    const schedule = { kind: 'once' as const, runAt: '2099-01-01T02:00:00Z', timeZone: 'UTC' }
    let calls = 0
    install({ canStart: async () => true, execute: async () => {
      if (++calls === 1) await service.updateTask(created.id, { schedule, enabled: true })
      return { status: 'completed' }
    } })
    const run = await scheduler.executeTask(created)
    const moved = await service.getTask(created.id)
    expect(moved).toMatchObject({ scheduleState: 'active', nextRunAt: Date.parse(schedule.runAt) })
    expect(moved?.scheduleAnchorAt).toBeGreaterThan(Date.parse(run.startedAt))
    await scheduler.tick(new Date('2099-01-01T01:00:01Z'))
    await migrationMaintenance.drain()
    expect(calls).toBe(1)
    await scheduler.tick(new Date(schedule.runAt))
    await migrationMaintenance.drain()
    expect(calls).toBe(2)
    expect((await service.getTask(created.id))?.scheduleState).toBe('completed')
    const recurring = await service.updateTask(created.id, {
      schedule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' }, enabled: true,
    })
    expect(recurring).toMatchObject({ scheduleState: 'active', recurring: true, cron: '0 9 * * *' })
    expect(recurring.completedAt).toBeUndefined()
    expect(recurring.nextRunAt).toBeGreaterThan(Date.now())
  })

  test('pausing an admitted one-shot cannot rearm it before or after completion', async () => {
    const created = await task()
    let resumeError: unknown
    install({ canStart: async () => true, execute: async () => {
      await service.updateTask(created.id, { enabled: false })
      await service.updateTask(created.id, { enabled: true }).catch(error => { resumeError = error })
      return { status: 'completed' }
    } })
    const run = await scheduler.executeTask(created)
    expect(run.status).toBe('completed')
    expect(resumeError).toMatchObject({ statusCode: 409 })
    expect(await service.getTask(created.id)).toMatchObject({ scheduleState: 'completed', completedAt: run.completedAt })
    await expect(service.updateTask(created.id, { enabled: true })).rejects.toMatchObject({ statusCode: 400 })
  })

  test('resuming a one-shot started in the same millisecond as a replan cannot cause a third delivery', async () => {
    setSystemTime(new Date('2029-01-01T00:00:00Z'))
    try {
      const created = await task()
      const schedule = { kind: 'once' as const, runAt: '2099-01-01T02:00:00Z', timeZone: 'UTC' }
      let calls = 0
      install({ canStart: async () => true, execute: async () => {
        calls++
        if (calls === 2) {
          await service.updateTask(created.id, { enabled: false })
          setSystemTime(new Date('2029-01-01T00:00:03Z'))
          await service.updateTask(created.id, { enabled: true })
        }
        return { status: 'completed' }
      } })
      await scheduler.executeTask(created)
      const moved = await service.updateTask(created.id, { schedule, enabled: true })
      const rerun = await scheduler.executeTask(moved)
      expect(rerun.status).toBe('completed')
      await scheduler.tick(new Date(schedule.runAt))
      await migrationMaintenance.drain()
      expect(calls).toBe(2)
      expect((await service.getTask(created.id))?.completedAt).toBe(rerun.completedAt)
    } finally {
      setSystemTime()
    }
  })

  test('an explicit run of an already paused one-shot leaves the original pause resumable', async () => {
    const created = await task()
    const paused = await service.updateTask(created.id, { enabled: false })
    install({ canStart: async () => true, execute: async () => ({ status: 'completed' }) })
    const run = await scheduler.executeTask(paused)
    expect(run.status).toBe('completed')
    expect(await service.getTask(created.id)).toMatchObject({ scheduleState: 'paused', lastFiredAt: run.startedAt })
    const resumed = await service.updateTask(created.id, { enabled: true })
    expect(resumed).toMatchObject({ scheduleState: 'active', nextRunAt: created.nextRunAt })
  })

  test('pausing during host startup revokes delivery without stopping unrelated turns', async () => {
    const created = await task()
    let entered = false
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    install({ canStart: async () => true, execute: async input => {
      entered = true
      await gate
      expect(await input.canSend()).toBe(false)
      return { status: 'failed', error: 'Task changed before delivery' }
    } })
    const execution = scheduler.executeTask(created)
    await until(async () => entered)
    await service.updateTask(created.id, { enabled: false })
    release()
    expect((await execution).status).toBe('failed')
  })

  test('cleanup racing with append retains the newly appended run', async () => {
    const created = await task()
    const logPath = path.join(directory, 'scheduled_tasks_log.json')
    await fs.writeFile(logPath, JSON.stringify({ runs: [{
      id: 'stale-run', taskId: 'old-task', taskName: 'Old', startedAt: '2020-01-01T00:00:00.000Z',
      status: 'running', prompt: 'stale fixture',
    }] }))
    install({ canStart: async () => true, execute: async () => ({ status: 'completed', output: 'appended output' }) })
    const gate = gateFirstRunLogRead()
    let cleanup: Promise<void> | undefined
    let execution: Promise<unknown> | undefined
    let executionCompleted = false
    let claimed!: () => void
    const claim = new Promise<void>(resolve => { claimed = resolve })
    const write = spyOn(fs, 'writeFile').mockImplementation(async (...args: any[]) => {
      const result = await (originalWriteFile as any)(...args)
      // Let claim's continuation enqueue appendRun before observing the blocked log.
      if (path.dirname(String(args[0])) === scheduledTaskReceiptsDir() && args[2]?.flag === 'wx') setImmediate(claimed)
      return result as never
    })
    const spawn = spyOn(Bun, 'spawn').mockImplementation(() => { throw new Error('Unexpected standalone CLI launch') })
    try {
      cleanup = (scheduler as unknown as { cleanupStaleRuns: () => Promise<void> }).cleanupStaleRuns()
      await gate.entered
      execution = scheduler.executeTask(created).then(value => { executionCompleted = true; return value })
      await claim
      expect(gate.readCount()).toBe(1)
      expect((await service.getTask(created.id))?.lastFiredAt).toBeUndefined()
      expect(executionCompleted).toBe(false)
    } finally {
      gate.release()
      await Promise.allSettled([cleanup, execution].filter((work): work is Promise<unknown> => !!work))
      await migrationMaintenance.drain()
      write.mockRestore()
      spawn.mockRestore()
      gate.restore()
    }
    expect(await execution).toMatchObject({ status: 'completed', output: 'appended output', sessionId: 'fixture-session' })
    const runs = JSON.parse(await fs.readFile(logPath, 'utf8')).runs
    expect(runs.find((run: { id: string }) => run.id === 'stale-run')?.status).toBe('failed')
    expect(runs.filter((run: { taskId: string }) => run.taskId === created.id)).toMatchObject([
      { status: 'completed', output: 'appended output' },
    ])
  })

  test('cleanup racing with receipt recovery retains completed history and marks it written once', async () => {
    const created = await task()
    const logPath = path.join(directory, 'scheduled_tasks_log.json')
    await fs.writeFile(logPath, JSON.stringify({ runs: [{
      id: 'stale-run', taskId: 'old-task', taskName: 'Old', startedAt: '2020-01-01T00:00:00.000Z',
      status: 'running', prompt: 'stale fixture',
    }] }))
    const receipt = {
      version: 1 as const, occurrenceId: `${created.id}:1:recovery-race`, taskId: created.id, taskRevision: 1,
      runId: 'recovery-output', scheduledFor: '2099-01-01T01:00:00.000Z', claimedAt: new Date().toISOString(),
      ownerPid: 2147483647, state: 'claimed' as const,
    }
    expect(await claimScheduledTaskReceipt(receipt)).toBe(true)
    await finishScheduledTaskReceipt(receipt, {
      id: receipt.runId, taskId: created.id, taskName: created.name || created.prompt.slice(0, 60), prompt: created.prompt,
      startedAt: receipt.claimedAt, completedAt: '2099-01-01T01:00:03.000Z', scheduledFor: receipt.scheduledFor,
      occurrenceId: receipt.occurrenceId, status: 'completed', output: 'recovered output',
    })
    let calls = 0
    install({ canStart: async () => true, execute: async () => { calls++; return { status: 'completed' } } })
    const gate = gateFirstRunLogRead()
    let cleanup: Promise<void> | undefined
    let recovery: Promise<void> | undefined
    let recovering!: () => void
    const queued = new Promise<void>(resolve => { recovering = resolve })
    const originalGetTask = service.getTask.bind(service)
    const getTask = spyOn(service, 'getTask').mockImplementation(async (...args) => {
      const result = await originalGetTask(...args)
      // Recovery enqueues updateRun immediately after resolving its task lookup.
      setImmediate(recovering)
      return result
    })
    try {
      cleanup = (scheduler as unknown as { cleanupStaleRuns: () => Promise<void> }).cleanupStaleRuns()
      await gate.entered
      recovery = (scheduler as unknown as { recoverSessionTaskReceipts: () => Promise<void> }).recoverSessionTaskReceipts()
      await queued
      // Only cleanup's snapshot and recovery's getRunDetail may read before release.
      expect(gate.readCount()).toBe(2)
      expect((await readScheduledTaskReceipts())[0]?.historyWritten).toBe(false)
    } finally {
      gate.release()
      await Promise.allSettled([cleanup, recovery].filter((work): work is Promise<void> => !!work))
      await migrationMaintenance.drain()
      getTask.mockRestore()
      gate.restore()
    }
    await recovery
    const runs = JSON.parse(await fs.readFile(logPath, 'utf8')).runs
    expect(runs.find((run: { id: string }) => run.id === 'stale-run')?.status).toBe('failed')
    expect(runs.filter((run: { id: string }) => run.id === receipt.runId)).toMatchObject([
      { status: 'completed', output: 'recovered output' },
    ])
    expect(calls).toBe(0)
    expect((await readScheduledTaskReceipts()).find(item => item.runId === receipt.runId)).toMatchObject({ state: 'finished', historyWritten: true })
    await (scheduler as unknown as { recoverSessionTaskReceipts: () => Promise<void> }).recoverSessionTaskReceipts()
    expect(JSON.parse(await fs.readFile(logPath, 'utf8')).runs.filter((run: { id: string }) => run.id === receipt.runId)).toHaveLength(1)
    expect(calls).toBe(0)
  })

  test.each(['claim only', 'initial log', 'new session'] as const)(
    'an interrupted run keeps its original prompt and target after retargeting (%s)', async stage => {
      const original = await service.createTask({
        name: 'First task', prompt: 'First prompt', notificationPolicy: 'failed',
        schedule: { kind: 'once', runAt: '2099-01-01T01:00:00Z', timeZone: 'UTC' },
        execution: stage === 'new session' ? { kind: 'new-session' } : { kind: 'session', targetSessionId: 'first' },
      })
      let starts = 0
      install({ canStart: async () => true, execute: async input => {
        starts++
        if (stage === 'new session') await input.onSessionResolved?.('resolved')
        return { status: 'completed' }
      } })
      const finish = spyOn(receipts, 'finishScheduledTaskReceipt').mockRejectedValueOnce(new Error('fixture: crashed'))
      const owner = spyOn(receipts, 'isReceiptOwnerAlive').mockReturnValue(false)
      const rename = fs.rename
      let blocked = false
      const write = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (stage === 'claim only' && !blocked && String(to).endsWith('scheduled_tasks_log.json')) {
          blocked = true
          throw new Error('fixture: interrupted before log')
        }
        return rename(from, to)
      })
      try {
        await expect(scheduler.executeTask(original)).rejects.toThrow('fixture: crashed')
        const [claim] = await readScheduledTaskReceipts()
        expect(claim?.state).toBe('claimed')
        const edited = await service.updateTask(original.id, {
          name: 'Second task', prompt: 'Second prompt', notificationPolicy: 'all',
          execution: { kind: 'session', targetSessionId: 'second' },
        })
        await restart()
        await restart()
        expect(await runDetails(claim!.runId)).toMatchObject({
          taskName: 'First task', prompt: 'First prompt', notificationPolicy: 'failed',
          sessionId: stage === 'new session' ? 'resolved' : 'first', status: 'failed',
        })
        expect(await service.getTask(original.id)).toEqual(edited)
        expect(starts).toBe(stage === 'claim only' ? 0 : 1)
      } finally {
        write.mockRestore()
        finish.mockRestore()
        owner.mockRestore()
      }
    },
  )

  test('a legacy interrupted run uses the original log before a later task revision', async () => {
    const created = await task()
    const claimedAt = new Date().toISOString()
    const occurrenceId = created.id + ':1:old'
    const receipt = {
      version: 1 as const, occurrenceId, taskId: created.id, taskRevision: 1, runId: 'old-run',
      scheduledFor: claimedAt, claimedAt, ownerPid: 2147483647, state: 'claimed' as const,
      extension: { keep: true },
    }
    await claimScheduledTaskReceipt(receipt)
    await fs.writeFile(path.join(directory, 'scheduled_tasks_log.json'), JSON.stringify({ runs: [{
      id: receipt.runId, taskId: created.id, occurrenceId, prompt: created.prompt, taskName: created.name,
      startedAt: claimedAt, sessionId: 'original', notificationPolicy: 'none', status: 'running', future: 'retain',
    }] }))
    await service.updateTask(created.id, { name: 'Later name', prompt: 'Later instruction', execution: { kind: 'session', targetSessionId: 'later' } })
    await restart()
    expect(await runDetails(receipt.runId)).toMatchObject({
      taskName: created.name, prompt: created.prompt, sessionId: 'original', notificationPolicy: 'none',
      status: 'failed', future: 'retain',
    })
    expect(await readScheduledTaskReceipts()).toMatchObject([{ extension: { keep: true }, historyWritten: true }])
  })

  test('two restarts recover only undelivered reminders after a successful result could not reach history', async () => {
    const created = await service.createTask({
      prompt: 'fixture', name: 'Recorded result',
      schedule: { kind: 'once', runAt: '2099-01-01T01:00:00Z', timeZone: 'UTC' },
      execution: { kind: 'session', targetSessionId: 'fixture' },
      notification: { enabled: true, channels: ['telegram', 'feishu'] },
    })
    const config = {
      telegram: { botToken: 'private-fixture-bot', allowedUsers: [101, 102] },
      feishu: { appId: 'private-fixture-app', appSecret: 'private-fixture-secret', allowedUsers: ['private-fixture-open-id'] },
    }
    const configFile = path.join(directory, 'adapters.json')
    await fs.writeFile(configFile, JSON.stringify(config))
    const deliveries: Array<string | number> = []
    const transport = spyOn(globalThis, 'fetch').mockImplementation(offlineFetch(async (input, init) => {
      const body = JSON.parse(String(init?.body))
      if (String(input).endsWith('/internal')) return Response.json({ code: 0, tenant_access_token: 'private-fixture-tenant' })
      deliveries.push(body.chat_id ?? body.receive_id)
      return Response.json({ ok: true, code: 0 })
    }))
    let executions = 0
    install({ canStart: async () => true, execute: async () => {
      executions++
      return { status: 'completed', output: 'saved output' }
    } })
    const rename = fs.rename
    let blocked = false
    const write = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (executions && !blocked && String(to).endsWith('scheduled_tasks_log.json')) {
        blocked = true
        throw new Error('fixture: history unavailable')
      }
      return rename(from, to)
    })
    try {
      await expect(scheduler.executeTask(created)).rejects.toThrow('fixture: history unavailable')
      expect(deliveries).toEqual([])
      expect(JSON.stringify(await readScheduledTaskReceipts())).not.toContain('private-fixture')
      await fs.writeFile(configFile, JSON.stringify({ ...config, telegram: { ...config.telegram, allowedUsers: [101, 103] } }))
      await Promise.all([restart(), restart()])
      await restart()
      expect(executions).toBe(1)
      expect(deliveries).toEqual([101, 'private-fixture-open-id'])
      expect(await scheduler.getTaskRuns(created.id)).toMatchObject([{ status: 'completed', output: 'saved output' }])
      expect((await service.getTask(created.id))?.scheduleState).toBe('completed')
      expect(await readScheduledTaskReceipts()).toMatchObject([{ historyWritten: true }])
    } finally {
      write.mockRestore()
      transport.mockRestore()
    }
  })

  test('receipt failure before submission sends nothing, and a lost acknowledgement only resumes later recipients', async () => {
    const created = await reminderTask()
    await fs.writeFile(path.join(directory, 'adapters.json'), JSON.stringify({
      telegram: { botToken: 'private-bot', allowedUsers: [111, 112, 112, 113] },
    }))
    let executions = 0
    install({ canStart: async () => true, execute: async () => {
      executions++
      return { status: 'completed', output: 'finished once' }
    } })
    const sent: number[] = []
    const transport = spyOn(globalThis, 'fetch').mockImplementation(offlineFetch(async (_, init) => {
      const id = JSON.parse(String(init?.body)).chat_id
      sent.push(id)
      if (id === 112) throw new DOMException('private detail', 'TimeoutError')
      return Response.json({ ok: id === 111 })
    }))
    const rename = fs.rename
    let failBefore = true
    let failAfter = true
    const publish = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.dirname(String(to)) === scheduledTaskReceiptsDir()) {
        const receipt = JSON.parse(await originalReadFile(from, 'utf8'))
        const state = receipt.reminders?.[0]?.state
        if (state === 'unknown' && failBefore) {
          failBefore = false
          throw new Error('fixture: cannot persist submission')
        }
        if (state === 'accepted' && failAfter) {
          failAfter = false
          throw new Error('fixture: lost response')
        }
      }
      return rename(from, to)
    })
    try {
      await expect(scheduler.executeTask(created)).rejects.toThrow('fixture: cannot persist submission')
      expect(sent).toEqual([])
      await scheduler.tick()
      expect(sent).toEqual([111])
      expect((await readScheduledTaskReceipts())[0]?.reminders?.map(item => item.state)).toEqual(['unknown', 'pending', 'pending'])
      await restart()
      await restart()
      expect(executions).toBe(1)
      expect(sent).toEqual([111, 112, 113])
      const [receipt] = await readScheduledTaskReceipts()
      expect(receipt?.reminders?.map(item => item.state)).toEqual(['unknown', 'unknown', 'rejected'])
      expect(receipt?.historyWritten).toBe(true)
      expect(await runDetails(receipt!.runId)).toMatchObject({ status: 'completed', output: 'finished once' })
    } finally {
      publish.mockRestore()
      transport.mockRestore()
    }
  })

  test('damaged or unfamiliar receipt fields never authorize a notification or overwrite the original', async () => {
    const created = await reminderTask()
    await fs.writeFile(path.join(directory, 'adapters.json'), JSON.stringify({ telegram: { botToken: 'private-bot', allowedUsers: [110] } }))
    install({ canStart: async () => true, execute: async () => ({ status: 'completed' }) })
    await interruptAfterResult(created)
    const [receipt] = await readScheduledTaskReceipts()
    const file = path.join(scheduledTaskReceiptsDir(), (await fs.readdir(scheduledTaskReceiptsDir())).find(name => name.endsWith('.json'))!)
    const transport = spyOn(globalThis, 'fetch').mockImplementation(offlineFetch(async () => Response.json({ ok: true })))
    try {
      const invalid = [
        { admitted: 'false' }, { admitted: false }, { admitted: undefined }, { version: 2 },
        { historyWritten: null }, { historyWritten: 'false' }, { state: 'claimed' },
        { run: { ...receipt!.run, status: 'running' } }, { run: { ...receipt!.run, occurrenceId: 'foreign' } },
        { run: { ...receipt!.run, scheduledFor: '2099-01-01T01:00:00Z' } },
        { run: { ...receipt!.run, completedAt: undefined } }, { run: { ...receipt!.run, output: {} } },
        { snapshot: { ...receipt!.snapshot, notificationPolicy: 'future-policy' } },
        { snapshot: { ...receipt!.snapshot, prompt: 'different' } },
        { reminders: [...receipt!.reminders!, ...receipt!.reminders!] },
        { reminders: [{ ...receipt!.reminders![0], state: 'retry' }] },
      ]
      for (const change of invalid) {
        const encoded = JSON.stringify({ ...receipt, ...change })
        await fs.writeFile(file, encoded)
        await restart()
        expect(transport).not.toHaveBeenCalled()
        expect(await fs.readFile(file, 'utf8')).toBe(encoded)
      }
      const legacy = { ...receipt, reminders: undefined, snapshot: undefined, extra: { keep: true } }
      await fs.writeFile(file, JSON.stringify(legacy))
      await restart()
      expect(transport).not.toHaveBeenCalled()
      expect(await readScheduledTaskReceipts()).toMatchObject([{ historyWritten: true, extra: { keep: true } }])
    } finally {
      transport.mockRestore()
    }
  })

  test.each(['delete', 'disable', 'new pairing', 'new bot', 'new region'])(
    'restart skips a previously pending recipient after %s', async change => {
      const created = await reminderTask()
      const config = path.join(directory, 'adapters.json')
      const feishu = { appId: 'private-app', appSecret: 'private-secret', domain: 'lark', pairedUsers: [{ userId: 'private-recipient', pairedAt: 11 }] }
      await fs.writeFile(config, JSON.stringify({ feishu }))
      install({ canStart: async () => true, execute: async () => ({ status: 'completed' }) })
      await interruptAfterResult(created)
      if (change === 'delete') await service.deleteTask(created.id)
      if (change === 'disable') await service.updateTask(created.id, { notification: { enabled: false, channels: [] } })
      if (change === 'new pairing') feishu.pairedUsers[0]!.pairedAt++
      if (change === 'new bot') feishu.appId = 'replacement'
      if (change === 'new region') feishu.domain = 'feishu'
      await fs.writeFile(config, JSON.stringify({ feishu }))
      const transport = spyOn(globalThis, 'fetch').mockImplementation(offlineFetch(async () => Response.json({ code: 0, tenant_access_token: 'fixture' })))
      try {
        await restart()
        expect(transport).not.toHaveBeenCalled()
        expect(await readScheduledTaskReceipts()).toMatchObject([{ historyWritten: true, reminders: [{ state: 'cancelled' }] }])
      } finally {
        transport.mockRestore()
      }
    },
  )

  test('stopping during startup interrupts all remaining reminders until the next start', async () => {
    const tasks = [await reminderTask(), await reminderTask()]
    await fs.writeFile(path.join(directory, 'adapters.json'), JSON.stringify({ telegram: { botToken: 'private-bot', allowedUsers: [123] } }))
    install({ canStart: async () => true, execute: async () => ({ status: 'completed' }) })
    for (const created of tasks) await interruptAfterResult(created)
    const recovering = new CronScheduler(service)
    const sent: number[] = []
    const transport = spyOn(globalThis, 'fetch').mockImplementation(offlineFetch(async (_, init) => {
      sent.push(JSON.parse(String(init?.body)).chat_id)
      if (sent.length === 1) {
        recovering.stop()
        init?.signal?.throwIfAborted()
      }
      return Response.json({ ok: true })
    }))
    try {
      recovering.start()
      await migrationMaintenance.drain()
      expect(sent).toEqual([123])
      await restart()
      await restart()
      expect(sent).toEqual([123, 123])
      expect((await readScheduledTaskReceipts()).map(item => item.reminders?.[0]?.state).sort()).toEqual(['accepted', 'unknown'])
    } finally {
      recovering.stop()
      transport.mockRestore()
    }
  })

  test('recovers an uncertain interrupted receipt as failure without replaying it', async () => {
    const created = await task()
    const occurrenceId = `${created.id}:1:2099-01-01T01:00:00.000Z`
    await claimScheduledTaskReceipt({ version: 1, occurrenceId, taskId: created.id, taskRevision: 1, runId: 'interrupted-run', scheduledFor: '2099-01-01T01:00:00.000Z', claimedAt: new Date().toISOString(), ownerPid: 2147483647, state: 'claimed' })
    let calls = 0
    install({ canStart: async () => true, execute: async () => { calls++; return { status: 'completed' } } })
    scheduler.start()
    await until(async () => (await scheduler.getRunDetail('interrupted-run'))?.status === 'failed')
    await until(async () => (await service.getTask(created.id))?.enabled === false)
    expect(calls).toBe(0)
    expect((await scheduler.getRunDetail('interrupted-run'))?.error).toContain('automatic replay was suppressed')
    await until(async () => (await readScheduledTaskReceipts())[0]?.historyWritten === true)
    expect((await fs.readdir(scheduledTaskReceiptsDir())).filter(name => name.endsWith('.json'))).toHaveLength(1)
  })

  test('recovers a claim written before the run log and advances a recurring task past that occurrence', async () => {
    const now = Math.floor(Date.now() / 60_000) * 60_000
    const scheduledFor = new Date(now - 240_000).toISOString()
    const claimedAt = new Date(now - 230_000).toISOString()
    const fixture = { id: 'claim-gap', revision: 1, cron: '* * * * *', prompt: 'Fixture', createdAt: now - 300_000, recurring: true,
      schedule: { kind: 'cron', expression: '* * * * *', timeZone: 'UTC' }, execution: { kind: 'session', targetSessionId: 'fixture' } }
    await fs.writeFile(path.join(directory, 'scheduled_tasks.json'), JSON.stringify({ tasks: [fixture] }))
    await claimScheduledTaskReceipt({ version: 1, occurrenceId: `claim-gap:1:${scheduledFor}`, taskId: 'claim-gap', taskRevision: 1, runId: 'claim-gap-run', scheduledFor, claimedAt, ownerPid: 2147483647, state: 'claimed' })
    let busy = true
    const delivered: string[] = []
    install({ canStart: async () => !busy, execute: async input => { delivered.push(input.scheduledFor); return { status: 'completed', output: 'next occurrence' } } })
    scheduler.start()
    await until(async () => (await scheduler.getRunDetail('claim-gap-run'))?.status === 'failed')
    await until(async () => (await service.getTask('claim-gap'))?.lastFiredAt === claimedAt)
    expect((await service.getTask('claim-gap'))?.nextRunAt).toBe(now - 180_000)
    busy = false
    await scheduler.tick(new Date(now))
    await until(async () => (await scheduler.getTaskRuns('claim-gap')).some(run => run.output === 'next occurrence'))
    expect(delivered).toEqual([new Date(now - 180_000).toISOString()])
  })

  test('two startup recoveries upsert one interrupted run without colliding temporary files', async () => {
    const created = await task()
    await claimScheduledTaskReceipt({ version: 1, occurrenceId: `${created.id}:1:fixture`, taskId: created.id, taskRevision: 1, runId: 'recovery-race', scheduledFor: '2099-01-01T01:00:00Z', claimedAt: new Date().toISOString(), ownerPid: 2147483647, state: 'claimed' })
    install({ canStart: async () => false, execute: async () => { throw new Error('Must not deliver') } })
    const other = new CronScheduler(service)
    scheduler.start()
    other.start()
    try {
      await until(async () => (await readScheduledTaskReceipts())[0]?.historyWritten === true)
      await until(async () => (await service.getTask(created.id))?.enabled === false)
      expect((await scheduler.getTaskRuns(created.id)).filter(run => run.id === 'recovery-race')).toHaveLength(1)
    } finally { await Promise.all([scheduler.stopAndWait(), other.stopAndWait()]); other.stop(); await migrationMaintenance.drain() }
  })

  test('recovery anchor cannot overwrite a newer task revision or move last-fired time backwards', async () => {
    const created = await service.createTask({ cron: '* * * * *', prompt: 'Fixture', recurring: true })
    await service.updateTask(created.id, { cron: '0 9 * * *' }, { expectedRevision: 1 })
    await service.updateLastFired(created.id, '2026-10-26T00:00:00Z', { expectedRevision: 1 })
    expect((await service.getTask(created.id))?.lastFiredAt).toBeUndefined()
    await service.updateLastFired(created.id, '2026-10-26T01:00:00Z', { expectedRevision: 2 })
    await service.updateLastFired(created.id, '2026-10-26T00:00:00Z', { expectedRevision: 2 })
    expect((await service.getTask(created.id))?.lastFiredAt).toBe('2026-10-26T01:00:00Z')
  })

  test('notification policy suppresses quiet successes but retains failures', async () => {
    const created = await task()
    const run = { status: 'completed', notificationDecision: 'silent' } as TaskRun
    expect(shouldNotifyScheduledRun({ ...created, notificationPolicy: 'important' }, run)).toBe(false)
    expect(shouldNotifyScheduledRun({ ...created, notificationPolicy: 'all' }, run)).toBe(true)
    expect(shouldNotifyScheduledRun({ ...created, notificationPolicy: 'failed' }, run)).toBe(false)
    expect(shouldNotifyScheduledRun({ ...created, notificationPolicy: 'important' }, { ...run, status: 'failed' })).toBe(true)
    expect(shouldNotifyScheduledRun({ ...created, notificationPolicy: 'none' }, { ...run, status: 'failed' })).toBe(false)
  })
})
