import axios from 'axios'
import * as oauth from 'oauth4webapi'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { z } from 'zod'
import { PRODUCT_IDENTITY } from '../../utils/productIdentity.generated.js'
import { getAxiosProxyOptions } from '../../utils/proxy.js'
import { EchoFlowSiHubModelSchema, type EchoFlowSiHubSource } from '../types/provider.js'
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
  name: z.string().optional(),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().positive(),
  // Pre-channel grants used the OAuth bearer directly. Migrate on the next write.
  scope: z.enum([legacyScope, ECHOFLOWSIHUB_APP.scope]).optional(),
  pendingValidation: z.boolean().optional(),
}).passthrough()
type Account = z.infer<typeof accountSchema>
type Gateway = {
  token: string
  protocol?: EchoFlowSiHubSource['models'][number]['protocol']
  defaultModel?: string
}
type AuthorizedAccount = { account: Account; gateway: Gateway }
type PendingSync = {
  grant: ReturnType<typeof tokens>
  me: Awaited<ReturnType<typeof profile>>
  gateway?: Gateway
}
type Session = {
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
  constructor(readonly code: 'not_configured' | 'invalid_redirect_uri' | 'invalid_callback' | 'cancelled' | 'invalid_grant' | 'invalid_catalog' | 'model_unavailable' | 'unavailable') {
    super('EchoFlow SiHub ' + code)
  }
}

class TemporaryResourceError extends EchoFlowSiHubError {
  constructor() { super('unavailable') }
}

function accountPath() {
  return path.join(getEchoFlowInternalDir(getEchoFlowConfigDir()), 'echoflowsihub-app-oauth.json')
}

async function readAccount(): Promise<Account | null> {
  try {
    return accountSchema.parse(JSON.parse(await fs.readFile(accountPath(), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new EchoFlowSiHubError('unavailable')
  }
}

async function writeAccount(account: Account | null) {
  const file = accountPath()
  if (!account) return fs.rm(file, { force: true })
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp.' + randomUUID()
  try {
    await fs.writeFile(tmp, JSON.stringify(account) + '\n', { mode: 0o600, flag: 'wx' })
    await fs.rename(tmp, file)
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {})
  }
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

const revoked = new Set(['invalid_grant', 'invalid_token', 'binding_disabled', 'app_disabled', 'insufficient_scope'])

async function resource(endpoint: '/api/v1/app-oauth/me' | '/api/v1/app-oauth/channel' | '/v1/models', bearer: string, signal?: AbortSignal) {
  const response = await axios.get(issuer + endpoint, {
    headers: { Authorization: 'Bearer ' + bearer },
    signal, timeout, maxRedirects: 0, validateStatus: () => true,
    ...getAxiosProxyOptions(getNetworkProxyUrl(await loadNetworkSettings())),
  }).catch(error => {
    if (signal?.aborted || axios.isCancel(error)) throw new EchoFlowSiHubError('cancelled')
    throw new TemporaryResourceError()
  })
  if (response.status === 401 || revoked.has(response.data?.reason ?? response.data?.error ?? response.data?.message)) {
    throw new EchoFlowSiHubError('invalid_grant')
  }
  if ([408, 425, 429].includes(response.status) || response.status >= 500) throw new TemporaryResourceError()
  if (response.status !== 200) throw new EchoFlowSiHubError('unavailable')
  return response.data
}

async function profile(accessToken: string, signal?: AbortSignal) {
  const body = await resource('/api/v1/app-oauth/me', accessToken, signal)
  if (body?.code !== undefined && body.code !== 0) throw new EchoFlowSiHubError('unavailable')
  const parsed = profileSchema.safeParse(body?.data ?? body)
  if (!parsed.success) throw new EchoFlowSiHubError('invalid_grant')
  return parsed.data
}

async function resolveGateway(grant: Pick<Account, 'accessToken' | 'scope'>, me: z.infer<typeof profileSchema>, signal?: AbortSignal): Promise<Gateway> {
  if ((grant.scope ?? legacyScope) === legacyScope) return { token: grant.accessToken, defaultModel: me.default_model }
  const body = await resource('/api/v1/app-oauth/channel', grant.accessToken, signal)
  if (body?.code !== undefined && body.code !== 0) throw new EchoFlowSiHubError('unavailable')
  const parsed = channelSchema.safeParse(body?.data ?? body)
  if (!parsed.success || parsed.data.group_id !== me.binding.group_id ||
      (me.binding.key_last4 && !parsed.data.api_key.endsWith(me.binding.key_last4))) {
    throw new EchoFlowSiHubError('invalid_grant')
  }
  return { token: parsed.data.api_key, protocol: me.protocol, defaultModel: parsed.data.default_model || me.default_model }
}

async function modelCatalog(gateway: Gateway, signal?: AbortSignal, allowEmpty = false) {
  const catalog = await resource('/v1/models', gateway.token, signal)
  // Ordinary channel listings may omit the per-model protocol.
  const modelSchema = gateway.protocol
    ? EchoFlowSiHubModelSchema.extend({ protocol: EchoFlowSiHubModelSchema.shape.protocol.default(gateway.protocol) })
    : EchoFlowSiHubModelSchema
  const parsed = z.array(modelSchema).safeParse(catalog?.data)
  if (!parsed.success || (!allowEmpty && !parsed.data.length)) throw new EchoFlowSiHubError('invalid_catalog')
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
  private refreshing?: { checkProfile: boolean; result: Promise<AuthorizedAccount | null> }
  // Never persist the long-lived channel key. Reacquire it after restart or rotation.
  private cachedGateway?: { accessToken: string; subject: string; bindingId: string; gateway: Gateway }
  private generation = new AbortController()

  private invalidateAccountRequests() {
    this.generation.abort(new EchoFlowSiHubError('invalid_grant'))
    this.generation = new AbortController()
    this.refreshing = undefined
    this.cachedGateway = undefined
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.writes.then(work)
    this.writes = result.then(() => {}, () => {})
    return result
  }

  async start(browser = false) {
    const { redirectUri } = ECHOFLOWSIHUB_OAUTH
    const override = process.env.ECHOFLOWSIHUB_OAUTH_REDIRECT_URI
    if (override !== undefined && override !== redirectUri) throw new EchoFlowSiHubError('invalid_redirect_uri')
    const cleanup = this.cancel()
    const state = oauth.generateRandomState()
    const verifier = oauth.generateRandomCodeVerifier()
    const timer = setTimeout(() => this.cancel(state), sessionLifetime)
    timer.unref?.()
    const session: Session = {
      state, verifier, timer, abort: new AbortController(),
      expiresAt: Date.now() + sessionLifetime, exchanging: false, browser,
    }
    this.session = session
    try {
      await cleanup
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
      return { authorizeUrl: url.href, redirectUri, state, expiresAt: session.expiresAt }
    } catch (error) {
      const cancelled = session.abort.signal.aborted
      await this.cancel(state)
      if (cancelled) throw new EchoFlowSiHubError('cancelled')
      if (error instanceof EchoFlowSiHubError) throw error
      throw new EchoFlowSiHubError('unavailable')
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
    const saved = await this.serialize(readAccount).catch(() => null)
    if (saved?.refreshToken !== refreshToken) await revoke(refreshToken).catch(() => {})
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
        url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== session.state) {
      throw new EchoFlowSiHubError('invalid_callback')
    }
    if (Date.now() >= session.expiresAt) {
      await this.cancel(session.state)
      throw new EchoFlowSiHubError('cancelled')
    }
    session.exchanging = true
    const signal = session.abort.signal
    // Only the in-flight operation or the idle session owns the grant. This
    // keeps cancellation and failure from revoking the same grant twice.
    const pending = session.pendingSync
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
      }
      this.assertCurrent(session)
      const me = pending?.me ?? await profile(grant.accessToken, signal)
      this.assertCurrent(session)
      let gateway = pending?.gateway
      let models: EchoFlowSiHubSource['models']
      try {
        gateway ??= await resolveGateway(grant, me, signal)
        this.assertCurrent(session)
        models = await modelCatalog(gateway, signal)
      } catch (error) {
        if (!session.browser || !(error instanceof TemporaryResourceError)) throw error
        this.assertCurrent(session)
        // A retry never extends the original handoff or the access token.
        if (grant.expiresAt < session.expiresAt) {
          session.expiresAt = grant.expiresAt
          clearTimeout(session.timer)
          session.timer = setTimeout(() => this.cancel(session.state), session.expiresAt - Date.now())
          session.timer.unref?.()
          this.assertCurrent(session)
        }
        session.pendingSync = { grant, me, gateway }
        session.exchanging = false
        return 'syncFailed'
      }
      const main = models.find(model => model.id === gateway.defaultModel) ?? models[0]!
      const source: EchoFlowSiHubSource = {
        kind: 'echoflowsihub-app-oauth', subject: me.sub, bindingId: me.binding.id, models,
      }
      await this.serialize(async () => {
        const previous = await readAccount()
        this.assertCurrent(session)
        await writeAccount({
          ...(previous?.subject === me.sub ? previous : {}),
          schemaVersion: 1, issuer, clientId: client.client_id, subject: me.sub, bindingId: me.binding.id,
          name: me.name, ...grant, pendingValidation: false,
        })
        try {
          this.assertCurrent(session)
          await configure(source, main.id, signal)
        } catch (error) {
          await writeAccount(previous)
          throw error
        }
        this.invalidateAccountRequests()
        this.cachedGateway = { accessToken: grant.accessToken, subject: me.sub, bindingId: me.binding.id, gateway }
      })
    } catch (error) {
      if (refreshToRevoke) await this.revokeUnused(refreshToRevoke)
      if (signal.aborted || (error instanceof oauth.AuthorizationResponseError && error.error === 'access_denied')) {
        throw new EchoFlowSiHubError('cancelled')
      }
      if (error instanceof EchoFlowSiHubError) throw error
      throw new EchoFlowSiHubError('unavailable')
    } finally {
      if (session.exchanging) await this.cancel(session.state)
    }
  }

  private async refreshOrValidate(checkProfile: boolean): Promise<AuthorizedAccount | null> {
    let account = await readAccount()
    if (!account) {
      this.cachedGateway = undefined
      return null
    }
    try {
      if (account.expiresAt <= Date.now() + 30_000) {
        const refreshed = tokenSchema.parse(await broker('refresh', { refreshToken: account.refreshToken }))
        // Refresh rotates both tokens. Persist that rotation before /me so a
        // transient outage retries validation without replaying the old grant.
        account = { ...account, ...tokens(refreshed, account), pendingValidation: true }
        await writeAccount(account)
      }
      const { accessToken, subject, bindingId } = account
      if (!checkProfile && !account.pendingValidation) {
        // Existing direct grants already contain the gateway credential.
        if ((account.scope ?? legacyScope) === legacyScope) return { account, gateway: { token: accessToken } }
        const cached = this.cachedGateway
        if (cached?.accessToken === accessToken && cached.subject === subject && cached.bindingId === bindingId) {
          return { account, gateway: cached.gateway }
        }
      }
      const me = await profile(accessToken)
      if (subject !== me.sub || bindingId !== me.binding.id) throw new EchoFlowSiHubError('invalid_grant')
      const gateway = await resolveGateway(account, me)
      if (account.pendingValidation) {
        account = { ...account, name: me.name, pendingValidation: false }
        await writeAccount(account)
      }
      this.cachedGateway = { accessToken, subject, bindingId, gateway }
      return { account, gateway }
    } catch (error) {
      if (error instanceof EchoFlowSiHubError && error.code === 'not_configured') throw error
      if (error instanceof EchoFlowSiHubError && error.code === 'invalid_grant') {
        this.cachedGateway = undefined
        await writeAccount(null)
        return null
      }
      throw new EchoFlowSiHubError('unavailable')
    }
  }

  private async current(checkProfile = false) {
    const generation = this.generation
    // A plain cache read cannot satisfy a request to check revocation at /me.
    if (!this.refreshing || (checkProfile && !this.refreshing.checkProfile)) {
      const result = this.serialize(() => this.refreshOrValidate(checkProfile)).finally(() => {
        if (this.refreshing?.result === result) this.refreshing = undefined
      })
      this.refreshing = { checkProfile, result }
    }
    const account = await this.refreshing.result
    return generation === this.generation ? account : null
  }

  async accessToken(source: EchoFlowSiHubSource) {
    const current = await this.current()
    if (!current || current.account.subject !== source.subject || current.account.bindingId !== source.bindingId) return null
    return current.gateway.token
  }

  async syncModels(subject: string, bindingId: string, request: AbortSignal,
    save?: (source: EchoFlowSiHubSource, signal: AbortSignal) => Promise<void>) {
    const signal = AbortSignal.any([request, this.generation.signal])
    const current = await this.current(true)
    if (!current || current.account.subject !== subject || current.account.bindingId !== bindingId) throw new EchoFlowSiHubError('invalid_grant')
    const models = await modelCatalog(current.gateway, signal, !!save)
    return this.serialize(async () => {
      const saved = await readAccount()
      signal.throwIfAborted()
      if (saved?.subject !== subject || saved.bindingId !== bindingId) {
        throw new EchoFlowSiHubError('invalid_grant')
      }
      await save?.({ kind: 'echoflowsihub-app-oauth', subject, bindingId, models }, signal)
      return models
    })
  }

  async status() {
    const account = (await this.current(true))?.account
    return account ? { loggedIn: true, subject: account.subject, bindingId: account.bindingId, name: account.name, expiresAt: account.expiresAt } : { loggedIn: false }
  }

  async logout() {
    const cleanup = this.cancel()
    this.invalidateAccountRequests()
    const account = await this.serialize(async () => {
      this.cachedGateway = undefined
      const saved = await readAccount()
      if (saved) await writeAccount(null)
      return saved
    })
    await cleanup
    if (!account) return { revoked: true }
    return revoke(account.refreshToken).then(() => ({ revoked: true }), () => ({ revoked: false }))
  }
}

export const echoFlowSiHubOAuthService = new EchoFlowSiHubOAuthService()
