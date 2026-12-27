import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { getSessionId, getTotalOutputTokens } from '../../bootstrap/state.js'
import { resolvePromptCacheKey } from '../../server/proxy/promptCacheKey.js'
import type { AnthropicRequest } from '../../server/proxy/transform/types.js'
import { asAgentId } from '../../types/ids.js'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { enableConfigs } from '../../utils/config.js'
import { createUserMessage } from '../../utils/messages.js'
import { sideQuery } from '../../utils/sideQuery.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { countTokensViaHaikuFallback, countTokensWithAPI } from '../tokenEstimation.js'
import { getAPIMetadata, getAPIRequestIdentity, queryModelWithStreaming } from './claude.js'

const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
const originalMacro = globals.MACRO
const originalEnv = { ...process.env }
const model = 'claude-sonnet-4-6'
const messages = [{ role: 'user' as const, content: 'fixture' }]
const requests: Array<{
  header: string | null
  session?: string
  cache?: string
  device?: string
  stream?: boolean
}> = []
let sandbox: string
let server: ReturnType<typeof Bun.serve>
let nextFailure: 'retry' | 'fallback' | 'empty' | undefined

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'request-identity-'))
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const body = await request.json() as AnthropicRequest
      const user = JSON.parse(body.metadata?.user_id ?? '{}')
      const header = request.headers.get('x-claude-code-session-id')
      requests.push({
        header, session: user.session_id, device: user.device_id,
        cache: resolvePromptCacheKey(body, header),
        stream: body.stream,
      })
      const failure = nextFailure
      nextFailure = undefined
      if (failure === 'empty') {
        return new Response('', { headers: { 'content-type': 'text/event-stream' } })
      }
      if (failure) {
        return Response.json({ type: 'error', error: { type: 'api_error', message: failure } },
          { status: failure === 'fallback' ? 404 : 500, headers: { 'retry-after-ms': '1' } })
      }
      if (request.url.includes('count_tokens')) return Response.json({ input_tokens: 13 })
      const message = {
        id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: 'fixture' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 7, output_tokens: 1 },
      }
      if (!body.stream) return Response.json(message)
      const events = [
        { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'fixture' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: message.usage },
        { type: 'message_stop' },
      ]
      return new Response(events.map(event =>
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, createSandboxedTestEnvironment(sandbox, {
    NODE_ENV: 'production', CLAUDE_CODE_SIMPLE: '1', ANTHROPIC_API_KEY: 'fixture-only',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }, originalEnv))
  globals.MACRO = { BUILD_TIME: '' }
  enableConfigs()
})

afterAll(async () => {
  server?.stop(true)
  if (originalMacro === undefined) delete globals.MACRO
  else globals.MACRO = originalMacro
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  await rm(sandbox, { recursive: true, force: true })
})

async function conversation(requestModel: string, agentId?: string, source: 'sdk' | 'insights' = 'sdk') {
  let received = false
  for await (const event of queryModelWithStreaming({
    messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt([]),
    thinkingConfig: { type: 'disabled' }, tools: [], signal: new AbortController().signal,
    options: {
      model: requestModel, querySource: agentId ? 'agent:custom' : source,
      agentId: agentId ? asAgentId(agentId) : undefined,
      agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false,
      mcpTools: [], enablePromptCaching: false,
      getToolPermissionContext: async () => getEmptyToolPermissionContext(),
    },
  })) {
    if (event.type === 'assistant') received = true
  }
  expect(received).toBe(true)
}

function auxiliary() {
  return sideQuery({ model, messages, querySource: 'permission_explainer', maxRetries: 1 })
}

test('one local session keeps stable model threads and isolates concurrent agents', async () => {
  requests.length = 0
  const root = getSessionId()
  const previousTokens = getTotalOutputTokens()
  const local = JSON.parse(getAPIMetadata().user_id)
  await conversation(model)
  await conversation('claude-opus-4-6')
  await conversation(model + '[1m]')
  await Promise.all([conversation(model, 'a0000000000000001'), conversation(model, 'a0000000000000002')])
  await conversation(model, 'a0000000000000001')
  expect(requests).toHaveLength(6)
  expect(new Set(requests.map(request => request.session)).size).toBe(4)
  expect(requests[0]?.session).toBe(requests[2]?.session)
  expect(requests.slice(3, 5).map(request => request.session)).toContain(requests[5]?.session)
  for (const request of requests) {
    expect(request.header).toBe(request.session)
    expect(request.device).toBe(local.device_id)
  }
  expect(getSessionId()).toBe(root)
  expect(getTotalOutputTokens() - previousTokens).toBe(6)
  expect(JSON.parse(getAPIMetadata().user_id).session_id).toBe(root)
})

test('auxiliary retries reuse their own identity and counters stay separate', async () => {
  requests.length = 0
  nextFailure = 'retry'
  await auxiliary()
  await Promise.all([auxiliary(), auxiliary()])
  expect(await countTokensViaHaikuFallback(messages, [])).toBe(7)
  expect(await countTokensWithAPI('fixture')).toBe(13)
  expect(requests).toHaveLength(6)
  expect(requests[0]?.header).toBe(requests[1]?.header)
  expect(new Set(requests.map(request => request.header)).size).toBe(5)
  for (const request of requests.slice(0, 5)) expect(request.session).toBe(request.header)
  expect(requests[5]?.session).toBeUndefined()
  expect(requests.map(request => request.header)).not.toContain(getSessionId())
})

test('stream restart and non-streaming fallback each retain the original request identity', async () => {
  requests.length = 0
  const originalFallback = process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK
  try {
    nextFailure = 'fallback'
    await conversation(model, undefined, 'insights')
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '1'
    nextFailure = 'empty'
    await conversation(model, undefined, 'insights')
    expect(requests.map(request => !!request.stream)).toEqual([true, false, true, true])
    expect(requests[0]?.header).toBe(requests[1]?.header)
    expect(requests[2]?.header).toBe(requests[3]?.header)
    expect(requests[0]?.header).not.toBe(requests[2]?.header)
    for (const request of requests) expect(request.session).toBe(request.header)
  } finally {
    if (originalFallback === undefined) delete process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK
    else process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = originalFallback
  }
}, 15000)

test('official endpoint and native cloud SDK retain the local identity without header overrides', () => {
  const base = process.env.ANTHROPIC_BASE_URL
  try {
    process.env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
    const official = getAPIRequestIdentity(model)
    process.env.ANTHROPIC_BASE_URL = base
    process.env.CLAUDE_CODE_USE_VERTEX = '1'
    const vertex = getAPIRequestIdentity(model)
    for (const identity of [official, vertex]) {
      expect(identity.headers).toEqual({})
      expect(getAPIMetadata(identity)).toEqual(getAPIMetadata())
    }
  } finally {
    process.env.ANTHROPIC_BASE_URL = base
    delete process.env.CLAUDE_CODE_USE_VERTEX
  }
})

test('local proxy keeps trace ownership and gets independent cache identities', async () => {
  requests.length = 0
  const base = process.env.ANTHROPIC_BASE_URL
  try {
    process.env.ANTHROPIC_BASE_URL = base + '/proxy/providers/fixture'
    await conversation(model)
    await auxiliary()
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(request.header).toBe(getSessionId())
      expect(request.cache).toBe(request.session)
    }
    expect(requests[0]?.cache).not.toBe(requests[1]?.cache)
  } finally {
    process.env.ANTHROPIC_BASE_URL = base
  }
})
