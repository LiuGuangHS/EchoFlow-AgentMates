import { afterEach, describe, expect, it } from 'bun:test'
import { LEGACY_IM_OAUTH_SOURCES } from '../../../src/shared/brandCompatibility.js'
import {
  cancelWecomQrLogin,
  pollWecomQrLogin,
  resetWecomQrLoginsForTest,
  startWecomQrLogin,
} from '../qr-auth.js'

type Call = { url: URL; signal?: AbortSignal | null }

function fakeFetch(bodies: Array<Record<string, unknown> | Promise<Response>>, calls: Call[] = []) {
  let index = 0
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: new URL(String(input)), signal: init?.signal })
    const body = bodies[Math.min(index, bodies.length - 1)]
    index += 1
    if (body instanceof Promise) return body
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return { impl, calls }
}

const GENERATED = {
  data: { scode: 'scode-1', auth_url: 'https://work.weixin.qq.com/ai/qc/confirm?scode=scode-1' },
}

afterEach(() => {
  resetWecomQrLoginsForTest()
})

describe('startWecomQrLogin', () => {
  it('requests a code for this platform and returns the scannable URL', async () => {
    const { impl, calls } = fakeFetch([GENERATED])

    const started = await startWecomQrLogin({ fetchImpl: impl, sessionKey: 'k1' })

    expect(calls[0]!.url.pathname).toBe('/ai/qc/generate')
    expect(calls[0]!.url.searchParams.get('source')).toBe(LEGACY_IM_OAUTH_SOURCES.default)
    const platform = calls[0].url.searchParams.get('plat')
    if (platform === null) throw new Error('Missing WeCom plat parameter')
    expect(['1', '2', '3']).toContain(platform)
    expect(started.verificationUrl).toBe(GENERATED.data.auth_url)
    expect(started.expiresAt).toBeGreaterThan(Date.now())
  })

  it('reuses a fresh code instead of burning a new one', async () => {
    const { impl, calls } = fakeFetch([GENERATED])

    await startWecomQrLogin({ fetchImpl: impl, sessionKey: 'k1' })
    await startWecomQrLogin({ fetchImpl: impl, sessionKey: 'k1' })

    expect(calls).toHaveLength(1)
  })

  it('shares a pending request for the same key unless a rescan is forced', async () => {
    const { impl, calls } = fakeFetch([GENERATED])
    const start = () => startWecomQrLogin({ sessionKey: 'same', fetchImpl: impl })
    const [first, second] = await Promise.all([start(), start()])
    expect(second).toEqual(first)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.signal?.aborted).toBe(false)
  })

  it('forces a new code when the caller asks to rebind', async () => {
    const { impl, calls } = fakeFetch([GENERATED])

    await startWecomQrLogin({ fetchImpl: impl, sessionKey: 'k1' })
    await startWecomQrLogin({ fetchImpl: impl, sessionKey: 'k1', force: true })

    expect(calls).toHaveLength(2)
  })

  // The URL is rendered as a QR code, so anything off the console's own origin
  // must fail closed rather than be shown to the user.
  it.each([
    ['http://work.weixin.qq.com/ai/qc/confirm', 'plain http'],
    ['https://evil.example.com/ai/qc/confirm', 'foreign host'],
    ['https://user:pw@work.weixin.qq.com/x', 'embedded credentials'],
  ])('rejects an unsafe auth_url: %s (%s)', async (authUrl) => {
    const { impl } = fakeFetch([{ data: { scode: 's', auth_url: authUrl } }])

    await expect(startWecomQrLogin({ fetchImpl: impl })).rejects.toThrow(/invalid data/i)
  })

  it('rejects a response with no scan code', async () => {
    const { impl } = fakeFetch([{ data: { auth_url: GENERATED.data.auth_url } }])

    await expect(startWecomQrLogin({ fetchImpl: impl })).rejects.toThrow(/invalid data/i)
  })

  it('releases an HTTP error body and allows a fresh QR request under the same key', async () => {
    let released = 0
    const body = new ReadableStream({ cancel() { released++ } })
    const { impl, calls } = fakeFetch([Promise.resolve(new Response(body, { status: 503 })), GENERATED])
    const start = () => startWecomQrLogin({ sessionKey: 'retry-start', fetchImpl: impl })

    await expect(start()).rejects.toThrow('Enterprise WeChat QR service returned HTTP 503')
    expect(released).toBe(1)
    expect((await start()).verificationUrl).toBe(GENERATED.data.auth_url)
    expect(calls.map(call => call.url.pathname)).toEqual(['/ai/qc/generate', '/ai/qc/generate'])
  })
})

describe('pollWecomQrLogin', () => {
  async function started(pollBodies: Array<Record<string, unknown>>) {
    const { impl } = fakeFetch([GENERATED, ...pollBodies])
    const start = await startWecomQrLogin({ fetchImpl: impl, sessionKey: 'poll-key' })
    return { sessionKey: start.sessionKey, impl }
  }

  it('returns the bot credentials on success', async () => {
    const { sessionKey, impl } = await started([
      { data: { status: 'success', bot_info: { botid: 'bot-1', secret: 'secret-1' } } },
    ])

    expect(await pollWecomQrLogin({ sessionKey, fetchImpl: impl })).toEqual({
      connected: true,
      botId: 'bot-1',
      secret: 'secret-1',
    })
  })

  it('keeps the same scan available after an invalid poll body and saves only the successful retry', async () => {
    const sessionKey = 'retry-poll'
    const { impl, calls } = fakeFetch([
      GENERATED,
      Promise.resolve(new Response('not JSON')),
      { data: { status: 'success', bot_info: { botid: 'retry-bot', secret: 'fixture' } } },
    ])
    const saved: string[] = []
    const poll = () => pollWecomQrLogin({
      sessionKey, fetchImpl: impl, onSuccess: async result => { saved.push(result.botId) },
    })
    await startWecomQrLogin({ sessionKey, fetchImpl: impl })
    await expect(poll()).rejects.toThrow('Enterprise WeChat QR service returned a non-JSON response')
    expect(saved).toEqual([])
    expect(await poll()).toEqual({ connected: true, botId: 'retry-bot', secret: 'fixture' })
    expect(await poll()).toEqual({
      connected: false, status: 'not_started', message: '当前没有进行中的企业微信绑定，请重新生成二维码。',
    })
    expect(saved).toEqual(['retry-bot'])
    expect(calls.slice(1).map(call => call.url.searchParams.get('scode'))).toEqual(['scode-1', 'scode-1'])
  })

  it('retires a pending start on cancel and leaves the replacement available', async () => {
    const sessionKey = 'rescan'
    const pending = Promise.withResolvers<Response>()
    const first = startWecomQrLogin({ sessionKey, fetchImpl: fakeFetch([pending.promise]).impl })
    cancelWecomQrLogin(sessionKey)
    const { impl, calls } = fakeFetch([
      { data: { ...GENERATED.data, scode: 'replacement' } },
      { data: { status: 'scanned' } },
    ])
    const next = startWecomQrLogin({ sessionKey, fetchImpl: impl })
    const cancelled = first.catch(error => error)
    let released = false
    pending.resolve(new Response(new ReadableStream({ cancel() { released = true } })))
    expect(await cancelled).toMatchObject({ name: 'AbortError' })
    await next
    expect(await pollWecomQrLogin({ sessionKey, fetchImpl: impl })).toMatchObject({ status: 'waiting' })
    expect(released).toBe(true)
    expect(calls[1]!.url.searchParams.get('scode')).toBe('replacement')
  })

  it('ignores a stale terminal response during the next poll on a forced rescan', async () => {
    const { sessionKey } = await started([])
    const late = Promise.withResolvers<Response>()
    const previous = pollWecomQrLogin({ sessionKey, fetchImpl: fakeFetch([late.promise]).impl })
    const { impl } = fakeFetch([GENERATED])
    await startWecomQrLogin({ sessionKey, force: true, fetchImpl: impl })

    const pending = Promise.withResolvers<Response>()
    const current = pollWecomQrLogin({ sessionKey, fetchImpl: fakeFetch([pending.promise]).impl })
    late.resolve(Response.json({ data: { status: 'expired' } }))
    expect(await previous).toMatchObject({ connected: false, status: 'not_started' })
    pending.resolve(Response.json({ data: { status: 'success', bot_info: { botid: 'new', secret: 'fixture' } } }))
    expect(await current).toMatchObject({ connected: true, botId: 'new' })
  })

  it('issues a single poll for simultaneous callers and releases it without aborting success', async () => {
    const { sessionKey } = await started([])
    const { impl, calls } = fakeFetch([{ data: { status: 'success', bot_info: { botid: 'new', secret: 'fixture' } } }])
    const poll = () => pollWecomQrLogin({ sessionKey, fetchImpl: impl })
    const results = await Promise.all([poll(), poll()])
    expect(results).toMatchObject([{ connected: true, botId: 'new' }, { connected: false, status: 'waiting' }])
    cancelWecomQrLogin(sessionKey)
    expect(await poll()).toMatchObject({ connected: false, status: 'not_started' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.signal?.aborted).toBe(false)
  })

  it('treats a success with missing credentials as a failure', async () => {
    const { sessionKey, impl } = await started([{ data: { status: 'success', bot_info: {} } }])

    expect(await pollWecomQrLogin({ sessionKey, fetchImpl: impl })).toMatchObject({
      connected: false,
      status: 'failed',
    })
  })

  it('keeps waiting on an unknown intermediate status', async () => {
    const { sessionKey, impl } = await started([{ data: { status: 'scanned' } }])

    expect(await pollWecomQrLogin({ sessionKey, fetchImpl: impl })).toMatchObject({
      connected: false,
      status: 'waiting',
    })
  })

  it.each([
    ['expired', 'expired'],
    ['timeout', 'expired'],
    ['fail', 'failed'],
    ['error', 'failed'],
  ])('maps %s to %s and ends the attempt', async (remote, expected) => {
    const { sessionKey, impl } = await started([{ data: { status: remote } }])

    expect(await pollWecomQrLogin({ sessionKey, fetchImpl: impl })).toMatchObject({ status: expected })
    expect(await pollWecomQrLogin({ sessionKey, fetchImpl: impl })).toMatchObject({ status: 'not_started' })
  })

  it('reports an unknown session key instead of throwing', async () => {
    const { impl } = fakeFetch([{}])

    expect(await pollWecomQrLogin({ sessionKey: 'missing', fetchImpl: impl })).toMatchObject({
      status: 'not_started',
    })
  })

  it('stops polling after the attempt is cancelled', async () => {
    const { sessionKey, impl } = await started([{ data: { status: 'scanned' } }])

    cancelWecomQrLogin(sessionKey)

    expect(await pollWecomQrLogin({ sessionKey, fetchImpl: impl })).toMatchObject({
      status: 'not_started',
    })
  })
})
