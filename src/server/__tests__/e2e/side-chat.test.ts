import { expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, appendFile, copyFile, link, readFile, readdir, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSandboxedTestEnvironment } from '../../../../scripts/pr/test-environment.js'
import type { SessionConnection } from '../../ws/handler.js'

async function eventually(check: () => boolean, label: string): Promise<void> {
  const until = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > until) throw new Error(label)
    await Bun.sleep(20)
  }
}
test('temporary side chat forks a fixed boundary, supports independent multi-turn WS/model and closes without parent mutation or transcript', async () => {
  const home = await mkdtemp(join(tmpdir(), 'side-chat-'))
  const original = { ...process.env }
  const env = createSandboxedTestEnvironment(home, {
    CLAUDE_CLI_PATH: fileURLToPath(new URL('../fixtures/mock-sdk-cli.ts', import.meta.url)),
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
  let server: ReturnType<typeof Bun.serve> | undefined
  const sockets: WebSocket[] = []
  let shutdown: (() => Promise<void>) | undefined
  try {
    const workDir = join(home, 'project')
    await mkdir(workDir)
    const runtime = await import('../../serverRuntime.js')
    const { sessionService } = await import('../../services/sessionService.js')
    const { conversationService } = await import('../../services/conversationService.js')
    shutdown = runtime.stopServerRuntimeForShutdown
    server = runtime.startServer(0, '127.0.0.1')
    const base = `http://127.0.0.1:${server.port}`
    async function api(path: string, body?: unknown, method?: string) {
      const response = await fetch(base + path, { method: method ?? (body === undefined ? 'GET' : 'POST'), headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
      const data = await response.json()
      if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(data)}`)
      return data as any
    }
    async function connect(id: string) {
      const events: any[] = []
      const socket = new WebSocket(`ws://127.0.0.1:${server!.port}/ws/${id}`)
      sockets.push(socket)
      socket.onmessage = event => events.push(JSON.parse(String(event.data)))
      await eventually(() => events.some(event => event.type === 'connected'), 'connect')
      return { socket, events }
    }
    const parent = await api('/api/sessions', { workDir })
    const launch = await sessionService.getSessionLaunchInfo(parent.sessionId)
    const ids = {
      rootUser: crypto.randomUUID(),
      rootAssistant: crypto.randomUUID(),
      mainUser: crypto.randomUUID(),
      mainAssistant: crypto.randomUUID(),
      staleBranch: crypto.randomUUID(),
    }
    const timestamp = Date.now()
    const record = (
      uuid: string,
      parentUuid: string | null,
      type: 'user' | 'assistant',
      text: string,
      offset: number,
      isSidechain = false,
      sessionId = parent.sessionId,
    ) => JSON.stringify({
      uuid,
      parentUuid,
      isSidechain,
      type,
      timestamp: new Date(timestamp + offset).toISOString(),
      sessionId,
      cwd: workDir,
      message: { id: uuid, role: type, content: text },
    }) + '\n'
    await appendFile(launch!.filePath, [
      record(ids.rootUser, null, 'user', 'shared ancestor context', 0),
      record(ids.rootAssistant, ids.rootUser, 'assistant', 'branch point', 1000),
      record(ids.mainUser, ids.rootAssistant, 'user', 'parent context snapshot', 3000),
      record(ids.mainAssistant, ids.mainUser, 'assistant', 'main branch head', 4000),
      // This older sidechain is physically last, but the CLI resumes the main chain.
      record(ids.staleBranch, ids.rootAssistant, 'user', 'stale side branch context', 2000, true),
    ].join(''))
    const endpoint = `/api/sessions/${parent.sessionId}/side-chats`
    const bound = await api('/api/sessions', { workDir })
    await sessionService.appendSessionMetadata(bound.sessionId, { workDir, cliRuntimeId: 'installed', permissionMode: 'bypassPermissions' })
    const boundInfo = (await sessionService.getSessionLaunchInfo(bound.sessionId))!
    await appendFile(boundInfo.filePath, record(crypto.randomUUID(), null, 'user', 'bound context', 0, false, bound.sessionId))
    const boundSide = await api(`/api/sessions/${bound.sessionId}/side-chats`, {})
    expect(boundSide.permissionMode).toBe('default')
    expect((await sessionService.getSessionLaunchInfo(bound.sessionId))?.permissionMode).toBe('bypassPermissions')
    expect((await sessionService.getSessionLaunchInfo(boundSide.sessionId))?.executionBinding).toMatchObject({
      installationId: 'installed', nativeSessionId: boundSide.sessionId.slice(5),
    })
    await api(`/api/sessions/${bound.sessionId}/side-chats/${boundSide.sessionId}`, undefined, 'DELETE')
    const external = await api('/api/sessions', { workDir })
    await sessionService.appendSessionMetadata(external.sessionId, {
      workDir,
      executionBinding: { schemaVersion: 1, engineId: 'antigravity', driverId: 'antigravity-acp', installationId: 'agy', cwd: workDir },
    })
    await expect(api(`/api/sessions/${external.sessionId}/side-chats`, {})).rejects.toThrow(/409: .*bound runtime/)
    const side = await api(endpoint, {})
    expect(side).toMatchObject({ parentSessionId: parent.sessionId, workDir: parent.workDir, ephemeral: true })
    expect(side.sessionId).toStartWith('side-')
    await appendFile(launch!.filePath, record(crypto.randomUUID(), ids.mainAssistant, 'user', 'later parent content excluded', 5000))
    const parentBefore = await readFile(launch!.filePath, 'utf8')
    const main = await connect(parent.sessionId)
    main.socket.send(JSON.stringify({ type: 'user_message', content: 'MOCK_RECONNECT_GATE parent remains active' }))
    await eventually(() => conversationService.hasSession(parent.sessionId), 'parent runtime')
    const child = await connect(side.sessionId)
    child.socket.send(JSON.stringify({ type: 'user_message', content: 'MOCK_SIDE_CONTEXT first' }))
    await eventually(() => child.events.some(event => JSON.stringify(event).includes('parent context snapshot')), 'inherited context')
    expect(JSON.stringify(child.events)).not.toContain('later parent content excluded')
    expect(JSON.stringify(child.events)).not.toContain('stale side branch context')
    expect(JSON.stringify(child.events)).toContain('reference context only')
    await eventually(() => child.events.some(event => event.type === 'message_complete'), 'first done')
    child.socket.send(JSON.stringify({ type: 'set_runtime_config', providerId: null, modelId: 'mock-next' }))
    await Bun.sleep(100)
    child.socket.send(JSON.stringify({ type: 'user_message', content: 'MOCK_SIDE_CONTEXT second' }))
    await eventually(() => child.events.filter(event => event.type === 'message_complete').length >= 2, 'follow-up')
    expect(JSON.stringify(child.events)).toContain('MOCK_SIDE_CONTEXT second')
    expect(child.events.filter(event => event.type === 'error')).toEqual([])
    // Tool permission is routed to the child socket and cannot consume a parent approval.
    child.socket.send(JSON.stringify({ type: 'user_message', content: 'MOCK_TOOL ' + JSON.stringify({ tool: 'Read', input: { file_path: 'fixture.txt' }, reply: 'isolated tool result' }) }))
    await eventually(() => child.events.some(event => event.type === 'permission_request'), 'side tool permission')
    const permission = child.events.find(event => event.type === 'permission_request')
    child.socket.send(JSON.stringify({ type: 'permission_response', requestId: permission.requestId, allowed: true }))
    await eventually(() => child.events.filter(event => event.type === 'message_complete').length >= 3, 'side tool completed')
    expect(main.events.some(event => event.type === 'permission_request')).toBe(false)
    // A runtime change that needs restart must fail before stopping the live child.
    const appliedRuntimeCount = child.events.filter(event => event.type === 'runtime_config_applied').length
    for (const providerId of ['different-provider', 'openai-official']) {
      const rejectionCount = child.events.filter(event => event.code === 'SIDE_CHAT_RUNTIME_RESTART_UNAVAILABLE').length
      child.socket.send(JSON.stringify({ type: 'set_runtime_config', providerId, modelId: 'other' }))
      await eventually(() => child.events.filter(event => event.code === 'SIDE_CHAT_RUNTIME_RESTART_UNAVAILABLE').length > rejectionCount, 'safe runtime rejection')
      expect(conversationService.hasSession(side.sessionId)).toBe(true)
      expect(child.events.filter(event => event.type === 'runtime_config_applied')).toHaveLength(appliedRuntimeCount)
      expect((await sessionService.getSessionLaunchInfo(side.sessionId))?.runtimeModelId).toBe('mock-next')
    }
    expect((await api(`/api/sessions/${side.sessionId}/messages`)).messages).toEqual([])
    expect(await api(`/api/sessions/${side.sessionId}/turn-checkpoints`)).toEqual({ checkpoints: [] })
    expect(await sessionService.getSessionMessagesWithEvidence(side.sessionId)).toEqual({ messages: [], transcriptEvidenceComplete: false })
    expect(await sessionService.getSessionFileHistorySnapshots(side.sessionId)).toEqual([])
    expect((await api('/api/sessions')).sessions.some((entry: any) => entry.id === side.sessionId)).toBe(false)
    const withoutMetadata = (raw: string) => raw.split('\n').filter(Boolean).filter(line => JSON.parse(line).type !== 'session-meta')
    expect(withoutMetadata(await readFile(launch!.filePath, 'utf8'))).toEqual(withoutMetadata(parentBefore))
    expect(JSON.stringify(main.events)).not.toContain('MOCK_SIDE_CONTEXT')
    expect(conversationService.hasSession(side.sessionId)).toBe(true)
    child.socket.close()
    const reconnected = await connect(side.sessionId)
    expect(await api(`${endpoint}/${side.sessionId}`)).toEqual({ sessionId: side.sessionId })
    reconnected.socket.send(JSON.stringify({ type: 'user_message', content: '/clear' }))
    await eventually(() => reconnected.events.some(event => event.code === 'SIDE_CHAT_CLEAR_UNAVAILABLE'), 'clear rejected')
    reconnected.socket.send(JSON.stringify({ type: 'user_message', content: 'MOCK_SIDE_CONTEXT after reconnect' }))
    await eventually(() => JSON.stringify(reconnected.events).includes('MOCK_SIDE_CONTEXT second'), 'ephemeral reconnect retains CLI context')
    await api(`${endpoint}/${side.sessionId}`, undefined, 'DELETE')
    await expect(api(`${endpoint}/${side.sessionId}`)).rejects.toThrow(/404/)
    expect(conversationService.hasSession(parent.sessionId)).toBe(true)
    expect(main.events.some(event => event.type === 'message_complete')).toBe(false)
    await conversationService.requestControl(parent.sessionId, { subtype: 'mock_release_reconnect_stream' }, 1000)
    await eventually(() => main.events.some(event => event.type === 'message_complete'), 'parent still completes')
    expect(conversationService.hasSession(side.sessionId)).toBe(false)
    const sideFiles = (await readdir(join(env.CLAUDE_CONFIG_DIR!, 'projects'), { recursive: true })).filter(file => String(file).includes(side.sessionId) || String(file).includes(side.sessionId.slice(5)))
    expect(sideFiles).toEqual([])
    await expect(conversationService.startSession('side-' + crypto.randomUUID(), workDir, 'ws://127.0.0.1:1/sdk/no')).rejects.toThrow('expired')
    const sibling = await api(endpoint, {})
    const unopened = await api(endpoint, {})
    const redirected = await connect(unopened.sessionId)
    await rename(workDir, workDir + '-original')
    await mkdir(workDir + '-other')
    await symlink(workDir + '-other', workDir, 'junction')
    redirected.socket.send(JSON.stringify({ type: 'user_message', content: 'do not dispatch' }))
    await eventually(() => redirected.events.some(event => event.type === 'error'), 'redirected root rejected')
    expect(conversationService.hasSession(unopened.sessionId)).toBe(false)
    await unlink(workDir)
    await rename(workDir + '-original', workDir)
    const siblingClient = await connect(sibling.sessionId)
    siblingClient.socket.send(JSON.stringify({ type: 'user_message', content: 'MOCK_SIDE_CONTEXT sibling' }))
    await eventually(() => siblingClient.events.some(event => event.type === 'message_complete'), 'sibling running')
    const delayed = await api(endpoint, {})
    await sessionService.appendSessionMetadata(parent.sessionId, { workDir, permissionMode: 'plan' })
    const stale = await connect(delayed.sessionId)
    stale.socket.send(JSON.stringify({ type: 'user_message', content: 'MOCK_SIDE_CONTEXT stale permissions' }))
    await eventually(() => stale.events.some(event => event.type === 'error'), 'parent permission change rejected')
    expect(conversationService.hasSession(delayed.sessionId)).toBe(false)
    expect(stale.events.some(event => event.type === 'message_complete')).toBe(false)
    await api(`/api/sessions/${parent.sessionId}`, undefined, 'DELETE')
    expect(conversationService.hasSession(sibling.sessionId)).toBe(false)
    await expect(conversationService.startSession(unopened.sessionId, workDir, 'ws://127.0.0.1:1/sdk/no')).rejects.toThrow('expired')

  } finally {
    sockets.forEach(socket => socket.close())
    await shutdown?.()
    server?.stop(true)
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, original)
    await rm(home, { recursive: true, force: true })
  }
}, 30_000)

async function delayedParent(workDir: string) {
  const { sessionService } = await import('../../services/sessionService.js')
  const { handleSideChatsRoute } = await import('../../api/sideChats.js')
  const registry = await import('../../services/sideChatRegistry.js')
  const { emitSessionTurnEvent } = await import('../../services/sessionTurnEvents.js')
  const { sessionId } = await sessionService.createSession(workDir)
  const { filePath } = (await sessionService.getSessionLaunchInfo(sessionId))!
  const url = `http://127.0.0.1/api/sessions/${sessionId}/side-chats`
  function post(sideChatId: string, signal?: AbortSignal) {
    return handleSideChatsRoute(new Request(url, { method: 'POST', body: JSON.stringify({ sideChatId }), signal }), sessionId)
  }
  async function open(sideChatId = crypto.randomUUID()) {
    const response = await post(sideChatId)
    expect(response.status).toBe(200)
    const child = await response.json() as { sessionId: string }
    return registry.getSideChat(child.sessionId)!
  }
  let tick = Date.now()
  function row(type: string, parentUuid: string | null) {
    return { type, parentUuid, uuid: crypto.randomUUID(), sessionId, cwd: workDir, isSidechain: false, timestamp: new Date(tick++).toISOString() }
  }
  function turn(role: 'user' | 'assistant', parentUuid: string | null, text: string) {
    const item = row(role, parentUuid)
    const message = role === 'user' ? { role, content: text } : {
      role, id: 'msg_' + item.uuid, content: [{ type: 'text', text }], stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    }
    return { ...item, message }
  }
  const append = (...rows: object[]) => appendFile(filePath, rows.map(item => JSON.stringify(item) + '\n').join(''))
  const first = turn('user', null, 'original question')
  const reply = turn('assistant', first.uuid, 'original answer')
  const kept = turn('user', reply.uuid, 'kept question')
  const tail = turn('assistant', kept.uuid, 'kept answer')
  await append(first, reply, kept, tail)
  async function compact(preserve: boolean) {
    const boundary = { ...row('system', null), subtype: 'compact_boundary' }
    const summary = { ...turn('user', boundary.uuid, 'later summary'), isCompactSummary: true }
    const preservedSegment = preserve ? { headUuid: kept.uuid, tailUuid: tail.uuid, anchorUuid: summary.uuid } : undefined
    await append({ ...boundary, compactMetadata: { trigger: 'auto', preservedSegment } }, summary)
    return [boundary.uuid, summary.uuid, kept.uuid, tail.uuid]
  }
  return { ...registry, sessionId, workDir, filePath, open, post, compact, emitSessionTurnEvent, original: [first.uuid, reply.uuid, kept.uuid, tail.uuid] }
}

async function withDelayedParent(run: (parent: Awaited<ReturnType<typeof delayedParent>>) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'delayed-side-chat-'))
  const original = { ...process.env }
  try {
    const env = createSandboxedTestEnvironment(home, {
      CLAUDE_CODE_SIMPLE: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
    })
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, env)
    const parent = await delayedParent(home)
    try {
      await run(parent)
    } finally {
      for (const id of parent.closeSideChatsForParent(parent.sessionId)) await parent.closeSideChat(parent.getSideChat(id)!)
    }
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, original)
    await rm(home, { recursive: true, force: true })
  }
}

test('a paired side chat checks expiry before registration and protects another client on reentry', async () => {
  await withDelayedParent(async parent => {
    const { sessionService } = await import('../../services/sessionService.js')
    const { handleSessionsApi } = await import('../../api/sessions.js')
    const sideChatId = crypto.randomUUID()
    const child = 'side-' + sideChatId
    const device = new AbortController()
    let current = true
    const request = (method: 'POST' | 'GET' | 'DELETE', client = device) => {
      const path = '/api/sessions/' + parent.sessionId + '/side-chats' + (method === 'POST' ? '' : '/' + child)
      const url = new URL(path, 'http://127.0.0.1')
      const req = new Request(url, { method, body: method === 'POST' ? JSON.stringify({ sideChatId }) : undefined })
      return handleSessionsApi(req, url, path.split('/').filter(Boolean), {
        deviceSignal: client.signal, isDeviceCurrent: () => current,
      })
    }
    const lookup = sessionService.getSessionLaunchInfo.bind(sessionService)
    let reads = 0
    const spy = spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(async id => {
      const info = await lookup(id)
      if (id === parent.sessionId && ++reads === 2) current = false
      return info
    })
    try {
      const response = await request('POST')
      expect(current).toBe(false)
      expect(response.status).toBe(401)
      expect(parent.getSideChat(child)).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
    current = true
    expect((await request('POST')).status).toBe(200)
    const entry = parent.getSideChat(child)!
    const other = new AbortController()
    expect((await request('GET', other)).status).toBe(200)
    await parent.verifySideChatRoots(entry)
    const input = entry.resumePath
    device.abort()
    for (const method of ['POST', 'GET', 'DELETE'] as const) expect((await request(method)).status).toBe(401)
    expect(await parent.open(sideChatId)).toBe(entry)
    expect(entry.closed).toBe(false)
    expect(await readFile(input)).toEqual(await readFile(parent.filePath))
    expect((await request('DELETE', other)).status).toBe(200)
    expect(entry.closed).toBe(true)
    expect(existsSync(dirname(input))).toBe(false)
  })
})

test('delayed CLI side chats resume the chain at open, including an already compacted prefix with the same leaf', async () => {
  await withDelayedParent(async parent => {
    const { loadConversationForResume } = await import('../../../utils/conversationRecovery.js')
    const id = crypto.randomUUID()
    const early = await parent.open(id)
    const original = await readFile(parent.filePath)
    const preserved = await parent.compact(true)
    const later = await parent.open()
    const compacted = await readFile(parent.filePath)
    expect(later.resumeAt).toBe(early.resumeAt)
    expect(await parent.open(id)).toBe(early)
    const cancelled = new AbortController()
    cancelled.abort()
    expect((await parent.post(id, cancelled.signal)).status).toBe(499)
    expect(early.closed).toBe(false)
    await parent.compact(false)
    const source = await readFile(parent.filePath)
    for (const [entry, expected, prefix] of [[early, parent.original, original], [later, preserved, compacted]] as const) {
      await Promise.all([parent.verifySideChatRoots(entry), parent.verifySideChatRoots(entry)])
      const input = entry.resumePath
      entry.started = true
      parent.emitSessionTurnEvent({ sessionId: entry.sessionId, type: 'input-committed' })
      // The mock CLI slices raw rows. The real CLI rebuilds the live chain before applying resumeAt.
      const resumed = await loadConversationForResume(entry.cliSessionId, input, { resumeSessionAt: entry.resumeAt })
      expect(resumed?.messages.map(message => message.uuid)).toEqual(expected)
      expect(input).not.toBe(parent.filePath)
      expect(await readFile(input)).toEqual(prefix)
      if (process.platform !== 'win32') {
        expect((await stat(dirname(input))).mode & 0o777).toBe(0o700)
        expect((await stat(input)).mode & 0o777).toBe(0o600)
      }
      expect(existsSync(input)).toBe(true)
      parent.emitSessionTurnEvent({ sessionId: entry.sessionId, type: 'output', message: { type: 'system', subtype: 'init' } })
      await eventually(() => !existsSync(dirname(input)), 'release consumed resume input')
    }
    expect(await readFile(parent.filePath)).toEqual(source)
    const unused = crypto.randomUUID()
    expect((await parent.post(unused, cancelled.signal)).status).toBe(499)
    expect(parent.getSideChat('side-' + unused)).toBeUndefined()
    await unlink(parent.filePath)
    await parent.verifySideChatRoots(early)
  })
}, 30_000)

test.each(['stop', 'new input', 'new owner', 'permissions', 'workspace', 'rewrite', 'copy replacement', 'marker replacement', 'append'] as const)(
  'first side chat spawn rechecks its admission after %s', async change => {
    await withDelayedParent(async parent => {
      const { ConversationService } = await import('../../services/conversationService.js')
      const { SettingsService } = await import('../../services/settingsService.js')
      const { sessionService } = await import('../../services/sessionService.js')
      const service = new ConversationService({ platform: 'linux' })
      const entry = await parent.open()
      const { sessionId } = entry
      await parent.verifySideChatRoots(entry)
      const input = entry.resumePath
      const prefix = await readFile(parent.filePath, 'utf8')
      const exit = Promise.withResolvers<number>()
      let args: string[] = []
      const spawn = spyOn(Bun, 'spawn').mockImplementation(((command: string[]) => {
        args = command
        queueMicrotask(() => service.attachSdkConnection(sessionId, { send: () => 1 }))
        return { pid: 0, exited: exit.promise, kill: () => exit.resolve(143) }
      }) as unknown as typeof Bun.spawn)
      let injected = false
      const settings = spyOn(SettingsService.prototype, 'getAgentTeamsEnabled').mockImplementationOnce(async () => {
        if (change === 'stop' || change === 'new input') {
          parent.emitSessionTurnEvent({ type: 'stopped', sessionId })
          if (change === 'new input') await parent.verifySideChatRoots(entry)
        }
        if (change === 'new owner') parent.registerSideChat({ ...entry })
        if (change === 'permissions') {
          await sessionService.appendSessionMetadata(parent.sessionId, { workDir: parent.workDir, permissionMode: 'plan' })
        }
        if (change === 'workspace') {
          const workDir = join(parent.workDir, 'another-project')
          await mkdir(workDir)
          await sessionService.appendSessionMetadata(parent.sessionId, { workDir })
        }
        if (change === 'rewrite') await writeFile(parent.filePath, prefix.replace('original question', 'modified question'))
        if (change === 'copy replacement' && input !== parent.filePath) {
          await rename(input, input + '.old')
          await writeFile(input, prefix)
        }
        if (change === 'marker replacement') {
          const marker = join(dirname(input), '.echoflow-side-chat')
          const saved = join(parent.workDir, 'old-marker')
          await rename(marker, saved)
          await copyFile(saved, marker)
        }
        if (change === 'append') await parent.compact(false)
        injected = true
        return false
      })
      const start = () => service.startSession(sessionId, parent.workDir, 'ws://127.0.0.1:1/sdk/' + sessionId + '?token=fixture')
      try {
        if (change !== 'append') {
          await expect(start()).rejects.toThrow()
          expect(injected).toBe(true)
          expect(spawn).not.toHaveBeenCalled()
          expect(entry.started).toBe(false)
          if (change === 'marker replacement') {
            expect(await readFile(input, 'utf8')).toBe(prefix)
            expect(await readFile(join(dirname(input), '.echoflow-side-chat'))).toEqual(await readFile(join(parent.workDir, 'old-marker')))
          }
          if (change === 'stop') expect(entry.resumePath).toBe('')
          if (change !== 'new input') return
          expect(entry.resumePath).not.toBe(input)
        }
        const selected = entry.resumePath
        await start()
        expect(injected).toBe(true)
        expect(spawn).toHaveBeenCalledTimes(1)
        expect(args[args.indexOf('--resume') + 1]).toBe(selected)
        expect(selected).not.toBe(parent.filePath)
        expect(await readFile(selected, 'utf8')).toBe(prefix)
      } finally {
        settings.mockRestore()
        spawn.mockRestore()
        exit.resolve(143)
        await service.stopAllSessionsAndWait(100)
        if (parent.getSideChat(sessionId) !== entry) await parent.closeSideChat(entry)
      }
    })
  }, 30_000,
)

async function sideChatSocket(parent: Awaited<ReturnType<typeof delayedParent>>, throwAfterWrite = false) {
  const { handleWebSocket, closeSessionConnection } = await import('../../ws/handler.js')
  const { conversationService } = await import('../../services/conversationService.js')
  const { diagnosticsService } = await import('../../services/diagnosticsService.js')
  const { migrationMaintenance } = await import('../../migrationMaintenance.js')
  const entry = await parent.open()
  const { sessionId } = entry
  const errors: string[] = []
  const users: string[] = []
  const inputs: string[] = []
  const exit = Promise.withResolvers<number>()
  const client: SessionConnection = {
    data: { sessionId, connectedAt: Date.now(), channel: 'client', sdkToken: null, serverHost: '127.0.0.1', serverPort: 1 },
    send(payload) {
      const frame = JSON.parse(String(payload))
      if (frame.type === 'error') errors.push(frame.code)
      return 1
    },
    close() {},
  }
  const sdk: SessionConnection = {
    ...client,
    data: { ...client.data, channel: 'sdk' },
    send(payload) {
      const frame = JSON.parse(String(payload))
      if (frame.type === 'user') {
        users.push(frame.message.content[0].text)
        if (throwAfterWrite) throw new Error('SDK write outcome unknown')
      }
      return 1
    },
  }
  handleWebSocket.open(client)
  const spawn = spyOn(Bun, 'spawn').mockImplementation(((args: string[]) => {
    inputs.push(args[args.indexOf('--resume') + 1]!)
    sdk.data.sdkToken = new URL(args[args.indexOf('--sdk-url') + 1]!).searchParams.get('token')
    queueMicrotask(() => handleWebSocket.open(sdk))
    return { pid: 0, exited: exit.promise, kill() {} }
  }) as unknown as typeof Bun.spawn)
  const timers = spyOn(globalThis, 'setTimeout')
  return {
    entry, inputs, users, errors,
    send: (content: string) => handleWebSocket.message(client, JSON.stringify({ type: 'user_message', content })),
    stop: () => handleWebSocket.message(client, JSON.stringify({ type: 'stop_generation' })),
    init: () => handleWebSocket.message(sdk, JSON.stringify({ type: 'system', subtype: 'init' })),
    drain: () => migrationMaintenance.drain(),
    detach: () => conversationService.stopSession(sessionId),
    exit: () => exit.resolve(143),
    expireFirstInput() {
      const expire = timers.mock.calls.find(([, delay]) => delay === 120_000)?.[0]
      if (typeof expire !== 'function') throw new Error('Missing side chat input timeout')
      expire()
    },
    async dispose() {
      try {
        await migrationMaintenance.drain()
        closeSessionConnection(sessionId)
        conversationService.stopSession(sessionId)
        exit.resolve(143)
        await exit.promise
        await diagnosticsService.drainForMigration()
      } finally {
        timers.mockRestore()
        spawn.mockRestore()
      }
    },
  }
}

test('WS Stop during side chat startup lets an immediate replacement claim its own resume input exactly once', async () => {
  await withDelayedParent(async parent => {
    const { SettingsService } = await import('../../services/settingsService.js')
    const ws = await sideChatSocket(parent)
    const blocked = Promise.withResolvers<boolean>()
    const settings = spyOn(SettingsService.prototype, 'getAgentTeamsEnabled').mockImplementationOnce(() => blocked.promise)
    try {
      ws.send('cancelled')
      await eventually(() => settings.mock.calls.length > 0, 'first CLI preparing its environment')
      const first = ws.entry.resumePath
      expect(existsSync(first)).toBe(true)
      ws.stop()
      ws.send('replacement')
      // The replacement has finished verification and joined the still-blocked startup.
      await eventually(() => !!ws.entry.resumePath && ws.entry.resumePath !== first, 'replacement input ready')
      const replacement = ws.entry.resumePath
      expect(existsSync(first)).toBe(false)
      expect(ws.inputs).toEqual([])
      blocked.resolve(false)
      await ws.drain()
      expect(ws.errors).toEqual([])
      expect(ws.inputs).toEqual([replacement])
      expect(ws.users).toEqual(['replacement'])
      ws.expireFirstInput()
      expect(await readFile(replacement)).toEqual(await readFile(parent.filePath))
      ws.init()
      await eventually(() => !existsSync(dirname(replacement)), 'release replacement after init')
    } finally {
      blocked.resolve(false)
      settings.mockRestore()
      await ws.dispose()
    }
  })
}, 30_000)

test.each(['committed', 'unknown'] as const)('WS Stop before init keeps the spawned side chat input after a %s SDK write', async outcome => {
  await withDelayedParent(async parent => {
    const ws = await sideChatSocket(parent, outcome === 'unknown')
    try {
      ws.send('send once')
      await ws.drain()
      expect(ws.errors).toEqual(outcome === 'unknown' ? ['USER_TURN_FAILED'] : [])
      const input = ws.inputs[0]!
      expect(input).toBe(ws.entry.resumePath)
      ws.stop()
      ws.expireFirstInput()
      expect(ws.entry.resumePath).toBe(input)
      expect(await readFile(input)).toEqual(await readFile(parent.filePath))
      if (outcome === 'committed') {
        const { loadConversationForResume } = await import('../../../utils/conversationRecovery.js')
        const resumed = await loadConversationForResume(ws.entry.cliSessionId, input, { resumeSessionAt: ws.entry.resumeAt })
        expect(resumed?.messages.map(message => message.uuid)).toEqual(parent.original)
        ws.init()
        await eventually(() => !existsSync(dirname(input)), 'release after SDK init')
      } else {
        const replacement = { ...ws.entry, started: false, resumePath: '' }
        await parent.closeSideChat(ws.entry)
        ws.detach()
        parent.registerSideChat(replacement)
        await parent.verifySideChatRoots(replacement)
        expect(replacement.resumePath).not.toBe(input)
        expect(existsSync(input)).toBe(true)
        ws.exit()
        await eventually(() => !existsSync(dirname(input)), 'release after confirmed exit')
        expect(await readFile(replacement.resumePath)).toEqual(await readFile(parent.filePath))
      }
      expect(ws.inputs).toHaveLength(1)
      expect(ws.users).toEqual(['send once'])
    } finally {
      await ws.dispose()
    }
  })
}, 30_000)

test('a side chat after SIGKILL recovers only abandoned private inputs', async () => {
  await withDelayedParent(async parent => {
    await appendFile(parent.filePath, JSON.stringify({ type: 'summary', leafUuid: parent.original[1], summary: '界'.repeat(100_000) }) + '\n')
    const source = await readFile(parent.filePath)
    const ready = join(parent.workDir, 'inputs-ready')
    const cases = [
      'complete', 'replaced', 'extra', 'future', 'foreign', 'wrongPid', 'edited', 'marker', 'directory',
      'hardlink', 'markerHardlink', 'directoryLink', 'inputLink', 'markerLink',
    ] as const
    // A second server process shares only the sandbox and the parent transcript.
    const writer = `
      import { open, writeFile, rename } from 'node:fs/promises'
      import { handleSideChatsRoute } from ${JSON.stringify(new URL('../../api/sideChats.ts', import.meta.url).href)}
      import { getSideChat, verifySideChatRoots } from ${JSON.stringify(new URL('../../services/sideChatRegistry.ts', import.meta.url).href)}
      const id = process.env.PARENT_SESSION
      const ready = process.env.READY_FILE
      const inputs = {}
      async function admit() {
        const request = new Request('http://127.0.0.1/api/sessions/' + id + '/side-chats', { method: 'POST', body: '{}' })
        const response = await handleSideChatsRoute(request, id)
        const child = getSideChat((await response.json()).sessionId)
        await verifySideChatRoots(child)
        return child.resumePath
      }
      for (const name of ${JSON.stringify(cases)}) inputs[name] = await admit()
      // Freeze the next writer after a real prefix write, before the completed stamp.
      const probe = await open(inputs.complete)
      const prototype = Object.getPrototypeOf(probe)
      await probe.close()
      const write = prototype.write
      prototype.write = async function (data, ...args) {
        const result = await write.call(this, data, ...args)
        if (Buffer.isBuffer(data) && data.includes('original question')) {
          setTimeout(() => process.exit(2), 20_000)
          await writeFile(ready + '.tmp', JSON.stringify(inputs))
          await rename(ready + '.tmp', ready)
          await new Promise(() => {})
        }
        return result
      }
      await admit()
    `
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '--eval', writer], {
      cwd: parent.workDir, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe',
      env: { ...process.env, PARENT_SESSION: parent.sessionId, READY_FILE: ready },
    })
    const stderr = new Response(child.stderr).text()
    let paths: Record<typeof cases[number], string>
    let partial: string
    try {
      await eventually(() => existsSync(ready) || child.exitCode !== null, 'private inputs ready')
      if (child.exitCode !== null) throw new Error(await stderr)
      paths = JSON.parse(await readFile(ready, 'utf8'))
      const complete = new Set(Object.values(paths))
      expect(complete.has(parent.filePath)).toBe(false)
      expect(complete.size).toBe(cases.length)
      const root = dirname(dirname(paths.complete))
      const pending = (await readdir(root)).filter(name => name.startsWith('side-chat-' + child.pid + '-'))
        .map(name => join(root, name, 'resume.jsonl')).filter(path => !complete.has(path))
      expect(pending).toHaveLength(1)
      partial = pending[0]!
      const prefix = await readFile(partial)
      expect(prefix.length).toBeGreaterThan(0)
      expect(prefix.length).toBeLessThan(source.length)
      expect(prefix.equals(source.subarray(0, prefix.length))).toBe(true)
      await parent.open()
      for (const input of complete) expect((await readFile(input)).equals(source)).toBe(true)
      expect(existsSync(partial)).toBe(true)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await child.exited
      await stderr
    }
    if (process.platform !== 'win32') expect(['SIGKILL', 9]).toContain(child.signalCode ?? '')
    const marker = (input: string) => join(dirname(input), '.echoflow-side-chat')
    const changeMarker = async (input: string, change: object) => {
      const path = marker(input)
      await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), ...change }))
    }
    await changeMarker(paths.future, { version: 2 })
    await changeMarker(paths.foreign, { host: 'other-' + crypto.randomUUID() })
    await changeMarker(paths.wrongPid, { pid: process.pid })
    const notes = join(dirname(paths.extra), 'notes')
    await writeFile(notes, 'keep')
    for (const path of [paths.replaced, marker(paths.marker)]) {
      const saved = join(parent.workDir, crypto.randomUUID())
      await rename(path, saved)
      await copyFile(saved, path)
    }
    const directory = dirname(paths.directory)
    const old = join(parent.workDir, 'old-directory')
    await rename(directory, old)
    await mkdir(directory)
    for (const name of await readdir(old)) await rename(join(old, name), join(directory, name))
    await writeFile(paths.edited, 'new contents')
    await link(paths.hardlink, join(parent.workDir, 'input-alias'))
    await link(marker(paths.markerHardlink), join(parent.workDir, 'marker-alias'))
    const moved = join(parent.workDir, 'moved')
    await rename(dirname(paths.directoryLink), moved)
    await symlink(moved, dirname(paths.directoryLink), 'junction')
    if (process.platform !== 'win32') {
      for (const path of [paths.inputLink, marker(paths.markerLink)]) {
        const target = join(parent.workDir, crypto.randomUUID())
        await rename(path, target)
        await symlink(target, path)
      }
    } else {
      await changeMarker(paths.inputLink, { purpose: 'other' })
      await changeMarker(paths.markerLink, { owner: 'other' })
    }
    const root = dirname(dirname(paths.complete))
    const unknown = join(root, 'side-chat-' + child.pid + '-ABC123')
    const legacy = join(root, 'side-chat-XYZ123')
    for (const path of [unknown, legacy]) {
      await mkdir(path)
      await writeFile(join(path, 'resume.jsonl'), 'unowned')
    }

    const ws = await sideChatSocket(parent)
    try {
      expect(existsSync(dirname(paths.complete))).toBe(false)
      expect(existsSync(dirname(partial))).toBe(false)
      for (const input of Object.values(paths)) {
        if (input === paths.complete) continue
        expect(existsSync(input)).toBe(true)
        expect(existsSync(marker(input))).toBe(true)
      }
      for (const path of [unknown, legacy]) expect(await readFile(join(path, 'resume.jsonl'), 'utf8')).toBe('unowned')
      expect(await readFile(paths.edited, 'utf8')).toBe('new contents')
      expect(await readFile(notes, 'utf8')).toBe('keep')
      expect(await readFile(paths.extra)).toEqual(source)
      expect(await readFile(parent.filePath)).toEqual(source)

      await parent.compact(false)
      const compacted = await readFile(parent.filePath)
      ws.send('first question after recovery')
      await ws.drain()
      expect(ws.errors).toEqual([])
      expect(ws.users).toEqual(['first question after recovery'])
      expect(ws.inputs).toHaveLength(1)
      const input = ws.inputs[0]!
      expect(await readFile(input)).toEqual(source)
      const { loadConversationForResume } = await import('../../../utils/conversationRecovery.js')
      const resumed = await loadConversationForResume(ws.entry.cliSessionId, input, { resumeSessionAt: ws.entry.resumeAt })
      expect(resumed?.messages.map(message => message.uuid)).toEqual(parent.original)
      ws.init()
      await eventually(() => !existsSync(dirname(input)), 'release recovered first turn after init')
      expect(await readFile(parent.filePath)).toEqual(compacted)
    } finally {
      await ws.dispose()
    }
  })
}, 30_000)

test('repeat admission reuses a side chat input across appends and releases it on a later rewrite', async () => {
  await withDelayedParent(async parent => {
    const entry = await parent.open()
    const source = await readFile(parent.filePath)
    await parent.verifySideChatRoots(entry)
    const input = entry.resumePath
    await parent.compact(false)
    await parent.verifySideChatRoots(entry)
    expect(entry.resumePath).toBe(input)
    expect(await readFile(input)).toEqual(source)
    const edited = (await readFile(parent.filePath, 'utf8')).replace('original question', 'modified question')
    await writeFile(parent.filePath, edited)
    await expect(parent.verifySideChatRoots(entry)).rejects.toMatchObject({ statusCode: 409 })
    expect(existsSync(dirname(input))).toBe(false)
    expect(await readFile(parent.filePath, 'utf8')).toBe(edited)
  })
}, 30_000)

test('delayed CLI side chats reject an in-place rewrite and a replacement with equal bytes', async () => {
  await withDelayedParent(async parent => {
    const rewritten = await parent.open()
    const source = await readFile(parent.filePath, 'utf8')
    await writeFile(parent.filePath, source.replace('original question', 'a different and longer question'))
    await expect(parent.verifySideChatRoots(rewritten)).rejects.toMatchObject({ statusCode: 409 })
    const replaced = await parent.open()
    await rename(parent.filePath, parent.filePath + '.old')
    await writeFile(parent.filePath, await readFile(parent.filePath + '.old'))
    await expect(parent.verifySideChatRoots(replaced)).rejects.toMatchObject({ statusCode: 409 })
  })
}, 30_000)

test('pending CLI side chat inputs are released on startup failure, stop and parent or child closure', async () => {
  await withDelayedParent(async parent => {
    const pending = await parent.open()
    const admission = parent.verifySideChatRoots(pending)
    parent.emitSessionTurnEvent({ type: 'stopped', sessionId: pending.sessionId })
    await expect(admission).rejects.toMatchObject({ statusCode: 409 })
    expect(pending.closed).toBe(false)
    for (const reason of ['failure', 'stop', 'child', 'parent']) {
      const entry = reason === 'failure' ? pending : await parent.open()
      await parent.verifySideChatRoots(entry)
      const input = entry.resumePath
      expect(input).not.toBe(parent.filePath)
      expect(existsSync(input)).toBe(true)
      const sessionId = entry.sessionId
      if (reason === 'failure') parent.emitSessionTurnEvent({ sessionId, type: 'output', message: { type: 'result', is_error: true } })
      if (reason === 'stop') parent.emitSessionTurnEvent({ sessionId, type: 'stopped' })
      if (reason === 'child') await parent.closeSideChat(entry)
      if (reason === 'parent') expect(parent.closeSideChatsForParent(parent.sessionId)).toContain(sessionId)
      await eventually(() => !existsSync(dirname(input)), 'release input on ' + reason)
      expect(existsSync(parent.filePath)).toBe(true)
    }
  })
}, 30_000)
