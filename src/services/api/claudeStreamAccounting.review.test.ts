import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { offlineFetch } from '../../server/__tests__/helpers/offlineFetch.js'
import type { AssistantMessage } from '../../types/message.js'

const originalEnvironment = { ...process.env }
const originalFetch = globalThis.fetch
let sandbox: string
let responseBody = ''
let requests = 0
let useFallback = false
let queryModelWithStreaming: typeof import('./claude.js').queryModelWithStreaming
let createUserMessage: typeof import('../../utils/messages.js').createUserMessage
let asSystemPrompt: typeof import('../../utils/systemPromptType.js').asSystemPrompt
let getEmptyToolPermissionContext: typeof import('../../Tool.js').getEmptyToolPermissionContext
const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
const originalMacro = globals.MACRO

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'claude-stream-integrity-'))
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, createSandboxedTestEnvironment(sandbox, {
    NODE_ENV: 'production',
    ANTHROPIC_API_KEY: 'offline-fixture-key',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456',
    CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
    CLAUDE_STREAM_TRANSIENT_RETRY_MAX: '0',
    CLAUDE_CODE_MAX_RETRIES: '0',
  }, originalEnvironment))
  globalThis.fetch = offlineFetch(async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    expect(request.method).toBe('POST')
    expect(url.origin + url.pathname).toBe(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`)
    requests++
    const body: unknown = await request.json()
    if (!body || typeof body !== 'object') throw new Error('Missing messages request')
    const stream = 'stream' in body && body.stream === true
    expect(stream).toBe(requests === 1)
    if (useFallback && !stream) return Response.json({ id: 'fallback', type: 'message', role: 'assistant', model: 'fixture-model', content: [{ type: 'text', text: 'fallback' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 11, output_tokens: 13 } })
    return new Response(responseBody, { headers: { 'content-type': 'text/event-stream' } })
  })
  globals.MACRO = { BUILD_TIME: '' }
  ;({ queryModelWithStreaming } = await import('./claude.js'))
  ;({ createUserMessage } = await import('../../utils/messages.js'))
  ;({ asSystemPrompt } = await import('../../utils/systemPromptType.js'))
  ;({ getEmptyToolPermissionContext } = await import('../../Tool.js'))
  const { enableConfigs } = await import('../../utils/config.js')
  enableConfigs()
})

afterAll(async () => {
  globalThis.fetch = originalFetch
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnvironment)
  if (originalMacro === undefined) delete globals.MACRO
  else globals.MACRO = originalMacro
  await rm(sandbox, { recursive: true, force: true })
})

function fixtureEvents(blockType = 'text') {
  return [
    { type: 'message_start', message: {
      id: 'msg_integrity', type: 'message', role: 'assistant', model: 'fixture-model', content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 },
    } },
    { type: 'content_block_start', index: 0, content_block: blockType === 'text'
      ? { type: 'text', text: '' }
      : { type: blockType, id: 'tool_fixture', name: blockType === 'server_tool_use' ? 'web_search' : 'Bash', input: {} } },
    { type: 'content_block_delta', index: 0, delta: blockType === 'text'
      ? { type: 'text_delta', text: 'partial fixture' }
      : { type: 'input_json_delta', partial_json: '{"command":"echo fixture"}' } },
    { type: 'content_block_stop', index: 0 },
  ]
}

function terminal(reason = 'end_turn') {
  return { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 5 } }
}

async function receiveResponse(events: unknown[], fallback = false, earlyReturn = false) {
  const model = 'fixture-model'
  process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = fallback ? '0' : '1'
  requests = 0
  responseBody = events.map((event: any) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  const assistants: AssistantMessage[] = []
  for await (const message of queryModelWithStreaming({
    messages: [createUserMessage({ content: 'fixture' })],
    systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [],
    signal: new AbortController().signal,
    options: { model, querySource: 'insights', agents: [], isNonInteractiveSession: true,
      hasAppendSystemPrompt: false, mcpTools: [], enablePromptCaching: false,
      getToolPermissionContext: async () => getEmptyToolPermissionContext() },
  })) {
    if (message.type === 'assistant') {
      assistants.push(message)
      if (earlyReturn) break
    }
  }
  expect(requests).toBe(useFallback ? 2 : 1)
  return assistants
}


test('tool input opens a timing span, while empty text and interrupted output have no TTFT', async () => {
  const { getTotalTtftCount } = await import('../../bootstrap/state.js')
  const before = getTotalTtftCount()
  const [tool] = await receiveResponse([...fixtureEvents('tool_use'), terminal('tool_use'), { type: 'message_stop' }])
  if (tool?.ttftMs === undefined || tool.decodeMs === undefined) throw new Error('Missing tool input timing')
  expect(tool.message.content[0]).toMatchObject({ type: 'tool_use', id: 'tool_fixture' })
  expect(tool.ttftMs).toBeGreaterThanOrEqual(0)
  expect(tool.decodeMs).toBeGreaterThanOrEqual(0)
  expect(tool.durationMs).toBe(tool.ttftMs + tool.decodeMs)
  const empty = fixtureEvents()
  empty[2] = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } }
  const noToken = await receiveResponse([...empty, terminal(), { type: 'message_stop' }])
  expect(noToken).toHaveLength(1)
  expect(noToken[0]?.ttftMs).toBeUndefined()
  expect(noToken[0]?.decodeMs).toBeUndefined()
  expect(noToken[0]?.otps).toBeUndefined()
  const partial = await receiveResponse([...fixtureEvents(), { type: 'message_stop' }])
  expect(partial.some(message => message.isApiErrorMessage)).toBe(true)
  expect(partial.some(message => message.ttftMs !== undefined)).toBe(false)
  // These are insights queries, not requests made by the main conversation.
  expect(getTotalTtftCount()).toBe(before)
})

test('accepted stop_reason without a final stop has latency but no decode rate', async () => {
  const [reply] = await receiveResponse([...fixtureEvents(), terminal()])
  expect(reply?.ttftMs).toBeGreaterThanOrEqual(0)
  expect(reply?.decodeMs).toBe(0)
  expect(reply?.otps).toBeUndefined()
})

test('a tool block needs a terminal reason to release its input and timing at EOF', async () => {
  const events = fixtureEvents('tool_use')
  const incomplete = await receiveResponse(events)
  expect(incomplete.some(message => message.isApiErrorMessage)).toBe(true)
  for (const message of incomplete) {
    expect(message.message.content.some(block => block.type === 'tool_use')).toBe(false)
    expect(message.ttftMs).toBeUndefined()
    expect(message.decodeMs).toBeUndefined()
  }

  const complete = await receiveResponse([...events, terminal('tool_use')])
  expect(complete).toHaveLength(1)
  expect(complete[0]?.message.content[0]).toMatchObject({ type: 'tool_use', id: 'tool_fixture' })
  expect(complete[0]?.ttftMs).toBeGreaterThanOrEqual(0)
  expect(complete[0]?.decodeMs).toBe(0)
  expect(complete[0]?.otps).toBeUndefined()
})

test('review: generator.return at terminal assistant yield records cumulative usage exactly once', async () => {
  const { getTotalInputTokens, getTotalOutputTokens } = await import('../../bootstrap/state.js')
  const before = { input: getTotalInputTokens(), output: getTotalOutputTokens() }
  await receiveResponse([...fixtureEvents(), terminal('max_tokens'), { type: 'message_stop' }], false, true)
  expect(getTotalInputTokens() - before.input).toBe(7)
  expect(getTotalOutputTokens() - before.output).toBe(5)
})

test('review: streaming and non-streaming fallback bill their own cumulative usage once', async () => {
  const { getTotalInputTokens, getTotalOutputTokens } = await import('../../bootstrap/state.js')
  const before = { input: getTotalInputTokens(), output: getTotalOutputTokens() }
  useFallback = true
  try {
    // A broken stream goes to the fallback; a rejected request would be surfaced instead.
    const messages = await receiveResponse([fixtureEvents()[0], terminal(), {
      type: 'error', error: { type: 'stream_error', message: 'fixture stream error' },
    }], true)
    expect(JSON.stringify(messages)).toContain('fallback')
    expect(messages.at(-1)?.durationMs).toBeGreaterThanOrEqual(0)
    expect(messages.at(-1)?.ttftMs).toBeUndefined()
    expect(messages.at(-1)?.decodeMs).toBeUndefined()
    expect(getTotalInputTokens() - before.input).toBe(18)
    expect(getTotalOutputTokens() - before.output).toBe(18)
  } finally {
    useFallback = false
  }
})
