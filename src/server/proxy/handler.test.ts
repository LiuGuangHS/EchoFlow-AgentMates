import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import { ProviderService } from '../services/providerService.js'
import { handleProxyRequest } from './handler.js'

const currencyHeader = 'x-agentmates-usage-cost-currency'
const model = 'vendor/fixture'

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

  test('an upstream failure cannot set the local unit or lose its retry metadata', async () => {
    const request = await savedProvider('anthropic', 'https://openrouter.ai/api')
    const body = '{"error":{"message":"busy"}}'
    globalThis.fetch = offlineFetch(async () => new Response(body, {
      status: 429, headers: { [currencyHeader]: 'USD', 'retry-after': '12' },
    }))
    const response = await request(true)
    expect(response.status).toBe(429)
    expect(await response.text()).toBe(body)
    expect(response.headers.get('retry-after')).toBe('12')
    expect(response.headers.has(currencyHeader)).toBe(false)
  })

  for (const apiFormat of ['openai_chat', 'openai_responses'] as const) {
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
