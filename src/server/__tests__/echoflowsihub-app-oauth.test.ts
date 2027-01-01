import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliverEchoFlowSiHubCallback, openEchoFlowSiHubLogin } from '../../../desktop/electron/services/echoFlowSiHubLogin.js'
import { onRequest } from '../../../site/cloud-functions/oauth/[action].js'
import { middleware as echoflowsihubCallbackMiddleware } from '../../../site/middleware.js'
import { getSessionId, getSessionProjectDir, switchSession } from '../../bootstrap/state.js'
import { getAnthropicClient } from '../../services/api/client.js'
import { CannotRetryError, withRetry } from '../../services/api/withRetry.js'
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import { applyConfigEnvironmentVariables, applySafeConfigEnvironmentVariables } from '../../utils/managedEnv.js'
import { getMainLoopModel } from '../../utils/model/model.js'
import { stopStandaloneProviderProxyForTests } from '../proxy/standaloneProviderProxy.js'
import { diagnosticsService } from '../services/diagnosticsService.js'
import { clearTraceCaptureStateForTests, drainTraceCaptureForTests } from '../services/traceCaptureService.js'
import { ApiError } from '../middleware/errorHandler.js'
import { handleProxyRequest } from '../proxy/handler.js'
import { handleApiRequest } from '../router.js'
import { ConversationService } from '../services/conversationService.js'
import { EchoFlowSiHubOAuthService, echoFlowSiHubOAuthService } from '../services/echoFlowSiHubOAuthService.js'
import { providerEditRevision, ProviderService, type ProviderProcessBinding } from '../services/providerService.js'
import { activeProviderNeedsProxy, readSavedProviderRuntime } from '../services/providerRuntimeEnv.js'
import { CURRENT_PROVIDER_INDEX_SCHEMA_VERSION, resetPersistentStorageMigrationsForTests } from '../services/persistentStorageMigrations.js'
import { envNamesWithLegacy } from '../../shared/brandCompatibility.js'
import { resetTerminalShellEnvironmentCacheForTests } from '../../utils/terminalShellEnvironment.js'
// The registered redirect comes from the issuer's app launch metadata (2027-01-01).
// Keep this snapshot independent of the client and the site's token exchange.
import registration from './fixtures/echoflowsihub-oauth-app.json'

const issuer = 'https://expapi.echoflowai.cc'
const clientId = 'app_81d7e757b3248c5a7a2c'
const scope = 'profile email channel:read usage:read balance:read offline_access'
const legacyScope = 'profile models:read inference:invoke offline_access'
const channelKey = 'sk-app.fixture-key-1234'
const profile = {
  issuer, client_id: clientId, sub: 'u_17', status: 'active', name: 'Fixture',
  gateway_origin: issuer, default_model: 'fixture-default', protocol: 'anthropic_messages',
  binding: { id: 'b_1', status: 'active', group_id: 1, key_last4: '1234' },
}
const channel = {
  client_id: clientId, base_url: issuer, group_id: 1, api_key: channelKey, default_model: 'fixture-default',
}
const catalog = [
  { id: 'fixture-extra', protocol: 'openai_responses' },
  { id: 'fixture-default', protocol: 'anthropic_messages' },
]
const clientSecret = 'fixture_secret'
let siteEnv: Record<string, string>
const route = '/api/echoflowsihub-app-oauth'
const providers = new ProviderService()
const originalFetch = globalThis.fetch
const originalAdapter = axios.defaults.adapter
const envNames = ['HOME', 'CLAUDE_CONFIG_DIR', 'ECHOFLOWSIHUB_OAUTH_CLIENT_SECRET', 'ECHOFLOWSIHUB_OAUTH_REDIRECT_URI',
  ...envNamesWithLegacy('LOCAL_ACCESS_TOKEN'), 'ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN', 'ECHOFLOW_DISABLE_TERMINAL_SHELL_ENV']
let previous: Record<string, string | undefined>
let root: string
let directory: string
let credentials: string
let me: Record<string, unknown>
let channelData: Record<string, unknown>
let channelStatus: number
let issuedScope: string
let models: { id: string; protocol?: string }[]
let profileStatus: number
let catalogStatus: number
let waitForCatalog: (() => Promise<void>) | undefined
let profileError: string | undefined
let tokenError: string | undefined
let issuedRefreshToken: string | undefined
let inferenceStatus: number
let waitForInference: ((signal?: AbortSignal | null) => Promise<void>) | undefined
let waitForToken: (() => Promise<void>) | undefined
const grants: { form: URLSearchParams; authorization: string | null }[] = []
const inference: { url: string; authorization: string | null }[] = []
const revocations: string[] = []
const resources: { path: string; bearer: unknown }[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'echoflowsihub-'))
  previous = Object.fromEntries(envNames.map(key => [key, process.env[key]]))
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  directory = join(root, 'config', 'echoflow-code')
  credentials = join(directory, 'echoflowsihub-app-oauth.json')
  await mkdir(directory, { recursive: true })
  process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-local'
  process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN = 'fixture-bridge'
  delete process.env.ECHOFLOWSIHUB_OAUTH_CLIENT_SECRET
  siteEnv = { ECHOFLOWSIHUB_OAUTH_CLIENT_SECRET: clientSecret }
  delete process.env.ECHOFLOWSIHUB_OAUTH_REDIRECT_URI
  me = { ...profile }
  channelData = { ...channel }
  channelStatus = 200
  issuedScope = scope
  models = catalog
  tokenError = undefined
  issuedRefreshToken = undefined
  profileError = undefined
  profileStatus = inferenceStatus = catalogStatus = 200
  waitForCatalog = undefined
  waitForInference = undefined
  waitForToken = undefined
  grants.length = inference.length = resources.length = revocations.length = 0
  axios.defaults.adapter = async config => {
    const url = new URL(config.url!)
    if (url.origin !== issuer || config.maxRedirects !== 0) throw new Error('Unexpected OAuth destination')
    resources.push({ path: url.pathname, bearer: config.headers.get('authorization') })
    if (url.pathname === '/api/v1/app-oauth/channel') {
      return { config, status: channelStatus, statusText: '', data: { code: 0, data: channelData }, headers: {} }
    }
    const isProfile = url.pathname === '/api/v1/app-oauth/me'
    if (!isProfile && url.pathname !== '/v1/models') throw new Error('Unexpected OAuth resource')
    if (!isProfile) await waitForCatalog?.()
    const profileResponse = profileError ? { code: profileStatus, reason: profileError } : { code: 0, data: me }
    const data = isProfile ? profileResponse : { object: 'list', data: models }
    return { config, status: isProfile ? profileStatus : catalogStatus, statusText: '', data, headers: {} }
  }
  globalThis.fetch = (async (input, init) => {
    const url = String(input)
    const authorization = new Headers(init?.headers).get('authorization')
    if (url.startsWith(new URL('.', registration.redirect_uri).href)) {
      expect(authorization).toBeNull()
      expect(init?.redirect).toBe('error')
      expect(String(init?.body)).not.toContain(clientSecret)
      const request = new Request(input, init)
      return onRequest({ request, env: siteEnv, clientIp: root })
    }
    const form = new URLSearchParams(String(init?.body))
    if (url === issuer + '/api/v1/app-oauth/revoke') {
      expect(authorization).toBe('Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64'))
      revocations.push(form.get('token')!)
      return Response.json({})
    }
    if (url === issuer + '/api/v1/app-oauth/token') {
      grants.push({ form, authorization })
      await waitForToken?.()
      if (tokenError === 'invalid_client') {
        return Response.json({ error: tokenError }, { status: 401, headers: { 'WWW-Authenticate': 'Basic' } })
      }
      if (tokenError) return Response.json({ error: tokenError }, { status: 400 })
      return Response.json({
        token_type: 'Bearer', access_token: 'aat.fake-' + grants.length,
        refresh_token: issuedRefreshToken ?? 'art_fake-' + grants.length, expires_in: 900, scope: issuedScope,
      })
    }
    inference.push({ url, authorization })
    await waitForInference?.(init?.signal)
    if (inferenceStatus !== 200) return Response.json({ error: { type: 'invalid_token' } }, { status: inferenceStatus })
    if (url === issuer + '/v1/messages') return Response.json({ type: 'message', content: [{ type: 'text', text: 'ok' }] })
    if (url === issuer + '/v1/responses') return Response.json({
      id: 'resp_1', status: 'completed', model: 'fixture-extra', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
    })
    throw new Error('Unexpected request')
  }) as typeof fetch
})

afterEach(async () => {
  await echoFlowSiHubOAuthService.cancel()
  globalThis.fetch = originalFetch
  axios.defaults.adapter = originalAdapter
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetPersistentStorageMigrationsForTests()
  await rm(root, { recursive: true, force: true })
})

function api(path: string, method = 'POST', body?: unknown, remoteBrowser = false, bridge = true, localTrustedRequest = false) {
  const url = new URL(path, 'http://127.0.0.1')
  return handleApiRequest(new Request(url, {
    method,
    headers: {
      Authorization: 'Bearer fixture-local', 'Content-Type': 'application/json',
      ...(bridge && { 'x-echoflow-site-session-bridge': 'fixture-bridge' }),
    },
    body: JSON.stringify(body),
  }), url, { remoteBrowser, localTrustedRequest })
}

test('allows the local browser OAuth flow without exposing it to remote browsers', async () => {
  const local = await api(route, 'GET', undefined, false, false, true)
  expect(local.status).toBe(200)
  expect(await local.json()).toEqual({ loggedIn: false })

  const remote = await api(route, 'GET', undefined, true, false, true)
  expect(remote.status).toBe(403)
})

async function start() {
  const response = await api(route + '/start')
  expect(response.status).toBe(200)
  const result = await response.json() as { authorizeUrl: string; redirectUri: string; state: string }
  return { ...result, callback: result.redirectUri + '?code=fixture-code&state=' + result.state }
}

async function browserLogin() {
  const { state, redirectUri } = await (await api(route + '/browser-start')).json() as { state: string; redirectUri: string }
  let callback = redirectUri + '?code=fixture-code&state=' + state
  const claim = (value = callback) => api(route + '/callback', 'POST', { callback: value })
  const receive = async (params = 'code=fixture-code&state=' + state) => {
    const response = await echoflowsihubCallbackMiddleware({
      request: new Request(redirectUri + '?' + params),
      next: () => new Response(null, { status: 204 }),
      rewrite: undefined,
      redirect: undefined,
    })
    expect(response.status).toBe(200)
    const html = await response.text()
    const marker = 'href="echoflowcode://oauth/callback'
    const markerIndex = html.indexOf(marker)
    const hrefStart = markerIndex + 'href="'.length
    const hrefEnd = html.indexOf('"', hrefStart)
    const href = markerIndex >= 0 && hrefEnd >= 0 ? html.slice(hrefStart, hrefEnd) : undefined
    expect(href).toBeTruthy()
    const deepLink = new URL(href!.replaceAll('&amp;', '&'))
    expect(deepLink.protocol).toBe('echoflowcode:')
    expect(deepLink.host).toBe('oauth')
    expect(deepLink.pathname).toBe('/callback')
    callback = redirectUri + deepLink.search
    return callback
  }
  return { state, claim, receive }
}

const complete = (callback: string) => api(route + '/callback', 'POST', { callback })
async function login() {
  const response = await complete((await start()).callback)
  expect(await response.json()).toEqual({ ok: true })
  return (await providers.listProviders()).providers.find(({ credentialSource }) =>
    credentialSource?.kind === 'echoflowsihub-app-oauth' && credentialSource.subject === me.sub)!
}
async function expire() {
  const account = JSON.parse(await readFile(credentials, 'utf8'))
  await writeFile(credentials, JSON.stringify({ ...account, expiresAt: 1, future: { keep: true } }))
}
function send(model: string, id?: string, messages: unknown[] = [{ role: 'user', content: 'hi' }]) {
  const url = new URL('http://127.0.0.1/proxy' + (id ? '/providers/' + id : '') + '/v1/messages')
  return handleProxyRequest(new Request(url, {
    method: 'POST', headers: { Authorization: 'Bearer proxy-managed' },
    body: JSON.stringify({ model, max_tokens: 64, messages }),
  }), url)
}

async function openProcess(providerId: string) {
  const capture: { binding?: ProviderProcessBinding } = {}
  const { env } = await providers.resolveProcessProvider(providerId, capture)
  const reference = new URL(env.ANTHROPIC_BASE_URL!).pathname.split('/').pop()!
  return { reference, binding: capture.binding! }
}

function pauseInference() {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  waitForInference = () => {
    started.resolve()
    return release.promise
  }
  return { started: started.promise, release: release.resolve }
}

function syncCatalog() {
  return api(route + '/models', 'POST', { subject: profile.sub, bindingId: profile.binding.id, sync: true })
}

function grantOf(provider: Awaited<ReturnType<typeof login>>) {
  const source = provider.credentialSource
  if (source?.kind !== 'echoflowsihub-app-oauth' || !source.grantId) throw new Error('Missing SiHub grant')
  return { subject: source.subject, bindingId: source.bindingId, grantId: source.grantId }
}

async function peerLogin() {
  const peer = new EchoFlowSiHubOAuthService()
  const { redirectUri, state } = await peer.start()
  await peer.complete(redirectUri + '?code=fixture-code&state=' + state, (source, initialModel, signal) =>
    providers.configureEchoFlowSiHub(source, { initialModel }, signal))
  return grantOf((await providers.listProviders()).providers[0]!)
}

function pauseResource(path: '/me' | '/channel' | '/v1/models', status = 200) {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const adapter = axios.getAdapter(axios.defaults.adapter)
  axios.defaults.adapter = async config => {
    const response = await adapter(config)
    if (!config.url?.endsWith(path)) return response
    axios.defaults.adapter = adapter
    started.resolve()
    await release.promise
    return { ...response, status }
  }
  return { started: started.promise, release: release.resolve }
}

function limitResourceOnce(path: string, headers: Record<string, string>) {
  const adapter = axios.getAdapter(axios.defaults.adapter)
  axios.defaults.adapter = async config => {
    const response = await adapter(config)
    if (!config.url?.endsWith(path)) return response
    axios.defaults.adapter = adapter
    return { ...response, status: 429, headers, data: { reason: 'invalid_token' } }
  }
}

describe('echoflowsihub app OAuth', () => {
  test('binds local browser completion to its own grant without putting the version on the external URL', async () => {
    const begin = async () => {
      const response = await api(route + '/browser-start')
      const { state, grantId, authorizeUrl, redirectUri } = await response.json()
      expect(typeof grantId).toBe('string')
      expect(authorizeUrl.includes(grantId)).toBe(false)
      const callback = redirectUri + '?code=fixture-code&state=' + state
      expect((await complete(callback)).ok).toBe(true)
      const status = await (await api(route, 'GET')).json()
      expect(status.loggedIn && status.grantId === grantId).toBe(true)
      return grantId
    }
    const first = await begin()
    expect(await begin() === first).toBe(false)
  })

  test('only the local account and provider list expose the grant version, which survives rotation', async () => {
    const saved = await login()
    const target = grantOf(saved)
    const status = async () => (await api(route, 'GET')).json()
    expect((await status()).grantId === target.grantId).toBe(true)
    await expire()
    expect((await status()).grantId === target.grantId).toBe(true)
    expect(grants).toHaveLength(2)
    const list = await (await api('/api/providers', 'GET')).json()
    expect(list.providers[0].credentialSource.grantId === target.grantId).toBe(true)
    const detail = '/api/providers/' + saved.id
    for (const path of ['/api/providers', detail, '/api/providers/auth-status?providerId=' + saved.id,
      '/api/models/catalog?provider=' + saved.id, route]) {
      const response = await api(path, 'GET', undefined, true)
      expect(response.status).toBe(path === route ? 403 : 200)
      const text = await response.text()
      expect(text.includes(target.grantId)).toBe(false)
      expect(text).not.toContain('grantId')
    }
    expect((await (await api(detail, 'GET')).text()).includes(target.grantId)).toBe(false)
    for (const body of [target, { ...target, sync: true }, { ...target, model: 'fixture-extra' }]) {
      const result = await api(route + '/models', 'POST', body)
      expect(result.status).toBe(200)
      expect(await result.json()).toEqual({ models: catalog })
    }
    expect((await providers.getProvider(saved.id)).models.main).toBe('fixture-extra')
    expect(await (await api(route, 'DELETE', target)).json()).toEqual({ revoked: true })
    expect(revocations).toEqual(['art_fake-2'])
  })

  test('a model dialog cannot replace a newer selection from the same grant', async () => {
    const original = await login()
    expect(await (await api(route, 'GET')).json()).toMatchObject({ supportsProviderTarget: true })
    const target = { ...grantOf(original), providerId: original.id, expectedRevision: providerEditRevision(original) }
    const select = (model: string) => api(route + '/models', 'POST', { ...target, model })
    expect((await select('fixture-extra')).status).toBe(200)
    const stale = await select(original.models.main)
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ error: 'CONFLICT' })
    expect((await providers.getProvider(original.id)).models.main).toBe('fixture-extra')
  })

  test('a stale picker cannot read, rotate, sync or select against a replacement grant with the same identity', async () => {
    const first = await login()
    const stale = grantOf(first)
    const current = grantOf(await login())
    expect(current.grantId === stale.grantId).toBe(false)
    await expire()
    const file = join(directory, 'providers.json')
    const before = await readFile(file)
    const account = await readFile(credentials)
    resources.length = 0
    profileStatus = 401
    for (const grantId of [stale.grantId, null]) {
      for (const option of [{}, { sync: true }, { model: 'fixture-extra' }]) {
        const result = await api(route + '/models', 'POST', { ...stale, grantId, ...option })
        expect(result.status).toBe(409)
        expect(await result.json()).toEqual({ error: 'grant_changed' })
      }
    }
    expect(grants).toHaveLength(2)
    expect(resources).toEqual([])
    expect((await readFile(credentials)).equals(account)).toBe(true)
    expect((await readFile(file)).equals(before)).toBe(true)
  })

  test('an old or malformed logout leaves the new process, browser login and account alone', async () => {
    const stale = grantOf(await login())
    const saved = await login()
    const current = grantOf(saved)
    const { binding } = await openProcess(saved.id)
    const pending = await start()
    const account = await readFile(credentials)
    try {
      for (const target of [stale, { ...current, grantId: null }, { ...current, bindingId: 'wrong' }]) {
        const result = await api(route, 'DELETE', target)
        expect(result.status).toBe(409)
        expect(await result.json()).toEqual({ error: 'grant_changed' })
      }
      const malformed = await api(route, 'DELETE', { ...current, grantId: 'invalid-' + current.grantId })
      expect(malformed.status).toBe(400)
      expect(await malformed.json()).toEqual({ error: 'invalid_request' })
      expect(revocations).toEqual([])
      expect((await readFile(credentials)).equals(account)).toBe(true)
      expect(binding.controller.signal.aborted).toBe(false)
      expect((await complete(pending.callback)).ok).toBe(true)
    } finally {
      binding.controller.abort()
    }
  })

  test('a disconnected browser-start cannot displace a pending browser handoff', async () => {
    const pending = await browserLogin()
    const url = new URL(route + '/browser-start', 'http://127.0.0.1')
    const controller = new AbortController()
    const request = new Request(url, { method: 'POST', signal: controller.signal })
    controller.abort()
    const result = await handleApiRequest(request, url, { localTrustedRequest: true })
    expect(await result.json()).toEqual({ error: 'cancelled' })
    expect((await pending.claim()).ok).toBe(true)
    expect(grants).toHaveLength(1)
  })

  test('a cancelled browser-start queued behind account verification does not request a new ticket', async () => {
    await login()
    const { started, release } = pauseResource('/channel')
    const status = api(route, 'GET')
    await started
    const controller = new AbortController()
    const url = new URL(route + '/browser-start', 'http://127.0.0.1')
    const request = new Request(url, { method: 'POST', signal: controller.signal })
    const fetch = spyOn(globalThis, 'fetch')
    try {
      const opening = handleApiRequest(request, url, { localTrustedRequest: true })
      await Bun.sleep(0)
      controller.abort()
      release()
      expect((await status).ok).toBe(true)
      expect(await (await opening).json()).toEqual({ error: 'cancelled' })
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      release()
      fetch.mockRestore()
    }
    const next = await browserLogin()
    expect((await next.claim()).status).toBe(200)
  })

  test.each(['/me', '/channel'] as const)('a late %s refusal during confirmation cannot revoke the next browser login', async path => {
    const first = await browserLogin()
    expect((await first.claim()).status).toBe(200)
    const { started, release } = pauseResource(path, 401)
    const confirmation = api(route, 'GET')
    await started
    await api(route + '/cancel', 'POST', { state: first.state })
    const opening = browserLogin()
    // Let a non-serialized start finish its snapshot before releasing the old read.
    // A serialized start can instead wait for that read to settle.
    try {
      await Promise.race([opening, Bun.sleep(80)])
    } finally {
      release()
    }
    await confirmation
    const next = await opening
    const response = await next.claim()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect((await echoFlowSiHubOAuthService.status()).loggedIn).toBe(true)
    expect(revocations).toEqual([])
    expect(grants).toHaveLength(2)
  })

  test('a new login never snapshots an account awaiting provider rollback', async () => {
    await login()
    const first = await browserLogin()
    const staged = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const writer = spyOn(ProviderService.prototype, 'configureEchoFlowSiHub').mockImplementationOnce(async (_source, _model, signal) => {
      staged.resolve()
      await release.promise
      signal.throwIfAborted()
    })
    try {
      const closing = first.claim()
      await staged.promise
      await api(route + '/cancel', 'POST', { state: first.state })
      const opening = browserLogin()
      await Promise.race([opening, Bun.sleep(80)])
      release.resolve()
      expect(await (await closing).json()).toEqual({ error: 'cancelled' })
      const response = await (await opening).claim()
      expect(response.status).toBe(200)
      expect(revocations).toEqual(['art_fake-2'])
      expect(JSON.parse(await readFile(credentials, 'utf8')).accessToken).toBe('aat.fake-3')
    } finally {
      release.resolve()
      writer.mockRestore()
    }
  })

  test('a late status cannot sign out the new grant or absorb a fresh status read after a peer login', async () => {
    await login()
    const { started, release } = pauseResource('/channel', 401)
    const stale = api(route, 'GET')
    await started
    try {
      const current = await peerLogin()
      const fresh = api(route, 'GET')
      release()
      const result = await stale
      expect(result.status).toBe(409)
      expect(await result.json()).toEqual({ error: 'grant_changed' })
      const status = await (await fresh).json()
      expect(status.loggedIn && status.grantId === current.grantId).toBe(true)
      expect(JSON.parse(await readFile(credentials, 'utf8')).grantId === current.grantId).toBe(true)
    } finally {
      release()
    }
  })

  test('a late channel outage belongs to the old status request after a peer login', async () => {
    await login()
    const { started, release } = pauseResource('/channel', 503)
    const stale = api(route, 'GET')
    await started
    try {
      const current = await peerLogin()
      release()
      const response = await stale
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: 'grant_changed' })
      const status = await echoFlowSiHubOAuthService.status()
      expect('grantId' in status && status.grantId === current.grantId).toBe(true)
    } finally {
      release()
    }
  })

  test.each(['sync', 'select'] as const)('a late %s cannot publish a catalog validated before a peer reauthorization', async change => {
    await login()
    const { started, release } = pauseResource('/v1/models')
    const pending = api(route + '/models', 'POST', {
      subject: profile.sub, bindingId: profile.binding.id,
      ...(change === 'sync' ? { sync: true } : { model: 'fixture-extra' }),
    })
    await started
    try {
      await peerLogin()
      const file = join(directory, 'providers.json')
      const before = await readFile(file)
      release()
      const response = await pending
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: 'grant_changed' })
      expect((await readFile(file)).equals(before)).toBe(true)
    } finally {
      release()
    }
  })

  test('a pending browser retry cannot replace or revoke a peer grant with the same refresh token', async () => {
    await login()
    issuedRefreshToken = 'art_same'
    const browser = await browserLogin()
    const callback = await browser.receive()
    catalogStatus = 503
    expect(await (await browser.claim(callback)).json()).toEqual({ pending: true, syncFailed: true })
    catalogStatus = 200
    await peerLogin()
    const before = await readFile(credentials)
    const result = await browser.claim(callback)
    expect(result.status).toBe(409)
    expect(await result.json()).toEqual({ error: 'grant_changed' })
    expect((await readFile(credentials)).equals(before)).toBe(true)
    expect(revocations).toEqual([])
  })

  test('a legacy grant accepts an explicit null version and cannot follow a subsequent reauthorization', async () => {
    const saved = await login()
    const target = { ...grantOf(saved), grantId: null }
    const account = JSON.parse(await readFile(credentials, 'utf8'))
    const file = join(directory, 'providers.json')
    const index = JSON.parse(await readFile(file, 'utf8'))
    delete account.grantId
    delete index.providers[0].credentialSource.grantId
    await writeFile(credentials, JSON.stringify(account))
    await writeFile(file, JSON.stringify(index))
    const status = await (await api(route, 'GET')).json()
    expect(status).not.toHaveProperty('grantId')
    expect(status.supportsGrantId).toBe(true)
    expect((await api(route + '/models', 'POST', { ...target, model: 'fixture-extra' })).status).toBe(200)
    expect((await api('/api/providers/' + saved.id + '/activate', 'POST', { expectedGrantId: null })).ok).toBe(true)
    expect((await providers.getManagedSettings()).model).toBe('fixture-extra')
    expect(JSON.parse(await readFile(credentials, 'utf8'))).not.toHaveProperty('grantId')
    await login()
    expect((await api(route + '/models', 'POST', { ...target, sync: true })).status).toBe(409)
    expect((await api(route, 'DELETE', target)).status).toBe(409)
  })

  test('a saved provider cannot change the selection after its grant is replaced or removed', async () => {
    const saved = await login()
    const stale = grantOf(saved)
    const current = await peerLogin()
    const activate = (grantId: string) => providers.activateProvider(saved.id, undefined, undefined, grantId)
    const select = (grantId: string) => providers.setCurrentModel('fixture-extra', saved.id, undefined, grantId)
    const conflict = { statusCode: 409, code: 'grant_changed' }
    await expect(activate(stale.grantId)).rejects.toMatchObject(conflict)
    expect((await providers.listProviders()).activeId).toBeNull()
    await activate(current.grantId)
    await expect(select(stale.grantId)).rejects.toMatchObject(conflict)
    await select(current.grantId)
    const settings = await providers.getManagedSettings()
    expect(settings.model).toBe('fixture-extra')
    expect((await api(route, 'DELETE', current)).ok).toBe(true)
    await expect(activate(current.grantId)).rejects.toMatchObject(conflict)
    await expect(providers.setCurrentModel(saved.models.main, saved.id)).rejects.toMatchObject(conflict)
    expect(await providers.getManagedSettings()).toEqual(settings)
  })

  test('an explicit default change requires the original grant even without a model selection', async () => {
    const saved = await login()
    const stale = grantOf(saved)
    const current = await peerLogin()
    const path = '/api/providers/' + saved.id + '/activate'
    const before = await readFile(join(directory, 'providers.json'))
    for (const expectedGrantId of [stale.grantId, null]) {
      const result = await api(path, 'POST', { expectedGrantId })
      expect(result.status).toBe(409)
      expect(await result.json()).toMatchObject({ error: 'grant_changed' })
    }
    expect((await readFile(join(directory, 'providers.json'))).equals(before)).toBe(true)
    expect((await providers.listProviders()).activeId).toBeNull()
    expect((await api(path, 'POST', { expectedGrantId: current.grantId })).ok).toBe(true)
    expect((await providers.listProviders()).activeId).toBe(saved.id)
  })

  test.each(['activate', 'current'] as const)('%s rejects a different SiHub grant even when provider and model IDs survive', async action => {
    const saved = await login()
    const stale = grantOf(saved)
    await providers.activateProvider(saved.id)
    const current = grantOf(await login())
    const choose = (expectedGrantId: unknown) => action === 'activate'
      ? api('/api/providers/' + saved.id + '/activate', 'POST', { selectModelId: 'fixture-extra', expectedGrantId })
      : api('/api/models/current', 'PUT', { modelId: 'fixture-extra', expectedProviderId: saved.id, expectedGrantId })
    const settings = await providers.getManagedSettings()
    for (const expected of [stale.grantId, null]) {
      const response = await choose(expected)
      expect(response.status).toBe(409)
      const text = await response.text()
      expect(text.includes(stale.grantId) || text.includes(current.grantId)).toBe(false)
      expect(JSON.parse(text)).toMatchObject({ error: 'grant_changed' })
    }
    expect((await choose('invalid-' + current.grantId)).status).toBe(400)
    expect(await providers.getManagedSettings()).toEqual(settings)
    expect((await choose(current.grantId)).ok).toBe(true)
    expect((await providers.getManagedSettings()).model).toBe('fixture-extra')
    expect((await api(route, 'DELETE', current)).ok).toBe(true)
    expect((await choose(current.grantId)).status).toBe(409)
  })

  test('current model reads detect a changed grant even when managed settings are byte-identical', async () => {
    const saved = await login()
    await providers.activateProvider(saved.id)
    const list = providers.listProviders.bind(providers)
    const read = spyOn(ProviderService.prototype, 'listProviders').mockImplementationOnce(async () => {
      const before = await list()
      await login()
      return before
    })
    try {
      const response = await api('/api/models/current', 'GET')
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ error: 'grant_changed' })
    } finally {
      read.mockRestore()
    }
  })

  test('a runtime default snapshot expires on reauthorization even when the active ID and model survive', async () => {
    const saved = await login()
    await providers.activateProvider(saved.id)
    const snapshot = await providers.readActiveModelSettings(saved.id, process.env.CLAUDE_CONFIG_DIR!)
    await peerLogin()
    expect(await providers.getManagedSettings()).toEqual(snapshot.modelSettings)
    await expect(snapshot.assertCurrent()).rejects.toMatchObject({ statusCode: 409, code: 'grant_changed' })
    const delayed = await providers.readActiveModelSettings(saved.id, process.env.CLAUDE_CONFIG_DIR!, saved)
    await expect(delayed.assertCurrent()).rejects.toMatchObject({ statusCode: 409, code: 'grant_changed' })
  })

  test('an implicit model selection stays bound to the first active provider read', async () => {
    const saved = await login()
    await providers.activateProvider(saved.id)
    const list = providers.listProviders.bind(providers)
    const read = spyOn(providers, 'listProviders').mockImplementationOnce(async () => {
      const previous = await list()
      await peerLogin()
      return previous
    })
    try {
      await expect(providers.setCurrentModel('fixture-extra')).rejects.toMatchObject({ statusCode: 409, code: 'grant_changed' })
      expect((await providers.getManagedSettings()).model).toBe(saved.models.main)
    } finally {
      read.mockRestore()
    }
  })

  test.each(['activate', 'current', 'select', 'sync', 'authorize'] as const)('%s rechecks authorization before publication if an older writer ignores the account lease', async action => {
    const saved = await login()
    if (action !== 'activate') await providers.activateProvider(saved.id)
    const target = grantOf(saved)
    const expectedGrantId = target.grantId
    const previous = await providers.getManagedSettings()
    const index = await readFile(join(directory, 'providers.json'))
    const replacement = JSON.stringify({ ...JSON.parse(await readFile(credentials, 'utf8')), grantId: crypto.randomUUID() })
    const fs = await import('node:fs/promises')
    const write = fs.writeFile
    const stage = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await write(...args)
      if (String(args[0]).startsWith(join(directory, 'settings.json.tmp.'))) await write(credentials, replacement)
    })
    try {
      models = [...catalog, { id: 'added' }]
      const result = await {
        activate: () => api('/api/providers/' + saved.id + '/activate', 'POST', { expectedGrantId }),
        current: () => api('/api/models/current', 'PUT', { expectedProviderId: saved.id, expectedGrantId, modelId: 'fixture-extra' }),
        select: () => api(route + '/models', 'POST', { ...target, model: 'fixture-extra' }),
        sync: () => api(route + '/models', 'POST', { ...target, sync: true }),
        authorize: async () => complete((await start()).callback),
      }[action]()
      expect(result.status).toBe(409)
      expect(await result.json()).toMatchObject({ error: 'grant_changed' })
      expect(await providers.getManagedSettings()).toEqual(previous)
      expect((await readFile(join(directory, 'providers.json'))).equals(index)).toBe(true)
      expect((await readFile(credentials, 'utf8')) === replacement).toBe(true)
    } finally {
      stage.mockRestore()
    }
  })

  test('a damaged credential cannot activate or modify an existing SiHub default', async () => {
    const saved = await login()
    await providers.activateProvider(saved.id)
    const settings = await providers.getManagedSettings()
    const expectedGrantId = grantOf(saved).grantId
    await writeFile(credentials, '{broken')
    for (const response of [
      await api('/api/providers/' + saved.id + '/activate', 'POST', { expectedGrantId }),
      await api('/api/models/current', 'PUT', { expectedGrantId, expectedProviderId: saved.id, modelId: 'fixture-extra' }),
    ]) {
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ error: 'unavailable' })
    }
    expect(await providers.getManagedSettings()).toEqual(settings)
    expect(await readFile(credentials, 'utf8')).toBe('{broken')
  })

  test.each(['activate', 'current', 'select', 'logout'] as const)(
    'a legacy %s request cannot follow a reauthorization while its body is being read', async action => {
      const saved = await login()
      if (action === 'current') await providers.activateProvider(saved.id)
      const binding = { subject: profile.sub, bindingId: profile.binding.id }
      const [path, method, body] = ({
        activate: ['/api/providers/' + saved.id + '/activate', 'POST', { selectModelId: 'fixture-extra' }],
        current: ['/api/models/current', 'PUT', { modelId: 'fixture-extra', expectedProviderId: saved.id }],
        select: [route + '/models', 'POST', { ...binding, model: 'fixture-extra' }],
        logout: [route, 'DELETE', binding],
      } as const)[action]
      const url = new URL(path, 'http://127.0.0.1')
      const req = new Request(url, { method, body: JSON.stringify(body) })
      const read = req.json.bind(req)
      const parse = spyOn(req, 'json').mockImplementationOnce(async () => {
        await peerLogin()
        return read()
      })
      try {
        const result = await handleApiRequest(req, url, { localTrustedRequest: true })
        expect(result.status).toBe(409)
        expect(await result.json()).toMatchObject({ error: 'grant_changed' })
        expect((await providers.listProviders()).activeId).toBe(action === 'current' ? saved.id : null)
        expect((await providers.getProvider(saved.id)).models.main).toBe(saved.models.main)
        expect((await providers.getManagedSettings()).model).not.toBe('fixture-extra')
        expect((await echoFlowSiHubOAuthService.status()).loggedIn).toBe(true)
        expect(revocations).toEqual([])
      } finally {
        parse.mockRestore()
      }
    },
  )

  test('a remote catalog cannot combine an earlier provider with a new grant on the same ID', async () => {
    const saved = await login()
    const auth = providers.checkAuthStatus.bind(providers)
    const check = spyOn(ProviderService.prototype, 'checkAuthStatus').mockImplementationOnce(async id => {
      await peerLogin()
      return auth(id)
    })
    try {
      const response = await api('/api/models/catalog?provider=' + saved.id, 'GET', undefined, true)
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ error: 'grant_changed' })
    } finally {
      check.mockRestore()
    }
  })

  test('a removed explicit choice requires reselection and leaves the active default untouched', async () => {
    const saved = await login()
    await providers.activateProvider(saved.id, undefined, 'fixture-extra')
    const before = await providers.getManagedSettings()
    models = [catalog[1]!]
    const response = await api(route + '/models', 'POST', { ...grantOf(saved), model: 'fixture-extra' })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'model_unavailable' })
    expect(await providers.getManagedSettings()).toEqual(before)
    expect(await providers.getProvider(saved.id)).toEqual(saved)
    const activate = await api('/api/providers/' + saved.id + '/activate', 'POST', { expectedGrantId: grantOf(saved).grantId })
    expect(activate.status).toBe(409)
    expect(await activate.json()).toMatchObject({ error: 'model_unavailable' })
    expect(await providers.getManagedSettings()).toEqual(before)
    expect(await (await api('/api/models/current', 'GET')).json()).toMatchObject({ model: { id: 'fixture-extra' } })
    for (const remote of [false, true]) {
      const response = await api('/api/models', 'GET', undefined, remote)
      const list = await response.json() as { models: { id: string }[] }
      expect(list.models.map(model => model.id)).toEqual(['fixture-default'])
    }
  })

  test('the URL opened by Electron satisfies the dedicated app registration before token exchange', async () => {
    const launch = await onRequest({ request: new Request(registration.launch_url), env: siteEnv, clientIp: root })
    expect(launch.status).toBe(302)
    expect(launch.headers.get('location')).toBe('echoflowcode://open')
    const serverUrl = 'http://127.0.0.1'
    const upstream = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input))
      if (url.origin !== serverUrl) return upstream(input, init)
      return handleApiRequest(new Request(input, init), url, { localTrustedRequest: true })
    }) as typeof fetch
    let opened: URLSearchParams | undefined
    const result = await openEchoFlowSiHubLogin({
      serverUrl, localAccessToken: 'fixture-local', bridgeToken: 'fixture-bridge',
      signal: AbortSignal.timeout(3000),
      onCheck: () => () => {},
      onSyncFailed: () => {},
      async openExternal(url) {
        opened = new URL(url).searchParams
        const requested = opened.get('scope')?.split(/\s+/) ?? []
        const allowed = [...registration.required, ...registration.optional]
        const valid = opened.get('redirect_uri') === registration.redirect_uri &&
          registration.required.every(s => requested.includes(s)) &&
          requested.every(s => allowed.includes(s))
        const response = valid ? 'code=fixture-code' : 'error=access_denied'
        deliverEchoFlowSiHubCallback('echoflowcode://oauth/callback?' + response + '&state=' + opened.get('state'))
      },
    })
    expect(opened?.getAll('client_id')).toEqual([registration.client_id])
    expect(opened?.getAll('redirect_uri')).toEqual([registration.redirect_uri])
    expect(opened?.getAll('scope')).toHaveLength(1)
    const requested = opened!.get('scope')!.split(/\s+/)
    expect(requested).toEqual(expect.arrayContaining(registration.required))
    for (const disabled of registration.disabled) expect(requested).not.toContain(disabled)
    const { grantId } = await (await api(route, 'GET')).json()
    expect(typeof grantId).toBe('string')
    expect(result).toStrictEqual({ status: 'authenticated', grantId })
    expect(opened!.has('grantId')).toBe(false)
    expect(opened!.toString()).not.toContain(grantId)
    expect(grants).toHaveLength(1)
    expect(grants[0]!.form.get('redirect_uri')).toBe(registration.redirect_uri)
  })

  test('uses the bound channel for plain model listings and reacquires its key after restart', async () => {
    models = [{ id: 'plain' }, { id: 'fixture-default' }, catalog[0]!]
    me.default_model = ''
    const saved = await login()
    expect(saved.models.main).toBe('fixture-default')
    expect(saved.credentialSource).toMatchObject({ models: [
      { id: 'plain', protocol: 'anthropic_messages' },
      { id: 'fixture-default', protocol: 'anthropic_messages' },
      catalog[0],
    ] })
    expect(await readFile(credentials, 'utf8')).not.toContain(channelKey)
    expect(await readFile(join(directory, 'providers.json'), 'utf8')).not.toContain(channelKey)
    if (saved.credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const restarted = new EchoFlowSiHubOAuthService()
    resources.length = 0
    expect(await restarted.accessToken(saved.credentialSource)).toBe(channelKey)
    expect(resources.map(item => item.path)).toEqual(['/api/v1/app-oauth/me', '/api/v1/app-oauth/channel'])
    const synced = await restarted.syncModels(profile.sub, profile.binding.id, new AbortController().signal)
    expect(synced).toEqual(saved.credentialSource.models)
    expect(resources.at(-1)).toEqual({ path: '/v1/models', bearer: 'Bearer ' + channelKey })
    await restarted.logout()
    expect(await restarted.accessToken(saved.credentialSource)).toBeNull()
  })

  test('the first inference after restart shares one verified catalog and never trusts the stale saved protocol', async () => {
    const { credentialSource } = await login()
    if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    models = [{ id: 'fixture-default', protocol: 'openai_responses' }]
    const restarted = new EchoFlowSiHubOAuthService()
    const resolve = (id: string) => restarted.resolveInference(credentialSource, id)
    resources.length = 0
    const ready = await Promise.all(Array.from({ length: 5 }, () => resolve('fixture-default')))
    for (const route of ready) {
      expect(route).toMatchObject({ token: channelKey, format: 'openai_responses' })
    }
    await expect(resolve('fixture-extra')).rejects.toMatchObject({ code: 'model_unavailable' })
    expect(await resolve('fixture-default')).toMatchObject({ format: 'openai_responses' })
    expect(resources.map(item => item.path)).toEqual(['/api/v1/app-oauth/me', '/api/v1/app-oauth/channel', '/v1/models'])
    await restarted.logout()
    expect(ready[0]?.signal.aborted).toBe(true)
    expect(await resolve('fixture-default')).toBeNull()
  })

  test('cold catalog failure blocks inference, then a changed channel rechecks its own model protocols', async () => {
    const { credentialSource } = await login()
    if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const restarted = new EchoFlowSiHubOAuthService()
    const resolve = () => restarted.resolveInference(credentialSource, 'fixture-extra')
    catalogStatus = 503
    await expect(resolve()).rejects.toMatchObject({ code: 'unavailable' })
    catalogStatus = 200
    const first = await resolve()
    expect(first?.format).toBe('openai_responses')
    channelData.api_key = 'sk-app.replacement-1234'
    models = [{ id: 'fixture-extra', protocol: 'anthropic_messages' }]
    await restarted.status()
    expect(first?.signal.aborted).toBe(true)
    expect(await resolve()).toMatchObject({ token: 'sk-app.replacement-1234', format: 'anthropic' })
    expect(resources.at(-1)).toEqual({ path: '/v1/models', bearer: 'Bearer sk-app.replacement-1234' })
  })

  test.each([
    ['/me', '60', '60000'],
    ['/channel', 'Wed, 21 Oct 2037 07:28:00 GMT', '250.5'],
    ['/v1/models', '0.5', '500'],
  ] as const)('a %s rate limit preserves upstream delay fields for the proxy without losing the grant', async (path, seconds, ms) => {
    const { credentialSource } = await login()
    if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const restarted = new EchoFlowSiHubOAuthService()
    const resolve = () => restarted.resolveInference(credentialSource, 'fixture-default')
    limitResourceOnce(path, { 'Retry-After': seconds, 'retry-after-ms': ms })
    await expect(resolve()).rejects.toMatchObject({
      code: 'unavailable', status: 429, retryAfter: seconds, retryAfterMs: ms,
    })
    expect(inference).toEqual([])
    expect(await resolve()).toMatchObject({ token: channelKey, format: 'anthropic' })
    expect(grants).toHaveLength(1)
    expect(revocations).toEqual([])
  })

  test('a resource rate limit discards untrusted delay values', async () => {
    await login()
    limitResourceOnce('/me', { 'retry-after': 'private fixture detail', 'Retry-After-Ms': '999 secret' })
    const error = await echoFlowSiHubOAuthService.status().catch(error => error)
    expect(error).toMatchObject({ code: 'unavailable', status: 429 })
    expect(error.retryAfter).toBeUndefined()
    expect(error.retryAfterMs).toBeUndefined()
  })

  test.each([
    ['GET', '/me', '60', '60000'],
    ['POST', '/me', '0.5', '500'],
    ['POST', '/channel', 'Wed, 21 Oct 2037 07:28:00 GMT', '250.5'],
    ['POST', '/v1/models', '30', '30000'],
  ] as const)('the signed-in OAuth API preserves a %s rate limit from %s', async (method, path, delay, ms) => {
    const saved = await login()
    const target = grantOf(saved)
    resources.length = 0
    limitResourceOnce(path, { 'Retry-After': delay, 'Retry-After-Ms': ms })
    const result = method === 'GET'
      ? await api(route, 'GET')
      : await api(route + '/models', 'POST', { ...target, model: 'fixture-extra' })
    expect({
      status: result.status,
      body: await result.json(),
      retryAfter: result.headers.get('retry-after'),
      retryAfterMs: result.headers.get('retry-after-ms'),
    }).toEqual({ status: 429, body: { error: 'rate_limited' }, retryAfter: delay, retryAfterMs: ms })
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(resources.filter(item => item.path.endsWith(path))).toHaveLength(1)
    expect(await providers.getProvider(saved.id)).toEqual(saved)
    expect(await (await api(route, 'GET')).json()).toMatchObject({ loggedIn: true, ...target })
    expect(grants).toHaveLength(1)
    expect(revocations).toEqual([])
  })

  test('the signed-in OAuth API omits invalid retry headers and upstream error details', async () => {
    const saved = await login()
    limitResourceOnce('/v1/models', { 'Retry-After': 'private fixture detail', 'Retry-After-Ms': '999 secret' })
    const result = await api(route + '/models', 'POST', grantOf(saved))
    expect(result.status).toBe(429)
    expect(result.headers.has('retry-after')).toBe(false)
    expect(result.headers.has('retry-after-ms')).toBe(false)
    expect(await result.json()).toEqual({ error: 'rate_limited' })
  })

  test.each(['/me', '/channel', '/v1/models'])('the proxy returns a %s rate limit once with both delays and no inference', async path => {
    const saved = await login()
    await expire()
    limitResourceOnce(path, { 'Retry-After': '60', 'Retry-After-Ms': '60000' })
    resources.length = 0
    const result = await send(saved.models.main, saved.id)
    expect(result.status).toBe(429)
    expect(result.headers.get('retry-after')).toBe('60')
    expect(result.headers.get('retry-after-ms')).toBe('60000')
    expect(result.headers.get('x-should-retry')).toBe('false')
    expect(resources.filter(item => item.path.endsWith(path))).toHaveLength(1)
    expect(inference).toEqual([])
    expect((await send(saved.models.main, saved.id)).status).toBe(200)
    expect(grants).toHaveLength(2)
    expect(inference).toHaveLength(1)
  })

  test('a catalog 401 retires the old route and requires a verified channel and listing before the next send', async () => {
    const saved = await login()
    const source = saved.credentialSource
    if (source?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const previous = await echoFlowSiHubOAuthService.resolveInference(source, saved.models.main)
    const account = await readFile(credentials)
    catalogStatus = 401
    expect(await (await syncCatalog()).json()).toEqual({ error: 'invalid_grant' })
    expect(previous?.signal.aborted).toBe(true)
    expect(echoFlowSiHubOAuthService.modelFormat(source, saved.models.main)).toBeUndefined()
    resources.length = 0
    channelStatus = 503
    expect((await send(saved.models.main, saved.id)).status).toBe(503)
    expect(inference).toEqual([])
    channelStatus = 200
    channelData.api_key = 'sk-app.recovered-1234'
    expect((await send(saved.models.main, saved.id)).status).toBe(401)
    expect(inference).toEqual([])
    expect(await readFile(credentials)).toEqual(account)
    catalogStatus = 200
    models = [catalog[0]!, { id: saved.models.main, protocol: 'openai_responses' }]
    expect((await send(saved.models.main, saved.id)).status).toBe(200)
    expect(resources.map(entry => entry.path)).toEqual([
      '/api/v1/app-oauth/me', '/api/v1/app-oauth/channel',
      '/api/v1/app-oauth/me', '/api/v1/app-oauth/channel', '/v1/models',
      '/api/v1/app-oauth/me', '/api/v1/app-oauth/channel', '/v1/models',
    ])
    expect(inference).toEqual([{ url: issuer + '/v1/responses', authorization: 'Bearer sk-app.recovered-1234' }])
    expect(await readFile(credentials)).toEqual(account)
    expect(grants).toHaveLength(1)
  })

  test('an inference 401 requires a new listing even if validation returns the same channel key', async () => {
    const { credentialSource } = await login()
    if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const resolve = (id: string) => echoFlowSiHubOAuthService.resolveInference(credentialSource, id)
    const rejected = await resolve('fixture-default')
    if (!rejected) throw new Error('Missing inference route')
    models = [catalog[0]!]
    resources.length = 0
    expect(await echoFlowSiHubOAuthService.status(rejected.signal, 401)).toMatchObject({ loggedIn: true })
    expect(rejected.signal.aborted).toBe(true)
    await expect(resolve('fixture-default')).rejects.toMatchObject({ code: 'model_unavailable' })
    const recovered = await resolve('fixture-extra')
    expect(recovered?.format).toBe('openai_responses')
    await echoFlowSiHubOAuthService.status(rejected.signal, 401)
    expect(recovered?.signal.aborted).toBe(false)
    expect(resources.map(entry => entry.path)).toEqual(['/api/v1/app-oauth/me', '/api/v1/app-oauth/channel', '/v1/models'])
  })

  test.each(['sync', 'list'])('a verified %s after a catalog 401 still retires the saved pick across restart', async action => {
    const saved = await login()
    const source = saved.credentialSource
    if (source?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    catalogStatus = 401
    expect(await (await syncCatalog()).json()).toEqual({ error: 'invalid_grant' })
    expect((await (await api(route, 'GET')).json()).requiresModelSelection).not.toBe(true)
    catalogStatus = 200
    models = action === 'sync' ? [] : [catalog[0]!]
    if (action === 'sync') {
      expect((await syncCatalog()).status).toBe(409)
    } else {
      expect(await (await api(route + '/models', 'POST', grantOf(saved))).json()).toEqual({ models })
    }
    const restarted = new EchoFlowSiHubOAuthService()
    expect(restarted.canRunModel(source, saved.models.main)).toBe(false)
    expect(models).toEqual([...restarted.selectionModels(source)])
    expect(await providers.getProvider(saved.id)).toEqual(saved)
    expect(inference).toEqual([])
  })

  test.each([200, 401])('a late catalog %d cannot override a newer authorization decision', async status => {
    const saved = await login()
    const source = saved.credentialSource
    if (source?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const initial = await echoFlowSiHubOAuthService.resolveInference(source, saved.models.main)
    const { started, release } = pauseResource('/v1/models', status)
    const late = syncCatalog()
    await started
    try {
      catalogStatus = status === 200 ? 401 : 200
      expect((await syncCatalog()).ok).toBe(catalogStatus === 200)
    } finally {
      release()
    }
    expect((await late).ok).toBe(false)
    expect(initial?.signal.aborted).toBe(catalogStatus === 401)
    channelStatus = 503
    expect((await send(saved.models.main, saved.id)).status).toBe(catalogStatus === 401 ? 503 : 200)
    expect(inference).toHaveLength(catalogStatus === 401 ? 0 : 1)
  })

  test('an unsaved model listing supersedes old proxy decisions and a later malformed listing cannot restore them', async () => {
    const { credentialSource } = await login()
    if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const resolve = () => echoFlowSiHubOAuthService.resolveInference(credentialSource, 'fixture-extra')
    const first = await resolve()
    const request = { subject: profile.sub, bindingId: profile.binding.id }
    models = [catalog[1]!]
    expect((await api(route + '/models', 'POST', request)).ok).toBe(true)
    expect(first?.signal.aborted).toBe(true)
    models = [...catalog, { id: 'fixture-extra', protocol: 'anthropic_messages' }]
    expect(await (await api(route + '/models', 'POST', request)).json()).toEqual({ error: 'invalid_catalog' })
    await expect(resolve()).rejects.toMatchObject({ code: 'model_unavailable' })
  })

  test.each([
    { client_id: 'other' }, { base_url: 'https://other.example' }, { group_id: 2 },
    { api_key: '' }, { api_key: 'sk-app.other-9999' },
  ])('rejects a mismatched channel %p before listing models or replacing the saved grant', async fields => {
    await login()
    const previous = await readFile(credentials, 'utf8')
    resources.length = 0
    channelData = { ...channel, ...fields }
    expect(await (await complete((await start()).callback)).json()).toEqual({ error: 'invalid_grant' })
    expect(resources.map(item => item.path)).toEqual(['/api/v1/app-oauth/me', '/api/v1/app-oauth/channel'])
    expect(await readFile(credentials, 'utf8')).toBe(previous)
    expect(revocations).toEqual(['art_fake-2'])
  })

  test('rejects a new grant without channel access before any resource call', async () => {
    issuedScope = legacyScope
    expect(await (await complete((await start()).callback)).json()).toEqual({ error: 'invalid_grant' })
    expect(resources).toEqual([])
    expect(revocations).toEqual(['art_fake-1'])
    expect(await Bun.file(credentials).exists()).toBe(false)
  })

  test.each(['profile', 'binding group', 'channel'])('an incomplete %s blocks use without erasing the saved grant', async part => {
    const saved = await login()
    const previous = await readFile(credentials, 'utf8')
    if (part === 'profile') me = {}
    if (part === 'binding group') me.binding = { ...profile.binding, group_id: undefined }
    if (part === 'channel') channelData = {}

    const status = await api(route, 'GET')
    expect(status.status).toBe(503)
    expect(await status.json()).toEqual({ error: 'unavailable' })
    await expect(providers.checkAuthStatus(saved.id)).rejects.toThrow('unavailable')
    expect(await readFile(credentials, 'utf8')).toBe(previous)
    expect(await providers.getProvider(saved.id)).toEqual(saved)

    me = { ...profile }
    channelData = { ...channel, api_key: 'sk-app.recovered-1234' }
    expect((await send('fixture-default', saved.id)).ok).toBe(true)
    expect(inference.map(entry => entry.authorization)).toEqual(['Bearer sk-app.recovered-1234'])
    expect(grants).toHaveLength(1)
  })

  test.each(['profile', 'channel', 429, 503])('revalidates the rotated grant after a %p failure across restart', async failure => {
    const { credentialSource } = await login()
    if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    await expire()
    if (failure === 'profile') me = {}
    if (failure === 'channel') channelData = {}
    if (typeof failure === 'number') {
      profileStatus = failure
      profileError = 'invalid_token'
    }
    const results = await Promise.all([api(route, 'GET'), api(route, 'GET')])
    const expectedStatus = failure === 429 ? 429 : 503
    expect(results.map(response => response.status)).toEqual([expectedStatus, expectedStatus])
    const pending = JSON.parse(await readFile(credentials, 'utf8'))
    expect(pending).toMatchObject({
      accessToken: 'aat.fake-2', refreshToken: expect.stringMatching(/\.art_fake-2$/),
      pendingValidation: true, future: { keep: true },
    })
    const restarted = new EchoFlowSiHubOAuthService()
    await expect(restarted.accessToken(credentialSource)).rejects.toThrow('unavailable')
    me = { ...profile }
    channelData = { ...channel, api_key: 'sk-app.recovered-1234' }
    profileStatus = 200
    profileError = undefined
    expect(await restarted.accessToken(credentialSource)).toBe('sk-app.recovered-1234')
    expect(JSON.parse(await readFile(credentials, 'utf8'))).toEqual({ ...pending, pendingValidation: false })
    expect(grants).toHaveLength(2)
  })

  test('keeps a rotated grant pending when channel retrieval fails and never uses the old key', async () => {
    const saved = await login()
    await expire()
    channelStatus = 503
    await expect(providers.checkAuthStatus(saved.id)).rejects.toThrow('unavailable')
    expect(JSON.parse(await readFile(credentials, 'utf8'))).toMatchObject({ pendingValidation: true, accessToken: 'aat.fake-2' })
    channelStatus = 200
    channelData.api_key = 'sk-app.reissued-1234'
    expect((await send('fixture-default', saved.id)).ok).toBe(true)
    expect(inference.map(entry => entry.authorization)).toEqual(['Bearer sk-app.reissued-1234'])
    expect(grants).toHaveLength(2)
  })

  test('retries a temporary profile failure only for the original browser callback', async () => {
    const { claim, receive } = await browserLogin()
    const callback = await receive()
    profileStatus = 503
    expect(await (await claim(callback)).json()).toEqual({ pending: true, syncFailed: true })
    expect(revocations).toEqual([])
    expect(await Bun.file(credentials).exists()).toBe(false)
    expect((await providers.listProviders()).providers).toEqual([])
    profileStatus = 200
    expect((await claim(callback.replace('fixture-code', 'other-code'))).status).toBe(400)
    expect((await claim(callback.replace('code=fixture-code', 'error=access_denied'))).status).toBe(400)
    expect(await (await claim(callback)).json()).toEqual({ ok: true })
    expect(grants).toHaveLength(1)
    expect(resources.map(item => item.path)).toEqual([
      '/api/v1/app-oauth/me', '/api/v1/app-oauth/me', '/api/v1/app-oauth/channel', '/v1/models',
    ])
    expect(revocations).toEqual([])
    expect((await providers.listProviders()).providers).toHaveLength(1)
  })

  test('can retry temporary channel lookup failures without exchanging the browser code twice', async () => {
    const { claim, receive } = await browserLogin()
    const callback = await receive()
    channelStatus = 503
    expect(await (await claim(callback)).json()).toEqual({ pending: true, syncFailed: true })
    expect(await Bun.file(credentials).exists()).toBe(false)
    channelStatus = 200
    expect(await (await claim(callback)).json()).toEqual({ ok: true })
    expect(grants).toHaveLength(1)
    expect(resources.map(item => item.path)).toEqual([
      '/api/v1/app-oauth/me', '/api/v1/app-oauth/channel', '/api/v1/app-oauth/channel', '/v1/models',
    ])
  })

  test('a malformed profile also blocks an unexpired legacy bearer until it can be revalidated', async () => {
    const { credentialSource } = await login()
    if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const old = JSON.parse(await readFile(credentials, 'utf8'))
    delete old.scope
    await writeFile(credentials, JSON.stringify(old))
    me = {}
    expect((await api(route, 'GET')).status).toBe(503)
    const restarted = new EchoFlowSiHubOAuthService()
    await expect(restarted.accessToken(credentialSource)).rejects.toThrow('unavailable')
    me = { ...profile }
    expect(await restarted.accessToken(credentialSource)).toBe('aat.fake-1')
    expect(grants).toHaveLength(1)
  })

  test('keeps pre-channel OAuth sessions usable through refresh until reauthorization', async () => {
    const saved = await login()
    await expire()
    const old = JSON.parse(await readFile(credentials, 'utf8'))
    delete old.scope
    await writeFile(credentials, JSON.stringify(old))
    issuedScope = legacyScope
    resources.length = 0
    expect((await send('fixture-default', saved.id)).ok).toBe(true)
    expect(inference[0]?.authorization).toBe('Bearer aat.fake-2')
    expect(resources.map(item => item.path)).toEqual(['/api/v1/app-oauth/me'])
    expect(JSON.parse(await readFile(credentials, 'utf8'))).toMatchObject({ future: { keep: true } })
    if (saved.credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    resources.length = 0
    const restarted = new EchoFlowSiHubOAuthService()
    expect(await restarted.accessToken(saved.credentialSource)).toBe('aat.fake-2')
    expect(resources).toEqual([])
    expect(await restarted.status()).toMatchObject({ loggedIn: true })
    expect(resources.map(item => item.path)).toEqual(['/api/v1/app-oauth/me'])
    issuedScope = scope
    expect((await login()).id).toBe(saved.id)
    expect((await send('fixture-default', saved.id)).ok).toBe(true)
    expect(inference[1]?.authorization).toBe('Bearer ' + channelKey)
  })

  test('a pre-channel rotation cannot restore a model already removed by a verified listing', async () => {
    const saved = await login()
    const old = JSON.parse(await readFile(credentials, 'utf8'))
    delete old.scope
    await writeFile(credentials, JSON.stringify(old))
    issuedScope = legacyScope
    models = [catalog[0]!]
    expect((await syncCatalog()).status).toBe(409)
    await expire()
    expect((await send(saved.models.main, saved.id)).status).toBe(409)
    expect(inference).toEqual([])
    expect((await send('fixture-extra', saved.id)).ok).toBe(true)
    expect(inference[0]?.authorization).toBe('Bearer aat.fake-2')
  })

  test('edits only a verified binding, preserves the model on reauthorization and rejects protocol conflicts', async () => {
    const previous = await login()
    const selected = { subject: profile.sub, bindingId: profile.binding.id, model: 'fixture-extra' }
    const save = (body: unknown) => api(route + '/models', 'POST', body, false, false)
    expect((await save({ ...selected, bindingId: 'other' })).ok).toBe(false)
    expect((await save({ ...selected, model: 'Fixture-extra' })).ok).toBe(false)
    expect((await save(selected)).ok).toBe(true)
    expect(await providers.getProvider(previous.id)).toMatchObject({ apiFormat: 'openai_responses', models: { main: 'fixture-extra' } })
    expect(await login()).toMatchObject({ id: previous.id, models: { main: 'fixture-extra' } })
    models = [...catalog, { id: 'fixture-extra', protocol: 'anthropic_messages' }]
    expect((await save(selected)).ok).toBe(false)
    expect((await providers.listProviders()).providers).toHaveLength(1)
  })

  test.each(['inactive', 'active main', 'active pick', 'no explicit pick'])(
    'reauthorization keeps the new login and retired %s visible until a verified replacement is selected', async state => {
      const first = await login()
      const active = state !== 'inactive'
      const selected = state === 'active pick' ? 'fixture-extra' : first.models.main
      if (active) await providers.activateProvider(first.id, undefined, selected)
      if (state === 'no explicit pick') await providers.updateManagedSettings({ model: undefined })
      const { binding, reference } = await openProcess(first.id)
      try {
        const target = { subject: profile.sub, bindingId: 'b_2' }
        me.binding = { ...profile.binding, id: target.bindingId }
        channelData = { ...channel, default_model: 'paid-default', api_key: 'sk-app.updated-1234' }
        models = [{ id: 'paid-default', protocol: 'openai_responses' }, { id: 'my-pick', protocol: 'anthropic_messages' }]
        if (state === 'active pick') models.push(catalog[1]!)
        const session = await browserLogin()
        expect(await (await session.claim(await session.receive())).json()).toEqual({ ok: true })
        expect(await (await api(route, 'GET')).json()).toMatchObject({ loggedIn: true, ...target })
        expect(await providers.getProvider(first.id)).toMatchObject({
          models: { main: 'fixture-default' }, credentialSource: { ...target, models },
        })
        expect((await providers.listProviders()).activeId).toBe(active ? first.id : null)
        expect((await send(selected, reference)).status).toBe(410)
        expect((await send(selected, first.id)).ok).toBe(false)
        if (active) {
          expect(await (await api('/api/models/current', 'GET')).json()).toMatchObject({
            providerId: first.id, model: { id: selected },
          })
          expect((await send(selected)).ok).toBe(false)
        } else {
          expect((await api('/api/providers/' + first.id + '/activate')).status).toBe(409)
          expect((await providers.listProviders()).activeId).toBeNull()
        }
        const file = join(directory, 'providers.json')
        const before = await readFile(file)
        const sync = await api(route + '/models', 'POST', { ...target, sync: true })
        expect(sync.status).toBe(409)
        expect(await sync.json()).toEqual({ error: 'model_unavailable' })
        expect(await readFile(file)).toEqual(before)
        expect(await (await api(route + '/models', 'POST', target)).json()).toEqual({ models })
        expect(inference).toEqual([])
        expect((await api(route + '/models', 'POST', { ...target, model: 'my-pick' })).ok).toBe(true)
        expect((await providers.getProvider(first.id)).models.main).toBe('my-pick')
        expect((await providers.listProviders()).activeId).toBe(active ? first.id : null)
        if (active) expect((await providers.getManagedSettings()).model).toBe('my-pick')
        expect((await send('my-pick', first.id)).ok).toBe(true)
        expect(inference).toEqual([{ url: issuer + '/v1/messages', authorization: 'Bearer sk-app.updated-1234' }])
        expect(revocations).toEqual([])
      } finally {
        binding.controller.abort()
      }
    },
  )

  test('a selection waiting for the model catalog cannot recreate a provider deleted in flight', async () => {
    const saved = await login()
    const target = { ...grantOf(saved), model: 'fixture-extra' }
    const { started, release } = pauseResource('/v1/models')
    const selecting = api(route + '/models', 'POST', target)
    await started
    try {
      await providers.deleteProvider(saved.id)
    } finally {
      release()
    }
    const response = await selecting
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'model_unavailable' })
    expect((await providers.listProviders()).providers).toEqual([])

    // A new selection made with no provider is an explicit request to restore it.
    expect((await api(route + '/models', 'POST', target)).status).toBe(200)
    const restored = await providers.listProviders()
    expect(restored.activeId).toBeNull()
    expect(restored.providers).toHaveLength(1)
    expect(restored.providers[0]!.id).not.toBe(saved.id)
    expect(restored.providers[0]!.models.main).toBe(target.model)
  })

  test('an explicit model selection can recreate a missing provider without activating it', async () => {
    const saved = await login()
    await providers.deleteProvider(saved.id)
    const target = { subject: profile.sub, bindingId: profile.binding.id }
    expect((await syncCatalog()).status).toBe(409)
    expect(await (await api(route + '/models', 'POST', target)).json()).toEqual({ models: catalog })
    expect((await providers.listProviders()).providers).toEqual([])
    expect((await api(route + '/models', 'POST', { ...target, model: 'fixture-extra' })).ok).toBe(true)
    const { activeId, providers: entries } = await providers.listProviders()
    expect(activeId).toBeNull()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.id).not.toBe(saved.id)
    expect(entries[0]).toMatchObject({ models: { main: 'fixture-extra' }, credentialSource: target })
  })

  test('a valid active pick survives reauthorization without accepting a new paid gateway default', async () => {
    const saved = await login()
    await providers.activateProvider(saved.id, undefined, 'fixture-extra')
    channelData.default_model = 'paid-default'
    models = [{ id: 'paid-default', protocol: 'openai_responses' }, { id: 'fixture-extra', protocol: 'anthropic_messages' }]
    expect(await login()).toMatchObject({
      id: saved.id, models: { main: 'fixture-default' }, credentialSource: { models },
    })
    expect(await (await api('/api/models/current', 'GET')).json()).toMatchObject({
      providerId: saved.id, model: { id: 'fixture-extra' },
    })
    expect((await syncCatalog()).status).toBe(409)
    expect((await send(saved.models.main)).ok).toBe(false)
    expect((await send('fixture-extra')).ok).toBe(true)
    expect(inference).toEqual([{ url: issuer + '/v1/messages', authorization: 'Bearer ' + channelKey }])
    expect((await providers.getManagedSettings()).env).toMatchObject({ ANTHROPIC_MODEL: 'fixture-default' })
  })

  test('browser callback returns the authorization code to the initiating desktop for one exchange', async () => {
    const { state, claim, receive } = await browserLogin()
    const callback = await receive()
    const invalid = new URL(callback)
    invalid.searchParams.set('state', 'x'.repeat(43))
    expect((await claim(invalid.href)).status).toBe(400)
    const results = await Promise.all([claim(callback), claim(callback)])
    expect(results.map(r => r.status).sort()).toEqual([200, 400])
    expect(grants).toHaveLength(1)
    expect((await providers.listProviders()).providers[0]?.credentialSource?.kind).toBe('echoflowsihub-app-oauth')
  })

  test.each(['/me', '/channel', '/v1/models'])('a browser %s rate limit retries just that stage on the same callback', async path => {
    const { claim, receive } = await browserLogin()
    const callback = await receive()
    limitResourceOnce(path, { 'retry-after': '60' })
    const start = Date.now()
    const clock = spyOn(Date, 'now').mockReturnValue(start)
    try {
      const pending = await claim(callback)
      expect(pending.status).toBe(200)
      expect(await pending.json()).toEqual({ pending: true, syncFailed: true })
      expect(await Bun.file(credentials).exists()).toBe(false)
      expect((await claim(callback + '&extra=1')).status).toBe(400)
      const before = resources.length
      for (const elapsed of [0, 59_999]) {
        clock.mockReturnValue(start + elapsed)
        const early = await claim(callback)
        expect(early.status).toBe(200)
        expect(await early.json()).toEqual({ pending: true, syncFailed: true })
        expect(resources).toHaveLength(before)
        expect(grants).toHaveLength(1)
        expect(revocations).toEqual([])
        expect(await Bun.file(credentials).exists()).toBe(false)
      }
      clock.mockReturnValue(start + 60_000)
      expect(await (await claim(callback)).json()).toEqual({ ok: true })
    } finally {
      clock.mockRestore()
    }
    const stages = ['/api/v1/app-oauth/me', '/api/v1/app-oauth/channel', '/v1/models']
    expect(resources.map(item => item.path)).toEqual(stages.flatMap(stage => stage.endsWith(path) ? [stage, stage] : [stage]))
    expect(grants).toHaveLength(1)
    expect(revocations).toEqual([])
  })

  test('browser retry waits for the longer delay across HTTP date, fractional seconds and milliseconds', async () => {
    const { claim } = await browserLogin()
    const start = Math.ceil(Date.now() / 1000) * 1000
    const clock = spyOn(Date, 'now').mockReturnValue(start)
    const pending = { pending: true, syncFailed: true }
    try {
      limitResourceOnce('/channel', { 'Retry-After': new Date(start + 2000).toUTCString(), 'Retry-After-Ms': '10' })
      expect(await (await claim()).json()).toEqual(pending)
      clock.mockReturnValue(start + 1999)
      expect(await (await claim()).json()).toEqual(pending)
      expect(resources).toHaveLength(2)
      clock.mockReturnValue(start + 2000)
      limitResourceOnce('/channel', { 'retry-after': '0.1', 'retry-after-ms': '500.5' })
      expect(await (await claim()).json()).toEqual(pending)
      clock.mockReturnValue(start + 2500)
      expect(await (await claim()).json()).toEqual(pending)
      expect(resources).toHaveLength(3)
      clock.mockReturnValue(start + 2501)
      expect(await (await claim()).json()).toEqual({ ok: true })
      expect(resources.map(item => item.path)).toEqual([
        '/api/v1/app-oauth/me', '/api/v1/app-oauth/channel', '/api/v1/app-oauth/channel',
        '/api/v1/app-oauth/channel', '/v1/models',
      ])
      expect(grants).toHaveLength(1)
    } finally {
      clock.mockRestore()
    }
  })

  test.each(['cancel', 'expire'])('a browser 429 wait cannot outlive %s or block the next login', async action => {
    const { claim, state } = await browserLogin()
    limitResourceOnce('/me', { 'retry-after-ms': '900000' })
    expect(await (await claim()).json()).toEqual({ pending: true, syncFailed: true })
    expect(await (await claim()).json()).toEqual({ pending: true, syncFailed: true })
    if (action === 'cancel') {
      expect((await api(route + '/cancel', 'POST', { state })).ok).toBe(true)
    } else {
      const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000)
      try {
        expect(await (await claim()).json()).toEqual({ error: 'cancelled' })
      } finally {
        clock.mockRestore()
      }
    }
    expect((await claim()).status).toBe(400)
    expect(resources).toHaveLength(1)
    expect(revocations).toEqual(['art_fake-1'])
    expect(await Bun.file(credentials).exists()).toBe(false)
    const next = await browserLogin()
    expect(await (await next.claim()).json()).toEqual({ ok: true })
    expect(grants).toHaveLength(2)
  })

  test('a browser 429 without a trustworthy delay retains explicit same-callback retry', async () => {
    const { claim } = await browserLogin()
    limitResourceOnce('/v1/models', { 'retry-after': 'private detail', 'retry-after-ms': '60000 ms' })
    expect(await (await claim()).json()).toEqual({ pending: true, syncFailed: true })
    expect(await (await claim()).json()).toEqual({ ok: true })
    expect(resources.filter(item => item.path === '/v1/models')).toHaveLength(2)
    expect(grants).toHaveLength(1)
  })

  test('retries only the catalog after a browser exchange and commits the grant once', async () => {
    const { claim, receive } = await browserLogin()
    const callback = await receive()
    catalogStatus = 503
    const failed = await claim(callback)
    expect(failed.status).toBe(200)
    expect(await failed.json()).toEqual({ pending: true, syncFailed: true })
    expect(await Bun.file(credentials).exists()).toBe(false)
    expect((await providers.listProviders()).providers).toEqual([])
    expect(await (await api(route, 'GET')).json()).toEqual({ loggedIn: false })
    const invalid = new URL(callback)
    invalid.searchParams.set('state', 'x'.repeat(43))
    expect((await claim(invalid.href)).status).toBe(400)
    waitForCatalog = async () => { throw new Error('connection reset') }
    expect(await (await claim(callback)).json()).toEqual({ pending: true, syncFailed: true })
    waitForCatalog = undefined
    catalogStatus = 200
    const results = await Promise.all([claim(callback), claim(callback)])
    expect(results.map(r => r.status).sort()).toEqual([200, 400])
    expect(await results.find(r => r.ok)!.json()).toEqual({ ok: true })
    expect((await claim(callback)).status).toBe(400)
    expect(resources.map(item => item.path)).toEqual([
      '/api/v1/app-oauth/me', '/api/v1/app-oauth/channel', '/v1/models', '/v1/models', '/v1/models',
    ])
    expect(grants).toHaveLength(1)
    expect(revocations).toEqual([])
    expect((await providers.listProviders()).providers).toHaveLength(1)
    expect(JSON.parse(await readFile(credentials, 'utf8')).accessToken).toBe('aat.fake-1')
  })

  test('a valid empty first catalog gives the browser a distinct error and never creates a provider', async () => {
    models = []
    const { claim, receive } = await browserLogin()
    const callback = await receive()
    const result = await claim(callback)
    expect(result.status).toBe(409)
    expect(await result.json()).toEqual({ error: 'no_models' })
    expect((await claim(callback)).status).toBe(400)
    expect(grants).toHaveLength(1)
    expect(revocations).toEqual(['art_fake-1'])
    expect(await (await api(route, 'GET')).json()).toEqual({ loggedIn: false })
    expect((await providers.listProviders()).providers).toEqual([])
  })

  test.each([
    { data: null }, { data: [], error: 'private fixture detail' }, { code: 403, data: [] },
    { data: [{ id: 'bad', protocol: 'other' }] }, { data: [{ id: channelKey }] },
  ])('an untrusted catalog is never treated as a verified empty model list %#', async payload => {
    const adapter = axios.getAdapter(axios.defaults.adapter)
    axios.defaults.adapter = async config => {
      const response = await adapter(config)
      return config.url?.endsWith('/v1/models') ? { ...response, data: payload } : response
    }
    const result = await complete((await start()).callback)
    expect(result.status).toBe(400)
    expect(await result.json()).toEqual({ error: 'invalid_catalog' })
    expect(revocations).toEqual(['art_fake-1'])
    expect(await Bun.file(credentials).exists()).toBe(false)
  })

  test.each(['cancel', 'expire', 'replace', 'invalid', 'empty'] as const)('cleans up a pending browser grant on %s and preserves the signed-in account', async action => {
    await login()
    const previous = await readFile(credentials, 'utf8')
    const index = await readFile(join(directory, 'providers.json'), 'utf8')
    const { state, claim, receive } = await browserLogin()
    const callback = await receive()
    catalogStatus = 503
    expect(await (await claim(callback)).json()).toEqual({ pending: true, syncFailed: true })
    expect(revocations).toEqual([])
    expect(await readFile(credentials, 'utf8')).toBe(previous)
    if (action === 'cancel') {
      await api(route + '/cancel', 'POST', { state })
    } else if (action === 'expire') {
      const later = Date.now() + 301_000
      const now = spyOn(Date, 'now').mockReturnValue(later)
      try {
        expect((await claim(callback)).status).toBe(400)
      } finally {
        now.mockRestore()
      }
    } else if (action === 'replace') {
      await start()
    } else {
      catalogStatus = 200
      models = action === 'empty' ? [] : [{ id: 'invalid', protocol: 'unsupported' }]
      expect(await (await claim(callback)).json()).toEqual({ error: action === 'empty' ? 'no_models' : 'invalid_catalog' })
    }
    expect((await claim(callback)).status).toBe(400)
    expect(revocations).toEqual(['art_fake-2'])
    expect(grants).toHaveLength(2)
    expect(await readFile(credentials, 'utf8')).toBe(previous)
    expect(await readFile(join(directory, 'providers.json'), 'utf8')).toBe(index)
  })

  test('cancelling a catalog retry rejects a late success and revokes once', async () => {
    const { state, claim, receive } = await browserLogin()
    const callback = await receive()
    catalogStatus = 503
    expect(await (await claim(callback)).json()).toEqual({ pending: true, syncFailed: true })
    catalogStatus = 200
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    waitForCatalog = () => { started.resolve(); return gate.promise }
    const retry = claim(callback)
    await started.promise
    try {
      await api(route + '/cancel', 'POST', { state })
    } finally {
      gate.resolve()
    }
    expect(await (await retry).json()).toEqual({ error: 'cancelled' })
    expect(revocations).toEqual(['art_fake-1'])
    expect(await Bun.file(credentials).exists()).toBe(false)
    expect((await providers.listProviders()).providers).toEqual([])
  })

  test('cancelling a pending grant never revokes the refresh token of the active account', async () => {
    await login()
    issuedRefreshToken = 'art_fake-1'
    const { state, claim, receive } = await browserLogin()
    const callback = await receive()
    catalogStatus = 503
    expect(await (await claim(callback)).json()).toEqual({ pending: true, syncFailed: true })
    await api(route + '/cancel', 'POST', { state })
    expect(revocations).toEqual([])
    expect(await (await api(route, 'GET')).json()).toMatchObject({ loggedIn: true })
    expect(JSON.parse(await readFile(credentials, 'utf8')).accessToken).toBe('aat.fake-1')
  })

  test('logout cancels the pending browser grant and revokes both distinct refresh tokens', async () => {
    await login()
    const { claim, receive } = await browserLogin()
    const callback = await receive()
    catalogStatus = 503
    expect(await (await claim(callback)).json()).toEqual({ pending: true, syncFailed: true })
    expect(await (await api(route, 'DELETE')).json()).toEqual({ revoked: true })
    expect(revocations.sort()).toEqual(['art_fake-1', 'art_fake-2'])
    expect((await claim(callback)).status).toBe(400)
    expect(await Bun.file(credentials).exists()).toBe(false)
  })

  test.each(['profile', 'denied', 'legacy', 'legacy profile'] as const)('does not retry a %s failure via browser claim', async kind => {
    if (kind === 'profile') profileStatus = 401
    else if (kind === 'legacy profile') profileStatus = 503
    else catalogStatus = kind === 'denied' ? 403 : 503
    if (kind === 'legacy' || kind === 'legacy profile') {
      const session = await start()
      expect((await complete(session.callback)).status).toBe(503)
      expect((await complete(session.callback)).status).toBe(400)
    } else {
      const { claim, receive } = await browserLogin()
      const callback = await receive()
      expect((await claim(callback)).ok).toBe(false)
      expect((await claim(callback)).status).toBe(400)
    }
    expect(grants).toHaveLength(1)
    expect(revocations).toEqual(['art_fake-1'])
    expect(await Bun.file(credentials).exists()).toBe(false)
  })

  describe('standalone SiHub CLI', () => {
    const primary = { url: issuer + '/v1/messages', authorization: 'Bearer ' + channelKey }
    let saved: Awaited<ReturnType<typeof login>>
    let env: NodeJS.ProcessEnv

    beforeEach(async () => {
      env = { ...process.env }
      delete process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST
      saved = await login()
      await providers.activateProvider(saved.id)
    })

    afterEach(async () => {
      stopStandaloneProviderProxyForTests()
      await drainTraceCaptureForTests()
      clearTraceCaptureStateForTests()
      await diagnosticsService.drainForMigration()
      for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
      Object.assign(process.env, env)
    })

    async function openCli() {
      applySafeConfigEnvironmentVariables()
      const base = new URL(process.env.ANTHROPIC_BASE_URL!)
      const safeModel = process.env.ANTHROPIC_MODEL
      if (!safeModel) throw new Error('Missing CLI model after safe environment setup')
      expect(base.hostname).toBe('127.0.0.1')
      expect(process.env.ANTHROPIC_API_KEY).toBe('proxy-managed')
      expect(base.pathname).toMatch(/^\/proxy\/providers\/~process-/)
      applyConfigEnvironmentVariables()
      const model = getMainLoopModel()
      expect(model).toBe(safeModel)
      const client = await getAnthropicClient({
        model, maxRetries: 0,
        fetchOverride: async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input))
          if (url.origin !== base.origin) throw new Error('Unexpected CLI destination')
          return originalFetch(input, { ...init, redirect: 'error' })
        },
      })
      expect(client.baseURL).toBe(base.href)
      return {
        client,
        base: client.baseURL, model,
        send: async () => client.beta.messages.create({ model, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
      }
    }

    test.each([
      ['fixture-default', 429, '/v1/messages'],
      ['fixture-extra', 503, '/v1/responses'],
    ] as const)('a shared SiHub budget respects both wait headers for %s HTTP %d on %s', async (model, status, endpoint) => {
      const { client } = await openCli()
      const upstream = globalThis.fetch
      let sends = 0
      globalThis.fetch = (async (input, init) => {
        if (String(input) !== issuer + endpoint) return upstream(input, init)
        sends++
        return Response.json({ error: { message: 'busy' } }, {
          status, headers: { 'retry-after': '5', 'retry-after-ms': '250' },
        })
      }) as typeof fetch
      const budget = { remaining: 2 }
      const run = withRetry(async () => client, async current => {
        await current.beta.messages.create({ model, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] })
      }, { model, thinkingConfig: { type: 'disabled' }, apiAttemptBudget: budget })
      try {
        const first = await run.next().catch((error: unknown) => {
          if (error instanceof CannotRetryError) return error
          throw error
        })
        expect(sends).toBe(1)
        expect(budget.remaining).toBe(1)
        if (first instanceof CannotRetryError) {
          expect(first.originalError).toMatchObject({ status })
        } else {
          if (first.done) throw new Error('Unexpected success after a rejected request')
          expect(first.value.retryInMs).toBeGreaterThanOrEqual(5000)
        }
      } finally {
        globalThis.fetch = upstream
        await run.return(undefined)
      }
    })

    test('keeps the binding across /clear and a default change before the first request', async () => {
      const other = await providers.addProvider({
        name: 'Other', presetId: 'custom', baseUrl: 'https://other.invalid', apiKey: 'sk-fixture',
        apiFormat: 'openai_chat', models: saved.models,
      })
      const first = await openCli()
      const id = getSessionId()
      const dir = getSessionProjectDir()
      try {
        const { clearConversation } = await import('../../commands/clear/conversation.js')
        await clearConversation({ setMessages() {}, readFileState: createFileStateCacheWithSizeLimit() })
        expect(getSessionId()).not.toBe(id)
        const next = await openCli()
        expect(next.base).toBe(first.base)
        await providers.activateProvider(other.id)
        applyConfigEnvironmentVariables()
        expect(process.env.ANTHROPIC_BASE_URL).not.toBe(first.base)
        await first.send()
        await next.send()
        expect(inference).toEqual([primary, primary])
      } finally {
        switchSession(id, dir)
      }
    })

    test('sends an explicitly activated off-slot model to its own protocol', async () => {
      const activation = await api('/api/providers/' + saved.id + '/activate', 'POST', { selectModelId: 'fixture-extra' })
      expect(await activation.json()).toMatchObject({ committedModelId: 'fixture-extra' })
      expect(await providers.getManagedSettings()).toMatchObject({ model: 'fixture-extra' })
      const cli = await openCli()
      await cli.send()
      expect({ model: cli.model, inference }).toEqual({
        model: 'fixture-extra', inference: [{ url: issuer + '/v1/responses', authorization: 'Bearer ' + channelKey }],
      })
      models = [catalog[1]!]
      await login()
      const reopened = await openCli()
      await expect(reopened.send()).rejects.toMatchObject({ status: 400 })
      expect(inference).toHaveLength(1)
    })

    test.each(['reauthorize', 'switch', 'protocol', 'logout'])('retires the old client on %s', async action => {
      const cli = await openCli()
      await cli.send()
      if (action === 'logout') {
        expect((await api(route, 'DELETE')).ok).toBe(true)
      } else if (action === 'protocol') {
        models = catalog.map(model => ({ ...model, protocol: 'openai_responses' }))
        expect((await syncCatalog()).ok).toBe(true)
      } else {
        if (action === 'switch') me.sub = 'u_18'
        channelData.api_key = 'sk-app.second-1234'
        const account = await login()
        if (action === 'switch') await providers.activateProvider(account.id)
      }
      const next = await openCli()
      expect(next.base).not.toBe(cli.base)
      await expect(cli.send()).rejects.toMatchObject({ status: 410 })
      expect(inference).toEqual([primary])
      if (action === 'logout') {
        await expect(next.send()).rejects.toMatchObject({ status: 401 })
        expect(inference).toHaveLength(1)
        return
      }
      await next.send()
      expect(inference).toEqual([primary, {
        url: issuer + (action === 'protocol' ? '/v1/responses' : '/v1/messages'),
        authorization: 'Bearer ' + channelData.api_key,
      }])
    })

    test('loads an older active provider and refreshes its pre-channel grant', async () => {
      const account = JSON.parse(await readFile(credentials, 'utf8'))
      delete account.grantId
      delete account.scope
      await writeFile(credentials, JSON.stringify(account))
      const file = join(directory, 'providers.json')
      const index = JSON.parse(await readFile(file, 'utf8'))
      delete index.providers[0].credentialSource.grantId
      await writeFile(file, JSON.stringify(index))
      issuedScope = legacyScope
      const cli = await openCli()
      await cli.send()
      await expire()
      await cli.send()
      expect(inference).toEqual([
        { url: issuer + '/v1/messages', authorization: 'Bearer aat.fake-1' },
        { url: issuer + '/v1/messages', authorization: 'Bearer aat.fake-2' },
      ])
      expect(JSON.parse(await readFile(credentials, 'utf8')).future).toEqual({ keep: true })
    })

    test('accepts token rotation but never inherits a peer reauthorization for the same binding', async () => {
      const cli = await openCli()
      await expire()
      await cli.send()
      expect(grants[1]?.form.get('grant_type')).toBe('refresh_token')
      expect((await syncCatalog()).ok).toBe(true)
      expect((await openCli()).base).toBe(cli.base)

      const peer = new EchoFlowSiHubOAuthService()
      const { redirectUri, state } = await peer.start()
      channelData.api_key = 'sk-app.peer-1234'
      // The desktop's provider registry cannot revoke the CLI's in-memory process reference.
      const authorize = () => peer.complete(redirectUri + '?code=fixture-code&state=' + state, async (source, main) => {
        const writer = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '-e', `
          import { ProviderService } from ${JSON.stringify(new URL('../services/providerService.ts', import.meta.url).href)}
          await new ProviderService().configureEchoFlowSiHub(
            ${JSON.stringify(source)}, { initialModel: ${JSON.stringify(main)} }, new AbortController().signal,
          )
        `], { env: { HOME: root, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, ECHOFLOW_DISABLE_TERMINAL_SHELL_ENV: '1' } })
        expect(writer.exitCode, writer.stderr.toString()).toBe(0)
      })

      // Publish between the standalone proxy's index check and its locked credential read.
      const resolve = echoFlowSiHubOAuthService.resolveInference.bind(echoFlowSiHubOAuthService)
      const lookup = spyOn(echoFlowSiHubOAuthService, 'resolveInference').mockImplementationOnce(async (...args) => {
        await authorize()
        return resolve(...args)
      })
      const status = () => cli.send().then(() => 200, error => error.status)
      try {
        const during = await status()
        const after = await status()
        expect({ during, after, inference }).toEqual({ during: 401, after: 410, inference: [primary] })
      } finally {
        lookup.mockRestore()
        await peer.cancel()
      }
      const next = await openCli()
      expect(next.base).not.toBe(cli.base)
      await next.send()
      expect(inference).toEqual([primary, { ...primary, authorization: 'Bearer sk-app.peer-1234' }])
    })
  })

  test('the first SiHub turn uses the selected model and cannot replay after an account switch', async () => {
    // Keep terminal startup probes out of the CLI process mock, even in a direct test run.
    process.env.ECHOFLOW_DISABLE_TERMINAL_SHELL_ENV = '1'
    resetTerminalShellEnvironmentCacheForTests()
    const service = new ConversationService({ platform: 'linux' })
    const id = crypto.randomUUID()
    const turns: Promise<Response>[] = []
    const inputs: { model: string; text: string }[] = []
    // Let the mock CLI use only the route, model and user frame it received at startup.
    const spawn = spyOn(Bun, 'spawn').mockImplementation(((args: string[], { env }: { env: NodeJS.ProcessEnv }) => {
      const exit = Promise.withResolvers<number>()
      const reference = new URL(env.ANTHROPIC_BASE_URL!).pathname.split('/').pop()!
      const model = args[args.indexOf('--model') + 1]!
      queueMicrotask(() => service.attachSdkConnection(id, { send(line) {
        const frame = JSON.parse(line)
        if (frame.type !== 'user') return
        inputs.push({ model, text: frame.message.content[0].text })
        turns.push(send(model, reference, [frame.message]))
      } }))
      return { exited: exit.promise, kill: () => exit.resolve(143) }
    }) as unknown as typeof Bun.spawn)
    const firstTurn = async (providerId: string, text: string) => {
      await service.startSession(id, root, 'ws://127.0.0.1/sdk/' + id + '?token=fixture', { providerId, model: 'fixture-extra' })
      expect(await service.sendMessage(id, text)).toBe(true)
      const response = await turns.at(-1)
      expect(response?.status).toBe(200)
      expect(await response?.json()).toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
      service.handleSdkPayload(id, JSON.stringify({ type: 'result', is_error: false }))
    }
    try {
      const first = await login()
      expect(first.models.main).toBe('fixture-default')
      await firstTurn(first.id, 'hello first')
      expect(inference).toEqual([{ url: issuer + '/v1/responses', authorization: 'Bearer ' + channelKey }])
      me.sub = 'u_18'
      channelData.api_key = 'sk-app.second-1234'
      const second = await login()
      expect(service.hasSession(id)).toBe(false)
      expect(await service.sendMessage(id, 'stale')).toBe(false)
      await firstTurn(second.id, 'hello second')
      expect(inputs).toEqual([
        { model: 'fixture-extra', text: 'hello first' },
        { model: 'fixture-extra', text: 'hello second' },
      ])
      expect(inference).toHaveLength(2)
      expect(inference[1]).toEqual({ url: issuer + '/v1/responses', authorization: 'Bearer sk-app.second-1234' })
    } finally {
      spawn.mockRestore()
      resetTerminalShellEnvironmentCacheForTests()
      await service.stopAllSessionsAndWait(1000)
    }
  })

  test('equivalent sync keeps the in-flight response, tool continuation and next turn on the bound process', async () => {
    const saved = await login()
    const { reference, binding } = await openProcess(saved.id)
    const { started, release } = pauseInference()
    try {
      const pending = send(saved.models.main, reference)
      await started
      expect((await syncCatalog()).status).toBe(200)
      release()
      expect((await pending).status).toBe(200)
      expect((await syncCatalog()).status).toBe(200)
      expect((await send(saved.models.main, reference, [
        { role: 'user', content: 'start' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'fixture', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'done' }] },
      ])).status).toBe(200)
      expect((await send(saved.models.main, reference)).status).toBe(200)
      expect(inference).toHaveLength(3)
    } finally {
      release()
      binding.controller.abort()
    }
  })

  test('cancellation during inference keeps the old route retired when the session reopens', async () => {
    const saved = await login()
    const { reference, binding } = await openProcess(saved.id)
    const { started, release } = pauseInference()
    const pending = send(saved.models.main, reference)
    try {
      await started
      expect((await syncCatalog()).ok).toBe(true)
      expect(binding.controller.signal.aborted).toBe(false)
    } finally {
      binding.controller.abort()
      release()
    }
    expect((await pending).status).toBe(410)
    const reopened = await openProcess(saved.id)
    try {
      expect((await send(saved.models.main, reference)).status).toBe(410)
      expect((await send(saved.models.main, reopened.reference)).status).toBe(200)
      expect(inference).toHaveLength(2)
    } finally {
      reopened.binding.controller.abort()
    }
  })

  test('a pending SiHub process cannot inherit a replacement grant during startup', async () => {
    const saved = await login()
    const paused = Promise.withResolvers<typeof saved>()
    const lookup = spyOn(providers, 'getProvider').mockReturnValueOnce(paused.promise)
    const capture: { binding?: ProviderProcessBinding } = {}
    try {
      const opening = providers.resolveProcessProvider(saved.id, capture)
      await login()
      paused.resolve(saved)
      await expect(opening).rejects.toThrow('Provider binding expired')
      expect(capture.binding).toBeUndefined()
    } finally {
      paused.resolve(saved)
      lookup.mockRestore()
      capture.binding?.controller.abort()
    }
  })

  test('a paused provider request cannot borrow a reauthorization for the same binding while parsing the body', async () => {
    const saved = await login()
    const url = new URL('http://127.0.0.1/proxy/providers/' + saved.id + '/v1/messages')
    const req = new Request(url, { method: 'POST', body: JSON.stringify({
      model: saved.models.main, max_tokens: 64, messages: [{ role: 'user', content: 'hello' }],
    }) })
    const read = req.json.bind(req)
    const parse = spyOn(req, 'json').mockImplementationOnce(async () => {
      channelData.api_key = 'sk-app.reauthorized-1234'
      await login()
      return read()
    })
    try {
      expect((await handleProxyRequest(req, url)).status).toBe(410)
      expect(inference).toEqual([])
      expect((await send(saved.models.main, saved.id)).status).toBe(200)
      expect(inference[0]?.authorization).toBe('Bearer sk-app.reauthorized-1234')
    } finally {
      parse.mockRestore()
    }
  })

  test.each(['reauthorize', 'switch', 'logout', 'protocol'])('%s retires the previous SiHub route without replay', async action => {
    const saved = await login()
    const { reference, binding } = await openProcess(saved.id)
    try {
      expect((await send(saved.models.main, reference)).status).toBe(200)
      if (action === 'logout') {
        expect((await api(route, 'DELETE')).ok).toBe(true)
      } else if (action === 'protocol') {
        models = catalog.map(model => ({ ...model, protocol: 'openai_responses' }))
        expect((await syncCatalog()).ok).toBe(true)
      } else {
        if (action === 'switch') me.sub = 'u_18'
        expect(await (await complete((await start()).callback)).json()).toEqual({ ok: true })
      }
      expect((await send(saved.models.main, reference)).status).toBe(410)
      expect(inference).toHaveLength(1)
    } finally {
      binding.controller.abort()
    }
  })

  test('sync refreshes the verified catalog and protocol without changing the selected model or default channel', async () => {
    const saved = await login()
    const binding = { subject: profile.sub, bindingId: profile.binding.id }
    const post = (body: unknown) => api(route + '/models', 'POST', body, false, false)
    const sync = { ...binding, sync: true }
    expect((await post({ ...sync, model: 'fixture-extra' })).status).toBe(400)
    expect((await post({ ...sync, bindingId: 'other' })).status).toBe(400)
    expect((await post({ ...binding, model: 'fixture-extra' })).status).toBe(200)
    models = [{ id: 'fixture-extra', protocol: 'anthropic_messages' }, { id: 'new', protocol: 'openai_responses' }]
    const result = await post(sync)
    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({ models })
    expect(await providers.getProvider(saved.id)).toMatchObject({
      apiFormat: 'anthropic', models: { main: 'fixture-extra' }, credentialSource: { models },
    })
    expect((await providers.listProviders()).activeId).toBeNull()
    const file = join(directory, 'providers.json')
    const before = await readFile(file, 'utf8')
    for (const unavailable of [[{ id: 'Fixture-extra', protocol: 'openai_responses' }], []]) {
      models = unavailable
      const missing = await post(sync)
      expect(missing.status).toBe(409)
      expect(await missing.json()).toEqual({ error: 'model_unavailable' })
      expect(await readFile(file, 'utf8')).toBe(before)
    }
    models = catalog
    await providers.deleteProvider(saved.id)
    expect((await post(sync)).status).toBe(409)
    expect((await providers.listProviders()).providers).toEqual([])
  })

  test('a removed off-slot default asks for an explicit replacement and keeps its binding', async () => {
    const saved = await login()
    await providers.activateProvider(saved.id, undefined, 'fixture-extra')
    models = [catalog[1]!, { id: 'another', protocol: 'openai_responses' }]
    const before = await providers.getManagedSettings()
    const missing = await syncCatalog()
    expect(missing.status).toBe(409)
    expect(await missing.json()).toEqual({ error: 'model_unavailable' })
    expect(await providers.getManagedSettings()).toEqual(before)
    const binding = { subject: profile.sub, bindingId: profile.binding.id }
    expect(await (await api(route + '/models', 'POST', binding)).json()).toEqual({ models })
    expect((await api(route + '/models', 'POST', { ...binding, model: saved.models.main })).ok).toBe(true)
    expect(await providers.getManagedSettings()).toMatchObject({ model: 'fixture-default' })
    expect((await providers.listProviders()).activeId).toBe(saved.id)
    expect((await send('fixture-extra', saved.id)).status).toBe(400)
    expect(inference).toHaveLength(0)
    expect((await send('fixture-default', saved.id)).ok).toBe(true)
  })

  test('a peer status check observes a retirement on the same grant instead of restoring its earlier catalog', async () => {
    const saved = await login()
    const source = saved.credentialSource
    if (source?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const peer = new EchoFlowSiHubOAuthService()
    const previous = await peer.resolveInference(source, saved.models.main)
    expect(previous?.format).toBe('anthropic')
    models = [catalog[0]!]
    expect((await syncCatalog()).status).toBe(409)
    expect(await peer.status()).toMatchObject({ loggedIn: true, ...grantOf(saved) })
    expect(previous?.signal.aborted).toBe(true)
    expect(peer.modelFormat(source, saved.models.main)).toBeUndefined()
    models = catalog
    const next = await login()
    expect(grantOf(next).grantId).not.toBe(grantOf(saved).grantId)
    if (next.credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing updated OAuth reference')
    expect(new EchoFlowSiHubOAuthService().modelFormat(next.credentialSource, saved.models.main)).toBe('anthropic')
  })

  test('a cold read-only listing offers replacements after restart without authorizing them for inference', async () => {
    const saved = await login()
    const source = saved.credentialSource
    if (source?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const replacements = [{ id: 'replacement', protocol: 'openai_responses' as const }]
    models = replacements
    const reader = new EchoFlowSiHubOAuthService()
    expect(await reader.syncModels(source.subject, source.bindingId, new AbortController().signal)).toEqual(replacements)
    const restarted = new EchoFlowSiHubOAuthService()
    expect(restarted.modelFormat(source, saved.models.main)).toBeUndefined()
    expect(restarted.selectionModels(source)).toEqual(replacements)
    expect(await (await api(route, 'GET')).json()).toMatchObject({
      loggedIn: true, ...grantOf(saved), requiresModelSelection: true, availableModels: ['replacement'],
    })
    await expect(restarted.resolveInference(source, 'replacement')).rejects.toMatchObject({ code: 'model_unavailable' })
    expect(await providers.getProvider(saved.id)).toEqual(saved)
    expect(inference).toEqual([])
  })

  test('the offline send check sees peer retirements, replacement grants and logout without fetching or admitting unsaved IDs', async () => {
    const saved = await login()
    const source = saved.credentialSource
    if (source?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const check = (id: string) => echoFlowSiHubOAuthService.canRunModel(source, id)
    expect(check(saved.models.main)).toBe(true)
    models = [catalog[0]!, { id: 'replacement', protocol: 'openai_responses' }]
    const peer = new EchoFlowSiHubOAuthService()
    await peer.syncModels(source.subject, source.bindingId, new AbortController().signal)
    resources.length = 0
    expect(check(saved.models.main)).toBe(false)
    expect(check('replacement')).toBe(false)
    expect(check('fixture-extra')).toBe(true)
    expect(resources).toEqual([])
    models = catalog
    await peerLogin()
    resources.length = 0
    expect(check('fixture-extra')).toBe(false)
    expect(resources).toEqual([])
    await peer.logout()
    expect(check('fixture-extra')).toBe(false)
    expect(inference).toEqual([])
  })

  test('local status rejects a grant replaced while the provider selection is being read', async () => {
    await login()
    const list = providers.listProviders.bind(providers)
    const snapshot = spyOn(ProviderService.prototype, 'listProviders').mockImplementationOnce(async () => {
      const index = await list()
      await peerLogin()
      return index
    })
    try {
      const response = await api(route, 'GET')
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: 'grant_changed' })
    } finally {
      snapshot.mockRestore()
    }
  })

  test('retirement of an unused alternative does not ask the user to replace a valid selection', async () => {
    const saved = await login()
    models = [catalog[1]!]
    expect((await api(route + '/models', 'POST', grantOf(saved))).ok).toBe(true)
    const status = await (await api(route, 'GET')).json()
    expect(status.requiresModelSelection).not.toBe(true)
    expect(status.availableModels).toEqual([saved.models.main])
    expect(await providers.getProvider(saved.id)).toEqual(saved)
  })

  test('local status checks an older active environment-only pick against the same catalog as the current model API', async () => {
    const saved = await login()
    await providers.activateProvider(saved.id)
    const settings = await providers.getManagedSettings()
    delete settings.model
    settings.env = { ...settings.env as Record<string, string>, ANTHROPIC_MODEL: 'fixture-extra' }
    const file = join(directory, 'settings.json')
    const original = JSON.stringify(settings)
    await writeFile(file, original)
    models = [catalog[1]!]
    expect((await api(route + '/models', 'POST', grantOf(saved))).ok).toBe(true)
    expect(await (await api('/api/models/current', 'GET')).json()).toMatchObject({ model: { id: 'fixture-extra' } })
    expect(await (await api(route, 'GET')).json()).toMatchObject({
      requiresModelSelection: true, availableModels: [saved.models.main],
    })
    expect(await readFile(file, 'utf8')).toBe(original)
  })

  test('a cold inference that discovers a retirement also blocks the next startup picker', async () => {
    const saved = await login()
    const source = saved.credentialSource
    if (source?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    models = [catalog[0]!]
    const cold = new EchoFlowSiHubOAuthService()
    await expect(cold.resolveInference(source, saved.models.main)).rejects.toMatchObject({ code: 'model_unavailable' })
    const restarted = new EchoFlowSiHubOAuthService()
    expect(restarted.modelFormat(source, saved.models.main)).toBeUndefined()
    expect(restarted.modelFormat(source, 'fixture-extra')).toBe('openai_responses')
    expect(await providers.getProvider(saved.id)).toEqual(saved)
    expect(inference).toEqual([])
  })

  test.each(['main', 'explicit', 'empty', 'pre-channel'])('a restart keeps the retired %s choice blocked until reselection', async kind => {
    const saved = await login()
    const source = saved.credentialSource
    if (source?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const selected = kind === 'explicit' ? 'fixture-extra' : saved.models.main
    const available = selected === saved.models.main ? 'fixture-extra' : saved.models.main
    await providers.activateProvider(saved.id, undefined, selected)
    const index = await readFile(join(directory, 'providers.json'))
    const settings = await providers.getManagedSettings()
    const account = JSON.parse(await readFile(credentials, 'utf8'))
    if (kind === 'pre-channel') {
      delete account.scope
      issuedScope = legacyScope
    }
    await writeFile(credentials, JSON.stringify({ ...account, future: { keep: true } }))
    models = kind === 'empty' ? [] : [{ id: available, protocol: 'openai_responses' }]
    expect(await (await syncCatalog()).json()).toEqual({ error: 'model_unavailable' })
    const restarted = new EchoFlowSiHubOAuthService()
    expect(restarted.modelFormat(source, selected)).toBeUndefined()
    expect(restarted.modelFormat(source, available)).toBe(kind === 'empty' ? undefined : 'openai_responses')
    resources.length = 0
    const status = await (await api(route, 'GET')).json()
    expect(status).toMatchObject({
      loggedIn: true, ...grantOf(saved), requiresModelSelection: true, availableModels: models.map(entry => entry.id),
    })
    expect(resources.map(entry => entry.path)).toEqual(kind === 'pre-channel'
      ? ['/api/v1/app-oauth/me'] : ['/api/v1/app-oauth/me', '/api/v1/app-oauth/channel'])
    expect(restarted.canRunModel(source, selected)).toBe(false)
    expect(restarted.canRunModel(source, available)).toBe(kind !== 'empty')
    expect(await restarted.status()).toMatchObject({ loggedIn: true, ...grantOf(saved) })
    expect(restarted.modelFormat(source, selected)).toBeUndefined()
    await expect(restarted.resolveInference(source, selected)).rejects.toMatchObject({ code: 'model_unavailable' })
    expect(await readFile(join(directory, 'providers.json'))).toEqual(index)
    expect(await providers.getManagedSettings()).toEqual(settings)
    expect(inference).toEqual([])
    expect(await (await api('/api/models/current', 'GET')).json()).toMatchObject({ model: { id: selected } })
    const persisted = await readFile(credentials, 'utf8')
    expect(persisted).not.toContain(channelKey)
    expect(JSON.parse(persisted)).toMatchObject({ future: { keep: true } })
    models = catalog
    const selection = await api(route + '/models', 'POST', { ...grantOf(saved), model: available })
    expect(selection.status).toBe(200)
    expect(await providers.getManagedSettings()).toMatchObject({ model: available })
    expect((await (await api(route, 'GET')).json()).requiresModelSelection).not.toBe(true)
    const recovered = new EchoFlowSiHubOAuthService()
    expect(recovered.modelFormat(source, selected)).toBe(kind === 'explicit' ? 'openai_responses' : 'anthropic')
  })

  test('a rejected sync blocks retired IDs on all routes and uses the verified protocol until explicit selection', async () => {
    const saved = await login()
    await providers.activateProvider(saved.id, undefined, 'fixture-extra')
    const { reference, binding } = await openProcess(saved.id)
    const file = join(directory, 'providers.json')
    const index = await readFile(file)
    const settings = await providers.getManagedSettings()
    models = [{ id: 'fixture-default', protocol: 'openai_responses' }, { id: 'replacement' }]
    try {
      const missing = await syncCatalog()
      expect(missing.status).toBe(409)
      expect(await missing.json()).toEqual({ error: 'model_unavailable' })
      for (const id of [reference, saved.id, undefined]) {
        const blocked = await send('fixture-extra', id)
        expect(blocked.status).toBe(409)
        expect(blocked.headers.get('x-should-retry')).toBe('false')
        expect(await blocked.json()).toMatchObject({ error: { code: 'model_unavailable' } })
      }
      expect(inference).toEqual([])
      expect((await send('fixture-default', saved.id)).ok).toBe(true)
      expect(inference).toEqual([{ url: issuer + '/v1/responses', authorization: 'Bearer ' + channelKey }])
      expect(await readFile(file)).toEqual(index)
      expect(await providers.getManagedSettings()).toEqual(settings)
      const pick = { subject: profile.sub, bindingId: profile.binding.id, model: 'replacement' }
      expect((await api(route + '/models', 'POST', pick)).ok).toBe(true)
      expect((await providers.listProviders()).activeId).toBe(saved.id)
      expect(await providers.getManagedSettings()).toMatchObject({ model: 'replacement' })
      expect((await send('replacement')).ok).toBe(true)
      expect((await send('fixture-extra', reference)).status).toBe(410)
      expect(inference).toHaveLength(2)
    } finally {
      binding.controller.abort()
    }
  })

  test('the proxy checks the exact SiHub ID before stripping any client context markers', async () => {
    const saved = await login()
    for (const id of ['Fixture-default', 'fixture-default[1m]', 'fixture[2m]-extra']) {
      expect((await send(id, saved.id)).status).toBe(400)
    }
    expect(inference).toEqual([])
    expect(resources.filter(item => item.path === '/v1/models')).toHaveLength(1)
  })

  test.each([401, 403, 409])('both SiHub protocols return HTTP %d once without replay or losing a valid grant', async status => {
    const saved = await login()
    inferenceStatus = status
    for (const id of ['fixture-default', 'fixture-extra']) {
      const response = await send(id, saved.id)
      expect(response.status).toBe(status)
      expect(response.headers.get('x-should-retry')).toBe('false')
      expect((await providers.checkAuthStatus(saved.id)).hasAuth).toBe(true)
    }
    expect(inference.map(entry => entry.url)).toEqual([issuer + '/v1/messages', issuer + '/v1/responses'])
    expect(grants).toHaveLength(1)
    expect(resources.filter(item => item.path === '/v1/models')).toHaveLength(status === 401 ? 2 : 1)
  })

  test.each(['fixture-default', 'fixture-extra'])('a proxy 401 retires %s before the next manual send even when the channel key is unchanged', async id => {
    const saved = await login()
    models = catalog.filter(model => model.id !== id)
    resources.length = 0
    inferenceStatus = 401
    const rejected = await send(id, saved.id)
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get('x-should-retry')).toBe('false')
    expect(inference).toHaveLength(1)

    inferenceStatus = 200
    const retry = await send(id, saved.id)
    expect(retry.status).toBe(409)
    expect(await retry.json()).toMatchObject({ error: { code: 'model_unavailable' } })
    expect(inference).toHaveLength(1)
    expect((await send(models[0]!.id, saved.id)).status).toBe(200)
    expect(inference).toHaveLength(2)
    expect(resources.map(item => item.path)).toEqual(['/api/v1/app-oauth/me', '/api/v1/app-oauth/channel', '/v1/models'])
    expect(grants).toHaveLength(1)
  })

  test.each(['login', 'peer'])('a late upstream 401 cannot revalidate the replacement account (%s)', async replacement => {
    const saved = await login()
    const { started, release } = pauseInference()
    inferenceStatus = 401
    const pending = send(saved.models.main, saved.id)
    await started
    try {
      if (replacement === 'login') {
        me.sub = 'u_18'
        await login()
      } else {
        const account = JSON.parse(await readFile(credentials, 'utf8'))
        await writeFile(credentials, JSON.stringify({ ...account, name: 'Updated by peer' }))
      }
      profileStatus = 401
    } finally {
      release()
    }
    const result = await pending
    expect(result.status).toBe(401)
    expect(inference).toHaveLength(1)
    const account = JSON.parse(await readFile(credentials, 'utf8'))
    expect(account).toMatchObject(replacement === 'login' ? { subject: 'u_18' } : { name: 'Updated by peer' })
  })

  test('validation queued during reauthorization cannot remove the incoming account', async () => {
    await login()
    me.sub = 'u_18'
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const configure = providers.configureEchoFlowSiHub.bind(providers)
    const writer = spyOn(ProviderService.prototype, 'configureEchoFlowSiHub').mockImplementationOnce(async (...args) => {
      ready.resolve()
      await release.promise
      return configure(...args)
    })
    try {
      const installing = complete((await start()).callback)
      await ready.promise
      profileStatus = 401
      const stale = echoFlowSiHubOAuthService.status()
      release.resolve()
      expect((await installing).ok).toBe(true)
      expect(await stale).toEqual({ loggedIn: false })
      expect(JSON.parse(await readFile(credentials, 'utf8')).subject).toBe('u_18')
    } finally {
      release.resolve()
      writer.mockRestore()
    }
  })

  test('a failed provider transaction rolls back only its own account publication', async () => {
    await login()
    const { callback } = await start()
    let replacement = ''
    await expect(echoFlowSiHubOAuthService.complete(callback, async () => {
      const pending = JSON.parse(await readFile(credentials, 'utf8'))
      replacement = JSON.stringify({ ...pending, name: 'Replacement' })
      await writeFile(credentials, replacement)
      throw new Error('provider commit failed')
    })).rejects.toMatchObject({ code: 'unavailable' })
    expect(await readFile(credentials, 'utf8')).toBe(replacement)
    expect(revocations).toEqual([])
  })

  test.each(['fixture-default', 'fixture-extra'])('a removed %s cannot turn an aborted send into a retryable error', async model => {
    const saved = await login()
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    waitForInference = async signal => {
      ready.resolve()
      await release.promise
      signal?.throwIfAborted()
    }
    const pending = send(model, saved.id)
    await ready.promise
    try {
      models = []
      expect((await syncCatalog()).status).toBe(409)
    } finally {
      release.resolve()
    }
    expect((await pending).status).toBe(410)
    expect(inference).toHaveLength(1)
  })

  test('the proxy distinguishes transient grant validation from lost authorization without sending', async () => {
    const saved = await login()
    await expire()
    profileStatus = 503
    const temporary = await send(saved.models.main, saved.id)
    expect(temporary.status).toBe(503)
    expect(JSON.parse(await readFile(credentials, 'utf8')).pendingValidation).toBe(true)
    profileStatus = 401
    const rejected = await send(saved.models.main, saved.id)
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get('x-should-retry')).toBe('false')
    expect(await rejected.json()).toMatchObject({ error: { type: 'authentication_error' } })
    expect(await Bun.file(credentials).exists()).toBe(false)
    expect(inference).toEqual([])
  })

  test('a catalog change cancels a prepared SiHub send before either transport can publish', async () => {
    const saved = await login()
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const resolve = echoFlowSiHubOAuthService.resolveInference.bind(echoFlowSiHubOAuthService)
    const lookup = spyOn(echoFlowSiHubOAuthService, 'resolveInference').mockImplementationOnce(async (...args) => {
      const route = await resolve(...args)
      ready.resolve()
      await release.promise
      return route
    })
    const pending = send(saved.models.main, saved.id)
    try {
      await Promise.race([ready.promise, pending])
      models = [catalog[0]!]
      expect((await syncCatalog()).status).toBe(409)
    } finally {
      release.resolve()
      lookup.mockRestore()
    }
    expect((await pending).status).toBe(410)
    expect(inference).toEqual([])
  })

  test('a verified empty catalog blocks a saved main across status reads, transient failures and rotation', async () => {
    const saved = await login()
    models = []
    expect((await syncCatalog()).status).toBe(409)
    const listing = await api(route + '/models', 'POST', grantOf(saved))
    expect(listing.status).toBe(200)
    expect(await listing.json()).toEqual({ models: [] })
    expect(await echoFlowSiHubOAuthService.status()).toMatchObject({ loggedIn: true })
    catalogStatus = 503
    expect((await syncCatalog()).status).toBe(503)
    expect((await send(saved.models.main, saved.id)).ok).toBe(false)
    catalogStatus = 200
    await expire()
    expect((await send(saved.models.main, saved.id)).ok).toBe(false)
    expect(inference).toEqual([])
    expect(await providers.getProvider(saved.id)).toEqual(saved)
  })

  test('model and activation APIs reject unlisted SiHub IDs before and after a failed sync', async () => {
    const saved = await login()
    await providers.activateProvider(saved.id, undefined, 'fixture-extra')
    const settings = await providers.getManagedSettings()
    const index = await readFile(join(directory, 'providers.json'))
    const pick = (modelId: string) => api('/api/models/current', 'PUT', { modelId, expectedProviderId: saved.id })
    const activate = (selectModelId: string) => api('/api/providers/' + saved.id + '/activate', 'POST', { selectModelId })
    for (const id of ['Fixture-extra', 'fixture-extra:1m', 'fixture-extra']) {
      if (id === 'fixture-extra') {
        models = [catalog[1]!]
        expect((await syncCatalog()).status).toBe(409)
        await expire()
        expect((await providers.checkAuthStatus(saved.id)).hasAuth).toBe(true)
      }
      for (const response of [await pick(id), await activate(id)]) {
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ error: 'BAD_REQUEST' })
      }
    }
    expect(await readFile(join(directory, 'providers.json'))).toEqual(index)
    expect(await providers.getManagedSettings()).toEqual(settings)
    expect((await pick('fixture-default')).ok).toBe(true)
    expect((await syncCatalog()).ok).toBe(true)
    expect(await (await api('/api/models/current', 'GET')).json()).toMatchObject({
      providerId: saved.id, model: { id: 'fixture-default' },
    })
  })

  test('sync cannot recreate a provider replaced between listing and the provider write lease', async () => {
    const saved = await login()
    const source = saved.credentialSource
    if (source?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    const list = providers.listProviders.bind(providers)
    const listing = spyOn(ProviderService.prototype, 'listProviders').mockImplementationOnce(async () => {
      const snapshot = await list()
      await providers.deleteProvider(saved.id)
      await providers.configureEchoFlowSiHub(source, 'fixture-extra', new AbortController().signal, 'select')
      return snapshot
    })
    try {
      models = [...catalog, { id: 'later' }]
      const result = await syncCatalog()
      expect(result.status).toBe(409)
      expect(await result.json()).toEqual({ error: 'model_unavailable' })
      const { providers: remaining } = await list()
      expect(remaining).toHaveLength(1)
      expect(remaining[0]!.id).not.toBe(saved.id)
      expect(remaining[0]).toMatchObject({ models: { main: 'fixture-extra' }, credentialSource: source })
    } finally {
      listing.mockRestore()
    }
  })

  test.each([[409, 'CONFLICT'], [401, 'UNAUTHORIZED']] as const)(
    'the OAuth model API preserves a provider write error HTTP %d without exposing internal details', async (status, code) => {
      await login()
      const write = spyOn(ProviderService.prototype, 'configureEchoFlowSiHub')
        .mockRejectedValueOnce(new ApiError(status, 'private fixture detail', code))
      try {
        const response = await syncCatalog()
        expect(response.status).toBe(status)
        expect(await response.json()).toEqual({ error: code })
      } finally {
        write.mockRestore()
      }
    },
  )

  test('a late catalog cannot undo a more recent rejected sync', async () => {
    const saved = await login()
    const { started, release } = pauseResource('/v1/models')
    const pending = syncCatalog()
    await started
    try {
      models = [catalog[0]!]
      expect((await syncCatalog()).status).toBe(409)
    } finally {
      release()
    }
    expect((await pending).ok).toBe(false)
    expect((await send(saved.models.main, saved.id)).ok).toBe(false)
    expect(inference).toEqual([])
  })

  test.each([200, 401])('a late channel %d cannot use or erase a replacement profile with identical tokens', async status => {
    const saved = await login()
    const { started, release } = pauseResource('/channel', status)
    const pending = new EchoFlowSiHubOAuthService().status()
    await started
    const account = JSON.parse(await readFile(credentials, 'utf8'))
    const replaced = JSON.stringify({ ...account, name: 'Reauthorized', expiresAt: account.expiresAt + 1 })
    try {
      await writeFile(credentials, replaced)
    } finally {
      release()
    }
    expect(await pending).toEqual({ loggedIn: false })
    expect(await readFile(credentials, 'utf8')).toBe(replaced)
    channelData.api_key = 'sk-app.replacement-1234'
    expect((await send(saved.models.main, saved.id)).ok).toBe(true)
    expect(inference[0]?.authorization).toBe('Bearer sk-app.replacement-1234')
  })

  test('a catalog read cannot publish under a replacement grant for the same binding', async () => {
    const saved = await login()
    models = [...catalog, { id: 'late' }]
    const { started, release } = pauseResource('/v1/models')
    const pending = syncCatalog()
    await started
    try {
      const account = JSON.parse(await readFile(credentials, 'utf8'))
      await writeFile(credentials, JSON.stringify({ ...account, name: 'Replacement' }))
    } finally {
      release()
    }
    expect((await pending).ok).toBe(false)
    expect(await providers.getProvider(saved.id)).toEqual(saved)
  })

  test('an old account cannot validate or rotate the newer login through sync or a saved route', async () => {
    const first = await login()
    me.sub = 'u_18'
    await login()
    await expire()
    const replacement = await readFile(credentials, 'utf8')
    profileStatus = 401
    resources.length = 0
    const [stale, turn] = await Promise.all([syncCatalog(), send(first.models.main, first.id)])
    expect(stale.status).toBe(400)
    expect(await stale.json()).toEqual({ error: 'invalid_grant' })
    expect(turn.status).toBe(401)
    expect(grants).toHaveLength(2)
    expect(resources).toEqual([])
    expect(inference).toEqual([])
    expect(await readFile(credentials, 'utf8')).toBe(replacement)
  })

  test('sync and reauthorization prefer the actual active provider among duplicate saved references', async () => {
    const saved = await login()
    const activeId = crypto.randomUUID()
    const file = join(directory, 'providers.json')
    const index = JSON.parse(await readFile(file, 'utf8'))
    index.providers.push({ ...saved, id: activeId })
    index.providerOrder.push(activeId)
    await writeFile(file, JSON.stringify(index))
    await providers.activateProvider(activeId, undefined, 'fixture-extra')
    models = [...catalog, { id: 'added' }]
    expect((await syncCatalog()).status).toBe(200)
    await login()
    expect(await providers.getProvider(saved.id)).toEqual(saved)
    expect(await providers.getProvider(activeId)).toMatchObject({
      models: { main: saved.models.main }, credentialSource: { models: [...catalog, { id: 'added', protocol: 'anthropic_messages' }] },
    })
    expect(await (await api('/api/models/current', 'GET')).json()).toMatchObject({
      providerId: activeId, model: { id: 'fixture-extra' },
    })
  })

  test('logout prevents an already validated sync from committing a late catalog', async () => {
    const saved = await login()
    models = [...catalog, { id: 'later', protocol: 'openai_responses' }]
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const original = providers.listProviders.bind(providers)
    const listing = spyOn(ProviderService.prototype, 'listProviders').mockImplementation(async () => {
      started.resolve()
      await release.promise
      return original()
    })
    const sync = api(route + '/models', 'POST', { subject: profile.sub, bindingId: profile.binding.id, sync: true })
    try {
      await started.promise
      const logout = echoFlowSiHubOAuthService.logout()
      release.resolve()
      await logout
      expect((await sync).ok).toBe(false)
      expect(await providers.getProvider(saved.id)).toEqual(saved)
    } finally {
      release.resolve()
      listing.mockRestore()
    }
  })

  test('keeps start and callback on the host bridge and fails before login when configuration is missing', async () => {
    expect((await api(route + '/start', 'POST', undefined, true)).status).toBe(403)
    expect((await api(route + '/start', 'POST', undefined, false, false)).status).toBe(403)
    const browserStart = await api(route + '/browser-start', 'POST', undefined, false, false, true)
    expect(browserStart.status).toBe(200)
    const browserSession = await browserStart.json() as { state: string }
    expect((await api(route + '/cancel', 'POST', { state: browserSession.state }, false, false, true)).status).toBe(200)
    siteEnv = {}
    process.env.ECHOFLOWSIHUB_OAUTH_CLIENT_SECRET = 'ignored-local-fixture'
    const missing = await api(route + '/start')
    expect(missing.status).toBe(503)
    expect(await missing.json()).toEqual({ error: 'not_configured' })
    expect(grants).toHaveLength(0)
  })

  test('reports an undeployed primary OAuth host before opening the issuer and never falls back to the old callback', async () => {
    const attempts: string[] = []
    globalThis.fetch = (async input => {
      attempts.push(String(input))
      return Response.json({ error: 'forbidden' }, { status: 403 })
    }) as typeof fetch
    const response = await api(route + '/browser-start')
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'handoff_not_configured' })
    expect(attempts).toEqual([new URL('start', registration.redirect_uri).href])
  })

  test('v2.32.1 sends the desktop HTTPS redirect to both authorization and token endpoints', async () => {
    const session = await start()
    expect(session.redirectUri).toBe(registration.redirect_uri)
    const query = new URL(session.authorizeUrl).searchParams
    expect(query.get('redirect_uri')).toBe(session.redirectUri)
    expect(query.has('browser_origin')).toBe(false)
    const wrong = session.callback.replace(session.redirectUri, issuer + '/app-oauth/echoflowsihub/callback')
    expect((await complete(wrong)).status).toBe(400)
    const stale = session.callback.replace(session.redirectUri, 'https://code.echoflow.cn/oauth/callback')
    expect((await complete(stale)).status).toBe(400)
    expect(grants).toHaveLength(0)
    expect((await complete(session.callback)).ok).toBe(true)
    expect(grants[0]!.form.get('redirect_uri')).toBe(session.redirectUri)
    expect(grants[0]!.form.has('browser_origin')).toBe(false)
  })

  test.each([
    'https://code.echoflow.cn/oauth/callback', 'http://127.0.0.1:14551/oauth/callback', 'echoflowcode://oauth/callback',
    'https://*.example.test/oauth/callback', 'https://desktop.example.test/*',
    'https://desktop.example.test/oauth/callback?test=1', 'https://desktop.example.test/oauth/callback#fragment',
    'https://name@desktop.example.test/oauth/callback', 'https://desktop.example.test/oauth/call back',
    'https://desktop.example.test/echoflowsihub/callback',
  ])('rejects redirect URIs unsupported by v2.32.1 before starting login: %s', async redirect => {
    process.env.ECHOFLOWSIHUB_OAUTH_REDIRECT_URI = redirect
    const result = await api(route + '/start')
    expect(result.status).toBe(503)
    expect(await result.json()).toEqual({ error: 'invalid_redirect_uri' })
    expect(grants).toHaveLength(0)
  })

  test('a temporary broker error cannot revoke the saved refresh token', async () => {
    await login()
    await expire()
    const previous = await readFile(credentials, 'utf8')
    const upstream = globalThis.fetch
    for (const [status, error] of [[503, 'invalid_grant'], [403, 'forbidden']] as const) {
      globalThis.fetch = (async (input, init) => String(input).endsWith('/oauth/refresh')
        ? Response.json({ error }, { status })
        : upstream(input, init)) as typeof fetch
      expect(await (await api(route, 'GET')).json()).toEqual({ error: 'unavailable' })
      expect(await readFile(credentials, 'utf8')).toBe(previous)
    }
    globalThis.fetch = upstream
    expect(await (await api(route, 'GET')).json()).toMatchObject({ loggedIn: true })
    expect(grants[1]?.form.get('refresh_token')).toBe('art_fake-1')
  })

  test('reports an invalid Basic client without deleting existing grants on refresh', async () => {
    await login()
    await expire()
    const old = await readFile(credentials, 'utf8')
    tokenError = 'invalid_client'
    const fresh = await complete((await start()).callback)
    expect(await fresh.json()).toEqual({ error: 'not_configured' })
    expect(await (await api(route, 'GET')).json()).toEqual({ error: 'not_configured' })
    expect(await readFile(credentials, 'utf8')).toBe(old)
    tokenError = undefined
    expect(await (await api(route, 'GET')).json()).toMatchObject({ loggedIn: true })
  })

  test('checks the exact HTTPS callback, issuer, state and S256 verifier and exchanges a code just once', async () => {
    const session = await start()
    const url = new URL(session.authorizeUrl)
    expect(url.origin + url.pathname).toBe(issuer + '/app-oauth/authorize')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: 'code', client_id: clientId, scope, state: session.state,
      redirect_uri: registration.redirect_uri, code_challenge_method: 'S256',
    })
    expect(session.authorizeUrl).not.toContain(clientSecret)
    expect(url.searchParams.has('code_verifier')).toBe(false)
    for (const invalid of [session.callback.replace('https:', 'http:'), session.callback.replace(session.redirectUri, 'https://evil.example/oauth/callback'),
      session.callback.replace('/callback', '/other'), session.callback.replace(session.state, 'wrong'), session.callback + '&state=duplicate']) {
      expect((await complete(invalid)).ok).toBe(false)
    }
    expect(grants).toHaveLength(0)
    const results = await Promise.all([complete(session.callback), complete(session.callback)])
    expect(results.map(r => r.status).sort()).toEqual([200, 400])
    expect((await complete(session.callback)).status).toBe(400)
    expect(grants).toHaveLength(1)
    const { form, authorization } = grants[0]!
    expect(authorization).toBe('Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64'))
    expect(form.get('grant_type')).toBe('authorization_code')
    expect(form.get('code')).toBe('fixture-code')
    expect(form.get('redirect_uri')).toBe(session.redirectUri)
    expect(form.has('client_id')).toBe(false)
    expect(form.has('client_secret')).toBe(false)
    expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'))
    expect(resources).toEqual([
      { path: '/api/v1/app-oauth/me', bearer: 'Bearer aat.fake-1' },
      { path: '/api/v1/app-oauth/channel', bearer: 'Bearer aat.fake-1' },
      { path: '/v1/models', bearer: 'Bearer ' + channelKey },
    ])
  })

  test('rejects stale and denied attempts and cancels an exchange already in flight', async () => {
    const stale = await start()
    const denied = await start()
    expect((await complete(stale.callback)).ok).toBe(false)
    expect(await (await complete(denied.callback.replace('code=fixture-code', 'error=access_denied'))).json()).toEqual({ error: 'cancelled' })
    const pending = await start()
    const started = Promise.withResolvers<void>()
    const paused = Promise.withResolvers<void>()
    waitForToken = () => { started.resolve(); return paused.promise }
    const result = complete(pending.callback)
    await started.promise
    await api(route + '/cancel', 'POST', { state: pending.state })
    paused.resolve()
    expect((await result).ok).toBe(false)
    expect((await providers.listProviders()).providers).toEqual([])
    expect(await Bun.file(credentials).exists()).toBe(false)
  })

  test.each([
    { issuer: 'https://wrong.example' }, { client_id: 'other' }, { status: 'revoked' },
    { binding: null }, { binding: { id: 'b_1', status: 'disabled' } }, { gateway_origin: 'https://wrong.example' },
  ])('rejects an invalid profile %p before using its catalog', async fields => {
    me = { ...me, ...fields }
    expect((await complete((await start()).callback)).status).toBe(400)
    expect(resources.map(item => item.path)).toEqual(['/api/v1/app-oauth/me'])
    expect(await Bun.file(credentials).exists()).toBe(false)
  })

  test('keeps old dedicated keys and order, upserts the same OAuth provider, and rejects credential redirection', async () => {
    const legacy = {
      id: 'old', name: 'Old', presetId: 'echoflowai', baseUrl: issuer, apiKey: 'fixture-legacy',
      models: { main: 'old', sonnet: 'old', opus: 'old', haiku: 'old' }, future: true,
      credentialSource: { kind: 'echoflow-token', endpoint: 'dedicated', tokenId: 'k', tokenName: 'key' },
    }
    const file = join(directory, 'providers.json')
    await writeFile(file, JSON.stringify({ schemaVersion: 10, activeId: 'old', providers: [legacy], future: 1, providerOrder: ['old'] }))
    const saved = await login()
    expect((await login()).id).toBe(saved.id)
    expect(saved).toMatchObject({ name: 'EchoFlow SiHub', apiKey: '', baseUrl: issuer, apiFormat: 'anthropic',
      credentialSource: { kind: 'echoflowsihub-app-oauth', subject: profile.sub, bindingId: 'b_1', models: catalog } })
    const index = JSON.parse(await readFile(file, 'utf8'))
    expect(index).toMatchObject({ schemaVersion: CURRENT_PROVIDER_INDEX_SCHEMA_VERSION, future: 1, activeId: 'old' })
    expect(index.providers).toHaveLength(2)
    expect(index.providers[0]).toMatchObject(legacy)
    expect(index.providerOrder.slice(0, 2)).toEqual(['old', saved.id])
    expect((await api('/api/providers/' + saved.id, 'PUT', { baseUrl: 'https://other.example' })).ok).toBe(false)
    expect((await api('/api/providers', 'POST', saved)).ok).toBe(false)
    if (process.platform !== 'win32') expect((await stat(credentials)).mode & 0o777).toBe(0o600)
    await providers.activateProvider(saved.id)
    expect(activeProviderNeedsProxy(process.env.CLAUDE_CONFIG_DIR!)).toBe(true)
    expect(readSavedProviderRuntime(process.env.CLAUDE_CONFIG_DIR!, saved.id)?.needsProxy).toBe(true)
    const runtime = await providers.getProviderRuntimeEnv(saved.id)
    expect(runtime.ANTHROPIC_API_KEY).toBe('proxy-managed')
    expect(runtime.ANTHROPIC_BASE_URL).toContain('/proxy/providers/' + saved.id)
    const publicData = [index, runtime, await providers.getManagedSettings(), await (await api(route, 'GET')).json(),
      await (await api('/api/providers', 'GET')).json()]
    for (const value of ['aat.fake-', 'art_fake-', clientSecret, channelKey]) expect(JSON.stringify(publicData)).not.toContain(value)
    const list = await (await api('/api/models', 'GET')).json() as { models: { id: string }[] }
    expect(list.models.map(it => it.id)).toEqual(['fixture-default', 'fixture-extra'])
    expect((await send('absent', saved.id)).status).toBe(400)
    expect((await send('fixture-default')).ok).toBe(true)
    expect((await send('fixture-extra', saved.id)).ok).toBe(true)
    expect(inference).toEqual([
      { url: issuer + '/v1/messages', authorization: 'Bearer ' + channelKey },
      { url: issuer + '/v1/responses', authorization: 'Bearer ' + channelKey },
    ])
    expect((await providers.testProvider(saved.id)).connectivity.success).toBe(true)
  })

  test('shows the product name for a previously generated lowercase channel without changing its identity', async () => {
    const saved = await login()
    const file = join(directory, 'providers.json')
    const index = JSON.parse(await readFile(file, 'utf8'))
    index.providers[0].name = 'echoflowsihub'
    await writeFile(file, JSON.stringify(index))
    expect(await providers.getProvider(saved.id)).toMatchObject({
      id: saved.id, name: 'EchoFlow SiHub', presetId: 'echoflowsihub', credentialSource: saved.credentialSource,
    })
  })

  test('coalesces expired requests and persists rotation before retrying a temporarily unavailable /me', async () => {
    const saved = await login()
    await expire()
    profileStatus = 503
    await expect(providers.checkAuthStatus(saved.id)).rejects.toThrow('unavailable')
    expect(grants[1]?.form.get('refresh_token')).toBe('art_fake-1')
    expect(grants[1]?.authorization).toBe(grants[0]?.authorization)
    profileStatus = 200
    expect((await providers.checkAuthStatus(saved.id)).hasAuth).toBe(true)
    expect(grants).toHaveLength(2)
    await expire()
    const results = await Promise.all(Array.from({ length: 8 }, () => send('fixture-default', saved.id)))
    expect(results.every(result => result.ok)).toBe(true)
    expect(grants).toHaveLength(3)
    expect(grants[2]?.form.get('refresh_token')).toBe('art_fake-2')
    expect(inference.every(request => request.authorization === 'Bearer ' + channelKey)).toBe(true)
    expect(resources.filter(item => item.path === '/api/v1/app-oauth/channel').map(item => item.bearer))
      .toEqual(['Bearer aat.fake-1', 'Bearer aat.fake-2', 'Bearer aat.fake-3'])
    expect(JSON.parse(await readFile(credentials, 'utf8'))).toMatchObject({
      refreshToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}\.art_fake-3$/), future: { keep: true },
    })
    expect(await (await api(route, 'DELETE')).json()).toEqual({ revoked: true })
    expect(revocations).toEqual(['art_fake-3'])
    expect((await send('fixture-default', saved.id)).status).toBe(401)
    expect((await providers.checkAuthStatus(saved.id)).hasAuth).toBe(false)
  })

  test('concurrent service instances consume a rotating refresh token once', async () => {
    const { credentialSource } = await login()
    if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    await expire()
    const results = await Promise.all([
      echoFlowSiHubOAuthService.accessToken(credentialSource),
      new EchoFlowSiHubOAuthService().accessToken(credentialSource),
    ])
    expect(results).toEqual([channelKey, channelKey])
    expect(grants).toHaveLength(2)
    expect(JSON.parse(await readFile(credentials, 'utf8')).refreshToken).toMatch(/\.art_fake-2$/)
  })

  test.each([undefined, 'invalid_grant'])('a late token response (%p) leaves a rewritten account with identical tokens intact', async failure => {
    const { credentialSource } = await login()
    if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    await expire()
    tokenError = failure
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    waitForToken = () => { started.resolve(); return release.promise }
    const pending = echoFlowSiHubOAuthService.accessToken(credentialSource)
    await started.promise
    const account = JSON.parse(await readFile(credentials, 'utf8'))
    const replacement = JSON.stringify({ ...account, name: 'Updated', expiresAt: Date.now() + 900_000 })
    try {
      await writeFile(credentials, replacement)
    } finally {
      release.resolve()
    }
    expect(await pending).toBeNull()
    expect(await readFile(credentials, 'utf8')).toBe(replacement)
    expect(grants).toHaveLength(2)
  })

  test.each([200, 401])('a late channel %d after rotation cannot replace or clear a new account', async status => {
    const { credentialSource } = await login()
    if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    await expire()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const adapter = axios.getAdapter(axios.defaults.adapter)
    axios.defaults.adapter = async config => {
      const response = await adapter(config)
      if (config.url?.endsWith('/channel') && config.headers.get('authorization') === 'Bearer aat.fake-2') {
        started.resolve()
        await release.promise
        return { ...response, status }
      }
      return response
    }
    const pending = new EchoFlowSiHubOAuthService().accessToken(credentialSource)
    await started.promise
    try {
      me.sub = 'u_18'
      channelData = { ...channel, api_key: 'sk-app.second-1234' }
      await login()
      const replacement = await readFile(credentials, 'utf8')
      release.resolve()
      expect(await pending).toBeNull()
      expect(await readFile(credentials, 'utf8')).toBe(replacement)
      expect(await new EchoFlowSiHubOAuthService().status()).toMatchObject({ loggedIn: true, subject: 'u_18' })
    } finally {
      release.resolve()
      await pending
    }
  })

  test.each([
    { status: 'disabled' }, { status: 'revoked' },
    { binding: { ...profile.binding, status: 'disabled' } }, { binding: { ...profile.binding, status: 'revoked' } },
    { issuer: 'https://other.example' }, { client_id: 'other' }, { gateway_origin: 'https://other.example' },
  ])('an explicit profile conflict %p still ends a rotated grant', async fields => {
    const saved = await login()
    await expire()
    me = { ...profile, ...fields }
    expect((await providers.checkAuthStatus(saved.id)).hasAuth).toBe(false)
    expect(await Bun.file(credentials).exists()).toBe(false)
  })

  test.each([{ client_id: 'other' }, { base_url: 'https://other.example' }, { group_id: 2 }, { api_key: 'sk-app.other-9999' }])(
    'an explicit channel conflict %p still ends a saved grant', async fields => {
      await login()
      channelData = { ...channel, ...fields }
      expect(await echoFlowSiHubOAuthService.status()).toEqual({ loggedIn: false })
      expect(await Bun.file(credentials).exists()).toBe(false)
    },
  )

  test('invalidates revoked grants and changed bindings and never retries a rejected inference', async () => {
    const saved = await login()
    await expire()
    tokenError = 'invalid_grant'
    expect((await send('fixture-default', saved.id)).status).toBe(401)
    expect(inference).toHaveLength(0)
    tokenError = undefined
    await login()
    me.binding = { ...profile.binding, id: 'b_2' }
    await expire()
    expect((await providers.checkAuthStatus(saved.id)).hasAuth).toBe(false)
    await login()
    inferenceStatus = profileStatus = 401
    expect((await send('fixture-default', saved.id)).status).toBe(401)
    expect(inference).toHaveLength(1)
    expect(await Bun.file(credentials).exists()).toBe(false)
  })

  test.each([['app_disabled', 403], ['binding_disabled', 409]] as const)(
    'a status check racing a cached token read still detects %s', async (reason, status) => {
      const { credentialSource } = await login()
      if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
      profileError = reason
      profileStatus = status
      const reading = echoFlowSiHubOAuthService.accessToken(credentialSource)
      const checking = echoFlowSiHubOAuthService.status()
      await reading
      expect(await checking).toEqual({ loggedIn: false })
      expect(await Bun.file(credentials).exists()).toBe(false)
    },
  )

  test('logout during rotation revokes the new refresh token and prevents in-flight reads from authenticating', async () => {
    const { credentialSource } = await login()
    if (credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing OAuth reference')
    await expire()
    const started = Promise.withResolvers<void>()
    const paused = Promise.withResolvers<void>()
    waitForToken = () => { started.resolve(); return paused.promise }
    const pending = echoFlowSiHubOAuthService.accessToken(credentialSource)
    await started.promise
    const logout = echoFlowSiHubOAuthService.logout()
    const next = echoFlowSiHubOAuthService.accessToken(credentialSource)
    paused.resolve()
    expect(await logout).toEqual({ revoked: true })
    expect(await Promise.all([pending, next])).toEqual([null, null])
    expect(revocations).toEqual(['art_fake-2'])
    expect(await Bun.file(credentials).exists()).toBe(false)
  })

  test('rolls back reauthorization and revokes the new grant if the provider index is newer than this app', async () => {
    await login()
    const old = await readFile(credentials, 'utf8')
    const file = join(directory, 'providers.json')
    const future = JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), schemaVersion: 42 })
    await writeFile(file, future)
    expect((await complete((await start()).callback)).ok).toBe(false)
    expect(await readFile(file, 'utf8')).toBe(future)
    expect(await readFile(credentials, 'utf8')).toBe(old)
    expect(revocations).toEqual(['art_fake-2'])
  })

  test('a failed catalog or unsupported future store preserves the previous sign-in', async () => {
    await login()
    const old = await readFile(credentials, 'utf8')
    models = [{ id: 'unknown', protocol: 'unknown' }]
    expect((await complete((await start()).callback)).ok).toBe(false)
    expect(await readFile(credentials, 'utf8')).toBe(old)
    const future = JSON.stringify({ ...JSON.parse(old), schemaVersion: 42 })
    await writeFile(credentials, future)
    models = catalog
    expect((await complete((await start()).callback)).ok).toBe(false)
    expect(await readFile(credentials, 'utf8')).toBe(future)
  })
})
