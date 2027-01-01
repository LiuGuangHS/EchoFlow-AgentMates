import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beginProviderTrace, ProviderService, type ProviderProcessBinding } from '../services/providerService.js'
import { SettingsService } from '../services/settingsService.js'
import {
  clearTraceCaptureStateForTests, drainTraceCaptureForTests, traceCaptureService, updateTraceCaptureSettings,
  type RecordTraceCallInput,
} from '../services/traceCaptureService.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { OUTPUT_BUDGET_SOURCE_HEADER } from '../../services/api/outputBudget.js'
import { handleProxyRequest } from './handler.js'

describe('proxy protocol trace summaries', () => {
  let fixture: string
  let previous: string | undefined
  beforeEach(async () => {
    fixture = await mkdtemp(join(tmpdir(), 'protocol-trace-handler-'))
    previous = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = fixture
    resetSettingsCache()
  })
  afterEach(async () => {
    await drainTraceCaptureForTests()
    clearTraceCaptureStateForTests()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    resetSettingsCache()
    await rm(fixture, { recursive: true, force: true })
  })

  test('an unrelated preference edit preserves the current trace through publication', async () => {
    const settings = new SettingsService()
    await settings.updateUserSettings({ cleanupPeriodDays: 365 })
    const trace = beginProviderTrace(crypto.randomUUID(), () => true)
    expect(trace?.canWrite()).toBe(true)
    await settings.updateUserSettings({ alwaysThinkingEnabled: true })
    expect(trace?.canWrite()).toBe(true)
    await settings.updateUserSettings({ cleanupPeriodDays: 0 })
    await settings.updateUserSettings({ cleanupPeriodDays: 365, alwaysThinkingEnabled: false })
    expect(trace?.canWrite()).toBe(false)
    expect(beginProviderTrace(crypto.randomUUID(), () => true)?.canWrite()).toBe(true)
  })

  test.each([
    { change: '365 to 0', initial: 365, during: [0] },
    { change: '0 to 365', initial: 0, during: [365] },
    { change: '365 to 0 to 365', initial: 365, during: [0, 365] },
    { change: 'trace off to on', initial: false, during: [true] },
    { change: 'trace on to off to on', initial: true, during: [false, true] },
    { change: 'binding opt-out', initial: true, during: ['opt-out'] },
  ] as const)(
    'a response in flight cannot publish new trace data after $change', async ({ initial, during }) => {
      const providers = new ProviderService()
      const provider = await providers.addProvider({
        presetId: 'custom', name: 'Fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fake-key', apiFormat: 'openai_chat',
        models: { main: 'fixture', haiku: 'fixture', sonnet: 'fixture', opus: 'fixture' },
      })
      const settings = new SettingsService()
      if (typeof initial === 'number') await settings.updateUserSettings({ cleanupPeriodDays: initial })
      else await updateTraceCaptureSettings({ enabled: initial })
      const sessionId = crypto.randomUUID()
      const capture: { binding?: ProviderProcessBinding } = {}
      const env = providers.buildProviderRuntimeEnv(provider, capture)
      let allowed = true
      capture.binding!.updateRecordingPermission = () => allowed
      const url = new URL(env.ANTHROPIC_BASE_URL + '/v1/messages')
      const request = new Request(url, {
        method: 'POST', headers: { 'x-claude-code-session-id': sessionId },
        body: JSON.stringify({ model: 'fixture', max_tokens: 12, messages: [{ role: 'user', content: 'private input' }] }),
      })
      const raw = async () => {
        await drainTraceCaptureForTests()
        const file = await traceCaptureService.getSessionTraceFile(sessionId)
        await drainTraceCaptureForTests()
        return file ? await readFile(file.path, 'utf8') : ''
      }
      let before: string | undefined
      const originalFetch = globalThis.fetch
      globalThis.fetch = offlineFetch(async () => {
        before = await raw()
        for (const value of during) {
          if (value === 'opt-out') allowed = false
          else if (typeof value === 'boolean') await updateTraceCaptureSettings({ enabled: value })
          else await settings.updateUserSettings({ cleanupPeriodDays: value })
        }
        return Response.json({ id: 'res', choices: [{ message: { content: 'private reply' }, finish_reason: 'stop' }] })
      })
      try {
        const response = await handleProxyRequest(request, url)
        expect(response.status).toBe(200)
        expect(await response.text()).toContain('private reply')
        if (initial === 0 || initial === false) expect(before).toBe('')
        else expect(before).toContain('upstream_fetch_started')
        const after = await raw()
        expect(after).not.toContain('private input')
        expect(after).not.toContain('private reply')
        expect(before).toEqual(after)
      } finally {
        globalThis.fetch = originalFetch
        capture.binding!.controller.abort()
      }
    },
  )

  for (const apiFormat of ['openai_chat', 'openai_responses'] as const) {
    for (const stream of [true, false]) {
      test(`${apiFormat} ${stream ? 'SSE tail' : 'JSON'} preserves raw limits and usage independently of body capture`, async () => {
        const provider = await new ProviderService().addProvider({
          presetId: 'custom', name: 'Fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fake-key', apiFormat,
          models: { main: 'fixture', haiku: 'fixture', sonnet: 'fixture', opus: 'fixture' },
          requestCompatibility: { maxOutputTokens: 96000, outputTokenLimit: 64000, outputTokenField: 'max_completion_tokens' },
        })
        const calls: RecordTraceCallInput[] = []
        const callMock = spyOn(traceCaptureService, 'recordCall').mockImplementation(async input => { calls.push(input); return null })
        const eventMock = spyOn(traceCaptureService, 'recordEvent').mockResolvedValue(null)
        const usage = apiFormat === 'openai_chat' ? { prompt_tokens: 10, completion_tokens: 64000 } : { input_tokens: 10, output_tokens: 64000 }
        const response = apiFormat === 'openai_chat'
          ? { id: 'fixture', choices: [{ index: 0, message: { content: 'fixture' }, finish_reason: 'length' }], usage }
          : { id: 'fixture', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], usage }
        const originalFetch = globalThis.fetch
        globalThis.fetch = offlineFetch(async () => {
          if (!stream) return Response.json(response)
          const prefix = apiFormat === 'openai_chat'
            ? `data:${JSON.stringify({ choices: [{ delta: { content: 'a'.repeat(1024) } }] })}\n\n`
            : `data:${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'a'.repeat(1024) })}\n\n`
          const terminal = apiFormat === 'openai_chat'
            ? `data:${JSON.stringify(response)}\n\ndata:[DONE]\n\n`
            : `event:response.incomplete\ndata:${JSON.stringify({ type: 'response.incomplete', response })}\n\n`
          return new Response(prefix.repeat(1100) + terminal, { headers: { 'Content-Type': 'text/event-stream' } })
        })
        try {
          const request = new Request(`http://localhost/proxy/providers/${provider.id}/v1/messages`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'x-claude-code-session-id': 'trace-fixture', [OUTPUT_BUDGET_SOURCE_HEADER]: 'default' },
            body: JSON.stringify({ model: 'fixture', max_tokens: 32000, stream, messages: [{ role: 'user', content: 'fixture' }] }),
          })
          await (await handleProxyRequest(request, new URL(request.url))).text()
          for (let attempt = 0; attempt < 20 && !calls.some(call => call.completedAt); attempt++) await Bun.sleep(1)
          const completed = calls.find(call => call.completedAt)
          const summary = completed?.metadata?.protocolTrace as Record<string, unknown> | undefined
          expect(summary).toMatchObject({
            version: 1, protocol: apiFormat, transport: stream ? 'cancelled' : 'non_stream', usage,
            ...(stream ? { delivery: 'eof' } : {}),
            outputBudget: { source: 'default', requested: 32000, configured: 96000, effective: 64000, reason: 'hard_limit' },
          })
          expect(summary?.termination).toMatchObject(apiFormat === 'openai_chat'
            ? { finishReason: 'length' }
            : { responseStatus: 'incomplete', incompleteReason: 'max_output_tokens' })
          if (stream) expect(completed?.response?.bodySnapshot?.truncated).toBe(true)
        } finally {
          globalThis.fetch = originalFetch
          callMock.mockRestore()
          eventMock.mockRestore()
        }
      })
    }
  }
})
