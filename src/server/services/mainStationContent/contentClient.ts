import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from '../echoFlowConfigRoot.js'
import { getNetworkProxyFetchOptions, loadNetworkSettings } from '../networkSettings.js'
import {
  deviceTokenChoice,
  echoFlowAccountService,
  ECHOFLOW_BASE_URLS,
  hasUsableAccountKey,
  isUnlistedReceipt,
  usableKey,
  type EchoFlowApiService,
} from '../echoflowApiService.js'

export const MAIN_STATION_API_BASE = ECHOFLOW_BASE_URLS.main
export const MAIN_STATION_CONTENT_HEADERS = { 'Cache-Control': 'private, no-store' }
export const MAIN_STATION_CONTENT_AUTH_MESSAGE =
  'Go to Settings → Model Configuration → EchoFlow SiHub Main, sign in, and enable or link a Main API Key. EchoFlow SiHub Dedicated uses separate authorization.'
const CONTENT_CACHE_TTL_MS = 10 * 60_000
const CONTENT_REQUEST_TIMEOUT_MS = 15_000
const MAX_CACHE_ENTRIES = 64
const DISK_CACHE_MAX_BYTES = 8 * 1024 * 1024

export class MainStationContentError extends Error {
  constructor(
    readonly code: 'auth_required' | 'not_found' | 'upstream_unavailable' | 'invalid_response',
    readonly status?: number,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'MainStationContentError'
  }
}

type MainAccess = { key: string; userId?: string; tokenId?: string; signal?: AbortSignal }
type ContentAccess = { key: string; scope: string; signal: AbortSignal }

function authRequired(status = 401) {
  return new MainStationContentError('auth_required', status, MAIN_STATION_CONTENT_AUTH_MESSAGE)
}

function isAuthFailure(value: unknown): boolean {
  const envelope = value as { error?: unknown; code?: unknown } | null
  return envelope?.error === 'auth_required' || envelope?.code === 'auth_required'
}

function checkAccess(access: ContentAccess | null): asserts access is ContentAccess {
  if (!access || access.signal.aborted) throw authRequired()
}

function requestSignal(...signals: (AbortSignal | undefined)[]) {
  return AbortSignal.any(signals.filter((signal): signal is AbortSignal => signal !== undefined))
}

/** Use an already-held key. Reading a catalog must never prepare or create one. */
async function resolveMainAccess(
  accounts: EchoFlowApiService,
  preferredTokenId?: string,
): Promise<MainAccess | null> {
  try {
    const signal = accounts.accountSignal('main')
    const account = await accounts.getAccount('main')
    if (signal.aborted || !account?.userId || account.live === false || account.endpoint === 'dedicated') return null
    const tokens = account.tokens?.filter(token => !isUnlistedReceipt(token))
    const { token } = deviceTokenChoice(tokens, preferredTokenId)
    // Older Main accounts can have only a manually bound key.
    const candidate = token ?? (preferredTokenId === undefined ? tokens?.find(hasUsableAccountKey) : undefined)
    if (!candidate) return null
    const selected = await accounts.selectAccountToken('main', candidate.id, account.userId)
    const key = usableKey(selected.key)
    if (signal.aborted || !key || selected.id !== candidate.id) return null
    return { key: key.startsWith('sk-') ? key : `sk-${key}`, userId: account.userId, tokenId: candidate.id, signal }
  } catch {
    return null
  }
}

export async function resolveMainStationSkKey(
  accounts: EchoFlowApiService = echoFlowAccountService,
  preferredTokenId?: string,
): Promise<string | null> {
  return (await resolveMainAccess(accounts, preferredTokenId))?.key ?? null
}

type MemoryEntry = { etag?: string; body: unknown; at: number }
type MemoryCache = Map<string, { entry: MemoryEntry; owner: AbortSignal }>
type DiskCacheFile = {
  version: 1
  entries: Record<string, MemoryEntry>
}

export type ContentFetchOptions = {
  refresh?: boolean
  signal?: AbortSignal
  timeoutMs?: number
}

export class MainStationContentClient {
  private static readonly marketMemory: MemoryCache = new Map()
  private static readonly scopes = new Map<string, AbortController>()
  private static diskWrite = Promise.resolve()
  private memory: MemoryCache = new Map()
  private request?: { login: AbortSignal; access?: Promise<ContentAccess | null>; preferredTokenId?: string }

  constructor(
    private readonly getKey?: () => Promise<string | null>,
    private readonly baseUrl: string = MAIN_STATION_API_BASE,
  ) {}

  /** Pin the first authenticated read for one incoming request, including its optional detail and download steps. */
  static forRequest(preferredTokenId?: string) {
    const client = new MainStationContentClient()
    client.memory = this.marketMemory
    client.request = { login: echoFlowAccountService.accountVersion('main').signal, preferredTokenId }
    return client
  }

  private access(): Promise<ContentAccess | null> {
    if (!this.request) return this.resolveAccess()
    return this.request.access ??= this.resolveAccess()
  }

  private async resolveAccess(): Promise<ContentAccess | null> {
    if (this.request?.login.aborted) return null
    let access: MainAccess | null
    if (this.getKey) {
      const key = await this.getKey()
      if (!key) return null
      access = { key }
    } else {
      access = await resolveMainAccess(echoFlowAccountService, this.request?.preferredTokenId)
      if (!access) return null
    }
    const identity = [this.diskPath(), this.baseUrl, access.userId, access.tokenId, access.key]
    const scope = createHash('sha256').update(JSON.stringify(identity)).digest('hex') + ':'
    // A rejection invalidates other pending requests for this credential only.
    const scopes = MainStationContentClient.scopes
    let owner = scopes.get(scope)
    if (!owner) {
      owner = new AbortController()
      scopes.set(scope, owner)
      if (scopes.size > MAX_CACHE_ENTRIES) {
        const oldest = scopes.keys().next().value!
        scopes.get(oldest)?.abort()
        scopes.delete(oldest)
      }
    }
    return { key: access.key, scope, signal: requestSignal(owner.signal, access.signal, this.request?.login) }
  }

  async checkRequestAccess(): Promise<void> {
    if (this.request?.access) checkAccess(await this.request.access)
  }

  private diskPath(): string {
    return path.join(getEchoFlowInternalDir(getEchoFlowConfigDir()), 'cache', 'main-station-content.json')
  }

  private async loadDisk(file: string): Promise<DiskCacheFile['entries']> {
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8')) as DiskCacheFile
      if (raw && raw.version === 1 && raw.entries && typeof raw.entries === 'object') {
        return raw.entries
      }
    } catch {
      // Missing or corrupt disk cache is non-fatal; the next fetch repopulates it.
    }
    return {}
  }

  private async persistDisk(file: string, key: string, entry?: MemoryEntry): Promise<void> {
    const entries = await this.loadDisk(file)
    if (entry) {
      entries[key] = entry
    } else {
      for (const name of Object.keys(entries)) {
        if (name.startsWith(key)) delete entries[name]
      }
    }
    const keys = Object.keys(entries)
    while (keys.length > MAX_CACHE_ENTRIES) {
      const oldest = keys.shift()!
      delete entries[oldest]
    }
    const tmp = `${file}.tmp.${randomBytes(4).toString('hex')}`
    try {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const json = JSON.stringify({ version: 1, entries } satisfies DiskCacheFile)
      if (Buffer.byteLength(json) > DISK_CACHE_MAX_BYTES) return
      await fs.writeFile(tmp, json, { mode: 0o600 })
      await fs.rename(tmp, file)
    } catch {
      await fs.rm(tmp, { force: true }).catch(() => {})
    }
  }

  // Serialize read/merge/rename across parallel catalog and scene requests.
  private writeCache(key: string, entry?: MemoryEntry): Promise<void> {
    const file = this.diskPath()
    MainStationContentClient.diskWrite = MainStationContentClient.diskWrite.then(() => this.persistDisk(file, key, entry))
    return MainStationContentClient.diskWrite
  }

  private async updateCache(access: ContentAccess, key: string, entry: MemoryEntry) {
    this.memory.set(key, { entry, owner: access.signal })
    if (this.memory.size > MAX_CACHE_ENTRIES) this.memory.delete(this.memory.keys().next().value!)
    await this.writeCache(key, entry)
    checkAccess(access)
  }

  private async rejectAccess(access: ContentAccess, status = 401): Promise<never> {
    MainStationContentClient.scopes.get(access.scope)?.abort()
    MainStationContentClient.scopes.delete(access.scope)
    for (const name of this.memory.keys()) {
      if (name.startsWith(access.scope)) this.memory.delete(name)
    }
    await this.writeCache(access.scope)
    throw authRequired(status)
  }

  private authorizedUrl(pathname: string): string {
    const url = new URL(pathname, this.baseUrl)
    if (url.origin !== new URL(this.baseUrl).origin) throw new MainStationContentError('invalid_response')
    return url.toString()
  }

  /**
   * Fetch a JSON envelope under `/api/desktop-content/...` (or another main-station path)
   * with `sk-` Bearer auth, ETag revalidation, and stale-on-error fallback.
   */
  async getJson<T = unknown>(pathname: string, options: ContentFetchOptions = {}): Promise<{ data: T; stale: boolean; fromCache: boolean; fetchedAt: string | null }> {
    const url = this.authorizedUrl(pathname)
    const access = await this.access()
    checkAccess(access)
    const key = access.scope + createHash('sha256').update(pathname).digest('hex')
    const cached = this.memory.get(key)
    const mem = cached?.owner.aborted ? undefined : cached?.entry
    if (!options.refresh && mem && Date.now() - mem.at < CONTENT_CACHE_TTL_MS) {
      return { data: mem.body as T, stale: false, fromCache: true, fetchedAt: new Date(mem.at).toISOString() }
    }

    if (!mem) await MainStationContentClient.diskWrite
    const known = mem ?? (await this.loadDisk(this.diskPath()))[key]
    checkAccess(access)
    const timeout = AbortSignal.timeout(options.timeoutMs ?? CONTENT_REQUEST_TIMEOUT_MS)
    let response: Response
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${access.key}`,
          ...(known?.etag ? { 'If-None-Match': known.etag } : {}),
        },
        redirect: 'error',
        signal: requestSignal(timeout, access.signal, options.signal),
        ...getNetworkProxyFetchOptions(await loadNetworkSettings(), url),
      })
    } catch (error) {
      checkAccess(access)
      if (options.signal?.aborted) throw error
      if (known) {
        return { data: known.body as T, stale: true, fromCache: true, fetchedAt: new Date(known.at).toISOString() }
      }
      throw new MainStationContentError('upstream_unavailable', undefined, error instanceof Error ? error.message : String(error))
    }

    checkAccess(access)
    if (response.status === 304 && known) {
      const entry = { etag: response.headers.get('etag') ?? known.etag, body: known.body, at: Date.now() }
      await this.updateCache(access, key, entry)
      return { data: entry.body as T, stale: false, fromCache: true, fetchedAt: new Date(entry.at).toISOString() }
    }

    if (response.status === 401 || response.status === 403) {
      return this.rejectAccess(access, response.status)
    }

    if (!response.ok) {
      if (response.status === 404) throw new MainStationContentError('not_found', 404)
      if (known) {
        return { data: known.body as T, stale: true, fromCache: true, fetchedAt: new Date(known.at).toISOString() }
      }
      throw new MainStationContentError('upstream_unavailable', response.status)
    }

    const parsed = await response.json().catch(() => null) as { success?: boolean; message?: unknown; data?: unknown } | T | null
    checkAccess(access)
    if (isAuthFailure(parsed)) return this.rejectAccess(access)
    if (!parsed || typeof parsed !== 'object') {
      if (known) return { data: known.body as T, stale: true, fromCache: true, fetchedAt: new Date(known.at).toISOString() }
      throw new MainStationContentError('invalid_response')
    }
    if ('success' in (parsed as Record<string, unknown>) && (parsed as { success?: boolean }).success === false) {
      if (known) return { data: known.body as T, stale: true, fromCache: true, fetchedAt: new Date(known.at).toISOString() }
      throw new MainStationContentError('upstream_unavailable', response.status, typeof (parsed as { message?: unknown }).message === 'string' ? (parsed as { message: string }).message : undefined)
    }
    const body = ('data' in (parsed as Record<string, unknown>) && (parsed as { data?: unknown }).data !== undefined)
      ? (parsed as { data: unknown }).data
      : parsed
    const entry = {
      ...(response.headers.get('etag') ? { etag: response.headers.get('etag')! } : {}),
      body,
      at: Date.now(),
    }
    await this.updateCache(access, key, entry)
    return { data: body as T, stale: false, fromCache: false, fetchedAt: new Date(entry.at).toISOString() }
  }

  /** Download raw bytes without Authorization (signed URLs and public assets). */
  async downloadUnsigned(url: string, maxBytes: number, timeoutMs = 20_000, signal?: AbortSignal): Promise<{ bytes: Buffer; contentType: string | null }> {
    const timeout = AbortSignal.timeout(timeoutMs)
    const access = await this.request?.access
    if (access !== undefined) checkAccess(access)
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: requestSignal(signal, timeout, access?.signal),
      ...getNetworkProxyFetchOptions(await loadNetworkSettings(), url),
    }).catch((error) => {
      if (access !== undefined) checkAccess(access)
      throw new MainStationContentError('upstream_unavailable', undefined, error instanceof Error ? error.message : String(error))
    })
    if (!response.ok || !response.body) {
      throw new MainStationContentError(response.status === 404 ? 'not_found' : 'upstream_unavailable', response.status)
    }
    const length = Number(response.headers.get('content-length') ?? 0)
    if (length > maxBytes) throw new MainStationContentError('invalid_response', 413, 'download exceeds size limit')
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > maxBytes) throw new MainStationContentError('invalid_response', 413, 'download exceeds size limit')
        chunks.push(Buffer.from(value))
      }
    } finally {
      reader.releaseLock()
    }
    if (access !== undefined) checkAccess(access)
    return { bytes: Buffer.concat(chunks), contentType: response.headers.get('content-type') }
  }

  /**
   * POST a JSON request under `/api/desktop-content/...` with `sk-` Bearer auth
   * (e.g. signed download URL issuance). Never creates a key implicitly and
   * unwraps the `data` envelope like `getJson`.
   */
  async postJson<T = unknown>(
    pathname: string,
    body?: unknown,
    options: ContentFetchOptions = {},
  ): Promise<{ data: T; fetchedAt: string | null }> {
    const url = this.authorizedUrl(pathname)
    const access = await this.access()
    checkAccess(access)
    const timeout = AbortSignal.timeout(options.timeoutMs ?? CONTENT_REQUEST_TIMEOUT_MS)
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          Authorization: `Bearer ${access.key}`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: requestSignal(timeout, access.signal, options.signal),
        ...getNetworkProxyFetchOptions(await loadNetworkSettings(), url),
      })
    } catch (error) {
      checkAccess(access)
      throw new MainStationContentError('upstream_unavailable', undefined, error instanceof Error ? error.message : String(error))
    }
    checkAccess(access)
    if (response.status === 401 || response.status === 403) {
      return this.rejectAccess(access, response.status)
    }
    if (response.status === 404) throw new MainStationContentError('not_found', 404)
    if (!response.ok) throw new MainStationContentError('upstream_unavailable', response.status)
    const parsed = await response.json().catch(() => null) as { data?: unknown } | T | null
    checkAccess(access)
    if (isAuthFailure(parsed)) return this.rejectAccess(access)
    if (!parsed || typeof parsed !== 'object') {
      throw new MainStationContentError('invalid_response')
    }
    const unwrapped = 'data' in (parsed as Record<string, unknown>) && (parsed as { data?: unknown }).data !== undefined
      ? (parsed as { data: unknown }).data
      : parsed
    return { data: unwrapped as T, fetchedAt: new Date().toISOString() }
  }

  /** Existing read-only bearer key, exposed so whitelisted asset proxies can retry 401s. */
  async getBearerKey(): Promise<string | null> {
    const access = await this.access()
    return access && !access.signal.aborted ? access.key : null
  }

  /** Resolve a station-relative asset URL against the configured main-station origin. */
  assetUrl(pathOrUrl: string | undefined): string | null {
    if (!pathOrUrl) return null
    try {
      return new URL(pathOrUrl, this.baseUrl).toString()
    } catch {
      return null
    }
  }
}
