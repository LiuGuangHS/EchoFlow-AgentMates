import axios from 'axios'
import * as oauth from 'oauth4webapi'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { resolveEchoFlowSiHubFormat } from '../../shared/modelApiFormats.js'
import { assertHeld, lock, lockDirectoryGuard, replaceLockedFile, withLease } from '../../utils/lockfile.js'
import { PRODUCT_IDENTITY } from '../../utils/productIdentity.generated.js'
import { getAxiosProxyOptions } from '../../utils/proxy.js'
import { ApiError } from '../middleware/errorHandler.js'
import { EchoFlowSiHubGrantIdSchema, EchoFlowSiHubModelSchema, type EchoFlowSiHubSource } from '../types/provider.js'
import { echoFlowRetryHeader } from './echoflowApiService.js'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { ECHOFLOWSIHUB_APP } from './echoFlowSiHubOAuthConfig.js'
import { getNetworkProxyFetchOptions, getNetworkProxyUrl, loadNetworkSettings } from './networkSettings.js'

const issuer = 'https://expapi.echoflowai.cc'
// OAuth redirect URLs must stay on the registered origin unless a new redirect URI
// is registered with the identity provider.
const oauthBase = new URL('/oauth/', PRODUCT_IDENTITY.legacyDocsUrls[0] ?? PRODUCT_IDENTITY.docsUrl)
export const ECHOFLOWSIHUB_OAUTH = {
  issuer,
  authorization_endpoint: issuer + '/app-oauth/authorize',
  ...ECHOFLOWSIHUB_APP,
  // Both browser handoff and legacy clients use the same registered HTTPS URL.
  redirectUri: new URL('callback', oauthBase).href,
} as const
const client = { client_id: ECHOFLOWSIHUB_OAUTH.client_id }
const legacyScope = 'profile models:read inference:invoke offline_access'
const sessionLifetime = 5 * 60_000
const timeout = 15_000

// Sub2API wraps /me and /channel in an API envelope. /v1/models and token
// responses use their respective wire formats.
const profileSchema = z.object({
  issuer: z.literal(issuer),
  client_id: z.literal(client.client_id),
  status: z.literal('active'),
  sub: z.string().trim().min(1),
  name: z.string().optional(),
  gateway_origin: z.literal(issuer).optional(),
  default_model: z.string().optional(),
  protocol: EchoFlowSiHubModelSchema.shape.protocol.optional(),
  binding: z.object({
    id: z.string().trim().min(1), status: z.literal('active'),
    group_id: z.number().int().positive().optional(), key_last4: z.string().length(4).optional(),
  }),
})
const channelSchema = z.object({
  client_id: z.literal(client.client_id),
  base_url: z.literal(issuer),
  group_id: z.number().int().positive(),
  default_model: z.string().optional(),
  api_key: z.string().regex(/^sk-app\.[A-Za-z0-9_-]+$/),
})
const tokenSchema = z.object({
  token_type: z.literal('bearer'),
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().int().positive(),
  scope: z.string().optional(),
})
const accountSchema = z.object({
  schemaVersion: z.literal(1),
  issuer: z.literal(issuer),
  clientId: z.literal(client.client_id),
  subject: z.string().min(1),
  bindingId: z.string().min(1),
  grantId: EchoFlowSiHubGrantIdSchema.optional(),
  name: z.string().optional(),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().positive(),
  // Pre-channel grants used the OAuth bearer directly. Migrate on the next write.
  scope: z.enum([legacyScope, ECHOFLOWSIHUB_APP.scope]).optional(),
  pendingValidation: z.boolean().optional(),
  // A listing can retire the saved pick without changing the provider. Keep
  // that restriction across restarts and rotations of this grant only.
  verifiedModels: z.array(EchoFlowSiHubModelSchema).optional(),
}).passthrough()
type Account = z.infer<typeof accountSchema>
type AccountBinding = Pick<Account, 'subject' | 'bindingId' | 'grantId'>
type SaveCatalog = (source: EchoFlowSiHubSource, signal: AbortSignal) => Promise<void>
type Gateway = {
  token: string
  protocol?: EchoFlowSiHubSource['models'][number]['protocol']
  defaultModel?: string
}
type AuthorizedAccount = {
  file: string
  account: Account
  gateway: Gateway
  needsValidation?: boolean
  needsCatalog: boolean
  catalog?: EchoFlowSiHubSource
  loading?: Promise<EchoFlowSiHubSource['models']>
  requested: number
  published: number
  route: AbortController
}
type PendingSync = {
  callback: string
  grant: ReturnType<typeof tokens>
  me?: Awaited<ReturnType<typeof profile>>
  gateway?: Gateway
  retryAt?: number
}
type Session = {
  previous?: AccountBinding | null
  grantId: string
  state: string
  verifier: string
  ticket?: string
  abort: AbortController
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
  exchanging: boolean
  browser: boolean
  pendingSync?: PendingSync
}

export class EchoFlowSiHubError extends Error {
  constructor(
    readonly code: 'not_configured' | 'invalid_redirect_uri' | 'invalid_callback' | 'cancelled' | 'invalid_grant' | 'invalid_catalog' | 'no_models' | 'model_unavailable' | 'unavailable',
    readonly status?: number,
    readonly retryAfter?: string,
    readonly retryAfterMs?: string,
  ) {
    super('EchoFlow SiHub ' + code)
  }
}

class TemporaryResourceError extends EchoFlowSiHubError {
  constructor(status?: 429, retryAfter?: string, retryAfterMs?: string) {
    super('unavailable', status, retryAfter, retryAfterMs)
  }
}

// resource() has already allowed only numeric delays and canonical HTTP dates.
// When both headers are present, neither may shorten the other.
function callbackRetryAt({ status, retryAfter = '0', retryAfterMs = '0' }: TemporaryResourceError) {
  if (status !== 429) return
  const now = Date.now()
  const seconds = Number(retryAfter)
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - now
  return now + Math.ceil(Math.max(delay, Number(retryAfterMs)))
}

// A malformed resource cannot establish a new grant or revoke a saved one.
class MalformedResourceError extends Error {}

function accountPath() {
  return path.join(getEchoFlowInternalDir(getEchoFlowConfigDir()), 'echoflowsihub-app-oauth.json')
}

async function readAccount(snapshot?: { raw?: string }): Promise<Account | null> {
  try {
    const raw = await fs.readFile(accountPath(), 'utf8')
    if (snapshot) snapshot.raw = raw
    return accountSchema.parse(JSON.parse(raw))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new EchoFlowSiHubError('unavailable')
  }
}

async function writeAccount(account: Account | null) {
  assertHeld()
  if (!account) return fs.rm(accountPath(), { force: true })
  await replaceLockedFile(accountPath(), JSON.stringify(account) + '\n')
}

// Called under the account lease. A provider write can fail after a peer
// replaced the credential without taking the lease, so recheck before writing.
async function rememberVerifiedModels(current: AuthorizedAccount, models: EchoFlowSiHubSource['models'], signal: AbortSignal) {
  if (isDeepStrictEqual(current.account.verifiedModels, models)) return
  if (!isDeepStrictEqual(current.account, await readAccount())) throw siHubGrantChanged()
  signal.throwIfAborted()
  const account = { ...current.account, verifiedModels: models }
  await writeAccount(account)
  current.account = account
}

async function withAccountLock<T>(work: (saved: Account | null, raw?: string) => Promise<T>) {
  const file = accountPath()
  await fs.mkdir(path.dirname(file), { recursive: true })
  const lockfilePath = file + '.lock'
  const guard = lockDirectoryGuard(lockfilePath)
  return withLease(onCompromised => lock(file + '.' + crypto.randomUUID(), {
    lockfilePath, fs: guard.fs, realpath: false, onCompromised,
    // Logout and peer readers must be able to wait for a single-use rotation.
    retries: { retries: Math.ceil(timeout / 250) + 10, minTimeout: 25, maxTimeout: 250 },
  }), async () => {
    const snapshot: { raw?: string } = {}
    return work(await readAccount(snapshot), snapshot.raw)
  }, () => {
    guard.inspect()
    if (file !== accountPath()) throw new EchoFlowSiHubError('invalid_grant')
  })
}

// Validation runs outside the lock. Its result belongs only to the exact
// grant we checked, even if another login used the same subject and binding.
function commitValidation(account: Account, update: { pendingValidation: boolean; name?: string } | null) {
  return withAccountLock(async saved => {
    const next = update && { ...account, ...update }
    if (next && next.name === undefined) delete next.name
    // Concurrent successful validations of the same pending rotation can converge.
    if (account.pendingValidation && next && !next.pendingValidation && isDeepStrictEqual(saved, next)) return saved
    if (!isDeepStrictEqual(saved, account)) return null
    if (update && Boolean(account.pendingValidation) === update.pendingValidation) return saved
    await writeAccount(next)
    return next
  })
}

function temporaryStatus(status: number) {
  return [408, 425, 429].includes(status) || status >= 500
}

async function broker(action: 'start' | 'token' | 'refresh' | 'revoke', body: Record<string, string>, signal?: AbortSignal) {
  const url = new URL(action, oauthBase)
  const settings = await loadNetworkSettings()
  const deadline = AbortSignal.timeout(action === 'start' ? 8000 : timeout)
  const response = await fetch(url, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    ...getNetworkProxyFetchOptions(settings, url),
  })
  const data: unknown = await response.json()
  if (!response.ok) {
    const result = z.object({ error: z.enum(['not_configured', 'invalid_grant', 'cancelled']) }).safeParse(data)
    if (result.data?.error === 'invalid_grant' && temporaryStatus(response.status)) throw new EchoFlowSiHubError('unavailable')
    throw new EchoFlowSiHubError(result.success ? result.data.error : 'unavailable')
  }
  return data
}

function tokens(data: z.infer<typeof tokenSchema>, previous?: Account) {
  const refreshToken = data.refresh_token ?? previous?.refreshToken
  const scope = previous ? previous.scope ?? legacyScope : ECHOFLOWSIHUB_APP.scope
  const granted = new Set((data.scope ?? scope).split(/\s+/))
  if (!refreshToken || !scope.split(' ').every(permission => granted.has(permission))) {
    throw new EchoFlowSiHubError('invalid_grant')
  }
  return { accessToken: data.access_token, refreshToken, expiresAt: Date.now() + data.expires_in * 1000, scope }
}

export function sameSiHubGrant(left?: AccountBinding | null, right?: AccountBinding | null) {
  return left?.subject === right?.subject && left?.bindingId === right?.bindingId && left?.grantId === right?.grantId
}

export function siHubGrantChanged() {
  return new ApiError(409, 'EchoFlow SiHub authorization changed. Reload the account.', 'grant_changed')
}

function siHubGrantUnavailable() {
  return new ApiError(503, 'EchoFlow SiHub authorization is unavailable.', 'unavailable')
}

// Older clients and remote browsers omit the version. Bind their request to
// the provider seen before reading its body. Null explicitly pins a legacy grant.
export function expectedSiHubGrantId(value: unknown, source?: EchoFlowSiHubSource) {
  const parsed = EchoFlowSiHubGrantIdSchema.nullish().safeParse(value)
  if (!parsed.success) throw ApiError.badRequest('Invalid EchoFlow SiHub authorization version')
  const version = source ? source.grantId ?? null : undefined
  if (parsed.data !== undefined && parsed.data !== version) throw siHubGrantChanged()
  return version
}

// The final beforePublish hook is synchronous. Older clients may replace the
// credential without taking the account lease, including while settings stage.
function publishedAccount(): Account | null {
  try {
    return accountSchema.parse(JSON.parse(readFileSync(accountPath(), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw siHubGrantUnavailable()
    return null
  }
}

export function assertSiHubGrantAtPublish(expected: AccountBinding | null) {
  if (!sameSiHubGrant(expected, publishedAccount())) throw siHubGrantChanged()
}

function accountBinding(saved: Account | null): AccountBinding | null {
  if (!saved) return null
  const { subject, bindingId, grantId } = saved
  return { subject, bindingId, grantId }
}

async function readBinding() {
  return accountBinding(await readAccount())
}

async function loadAccount(binding?: AccountBinding, expected?: Account) {
  return withAccountLock(async saved => {
    // A stale provider can neither rotate nor validate the signed-in account.
    if (binding && saved && !sameSiHubGrant(binding, saved)) return undefined
    if (expected && !isDeepStrictEqual(saved, expected)) return null
    if (!saved || saved.expiresAt > Date.now() + 30_000) return saved
    let rotated: Account | null
    try {
      const refreshed = tokenSchema.parse(await broker('refresh', { refreshToken: saved.refreshToken }))
      rotated = { ...saved, ...tokens(refreshed, saved), pendingValidation: true }
    } catch (error) {
      if (!(error instanceof EchoFlowSiHubError && error.code === 'invalid_grant')) throw error
      rotated = null
    }
    // An older client may have replaced the account without taking the lease.
    if (!isDeepStrictEqual(await readAccount(), saved)) return null
    await writeAccount(rotated)
    return rotated
  })
}

const revoked = new Set(['invalid_grant', 'invalid_token', 'binding_disabled', 'app_disabled', 'insufficient_scope'])
const revokedStatus = new Set(['revoked', 'disabled'])

function conflictsWith(value: unknown, expected: string) {
  return typeof value === 'string' && value.trim().length > 0 && value !== expected
}

async function resource(endpoint: '/api/v1/app-oauth/me' | '/api/v1/app-oauth/channel' | '/v1/models', bearer: string, signal?: AbortSignal) {
  const response = await axios.get(issuer + endpoint, {
    headers: { Authorization: 'Bearer ' + bearer },
    signal, timeout, maxRedirects: 0, validateStatus: () => true,
    ...getAxiosProxyOptions(getNetworkProxyUrl(await loadNetworkSettings())),
  }).catch(error => {
    if (signal?.aborted || axios.isCancel(error)) throw new EchoFlowSiHubError('cancelled')
    throw new TemporaryResourceError()
  })
  if (response.status === 429) {
    const { headers } = response
    const header = (name: string) => typeof headers.get === 'function' ? headers.get(name) : headers[name]
    throw new TemporaryResourceError(429, echoFlowRetryHeader(header('retry-after'), true), echoFlowRetryHeader(header('retry-after-ms')))
  }
  if (temporaryStatus(response.status)) throw new TemporaryResourceError()
  if (response.status === 401 || revoked.has(response.data?.reason ?? response.data?.error ?? response.data?.message)) {
    throw new EchoFlowSiHubError('invalid_grant')
  }
  if (response.status !== 200) throw new EchoFlowSiHubError('unavailable')
  return response.data
}

async function profile(accessToken: string, signal?: AbortSignal) {
  const body = await resource('/api/v1/app-oauth/me', accessToken, signal)
  if (body?.code !== undefined && body.code !== 0) throw new EchoFlowSiHubError('unavailable')
  const data = body?.data ?? body
  const parsed = profileSchema.safeParse(data)
  if (!parsed.success) {
    if (revokedStatus.has(data?.status) || revokedStatus.has(data?.binding?.status) ||
        conflictsWith(data?.issuer, issuer) || conflictsWith(data?.gateway_origin, issuer) ||
        conflictsWith(data?.client_id, client.client_id)) {
      throw new EchoFlowSiHubError('invalid_grant')
    }
    throw new MalformedResourceError()
  }
  return parsed.data
}

async function resolveGateway(grant: Pick<Account, 'accessToken' | 'scope'>, me: z.infer<typeof profileSchema>, signal?: AbortSignal): Promise<Gateway> {
  if ((grant.scope ?? legacyScope) === legacyScope) return { token: grant.accessToken, defaultModel: me.default_model }
  const body = await resource('/api/v1/app-oauth/channel', grant.accessToken, signal)
  if (body?.code !== undefined && body.code !== 0) throw new EchoFlowSiHubError('unavailable')
  const data = body?.data ?? body
  const parsed = channelSchema.safeParse(data)
  if (!parsed.success || me.binding.group_id === undefined) {
    if (conflictsWith(data?.client_id, client.client_id) || conflictsWith(data?.base_url, issuer)) {
      throw new EchoFlowSiHubError('invalid_grant')
    }
    throw new MalformedResourceError()
  }
  if (parsed.data.group_id !== me.binding.group_id ||
      (me.binding.key_last4 && !parsed.data.api_key.endsWith(me.binding.key_last4))) {
    throw new EchoFlowSiHubError('invalid_grant')
  }
  return { token: parsed.data.api_key, protocol: me.protocol, defaultModel: parsed.data.default_model || me.default_model }
}

async function modelCatalog(gateway: Gateway, signal?: AbortSignal) {
  const catalog = await resource('/v1/models', gateway.token, signal)
  // Ordinary channel listings may omit the per-model protocol.
  const modelSchema = gateway.protocol
    ? EchoFlowSiHubModelSchema.extend({ protocol: EchoFlowSiHubModelSchema.shape.protocol.default(gateway.protocol) })
    : EchoFlowSiHubModelSchema
  const parsed = z.array(modelSchema).safeParse(catalog?.data)
  if (!parsed.success || catalog.error != null || catalog.success === false ||
      (catalog.code !== undefined && catalog.code !== 0)) {
    throw new EchoFlowSiHubError('invalid_catalog')
  }
  const models = new Map<string, EchoFlowSiHubSource['models'][number]>()
  for (const model of parsed.data) {
    const existing = models.get(model.id)
    if (model.id.includes(gateway.token) || (existing && existing.protocol !== model.protocol)) {
      throw new EchoFlowSiHubError('invalid_catalog')
    }
    models.set(model.id, model)
  }
  return [...models.values()]
}

async function revoke(refreshToken: string) {
  z.object({ revoked: z.literal(true) }).parse(await broker('revoke', { refreshToken }))
}

export class EchoFlowSiHubOAuthService {
  private session?: Session
  private writes = Promise.resolve()
  private refreshing?: {
    binding?: AccountBinding
    checkProfile: boolean
    expectedRoute?: AbortSignal
    result: Promise<AuthorizedAccount | null>
  }
  // Never persist the long-lived channel key. Reacquire it after restart or rotation.
  private cached?: AuthorizedAccount
  private coldCatalog?: { file: string; source: EchoFlowSiHubSource; models: EchoFlowSiHubSource['models'] }
  private generation = new AbortController()

  get accountSignal() {
    return this.generation.signal
  }

  // Capture the target before reading a possibly delayed request body. Only
  // the locked credential read may validate, rotate or delete this grant.
  async requestBinding() {
    const { signal } = this.generation
    const binding = await readBinding()
    if (signal.aborted) throw siHubGrantChanged()
    return binding
  }

  // Selection takes the account lease before entering the provider writer,
  // in the same order as authorization and catalog publication.
  withSelectionGrant<T>(source: EchoFlowSiHubSource, legacy: boolean, work: (verify: () => void) => Promise<T>) {
    return withAccountLock(async saved => {
      if (!sameSiHubGrant(source, saved) && !(legacy && !saved && !source.grantId)) throw siHubGrantChanged()
      const file = accountPath()
      if (!this.cached || this.cached.file !== file || !isDeepStrictEqual(this.cached.account, saved)) {
        this.clearGateway()
        this.coldCatalog = { file, source, models: saved?.verifiedModels ?? source.models }
      }
      return work(() => assertSiHubGrantAtPublish(saved))
    }).catch(error => {
      if (error instanceof EchoFlowSiHubError && error.code === 'unavailable') throw siHubGrantUnavailable()
      throw error
    })
  }

  private clearGateway() {
    this.cached?.route.abort()
    this.cached = undefined
    this.coldCatalog = undefined
  }

  // A channel refusal retires inference, not the OAuth grant. Block the
  // saved mapping until both the channel and its catalog are verified again.
  private rejectGateway(current: AuthorizedAccount) {
    const { subject, bindingId, grantId } = current.account
    current.needsValidation = true
    current.needsCatalog = true
    current.catalog = { kind: 'echoflowsihub-app-oauth', subject, bindingId, grantId, models: [] }
    current.route.abort()
  }

  private remember(account: Account, gateway: Gateway, catalog?: EchoFlowSiHubSource) {
    const cached = this.cached
    const file = accountPath()
    if (cached?.file === file && !cached.route.signal.aborted && isDeepStrictEqual(cached.account, account) &&
        cached.gateway.token === gateway.token && cached.gateway.protocol === gateway.protocol) {
      cached.needsValidation = false
      return cached
    }
    // Keep known removals in force for the picker across rotation. Inference
    // still needs a fresh listing before using the replacement credential.
    const previous = cached?.file === file && sameSiHubGrant(cached.account, account) &&
      isDeepStrictEqual(cached.account.verifiedModels, account.verifiedModels) &&
      (cached.account.scope ?? legacyScope) === (account.scope ?? legacyScope) ? cached.catalog : undefined
    this.clearGateway()
    const current: AuthorizedAccount = {
      file, account, gateway, catalog: catalog ?? previous,
      needsCatalog: !catalog && (account.scope === ECHOFLOWSIHUB_APP.scope || !!previous || !!account.verifiedModels),
      requested: 0, published: 0, route: new AbortController(),
    }
    this.cached = current
    return current
  }

  private invalidateAccountRequests() {
    this.generation.abort(new EchoFlowSiHubError('invalid_grant'))
    this.generation = new AbortController()
    this.refreshing = undefined
    this.clearGateway()
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.writes.then(work)
    this.writes = result.then(() => {}, () => {})
    return result
  }

  async start(browser = false, request?: AbortSignal) {
    if (request?.aborted) throw new EchoFlowSiHubError('cancelled')
    const { redirectUri } = ECHOFLOWSIHUB_OAUTH
    const override = process.env.ECHOFLOWSIHUB_OAUTH_REDIRECT_URI
    if (override !== undefined && override !== redirectUri) throw new EchoFlowSiHubError('invalid_redirect_uri')
    const cleanup = this.cancel()
    const state = oauth.generateRandomState()
    const verifier = oauth.generateRandomCodeVerifier()
    const timer = setTimeout(() => this.cancel(state), sessionLifetime)
    timer.unref?.()
    const session: Session = {
      // Keep the version local. A later read of the same subject and binding
      // may already belong to a second sign-in from another window.
      grantId: crypto.randomUUID(), state, verifier, timer, abort: new AbortController(),
      expiresAt: Date.now() + sessionLifetime, exchanging: false, browser,
    }
    this.session = session
    // Until start returns, the client has no state with which to cancel.
    const disconnected = () => { void this.cancel(state) }
    request?.addEventListener('abort', disconnected, { once: true })
    try {
      await cleanup
      this.assertCurrent(session)
      // A cancelled login may still be rolling back its provider or validating
      // its grant. Pin this handoff only after those writes have settled.
      session.previous = await this.serialize(() => withAccountLock(async saved => accountBinding(saved)))
        .catch(() => undefined)
      this.assertCurrent(session)
      const codeChallenge = await oauth.calculatePKCECodeChallenge(verifier)
      const start = await broker('start', { state, codeChallenge }, session.abort.signal)
      this.assertCurrent(session)
      session.ticket = z.object({ ticket: z.string().min(1).max(256) }).parse(start).ticket
      const url = new URL(ECHOFLOWSIHUB_OAUTH.authorization_endpoint)
      url.search = new URLSearchParams({
        ...client, response_type: 'code', redirect_uri: redirectUri, state,
        scope: ECHOFLOWSIHUB_OAUTH.scope, code_challenge_method: 'S256', code_challenge: codeChallenge,
      }).toString()
      return { authorizeUrl: url.href, redirectUri, state, expiresAt: session.expiresAt, ...(browser && { grantId: session.grantId }) }
    } catch (error) {
      const cancelled = session.abort.signal.aborted
      await this.cancel(state)
      if (cancelled) throw new EchoFlowSiHubError('cancelled')
      if (error instanceof EchoFlowSiHubError) throw error
      throw new EchoFlowSiHubError('unavailable')
    } finally {
      request?.removeEventListener('abort', disconnected)
    }
  }

  async cancel(state?: string) {
    const session = this.session
    if (!session || (state !== undefined && state !== session.state)) return
    this.session = undefined
    clearTimeout(session.timer)
    session.abort.abort()
    if (session.pendingSync) {
      const { grant } = session.pendingSync
      session.pendingSync = undefined
      await this.revokeUnused(grant.refreshToken)
    }
  }

  private async revokeUnused(refreshToken: string) {
    await this.serialize(() => withAccountLock(async saved => {
      if (saved?.refreshToken !== refreshToken) await revoke(refreshToken)
    })).catch(() => {})
  }

  private assertCurrent(session: Session) {
    if (session !== this.session || Date.now() >= session.expiresAt) throw new EchoFlowSiHubError('cancelled')
  }

  async complete(callback: string, configure: (source: EchoFlowSiHubSource, main: string, signal: AbortSignal) => Promise<void>) {
    const session = this.session
    if (!session || session.exchanging || (!session.ticket && !session.pendingSync)) throw new EchoFlowSiHubError('invalid_callback')
    const url = new URL(callback)
    if (url.origin + url.pathname !== ECHOFLOWSIHUB_OAUTH.redirectUri ||
        url.username || url.password || url.hash ||
        (session.pendingSync && session.pendingSync.callback !== url.href) ||
        url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== session.state) {
      throw new EchoFlowSiHubError('invalid_callback')
    }
    const now = Date.now()
    if (now >= session.expiresAt) {
      await this.cancel(session.state)
      throw new EchoFlowSiHubError('cancelled')
    }
    // An early click keeps the exact callback and its original deadline. Only
    // an explicit retry after the wait can take ownership of the grant.
    const pending = session.pendingSync
    if (pending?.retryAt !== undefined && now < pending.retryAt) return 'syncFailed'
    session.exchanging = true
    const signal = session.abort.signal
    // Only the in-flight operation or the idle session owns the grant. This
    // keeps cancellation and failure from revoking the same grant twice.
    session.pendingSync = undefined
    let refreshToRevoke = pending?.grant.refreshToken
    try {
      let grant = pending?.grant
      if (!grant) {
        const proof = { state: session.state, verifier: session.verifier, ticket: session.ticket! }
        const params = oauth.validateAuthResponse(ECHOFLOWSIHUB_OAUTH, client, url, session.state)
        const code = params.get('code')
        if (params.getAll('code').length !== 1 || !code) throw new EchoFlowSiHubError('invalid_callback')
        const response = tokenSchema.parse(await broker('token', { code, ...proof }, signal))
        session.ticket = undefined
        session.verifier = ''
        refreshToRevoke = response.refresh_token
        grant = tokens(response)
        // A retry never extends the original handoff or the access token.
        if (grant.expiresAt < session.expiresAt) {
          this.assertCurrent(session)
          session.expiresAt = grant.expiresAt
          clearTimeout(session.timer)
          session.timer = setTimeout(() => this.cancel(session.state), session.expiresAt - Date.now())
          session.timer.unref?.()
        }
      }
      this.assertCurrent(session)
      let me = pending?.me
      let gateway = pending?.gateway
      let models: EchoFlowSiHubSource['models']
      try {
        me ??= await profile(grant.accessToken, signal)
        this.assertCurrent(session)
        gateway ??= await resolveGateway(grant, me, signal)
        this.assertCurrent(session)
        models = await modelCatalog(gateway, signal)
      } catch (error) {
        if (!session.browser || !(error instanceof TemporaryResourceError)) throw error
        this.assertCurrent(session)
        session.pendingSync = { callback: url.href, grant, me, gateway, retryAt: callbackRetryAt(error) }
        session.exchanging = false
        return 'syncFailed'
      }
      this.assertCurrent(session)
      const main = models.find(model => model.id === gateway.defaultModel) ?? models[0]
      if (!main) throw new EchoFlowSiHubError('no_models')
      // A peer CLI cannot observe in-memory revocation. Token refresh keeps this ID.
      const { grantId } = session
      const source: EchoFlowSiHubSource = {
        kind: 'echoflowsihub-app-oauth', subject: me.sub, bindingId: me.binding.id, grantId, models,
      }
      await this.serialize(() => withAccountLock(async (previous, raw) => {
        this.assertCurrent(session)
        if (session.previous === undefined || !sameSiHubGrant(session.previous, previous)) throw siHubGrantChanged()
        const account: Account = {
          ...(previous?.subject === me.sub ? previous : {}),
          schemaVersion: 1, issuer, clientId: client.client_id, subject: me.sub, bindingId: me.binding.id,
          grantId, name: me.name, ...grant, pendingValidation: false,
        }
        if (account.name === undefined) delete account.name
        delete account.verifiedModels
        await writeAccount(account)
        try {
          this.assertCurrent(session)
          await configure(source, main.id, signal)
        } catch (error) {
          if (isDeepStrictEqual(await readAccount(), account)) {
            if (raw !== undefined) await replaceLockedFile(accountPath(), raw)
            else await writeAccount(null)
          }
          throw error
        }
        this.invalidateAccountRequests()
        this.remember(account, gateway, source)
      }))
    } catch (error) {
      if (refreshToRevoke) await this.revokeUnused(refreshToRevoke)
      if (signal.aborted || (error instanceof oauth.AuthorizationResponseError && error.error === 'access_denied')) {
        throw new EchoFlowSiHubError('cancelled')
      }
      if (error instanceof MalformedResourceError) throw new EchoFlowSiHubError('invalid_grant')
      if (error instanceof EchoFlowSiHubError || error instanceof ApiError) throw error
      throw new EchoFlowSiHubError('unavailable')
    } finally {
      if (session.exchanging) await this.cancel(session.state)
    }
  }

  private async refreshOrValidate(binding: AccountBinding | undefined, checkProfile: boolean, expected?: Account): Promise<AuthorizedAccount | null> {
    let account: Account | null = null
    try {
      const saved = await loadAccount(binding, expected)
      if (saved === undefined) return null
      account = saved
      if (!account) {
        this.clearGateway()
        return null
      }
      const { accessToken, subject, bindingId } = account
      const cached = this.cached
      const matches = cached?.file === accountPath() && isDeepStrictEqual(cached.account, account)
      if (!matches) cached?.route.abort()
      if (!checkProfile && !account.pendingValidation && !cached?.needsValidation) {
        if (matches && !cached.route.signal.aborted) return cached
        // Existing direct grants already contain the gateway credential.
        if ((account.scope ?? legacyScope) === legacyScope) return this.remember(account, { token: accessToken })
      }
      const me = await profile(accessToken)
      if (subject !== me.sub || bindingId !== me.binding.id) throw new EchoFlowSiHubError('invalid_grant')
      const gateway = await resolveGateway(account, me)
      const validated = await commitValidation(account, { pendingValidation: false, name: me.name })
      if (validated) return this.remember(validated, gateway)
      this.clearGateway()
      return null
    } catch (error) {
      // A transient failure requires revalidation, but cannot restore a retired model.
      if (this.cached) this.cached.needsValidation = true
      if (error instanceof TemporaryResourceError || (error instanceof EchoFlowSiHubError && error.code === 'not_configured')) throw error
      if (error instanceof EchoFlowSiHubError && error.code === 'invalid_grant') {
        this.clearGateway()
        if (account) await commitValidation(account, null)
        return null
      }
      // Legacy grants use their persisted bearer directly, even after restart.
      if (account && error instanceof MalformedResourceError && !account.pendingValidation && (account.scope ?? legacyScope) === legacyScope) {
        await commitValidation(account, { pendingValidation: true })
      }
      throw new EchoFlowSiHubError('unavailable')
    }
  }

  private async current(binding?: AccountBinding, checkProfile = false, expectedRoute?: AbortSignal, rejectRoute = false) {
    const generation = this.generation
    // A plain cache read cannot satisfy a request to check revocation at /me.
    if (rejectRoute || !this.refreshing || !sameSiHubGrant(binding, this.refreshing.binding) ||
        this.refreshing.expectedRoute !== expectedRoute || (checkProfile && !this.refreshing.checkProfile)) {
      // A status check queued behind a login still belongs to the old grant.
      const result = this.serialize(async () => {
        if (generation.signal.aborted) return null
        if (expectedRoute) {
          if (!this.cached || expectedRoute.aborted || expectedRoute !== this.cached.route.signal) return null
          if (rejectRoute) this.rejectGateway(this.cached)
        }
        return this.refreshOrValidate(binding, checkProfile, expectedRoute ? this.cached?.account : undefined)
      }).finally(() => {
        if (this.refreshing?.result === result) this.refreshing = undefined
      })
      this.refreshing = { binding, checkProfile, expectedRoute, result }
    }
    const account = await this.refreshing.result
    return generation === this.generation ? account : null
  }

  async accessToken(source: EchoFlowSiHubSource) {
    const current = await this.current(source)
    return current && !current.route.signal.aborted ? current.gateway.token : null
  }

  // The picker may offer replacements before a new provider configuration is
  // saved. Cache the startup snapshot once per source while it enumerates IDs.
  selectionModels(source: EchoFlowSiHubSource, { verifyGrant = false } = {}): Readonly<EchoFlowSiHubSource['models']> {
    const file = accountPath()
    const current = this.cached
    if (verifyGrant) {
      // A peer can retire a model without editing the provider or changing the
      // grant ID. Read the published restriction once per status check or send.
      const saved = publishedAccount()
      if (!saved || !sameSiHubGrant(saved, source)) throw siHubGrantChanged()
      if (current?.file !== file || current.needsCatalog || !isDeepStrictEqual(current.account, saved)) {
        // A rejected gateway's empty placeholder is not a verified empty list.
        return saved.verifiedModels ?? source.models
      }
    }
    if (current?.file === file && sameSiHubGrant(current.account, source)) {
      return current.catalog?.models ?? current.account.verifiedModels ?? source.models
    }
    if (this.coldCatalog?.file === file && this.coldCatalog.source === source) return this.coldCatalog.models
    const saved = publishedAccount()
    const compatible = sameSiHubGrant(saved, source) || (!saved && !source.grantId)
    const models = compatible ? saved?.verifiedModels ?? source.models : []
    this.coldCatalog = { file, source, models }
    return models
  }

  // A verified listing can narrow the saved set and change protocols, but
  // only an explicit provider update can add a new selectable ID.
  modelFormat(source: EchoFlowSiHubSource, id: string, options?: { verifyGrant: boolean }) {
    if (!resolveEchoFlowSiHubFormat(source, id)) return
    return resolveEchoFlowSiHubFormat({ kind: source.kind, models: this.selectionModels(source, options) }, id)
  }

  // WS preflight must not refresh tokens or contact the gateway.
  canRunModel(source: EchoFlowSiHubSource, id: string): boolean {
    try {
      return !!this.modelFormat(source, id, { verifyGrant: true })
    } catch (error) {
      if (error instanceof ApiError) return false
      throw error
    }
  }

  private async refreshCatalog(
    current: AuthorizedAccount,
    signal: AbortSignal,
    { save, provider }: { save?: SaveCatalog; provider?: EchoFlowSiHubSource },
  ) {
    if (current.route.signal.aborted || current !== this.cached) throw new EchoFlowSiHubError('invalid_grant')
    const request = ++current.requested
    // Publish a refusal in the same order as successful reads. A late
    // response must never retire a newer route or revive a rejected one.
    const models = await modelCatalog(current.gateway, signal).catch(error => {
      if (error instanceof EchoFlowSiHubError && error.code === 'invalid_grant') return null
      throw error
    })
    const { subject, bindingId, grantId } = current.account
    return this.serialize(() => withAccountLock(async saved => {
      signal.throwIfAborted()
      if (current !== this.cached || current.file !== accountPath() || !isDeepStrictEqual(saved, current.account)) {
        throw new EchoFlowSiHubError('invalid_grant')
      }
      if (request < current.published || current.route.signal.aborted) throw new EchoFlowSiHubError('cancelled')
      current.published = request
      if (!models) {
        this.rejectGateway(current)
        throw new EchoFlowSiHubError('invalid_grant')
      }
      // After a 401, the empty cache blocks inference but cannot establish
      // whether the first verified listing removed any previously saved IDs.
      const verified = current.needsCatalog ? undefined : current.catalog
      current.needsCatalog = false
      const source: EchoFlowSiHubSource = {
        kind: 'echoflowsihub-app-oauth', subject, bindingId, ...(grantId && { grantId }), models,
      }
      const previous = provider ?? verified
      const changed = !isDeepStrictEqual(verified, source)
      if (changed) {
        current.route.abort()
        current.route = new AbortController()
        current.catalog = source
      }
      // A cold listing has no provider snapshot to compare against. When a
      // snapshot exists, persist only if a known ID disappeared or a previous
      // restriction needs updating. A successful provider write covers the rest.
      const available = new Set(models.map(model => model.id))
      if (current.account.verifiedModels || (!save && (!previous || previous.models.some(model => !available.has(model.id))))) {
        await rememberVerifiedModels(current, models, signal)
      }
      try {
        await save?.(source, signal)
      } catch (error) {
        if (changed && error instanceof EchoFlowSiHubError && error.code === 'model_unavailable') {
          await rememberVerifiedModels(current, models, signal)
        }
        throw error
      }
      return models
    }))
  }

  async resolveInference(source: EchoFlowSiHubSource, modelId: string) {
    if (!resolveEchoFlowSiHubFormat(source, modelId)) throw new EchoFlowSiHubError('model_unavailable')
    const current = await this.current(source)
    if (!current) return null
    // A channel recovered after restart or rotation has no trusted in-memory
    // listing yet. Concurrent turns share this read. Pre-channel grants used
    // the stored model mapping and never required a channel lookup.
    if (current.needsCatalog) {
      current.loading ??= this.refreshCatalog(current, this.generation.signal, { provider: source }).finally(() => {
        current.loading = undefined
      })
      await current.loading
    }
    if (this.cached !== current || current.needsValidation) return null
    const format = this.modelFormat(source, modelId)
    if (!format) throw new EchoFlowSiHubError('model_unavailable')
    return { token: current.gateway.token, format, signal: current.route.signal }
  }

  async syncModels(subject: string, bindingId: string, request: AbortSignal,
    save?: SaveCatalog, expectedGrantId?: string | null) {
    const signal = AbortSignal.any([request, this.generation.signal])
    signal.throwIfAborted()
    const grantId = expectedGrantId === undefined ? (await this.requestBinding())?.grantId : expectedGrantId ?? undefined
    const binding = { subject, bindingId, grantId }
    try {
      const current = await this.current(binding, true)
      if (!current) throw new EchoFlowSiHubError('invalid_grant')
      signal.throwIfAborted()
      return await this.refreshCatalog(current, signal, { save })
    } catch (error) {
      if (!request.aborted && !sameSiHubGrant(binding, await readBinding())) throw siHubGrantChanged()
      throw error
    }
  }

  async status(expectedRoute?: AbortSignal, upstreamStatus?: number) {
    const generation = this.generation
    const binding = expectedRoute ? this.cached?.account : await readBinding()
    if (!binding || generation !== this.generation) return { loggedIn: false } as const
    let account: Account | undefined
    try {
      account = (await this.current(binding, true, expectedRoute, upstreamStatus === 401))?.account
    } catch (error) {
      if (!expectedRoute && !sameSiHubGrant(binding, await readBinding())) throw siHubGrantChanged()
      throw error
    }
    if (!account) {
      if (!expectedRoute) {
        const saved = await readBinding()
        if (saved && !sameSiHubGrant(binding, saved)) throw siHubGrantChanged()
      }
      return { loggedIn: false } as const
    }
    const { subject, bindingId, grantId, name, expiresAt } = account
    return { loggedIn: true, subject, bindingId, ...(grantId && { grantId }), name, expiresAt } as const
  }

  async logout(expected?: AccountBinding | null, onLogout?: () => void) {
    const target = expected === undefined ? readBinding() : expected
    let cleanup: Promise<void> | undefined
    if (expected === undefined) {
      // An unconditional local logout also interrupts a rotation in progress.
      cleanup = this.cancel()
      this.invalidateAccountRequests()
    }
    const result = await this.serialize(() => withAccountLock(async saved => {
      if (!sameSiHubGrant(await target, saved)) throw siHubGrantChanged()
      if (saved) await writeAccount(null)
      cleanup ??= this.cancel()
      this.invalidateAccountRequests()
      onLogout?.()
      if (!saved) return { revoked: true }
      return revoke(saved.refreshToken).then(() => ({ revoked: true }), () => ({ revoked: false }))
    }))
    await cleanup
    return result
  }
}

export const echoFlowSiHubOAuthService = new EchoFlowSiHubOAuthService()
