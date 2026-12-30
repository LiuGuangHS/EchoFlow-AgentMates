export const MCP_INSPECTION_STATUSES = ['connected', 'failed', 'needs-auth', 'disabled', 'pending', 'checking'] as const
export const MCP_INSPECTION_SCOPES = [
  'plugin', 'user', 'project', 'local', 'managed', 'enterprise', 'claudeai', 'dynamic',
] as const
export const MCP_INSPECTION_TRANSPORTS = [
  'stdio', 'http', 'sse', 'ws', 'sdk', 'sse-ide', 'ws-ide', 'claudeai-proxy',
] as const

export type McpInspectionServer = {
  name: string
  status: typeof MCP_INSPECTION_STATUSES[number] | 'unknown'
  scope?: typeof MCP_INSPECTION_SCOPES[number]
  transport?: typeof MCP_INSPECTION_TRANSPORTS[number]
  toolCount?: number
}

type InspectionSource = 'cli' | 'bridge' | 'renderer'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Project a fresh public row at every boundary. Only the bridge accepts both host formats. */
export function projectMcpServers(value: unknown, source: InspectionSource): McpInspectionServer[] | undefined {
  if (!Array.isArray(value)) return undefined
  const servers: McpInspectionServer[] = []
  for (const row of value) {
    if (!isRecord(row) || typeof row.name !== 'string' || !row.name.trim() || typeof row.status !== 'string') continue
    const status = row.status.toLowerCase()
    const server: McpInspectionServer = {
      name: row.name,
      status: MCP_INSPECTION_STATUSES.find(item => item === status) ?? 'unknown',
    }

    let transport = source === 'cli' ? undefined : row.transport
    let count = source === 'cli' ? undefined : row.toolCount
    if (source !== 'renderer') {
      if (transport == null && isRecord(row.config)) transport = row.config.type
      if (count == null && Array.isArray(row.tools)) count = row.tools.length
    }
    const scope = MCP_INSPECTION_SCOPES.find(item => item === row.scope)
    const kind = MCP_INSPECTION_TRANSPORTS.find(item => item === transport)
    if (scope) server.scope = scope
    if (kind) server.transport = kind
    if (server.status === 'connected' && typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
      server.toolCount = count
    }
    servers.push(server)
  }

  // The bridge historically drops invalid rows. Live checks must distinguish
  // an unusable reply from a successful lookup with zero connections.
  if (source !== 'bridge' && value.length > 0 && servers.length === 0) return undefined
  return servers
}
