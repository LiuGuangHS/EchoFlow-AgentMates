import { expect, expectTypeOf, test } from 'bun:test'
import {
  type ConfigScope,
  type McpClaudeAIProxyServerConfig,
  type McpHTTPServerConfig,
  McpJsonConfigSchema,
  type McpSdkServerConfig,
  type McpServerConfig,
  type MCPServerConnection,
  type McpSSEIDEServerConfig,
  type McpSSEServerConfig,
  type McpWebSocketIDEServerConfig,
  type McpWebSocketServerConfig,
} from '../../services/mcp/types.js'
import type {
  AgentMcpServerInfo,
  ClaudeAIServerInfo,
  HTTPServerInfo,
  MCPViewState,
  SDKServerInfo,
  ServerInfo,
  SSEIDEServerInfo,
  SSEServerInfo,
  StdioServerInfo,
  WebSocketIDEServerInfo,
  WebSocketServerInfo,
} from './types.js'

test('tool details accept a legacy project command without type or args', () => {
  const { mcpServers } = McpJsonConfigSchema().parse({
    mcpServers: { indexer: { command: 'index', env: { MODE: 'local' } } },
  })
  const config = mcpServers.indexer
  if (!config || !('command' in config)) throw new Error('Expected a stdio config')

  const server = {
    name: 'indexer',
    scope: 'project',
    client: {
      name: 'indexer',
      type: 'pending',
      config: { ...config, scope: 'project' },
    },
    transport: 'stdio',
    config,
  } satisfies StdioServerInfo
  const detail = {
    type: 'server-tool-detail',
    server,
    toolIndex: 0,
  } satisfies MCPViewState
  expect(detail.server.config).toEqual({
    command: 'index',
    args: [],
    env: { MODE: 'local' },
  })
  type Detail = Extract<MCPViewState, { type: 'server-tool-detail' }>
  expectTypeOf<Omit<Detail, 'toolIndex'>>().not.toExtend<MCPViewState>()
})

test('server menus pair their transport with the matching connection config', () => {
  expectTypeOf<ServerInfo>().toEqualTypeOf<
    StdioServerInfo | HTTPServerInfo | SSEServerInfo | ClaudeAIServerInfo
    | WebSocketServerInfo | SDKServerInfo | SSEIDEServerInfo | WebSocketIDEServerInfo
  >()
  expectTypeOf<ServerInfo['config']>().toEqualTypeOf<McpServerConfig>()
  expectTypeOf<ServerInfo['transport']>().toEqualTypeOf<NonNullable<McpServerConfig['type']>>()
  expectTypeOf<ServerInfo['client']>().toEqualTypeOf<MCPServerConnection>()
  expectTypeOf<ServerInfo['scope']>().toEqualTypeOf<ConfigScope>()
  type Http = Extract<ServerInfo, { transport: 'http' }>
  type Sse = Extract<ServerInfo, { transport: 'sse' }>
  type Proxy = Extract<ServerInfo, { transport: 'claudeai-proxy' }>
  type Ws = Extract<ServerInfo, { transport: 'ws' }>
  type Sdk = Extract<ServerInfo, { transport: 'sdk' }>
  type SseIde = Extract<ServerInfo, { transport: 'sse-ide' }>
  type WsIde = Extract<ServerInfo, { transport: 'ws-ide' }>
  expectTypeOf<Http['config']>().toEqualTypeOf<McpHTTPServerConfig>()
  expectTypeOf<Sse['config']>().toEqualTypeOf<McpSSEServerConfig>()
  expectTypeOf<Proxy['config']>().toEqualTypeOf<McpClaudeAIProxyServerConfig>()
  expectTypeOf<Ws['config']>().toEqualTypeOf<McpWebSocketServerConfig>()
  expectTypeOf<Sdk['config']>().toEqualTypeOf<McpSdkServerConfig>()
  expectTypeOf<SseIde['config']>().toEqualTypeOf<McpSSEIDEServerConfig>()
  expectTypeOf<WsIde['config']>().toEqualTypeOf<McpWebSocketIDEServerConfig>()
  expectTypeOf<Extract<ServerInfo, { isAuthenticated: boolean | undefined }>>()
    .toEqualTypeOf<Http | Sse | Proxy>()
  expectTypeOf<(Http | Sse | Proxy)['isAuthenticated']>().toEqualTypeOf<boolean | undefined>()
  type Mismatch = Omit<Http, 'config'> & { config: McpSSEServerConfig }
  expectTypeOf<Mismatch>().not.toExtend<ServerInfo>()
  type Mislabeled = Omit<StdioServerInfo, 'config'> & { config: Ws['config'] | Sdk['config'] }
  expectTypeOf<Mislabeled>().not.toExtend<ServerInfo>()
  type WrongIde = Omit<WsIde, 'config'> & { config: SseIde['config'] }
  expectTypeOf<WrongIde>().not.toExtend<ServerInfo>()
})

test('only HTTP and SSE agent entries offer authentication', () => {
  type Menu = Extract<MCPViewState, { type: 'agent-server-menu' }>
  expectTypeOf<Menu['agentServer']>().toEqualTypeOf<AgentMcpServerInfo>()
  type Auth = Extract<AgentMcpServerInfo, { needsAuth: true }>
  type NoAuth = Extract<AgentMcpServerInfo, { needsAuth: false }>
  expectTypeOf<Auth['transport']>().toEqualTypeOf<'http' | 'sse'>()
  expectTypeOf<Auth['url']>().toEqualTypeOf<string>()
  expectTypeOf<NoAuth['transport']>().toEqualTypeOf<'stdio' | 'ws'>()
  type Stdio = Extract<NoAuth, { transport: 'stdio' }>
  type WebSocket = Extract<NoAuth, { transport: 'ws' }>
  expectTypeOf<Stdio['command']>().toEqualTypeOf<string>()
  expectTypeOf<WebSocket['url']>().toEqualTypeOf<string>()
})
