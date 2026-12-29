import type { BetaToolUseBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import type { QueryParams } from '../../query.js'
import type { Tool, ToolUseContext } from '../../Tool.js'
import type { AssistantMessage } from '../../types/message.js'
import type { MCPProgress } from '../../types/tools.js'
import type { ConnectedMCPServer } from './types.js'

const canUseTool: QueryParams['canUseTool'] = async (_tool, input) =>
  ({ behavior: 'allow', updatedInput: input })

type Call = { text: string; id: unknown }

async function withEchoTool(run: (tool: Tool, context: ToolUseContext, calls: Call[]) => Promise<void>) {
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
    return { content: [{ type: 'text', text }], isError: text === 'failure' }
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
    await run(tool, {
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
      const child = Bun.spawn([process.execPath, '--no-env-file', 'test', '--timeout', '12000', import.meta.path], {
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
  test('a non-streaming reply keeps two calls to the same tool distinct', () =>
    withEchoTool(async (tool, toolUseContext, calls) => {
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
      const results: Array<{ id: string; error: boolean }> = []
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
                results.push({ id: block.tool_use_id, error: block.is_error === true })
              }
            }
          }
        }
      } finally {
        provider.stop(true)
        delete process.env.ANTHROPIC_BASE_URL
      }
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
