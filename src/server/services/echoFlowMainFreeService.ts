import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { getAppVersion } from '../../utils/userAgent.js'
import { EchoFlowMainFreeSourceSchema, type EchoFlowMainFreeSource } from '../types/provider.js'
import {
  echoFlowAccountService,
  echoFlowRetryHeader,
  EchoFlowApiError,
  ECHOFLOW_BASE_URLS,
  deviceTokenChoice,
  safeGatewayDetail,
  toTokenSummary,
  usableKey,
  type DeviceTokenAttempt,
  type EchoFlowApiService,
} from './echoflowApiService.js'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { getNetworkProxyFetchOptions, loadNetworkSettings } from './networkSettings.js'

export const ECHOFLOW_MAIN_FREE_BASE_URL = `${ECHOFLOW_BASE_URLS.main}/desktop/v1`

// Wire-contract header name defined by the main-station gateway.
const MAIN_FREE_ATTEST_HEADER = 'X-OpenLux-Desktop'
const ATTEST_PREFIX = 'dsk-'
const RENEW_MARGIN_MS = 24 * 60 * 60_000
const REQUEST_TIMEOUT_MS = 15_000
const CATALOG_TIMEOUT_MS = 8_000
const STATUS_TTL_MS = 30_000

export type EchoFlowMainFreeErrorCode =
  | 'session_required'
  | 'token_unavailable'
  | 'token_list_failed'
  | 'status_failed'
  | 'quota_exhausted'
  | 'rate_limited'
  | 'free_not_enabled'
  | 'attest_failed'
  | 'catalog_failed'
  | 'model_not_free'
  | 'store_unreadable'

export class EchoFlowMainFreeError extends Error {
  constructor(
    readonly code: EchoFlowMainFreeErrorCode,
    readonly status?: number,
    readonly detail?: string,
    readonly retryAfter?: string,
    readonly retryAfterMs?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'EchoFlowMainFreeError'
  }
}

export type EchoFlowFreeTierSummary = {
  signedIn: boolean
  ready: boolean
  enabled: boolean
  canPrepare: boolean
  reason?: EchoFlowMainFreeErrorCode
  expiresAt?: number
  freeModels: string[]
  /** Kept for API compatibility; mirrors the authoritative free model catalog. */
  chatFreeModels: string[]
  perMinute?: number
  perDay?: number
  usedToday?: number
  remainingToday?: number
  resetAt?: number
  message?: string
}

const attestEnvelopeSchema = z.object({
  success: z.boolean().optional(),
  message: z.string().optional(),
  data: z.object({
    key: z.string().optional(),
    expires_at: z.number().optional(),
  }).passthrough().optional(),
}).passthrough()

const freeTierEnvelopeSchema = z.object({
  success: z.boolean().optional(),
  message: z.string().optional(),
  data: z.object({
    enabled: z.boolean().optional(),
    free_models: z.array(z.string()).optional(),
    per_user_rpm: z.number().optional(),
    per_user_daily_requests: z.number().optional(),
    used_today: z.number().optional(),
    remaining_today: z.number().optional(),
    daily_reset_at: z.number().optional(),
  }).passthrough().optional(),
}).passthrough()

const deliveryEnvelopeSchema = z.object({
  success: z.boolean().optional(),
  message: z.string().optional(),
  data: z.object({
    free_models: z.array(z.string()).optional(),
    chat_models: z.array(z.string()).optional(),
    intent: z.object({
      configured: z.union([z.boolean(), z.number()]).optional(),
      chat_models: z.array(z.string()).optional(),
    }).passthrough().optional(),
  }).passthrough().optional(),
}).passthrough()

export type EchoFlowModelDelivery = {
  freeModels: string[]
  /** Optional station routing metadata; not an availability allowlist. */
  chatModels?: string[]
  intentChatModels?: string[]
  intentConfigured?: boolean
}

/**
 * The free-model delivery is already the authoritative chat catalog for this
 * client. `chat_models` and `intent.chat_models` are routing metadata and may
 * be partial, so they must not hide models from the model picker.
 */
export function chatCapableFreeModels(delivery: EchoFlowModelDelivery): string[] {
  return delivery.freeModels
}

const storedStateSchema = z.object({
  schemaVersion: z.literal(1),
  deviceId: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
  // Sources saved without accountId belong to the original device owner.
  // null means no prior owner could be established.
  legacyAccountId: z.string().min(1).nullable().optional(),
  attest: z.object({
    userId: z.string().min(1),
    key: z.string().startsWith(ATTEST_PREFIX),
    expiresAt: z.number(),
    savedAt: z.number(),
  }).passthrough().optional(),
}).passthrough()

type StoredState = z.infer<typeof storedStateSchema>
type StoredAttest = NonNullable<StoredState['attest']>
type Allowance = NonNullable<z.infer<typeof freeTierEnvelopeSchema>['data']>

export function mainFreeAttestHeaders(key: string): Record<string, string> {
  return { [MAIN_FREE_ATTEST_HEADER]: key }
}

function uniqueNames(values: readonly (string | undefined)[] | undefined): string[] {
  if (!Array.isArray(values)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function attestExpiryMs(key: string): number | undefined {
  if (!key.startsWith(ATTEST_PREFIX)) return undefined
  const payload = key.slice(ATTEST_PREFIX.length).split('.')[0]
  if (!payload) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown }
    return typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) ? parsed.exp * 1000 : undefined
  } catch {
    return undefined
  }
}

function allowanceFailure(data: Allowance, mayCreate = false): EchoFlowMainFreeErrorCode | undefined {
  if (!data.enabled) return 'free_not_enabled'
  if ((data.remaining_today !== undefined && data.remaining_today <= 0) ||
      (data.per_user_daily_requests !== undefined && (data.used_today ?? 0) >= data.per_user_daily_requests)) {
    return 'quota_exhausted'
  }
  if (data.per_user_rpm !== undefined && data.per_user_rpm <= 0) return 'rate_limited'
  // Older stations omit the preview. An explicit empty list cannot justify
  // issuing a new key. Existing keys still use the authoritative delivery.
  if (mayCreate && data.free_models !== undefined && !uniqueNames(data.free_models).length) return 'catalog_failed'
  return undefined
}

function inactiveStatus(): EchoFlowFreeTierSummary {
  return { signedIn: false, ready: false, enabled: false, canPrepare: false, reason: 'session_required', freeModels: [], chatFreeModels: [] }
}

export class EchoFlowMainFreeService {
  private readonly writes = new Map<string, Promise<void>>()
  private inflightAttest?: { force: boolean; signal: AbortSignal; result: Promise<StoredAttest> }
  private statusCache?: { summary: EchoFlowFreeTierSummary; fetchedAt: number; version: AbortSignal; tokenId?: string }
  private inflightStatus?: { signal: AbortSignal; tokenId?: string; promise: Promise<EchoFlowFreeTierSummary> }
  private session?: { credential: AbortSignal; userId?: string; lifetime: AbortController }

  constructor(private readonly accounts: EchoFlowApiService = echoFlowAccountService) {}

  private invalidate() {
    this.session?.lifetime.abort()
    this.inflightAttest = undefined
    this.inflightStatus = undefined
    this.statusCache = undefined
  }

  private sessionFor(userId?: string) {
    const { signal: credential } = this.accounts.accountVersion('main')
    if (!this.session || credential !== this.session.credential ||
        (!this.session.lifetime.signal.aborted && userId !== this.session.userId)) {
      this.invalidate()
      this.session = { credential, userId, lifetime: new AbortController() }
    }
    return this.session
  }

  private requestSignal(userId: string, signal?: AbortSignal) {
    const { credential, lifetime } = this.sessionFor(userId)
    return AbortSignal.any([credential, lifetime.signal, ...(signal ? [signal] : [])])
  }

  private statePath(): string {
    return path.join(getEchoFlowInternalDir(getEchoFlowConfigDir()), 'echoflow-main-free.json')
  }

  private async readState(): Promise<StoredState> {
    let raw: string
    try {
      raw = await fs.readFile(this.statePath(), 'utf8')
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      if (code === 'ENOENT') return { schemaVersion: 1, deviceId: randomBytes(20).toString('hex') }
      throw new EchoFlowMainFreeError('store_unreadable', undefined, 'unable to read the local free-tier store')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new EchoFlowMainFreeError('store_unreadable', undefined, 'local free-tier store is not valid JSON')
    }
    if (parsed && typeof parsed === 'object' && 'schemaVersion' in parsed &&
        (parsed as { schemaVersion: unknown }).schemaVersion !== 1) {
      throw new EchoFlowMainFreeError('store_unreadable', undefined, 'unsupported local free-tier store version')
    }
    const result = storedStateSchema.safeParse(parsed)
    if (!result.success) {
      throw new EchoFlowMainFreeError('store_unreadable', undefined, 'local free-tier store failed validation')
    }
    const state = result.data
    // Capture the old v1 owner before a renewal, 401 or logout replaces the grant.
    // Reads stay side-effect free. The next device write persists the owner.
    if (state.legacyAccountId === undefined) state.legacyAccountId = state.attest?.userId ?? null
    return state
  }

  private async updateState(update: (state: StoredState) => StoredState, signal: AbortSignal): Promise<StoredState> {
    const next = (this.writes.get('state') ?? Promise.resolve()).then(async () => {
      const current = await this.readState()
      const updated = update(current)
      if (updated === current) return current
      const file = this.statePath()
      await fs.mkdir(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp.${randomBytes(4).toString('hex')}`
      try {
        await fs.writeFile(tmp, `${JSON.stringify({ ...updated, schemaVersion: 1 }, null, 2)}\n`, { mode: 0o600 })
        signal.throwIfAborted()
        await fs.rename(tmp, file)
        await fs.chmod(file, 0o600).catch(() => {})
      } catch (error) {
        await fs.rm(tmp, { force: true }).catch(() => {})
        throw error
      }
      return updated
    })
    this.writes.set('state', next.then(() => {}, () => {}))
    return next
  }

  private safeDetail(message: unknown, bearer?: string): string | undefined {
    const session = this.accounts.liveSessionCredential('main')
    if (!session || (bearer && typeof message === 'string' && message.includes(bearer))) return undefined
    return safeGatewayDetail(message, session)
  }

  private async bearerJson<T>(
    pathname: string,
    bearer: string,
    init: { method?: string; body?: string } = {},
    timeoutMs = REQUEST_TIMEOUT_MS,
    signal?: AbortSignal,
    failureCode: EchoFlowMainFreeErrorCode = 'attest_failed',
  ): Promise<{ status: number; body: T }> {
    const url = `${ECHOFLOW_BASE_URLS.main}${pathname}`
    const timeout = AbortSignal.timeout(timeoutMs)
    const response = await fetch(url, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${bearer}`,
        Accept: 'application/json',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...getNetworkProxyFetchOptions(await loadNetworkSettings(), url),
    }).catch((error) => {
      signal?.throwIfAborted()
      throw new EchoFlowMainFreeError(failureCode, undefined, this.safeDetail(error instanceof Error ? error.message : error, bearer))
    })
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {})
      throw new EchoFlowMainFreeError('rate_limited', response.status, undefined,
        echoFlowRetryHeader(response.headers.get('retry-after'), true),
        echoFlowRetryHeader(response.headers.get('retry-after-ms')))
    }
    const body = await response.json().catch(() => null) as T
    return { status: response.status, body }
  }

  /** Fetch the server-owned model delivery with a call token. */
  async fetchModelDelivery(skKey: string, signal?: AbortSignal): Promise<EchoFlowModelDelivery> {
    const { status, body } = await this.bearerJson<unknown>(
      '/api/desktop-config/model-delivery', skKey, {}, CATALOG_TIMEOUT_MS, signal, 'catalog_failed',
    )
    const envelope = deliveryEnvelopeSchema.safeParse(body)
    if (status < 200 || status >= 300 || !envelope.success || envelope.data.success !== true || !envelope.data.data) {
      if (status === 401 || status === 403) throw new EchoFlowMainFreeError('token_unavailable', status)
      throw new EchoFlowMainFreeError('catalog_failed', status)
    }
    const data = envelope.data.data
    const intentChatModels = uniqueNames(data.intent?.chat_models)
    return {
      freeModels: uniqueNames(data.free_models),
      ...(data.chat_models !== undefined ? { chatModels: uniqueNames(data.chat_models) } : {}),
      ...(intentChatModels.length ? { intentChatModels } : {}),
      ...(data.intent?.configured !== undefined ? { intentConfigured: Boolean(data.intent.configured) } : {}),
    }
  }

  /** Fetch the server-owned free model list with a call token. */
  async fetchFreeModelIds(skKey: string, signal?: AbortSignal): Promise<string[]> {
    return (await this.fetchModelDelivery(skKey, signal)).freeModels
  }

  private async issueAttest(
    userId: string, force: boolean, signal: AbortSignal, initialLegacyOwner: string | null,
  ): Promise<StoredAttest> {
    const existing = await this.readState()
    signal.throwIfAborted()
    if (!force && existing.attest && existing.attest.userId === userId &&
        existing.attest.expiresAt - Date.now() > RENEW_MARGIN_MS) {
      return existing.attest
    }

    const deviceId = existing.deviceId
    let status: number
    let parsed: z.infer<typeof attestEnvelopeSchema>
    try {
      const result = await this.accounts.requestWithSession<unknown>(
        '/api/desktop/attest',
        {
          method: 'POST',
          body: JSON.stringify({ device_id: deviceId, app_version: getAppVersion().slice(0, 32) }),
          signal,
        },
      )
      status = result.status
      parsed = attestEnvelopeSchema.parse(result.data)
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof EchoFlowApiError) {
        if (error.status === 429) {
          throw new EchoFlowMainFreeError('rate_limited', 429, undefined, error.retryAfter, error.retryAfterMs)
        }
        if (error.code === 'token_invalid') throw new EchoFlowMainFreeError('session_required', error.status)
        if (error.status === 503) throw new EchoFlowMainFreeError('free_not_enabled', error.status, this.safeDetail(error.detail))
        throw new EchoFlowMainFreeError('attest_failed', error.status, this.safeDetail(error.detail))
      }
      if (error instanceof z.ZodError) throw new EchoFlowMainFreeError('attest_failed', undefined, 'invalid attest response')
      throw new EchoFlowMainFreeError('attest_failed', undefined, this.safeDetail(error instanceof Error ? error.message : error))
    }

    if (status === 401 || status === 403) {
      throw new EchoFlowMainFreeError('session_required', status)
    }
    if (status === 503) {
      throw new EchoFlowMainFreeError('free_not_enabled', status, this.safeDetail(parsed.message))
    }
    const key = parsed?.data?.key
    if (status < 200 || status >= 300 || parsed?.success !== true || typeof key !== 'string' || !key.startsWith(ATTEST_PREFIX)) {
      throw new EchoFlowMainFreeError('attest_failed', status, this.safeDetail(parsed.message, key))
    }
    const expiresAt = attestExpiryMs(key) ?? (parsed.data?.expires_at ? parsed.data.expires_at * 1000 : 0)
    if (!expiresAt || expiresAt <= Date.now()) {
      throw new EchoFlowMainFreeError('attest_failed', status, 'attest credential is already expired')
    }
    const record: StoredAttest = { userId, key, expiresAt, savedAt: Date.now() }
    signal.throwIfAborted()
    await this.updateState(state => ({
      ...state, deviceId, attest: record,
      legacyAccountId: state.legacyAccountId === undefined ? initialLegacyOwner : state.legacyAccountId,
    }), signal)
    signal.throwIfAborted()
    return record
  }

  async ensureAttest(force = false, signal?: AbortSignal, accountId?: string): Promise<StoredAttest> {
    const session = this.accounts.liveSessionCredential('main')
    if (!session || (accountId !== undefined && accountId !== session.userId)) {
      throw new EchoFlowMainFreeError('session_required')
    }
    signal = this.requestSignal(session.userId, signal)
    signal.throwIfAborted()
    const inflight = this.inflightAttest
    if (!force && inflight && !inflight.force && !inflight.signal.aborted) return inflight.result
    // Keep standalone device registration compatible with pre-account callers.
    // A grant issued for a specific account cannot claim an older unowned source.
    const initialLegacyOwner = accountId === undefined ? session.userId : null
    const result = this.issueAttest(session.userId, force, signal, initialLegacyOwner).finally(() => {
      if (this.inflightAttest?.result === result) this.inflightAttest = undefined
    })
    this.inflightAttest = { force, signal, result }
    return result
  }

  private async readAllowance(attest: StoredAttest, signal: AbortSignal): Promise<Allowance> {
    const { status, body } = await this.bearerJson<unknown>(
      '/desktop/v1/free-tier/status', attest.key, {}, 8_000, signal, 'status_failed',
    )
    signal.throwIfAborted()
    if (status === 401) {
      await this.updateState(state => {
        if (state.attest?.userId !== attest.userId || state.attest.key !== attest.key ||
            state.attest.savedAt !== attest.savedAt) return state
        const { attest: _removed, ...rest } = state
        return rest
      }, signal).catch(() => {})
    }
    const envelope = freeTierEnvelopeSchema.safeParse(body)
    if (status < 200 || status >= 300 || !envelope.success || envelope.data.success !== true ||
        typeof envelope.data.data?.enabled !== 'boolean') {
      const message = envelope.success ? envelope.data.message : undefined
      throw new EchoFlowMainFreeError('status_failed', status, this.safeDetail(message, attest.key) ?? `status_${status}`)
    }
    return envelope.data.data
  }

  private async selectSkKey(tokenId: string, accountId: string, signal: AbortSignal): Promise<string> {
    const selected = await this.accounts.selectAccountToken('main', tokenId, accountId).catch(() => null)
    signal.throwIfAborted()
    const key = usableKey(selected?.key)
    if (!key) throw new EchoFlowMainFreeError('token_unavailable')
    return key.startsWith('sk-') ? key : `sk-${key}`
  }

  /** Only the explicit setup route may request an application key. */
  async prepareProvider(
    input: { userId?: string; tokenId?: string; model?: string },
    signal?: AbortSignal,
    attempt?: DeviceTokenAttempt,
  ): Promise<{ source: EchoFlowMainFreeSource; main: string; baseUrl: string }> {
    const session = this.accounts.liveSessionCredential('main')
    if (!session || (input.userId !== undefined && session.userId !== input.userId)) {
      throw new EchoFlowMainFreeError('session_required')
    }
    const request = this.requestSignal(session.userId, signal)
    request.throwIfAborted()
    this.inflightStatus = undefined
    if (this.statusCache) this.statusCache.fetchedAt = 0
    const selected = await this.accounts.getOrPrepareDeviceToken('main', {
      userId: session.userId,
      tokenId: input.tokenId,
      createIfNeeded: true,
      signal: request,
      authorize: async mayCreate => {
        const attest = await this.ensureAttest(false, request, session.userId)
        request.throwIfAborted()
        const data = await this.readAllowance(attest, request)
        const reason = allowanceFailure(data, mayCreate)
        if (reason) throw new EchoFlowMainFreeError(reason)
      },
    }, attempt).catch(error => {
      if (!(error instanceof EchoFlowApiError) || error.code === 'grant_changed') throw error
      if (error.code === 'token_invalid') throw new EchoFlowMainFreeError('session_required', error.status)
      if (error.status === 429) {
        throw new EchoFlowMainFreeError('rate_limited', 429, undefined, error.retryAfter, error.retryAfterMs)
      }
      if (error.code === 'token_list_failed') throw new EchoFlowMainFreeError('token_list_failed', error.status)
      throw new EchoFlowMainFreeError('token_unavailable', error.status)
    })
    request.throwIfAborted()
    const key = usableKey(selected.key)
    if (!key) throw new EchoFlowMainFreeError('token_unavailable')
    const current = AbortSignal.any([request, this.accounts.accountSignal('main')])
    const { freeModels } = await this.fetchModelDelivery(key.startsWith('sk-') ? key : `sk-${key}`, current)
    current.throwIfAborted()
    if (!freeModels.length) throw new EchoFlowMainFreeError('catalog_failed')
    if (input.model && !freeModels.includes(input.model)) {
      throw new EchoFlowMainFreeError('model_not_free', 400, 'the selected model is no longer available for free')
    }
    this.statusCache = undefined
    return {
      source: EchoFlowMainFreeSourceSchema.parse({
        kind: 'echoflow-main-free',
        tokenId: selected.id,
        tokenName: selected.name,
        accountId: session.userId,
        freeModels,
        chatFreeModels: freeModels,
      }),
      main: input.model ?? freeModels[0]!,
      baseUrl: ECHOFLOW_MAIN_FREE_BASE_URL,
    }
  }

  /** Resolve the per-request sk- and free-tier credential for the local proxy. */
  async resolveInference(
    rawSource: EchoFlowMainFreeSource,
    modelId: string,
  ): Promise<{ skKey: string; headers: Record<string, string>; baseUrl: string }> {
    const parsed = EchoFlowMainFreeSourceSchema.safeParse(rawSource)
    if (!parsed.success) throw new EchoFlowMainFreeError('token_unavailable')
    const source = parsed.data
    if (!source.freeModels.includes(modelId)) {
      throw new EchoFlowMainFreeError('model_not_free', 400, `model "${modelId}" is not in the free model list`)
    }
    const { signal: credential, pending } = this.accounts.accountVersion('main')
    const accountId = this.accounts.liveSessionCredential('main')?.userId ?? (await this.accounts.getAccount('main'))?.userId
    if (pending || credential.aborted || !accountId || (source.accountId && source.accountId !== accountId)) {
      throw new EchoFlowMainFreeError('session_required')
    }
    const signal = this.requestSignal(accountId)
    if (!source.accountId) {
      const state = await this.readState()
      if (signal.aborted || state.legacyAccountId !== accountId) {
        throw new EchoFlowMainFreeError('attest_failed', 401, 'Select the original main account or configure free access again.')
      }
    }
    const skKey = await this.selectSkKey(source.tokenId, accountId, signal)
    const delivery = await this.fetchModelDelivery(skKey, signal)
    if (signal.aborted) throw new EchoFlowMainFreeError('session_required')
    if (!delivery.freeModels.includes(modelId)) {
      throw new EchoFlowMainFreeError('model_not_free', 400, `model "${modelId}" is no longer in the free model list`)
    }
    let attest: StoredAttest
    try {
      attest = await this.ensureAttest(false, signal, accountId)
    } catch (error) {
      if (error instanceof EchoFlowMainFreeError && error.status === 429) throw error
      const cached = await this.readState().then(state => state.attest).catch(() => undefined)
      if (cached && cached.expiresAt > Date.now() && cached.userId === accountId) {
        attest = cached
      } else {
        throw error
      }
    }
    if (signal.aborted || attest.userId !== accountId) {
      throw new EchoFlowMainFreeError('session_required', undefined, 'signed-in account differs from the provider account')
    }
    return {
      skKey,
      headers: mainFreeAttestHeaders(attest.key),
      baseUrl: ECHOFLOW_MAIN_FREE_BASE_URL,
    }
  }

  async status(force = false, signal?: AbortSignal, tokenId?: string): Promise<EchoFlowFreeTierSummary> {
    const session = this.accounts.liveSessionCredential('main')
    const { signal: credential, pending } = this.accounts.accountVersion('main')
    if (pending) return inactiveStatus()
    const userId = session?.userId ?? (await this.accounts.getAccount('main'))?.userId
    if (!userId || credential.aborted) return inactiveStatus()
    const version = session ? this.accounts.accountSignal('main') : credential
    signal = AbortSignal.any([this.requestSignal(userId, signal), version])
    if (signal.aborted) return inactiveStatus()
    const cache = this.statusCache
    if (cache && (cache.version.aborted || cache.tokenId !== tokenId)) this.statusCache = undefined
    if (!force && this.statusCache && Date.now() - this.statusCache.fetchedAt < STATUS_TTL_MS) {
      return this.statusCache.summary
    }
    const inflight = this.inflightStatus
    if (inflight && !inflight.signal.aborted && inflight.tokenId === tokenId) return inflight.promise
    const promise = this.fetchStatus(force, userId, Boolean(session), signal, tokenId).then(summary => {
      if (this.inflightStatus?.promise === promise && !signal.aborted) {
        // Keep the quota snapshot for display but never cache a failure as ready.
        this.statusCache = { summary, fetchedAt: summary.message ? 0 : Date.now(), tokenId, version }
      }
      return summary
    }).finally(() => {
      if (this.inflightStatus?.promise === promise) this.inflightStatus = undefined
    })
    this.inflightStatus = { signal, tokenId, promise }
    return promise
  }

  private async fetchStatus(
    force: boolean, userId: string, signedIn: boolean, signal: AbortSignal, tokenId?: string,
  ): Promise<EchoFlowFreeTierSummary> {
    let attest: StoredAttest | undefined
    let failure: EchoFlowMainFreeError | undefined
    try {
      if (force && signedIn) {
        const cached = (await this.readState()).attest
        if (cached?.userId === userId && cached.expiresAt > Date.now()) attest = cached
      }
      attest ??= await this.ensureAttest(false, signal, userId)
    } catch (error) {
      if (signal.aborted) return inactiveStatus()
      failure = error instanceof EchoFlowMainFreeError ? error : new EchoFlowMainFreeError('attest_failed')
      if (failure.code !== 'free_not_enabled' && failure.code !== 'rate_limited') {
        const cached = await this.readState().then(state => state.attest).catch(() => undefined)
        if (cached?.userId === userId && cached.expiresAt > Date.now()) attest = cached
      }
    }
    if (signal.aborted) return inactiveStatus()
    let allowance: Allowance | undefined
    if (attest) {
      try {
        allowance = await this.readAllowance(attest, signal)
      } catch (error) {
        if (signal.aborted) return inactiveStatus()
        failure = error instanceof EchoFlowMainFreeError ? error : new EchoFlowMainFreeError('status_failed')
        if (failure.status === 401) attest = undefined
      }
    }
    const blocked = allowance ? allowanceFailure(allowance) : failure?.code
    const catalog = await this.readCatalog(userId, tokenId, signal, !blocked && signedIn)
    if (signal.aborted) return inactiveStatus()
    const expires = attest ? { expiresAt: attest.expiresAt } : {}
    if (!allowance) {
      const last = this.statusCache?.summary
      const fallback = {
        signedIn, ready: false, enabled: false, canPrepare: false, reason: failure?.code, ...expires,
        ...(last?.remainingToday !== undefined ? { remainingToday: last.remainingToday } : {}),
        ...(last?.perDay !== undefined ? { perDay: last.perDay } : {}),
        ...(last?.perMinute !== undefined ? { perMinute: last.perMinute } : {}),
      }
      let message = failure?.detail ?? failure?.code
      let freeModels = catalog.freeModels
      try {
        if (last?.freeModels.length) freeModels = last.freeModels
      } catch (error) {
        if (error instanceof Error) message = this.safeDetail(error.message) ?? message
        freeModels = last?.chatFreeModels ?? freeModels
      }
      return { ...fallback, freeModels, chatFreeModels: freeModels, message }
    }
    // The activity list can be displayed while setup is pending, but only
    // model-delivery proves that the chosen key can access those models.
    const freeModels = catalog.freeModels.length || catalog.reason === 'catalog_failed'
      ? catalog.freeModels : uniqueNames(allowance.free_models)
    const reason = signedIn ? allowanceFailure(allowance, !catalog.freeModels.length && catalog.canPrepare) ?? catalog.reason : 'session_required'
    const ready = !reason && catalog.freeModels.length > 0
    return {
      signedIn, enabled: allowance.enabled === true, ready, ...expires,
      canPrepare: ready || (signedIn && reason === 'token_unavailable' && catalog.canPrepare),
      ...(reason ? { reason } : {}),
      freeModels, chatFreeModels: freeModels,
      ...(allowance.per_user_rpm !== undefined ? { perMinute: allowance.per_user_rpm } : {}),
      ...(allowance.per_user_daily_requests !== undefined ? { perDay: allowance.per_user_daily_requests } : {}),
      ...(allowance.used_today !== undefined ? { usedToday: allowance.used_today } : {}),
      ...(allowance.remaining_today !== undefined ? { remainingToday: Math.max(0, allowance.remaining_today) } : {}),
      ...(allowance.daily_reset_at !== undefined ? { resetAt: allowance.daily_reset_at * 1000 } : {}),
    }
  }

  private async readCatalog(
    userId: string, tokenId: string | undefined, signal: AbortSignal, checkList: boolean,
  ): Promise<{ freeModels: string[]; reason?: EchoFlowMainFreeErrorCode; canPrepare: boolean }> {
    try {
      const account = await this.accounts.getAccount('main')
      signal.throwIfAborted()
      if (!account || account.userId !== userId || account.live === false) {
        return { freeModels: [], reason: 'session_required', canPrepare: false }
      }
      const pending = tokenId ? undefined : await this.accounts.pendingDeviceRequest('main', userId)
      signal.throwIfAborted()
      const choice = deviceTokenChoice(account.tokens, tokenId, pending?.name, pending?.tokenId)
      if (pending || !choice.token) {
        let canPrepare = false
        const missing = tokenId && !account.tokens?.some(token => token.id === tokenId)
        if (checkList && (missing || pending || choice.pendingListing || choice.canCreate)) {
          // Observe the gateway without creating, deleting, or binding keys.
          const list = await this.accounts.listTokensWithCredential('main', userId)
          const current = deviceTokenChoice(list.map(toTokenSummary), tokenId, pending?.name, pending?.tokenId)
          canPrepare = !!current.token || current.canCreate
        }
        return { freeModels: [], reason: 'token_unavailable', canPrepare }
      }
      const key = await this.selectSkKey(choice.token.id, userId, signal)
      const { freeModels } = await this.fetchModelDelivery(key, signal)
      if (!freeModels.length) throw new EchoFlowMainFreeError('catalog_failed')
      return { freeModels, canPrepare: true }
    } catch (error) {
      if (error instanceof EchoFlowMainFreeError) return { freeModels: [], reason: error.code, canPrepare: false }
      const limited = error instanceof EchoFlowApiError && error.status === 429
      return { freeModels: [], reason: limited ? 'rate_limited' : 'token_list_failed', canPrepare: false }
    }
  }

  /** The original device owner survives renewal, account switches and revocation. */
  async legacyOwner(): Promise<string | null> {
    const state = await this.readState().catch(() => null)
    return state?.legacyAccountId ?? null
  }

  private async localAttest(userId?: string, tokenId?: string): Promise<StoredAttest | null> {
    const { signal, pending } = this.accounts.accountVersion('main')
    if (pending) return null
    const state = await this.readState().catch(() => null)
    if (signal.aborted || !state?.attest || state.attest.expiresAt <= 0 || state.attest.key.length <= ATTEST_PREFIX.length) return null
    const stored = state.attest
    if (tokenId === undefined) return userId === undefined || stored.userId === userId ? stored : null
    if ((userId ?? state.legacyAccountId) !== stored.userId) return null
    const account = await this.accounts.getAccount('main').catch(() => null)
    if (signal.aborted || !account || account.live === false || account.userId !== stored.userId ||
        !deviceTokenChoice(account.tokens, tokenId).token) return null
    try {
      const tokens = this.accounts.accountSignal('main')
      await this.selectSkKey(tokenId, stored.userId, tokens)
      // A different process can revoke the device while the token file is locked.
      const current = await this.readState()
      if (signal.aborted || tokens.aborted || !current.attest || current.attest.key !== stored.key ||
          current.attest.userId !== stored.userId || current.attest.expiresAt !== stored.expiresAt ||
          (userId ?? current.legacyAccountId) !== stored.userId) return null
      return current.attest
    } catch {
      return null
    }
  }

  async localCredential(userId?: string, tokenId?: string): Promise<{ expiresAt: number } | null> {
    const stored = await this.localAttest(userId, tokenId)
    return stored && stored.expiresAt > Date.now() ? { expiresAt: stored.expiresAt } : null
  }

  async hasLocalCredential(userId?: string, tokenId?: string): Promise<boolean> {
    return (await this.localCredential(userId, tokenId)) !== null
  }

  /** Only inference can renew a naturally expired grant. This check stays local. */
  async canResolveInference(userId?: string, tokenId?: string): Promise<boolean> {
    if (!tokenId) return false
    const stored = await this.localAttest(userId, tokenId)
    if (!stored) return false
    return stored.expiresAt > Date.now() || this.accounts.liveSessionCredential('main')?.userId === stored.userId
  }

  /** Revoke this device's free-tier credential on the station and remove it locally. */
  async revoke(): Promise<void> {
    const session = this.accounts.liveSessionCredential('main')
    const { credential } = this.sessionFor(session?.userId)
    this.invalidate()
    let deviceId: string | undefined
    await this.updateState(current => {
      const { attest, ...rest } = current
      if (attest && attest.userId === session?.userId) deviceId = current.deviceId
      return rest
    }, credential).catch(() => {})
    if (deviceId && !credential.aborted) {
      await this.accounts.requestWithSession(
        `/api/desktop/attest?device_id=${encodeURIComponent(deviceId)}`,
        { method: 'DELETE', clearOnInvalid: false },
      ).catch(() => {})
    }
  }
}

export const echoFlowMainFreeService = new EchoFlowMainFreeService()
