import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CronService } from '../services/cronService.js'
import type { CronScheduler } from '../services/cronScheduler.js'
import { handleScheduledTaskToolsApi } from './scheduledTaskTools.js'
import { authenticateCollaborationCaller } from '../sessionCollaborationAuth.js'

let dir: string
const originalConfig = process.env.CLAUDE_CONFIG_DIR
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'scheduled-tool-api-')); process.env.CLAUDE_CONFIG_DIR = dir })
afterEach(async () => {
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfig
  await rm(dir, { recursive: true, force: true })
})
const tasks = new CronService()
const unusedRuns = {} as Pick<CronScheduler, 'getRunsPage' | 'getRunDetail'>
const create = { action: 'create', requestId: 'fixture-create', name: 'Continue tomorrow', prompt: 'Review the fixture', schedule: { kind: 'once', runAt: '2099-01-01T09:00:00+08:00', timeZone: 'Asia/Shanghai' } }
function request(input: unknown) { return new Request('http://127.0.0.1/api/scheduled-task-tools', { method: 'POST', body: JSON.stringify(input) }) }
function invoke(input: unknown, runs = unusedRuns) { return handleScheduledTaskToolsApi(request(input), 'authenticated-session', { tasks, runs, sessionExists: async id => id === 'other-session' }) }

test('creates in the same desktop store, binds the authenticated caller, and reuses uncertain creation receipts', async () => {
  const result = await invoke(create)
  expect(result.status).toBe(200)
  const body = await result.json() as any
  expect(body).toMatchObject({ schemaVersion: 1, kind: 'scheduled_task', operation: 'created', task: { sourceSessionId: 'authenticated-session', execution: { kind: 'session', targetSessionId: 'authenticated-session' } } })
  expect(body.task).toMatchObject({ notificationPolicy: 'important', notification: { enabled: true, channels: ['desktop'] } })
  const replay = await (await invoke(create)).json() as any
  expect(replay.taskId).toBe(body.taskId)
  expect(await tasks.listTasks()).toHaveLength(1)
  expect((await invoke({ ...create, sourceSessionId: 'spoofed' })).status).toBe(400)
  expect((await invoke({ ...create, execution: { kind: 'session', targetSessionId: 'missing' } })).status).toBe(404)
})

test('creation preserves explicit notification preferences and list pagination keeps all tasks discoverable', async () => {
  const silent = await (await invoke({ ...create, requestId: 'silent', notificationPolicy: 'none' })).json() as any
  expect(silent.task).toMatchObject({ notificationPolicy: 'none', notification: { enabled: false } })
  const disabled = await (await invoke({ ...create, requestId: 'disabled', notification: { enabled: false, channels: [] } })).json() as any
  expect(disabled.task.notification).toEqual({ enabled: false, channels: [] })
  const page = await (await invoke({ action: 'list', limit: 1 })).json() as any
  expect(page).toMatchObject({ totalCount: 2, truncated: true, nextOffset: 1 })
  const last = await (await invoke({ action: 'list', limit: 1, offset: page.nextOffset })).json() as any
  expect(last.tasks[0].id).not.toBe(page.tasks[0].id)
  expect(last).toMatchObject({ totalCount: 2, truncated: false })
})

test('list preserves completion so clients can distinguish it from a paused one-shot', async () => {
  const { task } = await (await invoke(create)).json() as { task: { id: string } }
  await tasks.updateTask(task.id, { enabled: false, completedAt: '2099-01-01T01:01:00Z' })
  const page = await (await invoke({ action: 'list' })).json()
  expect(page).toMatchObject({ tasks: [{ id: task.id, enabled: false, scheduleState: 'completed' }] })
})

test('list and view report a busy session at the original instant without exposing the persisted wait', async () => {
  const runAt = '2026-10-23T00:35:05.123Z'
  const at = Date.parse(runAt)
  const record = {
    id: 'bound', createdAt: at - 60_000, revision: 2, prompt: 'Check', cron: '',
    schedule: { kind: 'once', timeZone: 'Asia/Shanghai', runAt },
    execution: { kind: 'session', targetSessionId: 'authenticated-session' },
    deferredReason: 'session_busy',
  }
  await writeFile(join(dir, 'scheduled_tasks.json'), JSON.stringify({ tasks: [record] }))
  const list = async () => {
    const data = await (await invoke({ action: 'list' })).json() as { tasks: object[] }
    return data.tasks[0]
  }
  expect(await list()).not.toHaveProperty('deferredReason')
  const observed = await tasks.getTask(record.id)
  await tasks.deferSessionRun(observed!, at, () => true)
  const view = await (await invoke({ action: 'view', id: record.id })).json() as { task: object }
  for (const snapshot of [await list(), view.task]) {
    expect(snapshot).toMatchObject({ revision: 2, nextRunAt: at, deferredReason: 'session_busy' })
    expect(snapshot).not.toHaveProperty('deferredScheduledFor')
  }
  expect((await invoke({ action: 'update', id: record.id, changes: { deferredReason: 'session_busy' } })).status).toBe(400)
  await tasks.updateLastFired(record.id, new Date(at + 60_000).toISOString())
  expect(await list()).not.toHaveProperty('deferredReason')
})

test('list and view supply missing cron mirrors on old snapshots without rewriting schedules or history', async () => {
  const file = join(dir, 'scheduled_tasks.json')
  const base = { prompt: 'Review', createdAt: 1, sourceSessionId: 'authenticated-session' }
  const schedule = { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' }
  const records = [
    { ...base, id: 'once', schedule: create.schedule, enabled: false, completedAt: '2099-01-01T01:01:00Z' },
    { ...base, id: 'zoned', schedule },
    { ...base, id: 'local', cron: '0 12 * * *', enabled: false, lastFiredAt: '2026-01-01T12:00:00Z' },
    { ...base, id: 'different', cron: '0 18 * * *', schedule, recurring: false },
  ]
  const bytes = JSON.stringify({ tasks: records, extension: true }, null, 2)
  await writeFile(file, bytes)
  const expected = [
    { id: 'once', schedule: create.schedule, cron: '', scheduleState: 'completed' },
    { id: 'zoned', schedule, cron: schedule.expression, scheduleState: 'active' },
    { id: 'local', cron: '0 12 * * *', scheduleState: 'paused' },
    { id: 'different', schedule, cron: '0 18 * * *', scheduleState: 'active' },
  ]
  expect(await (await invoke({ action: 'list' })).json()).toMatchObject({ tasks: expected })
  for (const task of expected) {
    const view = await (await invoke({ action: 'view', id: task.id })).json()
    expect(view).toMatchObject({ taskId: task.id, task })
  }
  expect(await readFile(file, 'utf8')).toBe(bytes)
})

test('lists damaged plans for repair and keeps valid neighbors schedulable', async () => {
  const file = join(dir, 'scheduled_tasks.json')
  const base = { prompt: 'Review', cron: '0 9 * * *', createdAt: Date.parse('2030-01-05T00:00Z'), sourceSessionId: 'authenticated-session' }
  const cron = { kind: 'cron' as const, expression: base.cron }
  const records = [
    { ...base, id: 'missing', schedule: cron, futureOption: 'keep' },
    { ...base, id: 'unsupported', schedule: { ...cron, timeZone: 'Mars/Orbit' } },
    { ...base, id: 'paused', enabled: false, schedule: { ...cron, timeZone: '' } },
    { ...base, id: 'invalid-date', schedule: { kind: 'once', runAt: '2030-02-30T09:00Z', timeZone: 'UTC' } },
    { ...base, id: 'valid', schedule: { ...cron, timeZone: 'Asia/Shanghai' } },
  ]
  const bytes = JSON.stringify({ tasks: records })
  await writeFile(file, bytes)
  const page = await invoke({ action: 'list' })
  expect(page.status).toBe(200)
  const result = await page.json() as { tasks: { id: string; nextRunAt?: number }[] }
  expect(result.tasks.map(task => task.id)).toEqual(records.map(task => task.id))
  expect(result.tasks.map(task => task.nextRunAt)).toEqual([undefined, undefined, undefined, undefined, Date.parse('2030-01-05T01:00Z')])
  expect((await invoke({ action: 'update', id: 'missing', changes: { name: 'Rename' } })).status).toBe(400)
  expect((await invoke({ action: 'update', id: 'paused', changes: { enabled: true } })).status).toBe(400)
  expect(await readFile(file, 'utf8')).toBe(bytes)

  const schedule = { ...cron, timeZone: 'UTC' }
  const repaired = await invoke({ action: 'update', id: 'missing', expectedRevision: 1, changes: { schedule } })
  expect(await repaired.json()).toMatchObject({ task: { schedule, revision: 2, futureOption: 'keep', nextRunAt: expect.any(Number) } })
  expect((await tasks.getTask('unsupported'))?.schedule).toEqual({ ...cron, timeZone: 'Mars/Orbit' })
})

test('tool summaries and REST snapshots expose only the host-computed one-shot cron flag', async () => {
  const { handleScheduledTasksApi } = await import('./scheduled-tasks.js')
  const url = new URL('http://127.0.0.1/api/scheduled-tasks')
  const file = join(dir, 'scheduled_tasks.json')
  const base = { prompt: 'Check', createdAt: 1, sourceSessionId: 'authenticated-session', cron: '0 18 * * *' }
  const schedule = { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' }
  const records = [
    { ...base, id: 'local' },
    { ...base, id: 'weekly', recurring: true },
    { ...base, id: 'absent', schedule },
    { ...base, id: 'explicit', schedule, recurring: false },
    { ...base, id: 'repeat', schedule, recurring: true, cronRunsOnce: true },
    { ...base, id: 'dated', schedule: create.schedule, recurring: false },
  ]
  const original = JSON.stringify({ tasks: records })
  await writeFile(file, original)
  const tools = await invoke({ action: 'list' })
  const rest = await handleScheduledTasksApi(new Request(url), url, ['api', 'scheduled-tasks'])
  for (const response of [tools, rest]) {
    const { tasks: snapshots } = await response.json() as { tasks: { id: string; cronRunsOnce?: true }[] }
    expect(snapshots.filter(item => item.cronRunsOnce).map(item => item.id)).toEqual(['local', 'absent', 'explicit'])
    expect(snapshots[3]).toMatchObject({ schedule, cron: base.cron, cronRunsOnce: true })
    expect(snapshots[4]).not.toHaveProperty('cronRunsOnce')
  }
  expect(await (await invoke({ action: 'view', id: 'absent' })).json()).toMatchObject({ task: { schedule, cronRunsOnce: true } })
  expect(await readFile(file, 'utf8')).toBe(original)
})

test('strict tool and REST edits preserve nested extensions across schedule and execution conversions', async () => {
  const { handleScheduledTasksApi } = await import('./scheduled-tasks.js')
  const file = join(dir, 'scheduled_tasks.json')
  const original = {
    id: 'old', createdAt: 1, prompt: 'Check', cron: '0 9 * * *', recurring: true,
    execution: { kind: 'session', targetSessionId: 'authenticated-session', annotation: { saved: true } },
    schedule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC', extra: ['stored'] },
    notification: { enabled: true, channels: ['desktop'], template: 'fixture' },
    permissionMode: 'default',
  }
  const bytes = JSON.stringify({ tasks: [original], extra: { saved: true } })
  await writeFile(file, bytes)
  const url = new URL('http://127.0.0.1/api/scheduled-tasks/old')
  const put = (body: object) => handleScheduledTasksApi(new Request(url, {
    method: 'PUT', body: JSON.stringify(body),
  }), url, ['api', 'scheduled-tasks', original.id])
  const schedule = { kind: 'cron', expression: '15 10 * * *', timeZone: 'Asia/Tokyo' }
  const execution = { kind: 'session', targetSessionId: 'authenticated-session' }
  const notification = { enabled: false, channels: [] }
  expect((await put({ schedule: { ...schedule, extra: ['foreign'] } })).status).toBe(400)
  expect((await put({ schedule, expectedRevision: 2 })).status).toBe(409)
  expect(await readFile(file, 'utf8')).toBe(bytes)
  const edited = await invoke({ action: 'update', id: original.id, expectedRevision: 1, changes: { schedule, execution, notification } })
  expect(edited.status).toBe(200)
  expect(await edited.json()).toMatchObject({ task: {
    schedule: { ...schedule, extra: ['stored'] }, execution: original.execution,
    notification: { ...notification, template: 'fixture' }, revision: 2,
  } })

  const once = { kind: 'once', runAt: '2099-01-01T10:00:00Z', timeZone: 'UTC' }
  expect((await put({ schedule: once, execution: { kind: 'new-session' }, expectedRevision: 2 })).status).toBe(200)
  const stored = JSON.parse(await readFile(file, 'utf8'))
  expect(stored.extra).toEqual({ saved: true })
  expect(stored.tasks[0].schedule).toEqual({ ...once, extra: ['stored'] })
  expect(stored.tasks[0].execution).toEqual({ kind: 'new-session', annotation: { saved: true } })
  expect(stored.tasks[0].permissionMode).toBe('default')
  expect((await put({ schedule, expectedRevision: 3 })).status).toBe(200)
  const restored = JSON.parse(await readFile(file, 'utf8')).tasks[0]
  expect(restored.schedule).toEqual({ ...schedule, extra: ['stored'] })
  expect(restored.notification).toEqual({ ...notification, template: 'fixture' })
})

test('update is a bounded patch and deletion returns a historical snapshot', async () => {
  const { task } = await (await invoke(create)).json() as any
  const updatedResponse = await invoke({ action: 'update', id: task.id, expectedRevision: task.revision, changes: { enabled: false } })
  expect(updatedResponse.status).toBe(200)
  const { task: updated } = await updatedResponse.json() as any
  expect(updated).toMatchObject({ prompt: task.prompt, schedule: task.schedule, enabled: false })
  expect((await invoke({ action: 'update', id: task.id, changes: { sourceSessionId: 'spoofed' } })).status).toBe(400)
  expect((await invoke({ action: 'delete', id: task.id, expectedRevision: task.revision })).status).toBe(409)
  const deleted = await (await invoke({ action: 'delete', id: task.id, expectedRevision: updated.revision })).json() as any
  expect(deleted).toMatchObject({ kind: 'scheduled_task', operation: 'deleted', taskId: task.id, task: { name: task.name } })
  expect(await tasks.listTasks()).toEqual([])
})

test('changing the notification policy keeps delivery enabled in step, as creation derives it', async () => {
  const { task } = await (await invoke({ ...create, notificationPolicy: 'none' })).json() as any
  expect(task.notification.enabled).toBe(false)
  const resumed = await (await invoke({ action: 'update', id: task.id, changes: { notificationPolicy: 'important' } })).json() as any
  expect(resumed.task).toMatchObject({ notificationPolicy: 'important', notification: { enabled: true, channels: ['desktop'] } })
  const muted = await (await invoke({ action: 'update', id: task.id, changes: { notificationPolicy: 'none' } })).json() as any
  expect(muted.task).toMatchObject({ notificationPolicy: 'none', notification: { enabled: false } })
  const explicit = await (await invoke({ action: 'update', id: task.id, changes: { notificationPolicy: 'all', notification: { enabled: true, channels: ['desktop', 'telegram'] } } })).json() as any
  expect(explicit.task.notification).toEqual({ enabled: true, channels: ['desktop', 'telegram'] })
})

test('result queries preserve status and session links and page bounded output without starting a task', async () => {
  const pageCalls: unknown[] = []
  const run = { id: 'r', taskId: 't', taskName: 'Review', prompt: 'Inspect', status: 'failed' as const, startedAt: '2026-01-01T00:00:00Z', sessionId: 's', output: 'a'.repeat(250), error: 'missing fixture' }
  const runs = {
    getRunsPage: async (options: unknown) => { pageCalls.push(options); return { runs: [{ id: 'r', taskId: 't', status: 'failed', sessionId: 's' }], nextCursor: 'next' } },
    getRunDetail: async (id: string) => id === 'r' ? run : null,
  } as unknown as Pick<CronScheduler, 'getRunsPage' | 'getRunDetail'>
  const listed = await (await invoke({ action: 'runs', taskId: 't', limit: 10, cursor: 'cursor' }, runs)).json() as any
  expect(listed).toMatchObject({ kind: 'scheduled_task_runs', nextCursor: 'next', runs: [{ status: 'failed', sessionId: 's' }] })
  expect(pageCalls).toEqual([{ taskId: 't', limit: 10, cursor: 'cursor', summaryOnly: true }])
  const first = await (await invoke({ action: 'run', runId: 'r', maxChars: 100 }, runs)).json() as any
  expect(first.runs[0]).toMatchObject({ output: 'a'.repeat(100), outputTruncated: true, nextOutputOffset: 100, outputTotalChars: 250, error: 'missing fixture', status: 'failed', sessionId: 's' })
  const last = await (await invoke({ action: 'run', runId: 'r', maxChars: 100, outputOffset: 200 }, runs)).json() as any
  expect(last.runs[0]).toMatchObject({ output: 'a'.repeat(50), outputTruncated: false })
  expect(last.runs[0]).not.toHaveProperty('nextOutputOffset')
  expect((await invoke({ action: 'run', runId: 'missing' }, runs)).status).toBe(404)
})

test.each(['off', 'on'])('chat pages preserve review outcomes from task history with the index %s', async mode => {
  const { cronScheduler } = await import('../services/cronScheduler.js')
  const { resetScheduledRunReadModelForTests } = await import('../services/localIndex/scheduledRunReadModel.js')
  const { handleScheduledTasksApi } = await import('./scheduled-tasks.js')
  const range = { branch: 'private-branch', base: 'a'.repeat(40), head: 'b'.repeat(40), count: 1 }
  const runs = [
    { status: 'completed', review: { outcome: 'skipped', range: { ...range, base: range.head, count: 0 } } },
    { status: 'completed', review: { outcome: 'reviewed', range }, output: 'private output' },
    { status: 'failed', review: { outcome: 'diverged' }, error: 'private error' },
    { status: 'timeout', review: { outcome: 'uncertain', range }, sessionId: 'fixture' },
  ].map((run, i) => ({
    id: 'run-' + i, taskId: 'review', startedAt: '2026-01-01T00:00:00Z',
    taskName: 'private name', prompt: 'private prompt', ...run,
  }))
  await writeFile(join(dir, 'scheduled_tasks_log.json'), JSON.stringify({ runs }))
  const originalMode = process.env.ECHOFLOW_LOCAL_INDEX
  process.env.ECHOFLOW_LOCAL_INDEX = mode
  try {
    const list = async (cursor?: string) => {
      const response = await invoke({ action: 'runs', taskId: 'review', limit: 2, cursor }, cronScheduler)
      expect(response.status).toBe(200)
      return response.json()
    }
    const first = await list()
    expect(first.revisionToken).toStartWith(mode === 'on' ? 'sqlite:' : 'file:')
    expect(first.runs).toHaveLength(2)
    expect(first.nextCursor).toBeString()
    const second = await list(first.nextCursor)
    expect(second.runs).toHaveLength(2)
    expect(second.nextCursor).toBeUndefined()
    const summaries = [...first.runs, ...second.runs]
    expect(JSON.stringify(summaries)).not.toContain('private')
    const url = new URL('http://localhost/api/scheduled-tasks/review/runs?limit=20')
    const history = await handleScheduledTasksApi(new Request(url), url, url.pathname.slice(1).split('/'))
    expect((await history.json()).runs).toEqual(runs)
    for (const [index, run] of runs.entries()) {
      const detail = await invoke({ action: 'run', runId: run.id }, cronScheduler)
      expect((await detail.json()).runs[0]).toMatchObject(run)
      expect(summaries[index]).toMatchObject({ id: run.id, status: run.status })
      expect(summaries[index].review).toEqual({ outcome: run.review.outcome })
    }
  } finally {
    await resetScheduledRunReadModelForTests()
    if (originalMode === undefined) delete process.env.ECHOFLOW_LOCAL_INDEX
    else process.env.ECHOFLOW_LOCAL_INDEX = originalMode
  }
})

test('the tool endpoint authentication rejects browser requests and mismatched session tokens', () => {
  const req = (headers: Record<string, string>) => new Request('http://127.0.0.1/api/scheduled-task-tools', { method: 'POST', headers })
  const auth = (id: string, token: string) => id === 's' && token === 'fixture-token'
  expect(authenticateCollaborationCaller(req({ 'x-session-id': 's', authorization: 'Bearer fixture-token' }), auth)).toBe('s')
  expect(authenticateCollaborationCaller(req({ 'x-session-id': 'spoofed', authorization: 'Bearer fixture-token' }), auth)).toBeNull()
  expect(authenticateCollaborationCaller(req({ 'x-session-id': 's', authorization: 'Bearer fixture-token', origin: 'http://127.0.0.1' }), auth)).toBeNull()
})

test('desktop REST mutations validate the same schedule shape and reject protected or mistyped fields', async () => {
  const { handleScheduledTasksApi } = await import('./scheduled-tasks.js')
  const ui = (body: unknown, method = 'POST', id?: string) => {
    const url = new URL(`http://127.0.0.1/api/scheduled-tasks${id ? `/${id}` : ''}`)
    return handleScheduledTasksApi(new Request(url, { method, body: JSON.stringify(body) }), url, ['api', 'scheduled-tasks', ...(id ? [id] : [])])
  }
  expect((await ui(null)).status).toBe(400)
  expect((await ui({ cron: '* * * * *', prompt: 'Task', enabled: 'false' })).status).toBe(400)
  expect((await ui({ prompt: 'Task', schedule: { kind: 'once', runAt: '2099-01-01T00:00:00Z', timeZone: 'Invalid/Zone' } })).status).toBe(400)
  const created = await ui({ name: 'UI reminder', prompt: 'Task', schedule: create.schedule })
  expect(created.status).toBe(201)
  const { task } = await created.json() as any
  expect((await ui({ sourceSessionId: 'spoofed' }, 'PUT', task.id)).status).toBe(400)
  expect((await ui({ cronRunsOnce: true }, 'PUT', task.id)).status).toBe(400)
  expect((await ui({ prompt: 'Task', cron: '0 9 * * *', cronRunsOnce: true })).status).toBe(400)
  expect((await invoke({ action: 'update', id: task.id, changes: { cronRunsOnce: true } })).status).toBe(400)
  expect((await ui({ enabled: false, expectedRevision: task.revision }, 'PUT', task.id)).status).toBe(200)
})
