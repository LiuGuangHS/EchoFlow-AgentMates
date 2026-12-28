import { expect, test } from 'bun:test'
import { FIXTURE_TOKEN, startFixtureServer } from './fixture-server'
import { ApiClient } from '../src/core/client'
import { applySchedulePreset, createScheduleInput, newScheduleDraft, scheduleDraftForTask, scheduleUpdate } from '../src/core/scheduleDraft'
import type { ScheduledTask } from '../src/core/operations'

test('local mobile fixture supports single executions and revision-checked schedule edits', async () => {
  const fixture = startFixtureServer({ port: 0, quiet: true })
  const base = `http://127.0.0.1:${fixture.server.port}/api/scheduled-tasks`
  const headers = { authorization: `Bearer ${FIXTURE_TOKEN}`, 'content-type': 'application/json' }
  try {
    const capabilities = await fetch(base + '/notification-capabilities', { headers })
    expect(capabilities.status).toBe(200)
    expect(await capabilities.json()).toEqual({ channels: { desktop: true, feishu: false, telegram: false } })
    expect((await fetch(base + '/notification-capabilities', { method: 'POST', headers, body: '{}' })).status).toBe(405)
    const draft = applySchedulePreset(newScheduleDraft('Asia/Shanghai'), 'halfHour')
    const input = createScheduleInput({ name: 'Fixture once', prompt: 'check', execution: { kind: 'session', targetSessionId: 'fixture-chat' }, folderPath: '', useWorktree: false, channels: ['desktop'], notificationPolicy: 'failed' }, draft)
    const response = await fetch(base, { method: 'POST', headers, body: JSON.stringify(input) })
    expect(response.status).toBe(201)
    const { task } = await response.json() as { task: ScheduledTask }
    expect(task.schedule).toEqual(input.schedule)
    expect(task.execution).toEqual(input.execution)
    expect(task.nextRunAt).toBe(Date.parse(task.schedule!.kind === 'once' ? task.schedule!.runAt : ''))
    const update = scheduleUpdate({ ...scheduleDraftForTask(task), frequency: 'specificDays', selectedDays: [1, 3, 5], time: '10:30' }, task)
    const save = () => fetch(`${base}/${task.id}`, { method: 'PUT', headers, body: JSON.stringify(update) })
    const saved = await save()
    expect(saved.status).toBe(200)
    expect((await saved.json() as { task: ScheduledTask }).task.schedule).toEqual({ kind: 'cron', expression: '30 10 * * 1,3,5', timeZone: 'Asia/Shanghai' })
    expect((await save()).status).toBe(409)
    // Older clients run with {} and delete without a body.
    expect((await fetch(`${base}/${task.id}/run`, { method: 'POST', headers, body: '{}' })).status).toBe(200)
    expect((await fetch(`${base}/${task.id}`, { method: 'DELETE', headers })).status).toBe(200)
  } finally { await fixture.close() }
})

test.each(['POST', 'DELETE'] as const)('design fixture checks %s against the task the phone confirmed', async method => {
  const fixture = startFixtureServer({ port: 0, quiet: true, design: true })
  try {
    const client = new ApiClient({
      id: 'desk', name: 'Design fixture', auth: 'lan', url: `http://127.0.0.1:${fixture.server.port}`,
    }, FIXTURE_TOKEN, { fetch })
    const base = '/api/scheduled-tasks'
    const list = async () => (await client.get<{ tasks: ScheduledTask[] }>(base)).tasks
    const tasks = await list()
    expect(tasks).toHaveLength(4)
    expect(tasks.every(task => task.revision === 1)).toBe(true)
    const original = tasks[1]!
    const confirmed = { expectedRevision: original.revision }
    const path = base + '/' + original.id
    const action = method === 'POST' ? path + '/run' : path
    const submit = (body: unknown) => method === 'POST' ? client.post(action, body) : client.request(action, { method, body })
    const before = await client.get('/__fixture/status')
    const history = await client.get(path + '/runs')
    const { task } = await client.put<{ task: ScheduledTask }>(path, {
      prompt: 'Updated on another device', ...confirmed,
    })
    expect(task).toMatchObject({ revision: 2, prompt: 'Updated on another device' })

    await expect(submit(confirmed)).rejects.toMatchObject({ status: 409, code: 'CONFLICT' })
    const badRequest = { status: 400, code: 'BAD_REQUEST' }
    for (const invalid of [
      null, [], { revision: 2 }, { expectedRevision: 2, extra: true },
      { expectedRevision: '2' }, { expectedRevision: null }, { expectedRevision: 0 }, { expectedRevision: 1.5 },
    ]) {
      await expect(submit(invalid)).rejects.toMatchObject(badRequest)
    }
    await expect(client.request(action, {
      method, rawBody: new TextEncoder().encode('{'), contentType: 'application/json',
    })).rejects.toMatchObject(badRequest)
    expect(await client.get('/__fixture/status')).toEqual(before)
    expect(await client.get(path + '/runs')).toEqual(history)
    const fresh = (await list()).find(item => item.id === original.id)!
    expect(fresh).toEqual(task)
    expect(fresh.lastFiredAt).toBeUndefined()

    expect(await submit({ expectedRevision: fresh.revision })).toEqual({ ok: true })
    if (method === 'POST') {
      expect(await client.get(path + '/runs')).toMatchObject({ runs: [{ taskId: original.id, status: 'running' }] })
    } else {
      expect((await list()).some(item => item.id === original.id)).toBe(false)
    }
  } finally { await fixture.close() }
})
