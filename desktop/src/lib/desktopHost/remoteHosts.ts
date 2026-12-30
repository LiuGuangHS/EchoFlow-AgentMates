import type { RemoteHostHello, RemoteLoginProvider, RemoteSyncEntry, RemoteSyncStatus, RemoteWorkspaceItem } from '../../../../src/server/services/remoteHostProtocol'
import { isImPlatform, isImPlatformList, SYNC_BATCH_LIMIT, type RemoteImPlatform } from '../../../../src/server/services/remoteHostProtocol'
import { normalizePublicAccessOrigin } from './publicAccessConfiguration'

export type RemoteProfile = {
  id: string
  name: string
  baseUrl: string
  hostId: string | null
  expiresAt: number | null
  sessionOnly?: boolean
}
export type RemoteError = 'expired' | 'offline' | 'originRejected' | 'incompatible' | 'storage' | 'loginUnknown' | 'failed'

export function canKeepSeparatePairing(error?: RemoteError) {
  return error === 'offline' || error === 'originRejected'
}

export type RemoteConnection = {
  generation: number
  revision: number
  activeId: string
  profiles: RemoteProfile[]
  hello?: RemoteHostHello
  loginPanel?: number
  error?: RemoteError
}
export type RemoteSyncChoice = {
  id: string
  kind: RemoteSyncEntry['kind']
  name: string
  status: RemoteSyncStatus | 'unknown' | 'skipped' | 'matched' | 'changed'
  sameName?: boolean
  manualInstall?: { source: 'clawhub' | 'skillhub'; skill: string; version: string }
}
export type RemoteMcpAction = 'preflight' | 'apply' | 'replace' | 'rollback'
export type RemoteMcpCheck = 'command' | 'dependency' | 'environment' | 'network' | 'connection'
export type RemoteMcpChoice = {
  id: string
  name: string
  status: 'idle' | RemoteSyncStatus | 'restored' | 'changed'
  operation?: RemoteMcpAction
  unconfirmed?: boolean
  checks?: Partial<Record<RemoteMcpCheck, 'ok' | 'failed'>>
  changes?: string[]
}
export type RemoteSkillAction = 'upload' | 'replace' | 'rollback' | 'cancel'
export type RemoteSkillChoice = {
  id: string
  name: string
  status: RemoteSyncStatus | 'changed' | 'restored'
  localVersion?: string
  remoteVersion?: string
  rollback?: boolean
}
export type RemoteImStatus = {
  running?: string[]
  configured?: RemoteImPlatform[]
  states?: Record<string, 'online' | 'connecting' | 'reconnecting' | 'expired' | 'offline'>
  imBusy?: boolean
  imUnconfirmed?: RemoteImPlatform
}
export type RemoteHostResult = RemoteImStatus & {
  connection: RemoteConnection
  loginLink?: { authorizeUrl: string; port: number }
  cancelled?: boolean
  pairing?: 'pending' | 'approved'
  choices?: RemoteSyncChoice[]
  skills?: RemoteSkillChoice[]
  skill?: RemoteSkillChoice
  mcpChoices?: RemoteMcpChoice[]
  mcpChoice?: RemoteMcpChoice
  workspace?: RemoteWorkspaceItem[]
  error?: RemoteError
}
export type RemoteHostBounds = { x: number; y: number; width: number; height: number }
type Target = { generation: number; id: string }
export type RemoteImRequest =
  | ({ action: 'im' | 'restartIm' | 'startIm' | 'stopIm' } & Target)
  | ({ action: 'selectIm'; platforms: RemoteImPlatform[] } & Target)
  | ({ action: 'reconnectIm'; platform: RemoteImPlatform } & Target)
export type RemoteHostRequest =
  | { action: 'status' }
  | { action: 'pair'; link: string; name: string; attempt: string }
  | { action: 'claim' | 'cancelPair'; attempt: string }
  | ({ action: 'switch' | 'forget' | 'reconnect' | 'preview' | 'workspace' } & Target)
  | RemoteImRequest
  | ({ action: 'cancelLogin'; provider?: RemoteLoginProvider } & Target)
  | ({ action: 'manualLogin'; provider: RemoteLoginProvider; attempt: string } & Target)
  | ({ action: 'waitLogin'; provider: RemoteLoginProvider; attempt: string } & Target)
  | ({ action: 'submitLogin'; provider: RemoteLoginProvider; attempt: string; callback: string } & Target)
  | ({ action: 'rename'; name: string } & Target)
  | ({ action: 'bounds'; bounds: RemoteHostBounds | null } & Target)
  | ({ action: 'apply'; selection: string[] } & Target)
  | ({ action: 'cancelSync'; candidate: string } & Target)
  | ({ action: 'syncSkill'; candidate: string; operation: RemoteSkillAction } & Target)
  | ({ action: 'syncMcp'; candidate: string; operation: RemoteMcpAction } & Target)
  | ({ action: 'login'; provider: RemoteLoginProvider } & Target)

export type RemoteHostsBridge = {
  request: (request: RemoteHostRequest) => Promise<RemoteHostResult>
  onChange: (handler: (connection: RemoteConnection) => void) => Promise<() => void>
}

export function readRemotePairLink(link: unknown) {
  if (typeof link !== 'string' || link.length > 2200 || !/^https:\/\/[^\s\\@?#]+\/remote#pair=[\w-]{43}$/i.test(link)) return
  try {
    const url = new URL(link)
    const baseUrl = normalizePublicAccessOrigin(url.origin)
    if (url.pathname !== '/remote' || !baseUrl || url.username || url.password) return
    return { baseUrl, secret: url.hash.slice(6) }
  } catch { return }
}

export function validRemoteName(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 80 && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
}

export function validRemoteId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value)
}

export function isRemoteHostRequest(value: unknown): value is RemoteHostRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const input = value as Record<string, unknown>
  const keys = (...allowed: string[]) => Object.keys(input).every(key => key === 'action' || allowed.includes(key))
  if (input.action === 'status') return keys()
  if (input.action === 'pair') return keys('link', 'name', 'attempt') && !!readRemotePairLink(input.link) &&
    validRemoteName(input.name) && validRemoteId(input.attempt)
  if (input.action === 'claim' || input.action === 'cancelPair') return keys('attempt') && validRemoteId(input.attempt)
  if (!validRemoteId(input.id) || !Number.isSafeInteger(input.generation) || Number(input.generation) < 0) return false
  const target = ['id', 'generation']
  const provider = input.provider === 'claude' || input.provider === 'openai' || input.provider === 'grok' || input.provider === 'deepseek'
  switch (input.action) {
    case 'switch':
    case 'forget':
    case 'reconnect':
    case 'preview':
    case 'workspace':
    case 'im':
    case 'startIm':
    case 'stopIm':
    case 'restartIm': return keys(...target)
    case 'selectIm': return keys(...target, 'platforms') && isImPlatformList(input.platforms) && input.platforms.length > 0
    case 'reconnectIm': return keys(...target, 'platform') && isImPlatform(input.platform)
    case 'cancelLogin': return keys(...target, 'provider') && (input.provider === undefined || provider)
    case 'rename': return keys(...target, 'name') && validRemoteName(input.name)
    case 'login': return keys(...target, 'provider') && provider
    case 'manualLogin':
    case 'waitLogin': return keys(...target, 'provider', 'attempt') && provider && validRemoteId(input.attempt)
    case 'submitLogin': return keys(...target, 'provider', 'attempt', 'callback') && provider && validRemoteId(input.attempt) &&
      typeof input.callback === 'string' && input.callback.length > 0 && input.callback.length <= 16384
    case 'cancelSync': return keys(...target, 'candidate') && validRemoteId(input.candidate)
    case 'syncMcp': return keys(...target, 'candidate', 'operation') && validRemoteId(input.candidate) &&
      (input.operation === 'preflight' || input.operation === 'apply' || input.operation === 'replace' || input.operation === 'rollback')
    case 'syncSkill': return keys(...target, 'candidate', 'operation') && validRemoteId(input.candidate) &&
      (input.operation === 'upload' || input.operation === 'replace' || input.operation === 'rollback' || input.operation === 'cancel')
    case 'apply': return keys(...target, 'selection') && Array.isArray(input.selection) && input.selection.length > 0 &&
      input.selection.length <= SYNC_BATCH_LIMIT && input.selection.every(validRemoteId) && new Set(input.selection).size === input.selection.length
    case 'bounds': {
      if (!keys(...target, 'bounds')) return false
      if (input.bounds === null) return true
      if (!input.bounds || typeof input.bounds !== 'object' || Array.isArray(input.bounds)) return false
      const bounds = input.bounds as Record<string, unknown>
      return Object.keys(bounds).length === 4 && ['x', 'y', 'width', 'height'].every(key => {
        const n = bounds[key]
        return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100_000
      })
    }
    default: return false
  }
}
