import type { IncomingMessage, ServerResponse } from 'http'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { logEvent } from 'src/services/analytics/index.js'
import { getOauthConfig } from '../../constants/oauth.js'
import { logError } from '../../utils/log.js'
import { shouldUseClaudeAIAuth } from './client.js'

type CallbackBinding = {
  servers: Server[]
  cancelled?: Error
}

async function listen(server: Server, port: number, host: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const onClose = () => reject(new Error('OAuth callback server closed during startup'))
  server.once('close', onClose)
  server.once('error', reject)
  server.once('listening', resolve)
  try {
    server.listen(port, host)
    await promise
  } finally {
    server.off('close', onClose)
    server.off('error', reject)
    server.off('listening', resolve)
  }
}

/**
 * Temporary localhost HTTP server that listens for OAuth authorization code redirects.
 *
 * When the user authorizes in their browser, the OAuth provider redirects to:
 * http://localhost:[port]/callback?code=AUTH_CODE&state=STATE
 *
 * This server captures that redirect and extracts the auth code.
 * Note: This is NOT an OAuth server - it's just a redirect capture mechanism.
 */
export class AuthCodeListener {
  private binding: CallbackBinding | null = null
  private port: number = 0
  private promiseResolver: ((authorizationCode: string) => void) | null = null
  private promiseRejecter: ((error: Error) => void) | null = null
  private expectedState: string | null = null // State parameter for CSRF protection
  private pendingResponse: ServerResponse | null = null // Response object for final redirect
  private callbackPath: string // Configurable callback path

  constructor(callbackPath: string = '/callback') {
    this.callbackPath = callbackPath
  }

  /**
   * Starts listening on an OS-assigned port and returns the port number.
   * This avoids race conditions by keeping the server open until it's used.
   * @param port Optional specific port to use. If not provided, uses OS-assigned port.
   */
  async start(port = 0, host = 'localhost'): Promise<number> {
    if (this.binding) throw new Error('OAuth callback server already started')
    const binding: CallbackBinding = { servers: [] }
    this.binding = binding
    // The browser can resolve localhost differently from the runtime. Keep the
    // first socket open while binding the other loopback to the same port.
    const addresses = host === 'localhost' ? ['127.0.0.1', '::1'] : [host]
    for (const address of addresses) {
      // listen() can reserve the port before its callback runs.
      const server = createServer()
      binding.servers.push(server)
      try {
        await listen(server, port, address)
      } catch (error) {
        if (binding.cancelled) throw binding.cancelled
        binding.servers.pop()
        const { code, message } = error as NodeJS.ErrnoException
        // Only skip a missing stack. A busy port could send the redirect to another process.
        const unavailable =
          code === 'EAFNOSUPPORT' || code === 'EADDRNOTAVAIL' || code === 'EPROTONOSUPPORT'
        const hasAlternative = binding.servers.length > 0 || address !== addresses.at(-1)
        if (unavailable && hasAlternative) continue
        this.close()
        throw new Error(`Failed to start OAuth callback server: ${message}`)
      }
      if (binding.cancelled) throw binding.cancelled
      port = (server.address() as AddressInfo).port
      server.on('request', this.handleRedirect.bind(this))
      server.on('error', this.handleError)
    }
    this.port = port
    return port
  }

  getPort(): number {
    return this.port
  }

  hasPendingResponse(): boolean {
    return this.pendingResponse !== null
  }

  async waitForAuthorization(
    state: string,
    onReady: () => Promise<void>,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      this.promiseResolver = resolve
      this.promiseRejecter = reject
      this.expectedState = state
      void onReady().catch(error => {
        if (this.promiseResolver === resolve) this.reject(error)
      })
    })
  }

  submitManualCode(authorizationCode: string, state: string): void {
    if (!this.promiseResolver) return
    if (state !== this.expectedState) {
      this.reject(new Error('Invalid state parameter'))
    } else if (!authorizationCode) {
      this.reject(new Error('No authorization code received'))
    } else {
      this.resolve(authorizationCode)
    }
    this.close()
  }

  /**
   * Completes the OAuth flow by redirecting the user's browser to a success page.
   * Different success pages are shown based on the granted scopes.
   * @param scopes The OAuth scopes that were granted
   * @param customHandler Optional custom handler to serve response instead of redirecting
   */
  handleSuccessRedirect(
    scopes: string[],
    customHandler?: (res: ServerResponse, scopes: string[]) => void,
  ): void {
    if (!this.pendingResponse) return

    // If custom handler provided, use it instead of default redirect
    if (customHandler) {
      customHandler(this.pendingResponse, scopes)
      this.pendingResponse = null
      logEvent('tengu_oauth_automatic_redirect', { custom_handler: true })
      return
    }

    // Default behavior: Choose success page based on granted permissions
    const successUrl = shouldUseClaudeAIAuth(scopes)
      ? getOauthConfig().CLAUDEAI_SUCCESS_URL
      : getOauthConfig().CONSOLE_SUCCESS_URL

    // Send browser to success page
    this.pendingResponse.writeHead(302, { Location: successUrl })
    this.pendingResponse.end()
    this.pendingResponse = null

    logEvent('tengu_oauth_automatic_redirect', {})
  }

  /**
   * Handles error case by sending a redirect to the appropriate success page with an error indicator,
   * ensuring the browser flow is completed properly.
   */
  handleErrorRedirect(): void {
    if (!this.pendingResponse) return

    // TODO: swap to a different url once we have an error page
    const errorUrl = getOauthConfig().CLAUDEAI_SUCCESS_URL

    // Send browser to error page
    this.pendingResponse.writeHead(302, { Location: errorUrl })
    this.pendingResponse.end()
    this.pendingResponse = null

    logEvent('tengu_oauth_automatic_redirect_error', {})
  }

  private handleRedirect(req: IncomingMessage, res: ServerResponse): void {
    const parsedUrl = new URL(
      req.url || '',
      `http://${req.headers.host || 'localhost'}`,
    )

    if (parsedUrl.pathname !== this.callbackPath) {
      res.writeHead(404)
      res.end()
      return
    }

    const authCode = parsedUrl.searchParams.get('code') ?? undefined
    const state = parsedUrl.searchParams.get('state') ?? undefined

    this.validateAndRespond(authCode, state, res)
  }

  private validateAndRespond(
    authCode: string | undefined,
    state: string | undefined,
    res: ServerResponse,
  ): void {
    // Browser refreshes can arrive while the first code is being exchanged.
    // Only that original response owns the final redirect.
    if (!this.promiseResolver) {
      res.writeHead(409)
      res.end('Authorization callback already handled')
      return
    }
    if (!authCode) {
      res.writeHead(400)
      res.end('Authorization code not found')
      this.reject(new Error('No authorization code received'))
      return
    }

    if (state !== this.expectedState) {
      res.writeHead(400)
      res.end('Invalid state parameter')
      this.reject(new Error('Invalid state parameter'))
      return
    }

    // Store the response for later redirect
    this.pendingResponse = res

    this.resolve(authCode)
  }

  private handleError = (err: Error): void => {
    logError(err)
    this.close(err)
  }

  private resolve(authorizationCode: string): void {
    if (this.promiseResolver) {
      this.promiseResolver(authorizationCode)
      this.promiseResolver = null
      this.promiseRejecter = null
    }
  }

  private reject(error: Error): void {
    if (this.promiseRejecter) {
      this.promiseRejecter(error)
      this.promiseResolver = null
      this.promiseRejecter = null
    }
  }

  close(error?: Error): void {
    const binding = this.binding
    if (!binding) return
    this.binding = null
    this.port = 0
    binding.cancelled = error ?? new Error('OAuth sign-in was cancelled')
    this.reject(binding.cancelled)
    this.expectedState = null
    // If we have a pending response, send a redirect before closing
    if (this.pendingResponse) {
      this.handleErrorRedirect()
    }

    for (const server of binding.servers) {
      server.removeAllListeners('request')
      server.off('error', this.handleError)
      server.close()
      // A browser may have opened another connection with incomplete headers.
      server.closeAllConnections()
    }
  }
}
