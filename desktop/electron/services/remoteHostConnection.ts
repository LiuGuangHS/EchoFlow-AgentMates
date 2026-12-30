import { randomUUID } from 'node:crypto'
import { SYNC_APPLY_PATH, SYNC_ATTEMPT_HEADER, SYNC_NOT_EXECUTED_HEADER } from '../../../src/server/publicAccessSync'
import {
  REMOTE_HOST_HEADER, REMOTE_HOST_PROTOCOL, REMOTE_PROTOCOL_HEADER, type RemoteHostHello,
  SYNC_CATALOG_CURSOR, SYNC_CATALOG_HEADER, SYNC_CATALOG_PAGE_SIZE, type RemoteSyncEntry,
} from '../../../src/server/services/remoteHostProtocol'
import { validRemoteId, type RemoteError } from '../../src/lib/desktopHost/remoteHosts'

export class RemoteHostFault extends Error {
  constructor(readonly code: RemoteError, readonly status?: number) { super(code) }
}

export class RemoteSyncNotExecuted extends RemoteHostFault {
  constructor() { super('failed', 429) }
}

export type HostFetch = (url: string, options: RequestInit) => Promise<Response>
export type HostCredential = { baseUrl: string; token: string; hostId?: string | null; deviceId?: string | null }

const localResponseBytes = 16 * 1024 * 1024
type CatalogRead = { cursor: string; remaining: number }

async function readJson(response: Response, budget: { remaining: number }, signal: AbortSignal) {
  const reader = response.body?.getReader()
  if (!reader) throw new RemoteHostFault('incompatible')
  const parts: Uint8Array[] = []
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (signal.aborted) cancel()
    while (true) {
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      budget.remaining -= chunk.value.byteLength
      if (budget.remaining < 0) {
        cancel()
        throw new RemoteHostFault('incompatible')
      }
      if (chunk.value.byteLength) parts.push(chunk.value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  const parsed: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new RemoteHostFault('incompatible')
  return parsed as Record<string, unknown>
}

export async function hostRequest(
  transport: HostFetch, baseUrl: string, path: string, lifetime: AbortSignal, input?: unknown,
  credential?: HostCredential, localToken?: string, catalog?: CatalogRead,
) {
  lifetime.throwIfAborted()
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(path.endsWith('/apply') ? 90_000 : 20_000)])
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (catalog && (!localToken || input !== undefined)) throw new RemoteHostFault('failed')
  if (localToken) {
    const allowed = input === undefined
      ? path === '/api/remote-host/sync/export'
      : path === '/api/remote-host/sync/skill-export'
    if (new URL(baseUrl).hostname !== '127.0.0.1' || !allowed) throw new RemoteHostFault('failed')
    headers.Authorization = 'Bearer ' + localToken
    if (catalog) headers[SYNC_CATALOG_HEADER] = catalog.cursor
  } else {
    headers.Origin = baseUrl
    if (credential) {
      if (credential.baseUrl !== baseUrl) throw new RemoteHostFault('incompatible')
      headers.Authorization = 'Bearer ' + credential.token
      headers[REMOTE_PROTOCOL_HEADER] = String(REMOTE_HOST_PROTOCOL)
      if (credential.hostId) headers[REMOTE_HOST_HEADER] = credential.hostId
    }
  }
  if (input !== undefined) headers['Content-Type'] = 'application/json'
  const attempt = credential && path === SYNC_APPLY_PATH && input !== undefined ? randomUUID() : undefined
  if (attempt) headers[SYNC_ATTEMPT_HEADER] = attempt
  try {
    const response = await transport(baseUrl + path, {
      method: input === undefined ? 'GET' : 'POST', signal, headers, redirect: 'error',
      credentials: 'omit', cache: 'no-store', body: input === undefined ? undefined : JSON.stringify(input),
    })
    if (!response.ok) {
      if (response.status === 403 && credential?.hostId && path === '/api/remote-host' && input === undefined) {
        const reason = await readJson(response, { remaining: 4096 }, signal).catch(() => undefined)
        const rejected = !signal.aborted && reason?.error === 'Origin rejected'
        throw new RemoteHostFault(rejected ? 'originRejected' : 'failed', 403)
      }
      // Cleanup can fail after the gateway has already confirmed non-execution.
      void response.body?.cancel().catch(() => {})
      if (attempt && response.status === 429 && response.headers.get(SYNC_NOT_EXECUTED_HEADER) === attempt) {
        signal.throwIfAborted()
        throw new RemoteSyncNotExecuted()
      }
      if (response.status === 401) throw new RemoteHostFault('expired')
      if ([404, 409, 426].includes(response.status)) throw new RemoteHostFault('incompatible')
      throw new RemoteHostFault(response.status >= 500 ? 'offline' : 'failed', response.status)
    }
    const budget = catalog ?? { remaining: localToken ? localResponseBytes : 64 * 1024 }
    const record = await readJson(response, budget, signal).catch(error => {
      if (path === '/api/remote-host/im/reconnect') throw new RemoteHostFault('failed')
      throw error
    })
    signal.throwIfAborted()
    return record
  } catch (error) {
    lifetime.throwIfAborted()
    if (error instanceof RemoteHostFault) throw error
    throw new RemoteHostFault(error instanceof SyntaxError ? 'incompatible' : 'offline')
  }
}

export async function readLocalSyncCatalog(
  transport: HostFetch, local: { baseUrl: string; token: string }, lifetime: AbortSignal,
): Promise<RemoteSyncEntry[]> {
  // All pages share the original loopback byte budget, including JSON framing.
  const catalog: CatalogRead = { cursor: '1', remaining: localResponseBytes }
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(90_000)])
  const items: RemoteSyncEntry[] = []
  let revision: string | undefined
  let total: number | undefined
  for (;;) {
    const page = await hostRequest(transport, local.baseUrl, '/api/remote-host/sync/export',
      signal, undefined, undefined, local.token, catalog)
    const batch = page.items
    if (!Array.isArray(batch) || !batch.every(item => item && typeof item.name === 'string' &&
        item.name.length > 0 && item.name.length <= 160 && ['provider', 'settings', 'skill', 'mcp'].includes(item.kind))) {
      throw new RemoteHostFault('failed')
    }
    // A legacy sidecar ignores the first header and returns the complete inventory.
    if (catalog.cursor === '1' && page.catalog === undefined && page.next === undefined &&
        page.revision === undefined && page.total === undefined) return batch
    if (page.catalog !== 1 || typeof page.revision !== 'string' || !/^[a-f0-9]{64}$/.test(page.revision) ||
        typeof page.total !== 'number' || !Number.isSafeInteger(page.total) || page.total < 0 ||
        (revision !== undefined && (page.revision !== revision || page.total !== total)) ||
        batch.length > SYNC_CATALOG_PAGE_SIZE || (!batch.length && page.total !== 0) ||
        items.length + batch.length > page.total) throw new RemoteHostFault('failed')
    revision = page.revision
    total = page.total
    items.push(...batch)
    if (page.next === undefined && items.length === total) return items
    if (items.length >= total || typeof page.next !== 'string' || !SYNC_CATALOG_CURSOR.test(page.next) ||
        page.next !== revision + ':' + items.length) throw new RemoteHostFault('failed')
    catalog.cursor = page.next
  }
}

export async function negotiateHost(transport: HostFetch, auth: HostCredential, signal: AbortSignal): Promise<RemoteHostHello> {
  const result = await hostRequest(transport, auth.baseUrl, '/api/remote-host', signal, undefined, auth)
  const { protocol, hostId, deviceId, version, expiresAt, directory, platform } = result
  const caps = result.capabilities as Record<string, unknown> | undefined
  const status = result.diagnostics as Record<string, unknown> | undefined
  if (protocol !== REMOTE_HOST_PROTOCOL || !validRemoteId(hostId) || hostId === 'local' ||
      !validRemoteId(deviceId) || (auth.hostId && auth.hostId !== hostId) || (auth.deviceId && auth.deviceId !== deviceId) ||
      typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) ||
      typeof version !== 'string' || !version || version.length > 80 ||
      typeof directory !== 'string' || !directory || directory.length > 4096 ||
      typeof platform !== 'string' || !platform || platform.length > 40 ||
      !caps || caps.localRuntimeControl !== false || !status || typeof status.headless !== 'boolean' ||
      typeof status.systemBrowser !== 'boolean') throw new RemoteHostFault('incompatible')
  if (expiresAt <= Date.now()) throw new RemoteHostFault('expired')
  return {
    protocol, hostId, deviceId, expiresAt, version, directory, platform,
    capabilities: {
      projects: caps.projects === true, git: caps.git === true, browser: caps.browser === true,
      settings: caps.settings === true, login: caps.login === true, im: caps.im === true,
      ...(caps.im === true && caps.imControl === true && { imControl: true }),
      ...(caps.im === true && caps.imControl === true && caps.imSelection === true && { imSelection: true }),
      ...(caps.im === true && caps.imControl === true && caps.imReconnect === true && { imReconnect: true }),
      ...(caps.extensions === true && caps.settings === true && caps.mcpAddRollback === true && { mcpAddRollback: true }),
      ...(caps.extensions === true && caps.settings === true && caps.skillVersionBinding === true && { skillVersionBinding: true }),
      extensions: caps.extensions === true, localRuntimeControl: false,
    },
    diagnostics: {
      headless: status.headless, systemBrowser: status.systemBrowser,
      chineseFonts: status.chineseFonts === 'available' || status.chineseFonts === 'missing' ? status.chineseFonts : 'unknown',
    },
  }
}
