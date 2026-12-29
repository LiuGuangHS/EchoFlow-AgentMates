import type {
  ConfigScope,
  McpClaudeAIProxyServerConfig,
  McpHTTPServerConfig,
  McpSdkServerConfig,
  McpServerConfig,
  MCPServerConnection,
  McpSSEIDEServerConfig,
  McpSSEServerConfig,
  McpStdioServerConfig,
  McpWebSocketIDEServerConfig,
  McpWebSocketServerConfig,
} from '../../services/mcp/types.js'

type ServerInfoBase<Config extends McpServerConfig> = {
  name: string
  client: MCPServerConnection
  scope: ConfigScope
  // Only legacy stdio configs can omit type. Every menu has a transport.
  transport: NonNullable<Config['type']>
  config: Config
}

export type StdioServerInfo = ServerInfoBase<McpStdioServerConfig>
export type WebSocketServerInfo = ServerInfoBase<McpWebSocketServerConfig>
export type SDKServerInfo = ServerInfoBase<McpSdkServerConfig>
export type SSEIDEServerInfo = ServerInfoBase<McpSSEIDEServerConfig>
export type WebSocketIDEServerInfo = ServerInfoBase<McpWebSocketIDEServerConfig>

export type DirectServerInfo =
  | StdioServerInfo
  | WebSocketServerInfo
  | SDKServerInfo
  | SSEIDEServerInfo
  | WebSocketIDEServerInfo

type RemoteServerInfo<
  Config extends McpSSEServerConfig | McpHTTPServerConfig | McpClaudeAIProxyServerConfig,
> = ServerInfoBase<Config> & {
  // The plugin menu can open before authentication has been checked.
  isAuthenticated: boolean | undefined
}

export type SSEServerInfo = RemoteServerInfo<McpSSEServerConfig>
export type HTTPServerInfo = RemoteServerInfo<McpHTTPServerConfig>
export type ClaudeAIServerInfo = RemoteServerInfo<McpClaudeAIProxyServerConfig>

export type ServerInfo =
  | DirectServerInfo
  | SSEServerInfo
  | HTTPServerInfo
  | ClaudeAIServerInfo

// Inline definitions are grouped before their agents start a connection.
export type AgentMcpServerInfo = {
  name: string
  sourceAgents: string[]
} & (
  | { transport: 'stdio'; command: string; url?: never; needsAuth: false }
  | { transport: 'ws'; url: string; command?: never; needsAuth: false }
  | {
      transport: 'http' | 'sse'
      url: string
      command?: never
      needsAuth: true
      isAuthenticated?: boolean
    }
)

export type MCPViewState =
  | { type: 'list'; defaultTab?: 'Claude Code' | 'claude.ai' | 'Agents' }
  | { type: 'server-menu'; server: ServerInfo }
  | { type: 'server-tools'; server: ServerInfo }
  | { type: 'server-tool-detail'; server: ServerInfo; toolIndex: number }
  | { type: 'agent-server-menu'; agentServer: AgentMcpServerInfo }
