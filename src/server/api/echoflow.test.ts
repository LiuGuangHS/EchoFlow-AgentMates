import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { handleEchoFlowApi } from './echoflow.js'
import { echoFlowAccountService } from '../services/echoflowApiService.js'
import { echoFlowMainFreeService } from '../services/echoFlowMainFreeService.js'
import { ProviderService, type ProviderProcessBinding } from '../services/providerService.js'

let temporaryConfigDir: string
let previousConfigDir: string | undefined
let previousBridgeToken: string | undefined
let originalFetch: typeof fetch

beforeEach(async () => {
  temporaryConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echoflow-api-route-test-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  previousBridgeToken = process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN
  process.env.CLAUDE_CONFIG_DIR = temporaryConfigDir
  process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN = 'bridge-token'
  originalFetch = globalThis.fetch
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  echoFlowAccountService.clearCredential('main')
  echoFlowAccountService.clearCredential('dedicated')
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousBridgeToken === undefined) delete process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN
  else process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN = previousBridgeToken
  await fs.rm(temporaryConfigDir, { recursive: true, force: true })
})

function stubSite(options: { selfStatus?: number; userId?: number; revoke?: () => Promise<Response> } = {}) {
  const calls: { url: string; headers: Headers }[] = []
  let tokens: unknown[] = []
  globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: new Headers(init?.headers) })
    if (url.endsWith('/api/user/self')) {
      if (options.selfStatus && options.selfStatus !== 200) {
        return Response.json(
          { success: false, message: '无权进行此操作，未登录且未提供 access token' },
          { status: options.selfStatus },
        )
      }
      return Response.json({ success: true, data: { id: options.userId ?? 851842, username: 'zhijun2003', quota: 1_000_000 } })
    }
    if (url.includes('/api/desktop/attest?') && init?.method === 'DELETE' && options.revoke) return options.revoke()
    if (url.endsWith('/api/desktop/attest') && init?.method === 'POST') {
      const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60 })).toString('base64url')
      return Response.json({ success: true, data: { key: `dsk-${payload}.signature` } })
    }
    if (url.endsWith('/api/desktop-config/model-delivery')) {
      return Response.json({ success: true, data: { free_models: ['main-free-model', 'second-free-model'] } })
    }
    if (url.endsWith('/desktop/v1/free-tier/status')) {
      return Response.json({ success: true, data: { enabled: true, free_models: ['main-free-model'], per_user_rpm: 4, per_user_daily_requests: 100, used_today: 5, remaining_today: 95, daily_reset_at: 1_800_000_000 } })
    }
    if (url.endsWith('/api/token/') && init?.method === 'POST') {
      tokens = [{ id: 9, name: typeof init?.body === 'string' ? (JSON.parse(init.body) as { name?: string }).name ?? 'echoflow-code' : 'echoflow-code', key: 'sk-created', status: 'enabled' }]
      return Response.json({ success: true, message: '', data: 'sk-created' })
    }
    if (url.endsWith('/api/token/9/reset_key') && init?.method === 'POST') {
      tokens = tokens.map((item) => ({ ...(item as Record<string, unknown>), key: 'sk-rotated' }))
      return Response.json({ success: true, data: 'rotated' })
    }
    return Response.json({ success: true, data: { items: tokens } })
  }))
  return calls
}

function route(pathname: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(`http://localhost${pathname}`)
  const segments = url.pathname.split('/').filter(Boolean)
  return handleEchoFlowApi(new Request(url, init), url, segments)
}

function signIn(extra: Record<string, unknown> = {}): Promise<Response> {
  return route('/api/echoflow/account/credential', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-echoflow-site-session-bridge': 'bridge-token' },
    body: JSON.stringify({ endpoint: 'main', kind: 'session', cookie: 'session=live', userId: '851842', ...extra }),
  })
}

describe('EchoFlow account routes', () => {
  test.each([
    [42, 200],
    [851842, 200],
    [42, 401],
  ] as const)('a delayed DELETE returning for a replacement login %i with response %i cannot sign it out', async (userId, status) => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<Response>()
    const site = {
      userId: 851842,
      revoke: () => {
        started.resolve()
        return release.promise
      },
    }
    stubSite(site)
    expect((await signIn()).ok).toBe(true)
    expect((await route('/api/echoflow/free-tier')).ok).toBe(true)
    const pending = route('/api/echoflow/account', { method: 'DELETE' })
    await started.promise
    try {
      site.userId = userId
      expect((await signIn({ userId: String(userId), cookie: 'session=new' })).ok).toBe(true)
      expect((await route('/api/echoflow/free-tier?refresh=1')).ok).toBe(true)
    } finally {
      release.resolve(Response.json({ success: status === 200, message: 'invalid session' }, { status }))
    }
    expect((await pending).ok).toBe(true)
    expect(await (await route('/api/echoflow')).json()).toMatchObject({ account: { userId: String(userId), live: true } })
    expect(await echoFlowMainFreeService.hasLocalCredential(String(userId))).toBe(true)
  })

  test.each(['absent', 'rejected', 'revoke rejected'])('DELETE clears local account state when %s', async mode => {
    const site = {
      selfStatus: 200,
      revoke: async () => Response.json({ success: false, message: 'invalid session' }, { status: 401 }),
    }
    stubSite(site)
    if (mode !== 'absent') {
      expect((await signIn()).ok).toBe(true)
      await route('/api/echoflow/free-tier')
    }
    if (mode === 'rejected') {
      site.selfStatus = 401
      expect((await route('/api/echoflow/account', { method: 'PUT', body: '{}' })).ok).toBe(false)
      expect(await echoFlowAccountService.getAccount()).toMatchObject({ live: false })
    }
    expect((await route('/api/echoflow/account', { method: 'DELETE' })).ok).toBe(true)
    expect(await echoFlowAccountService.getAccount()).toBeNull()
    expect(await echoFlowMainFreeService.hasLocalCredential()).toBe(false)
  })

  test('exposes the free-tier allowance and creates a provider without persisting a call key in providers.json', async () => {
    stubSite()
    expect((await signIn()).status).toBe(200)
    await route('/api/echoflow/create-token', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'main' }),
    })

    const statusResponse = await route('/api/echoflow/free-tier')
    expect(statusResponse.status).toBe(200)
    expect(await statusResponse.json()).toMatchObject({ status: { enabled: true, freeModels: ['main-free-model', 'second-free-model'], remainingToday: 95 } })

    const providerResponse = await route('/api/echoflow/free-provider', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'second-free-model' }),
    })
    expect(providerResponse.status).toBe(201)
    const payload = await providerResponse.json() as { provider: { credentialSource: { kind: string; freeModels: string[] }; models: { main: string }; apiKey: string } }
    expect(payload.provider).toMatchObject({
      credentialSource: { kind: 'echoflow-main-free', freeModels: ['main-free-model', 'second-free-model'] },
      models: { main: 'second-free-model' },
      apiKey: '',
    })
    const providerFile = path.join(temporaryConfigDir, 'echoflow-code', 'providers.json')
    expect(await fs.readFile(providerFile, 'utf8')).not.toContain('sk-created')
  })

  test('a free catalog prepared under a previous login cannot commit after same-account sign-in', async () => {
    stubSite()
    await signIn()
    await route('/api/echoflow/create-token', { method: 'POST', body: '{}' })
    const prepare = echoFlowMainFreeService.prepareProvider.bind(echoFlowMainFreeService)
    const delayed = spyOn(echoFlowMainFreeService, 'prepareProvider').mockImplementationOnce(async (input, signal) => {
      const prepared = await prepare(input, signal)
      expect((await signIn({ cookie: 'session=replaced' })).ok).toBe(true)
      return prepared
    })
    try {
      const stale = await route('/api/echoflow/free-provider', { method: 'POST', body: '{}' })
      expect(stale.status).toBe(400)
      expect(await stale.json()).toMatchObject({ error: 'token_invalid' })
      expect((await new ProviderService().listProviders()).providers).toEqual([])
    } finally {
      delayed.mockRestore()
    }
  })

  test('resetting the call key retires a free process even when its account and token IDs match', async () => {
    stubSite()
    await signIn()
    await route('/api/echoflow/create-token', { method: 'POST', body: '{}' })
    const response = await route('/api/echoflow/free-provider', { method: 'POST', body: '{}' })
    const { provider } = await response.json() as { provider: { id: string } }
    const providers = new ProviderService()
    const capture: { binding?: ProviderProcessBinding } = {}
    await providers.resolveProcessProvider(provider.id, capture)
    try {
      const reset = await route('/api/echoflow/reset-token-key', {
        method: 'POST', body: JSON.stringify({ tokenId: '9' }),
      })
      expect(reset.status).toBe(200)
      expect(capture.binding?.controller.signal.aborted).toBe(true)
      expect((await providers.getProvider(provider.id)).apiKey).toBe('')
      const providerFile = path.join(temporaryConfigDir, 'echoflow-code', 'providers.json')
      expect(await fs.readFile(providerFile, 'utf8')).not.toContain('sk-rotated')
    } finally {
      capture.binding?.controller.abort()
    }
  })

  test('resets a main call-token key and returns only its masked value', async () => {
    stubSite()
    await signIn()
    await route('/api/echoflow/create-token', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'main' }),
    })
    const providerResponse = await route('/api/echoflow/provider', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'main', userId: '851842', tokenId: '9', name: 'linked provider',
        baseUrl: 'https://api.echoflowai.cc', apiFormat: 'openai_chat',
        models: { main: 'main-model', haiku: 'main-model', sonnet: 'main-model', opus: 'main-model' },
      }),
    })
    expect(providerResponse.status).toBe(201)
    const response = await route('/api/echoflow/reset-token-key', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'main', tokenId: '9' }),
    })
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('keyPreview')
    expect(body).not.toContain('rotated')
    const providerFile = path.join(temporaryConfigDir, 'echoflow-code', 'providers.json')
    expect(await fs.readFile(providerFile, 'utf8')).toContain('sk-rotated')
  })

  test('creates a call token through the signed-in session and returns the refreshed account', async () => {
    stubSite()
    expect((await signIn()).status).toBe(200)

    const response = await route('/api/echoflow/create-token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'main' }),
    })

    expect(response.status).toBe(200)
    const body = await response.json() as { account: { tokens: { name: string; keyPreview: string }[] } }
    expect(body.account.tokens.map((token) => token.name)).toHaveLength(1)
    expect(body.account.tokens[0]!.name).toMatch(/^echoflow-desktop-[0-9a-f]{6}$/)
    // The renderer must never receive the raw key.
    expect(JSON.stringify(body)).not.toContain('sk-created')
  })

  test('rejects invalid management credential headers before contacting the gateway', async () => {
    const calls = stubSite()
    for (const body of [{ userId: 'x'.repeat(129), managementToken: 'fixture' }, { userId: '7', managementToken: 'bad\nvalue' }]) {
      const response = await route('/api/echoflow/account', { method: 'POST', body: JSON.stringify(body) })
      expect(await response.json()).toEqual({ error: 'invalid_request' })
    }
    expect(calls).toHaveLength(0)
  })

  test.each(['<html>PRIVATE BODY</html>', '{"opaque":"PRIVATE BODY"}', '{"message":"rejected session=live"}'])('omits unsafe upstream detail %#', async (body) => {
    globalThis.fetch = offlineFetch(mock(async () => new Response(body, { status: 401 })))
    const response = await signIn()
    expect(await response.json()).toEqual({ error: 'token_invalid' })
  })

  test('omits a bearer echoed in an HTTP 200 refusal', async () => {
    globalThis.fetch = offlineFetch(mock(async () => Response.json({ success: false, message: 'expired token fixture-bearer' })))
    const response = await signIn({ kind: 'bearer', endpoint: 'dedicated', accessToken: 'fixture-bearer' })
    expect(await response.json()).toEqual({ error: 'token_invalid' })
  })

  test.each([{ cookie: 'session=\u0001' }, { userAgent: '\r\nMozilla' }, { userId: '7\n' }])('rejects invalid session header bytes before fetch %#', async (input) => {
    const calls = stubSite()
    expect((await signIn(input)).status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test('replays the sign-in window fingerprint on every gateway call', async () => {
    const calls = stubSite()
    const userAgent = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/134.0.0.0 Safari/537.36 EchoFlow Code/0.7.2'

    expect((await signIn({ userAgent, acceptLanguage: 'zh-CN' })).status).toBe(200)

    const self = calls.find((call) => call.url.endsWith('/api/user/self'))
    expect(self?.headers.get('user-agent')).toBe(userAgent)
    expect(self?.headers.get('accept-language')).toBe('zh-CN')
  })

  test('refuses a fingerprint header that could split the request apart', async () => {
    stubSite()

    const response = await signIn({ userAgent: 'Mozilla/5.0\r\nX-Injected: 1' })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid_request' })
  })

  test('passes the gateway message back when it refuses the sign-in', async () => {
    stubSite({ selfStatus: 401 })

    const response = await signIn()

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'token_invalid',
      detail: '无权进行此操作，未登录且未提供 access token',
    })
  })

  test('rejects a token request for an unknown endpoint before it reaches the gateway', async () => {
    stubSite()

    const response = await route('/api/echoflow/create-token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'elsewhere' }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid_request' })
  })
})

describe('EchoFlow stage 4B/4C API routes', () => {
  test('bind-token-key rejects invalid format and binds a matching key', async () => {
    stubSite()
    await signIn()
    await route('/api/echoflow/create-token', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'main' }),
    })
    const bad = await route('/api/echoflow/bind-token-key', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'main', tokenId: '9', key: 'bad' }),
    })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ error: 'invalid_key_format' })

    const original = globalThis.fetch
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/token/search')) {
        expect(new Headers(init?.headers).get('x-token-search')).toBe('sk-validPastedKey1234567890')
        expect(url).not.toContain('validPastedKey')
        return Response.json({ success: true, data: [{ id: 9, name: 'bound', key_tail: '' }] })
      }
      return original(input, init)
    }))
    const ok = await route('/api/echoflow/bind-token-key', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'main', tokenId: '9', key: 'validPastedKey1234567890' }),
    })
    expect(ok.status).toBe(200)
    expect((await ok.json()).token.keyPreview).toContain('7890')
  })

  test('update-tokens validates fields and calls batch endpoint', async () => {
    stubSite()
    await signIn()
    const bad = await route('/api/echoflow/update-tokens', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'main', ids: ['abc'], updateFields: ['name'], fields: { name: 'ok' } }),
    })
    expect(bad.status).toBe(400)
  })

  test('groups and token-usage GET routes return station data', async () => {
    stubSite()
    const original = globalThis.fetch
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/user/self/groups')) {
        return Response.json({ success: true, group_ids: { default: 1 }, ratios: { default: 1 }, data: { default: 'Default' } })
      }
      if (url.includes('/api/data/self')) {
        expect(url).toContain('group_by=token')
        return Response.json({ success: true, data: [{ token_name: 'desk', quota: 42 }] })
      }
      return original(input, init)
    }))
    await signIn()
    const groups = await route('/api/echoflow/groups?endpoint=main')
    expect(groups.status).toBe(200)
    expect((await groups.json()).groups[0].name).toBe('default')
    const usage = await route('/api/echoflow/token-usage')
    expect(usage.status).toBe(200)
    expect((await usage.json()).usage.desk).toBe(42)
  })
})
