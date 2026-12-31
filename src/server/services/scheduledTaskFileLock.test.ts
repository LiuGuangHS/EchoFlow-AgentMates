import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { mkdtemp, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as recoverableJsonFile from './recoverableJsonFile.js'
import { finishScheduledTaskReceipt, readScheduledTaskReceipts } from './scheduledTaskReceipts.js'
import { CronService } from './cronService.js'
import { ensurePersistentStorageUpgraded, resetPersistentStorageMigrationsForTests } from './persistentStorageMigrations.js'

const tasks = 'scheduled_tasks.json'
const log = 'scheduled_tasks_log.json'

describe('scheduled task snapshots with a writer that ignores the lease', () => {
  const task = { id: 'one', prompt: 'original', cron: '* * * * *', createdAt: 1, revision: 1, extra: true }
  const legacy = Buffer.from('\uFEFF' + JSON.stringify({ extension: true, tasks: [task] }) + '\r\n')
  const future = Buffer.from('{"schemaVersion":2,"tasks":[],"newer":true}')
  const service = new CronService()
  const originalWrite = fs.writeFile
  const restores: Array<() => void> = []
  let directory: string
  let file: string
  let previous: string | undefined

  beforeEach(async () => {
    previous = process.env.CLAUDE_CONFIG_DIR
    directory = await mkdtemp(join(tmpdir(), 'task snapshot-'))
    process.env.CLAUDE_CONFIG_DIR = directory
    file = join(directory, tasks)
  })
  afterEach(async () => {
    for (const restore of restores.splice(0).reverse()) restore()
    resetPersistentStorageMigrationsForTests()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(directory, { recursive: true, force: true })
  })

  function afterStaging(action: () => Promise<void>) {
    const stage = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await originalWrite(...args)
      const target = String(args[0])
      if (target.startsWith(file + '.') && target.includes('.tmp')) await action()
    })
    restores.push(() => stage.mockRestore())
  }

  function beforeBackup(action: () => Promise<void>) {
    const prefix = file + '.bak-before-migration-'
    const copyFile = fs.copyFile
    const copy = spyOn(fs, 'copyFile').mockImplementation(async (...args) => {
      if (String(args[1]).startsWith(prefix)) await action()
      await copyFile(...args)
    })
    const write = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      if (String(args[0]).startsWith(prefix)) await action()
      await originalWrite(...args)
    })
    restores.push(() => copy.mockRestore(), () => write.mockRestore())
  }

  async function backups() {
    const names = (await readdir(directory)).filter(name => name.startsWith(tasks + '.bak-before-migration-'))
    return Promise.all(names.map(name => fs.readFile(join(directory, name))))
  }

  test('precise task extensions survive migration and a later edit', async () => {
    const raw = JSON.stringify({ tasks: [task], future: 'large' }).replace('"large"', '9007199254740993')
      .replace('"extra":true', '"extra":9007199254740995')
    await writeFile(file, raw)
    await ensurePersistentStorageUpgraded()
    await service.updateTask(task.id, { prompt: 'edited' })
    const saved = await fs.readFile(file, 'utf8')
    expect(JSON.parse(saved).tasks[0].prompt).toBe('edited')
    expect(saved).toContain('9007199254740993')
    expect(saved).toContain('9007199254740995')
    expect(await backups()).toEqual([Buffer.from(raw)])
  })

  test('precise task extensions reject a duplicate schema before migration or edit', async () => {
    const raw = '{"schemaVersion":2,"schemaVersion":1,"tasks":[' + JSON.stringify(task) + ']}'
    await writeFile(file, raw)
    await expect(service.updateTask(task.id, { prompt: 'edited' })).rejects.toThrow()
    expect(await fs.readFile(file, 'utf8')).toBe(raw)
    expect(await backups()).toEqual([])
  })

  const versioned = JSON.stringify({ schemaVersion: 1, tasks: [task] })
  test.each([
    ['escaped duplicate task ID', versioned.replace('"id":', '"\\u0069d":"other","id":'), 'Duplicate JSON key'],
    ['rounded schema version', versioned.replace('"schemaVersion":1', '"schemaVersion":1.0000000000000001'), 'Rounded JSON version'],
    ['rounded task revision', versioned.replace('"revision":1', '"revision":1.0000000000000001'), 'Rounded JSON version'],
  ])('task snapshots reject %s before edit and migration', async (_name, raw, reason) => {
    const original = Buffer.from(raw)
    await writeFile(file, original)
    await expect(service.updateTask(task.id, { prompt: 'edited' }, { expectedRevision: 1 })).rejects.toThrow(reason)
    const report = await ensurePersistentStorageUpgraded()
    expect(report.failures).toEqual([expect.stringContaining(reason)])
    expect(report.migratedEntries).not.toContain(tasks)
    expect(await fs.readFile(file)).toEqual(original)
    expect(await backups()).toEqual([])
  })

  test('precise task extensions follow the surviving ID after deleting a UTF-16LE task', async () => {
    const raw = JSON.stringify({
      schemaVersion: 1,
      tasks: [
        { ...task, extra: { revision: 'first' } },
        { ...task, id: 'two', extra: { revision: 'second' } },
      ],
    }).replace('"revision":1,', '"revision":0.10e1,')
      .replace('"first"', '1.00000000000000001')
      .replace('"second"', '1.00000000000000002')
    await writeFile(file, Buffer.from('\uFEFF' + raw, 'utf16le'))
    await service.deleteTask(task.id, { expectedRevision: 1 })
    await service.updateTask('two', { prompt: 'edited' }, { expectedRevision: 1 })
    const saved = await fs.readFile(file, 'utf8')
    expect(JSON.parse(saved).tasks).toEqual([expect.objectContaining({ id: 'two', revision: 2, prompt: 'edited' })])
    expect(saved).toContain('1.00000000000000002')
    expect(saved).not.toContain('1.00000000000000001')
    expect(await backups()).toEqual([])
  })

  test('startup migration rejects an edit made after the original read', async () => {
    await writeFile(file, legacy)
    const updated = Buffer.from(JSON.stringify({ tasks: [task], extension: 'updated' }))
    const readBytes = recoverableJsonFile.readOptionalBytes
    let replaced = false
    const read = spyOn(recoverableJsonFile, 'readOptionalBytes').mockImplementation(async path => {
      const bytes = await readBytes(path)
      if (path === file && !replaced) {
        expect(bytes).toEqual(legacy)
        replaced = true
        await originalWrite(file, updated)
      }
      return bytes
    })
    restores.push(() => read.mockRestore())
    const report = await ensurePersistentStorageUpgraded()
    expect(replaced).toBe(true)
    expect(await fs.readFile(file)).toEqual(updated)
    expect(report.migratedEntries).not.toContain(tasks)
    expect(report.failures).toHaveLength(1)
  })

  test.each(['backup', 'staging'])('startup migration keeps the original backup and a replacement during %s', async stage => {
    await writeFile(file, legacy)
    const newer = stage === 'backup' ? future : Buffer.from('{"tasks":')
    const intercept = stage === 'backup' ? beforeBackup : afterStaging
    intercept(() => originalWrite(file, newer))
    const report = await ensurePersistentStorageUpgraded()
    expect(await backups()).toEqual([legacy])
    expect(await fs.readFile(file)).toEqual(newer)
    expect(report.migratedEntries).not.toContain(tasks)
    expect(report.failures).toHaveLength(1)
    await expect(service.createTask(task)).rejects.toThrow('read scheduled tasks')
    expect(await fs.readFile(file)).toEqual(newer)
  })

  test('a failed backup also fences a direct legacy edit until the next successful attempt', async () => {
    await writeFile(file, legacy)
    let blocked = true
    beforeBackup(async () => {
      if (blocked) throw new Error('fixture backup failed')
    })
    expect((await ensurePersistentStorageUpgraded()).failures).toHaveLength(1)
    await expect(service.updateTask(task.id, { prompt: 'edited' })).rejects.toThrow(/backup/i)
    expect(await fs.readFile(file)).toEqual(legacy)
    blocked = false
    await service.updateTask(task.id, { prompt: 'edited' })
    expect(await backups()).toEqual([legacy])
    expect(await Bun.file(file).json()).toMatchObject({
      extension: true, schemaVersion: 1, tasks: [{ prompt: 'edited', extra: true, revision: 2 }],
    })
  })

  test('a first create cannot replace a file that appeared during staging', async () => {
    const existing = JSON.stringify({ schemaVersion: 1, tasks: [task], extension: 'keep' })
    let injected = false
    afterStaging(async () => {
      if (injected) return
      injected = true
      await originalWrite(file, existing)
    })
    const create = () => service.createTask({ prompt: 'new', cron: task.cron }, { requestId: 'once' })
    await expect(create()).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readFile(file, 'utf8')).toBe(existing)
    const created = await create()
    expect((await create()).id).toBe(created.id)
    expect((await service.listTasks()).map(item => item.id)).toEqual([task.id, created.id])
  })

  const firedAt = '2026-01-01T01:00:00Z'
  const operations = {
    edit: () => service.updateTask(task.id, { prompt: 'updated' }),
    delete: () => service.deleteTask(task.id),
    admit: () => service.admitScheduledRun(task, firedAt),
    release: () => service.releaseUnstartedRun(task, firedAt),
  }
  test.each(Object.keys(operations) as Array<keyof typeof operations>)('%s refuses a changed file after staging', async operation => {
    const current = operation === 'release' ? { ...task, lastFiredAt: firedAt } : task
    await writeFile(file, JSON.stringify({ schemaVersion: 1, tasks: [current] }))
    const newer = Buffer.from(JSON.stringify({ schemaVersion: 1, tasks: [current], extension: 'newer' }))
    afterStaging(() => originalWrite(file, newer))
    await expect(operations[operation]()).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readFile(file)).toEqual(newer)
    expect(await readdir(directory)).toEqual([tasks])
  })

  test('a lease replaced before the first renewal blocks admission and survives cleanup', async () => {
    const bytes = JSON.stringify({ schemaVersion: 1, tasks: [task] })
    await writeFile(file, bytes)
    afterStaging(async () => {
      await fs.rename(file + '.lock', file + '.retired')
      await mkdir(file + '.lock')
    })
    await expect(service.admitManualRun(task, firedAt)).rejects.toThrow()
    expect(await fs.readFile(file, 'utf8')).toBe(bytes)
    expect((await fs.stat(file + '.lock')).isDirectory()).toBe(true)
  })

  test('an unrelated edit during one-shot completion leaves its receipt recoverable without redelivery', async () => {
    const { migrationMaintenance } = await import('../migrationMaintenance.js')
    const { CronScheduler } = await import('./cronScheduler.js')
    const { setScheduledSessionTaskExecutor } = await import('./scheduledTaskExecution.js')
    const scheduler = new CronScheduler(service)
    const created = await service.createTask({
      prompt: 'fixture', enabled: true,
      execution: { kind: 'session', targetSessionId: 'fixture' },
      schedule: { kind: 'once', runAt: '2099-01-01T00:00:00Z', timeZone: 'UTC' },
    })
    const due = new Date('2099-01-01T00:00:01Z')
    let deliveries = 0
    let changed = false
    const dispose = setScheduledSessionTaskExecutor({
      canStart: async () => true,
      async execute() {
        deliveries++
        return { status: 'completed' }
      },
    })
    afterStaging(async () => {
      if (!deliveries || changed) return
      changed = true
      const current = await Bun.file(file).json()
      await originalWrite(file, JSON.stringify({ ...current, extension: 'keep' }))
    })
    try {
      await scheduler.tick(due)
      await migrationMaintenance.drain()
      expect(changed).toBe(true)
      expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', historyWritten: false }])
      await scheduler.tick(due)
      await migrationMaintenance.drain()
      expect(deliveries).toBe(1)
      expect((await service.getTask(created.id))?.scheduleState).toBe('completed')
      expect((await Bun.file(file).json()).extension).toBe('keep')
      expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', historyWritten: true }])
    } finally {
      dispose()
      await scheduler.stopAndWait()
    }
  })

  test.each(['ENOENT', 'EPERM', 'EBUSY'])('%s rename retry rechecks a newer version before publication', async code => {
    await writeFile(file, JSON.stringify({ schemaVersion: 1, tasks: [task] }))
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const rename = fs.rename
    let attempts = 0
    const failure = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === file && ++attempts === 1) {
        await originalWrite(file, future)
        // Exercise the inner Windows sharing-violation retry on Linux as well.
        if (code === 'EBUSY') Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
        throw Object.assign(new Error('fixture rename failed'), { code })
      }
      return rename(from, to)
    })
    try {
      await expect(service.updateTask(task.id, { prompt: 'stale' })).rejects.toMatchObject({ statusCode: 409 })
    } finally {
      Object.defineProperty(process, 'platform', platform)
      failure.mockRestore()
    }
    expect(attempts).toBe(1)
    expect(await fs.readFile(file)).toEqual(future)
    expect(await readdir(directory)).toEqual([tasks])
  })
})

// Each child has its own module queues. Hold A just before rename until B has
// requested the same lease (or finished the whole operation on an unlocked build).
const worker = `
  import { spyOn } from 'bun:test'
  import * as fs from 'node:fs/promises'
  import { existsSync, writeFileSync } from 'node:fs'
  import { join } from 'node:path'
  const { WRITER_ROLE: role, WRITER_ACTION: action, WRITER_FILE: file } = process.env
  const target = join(process.env.CLAUDE_CONFIG_DIR, file)
  const locks = await import(${JSON.stringify(import.meta.resolve('../../utils/lockfile'))})
  const { CronService } = await import(${JSON.stringify(import.meta.resolve('./cronService'))})
  const service = new CronService()
  const lock = locks.lock
  const rename = fs.rename
  if (role === 'B') {
    spyOn(locks, 'lock').mockImplementation((path, options) => {
      const pending = lock(path, options)
      if ((options?.lockfilePath ?? path + '.lock') === target + '.lock') writeFileSync('contending', '')
      return pending
    })
  } else {
    spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === target) {
        writeFileSync('staged', '')
        while (!existsSync('contending')) await Bun.sleep(5)
        if (action === 'fail') throw new Error('fixture publication failure')
      }
      return rename(from, to)
    })
  }
  try {
    if (action === 'migrate') {
      const { ensurePersistentStorageUpgraded } = await import(${JSON.stringify(import.meta.resolve('./persistentStorageMigrations'))})
      const report = await ensurePersistentStorageUpgraded()
      if (report.failures.length) throw new Error(report.failures.join('; '))
    } else if (action === 'cleanup' || action === 'recover') {
      const { CronScheduler } = await import(${JSON.stringify(import.meta.resolve('./cronScheduler'))})
      const scheduler = new CronScheduler(service)
      if (action === 'cleanup') await scheduler.cleanupStaleRuns()
      else await scheduler.recoverSessionTaskReceipts()
    } else {
      await service.updateTask(action === 'other' ? 'two' : 'one', { prompt: role }, { expectedRevision: 1 })
    }
    writeFileSync(role, 'ok')
  } catch (error) {
    if (error.statusCode === 409) writeFileSync(role, 'conflict')
    else if (action === 'fail' && error.message.includes('fixture publication failure')) writeFileSync(role, 'failed')
    else throw error
  } finally {
    if (role === 'B') writeFileSync('contending', '')
  }
`

async function race(directory: string, file: string, first: string, second: string) {
  function spawn(role: string, action: string) {
    return Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', worker], {
      cwd: directory,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test',
        HOME: directory, USERPROFILE: directory, CLAUDE_CONFIG_DIR: directory,
        TMPDIR: directory, TEMP: directory, TMP: directory, ECHOFLOW_LOCAL_INDEX: 'off',
        WRITER_ROLE: role, WRITER_ACTION: action, WRITER_FILE: file,
      },
      stdout: 'ignore', stderr: 'inherit',
    })
  }
  const a = spawn('A', first)
  const children = [a]
  const deadline = AbortSignal.timeout(15_000)
  const stop = () => {
    for (const child of children) if (child.exitCode === null) child.kill()
  }
  deadline.addEventListener('abort', stop)
  try {
    while (!await Bun.file(join(directory, 'staged')).exists()) {
      deadline.throwIfAborted()
      if (a.exitCode !== null) throw new Error('First writer exited before publication')
      await Bun.sleep(5)
    }
    children.push(spawn('B', second))
    expect(await Promise.all(children.map(child => child.exited))).toEqual([0, 0])
    expect((await readdir(directory)).filter(name => name.endsWith('.lock') || name.includes('.tmp'))).toEqual([])
    return await Promise.all(['A', 'B'].map(role => Bun.file(join(directory, role)).text()))
  } finally {
    deadline.removeEventListener('abort', stop)
    stop()
    await Promise.all(children.map(child => child.exited))
  }
}

for (const [first, second, results, prompts] of [
  ['edit', 'edit', ['ok', 'conflict'], ['A', 'initial']],
  ['edit', 'other', ['ok', 'ok'], ['A', 'B']],
  ['migrate', 'edit', ['ok', 'ok'], ['B', 'initial']],
  ['fail', 'edit', ['failed', 'ok'], ['B', 'initial']],
] as const) {
  test(`scheduled task writers in separate processes: ${first} then ${second}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'task-file-lock-'))
    try {
      const path = join(directory, tasks)
      await writeFile(path, JSON.stringify({
        retained: true,
        tasks: ['one', 'two'].map(id => ({ id, prompt: 'initial', cron: '* * * * *', createdAt: 1 })),
      }))
      expect(await race(directory, tasks, first, second)).toEqual([...results])
      expect(await Bun.file(path).json()).toMatchObject({
        retained: true, schemaVersion: 1,
        tasks: prompts.map(prompt => ({ prompt, revision: prompt === 'initial' ? 1 : 2 })),
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 20_000)
}

test('cross-process log cleanup preserves recovered updates and inserts exactly once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'task-log-lock-'))
  try {
    const path = join(directory, log)
    const receipts = join(directory, 'scheduled_task_receipts')
    await mkdir(receipts)
    const startedAt = '2000-01-01T00:00:00.000Z'
    const run = { taskId: 'task', taskName: 'fixture', prompt: 'fixture', startedAt, status: 'running' }
    await writeFile(path, JSON.stringify({ runs: [{ ...run, id: 'stale' }, { ...run, id: 'update' }] }))
    for (const id of ['update', 'insert']) {
      await finishScheduledTaskReceipt({
        version: 1, taskId: run.taskId, taskRevision: 1, occurrenceId: id, runId: id,
        ownerPid: process.pid, claimedAt: startedAt, scheduledFor: startedAt, state: 'finished',
      }, { ...run, id, status: 'completed', completedAt: startedAt }, receipts)
    }
    expect(await race(directory, log, 'cleanup', 'recover')).toEqual(['ok', 'ok'])
    const { runs } = await Bun.file(path).json()
    expect(runs).toHaveLength(3)
    expect(runs).toMatchObject([
      { id: 'stale', status: 'failed' },
      { id: 'update', status: 'completed' },
      { id: 'insert', status: 'completed' },
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 20_000)
