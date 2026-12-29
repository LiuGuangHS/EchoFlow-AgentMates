import { isComposerPluginVisible } from './composerCapabilityVisibility'

/** Fields common to the full desktop catalog and the paired host's public projection. */
export type ConnectorCatalogEntry = {
  id: string
  transport?: string
  collection?: string
  pluginId?: string
  status?: string
  connection?: string
  supported?: boolean
  installed?: boolean
  operation?: { kind?: string; phase?: string }
}

// Installed and busy entries give up their slot to the next suggestion.
export const SUGGESTED_CONNECTOR_IDS = [
  'github',
  'feishu',
  'context7',
  'notion',
  'figma',
  'tencent-docs',
  'linear',
  'dingtalk',
  'wecom',
  'amap',
]
export const SUGGESTED_CONNECTOR_LIMIT = 3

export function isServiceConnector(connector: ConnectorCatalogEntry) {
  return connector.collection !== 'tools' && connector.transport !== 'skills'
}

export function isVisibleConnector(connector: ConnectorCatalogEntry) {
  return connector.supported === true && isServiceConnector(connector) && isComposerPluginVisible(connector.pluginId ?? '')
}

export function connectorNeedsAttention(connector: ConnectorCatalogEntry) {
  return !!connector.installed && !connector.operation && connector.connection !== 'connected'
    && (connector.connection === 'needs-auth' || connector.status === 'needs-auth' || connector.status === 'error')
}

export type ConnectorSections<T> = {
  connected: T[]
  attention: T[]
  suggested: T[]
  rest: T[]
}

export function connectorMenuGroups<T extends ConnectorCatalogEntry>(connectors: readonly T[]) {
  const visible = connectors.filter(isVisibleConnector)
  const connected = visible.filter(connector => connector.connection === 'connected')
  const attention = visible.filter(connectorNeedsAttention)
  const byId = new Map(visible.map(connector => [connector.id, connector]))
  const suggested = SUGGESTED_CONNECTOR_IDS.map(id => byId.get(id))
    .filter((connector): connector is T => !!connector && !connector.installed && !connector.operation)
    .slice(0, SUGGESTED_CONNECTOR_LIMIT)
  return { visible, connected, attention, suggested }
}

export function connectorSections<T extends ConnectorCatalogEntry>(connectors: readonly T[]): ConnectorSections<T> {
  const { visible, connected, attention, suggested } = connectorMenuGroups(connectors)
  const shown = new Set([...connected, ...attention, ...suggested].map(connector => connector.id))
  return { connected, attention, suggested, rest: visible.filter(connector => !shown.has(connector.id)) }
}
