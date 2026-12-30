/** Only these fields are shared by paired desktops. Local runtime authority is never negotiated. */
export const REMOTE_HOST_PROTOCOL = 1
export const REMOTE_HOST_HEADER = 'X-EchoFlow-Host'
export const REMOTE_PROTOCOL_HEADER = 'X-EchoFlow-Protocol'
// Local sidecars without catalog support return their legacy one-shot export.
export const SYNC_CATALOG_HEADER = 'X-EchoFlow-Sync-Catalog'
export const SYNC_CATALOG_PAGE_SIZE = 32
export const SYNC_CATALOG_CURSOR = /^([a-f0-9]{64}):([1-9]\d{0,9})$/
export const SYNC_BATCH_LIMIT = 100

/** Device lifetimes can exceed the maximum delay of a Node timer. */
export function watchRemoteExpiry(expiresAt: number, expire: () => void) {
  let timer: ReturnType<typeof setTimeout>
  const schedule = () => {
    timer = setTimeout(() => {
      if (Date.now() >= expiresAt) expire()
      else schedule()
    }, Math.max(0, Math.min(expiresAt - Date.now(), 2_147_483_647)))
    timer.unref?.()
  }
  schedule()
  return () => clearTimeout(timer)
}

export type RemoteHostGrant = 'login' | 'im' | 'extensions'
const imPlatforms = ['telegram', 'feishu', 'wechat', 'dingtalk', 'whatsapp', 'wecom', 'qq', 'slack'] as const
export type RemoteImPlatform = typeof imPlatforms[number]

export function isImPlatform(value: unknown): value is RemoteImPlatform {
  return imPlatforms.some(platform => platform === value)
}

export function isImPlatformList(value: unknown): value is RemoteImPlatform[] {
  return Array.isArray(value) && value.length <= imPlatforms.length &&
    new Set(value).size === value.length && Array.from(value).every(isImPlatform)
}

export type RemoteLoginProvider = 'claude' | 'openai' | 'grok' | 'deepseek'
export type RemoteHostHello = {
  protocol: typeof REMOTE_HOST_PROTOCOL
  hostId: string
  deviceId: string
  expiresAt: number
  version: string
  platform: string
  directory: string
  capabilities: {
    projects: boolean
    git: boolean
    browser: boolean
    settings: boolean
    login: boolean
    im: boolean
    imControl?: boolean
    imSelection?: boolean
    imReconnect?: boolean
    extensions: boolean
    mcpAddRollback?: boolean
    skillVersionBinding?: boolean
    localRuntimeControl: false
  }
  diagnostics: {
    headless: boolean
    systemBrowser: boolean
    chineseFonts: 'available' | 'missing' | 'unknown'
  }
}
export type RemoteSyncEntry = {
  kind: 'settings' | 'provider' | 'skill' | 'mcp'
  name: string
  data: unknown
}
export type RemoteSyncStatus = 'ready' | 'conflict' | 'unsupported' | 'added' | 'failed'
export type RemoteWorkspaceItem = {
  sessionId: string
  title: string
  directory: string
  engine: string | null
  model: string | null
  branch: string | null
  headSha: string | null
  changedFiles: number | null
}
export const REMOTE_IM_PROTOCOL = 'echoflow.remote-im/1'

export type WechatChannelStatus = {
  state: 'connecting' | 'online' | 'reconnecting' | 'expired' | 'offline'
  receivedAt?: number
  sentAt?: number
  issue?: 'network' | 'storage' | 'rejected'
}

export function parseWechatStatus(message: unknown): WechatChannelStatus | undefined {
  const row = message as Partial<WechatChannelStatus> | null
  if (!row?.state || !['connecting', 'online', 'reconnecting', 'expired', 'offline'].includes(row.state)) return
  const result: WechatChannelStatus = { state: row.state }
  if (row.issue && ['network', 'storage', 'rejected'].includes(row.issue)) result.issue = row.issue
  for (const key of ['receivedAt', 'sentAt'] as const) {
    const time = row[key]
    if (typeof time === 'number' && Number.isSafeInteger(time) && time > 0 && time <= Date.now() + 60_000) result[key] = time
  }
  return result
}
