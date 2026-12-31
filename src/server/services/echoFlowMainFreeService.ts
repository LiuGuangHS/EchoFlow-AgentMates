import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { getAppVersion } from '../../utils/userAgent.js'
import { EchoFlowMainFreeSourceSchema, type EchoFlowMainFreeSource } from '../types/provider.js'
import {
  echoFlowAccountService,
  EchoFlowApiError,
  ECHOFLOW_BASE_URLS,
  usableKey,
  type EchoFlowApiService,
} from './echoflowApiService.js'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { getNetworkProxyFetchOptions, loadNetworkSettings } from './networkSettings.js'
import { PRODUCT_CLI_COMMAND } from '../../utils/productIdentity.generated.js'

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
  ) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'EchoFlowMainFreeError'
  }
}

export type EchoFlowFreeTierSummary = {
  signedIn: boolean
  ready: boolean
  enabled: boolean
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
  attest: z.object({
    userId: z.string().min(1),
    key: z.string().startsWith(ATTEST_PREFIX),
    expiresAt: z.number(),
    savedAt: z.number(),
  }).passthrough().optional(),
}).passthrough()

type StoredState = z.infer<typeof storedStateSchema>
type StoredAttest = NonNullable<StoredState['attest']>
type TokenCreation = { promise?: Promise<void> }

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

function isDisabledToken(status?: string): boolean {
  return /^(?:0|2|3|4|disabled|expired|revoked|inactive|exhausted)$/i.test(status?.trim() ?? '')
}

function inactiveStatus(): EchoFlowFreeTierSummary {
  return { signedIn: false, ready: false, enabled: false, freeModels: [], chatFreeModels: [] }
}

export class EchoFlowMainFreeService {
  private readonly writes = new Map<string, Promise<void>>()
  private inflightAttest?: { force: boolean; signal: AbortSignal; result: Promise<StoredAttest> }
  private tokenCreation: TokenCreation = {}
  private statusCache?: { summary: EchoFlowFreeTierSummary; fetchedAt: number }
  private inflightStatus?: { signal: AbortSignal; promise: Promise<EchoFlowFreeTierSummary> }
  private deliveryCache?: { delivery: EchoFlowModelDelivery; at: number }
  private session?: { credential: AbortSignal; userId?: string; lifetime: AbortController }

  constructor(private readonly accounts: EchoFlowApiService = echoFlowAccountService) {}

  private invalidate() {
    this.session?.lifetime.abort()
    this.inflightAttest = undefined
    this.tokenCreation = {}
    this.inflightStatus = undefined
    this.statusCache = undefined
    this.deliveryCache = undefined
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
    return result.data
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
      if (signal?.aborted) throw error
      throw new EchoFlowMainFreeError(failureCode, undefined, error instanceof Error ? error.message : String(error))
    })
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
      throw new EchoFlowMainFreeError('catalog_failed', status, envelope.success ? envelope.data.message : undefined)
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

  private async issueAttest(userId: string, force: boolean, signal: AbortSignal): Promise<StoredAttest> {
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
        if (error.code === 'token_invalid') throw new EchoFlowMainFreeError('session_required', error.status)
        if (error.status === 503) throw new EchoFlowMainFreeError('free_not_enabled', error.status, error.detail)
        throw new EchoFlowMainFreeError('attest_failed', error.status, error.detail)
      }
      if (error instanceof z.ZodError) throw new EchoFlowMainFreeError('attest_failed', undefined, 'invalid attest response')
      throw new EchoFlowMainFreeError('attest_failed', undefined, error instanceof Error ? error.message : String(error))
    }

    if (status === 401 || status === 403) {
      throw new EchoFlowMainFreeError('session_required', status)
    }
    if (status === 503) {
      throw new EchoFlowMainFreeError('free_not_enabled', status, parsed?.message ?? 'free models are not enabled on this station')
    }
    const key = parsed?.data?.key
    if (status < 200 || status >= 300 || parsed?.success !== true || typeof key !== 'string' || !key.startsWith(ATTEST_PREFIX)) {
      throw new EchoFlowMainFreeError('attest_failed', status, parsed?.message)
    }
    const expiresAt = attestExpiryMs(key) ?? (parsed.data?.expires_at ? parsed.data.expires_at * 1000 : 0)
    if (!expiresAt || expiresAt <= Date.now()) {
      throw new EchoFlowMainFreeError('attest_failed', status, 'attest credential is already expired')
    }
    const record: StoredAttest = { userId, key, expiresAt, savedAt: Date.now() }
    signal.throwIfAborted()
    await this.updateState(state => ({ ...state, deviceId, attest: record }), signal)
    signal.throwIfAborted()
    return record
  }

  async ensureAttest(force = false, signal?: AbortSignal): Promise<StoredAttest> {
    const session = this.accounts.liveSessionCredential('main')
    if (!session) throw new EchoFlowMainFreeError('session_required')
    signal = this.requestSignal(session.userId, signal)
    signal.throwIfAborted()
    const inflight = this.inflightAttest
    if (!force && inflight && !inflight.force && !inflight.signal.aborted) return inflight.result
    const result = this.issueAttest(session.userId, force, signal).finally(() => {
      if (this.inflightAttest?.result === result) this.inflightAttest = undefined
    })
    this.inflightAttest = { force, signal, result }
    return result
  }

  private async candidateTokens(tokenId?: string): Promise<{ id: string; status?: string }[]> {
    const account = await this.accounts.getAccount('main')
    if (!account || account.live === false) throw new EchoFlowMainFreeError('session_required')
    const tokens = account.tokens ?? []
    const candidates = tokenId ? tokens.filter(token => token.id === tokenId) : tokens
    return candidates.filter(candidate => !isDisabledToken(candidate.status))
  }

  private async candidateTokensWithAutoCreate(signal: AbortSignal, creation: TokenCreation) {
    const candidates = await this.candidateTokens()
    if (candidates.length) return candidates
    signal.throwIfAborted()
    try {
      creation.promise ??= this.accounts.createAccountToken('main', PRODUCT_CLI_COMMAND).then(() => {})
      await creation.promise
    } catch (error) {
      if (error instanceof EchoFlowApiError) {
        if (error.code === 'token_invalid') throw new EchoFlowMainFreeError('session_required', error.status)
        // A lost reply or failed refresh can still mean a token was issued.
        if (error.rejectedOperation === 'create_token' && this.tokenCreation === creation) this.tokenCreation = {}
      }
      throw new EchoFlowMainFreeError('token_unavailable', undefined, error instanceof Error ? error.message : String(error))
    }
    signal.throwIfAborted()
    return this.candidateTokens()
  }

  private async selectSkKey(
    tokenId?: string,
    accountId?: string,
    signal?: AbortSignal,
  ): Promise<{ key: string; tokenId: string; tokenName: string }> {
    const candidates = await this.candidateTokens(tokenId)
    signal?.throwIfAborted()
    let lastError: unknown
    for (const candidate of candidates) {
      try {
        const selected = await this.accounts.selectAccountToken('main', candidate.id, accountId)
        const key = usableKey(selected.key)
        if (key) return { key: key.startsWith('sk-') ? key : `sk-${key}`, tokenId: selected.id, tokenName: selected.name }
      } catch (error) {
        lastError = error
      }
    }
    throw new EchoFlowMainFreeError('token_unavailable', undefined,
      lastError instanceof Error ? lastError.message : 'no stored call token with a complete key is available')
  }

  /** Resolve and verify everything needed to configure a free-tier provider. */
  async prepareProvider(
    input: { tokenId?: string; model?: string },
    signal?: AbortSignal,
  ): Promise<{ source: EchoFlowMainFreeSource; main: string; baseUrl: string }> {
    const session = this.accounts.liveSessionCredential('main')
    if (!session) throw new EchoFlowMainFreeError('session_required')
    signal = this.requestSignal(session.userId, signal)
    // Capture the attempt before I/O so a slower concurrent caller cannot retry a refusal.
    const creation = this.tokenCreation
    const account = await this.accounts.getAccount('main')
    signal.throwIfAborted()
    if (!account || account.live === false || account.userId !== session.userId) throw new EchoFlowMainFreeError('session_required')
    await this.ensureAttest(false, signal)
    signal.throwIfAborted()
    const candidates = input.tokenId
      ? await this.candidateTokens(input.tokenId)
      : await this.candidateTokensWithAutoCreate(signal, creation)
    signal.throwIfAborted()
    if (!candidates.length) throw new EchoFlowMainFreeError('token_unavailable', undefined, 'no enabled call token is available')

    let lastError: unknown
    for (const candidate of candidates) {
      signal.throwIfAborted()
      try {
        const selected = await this.accounts.selectAccountToken('main', candidate.id, account.userId)
        signal.throwIfAborted()
        const rawKey = usableKey(selected.key)
        if (!rawKey) continue
        const key = rawKey.startsWith('sk-') ? rawKey : `sk-${rawKey}`
        const delivery = await this.fetchModelDelivery(key, signal)
        signal.throwIfAborted()
        const deliveryModels = delivery.freeModels
        if (!deliveryModels.length) {
          throw new EchoFlowMainFreeError('free_not_enabled', undefined, 'the station currently offers no free models')
        }
        if (input.model && !deliveryModels.includes(input.model)) {
          throw new EchoFlowMainFreeError('model_not_free', 400, 'the selected model is no longer available for free')
        }
        return {
          source: EchoFlowMainFreeSourceSchema.parse({
            kind: 'echoflow-main-free',
            tokenId: selected.id,
            tokenName: selected.name,
            accountId: account.userId,
            freeModels: deliveryModels,
            chatFreeModels: deliveryModels,
          }),
          main: input.model ?? deliveryModels[0],
          baseUrl: ECHOFLOW_MAIN_FREE_BASE_URL,
        }
      } catch (error) {
        if (signal.aborted) throw error
        if (error instanceof EchoFlowMainFreeError && (error.code === 'free_not_enabled' || error.code === 'model_not_free')) throw error
        lastError = error
      }
    }
    throw new EchoFlowMainFreeError('token_unavailable', undefined,
      lastError instanceof Error ? lastError.message : 'no stored call token with a complete key is available')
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
    const sk = await this.selectSkKey(source.tokenId, accountId, signal)
    const delivery = await this.fetchModelDelivery(sk.key, signal)
    if (signal.aborted) throw new EchoFlowMainFreeError('session_required')
    if (!delivery.freeModels.includes(modelId)) {
      throw new EchoFlowMainFreeError('model_not_free', 400, `model "${modelId}" is no longer in the free model list`)
    }
    let attest: StoredAttest
    try {
      attest = await this.ensureAttest(false)
    } catch (error) {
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
      skKey: sk.key,
      headers: mainFreeAttestHeaders(attest.key),
      baseUrl: ECHOFLOW_MAIN_FREE_BASE_URL,
    }
  }

  async status(force = false, signal?: AbortSignal): Promise<EchoFlowFreeTierSummary> {
    const session = this.accounts.liveSessionCredential('main')
    const { signal: credential, pending } = this.accounts.accountVersion('main')
    if (pending) return inactiveStatus()
    const userId = session?.userId ?? (await this.accounts.getAccount('main'))?.userId
    if (!userId || credential.aborted) return inactiveStatus()
    signal = this.requestSignal(userId, signal)
    if (signal.aborted) return inactiveStatus()
    if (!force && this.statusCache && Date.now() - this.statusCache.fetchedAt < STATUS_TTL_MS) {
      return this.statusCache.summary
    }
    if (this.inflightStatus && !this.inflightStatus.signal.aborted) return this.inflightStatus.promise
    const promise = this.fetchStatus(force, userId, Boolean(session), signal).finally(() => {
      if (this.inflightStatus?.promise === promise) this.inflightStatus = undefined
    })
    this.inflightStatus = { signal, promise }
    return promise
  }

  private async fetchStatus(force: boolean, userId: string, signedIn: boolean, signal: AbortSignal): Promise<EchoFlowFreeTierSummary> {
    const stored = await this.readState().catch(() => undefined)
    const cached = stored?.attest
    let attest: StoredAttest | undefined
    let message: string | undefined
    try {
      attest = await this.ensureAttest(force, signal)
    } catch (error) {
      if (signal.aborted) return inactiveStatus()
      attest = cached?.userId === userId && cached.expiresAt > Date.now() ? cached : undefined
      if (error instanceof EchoFlowMainFreeError) {
        if (error.code === 'free_not_enabled') {
          const delivery = await this.fetchDeliverySafely(userId, signal)
          if (signal.aborted) return inactiveStatus()
          return {
            signedIn, ready: false, enabled: false,
            freeModels: delivery.freeModels, chatFreeModels: chatCapableFreeModels(delivery),
            message: error.detail ?? error.code,
          }
        }
        if (!attest) message = error.code
      } else if (!attest && error instanceof Error) {
        message = error.name
      }
    }

    if (signal.aborted) return inactiveStatus()

    const deliveryCache = this.deliveryCache
    const needDelivery = !attest || force || !deliveryCache || Date.now() - deliveryCache.at >= STATUS_TTL_MS
    const delivery = needDelivery ? await this.fetchDeliverySafely(userId, signal) : deliveryCache.delivery
    if (signal.aborted) return inactiveStatus()
    if (needDelivery) this.deliveryCache = { delivery, at: Date.now() }
    const freeModels = delivery.freeModels
    const chatFreeModels = chatCapableFreeModels(delivery)

    if (!attest) {
      const summary: EchoFlowFreeTierSummary = {
        signedIn, ready: false, enabled: false, freeModels, chatFreeModels,
        ...(message ? { message } : {}),
      }
      this.statusCache = { summary, fetchedAt: Date.now() }
      return summary
    }

    try {
      const { status, body } = await this.bearerJson<unknown>(
        '/desktop/v1/free-tier/status', attest.key, {}, 8_000, signal, 'attest_failed',
      )
      if (signal.aborted) return inactiveStatus()
      const envelope = freeTierEnvelopeSchema.safeParse(body)
      if (status >= 200 && status < 300 && envelope.success && envelope.data.success === true && envelope.data.data) {
        const data = envelope.data.data
        const summary: EchoFlowFreeTierSummary = {
          signedIn, ready: data.enabled === true, enabled: data.enabled === true,
          expiresAt: attest.expiresAt,
          freeModels: freeModels.length ? freeModels : uniqueNames(data.free_models),
          chatFreeModels: freeModels.length ? chatFreeModels : uniqueNames(data.free_models),
          ...(data.per_user_rpm !== undefined ? { perMinute: data.per_user_rpm } : {}),
          ...(data.per_user_daily_requests !== undefined ? { perDay: data.per_user_daily_requests } : {}),
          ...(data.used_today !== undefined ? { usedToday: data.used_today } : {}),
          ...(data.remaining_today !== undefined ? { remainingToday: Math.max(0, data.remaining_today) } : {}),
          ...(data.daily_reset_at !== undefined ? { resetAt: data.daily_reset_at * 1000 } : {}),
        }
        this.statusCache = { summary, fetchedAt: Date.now() }
        return summary
      }
      const reason = envelope.success ? envelope.data.message : undefined
      if (status === 401) {
        const rejected = attest
        await this.updateState(state => {
          if (state.attest?.userId !== userId || state.attest.key !== rejected.key || state.attest.savedAt !== rejected.savedAt) return state
          const { attest: _removed, ...rest } = state
          return rest
        }, signal).catch(() => {})
        if (signal.aborted) return inactiveStatus()
        attest = undefined
      }
      const last = this.statusCache?.summary
      return {
        signedIn, ready: false, enabled: false,
        ...(attest ? { expiresAt: attest.expiresAt } : {}),
        freeModels: last?.freeModels.length ? last.freeModels : freeModels,
        chatFreeModels: last?.chatFreeModels.length ? last.chatFreeModels : chatFreeModels,
        ...(last?.remainingToday !== undefined ? { remainingToday: last.remainingToday } : {}),
        ...(last?.perDay !== undefined ? { perDay: last.perDay } : {}),
        ...(last?.perMinute !== undefined ? { perMinute: last.perMinute } : {}),
        message: reason ?? `status_${status}`,
      }
    } catch (error) {
      if (signal.aborted) return inactiveStatus()
      const last = this.statusCache?.summary
      return {
        signedIn, ready: false, enabled: false,
        ...(attest ? { expiresAt: last?.expiresAt ?? attest.expiresAt } : {}),
        freeModels: last?.freeModels.length ? last.freeModels : freeModels,
        chatFreeModels: last?.chatFreeModels.length ? last.chatFreeModels : chatFreeModels,
        ...(last?.remainingToday !== undefined ? { remainingToday: last.remainingToday } : {}),
        ...(last?.perDay !== undefined ? { perDay: last.perDay } : {}),
        ...(last?.perMinute !== undefined ? { perMinute: last.perMinute } : {}),
        message: error instanceof EchoFlowMainFreeError && error.detail ? error.detail : (error instanceof Error ? error.message : 'unavailable'),
      }
    }
  }

  private async fetchDeliverySafely(userId: string, signal: AbortSignal): Promise<EchoFlowModelDelivery> {
    const candidates = await this.candidateTokens().catch(() => [])
    for (const candidate of candidates) {
      try {
        if (signal.aborted) break
        const selected = await this.accounts.selectAccountToken('main', candidate.id, userId)
        if (signal.aborted) break
        const rawKey = usableKey(selected.key)
        if (!rawKey) continue
        return await this.fetchModelDelivery(rawKey.startsWith('sk-') ? rawKey : `sk-${rawKey}`, signal)
      } catch {
        // Try the next stored call token.
      }
    }
    return { freeModels: [] }
  }

  async hasLocalCredential(userId?: string): Promise<boolean> {
    const stored = await this.readState().then(state => state.attest).catch(() => undefined)
    return Boolean(stored && stored.expiresAt > Date.now() && (!userId || stored.userId === userId))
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
