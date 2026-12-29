import type { ConfigScope, MCPServerConnection } from '../../services/mcp/types.js'
import type { LoadedPlugin, PluginError } from '../../types/plugin.js'
import type { FlaggedPlugin } from '../../utils/plugins/pluginFlagging.js'
import type { PersistablePluginScope } from '../../utils/plugins/pluginIdentifier.js'

type PluginDisplayScope = PersistablePluginScope | 'builtin'

type PluginItem = {
  type: 'plugin'
  marketplace: string
  scope: PluginDisplayScope
  description?: string
  plugin: LoadedPlugin
  isEnabled: boolean
  errors: PluginError[]
  errorCount: number
  pendingEnable?: boolean
  pendingUpdate?: boolean
  pendingToggle?: 'will-enable' | 'will-disable'
}

type FailedPluginItem = {
  type: 'failed-plugin'
  marketplace: string
  scope: PersistablePluginScope
  errors: PluginError[]
  errorCount: number
}

type FlaggedPluginItem = {
  type: 'flagged-plugin'
  marketplace: string
  scope: 'flagged'
  reason: 'delisted'
  text: string
  flaggedAt: FlaggedPlugin['flaggedAt']
}

type McpItem = {
  type: 'mcp'
  description?: string
  client: MCPServerConnection
  status: MCPServerConnection['type']
} & (
  // Child rows share the plugin's display group. The connection keeps its config scope.
  | { indented: true; scope: PluginDisplayScope }
  | { indented?: false; scope: ConfigScope }
)

export type UnifiedInstalledItem = {
  id: string
  name: string
} & (PluginItem | FailedPluginItem | FlaggedPluginItem | McpItem)
