import { afterEach, beforeEach, expect, test, spyOn, mock } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureSessionCollaborationHost, getSessionCollaborationService, handleSessionCollaborationEvent } from '../services/sessionCollaborationHost.js'
import { cronScheduler } from '../services/cronScheduler.js'
import { resetScheduledRunReadModelForTests } from '../services/localIndex/scheduledRunReadModel.js'
import type { ScheduledRunSummary } from '../services/localIndex/scheduledRunIndex.js'
import { handleSessionsApi } from '../api/sessions.js'
import { groupDashboard } from '../../../mobile/src/core/dashboard.js'
import type { Session } from '../../../mobile/src/core/types.js'

let directory: string
let previous: string | undefined
let dispose: () => void
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mobile-completion-route-'))
  previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
})
afterEach(async () => {
  dispose()
  mock.restore()
  await resetScheduledRunReadModelForTests()
  if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previous
  await rm(directory, { recursive: true, force: true })
})

test('mobile-status retains the origin of a silent completion across restart and clears it for manual work', async () => {
  const sessionId = 'scheduled-origin'
  const first = await getSessionCollaborationService()
  const startedAt = new Date(Date.now() - 10_000).toISOString()
  const completedAt = new Date(Date.now() - 5_000).toISOString()
  const run: ScheduledRunSummary = {
    id: 'muted-run', taskId: 'task', sessionId, startedAt, completedAt, status: 'completed',
    hasOutput: true, hasError: false, notificationAllowed: false,
  }
  const runs = spyOn(cronScheduler, 'getRunsPage').mockResolvedValue({ runs: [], revisionToken: 'initial' })
  const snapshot = async () => {
    const url = new URL('http://127.0.0.1/api/sessions/mobile-status')
    const response = await handleSessionsApi(new Request(url), url, ['api', 'sessions', 'mobile-status'])
    expect(response.status).toBe(200)
    return (await response.json()).sessions[0]
  }
  const result = { type: 'result', is_error: false, uuid: 'result-one' }
  await handleSessionCollaborationEvent(first, { type: 'user-input', sessionId })
  await handleSessionCollaborationEvent(first, { type: 'output', sessionId, message: result, scheduledResult: true })
  expect(await snapshot()).toMatchObject({ id: sessionId, scheduledResult: true, terminalOutcome: 'completed' })
  runs.mockResolvedValue({ runs: [run], revisionToken: 'published' })
  dispose()
  dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  const recovered = await snapshot()
  expect(recovered.completedAt).toBeGreaterThan(Date.parse(completedAt))
  expect(recovered.scheduledResult).toBe(true)
  expect(recovered.scheduledRuns).toEqual([{ runId: run.id, completedAt: Date.parse(completedAt), status: 'completed', notify: false }])
  const next = await getSessionCollaborationService()
  await handleSessionCollaborationEvent(next, { type: 'user-input', sessionId })
  await handleSessionCollaborationEvent(next, {
    type: 'output', sessionId, message: { ...result, uuid: 'manual-result', scheduledResult: true },
  })
  const manual = await snapshot()
  expect(manual.terminalOutcome).toBe('completed')
  expect(manual.scheduledResult).toBeUndefined()
  expect(manual.scheduledRuns).toEqual(recovered.scheduledRuns)
})

test('mobile-status preserves individual run decisions without sending the source history to the phone', async () => {
  const finish = Date.now() - 100
  const session = {
    sessionId: 'same', taskId: 'demo', taskName: 'private-name', prompt: 'private-prompt',
    output: 'private-output', error: 'private-error',
  }
  const runs = [
    { ...session, id: 'first', status: 'completed', notificationPolicy: 'important', notificationDecision: 'silent' },
    { ...session, id: 'second', status: 'failed', notificationPolicy: 'failed' },
    { ...session, id: 'third', status: 'timeout', notificationPolicy: 'all' },
    { ...session, id: 'last', status: 'completed', notificationPolicy: 'all' },
  ].map((item, i) => ({
    ...item, startedAt: new Date(finish - 1 + i * 2).toISOString(), completedAt: new Date(finish + i * 2).toISOString(),
  }))
  await writeFile(join(directory, 'scheduled_tasks_log.json'), JSON.stringify({ runs }))
  const url = new URL('http://127.0.0.1/api/sessions/mobile-status')
  const response = await handleSessionsApi(new Request(url), url, ['api', 'sessions', 'mobile-status'])
  expect(response.status).toBe(200)
  const payload = await response.json()
  expect(payload.sessions).toEqual([{
    id: 'same', activityState: 'idle', terminalOutcome: 'completed', completedAt: finish + 6, scheduledResult: true,
    scheduledRuns: runs.map((run, i) => ({
      runId: run.id, status: run.status, completedAt: finish + i * 2, notify: i !== 0,
    })),
  }])
  expect(JSON.stringify(payload)).not.toContain('private-')
})

test('production mobile-status keeps successful completion after runtime/host recovery and a fresh phone snapshot', async () => {
  const service = await getSessionCollaborationService()
  const now = new Date()
  const scheduled: ScheduledRunSummary = {
    id: 'scheduled-run', taskId: 'task', sessionId: 'scheduled', status: 'completed',
    startedAt: now.toISOString(), completedAt: now.toISOString(),
    hasOutput: true, hasError: false,
  }
  const runs = spyOn(cronScheduler, 'getRunsPage').mockResolvedValue({
    runs: [scheduled],
    revisionToken: 'stable',
  })
  await handleSessionCollaborationEvent(service, { type: 'user-input', sessionId: 'manual' })
  await handleSessionCollaborationEvent(service, { type: 'output', sessionId: 'manual', message: { type: 'result', subtype: 'success', is_error: false, result: 'Fixture completed', uuid: 'completion-1' } })
  await handleSessionCollaborationEvent(service, { type: 'stopped', sessionId: 'stopped' })
  await handleSessionCollaborationEvent(service, { type: 'output', sessionId: 'stopped', message: { type: 'result', is_error: false, uuid: 'stopped-late-result' } })
  await handleSessionCollaborationEvent(service, { type: 'output', sessionId: 'failed', message: { type: 'result', is_error: true, uuid: 'failed-result' } })
  const sessions = ['manual', 'scheduled', 'stopped', 'failed', 'unknown'].map(id => ({
    id, title: id, createdAt: now.toISOString(), modifiedAt: now.toISOString(), messageCount: 2,
    projectPath: '/fixture', workDir: '/fixture', workDirExists: true,
  } satisfies Session))
  async function snapshot() {
    const url = new URL('http://127.0.0.1/api/sessions/mobile-status')
    const response = await handleSessionsApi(new Request(url), url, ['api', 'sessions', 'mobile-status'])
    expect(response.status).toBe(200)
    return (await response.json()).sessions
  }
  const initial = await snapshot()
  expect(groupDashboard(sessions, initial, now).completedToday).toBe(2)
  dispose()
  dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  const recovered = await snapshot()
  expect(recovered).toEqual(initial)
  expect(groupDashboard(sessions, recovered, now).completedToday).toBe(2)
  expect(groupDashboard(sessions, [], now).completedToday).toBe(0)
  expect(runs).toHaveBeenCalledTimes(2)
  expect(runs.mock.calls.map(([options]) => options?.summaryOnly)).toEqual([true, true])
})
