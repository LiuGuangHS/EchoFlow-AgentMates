import '../../../preload.ts'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { ListToolsResult } from '@modelcontextprotocol/sdk/types.js'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { clearServerCache, connectToServer, fetchToolsForClient } from './client.js'
import type { ScopedMcpServerConfig } from './types.js'

const envName = 'CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH'
const original = process.env[envName]
const config: ScopedMcpServerConfig = {
  type: 'sse', url: 'http://127.0.0.1:1/mcp', scope: 'dynamic',
}
const names: string[] = []
const spies: { mockRestore(): void }[] = []
const text = 'description '.repeat(500)

afterEach(async () => {
  for (const name of names.splice(0)) await clearServerCache(name, config)
  for (const spy of spies.splice(0)) spy.mockRestore()
  if (original === undefined) delete process.env[envName]
  else process.env[envName] = original
})

async function fixture() {
  const name = `description-length-${crypto.randomUUID()}`
  names.push(name)
  spies.push(spyOn(Client.prototype, 'connect').mockResolvedValue(undefined))
  spies.push(spyOn(Client.prototype, 'getServerCapabilities').mockReturnValue({ tools: {} }))
  spies.push(spyOn(Client.prototype, 'getInstructions').mockReturnValue(text))
  const catalog: ListToolsResult = {
    tools: [{ name: 'fixture', description: text, inputSchema: { type: 'object' } }],
  }
  spies.push(spyOn(Client.prototype, 'request').mockResolvedValue(catalog))
  const connected = await connectToServer(name, config)
  if (connected.type !== 'connected') throw new Error(`Fixture connection failed: ${JSON.stringify(connected)}`)
  const tools = await fetchToolsForClient(connected)
  const [tool] = tools
  expect(tool).toBeDefined()
  if (!tool) throw new Error('MCP fixture tool was not discovered')
  const toolPermissionContext = getEmptyToolPermissionContext()
  return {
    connected,
    prompt: () => tool.prompt({
      getToolPermissionContext: async () => toolPermissionContext, tools, agents: [],
    }),
    description: () => tool.description({}, {
      isNonInteractiveSession: true, toolPermissionContext, tools,
    }),
  }
}

const limits: [string | undefined, number][] = [
  [undefined, 2048], ['', 2048], [' ', 2048], ['invalid', 2048],
  ['0', 2048], ['-1', 2048], ['2.5', 2048], ['25oops', 2048],
  ['Infinity', 2048], ['9007199254740992', 2048],
  ['1', 1], ['4096', 4096], [' 123 ', 123], ['9007199254740991', Number.MAX_SAFE_INTEGER],
]

for (const [value, limit] of limits) {
  test(`MCP description limit ${JSON.stringify(value)} applies to instructions and tool prompt`, async () => {
    if (value === undefined) delete process.env[envName]
    else process.env[envName] = value
    const { connected, prompt, description } = await fixture()
    const expected = text.length > limit ? text.slice(0, limit) + '… [truncated]' : text
    expect(connected.instructions).toBe(expected)
    expect(await prompt()).toBe(expected)
    expect(await description()).toBe(text)
  })
}

test('the exact limit is not truncated and a later prompt reads the current setting', async () => {
  process.env[envName] = String(text.length)
  const { connected, prompt } = await fixture()
  expect(connected.config).toMatchObject({ type: 'sse', scope: 'dynamic' })
  expect(connected.instructions).toBe(text)
  expect(await prompt()).toBe(text)
  process.env[envName] = '10'
  expect(await prompt()).toBe(text.slice(0, 10) + '… [truncated]')
})
