import { connectionSignal } from '@/api/connectionLifetime'
import { captureDesktopAuthCleanup, echoflowApi, type EchoFlowDesktopAuthStatus } from '@/api/echoflow'
import { getDesktopHost } from '@/lib/desktopHost'

export type MainBrowserPhase = 'opening' | 'waiting' | 'reopening' | 'reopenFailed' | 'popupBlocked' | 'confirming' | 'polling'
type Result = EchoFlowDesktopAuthStatus | { status: 'browser_unavailable' } | { status: 'popup_blocked' }
  | { status: 'request_failed'; cause: unknown }

// A website sign-in can end at /console. Keep the original request alive until
// the user approves it, cancels, or the local listener reports a terminal state.
export function startMainStationBrowserLogin(onPhase: (phase: MainBrowserPhase) => void) {
  const owner = connectionSignal()
  const host = getDesktopHost()
  const cleanupOriginal = captureDesktopAuthCleanup()
  let request: Awaited<ReturnType<typeof echoflowApi.startDesktopAuth>> | undefined
  let phase: MainBrowserPhase = 'opening'
  let timer: ReturnType<typeof setInterval> | undefined
  let settled = false
  let checking = false
  let resumeRequested = false
  let blank: Window | null = null
  let failures = 0
  let resolve!: (result: Result) => void
  const result = new Promise<Result>(done => { resolve = done })

  function update(next: MainBrowserPhase) {
    if (settled || phase === next) return
    phase = next
    onPhase(next)
  }

  // Browsers require a user gesture. Reserve a blank tab before awaiting the
  // registration or status check, and release it if navigation is unnecessary.
  function reserveTab() {
    if (host.isDesktop || host.kind !== 'browser') return true
    try {
      blank = window.open('', '_blank')
      if (blank) blank.opener = null
      return !!blank
    } catch {
      discardTab()
      return false
    }
  }

  function discardTab() {
    blank?.close()
    blank = null
  }

  async function cancelRequest() {
    if (!request) return 'cancelled'
    try {
      if (owner.aborted) {
        await cleanupOriginal?.(request.attemptId)
        return 'cancelled'
      }
      const status = await echoflowApi.cancelDesktopAuth(request.attemptId)
      return status.status
    } catch {
      return 'unknown'
    }
  }

  function finish(outcome: Result) {
    if (settled) return
    settled = true
    clearInterval(timer)
    discardTab()
    owner.removeEventListener('abort', cancel)
    resolve(outcome)
  }

  function cancel() {
    if (settled) return Promise.resolve('unknown')
    finish({ status: 'cancelled' })
    return cancelRequest()
  }

  async function launch(url: string, reopening: boolean) {
    try {
      if (blank) {
        if (blank.closed) throw new Error('Login tab closed')
        blank.location.replace(url)
        blank = null
      } else await host.shell.open(url)
      if (phase !== 'confirming') update('waiting')
    } catch {
      if (settled || phase === 'confirming') return
      discardTab()
      if (reopening) update('reopenFailed')
      else {
        finish({ status: 'browser_unavailable' })
        void cancelRequest()
      }
    }
  }

  async function check() {
    if (settled || checking || !request) return
    checking = true
    const resume = resumeRequested
    resumeRequested = false
    try {
      const status = await echoflowApi.desktopAuthStatus(request.attemptId)
      if (settled) return
      failures = 0
      if (status.status !== 'pending') return finish(status)
      // A pending reply can predate server-side completion. The server owns
      // expiry, and older listeners do not report whether the code arrived.
      if (status.callbackReceived !== false || Date.now() >= request.expiresAt) {
        discardTab()
        resumeRequested = false
        return update(status.callbackReceived ? 'confirming' : 'polling')
      }
      if (!resume || phase !== 'reopening') return
      // Polling continues independently of the OS browser launch.
      void launch(request.authUrl, true)
    } catch (cause) {
      if (settled) return
      if (++failures >= 3) {
        finish({ status: 'request_failed', cause })
        void cancelRequest()
      } else if (resume) {
        discardTab()
        update('reopenFailed')
      }
    } finally {
      checking = false
      if (resumeRequested && phase !== 'confirming') void check()
    }
  }

  function resume() {
    if (settled || (phase !== 'waiting' && phase !== 'reopenFailed' && phase !== 'popupBlocked')) return
    if (!reserveTab()) return update('popupBlocked')
    update('reopening')
    resumeRequested = true
    void check()
  }

  async function start() {
    try {
      request = await echoflowApi.startDesktopAuth()
      if (settled) {
        void cancelRequest()
        return
      }
      timer = setInterval(check, 2000)
      void launch(request.authUrl, false)
    } catch (cause) {
      finish({ status: 'request_failed', cause })
    }
  }

  if (owner.aborted) void cancel()
  else if (!reserveTab()) finish({ status: 'popup_blocked' })
  else {
    owner.addEventListener('abort', cancel, { once: true })
    void start()
  }
  return { result, cancel, resume }
}
