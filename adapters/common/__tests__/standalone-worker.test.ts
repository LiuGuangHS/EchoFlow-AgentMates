import { afterAll, afterEach, beforeAll, expect, mock, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import * as threads from 'node:worker_threads'
import { reportChannelState } from '../channel-state.js'
import { AdapterMigrationLifecycle, adapterMigrationLifecycle } from '../migration-lifecycle.js'

const originalThreads = { ...threads }
const originalServer = process.env.ADAPTER_SERVER_URL
const output = {
  log: console.log, warn: console.warn, info: console.info,
  debug: console.debug, error: console.error,
}
const launches: Array<{ platform: string; url?: string }> = []
const runtimes = Object.entries({
  telegram: 'startTelegramAdapter',
  feishu: 'startFeishuAdapter',
  wechat: 'startWeChatAdapter',
  whatsapp: 'startWhatsAppAdapter',
  dingtalk: 'startDingTalkAdapter',
  qq: null,
  slack: null,
  wecom: null,
}).map(([platform, entry]) => {
  const path = require.resolve(`../../${platform}/runtime.ts`)
  return { platform, entry, path, cached: require.cache[path] }
})

beforeAll(() => {
  for (const { platform, entry, path } of runtimes) {
    // The last three adapters start at import time. Keep every SDK offline.
    delete require.cache[path]
    mock.module(path, () => {
      const connect = () => {
        launches.push({ platform, url: process.env.ADAPTER_SERVER_URL })
        console.info('fixture account connected')
        reportChannelState('online')
      }
      if (!entry) {
        connect()
        return {}
      }
      if (platform !== 'whatsapp') return { [entry]: connect }
      // The worker must await asynchronous account startup.
      return { [entry]: () => Bun.sleep(1).then(connect) }
    })
  }
})

afterAll(() => {
  // Bun caches both module mocks and the evaluated runtime in shared test runs.
  Bun.plugin.clearAll()
  for (const { path, cached } of runtimes) {
    delete require.cache[path]
    if (cached) require.cache[path] = cached
  }
})

afterEach(() => {
  mock.module('node:worker_threads', () => originalThreads)
  Object.assign(console, output)
  if (originalServer === undefined) delete process.env.ADAPTER_SERVER_URL
  else process.env.ADAPTER_SERVER_URL = originalServer
  launches.length = 0
})

function workerHost(platform?: string) {
  const serverUrl = `ws://127.0.0.1:1/${platform}`
  const messages: unknown[] = []
  const port = Object.assign(new EventEmitter(), {
    postMessage(status: unknown) { messages.push(status) },
  })
  mock.module('node:worker_threads', () => ({
    ...originalThreads, parentPort: port, workerData: { platform, serverUrl },
  }))
  const lifecycle = new AdapterMigrationLifecycle()
  const drain = spyOn(adapterMigrationLifecycle, 'quiesce').mockImplementation(() => lifecycle.quiesce())
  const exited = Promise.withResolvers<void>()
  const exit = spyOn(process, 'exit').mockImplementation((() => exited.resolve()) as never)
  const log = spyOn(console, 'info').mockImplementation(() => {})
  // Give each simulated worker its own evaluation of the actual entrypoint.
  const start = (name = platform) => import(`../standalone-worker.ts?worker=${name}`)
  const stop = () => port.emit('message', 'stop')
  async function dispose() {
    stop()
    await lifecycle.quiesce().catch(() => {})
    log.mockRestore()
    exit.mockRestore()
    drain.mockRestore()
  }
  return { serverUrl, messages, lifecycle, drain, exit, exited: exited.promise, log, start, stop, dispose }
}

test('rejects direct startup outside a worker before opening a channel', async () => {
  await expect(import('../standalone-worker.js')).rejects.toThrow('Missing adapter host')
  expect(launches).toEqual([])
})

for (const platform of [undefined, 'unknown']) {
  test(`refuses a worker with platform ${platform} without connecting a fallback account`, async () => {
    const host = workerHost(platform)
    try {
      await expect(host.start())
        .rejects.toThrow(platform ? 'Unsupported adapter' : 'Missing adapter host')
      expect(launches).toEqual([])
      expect(host.messages).toEqual([])
    } finally {
      await host.dispose()
    }
  })
}

for (const { platform } of runtimes) {
  test(`standalone ${platform} forwards channel changes and waits for pending writes before exit`, async () => {
    const host = workerHost(platform)
    const shutdown = Promise.withResolvers<void>()
    const write = Promise.withResolvers<void>()
    host.lifecycle.track(write.promise)
    host.lifecycle.registerShutdown(() => {
      reportChannelState('offline')
      shutdown.resolve()
    })
    try {
      await host.start()
      expect(launches).toEqual([{ platform, url: host.serverUrl }])
      expect(host.log).not.toHaveBeenCalled()
      expect(host.messages).toEqual([{ state: 'online' }])
      reportChannelState('reconnecting', { state: 'reconnecting', issue: 'network', receivedAt: 42 })

      host.stop()
      expect(host.lifecycle.signal.aborted).toBe(true)
      await shutdown.promise
      host.stop()
      reportChannelState('online')
      expect(host.messages).toEqual([
        { state: 'online' },
        { state: 'reconnecting', issue: 'network', receivedAt: 42 },
      ])
      expect(host.drain).toHaveBeenCalledTimes(1)
      expect(host.exit).not.toHaveBeenCalled()
      write.resolve()
      await host.exited
      expect(host.exit.mock.calls).toEqual([[0]])
    } finally {
      write.resolve()
      await host.dispose()
    }
  })
}

test('a failed account write during shutdown reports an unsuccessful exit', async () => {
  const host = workerHost('whatsapp')
  const write = Promise.withResolvers<void>()
  host.lifecycle.track(write.promise)
  try {
    await host.start('write-failed')
    expect(host.messages).toEqual([{ state: 'online' }])
    host.stop()
    write.reject(new Error('Unable to save credentials'))
    await host.exited
    expect(host.exit.mock.calls).toEqual([[1]])
  } finally {
    write.resolve()
    await host.dispose()
  }
})
