import { expect, mock, test } from 'bun:test'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { Tool, ToolUseContext } from '../../Tool.js'
import { MCPTool } from '../MCPTool/MCPTool.js'
import { clearToolSearchDescriptionCache, ToolSearchTool } from './ToolSearchTool.js'

test('keyword search tracks the active SDK tool when its name and schema stay the same', async () => {
  const old: Tool = {
    ...MCPTool,
    name: 'lookup',
    mcpInfo: { serverName: 'board', toolName: 'lookup' },
    inputJSONSchema: { type: 'object' },
    prompt: async () => 'ambervoyager',
  }
  const current = { ...old, prompt: mock(async () => 'cobaltpearl') }
  const other = {
    ...old,
    name: 'mcp__board__peer__lookup',
    mcpInfo: { serverName: 'board__peer', toolName: 'lookup' },
    prompt: mock(async () => 'unrelated'),
  }
  const search = async (tool: Tool, query: string) => {
    const context = { options: { tools: [tool, other] }, getAppState: getDefaultAppState } as unknown as ToolUseContext
    const result = await ToolSearchTool.call({ query, max_results: 5 }, context)
    return result.data.matches
  }

  try {
    expect(await search(old, 'ambervoyager')).toEqual(['lookup'])
    expect(await search(current, '+cobaltpearl')).toEqual(['lookup'])
    expect(await search(current, 'ambervoyager')).toEqual([])
    expect(await search(old, 'cobaltpearl')).toEqual([])
    expect(await search(current, 'select:lookup')).toEqual(['lookup'])
    expect(current.prompt).toHaveBeenCalledTimes(1)
    expect(other.prompt).toHaveBeenCalledTimes(1)
  } finally {
    clearToolSearchDescriptionCache()
  }
})
