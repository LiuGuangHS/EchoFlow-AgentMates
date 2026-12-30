import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleScheduledTasksApi } from '../api/scheduled-tasks.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { CronScheduler, cronScheduler, shouldNotifyScheduledRun } from './cronScheduler.js'
import { CronService, type CreateCronTaskInput } from './cronService.js'
import { setScheduledSessionTaskExecutor, type ScheduledSessionTaskExecutor, type ScheduledSessionTaskInput } from './scheduledTaskExecution.js'
import { claimScheduledTaskReceipt, readScheduledTaskReceipts, scheduledTaskReceiptsDir, type ScheduledTaskReceipt } from './scheduledTaskReceipts.js'
import { sessionService } from './sessionService.js'
import { configureScheduledTaskHost } from './scheduledTaskHost.js'
import { ProviderService } from './providerService.js'
import * as handler from '../ws/handler.js'

const previous = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  ECHOFLOW_LOCAL_INDEX: process.env.ECHOFLOW_LOCAL_INDEX,
  ECHOFLOW_TASK_TIMEOUT_MS: process.env.ECHOFLOW_TASK_TIMEOUT_MS,
}
let directory: string
let repo: string
let service: CronService
let scheduler: CronScheduler
let calls: ScheduledSessionTaskInput[]
let dispose: (() => void) | undefined

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', ...args], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim()
}

function commit(name: string): string {
  git('commit', '--allow-empty', '--quiet', '-m', name)
  return git('rev-parse', 'HEAD')
}

function taskInput(startAfter?: string): CreateCronTaskInput {
  return {
    name: 'Review', prompt: 'Look for regressions', folderPath: repo,
    schedule: { kind: 'cron', timeZone: 'UTC', expression: '* * * * *' },
    execution: { kind: 'new-session' }, review: { branch: 'main', ...(startAfter && { startAfter }) },
  }
}

function install(execute: ScheduledSessionTaskExecutor['execute'] = async () => ({ status: 'completed', output: 'No findings' })) {
  dispose?.()
  dispose = setScheduledSessionTaskExecutor({
    canStart: async () => true,
    async execute(input) {
      calls.push(input)
      await input.onSessionResolved?.('fixture')
      if (!await input.canSend()) return { status: 'failed', delivery: 'not-sent' }
      return execute(input)
    },
  })
}

async function api(method: string, body: unknown, suffix = '') {
  const url = new URL('http://localhost/api/scheduled-tasks' + suffix)
  return handleScheduledTasksApi(new Request(url, { method, body: JSON.stringify(body) }), url, url.pathname.slice(1).split('/'))
}

beforeEach(async () => {
  directory = await fs.mkdtemp(join(tmpdir(), 'review-test-'))
  process.env.CLAUDE_CONFIG_DIR = directory
  process.env.ECHOFLOW_LOCAL_INDEX = 'off'
  repo = join(directory, 'repo with spaces')
  await fs.mkdir(repo)
  git('init', '-q', '-b', 'main')
  service = new CronService()
  scheduler = new CronScheduler(service)
  calls = []
  install()
})

afterEach(async () => {
  scheduler.stop()
  await migrationMaintenance.drain()
  setSystemTime()
  dispose?.()
  mock.restore()
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(directory, { recursive: true, force: true })
})

test('REST validates local refs and exclusive full SHAs, protects progress and keeps old clients working', async () => {
  const base = commit('start')
  for (const branch of ['HEAD', '--all', 'a..b', 'main~2', 'main:src', 'main;echo', 'refs/heads/main', 'a/.b', 'a.lock', 'a//b']) {
    expect((await api('POST', { ...taskInput(), review: { branch } })).status).toBe(400)
  }
  expect((await api('POST', taskInput('abcd'))).status).toBe(400)
  expect((await api('POST', { ...taskInput(), execution: undefined })).status).toBe(400)
  expect((await api('POST', { ...taskInput(), reviewState: { cursor: base } })).status).toBe(400)
  expect((await api('POST', { ...taskInput(), review: { branch: 'main', cursor: base } })).status).toBe(400)
  const response = await api('POST', taskInput(base.toUpperCase()))
  expect(response.status).toBe(201)
  const { task } = await response.json()
  expect(task.review).toEqual({ branch: 'main', startAfter: base })
  expect((await api('POST', { expectedRevision: 1 }, '/' + task.id + '/run')).status).toBe(200)
  await migrationMaintenance.drain()
  expect(calls).toHaveLength(0)
  expect(await cronScheduler.getTaskRuns(task.id)).toMatchObject([{ review: { outcome: 'skipped' } }])
  const head = commit('next')
  expect((await api('POST', { expectedRevision: 1 }, '/' + task.id + '/run')).status).toBe(200)
  await migrationMaintenance.drain()
  expect(calls).toHaveLength(1)
  expect((await api('PUT', { reviewState: { cursor: base } }, '/' + task.id)).status).toBe(400)
  expect((await api('PUT', { name: 'Renamed', expectedRevision: 1 }, '/' + task.id)).status).toBe(200)
  expect(await service.getTask(task.id)).toMatchObject({ review: task.review, reviewState: { cursor: head }, revision: 2 })
  expect((await api('PUT', { review: null, expectedRevision: 1 }, '/' + task.id)).status).toBe(409)
  expect((await api('PUT', { review: null, expectedRevision: 2 }, '/' + task.id)).status).toBe(200)
  const plain = (await service.getTask(task.id))!
  expect(plain.reviewState).toBeUndefined()
  await scheduler.executeTask(plain)
  expect(calls[1]?.task.prompt).toBe(plain.prompt)
  expect(calls[1]?.review).toBeUndefined()
})

test('the REST launcher uses the scheduled host once, skips before creating a chat and requires confirmation for the exact range', async () => {
  const head = commit('root')
  dispose?.()
  dispose = configureScheduledTaskHost('127.0.0.1', 1)
  spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers: [], activeId: null, providerOrder: [] })
  const create = spyOn(sessionService, 'createSession').mockResolvedValue({ sessionId: 'fixture', workDir: repo } as any)
  spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue(undefined)
  spyOn(handler, 'getSessionTurnState').mockReturnValue('idle')
  const send = spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async (_id, text, options) => {
    expect(text).toContain(head)
    expect(await options.beforeSend?.()).toBe(true)
    const result = 'Checked the patch.\nREVIEWED ' + head
    options.onDispatch?.({ isCurrent: () => true, completed: Promise.resolve({ type: 'result', is_error: false, result }) })
    return { status: 'queued' }
  })
  const input = { ...taskInput(), permissionMode: 'default' }
  const { task } = await (await api('POST', input)).json()
  const run = () => api('POST', { expectedRevision: 1 }, '/' + task.id + '/run')
  expect((await run()).status).toBe(200)
  await migrationMaintenance.drain()
  expect((await service.getTask(task.id))?.reviewState?.cursor).toBe(head)
  expect(send.mock.calls[0]?.[1]).toContain('REVIEWED ' + head)
  expect(await cronScheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'completed', output: 'Checked the patch.' }])
  expect((await run()).status).toBe(200)
  await migrationMaintenance.drain()
  expect(create).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
  const newer = commit('next')
  expect((await run()).status).toBe(200)
  await migrationMaintenance.drain()
  expect(send.mock.calls[1]?.[1]).toContain(head + '..' + newer)
  expect(send.mock.calls[1]?.[1]).toContain('REVIEWED ' + newer)
  expect((await service.getTask(task.id))?.reviewState).toMatchObject({ cursor: head, blocked: { reason: 'uncertain' } })
  expect((await run()).status).toBe(409)
  expect(create).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenCalledTimes(2)
})

test('a root commit is reviewed once and repeated manual and automatic runs skip without sessions or notifications', async () => {
  const root = commit('root')
  const task = await service.createTask(taskInput())
  const result = await scheduler.executeTask(task)
  expect(result.review).toEqual({ outcome: 'reviewed', range: { branch: 'main', head: root, count: 1 } })
  expect(calls[0]?.task.prompt).toContain('initial commit ' + root)
  expect(calls[0]?.task.prompt).toContain(task.prompt)
  expect(await service.getTask(task.id)).toMatchObject({ reviewState: { cursor: root }, revision: 1, prompt: task.prompt })
  const skip = await scheduler.executeTask(task)
  expect(skip.review).toMatchObject({ outcome: 'skipped', range: { count: 0 } })
  expect(skip.sessionId).toBeUndefined()
  expect(skip.notificationPolicy).toBe('none')
  expect(shouldNotifyScheduledRun({ ...task, notificationPolicy: 'all' }, skip)).toBe(false)
  const due = new Date(Date.now() + 120_000)
  await scheduler.tick(due)
  await migrationMaintenance.drain()
  await scheduler.tick(due)
  await migrationMaintenance.drain()
  expect(calls).toHaveLength(1)
  expect((await scheduler.getTaskRuns(task.id)).filter(run => run.review?.outcome === 'skipped')).toHaveLength(2)
})

test.each(['tip', 'explicit base'])('REST keeps the %s review cursor when a new session uses the same repository', async mode => {
  const base = commit('base')
  const first = commit('A')
  const nested = join(repo, 'nested')
  await fs.mkdir(nested)
  spyOn(sessionService, 'getSessionWorkDir').mockImplementation(async id => id === 'first' ? repo : nested)
  const task = await service.createTask({
    ...taskInput(mode === 'tip' ? undefined : base),
    execution: { kind: 'session', targetSessionId: 'first' },
  })
  expect((await scheduler.executeTask(task)).review?.range?.head).toBe(first)
  commit('B')
  const last = commit('C')
  const execution = { kind: 'session' as const, targetSessionId: 'second' }
  const response = await api('PUT', { execution, expectedRevision: 1 }, '/' + task.id)
  expect(response.status).toBe(200)
  const updated = (await service.getTask(task.id))!
  expect(updated).toMatchObject({ execution, revision: 2, reviewState: { cursor: first } })
  expect((await scheduler.executeTask(updated)).review?.range).toEqual({ branch: 'main', base: first, head: last, count: 2 })
  expect(calls[1]?.task.execution).toEqual(execution)
  expect(calls[1]?.review?.workDir).toBe(await fs.realpath(nested))
})

test('a failed first review stays pinned across checkout aliases, but an independent repository starts fresh', async () => {
  const first = commit('A')
  const task = await service.createTask(taskInput())
  install(async () => ({ status: 'failed', error: 'confirmed failure' }))
  await scheduler.executeTask(task)
  commit('B')
  const checkout = join(directory, 'linked checkout')
  git('worktree', 'add', '--detach', '--quiet', checkout)
  const moved = await service.updateTask(task.id, { folderPath: checkout })
  expect(moved.reviewState?.firstCommit).toBe(first)
  install()
  expect((await scheduler.executeTask(moved)).review?.range?.head).toBe(first)
  const other = join(directory, 'other repo')
  git('init', '-q', '-b', 'main', other)
  expect((await service.updateTask(task.id, { folderPath: other })).reviewState).toBeUndefined()
})

test('an unavailable review target cannot silently discard the last confirmed range', async () => {
  const first = commit('A')
  const task = await service.createTask(taskInput())
  await scheduler.executeTask(task)
  spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(null)
  const execution = { kind: 'session', targetSessionId: 'missing' }
  const response = await api('PUT', { execution, expectedRevision: 1 }, '/' + task.id)
  expect(response.status).toBe(503)
  expect(await service.getTask(task.id)).toMatchObject({
    execution: task.execution, revision: 1, reviewState: { cursor: first },
  })
})

test('first run uses only the selected local tip in the actual session, then a definitive failure retries the pinned first commit', async () => {
  const base = commit('root')
  const first = commit('first')
  git('switch', '-qc', 'other')
  commit('not on main')
  spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(repo)
  const task = await service.createTask({ ...taskInput(), execution: { kind: 'session', targetSessionId: 'fixture' }, folderPath: directory })
  install(async () => ({ status: 'failed', error: 'confirmed failure' }))
  const failed = await scheduler.executeTask(task)
  expect(failed.review).toMatchObject({ outcome: 'failed', range: { base, head: first, count: 1 } })
  expect((await service.getTask(task.id))?.reviewState?.cursor).toBeUndefined()
  git('switch', '-q', 'main')
  const next = commit('next')
  install()
  expect((await scheduler.executeTask(task)).review?.range?.head).toBe(first)
  expect((await scheduler.executeTask(task)).review?.range).toEqual({ branch: 'main', base: first, head: next, count: 1 })
  expect(calls).toHaveLength(3)
})

test('oldest first-parent batches stop at 100, exclude side commits and retain the locked SHA while the branch advances', async () => {
  const base = commit('base')
  const tree = git('rev-parse', 'HEAD^{tree}')
  const side = git('commit-tree', tree, '-p', base, '-m', 'side')
  let head = base
  let hundred = ''
  for (let i = 1; i <= 102; i++) {
    head = git('commit-tree', tree, '-p', head, ...(i === 50 ? ['-p', side] : []), '-m', String(i))
    if (i === 100) hundred = head
  }
  git('update-ref', 'refs/heads/main', head)
  const task = await service.createTask(taskInput(base))
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  install(async () => {
    entered.resolve()
    await release.promise
    return { status: 'completed' }
  })
  const run = scheduler.executeTask(task)
  let moved: string
  try {
    await Promise.race([entered.promise, run])
    expect(calls[0]?.review?.range).toEqual({ branch: 'main', base, head: hundred, count: 100 })
    expect(calls[0]?.task.prompt).toContain(base + '..' + hundred)
    expect(calls[0]?.task.prompt).not.toContain(head)
    await expect(new CronScheduler(service).executeTask(task)).rejects.toMatchObject({ statusCode: 409 })
    await expect(service.updateTask(task.id, { review: { branch: 'different' } })).rejects.toMatchObject({ statusCode: 409 })
    expect((await service.getTask(task.id))?.reviewState?.cursor).toBeUndefined()
    await service.updateTask(task.id, { name: 'New name' })
    moved = commit('arrived during review')
  } finally {
    release.resolve()
    await run
  }
  const updated = (await service.getTask(task.id))!
  expect(updated).toMatchObject({ name: 'New name', revision: 2, reviewState: { cursor: hundred } })
  expect((await scheduler.executeTask(updated)).review?.range).toEqual({ branch: 'main', base: hundred, head: moved, count: 3 })
  expect(calls).toHaveLength(2)
})

test('a previous tip reachable only via the second parent needs a guarded human reset, including after ordinary edits', async () => {
  const common = commit('common')
  const prior = commit('former tip')
  const task = await service.createTask(taskInput())
  await scheduler.executeTask(task)
  const tree = git('rev-parse', 'HEAD^{tree}')
  const rewritten = git('commit-tree', tree, '-p', common, '-m', 'new history')
  const merge = git('commit-tree', tree, '-p', rewritten, '-p', prior, '-m', 'side merge')
  git('update-ref', 'refs/heads/main', merge)
  const diverged = await scheduler.executeTask(task)
  expect(diverged.review?.outcome).toBe('diverged')
  expect((await service.getTask(task.id))?.reviewState).toEqual({ cursor: prior, blocked: { reason: 'diverged', runId: diverged.id } })
  const renamed = await service.updateTask(task.id, { name: 'Paused review' })
  expect(renamed.scheduleState).toBe('paused')
  await expect(scheduler.executeTask(renamed)).rejects.toMatchObject({ statusCode: 409 })
  const reset = { expectedRevision: 2, review: { branch: 'main', startAfter: rewritten } }
  expect((await api('PUT', reset, '/' + task.id)).status).toBe(409)
  expect((await api('PUT', { ...reset, reviewResetRunId: 'stale' }, '/' + task.id)).status).toBe(409)
  expect((await api('PUT', { ...reset, reviewResetRunId: diverged.id }, '/' + task.id)).status).toBe(200)
  const resumed = (await service.getTask(task.id))!
  expect(resumed.reviewState).toBeUndefined()
  expect((await scheduler.executeTask(resumed)).review?.range).toMatchObject({ base: rewritten, head: merge, count: 1 })
  expect(calls).toHaveLength(2)
})

test.each(['timeout', 'lost response', 'throw'] as const)('an admitted %s blocks all later occurrences across restarts', async mode => {
  commit('first')
  const task = await service.createTask(taskInput())
  if (mode === 'timeout') process.env.ECHOFLOW_TASK_TIMEOUT_MS = '500'
  install(async input => {
    if (mode === 'throw') throw new Error('control channel interrupted')
    if (mode === 'lost response') return { status: 'failed', delivery: 'uncertain', error: 'lost response' }
    await new Promise<void>(resolve => {
      if (input.signal.aborted) resolve()
      else input.signal.addEventListener('abort', () => resolve(), { once: true })
    })
    return { status: 'completed', output: 'too late' }
  })
  const result = await scheduler.executeTask(task)
  expect(result.status).toBe(mode === 'timeout' ? 'timeout' : 'failed')
  expect(result.review?.outcome).toBe('uncertain')
  expect((await service.getTask(task.id))?.reviewState?.cursor).toBeUndefined()
  commit('later')
  const next = new CronScheduler(new CronService())
  await next.tick(new Date(Date.now() + 120_000))
  await migrationMaintenance.drain()
  await expect(next.executeTask(task)).rejects.toMatchObject({ statusCode: 409 })
  expect(calls).toHaveLength(1)
  expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', historyWritten: true, run: { review: { outcome: 'uncertain' } } }])
})

test('missing local branches and invalid starting points never allocate a conversation or use a matching tag', async () => {
  commit('initial')
  git('tag', 'release')
  const task = await service.createTask({ ...taskInput(), review: { branch: 'release' } })
  const failure = await scheduler.executeTask(task)
  expect(failure.review?.outcome).toBe('failed')
  expect(failure.error).toContain('release')
  const invalid = await service.updateTask(task.id, { review: { branch: 'main', startAfter: 'f'.repeat(40) } })
  expect((await scheduler.executeTask(invalid)).review?.outcome).toBe('diverged')
  expect(calls).toHaveLength(0)
})

test.each(['branch', 'executor'])('REST Run Now records a failed Git preflight (%s) and keeps the future one-shot available', async stage => {
  const head = commit('root')
  if (stage === 'executor') {
    git('branch', 'release')
    dispose?.()
    dispose = setScheduledSessionTaskExecutor({
      canStart: async () => { throw new Error('release host unavailable') },
      execute: async () => { throw new Error('Unexpected delivery') },
    })
  }
  const task = await service.createTask({
    ...taskInput(), review: { branch: 'release' },
    schedule: { kind: 'once', runAt: '2099-01-01T00:00:00Z', timeZone: 'UTC' },
  })
  const response = await api('POST', { expectedRevision: 1 }, '/' + task.id + '/run')
  await migrationMaintenance.drain()
  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({ error: 'SCHEDULED_TASK_UNAVAILABLE' })
  expect(await service.getTask(task.id)).toEqual(task)
  expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{
    status: 'failed', error: expect.stringContaining('release'), review: { outcome: 'failed' },
  }])
  expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', historyWritten: true, admitted: false }])
  expect(calls).toHaveLength(0)
  if (stage === 'branch') git('branch', 'release')
  else install()
  scheduler.start()
  await migrationMaintenance.drain()
  await scheduler.tick(new Date(task.nextRunAt!))
  await migrationMaintenance.drain()
  expect(calls.map(call => call.review?.range.head)).toEqual([head])
  expect((await service.getTask(task.id))?.scheduleState).toBe('completed')
})

test('an empty one-shot consumes its time without resolving a source chat into a new session', async () => {
  const head = commit('root')
  const source = spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({ workDir: repo } as any)
  const task = await service.createTask({
    ...taskInput(head), folderPath: undefined, sourceSessionId: 'source',
    schedule: { kind: 'once', runAt: '2099-01-01T00:00:00Z', timeZone: 'UTC' },
  })
  await scheduler.startManualTask(task)
  await migrationMaintenance.drain()
  expect(source).toHaveBeenCalledWith('source')
  expect(calls).toHaveLength(0)
  expect(await service.getTask(task.id)).toMatchObject({ scheduleState: 'completed', enabled: false })
  expect((await service.getTask(task.id))?.reviewState?.cursor).toBeUndefined()
})

test('an interrupted first receipt write is repaired by the live owner before the next occurrence', async () => {
  const head = commit('root')
  const task = await service.createTask(taskInput())
  const rename = fs.rename
  let interrupted = false
  const write = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (!interrupted && String(to).includes('scheduled_task_receipts')) {
      interrupted = true
      throw new Error('fixture receipt interruption')
    }
    return rename(from, to)
  })
  await expect(scheduler.executeTask(task)).rejects.toThrow('fixture receipt interruption')
  write.mockRestore()
  const pending = (await service.getTask(task.id))?.reviewState
  expect(pending?.pending?.range.head).toBe(head)
  expect(pending?.cursor).toBeUndefined()
  await scheduler.tick(new Date(Date.now() + 120_000))
  await migrationMaintenance.drain()
  expect(calls).toHaveLength(1)
  expect((await service.getTask(task.id))?.reviewState).toEqual({ cursor: head })
  expect((await readScheduledTaskReceipts()).every(receipt => receipt.historyWritten)).toBe(true)
})

function spawnReviewOwner(stage: string) {
  const script = `
    import { migrationMaintenance } from './src/server/migrationMaintenance.js'
    import { CronService } from './src/server/services/cronService.js'
    import { CronScheduler } from './src/server/services/cronScheduler.js'
    import { setScheduledSessionTaskExecutor } from './src/server/services/scheduledTaskExecution.js'
    const service = new CronService()
    const task = (await service.listTasks())[0]
    setScheduledSessionTaskExecutor({
      canStart: async () => true,
      execute: async input => {
        await input.onSessionResolved('fixture')
        if (process.env.REVIEW_STAGE === 'admitted' || process.env.REVIEW_STAGE === 'damaged') process.exit(42)
        return { status: 'completed', output: 'Inspected' }
      }
    })
    const settle = service.settleReview.bind(service)
    service.settleReview = async run => {
      if (process.env.REVIEW_STAGE === 'settled') {
        await settle(run)
        await Bun.sleep(15_000)
      }
      process.exit(42)
    }
    const scheduler = new CronScheduler(service)
    if (process.env.REVIEW_STAGE === 'claimed') {
      service.admitScheduledRun = async () => {
        await Bun.write(process.env.CLAUDE_CONFIG_DIR + '/review-admitting', '')
        await Bun.sleep(15_000)
        process.exit(43)
      }
      await scheduler.tick(new Date(task.nextRunAt))
      await migrationMaintenance.drain()
    } else {
      await scheduler.executeTask(task)
    }
  `
  return Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', script], {
    env: { ...process.env, REVIEW_STAGE: stage }, stdout: 'ignore', stderr: 'pipe',
  })
}

test.each(['peer', 'restart'])('%s recovers the first automatic review after SIGKILL before admission', async mode => {
  const head = commit('A')
  const task = await service.createTask(taskInput())
  const due = new Date(task.nextRunAt!)
  setSystemTime(new Date(task.createdAt))
  if (mode === 'peer') {
    scheduler.start()
    await migrationMaintenance.drain()
  }
  const owner = spawnReviewOwner('claimed')
  const errors = new Response(owner.stderr).text()
  try {
    const deadline = performance.now() + 10_000
    while (!await Bun.file(join(directory, 'review-admitting')).exists()) {
      if (owner.exitCode !== null) throw new Error(await errors)
      if (performance.now() >= deadline) throw new Error('Timed out waiting for the automatic claim')
      await Bun.sleep(10)
    }
    expect(await readScheduledTaskReceipts()).toMatchObject([{
      ownerPid: owner.pid, state: 'claimed', review: { outcome: 'running', range: { head } },
    }])
    if (mode === 'peer') await scheduler.tick(due)
    await migrationMaintenance.drain()
    expect(await service.getTask(task.id)).toEqual(task)
  } finally {
    if (owner.exitCode === null) owner.kill('SIGKILL')
    await owner.exited
  }
  commit('B')
  const tip = commit('C')
  if (mode === 'restart') scheduler.start()
  await migrationMaintenance.drain()
  await scheduler.tick(due)
  await migrationMaintenance.drain()
  expect(await service.getTask(task.id)).toEqual(task)
  const receipts = scheduledTaskReceiptsDir()
  const locks = (await fs.readdir(receipts)).filter(file => file.endsWith('.lock'))
  expect(locks).toHaveLength(1)
  await fs.utimes(join(receipts, locks[0]!), 1, 1)
  const peer = new CronScheduler(new CronService())
  setSystemTime()
  // The restart must recover from its startup queue without a due-tick fallback.
  if (mode === 'restart') await scheduler.tick(new Date(task.createdAt))
  else await Promise.all([scheduler.tick(due), peer.tick(due)])
  await migrationMaintenance.drain()
  const recovered = (await service.getTask(task.id))!
  expect(recovered.reviewState).toEqual({ firstCommit: head })
  expect(recovered.nextRunAt).toBeGreaterThan(due.getTime())
  expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{
    status: 'failed', review: { outcome: 'failed', range: { head } },
  }])
  expect(await readScheduledTaskReceipts()).toMatchObject([{ state: 'finished', historyWritten: true }])
  expect(calls).toHaveLength(0)

  for (const time of [recovered.nextRunAt!, recovered.nextRunAt! + 60_000]) {
    const now = new Date(time)
    setSystemTime(now)
    for (const host of [scheduler, peer]) {
      await host.tick(now)
      await migrationMaintenance.drain()
    }
  }
  expect(calls.map(call => call.review?.range)).toEqual([
    { branch: 'main', head, count: 1 },
    { branch: 'main', base: head, head: tip, count: 2 },
  ])
  expect((await service.getTask(task.id))?.reviewState).toEqual({ cursor: tip })
}, 20_000)

async function firstReviewClaim() {
  const head = commit('A')
  const task = await service.createTask(taskInput())
  const scheduledFor = new Date(task.nextRunAt!).toISOString()
  const occurrenceId = task.id + ':1:' + scheduledFor
  const digest = createHash('sha256').update(occurrenceId).digest('hex')
  const runId = digest.slice(0, 24)
  const receipt: ScheduledTaskReceipt = {
    version: 1, taskId: task.id, taskRevision: 1, occurrenceId, scheduledFor, runId, claimedAt: new Date().toISOString(),
    ownerPid: 2147483647, state: 'claimed',
    review: { outcome: 'running', range: { branch: 'main', head, count: 1 } },
  }
  return { head, task, receipt, file: join(scheduledTaskReceiptsDir(), digest + '.json') }
}

test.each(['alive', 'dead'])('checks the automatic claim owner (%s) even before a run log exists', async owner => {
  const { head, task, receipt } = await firstReviewClaim()
  if (owner === 'alive') receipt.ownerPid = process.pid
  expect(await claimScheduledTaskReceipt(receipt)).toBe(true)
  commit('B')
  await scheduler.tick(new Date(receipt.scheduledFor))
  await migrationMaintenance.drain()
  expect(calls).toHaveLength(0)
  if (owner === 'alive') {
    expect(await service.getTask(task.id)).toEqual(task)
    expect(await scheduler.getTaskRuns(task.id)).toEqual([])
    expect(await readScheduledTaskReceipts()).toEqual([receipt])
  } else {
    expect((await service.getTask(task.id))?.reviewState).toEqual({ firstCommit: head })
    expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{
      id: receipt.runId, status: 'failed', error: expect.stringContaining('before delivery'),
      review: { outcome: 'failed', range: receipt.review!.range },
    }])
    expect((await scheduler.executeTask(task)).review?.range?.head).toBe(head)
  }
})

test.each(['damaged', 'wrong revision', 'wrong run', 'invalid range', 'admitted'])('pauses an unconfirmed automatic review (%s) without replacing the receipt', async stage => {
  const { task, receipt, file } = await firstReviewClaim()
  const { scheduledFor, occurrenceId, runId } = receipt
  if (stage === 'wrong revision') receipt.taskRevision++
  if (stage === 'wrong run') receipt.runId = 'unrelated'
  if (stage === 'invalid range') receipt.review!.range!.head = 'broken'
  if (stage === 'admitted') receipt.admitted = true
  expect(await claimScheduledTaskReceipt(receipt)).toBe(true)
  if (stage === 'damaged') await fs.writeFile(file, '{"version":2}')
  const before = await fs.readFile(file, 'utf8')
  commit('B')
  scheduler.start()
  await migrationMaintenance.drain()
  await scheduler.tick(new Date(scheduledFor))
  await migrationMaintenance.drain()
  expect(await service.getTask(task.id)).toMatchObject({
    scheduleState: 'paused', reviewState: { blocked: { reason: 'uncertain', runId } },
  })
  await scheduler.tick(new Date(task.nextRunAt! + 60_000))
  await migrationMaintenance.drain()
  await expect(scheduler.startManualTask(task)).rejects.toMatchObject({ statusCode: 409 })
  expect(calls).toHaveLength(0)
  expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{
    id: runId, occurrenceId, status: 'failed', review: { outcome: 'uncertain' },
  }])
  if (stage === 'admitted') expect((await scheduler.getRunDetail(runId))?.review?.range).toEqual(receipt.review!.range)
  expect(await fs.readFile(file, 'utf8')).toBe(before)
})

test('restart retries a settled review after lease expiry without taking over a live owner or redelivering', async () => {
  const head = commit('root')
  const task = await service.createTask({
    ...taskInput(), schedule: { kind: 'once', runAt: '2099-01-01T00:00:00Z', timeZone: 'UTC' },
  })
  const owner = spawnReviewOwner('settled')
  const errors = new Response(owner.stderr).text()
  const peer = new CronScheduler(service)
  try {
    const deadline = Date.now() + 10_000
    while ((await service.getTask(task.id))?.reviewState?.cursor !== head) {
      if (owner.exitCode !== null) throw new Error(await errors)
      if (Date.now() >= deadline) throw new Error('Timed out waiting for the review cursor')
      await Bun.sleep(10)
    }
    expect((await service.getTask(task.id))?.reviewState).toEqual({ cursor: head })
    peer.start()
    await migrationMaintenance.drain()
    await peer.tick()
    expect(await readScheduledTaskReceipts()).toMatchObject([{
      ownerPid: owner.pid, state: 'finished', historyWritten: false,
      run: { status: 'completed', output: 'Inspected', review: { outcome: 'reviewed' } },
    }])
    expect(await peer.getTaskRuns(task.id)).toMatchObject([{ status: 'running' }])
  } finally {
    peer.stop()
    if (owner.exitCode === null) owner.kill('SIGKILL')
    await owner.exited
  }

  // Restart while the crashed writer's task lease is still fresh.
  const receipts = scheduledTaskReceiptsDir()
  const locks = (await fs.readdir(receipts)).filter(file => file.endsWith('.lock'))
  expect(locks).toHaveLength(1)
  scheduler.start()
  await migrationMaintenance.drain()
  await scheduler.tick()
  const [receipt] = await readScheduledTaskReceipts()
  expect(receipt?.historyWritten).toBe(false)
  expect(await scheduler.getTaskRuns(task.id)).toMatchObject([{ status: 'running' }])

  await fs.utimes(join(receipts, locks[0]!), 1, 1)
  await scheduler.tick()
  await scheduler.tick(new Date('2099-01-01T00:01:00Z'))
  await migrationMaintenance.drain()
  expect(await scheduler.getTaskRuns(task.id)).toEqual([receipt!.run!])
  expect(await readScheduledTaskReceipts()).toEqual([{ ...receipt, historyWritten: true }])
  expect(await service.getTask(task.id)).toMatchObject({
    enabled: false, scheduleState: 'completed', reviewState: { cursor: head },
  })
  expect(calls).toHaveLength(0)
})

test.each(['admitted', 'finished', 'damaged'])('recovers a review after a real process exits (%s) without a second delivery', async stage => {
  const head = commit('root')
  const task = await service.createTask(taskInput())
  const proc = spawnReviewOwner(stage)
  const errors = await new Response(proc.stderr).text()
  expect(await proc.exited, errors).toBe(42)
  const receipts = scheduledTaskReceiptsDir()
  for (const file of await fs.readdir(receipts)) {
    // Simulate lease expiry only after the dedicated fixture process has exited.
    if (file.endsWith('.lock')) await fs.utimes(join(receipts, file), 1, 1)
    if (stage === 'damaged' && file.endsWith('.json')) await fs.writeFile(join(receipts, file), '{"version":2}')
  }
  expect((await service.getTask(task.id))?.reviewState?.pending?.range.head).toBe(head)
  scheduler.start()
  await migrationMaintenance.drain()
  await scheduler.tick()
  await migrationMaintenance.drain()
  const recovered = (await service.getTask(task.id))!
  expect(recovered.reviewState?.pending).toBeUndefined()
  if (stage === 'finished') {
    expect(recovered.reviewState?.cursor).toBe(head)
    expect((await scheduler.executeTask(recovered)).review?.outcome).toBe('skipped')
  } else {
    expect(recovered.reviewState?.blocked?.reason).toBe('uncertain')
    expect(recovered.reviewState?.cursor).toBeUndefined()
  }
  await scheduler.tick(new Date(Date.now() + 120_000))
  await migrationMaintenance.drain()
  expect(calls).toHaveLength(0)
  const runs = await scheduler.getTaskRuns(task.id)
  expect(runs.filter(run => run.review?.outcome !== 'skipped')).toHaveLength(1)
  expect(runs.find(run => run.sessionId === 'fixture')?.review?.outcome).toBe(stage === 'finished' ? 'reviewed' : 'uncertain')
})

test('legacy tasks and unknown fields survive upgrades and progress writes, malformed progress fails closed', async () => {
  const cursor = commit('first')
  const file = join(directory, 'scheduled_tasks.json')
  const old = { id: 'legacy', prompt: 'Legacy', cron: '0 9 * * *', createdAt: 1, extra: true }
  await fs.writeFile(file, JSON.stringify({ tasks: [old], unknown: 42 }))
  const task = await service.createTask(taskInput())
  const stored = await Bun.file(file).json()
  stored.tasks[1].review.extension = 'keep'
  stored.tasks[1].reviewState = { extra: 'keep' }
  await fs.writeFile(file, JSON.stringify(stored))
  await scheduler.executeTask(task)
  expect(await Bun.file(file).json()).toMatchObject({
    schemaVersion: 1, unknown: 42,
    tasks: [{ ...old, revision: 1 }, { review: { extension: 'keep' }, reviewState: { cursor, extra: 'keep' } }],
  })
  expect((await service.getTask(old.id))?.review).toBeUndefined()
  await service.updateTask(task.id, { review: { branch: 'other' } })
  expect((await Bun.file(file).json()).tasks[1]).toMatchObject({ review: { branch: 'other', extension: 'keep' }, reviewState: { extra: 'keep' } })
  expect((await service.getTask(task.id))?.reviewState?.cursor).toBeUndefined()
  stored.tasks[1].reviewState = { cursor: 'main~1' }
  const broken = JSON.stringify(stored)
  await fs.writeFile(file, broken)
  await expect(service.updateTask(old.id, { name: 'Try' })).rejects.toThrow('review progress')
  expect(await fs.readFile(file, 'utf8')).toBe(broken)
})
