import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentProviderUnavailableError, resolveAgentProviderRoute } from './agentProviderRoute.js'
import { getEchoFlowInternalDir } from '../echoFlowConfigRoot.js'
import { get3PModelCapabilityOverride } from './modelSupportOverrides.js'
import { getConfiguredModelContextWindow } from './modelContextWindows.js'
import {
  getProviderRouteForModel,
  getRequestProviderRoute,
  readProviderEnv,
  runWithAgentProviderRoute,
  withAgentProviderRoute,
  withRequestProviderRoute,
  type ProviderRoute,
} from './providerEnvScope.js'
import { isFirstPartyAnthropicBaseUrl } from './providers.js'
import { getRuntimeMainLoopModel } from './model.js'
import { getConfiguredProviderOutputBudget, getOutputBudgetHeaders } from '../../services/api/outputBudget.js'
import { isOpenAIResponsesModel } from '../../services/openaiAuth/models.js'
import { envNamesWithLegacy, legacyEnvName, readEnvWithLegacy } from '../../shared/brandCompatibility.js'
import { getAnthropicClient } from '../../services/api/client.js'
import { offlineFetch } from '../../server/__tests__/helpers/offlineFetch.js'
import { handleProxyRequest } from '../../server/proxy/handler.js'
import { ensureStandaloneProviderProxy, stopStandaloneProviderProxyForTests } from '../../server/proxy/standaloneProviderProxy.js'
import { diagnosticsService } from '../../server/services/diagnosticsService.js'
import { ECHOFLOW_BASE_URLS } from '../../server/services/echoflowApiService.js'
import { ECHOFLOWSIHUB_OAUTH, echoFlowSiHubOAuthService } from '../../server/services/echoFlowSiHubOAuthService.js'
import { accountProxyRevision, readSavedProviderRuntime } from '../../server/services/providerRuntimeEnv.js'
import { ProviderService } from '../../server/services/providerService.js'
import { clearTraceCaptureStateForTests, drainTraceCaptureForTests } from '../../server/services/traceCaptureService.js'

const ENV_KEYS = [
  'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL',
  'CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS', legacyEnvName('OPENAI_OAUTH_PROVIDER'), 'ECHOFLOW_OPENAI_OAUTH_PROVIDER',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES',
  'CLAUDE_CODE_MODEL_CONTEXT_WINDOWS', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', 'SERVER_AUTH_REQUIRED',
  ...envNamesWithLegacy('DESKTOP_SERVER_URL'), ...envNamesWithLegacy('LOCAL_ACCESS_TOKEN'),
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', legacyEnvName('SYSTEM_PROXY_URL'), legacyEnvName('SYSTEM_PROXY_ERROR'),
] as const
let savedEnv: Array<string | undefined>
let configDir: string

function writeProviders(providers: unknown[]) {
  const providerDir = getEchoFlowInternalDir(configDir)
  mkdirSync(providerDir, { recursive: true })
  writeFileSync(join(providerDir, 'providers.json'), JSON.stringify({
    schemaVersion: 4, activeId: null, providers,
  }))
}

const deepSeekDirect = {
  id: 'deepseek-direct', presetId: 'deepseek', name: 'DeepSeek', apiKey: 'fake-deepseek-key',
  baseUrl: 'https://api.deepseek.example/anthropic', apiFormat: 'anthropic',
  models: { main: 'deepseek-v4-pro', haiku: 'deepseek-v4-flash', sonnet: 'deepseek-v4-pro', opus: 'deepseek-v4-pro' },
}
const openAiCompatible = {
  id: 'chat-gateway', presetId: 'custom', name: 'Chat Gateway', apiKey: 'fake-gateway-key',
  baseUrl: 'https://gateway.example/v1', apiFormat: 'openai_chat',
  models: { main: 'gpt-gateway', haiku: 'gpt-gateway-mini', sonnet: 'gpt-gateway', opus: 'gpt-gateway' },
}

beforeEach(() => {
  savedEnv = ENV_KEYS.map(key => process.env[key])
  for (const key of ENV_KEYS) delete process.env[key]
  configDir = mkdtempSync(join(tmpdir(), 'agent-provider-route-'))
  process.env.CLAUDE_CONFIG_DIR = configDir
  // The session runs a different provider with a model the route shares.
  Object.assign(process.env, {
    ANTHROPIC_BASE_URL: 'https://session.example/anthropic',
    ANTHROPIC_API_KEY: 'fake-session-key',
    ANTHROPIC_MODEL: 'session-main',
  })
})

afterEach(async () => {
  stopStandaloneProviderProxyForTests()
  await drainTraceCaptureForTests()
  clearTraceCaptureStateForTests()
  await diagnosticsService.drainForMigration()
  ENV_KEYS.forEach((key, index) => {
    const value = savedEnv[index]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
  get3PModelCapabilityOverride.cache.clear?.()
  rmSync(configDir, { recursive: true, force: true })
})

describe('account-backed Agent proxy', () => {
  const { issuer, client_id, scope } = ECHOFLOWSIHUB_OAUTH
  const model = 'fixture-model'
  const models = [{ id: model, protocol: 'anthropic_messages' as const }]
  const agent = { agentType: 'reviewer', providerId: 'sihub-fixture' }
  const upstream: Array<string | null> = []
  let host: Pick<ReturnType<typeof Bun.serve>, 'url' | 'port' | 'stop'> | undefined
  let originalPort: number
  let originalFetch: typeof fetch
  let adapter: typeof axios.defaults.adapter

  // Publish directly to disk like an independent writer, without revoking
  // anything in the proxy process's provider registry.
  function publish(accessToken: string, grantId?: string, subject = 'fixture-user') {
    const identity = { subject, bindingId: 'fixture-binding', grantId }
    writeProviders([{
      id: agent.providerId, name: 'SiHub', presetId: 'echoflowsihub', apiKey: '',
      baseUrl: issuer, apiFormat: 'anthropic', models: { main: model, opus: model, haiku: model, sonnet: model },
      credentialSource: { kind: 'echoflowsihub-app-oauth', ...identity, models },
    }])
    writeFileSync(join(getEchoFlowInternalDir(configDir), 'echoflowsihub-app-oauth.json'), JSON.stringify({
      schemaVersion: 1, issuer, clientId: client_id, ...identity, scope: grantId ? scope : undefined,
      expiresAt: Date.now() + 600_000, accessToken, refreshToken: 'fake-refresh',
    }))
  }

  function startHost() {
    process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
    process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-host'
    host = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, server) {
        if (req.headers.get('authorization') !== 'Bearer fixture-host') return new Response(null, { status: 401 })
        const clientAddress = server.requestIP(req)?.address ?? null
        return handleProxyRequest(req, new URL(req.url), undefined, { clientAddress })
      },
    })
    process.env.ECHOFLOW_DESKTOP_SERVER_URL = host.url.origin
    ProviderService.setServerPort(host.port!)
  }

  beforeEach(() => {
    upstream.length = 0
    originalPort = ProviderService.getServerPort()
    originalFetch = globalThis.fetch
    adapter = axios.defaults.adapter
    axios.defaults.adapter = async config => {
      const url = new URL(config.url!)
      if (url.origin !== issuer) throw new Error('Unexpected account origin')
      const bearer = String(config.headers.get('authorization')).replace(/^Bearer /, '')
      const resources: Record<string, unknown> = {
        '/api/v1/app-oauth/me': {
          issuer, client_id, status: 'active', sub: 'fixture-user',
          binding: { id: 'fixture-binding', status: 'active', group_id: 1 },
        },
        '/api/v1/app-oauth/channel': { client_id, base_url: issuer, group_id: 1, api_key: 'sk-app.' + bearer },
        '/v1/models': models,
      }
      if (!resources[url.pathname]) throw new Error('Unexpected account request')
      return { config, status: 200, statusText: '', headers: {}, data: { data: resources[url.pathname] } }
    }
    globalThis.fetch = offlineFetch(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === host?.url.origin) return originalFetch(input, { ...init, redirect: 'error' })
      if (url.href !== issuer + '/v1/messages') throw new Error('Unexpected destination')
      upstream.push(new Headers(init?.headers).get('authorization'))
      return Response.json({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] })
    })
  })

  afterEach(async () => {
    await host?.stop(true)
    host = undefined
    ProviderService.setServerPort(originalPort)
    new ProviderService().revokeEchoFlowSiHubBindings()
    axios.defaults.adapter = adapter
    globalThis.fetch = originalFetch
  })

  async function openAgent() {
    const route = await resolveAgentProviderRoute(agent)
    const origin = host?.url.origin ?? 'http://127.0.0.1:' + ensureStandaloneProviderProxy()
    const client = await runWithAgentProviderRoute(route, () => getAnthropicClient({
      model, maxRetries: 0,
      fetchOverride: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        if (url.origin !== origin) throw new Error('Unexpected Agent destination')
        return originalFetch(input, { ...init, redirect: 'error' })
      },
    }))
    expect(new URL(client.baseURL).origin).toBe(origin)
    expect(JSON.stringify(route)).not.toMatch(/fixture-user|fixture-binding|fixture-host|sk-app\.|sk-managed-/)
    return {
      base: client.baseURL,
      send: async () => client.beta.messages.create({ model, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
    }
  }

  test('the desktop listener supplies the socket peer on both Agent binding and first inference', async () => {
    process.env.SERVER_AUTH_REQUIRED = '1'
    process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
    process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-host'
    publish('local', crypto.randomUUID())
    const { startServer, stopServerRuntimeForShutdown } = await import('../../server/serverRuntime.js')
    try {
      host = startServer(0, '127.0.0.1')
      process.env.ECHOFLOW_DESKTOP_SERVER_URL = host.url.origin
      const { provider } = readSavedProviderRuntime(configDir, agent.providerId)!
      const endpoint = host.url.origin + '/proxy/agent-bindings'
      const issue = (extra: Record<string, string>) => originalFetch(endpoint, {
        method: 'POST', redirect: 'error', proxy: false,
        headers: {
          authorization: 'Bearer fixture-host',
          'x-agentmates-provider-id': provider.id,
          'if-match': '"' + accountProxyRevision(provider) + '"',
          ...extra,
        },
      })
      expect((await issue({ authorization: 'Bearer wrong' })).status).toBe(401)
      expect((await issue({ forwarded: 'for=192.0.2.1' })).status).toBe(403)
      expect((await issue({ origin: host.url.origin })).status).toBe(403)
      const client = await openAgent()
      await client.send()
      expect(upstream).toEqual(['Bearer sk-app.local'])
    } finally {
      await host?.stop(true)
      host = undefined
      await stopServerRuntimeForShutdown({ waitForCli: false })
    }
  })

  function savedKey(kind: 'main' | 'personal' | 'legacy') {
    const endpoint = kind === 'main' ? 'main' : 'dedicated'
    return {
      ...openAiCompatible, id: agent.providerId, presetId: 'echoflowai', baseUrl: ECHOFLOW_BASE_URLS[endpoint],
      models: { main: model, opus: model, haiku: model, sonnet: model },
      apiFormat: kind === 'personal' ? 'anthropic' : 'openai_chat',
      apiKey: 'sk-managed-first', authStrategy: 'auth_token',
      credentialSource: {
        kind: 'echoflow-token', endpoint, tokenId: 'key-id', tokenName: 'fixture',
        ...(kind === 'personal' ? { personal: true } : { accountId: 'fixture-user' }),
      },
    }
  }

  test('a hosted Agent accepts the desktop free provider reference with its budget marker', async () => {
    startHost()
    const service = new ProviderService()
    const providerId = await service.configureEchoFlowMainFree({
      kind: 'echoflow-main-free', accountId: 'fixture-user', tokenId: 'fixture-id',
      tokenName: 'fixture', freeModels: [model],
    }, model, new AbortController().signal, 'Free')
    try {
      const route = await resolveAgentProviderRoute({ ...agent, providerId })
      const base = new URL(route.env.ANTHROPIC_BASE_URL!)
      expect(base.origin).toBe(host!.url.origin)
      expect(base.pathname).toMatch(/^\/proxy\/providers\/~process-b1-[a-f0-9-]{36}$/)
      expect(route.env.ANTHROPIC_API_KEY).toBe('proxy-managed')
      const oldPath = '/proxy/providers/~process-' + crypto.randomUUID()
      globalThis.fetch = offlineFetch(async () => new Response(oldPath))
      const legacy = await resolveAgentProviderRoute({ ...agent, providerId })
      expect(legacy.env.ANTHROPIC_BASE_URL).toBe(host!.url.origin + oldPath)
      globalThis.fetch = offlineFetch(async () => new Response(base.pathname + '/other'))
      await expect(resolveAgentProviderRoute({ ...agent, providerId })).rejects.toThrow(AgentProviderUnavailableError)
      expect(upstream).toHaveLength(0)
    } finally {
      await service.deleteProvider(providerId)
    }
  })

  for (const kind of ['main', 'personal', 'legacy'] as const) {
    test.each(['host', 'standalone'])(`%s pins the ${kind} Key across peer writes and deletion`, async owner => {
      if (owner === 'host') startHost()
      const provider = savedKey(kind)
      writeProviders([provider])
      const local = globalThis.fetch
      globalThis.fetch = offlineFetch(async (input, init) => {
        if (String(input) !== provider.baseUrl + '/v1/chat/completions') return local(input, init)
        upstream.push(new Headers(init?.headers).get('authorization'))
        return Response.json({
          model, choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        })
      })
      const first = await openAgent()
      await first.send()
      writeProviders([{
        ...provider, apiKey: 'sk-managed-next', credentialSource: { ...provider.credentialSource, keyRevision: crypto.randomUUID() },
      }])
      await expect(first.send()).rejects.toMatchObject({ status: 410 })
      const next = await openAgent()
      expect(next.base).not.toBe(first.base)
      await next.send()
      writeProviders([])
      await expect(next.send()).rejects.toMatchObject({ status: 410 })
      expect(upstream).toEqual(['Bearer sk-managed-first', 'Bearer sk-managed-next'])
    })
  }

  test('a hosted Agent refuses a Key replaced without a revision during binding', async () => {
    startHost()
    const provider = savedKey('personal')
    writeProviders([provider])
    const local = globalThis.fetch
    const results: number[] = []
    globalThis.fetch = offlineFetch(async (input, init) => {
      writeProviders([{ ...provider, apiKey: 'sk-managed-next' }])
      const result = await local(input, init)
      results.push(result.status)
      return result
    })
    await expect(resolveAgentProviderRoute(agent)).rejects.toThrow(AgentProviderUnavailableError)
    expect(results).toEqual([410])
    expect(upstream).toHaveLength(0)
  })

  test('a hosted Key changed by a legacy writer during the request body read expires before forwarding', async () => {
    startHost()
    const provider = savedKey('personal')
    writeProviders([provider])
    const first = await openAgent()
    const url = new URL(first.base + '/v1/messages')
    const request = new Request(url, {
      method: 'POST', headers: { host: url.host, authorization: 'Bearer fixture-host' },
      body: JSON.stringify({ model, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
    })
    const readBody = request.json.bind(request)
    request.json = async () => {
      writeProviders([{ ...provider, apiKey: 'sk-managed-next' }])
      return readBody()
    }
    const response = await handleProxyRequest(request, url, undefined, { clientAddress: '127.0.0.1' })
    expect(response.status).toBe(410)
    expect(upstream).toHaveLength(0)
    const next = await openAgent()
    expect(next.base).not.toBe(first.base)
    await next.send()
    expect(upstream).toEqual(['Bearer sk-managed-next'])
  })

  test.each(['host', 'standalone'])('%s accepts rotation but retires the Agent URL on same-account reauthorization', async owner => {
    if (owner === 'host') startHost()
    const grant = crypto.randomUUID()
    publish('first', grant)
    const first = await openAgent()
    await first.send()
    publish('rotated', grant)
    expect((await openAgent()).base).toBe(first.base)
    await first.send()
    publish('second', crypto.randomUUID())
    await expect(first.send()).rejects.toMatchObject({ status: 410 })
    const next = await openAgent()
    expect(next.base).not.toBe(first.base)
    expect(next.base).not.toContain(grant)
    await next.send()
    expect(upstream).toEqual(['Bearer sk-app.first', 'Bearer sk-app.rotated', 'Bearer sk-app.second'])
  })

  test.each(['host', 'standalone'])('%s never revives a removed legacy Agent source after repair', async owner => {
    if (owner === 'host') startHost()
    publish('legacy')
    const first = await openAgent()
    writeProviders([])
    await expect(first.send()).rejects.toMatchObject({ status: 410 })
    publish('legacy')
    await expect(first.send()).rejects.toMatchObject({ status: 410 })
    const repaired = await openAgent()
    await repaired.send()
    publish('different', undefined, 'other-user')
    await expect(repaired.send()).rejects.toMatchObject({ status: 410 })
    expect(upstream).toEqual(['Bearer legacy'])
  })

  test.each(['host', 'standalone'])('%s checks an Agent binding again after credential lookup', async owner => {
    if (owner === 'host') startHost()
    publish('old', crypto.randomUUID())
    const first = await openAgent()
    const resolve = echoFlowSiHubOAuthService.resolveInference.bind(echoFlowSiHubOAuthService)
    const lookup = spyOn(echoFlowSiHubOAuthService, 'resolveInference').mockImplementationOnce(async (...args) => {
      const credential = await resolve(...args)
      publish('replacement', crypto.randomUUID())
      return credential
    })
    try {
      await expect(first.send()).rejects.toMatchObject({ status: 410 })
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(upstream).toEqual([])
    } finally {
      lookup.mockRestore()
    }
  })

  test('the host authenticates binding requests and rejects a source replaced during handoff', async () => {
    startHost()
    publish('old', crypto.randomUUID())
    const local = globalThis.fetch
    const statuses: number[] = []
    globalThis.fetch = offlineFetch(async (input, init) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      expect(url.pathname).toBe('/proxy/agent-bindings')
      expect(init?.redirect).toBe('error')
      expect(init && 'proxy' in init && init.proxy).toBe(false)
      const unauthenticated = new Request(request)
      unauthenticated.headers.set('host', url.host)
      unauthenticated.headers.delete('authorization')
      statuses.push((await handleProxyRequest(unauthenticated, url, undefined, { clientAddress: '127.0.0.1' })).status)
      publish('replacement', crypto.randomUUID())
      const response = await local(input, init)
      statuses.push(response.status)
      return response
    })
    await expect(resolveAgentProviderRoute(agent)).rejects.toThrow(AgentProviderUnavailableError)
    expect(statuses).toEqual([403, 410])
    expect(upstream).toEqual([])
  })

  test('only a direct local CLI request can issue a hosted account reference', async () => {
    startHost()
    publish('local', crypto.randomUUID())
    const local = globalThis.fetch
    let issued: Headers | undefined
    globalThis.fetch = offlineFetch(async (input, init) => {
      issued = new Headers(init?.headers)
      return local(input, init)
    })
    const agentClient = await openAgent()
    globalThis.fetch = local
    expect(issued).toBeDefined()
    const path = '/proxy/agent-bindings'
    const endpoint = host!.url.origin + path
    const rejected = async (url: string, overrides: Record<string, string>, method = 'POST', clientAddress: string | null = '127.0.0.1') => {
      const headers = new Headers(issued)
      headers.set('host', new URL(url).host)
      for (const [key, value] of Object.entries(overrides)) headers.set(key, value)
      const req = new Request(url, { method, headers })
      const response = await handleProxyRequest(req, new URL(url), undefined, { clientAddress })
      return response.status
    }
    const checks = await Promise.all([
      rejected(endpoint, {}, 'GET'),
      rejected(endpoint, {}, 'POST', null),
      rejected(endpoint, {}, 'POST', '192.0.2.1'),
      rejected('http://example.invalid' + path, {}),
      rejected('http://127.0.0.1:1' + path, {}),
      rejected(endpoint + '?token=fixture-host', {}),
      rejected(endpoint + '?localToken=fixture-host', {}),
      rejected(endpoint, { host: 'example.invalid' }),
      rejected(endpoint, { origin: host!.url.origin }),
      rejected(endpoint, { origin: 'https://example.invalid' }),
      rejected(endpoint, { referer: host!.url.origin }),
      rejected(endpoint, { 'sec-fetch-site': 'cross-site' }),
      ...['forwarded', 'x-forwarded-host', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip', 'via']
        .map(name => rejected(endpoint, { [name]: 'remote' })),
      ...['Bearer wrong', 'Bearer fake-session-key', 'Bearer fixture-host extra', 'Bearer fixture-host,other']
        .map(authorization => rejected(endpoint, { authorization })),
    ])
    expect(checks).toHaveLength(22)
    for (const status of checks) expect(status).toBe(403)
    expect(upstream).toHaveLength(0)
    await agentClient.send()
    expect(upstream).toEqual(['Bearer sk-app.local'])
  })

  test('a hosted Agent reference still requires the local CLI bearer on every message', async () => {
    startHost()
    publish('local', crypto.randomUUID())
    const client = await openAgent()
    const send = async (headers: Record<string, string>, query = '?beta=true', clientAddress: string | null = '127.0.0.1') => {
      const url = new URL(client.base + '/v1/messages' + query)
      const request = new Request(url, {
        method: 'POST',
        headers: { host: url.host, authorization: 'Bearer fixture-host', ...headers },
        body: JSON.stringify({ model, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
      })
      return (await handleProxyRequest(request, url, undefined, { clientAddress })).status
    }
    expect(await send({}, '?beta=true', '192.0.2.1')).toBe(403)
    expect(await send({}, '?beta=true', null)).toBe(403)
    expect(await send({ authorization: 'Bearer wrong' })).toBe(403)
    expect(await send({ authorization: '', 'x-api-key': 'fixture-host' })).toBe(403)
    expect(await send({ origin: host!.url.origin })).toBe(403)
    expect(await send({ forwarded: 'for=192.0.2.1' })).toBe(403)
    expect(await send({}, '?token=fixture-host')).toBe(403)
    expect(await send({}, '?localToken=fixture-host')).toBe(403)
    expect(upstream).toEqual([])
    await client.send()
    expect(upstream).toEqual(['Bearer sk-app.local'])
  })

  test('the standalone CLI never exposes the host binding endpoint even with redaction enabled', async () => {
    publish('local', crypto.randomUUID())
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ localRedaction: { enabled: true } }))
    process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-host'
    const port = ensureStandaloneProviderProxy()
    const saved = readSavedProviderRuntime(configDir, agent.providerId)!
    const response = await originalFetch('http://127.0.0.1:' + port + '/proxy/agent-bindings', {
      method: 'POST', redirect: 'error', proxy: false,
      headers: {
        authorization: 'Bearer fixture-host',
        'x-agentmates-provider-id': agent.providerId,
        'if-match': '"' + accountProxyRevision(saved.provider) + '"',
      },
    })
    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain('~process-')
    expect(upstream).toEqual([])
  })

  test('a paid Agent rejects a free proxy reference from the host', async () => {
    publish('legacy')
    startHost()
    globalThis.fetch = offlineFetch(async () => new Response('/proxy/providers/~process-b1-' + crypto.randomUUID()))
    await expect(resolveAgentProviderRoute(agent)).rejects.toThrow(AgentProviderUnavailableError)
  })

  test('a host-managed Agent rejects an unbound response, a missing host or an external origin', async () => {
    publish('legacy')
    startHost()
    let attempts = 0
    globalThis.fetch = offlineFetch(async () => {
      attempts++
      return new Response('/proxy/providers/' + agent.providerId)
    })
    await expect(resolveAgentProviderRoute(agent)).rejects.toThrow(AgentProviderUnavailableError)
    process.env.ECHOFLOW_DESKTOP_SERVER_URL = 'https://example.invalid:3456'
    await expect(resolveAgentProviderRoute(agent)).rejects.toThrow(AgentProviderUnavailableError)
    delete process.env.ECHOFLOW_DESKTOP_SERVER_URL
    await expect(resolveAgentProviderRoute(agent)).rejects.toThrow(AgentProviderUnavailableError)
    expect(attempts).toBe(1)
  })

  test.each(['custom', 'echoflowsihub'])('a self-configured %s key uses the ordinary proxy and cannot claim an account binding', async presetId => {
    startHost()
    const provider = { ...openAiCompatible, presetId }
    writeProviders([provider])
    const requests = spyOn(globalThis, 'fetch')
    try {
      const route = await resolveAgentProviderRoute({ ...agent, providerId: provider.id })
      expect(requests).not.toHaveBeenCalled()
      expect(route.env.ANTHROPIC_BASE_URL).toBe(host!.url.origin + '/proxy/providers/' + provider.id)
      expect(route.env.ANTHROPIC_API_KEY).toBe('proxy-managed')
      expect(JSON.stringify(route)).not.toContain(provider.apiKey)
      const saved = readSavedProviderRuntime(configDir, provider.id)!
      const result = await originalFetch(host!.url.origin + '/proxy/agent-bindings', {
        method: 'POST', redirect: 'error', proxy: false,
        headers: {
          authorization: 'Bearer fixture-host',
          'x-agentmates-provider-id': provider.id,
          'if-match': '"' + accountProxyRevision(saved.provider) + '"',
        },
      })
      expect(result.status).toBe(410)
      expect(await result.text()).not.toContain('~process-')
    } finally {
      requests.mockRestore()
    }
  })

  test('a standalone and a hosted Agent on the same provider have separate revocable references', async () => {
    publish('legacy')
    const cli = await openAgent()
    startHost()
    const hosted = await openAgent()
    const hostUrl = new URL(hosted.base)
    const cliUrl = new URL(cli.base)
    expect(hostUrl.pathname).not.toBe(cliUrl.pathname)
    const sendAt = async (origin: string, path: string) => {
      const response = await originalFetch(origin + path + '/v1/messages', {
        method: 'POST', redirect: 'error', headers: { authorization: 'Bearer fixture-host' },
        body: JSON.stringify({ model, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
      })
      await response.text()
      return response.status
    }
    expect(await sendAt(cliUrl.origin, hostUrl.pathname)).toBe(410)
    expect(await sendAt(hostUrl.origin, cliUrl.pathname)).toBe(410)
    stopStandaloneProviderProxyForTests()
    await hosted.send()
    new ProviderService().revokeEchoFlowSiHubBindings()
    await expect(hosted.send()).rejects.toMatchObject({ status: 410 })
    expect(upstream).toEqual(['Bearer legacy'])
  })
})

async function collect<T>(generator: AsyncGenerator<T, void>): Promise<T[]> {
  const values: T[] = []
  for await (const value of generator) values.push(value)
  return values
}

describe('resolveAgentProviderRoute', () => {
  test('sends an Anthropic-format provider directly with its own key and model slots', async () => {
    writeProviders([deepSeekDirect])

    const route = await resolveAgentProviderRoute({ agentType: 'reviewer', providerId: 'deepseek-direct', model: 'haiku' })

    expect(route.model).toBe('deepseek-v4-flash')
    expect(route.env.ANTHROPIC_BASE_URL).toBe('https://api.deepseek.example/anthropic')
    expect(route.env.ANTHROPIC_MODEL).toBe('deepseek-v4-flash')
    expect([route.env.ANTHROPIC_API_KEY, route.env.ANTHROPIC_AUTH_TOKEN]).toContain('fake-deepseek-key')
    expect(readEnvWithLegacy(route.env, 'TRACE_PROVIDER_ID')).toBe('deepseek-direct')
    expect((await resolveAgentProviderRoute({ agentType: 'reviewer', providerId: 'deepseek-direct' })).model).toBe('deepseek-v4-pro')
    expect((await resolveAgentProviderRoute({ agentType: 'reviewer', providerId: 'deepseek-direct', model: 'exact-model' })).model).toBe('exact-model')
  })

  test('connects a direct provider through its own network proxy, not the session\'s', async () => {
    // The session's process proxy came from the session provider's override.
    process.env.HTTPS_PROXY = 'http://session-proxy.example:1'
    writeProviders([
      { ...deepSeekDirect, id: 'manual-proxy', proxy: { mode: 'manual', url: 'http://agent-proxy.example:8080' } },
      { ...deepSeekDirect, id: 'direct-only', proxy: { mode: 'direct' } },
      openAiCompatible,
    ])

    const manual = await resolveAgentProviderRoute({ agentType: 'reviewer', providerId: 'manual-proxy' })
    const direct = await resolveAgentProviderRoute({ agentType: 'reviewer', providerId: 'direct-only' })
    const proxied = await resolveAgentProviderRoute({ agentType: 'reviewer', providerId: 'chat-gateway' })

    expect(manual.proxyUrl).toBe('http://agent-proxy.example:8080')
    expect(direct.proxyUrl).toBeNull()
    // The local provider proxy applies the provider's own network settings.
    expect(proxied.proxyUrl).toBeUndefined()
  })

  test('marks attribution by the Agent\'s own model, not the provider\'s main slot', async () => {
    writeProviders([{
      ...deepSeekDirect, id: 'mixed', models: { main: 'claude-sonnet-5', haiku: 'deepseek-v4-flash', sonnet: 'claude-sonnet-5', opus: 'claude-sonnet-5' },
    }])

    const mainRoute = await resolveAgentProviderRoute({ agentType: 'reviewer', providerId: 'mixed' })
    const haikuRoute = await resolveAgentProviderRoute({ agentType: 'reviewer', providerId: 'mixed', model: 'haiku' })

    expect(mainRoute.env.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('1')
    expect(haikuRoute.env.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0')
  })

  test('reaches a format-translating provider through the desktop proxy for that provider', async () => {
    writeProviders([openAiCompatible])
    process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
    process.env.ECHOFLOW_DESKTOP_SERVER_URL = 'http://127.0.0.1:41234'

    const route = await resolveAgentProviderRoute({ agentType: 'reviewer', providerId: 'chat-gateway', model: 'gpt-gateway-mini' })

    expect(route.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:41234/proxy/providers/chat-gateway')
    expect(route.env.ANTHROPIC_API_KEY).toBe('proxy-managed')
    expect(JSON.stringify(route.env)).not.toContain('fake-gateway-key')
  })

  test('reports a deleted provider or an account sign-in instead of falling back to the session', async () => {
    writeProviders([{ ...deepSeekDirect, id: 'openai-account', runtimeKind: 'openai_oauth' }])

    await expect(resolveAgentProviderRoute({ agentType: 'reviewer', providerId: 'missing' }))
      .rejects.toThrow(AgentProviderUnavailableError)
    await expect(resolveAgentProviderRoute({ agentType: 'reviewer', providerId: 'openai-account' }))
      .rejects.toThrow('Agent "reviewer" is configured to use provider "openai-account"')
  })
})

describe('provider route scope', () => {
  const route: ProviderRoute = {
    providerId: 'deepseek-direct',
    providerName: 'DeepSeek',
    model: 'deepseek-v4-pro',
    env: {
      ANTHROPIC_BASE_URL: 'https://api.deepseek.example/anthropic',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4-pro',
      ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES: 'effort,max_effort',
      CLAUDE_CODE_MODEL_CONTEXT_WINDOWS: JSON.stringify({ 'deepseek-v4-pro': 1_000_000 }),
    },
  }

  test('serves only the Agent model; side requests in the same Agent keep the session provider', async () => {
    async function* agentRun() {
      yield getProviderRouteForModel('deepseek-v4-pro[1m]')?.providerId
      yield getProviderRouteForModel('session-haiku')?.providerId
      yield* withRequestProviderRoute('deepseek-v4-pro', (async function* () {
        await Promise.resolve()
        yield readProviderEnv('ANTHROPIC_BASE_URL')
        yield String(isFirstPartyAnthropicBaseUrl())
      })())
      yield* withRequestProviderRoute('session-haiku', (async function* () {
        await Promise.resolve()
        yield readProviderEnv('ANTHROPIC_BASE_URL')
      })())
    }

    expect(await collect(withAgentProviderRoute(route, agentRun()))).toEqual([
      'deepseek-direct',
      undefined,
      'https://api.deepseek.example/anthropic',
      'false',
      'https://session.example/anthropic',
    ])
    expect(getProviderRouteForModel('deepseek-v4-pro')).toBeUndefined()
    expect(readProviderEnv('ANTHROPIC_BASE_URL')).toBe('https://session.example/anthropic')
  })

  test('reads the routed provider capabilities without changing the session answer for the same model', async () => {
    process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'deepseek-v4-pro'
    process.env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES = 'thinking'
    process.env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS = JSON.stringify({ 'deepseek-v4-pro': 128_000 })

    const routed = await collect(withAgentProviderRoute(route, (async function* () {
      yield [
        get3PModelCapabilityOverride('deepseek-v4-pro', 'effort'),
        getConfiguredModelContextWindow('deepseek-v4-pro'),
      ]
    })()))

    expect(routed).toEqual([[true, 1_000_000]])
    expect(get3PModelCapabilityOverride('deepseek-v4-pro', 'effort')).toBe(false)
    expect(getConfiguredModelContextWindow('deepseek-v4-pro')).toBe(128_000)
  })

  test.each([legacyEnvName('OPENAI_OAUTH_PROVIDER'), 'ECHOFLOW_OPENAI_OAUTH_PROVIDER'])('isolates Agent requests from session-wide %s', async (oauthEnvKey) => {
    // Session: a ChatGPT-account runtime with a 128k output cap, connecting directly.
    Object.assign(process.env, {
      CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: '128000',
      [oauthEnvKey]: '1',
      ANTHROPIC_MODEL: 'opusplan',
    })
    const proxied: ProviderRoute = {
      ...route,
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:41234/proxy/providers/deepseek-direct',
        CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: '8192',
      },
    }

    // As in claude.ts, the request scope is entered from inside the Agent run.
    async function* request() {
      await Promise.resolve()
      yield {
        budget: getConfiguredProviderOutputBudget(),
        budgetHeader: getOutputBudgetHeaders({}),
        // The account transport claims every model in the session, not here.
        openAITransport: isOpenAIResponsesModel('deepseek-v4-pro'),
        // Plan-mode swaps name the session's slots, never a pinned model.
        planModel: getRuntimeMainLoopModel({ permissionMode: 'plan', mainLoopModel: 'deepseek-v4-pro' }),
      }
    }
    const seen = await collect(withAgentProviderRoute(proxied, (async function* () {
      yield* withRequestProviderRoute('deepseek-v4-pro', request())
    })()))

    expect(seen).toEqual([{
      budget: 8192,
      budgetHeader: { 'x-agentmates-output-budget-source': 'explicit' },
      openAITransport: false,
      planModel: 'deepseek-v4-pro',
    }])
    expect(getConfiguredProviderOutputBudget()).toBe(128000)
    expect(isOpenAIResponsesModel('deepseek-v4-pro')).toBe(true)
  })

  test('budgets an Agent model by its provider before any request is built', async () => {
    process.env.CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS = '128000'
    const capped: ProviderRoute = { ...route, env: { ...route.env, CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: '8192' } }
    const { getMaxOutputTokensForModel } = await import('../../services/api/claude.js')

    const [inside] = await collect(withAgentProviderRoute(capped, (async function* () {
      yield [getMaxOutputTokensForModel('deepseek-v4-pro'), getMaxOutputTokensForModel('session-main')]
    })()))

    expect(inside).toEqual([8192, 128000])
    expect(getMaxOutputTokensForModel('deepseek-v4-pro')).toBe(128000)
  })

  test('keeps yielded request values distinct from the final Agent result across awaits', async () => {
    async function* request() {
      yield readProviderEnv('ANTHROPIC_BASE_URL')
      await Promise.resolve()
      return getRequestProviderRoute()
    }
    async function* agent() {
      return yield* withRequestProviderRoute(route.model, request())
    }

    const run: AsyncGenerator<string | undefined, ProviderRoute | undefined> = withAgentProviderRoute(route, agent())
    expect(await run.next()).toEqual({ done: false, value: route.env.ANTHROPIC_BASE_URL })
    expect(readProviderEnv('ANTHROPIC_BASE_URL')).toBe('https://session.example/anthropic')
    expect(await run.next()).toEqual({ done: true, value: route })
    expect(getProviderRouteForModel(route.model)).toBeUndefined()
  })

  test('closes the wrapped generator inside the route when the consumer stops early', async () => {
    let cleanupRoute: string | undefined
    const inner = (async function* () {
      try {
        yield 1
        yield 2
      } finally {
        cleanupRoute = getProviderRouteForModel('deepseek-v4-pro')?.providerId
      }
    })()

    for await (const value of withAgentProviderRoute(route, inner)) {
      expect(value).toBe(1)
      break
    }

    expect(cleanupRoute).toBe('deepseek-direct')
  })
})
