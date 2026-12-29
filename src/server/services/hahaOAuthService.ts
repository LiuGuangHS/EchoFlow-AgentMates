/**
 * HahaOAuthService — 桌面端自管 Claude OAuth token
 *
 * 为什么存在: macOS Keychain ACL 在 .app 被打上 quarantine 属性后
 * 对无 UI sidecar 静默拒绝,导致 CLI 读不到 OAuth token → 403。
 * 这个 service 把 token 存到 haha 自己的目录,并通过 env 注入给 CLI。
 *
 * 复用 src/services/oauth/{crypto,client}.ts 里的 PKCE + token exchange 逻辑,
 * 不复制粘贴 —— 保证跟 CLI 走同一套协议实现。
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import * as fs from 'fs/promises'
import { getEchoFlowInternalDir } from '../../utils/echoFlowConfigRoot.js'
import { getErrnoCode } from '../../utils/errors.js'
import { lock, withLease } from '../../utils/lockfile.js'
import { isProviderManagedEnvVar } from '../../utils/managedEnvConstants.js'
import { withTimeout } from '../../utils/sleep.js'
import * as path from 'path'
import { logTokenRefreshFailure } from './oauthRefreshLog.js'
import {
  generateCodeVerifier,
  generateCodeChallenge,
  generateState,
} from '../../services/oauth/crypto.js'
import axios from 'axios'
import {
  buildAuthUrl,
  exchangeCodeForTokens,
  fetchProfileInfo,
  formatOAuthTokens,
  refreshOAuthToken,
  isOAuthTokenExpired,
  shouldUseClaudeAIAuth,
} from '../../services/oauth/client.js'
import {
  type OAuthLoginProfile,
  type OAuthTokenExchangeResponse,
  parseStoredOAuthTokens,
  sameOAuthGrant,
  type StoredOAuthTokens,
} from '../../services/oauth/types.js'
import { CLAUDE_AI_PROFILE_SCOPE, getOauthConfig } from '../../constants/oauth.js'
import { getOauthProfileFromOauthToken } from '../../services/oauth/getOauthProfile.js'
import { getNoProxy, shouldBypassProxy } from '../../utils/proxy.js'
import { getNetworkProxyUrl, loadNetworkSettings, mergeLoopbackNoProxy } from './networkSettings.js'

export type { StoredOAuthTokens }

export type OAuthSession = {
  state: string
  codeVerifier: string
  authorizeUrl: string
  serverPort: number
  createdAt: number
}

type RefreshFn = typeof refreshOAuthToken
type ExchangeFn = typeof exchangeCodeForTokens
type FetchProfileFn = (
  ...args: Parameters<typeof fetchProfileInfo>
) => Promise<OAuthLoginProfile>

type FetchAccountUuidFn = (
  accessToken: string,
  opts?: { proxyUrl?: string | null },
) => Promise<string | null>

const SESSION_TTL_MS = 5 * 60 * 1000
const ACCOUNT_UUID_LOOKUP_TIMEOUT_MS = 3_000
const ACCOUNT_UUID_RETRY_BACKOFF_MS = 60_000

async function fetchAccountUuid(
  accessToken: string,
  opts: { proxyUrl?: string | null } = {},
): Promise<string | null> {
  const profile = await getOauthProfileFromOauthToken(accessToken, opts)
  return profile?.account?.uuid ?? null
}

function usablePeerRotation(tokens: StoredOAuthTokens): StoredOAuthTokens | null {
  if (isOAuthTokenExpired(tokens.expiresAt) || !shouldUseClaudeAIAuth(tokens.scopes)) return null
  return tokens
}

export class HahaOAuthService {
  private sessions = new Map<string, OAuthSession>()
  private tokenRefreshes = new Map<string, Promise<StoredOAuthTokens | null>>()
  private writes = Promise.resolve()
  private generation = 0
  private knownGrant?: {
    // Local to this login and its CLI children. Never serialize it to oauth.json.
    id: string
    accessToken: string
    refreshToken: string | null
    rotatedFrom?: string
    allowPeerRotation?: boolean
  }
  private accountUuid: string | null = null
  private accountUuidGrantId?: string
  private accountUuidRetryAt = 0
  private refreshFn: RefreshFn = refreshOAuthToken
  private exchangeFn: ExchangeFn = exchangeCodeForTokens
  private fetchProfileFn: FetchProfileFn = fetchProfileInfo
  private fetchAccountUuidFn: FetchAccountUuidFn = fetchAccountUuid

  setFetchAccountUuidFn(fn: FetchAccountUuidFn = fetchAccountUuid): void {
    this.fetchAccountUuidFn = fn
    this.forgetAccountUuid()
  }

  private forgetAccountUuid(): void {
    this.accountUuid = null
    this.accountUuidGrantId = undefined
    this.accountUuidRetryAt = 0
  }

  setRefreshFn(fn: RefreshFn): void {
    this.refreshFn = fn
  }

  setExchangeFn(fn: ExchangeFn): void {
    this.exchangeFn = fn
  }

  setFetchProfileFn(fn: FetchProfileFn): void {
    this.fetchProfileFn = fn
  }

  private getOAuthFilePath(): string {
    return path.join(getEchoFlowInternalDir(), 'oauth.json')
  }

  async loadTokens(): Promise<StoredOAuthTokens | null> {
    try {
      const file = this.getOAuthFilePath()
      await this.writes
      const raw = await fs.readFile(file, 'utf-8')
      return parseStoredOAuthTokens(JSON.parse(raw))
    } catch (err) {
      if (err instanceof SyntaxError || getErrnoCode(err) === 'ENOENT') return null
      throw err
    }
  }

  private readStoredTokensSync(file?: string): StoredOAuthTokens | null {
    try {
      const raw = readFileSync(file ?? this.getOAuthFilePath(), 'utf8')
      return parseStoredOAuthTokens(JSON.parse(raw))
    } catch {
      return null
    }
  }

  // Each renewal replaces knownGrant, even when only the refresh token changed.
  // Never let an older asynchronous read undo the newer grant or its UUID cache.
  private currentSnapshot(
    observed: typeof this.knownGrant,
    stored: StoredOAuthTokens | null,
  ): StoredOAuthTokens | null {
    return observed === this.knownGrant ? stored : this.readStoredTokensSync()
  }

  // Keep local writes in call order. Only the synchronous file transaction
  // holds oauth.json.lock, never a network exchange or a queued loadTokens().
  private withTokenLock<T>(update: (file: string) => T): Promise<T> {
    const file = this.getOAuthFilePath()
    const write = this.writes.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true })
      return withLease(onCompromised => lock(file, {
        realpath: false,
        retries: { retries: 10, minTimeout: 25, maxTimeout: 250 },
        onCompromised,
      }), async () => update(file))
    })
    this.writes = write.then(() => {}, () => {})
    return write
  }

  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    const generation = ++this.generation
    this.sessions.clear()
    this.tokenRefreshes.clear()
    await this.withTokenLock(file => {
      const allowPeerRotation = generation === 1 && !existsSync(file)
      this.writeTokens(file, tokens)
      // A later login or logout may already be queued behind this write.
      if (generation !== this.generation) return
      this.knownGrant = {
        id: crypto.randomUUID(),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        allowPeerRotation,
      }
      this.forgetAccountUuid()
    })
  }

  private writeTokens(filePath: string, tokens: StoredOAuthTokens): void {
    const tmp = `${filePath}.tmp.${process.pid}`
    try {
      writeFileSync(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 })
      renameSync(tmp, filePath)
    } finally {
      rmSync(tmp, { force: true })
    }
  }

  async deleteTokens(): Promise<void> {
    this.generation++
    this.knownGrant = undefined
    this.sessions.clear()
    this.tokenRefreshes.clear()
    this.forgetAccountUuid()
    await this.withTokenLock(file => rmSync(file, { force: true }))
  }

  startSession({ serverPort }: { serverPort: number }): OAuthSession {
    this.sessions.clear()
    this.generation++
    this.tokenRefreshes.clear()

    const codeVerifier = generateCodeVerifier()
    const codeChallenge = generateCodeChallenge(codeVerifier)
    const state = generateState()

    const authorizeUrl = buildAuthUrl({
      codeChallenge,
      state,
      port: serverPort,
      isManual: false,
      loginWithClaudeAi: true,
    })

    const session: OAuthSession = {
      state,
      codeVerifier,
      authorizeUrl,
      serverPort,
      createdAt: Date.now(),
    }
    this.sessions.set(state, session)
    return session
  }

  getSession(state: string): OAuthSession | null {
    const s = this.sessions.get(state)
    if (!s) return null
    if (Date.now() - s.createdAt > SESSION_TTL_MS) {
      this.sessions.delete(state)
      return null
    }
    return s
  }

  consumeSession(state: string): OAuthSession | null {
    const s = this.getSession(state)
    if (s) this.sessions.delete(state)
    return s
  }

  async completeSession(
    authorizationCode: string,
    state: string,
  ): Promise<StoredOAuthTokens> {
    const session = this.consumeSession(state)
    if (!session) {
      throw new Error('OAuth session not found or expired')
    }

    const generation = this.generation
    const response = await this.exchangeWithCustomCallback(
      authorizationCode,
      state,
      session.codeVerifier,
      session.serverPort,
    )
    if (generation !== this.generation) throw new Error('OAuth sign-in was cancelled')
    const networkSettings = await loadNetworkSettings()
    const profile = await this.fetchProfileFn(response.access_token, {
      proxyUrl: getNetworkProxyUrl(networkSettings),
    })

    if (generation !== this.generation) throw new Error('OAuth sign-in was cancelled')
    // Keep the desktop file limited to its historical five fields.
    const { accessToken, refreshToken, expiresAt, scopes, subscriptionType } =
      formatOAuthTokens(response, profile)
    const tokens = { accessToken, refreshToken, expiresAt, scopes, subscriptionType }
    await this.saveTokens(tokens)
    return tokens
  }

  /**
   * The same axios request the CLI makes (`exchangeCodeForTokens`), so the wire
   * identity — User-Agent, Accept, body — is the CLI's. Only the proxy comes
   * from the desktop network settings.
   */
  private async exchangeWithCustomCallback(
    code: string,
    state: string,
    verifier: string,
    port: number,
  ): Promise<OAuthTokenExchangeResponse> {
    const networkSettings = await loadNetworkSettings()
    try {
      const configuredProxy = getNetworkProxyUrl(networkSettings)
      const bypass = shouldBypassProxy(getOauthConfig().TOKEN_URL, mergeLoopbackNoProxy(getNoProxy()))
      return await this.exchangeFn(code, state, verifier, port, false, undefined, {
        proxyUrl: bypass ? null : configuredProxy,
      })
    } catch (err) {
      // axios only reports "Request failed with status code N"; the token
      // endpoint's own error body is what makes a failed login diagnosable.
      if (axios.isAxiosError(err) && err.response) {
        const { status, data } = err.response
        const body = typeof data === 'string' ? data : JSON.stringify(data)
        throw new Error(`Token exchange failed (${status}): ${body}`)
      }
      throw err
    }
  }

  async ensureFreshTokens(): Promise<StoredOAuthTokens | null> {
    return this.getFreshTokens()
  }

  async recoverFromUnauthorized(
    failedAccessToken: string,
    grantId?: string,
  ): Promise<StoredOAuthTokens | null> {
    const rejectedToken = failedAccessToken.trim()
    if (!rejectedToken) return null
    const renewed = await this.getFreshTokens(rejectedToken, grantId)
    return renewed?.accessToken === rejectedToken ? null : renewed
  }

  private observeGrant(tokens: StoredOAuthTokens) {
    if (
      !this.knownGrant ||
      this.knownGrant.accessToken !== tokens.accessToken ||
      this.knownGrant.refreshToken !== tokens.refreshToken
    ) {
      // A peer can renew the access token without rotating the refresh token.
      // Two missing refresh tokens cannot establish that continuity.
      const previous = this.knownGrant
      const sameGrant =
        previous !== undefined &&
        tokens.refreshToken !== null &&
        previous.refreshToken === tokens.refreshToken
      if (!sameGrant) this.forgetAccountUuid()
      this.knownGrant = {
        id: sameGrant ? previous.id : crypto.randomUUID(),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        rotatedFrom: sameGrant ? previous.accessToken : undefined,
        allowPeerRotation: !previous && this.generation === 0,
      }
    }
    return this.knownGrant
  }

  private async getFreshTokens(
    rejectedToken?: string,
    grantId?: string,
  ): Promise<StoredOAuthTokens | null> {
    const generation = this.generation
    const observed = this.knownGrant
    const tokens = this.currentSnapshot(observed, await this.loadTokens())
    if (!tokens || generation !== this.generation) return null
    const grant = this.observeGrant(tokens)
    if (grantId && grant.id !== grantId) return null
    if (rejectedToken && tokens.accessToken !== rejectedToken) {
      // A bound child can lag several rotations. Without a grant ID, only
      // accept a peer rotation at startup or a known predecessor.
      if (!grantId && !grant.allowPeerRotation && grant.rotatedFrom !== rejectedToken) return null
      return usablePeerRotation(tokens)
    }

    const pending = this.tokenRefreshes.get(tokens.accessToken)
    if (pending) return pending
    if (!rejectedToken && !isOAuthTokenExpired(tokens.expiresAt)) return tokens
    if (!tokens.refreshToken) return null

    const refresh = this.refreshStoredTokens(tokens, rejectedToken).catch(err => {
      logTokenRefreshFailure('[HahaOAuthService]', err)
      return null
    })
    this.tokenRefreshes.set(tokens.accessToken, refresh)
    try {
      return await refresh
    } finally {
      if (this.tokenRefreshes.get(tokens.accessToken) === refresh) {
        this.tokenRefreshes.delete(tokens.accessToken)
      }
    }
  }

  private async refreshStoredTokens(
    tokens: StoredOAuthTokens,
    rejectedToken?: string,
  ): Promise<StoredOAuthTokens | null> {
    const generation = this.generation
    const grant = this.knownGrant
    if (!grant || grant.accessToken !== tokens.accessToken) return null
    if (!tokens.refreshToken) {
      throw new Error('Claude OAuth refresh token is unavailable')
    }
    const networkSettings = await loadNetworkSettings()
    if (generation !== this.generation) return null
    const refreshed = await this.refreshFn(tokens.refreshToken, {
      scopes: tokens.scopes,
      proxyUrl: getNetworkProxyUrl(networkSettings),
      existingTokens: null,
    })
    if (
      generation !== this.generation ||
      !refreshed.accessToken ||
      (refreshed.accessToken === rejectedToken &&
        (!refreshed.refreshToken || refreshed.refreshToken === tokens.refreshToken)) ||
      !shouldUseClaudeAIAuth(refreshed.scopes)
    ) return null

    return this.withTokenLock(file => {
      if (generation !== this.generation || this.knownGrant?.id !== grant.id) return null
      if (!refreshed.expiresAt || refreshed.expiresAt <= Date.now()) return null
      const current = this.readStoredTokensSync(file)
      if (!current) return null
      if (!sameOAuthGrant(current, tokens)) {
        // A peer may have won the race while our request was in flight.
        if (
          current.refreshToken !== tokens.refreshToken ||
          current.accessToken === tokens.accessToken
        ) return null
        const rotated = usablePeerRotation(current)
        if (rotated) this.observeGrant(rotated)
        return rotated
      }
      const refreshedUuid = refreshed.profile?.account.uuid ?? refreshed.tokenAccount?.uuid
      const sameLogin = this.accountUuidGrantId === grant.id
      if (sameLogin && this.accountUuid && refreshedUuid && this.accountUuid !== refreshedUuid) {
        return null
      }
      const updated: StoredOAuthTokens = {
        ...current,
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken ?? current.refreshToken,
        expiresAt: refreshed.expiresAt,
        scopes: refreshed.scopes,
        subscriptionType: refreshed.subscriptionType ?? current.subscriptionType,
      }
      this.writeTokens(file, updated)
      this.knownGrant = {
        id: grant.id,
        accessToken: updated.accessToken,
        refreshToken: updated.refreshToken,
        rotatedFrom: updated.accessToken === tokens.accessToken
          ? this.knownGrant?.rotatedFrom
          : tokens.accessToken,
      }
      return updated
    })
  }

  /**
   * UUID of the account the stored token belongs to, for the CLI child's
   * `metadata.user_id`. A token injected through CLAUDE_CODE_OAUTH_TOKEN has no
   * profile scope on the CLI side, so the CLI cannot look this up itself.
   *
   * Best effort: cache the answer across rotations of the same grant. A slow
   * profile endpoint cannot hold up a session start indefinitely. A failed
   * lookup is not repeated for a while, so an unreachable or refusing endpoint
   * costs one wait rather than one per session.
   */
  async getAccountUuid(accessToken: string): Promise<string | null> {
    // A token issued before `user:profile` was requested is refused by the
    // profile endpoint; do not ask.
    const generation = this.generation
    const observed = this.knownGrant
    const stored = this.currentSnapshot(observed, await this.loadTokens().catch(() => null))
    if (generation !== this.generation || (stored && stored.accessToken !== accessToken)) return null
    if (stored && !stored.scopes.includes(CLAUDE_AI_PROFILE_SCOPE)) return null
    const grantId = stored ? this.observeGrant(stored).id : undefined
    if (this.accountUuidGrantId !== grantId) {
      if (!stored) return null
      this.forgetAccountUuid()
      this.accountUuidGrantId = grantId
    }
    if (this.accountUuid) return this.accountUuid
    if (Date.now() < this.accountUuidRetryAt) return null

    const lookup = (async () => {
      const networkSettings = await loadNetworkSettings()
      const uuid = await this.fetchAccountUuidFn(accessToken, {
        proxyUrl: getNetworkProxyUrl(networkSettings),
      })
      // Another process can change accounts without bumping our generation.
      const beforeRead = this.knownGrant
      const current = this.currentSnapshot(beforeRead, await this.loadTokens())
      if (generation !== this.generation) return null
      const currentGrantId = current ? this.observeGrant(current).id : undefined
      if (currentGrantId !== grantId) return null
      if (uuid) this.accountUuid = uuid
      return uuid
    })()

    const uuid = await withTimeout(lookup, ACCOUNT_UUID_LOOKUP_TIMEOUT_MS, 'OAuth profile lookup timed out')
      .catch(() => null)
    if (!uuid && generation === this.generation && this.accountUuidGrantId === grantId) {
      this.accountUuidRetryAt = Date.now() + ACCOUNT_UUID_RETRY_BACKOFF_MS
    }
    return uuid
  }

  async ensureFreshAccessToken(grantId?: string): Promise<string | null> {
    const tokens = await this.getFreshTokens(undefined, grantId)
    return tokens?.accessToken ?? null
  }

  private tokenForGrant(grantId: string, stored: StoredOAuthTokens | null): string | null {
    if (!stored || this.knownGrant?.id !== grantId) return null
    if (this.observeGrant(stored).id !== grantId) return null
    if (stored.expiresAt !== null && stored.expiresAt <= Date.now()) return null
    return stored.accessToken
  }

  /** Recheck the shared file at the synchronous spawn or socket write boundary. */
  currentDesktopAccessToken(grantId: string): string | null {
    if (!grantId || this.knownGrant?.id !== grantId) return null
    return this.tokenForGrant(grantId, this.readStoredTokensSync())
  }

  syncDesktopOAuthEnv(env: NodeJS.ProcessEnv): boolean {
    if (!env.CLAUDE_CODE_OAUTH_TOKEN) return true
    const id = env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID
    const token = id && this.currentDesktopAccessToken(id)
    if (!token) return false
    env.CLAUDE_CODE_OAUTH_TOKEN = token
    return true
  }

  /** Pin a managed login to the official route, including for legacy tokens without a profile. */
  async prepareDesktopOAuthEnv(inherited?: NodeJS.ProcessEnv): Promise<Record<string, string>> {
    const env: Record<string, string> = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }
    const generation = this.generation
    const token = await this.ensureFreshAccessToken().catch(error => {
      logTokenRefreshFailure('[HahaOAuthService]', error)
      return null
    })
    if (generation !== this.generation) throw new Error('Claude OAuth login changed during launch')
    if (!token) return env
    const grant = this.knownGrant
    const uuid = await this.getAccountUuid(token)
    // A missing UUID is valid. A logout or replacement during the lookup
    // invalidates the token itself, even when another process wrote the file.
    const stored = this.currentSnapshot(grant, await this.loadTokens())
    const current = grant && this.tokenForGrant(grant.id, stored)
    if (!current) {
      throw new Error('Claude OAuth login changed during launch')
    }
    if (inherited) {
      for (const key of Object.keys(inherited)) {
        const upper = key.toUpperCase()
        if (isProviderManagedEnvVar(key) ||
            upper === 'ANTHROPIC_CUSTOM_HEADERS' || upper === 'ANTHROPIC_UNIX_SOCKET' ||
            upper === 'CLAUDE_CODE_ACCOUNT_UUID' || upper === 'CLAUDE_CODE_USER_EMAIL' ||
            upper === 'CLAUDE_CODE_ORGANIZATION_UUID' || upper === 'ECHOFLOW_CLAUDE_OAUTH_GRANT_ID') {
          delete inherited[key]
        }
      }
    }
    env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
    env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID = grant.id
    env.CLAUDE_CODE_OAUTH_TOKEN = current
    if (uuid) env.CLAUDE_CODE_ACCOUNT_UUID = uuid
    return env
  }
}

export const hahaOAuthService = new HahaOAuthService()
