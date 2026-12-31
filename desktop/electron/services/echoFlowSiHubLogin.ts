import { ECHOFLOWSIHUB_APP } from '../../../src/server/services/echoFlowSiHubOAuthConfig'
import { PRODUCT_IDENTITY } from '../../src/lib/productIdentity.generated'
import { DEDICATED_LOGIN_PROFILE, type EchoFlowLoginResult } from './echoFlowLogin'

type EchoFlowSiHubLoginOptions = {
  serverUrl: string
  localAccessToken: string
  bridgeToken: string
  signal: AbortSignal
  openExternal: (url: string) => Promise<void>
  onCheck: (check: () => void) => () => void
  onSyncFailed: () => void
}

let activeCallbackReceiver: ((callbackUrl: string) => void) | undefined
// Only a known prior browser attempt can explain a mismatched state.
const retiredStates: string[] = []

export function deliverEchoFlowSiHubCallback(callbackUrl: string): void {
  activeCallbackReceiver?.(callbackUrl)
}

async function loginFailure(response: Response): Promise<EchoFlowLoginResult> {
  const body = await response.json().catch(() => null) as { error?: string } | null
  const error = body?.error
  if (error === 'not_configured' || error === 'invalid_redirect_uri' || error === 'cancelled') return error
  return 'failed'
}

/** The system browser returns the callback to this process through its registered deep link. */
export async function openEchoFlowSiHubLogin(options: EchoFlowSiHubLoginOptions): Promise<EchoFlowLoginResult> {
  const { serverUrl, localAccessToken, bridgeToken, signal, openExternal, onCheck } = options
  if (signal.aborted) return 'cancelled'
  const post = (action: 'browser-start' | 'cancel' | 'callback', body?: Record<string, string>) =>
    fetch(serverUrl + '/api/echoflowsihub-app-oauth/' + action, {
      // A callback can exchange the code, verify /me, get the channel key and list models.
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(action === 'callback' ? 70_000 : 10_000),
      headers: {
        Authorization: 'Bearer ' + localAccessToken,
        'x-echoflow-site-session-bridge': bridgeToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })

  let state: string | undefined
  let checking = false
  let completed = false
  let settled = false
  try {
    const response = await post('browser-start')
    if (!response.ok) return await loginFailure(response)
    const start = await response.json() as { state: string; authorizeUrl: string; redirectUri: string }
    state = start.state
    if (signal.aborted) return 'cancelled'
    const authorize = new URL(start.authorizeUrl)
    const redirect = new URL(start.redirectUri)
    const params = authorize.searchParams
    const expected = {
      ...ECHOFLOWSIHUB_APP, response_type: 'code', state,
      redirect_uri: redirect.href, code_challenge_method: 'S256',
    }
    if (authorize.origin !== DEDICATED_LOGIN_PROFILE.origin || authorize.pathname !== '/app-oauth/authorize' ||
        authorize.username || authorize.password || authorize.hash || !/^[\w-]{43}$/.test(state) ||
        redirect.href !== new URL('/oauth/callback', PRODUCT_IDENTITY.legacyDocsUrls[0] ?? PRODUCT_IDENTITY.docsUrl).href ||
        [...params].length !== Object.keys(expected).length + 1 ||
        !/^[\w-]{43}$/.test(params.get('code_challenge') ?? '') ||
        Object.entries(expected).some(([name, value]) => params.get(name) !== value)) return 'failed'

    let resolveOutcome!: (result: EchoFlowLoginResult) => void
    const outcome = new Promise<EchoFlowLoginResult>(resolve => { resolveOutcome = resolve })
    const finish = (result: EchoFlowLoginResult) => {
      if (settled) return
      settled = true
      resolveOutcome(result)
    }
    const cancel = () => finish('cancelled')
    const timer = setTimeout(() => finish('failed'), 300_000)
    signal.addEventListener('abort', cancel, { once: true })
    let closed = false
    let callbackUrl: string | undefined
    let syncFailed = false
    const check = async () => {
      if (closed || settled || !callbackUrl || checking || signal.aborted) return
      checking = true
      try {
        const response = await post('callback', { callback: callbackUrl })
        if (closed || settled || signal.aborted) return
        if (response.ok) {
          const result = await response.json() as { ok?: boolean; pending?: boolean; syncFailed?: boolean }
          if (closed || settled || signal.aborted) return
          if (result.pending && result.syncFailed) {
            syncFailed = true
            options.onSyncFailed()
          } else if (result.ok === true) {
            completed = true
            syncFailed = false
            finish('authenticated')
          } else {
            finish('unknown')
          }
        } else {
          finish(await loginFailure(response))
        }
      } catch {
        finish('unknown')
      } finally {
        checking = false
      }
    }
    let ignorePairedCheck = false
    const receiveCallback = (value: string) => {
      if (callbackUrl) {
        // DeepLinkHandler immediately calls onCheck too. A second link must not retry the first grant.
        ignorePairedCheck = true
        queueMicrotask(() => { ignorePairedCheck = false })
        return
      }
      const callback = parseCallback(value)
      if (!callback) return finish('failed')
      if (callback.state !== start.state) {
        if (!retiredStates.includes(callback.state)) finish('failed')
        return
      }
      callbackUrl = redirect.href + callback.search
      void check()
    }
    let unsubscribe: (() => void) | undefined
    try {
      activeCallbackReceiver = receiveCallback
      unsubscribe = onCheck(() => {
        if (ignorePairedCheck) ignorePairedCheck = false
        else if (syncFailed) void check()
      })
      void openExternal(authorize.href).catch(() => finish('failed'))
      return await outcome
    } finally {
      closed = true
      retiredStates.push(start.state)
      if (retiredStates.length > 32) retiredStates.shift()
      unsubscribe?.()
      if (activeCallbackReceiver === receiveCallback) activeCallbackReceiver = undefined
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
    }
  } catch {
    return signal.aborted ? 'cancelled' : 'failed'
  } finally {
    if (state && !completed) await post('cancel', { state }).catch(() => {})
  }
}

function parseCallback(value: string): { state: string; search: string } | undefined {
  if (value.length > 8192) return
  try {
    const callback = new URL(value)
    const params = callback.searchParams
    const callbackState = params.getAll('state')
    const code = params.getAll('code')
    const error = params.getAll('error')
    const validResult = code.length === 1 && Boolean(code[0]) && error.length === 0 &&
      !/[\u0000-\u0020\u007f]/.test(code[0]!) ||
      code.length === 0 && error.length === 1 && error[0] === 'access_denied'
    const valid = callback.protocol === 'echoflowcode:' && callback.hostname === 'oauth' && !callback.port &&
      !callback.username && !callback.password && callback.pathname === '/callback' && !callback.href.includes('#') &&
      callbackState.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(callbackState[0]!) &&
      params.size === 2 && validResult
    if (valid) return { state: callbackState[0]!, search: callback.search }
  } catch {
    return
  }
}
