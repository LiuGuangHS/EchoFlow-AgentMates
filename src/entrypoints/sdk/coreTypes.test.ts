import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { MessageParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { feature } from 'bun:bundle'
import { expect, expectTypeOf, test } from 'bun:test'
import type { UUID } from 'node:crypto'
import type { z } from 'zod/v4'
import { makeResultMessage } from '../../bridge/bridgeMessaging.js'
import { extractInboundMessageFields } from '../../bridge/inboundMessages.js'
import { convertSDKMessage, getResultText } from '../../remote/sdkMessageAdapter.js'
import { parseSessionInfoFromLite } from '../../utils/listSessionsImpl.js'
import {
  EXIT_REASONS,
  HOOK_EVENTS,
  type ExitReason,
  type HookEvent,
  type HookInput,
  type ListSessionsOptions,
  type McpServerStatus,
  type ModelUsage,
  type NonNullableUsage,
  type PermissionResult,
  type PreCompactHookInput,
  type SDKAssistantMessage,
  type SDKCompactBoundaryMessage,
  type SDKPartialAssistantMessage,
  type SDKResultMessage,
  type SDKResultSuccess,
  type SDKSessionInfo,
  type SDKSystemMessage,
  type SDKUserMessageReplay,
} from '../agentSdkTypes.js'
import { StdinMessageSchema, StdoutMessageSchema } from './controlSchemas.js'
import { isSDKMessage, isStdinMessage } from './controlTypes.js'
import {
  ExitReasonSchema,
  HookEventSchema,
  HookInputSchema,
  McpServerConfigForProcessTransportSchema,
  McpServerStatusSchema,
  PermissionResultSchema,
  SDKMessageSchema,
  SDKResultErrorSchema,
  SDKResultSuccessSchema,
  SDKSessionInfoSchema,
  type SDKUserMessageSchema,
} from './coreSchemas.js'

test('public hook events and exit reasons are accepted by the SDK validators', () => {
  const events: readonly HookEvent[] = HOOK_EVENTS
  const reasons: readonly ExitReason[] = EXIT_REASONS
  expect(events).toContain('SessionEnd')
  expect(reasons).toContain('logout')
  expect(HookEventSchema().options).toEqual([...events])
  expect(ExitReasonSchema().options).toEqual([...reasons])
  expect(HookEventSchema().safeParse('unknown-hook').success).toBe(false)
  expect(ExitReasonSchema().safeParse('unknown-exit').success).toBe(false)
})

test('SDK session metadata preserves fields extracted from a local transcript', () => {
  const options: ListSessionsOptions = { dir: '/fixture', includeWorktrees: false }
  const head = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: 'Describe this project' },
    timestamp: '2026-01-02T03:04:05.000Z',
    gitBranch: 'main',
    cwd: options.dir,
  })
  const tail = [
    head,
    JSON.stringify({ type: 'custom-title', customTitle: 'Project notes' }),
    JSON.stringify({ type: 'tag', tag: 'notes' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', input: { tag: 'v2' } }] } }),
  ].join('\n')
  const session: SDKSessionInfo | null = parseSessionInfoFromLite('00000000-0000-4000-8000-000000000001', {
    head, tail, mtime: 1767323046000, size: Buffer.byteLength(tail),
  })
  if (!session) throw new Error('Missing session metadata for the fixture transcript')
  expect(session).toMatchObject({
    summary: 'Project notes',
    tag: 'notes',
    firstPrompt: 'Describe this project',
    gitBranch: 'main',
    cwd: options.dir,
    createdAt: Date.parse('2026-01-02T03:04:05.000Z'),
  })
  expect(SDKSessionInfoSchema().parse(session)).toEqual(session)
  expect(SDKSessionInfoSchema().safeParse({ ...session, sessionId: undefined }).success).toBe(false)
})

test('a transcript with only a tag has no SDK session summary', () => {
  const tag = JSON.stringify({ type: 'tag', tag: 'notes' })
  const session = parseSessionInfoFromLite('00000000-0000-4000-8000-000000000001', {
    head: tag, tail: tag, mtime: 1767323046000, size: Buffer.byteLength(tag),
  })
  expect(session).toBeNull()
})

test('SDK results preserve per-model usage and cost on success and failure', () => {
  const usage: ModelUsage = {
    inputTokens: 12,
    outputTokens: 5,
    cacheReadInputTokens: 3,
    cacheCreationInputTokens: 2,
    webSearchRequests: 1,
    costUSD: 0.012,
    contextWindow: 200000,
    maxOutputTokens: 8192,
  }
  for (const result of [SDKResultSuccessSchema(), SDKResultErrorSchema()]) {
    const schema = result.shape.modelUsage
    const parsed = schema.parse({ fixture: usage })
    expectTypeOf(parsed).toEqualTypeOf<Record<string, ModelUsage>>()
    expect(parsed).toEqual({ fixture: usage })
    expect(schema.safeParse({ fixture: { ...usage, costUSD: '0.012' } }).success).toBe(false)
  }
})

test('PreCompact distinguishes null instructions from a missing field', () => {
  const missing = {
    hook_event_name: 'PreCompact',
    session_id: 'session',
    transcript_path: 'session.jsonl',
    cwd: '/project',
    agent_id: 'child',
    trigger: 'manual',
  } as const
  const input = { ...missing, custom_instructions: null } satisfies PreCompactHookInput
  expectTypeOf<HookInput['hook_event_name']>().toEqualTypeOf<HookEvent>()
  expect(HookInputSchema().parse(input)).toEqual(input)
  expectTypeOf<typeof missing>().not.toExtend<HookInput>()
  expect(HookInputSchema().safeParse(missing).success).toBe(false)
})

test('denial decisions require a reason', () => {
  const missing = { behavior: 'deny', toolUseID: 'read-1' } as const
  const denial = { ...missing, message: 'Outside project' } satisfies PermissionResult
  expect(PermissionResultSchema().parse(denial)).toEqual(denial)
  expectTypeOf<typeof missing>().not.toExtend<PermissionResult>()
  expect(PermissionResultSchema().safeParse(missing).success).toBe(false)
})

test('proxy configuration is valid in MCP status and rejected as process input', () => {
  const config = { type: 'claudeai-proxy', url: 'https://fixture.invalid', id: 'remote' } as const
  const status: McpServerStatus = { name: 'docs', status: 'needs-auth', config }
  expect(McpServerStatusSchema().parse(status)).toEqual(status)
  expect(McpServerConfigForProcessTransportSchema().safeParse(config).success).toBe(false)
})

test('prompt validation checks the role and image data used by the CLI and preserves provider blocks', () => {
  const prompt = {
    type: 'user', parent_tool_use_id: null,
    message: { role: 'user', content: [
      { type: 'image', source: { type: 'base64', data: 'YWJj', mediaType: 'image/png' } },
      { type: 'image', source: { type: 'url', url: 'https://fixture.invalid/image' } },
      { type: 'image', source: { type: 'file', file_id: 'fixture' } },
      { type: 'future_block', source: 7, provider_field: true },
    ] },
  } satisfies z.input<ReturnType<typeof SDKUserMessageSchema>>
  for (const schema of [StdinMessageSchema(), SDKMessageSchema()]) {
    expect(schema.parse(prompt)).toStrictEqual(prompt)
    expect(schema.safeParse({ ...prompt, message: { role: 'assistant', content: 'wrong' } }).success).toBe(false)
    for (const source of [
      undefined, null, {}, { type: 'base64' }, { type: 'base64', data: 1 },
      { type: 'base64', data: 'YWJj', media_type: 1 }, { type: 'url', url: false },
    ]) {
      const message = { role: 'user', content: [{ type: 'image', source }] }
      expect(schema.safeParse({ ...prompt, message }).success).toBe(false)
    }
  }
})

test('wire validation leaves external payloads opaque and history metadata optional', () => {
  const frame: unknown = {
    type: 'assistant', parent_tool_use_id: null, session_id: 'history', uuid: 'old',
    message: { role: 'assistant', content: [{ type: 'provider_extension' }] },
  }
  if (!isSDKMessage(frame) || frame.type !== 'assistant') throw Error('Missing replay')
  expectTypeOf(frame.message).toEqualTypeOf<unknown>()
  expectTypeOf<Pick<SDKAssistantMessage['message'], 'role' | 'content'>>()
    .toExtend<SDKAssistantMessage['message']>()
  const prompt: unknown = { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: 'prompt' } }
  if (!isStdinMessage(prompt) || prompt.type !== 'user') throw Error('Missing prompt')
  expectTypeOf(prompt.message).toEqualTypeOf<unknown>()
})

test('remote streaming preserves text deltas and requires explicit parent identity', () => {
  const uuid = '00000000-0000-4000-8000-000000000001'
  const missing = {
    type: 'stream_event',
    session_id: 'session',
    uuid,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
  } as const
  const frame = { ...missing, parent_tool_use_id: 'parent' } satisfies SDKPartialAssistantMessage
  expectTypeOf<typeof missing>().not.toExtend<SDKPartialAssistantMessage>()
  expect(SDKMessageSchema().safeParse(missing).success).toBe(false)
  expectTypeOf<SDKPartialAssistantMessage['event']>().toEqualTypeOf<BetaRawMessageStreamEvent>()
  expect(SDKMessageSchema().parse(frame)).toEqual(frame)
  expect(convertSDKMessage(frame)).toEqual({
    type: 'stream_event',
    event: { type: 'stream_event', event: frame.event },
  })
})

test('remote compaction keeps all three segment anchors', () => {
  const uuid = '00000000-0000-4000-8000-000000000001'
  type Segment = NonNullable<SDKCompactBoundaryMessage['compact_metadata']['preserved_segment']>
  expectTypeOf<Segment['anchor_uuid']>().toEqualTypeOf<UUID>()
  const segment: Segment = {
    head_uuid: '00000000-0000-4000-8000-000000000002',
    anchor_uuid: uuid,
    tail_uuid: '00000000-0000-4000-8000-000000000003',
  }
  const boundary: SDKCompactBoundaryMessage = {
    type: 'system',
    subtype: 'compact_boundary',
    session_id: 'session',
    uuid,
    compact_metadata: { trigger: 'auto', pre_tokens: 120, preserved_segment: segment },
  }
  expect(SDKMessageSchema().parse(boundary)).toEqual(boundary)
  expect(convertSDKMessage(boundary)).toMatchObject({
    type: 'message',
    message: {
      compactMetadata: {
        trigger: 'auto',
        preTokens: 120,
        preservedSegment: {
          headUuid: segment.head_uuid,
          anchorUuid: uuid,
          tailUuid: segment.tail_uuid,
        },
      },
    },
  })
})

test('bridge results keep normalized usage and error results never yield success text', () => {
  const success: SDKResultSuccess = makeResultMessage('session')
  expect(SDKMessageSchema().parse(success)).toEqual(success)
  expectTypeOf<SDKResultMessage['usage']>().toEqualTypeOf<NonNullableUsage>()
  expect(success.usage.server_tool_use.web_search_requests).toBe(0)
  const { stop_reason, ...withoutStopReason } = success
  expect(stop_reason).toBeNull()
  expectTypeOf<typeof withoutStopReason>().not.toExtend<SDKResultSuccess>()
  expect(SDKMessageSchema().safeParse(withoutStopReason).success).toBe(false)
  const { result, ...envelope } = success
  expect(result).toBe('')
  expect(getResultText({ ...success, result: 'done' })).toBe('done')
  const missing = { ...envelope, subtype: 'error_max_turns', is_error: true } as const
  const failure = { ...missing, errors: ['Turn limit'] } satisfies SDKResultMessage
  expect(SDKMessageSchema().parse(failure)).toEqual(failure)
  expect(getResultText(failure)).toBeNull()
  expectTypeOf<typeof missing>().not.toExtend<SDKResultMessage>()
  expect(SDKMessageSchema().safeParse(missing).success).toBe(false)
})

test('scheduled user replays preserve their delivery identity and task metadata', () => {
  const replay: SDKUserMessageReplay = {
    type: 'user',
    isReplay: true,
    parent_tool_use_id: null,
    message: { role: 'user', content: 'Check docs' },
    session_id: 'session',
    uuid: '00000000-0000-4000-8000-000000000004',
    scheduledTask: {
      taskId: 'docs', runId: 'run-1', taskName: 'Review', scheduledFor: '2026-01-01T00:00:00Z',
    },
  }
  expectTypeOf<SDKUserMessageReplay['isReplay']>().toEqualTypeOf<true>()
  expectTypeOf<SDKUserMessageReplay['message']>().toEqualTypeOf<MessageParam>()
  expectTypeOf<SDKUserMessageReplay['uuid']>().toEqualTypeOf<UUID>()
  expectTypeOf<SDKUserMessageReplay['sourceToolAssistantUUID']>().toEqualTypeOf<UUID | undefined>()
  expectTypeOf<Omit<SDKUserMessageReplay, 'uuid'>>().not.toExtend<SDKUserMessageReplay>()
  expectTypeOf<Omit<SDKUserMessageReplay, 'session_id'>>().not.toExtend<SDKUserMessageReplay>()
  expect(SDKMessageSchema().parse(replay)).toStrictEqual(replay)
  expect(extractInboundMessageFields(replay)).toEqual({ content: 'Check docs', uuid: replay.uuid })
})

test('remote initialization preserves both command formats and rejects internal modes', () => {
  const init: SDKSystemMessage = {
    type: 'system',
    subtype: 'init',
    session_id: 'session',
    uuid: '00000000-0000-4000-8000-000000000005',
    cwd: '/project',
    apiKeySource: 'user',
    claude_code_version: 'fixture',
    model: 'local-model',
    permissionMode: 'plan',
    tools: ['Read'],
    mcp_servers: [],
    slash_commands: ['help', { name: 'review', description: 'Review changes', argumentHint: 'file' }],
    output_style: 'default',
    skills: [],
    plugins: [],
  }
  expect(SDKMessageSchema().parse(init)).toEqual(init)
  expect(convertSDKMessage(init)).toMatchObject({
    type: 'message',
    message: { uuid: init.uuid, content: 'Remote session initialized (model: local-model)' },
  })
  const invalid = { ...init, permissionMode: 'auto' } as const
  expectTypeOf<typeof invalid>().not.toExtend<SDKSystemMessage>()
  expect(SDKMessageSchema().safeParse(invalid).success).toBe(false)
  expect(StdoutMessageSchema().safeParse(invalid).success).toBe(feature('TRANSCRIPT_CLASSIFIER') ? true : false)
  expect(StdoutMessageSchema().safeParse({ ...init, permissionMode: 'bubble' }).success).toBe(false)
})
