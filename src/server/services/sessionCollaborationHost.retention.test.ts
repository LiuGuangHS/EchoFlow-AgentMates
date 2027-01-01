import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { getOriginalCwd, setOriginalCwd } from '../../bootstrap/state.js'
import { getEchoFlowInternalDir } from '../../utils/echoFlowConfigRoot.js'
import { getFsImplementation } from '../../utils/fsOperations.js'
import { updateSettingsForSource } from '../../utils/settings/settings.js'
import { resetSettingsCache, setSessionSettingsCache } from '../../utils/settings/settingsCache.js'
import { replaceSnapshot } from './recoverableJsonFile.js'
import { configureSessionCollaborationHost, getSessionCollaborationService, handleSessionCollaborationEvent } from './sessionCollaborationHost.js'
import { sessionService } from './sessionService.js'
import { SettingsService } from './settingsService.js'
import { admitSessionUserTurn, emitSessionTurnEvent, hasSessionWorkerCapacity } from './sessionTurnEvents.js'

let directory: string
let statePath: string
let previousConfig: string | undefined
let dispose: () => void

beforeEach(async () => {
  directory = await fs.mkdtemp(join(tmpdir(), 'collaboration-retention-'))
  previousConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  resetSettingsCache()
  statePath = join(getEchoFlowInternalDir(directory), 'session-collaboration', 'state.json')
  dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  await getSessionCollaborationService()
})

afterEach(async () => {
  dispose()
  mock.restore()
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  resetSettingsCache()
  await fs.rm(directory, { recursive: true, force: true })
})

async function retention(days: number) {
  await new SettingsService().updateUserSettings({ cleanupPeriodDays: days })
  expect(sessionService.shouldPersistSession()).toBe(days !== 0)
}

function input(sessionId: string) {
  emitSessionTurnEvent({ type: 'user-input', sessionId })
  emitSessionTurnEvent({ type: 'input-committed', sessionId })
}

function complete(sessionId: string, uuid: string, result: string) {
  emitSessionTurnEvent({ type: 'output', sessionId, scheduledResult: true,
    message: { type: 'result', is_error: false, uuid, result } })
}

async function persisted() {
  // The capacity probe waits for all earlier host events without reserving a turn.
  await hasSessionWorkerCapacity('probe')
  return JSON.parse(await fs.readFile(statePath, 'utf8'))
}

test('side chat admission, output and teardown leave the parent collaboration file untouched', async () => {
  input('parent')
  complete('parent', 'parent-result', 'saved parent')
  const before = await persisted()
  const sessionId = 'side-temporary'
  const lease = await admitSessionUserTurn(sessionId, () => true)
  input(sessionId)
  emitSessionTurnEvent({ type: 'output', sessionId, message: {
    type: 'control_request', request_id: 'permission', request: { subtype: 'can_use_tool', tool_name: 'Read' },
  } })
  complete(sessionId, 'temporary-result', 'private side reply')
  const during = await persisted()
  await lease.release()
  emitSessionTurnEvent({ type: 'stopped', sessionId })
  emitSessionTurnEvent({ type: 'deleted', sessionId })
  complete(sessionId, 'late', 'late side reply')
  expect(await persisted()).toEqual(before)
  expect(during).toEqual(before)
})

test.each([
  [365, 365, true],
  [0, 0, false],
  [0, 365, false],
  [365, 0, false],
] as const)('retention %i to %i keeps completion evidence and respects the entire turn', async (start, end, keep) => {
  await retention(start)
  const lease = await admitSessionUserTurn('main', () => true)
  input('main')
  await hasSessionWorkerCapacity('probe')
  if (start !== end) await retention(end)
  complete('main', 'receipt', 'turn body')
  const state = await persisted()
  await lease.release()
  expect(state.members.main).toMatchObject({
    state: 'completed', completionResultId: 'receipt', scheduledResult: true, completedAt: expect.any(String),
  })
  expect(JSON.stringify(state).includes('turn body')).toBe(keep)
})

test('ordinary results survive unrelated settings writes and merged cache refreshes', async () => {
  await retention(365)
  const settings = new SettingsService()
  const results: string[] = []
  for (const step of ['control', 'setting', 'refresh', 'next']) {
    const lease = await admitSessionUserTurn('ordinary', () => true)
    input('ordinary')
    await hasSessionWorkerCapacity('probe')
    if (step === 'setting') await settings.updateUserSettings({ autoUpdateEnabled: false })
    if (step === 'refresh') resetSettingsCache()
    complete('ordinary', step, 'result-' + step)
    const { ordinary } = (await persisted()).members
    await lease.release()
    expect(ordinary).toMatchObject({ state: 'completed', completionResultId: step })
    results.push(ordinary.result)
  }
  expect(results).toEqual(['result-control', 'result-setting', 'result-refresh', 'result-next'])
})

test('failed settings publication leaves the turn allowed and streaming uses the merged cache', async () => {
  await retention(365)
  const read = spyOn(getFsImplementation(), 'readFileSync')
  const reads = () => read.mock.calls.filter(([path]) => path === join(directory, 'settings.json')).length
  input('main')
  await persisted()
  await expect(new SettingsService().updateUserSettings({ cleanupPeriodDays: 0 }, async () => {
    throw new Error('fixture refused publication')
  })).rejects.toThrow('fixture refused publication')
  expect(reads()).toBe(0)
  resetSettingsCache()
  for (let i = 0; i < 50; i++) {
    emitSessionTurnEvent({ type: 'output', sessionId: 'main', message: { type: 'assistant', text: 'part' } })
  }
  await hasSessionWorkerCapacity('probe')
  expect(reads()).toBe(0)
  complete('main', 'kept', 'allowed')
  expect((await persisted()).members.main.result).toBe('allowed')
  expect(reads()).toBe(1)
})

test('direct merged cache refreshes fence only turns that cross a disable', async () => {
  const publish = (cleanupPeriodDays: number) => setSessionSettingsCache({ settings: { cleanupPeriodDays }, errors: [] })
  publish(365)
  input('main')
  publish(30)
  complete('main', 'saved', 'still allowed')
  expect((await persisted()).members.main.result).toBe('still allowed')
  input('main')
  publish(0)
  input('disabled')
  publish(365)
  complete('main', 'crossed', 'private during')
  complete('disabled', 'started', 'private start')
  const state = await persisted()
  expect(state.members.main).toMatchObject({ completionResultId: 'crossed', result: 'still allowed' })
  expect(state.members.disabled.completionResultId).toBe('started')
  expect(JSON.stringify(state)).not.toContain('private')
})

test('a disable in another config root cannot suppress or authorize this root’s results', async () => {
  await retention(365)
  input('main')
  await persisted()
  const other = join(directory, 'other')
  await fs.mkdir(other)
  try {
    process.env.CLAUDE_CONFIG_DIR = other
    await retention(0)
    process.env.CLAUDE_CONFIG_DIR = directory
    complete('main', 'allowed', 'original root')
    expect((await persisted()).members.main.result).toBe('original root')
    process.env.CLAUDE_CONFIG_DIR = other
    expect(sessionService.shouldPersistSession()).toBe(false)
  } finally {
    process.env.CLAUDE_CONFIG_DIR = directory
  }
})

test('a settings commit that finishes under another root still fences the initiating root', async () => {
  await retention(365)
  input('main')
  await persisted()
  const other = join(directory, 'other')
  await fs.mkdir(other)
  const settings = new SettingsService()
  try {
    await settings.updateUserSettings({ cleanupPeriodDays: 0 }, async update => {
      await replaceSnapshot(update)
      process.env.CLAUDE_CONFIG_DIR = other
    })
    expect(sessionService.shouldPersistSession()).toBe(true)
  } finally {
    process.env.CLAUDE_CONFIG_DIR = directory
  }
  await settings.updateUserSettings({ cleanupPeriodDays: 365 })
  complete('main', 'finished', 'private across roots')
  const state = await persisted()
  expect(state.members.main.completionResultId).toBe('finished')
  expect(JSON.stringify(state)).not.toContain('private')
})

test('a root switch before the queue drains keeps old events out of the new root', async () => {
  await retention(365)
  const other = join(directory, 'other')
  await fs.mkdir(other)
  input('old-root')
  complete('old-root', 'late', 'old reply')
  try {
    process.env.CLAUDE_CONFIG_DIR = other
    await hasSessionWorkerCapacity('probe')
    input('new-root')
    complete('new-root', 'fresh', 'new reply')
    await hasSessionWorkerCapacity('probe')
    const stored = await fs.readFile(join(getEchoFlowInternalDir(other), 'session-collaboration', 'state.json'), 'utf8')
    expect(Object.keys(JSON.parse(stored).members)).toEqual(['new-root'])
    expect(stored).toContain('new reply')
    expect(stored).not.toContain('old reply')
  } finally {
    process.env.CLAUDE_CONFIG_DIR = directory
  }
})

test('only effective retention changes fence a turn across user, project and local publications', async () => {
  const cwd = getOriginalCwd()
  const project = join(directory, 'project')
  setOriginalCwd(project)
  const settings = new SettingsService(project)
  try {
    await settings.updateProjectSettings({ cleanupPeriodDays: 365 })
    input('main')
    await settings.updateUserSettings({ cleanupPeriodDays: 0 })
    complete('main', 'visible', 'project permits this')
    expect((await persisted()).members.main.result).toBe('project permits this')
    for (const source of ['project', 'local']) {
      input('main')
      for (const cleanupPeriodDays of [0, 365]) {
        if (source === 'project') await settings.updateProjectSettings({ cleanupPeriodDays })
        else await settings.updateLocalSettings({ cleanupPeriodDays })
      }
      complete('main', source, 'private ' + source)
      const state = await persisted()
      expect(state.members.main).toMatchObject({ completionResultId: source, result: 'project permits this' })
      expect(JSON.stringify(state)).not.toContain('private')
    }
  } finally {
    setOriginalCwd(cwd)
  }
})

test('back-to-back server writes fence concurrent turns without an intervening settings read', async () => {
  await retention(365)
  input('saved')
  complete('saved', 'before', 'saved before')
  await persisted()
  input('saved')
  const lease = await admitSessionUserTurn('reserved', () => true)
  const settings = new SettingsService()
  await Promise.all([
    settings.updateUserSettings({ cleanupPeriodDays: 0 }),
    settings.updateUserSettings({ cleanupPeriodDays: 365 }),
  ])
  input('reserved')
  complete('saved', 'during', 'private in flight')
  complete('reserved', 'reserved', 'private reservation')
  input('fresh')
  complete('fresh', 'after', 'saved after')
  const state = await persisted()
  await lease.release()
  expect(state.members.saved).toMatchObject({ completionResultId: 'during', result: 'saved before' })
  expect(state.members.reserved.completionResultId).toBe('reserved')
  expect(state.members.fresh.result).toBe('saved after')
  expect(JSON.stringify(state)).not.toContain('private')
})

test('disabling and restoring retention between events invalidates just the in-flight result', async () => {
  await retention(365)
  input('same')
  complete('same', 'old', 'saved before')
  await persisted()
  input('same')
  await hasSessionWorkerCapacity('probe')
  await retention(0)
  await retention(365)
  complete('same', 'middle', 'private middle')
  const state = await persisted()
  expect(state.members.same).toMatchObject({ completionResultId: 'middle', result: 'saved before' })
  expect(JSON.stringify(state)).not.toContain('private middle')
  input('same')
  complete('same', 'new', 'saved after')
  expect((await persisted()).members.same.result).toBe('saved after')
})

test('queued inputs and results retain their own policy across concurrent sessions and replays', async () => {
  const allowed = spyOn(sessionService, 'shouldPersistSession').mockReturnValue(false)
  input('first')
  allowed.mockReturnValue(true)
  input('second')
  input('third')
  complete('first', 'old', 'private input')
  allowed.mockReturnValue(false)
  emitSessionTurnEvent({ type: 'output', sessionId: 'second', message: {
    type: 'result', uuid: 'failed', is_error: true, errors: ['private failure'],
  } })
  allowed.mockReturnValue(true)
  complete('third', 'public', 'allowed reply')
  const state = await persisted()
  expect(state.members.first.completionResultId).toBe('old')
  expect(state.members.second.state).toBe('failed')
  expect(state.members.third.result).toBe('allowed reply')
  expect(JSON.stringify(state)).not.toContain('private')
  input('first')
  complete('first', 'old', 'private replay')
  expect((await persisted()).members.first.state).toBe('running')
  complete('first', 'fresh', 'allowed again')
  const next = await persisted()
  expect(next.members.first.result).toBe('allowed again')
  expect(JSON.stringify(next)).not.toContain('private')
})

test('a stopped turn cannot overwrite an earlier result with a late reply', async () => {
  input('main')
  complete('main', 'before', 'saved')
  await persisted()
  await retention(0)
  input('main')
  emitSessionTurnEvent({ type: 'stopped', sessionId: 'main' })
  await hasSessionWorkerCapacity('probe')
  await retention(365)
  complete('main', 'late', 'private after stop')
  expect((await persisted()).members.main).toMatchObject({ state: 'stopped', completionResultId: 'before', result: 'saved' })
})

test.each(['failure', 'success'])('old private %s cannot claim a later turn after another completion', async outcome => {
  const sessionId = 'reused'
  const replay = () => emitSessionTurnEvent({ type: 'output', sessionId, message: {
    type: 'result', is_error: outcome === 'failure', uuid: 'old', result: 'private reply',
  } })
  await retention(0)
  input(sessionId)
  replay()
  await persisted()
  await retention(365)
  input(sessionId)
  complete(sessionId, 'second', 'saved second')
  input(sessionId)
  replay()
  const state = await persisted()
  expect(state.members.reused).toMatchObject({ state: 'running', result: 'saved second', completionResultId: 'second' })
  complete(sessionId, 'third', 'saved third')
  expect((await persisted()).members.reused.result).toBe('saved third')
})

test('a late result after host restart cannot inherit a new recording grant', async () => {
  input('main')
  complete('main', 'saved', 'old reply')
  await persisted()
  dispose()
  dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  complete('main', 'unattributed', 'private late reply')
  const state = await persisted()
  expect(state.members.main).toMatchObject({ state: 'completed', result: 'old reply' })
  expect(JSON.stringify(state)).not.toContain('private')
})

test('a result rejected during a new reservation cannot be replayed after its input commits', async () => {
  await retention(0)
  input('main')
  await persisted()
  emitSessionTurnEvent({ type: 'stopped', sessionId: 'main' })
  await retention(365)
  const lease = await admitSessionUserTurn('main', () => true)
  complete('main', 'late', 'private earlier result')
  input('main')
  complete('main', 'late', 'private earlier result')
  const state = await persisted()
  await lease.release()
  expect(state.members.main.state).toBe('running')
  expect(JSON.stringify(state)).not.toContain('private')
  complete('main', 'real', 'current reply')
  expect((await persisted()).members.main.result).toBe('current reply')
})

test('a released uncommitted private input does not suppress the next accepted turn', async () => {
  await retention(0)
  const cancelled = await admitSessionUserTurn('main', () => true)
  emitSessionTurnEvent({ type: 'user-input', sessionId: 'main' })
  await hasSessionWorkerCapacity('probe')
  await cancelled.release()
  await retention(365)
  const accepted = await admitSessionUserTurn('main', () => true)
  input('main')
  complete('main', 'new', 'record this')
  const state = await persisted()
  await accepted.release()
  expect(state.members.main).toMatchObject({ completionResultId: 'new', result: 'record this' })
})

test('a private permission wait and its resolution preserve a previously recorded result', async () => {
  const sessionId = 'approval'
  input(sessionId)
  complete(sessionId, 'old', 'saved before')
  await persisted()
  await retention(0)
  input(sessionId)
  emitSessionTurnEvent({ type: 'output', sessionId, message: {
    type: 'control_request', request_id: 'permission', request: { subtype: 'can_use_tool', tool_name: 'private tool' },
  } })
  const blocked = await persisted()
  expect(blocked.members.approval).toMatchObject({ state: 'blocked', result: 'saved before' })
  expect(JSON.stringify(blocked)).not.toContain('private')
  emitSessionTurnEvent({ type: 'output', sessionId, message: { type: 'control_cancel_request', request_id: 'permission' } })
  complete(sessionId, 'done', 'private body')
  expect((await persisted()).members.approval).toMatchObject({ state: 'completed', result: 'saved before' })
})

test('a retention change while staging the result prevents publication and later write-back', async () => {
  const allowed = spyOn(sessionService, 'shouldPersistSession').mockReturnValue(true)
  input('main')
  await persisted()
  const write = fs.writeFile
  let staged = false
  spyOn(fs, 'writeFile').mockImplementation(async (path, data, options) => {
    await write(path, data, options)
    if (String(path).startsWith(statePath + '.')) {
      staged = true
      allowed.mockReturnValue(false)
    }
  })
  complete('main', 'staged', 'private pending result')
  const state = await persisted()
  expect(staged).toBe(true)
  expect(state.members.main.completionResultId).toBe('staged')
  expect(JSON.stringify(state)).not.toContain('private')
  allowed.mockReturnValue(true)
  input('other')
  expect(JSON.stringify(await persisted())).not.toContain('private')
})

test('a rapid CLI disable while staging fences the result before publication', async () => {
  await retention(365)
  input('main')
  await persisted()
  const write = fs.writeFile
  const errors: Array<Error | null> = []
  spyOn(fs, 'writeFile').mockImplementationOnce(async (path, data, options) => {
    await write(path, data, options)
    for (const cleanupPeriodDays of [0, 365]) {
      errors.push(updateSettingsForSource('userSettings', { cleanupPeriodDays }).error)
    }
  })
  complete('main', 'pending', 'private while staging')
  const state = await persisted()
  expect(errors).toEqual([null, null])
  expect(state.members.main.completionResultId).toBe('pending')
  expect(JSON.stringify(state)).not.toContain('private')
  input('main')
  complete('main', 'later', 'public again')
  expect((await persisted()).members.main.result).toBe('public again')
})

test.each(['close', 'switch roots'])('a staged result loses permission when we %s', async action => {
  await retention(365)
  const service = await getSessionCollaborationService()
  input('main')
  complete('main', 'first', 'saved before')
  input('main')
  await persisted()
  const other = join(directory, 'other')
  await fs.mkdir(other)
  const write = fs.writeFile
  spyOn(fs, 'writeFile').mockImplementationOnce(async (path, data, options) => {
    await write(path, data, options)
    if (action === 'close') dispose()
    else process.env.CLAUDE_CONFIG_DIR = other
  })
  try {
    await expect(handleSessionCollaborationEvent(service, {
      type: 'output', sessionId: 'main', message: { type: 'result', uuid: 'late', is_error: false, result: 'private late' },
    })).rejects.toThrow('Collaboration host changed')
    const stored = await fs.readFile(statePath, 'utf8')
    expect(stored).not.toContain('private late')
    expect(JSON.parse(stored).members.main.result).toBe('saved before')
    expect(await fs.readdir(dirname(statePath))).toEqual(['state.json'])
    expect(await fs.readdir(other)).toEqual([])
  } finally {
    process.env.CLAUDE_CONFIG_DIR = directory
  }
})

test.each([0, 365])('closing a host during a result write protects the replacement host’s newer completion (days %i)', async days => {
  await retention(days)
  const service = await getSessionCollaborationService()
  input('main')
  await persisted()
  const write = fs.writeFile
  const staged = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  spyOn(fs, 'writeFile').mockImplementationOnce(async (path, data, options) => {
    await write(path, data, options)
    staged.resolve()
    await release.promise
  })
  const stale = handleSessionCollaborationEvent(service, {
    type: 'output', sessionId: 'main', message: { type: 'result', uuid: 'stale', is_error: false, result: 'private stale' },
  })
  try {
    await staged.promise
    dispose()
    await retention(365)
    dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    input('main')
    complete('main', 'current', 'saved after restart')
    const before = await persisted()
    expect(before.members.main.result).toBe('saved after restart')
    release.resolve()
    await expect(stale).rejects.toThrow('Collaboration host changed')
    expect(await persisted()).toEqual(before)
    expect(await fs.readdir(dirname(statePath))).toEqual(['state.json'])
  } finally {
    release.resolve()
    await Promise.allSettled([stale])
  }
})

test('a failed publication rolls back the turn and removes staged text before retry', async () => {
  const service = await getSessionCollaborationService()
  input('main')
  const before = await persisted()
  const finish = () => handleSessionCollaborationEvent(service, {
    type: 'output', sessionId: 'main', message: { type: 'result', uuid: 'retry', is_error: false, result: 'pending' },
  })
  spyOn(fs, 'rename').mockRejectedValueOnce(new Error('fixture rename failed'))
  await expect(finish()).rejects.toThrow('fixture rename failed')
  expect(await persisted()).toEqual(before)
  expect(await fs.readdir(dirname(statePath))).toEqual(['state.json'])
  await retention(0)
  await retention(365)
  await finish()
  const state = await persisted()
  expect(state.members.main.completionResultId).toBe('retry')
  expect(JSON.stringify(state)).not.toContain('pending')
})

test('worker results respect delivery-time retention while preserving the stopped parent inbox and receipts', async () => {
  dispose()
  await fs.mkdir(dirname(statePath), { recursive: true })
  await fs.writeFile(statePath, JSON.stringify({ version: 1, revision: 5, messages: [], members: {
    root: { sessionId: 'root', rootSessionId: 'root', parentSessionId: null, state: 'idle', stopped: false },
    worker: { sessionId: 'worker', rootSessionId: 'root', parentSessionId: 'root', state: 'idle', stopped: false },
  } }))
  const handler = await import('../ws/handler.js')
  const { conversationService } = await import('./conversationService.js')
  spyOn(sessionService, 'getSessionSummary').mockResolvedValue({ id: 'worker' } as never)
  spyOn(handler, 'getSessionTurnState').mockReturnValue('running')
  const enqueue = spyOn(conversationService, 'requestControl').mockResolvedValue({ status: 'consumed' })
  dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  const service = await getSessionCollaborationService()
  await retention(0)
  await service.send('root', 'worker', 'assignment', 'assigned')
  await service.onStopped('root')
  await retention(365)
  complete('worker', 'done', 'private worker result')
  const state = await persisted()
  expect(state.members.worker.state).toBe('completed')
  expect(state.messages[0]).toMatchObject({ id: 'assigned', status: 'consumed' })
  expect(state.messages[1]).toMatchObject({ id: 'done', targetSessionId: 'root', status: 'queued', kind: 'completed' })
  expect(enqueue).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(state)).not.toContain('private')
  await service.resume('root')
  expect(enqueue).toHaveBeenCalledTimes(2)
  input('worker')
  complete('worker', 'public', 'public worker result')
  const next = await persisted()
  expect(next.messages[1]).toMatchObject({ id: 'done', status: 'consumed' })
  expect(next.messages[2]).toMatchObject({ id: 'public', status: 'consumed', content: 'public worker result' })
  expect(JSON.stringify(next)).not.toContain('private')
})
