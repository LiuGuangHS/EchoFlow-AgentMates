import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { type JSONRPCMessage, PingRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import type { SDKControlRequest, SDKControlResponse } from '../../entrypoints/sdk/controlTypes.js'
import type { McpServerConfigForProcessTransport } from '../../entrypoints/sdk/coreTypes.js'
import { SdkControlClientTransport, SdkControlServerTransport } from '../../services/mcp/SdkControlTransport.js'
import { StructuredIO } from '../structuredIO.js'
import { setCommandLifecycleListener } from '../../utils/commandLifecycle.js'
import { createAssistantMessage } from '../../utils/messages.js'
import { toInternalMessages, toSDKMessages } from '../../utils/messages/mappers.js'
import { Stream } from '../../utils/stream.js'
import {
  clearOAuthTokenCache,
  getClaudeAIOAuthTokens,
} from '../../utils/auth.js'
import {
  clearProxyCache,
  configureGlobalAgents,
  getProxyFetchOptions,
  getProxyUrl,
} from '../../utils/proxy.js'

test('structured input preserves legacy prompts, extensions and delivery identity', async () => {
  const prompt = {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: 'Inspect' }] },
    file_attachments: [{ file_id: 'fixture' }],
    uuid: crypto.randomUUID(),
  } as const
  async function* input() {
    yield JSON.stringify(prompt) + '\n'
    yield JSON.stringify({ type: 'control_request', requestId: 'old', request: { subtype: 'interrupt' } })
  }
  const io = new StructuredIO(input())
  const messages = await Array.fromAsync(io.structuredInput)
  expect(messages).toHaveLength(2)
  expect(messages[0]).toMatchObject({ ...prompt, parent_tool_use_id: null })
  expect(messages[1]).toStrictEqual({
    type: 'control_request', request_id: 'old', request: { subtype: 'interrupt' },
  })
})

test('bridge replay restores old assistant content without manufacturing response metadata', async () => {
  const original = createAssistantMessage({ content: 'Old reply' })
  const previous = {
    ...original,
    message: {
      role: original.message.role,
      model: 'legacy-model',
      content: original.message.content,
      provider_extension: { trace: 'kept' },
    },
  }
  const [wire] = toSDKMessages([previous])
  async function* input() {
    yield JSON.stringify(wire) + '\n'
  }
  const [replay] = await Array.fromAsync(new StructuredIO(input()).structuredInput)
  expect(replay?.type).toBe('assistant')
  if (replay?.type !== 'assistant') throw Error('Missing history')
  expect(replay.message).toStrictEqual(previous.message)
  expect(toInternalMessages([replay])).toMatchObject([
    { type: 'assistant', uuid: previous.uuid, message: previous.message },
  ])
})

test('plain text assistant history becomes a block before the CLI maps its contents', async () => {
  const reply = createAssistantMessage({ content: 'Old reply' })
  const previous = {
    type: reply.type,
    uuid: reply.uuid,
    session_id: 'session',
    message: { role: reply.message.role, content: 'Old reply', provider_hint: 1 },
  }
  async function* input() {
    yield JSON.stringify(previous) + '\n'
  }
  const messages = await Array.fromAsync(new StructuredIO(input()).structuredInput)
  expect(messages).toStrictEqual([{
    ...previous,
    parent_tool_use_id: null,
    message: { ...previous.message, content: reply.message.content },
  }])
})

test('replay keeps output-only usage and its provider details from older transcripts', async () => {
  const reply = createAssistantMessage({ content: 'Previous answer' })
  const [frame] = toSDKMessages([reply])
  const usage = { output_tokens: 7, speed: 'fast', provider_count: 3 }
  async function* input() {
    yield JSON.stringify({ ...frame, message: { ...reply.message, usage } }) + '\n'
  }
  const [replay] = await Array.fromAsync(new StructuredIO(input()).structuredInput)
  if (replay?.type !== 'assistant') throw Error('Missing reply with partial usage')
  expect(replay.message.usage).toMatchObject({ ...usage, input_tokens: 0 })
})

test('legacy null hooks and model resets reach the CLI with their original fields', async () => {
  const frames = [
    { type: 'control_request', request_id: 'init', request: { subtype: 'initialize', hooks: null } },
    { type: 'control_request', request_id: 'reset', request: { subtype: 'set_model', model: null, extension: 1 } },
  ] satisfies (SDKControlRequest & { request: { extension?: number } })[]
  async function* input() {
    for (const frame of frames) yield JSON.stringify(frame) + '\n'
  }
  const io = new StructuredIO(input())
  expect(await Array.fromAsync(io.structuredInput)).toStrictEqual(frames)
  io.outbound.done()
  expect(await Array.fromAsync(io.outbound)).toEqual([])
})

test('a locally rejected control completes its delivery once and leaves forwarded requests to the command loop', async () => {
  const events: string[][] = []
  const bad = {
    type: 'control_request', uuid: 'delivery-1', request_id: 'bad',
    request: { subtype: 'set_model', model: 42 },
  }
  const uncorrelated = {
    type: 'control_request', uuid: 'no-request-id', request: { subtype: 'interrupt' },
  }
  const valid = {
    type: 'control_request', uuid: 'delivery-2', request_id: 'ok',
    request: { subtype: 'interrupt' },
  } satisfies SDKControlRequest
  async function* input() {
    for (const frame of [bad, uncorrelated, valid]) yield JSON.stringify(frame) + '\n'
  }
  setCommandLifecycleListener((uuid, state) => events.push([uuid, state]))
  try {
    const io = new StructuredIO(input())
    expect(await Array.fromAsync(io.structuredInput)).toEqual([valid])
    io.outbound.done()
    expect(await Array.fromAsync(io.outbound)).toMatchObject([
      { response: { subtype: 'error', request_id: 'bad' } },
    ])
    expect(events).toEqual([['delivery-1', 'completed'], ['no-request-id', 'completed']])
  } finally {
    setCommandLifecycleListener(null)
  }
})

test('stream-json accepts legacy WebSocket servers and rejects invalid or host-only configurations', async () => {
  const request = {
    subtype: 'mcp_set_servers',
    servers: {
      socket: { type: 'ws', url: 'ws://127.0.0.1:1/mcp' },
      secure: { type: 'ws', url: 'wss://fixture.invalid/mcp', headers: { 'X-Fixture': 'one' } },
      local: { command: 'fixture' },
      embedded: { type: 'sdk', name: 'embedded' },
    },
  } satisfies SDKControlRequest['request']
  const { socket } = request.servers
  const invalid = [
    { type: 'ws' },
    { ...socket, url: 'https://fixture.invalid/mcp' },
    { ...socket, url: 'ws://' },
    { ...socket, url: 'wss://fixture.invalid/mcp#fragment' },
    { ...socket, headers: { 'X-Fixture': 1 } },
    { ...socket, headersHelper: 'fixture' },
    { ...socket, pluginSource: 'fixture' },
    { ...socket, type: 'ws-ide', ideName: 'fixture' },
    { type: 'sse-ide', url: 'https://fixture.invalid', ideName: 'fixture' },
    { type: 'claudeai-proxy', url: 'https://fixture.invalid', id: 'fixture' },
  ]
  async function* input() {
    for (const [index, config] of invalid.entries()) {
      yield JSON.stringify({
        type: 'control_request', request_id: `bad-${index}`,
        request: { ...request, servers: { socket, invalid: config } },
      }) + '\n'
    }
    yield JSON.stringify({ type: 'control_request', requestId: 'legacy', request }) + '\n'
  }
  const io = new StructuredIO(input())
  const messages = await Array.fromAsync(io.structuredInput)
  io.outbound.done()
  expect(messages).toStrictEqual([{ type: 'control_request', request_id: 'legacy', request }])
  expect(await Array.fromAsync(io.outbound)).toStrictEqual(invalid.map<SDKControlResponse>((_, index) => ({
    type: 'control_response',
    response: { subtype: 'error', request_id: `bad-${index}`, error: 'Invalid control request' },
  })))

  const { filterMcpServersByPolicy } = await import('../../services/mcp/config.js')
  const settings = await import('../../utils/settings/settings.js')
  using policy = spyOn(settings, 'getInitialSettings').mockReturnValue({
    allowedMcpServers: [{ serverUrl: 'ws://127.0.0.1:*/*' }, { serverUrl: 'wss://fixture.invalid/*' }],
    deniedMcpServers: [{ serverUrl: socket.url }],
  })
  using source = spyOn(settings, 'getSettingsForSource').mockReturnValue(null)
  const { secure, embedded } = request.servers
  expect(filterMcpServersByPolicy<McpServerConfigForProcessTransport>(request.servers)).toEqual({
    allowed: { secure, embedded },
    blocked: ['socket', 'local'],
  })
})

test('malformed MCP notifications do not reach the client or block the next request', async () => {
  const frame = {
    type: 'control_request', request_id: 'bad',
    request: { subtype: 'mcp_message', server_name: 'docs', message: { method: 123 } },
  }
  const next = {
    type: 'control_request', request_id: 'future', request: { subtype: 'new_command', details: 2 },
  } as const
  async function* input() {
    yield JSON.stringify(frame) + '\n' + JSON.stringify(next) + '\n'
  }
  const io = new StructuredIO(input())
  const messages = await Array.fromAsync(io.structuredInput)
  io.outbound.done()
  expect(messages).toHaveLength(1)
  expect(messages[0]).toMatchObject(next)
  expect((await io.outbound.next()).value).toMatchObject({
    type: 'control_response', response: { subtype: 'error', request_id: 'bad' },
  })
})

test('invalid input-only controls cannot fall back to future command handling', async () => {
  async function* input() {
    for (const request of [
      { subtype: 'end_session', reason: 1 },
      { subtype: 'set_proactive', enabled: 'false' },
      { subtype: 'set_proactive', enabled: false },
    ]) {
      yield JSON.stringify({ type: 'control_request', request_id: request.subtype, request }) + '\n'
    }
  }
  const io = new StructuredIO(input())
  const messages = await Array.fromAsync(io.structuredInput)
  io.outbound.done()
  expect(messages).toEqual([{
    type: 'control_request', request_id: 'set_proactive',
    request: { subtype: 'set_proactive', enabled: false },
  }])
  expect(await Array.fromAsync(io.outbound)).toMatchObject([
    { response: { subtype: 'error', request_id: 'end_session' } },
    { response: { subtype: 'error', request_id: 'set_proactive' } },
  ])
})

const controlAcks = [undefined, {}, { mcp_response: {} }]

for (const ack of controlAcks) {
  test(`SDK control transport accepts ${JSON.stringify(ack)} for initialization and reverse ping replies`, async () => {
    await checkSdkInitialization(ack)
  })
}

test('SDK control transport delivers a server event during initialization and still correlates ping', async () => {
  await checkSdkInitialization('event')
})

async function checkSdkInitialization(ack: 'event' | Record<string, unknown> | undefined) {
  const input = new Stream<string>()
  const io = new StructuredIO(input)
  const client = new Client({ name: 'fixture-cli', version: '1' })
  const server = new Server(
    { name: 'fixture-sdk', version: '1' },
    { capabilities: { tools: { listChanged: true } } },
  )
  const transport = new SdkControlClientTransport('docs', (name, message) =>
    io.sendMcpMessage(name, message),
  )
  const errors: Error[] = []
  const received: string[] = []
  client.onerror = error => errors.push(error)
  server.onerror = error => errors.push(error)
  client.fallbackNotificationHandler = async message => { received.push(message.method) }

  // The handshake and ping are sequential, with one outstanding control at a time.
  const methods: string[] = []
  const reverseReplies: string[] = []
  let requestId: string
  function reply(response?: Record<string, unknown>) {
    input.enqueue(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response },
    }) + '\n')
  }
  const host = new SdkControlServerTransport(message => {
    if ('method' in message && 'id' in message) transport.onmessage?.(message)
    else reply({ mcp_response: message })
  })
  server.oninitialized = () => ack === 'event' ? server.sendToolListChanged() : reply(ack)
  await server.connect(host)
  const reading = Array.fromAsync(io.structuredInput)
  const forwarding = (async () => {
    for await (const frame of io.outbound) {
      if (frame.type !== 'control_request' || frame.request.subtype !== 'mcp_message') {
        throw Error('Expected MCP control request')
      }
      const { server_name, message } = frame.request
      if (server_name !== 'docs') throw Error('Unexpected SDK route')
      requestId = frame.request_id
      if ('method' in message) {
        methods.push(message.method)
      } else {
        reverseReplies.push('result' in message ? 'result' : 'error')
        reply(ack === 'event' ? undefined : ack)
      }
      host.onmessage?.(message)
    }
  })()
  try {
    await client.connect(transport, { timeout: 2_000 })
    expect(await server.ping()).toEqual({})
    client.setRequestHandler(PingRequestSchema, () => {
      throw new Error('fixture ping rejected')
    })
    await expect(server.ping()).rejects.toThrow('fixture ping rejected')
    expect(await client.ping({ timeout: 2_000 })).toEqual({})
    expect(methods).toEqual(['initialize', 'notifications/initialized', 'ping'])
    expect(reverseReplies).toEqual(['result', 'error'])
    expect(received).toEqual(ack === 'event' ? ['notifications/tools/list_changed'] : [])
    expect(errors).toEqual([])
  } finally {
    input.done()
    io.outbound.done()
    await Promise.all([reading, forwarding, client.close(), server.close()])
  }
}

test('SDK control transport rejects an acknowledgement-only callback for a request with ID zero', async () => {
  const transport = new SdkControlClientTransport('docs', async () => undefined)
  await transport.start()
  try {
    await expect(transport.send({ jsonrpc: '2.0', method: 'ping', id: 0 })).rejects.toThrow('Missing MCP response')
  } finally {
    await transport.close()
  }
})

test('cancelling MCP discovery retires just its pending control request', async () => {
  const input = new Stream<string>()
  const io = new StructuredIO(input)
  const reading = Array.fromAsync(io.structuredInput)
  const controller = new AbortController()
  const rpc = { jsonrpc: '2.0', id: 0, method: 'tools/list' } as const
  const pending = io.sendMcpMessage('docs', rpc, controller.signal)
  try {
    const frame = await io.outbound.next()
    if (frame.done === true || frame.value.type !== 'control_request') throw Error('Missing MCP request')
    controller.abort()
    const responses = Promise.allSettled([pending, io.sendMcpMessage('docs', rpc)])
    const cancelled = await io.outbound.next()
    expect(cancelled.value).toEqual({ type: 'control_cancel_request', request_id: frame.value.request_id })
    const next = await io.outbound.next()
    if (next.done === true || next.value.type !== 'control_request') throw Error('Missing replacement request')
    for (const request of [frame.value, next.value]) {
      input.enqueue(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: request.request_id, response: {
          mcp_response: { jsonrpc: '2.0', id: 0, result: { current: request === next.value } },
        } },
      }) + '\n')
    }
    input.done()
    await reading
    expect(await responses).toMatchObject([
      { status: 'rejected', reason: { name: 'AbortError' } },
      { status: 'fulfilled', value: { result: { current: true } } },
    ])
  } finally {
    input.done()
    io.outbound.done()
    await reading
  }
})

test('MCP acknowledgements cover notifications and replies, while requests require a matching result or error', async () => {
  const input = new Stream<string>()
  const io = new StructuredIO(input)
  const reading = Array.fromAsync(io.structuredInput)
  const notification = { jsonrpc: '2.0', method: 'notifications/initialized' } satisfies JSONRPCMessage
  const request = { jsonrpc: '2.0', method: 'ping', id: 0 } satisfies JSONRPCMessage
  const result = { jsonrpc: '2.0', id: 0, result: {} } satisfies JSONRPCMessage
  const error = { jsonrpc: '2.0', id: 0, error: { code: -32603, message: 'fixture' } } satisfies JSONRPCMessage
  async function exchange(message: JSONRPCMessage, response: unknown) {
    const pending = io.sendMcpMessage('docs', message)
    const frame = await io.outbound.next()
    if (frame.done === true || frame.value.type !== 'control_request') throw Error('Missing MCP request')
    input.enqueue(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: frame.value.request_id, response },
    }) + '\n')
    return pending
  }
  try {
    for (const ack of controlAcks) {
      await expect(exchange(request, ack)).rejects.toThrow()
      await expect(exchange(result, ack)).resolves.toBeUndefined()
      await expect(exchange(error, ack)).resolves.toBeUndefined()
    }
    for (const invalid of [
      null, { unexpected: true }, { mcp_response: null }, { mcp_response: [] },
      { mcp_response: { jsonrpc: '1.0' } }, { mcp_response: {}, extra: true },
    ]) {
      await expect(exchange(notification, invalid)).rejects.toThrow()
      await expect(exchange(result, invalid)).rejects.toThrow()
      await expect(exchange(error, invalid)).rejects.toThrow()
    }
    for (const invalid of [notification, request, { jsonrpc: '2.0', id: '0', result: {} }]) {
      await expect(exchange(request, { mcp_response: invalid })).rejects.toThrow()
    }
    await expect(exchange(request, { mcp_response: error })).resolves.toEqual(error)
  } finally {
    input.done()
    io.outbound.done()
    await reading
  }
})

test('MCP responses correlate legacy IDs and reject bad envelopes and payloads independently', async () => {
  const input = new Stream<string>()
  const io = new StructuredIO(input)
  const rpc = { jsonrpc: '2.0', id: 3, result: { tools: [] } } as const
  const replies = [null, { mcp_response: { jsonrpc: '1.0' } }, { mcp_response: rpc }]
  const results = Promise.allSettled(replies.map((_, index) =>
    io.sendMcpMessage('docs', { jsonrpc: '2.0', id: index + 1, method: 'tools/list' }),
  ))
  for (const response of replies) {
    const next = await io.outbound.next()
    if (next.done === true || next.value.type !== 'control_request') throw Error('Missing MCP request')
    input.enqueue(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', requestId: next.value.request_id, response },
    }) + '\n')
  }
  input.done()
  await Array.fromAsync(io.structuredInput)
  const [envelope, payload, valid] = await results
  expect(envelope.status).toBe('rejected')
  if (envelope.status === 'rejected') {
    expect(envelope.reason).toEqual(new Error('Invalid control response'))
  }
  expect(payload.status).toBe('rejected')
  expect(valid).toEqual({ status: 'fulfilled', value: rpc })
})

describe('StructuredIO environment updates', () => {
  const originalOAuthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN
  const originalEnv = Object.fromEntries(
    [
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_CODE_ENTRYPOINT',
      'CLAUDE_CODE_ACCOUNT_UUID',
      'ECHOFLOW_CLAUDE_OAUTH_GRANT_ID',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'http_proxy',
      'https_proxy',
      'ALL_PROXY',
      'all_proxy',
      'NO_PROXY',
      'no_proxy',
    ].map(key => [key, process.env[key]]),
  )

  afterEach(() => {
    if (originalOAuthToken === undefined) {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    } else {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = originalOAuthToken
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    clearProxyCache()
    configureGlobalAgents()
    clearOAuthTokenCache()
  })

  test('keeps the storage root and its environment together until restart', async () => {
    const root = process.env.CLAUDE_CONFIG_DIR ?? '/fixture/root'
    process.env.CLAUDE_CONFIG_DIR = root
    process.env.CLAUDE_CODE_ENTRYPOINT = 'original'
    async function* input(directory: string) {
      yield JSON.stringify({
        type: 'update_environment_variables',
        variables: { CLAUDE_CODE_ENTRYPOINT: 'updated', CLAUDE_CONFIG_DIR: directory },
      }) + '\n'
    }

    for (const directory of [root + '-other', '']) {
      await Array.fromAsync(new StructuredIO(input(directory)).structuredInput)
      expect(process.env.CLAUDE_CONFIG_DIR).toBe(root)
      expect(process.env.CLAUDE_CODE_ENTRYPOINT).toBe('original')
    }
    await Array.fromAsync(new StructuredIO(input(root)).structuredInput)
    expect(process.env.CLAUDE_CODE_ENTRYPOINT).toBe('updated')
  })

  test('a bound desktop OAuth token cannot inherit the previous identity from an incomplete update', async () => {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'original'
    process.env.CLAUDE_CODE_ACCOUNT_UUID = 'account'
    process.env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID = 'grant'
    clearOAuthTokenCache()
    async function* input() {
      for (const variables of [
        { CLAUDE_CODE_OAUTH_TOKEN: 'unbound' },
        { CLAUDE_CODE_ACCOUNT_UUID: 'another-account' },
        { ECHOFLOW_CLAUDE_OAUTH_GRANT_ID: 'other', CLAUDE_CODE_OAUTH_TOKEN: 'another', CLAUDE_CODE_ACCOUNT_UUID: 'account' },
      ]) yield JSON.stringify({ type: 'update_environment_variables', variables }) + '\n'
    }
    expect(await Array.fromAsync(new StructuredIO(input()).structuredInput)).toEqual([])
    expect(getClaudeAIOAuthTokens()?.accessToken).toBe('original')
    expect(process.env.CLAUDE_CODE_ACCOUNT_UUID).toBe('account')
    expect(process.env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID).toBe('grant')
  })

  test('clears OAuth token cache when CLAUDE_CODE_OAUTH_TOKEN changes at runtime', async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'stale-env-token'
    clearOAuthTokenCache()
    expect(getClaudeAIOAuthTokens()?.accessToken).toBe('stale-env-token')

    async function* input() {
      yield `${JSON.stringify({
        type: 'update_environment_variables',
        variables: { CLAUDE_CODE_OAUTH_TOKEN: 'fresh-env-token' },
      })}\n`
    }

    const io = new StructuredIO(input())
    for await (const _message of io.structuredInput) {
      // update_environment_variables messages are consumed internally.
    }

    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('fresh-env-token')
    expect(getClaudeAIOAuthTokens()?.accessToken).toBe('fresh-env-token')
  })

  test('reconfigures request routing when proxy variables change at runtime', async () => {
    const proxyUrl = 'http://127.0.0.1:17890'
    async function* input() {
      yield `${JSON.stringify({
        type: 'update_environment_variables',
        variables: {
          HTTP_PROXY: proxyUrl,
          HTTPS_PROXY: proxyUrl,
          http_proxy: proxyUrl,
          https_proxy: proxyUrl,
          ALL_PROXY: proxyUrl,
          all_proxy: proxyUrl,
          NO_PROXY: 'localhost,127.0.0.1,::1',
          no_proxy: 'localhost,127.0.0.1,::1',
        },
      })}\n`
    }

    const io = new StructuredIO(input())
    for await (const _message of io.structuredInput) {
      // update_environment_variables messages are consumed internally.
    }

    expect(getProxyUrl()).toBe(proxyUrl)
    expect(getProxyFetchOptions({ targetUrl: 'https://api.openai.com' }).proxy).toBe(proxyUrl)
    expect(getProxyFetchOptions({ targetUrl: 'http://127.0.0.1:3456' }).proxy).toBeUndefined()
  })
})
