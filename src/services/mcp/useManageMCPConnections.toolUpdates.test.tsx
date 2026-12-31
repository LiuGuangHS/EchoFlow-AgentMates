import '../../../preload.ts'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { renderTestTerminal } from '../../../tests/fixtures/terminal.js'
import { AppStoreContext, type AppStateStore, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { Tool } from '../../Tool.js'
import * as connectorPolicy from '../connectors/toolPolicy.js'
import * as mcp from './client.js'
import * as config from './config.js'
import type { ConnectedMCPServer, ScopedMcpServerConfig } from './types.js'
import { useManageMCPConnections } from './useManageMCPConnections.js'

const name = 'inventory'
let store: AppStateStore
let actions: ReturnType<typeof useManageMCPConnections>
let app: ReturnType<typeof renderTestTerminal>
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
  let list: () => Promise<string[] | null> = async () => [initial]
  let resources = async (): Promise<string[]> => [initial]
  let prompts = async (): Promise<string[]> => [initial]
  const reads = { prompts: 0, resources: 0 }
  let requests = 0
  const result = await mcp.setupSdkMcpClients(
    { [server]: { type: 'sdk', name: server } },
    async (_server, message) => {
      if (!('method' in message) || !('id' in message)) return undefined
      if (message.method === 'tools/list') {
        requests++
        const names = await list()
        if (names === null) {
          return { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'List unavailable' } }
        }
        const tools = names.map(tool => ({ name: tool, inputSchema: { type: 'object' } }))
        return { jsonrpc: '2.0', id: message.id, result: { tools } }
      }
      if (message.method === 'resources/list') {
        reads.resources++
        const items = (await resources()).map(name => ({ name, uri: `fixture://${name}` }))
        return { jsonrpc: '2.0', id: message.id, result: { resources: items } }
      }
      if (message.method === 'prompts/list') {
        reads.prompts++
        const items = (await prompts()).map(name => ({ name }))
        return { jsonrpc: '2.0', id: message.id, result: { prompts: items } }
      }
      return {
        jsonrpc: '2.0', id: message.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, prompts: { listChanged: true } },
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
    reads,
    requests: () => requests,
    notify(next: () => Promise<string[] | null>) {
      list = next
      client.client.transport?.onmessage?.({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    },
    notifyResources(next: () => Promise<string[]>) {
      resources = next
      client.client.transport?.onmessage?.({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' })
    },
    notifyPrompts(next: () => Promise<string[]>) {
      prompts = next
      client.client.transport?.onmessage?.({ jsonrpc: '2.0', method: 'notifications/prompts/list_changed' })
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
  app = renderTestTerminal(<AppStoreContext.Provider value={store}><Harness /></AppStoreContext.Provider>)
  await Bun.sleep(0)
})

afterEach(async () => {
  try {
    await app.unmount()
  } finally {
    for (const client of clients.splice(0)) await client.cleanup()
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

test('RPC -32603 preserves the accepted list and cache until a valid empty response', async () => {
  const board = await connect()
  await publish(board)
  const { client } = board.result
  const accepted = await mcp.fetchToolsForClient(client)
  board.notify(async () => null)
  await waitFor(() => board.requests() === 2)
  await Bun.sleep(40)
  expect(names()).toEqual(['mcp__inventory__initial'])
  expect(await mcp.fetchToolsForClient(client)).toBe(accepted)
  board.notify(async () => [])
  await waitFor(() => names().length === 0)
  expect(await mcp.fetchToolsForClient(client)).toEqual([])
  expect(board.requests()).toBe(3)
})

test('a rejected connector policy keeps the published list and a later filtered empty result clears it', async () => {
  const board = await connect('initial', 'plugin:office-inventory:service', 'office-inventory@echoflow-connectors')
  const client = board.result.client
  store.setState(prev => ({
    ...prev, mcp: { ...prev.mcp, clients: [{ type: 'pending', name: client.name, config: client.config }] },
  }))
  expect(await mcp.fetchConnectorToolNames(client)).toEqual(['initial'])
  const before = board.requests()
  using policy = spyOn(connectorPolicy, 'connectorToolPolicy')
    .mockImplementationOnce(() => { throw new Error('Cannot read connector tool settings') })
    .mockReturnValue({ enabled: true, disabled: new Set(['hidden']) })
  await publish(board)
  board.notify(async () => ['hidden'])
  await waitFor(() => policy.mock.calls.length === 1)
  await Bun.sleep(40)
  expect(names()).toEqual(['mcp__plugin_office-inventory_service__initial'])
  expect(await mcp.fetchConnectorToolNames(client)).toEqual(['initial'])
  board.notify(async () => ['hidden'])
  await waitFor(() => names().length === 0)
  expect(policy).toHaveBeenCalledTimes(2)
  expect(await mcp.fetchConnectorToolNames(client)).toEqual(['hidden'])
  expect(board.requests()).toBe(before + 2)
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

test('early notifications coalesce after inventory eviction and subscription', async () => {
  const board = await connect()
  for (let i = 0; i < 10; i++) board.notify(async () => ['fresh'])
  await Bun.sleep(0)
  expect(board.requests()).toBe(1)
  const { client } = board.result
  mcp.fetchToolsForClient.cache.delete(mcp.getMcpClientCacheKey(client))
  await publish(board)
  await waitFor(() => names().includes('mcp__inventory__fresh'))
  expect(await mcp.fetchToolsForClient(client)).toEqual(store.getState().mcp.tools)
  expect(board.requests()).toBe(2)
})

test('a queued notification reaches the listener taking over after discovery', async () => {
  const board = await connect()
  using reconnect = spyOn(mcp, 'reconnectMcpServerImpl').mockResolvedValue(board.result)
  const pending = actions.reconnectMcpServer(name)
  // The SDK picks the handler synchronously and dispatches it in a microtask.
  board.notify(async () => ['fresh'])
  await pending
  await waitFor(() => names().includes('mcp__inventory__fresh'))
  expect(board.requests()).toBe(2)
})

test('eviction during an in-flight refresh preserves the accepted result in the cache', async () => {
  const board = await connect()
  await publish(board)
  const { client } = board.result
  const pending = Promise.withResolvers<string[]>()
  try {
    board.notify(() => pending.promise)
    await waitFor(() => board.requests() === 2)
    mcp.fetchToolsForClient.cache.delete(mcp.getMcpClientCacheKey(client))
    pending.resolve(['current'])
    await waitFor(() => names().includes('mcp__inventory__current'))
    expect(await mcp.fetchToolsForClient(client)).toEqual(store.getState().mcp.tools)
    expect(board.requests()).toBe(2)
  } finally {
    pending.resolve([])
  }
})

test('a failed in-flight read runs exactly one requested trailing refresh', async () => {
  const board = await connect()
  await publish(board)
  const first = Promise.withResolvers<null>()
  try {
    board.notify(() => first.promise)
    await waitFor(() => board.requests() === 2)
    for (let i = 0; i < 10; i++) board.notify(async () => ['current'])
    await Bun.sleep(0)
    expect(board.requests()).toBe(2)
    first.resolve(null)
    await waitFor(() => names().includes('mcp__inventory__current'))
    expect(board.requests()).toBe(3)
  } finally {
    first.resolve(null)
  }
})

test('resource notification during startup survives the gap before the first publication', async () => {
  const board = await connect('first')
  const initial = await mcp.fetchMcpMetadata(board.result.client)
  expect(initial.resources[0]?.name).toBe('first')
  board.notifyResources(async () => ['second'])
  await Bun.sleep(0)
  await publish(board)
  await waitFor(() => store.getState().mcp.resources[name]?.[0]?.name === 'second')
  expect((await mcp.fetchResourcesForClient(board.result.client))[0]?.name).toBe('second')
})

test.each(['empty', 'error'] as const)('a late %s cannot replace newer resources or prompts in the store or cache', async late => {
  const board = await connect()
  const { client } = board.result
  await publish(board)
  const pending = Promise.withResolvers<string[]>()
  try {
    board.notifyResources(() => pending.promise)
    await waitFor(() => board.reads.resources === 1)
    board.notifyPrompts(() => pending.promise)
    await Bun.sleep(0)
    board.notifyResources(async () => ['fresh'])
    board.notifyPrompts(async () => ['current'])
    await Bun.sleep(40)
    const current = store.getState().mcp
    expect(current.resources[name]?.map(item => item.name)).toEqual(['fresh'])
    expect(current.commands.map(command => command.name)).toEqual(['mcp__inventory__current'])
    expect(board.reads).toEqual({ resources: 2, prompts: 2 })

    if (late === 'empty') pending.resolve([])
    else pending.reject(new Error('late failure'))
    await Bun.sleep(40)
    expect(store.getState().mcp).toBe(current)
    expect(await mcp.fetchResourcesForClient(client)).toEqual(current.resources[name]!)
    expect(await mcp.fetchCommandsForClient(client)).toEqual(current.commands)
    expect(board.reads).toEqual({ resources: 2, prompts: 2 })
  } finally {
    pending.resolve([])
  }
})

test('failed list changes retain accepted snapshots and the next empty lists remove them', async () => {
  const board = await connect()
  const { client } = board.result
  await publish(board)
  board.notifyResources(async () => ['kept'])
  board.notifyPrompts(async () => ['kept'])
  await waitFor(() => !!store.getState().mcp.resources[name] && store.getState().mcp.commands.length === 1)
  const accepted = store.getState().mcp
  const cached = await mcp.fetchResourcesForClient(client)
  const commands = await mcp.fetchCommandsForClient(client)
  board.notifyResources(async () => { throw new Error('unavailable') })
  board.notifyPrompts(async () => { throw new Error('unavailable') })
  await waitFor(() => board.reads.resources === 2 && board.reads.prompts === 2)
  await Bun.sleep(40)
  expect(store.getState().mcp).toBe(accepted)
  expect(await mcp.fetchResourcesForClient(client)).toBe(cached)
  expect(await mcp.fetchCommandsForClient(client)).toBe(commands)
  board.notifyResources(async () => [])
  board.notifyPrompts(async () => [])
  await waitFor(() => !Object.hasOwn(store.getState().mcp.resources, name) && !store.getState().mcp.commands.length)
  expect(await mcp.fetchResourcesForClient(client)).toEqual([])
  expect(await mcp.fetchCommandsForClient(client)).toEqual([])
  expect(board.reads).toEqual({ resources: 3, prompts: 3 })
})

test('republishing a memoized client on reload retires requests from its first publication', async () => {
  const board = await connect()
  const { client } = board.result
  const snapshot = await mcp.fetchMcpMetadata(client)
  await publish(board)
  const pending = Promise.withResolvers<string[]>()
  try {
    board.notifyResources(() => pending.promise)
    board.notifyPrompts(() => pending.promise)
    board.notify(() => pending.promise)
    await waitFor(() => board.reads.resources === 2 && board.requests() === 2)
    using load = spyOn(mcp, 'getMcpToolsCommandsAndResources').mockImplementation(async publish => {
      publish({ ...board.result, ...snapshot })
    })
    store.setState(prev => ({ ...prev, authVersion: prev.authVersion + 1 }))
    await waitFor(() => store.getState().mcp.resources[name]?.[0]?.name === 'initial')
    const accepted = store.getState().mcp
    pending.resolve(['retired'])
    await Bun.sleep(40)
    expect(store.getState().mcp.resources[name]?.[0]?.name).toBe('initial')
    expect(store.getState().mcp).toBe(accepted)
    expect(await mcp.fetchCommandsForClient(client)).toEqual(snapshot.commands)
    expect(await mcp.fetchResourcesForClient(client)).toEqual(snapshot.resources)
    expect(await mcp.fetchToolsForClient(client)).toEqual(board.result.tools)
    board.notifyResources(async () => [])
    board.notifyPrompts(async () => [])
    board.notify(async () => ['fresh'])
    await waitFor(() => !store.getState().mcp.resources[name] && !store.getState().mcp.commands.length &&
      names().includes('mcp__inventory__fresh'))
  } finally {
    pending.resolve([])
  }
})

test('a successful reconnect exposes the replacement inventory before the command returns', async () => {
  await publish(await connect('old'))
  const current = await connect('new')
  using reconnect = spyOn(mcp, 'reconnectMcpServerImpl').mockResolvedValue(current.result)
  await actions.reconnectMcpServer(name)
  expect(names()).toEqual(['mcp__inventory__new'])
})

test('a client that closed before reconnect publication cannot restore its tools', async () => {
  const board = await connect()
  await board.result.client.client.close()
  using reconnect = spyOn(mcp, 'reconnectMcpServerImpl').mockResolvedValue(board.result)
  const result = await actions.reconnectMcpServer(name)
  expect(store.getState().mcp.clients[0]?.type).toBe('failed')
  expect(result.client.type).toBe('failed')
  expect(result.tools).toEqual([])
  expect(names()).toEqual([])
})

test.each(['disable', 'remove'])('a pending handshake is cancelled immediately on %s', async transition => {
  const server: ScopedMcpServerConfig = {
    type: 'stdio', command: process.execPath, args: ['--no-env-file', '--no-install'], scope: 'dynamic',
  }
  store.setState(prev => ({
    ...prev, mcp: { ...prev.mcp, clients: [{ type: 'pending', name, config: server }] },
  }))
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  using handshake = spyOn(Client.prototype, 'connect').mockImplementation(() => {
    started.resolve()
    return release.promise
  })
  using close = spyOn(Client.prototype, 'close')
  let disabled = false
  using check = spyOn(config, 'isMcpServerDisabled').mockImplementation(() => disabled)
  using persist = spyOn(config, 'setMcpServerEnabled').mockImplementation((_name, enabled) => {
    disabled = !enabled
  })
  const connecting = mcp.connectToServer(name, server)
  try {
    await started.promise
    if (transition === 'disable') {
      await actions.toggleMcpServer(name)
      await waitFor(() => store.getState().mcp.clients[0]?.type === 'disabled')
    } else {
      store.setState(prev => ({ ...prev, mcp: { ...prev.mcp, pluginReconnectKey: prev.mcp.pluginReconnectKey + 1 } }))
      await waitFor(() => !store.getState().mcp.clients.length)
    }
    expect(close).toHaveBeenCalledTimes(1)
    expect(mcp.connectToServer.cache.has(mcp.getServerCacheKey(name, server))).toBe(false)
    release.resolve()
    expect((await connecting).type).not.toBe('connected')
  } finally {
    release.resolve()
    await connecting
    await mcp.clearServerCache(name, server)
  }
})

test('a manual reconnect reports a disable that wins during discovery', async () => {
  const board = await connect()
  const pending = Promise.withResolvers<typeof board.result>()
  using reconnect = spyOn(mcp, 'reconnectMcpServerImpl').mockImplementationOnce(() => pending.promise)
  const result = actions.reconnectMcpServer(name)
  using disabled = spyOn(config, 'isMcpServerDisabled').mockReturnValue(true)
  pending.resolve(board.result)
  const outcome = await result
  expect(outcome.client.type).toBe('disabled')
  expect(outcome.tools).toEqual([])
  expect(outcome.commands).toEqual([])
  expect(store.getState().mcp.clients[0]?.type).toBe('disabled')
  expect(mcp.isMcpConnectionClosed(board.result.client)).toBe(true)
  expect(names()).toEqual([])
})

test('unmount releases a late reconnect without publishing its early notification', async () => {
  const board = await connect()
  const pending = Promise.withResolvers<typeof board.result>()
  using reconnect = spyOn(mcp, 'reconnectMcpServerImpl').mockImplementationOnce(() => pending.promise)
  const result = actions.reconnectMcpServer(name)
  board.notify(async () => ['stale'])
  await app.unmount()
  const before = store.getState().mcp
  pending.resolve(board.result)
  expect((await result).client.type).toBe('failed')
  expect(mcp.isMcpConnectionClosed(board.result.client)).toBe(true)
  expect(board.requests()).toBe(1)
  expect(store.getState().mcp).toBe(before)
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
  expect((await slow).client.type).toBe('failed')
  await Bun.sleep(40)
  expect(names()).toEqual(['mcp__inventory__second'])
  expect(cleanup).toHaveBeenCalledTimes(1)
  second.notify(async () => ['fresh'])
  await waitFor(() => names().includes('mcp__inventory__fresh'))
})

test('unmount does not clear a replacement close registration', async () => {
  const board = await connect()
  const received: string[] = []
  mcp.setMcpConnectionClosedHandler(server => received.push(server))
  try {
    await app.unmount()
    mcp.notifyMcpConnectionClosed(name, board.result.client.client)
    expect(received).toEqual([name])
  } finally {
    mcp.setMcpConnectionClosedHandler(undefined)
  }
})

test.each(['notification', 'reconnect'] as const)(
  'an empty resource list removes its key and preserves its neighbor on %s',
  async source => {
    const board = await connect()
    await publish(board)
    const peer = 'inventory__peer'
    const neighbor = [{ name: 'kept', uri: 'fixture://kept', server: peer }]
    store.setState(prev => ({
      ...prev, mcp: { ...prev.mcp, resources: { ...prev.mcp.resources, [peer]: neighbor } },
    }))
    board.notifyResources(async () => ['old'])
    await waitFor(() => store.getState().mcp.resources[name]?.[0]?.name === 'old')
    const previous = store.getState().mcp.resources
    // Full discovery omits empty resources; a notification returns an empty array.
    if (source === 'reconnect') await publish(await connect('new'))
    else board.notifyResources(async () => [])
    await waitFor(() => store.getState().mcp.resources !== previous)
    const resources = store.getState().mcp.resources
    expect(resources[peer]).toEqual(neighbor)
    expect(Object.hasOwn(resources, name)).toBe(false)
  },
)

test.each(['cached', 'evicted'])('a newer SDK handshake retires old listeners before its first metadata read (%s)', async cache => {
  const previous = await connect('old')
  await publish(previous)
  if (cache === 'evicted') mcp.fetchToolsForClient.cache.delete(mcp.getMcpClientCacheKey(previous.result.client))
  const current = await connect('new')
  previous.notify(async () => ['retired'])
  previous.notifyResources(async () => ['retired'])
  previous.notifyPrompts(async () => ['retired'])
  await Bun.sleep(40)
  expect(previous.reads).toEqual({ resources: 0, prompts: 0 })
  expect(previous.requests()).toBe(1)
  expect(store.getState().mcp.resources[name]).toBeUndefined()
  expect(store.getState().mcp.commands).toEqual([])
  const snapshot = await mcp.fetchMcpMetadata(current.result.client)
  await publish(current)
  await previous.result.client.cleanup()
  expect(await mcp.fetchResourcesForClient(current.result.client)).toEqual(snapshot.resources)
  expect(await mcp.fetchCommandsForClient(current.result.client)).toEqual(snapshot.commands)
  current.notifyPrompts(async () => ['live'])
  await waitFor(() => store.getState().mcp.commands[0]?.name === 'mcp__inventory__live')
})

test('a retired subscription cannot flush its queued result on a reused SDK object', async () => {
  const board = await connect()
  await publish(board)
  const { client } = board.result
  board.notifyResources(async () => ['retired'])
  await Bun.sleep(0)
  expect(board.reads.resources).toBe(1)
  const changes: string[] = []
  const stop = mcp.watchMcpMetadata(client, () => true, ({ resources }) => {
    if (resources) changes.push(...resources.map(resource => resource.name))
  })
  try {
    board.notifyResources(async () => ['active'])
    await Bun.sleep(40)
    expect(changes).toEqual(['active'])
    expect(store.getState().mcp.resources[name]).toBeUndefined()
    expect((await mcp.fetchResourcesForClient(client))[0]?.name).toBe('active')
  } finally {
    stop()
  }
})

test('removing a pending server discards its queued discovery batch', async () => {
  const board = await connect()
  const { client } = board.result
  using load = spyOn(mcp, 'getMcpToolsCommandsAndResources').mockImplementationOnce(async publish => {
    publish(board.result)
    store.setState(prev => ({ ...prev, mcp: { ...prev.mcp, pluginReconnectKey: prev.mcp.pluginReconnectKey + 1 } }))
  })
  store.setState(prev => ({
    ...prev, authVersion: prev.authVersion + 1,
    mcp: { ...prev.mcp, clients: [{ name, type: 'pending', config: client.config }] },
  }))
  await waitFor(() => load.mock.calls.length > 1)
  await Bun.sleep(40)
  expect(store.getState().mcp.clients.map(c => c.name)).toEqual([])
  expect(names()).toEqual([])
})

test('a connection closed before the first batch is flushed cannot publish a live inventory', async () => {
  const board = await connect()
  using load = spyOn(mcp, 'getMcpToolsCommandsAndResources').mockImplementation(async publish => {
    publish(board.result)
    await board.result.client.cleanup()
  })
  store.setState(prev => ({ ...prev, authVersion: prev.authVersion + 1 }))
  await waitFor(() => mcp.isMcpConnectionClosed(board.result.client))
  await Bun.sleep(40)
  expect(store.getState().mcp.clients[0]?.type).toBe('failed')
  expect(names()).toEqual([])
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
        await app.unmount()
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
