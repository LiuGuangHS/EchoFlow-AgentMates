import { expect, mock, test } from 'bun:test'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { Tool } from '../../Tool.js'
import { MCPTool } from '../../tools/MCPTool/MCPTool.js'
import { toolToAPISchema } from '../api.js'
import { getToolSchemaCache } from '../toolSchemaCache.js'

test('renders the current MCP description even when an SDK tool shares a name and schema with a built-in', async () => {
  const cache = getToolSchemaCache()
  const previous = new Map(cache)
  const builtin: Tool = {
    ...MCPTool,
    name: 'DescriptionFixture',
    isMcp: false,
    inputJSONSchema: { type: 'object', properties: {} },
    prompt: mock(async () => 'built-in'),
  }
  const first: Tool = {
    ...builtin,
    isMcp: true,
    mcpInfo: { serverName: 'board', toolName: builtin.name },
    prompt: mock(async () => 'original'),
  }
  const updated = { ...first, prompt: mock(async () => 'updated') }
  const render = (tool: Tool) => toolToAPISchema(tool, {
    tools: [tool],
    agents: [],
    getToolPermissionContext: async () => getDefaultAppState().toolPermissionContext,
  })

  try {
    expect(await render(first)).toMatchObject({ description: 'original' })
    expect(await render(updated)).toMatchObject({ description: 'updated' })
    expect(await render(updated)).toMatchObject({ description: 'updated' })
    expect(updated.prompt).toHaveBeenCalledTimes(1)
    expect(await render(builtin)).toMatchObject({ description: 'built-in' })
    expect(await render({ ...builtin })).toMatchObject({ description: 'built-in' })
    expect(builtin.prompt).toHaveBeenCalledTimes(1)
    expect(await render(first)).toMatchObject({ description: 'original' })
  } finally {
    cache.clear()
    for (const [key, value] of previous) cache.set(key, value)
  }
})
