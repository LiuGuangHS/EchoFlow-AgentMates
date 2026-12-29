import '../../../preload.ts'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { render } from 'ink'
import { PassThrough } from 'node:stream'
import { AppStoreContext, type AppStateStore, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { Tool } from '../../Tool.js'
import * as connectorPolicy from '../connectors/toolPolicy.js'
import * as mcp from './client.js'
import * as config from './config.js'
import type { ConnectedMCPServer } from './types.js'
import { useManageMCPConnections } from './useManageMCPConnections.js'

const name = 'inventory'
let store: AppStateStore
let actions: ReturnType<typeof useManageMCPConnections>
let app: ReturnType<typeof render>
const clients: ConnectedMCPServer[] = []

function Harness() {
  actions = useManageMCPConnections(undefined, true)
  return null
}

async function waitFor(ready: () => boolean) {
  const deadline = performance.now() + 1500
  while (!ready() && performance.now() < deadline) await Bun.sleep(5)
  expect(ready()).toBe(true)
}

function names() {
  return store.getState().mcp.tools.map(tool => tool.name)
}

async function connect(initial = 'initial', server = name, pluginSource?: string) {
  // Explicit reconnect invalidates the original inventory before handshaking.
  for (const old of clients) mcp.fetchToolsForClient.cache.delete(mcp.getMcpClientCacheKey(old))
  let list = async () => [initial]
  let resources = async (): Promise<string[]> => []
  let requests = 0
  const result = await mcp.setupSdkMcpClients(
    { [server]: { type: 'sdk', name: server } },
    async (_server, message) => {
      if (!('method' in message) || !('id' in message)) return message
      if (message.method === 'tools/list') {
        requests++
        const tools = (await list()).map(tool => ({ name: tool, inputSchema: { type: 'object' } }))
        return { jsonrpc: '2.0', id: message.id, result: { tools } }
      }
      if (message.method === 'resources/list') {
        const items = (await resources()).map(name => ({ name, uri: `fixture://${name}` }))
        return { jsonrpc: '2.0', id: message.id, result: { resources: items } }
      }
      return {
        jsonrpc: '2.0', id: message.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
          serverInfo: { name, version: '1' },
        },
      }
    },
  )
  const client = result.clients[0]
  if (client?.type !== 'connected') throw new Error(client?.type === 'failed' ? client.error : 'Fixture SDK handshake failed')
  clients.push(client)
  if (pluginSource) {
    mcp.fetchToolsForClient.cache.delete(mcp.getMcpClientCacheKey(client))
    client.config.pluginSource = pluginSource
  }
  return {
    result: { client, tools: result.tools, commands: [] },
    requests: () => requests,
    notify(next: () => Promise<string[]>) {
      list = next
      client.client.transport?.onmessage?.({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    },
    notifyResources(next: () => Promise<string[]>) {
      resources = next
      client.client.transport?.onmessage?.({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' })
    },
  }
}

async function publish(connection: Awaited<ReturnType<typeof connect>>) {
  const { client } = connection.result
  using reconnect = spyOn(mcp, 'reconnectMcpServerImpl').mockResolvedValue(connection.result)
  await actions.reconnectMcpServer(client.name)
  await waitFor(() => store.getState().mcp.clients.some(
    c => c.type === 'connected' && c.client === client.client,
  ))
}

beforeEach(async () => {
  const initial = getDefaultAppState()
  store = createStore(initial)
  store.setState(prev => ({
    ...prev,
    mcp: {
      ...prev.mcp,
      clients: [{ name, type: 'pending', config: { type: 'sdk', name, scope: 'user' } }],
    },
  }))
  app = render(<AppStoreContext.Provider value={store}><Harness /></AppStoreContext.Provider>, {
    stdout: new PassThrough() as unknown as NodeJS.WriteStream,
    stderr: new PassThrough() as unknown as NodeJS.WriteStream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  await Bun.sleep(0)
})

afterEach(async () => {
  app.unmount()
  for (const client of clients.splice(0)) {
    mcp.fetchToolsForClient.cache.delete(mcp.getMcpClientCacheKey(client))
    mcp.fetchResourcesForClient.cache.delete(mcp.getMcpClientCacheKey(client))
    await client.cleanup()
  }
})

test('a refresh replaces only its owner, including unprefixed SDK tools and a valid empty list', async () => {
  const board = await connect()
  await publish(board)
  const initial = board.result.tools[0]!
  const peer: Tool = {
    ...initial, name: 'mcp__inventory__peer__lookup',
    mcpInfo: { serverName: 'inventory__peer', toolName: 'lookup' },
  }
  const override = { ...initial, name: 'lookup' }
  const builtIn = { ...initial, name: 'lookup', isMcp: false, mcpInfo: undefined }
  store.setState(prev => ({
    ...prev, mcp: { ...prev.mcp, tools: [initial, peer, override, builtIn] },
  }))
  board.notify(async () => [])
  await waitFor(() => !names().includes(initial.name))
  expect(names()).toEqual([peer.name, builtIn.name])
  expect(store.getState().mcp.tools[1]).toBe(builtIn)
})

test('a rejected connector policy keeps the published list and a later filtered empty result clears it', async () => {
  const board = await connect('initial', 'plugin:office-inventory:service', 'office-inventory@echoflow-connectors')
  const client = board.result.client
  store.setState(prev => ({
    ...prev, mcp: { ...prev.mcp, clients: [{ type: 'pending', name: client.name, config: client.config }] },
  }))
  using policy = spyOn(connectorPolicy, 'connectorToolPolicy')
    .mockImplementationOnce(() => { throw new Error('Cannot read connector tool settings') })
    .mockReturnValue({ enabled: true, disabled: new Set(['hidden']) })
  await publish(board)
  board.notify(async () => ['hidden'])
  await waitFor(() => policy.mock.calls.length === 1)
  await Bun.sleep(40)
  expect(names()).toEqual(['mcp__plugin_office-inventory_service__initial'])
  board.notify(async () => ['hidden'])
  await waitFor(() => names().length === 0)
  expect(policy).toHaveBeenCalledTimes(2)
})

test('coalesces a burst behind one in-flight list and publishes only the trailing result', async () => {
  const board = await connect()
  await publish(board)
  const first = Promise.withResolvers<string[]>()
  const trailing = Promise.withResolvers<string[]>()
  try {
    board.notify(() => first.promise)
    await waitFor(() => board.requests() === 2)
    for (let i = 0; i < 40; i++) board.notify(() => trailing.promise)
    await Bun.sleep(0)
    expect(board.requests()).toBe(2)
    first.resolve(['obsolete'])
    await waitFor(() => board.requests() === 3)
    await Bun.sleep(40)
    expect(names()).toEqual(['mcp__inventory__initial'])
    trailing.resolve(['current'])
    await waitFor(() => names().includes('mcp__inventory__current'))
    expect(names()).toEqual(['mcp__inventory__current'])
    expect(board.requests()).toBe(3)
  } finally {
    first.resolve([])
    trailing.resolve([])
  }
})

test('a successful reconnect exposes the replacement inventory before the command returns', async () => {
  await publish(await connect('old'))
  const current = await connect('new')
  using reconnect = spyOn(mcp, 'reconnectMcpServerImpl').mockResolvedValue(current.result)
  await actions.reconnectMcpServer(name)
  expect(names()).toEqual(['mcp__inventory__new'])
})

test('applies a notification delivered immediately after reconnect', async () => {
  const board = await connect()
  using reconnect = spyOn(mcp, 'reconnectMcpServerImpl').mockResolvedValue(board.result)
  await actions.reconnectMcpServer(name)
  board.notify(async () => ['fresh'])
  await waitFor(() => board.requests() === 2)
  await Bun.sleep(40)
  expect(names()).toEqual(['mcp__inventory__fresh'])
})

test('two reconnects sharing a memoized transport leave its listener usable', async () => {
  const board = await connect()
  using cleanup = spyOn(board.result.client, 'cleanup')
  using reconnect = spyOn(mcp, 'reconnectMcpServerImpl').mockResolvedValue(board.result)
  await Promise.all([actions.reconnectMcpServer(name), actions.reconnectMcpServer(name)])
  expect(cleanup).not.toHaveBeenCalled()
  board.notify(async () => ['fresh'])
  await waitFor(() => names().includes('mcp__inventory__fresh'))
})

test('reusing the same SDK client cannot reactivate a retired notification', async () => {
  const board = await connect()
  await publish(board)
  const pending = Promise.withResolvers<string[]>()
  try {
    board.notify(() => pending.promise)
    await waitFor(() => board.requests() === 2)
    await publish(board)
    pending.resolve(['retired'])
    await Bun.sleep(40)
    expect(names()).toEqual(['mcp__inventory__initial'])
    board.notify(async () => ['fresh'])
    await waitFor(() => names().includes('mcp__inventory__fresh'))
  } finally {
    pending.resolve([])
  }
})

test('a previous transport closing immediately after reconnect cannot stop the new listener', async () => {
  const first = await connect()
  await publish(first)
  const second = await connect('second')
  using reconnect = spyOn(mcp, 'reconnectMcpServerImpl').mockResolvedValue(second.result)
  await actions.reconnectMcpServer(name)
  mcp.notifyMcpConnectionClosed(name, first.result.client.client)
  await Bun.sleep(40)
  expect(names()).toEqual(['mcp__inventory__second'])
  second.notify(async () => ['fresh'])
  await waitFor(() => names().includes('mcp__inventory__fresh'))
})

test('a late manual reconnect cannot replace the newer client or its listener', async () => {
  const first = await connect('first')
  const second = await connect('second')
  using cleanup = spyOn(first.result.client, 'cleanup')
  const pending = Promise.withResolvers<typeof first.result>()
  using reconnect = spyOn(mcp, 'reconnectMcpServerImpl')
    .mockImplementationOnce(() => pending.promise)
    .mockResolvedValue(second.result)
  const slow = actions.reconnectMcpServer(name)
  await actions.reconnectMcpServer(name)
  pending.resolve(first.result)
  await slow
  await Bun.sleep(40)
  expect(names()).toEqual(['mcp__inventory__second'])
  expect(cleanup).toHaveBeenCalledTimes(1)
  second.notify(async () => ['fresh'])
  await waitFor(() => names().includes('mcp__inventory__fresh'))
})

test('an old resource response cannot restore its client and block tool updates', async () => {
  const first = await connect()
  await publish(first)
  const pending = Promise.withResolvers<string[]>()
  let requested = false
  try {
    first.notifyResources(() => {
      requested = true
      return pending.promise
    })
    await waitFor(() => requested)
    const second = await connect('second')
    await publish(second)
    pending.resolve(['retired'])
    await Bun.sleep(40)
    expect(store.getState().mcp.resources[name]).toBeUndefined()
    second.notify(async () => ['fresh'])
    await waitFor(() => names().includes('mcp__inventory__fresh'))
  } finally {
    pending.resolve([])
  }
})

test('removing a dynamic server preserves tools with a longer server prefix', async () => {
  const board = await connect()
  await publish(board)
  const peer = {
    ...board.result.tools[0]!, name: 'mcp__inventory__peer__lookup',
    mcpInfo: { serverName: 'inventory__peer', toolName: 'lookup' },
  }
  store.setState(prev => ({
    ...prev, mcp: {
      ...prev.mcp,
      tools: [...prev.mcp.tools, peer],
      pluginReconnectKey: prev.mcp.pluginReconnectKey + 1,
    },
  }))
  await waitFor(() => !store.getState().mcp.clients.some(c => c.name === name))
  expect(names()).toEqual([peer.name])
})

test.each(['reconnect', 'disable', 'unmount'] as const)(
  'drops in-flight and trailing notifications on %s',
  async transition => {
    let disabled = false
    using check = spyOn(config, 'isMcpServerDisabled').mockImplementation(() => disabled)
    using persist = spyOn(config, 'setMcpServerEnabled').mockImplementation((_name, enabled) => {
      disabled = !enabled
    })
    const previous = await connect()
    await publish(previous)
    const pending = Promise.withResolvers<string[]>()
    try {
      previous.notify(() => pending.promise)
      await waitFor(() => previous.requests() === 2)
      previous.notify(async () => ['stale'])
      await Bun.sleep(0)
      if (transition === 'reconnect') {
        await publish(await connect('current'))
      } else if (transition === 'disable') {
        await actions.toggleMcpServer(name)
        await waitFor(() => store.getState().mcp.clients[0]?.type === 'disabled')
      } else {
        app.unmount()
        await Bun.sleep(0)
      }
      const before = store.getState().mcp
      pending.resolve(['obsolete'])
      await Bun.sleep(40)
      previous.notify(async () => ['late'])
      await Bun.sleep(40)
      expect(previous.requests()).toBe(2)
      expect(store.getState().mcp).toBe(before)
      if (transition === 'reconnect') {
        expect(names()).toEqual(['mcp__inventory__current'])
        expect(await mcp.fetchToolsForClient(clients[1]!)).toEqual(before.tools)
      }
    } finally {
      pending.resolve([])
    }
  },
)
