import { afterEach, expect, spyOn, test } from 'bun:test'
import { appendFileSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { createOfflineTestEnvironment, resolveTestNodeExecutable } from '../../../scripts/pr/test-environment.js'
import { createQualityGateSandbox } from '../../../scripts/quality-gate/sandbox.js'
import { PRODUCT_NAME } from '../../utils/productIdentity.generated.js'
import { createAntigravityDriver } from '../runtime/dshDriver.js'
import type { ClientMessage, ServerMessage } from '../ws/events.js'

const key = 'native-loopback-only'
const modelId = 'fixture-model'
const nativeAgentName = `${PRODUCT_NAME} built-in Agent`
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  const failures: unknown[] = []
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Native agent fixture cleanup failed')
}, 30_000)

function restore(env: Readonly<Record<string, string | undefined>>) {
  for (const name of Object.keys(process.env)) delete process.env[name]
  Object.assign(process.env, env)
}

function client(port: number | undefined, sessionId: string, desktop = true) {
  if (!port) throw new Error('Expected a TCP port for the native agent server')
  const token = desktop ? '?localToken=offline-desktop' : ''
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/${sessionId}${token}`)
  const closed = new Promise<void>(resolve => { socket.onclose = () => resolve() })
  const frames: ServerMessage[] = []
  socket.onmessage = event => frames.push(JSON.parse(String(event.data)))
  async function waitFor(type: ServerMessage['type'], state?: string) {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const frame = frames.find(frame => frame.type === type && (!state || 'state' in frame && frame.state === state))
      if (frame) return frame
      if (socket.readyState === WebSocket.CLOSED) break
      await Bun.sleep(10)
    }
    const received = frames.map(frame => [frame.type, 'state' in frame && frame.state, 'code' in frame && frame.code])
    throw new Error(`Missing ${type} ${state ?? ''}: ${JSON.stringify(received)}`)
  }
  function send(message: ClientMessage) {
    frames.length = 0
    socket.send(JSON.stringify(message))
  }
  return {
    frames, send, waitFor, closed, close: () => socket.close(),
    stop: () => socket.send(JSON.stringify({ type: 'stop_generation' })),
    async chat(content: string, nativeMessageUuid?: string) {
      send({ type: 'user_message', content, nativeMessageUuid })
      await waitFor('status', 'idle')
      expect(frames.filter(frame => frame.type === 'error')).toEqual([])
      expect(frames.filter(frame => frame.type === 'content_delta').map(frame => frame.text).join('')).toBe('native module reply')
      expect(frames.filter(frame => frame.type === 'message_complete')).toHaveLength(1)
      expect(frames.filter(frame => frame.type === 'runtime_turn' && frame.runtime.kind === 'turn.completed')).toHaveLength(1)
      expect(JSON.stringify(frames)).not.toContain(key)
      return frames.find(frame => frame.type === 'user_message_replay')?.messageUuid
    },
  }
}

async function checkIndependentRuntimes(
  native: ReturnType<typeof client>, cli: ReturnType<typeof client>, acp: ReturnType<typeof client>,
) {
  await Promise.all([cli.waitFor('connected'), acp.waitFor('connected')])
  acp.send({ type: 'open_antigravity', modelId: 'small' })
  await acp.waitFor('antigravity_session', 'active')
  cli.send({ type: 'user_message', content: 'CLI only' })
  acp.send({ type: 'user_message', content: 'hello' })
  native.send({ type: 'user_message', content: 'stop native only' })
  await native.waitFor('content_delta')
  native.stop()
  await Promise.all([native.waitFor('status', 'idle'), cli.waitFor('message_complete'), acp.waitFor('message_complete')])
  expect(native.frames.filter(frame => frame.type === 'runtime_turn' && frame.runtime.kind === 'turn.completed'))
    .toMatchObject([{ runtime: { reason: 'cancelled' } }])
  expect(native.frames.filter(frame => frame.type === 'status' && frame.state === 'idle')).toHaveLength(1)
  expect(cli.frames.filter(frame => frame.type === 'content_delta')).toMatchObject([{ text: 'Echo: CLI only' }])
  expect(acp.frames.filter(frame => frame.type === 'content_delta')).toMatchObject([{ text: 'hello from fixture' }])
  expect(JSON.stringify(native.frames)).not.toContain('CLI only')
  expect(JSON.stringify(native.frames)).not.toContain('hello from fixture')

  acp.send({ type: 'user_message', content: 'hold-references' })
  await acp.waitFor('content_delta')
  cli.send({ type: 'user_message', content: 'CLI alongside ACP stop' })
  const afterStop = native.chat('native after stop')
  await Promise.all([cli.waitFor('content_start'), native.waitFor('user_message_replay')])
  acp.stop()
  await Promise.all([afterStop, cli.waitFor('message_complete'), acp.waitFor('status', 'idle')])
  expect(acp.frames.filter(frame => frame.type === 'runtime_turn' && frame.runtime.kind === 'turn.completed'))
    .toMatchObject([{ runtime: { reason: 'cancelled' } }])
  expect(cli.frames.filter(frame => frame.type === 'content_delta')).toMatchObject([{ text: 'Echo: CLI alongside ACP stop' }])

  cli.send({ type: 'user_message', content: 'MOCK_RECONNECT_GATE stop CLI only' })
  await cli.waitFor('content_start')
  const duringCliStop = native.chat('native alongside CLI stop')
  await native.waitFor('user_message_replay')
  acp.send({ type: 'user_message', content: 'hello' })
  cli.stop()
  await Promise.all([duringCliStop, acp.waitFor('message_complete'), cli.waitFor('status', 'idle')])
  expect(cli.frames.filter(frame => frame.type === 'content_delta')).toEqual([])
  expect(acp.frames.filter(frame => frame.type === 'content_delta')).toMatchObject([{ text: 'hello from fixture' }])
}

test('desktop native selection, text turns, cold resume across bridge ports, clear and model revocation stay on one binding', async () => {
  const original = { ...process.env }
  const node = process.env.ECHOFLOW_TEST_NODE ?? resolveTestNodeExecutable()
  const acpFixture = join(import.meta.dir, '../runtime/__fixtures__/fixtureAcpAgent.ts')
  const source = { ...createOfflineTestEnvironment({}, original), NODE_ENV: 'test' } satisfies NodeJS.ProcessEnv
  const sandbox = createQualityGateSandbox({
    label: 'native-agent',
    source,
    sourceConfigDir: original.CLAUDE_CONFIG_DIR,
    envOverrides: {
      NODE_ENV: source.NODE_ENV, ECHOFLOW_LOCAL_ACCESS_TOKEN: 'offline-desktop',
      ECHOFLOW_SYSTEM_PROXY_URL: 'http://127.0.0.1:49123',
      NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
      ECHOFLOW_AGY_EXECUTABLE: acpFixture, ECHOFLOW_DISABLE_TERMINAL_SHELL_ENV: '1',
      CLAUDE_CLI_PATH: join(import.meta.dir, 'fixtures/mock-sdk-cli.ts'), MOCK_SDK_STREAM_DELAY_MS: '100',
      PATH: [dirname(node), original.PATH].join(delimiter),
    },
  })
  // Register each release before the next setup step can fail.
  cleanups.push(() => restore(original))
  cleanups.push(() => sandbox.cleanup())
  cleanups.push(() => { expect(sandbox.detectUserStateMutations()).toEqual([]) })
  if (process.platform !== 'win32') {
    // A version manager dispatches on argv[0]. Resolving this shim first loses the command name.
    writeFileSync(join(sandbox.home, 'shim'), [
      '#!/bin/sh',
      'test "${0##*/}" = node || exit 1',
      'exec "${0%/*}/real-node" "$@"',
    ].join('\n'), { mode: 0o755 })
    symlinkSync('shim', join(sandbox.home, 'node'))
    symlinkSync(node, join(sandbox.home, 'real-node'))
    sandbox.env.PATH = [sandbox.home, sandbox.env.PATH].join(delimiter)
  }
  restore(sandbox.env)
  const harness = join(import.meta.dir, '../../../harness')
  const { startMockLlmServer } = await import(Bun.resolveSync('@deepseek-ai/dsh-llm-mock-server', harness))
  const mock = await startMockLlmServer({
    apiKey: key, sequence: ['success', 'success', 'success', 'success', 'success', 'slow_success', 'success', 'success'],
    successText: 'native module reply', chunkSize: 3, chunkDelayMs: 80,
  })
  cleanups.push(() => mock.close())
  const { ProviderService } = await import('../services/providerService.js')
  const providerPort = ProviderService.getServerPort()
  cleanups.push(() => ProviderService.setServerPort(providerPort))
  const service = await import('../serverRuntime.js')
  cleanups.push(() => service.stopServerRuntimeForShutdown())
  const { sessionService } = await import('../services/sessionService.js')
  const { conversationService } = await import('../services/conversationService.js')
  let server: ReturnType<typeof service.startServer> | undefined = service.startServer(0, '127.0.0.1')
  cleanups.push(() => server?.stop(true))
  const clients: ReturnType<typeof client>[] = []
  try {
    const providers = new ProviderService()
    const { id: providerId } = await providers.addProvider({
      presetId: 'custom', name: 'Offline', apiKey: key, baseUrl: mock.baseURL, apiFormat: 'anthropic', authStrategy: 'api_key',
      models: { main: modelId, haiku: modelId, sonnet: modelId, opus: modelId },
    })
    const { sessionId } = await sessionService.createSession(sandbox.home)
    let first = client(server.port, sessionId)
    clients.push(first)
    await first.waitFor('native_agent_session', 'available')
    first.send({ type: 'open_native_agent', providerId, modelId: 'wrong-model' })
    await first.waitFor('native_agent_session', 'failed')
    first.send({ type: 'user_message', content: 'never reroute' })
    expect(await first.waitFor('error')).toMatchObject({
      code: 'USER_TURN_FAILED', retryable: true, message: `${nativeAgentName} could not open the selected session.`,
    })
    expect(conversationService.hasSession(sessionId)).toBe(false)
    expect((await sessionService.getSessionLaunchInfo(sessionId))?.executionBinding).toBeUndefined()
    let second = client(server.port, sessionId)
    clients.push(second)
    await second.waitFor('connected')
    // Hold the winning open until the competing window's command is queued.
    const opening = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const host = server.runtimeHost
    const open = host.openSession.bind(host)
    const pending = spyOn(host, 'openSession').mockImplementationOnce(async input => {
      opening.resolve()
      await proceed.promise
      return open(input)
    })
    try {
      first.send({ type: 'open_native_agent', providerId, modelId })
      await opening.promise
      second.send({ type: 'open_antigravity', modelId: 'small' })
      second.send({ type: 'ping' })
      await second.waitFor('pong')
    } finally {
      pending.mockRestore()
      proceed.resolve()
    }
    const active = await first.waitFor('native_agent_session', 'active')
    expect(active).toMatchObject({ providerId, modelId })
    expect(await second.waitFor('native_agent_session', 'resume')).toMatchObject({ providerId, modelId })
    second.send({ type: 'user_message', content: 'draft intended for ACP' })
    await second.waitFor('error')
    expect(server.runtimeHost.driverOf(sessionId)).toBe('dsh-native')
    const info = (await sessionService.getSessionLaunchInfo(sessionId))!
    expect(info.executionBinding).toMatchObject({ engineId: 'echoflow-agent', driverId: 'dsh-native', providerId, modelId })
    expect(info.executionBinding?.nativeSessionId).toBeTruthy()
    const other = client(server.port, sessionId, false)
    clients.push(other)
    await other.waitFor('connected')
    other.send({ type: 'open_native_agent' })
    expect(await other.waitFor('error')).toMatchObject({
      code: 'SESSION_ENGINE_UNAVAILABLE', message: `Select ${nativeAgentName} on the desktop host.`,
    })
    other.send({ type: 'user_message', content: '/clear' })
    await other.waitFor('error')
    expect(other.frames.some(frame => frame.type === 'native_agent_session')).toBe(false)
    other.close()
    second.send({ type: 'open_native_agent', providerId, modelId: 'different-model' })
    await second.waitFor('native_agent_session', 'failed')
    second.send({ type: 'user_message', content: 'losing window draft' })
    await second.waitFor('error')
    second.send({ type: 'open_native_agent' })
    await second.waitFor('native_agent_session', 'active')
    const beforeOversize = readFileSync(info.filePath)
    first.send({ type: 'user_message', content: '🌏'.repeat(1024 * 1024) })
    expect(await first.waitFor('error')).toMatchObject({
      code: 'BAD_REQUEST', message: `${nativeAgentName} messages must fit in 4 MiB`,
    })
    await first.waitFor('status', 'idle')
    expect(readFileSync(info.filePath).equals(beforeOversize)).toBe(true)
    for (const extra of [{ sessionReferences: [{ sessionId }] }, { ultracode: true }, { attachments: [{ type: 'file' as const, path: info.filePath }] }]) {
      first.send({ type: 'user_message', content: 'blocked', ...extra })
      expect(await first.waitFor('error')).toMatchObject({
        code: 'CONFLICT', message: `${nativeAgentName} currently accepts plain text only`,
      })
    }
    expect(mock.requests).toHaveLength(0)
    const sessionUrl = `http://127.0.0.1:${server.port}/api/sessions/${sessionId}`
    const api = (route: string, value?: object) => fetch(`${sessionUrl}/${route}`, {
      method: value ? 'POST' : 'GET', body: value && JSON.stringify(value),
      headers: { authorization: 'Bearer offline-desktop', 'content-type': 'application/json' },
    })
    expect(await (await api('slash-commands')).json()).toEqual({ commands: [] })
    expect(await (await api('inspection?statusOnly=1')).json()).toMatchObject({ active: true, status: { model: modelId } })
    expect((await api('branch', { targetMessageId: 'first' })).status).toBe(409)
    expect((await api('rewind', { userMessageIndex: 0, dryRun: true })).status).toBe(409)
    expect((await api('optimize-draft', { text: 'draft' })).status).toBe(409)
    expect((await api('side-question', { questionId: crypto.randomUUID(), question: 'side' })).status).toBe(409)
    const unsent = crypto.randomUUID()
    const append = sessionService.appendRuntimeMessage.bind(sessionService)
    const failure = spyOn(sessionService, 'appendRuntimeMessage').mockImplementation(async (...args) => {
      if ('text' in args[2]) throw new Error('fixture: failed before dispatch')
      return append(...args)
    })
    try {
      first.send({ type: 'user_message', content: 'first turn', nativeMessageUuid: unsent })
      await first.waitFor('native_delivery', 'not_sent')
    } finally {
      failure.mockRestore()
    }
    second.send({ type: 'get_native_delivery', messageUuid: unsent })
    expect(await second.waitFor('native_delivery')).toMatchObject({ messageUuid: unsent, state: 'not_sent' })
    expect(mock.requests).toHaveLength(0)

    // Lose the writer after the user row was synced, before the worker could be called.
    const brokenSession = (await sessionService.createSession(sandbox.home)).sessionId
    const sender = client(server.port, brokenSession)
    clients.push(sender)
    await sender.waitFor('native_agent_session', 'available')
    sender.send({ type: 'open_native_agent', providerId, modelId })
    await sender.waitFor('native_agent_session', 'active')
    const originalLaunch = (await sessionService.getSessionLaunchInfo(brokenSession))!
    const originalId = crypto.randomUUID()
    const stopId = crypto.randomUUID()
    const dispatching = Promise.withResolvers<void>()
    const releaseDispatch = Promise.withResolvers<void>()
    const record = spyOn(sessionService, 'appendRuntimeMessage').mockImplementation(async (...args) => {
      if ('dispatch' in args[2] && args[2].dispatch === stopId) {
        dispatching.resolve()
        await releaseDispatch.promise
      }
      const result = await append(...args)
      if ('text' in args[2] && args[2].uuid === originalId) throw new Error('fixture: lost writer after input sync')
      return result
    })
    const submit = spyOn(host, 'send')
    try {
      sender.send({ type: 'user_message', content: 'recover this draft', nativeMessageUuid: originalId })
      await sender.waitFor('status', 'idle')
      await sender.waitFor('native_agent_session', 'resume')
      sender.close()
      await sender.closed
      const before = readFileSync(originalLaunch.filePath, 'utf8')
      expect(JSON.parse(before.trimEnd().split('\n').at(-1)!)).toMatchObject({ type: 'user', uuid: originalId })
      const reopened = client(server.port, brokenSession)
      clients.push(reopened)
      const resumeFrame = await reopened.waitFor('native_agent_session', 'resume')
      reopened.send({ type: 'get_native_delivery', messageUuid: originalId })
      expect(await reopened.waitFor('native_delivery')).toMatchObject({ messageUuid: originalId, state: 'unknown' })
      reopened.send({ type: 'open_native_agent' })
      expect(await reopened.waitFor('native_agent_session')).toMatchObject({ state: 'active', providerId, modelId })
      expect(resumeFrame).toMatchObject({ pendingMessageUuid: originalId })
      reopened.send({ type: 'get_native_delivery', messageUuid: originalId })
      expect(await reopened.waitFor('native_delivery')).toMatchObject({ messageUuid: originalId, state: 'not_sent' })
      const restored = readFileSync(originalLaunch.filePath, 'utf8')
      expect(restored.startsWith(before)).toBe(true)
      expect(JSON.parse(restored.slice(before.length))).toMatchObject({ type: 'native-delivery', messageUuid: originalId, state: 'not_sent' })
      expect((await sessionService.getSessionLaunchInfo(brokenSession))?.executionBinding).toEqual(originalLaunch.executionBinding)
      expect((await sessionService.getSessionHistoryPage(brokenSession)).messages).toMatchObject([
        { id: originalId, type: 'user', content: 'recover this draft' },
      ])
      reopened.send({ type: 'user_message', content: 'recover this draft', nativeMessageUuid: originalId })
      expect(await reopened.waitFor('native_delivery')).toMatchObject({ messageUuid: originalId, state: 'not_sent' })
      expect(readFileSync(originalLaunch.filePath, 'utf8')).toBe(restored)
      // Stop can arrive while the durable dispatch record is waiting for the writer.
      reopened.send({ type: 'user_message', content: 'stop during dispatch', nativeMessageUuid: stopId })
      await dispatching.promise
      reopened.stop()
      reopened.send({ type: 'ping' })
      await reopened.waitFor('pong')
      releaseDispatch.resolve()
      await reopened.waitFor('status', 'idle')
      expect(await reopened.waitFor('native_delivery')).toMatchObject({ messageUuid: stopId, state: 'not_sent' })
      expect((await sessionService.getNativeDelivery(brokenSession, originalId))?.state).toBe('not_sent')
      expect(submit).not.toHaveBeenCalled()
      expect(mock.requests).toHaveLength(0)
      reopened.close()
      await host.closeSession(brokenSession, true)
    } finally {
      releaseDispatch.resolve()
      record.mockRestore()
      submit.mockRestore()
    }
    const firstId = crypto.randomUUID()
    const firstUuid = await first.chat('first turn', firstId)
    expect(firstUuid).toBe(firstId)
    expect(first.frames.filter(frame => frame.type === 'native_delivery')).toMatchObject([
      { messageUuid: firstId, state: 'accepted' },
      { messageUuid: firstId, state: 'consumed' },
      { messageUuid: firstId, state: 'completed' },
    ])
    const afterFirst = readFileSync(info.filePath, 'utf8')
    second.send({ type: 'user_message', content: 'first turn', nativeMessageUuid: firstId })
    await second.waitFor('native_delivery', 'completed')
    expect(readFileSync(info.filePath, 'utf8')).toBe(afterFirst)
    expect(mock.requests).toHaveLength(1)
    second.close()
    await second.closed
    // Hold the actual writer's return after fsync, before the caller can invoke host.send.
    const stoppedId = crypto.randomUUID()
    const written = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const settling = Promise.withResolvers<void>()
    const allowReceipt = Promise.withResolvers<void>()
    const held = spyOn(sessionService, 'appendRuntimeMessage').mockImplementation(async (...args) => {
      if ('delivery' in args[2] && args[2].delivery.state === 'not_sent') {
        settling.resolve()
        await allowReceipt.promise
      }
      const result = await append(...args)
      if ('text' in args[2] && args[2].uuid === stoppedId) {
        written.resolve()
        await release.promise
      }
      return result
    })
    const dispatch = spyOn(host, 'send')
    try {
      first.send({ type: 'user_message', content: 'stop before dispatch', nativeMessageUuid: stoppedId })
      await written.promise
      const persisted = readFileSync(info.filePath, 'utf8')
      expect(JSON.parse(persisted.trimEnd().split('\n').at(-1)!)).toMatchObject({ type: 'user', uuid: stoppedId })
      first.stop()
      first.send({ type: 'ping' })
      await first.waitFor('pong')
      expect(first.frames.some(frame => frame.type === 'status' && frame.state === 'idle')).toBe(false)
      first.close()
      await first.closed
      first = client(server.port, sessionId)
      clients.push(first)
      expect(await first.waitFor('permission_requests_snapshot')).toMatchObject({ turnActive: true })
      first.send({ type: 'sync_state' })
      expect(await first.waitFor('session_state')).toMatchObject({ turnState: 'running' })
      first.send({ type: 'get_native_delivery', messageUuid: stoppedId })
      expect(await first.waitFor('native_delivery')).toMatchObject({ messageUuid: stoppedId, state: 'unknown' })
      expect(readFileSync(info.filePath, 'utf8')).toBe(persisted)
      release.resolve()
      await settling.promise
      first.send({ type: 'sync_state' })
      expect(await first.waitFor('session_state')).toMatchObject({ turnState: 'running' })
      first.send({ type: 'get_native_delivery', messageUuid: stoppedId })
      expect(await first.waitFor('native_delivery')).toMatchObject({ messageUuid: stoppedId, state: 'unknown' })
      expect(readFileSync(info.filePath, 'utf8')).toBe(persisted)
      allowReceipt.resolve()
      await first.waitFor('status', 'idle')
      expect(first.frames.filter(frame => frame.type === 'native_delivery' || frame.type === 'status')).toMatchObject([
        { type: 'native_delivery', messageUuid: stoppedId, state: 'unknown' },
        { type: 'native_delivery', messageUuid: stoppedId, state: 'not_sent' },
        { type: 'status', state: 'idle' },
      ])
      expect(dispatch).not.toHaveBeenCalled()
      const settled = readFileSync(info.filePath, 'utf8')
      expect(settled.startsWith(persisted)).toBe(true)
      expect(JSON.parse(settled.slice(persisted.length))).toMatchObject({
        type: 'native-delivery', messageUuid: stoppedId, state: 'not_sent',
      })
      first.send({ type: 'get_native_delivery', messageUuid: stoppedId })
      expect(await first.waitFor('native_delivery')).toMatchObject({ messageUuid: stoppedId, state: 'not_sent' })
      first.send({ type: 'sync_state' })
      expect(await first.waitFor('session_state')).toMatchObject({ turnState: 'idle' })
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      allowReceipt.resolve()
      held.mockRestore()
      dispatch.mockRestore()
    }
    const disconnectedId = crypto.randomUUID()
    const getDelivery = sessionService.getNativeDelivery.bind(sessionService)
    const disconnect = spyOn(sessionService, 'getNativeDelivery').mockImplementationOnce(async (...args) => {
      await host.closeSession(sessionId, true)
      return getDelivery(...args)
    })
    try {
      first.send({ type: 'user_message', content: 'disconnect before dispatch', nativeMessageUuid: disconnectedId })
      expect(await first.waitFor('error')).toMatchObject({
        code: 'CONFLICT', message: `${nativeAgentName} disconnected`,
      })
      expect(await first.waitFor('native_delivery', 'not_sent')).toMatchObject({ messageUuid: disconnectedId })
    } finally {
      disconnect.mockRestore()
    }
    first.send({ type: 'open_native_agent' })
    await first.waitFor('native_agent_session', 'active')
    first.send({ type: 'user_message', content: 'stop before dispatch', nativeMessageUuid: stoppedId })
    expect(await first.waitFor('native_delivery')).toMatchObject({ messageUuid: stoppedId, state: 'not_sent' })
    expect(mock.requests).toHaveLength(1)
    second = client(server.port, sessionId)
    clients.push(second)
    await second.waitFor('native_agent_session', 'active')
    const uuids = [firstUuid, await second.chat('second turn')]
    expect(mock.requests).toHaveLength(2)
    expect(JSON.stringify(mock.requests[1].body.messages)).not.toContain('stop before dispatch')
    first.close()
    second.close()
    await server.stop(true)
    expect(server.runtimeHost.hasSession(sessionId)).toBe(false)
    server = undefined
    // A crash after native flush can leave only the last text checkpoint in the product.
    const saved = readFileSync(info.filePath, 'utf8').trimEnd().split('\n').map(row => JSON.parse(row))
    const answer = saved.findLastIndex(row => row.type === 'assistant')
    saved[answer].message.content[0].text = 'native '
    const partial = saved.slice(0, answer + 1).map(row => JSON.stringify(row)).join('\n') + '\n'
    writeFileSync(info.filePath, partial)
    // Electron restarts its system proxy bridge on a new port. The model stays on loopback.
    process.env.ECHOFLOW_SYSTEM_PROXY_URL = 'http://127.0.0.1:49124'
    server = service.startServer(0, '127.0.0.1')
    const resumed = client(server.port, sessionId)
    clients.push(resumed)
    expect(await resumed.waitFor('native_agent_session', 'resume')).toMatchObject({ providerId, modelId })
    resumed.send({ type: 'get_native_delivery', messageUuid: stoppedId })
    expect(await resumed.waitFor('native_delivery')).toMatchObject({ messageUuid: stoppedId, state: 'not_sent' })
    resumed.send({ type: 'get_native_delivery', messageUuid: firstId })
    expect(await resumed.waitFor('native_delivery')).toMatchObject({ messageUuid: firstId, state: 'completed' })
    resumed.send({ type: 'get_native_delivery', messageUuid: uuids[1]! })
    expect(await resumed.waitFor('native_delivery')).toMatchObject({ state: 'consumed' })
    expect(readFileSync(info.filePath, 'utf8')).toBe(partial)
    resumed.send({ type: 'set_runtime_config', providerId, modelId })
    expect(await resumed.waitFor('error')).toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
    resumed.send({ type: 'user_message', content: 'do not launch the CLI', replyAnchor: 'thread-1' })
    expect(await resumed.waitFor('error')).toMatchObject({
      code: 'CONFLICT', retryable: true, replyAnchor: 'thread-1',
      message: `Resume ${nativeAgentName} on the desktop before sending a message`,
    })
    expect(conversationService.hasSession(sessionId)).toBe(false)
    resumed.send({ type: 'open_native_agent' })
    expect(await resumed.waitFor('native_agent_session')).toMatchObject({ state: 'active', providerId, modelId })
    expect(await resumed.waitFor('native_delivery')).toMatchObject({ messageUuid: uuids[1], state: 'completed', recovered: true })
    expect(readFileSync(info.filePath, 'utf8').startsWith(partial)).toBe(true)
    expect(mock.requests).toHaveLength(2)
    resumed.send({ type: 'user_message', content: 'first turn', nativeMessageUuid: firstId })
    await resumed.waitFor('native_delivery', 'completed')
    expect(mock.requests).toHaveLength(2)
    uuids.push(await resumed.chat('third turn'))
    expect(mock.requests).toHaveLength(3)
    for (const request of mock.requests) {
      expect(request.body.model).toBe(modelId)
      expect(request.body.tools ?? []).toEqual([])
    }
    const context = JSON.stringify(mock.requests[2].body.messages)
    for (const text of ['first turn', 'second turn', 'third turn', 'native module reply']) expect(context).toContain(text)
    expect((await sessionService.getSessionLaunchInfo(sessionId))?.executionBinding).toEqual(info.executionBinding)
    const transcript = readFileSync(info.filePath, 'utf8')
    expect(transcript).not.toContain(key)
    const rows = transcript.trim().split('\n').map(line => JSON.parse(line))
      .filter(row => ['user', 'assistant'].includes(row.type))
    expect(rows).toHaveLength(8)
    expect(rows.slice(4, 6).map(row => row.message.content[0].text)).toEqual(['native ', 'module reply'])
    expect(rows.filter(row => row.type === 'user').map(row => row.uuid)).toEqual([firstId, stoppedId, ...uuids.slice(1)])
    expect(rows.slice(1).map(row => row.parentUuid)).toEqual(rows.slice(0, -1).map(row => row.uuid))
    // A throw from the host cannot establish whether the worker took ownership.
    const thrownId = crypto.randomUUID()
    const throwingSend = spyOn(server.runtimeHost, 'send').mockImplementationOnce(() => {
      throw new Error('fixture: no acceptance acknowledgement')
    })
    try {
      resumed.send({ type: 'user_message', content: 'ambiguous send', nativeMessageUuid: thrownId })
      await resumed.waitFor('status', 'idle')
      await resumed.waitFor('native_agent_session', 'resume')
      expect(resumed.frames.filter(frame => frame.type === 'native_delivery')).toMatchObject([
        { messageUuid: thrownId, state: 'unknown' },
      ])
      resumed.send({ type: 'get_native_delivery', messageUuid: thrownId })
      expect(await resumed.waitFor('native_delivery')).toMatchObject({ messageUuid: thrownId, state: 'unknown' })
      const ambiguous = readFileSync(info.filePath, 'utf8')
      resumed.send({ type: 'open_native_agent' })
      expect(await resumed.waitFor('native_agent_session')).toMatchObject({ state: 'failed', reason: 'history' })
      expect(resumed.frames.some(frame => frame.type === 'native_delivery' && frame.state === 'not_sent')).toBe(false)
      expect(readFileSync(info.filePath, 'utf8')).toBe(ambiguous)
      expect(throwingSend).toHaveBeenCalledTimes(1)
      expect(mock.requests).toHaveLength(3)
    } finally {
      throwingSend.mockRestore()
    }
    await server.runtimeHost.closeSession(sessionId, true)
    writeFileSync(info.filePath, transcript)
    // A product-only dispatch has an uncertain outcome. Recovery must not wake or replace it.
    const uncertain = crypto.randomUUID()
    appendFileSync(info.filePath, JSON.stringify({
      type: 'user', uuid: uncertain, parentUuid: rows.at(-1).uuid, cwd: info.workDir, sessionId,
      message: { role: 'user', content: 'uncertain dispatch' },
    }) + '\n')
    const divergent = readFileSync(info.filePath, 'utf8')
    resumed.send({ type: 'open_native_agent' })
    expect(await resumed.waitFor('native_agent_session', 'failed')).toMatchObject({ reason: 'history' })
    resumed.send({ type: 'user_message', content: 'blocked while uncertain', nativeMessageUuid: uncertain })
    await resumed.waitFor('error')
    expect(mock.requests).toHaveLength(3)
    expect(readFileSync(info.filePath, 'utf8')).toBe(divergent)
    writeFileSync(info.filePath, transcript)
    resumed.send({ type: 'open_native_agent' })
    await resumed.waitFor('native_agent_session', 'active')
    expect(readFileSync(info.filePath, 'utf8')).toBe(transcript)
    // A desktop bridge rotation preserves the cold grant, but the live worker
    // must retire before it can consume a new input on the old route.
    const liveSend = spyOn(server.runtimeHost, 'send')
    const beforeWrite = crypto.randomUUID()
    const duringWrite = crypto.randomUUID()
    const rotate = spyOn(sessionService, 'appendRuntimeMessage').mockImplementation(async (...args) => {
      const result = await append(...args)
      if ('text' in args[2] && args[2].uuid === duringWrite) {
        process.env.ECHOFLOW_SYSTEM_PROXY_URL = 'http://127.0.0.1:49126'
      }
      return result
    })
    try {
      process.env.ECHOFLOW_SYSTEM_PROXY_URL = 'http://127.0.0.1:49125'
      for (const id of [beforeWrite, duringWrite]) {
        resumed.send({ type: 'user_message', content: 'never replay after rotation', nativeMessageUuid: id })
        await resumed.waitFor('status', 'idle')
        expect(liveSend).not.toHaveBeenCalled()
        await resumed.waitFor('native_agent_session', 'resume')
        expect(await resumed.waitFor('native_delivery')).toMatchObject({ messageUuid: id, state: 'not_sent' })
        const saved = readFileSync(info.filePath, 'utf8')
        if (id === beforeWrite) expect(saved).toBe(transcript)
        else {
          expect(saved.startsWith(transcript)).toBe(true)
          expect(saved.slice(transcript.length).trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
            { type: 'native-delivery', messageUuid: id, state: 'prepared' },
            { type: 'user', uuid: id },
            { type: 'native-delivery', messageUuid: id, state: 'not_sent' },
          ])
        }
        resumed.send({ type: 'open_native_agent' })
        await resumed.waitFor('native_agent_session', 'active')
        expect(readFileSync(info.filePath, 'utf8')).toBe(saved)
        expect(liveSend).not.toHaveBeenCalled()
        expect(mock.requests).toHaveLength(3)
      }
    } finally {
      rotate.mockRestore()
      liveSend.mockRestore()
    }
    resumed.send({ type: 'user_message', content: '/clear' })
    await resumed.waitFor('native_agent_session', 'resume')
    await resumed.waitFor('message_complete')
    expect(resumed.frames.filter(frame => frame.type === 'native_agent_session')).toHaveLength(1)
    resumed.send({ type: 'open_native_agent' })
    await resumed.waitFor('native_agent_session', 'active')
    await resumed.chat('fresh turn')
    expect(JSON.stringify(mock.requests[3].body.messages)).not.toContain('first turn')
    const freshId = crypto.randomUUID()
    const lostConfirmation = spyOn(sessionService, 'appendRuntimeMessage').mockImplementation(async (...args) => {
      if ('delivery' in args[2] && args[2].delivery.state === 'completed') throw new Error('fixture: lost terminal write')
      return append(...args)
    })
    try {
      resumed.send({ type: 'user_message', content: 'lost write', nativeMessageUuid: freshId })
      await resumed.waitFor('native_delivery', 'unknown')
      await resumed.waitFor('native_agent_session', 'resume')
      await resumed.waitFor('status', 'idle')
    } finally {
      lostConfirmation.mockRestore()
    }
    resumed.send({ type: 'get_native_delivery', messageUuid: freshId })
    expect(await resumed.waitFor('native_delivery')).toMatchObject({ state: 'consumed' })
    resumed.send({ type: 'open_native_agent' })
    await resumed.waitFor('native_agent_session', 'active')
    expect(await resumed.waitFor('native_delivery')).toMatchObject({ messageUuid: freshId, state: 'completed', recovered: true })
    expect(mock.requests).toHaveLength(5)
    const recoveredRows = readFileSync(info.filePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(recoveredRows.filter(row => row.type === 'assistant')).toHaveLength(2)
    server.runtimeHost.registerDriver(createAntigravityDriver({
      resolveCommand: () => [process.execPath, acpFixture, 'acp', '--stdio'],
    }))
    const cli = client(server.port, (await sessionService.createSession(sandbox.home)).sessionId)
    clients.push(cli)
    const acp = client(server.port, (await sessionService.createSession(sandbox.home)).sessionId)
    clients.push(acp)
    await checkIndependentRuntimes(resumed, cli, acp)
    await providers.updateProvider(providerId, { apiKey: 'replacement' })
    await resumed.waitFor('native_agent_session', 'resume')
    resumed.send({ type: 'open_native_agent' })
    await resumed.waitFor('native_agent_session', 'failed')
    expect(mock.requests).toHaveLength(8)
    expect(conversationService.hasSession(sessionId)).toBe(false)

    // A failed middle checkpoint must not leave a hole before later text.
    const { RUNTIME_TEXT_CHECKPOINT_CHARS: size } = await import('../services/runtimeTurnOutput.js')
    const longReply = 'a'.repeat(size) + 'b'.repeat(size) + 'c'.repeat(size) + 'done'
    const longMock = await startMockLlmServer({
      apiKey: key, sequence: ['success'], successText: longReply, chunkSize: 4000,
    })
    cleanups.push(() => longMock.close())
    const longProvider = await providers.addProvider({
      presetId: 'custom', name: 'Checkpoints', apiKey: key, baseUrl: longMock.baseURL, apiFormat: 'anthropic',
      authStrategy: 'api_key', models: { main: modelId, haiku: modelId, sonnet: modelId, opus: modelId },
    })
    const longSession = await sessionService.createSession(sandbox.home)
    const running = client(server.port, longSession.sessionId)
    clients.push(running)
    await running.waitFor('native_agent_session', 'available')
    running.send({ type: 'open_native_agent', providerId: longProvider.id, modelId })
    await running.waitFor('native_agent_session', 'active')
    const longId = crypto.randomUUID()
    let checkpoints = 0
    const interrupted = spyOn(sessionService, 'appendRuntimeMessage').mockImplementation(async (...args) => {
      if (args[0] === longSession.sessionId && 'blocks' in args[2] && args[2].blocks.length && ++checkpoints === 2) {
        throw new Error('fixture: middle checkpoint failed')
      }
      return append(...args)
    })
    try {
      running.send({ type: 'user_message', content: 'long reply', nativeMessageUuid: longId })
      await running.waitFor('native_delivery', 'unknown')
      await running.waitFor('native_agent_session', 'resume')
      await running.waitFor('status', 'idle')
    } finally {
      interrupted.mockRestore()
    }
    expect(checkpoints).toBe(2)
    running.send({ type: 'open_native_agent' })
    await running.waitFor('native_agent_session', 'active')
    expect(await running.waitFor('native_delivery')).toMatchObject({ messageUuid: longId, state: 'completed', recovered: true })
    const launch = await sessionService.getSessionLaunchInfo(longSession.sessionId)
    const longRows = readFileSync(launch!.filePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(longRows.filter(row => row.type === 'assistant').map(row => row.message.content[0].text).join('')).toBe(longReply)
    expect(longMock.requests).toHaveLength(1)

    // The real worker accepted this input, but its first acknowledgement never reached the transcript.
    const lostId = crypto.randomUUID()
    let accepted = false
    const lost = spyOn(sessionService, 'appendRuntimeMessage').mockImplementation(async (...args) => {
      if ('delivery' in args[2] && args[2].delivery.messageUuid === lostId && args[2].delivery.state === 'accepted') {
        accepted = true
        throw new Error('fixture: lost acceptance')
      }
      return append(...args)
    })
    const send = spyOn(server.runtimeHost, 'send')
    try {
      running.send({ type: 'user_message', content: 'lost acknowledgement', nativeMessageUuid: lostId })
      await running.waitFor('status', 'idle')
      expect(accepted).toBe(true)
      expect(await running.waitFor('native_agent_session', 'resume')).toMatchObject({ pendingMessageUuid: lostId })
      const original = readFileSync(launch!.filePath, 'utf8')
      expect(JSON.parse(original.trimEnd().split('\n').at(-1)!)).toMatchObject({ type: 'native-dispatch', messageUuid: lostId })
      running.send({ type: 'get_native_delivery', messageUuid: lostId })
      expect(await running.waitFor('native_delivery')).toMatchObject({ messageUuid: lostId, state: 'unknown' })
      expect(send).toHaveBeenCalledTimes(1)
      expect(readFileSync(launch!.filePath, 'utf8')).toBe(original)
    } finally {
      send.mockRestore()
      lost.mockRestore()
    }
  } finally {
    for (const connection of clients) connection.close()
  }
}, 90_000)
