import {
  createSiHubLoginDiagnostics, exchangeSiHubCallback, parseSiHubAuthorization, parseSiHubCallback,
  siHubAttemptState, type SiHubCallbackStage,
} from '../../src/lib/siHubAuthorization'
import { DEDICATED_LOGIN_PROFILE, type EchoFlowLoginResult } from './echoFlowLogin'

type EchoFlowSiHubLoginOptions = {
  serverUrl: string
  localAccessToken: string
  bridgeToken: string
  signal: AbortSignal
  openExternal: (url: string, signal: AbortSignal) => Promise<void>
  onBrowserOpened?: (reopen: () => Promise<boolean>) => void
  onCheck: (check: () => void) => () => void
  onSyncFailed: () => void
  diagnostics?: ReturnType<typeof createSiHubLoginDiagnostics>
}

let activeCallbackReceiver: ((callbackUrl: string) => void) | undefined

// Match the browser client's start budget. The sidecar waits for a previous
// rotation, account validation or revocation before it requests a new ticket.
const requestTimeoutMs = { 'browser-start': 120_000, callback: 70_000, cancel: 10_000 }

export function deliverEchoFlowSiHubCallback(callbackUrl: string): boolean {
  if (!activeCallbackReceiver) return false
  activeCallbackReceiver(callbackUrl)
  return true
}

/** The system browser returns the callback to this process through its registered deep link. */
export async function openEchoFlowSiHubLogin(options: EchoFlowSiHubLoginOptions): Promise<EchoFlowLoginResult> {
  const { serverUrl, localAccessToken, bridgeToken, signal, openExternal, onCheck } = options
  if (signal.aborted) return 'cancelled'
  const diagnostics = options.diagnostics ?? createSiHubLoginDiagnostics()
  const post = (action: keyof typeof requestTimeoutMs, body?: Record<string, string>) => {
    const deadline = AbortSignal.timeout(requestTimeoutMs[action])
    return fetch(serverUrl + '/api/echoflowsihub-app-oauth/' + action, {
      method: 'POST', redirect: 'error',
      signal: action === 'cancel' ? deadline : AbortSignal.any([signal, deadline]),
      headers: {
        Authorization: 'Bearer ' + localAccessToken,
        'x-echoflow-site-session-bridge': bridgeToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
  }

  let state: string | undefined
  let completed = false
  try {
    const response = await post('browser-start')
    const start: unknown = await response.json().catch(() => null)
    if (!response.ok) return signal.aborted ? 'cancelled' : diagnostics.failure('start', response.status, start)
    state = siHubAttemptState(start)
    if (signal.aborted) return 'cancelled'
    const authorization = parseSiHubAuthorization(start, DEDICATED_LOGIN_PROFILE.origin)
    if (!authorization) return diagnostics.failure('start', response.status)
    const { authorize, redirect, expiresAt } = authorization
    const remaining = expiresAt - Date.now()
    if (remaining <= 0) return diagnostics.timeout('start')

    let settled = false
    const browser = new AbortController()
    let resolveOutcome!: (result: EchoFlowLoginResult) => void
    const outcome = new Promise<EchoFlowLoginResult>(resolve => { resolveOutcome = resolve })
    const finish = (result: EchoFlowLoginResult) => {
      if (settled) return
      settled = true
      browser.abort()
      completed = result === 'authenticated' || typeof result === 'object'
      resolveOutcome(result)
    }
    let stage: SiHubCallbackStage = 'return'
    const cancel = () => finish(diagnostics.report(stage, 'cancelled'))
    const timer = setTimeout(() => finish(diagnostics.timeout(stage)), remaining)
    signal.addEventListener('abort', cancel, { once: true })
    let retry: (() => void) | undefined
    const receiveCallback = (value: string) => {
      if (settled || stage !== 'return') return
      const callback = parseSiHubCallback(value, 'desktop')
      if (!callback) return finish(diagnostics.failure('return'))
      // Other browser tabs and previous app processes can still return a valid link.
      if (callback.state !== authorization.state) return
      browser.abort()
      const callbackUrl = redirect.href + callback.search
      exchangeSiHubCallback({
        diagnostics, grantId: authorization.grantId, expiresAt, finish, active: () => !settled, denied: callback.denied,
        async submit() {
          stage = callback.denied ? 'denied' : 'callback'
          const response = await post('callback', { callback: callbackUrl })
          return { status: response.status, body: await response.json().catch(() => null) }
        },
        onSyncFailed(check) {
          stage = 'sync'
          retry = check
          options.onSyncFailed()
        },
      })
    }
    let opening = false
    const openBrowser = async (first = false) => {
      if (opening || browser.signal.aborted) return false
      if (Date.now() >= expiresAt) {
        finish(diagnostics.timeout('return'))
        return false
      }
      opening = true
      try {
        await openExternal(authorize.href, browser.signal)
        if (first && !browser.signal.aborted) options.onBrowserOpened?.(openBrowser)
        return true
      } catch {
        // A second launch can fail while the first tab is still authorizing.
        if (!browser.signal.aborted) {
          const result = diagnostics.report('browser', 'browser_unavailable')
          if (first) finish(result)
        }
        return false
      } finally {
        opening = false
      }
    }
    let unsubscribe: (() => void) | undefined
    try {
      activeCallbackReceiver = receiveCallback
      unsubscribe = onCheck(() => retry?.())
      void openBrowser(true)
      return await outcome
    } finally {
      browser.abort()
      retry = undefined
      unsubscribe?.()
      if (activeCallbackReceiver === receiveCallback) activeCallbackReceiver = undefined
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
    }
  } catch (error) {
    if (signal.aborted) return 'cancelled'
    return diagnostics.failure('start', undefined, error)
  } finally {
    if (state && !completed) {
      // Release the login slot even if revocation is slow. The server only
      // cancels the matching state, so late cleanup cannot cancel a new login.
      void post('cancel', { state }).catch(() => {})
    }
  }
}
