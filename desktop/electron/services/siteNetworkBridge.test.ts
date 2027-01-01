import { afterEach, describe, expect, it, vi } from 'vitest'
import { startSiteNetworkBridge, type SiteNetworkBridge, type SiteNetworkFetch } from './siteNetworkBridge'

const TOKEN = 'bridge-token'
const ORIGIN = 'https://api.echoflowai.cc'
const DEDICATED = 'https://expapi.echoflowai.cc'

let bridge: SiteNetworkBridge | null = null

afterEach(() => {
  bridge?.close()
  bridge = null
})

async function start(forward: SiteNetworkFetch, allowedOrigins = [ORIGIN]) {
  bridge = await startSiteNetworkBridge({ token: TOKEN, allowedOrigins, forward })
  return bridge
}

function post(url: string, body: unknown, token: string | null = TOKEN) {
  return fetch(`${url}/fetch`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { 'x-echoflow-site-bridge': token }),
    },
    body: JSON.stringify(body),
  })
}

describe('site network bridge', () => {
  it('forwards a gateway call and hands back the upstream status and body', async () => {
    const forward = vi.fn<SiteNetworkFetch>(async () => new Response('{"success":true}', { status: 200 }))
    const started = await start(forward)

    const response = await post(started.url, {
      url: `${ORIGIN}/api/user/self`,
      method: 'GET',
      headers: { 'New-Api-User': '851842' },
    })

    expect(await response.json()).toEqual({ status: 200, body: '{"success":true}' })
    const [target, init] = forward.mock.calls[0]!
    expect(target).toBe(`${ORIGIN}/api/user/self`)
    expect(init.method).toBe('GET')
    // The sign-in window's own network identity is the point of the bridge.
    expect(init.credentials).toBe('include')
    expect(init.redirect).toBe('error')
  })

  it('relays only the two retry hints from a rate limited request', async () => {
    const started = await start(async () => new Response('{}', {
      status: 429, headers: { 'Retry-After': '60', 'Retry-After-Ms': '60000', 'Set-Cookie': 'fixture=secret' },
    }))
    const response = await post(started.url, { url: ORIGIN + '/api/user/self', method: 'GET' })
    expect(await response.json()).toEqual({ status: 429, body: '{}', retryAfter: '60', retryAfterMs: '60000' })
  })

  it('refuses a call without the shared token and never reaches the gateway', async () => {
    const forward = vi.fn<SiteNetworkFetch>(async () => new Response('{}'))
    const started = await start(forward)

    const response = await post(started.url, { url: `${ORIGIN}/api/user/self` }, null)

    expect(response.status).toBe(401)
    expect(forward).not.toHaveBeenCalled()
  })

  it('refuses a host outside the EchoFlow gateways', async () => {
    const forward = vi.fn<SiteNetworkFetch>(async () => new Response('{}'))
    const started = await start(forward)

    const response = await post(started.url, { url: 'https://example.com/steal' })

    expect(response.status).toBe(403)
    expect(forward).not.toHaveBeenCalled()
  })

  it('drops a forwarded Cookie header so the session jar stays the credential', async () => {
    const forward = vi.fn<SiteNetworkFetch>(async () => new Response('{}'))
    const started = await start(forward)

    await post(started.url, {
      url: `${ORIGIN}/api/user/self`,
      headers: { Cookie: 'session=stale', 'New-Api-User': '851842' },
    })

    const headers = forward.mock.calls[0]![1].headers as Headers
    expect(headers.get('cookie')).toBeNull()
    expect(headers.get('new-api-user')).toBe('851842')
  })

  it('forwards a main-station batch PUT through the signed-in Chromium partition exactly once', async () => {
    const forward = vi.fn<SiteNetworkFetch>(async () => Response.json({ success: true }))
    const started = await start(forward, [ORIGIN, DEDICATED])
    const url = ORIGIN + '/api/token/batch'
    const body = JSON.stringify({ ids: [42], update_fields: ['routing_priority'], routing_priority: 'speed' })
    const response = await post(started.url, {
      url, method: 'PUT', body,
      headers: { Cookie: 'stale', 'New-Api-User': '7', 'X-Forwarded-Host': 'api.echoflowai.cc', 'Cache-Control': 'no-store' },
    })
    expect(await response.json()).toEqual({ status: 200, body: '{"success":true}' })
    expect(forward).toHaveBeenCalledTimes(1)
    expect(forward).toHaveBeenCalledWith(url, expect.objectContaining({
      method: 'PUT', body, credentials: 'include', redirect: 'error',
    }))
    const headers = new Headers(forward.mock.calls[0]![1].headers)
    expect(headers.get('new-api-user')).toBe('7')
    expect(headers.get('x-forwarded-host')).toBe('api.echoflowai.cc')
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.has('cookie')).toBe(false)
    expect(headers.has('x-echoflow-site-bridge')).toBe(false)
  })

  it('limits PUT to the exact allowed main origin and batch path', async () => {
    const forward = vi.fn<SiteNetworkFetch>()
    const started = await start(forward, [ORIGIN, DEDICATED])
    const allowed = { url: ORIGIN + '/api/token/batch', method: 'PUT', body: '{}' }
    for (const url of [
      DEDICATED + '/api/token/batch', ORIGIN + '/api/token/', ORIGIN + '/api/token/42/reset_key',
      allowed.url + '/', allowed.url + '?mode=other', allowed.url + '#other',
      ORIGIN + '/api/user/../token/batch', 'https://user@api.echoflowai.cc/api/token/batch',
    ]) {
      expect((await post(started.url, { ...allowed, url })).ok).toBe(false)
    }
    for (const headers of [
      { Origin: DEDICATED }, { 'X-Forwarded-Host': 'expapi.echoflowai.cc' },
      { Host: 'expapi.echoflowai.cc' }, { Origin: DEDICATED, origin: ORIGIN },
      { 'X-HTTP-Method-Override': 'DELETE' }, { Authorization: 'Bearer fixture' },
    ]) {
      expect((await post(started.url, { ...allowed, headers })).ok).toBe(false)
    }
    const wrongOrigin = await fetch(started.url + '/fetch', {
      method: 'POST', headers: { 'x-echoflow-site-bridge': TOKEN, Origin: DEDICATED },
      body: JSON.stringify(allowed),
    })
    expect(wrongOrigin.status).toBe(403)
    expect((await post(started.url, { ...allowed, method: 'DELETE' })).ok).toBe(false)
    expect((await post(started.url, allowed, null)).status).toBe(401)
    expect(forward).not.toHaveBeenCalled()
  })

  it('honors the configured origin allowlist for batch PUT and relays an upstream refusal without retry', async () => {
    const forward = vi.fn<SiteNetworkFetch>(async () => new Response('denied', { status: 403 }))
    const restricted = await start(forward, [DEDICATED])
    const payload = { url: ORIGIN + '/api/token/batch', method: 'PUT', body: '{}' }
    expect((await post(restricted.url, payload)).status).toBe(403)
    expect(forward).not.toHaveBeenCalled()
    restricted.close()
    const enabled = await start(forward)
    const response = await post(enabled.url, payload)
    expect(await response.json()).toEqual({ status: 403, body: 'denied' })
    expect(forward).toHaveBeenCalledOnce()
  })
})
