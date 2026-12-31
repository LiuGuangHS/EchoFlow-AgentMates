/**
 * What the OAuth endpoints actually see on the wire.
 *
 * Anthropic receives these requests from the Claude Code CLI's own axios code,
 * so they must look like the CLI's: axios' default User-Agent and Accept, and
 * `claude-code/<version>` on the profile call. Asserted against a loopback
 * server so the headers are the ones axios really sends, not the ones passed in.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'fs/promises'
import { Server } from 'http'
import * as os from 'os'
import * as path from 'path'
import { setImmediate as nextTurn } from 'timers/promises'
import { CLAUDE_CODE_COMPAT_VERSION } from '../../constants/claudeCodeCompatibility.js'
// Imported statically on purpose: these tests switch USER_TYPE to `ant` to reach
// the local OAuth config, and modules first loaded under that value would keep
// their ant-only module-level branches for the rest of a shared test process.
import { HahaOAuthService } from '../../server/services/hahaOAuthService.js'
import { clearOAuthTokenCache } from '../../utils/auth.js'
import * as storage from '../../utils/secureStorage/index.js'
import { exchangeCodeForTokens, requestConsoleApiKey } from './client.js'
import { getOauthProfileFromOauthToken } from './getOauthProfile.js'
import { AuthCodeListener } from './auth-code-listener.js'
import { OAuthService } from './index.js'

const PINNED_AXIOS_VERSION = '1.23.0'

type Recorded = {
  method: string
  path: string
  headers: Record<string, string>
  body: string
}

const ENV_KEYS = [
  'USER_TYPE',
  'USE_LOCAL_OAUTH',
  'CLAUDE_LOCAL_OAUTH_API_BASE',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_CUSTOM_OAUTH_URL',
  'NO_PROXY',
  'no_proxy',
] as const

const originalEnv = Object.fromEntries(
  ENV_KEYS.map(key => [key, process.env[key]]),
) as Record<(typeof ENV_KEYS)[number], string | undefined>

let server: ReturnType<typeof Bun.serve> | undefined
let configDir: string | undefined
const recorded: Recorded[] = []

beforeAll(async () => {
  configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-wire-test-'))
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      const body = await req.text()
      recorded.push({
        method: req.method,
        path: url.pathname,
        headers: Object.fromEntries(req.headers.entries()),
        body,
      })
      if (url.pathname === '/v1/oauth/token') {
        const { code, refresh_token } = JSON.parse(body)
        if (refresh_token === 'no-scope-echo') {
          return Response.json({
            access_token: 'replacement',
            refresh_token: 'replacement-refresh',
            expires_in: 3600,
          })
        }
        if (code === 'malformed') {
          return Response.json({ access_token: 'incomplete', scope: 'user:inference' })
        }
        if (code === 'manual-login') {
          return Response.json({
            access_token: 'access-token',
            expires_in: 3600,
            scope: 'user:inference',
            account: { uuid: 'account-uuid', email_address: 'user@example.com' },
            organization: { uuid: 'org-uuid' },
          })
        }
        return Response.json({
          access_token: 'access-token',
          refresh_token: 'refresh-token',
          expires_in: 3600,
          scope: 'user:inference user:profile',
        })
      }
      if (url.pathname === '/api/oauth/claude_cli/create_api_key') {
        return Response.json({ raw_key: req.headers.get('authorization') === 'Bearer fixture' ? 'console-key' : [] })
      }
      if (url.pathname === '/api/oauth/profile') {
        return Response.json({
          account: {
            uuid: 'account-uuid',
            email: 'user@example.com',
            display_name: 'User',
            created_at: '2026-01-01T00:00:00Z',
          },
          organization: {
            uuid: 'org-uuid',
            organization_type: 'claude_max',
            billing_type: 'stripe_subscription',
            has_extra_usage_enabled: false,
          },
        })
      }
      return new Response('not found', { status: 404 })
    },
  })

  process.env.USER_TYPE = 'ant'
  process.env.USE_LOCAL_OAUTH = '1'
  process.env.CLAUDE_LOCAL_OAUTH_API_BASE = `http://127.0.0.1:${server.port}`
  process.env.CLAUDE_CONFIG_DIR = configDir
  delete process.env.CLAUDE_CODE_CUSTOM_OAUTH_URL
  process.env.NO_PROXY = '127.0.0.1,localhost,::1,[::1]'
  process.env.no_proxy = process.env.NO_PROXY
})

afterAll(async () => {
  try {
    await server?.stop(true)
  } finally {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (configDir) await fs.rm(configDir, { recursive: true, force: true })
  }
})

function lastRequest(pathname: string): Recorded {
  const match = [...recorded].reverse().find(r => r.path === pathname)
  if (!match) throw new Error(`no request recorded for ${pathname}`)
  return match
}

// Connect to the address the browser selected, retaining the original Host header.
async function browserCallback(callback: URL, address: string) {
  const target = new URL(callback)
  target.hostname = address === '::1' ? '[::1]' : address
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 2000)
  try {
    const response = await fetch(target, {
      headers: { Host: callback.host },
      redirect: 'manual',
      signal: controller.signal,
    })
    await response.text()
    return response.status
  } finally {
    clearTimeout(timeout)
  }
}

describe('OAuth requests on the wire', () => {
  test('Console key exchange validates the response before login updates storage', async () => {
    expect(await requestConsoleApiKey('fixture')).toBe('console-key')
    expect(lastRequest('/api/oauth/claude_cli/create_api_key').method).toBe('POST')
    expect(await requestConsoleApiKey('malformed')).toBeNull()
  })

  test('a repeated browser callback completes without displacing the first redirect', async () => {
    const listener = new AuthCodeListener()
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2000)])
    try {
      const port = await listener.start(0, '127.0.0.1')
      const url = `http://127.0.0.1:${port}/callback?state=fixture&code=first`
      const ready = listener.waitForAuthorization('fixture', async () => {})
      const first = fetch(url, { redirect: 'manual', signal })
      try {
        expect(await ready).toBe('first')
        const second = await fetch(url, { redirect: 'manual', signal })
        expect(second.status).toBe(409)
        listener.handleSuccessRedirect(['user:inference'])
        expect((await first).status).toBe(302)
      } finally {
        controller.abort()
        await first.catch(() => {})
      }
    } finally {
      listener.close()
    }
  })

  const interfaces = Object.values(os.networkInterfaces()).flat()
  const addresses = ['127.0.0.1', '::1'].filter(host => interfaces.some(info => info?.address === host))

  test('localhost callbacks on either loopback share one pending redirect on the configured path', async () => {
    expect(addresses.length).toBeGreaterThan(0)
    for (const host of addresses) {
      const listener = new AuthCodeListener('/auth/callback')
      const port = await listener.start()
      const callback = new URL(`http://localhost:${port}/auth/callback?state=fixture&code=first`)
      const waiting = listener.waitForAuthorization('fixture', async () => {})
      const first = browserCallback(callback, host)
      try {
        expect(await Promise.race([waiting, first])).toBe('first')
        expect(await browserCallback(new URL('/callback', callback), host)).toBe(404)
        callback.searchParams.set('code', 'second')
        for (const other of addresses) {
          expect(await browserCallback(callback, other)).toBe(409)
        }
        listener.handleSuccessRedirect(['user:inference'])
        expect(await first).toBe(302)
      } finally {
        listener.close(new Error('test cleanup'))
        await Promise.allSettled([waiting, first])
      }
    }
  })

  for (const host of addresses) {
    test(`single-stack browser login over ${host} keeps localhost for the token exchange`, async () => {
      // Only the missing address family is simulated. The working listener and token API are real.
      const missing = host === '::1' ? '127.0.0.1' : '::1'
      const bindings: { server: Server; host: string }[] = []
      const listen = Server.prototype.listen
      using binding = spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
        if (typeof args[1] !== 'string') throw new Error('Expected an explicit loopback address')
        bindings.push({ server: this, host: args[1] })
        if (args[1] !== missing) return Reflect.apply(listen, this, args)
        const code = missing === '::1' ? 'EAFNOSUPPORT' : 'EADDRNOTAVAIL'
        queueMicrotask(() => this.emit('error', Object.assign(new Error(code), { code })))
        return this
      })
      const service = new OAuthService()
      let browser: Promise<number> | undefined
      const before = recorded.length
      let redirect = ''
      try {
        await service.startOAuthFlow(async (_manual, automatic) => {
          if (!automatic) throw new Error('Missing automatic URL')
          const params = new URL(automatic).searchParams
          redirect = params.get('redirect_uri') ?? ''
          expect(redirect).toMatch(/^http:\/\/localhost:\d+\/callback$/)
          const callback = new URL(redirect)
          callback.searchParams.set('state', params.get('state') ?? '')
          callback.searchParams.set('code', 'single-stack')
          browser = browserCallback(callback, host)
          await browser
        }, { skipBrowserOpen: true })
        expect(await browser).toBe(302)
        const exchanges = recorded.slice(before).filter(req => req.path === '/v1/oauth/token')
        expect(exchanges).toHaveLength(1)
        expect(JSON.parse(exchanges[0].body)).toMatchObject({ code: 'single-stack', redirect_uri: redirect })
        expect(bindings.map(entry => entry.host).sort()).toEqual(['127.0.0.1', '::1'])
        for (const { server } of bindings) {
          expect(server.listening).toBe(false)
          expect(server.listenerCount('request')).toBe(0)
          expect(server.listenerCount('error')).toBe(0)
        }
      } finally {
        service.cleanup()
      }
    })

    test(`an occupied callback port on ${host} prevents a partial localhost login`, async () => {
      const owner = new AuthCodeListener()
      const candidate = new AuthCodeListener()
      try {
        const port = await owner.start(0, host)
        await expect(candidate.start(port)).rejects.toThrow(/Failed to start OAuth callback server/)
        owner.close()
        expect(await candidate.start(port)).toBe(port)
      } finally {
        owner.close()
        candidate.close()
      }
    })
  }

  test('closing a callback listener settles its wait and isolates a late URL handler on reopen', async () => {
    const listener = new AuthCodeListener()
    const display = Promise.withResolvers<void>()
    try {
      const port = await listener.start()
      const previous = listener.waitForAuthorization('previous', () => display.promise)
      listener.close()
      await expect(Promise.race([previous, nextTurn()])).rejects.toThrow(/cancel/i)
      expect(await listener.start(port)).toBe(port)
      const next = listener.waitForAuthorization('next', async () => {})
      display.reject(new Error('old display failed'))
      await Promise.resolve()
      listener.submitManualCode('new-code', 'next')
      expect(await next).toBe('new-code')
    } finally {
      listener.close()
    }
  })

  test('cancelling a callback listener during startup allows immediate reuse of its fixed port', async () => {
    const listener = new AuthCodeListener()
    try {
      const port = await listener.start()
      listener.close()
      const starting = listener.start(port)
      listener.close(new Error('cancelled during startup'))
      expect(listener.getPort()).toBe(0)
      const reopened = listener.start(port)
      const [cancelled, active] = await Promise.allSettled([Promise.race([starting, nextTurn()]), reopened])
      expect(cancelled).toMatchObject({ status: 'rejected', reason: new Error('cancelled during startup') })
      expect(active).toEqual({ status: 'fulfilled', value: port })
    } finally {
      listener.close()
    }
  })

  test('the automatic callback exchanges the code and redirects the waiting browser', async () => {
    const service = new OAuthService()
    const browser = Promise.withResolvers<Response>()
    const tokens = await service.startOAuthFlow(async (_manualUrl, automaticUrl) => {
      if (!automaticUrl) throw new Error('Missing automatic URL')
      const params = new URL(automaticUrl).searchParams
      const redirect = params.get('redirect_uri')
      const state = params.get('state')
      if (!redirect || !state) throw new Error('Incomplete login URL')
      const callback = new URL(redirect)
      callback.searchParams.set('state', state)
      callback.searchParams.set('code', 'auto-login')
      browser.resolve(await fetch(callback, { redirect: 'manual' }))
    }, { skipBrowserOpen: true })
    expect(tokens.refreshToken).toBe('refresh-token')
    expect((await browser.promise).status).toBe(302)
    const body = JSON.parse(lastRequest('/v1/oauth/token').body)
    expect(body.code).toBe('auto-login')
    expect(body.redirect_uri).toMatch(/^http:\/\/localhost:\d+\/callback$/)
  })

  test('the CLI manual callback maps optional credentials, account and profile', async () => {
    const service = new OAuthService()
    const tokens = await service.startOAuthFlow(async manualUrl => {
      const state = new URL(manualUrl).searchParams.get('state')
      if (!state) throw new Error('Missing login state')
      service.handleManualAuthCodeInput({ authorizationCode: 'manual-login', state })
    }, { skipBrowserOpen: true })
    expect(tokens).toMatchObject({
      accessToken: 'access-token',
      refreshToken: null,
      scopes: ['user:inference'],
      subscriptionType: 'max',
      tokenAccount: { uuid: 'account-uuid', emailAddress: 'user@example.com', organizationUuid: 'org-uuid' },
      profile: { organization: { uuid: 'org-uuid' } },
    })
    expect(tokens.expiresAt).toBeGreaterThan(Date.now())
  })

  test('an unrelated manual state cannot exchange an authorization code', async () => {
    const service = new OAuthService()
    const before = recorded.length
    const flow = service.startOAuthFlow(async () => {
      service.handleManualAuthCodeInput({ authorizationCode: 'unrelated', state: 'wrong' })
    }, { skipBrowserOpen: true })
    await expect(flow).rejects.toThrow(/state/i)
    expect(recorded).toHaveLength(before)
  })

  test('cancelling after submitting the code discards the pending login', async () => {
    const service = new OAuthService()
    const flow = service.startOAuthFlow(async manualUrl => {
      const state = new URL(manualUrl).searchParams.get('state')
      if (!state) throw new Error('Missing login state')
      service.handleManualAuthCodeInput({ authorizationCode: 'cancelled', state })
      service.cleanup()
    }, { skipBrowserOpen: true })
    await expect(flow).rejects.toThrow(/cancel/i)
  })

  test('closing a waiting flow or failing to show the URLs settles the login', async () => {
    const service = new OAuthService()
    const waiting = service.startOAuthFlow(async () => service.cleanup(), { skipBrowserOpen: true })
    await expect(waiting).rejects.toThrow(/cancel/i)
    const failed = service.startOAuthFlow(async () => {
      throw new Error('Cannot display login URL')
    }, { skipBrowserOpen: true })
    await expect(failed).rejects.toThrow('Cannot display login URL')
  })

  test('malformed token responses cannot create a login with an invalid expiry', async () => {
    await expect(exchangeCodeForTokens('malformed', 'state', 'verifier', 54321))
      .rejects.toThrow(/token/i)
  })

  test('pins the axios version whose User-Agent the CLI sends', async () => {
    const manifest = JSON.parse(
      await fs.readFile(path.join(import.meta.dir, '../../../package.json'), 'utf-8'),
    )
    const pkg = JSON.parse(
      await fs.readFile(
        path.join(import.meta.dir, '../../../node_modules/axios/package.json'),
        'utf-8',
      ),
    ) as { version: string }
    expect(manifest.dependencies.axios).toBe(PINNED_AXIOS_VERSION)
    expect(pkg.version).toBe(PINNED_AXIOS_VERSION)
  })

  test('authorization-code exchange looks like the CLI axios call', async () => {
    await exchangeCodeForTokens('code', 'state', 'verifier', 54321, false, undefined, {
      proxyUrl: null,
    })

    const req = lastRequest('/v1/oauth/token')
    expect(req.method).toBe('POST')
    expect(req.headers['user-agent']).toBe(`axios/${PINNED_AXIOS_VERSION}`)
    expect(req.headers.accept).toBe('application/json, text/plain, */*')
    expect(req.headers['content-type']).toBe('application/json')
    expect(JSON.parse(req.body)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'code',
      redirect_uri: 'http://localhost:54321/callback',
      code_verifier: 'verifier',
      state: 'state',
    })
  })

  test('the desktop server exchange goes through the same CLI request', async () => {
    const service = new HahaOAuthService()
    const session = service.startSession({ serverPort: 54322 })

    await service.completeSession('code-2', session.state)

    const req = lastRequest('/v1/oauth/token')
    expect(req.headers['user-agent']).toBe(`axios/${PINNED_AXIOS_VERSION}`)
    expect(req.headers.accept).toBe('application/json, text/plain, */*')
    expect(JSON.parse(req.body).redirect_uri).toBe('http://localhost:54322/callback')
  })

  test('desktop recovery requests its own scopes and never consults CLI storage', async () => {
    using read = spyOn(storage, 'getSecureStorage').mockImplementation(() => {
      throw new Error('Unexpected CLI storage access')
    })
    clearOAuthTokenCache()
    const service = new HahaOAuthService()
    await service.saveTokens({
      accessToken: 'desktop-old',
      refreshToken: 'desktop-refresh',
      expiresAt: Date.now() + 3600_000,
      scopes: ['user:inference'],
      subscriptionType: 'pro',
    })
    const rotated = await service.recoverFromUnauthorized('desktop-old')
    expect(rotated).toMatchObject({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      subscriptionType: 'max',
    })
    expect(JSON.parse(lastRequest('/v1/oauth/token').body)).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'desktop-refresh',
      scope: 'user:inference',
    })
    expect(read).not.toHaveBeenCalled()
  })

  test('desktop recovery without a scope echo retains the desktop grant', async () => {
    const service = new HahaOAuthService()
    await service.saveTokens({
      accessToken: 'desktop-old',
      refreshToken: 'no-scope-echo',
      expiresAt: Date.now() + 3600_000,
      scopes: ['user:inference'],
      subscriptionType: 'pro',
    })
    const rotated = await service.recoverFromUnauthorized('desktop-old')
    expect(rotated).toMatchObject({
      accessToken: 'replacement',
      refreshToken: 'replacement-refresh',
      scopes: ['user:inference'],
    })
    expect(await service.loadTokens()).toEqual(rotated)
  })

  test('profile lookup identifies as claude-code and bypasses caches', async () => {
    const profile = await getOauthProfileFromOauthToken('access-token', {
      proxyUrl: null,
    })

    expect(profile?.account.uuid).toBe('account-uuid')
    const req = lastRequest('/api/oauth/profile')
    expect(req.headers['user-agent']).toBe(`claude-code/${CLAUDE_CODE_COMPAT_VERSION}`)
    expect(req.headers.authorization).toBe('Bearer access-token')
    expect(req.headers['cache-control']).toBe('no-cache')
    expect(req.headers['content-type']).toBe('application/json')
  })
})
