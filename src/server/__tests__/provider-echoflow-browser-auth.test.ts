import { expect, test } from 'bun:test'
import { startSiteNetworkBridge, type SiteNetworkBridge } from '../../../desktop/electron/services/siteNetworkBridge.js'
import { getAuthToken, getBaseUrl, setAuthToken, setBaseUrl } from '../../../desktop/src/api/client.js'
import { echoflowApi } from '../../../desktop/src/api/echoflow.js'
import { createOfflineTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { createQualityGateSandbox } from '../../../scripts/quality-gate/sandbox.js'
import { handleEchoFlowApi } from '../api/echoflow.js'
import { echoFlowDesktopAuthService } from '../services/echoFlowDesktopAuthService.js'
import { ECHOFLOW_BASE_URLS, echoFlowAccountService } from '../services/echoflowApiService.js'
import { diagnosticsService } from '../services/diagnosticsService.js'

// Exercise the desktop client, HTTP routes, callback and Chromium bridge together.
// Only the station is simulated. Its two login methods have separate cookie jars.
test('browser sign-in recovers an expired desktop session through free model setup', async () => {
  const sandbox = createQualityGateSandbox({
    label: 'sihub-browser',
    source: createOfflineTestEnvironment({}),
    envOverrides: { NODE_ENV: 'test', ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN: 'fixture-session-bridge' },
  })
  const previousEnv = { ...process.env }
  const previousUrl = getBaseUrl()
  const previousToken = getAuthToken()
  const nativeFetch = globalThis.fetch
  let bridge: SiteNetworkBridge | undefined
  let server: ReturnType<typeof Bun.serve> | undefined
  try {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, sandbox.env)
    let expired = false
    let bridgeCalls = 0
    const rejected = () => Response.json({ success: false, message: 'session expired' }, { status: 401 })
    bridge = await startSiteNetworkBridge({
      token: 'fixture-network-bridge',
      allowedOrigins: [ECHOFLOW_BASE_URLS.main],
      async forward() {
        bridgeCalls++
        if (expired) return rejected()
        return Response.json({ success: true, data: { id: 42, username: 'embedded' } })
      },
    })
    process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL = bridge.url
    process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN = bridge.token
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        const segments = url.pathname.split('/').filter(Boolean)
        if (segments[0] !== 'api' || segments[1] !== 'echoflow') return new Response(null, { status: 404 })
        return handleEchoFlowApi(req, url, segments)
      },
    })
    setBaseUrl(server.url.origin)
    setAuthToken(null)
    const loopback = new Set([server.url.origin, bridge.url])
    let callbackPort = 0
    let exchanges = 0
    const cookie = 'session=browser-fixture'
    const key = 'sk-fixture-call-token'
    const model = 'fixture-free-model'
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (loopback.has(url.origin)) return nativeFetch(input, init)
      if (url.origin !== ECHOFLOW_BASE_URLS.main) throw new Error('Unexpected network request')
      const headers = new Headers(init?.headers)
      const ok = (data: unknown) => Response.json({ success: true, data })
      switch (url.pathname) {
        case '/api/status': return ok({ currency_type: 'USD', quota_per_unit: 500000 })
        case '/api/desktop-auth/request':
          callbackPort = JSON.parse(String(init?.body)).callback_port
          return ok({ request_id: 'fixture-request', secret: 'fixture-secret' })
        case '/api/desktop-auth/exchange':
          exchanges++
          return Response.json({ success: true, data: { id: 42 } }, { headers: { 'set-cookie': cookie + '; HttpOnly' } })
        case '/api/desktop-config/model-delivery':
          return headers.get('authorization') === 'Bearer ' + key ? ok({ free_models: [model] }) : rejected()
        case '/desktop/v1/free-tier/status':
          return headers.get('authorization') === 'Bearer dsk-fixture' ? ok({ enabled: true, remaining_today: 7 }) : rejected()
      }
      if (headers.get('cookie') !== cookie || headers.get('new-api-user') !== '42') return rejected()
      if (url.pathname === '/api/user/self') return ok({ id: 42, username: 'browser', quota: 1000000 })
      if (url.pathname === '/api/token/') return ok({ items: [{ id: 9, name: 'fixture', key }] })
      if (url.pathname === '/api/desktop/attest') return ok({ key: 'dsk-fixture', expires_at: Date.now() / 1000 + 172800 })
      throw new Error('Unexpected station request: ' + url.pathname)
    }) as typeof fetch

    const bound = await fetch(server.url.origin + '/api/echoflow/account/credential', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-echoflow-site-session-bridge': 'fixture-session-bridge' },
      body: JSON.stringify({ endpoint: 'main', kind: 'session', userId: '42', cookie: 'session=embedded' }),
    })
    expect(await bound.json()).toMatchObject({ account: { live: true, username: 'embedded' } })
    expired = true
    await expect(echoflowApi.refreshAccount('main')).rejects.toMatchObject({ body: { error: 'token_invalid' } })
    expect((await echoflowApi.getAccounts()).account).toMatchObject({ live: false })
    const callsBeforeLogin = bridgeCalls

    const { attemptId, authUrl } = await echoflowApi.startDesktopAuth()
    const callback = new URL(`http://127.0.0.1:${callbackPort}/desktop-login/callback`)
    callback.searchParams.set('request', new URL(authUrl).searchParams.get('request')!)
    callback.searchParams.set('code', 'Abcdefghijklmnop1234')
    const receipt = await nativeFetch(callback)
    expect(receipt.status).toBe(200)
    await receipt.text()
    const deadline = performance.now() + 5000
    let status = await echoflowApi.desktopAuthStatus(attemptId)
    while (status.status === 'pending' && performance.now() < deadline) {
      await Bun.sleep(10)
      status = await echoflowApi.desktopAuthStatus(attemptId)
    }
    expect(status).toMatchObject({ status: 'authorized', account: { live: true, userId: '42', username: 'browser' } })
    expect(JSON.stringify(status)).not.toContain(cookie)
    expect((await echoflowApi.refreshAccount('main')).account).toMatchObject({ live: true, balance: 2 })
    expect((await echoflowApi.freeTier()).status).toMatchObject({ ready: true, freeModels: [model], remainingToday: 7 })
    const { provider } = await echoflowApi.createFreeProvider()
    expect(provider).toMatchObject({ models: { main: model }, credentialSource: { kind: 'echoflow-main-free', accountId: '42' } })
    expect(JSON.stringify(provider)).not.toContain(key)
    await echoflowApi.disconnectAccount('main')
    expect((await echoflowApi.getAccounts()).account).toBeNull()
    expect(exchanges).toBe(1)
    expect(bridgeCalls).toBe(callsBeforeLogin)
  } finally {
    try {
      echoFlowDesktopAuthService.dispose()
      echoFlowAccountService.clearCredential('main')
      server?.stop(true)
      bridge?.close()
      await diagnosticsService.drainForMigration()
      expect(sandbox.detectUserStateMutations()).toEqual([])
    } finally {
      globalThis.fetch = nativeFetch
      setBaseUrl(previousUrl)
      setAuthToken(previousToken)
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, previousEnv)
      sandbox.cleanup()
    }
  }
}, 15000)
