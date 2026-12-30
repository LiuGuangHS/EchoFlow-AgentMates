import type { AppState } from '../state/AppStateStore.js'
import type { Tools } from '../Tool.js'
import type { reconnectMcpServerImpl } from '../services/mcp/client.js'
import type {
  MCPServerConnection,
  ScopedMcpServerConfig,
} from '../services/mcp/types.js'
import { excludeCommandsByServer, excludeResourcesByServer, excludeToolsByServer } from '../services/mcp/utils.js'
import { ListMcpResourcesTool } from '../tools/ListMcpResourcesTool/ListMcpResourcesTool.js'
import { ReadMcpResourceTool } from '../tools/ReadMcpResourceTool/ReadMcpResourceTool.js'
import { logError } from '../utils/log.js'

type McpState = AppState['mcp']
export type McpInventory = Awaited<ReturnType<typeof reconnectMcpServerImpl>>

export type DynamicMcpState = {
  clients: MCPServerConnection[]
  tools: Tools
  configs: Record<string, ScopedMcpServerConfig>
}

// Resource tools are shared by all resource-capable process clients. They
// belong to the pool even if the original client has since disconnected.
function reconcileResourceTools(clients: McpState['clients'], tools: McpState['tools']) {
  const owned = tools.filter(tool => tool !== ListMcpResourcesTool && tool !== ReadMcpResourceTool)
  if (clients.some(c => c.type === 'connected' && c.capabilities?.resources)) {
    owned.push(ListMcpResourcesTool, ReadMcpResourceTool)
  }
  return owned
}

export function removeMcpConnection(mcp: McpState, name: string): McpState {
  const clients = mcp.clients.filter(client => client.name !== name)
  return {
    ...mcp,
    clients,
    tools: reconcileResourceTools(clients, excludeToolsByServer(mcp.tools, name)),
    commands: excludeCommandsByServer(mcp.commands, name),
    resources: excludeResourcesByServer(mcp.resources, name),
  }
}

export function replaceMcpConnection(mcp: McpState, result: McpInventory): McpState {
  const { client, tools, commands, resources } = result
  const { name } = client
  const clients = mcp.clients.some(c => c.name === name)
    ? mcp.clients.map(c => c.name === name ? client : c)
    : [...mcp.clients, client]
  return {
    ...mcp,
    clients,
    tools: reconcileResourceTools(clients, [...excludeToolsByServer(mcp.tools, name), ...tools]),
    commands: [...excludeCommandsByServer(mcp.commands, name), ...commands],
    resources: resources?.length
      ? { ...mcp.resources, [name]: resources }
      : excludeResourcesByServer(mcp.resources, name),
  }
}

export function disableStaleMcpReconnect(
  name: string,
  config: ScopedMcpServerConfig,
  client: MCPServerConnection,
  mcp: McpState,
  dynamic: DynamicMcpState,
): { mcp: McpState; dynamic: DynamicMcpState } {
  if (client.type === 'connected') void client.cleanup().catch(logError)

  const disabled = { name, type: 'disabled' as const, config }
  return {
    mcp: mcp.clients.some(c => c.name === name)
      ? replaceMcpConnection(mcp, { client: disabled, tools: [], commands: [] })
      : removeMcpConnection(mcp, name),
    dynamic: dynamic.clients.some(c => c.name === name) ? {
      ...dynamic,
      clients: [
        ...dynamic.clients.filter(existing => existing.name !== name),
        disabled,
      ],
      tools: excludeToolsByServer(dynamic.tools, name),
    } : dynamic,
  }
}
