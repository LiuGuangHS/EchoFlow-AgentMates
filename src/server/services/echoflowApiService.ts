import * as fs from 'fs/promises'
import { readFileSync } from 'node:fs'
import * as os from 'os'
import * as path from 'path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { PRODUCT_IDENTITY } from '../../utils/productIdentity.generated.js'
import { assertHeld, lock, lockDirectoryGuard, withLease } from '../../utils/lockfile.js'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { diagnosticsService } from './diagnosticsService.js'
import { getNetworkProxyFetchOptions, loadNetworkSettings } from './networkSettings.js'
import { withJsonFileLease } from './recoverableJsonFile.js'

export type EchoFlowApiErrorCode = 'token_invalid' | 'service_unavailable' | 'invalid_response' | 'invalid_request' | 'invalid_key_format' | 'token_key_mismatch'
  | 'token_list_failed' | 'token_unavailable' | 'token_reset_in_progress' | 'rate_limited' | 'grant_changed'

type ManagementRequest = {
  method?: string
  body?: string
  headers?: Record<string, string>
  operation?: 'create_token'
  version?: AbortSignal
  deviceRequest?: { name: string; attempt: DeviceTokenAttempt }
}

type GatewayEnvelope = { success?: boolean; code?: unknown; message?: unknown; data?: unknown }

export class EchoFlowApiError extends Error {
  constructor(
    public readonly code: EchoFlowApiErrorCode,
    public readonly status?: number,
    /** The gateway's own message, kept so a rejected sign-in can be explained. */
    public readonly detail?: string,
    /** Only the write response itself can confirm that the operation was refused. */
    public readonly rejectedOperation?: ManagementRequest['operation'],
    public readonly retryAfter?: string,
    public readonly retryAfterMs?: string,
  ) {
    super(code)
    this.name = 'EchoFlowApiError'
  }
}

export function echoFlowRetryHeader(value: unknown, allowDate = false): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 64) return undefined
  if (/^\d+(?:\.\d+)?$/.test(value)) return value
  return allowDate && Number.isFinite(Date.parse(value)) && new Date(value).toUTCString() === value ? value : undefined
}

function gatewayRateLimit(seconds: unknown, milliseconds: unknown) {
  return new EchoFlowApiError('service_unavailable', 429, undefined, undefined,
    echoFlowRetryHeader(seconds, true), echoFlowRetryHeader(milliseconds))
}

function throwIfRateLimited(response: Response): void {
  if (response.status !== 429) return
  void response.body?.cancel().catch(() => {})
  throw gatewayRateLimit(response.headers.get('retry-after'), response.headers.get('retry-after-ms'))
}

type SiteBridgeReply = { status?: unknown; body?: unknown; retryAfter?: unknown; retryAfterMs?: unknown }

// Preserve token_invalid for existing service callers while letting management
// requests distinguish a replaced login from the gateway rejecting this login.
class ReplacedLogin extends EchoFlowApiError {
  constructor() {
    super('token_invalid')
  }
}

export interface EchoFlowUserInfo {
  balance: number
  userGroup: string
  username: string
}

export type EchoFlowCurrency = {
  perUnit: number
  symbol: string
  rate: number
  tokens: boolean
}

export const DEFAULT_ECHOFLOW_CURRENCY: EchoFlowCurrency = {
  perUnit: 500_000,
  symbol: '$',
  rate: 1,
  tokens: false,
}

const CURRENCY_CACHE_TTL_MS = 10 * 60_000
const CURRENCY_TIMEOUT_MS = 8_000
const BALANCE_TIMEOUT_MS = 8_000
const SESSION_TIMEOUT_MS = 15_000
const KEY_PROBE_TIMEOUT_MS = 15_000
const DEVICE_TOKEN_NAME_PREFIX = 'echoflow-desktop-'
const PASTED_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/
const ROUTING_PRIORITIES = ['auto', 'price', 'speed', 'success_rate'] as const
const BATCH_UPDATE_FIELDS = ['name', 'group_ids', 'routing_priority', 'unlimited_quota'] as const
const TOKEN_USAGE_CACHE_TTL_MS = 10 * 60_000
const MAX_USAGE_RANGE_SECONDS = 180 * 24 * 60 * 60

export type TokenKeyHealth = 'valid' | 'invalid' | 'unknown'

export type EchoFlowAccountGroup = {
  id?: number | string
  name: string
  label?: string
  ratio?: number
  description?: string
  available?: boolean
}

export type AccountTokenUpdateInput = {
  ids: string[]
  updateFields: string[]
  fields: {
    name?: string
    groupIds?: number[]
    routingPriority?: string
    unlimitedQuota?: boolean
  }
}

let cachedDeviceSuffix: string | undefined
export function getDeviceTokenSuffix(): string {
  if (cachedDeviceSuffix) return cachedDeviceSuffix
  let username = ''
  try { username = os.userInfo().username } catch { username = '' }
  const material = `${os.hostname()}|${os.platform()}|${username}`
  cachedDeviceSuffix = createHash('sha256').update(material).digest('hex').slice(0, 6)
  return cachedDeviceSuffix
}

export function deviceTokenName(): string {
  return `${DEVICE_TOKEN_NAME_PREFIX}${getDeviceTokenSuffix()}`
}

export function parseEchoFlowCurrency(data: unknown): EchoFlowCurrency {
  const record = data && typeof data === 'object' ? data as Record<string, unknown> : {}
  const rawPerUnit = Number(record.quota_per_unit)
  const perUnit = Number.isFinite(rawPerUnit) && rawPerUnit > 0 ? rawPerUnit : DEFAULT_ECHOFLOW_CURRENCY.perUnit
  const type = String(record.currency_type ?? 'USD').toUpperCase()
  if (type === 'CNY') {
    const rawRate = Number(record.usd_exchange_rate)
    return { perUnit, symbol: '¥', rate: Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1, tokens: false }
  }
  if (type === 'CUSTOM') {
    const rawRate = Number(record.custom_currency_exchange_rate)
    const symbol = typeof record.custom_currency_symbol === 'string' && record.custom_currency_symbol.trim()
      ? record.custom_currency_symbol.trim().slice(0, 8)
      : '¤'
    return { perUnit, symbol, rate: Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1, tokens: false }
  }
  if (type === 'TOKENS') return { perUnit, symbol: '', rate: 1, tokens: true }
  return { ...DEFAULT_ECHOFLOW_CURRENCY, perUnit }
}

export function formatEchoFlowQuota(quota: number, currency: EchoFlowCurrency): string {
  if (currency.tokens) return String(Math.round(quota))
  return `${currency.symbol}${(quota / currency.perUnit * currency.rate).toFixed(2)}`
}

export function convertEchoFlowQuota(quota: number, currency: EchoFlowCurrency): number {
  if (currency.tokens) return Math.round(quota)
  return quota / currency.perUnit * currency.rate
}

export interface EchoFlowTokenOption {
  id: string
  name: string
  /** The gateway hands the key out once, at create time; a listed token may not have one. */
  key?: string
  /** A creation receipt survives listing lag until the gateway first returns this row. */
  awaitingListing?: boolean
  /** Retain the one-time value locally, but never select a row missing from the station. */
  missingFromList?: boolean
  /** The account has the new key but its providers have not acknowledged it. */
  pendingProviderSync?: true
  status?: string
  group?: string
  groupIds?: number[]
  routingPriority?: string
  keyTail?: string
  automatic?: boolean
  remainQuota?: number
  unlimitedQuota?: boolean
  /** Formatted quota text matching the station's currency configuration. */
  remainQuotaText?: string
}

export type EchoFlowTokenSummary = Omit<EchoFlowTokenOption, 'key' | 'awaitingListing' | 'missingFromList' | 'remainQuotaText'> & {
  keyPreview: string
  remainQuotaText?: string
  /** A matching key is stored locally. Eligibility also depends on status and provider synchronization. */
  hasKey?: boolean
  /** Local evidence that prevents selection, independent of the gateway's status. */
  keyState?: 'pending_listing' | 'key_mismatch'
}

export function isUnlistedReceipt(token: EchoFlowTokenOption | EchoFlowTokenSummary): boolean {
  // A second key-only response with the same name gets a private local ID.
  return token.id.startsWith('created:') ||
    ('awaitingListing' in token && token.awaitingListing === true && token.id.startsWith('local-')) ||
    ('keyState' in token && token.keyState === 'pending_listing')
}

function tokenKeyState(token: EchoFlowTokenOption | EchoFlowTokenSummary): EchoFlowTokenSummary['keyState'] {
  if (isUnlistedReceipt(token)) return 'pending_listing'
  if ('keyState' in token && token.keyState === 'key_mismatch') return 'key_mismatch'
  const key = 'key' in token && usableKey(token.key)
  if (key && token.keyTail && !key.endsWith(token.keyTail)) return 'key_mismatch'
}

function unavailableToken(token: EchoFlowTokenOption): boolean {
  return token.pendingProviderSync === true || token.missingFromList === true || tokenKeyState(token) !== undefined ||
    /^(?:0|2|3|4|disabled|expired|revoked|inactive|exhausted)$/i.test(token.status?.trim() ?? '') ||
    (token.unlimitedQuota === false && token.remainQuota !== undefined && token.remainQuota <= 0)
}

function pendingSyncKey(token: EchoFlowTokenOption): string | undefined {
  const { pendingProviderSync, ...candidate } = token
  if (!pendingProviderSync || unavailableToken(candidate)) return
  return usableKey(candidate.key)
}

export function hasUsableAccountKey(token: EchoFlowTokenSummary): boolean {
  return (token.hasKey ?? Boolean(token.keyPreview)) && !unavailableToken(token)
}

function isDeviceToken(name: string): boolean {
  const local = deviceTokenName()
  return name === local || (name.startsWith(`${local}-`) && /^[0-9a-f]{6}$/.test(name.slice(local.length + 1)))
}

function isLegacyApplicationToken(name: string): boolean {
  return name === PRODUCT_IDENTITY.cliCommand || PRODUCT_IDENTITY.legacyCliCommands.some(previous => previous === name)
}

export function isApplicationTokenName(name: string): boolean {
  return isDeviceToken(name) || isLegacyApplicationToken(name)
}

export function isMaskedApplicationToken(token: EchoFlowTokenSummary): boolean {
  return !unavailableToken(token) && !hasUsableAccountKey(token) && isApplicationTokenName(token.name)
}

/** A pinned token is never interchangeable with another token on the same account. */
export function deviceTokenChoice(
  tokens: EchoFlowTokenSummary[] | undefined,
  tokenId?: string,
  pendingName?: string,
  pendingId?: string,
): { token?: EchoFlowTokenSummary; canCreate: boolean; pendingListing?: boolean } {
  if (tokenId !== undefined) {
    return { token: tokens?.find(token => token.id === tokenId && hasUsableAccountKey(token)), canCreate: false }
  }
  if (pendingName) {
    const matches = tokens?.filter(token => pendingId ? token.id === pendingId : token.name === pendingName)
    if (matches?.some(isUnlistedReceipt)) return { canCreate: false, pendingListing: true }
    const receipt = matches?.length === 1 ? matches[0] : undefined
    return { token: receipt && hasUsableAccountKey(receipt) ? receipt : undefined, canCreate: false }
  }
  const local = tokens?.filter(token => isDeviceToken(token.name)) ?? []
  const legacy = tokens?.filter(token => isLegacyApplicationToken(token.name)) ?? []
  const key = local.find(hasUsableAccountKey) ?? legacy.find(hasUsableAccountKey)
  if (key) return { token: key, canCreate: false }
  if (local.some(isUnlistedReceipt) || legacy.some(isUnlistedReceipt)) return { canCreate: false, pendingListing: true }
  if (local.some(unavailableToken) || legacy.some(unavailableToken) || tokens?.some(token => token.pendingProviderSync)) {
    return { canCreate: false }
  }
  return { canCreate: true }
}

export type DeviceTokenAttempt = {
  credential: AbortSignal
  waiters: Set<AbortSignal>
  requestId: string
  reserved?: boolean
  sent?: boolean
  tokenId?: string
  promise?: Promise<string>
}

function checkDeviceRequest(attempt: DeviceTokenAttempt) {
  attempt.credential.throwIfAborted()
  if (![...attempt.waiters].some(waiter => !waiter.aborted)) throw new EchoFlowApiError('token_unavailable')
}

const pendingRequestSchema = z.object({
  requestId: z.string().min(1),
  tokenId: z.string().min(1).optional(),
  // Only an unlisted application receipt can travel with a suspended owner.
  receipt: z.string().min(1).optional(),
}).passthrough()

export type EchoFlowEndpoint = 'main' | 'dedicated'

export type EchoFlowAccount = {
  userId: string
  balance?: number
  currencySymbol?: string
  currencyTokens?: boolean
  userGroup?: string
  username?: string
  tokens?: EchoFlowTokenSummary[]
  refreshedAt?: number
  endpoint?: EchoFlowEndpoint
  /** A session or bearer account is usable only while this process holds it. */
  live?: boolean
}

export type EchoFlowCredential =
  | { kind: 'token'; userId: string; managementToken: string }
  | { kind: 'session'; userId: string; cookie: string; browser?: EchoFlowBrowserProfile; source?: 'desktop-auth' }
  | { kind: 'bearer'; userId: string; accessToken: string }

/**
 * The gateway binds a browser session to the network fingerprint it was
 * created with — client address plus the request's own headers — and answers
 * `Session network fingerprint changed` once they differ. These are the values
 * the Electron sign-in window used, replayed on every server-side call.
 */
export type EchoFlowBrowserProfile = {
  userAgent: string
  acceptLanguage?: string
}

type EchoFlowCredentialKind = EchoFlowCredential['kind']
type AccountCredential = EchoFlowCredential & { credentialRevision?: string }

type StoredEchoFlowAccount = {
  userId: string
  credential?: EchoFlowCredentialKind
  credentialRevision?: string
  tokenRevision?: string
  managementToken?: string
  balance?: number
  currencySymbol?: string
  currencyTokens?: boolean
  userGroup?: string
  username?: string
  tokens?: EchoFlowTokenOption[]
  /** Exact name reserved before an automatic POST, including any collision suffix. */
  pendingDeviceToken?: string
  pendingDeviceRequest?: z.infer<typeof pendingRequestSchema>
  refreshedAt?: number
  endpoint?: EchoFlowEndpoint
}

type StoredEchoFlowAccounts = {
  schemaVersion: 3
  echoflowsihubKeys?: EchoFlowTokenOption[]
  /** Unresolved application names for signed-out owners, never credentials. */
  pendingDeviceTokens?: Record<string, string>
  pendingDeviceRequests?: Record<string, z.infer<typeof pendingRequestSchema>>
  accounts: Record<EchoFlowEndpoint, StoredEchoFlowAccount | null>
}

type PersonalKeyChange =
  | { key: string; name: string; group?: string }
  | { id: string; name?: string; group?: string }

const EMPTY_ACCOUNTS: StoredEchoFlowAccounts = {
  schemaVersion: 3,
  accounts: { main: null, dedicated: null },
}

export const ECHOFLOW_BASE_URLS: Record<EchoFlowEndpoint, string> = {
  main: 'https://api.echoflowai.cc',
  dedicated: 'https://expapi.echoflowai.cc',
}

function uniqueMainToken(account: StoredEchoFlowAccount, tokenId: string) {
  if (account.endpoint === 'dedicated' || account.credential === 'bearer') return
  const [token, duplicate] = account.tokens?.filter(item => publicTokenId(item) === tokenId) ?? []
  if (token && !duplicate && !tokenKeyState(token)) return token
}

export class EchoFlowApiService {
  constructor(private defaultBaseUrl = ECHOFLOW_BASE_URLS.main) {}

  private readonly credentials = new Map<EchoFlowEndpoint, AccountCredential>()
  private readonly credentialVersions = { main: new AbortController(), dedicated: new AbortController() }
  private readonly tokenVersions = { main: new AbortController(), dedicated: new AbortController() }
  private nextListing = 0
  private readonly appliedListing: Record<EchoFlowEndpoint, { order: number; revision?: string }> = {
    main: { order: 0 }, dedicated: { order: 0 },
  }
  private readonly rejectedCredentials = new Set<EchoFlowEndpoint>()
  private readonly currencyCache = new Map<EchoFlowEndpoint, { value: EchoFlowCurrency; at: number }>()
  private readonly tokenUsageCache = new Map<string, { value: Record<string, number>; at: number }>()
  private readonly tokenUsageInflight = new Map<string, Promise<Record<string, number>>>()
  private currencyInflight = new Map<EchoFlowEndpoint, Promise<EchoFlowCurrency>>()
  // Do not reuse an old credential under a login's new version while it is being verified.
  private readonly pendingCredentials = new Map<EchoFlowEndpoint, AbortSignal>()
  private readonly deviceAttempts = new Map<EchoFlowEndpoint, DeviceTokenAttempt>()
  // Queue same-process operations before acquiring the shared account file lease.
  private static readonly accountFileLocks = new Map<string, Promise<void>>()

  private changeCredentialVersion(endpoint: EchoFlowEndpoint, cause: 'replaced' | 'rejected' = 'replaced'): AbortSignal {
    this.credentialVersions[endpoint].abort(cause === 'replaced' ? new ReplacedLogin() : new EchoFlowApiError('token_invalid'))
    if (endpoint === 'main') {
      this.tokenUsageCache.clear()
      this.tokenUsageInflight.clear()
    }
    this.credentialVersions[endpoint] = new AbortController()
    return this.credentialVersions[endpoint].signal
  }

  private credentialSignal(endpoint: EchoFlowEndpoint): AbortSignal {
    if (this.pendingCredentials.has(endpoint) || this.rejectedCredentials.has(endpoint)) {
      throw new EchoFlowApiError('token_invalid')
    }
    return this.credentialVersions[endpoint].signal
  }

  // A change of login or a refreshed token list can invalidate a channel
  // while its temporary provider index is being written.
  accountSignal(endpoint: EchoFlowEndpoint): AbortSignal {
    return AbortSignal.any([this.credentialSignal(endpoint), this.tokenVersions[endpoint].signal])
  }

  accountCredentialSignal(endpoint: EchoFlowEndpoint): AbortSignal {
    return this.credentialSignal(endpoint)
  }

  accountVersion(endpoint: EchoFlowEndpoint) {
    const signal = this.credentialVersions[endpoint].signal
    return {
      signal,
      pending: this.pendingCredentials.has(endpoint),
      get replaced() { return signal.reason instanceof ReplacedLogin },
    }
  }

  private getBaseUrl(endpoint?: EchoFlowEndpoint): string {
    if (!endpoint) return this.defaultBaseUrl
    return ECHOFLOW_BASE_URLS[endpoint] || this.defaultBaseUrl
  }

  async getAccounts(): Promise<Record<EchoFlowEndpoint, EchoFlowAccount | null>> {
    const stored = await this.readAccounts()
    return {
      main: stored.accounts.main ? toPublicAccount(stored.accounts.main, this.isLive('main', stored.accounts.main)) : null,
      dedicated: stored.accounts.dedicated ? toPublicAccount(stored.accounts.dedicated, this.isLive('dedicated', stored.accounts.dedicated)) : null,
    }
  }

  private isLive(endpoint: EchoFlowEndpoint, account: StoredEchoFlowAccount): boolean {
    if (this.rejectedCredentials.has(endpoint)) return false
    const credential = this.credentials.get(endpoint)
    if (credential && credential.credentialRevision !== account.credentialRevision) return false
    // Token accounts keep their credential on disk; session and bearer
    // credentials live in memory only, so they are usable only in this process.
    if (account.credential === 'session' || account.credential === 'bearer') {
      return credential?.kind === account.credential && credential.userId === account.userId
    }
    return true
  }

  async getAccount(endpoint: EchoFlowEndpoint = 'main'): Promise<EchoFlowAccount | null> {
    const accounts = await this.getAccounts()
    return accounts[endpoint]
  }

  // Read the published snapshot without triggering a migration or login.
  private storedMainKey(tokenId: string, apiKey: string, credential?: AccountCredential) {
    if (!usableKey(apiKey)) return
    try {
      const stored = normalizeStoredAccounts(JSON.parse(readFileSync(this.getAccountPath(), 'utf8')))
      const account = stored?.accounts.main
      if (!account) return
      if (credential) requireAccountOwner(account, credential)
      const token = uniqueMainToken(account, tokenId)
      if (!token) return
      const key = usableKey(token.key)
      if (key && withApiKeyPrefix(key) === apiKey) return { account, token }
    } catch {
      // Without an exact local match the old provider retains its unowned identity.
    }
  }

  // Session identity is available before a browser login is restored.
  storedMainKeyOwner(tokenId: string, apiKey: string) {
    return this.storedMainKey(tokenId, apiKey)?.account.userId
  }

  async confirmLegacyMainKey(userId: string, tokenId: string, apiKey: string, request: AbortSignal) {
    const signal = AbortSignal.any([request, this.accountSignal('main')])
    const { account, credential } = await this.managementAccount('main', signal, userId)
    const token = uniqueMainToken(account, tokenId)
    const key = usableKey(token?.key)
    if (!token || !key || unavailableToken(token)) throw new EchoFlowApiError('token_unavailable')
    // A different full key belongs to the current login, not the old mapping.
    if (withApiKeyPrefix(key) !== apiKey) return
    // Other processes can replace the login or list without aborting our signal.
    const isCurrent = () => {
      const current = this.storedMainKey(tokenId, apiKey, credential)
      return !signal.aborted && !!current && current.account.tokenRevision === account.tokenRevision &&
        this.isLive('main', current.account) && !unavailableToken(current.token)
    }
    return { signal, isCurrent }
  }

  /** Resolve the credential only after checking the owner of the saved token list. */
  private async managementAccount(endpoint: EchoFlowEndpoint, version: AbortSignal, userId?: string) {
    const account = (await this.readAccounts()).accounts[endpoint]
    version.throwIfAborted()
    if (userId !== undefined && account?.userId !== userId) throw new EchoFlowApiError('grant_changed', 409)
    const current = this.credentials.get(endpoint)
    if (current && current.credentialRevision !== account?.credentialRevision) throw new EchoFlowApiError('grant_changed', 409)
    if (!account || !this.isLive(endpoint, account)) throw new EchoFlowApiError('token_invalid')
    const credential = storedCredential(account) ?? current
    if (!credential) throw new EchoFlowApiError('token_invalid')
    requireAccountOwner(account, credential)
    return { account, credential }
  }

  clearCredential(endpoint: EchoFlowEndpoint, cause: 'replaced' | 'rejected' = 'replaced'): void {
    this.changeCredentialVersion(endpoint, cause)
    this.rejectedCredentials.add(endpoint)
    this.pendingCredentials.delete(endpoint)
    this.credentials.delete(endpoint)
  }

  /** Live session credential for main-station device credentials; never persisted to providers.json. */
  liveSessionCredential(endpoint: EchoFlowEndpoint = 'main'): Extract<EchoFlowCredential, { kind: 'session' }> | null {
    const credential = this.credentials.get(endpoint)
    if (!credential || credential.kind !== 'session' || !this.credentialSignalSafe(endpoint)) return null
    const { credentialRevision: _internal, ...session } = credential
    return session
  }

  private credentialSignalSafe(endpoint: EchoFlowEndpoint): boolean {
    try {
      this.credentialSignal(endpoint)
      return true
    } catch {
      return false
    }
  }

  /** Main-station request with the live session cookie and browser fingerprint, through the desktop network bridge when active. */
  async requestWithSession<T>(
    pathname: string,
    init: { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal; clearOnInvalid?: boolean } = {},
  ): Promise<{ status: number; data: T }> {
    const credential = this.liveSessionCredential('main')
    if (!credential) throw new EchoFlowApiError('token_invalid')
    const signal = AbortSignal.any([
      this.credentialSignal('main'),
      AbortSignal.timeout(SESSION_TIMEOUT_MS),
      ...(init.signal ? [init.signal] : []),
    ])
    const baseUrl = this.getBaseUrl('main')
    const bridge = siteNetworkBridgeConfig(credential)
    const extraHeaders = init.headers ?? {}
    const sessionFailure = (status: number, text: string) => {
      const failure = failureFromUpstream(status, text, credential)
      if (failure.code === 'token_invalid' && !signal.aborted && init.clearOnInvalid !== false) this.clearCredential('main', 'rejected')
      return failure
    }
    if (bridge) {
      const response = await fetch(`${bridge.url}/fetch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-echoflow-site-bridge': bridge.token },
        body: JSON.stringify({
          url: `${baseUrl}${pathname}`,
          method: init.method ?? 'GET',
          ...(init.body === undefined ? {} : { body: init.body }),
          headers: {
            ...sessionHeaders(baseUrl, credential),
            ...extraHeaders,
          },
        }),
        signal,
      }).catch(() => { throw new EchoFlowApiError('service_unavailable') })
      throwIfRateLimited(response)
      if (!response.ok) throw failureFromUpstream(response.status, await response.text().catch(() => ''), credential)
      const relay = await response.json().catch(() => null) as SiteBridgeReply | null
      const status = typeof relay?.status === 'number' ? relay.status : 0
      const text = typeof relay?.body === 'string' ? relay.body : ''
      if (status === 429) throw gatewayRateLimit(relay?.retryAfter, relay?.retryAfterMs)
      if (status === 401 || status === 403) throw sessionFailure(status, text)
      if (status < 200 || status >= 300) {
        if (status === 503) {
          const { message } = parseUpstreamFailure(text)
          throw new EchoFlowApiError('service_unavailable', status, safeGatewayDetail(message, credential))
        }
        throw failureFromUpstream(status, text, credential)
      }
      try {
        return { status, data: JSON.parse(text) as T }
      } catch {
        throw new EchoFlowApiError('invalid_response', status)
      }
    }
    const response = await fetch(`${baseUrl}${pathname}`, {
      method: init.method ?? 'GET',
      headers: { 'content-type': 'application/json', ...sessionHeaders(baseUrl, credential), ...extraHeaders },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal,
      ...getNetworkProxyFetchOptions(await loadNetworkSettings(), `${baseUrl}${pathname}`),
    }).catch((error) => {
      if (signal.aborted) throw new EchoFlowApiError('token_invalid')
      if (error instanceof EchoFlowApiError) throw error
      throw new EchoFlowApiError('service_unavailable')
    })
    throwIfRateLimited(response)
    const text = await response.text().catch(() => '')
    if (response.status === 401 || response.status === 403) throw sessionFailure(response.status, text)
    if (!response.ok) {
      if (response.status === 503) {
        const { message } = parseUpstreamFailure(text)
        throw new EchoFlowApiError('service_unavailable', response.status, safeGatewayDetail(message, credential))
      }
      throw failureFromUpstream(response.status, text, credential)
    }
    try {
      return { status: response.status, data: JSON.parse(text) as T }
    } catch {
      throw new EchoFlowApiError('invalid_response', response.status)
    }
  }

  async setCredential(endpoint: EchoFlowEndpoint, credential: EchoFlowCredential, signal?: AbortSignal): Promise<EchoFlowAccount> {
    signal?.throwIfAborted()
    // The main site signs in with a cookie and the gateway with its own bearer
    // token, so each kind is only valid on the endpoint it comes from.
    if (credential.kind === 'session' && endpoint === 'dedicated') {
      throw new EchoFlowApiError('token_invalid')
    }
    if (credential.kind === 'bearer' && endpoint === 'main') {
      throw new EchoFlowApiError('token_invalid')
    }
    const trimmed: AccountCredential = { ...credential, userId: credential.userId.trim(), credentialRevision: randomUUID() }
    if (!trimmed.userId) throw new EchoFlowApiError('token_invalid')

    // Cancelling this attempt must stop its own I/O, without revoking the
    // previously verified session or the session once it has been published.
    const login = this.changeCredentialVersion(endpoint)
    const version = signal ? AbortSignal.any([login, signal]) : login
    this.pendingCredentials.set(endpoint, version)
    const release = () => {
      if (this.pendingCredentials.get(endpoint) === version) this.pendingCredentials.delete(endpoint)
    }
    signal?.addEventListener('abort', release, { once: true })
    try {
      const original = (await this.readAccounts()).accounts[endpoint]
      version.throwIfAborted()
      const user = await this.validateCredential(trimmed, endpoint, version)
      version.throwIfAborted()
      const tokens = trimmed.kind === 'token'
        ? await this.listTokensForCredential(trimmed, endpoint, version, original?.userId === trimmed.userId ? original : undefined)
        : undefined

      return await this.commitAccount(endpoint, version, trimmed, (previous) => {
        if (previous?.userId !== original?.userId || previous?.credentialRevision !== original?.credentialRevision) {
          throw new EchoFlowApiError('grant_changed', 409)
        }
        const sameAccount = previous?.userId === trimmed.userId ? previous : undefined
        const { managementToken: _previousToken, ...metadata } = sameAccount ?? {}
        const currencyMeta = currencyAccountFields(this.currencyCache.get(endpoint)?.value)
        return trimmed.kind === 'token'
        ? {
            ...metadata,
            userId: trimmed.userId,
            credential: 'token',
            managementToken: trimmed.managementToken,
            ...user,
            ...currencyMeta,
            tokens: decorateTokenQuotas(
              reattachStoredTokenKeys(tokens ?? [], sameAccount),
              this.currencyCache.get(endpoint)?.value ?? DEFAULT_ECHOFLOW_CURRENCY,
            ),
            refreshedAt: Date.now(),
            endpoint,
          }
        : {
            ...metadata,
            userId: trimmed.userId,
            credential: trimmed.kind,
            username: user.username || sameAccount?.username,
            ...currencyMeta,
            endpoint,
          }
      })
    } catch (error) {
      version.throwIfAborted()
      throw error
    } finally {
      signal?.removeEventListener('abort', release)
      release()
    }
  }

  async bindAccount(userId: string, managementToken: string, endpoint: EchoFlowEndpoint = 'main'): Promise<EchoFlowAccount> {
    const trimmedToken = managementToken.trim()
    if (!trimmedToken) throw new EchoFlowApiError('token_invalid')
    return this.setCredential(endpoint, { kind: 'token', userId, managementToken: trimmedToken })
  }

  // Kept as a compatibility boundary for older clients. It only reads the
  // requested account now; it never changes credentials or aliases a route.
  async updateEndpoint(endpoint: EchoFlowEndpoint): Promise<EchoFlowAccount> {
    const account = await this.getAccount(endpoint)
    if (!account) throw new EchoFlowApiError('token_invalid')
    return account
  }

  async refreshAccount(endpoint: EchoFlowEndpoint = 'main', userId?: string): Promise<EchoFlowAccount> {
    const version = this.credentialSignal(endpoint)
    const { credential } = await this.managementAccount(endpoint, version, userId)
    version.throwIfAborted()

    try {
      const user = await this.validateCredential(credential, endpoint, version)
      version.throwIfAborted()
      return await this.refreshTokens(endpoint, version, credential, user)
    } catch (error) {
      console.warn('[echoflow-api] account-refresh-failed:', JSON.stringify({
        endpoint,
        kind: credential.kind,
        status: error instanceof EchoFlowApiError ? error.status : undefined,
        code: error instanceof EchoFlowApiError ? error.code : 'unexpected',
      }))
      // A rejected credential must not keep the account looking live: the UI
      // offers sign-in again only when the account is not live.
      if (error instanceof EchoFlowApiError && error.code === 'token_invalid' && !version.aborted) {
        this.clearCredential(endpoint, 'rejected')
      }
      throw error
    }
  }

  private async refreshTokens(endpoint: EchoFlowEndpoint, version: AbortSignal, credential: AccountCredential,
    user?: EchoFlowUserInfo, created?: {
      id?: string; name: string; key?: string; attempt?: DeviceTokenAttempt; replacedKey?: string; pendingProviderSync?: boolean
    }): Promise<EchoFlowAccount> {
    const listing = ++this.nextListing
    // The POST may be the only response containing the full key. Commit it
    // under the original login before waiting for any further network I/O.
    if (created) {
      await this.commitAccount(endpoint, version, credential, previous => {
        const owner = requireAccountOwner(previous, credential)
        const stored = { ...owner }
        if (created.attempt && created.id && owner.pendingDeviceRequest?.requestId === created.attempt.requestId) {
          stored.pendingDeviceRequest = { ...owner.pendingDeviceRequest, tokenId: created.id }
        }
        if (created.key) {
          stored.tokens = rememberCreatedToken(owner.tokens ?? [], {
            id: created.id, name: created.name, key: created.key,
            ...(created.pendingProviderSync && { pendingProviderSync: true }),
          })
        }
        return stored
      }, listing, !!created.key)
    }
    const observed = requireAccountOwner((await this.readAccounts()).accounts[endpoint], credential)
    version.throwIfAborted()
    let rejected = false
    const tokens = await this.listTokensForCredential(credential, endpoint, version, observed).catch((error) => {
      // The create response is the only copy of that key; a list that
      // fails right after must not take it down with it.
      if (!created?.key) throw error
      // A key-only receipt is saved, but setup still needs its gateway ID.
      if (created.attempt && !created.id && error instanceof EchoFlowApiError && error.status === 429) throw error
      rejected = error instanceof EchoFlowApiError && error.code === 'token_invalid'
      console.warn('[echoflow-api] token-list-after-create-failed:', JSON.stringify({
        endpoint,
        code: error instanceof EchoFlowApiError ? error.code : 'unexpected',
        status: error instanceof EchoFlowApiError ? error.status : undefined,
      }))
      return null
    })
    // A lagging post-reset list may still contain the exact key just retired.
    if (created?.replacedKey) {
      const listed = tokens?.find(token => token.id === created.id)
      if (listed?.key && withApiKeyPrefix(listed.key) === withApiKeyPrefix(created.replacedKey)) delete listed.key
    }
    const verified = tokens && endpoint === 'main'
      ? await this.verifyPendingReceipt(observed, tokens, credential, version) : undefined
    const account = await this.commitAccount(endpoint, version, credential, current => {
      const previous = requireAccountOwner(current, credential)
      // A different writer can publish a newer snapshot while this GET is
      // in flight. Local overlapping GETs still follow their start order.
      const applied = this.appliedListing[endpoint]
      if (!tokens || listing < applied.order ||
          (previous.tokenRevision !== observed.tokenRevision && previous.tokenRevision !== applied.revision)) return previous
      const latest = reattachStoredTokenKeys(tokens, previous, verified)
      return {
        ...previous,
        userId: credential.userId,
        credential: credential.kind,
        ...(credential.kind === 'token' ? { managementToken: credential.managementToken } : {}),
        ...user,
        ...currencyAccountFields(this.currencyCache.get(endpoint)?.value),
        tokens: decorateTokenQuotas(latest, this.currencyCache.get(endpoint)?.value ?? DEFAULT_ECHOFLOW_CURRENCY),
        ...(user ? { refreshedAt: Date.now() } : {}),
        endpoint,
      }
    }, listing)
    version.throwIfAborted()
    if (rejected) {
      this.clearCredential(endpoint, 'rejected')
      account.live = false
    }
    return account
  }

  /**
   * Creates a call token with the same defaults the site's own console uses.
   * `unlimited_quota` is not optional: without it the gateway makes a token
   * with zero quota, which authenticates and then refuses every request.
   * `routing_priority: 'auto'` is the console's answer to "At least one group
   * must be selected when smart routing is disabled" — smart routing on.
   */
  async createAccountToken(
    endpoint: EchoFlowEndpoint = 'main', name?: string, userId?: string, attempt?: DeviceTokenAttempt,
  ): Promise<EchoFlowAccount> {
    const resolvedName = name?.trim() || (endpoint === 'main' ? deviceTokenName() : PRODUCT_IDENTITY.name)
    const version = this.credentialSignal(endpoint)
    try {
      return await this.createToken(endpoint, resolvedName, version, userId, attempt)
    } catch (error) {
      const refused = error instanceof EchoFlowApiError && error.rejectedOperation === 'create_token' && !version.aborted
      if (attempt?.reserved && userId && (!attempt.sent || refused)) {
        await this.releaseDeviceToken(endpoint, userId, attempt.requestId)
      }
      if (error instanceof EchoFlowApiError && error.code === 'token_invalid' && !version.aborted) {
        this.clearCredential(endpoint, 'rejected')
      }
      throw error
    }
  }

  private async createToken(
    endpoint: EchoFlowEndpoint, name: string, version: AbortSignal, userId?: string, attempt?: DeviceTokenAttempt,
  ): Promise<EchoFlowAccount> {
    // A management-token account keeps its credential on disk, so creating a
    // token must work right after a restart, before any refresh loads it.
    const { account: stored, credential } = await this.managementAccount(endpoint, version, userId)
    const body = endpoint === 'dedicated'
      ? { name, group_id: await this.getDedicatedGroupId(credential, version) }
      : { name, expired_time: -1, remain_quota: 0, unlimited_quota: true, model_limits_enabled: false, model_limits: '', routing_priority: 'auto' }
    version.throwIfAborted()
    const uncertainCreate = (error?: EchoFlowApiError) => new EchoFlowApiError(
      'service_unavailable', error?.status, 'create outcome is uncertain; check the gateway token list before retrying',
      undefined, error?.retryAfter, error?.retryAfterMs,
    )
    let response: unknown
    try {
      response = await this.fetchManagementApi(endpoint === 'dedicated' ? '/api/v1/keys' : '/api/token/', credential, endpoint, {
        method: 'POST', body: JSON.stringify(body), operation: 'create_token', version,
        deviceRequest: attempt ? { name, attempt } : undefined,
      })
    } catch (error) {
      if (!(error instanceof EchoFlowApiError)) throw error
      const unreadableSuccess = error.code === 'invalid_response' && error.status !== undefined && error.status >= 200 && error.status < 300
      if (error.code !== 'service_unavailable' && !unreadableSuccess) throw error
      throw uncertainCreate(error)
    }
    version.throwIfAborted()
    if (!response || typeof response !== 'object' || Array.isArray(response)) throw uncertainCreate()
    const created: GatewayEnvelope = response
    const refusal = gatewayRefusal(created)
    if (refusal) {
      throw gatewayError(refusal, credential, hasNoWriteResult(created) ? 'create_token' : undefined)
    }
    // The gateway hands the key out once, right here; its token list never
    // repeats it, so this is the only chance to keep it.
    const data = created.data
    const item = data && typeof data === 'object' ? data : undefined
    const id = item && 'id' in item ? stringFrom(item.id)?.trim() || undefined : undefined
    const key = usableKey(item && 'key' in item ? item.key : data)
    const createdKey = key?.startsWith('sk-') ? key : undefined
    if (attempt) attempt.tokenId = id
    const receipt = createdKey || (attempt && id) ? { id, name, key: createdKey, attempt } : undefined
    const account = await this.refreshTokens(endpoint, version, credential, undefined, receipt)
    if (createdKey) return account
    const matches = account.tokens?.filter(token => id ? token.id === id : token.name === name)
    if (!matches?.length) {
      throw new EchoFlowApiError('invalid_response', undefined, 'the created token is not present in the gateway list; refresh before retrying')
    }
    if (matches.length !== 1 || !matches[0]?.keyPreview ||
        (!id && stored.tokens?.some(token => publicTokenId(token) === matches[0]?.id && usableKey(token.key)))) {
      throw new EchoFlowApiError('invalid_response', undefined, 'the gateway did not provide a usable new key; check the token list before retrying')
    }
    return account
  }

  /** The dedicated gateway's call-token resource is `/api/v1/keys`, and every key needs a group. */
  private async getDedicatedGroupId(credential: EchoFlowCredential, version: AbortSignal) {
    const groups = await this.fetchManagementApi<{ success?: boolean; code?: unknown; message?: unknown; data?: unknown }>(
      '/api/v1/groups/available', credential, 'dedicated', { version },
    )
    const refusal = gatewayRefusal(groups)
    if (refusal) throw gatewayError(refusal, credential)
    const groupId = firstGroupId(groups.data ?? groups)
    if (groupId === null) {
      throw new EchoFlowApiError('invalid_response', undefined, 'the gateway offers no group to create a call token in')
    }
    return groupId
  }

  async personalKeys() {
    return ((await this.readAccounts()).echoflowsihubKeys ?? []).map(toTokenSummary)
  }

  async updatePersonalKey(input: PersonalKeyChange) {
    return this.commitPersonalKey(input, async summary => summary)
  }

  // Keep the account lock through the provider commit so a failed index write
  // can restore the exact previous key list without undoing another edit.
  async commitPersonalKey<T>(input: PersonalKeyChange, commit: (summary: EchoFlowTokenSummary) => Promise<T>) {
    return this.withAccountFile(async file => {
      const accounts = await this.readAccountsFile(file)
      const keys = [...(accounts.echoflowsihubKeys ?? [])]
      let entry: EchoFlowTokenOption
      if ('key' in input) {
        if (!usableKey(input.key)) throw new EchoFlowApiError('token_invalid', undefined, 'enter a complete personal key')
        const existing = keys.find(item => item.key === input.key)
        if (existing) return commit(toTokenSummary(existing))
        entry = { ...input, id: randomUUID() }
        keys.push(entry)
      } else {
        const index = keys.findIndex(item => item.id === input.id)
        if (index < 0) throw new EchoFlowApiError('token_invalid', undefined, 'the personal key is no longer available')
        entry = { ...keys[index]! }
        keys[index] = entry
        if ('name' in input && input.name) entry.name = input.name
        else if ('group' in input) {
          if (entry.group === input.group) return commit(toTokenSummary(entry))
          entry.group = input.group
        } else if (!('name' in input)) keys.splice(index, 1)
      }
      await this.writeAccounts({ ...accounts, echoflowsihubKeys: keys }, file)
      try {
        return await commit(toTokenSummary(entry))
      } catch (error) {
        await this.writeAccounts(accounts, file)
        throw error
      }
    })
  }

  async personalKey(id: string) {
    const item = (await this.readAccounts()).echoflowsihubKeys?.find(entry => entry.id === id)
    const key = usableKey(item?.key)
    if (!item || !key) throw new EchoFlowApiError('token_invalid', undefined, 'the personal key is unavailable; add the complete key again')
    return { ...item, name: toTokenSummary(item).name, key }
  }

  async selectAccountToken(endpoint: EchoFlowEndpoint, id: string, userId?: string): Promise<EchoFlowTokenOption & { key: string }> {
    const version = this.accountSignal(endpoint)
    const accounts = await this.readAccounts()
    version.throwIfAborted()
    const account = accounts.accounts[endpoint]
    if (userId !== undefined && (!account || account.userId !== userId || !this.isLive(endpoint, account))) {
      throw new EchoFlowApiError('token_invalid')
    }
    const token = account?.tokens?.find(candidate => publicTokenId(candidate) === id)
    if (!token) throw new EchoFlowApiError('token_invalid')
    if (unavailableToken(token)) {
      throw new EchoFlowApiError('token_invalid', undefined, 'this token is unavailable; check its status in the console')
    }
    // A literal "sk-" is not a credential. The gateway only returns a key when
    // a token is created, so a listed token without a stored key cannot be
    // turned into a provider; saying so is the only honest answer.
    const key = usableKey(token.key)
    if (!key) {
      throw new EchoFlowApiError(
        'token_invalid',
        undefined,
        'this token has no stored key; its key is only shown when the token is created, so create a new token',
      )
    }
    const summary = toTokenSummary(token)
    return { ...token, id: summary.id, name: summary.name, key: withApiKeyPrefix(key) }
  }

  async disconnectAccount(endpoint: EchoFlowEndpoint = 'main', userId?: string): Promise<void> {
    // A direct, unconditional sign-out also cancels a pending first login.
    // A scoped request must confirm the stored owner before revoking anything.
    if (userId === undefined) this.clearCredential(endpoint)
    const { signal, pending } = this.accountVersion(endpoint)
    const checkLogin = () => {
      if (pending || signal.aborted) throw new EchoFlowApiError('grant_changed', 409)
    }
    checkLogin()
    await this.withAccountFile(async (accountPath) => {
      const accounts = await this.readAccountsFile(accountPath)
      checkLogin()
      if (userId !== undefined && accounts.accounts[endpoint]?.userId !== userId) {
        throw new EchoFlowApiError('grant_changed', 409)
      }
      await this.writeAccounts(replaceAccount(accounts, endpoint, null), accountPath, checkLogin)
      if (signal.aborted) {
        await this.writeAccounts(accounts, accountPath)
        throw new EchoFlowApiError('grant_changed', 409)
      }
      if (userId !== undefined) this.clearCredential(endpoint)
    })
  }

  /** Rotate a main-station token's key on the gateway and capture the newly returned plaintext. */
  async resetAccountTokenKey(
    endpoint: EchoFlowEndpoint, tokenId: string, userId?: string, pendingProviderSync = false,
  ): Promise<{ id: string; name: string; key: string }> {
    if (endpoint !== 'main') throw new EchoFlowApiError('token_invalid', undefined, 'resetting keys is only supported on the main station')
    const version = this.credentialSignal(endpoint)
    const { account, credential } = await this.managementAccount(endpoint, version, userId)
    const target = account.tokens?.find(item => !item.missingFromList && publicTokenId(item) === tokenId)
    if (!target) throw new EchoFlowApiError('token_invalid', undefined, 'the token is not in this account')
    const rawId = /^\d+$/.test(target.id) ? target.id : undefined
    if (!rawId) throw new EchoFlowApiError('token_invalid', undefined, 'this token entry does not carry a gateway id')
    // Reject overlapping rotations across desktop and CLI processes. Keep the
    // account file available to unrelated reads and writes during the POST.
    const resetId = createHash('sha256').update(JSON.stringify([account.userId, rawId])).digest('hex')
    const lockfilePath = this.getAccountPath() + '.reset-' + resetId + '.lock'
    const guard = lockDirectoryGuard(lockfilePath)
    return withLease(async onCompromised => {
      try {
        return await lock(lockfilePath + '.' + randomUUID(), {
          lockfilePath, fs: guard.fs, realpath: false, retries: 0, onCompromised,
        })
      } catch (error) {
        if (errnoCode(error) === 'ELOCKED') throw new EchoFlowApiError('token_reset_in_progress', 409)
        throw error
      }
    }, () => this.rotateMainToken(credential, version, rawId, target, pendingProviderSync), guard.inspect)
  }

  private async rotateMainToken(
    credential: AccountCredential, version: AbortSignal, rawId: string, target: EchoFlowTokenOption, pendingProviderSync: boolean,
  ) {
    version.throwIfAborted()
    const response = await this.fetchManagementApi<{ success?: boolean; message?: string; data?: unknown }>(
      `/api/token/${rawId}/reset_key`, credential, 'main', { method: 'POST', version },
    )
    version.throwIfAborted()
    const refusal = response && typeof response === 'object' ? gatewayRefusal(response) : undefined
    if (refusal) throw gatewayError(refusal, credential)
    const raw = response.data && typeof response.data === 'object' && 'key' in response.data
      ? (response.data as { key?: unknown }).key
      : response.data
    const clean = typeof raw === 'string' ? raw.trim().replace(/^sk-/, '') : ''
    const rotated = usableKey(clean ? `sk-${clean}` : undefined)
    if (!rotated) throw new EchoFlowApiError('invalid_response', undefined, 'the gateway did not return the new key')
    await this.refreshTokens('main', version, credential, undefined, {
      id: rawId, name: target.name, key: rotated, replacedKey: usableKey(target.key), pendingProviderSync,
    })
    // A bind can complete while the listing is in flight. Publish only a
    // receipt that still matches this login's latest complete stored value.
    const { account } = await this.managementAccount('main', version, credential.userId)
    const current = account.tokens?.find(item => item.id === rawId)
    const key = usableKey(current?.key)
    if (!current || current.missingFromList || tokenKeyState(current) || !key || withApiKeyPrefix(key) !== rotated) {
      throw new EchoFlowApiError('grant_changed', 409)
    }
    return { id: rawId, name: toTokenSummary(current).name, key: withApiKeyPrefix(key) }
  }

  /** Probe a held sk- key without risking gateway lockout: 401/403 means invalid, network/5xx/429 stay unknown. */
  async probeTokenKeyHealth(endpoint: EchoFlowEndpoint, key: string, version?: AbortSignal): Promise<TokenKeyHealth> {
    const fullKey = withApiKeyPrefix(key.trim())
    if (!usableKey(fullKey)) return 'invalid'
    const baseUrl = this.getBaseUrl(endpoint)
    const url = `${baseUrl}/api/usage/token/`
    try {
      const proxy = getNetworkProxyFetchOptions(await loadNetworkSettings(), url)
      version?.throwIfAborted()
      const response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${fullKey}` },
        signal: AbortSignal.timeout(KEY_PROBE_TIMEOUT_MS),
        ...proxy,
      })
      const body = await response.json().catch(() => null) as { success?: unknown; message?: unknown; code?: unknown } | null
      if (response.status === 401 || response.status === 403) return 'invalid'
      if (body && body.success === false && isAuthFailure(typeof body.message === 'string' ? body.message : undefined)) {
        return 'invalid'
      }
      if (response.ok && body && body.success !== false) return 'valid'
      return 'unknown'
    } catch {
      return 'unknown'
    }
  }

  /** Capture before reading a request body or provider index so a slow caller
   * sees the same result even if another caller receives a refusal first. */
  beginDeviceTokenAttempt(endpoint: EchoFlowEndpoint): DeviceTokenAttempt {
    const { signal: credential, pending } = this.accountVersion(endpoint)
    if (pending) throw new EchoFlowApiError('token_invalid')
    let attempt = this.deviceAttempts.get(endpoint)
    if (!attempt || attempt.credential !== credential) {
      attempt = { credential, waiters: new Set(), requestId: randomUUID() }
      this.deviceAttempts.set(endpoint, attempt)
    }
    return attempt
  }

  /** Only explicit setup may provision a key. Reads and inference never enter this path. */
  async getOrPrepareDeviceToken(
    endpoint: EchoFlowEndpoint = 'main',
    options: {
      userId?: string
      tokenId?: string
      createIfNeeded?: boolean
      signal?: AbortSignal
      authorize?: (mayCreate: boolean) => Promise<void>
    } = {},
    attempt = this.beginDeviceTokenAttempt(endpoint),
  ): Promise<EchoFlowTokenOption & { key: string }> {
    const { signal: credential, pending } = this.accountVersion(endpoint)
    if (pending || credential !== attempt.credential) throw new EchoFlowApiError('token_invalid')
    const signal = options.signal ? AbortSignal.any([credential, options.signal]) : credential
    signal.throwIfAborted()
    const account = await this.getAccount(endpoint)
    signal.throwIfAborted()
    if (!account || account.live === false || (options.userId && account.userId !== options.userId)) {
      throw new EchoFlowApiError('token_invalid')
    }
    const reservation = options.tokenId ? undefined : await this.pendingDeviceRequest(endpoint, account.userId)
    signal.throwIfAborted()
    let choice = deviceTokenChoice(account.tokens, options.tokenId, reservation?.name, reservation?.tokenId)
    // A temporary list can omit a binding or report a stale mask. A retry
    // may recover that ID, but a conflicting mask never authorizes issuance.
    const missing = options.tokenId && !account.tokens?.some(token => token.id === options.tokenId)
    const mismatch = account.tokens?.find(token =>
      token.keyState === 'key_mismatch' && (options.tokenId ? token.id === options.tokenId : isApplicationTokenName(token.name)))
    const recheckId = missing ? options.tokenId : mismatch?.id
    if (!choice.token && !reservation && recheckId) {
      const refreshed = await this.refreshAccount(endpoint, account.userId)
      signal.throwIfAborted()
      choice = deviceTokenChoice(refreshed.tokens, recheckId)
      if (!choice.token) throw new EchoFlowApiError('token_unavailable')
    }
    if (options.tokenId && !choice.token) throw new EchoFlowApiError('token_unavailable')
    // Each funding source checks its own eligibility before it can join a write.
    await options.authorize?.(choice.canCreate)
    signal.throwIfAborted()
    if (!reservation && choice.token) {
      const selected = await this.selectAccountToken(endpoint, choice.token.id, account.userId)
      if (options.authorize) return selected // The caller validates this key against the free catalog.
      const health = await this.probeTokenKeyHealth(endpoint, selected.key, signal)
      signal.throwIfAborted()
      if (health !== 'invalid') return this.selectAccountToken(endpoint, selected.id, account.userId)
      throw new EchoFlowApiError('token_unavailable')
    }
    if (options.tokenId || (!reservation && !choice.canCreate && !choice.pendingListing) || options.createIfNeeded !== true) {
      throw new EchoFlowApiError('token_unavailable')
    }
    attempt.waiters.add(signal)
    try {
      attempt.promise ??= this.provisionDeviceToken(endpoint, account.userId, attempt, reservation)
      const id = await attempt.promise
      signal.throwIfAborted()
      return this.selectAccountToken(endpoint, id, account.userId)
    } finally {
      attempt.waiters.delete(signal)
    }
  }

  private async provisionDeviceToken(
    endpoint: EchoFlowEndpoint,
    userId: string,
    attempt: DeviceTokenAttempt,
    reservation?: { name: string; tokenId?: string },
  ): Promise<string> {
    const { credential } = attempt
    try {
      // Every explicit retry reconciles the list first. The durable reservation
      // blocks another POST if the previous one has no confirmed outcome.
      const account = await this.refreshAccount(endpoint, userId).catch(error => {
        const failure = error instanceof EchoFlowApiError ? error : undefined
        if (failure?.code === 'token_invalid' || failure?.code === 'grant_changed') throw error
        if (failure?.status === 429) {
          throw new EchoFlowApiError('rate_limited', 429, undefined, undefined, failure.retryAfter, failure.retryAfterMs)
        }
        throw new EchoFlowApiError('token_list_failed', failure?.status)
      })
      credential.throwIfAborted()
      if (account.userId !== userId || account.live === false) throw new EchoFlowApiError('token_invalid')
      if (!account.tokens) throw new EchoFlowApiError('token_list_failed')
      const choice = deviceTokenChoice(account.tokens, undefined, reservation?.name, reservation?.tokenId)
      if (choice.pendingListing) throw new EchoFlowApiError('token_list_failed')
      if (await this.hasPendingDeviceToken(endpoint, userId)) throw new EchoFlowApiError('token_unavailable')
      credential.throwIfAborted()
      if (choice.token) return choice.token.id
      if (!choice.canCreate) throw new EchoFlowApiError('token_unavailable')
      checkDeviceRequest(attempt)
      const base = deviceTokenName()
      const name = account.tokens.some(token => token.name === base)
        ? `${base}-${randomBytes(3).toString('hex')}`
        : base
      const created = await this.createAccountToken(endpoint, name, userId, attempt).catch(async error => {
        if (credential.aborted || (error instanceof EchoFlowApiError && (error.rejectedOperation || error.code === 'grant_changed'))) throw error
        // Another process may already have committed this receipt, or our own
        // post-create sync may have failed after saving the only copy of the key.
        const saved = await this.getAccount(endpoint)
        if (saved?.userId !== userId || await this.hasPendingDeviceToken(endpoint, userId) ||
            !saved.tokens?.some(token => token.name === name && hasUsableAccountKey(token))) {
          throw error
        }
        return saved
      })
      credential.throwIfAborted()
      if (created.userId !== userId || created.live === false) throw new EchoFlowApiError('token_invalid')
      const matches = created.tokens?.filter(token => attempt.tokenId ? token.id === attempt.tokenId : token.name === name)
      if (matches?.some(isUnlistedReceipt)) throw new EchoFlowApiError('token_list_failed')
      if (matches?.length !== 1 || !hasUsableAccountKey(matches[0]!)) throw new EchoFlowApiError('token_unavailable')
      return matches[0]!.id
    } finally {
      if (this.deviceAttempts.get(endpoint) === attempt) this.deviceAttempts.delete(endpoint)
    }
  }

  private async reserveDeviceToken(
    endpoint: EchoFlowEndpoint, credential: AccountCredential, name: string, attempt: DeviceTokenAttempt,
  ): Promise<void> {
    const check = () => checkDeviceRequest(attempt)
    await this.withAccountFile(async file => {
      const stored = await this.readAccountsFile(file)
      check()
      const account = requireAccountOwner(stored.accounts[endpoint], credential)
      if (!account.tokens) throw new EchoFlowApiError('token_list_failed')
      if ((account.pendingDeviceToken && isDeviceToken(account.pendingDeviceToken)) ||
          account.tokens.some(token => token.name === name) ||
          !deviceTokenChoice(account.tokens.map(toTokenSummary)).canCreate) {
        throw new EchoFlowApiError('token_unavailable')
      }
      account.pendingDeviceToken = name
      account.pendingDeviceRequest = { requestId: attempt.requestId }
      await this.writeAccounts(stored, file, check)
      attempt.reserved = true
    })
  }

  private async releaseDeviceToken(
    endpoint: EchoFlowEndpoint, userId: string, requestId: string,
  ): Promise<void> {
    await this.withAccountFile(async file => {
      const stored = await this.readAccountsFile(file)
      const account = stored.accounts[endpoint]
      if (account?.userId === userId && account.pendingDeviceRequest?.requestId === requestId) {
        delete account.pendingDeviceToken
        delete account.pendingDeviceRequest
      } else {
        // A login may have moved the reservation while the rename was in flight.
        const owner = deviceOwner(endpoint, userId)
        if (stored.pendingDeviceRequests?.[owner]?.requestId !== requestId) return
        delete stored.pendingDeviceRequests[owner]
        delete stored.pendingDeviceTokens?.[owner]
      }
      await this.writeAccounts(stored, file)
    })
  }

  async pendingDeviceRequest(endpoint: EchoFlowEndpoint, userId: string) {
    const account = (await this.readAccounts()).accounts[endpoint]
    if (account?.userId === userId && account.pendingDeviceToken && isDeviceToken(account.pendingDeviceToken)) {
      return { name: account.pendingDeviceToken, tokenId: account.pendingDeviceRequest?.tokenId }
    }
  }

  async hasPendingDeviceToken(endpoint: EchoFlowEndpoint, userId: string): Promise<boolean> {
    return (await this.pendingDeviceRequest(endpoint, userId)) !== undefined
  }

  private async findMainTokenByKey(fullKey: string, credential: EchoFlowCredential, version: AbortSignal) {
    let found: EchoFlowTokenOption[]
    try {
      const response = await this.fetchManagementApi<{ success?: boolean; message?: string; data?: unknown }>(
        '/api/token/search', credential, 'main', { version, headers: { 'X-Token-Search': fullKey } },
      )
      const refusal = gatewayRefusal(response)
      if (refusal) {
        if (isAuthFailure(refusal)) throw new EchoFlowApiError('token_invalid', undefined, safeGatewayDetail(refusal, credential))
        throw new EchoFlowApiError('service_unavailable', undefined, 'token search is unavailable; retry later')
      }
      const payload = response.data as { items?: unknown[] } | unknown[] | undefined
      const list = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : []
      found = list.map(normalizeToken).filter((item): item is EchoFlowTokenOption => !!item)
    } catch (error) {
      if (error instanceof EchoFlowApiError) {
        if (error.code === 'token_invalid') {
          if (error.detail?.includes(fullKey.slice(3))) throw new EchoFlowApiError('token_invalid', error.status)
          throw error
        }
        throw new EchoFlowApiError('service_unavailable', error.status, 'token search is unavailable; retry later',
          undefined, error.retryAfter, error.retryAfterMs)
      }
      throw new EchoFlowApiError('service_unavailable', undefined, 'token search is unavailable; retry later')
    }
    const match = found.length === 1 ? found[0] : undefined
    const tail = match?.keyTail?.trim()
    if (!match || (tail && !fullKey.endsWith(tail))) {
      throw new EchoFlowApiError('token_key_mismatch', 400, 'the key does not uniquely belong to this token')
    }
    return match
  }

  /** The gateway may return the key before its ID, or list the mask before
   * the POST replies. Resolve that receipt before entering the write lease. */
  private async verifyPendingReceipt(
    account: StoredEchoFlowAccount, tokens: EchoFlowTokenOption[], credential: EchoFlowCredential, version: AbortSignal,
  ) {
    const name = account.pendingDeviceToken
    if (!name || !isDeviceToken(name) || account.pendingDeviceRequest?.tokenId) return
    const held = account.tokens?.filter(token => token.name === name) ?? []
    const receipt = held.find(token => token.awaitingListing && isUnlistedReceipt(token))
    const key = usableKey(receipt?.key)
    if (!key) return
    const candidates = tokens.filter(token => token.name === name)
    if (!candidates.length) return
    const candidate = candidates.length === 1 ? candidates[0] : undefined
    if (candidate?.keyTail && !key.endsWith(candidate.keyTail)) return
    if (held.length === 1 && candidate && (candidate.keyTail || candidate.key === key)) {
      return { id: candidate.id, key }
    }
    const match = await this.findMainTokenByKey(key, credential, version)
    if (candidates.some(row => row.id === match.id && (!row.keyTail || key.endsWith(row.keyTail)))) {
      return { id: match.id, key }
    }
  }

  /** Bind a user-pasted full key to a masked listed token after ownership verification. */
  async bindAccountTokenKey(
    endpoint: EchoFlowEndpoint, tokenId: string, pastedKey: string, userId?: string, pendingProviderSync = false,
  ): Promise<EchoFlowTokenSummary> {
    const clean = pastedKey.trim().replace(/^sk-/, '')
    if (!PASTED_KEY_PATTERN.test(clean)) {
      throw new EchoFlowApiError('invalid_key_format', 400, 'key must be 16-128 letters, digits, underscores or hyphens')
    }
    const fullKey = `sk-${clean}`
    const version = this.credentialSignal(endpoint)
    const { account, credential } = await this.managementAccount(endpoint, version, userId)
    const target = account.tokens?.find(token => !token.missingFromList && publicTokenId(token) === tokenId)
    if (!target || isUnlistedReceipt(target)) throw new EchoFlowApiError('token_invalid', undefined, 'the token is not listed in this account')
    let keyTail = target.keyTail
    if (endpoint === 'main') {
      const found = await this.findMainTokenByKey(fullKey, credential, version)
      if (publicTokenId(found) !== tokenId && found.id !== target.id) {
        throw new EchoFlowApiError('token_key_mismatch', 400, 'the pasted key does not uniquely belong to this token')
      }
      keyTail = found.keyTail ?? target.keyTail
      if (keyTail && !fullKey.endsWith(keyTail)) throw new EchoFlowApiError('token_key_mismatch', 400)
    } else {
      const health = await this.probeTokenKeyHealth(endpoint, fullKey, version)
      version.throwIfAborted()
      if (health === 'invalid') throw new EchoFlowApiError('token_key_mismatch', 400, 'the gateway rejected this key')
      if (health !== 'valid') throw new EchoFlowApiError('service_unavailable', 503, 'key verification is unavailable; retry later')
    }

    const saved = await this.commitAccount(endpoint, version, credential, previous => {
      const current = requireAccountOwner(previous, credential)
      const tokens = [...(current.tokens ?? [])]
      const index = tokens.findIndex(token => !token.missingFromList && publicTokenId(token) === tokenId)
      const token = tokens[index]
      if (!token || isUnlistedReceipt(token)) throw new EchoFlowApiError('token_invalid')
      if (token.key !== target.key || token.keyTail !== target.keyTail) throw new EchoFlowApiError('grant_changed', 409)
      tokens[index] = { ...token, key: fullKey, keyTail, ...(pendingProviderSync && { pendingProviderSync: true }) }
      return { ...current, tokens }
    })
    const bound = saved.tokens?.find(token => token.id === tokenId)
    if (!bound) throw new EchoFlowApiError('token_invalid')
    return bound
  }

  /** Publish outside the account lease. A failed or superseded publication
   * must leave the current key fenced for a later explicit synchronization. */
  async syncAccountTokenKey(
    endpoint: EchoFlowEndpoint, tokenId: string, userId: string, publish: (key: string) => Promise<void>,
  ): Promise<void> {
    const version = this.credentialSignal(endpoint)
    const { account, credential } = await this.managementAccount(endpoint, version, userId)
    const target = account.tokens?.find(token => publicTokenId(token) === tokenId)
    if (!target) return
    const key = pendingSyncKey(target)
    if (!key) return
    version.throwIfAborted()
    await publish(withApiKeyPrefix(key))
    if (version.aborted) throw new EchoFlowApiError('grant_changed', 409)
    await this.commitAccount(endpoint, version, credential, previous => {
      const owner = requireAccountOwner(previous, credential)
      const tokens = [...(owner.tokens ?? [])]
      const index = tokens.findIndex(token => publicTokenId(token) === tokenId)
      const current = tokens[index]
      if (!current || target.id !== current.id || target.key !== current.key) throw new EchoFlowApiError('grant_changed', 409)
      if (!pendingSyncKey(current)) return owner
      const { pendingProviderSync: _synced, ...ready } = current
      tokens[index] = ready
      return { ...owner, tokens }
    })
  }

  async updateAccountTokens(endpoint: EchoFlowEndpoint, input: AccountTokenUpdateInput, userId?: string): Promise<EchoFlowTokenSummary[]> {
    if (endpoint !== 'main') throw new EchoFlowApiError('invalid_request', 400, 'batch token updates are only supported on the main station')
    if (!Array.isArray(input.ids) || input.ids.length === 0 || !input.ids.every(id => /^\d+$/.test(id))) {
      throw new EchoFlowApiError('invalid_request', 400, 'ids must be non-empty numeric strings')
    }
    if (!Array.isArray(input.updateFields) || input.updateFields.length === 0) {
      throw new EchoFlowApiError('invalid_request', 400, 'updateFields must not be empty')
    }
    const allowed = new Set<string>(BATCH_UPDATE_FIELDS)
    const apiFieldAliases: Record<string, string> = {
      groupIds: 'group_ids', routingPriority: 'routing_priority', unlimitedQuota: 'unlimited_quota',
    }
    const mappedFields = input.updateFields.map(field => allowed.has(field) ? field : apiFieldAliases[field])
    if (!mappedFields.every(field => field && allowed.has(field))) {
      throw new EchoFlowApiError('invalid_request', 400, 'updateFields contains unsupported fields')
    }
    const { fields } = input
    const body: Record<string, unknown> = {
      ids: [...new Set(input.ids.map(Number))],
      update_fields: [...new Set(mappedFields)],
    }
    for (const field of new Set(mappedFields)) {
      if (field === 'name') {
        const name = fields.name?.trim()
        if (!name || Buffer.byteLength(name, 'utf8') > 30) {
          throw new EchoFlowApiError('invalid_request', 400, 'name must be non-empty and at most 30 UTF-8 bytes')
        }
        body.name = name
      } else if (field === 'group_ids') {
        if (!Array.isArray(fields.groupIds) || !fields.groupIds.every(id => Number.isInteger(id) && id > 0)) {
          throw new EchoFlowApiError('invalid_request', 400, 'groupIds must be positive integers')
        }
        body.group_ids = [...new Set(fields.groupIds)]
      } else if (field === 'routing_priority') {
        if (!(ROUTING_PRIORITIES as readonly string[]).includes(fields.routingPriority ?? '')) {
          throw new EchoFlowApiError('invalid_request', 400, 'routingPriority is invalid')
        }
        body.routing_priority = fields.routingPriority
      } else if (field === 'unlimited_quota') {
        if (typeof fields.unlimitedQuota !== 'boolean') {
          throw new EchoFlowApiError('invalid_request', 400, 'unlimitedQuota must be boolean')
        }
        body.unlimited_quota = fields.unlimitedQuota
      }
    }
    const version = this.credentialSignal(endpoint)
    const { credential } = await this.managementAccount(endpoint, version, userId)
    const response = await this.fetchManagementApi<{ success?: boolean; code?: unknown; message?: unknown }>(
      '/api/token/batch', credential, endpoint, { method: 'PUT', body: JSON.stringify(body), version },
    )
    version.throwIfAborted()
    const refusal = response && typeof response === 'object' ? gatewayRefusal(response) : undefined
    if (refusal) throw gatewayError(refusal, credential)
    if (!response || response.success === false) throw new EchoFlowApiError('invalid_response', undefined, 'the gateway refused the token update')
    const refreshed = await this.refreshTokens(endpoint, version, credential)
    return refreshed.tokens ?? []
  }

  async listAccountGroups(endpoint: EchoFlowEndpoint, userId?: string): Promise<{ groups: EchoFlowAccountGroup[]; ratios?: Record<string, number>; availability?: Record<string, unknown> }> {
    const version = this.credentialSignal(endpoint)
    const { credential } = await this.managementAccount(endpoint, version, userId)
    const response = await this.fetchManagementApi<Record<string, unknown>>(
      endpoint === 'main' ? '/api/user/self/groups' : '/api/v1/groups/available', credential, endpoint, { version },
    )
    version.throwIfAborted()
    if (!response || typeof response !== 'object') throw new EchoFlowApiError('invalid_response')
    const refusal = gatewayRefusal(response)
    if (refusal) throw gatewayError(refusal, credential)
    const payloadObj = isPlainRecord(response.data) ? response.data : undefined
    const nestedMeta = payloadObj && (payloadObj.group_ids || payloadObj.ratios || payloadObj.availability || payloadObj.data) ? payloadObj : undefined
    const data: Record<string, unknown> = nestedMeta ?? (payloadObj ?? response)
    const metaSource: Record<string, unknown> = nestedMeta ?? (response.group_ids || response.ratios ? response : data)
    const ratios: Record<string, number> = {}
    const availability: Record<string, unknown> = {}
    const groups: EchoFlowAccountGroup[] = []
    if (endpoint === 'main') {
      const ids = isPlainRecord(metaSource.group_ids) ? metaSource.group_ids : {}
      const descs = isPlainRecord(metaSource.descriptions) ? metaSource.descriptions : {}
      const groupRatios = isPlainRecord(metaSource.ratios) ? metaSource.ratios : {}
      const groupAvailability = isPlainRecord(metaSource.availability) ? metaSource.availability : {}
      const pushGroup = (name: string, raw: unknown, explicitId?: unknown) => {
        if (!name || ['group_ids', 'ratios', 'descriptions', 'availability'].includes(name)) return
        const record = isPlainRecord(raw) ? raw : {}
        const ratio = numberFrom(groupRatios[name]) ?? numberFrom(record.ratio) ?? (typeof raw === 'number' ? raw : undefined)
        if (ratio !== undefined) ratios[name] = ratio
        const avail = groupAvailability[name] ?? record.availability
        if (avail !== undefined) availability[name] = avail
        const rawId = explicitId ?? ids[name] ?? record.id
        const id = typeof rawId === 'number' || typeof rawId === 'string' ? rawId : undefined
        const status = isPlainRecord(avail) ? avail.status : undefined
        groups.push({
          ...(id !== undefined ? { id } : {}),
          name,
          label: typeof raw === 'string' && raw.trim() ? raw.trim() : name,
          ...(ratio !== undefined ? { ratio } : {}),
          ...(typeof (descs[name] ?? record.desc ?? record.description) === 'string'
            ? { description: String(descs[name] ?? record.desc ?? record.description) } : {}),
          ...(status !== undefined ? { available: status === 1 || status === 'ok' || status === 'healthy' || status === true } : {}),
        })
      }
      if (Array.isArray(response.data)) {
        for (const item of response.data) {
          if (isPlainRecord(item) && typeof item.name === 'string') pushGroup(item.name, item, item.id)
        }
      } else if (isPlainRecord(data.data)) {
        for (const [name, raw] of Object.entries(data.data)) pushGroup(name, raw)
      } else {
        const names = new Set([...Object.keys(ids), ...Object.keys(data)])
        for (const name of names) pushGroup(name, data[name])
      }
    } else {
      const list = Array.isArray(data) ? data : Array.isArray((data as { items?: unknown[] }).items) ? (data as { items: unknown[] }).items : []
      for (const item of list) {
        if (!isPlainRecord(item)) continue
        const name = stringFrom(item.name) ?? stringFrom(item.id)
        if (!name) continue
        groups.push({ ...(item.id !== undefined ? { id: item.id as number | string } : {}), name })
      }
    }
    return { groups, ratios, availability }
  }

  async getAccountTokenUsage(
    endpoint: EchoFlowEndpoint,
    options: { startTimestamp?: number; endTimestamp?: number } = {},
    userId?: string,
  ): Promise<{ usage: Record<string, number>; startTimestamp: number; endTimestamp: number }> {
    if (endpoint !== 'main') throw new EchoFlowApiError('invalid_request', 400, 'token usage is only supported on the main station')
    const nowSeconds = Math.floor(Date.now() / 1000)
    let end = options.endTimestamp ?? nowSeconds
    let start = options.startTimestamp ?? end - 7 * 24 * 60 * 60
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      throw new EchoFlowApiError('invalid_request', 400, 'invalid usage time range')
    }
    if (end - start > MAX_USAGE_RANGE_SECONDS) start = end - MAX_USAGE_RANGE_SECONDS
    const version = this.credentialSignal(endpoint)
    const { credential } = await this.managementAccount(endpoint, version, userId)
    version.throwIfAborted()
    const cacheKey = `${endpoint}|${credential.userId}|${start}|${end}`
    const cached = this.tokenUsageCache.get(cacheKey)
    if (cached && Date.now() - cached.at < TOKEN_USAGE_CACHE_TTL_MS) {
      return { usage: cached.value, startTimestamp: start, endTimestamp: end }
    }
    const inflight = this.tokenUsageInflight.get(cacheKey)
    if (inflight) return { usage: await inflight, startTimestamp: start, endTimestamp: end }
    const task = (async () => {
      const response = await this.fetchManagementApi<{ success?: boolean; message?: unknown; data?: unknown }>(
        `/api/data/self?start_timestamp=${Math.floor(start)}&end_timestamp=${Math.floor(end)}&group_by=token`,
        credential, endpoint, { version },
      )
      version.throwIfAborted()
      if (!response || response.success !== true || !Array.isArray(response.data)) {
        const message = typeof response?.message === 'string' ? response.message : undefined
        throw new EchoFlowApiError('service_unavailable', undefined, message ? safeGatewayDetail(message, credential) : 'token usage is unavailable')
      }
      const usage: Record<string, number> = Object.create(null)
      for (const row of response.data) {
        if (!row || typeof row !== 'object') continue
        const record = row as { token_name?: unknown; quota?: unknown }
        if (typeof record.token_name === 'string' && typeof record.quota === 'number' && Number.isFinite(record.quota)) {
          usage[record.token_name] = (usage[record.token_name] ?? 0) + record.quota
        }
      }
      this.tokenUsageCache.set(cacheKey, { value: usage, at: Date.now() })
      return usage
    })()
    this.tokenUsageInflight.set(cacheKey, task)
    try {
      return { usage: await task, startTimestamp: start, endTimestamp: end }
    } finally {
      if (this.tokenUsageInflight.get(cacheKey) === task) this.tokenUsageInflight.delete(cacheKey)
    }
  }

  async validateManagementToken(userId: string, token: string, endpoint: EchoFlowEndpoint = 'main'): Promise<EchoFlowUserInfo> {
    return await this.validateCredential({ kind: 'token', userId, managementToken: token }, endpoint)
  }

  private async validateCredential(
    credential: EchoFlowCredential, endpoint: EchoFlowEndpoint, version?: AbortSignal,
  ): Promise<EchoFlowUserInfo> {
    // The account route belongs to the gateway, not to how the caller signed in.
    if (endpoint === 'dedicated') {
      const me = await this.fetchManagementApi<{
        success?: boolean
        code?: unknown
        message?: unknown
        data?: { id?: number | string; quota?: number; balance?: number; group?: string; username?: string; name?: string }
        quota?: number
        balance?: number
        group?: string
        username?: string
        name?: string
      }>('/api/v1/auth/me', credential, endpoint, { version }, BALANCE_TIMEOUT_MS)

      if (!me || typeof me !== 'object') throw new EchoFlowApiError('invalid_response')
      const refusal = gatewayRefusal(me)
      if (refusal) {
        throw new EchoFlowApiError(isAuthFailure(refusal) ? 'token_invalid' : 'service_unavailable', undefined, safeGatewayDetail(refusal, credential))
      }
      const account = me.data ?? me
      const reportedId = 'id' in account ? account.id : undefined
      if (reportedId != null && String(reportedId) !== credential.userId) {
        throw new EchoFlowApiError('token_invalid', undefined, 'the sign-in belongs to another account')
      }
      const currency = await this.getStationCurrency(endpoint, false, version)
      return {
        balance: typeof account.quota === 'number' ? convertEchoFlowQuota(account.quota, currency) : 0,
        userGroup: account.group ?? 'default',
        username: account.username ?? account.name ?? '',
      }
    }

    const data = await this.fetchManagementApi<{ success?: boolean; message?: string; data?: { id?: number | string; user_id?: number | string; quota?: number; group?: string; username?: string } }>(
      '/api/user/self',
      credential,
      endpoint,
      { version },
      BALANCE_TIMEOUT_MS,
    )

    if (!data?.success) {
      if (isAuthFailure(data?.message)) throw new EchoFlowApiError('token_invalid')
      throw new EchoFlowApiError('service_unavailable', undefined, safeGatewayDetail(data?.message, credential))
    }

    const account = data.data ?? {}
    // A restored cookie and the userId next to it must name the same user: a
    // login window closed after signing into another account leaves the new
    // cookie in the partition while the account file still holds the old id.
    // The sign-in path reads this id too, so a gateway that omits it cannot
    // have produced a session that should be trusted.
    const reportedId = account.id ?? account.user_id
    if (credential.kind === 'session' && reportedId == null) {
      throw new EchoFlowApiError('token_invalid', undefined, 'the gateway did not report which account the session belongs to')
    }
    if (reportedId != null && String(reportedId) !== credential.userId) {
      throw new EchoFlowApiError('token_invalid', undefined, 'the sign-in belongs to another account')
    }
    const currency = await this.getStationCurrency(endpoint, false, version)
    return {
      balance: typeof account.quota === 'number' ? convertEchoFlowQuota(account.quota, currency) : 0,
      userGroup: account.group ?? 'default',
      username: account.username ?? '',
    }
  }

  async getStationCurrency(endpoint: EchoFlowEndpoint = 'main', refresh = false, signal?: AbortSignal): Promise<EchoFlowCurrency> {
    signal?.throwIfAborted()
    const cached = this.currencyCache.get(endpoint)
    if (!refresh && cached && Date.now() - cached.at < CURRENCY_CACHE_TTL_MS) return cached.value
    // Cancellable login requests must not cancel another caller's station lookup.
    const inflight = !signal && this.currencyInflight.get(endpoint)
    if (inflight) return inflight
    const task = (async () => {
      try {
        const url = `${this.getBaseUrl(endpoint)}/api/status`
        const proxy = getNetworkProxyFetchOptions(await loadNetworkSettings(), url)
        signal?.throwIfAborted()
        const timeout = AbortSignal.timeout(CURRENCY_TIMEOUT_MS)
        const response = await fetch(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          redirect: 'error',
          signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
          ...proxy,
        })
        const body = response.ok ? await response.json().catch(() => null) as { success?: boolean; data?: unknown } | null : null
        signal?.throwIfAborted()
        const value = body && body.success !== false && body.data !== undefined
          ? parseEchoFlowCurrency(body.data)
          : cached?.value ?? DEFAULT_ECHOFLOW_CURRENCY
        this.currencyCache.set(endpoint, { value, at: Date.now() })
        return value
      } catch {
        signal?.throwIfAborted()
        const fallback = cached?.value ?? DEFAULT_ECHOFLOW_CURRENCY
        this.currencyCache.set(endpoint, { value: fallback, at: Date.now() })
        return fallback
      } finally {
        if (!signal) this.currencyInflight.delete(endpoint)
      }
    })()
    if (!signal) this.currencyInflight.set(endpoint, task)
    return task
  }

  async listTokens(userId: string, token: string, endpoint: EchoFlowEndpoint = 'main'): Promise<EchoFlowTokenOption[]> {
    return await this.listTokensForCredential({ kind: 'token', userId, managementToken: token }, endpoint)
  }

  async listTokensWithCredential(endpoint: EchoFlowEndpoint = 'main', userId?: string): Promise<EchoFlowTokenOption[]> {
    const version = this.accountSignal(endpoint)
    const credential = this.credentials.get(endpoint)
    if (!credential || (userId !== undefined && credential.userId !== userId)) throw new EchoFlowApiError('token_invalid')
    if (userId === undefined) return this.listTokensForCredential(credential, endpoint, version)
    // Preview the same reconciliation as a refresh. A unique masked row can
    // complete a locally saved key-only receipt without another issuance.
    const { account } = await this.managementAccount(endpoint, version, userId)
    const tokens = await this.listTokensForCredential(credential, endpoint, version, account)
    const verified = endpoint === 'main' ? await this.verifyPendingReceipt(account, tokens, credential, version) : undefined
    version.throwIfAborted()
    return reattachStoredTokenKeys(tokens, account, verified)
  }

  private async listTokensForCredential(
    credential: EchoFlowCredential, endpoint: EchoFlowEndpoint = 'main', version?: AbortSignal, account?: StoredEchoFlowAccount,
  ): Promise<EchoFlowTokenOption[]> {
    const pageSize = 100
    const awaitingIds = new Set(account?.tokens?.filter(isUnlistedReceipt).map(token => token.name))
    const tokens: EchoFlowTokenOption[] = []
    const seen = new Set<string>()
    // The dedicated gateway's call-token resource is `/api/v1/keys` (sub2api);
    // `/api/token/` only exists on the main site. The route belongs to the
    // gateway, so a management token bound to the dedicated gateway takes it too.
    // Both gateways number list pages from one using `page` and `page_size`.
    const [firstPage, listPath] = endpoint === 'dedicated'
      ? [1, (page: number) => `/api/v1/keys?page=${page}&page_size=${pageSize}`]
      : [1, (page: number) => `/api/token/?page=${page}&page_size=${pageSize}`]

    // Continue until `total` is reached or a short/empty page arrives, with a
    // hard cap matching the upstream client (20 pages) as a safety stop.
    const maxPages = 20
    for (let page = firstPage; page < firstPage + maxPages; page += 1) {
      type TokenPage = { items?: unknown[]; tokens?: unknown[]; records?: unknown[]; total?: number }
      const data = await this.fetchManagementApi<TokenPage & {
        success?: boolean
        data?: unknown[] | TokenPage
      }>(listPath(page), credential, endpoint, { version }, SESSION_TIMEOUT_MS)
      version?.throwIfAborted()

      // A refused page is not an empty list: returning the tokens collected so
      // far would tell the user their account has none.
      if (!data || typeof data !== 'object') throw new EchoFlowApiError('invalid_response')
      const refusal = gatewayRefusal(data)
      if (refusal) throw gatewayError(refusal, credential)
      // Both gateways may wrap the payload (`{code:0,data}` / `{success,data}`)
      // or answer with the list itself; read whichever is there.
      const payload = data.data ?? data
      const rawList = Array.isArray(payload)
        ? payload
        : Array.isArray(payload.items)
          ? payload.items
          : Array.isArray(payload.tokens)
            ? payload.tokens
            : Array.isArray(payload.records)
              ? payload.records
              : undefined
      if (!rawList) throw new EchoFlowApiError('invalid_response', undefined, 'the gateway did not return a token list; refresh to retry')
      for (const raw of rawList) {
        const item = normalizeToken(raw)
        if (!item) {
          if (endpoint === 'main') throw new EchoFlowApiError('invalid_response', undefined, 'the gateway returned an invalid token record')
          continue
        }
        if (seen.has(item.id)) continue
        seen.add(item.id)
        // Name and local-hash fallbacks support older accounts, but cannot
        // supply a gateway ID for a new receipt. Count the row for pagination.
        if (awaitingIds.has(item.name) && !stringFrom((raw as Record<string, unknown>).id)?.trim()) continue
        tokens.push(item)
      }
      const total = typeof payload === 'object' && payload !== null && 'total' in payload && typeof payload.total === 'number' ? payload.total : undefined
      if (total !== undefined ? seen.size >= total : rawList.length < pageSize) break
      if (rawList.length === 0 || page === firstPage + maxPages - 1) {
        if (endpoint === 'main') throw new EchoFlowApiError('invalid_response', undefined, 'incomplete token list')
        break
      }
    }

    return tokens
  }

  private async commitAccount(
    endpoint: EchoFlowEndpoint,
    version: AbortSignal,
    credential: AccountCredential,
    update: (previous: StoredEchoFlowAccount | null) => StoredEchoFlowAccount,
    listing?: number,
    retryReceipt = false,
  ): Promise<EchoFlowAccount> {
    return this.withAccountFile(async (accountPath) => {
      version.throwIfAborted()
      const accounts = await this.readAccountsFile(accountPath)
      version.throwIfAborted()
      const previous = accounts.accounts[endpoint]
      const stored = update(previous)
      if (stored === previous) return toPublicAccount(stored, this.isLive(endpoint, stored))
      const signingIn = this.pendingCredentials.get(endpoint) === version
      if (signingIn) stored.credentialRevision = credential.credentialRevision
      const next = replaceAccount(accounts, endpoint, stored)
      if (stored.pendingDeviceToken && isDeviceToken(stored.pendingDeviceToken)) {
        const pendingId = stored.pendingDeviceRequest?.tokenId
        const matches = stored.tokens?.filter(token => pendingId ? token.id === pendingId : token.name === stored.pendingDeviceToken)
        const confirmed = matches?.length === 1 ? matches[0] : undefined
        if (confirmed && !confirmed.missingFromList && !tokenKeyState(confirmed) && usableKey(confirmed.key)) {
          delete stored.pendingDeviceToken
          delete stored.pendingDeviceRequest
        }
      }
      const changed = JSON.stringify(previous?.tokens) !== JSON.stringify(stored.tokens)
      if (changed) stored.tokenRevision = randomUUID()
      const save = () => this.writeAccounts(next, accountPath, () => version.throwIfAborted())
      try {
        await save()
      } catch (error) {
        if (!retryReceipt) throw error
        // The one-time response is already in memory. Retry only its local
        // atomic write under this same lease, never the upstream operation.
        version.throwIfAborted()
        assertHeld()
        await save()
      }
      if (signingIn && version.aborted) {
        // A cancellation can land during the atomic rename. Restore the old
        // account under the same file lock before any other reader can see it.
        await this.writeAccounts(accounts, accountPath)
      }
      version.throwIfAborted()
      if (listing !== undefined || changed) {
        this.appliedListing[endpoint] = { order: listing ?? ++this.nextListing, revision: stored.tokenRevision }
      }
      if (changed) {
        this.tokenVersions[endpoint].abort(new EchoFlowApiError('token_invalid', undefined, 'the token list changed; refresh the catalog'))
        this.tokenVersions[endpoint] = new AbortController()
      }
      this.rejectedCredentials.delete(endpoint)
      this.credentials.set(endpoint, credential)
      return toPublicAccount(stored, true)
    })
  }

  private async withAccountFile<T>(task: (accountPath: string) => Promise<T>): Promise<T> {
    const accountPath = this.getAccountPath()
    const previous = EchoFlowApiService.accountFileLocks.get(accountPath) ?? Promise.resolve()
    const next = previous.then(() => withJsonFileLease(accountPath, () => task(accountPath)))
    const tracked = next.then(() => {}, () => {})
    EchoFlowApiService.accountFileLocks.set(accountPath, tracked)
    try {
      return await next
    } finally {
      if (EchoFlowApiService.accountFileLocks.get(accountPath) === tracked) {
        EchoFlowApiService.accountFileLocks.delete(accountPath)
      }
    }
  }

  private getAccountPath(): string {
    return path.join(getEchoFlowInternalDir(getEchoFlowConfigDir()), 'echoflow-account.json')
  }

  private readAccounts(): Promise<StoredEchoFlowAccounts> {
    return this.withAccountFile((accountPath) => this.readAccountsFile(accountPath))
  }

  private async readAccountsFile(accountPath: string): Promise<StoredEchoFlowAccounts> {
    try {
      const parsed = JSON.parse(await fs.readFile(accountPath, 'utf-8')) as unknown
      const normalized = normalizeStoredAccounts(parsed)
      if (normalized) {
        if ((parsed as { schemaVersion?: unknown }).schemaVersion !== 3) {
          await this.backupAccountsFile(accountPath)
          await this.writeAccounts(normalized, accountPath)
        }
        return normalized
      }
      if (isStoredAccount(parsed) && !('schemaVersion' in parsed) && !('accounts' in parsed)) {
        await this.backupAccountsFile(accountPath)
        const endpoint: EchoFlowEndpoint = parsed.endpoint === 'dedicated' ? 'dedicated' : 'main'
        const account = { ...parsed, credential: parsed.credential ?? 'token', endpoint }
        const migrated: StoredEchoFlowAccounts = {
          schemaVersion: 3,
          accounts: {
            main: endpoint === 'dedicated' ? null : account,
            dedicated: endpoint === 'dedicated' ? account : null,
          },
        }
        await this.writeAccounts(migrated, accountPath)
        return migrated
      }
      throw new EchoFlowApiError('invalid_response', undefined, 'unrecognized local account store')
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw error
    }

    return { ...EMPTY_ACCOUNTS, accounts: { ...EMPTY_ACCOUNTS.accounts } }
  }

  private async backupAccountsFile(accountPath: string): Promise<void> {
    const backupPath = `${accountPath}.bak-before-migration-${Date.now()}`
    await fs.copyFile(accountPath, backupPath)
    await fs.chmod(backupPath, 0o600)
  }

  private async writeAccounts(accounts: StoredEchoFlowAccounts, accountPath: string, beforeCommit?: () => void): Promise<void> {
    await fs.mkdir(path.dirname(accountPath), { recursive: true })
    const temporaryPath = `${accountPath}.tmp.${randomBytes(3).toString('hex')}`
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(accounts, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 })
      // Sign-out or a newer login can invalidate this operation during disk I/O.
      assertHeld()
      beforeCommit?.()
      await fs.rename(temporaryPath, accountPath)
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => {})
      throw error
    }
  }

  private async fetchManagementApi<T>(
    pathname: string,
    credential: EchoFlowCredential,
    endpoint: EchoFlowEndpoint = 'main',
    init: ManagementRequest = {},
    timeoutMs = SESSION_TIMEOUT_MS,
  ): Promise<T> {
    init.version?.throwIfAborted()
    const baseUrl = this.getBaseUrl(endpoint)
    const bridge = siteNetworkBridgeConfig(credential)
    const method = init.method ?? 'GET'
    const transport = bridge ? 'chromium-bridge' : 'direct'
    console.info('[echoflow-api] gateway-request:', JSON.stringify({
      endpoint,
      kind: credential.kind,
      method,
      pathname,
      transport,
    }))
    try {
      const proxy = credential.kind === 'session' && credential.source === 'desktop-auth'
        ? getNetworkProxyFetchOptions(await loadNetworkSettings(), `${baseUrl}${pathname}`)
        : {}
      init.version?.throwIfAborted()
      if (init.deviceRequest) {
        const { name, attempt } = init.deviceRequest
        await this.reserveDeviceToken(endpoint, credential, name, attempt)
        // Rename and lease release both yield. A cancelled final waiter must
        // still be able to stop an unsent POST at the dispatch boundary.
        init.version?.throwIfAborted()
        checkDeviceRequest(attempt)
        attempt.sent = true
      }
      if (bridge) {
        return await fetchThroughSiteBridge<T>(bridge, `${baseUrl}${pathname}`, credential, init)
      }
      // The site console sends `New-Api-User`, `X-Forwarded-Host` and
      // `Cache-Control` on every call. The gateway reads the forwarded host to
      // pick the tenant, so a session cookie without it comes back as "not
      // signed in" even though the cookie itself is valid.
      const headers = credential.kind === 'session'
        ? sessionHeaders(baseUrl, credential)
        : credential.kind === 'bearer'
          ? { Authorization: `Bearer ${credential.accessToken}` }
          : { 'new-api-user': credential.userId, Authorization: credential.managementToken }
      const timeout = AbortSignal.timeout(timeoutMs)
      const response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers, ...init.headers },
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: init.version ? AbortSignal.any([timeout, init.version]) : timeout,
        ...proxy,
      }).catch(() => { throw new EchoFlowApiError('service_unavailable') })

      throwIfRateLimited(response)
      if (!response.ok) {
        throw failureFromUpstream(response.status, await response.text().catch(() => ''), credential, init.operation)
      }

      return await response.json().catch(() => { throw new EchoFlowApiError('invalid_response', response.status) }) as T
    } catch (error) {
      if (error instanceof EchoFlowApiError) {
        void diagnosticsService.recordEvent({
          type: 'echoflow_gateway_request_failed',
          severity: 'warn',
          summary: 'EchoFlow gateway request failed',
          details: {
            endpoint,
            credentialKind: credential.kind,
            method,
            transport,
            errorCode: error.code,
            ...(error.status === undefined ? {} : { status: error.status }),
          },
        })
      }
      throw error
    }
  }
}

function siteNetworkBridgeConfig(credential: EchoFlowCredential): { url: string; token: string } | null {
  // The bridge uses Chromium's own cookie jar. The server exchanges desktop
  // authorization codes itself and must keep using the resulting session.
  if (credential.kind === 'token' || (credential.kind === 'session' && credential.source === 'desktop-auth')) return null
  const url = process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL
  const token = process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN
  return url && token ? { url, token } : null
}

async function fetchThroughSiteBridge<T>(
  bridge: { url: string; token: string },
  url: string,
  credential: EchoFlowCredential,
  init: ManagementRequest,
): Promise<T> {
  const target = new URL(url)
  const response = await fetch(`${bridge.url}/fetch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-echoflow-site-bridge': bridge.token },
    signal: init.version,
    body: JSON.stringify({
      url,
      method: init.method ?? 'GET',
      ...(init.body === undefined ? {} : { body: init.body }),
      headers: {
        ...(credential.kind === 'bearer'
          ? { Authorization: `Bearer ${credential.accessToken}` }
          : {
              'New-Api-User': credential.userId,
              'X-Forwarded-Host': target.host,
              'Cache-Control': 'no-store',
            }),
        ...init.headers,
      },
    }),
  }).catch(() => { throw new EchoFlowApiError('service_unavailable') })

  throwIfRateLimited(response)
  if (!response.ok) throw new EchoFlowApiError('service_unavailable', response.status)

  const relay = await response.json().catch(() => {
    throw new EchoFlowApiError('invalid_response', response.status)
  }) as SiteBridgeReply
  const status = typeof relay.status === 'number' ? relay.status : 0
  if (status === 429) throw gatewayRateLimit(relay.retryAfter, relay.retryAfterMs)
  const text = typeof relay.body === 'string' ? relay.body : ''
  // The gateway's answer travels as a string; keep its status so a refused
  // sign-in still reports the reason the gateway gave.
  if (status < 200 || status >= 300) {
    throw failureFromUpstream(status, text, credential, init.operation)
  }
  try {
    return JSON.parse(text) as T
  } catch {
    throw new EchoFlowApiError('invalid_response', status)
  }
}

function failureFromUpstream(
  status: number, text: string, credential: EchoFlowCredential, operation?: ManagementRequest['operation'],
): EchoFlowApiError {
  const { message, body } = parseUpstreamFailure(text)
  const detail = safeGatewayDetail(message, credential)
  const code = status === 401 || (status === 403 && isAuthFailure(message)) ? 'token_invalid'
    : status === 0 || status === 403 || status === 408 || status === 425 || status === 429 || status >= 500 ? 'service_unavailable'
    : 'invalid_response'
  const rejected = operation && (status === 400 || status === 422) &&
    body && gatewayRefusal(body) && hasNoWriteResult(body)
  return new EchoFlowApiError(code, status, detail, rejected ? operation : undefined)
}

function sessionHeaders(
  baseUrl: string,
  credential: { userId: string; cookie: string; browser?: EchoFlowBrowserProfile },
): Record<string, string> {
  const url = new URL(baseUrl)
  const headers: Record<string, string> = {
    Cookie: credential.cookie,
    'New-Api-User': credential.userId,
    'X-Forwarded-Host': url.host,
    'Cache-Control': 'no-store',
  }
  if (!credential.browser) return headers
  // What Chromium sends from the console page. Without it the gateway sees a
  // different client than the one that signed in and drops the session.
  return {
    ...headers,
    'User-Agent': credential.browser.userAgent,
    'Accept-Language': credential.browser.acceptLanguage ?? 'zh-CN',
    Accept: 'application/json, text/plain, */*',
    Origin: url.origin,
    Referer: `${url.origin}/console`,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
  }
}

export function safeGatewayDetail(message: unknown, credential: EchoFlowCredential): string | undefined {
  if (typeof message !== 'string' || message.length > 300 || /[\x00-\x1f\x7f<>]|\b(?:d?sk-|Bearer\s|Basic\s|eyJ[\w-]*\.)|\b(?:cookie|session|authorization|[\w-]*token|[\w-]*key)\s*[:=]/i.test(message)) return undefined
  const secrets = credential.kind === 'session'
    ? [credential.cookie, ...credential.cookie.split(';').map(pair => pair.slice(pair.indexOf('=') + 1).trim())]
    : [credential.kind === 'bearer' ? credential.accessToken : credential.managementToken]
  return secrets.some(secret => secret && message.includes(secret)) ? undefined : message.trim() || undefined
}

function parseUpstreamFailure(text: string): { message?: string; body?: GatewayEnvelope } {
  try {
    const body: unknown = JSON.parse(text)
    if (!isPlainRecord(body)) return {}
    // Two envelopes on this gateway: management calls answer
    // `{success, message}`, OpenAI-compatible ones answer
    // `{error: {message, type}}`. Both carry the reason; neither is optional.
    const message = typeof body.error === 'object' && body.error !== null && 'message' in body.error
      ? body.error.message
      : body.message
    return { message: typeof message === 'string' ? message : undefined, body }
  } catch {
    return {}
  }
}

function currencyAccountFields(currency: EchoFlowCurrency | undefined) {
  return currency
    ? { currencySymbol: currency.tokens ? '' : currency.symbol, currencyTokens: currency.tokens }
    : {}
}

function decorateTokenQuotas(tokens: EchoFlowTokenOption[], currency: EchoFlowCurrency): EchoFlowTokenOption[] {
  return tokens.map(token => token.remainQuota === undefined
    ? token
    : { ...token, remainQuotaText: formatEchoFlowQuota(token.remainQuota, currency) })
}

function toPublicAccount(account: StoredEchoFlowAccount, live = true): EchoFlowAccount {
  return {
    userId: account.userId,
    live,
    ...(typeof account.balance === 'number' ? { balance: account.balance } : {}),
    ...(account.currencySymbol !== undefined ? { currencySymbol: account.currencySymbol } : {}),
    ...(account.currencyTokens !== undefined ? { currencyTokens: account.currencyTokens } : {}),
    ...(account.userGroup ? { userGroup: account.userGroup } : {}),
    ...(account.username ? { username: account.username } : {}),
    ...(account.tokens ? { tokens: account.tokens.filter(token => !token.missingFromList).map(toTokenSummary) } : {}),
    ...(typeof account.refreshedAt === 'number' ? { refreshedAt: account.refreshedAt } : {}),
    ...(account.endpoint ? { endpoint: account.endpoint } : { endpoint: 'main' as EchoFlowEndpoint }),
  }
}

export function usableKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const key = value.trim()
  return !key || /[*•…\s]|\.{3}|^sk-$/i.test(key) ? undefined : key
}

function localTokenId(key: string) {
  return 'local-' + createHash('sha256').update(key).digest('hex')
}

// Older payloads sometimes used a key as the id, the name, or both. The
// gateway can include the sk- prefix on just one of those fields.
function isKeyAlias(value: string, key?: string) {
  const normalized = value.trim()
  if (/^sk-/i.test(normalized)) return true
  return !!key && withApiKeyPrefix(normalized) === withApiKeyPrefix(key.trim())
}

function publicTokenId(token: EchoFlowTokenOption) {
  return isKeyAlias(token.id, token.key)
    ? localTokenId(usableKey(token.key) ?? token.id)
    : token.id
}

export function toTokenSummary(token: EchoFlowTokenOption): EchoFlowTokenSummary {
  const id = publicTokenId(token)
  const keyState = tokenKeyState(token)
  const key = token.missingFromList || keyState ? undefined : usableKey(token.key)
  const status = token.missingFromList ? 'inactive' : token.status
  return {
    id,
    name: !token.name || token.name === token.id || isKeyAlias(token.name, token.key) ? id : token.name,
    ...(token.group && { group: token.group }),
    ...(token.groupIds && { groupIds: token.groupIds }),
    ...(token.routingPriority !== undefined && { routingPriority: token.routingPriority }),
    ...(token.automatic !== undefined && { automatic: token.automatic }),
    ...(status ? { status } : {}),
    ...(typeof token.remainQuota === 'number' ? { remainQuota: token.remainQuota } : {}),
    ...(token.remainQuotaText !== undefined ? { remainQuotaText: token.remainQuotaText } : {}),
    ...(typeof token.unlimitedQuota === 'boolean' ? { unlimitedQuota: token.unlimitedQuota } : {}),
    ...(keyState && { keyState }),
    ...(token.pendingProviderSync && { pendingProviderSync: true }),
    keyPreview: key ? maskKey(withApiKeyPrefix(key)) : '',
    hasKey: !!key,
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function withApiKeyPrefix(key: string): string {
  return key.startsWith('sk-') ? key : `sk-${key}`
}

export function maskKey(key: string): string {
  if (key.length <= 8) return `sk-${'•'.repeat(Math.max(4, key.length - 3))}`
  return `sk-****${key.slice(-4)}`
}

function deviceOwner(endpoint: EchoFlowEndpoint, userId: string) {
  return createHash('sha256').update(JSON.stringify([endpoint, userId, deviceTokenName()])).digest('hex')
}

function replaceAccount(
  store: StoredEchoFlowAccounts, endpoint: EchoFlowEndpoint, next: StoredEchoFlowAccount | null,
): StoredEchoFlowAccounts {
  const previous = store.accounts[endpoint]
  const result = { ...store, accounts: { ...store.accounts, [endpoint]: next } }
  if (previous?.userId === next?.userId) return result
  // Keep the original string map readable by older clients. Only an unresolved
  // application receipt follows its owner across an account switch.
  const pending = { ...store.pendingDeviceTokens }
  const requests = { ...store.pendingDeviceRequests }
  if (previous?.pendingDeviceToken) {
    const owner = deviceOwner(endpoint, previous.userId)
    pending[owner] = previous.pendingDeviceToken
    if (previous.pendingDeviceRequest) {
      const receipt = next && previous.tokens?.find(token => token.name === previous.pendingDeviceToken &&
        token.awaitingListing && isUnlistedReceipt(token) && usableKey(token.key))
      requests[owner] = { ...previous.pendingDeviceRequest, ...(receipt && { receipt: receipt.key }) }
    }
  }
  if (next) {
    const owner = deviceOwner(endpoint, next.userId)
    if (pending[owner]) next.pendingDeviceToken = pending[owner]
    const request = requests[owner]
    if (request && next.pendingDeviceToken) {
      const { receipt, ...metadata } = request
      next.pendingDeviceRequest = metadata
      if (receipt && isDeviceToken(next.pendingDeviceToken) && usableKey(receipt)) {
        next.tokens = rememberCreatedToken(next.tokens ?? [], { name: next.pendingDeviceToken, key: receipt })
      }
    }
    delete pending[owner]
    delete requests[owner]
  }
  if (Object.keys(pending).length) result.pendingDeviceTokens = pending
  else delete result.pendingDeviceTokens
  if (Object.keys(requests).length) result.pendingDeviceRequests = requests
  else delete result.pendingDeviceRequests
  return result
}

function normalizeStoredAccounts(value: unknown): StoredEchoFlowAccounts | null {
  if (!value || typeof value !== 'object') return null
  const record = value as { schemaVersion?: unknown; accounts?: unknown }
  if ((record.schemaVersion !== 2 && record.schemaVersion !== 3) || !record.accounts || typeof record.accounts !== 'object') return null
  if ('pendingDeviceTokens' in record && !z.record(z.string(), z.string().min(1)).safeParse(record.pendingDeviceTokens).success) return null
  if ('pendingDeviceRequests' in record && !z.record(z.string(), pendingRequestSchema).safeParse(record.pendingDeviceRequests).success) return null
  if ('echoflowsihubKeys' in record && !z.array(z.object({
    id: z.uuid(), name: z.string(), key: z.string().min(1), group: z.string().optional(),
  })).safeParse(record.echoflowsihubKeys).success) return null
  const accounts = record.accounts as Record<string, unknown>
  const main = toStoredAccount(accounts.main)
  const dedicated = toStoredAccount(accounts.dedicated)
  if (accounts.main !== null && !main) return null
  if (accounts.dedicated !== null && !dedicated) return null
  // Root-level unknown fields survive the v2 -> v3 rewrite.
  return { ...record, schemaVersion: 3, accounts: { ...accounts, main, dedicated } }
}

function toStoredAccount(value: unknown): StoredEchoFlowAccount | null {
  if (value === null) return null
  if (!isStoredAccount(value)) return null
  return { ...value, credential: value.credential ?? 'token' }
}

function isStoredAccount(value: unknown): value is StoredEchoFlowAccount {
  return storedAccountSchema.safeParse(value).success
}

const storedAccountSchema = z.object({
  userId: z.string().min(1),
  managementToken: z.string().min(1).optional(),
  credential: z.enum(['token', 'session', 'bearer']).optional(),
  credentialRevision: z.string().min(1).optional(),
  tokenRevision: z.string().min(1).optional(),
  endpoint: z.enum(['main', 'dedicated']).optional(),
  balance: z.number().optional(),
  currencySymbol: z.string().optional(),
  currencyTokens: z.boolean().optional(),
  userGroup: z.string().optional(),
  username: z.string().optional(),
  refreshedAt: z.number().optional(),
  pendingDeviceToken: z.string().min(1).optional(),
  pendingDeviceRequest: pendingRequestSchema.optional(),
  tokens: z.array(z.object({
    id: z.string(), name: z.string(), key: z.string().optional(), status: z.string().optional(),
    awaitingListing: z.boolean().optional(),
    missingFromList: z.boolean().optional(),
    pendingProviderSync: z.literal(true).optional(),
    group: z.string().optional(), groupIds: z.array(z.number()).optional(), routingPriority: z.string().optional(),
    automatic: z.boolean().optional(), keyTail: z.string().optional(),
    remainQuota: z.number().optional(), unlimitedQuota: z.boolean().optional(),
  })).optional(),
}).refine(account => account.credential === 'session' || account.credential === 'bearer' || !!account.managementToken)

function requireAccountOwner(account: StoredEchoFlowAccount | null, credential: AccountCredential) {
  if (account && account.credentialRevision !== credential.credentialRevision) throw new EchoFlowApiError('grant_changed', 409)
  if (!account || account.userId !== credential.userId || (account.credential ?? 'token') !== credential.kind ||
      (credential.kind === 'token' && account.managementToken !== credential.managementToken)) {
    throw new EchoFlowApiError('token_invalid')
  }
  return account
}

/** Only a token account can be rebuilt from disk; session and bearer cannot. */
function storedCredential(account: StoredEchoFlowAccount): AccountCredential | null {
  if ((account.credential ?? 'token') === 'token' && account.managementToken) {
    return { kind: 'token', userId: account.userId, managementToken: account.managementToken, credentialRevision: account.credentialRevision }
  }
  return null
}

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

function normalizeToken(value: unknown): EchoFlowTokenOption | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const key = usableKey(record.key) ?? usableKey(record.token) ?? usableKey(record.value)
  const keyTail = stringFrom(record.key_tail)?.trim() ||
    (typeof record.key === 'string' ? /(?:\*{2,}|•{2,}|…|\.{3})([a-zA-Z0-9_-]{4,})$/.exec(record.key)?.[1] : undefined)
  // Identity is what makes a listed entry a token. The gateway hands the key out
  // once at create time, so requiring one here emptied every token list.
  const id = stringFrom(record.id)?.trim() || (key ? localTokenId(key) : stringFrom(record.name))
  if (!id) return null
  return {
    id,
    name: stringFrom(record.name) ?? id,
    ...(key ? { key } : {}),
    status: stringFrom(record.status)?.trim(),
    group: stringFrom(record.group_name)?.trim() || stringFrom(record.group)?.trim() || stringFrom(record.group_id)?.trim() || undefined,
    ...(Array.isArray(record.group_ids) ? { groupIds: record.group_ids.map(Number).filter(n => Number.isInteger(n) && n > 0) } : {}),
    ...(stringFrom(record.routing_priority) !== undefined ? { routingPriority: stringFrom(record.routing_priority) } : {}),
    ...(keyTail ? { keyTail } : {}),
    automatic: record.routing_priority === undefined ? undefined : record.routing_priority === 'auto',
    remainQuota: numberFrom(record.remain_quota),
    unlimitedQuota: booleanFrom(record.unlimited_quota),
  }
}

function gatewayError(message: string, credential: EchoFlowCredential, rejectedOperation?: ManagementRequest['operation']) {
  return new EchoFlowApiError(
    isAuthFailure(message) ? 'token_invalid' : 'invalid_response',
    undefined,
    safeGatewayDetail(message, credential),
    rejectedOperation,
  )
}

// A conflicting success flag or returned token data makes a refusal ambiguous.
function hasNoWriteResult(body: GatewayEnvelope) {
  return body.success !== true && body.data == null
}

/** A rejected create carries the gateway's own reason; keep it for the UI. */
function gatewayRefusal(body: GatewayEnvelope): string | undefined {
  const refused = body.success === false || (typeof body.code === 'number' && body.code !== 0)
  if (!refused) return undefined
  // A refusal with no reason is still a refusal: callers decide on the string,
  // so returning nothing here reads as "succeeded, nothing to report".
  return typeof body.message === 'string' && body.message
    ? body.message
    : 'the gateway refused the request without a reason'
}

/**
 * The gateway's token list never repeats a key, but the key we captured at
 * create time is still valid. Keep it on the same id so a refresh does not
 * turn every stored token back into an unusable one. Keys belong to the user
 * that created them, so a sign-in for a different account must drop them.
 */
function reattachStoredTokenKeys(
  tokens: EchoFlowTokenOption[],
  account?: StoredEchoFlowAccount,
  verified?: { id: string; key: string },
): EchoFlowTokenOption[] {
  const stored = account?.tokens
  if (!account || !stored?.length) return tokens
  const storedById = new Map(stored.map((token) => [publicTokenId(token), token]))
  const retained = new Set(stored.filter(token => usableKey(token.key) && (token.awaitingListing || account.endpoint !== 'dedicated')))
  const receipt = verified && stored.find(token => isUnlistedReceipt(token) && token.key === verified.key &&
    token.name === account.pendingDeviceToken)
  const byName = new Map<string, EchoFlowTokenOption>()
  for (const token of stored) {
    if (token.id !== token.name && token.id !== `created:${token.name}`) continue
    if (token.name === account.pendingDeviceToken) continue
    if (usableKey(token.key) && stored.filter(other => other.name === token.name).length === 1 &&
        tokens.filter(other => other.name === token.name).length === 1) byName.set(token.name, token)
  }
  const merged = tokens.map((token) => {
    const previous = storedById.get(publicTokenId(token))
    const synthetic = verified?.id === token.id ? receipt : byName.get(token.name)
    const listedKey = usableKey(token.key)
    const savedKey = usableKey(previous?.key)
    if (previous) retained.delete(previous)
    const candidate = usableKey(synthetic?.key)
    const matched = token.keyTail && !candidate?.endsWith(token.keyTail) ? undefined : candidate
    // A stale list must never replace the exact receipt awaiting publication.
    const key = previous?.pendingProviderSync ? savedKey : listedKey ?? savedKey ?? matched
    if (synthetic && key === synthetic.key) retained.delete(synthetic)
    const { awaitingListing: _confirmed, missingFromList: _missing, ...row } = { ...previous, ...token }
    // Keep both the original and a contradictory mask, even across a later
    // partial list. Only fresh evidence can make this key selectable again.
    if (listedKey && listedKey === key && !token.keyTail) delete row.keyTail
    return { ...row, key }
  })
  // A single empty or partial page cannot destroy the only copy of a key.
  // Missing confirmed IDs stay out of all selections until listed again.
  return [...merged, ...Array.from(retained, token => token.awaitingListing ? token : { ...token, missingFromList: true })]
}

function rememberCreatedToken(
  tokens: EchoFlowTokenOption[],
  created: { id?: string; name: string; key: string; pendingProviderSync?: true },
): EchoFlowTokenOption[] {
  const id = created.id ?? `created:${created.name}`
  const existing = tokens.find(token => token.id === id)
  if (existing && created.id) {
    return tokens.map(token => token === existing ? {
      ...token, key: created.key, keyTail: undefined,
      ...(created.pendingProviderSync && { pendingProviderSync: true as const }),
    } : token)
  }
  // A key-only receipt cannot identify an older namesake. Keep it separate
  // until the list contains an unambiguous match.
  return [...tokens, { ...created, id: existing ? localTokenId(created.key) : id, awaitingListing: true }]
}

/** `/api/v1/groups/available` answers with a bare list or an envelope around one. */
function firstGroupId(value: unknown): number | string | null {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items)
      ? (value as { items: unknown[] }).items
      : []
  for (const entry of list) {
    const id = entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined
    if (typeof id === 'number' || (typeof id === 'string' && id)) return id
  }
  return null
}

function stringFrom(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined
}

function numberFrom(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined
}

function booleanFrom(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function isAuthFailure(message: string | undefined): boolean {
  return /unauthorized|not authenticated|(?:invalid|expired|revoked|missing) (?:access |api )?(?:token|session|credentials?)|(?:token|session|credentials?) (?:is |has )?(?:invalid|expired|revoked)|未登录|无权进行此操作|未授权|(?:令牌|凭据|会话)(?:无效|已?过期)|(?:认证|鉴权)失败/i.test(message ?? '')
}

export const echoFlowAccountService = new EchoFlowApiService()
