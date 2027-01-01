import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAuthToken, getBaseUrl, setApiConnection } from '@/api/client'
import { echoflowApi } from '@/api/echoflow'
import { browserHost } from './desktopHost/browserHost'
import { startMainStationBrowserLogin } from './mainStationBrowserLogin'

const first = 'http://127.0.0.1:15391'
const second = 'http://127.0.0.1:15392'
const original = { url: getBaseUrl(), token: getAuthToken(), host: window.desktopHost }
const request = {
  attemptId: 'main-attempt', authUrl: 'https://api.echoflowai.cc/desktop-login?request=fixture1', expiresAt: Date.now() + 300_000,
}

function popup() {
  return { opener: window, closed: false, location: { replace: vi.fn() }, close: vi.fn() }
}

describe('Main browser approval ownership', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setApiConnection(first, 'fixture-a')
    window.desktopHost = browserHost
    vi.spyOn(echoflowApi, 'cancelDesktopAuth').mockResolvedValue({ status: 'cancelled' })
  })

  afterEach(() => {
    setApiConnection(original.url, original.token)
    window.desktopHost = original.host
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each([true, false])('cancels only the original listener when switching away and back (start pending: %s)', async pending => {
    const outbound = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ status: 'cancelled' }))
    window.desktopHost = { ...browserHost, kind: 'electron', isDesktop: true,
      shell: { ...browserHost.shell, open: vi.fn().mockResolvedValue(undefined) } }
    const start = Promise.withResolvers<typeof request>()
    vi.spyOn(echoflowApi, 'startDesktopAuth').mockReturnValue(start.promise)
    const attempt = startMainStationBrowserLogin(vi.fn())
    if (!pending) {
      start.resolve(request)
      await vi.advanceTimersByTimeAsync(1)
    }
    setApiConnection(second, 'fixture-b')
    setApiConnection(first, 'fixture-c')
    if (pending) start.resolve(request)
    await expect(attempt.result).resolves.toEqual({ status: 'cancelled' })
    await vi.advanceTimersByTimeAsync(2100)
    expect(echoflowApi.cancelDesktopAuth).not.toHaveBeenCalled()
    expect(outbound).toHaveBeenCalledExactlyOnceWith(first + '/api/echoflow/desktop-auth-cancel', expect.objectContaining({
      method: 'POST', redirect: 'error', body: JSON.stringify({ attemptId: request.attemptId }),
      headers: expect.objectContaining({ Authorization: 'Bearer fixture-a' }),
    }))
    expect(window.desktopHost.shell.open).toHaveBeenCalledTimes(pending ? 0 : 1)
  })

  it('preopens the local web tab on the click and closes the blank retry if approval already arrived', async () => {
    const initial = popup()
    const retry = popup()
    const open = vi.spyOn(window, 'open').mockReturnValueOnce(initial as unknown as Window).mockReturnValueOnce(retry as unknown as Window)
    const start = Promise.withResolvers<typeof request>()
    vi.spyOn(echoflowApi, 'startDesktopAuth').mockReturnValue(start.promise)
    const status = Promise.withResolvers<{ status: 'pending'; callbackReceived: true }>()
    vi.spyOn(echoflowApi, 'desktopAuthStatus').mockReturnValueOnce(status.promise)
    const attempt = startMainStationBrowserLogin(vi.fn())
    expect(open).toHaveBeenCalledOnce()
    expect(initial.opener).toBeNull()
    start.resolve(request)
    await vi.advanceTimersByTimeAsync(1)
    expect(initial.location.replace).toHaveBeenCalledWith(request.authUrl)
    attempt.resume()
    expect(open).toHaveBeenCalledTimes(2)
    expect(retry.location.replace).not.toHaveBeenCalled()
    status.resolve({ status: 'pending', callbackReceived: true })
    await vi.advanceTimersByTimeAsync(1)
    expect(retry.close).toHaveBeenCalledOnce()
    expect(initial.close).not.toHaveBeenCalled()
    attempt.cancel()
  })

  it('reports blocked browser tabs before registering a new attempt', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    const start = vi.spyOn(echoflowApi, 'startDesktopAuth').mockResolvedValue(request)
    const attempt = startMainStationBrowserLogin(vi.fn())
    expect(start).not.toHaveBeenCalled()
    await expect(attempt.result).resolves.toEqual({ status: 'popup_blocked' })
  })
})
