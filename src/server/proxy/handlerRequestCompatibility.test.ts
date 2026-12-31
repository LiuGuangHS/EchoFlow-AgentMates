import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProviderService } from '../services/providerService.js'
import { handleProxyRequest } from './handler.js'
import { OUTPUT_BUDGET_SOURCE_HEADER } from '../../services/api/outputBudget.js'
import { LEGACY_GEMINI_THOUGHT_SIGNATURE_PREFIXES } from '../../shared/brandCompatibility.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { encodeGeminiThoughtSignature } from './transform/anthropicToGemini.js'

describe('saved provider request compatibility reaches the upstream wire', () => {
  let fixture: string
  let previous: string | undefined
  beforeEach(async () => {
    fixture = await mkdtemp(join(tmpdir(), 'handler-compatibility-'))
    previous = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = fixture
    resetSettingsCache()
  })
  afterEach(async () => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    resetSettingsCache()
    await rm(fixture, { recursive: true, force: true })
  })

  test('Bedrock keeps compatible reasoning history when switching models', async () => {
    const claude = 'us.anthropic.claude-fixture:0'
    const nova = 'amazon.nova-lite-v1:0'
    const provider = await new ProviderService().addProvider({
      presetId: 'custom', name: 'Fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fake-key',
      apiFormat: 'bedrock_converse', models: { main: claude, haiku: nova, sonnet: claude, opus: claude },
    })
    const incompatible = [
      undefined, null, '', 42, encodeGeminiThoughtSignature('foreign'),
      ...LEGACY_GEMINI_THOUGHT_SIGNATURE_PREFIXES.map(prefix => prefix + 'legacy'),
    ]
    const history = [
      { role: 'user', content: 'start' },
      { role: 'assistant', content: [
        ...incompatible.flatMap(value => [
          { type: 'thinking', thinking: 'omit', signature: value },
          { type: 'redacted_thinking', data: value },
        ]),
        { type: 'thinking', thinking: 'signed', signature: 'fixture-signature' },
        { type: 'redacted_thinking', data: 'AQID' },
        { type: 'text', text: 'answer' },
      ] },
      { role: 'user', content: 'continue' },
    ]
    const calls: unknown[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = offlineFetch(async (_input, init) => {
      const body: unknown = JSON.parse(String(init?.body))
      if (!body || typeof body !== 'object' || !('messages' in body)) throw new Error('Missing Converse messages')
      calls.push(body.messages)
      return Response.json({ output: { message: { content: [{ text: 'ok' }] } }, stopReason: 'end_turn' })
    })
    try {
      for (const model of [claude, nova]) {
        const req = new Request(`http://localhost/proxy/providers/${provider.id}/v1/messages`, {
          method: 'POST', body: JSON.stringify({ model, max_tokens: 64, messages: history }),
        })
        const response = await handleProxyRequest(req, new URL(req.url))
        expect(await response.json()).toMatchObject({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' })
        expect(response.status).toBe(200)
        expect(calls.at(-1)).toEqual([
          { role: 'user', content: [{ text: 'start' }] },
          { role: 'assistant', content: [
            { reasoningContent: { reasoningText: { text: 'signed', signature: 'fixture-signature' } } },
            ...(model === claude ? [{ reasoningContent: { redactedContent: 'AQID' } }] : []),
            { text: 'answer' },
          ] },
          { role: 'user', content: [{ text: 'continue' }] },
        ])
      }
      expect(calls).toHaveLength(2)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  for (const apiFormat of ['openai_chat', 'openai_responses'] as const) {
    test(`${apiFormat} maps explicit policy codes and preserves other upstream errors without replay`, async () => {
      const provider = await new ProviderService().addProvider({
        presetId: 'custom', name: 'Fixture', baseUrl: 'https://fixture.invalid/v1', apiKey: 'fake-key', apiFormat,
        models: { main: 'fixture', haiku: 'fixture', sonnet: 'fixture', opus: 'fixture' },
      })
      const policy = { code: 'content_policy_violation', message: 'Fixture rejected' }
      const originalFetch = globalThis.fetch
      try {
        for (const [status, raw, isPolicy] of [
          [400, JSON.stringify({ error: policy }), true],
          [200, JSON.stringify({ response: { error: policy } }), true],
          [429, '{"error":{"code":"content_policy_violation"', false],
          [422, JSON.stringify({ error: { code: 'invalid_model', message: 'content_policy' } }), false],
          [503, '', false],
        ] as const) {
          const upstream = mock(async () => new Response(raw, { status }))
          globalThis.fetch = offlineFetch(upstream)
          const req = new Request(`http://localhost/proxy/providers/${provider.id}/v1/messages`, {
            method: 'POST', body: JSON.stringify({ model: 'fixture', max_tokens: 64, messages: [{ role: 'user', content: 'fixture' }] }),
          })
          const response = await handleProxyRequest(req, new URL(req.url))
          expect(response.status).toBe(isPolicy ? 403 : status)
          expect(await response.json()).toEqual({
            type: 'error',
            error: isPolicy ? { type: 'permission_error', ...policy }
              : { type: 'api_error', message: `Upstream returned HTTP ${status}: ${raw}` },
          })
          expect(upstream).toHaveBeenCalledTimes(1)
        }
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test(`${apiFormat} applies provider default, preserves an explicit small budget, and consumes its local header`, async () => {
      const endpoint = apiFormat === 'openai_chat' ? 'chat/completions' : 'responses'
      const baseUrl = `https://fixture.invalid/gateway/v4/${endpoint}?route=west`
      const provider = await new ProviderService().addProvider({
        presetId: 'custom', name: 'Fixture', baseUrl, apiKey: 'fake-key', apiFormat,
        models: { main: 'fixture', haiku: 'fixture', sonnet: 'fixture', opus: 'fixture' },
        requestCompatibility: {
          maxOutputTokens: 96_000, outputTokenLimit: 64_000, outputTokenField: 'max_completion_tokens',
          serviceTier: 'flex', sampling: 'supported', reasoning: 'unsupported', omitClientIdentity: true,
        },
      })
      const calls: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = []
      const originalFetch = globalThis.fetch
      globalThis.fetch = offlineFetch(async (input, init) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) })
        return apiFormat === 'openai_chat'
          ? Response.json({ id: 'fixture', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
          : Response.json({ id: 'fixture', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] })
      })
      try {
        for (const source of ['default', 'explicit', undefined]) {
          const headers = new Headers({ 'Content-Type': 'application/json' })
          if (source) headers.set(OUTPUT_BUDGET_SOURCE_HEADER, source)
          const req = new Request(`http://localhost/proxy/providers/${provider.id}/v1/messages`, {
            method: 'POST', headers, body: JSON.stringify({
              model: 'fixture', max_tokens: 64, system: 'Keep this role', messages: [{ role: 'user', content: 'fixture' }],
              temperature: 0.2, output_config: { effort: 'high' },
            }),
          })
          expect((await handleProxyRequest(req, new URL(req.url))).status).toBe(200)
        }
        const field = apiFormat === 'openai_chat' ? 'max_completion_tokens' : 'max_output_tokens'
        expect(calls.map(call => call.body[field])).toEqual([64_000, 64, 64])
        for (const { url, body, headers } of calls) {
          expect(url).toBe(baseUrl)
          expect(headers.has(OUTPUT_BUDGET_SOURCE_HEADER)).toBe(false)
          expect(body).toMatchObject({ model: 'fixture', service_tier: 'flex', temperature: 0.2 })
          expect(body).not.toHaveProperty('omitClientIdentity')
          expect(body).not.toHaveProperty('requestCompatibility')
          expect(body).not.toHaveProperty(apiFormat === 'openai_chat' ? 'reasoning_effort' : 'reasoning')
          if (apiFormat === 'openai_chat') {
            expect(body.messages).toContainEqual({ role: 'system', content: 'Keep this role' })
          } else {
            expect(body.instructions).toBe('Keep this role')
          }
        }
      } finally {
        globalThis.fetch = originalFetch
      }
    })
  }

  test('an impossible explicit constraint fails before any upstream request', async () => {
    const provider = await new ProviderService().addProvider({
      presetId: 'custom', name: 'Fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fake-key', apiFormat: 'openai_chat',
      models: { main: 'fixture', haiku: 'fixture', sonnet: 'fixture', opus: 'fixture' },
      requestCompatibility: { outputTokenField: 'omit' },
    })
    const originalFetch = globalThis.fetch
    const fetchMock = mock(async () => { throw new Error('must not call upstream') })
    globalThis.fetch = offlineFetch(fetchMock)
    try {
      expect(globalThis.fetch.preconnect).toBeFunction()
      const req = new Request(`http://localhost/proxy/providers/${provider.id}/v1/messages`, {
        method: 'POST', body: JSON.stringify({ model: 'fixture', max_tokens: 64, messages: [{ role: 'user', content: 'fixture' }] }),
      })
      const response = await handleProxyRequest(req, new URL(req.url))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { type: 'invalid_request_error' } })
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
