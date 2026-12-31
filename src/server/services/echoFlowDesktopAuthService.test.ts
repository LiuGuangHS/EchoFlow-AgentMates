import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EchoFlowDesktopAuthService, DESKTOP_AUTH_USER_AGENT } from './echoFlowDesktopAuthService.js'
import { EchoFlowApiService } from './echoflowApiService.js'
import { EchoFlowMainFreeService } from './echoFlowMainFreeService.js'

const originalFetch = globalThis.fetch
const REQUEST_ID = 'req-0123456789abcdef'
const SECRET = 'super-secret-value-9f8e7d6c'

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
    expect(ok.body).toContain('登录成功，可关闭此窗口')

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
    expect(await new EchoFlowMainFreeService(accountService).status()).toMatchObject({
      signedIn: true, ready: true, freeModels: ['fixture-model'], remainingToday: 7,
    })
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
    await httpGet(`http://127.0.0.1:${port}/desktop-login/callback?request=${REQUEST_ID}&code=Zyxwvutsrqponmlk1234`)
    await exchangeReady
    expect(service.cancelDesktopAuth(started.attemptId).status).toBe('cancelled')
    releaseExchange?.(jsonWithCookies(
      { success: true, data: { id: 851842, username: 'browser-user' } },
      ['session=late-session; Path=/; HttpOnly', 'new_api_user=851842; Path=/'],
    ))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(service.getDesktopAuthStatus(started.attemptId).status).toBe('cancelled')
    expect(accountService.liveSessionCredential('main')).toBeNull()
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
    await expect(connectTcp(port)).rejects.toThrow()
  }, 15_000)
})
