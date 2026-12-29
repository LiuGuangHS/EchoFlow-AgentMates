import { isDeepStrictEqual } from 'node:util'
import { PRODUCT_NAME } from '../../utils/productIdentity.generated.js'
import { openBrowser } from '../../utils/browser.js'
import { AuthCodeListener } from '../oauth/auth-code-listener.js'
import {
  buildOpenAIAuthorizeUrl,
  exchangeOpenAICodeForTokens,
  generateOpenAICodeVerifier,
  generateOpenAIState,
  isOpenAITokenExpired,
  OPENAI_CODEX_OAUTH_PORT,
  OPENAI_CODEX_REDIRECT_PATH,
  refreshOpenAITokens,
  normalizeOpenAITokens,
  withRefreshedAccessToken,
} from './client.js'
import {
  clearOpenAIOAuthTokenCache,
  deleteOpenAIOAuthTokens,
  getOpenAIOAuthGeneration,
  getOpenAIOAuthTokens,
  getOpenAIOAuthTokensAsync,
  readCurrentOpenAIOAuthGeneration,
  saveOpenAIOAuthTokens,
  type OpenAIOAuthGrant,
} from './storage.js'
import { normalizeTokenFile } from './tokenFile.js'
import type { OpenAIOAuthTokens } from './types.js'

const HTML_SUCCESS = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>${PRODUCT_NAME} OpenAI Authorization Successful</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; display:flex; justify-content:center; align-items:center; height:100vh; margin:0; background:#131010; color:#f1ecec; }
      .container { text-align:center; padding:2rem; }
      p { color:#b7b1b1; }
    </style>
  </head>
  <body>
    <div class="container">
      <h1>Authorization Successful</h1>
      <p>You can close this window and return to ${PRODUCT_NAME}.</p>
    </div>
    <script>setTimeout(() => window.close(), 2000)</script>
  </body>
</html>`

const HTML_ERROR = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>${PRODUCT_NAME} OpenAI Authorization Failed</title>
  </head>
  <body>
    <h1>Authorization Failed</h1>
    <p>You can close this window and return to ${PRODUCT_NAME}.</p>
  </body>
</html>`

export class OpenAIOAuthService {
  private codeVerifier: string
  private authCodeListener: AuthCodeListener | null = null
  private port: number | null = null
  private manualAuthCodeResolver: ((authorizationCode: string) => void) | null =
    null

  constructor() {
    this.codeVerifier = generateOpenAICodeVerifier()
  }

  async startOAuthFlow(
    authURLHandler: (url: string, automaticUrl?: string) => Promise<void>,
    options?: {
      skipBrowserOpen?: boolean
    },
  ): Promise<OpenAIOAuthTokens> {
    this.authCodeListener = new AuthCodeListener(OPENAI_CODEX_REDIRECT_PATH)
    this.port = await this.authCodeListener.start(OPENAI_CODEX_OAUTH_PORT)

    const state = generateOpenAIState()
    const redirectUri = `http://localhost:${this.port}${OPENAI_CODEX_REDIRECT_PATH}`
    const authorizeUrl = buildOpenAIAuthorizeUrl({
      redirectUri,
      codeVerifier: this.codeVerifier,
      state,
    })

    const authorizationCode = await this.waitForAuthorizationCode(
      state,
      async () => {
        if (options?.skipBrowserOpen) {
          await authURLHandler(authorizeUrl, authorizeUrl)
        } else {
          await authURLHandler(authorizeUrl)
          await openBrowser(authorizeUrl)
        }
      },
    )

    try {
      const response = await exchangeOpenAICodeForTokens({
        code: authorizationCode,
        redirectUri,
        codeVerifier: this.codeVerifier,
      })

      const tokens = normalizeOpenAITokens(response)
      const storage = saveOpenAIOAuthTokens(tokens)
      if (!storage.success) {
        throw new Error(storage.warning ?? 'Failed to persist OpenAI OAuth tokens')
      }

      this.authCodeListener?.handleSuccessRedirect([], (res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(HTML_SUCCESS)
      })

      return tokens
    } catch (error) {
      this.authCodeListener?.handleSuccessRedirect([], (res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(HTML_ERROR)
      })
      throw error
    } finally {
      this.cleanup()
    }
  }

  private async waitForAuthorizationCode(
    state: string,
    onReady: () => Promise<void>,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      this.manualAuthCodeResolver = resolve

      this.authCodeListener
        ?.waitForAuthorization(state, onReady)
        .then((authorizationCode) => {
          this.manualAuthCodeResolver = null
          resolve(authorizationCode)
        })
        .catch((error) => {
          this.manualAuthCodeResolver = null
          reject(error)
        })
    })
  }

  /**
   * Handle manual auth code input — e.g., user pastes the authorization code
   * from the browser into the desktop UI when automatic redirect didn't work.
   */
  handleManualAuthCodeInput(params: {
    authorizationCode: string
    state: string
  }): void {
    if (this.manualAuthCodeResolver) {
      this.manualAuthCodeResolver(params.authorizationCode)
      this.manualAuthCodeResolver = null
      this.authCodeListener?.close()
    }
  }

  async ensureFreshTokens(): Promise<OpenAIOAuthTokens | null> {
    return (await getFreshOpenAIGrant())?.tokens ?? null
  }

  async ensureFreshAccessToken(): Promise<string | null> {
    const tokens = await this.ensureFreshTokens()
    return tokens?.accessToken ?? null
  }

  logout(): boolean {
    clearOpenAIOAuthTokenCache()
    return deleteOpenAIOAuthTokens()
  }

  cleanup(): void {
    this.authCodeListener?.close()
    this.authCodeListener = null
    this.port = null
    this.manualAuthCodeResolver = null
  }
}

const refreshing = new Map<string, Promise<OpenAIOAuthGrant | null>>()
let lastRotation: { from: string; to: string } | undefined

export async function getFreshOpenAIGrant(
  expectedGeneration?: string | null,
): Promise<OpenAIOAuthGrant | null> {
  clearOpenAIOAuthTokenCache()
  const generation = getOpenAIOAuthGeneration()
  if (!generation) {
    // Let the next request see a login hidden by a cached negative read.
    await readCurrentOpenAIOAuthGeneration()
    return null
  }
  if (expectedGeneration === null) return null
  // A parallel request may have finished rotating this exact login.
  if (expectedGeneration !== undefined && generation !== expectedGeneration) {
    if (lastRotation?.from !== expectedGeneration || lastRotation.to !== generation) return null
  }
  let pending = refreshing.get(generation)
  if (!pending) {
    pending = readFreshGrant(generation)
      .catch(async error => {
        if (await readCurrentOpenAIOAuthGeneration() !== generation) return null
        throw error
      })
      .finally(() => refreshing.delete(generation))
    refreshing.set(generation, pending)
  }
  const grant = await pending
  // A rotation is verified on publication. A shared, unexpired snapshot
  // still needs a live check for each caller, after request preparation.
  if (grant?.generation === generation && await readCurrentOpenAIOAuthGeneration() !== generation) {
    return null
  }
  return grant
}

async function readFreshGrant(generation: string): Promise<OpenAIOAuthGrant | null> {
  const tokens = await getOpenAIOAuthTokensAsync()
  if (!tokens || getOpenAIOAuthGeneration(tokens) !== generation) {
    clearOpenAIOAuthTokenCache()
    return null
  }
  if (!isOpenAITokenExpired(tokens.expiresAt)) return { generation, tokens }

  if (await readCurrentOpenAIOAuthGeneration() !== generation) return null
  // The refresh belongs to all current waiters, not to any one request.
  const refreshed = await refreshOpenAITokens(tokens.refreshToken, { timeoutMs: 30_000 })
  if (getOpenAIOAuthGeneration() !== generation) return null
  const updated = withRefreshedAccessToken(tokens, refreshed)
  if (tokens.accountId && tokens.accountId !== updated.accountId) {
    throw new Error('OpenAI OAuth refresh returned a different account')
  }
  if (!updated.accessToken?.trim() || !updated.refreshToken?.trim() || !Number.isFinite(updated.expiresAt)) {
    throw new Error('Invalid OpenAI OAuth refresh response')
  }
  const storage = saveOpenAIOAuthTokens(updated, { generation, tokens })
  if (storage.superseded) return null
  if (!storage.success) {
    throw new Error(storage.warning ?? 'Failed to persist refreshed OpenAI tokens')
  }
  const saved = getOpenAIOAuthGeneration()
  const current = getOpenAIOAuthTokens()
  if (!saved || !isDeepStrictEqual(normalizeTokenFile(current), normalizeTokenFile(updated))) return null
  lastRotation = { from: generation, to: saved }
  return { generation: saved, tokens: updated }
}

export async function ensureFreshOpenAITokens(): Promise<OpenAIOAuthTokens | null> {
  const generation = getOpenAIOAuthGeneration()
  const grant = await getFreshOpenAIGrant(generation).catch(() => null)
  return grant?.tokens ?? null
}
