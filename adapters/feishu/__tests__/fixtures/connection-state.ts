import assert from 'node:assert/strict'
import * as Lark from '@larksuiteoapi/node-sdk'
import { observeChannel } from '../../../common/channel-state.js'
import { adapterMigrationLifecycle } from '../../../common/migration-lifecycle.js'

const scenario = process.argv[2]
const states: string[] = []
const release = observeChannel(status => states.push(status.state))
const config = Promise.withResolvers<void>()
const upgrade = Promise.withResolvers<void>()
let requests = 0
let handshakes = 0
let closed = 0
let disconnect: (() => void) | undefined
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request, current) {
    handshakes++
    if (handshakes === 1) await upgrade.promise
    if (scenario === 'reconnect' && handshakes === 1) return new Response('denied', { status: 403 })
    if (!current.upgrade(request)) return new Response('expected upgrade', { status: 400 })
  },
  websocket: {
    open(socket) { disconnect = () => socket.close() },
    message() {},
    close() { closed++ },
  },
})

Lark.Client.prototype.request = (async () => ({ code: 0, bot: { open_id: 'fixture-bot' } })) as typeof Lark.Client.prototype.request
Lark.defaultHttpInstance.request = (async (options: Lark.HttpRequestOptions<unknown>) => {
  assert.ok(options.url?.endsWith('/callback/ws/endpoint'))
  requests++
  if (requests === 1) await config.promise
  if (requests === 3 || requests >= 5) throw new Error('fixture endpoint unavailable')
  return { code: 0, data: {
    URL: 'ws://127.0.0.1:' + server.port + '/?service_id=1&device_id=fixture',
    ClientConfig: { PingInterval: 60, ReconnectCount: 2, ReconnectNonce: 0, ReconnectInterval: 0.01 },
  } }
}) as typeof Lark.defaultHttpInstance.request

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return
    await Bun.sleep(5)
  }
  assert.fail(JSON.stringify({ states, requests, handshakes, closed }))
}

try {
  process.argv.push('--feishu')
  await import('../../index.js')
  await until(() => requests === 1)
  assert.deepEqual(states, ['connecting'])
  if (scenario !== 'cancel-config') {
    config.resolve()
    await until(() => handshakes === 1)
    assert.deepEqual(states, ['connecting'])
  }
  if (scenario === 'reconnect') {
    upgrade.resolve()
    await until(() => states.at(-1) === 'online')
    assert.deepEqual(states, ['connecting', 'reconnecting', 'online'])
    assert.equal(handshakes, 2)
    disconnect!()
    await until(() => requests === 4 && states.at(-1) === 'online')
    assert.deepEqual(states, ['connecting', 'reconnecting', 'online', 'reconnecting', 'online'])
    disconnect!()
    await until(() => states.at(-1) === 'offline')
    assert.equal(requests, 6)
    assert.deepEqual(states.slice(5), ['reconnecting', 'offline'])
  } else {
    if (scenario === 'cancel-online') {
      upgrade.resolve()
      await until(() => states.at(-1) === 'online')
    }
    await adapterMigrationLifecycle.quiesce()
    config.resolve()
    upgrade.resolve()
    if (scenario !== 'cancel-config') await until(() => closed === 1)
    await Bun.sleep(35)
    assert.equal(requests, 1)
    assert.equal(handshakes, scenario === 'cancel-config' ? 0 : 1)
    assert.deepEqual(states, scenario === 'cancel-online' ? ['connecting', 'online', 'offline'] : ['connecting', 'offline'])
  }
  console.log('verified ' + scenario)
} finally {
  release()
  config.resolve()
  upgrade.resolve()
  await adapterMigrationLifecycle.quiesce()
  await server.stop(true)
}
process.exit(0)
