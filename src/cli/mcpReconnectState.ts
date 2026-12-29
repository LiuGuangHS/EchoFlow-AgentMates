import type { AppState } from '../state/AppStateStore.js'
import type { Tools } from '../Tool.js'
import type {
  MCPServerConnection,
  ScopedMcpServerConfig,
} from '../services/mcp/types.js'
import { getMcpPrefix } from '../services/mcp/mcpStringUtils.js'
import { commandBelongsToServer } from '../services/mcp/utils.js'

type McpState = AppState['mcp']

export type DynamicMcpState = {
  clients: MCPServerConnection[]
  tools: Tools
  configs: Record<string, ScopedMcpServerConfig>
}

export function disableStaleMcpReconnect(
  name: string,
  config: ScopedMcpServerConfig,
  client: MCPServerConnection,
  mcp: McpState,
  dynamic: DynamicMcpState,
): { mcp: McpState; dynamic: DynamicMcpState } {
  if (client.type === 'connected') void client.cleanup()

  const disabled = { name, type: 'disabled' as const, config }
  const prefix = getMcpPrefix(name)
  const { [name]: _removedResources, ...resources } = mcp.resources

  return {
    mcp: {
      ...mcp,
      clients: mcp.clients.map(existing =>
        existing.name === name ? disabled : existing,
      ),
      tools: mcp.tools.filter(tool => !tool.name?.startsWith(prefix)),
      commands: mcp.commands.filter(
        command => !commandBelongsToServer(command, name),
      ),
      resources,
    },
    dynamic: {
      ...dynamic,
      clients: [
        ...dynamic.clients.filter(existing => existing.name !== name),
        disabled,
      ],
      tools: dynamic.tools.filter(tool => !tool.name?.startsWith(prefix)),
    },
  }
}
