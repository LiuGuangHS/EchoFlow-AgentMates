import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventDispatcher, type HttpInstance, LoggerLevel } from '@larksuiteoapi/node-sdk'
import { observeChannel } from '../../common/channel-state.js'
import { createFeishuConnection } from '../connection-state.js'

test('closing an established Feishu connection twice produces one offline transition and no reconnect', async () => {
  const states: string[] = []
  const ready = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const controller = new AbortController()
  const unexpected = async () => { throw new Error('Unexpected HTTP method in Feishu discovery') }
  let requests = 0
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request, current) {
      if (!current.upgrade(request)) return new Response('expected upgrade', { status: 400 })
    },
    websocket: { message() {}, close() { stopped.resolve() } },
  })
  const release = observeChannel(status => states.push(status.state))
  const connection = createFeishuConnection({
    appId: 'cli_0000000000000000', appSecret: 'fixture-secret', loggerLevel: LoggerLevel.fatal,
    httpInstance: {
      get: unexpected, delete: unexpected, head: unexpected, options: unexpected,
      post: unexpected, put: unexpected, patch: unexpected,
      request: (async () => {
        requests++
        return { code: 0, data: {
          URL: 'ws://127.0.0.1:' + server.port + '/?service_id=1&device_id=fixture',
          ClientConfig: { PingInterval: 60, ReconnectCount: 1, ReconnectNonce: 0, ReconnectInterval: 0.01 },
        } }
      }) as HttpInstance['request'],
    },
  }, controller.signal, ready.resolve)
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(() => deadline.reject(new Error('Feishu connection did not settle')), 3000)
  try {
    await Promise.race([
      Promise.all([connection.start(new EventDispatcher({ loggerLevel: LoggerLevel.fatal })), ready.promise]),
      deadline.promise,
    ])
    expect(states).toEqual(['online'])
    controller.abort()
    connection.close()
    connection.close()
    await Promise.race([stopped.promise, deadline.promise])
    await Bun.sleep(35)
    expect(states).toEqual(['online', 'offline'])
    expect(requests).toBe(1)
  } finally {
    clearTimeout(timer)
    controller.abort()
    connection.close()
    release()
    await server.stop(true)
  }
})

const scenarios = [
  ['unlimited', 'Feishu stays reconnecting during an unlimited outage until a live socket opens'],
  ['stale-socket', 'Feishu ignores a stale socket error and counts failed retries only for the current outage'],
  ['cancel-reconnect', 'Feishu closes a reconnect that finishes after shutdown without announcing it or retrying'],
  ...['reconnect', 'cancel-online', 'cancel-handshake', 'cancel-config', 'invalid-app-id', 'fatal-config']
    .map(scenario => [scenario, 'Feishu entrypoint reports socket state: ' + scenario]),
]

for (const [scenario, name] of scenarios) {
  test(name, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feishu-state-'))
    try {
      const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'fixtures/connection-state.ts'), scenario], {
        env: {
          HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, '.claude'), TMPDIR: root,
          FEISHU_APP_ID: scenario === 'invalid-app-id' ? 'fixture-app' : 'cli_0000000000000000',
          FEISHU_APP_SECRET: 'fixture-secret', NODE_ENV: 'test',
        },
        stdout: 'pipe', stderr: 'pipe', timeout: 8000, killSignal: 'SIGKILL',
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ])
      expect({ code, diagnostics: code === 0 ? '' : stdout + stderr }).toEqual({ code: 0, diagnostics: '' })
      const lines = stdout.split('\n')
      expect(lines).toContain('verified ' + scenario)
      const online = lines.filter(line => line === '[Feishu] Bot is running! (WebSocket connected)')
      if (scenario === 'reconnect' || scenario === 'stale-socket') expect(online).toHaveLength(2)
      else if (['unlimited', 'cancel-online', 'cancel-reconnect'].includes(scenario)) expect(online).toHaveLength(1)
      else expect(online).toHaveLength(0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 10000)
}
