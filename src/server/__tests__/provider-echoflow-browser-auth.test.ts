import { expect, spyOn, test } from 'bun:test'
import { startSiteNetworkBridge, type SiteNetworkBridge } from '../../../desktop/electron/services/siteNetworkBridge.js'
import { api, getAuthToken, getBaseUrl, setAuthToken, setBaseUrl } from '../../../desktop/src/api/client.js'
import { echoflowApi } from '../../../desktop/src/api/echoflow.js'
import { createOfflineTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { createQualityGateSandbox } from '../../../scripts/quality-gate/sandbox.js'
import { handleEchoFlowApi } from '../api/echoflow.js'
import { echoFlowDesktopAuthService } from '../services/echoFlowDesktopAuthService.js'
import { handleProxyRequest } from '../proxy/handler.js'
import { mainFreeAttestHeaders } from '../services/echoFlowMainFreeService.js'
import { ECHOFLOW_BASE_URLS, echoFlowAccountService, deviceTokenName } from '../services/echoflowApiService.js'
import { diagnosticsService } from '../services/diagnosticsService.js'
import { ProviderService } from '../services/providerService.js'

test('the browser client refuses dedicated account writes without a renderer even on loopback', async () => {
  const previousUrl = getBaseUrl()
  const post = spyOn(api, 'post').mockRejectedValue(new Error('unexpected account request'))
  try {
    setBaseUrl('http://127.0.0.1:3456')
    await expect(echoflowApi.echoflowsihubSync('fixture', 'channel')).rejects.toMatchObject({
      status: 403,
      body: { error: 'desktop_only' },
    })
    expect(post).not.toHaveBeenCalled()
  } finally {
    post.mockRestore()
    setBaseUrl(previousUrl)
  }
})

// Exercise the desktop client, HTTP routes, callback and Chromium bridge together.
// Only the station is simulated. Its two login methods have separate cookie jars.
test('browser sign-in recovers an expired desktop session through free model setup', () =>
  browserLogin('existing'), 15000)

test.each(['empty', 'masked'] as const)('browser login (%s key list) provisions one app key on use and delivers the first turn',
  browserLogin, 15000)

async function browserLogin(scenario: 'existing' | 'empty' | 'masked') {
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
        if (segments[0] === 'proxy') return handleProxyRequest(req, url)
        if (segments[0] !== 'api' || segments[1] !== 'echoflow') return new Response(null, { status: 404 })
        return handleEchoFlowApi(req, url, segments)
      },
    })
    setBaseUrl(server.url.origin)
    setAuthToken(null)
    const loopback = new Set([server.url.origin, bridge.url])
    let callbackPort = 0
    let registrations = 0
    let exchanges = 0
    let websiteSignedIn = false
    const requestId = 'fixtureRequest42'
    const approvalCode = 'Abcdefghijklmnop1234'
    const cookie = 'session=browser-fixture'
    const key = 'sk-fixture-call-token'
    const model = 'fixture-free-model'
    let freeModels = [model]
    let created = 0
    const sent: string[] = []
    const tokenList: { id: number; name: string; key: string }[] = []
    if (scenario === 'existing') tokenList.push({ id: 9, name: deviceTokenName(), key })
    if (scenario === 'masked') tokenList.push(
      { id: 6, name: 'echoflow-code', key: 'sk-****1234' },
      { id: 7, name: 'work', key: 'sk-separate-work-key' },
    )
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (loopback.has(url.origin)) return nativeFetch(input, init)
      if (url.origin !== ECHOFLOW_BASE_URLS.main) throw new Error('Unexpected network request')
      const headers = new Headers(init?.headers)
      const ok = (data: unknown) => Response.json({ success: true, data })
      switch (url.pathname) {
        case '/api/status': return ok({ currency_type: 'USD', quota_per_unit: 500000 })
        case '/api/desktop-auth/request':
          registrations++
          callbackPort = JSON.parse(String(init?.body)).callback_port
          return ok({ request_id: requestId, secret: 'fixture-secret' })
        case '/desktop-login':
          if (url.searchParams.get('request') !== requestId) return rejected()
          return websiteSignedIn ? ok({ confirmationRequired: true }) : Response.redirect(url.origin + '/login')
        case '/login':
          // Main can lose the original request on the way back from the sign-in form.
          websiteSignedIn = true
          return Response.redirect(url.origin + '/console')
        case '/api/desktop-auth/approve': {
          if (!websiteSignedIn || init?.method !== 'POST' || JSON.parse(String(init.body)).request_id !== requestId) return rejected()
          const callback = new URL(`http://127.0.0.1:${callbackPort}/desktop-login/callback`)
          callback.searchParams.set('request', requestId)
          callback.searchParams.set('code', approvalCode)
          return Response.redirect(callback)
        }
        case '/api/desktop-auth/exchange':
          exchanges++
          expect(JSON.parse(String(init?.body))).toMatchObject({ request_id: requestId, approval_code: approvalCode })
          return Response.json({ success: true, data: { id: 42 } }, { headers: { 'set-cookie': cookie + '; HttpOnly' } })
        case '/api/desktop-config/model-delivery':
          return headers.get('authorization') === 'Bearer ' + key ? ok({ free_models: freeModels }) : rejected()
        case '/desktop/v1/free-tier/status':
          return headers.get('authorization') === 'Bearer dsk-fixture'
            ? ok({ enabled: true, remaining_today: 7, free_models: freeModels }) : rejected()
        case '/desktop/v1/chat/completions': {
          if (headers.get('authorization') !== 'Bearer ' + key ||
              headers.get(Object.keys(mainFreeAttestHeaders('fixture'))[0]!) !== 'dsk-fixture') return rejected()
          const body = JSON.parse(String(init?.body))
          sent.push(body.model)
          return Response.json({
            id: 'chatcmpl-offline', model: body.model, object: 'chat.completion', created: 1,
            choices: [{ index: 0, message: { role: 'assistant', content: 'offline reply' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          })
        }
      }
      if (headers.get('cookie') !== cookie || headers.get('new-api-user') !== '42') return rejected()
      if (url.pathname === '/api/user/self') return ok({ id: 42, username: 'browser', quota: 1000000 })
      if (url.pathname === '/api/token/') {
        if (init?.method === 'POST') {
          created++
          const { name } = JSON.parse(String(init.body))
          tokenList.push({ id: 10, name, key: 'sk-****' + key.slice(-4) })
          return ok({ id: 10, name, key })
        }
        return ok({ items: tokenList })
      }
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
    const first = await fetch(authUrl)
    const login = await fetch(first.headers.get('location')!)
    expect(login.headers.get('location')).toBe(ECHOFLOW_BASE_URLS.main + '/console')
    expect(await echoflowApi.desktopAuthStatus(attemptId)).toEqual({ status: 'pending', callbackReceived: false })
    expect((await echoflowApi.getAccounts()).account).toMatchObject({ live: false })
    expect(exchanges).toBe(0)
    expect(created).toBe(0)
    const resumed = await fetch(authUrl)
    expect(await resumed.json()).toMatchObject({ data: { confirmationRequired: true } })
    expect(registrations).toBe(1)
    const approval = await fetch(ECHOFLOW_BASE_URLS.main + '/api/desktop-auth/approve', {
      method: 'POST', body: JSON.stringify({ request_id: new URL(authUrl).searchParams.get('request') }),
    })
    const receipt = await nativeFetch(approval.headers.get('location')!)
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
    expect((await echoflowApi.freeTier()).status).toMatchObject({
      ready: scenario === 'existing', canPrepare: true, freeModels: [model], remainingToday: 7,
    })
    expect(created).toBe(0)
    expect(sent).toEqual([])
    freeModels = [model, 'chosen']
    const { provider } = await echoflowApi.createFreeProvider({ userId: '42' })
    expect(provider).toMatchObject({ models: { main: model }, credentialSource: { kind: 'echoflow-main-free', accountId: '42' } })
    expect(JSON.stringify(provider)).not.toContain(key)
    expect(JSON.stringify(await echoflowApi.getAccounts())).not.toContain(key)
    const providers = new ProviderService()
    expect((await providers.listProviders()).activeId).toBeNull()
    expect((await echoflowApi.freeTier(true)).status).toMatchObject({ ready: true, remainingToday: 7 })
    expect(created).toBe(scenario === 'existing' ? 0 : 1)
    await providers.activateProvider(provider.id, undefined, 'chosen')
    const reply = await nativeFetch(server.url.origin + '/proxy/providers/' + provider.id + '/v1/messages', {
      method: 'POST', headers: { Authorization: 'Bearer proxy-managed', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'chosen', max_tokens: 32, messages: [{ role: 'user', content: 'fixture' }] }),
    })
    expect(reply.status).toBe(200)
    expect(await reply.json()).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'offline reply' }] })
    expect(sent).toEqual(['chosen'])
    freeModels = ['replacement', 'chosen']
    const unselected = { status: 409, body: { error: 'model_unavailable' } }
    await expect(echoflowApi.createFreeProvider()).rejects.toMatchObject(unselected)
    expect(await providers.getManagedSettings()).toMatchObject({ model: 'chosen', env: { ANTHROPIC_MODEL: model } })
    freeModels = ['replacement']
    await expect(echoflowApi.createFreeProvider()).rejects.toMatchObject(unselected)
    expect((await providers.getManagedSettings()).model).toBe('chosen')
    const replacement = await echoflowApi.createFreeProvider({ model: 'replacement', userId: '42' })
    expect(replacement.provider).toMatchObject({ id: provider.id, models: { main: 'replacement' } })
    expect((await providers.getManagedSettings()).model).toBe('replacement')
    expect(created).toBe(scenario === 'existing' ? 0 : 1)
    expect(sent).toEqual(['chosen'])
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
}
