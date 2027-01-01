import Anthropic from '@anthropic-ai/sdk'
import { runWithAgentProviderRoute, withRequestProviderRoute } from '../../utils/model/providerEnvScope.js'
import { type ApiAttemptBudget, CannotRetryError, withRetry } from '../../services/api/withRetry.js'
import { ensureStandaloneProviderProxy, stopStandaloneProviderProxyForTests } from '../proxy/standaloneProviderProxy.js'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { handleProxyRequest } from '../proxy/handler.js'
import { resetOpenAIChatImageSupportForTests } from '../proxy/openaiChatImageSupport.js'
import { resetOpenAIChatReasoningFieldSupportForTests } from '../proxy/openaiChatReasoningFieldSupport.js'
import { handleEchoFlowApi } from '../api/echoflow.js'
import { echoFlowAccountService } from '../services/echoflowApiService.js'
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
  setEchoFlowMainFreeRetryWaitForTests(compressRetryWaits)
  globalThis.fetch = Object.assign(mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    if (url.endsWith('/api/user/self')) {
      return Response.json({ success: true, data: { id: 851842, username: 'tester', quota: 1000000 } })
    }
    if (url.endsWith('/api/token/') && init?.method === 'POST') {
      return Response.json({ success: true, data: 'sk-main-call' })
    }
    if (url.includes('/api/token/?p=')) {
      return Response.json({ success: true, data: { items: [{ id: 9, name: 'echoflow-code', status: 'enabled' }] } })
    }
    if (url.endsWith('/api/desktop/attest')) {
      const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60 })).toString('base64url')
      return Response.json({ success: true, data: { key: `dsk-${payload}.signature` } })
    }
    if (url.endsWith('/api/desktop-config/model-delivery')) {
      return Response.json({ success: true, data: { free_models: freeModels } })
    }
    if (url.endsWith('/desktop/v1/chat/completions')) {
      inferenceCalls.push({ url, headers, body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return Response.json({
        id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: 'main-free-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    }
    throw new Error(`Unexpected upstream request ${url}`)
  }), { preconnect() {} })
})

afterEach(async () => {
  globalThis.fetch = oldFetch
  setEchoFlowMainFreeRetryWaitForTests(undefined)
  resetOpenAIChatImageSupportForTests()
  resetOpenAIChatReasoningFieldSupportForTests()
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

async function configuredProvider() {
  const signedIn = await accountRoute('/api/echoflow/account/credential', 'POST', {
    endpoint: 'main', kind: 'session', cookie: 'session=live', userId: '851842',
  })
  expect(signedIn.status).toBe(200)
  const created = await accountRoute('/api/echoflow/free-provider', 'POST', {})
  expect(created.status, await created.clone().text()).toBe(201)
  return (await created.json() as { provider: { id: string } }).provider.id
}

async function openProcess(providerId: string) {
  const capture: { binding?: ProviderProcessBinding } = {}
  const { env } = await new ProviderService().resolveProcessProvider(providerId, capture)
  const reference = new URL(env.ANTHROPIC_BASE_URL!).pathname.split('/').pop()!
  return { reference, binding: capture.binding! }
}

function inferenceRequest(providerId: string, model: string, options: Record<string, unknown> = {}) {
  const url = new URL(`http://127.0.0.1/proxy/providers/${providerId}/v1/messages`)
  return handleProxyRequest(new Request(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer proxy-managed', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }], ...options }),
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
      expect(await sync.json()).toMatchObject({ provider: { id: providerId, models: { main: 'replacement' } } })
      expect((await inferenceRequest(reference, 'main-free-model')).status).toBe(410)
      expect(inferenceCalls).toHaveLength(1)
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
  })

  test.each([
    [503, '5', true],
    [429, '60', false],
  ] as const)('standalone passes terminal HTTP %d through the SDK without replay', async (status, delay, stop) => {
    const id = await configuredProvider()
    await new ProviderService().activateProvider(id)
    const headers = new Headers({ 'retry-after': delay, 'set-cookie': 'private' })
    if (stop) headers.set('x-should-retry', 'false')
    scriptUpstream([() => Response.json({ error: { message: 'relay refusal' } }, { status, headers })])
    try {
      const client = new Anthropic({
        baseURL: 'http://127.0.0.1:' + ensureStandaloneProviderProxy() + '/proxy',
        apiKey: 'proxy-managed', fetch: oldFetch, maxRetries: 1,
      })
      const model = 'main-free-model'
      const run = withRetry(async () => client, current => current.beta.messages.create({
        model, max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }],
      }), { model, querySource: 'sdk', thinkingConfig: { type: 'disabled' } })
      const result = await run.next().catch((error: unknown) => error)
      expect(inferenceCalls).toHaveLength(1)
      expect(retryWaits).toEqual([])
      if (!(result instanceof CannotRetryError)) throw new Error('Expected a terminal SDK error')
      const failure = result.originalError
      if (!(failure instanceof Anthropic.APIError)) throw failure
      expect(failure.status).toBe(status)
      expect(failure.message).toContain('relay refusal')
      expect(failure.headers?.get('x-should-retry')).toBe('false')
      expect(failure.headers?.get('retry-after')).toBe(delay)
      expect(failure.headers?.has('set-cookie')).toBe(false)
    } finally {
      stopStandaloneProviderProxyForTests()
    }
  })

  test.each(['image', 'reasoning'])('a free %s fallback and relay retries share the six-send limit', async field => {
    const id = await configuredProvider()
    const image = field === 'image'
    const error = image ? { message: 'model does not support images' } : { param: 'reasoning_effort' }
    scriptUpstream([
      () => Response.json({ error }, { status: 400 }),
      () => Response.json({ error: { message: 'busy' } }, { status: 503 }),
    ])
    const content = [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } },
      { type: 'text', text: 'fixture' },
    ]
    const response = await inferenceRequest(id, 'main-free-model', image
      ? { messages: [{ role: 'user', content }] }
      : { max_tokens: 2048, thinking: { type: 'enabled', budget_tokens: 1024 } })
    expect(response.status).toBe(503)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(inferenceCalls).toHaveLength(6)
    expect(retryWaits).toHaveLength(4)
    if (image) {
      expect(JSON.stringify(inferenceCalls[0]!.body.messages)).toContain('image_url')
      expect(JSON.stringify(inferenceCalls[1]!.body.messages)).not.toContain('image_url')
    } else {
      expect(inferenceCalls[0]!.body.reasoning_effort).toBe('low')
      expect(inferenceCalls[1]!.body).not.toHaveProperty('reasoning_effort')
    }
  })

  test.each(['last attempt', 'long wait', 'redacted long wait', 'immediate'])('a free field rejection respects the remaining attempts and delay (%s)', async kind => {
    const id = await configuredProvider()
    const busy = () => Response.json({ error: { message: 'busy' } }, { status: 503 })
    const wait = kind.endsWith('long wait')
    const redacted = kind === 'redacted long wait'
    if (redacted) {
      await fs.writeFile(path.join(configDir, 'settings.json'), JSON.stringify({
        localRedaction: { enabled: true, customWords: ['fixture-secret'] },
      }))
    }
    const final = kind === 'last attempt'
    scriptUpstream([
      ...(final ? Array(5).fill(busy) : []),
      () => Response.json({ error: { param: 'reasoning_effort' } }, {
        status: redacted ? 400 : 422, headers: wait ? { 'retry-after': '60' } : {},
      }),
      () => Response.json({ id: 'ok', choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }] }),
    ])
    const response = await inferenceRequest(id, 'main-free-model', {
      max_tokens: 2048, thinking: { type: 'enabled', budget_tokens: 1024 },
      messages: [{ role: 'user', content: 'fixture-secret' }],
    })
    expect(inferenceCalls[0]!.body.reasoning_effort).toBe('low')
    if (redacted) {
      expect(JSON.stringify(inferenceCalls[0]!.body)).toContain('{{TERM_')
      expect(JSON.stringify(inferenceCalls.map(call => call.body))).not.toContain('fixture-secret')
    }
    expect(inferenceCalls).toHaveLength(final ? 6 : wait ? 1 : 2)
    expect(retryWaits).toHaveLength(final ? 5 : 0)
    if (kind === 'immediate') {
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('recovered')
      expect(inferenceCalls[1]!.body).not.toHaveProperty('reasoning_effort')
    } else {
      expect(response.status).toBe(redacted ? 400 : 422)
      expect(response.headers.get('x-should-retry')).toBe('false')
      if (wait) expect(response.headers.get('retry-after')).toBe('60')
    }
  })

  test('the free relay reads quota before truncating a long 429 error', async () => {
    const id = await configuredProvider()
    const message = 'Denied ' + 'x'.repeat(512)
    scriptUpstream([() => Response.json({ error: { message, code: 'insufficient_quota' } }, {
      status: 429, headers: { 'retry-after-ms': '75' },
    })])
    const response = await inferenceRequest(id, 'main-free-model')
    expect(inferenceCalls).toHaveLength(1)
    expect(retryWaits).toEqual([])
    expect(response.status).toBe(429)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(response.headers.get('retry-after-ms')).toBe('75')
    const text = await response.text()
    expect(text).toContain('Denied')
    expect(text).not.toContain('insufficient_quota')
  })

  test.each(['SSE', 'JSON'])('a terminal quota code overrides transient wording in HTTP 200 %s', async format => {
    const id = await configuredProvider()
    const body = { error: { code: 'insufficient_quota', message: 'temporarily unavailable' } }
    scriptUpstream([() => format === 'SSE' ? sseResponse(['data: ' + JSON.stringify(body) + '\n\n']) : Response.json(body)])
    const send = format === 'SSE' ? streamingInferenceRequest : inferenceRequest
    const response = await send(id, 'main-free-model')
    expect(inferenceCalls).toHaveLength(1)
    expect(retryWaits).toEqual([])
    expect(response.status).toBe(502)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(await response.text()).toContain('temporarily unavailable')
  })

  test('a relay retry refusal also covers a first-frame SSE error', async () => {
    const id = await configuredProvider()
    scriptUpstream([() => {
      const stream = sseResponse(['data: {"error":{"message":"temporarily unavailable"}}\n\n'])
      stream.headers.set('x-should-retry', 'false')
      stream.headers.set('retry-after-ms', '350')
      return stream
    }])
    const response = await streamingInferenceRequest(id, 'main-free-model')
    expect(inferenceCalls).toHaveLength(1)
    expect(retryWaits).toEqual([])
    expect(response.status).toBe(502)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(response.headers.get('retry-after-ms')).toBe('350')
  })

  test('passes a relay retry refusal through after the first token', async () => {
    const id = await configuredProvider()
    scriptUpstream([() => {
      const stream = sseResponse([COMPLETED_CHUNK, DONE])
      stream.headers.set('x-should-retry', 'false')
      return stream
    }])
    const response = await streamingInferenceRequest(id, 'main-free-model')
    expect(await response.text()).toContain('"text":"ok"')
    expect(response.headers.get('x-should-retry')).toBe('false')
  })

  test('honors short relay waits until a later response explicitly stops retries', async () => {
    const { reference, binding } = await openProcess(await configuredProvider())
    const busy = (headers: Record<string, string>) => () =>
      Response.json({ error: { message: 'busy' } }, { status: 503, headers })
    scriptUpstream([
      busy({ 'retry-after': '5' }),
      busy({ 'retry-after-ms': '725' }),
      busy({ 'x-should-retry': 'false', 'retry-after': '2' }),
    ])
    try {
      const response = await streamingInferenceRequest(reference, 'main-free-model')
      expect(inferenceCalls).toHaveLength(3)
      expect(retryWaits).toEqual([5000, 725])
      expect(response.status).toBe(503)
      expect(response.headers.get('x-should-retry')).toBe('false')
      expect(response.headers.get('retry-after')).toBe('2')
      expect(response.headers.has('retry-after-ms')).toBe(false)
    } finally {
      binding.controller.abort()
    }
  })

  test.each([
    ['http', 503, 'busy', 6],
    ['http', 429, 'insufficient_quota', 1],
    ['http', 429, 'You have used invalid tokens multiple times', 1],
    ['http', 401, 'invalid api key', 1],
    ['http', 404, 'model_not_found', 1],
    ['stream', 502, 'temporarily unavailable', 6],
    ['stream', 502, 'insufficient_quota', 1],
    ['stream', 502, 'Denied', 1],
  ] as const)('free %s HTTP %d (%s) ends at the relay through the SDK', async (mode, status, message, sends) => {
    const { reference, binding } = await openProcess(await configuredProvider())
    scriptUpstream([() => {
      if (mode === 'stream') return sseResponse(['data: ' + JSON.stringify({ error: { message } }) + '\n\n'])
      return Response.json({ error: { message } }, {
        status, headers: { 'retry-after': '2', 'set-cookie': 'private', 'x-private': 'private' },
      })
    }])
    try {
      const client = new Anthropic({
        baseURL: 'http://127.0.0.1:' + ensureStandaloneProviderProxy() + '/proxy/providers/' + reference,
        apiKey: 'proxy-managed', fetch: oldFetch, maxRetries: 0,
      })
      const model = 'main-free-model'
      const run = withRetry(async () => client, current => current.beta.messages.create({
        model, max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }],
      }), { model, querySource: 'sdk', thinkingConfig: { type: 'disabled' } })
      const result = await run.next().catch((error: unknown) => error)
      expect(inferenceCalls).toHaveLength(sends)
      expect(retryWaits).toHaveLength(sends - 1)
      if (!(result instanceof CannotRetryError)) throw new Error('Outer retry scheduled after relay failure')
      const failure = result.originalError
      if (!(failure instanceof Anthropic.APIError)) throw failure
      expect(failure.status).toBe(status)
      expect(failure.message).toContain(message)
      expect(failure.headers?.get('x-should-retry')).toBe('false')
      expect(failure.headers?.get('retry-after')).toBe(mode === 'http' ? '2' : null)
      expect(failure.headers?.has('set-cookie')).toBe(false)
      expect(failure.headers?.has('x-private')).toBe(false)
    } finally {
      binding.controller.abort()
      stopStandaloneProviderProxyForTests()
    }
  })

  test.each([0, 1, 2])('a shared budget of %d counts actual free sends, including SDK retries', async remaining => {
    const { reference, binding } = await openProcess(await configuredProvider())
    const budget = { remaining }
    scriptUpstream([() => Response.json({ error: { message: 'busy' } }, {
      status: 503, headers: { 'retry-after-ms': '75' },
    })])
    try {
      const client = new Anthropic({
        baseURL: 'http://127.0.0.1:' + ensureStandaloneProviderProxy() + '/proxy/providers/' + reference,
        apiKey: 'proxy-managed', fetch: oldFetch, maxRetries: 1,
      })
      const model = 'main-free-model'
      const run = withRetry(async () => client, current => current.beta.messages.create({
        model, max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }],
      }, remaining === 1 ? { maxRetries: 1 } : {}), {
        model, thinkingConfig: { type: 'disabled' }, apiAttemptBudget: budget,
      })
      if (remaining === 2) {
        expect(await run.next()).toMatchObject({ done: false, value: { retryInMs: 75 } })
        expect(inferenceCalls).toHaveLength(1)
      }
      const error = await run.next().catch((failure: unknown) => failure)
      expect(inferenceCalls).toHaveLength(remaining)
      expect(retryWaits).toEqual([])
      expect(budget.remaining).toBe(0)
      expect(error).toBeInstanceOf(CannotRetryError)
      if (remaining) expect(error).toMatchObject({ originalError: { status: 503 } })
      expect(client.maxRetries).toBe(1)
    } finally {
      binding.controller.abort()
      stopStandaloneProviderProxyForTests()
    }
  })

  test.each([
    ['image', 400, () => Response.json({ error: { message: 'model does not support images' } }, { status: 400 })],
    ['reasoning', 400, () => Response.json({ error: { param: 'reasoning_effort' } }, { status: 400 })],
    ['transport', 502, () => { throw new Error('socket hang up') }],
    ['empty stream', 502, () => new Response(null)],
    ['quota', 429, () => Response.json({ error: { message: 'insufficient_quota' } }, { status: 429 })],
    ['late quota code', 429, () => Response.json({ error: { message: 'x'.repeat(512), code: 'insufficient_quota' } }, { status: 429 })],
    ['credential lockout', 429, () => Response.json({ error: { message: 'You have used invalid tokens multiple times' } }, { status: 429 })],
    ['long wait', 429, () => Response.json({}, { status: 429, headers: { 'retry-after': '60' } })],
    ['veto', 503, () => Response.json({}, { status: 503, headers: { 'x-should-retry': 'false' } })],
  ] as const)('a shared budget prevents hidden free replays on %s', async (failure, status, respond) => {
    const id = await configuredProvider()
    await new ProviderService().activateProvider(id)
    const budget = { remaining: 2 }
    scriptUpstream([respond])
    try {
      const client = new Anthropic({
        baseURL: 'http://127.0.0.1:' + ensureStandaloneProviderProxy() + '/proxy',
        apiKey: 'proxy-managed', fetch: oldFetch, maxRetries: 0,
      })
      const model = 'main-free-model'
      const run = withRetry(async () => client, current => current.beta.messages.create({
        model, max_tokens: 2048, stream: failure === 'empty stream',
        thinking: { type: 'enabled', budget_tokens: 1024 },
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } },
          { type: 'text', text: 'hi' },
        ] }],
      }), { model, thinkingConfig: { type: 'disabled' }, apiAttemptBudget: budget })
      const error = await run.next().catch((failure: unknown) => failure)
      expect(inferenceCalls).toHaveLength(1)
      expect(budget.remaining).toBe(1)
      expect(retryWaits).toEqual([])
      expect(error).toMatchObject({ originalError: { status } })
      const sent = inferenceCalls[0]!
      expect(sent.url).toBe('https://api.echoflowai.cc/desktop/v1/chat/completions')
      if (failure === 'reasoning') expect(sent.body.reasoning_effort).toBe('low')
      if (failure === 'image') expect(JSON.stringify(sent.body)).toContain('image_url')
    } finally {
      stopStandaloneProviderProxyForTests()
    }
  })

  test.each(['limited', 'ordinary'])('standalone Chat keeps the %s budget on a shape rejection', async mode => {
    const limited = mode === 'limited'
    const service = new ProviderService()
    const model = 'fixture-chat'
    const provider = await service.addProvider({
      presetId: 'custom', name: 'Chat', apiKey: 'fixture-only',
      baseUrl: 'https://chat.fixture.invalid/v1', apiFormat: 'openai_chat',
      models: { main: model, haiku: model, sonnet: model, opus: model },
    })
    const efforts: unknown[] = []
    globalThis.fetch = Object.assign(mock(async (_input: string | URL | Request, init?: RequestInit) => {
      efforts.push(JSON.parse(String(init?.body)).reasoning_effort)
      return Response.json({ error: { param: 'reasoning_effort' } }, { status: 422 })
    }), { preconnect() {} })
    try {
      const client = new Anthropic({
        baseURL: 'http://127.0.0.1:' + ensureStandaloneProviderProxy() + '/proxy/providers/' + provider.id,
        apiKey: 'proxy-managed', fetch: oldFetch, maxRetries: 0,
      })
      const run = withRetry(async () => client, current => current.beta.messages.create({
        model, max_tokens: 2048, thinking: { type: 'enabled', budget_tokens: 1024 },
        messages: [{ role: 'user', content: 'hi' }],
      }), { model, thinkingConfig: { type: 'disabled' }, apiAttemptBudget: limited ? { remaining: 1 } : undefined })
      await expect(run.next()).rejects.toMatchObject({ originalError: { status: 422 } })
      expect(efforts).toHaveLength(limited ? 1 : 2)
      expect(efforts).toEqual(limited ? ['low'] : ['low', undefined])
    } finally {
      stopStandaloneProviderProxyForTests()
    }
  })

  test('a standalone budget cannot resend to a different active provider', async () => {
    const service = new ProviderService()
    const model = 'main-free-model'
    const id = await configuredProvider()
    const other = await service.addProvider({
      presetId: 'custom', name: 'Other', apiKey: 'fixture-only',
      baseUrl: 'https://other.fixture.invalid/v1', apiFormat: 'openai_chat',
      models: { main: model, haiku: model, sonnet: model, opus: model },
    })
    await service.activateProvider(id)
    scriptUpstream([() => Response.json({}, { status: 503, headers: { 'retry-after-ms': '10' } })])
    const upstream = globalThis.fetch
    let otherCalls = 0
    globalThis.fetch = Object.assign(mock(async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).startsWith(other.baseUrl)) return upstream(input, init)
      otherCalls++
      return Response.json({}, { status: 402 })
    }), { preconnect() {} })
    try {
      const client = new Anthropic({
        baseURL: 'http://127.0.0.1:' + ensureStandaloneProviderProxy() + '/proxy',
        apiKey: 'proxy-managed', fetch: oldFetch, maxRetries: 0,
      })
      const send = () => withRetry(async () => client, current => current.beta.messages.create({
        model, max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }],
      }), { model, thinkingConfig: { type: 'disabled' }, apiAttemptBudget: { remaining: 2 } })
      const run = send()
      expect(await run.next()).toMatchObject({ done: false, value: { retryInMs: 10 } })
      await service.activateProvider(other.id)
      await expect(run.next()).rejects.toMatchObject({ originalError: { status: 410 } })
      expect(inferenceCalls).toHaveLength(1)
      expect(otherCalls).toBe(0)
      await expect(send().next()).rejects.toMatchObject({ originalError: { status: 402 } })
      expect(otherCalls).toBe(1)
    } finally {
      stopStandaloneProviderProxyForTests()
    }
  })

  test.each(['session', 'agent'])('only the bound desktop free proxy receives the %s budget marker', async owner => {
    const providerId = await configuredProvider()
    const { reference, binding } = await openProcess(providerId)
    const origin = 'http://127.0.0.1:' + ProviderService.getServerPort()
    const bound = origin + '/proxy/providers/' + reference
    const old = origin + '/proxy/providers/~process-' + crypto.randomUUID()
    const previous = {
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST,
      ECHOFLOW_DESKTOP_SERVER_URL: process.env.ECHOFLOW_DESKTOP_SERVER_URL,
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    }
    const markers: boolean[] = []
    scriptUpstream([() => Response.json({ error: { message: 'busy' } }, { status: 503 })])
    try {
      process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
      process.env.ECHOFLOW_DESKTOP_SERVER_URL = origin
      for (const baseURL of [origin, old, bound]) {
        process.env.ANTHROPIC_BASE_URL = owner === 'session' ? baseURL : old
        const client = new Anthropic({
          baseURL, apiKey: 'proxy-managed', maxRetries: 0,
          fetch: async (input, init) => {
            const url = new URL(String(input))
            markers.push(url.searchParams.has('_am_once'))
            if (baseURL !== bound) return Response.json({}, { status: 400 })
            return handleProxyRequest(new Request(url, init), url)
          },
        })
        const model = 'main-free-model'
        const run = withRetry(async () => client, current => current.beta.messages.create({
          model, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }],
        }), { model, thinkingConfig: { type: 'disabled' }, apiAttemptBudget: { remaining: 1 } })
        const route = owner === 'agent'
          ? { providerId, providerName: 'Free', model, env: { ANTHROPIC_BASE_URL: baseURL } }
          : undefined
        const request = runWithAgentProviderRoute(route, () => withRequestProviderRoute(model, run))
        await expect(request.next()).rejects.toBeInstanceOf(CannotRetryError)
      }
      expect(markers).toEqual([false, false, true])
      expect(inferenceCalls).toHaveLength(1)
      const { url, headers, body } = inferenceCalls[0]!
      expect(JSON.stringify([url, Object.fromEntries(headers), body])).not.toContain('_am_once')
    } finally {
      binding.controller.abort()
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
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

test('an ordinary Chat field refusal with a 60s wait cannot trigger an immediate resend', async () => {
  const model = 'ordinary'
  const provider = await new ProviderService().addProvider({
    presetId: 'custom', name: 'Ordinary', apiKey: 'fixture-only', apiFormat: 'openai_chat',
    baseUrl: 'https://fixture.invalid', models: { main: model, haiku: model, sonnet: model, opus: model },
  })
  let calls = 0
  globalThis.fetch = Object.assign(mock(async () => {
    calls++
    return Response.json({ error: { param: 'reasoning_effort' } }, { status: 422, headers: { 'retry-after': '60' } })
  }), { preconnect() {} })
  const url = new URL('http://localhost/proxy/providers/' + provider.id + '/v1/messages')
  const response = await handleProxyRequest(new Request(url, {
    method: 'POST', body: JSON.stringify({
      model, max_tokens: 2048, thinking: { type: 'enabled', budget_tokens: 1024 },
      messages: [{ role: 'user', content: 'fixture' }],
    }),
  }), url)
  expect(calls).toBe(1)
  expect(response.status).toBe(422)
  expect(response.headers.get('retry-after')).toBe('60')
  expect(response.headers.get('x-should-retry')).toBe('false')
})

describe('standalone proxy send budget', () => {
  const model = 'deepseek-flash'

  afterEach(stopStandaloneProviderProxyForTests)

  async function clientFor(apiFormat: 'anthropic' | 'openai_responses' | 'openai_chat', baseUrl: string) {
    await fs.writeFile(path.join(configDir, 'settings.json'), JSON.stringify({
      localRedaction: { enabled: true, customWords: ['fixture-private'] },
    }))
    const provider = await new ProviderService().addProvider({
      presetId: 'custom', name: 'Fixture', apiFormat, baseUrl,
      // Each case starts with a cold credential-scoped media cache.
      apiKey: 'fixture-' + crypto.randomUUID(), supportsNestedToolResultMedia: true,
      models: { main: model, haiku: model, sonnet: model, opus: model },
    })
    return new Anthropic({
      baseURL: 'http://127.0.0.1:' + ensureStandaloneProviderProxy() + '/proxy/providers/' + provider.id,
      apiKey: 'proxy-managed', fetch: oldFetch, maxRetries: 0,
    })
  }

  function sendImage(client: Anthropic, budget?: ApiAttemptBudget) {
    return withRetry(async () => client, current => current.beta.messages.create({
      model, max_tokens: 32, messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } },
        { type: 'text', text: 'fixture-private' },
      ] }],
    }), { model, thinkingConfig: { type: 'disabled' }, apiAttemptBudget: budget })
  }

  test.each([
    ['openai_chat', '/v1/chat/completions', 1],
    ['anthropic', '/v1/messages', 1],
    ['openai_responses', '/v1/responses', 1],
    ['anthropic', '/v1/messages', 2],
    ['openai_responses', '/v1/responses', 2],
  ] as const)('%s at %s stops on a 307 with budget %d', async (format, endpoint, limit) => {
    const paths: string[] = []
    const bodies: string[] = []
    const upstream = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        const route = new URL(request.url).pathname
        paths.push(route)
        bodies.push(await request.text())
        if (route === '/second') return Response.json({}, { status: 503, headers: { 'retry-after-ms': '1' } })
        const headers = new Headers({ location: '/second' })
        if (limit === 2) headers.set('x-should-retry', 'false')
        return new Response(null, { status: 307, headers })
      },
    })
    try {
      globalThis.fetch = oldFetch
      const client = await clientFor(format, upstream.url.origin)
      const budget: ApiAttemptBudget = { remaining: limit }
      await expect(Array.fromAsync(sendImage(client, budget))).rejects.toBeInstanceOf(CannotRetryError)
      expect(paths).toEqual([endpoint])
      expect(bodies[0]).toContain('{{TERM_')
      expect(bodies.join('')).not.toContain('fixture-private')
      expect(budget.remaining).toBe(limit - 1)
    } finally {
      await upstream.stop(true)
    }
  })

  test.each([
    ['last send', 1, {}],
    ['busy after recovery', 2, {}],
    ['veto', 2, { 'x-should-retry': 'false' }],
    ['long wait', 2, { 'retry-after': '60' }],
    ['unbudgeted wait', undefined, { 'retry-after-ms': '60000' }],
    ['legacy recovery', undefined, {}],
  ] as const)('media 413 respects %s', async (kind, limit, headers) => {
    const client = await clientFor('anthropic', 'https://api.deepseek.com/anthropic')
    const budget: ApiAttemptBudget | undefined = limit === undefined ? undefined : { remaining: limit }
    const bodies: string[] = []
    let uploads = 0
    globalThis.fetch = Object.assign(mock(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/files')) {
        uploads++
        return Response.json({ id: 'file-fixture' })
      }
      bodies.push(String(init?.body))
      if (kind === 'busy after recovery' && bodies.length === 2) {
        return Response.json({}, { status: 503, headers: { 'retry-after-ms': '1' } })
      }
      return Response.json({ error: { message: 'too large' } }, { status: 413, headers })
    }), { preconnect() {} })
    const error = await Array.fromAsync(sendImage(client, budget)).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(CannotRetryError)
    expect(bodies[0]).toContain('{{TERM_')
    expect(bodies.join('')).not.toContain('fixture-private')
    if (limit !== undefined) {
      expect(bodies.length).toBeLessThanOrEqual(limit)
      expect(budget?.remaining).toBe(limit - bodies.length)
    }
    if (kind === 'busy after recovery') {
      expect(bodies).toHaveLength(2)
      expect(error).toMatchObject({ originalError: { status: 503 } })
    } else {
      expect(error).toMatchObject({ originalError: { status: 413 } })
      expect(bodies).toHaveLength(kind === 'legacy recovery' ? 2 : 1)
    }
    expect(uploads).toBe(bodies.length - 1)
    if (uploads) expect(bodies[1]).toContain('file-fixture')
  })

  test.each([404, 307])('an HTTP %i on a cached file cannot spend an extra send', async status => {
    const client = await clientFor('anthropic', 'https://api.deepseek.com/anthropic')
    const sent: string[] = []
    globalThis.fetch = Object.assign(mock(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/files')) {
        sent.push('upload')
        return Response.json({ id: sent.length === 2 ? 'file-old' : 'file-new' })
      }
      const { source } = JSON.parse(String(init?.body)).messages[0].content[0]
      sent.push(source.file_id ?? source.type)
      if (sent.length === 1) return new Response('too large', { status: 413 })
      if (sent.length === 4 && source.file_id === 'file-old') {
        if (status === 404) return new Response('file-old not found', { status })
        expect(init?.redirect).toBe('manual')
        return new Response(null, { status, headers: { location: '/another', 'x-should-retry': 'false' } })
      }
      return Response.json({ type: 'message', content: [{ type: 'text', text: 'ok' }] })
    }), { preconnect() {} })
    expect((await sendImage(client).next()).done).toBe(true)
    expect(sent).toEqual(['base64', 'upload', 'file-old'])
    const budget = { remaining: status === 404 ? 1 : 2 }
    const result = await Array.fromAsync(sendImage(client, budget)).catch((error: unknown) => error)
    expect(sent.slice(3)).toEqual(['file-old'])
    if (status === 307) {
      expect(result).toMatchObject({ originalError: { status: 502 } })
      expect(budget.remaining).toBe(1)
      return
    }
    expect(result).toMatchObject({ originalError: { status: 404 } })
    expect(budget.remaining).toBe(0)
    expect((await sendImage(client).next()).done).toBe(true)
    expect(sent.slice(4)).toEqual(['base64'])
  })

  test.each(['anthropic', 'openai_responses'] as const)('%s delivers a retry veto after an SSE delta', async format => {
    const client = await clientFor(format, 'https://fixture.invalid')
    const events = format === 'anthropic' ? [
      { type: 'message_start', message: { id: 'msg_fixture', model, role: 'assistant', content: [] } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
      { type: 'error', error: { type: 'api_error', message: 'busy' } },
    ] : [
      { type: 'response.created', response: { id: 'resp_fixture', model } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'partial' },
      { type: 'response.failed', response: { status: 'failed', error: { message: 'busy' } } },
    ]
    globalThis.fetch = Object.assign(mock(async () => {
      const stream = sseResponse(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n'))
      stream.headers.set('x-should-retry', 'false')
      return stream
    }), { preconnect() {} })
    const budget = { remaining: 2 }
    const run = withRetry(async () => client, current => current.beta.messages.create({
      model, stream: true, max_tokens: 32, messages: [{ role: 'user', content: 'fixture-private' }],
    }).withResponse(), { model, thinkingConfig: { type: 'disabled' }, apiAttemptBudget: budget })
    const result = await run.next()
    if (!result.done) throw new Error('Unexpected retry')
    const { data, response } = result.value
    const deltas: string[] = []
    await expect(Array.fromAsync(data, event => {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') deltas.push(event.delta.text)
    })).rejects.toBeInstanceOf(Anthropic.APIError)
    expect(deltas).toEqual(['partial'])
    expect(budget.remaining).toBe(1)
    expect(response.headers.get('x-should-retry')).toBe('false')
  })
})
