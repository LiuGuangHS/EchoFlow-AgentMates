import '../../../preload.ts'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { renderTestTerminal } from '../../../tests/fixtures/terminal.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as connectorPolicy from '../connectors/toolPolicy.js'
import * as mcp from './client.js'
import type { ConnectedMCPServer, ScopedMcpServerConfig } from './types.js'
import { useManageMCPConnections } from './useManageMCPConnections.js'

const name = 'inventory'
const clients: ConnectedMCPServer[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) await client.cleanup()
})

async function waitFor(ready: () => boolean) {
  const deadline = performance.now() + 1500
  while (!ready() && performance.now() < deadline) await Bun.sleep(5)
  expect(ready()).toBe(true)
}

test('terminal stdio tool discovery receives an early notification on startup and reconnect', async () => {
  // Hold prompts/list until the client has received both the first tool list
  // and the change notification. Pings order delivery across stdio chunks.
  const fixture = `
    import { createInterface } from 'node:readline'
    const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }))
    let reads = 0
    let promptId
    let listed = false
    for await (const line of createInterface({ input: process.stdin })) {
      const { method, id, params } = JSON.parse(line)
      if (method === 'initialize') {
        send({ id, result: {
          protocolVersion: params.protocolVersion, serverInfo: { name: 'inventory', version: '1' },
          capabilities: { tools: { listChanged: true }, prompts: {} },
        } })
      } else if (method === 'tools/list') {
        const tool = { name: 'version' + (++reads), inputSchema: { type: 'object' } }
        send({ id, result: { tools: [tool] } })
        if (reads === 1) send({ id: 'tools-read', method: 'ping' })
      } else if (method === 'prompts/list') {
        promptId = id
      } else if (id === 'tools-read') {
        listed = true
      } else if (id === 'notified') {
        send({ id: promptId, result: { prompts: [] } })
      }
      if (listed && promptId !== undefined) {
        listed = false
        send({ method: 'notifications/tools/list_changed' })
        send({ id: 'notified', method: 'ping' })
      }
    }
  `
  const config: ScopedMcpServerConfig = {
    type: 'stdio', command: process.execPath,
    args: ['--no-env-file', '--no-install', '-e', fixture], scope: 'dynamic',
  }
  const configs = { [name]: config }
  const store = createStore(getDefaultAppState())
  let actions!: ReturnType<typeof useManageMCPConnections>
  function Harness() {
    actions = useManageMCPConnections(configs, true)
    return null
  }
  async function currentList() {
    await waitFor(() => store.getState().mcp.tools[0]?.name === 'mcp__inventory__version2')
    const client = store.getState().mcp.clients[0]
    if (client?.type !== 'connected') throw new Error('Expected a connected stdio fixture')
    expect(await mcp.fetchToolsForClient(client)).toEqual(store.getState().mcp.tools)
    return client.client
  }
  try {
    await using app = renderTestTerminal(<AppStoreContext.Provider value={store}><Harness /></AppStoreContext.Provider>)
    const initial = await currentList()
    const next = await actions.reconnectMcpServer(name)
    expect(next.client.type).toBe('connected')
    expect(await currentList()).not.toBe(initial)
  } finally {
    await mcp.clearServerCache(name, config)
  }
})

// A replacement SDK connection can start while its predecessor is still live.
async function openSdk(initial: string, options: {
  server?: string
  pluginSource?: string
  handshake?: Promise<void>
  withoutTools?: boolean
  paged?: boolean
} = {}) {
  const { server = name, pluginSource, handshake, withoutTools } = options
  let list: () => Promise<string[] | null> = async () => [initial]
  let resources = async (): Promise<string[]> => [initial]
  let requests = 0
  const result = await mcp.setupSdkMcpClients(
    { [server]: { type: 'sdk', name: server } },
    async (_server, message) => {
      if (!('method' in message) || !('id' in message)) return undefined
      if (message.method === 'initialize' && handshake) await handshake
      if (message.method === 'tools/list') {
        requests++
        const cursor = message.params?.cursor
        const names = await list()
        if (options.paged && !cursor) {
          const first = { name: 'first', inputSchema: { type: 'object' } }
          return { jsonrpc: '2.0', id: message.id, result: { tools: [first], nextCursor: 'page2' } }
        }
        if (names === null) {
          return { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'List unavailable' } }
        }
        const tools = names.map(tool => ({ name: tool, inputSchema: { type: 'object' } }))
        return { jsonrpc: '2.0', id: message.id, result: { tools, ...(names.includes('loop') && { nextCursor: 'page2' }) } }
      }
      if (message.method === 'resources/list') {
        const items = (await resources()).map(name => ({ name, uri: `fixture://${name}` }))
        return { jsonrpc: '2.0', id: message.id, result: { resources: items } }
      }
      return {
        jsonrpc: '2.0', id: message.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            ...(!withoutTools && { tools: { listChanged: true } }),
            resources: { listChanged: true },
          },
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
    notify(next: () => Promise<string[] | null>) {
      list = next
      client.client.transport?.onmessage?.({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    },
    notifyResources(next: () => Promise<string[]>) {
      resources = next
      client.client.transport?.onmessage?.({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' })
    },
  }
}

test('an early tools notification survives eviction and queued dispatch to the first watcher', async () => {
  const board = await openSdk('initial')
  const { client } = board.result
  for (let i = 0; i < 8; i++) board.notify(async () => ['fresh'])
  await Bun.sleep(0)
  expect(board.requests()).toBe(1)
  mcp.fetchToolsForClient.cache.delete(mcp.getMcpClientCacheKey(client))
  const received: string[] = []
  const stop = mcp.watchToolList(client, () => true, tools => received.push(...tools.map(t => t.name)))
  try {
    await waitFor(() => received.length === 1)
    expect(received).toEqual(['mcp__inventory__fresh'])
    expect((await mcp.fetchToolsForClient(client)).map(t => t.name)).toEqual(received)
    expect(board.requests()).toBe(2)
  } finally {
    stop()
  }
})

test('only complete pages replace a cached inventory after a failed page or repeated cursor', async () => {
  const board = await openSdk('last', { paged: true })
  const { client, tools } = board.result
  expect(tools.map(tool => tool.name)).toEqual(['mcp__inventory__first', 'mcp__inventory__last'])
  const received: string[][] = []
  const stop = mcp.watchToolList(client, () => true, tools => received.push(tools.map(t => t.name)))
  try {
    const accepted = await mcp.fetchToolsForClient(client)
    for (const response of [null, ['loop']]) {
      const before = board.requests()
      board.notify(async () => response)
      await waitFor(() => board.requests() >= before + 2)
      await Bun.sleep(0)
      expect(received).toEqual([])
      expect(await mcp.fetchToolsForClient(client)).toBe(accepted)
    }
    board.notify(async () => ['fresh'])
    await waitFor(() => received.length === 1)
    expect(received).toEqual([['mcp__inventory__first', 'mcp__inventory__fresh']])
  } finally {
    stop()
  }
})

test('a failed in-flight RPC runs one trailing refresh and a valid empty list clears the cache', async () => {
  const board = await openSdk('initial')
  const { client } = board.result
  const initial = await mcp.fetchToolsForClient(client)
  const accepted: Array<() => boolean> = []
  const stop = mcp.watchToolList(client, () => true, (_, current) => accepted.push(current))
  const first = Promise.withResolvers<null>()
  try {
    board.notify(() => first.promise)
    await waitFor(() => board.requests() === 2)
    for (let i = 0; i < 10; i++) board.notify(async () => ['current'])
    await Bun.sleep(0)
    expect(await mcp.fetchToolsForClient(client)).toBe(initial)
    first.resolve(null)
    await waitFor(() => accepted.length === 1)
    expect(board.requests()).toBe(3)
    const fresh = await mcp.fetchToolsForClient(client)
    board.notify(async () => null)
    await waitFor(() => board.requests() === 4)
    await Bun.sleep(0)
    expect(accepted.map(valid => valid())).toEqual([true])
    expect(await mcp.fetchToolsForClient(client)).toBe(fresh)
    board.notify(async () => [])
    await waitFor(() => accepted.length === 2)
    expect(accepted.map(valid => valid())).toEqual([false, true])
    expect(await mcp.fetchToolsForClient(client)).toEqual([])
  } finally {
    first.resolve(null)
    stop()
  }
  expect(accepted.map(valid => valid())).toEqual([false, false])
})

test('a rejected connector policy preserves the raw list until a filtered empty success', async () => {
  const board = await openSdk('initial', {
    server: 'plugin:office-inventory:service', pluginSource: 'office-inventory@echoflow-connectors',
  })
  const { client } = board.result
  expect(await mcp.fetchConnectorToolNames(client)).toEqual(['initial'])
  using policy = spyOn(connectorPolicy, 'connectorToolPolicy')
    .mockImplementationOnce(() => { throw new Error('Unreadable policy') })
    .mockReturnValue({ enabled: true, disabled: new Set(['hidden']) })
  const received: string[][] = []
  const stop = mcp.watchToolList(client, () => true, tools => received.push(tools.map(t => t.name)))
  try {
    board.notify(async () => ['hidden'])
    await waitFor(() => policy.mock.calls.length === 1)
    expect(received).toEqual([])
    expect(await mcp.fetchConnectorToolNames(client)).toEqual(['initial'])
    board.notify(async () => ['hidden'])
    await waitFor(() => received.length === 1)
    expect(received).toEqual([[]])
    expect(await mcp.fetchConnectorToolNames(client)).toEqual(['hidden'])
  } finally {
    stop()
  }
})

test('late listener disposal preserves its replacement and SDK closure invalidates it', async () => {
  const board = await openSdk('initial')
  const { client } = board.result
  const received: string[] = []
  const listen = () => mcp.watchToolList(client, () => true, tools => {
    received.push(...tools.map(tool => tool.name))
  })
  const previous = listen()
  const stop = listen()
  try {
    previous()
    previous()
    board.notify(async () => ['fresh'])
    await waitFor(() => received.length > 0)
    expect(received).toEqual(['mcp__inventory__fresh'])
    expect(mcp.isMcpConnectionClosed(client)).toBe(false)
    await client.client.close()
    expect(mcp.isMcpConnectionClosed(client)).toBe(true)
    expect(await mcp.fetchToolsForClient(client)).toEqual([])
    expect(mcp.fetchToolsForClient.cache.has(mcp.getMcpClientCacheKey(client))).toBe(false)
  } finally {
    stop()
  }
})

test('a same-config replacement keeps its cache and listener after a late list and cleanup', async () => {
  const old = await openSdk('old')
  const late = Promise.withResolvers<string[]>()
  const published: string[] = []
  const listen = (client: ConnectedMCPServer) => mcp.watchToolList(client, () => true, tools => {
    published.push(...tools.map(tool => tool.name))
  })
  const stopOld = listen(old.result.client)
  try {
    old.notify(() => late.promise)
    await waitFor(() => old.requests() === 2)
    const next = await openSdk('new')
    const stopNext = listen(next.result.client)
    try {
      late.resolve(['retired'])
      await Bun.sleep(0)
      await old.result.client.cleanup()
      expect(published).toEqual([])
      expect((await mcp.fetchToolsForClient(next.result.client)).map(tool => tool.name)).toEqual(['mcp__inventory__new'])
      expect(next.requests()).toBe(1)
      next.notify(async () => ['fresh'])
      await waitFor(() => published.length > 0)
      expect(published).toEqual(['mcp__inventory__fresh'])
    } finally {
      stopNext()
    }
  } finally {
    late.resolve([])
    stopOld()
  }
})

test('same-config metadata belongs to the current handshake even if an older client finishes last', async () => {
  const handshake = Promise.withResolvers<void>()
  const slow = openSdk('old', { handshake: handshake.promise })
  try {
    const active = await openSdk('new')
    const current = await mcp.fetchResourcesForClient(active.result.client)
    expect(current.map(item => item.name)).toEqual(['new'])
    handshake.resolve()
    const old = await slow
    expect((await mcp.fetchResourcesForClient(old.result.client)).map(item => item.name)).toEqual(['old'])
    await old.result.client.cleanup()
    expect(await mcp.fetchResourcesForClient(active.result.client)).toBe(current)
    const next = await openSdk('replacement')
    expect((await mcp.fetchResourcesForClient(next.result.client)).map(item => item.name)).toEqual(['replacement'])
    await active.result.client.cleanup()
    expect(await mcp.fetchResourcesForClient(active.result.client)).toEqual([])
  } finally {
    handshake.resolve()
    await slow
  }
})

test('a resource change during startup reaches the first metadata subscription', async () => {
  const board = await openSdk('first')
  const { client } = board.result
  const initial = await mcp.fetchMcpMetadata(client)
  expect(initial.resources[0]?.name).toBe('first')
  board.notifyResources(async () => ['second'])
  await Bun.sleep(0)
  const changes: string[] = []
  const stop = mcp.watchMcpMetadata(client, () => true, ({ resources }) => {
    if (resources) changes.push(...resources.map(item => item.name))
  })
  try {
    await waitFor(() => changes.length > 0)
    expect(changes).toEqual(['second'])
    expect((await mcp.fetchResourcesForClient(client))[0]?.name).toBe('second')
  } finally {
    stop()
  }
})

test('a late same-config SDK handshake cannot reuse or evict the newer list', async () => {
  const handshake = Promise.withResolvers<void>()
  const slow = openSdk('old', { handshake: handshake.promise })
  try {
    const current = await openSdk('new')
    handshake.resolve()
    const old = await slow
    expect(old.result.tools.map(tool => tool.name)).toEqual(['mcp__inventory__old'])
    await old.result.client.cleanup()
    expect(await mcp.fetchToolsForClient(current.result.client)).toEqual(current.result.tools)
    expect(current.requests()).toBe(1)
    const empty = await openSdk('unused', { withoutTools: true })
    expect(await mcp.fetchToolsForClient(empty.result.client)).toEqual([])
    expect(empty.requests()).toBe(0)
  } finally {
    handshake.resolve()
    await slow
  }
})
