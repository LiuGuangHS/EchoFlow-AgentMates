import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { RemoteIO } from '../../cli/remoteIO.js'
import { EMPTY_USAGE } from '../../services/api/emptyUsage.js'
import * as cleanup from '../../utils/cleanupRegistry.js'
import * as config from '../../utils/config.js'
import { startServer } from '../serverRuntime.js'
import { conversationService } from '../services/conversationService.js'
import { H5AccessService } from '../services/h5AccessService.js'
import { localIndexCoordinator } from '../services/localIndex/coordinator.js'
import * as migrations from '../services/persistentStorageMigrations.js'
import * as grace from '../ws/disconnectGraceConfig.js'
import { handleWebSocket, type SessionConnection, type WebSocketData } from '../ws/handler.js'

const host = '127.0.0.1'
const port = 42315
const sessionId = crypto.randomUUID()
const sdkToken = crypto.randomUUID()
const route = `/sdk/${sessionId}?token=${sdkToken}`
const fixture = {
  NODE_ENV: 'test',
  SERVER_AUTH_REQUIRED: '1',
  ECHOFLOW_LOCAL_ACCESS_TOKEN: 'standalone-process',
  ECHOFLOW_DESKTOP_SERVER_URL: `http://${host}:${port}`,
  ECHOFLOW_SESSION_ID: sessionId,
  ECHOFLOW_SESSION_COLLABORATION_TOKEN: sdkToken,
  CLAUDE_CODE_ENVIRONMENT_RUNNER_VERSION: 'initial',
  CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'ordinary-ingress',
  CLAUDE_CODE_USE_CCR_V2: '0',
  CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2: '0',
  ANTHROPIC_API_KEY: 'fixture-model-key',
  no_proxy: host,
}
const previous = new Map<string, string | undefined>()
type Session = NonNullable<ReturnType<typeof conversationService['sessions']['get']>>
type SdkSession = Pick<Session,
  'sdkToken' | 'sdkSocket' | 'pendingOutbound' | 'outputCallbacks' | 'sdkMessages' | 'seenSdkMessageUuids'
>
const sessions: Map<string, SdkSession> = conversationService['sessions']

beforeEach(() => {
  for (const [key, value] of Object.entries(fixture)) {
    previous.set(key, process.env[key])
    process.env[key] = value
  }
  sessions.set(sessionId, {
    sdkToken, sdkSocket: null, pendingOutbound: [], outputCallbacks: [],
    sdkMessages: [], seenSdkMessageUuids: new Set<string>(),
  })
})

afterEach(() => {
  sessions.delete(sessionId)
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

// Capture the real request handler before binding a listener or starting workers.
function sdkRoute() {
  using configs = spyOn(config, 'enableConfigs').mockImplementation(() => {})
  using disconnect = spyOn(grace, 'refreshDisconnectGraceMs').mockResolvedValue(0)
  using serve = spyOn(Bun, 'serve').mockImplementation(() => { throw new Error('in-memory only') })
  expect(() => startServer(port, host)).toThrow('in-memory only')
  const handler = serve.mock.calls[0]![0].fetch!
  const upgrades: WebSocketData[] = []
  const endpoint: Pick<Bun.Server<WebSocketData>, 'requestIP' | 'upgrade'> = {
    requestIP: () => ({ address: host, family: 'IPv4', port: 50000 }),
    upgrade(_req, { data }) {
      upgrades.push(data)
      return true
    },
  }
  const listener = endpoint as Bun.Server<WebSocketData>

  async function request(url: string, headers: Record<string, string>) {
    using index = spyOn(localIndexCoordinator, 'start').mockResolvedValue(undefined)
    using storage = spyOn(migrations, 'ensurePersistentStorageUpgraded').mockResolvedValue({ migratedEntries: [], failures: [] })
    using settings = spyOn(H5AccessService.prototype, 'getSettings').mockResolvedValue({
      enabled: false, token: null, tokenPreview: null, allowedOrigins: [],
      publicBaseUrl: null, fixedPort: null, disconnectGraceSeconds: null,
    })
    using h5 = spyOn(H5AccessService.prototype, 'validateToken').mockResolvedValue(false)
    const req = new Request(url, { headers: { ...headers, Upgrade: 'websocket' } })
    const response = await handler.call(listener, req, listener)
    return response?.status
  }
  return { request, upgrades }
}

test('standalone CLI refreshes and rejoins the assigned SDK session without duplicating a turn', async () => {
  const { request, upgrades } = sdkRoute()
  const session = sessions.get(sessionId)!
  const input = {
    type: 'user', uuid: crypto.randomUUID(), session_id: '', parent_tool_use_id: null,
    message: { role: 'user', content: 'fixture' },
  }
  session.pendingOutbound.push(JSON.stringify(input) + '\n')
  const output: unknown[] = []
  session.outputCallbacks.push(message => output.push(message))
  const sockets: Socket[] = []
  const deliveries: string[] = []
  const writes: string[] = []
  class Socket extends EventTarget {
    peer!: SessionConnection
    constructor(readonly url: string, readonly options: { headers: Record<string, string> }) {
      super()
      sockets.push(this)
    }
    async open() {
      expect(await request(this.url.replace('ws:', 'http:'), this.options.headers)).toBeUndefined()
      const data = upgrades.at(-1)!
      expect(data).toMatchObject({ channel: 'sdk', sessionId, sdkToken, serverHost: host, serverPort: port })
      this.peer = {
        data,
        send: line => {
          deliveries.push(String(line))
          this.dispatchEvent(new MessageEvent('message', { data: line }))
          return 1
        },
        close: () => { throw new Error('Unexpected SDK rejection') },
      }
      handleWebSocket.open(this.peer)
      this.dispatchEvent(new Event('open'))
    }
    send(line: string) {
      writes.push(line)
      handleWebSocket.message(this.peer, line)
    }
    close() {}
  }

  using register = spyOn(cleanup, 'registerCleanup').mockReturnValue(() => {})
  const original = globalThis.WebSocket
  Object.assign(globalThis, { WebSocket: Socket })
  let io: RemoteIO | undefined
  try {
    io = new RemoteIO(`ws://${host}:${port}${route}`)
    const first = sockets[0]!
    await first.open()
    expect((await io.structuredInput.next()).value).toEqual(input)
    expect(session.pendingOutbound).toHaveLength(0)
    await io.write({
      type: 'result', subtype: 'success', session_id: sessionId, uuid: crypto.randomUUID(),
      duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, result: 'done',
      stop_reason: 'end_turn', total_cost_usd: 0, usage: EMPTY_USAGE, modelUsage: {}, permission_denials: [],
    })
    process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN = 'refreshed-ingress'
    process.env.CLAUDE_CODE_ENVIRONMENT_RUNNER_VERSION = 'refreshed'
    handleWebSocket.close(first.peer, 1011, 'fixture')
    first.dispatchEvent(Object.assign(new Event('close'), { code: 1011 }))
    await io['transport'].connect()
    const second = sockets[1]!
    expect(second.options.headers['x-environment-runner-version']).toBe('refreshed')
    await second.open()
    expect(upgrades).toHaveLength(2)
    expect(session.sdkSocket).toBe(second.peer)
    expect(deliveries).toEqual([JSON.stringify(input) + '\n'])
    expect(writes).toHaveLength(2)
    expect(writes[1]).toBe(writes[0])
    expect(output).toEqual([expect.objectContaining({ type: 'result', result: 'done' })])
    expect(session.sdkMessages).toEqual(output)
  } finally {
    globalThis.WebSocket = original
    io?.close()
  }
})

test('standalone SDK keeps the process bearer and live session assignment independent', async () => {
  const { request, upgrades } = sdkRoute()
  const base = fixture.ECHOFLOW_DESKTOP_SERVER_URL
  const headers = { Authorization: 'Bearer standalone-process' }
  for (const Authorization of ['', 'Bearer previous-process', 'Bearer fixture-model-key', 'Bearer standalone-process extra']) {
    expect(await request(base + route, { Authorization })).toBe(401)
  }
  for (const path of [
    `/sdk/other?token=${sdkToken}`, `/sdk/${sessionId}?token=expired`, `/sdk/${sessionId}`,
    route + '&token=another', route.replace('/sdk/', '/sdk/extra/'),
  ]) {
    expect(await request(base + path, headers)).toBe(401)
  }
  expect(await request(`http://${host}:${port + 1}${route}`, headers)).toBe(401)
  expect(await request(`http://127.0.1.1:${port}${route}`, headers)).toBe(401)
  expect(await request(base + route, { ...headers, Via: 'fixture' })).toBe(403)
  sessions.delete(sessionId)
  expect(await request(base + route, headers)).toBe(401)
  expect(upgrades).toHaveLength(0)
})

test('ordinary local SDK still upgrades before socket ownership checks when deployment auth is off', async () => {
  process.env.SERVER_AUTH_REQUIRED = '0'
  const { request, upgrades } = sdkRoute()
  expect(await request(fixture.ECHOFLOW_DESKTOP_SERVER_URL + route, {})).toBeUndefined()
  expect(upgrades).toHaveLength(1)
})
