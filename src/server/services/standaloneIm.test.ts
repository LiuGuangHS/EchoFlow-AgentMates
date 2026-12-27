import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { Worker } from 'node:worker_threads'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StandaloneIm } from './standaloneIm.js'

function channels() {
  const configured: Array<'wechat' | 'slack'> = ['wechat', 'slack']
  const launched: string[] = []
  const stopped: string[] = []
  const workers = new Map<string, EventEmitter>()
  const blocked = new Set<string>()
  const failing = new Set<string>()
  const host = new StandaloneIm('ws://fixture', () => configured, platform => {
    launched.push(platform)
    if (failing.has(platform)) throw new Error('launch failed')
    const worker = new EventEmitter()
    workers.set(platform, worker)
    return Object.assign(worker, {
      postMessage: () => {
        stopped.push(platform)
        if (!blocked.has(platform)) queueMicrotask(() => worker.emit('exit'))
      },
      terminate: async () => { throw new Error('unconfirmed') },
    }) as unknown as Worker
  }, 10)
  const signal = new AbortController().signal
  return { host, signal, configured, launched, stopped, workers, blocked, failing }
}

test('reconnect drains only the requested worker, ignores old events and preserves selection semantics', async () => {
  const { host, signal, workers, launched, stopped } = channels()
  try {
    await host.request('start', signal)
    const wechat = workers.get('wechat')!
    const slack = workers.get('slack')!
    wechat.emit('message', { state: 'expired' })
    slack.emit('message', { state: 'online' })
    const pending = host.request('reconnect', signal, 'wechat')
    const busy = host.request('status', signal)
    const duplicate = host.request('reconnect', signal, 'wechat')
    const competing = host.request('select', signal, ['slack'])
    await expect(duplicate).rejects.toThrow('in progress')
    await expect(competing).rejects.toThrow('in progress')
    expect((await busy).busy).toBe(true)
    expect(await pending).toMatchObject({ running: ['slack'], states: { wechat: 'connecting', slack: 'online' } })
    expect(launched).toEqual(['wechat', 'slack', 'wechat'])
    expect(stopped).toEqual(['wechat'])
    expect(workers.get('slack')).toBe(slack)
    wechat.emit('message', { state: 'online' })
    wechat.emit('error', new Error('late'))
    wechat.emit('exit')
    expect((await host.request('status', signal)).states.wechat).toBe('connecting')
    workers.get('wechat')!.emit('message', { state: 'online' })
    expect((await host.request('status', signal)).running).toContain('wechat')
    expect((await host.request('select', signal, ['slack'])).states).toEqual({ slack: 'connecting' })
    expect(stopped).toEqual(['wechat', 'slack', 'wechat'])
  } finally { await host.close() }
})

test('reconnect isolates failures, waits for confirmed exit and rechecks configuration', async () => {
  const { host, signal, workers, configured, launched, stopped, blocked, failing } = channels()
  try {
    await host.request('start', signal)
    const wechat = workers.get('wechat')!
    workers.get('slack')!.emit('exit')
    blocked.add('wechat')
    await expect(host.request('reconnect', signal, 'wechat')).rejects.toThrow('unconfirmed')
    expect(launched).toEqual(['wechat', 'slack'])
    expect(stopped).toEqual(['wechat'])
    wechat.emit('exit')
    blocked.clear()
    failing.add('wechat')
    await expect(host.request('reconnect', signal, 'wechat')).rejects.toThrow()
    expect((await host.request('status', signal)).states).toEqual({ wechat: 'offline', slack: 'offline' })
    failing.clear()
    const restored = await host.request('reconnect', signal, 'wechat')
    expect(restored.states).toEqual({ wechat: 'connecting', slack: 'offline' })
    const pending = host.request('reconnect', signal, 'wechat')
    configured.shift()
    await expect(pending).rejects.toThrow('unavailable')
    expect(launched).toEqual(['wechat', 'slack', 'wechat', 'wechat'])
    expect(stopped).toEqual(['wechat', 'wechat'])
  } finally { await host.close() }
})

test('a configured but stopped channel also holds the reconnect lock and checks cancellation before launch', async () => {
  const { host, signal, launched, stopped } = channels()
  try {
    const controller = new AbortController()
    const cancelled = host.request('reconnect', controller.signal, 'wechat')
    controller.abort()
    await expect(cancelled).rejects.toThrow()
    expect(launched).toEqual([])
    const first = host.request('reconnect', signal, 'wechat')
    await expect(host.request('reconnect', signal, 'wechat')).rejects.toThrow('in progress')
    expect((await first).states).toEqual({ wechat: 'connecting' })
    expect(launched).toEqual(['wechat'])
    expect(stopped).toEqual([])
  } finally { await host.close() }
})

test('closing or cancelling during reconnect prevents a replacement', async () => {
  const { host, signal, launched, stopped } = channels()
  try {
    await host.request('start', signal)
    const controller = new AbortController()
    const cancelled = host.request('reconnect', controller.signal, 'wechat')
    controller.abort()
    await expect(cancelled).rejects.toThrow()
    expect(stopped).toEqual(['wechat'])
    const pending = host.request('reconnect', signal, 'slack')
    const closed = host.close()
    await expect(pending).rejects.toThrow('closed')
    await closed
    expect(launched).toEqual(['wechat', 'slack'])
    expect(stopped).toEqual(['wechat', 'slack'])
  } finally { await host.close() }
})

test('an unconfirmed stop blocks replacement until an explicit retry observes exit', async () => {
  const workers: EventEmitter[] = []
  let stops = 0
  const host = new StandaloneIm('ws://fixture', () => ['wechat'], () => {
    const worker = new EventEmitter()
    workers.push(worker)
    return Object.assign(worker, {
      postMessage: () => {
        if (++stops > 1) queueMicrotask(() => worker.emit('exit'))
      },
      terminate: async () => { throw new Error('unconfirmed') },
    }) as unknown as Worker
  }, 5)
  const signal = new AbortController().signal
  try {
    await host.request('start', signal)
    await expect(host.request('select', signal, ['wechat'])).rejects.toThrow('unconfirmed')
    await expect(host.request('start', signal)).rejects.toThrow()
    expect(workers).toHaveLength(1)
    await host.request('select', signal, ['wechat'])
    expect(stops).toBe(2)
    expect(workers).toHaveLength(2)
  } finally {
    for (const worker of workers) worker.emit('exit')
    await host.close()
  }
})

test('standalone IM reports real adapter connection changes and drains before reconnect', async () => {
  const home = await mkdtemp(join(tmpdir(), 'standalone-im-'))
  let rejected = false
  let polls = 0
  const loopback = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch() {
      polls++
      await Bun.sleep(40)
      return Response.json({ ret: rejected ? -14 : 0, msgs: [] })
    },
  })
  const env = {
    HOME: home, CLAUDE_CONFIG_DIR: home, WECHAT_ACCOUNT_ID: 'fixture-account',
    WECHAT_BOT_TOKEN: 'fixture-token', WECHAT_BASE_URL: loopback.url.origin,
  }
  const before = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const host = new StandaloneIm(loopback.url.origin.replace('http:', 'ws:'), () => ['wechat'])
  const signal = AbortSignal.timeout(12000)
  async function until(state: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const snapshot = await host.request('status', signal)
      if (snapshot.states.wechat === state) return snapshot
      await Bun.sleep(30)
    }
    throw new Error('Expected ' + state + ': ' + JSON.stringify(await host.request('status', signal)))
  }
  try {
    expect((await host.request('start', signal)).running).toEqual([])
    expect((await until('online')).running).toEqual(['wechat'])
    expect(polls).toBeGreaterThan(0)
    rejected = true
    expect((await until('expired')).running).toEqual([])
    rejected = false
    expect((await host.request('reconnect', signal, 'wechat')).states.wechat).toBe('connecting')
    expect((await until('online')).running).toEqual(['wechat'])
    const cancelled = new AbortController()
    const pending = host.request('restart', cancelled.signal)
    await expect(host.request('restart', signal)).rejects.toThrow('in progress')
    cancelled.abort()
    await expect(pending).rejects.toThrow()
    expect((await host.request('status', signal)).states).toEqual({})
    rejected = false
    await host.request('start', signal)
    expect((await until('online')).running).toEqual(['wechat'])
    const revoked = new AbortController()
    const selecting = host.request('select', revoked.signal, ['wechat'])
    revoked.abort()
    await expect(selecting).rejects.toThrow()
    expect((await host.request('status', signal)).states).toEqual({})
    await host.request('select', signal, ['wechat'])
    expect((await until('online')).running).toEqual(['wechat'])
    await host.request('stop', signal)
    const total = polls
    await Bun.sleep(120)
    expect(polls).toBe(total)
  } finally {
    await host.close()
    await loopback.stop(true)
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(home, { recursive: true, force: true })
  }
}, 20000)
