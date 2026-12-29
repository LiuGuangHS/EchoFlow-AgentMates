import { feature } from 'bun:bundle'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { StdoutMessageSchema } from '../../entrypoints/sdk/controlSchemas.js'
import type { StdoutMessage } from '../../entrypoints/sdk/controlTypes.js'
import { createAgentId } from '../../utils/uuid.js'

const runAgentId = createAgentId('stream-reviewer')
let queryMessages: unknown[] = []
let queryStarts = 0

mock.module('../../query.js', () => ({
  query: async function* () {
    queryStarts++
    for (const message of queryMessages) {
      if (message instanceof Error) throw message
      yield message
    }
  },
}))

type RouteOptions =
  | { spawningToolUseId: string; isAsync?: boolean }
  | { querySource: 'workflow_agent' }
  | { streamTargetAgentId: string }
  | { ownerAgentId: string }

function parseAgentFrame(frame: StdoutMessage) {
  const wire = JSON.parse(JSON.stringify(frame))
  const parsed = StdoutMessageSchema().parse(wire)
  expect(parsed).toEqual(wire)
  if (parsed.type !== 'system' || parsed.subtype !== 'agent_run_message') {
    throw new Error('Expected a directed agent frame')
  }
  return parsed
}

describe('runAgent live stream bridge', () => {
  let configDir: string
  let previousConfigDir: string | undefined

  beforeEach(async () => {
    previousConfigDir = process.env.CLAUDE_CONFIG_DIR
    configDir = await mkdtemp(join(tmpdir(), 'agent-stream-test-'))
    process.env.CLAUDE_CONFIG_DIR = configDir
    queryMessages = [
      {
        type: 'stream_event',
        ttftMs: 12,
        event: { type: 'message_start', message: { id: 'agent-message', usage: {} } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'live token' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'thinking', thinking: '' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'thinking_delta', thinking: 'live thought' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 2,
          content_block: {
            type: 'tool_use',
            id: 'tool-call',
            name: 'Read',
            input: {},
          },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{"file_path":"/tmp/a"}' },
        },
      },
      {
        type: 'stream_event',
        event: { type: 'content_block_stop', index: 2 },
      },
      {
        type: 'system',
        subtype: 'streaming_fallback',
        cause: 'stream_retry',
      },
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 2,
        max_retries: 3,
        retry_delay_ms: 50,
        error_status: 503,
        error: 'server_error',
        error_message: 'temporarily unavailable',
        request_id: 'retry-request',
      },
      {
        type: 'assistant',
        uuid: '22222222-2222-4222-8222-222222222222',
        timestamp: '2026-08-11T00:00:00.000Z',
        requestId: 'assistant-request',
        message: {
          role: 'assistant',
          id: 'agent-message',
          content: [{ type: 'tool_use', name: 'Read', id: 'tool-call', input: { file_path: '/tmp/a' } }],
        },
      },
      {
        type: 'user',
        uuid: '11111111-1111-4111-8111-111111111111',
        timestamp: '2026-08-11T00:00:00.000Z',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tool-call',
            content: 'tool output',
            is_error: false,
          }],
        },
      },
    ]
  })

  afterEach(async () => {
    const queue = await import('../../utils/sdkEventQueue.js')
    queue.setAgentRunMessageSink(undefined)
    queue.drainSdkEvents()
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    await rm(configDir, { recursive: true, force: true })
  })

  async function createRun(routeOptions: RouteOptions, abortController = new AbortController()) {
    const [
      { getDefaultAppState },
      { hasPermissionsToUseTool },
      { asSystemPrompt },
      agentModule,
    ] = await Promise.all([
      import('../../state/AppStateStore.js'),
      import('../../utils/permissions/permissions.js'),
      import('../../utils/systemPromptType.js'),
      import('./runAgent.js'),
    ])
    const agentDefinition = {
      agentType: 'stream-reviewer',
      whenToUse: 'Verify streaming',
      rawSystemPrompt: 'Stream.',
      getSystemPrompt: () => 'Stream.',
      source: 'projectSettings',
    } as const
    const context = createToolUseContext({
      ...getDefaultAppState(),
      agentDefinitions: { activeAgents: [agentDefinition], allAgents: [agentDefinition] },
    }, { mainLoopModel: 'sonnet' })

    return agentModule.runAgent({
      agentDefinition,
      promptMessages: [],
      toolUseContext: { ...context, abortController, toolUseId: 'parent-agent-tool' },
      canUseTool: hasPermissionsToUseTool,
      isAsync: 'isAsync' in routeOptions ? routeOptions.isAsync ?? false : false,
      querySource: 'querySource' in routeOptions
        ? routeOptions.querySource
        : 'agent:custom',
      override: {
        userContext: {},
        systemContext: {},
        systemPrompt: asSystemPrompt([]),
        agentId: runAgentId,
      },
      availableTools: [],
      ...('spawningToolUseId' in routeOptions
        ? { spawningToolUseId: routeOptions.spawningToolUseId }
        : {}),
      ...('streamTargetAgentId' in routeOptions
        ? { streamTargetAgentId: routeOptions.streamTargetAgentId }
        : {}),
      ...('ownerAgentId' in routeOptions ? { ownerAgentId: routeOptions.ownerAgentId } : {}),
    })
  }

  test.each([
    ['foreground SubAgent', { spawningToolUseId: 'agent-tool' }],
    ['background Agent', { spawningToolUseId: 'background-tool', isAsync: true }],
    ['workflow Agent', { querySource: 'workflow_agent' }],
    ['teammate Agent', { streamTargetAgentId: 'worker@team' }],
  ] as const)('forwards text, thinking, tool, result, and retry events for %s', async (_kind, routeOptions) => {
    const [print, remoteIoModule, structuredIoModule, teammate] = await Promise.all([
      import('../../cli/print.js'),
      import('../../cli/remoteIO.js'),
      import('../../cli/structuredIO.js'),
      import('../../utils/teammateContext.js'),
    ])
    const remote = new structuredIoModule.StructuredIO((async function* () {})())
    Object.setPrototypeOf(remote, remoteIoModule.RemoteIO.prototype)
    const events: ReturnType<typeof parseAgentFrame>[] = []
    const removeSink = print.bindAgentRunMessageSink(remote)
    const yielded: unknown[] = []
    const consume = async () => {
      for await (const message of await createRun(routeOptions)) {
        yielded.push(message)
      }
    }

    try {
      if ('streamTargetAgentId' in routeOptions) {
        const context = {
          ...teammate.createTeammateContext({
            agentId: routeOptions.streamTargetAgentId,
            agentName: 'worker',
            teamName: 'team',
            planModeRequired: false,
            parentSessionId: 'leader-session',
            abortController: new AbortController(),
          }),
          streamScopeId: 'team-stream-scope',
        }
        await teammate.runWithTeammateContext(context, consume)
      } else {
        await consume()
      }
    } finally {
      removeSink()
    }
    remote.outbound.done()
    for await (const frame of remote.outbound) events.push(parseAgentFrame(frame))

    expect(yielded).toEqual(queryMessages.slice(-2))
    expect(events.map(event => event.event_kind)).toEqual([
      ...queryMessages.map(() => 'message' as const),
      'complete',
    ])
    const forwarded: unknown[] = events
      .filter(event => event.event_kind === 'message')
      .map(event => event.message)
    expect(forwarded).toEqual(queryMessages)
    expect(new Set(events.map(event => event.uuid)).size).toBe(events.length)
    expect(events.every(event => event.run_agent_id === runAgentId)).toBe(true)
    expect(new Set(events.map(event => event.stream_id)).size).toBe(1)
    expect(events[0]?.stream_id).toBeString()
    expect(events.every(event => event.target_agent_id === (
      'streamTargetAgentId' in routeOptions
        ? routeOptions.streamTargetAgentId
        : runAgentId
    ))).toBe(true)
    expect(events.every(event => event.target_agent_scope_id === (
      'streamTargetAgentId' in routeOptions ? 'team-stream-scope' : undefined
    ))).toBe(true)
  })

  test('forwards child query retries in order with diagnostics scoped to each request', async () => {
    const { default: Anthropic, APIConnectionError, APIError } = await import('@anthropic-ai/sdk')
    const { withRetry } = await import('../../services/api/withRetry.js')
    const { createSystemAPIErrorMessage, createSystemStreamingFallbackMessage } =
      await import('../../utils/messages.js')
    const queue = await import('../../utils/sdkEventQueue.js')
    const retries = withRetry(
      async () => new Anthropic({ apiKey: 'fixture-only' }),
      async () => {
        throw new APIError(
          503,
          { error: { message: 'Unavailable password=fixture-secret' } },
          '503 response',
          new Headers({ 'request-id': 'req-child', 'retry-after': '2' }),
        )
      },
      { model: 'claude-sonnet-4-6', thinkingConfig: { type: 'disabled' }, maxRetries: 3 },
    )
    queryMessages = []
    for await (const notice of retries) {
      queryMessages.push(notice)
      break // Stop before the backoff timer.
    }
    const fallback = createSystemStreamingFallbackMessage('stream_retry')
    const reset = new APIConnectionError({
      message: 'Connection error.',
      cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    })
    queryMessages.push(fallback, createSystemAPIErrorMessage(reset, 750, 2, 4))

    const events: StdoutMessage[] = []
    const removeSink = queue.setAgentRunMessageSink(event => events.push(event))
    try {
      const stream = await createRun({ spawningToolUseId: 'agent-tool' })
      expect((await stream.next()).done).toBe(true)
    } finally {
      removeSink()
    }

    const frames = events.map(parseAgentFrame)
    expect(frames.map(frame => frame.event_kind === 'message' ? frame.message : frame.event_kind)).toEqual([
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 2000,
        error_status: 503,
        error: 'server_error',
        error_message: 'Unavailable password=[REDACTED]',
        request_id: 'req-child',
      },
      fallback,
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 2,
        max_retries: 4,
        retry_delay_ms: 750,
        error_status: null,
        error: 'connection_error',
        error_message: 'Connection error. · ECONNRESET: socket hang up',
      },
      'complete',
    ])
    expect(new Set(frames.map(frame => frame.stream_id)).size).toBe(1)
    expect(frames.every(frame => frame.target_agent_id === runAgentId)).toBe(true)
    expect(queue.drainSdkEvents()).toEqual([])
  })

  test('an owned run retains the assistant API error before the stream completes', async () => {
    const queue = await import('../../utils/sdkEventQueue.js')
    const { createAssistantAPIErrorMessage } = await import('../../utils/messages.js')
    const failure = createAssistantAPIErrorMessage({
      content: 'Temporarily unavailable',
      error: 'server_error',
      errorDetails: 'retry exhausted',
    })
    queryMessages = [failure]
    const events: StdoutMessage[] = []
    const removeSink = queue.setAgentRunMessageSink(event => events.push(event))
    try {
      const stream = await createRun({ ownerAgentId: 'parent-agent' })
      expect((await stream.next()).value).toBe(failure)
      expect((await stream.next()).done).toBe(true)
    } finally {
      removeSink()
    }
    const frames = events.map(parseAgentFrame)
    expect(frames).toHaveLength(2)
    expect(frames).toMatchObject([
      {
        event_kind: 'message',
        run_agent_id: runAgentId,
        message: {
          type: 'assistant',
          isApiErrorMessage: true,
          error: 'server_error',
          errorDetails: 'retry exhausted',
        },
      },
      { event_kind: 'complete', run_agent_id: runAgentId },
    ])
  })

  const queryFailureCase = 'filters unrelated query events and forwards one error terminal on the same stream'
  const earlyReturnCase = 'emits one terminal event when the consumer returns the generator early'

  if (!feature('MONITOR_TOOL')) {
    test('MONITOR_TOOL with a missing implementation preserves query failures and early returns', () => {
      // Bun folds feature() at load time. Run both exit paths against the shipped module.
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install',
        '--feature=MONITOR_TOOL', '--feature=TRANSCRIPT_CLASSIFIER',
        'test', '--isolate', '--preload', './preload.ts', '--timeout=20000',
        import.meta.path, '-t', queryFailureCase + '|' + earlyReturnCase,
      ], {
        cwd: join(import.meta.dir, '../../..'),
        env: createSandboxedTestEnvironment(configDir),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString()).toBe(0)
    })
  }

  test(queryFailureCase, async () => {
    const queue = await import('../../utils/sdkEventQueue.js')
    const delta = queryMessages[2]
    const failure = new Error('child query failed')
    queryMessages = [
      { type: 'stream_request_start' },
      { type: 'system', subtype: 'init' },
      delta,
      failure,
    ]
    const events: StdoutMessage[] = []
    const removeSink = queue.setAgentRunMessageSink(event => events.push(event))
    try {
      const stream = await createRun({ streamTargetAgentId: 'worker@team' })
      await expect(stream.next()).rejects.toBe(failure)
    } finally {
      removeSink()
    }
    const frames = events.map(parseAgentFrame)
    expect(frames).toHaveLength(2)
    const route = {
      run_agent_id: runAgentId,
      stream_id: frames[0]?.stream_id,
      target_agent_id: 'worker@team',
    }
    expect(frames).toMatchObject([
      { ...route, event_kind: 'message', message: delta },
      { ...route, event_kind: 'error', error: 'child query failed' },
    ])
  })

  test('a cancelled foreground agent never enters the query loop', async () => {
    const controller = new AbortController()
    const stream = await createRun({ spawningToolUseId: 'cancelled' }, controller)
    const starts = queryStarts
    controller.abort()
    await expect(stream.next()).rejects.toMatchObject({ name: 'AbortError' })
    expect(queryStarts).toBe(starts)
  })

  test(earlyReturnCase, async () => {
    const queue = await import('../../utils/sdkEventQueue.js')
    const { createAttachmentMessage } = await import('../../utils/attachments.js')
    const attachment = createAttachmentMessage({ type: 'structured_output', data: { stop: true } })
    queryMessages = [
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'before return' },
        },
      },
      attachment,
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'must not be consumed' },
        },
      },
    ]
    const events: StdoutMessage[] = []
    const removeSink = queue.setAgentRunMessageSink(event => events.push(event))

    try {
      const generator = await createRun({ spawningToolUseId: 'agent-tool' })
      expect(await generator.next()).toEqual({ done: false, value: attachment })
      expect(events).toMatchObject([{ event_kind: 'message' }])
      expect((await generator.return()).done).toBe(true)
    } finally {
      removeSink()
    }

    expect(events.map(parseAgentFrame).map(event => event.event_kind)).toEqual(['message', 'cancelled'])
  })

  test('drops directed stream events without occupying the generic SDK queue', async () => {
    const queue = await import('../../utils/sdkEventQueue.js')
    queue.drainSdkEvents()

    queue.emitAgentRunMessage({
      runAgentId: 'physical-run-agent',
      streamId: 'isolated-stream',
      targetAgentId: 'worker@team',
    }, {
      kind: 'message',
      message: { type: 'stream_event', event: { type: 'message_stop' } },
    })
    queue.enqueueSdkEvent({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'running',
    })

    expect(queue.drainSdkEvents()).toEqual([
      expect.objectContaining({
        subtype: 'session_state_changed',
        state: 'running',
      }),
    ])
  })
})
