import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finishScheduledTaskReceipt } from './scheduledTaskReceipts.js'

const tasks = 'scheduled_tasks.json'
const log = 'scheduled_tasks_log.json'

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
      if (path === target) writeFileSync('contending', '')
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
