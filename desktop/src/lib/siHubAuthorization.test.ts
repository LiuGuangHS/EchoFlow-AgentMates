import { describe, expect, it } from 'vitest'
import registration from '../../../src/server/__tests__/fixtures/echoflowsihub-oauth-app.json'
import { createSiHubLoginDiagnostics, parseSiHubAuthorization, parseSiHubCallback } from './siHubAuthorization'

const issuer = 'https://expapi.echoflowai.cc'
const state = 's'.repeat(43)
const redirectUri = registration.redirect_uri
const previousRedirectUri = 'https://code.echoflow.cn/oauth/callback'
const authorize = new URL('/app-oauth/authorize', issuer)
authorize.search = new URLSearchParams({
  client_id: registration.client_id, scope: registration.required.join(' '), response_type: 'code',
  redirect_uri: redirectUri, state, code_challenge_method: 'S256', code_challenge: 'x'.repeat(43),
}).toString()
const start = { state, redirectUri, authorizeUrl: authorize.href }

describe('SiHub authorization protocol', () => {
  it('recognizes no_models only on a local callback conflict', () => {
    const diagnostics = createSiHubLoginDiagnostics(() => {})
    const body = { error: 'no_models' }
    expect(diagnostics.failure('start', 409, body)).toBe('failed')
    expect(diagnostics.failure('return', 409, body)).toBe('failed')
    expect(diagnostics.callbackResult(400, body)).toBe('failed')
    expect(diagnostics.callbackResult(200, body)).toBe('unknown')
    expect(diagnostics.callbackResult(409, { error: 'invalid_catalog' })).toBe('failed')
    expect(diagnostics.callbackResult(409, body)).toBe('no_models')
  })

  it('uses the registered permissions and a bounded lifetime even for a legacy startup reply', () => {
    const now = Date.now()
    const parsed = parseSiHubAuthorization(start, issuer)
    expect(parsed?.authorize.href).toBe(start.authorizeUrl)
    expect(parsed?.redirect.href).toBe(redirectUri)
    expect(parsed?.expiresAt).toBeGreaterThan(now)
    expect(parsed?.expiresAt).toBeLessThanOrEqual(Date.now() + 300_000)
    const expiresAt = now + 8000
    expect(parseSiHubAuthorization({ ...start, expiresAt }, issuer)?.expiresAt).toBe(expiresAt)
    expect(parseSiHubAuthorization({ ...start, expiresAt: now + 9e6 }, issuer)?.expiresAt)
      .toBeLessThanOrEqual(Date.now() + 300_000)
  })

  it('rejects the previous redirect in either or both sidecar fields', () => {
    const previous = new URL(authorize)
    previous.searchParams.set('redirect_uri', previousRedirectUri)
    expect(parseSiHubAuthorization({ ...start, authorizeUrl: previous.href }, issuer)).toBeUndefined()
    expect(parseSiHubAuthorization({ ...start, redirectUri: previousRedirectUri }, issuer)).toBeUndefined()
    expect(parseSiHubAuthorization({
      ...start, authorizeUrl: previous.href, redirectUri: previousRedirectUri,
    }, issuer)).toBeUndefined()
  })

  it.each([
    { authorizeUrl: 'not a URL' },
    { authorizeUrl: authorize.href + '#' },
    { authorizeUrl: authorize.href.replace('https://', 'https://login@') },
    { authorizeUrl: authorize.href + '&code_challenge=extra' },
    { authorizeUrl: authorize.href.replace('S256', 'plain') },
    { expiresAt: '300000' },
    { expiresAt: NaN },
    { grantId: 'bad-version' },
    { grantId: null },
  ])('rejects malformed startup fields %j', fields => {
    expect(parseSiHubAuthorization({ ...start, ...fields }, issuer)).toBeUndefined()
  })

  it.each(['browser', 'desktop'] as const)('accepts only the registered %s handoff and one bounded result', transport => {
    const desktop = 'echoflowcode://oauth/callback'
    const [target, wrong] = transport === 'desktop' ? [desktop, redirectUri] : [redirectUri, desktop]
    const search = '?code=fixture%2Dcode&state=' + state
    expect(parseSiHubCallback(target + search, transport)).toMatchObject({ state, search })
    expect(parseSiHubCallback(wrong + search, transport)).toBeUndefined()
    expect(parseSiHubCallback(previousRedirectUri + search, transport)).toBeUndefined()
    expect(parseSiHubCallback(target + '?code=' + 'x'.repeat(2048) + '&state=' + state, transport)).toBeDefined()
    for (const query of [
      'code=' + 'x'.repeat(2049), 'code=a\nb', 'code=a%20b', 'code=a%00b',
      'code=', 'code=a&code=b', 'error=access_denied&code=x', 'error=server_error',
      'error=temporarily_unavailable', 'error=no_models',
    ]) {
      expect(parseSiHubCallback(target + '?state=' + state + '&' + query, transport)).toBeUndefined()
    }
  })
})
