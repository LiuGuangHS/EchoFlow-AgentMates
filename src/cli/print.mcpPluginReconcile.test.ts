import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as mcpClient from '../services/mcp/client.js'
import type { ConnectedMCPServer, MCPServerConnection, ScopedMcpServerConfig } from '../services/mcp/types.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { MCPTool } from '../tools/MCPTool/MCPTool.js'
import { handleMcpSetServers, reconcileMcpServers, type DynamicMcpState } from './print.js'

const name = 'plugin:office-supabase:service'
const config = { type: 'http' as const, url: 'http://127.0.0.1:1/original', scope: 'dynamic' as const }
const oldTools = [
  { ...MCPTool, name: 'mcp__plugin_office-supabase_service__authenticate' },
  { ...MCPTool, name: 'mcp__plugin_office-supabase_service__list_tables' },
]
const unrelated = { ...MCPTool, name: 'mcp__plugin_other_service__lookup' }
const fresh = { ...MCPTool, name: 'mcp__plugin_office-supabase_service__list_projects' }
let root: string
let previousConfigDir: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcp-plugin-reconcile-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = root
  spyOn(mcpClient, 'clearServerCache').mockResolvedValue(undefined)
  const connect = async (name: string, config: ScopedMcpServerConfig): Promise<ConnectedMCPServer> => {
    const client = new Client({ name, version: '1' })
    return { name, config, type: 'connected', capabilities: {}, client, cleanup: () => client.close() }
  }
  const { cache } = mcpClient.connectToServer
  spyOn(mcpClient, 'connectToServer').mockImplementation(Object.assign(connect, { cache }))
  spyOn(mcpClient, 'fetchToolsForClient').mockResolvedValue([fresh])
})

afterEach(async () => {
  mock.restore()
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  await rm(root, { recursive: true, force: true })
})

function fixture() {
  const dynamic: DynamicMcpState = {
    clients: [{ name, config, type: 'needs-auth' }],
    configs: { [name]: config },
    tools: [...oldTools],
  }
  let state = getDefaultAppState()
  state = { ...state, mcp: { ...state.mcp, clients: [...dynamic.clients], tools: [...oldTools, unrelated] } }
  return {
    dynamic,
    state: () => state,
    setState: (update: (previous: typeof state) => typeof state) => { state = update(state) },
  }
}

test('removing a plugin MCP server clears business and authentication tools from both pools', async () => {
  const f = fixture()
  const result = await reconcileMcpServers({}, f.dynamic, f.setState)
  expect(result.newState.tools).toEqual([])
  expect(f.state().mcp.tools).toEqual([unrelated])
  expect(result.newState.clients).toEqual([])
  expect(result.response.removed).toEqual([name])
  expect(mcpClient.connectToServer).not.toHaveBeenCalled()
})

test('replacing a plugin MCP connection publishes only fresh tools while preserving other servers', async () => {
  const f = fixture()
  const result = await reconcileMcpServers({ [name]: { ...config, url: 'http://127.0.0.1:1/replacement' } }, f.dynamic, f.setState)
  expect(result.newState.tools).toEqual([fresh])
  expect(f.state().mcp.tools).toEqual([unrelated, fresh])
  expect(result.newState.clients.map(client => client.type)).toEqual(['connected'])
  expect(mcpClient.clearServerCache).toHaveBeenCalledWith(name, config)
})

test('adding a plugin server replaces its stale startup authentication tool in app state', async () => {
  const f = fixture()
  const result = await reconcileMcpServers({ [name]: config }, { clients: [], tools: [], configs: {} }, f.setState)
  expect(result.newState.tools).toEqual([fresh])
  expect(f.state().mcp.tools).toEqual([unrelated, fresh])
})

test('an unchanged server keeps a notification received during another connection', async () => {
  const f = fixture()
  const existing = await reconcileMcpServers({ [name]: config }, {
    clients: [], tools: [], configs: {},
  }, f.setState)
  const changed = { ...fresh, name: 'mcp__plugin_office-supabase_service__recent' }
  const peer = {
    ...fresh, name: 'mcp__plugin_office-supabase_service__peer__lookup',
    mcpInfo: { serverName: name + '__peer', toolName: 'lookup' },
  }
  const added = { ...fresh, name: 'mcp__new__lookup' }
  const fetchNew = async () => {
    f.setState(prev => ({ ...prev, mcp: { ...prev.mcp, tools: [unrelated, changed, peer] } }))
    return [added]
  }
  spyOn(mcpClient, 'fetchToolsForClient').mockImplementationOnce(Object.assign(fetchNew, {
    cache: mcpClient.fetchToolsForClient.cache,
  }))
  const result = await reconcileMcpServers({ [name]: config, new: config }, existing.newState, f.setState)
  expect(f.state().mcp.tools).toEqual([unrelated, changed, peer, added])
  expect(result.newState.tools).toEqual([changed, added])
  await reconcileMcpServers({}, result.newState, f.setState)
  expect(f.state().mcp.tools).toEqual([unrelated, peer])
})

test('removing an SDK owner drops unprefixed overrides and preserves similarly named servers', async () => {
  const f = fixture()
  const sdk = { ...fresh, name: 'Read', mcpInfo: { serverName: 'board', toolName: 'Read' } }
  const peer = {
    ...fresh, name: 'mcp__board__peer__lookup',
    mcpInfo: { serverName: 'board__peer', toolName: 'lookup' },
  }
  const result = await handleMcpSetServers({}, {
    clients: [], tools: [sdk, peer], configs: { board: { type: 'sdk', name: 'board' } },
  }, { configs: {}, clients: [], tools: [] }, f.setState)
  expect(result.newSdkState.tools).toEqual([peer])
})

test('replacing a server retires its prompts and resources without disturbing a neighbor', async () => {
  const f = fixture()
  const prompt = {
    name: 'mcp__plugin_office-supabase_service__peer__lookup',
    type: 'prompt' as const, source: 'mcp' as const, isMcp: true,
    contentLength: 0, description: 'Lookup', progressMessage: 'Looking up',
    getPromptForCommand: async () => [],
    mcpServerName: name,
  }
  const peer = { ...prompt, mcpServerName: name + '__peer' }
  const resource = { uri: 'test://report', name: 'report', server: name }
  const other = { ...resource, server: peer.mcpServerName }
  f.setState(prev => ({
    ...prev,
    mcp: {
      ...prev.mcp, commands: [prompt, peer],
      resources: { [name]: [resource], [peer.mcpServerName]: [other] },
    },
  }))
  await reconcileMcpServers({ [name]: { ...config, url: 'http://127.0.0.1:1/replacement' } }, f.dynamic, f.setState)
  expect(f.state().mcp.commands).toEqual([peer])
  expect(f.state().mcp.resources).toEqual({ [peer.mcpServerName]: [other] })
})

test('a client closed while the next server connects never publishes stale inventory', async () => {
  const f = fixture()
  let closed = false
  spyOn(mcpClient, 'isMcpConnectionClosed').mockImplementation(client => closed && client.name === name)
  const fetchNext = async (client: MCPServerConnection) => {
    if (client.name === name) return [fresh]
    closed = true
    return [unrelated]
  }
  spyOn(mcpClient, 'fetchToolsForClient').mockImplementation(Object.assign(fetchNext, {
    cache: mcpClient.fetchToolsForClient.cache,
  }))
  const result = await reconcileMcpServers({ [name]: config, plugin_other_service: config }, {
    clients: [], tools: [], configs: {},
  }, f.setState)
  expect(result.response.errors[name]).toContain('closed')
  expect(f.state().mcp.clients.find(c => c.name === name)?.type).toBe('failed')
  expect(f.state().mcp.tools).toEqual([unrelated])
  expect(result.newState.tools).toEqual([unrelated])
})
