import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { decodeJsonText, parseStoredJson } from '../../utils/jsonRead.js'
import { CONNECTOR_MARKETPLACE, LEGACY_CONNECTOR_MARKETPLACE } from './pluginIdentity.js'

export function managedConnectorId(server: string, pluginSource?: string) {
  if (!pluginSource || !server.startsWith('plugin:office-')) return
  const id = /^plugin:office-([a-z][a-z0-9-]*):service$/.exec(server)?.[1]
  if (!id || ![CONNECTOR_MARKETPLACE, LEGACY_CONNECTOR_MARKETPLACE].some(market => pluginSource === `office-${id}@${market}`)) return
  return id
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Session processes can retain tool closures across a failed reload. Consult
// the atomic connector record at discovery and execution, outside MCP caches.
export function readConnectorRecord(server: string, pluginSource?: string) {
  const id = managedConnectorId(server, pluginSource)
  if (!id) return
  try {
    const bytes = readFileSync(join(getClaudeConfigHomeDir(), 'connectors', 'state.json'))
    const raw = parseStoredJson(decodeJsonText(bytes))
    if (!isRecord(raw) || !isRecord(raw.connectors)) throw new Error()
    if (raw.schemaVersion !== undefined && raw.schemaVersion !== 0 && raw.schemaVersion !== 1) throw new Error()
    if (!Object.hasOwn(raw.connectors, id)) return
    const record = raw.connectors[id]
    if (!isRecord(record)) throw new Error()
    if (record.pluginId && record.pluginId !== pluginSource) return
    return record as Partial<import('./types.js').ConnectorDto>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error('Cannot read connector tool settings')
  }
}

export function connectorToolPolicy(server: string, pluginSource?: string) {
  const record = readConnectorRecord(server, pluginSource)
  if (!record) return
  const disabled = record.disabledTools ?? []
  if (!Array.isArray(disabled) || disabled.some(tool => typeof tool !== 'string')) throw new Error('Cannot read connector tool settings')
  return { enabled: record.enabled !== false && record.installed !== false, disabled: new Set(disabled) }
}
