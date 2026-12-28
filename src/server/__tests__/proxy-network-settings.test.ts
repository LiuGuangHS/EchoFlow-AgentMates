import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { offlineFetch } from './helpers/offlineFetch.js'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { envNamesWithLegacy, legacyEnvName } from '../../shared/brandCompatibility.js'
import { handleNativeModelRequest, handleProxyRequest, withStreamIdleTimeout } from '../proxy/handler.js'
import { ProviderService } from '../services/providerService.js'
import { getEchoFlowInternalDir } from '../services/echoFlowConfigRoot.js'
import type { CreateProviderInput } from '../types/provider.js'
import {
  clearTraceCaptureStateForTests,
  drainTraceCaptureForTests,
  traceCaptureService,
} from '../services/traceCaptureService.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'

let tmpDir: string
let originalConfigDir: string | undefined

async function setup() {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-network-test-'))
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = tmpDir
  resetSettingsCache()
  clearTraceCaptureStateForTests()
}

async function teardown() {
  if (originalConfigDir !== undefined) {
    process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  } else {
    delete process.env.CLAUDE_CONFIG_DIR
  }
  resetSettingsCache()
  await drainTraceCaptureForTests()
  clearTraceCaptureStateForTests()
  await fs.rm(tmpDir, { recursive: true, force: true })
}

async function waitForTraceCall(sessionId: string) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const trace = await traceCaptureService.getSessionTrace(sessionId)
    if (trace.calls.length > 0 && trace.calls[0]?.response) return trace
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return traceCaptureService.getSessionTrace(sessionId)
}

describe('native model routes', () => {
  type Route = Awaited<ReturnType<ProviderService['openNativeModelRoute']>>
  const service = new ProviderService()
  const routes: Route[] = []
  const servers: ReturnType<typeof Bun.serve>[] = []
  const calls: Array<{ url: string; headers: Headers; body: { model: string; messages: unknown[] } }> = []
  const model = 'fixture-model'
  const message = { model, max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] }

  beforeEach(setup)
  afterEach(async () => {
    for (const route of routes.splice(0)) route.close()
    for (const server of servers.splice(0)) await server.stop(true)
    calls.length = 0
    await teardown()
  })

  function upstream(reply: (req: Request) => Response = () => Response.json({ type: 'message', content: [] })) {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        calls.push({ url: req.url, headers: req.headers, body: await req.json() as typeof calls[number]['body'] })
        return reply(req)
      },
    })
    servers.push(server)
    return server.url.origin
  }

  function save(baseUrl: string, overrides: Partial<CreateProviderInput> = {}) {
    return service.addProvider({
      presetId: 'custom', name: 'Native fixture', apiKey: 'fake-upstream-A', authStrategy: 'api_key',
      baseUrl, apiFormat: 'anthropic', models: { main: model, haiku: 'other-model', sonnet: '', opus: '' },
      ...overrides,
    })
  }

  async function open(id: string, modelId = model) {
    const route = await service.openNativeModelRoute(id, modelId)
    routes.push(route)
    return route
  }

  function send(route: Route, body: unknown = message, suffix = '/v1/messages', key = route.apiKey) {
    return fetch(route.baseURL + suffix, {
      method: 'POST',
      proxy: false,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'x-dsh-auth-token': 'foreign-token' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    })
  }

  for (const mode of ['direct', 'manual'] as const) {
    test(`native inference preserves the selected ${mode} route at the final fetch`, async () => {
      const saved = await save('https://model.fixture.invalid')
      const config = await service.getProviderForProxy(saved.id)
      if (!config) throw new Error('Missing fixture provider')
      const url = mode === 'manual' ? 'http://127.0.0.1:9876' : ''
      const originalFetch = globalThis.fetch
      const sends: Array<{ proxy: unknown; redirect?: RequestRedirect }> = []
      globalThis.fetch = offlineFetch(async (_, init) => {
        sends.push({ proxy: init && 'proxy' in init ? init.proxy : undefined, redirect: init?.redirect })
        return Response.json({ type: 'message', content: [] })
      })
      try {
        const response = await handleNativeModelRequest(
          new Request('http://127.0.0.1/v1/messages', { method: 'POST' }),
          { model, max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] },
          {
            config,
            network: { aiRequestTimeoutMs: 30_000, proxy: { mode, url } },
            signal: new AbortController().signal,
            validate: async () => {},
          },
        )
        expect(response.status).toBe(200)
        expect(sends).toEqual([{ proxy: mode === 'direct' ? false : url, redirect: 'error' }])
      } finally {
        globalThis.fetch = originalFetch
      }
    })
  }

  test('scopes direct DeepSeek and transformed OpenAI requests to independent loopback grants', async () => {
    const first = upstream()
    const second = upstream(() => Response.json({
      id: 'chat-1', model, choices: [{ message: { role: 'assistant', content: 'reply B' }, finish_reason: 'stop' }],
    }))
    const flash = 'deepseek-flash[1m]'
    const a = await save(first + '/anthropic', {
      presetId: 'deepseek', authStrategy: undefined, models: { main: flash, haiku: '', sonnet: '', opus: '' },
    })
    const b = await save(second, { apiKey: 'fake-upstream-B', apiFormat: 'openai_chat' })
    expect((await service.getProviderRuntimeEnv(a.id)).ANTHROPIC_BASE_URL).toBe(a.baseUrl)
    const [routeA, routeB] = await Promise.all([open(a.id, flash), open(b.id)])
    expect(routeA.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(routeA.apiKey).not.toBe(a.apiKey)
    expect(routeA.apiKey).not.toBe(routeB.apiKey)
    expect(routeA.fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(routeA.fingerprint).toBe(await new ProviderService().nativeModelFingerprint(a.id, flash))
    expect((await send(routeA, { ...message, model: flash }, '/v1/messages?beta=true')).status).toBe(200)
    expect(await (await send(routeB)).text()).toContain('reply B')
    expect(calls.map(call => [call.url, call.body.model, call.headers.get('authorization')])).toEqual([
      [first + '/anthropic/v1/messages', 'deepseek-flash', 'Bearer fake-upstream-A'],
      [second + '/v1/chat/completions', model, 'Bearer fake-upstream-B'],
    ])
    for (const call of calls) {
      expect(call.headers.has('x-dsh-auth-token')).toBe(false)
      expect(call.headers.has('x-api-key')).toBe(false)
    }
  })

  test('rejects cross-session keys, path overrides, tools, media and a different configured model before egress', async () => {
    const provider = await save(upstream())
    const a = await open(provider.id)
    const b = await open(provider.id)
    expect(a.fingerprint).toBe(b.fingerprint)
    expect(a.apiKey).not.toBe(b.apiKey)
    for (const key of [b.apiKey, provider.apiKey, '']) {
      expect((await send(a, message, '/v1/messages', key)).status).toBe(401)
    }
    for (const suffix of ['/v1/messages/count_tokens', '/proxy/v1/messages', '/v1/messages?model=other-model']) {
      expect((await send(a, message, suffix)).status).toBe(404)
    }
    expect((await fetch(a.baseURL + '/v1/messages', { headers: { 'x-api-key': a.apiKey } })).status).toBe(404)
    for (const changes of [
      { model: 'other-model' }, { tools: [{ name: 'write' }] }, { mcp_servers: [{}] },
      { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://invalid.test' } }] }] },
      { messages: [{ role: 'assistant', content: [{ type: 'tool_use', name: 'write' }] }] },
    ]) {
      expect((await send(a, { ...message, ...changes })).status).toBe(400)
    }
    expect(calls).toHaveLength(0)
    a.close()
    a.close()
    expect(a.signal.aborted).toBe(true)
    expect(await send(a).then(res => res.ok, () => false)).toBe(false)
    expect((await send(b)).ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].headers.get('x-api-key')).toBe(provider.apiKey)
  })

  test('renaming a provider or editing unrelated settings preserves the live and resumed model grant', async () => {
    const provider = await save(upstream())
    const route = await open(provider.id)
    const other = await open(provider.id, 'other-model')
    await service.updateProvider(provider.id, { name: 'Renamed', notes: 'New notes' })
    expect(await service.nativeModelFingerprint(provider.id, model)).toBe(route.fingerprint)
    expect(route.signal.aborted).toBe(false)
    await service.updateProvider(provider.id, {
      models: { ...provider.models, haiku: 'new-small-model' },
      imageGeneration: { model: 'unrelated-image-model', apiKey: 'fake-image' },
    })
    expect(other.signal.aborted).toBe(true)
    expect(route.signal.aborted).toBe(false)
    // Shape emitted by the zero-tool Node worker on its second turn.
    const body = {
      ...message, stream: true,
      system: [{ type: 'text', text: 'instructions', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
        { role: 'user', content: [{ type: 'text', text: 'second', cache_control: { type: 'ephemeral' } }] },
      ],
    }
    expect(await (await send(route, body, '/v1/messages?beta=true')).json()).toMatchObject({ type: 'message' })
    expect(calls[0].body).toEqual(body)
    route.close()
    const resumed = await open(provider.id)
    expect(resumed.fingerprint).toBe(route.fingerprint)
    expect(resumed.apiKey).not.toBe(route.apiKey)
    expect((await send(resumed)).ok).toBe(true)
    await service.updateProvider(provider.id, { authStrategy: 'auth_token' })
    expect(resumed.signal.aborted).toBe(true)
    expect(await service.nativeModelFingerprint(provider.id, model)).not.toBe(route.fingerprint)
  })

  test('rejects ambient accounts, managed credentials and unconfigured models, accepts a keyless local provider', async () => {
    const local = upstream()
    for (const id of ['claude-official', 'openai-official', 'grok-official', 'deepseek-account']) {
      await expect(open(id)).rejects.toThrow()
    }
    for (const input of [
      { presetId: 'official' }, { presetId: 'magpie' }, { presetId: 'echoflowsihub' },
      { runtimeKind: 'deepseek_oauth' }, { apiFormat: 'google_vertex' }, { apiFormat: 'bedrock_converse' },
      { credentialSource: { kind: 'echoflow-token', endpoint: 'main', tokenId: 'fake', tokenName: 'fixture' } },
      { apiKey: '', baseUrl: 'https://remote.invalid' }, { apiKey: '', presetId: 'ollama', baseUrl: 'https://remote.invalid' },
    ] satisfies Partial<CreateProviderInput>[]) {
      const provider = await save(local, input)
      await expect(service.nativeModelFingerprint(provider.id, model)).rejects.toThrow()
      await expect(open(provider.id)).rejects.toThrow()
    }
    const provider = await save(local, { apiKey: '' })
    await expect(open(provider.id, 'unknown-model')).rejects.toThrow()
    const route = await open(provider.id)
    expect(route.fingerprint).not.toBe(await service.nativeModelFingerprint(provider.id, 'other-model'))
    expect((await send(route)).ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].headers.has('authorization')).toBe(false)
    expect(calls[0].headers.has('x-api-key')).toBe(false)
  })

  test('key rotation interrupts a live stream and never retries the submitted text under the new grant', async () => {
    const disconnected = Promise.withResolvers<void>()
    const url = upstream(req => {
      req.signal.addEventListener('abort', () => disconnected.resolve(), { once: true })
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('event: ping\ndata: {}\n\n')) },
      }), { headers: { 'content-type': 'text/event-stream' } })
    })
    const provider = await save(url)
    const route = await open(provider.id)
    const stream = await send(route, { ...message, stream: true })
    const reader = stream.body!.getReader()
    expect((await reader.read()).done).toBe(false)
    await new ProviderService().updateProvider(provider.id, { apiKey: 'fake-upstream-B' })
    expect(route.signal.aborted).toBe(true)
    await disconnected.promise
    expect(await reader.read().then(chunk => chunk.done, () => true)).toBe(true)
    expect(await send(route).then(res => res.ok, () => false)).toBe(false)
    expect(await service.nativeModelFingerprint(provider.id, model)).not.toBe(route.fingerprint)
    expect(calls.map(call => call.headers.get('x-api-key'))).toEqual(['fake-upstream-A'])
  })

  test('invalidates the grant on proxy, endpoint, out-of-process key changes and deletion', async () => {
    const provider = await save(upstream())
    const a = await open(provider.id)
    await fs.writeFile(path.join(tmpDir, 'settings.json'), JSON.stringify({ network: { proxy: { mode: 'direct' } } }))
    expect(await send(a).then(res => res.ok, () => false)).toBe(false)
    expect(a.signal.aborted).toBe(true)
    const b = await open(provider.id)
    await service.updateProvider(provider.id, { baseUrl: upstream() })
    expect(b.signal.aborted).toBe(true)
    const c = await open(provider.id)
    const file = path.join(getEchoFlowInternalDir(tmpDir), 'providers.json')
    const index = JSON.parse(await fs.readFile(file, 'utf8'))
    index.providers[0].apiKey = 'replacement'
    await fs.writeFile(file, JSON.stringify(index))
    expect(await send(c).then(res => res.ok, () => false)).toBe(false)
    expect(c.signal.aborted).toBe(true)
    const d = await open(provider.id)
    await service.deleteProvider(provider.id)
    expect(d.signal.aborted).toBe(true)
    expect(calls).toHaveLength(0)
  })

  describe('desktop system proxy bridge', () => {
    const keys = [
      ...envNamesWithLegacy('SYSTEM_PROXY_URL'), ...envNamesWithLegacy('SYSTEM_PROXY_ERROR'),
      'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy',
    ]
    let previous: Record<string, string | undefined>
    beforeEach(() => {
      previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
      for (const key of keys) delete process.env[key]
    })
    afterEach(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })

    test('a new bridge port permits reopening but retires the live route before its next send', async () => {
      const target = upstream()
      const { id } = await save(target)
      process.env.ECHOFLOW_SYSTEM_PROXY_URL = upstream()
      const original = await open(id)
      process.env.ECHOFLOW_SYSTEM_PROXY_URL = upstream()
      expect(await send(original).then(res => res.ok, () => false)).toBe(false)
      expect(original.signal.aborted).toBe(true)
      expect(calls).toHaveLength(0)

      const reopened = await open(id)
      expect(reopened.fingerprint).toBe(original.fingerprint)
      expect((await send(reopened)).ok).toBe(true)
      expect(calls.map(call => call.url)).toEqual([target + '/v1/messages'])
      process.env.NO_PROXY = 'other.invalid'
      expect(await service.nativeModelFingerprint(id, model)).not.toBe(reopened.fingerprint)
    })

    test('the same loopback URL cannot transfer a live grant from an inherited proxy to the desktop bridge', async () => {
      const { id } = await save(upstream())
      const url = upstream()
      process.env.NO_PROXY = 'localhost,127.0.0.1,::1'
      process.env.no_proxy = process.env.NO_PROXY
      process.env.HTTPS_PROXY = url
      const inherited = await open(id)
      delete process.env.HTTPS_PROXY
      process.env.ECHOFLOW_SYSTEM_PROXY_URL = url
      expect(await service.nativeModelFingerprint(id, model)).not.toBe(inherited.fingerprint)
      expect(await send(inherited).then(res => res.ok, () => false)).toBe(false)
      expect(inherited.signal.aborted).toBe(true)
      expect(calls).toHaveLength(0)
    })

    test('only an exact desktop bridge origin can change ports, including across launcher prefix upgrades', async () => {
      const { id } = await save(upstream())
      const fingerprint = () => service.nativeModelFingerprint(id, model)
      const first = 'http://127.0.0.1:49123'
      const legacy = legacyEnvName('SYSTEM_PROXY_URL')
      process.env[legacy] = 'http://127.0.0.1:49124'
      const bridge = await fingerprint()
      delete process.env[legacy]
      process.env.ECHOFLOW_SYSTEM_PROXY_URL = first
      expect(await fingerprint()).toBe(bridge)
      for (const url of [
        'http://localhost:49123', 'http://127.1:49123', 'http://127.0.0.2:49123', 'https://127.0.0.1:49123',
        'http://127.0.0.1:0', 'http://127.0.0.1:80', 'http://127.0.0.1:65536',
        'http://127.0.0.1:049123', 'http://fixture@127.0.0.1:49123',
        ' ' + first, first + '/', first + '/proxy', first + '?route=other', first + '#other',
      ]) {
        process.env.ECHOFLOW_SYSTEM_PROXY_URL = url
        expect(await fingerprint()).not.toBe(bridge)
      }
    })

    test('preserves pre-fix fingerprints and binds ordinary environment and manual proxies to their ports', async () => {
      // 09db68846 stored only the effective proxy URL. At the same endpoint
      // a system bridge and an inherited proxy produced the same old digest.
      const id = '00000000-0000-4000-8000-000000000001'
      const provider = await save('http://127.0.0.1:46000')
      const file = path.join(getEchoFlowInternalDir(tmpDir), 'providers.json')
      const index = JSON.parse(await fs.readFile(file, 'utf8'))
      index.providers[0].id = id
      index.providerOrder = index.providerOrder.map((entry: string) => entry === provider.id ? id : entry)
      await fs.writeFile(file, JSON.stringify(index))
      const fingerprint = () => service.nativeModelFingerprint(id, model)
      const setProxy = (mode: 'direct' | 'manual', url = '') => fs.writeFile(
        path.join(tmpDir, 'settings.json'), JSON.stringify({ network: { proxy: { mode, url } } }),
      )
      const first = 'http://127.0.0.1:49123'
      const second = 'http://127.0.0.1:49124'
      expect(await fingerprint()).toBe('d446fe1a9b23938a20a55e3a96b3c4a32d067ca89117775160f0dcf7148edc68')
      process.env.HTTPS_PROXY = first
      const inherited = await fingerprint()
      expect(inherited).toBe('8e4edd70924de20eb502c54e422479aed50d9ff389b188e8caac9497ed3ee201')
      process.env.HTTPS_PROXY = second
      expect(await fingerprint()).not.toBe(inherited)
      delete process.env.HTTPS_PROXY
      process.env.ECHOFLOW_SYSTEM_PROXY_URL = first
      expect(await fingerprint()).not.toBe(inherited)
      await setProxy('direct')
      expect(await fingerprint()).toBe('7738394e0a9562dee0270a705e50d46b6c3b4fd040f8fbe9ee5b1e8eec0538c7')
      await setProxy('manual', first)
      const manual = await fingerprint()
      expect(manual).toBe('1770a52c5aa19646d376010949db27ca2db6eedf5eb0a3dd05abfe503c544de6')
      await setProxy('manual', second)
      expect(await fingerprint()).not.toBe(manual)
    })
  })

  test('keeps loopback credentials off an inherited HTTP proxy even when Bun reads the environment', async () => {
    const previous = process.env.HTTP_PROXY
    const local = upstream()
    const proxy = upstream(() => Response.json({ error: 'unexpected proxy access' }, { status: 403 }))
    process.env.HTTP_PROXY = proxy
    try {
      const provider = await save(local)
      const route = await open(provider.id)
      expect((await send(route)).ok).toBe(true)
      expect(calls.map(call => call.url)).toEqual([local + '/v1/messages'])
      await service.updateProvider(provider.id, { proxy: { mode: 'direct' } })
      expect(route.signal.aborted).toBe(true)
      expect((await send(await open(provider.id))).ok).toBe(true)
      expect(calls.map(call => call.url)).toEqual(Array(2).fill(local + '/v1/messages'))
    } finally {
      if (previous === undefined) delete process.env.HTTP_PROXY
      else process.env.HTTP_PROXY = previous
    }
  })

  test('redacts outbound text, restores replies and blocks redirects and echoed credentials', async () => {
    const other = upstream()
    const target = upstream(() => {
      if (calls.length === 1) return Response.json(calls[0].body.messages)
      if (calls.length === 2) return Response.redirect(other + '/leak', 307)
      return new Response('fake-upstream-A', { status: 401, headers: { 'x-secret': 'fake-upstream-A' } })
    })
    await fs.writeFile(path.join(tmpDir, 'settings.json'), JSON.stringify({
      localRedaction: { enabled: true, customWords: ['hello'] },
    }))
    const route = await open((await save(target)).id)
    expect(await (await send(route)).json()).toEqual(message.messages)
    expect(JSON.stringify(calls[0].body)).not.toContain('hello')
    expect((await send(route)).ok).toBe(false)
    const error = await send(route)
    expect(error.status).toBe(401)
    expect(error.headers.has('x-secret')).toBe(false)
    expect(await error.text()).not.toContain('fake-upstream-A')
    expect(calls.map(call => call.url)).toEqual(Array(3).fill(target + '/v1/messages'))
  })
})

describe('proxy network settings', () => {
  beforeEach(setup)
  afterEach(teardown)

  for (const apiFormat of ['openai_chat', 'openai_responses'] as const) {
    for (const upstreamStatus of [503, 200, 'thrown'] as const) {
      test(`${apiFormat} preserves policy refusal despite upstream ${upstreamStatus}`, async () => {
        const provider = await new ProviderService().addProvider({
          presetId: 'custom', name: 'Policy fixture', baseUrl: 'https://api.example.com',
          apiKey: 'sk-test', apiFormat,
          models: { main: 'test-model', haiku: 'test-model', sonnet: 'test-model', opus: 'test-model' },
        })
        const originalFetch = globalThis.fetch
        const upstreamFetch = mock(async () => {
          if (upstreamStatus === 'thrown') {
            throw Object.assign(new Error('Request denied'), { code: 'cyber_policy' })
          }
          return Response.json({
            error: { code: 'cyber_policy', message: 'Request denied' },
          }, { status: upstreamStatus })
        })
        globalThis.fetch = offlineFetch(upstreamFetch)
        try {
          const req = new Request(`http://localhost:3456/proxy/providers/${provider.id}/v1/messages`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'test-model', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] }),
          })
          const res = await handleProxyRequest(req, new URL(req.url))
          expect(res.status).toBe(403)
          expect(await res.json()).toMatchObject({ error: { type: 'permission_error', code: 'cyber_policy' } })
          expect(upstreamFetch).toHaveBeenCalledTimes(1)
        } finally {
          globalThis.fetch = originalFetch
        }
      })
    }
  }

  test('uses configured AI request timeout for non-stream upstream requests', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({
        network: {
          aiRequestTimeoutMs: 45_000,
          proxy: { mode: 'system', url: '' },
        },
      }),
      'utf-8',
    )

    const svc = new ProviderService()
    const provider = await svc.addProvider({
      presetId: 'custom',
      name: 'OpenAI Proxy',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      apiFormat: 'openai_chat',
      models: {
        main: 'model-main',
        haiku: 'model-main',
        sonnet: 'model-main',
        opus: 'model-main',
      },
    })

    const originalFetch = globalThis.fetch
    const originalTimeout = AbortSignal.timeout
    const timeoutCalls: number[] = []
    globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, _init?: RequestInit) => {
      return new Response(JSON.stringify({
        id: 'chatcmpl-network-timeout',
        object: 'chat.completion',
        created: 0,
        model: 'model-main',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))
    AbortSignal.timeout = ((ms: number) => {
      timeoutCalls.push(ms)
      return originalTimeout(ms)
    }) as typeof AbortSignal.timeout

    try {
      const body = {
        model: 'model-main',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hello' }],
      }
      const req = new Request(
        `http://localhost:3456/proxy/providers/${provider.id}/v1/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      )
      const res = await handleProxyRequest(req, new URL(req.url))

      expect(res.status).toBe(200)
      expect(timeoutCalls).toEqual([45_000])
    } finally {
      AbortSignal.timeout = originalTimeout
      globalThis.fetch = originalFetch
    }
  })

  test('uses configured AI request timeout for non-stream Responses upstream requests', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({
        network: {
          aiRequestTimeoutMs: 45_000,
          proxy: { mode: 'system', url: '' },
        },
      }),
      'utf-8',
    )

    const svc = new ProviderService()
    const provider = await svc.addProvider({
      presetId: 'custom',
      name: 'OpenAI Responses Proxy',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      apiFormat: 'openai_responses',
      models: {
        main: 'model-main',
        haiku: 'model-main',
        sonnet: 'model-main',
        opus: 'model-main',
      },
    })

    const originalFetch = globalThis.fetch
    const originalTimeout = AbortSignal.timeout
    const timeoutCalls: number[] = []
    globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, _init?: RequestInit) => {
      return new Response(JSON.stringify({
        id: 'resp-network-timeout',
        status: 'completed',
        model: 'model-main',
        output: [{
          type: 'message',
          content: [{ type: 'output_text', text: 'ok' }],
        }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))
    AbortSignal.timeout = ((ms: number) => {
      timeoutCalls.push(ms)
      return originalTimeout(ms)
    }) as typeof AbortSignal.timeout

    try {
      const body = {
        model: 'model-main',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hello' }],
      }
      const req = new Request(
        `http://localhost:3456/proxy/providers/${provider.id}/v1/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      )
      const res = await handleProxyRequest(req, new URL(req.url))

      expect(res.status).toBe(200)
      expect(timeoutCalls).toEqual([45_000])
    } finally {
      AbortSignal.timeout = originalTimeout
      globalThis.fetch = originalFetch
    }
  })

  test('bypasses inherited system proxy for direct OpenAI-compatible upstream requests', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({
        network: {
          proxy: { mode: 'direct', url: '' },
        },
      }),
      'utf-8',
    )

    const svc = new ProviderService()
    const provider = await svc.addProvider({
      presetId: 'custom',
      name: 'Direct OpenAI Proxy',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      apiFormat: 'openai_chat',
      models: {
        main: 'model-main',
        haiku: 'model-main',
        sonnet: 'model-main',
        opus: 'model-main',
      },
    })

    const originalFetch = globalThis.fetch
    const originalHttpProxy = process.env.HTTP_PROXY
    const originalHttpsProxy = process.env.HTTPS_PROXY
    const originalLowerHttpProxy = process.env.http_proxy
    const originalLowerHttpsProxy = process.env.https_proxy
    const calls: Array<{ url: string; proxy?: string }> = []
    process.env.HTTP_PROXY = 'http://127.0.0.1:1181'
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1181'
    delete process.env.http_proxy
    delete process.env.https_proxy
    globalThis.fetch = offlineFetch(mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        proxy: (init as RequestInit & { proxy?: string } | undefined)?.proxy,
      })
      return new Response(JSON.stringify({
        id: 'chatcmpl-direct-runtime',
        object: 'chat.completion',
        created: 0,
        model: 'model-main',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))

    try {
      const body = {
        model: 'model-main',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hello' }],
      }
      const req = new Request(
        `http://localhost:3456/proxy/providers/${provider.id}/v1/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      )
      const res = await handleProxyRequest(req, new URL(req.url))

      expect(res.status).toBe(200)
      expect(calls.map((call) => call.url)).toEqual(['https://api.example.com/v1/chat/completions'])
      expect(calls.map((call) => call.proxy)).toEqual([undefined])
    } finally {
      globalThis.fetch = originalFetch
      if (originalHttpProxy === undefined) delete process.env.HTTP_PROXY
      else process.env.HTTP_PROXY = originalHttpProxy
      if (originalHttpsProxy === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = originalHttpsProxy
      if (originalLowerHttpProxy === undefined) delete process.env.http_proxy
      else process.env.http_proxy = originalLowerHttpProxy
      if (originalLowerHttpsProxy === undefined) delete process.env.https_proxy
      else process.env.https_proxy = originalLowerHttpsProxy
    }
  })

  test('bypasses manual proxy for loopback OpenAI-compatible upstream requests', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({
        network: {
          proxy: { mode: 'manual', url: 'http://127.0.0.1:1181' },
        },
      }),
      'utf-8',
    )

    const svc = new ProviderService()
    const provider = await svc.addProvider({
      presetId: 'custom',
      name: 'Local OpenAI Proxy',
      baseUrl: 'http://127.0.0.1:11434',
      apiKey: 'sk-test',
      apiFormat: 'openai_chat',
      models: {
        main: 'model-main',
        haiku: 'model-main',
        sonnet: 'model-main',
        opus: 'model-main',
      },
    })

    const originalFetch = globalThis.fetch
    const calls: Array<{ url: string; proxy?: string }> = []
    globalThis.fetch = offlineFetch(mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        proxy: (init as RequestInit & { proxy?: string } | undefined)?.proxy,
      })
      return new Response(JSON.stringify({
        id: 'chatcmpl-local-runtime',
        object: 'chat.completion',
        created: 0,
        model: 'model-main',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))

    try {
      const body = {
        model: 'model-main',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hello' }],
      }
      const req = new Request(
        `http://localhost:3456/proxy/providers/${provider.id}/v1/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      )
      const res = await handleProxyRequest(req, new URL(req.url))

      expect(res.status).toBe(200)
      expect(calls.map((call) => call.url)).toEqual(['http://127.0.0.1:11434/v1/chat/completions'])
      expect(calls.map((call) => call.proxy)).toEqual([undefined])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('records redacted OpenAI proxy request headers in trace capture', async () => {
    const svc = new ProviderService()
    const provider = await svc.addProvider({
      presetId: 'custom',
      name: 'OpenAI Trace Proxy',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-trace-secret',
      apiFormat: 'openai_chat',
      models: {
        main: 'model-main',
        haiku: 'model-main',
        sonnet: 'model-main',
        opus: 'model-main',
      },
    })

    const originalFetch = globalThis.fetch
    globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, _init?: RequestInit) => {
      return new Response(JSON.stringify({
        id: 'chatcmpl-trace-headers',
        object: 'chat.completion',
        created: 0,
        model: 'model-main',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))

    try {
      const req = new Request(
        `http://localhost:3456/proxy/providers/${provider.id}/v1/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-claude-code-session-id': 'session-proxy-trace-headers',
          },
          body: JSON.stringify({
            model: 'model-main',
            max_tokens: 64,
            messages: [{ role: 'user', content: 'hello' }],
          }),
        },
      )

      const res = await handleProxyRequest(req, new URL(req.url))
      expect(res.status).toBe(200)

      const trace = await waitForTraceCall('session-proxy-trace-headers')
      expect(trace.calls).toHaveLength(1)
      expect(trace.calls[0].request.headers.Authorization).toBe('[redacted]')
      expect(trace.calls[0].request.headers['Content-Type']).toBe('application/json')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('uses configured AI request timeout while opening and reading streaming upstream requests', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({
        network: {
          aiRequestTimeoutMs: 180_000,
          proxy: { mode: 'system', url: '' },
        },
      }),
      'utf-8',
    )

    const svc = new ProviderService()
    const provider = await svc.addProvider({
      presetId: 'custom',
      name: 'OpenAI Proxy',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      apiFormat: 'openai_chat',
      models: {
        main: 'model-main',
        haiku: 'model-main',
        sonnet: 'model-main',
        opus: 'model-main',
      },
    })

    const originalFetch = globalThis.fetch
    const originalTimeout = AbortSignal.timeout
    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    const timeoutCalls: number[] = []
    const timers: Array<{ ms: number | undefined; cleared: boolean }> = []
    globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
            controller.close()
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    }))
    AbortSignal.timeout = ((ms: number) => {
      timeoutCalls.push(ms)
      return originalTimeout(ms)
    }) as typeof AbortSignal.timeout
    globalThis.setTimeout = ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      const timer = { ms, cleared: false }
      timers.push(timer)
      return timer as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    globalThis.clearTimeout = (timer?: unknown) => {
      const found = timers.find((entry) => entry === timer)
      if (found) found.cleared = true
    }

    try {
      const body = {
        model: 'model-main',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      }
      const req = new Request(
        `http://localhost:3456/proxy/providers/${provider.id}/v1/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      )
      const res = await handleProxyRequest(req, new URL(req.url))
      await res.text()

      expect(res.status).toBe(200)
      expect(timeoutCalls).toEqual([])
      expect(timers).toEqual([
        { ms: 180_000, cleared: true },
        { ms: 180_000, cleared: true },
        { ms: 180_000, cleared: true },
      ])
    } finally {
      globalThis.clearTimeout = originalClearTimeout
      globalThis.setTimeout = originalSetTimeout
      AbortSignal.timeout = originalTimeout
      globalThis.fetch = originalFetch
    }
  })

  test('fails a streaming upstream body that stops producing chunks', async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {\"id\":\"chunk-1\",\"choices\":[]}\n\n'))
      },
    })

    await expect(new Response(withStreamIdleTimeout(stalled, 20)).text())
      .rejects
      .toThrow('Upstream stream idle timeout after 20ms')
  })

  test('propagates streaming upstream body errors before the idle timeout fires', async () => {
    let pulls = 0
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        if (pulls === 1) {
          controller.enqueue(new TextEncoder().encode('data: {\"id\":\"chunk-1\",\"choices\":[]}\n\n'))
          return
        }
        controller.error(new Error('upstream body failed'))
      },
    })
    const reader = withStreamIdleTimeout(upstream, 1_000).getReader()

    expect(await reader.read()).toEqual({
      done: false,
      value: new TextEncoder().encode('data: {\"id\":\"chunk-1\",\"choices\":[]}\n\n'),
    })
    await expect(reader.read()).rejects.toThrow('upstream body failed')
  })

  test('cancels the upstream body when the downstream stream is canceled', async () => {
    let cancelReason: unknown = null
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {\"id\":\"chunk-1\",\"choices\":[]}\n\n'))
      },
      cancel(reason) {
        cancelReason = reason
      },
    })
    const reader = withStreamIdleTimeout(upstream, 1_000).getReader()

    expect((await reader.read()).done).toBe(false)
    await reader.cancel('downstream closed')

    expect(cancelReason).toBe('downstream closed')
  })
})

/**
 * Gateways that route on a client-supplied session id make that id part of the
 * request, and the OpenAI paths hand their outgoing headers to trace capture
 * verbatim. A trace is meant to be shareable when reporting a bug, so the id has
 * to be redacted alongside the credential.
 */
describe('gateway client headers in trace capture', () => {
  beforeEach(setup)
  afterEach(teardown)

  test('redacts the routing session id on the OpenAI Chat path', async () => {
    const provider = await new ProviderService().addProvider({
      presetId: 'opencode-go',
      name: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'sk-opencode-trace',
      apiFormat: 'openai_chat',
      models: { main: 'glm-5.3', haiku: 'glm-5.3-flash', sonnet: 'glm-5.3', opus: 'glm-5.3' },
    })

    const originalFetch = globalThis.fetch
    globalThis.fetch = offlineFetch(mock(async () => Response.json({
      id: 'chatcmpl-trace',
      object: 'chat.completion',
      model: 'glm-5.3',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })))

    try {
      const sessionId = 'session-opencode-trace'
      const req = new Request(`http://localhost:3456/proxy/providers/${provider.id}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-claude-code-session-id': sessionId },
        body: JSON.stringify({ model: 'glm-5.3', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] }),
      })
      expect((await handleProxyRequest(req, new URL(req.url))).status).toBe(200)

      const trace = await waitForTraceCall(sessionId)
      expect(trace.calls).toHaveLength(1)
      const headers = trace.calls[0]!.request.headers
      expect(headers['x-opencode-session']).toBe('[redacted]')
      expect(headers.Authorization).toBe('[redacted]')
      // Non-sensitive headers still survive, so the trace stays useful.
      expect(headers['Content-Type']).toBe('application/json')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
