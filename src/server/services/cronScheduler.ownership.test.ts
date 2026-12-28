import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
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

function server(directory: string, mode: 'hold' | 'snapshot' | 'run', ...commands: string[]) {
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
