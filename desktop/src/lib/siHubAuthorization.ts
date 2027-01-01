import { ECHOFLOWSIHUB_APP } from '../../../src/server/services/echoFlowSiHubOAuthConfig'
import type { EchoFlowLoginResult } from './desktopHost/types'
import { PRODUCT_IDENTITY } from './productIdentity.generated'

// Both local clients must agree on the registered website and the exact OAuth grant.
const callback = new URL('/oauth/callback', PRODUCT_IDENTITY.legacyDocsUrls[0] ?? PRODUCT_IDENTITY.docsUrl)
const grantFormat = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const stateFormat = /^[\w-]{43}$/
const maxLifetime = 5 * 60_000
const invalidCharacters = /[\u0000-\u0020\u007f]/

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Keep a valid state for cancellation even when the rest of the start reply is invalid.
export function siHubAttemptState(start: unknown) {
  if (record(start) && typeof start.state === 'string' && stateFormat.test(start.state)) return start.state
}

function parseUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 8192 || invalidCharacters.test(value) || value.includes('#')) return
  try {
    const url = new URL(value)
    if (!url.username && !url.password) return url
  } catch {
    return
  }
}

export function parseSiHubAuthorization(start: unknown, issuer: string) {
  const state = siHubAttemptState(start)
  if (!state || !record(start) || start.redirectUri !== callback.href) return
  const authorize = parseUrl(start.authorizeUrl)
  if (!authorize || authorize.origin !== issuer || authorize.pathname !== '/app-oauth/authorize') return
  const params = authorize.searchParams
  const expected = {
    ...ECHOFLOWSIHUB_APP, response_type: 'code', state,
    redirect_uri: callback.href, code_challenge_method: 'S256',
  }
  if (params.size !== Object.keys(expected).length + 1 || !stateFormat.test(params.get('code_challenge') ?? '') ||
      Object.entries(expected).some(([name, value]) => params.get(name) !== value)) return
  // Older sidecars omitted the expiry. Never extend a shorter server lifetime.
  const limit = Date.now() + maxLifetime
  const expiresAt = start.expiresAt === undefined ? limit : start.expiresAt
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return
  const { grantId } = start
  if (grantId !== undefined && (typeof grantId !== 'string' || !grantFormat.test(grantId))) return
  return { state, grantId, authorize, redirect: new URL(callback.href), expiresAt: Math.min(expiresAt, limit) }
}

export function parseSiHubCallback(value: string, transport: 'browser' | 'desktop') {
  const url = parseUrl(value)
  if (!url) return
  if (transport === 'browser') {
    if (url.origin !== callback.origin || url.pathname !== callback.pathname) return
  } else if (url.protocol !== PRODUCT_IDENTITY.protocol + ':' || url.host !== 'oauth' || url.pathname !== '/callback') return
  const params = url.searchParams
  const state = params.get('state')
  if (params.size !== 2 || !state || !stateFormat.test(state)) return
  const code = params.get('code')
  const denied = params.get('error') === 'access_denied'
  if (!denied && (!code || code.length > 2048 || invalidCharacters.test(code))) return
  return { state, search: url.search, denied }
}

export type SiHubCallbackStage = 'return' | 'callback' | 'denied' | 'sync'

// Only local phases and allowlisted outcomes belong in the diagnostic. The
// external authorization page and the data it returns are outside this boundary.
export function createSiHubLoginDiagnostics(write: (line: string) => void = line => console.warn(line)) {
  function report<Result extends Extract<EchoFlowLoginResult, string> | 'sync_failed' | 'popup_blocked'>(
    stage: 'start' | 'browser' | SiHubCallbackStage, result: Result, status?: number,
  ) {
    const http = status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
    try {
      write('[SiHub OAuth] ' + JSON.stringify({ stage, result, status: http }))
    } catch {
      // Recording a diagnostic must never interrupt cancellation or a retry.
    }
    return result
  }

  function failure(stage: 'start' | 'return' | 'callback', status?: number, body?: unknown): EchoFlowLoginResult {
    // The local API client normalizes timeouts to Error, while fetch uses TimeoutError.
    if (body instanceof Error && (body.name === 'TimeoutError' || /^Request timed out after \d+s$/.test(body.message))) {
      return timeout(stage)
    }
    const error = record(body) ? body.error : undefined
    if (error === 'access_denied') return report('denied', 'cancelled', status)
    if (error === 'cancelled') return report(stage, 'cancelled', status)
    if (stage === 'callback' && status === 409 && error === 'no_models') return report(stage, error, status)
    if (error === 'timeout' || error === 'expired') return report(stage, 'timeout', status)
    if (error === 'not_configured' || error === 'invalid_redirect_uri' || error === 'handoff_not_configured') {
      return report(stage, error, status)
    }
    // A lost callback response can follow a committed write. A newer grant also needs a fresh read.
    if (stage === 'callback' && (error === 'grant_changed' || !status || (status >= 500 && !error))) {
      return report(stage, 'unknown', status)
    }
    return report(stage, 'failed', status)
  }

  function timeout(stage: 'start' | SiHubCallbackStage): EchoFlowLoginResult {
    // An explicit refusal has no authorization code whose outcome needs reconciling.
    if (stage === 'denied') return 'cancelled'
    report(stage, 'timeout')
    return stage === 'callback' ? 'unknown' : 'timeout'
  }

  function callbackResult(status: number | undefined, body: unknown): EchoFlowLoginResult | 'retry' {
    if (status !== undefined && (status < 200 || status >= 300)) return failure('callback', status, body)
    if (!record(body) || 'error' in body) return report('callback', 'unknown', status)
    const { ok, pending, syncFailed } = body
    if (ok === true && (pending === undefined || pending === false) && (syncFailed === undefined || syncFailed === false)) {
      return 'authenticated'
    }
    if (pending === true && syncFailed === true && (ok === undefined || ok === false)) {
      report('sync', 'sync_failed', status)
      return 'retry'
    }
    return report('callback', 'unknown', status)
  }

  return { report, failure, timeout, callbackResult }
}

type CallbackOptions = {
  grantId?: string
  diagnostics: ReturnType<typeof createSiHubLoginDiagnostics>
  submit: () => Promise<{ status?: number; body: unknown }>
  active: () => boolean
  expiresAt: number
  denied: boolean
  onSyncFailed: (retry: () => void) => void
  finish: (result: EchoFlowLoginResult) => void
}

/** Each explicit pending receipt permits one retry of the original callback. */
export function exchangeSiHubCallback(options: CallbackOptions) {
  const { diagnostics } = options
  async function exchange(stage: 'return' | 'sync') {
    if (!options.active()) return
    if (Date.now() >= options.expiresAt) return options.finish(diagnostics.timeout(stage))
    // The issuer has already declined, even if the local acknowledgement times out.
    if (options.denied) diagnostics.report('denied', 'cancelled')
    try {
      const { status, body } = await options.submit()
      if (!options.active()) return
      if (options.denied) return options.finish('cancelled')
      if (Date.now() >= options.expiresAt) return options.finish(diagnostics.timeout('callback'))
      const result = diagnostics.callbackResult(status, body)
      if (result === 'authenticated' && options.grantId) {
        return options.finish({ status: 'authenticated', grantId: options.grantId })
      }
      if (result !== 'retry') return options.finish(result)
      let used = false
      options.onSyncFailed(() => {
        if (used) return
        used = true
        void exchange('sync')
      })
    } catch (error) {
      if (options.active()) options.finish(options.denied ? 'cancelled' : diagnostics.failure('callback', undefined, error))
    }
  }
  void exchange('return')
}
