import { ApiError } from '@/api/client'
import { connectionSignal } from '@/api/connectionLifetime'
import { ECHOFLOW_BASE_URLS, echoflowApi } from '@/api/echoflow'
import type { EchoFlowLoginResult } from '@/lib/desktopHost/types'
import {
  createSiHubLoginDiagnostics, exchangeSiHubCallback, parseSiHubAuthorization, parseSiHubCallback,
  siHubAttemptState, type SiHubCallbackStage,
} from './siHubAuthorization'

export type SiHubLoginResult = EchoFlowLoginResult | 'popup_blocked'

function openPopup() {
  try {
    return window.open('', '_blank')
  } catch {
    return null
  }
}

/** Own the popup from the click through the last read of the saved account. */
export function startSiHubBrowserLogin(onSyncFailed: (retry: () => void) => void) {
  const owner = connectionSignal()
  const diagnostics = createSiHubLoginDiagnostics()
  const popup = openPopup()
  let state: string | undefined
  let stage: SiHubCallbackStage = 'return'
  let closed = false
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let watch: ReturnType<typeof setInterval> | undefined
  let receive: ((event: MessageEvent) => void) | undefined
  let resolve!: (result: SiHubLoginResult) => void
  const result = new Promise<SiHubLoginResult>(done => { resolve = done })
  // The API client already points at the replacement host when this signal fires.
  const disconnected = () => close(false)

  function finish(outcome: SiHubLoginResult) {
    if (settled) return
    settled = true
    clearTimeout(timer)
    clearInterval(watch)
    owner.removeEventListener('abort', disconnected)
    if (receive) window.removeEventListener('message', receive)
    resolve(outcome)
  }

  function close(cancel: boolean) {
    if (closed) return
    closed = true
    finish('cancelled')
    if (cancel && state && !owner.aborted) void echoflowApi.echoflowsihubBrowserCancel(state).catch(() => {})
    try {
      if (popup && !popup.closed) popup.close()
    } catch {
      // A cross-origin navigation can detach the popup before local cleanup.
    }
  }

  async function open() {
    if (!popup) return finish(diagnostics.report('start', 'popup_blocked'))
    watch = setInterval(() => {
      try {
        if (popup.closed) {
          diagnostics.report(state ? 'return' : 'start', 'cancelled')
          close(true)
        }
      } catch {
        finish(diagnostics.failure('return'))
      }
    }, 500)
    try {
      const start = await echoflowApi.echoflowsihubBrowserStart()
      state = siHubAttemptState(start)
      if (settled) {
        if (state && !owner.aborted) void echoflowApi.echoflowsihubBrowserCancel(state).catch(() => {})
        return
      }
      if (popup.closed) return close(true)
      const authorization = parseSiHubAuthorization(start, ECHOFLOW_BASE_URLS.dedicated)
      if (!authorization) return finish(diagnostics.failure('start'))
      const { authorize, redirect, expiresAt } = authorization
      const remaining = expiresAt - Date.now()
      if (remaining <= 0) return finish(diagnostics.timeout('start'))
      receive = event => {
        if (settled || stage !== 'return' || event.source !== popup || event.origin !== redirect.origin) return
        const data = event.data
        if (data?.source === 'echoflow-sihub-oauth-ready') {
          try {
            popup.postMessage({ source: 'echoflow-sihub-oauth-request', state }, redirect.origin)
          } catch {
            finish(diagnostics.failure('return'))
          }
          return
        }
        if (data?.source !== 'echoflow-sihub-oauth' || typeof data.callback !== 'string') return
        const received = parseSiHubCallback(data.callback, 'browser')
        if (!received || received.state !== state) return
        const callback = redirect.href + received.search
        clearInterval(watch)
        exchangeSiHubCallback({
          diagnostics, grantId: authorization.grantId, expiresAt, finish, active: () => !settled, denied: received.denied,
          async submit() {
            stage = received.denied ? 'denied' : 'callback'
            try {
              return { body: await echoflowApi.echoflowsihubBrowserCallback(callback) }
            } catch (error) {
              if (error instanceof ApiError) return { status: error.status, body: error.body }
              throw error
            }
          },
          onSyncFailed(retry) {
            stage = 'sync'
            onSyncFailed(retry)
          },
        })
      }
      window.addEventListener('message', receive)
      timer = setTimeout(() => finish(diagnostics.timeout(stage)), remaining)
      popup.location.href = authorize.href
    } catch (error) {
      if (settled) return
      if (error instanceof ApiError) return finish(diagnostics.failure('start', error.status, error.body))
      finish(diagnostics.failure('start', undefined, error))
    }
  }

  owner.addEventListener('abort', disconnected, { once: true })
  if (owner.aborted) disconnected()
  else void open()
  return { result, close }
}
