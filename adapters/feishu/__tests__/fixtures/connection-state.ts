import assert from 'node:assert/strict'
import * as Lark from '@larksuiteoapi/node-sdk'
import WebSocket from 'ws'
import { observeChannel } from '../../../common/channel-state.js'
import { adapterMigrationLifecycle } from '../../../common/migration-lifecycle.js'

const scenario = process.argv[2]
const states: string[] = []
const release = observeChannel(status => states.push(status.state))
const config = Promise.withResolvers<void>()
const upgrade = Promise.withResolvers<void>()
const retryUpgrade = Promise.withResolvers<void>()
const rejectedHandshakes: Record<string, number[]> = {
  reconnect: [1],
  unlimited: [1, 2],
  'stale-socket': [3],
}
const failedRequests: Record<string, number[]> = {
  reconnect: [3, 5, 6],
  unlimited: [2, 3],
  'stale-socket': [2, 5],
}
let requests = 0
let handshakes = 0
let closed = 0
let discoverySignal: AbortSignal | undefined
let disconnect: (() => void) | undefined
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request, current) {
    handshakes++
    if (handshakes === 1) await upgrade.promise
    if (scenario === 'cancel-reconnect' && handshakes === 2) await retryUpgrade.promise
    if (rejectedHandshakes[scenario]?.includes(handshakes)) return new Response('denied', { status: 403 })
    if (!current.upgrade(request)) return new Response('expected upgrade', { status: 400 })
  },
  websocket: {
    open(socket) { disconnect = () => socket.close() },
    message() {},
    close() { closed++ },
  },
})

Lark.Client.prototype.request = (async () => ({ code: 0, bot: { open_id: 'fixture-bot' } })) as typeof Lark.Client.prototype.request
Lark.defaultHttpInstance.request = (async (options: Lark.HttpRequestOptions<unknown> & { signal?: AbortSignal }) => {
  assert.equal(options.url, 'https://open.feishu.cn/callback/ws/endpoint')
  assert.equal(options.method, 'post')
  assert.deepEqual(options.data, { AppID: 'cli_0000000000000000', AppSecret: 'fixture-secret' })
  discoverySignal = options.signal
  requests++
  if (requests === 1) await config.promise
  if (scenario === 'fatal-config') return { code: 514, msg: 'fixture rejected', data: {} }
  if (failedRequests[scenario]?.includes(requests)) throw new Error('fixture endpoint unavailable')
  return { code: 0, data: {
    URL: 'ws://127.0.0.1:' + server.port + '/?service_id=1&device_id=fixture',
    ClientConfig: { PingInterval: 60, ReconnectCount: scenario === 'unlimited' ? -1 : 2, ReconnectNonce: 0, ReconnectInterval: 0.01 },
  } }
}) as typeof Lark.defaultHttpInstance.request

const send = WebSocket.prototype.send
let activeSocket: WebSocket
if (scenario === 'stale-socket') {
  WebSocket.prototype.send = function (...args: unknown[]) {
    activeSocket = this
    return Reflect.apply(send, this, args)
  }
}

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return
    await Bun.sleep(5)
  }
  assert.fail(JSON.stringify({ states, requests, handshakes, closed }))
}

async function verifyShutdown() {
  if (scenario === 'cancel-online' || scenario === 'cancel-reconnect') {
    upgrade.resolve()
    await until(() => states.at(-1) === 'online')
  }
  if (scenario === 'cancel-reconnect') {
    disconnect!()
    await until(() => handshakes === 2)
    assert.deepEqual(states, ['connecting', 'online', 'reconnecting'])
  }
  await adapterMigrationLifecycle.quiesce()
  assert.equal(discoverySignal?.aborted, true)
  config.resolve()
  upgrade.resolve()
  retryUpgrade.resolve()
  const expectedRequests = scenario === 'cancel-reconnect' ? 2 : 1
  const expectedSockets = scenario === 'cancel-config' ? 0 : expectedRequests
  await until(() => closed === expectedSockets)
  await Bun.sleep(35)
  assert.equal(requests, expectedRequests)
  assert.equal(handshakes, expectedSockets)
  if (scenario === 'cancel-reconnect') assert.deepEqual(states, ['connecting', 'online', 'reconnecting', 'offline'])
  else if (scenario === 'cancel-online') assert.deepEqual(states, ['connecting', 'online', 'offline'])
  else assert.deepEqual(states, ['connecting', 'offline'])
}

async function verifyReconnect() {
  upgrade.resolve()
  await until(() => states.at(-1) === 'online')
  if (scenario === 'unlimited') {
    assert.equal(requests, 5)
    assert.equal(handshakes, 3)
    assert.deepEqual(states, ['connecting', 'reconnecting', 'online'])
    return
  }
  if (scenario === 'stale-socket') {
    const first = activeSocket
    disconnect!()
    await until(() => requests === 3 && states.at(-1) === 'online')
    assert.notEqual(activeSocket, first)
    assert.equal(first.readyState, WebSocket.CLOSED)
    assert.equal(activeSocket.readyState, WebSocket.OPEN)
    first.emit('error', new Error('late error'))
    assert.deepEqual(states, ['connecting', 'online', 'reconnecting', 'online'])
    activeSocket.emit('error', new Error('disconnected'))
    disconnect!()
    await until(() => states.at(-1) === 'offline')
    assert.equal(requests, 5)
    assert.equal(handshakes, 3)
    assert.deepEqual(states.slice(4), ['reconnecting', 'offline'])
    return
  }
  assert.deepEqual(states, ['connecting', 'reconnecting', 'online'])
  assert.equal(handshakes, 2)
  disconnect!()
  await until(() => requests === 4 && states.at(-1) === 'online')
  assert.deepEqual(states, ['connecting', 'reconnecting', 'online', 'reconnecting', 'online'])
  disconnect!()
  await until(() => states.at(-1) === 'offline')
  assert.equal(requests, 6)
  assert.deepEqual(states.slice(5), ['reconnecting', 'offline'])
}

try {
  process.argv.push('--feishu')
  await import('../../index.js')
  if (scenario !== 'invalid-app-id') {
    await until(() => requests === 1)
    assert.equal(discoverySignal?.aborted, false)
    assert.deepEqual(states, ['connecting'])
    if (scenario !== 'cancel-config') config.resolve()
  }
  if (scenario === 'invalid-app-id' || scenario === 'fatal-config') {
    await until(() => states.at(-1) === 'offline')
    await adapterMigrationLifecycle.quiesce()
    assert.deepEqual(states, ['connecting', 'offline'])
    assert.equal(requests, scenario === 'invalid-app-id' ? 0 : 1)
    assert.equal(handshakes, 0)
  } else {
    if (scenario !== 'cancel-config') {
      await until(() => handshakes === 1)
      assert.deepEqual(states, ['connecting'])
    }
    if (scenario.startsWith('cancel-')) await verifyShutdown()
    else await verifyReconnect()
  }
  console.log('verified ' + scenario)
} finally {
  release()
  config.resolve()
  upgrade.resolve()
  retryUpgrade.resolve()
  WebSocket.prototype.send = send
  await adapterMigrationLifecycle.quiesce()
  await server.stop(true)
}
process.exit(0)
