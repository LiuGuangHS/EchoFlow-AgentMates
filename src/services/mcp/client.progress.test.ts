import type { BetaToolUseBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import type { QueryParams } from '../../query.js'
import type { Tool, ToolUseContext } from '../../Tool.js'
import type { AssistantMessage, UserMessage } from '../../types/message.js'
import type { MCPProgress } from '../../types/tools.js'
import type { ConnectedMCPServer } from './types.js'

const canUseTool: QueryParams['canUseTool'] = async (_tool, input) =>
  ({ behavior: 'allow', updatedInput: input })

type Call = { text: string; id: unknown }
type EchoReplies = Record<string, Partial<CallToolResult>>

async function withEchoTool<T>(
  run: (tool: Tool, context: ToolUseContext, calls: Call[]) => Promise<T>,
  replies: EchoReplies = {},
) {
  await import('../../../preload.js')
  const { enableConfigs } = await import('../../utils/config.js')
  enableConfigs()
  const { fetchToolsForClient, getMcpClientCacheKey } = await import('./client.js')
  const { getDefaultAppState } = await import('../../state/AppStateStore.js')
  const { createFileStateCacheWithSizeLimit } = await import('../../utils/fileStateCache.js')
  const calls: Call[] = []
  const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{
      name: 'echo',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      annotations: { readOnlyHint: true },
    }],
  }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const text = String(params.arguments?.text)
    calls.push({ text, id: params._meta?.['claudecode/toolUseId'] })
    const progressToken = params._meta?.progressToken
    if (progressToken !== undefined) {
      await extra.sendNotification({
        method: 'notifications/progress',
        params: { progressToken, progress: 1, total: 2, message: text },
      })
    }
    return replies[text] ?? { content: [{ type: 'text', text }], isError: text === 'failure' }
  })

  const client = new Client({ name: 'caller', version: '1' })
  const [peer, transport] = InMemoryTransport.createLinkedPair()
  const abortController = new AbortController()
  const connection: ConnectedMCPServer = {
    client, name: 'fixture', type: 'connected', capabilities: {},
    config: { type: 'sdk', name: 'fixture', scope: 'dynamic' },
    cleanup: () => client.close(),
  }
  try {
    await server.connect(transport)
    await client.connect(peer)
    connection.capabilities = client.getServerCapabilities() ?? {}
    const tools = await fetchToolsForClient(connection)
    const tool = tools[0]
    if (!tool) throw new Error('MCP echo tool was not discovered')
    let state = getDefaultAppState()
    return await run(tool, {
      options: {
        commands: [], tools, mainLoopModel: 'fixture-model', thinkingConfig: { type: 'disabled' },
        mcpClients: [connection], mcpResources: {}, isNonInteractiveSession: true,
        debug: false, verbose: false, agentDefinitions: { activeAgents: [], allAgents: [] },
      },
      abortController, messages: [], readFileState: createFileStateCacheWithSizeLimit(),
      getAppState: () => state,
      setAppState: update => { state = update(state) },
      setInProgressToolUseIDs: () => {}, setResponseLength: () => {},
      updateFileHistoryState: () => {}, updateAttributionState: () => {},
    }, calls)
  } finally {
    abortController.abort()
    fetchToolsForClient.cache.delete(getMcpClientCacheKey(connection))
    await Promise.all([client.close(), server.close()])
  }
}

// Keep real query imports, config caches and the loopback provider in a fresh process.
if (!process.env.ECHOFLOW_MCP_PROGRESS_CHILD) {
  test('MCP progress through query fallback and direct calls', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mcp-progress-'))
    try {
      const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', 'test', '--timeout', '12000', import.meta.path], {
        cwd: root,
        env: createSandboxedTestEnvironment(root, {
          ECHOFLOW_MCP_PROGRESS_CHILD: '1', NODE_ENV: 'production',
          CLAUDE_CODE_SIMPLE: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '0', CLAUDE_CODE_MAX_RETRIES: '0',
          CLAUDE_STREAM_TRANSIENT_RETRY_MAX: '0', ANTHROPIC_API_KEY: 'loopback-fixture-key',
          ANTHROPIC_MODEL: 'fixture-model',
        }),
        stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 15_000,
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ])
      expect(code, stdout + stderr).toBe(0)
    } finally {
      removeTestSandbox(root, 'mcp-progress')
    }
  }, 20_000)
} else {
  function queryEchoPair(replies?: EchoReplies) {
    return withEchoTool(async (tool, toolUseContext, calls) => {
      const { query } = await import('../../query.js')
      const { createUserMessage } = await import('../../utils/messages.js')
      const { asSystemPrompt } = await import('../../utils/systemPromptType.js')
      const streams: boolean[] = []
      const provider = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(request) {
          const body: unknown = await request.json()
          const stream = !!body && typeof body === 'object' && 'stream' in body && body.stream === true
          streams.push(stream)
          if (stream) {
            return Response.json({ type: 'error', error: { type: 'not_found_error', message: 'No stream' } }, { status: 404 })
          }
          return Response.json({
            id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-model',
            content: [
              { type: 'tool_use', name: tool.name, id: 'first', input: { text: 'success' } },
              { type: 'tool_use', name: tool.name, id: 'second', input: { text: 'failure' } },
            ],
            stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 },
          })
        },
      })
      process.env.ANTHROPIC_BASE_URL = provider.url.origin
      const outputs: Array<{ block: ToolResultBlockParam; message: UserMessage }> = []
      const progress: Array<{ parent: string; id: string; data: MCPProgress }> = []
      try {
        for await (const event of query({
          messages: [createUserMessage({ content: 'Run echo twice' })],
          systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
          canUseTool, toolUseContext, querySource: 'sdk', maxTurns: 1,
        })) {
          if (event.type === 'progress' && event.data.type === 'mcp_progress') {
            progress.push({ parent: event.parentToolUseID, id: event.toolUseID, data: event.data })
          }
          if (event.type === 'user' && Array.isArray(event.message.content)) {
            for (const block of event.message.content) {
              if (block.type === 'tool_result') {
                outputs.push({ block, message: event })
              }
            }
          }
        }
      } finally {
        provider.stop(true)
        delete process.env.ANTHROPIC_BASE_URL
      }
      return { streams, calls, outputs, progress }
    }, replies)
  }

  test('a non-streaming reply keeps two calls to the same tool distinct', async () => {
    const { streams, calls, outputs, progress } = await queryEchoPair()
    const results = outputs.map(({ block }) => ({ id: block.tool_use_id, error: block.is_error === true }))
    expect(streams).toEqual([true, false])
    expect(calls).toHaveLength(2)
    expect(results).toHaveLength(2)
    expect(progress).toHaveLength(6)
    const base: Pick<MCPProgress, 'type' | 'serverName' | 'toolName'> = {
      type: 'mcp_progress', serverName: 'fixture', toolName: 'echo',
    }
    const outcomes: Array<{ id: string; text: string; end: 'completed' | 'failed' }> = [
      { id: 'first', text: 'success', end: 'completed' },
      { id: 'second', text: 'failure', end: 'failed' },
    ]
    for (const { id, text, end } of outcomes) {
      expect(calls).toContainEqual({ text, id })
      expect(results).toContainEqual({ id, error: end === 'failed' })
      expect(progress.filter(event => event.parent === id)).toEqual([
        { parent: id, id, data: { ...base, status: 'started' } },
        { parent: id, id, data: { ...base, status: 'progress', progress: 1, total: 2, progressMessage: text } },
        { parent: id, id, data: { ...base, status: end, elapsedTimeMs: expect.any(Number) } },
      ])
    }
  })

  async function structuredErrorText(
    structuredContent: Record<string, unknown>,
    content?: CallToolResult['content'],
  ) {
    const receipt = { receipt: 'success-only' }
    const successMeta = { traceId: 'private-trace-success' }
    const failureMeta = { traceId: 'private-trace-failure' }
    const { outputs } = await queryEchoPair({
      success: {
        content: [{ type: 'text', text: JSON.stringify(receipt) }],
        structuredContent: receipt,
        _meta: successMeta,
      },
      failure: { isError: true, structuredContent, ...(content && { content }), _meta: failureMeta },
    })

    // Read-only calls share a turn and can finish in either order.
    expect(outputs).toHaveLength(2)
    const success = outputs.find(({ block }) => block.tool_use_id === 'first')
    const failure = outputs.find(({ block }) => block.tool_use_id === 'second')
    if (!success || !failure) throw new Error('Missing echo result for its original tool_use_id')
    expect(success.block.is_error).not.toBe(true)
    expect(success.block.content).toEqual([{ type: 'text', text: JSON.stringify(receipt) }])
    expect(failure.block.is_error).toBe(true)
    expect(success.message.mcpMeta?._meta).toEqual(successMeta)
    expect(failure.message.mcpMeta?._meta).toEqual(failureMeta)
    for (const { message } of outputs) {
      expect(JSON.stringify([message.message.content, message.toolUseResult])).not.toContain('private-trace-')
    }
    const text = failure.block.content
    if (typeof text !== 'string') throw new Error('Expected a formatted MCP error message')
    expect(text).not.toContain('success-only')
    return text
  }

  test('a structured-only MCP error reaches the final tool result', async () => {
    const text = await structuredErrorText({ code: 'LIMIT', retryAfter: 60 })
    expect(text).toMatch(/"code"\s*:\s*"LIMIT"/)
    expect(text).toMatch(/"retryAfter"\s*:\s*60\b/)
  })

  test('an empty first MCP error block keeps later diagnostics and distinct structured content', async () => {
    const text = await structuredErrorText({ field: 'projectId' }, [
      { type: 'text', text: '' },
      { type: 'text', text: 'Invalid project identifier' },
      { type: 'text', text: 'Use a UUID' },
    ])
    expect(text).toMatch(/Invalid project identifier[\s\S]*Use a UUID/)
    expect(text).toMatch(/"field"\s*:\s*"projectId"/)
  })

  test('an equivalent JSON block later in an MCP error is included only once', async () => {
    const text = await structuredErrorText({ code: 'BAD_INPUT', field: 'email' }, [
      { type: 'text', text: 'Validation failed' },
      { type: 'text', text: JSON.stringify({ field: 'email', code: 'BAD_INPUT' }, null, 2) },
      { type: 'text', text: 'Check the domain' },
    ])
    expect(text).toMatch(/Validation failed[\s\S]*BAD_INPUT[\s\S]*Check the domain/)
    expect(text.match(/"BAD_INPUT"/g)).toHaveLength(1)
    expect(text.match(/"email"/g)).toHaveLength(1)
  })

  test('a long structured MCP error respects the bounded head and tail of tool errors', async () => {
    const padding = 'x'.repeat(7_000)
    const text = await structuredErrorText({ detail: `begin-detail${padding}omit-middle${padding}end-detail` }, [])
    expect(text).toContain('begin-detail')
    expect(text).toContain('end-detail')
    expect(text).not.toContain('omit-middle')
    const body = text.replace(/\n\n\.\.\. \[\d+ characters truncated\] \.\.\.\n\n/, '')
    expect(body.length).toBeLessThanOrEqual(10_000)
  })

  test('a legacy MCP error still provides a failure reason when content is empty', async () => {
    const { outputs } = await queryEchoPair({
      failure: { isError: true, error: 'Legacy failure', content: [] },
    })
    expect(outputs.find(({ block }) => block.tool_use_id === 'second')?.block).toMatchObject({
      is_error: true, content: 'Legacy failure',
    })
  })

  test('MCP failures keep distinct diagnostics in the tool result and progress on the original call', () =>
    withEchoTool(async (tool, context) => {
      const { createAssistantMessage } = await import('../../utils/messages.js')
      const { McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS: McpError } = await import('./client.js')
      for (const text of ['structured', 'mixed', 'duplicate', 'legacy']) {
        const parent = createAssistantMessage({
          content: [{ type: 'tool_use', name: tool.name, id: text, input: { text } }],
        })
        const progress: string[] = []
        const failure = await tool.call({ text }, context, canUseTool, parent, event => {
          progress.push(event.toolUseID + ':' + (event.data as MCPProgress).status)
        }).catch((error: unknown) => error)
        if (!(failure instanceof McpError)) throw new Error('Expected an MCP failure')
        expect(progress).toEqual([text + ':started', text + ':progress', text + ':failed'])
        if (text === 'legacy') {
          expect(failure.toolResultText).toBe('Legacy error')
          continue
        }
        expect(failure.toolResultText.match(/"LIMIT"/g)).toHaveLength(1)
        expect(failure.toolResultText).not.toContain('private-trace')
        if (text === 'mixed') {
          expect(failure.toolResultText).toContain('Fix the input\nTry again')
          expect(failure.mcpMeta?._meta).toEqual({ traceId: 'private-trace' })
          expect(JSON.stringify(failure)).not.toContain('Try again')
          expect(failure.stack).not.toContain('Try again')
        }
        if (text === 'duplicate') {
          expect(failure.message).toBe('Rejected')
          expect(failure.toolResultText).toMatch(/Rejected[\s\S]*LIMIT[\s\S]*Try later/)
        }
      }
    }, {
      structured: { isError: true, structuredContent: { code: 'LIMIT' } },
      mixed: {
        isError: true, structuredContent: { code: 'LIMIT' }, _meta: { traceId: 'private-trace' },
        content: [{ type: 'text', text: '' }, { type: 'text', text: 'Fix the input' }, { type: 'text', text: 'Try again' }],
      },
      duplicate: {
        isError: true, structuredContent: { code: 'LIMIT', retry: 60 },
        content: [
          { type: 'text', text: 'Rejected' },
          { type: 'text', text: '{ "retry": 60, "code": "LIMIT" }' },
          { type: 'text', text: 'Try later' },
        ],
      },
      legacy: { isError: true, content: [], error: 'Legacy error' },
    }))

  test('direct calls use only an unambiguous matching tool block', () =>
    withEchoTool(async (tool, context, calls) => {
      const { createAssistantMessage } = await import('../../utils/messages.js')
      async function invoke(parent: AssistantMessage, expectedID?: string) {
        const progress: string[] = []
        await tool.call({ text: 'direct' }, context, canUseTool, parent, event => {
          progress.push(event.toolUseID)
        })
        expect(calls.at(-1)).toEqual({ text: 'direct', id: expectedID })
        expect(progress).toEqual(expectedID ? [expectedID, expectedID, expectedID] : [])
      }
      const block: BetaToolUseBlock = {
        type: 'tool_use', name: tool.name, id: 'match', input: { text: 'direct' },
      }
      await invoke(createAssistantMessage({ content: [block] }), 'match')
      await invoke(createAssistantMessage({ content: [
        { type: 'text', text: 'Calling tools', citations: null },
        { ...block, id: 'other', name: 'other' }, block,
      ] }), 'match')
      await invoke(createAssistantMessage({ content: [block, { ...block, id: 'duplicate' }] }))
      await invoke(createAssistantMessage({ content: [{ ...block, name: 'other' }] }))
      await invoke(createAssistantMessage({ content: [] }))
      expect(calls).toHaveLength(5)
    }))
}
