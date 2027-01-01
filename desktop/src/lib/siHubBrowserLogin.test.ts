import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import registration from '../../../src/server/__tests__/fixtures/echoflowsihub-oauth-app.json'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import {
  ECHOFLOW_BASE_URLS, echoflowApi, type EchoFlowSiHubBrowserAuthResult, type EchoFlowSiHubBrowserAuthStart,
} from '@/api/echoflow'
import { startSiHubBrowserLogin } from './siHubBrowserLogin'

const state = 'b'.repeat(43)
const redirectUri = registration.redirect_uri
const redirectOrigin = new URL(redirectUri).origin
const callback = redirectUri + '?code=fixture-code&state=' + state

function startResponse(expiresAt = Date.now() + 300_000) {
  const url = new URL('/app-oauth/authorize', ECHOFLOW_BASE_URLS.dedicated)
  url.search = new URLSearchParams({
    response_type: 'code', state, client_id: registration.client_id, redirect_uri: redirectUri,
    scope: registration.required.join(' '), code_challenge_method: 'S256', code_challenge: 'c'.repeat(43),
  }).toString()
  return { state, redirectUri, authorizeUrl: url.href, expiresAt }
}

function startLogin() {
  const popup = { location: { href: '' }, closed: false, close: vi.fn(), postMessage: vi.fn() }
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
  const retry = vi.fn<(_retry: () => void) => void>()
  const login = startSiHubBrowserLogin(retry)
  function receive(value = callback, origin = redirectOrigin) {
    window.dispatchEvent(new MessageEvent('message', {
      source: popup as unknown as Window, origin,
      data: { source: 'echoflow-sihub-oauth', callback: value },
    }))
  }
  return { ...login, popup, retry, receive }
}

describe('SiHub local browser authorization', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(echoflowApi, 'echoflowsihubBrowserStart').mockResolvedValue(startResponse())
    vi.spyOn(echoflowApi, 'echoflowsihubBrowserCancel').mockResolvedValue({ ok: true })
    vi.spyOn(echoflowApi, 'echoflowsihubBrowserCallback').mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('returns the grant reserved for this popup only after the callback succeeds', async () => {
    const grantId = crypto.randomUUID()
    vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockResolvedValueOnce({ ...startResponse(), grantId })
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    login.receive()
    await expect(login.result).resolves.toEqual({ status: 'authenticated', grantId })
    login.close(false)
    expect(echoflowApi.echoflowsihubBrowserCancel).not.toHaveBeenCalled()
  })

  it('returns no_models once for a verified empty browser callback without exposing the response', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockResolvedValueOnce({ ...startResponse(), grantId: crypto.randomUUID() })
    vi.mocked(echoflowApi.echoflowsihubBrowserCallback).mockRejectedValueOnce(
      new ApiError(409, { error: 'no_models', detail: 'fixture-sensitive' }),
    )
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    login.receive()
    await expect(login.result).resolves.toBe('no_models')
    login.receive()
    login.close(true)
    expect(login.retry).not.toHaveBeenCalled()
    expect(echoflowApi.echoflowsihubBrowserCallback).toHaveBeenCalledOnce()
    expect(echoflowApi.echoflowsihubBrowserCancel).toHaveBeenCalledExactlyOnceWith(state)
    expect(warn.mock.calls).toEqual([['[SiHub OAuth] {"stage":"callback","result":"no_models","status":409}']])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports a blocked popup without creating a pending OAuth grant', async () => {
    vi.spyOn(window, 'open').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError') })
    const login = startSiHubBrowserLogin(vi.fn())
    await expect(login.result).resolves.toBe('popup_blocked')
    expect(echoflowApi.echoflowsihubBrowserStart).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['start', 'return', 'sync'] as const)('drops the old popup at connection change during %s', async stage => {
    vi.mocked(echoflowApi.echoflowsihubBrowserCallback).mockResolvedValueOnce({ pending: true, syncFailed: true })
    const login = startLogin()
    if (stage !== 'start') await vi.advanceTimersByTimeAsync(0)
    if (stage === 'sync') {
      login.receive()
      await vi.advanceTimersByTimeAsync(0)
      expect(login.retry).toHaveBeenCalledOnce()
    }
    endConnection()
    await vi.advanceTimersByTimeAsync(0)
    login.receive()
    login.retry.mock.calls[0]?.[0]()
    login.close(true)
    await expect(login.result).resolves.toBe('cancelled')
    if (stage === 'start') expect(login.popup.location.href).toBe('')
    expect(login.popup.close).toHaveBeenCalledOnce()
    expect(echoflowApi.echoflowsihubBrowserCallback).toHaveBeenCalledTimes(stage === 'sync' ? 1 : 0)
    expect(echoflowApi.echoflowsihubBrowserCancel).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('binds both the ready handshake and the callback to the exact popup and registered origin', async () => {
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    const source = login.popup as unknown as Window
    const previousOrigin = 'https://code.echoflow.cn'
    const previousCallback = previousOrigin + '/oauth/callback?code=fixture-code&state=' + state
    const ready = { source: 'echoflow-sihub-oauth-ready' }
    const response = { source: 'echoflow-sihub-oauth', callback }
    for (const data of [ready, response]) {
      window.dispatchEvent(new MessageEvent('message', { data, source: window, origin: redirectOrigin }))
      window.dispatchEvent(new MessageEvent('message', { data, source, origin: 'https://other.invalid' }))
      window.dispatchEvent(new MessageEvent('message', { data, source, origin: previousOrigin }))
    }
    login.receive(previousCallback, previousOrigin)
    login.receive(previousCallback)
    expect(login.popup.postMessage).not.toHaveBeenCalled()
    expect(echoflowApi.echoflowsihubBrowserCallback).not.toHaveBeenCalled()
    window.dispatchEvent(new MessageEvent('message', { data: ready, source, origin: redirectOrigin }))
    expect(login.popup.postMessage).toHaveBeenCalledExactlyOnceWith({ source: 'echoflow-sihub-oauth-request', state }, redirectOrigin)
    login.receive()
    login.popup.closed = true
    await expect(login.result).resolves.toBe('authenticated')
    login.close(false)
    expect(echoflowApi.echoflowsihubBrowserCallback).toHaveBeenCalledExactlyOnceWith(callback)
    expect(echoflowApi.echoflowsihubBrowserCancel).not.toHaveBeenCalled()
  })

  it('recognizes the local API client timeout before opening the authorization page', async () => {
    vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockRejectedValueOnce(new Error('Request timed out after 120s'))
    const login = startLogin()
    await expect(login.result).resolves.toBe('timeout')
    login.close(true)
    expect(login.popup.location.href).toBe('')
    expect(echoflowApi.echoflowsihubBrowserCallback).not.toHaveBeenCalled()
  })

  it.each([
    ['not_configured', 'not_configured'],
    ['invalid_redirect_uri', 'invalid_redirect_uri'],
    ['handoff_not_configured', 'handoff_not_configured'],
    ['cancelled', 'cancelled'],
    ['timeout', 'timeout'],
    ['fixture-sensitive-detail', 'failed'],
  ])('maps a rejected start to a safe result for %s', async (error, expected) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockRejectedValueOnce(new ApiError(503, { error }))
    const login = startLogin()
    await expect(login.result).resolves.toBe(expected)
    login.close(true)
    expect(login.popup.location.href).toBe('')
    expect(login.popup.close).toHaveBeenCalledOnce()
    expect(echoflowApi.echoflowsihubBrowserCancel).not.toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('fixture-sensitive-detail')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    { ok: 'true' },
    { ok: true, pending: true },
    { pending: false, syncFailed: true },
    { pending: true, syncFailed: 'true' },
    { pending: true, syncFailed: true, ok: true },
    null,
  ])('stops for a status read on an ambiguous receipt %j', async body => {
    vi.mocked(echoflowApi.echoflowsihubBrowserCallback).mockResolvedValueOnce(body as unknown as EchoFlowSiHubBrowserAuthResult)
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    login.receive()
    await vi.advanceTimersByTimeAsync(0)
    login.close(true)
    await expect(login.result).resolves.toBe('unknown')
    expect(login.retry).not.toHaveBeenCalled()
    expect(echoflowApi.echoflowsihubBrowserCallback).toHaveBeenCalledExactlyOnceWith(callback)
  })

  it('does not authenticate a denial even if a stale success is returned', async () => {
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    login.receive(redirectUri + '?error=access_denied&state=' + state)
    await expect(login.result).resolves.toBe('cancelled')
    login.close(true)
    expect(login.retry).not.toHaveBeenCalled()
    expect(echoflowApi.echoflowsihubBrowserCancel).toHaveBeenCalledExactlyOnceWith(state)
  })

  it('keeps an explicit denial terminal even if the local reply is delayed beyond expiry', async () => {
    vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockResolvedValueOnce(startResponse(Date.now() + 100))
    vi.mocked(echoflowApi.echoflowsihubBrowserCallback).mockImplementationOnce(() =>
      new Promise(resolve => setTimeout(() => resolve({ ok: true }), 200)))
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    login.receive(redirectUri + '?error=access_denied&state=' + state)
    await vi.advanceTimersByTimeAsync(200)
    await expect(login.result).resolves.toBe('cancelled')
    login.close(true)
    expect(login.retry).not.toHaveBeenCalled()
    expect(echoflowApi.echoflowsihubBrowserCancel).toHaveBeenCalledExactlyOnceWith(state)
  })

  it('reconciles an in-flight timeout and ignores its late pending receipt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockResolvedValueOnce(startResponse(Date.now() + 100))
    let release!: (receipt: EchoFlowSiHubBrowserAuthResult) => void
    vi.mocked(echoflowApi.echoflowsihubBrowserCallback).mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    login.receive()
    await vi.advanceTimersByTimeAsync(100)
    await expect(login.result).resolves.toBe('unknown')
    login.close(true)
    release({ pending: true, syncFailed: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(login.retry).not.toHaveBeenCalled()
    expect(echoflowApi.echoflowsihubBrowserCallback).toHaveBeenCalledOnce()
    expect(echoflowApi.echoflowsihubBrowserCancel).toHaveBeenCalledExactlyOnceWith(state)
    const diagnostic = JSON.stringify(warn.mock.calls)
    expect(diagnostic).toContain('callback')
    expect(diagnostic).not.toContain(state)
    expect(diagnostic).not.toContain('fixture-code')
  })

  it.each([
    new TypeError('fixture-sensitive-detail'),
    new ApiError(409, { error: 'grant_changed' }),
    new ApiError(502, null),
  ])('never replays a lost or superseded response', async failure => {
    vi.mocked(echoflowApi.echoflowsihubBrowserCallback).mockRejectedValueOnce(failure)
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    login.receive()
    await expect(login.result).resolves.toBe('unknown')
    login.receive()
    login.close(true)
    expect(login.retry).not.toHaveBeenCalled()
    expect(echoflowApi.echoflowsihubBrowserCallback).toHaveBeenCalledOnce()
  })

  it('accepts exactly one retry per affirmative sync failure, always for the same callback', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const exchange = vi.mocked(echoflowApi.echoflowsihubBrowserCallback)
    exchange.mockResolvedValueOnce({ pending: true, syncFailed: true })
      .mockResolvedValueOnce({ pending: true, syncFailed: true })
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    login.receive(callback.replace(state, 's'.repeat(43)))
    login.receive()
    // The handoff page closes as soon as it has sent the authorization code.
    login.popup.closed = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(echoflowApi.echoflowsihubBrowserCancel).not.toHaveBeenCalled()
    login.receive(callback.replace('fixture-code', 'duplicate'))
    const first = login.retry.mock.calls[0]![0]
    first()
    first()
    await vi.advanceTimersByTimeAsync(0)
    first()
    expect(exchange).toHaveBeenCalledTimes(2)
    login.retry.mock.calls[1]![0]()
    await expect(login.result).resolves.toBe('authenticated')
    login.close(false)
    expect(exchange.mock.calls).toEqual([[callback], [callback], [callback]])
    expect(echoflowApi.echoflowsihubBrowserStart).toHaveBeenCalledOnce()
    expect(echoflowApi.echoflowsihubBrowserCancel).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('[SiHub OAuth] {"stage":"sync","result":"sync_failed"}')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels a late start exactly once when its popup closed before navigation', async () => {
    let release!: (start: EchoFlowSiHubBrowserAuthStart) => void
    vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const login = startLogin()
    login.popup.closed = true
    release(startResponse())
    await vi.advanceTimersByTimeAsync(500)
    await expect(login.result).resolves.toBe('cancelled')
    login.close(true)
    login.close(true)
    expect(login.popup.location.href).toBe('')
    expect(echoflowApi.echoflowsihubBrowserCancel).toHaveBeenCalledExactlyOnceWith(state)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ends a failed popup handoff even when the browser blocks access to the window', async () => {
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    const blocked = () => { throw new DOMException('blocked', 'SecurityError') }
    login.popup.postMessage.mockImplementation(blocked)
    login.popup.close.mockImplementation(blocked)
    window.dispatchEvent(new MessageEvent('message', {
      source: login.popup as unknown as Window, origin: redirectOrigin,
      data: { source: 'echoflow-sihub-oauth-ready' },
    }))
    await vi.advanceTimersByTimeAsync(300_000)
    await expect(login.result).resolves.toBe('failed')
    expect(() => login.close(true)).not.toThrow()
    expect(echoflowApi.echoflowsihubBrowserCancel).toHaveBeenCalledExactlyOnceWith(state)
    expect(echoflowApi.echoflowsihubBrowserCallback).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops polling when a detached popup no longer allows reading its state', async () => {
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    Object.defineProperty(login.popup, 'closed', {
      get() { throw new DOMException('blocked', 'SecurityError') },
    })
    await vi.advanceTimersByTimeAsync(500)
    await expect(login.result).resolves.toBe('failed')
    login.close(true)
    expect(echoflowApi.echoflowsihubBrowserCancel).toHaveBeenCalledExactlyOnceWith(state)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('expires at the supplied deadline and ignores late callbacks and manual retries', async () => {
    vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockResolvedValueOnce(startResponse(Date.now() + 1200))
    vi.mocked(echoflowApi.echoflowsihubBrowserCallback).mockResolvedValueOnce({ pending: true, syncFailed: true })
    const login = startLogin()
    await vi.advanceTimersByTimeAsync(0)
    login.receive()
    await vi.advanceTimersByTimeAsync(1200)
    await expect(login.result).resolves.toBe('timeout')
    login.retry.mock.calls[0]![0]()
    login.receive()
    login.close(true)
    expect(echoflowApi.echoflowsihubBrowserCallback).toHaveBeenCalledOnce()
    expect(echoflowApi.echoflowsihubBrowserCancel).toHaveBeenCalledExactlyOnceWith(state)
    expect(vi.getTimerCount()).toBe(0)
  })
})
