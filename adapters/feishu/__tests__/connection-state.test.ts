import { expect, mock, test } from 'bun:test'
import type { WSClient } from '@larksuiteoapi/node-sdk'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { observeChannel } from '../../common/channel-state.js'
import { AdapterMigrationLifecycle } from '../../common/migration-lifecycle.js'
import { observeFeishuConnection } from '../connection-state.js'

function socket(readyState = 1) {
  return Object.assign(new EventEmitter(), { OPEN: 1, readyState })
}

function connection(reconnectCount: number) {
  const lifecycle = new AdapterMigrationLifecycle()
  const states: string[] = []
  const online = mock(() => {})
  const config = mock(async () => true)
  const handshake = mock(async () => true)
  const client = {
    socket: socket(),
    autoReconnect: true,
    pullConnectConfig: config,
    connect: handshake,
    wsConfig: {
      getWSInstance: () => client.socket,
      getWS: () => reconnectCount,
      updateWs: ({ autoReconnect }: { autoReconnect: boolean }) => { client.autoReconnect = autoReconnect },
    },
    close({ force }: { force: boolean }) {
      if (force) this.socket.readyState = 3
    },
  }
  const stop = observeFeishuConnection(client as unknown as WSClient, lifecycle.signal, online)
  lifecycle.registerShutdown(stop)
  const release = observeChannel(status => states.push(status.state))
  const dispose = () => lifecycle.quiesce().finally(release)
  return { client, config, handshake, states, online, lifecycle, dispose }
}

test('Feishu stays reconnecting during an unlimited outage until a live socket opens', async () => {
  const { client, config, states, online, dispose } = connection(-1)
  try {
    config.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    expect(await client.pullConnectConfig()).toBe(false)
    expect(await client.pullConnectConfig()).toBe(false)
    expect(await client.pullConnectConfig()).toBe(true)
    client.socket = socket(3)
    expect(await client.connect()).toBe(false)
    expect(states).toEqual(['reconnecting'])
    expect(online).not.toHaveBeenCalled()
    client.socket = socket()
    expect(await client.connect()).toBe(true)
    expect(states).toEqual(['reconnecting', 'online'])
    expect(online).toHaveBeenCalledTimes(1)
  } finally { await dispose() }
})

test('Feishu ignores a stale socket error and counts failed retries only for the current outage', async () => {
  const { client, config, handshake, states, online, lifecycle, dispose } = connection(2)
  try {
    const first = client.socket
    expect(await client.connect()).toBe(true)
    first.emit('close')
    config.mockResolvedValueOnce(false)
    expect(await client.pullConnectConfig()).toBe(false)
    client.socket = socket()
    expect(await client.connect()).toBe(true)
    first.emit('error', new Error('late error'))
    expect(states).toEqual(['online', 'reconnecting', 'online'])

    client.socket.emit('error', new Error('disconnected'))
    client.socket.emit('close')
    handshake.mockResolvedValueOnce(false)
    expect(await client.connect()).toBe(false)
    expect(states.at(-1)).toBe('reconnecting')
    config.mockResolvedValueOnce(false)
    expect(await client.pullConnectConfig()).toBe(false)
    expect(states).toEqual(['online', 'reconnecting', 'online', 'reconnecting', 'offline'])
    await lifecycle.quiesce()
    expect(states.filter(state => state === 'offline')).toHaveLength(1)
    expect(online).toHaveBeenCalledTimes(2)
  } finally { await dispose() }
})

test('Feishu closes a reconnect that finishes after shutdown without announcing it or retrying', async () => {
  const { client, config, handshake, states, online, lifecycle, dispose } = connection(2)
  const upgrade = Promise.withResolvers<boolean>()
  try {
    expect(await client.connect()).toBe(true)
    client.socket.emit('close')
    expect(await client.pullConnectConfig()).toBe(true)
    handshake.mockReturnValueOnce(upgrade.promise)
    const reconnecting = client.connect()
    await lifecycle.quiesce()
    expect(client.autoReconnect).toBe(false)
    client.socket = socket()
    upgrade.resolve(true)
    expect(await reconnecting).toBe(false)
    expect(client.socket.readyState).toBe(3)
    expect(await client.pullConnectConfig()).toBe(false)
    expect(await client.connect()).toBe(false)
    expect(config).toHaveBeenCalledTimes(1)
    expect(handshake).toHaveBeenCalledTimes(2)
    expect(states).toEqual(['online', 'reconnecting', 'offline'])
    expect(online).toHaveBeenCalledTimes(1)
  } finally {
    upgrade.resolve(false)
    await dispose()
  }
})

for (const scenario of ['reconnect', 'cancel-online', 'cancel-handshake', 'cancel-config']) {
  test('Feishu entrypoint reports socket state: ' + scenario, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feishu-state-'))
    try {
      const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'fixtures/connection-state.ts'), scenario], {
        env: {
          HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, '.claude'), TMPDIR: root,
          FEISHU_APP_ID: 'fixture-app', FEISHU_APP_SECRET: 'fixture-secret', NODE_ENV: 'test',
        },
        stdout: 'pipe', stderr: 'pipe', timeout: 8000, killSignal: 'SIGKILL',
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ])
      expect({ code, diagnostics: code === 0 ? '' : stdout + stderr }).toEqual({ code: 0, diagnostics: '' })
      expect(stdout).toContain('verified ' + scenario)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 10000)
}
