import { expect, spyOn, test } from 'bun:test'
import * as tokenEstimation from '../../services/tokenEstimation.js'
import { getEmptyToolPermissionContext, type Tool } from '../../Tool.js'
import { MCPTool } from '../../tools/MCPTool/MCPTool.js'
import { ToolSearchTool } from '../../tools/ToolSearchTool/ToolSearchTool.js'
import { getToolSchemaCache } from '../toolSchemaCache.js'
import { isToolSearchEnabled } from '../toolSearch.js'

test('auto search recounts replaced MCP definitions but reuses an unchanged list', async () => {
  const originalMode = process.env.ENABLE_TOOL_SEARCH
  const cache = getToolSchemaCache()
  const previous = new Map(cache)
  using counts = spyOn(tokenEstimation, 'countMessagesTokensWithAPI')
    .mockImplementation(async (_messages, tools) =>
      JSON.stringify(tools).length > 20_000 ? 18_000 : 1_000,
    )
  const small: Tool = {
    ...MCPTool,
    name: 'mcp__auto_fixture__lookup',
    inputJSONSchema: { type: 'object' },
    prompt: async () => 'short',
  }
  const large = { ...small, prompt: async () => 'detailed '.repeat(8_000) }
  const enabled = (tool: Tool) => isToolSearchEnabled(
    'mock-model', [ToolSearchTool, tool], async () => getEmptyToolPermissionContext(), [],
  )
  try {
    process.env.ENABLE_TOOL_SEARCH = 'auto:1'
    expect(await enabled(small)).toBe(false)
    expect(await enabled(large)).toBe(true)
    expect(await enabled(large)).toBe(true)
    expect(counts).toHaveBeenCalledTimes(2)
    expect(await enabled(small)).toBe(false)
  } finally {
    if (originalMode === undefined) delete process.env.ENABLE_TOOL_SEARCH
    else process.env.ENABLE_TOOL_SEARCH = originalMode
    cache.clear()
    for (const [key, value] of previous) cache.set(key, value)
  }
})
