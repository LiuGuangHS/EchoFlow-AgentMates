import type { MessageParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { ElicitResult, JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { expect, expectTypeOf, test } from 'bun:test'
import { z } from 'zod/v4'
import { createSdkMcpServer, query, unstable_v2_createSession } from '../agentSdkTypes.js'
import type {
  AsyncHookJSONOutput,
  HookJSONOutput,
  McpServerConfigForProcessTransport,
  McpServerStatus,
  McpSetServersResult,
  Options,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKAPIRetryMessage,
  SDKAssistantMessage,
  SDKControlRequest,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
  SDKStatusMessage,
  SDKUserMessage,
  SDKUserMessageReplay,
  SyncHookJSONOutput,
  tool,
} from '../agentSdkTypes.js'
import {
  SDKControlElicitationResponseSchema,
  SDKControlMcpSetServersResponseSchema,
  StdinMessageSchema,
  StdoutMessageSchema,
} from './controlSchemas.js'
import type { StdinMessage, StdoutMessage } from './controlTypes.js'
import {
  AgentMcpServerSpecSchema,
  HookJSONOutputSchema,
  McpServerStatusSchema,
  McpSetServersResultSchema,
  PermissionResultSchema,
  SDKMessageSchema,
} from './coreSchemas.js'

test('public messages distinguish a new prompt, a replay and transport controls', () => {
  const prompt = {
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: 'Review this change' },
  } satisfies SDKUserMessage
  expectTypeOf<SDKUserMessage['message']>().toEqualTypeOf<MessageParam>()
  expectTypeOf<Extract<StdinMessage, { type: 'user' }>>().toEqualTypeOf<SDKUserMessage>()
  expectTypeOf<SDKUserMessageReplay>().not.toExtend<SDKUserMessage>()
  expectTypeOf<Omit<SDKUserMessage, 'parent_tool_use_id'>>().not.toExtend<SDKMessage>()
  expectTypeOf<Omit<SDKUserMessageReplay, 'uuid'>>().not.toExtend<SDKMessage>()
  expectTypeOf<SDKMessage>().toExtend<StdoutMessage>()
  expectTypeOf<Extract<SDKMessage, { type: 'assistant' }>>().toEqualTypeOf<SDKAssistantMessage>()
  expectTypeOf<Extract<SDKMessage, { type: 'stream_event' }>>().toEqualTypeOf<SDKPartialAssistantMessage>()
  expectTypeOf<Extract<SDKMessage, { type: 'result' }>>().toEqualTypeOf<SDKResultMessage>()
  const replay = { ...prompt, isReplay: true, uuid: crypto.randomUUID(), session_id: 'session' } satisfies SDKMessage
  expect(StdinMessageSchema().parse(prompt)).toStrictEqual(prompt)
  for (const schema of [SDKMessageSchema(), StdoutMessageSchema()]) {
    expect(schema.parse(replay)).toStrictEqual(replay)
    expect(schema.safeParse({ ...replay, uuid: undefined }).success).toBe(false)
    expect(schema.safeParse({ ...prompt, parent_tool_use_id: undefined }).success).toBe(false)
    expect(schema.safeParse({ ...prompt, message: { role: 'user', content: [null] } }).success).toBe(false)
    const invalid = { role: 'user', content: [{ type: 'text', text: 42 }] }
    expect(schema.safeParse({ ...prompt, message: invalid }).success).toBe(false)
  }
})

test('SDK and stdout preserve command dispatch and output as distinct messages', () => {
  const marker = {
    type: 'system',
    subtype: 'local_command',
    content: '<command-name>/compact</command-name>',
    uuid: 'current-command',
    session_id: 'session',
  } satisfies SDKMessage
  const output = {
    ...marker, subtype: 'local_command_output', content: 'Compacted', uuid: crypto.randomUUID(),
  } satisfies SDKMessage
  for (const schema of [SDKMessageSchema(), StdoutMessageSchema()]) {
    expect(schema.parse(marker)).toStrictEqual(marker)
    expect(schema.parse(output)).toStrictEqual(output)
    expect(schema.safeParse({ ...marker, content: undefined }).success).toBe(false)
  }
})

test('status can clear compaction but must carry a status and a valid SDK mode', () => {
  const mode: PermissionMode = 'plan'
  const status = {
    type: 'system', subtype: 'status', status: null, permissionMode: mode,
    session_id: 'session', uuid: crypto.randomUUID(),
  } satisfies SDKStatusMessage
  expectTypeOf<Extract<SDKMessage, { subtype: 'status' }>>().toEqualTypeOf<SDKStatusMessage>()
  expectTypeOf<Omit<SDKStatusMessage, 'status'>>().not.toExtend<SDKMessage>()
  expectTypeOf<Omit<SDKAPIRetryMessage, 'error_status'>>().not.toExtend<SDKMessage>()
  expectTypeOf<'auto'>().not.toExtend<PermissionMode>()
  const progress = {
    ...status, status: 'compacting', compact_progress: { output_chars: 512 },
  } satisfies SDKStatusMessage
  for (const schema of [SDKMessageSchema(), StdoutMessageSchema()]) {
    expect(schema.parse(status)).toStrictEqual(status)
    expect(schema.parse(progress)).toStrictEqual(progress)
    expect(schema.safeParse({ ...progress, compact_progress: { output_chars: '512' } }).success).toBe(false)
    expect(schema.safeParse({ ...status, status: undefined }).success).toBe(false)
    expect(schema.safeParse({ ...status, permissionMode: 'bubble' }).success).toBe(false)
  }
  expect(SDKMessageSchema().safeParse({ ...status, permissionMode: 'auto' }).success).toBe(false)
})

test('hook and tool decisions share the SDK permission update contract', () => {
  const update = { type: 'setMode', mode: 'acceptEdits', destination: 'session' } satisfies PermissionUpdate
  const decision = { behavior: 'allow', updatedPermissions: [update] } satisfies PermissionResult
  const hook = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } } satisfies SyncHookJSONOutput
  const pending = { async: true, asyncTimeout: 1200 } satisfies AsyncHookJSONOutput
  expectTypeOf<HookJSONOutput>().toEqualTypeOf<AsyncHookJSONOutput | SyncHookJSONOutput>()
  expectTypeOf<Extract<PermissionUpdate, { type: 'setMode' }>['mode']>().toEqualTypeOf<PermissionMode>()
  expect(PermissionResultSchema().parse(decision)).toStrictEqual(decision)
  expect(HookJSONOutputSchema().parse(hook)).toStrictEqual(hook)
  expect(HookJSONOutputSchema().parse(pending)).toStrictEqual(pending)
  const invalid = { ...decision, updatedPermissions: [{ ...update, mode: 'auto' }] }
  expect(PermissionResultSchema().safeParse(invalid).success).toBe(false)
  expect(HookJSONOutputSchema().safeParse({ hookSpecificOutput: { ...hook.hookSpecificOutput, decision: invalid } }).success).toBe(false)
})

test('MCP controls accept process servers and keep proxy configuration output-only', () => {
  const servers = {
    local: { command: 'fixture' },
    remote: { type: 'http', url: 'https://fixture.invalid', headers: { Accept: 'application/json' } },
    socket: { type: 'ws', url: 'wss://fixture.invalid/mcp', headers: { 'X-Fixture': 'sdk' } },
    embedded: { type: 'sdk', name: 'embedded' },
  } satisfies Record<string, McpServerConfigForProcessTransport>
  expectTypeOf<typeof servers.socket>().toExtend<Parameters<Query['setMcpServers']>[0][string]>()
  const control = {
    type: 'control_request', request_id: 'replace',
    request: { subtype: 'mcp_set_servers', servers },
  } satisfies SDKControlRequest
  expectTypeOf<typeof control>().not.toExtend<SDKMessage>()
  expect(SDKMessageSchema().safeParse(control).success).toBe(false)
  const proxy = { type: 'claudeai-proxy', url: 'https://fixture.invalid', id: 'remote' } as const
  const status = { name: 'remote', status: 'connected', config: proxy } satisfies McpServerStatus
  expectTypeOf<typeof proxy>().not.toExtend<McpServerConfigForProcessTransport>()
  expect(McpServerStatusSchema().parse(status)).toStrictEqual(status)
  expect(McpServerStatusSchema().safeParse({ ...status, config: servers.socket }).success).toBe(false)
  expect(AgentMcpServerSpecSchema().safeParse({ socket: servers.socket }).success).toBe(false)
  for (const schema of [StdinMessageSchema(), StdoutMessageSchema()]) {
    expect(schema.parse(control)).toStrictEqual(control)
    expect(schema.safeParse({ ...control, request: { ...control.request, servers: { proxy } } }).success).toBe(false)
  }
  const result = { added: ['local'], removed: [], errors: { remote: 'offline' } } satisfies McpSetServersResult
  for (const schema of [McpSetServersResultSchema(), SDKControlMcpSetServersResponseSchema()]) {
    expect(schema.parse(result)).toStrictEqual(result)
    expect(schema.safeParse({ ...result, errors: { remote: 503 } }).success).toBe(false)
  }
})

test('MCP control messages carry JSON-RPC notifications on both transports', () => {
  const request = {
    subtype: 'mcp_message',
    server_name: 'docs',
    message: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
  } satisfies SDKControlRequest['request']
  type McpRequest = Extract<SDKControlRequest['request'], { subtype: 'mcp_message' }>
  expectTypeOf<McpRequest['message']>().toEqualTypeOf<JSONRPCMessage>()
  const frame = { type: 'control_request', request_id: 'notify', request } satisfies SDKControlRequest
  for (const schema of [StdinMessageSchema(), StdoutMessageSchema()]) {
    expect(schema.parse(frame)).toStrictEqual(frame)
    expect(schema.safeParse({ ...frame, request: { ...request, message: { method: 1 } } }).success).toBe(false)
  }
})

test('MCP elicitation keeps selected values and accepts a legacy null cancellation', () => {
  const schema = SDKControlElicitationResponseSchema()
  const accepted = { action: 'accept', content: { ids: ['one', 'two'], count: 2 } } satisfies ElicitResult
  expectTypeOf<z.output<typeof schema>>().toExtend<ElicitResult>()
  expect(schema.parse(accepted)).toStrictEqual(accepted)
  expect(schema.parse({ action: 'cancel', content: null }).content).toBeUndefined()
  expect(schema.safeParse({ action: 'accept', content: { nested: {} } }).success).toBe(false)
})

test('the query entrypoint shares the prompt, permission and MCP contracts', () => {
  type Params = Parameters<typeof query>[0]
  expectTypeOf<Params['prompt']>().toEqualTypeOf<string | AsyncIterable<SDKUserMessage>>()
  expectTypeOf<Params['options']>().toEqualTypeOf<Options | undefined>()
  expectTypeOf<ReturnType<typeof query>>().toEqualTypeOf<Query>()
  expectTypeOf<typeof query>().toExtend<(args: { prompt: Params['prompt'], options?: Options }) => Query>()
  expectTypeOf<Query>().toExtend<AsyncIterable<SDKMessage>>()
  expectTypeOf<Parameters<Query['setPermissionMode']>[0]>().toEqualTypeOf<PermissionMode>()
  expectTypeOf<ReturnType<Query['setMcpServers']>>().toEqualTypeOf<Promise<McpSetServersResult>>()
  expectTypeOf<ReturnType<typeof createSdkMcpServer>>().toExtend<McpServerConfigForProcessTransport>()
})

test('declarations preserve the entrypoint errors for unavailable runtime operations', () => {
  expect(() => query({ prompt: 'fixture' })).toThrow('query is not implemented')
  expect(() => createSdkMcpServer({ name: 'fixture' })).toThrow('not implemented')
  expect(() => unstable_v2_createSession({ model: 'fixture' })).toThrow('not implemented')
})

test('SDK tool handlers receive the parsed shape, including transformed values', () => {
  const shape = { count: z.string().transform(value => Number(value)) }
  const parsed = z.object(shape).parse({ count: '2' })
  type Handler = Parameters<typeof tool<typeof shape>>[3]
  const secondShape = { name: z.string() }
  type Tools = Parameters<typeof createSdkMcpServer<[typeof shape, typeof secondShape]>>[0]['tools']
  type Count = ReturnType<typeof tool<typeof shape>>
  type Name = ReturnType<typeof tool<typeof secondShape>>
  expectTypeOf<NonNullable<Tools>>().toEqualTypeOf<[Count, Name]>()
  expectTypeOf<[Name, Count]>().not.toExtend<Tools>()
  expectTypeOf<Parameters<Handler>[0]>().toEqualTypeOf<{ count: number }>()
  expectTypeOf<Parameters<Handler>[0]['count']>().toEqualTypeOf<typeof parsed.count>()
  expectTypeOf<{ count: string }>().not.toExtend<Parameters<Handler>[0]>()
  expect(parsed).toEqual({ count: 2 })
})
