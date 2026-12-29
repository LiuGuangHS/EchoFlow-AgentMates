import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, appendFile, readFile, readdir, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSandboxedTestEnvironment } from '../../../../scripts/pr/test-environment.js'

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
  return { ...registry, sessionId, filePath, open, post, compact, emitSessionTurnEvent, original: [first.uuid, reply.uuid, kept.uuid, tail.uuid] }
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

test('delayed CLI side chats resume the chain at open, including an already compacted prefix with the same leaf', async () => {
  await withDelayedParent(async parent => {
    const { loadConversationForResume } = await import('../../../utils/conversationRecovery.js')
    const id = crypto.randomUUID()
    const early = await parent.open(id)
    const preserved = await parent.compact(true)
    const later = await parent.open()
    expect(later.resumeAt).toBe(early.resumeAt)
    expect(await parent.open(id)).toBe(early)
    const cancelled = new AbortController()
    cancelled.abort()
    expect((await parent.post(id, cancelled.signal)).status).toBe(499)
    expect(early.closed).toBe(false)
    await parent.compact(false)
    const source = await readFile(parent.filePath)
    for (const [entry, expected] of [[early, parent.original], [later, preserved]] as const) {
      await Promise.all([parent.verifySideChatRoots(entry), parent.verifySideChatRoots(entry)])
      const input = entry.resumePath
      // The mock CLI slices raw rows. The real CLI rebuilds the live chain before applying resumeAt.
      const resumed = await loadConversationForResume(entry.cliSessionId, input, { resumeSessionAt: entry.resumeAt })
      expect(resumed?.messages.map(message => message.uuid)).toEqual(expected)
      expect(input).not.toBe(parent.filePath)
      if (process.platform !== 'win32') {
        expect((await stat(dirname(input))).mode & 0o777).toBe(0o700)
        expect((await stat(input)).mode & 0o777).toBe(0o600)
      }
      entry.started = true
      parent.emitSessionTurnEvent({ sessionId: entry.sessionId, type: 'input-committed' })
      expect(existsSync(input)).toBe(true)
      parent.emitSessionTurnEvent({ sessionId: entry.sessionId, type: 'output', message: { type: 'system', subtype: 'init' } })
      await eventually(() => !existsSync(dirname(input)), 'release consumed resume input')
    }
    expect(await readFile(parent.filePath)).toEqual(source)
    await unlink(parent.filePath)
    await parent.verifySideChatRoots(early)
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
    for (const reason of ['failure', 'stop', 'child', 'parent']) {
      const entry = await parent.open()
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
