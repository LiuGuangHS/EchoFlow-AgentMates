import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DWClient, TOPIC_CARD, TOPIC_ROBOT } from 'dingtalk-stream'
import * as sockets from 'ws'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { getEchoFlowInternalDir } from '../../../src/utils/echoFlowConfigRoot.js'
import { enqueue } from '../chat-queue.js'
import { AdapterMigrationLifecycle, adapterMigrationLifecycle } from '../migration-lifecycle.js'
import { deleteEnvWithLegacy, readLegacyProductEnv } from '../../../src/shared/brandCompatibility'

const user = 'fixture-dt-user'
const chatId = `dingtalk:dm:${user}`
const webhook = 'http://webhook.fixture.test/send'
const mediaOrigin = 'http://media.fixture.test'
const signalNames = ['SIGINT', 'SIGTERM'] as const
const fixtureEnv = {
  ADAPTER_SERVER_URL: 'ws://127.0.0.1:1', ECHOFLOW_LOCAL_ACCESS_TOKEN: '',
  ECHOFLOW_IM_CARD_REQUEST_TIMEOUT_MS: '15000',
  DINGTALK_CLIENT_ID: 'fixture-client', DINGTALK_CLIENT_SECRET: 'fixture-secret',
  DINGTALK_PERMISSION_CARD_TEMPLATE_ID: 'tpl-fixture.schema', DINGTALK_STREAM_ENDPOINT: '',
}
type Call = { method: string; origin: string; path: string; token: string | null; body: any }
type Listener = (res: any) => Promise<void>

const spies: Array<{ mockRestore(): void }> = []
let root: string
let lifecycle: AdapterMigrationLifecycle
let savedEnv: Map<string, string | undefined>
function captureSignals() {
  return new Map(signalNames.map(signal => [signal, new Set(process.listeners(signal))]))
}
let savedSignals: ReturnType<typeof captureSignals>
let originalFetch: typeof fetch
let runtime: typeof import('../../dingtalk/runtime.js')
let calls: Call[]
// Per-test hook that can answer a request before the default fixture does.
let override: ((call: Call, signal?: AbortSignal | null) => Response | Promise<Response> | undefined) | null
const spyOnWarnings = () => spyOn(console, 'warn').mockImplementation(() => {})
let warn: ReturnType<typeof spyOnWarnings>
let listeners: Record<string, Listener>
let connect: ReturnType<typeof spyOn>
let disconnect: ReturnType<typeof spyOn>
let ack: ReturnType<typeof spyOn>
let permissionResponse: ReturnType<typeof spyOn>

async function writeAdapterConfig(extra: Record<string, unknown> = {}, pairing?: Record<string, unknown>) {
  await writeFile(join(root, 'adapters.json'), JSON.stringify({
    dingtalk: { defaultWorkDir: root, allowedUsers: [user], ...extra },
    ...(pairing ? { pairing } : {}),
  }))
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dingtalk-runtime-'))
  const env = { ...fixtureEnv, HOME: root, CLAUDE_CONFIG_DIR: root, ADAPTER_ALLOWED_PROJECT_ROOTS: root }
  savedEnv = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  await writeAdapterConfig()

  lifecycle = new AdapterMigrationLifecycle()
  warn = spyOnWarnings()
  spies.push(
    spyOn(adapterMigrationLifecycle, 'registerShutdown').mockImplementation(lifecycle.registerShutdown.bind(lifecycle)),
    spyOn(adapterMigrationLifecycle, 'track').mockImplementation(lifecycle.track.bind(lifecycle)),
    spyOn(console, 'log').mockImplementation(() => {}),
    spyOn(console, 'error').mockImplementation(() => {}),
    warn,
  )
  Object.defineProperty(adapterMigrationLifecycle, 'isQuiescing', { get: () => lifecycle.isQuiescing, configurable: true })
  Object.defineProperty(adapterMigrationLifecycle, 'signal', { get: () => lifecycle.signal, configurable: true })
  savedSignals = captureSignals()

  calls = []
  override = null
  listeners = {}
  originalFetch = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const call: Call = {
      method: init?.method ?? 'GET', origin: url.origin, path: url.pathname,
      token: new Headers(init?.headers).get('x-acs-dingtalk-access-token'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    const custom = override?.(call, init?.signal)
    if (custom) return custom
    if (url.origin === 'http://127.0.0.1:1' && url.pathname === '/api/sessions/power-activity-lease') return Response.json({ ok: true })
    if (url.href === 'https://api.dingtalk.com/v1.0/oauth2/accessToken') return Response.json({ accessToken: 'fixture-access-token', expireIn: 7200 })
    if (url.origin === 'https://api.dingtalk.com' && url.pathname.startsWith('/v1.0/card/')) return Response.json({})
    if (url.origin === new URL(webhook).origin) return Response.json({ errcode: 0 })
    throw new Error(`Unexpected fixture request: ${url.origin}${url.pathname}`)
  }) as typeof fetch

  // Each runtime captures its storage path, token cache, timers and session maps at import.
  runtime = await import(`../../dingtalk/runtime.ts?fixture=${encodeURIComponent(root)}`)
  permissionResponse = spyOn(runtime.bridge, 'sendPermissionResponse').mockReturnValue(true)
  spies.push(permissionResponse)
})

afterEach(async () => {
  try {
    await lifecycle.quiesce()
  } finally {
    runtime?.clearTransientChatState(chatId)
    runtime?.bridge.destroy()
    runtime?.dedup.destroy()
    for (const spy of spies.splice(0).reverse()) spy.mockRestore()
    delete (adapterMigrationLifecycle as { isQuiescing?: boolean }).isQuiescing
    delete (adapterMigrationLifecycle as { signal?: AbortSignal }).signal
    for (const [signal, saved] of savedSignals) {
      for (const listener of process.listeners(signal)) {
        if (!saved.has(listener)) process.removeListener(signal, listener)
      }
    }
    globalThis.fetch = originalFetch
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
})

async function waitFor(ready: () => boolean, what: string) {
  const deadline = performance.now() + 2_000
  while (!ready()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

const dmMessage = (text: string, extra: Record<string, unknown> = {}) => ({
  conversationType: '1', senderStaffId: user, senderNick: 'Fixture Nick', sessionWebhook: webhook,
  text: { content: text }, ...extra,
})
const webhookTexts = () => calls
  .filter(call => call.origin === new URL(webhook).origin).map(call => call.body.markdown.text as string)
const cardCalls = () => calls.filter(call => call.path.startsWith('/v1.0/card'))
const cardRoutes = () => cardCalls().map(call => `${call.method} ${call.path}`)
const finalFrames = () => cardCalls().filter(call => call.path === '/v1.0/card/streaming' && call.body.isFinalize)
const completeReply = () => runtime.handleServerMessage(chatId, { type: 'message_complete' })

/** Registers the chat's webhook and AI card target the way a real inbound DM does. */
async function openChat() {
  await runtime.handleRobotMessage(dmMessage('/help') as any)
  expect(webhookTexts()).toHaveLength(1)
  calls = []
}

async function requestPermission(requestId: string, requestInstanceId?: string) {
  await runtime.handleServerMessage(chatId, {
    type: 'permission_request', requestId, requestInstanceId, toolName: 'Bash', input: { command: 'ls' },
  })
}

function failCardCreation() {
  override = call => call.method === 'POST' && call.path === '/v1.0/card/instances'
    ? new Response('boom', { status: 500 })
    : undefined
}

/** Replaces the Stream client transport so no socket is opened; returns the registered topic listeners. */
function startAdapter(failure?: Error) {
  connect = spyOn(DWClient.prototype, 'connect').mockResolvedValue(undefined)
  if (failure) connect.mockRejectedValueOnce(failure)
  disconnect = spyOn(DWClient.prototype, 'disconnect').mockImplementation(() => {})
  ack = spyOn(DWClient.prototype, 'socketCallBackResponse').mockImplementation(() => {})
  const register = spyOn(DWClient.prototype, 'registerCallbackListener').mockImplementation(function (this: DWClient, topic: string, cb: any) {
    listeners[topic] = cb
    return this
  })
  spies.push(connect, disconnect, ack, register)
  runtime.startDingTalkAdapter()
}


test('a streamed text reply is delivered as one AI card to the sender and finalized on completion', async () => {
  await openChat()
  await runtime.handleServerMessage(chatId, { type: 'content_start', blockType: 'text' })
  expect(runtime.getRuntimeState(chatId).state).toBe('streaming')
  await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'Hello ' })
  await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'world' })
  await runtime.handleServerMessage(chatId, { type: 'message_complete' })

  expect(cardRoutes()).toEqual([
    'POST /v1.0/card/instances', 'POST /v1.0/card/instances/deliver',
    'PUT /v1.0/card/instances', 'PUT /v1.0/card/streaming', 'PUT /v1.0/card/instances',
  ])
  const [create, deliver, , streaming, finished] = cardCalls()
  expect(create!.token).toBe('fixture-access-token')
  expect(deliver!.body.openSpaceId).toBe(`dtv1.card//IM_ROBOT.${user}`)
  expect(deliver!.body.imRobotOpenDeliverModel.robotCode).toBe('fixture-client')
  expect(deliver!.body.outTrackId).toBe(create!.body.outTrackId)
  expect(streaming!.body).toMatchObject({ outTrackId: create!.body.outTrackId, content: 'Hello world', isFinalize: true })
  expect(finished!.body.cardData.cardParamMap).toMatchObject({ flowStatus: '3', msgContent: 'Hello world' })
  expect(webhookTexts()).toEqual([])
  expect(runtime.getRuntimeState(chatId).state).toBe('idle')
})

for (const outcome of ['timeout', 'disconnected', 'broken-body', 'stalled-body', 'empty', 'malformed', 408, 409, 500, 502, 504] as const) {
  test(`an unconfirmed final card frame is never replayed as markdown (${outcome})`, async () => {
    await openChat()
    bindOpenSession()
    process.env.ECHOFLOW_IM_CARD_REQUEST_TIMEOUT_MS = '40'
    let aborted = false
    override = (call, signal) => {
      if (!call.body?.isFinalize) return
      if (outcome === 'disconnected') throw new TypeError('connection reset after submit')
      if (outcome === 'broken-body') return new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('lost acknowledgement body')) },
      }))
      if (outcome === 'stalled-body') return new Response(new ReadableStream({
        cancel() { aborted = true },
      }))
      if (outcome === 'empty') return new Response(null)
      if (outcome === 'malformed') return new Response('not JSON')
      if (outcome === 'timeout') {
        return new Promise<Response>((_, reject) => {
          signal!.addEventListener('abort', () => {
            aborted = true
            reject(new DOMException('aborted', 'AbortError'))
          }, { once: true })
        })
      }
      return new Response('private upstream details', { status: outcome })
    }

    await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'private final answer' })
    await Promise.all([completeReply(), completeReply()])
    await runtime.handleServerMessage(chatId, { type: 'connected' })
    await completeReply()

    expect(finalFrames().map(call => call.body.content)).toEqual(['private final answer'])
    expect(webhookTexts()).toEqual([])
    expect(aborted).toBe(outcome === 'timeout' || outcome === 'stalled-body')
    expect(runtime.getRuntimeState(chatId).state).toBe('idle')
    await runtime.handleRobotMessage(dmMessage('/status') as any)
    const status = webhookTexts().at(-1)!
    expect(status).toContain('回执未确认')
    expect(status).toContain(finalFrames()[0]!.body.outTrackId)
    expect(status).not.toMatch(/private|fixture-access-token|fixture-secret/)
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private|fixture-access-token|fixture-secret/)
  })
}

for (const status of [200, 400, 403, 429, 503]) {
  test(`an explicitly rejected final card frame sends markdown once (HTTP ${status})`, async () => {
    await openChat()
    override = call => {
      if (!call.body?.isFinalize) return
      return status === 200 ? Response.json({ errcode: 130101 }) : new Response('rejected', { status })
    }
    await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'fallback answer' })
    await completeReply()
    await completeReply()

    expect(finalFrames()).toHaveLength(1)
    expect(webhookTexts()).toEqual(['fallback answer'])
    const initial = cardCalls().find(call => call.body.cardData?.cardParamMap.flowStatus === '2')
    expect(initial!.body.cardData.cardParamMap.msgContent).not.toContain('fallback answer')
    await runtime.handleRobotMessage(dmMessage('/status') as any)
    expect(webhookTexts().at(-1)).not.toContain('回执未确认')
  })
}

for (const phase of ['2', '3']) {
  test(`a disconnect updating card status ${phase} only falls back before the final frame`, async () => {
    await openChat()
    override = call => {
      if (call.body?.cardData?.cardParamMap.flowStatus === phase) throw new TypeError('connection lost')
      return undefined
    }
    await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'one answer' })
    await completeReply()
    await completeReply()
    expect(finalFrames()).toHaveLength(phase === '2' ? 0 : 1)
    expect(webhookTexts()).toEqual(phase === '2' ? ['one answer'] : [])
    await runtime.handleRobotMessage(dmMessage('/status') as any)
    expect(webhookTexts().at(-1)).not.toContain('回执未确认')
  })
}

test('a rate-limited final frame retries the same card once and retains its lost receipt', async () => {
  await openChat()
  override = call => {
    if (!call.body?.isFinalize) return
    if (finalFrames().length === 1) return new Response('QpsLimit', { status: 403 })
    throw new TypeError('reset after retry')
  }
  const text = 'a'.repeat(250)
  await runtime.handleServerMessage(chatId, { type: 'content_delta', text })
  await waitFor(() => cardCalls().some(call => call.body.isFinalize === false), 'partial card')
  await completeReply()
  await completeReply()
  const id = cardCalls()[0]!.body.outTrackId
  expect(finalFrames().map(call => [call.body.outTrackId, call.body.content])).toEqual([[id, text], [id, text]])
  expect(webhookTexts()).toEqual([])
  await runtime.handleRobotMessage(dmMessage('/status') as any)
  expect(webhookTexts().at(-1)).toContain(id)
})

test('a blocked receipt directory falls back before submitting any final frame', async () => {
  await openChat()
  await mkdir(getEchoFlowInternalDir(), { recursive: true })
  const blocked = join(getEchoFlowInternalDir(), 'dingtalk-delivery')
  await writeFile(blocked, 'existing fixture')
  await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'unsent answer' })
  await completeReply()
  await completeReply()
  expect(finalFrames()).toEqual([])
  expect(webhookTexts()).toEqual(['unsent answer'])
  await runtime.handleRobotMessage(dmMessage('/status') as any)
  expect(webhookTexts().at(-1)).toContain('无法读取钉钉卡片回执')
  expect(await Bun.file(blocked).text()).toBe('existing fixture')
})

test('an unconfirmed final card frame leaves the interrupting permission actionable', async () => {
  await openChat()
  override = call => call.body?.isFinalize ? new Response(null, { status: 504 }) : undefined
  await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'before permission' })
  await requestPermission('req-interrupt')
  await requestPermission('req-interrupt')
  expect(finalFrames()).toHaveLength(1)
  expect(webhookTexts()).toHaveLength(1)
  expect(webhookTexts()[0]).toContain('/allow req-interrupt')
  await runtime.handleRobotMessage(dmMessage('/allow req-interrupt') as any)
  expect(permissionResponse).toHaveBeenCalledTimes(1)
})

test('late receipt loss stays with the original binding and does not suppress an identical next turn', async () => {
  await openChat()
  bindOpenSession()
  const reply = { type: 'content_delta', text: 'same answer' }
  const receipt = Promise.withResolvers<Response>()
  override = call => call.body?.isFinalize ? receipt.promise : undefined
  await runtime.handleServerMessage(chatId, reply)
  const first = completeReply()
  try {
    await waitFor(() => finalFrames().length === 1, 'first submission')
    runtime.prepareNewSession(chatId)
    runtime.sessionStore.set(chatId, 'sess-2', root)
    override = null
    await runtime.handleServerMessage(chatId, reply)
  } finally {
    receipt.reject(new TypeError('lost receipt'))
    await first
  }
  await completeReply()
  expect(webhookTexts()).toEqual([])
  expect(finalFrames().map(call => call.body.content)).toEqual(['same answer', 'same answer'])
  const [original, next] = finalFrames().map(call => call.body.outTrackId)
  expect(next).not.toBe(original)
  await runtime.handleRobotMessage(dmMessage('/status') as any)
  expect(webhookTexts().at(-1)).not.toContain('回执未确认')
  runtime.sessionStore.set(chatId, 'sess-1', root)
  await runtime.handleRobotMessage(dmMessage('状态') as any)
  expect(webhookTexts().at(-1)).toContain(original)
  expect(webhookTexts().at(-1)).not.toContain(next)
})

test('releasing a socket during card creation does not deliver a stale card to the next binding', async () => {
  await openChat()
  const socket = new AbortController()
  spies.push(spyOn(runtime.bridge, 'getSessionSignal').mockReturnValue(socket.signal))
  const creation = Promise.withResolvers<Response>()
  let creating: AbortSignal | undefined
  override = (call, signal) => {
    if (call.method !== 'POST' || call.path !== '/v1.0/card/instances') return
    creating = signal!
    return creation.promise
  }
  await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'abandoned' })
  const sending = completeReply()
  try {
    await waitFor(() => !!creating, 'draft creation')
    socket.abort()
    expect(creating!.aborted).toBe(true)
    await sending
  } finally {
    creation.resolve(Response.json({}))
    await sending
  }
  expect(cardRoutes()).toEqual(['POST /v1.0/card/instances'])
  expect(webhookTexts()).toEqual([])
})

test('shutdown releases a submitted card even when the transport ignores abort', async () => {
  startAdapter()
  await openChat()
  const receipt = Promise.withResolvers<Response>()
  let submitted: AbortSignal | undefined
  override = (call, signal) => {
    if (!call.body?.isFinalize) return
    submitted = signal!
    return receipt.promise
  }
  await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'closing' })
  const sending = lifecycle.track(completeReply())
  try {
    await waitFor(() => !!submitted, 'card submission')
    const closing = lifecycle.quiesce()
    expect(submitted!.aborted).toBe(true)
    await closing
    expect(webhookTexts()).toEqual([])
    expect(disconnect).toHaveBeenCalledTimes(1)
  } finally {
    receipt.resolve(Response.json({}))
    await sending
  }
})

test('a socket reconnect drops a stale completion and delivers the next turn on its own card', async () => {
  let connections = 0
  let dropSocket: () => void
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request, server) {
      if (!server.upgrade(request)) return new Response(null, { status: 404 })
    },
    websocket: {
      open(socket) {
        connections++
        dropSocket = () => socket.close(1011, 'fixture disconnect')
        if (connections === 2) socket.send(JSON.stringify({ type: 'message_complete' }))
        socket.send(JSON.stringify({ type: 'content_delta', text: connections === 1 ? 'first' : 'next' }))
        socket.send(JSON.stringify({ type: 'message_complete' }))
      },
      message() {},
    },
  })
  const receipt = Promise.withResolvers<Response>()
  let submitted: AbortSignal | undefined
  try {
    runtime.bridge.destroy()
    runtime.dedup.destroy()
    process.env.ADAPTER_SERVER_URL = `ws://127.0.0.1:${server.port}`
    runtime = await import(`../../dingtalk/runtime.ts?reconnect=${encodeURIComponent(root)}`)
    override = (call, signal) => {
      if (call.path === '/api/sessions/sess-1') return Response.json({ workDir: root, permissionMode: 'default' })
      if (call.path.startsWith('/api/')) return Response.json({ ok: true })
      if (call.body?.isFinalize && call.body.content === 'first') {
        submitted = signal!
        dropSocket()
        return receipt.promise
      }
    }
    await openChat()
    runtime.sessionStore.set(chatId, 'sess-1', root)
    await runtime.handleRobotMessage(dmMessage('question') as any)
    await waitFor(() => finalFrames().length === 2, 'reconnected reply')
    expect(connections).toBe(2)
    expect(runtime.bridge.getSessionId(chatId)).toBe('sess-1')
    expect(submitted?.aborted).toBe(true)
    expect(finalFrames().map(call => call.body.content)).toEqual(['first', 'next'])
    expect(webhookTexts()).toEqual([])
    await runtime.handleRobotMessage(dmMessage('/status') as any)
    expect(webhookTexts().at(-1)).toContain(finalFrames()[0]!.body.outTrackId)
    expect(webhookTexts().at(-1)).not.toContain(finalFrames()[1]!.body.outTrackId)
  } finally {
    receipt.resolve(Response.json({}))
    runtime.bridge.destroy()
    await server.stop(true)
  }
})

test.each(['same', 'continued', 'empty', 'partial', 'reordered', 'stop', 'switch', 'late receipt'])(
  'IM reconnect ownership DingTalk restores only unsubmitted text for the same ordered turn (%s)', async scenario => {
    const peers: Bun.ServerWebSocket<{ sessionId: string }>[] = []
    const inputs: [string, string][] = []
    const stops: unknown[] = []
    const server = Bun.serve<{ sessionId: string }>({
      hostname: '127.0.0.1', port: 0,
      fetch(request, current) {
        const sessionId = new URL(request.url).pathname.slice('/ws/'.length)
        if (current.upgrade(request, { data: { sessionId } })) return
        return new Response(null, { status: 404 })
      },
      websocket: {
        open(socket) { peers.push(socket) },
        message(socket, raw) {
          const message = JSON.parse(String(raw))
          if (message.type === 'user_message') inputs.push([socket.data.sessionId, message.content])
          if (message.type === 'stop_generation') stops.push(message.target)
        },
      },
    })
    const send = (frame: object) => peers.at(-1)!.send(JSON.stringify(frame))
    // Even a dropped final frame must reach the next marker in the bridge's handler queue.
    const through = async (model: string) => {
      send({ type: 'system_notification', subtype: 'init', data: { model } })
      await waitFor(() => runtime.getRuntimeState(chatId).model === model, model)
    }
    const ask = (text: string) => runtime.handleRobotMessage(dmMessage(text) as any)
    const receipt = Promise.withResolvers<Response>()
    const openSnapshot = (sessionId: string, messageUuids: string[]) => {
      expect(peers.at(-1)!.data.sessionId).toBe(sessionId)
      expect(runtime.bridge.getSessionId(chatId)).toBe(sessionId)
      expect(runtime.sessionStore.get(chatId)?.sessionId).toBe(sessionId)
      send({ type: 'connected', sessionId, stopTurnId: messageUuids.at(-1) ?? null })
      send({ type: 'browser_activity', sessionId, activities: [] })
      send({ type: 'input_turn_snapshot', messageUuids })
      send({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: messageUuids.length > 0 })
    }
    const ids = ['A', 'B']
    const snapshots: Record<string, string[]> = {
      same: ids, continued: ids, partial: ['B'], reordered: ['B', 'A'],
    }
    const snapshot = snapshots[scenario] ?? []
    try {
      runtime.bridge.destroy()
      runtime.dedup.destroy()
      process.env.ADAPTER_SERVER_URL = `ws://127.0.0.1:${server.port}`
      runtime = await import(`../../dingtalk/runtime.ts?ownership=${encodeURIComponent(root)}`)
      override = call => {
        if (call.path === '/api/sessions' && call.method === 'POST') return Response.json({ sessionId: 'sess-2' })
        if (call.path.startsWith('/api/sessions/sess-')) return Response.json({ workDir: root, permissionMode: 'default' })
        if (call.path.startsWith('/api/')) return Response.json({ ok: true })
        if (scenario === 'late receipt' && call.body?.isFinalize && call.body.content === 'before') return receipt.promise
      }
      runtime.sessionStore.set(chatId, 'sess-1', root)
      await ask('/status')
      openSnapshot('sess-1', [])
      await through('ready')
      await ask('first question')
      await waitFor(() => inputs.length === 1, 'first DingTalk input')
      send({ type: 'status', sessionId: 'sess-1', state: 'streaming', stopTurnId: 'B' })
      send({ type: 'input_turn_start', messageUuids: ids })
      send({ type: 'user_message_replay', messageUuid: 'B', content: 'first question' })
      send({ type: 'content_delta', text: 'before' })
      await through('buffered')
      expect(cardCalls()).toEqual([])
      if (scenario === 'stop') {
        await ask('/stop')
        await waitFor(() => stops.length === 1, 'targeted DingTalk stop')
        expect(stops).toEqual([{ sessionId: 'sess-1', turnId: 'B' }])
        send({ type: 'stop_accepted' })
        await through('stopping')
      }
      if (scenario === 'late receipt') {
        send({ type: 'message_complete' })
        await waitFor(() => finalFrames().length === 1, 'submitted answer')
      }

      const previous = runtime.bridge.getSessionSignal(chatId)!
      peers[0]!.close(1012, 'fixture disconnect')
      await waitFor(() => previous.aborted, 'old DingTalk socket closed')
      if (scenario === 'switch') await ask('/new')
      else if (scenario !== 'same') runtime.bridge.connectSession(chatId, 'sess-1')
      await waitFor(() => peers.length === 2 && runtime.bridge.isSessionOpen(chatId), 'replacement DingTalk socket')
      const sessionId = scenario === 'switch' ? 'sess-2' : 'sess-1'
      openSnapshot(sessionId, snapshot)
      await through('reconciled')
      if (!snapshot.length) {
        await ask('next question')
        await waitFor(() => inputs.length === 2, 'next DingTalk input')
        send({ type: 'input_turn_start', messageUuids: ['C'] })
      }
      if (scenario !== 'same') send({ type: 'content_delta', text: 'after' })
      if (scenario === 'late receipt') {
        await through('next reply buffered')
        let released = false
        receipt.resolve(new Response(new ReadableStream({ cancel() { released = true } })))
        await waitFor(() => released, 'late receipt body released')
      }
      send({ type: 'message_complete' })
      send({ type: 'message_complete' })
      await through('completed')
      const expected: Record<string, string[]> = {
        same: ['before'], continued: ['beforeafter'], 'late receipt': ['before', 'after'],
      }
      expect(finalFrames().map(call => call.body.content)).toEqual(expected[scenario] ?? ['after'])
      expect(webhookTexts().some(text => /before|after/.test(text))).toBe(false)
      expect(inputs).toEqual(snapshot.length
        ? [['sess-1', 'first question']]
        : [['sess-1', 'first question'], [sessionId, 'next question']])
      if (scenario === 'late receipt') {
        await ask('/status')
        expect(webhookTexts().at(-1)).toContain(finalFrames()[0]!.body.outTrackId)
        expect(webhookTexts().at(-1)).not.toContain(finalFrames()[1]!.body.outTrackId)
      }
    } finally {
      receipt.resolve(Response.json({}))
      runtime.bridge.destroy()
      await server.stop(true)
    }
  },
)

test('a process exit during final submission leaves a checkable receipt after restart without replay', async () => {
  bindOpenSession()
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '--eval', `
    import { writeSync } from 'node:fs'
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname
      if (path.endsWith('/accessToken')) return Response.json({ accessToken: 'child-token' })
      if (path === '/send') return Response.json({ errcode: 0 })
      if (path === '/v1.0/card/streaming') {
        const frame = JSON.parse(init.body)
        if (frame.isFinalize && frame.content === 'interrupted answer') {
          writeSync(1, frame.outTrackId)
          process.exit(0)
        }
      }
      if (path.startsWith('/v1.0/card/') || path.endsWith('/power-activity-lease')) return Response.json({})
      throw new Error('Unexpected request')
    }
    const adapter = await import(${JSON.stringify(new URL('../../dingtalk/runtime.ts', import.meta.url).href)})
    await adapter.handleRobotMessage(${JSON.stringify(dmMessage('/help'))})
    await adapter.handleServerMessage(${JSON.stringify(chatId)}, { type: 'content_delta', text: 'interrupted answer' })
    await adapter.handleServerMessage(${JSON.stringify(chatId)}, { type: 'message_complete' })
    throw new Error('Final submission not reached')
  `], {
    cwd: root, timeout: 5000, killSignal: 'SIGKILL',
    env: createSandboxedTestEnvironment(root, { ...fixtureEnv, CLAUDE_CONFIG_DIR: root, ADAPTER_ALLOWED_PROJECT_ROOTS: root }),
  })
  expect(child.exitCode, child.stderr.toString()).toBe(0)
  const id = child.stdout.toString().match(/card_\d+_[a-z0-9]+/)?.[0]
  expect(id).toBeDefined()
  await runtime.handleRobotMessage(dmMessage('/status') as any)
  await completeReply()
  expect(cardCalls()).toEqual([])
  expect(webhookTexts()).toHaveLength(1)
  expect(webhookTexts()[0]).toContain(id!)
  expect(webhookTexts()[0]).not.toMatch(/interrupted answer|child-token/)
})

test('an empty project picker uses the shared safe fallback without echoing the default path', async () => {
  await openChat()
  override = call => call.path === '/api/sessions/recent-projects'
    ? Response.json({ projects: [] })
    : undefined

  await runtime.handleRobotMessage(dmMessage('/projects') as any)

  const [text] = webhookTexts()
  expect(text).toContain('没有找到可访问的项目')
  expect(text).toContain('已配置的默认工作目录')
  expect(text).toContain('/new <项目绝对路径>')
  expect(text).not.toContain(root)
})

test('an inaccessible-only project list uses the shared scope notice without echoing its path', async () => {
  await openChat()
  const outside = await mkdtemp(join(tmpdir(), 'dingtalk-project-scope-'))
  try {
    override = call => call.path === '/api/sessions/recent-projects'
      ? Response.json({ projects: [{ projectName: 'private', realPath: outside }] })
      : undefined

    await runtime.handleRobotMessage(dmMessage('/projects') as any)

    const [text] = webhookTexts()
    expect(text).toContain('最近项目全部在当前 IM 访问范围外')
    expect(text).toContain('allowedProjectRoots')
    expect(text).not.toContain(outside)
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
})

test('a long reply streams a growing cursor frame, reuses the same card, then finalizes it with the full text', async () => {
  await openChat()
  const first = 'a'.repeat(250)
  await runtime.handleServerMessage(chatId, { type: 'content_delta', text: first })
  await waitFor(() => cardCalls().some(call => call.path === '/v1.0/card/streaming'), 'intermediate streaming frame')
  await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'tail' })
  await runtime.handleServerMessage(chatId, { type: 'message_complete' })

  const creates = cardCalls().filter(call => call.method === 'POST' && call.path === '/v1.0/card/instances')
  expect(creates).toHaveLength(1)
  const frames = cardCalls().filter(call => call.path === '/v1.0/card/streaming').map(call => call.body)
  expect(frames[0]).toMatchObject({ content: `${first} ▍`, isFinalize: false })
  expect(frames.at(-1)).toMatchObject({ content: `${first}tail`, isFinalize: true })
  expect(webhookTexts()).toEqual([])
})

for (const outcome of ['recover', 'rejected', 'timeout', 'gateway-timeout', 'empty', 'malformed'] as const) {
  test(`markdown fallback tracks acknowledgements for segment two (${outcome})`, async () => {
    await openChat()
    const first = 'a'.repeat(3500)
    const second = 'b'.repeat(3500)
    let attempts = 0
    override = call => {
      if (call.path === '/v1.0/card/instances') return new Response(null, { status: 503 })
      if (call.body?.markdown?.text !== second) return
      attempts++
      if (outcome === 'timeout') throw new DOMException('timed out', 'TimeoutError')
      if (outcome === 'gateway-timeout') return new Response(null, { status: 504 })
      if (outcome === 'empty') return new Response(null)
      if (outcome === 'malformed') return new Response('invalid')
      if (outcome === 'recover' && attempts > 1) return Response.json({ errcode: 0 })
      return Response.json({ errcode: 130101 })
    }

    await runtime.handleServerMessage(chatId, { type: 'content_delta', text: first + second })
    await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'tail' })
    const complete = () => runtime.handleServerMessage(chatId, { type: 'message_complete' })
    if (outcome === 'recover') await complete()
    else await expect(complete()).rejects.toThrow('2/3')
    await complete()

    const expected = [first, second]
    if (outcome === 'recover' || outcome === 'rejected') expected.push(second)
    if (outcome === 'recover') expected.push('tail')
    expect(webhookTexts()).toEqual(expected)

    await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'next' })
    await complete()
    expect(webhookTexts().slice(expected.length)).toEqual(['next'])
  })
}

test('a stalled webhook for a buffered reply is cancelled and never replayed', async () => {
  await openChat()
  const previous = readLegacyProductEnv('IM_CARD_REQUEST_TIMEOUT_MS')
  process.env.ECHOFLOW_IM_CARD_REQUEST_TIMEOUT_MS = '30'
  let cancelled = false
  let watchdog: ReturnType<typeof setTimeout> | undefined
  try {
    override = call => {
      if (call.path === '/v1.0/card/instances') return new Response(null, { status: 503 })
      if (call.origin !== new URL(webhook).origin) return
      return new Response(new ReadableStream({
        start(controller) { watchdog = setTimeout(() => controller.close(), 300) },
        cancel() { cancelled = true; clearTimeout(watchdog) },
      }))
    }
    await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'short reply' })
    await expect(runtime.handleServerMessage(chatId, { type: 'message_complete' })).rejects.toThrow('1/1 unconfirmed')
    await runtime.handleServerMessage(chatId, { type: 'message_complete' })
    expect(cancelled).toBe(true)
    expect(webhookTexts()).toEqual(['short reply'])
  } finally {
    clearTimeout(watchdog)
    if (previous === undefined) deleteEnvWithLegacy(process.env, 'IM_CARD_REQUEST_TIMEOUT_MS')
    else process.env.ECHOFLOW_IM_CARD_REQUEST_TIMEOUT_MS = previous
  }
})

test('a server error is reported to the user and discards the unsent partial reply', async () => {
  await openChat()
  await runtime.handleServerMessage(chatId, { type: 'content_start', blockType: 'text' })
  await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'half a sentence' })
  await runtime.handleServerMessage(chatId, { type: 'error', message: 'model overloaded', code: 'E' })
  await runtime.handleServerMessage(chatId, { type: 'message_complete' })

  expect(webhookTexts()).toEqual(['❌ model overloaded'])
  expect(cardCalls()).toEqual([])
  expect(runtime.getRuntimeState(chatId).state).toBe('idle')
})

test('status, tool and init notifications update the chat runtime state', async () => {
  await runtime.handleServerMessage(chatId, { type: 'connected' })
  await runtime.handleServerMessage(chatId, { type: 'status', state: 'thinking', verb: 'Pondering' })
  expect(runtime.getRuntimeState(chatId)).toMatchObject({ state: 'thinking', verb: 'Pondering' })
  await runtime.handleServerMessage(chatId, { type: 'content_start', blockType: 'tool_use' })
  expect(runtime.getRuntimeState(chatId).state).toBe('tool_executing')
  await runtime.handleServerMessage(chatId, { type: 'tool_use_complete' })
  expect(runtime.getRuntimeState(chatId).state).toBe('streaming')
  await runtime.handleServerMessage(chatId, { type: 'system_notification', subtype: 'init', data: { model: ' ' } })
  expect(runtime.getRuntimeState(chatId).model).toBeUndefined()
  await runtime.handleServerMessage(chatId, { type: 'system_notification', subtype: 'init', data: { model: 'claude-fixture' } })
  expect(runtime.getRuntimeState(chatId).model).toBe('claude-fixture')
  await runtime.handleServerMessage(chatId, { type: 'status', state: 'idle' })
  expect(runtime.getRuntimeState(chatId)).toMatchObject({ state: 'idle', verb: undefined })
})

test('a reply for a chat without a session webhook is logged instead of thrown', async () => {
  const lost = 'dingtalk:group:no-webhook'
  await runtime.handleServerMessage(lost, { type: 'error', message: 'nobody to tell', code: 'E' })

  expect(warn.mock.calls.some(call => String(call[0]).includes(`Missing sessionWebhook for ${lost}`))).toBe(true)
  expect(calls).toEqual([])
})


test('a permission request creates a callback card for the sender after finishing the streamed reply', async () => {
  await openChat()
  await runtime.handleServerMessage(chatId, { type: 'content_delta', text: 'Let me run ls' })
  await requestPermission('req-card')

  const creates = cardCalls().filter(call => call.method === 'POST' && call.path === '/v1.0/card/instances')
  expect(creates).toHaveLength(2)
  expect(creates[0]!.body.outTrackId).not.toBe('permission_req-card')
  expect(cardCalls().some(call => call.body?.isFinalize === true && call.body.content === 'Let me run ls')).toBe(true)
  expect(creates[1]!.body).toMatchObject({
    cardTemplateId: 'tpl-fixture.schema', outTrackId: 'permission_req-card', callbackRouteKey: 'permission', callbackType: 'STREAM',
  })
  expect(creates[1]!.body.cardData.cardParamMap).toMatchObject({
    title: 'EchoFlow AgentMates 需要权限确认', toolName: 'Bash', requestId: 'req-card',
  })
  const [text] = webhookTexts()
  expect(text).toContain('已发送钉钉权限卡片')
  expect(text).toContain('/allow req-card')
  expect(runtime.getRuntimeState(chatId)).toMatchObject({ state: 'permission_pending', pendingPermissionCount: 1 })
})

test('a permission request falls back to text instructions, answers by chat reply and is not re-sent when duplicated', async () => {
  await openChat()
  failCardCreation()
  await requestPermission('req-text')
  expect(webhookTexts()).toHaveLength(1)
  expect(webhookTexts()[0]).toContain('回复 1 允许一次')
  expect(webhookTexts()[0]).not.toContain('已发送钉钉权限卡片')

  const before = calls.length
  await requestPermission('req-text')
  expect(calls).toHaveLength(before)

  await runtime.handleRobotMessage(dmMessage('1') as any)
  expect(permissionResponse).toHaveBeenCalledWith(chatId, 'req-text', true, undefined)
  expect(webhookTexts().at(-1)).toContain('权限响应已发送')

  await runtime.handleServerMessage(chatId, { type: 'permission_resolved', requestId: 'req-text', permissionType: 'tool' })
  expect(runtime.getRuntimeState(chatId)).toMatchObject({ state: 'thinking', pendingPermissionCount: 0 })
  expect(webhookTexts().at(-1)).toContain('权限请求 req-text 已不再等待确认')
})

const cardEnvelope = (requestId: string, decision: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'actionCallback', userId: user, outTrackId: `permission_${requestId}`,
  content: JSON.stringify({ cardPrivateData: { params: { value: JSON.stringify({ action: 'permit', requestId, ...decision }) } } }),
  ...extra,
})

test('a permission card button press from the requesting user submits the decision once, even if redelivered', async () => {
  startAdapter()
  await openChat()
  await requestPermission('req-cb')
  calls = []
  const envelope = JSON.stringify(cardEnvelope('req-cb', { allowed: true, rule: 'always' }))

  await listeners[TOPIC_CARD]!({ headers: { messageId: 'card-1' }, data: envelope })
  expect(ack).toHaveBeenCalledWith('card-1', { success: true })
  expect(permissionResponse).toHaveBeenCalledTimes(1)
  expect(permissionResponse).toHaveBeenCalledWith(chatId, 'req-cb', true, 'always')
  expect(webhookTexts()).toEqual(['权限响应已发送，等待服务端确认。'])

  await listeners[TOPIC_CARD]!({ headers: { messageId: 'card-1' }, data: envelope })
  expect(ack).toHaveBeenCalledTimes(2)
  expect(permissionResponse).toHaveBeenCalledTimes(1)
  expect(webhookTexts()).toHaveLength(1)
})

test('a reused request ID rejects old DingTalk cards and accepts the current outTrackId only once', async () => {
  startAdapter()
  await openChat()
  await requestPermission('req-reused', 'first')
  await requestPermission('req-reused', 'second')
  const cards = cardCalls().filter(call => call.path === '/v1.0/card/instances' && call.method === 'POST')
  const [old, current] = cards.map(({ body }) =>
    cardEnvelope('req-reused', JSON.parse(body.cardData.cardParamMap.alwaysValue), { outTrackId: body.outTrackId }))

  await listeners[TOPIC_CARD]!(old)
  await listeners[TOPIC_CARD]!(cardEnvelope('req-reused', { allowed: true }))
  expect(permissionResponse).not.toHaveBeenCalled()
  expect(cards.map(call => call.body.outTrackId)).toEqual(['permission_first', 'permission_second'])

  await listeners[TOPIC_CARD]!(current)
  await listeners[TOPIC_CARD]!(current)
  expect(permissionResponse).toHaveBeenCalledTimes(1)
  expect(permissionResponse).toHaveBeenCalledWith(chatId, 'req-reused', true, 'always')
  expect(webhookTexts().at(-1)).toContain('请勿重复提交')
})

test.each(['1', '/always req-reused'])('queued DingTalk reply %s cannot approve a reused request ID', async reply => {
  startAdapter()
  await openChat()
  await requestPermission('req-reused', 'first')
  const gate = Promise.withResolvers<void>()
  void enqueue(chatId, () => gate.promise)
  const queued = listeners[TOPIC_ROBOT]!({ data: JSON.stringify(dmMessage(reply)) })
  try {
    await requestPermission('req-reused', 'second')
  } finally {
    gate.resolve()
    await queued
  }

  expect(permissionResponse).not.toHaveBeenCalled()
  expect(webhookTexts().at(-1)).toContain('未找到待确认的权限请求')
  await listeners[TOPIC_ROBOT]!({ data: JSON.stringify(dmMessage('3')) })
  expect(permissionResponse).toHaveBeenCalledTimes(1)
  expect(permissionResponse).toHaveBeenCalledWith(chatId, 'req-reused', false, undefined)
})

test('a denying card press is sent as a one-shot rejection and an envelope without headers is read directly', async () => {
  startAdapter()
  await openChat()
  await requestPermission('req-deny')

  await listeners[TOPIC_CARD]!(cardEnvelope('req-deny', { allowed: false }))
  expect(ack).not.toHaveBeenCalled()
  expect(permissionResponse).toHaveBeenCalledWith(chatId, 'req-deny', false, undefined)
})

test('card callbacks from another user, for another card, for an unknown request or of another type are rejected', async () => {
  startAdapter()
  await openChat()
  await requestPermission('req-guard')
  const allow = { allowed: true }
  const rejected = () => warn.mock.calls.filter(call => String(call[0]).includes('permission callback rejected')).length

  await listeners[TOPIC_CARD]!({ headers: { messageId: 'g-1' }, data: JSON.stringify(cardEnvelope('req-guard', allow, { userId: 'intruder' })) })
  await listeners[TOPIC_CARD]!({ headers: { messageId: 'g-2' }, data: JSON.stringify(cardEnvelope('req-guard', allow, { outTrackId: 'permission_other' })) })
  await listeners[TOPIC_CARD]!({ headers: { messageId: 'g-3' }, data: JSON.stringify(cardEnvelope('req-unknown', allow)) })
  expect(rejected()).toBe(3)

  await listeners[TOPIC_CARD]!({ headers: { messageId: 'g-4' }, data: JSON.stringify(cardEnvelope('req-guard', allow, { type: 'other' })) })
  await listeners[TOPIC_CARD]!({ headers: { messageId: 'g-5' }, data: 'not json' })
  expect(rejected()).toBe(3)
  expect(permissionResponse).not.toHaveBeenCalled()
  expect(runtime.getRuntimeState(chatId).pendingPermissionCount).toBe(1)
})


test('robot stream callbacks are acknowledged, parsed from JSON and replays or non-DM chats are ignored', async () => {
  startAdapter()
  const payload = JSON.stringify(dmMessage('/help', { msgId: 'body-1' }))

  await listeners[TOPIC_ROBOT]!({ headers: { messageId: 'robot-1' }, data: payload })
  expect(ack).toHaveBeenCalledWith('robot-1', { success: true })
  expect(webhookTexts()).toHaveLength(1)
  expect(webhookTexts()[0]).toContain('/sessions')

  await listeners[TOPIC_ROBOT]!({ headers: { messageId: 'robot-1' }, data: payload })
  await listeners[TOPIC_ROBOT]!({ headers: { messageId: 'robot-2' }, data: payload })
  await listeners[TOPIC_ROBOT]!({ headers: { messageId: 'robot-3' }, data: '{broken' })
  await listeners[TOPIC_ROBOT]!({ headers: { messageId: 'robot-4' }, data: JSON.stringify(dmMessage('/help', { conversationType: '2', msgId: 'body-2' })) })
  await listeners[TOPIC_ROBOT]!({ headers: { messageId: 'robot-5' }, data: JSON.stringify(dmMessage('', { msgId: 'body-3' })) })
  expect(ack).toHaveBeenCalledTimes(6)
  expect(webhookTexts()).toHaveLength(1)
})

test('an unpaired sender with the valid pairing code is paired and persisted, and a wrong code is refused', async () => {
  await writeAdapterConfig({}, { code: 'ABC234', expiresAt: Date.now() + 60_000, createdAt: Date.now() })
  await runtime.handleRobotMessage(dmMessage('WRONG1', { senderStaffId: 'dt-stranger' }) as any)
  expect(webhookTexts().at(-1)).toContain('未授权。请先在 EchoFlow AgentMates 桌面端完成钉钉扫码绑定')
  expect(calls.at(-1)?.body.markdown.title).toBe('EchoFlow AgentMates')
  expect((await Bun.file(join(root, 'adapters.json')).json()).dingtalk.pairedUsers).toBeUndefined()

  await runtime.handleRobotMessage(dmMessage(' abc234 ', { senderStaffId: 'dt-newcomer' }) as any)
  expect(webhookTexts().at(-1)).toContain('配对成功！现在可以与 EchoFlow AgentMates 对话了。')
  const saved = await Bun.file(join(root, 'adapters.json')).json()
  expect(saved.dingtalk.pairedUsers).toEqual([expect.objectContaining({ userId: 'dt-newcomer', displayName: 'Fixture Nick' })])
  expect(saved.pairing.code).toBeNull()
})

test('shutdown disconnects the stream client, the bridge and the dedup store exactly once', async () => {
  const destroyBridge = spyOn(runtime.bridge, 'destroy').mockImplementation(() => {})
  const destroyDedup = spyOn(runtime.dedup, 'destroy').mockImplementation(() => {})
  spies.push(destroyBridge, destroyDedup)
  startAdapter()
  expect(connect).toHaveBeenCalledTimes(1)
  expect(Object.keys(listeners).sort()).toEqual([TOPIC_CARD, TOPIC_ROBOT].sort())
  expect(disconnect).not.toHaveBeenCalled()

  await lifecycle.quiesce()
  expect(disconnect).toHaveBeenCalledTimes(1)
  expect(destroyBridge).toHaveBeenCalledTimes(1)
  expect(destroyDedup).toHaveBeenCalledTimes(1)
})

test('starting while the process is quiescing registers listeners but never connects', async () => {
  await lifecycle.quiesce()
  startAdapter()

  expect(connect).not.toHaveBeenCalled()
  expect(Object.keys(listeners)).toHaveLength(2)
})

test('a failed stream connection is logged as fatal and exits the process with status 1', async () => {
  const exit = spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  const error = spyOn(console, 'error').mockImplementation(() => {})
  spies.push(exit, error)
  startAdapter(new Error('stream refused'))
  await waitFor(() => exit.mock.calls.length > 0, 'process exit')

  expect(exit).toHaveBeenCalledWith(1)
  expect(error.mock.calls.some(call => String(call[0]).includes('Fatal') && String(call[1]).includes('stream refused'))).toBe(true)
})


function bindOpenSession() {
  runtime.sessionStore.set(chatId, 'sess-1', root)
  spies.push(spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true))
}

test('status reports project, branch, model, runtime state and task counts of the restored session', async () => {
  await openChat()
  bindOpenSession()
  await runtime.handleServerMessage(chatId, { type: 'system_notification', subtype: 'init', data: { model: 'claude-fixture' } })
  override = call => {
    if (call.path === '/api/sessions/sess-1/git-info') return Response.json({ branch: 'main', repoName: 'demo', workDir: root, changedFiles: 0 })
    if (call.path === '/api/tasks/lists/sess-1') {
      return Response.json({ tasks: [
        { id: '1', subject: 'a', status: 'pending' }, { id: '2', subject: 'b', status: 'in_progress' }, { id: '3', subject: 'c', status: 'completed' },
      ] })
    }
    return undefined
  }
  await runtime.handleRobotMessage(dmMessage('/status') as any)

  const text = webhookTexts().at(-1)!
  expect(text).toContain('项目: demo (main)')
  expect(text).toContain('模型: claude-fixture')
  expect(text).toContain('任务: 总计 3 · 进行中 1 · 待处理 1 · 已完成 1')
})

test('status still answers with the directory name when git and task lookups fail', async () => {
  await openChat()
  bindOpenSession()
  override = call => call.path.startsWith('/api/') && call.path !== '/api/sessions/power-activity-lease'
    ? new Response('{}', { status: 500 })
    : undefined
  await runtime.handleRobotMessage(dmMessage('状态') as any)

  const text = webhookTexts().at(-1)!
  expect(text).toContain(`项目: ${basename(root)}`)
  expect(text).not.toContain('任务:')
})

test('stop, clear and status without a bound session say there is no active session and send nothing to the bridge', async () => {
  await openChat()
  const stop = spyOn(runtime.bridge, 'sendStopGeneration').mockReturnValue(true)
  const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
  spies.push(stop, send)
  for (const command of ['/stop', '/clear', '/status']) {
    await runtime.handleRobotMessage(dmMessage(command) as any)
    expect(webhookTexts().at(-1)).toContain('当前没有活动会话')
  }

  expect(stop).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

test('clear drops pending approvals and sends /clear, or reports when the connection is gone', async () => {
  await openChat()
  const peer = new EventEmitter()
  Object.assign(peer, {
    readyState: 1,
    close() {},
    send(raw: string) {
      const { clearRequestId } = JSON.parse(raw)
      peer.emit('message', JSON.stringify({ type: 'system_notification', subtype: 'session_cleared', clearRequestId }))
    },
  })
  const transport = spyOn(sockets as unknown as { default: () => typeof peer }, 'default').mockImplementation(() => peer)
  spies.push(Object.assign(transport, { OPEN: 1, CLOSED: 3 }))
  runtime.sessionStore.set(chatId, 'sess-1', root)
  runtime.bridge.connectSession(chatId, 'sess-1')
  peer.emit('message', JSON.stringify({ type: 'connected', sessionId: 'sess-1', clearReceipts: true }))
  await requestPermission('req-clear')
  const send = spyOn(runtime.bridge, 'sendUserMessage')
  spies.push(send)
  await runtime.handleRobotMessage(dmMessage('/clear') as any)

  expect(send).toHaveBeenCalledWith(chatId, '/clear')
  expect(runtime.getRuntimeState(chatId)).toMatchObject({ state: 'thinking', pendingPermissionCount: 0 })
  expect(webhookTexts().at(-1)).toContain('已清空')

  send.mockReturnValue(false)
  await runtime.handleRobotMessage(dmMessage('清空') as any)
  expect(webhookTexts().at(-1)).toContain('无法发送 /clear')
})

const pictureMessage = () => dmMessage('', { msgtype: 'picture', text: undefined, content: { downloadCode: 'dl-1' } })

test('a stalled DingTalk token body does not block the next message', async () => {
  const previous = readLegacyProductEnv('IM_CARD_REQUEST_TIMEOUT_MS')
  process.env.ECHOFLOW_IM_CARD_REQUEST_TIMEOUT_MS = '30'
  let cancelled = false
  let watchdog: ReturnType<typeof setTimeout> | undefined
  try {
    override = call => {
      if (call.path !== '/v1.0/oauth2/accessToken') return
      return new Response(new ReadableStream({
        start(controller) { watchdog = setTimeout(() => controller.close(), 300) },
        cancel() { cancelled = true; clearTimeout(watchdog) },
      }))
    }
    await runtime.handleRobotMessage(dmMessage('/help') as any).catch(() => {})
    expect(cancelled).toBe(true)
    override = null
    await runtime.handleRobotMessage(dmMessage('/help') as any)
    expect(webhookTexts().at(-1)).toContain('/sessions')
  } finally {
    clearTimeout(watchdog)
    if (previous === undefined) deleteEnvWithLegacy(process.env, 'IM_CARD_REQUEST_TIMEOUT_MS')
    else process.env.ECHOFLOW_IM_CARD_REQUEST_TIMEOUT_MS = previous
  }
})

test('a picture message is downloaded through the download code and forwarded as a base64 image attachment', async () => {
  await openChat()
  bindOpenSession()
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
  override = call => {
    if (call.path === '/v1.0/robot/messageFiles/download') return Response.json({ downloadUrl: `${mediaOrigin}/pic.png` })
    if (call.origin === mediaOrigin) return new Response(bytes, { headers: { 'content-type': 'image/png' } })
    return undefined
  }
  const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
  spies.push(send)
  await runtime.handleRobotMessage(pictureMessage() as any)

  const download = calls.find(call => call.path === '/v1.0/robot/messageFiles/download')!
  expect(download.token).toBe('fixture-access-token')
  expect(download.body).toEqual({ downloadCode: 'dl-1', robotCode: 'fixture-client' })
  expect(send).toHaveBeenCalledWith(chatId, '(用户发送了附件)', [
    { type: 'image', name: expect.stringMatching(/\.png$/), data: bytes.toString('base64'), mimeType: 'image/png' },
  ])
})

test('DingTalk reports an unsupported image once without forwarding it to the session', async () => {
  await openChat()
  bindOpenSession()
  override = call => call.origin === mediaOrigin
    ? new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })
    : undefined
  const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
  spies.push(send)
  await runtime.handleRobotMessage(dmMessage('', {
    msgtype: 'picture', content: { pictureUrl: `${mediaOrigin}/drawing.svg` },
  }))

  expect(webhookTexts()).toEqual(['📎 暂不支持此图片格式(image/svg+xml)'])
  expect(send).not.toHaveBeenCalled()
})

test('a picture that cannot be downloaded is reported and nothing is sent to the session', async () => {
  await openChat()
  bindOpenSession()
  override = call => call.path === '/v1.0/robot/messageFiles/download' ? new Response('{}', { status: 500 }) : undefined
  const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
  spies.push(send)
  await runtime.handleRobotMessage(pictureMessage() as any)

  expect(webhookTexts().at(-1)).toContain('附件下载失败')
  expect(send).not.toHaveBeenCalled()
})
