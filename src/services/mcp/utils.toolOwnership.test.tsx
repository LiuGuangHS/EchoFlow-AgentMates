import '../../../preload.ts'
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ContextVisualization } from '../../components/ContextVisualization.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen } from '../../ink/render-to-screen.js'
import { cellAtIndex } from '../../ink/screen.js'
import { getEmptyToolPermissionContext, type Tool } from '../../Tool.js'
import { MCPTool } from '../../tools/MCPTool/MCPTool.js'
import { ToolSearchTool } from '../../tools/ToolSearchTool/ToolSearchTool.js'
import type { Message } from '../../types/message.js'
import {
  analyzeContextUsage,
  countMcpToolTokens,
  countToolDefinitionTokens,
  TOOL_TOKEN_COUNT_OVERHEAD,
} from '../../utils/analyzeContext.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import {
  createAssistantMessage,
  createCompactBoundaryMessage,
  createUserMessage,
} from '../../utils/messages.js'
import { getToolSchemaCache } from '../../utils/toolSchemaCache.js'
import * as tokenEstimation from '../tokenEstimation.js'

const model = 'claude-sonnet-4-5'
const permission = async () => getEmptyToolPermissionContext()
const cache = getToolSchemaCache()
const originalSchemas = new Map(cache)
const originalEnv = {
  CLAUDE_CODE_SIMPLE: process.env.CLAUDE_CODE_SIMPLE,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  ENABLE_TOOL_SEARCH: process.env.ENABLE_TOOL_SEARCH,
  USER_TYPE: process.env.USER_TYPE,
}
let root: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcp-context-'))
  process.env.CLAUDE_CODE_SIMPLE = '1'
  process.env.CLAUDE_CONFIG_DIR = root
  process.env.ENABLE_TOOL_SEARCH = 'true'
  process.env.USER_TYPE = 'ant'
})

afterAll(async () => {
  cache.clear()
  for (const [key, value] of originalSchemas) cache.set(key, value)
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(root, { recursive: true, force: true })
})

function definition(name: string): Tool {
  return {
    ...MCPTool,
    name,
    mcpInfo: { serverName: 'board__peer', toolName: name },
    inputJSONSchema: { type: 'object' },
    prompt: async () => 'Find a record',
  }
}

function analyze(tools: Tool[], messages: Message[] = []) {
  return runWithCwdOverride(root, () =>
    analyzeContextUsage(
      messages, model, permission, tools, { activeAgents: [], allAgents: [] },
      108, undefined, undefined, undefined, { estimateOnly: true },
    ),
  )
}

test('context uses compacted discoveries, the SDK owner and the actual local schema size', async () => {
  const boundary = createCompactBoundaryMessage('auto', 1000)
  boundary.compactMetadata.preCompactDiscoveredTools = ['lookup', 'removed']
  const tools = [
    ToolSearchTool,
    definition('lookup'),
    definition('unused'),
    { ...definition('pinned'), alwaysLoad: true },
  ]
  const result = await countMcpToolTokens(tools, permission, null, model, [boundary], true)
  expect(result.mcpToolDetails).toMatchObject([
    { name: 'lookup', serverName: 'board__peer', isLoaded: true },
    { name: 'unused', serverName: 'board__peer', isLoaded: false },
    { name: 'pinned', serverName: 'board__peer', isLoaded: true },
  ])
  expect([...result.loadedMcpToolNames]).toEqual(['lookup', 'pinned'])
  expect(result.mcpToolTokens).toBeGreaterThan(0)
  expect(result.deferredToolTokens).toBeGreaterThan(0)
})

test('a small legacy MCP schema keeps its entire local estimate without ToolSearch', async () => {
  const name = 'mcp__board__legacy'
  const tools = [{ ...definition(name), mcpInfo: undefined }]
  using counts = spyOn(tokenEstimation, 'countMessagesTokensWithAPI')
    .mockResolvedValue(TOOL_TOKEN_COUNT_OVERHEAD + 37)
  const raw = await countToolDefinitionTokens(tools, permission, null, model, true)
  expect(raw).toBeGreaterThan(0)
  expect(raw).toBeLessThan(TOOL_TOKEN_COUNT_OVERHEAD)
  const result = await countMcpToolTokens(tools, permission, null, model, [], true)
  expect(result.mcpToolTokens).toBe(raw)
  expect(result.deferredToolTokens).toBe(0)
  expect(result.mcpToolDetails).toEqual([
    { name, serverName: 'board', tokens: raw, isLoaded: true },
  ])
  expect([...result.loadedMcpToolNames]).toEqual([name])
  expect(counts).not.toHaveBeenCalled()
  const api = await countMcpToolTokens(tools, permission, null, model, [], false)
  expect(counts).toHaveBeenCalledTimes(1)
  expect(api.mcpToolTokens).toBe(37)
})

test('context loads referenced schemas and keeps historical calls in message usage', async () => {
  const builtin = {
    ...ToolSearchTool,
    name: 'InspectRecord',
    shouldDefer: true,
    prompt: async () => 'Inspect a record',
  }
  const lookup = definition('lookup')
  const legacy = definition('legacy')
  const searchResult = ToolSearchTool.mapToolResultToToolResultBlockParam(
    { matches: [lookup.name, builtin.name], query: 'record', total_deferred_tools: 3 },
    'search',
  )
  const data = await analyze([ToolSearchTool, builtin, lookup, legacy], [
    createAssistantMessage({
      content: [{ type: 'tool_use', id: 'old', name: legacy.name, input: {} }],
    }),
    createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: 'old', content: 'old record' }],
    }),
    createAssistantMessage({
      content: [{
        type: 'tool_use', id: 'search', name: ToolSearchTool.name, input: { query: 'record' },
      }],
    }),
    createUserMessage({ content: [searchResult] }),
  ])
  const call = data.messageBreakdown?.toolCallsByType.find(t => t.name === legacy.name)
  expect(call?.callTokens).toBeGreaterThan(0)
  expect(call?.resultTokens).toBeGreaterThan(0)
  expect(data.mcpTools).toMatchObject([
    { name: lookup.name, isLoaded: true },
    { name: legacy.name, isLoaded: false },
  ])
  expect(data.deferredBuiltinTools).toMatchObject([{ name: builtin.name, isLoaded: true }])
  expect(data.deferredBuiltinTools?.[0]?.tokens).toBeGreaterThan(0)
  expect(data.systemTools?.[0]?.tokens).toBe(
    await countToolDefinitionTokens([ToolSearchTool], permission, null, model, true),
  )
})

test('Ink context shows a fully loaded tool exactly once when nothing is deferred', async () => {
  const name = 'mcp__board__lookup'
  const data = await analyze([{ ...definition(name), alwaysLoad: true }])
  const { screen } = renderToScreen(
    <TerminalSizeContext.Provider value={{ columns: 108, rows: 80 }}>
      <ContextVisualization data={data} />
    </TerminalSizeContext.Provider>,
    108,
  )
  const output = Array.from({ length: screen.width * screen.height }, (_, i) =>
    cellAtIndex(screen, i).char,
  ).join('')
  expect(output.split(name).length - 1).toBe(1)
  expect(data.mcpTools[0]?.isLoaded).toBe(true)
})
