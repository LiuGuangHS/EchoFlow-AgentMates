import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import {
  fetchMcpMetadata,
  getMcpToolsCommandsAndResources,
  isMcpConnectionClosed,
  setMcpConnectionClosedHandler,
  setupSdkMcpClients,
  waitForPendingToolList,
  watchMcpMetadata,
  watchToolList,
} from '../services/mcp/client.js'
import { isMcpServerDisabledForExecution } from '../services/mcp/config.js'
import type {
  ConnectedMCPServer,
  MCPServerConnection,
  McpSdkServerConfig,
  ScopedMcpServerConfig,
} from '../services/mcp/types.js'
import { excludeCommandsByServer, excludeResourcesByServer, excludeToolsByServer } from '../services/mcp/utils.js'
import { setupVscodeSdkMcp } from '../services/mcp/vscodeSdkMcp.js'
import type { AppStateStore } from '../state/AppStateStore.js'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import { isComputerUseMCPServer } from '../utils/computerUse/common.js'
import { logError } from '../utils/log.js'
import { type McpInventory, replaceMcpConnection } from './mcpReconnectState.js'

type HeadlessStore = Pick<AppStateStore, 'getState' | 'setState'> & Partial<Pick<AppStateStore, 'subscribe'>>

/** Bind list notifications to the actual connection in the print session's store. */
export function bindHeadlessMcp(store: HeadlessStore) {
  const watching = new Map<ConnectedMCPServer, () => void>()
  let closed = false
  let previousClients: MCPServerConnection[] | undefined

  function getClient(name: string) {
    return store.getState().mcp.clients.find(client => client.name === name)
  }

  function sync() {
    const { clients } = store.getState().mcp
    if (closed || clients === previousClients) return
    previousClients = clients
    const current = new Set(clients)
    for (const [client, stop] of watching) {
      if (current.has(client)) continue
      stop()
      watching.delete(client)
    }
    for (const client of clients) {
      if (client.type !== 'connected' || watching.has(client) || isComputerUseMCPServer(client.name)) continue
      const active = (mcp = store.getState().mcp) => {
        if (closed || !mcp.clients.includes(client) || isMcpConnectionClosed(client)) return false
        try {
          return !isMcpServerDisabledForExecution(client.name)
        } catch (error) {
          logError(error)
          return false
        }
      }
      const stopTools = watchToolList(client, active, (tools, isCurrent) => {
        store.setState(prev => {
          if (!isCurrent(prev.mcp)) return prev
          const retained = excludeToolsByServer(prev.mcp.tools, client.name)
          return { ...prev, mcp: { ...prev.mcp, tools: [...retained, ...tools] } }
        })
      })
      const stopMetadata = watchMcpMetadata(client, active, ({ commands, resources }) => {
        store.setState(prev => {
          if (!active(prev.mcp)) return prev
          const mcp = { ...prev.mcp }
          if (commands) mcp.commands = [...excludeCommandsByServer(mcp.commands, client.name), ...commands]
          if (resources) {
            mcp.resources = resources.length
              ? { ...mcp.resources, [client.name]: resources }
              : excludeResourcesByServer(mcp.resources, client.name)
          }
          return { ...prev, mcp }
        })
      })
      watching.set(client, () => {
        stopTools()
        stopMetadata()
      })
    }
  }

  function publish(result: McpInventory) {
    if (closed) return
    store.setState(prev => ({ ...prev, mcp: replaceMcpConnection(prev.mcp, result) }))
    sync()
  }

  // The desktop can stop waiting for startup and install a replacement with
  // the same name. Only the original pending instance may accept that result.
  function settle(expected: MCPServerConnection, result: McpInventory) {
    const { client } = result
    const current = getClient(expected.name)
    if (closed || current !== expected || client.name !== expected.name) {
      if (client.type === 'connected' && !(current?.type === 'connected' && current.client === client.client)) {
        void client.cleanup().catch(logError)
      }
      return
    }
    if (client.type === 'connected') {
      const { name, config } = client
      let refused: MCPServerConnection | undefined
      if (isMcpConnectionClosed(client)) {
        refused = { name, config, type: 'failed', error: 'Connection closed' }
      } else if (config.type !== 'sdk') {
        // Discovery can outlive a settings change. SDK handshakes check their
        // grant separately, including after their metadata round trip.
        try {
          if (isMcpServerDisabledForExecution(name)) refused = { name, config, type: 'disabled' }
        } catch (error) {
          logError(error)
          refused = { name, config, type: 'failed', error: 'Cannot read MCP enablement state' }
        }
      }
      if (refused) {
        void client.cleanup().catch(logError)
        publish({ client: refused, commands: [], tools: [] })
        return refused
      }
    }
    publish(result)
    return client
  }

  const unsubscribeClosed = setMcpConnectionClosedHandler((name, transport) => {
    const current = getClient(name)
    if (closed || current?.type !== 'connected' || current.client !== transport) return
    publish({
      client: { name, type: 'failed', config: current.config, error: 'Connection closed' },
      tools: [], commands: [],
    })
  })
  const unsubscribe = store.subscribe?.(sync)
  const unregisterCleanup = registerCleanup(async () => dispose())
  function dispose() {
    if (closed) return
    closed = true
    unsubscribe?.()
    unsubscribeClosed()
    unregisterCleanup()
    for (const stop of watching.values()) stop()
    watching.clear()
  }

  async function connect(configs: Record<string, ScopedMcpServerConfig>) {
    if (closed) return
    const existing = new Set(store.getState().mcp.clients.map(client => client.name))
    const pending = new Map(Object.entries(configs)
      .filter(([name]) => !existing.has(name))
      .map(([name, config]) => [name, { name, type: 'pending' as const, config }]))
    if (pending.size === 0) return
    store.setState(prev => ({
      ...prev, mcp: { ...prev.mcp, clients: [...prev.mcp.clients, ...pending.values()] },
    }))
    await getMcpToolsCommandsAndResources(result => {
      const expected = pending.get(result.client.name)
      if (expected) settle(expected, result)
    }, Object.fromEntries(Array.from(pending, ([name, c]) => [name, c.config])))
  }

  sync()
  return { getClient, sync, connect, publish, settle, dispose, get closed() { return closed } }
}

/** SDK handshakes share the control reader with their own replies. Keep each
 * handshake independent so an idle peer cannot block a reconnect or removal. */
export function bindSdkMcp(
  pool: ReturnType<typeof bindHeadlessMcp>,
  configs: Record<string, McpSdkServerConfig>,
  io: {
    sendMcpMessage(name: string, message: JSONRPCMessage, signal?: AbortSignal): Promise<JSONRPCMessage | undefined>
  },
) {
  const connections = new Map<string, {
    controller: AbortController
    config: McpSdkServerConfig
    owner: MCPServerConnection
    ready: Promise<MCPServerConnection | undefined>
    pendingLists: Set<string>
  }>()

  function retire(name: string) {
    const binding = connections.get(name)
    connections.delete(name)
    binding?.controller.abort()
  }

  function receive(name: string, message: JSONRPCMessage) {
    const client = pool.getClient(name)
    if (client?.config.type !== 'sdk') return
    if (client.type === 'connected') {
      client.client.transport?.onmessage?.(message)
      return
    }
    const binding = connections.get(name)
    if (binding?.owner === client && 'method' in message && /^notifications\/(tools|prompts|resources)\/list_changed$/.test(message.method)) {
      binding.pendingLists.add(message.method)
    }
  }

  async function connect(
    pending: MCPServerConnection,
    config: McpSdkServerConfig,
    signal: AbortSignal,
  ) {
    const { name } = pending
    const current = () => !signal.aborted && !pool.closed &&
      configs[name] === config && pool.getClient(name) === pending
    let client: MCPServerConnection | undefined
    try {
      const result = await setupSdkMcpClients(
        { [name]: config },
        (server, message) => io.sendMcpMessage(server, message, signal),
      )
      client = result.clients[0] ?? { ...pending, type: 'failed' as const, error: 'Connection failed' }
      if (!current()) return
      const disabled = isMcpServerDisabledForExecution(name)
      const metadata = client.type === 'connected' && !disabled
        ? await fetchMcpMetadata(client)
        : { commands: [] }
      if (!current()) return
      if (disabled || isMcpServerDisabledForExecution(name)) {
        return pool.settle(pending, { client: { ...pending, type: 'disabled' }, tools: [], commands: [] })
      }

      const next = pool.settle(pending, { client, tools: result.tools, ...metadata })
      const binding = connections.get(name)
      if (next?.type === 'connected' && binding?.owner === pending) {
        binding.owner = next
        setupVscodeSdkMcp([next])
        for (const method of binding.pendingLists) receive(name, { jsonrpc: '2.0', method })
        binding.pendingLists.clear()
      }
      return next
    } catch (error) {
      logError(error)
      if (current()) {
        return pool.settle(pending, {
          client: { name, config: pending.config, type: 'failed', error: 'Connection failed' },
          tools: [], commands: [],
        })
      }
    } finally {
      const owner = pool.getClient(name)
      if (client?.type === 'connected' && !(owner?.type === 'connected' && owner.client === client.client)) {
        void client.cleanup().catch(logError)
      }
      if (connections.get(name)?.owner === pending) retire(name)
    }
  }

  function ensure(name: string) {
    const config = configs[name]
    if (pool.closed || !config || isComputerUseMCPServer(name)) return
    const binding = connections.get(name)
    const prior = pool.getClient(name)
    if (binding && binding.config === config && binding.owner === prior &&
        !(prior.type === 'connected' && isMcpConnectionClosed(prior))) return binding.ready
    if (binding) retire(name)
    const pending = { name, type: 'pending' as const, config: { ...config, scope: 'dynamic' as const } }
    pool.publish({ client: pending, tools: [], commands: [] })
    if (prior?.type === 'connected') void prior.cleanup().catch(logError)
    const controller = new AbortController()
    const ready = connect(pending, config, controller.signal)
    connections.set(name, {
      controller, config, owner: pending, ready, pendingLists: new Set(),
    })
    return ready
  }

  async function update() {
    if (pool.closed) return
    await Promise.all(Object.keys(configs).map(name => {
      if (!isMcpServerDisabledForExecution(name)) {
        // The control reader acknowledges notifications before receiving
        // tools/list replies. Synchronize here so that reader stays available.
        return ensure(name)?.then(client => {
          if (client?.type === 'connected' && pool.getClient(name) === client) return waitForPendingToolList(client)
        })
      }
      const prior = pool.getClient(name)
      if (prior?.config.type !== 'sdk' || prior.type === 'disabled') return
      retire(name)
      pool.publish({ client: { name, type: 'disabled', config: prior.config }, tools: [], commands: [] })
      if (prior.type === 'connected') return prior.cleanup().catch(logError)
    }))
  }

  const unregisterCleanup = registerCleanup(async () => dispose())
  function dispose() {
    unregisterCleanup()
    for (const name of connections.keys()) {
      const current = pool.getClient(name)
      retire(name)
      if (current?.config.type === 'sdk' && current.type === 'connected') void current.cleanup().catch(logError)
    }
    pool.dispose()
  }

  return { ensure, update, retire, receive, dispose }
}
