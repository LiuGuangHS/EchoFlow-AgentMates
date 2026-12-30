import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, realpath, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import type { CronTask } from './cronService.js'
import type { TaskRun } from './cronScheduler.js'
import type { ScheduledTaskReceipt } from './scheduledTaskReceipts.js'

let root: string
const children = new Set<Bun.Subprocess>()
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'cron-owner-')))
})
afterEach(async () => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL')
  await Promise.allSettled([...children].map(child => child.exited))
  children.clear()
  await rm(root, { recursive: true, force: true })
})

async function seed(name: string, targets: Record<string, string> = { main: 'shared' }) {
  const directory = join(root, name)
  await mkdir(directory)
  const tasks: CronTask[] = Object.entries(targets).map(([id, targetSessionId]) => ({
    id, revision: 1, createdAt: Date.now() - 120_000, prompt: 'offline', recurring: true,
    cron: '* * * * *', schedule: { kind: 'cron', expression: '* * * * *', timeZone: 'UTC' },
    execution: { kind: 'session', targetSessionId },
  }))
  await Bun.write(join(directory, 'scheduled_tasks.json'), JSON.stringify({ schemaVersion: 1, tasks }))
  return directory
}

async function ledger(directory: string) {
  const receipts = join(directory, 'scheduled_task_receipts')
  const names = (await readdir(receipts)).filter(name => name.endsWith('.json')).sort()
  const claims: ScheduledTaskReceipt[] = await Promise.all(names.map(name => Bun.file(join(receipts, name)).json()))
  const { runs }: { runs: TaskRun[] } = await Bun.file(join(directory, 'scheduled_tasks_log.json')).json()
  const { tasks }: { tasks: CronTask[] } = await Bun.file(join(directory, 'scheduled_tasks.json')).json()
  expect(claims.map(item => item.runId).sort()).toEqual(runs.map(run => run.id).sort())
  return { claims, runs, tasks }
}

function server(directory: string, mode: 'hold' | 'snapshot' | 'run' | 'notify' | 'recover', ...commands: string[]) {
  const cwd = join(root, crypto.randomUUID())
  const env = createSandboxedTestEnvironment(cwd, { CLAUDE_CONFIG_DIR: directory, ECHOFLOW_LOCAL_INDEX: 'off' })
  const fixture = join(import.meta.dir, '__fixtures__', 'cron-owner.ts')
  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', fixture, mode, ...commands], {
    cwd, env, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe',
  })
  children.add(child)
  const stderr = new Response(child.stderr).text()
  const timer = setTimeout(() => child.kill('SIGKILL'), 25_000)
  void child.exited.then(() => clearTimeout(timer))
  async function done() {
    const code = await child.exited
    if (code !== 0) throw new Error(`Cron fixture ${commands} exited ${code}: ${await stderr}`)
    return Bun.file(join(cwd, 'result.json')).json()
  }
  async function waitFor(name: string) {
    while (!await Bun.file(join(cwd, name)).exists()) {
      if (child.exitCode !== null || child.signalCode !== null) {
        await done()
        throw new Error('Cron fixture exited before reaching ' + name)
      }
      await Bun.sleep(10)
    }
  }
  return {
    pid: child.pid,
    done,
    ready: () => waitFor('ready'),
    async crash() {
      child.kill('SIGKILL')
      await child.exited
      await stderr
      children.delete(child)
    },
    async release() {
      await Bun.write(join(cwd, 'ready.release'), '')
      if (mode === 'hold') await waitFor('drained')
      else expect(await done()).toEqual({ deliveries: [], errors: [] })
    },
    async finishOwner() {
      expect(child.exitCode).toBeNull()
      await Bun.write(join(cwd, 'drained.release'), '')
      expect(await done()).toEqual({ deliveries: ['main'], errors: [] })
    },
  }
}

const busyTask = { status: 409, code: 'SCHEDULED_TASK_RUNNING' }
const busyTarget = { status: 409, code: 'SCHEDULED_SESSION_BUSY' }

test('after a hard exit the next scheduler tick repairs a busy lease and sends just the unsubmitted reminder', async () => {
  const data = await seed('reminder')
  const file = join(data, 'scheduled_tasks.json')
  const document = await Bun.file(file).json()
  Object.assign(document.tasks[0], {
    recurring: false, cron: '',
    schedule: { kind: 'once', runAt: '2099-01-01T01:00:00Z', timeZone: 'UTC' },
    notification: { enabled: true, channels: ['telegram'] },
  })
  await Bun.write(file, JSON.stringify(document))
  await Bun.write(join(data, 'adapters.json'), JSON.stringify({
    telegram: { botToken: 'fixture-telegram', allowedUsers: [701, 702] },
  }))
  const sent = Bun.file(join(data, 'sent.txt'))
  const owner = server(data, 'notify', 'main')
  await owner.ready()
  await owner.crash()
  const before = await ledger(data)
  expect(before.claims).toMatchObject([{
    state: 'finished', historyWritten: false, reminders: [{ state: 'unknown' }, { state: 'pending' }],
  }])
  const recovering = server(data, 'recover', 'tick:' + Date.now(), 'tick:' + (Date.now() + 60_000))
  await recovering.ready()
  expect(await sent.text()).toBe('701\n')
  expect((await ledger(data)).claims).toEqual(before.claims)
  // Only the fixture process was killed. Age its abandoned lock instead of
  // waiting a full minute for the normal stale-lock threshold.
  const receipts = join(data, 'scheduled_task_receipts')
  const locks = (await readdir(receipts)).filter(name => name.endsWith('.lock'))
  expect(locks.some(name => name.startsWith('task-'))).toBe(true)
  const expired = new Date(Date.now() - 90_000)
  for (const name of locks) await utimes(join(receipts, name), expired, expired)
  await recovering.release()
  const after = await ledger(data)
  expect(after.runs).toEqual(before.runs)
  expect(after.claims).toMatchObject([{
    historyWritten: true, reminders: [{ state: 'unknown' }, { state: 'accepted' }],
  }])
  expect(after.tasks).toMatchObject([{ enabled: false }])
  expect(await sent.text()).toBe('701\n702\n')
}, 30_000)

test('manual ownership survives acknowledgement, conflicts by task or target, and ends on completion', async () => {
  const data = await seed('shared', { main: 'shared', peer: 'shared', independent: 'other' })
  const owner = server(data, 'hold', 'main')
  await owner.ready()
  const before = await ledger(data)
  expect(before.claims).toMatchObject([{ taskId: 'main', ownerPid: owner.pid, state: 'claimed' }])
  expect(before.runs).toMatchObject([{ taskId: 'main', status: 'running' }])
  expect(await server(data, 'run', 'main', 'peer').done()).toEqual({ deliveries: [], errors: [busyTask, busyTarget] })
  expect(await ledger(data)).toEqual(before)

  expect(await server(data, 'run', 'independent').done()).toEqual({ deliveries: ['independent'], errors: [] })
  const other = await seed('other')
  expect(await server(other, 'run', 'main').done()).toEqual({ deliveries: ['main'], errors: [] })
  expect((await ledger(other)).runs).toMatchObject([{ taskId: 'main', status: 'completed' }])
  await owner.release()
  expect(await server(data, 'run', 'main', 'peer').done()).toEqual({ deliveries: ['main', 'peer'], errors: [] })
  await owner.finishOwner()
  const { runs, claims } = await ledger(data)
  expect(runs.map(run => run.taskId).sort()).toEqual(['independent', 'main', 'main', 'peer'])
  expect(claims.every(item => item.historyWritten && item.run?.status === 'completed')).toBe(true)
}, 60_000)

test('a legacy session cron deferred by another process runs once in a third process, skipping unobserved minutes', async () => {
  const data = await seed('deferred', { main: 'shared', peer: 'shared', offline: 'shared' })
  const file = join(data, 'scheduled_tasks.json')
  const document = await Bun.file(file).json() as { tasks: CronTask[] }
  // Keep all simulated ticks in the past so real admission times cover them.
  const observed = Math.floor(Date.now() / 60_000) * 60_000 - 3 * 60_000
  for (const task of document.tasks) {
    delete task.schedule
    task.createdAt = observed - 60_000
    const due = task.id === 'offline' ? observed + 60_000 : observed
    task.cron = new Date(due).getMinutes() + ' * * * *'
  }
  await Bun.write(file, JSON.stringify(document))

  const owner = server(data, 'hold', 'main')
  await owner.ready()
  const observer = await server(data, 'run', 'tick:' + (observed + 17_000), 'list').done()
  const held = await ledger(data)
  await owner.release()
  await owner.finishOwner()

  const resumed = await server(data, 'run', 'tick:' + (observed + 120_000), 'tick:' + (observed + 180_000), 'list').done()
  const after = await ledger(data)
  expect(observer.deliveries).toEqual([])
  expect(observer.errors).toEqual([])
  expect(held.claims).toMatchObject([{ taskId: 'main', state: 'claimed' }])
  expect(held.runs).toMatchObject([{ taskId: 'main', status: 'running' }])
  expect(resumed.deliveries).toEqual(['peer'])
  expect(resumed.errors).toEqual([])
  const scheduledFor = new Date(observed).toISOString()
  expect(after.claims).toHaveLength(2)
  expect(after.runs).toHaveLength(2)
  expect(after.claims.filter(item => item.taskId !== 'main')).toMatchObject([
    { taskId: 'peer', taskRevision: 1, scheduledFor, state: 'finished', historyWritten: true },
  ])
  expect(after.runs.filter(item => item.taskId !== 'main')).toMatchObject([
    { taskId: 'peer', sessionId: 'shared', scheduledFor, status: 'completed' },
  ])
  expect(observer.tasks).toMatchObject([
    { id: 'main' }, { id: 'peer', nextRunAt: observed, deferredReason: 'session_busy', revision: 1 }, { id: 'offline' },
  ])
  expect(observer.tasks[0]).not.toHaveProperty('deferredReason')
  expect(observer.tasks[1].lastFiredAt).toBeUndefined()
  expect(observer.tasks[2]).not.toHaveProperty('deferredReason')
  for (const task of resumed.tasks) {
    expect(task).not.toHaveProperty('deferredReason')
    expect(task.nextRunAt).toBeUndefined()
  }
}, 60_000)

test('automatic ownership excludes later occurrences and a new revision even after retargeting', async () => {
  const data = await seed('shared')
  const owner = server(data, 'hold', 'tick:' + Date.now())
  await owner.ready()
  const before = await ledger(data)
  expect(before.claims).toMatchObject([{ taskRevision: 1, ownerPid: owner.pid, state: 'claimed' }])
  const later = 'tick:' + (Date.now() + 120_000)
  expect(await server(data, 'run', later).done()).toEqual({ deliveries: [], errors: [] })
  expect(await ledger(data)).toEqual(before)
  expect(await server(data, 'run', 'edit', 'main', later).done()).toEqual({ deliveries: [], errors: [busyTask] })
  const edited = await ledger(data)
  expect(edited.tasks).toMatchObject([{ revision: 2, execution: { targetSessionId: 'replacement' } }])
  expect(edited.tasks[0]?.lastFiredAt).toBe(before.tasks[0]?.lastFiredAt)
  expect(edited.claims).toEqual(before.claims)
  expect(edited.runs).toEqual(before.runs)
  await owner.release()
  expect(await server(data, 'run', 'main').done()).toEqual({ deliveries: ['main'], errors: [] })
  await owner.finishOwner()
  expect((await ledger(data)).claims.map(item => item.taskRevision).sort()).toEqual([1, 2])
}, 60_000)

test('a delayed tick cannot claim an old occurrence after a manual run advanced the schedule', async () => {
  const data = await seed('shared')
  const delayed = server(data, 'snapshot', 'tick:' + Date.now())
  await delayed.ready()
  expect(await server(data, 'run', 'main').done()).toEqual({ deliveries: ['main'], errors: [] })
  const before = await ledger(data)
  expect(before.runs).toMatchObject([{ taskId: 'main', status: 'completed' }])
  await delayed.release()
  expect(await ledger(data)).toEqual(before)
}, 60_000)
