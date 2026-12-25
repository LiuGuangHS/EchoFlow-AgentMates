import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StandaloneIm } from './standaloneIm.js'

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
    const cancelled = new AbortController()
    const pending = host.request('restart', cancelled.signal)
    await expect(host.request('restart', signal)).rejects.toThrow('in progress')
    cancelled.abort()
    await expect(pending).rejects.toThrow()
    expect((await host.request('status', signal)).states).toEqual({})
    rejected = false
    await host.request('start', signal)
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
