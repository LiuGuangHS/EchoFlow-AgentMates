import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import * as nativeFs from 'node:fs'
import { mkdtemp, mkdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { basename, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { setProjectDirectoryWorkerFactoryForTests } from '../../services/mcp/projectDirectoryIo.js'
import * as launcher from '../../utils/desktopBundledCli.js'
import { sanitizePath } from '../../utils/sessionStoragePortable.js'
import { getEchoFlowInternalDir } from '../../utils/echoFlowConfigRoot.js'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { handleScheduledTasksApi } from '../api/scheduled-tasks.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { CronService, type CronTask } from './cronService.js'
import { CronScheduler, cronScheduler, type TaskRun } from './cronScheduler.js'
import { readScheduledTaskReceipts } from './scheduledTaskReceipts.js'
import { resetScheduledRunReadModelForTests } from './localIndex/scheduledRunReadModel.js'
import { configureScheduledTaskHost } from './scheduledTaskHost.js'
import { configureSessionCollaborationHost, getSessionCollaborationService } from './sessionCollaborationHost.js'
import { sessionService } from './sessionService.js'
import * as handler from '../ws/handler.js'
import * as catalog from './sessionModelCatalog.js'
import { emitSessionTurnEvent, registerSessionTurnAdmissionGuard } from './sessionTurnEvents.js'
import { DesktopUiPreferencesService } from './desktopUiPreferencesService.js'

let root: string
let savedEnv: NodeJS.ProcessEnv
const restores: Array<() => void> = []

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(os.tmpdir(), 'cron-admission-')))
  savedEnv = { ...process.env }
  const environment = createSandboxedTestEnvironment(root, {
    ECHOFLOW_LOCAL_INDEX: 'off',
    CLAUDE_CLI_PATH: join(root, 'fixture-cli.ts'),
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, environment)
  const home = spyOn(os, 'homedir').mockReturnValue(root)
  const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Forbidden network call'))
  restores.push(() => home.mockRestore(), () => fetch.mockRestore())
})

afterEach(async () => {
  await migrationMaintenance.drain()
  for (const restore of restores.splice(0).reverse()) restore()
  await setProjectDirectoryWorkerFactoryForTests()
  await resetScheduledRunReadModelForTests()
  migrationMaintenance.resetForTests()
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, savedEnv)
  await rm(root, { recursive: true, force: true })
})

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function until(check: () => boolean) {
  const deadline = performance.now() + 4_000
  while (!check() && performance.now() < deadline) await Bun.sleep(5)
  expect(check()).toBe(true)
}

async function tasks(cron: CronService, recurring: boolean, kind?: 'new-session' | 'session', prefix = 'project') {
  const created: CronTask[] = []
  for (let i = 0; i < 24; i++) {
    const folderPath = join(root, `${prefix}-${i}`)
    await mkdir(folderPath)
    created.push(await cron.createTask({
      cron: '* * * * *', prompt: 'fixture only', recurring, folderPath,
      notification: { enabled: false, channels: [] },
      ...(kind ? {
        execution: kind === 'session' ? { kind, targetSessionId: `target-${i}` } : { kind },
        sourceSessionId: kind === 'new-session' ? 'fixture-source' : undefined,
      } : {}),
    }))
  }
  return created
}

function stubCli(scheduler: CronScheduler, completion = deferred<number>(), hooks?: {
  stdoutClosed?: Promise<void>
  spawned?(): void
  write?(): void
  kill?(): void
}) {
  const launched: string[] = []
  const environment = spyOn(scheduler as any, 'buildTaskChildEnv').mockResolvedValue({ HOME: root, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR })
  const spawn = spyOn(Bun, 'spawn').mockImplementation(((_args: unknown, options: { cwd: string }) => {
    launched.push(options.cwd)
    hooks?.spawned?.()
    return {
      pid: -1,
      stdin: { write() { hooks?.write?.() }, end() {} },
      stdout: new ReadableStream({ async start(controller) {
        if (hooks?.stdoutClosed) {
          await hooks.stdoutClosed
          controller.close()
          return
        }
        await completion.promise
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: 'result', is_error: false, result: 'fixture only' }) + '\n'))
        controller.close()
      } }),
      stderr: new ReadableStream({ start(controller) { controller.close() } }),
      exited: completion.promise,
      kill: hooks?.kill ?? (() => completion.resolve(0)),
    }
  }) as any)
  restores.push(() => environment.mockRestore(), () => spawn.mockRestore())
  return { launched, completion, environment, spawn }
}

function observeStandalone(scheduler: CronScheduler) {
  const pending: Promise<TaskRun>[] = []
  const finished: TaskRun[] = []
  const execute = scheduler.executeTask.bind(scheduler)
  const spy = spyOn(scheduler, 'executeTask').mockImplementation((...args) => {
    const result = execute(...args)
    pending.push(result)
    void result.then(run => finished.push(run), () => {})
    return result
  })
  restores.push(() => spy.mockRestore())
  return { pending, finished }
}

async function holdDirectoryWorkers() {
  const gate = new Int32Array(new SharedArrayBuffer(8))
  await setProjectDirectoryWorkerFactoryForTests(script => new Worker(`
    const { workerData } = require('node:worker_threads');
    const nativeFs = require('node:fs');
    const gate = new Int32Array(workerData.gate);
    const original = nativeFs.statSync;
    nativeFs.statSync = function(path, ...args) {
      Atomics.store(gate, 0, 1);
      Atomics.wait(gate, 1, 0);
      return original.call(nativeFs, path, ...args);
    };
    ${script}
  `, { eval: true, workerData: { gate: gate.buffer } }))
  return {
    entered: () => !!Atomics.load(gate, 0),
    release: () => { Atomics.store(gate, 1, 1); Atomics.notify(gate, 1) },
  }
}

test.each([true, false])('one tick admits all valid standalone tasks while their CLI remains concurrent (recurring=%s)', async recurring => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const created = await tasks(cron, recurring)
  const cli = stubCli(scheduler)
  const observed = observeStandalone(scheduler)
  const now = new Date()
  try {
    await scheduler.tick(now)
    expect(observed.pending).toHaveLength(created.length)
    expect(scheduler.hasActiveWork()).toBe(true)
    await scheduler.tick(now)
    expect(observed.pending).toHaveLength(created.length)
    await until(() => cli.launched.length + observed.finished.length === created.length)
    // Every CLI starts before any CLI is released: only preparation may queue.
    expect(cli.launched.toSorted()).toEqual(created.map(task => task.folderPath!).toSorted())
    expect(observed.finished).toHaveLength(0)
    cli.completion.resolve(0)
    expect((await Promise.all(observed.pending)).every(run => run.status === 'completed')).toBe(true)
    expect((await cron.listTasks()).every(task => recurring ? task.enabled !== false : task.enabled === false)).toBe(true)
    await scheduler.tick(now)
    // A separate scheduler must honor the persisted lastFiredAt as well.
    await new CronScheduler(cron).tick(now)
    expect(cli.launched).toHaveLength(created.length)
    await until(() => !scheduler.hasActiveWork())
    expect(await scheduler.getRecentRuns(100)).toHaveLength(created.length)
  } finally {
    cli.completion.resolve(0)
    await Promise.allSettled(observed.pending)
    scheduler.stop()
  }
})

function installSessionHost(blockProcesses = true) {
  const blockSpawn = blockProcesses ? spyOn(Bun, 'spawn').mockImplementation(() => { throw new Error('Forbidden process spawn') }) : undefined
  const state = spyOn(handler, 'getSessionTurnState').mockReturnValue('idle')
  const runtime = spyOn(handler, 'getCollaborationRuntime').mockResolvedValue({ providerId: 'fixture', modelId: 'fixture-model' })
  const validate = spyOn(catalog, 'validateSessionRuntime').mockImplementation(async value => value)
  const resolve = spyOn(catalog, 'resolveSessionRuntime').mockResolvedValue({ providerId: 'fixture', modelId: 'fixture-model' } as any)
  const source = spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(async () => ({ workDir: root, permissionMode: 'default' }) as any)
  const summary = spyOn(sessionService, 'getSessionSummary').mockResolvedValue({ id: 'fixture-target' } as any)
  const directory = spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(root)
  const deliveries: Array<() => void> = []
  const send = spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async (id, _content, options) => {
    emitSessionTurnEvent({ type: 'output', sessionId: id, message: { type: 'system', subtype: 'session_message_receipt', message_id: options.messageId, status: 'consumed' } })
    deliveries.push(() => emitSessionTurnEvent({ type: 'output', sessionId: id, message: { type: 'result', is_error: false, result: 'fixture only' } }))
    return { status: 'queued' }
  })
  restores.push(...[state, runtime, validate, resolve, source, summary, directory, send].map(spy => () => spy.mockRestore()))
  restores.push(configureScheduledTaskHost('127.0.0.1', 1))
  if (blockSpawn) restores.push(() => blockSpawn.mockRestore())
  return { deliveries, blockSpawn, state, directory, source, summary, resolve }
}

function taskRequest(taskId: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown) {
  const url = new URL(`http://localhost/api/scheduled-tasks/${taskId}${method === 'POST' ? '/run' : ''}`)
  const request = new Request(url, { method, body: body === undefined ? undefined : JSON.stringify(body) })
  return handleScheduledTasksApi(request, url, url.pathname.slice(1).split('/'))
}

function runNow(taskId: string) {
  return taskRequest(taskId, 'POST')
}

async function pendingStandaloneActivation() {
  const marker = join(root, '.installing')
  await Bun.write(marker, '')
  process.env.ECHOFLOW_STANDALONE_INSTALL_MARKER = marker
  return marker
}

test('standalone activation defers the first scan and manual admission, then consumes a due one-shot once', async () => {
  const marker = await pendingStandaloneActivation()
  const cron = new CronService()
  const task = await cron.createTask({ cron: '* * * * *', prompt: 'fixture', folderPath: root, recurring: false })
  const log = join(process.env.CLAUDE_CONFIG_DIR!, 'scheduled_tasks_log.json')
  const stale = { id: 'stale', taskId: 'old', startedAt: '2000-01-01T00:00:00Z', status: 'running' }
  const original = JSON.stringify({ runs: [stale] })
  await Bun.write(log, original)
  const cli = stubCli(cronScheduler)
  cli.completion.resolve(0)
  const scans = spyOn(CronService.prototype, 'listTasks')
  restores.push(() => scans.mockRestore())
  try {
    cronScheduler.start()
    cronScheduler.start()
    await cronScheduler.tick()
    expect(scans).not.toHaveBeenCalled()
    await migrationMaintenance.drain()
    expect(await Bun.file(log).text()).toBe(original)
    const response = await runNow(task.id)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: 'SCHEDULED_TASK_UNAVAILABLE' })
    expect(cli.launched).toEqual([])
    expect(await cron.getTask(task.id)).toEqual(task)
    expect(await cronScheduler.getTaskRuns(task.id)).toEqual([])

    await unlink(marker)
    await until(() => cli.launched.length === 1)
    await migrationMaintenance.drain()
    expect(await cronScheduler.getRunDetail('stale')).toMatchObject({ status: 'failed' })
    expect(await cron.getTask(task.id)).toMatchObject({ enabled: false })
    expect(await cronScheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'completed' }])

    cronScheduler.stop()
    cronScheduler.start()
    await cronScheduler.tick(new Date(Date.now() + 60_000))
    await migrationMaintenance.drain()
    expect(cli.launched).toEqual([root])
  } finally {
    cronScheduler.stop()
    await migrationMaintenance.drain()
  }
})

function observeActivation() {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const scans = spyOn(cron, 'listTasks')
  const nativeWatch = nativeFs.watch
  const watch = spyOn(nativeFs, 'watch')
  restores.push(() => scans.mockRestore(), () => watch.mockRestore(), () => scheduler.stop())
  return { scheduler, scans, nativeWatch, watch }
}

test.each(['stop', 'stopAndWait'] as const)('standalone activation releases the watcher on %s and ignores late changes', async stop => {
  const marker = await pendingStandaloneActivation()
  const { scheduler, scans, nativeWatch, watch } = observeActivation()
  const watcher = nativeWatch(root)
  const close = spyOn(watcher, 'close')
  restores.push(() => close.mockRestore())
  watch.mockReturnValueOnce(watcher)
  scheduler.start()
  scheduler.start()
  watcher.emit('change', 'rename', 'unrelated')
  expect(watch).toHaveBeenCalledTimes(1)
  await scheduler[stop]()
  expect(close).toHaveBeenCalledTimes(1)
  await scheduler.tick()
  await unlink(marker)
  watcher.emit('change', 'rename', '.installing')
  expect(scans).not.toHaveBeenCalled()
})

test('standalone activation rechecks a marker removed during watcher registration', async () => {
  const marker = await pendingStandaloneActivation()
  const { scheduler, scans, nativeWatch, watch } = observeActivation()
  watch.mockImplementationOnce(() => {
    nativeFs.unlinkSync(marker)
    return nativeWatch(root)
  })
  scheduler.start()
  expect(scans).toHaveBeenCalledTimes(1)
  await scans.mock.results[0]?.value
})

test.each(['register', 'change'])('standalone activation survives a watcher error on %s without opening the gate early', async phase => {
  const marker = await pendingStandaloneActivation()
  const { scheduler, scans, nativeWatch, watch } = observeActivation()
  if (phase === 'register') {
    watch.mockImplementationOnce(() => { throw new Error('fixture unavailable watch') })
    scheduler.start()
  } else {
    const watcher = nativeWatch(root)
    watch.mockReturnValueOnce(watcher)
    scheduler.start()
    watcher.emit('error', new Error('fixture lost watch'))
  }
  await scheduler.tick()
  expect(scans).not.toHaveBeenCalled()
  await unlink(marker)
  await until(() => scans.mock.calls.length === 1)
  await scans.mock.results[0]?.value
})

test('phone checks the local session before admission and a manual one-shot stays complete after restart', async () => {
  const cron = new CronService()
  const due = new Date('2099-01-01T12:00:00Z')
  const task = await cron.createTask({
    prompt: 'phone fixture', enabled: true,
    schedule: { kind: 'once', runAt: due.toISOString(), timeZone: 'UTC' },
    execution: { kind: 'session', targetSessionId: crypto.randomUUID() },
  })
  const { deliveries, state, directory, source } = installSessionHost()
  const mobile = spyOn(launcher, 'isMobileSidecar').mockReturnValue(true)
  const create = spyOn(sessionService, 'createSession')
  restores.push(() => mobile.mockRestore(), () => create.mockRestore())
  process.env.CLAUDE_APP_ROOT = root
  const project = join(root, 'project')
  await mkdir(project)
  const run = () => taskRequest(task.id, 'POST', { expectedRevision: task.revision })
  try {
    directory.mockResolvedValue(project)
    const launch = {
      workDir: project, projectDir: sanitizePath(project), filePath: join(project, 'fixture.jsonl'),
      transcriptMessageCount: 0, customTitle: null,
    }
    source.mockResolvedValueOnce(null)
    expect((await run()).status).toBe(400)
    source.mockResolvedValueOnce({ ...launch, projectDir: 'other' })
    expect((await run()).status).toBe(400)
    expect(state).not.toHaveBeenCalled()
    source.mockResolvedValue(launch)
    state.mockReturnValue('running')
    expect((await run()).status).toBe(409)
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
    expect(await cronScheduler.getTaskRuns(task.id)).toHaveLength(0)
    expect(await cron.listTasks()).toEqual([task])
    state.mockReturnValue('idle')
    expect((await run()).status).toBe(200)
    await until(() => deliveries.length === 1)
    expect((await run()).status).toBe(409)
    deliveries[0]!()
    await migrationMaintenance.drain()
    expect(await cron.getTask(task.id)).toMatchObject({ enabled: false, scheduleState: 'completed' })
    await cronScheduler.stopAndWait()
    await cronScheduler.resumeMobileTasks()
    await Promise.all([cronScheduler.tick(due), cronScheduler.tick(due)])
    await until(() => !cronScheduler.hasActiveWork() || deliveries.length > 1)
    expect(deliveries).toHaveLength(1)
    await migrationMaintenance.drain()
    expect(create).not.toHaveBeenCalled()
    expect(await cronScheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'completed' }])
    expect(await readScheduledTaskReceipts()).toHaveLength(1)
  } finally {
    cronScheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('a phone edit invalidates desktop run and delete confirmations before any delivery', async () => {
  const cron = new CronService()
  const task = await cron.createTask({
    cron: '* * * * *', prompt: 'original', recurring: true,
    execution: { kind: 'session', targetSessionId: 'fixture-target' },
  })
  const { deliveries } = installSessionHost()
  const original = { expectedRevision: task.revision }
  try {
    const edit = await taskRequest(task.id, 'PUT', {
      ...original, schedule: { kind: 'cron', expression: '30 8 * * *', timeZone: 'UTC' },
    })
    expect(edit.status).toBe(200)
    const { task: edited } = await edit.json() as { task: CronTask }
    for (const method of ['POST', 'DELETE'] as const) {
      const response = await taskRequest(task.id, method, original)
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ error: 'CONFLICT' })
    }
    expect(deliveries).toHaveLength(0)
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
    expect(await cronScheduler.getTaskRuns(task.id)).toHaveLength(0)
    expect(await cron.getTask(task.id)).toMatchObject({ revision: edited.revision, schedule: edited.schedule })
    expect((await cron.getTask(task.id))?.lastFiredAt).toBeUndefined()

    expect((await taskRequest(task.id, 'POST', { expectedRevision: edited.revision })).status).toBe(200)
    await until(() => deliveries.length === 1)
    deliveries[0]!()
    await migrationMaintenance.drain()
    expect((await taskRequest(task.id, 'DELETE', { expectedRevision: edited.revision })).status).toBe(200)
    expect(await cron.getTask(task.id)).toBeUndefined()
  } finally {
    cronScheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('an edit after receipt claim blocks admission without completing the edited one-shot', async () => {
  const cron = new CronService()
  const task = await cron.createTask({
    prompt: 'original', enabled: true,
    schedule: { kind: 'once', runAt: '2099-01-01T12:00:00Z', timeZone: 'UTC' },
    execution: { kind: 'session', targetSessionId: 'fixture-target' },
  })
  const { deliveries } = installSessionHost()
  const receipts = await import('./scheduledTaskReceipts.js')
  const claim = receipts.claimScheduledTaskReceipt
  const edit = spyOn(receipts, 'claimScheduledTaskReceipt').mockImplementationOnce(async (receipt, directory) => {
    const claimed = await claim(receipt, directory)
    await cron.updateTask(task.id, { prompt: 'changed before delivery' })
    return claimed
  })
  restores.push(() => edit.mockRestore())
  try {
    const response = await taskRequest(task.id, 'POST', { expectedRevision: task.revision })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'CONFLICT' })
    expect(deliveries).toHaveLength(0)
    expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', historyWritten: true }])
    expect(await cronScheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'failed' }])
    const current = await cron.getTask(task.id)
    expect(current).toMatchObject({ enabled: true, revision: 2, scheduleState: 'active' })
    expect(current?.lastFiredAt).toBeUndefined()
  } finally {
    cronScheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('an edit while resolving the model returns a conflict before creating a new session', async () => {
  const cron = new CronService()
  const task = await cron.createTask({
    prompt: 'original', enabled: true, folderPath: root, providerId: 'fixture', permissionMode: 'default',
    schedule: { kind: 'once', runAt: '2099-01-01T12:00:00Z', timeZone: 'UTC' },
    execution: { kind: 'new-session' },
  })
  const { deliveries, resolve } = installSessionHost()
  const create = spyOn(sessionService, 'createSession')
  restores.push(() => create.mockRestore())
  resolve.mockImplementationOnce(async (_input, parent) => {
    await cron.updateTask(task.id, { prompt: 'edited' })
    return parent
  })
  const response = await taskRequest(task.id, 'POST', { expectedRevision: task.revision })
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ error: 'CONFLICT' })
  expect(create).not.toHaveBeenCalled()
  expect(deliveries).toHaveLength(0)
  const current = await cron.getTask(task.id)
  expect(current).toMatchObject({ prompt: 'edited', enabled: true, revision: 2, scheduleState: 'active' })
  expect(current?.lastFiredAt).toBeUndefined()
})

test('manual actions accept the phone request shapes and reject malformed revision guards', async () => {
  const cron = new CronService()
  const task = await cron.createTask({ cron: '* * * * *', prompt: 'fixture only', recurring: true, folderPath: root })
  const cli = stubCli(cronScheduler)
  try {
    for (const body of [null, { expectedRevision: '1' }, { expectedRevision: 0 }, { expectedRevision: 1.5 }, { revision: 1 }]) {
      for (const method of ['POST', 'DELETE'] as const) {
        expect((await taskRequest(task.id, method, body)).status).toBe(400)
      }
    }
    expect(cli.launched).toHaveLength(0)
    expect((await taskRequest(task.id, 'POST', {})).status).toBe(200)
    expect(cli.launched).toEqual([root])
    cli.completion.resolve(0)
    await migrationMaintenance.drain()
    expect((await taskRequest(task.id, 'DELETE')).status).toBe(200)
    expect(await cron.getTask(task.id)).toBeUndefined()
  } finally {
    cli.completion.resolve(0)
    await migrationMaintenance.drain()
    cronScheduler.stop()
  }
})

test('a manual CLI run cannot launch or consume a one-shot changed during environment preparation', async () => {
  const cron = new CronService()
  const task = await cron.createTask({
    cron: '* * * * *', prompt: 'old', enabled: true, recurring: false, folderPath: root,
  })
  const cli = stubCli(cronScheduler)
  cli.environment.mockImplementationOnce(async () => {
    await cron.updateTask(task.id, { prompt: 'new' })
    return { HOME: root }
  })
  try {
    const refused = await taskRequest(task.id, 'POST', { expectedRevision: task.revision })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ error: 'CONFLICT' })
    expect(cli.launched).toHaveLength(0)
    const current = await cron.getTask(task.id)
    expect(current).toMatchObject({ prompt: 'new', enabled: true, revision: 2 })
    expect(current?.lastFiredAt).toBeUndefined()
    expect((await cronScheduler.getTaskRuns(task.id)).some(run => run.status === 'running')).toBe(false)
  } finally {
    cli.completion.resolve(0)
    await migrationMaintenance.drain()
    cronScheduler.stop()
  }
})

test('an explicit manual CLI run can execute a paused task without resuming its schedule', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const task = await cron.createTask({ cron: '* * * * *', prompt: 'fixture only', recurring: true, folderPath: root, enabled: false })
  const cli = stubCli(scheduler)
  cli.completion.resolve(0)
  const result = await scheduler.executeTask(task, { createSession: true })
  expect(result.status).toBe('completed')
  expect(cli.launched).toHaveLength(1)
  expect(await cron.getTask(task.id)).toMatchObject({ enabled: false, lastFiredAt: result.startedAt })
})

test.each(['manual', 'automatic'])('%s standalone completion retires a renamed one-shot exactly once', async mode => {
  const cron = new CronService()
  const task = await cron.createTask({
    cron: '* * * * *', prompt: 'fixture only', folderPath: root, enabled: true, recurring: false,
  })
  const cli = stubCli(cronScheduler)
  const now = new Date()
  try {
    if (mode === 'manual') expect((await runNow(task.id)).status).toBe(200)
    else await cronScheduler.tick(now)
    await until(() => cli.launched.length === 1)
    await cron.updateTask(task.id, { name: 'renamed' })
    cli.completion.resolve(0)
    await migrationMaintenance.drain()
    await cronScheduler.tick(new Date(now.getTime() + 60_000))
    await migrationMaintenance.drain()
    expect(cli.launched).toHaveLength(1)
    expect(await cron.getTask(task.id)).toMatchObject({ name: 'renamed', enabled: false })
  } finally {
    cli.completion.resolve(0)
    cronScheduler.stop()
    await migrationMaintenance.drain()
  }
})

test.each(['cron', 'recurring', 'resume', 'once'])('standalone completion preserves a new %s schedule', async change => {
  const cron = new CronService()
  const task = await cron.createTask({
    cron: '* * * * *', prompt: 'fixture only', folderPath: root, enabled: true, recurring: false,
  })
  const cli = stubCli(cronScheduler)
  try {
    await cronScheduler.tick()
    await until(() => cli.launched.length === 1)
    if (change === 'cron') await cron.updateTask(task.id, { cron: '30 8 * * *' })
    if (change === 'recurring') await cron.updateTask(task.id, { recurring: true })
    if (change === 'once') await cron.updateTask(task.id, {
      schedule: { kind: 'once', runAt: '2099-01-01T08:00:00Z', timeZone: 'UTC' },
    })
    if (change === 'resume') {
      await cron.updateTask(task.id, { enabled: false })
      await cron.updateTask(task.id, { enabled: true })
    }
    const edited = await cron.getTask(task.id)
    cli.completion.resolve(0)
    await migrationMaintenance.drain()
    expect(await cron.getTask(task.id)).toEqual(edited)
  } finally {
    cli.completion.resolve(0)
    cronScheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('a delayed automatic CLI cannot repeat an occurrence another scheduler has already started', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const other = new CronScheduler(new CronService())
  const task = await cron.createTask({ cron: '* * * * *', prompt: 'fixture only', recurring: true, folderPath: root })
  const cli = stubCli(scheduler)
  const environment = spyOn(other as any, 'buildTaskChildEnv').mockResolvedValue({ HOME: root })
  restores.push(() => environment.mockRestore())
  const gate = deferred()
  let preparing = false
  cli.environment.mockImplementationOnce(async () => {
    preparing = true
    await gate.promise
    return { HOME: root }
  })
  cli.completion.resolve(0)
  try {
    const now = new Date()
    await scheduler.tick(now)
    await until(() => preparing)
    await other.tick(now)
    await until(() => !other.hasActiveWork())
    gate.resolve()
    await migrationMaintenance.drain()
    expect(cli.launched).toHaveLength(1)
    const fired = (await cron.getTask(task.id))!.lastFiredAt!
    await scheduler.tick(new Date(Date.parse(fired) + 60_000))
    await migrationMaintenance.drain()
    expect(cli.launched).toHaveLength(2)
  } finally {
    gate.resolve()
    scheduler.stop()
    other.stop()
    await migrationMaintenance.drain()
  }
})

test.each(['edit', 'pause', 'delete'])('an automatic CLI cannot start after a concurrent %s during preparation', async change => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const task = await cron.createTask({
    cron: '* * * * *', prompt: 'original', folderPath: root, enabled: true, recurring: false,
  })
  const cli = stubCli(scheduler)
  cli.environment.mockImplementationOnce(async () => {
    if (change === 'delete') await cron.deleteTask(task.id)
    else if (change === 'pause') await cron.updateTask(task.id, { enabled: false })
    else await cron.updateTask(task.id, { prompt: 'edited', recurring: true })
    return { HOME: root }
  })
  try {
    cli.completion.resolve(0)
    const now = new Date()
    await scheduler.tick(now)
    await migrationMaintenance.drain()
    expect(cli.launched).toHaveLength(0)
    expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'failed' }])
    const current = await cron.getTask(task.id)
    expect(current?.lastFiredAt).toBeUndefined()
    if (change === 'delete') expect(current).toBeUndefined()
    else expect(current).toMatchObject({ enabled: change !== 'pause', revision: 2 })
    if (change === 'edit') {
      await scheduler.tick(new Date(now.getTime() + 60_000))
      await migrationMaintenance.drain()
      expect(cli.launched).toHaveLength(1)
      expect(await scheduler.getTaskRuns(task.id)).toContainEqual(expect.objectContaining({ prompt: 'edited', status: 'completed' }))
    }
  } finally {
    scheduler.stop()
    await migrationMaintenance.drain()
  }
})

async function sessionOneShot(cron: CronService) {
  const task = await cron.createTask({
    prompt: 'fixture only', enabled: true,
    schedule: { kind: 'once', runAt: '2099-01-01T12:00:00Z', timeZone: 'UTC' },
    execution: { kind: 'session', targetSessionId: 'fixture-target' },
    notification: { enabled: true, channels: ['desktop'] },
  })
  const { deliveries, directory } = installSessionHost()
  const notifications = await import('./notificationService.js')
  const notify = spyOn(notifications, 'sendTaskNotification').mockResolvedValue(undefined)
  restores.push(() => notify.mockRestore())
  return { task, deliveries, directory, notify, due: new Date('2099-01-01T12:00:01Z') }
}

test('an unreadable collaboration store defers a one-shot until host recovery', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const { task, deliveries, notify, due } = await sessionOneShot(cron)
  const directory = join(getEchoFlowInternalDir(), 'session-collaboration')
  const state = join(directory, 'state.json')
  await mkdir(directory, { recursive: true })
  await writeFile(state, '{broken')
  let dispose = configureSessionCollaborationHost('127.0.0.1', 1)
  try {
    await expect(getSessionCollaborationService()).rejects.toThrow()
    expect((await runNow(task.id)).status).toBe(503)
    await scheduler.tick(due)
    await until(() => !scheduler.hasActiveWork() || deliveries.length > 0)
    expect(deliveries).toHaveLength(0)
    expect(await cron.getTask(task.id)).toEqual(task)
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
    expect(await scheduler.getTaskRuns(task.id)).toHaveLength(0)
    expect(notify).not.toHaveBeenCalled()

    dispose()
    await writeFile(state, JSON.stringify({ version: 1, members: {}, messages: [] }))
    dispose = configureSessionCollaborationHost('127.0.0.1', 1)
    const later = new Date(due.getTime() + 60_000)
    await scheduler.tick(later)
    await until(() => deliveries.length === 1)
    deliveries[0]!()
    await migrationMaintenance.drain()
    await scheduler.tick(later)
    await migrationMaintenance.drain()
    expect(deliveries).toHaveLength(1)
    expect(notify).toHaveBeenCalledTimes(1)
    expect((await cron.getTask(task.id))?.scheduleState).toBe('completed')
    expect(await scheduler.getTaskRuns(task.id)).toMatchObject([
      { status: 'completed', scheduledFor: '2099-01-01T12:00:00.000Z' },
    ])
    expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', historyWritten: true }])
  } finally {
    scheduler.stop()
    cronScheduler.stop()
    await migrationMaintenance.drain()
    dispose()
  }
})

test.each(['pause', 'stop', 'migration', 'host replacement'])('a pending collaboration check cannot claim a one-shot after %s', async change => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const { task, deliveries, notify, due } = await sessionOneShot(cron)
  const capacity = deferred<boolean>()
  let checking = false
  restores.push(registerSessionTurnAdmissionGuard(async () => { throw new Error('Unexpected admission') }, async () => {
    checking = true
    return capacity.promise
  }))
  try {
    await scheduler.tick(due)
    await until(() => checking)
    if (change === 'pause') await cron.updateTask(task.id, { enabled: false })
    if (change === 'stop') scheduler.stop()
    if (change === 'migration') migrationMaintenance.begin()
    if (change === 'host replacement') restores.push(configureScheduledTaskHost('127.0.0.1', 2))
    capacity.resolve(true)
    await until(() => !scheduler.hasActiveWork() || deliveries.length > 0)
    expect(deliveries).toHaveLength(0)
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
    expect(await scheduler.getTaskRuns(task.id)).toHaveLength(0)
    expect(notify).not.toHaveBeenCalled()
    const current = await cron.getTask(task.id)
    expect(current?.scheduleState).toBe(change === 'pause' ? 'paused' : 'active')
    expect(current?.lastFiredAt).toBeUndefined()
  } finally {
    capacity.resolve(false)
    scheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('host replacement after claim prevents stale delivery and recovery replay', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const { task, deliveries, directory, notify, due } = await sessionOneShot(cron)
  directory.mockImplementationOnce(async () => {
    restores.push(configureScheduledTaskHost('127.0.0.1', 2))
    return root
  })
  try {
    await scheduler.tick(due)
    await until(() => !scheduler.hasActiveWork() || deliveries.length > 0)
    expect(directory).toHaveBeenCalledTimes(1)
    expect(deliveries).toHaveLength(0)
    expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', admitted: true, historyWritten: true }])
    await recoverTwice(scheduler)
    await scheduler.tick(due)
    await until(() => !scheduler.hasActiveWork() || deliveries.length > 0)
    expect(deliveries).toHaveLength(0)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'failed' }])
  } finally {
    scheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('only a busy conversation can defer a legacy match, not a failed capacity probe', async () => {
  const service = new CronService()
  const scheduler = new CronScheduler(service)
  const created = await service.createTask({
    prompt: 'Resume only the original minute', cron: '* * * * *', recurring: true,
    execution: { kind: 'session', targetSessionId: 'fixture-target' },
  })
  const { state, deliveries } = installSessionHost()
  let checks = 0
  restores.push(registerSessionTurnAdmissionGuard(async () => { throw new Error('Unexpected admission') }, async () => {
    checks++
    return false
  }))
  const at = Math.floor(Date.now() / 60_000) * 60_000
  try {
    await scheduler.tick(new Date(at))
    await migrationMaintenance.drain()
    expect(checks).toBe(1)
    expect(await service.getTask(created.id)).toEqual(created)
    state.mockReturnValue('running')
    await scheduler.tick(new Date(at))
    await migrationMaintenance.drain()
    expect(await service.getTask(created.id)).toMatchObject({ deferredReason: 'session_busy', nextRunAt: at })
    expect(checks).toBe(1)
    expect(deliveries).toHaveLength(0)
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
  } finally {
    scheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('a fourth worker waits for capacity before claiming a scheduled one-shot', async () => {
  const directory = join(getEchoFlowInternalDir(), 'session-collaboration')
  await mkdir(directory, { recursive: true })
  const workers = ['one', 'two', 'three', 'fixture-target']
  const members = Object.fromEntries(workers.map(sessionId => [sessionId, {
    sessionId, rootSessionId: 'lead', parentSessionId: 'lead', state: 'idle', stopped: false,
  }]))
  await writeFile(join(directory, 'state.json'), JSON.stringify({ version: 1, revision: 1, members, messages: [] }))
  restores.push(configureSessionCollaborationHost('127.0.0.1', 1))
  const collaboration = await getSessionCollaborationService()
  for (const id of workers.slice(0, 3)) await collaboration.onSessionState(id, 'running')
  await collaboration.onSessionState('three', 'blocked')
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const { task, deliveries, notify, due } = await sessionOneShot(cron)
  try {
    await scheduler.tick(due)
    await until(() => !scheduler.hasActiveWork() || deliveries.length > 0)
    expect(deliveries).toHaveLength(0)
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
    expect(await scheduler.getTaskRuns(task.id)).toHaveLength(0)
    expect(await cron.getTask(task.id)).toEqual(task)
    expect(notify).not.toHaveBeenCalled()
    expect((await runNow(task.id)).status).toBe(409)
    await collaboration.onSessionState('one', 'idle')
    await scheduler.tick(due)
    await until(() => deliveries.length === 1)
    deliveries[0]!()
    await migrationMaintenance.drain()
    expect((await cron.getTask(task.id))?.scheduleState).toBe('completed')
    expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'completed' }])
    await scheduler.tick(due)
    await migrationMaintenance.drain()
    expect(deliveries).toHaveLength(1)
  } finally {
    scheduler.stop()
    cronScheduler.stop()
    await migrationMaintenance.drain()
  }
})

async function recoverTwice(scheduler: CronScheduler) {
  const recovery = scheduler as unknown as { recoverSessionTaskReceipts(): Promise<void> }
  await recovery.recoverSessionTaskReceipts()
  await recovery.recoverSessionTaskReceipts()
}

async function failNextTaskWrite(interrupt?: string) {
  const fs = await import('node:fs/promises')
  const rename = fs.rename
  let rejected = false
  let interrupted = false
  const write = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    const target = String(to)
    if (!rejected && target.endsWith('scheduled_tasks.json')) {
      rejected = true
      throw Object.assign(new Error('fixture: task write failed'), { code: 'EIO' })
    }
    if (rejected && !interrupted && (
      (interrupt === 'history' && target.endsWith('scheduled_tasks_log.json')) ||
      (interrupt === 'receipt' && target.includes('scheduled_task_receipts'))
    )) {
      interrupted = true
      throw new Error(`fixture: interrupted ${interrupt}`)
    }
    return rename(from, to)
  })
  restores.push(() => write.mockRestore())
  return () => rejected
}

test.each(['legacy', 'once'])('a %s standalone one-shot survives a lost completion write without replay on restart', async kind => {
  const cron = new CronService()
  const due = new Date('2099-01-01T12:00:00Z')
  const task = await cron.createTask({
    prompt: 'fixture', folderPath: root, enabled: true, recurring: false,
    ...(kind === 'once'
      ? { schedule: { kind: 'once' as const, runAt: due.toISOString(), timeZone: 'UTC' } }
      : { cron: '* * * * *' }),
  })
  const cli = stubCli(cronScheduler)
  const restarted = new CronScheduler(new CronService())
  const environment = spyOn(restarted as any, 'buildTaskChildEnv').mockResolvedValue({ HOME: root })
  restores.push(() => environment.mockRestore())
  try {
    expect((await taskRequest(task.id, 'POST', { expectedRevision: task.revision })).status).toBe(200)
    expect((await runNow(task.id)).status).toBe(409)
    await restarted.tick(due)
    await until(() => !restarted.hasActiveWork())
    expect((await cron.getTask(task.id))?.enabled).toBe(true)
    const rejected = await failNextTaskWrite()
    cli.completion.resolve(0)
    await migrationMaintenance.drain()
    expect(rejected()).toBe(true)
    const runs = await restarted.getTaskRuns(task.id)
    expect(runs).toMatchObject([{ status: 'completed', exitCode: 0 }])
    expect(await cron.getTask(task.id)).toMatchObject({ enabled: true, lastFiredAt: runs[0]!.startedAt })

    await Promise.all([restarted.tick(due), cronScheduler.tick(due)])
    await migrationMaintenance.drain()
    await restarted.tick(new Date(due.getTime() + 60_000))
    await migrationMaintenance.drain()
    expect(cli.launched).toEqual([root])
    expect(await restarted.getTaskRuns(task.id)).toEqual(runs)
    expect(await cron.getTask(task.id)).toMatchObject({ enabled: false, revision: 2 })
    expect((await taskRequest(task.id, 'POST', { expectedRevision: task.revision })).status).toBe(409)
  } finally {
    cli.completion.resolve(0)
    cronScheduler.stop()
    restarted.stop()
    await migrationMaintenance.drain()
  }
})

test.each(['legacy', 'once'])('changing the %s schedule after a lost completion write arms the new time', async kind => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const task = await cron.createTask({ cron: '* * * * *', prompt: 'fixture', folderPath: root, recurring: false, enabled: true })
  const cli = stubCli(scheduler)
  const run = scheduler.executeTask(task)
  try {
    await until(() => cli.launched.length === 1)
    const rejected = await failNextTaskWrite()
    cli.completion.resolve(0)
    const finished = await run
    expect(finished.status).toBe('completed')
    expect(rejected()).toBe(true)
    // Coarse clocks can give the edit and the previous admission the same timestamp.
    setSystemTime(new Date(finished.startedAt))
    restores.push(() => setSystemTime())
    const due = new Date(2099, 0, 1, 12, 30)
    const change = kind === 'once'
      ? { schedule: { kind: 'once' as const, runAt: due.toISOString(), timeZone: 'UTC' } }
      : { cron: '30 12 * * *' }
    await cron.updateTask(task.id, change, { expectedRevision: task.revision })
    await scheduler.tick(new Date(due.getTime() - 60_000))
    await migrationMaintenance.drain()
    expect(cli.launched).toHaveLength(1)
    const fail = spyOn(cron, 'updateTask').mockRejectedValueOnce(new Error('fixture: second completion write failed'))
    restores.push(() => fail.mockRestore())
    await scheduler.tick(due)
    await migrationMaintenance.drain()
    expect(cli.launched).toHaveLength(2)
    expect((await cron.getTask(task.id))?.enabled).toBe(true)
    await scheduler.tick(new Date(2099, 0, 2, 12, 30))
    await migrationMaintenance.drain()
    expect(cli.launched).toHaveLength(2)
    expect((await cron.getTask(task.id))?.enabled).toBe(false)
  } finally {
    cli.completion.resolve(0)
    scheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('a refused manual retry preserves the previous automatic one-shot and its exit status', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const task = await cron.createTask({ cron: '* * * * *', prompt: 'fixture', folderPath: root, enabled: true })
  const cli = stubCli(scheduler)
  const due = new Date('2099-01-01T12:00:00Z')
  try {
    await scheduler.tick(due)
    await until(() => cli.launched.length === 1)
    const rejected = await failNextTaskWrite()
    cli.completion.resolve(1)
    await migrationMaintenance.drain()
    expect(rejected()).toBe(true)
    const fired = await cron.getTask(task.id)
    expect(fired?.lastFiredAt).toBeDefined()
    cli.spawn.mockImplementationOnce(() => { throw new Error('fixture CLI missing') })
    // An explicit run may have read the same revision before the first admission.
    await expect(scheduler.startManualTask(task)).rejects.toMatchObject({ statusCode: 503 })
    expect(await cron.getTask(task.id)).toEqual(fired)
    await scheduler.tick(new Date(due.getTime() + 60_000))
    await migrationMaintenance.drain()
    expect(cli.launched).toEqual([root])
    expect((await cron.getTask(task.id))?.enabled).toBe(false)
    expect(await scheduler.getTaskRuns(task.id)).toMatchObject([
      { status: 'failed', error: 'fixture CLI missing' },
      { status: 'failed', exitCode: 1, startedAt: fired!.lastFiredAt },
    ])
  } finally {
    cli.completion.resolve(1)
    scheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('a standalone one-shot with missing history requires an explicit run', async () => {
  const cron = new CronService()
  const task = await cron.createTask({ cron: '* * * * *', recurring: false, prompt: 'fixture', folderPath: root })
  const cli = stubCli(cronScheduler)
  try {
    await cron.updateLastFired(task.id, new Date(task.createdAt).toISOString())
    cli.completion.resolve(0)
    await cronScheduler.tick(new Date(task.createdAt + 60_000))
    await migrationMaintenance.drain()
    expect(cli.launched).toHaveLength(0)
    expect(await cronScheduler.getTaskRuns(task.id)).toHaveLength(0)
    expect((await taskRequest(task.id, 'POST', { expectedRevision: task.revision })).status).toBe(200)
    await migrationMaintenance.drain()
    expect(cli.launched).toEqual([root])
  } finally {
    cli.completion.resolve(0)
    cronScheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('a standalone completion write failure preserves the actual CLI result', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const task = await cron.createTask({ cron: '* * * * *', prompt: 'fixture only', recurring: false, folderPath: root })
  const cli = stubCli(scheduler)
  const fail = spyOn(cron, 'updateTask').mockRejectedValueOnce(new Error('fixture: completion write failed'))
  restores.push(() => fail.mockRestore())
  cli.completion.resolve(0)
  expect((await scheduler.executeTask(task)).status).toBe('completed')
  expect(fail).toHaveBeenCalledTimes(1)
  expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'completed', exitCode: 0 }])
  expect(cli.launched).toHaveLength(1)
})

test('an edit after an automatic claim leaves the new revision due without a stale notification', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const { task, deliveries, notify, due } = await sessionOneShot(cron)
  const receipts = await import('./scheduledTaskReceipts.js')
  const claim = receipts.claimScheduledTaskReceipt
  const edit = spyOn(receipts, 'claimScheduledTaskReceipt').mockImplementationOnce(async (receipt, directory) => {
    const claimed = await claim(receipt, directory)
    await cron.updateTask(task.id, { prompt: 'edited' })
    return claimed
  })
  restores.push(() => edit.mockRestore())
  try {
    await scheduler.tick(due)
    await migrationMaintenance.drain()
    expect(deliveries).toHaveLength(0)
    expect(notify).not.toHaveBeenCalled()
    expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'failed' }])
    const edited = await cron.getTask(task.id)
    expect(edited).toMatchObject({ prompt: 'edited', revision: 2, enabled: true })
    expect(edited?.lastFiredAt).toBeUndefined()
    await scheduler.tick(due)
    await until(() => deliveries.length === 1)
    deliveries[0]!()
    await migrationMaintenance.drain()
    expect((await cron.getTask(task.id))?.scheduleState).toBe('completed')
    expect(notify).toHaveBeenCalledTimes(1)
  } finally {
    scheduler.stop()
    await migrationMaintenance.drain()
  }
})

async function recordSessionDeliveries() {
  const { setScheduledSessionTaskExecutor } = await import('./scheduledTaskExecution.js')
  const deliveries: string[] = []
  restores.push(setScheduledSessionTaskExecutor({
    canStart: async () => true,
    async execute(input) {
      deliveries.push(input.occurrenceId)
      return { status: 'completed', output: 'fixture result' }
    },
  }))
  return deliveries
}

test.each(['automatic', 'manual', 'interrupted'])('first %s log failure repairs only the abandoned claim without delivery', async mode => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const task = await cron.createTask({
    prompt: 'fixture',
    schedule: { kind: 'once', runAt: '2099-01-01T12:00:00Z', timeZone: 'UTC' },
    execution: { kind: 'session', targetSessionId: 'fixture' },
  })
  const due = new Date('2099-01-01T12:00:01Z')
  const deliveries = await recordSessionDeliveries()
  const fs = await import('node:fs/promises')
  const rename = fs.rename
  let failed = false
  let interrupted = false
  const write = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (!failed && String(to).endsWith('scheduled_tasks_log.json')) {
      failed = true
      throw new Error('fixture: first log failed')
    }
    if (mode === 'interrupted' && !interrupted && String(to).includes('scheduled_task_receipts')) {
      interrupted = true
      throw new Error('fixture: receipt failed')
    }
    return rename(from, to)
  })
  restores.push(() => write.mockRestore())
  if (mode === 'manual') await expect(scheduler.startManualTask(task)).rejects.toThrow()
  else await scheduler.tick(due)
  await migrationMaintenance.drain()
  expect(failed).toBe(true)
  if (mode === 'interrupted') {
    expect(interrupted).toBe(true)
    expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'claimed', ownerPid: process.pid }])
  }
  await scheduler.tick(mode === 'manual' ? new Date() : due)
  await migrationMaintenance.drain()
  expect(deliveries).toHaveLength(0)
  expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'failed' }])
  expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', historyWritten: true }])
  if (mode === 'manual') expect(await cron.getTask(task.id)).toEqual(task)
  await scheduler.tick(due)
  await migrationMaintenance.drain()
  expect(deliveries).toHaveLength(mode === 'manual' ? 1 : 0)
  expect((await cron.getTask(task.id))?.scheduleState).toBe('completed')
  if (mode === 'manual') {
    const runs = await scheduler.getTaskRuns(task.id)
    expect(runs.find(run => run.occurrenceId === deliveries[0])?.output).toBe('fixture result')
  }
})

test('the next tick repairs a successful result after a history failure without sending again', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const task = await cron.createTask({
    prompt: 'fixture', schedule: { kind: 'once', runAt: '2099-01-01T12:00:00Z', timeZone: 'UTC' },
    execution: { kind: 'session', targetSessionId: 'fixture' },
  })
  const deliveries = await recordSessionDeliveries()
  const fs = await import('node:fs/promises')
  const rename = fs.rename
  let failed = false
  const write = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (!failed && deliveries.length && String(to).endsWith('scheduled_tasks_log.json')) {
      failed = true
      throw new Error('fixture: final log failed')
    }
    return rename(from, to)
  })
  restores.push(() => write.mockRestore())
  const due = new Date('2099-01-01T12:00:01Z')
  await scheduler.tick(due)
  await migrationMaintenance.drain()
  expect(failed).toBe(true)
  expect(await readScheduledTaskReceipts()).toMatchObject([{ historyWritten: false, run: { output: 'fixture result' } }])
  await scheduler.tick(due)
  await migrationMaintenance.drain()
  expect(deliveries).toHaveLength(1)
  expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'completed', output: 'fixture result' }])
  expect(await readScheduledTaskReceipts()).toMatchObject([{ historyWritten: true }])
  expect((await cron.getTask(task.id))?.scheduleState).toBe('completed')
})

test('a late legacy cron tick after a manual run does not claim a past minute', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const task = await cron.createTask({
    cron: '* * * * *', recurring: true, prompt: 'fixture', execution: { kind: 'session', targetSessionId: 'fixture' },
  })
  const deliveries = await recordSessionDeliveries()
  const manual = await scheduler.executeTask(task)
  if (manual.occurrenceId === undefined) throw new Error('Expected a manual session occurrence ID')
  expect(manual.taskName).toBe(task.prompt)
  expect(manual.output).toBe('fixture result')
  await scheduler.tick(new Date(Date.parse(manual.startedAt) - 60_000))
  await migrationMaintenance.drain()
  expect(deliveries).toEqual([manual.occurrenceId])
  const receipts = await readScheduledTaskReceipts()
  expect(receipts).toHaveLength(1)
  expect(receipts[0]).toMatchObject({
    admitted: true, occurrenceId: manual.occurrenceId, run: { taskName: task.prompt },
  })
  expect(await scheduler.getTaskRuns(task.id)).toHaveLength(1)
  await scheduler.tick(new Date(Date.parse(manual.startedAt) + 60_000))
  await migrationMaintenance.drain()
  expect(deliveries).toHaveLength(2)
})

test.each(['admission', 'completion'])('an automatic %s write failure leaves the claimed occurrence recoverable', async stage => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const restarted = new CronScheduler(cron)
  const { task, deliveries, notify, due } = await sessionOneShot(cron)
  try {
    if (stage === 'completion') {
      await scheduler.tick(due)
      await until(() => deliveries.length === 1)
    }
    const rejected = await failNextTaskWrite()
    if (stage === 'admission') await scheduler.tick(due)
    else deliveries[0]!()
    await migrationMaintenance.drain()
    expect(rejected()).toBe(true)
    expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', historyWritten: false }])
    const count = stage === 'completion' ? 1 : 0
    expect(deliveries).toHaveLength(count)
    expect(notify).toHaveBeenCalledTimes(count)
    await recoverTwice(restarted)
    await restarted.tick(due)
    await migrationMaintenance.drain()
    expect(deliveries).toHaveLength(count)
    expect(notify).toHaveBeenCalledTimes(count)
    expect((await cron.getTask(task.id))?.scheduleState).toBe('completed')
    expect(await restarted.getTaskRuns(task.id)).toMatchObject([{ status: stage === 'completion' ? 'completed' : 'failed' }])
    expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', historyWritten: true }])
  } finally {
    scheduler.stop()
    restarted.stop()
    await migrationMaintenance.drain()
  }
})

test.each(['none', 'history', 'receipt'])('a failed manual admission write preserves the scheduled run through recovery (interruption=%s)', async interrupt => {
  const cron = new CronService()
  const { task, deliveries, notify, due } = await sessionOneShot(cron)
  const receipts = await import('./scheduledTaskReceipts.js')
  const owner = spyOn(receipts, 'isReceiptOwnerAlive').mockReturnValue(false)
  restores.push(() => owner.mockRestore())
  const rejected = await failNextTaskWrite(interrupt)
  const restarted = new CronScheduler(cron)
  try {
    if (interrupt === 'none') expect((await runNow(task.id)).status).toBe(503)
    else await expect(cronScheduler.startManualTask(task)).rejects.toThrow(`interrupted ${interrupt}`)
    expect(rejected()).toBe(true)
    const receipt = interrupt === 'receipt' ? { state: 'claimed' } : { state: 'finished', historyWritten: interrupt === 'none' }
    expect(await readScheduledTaskReceipts()).toMatchObject([receipt])
    await recoverTwice(restarted)
    expect(deliveries).toHaveLength(0)
    expect(notify).not.toHaveBeenCalled()
    expect(await cron.getTask(task.id)).toEqual(task)
    expect(await restarted.getTaskRuns(task.id)).toMatchObject([{ status: 'failed' }])
    expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', historyWritten: true }])

    await restarted.tick(due)
    await until(() => deliveries.length === 1)
    deliveries[0]!()
    await migrationMaintenance.drain()
    expect((await cron.getTask(task.id))?.scheduleState).toBe('completed')
    expect(notify).toHaveBeenCalledTimes(1)
  } finally {
    cronScheduler.stop()
    restarted.stop()
    await migrationMaintenance.drain()
  }
})

test('stopping while manual admission is being recorded preserves the pending one-shot', async () => {
  const cron = new CronService()
  const { task, deliveries, notify, due } = await sessionOneShot(cron)
  const restarted = new CronScheduler(cron)
  const admit = CronService.prototype.admitManualRun
  const stop = spyOn(CronService.prototype, 'admitManualRun').mockImplementationOnce(async function (this: CronService, candidate, timestamp) {
    const recorded = await admit.call(this, candidate, timestamp)
    cronScheduler.stop()
    return recorded
  })
  restores.push(() => stop.mockRestore())
  try {
    expect((await runNow(task.id)).status).toBe(503)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(deliveries).toHaveLength(0)
    expect(await cron.getTask(task.id)).toEqual(task)
    expect(notify).not.toHaveBeenCalled()
    expect(await readScheduledTaskReceipts()).toMatchObject([{ admitted: false, historyWritten: true }])

    await recoverTwice(restarted)
    await restarted.tick(due)
    await until(() => deliveries.length === 1)
    deliveries[0]!()
    await migrationMaintenance.drain()
    expect((await cron.getTask(task.id))?.scheduleState).toBe('completed')
    expect(notify).toHaveBeenCalledTimes(1)
  } finally {
    cronScheduler.stop()
    restarted.stop()
    await migrationMaintenance.drain()
  }
})

test('an admitted manual run interrupted before its first completion receipt is not replayed', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const restarted = new CronScheduler(cron)
  const { task, deliveries, due } = await sessionOneShot(cron)
  const receipts = await import('./scheduledTaskReceipts.js')
  const owner = spyOn(receipts, 'isReceiptOwnerAlive').mockReturnValue(false)
  const finish = spyOn(receipts, 'finishScheduledTaskReceipt').mockRejectedValueOnce(new Error('fixture: receipt lost'))
  restores.push(() => finish.mockRestore(), () => owner.mockRestore())
  try {
    await scheduler.startManualTask(task)
    await until(() => deliveries.length === 1)
    deliveries[0]!()
    await migrationMaintenance.drain()
    expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'claimed' }])
    expect((await cron.getTask(task.id))?.lastFiredAt).toBeDefined()
    await recoverTwice(restarted)
    await restarted.tick(due)
    await migrationMaintenance.drain()
    expect(deliveries).toHaveLength(1)
    expect((await cron.getTask(task.id))?.scheduleState).toBe('completed')
    expect(await restarted.getTaskRuns(task.id)).toMatchObject([{ status: 'failed', error: expect.stringContaining('replay was suppressed') }])
  } finally {
    scheduler.stop()
    restarted.stop()
    await migrationMaintenance.drain()
  }
})

test('manual runs report busy admission and accept one retry before the model finishes', async () => {
  const cron = new CronService()
  const task = await cron.createTask({
    cron: '* * * * *', prompt: 'fixture only', recurring: true,
    execution: { kind: 'session', targetSessionId: 'fixture-target' },
  })
  const { deliveries, state } = installSessionHost()
  state.mockReturnValue('running')
  try {
    state.mockImplementationOnce(() => { throw new Error('fixture host unavailable') })
    const unavailable = await runNow(task.id)
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toMatchObject({ error: 'SCHEDULED_TASK_UNAVAILABLE' })
    const refused = await runNow(task.id)
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ error: 'SCHEDULED_SESSION_BUSY' })
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
    expect(await cronScheduler.getTaskRuns(task.id)).toHaveLength(0)
    expect((await cron.getTask(task.id))?.lastFiredAt).toBeUndefined()
    expect(deliveries).toHaveLength(0)

    state.mockReturnValue('idle')
    const accepted = await runNow(task.id)
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ ok: true })
    expect(await cronScheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'running' }])
    const duplicate = await runNow(task.id)
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toMatchObject({ error: 'SCHEDULED_TASK_RUNNING' })
    const other = await cron.createTask({
      cron: '* * * * *', prompt: 'second fixture', recurring: true, execution: task.execution,
    })
    const conflict = await runNow(other.id)
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: 'SCHEDULED_SESSION_BUSY' })
    expect((await cron.getTask(other.id))?.lastFiredAt).toBeUndefined()
    await until(() => deliveries.length === 1)
    deliveries[0]!()
    await migrationMaintenance.drain()
    expect(await cronScheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'completed' }])
    expect(await readScheduledTaskReceipts()).toHaveLength(1)
  } finally {
    cronScheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('manual runs fail before claiming when the session executor is unavailable', async () => {
  const cron = new CronService()
  const task = await cron.createTask({
    cron: '* * * * *', prompt: 'fixture only', execution: { kind: 'new-session' }, folderPath: root,
  })
  const create = spyOn(sessionService, 'createSession')
  restores.push(() => create.mockRestore())
  const unavailable = await runNow(task.id)
  expect(unavailable.status).toBe(503)
  expect(await unavailable.json()).toMatchObject({ error: 'SCHEDULED_TASK_UNAVAILABLE' })
  expect(create).not.toHaveBeenCalled()
  expect(await cron.listTasks()).toEqual([task])
  expect(await readScheduledTaskReceipts()).toHaveLength(0)
  expect(await cronScheduler.getTaskRuns(task.id)).toHaveLength(0)
})

test('manual session preparation cannot acknowledge a missing target or consume its one-shot', async () => {
  const cron = new CronService()
  const task = await cron.createTask({
    prompt: 'fixture only', enabled: true, execution: { kind: 'session', targetSessionId: 'fixture-target' },
    schedule: { kind: 'once', runAt: '2099-01-01T12:00:00Z', timeZone: 'UTC' },
  })
  const { deliveries, summary } = installSessionHost()
  summary.mockResolvedValueOnce(null)
  const response = await runNow(task.id)
  await migrationMaintenance.drain()
  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({ error: 'SCHEDULED_TASK_UNAVAILABLE' })
  expect(await cron.getTask(task.id)).toEqual(task)
  expect(deliveries).toHaveLength(0)
  expect(await cronScheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'failed' }])
})

test.each([true, false])('manual preparation failures keep their failed log and never acknowledge a launch (recurring=%s)', async recurring => {
  const cron = new CronService()
  const task = await cron.createTask({
    cron: '* * * * *', prompt: 'fixture only', recurring, folderPath: root,
    notification: { enabled: true, channels: ['desktop'] },
  })
  const cli = stubCli(cronScheduler)
  const notifications = await import('./notificationService.js')
  const notify = spyOn(notifications, 'sendTaskNotification').mockResolvedValue(undefined)
  const directories = spyOn(DesktopUiPreferencesService.prototype, 'getProjectDirectories')
    .mockRejectedValue(new Error('fixture directory unavailable'))
  restores.push(() => directories.mockRestore(), () => notify.mockRestore())
  try {
    const refused = await runNow(task.id)
    expect(refused.status).toBe(503)
    expect(await refused.json()).toMatchObject({ error: 'SCHEDULED_TASK_UNAVAILABLE' })
    expect(cli.launched).toHaveLength(0)
    expect(await cronScheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'failed' }])
    expect(await cron.getTask(task.id)).toEqual(task)
    expect(notify).not.toHaveBeenCalled()
  } finally {
    cli.completion.resolve(0)
    await migrationMaintenance.drain()
    cronScheduler.stop()
  }
})

test('a CLI spawn failure is a refusal with a terminal log, not an active manual run', async () => {
  const cron = new CronService()
  const task = await cron.createTask({
    cron: '* * * * *', prompt: 'fixture', recurring: true, folderPath: root,
  })
  const cli = stubCli(cronScheduler)
  cli.spawn.mockImplementationOnce(() => { throw new Error('fixture CLI missing') })
  try {
    const response = await runNow(task.id)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: 'SCHEDULED_TASK_UNAVAILABLE' })
    expect(await cronScheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'failed', error: 'fixture CLI missing' }])
    expect(await cron.getTask(task.id)).toEqual(task)
    expect((await runNow(task.id)).status).toBe(200)
    expect(cli.launched).toEqual([root])
  } finally {
    cli.completion.resolve(0)
    await migrationMaintenance.drain()
    cronScheduler.stop()
  }
})

test.each(['manual', 'automatic'])('a refused standalone one-shot remains available for %s execution', async mode => {
  const cron = new CronService()
  const due = new Date('2099-01-01T12:00:00Z')
  const task = await cron.createTask({
    prompt: 'fixture', enabled: true, folderPath: root,
    schedule: { kind: 'once', runAt: due.toISOString(), timeZone: 'UTC' },
  })
  const cli = stubCli(cronScheduler)
  cli.spawn.mockImplementationOnce(() => { throw new Error('fixture CLI missing') })
  const run = () => taskRequest(task.id, 'POST', { expectedRevision: task.revision })
  try {
    expect((await run()).status).toBe(503)
    expect(await cron.getTask(task.id)).toEqual(task)
    expect(await cronScheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'failed' }])
    cli.completion.resolve(0)
    if (mode === 'manual') expect((await run()).status).toBe(200)
    else await cronScheduler.tick(due)
    await migrationMaintenance.drain()
    expect(cli.launched).toEqual([root])
    expect((await cron.getTask(task.id))?.scheduleState).toBe('completed')
  } finally {
    cli.completion.resolve(0)
    cronScheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('an executor cannot deliver from an expired admission even when its task is unchanged', async () => {
  const { setScheduledSessionTaskExecutor } = await import('./scheduledTaskExecution.js')
  const task = await new CronService().createTask({
    cron: '* * * * *', prompt: 'fixture', recurring: true, execution: { kind: 'session', targetSessionId: 'target' },
  })
  let checkDelivery: (() => Promise<boolean>) | undefined
  restores.push(setScheduledSessionTaskExecutor({
    canStart: async () => true,
    async execute(input) {
      checkDelivery = input.canSend
      expect(await input.canSend()).toBe(true)
      return { status: 'completed' }
    },
  }))
  expect((await cronScheduler.executeTask(task)).status).toBe('completed')
  expect(await checkDelivery?.()).toBe(false)
})

test.each(['spawn', 'running'])('CLI lease loss during %s stops only that child and drains its exit', async stage => {
  const locks = await import('../../utils/lockfile.js')
  const acquire = locks.lock
  const lost = new Error('fixture: execution lease lost')
  const losses: Array<() => void> = []
  const lock = spyOn(locks, 'lock').mockImplementation((file, options) => {
    if (basename(file).startsWith('task-') && options?.onCompromised) {
      const revoke = options.onCompromised
      losses.push(() => revoke(lost))
    }
    return acquire(file, options)
  })
  restores.push(() => lock.mockRestore())
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const task = await cron.createTask({ cron: '* * * * *', prompt: 'fixture', recurring: true, folderPath: root })
  let kills = 0
  let writes = 0
  let starts = 0
  const exit = deferred<number>()
  const output = deferred()
  const cli = stubCli(scheduler, exit, {
    stdoutClosed: output.promise,
    spawned() { if (stage === 'spawn' && losses.length === 1) losses[0]!() },
    write() { writes++ },
    kill() { kills++ },
  })
  const result = scheduler.executeTask(task, { onStarted() { starts++ } }).catch(error => error)
  try {
    await until(() => cli.launched.length === 1)
    if (stage === 'running') losses[0]!()
    expect(kills).toBe(1)
    let drained = false
    const stopped = scheduler.stopAndWait().then(() => { drained = true })
    output.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(drained).toBe(false)
    await expect(scheduler.startManualTask(task)).rejects.toMatchObject({ statusCode: 409 })
    expect(starts).toBe(stage === 'spawn' ? 0 : 1)
    expect(writes).toBe(starts)
    expect(scheduler.hasActiveWork()).toBe(true)
    exit.resolve(0)
    expect(await result).toBe(lost)
    await stopped
    const retry = await scheduler.executeTask(task, { onStarted() { losses[0]!() } })
    expect(retry.status).toBe('completed')
    expect(kills).toBe(1)
    expect(writes).toBe(starts + 1)
    // A late callback from a normally released lease must not target its successor.
    const next = await scheduler.executeTask(task, { onStarted() { losses[1]!() } })
    expect(next.status).toBe('completed')
    expect(kills).toBe(1)
  } finally {
    output.resolve()
    exit.resolve(0)
    await result
    scheduler.stop()
  }
})

test('manual standalone runs acknowledge launch once while the CLI is still running', async () => {
  const task = await new CronService().createTask({
    cron: '* * * * *', prompt: 'fixture only', recurring: true, folderPath: root,
  })
  const cli = stubCli(cronScheduler)
  try {
    const accepted = await runNow(task.id)
    expect(accepted.status).toBe(200)
    expect(cli.launched).toEqual([root])
    expect((await runNow(task.id)).status).toBe(409)
    expect(cli.launched).toEqual([root])
  } finally {
    cli.completion.resolve(0)
    await migrationMaintenance.drain()
    cronScheduler.stop()
  }
})

test.each(['new-session', 'session'] as const)('one tick admits all %s tasks through the real session host without serializing turns', async kind => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const created = await tasks(cron, true, kind)
  const { deliveries, blockSpawn } = installSessionHost()
  const workers = kind === 'new-session' ? await holdDirectoryWorkers() : undefined
  const create = spyOn(sessionService, 'createSession')
  restores.push(() => create.mockRestore())
  try {
    await scheduler.tick(new Date())
    expect(scheduler.hasActiveWork()).toBe(true)
    if (workers) {
      await until(workers.entered)
      // Give receipt/history I/O time to expose every competing preparation.
      await Bun.sleep(150)
      expect(create).toHaveBeenCalledTimes(1)
      workers.release()
    }
    await until(() => deliveries.length === created.length || !scheduler.hasActiveWork())
    expect(deliveries).toHaveLength(created.length)
    expect((await scheduler.getRecentRuns(100)).every(run => run.status === 'running')).toBe(true)
    deliveries.forEach(deliver => deliver())
    await migrationMaintenance.drain()
    const runs = await scheduler.getRecentRuns(100)
    expect(runs).toHaveLength(created.length)
    expect(runs.every(run => run.status === 'completed' && !!run.sessionId)).toBe(true)
    expect(blockSpawn).not.toHaveBeenCalled()
    expect(scheduler.hasActiveWork()).toBe(false)
  } finally {
    workers?.release()
    deliveries.forEach(deliver => deliver())
    scheduler.stop()
    await migrationMaintenance.drain()
  }
})

test('standalone and new-session preparations share admission across scheduler instances', async () => {
  const cron = new CronService()
  const standalone = new CronScheduler(cron)
  const sessions = new CronScheduler(cron)
  const standaloneTasks = await tasks(cron, true)
  const sessionTasks = await tasks(cron, true, 'new-session', 'session-project')
  const { deliveries } = installSessionHost(false)
  const cli = stubCli(standalone)
  const pending = standaloneTasks.map(task => standalone.executeTask(task))
  const sessionPending = sessionTasks.map(task => sessions.executeTask(task))
  try {
    await until(() => cli.launched.length === standaloneTasks.length && deliveries.length === sessionTasks.length)
    expect(standalone.hasActiveWork()).toBe(true)
    expect(sessions.hasActiveWork()).toBe(true)
    cli.completion.resolve(0)
    deliveries.forEach(deliver => deliver())
    const runs = await Promise.all([...pending, ...sessionPending])
    expect(runs.every(run => run.status === 'completed')).toBe(true)
    await migrationMaintenance.drain()
    expect(await standalone.getRecentRuns(100)).toHaveLength(48)
  } finally {
    cli.completion.resolve(0)
    deliveries.forEach(deliver => deliver())
    standalone.stop()
    sessions.stop()
    await Promise.allSettled([...pending, ...sessionPending])
  }
})

test.each(['stop', 'migration'] as const)('%s revokes queued new-session creation and cannot deliver a late turn', async mode => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const created = await tasks(cron, false, 'new-session')
  const { deliveries, blockSpawn } = installSessionHost()
  const workers = await holdDirectoryWorkers()
  const create = spyOn(sessionService, 'createSession')
  restores.push(() => create.mockRestore())
  let stopped: Promise<void> | undefined
  try {
    await scheduler.tick(new Date())
    await until(workers.entered)
    expect(scheduler.hasActiveWork()).toBe(true)
    let drained = false
    if (mode === 'migration') {
      migrationMaintenance.begin()
      stopped = scheduler.stopAndWait().then(() => { drained = true })
    } else scheduler.stop()
    await Bun.sleep(20)
    expect(drained).toBe(false)
    expect(scheduler.hasActiveWork()).toBe(true)
    workers.release()
    await stopped
    await migrationMaintenance.drain()
    expect(create).toHaveBeenCalledTimes(1)
    expect(deliveries).toHaveLength(0)
    expect(blockSpawn).not.toHaveBeenCalled()
    const runs = await scheduler.getRecentRuns(100)
    expect(runs).toHaveLength(1)
    expect(runs[0]?.status).not.toBe('running')
    const untouched = (await cron.listTasks()).filter(task => !task.lastFiredAt)
    expect(untouched).toHaveLength(created.length - 1)
    expect(untouched.every(task => task.enabled !== false)).toBe(true)
    expect(scheduler.hasActiveWork()).toBe(false)
  } finally {
    workers.release()
    scheduler.stop()
    await stopped
    await migrationMaintenance.drain()
  }
})

test.each(['stop', 'migration'] as const)('%s cancels queued standalone preparation and waits for admission bookkeeping', async mode => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const created = await tasks(cron, false)
  const cli = stubCli(scheduler)
  const gate = deferred()
  let entered = false
  const original = DesktopUiPreferencesService.prototype.getProjectDirectories
  const preferences = spyOn(
    DesktopUiPreferencesService.prototype,
    'getProjectDirectories',
  ).mockImplementation(async function (this: DesktopUiPreferencesService, workDir) {
    entered = true
    await gate.promise
    return original.call(this, workDir)
  })
  const create = spyOn((scheduler as any).sessionService, 'createSession')
  restores.push(() => preferences.mockRestore(), () => create.mockRestore())
  const pending = created.map(task => scheduler.executeTask(task, { createSession: true }))
  const results = Promise.allSettled(pending)
  let stopped: Promise<void> | undefined
  try {
    await until(() => entered)
    expect(scheduler.hasActiveWork()).toBe(true)
    let drained = false
    if (mode === 'migration') {
      migrationMaintenance.begin()
      stopped = scheduler.stopAndWait().then(() => { drained = true })
    } else scheduler.stop()
    await Bun.sleep(20)
    expect(scheduler.hasActiveWork()).toBe(true)
    expect(drained).toBe(false)
    gate.resolve()
    await stopped
    expect((await results).every(result => result.status === 'rejected')).toBe(true)
    await migrationMaintenance.drain()
    expect(scheduler.hasActiveWork()).toBe(false)
    expect(cli.launched).toHaveLength(0)
    expect(create).not.toHaveBeenCalled()
    expect((await cron.listTasks()).every(task => task.enabled !== false && !task.lastFiredAt)).toBe(true)
    expect(await scheduler.getRecentRuns()).toHaveLength(0)
  } finally {
    gate.resolve()
    cli.completion.resolve(0)
    await results
    await stopped
    scheduler.stop()
  }
})

test('stop while tick is loading tasks cannot enqueue later preparation', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  await tasks(cron, true)
  const gate = deferred()
  const original = cron.listTasks.bind(cron)
  const list = spyOn(cron, 'listTasks').mockImplementation(async () => { await gate.promise; return original() })
  restores.push(() => list.mockRestore())
  const cli = stubCli(scheduler)
  const tick = scheduler.tick(new Date())
  scheduler.stop()
  gate.resolve()
  await tick
  await migrationMaintenance.drain()
  expect(cli.launched).toHaveLength(0)
  expect(scheduler.hasActiveWork()).toBe(false)
})

test('a later minute cannot enqueue standalone tasks again while their preparation is pending', async () => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const created = await tasks(cron, true)
  const workers = await holdDirectoryWorkers()
  const cli = stubCli(scheduler)
  const observed = observeStandalone(scheduler)
  const now = new Date()
  try {
    await scheduler.tick(now)
    await until(workers.entered)
    await scheduler.tick(new Date(now.getTime() + 60_000))
    expect(observed.pending).toHaveLength(created.length)
    // A concurrent manual request also joins the reserved task.
    expect(scheduler.executeTask(created[0]!)).toBe(observed.pending[0])
    workers.release()
    await until(() => cli.launched.length === created.length)
    expect(cli.launched.toSorted()).toEqual(created.map(task => task.folderPath!).toSorted())
    cli.completion.resolve(0)
    expect((await Promise.all(observed.pending)).every(run => run.status === 'completed')).toBe(true)
  } finally {
    workers.release()
    cli.completion.resolve(0)
    scheduler.stop()
    await Promise.allSettled(observed.pending)
  }
})

test.each(['stop', 'migration'] as const)('%s after a running log is persisted finalizes without a late CLI launch', async mode => {
  const cron = new CronService()
  const scheduler = new CronScheduler(cron)
  const project = join(root, 'project')
  await mkdir(project)
  const task = await cron.createTask({ cron: '* * * * *', prompt: 'fixture only', recurring: false, folderPath: project })
  const cli = stubCli(scheduler)
  const gate = deferred()
  let entered = false
  const env = spyOn(scheduler as any, 'buildTaskChildEnv').mockImplementation(async () => {
    entered = true
    await gate.promise
    return { HOME: root }
  })
  restores.push(() => env.mockRestore())
  const pending = scheduler.executeTask(task)
  let stopped: Promise<void> | undefined
  try {
    await until(() => entered)
    expect((await scheduler.getTaskRuns(task.id))[0]?.status).toBe('running')
    let drained = false
    if (mode === 'migration') {
      migrationMaintenance.begin()
      stopped = scheduler.stopAndWait().then(() => { drained = true })
    } else scheduler.stop()
    await Bun.sleep(20)
    expect(drained).toBe(false)
    expect(scheduler.hasActiveWork()).toBe(true)
    gate.resolve()
    const run = await pending
    await stopped
    expect(run.status).toBe('failed')
    expect(run.error).toContain(mode === 'migration' ? 'migration' : 'stopped')
    expect((await scheduler.getTaskRuns(task.id))[0]).toEqual(run)
    expect((await cron.getTask(task.id))?.enabled).not.toBe(false)
    expect(cli.launched).toHaveLength(0)
    await migrationMaintenance.drain()
    expect(scheduler.hasActiveWork()).toBe(false)
  } finally {
    gate.resolve()
    cli.completion.resolve(0)
    await pending
    await stopped
    scheduler.stop()
  }
})

async function phoneSessionOneShot() {
  const mobile = spyOn(launcher, 'isMobileSidecar').mockReturnValue(true)
  restores.push(() => mobile.mockRestore(), () => setSystemTime())
  process.env.CLAUDE_APP_ROOT = root
  const project = join(root, 'project')
  await mkdir(project)
  const { deliveries, directory, source, state } = installSessionHost()
  directory.mockResolvedValue(project)
  source.mockResolvedValue({
    workDir: project, projectDir: sanitizePath(project), filePath: join(project, 'fixture.jsonl'),
    transcriptMessageCount: 0, customTitle: null,
  })
  const cron = new CronService()
  const sessionId = crypto.randomUUID()
  const task = await cron.createTask({
    prompt: 'phone one-shot', enabled: true,
    schedule: { kind: 'once', runAt: '2099-01-01T20:00:00+08:00', timeZone: 'Asia/Shanghai' },
    execution: { kind: 'session', targetSessionId: sessionId },
  })
  const due = new Date('2099-01-01T12:00:00Z')
  expect(task.nextRunAt).toBe(due.getTime())
  const run = (expectedRevision = task.revision) => taskRequest(task.id, 'POST', { expectedRevision })
  // A duplicate turn would wait indefinitely for another fixture result.
  const checkDue = async (expectedDeliveries: number, scheduler = cronScheduler) => {
    await scheduler.tick(due)
    await until(() => !scheduler.hasActiveWork() || deliveries.length > expectedDeliveries)
    expect(deliveries).toHaveLength(expectedDeliveries)
    await migrationMaintenance.drain()
  }
  return { cron, task, sessionId, due, run, checkDue, deliveries, state }
}

async function expectSinglePhoneDelivery(taskId: string, sessionId: string, status: 'completed' | 'failed') {
  const receipts = await readScheduledTaskReceipts()
  expect(receipts).toHaveLength(1)
  const receipt = receipts[0]
  if (!receipt?.run) throw new Error('Expected a finished phone delivery receipt with its run')
  const { runId, occurrenceId, scheduledFor } = receipt
  expect(receipt).toMatchObject({
    taskId, admitted: true, state: 'finished', historyWritten: true,
    run: { id: runId, occurrenceId, scheduledFor, taskId, sessionId, status },
  })
  expect(handler.submitScheduledTaskTurn).toHaveBeenCalledTimes(1)
  expect(handler.submitScheduledTaskTurn).toHaveBeenCalledWith(sessionId, expect.any(String), expect.objectContaining({
    messageId: occurrenceId, scheduledTask: expect.objectContaining({ taskId, runId, scheduledFor }),
  }))
  expect(await cronScheduler.getTaskRuns(taskId)).toEqual([receipt.run])
  return receipt
}

test.each(['manual', 'automatic'] as const)('phone one-shot admits only the %s winner when Run Now overlaps the due tick', async first => {
  const { cron, task, sessionId, due, run, checkDue, deliveries, state } = await phoneSessionOneShot()
  setSystemTime(due)
  // Hold the first capacity check before either path can write lastFiredAt.
  const capacity = deferred<boolean>()
  restores.push(registerSessionTurnAdmissionGuard(async () => { throw new Error('Unexpected admission') }, () => capacity.promise))
  const manual = first === 'manual' ? run() : undefined
  try {
    if (!manual) await cronScheduler.tick(due)
    await until(() => state.mock.calls.length > 0)
    if (manual) {
      await cronScheduler.tick(due)
    } else {
      const busy = await run()
      expect(busy.status).toBe(409)
      expect(await busy.json()).toMatchObject({ error: 'SCHEDULED_TASK_RUNNING' })
    }
    expect(state).toHaveBeenCalledTimes(1)
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
    expect(deliveries).toHaveLength(0)
    capacity.resolve(true)
    if (manual) expect((await manual).status).toBe(200)
    await until(() => deliveries.length === 1)
    deliveries[0]!()
    await migrationMaintenance.drain()
    await checkDue(1)
    const receipt = await expectSinglePhoneDelivery(task.id, sessionId, 'completed')
    if (manual) expect(receipt.occurrenceId).toStartWith(`manual:${task.id}:`)
    else expect(receipt.occurrenceId).toBe(`${task.id}:${task.revision}:${due.toISOString()}`)
    expect(await cron.getTask(task.id)).toMatchObject({ enabled: false, scheduleState: 'completed' })
  } finally {
    capacity.resolve(false)
    await manual
    await cronScheduler.stopAndWait()
  }
})

test('phone one-shot recovers an unknown manual result under its original run ID without another delivery', async () => {
  const { cron, task, sessionId, due, run, checkDue, deliveries } = await phoneSessionOneShot()
  setSystemTime(new Date(due.getTime() - 1000))
  const receipts = await import('./scheduledTaskReceipts.js')
  const finish = spyOn(receipts, 'finishScheduledTaskReceipt').mockRejectedValueOnce(new Error('fixture: lost terminal receipt'))
  const owner = spyOn(receipts, 'isReceiptOwnerAlive').mockReturnValue(false)
  restores.push(() => finish.mockRestore(), () => owner.mockRestore())
  const restarted = new CronScheduler(new CronService())
  try {
    expect((await run()).status).toBe(200)
    await until(() => deliveries.length === 1)
    const [running] = await cronScheduler.getTaskRuns(task.id)
    expect(running).toMatchObject({ status: 'running', sessionId })
    deliveries[0]!()
    await cronScheduler.stopAndWait()
    expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'claimed', runId: running!.id }])
    setSystemTime(due)
    await restarted.resumeMobileTasks()
    await checkDue(1, restarted)
    // The original owner's queued repair must also respect the recovered history.
    await checkDue(1)
    const stale = await run()
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ error: 'CONFLICT' })
    const receipt = await expectSinglePhoneDelivery(task.id, sessionId, 'failed')
    expect(receipt.runId).toBe(running!.id)
    expect(receipt.run?.error).toContain('replay was suppressed')
    expect(await cron.getTask(task.id)).toMatchObject({ enabled: false, scheduleState: 'completed' })
  } finally {
    await restarted.stopAndWait()
    await cronScheduler.stopAndWait()
  }
})

test('phone one-shot stays paused after a 503 and a confirmed manual retry', async () => {
  const { cron, task, sessionId, due, run, checkDue, deliveries, state } = await phoneSessionOneShot()
  const pause = await taskRequest(task.id, 'PUT', { enabled: false, expectedRevision: task.revision })
  expect(pause.status).toBe(200)
  const { task: paused } = await pause.json() as { task: CronTask }
  expect(paused.scheduleState).toBe('paused')
  try {
    setSystemTime(due)
    await checkDue(0)
    state.mockImplementationOnce(() => { throw new Error('fixture host unavailable') })
    const unavailable = await run(paused.revision)
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toMatchObject({ error: 'SCHEDULED_TASK_UNAVAILABLE' })
    expect(await readScheduledTaskReceipts()).toHaveLength(0)
    expect(await cronScheduler.getTaskRuns(task.id)).toHaveLength(0)
    expect((await cron.getTask(task.id))?.lastFiredAt).toBeUndefined()
    expect(deliveries).toHaveLength(0)
    expect((await run(paused.revision)).status).toBe(200)
    await until(() => deliveries.length === 1)
    deliveries[0]!()
    await migrationMaintenance.drain()
    await checkDue(1)
    const receipt = await expectSinglePhoneDelivery(task.id, sessionId, 'completed')
    expect(await cron.getTask(task.id)).toMatchObject({
      enabled: false, scheduleState: 'paused', revision: paused.revision, lastFiredAt: receipt.claimedAt,
    })
  } finally {
    await cronScheduler.stopAndWait()
  }
})
