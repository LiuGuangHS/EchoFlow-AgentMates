import { feature } from 'bun:bundle'
import type { Tool } from '../Tool.js'

type Missing = { __stubMissing: true }

type LocalClient = { sendToUdsSocket(path: string, text: string): Promise<void> }
type BridgeClient = {
  postInterClaudeMessage(id: string, text: string): Promise<{ ok: boolean, error?: string }>
}

function localSender(client: LocalClient | Missing) {
  if ('__stubMissing' in client || typeof client.sendToUdsSocket !== 'function') return null
  return client.sendToUdsSocket
}

function bridgeSender(client: BridgeClient | Missing) {
  if ('__stubMissing' in client || typeof client.postInterClaudeMessage !== 'function') return null
  return client.postInterClaudeMessage
}

export function getLocalPeerSender() {
  if (!feature('UDS_INBOX')) return null
  try {
    const client: typeof import('./udsClient.js') = require('./udsClient.js')
    return localSender(client)
  } catch {
    return null
  }
}

export function getBridgePeerSender() {
  if (!feature('UDS_INBOX')) return null
  try {
    const client: typeof import('../bridge/peerSessions.js') = require('../bridge/peerSessions.js')
    return bridgeSender(client)
  } catch {
    return null
  }
}

// Discovery can be installed independently of either message transport.
export function resolveListPeersTool(source: { ListPeersTool?: Tool } | Missing): Tool | null {
  try {
    if ('__stubMissing' in source) return null
    const tool = source.ListPeersTool
    if (typeof tool !== 'object' || tool?.name !== 'ListPeers' || tool.isMcp || tool.mcpInfo) return null
    if (
      typeof tool.call !== 'function' ||
      typeof tool.checkPermissions !== 'function' ||
      typeof tool.prompt !== 'function' ||
      typeof tool.inputSchema?.safeParse !== 'function' ||
      typeof tool.isEnabled !== 'function'
    ) return null
    return tool.isEnabled() === true ? tool : null
  } catch {
    return null
  }
}

export function getListPeersTool(): Tool | null {
  if (!feature('UDS_INBOX')) return null
  try {
    return resolveListPeersTool(require('../tools/ListPeersTool/ListPeersTool.js'))
  } catch {
    return null
  }
}

export function canDiscoverPeers(selected?: Tool) {
  // SendMessage's cross-session examples advertise both address schemes.
  const list = getListPeersTool()
  return list !== null && (selected === undefined || selected === list) &&
    getLocalPeerSender() !== null && getBridgePeerSender() !== null
}
