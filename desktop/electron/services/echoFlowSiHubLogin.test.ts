// @vitest-environment node
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import registration from '../../../src/server/__tests__/fixtures/echoflowsihub-oauth-app.json'
import { DeepLinkHandler } from './deepLinkHandler'
import { EchoFlowLoginViewHost } from './echoFlowLoginView'
import { deliverEchoFlowSiHubCallback, openEchoFlowSiHubLogin } from './echoFlowSiHubLogin'

const state = 's'.repeat(43)
const redirectUri = registration.redirect_uri
const authorize = new URL('https://expapi.echoflowai.cc/app-oauth/authorize')
authorize.search = new URLSearchParams({
  state, redirect_uri: redirectUri, client_id: 'app_81d7e757b3248c5a7a2c', response_type: 'code',
  scope: 'profile email channel:read usage:read balance:read offline_access',
  code_challenge_method: 'S256', code_challenge: 'x'.repeat(43),
}).toString()
const serverUrl = 'http://127.0.0.1:3456'
const route = serverUrl + '/api/echoflowsihub-app-oauth/'
const callback = redirectUri + '?code=fixture-code&state=' + state

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function open(authorizeUrl = authorize.href, startError?: string, redirect = redirectUri, attemptState = state, expiresAt?: number, grantId?: string) {
  const owner = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(), isDestroyed: () => false,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  })
  let loaded!: (url: string) => void
  const loading = new Promise<string>(resolve => { loaded = resolve })
  const makeView = vi.fn(() => { throw new Error('unexpected embedded login') })
  const external = vi.fn(async (url: string) => loaded(url))
  let check: () => void = () => {}
  const unsubscribe = vi.fn()
  let notifyFailure!: () => void
  const syncFailed = new Promise<void>(resolve => { notifyFailure = resolve })
  const onSyncFailed = vi.fn(notifyFailure)
  const host = new EchoFlowLoginViewHost(makeView)
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    if (url === route + 'browser-start' && startError) return Response.json({ error: startError }, { status: 503 })
    if (url === route + 'browser-start') return Response.json({ authorizeUrl, state: attemptState, redirectUri: redirect, expiresAt, grantId })
    return Response.json({ ok: true })
  })
  const result = host.open(owner as unknown as BrowserWindow, 'attempt', null, signal => openEchoFlowSiHubLogin({
    signal, serverUrl, localAccessToken: 'fixture-local', bridgeToken: 'fixture-bridge',
    openExternal: external,
    onSyncFailed,
    onCheck(callback) { check = callback; return unsubscribe },
  }), 'dedicated')
  return { syncFailed, loading, makeView, host, external, request, result, unsubscribe, onSyncFailed, check: () => check() }
}

describe('echoflowsihub external browser', () => {
  it('reports a failed system browser launch immediately and releases the matching grant', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const login = open()
    login.external.mockRejectedValueOnce(new Error('launcher: ' + authorize.href))
    await expect(login.result).resolves.toBe('browser_unavailable')
    expect(login.request.mock.calls.map(([url]) => url)).toEqual([route + 'browser-start', route + 'cancel'])
    expect(deliverEchoFlowSiHubCallback('echoflowcode://oauth/callback?code=fixture&state=' + state)).toBe(false)
    expect(warning).toHaveBeenCalledWith('[SiHub OAuth] {"stage":"browser","result":"browser_unavailable"}')
  })

  it('allows browser-start to wait for the previous rotation and account checks before opening once', async () => {
    vi.useFakeTimers()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms)
      return controller.signal
    })
    const expiresAt = Date.now() + 300_000
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === route + 'browser-start') {
        // A rotation, /me and /channel can each take 15 s before the start broker runs.
        await new Promise(resolve => setTimeout(resolve, 52_000))
        init?.signal?.throwIfAborted()
        return Response.json({ authorizeUrl: authorize.href, state, redirectUri, expiresAt })
      }
      return Response.json({ ok: true })
    })
    const openExternal = vi.fn(async () => {
      deliverEchoFlowSiHubCallback('echoflowcode://oauth/callback?code=fixture-code&state=' + state)
    })
    const result = openEchoFlowSiHubLogin({
      serverUrl, localAccessToken: 'fixture-local', bridgeToken: 'fixture-bridge',
      signal: new AbortController().signal, openExternal, onCheck: () => () => {}, onSyncFailed: vi.fn(),
    })
    vi.advanceTimersByTime(52_000)
    await expect(result).resolves.toBe('authenticated')
    expect(openExternal).toHaveBeenCalledOnce()
    expect(request.mock.calls.map(([url]) => url)).toEqual([route + 'browser-start', route + 'callback'])
  })

  it('launches the browser and sends one complete callback to the local service', async () => {
    const login = open()
    expect(await login.loading).toBe(authorize.href)
    expect(login.makeView).not.toHaveBeenCalled()
    expect(login.request).toHaveBeenCalledTimes(1)
    const handler = new DeepLinkHandler(vi.fn(), login.check)
    handler.handle('echoflowcode://oauth/callback?code=fixture-code&state=' + state)
    handler.handle('echoflowcode://oauth/callback?code=fixture-code&state=' + state)
    handler.handle('echoflowcode://oauth/callback?error=access_denied&state=' + state)
    await expect(login.result).resolves.toBe('authenticated')
    expect(login.unsubscribe).toHaveBeenCalledOnce()
    expect(login.request).toHaveBeenCalledTimes(2)
    expect(login.request).toHaveBeenLastCalledWith(route + 'callback', expect.objectContaining({
      method: 'POST', redirect: 'error', body: JSON.stringify({ callback }),
      headers: expect.objectContaining({ Authorization: 'Bearer fixture-local', 'x-echoflow-site-session-bridge': 'fixture-bridge' }),
    }))
    expect(login.request.mock.calls.map(([url]) => url)).not.toContain(route + 'browser-claim')
  })

  it('returns the pending local grant version without exporting it in the browser URL', async () => {
    const grantId = crypto.randomUUID()
    const login = open(undefined, undefined, undefined, undefined, undefined, grantId)
    expect(await login.loading).toBe(authorize.href)
    deliverEchoFlowSiHubCallback('echoflowcode://oauth/callback?code=fixture-code&state=' + state)
    await expect(login.result).resolves.toEqual({ status: 'authenticated', grantId })
    expect(login.request).toHaveBeenCalledTimes(2)
  })

  it('keeps the attempt open to retry model sync without opening a second browser', async () => {
    const login = open()
    await login.loading
    login.request.mockResolvedValueOnce(Response.json({ pending: true, syncFailed: true }))
    const handler = new DeepLinkHandler(vi.fn(), login.check)
    handler.handle('echoflowcode://oauth/callback?code=fixture-code&state=' + state)
    await login.syncFailed
    expect(login.onSyncFailed).toHaveBeenCalledOnce()
    expect(login.unsubscribe).not.toHaveBeenCalled()
    handler.handle('echoflowcode://oauth/callback?error=access_denied&state=' + state)
    expect(login.request).toHaveBeenCalledTimes(2)
    login.check()
    expect(login.request).toHaveBeenCalledTimes(3)
    await expect(login.result).resolves.toBe('authenticated')
    expect(login.external).toHaveBeenCalledOnce()
    expect(login.request.mock.calls.map(([url]) => url)).toEqual([
      route + 'browser-start', route + 'callback', route + 'callback',
    ])
  })

  it('does not consume a manual retry when another callback arrives in the same turn', async () => {
    const login = open()
    await login.loading
    login.request.mockResolvedValueOnce(Response.json({ pending: true, syncFailed: true }))
    const link = 'echoflowcode://oauth/callback?code=fixture-code&state=' + state
    deliverEchoFlowSiHubCallback(link)
    await login.syncFailed
    deliverEchoFlowSiHubCallback(link)
    expect(login.request).toHaveBeenCalledTimes(2)
    login.check()
    expect(login.request).toHaveBeenCalledTimes(3)
    await expect(login.result).resolves.toBe('authenticated')
  })

  it('rejects a callback for another state and maps access denial to cancellation', async () => {
    const mismatch = open()
    await mismatch.loading
    new DeepLinkHandler(vi.fn()).handle('echoflowcode://oauth/callback?code=fixture-code&state=' + 'x'.repeat(43))
    await Promise.resolve()
    expect(mismatch.request.mock.calls.map(([url]) => url)).toEqual([route + 'browser-start'])
    new DeepLinkHandler(vi.fn()).handle('echoflowcode://oauth/callback?code=matching-code&state=' + state)
    await expect(mismatch.result).resolves.toBe('authenticated')
    expect(mismatch.request.mock.calls.map(([url]) => url)).toEqual([route + 'browser-start', route + 'callback'])
    expect(mismatch.request.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({
      callback: redirectUri + '?code=matching-code&state=' + state,
    }))

    mismatch.request.mockRestore()
    const denied = open()
    await denied.loading
    denied.request.mockResolvedValueOnce(Response.json({ error: 'cancelled' }, { status: 400 }))
    const handler = new DeepLinkHandler(vi.fn(), denied.check)
    handler.handle('echoflowcode://oauth/callback?error=access_denied&state=' + state)
    handler.handle('echoflowcode://oauth/callback?code=late&state=' + state)
    await expect(denied.result).resolves.toBe('cancelled')
    expect(denied.request.mock.calls.map(([url]) => url)).toEqual([
      route + 'browser-start', route + 'callback', route + 'cancel',
    ])
    expect(denied.request.mock.calls[1]?.[1]).toMatchObject({ body: JSON.stringify({
      callback: redirectUri + '?error=access_denied&state=' + state,
    }) })
  })

  it('keeps an explicit denial terminal across a local callback timeout', async () => {
    vi.useFakeTimers()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const login = open(authorize.href, undefined, redirectUri, state, Date.now() + 100)
    await login.loading
    login.request.mockImplementationOnce(() => new Promise(resolve => {
      setTimeout(() => resolve(Response.json({ ok: true })), 200)
    }))
    deliverEchoFlowSiHubCallback('echoflowcode://oauth/callback?error=access_denied&state=' + state)
    vi.advanceTimersByTime(200)
    await expect(login.result).resolves.toBe('cancelled')
    expect(warning.mock.calls).toEqual([['[SiHub OAuth] {"stage":"denied","result":"cancelled"}']])
    expect(login.onSyncFailed).not.toHaveBeenCalled()
    expect(login.request.mock.calls.map(([url]) => url)).toEqual([route + 'browser-start', route + 'callback', route + 'cancel'])
  })

  it('reports a rejected current callback immediately', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const login = open()
    await login.loading
    login.request.mockResolvedValueOnce(Response.json({ error: 'invalid_callback', detail: 'fixture-sensitive' }, { status: 400 }))
    new DeepLinkHandler(vi.fn(), login.check).handle('echoflowcode://oauth/callback?code=invalid&state=' + state)
    await expect(login.result).resolves.toBe('failed')
    expect(login.request.mock.calls.map(([url]) => url)).toEqual([route + 'browser-start', route + 'callback', route + 'cancel'])
    const diagnostic = JSON.stringify(warn.mock.calls)
    expect(diagnostic).toContain('callback')
    expect(diagnostic).toContain('400')
    expect(diagnostic).not.toContain(state)
    expect(diagnostic).not.toContain('fixture-')
    expect(diagnostic).not.toContain('code=')
  })

  it.each(['error=server_error', 'error=access_denied&code=mixed', 'error=access_denied&error=access_denied'])(
    'fails immediately when the login receiver gets invalid current parameters: %s', async params => {
      const login = open()
      await login.loading
      deliverEchoFlowSiHubCallback('echoflowcode://oauth/callback?' + params + '&state=' + state)
      await expect(login.result).resolves.toBe('failed')
      expect(login.request.mock.calls.map(([url]) => url)).toEqual([route + 'browser-start', route + 'cancel'])
    },
  )

  it.each(['cancel', 'timeout'])('discards the pending session on %s and ignores its late callbacks after restart', async action => {
    vi.useFakeTimers()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal)
    const previous = action.padEnd(43, '_')
    const login = open(authorize.href.replace(state, previous), undefined, redirectUri, previous)
    await login.loading
    if (action === 'cancel') login.host.cancel('attempt')
    if (action === 'timeout') vi.advanceTimersByTime(300_000)
    await expect(login.result).resolves.toBe(action === 'timeout' ? 'timeout' : 'cancelled')
    login.check()
    expect(login.request).toHaveBeenCalledTimes(2)
    expect(login.request).toHaveBeenLastCalledWith(route + 'cancel', expect.objectContaining({ body: JSON.stringify({ state: previous }) }))
    expect(vi.getTimerCount()).toBe(0)

    login.request.mockRestore()
    const next = open()
    await next.loading
    const handler = new DeepLinkHandler(vi.fn(), next.check)
    const stale = action === 'cancel' ? 'code=stale' : 'error=access_denied'
    handler.handle('echoflowcode://oauth/callback?' + stale + '&state=' + previous)
    vi.advanceTimersByTime(0)
    expect(next.request.mock.calls.map(([url]) => url)).toEqual([route + 'browser-start'])
    handler.handle('echoflowcode://oauth/callback?code=fresh&state=' + state)
    await expect(next.result).resolves.toBe('authenticated')
    expect(next.request).toHaveBeenCalledTimes(2)
    expect(next.request).toHaveBeenLastCalledWith(route + 'callback', expect.objectContaining({
      body: JSON.stringify({ callback: redirectUri + '?code=fresh&state=' + state }),
    }))
  })

  it.each(['state', 'code_challenge_method', 'client_id', 'scope'])('rejects a duplicate or incorrect %s', async name => {
    const url = new URL(authorize)
    if (name === 'state') url.searchParams.append(name, state)
    else url.searchParams.set(name, 'wrong')
    const login = open(url.href)
    await expect(login.result).resolves.toBe('failed')
    expect(login.external).not.toHaveBeenCalled()
  })

  it.each([
    'profile models:read inference:invoke offline_access',
    'profile channel:read usage:read balance:read offline_access',
    'profile email channel:read usage:read balance:read offline_access models:read',
  ])('blocks unregistered permissions before opening the browser: %s', async scope => {
    const url = new URL(authorize)
    url.searchParams.set('scope', scope)
    const login = open(url.href)
    await expect(login.result).resolves.toBe('failed')
    expect(login.external).not.toHaveBeenCalled()
  })

  it('rejects a different authorization origin before opening the browser', async () => {
    const login = open(authorize.href.replace('expapi.', 'other.'))
    await expect(login.result).resolves.toBe('failed')
    expect(login.makeView).not.toHaveBeenCalled()
  })

  it('pins the registered redirect even when both URLs returned by the sidecar agree', async () => {
    const url = new URL(authorize)
    const redirect = 'https://other.example/oauth/callback'
    url.searchParams.set('redirect_uri', redirect)
    const login = open(url.href, undefined, redirect)
    await expect(login.result).resolves.toBe('failed')
    expect(login.makeView).not.toHaveBeenCalled()
  })

  it('cancels before opening the browser when both sidecar fields use the previous redirect', async () => {
    const url = new URL(authorize)
    const previousRedirectUri = 'https://code.echoflow.cn/oauth/callback'
    url.searchParams.set('redirect_uri', previousRedirectUri)
    const login = open(url.href, undefined, previousRedirectUri)
    login.external.mockRejectedValueOnce(new Error('unexpected browser launch'))
    await expect(login.result).resolves.toBe('failed')
    expect(login.external).not.toHaveBeenCalled()
    expect(login.makeView).not.toHaveBeenCalled()
    expect(login.request.mock.calls.map(([url]) => url)).toEqual([route + 'browser-start', route + 'cancel'])
    expect(login.request).toHaveBeenLastCalledWith(route + 'cancel', expect.objectContaining({
      body: JSON.stringify({ state }),
    }))
  })

  it.each(['not_configured', 'invalid_redirect_uri', 'handoff_not_configured', 'timeout'])('reports %s before creating a login window', async code => {
    const login = open(authorize.href, code)
    await expect(login.result).resolves.toBe(code)
    expect(login.makeView).not.toHaveBeenCalled()
  })

  it('keeps arbitrary server error text out of the renderer', async () => {
    const login = open(authorize.href, 'fixture-sensitive-detail')
    await expect(login.result).resolves.toBe('failed')
  })

  it.each([0, 700])('honors the server lifetime (%i ms) including during a sync retry', async remaining => {
    vi.useFakeTimers()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const login = open(authorize.href, undefined, redirectUri, state, Date.now() + remaining)
    if (remaining > 0) {
      await login.loading
      login.request.mockResolvedValueOnce(Response.json({ pending: true, syncFailed: true }))
      deliverEchoFlowSiHubCallback('echoflowcode://oauth/callback?code=fixture-code&state=' + state)
      await login.syncFailed
      vi.advanceTimersByTime(remaining)
    } else {
      // An already expired response settles during start, without a timer.
      await login.result
      expect(login.external).not.toHaveBeenCalled()
    }
    login.check()
    login.host.cancel('attempt')
    await expect(login.result).resolves.toBe('timeout')
    expect(login.external).toHaveBeenCalledTimes(remaining > 0 ? 1 : 0)
    expect(login.request.mock.calls.map(([url]) => url)).toEqual(
      remaining > 0 ? [route + 'browser-start', route + 'callback', route + 'cancel'] : [route + 'browser-start', route + 'cancel'],
    )
    const diagnostic = JSON.stringify(warning.mock.calls)
    expect(diagnostic).toContain('timeout')
    expect(diagnostic).not.toContain('fixture-')
    expect(diagnostic).not.toContain(state)
  })

  it.each([
    { ok: true, pending: true },
    { pending: 'true', syncFailed: true },
    { error: 'grant_changed' },
  ])('reconciles ambiguous or superseded callbacks without replaying %j', async response => {
    const login = open()
    await login.loading
    const status = 'error' in response ? 409 : 200
    login.request.mockResolvedValueOnce(Response.json(response, { status }))
    deliverEchoFlowSiHubCallback('echoflowcode://oauth/callback?code=fixture-code&state=' + state)
    await new Promise(resolve => setTimeout(resolve, 0))
    login.check()
    login.host.cancel('attempt')
    await expect(login.result).resolves.toBe('unknown')
    expect(login.onSyncFailed).not.toHaveBeenCalled()
    expect(login.request.mock.calls.map(([url]) => url)).toEqual([route + 'browser-start', route + 'callback', route + 'cancel'])
  })

  it('ignores an old callback when its response arrives after cancellation', async () => {
    const login = open()
    await login.loading
    let release!: (response: Response) => void
    login.request.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    deliverEchoFlowSiHubCallback('echoflowcode://oauth/callback?code=fixture-code&state=' + state)
    login.host.cancel('attempt')
    await expect(login.result).resolves.toBe('cancelled')
    release(Response.json({ pending: true, syncFailed: true }))
    await Promise.resolve()
    login.check()
    expect(login.onSyncFailed).not.toHaveBeenCalled()
    expect(login.request.mock.calls.map(([url]) => url)).toEqual([route + 'browser-start', route + 'callback', route + 'cancel'])
  })
})
