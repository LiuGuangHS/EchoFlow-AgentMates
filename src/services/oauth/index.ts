import { logEvent } from 'src/services/analytics/index.js'
import { openBrowser } from '../../utils/browser.js'
import { AuthCodeListener } from './auth-code-listener.js'
import * as client from './client.js'
import * as crypto from './crypto.js'
import type { OAuthTokens } from './types.js'

/**
 * OAuth service that handles the OAuth 2.0 authorization code flow with PKCE.
 *
 * Supports two ways to get authorization codes:
 * 1. Automatic: Opens browser, redirects to localhost where we capture the code
 * 2. Manual: User manually copies and pastes the code (used in non-browser environments)
 */
export class OAuthService {
  private authCodeListener: AuthCodeListener | null = null

  async startOAuthFlow(
    authURLHandler: (url: string, automaticUrl?: string) => Promise<void>,
    options?: {
      loginWithClaudeAi?: boolean
      inferenceOnly?: boolean
      expiresIn?: number
      orgUUID?: string
      loginHint?: string
      loginMethod?: string
      /**
       * Don't call openBrowser(). Caller takes both URLs via authURLHandler
       * and decides how/where to open them. Used by the SDK control protocol
       * (claude_authenticate) where the SDK client owns the user's display,
       * not this process.
       */
      skipBrowserOpen?: boolean
    },
  ): Promise<OAuthTokens> {
    this.cleanup()
    const listener = new AuthCodeListener()
    this.authCodeListener = listener
    const checkActive = () => {
      if (this.authCodeListener !== listener) throw new Error('OAuth sign-in was cancelled')
    }

    try {
      const port = await listener.start()
      checkActive()
      const codeVerifier = crypto.generateCodeVerifier()
      const state = crypto.generateState()
      const opts = {
        codeChallenge: crypto.generateCodeChallenge(codeVerifier),
        state,
        port,
        loginWithClaudeAi: options?.loginWithClaudeAi,
        inferenceOnly: options?.inferenceOnly,
        orgUUID: options?.orgUUID,
        loginHint: options?.loginHint,
        loginMethod: options?.loginMethod,
      }
      const manualUrl = client.buildAuthUrl({ ...opts, isManual: true })
      const automaticUrl = client.buildAuthUrl({ ...opts, isManual: false })
      const code = await listener.waitForAuthorization(state, async () => {
        if (options?.skipBrowserOpen) {
          await authURLHandler(manualUrl, automaticUrl)
        } else {
          await authURLHandler(manualUrl)
          checkActive()
          await openBrowser(automaticUrl)
        }
      })
      checkActive()
      const automatic = listener.hasPendingResponse()
      logEvent('tengu_oauth_auth_code_received', { automatic })

      const response = await client.exchangeCodeForTokens(
        code,
        state,
        codeVerifier,
        port,
        !automatic,
        options?.expiresIn,
      )
      checkActive()
      const profile = await client.fetchProfileInfo(response.access_token)
      checkActive()
      const tokens = client.formatOAuthTokens(response, profile)
      if (automatic) listener.handleSuccessRedirect(tokens.scopes)
      return tokens
    } finally {
      // close() also finishes a pending browser response on exchange failure.
      listener.close()
      if (this.authCodeListener === listener) this.authCodeListener = null
    }
  }

  handleManualAuthCodeInput(params: {
    authorizationCode: string
    state: string
  }): void {
    this.authCodeListener?.submitManualCode(params.authorizationCode, params.state)
  }

  cleanup(): void {
    const listener = this.authCodeListener
    this.authCodeListener = null
    // If listen() is still starting, checkActive will close it once it binds.
    if (listener?.getPort()) listener.close(new Error('OAuth sign-in was cancelled'))
  }
}
