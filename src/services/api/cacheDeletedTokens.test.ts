import { feature } from 'bun:bundle'
import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import type { AssistantMessage } from '../../types/message.js'
import { EMPTY_USAGE, normalizeUsage } from './emptyUsage.js'

const counter = 'cache_deleted_input_tokens'

if (!process.env.CACHE_DELETION_USAGE_TEST) {
  test('builds without cached microcompact omit deletion counts', async () => {
    const { accumulateUsage, updateUsage } = await import('./claude.js')
    const usage = { ...EMPTY_USAGE, input_tokens: 7, [counter]: 14 }
    if (!feature('CACHED_MICROCOMPACT')) {
      for (const snapshot of [
        normalizeUsage(usage), updateUsage(EMPTY_USAGE, usage), updateUsage(usage, undefined),
        accumulateUsage(EMPTY_USAGE, usage),
      ]) {
        expect(snapshot).not.toHaveProperty(counter)
        expect(snapshot.input_tokens).toBe(7)
      }
    }
    const build = await Bun.build({
      entrypoints: ['claude.ts', 'emptyUsage.ts'].map(file => join(import.meta.dir, file)),
      target: 'bun', external: ['*'], minify: true, features: ['TRANSCRIPT_CLASSIFIER'],
    })
    expect(build.outputs).toHaveLength(2)
    for (const output of build.outputs) expect((await output.text()).includes(counter)).toBe(false)
  })

  test('cached microcompact tracks deletion counts through the streaming API', () => {
    const home = mkdtempSync(join(tmpdir(), 'cache-deletion-usage-'))
    try {
      const child = Bun.spawnSync([
        process.execPath, '--no-install', '--feature=TRANSCRIPT_CLASSIFIER', '--feature=CACHED_MICROCOMPACT',
        '--no-env-file', 'test', '--max-concurrency=1', '--timeout=20000',
        '--preload', join(import.meta.dir, '../../../preload.ts'), import.meta.path,
      ], {
        cwd: home,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '', CACHE_DELETION_USAGE_TEST: '1',
          // Exercise the iterator directly. VCR buffers the entire response in test mode.
          NODE_ENV: 'production', ANTHROPIC_API_KEY: 'offline-fixture',
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', CLAUDE_CODE_SIMPLE: '1',
          CLAUDE_CODE_MAX_RETRIES: '0', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'cache-deletion-usage')
    }
  })
} else {
  if (!feature('CACHED_MICROCOMPACT')) throw new Error('Missing cached microcompact feature')
  const { enableConfigs } = await import('../../utils/config.js')
  enableConfigs()
  const { getTotalCostUSD } = await import('../../bootstrap/state.js')
  const { getEmptyToolPermissionContext } = await import('../../Tool.js')
  const { QueryUsage } = await import('../../query/requestUsage.js')
  const { createUserMessage } = await import('../../utils/messages.js')
  const { asSystemPrompt } = await import('../../utils/systemPromptType.js')
  const analytics = await import('../analytics/index.js')
  const { accumulateUsage, queryModelWithStreaming, updateUsage } = await import('./claude.js')

  test('fallback receipts preserve explicit zero, currency and a single count per request', () => {
    const receipt = new QueryUsage('sdk')
    expect(normalizeUsage(undefined)).toEqual(EMPTY_USAGE)
    expect(normalizeUsage(EMPTY_USAGE)).not.toHaveProperty(counter)
    const zero = { ...EMPTY_USAGE, [counter]: 0 }
    expect(updateUsage(EMPTY_USAGE, zero)).toHaveProperty(counter, 0)
    expect(accumulateUsage(EMPTY_USAGE, zero)).toHaveProperty(counter, 0)
    for (const count of [6, 0, 8]) {
      receipt.observe({ type: 'stream_request_start' })
      const usage = { input_tokens: 3, cost: 0.125, currency: 'cad', [counter]: count }
      const fallback = normalizeUsage(usage)
      expect(fallback).toHaveProperty(counter, count)
      receipt.onNonStreamingFallbackUsage(normalizeUsage(fallback))
    }
    expect(receipt.total).toMatchObject({
      input_tokens: 9, [counter]: 14, cost: { amount: 0.375, currency: 'CAD' },
    })
  })

  test('invalid deletion counts cannot corrupt a snapshot or either side of an aggregate', () => {
    const valid = { ...EMPTY_USAGE, [counter]: 8 }
    for (const count of ['20', null, -4, NaN, Infinity, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = { ...EMPTY_USAGE, [counter]: count }
      expect(normalizeUsage(invalid)).toHaveProperty(counter, 0)
      expect(updateUsage(valid, invalid)).toHaveProperty(counter, 8)
      expect(updateUsage(invalid, undefined)).toHaveProperty(counter, 0)
      expect(accumulateUsage(valid, invalid)).toHaveProperty(counter, 8)
      expect(accumulateUsage(invalid, valid)).toHaveProperty(counter, 8)
    }
  })

  async function stream(mode: 'complete' | 'cancel' | 'close' | 'fallback' | 'split') {
    const model = 'claude-sonnet-4-6'
    const receipt = new QueryUsage('sdk')
    const controller = new AbortController()
    const blocks = mode === 'split' ? ['done', 'more'] : ['done']
    const opening = [
      { type: 'message_start', message: {
        id: 'msg_cache', type: 'message', role: 'assistant', model, content: [],
        stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 7, output_tokens: 0, [counter]: mode === 'cancel' || mode === 'split' ? '91' : 10 },
      } },
      ...blocks.flatMap((text, index) => [
        { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index },
      ]),
    ]
    const frames = mode === 'cancel' ? opening : [
      ...opening,
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 2, [counter]: 14, cost_usd: 0.125 } },
      ...[0, undefined, '91'].map(count => ({
        type: 'message_delta', delta: {}, usage: { output_tokens: 3, [counter]: count },
      })),
      mode === 'fallback'
        ? { type: 'error', error: { type: 'stream_error', message: 'fixture failure' } }
        : { type: 'message_stop' },
    ]
    const body = frames.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
    const replies: AssistantMessage[] = []
    let requests = 0
    const before = getTotalCostUSD()
    for await (const message of queryModelWithStreaming({
      messages: [createUserMessage({ content: 'fixture' })],
      systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [],
      signal: controller.signal,
      options: {
        model, querySource: 'insights', agents: [], isNonInteractiveSession: true,
        hasAppendSystemPrompt: false, mcpTools: [], enablePromptCaching: false,
        getToolPermissionContext: async () => getEmptyToolPermissionContext(),
        onNonStreamingFallbackUsage: receipt.onNonStreamingFallbackUsage,
        fetchOverride: async () => {
          requests++
          if (requests === 1) return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
          return Response.json({
            id: 'fallback', type: 'message', role: 'assistant', model,
            content: [{ type: 'text', text: 'fallback' }], stop_reason: 'end_turn', stop_sequence: null,
            usage: { input_tokens: 11, output_tokens: 5, [counter]: 6, cost_usd: 0.25 },
          })
        },
      },
    })) {
      receipt.observe(message)
      if (message.type === 'assistant') replies.push(message)
      if (message.type !== 'stream_event') continue
      if (mode === 'cancel' && message.event.type === 'content_block_stop') controller.abort()
      if (mode === 'close' && message.event.type === 'message_delta') break
    }
    expect(requests).toBe(mode === 'fallback' ? 2 : 1)
    return { replies, total: receipt.total, cost: getTotalCostUSD() - before }
  }

  test('cancelling before a delta keeps text without charging provisional counters', async () => {
    const { replies, total, cost } = await stream('cancel')
    expect(replies).toHaveLength(1)
    expect(replies[0]?.message.content).toMatchObject([{ text: 'done' }])
    expect(total).toEqual(EMPTY_USAGE)
    expect(cost).toBe(0)
    expect(replies[0]?.message.usage).toMatchObject({ input_tokens: 0, [counter]: 0 })
  })

  test('closing after the first delta bills the last confirmed snapshot once', async () => {
    const { total, cost } = await stream('close')
    expect(total).toMatchObject({ input_tokens: 7, output_tokens: 2, [counter]: 14 })
    expect(cost).toBe(0.125)
  })

  test('earlier blocks cannot retain an invalid count from the opening frame', async () => {
    const { replies, total } = await stream('split')
    expect(replies).toHaveLength(2)
    expect(replies[0]?.message.usage).toHaveProperty(counter, 0)
    expect(replies[1]?.message.usage).toHaveProperty(counter, 14)
    expect(total).toHaveProperty(counter, 14)
  })

  test('empty, zero and invalid tails preserve the last positive deletion count', async () => {
    using logged = spyOn(analytics, 'logEvent')
    const { replies, total, cost } = await stream('complete')
    const expected = { input_tokens: 7, output_tokens: 3, [counter]: 14 }
    expect(replies[0]?.message.usage).toMatchObject(expected)
    expect(total).toMatchObject(expected)
    expect(cost).toBe(0.125)
    expect(logged.mock.calls.find(([name]) => name === 'tengu_api_success')?.[1])
      .toHaveProperty('cacheDeletedInputTokens', 14)
  })

  test('the fallback callback replaces the visible reply while keeping the failed stream receipt', async () => {
    const { replies, total, cost } = await stream('fallback')
    expect(replies.at(-1)?.message.usage).toHaveProperty(counter, 6)
    expect(total).toMatchObject({ input_tokens: 18, output_tokens: 8, [counter]: 20 })
    expect(cost).toBe(0.375)
  })
}
