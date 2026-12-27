import { CONNECTOR_MARKETPLACE } from './pluginIdentity.js'
import type { ConnectorDefinition } from './types.js'

export const jsonConnectorHeader = 'X-EchoFlow-Json-Connector'

export function isBusinessEndpoint(url: URL) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.search && !url.hash &&
    /^[a-z0-9.-]+\.[a-z]+$/i.test(url.hostname) && !/\.(?:local|localhost|internal)$/i.test(url.hostname)
}

export function customConnectorDefinition(
  id: string, input: unknown, authMode: unknown,
): ConnectorDefinition | undefined {
  if (!/^custom-[a-f0-9]{24}$/.test(id) || !input || typeof input !== 'object' || Array.isArray(input)) return
  if (authMode !== 'oauth' && authMode !== 'api-key' && authMode !== 'none') return
  const { name, endpoint, transport } = input as Record<string, unknown>
  if (typeof name !== 'string' || !name.trim() || name.length > 80 || !/^[\p{L}\p{N}\p{M} ._()-]+$/u.test(name)) return
  if (transport !== 'http' && transport !== 'sse' && transport !== 'json') return
  if (typeof endpoint !== 'string' || endpoint.length > 2048 || !/^https:\/\//i.test(endpoint)
    || /[\s?#\\]/.test(endpoint) || endpoint.includes('${')) return
  let url: URL
  try { url = new URL(endpoint) } catch { return }
  if (url.username || url.password || !url.hostname) return
  if (transport === 'json' && (authMode === 'oauth' || !isBusinessEndpoint(url))) return
  return {
    id, pluginId: `office-${id}@${CONNECTOR_MARKETPLACE}`, version: '1.0.0',
    displayName: name.trim(), description: url.host, packageName: url.host,
    collection: 'services', transport: 'mcp', homepage: url.origin,
    platforms: ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-arm64', 'linux-x64'],
    credentialMode: 'isolated', authMode,
    custom: { name: name.trim(), endpoint: url.href, transport },
    ...(authMode === 'api-key' ? { setupFields: [{ key: 'apiKey', label: 'API Key', secret: true }] } : {}),
  }
}
