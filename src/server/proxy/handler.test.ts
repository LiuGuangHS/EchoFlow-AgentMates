import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import { EchoFlowSiHubError, echoFlowSiHubOAuthService } from '../services/echoFlowSiHubOAuthService.js'
import { getEchoFlowInternalDir } from '../services/echoFlowConfigRoot.js'
import { ProviderService, type ProviderProcessBinding } from '../services/providerService.js'
import { traceCaptureService } from '../services/traceCaptureService.js'
import { handleProxyRequest } from './handler.js'

const currencyHeader = 'x-agentmates-usage-cost-currency'
const model = 'vendor/fixture'
const channelKey = 'sk-app.sihub-fixture-1234'

async function withSiHub(
  format: 'anthropic' | 'openai_responses',
  check: (send: (stream: boolean, trace?: string) => Promise<Response>) => Promise<void>,
) {
  const service = new ProviderService()
  const signal = new AbortController().signal
  await service.configureEchoFlowSiHub({
    kind: 'echoflowsihub-app-oauth', subject: 'fixture', bindingId: 'fixture',
    models: [{ id: model, protocol: format === 'anthropic' ? 'anthropic_messages' : 'openai_responses' }],
  }, model, signal)
  const [provider] = (await service.listProviders()).providers
  const url = new URL(`http://localhost/proxy/providers/${provider!.id}/v1/messages`)
  const route = spyOn(echoFlowSiHubOAuthService, 'resolveInference').mockResolvedValue({ token: channelKey, format, signal })
  try {
    await check((stream, trace) => handleProxyRequest(new Request(url, {
      method: 'POST',
      body: JSON.stringify({ model, stream, max_tokens: 64, messages: [{ role: 'user', content: 'fixture' }] }),
    }), url, trace))
  } finally {
    route.mockRestore()
  }
}

async function savedProvider(apiFormat: 'openai_chat' | 'openai_responses' | 'anthropic', baseUrl: string) {
  const provider = await new ProviderService().addProvider({
    presetId: 'custom', name: 'OpenRouter', baseUrl, apiKey: 'fake-key', apiFormat,
    supportsNestedToolResultMedia: false,
    models: { main: model, haiku: model, sonnet: model, opus: model },
    requestCompatibility: { omitClientIdentity: true, serviceTier: 'flex' },
  })
  return (stream: boolean) => {
    const req = new Request(`http://localhost/proxy/providers/${provider.id}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [currencyHeader]: 'USD' },
      body: JSON.stringify({ model, stream, max_tokens: 64, messages: [{ role: 'user', content: 'fixture' }] }),
    })
    return handleProxyRequest(req, new URL(req.url))
  }
}

async function usageReports(response: Response, stream: boolean) {
  expect(response.status).toBe(200)
  const text = await response.text()
  if (!stream) return [JSON.parse(text).usage]
  return text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
    .filter(event => event.type === 'message_delta').map(event => event.usage)
}

describe('proxy usage receipts', () => {
  let fixture: string
  let previous: string | undefined
  let originalFetch: typeof fetch

  beforeEach(async () => {
    originalFetch = globalThis.fetch
    fixture = await mkdtemp(join(tmpdir(), 'handler-usage-'))
    previous = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = fixture
    resetSettingsCache()
  })

  afterEach(async () => {
    globalThis.fetch = originalFetch
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    resetSettingsCache()
    await rm(fixture, { recursive: true, force: true })
  })

  test('Chat cache reads and explicit receipts survive duplicate tails through a saved relay', async () => {
    const request = await savedProvider('openai_chat', 'https://fixture.invalid/v1')
    const prompt = { prompt_tokens: 800, prompt_cache_hit_tokens: 640 }
    const choice = { message: { content: 'ok' }, delta: { content: 'ok' }, finish_reason: 'stop' }
    for (const [receipt, cost] of [
      [{ cost: 0.15, currency: 'CNY' }, { amount: 0.15, currency: 'CNY' }],
      [{ cost_usd: 0 }, { amount: 0, currency: 'USD' }],
    ] as const) {
      const tail = { prompt_cache_miss_tokens: 160, completion_tokens: 20, ...receipt }
      for (const stream of [false, true]) {
        globalThis.fetch = offlineFetch(async () => {
          const reply = { id: 'reply', model, choices: [choice] }
          if (!stream) return Response.json({ ...reply, usage: { ...prompt, ...tail } })
          const frames = [
            { ...reply, usage: prompt },
            { choices: [], usage: tail }, { choices: [], usage: tail },
            { choices: [], usage: { prompt_cache_hit_tokens: -1, prompt_cache_miss_tokens: 'wrong' } },
          ]
          const data = frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')
          return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
        })
        expect(await usageReports(await request(stream), stream)).toEqual([{
          input_tokens: 160, output_tokens: 20, cache_read_input_tokens: 640, cost,
        }])
      }
    }
  })

  test('Anthropic passthrough derives the local unit from the final upstream and preserves entity bytes', async () => {
    for (const [baseUrl, finalUrl, unit] of [
      ['https://openrouter.ai/api', '', 'USD'],
      ['https://fixture.invalid', '', null],
      ['https://openrouter.ai/api/v1', 'https://relay.invalid/v1/messages', null],
    ] as const) {
      const request = await savedProvider('anthropic', baseUrl)
      for (const stream of [false, true]) {
        const body = stream
          ? 'event: message_delta\ndata: { "type": "message_delta", "usage": {"cost": 0} }\n\n'
          : '{ "usage": {"cost": 0.03125}, "content": [] }'
        let sentHeaders: Headers | undefined
        globalThis.fetch = offlineFetch(async (_input, init) => {
          sentHeaders = new Headers(init?.headers)
          const response = new Response(body, { headers: { [currencyHeader]: 'CAD', 'request-id': 'fixture' } })
          if (finalUrl) Object.defineProperty(response, 'url', { value: finalUrl })
          return response
        })
        const response = await request(stream)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(body)
        expect(response.headers.get('request-id')).toBe('fixture')
        expect(response.headers.get(currencyHeader)).toBe(unit)
        expect(sentHeaders?.has(currencyHeader)).toBe(false)
      }
    }
  })

  test.each([
    ['12', null, null],
    ['Fri, 01 Jan 2038 00:00:00 GMT', null, 'false'],
    [null, '60500', 'false'],
  ] as const)('an upstream failure cannot set the local unit or lose its retry metadata (%s, %s)', async (wait, millis, retry) => {
    const request = await savedProvider('anthropic', 'https://openrouter.ai/api')
    const body = '{"error":{"message":"busy"}}'
    const headers = new Headers({ [currencyHeader]: 'USD' })
    if (wait) headers.set('retry-after', wait)
    if (millis) headers.set('retry-after-ms', millis)
    globalThis.fetch = offlineFetch(async () => new Response(body, { status: 429, headers }))
    const response = await request(true)
    expect(response.status).toBe(429)
    expect(await response.text()).toBe(body)
    expect(response.headers.get('retry-after')).toBe(wait)
    expect(response.headers.get('retry-after-ms')).toBe(millis)
    expect(response.headers.get('x-should-retry')).toBe(retry)
    expect(response.headers.has(currencyHeader)).toBe(false)
  })

  test('a desktop process cannot use a SiHub source a peer removed during authorization', async () => {
    const service = new ProviderService()
    const signal = new AbortController().signal
    await service.configureEchoFlowSiHub({
      kind: 'echoflowsihub-app-oauth', subject: 'fixture', bindingId: 'fixture', grantId: crypto.randomUUID(),
      models: [{ id: model, protocol: 'anthropic_messages' }],
    }, model, signal)
    const [provider] = (await service.listProviders()).providers
    const capture: { binding?: ProviderProcessBinding } = {}
    const { env } = await service.resolveProcessProvider(provider!.id, capture)
    const file = join(getEchoFlowInternalDir(fixture), 'providers.json')
    const initial = await readFile(file)
    const route = spyOn(echoFlowSiHubOAuthService, 'resolveInference').mockImplementation(async () => {
      await rm(file)
      return { token: 'sk-app.fixture', format: 'anthropic' as const, signal }
    })
    let calls = 0
    globalThis.fetch = offlineFetch(async () => {
      calls++
      return Response.json({ type: 'message', role: 'assistant' })
    })
    try {
      const url = new URL(env.ANTHROPIC_BASE_URL + '/v1/messages')
      const send = () => handleProxyRequest(new Request(url, {
        method: 'POST',
        body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: 'user', content: 'fixture' }] }),
      }), url)
      expect((await send()).status).toBe(410)
      await writeFile(file, initial)
      expect((await send()).status).toBe(410)
      expect(route).toHaveBeenCalledTimes(1)
      expect(calls).toBe(0)
    } finally {
      route.mockRestore()
      capture.binding?.controller.abort()
    }
  })

  test('a SiHub authorization or catalog 429 reaches the client before inference', async () => {
    const service = new ProviderService()
    await service.configureEchoFlowSiHub({
      kind: 'echoflowsihub-app-oauth', subject: 'fixture', bindingId: 'fixture',
      models: [{ id: model, protocol: 'openai_responses' }],
    }, model, new AbortController().signal)
    const [provider] = (await service.listProviders()).providers
    const url = new URL(`http://localhost/proxy/providers/${provider!.id}/v1/messages`)
    const retryAfter = 'Fri, 01 Jan 2038 00:00:00 GMT'
    const limited = new EchoFlowSiHubError('unavailable', 429, retryAfter, '60500')
    const route = spyOn(echoFlowSiHubOAuthService, 'resolveInference').mockRejectedValue(limited)
    try {
      const response = await handleProxyRequest(new Request(url, {
        method: 'POST',
        body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: 'user', content: 'fixture' }] }),
      }), url)
      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe(retryAfter)
      expect(response.headers.get('retry-after-ms')).toBe('60500')
      expect(response.headers.get('x-should-retry')).toBe('false')
      expect(await response.json()).toMatchObject({ error: { type: 'rate_limit_error' } })
      expect(route).toHaveBeenCalledTimes(1)
    } finally {
      route.mockRestore()
    }
  })

  for (const format of ['anthropic', 'openai_responses'] as const) {
    test(`SiHub ${format} filters split SSE errors without redacting generated text`, async () => {
      using trace = spyOn(traceCaptureService, 'recordCall').mockResolvedValue(null)
      using events = spyOn(traceCaptureService, 'recordEvent').mockResolvedValue(null)
      const error = {
        type: 'overloaded_error', code: channelKey, message: 'Authorization: Bearer ' + channelKey,
        headers: { 'set-cookie': 'gateway-private=1' },
      }
      const text = 'normal Authorization: Bearer example'
      const data = format === 'anthropic' ? { type: 'error', error } : { response: { status: 'failed', error } }
      const start = format === 'anthropic'
        ? `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } })}\n\n`
        : `event: response.output_text.delta\ndata: ${JSON.stringify({ output_index: 0, delta: text })}\n\n`
      const event = format === 'anthropic' ? 'error' : 'response.failed'
      const frames = start + `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`
      const split = frames.indexOf(channelKey) + 4
      globalThis.fetch = offlineFetch(async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(frames.slice(0, split)))
          controller.enqueue(new TextEncoder().encode(frames.slice(split)))
          controller.close()
        },
      }), { headers: { 'content-type': 'text/event-stream', 'set-cookie': 'gateway-private=1', authorization: channelKey } }))
      await withSiHub(format, async send => {
        const response = await send(true, 'fixture-trace')
        const output = await response.text()
        expect(response.status).toBe(200)
        expect(output).toContain(text)
        expect(output).toContain('event: error')
        expect(output).toContain('overloaded_error')
        expect(output).not.toMatch(/sk-app\.|gateway-private|set-cookie/i)
        expect(response.headers.has('set-cookie')).toBe(false)
        expect(response.headers.has('authorization')).toBe(false)
        expect(trace.mock.calls.some(([call]) => call.response)).toBe(true)
        expect(JSON.stringify([trace.mock.calls, events.mock.calls])).not.toContain(channelKey)
      })
    })

    test(`SiHub ${format} hides transport exceptions and private details of an embedded error`, async () => {
      const message = 'Authorization: Bearer ' + channelKey
      const logged = spyOn(console, 'error').mockImplementation(() => {})
      try {
        await withSiHub(format, async send => {
          globalThis.fetch = offlineFetch(async () => { throw new Error(message) })
          const failed = await send(false)
          expect(failed.status).toBe(502)
          expect(await failed.text()).not.toContain(channelKey)
          expect(logged).not.toHaveBeenCalled()
          globalThis.fetch = offlineFetch(async () => Response.json({
            type: 'error', status: 'failed', error: { type: 'permission_error', code: 'content_policy_violation', message },
          }, { headers: { 'x-private': channelKey } }))
          const embedded = await send(false)
          const body = await embedded.json()
          expect(body).toMatchObject({ type: 'error', error: { type: 'permission_error', code: 'content_policy_violation' } })
          expect(JSON.stringify(body)).not.toContain(channelKey)
          expect(embedded.headers.has('x-private')).toBe(false)
          if (format === 'openai_responses') expect(embedded.status).toBe(403)
        })
      } finally {
        logged.mockRestore()
      }
    })

    test(`SiHub ${format} keeps the error type and rate limits without exposing gateway data`, async () => {
      const wait = 'Fri, 01 Jan 2038 00:00:00 GMT'
      const trace = spyOn(traceCaptureService, 'recordCall').mockResolvedValue(null)
      const events = spyOn(traceCaptureService, 'recordEvent').mockResolvedValue(null)
      const sent: string[] = []
      globalThis.fetch = offlineFetch(async (input, init) => {
        sent.push(new URL(String(input)).pathname)
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + channelKey)
        return Response.json({
          type: 'error', error: {
            type: 'overloaded_error', message: `Authorization: Bearer gateway-private / ${channelKey}`,
            cause: { token: channelKey },
          },
        }, {
          status: 429, headers: {
            'set-cookie': 'gateway-private=1', authorization: 'Bearer ' + channelKey,
            'x-debug': channelKey, 'request-id': channelKey, 'retry-after': wait,
            'retry-after-ms': '60500', 'x-ratelimit-remaining-requests': '0',
          },
        })
      })
      try {
        await withSiHub(format, async send => {
          const response = await send(true, 'fixture-trace')
          expect(sent).toEqual([format === 'anthropic' ? '/v1/messages' : '/v1/responses'])
          expect(response.status).toBe(429)
          const body = await response.json()
          expect(body).toMatchObject({ type: 'error', error: { type: 'overloaded_error' } })
          expect(response.headers.get('retry-after')).toBe(wait)
          expect(response.headers.get('retry-after-ms')).toBe('60500')
          expect(response.headers.get('x-should-retry')).toBe('false')
          expect(response.headers.get('x-ratelimit-remaining-requests')).toBe('0')
          const traced = trace.mock.calls.map(([call]) => call.response).filter(Boolean)
          expect(traced).toHaveLength(1)
          const output = JSON.stringify([body, response.headers, traced], (_, v) => v instanceof Headers ? Object.fromEntries(v) : v)
          expect(output).not.toMatch(/set-cookie|authorization|gateway-private|sk-app\./i)
        })
      } finally {
        trace.mockRestore()
        events.mockRestore()
      }
    })
  }

  test('SiHub Responses hides a private incomplete reason and preserves real output limits', async () => {
    await withSiHub('openai_responses', async send => {
      for (const reason of [channelKey, 'max_output_tokens']) {
        const response = { status: 'incomplete', incomplete_details: { reason }, output: [] }
        globalThis.fetch = offlineFetch(async () => new Response(
          `event: response.incomplete\ndata: ${JSON.stringify({ response })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ))
        const output = await (await send(true)).text()
        expect(output).not.toContain(channelKey)
        expect(output).toContain(reason === channelKey ? 'event: error' : '"stop_reason":"max_tokens"')
      }
    })
  })

  test('SiHub Responses forwards the 429 wait without forwarding private gateway headers', async () => {
    const service = new ProviderService()
    const signal = new AbortController().signal
    await service.configureEchoFlowSiHub({
      kind: 'echoflowsihub-app-oauth', subject: 'fixture', bindingId: 'fixture',
      models: [{ id: model, protocol: 'openai_responses' }],
    }, model, signal)
    const [provider] = (await service.listProviders()).providers
    const route = spyOn(echoFlowSiHubOAuthService, 'resolveInference').mockResolvedValue({
      token: 'sk-app.fixture', format: 'openai_responses', signal,
    })
    const sends: RequestRedirect[] = []
    globalThis.fetch = offlineFetch(async (_input, init) => {
      sends.push(init?.redirect ?? 'follow')
      return Response.json({ error: { message: 'busy' } }, {
        status: 429, headers: { 'retry-after': '60', 'retry-after-ms': '60000', 'set-cookie': 'private=1' },
      })
    })
    try {
      const url = new URL(`http://localhost/proxy/providers/${provider!.id}/v1/messages`)
      const response = await handleProxyRequest(new Request(url, {
        method: 'POST',
        body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: 'user', content: 'fixture' }] }),
      }), url)
      expect(sends).toEqual(['error'])
      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe('60')
      expect(response.headers.get('retry-after-ms')).toBe('60000')
      expect(response.headers.has('set-cookie')).toBe(false)
    } finally {
      route.mockRestore()
    }
  })

  for (const apiFormat of ['openai_chat', 'openai_responses'] as const) {
    test(`${apiFormat} preserves rate limit directives and prevents an early CLI retry`, async () => {
      const request = await savedProvider(apiFormat, 'https://fixture.invalid/v1')
      for (const [seconds, millis, stop] of [
        ['60', null, false],
        [null, '61500', true],
        ['Fri, 01 Jan 2038 00:00:00 GMT', null, true],
        ['1', '61500', true],
        ['1.75', null, true],
        ['2147484', null, true],
        [null, null, false],
      ] as const) {
        const headers = new Headers({ 'set-cookie': 'private', 'x-private': 'fixture' })
        if (seconds) headers.set('retry-after', seconds)
        if (millis) headers.set('retry-after-ms', millis)
        globalThis.fetch = offlineFetch(async () => Response.json({ error: { message: 'busy' } }, { status: 429, headers }))
        const response = await request(true)
        expect(response.status).toBe(429)
        expect(response.headers.get('retry-after')).toBe(seconds)
        expect(response.headers.get('retry-after-ms')).toBe(millis)
        expect(response.headers.get('x-should-retry')).toBe(stop ? 'false' : null)
        expect(response.headers.has('set-cookie')).toBe(false)
        expect(response.headers.has('x-private')).toBe(false)
      }
    })

    test(`${apiFormat} resolves a bare amount from the final endpoint for JSON and SSE`, async () => {
      const endpoint = apiFormat === 'openai_chat' ? 'chat/completions' : 'responses'
      const official = 'https://openrouter.ai/api/v1'
      for (const [baseUrl, finalUrl, trusted] of [
        [official, '', true],
        [`${official}/${endpoint}?route=west`, '', true],
        ['https://openrouter.ai.fixture.invalid/api/v1', '', false],
        ['https://fixture.invalid/openrouter.ai/api/v1', '', false],
        [official, `https://relay.invalid/v1/${endpoint}`, false],
      ] as const) {
        const request = await savedProvider(apiFormat, baseUrl)
        for (const stream of [false, true]) {
          const calls: Array<{ url: string; body: Record<string, unknown> }> = []
          globalThis.fetch = offlineFetch(async (input, init) => {
            calls.push({ url: String(input), body: JSON.parse(String(init?.body)) })
            const usage = { input_tokens: 2, output_tokens: 4, cost: 0.035 }
            const body = apiFormat === 'openai_chat'
              ? { id: 'chat', choices: [{ message: { content: 'ok' }, delta: { content: 'ok' }, finish_reason: 'stop' }], usage }
              : { id: 'response', status: 'completed', output: [], usage }
            const frame = apiFormat === 'openai_chat' ? body : { type: 'response.completed', response: body }
            const response = stream
              ? new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
              : Response.json(body)
            if (finalUrl) Object.defineProperty(response, 'url', { value: finalUrl })
            return response
          })
          expect(await usageReports(await request(stream), stream)).toEqual([{
            input_tokens: 2, output_tokens: 4,
            ...(trusted && { cost: { amount: 0.035, currency: 'USD' } }),
          }])
          expect(calls).toHaveLength(1)
          expect(calls[0].url).toBe(baseUrl.includes('?') ? baseUrl : `${baseUrl}/${endpoint}`)
          expect(calls[0].body.service_tier).toBe('flex')
          expect(calls[0].body).not.toHaveProperty('omitClientIdentity')
        }
      }
    })
  }
})
