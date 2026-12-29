import { LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'
import {
  getAuthToken,
  getBaseUrl,
  getDefaultBaseUrl,
  hasExplicitDefaultBaseUrl,
  setApiConnection,
  verifyH5Candidate,
} from '../api/client'
import { connectionSignal } from '../api/connectionLifetime'
import { wsManager } from '../api/websocket'
import { setSessionRuntimeOwner, type SessionRuntimeOwner } from '../stores/sessionRuntimeStore'
import { getDesktopHost } from './desktopHost'
import { canWriteDesktopPreferences, copyLegacyPreference, readDesktopPreference } from './legacyPreferenceMigration'
import { getPhoneTransport, isPhoneWorkspaceMode } from './phoneWorkspace'
import { isPublicAccessRuntime } from './publicAccessRuntime'

export const H5_SERVER_URL_STORAGE_KEY = 'agentmates-h5-server-url'
export const H5_TOKEN_STORAGE_KEY = 'agentmates-h5-token'
const H5_CONFIRMED_URL_STORAGE_KEY = 'agentmates-h5-confirmed-url'

type H5ConnectionFailureReason =
  | 'missing-token'
  | 'invalid-token'
  | 'verify-failed'
  | 'unreachable'

export type StoredH5Connection = {
  serverUrl: string | null
  token: string | null
}

export class H5ConnectionRequiredError extends Error {
  readonly serverUrl: string
  readonly reason: H5ConnectionFailureReason

  constructor(message: string, serverUrl: string, reason: H5ConnectionFailureReason) {
    super(message)
    this.name = 'H5ConnectionRequiredError'
    this.serverUrl = serverUrl
    this.reason = reason
  }
}

function getDetectedDesktopHost() {
  return getDesktopHost()
}

/**
 * Server-readiness signal.
 *
 * The api client points at the default base URL until `initializeDesktopServerUrl`
 * resolves the real (dynamic) server URL and confirms `/health`. Background pollers
 * that fire on app mount (e.g. scheduled-task desktop notifications) must wait for
 * this, otherwise their first requests hit an uninitialized base URL and fail with
 * `TypeError: Failed to fetch` — a benign startup race that nonetheless pollutes the
 * diagnostics panel with `client_api_request_failed` warnings.
 */
let resolveServerReady: (() => void) | null = null
let serverReadyPromise: Promise<void> | null = null
let connectionAttempt: AbortController | undefined
let verifiedOwner: SessionRuntimeOwner | undefined
let submitted: { href: string; connection: AbortSignal } | undefined

function beginConnectionAttempt(controller = new AbortController()) {
  controller.signal.throwIfAborted()
  connectionAttempt?.abort()
  connectionAttempt = controller
  submitted = undefined
  return controller.signal
}

async function activateServer(
  signal: AbortSignal,
  owner: SessionRuntimeOwner,
  serverUrl: string,
  token: string | null,
  manual = false,
) {
  signal.throwIfAborted()
  const switched = verifiedOwner !== undefined && verifiedOwner !== owner
  const changed = getBaseUrl() !== serverUrl || getAuthToken() !== token
  // Restored tabs prefer newer cached metadata. Discard rows from the old
  // server before they can supply a model for the same id on a new server.
  const sessions = switched ? (await import('../stores/sessionStore')).useSessionStore : null
  signal.throwIfAborted()
  if (manual) updateH5LaunchUrl(serverUrl)
  if (sessions) sessions.setState(sessions.getInitialState(), true)
  if (verifiedOwner && (switched || changed)) wsManager.disconnectAll()
  if (verifiedOwner !== owner || changed) setSessionRuntimeOwner(owner)
  if (token && owner.startsWith('h5:')) rememberVerifiedH5Connection(serverUrl, token)
  verifiedOwner = owner
  setApiConnection(serverUrl, token, switched)
  signal.throwIfAborted()
  if (manual) submitted = { href: window.location.href, connection: connectionSignal() }
  return serverUrl
}

/** Resolve once the desktop/browser server URL is initialized and healthy. */
export function whenDesktopServerReady(): Promise<void> {
  if (!serverReadyPromise) {
    serverReadyPromise = new Promise<void>((resolve) => {
      resolveServerReady = resolve
    })
  }
  return serverReadyPromise
}

function markDesktopServerReady() {
  whenDesktopServerReady() // ensure the promise exists before resolving it
  resolveServerReady?.()
}

export function isDesktopRuntime() {
  return getDetectedDesktopHost().isDesktop
}

export function isBrowserH5Runtime() {
  return typeof window !== 'undefined' && !isDesktopRuntime()
}

/**
 * Synchronously return the running local server's base URL (e.g.
 * `http://127.0.0.1:<port>`).
 *
 * The api client caches the resolved base after startup: `initializeDesktopServerUrl`
 * calls `invoke('get_server_url')` (desktop) or resolves a browser/H5 URL, then
 * `setApiConnection(...)`. Until that runs, `getBaseUrl()` returns the default
 * (`http://127.0.0.1:3456` or `VITE_DESKTOP_SERVER_URL`).
 */
export function getServerBaseUrl(): string {
  return getBaseUrl()
}

function pairingSchemaSupported(storage: Storage) {
  if (!canWriteDesktopPreferences(storage)) return false
  const confirmed = storage.getItem(H5_CONFIRMED_URL_STORAGE_KEY)
  return confirmed === null || confirmed === normalizeServerUrl(confirmed)
}

function canWritePairing(storage: Storage) {
  return pairingSchemaSupported(storage) &&
    readDesktopPreference(storage, H5_SERVER_URL_STORAGE_KEY).writable &&
    readDesktopPreference(storage, H5_TOKEN_STORAGE_KEY).writable
}

// Startup migrates the URL and token independently. A single matching half
// can be an orphan paired with another host, or a legitimate token rotation.
function hasMixedLegacyPair(storage: Storage, serverUrl: string, token: string) {
  const sameUrl = serverUrl === normalizeServerUrl(storage.getItem(LEGACY_STORAGE_KEY_MAP.h5ServerUrl))
  const sameToken = token === normalizeToken(storage.getItem(LEGACY_STORAGE_KEY_MAP.h5Token))
  return sameUrl !== sameToken
}

export function readStoredH5Connection(): StoredH5Connection {
  if (isPhoneWorkspaceMode() || typeof window === 'undefined' || isPublicAccessRuntime()) {
    return { serverUrl: null, token: null }
  }

  try {
    const storage = window.localStorage
    const address = readDesktopPreference(storage, H5_SERVER_URL_STORAGE_KEY)
    const credential = readDesktopPreference(storage, H5_TOKEN_STORAGE_KEY)
    // Preview an eligible legacy pair without advancing migration or filling a missing half.
    const legacy = address.current === null && credential.current === null && pairingSchemaSupported(storage)
    const serverUrl = normalizeServerUrl(legacy ? address.legacy : address.current)
    const token = serverUrl ? normalizeToken(legacy ? credential.legacy : credential.current) : null
    if (serverUrl && token && hasMixedLegacyPair(storage, serverUrl, token) &&
      storage.getItem(H5_CONFIRMED_URL_STORAGE_KEY) !== serverUrl) {
      return { serverUrl, token: null }
    }
    return { serverUrl, token }
  } catch {
    return { serverUrl: null, token: null }
  }
}

function forgetH5Preference(storage: Storage, key: string) {
  // A disconnect can precede startup or follow a failed copy. Record the
  // explicit clear before removing the only current value.
  copyLegacyPreference(storage, key, () => null)
  storage.removeItem(key)
}

function clearStoredH5Preferences(keys: string[]) {
  if (typeof window === 'undefined' || isPublicAccessRuntime()) return
  for (const key of [...keys, H5_CONFIRMED_URL_STORAGE_KEY]) {
    try {
      const storage = window.localStorage
      if (!pairingSchemaSupported(storage)) return
      if (key === H5_CONFIRMED_URL_STORAGE_KEY) storage.removeItem(key)
      else forgetH5Preference(storage, key)
    } catch {
      // An unresolved copy must not prevent clearing the other preference.
    }
  }
}

function disconnectBrowser() {
  if (verifiedOwner) {
    wsManager.disconnectAll()
    setSessionRuntimeOwner('disconnected')
    verifiedOwner = 'disconnected'
  }
  setApiConnection(getBaseUrl(), null, true)
}

export function clearStoredH5Connection() {
  if (isPhoneWorkspaceMode()) return
  connectionAttempt?.abort()
  submitted = undefined
  clearStoredH5Preferences([H5_TOKEN_STORAGE_KEY, H5_SERVER_URL_STORAGE_KEY])
  disconnectBrowser()
}

export async function saveAndVerifyH5Connection(serverUrl: string, token: string, controller?: AbortController) {
  if (isPhoneWorkspaceMode()) throw new Error('Android workspace connections are managed by the phone')
  if (isPublicAccessRuntime() || isDesktopRuntime()) throw new Error('Enter a valid server URL.')
  const signal = beginConnectionAttempt(controller)
  const normalizedServerUrl = normalizeServerUrl(serverUrl)
  const normalizedToken = normalizeToken(token)

  if (!normalizedServerUrl) {
    throw new Error('Enter a valid server URL.')
  }

  if (!normalizedToken) {
    throw new Error('Enter your H5 access token.')
  }

  try {
    await waitForHealth(normalizedServerUrl, signal)
    await verifyH5Candidate(normalizedServerUrl, normalizedToken, signal)
  } catch (error) {
    signal.throwIfAborted()
    if (!readStoredH5Connection().token) rememberStoredH5ServerUrl(normalizedServerUrl)
    forgetRejectedH5Token(error, normalizedServerUrl, normalizedToken)
    throw normalizeBrowserH5Error(error, normalizedServerUrl)
  }

  return activateServer(signal, `h5:${normalizedServerUrl}`, normalizedServerUrl, normalizedToken, true)
}

export function isH5ConnectionRequiredError(error: unknown): error is H5ConnectionRequiredError {
  return error instanceof H5ConnectionRequiredError
}

export async function initializeDesktopServerUrl() {
  const resume = submitted
  const signal = beginConnectionAttempt()
  if (getPhoneTransport()) {
    // The native client has verified the host. The renderer only knows its asset origin.
    await activateServer(signal, 'phone', window.location.origin, null)
    signal.throwIfAborted()
    markDesktopServerReady()
    return window.location.origin
  }
  const fallbackUrl = getDefaultBaseUrl()
  const host = getDetectedDesktopHost()

  if (!host.isDesktop) {
    // AppShell re-enters bootstrap immediately after the connection form succeeds.
    // Consume that verification once, only for the same navigation and connection.
    const serverUrl = resume && !resume.connection.aborted && resume.href === window.location.href && !isPublicAccessRuntime()
      ? getBaseUrl()
      : await initializeBrowserServerUrl(fallbackUrl, signal)
    signal.throwIfAborted()
    markDesktopServerReady()
    return serverUrl
  }

  try {
    const [serverUrl, localAccessToken] = await Promise.all([
      host.runtime.getServerUrl(),
      // The process token only *raises* what the shell may do; loopback is
      // trusted without it. Losing it must not take the whole app down with it.
      host.runtime.getLocalAccessToken().catch((error) => {
        console.warn('[desktop] local access token unavailable, continuing on loopback trust', error)
        return null
      }),
    ])
    await waitForHealth(serverUrl, signal)
    await activateServer(signal, 'desktop', serverUrl, localAccessToken)
    signal.throwIfAborted()
    markDesktopServerReady()
    return serverUrl
  } catch (error) {
    signal.throwIfAborted()
    const message =
      error instanceof Error ? error.message : `desktop server startup failed: ${String(error)}`
    console.error('[desktop] Failed to initialize desktop server URL', error)
    throw new Error(message || `desktop server startup failed (fallback would be ${fallbackUrl})`)
  }
}

async function initializeBrowserServerUrl(fallbackUrl: string, signal: AbortSignal) {
  if (isPublicAccessRuntime()) {
    const origin = window.location.origin
    await waitForHealth(origin, signal)
    // RemoteAccessGate has already authenticated the host-only device cookie.
    // Do not read legacy localStorage or query-string connection credentials.
    return activateServer(signal, `public:${origin}`, origin, null)
  }
  const query = typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search)
    : null
  const queryUrl = query?.get('serverUrl') ?? null
  const selectedUrl = queryUrl === null ? getConfiguredBrowserServerUrl(fallbackUrl) : normalizeServerUrl(queryUrl)
  if (!selectedUrl && (queryUrl !== null || hasExplicitDefaultBaseUrl())) {
    // Keep an invalid explicit target invalid on reload, without echoing userinfo.
    updateH5LaunchUrl(queryUrl === null ? undefined : '')
    throw new H5ConnectionRequiredError('Enter a valid server URL.', '', 'verify-failed')
  }
  const queryToken = normalizeToken(query?.get('h5Token') ?? query?.get('token'))
  const stored = readStoredH5Connection()
  const sameOriginUrl = getSameOriginServerUrl()
  const requestedUrl = selectedUrl ?? stored.serverUrl ?? fallbackUrl
  const requestedImplicitSameOrigin =
    !queryUrl &&
    !hasExplicitDefaultBaseUrl() &&
    !!sameOriginUrl &&
    requestedUrl === sameOriginUrl
  // A bearer token belongs to exactly one H5 server. A query-selected server
  // must never inherit credentials paired with a different authority.
  let token = (stored.serverUrl === requestedUrl ? stored.token : null) ?? queryToken
  const browserH5Runtime = requiresH5AuthForServerUrl(requestedUrl)

  try {
    await waitForHealth(requestedUrl, signal, { stopOnFetchError: requestedImplicitSameOrigin })
  } catch (error) {
    signal.throwIfAborted()
    if (shouldFallbackFromLoopbackDevOrigin({
      error,
      requestedUrl,
      fallbackUrl,
      requestedImplicitSameOrigin,
    })) {
      await waitForHealth(fallbackUrl, signal)
      return activateLoopback(fallbackUrl, signal)
    }

    rememberColdStartAddress(requestedUrl)
    if (browserH5Runtime) {
      throw normalizeBrowserH5Error(error, requestedUrl)
    }
    throw error
  } finally {
    // Strict Mode can supersede the first bootstrap. Only the current attempt
    // consumes the QR, including when verification later fails.
    if (queryToken && !signal.aborted) updateH5LaunchUrl()
  }

  signal.throwIfAborted()
  if (!browserH5Runtime) return activateLoopback(requestedUrl, signal)

  if (!token) {
    // Keep the existing recovery UX for a first-time connection, but never
    // replace a paired server while withholding its token from a new one.
    if (!stored.token) rememberStoredH5ServerUrl(requestedUrl)
    rememberColdStartAddress(requestedUrl)
    throw new H5ConnectionRequiredError(
      'Enter your H5 token to continue.',
      requestedUrl,
      'missing-token',
    )
  }

  try {
    try {
      await verifyH5Candidate(requestedUrl, token, signal)
    } catch (error) {
      signal.throwIfAborted()
      // Prefer the browser's working pairing over a stale camera QR. A fresh
      // QR can replace a revoked token, but network failures never erase it.
      if (!queryToken || queryToken === token || normalizeBrowserH5Error(error, requestedUrl).reason !== 'invalid-token') throw error
      forgetRejectedH5Token(error, requestedUrl, token)
      token = queryToken
      await verifyH5Candidate(requestedUrl, token, signal)
    }
  } catch (error) {
    signal.throwIfAborted()
    forgetRejectedH5Token(error, requestedUrl, token)
    throw normalizeBrowserH5Error(error, requestedUrl)
  }

  return activateServer(signal, `h5:${requestedUrl}`, requestedUrl, token)
}

function rememberColdStartAddress(serverUrl: string) {
  if (!verifiedOwner || verifiedOwner === 'disconnected') setApiConnection(serverUrl, null)
}

function updateH5LaunchUrl(serverUrl?: string) {
  const url = new URL(window.location.href)
  url.searchParams.delete('h5Token')
  url.searchParams.delete('token')
  if (serverUrl !== undefined && (url.searchParams.has('serverUrl') || serverUrl !== getConfiguredBrowserServerUrl(getDefaultBaseUrl()))) {
    url.searchParams.set('serverUrl', serverUrl)
  }
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url.href)
}

async function waitForHealth(serverUrl: string, signal: AbortSignal, options: { stopOnFetchError?: boolean } = {}) {
  let lastError: unknown

  for (let attempt = 0; attempt < 30; attempt++) {
    signal.throwIfAborted()
    try {
      const response = await fetch(`${serverUrl}/health`, {
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal,
      })
      if (response.ok) {
        const contentType = response.headers.get('content-type') ?? ''
        if (!contentType.toLowerCase().includes('application/json')) {
          lastError = new Error(`healthcheck returned non-JSON response from ${serverUrl}/health`)
          break
        } else {
          const body = await response.json().catch(() => null)
          if (body && typeof body === 'object' && 'status' in body && body.status === 'ok') {
            return
          }
          lastError = new Error(`healthcheck returned invalid response from ${serverUrl}/health`)
        }
      } else {
        lastError = new Error(`healthcheck returned ${response.status}`)
      }
    } catch (error) {
      signal.throwIfAborted()
      lastError = error
      if (options.stopOnFetchError && isFetchTransportError(error)) break
    }

    await new Promise((resolve) => setTimeout(resolve, 250))
  }

  throw new Error(
    lastError instanceof Error
      ? `Server healthcheck failed: ${lastError.message}`
      : 'Server healthcheck failed',
  )
}

async function activateLoopback(serverUrl: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const response = await fetch(`${serverUrl}/api/status`, {
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal,
  })
  signal.throwIfAborted()
  if (response.status === 401) {
    throw new H5ConnectionRequiredError(
      'Enter your H5 token to continue.',
      serverUrl,
      'missing-token',
    )
  }
  if (!response.ok) throw new Error(`Server status check failed: ${response.status}`)
  return activateServer(signal, `loopback:${serverUrl}`, serverUrl, null)
}

function normalizeServerUrl(value: string | null | undefined) {
  const trimmed = value?.trim()
  if (!trimmed) return null

  try {
    const url = new URL(trimmed)
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username || url.password || url.search || url.hash) return null
    return url.origin + url.pathname.replace(/\/+$/, '')
  } catch {
    return null
  }
}

function normalizeToken(value: string | null | undefined) {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function getSameOriginServerUrl() {
  if (typeof window === 'undefined') {
    return null
  }

  if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') {
    return null
  }

  return normalizeServerUrl(window.location.origin)
}

function getConfiguredBrowserServerUrl(fallbackUrl: string) {
  if (hasExplicitDefaultBaseUrl()) {
    return normalizeServerUrl(fallbackUrl)
  }

  return getSameOriginServerUrl()
}

function shouldFallbackFromLoopbackDevOrigin({
  error,
  requestedUrl,
  fallbackUrl,
  requestedImplicitSameOrigin,
}: {
  error: unknown
  requestedUrl: string
  fallbackUrl: string
  requestedImplicitSameOrigin: boolean
}) {
  if (!requestedImplicitSameOrigin || requestedUrl === fallbackUrl) {
    return false
  }

  if (!isLoopbackServerUrl(requestedUrl) || !isLoopbackServerUrl(fallbackUrl)) {
    return false
  }

  return error instanceof Error &&
    (error.message.includes('healthcheck returned non-JSON response') || isFetchTransportErrorMessage(error.message))
}

function isFetchTransportError(error: unknown) {
  return error instanceof TypeError && isFetchTransportErrorMessage(error.message)
}

function isFetchTransportErrorMessage(message: string) {
  return /failed to fetch|networkerror|load failed/i.test(message)
}

export function isLoopbackHostname(hostname: string) {
  const normalized = hostname.trim().replace(/^\[/, '').replace(/\]$/, '').toLowerCase()
  return normalized === 'localhost' || normalized === '::1' || isLoopbackIPv4(normalized)
}

export function isLoopbackServerUrl(serverUrl: string) {
  try {
    return isLoopbackHostname(new URL(serverUrl).hostname)
  } catch {
    return false
  }
}

function isLoopbackIPv4(hostname: string) {
  const parts = hostname.split('.')
  if (parts.length !== 4 || parts[0] !== '127') {
    return false
  }

  return parts.every((part) => {
    if (!/^\d+$/.test(part)) {
      return false
    }

    const value = Number(part)
    return value >= 0 && value <= 255
  })
}

export function requiresH5AuthForServerUrl(serverUrl: string, browserHostname = getBrowserHostname()) {
  void browserHostname
  try {
    return !isLoopbackHostname(new URL(serverUrl).hostname)
  } catch {
    return false
  }
}

function getBrowserHostname() {
  if (typeof window === 'undefined') return null
  return window.location.hostname
}

function normalizeBrowserH5Error(error: unknown, serverUrl: string) {
  if (error instanceof H5ConnectionRequiredError) {
    return error
  }

  if (error instanceof Error && error.message.startsWith('Server healthcheck failed')) {
    return new H5ConnectionRequiredError(
      `Unable to reach ${serverUrl}. Check the server URL or network access.`,
      serverUrl,
      'unreachable',
    )
  }

  const status = typeof error === 'object' && error !== null && 'status' in error
    ? (error as { status?: unknown }).status
    : undefined
  const unauthorized = status === 401
  return new H5ConnectionRequiredError(
    unauthorized ? 'The saved H5 token is no longer valid.' : 'Unable to verify the H5 access token.',
    serverUrl,
    unauthorized ? 'invalid-token' : 'verify-failed',
  )
}

function rememberStoredH5ServerUrl(serverUrl: string) {
  if (typeof window === 'undefined') return

  try {
    const storage = window.localStorage
    if (!canWritePairing(storage) || storage.getItem(H5_TOKEN_STORAGE_KEY)) return
    storage.setItem(H5_SERVER_URL_STORAGE_KEY, serverUrl)
  } catch {
    // Ignore storage failures.
  }
}

/** Only an explicit rejection of the saved credential may forget a pairing. */
function forgetRejectedH5Token(error: unknown, serverUrl: string, token: string) {
  if (normalizeBrowserH5Error(error, serverUrl).reason !== 'invalid-token') return
  const stored = readStoredH5Connection()
  if (stored.serverUrl === serverUrl && stored.token === token) {
    clearStoredH5Preferences([H5_TOKEN_STORAGE_KEY])
  }
  if (getBaseUrl() === serverUrl && getAuthToken() === token) disconnectBrowser()
}

function rememberVerifiedH5Connection(serverUrl: string, token: string) {
  if (typeof window === 'undefined') return
  try {
    const storage = window.localStorage
    if (!canWritePairing(storage)) return
    // Retain the old storage shape. If a write fails mid-switch, never leave
    // another server's token paired with the newly written URL.
    if (readStoredH5Connection().serverUrl !== serverUrl) forgetH5Preference(storage, H5_TOKEN_STORAGE_KEY)
    storage.setItem(H5_SERVER_URL_STORAGE_KEY, serverUrl)
    storage.setItem(H5_TOKEN_STORAGE_KEY, token)
    // Only ambiguous migrations need a confirmation. Never duplicate the bearer.
    if (hasMixedLegacyPair(storage, serverUrl, token)) storage.setItem(H5_CONFIRMED_URL_STORAGE_KEY, serverUrl)
    else storage.removeItem(H5_CONFIRMED_URL_STORAGE_KEY)
  } catch {
    // Storage restrictions do not prevent the current authenticated connection.
  }
}
