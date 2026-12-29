import { feature } from 'bun:bundle'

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
  const client: typeof import('./udsClient.js') = require('./udsClient.js')
  return localSender(client)
}

export function getBridgePeerSender() {
  if (!feature('UDS_INBOX')) return null
  const client: typeof import('../bridge/peerSessions.js') = require('../bridge/peerSessions.js')
  return bridgeSender(client)
}

export function canDiscoverPeers() {
  if (!feature('UDS_INBOX')) return false
  const tools: typeof import('../tools/ListPeersTool/ListPeersTool.js') = require('../tools/ListPeersTool/ListPeersTool.js')
  return !('__stubMissing' in tools) && !!getLocalPeerSender() && !!getBridgePeerSender()
}
