import { afterEach, beforeEach, expect, test, spyOn, mock } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { SessionCollaborationService, type CollaborationMessage } from './sessionCollaborationService.js'
import { handleSessionCollaborationEvent, configureSessionCollaborationHost, getSessionCollaborationService, hasSessionCollaborationPowerActivity } from './sessionCollaborationHost.js'
import { SessionService, sessionService } from './sessionService.js'
import type { LocalIndexGateway } from './localIndex/sessionIndex.js'
import { admitSessionUserTurn, emitSessionTurnEvent } from './sessionTurnEvents.js'
import { SearchService } from './searchService.js'
import { ApiError } from '../middleware/errorHandler.js'
import { handleSessionCollaborationApi } from '../api/sessionCollaboration.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { ensureEchoFlowConfigRoot, getEchoFlowInternalDir, resolveStorageBinding } from '../../utils/echoFlowConfigRoot.js'
import { completeStorageMigration, executeStorageMigration } from '../../services/storageMigration.js'

let directory: string
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'collaboration-host-fixture-')) })
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

async function saveReview(callerSessionId: string) {
  const runtime = { providerId: 'fixture-provider', modelId: 'fixture-model' }
  const seed = new SessionCollaborationService({
    statePath: join(getEchoFlowInternalDir(directory), 'session-collaboration', 'state.json'),
    sessions: { exists: async () => true, list: async () => [], read: async () => [], create: async () => { throw new Error('Review must not create sessions') } },
    models: { list: async () => [], parentRuntime: async () => runtime, resolve: async () => runtime, validate: async value => value },
    runtime: { start: async () => { throw new Error('Recovery must not start work') }, enqueue: async () => {}, stop: async () => {} },
  })
  const proposal = await seed.propose(callerSessionId, { requestId: 'saved-review', sessions: [{ prompt: 'Wait for user approval' }] })
  await seed.onSessionState(callerSessionId, 'completed', 'Please confirm the allocation', 'saved-result')
  return proposal
}

test('collaboration startup stays read-only throughout migration validation', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const stateDirectory = join(getEchoFlowInternalDir(directory), 'session-collaboration')
  await mkdir(stateDirectory, { recursive: true })
  const statePath = join(stateDirectory, 'state.json')
  const before = JSON.stringify({ version: 1, revision: 1, members: {
    root: { sessionId: 'root', rootSessionId: 'root', parentSessionId: null, state: 'running', stopped: false },
  }, messages: [] })
  await writeFile(statePath, before)
  const create = spyOn(sessionService, 'createSession').mockRejectedValue(new Error('Validation cannot create sessions'))
  const recovery = spyOn(SessionCollaborationService.prototype, 'recover')
  migrationMaintenance.beginValidation()
  const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  try {
    const service = await getSessionCollaborationService()
    expect(await readFile(statePath, 'utf8')).toBe(before)
    expect(recovery).not.toHaveBeenCalled()
    expect((await service.status()).members[0]).toMatchObject({ state: 'running', stopped: false })
    expect(create).not.toHaveBeenCalled()
    migrationMaintenance.activateValidation()
    await getSessionCollaborationService()
    expect(recovery).toHaveBeenCalledTimes(1)
    expect((await service.status()).members[0]).toMatchObject({ state: 'stopped', stopped: true })
  } finally {
    dispose()
    migrationMaintenance.resetForTests()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test.each(['single', 'batch'] as const)('successful %s deletion cancels the deleted caller’s unreachable review', async mode => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const { sessionId } = await sessionService.createSession(directory)
  await saveReview(sessionId)
  const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  try {
    const service = await getSessionCollaborationService()
    const { getPowerActivitySnapshot } = await import('./powerActivityRuntime.js')
    const { handleSessionsApi } = await import('../api/sessions.js')
    expect((await getPowerActivitySnapshot()).busy).toBe(true)
    const target = mode === 'single' ? sessionId : 'batch-delete'
    const url = new URL(`http://127.0.0.1/api/sessions/${target}`)
    const response = await handleSessionsApi(new Request(url, mode === 'single' ? { method: 'DELETE' } : {
      method: 'POST', body: JSON.stringify({ sessionIds: [sessionId] }),
    }), url, ['api', 'sessions', target])
    expect(response.status).toBe(200)
    for (let attempt = 0; attempt < 200 && (await getPowerActivitySnapshot()).busy; attempt++) await Bun.sleep(5)
    expect((await getPowerActivitySnapshot()).busy).toBe(false)
    expect((await service.listBatches(sessionId))[0]?.state).toBe('cancelled')
    expect(await sessionService.findSessionFile(sessionId)).toBeNull()
  } finally {
    dispose()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('archiving and restoring a caller preserves its pending allocation review and power ownership', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const { sessionId } = await sessionService.createSession(directory)
  const caller = (await sessionService.findSessionFile(sessionId))!
  const transcript = await readFile(caller.filePath, 'utf8')
  const catalog = await import('./sessionModelCatalog.js')
  const handler = await import('../ws/handler.js')
  const { handleSessionsApi } = await import('../api/sessions.js')
  const { handleSessionCollaborationApi, handleSessionCollaborationUiApi } = await import('../api/sessionCollaboration.js')
  const runtime = { providerId: 'fixture-provider', modelId: 'fixture-model' }
  spyOn(catalog, 'resolveSessionRuntime').mockResolvedValue(runtime)
  spyOn(catalog, 'listSessionModels').mockResolvedValue([])
  const create = spyOn(sessionService, 'createSession').mockRejectedValue(new Error('Review must not create sessions'))
  const start = spyOn(handler, 'submitSessionTurn').mockRejectedValue(new Error('Review must not start work'))
  let dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  try {
    let service = await getSessionCollaborationService()
    async function sessions(resource = '', method = 'GET', body?: unknown) {
      const url = new URL(`http://127.0.0.1/api/sessions${resource}`)
      const response = await handleSessionsApi(new Request(url, {
        method,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      }), url, url.pathname.split('/').filter(Boolean))
      expect(response.status).toBe(200)
      return response.json()
    }
    async function delegation() {
      const url = new URL(`http://127.0.0.1/api/session-collaboration/${sessionId}/delegation`)
      const response = await handleSessionCollaborationUiApi(new Request(url), url, service)
      expect(response.status).toBe(200)
      return response.json()
    }
    const response = await handleSessionCollaborationApi(new Request('http://127.0.0.1/api/sessions/collaboration/create-batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: 'archive-review', sessions: [{ prompt: 'Wait for user approval', runtime }] }),
    }), 'create-batch', sessionId, service)
    expect(response.status).toBe(200)
    const proposal = await response.json()
    expect(proposal).toMatchObject({ state: 'review', requiresReview: true })
    await service.onSessionState(sessionId, 'completed', 'Please confirm the allocation', 'archive-review-result')
    const before = (await delegation()).batches
    expect(before).toHaveLength(1)
    expect(before[0]).toMatchObject({ id: proposal.id, state: 'review', revision: proposal.revision })
    expect((await sessions()).sessions.map((session: { id: string }) => session.id)).toContain(sessionId)
    expect((await sessions('/power-activity')).busy).toBe(true)

    expect(await sessions(`/${sessionId}/archive`, 'PATCH', { archived: true })).toEqual({ success: true, archived: true })
    expect((await sessions()).sessions.map((session: { id: string }) => session.id)).not.toContain(sessionId)
    expect((await sessions('?archived=true')).sessions).toContainEqual(expect.objectContaining({ id: sessionId, archived: true }))
    expect(await sessionService.hasSessionStrict(sessionId)).toBe(true)
    expect((await delegation()).batches).toEqual(before)
    expect((await sessions('/power-activity')).busy).toBe(true)

    // Restart readiness must use the transcript, even though the caller is
    // absent from the default list used by the sidebar.
    dispose()
    dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    service = await getSessionCollaborationService()
    expect((await delegation()).batches).toEqual(before)
    expect((await sessions('/power-activity')).busy).toBe(true)

    expect(await sessions(`/${sessionId}/archive`, 'PATCH', { archived: false })).toEqual({ success: true, archived: false })
    expect((await sessions()).sessions.map((session: { id: string }) => session.id)).toContain(sessionId)
    expect((await sessions('?archived=true')).sessions).toHaveLength(0)
    expect((await delegation()).batches).toEqual(before)
    expect((await sessions('/power-activity')).busy).toBe(true)
    expect(await readFile(caller.filePath, 'utf8')).toBe(transcript)
    expect(create).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  } finally {
    dispose()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('startup excludes a restored review with a missing caller without writing until normal recovery', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const { sessionId } = await sessionService.createSession(directory)
  await saveReview(sessionId)
  await sessionService.deleteSession(sessionId)
  const statePath = join(getEchoFlowInternalDir(directory), 'session-collaboration', 'state.json')
  const before = await readFile(statePath, 'utf8')
  const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  try {
    const { getPowerActivitySnapshot } = await import('./powerActivityRuntime.js')
    for (let attempt = 0; attempt < 200 && (await getPowerActivitySnapshot()).busy; attempt++) await Bun.sleep(5)
    expect((await getPowerActivitySnapshot()).busy).toBe(false)
    expect(await readFile(statePath, 'utf8')).toBe(before)
    const service = await getSessionCollaborationService()
    expect((await service.listBatches(sessionId))[0]?.state).toBe('cancelled')
  } finally {
    dispose()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

for (const target of ['projects', 'project'] as const) test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(`unreadable ${target} authority preserves the caller and pending review`, async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const { sessionId } = await sessionService.createSession(directory)
  const caller = await sessionService.findSessionFile(sessionId)
  expect(caller).not.toBeNull()
  await saveReview(sessionId)
  const statePath = join(getEchoFlowInternalDir(directory), 'session-collaboration', 'state.json')
  const before = await readFile(statePath, 'utf8')
  const inaccessible = target === 'projects' ? join(directory, 'projects') : dirname(caller!.filePath)
  const originalMode = (await stat(inaccessible)).mode & 0o7777
  const error = spyOn(console, 'error').mockImplementation(() => {})
  let dispose = () => {}
  try {
    await chmod(inaccessible, 0)
    await expect(readdir(inaccessible)).rejects.toMatchObject({ code: 'EACCES' })
    dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    await expect(getSessionCollaborationService()).rejects.toMatchObject({ code: 'EACCES' })
    const { getPowerActivitySnapshot } = await import('./powerActivityRuntime.js')
    expect((await getPowerActivitySnapshot()).busy).toBe(true)
    expect(await readFile(statePath, 'utf8')).toBe(before)
    expect(error).toHaveBeenCalled()

    await chmod(inaccessible, originalMode)
    expect(await readFile(caller!.filePath, 'utf8')).toContain('session-meta')
    dispose()
    dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    const recovered = await getSessionCollaborationService()
    expect((await recovered.listBatches(sessionId))[0]?.state).toBe('review')
    expect((await getPowerActivitySnapshot()).busy).toBe(true)
  } finally {
    await chmod(inaccessible, originalMode)
    dispose()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('host startup owns persisted review readiness before the first UI or session event', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const { sessionId } = await sessionService.createSession(directory)
  const proposal = await saveReview(sessionId)
  let release!: () => void
  let loaded = false
  const gate = new Promise<void>(resolve => { release = resolve })
  const originalLoad = SessionCollaborationService.prototype.loadForPowerActivity
  const loading = spyOn(SessionCollaborationService.prototype, 'loadForPowerActivity').mockImplementation(async function (this: SessionCollaborationService) {
    await gate
    await originalLoad.call(this)
    loaded = true
  })
  const recovery = spyOn(SessionCollaborationService.prototype, 'recover')
  const create = spyOn(sessionService, 'createSession').mockRejectedValue(new Error('Recovery must not create sessions'))
  const { getPowerActivitySnapshot } = await import('./powerActivityRuntime.js')
  const { powerActivityClock } = await import('./powerActivityClock.js')
  const before = powerActivityClock.read(false)
  let dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  try {
    expect(loading).toHaveBeenCalledTimes(1)
    expect(hasSessionCollaborationPowerActivity()).toBe(true)
    expect((await getPowerActivitySnapshot()).busy).toBe(true)
    expect(loading).toHaveBeenCalledTimes(1)
    expect(recovery).not.toHaveBeenCalled()
    release()
    for (let attempt = 0; attempt < 200 && !loaded; attempt++) await Bun.sleep(5)
    expect(loaded).toBe(true)
    expect((await getPowerActivitySnapshot()).busy).toBe(true)
    expect(recovery).not.toHaveBeenCalled()
    const service = await getSessionCollaborationService()
    expect((await service.listBatches(sessionId))[0]?.state).toBe('review')
    expect(create).not.toHaveBeenCalled()
    expect(powerActivityClock.read(false).completionSequence).toBe(before.completionSequence)

    await service.cancelBatch(sessionId, proposal.id, proposal.revision)
    expect((await getPowerActivitySnapshot()).busy).toBe(false)
    dispose()
    dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    await getSessionCollaborationService()
    expect((await getPowerActivitySnapshot()).busy).toBe(false)
    expect(powerActivityClock.read(false).completionSequence).toBe(before.completionSequence)
  } finally {
    release()
    dispose()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('an unreadable collaboration store keeps startup power readiness unavailable', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const stateDirectory = join(getEchoFlowInternalDir(directory), 'session-collaboration')
  await mkdir(stateDirectory, { recursive: true })
  await writeFile(join(stateDirectory, 'state.json'), '{broken')
  const error = spyOn(console, 'error').mockImplementation(() => {})
  const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  try {
    await expect(getSessionCollaborationService()).rejects.toThrow()
    expect(hasSessionCollaborationPowerActivity()).toBe(true)
    const { getPowerActivitySnapshot } = await import('./powerActivityRuntime.js')
    expect((await getPowerActivitySnapshot()).busy).toBe(true)
    expect(error).toHaveBeenCalled()
  } finally {
    dispose()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('user input reopens the inbox only after the shared admission commits to a ready CLI', async () => {
  let ready = false
  const delivered: CollaborationMessage[] = []
  const service = new SessionCollaborationService({
    statePath: join(directory, 'state.json'),
    sessions: { exists: async () => true, list: async () => [], read: async () => [], create: async () => ({ sessionId: 'unused' }) },
    runtime: {
      getState: () => 'running', start: async () => { throw new Error('Should inject into the user turn') }, stop: async () => {},
      enqueue: async (_, message) => { if (!ready) throw new Error('CLI session is not running'); delivered.push(message) },
    },
  })
  await service.onStopped('target')
  await service.send('sender', 'target', 'Previously queued message', 'pending')
  expect(await handleSessionCollaborationEvent(service, { type: 'user-input', sessionId: 'target' })).toBe(false)
  expect(delivered).toHaveLength(0)
  expect((await service.status()).messages[0]?.error).toBeUndefined()
  ready = true
  expect(await handleSessionCollaborationEvent(service, { type: 'input-committed', sessionId: 'target' })).toBe(false)
  expect(delivered.map(message => message.id)).toEqual(['pending'])
})

test.each(['success', 'error'])('browser registration %s cannot commit a manual admission', async subtype => {
  const handler = await import('../ws/handler.js')
  const state = spyOn(handler, 'getSessionTurnState').mockReturnValue('running')
  const delivered: string[] = []
  const service = new SessionCollaborationService({
    statePath: join(directory, 'state.json'),
    sessions: { exists: async () => true, list: async () => [], read: async () => [], create: async () => ({ sessionId: 'unused' }) },
    runtime: {
      getState: () => 'running', start: async () => { throw new Error('Unexpected start') }, stop: async () => {},
      enqueue: async (_, message) => { delivered.push(message.id) },
    },
  })
  const sessionId = 'target'
  try {
    await service.onStopped(sessionId)
    await service.send('sender', sessionId, 'Queued message', 'pending')
    const admission = await service.admitUserTurn(sessionId)
    await handleSessionCollaborationEvent(service, { type: 'user-input', sessionId })
    const changed = await handleSessionCollaborationEvent(service, {
      type: 'output', sessionId, message: {
        type: 'control_response', response: { subtype, request_id: 'mcp-set-servers', response: { errors: {} } },
      },
    })
    expect(delivered).toEqual([])
    expect(changed).toBe(false)
    if (subtype === 'success') {
      await handleSessionCollaborationEvent(service, { type: 'input-committed', sessionId })
      expect(delivered).toEqual(['pending'])
    } else {
      await admission.release()
      expect((await service.status()).members.find(item => item.sessionId === sessionId)?.state).toBe('stopped')
      expect(delivered).toEqual([])
    }
  } finally { state.mockRestore() }
})

test.each(['manual', 'automatic', 'cancel'])('only the matching %s tool decision can reopen a blocked worker', async source => {
  const handler = await import('../ws/handler.js')
  const state = spyOn(handler, 'getSessionTurnState').mockReturnValue('running')
  const delivered: string[] = []
  const service = new SessionCollaborationService({
    statePath: join(directory, 'state.json'),
    sessions: { exists: async () => true, list: async () => [], read: async () => [], create: async () => ({ sessionId: 'unused' }) },
    runtime: {
      getState: () => 'running', start: async () => { throw new Error('Unexpected start') }, stop: async () => {},
      enqueue: async (_, message) => { delivered.push(message.id) },
    },
  })
  const sessionId = 'target'
  const output = (message: Record<string, unknown>) => handleSessionCollaborationEvent(service, { type: 'output', sessionId, message })
  try {
    for (const request_id of ['one', 'two']) {
      await output({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name: 'Read' } })
    }
    await service.send('sender', sessionId, 'Review', 'pending')
    await output({ type: 'control_response', response: { request_id: 'mcp', subtype: 'success' } })
    await output({ type: 'control_cancel_request', request_id: 'other' })
    expect(delivered).toEqual([])
    await output({ type: 'control_response', request_id: 'one' })
    expect(delivered).toEqual([])
    const decision = source === 'cancel' ? { type: 'control_cancel_request', request_id: 'two' }
      : source === 'manual' ? { type: 'control_response', request_id: 'two' }
      : { type: 'control_response', response: { request_id: 'two', response: { behavior: 'allow' } } }
    expect(await output(decision)).toBe(true)
    expect(delivered).toEqual(['pending'])
    expect(await output(decision)).toBe(false)
  } finally { state.mockRestore() }
})

test('an older approval instance cannot release mail held for a reused request ID', async () => {
  const { service, delivered } = leadInbox(() => 'idle')
  const sessionId = 'target'
  const output = (message: object) => handleSessionCollaborationEvent(service, { type: 'output', sessionId, message })
  for (const instance of ['old', 'replacement']) {
    await output({
      type: 'control_request', request_id: 'same',
      request: { subtype: 'can_use_tool', tool_name: 'Read', request_instance_id: instance },
    })
  }
  await service.send('sender', sessionId, 'Review', 'mail')
  expect(await output({ type: 'control_cancel_request', request_id: 'same', request_instance_id: 'old' })).toBe(false)
  expect(delivered).toEqual([])
  expect(await output({ type: 'control_response', request_id: 'same', request_instance_id: 'replacement' })).toBe(true)
  expect(delivered).toEqual(['start:mail'])
})

function leadInbox(getState: (id: string) => 'idle' | 'running' | 'blocked') {
  const delivered: string[] = []
  const service = new SessionCollaborationService({
    statePath: join(directory, 'state.json'),
    sessions: { exists: async () => true, list: async () => [], read: async () => [], create: async () => ({ sessionId: 'unused' }) },
    runtime: {
      getState,
      start: async (_, message) => { delivered.push(`start:${message.id}`) },
      enqueue: async (_, message) => { delivered.push(`enqueue:${message.id}`) },
      stop: async () => {},
    },
  })
  return { service, delivered }
}

test.each([
  ['reader', 'writer', 'control_cancel_request'],
  ['writer', 'reader', 'control_cancel_request'],
  ['writer', 'reader', 'control_response'],
] as const)('colliding worker approvals release mail once after %s then %s (%s)', async (first, last, type) => {
  const handler = await import('../ws/handler.js')
  const { ConversationService, conversationService } = await import('./conversationService.js')
  const sdk = new ConversationService()
  const sessions = (sdk as unknown as { sessions: Map<string, unknown> }).sessions
  const sessionId = 'colliding-lead'
  const { service, delivered } = leadInbox(handler.getSessionTurnState)
  const forwarded: Record<string, unknown>[] = []
  sessions.set(sessionId, {
    pendingPermissionRequests: new Map(), outputCallbacks: [(message: Record<string, unknown>) => forwarded.push(message)],
  })
  const output = (message: Record<string, unknown>) => handleSessionCollaborationEvent(service, { type: 'output', sessionId, message })
  const send = (worker: string, message: object) => {
    sdk.handleSdkPayload(worker, JSON.stringify(message))
    expect(forwarded).toHaveLength(1)
    return forwarded.shift()!
  }
  const pending = spyOn(conversationService, 'getPendingPermissionRequests')
    .mockImplementation((id, instances) => sdk.getPendingPermissionRequests(id, instances))
  handler.__markActiveTurnForTests(sessionId)
  try {
    for (const name of ['reader', 'writer']) {
      sessions.set(name, {
        pendingPermissionRequests: new Map(), sdkMessages: [], outputCallbacks: [],
        teamWorker: { parentSessionId: sessionId, teamName: 'fixture', name },
      })
      await output(send(name, { type: 'control_request', request_id: 'shared', request: { subtype: 'can_use_tool', tool_name: 'Read' } }))
    }
    await service.send('sender', sessionId, 'Waiting for both owners', 'mail')
    const cancel = { type: 'control_cancel_request', request_id: 'shared' }
    const partial = send(first, type === 'control_cancel_request' ? cancel :
      { type, response: { request_id: 'shared', response: { behavior: 'deny' } } })
    expect(await output(partial)).toBe(false)
    expect(handler.getSessionTurnState(sessionId)).toBe('blocked')
    expect(delivered).toEqual([])
    const terminal = send(last, cancel)
    expect(await output(terminal)).toBe(true)
    expect(handler.getSessionTurnState(sessionId)).toBe('running')
    expect((await service.status([sessionId])).members[0]?.state).toBe('running')
    expect(await output(partial)).toBe(false)
    expect(await output(terminal)).toBe(false)
    expect(delivered).toEqual(['enqueue:mail'])
  } finally {
    pending.mockRestore()
    handler.__settleActiveTurnForTests(sessionId, { type: 'result', is_error: false })
    handler.clearLegacySessionChatState(sessionId)
  }
})

test.each(['idle', 'completed', 'running', 'stopped', 'worker exiting'] as const)('forwarded worker approvals retain mail until the last decision (lead %s)', async phase => {
  const handler = await import('../ws/handler.js')
  const { ConversationService, conversationService } = await import('./conversationService.js')
  const sdk = new ConversationService()
  const sessions = (sdk as unknown as { sessions: Map<string, unknown> }).sessions
  const sessionId = 'team-lead'
  const forwarded: Record<string, unknown>[] = []
  const { service, delivered } = leadInbox(handler.getSessionTurnState)
  const processState = () => ({ pendingPermissionRequests: new Map(), sdkMessages: [], outputCallbacks: [] })
  sessions.set(sessionId, { ...processState(), outputCallbacks: [(message: Record<string, unknown>) => forwarded.push(message)] })
  for (const name of ['reader', 'writer']) {
    sessions.set(name, { ...processState(), teamWorker: { parentSessionId: sessionId, teamName: 'fixture', name } })
  }
  const receive = async () => {
    expect(forwarded).toHaveLength(1)
    await handleSessionCollaborationEvent(service, { type: 'output', sessionId, message: forwarded.shift()! })
  }
  const send = (sender: string, frame: object) => {
    sdk.handleSdkPayload(sender, JSON.stringify(frame))
    return receive()
  }
  const pending = spyOn(conversationService, 'getPendingPermissionRequests').mockImplementation(id => sdk.getPendingPermissionRequests(id))
  try {
    if (phase === 'running') handler.__markActiveTurnForTests(sessionId)
    for (const [worker, id] of [['reader', 'one'], ['writer', 'two'], ['reader', 'three']] as const) {
      await send(worker, { type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Read' } })
    }
    expect(handler.getSessionTurnState(sessionId)).toBe('blocked')
    if (phase === 'completed') await send(sessionId, { type: 'result', is_error: false, result: 'Lead finished', uuid: 'lead-result' })
    await service.send('sender', sessionId, 'Waiting for a decision', 'mail')
    await send('reader', { type: 'control_cancel_request', request_id: 'one' })
    await send('writer', { type: 'control_response', response: { request_id: 'two', response: { behavior: 'deny' } } })
    expect(sdk.getPendingPermissionRequests(sessionId).map(request => request.requestId)).toEqual(['three'])
    expect(delivered).toEqual([])
    if (phase === 'stopped') await handleSessionCollaborationEvent(service, { type: 'stopped', sessionId })
    if (phase === 'worker exiting') {
      // An early cancellation cannot release live mail. The worker stop
      // retires the request and relays its final instance before exit.
      await handleSessionCollaborationEvent(service, {
        type: 'output', sessionId, message: { type: 'control_cancel_request', request_id: 'three' },
      })
      expect(handler.getSessionTurnState(sessionId)).toBe('blocked')
      expect(delivered).toEqual([])
      const exit = Promise.withResolvers<void>()
      Object.assign(sessions.get('reader')!, {
        proc: { pid: 123, exited: exit.promise, exitCode: null }, outputDrain: Promise.resolve(),
      })
      const stopProcess = spyOn(sdk as unknown as { stopProcessAndWait(): Promise<void> }, 'stopProcessAndWait').mockReturnValue(exit.promise)
      const stopping = sdk.stopSessionAndWait('reader', undefined, { requireExit: true })
      try {
        await receive()
        expect(sdk.getPendingPermissionRequests(sessionId)).toHaveLength(0)
        sdk.handleSdkPayload('reader', JSON.stringify({ type: 'control_cancel_request', request_id: 'three' }))
        expect(forwarded).toEqual([])
      } finally {
        exit.resolve()
        await stopping
        stopProcess.mockRestore()
      }
    } else {
      await send('reader', { type: 'control_response', response: { request_id: 'three', response: { behavior: 'allow' } } })
    }
    expect(handler.getSessionTurnState(sessionId)).toBe(phase === 'running' ? 'running' : 'idle')
    if (phase === 'stopped') {
      expect(delivered).toEqual([])
      expect((await service.status([sessionId])).members[0]).toMatchObject({ stopped: true, state: 'stopped' })
      await service.resume(sessionId)
    }
    const route = phase === 'running' ? 'enqueue' : 'start'
    expect(delivered).toEqual([`${route}:mail`])
    await service.send('sender', sessionId, 'Next message', 'next')
    expect(delivered).toEqual([`${route}:mail`, `${route}:next`])
  } finally {
    pending.mockRestore()
    if (phase === 'running') {
      handler.__settleActiveTurnForTests(sessionId, { type: 'result', is_error: false })
      handler.clearLegacySessionChatState(sessionId)
    }
  }
})

test.each(['commit', 'rollback', 'restore Stop'] as const)('lead approval during manual startup respects the reservation on %s', async outcome => {
  const handler = await import('../ws/handler.js')
  const sessionId = 'manual-lead'
  const { service, delivered } = leadInbox(handler.getSessionTurnState)
  const output = (message: object) => handleSessionCollaborationEvent(service, { type: 'output', sessionId, message })
  const request = { type: 'control_request', request_id: 'member', request: { subtype: 'can_use_tool', tool_name: 'Read', agent_id: 'reader@team' } }
  const resolve = () => output({ type: 'control_response', request_id: 'member' })
  try {
    if (outcome === 'restore Stop') await service.onStopped(sessionId)
    else await output(request)
    await service.send('sender', sessionId, 'Queued for manual input', 'mail')
    handler.__registerPendingUserTurnForTests(sessionId)
    const lease = await service.admitUserTurn(sessionId)
    await handleSessionCollaborationEvent(service, { type: 'user-input', sessionId })
    if (outcome === 'restore Stop') await output(request)
    else await resolve()
    expect(delivered).toEqual([])
    if (outcome === 'commit') {
      handler.__markActiveTurnForTests(sessionId)
      await handleSessionCollaborationEvent(service, { type: 'input-committed', sessionId })
      expect(delivered).toEqual(['enqueue:mail'])
    } else {
      handler.__settleActiveTurnForTests(sessionId, { type: 'result', is_error: true })
      await lease.release()
      if (outcome === 'restore Stop') {
        await resolve()
        expect((await service.status([sessionId])).members[0]).toMatchObject({ stopped: true, state: 'stopped' })
        expect(delivered).toEqual([])
        await service.resume(sessionId)
      }
      expect(delivered).toEqual(['start:mail'])
    }
  } finally {
    handler.__settleActiveTurnForTests(sessionId, { type: 'result', is_error: false })
    handler.clearLegacySessionChatState(sessionId)
  }
})

test('an old input-committed cannot release a replacement reservation before its user input', async () => {
  const { service, delivered } = leadInbox(() => 'running')
  const sessionId = 'replaced'
  await service.onStopped(sessionId)
  await service.send('sender', sessionId, 'Held for the new input', 'pending')
  const first = await service.admitUserTurn(sessionId)
  await handleSessionCollaborationEvent(service, { type: 'user-input', sessionId })
  await service.admitUserTurn(sessionId)
  await first.release()
  await handleSessionCollaborationEvent(service, { type: 'input-committed', sessionId })
  expect(delivered).toEqual([])
  await handleSessionCollaborationEvent(service, { type: 'user-input', sessionId })
  await handleSessionCollaborationEvent(service, { type: 'input-committed', sessionId })
  expect(delivered).toEqual(['enqueue:pending'])
})

test.each(['running', 'idle', 'finishing'] as const)('%s target survives host restart after the write but before consumption', async state => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const handler = await import('../ws/handler.js')
  const { conversationService } = await import('./conversationService.js')
  let dispose = () => {}
  try {
    spyOn(sessionService, 'getSessionSummary').mockResolvedValue({ id: 'target' } as never)
    let running = state !== 'idle'
    spyOn(handler, 'getSessionTurnState').mockImplementation(() => running ? 'running' : 'idle')
    spyOn(handler, 'getCollaborationRuntime').mockResolvedValue({ providerId: null, modelId: 'fixture' })
    let writes = 0
    async function write(beforeSend?: () => Promise<boolean>) {
      if (beforeSend && !await beforeSend()) throw new Error('Delivery cancelled')
      writes++
      return { status: 'queued' as const }
    }
    spyOn(handler, 'submitSessionTurn').mockImplementation((...args) => write(args[2].beforeSend))
    const control = spyOn(conversationService, 'requestControl').mockImplementation((...args) => {
      if (state === 'finishing') running = false
      return write(args[5])
    })
    dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    const service = await getSessionCollaborationService()
    await service.send('root', 'target', 'Run once', 'stable')
    expect(writes).toBe(1)
    expect(control).toHaveBeenCalledTimes(state === 'idle' ? 0 : 1)
    if (state === 'finishing') expect(control.mock.calls[0]?.[1]).toMatchObject({ start_if_idle: true })
    dispose()
    dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    const recovered = await getSessionCollaborationService()
    await recovered.resume('target')
    const retry = await recovered.send('root', 'target', 'Run once', 'stable')
    expect(writes).toBe(1)
    expect(retry).toMatchObject({ status: 'accepted', deliveryOutcome: 'unknown' })
  } finally {
    dispose()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('a failed receipt write cannot requeue an already consumed message', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const handler = await import('../ws/handler.js')
  const { conversationService } = await import('./conversationService.js')
  let dispose = () => {}
  try {
    spyOn(sessionService, 'getSessionSummary').mockResolvedValue({ id: 'target' } as never)
    spyOn(handler, 'getSessionTurnState').mockReturnValue('running')
    const control = spyOn(conversationService, 'requestControl').mockImplementation(async (...args) => {
      if (!await args[5]?.()) throw new Error('Delivery cancelled')
      return { status: 'consumed' }
    })
    dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    const service = await getSessionCollaborationService()
    spyOn(service, 'onMessageConsumed').mockRejectedValueOnce(new Error('Receipt write failed'))
    const send = () => service.send('root', 'target', 'Run once', 'receipt-failure')
    await expect(send()).rejects.toThrow('Receipt write failed')
    expect(await send()).toMatchObject({ status: 'accepted' })
    expect(control).toHaveBeenCalledTimes(1)
    await service.onMessageConsumed('receipt-failure', 'target')
    expect(await send()).toMatchObject({ status: 'consumed' })
    expect(control).toHaveBeenCalledTimes(1)
  } finally {
    dispose()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('terminal failure does not claim an accepted message was consumed', async () => {
  const service = new SessionCollaborationService({
    statePath: join(directory, 'state.json'),
    sessions: { exists: async () => true, list: async () => [], read: async () => [], create: async () => ({ sessionId: 'unused' }) },
    runtime: { start: async () => {}, enqueue: async () => {}, stop: async () => {} },
  })
  await service.send('sender', 'target', 'Not yet consumed', 'pending')
  await handleSessionCollaborationEvent(service, { type: 'output', sessionId: 'target', message: { type: 'result', is_error: true, errors: ['process failed before query'] } })
  expect((await service.status()).messages[0]?.status).toBe('accepted')
  await handleSessionCollaborationEvent(service, { type: 'output', sessionId: 'target', message: { type: 'system', subtype: 'session_message_receipt', message_id: 'pending', status: 'consumed' } })
  expect((await service.status()).messages[0]?.status).toBe('consumed')
})

test('streaming output does not broadcast collaboration refreshes until collaboration state changes', async () => {
  const service = new SessionCollaborationService({
    statePath: join(directory, 'state.json'),
    sessions: { exists: async () => true, list: async () => [], read: async () => [], create: async () => ({ sessionId: 'unused' }) },
    runtime: { start: async () => {}, enqueue: async () => {}, stop: async () => {} },
  })

  expect(await handleSessionCollaborationEvent(service, {
    type: 'output',
    sessionId: 'worker',
    message: { type: 'assistant', content: [{ type: 'text', text: 'stream fragment' }] },
  })).toBe(false)
  expect(await handleSessionCollaborationEvent(service, {
    type: 'output',
    sessionId: 'worker',
    message: { type: 'result', is_error: false, result: 'done', uuid: 'result-1' },
  })).toBe(true)
})

test('only an explicit successful root result persists completion, and a stop fences its late result', async () => {
  const service = new SessionCollaborationService({
    statePath: join(directory, 'state.json'),
    now: () => new Date('2026-10-24T01:00:00Z'),
    sessions: { exists: async () => true, list: async () => [], read: async () => [], create: async () => ({ sessionId: 'unused' }) },
    runtime: { start: async () => {}, enqueue: async () => {}, stop: async () => {} },
  })
  const output = (sessionId: string, message: Record<string, unknown>) => handleSessionCollaborationEvent(service, { type: 'output', sessionId, message })
  await service.onUserInput('main')
  expect(await output('main', { type: 'result', is_error: false, parent_tool_use_id: 'agent', uuid: 'child-result' })).toBe(false)
  expect(await output('main', { type: 'result', uuid: 'incomplete-result' })).toBe(false)
  expect((await service.listCompletionStates())[0]).toEqual({ id: 'main', state: 'running' })
  await output('main', { type: 'result', is_error: false, result: 'Done', uuid: 'root-result' })
  expect((await service.listCompletionStates())[0]).toEqual({ id: 'main', state: 'completed', completedAt: '2026-10-24T01:00:00.000Z' })
  expect(await handleSessionCollaborationEvent(service, { type: 'stopped', sessionId: 'stopped' })).toBe(false)
  await output('stopped', { type: 'result', is_error: false, result: 'Partial', uuid: 'late-result' })
  expect(await output('failed', { type: 'result', is_error: true, uuid: 'failed-result' })).toBe(true)
  expect((await service.listCompletionStates()).filter(row => row.completedAt)).toHaveLength(1)
  expect((await service.listCompletionStates()).find(row => row.id === 'failed')).toEqual({ id: 'failed', state: 'failed' })
  expect(await handleSessionCollaborationEvent(service, { type: 'deleted', sessionId: 'failed' })).toBe(false)
  expect((await service.listCompletionStates()).find(row => row.id === 'failed')).toEqual({ id: 'failed', state: 'stopped' })
})

test('mobile activity reads the emitted root result on its first poll without holding a live approval', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const { getMobileSessionActivity } = await import('./mobileSessionActivityRuntime.js')
  const { cronScheduler } = await import('./cronScheduler.js')
  const handler = await import('../ws/handler.js')
  const plans = await import('../../utils/swarm/teamPlanStore.js')
  const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  const entered = Promise.withResolvers<void>()
  const hold = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  let first: ReturnType<typeof getMobileSessionActivity> | undefined
  try {
    const service = await getSessionCollaborationService()
    await service.onUserInput('resumed', { dispatch: false })
    spyOn(cronScheduler, 'getRunsPage').mockResolvedValue({ runs: [], revisionToken: 'fixture' } as never)
    spyOn(plans, 'listTeamPlansAwaitingReview').mockResolvedValue([])
    const timing = { startedAt: 1000, lastProgressAt: 2000 }
    const resumed = { id: 'resumed', activityState: 'idle', ...timing } as const
    const live = spyOn(handler, 'listMobileSessionActivity').mockReturnValue([resumed])
    const save = service.onSessionState.bind(service)
    spyOn(service, 'onSessionState').mockImplementationOnce(async (...args) => {
      entered.resolve()
      try {
        await hold.promise
        await save(...args)
      } finally { done.resolve() }
    })
    emitSessionTurnEvent({ type: 'output', sessionId: 'resumed', message: {
      type: 'result', is_error: false, subtype: 'success', uuid: 'resumed-result',
    } })
    await entered.promise
    let read = false
    first = getMobileSessionActivity().then(rows => { read = true; return rows })
    await new Promise<void>(resolve => setImmediate(resolve))
    live.mockReturnValue([{
      ...timing, id: 'other', activityState: 'waiting', requestId: 'ask',
      toolName: 'AskUserQuestion', preview: '等待你回答问题',
    }])
    const waiting = await getMobileSessionActivity()
    expect(waiting.find(row => row.id === 'other')).toMatchObject({ activityState: 'waiting', requestId: 'ask' })
    expect(waiting.find(row => row.id === 'resumed')?.terminalOutcome).toBeUndefined()
    live.mockReturnValue([resumed])
    expect(read).toBe(false)
    hold.resolve()
    const completed = (await first).find(row => row.id === 'resumed')
    expect(completed?.terminalOutcome).toBe('completed')
    expect(completed?.completedAt).toBeGreaterThan(0)
    expect((await getMobileSessionActivity()).find(row => row.id === 'resumed')).toEqual(completed)
    live.mockReturnValue([{ ...resumed, activityState: 'running' }])
    expect((await getMobileSessionActivity()).find(row => row.id === 'resumed')?.terminalOutcome).toBeUndefined()
    emitSessionTurnEvent({ type: 'stopped', sessionId: 'resumed' })
    live.mockReturnValue([resumed])
    expect((await getMobileSessionActivity()).find(row => row.id === 'resumed')).toMatchObject({ terminalOutcome: 'stopped' })
  } finally {
    hold.resolve()
    if (first) await Promise.allSettled([first, done.promise])
    dispose()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('host rejects unavailable source workspace explicitly instead of silently choosing another directory', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  spyOn(sessionService, 'getSessionSummary').mockResolvedValue({ id: 'source' } as any)
  spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(null)
  const create = spyOn(sessionService, 'createSession')
  try {
    const service = await getSessionCollaborationService()
    const error = await service.create('source', { prompt: 'a', requestId: 'missing-workspace' }).catch(value => value)
    expect(error).toBeInstanceOf(ApiError)
    expect(error.code).toBe('SESSION_WORKSPACE_UNAVAILABLE')
    expect(error.message).toContain('working directory is unavailable')
    expect(create).not.toHaveBeenCalled()
  } finally {
    dispose()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('stale and duplicate host disposal preserves the replacement observer and admission ordering', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  let disposeA = () => {}
  let disposeB = () => {}
  let unblock!: () => void
  let entered!: () => void
  const gate = new Promise<void>(resolve => { unblock = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  let pending: ReturnType<typeof admitSessionUserTurn> | undefined
  try {
    disposeA = configureSessionCollaborationHost('127.0.0.1', 1234)
    const serviceA = await getSessionCollaborationService()
    disposeB = configureSessionCollaborationHost('127.0.0.1', 1234)
    const serviceB = await getSessionCollaborationService()
    expect(serviceB).toBe(serviceA)
    disposeA()
    disposeA()
    expect(await getSessionCollaborationService()).toBe(serviceB)

    const originalStopped = serviceB.onStopped.bind(serviceB)
    const stopped = spyOn(serviceB, 'onStopped').mockImplementation(async id => {
      entered()
      await gate
      await originalStopped(id)
    })
    const admission = spyOn(serviceB, 'admitUserTurn')
    emitSessionTurnEvent({ type: 'stopped', sessionId: 'worker' })
    pending = admitSessionUserTurn('worker', () => true)
    await started
    expect(admission).not.toHaveBeenCalled()
    unblock()
    const lease = await pending
    expect(stopped).toHaveBeenCalledTimes(1)
    expect(admission).toHaveBeenCalledTimes(1)
    expect((await serviceB.status()).members.find(member => member.sessionId === 'worker')).toMatchObject({ state: 'running', stopped: false })
    await lease.release()
    pending = undefined
    expect((await serviceB.status()).members.find(member => member.sessionId === 'worker')).toMatchObject({ state: 'stopped', stopped: true })

    disposeB()
    emitSessionTurnEvent({ type: 'stopped', sessionId: 'after-disposal' })
    expect(hasSessionCollaborationPowerActivity()).toBe(false)
    await (await admitSessionUserTurn('after-disposal', () => true)).release()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(stopped).toHaveBeenCalledTimes(1)
    expect(admission).toHaveBeenCalledTimes(1)
  } finally {
    unblock()
    await pending?.then(lease => lease.release())
    disposeB()
    disposeA()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('disposed queued host events cannot reach a replacement and stale cleanup cannot clear it', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  let disposeA = () => {}
  let disposeB = () => {}
  let disposeC = () => {}
  let pending: ReturnType<typeof admitSessionUserTurn> | undefined
  try {
    disposeA = configureSessionCollaborationHost('127.0.0.1', 1234)
    const serviceA = await getSessionCollaborationService()
    disposeB = configureSessionCollaborationHost('127.0.0.1', 1234)
    expect(await getSessionCollaborationService()).toBe(serviceA)
    const stopped = spyOn(SessionCollaborationService.prototype, 'onStopped')
    emitSessionTurnEvent({ type: 'stopped', sessionId: 'obsolete-queued-event' })
    disposeB()
    disposeC = configureSessionCollaborationHost('127.0.0.1', 1234)
    const serviceC = await getSessionCollaborationService()
    expect(serviceC).not.toBe(serviceA)
    disposeA()
    disposeB()
    expect(await getSessionCollaborationService()).toBe(serviceC)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(stopped).not.toHaveBeenCalled()
    expect(hasSessionCollaborationPowerActivity()).toBe(false)

    const admission = spyOn(serviceC, 'admitUserTurn')
    emitSessionTurnEvent({ type: 'stopped', sessionId: 'current-worker' })
    pending = admitSessionUserTurn('current-worker', () => true)
    const lease = await pending
    expect(stopped).toHaveBeenCalledTimes(1)
    expect(stopped).toHaveBeenCalledWith('current-worker')
    expect(admission).toHaveBeenCalledTimes(1)
    expect((await serviceC.status()).members.map(member => member.sessionId)).toEqual(['current-worker'])
    await lease.release()
    pending = undefined
    expect((await serviceC.status()).members[0]).toMatchObject({ state: 'stopped', stopped: true })
  } finally {
    await pending?.then(lease => lease.release())
    disposeC()
    disposeB()
    disposeA()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('manual admission waits for already emitted Stop events before reserving its slot', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  let unblock!: () => void
  const gate = new Promise<void>(resolve => { unblock = resolve })
  try {
    const service = await getSessionCollaborationService()
    const stopped = service.onStopped.bind(service)
    spyOn(service, 'onStopped').mockImplementation(async id => { await gate; await stopped(id) })
    emitSessionTurnEvent({ type: 'stopped', sessionId: 'worker' })
    let admitted = false
    const pending = admitSessionUserTurn('worker', () => true).then(lease => { admitted = true; return lease })
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(admitted).toBe(false)
    unblock()
    const lease = await pending
    expect((await service.status()).members.find(member => member.sessionId === 'worker')).toMatchObject({ state: 'running', stopped: false })
    await lease.release()
    expect((await service.status()).members.find(member => member.sessionId === 'worker')).toMatchObject({ state: 'stopped', stopped: true })
  } finally {
    unblock()
    dispose()
    mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})


test('ListSessions pages within the caller references even beyond the first hundred global matches', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  const project = join(directory, 'projects', 'fixture')
  const history = spyOn(sessionService, 'getSessionHistoryPage')
  try {
    await mkdir(project, { recursive: true })
    const visible = ['review-a', 'review-b']
    const ids = [...visible, ...Array.from({ length: 101 }, (_, index) => 'review-hidden-' + index)]
    for (const id of ids) {
      await writeFile(join(project, id + '.jsonl'), JSON.stringify({ type: 'custom-title', customTitle: id, sessionId: id }) + '\n')
    }
    history.mockResolvedValue({ messages: [{ type: 'user', sessionReferences: visible.map(sessionId => ({ sessionId })) }] } as never)
    const service = await getSessionCollaborationService()
    const list = async (offset: number) => {
      const request = new Request('http://127.0.0.1/api/session-collaboration/list', {
        method: 'POST', body: JSON.stringify({ limit: 1, offset, query: 'review', callerSessionId: 'review-hidden' }),
      })
      const response = await handleSessionCollaborationApi(request, 'list', 'root', service)
      expect(response.status).toBe(200)
      return await response.json() as { sessions: Array<{ id: string }>; total: number; hasMore: boolean }
    }
    const first = await list(0)
    const second = await list(1)
    expect(first).toMatchObject({ total: 2, hasMore: true })
    expect(second).toMatchObject({ total: 2, hasMore: false })
    expect([...first.sessions, ...second.sessions].map(row => row.id).sort()).toEqual(visible)
    expect(await list(2)).toMatchObject({ sessions: [], total: 2, hasMore: false })
    history.mockResolvedValue({ messages: [] } as never)
    expect(await list(0)).toMatchObject({ sessions: [], total: 0, hasMore: false })
  } finally {
    dispose()
    history.mockRestore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('scoped metadata batches only permitted ids, ranks across batches and stops on cancellation or timeout', async () => {
  const allowedIds = new Set(Array.from({ length: 102 }, (_, index) => 'ref-' + index))
  const batches: string[][] = []
  const controller = new AbortController()
  let cancel = false
  const service = new SessionService({
    getMode: () => 'on',
    getPublicStatus: () => ({ state: 'building' }),
    getSessionSuggestionMetadata(ids: string[]) {
      batches.push(ids)
      if (cancel) controller.abort(new Error('Lookup cancelled'))
      return [...ids, ids[0], 'unrelated'].map(id => ({
        id, title: id === 'ref-101' ? 'Review' : 'Review notes', workDir: '/fixture', projectPath: 'fixture', modifiedAt: '2026-01-01',
      }))
    },
  } as unknown as LocalIndexGateway)
  const page = await service.searchSessionMetadata('review', { allowedIds, limit: allowedIds.size })
  expect(batches.map(batch => batch.length)).toEqual([100, 2])
  expect(batches.flat()).toEqual([...allowedIds])
  expect(page.sessions[0]?.id).toBe('ref-101')
  expect(page.total).toBe(allowedIds.size)
  expect(new Set(page.sessions.map(row => row.id))).toEqual(allowedIds)
  expect(await service.searchSessionMetadata('', { allowedIds, deadlineMs: 0 })).toMatchObject({ truncated: true, sessions: [] })
  expect(batches).toHaveLength(2)
  cancel = true
  await expect(service.searchSessionMetadata('', { allowedIds: new Set(['ref-1']), signal: controller.signal }))
    .rejects.toThrow('Lookup cancelled')
})

test('ListSessions does not restore an obsolete collaboration title when newer metadata fails the query', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const stateDirectory = join(getEchoFlowInternalDir(directory), 'session-collaboration')
  const project = join(directory, 'projects', 'fixture')
  const history = spyOn(sessionService, 'getSessionHistoryPage').mockResolvedValue({ messages: [] } as never)
  try {
    await mkdir(stateDirectory, { recursive: true })
    await mkdir(project, { recursive: true })
    await writeFile(join(stateDirectory, 'state.json'), JSON.stringify({ version: 1, revision: 1, members: {
      root: { sessionId: 'root', rootSessionId: 'root', parentSessionId: null, state: 'idle', stopped: false, title: 'Old title' },
    }, messages: [] }))
    await writeFile(join(project, 'root.jsonl'), JSON.stringify({ type: 'custom-title', customTitle: 'New title', sessionId: 'root' }) + '\n')
    const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    try {
      const service = await getSessionCollaborationService()
      const scope = { callerSessionId: 'root' }
      expect(await service.list({ query: 'new' }, scope)).toMatchObject({ sessions: [{ title: 'New title' }], total: 1 })
      expect(await service.list({ query: 'old' }, scope)).toEqual({ sessions: [], total: 0, hasMore: false })
    } finally {
      dispose()
    }
  } finally {
    history.mockRestore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('a full metadata page skips transcript search and returns immediately from the bounded index', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  const sessions = Array.from({ length: 30 }, (_, i) => ({ id: `match-${i}`, title: '修复', workDir: '/fixture', projectPath: 'project', modifiedAt: 'now' }))
  const metadata = spyOn(sessionService, 'searchSessionMetadata').mockResolvedValue({ sessions, total: 20_000 })
  const list = spyOn(sessionService, 'listSessions').mockRejectedValue(new Error('Must not hydrate the sidebar'))
  const fullText = spyOn(SearchService.prototype, 'searchSessions').mockRejectedValue(new Error('Must not read transcripts'))
  const suggestions = spyOn(SearchService.prototype, 'searchSessionSuggestions').mockRejectedValue(new Error('Already have a full metadata page'))
  try {
    const service = await getSessionCollaborationService()
    const result = await service.candidates('修复')
    expect(result.sessions.map(item => item.sessionId)).toEqual(sessions.map(item => item.id))
    expect(metadata).toHaveBeenCalledWith('修复', expect.objectContaining({ limit: 30, offset: 0, signal: undefined }))
    expect(await service.list({ query: '修复' })).toMatchObject({ total: 20_000, totalIsLowerBound: true, truncated: true })
    expect(list).not.toHaveBeenCalled()
    expect(fullText).not.toHaveBeenCalled()
    expect(suggestions).not.toHaveBeenCalled()
  } finally {
    dispose(); mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('duplicate transcript rows cannot replace a useful collaboration title with Untitled', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  const row = (title: string, modifiedAt: string) => ({
    id: 'worker', title, workDir: '/fixture', projectPath: 'project', modifiedAt,
  })
  const indexed = spyOn(sessionService, 'getSessionSuggestionMetadata')
    .mockReturnValue([
      row('Untitled Session', 'newer'),
      row('Review the auth boundary', 'older'),
    ])
  try {
    const service = await getSessionCollaborationService()
    await service.onUserInput('worker')
    expect((await service.status(['worker'])).members[0]?.title)
      .toBe('Review the auth boundary')

    indexed.mockReturnValue([
      row('Newest useful title', 'newer'),
      row('Older useful title', 'older'),
    ])
    expect((await service.status(['worker'])).members[0]?.title)
      .toBe('Newest useful title')
  } finally {
    dispose(); mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('content suggestions fill metadata pages without duplicate metadata hits or canonical history reads', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
  const title = { id: 'title', title: 'Project match', workDir: '/fixture', projectPath: '修复-project', modifiedAt: 'now' }
  const body = { id: 'body', title: 'Older discussion', workDir: '/fixture', projectPath: 'project', modifiedAt: 'before' }
  spyOn(sessionService, 'searchSessionMetadata').mockImplementation(async (_query, options) => ({ sessions: options?.offset ? [] : [title], total: 1 }))
  spyOn(sessionService, 'getSessionSuggestionMetadata').mockReturnValue([title, body])
  const fullText = spyOn(SearchService.prototype, 'searchSessions').mockRejectedValue(new Error('Must not scan files'))
  spyOn(SearchService.prototype, 'searchSessionSuggestions').mockResolvedValue({
    sessions: [title, body, body].map(item => ({ sessionId: item.id, projectPath: item.projectPath, modifiedAt: item.modifiedAt, ownerTranscriptPath: `/fixture/${item.id}.jsonl` })),
    truncated: false, indexUnavailable: false,
  })
  try {
    const service = await getSessionCollaborationService()
    expect((await service.candidates('修复')).sessions.map(item => item.sessionId)).toEqual(['title', 'body'])
    expect((await service.list({ query: '修复', offset: 1, limit: 1 }) as any).sessions.map((item: any) => item.id)).toEqual(['body'])
    expect((await service.list({ query: '修复', offset: 2, limit: 1 }) as any).sessions).toEqual([])
    expect(fullText).not.toHaveBeenCalled()
  } finally {
    dispose(); mock.restore()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('an explicit replacement provider can resolve even when the parent runtime is unavailable', async () => {
  const catalog = await import('./sessionModelCatalog.js')
  const handler = await import('../ws/handler.js')
  const { resolveCollaborationRuntime } = await import('./sessionCollaborationHost.js')
  const parent = spyOn(handler, 'getCollaborationRuntime').mockRejectedValue(new Error('parent removed'))
  const selected = { providerId: 'replacement', modelId: 'same-name' }
  spyOn(catalog, 'resolveSessionRuntime').mockImplementation(async (input, inherited) => input.runtime ?? inherited)
  try {
    expect(await resolveCollaborationRuntime('parent', { runtime: selected })).toEqual(selected)
    expect(parent).not.toHaveBeenCalled()
    await expect(resolveCollaborationRuntime('parent', {})).rejects.toThrow('parent removed')
  } finally { mock.restore() }
})

for (const savedMode of ['plan', undefined]) {
  test(`explicit creation survives a deleted parent provider and inherits ${savedMode ?? 'default'} permissions`, async () => {
    const previous = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = directory
    const handler = await import('../ws/handler.js')
    const catalog = await import('./sessionModelCatalog.js')
    const { conversationService } = await import('./conversationService.js')
    const { SettingsService } = await import('./settingsService.js')
    const repository = await import('./repositoryLaunchService.js')
    const dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    const replacement = { providerId: 'replacement', modelId: 'shared-model' }
    let removed = false
    spyOn(catalog, 'resolveSessionRuntime').mockImplementation(async (input, parent) => {
      const selection = input.runtime ?? parent
      if (removed && selection.providerId === 'removed') throw new Error('parent provider removed')
      return selection
    })
    spyOn(catalog, 'validateSessionRuntime').mockImplementation(async selection => selection)
    spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(id => id === 'source'
      ? { providerId: 'removed', modelId: 'shared-model' } : replacement)
    spyOn(sessionService, 'getSessionSummary').mockResolvedValue({ id: 'source' } as never)
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(directory)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      runtimeProviderId: 'removed', runtimeModelId: 'shared-model', permissionMode: savedMode,
    } as never)
    spyOn(SettingsService.prototype, 'getPermissionMode').mockResolvedValue('default')
    spyOn(repository, 'getRepositoryContext').mockResolvedValue({ state: 'not_git_repo' } as never)
    const create = spyOn(sessionService, 'createSession').mockResolvedValue({ sessionId: 'child', workDir: directory } as never)
    const metadata = spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue(undefined)
    spyOn(handler, 'submitSessionTurn').mockResolvedValue({ status: 'queued' } as never)
    try {
      await handler.getCollaborationRuntime('source')
      removed = true
      const service = await getSessionCollaborationService()
      const result = await service.create('source', { prompt: 'Review task', requestId: 'replacement', runtime: replacement })
      expect(result.sessionId).toBe('child')
      expect(create).toHaveBeenCalledWith(directory, undefined, savedMode ?? 'default')
      expect(metadata).toHaveBeenCalledWith('child', expect.objectContaining({
        permissionMode: savedMode ?? 'default', runtimeProviderId: 'replacement', runtimeModelId: 'shared-model',
      }))
      spyOn(repository, 'getRepositoryContext').mockResolvedValue({ state: 'ok' } as never)
      await service.create('source', { prompt: 'New checkout', requestId: 'isolated', runtime: replacement })
      expect(create).toHaveBeenLastCalledWith(directory, { worktree: true }, savedMode ?? 'default')
    } finally {
      dispose(); handler.__resetWebSocketHandlerStateForTests(); mock.restore()
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previous
    }
  })
}

function legacyMember(sessionId: string) {
  return { [sessionId]: { sessionId, rootSessionId: sessionId, parentSessionId: null, state: 'idle', stopped: false } }
}

test('consumes collaboration state adopted by the shared storage transaction', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  await ensureEchoFlowConfigRoot(directory)
  const source = join(directory, 'cc-haha')
  const legacy = join(source, 'session-collaboration', 'state.json')
  await mkdir(dirname(legacy), { recursive: true })
  const original = JSON.stringify({ revision: 7, members: legacyMember('worker'), messages: [] })
  await writeFile(legacy, original)
  let dispose = () => {}
  try {
    const binding = resolveStorageBinding({ env: {}, roots: [directory] })
    const hooks = { platform: 'linux' as const, assertQuiescent: async (roots: readonly string[]) => {
      expect(roots.every(root => root === directory || root.startsWith(directory + sep))).toBe(true)
    } }
    const migration = await executeStorageMigration({
      binding, sources: [{ directory: source, markerRoot: directory, destination: 'echoflow-code' }], hooks,
    })
    expect(migration.state).toBe('validation-required')
    expect(await readFile(legacy, 'utf8')).toBe(original)
    const backup = join(binding.internalDir, 'migrations', migration.id!, 'sources', '0', 'session-collaboration', 'state.json')
    expect(await readFile(backup, 'utf8')).toBe(original)
    expect((await completeStorageMigration(binding, migration.id!, hooks)).state).toBe('ready')
    await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(backup, 'utf8')).toBe(original)
    dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    const service = await getSessionCollaborationService()
    expect((await service.status()).revision).toBe(7)
    const adopted = join(getEchoFlowInternalDir(directory), 'session-collaboration', 'state.json')
    expect(await readFile(adopted, 'utf8')).toContain('"worker"')
  } finally {
    dispose()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('keeps the renamed state when both directories hold collaboration data', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const legacy = join(directory, 'cc-haha', 'session-collaboration', 'state.json')
  const adopted = join(directory, 'echoflow-code', 'session-collaboration', 'state.json')
  await mkdir(dirname(legacy), { recursive: true })
  await mkdir(dirname(adopted), { recursive: true })
  await writeFile(legacy, JSON.stringify({ revision: 7, members: legacyMember('legacy'), messages: [] }))
  await writeFile(adopted, JSON.stringify({ revision: 11, members: legacyMember('current'), messages: [] }))
  let dispose = () => {}
  try {
    dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
    const service = await getSessionCollaborationService()
    expect((await service.status()).revision).toBe(11)
    // A conflict is preserved, not silently overwritten by the legacy copy.
    expect(await readFile(adopted, 'utf8')).toContain('"current"')
    expect(await readFile(legacy, 'utf8')).toContain('"legacy"')
  } finally {
    dispose()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})
