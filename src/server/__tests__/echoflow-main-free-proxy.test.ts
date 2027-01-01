import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { getSessionId, getSessionProjectDir, regenerateSessionId, switchSession } from '../../bootstrap/state.js'
import { getEchoFlowInternalDir } from '../services/echoFlowConfigRoot.js'
import { getAnthropicClient, type MessageClient } from '../../services/api/client.js'
import { withRetry } from '../../services/api/withRetry.js'
import { applyConfigEnvironmentVariables, applySafeConfigEnvironmentVariables } from '../../utils/managedEnv.js'
import { resolveAgentProviderRoute } from '../../utils/model/agentProviderRoute.js'
import { getMainLoopModel } from '../../utils/model/model.js'
import { runWithAgentProviderRoute } from '../../utils/model/providerEnvScope.js'
import { ensureStandaloneProviderProxy, stopStandaloneProviderProxyForTests } from '../proxy/standaloneProviderProxy.js'
import { clearTraceCaptureStateForTests, drainTraceCaptureForTests } from '../services/traceCaptureService.js'
import { diagnosticsService } from '../services/diagnosticsService.js'
import { offlineFetch } from './helpers/offlineFetch.js'
import { handleProxyRequest } from '../proxy/handler.js'
import { handleEchoFlowApi } from '../api/echoflow.js'
import { ECHOFLOW_BASE_URLS, echoFlowAccountService } from '../services/echoflowApiService.js'
import { ProviderService, type ProviderProcessBinding } from '../services/providerService.js'
import { mainFreeAttestHeaders } from '../services/echoFlowMainFreeService.js'
import { setEchoFlowMainFreeRetryWaitForTests } from '../proxy/echoFlowMainFreeRetry.js'

let configDir: string
let oldConfigDir: string | undefined
let oldHome: string | undefined
let oldBridgeToken: string | undefined
let oldBridgeUrl: string | undefined
let oldNetworkBridgeToken: string | undefined
let oldFetch: typeof fetch
let inferenceCalls: { url: string; headers: Headers; body: Record<string, unknown> }[]
let retryWaits: number[]
let freeModels: string[]
let createdTokens: string[]
let existingTokens: { id: number; name: string; key: string; status: number }[]

/** Drive the whole retry budget without spending real time on the backoff. */
async function compressRetryWaits(delayMs: number) {
  retryWaits.push(delayMs)
  return true
}

beforeEach(async () => {
  configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echoflow-main-free-proxy-'))
  oldConfigDir = process.env.CLAUDE_CONFIG_DIR
  oldHome = process.env.HOME
  oldBridgeToken = process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN
  oldBridgeUrl = process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL
  oldNetworkBridgeToken = process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN
  process.env.CLAUDE_CONFIG_DIR = configDir
  process.env.HOME = path.join(configDir, 'home')
  process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN = 'bridge-test'
  delete process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL
  delete process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN
  oldFetch = globalThis.fetch
  inferenceCalls = []
  retryWaits = []
  freeModels = ['main-free-model']
  createdTokens = []
  existingTokens = []
  setEchoFlowMainFreeRetryWaitForTests(compressRetryWaits)
  globalThis.fetch = Object.assign(mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    if (url.endsWith('/api/status')) return Response.json({ success: true, data: {} })
    if (url.endsWith('/api/user/self')) {
      return Response.json({ success: true, data: { id: 851842, username: 'tester', quota: 1000000 } })
    }
    if (url.endsWith('/api/token/') && init?.method === 'POST') {
      createdTokens.push(JSON.parse(String(init.body)).name)
      return Response.json({ success: true, data: 'sk-main-call' })
    }
    if (url.includes('/api/token/?') || url.endsWith('/api/token/search')) {
      const items = createdTokens.map((name, i) => ({ id: i + 1, name, status: 'enabled' }))
      if (url.endsWith('/api/token/search')) {
        const matches = headers.get('x-token-search') === 'sk-main-call' ? items : []
        return Response.json({ success: true, data: { items: matches } })
      }
      return Response.json({ success: true, data: { items: [...existingTokens, ...items] } })
    }
    if (url.endsWith('/desktop/v1/free-tier/status')) {
      return Response.json({ success: true, data: { enabled: true, free_models: freeModels, remaining_today: 12 } })
    }
    if (url.endsWith('/api/desktop/attest')) {
      const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60 })).toString('base64url')
      return Response.json({ success: true, data: { key: `dsk-${payload}.signature` } })
    }
    if (url.endsWith('/api/desktop-config/model-delivery')) {
      return Response.json({ success: true, data: { free_models: freeModels } })
    }
    if (url.endsWith('/desktop/v1/chat/completions')) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      inferenceCalls.push({ url, headers, body })
      return Response.json({
        id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    }
    throw new Error(`Unexpected upstream request ${url}`)
  }), { preconnect() {} })
})

afterEach(async () => {
  stopStandaloneProviderProxyForTests()
  await diagnosticsService.drainForMigration()
  globalThis.fetch = oldFetch
  setEchoFlowMainFreeRetryWaitForTests(undefined)
  echoFlowAccountService.clearCredential('main')
  if (oldConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = oldConfigDir
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  if (oldBridgeToken === undefined) delete process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN
  else process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN = oldBridgeToken
  if (oldBridgeUrl === undefined) delete process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL
  else process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL = oldBridgeUrl
  if (oldNetworkBridgeToken === undefined) delete process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN
  else process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN = oldNetworkBridgeToken
  await fs.rm(configDir, { recursive: true, force: true })
})

function accountRoute(pathname: string, method: string, body?: unknown) {
  const url = new URL(`http://127.0.0.1${pathname}`)
  return handleEchoFlowApi(new Request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-echoflow-site-session-bridge': 'bridge-test',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), url, pathname.split('/').filter(Boolean))
}

async function signIn() {
  const signedIn = await accountRoute('/api/echoflow/account/credential', 'POST', {
    endpoint: 'main', kind: 'session', cookie: 'session=live', userId: '851842',
  })
  expect(signedIn.status).toBe(200)
}

async function createFreeProvider() {
  const created = await accountRoute('/api/echoflow/free-provider', 'POST', {})
  expect(created.status, await created.clone().text()).toBe(201)
  return (await created.json() as { provider: { id: string; models: { main: string } } }).provider
}

async function configuredProvider() {
  await signIn()
  return (await createFreeProvider()).id
}

async function openProcess(providerId: string) {
  const capture: { binding?: ProviderProcessBinding } = {}
  const { env } = await new ProviderService().resolveProcessProvider(providerId, capture)
  const reference = new URL(env.ANTHROPIC_BASE_URL!).pathname.split('/').pop()!
  return { reference, binding: capture.binding! }
}

function inferenceRequest(providerId: string, model: string) {
  const url = new URL(`http://127.0.0.1/proxy/providers/${providerId}/v1/messages`)
  return handleProxyRequest(new Request(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer proxy-managed', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
  }), url)
}

function streamingInferenceRequest(providerId: string, model: string) {
  const url = new URL(`http://127.0.0.1/proxy/providers/${providerId}/v1/messages`)
  return handleProxyRequest(new Request(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer proxy-managed', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  }), url)
}

/** Replace the station endpoint with a scripted sequence of upstream answers. */
function scriptUpstream(answers: (() => Response)[]) {
  const original = globalThis.fetch
  let index = 0
  globalThis.fetch = Object.assign(mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (!url.endsWith('/desktop/v1/chat/completions')) return original(input, init)
    inferenceCalls.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
    const answer = answers[Math.min(index, answers.length - 1)]!
    index += 1
    return answer()
  }), { preconnect() {} })
}

const cliRequest = { model: 'main-free-model', max_tokens: 32, messages: [{ role: 'user' as const, content: 'hi' }] }
const paidSource = {
  kind: 'echoflow-token', endpoint: 'main', accountId: 'fixture-user', tokenId: 'paid-id', tokenName: 'fixture',
} as const

function addPaidProvider(providers: ProviderService, apiFormat: 'openai_chat' | 'anthropic' = 'openai_chat') {
  const model = cliRequest.model
  return providers.addProvider({
    name: 'Paid', presetId: 'echoflowai', baseUrl: ECHOFLOW_BASE_URLS.main, apiKey: 'sk-paid',
    apiFormat, authStrategy: 'auth_token', credentialSource: paidSource,
    models: { main: model, haiku: model, sonnet: model, opus: model },
  })
}

async function sendCli(client: MessageClient, model = cliRequest.model) {
  return client.beta.messages.create({ ...cliRequest, model })
}

async function openCliClient(origin: string, model = getMainLoopModel()) {
  return getAnthropicClient({
    maxRetries: 0, model,
    fetchOverride: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin !== origin) throw new Error('Unexpected CLI destination')
      return oldFetch(input, { ...init, redirect: 'error' })
    },
  })
}

async function withStandaloneClient(run: (client: MessageClient) => Promise<void>) {
  const previous = { ...process.env }
  try {
    delete process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST
    applySafeConfigEnvironmentVariables()
    const base = new URL(process.env.ANTHROPIC_BASE_URL!)
    expect(base.hostname).toBe('127.0.0.1')
    expect(Number(base.port)).toBeGreaterThan(0)
    const client = await openCliClient(base.origin)
    expect(client.baseURL).toBe(base.href)
    await run(client)
  } finally {
    await drainTraceCaptureForTests()
    clearTraceCaptureStateForTests()
    await diagnosticsService.drainForMigration()
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env, previous)
  }
}

function sseResponse(frames: string[]) {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

const COMPLETED_CHUNK = 'data: {"id":"1","model":"main-free-model","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
const DONE = 'data: [DONE]\n\n'

describe('main free-tier provider proxy', () => {
  test.each(['new account', 'masked legacy key'])('the first CLI turn uses the explicitly activated free model with a %s', async state => {
    const selected = 'other-free-model'
    freeModels.push(selected)
    await signIn()
    if (state === 'masked legacy key') {
      existingTokens = [
        { id: 11, name: 'echoflow-code', key: 'sk-****1234', status: 1 },
        { id: 12, name: 'user-work', key: 'sk-business', status: 1 },
      ]
      expect((await accountRoute('/api/echoflow/account', 'PUT', { endpoint: 'main' })).ok).toBe(true)
    }
    const allowance = await accountRoute('/api/echoflow/free-tier', 'GET')
    expect(await allowance.json()).toMatchObject({ status: { enabled: true, remainingToday: 12, ready: false, canPrepare: true } })
    expect(createdTokens).toHaveLength(0)
    const provider = await createFreeProvider()
    expect(provider.models.main).toBe(cliRequest.model)
    expect(await new ProviderService().activateProvider(provider.id, undefined, selected)).toBe(selected)
    await withStandaloneClient(async client => {
      const safeModel = process.env.ANTHROPIC_MODEL
      applyConfigEnvironmentVariables()
      expect(process.env.ANTHROPIC_BASE_URL).toBe(client.baseURL)
      const model = getMainLoopModel()
      const reply = await sendCli(client, model)
      expect(reply).toMatchObject({ model: selected, role: 'assistant' })
      expect({ safeModel, model, sent: inferenceCalls.map(call => call.body.model) }).toEqual({
        safeModel: selected, model: selected, sent: [selected],
      })
      expect(inferenceCalls[0]?.url).toBe('https://api.echoflowai.cc/desktop/v1/chat/completions')
      expect(inferenceCalls[0]?.headers.get('authorization')).toBe('Bearer sk-main-call')
      expect(inferenceCalls[0]?.headers.get(Object.keys(mainFreeAttestHeaders('probe'))[0]!)).toMatch(/^dsk-/)
      expect(createdTokens).toHaveLength(1)
    })
  })

  test('a hand-picked free model retired before the first turn never falls back to the main slot', async () => {
    const selected = 'retired-model'
    freeModels.push(selected)
    const id = await configuredProvider()
    await new ProviderService().activateProvider(id, undefined, selected)
    freeModels = [cliRequest.model]
    await withStandaloneClient(async client => {
      const model = getMainLoopModel()
      expect(model).toBe(selected)
      await expect(sendCli(client, model)).rejects.toMatchObject({ status: 400 })
      expect(inferenceCalls).toHaveLength(0)
      expect(createdTokens).toHaveLength(1)
    })
  })

  test('automatic sync keeps a valid free model and its process until the account signs in again', async () => {
    freeModels = ['main-free-model', 'other-free-model']
    const providerId = await configuredProvider()
    const select = await accountRoute('/api/echoflow/free-provider', 'POST', { model: 'other-free-model', name: 'Fixture' })
    expect(select.status).toBe(201)
    const { reference, binding } = await openProcess(providerId)
    try {
      const sync = await accountRoute('/api/echoflow/free-provider', 'POST', {})
      expect(sync.status).toBe(201)
      expect(await sync.json()).toMatchObject({ provider: { id: providerId, name: 'Fixture', models: { main: 'other-free-model' } } })
      expect((await inferenceRequest(reference, 'other-free-model')).status).toBe(200)
      expect(await new ProviderService().checkAuthStatus(providerId)).toEqual({
        hasAuth: true, source: 'echoflow-main-free', activeProvider: 'Fixture',
      })
      expect(await configuredProvider()).toBe(providerId)
      expect((await inferenceRequest(reference, 'other-free-model')).status).toBe(410)
      expect(inferenceCalls).toHaveLength(1)
    } finally {
      binding.controller.abort()
    }
  })

  test('equivalent free catalog sync preserves a process but a removed model retires it', async () => {
    const providerId = await configuredProvider()
    const { reference, binding } = await openProcess(providerId)
    try {
      expect((await accountRoute('/api/echoflow/free-provider', 'POST', {})).status).toBe(201)
      expect((await inferenceRequest(reference, 'main-free-model')).status).toBe(200)
      freeModels = ['replacement']
      const sync = await accountRoute('/api/echoflow/free-provider', 'POST', {})
      expect(sync.status).toBe(409)
      expect(await sync.json()).toMatchObject({ error: 'model_unavailable' })
      expect(await new ProviderService().getProvider(providerId)).toMatchObject({
        models: { main: 'main-free-model' }, credentialSource: { freeModels: ['replacement'] },
      })
      expect((await inferenceRequest(reference, 'main-free-model')).status).toBe(410)
      expect(inferenceCalls).toHaveLength(1)
      const selected = await accountRoute('/api/echoflow/free-provider', 'POST', { model: 'replacement' })
      expect(selected.status).toBe(201)
      expect(await selected.json()).toMatchObject({ provider: { id: providerId, models: { main: 'replacement' } } })
      expect((await inferenceRequest(reference, 'replacement')).status).toBe(410)
      expect((await inferenceRequest(providerId, 'replacement')).status).toBe(200)
      expect(inferenceCalls.map(call => call.body.model)).toEqual(['main-free-model', 'replacement'])
      expect(createdTokens).toHaveLength(1)
    } finally {
      binding.controller.abort()
    }
  })

  test('sends the real model id and both station credentials to desktop chat completions', async () => {
    const providerId = await configuredProvider()
    const response = await inferenceRequest(providerId, 'main-free-model')
    expect(response.status).toBe(200)
    expect(inferenceCalls).toHaveLength(1)
    expect(inferenceCalls[0]?.url).toBe('https://api.echoflowai.cc/desktop/v1/chat/completions')
    expect(inferenceCalls[0]?.headers.get('authorization')).toBe('Bearer sk-main-call')
    const attestHeader = Object.keys(mainFreeAttestHeaders('dsk-probe'))[0]!
    expect(inferenceCalls[0]?.headers.get(attestHeader)).toMatch(/^dsk-/)
    expect(inferenceCalls[0]?.body.model).toBe('main-free-model')
  })

  test('rejects a non-free model without sending an inference request', async () => {
    const providerId = await configuredProvider()
    const response = await inferenceRequest(providerId, 'paid-model')
    expect(response.status).toBe(400)
    expect(inferenceCalls).toHaveLength(0)
  })

  test('a first turn with an expired device credential forwards the attestation 429 and stops', async () => {
    const id = await configuredProvider()
    const statePath = path.join(getEchoFlowInternalDir(configDir), 'echoflow-main-free.json')
    const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
    state.attest.expiresAt = Date.now() - 1
    await fs.writeFile(statePath, JSON.stringify(state))
    const station = globalThis.fetch
    let attempts = 0
    const retryAfter = 'Fri, 01 Jan 2038 00:00:00 GMT'
    globalThis.fetch = offlineFetch(async (input, init) => {
      if (!String(input).endsWith('/api/desktop/attest')) return station(input, init)
      attempts++
      return Response.json({ success: false }, {
        status: 429, headers: { 'retry-after': retryAfter, 'retry-after-ms': '61500', 'set-cookie': 'private' },
      })
    })
    const response = await inferenceRequest(id, cliRequest.model)
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe(retryAfter)
    expect(response.headers.get('retry-after-ms')).toBe('61500')
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(attempts).toBe(1)
    expect(inferenceCalls).toHaveLength(0)
  })

  test.each([401, 403, 429])('a free catalog rejection keeps HTTP %d and blocks the first message', async status => {
    const id = await configuredProvider()
    const station = globalThis.fetch
    globalThis.fetch = offlineFetch(async (input, init) => {
      if (!String(input).endsWith('/api/desktop-config/model-delivery')) return station(input, init)
      return Response.json({ success: false, message: 'catalog refused' }, { status })
    })
    const response = await inferenceRequest(id, cliRequest.model)
    expect(response.status).toBe(status)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(inferenceCalls).toHaveLength(0)
  })

  test.each([
    ['60', '60000', true],
    ['Fri, 01 Jan 2038 00:00:00 GMT', null, true],
    [null, '725', true],
    ['not a duration', 'private', false],
  ] as const)('a catalog 429 forwards only valid wait values (%s, %s) without replay', async (seconds, millis, valid) => {
    const id = await configuredProvider()
    const station = globalThis.fetch
    let catalogReads = 0
    globalThis.fetch = offlineFetch(async (input, init) => {
      if (!String(input).endsWith('/api/desktop-config/model-delivery')) return station(input, init)
      catalogReads++
      const headers = new Headers({ 'set-cookie': 'private', 'x-should-retry': 'true' })
      if (seconds) headers.set('retry-after', seconds)
      if (millis) headers.set('retry-after-ms', millis)
      return Response.json({ success: false }, { status: 429, headers })
    })
    const response = await inferenceRequest(id, cliRequest.model)
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe(valid ? seconds : null)
    expect(response.headers.get('retry-after-ms')).toBe(valid ? millis : null)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(catalogReads).toBe(1)
    expect(inferenceCalls).toHaveLength(0)
  })

  test('free inference refuses redirects before a request can leave the desktop endpoint', async () => {
    const id = await configuredProvider()
    const station = globalThis.fetch
    const modes: RequestRedirect[] = []
    globalThis.fetch = offlineFetch(async (input, init) => {
      if (!String(input).endsWith('/desktop/v1/chat/completions')) return station(input, init)
      modes.push(init?.redirect ?? 'follow')
      throw new TypeError('Redirect rejected')
    })
    const response = await inferenceRequest(id, cliRequest.model)
    expect(modes).toEqual(['error'])
    expect(response.headers.get('x-should-retry')).toBe('false')
  })

  test('retries a saturated relay five times on the free endpoint and then answers with its status', async () => {
    const providerId = await configuredProvider()
    scriptUpstream([() => Response.json({ error: { message: 'Current group upstream load is saturated' } }, { status: 429 })])

    const response = await inferenceRequest(providerId, 'main-free-model')

    expect(response.status).toBe(429)
    // One first attempt plus five retries, every one of them on the free route.
    expect(inferenceCalls).toHaveLength(6)
    expect(inferenceCalls.every(call => call.url === 'https://api.echoflowai.cc/desktop/v1/chat/completions')).toBe(true)
    expect(retryWaits).toHaveLength(5)
    expect(retryWaits.every(delay => delay >= 1_800 && delay <= 20_000)).toBe(true)
    expect(response.headers.get('x-should-retry')).toBe('false')
  })

  test.each([
    ['retry-after', '60'],
    ['retry-after-ms', '20001'],
    ['retry-after', new Date(Date.now() + 3_600_000).toUTCString()],
  ])('returns a long %s directive (%s) without replaying the turn', async (name, value) => {
    const id = await configuredProvider()
    scriptUpstream([() => Response.json({ error: { message: 'Current group upstream load is saturated' } }, {
      status: 429,
      headers: { [name]: value, 'x-should-retry': 'true', 'set-cookie': 'relay=private', 'x-relay-id': 'private' },
    })])

    const response = await inferenceRequest(id, 'main-free-model')
    expect(inferenceCalls).toHaveLength(1)
    expect(retryWaits).toEqual([])
    expect(response.status).toBe(429)
    expect(response.headers.get(name)).toBe(value)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(response.headers.has('x-relay-id')).toBe(false)
  })

  test.each([
    ['60', '500', null],
    ['Fri, 01 Jan 2038 00:00:00 GMT', '725', null],
    ['1', '500', 'false'],
  ] as const)('a free 429 respects both wait headers and the upstream retry veto (%s, %s, %s)', async (wait, millis, retry) => {
    const id = await configuredProvider()
    const headers = new Headers({ 'retry-after': wait, 'retry-after-ms': millis })
    if (retry) headers.set('x-should-retry', retry)
    scriptUpstream([() => Response.json({ error: { message: 'busy' } }, { status: 429, headers })])
    const response = await inferenceRequest(id, cliRequest.model)
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe(wait)
    expect(response.headers.get('retry-after-ms')).toBe(millis)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(inferenceCalls).toHaveLength(1)
    expect(retryWaits).toEqual([])
  })

  test('honors short relay waits and keeps only the final error headers', async () => {
    const id = await configuredProvider()
    scriptUpstream([
      () => Response.json({}, { status: 429, headers: { 'retry-after': '20' } }),
      () => Response.json({}, { status: 503, headers: { 'retry-after-ms': '725' } }),
      () => Response.json({ error: { message: 'insufficient_quota' } }, { status: 429 }),
    ])
    const response = await streamingInferenceRequest(id, 'main-free-model')
    expect(retryWaits).toEqual([20_000, 725])
    expect(inferenceCalls).toHaveLength(3)
    expect(response.headers.has('retry-after')).toBe(false)
    expect(response.headers.has('retry-after-ms')).toBe(false)
    expect(response.headers.get('x-should-retry')).toBe('false')
  })

  test('a quota code after a long 429 message stops retries without expanding the public error', async () => {
    const id = await configuredProvider()
    const message = 'request detail '.repeat(50) + 'end-of-detail'
    scriptUpstream([() => Response.json({ error: { message, code: 'insufficient_quota' } }, { status: 429 })])
    const response = await inferenceRequest(id, cliRequest.model)
    expect(response.status).toBe(429)
    expect(inferenceCalls).toHaveLength(1)
    expect(retryWaits).toEqual([])
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(await response.text()).not.toContain('end-of-detail')
  })

  test('recovers on a later attempt after a transient relay failure', async () => {
    const providerId = await configuredProvider()
    scriptUpstream([
      () => Response.json({ error: { message: 'temporarily unavailable' } }, { status: 503 }),
      () => Response.json({
        id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: 'main-free-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    ])

    const response = await inferenceRequest(providerId, 'main-free-model')

    expect(response.status).toBe(200)
    expect(inferenceCalls).toHaveLength(2)
    expect(retryWaits).toHaveLength(1)
  })

  test('does not retry a free quota exhaustion, an invalid credential or a missing model', async () => {
    for (const answer of [
      () => Response.json({ error: { message: 'insufficient_quota' } }, { status: 429 }),
      () => Response.json({ error: { message: 'You have used invalid tokens multiple times, please wait 120 seconds before trying again' } }, { status: 429 }),
      () => Response.json({ error: { message: 'invalid api key' } }, { status: 401 }),
      () => Response.json({ error: { message: 'model_not_found' } }, { status: 404 }),
    ]) {
      const providerId = await configuredProvider()
      inferenceCalls = []
      retryWaits = []
      scriptUpstream([answer])

      const response = await inferenceRequest(providerId, 'main-free-model')

      expect(inferenceCalls).toHaveLength(1)
      expect(retryWaits).toHaveLength(0)
      expect([401, 404, 429]).toContain(response.status)
    }
  })

  test.each(['http', 'stream', 'long wait'])('standalone CLI stops on terminal free errors over %s', async transport => {
    const id = await configuredProvider()
    await new ProviderService().activateProvider(id)
    scriptUpstream([() => {
      if (transport === 'stream') return sseResponse(['data: {"error":{"message":"insufficient_quota"}}\n\n'])
      if (transport === 'long wait') {
        return Response.json({ error: { message: 'upstream load is saturated' } }, {
          status: 429, headers: { 'retry-after': '60' },
        })
      }
      return Response.json({ error: { message: 'insufficient_quota' } }, { status: 429 })
    }])

    await withStandaloneClient(async client => {
      const run = withRetry(
        async () => client,
        async current => current.beta.messages.create({ ...cliRequest, stream: true }),
        { model: cliRequest.model, maxRetries: 1, thinkingConfig: { type: 'disabled' } },
      )
      await expect(run.next()).rejects.toMatchObject({ originalError: { status: transport === 'stream' ? 502 : 429 } })
      expect(inferenceCalls).toHaveLength(1)
      expect(retryWaits).toEqual([])
    })
  })

  test.each(['before the first request', 'during backoff'])('the desktop CLI retires a free source removed by a peer %s', async when => {
    const id = await configuredProvider()
    const { reference, binding } = await openProcess(id)
    const file = path.join(getEchoFlowInternalDir(configDir), 'providers.json')
    const index = await fs.readFile(file)
    try {
      if (when === 'during backoff') {
        scriptUpstream([() => Response.json({}, { status: 429 }), () => Response.json({}, { status: 401 })])
        setEchoFlowMainFreeRetryWaitForTests(async () => {
          await fs.unlink(file)
          return true
        })
      } else {
        await fs.unlink(file)
      }
      expect((await inferenceRequest(reference, cliRequest.model)).status).toBe(410)
      await fs.writeFile(file, index)
      expect((await inferenceRequest(reference, cliRequest.model)).status).toBe(410)
      expect(inferenceCalls).toHaveLength(when === 'during backoff' ? 1 : 0)
    } finally {
      binding.controller.abort()
    }
  })

  test('the desktop CLI rechecks its Key after parsing the body and before the first upstream write', async () => {
    const providers = new ProviderService()
    const paid = await addPaidProvider(providers, 'anthropic')
    const { reference, binding } = await openProcess(paid.id)
    const url = new URL(`http://127.0.0.1/proxy/providers/${reference}/v1/messages`)
    const request = new Request(url, { method: 'POST', body: JSON.stringify(cliRequest) })
    const readBody = request.json.bind(request)
    request.json = async () => {
      const indexPath = path.join(getEchoFlowInternalDir(configDir), 'providers.json')
      const index = JSON.parse(await fs.readFile(indexPath, 'utf8'))
      index.providers[0].apiKey = 'sk-replaced-by-peer'
      await fs.writeFile(indexPath, JSON.stringify(index))
      return readBody()
    }
    const upstream = mock(async () => Response.json({ type: 'message', role: 'assistant' }))
    globalThis.fetch = offlineFetch(upstream)
    try {
      expect((await handleProxyRequest(request, url)).status).toBe(410)
      expect(binding.controller.signal.aborted).toBe(true)
      expect(upstream).not.toHaveBeenCalled()
    } finally {
      binding.controller.abort()
    }
  })

  test.each(['retry-after', 'retry-after-ms'])('the paid CLI stops when its retry loop cannot interpret %s', async name => {
    const providers = new ProviderService()
    const paid = await addPaidProvider(providers)
    await providers.activateProvider(paid.id)
    const value = name === 'retry-after-ms' ? '60500' : 'Fri, 01 Jan 2038 00:00:00 GMT'
    const upstream = mock(async () => Response.json({ error: { message: 'busy' } }, {
      status: 429, headers: { [name]: value },
    }))
    globalThis.fetch = offlineFetch(upstream)
    await withStandaloneClient(async client => {
      const run = withRetry(async () => client, current => sendCli(current), {
        model: cliRequest.model, maxRetries: 1, thinkingConfig: { type: 'disabled' },
      })
      await expect(run.next()).rejects.toMatchObject({ originalError: { status: 429 } })
      expect(upstream).toHaveBeenCalledTimes(1)
    })
  })

  test('the standalone paid CLI pins its original Key before the first turn and expires on reset', async () => {
    const providers = new ProviderService()
    const model = cliRequest.model
    const models = { main: model, haiku: model, sonnet: model, opus: model }
    const paid = await addPaidProvider(providers)
    const other = await providers.addProvider({
      name: 'Ordinary', presetId: 'custom', baseUrl: 'https://ordinary.invalid', apiKey: 'sk-ordinary',
      apiFormat: 'openai_chat', authStrategy: 'auth_token', models,
    })
    const calls: Array<string | null> = []
    globalThis.fetch = offlineFetch(async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname !== '/v1/chat/completions') throw new Error('Unexpected fixture request')
      calls.push(new Headers(init?.headers).get('authorization'))
      return Response.json({
        model, choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      })
    })
    await providers.activateProvider(paid.id)
    await withStandaloneClient(async client => {
      applyConfigEnvironmentVariables()
      expect(process.env.ANTHROPIC_BASE_URL).toBe(client.baseURL)
      await providers.activateProvider(other.id)
      await sendCli(client)
      expect(calls).toEqual(['Bearer sk-paid'])
      await providers.updateEchoFlowAccountTokenKey('main', paidSource.tokenId, paidSource.accountId, 'sk-next')
      await expect(sendCli(client)).rejects.toMatchObject({ status: 410 })
      expect(calls).toHaveLength(1)
    })
    await providers.activateProvider(paid.id)
    await withStandaloneClient(async client => {
      await sendCli(client)
      expect(calls).toEqual(['Bearer sk-paid', 'Bearer sk-next'])
    })
  })

  test.each(['before', 'after'])('standalone CLI keeps free billing when deleted %s its first message', async when => {
    const id = await configuredProvider()
    const providers = new ProviderService()
    const model = cliRequest.model
    const other = await providers.addProvider({
      name: 'Ordinary', presetId: 'custom', baseUrl: 'https://ordinary.invalid', apiKey: 'sk-fixture',
      apiFormat: 'openai_chat', runtimeKind: 'anthropic_compatible', authStrategy: 'auth_token',
      models: { main: model, haiku: model, sonnet: model, opus: model },
    })
    // An explicit agent route may already have started the listener.
    if (when === 'before') ensureStandaloneProviderProxy()
    await providers.activateProvider(id)
    const station = globalThis.fetch
    const ordinary: Headers[] = []
    globalThis.fetch = offlineFetch(async (input, init) => {
      if (new URL(String(input)).hostname !== 'ordinary.invalid') return station(input, init)
      ordinary.push(new Headers(init?.headers))
      return Response.json({ error: { message: 'ordinary fixture' } }, { status: 402 })
    })

    await withStandaloneClient(async client => {
      const unbound = () => oldFetch(new URL('/proxy/v1/messages', client.baseURL), {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'proxy-managed' },
        body: JSON.stringify(cliRequest),
      })
      expect((await unbound()).status).toBe(200)
      const previousId = getSessionId()
      const previousDir = getSessionProjectDir()
      try {
        regenerateSessionId()
        const newer = await openCliClient(new URL(client.baseURL).origin)
        await providers.activateProvider(other.id)
        expect((await sendCli(newer)).role).toBe('assistant')
      } finally {
        switchSession(previousId, previousDir)
      }
      expect((await unbound()).status).toBe(402)
      expect(ordinary).toHaveLength(1)
      expect(ordinary[0]?.get('authorization')).toBe('Bearer sk-fixture')
      expect(ordinary[0]?.has(Object.keys(mainFreeAttestHeaders('probe'))[0]!)).toBe(false)

      // The default changed after CLI startup but before its first message.
      if (when === 'after') expect((await sendCli(client)).role).toBe('assistant')
      await providers.deleteProvider(id)
      await expect(sendCli(client)).rejects.toMatchObject({ status: 410 })
      expect(inferenceCalls).toHaveLength(when === 'before' ? 2 : 3)
      expect(ordinary).toHaveLength(1)
    })
  })

  test('a repeat sign-in retires the standalone free client even for the same local account', async () => {
    const id = await configuredProvider()
    await new ProviderService().activateProvider(id)
    await withStandaloneClient(async client => {
      applySafeConfigEnvironmentVariables()
      expect(process.env.ANTHROPIC_BASE_URL).toBe(client.baseURL)
      expect(await configuredProvider()).toBe(id)
      await expect(sendCli(client)).rejects.toMatchObject({ status: 410 })
      await withStandaloneClient(async next => {
        expect(next.baseURL).not.toBe(client.baseURL)
        expect((await sendCli(next)).role).toBe('assistant')
      })
      expect(inferenceCalls).toHaveLength(1)
    })
  })

  test('two independent free Agents and the CLI keep their own bindings until the main account changes', async () => {
    const id = await configuredProvider()
    await new ProviderService().activateProvider(id)
    const file = path.join(getEchoFlowInternalDir(), 'providers.json')
    const initial = await fs.readFile(file)
    const index = JSON.parse(initial.toString())
    const secondId = crypto.randomUUID()
    index.providers.push({ ...index.providers[0], id: secondId })
    await fs.writeFile(file, JSON.stringify(index))
    await withStandaloneClient(async cli => {
      const origin = new URL(cli.baseURL).origin
      const openAgent = async (providerId: string) => {
        const route = await resolveAgentProviderRoute({ agentType: 'reviewer', providerId })
        return runWithAgentProviderRoute(route, () => openCliClient(origin, route.model))
      }
      const [first, second] = await Promise.all([openAgent(id), openAgent(secondId)])
      expect(new Set([first.baseURL, second.baseURL, cli.baseURL]).size).toBe(3)
      expect((await openAgent(id)).baseURL).toBe(first.baseURL)
      await sendCli(second)
      await fs.writeFile(file, initial)
      await expect(sendCli(second)).rejects.toMatchObject({ status: 410 })
      await sendCli(first)
      await sendCli(cli)
      await signIn()
      await expect(sendCli(first)).rejects.toMatchObject({ status: 410 })
      await expect(sendCli(cli)).rejects.toMatchObject({ status: 410 })
      expect(inferenceCalls.map(call => call.url)).toEqual(Array(3).fill('https://api.echoflowai.cc/desktop/v1/chat/completions'))
      expect(createdTokens).toHaveLength(1)
    })
  })

  test('a signed-out free provider lets the CLI reopen for login without sending the draft', async () => {
    const id = await configuredProvider()
    await new ProviderService().activateProvider(id)
    await echoFlowAccountService.disconnectAccount('main')
    await withStandaloneClient(async client => {
      await expect(sendCli(client)).rejects.toMatchObject({ status: 410 })
      expect(inferenceCalls).toHaveLength(0)
    })
  })

  test('a direct free request stops when the account signs out during backoff', async () => {
    const id = await configuredProvider()
    scriptUpstream([() => Response.json({}, { status: 429 })])
    setEchoFlowMainFreeRetryWaitForTests(async () => {
      await echoFlowAccountService.disconnectAccount('main')
      return true
    })
    const response = await inferenceRequest(id, cliRequest.model)
    expect({ status: response.status, calls: inferenceCalls.length }).toEqual({ status: 410, calls: 1 })
  })

  test('a standalone free request stops when a peer removes its source during backoff', async () => {
    const id = await configuredProvider()
    await new ProviderService().activateProvider(id)
    scriptUpstream([() => Response.json({}, { status: 429 })])
    setEchoFlowMainFreeRetryWaitForTests(async () => {
      await fs.rm(path.join(getEchoFlowInternalDir(), 'providers.json'), { force: true })
      return true
    })
    await withStandaloneClient(async client => {
      await expect(sendCli(client)).rejects.toMatchObject({ status: 410 })
      expect(inferenceCalls).toHaveLength(1)
    })
  })

  test('a damaged free binding allows CLI startup and stays unavailable after a disk repair', async () => {
    const id = await configuredProvider()
    await new ProviderService().activateProvider(id)
    const index = path.join(getEchoFlowInternalDir(), 'providers.json')
    const saved = await fs.readFile(index)
    const damaged = JSON.parse(saved.toString())
    damaged.providers[0].credentialSource.freeModels = []
    await fs.writeFile(index, JSON.stringify(damaged))
    await withStandaloneClient(async client => {
      await expect(sendCli(client)).rejects.toMatchObject({ status: 410 })
      await fs.writeFile(index, saved)
      await expect(sendCli(client)).rejects.toMatchObject({ status: 410 })
      expect(inferenceCalls).toHaveLength(0)
    })
  })

  test('a lost on-disk route retires the standalone free client across a later restore', async () => {
    const id = await configuredProvider()
    await new ProviderService().activateProvider(id)
    await withStandaloneClient(async client => {
      const index = path.join(getEchoFlowInternalDir(), 'providers.json')
      const saved = await fs.readFile(index)
      await fs.unlink(index)
      await expect(sendCli(client)).rejects.toMatchObject({ status: 410 })
      await fs.writeFile(index, saved)
      await expect(sendCli(client)).rejects.toMatchObject({ status: 410 })
      expect(inferenceCalls).toHaveLength(0)
    })
  })

  test('a missing index between CLI settings passes cannot restore the unbound default proxy', async () => {
    const id = await configuredProvider()
    await new ProviderService().activateProvider(id)
    await withStandaloneClient(async client => {
      const index = path.join(getEchoFlowInternalDir(), 'providers.json')
      const saved = await fs.readFile(index)
      await fs.unlink(index)
      applyConfigEnvironmentVariables()
      const applied = new URL(process.env.ANTHROPIC_BASE_URL!)
      expect(applied.pathname).toMatch(/^\/proxy\/providers\/~process-/)
      expect(applied.origin).toBe(new URL(client.baseURL).origin)
      await fs.writeFile(index, saved)
      const newer = await openCliClient(applied.origin)
      await expect(sendCli(newer)).rejects.toMatchObject({ status: 410 })
      await expect(sendCli(client)).rejects.toMatchObject({ status: 410 })
      expect(inferenceCalls).toHaveLength(0)
    })
  })

  test('retries a stream that fails before its first token', async () => {
    const providerId = await configuredProvider()
    scriptUpstream([
      () => sseResponse(['data: {"error":{"message":"temporarily unavailable"}}\n\n']),
      () => sseResponse([
        'data: {"id":"1","model":"main-free-model","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n',
        COMPLETED_CHUNK,
        DONE,
      ]),
    ])

    const response = await streamingInferenceRequest(providerId, 'main-free-model')
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(inferenceCalls).toHaveLength(2)
    expect(text).toContain('"text":"ok"')
  })

  test('never replays a stream that already delivered a token', async () => {
    const providerId = await configuredProvider()
    scriptUpstream([
      () => sseResponse([
        'data: {"id":"1","model":"main-free-model","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n',
        'data: {"error":{"message":"connection lost"}}\n\n',
      ]),
    ])

    const response = await streamingInferenceRequest(providerId, 'main-free-model')
    const text = await response.text()

    expect(inferenceCalls).toHaveLength(1)
    expect(retryWaits).toHaveLength(0)
    expect(text).toContain('partial')
  })

  test('never reaches a paid endpoint while retrying', async () => {
    const providerId = await configuredProvider()
    scriptUpstream([() => Response.json({ error: { message: 'fetch failed' } }, { status: 502 })])

    await inferenceRequest(providerId, 'main-free-model')

    expect(inferenceCalls.length).toBeGreaterThan(0)
    expect(inferenceCalls.every(call => call.url.startsWith('https://api.echoflowai.cc/desktop/v1/'))).toBe(true)
  })

  test('retries a completed response the converter rejected, then serves the next one', async () => {
    const providerId = await configuredProvider()
    scriptUpstream([
      () => Response.json({ id: 'empty', object: 'chat.completion', created: 1, model: 'main-free-model', choices: [] }),
      () => Response.json({
        id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: 'main-free-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    ])

    const response = await inferenceRequest(providerId, 'main-free-model')

    expect(response.status).toBe(200)
    expect(inferenceCalls).toHaveLength(2)
  })

  test('retries a completed response with empty content and keeps the last HTTP failure body on exhaustion', async () => {
    const providerId = await configuredProvider()
    scriptUpstream([
      () => Response.json({
        id: 'empty', object: 'chat.completion', created: 1, model: 'main-free-model',
        choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
      }),
      () => Response.json({
        id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: 'main-free-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'non-empty' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    ])

    const recovered = await inferenceRequest(providerId, 'main-free-model')
    expect(recovered.status).toBe(200)
    expect(await recovered.text()).toContain('non-empty')
    expect(inferenceCalls).toHaveLength(2)

    inferenceCalls = []
    retryWaits = []
    scriptUpstream([() => Response.json({ error: { message: 'Current group upstream load is saturated' } }, { status: 429 })])
    const exhausted = await inferenceRequest(providerId, 'main-free-model')
    expect(exhausted.status).toBe(429)
    expect(JSON.stringify(await exhausted.json())).toContain('Current group upstream load is saturated')
    expect(inferenceCalls).toHaveLength(6)
  })
})
