import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EchoFlowDesktopAuthService, DESKTOP_AUTH_USER_AGENT } from './echoFlowDesktopAuthService.js'
import { deviceTokenName, EchoFlowApiService } from './echoflowApiService.js'
import { EchoFlowMainFreeService } from './echoFlowMainFreeService.js'

const originalFetch = globalThis.fetch
const REQUEST_ID = 'req-0123456789abcdef'
const SECRET = 'super-secret-value-9f8e7d6c'
const APPROVAL = 'Abcdefghijklmnop1234'

function connectTcp(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolve()
    })
    socket.once('error', err => {
      socket.destroy()
      reject(err)
    })
  })
}

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { agent: false }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.from(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.once('error', reject)
    req.end()
  })
}

function jsonWithCookies(body: unknown, cookies: string[], status = 200): Response {
  const headers = new Headers({ 'content-type': 'application/json' })
  for (const cookie of cookies) headers.append('set-cookie', cookie)
  return new Response(JSON.stringify(body), { status, headers })
}

describe('EchoFlowDesktopAuthService loopback browser authorization', () => {
  let service: EchoFlowDesktopAuthService
  let accountService: EchoFlowApiService
  let calls: { url: string; init?: RequestInit }[] = []
  let configDir: string
  let previousEnv: Record<string, string | undefined>

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), 'echoflow-browser-auth-'))
    previousEnv = {
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      ECHOFLOW_SITE_NETWORK_BRIDGE_URL: process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL,
      ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN: process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN,
    }
    process.env.CLAUDE_CONFIG_DIR = configDir
    delete process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL
    delete process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN
    calls = []
    accountService = new EchoFlowApiService()
    const tokens = [{ id: 8, name: 'echoflow-code' }]
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === 'http://127.0.0.1:4567/fetch') {
        calls.push({ url, init })
        return Response.json({ status: 401, body: '{"success":false,"message":"session expired"}' })
      }
      if (url.startsWith('http://127.0.0.1:')) {
        return originalFetch(input, init)
      }
      calls.push({ url, init })
      if (url.endsWith('/api/desktop-auth/request')) {
        return Response.json({ success: true, data: { request_id: REQUEST_ID, secret: SECRET, expires_in: 600 } })
      }
      if (url.endsWith('/api/desktop-auth/exchange')) {
        return jsonWithCookies(
          { success: true, data: { id: 851842, username: 'browser-user' } },
          ['session=sess-token-abc; Path=/; HttpOnly; Expires=Wed, 21 Oct 2037 07:28:00 GMT', 'new_api_user=851842; Path=/'],
        )
      }
      if (url.endsWith('/api/user/self')) {
        return Response.json({ success: true, data: { id: 851842, username: 'browser-user', quota: 500_000, group: 'default' } })
      }
      if (url.endsWith('/api/status')) {
        return Response.json({ success: true, data: {} })
      }
      if (url.endsWith('/api/desktop/attest')) {
        return Response.json({ success: true, data: { key: 'dsk-fixture', expires_at: Date.now() / 1000 + 86400 } })
      }
      if (url.endsWith('/desktop/v1/free-tier/status')) {
        return Response.json({ success: true, data: { enabled: true, free_models: ['fixture-model'], remaining_today: 7 } })
      }
      if (new URL(url).pathname === '/api/token/') {
        if (init?.method !== 'POST') return Response.json({ success: true, data: { items: tokens } })
        const name = JSON.parse(String(init.body)).name
        tokens.push({ id: 9, name })
        return Response.json({ success: true, data: { id: 9, key: 'sk-fixture-desktop-token' } })
      }
      if (url.endsWith('/api/desktop-config/model-delivery')) {
        if (new Headers(init?.headers).get('authorization') !== 'Bearer sk-fixture-desktop-token') {
          return Response.json({ success: false }, { status: 401 })
        }
        return Response.json({ success: true, data: { free_models: ['fixture-model'] } })
      }
      return Response.json({ success: true, data: { items: [] } })
    }))
  })

  afterEach(async () => {
    service?.dispose()
    globalThis.fetch = originalFetch
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(configDir, { recursive: true, force: true })
  })

  async function startAttempt() {
    const { attemptId } = await service.startDesktopAuth()
    const request = calls.find(call => call.url.endsWith('/api/desktop-auth/request'))
    const port = JSON.parse(String(request?.init?.body)).callback_port as number
    const callback = `http://127.0.0.1:${port}/desktop-login/callback?request=${REQUEST_ID}&code=${APPROVAL}`
    return { attemptId, callback, port }
  }

  async function waitForResult(id: string, timeout = 1000) {
    const deadline = performance.now() + timeout
    let result = service.getDesktopAuthStatus(id)
    while (result.status === 'pending' && performance.now() < deadline) {
      await Bun.sleep(10)
      result = service.getDesktopAuthStatus(id)
    }
    return result
  }

  function intercept(path: string, reply: (init?: RequestInit) => Promise<Response>) {
    const fallback = globalThis.fetch
    globalThis.fetch = offlineFetch((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      return url.pathname === path ? reply(init) : fallback(input, init)
    })
  }

  test.each(['browser', 'desktop'])('keeps the exchanged session for sign-in, refresh and free models on %s', async host => {
    if (host === 'desktop') {
      process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL = 'http://127.0.0.1:4567'
      process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN = 'fixture-bridge'
    }
    service = new EchoFlowDesktopAuthService(accountService, { main: 'https://api.echoflowai.cc' })
    const started = await service.startDesktopAuth()
    expect(started.authUrl).toBe(`https://api.echoflowai.cc/desktop-login?request=${REQUEST_ID}`)
    expect(JSON.stringify(service.getDesktopAuthStatus(started.attemptId))).not.toContain(SECRET)

    const authUrl = new URL(started.authUrl)
    const requestBody = JSON.parse(String(calls[0]?.init?.body)) as { callback_port: number }
    expect(requestBody.callback_port).toBeGreaterThan(0)
    const baseCallback = `http://127.0.0.1:${requestBody.callback_port}`

    const badFormat = await httpGet(`${baseCallback}/desktop-login/callback?request=${REQUEST_ID}&code=short`)
    expect(badFormat.status).toBe(400)
    const wrongRequest = await httpGet(`${baseCallback}/desktop-login/callback?request=other-request-id&code=Abcdefghijklmnop1234`)
    expect(wrongRequest.status).toBe(400)
    expect(service.getDesktopAuthStatus(started.attemptId).status).toBe('pending')

    const code = 'Abcdefghijklmnop1234'
    const ok = await httpGet(`${baseCallback}/desktop-login/callback?request=${encodeURIComponent(authUrl.searchParams.get('request')!)}&code=${code}`)
    expect(ok.status).toBe(200)
    expect(ok.body).toContain('请返回客户端确认登录结果')
    expect(ok.body).not.toContain('登录成功')
    expect(ok.body).not.toContain(code)

    const deadline = Date.now() + 8000
    let status = service.getDesktopAuthStatus(started.attemptId)
    while (status.status === 'pending' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
      status = service.getDesktopAuthStatus(started.attemptId)
    }
    expect(status.status).toBe('authorized')
    expect(status.account?.userId).toBe('851842')
    expect(JSON.stringify(status)).not.toContain(SECRET)

    const exchange = calls.find(call => call.url.endsWith('/api/desktop-auth/exchange'))
    expect(exchange).toBeDefined()
    expect(JSON.parse(String(exchange!.init?.body))).toEqual({
      request_id: REQUEST_ID,
      secret: SECRET,
      approval_code: code,
    })
    expect(new Headers(exchange!.init?.headers).get('user-agent')).toBe(DESKTOP_AUTH_USER_AGENT)
    expect(calls.filter(call => call.url.endsWith('/api/desktop-auth/exchange'))).toHaveLength(1)

    const live = accountService.liveSessionCredential('main')
    expect(live?.browser?.userAgent).toBe(DESKTOP_AUTH_USER_AGENT)
    expect(live?.browser?.acceptLanguage).toBe('zh-CN')
    expect(live?.cookie).toBe('session=sess-token-abc; new_api_user=851842')

    expect(await accountService.refreshAccount('main')).toMatchObject({ live: true, balance: 1 })
    const free = new EchoFlowMainFreeService(accountService)
    const creates = () => calls.filter(({ url, init }) => url.endsWith('/api/token/') && init?.method === 'POST')
    expect(await free.status()).toMatchObject({
      signedIn: true, ready: false, canPrepare: true, reason: 'token_unavailable', remainingToday: 7,
    })
    expect(creates()).toHaveLength(0)
    const prepared = await free.prepareProvider({ userId: status.account!.userId })
    expect(prepared).toMatchObject({ main: 'fixture-model', source: { accountId: '851842', tokenId: '9' } })
    expect(JSON.stringify(prepared)).not.toContain('sk-fixture-desktop-token')
    expect(await free.status()).toMatchObject({
      signedIn: true, ready: true, freeModels: ['fixture-model'], remainingToday: 7,
    })
    expect(creates()).toHaveLength(1)
    expect(calls.some(call => call.url.endsWith('/fetch'))).toBe(false)
    for (const { url, init } of calls) {
      if (!/\/api\/(user\/self|token\/|desktop\/attest)/.test(url)) continue
      const headers = new Headers(init?.headers)
      expect(headers.get('cookie')).toBe(live!.cookie)
      expect(headers.get('user-agent')).toBe(DESKTOP_AUTH_USER_AGENT)
      expect(headers.get('accept-language')).toBe('zh-CN')
    }

    await expect(httpGet(`${baseCallback}/desktop-login/callback?request=${REQUEST_ID}&code=${code}`)).rejects.toThrow()
    await expect(connectTcp(requestBody.callback_port)).rejects.toThrow()
  }, 15_000)

  test('reuses the device key after browser login without borrowing a personal key or creating another one', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    let creates = 0
    intercept('/api/token/', async init => {
      if (init?.method === 'POST') creates++
      return Response.json({ success: true, data: { items: [
        { id: 8, name: 'fixture', key: 'sk-fixture-personal-token' },
        { id: 9, name: deviceTokenName(), key: 'sk-fixture-desktop-token' },
      ] } })
    })
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    const result = await waitForResult(attemptId)
    expect(result.status).toBe('authorized')
    await accountService.refreshAccount('main')
    const free = new EchoFlowMainFreeService(accountService)
    expect(await free.status()).toMatchObject({ ready: true, freeModels: ['fixture-model'], remainingToday: 7 })
    expect(await free.prepareProvider({ userId: '851842' })).toMatchObject({ source: { tokenId: '9' } })
    expect(creates).toBe(0)
  })

  test('cancels an attempt and closes its loopback listener immediately', async () => {
    service = new EchoFlowDesktopAuthService(accountService, { main: 'https://api.echoflowai.cc' })
    const started = await service.startDesktopAuth()
    const port = (JSON.parse(String(calls[0]?.init?.body)) as { callback_port: number }).callback_port
    const cancelled = service.cancelDesktopAuth(started.attemptId)
    expect(cancelled.status).toBe('cancelled')
    expect(service.getDesktopAuthStatus(started.attemptId).status).toBe('cancelled')
    await new Promise(resolve => setTimeout(resolve, 100))
    await expect(connectTcp(port)).rejects.toThrow()
  })

  test('at capacity evicts finished attempts before closing the oldest pending listener', async () => {
    service = new EchoFlowDesktopAuthService(accountService, { main: 'https://example.test' })
    const oldest = await service.startDesktopAuth()
    const port = (JSON.parse(String(calls[0]?.init?.body)) as { callback_port: number }).callback_port
    const finished = await service.startDesktopAuth()
    service.cancelDesktopAuth(finished.attemptId)
    for (let i = 2; i < 20; i++) await service.startDesktopAuth()

    const next = await service.startDesktopAuth()
    expect(service.getDesktopAuthStatus(finished.attemptId).status).toBe('expired')
    expect(service.getDesktopAuthStatus(oldest.attemptId).status).toBe('pending')
    await connectTcp(port)

    const latest = await service.startDesktopAuth()
    expect(service.getDesktopAuthStatus(oldest.attemptId).status).toBe('expired')
    await expect(connectTcp(port)).rejects.toThrow()
    expect(service.getDesktopAuthStatus(next.attemptId).status).toBe('pending')
    expect(service.getDesktopAuthStatus(latest.attemptId).status).toBe('pending')
    expect(calls.some(call => call.url.endsWith('/api/desktop-auth/exchange'))).toBe(false)
  })

  test('keeps at most 20 pending attempts when starts complete concurrently', async () => {
    service = new EchoFlowDesktopAuthService(accountService, { main: 'https://example.test' })
    const attempts = await Promise.all(Array.from({ length: 21 }, () => service.startDesktopAuth()))
    const statuses = attempts.map(({ attemptId }) => service.getDesktopAuthStatus(attemptId).status)
    expect(statuses.filter(status => status === 'pending')).toHaveLength(20)
    expect(statuses.filter(status => status === 'expired')).toHaveLength(1)
  })

  test('ignores an exchange that completes after cancellation', async () => {
    service = new EchoFlowDesktopAuthService(accountService, { main: 'https://api.echoflowai.cc' })
    const baseFetch = globalThis.fetch
    let releaseExchange: ((response: Response) => void) | undefined
    let exchangeStarted: (() => void) | undefined
    const exchangeReady = new Promise<void>(resolve => { exchangeStarted = resolve })
    const exchangeResponse = new Promise<Response>(resolve => { releaseExchange = resolve })
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/api/desktop-auth/exchange')) {
        exchangeStarted?.()
        return exchangeResponse
      }
      return baseFetch(input, init)
    }))

    const started = await service.startDesktopAuth()
    const port = (JSON.parse(String(calls[0]?.init?.body)) as { callback_port: number }).callback_port
    const receipt = await httpGet(`http://127.0.0.1:${port}/desktop-login/callback?request=${REQUEST_ID}&code=Zyxwvutsrqponmlk1234`)
    await exchangeReady
    expect(receipt.body).not.toContain('登录成功')
    expect(service.getDesktopAuthStatus(started.attemptId)).toEqual({ status: 'pending' })
    expect(service.getDesktopAuthStatus(started.attemptId, true)).toEqual({ status: 'pending', callbackReceived: true })
    expect(service.cancelDesktopAuth(started.attemptId).status).toBe('cancelled')
    releaseExchange?.(jsonWithCookies(
      { success: true, data: { id: 851842, username: 'browser-user' } },
      ['session=late-session; Path=/; HttpOnly', 'new_api_user=851842; Path=/'],
    ))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(service.getDesktopAuthStatus(started.attemptId).status).toBe('cancelled')
    expect(accountService.liveSessionCredential('main')).toBeNull()
  })

  test('rejects ambiguous loopback results without consuming the valid callback', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    const { attemptId, callback } = await startAttempt()
    for (const extra of ['&code=' + APPROVAL, '&request=' + REQUEST_ID, '&error=access_denied']) {
      expect((await httpGet(callback + extra)).status).toBe(400)
    }
    expect(service.getDesktopAuthStatus(attemptId)).toEqual({ status: 'pending' })
    expect(service.getDesktopAuthStatus(attemptId, true)).toEqual({ status: 'pending', callbackReceived: false })
    expect((await httpGet(callback)).status).toBe(200)
    expect((await waitForResult(attemptId)).status).toBe('authorized')
    expect(calls.filter(call => call.url.endsWith('/exchange'))).toHaveLength(1)
  })

  test('cancellation aborts identity verification and a late refusal cannot overwrite the result', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    const started = Promise.withResolvers<AbortSignal | null | undefined>()
    const profile = Promise.withResolvers<Response>()
    intercept('/api/user/self', async init => {
      started.resolve(init?.signal)
      return profile.promise
    })
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    const signal = await started.promise
    expect(service.cancelDesktopAuth(attemptId)).toEqual({ status: 'cancelled' })
    profile.resolve(Response.json({ success: false }, { status: 403 }))
    await Bun.sleep(10)
    expect(service.getDesktopAuthStatus(attemptId)).toEqual({ status: 'cancelled' })
    expect(signal?.aborted).toBe(true)
    expect(accountService.liveSessionCredential('main')).toBeNull()
  })

  test('passes cancellation through the credential write and ignores its late failure', async () => {
    const started = Promise.withResolvers<AbortSignal | undefined>()
    const write = Promise.withResolvers<never>()
    service = new EchoFlowDesktopAuthService({
      async setCredential(_endpoint, _credential, signal?: AbortSignal) {
        started.resolve(signal)
        return write.promise
      },
    })
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    const signal = await started.promise
    service.cancelDesktopAuth(attemptId)
    write.reject(new Error('fixture-sensitive-detail'))
    await Bun.sleep(10)
    expect(service.getDesktopAuthStatus(attemptId)).toEqual({ status: 'cancelled' })
    expect(signal?.aborted).toBe(true)
  })

  test('cancelling inside account verification cannot publish the session later', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    const started = Promise.withResolvers<void>()
    const currency = Promise.withResolvers<Response>()
    intercept('/api/status', async () => {
      started.resolve()
      return currency.promise
    })
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    await started.promise
    expect(accountService.accountVersion('main').pending).toBe(true)
    service.cancelDesktopAuth(attemptId)
    currency.resolve(Response.json({ success: true, data: {} }))
    const deadline = performance.now() + 1000
    while (accountService.accountVersion('main').pending && performance.now() < deadline) await Bun.sleep(10)
    expect(accountService.accountVersion('main').pending).toBe(false)
    expect(service.getDesktopAuthStatus(attemptId)).toEqual({ status: 'cancelled' })
    expect(accountService.liveSessionCredential('main')).toBeNull()
    expect(await accountService.getAccount('main')).toBeNull()
  })

  test('cancelling a switch during credential verification preserves the original main account', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    const old = { kind: 'session', userId: '7', cookie: 'session=fixture-old', source: 'desktop-auth' } as const
    const verifying = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    intercept('/api/user/self', async init => {
      const headers = new Headers(init?.headers)
      const isOld = headers.get('cookie') === old.cookie
      if (!isOld && accountService.accountVersion('main').pending) {
        verifying.resolve()
        await resume.promise
      }
      return Response.json({ success: true, data: { id: isOld ? old.userId : '851842' } })
    })
    await accountService.setCredential('main', old)
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    await verifying.promise
    service.cancelDesktopAuth(attemptId)
    resume.resolve()
    const deadline = performance.now() + 1000
    while (accountService.accountVersion('main').pending && performance.now() < deadline) await Bun.sleep(10)
    expect(accountService.accountVersion('main').pending).toBe(false)
    expect(service.getDesktopAuthStatus(attemptId)).toEqual({ status: 'cancelled' })
    expect(accountService.liveSessionCredential('main')?.userId).toBe(old.userId)
    expect(await accountService.getAccount('main')).toMatchObject({ userId: old.userId, live: true })
  })

  test('a superseded desktop authorization cannot replace a newer main session', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    const started = Promise.withResolvers<void>()
    const exchange = Promise.withResolvers<Response>()
    intercept('/api/desktop-auth/exchange', async () => {
      started.resolve()
      return exchange.promise
    })
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    await started.promise
    await accountService.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=newer' })
    exchange.resolve(jsonWithCookies({ success: true, data: { id: 851842 } }, ['session=stale']))
    expect((await waitForResult(attemptId)).status).toBe('cancelled')
    expect(accountService.liveSessionCredential('main')?.cookie).toBe('session=newer')
  })

  test('keeps a completed receipt across dedicated sign-out and retires it when main signs out', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    expect((await waitForResult(attemptId)).status).toBe('authorized')
    accountService.clearCredential('dedicated')
    expect(service.cancelDesktopAuth(attemptId)).toEqual({ status: 'authorized' })
    expect(service.getDesktopAuthStatus(attemptId).account?.userId).toBe('851842')
    accountService.clearCredential('main')
    expect(service.cancelDesktopAuth(attemptId)).toEqual({ status: 'cancelled' })
    expect(service.getDesktopAuthStatus(attemptId)).toEqual({ status: 'expired' })
  })

  test('requires the exchange and profile to identify the same main account', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    intercept('/api/user/self', async () => Response.json({ success: true, data: { user_id: 7 } }))
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    expect((await waitForResult(attemptId)).status).toBe('failed')
    expect(service.getDesktopAuthStatus(attemptId, true).reason).toBe('account_unverified')
    expect(accountService.liveSessionCredential('main')).toBeNull()
  })

  test('reports a local save failure separately from station rejection without exposing a write error', async () => {
    service = new EchoFlowDesktopAuthService({ setCredential: async () => { throw new Error('fixture write error') } })
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    expect(await waitForResult(attemptId)).toEqual({ status: 'failed', message: 'failed to store the verified session' })
    expect(service.getDesktopAuthStatus(attemptId, true)).toMatchObject({ status: 'failed', reason: 'save_failed' })
  })

  test.each(['/api/desktop-auth/exchange', '/api/user/self'])('rejects conflicting account ids from %s', async path => {
    service = new EchoFlowDesktopAuthService(accountService)
    const version = accountService.accountVersion('main').signal
    intercept(path, async () => jsonWithCookies(
      { success: true, data: { id: 7, user_id: '851842' } }, ['session=fixture'],
    ))
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    expect((await waitForResult(attemptId)).status).toBe('failed')
    expect(version.aborted).toBe(false)
    expect(accountService.liveSessionCredential('main')).toBeNull()
  })

  test('preserves the profile lookup for stations omitting the user id during exchange', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    intercept('/api/desktop-auth/exchange', async () => jsonWithCookies({ success: true }, ['session=fixture']))
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    expect(await waitForResult(attemptId)).toMatchObject({ status: 'authorized', account: { userId: '851842' } })
  })

  test('does not publish or retry an exchange when the approval result was lost', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    let attempts = 0
    intercept('/api/desktop-auth/exchange', async () => {
      attempts++
      throw new Error('fixture-sensitive-detail')
    })
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    const result = await waitForResult(attemptId)
    expect(result.status).toBe('failed')
    expect(service.getDesktopAuthStatus(attemptId, true).reason).toBe('exchange_failed')
    expect(result.message).not.toContain('fixture-sensitive-detail')
    expect(attempts).toBe(1)
    expect(accountService.liveSessionCredential('main')).toBeNull()
  })

  test('retries only an explicitly pending approval, keeping the same request and code', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    const exchanges: string[] = []
    intercept('/api/desktop-auth/exchange', async init => {
      exchanges.push(String(init?.body))
      if (exchanges.length === 1) return Response.json({ success: true, data: { status: 'pending' } })
      return jsonWithCookies({ success: true, data: { user_id: 851842 } }, ['session=fixture'])
    })
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    expect((await httpGet(callback)).status).toBe(400)
    expect((await waitForResult(attemptId, 6000)).status).toBe('authorized')
    expect(exchanges).toHaveLength(2)
    expect(exchanges[0]).toBe(exchanges[1])
  }, 8000)

  test('treats an explicit refusal as terminal even if the response includes a cookie', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    intercept('/api/desktop-auth/exchange', async () =>
      jsonWithCookies({ success: true, data: { status: 'cancelled' } }, ['session=fixture']))
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    expect(await waitForResult(attemptId)).toEqual({ status: 'cancelled' })
    expect(calls.some(call => call.url.endsWith('/api/user/self'))).toBe(false)
    expect(accountService.liveSessionCredential('main')).toBeNull()
  })

  test.each([429, 503])('never replays a refused or ambiguous HTTP %i exchange', async status => {
    service = new EchoFlowDesktopAuthService(accountService)
    let exchanges = 0
    intercept('/api/desktop-auth/exchange', async () => {
      exchanges++
      const data = status === 429 ? { status: 'denied' } : { id: 851842 }
      return jsonWithCookies({ success: true, data }, ['session=fixture'], status)
    })
    const { attemptId, callback } = await startAttempt()
    await httpGet(callback)
    expect((await waitForResult(attemptId)).status).toBe('failed')
    expect(service.getDesktopAuthStatus(attemptId, true).reason).toBe(status === 429 ? 'denied' : 'exchange_failed')
    expect(exchanges).toBe(1)
    expect(accountService.liveSessionCredential('main')).toBeNull()
  })

  test('cancels an exchange while waiting for the station rate limit', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    const started = Promise.withResolvers<void>()
    let exchanges = 0
    intercept('/api/desktop-auth/exchange', async () => {
      exchanges++
      started.resolve()
      return Response.json({ success: false }, { status: 429, headers: { 'Retry-After': '60' } })
    })
    const { attemptId, callback, port } = await startAttempt()
    await httpGet(callback)
    await started.promise
    await Bun.sleep(10)
    expect(service.getDesktopAuthStatus(attemptId)).toEqual({ status: 'pending' })
    service.cancelDesktopAuth(attemptId)
    await expect(connectTcp(port)).rejects.toThrow()
    expect(service.getDesktopAuthStatus(attemptId)).toEqual({ status: 'cancelled' })
    expect(exchanges).toBe(1)
  })

  test('disposing during request registration closes the listener and discards the response', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    const started = Promise.withResolvers<number>()
    const pending = Promise.withResolvers<Response>()
    intercept('/api/desktop-auth/request', async init => {
      started.resolve(JSON.parse(String(init?.body)).callback_port)
      return pending.promise
    })
    const attempt = service.startDesktopAuth()
    const port = await started.promise
    service.dispose()
    pending.resolve(Response.json({ success: true, data: { request_id: REQUEST_ID, secret: SECRET } }))
    await expect(attempt).rejects.toMatchObject({ code: 'service_unavailable' })
    await expect(connectTcp(port)).rejects.toThrow()
  })

  test('discards malformed and sensitive startup refusals and releases their listeners', async () => {
    service = new EchoFlowDesktopAuthService(accountService)
    for (const body of [null, { success: false, message: SECRET }]) {
      let port = 0
      intercept('/api/desktop-auth/request', async init => {
        port = JSON.parse(String(init?.body)).callback_port
        return Response.json(body, { status: 403 })
      })
      const error = await service.startDesktopAuth().catch((reason: unknown) => reason)
      expect(error).toMatchObject({ code: 'service_unavailable' })
      expect(JSON.stringify(error)).not.toContain(SECRET)
      await expect(connectTcp(port)).rejects.toThrow()
    }
  })

  test('fails closed on a 403 exchange refusal and closes the listener', async () => {
    service = new EchoFlowDesktopAuthService(accountService, { main: 'https://api.echoflowai.cc' })
    const baseFetch = globalThis.fetch
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/api/desktop-auth/exchange')) {
        return Response.json({ success: false, message: 'approval code rejected' }, { status: 403 })
      }
      return baseFetch(input, init)
    }))
    const started = await service.startDesktopAuth()
    const port = (JSON.parse(String(calls[0]?.init?.body)) as { callback_port: number }).callback_port
    await httpGet(`http://127.0.0.1:${port}/desktop-login/callback?request=${REQUEST_ID}&code=Zyxwvutsrqponmlk1234`)
    const deadline = Date.now() + 8000
    let status = service.getDesktopAuthStatus(started.attemptId)
    while (status.status === 'pending' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
      status = service.getDesktopAuthStatus(started.attemptId)
    }
    expect(status.status).toBe('failed')
    expect(service.getDesktopAuthStatus(started.attemptId, true).reason).toBe('denied')
    await expect(connectTcp(port)).rejects.toThrow()
  }, 15_000)
})
