/**
 * Unit tests for HahaOAuthService — haha 自管 OAuth 的核心 service 层。
 */

import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import * as fs from 'fs/promises'
import * as path from 'path'
import * as os from 'os'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { oauthProfileSchema } from '../../services/oauth/types.js'
import * as lockfile from '../../utils/lockfile.js'
import {
  HahaOAuthService,
  type StoredOAuthTokens,
} from '../services/hahaOAuthService.js'
import { SYSTEM_PROXY_URL_ENV } from '../services/networkSettings.js'

let tmpDir: string
let originalConfigDir: string | undefined
let originalSystemProxyUrl: string | undefined
let originalFetch: typeof globalThis.fetch
let service: HahaOAuthService

function grant(accessToken: string) {
  return {
    accessToken,
    refreshToken: `refresh-${accessToken}`,
    expiresAt: Date.now() + 3600_000,
    scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'pro',
  } satisfies StoredOAuthTokens
}

function startPeer(action: 'login' | 'logout' | 'metadata') {
  const peer = Bun.spawn([
    process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER', '--preload', './preload.ts',
    path.join(import.meta.dir, 'fixtures/haha-oauth-writer.ts'), action,
  ], {
    cwd: path.resolve(import.meta.dir, '../../..'),
    env: createSandboxedTestEnvironment(tmpDir, { CLAUDE_CONFIG_DIR: tmpDir }),
    timeout: 8_000, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  })
  const stderr = new Response(peer.stderr).text()
  return {
    async waitForLock() {
      const reader = peer.stdout.getReader()
      const ready = await reader.read()
      reader.releaseLock()
      expect(new TextDecoder().decode(ready.value).trim()).toBe('locked')
    },
    async finish() {
      peer.stdin.end()
      expect({ code: await peer.exited, stderr: await stderr }).toEqual({ code: 0, stderr: '' })
    },
  }
}

async function setup() {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'haha-oauth-test-'))
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  originalSystemProxyUrl = process.env[SYSTEM_PROXY_URL_ENV]
  originalFetch = globalThis.fetch
  delete process.env[SYSTEM_PROXY_URL_ENV]
  process.env.CLAUDE_CONFIG_DIR = tmpDir
  service = new HahaOAuthService()
}

async function teardown() {
  if (originalConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  }
  if (originalSystemProxyUrl === undefined) {
    delete process.env[SYSTEM_PROXY_URL_ENV]
  } else {
    process.env[SYSTEM_PROXY_URL_ENV] = originalSystemProxyUrl
  }
  globalThis.fetch = originalFetch
  await fs.rm(tmpDir, { recursive: true, force: true })
}

describe('HahaOAuthService — file storage', () => {
  beforeEach(setup)
  afterEach(teardown)

  test('loadTokens returns null when file does not exist', async () => {
    expect(await service.loadTokens()).toBeNull()
  })

  test('normalizes legacy credentials and never serves a malformed expiry', async () => {
    const file = path.join(tmpDir, 'echoflow-code', 'oauth.json')
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify({ accessToken: 'legacy' }))
    expect(await service.loadTokens()).toEqual({
      accessToken: 'legacy', refreshToken: null, expiresAt: null, scopes: [], subscriptionType: null,
    })
    const invalid = JSON.stringify({ ...grant('old'), expiresAt: 'bad' })
    await fs.writeFile(file, invalid)
    expect(await service.ensureFreshTokens()).toBeNull()
    expect(await fs.readFile(file, 'utf8')).toBe(invalid)
  })

  test('a legacy grant without scopes and with a blank refresh field lasts until expiry', async () => {
    const file = path.join(tmpDir, 'echoflow-code', 'oauth.json')
    await fs.mkdir(path.dirname(file), { recursive: true })
    const legacy = {
      accessToken: 'legacy', refreshToken: '', expiresAt: Date.now() + 3600_000,
      subscriptionType: 'max',
    } satisfies Omit<StoredOAuthTokens, 'scopes'>
    const raw = JSON.stringify(legacy)
    await fs.writeFile(file, raw)
    let profileCalls = 0
    service.setFetchAccountUuidFn(async () => {
      profileCalls++
      return null
    })
    expect(await service.ensureFreshTokens()).toEqual({ ...legacy, scopes: [], refreshToken: null })
    expect(await service.getAccountUuid('legacy')).toBeNull()
    expect(profileCalls).toBe(0)
    expect(await service.recoverFromUnauthorized('legacy')).toBeNull()
    expect(await fs.readFile(file, 'utf8')).toBe(raw)
    await fs.writeFile(file, JSON.stringify({ ...legacy, expiresAt: 1 }))
    expect(await service.ensureFreshTokens()).toBeNull()
  })

  test('saveTokens writes file with 0600 permissions', async () => {
    const tokens: StoredOAuthTokens = {
      accessToken: 'sk-ant-oat01-xxx',
      refreshToken: 'sk-ant-ort01-xxx',
      expiresAt: Date.now() + 3600_000,
      scopes: ['user:inference', 'user:profile'],
      subscriptionType: 'max',
    }
    await service.saveTokens(tokens)

    const oauthPath = path.join(tmpDir, 'echoflow-code', 'oauth.json')
    const stat = await fs.stat(oauthPath)
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o777).toBe(0o600)
    }

    const loaded = await service.loadTokens()
    expect(loaded).toEqual(tokens)
  })

  test('deleteTokens removes file', async () => {
    await service.saveTokens({
      accessToken: 'a',
      refreshToken: null,
      expiresAt: null,
      scopes: [],
      subscriptionType: null,
    })
    await service.deleteTokens()
    expect(await service.loadTokens()).toBeNull()
  })

  test('queued logins keep call order and a failed write releases the lock', async () => {
    const first = grant('first')
    const last = grant('last')
    const invalid = { ...first, extra: 1n }
    await expect(service.saveTokens(invalid)).rejects.toThrow()
    const writes = [service.saveTokens(first), service.saveTokens(last)]
    const read = service.ensureFreshAccessToken()
    await Promise.all(writes)
    expect(await read).toBe(last.accessToken)
    expect(await service.loadTokens()).toEqual(last)
    expect(await fs.readdir(path.join(tmpDir, 'echoflow-code'))).toEqual(['oauth.json'])
  })
})

describe('HahaOAuthService — session management', () => {
  beforeEach(setup)
  afterEach(teardown)

  test('startSession creates session with PKCE + state', () => {
    const session = service.startSession({ serverPort: 54321 })
    expect(session.state).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(session.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(session.authorizeUrl).toContain('code_challenge_method=S256')
    expect(session.authorizeUrl).toContain(`state=${encodeURIComponent(session.state)}`)
    expect(session.authorizeUrl).toContain('redirect_uri=')
    expect(session.authorizeUrl).toContain(encodeURIComponent(
      'http://localhost:54321/callback',
    ))
  })

  test('getSession returns stored session by state', () => {
    const session = service.startSession({ serverPort: 54321 })
    const found = service.getSession(session.state)
    expect(found?.codeVerifier).toBe(session.codeVerifier)
  })

  test('logout cancels pending callbacks and an exchange already fetching its profile', async () => {
    const first = service.startSession({ serverPort: 54321 })
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    service.setExchangeFn(async () => ({ access_token: 'discard', expires_in: 60, scope: 'user:profile' }))
    service.setFetchProfileFn(async () => {
      started.resolve()
      await finish.promise
      return { subscriptionType: null }
    })
    const exchange = service.completeSession('code', first.state)
    await started.promise
    const pending = service.startSession({ serverPort: 54321 })
    await service.deleteTokens()
    finish.resolve()
    await expect(exchange).rejects.toThrow()
    expect(service.getSession(pending.state)).toBeNull()
    expect(await service.loadTokens()).toBeNull()
  })

  test('only the latest pending login may complete', () => {
    const older = service.startSession({ serverPort: 54321 })
    const latest = service.startSession({ serverPort: 54321 })
    expect(service.getSession(older.state)).toBeNull()
    expect(service.getSession(latest.state)).toBe(latest)
  })

  test('a separate successful login invalidates pending callbacks', async () => {
    const pending = service.startSession({ serverPort: 54321 })
    await service.saveTokens(grant('other-login'))
    expect(service.getSession(pending.state)).toBeNull()
  })

  test('a conflicting login profile cannot replace the existing grant', async () => {
    const original = grant('original')
    await service.saveTokens(original)
    const session = service.startSession({ serverPort: 54321 })
    service.setExchangeFn(async () => ({
      access_token: 'new',
      scope: 'user:inference',
      expires_in: 3600,
      account: { uuid: 'first', email_address: 'first@example.test' },
    }))
    service.setFetchProfileFn(async () => ({
      subscriptionType: 'max',
      rawProfile: oauthProfileSchema().parse({
        account: { uuid: 'second', email: 'second@example.test' },
        organization: { uuid: 'org' },
      }),
    }))
    await expect(service.completeSession('code', session.state)).rejects.toThrow(/account/i)
    expect(await service.loadTokens()).toEqual(original)
  })

  test('a rejected credential is never replayed on another writer’s new login', async () => {
    await service.saveTokens(grant('first'))
    const other = new HahaOAuthService()
    await other.saveTokens(grant('second'))
    expect(await service.recoverFromUnauthorized('first')).toBeNull()
    expect(await service.ensureFreshAccessToken()).toBe('second')
  })

  test('getSession returns null for unknown state', () => {
    expect(service.getSession('unknown-state')).toBeNull()
  })

  test('consumeSession removes session after fetch', () => {
    const session = service.startSession({ serverPort: 54321 })
    expect(service.consumeSession(session.state)).not.toBeNull()
    expect(service.getSession(session.state)).toBeNull()
  })

  test('completeSession stores subscription type fetched from profile info', async () => {
    process.env[SYSTEM_PROXY_URL_ENV] = 'http://127.0.0.1:17890'
    const session = service.startSession({ serverPort: 54321 })
    service.setExchangeFn(async () => ({
      access_token: 'fresh-access-token',
      refresh_token: 'fresh-refresh-token',
      expires_in: 3600,
      scope: 'user:inference',
    }))
    let profileProxyUrl: string | null | undefined
    service.setFetchProfileFn(async (_accessToken, options) => {
      profileProxyUrl = options?.proxyUrl
      return { subscriptionType: 'team' }
    })

    const tokens = await service.completeSession('authorization-code', session.state)

    expect(tokens.subscriptionType).toBe('team')
    expect(profileProxyUrl).toBe('http://127.0.0.1:17890')
    expect((await service.loadTokens())?.subscriptionType).toBe('team')
  })

  test('routes the Claude token exchange through the dynamic system proxy bridge', async () => {
    const bridgeUrl = 'http://127.0.0.1:17890'
    process.env[SYSTEM_PROXY_URL_ENV] = bridgeUrl
    let seen:
      | { args: unknown[]; proxyUrl: string | null | undefined }
      | undefined
    service.setExchangeFn(async (...args) => {
      seen = { args: args.slice(0, 4), proxyUrl: args[6]?.proxyUrl }
      return {
        access_token: 'access',
        refresh_token: 'refresh',
        expires_in: 3600,
        scope: 'user:inference',
      }
    })

    service.setFetchProfileFn(async () => ({ subscriptionType: null }))
    const session = service.startSession({ serverPort: 54321 })
    await service.completeSession('authorization-code', session.state)

    expect(seen?.args).toEqual(['authorization-code', session.state, session.codeVerifier, 54321])
    expect(seen?.proxyUrl).toBe(bridgeUrl)
  })

  test('keeps the token endpoint error body when the exchange is rejected', async () => {
    service.setExchangeFn(async () => {
      throw Object.assign(new Error('Request failed with status code 400'), {
        isAxiosError: true,
        response: { status: 400, data: { error: 'invalid_grant' } },
      })
    })

    const session = service.startSession({ serverPort: 54321 })
    await expect(service.completeSession('code', session.state))
      .rejects.toThrow('Token exchange failed (400): {"error":"invalid_grant"}')
  })
})

describe('HahaOAuthService — account uuid', () => {
  beforeEach(setup)
  afterEach(teardown)

  test('a desktop launch cannot fall back to settings when the login changes during the first read', async () => {
    const initial = grant('original')
    await service.saveTokens(initial)
    using load = spyOn(service, 'loadTokens').mockImplementationOnce(async () => {
      await service.deleteTokens()
      return initial
    })
    await expect(service.prepareDesktopOAuthEnv()).rejects.toThrow(/login changed/)
    expect(load).toHaveBeenCalled()
    expect(await service.prepareDesktopOAuthEnv()).toEqual({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' })
  })

  test('a desktop grant outlives multiple renewals but ends at a new login with the same UUID', async () => {
    await service.saveTokens(grant('original'))
    service.setFetchAccountUuidFn(async () => 'known-account')
    const launch = await service.prepareDesktopOAuthEnv()
    const id = launch.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID
    if (!id) throw new Error('Expected a desktop grant')
    const login = service.startSession({ serverPort: 12345 })
    service.consumeSession(login.state)
    expect(await service.ensureFreshAccessToken(id)).toBe('original')
    let calls = 0
    service.setRefreshFn(async () => ({ ...grant(`rotated-${++calls}`), rateLimitTier: null }))
    expect((await service.recoverFromUnauthorized('original', id))?.accessToken).toBe('rotated-1')
    expect((await service.recoverFromUnauthorized('rotated-1', id))?.accessToken).toBe('rotated-2')
    expect((await service.recoverFromUnauthorized('original', id))?.accessToken).toBe('rotated-2')
    expect((await service.prepareDesktopOAuthEnv()).ECHOFLOW_CLAUDE_OAUTH_GRANT_ID).toBe(id)
    expect(await service.loadTokens()).not.toHaveProperty('id')
    await service.saveTokens(grant('rotated-2'))
    const next = await service.prepareDesktopOAuthEnv()
    expect(next.CLAUDE_CODE_ACCOUNT_UUID).toBe(launch.CLAUDE_CODE_ACCOUNT_UUID)
    expect(next.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID).not.toBe(id)
    expect(await service.ensureFreshAccessToken(id)).toBeNull()
    expect(await service.recoverFromUnauthorized('rotated-2', id)).toBeNull()
    expect(calls).toBe(2)
  })

  test('a desktop launch follows a rotation of the same grant during UUID lookup', async () => {
    await service.saveTokens(grant('original'))
    service.setRefreshFn(async () => ({ ...grant('renewed'), rateLimitTier: null }))
    let lookups = 0
    service.setFetchAccountUuidFn(async token => {
      lookups++
      await service.recoverFromUnauthorized(token)
      return 'account-a'
    })
    const env = await service.prepareDesktopOAuthEnv()
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('renewed')
    expect(env.CLAUDE_CODE_ACCOUNT_UUID).toBe('account-a')
    expect(await service.getAccountUuid('renewed')).toBe('account-a')
    expect(lookups).toBe(1)
  })

  test('a delayed UUID verification read cannot undo a completed rotation', async () => {
    await service.saveTokens(grant('original'))
    service.setRefreshFn(async () => ({ ...grant('renewed'), rateLimitTier: null }))
    const load = service.loadTokens.bind(service)
    using storage = spyOn(service, 'loadTokens')
    service.setFetchAccountUuidFn(async () => {
      storage.mockImplementationOnce(async () => {
        const snapshot = await load()
        await service.recoverFromUnauthorized('original')
        return snapshot
      })
      return 'account-a'
    })
    const env = await service.prepareDesktopOAuthEnv()
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('renewed')
    expect(env.CLAUDE_CODE_ACCOUNT_UUID).toBe('account-a')
    expect(await service.ensureFreshAccessToken(env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID)).toBe('renewed')
  })

  test('a desktop grant removes inherited routes and identity aliases on case-insensitive hosts', async () => {
    await service.saveTokens({ ...grant('original'), scopes: ['user:inference'] })
    const inherited: Record<string, string> = {
      anthropic_custom_headers: 'Authorization: Bearer unrelated',
      Anthropic_Unix_Socket: '/tmp/fixture.sock',
      claude_code_account_uuid: 'parent-account',
      CLAUDE_CODE_USER_EMAIL: 'parent@example.test',
      Claude_Code_Organization_Uuid: 'parent-org',
      echoflow_claude_oauth_grant_id: 'parent-grant',
      anthropic_base_url: 'https://other.invalid',
      LANG: 'en_US',
    }
    const launch = await service.prepareDesktopOAuthEnv(inherited)
    expect(launch.CLAUDE_CODE_ACCOUNT_UUID).toBeUndefined()
    expect(inherited).toEqual({ LANG: 'en_US' })
  })

  test('an observed peer rotation retains the desktop UUID check on the next renewal', async () => {
    const initial = grant('initial')
    await service.saveTokens(initial)
    service.setFetchAccountUuidFn(async () => 'account-a')
    const launch = await service.prepareDesktopOAuthEnv()
    const id = launch.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID
    const peer = new HahaOAuthService()
    const rotated = { ...initial, accessToken: 'from-peer' }
    await peer.saveTokens(rotated)
    expect(await service.ensureFreshAccessToken(id)).toBe('from-peer')
    service.setRefreshFn(async () => ({
      ...grant('wrong-account'), rateLimitTier: null,
      tokenAccount: { uuid: 'account-b', emailAddress: 'b@example.test' },
    }))
    expect(await service.recoverFromUnauthorized('from-peer', id)).toBeNull()
    expect(await service.loadTokens()).toEqual(rotated)
  })

  test('a previous account cannot use the new UUID cache or recover with the new login', async () => {
    await service.saveTokens(grant('old'))
    await service.saveTokens(grant('new'))
    service.setFetchAccountUuidFn(async () => 'new-uuid')
    expect(await service.getAccountUuid('new')).toBe('new-uuid')
    expect(await service.getAccountUuid('old')).toBeNull()
    expect(await service.recoverFromUnauthorized('old')).toBeNull()
  })

  test('another writer changing accounts invalidates cached and pending UUIDs', async () => {
    const other = new HahaOAuthService()
    await service.saveTokens(grant('old'))
    service.setFetchAccountUuidFn(async token => `uuid-${token}`)
    expect(await service.getAccountUuid('old')).toBe('uuid-old')
    await other.saveTokens(grant('new'))
    expect(await service.getAccountUuid('new')).toBe('uuid-new')
    service.setFetchAccountUuidFn(async () => {
      await other.saveTokens(grant('newer'))
      return 'stale'
    })
    expect(await service.getAccountUuid('new')).toBeNull()
  })

  test('a refresh returning a different account cannot inherit the cached UUID', async () => {
    const original = grant('original')
    await service.saveTokens(original)
    service.setFetchAccountUuidFn(async () => 'account-a')
    expect(await service.getAccountUuid('original')).toBe('account-a')
    service.setRefreshFn(async () => ({
      ...grant('different'),
      rateLimitTier: null,
      tokenAccount: { uuid: 'account-b', emailAddress: 'b@example.test' },
    }))
    expect(await service.recoverFromUnauthorized('original')).toBeNull()
    expect(await service.loadTokens()).toEqual(original)
  })

  test('looks the uuid up once per login and caches it', async () => {
    process.env[SYSTEM_PROXY_URL_ENV] = 'http://127.0.0.1:17890'
    let calls = 0
    let proxyUrl: string | null | undefined
    service.setFetchAccountUuidFn(async (_token, opts) => {
      calls++
      proxyUrl = opts?.proxyUrl
      return 'account-uuid'
    })

    expect(await service.getAccountUuid('token-1')).toBe('account-uuid')
    expect(await service.getAccountUuid('token-2')).toBe('account-uuid')

    expect(calls).toBe(1)
    expect(proxyUrl).toBe('http://127.0.0.1:17890')
  })

  test('forgets the uuid on logout so another account is looked up afresh', async () => {
    const answers = ['first-account', 'second-account']
    service.setFetchAccountUuidFn(async () => answers.shift() ?? null)

    expect(await service.getAccountUuid('token-a')).toBe('first-account')
    await service.deleteTokens()
    expect(await service.getAccountUuid('token-b')).toBe('second-account')
  })

  test('a late UUID lookup cannot populate the cache after logout', async () => {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<string>()
    service.setFetchAccountUuidFn(async token => {
      started.resolve()
      return token === 'old' ? finish.promise : 'new-account'
    })
    const lookup = service.getAccountUuid('old')
    await started.promise
    await service.deleteTokens()
    finish.resolve('old-account')
    expect(await lookup).toBeNull()
    expect(await service.getAccountUuid('new')).toBe('new-account')
  })

  test('returns null instead of throwing when the profile lookup fails', async () => {
    service.setFetchAccountUuidFn(async () => {
      throw new Error('profile endpoint unreachable')
    })

    expect(await service.getAccountUuid('token')).toBeNull()
  })

  test('does not ask the profile endpoint with a token that lacks user:profile', async () => {
    let calls = 0
    service.setFetchAccountUuidFn(async () => {
      calls++
      return 'account-uuid'
    })
    await service.saveTokens({
      accessToken: 'inference-only',
      refreshToken: null,
      expiresAt: null,
      scopes: ['user:inference'],
      subscriptionType: 'pro',
    })

    expect(await service.getAccountUuid('inference-only')).toBeNull()
    expect(calls).toBe(0)
  })

  test('backs off after a failed lookup instead of retrying on every session', async () => {
    let calls = 0
    service.setFetchAccountUuidFn(async () => {
      calls++
      return null
    })

    expect(await service.getAccountUuid('token')).toBeNull()
    expect(await service.getAccountUuid('token')).toBeNull()
    expect(calls).toBe(1)

    // A new login is a fresh start: the previous failure says nothing about it.
    await service.deleteTokens()
    expect(await service.getAccountUuid('token')).toBeNull()
    expect(calls).toBe(2)
  })

  test('does not hold up the caller for a slow profile endpoint', async () => {
    service.setFetchAccountUuidFn(
      () => new Promise<string | null>((resolve) => setTimeout(() => resolve('late'), 5_000)),
    )

    const startedAt = Date.now()
    const uuid = await service.getAccountUuid('token')

    expect(uuid).toBeNull()
    expect(Date.now() - startedAt).toBeLessThan(4_000)
  })
})

describe('HahaOAuthService — ensureFreshAccessToken', () => {
  beforeEach(setup)
  afterEach(teardown)

  test('a delayed expiry read reuses the completed 401 rotation including unknown fields', async () => {
    const original = { ...grant('old'), expiresAt: 1, futureField: { enabled: true } }
    await service.saveTokens(original)
    const read = Promise.withResolvers<StoredOAuthTokens>()
    const load = spyOn(service, 'loadTokens').mockImplementationOnce(() => read.promise)
    let calls = 0
    service.setRefreshFn(async () => ({
      ...grant(`replacement-${++calls}`), rateLimitTier: null,
    }))
    try {
      const expiry = service.ensureFreshTokens()
      const rotated = await service.recoverFromUnauthorized('old')
      read.resolve(original)
      expect(await expiry).toEqual(rotated)
      expect(calls).toBe(1)
      expect(await service.loadTokens()).toMatchObject({
        accessToken: 'replacement-1', futureField: original.futureField,
      })
    } finally {
      read.resolve(original)
      load.mockRestore()
    }
  })

  test('a delayed read cannot spend the old refresh token again when only the expiry and refresh token changed', async () => {
    const original = { ...grant('current'), expiresAt: 1 }
    await service.saveTokens(original)
    const read = Promise.withResolvers<StoredOAuthTokens>()
    using load = spyOn(service, 'loadTokens').mockImplementationOnce(() => read.promise)
    let calls = 0
    service.setRefreshFn(async () => {
      calls++
      return { ...grant('current'), refreshToken: 'new-refresh', rateLimitTier: null }
    })
    const delayed = service.ensureFreshTokens()
    const renewed = await service.ensureFreshTokens()
    read.resolve(original)
    expect(renewed?.refreshToken).toBe('new-refresh')
    expect(await delayed).toEqual(renewed)
    expect(calls).toBe(1)
  })

  test('after switching accounts only the new grant can reuse its rotation', async () => {
    await service.saveTokens(grant('old'))
    await service.saveTokens(grant('new'))
    let calls = 0
    service.setRefreshFn(async () => {
      calls++
      return { ...grant('rotated'), rateLimitTier: null }
    })
    expect((await service.recoverFromUnauthorized('new'))?.accessToken).toBe('rotated')
    expect((await service.recoverFromUnauthorized('new'))?.accessToken).toBe('rotated')
    expect(await service.recoverFromUnauthorized('old')).toBeNull()
    expect(calls).toBe(1)
  })

  test('a window that already read the grant can reuse a peer rotation with the same refresh token', async () => {
    const initial = grant('original')
    await service.saveTokens(initial)
    const peer = new HahaOAuthService()
    expect(await peer.ensureFreshAccessToken()).toBe('original')
    service.setRefreshFn(async () => ({
      ...grant('rotated'), refreshToken: null, rateLimitTier: null,
    }))
    const rotated = await service.recoverFromUnauthorized('original')
    expect(rotated?.refreshToken).toBe(initial.refreshToken)
    expect(await peer.recoverFromUnauthorized('original')).toEqual(rotated)
    expect(await peer.recoverFromUnauthorized('unrelated')).toBeNull()
    expect(await peer.ensureFreshAccessToken()).toBe('rotated')
  })

  test('overlapping windows reuse the first stored rotation of the same grant', async () => {
    const initial = grant('old')
    await service.saveTokens(initial)
    const peer = new HahaOAuthService()
    const winner = { ...initial, accessToken: 'first' }
    peer.setRefreshFn(async () => ({ ...winner, rateLimitTier: null }))
    service.setRefreshFn(async () => {
      await peer.recoverFromUnauthorized('old')
      return { ...initial, accessToken: 'late', rateLimitTier: null }
    })
    expect(await service.recoverFromUnauthorized('old')).toEqual(winner)
    expect(await service.loadTokens()).toEqual(winner)
    expect(await service.recoverFromUnauthorized('old')).toEqual(winner)
  })

  test('a late response cannot overwrite credentials replaced by a second writer', async () => {
    await service.saveTokens(grant('old'))
    const other = new HahaOAuthService()
    const replacement = grant('other-login')
    service.setRefreshFn(async () => {
      await other.saveTokens(replacement)
      return { ...grant('late'), rateLimitTier: null }
    })
    expect(await service.recoverFromUnauthorized('old')).toBeNull()
    expect(await service.loadTokens()).toEqual(replacement)
  })

  test.each(['login', 'logout'])('a stale 401 snapshot cannot undo a separate process’s %s', async action => {
    const initial = grant('A')
    await service.saveTokens(initial)
    service.setFetchAccountUuidFn(async () => 'account-A')
    const launch = await service.prepareDesktopOAuthEnv()
    const id = launch.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID
    if (!id) throw new Error('Expected a bound login')

    const snapshot = Promise.withResolvers<StoredOAuthTokens | null>()
    const resume = Promise.withResolvers<void>()
    using read = spyOn(service, 'loadTokens')
    service.setRefreshFn(async () => {
      // Deliver the pre-commit bytes even if the peer replaces the file before
      // the last asynchronous read returns to the recovering process.
      const before = await service.loadTokens()
      read.mockResolvedValueOnce(before)
      snapshot.resolve(before)
      await resume.promise
      return { ...grant('A-renewed'), rateLimitTier: null }
    })
    const recovery = service.recoverFromUnauthorized('A', id)
    const replacement = action === 'login' ? { ...initial, accessToken: 'B', refreshToken: 'refresh-B' } : null
    const disk = new HahaOAuthService()
    try {
      expect(await Promise.race([snapshot.promise, recovery])).toEqual(initial)
      await startPeer(action).finish()
      expect(await disk.loadTokens()).toEqual(replacement)
    } finally {
      resume.resolve()
      await recovery
    }
    expect(await recovery).toBeNull()
    expect(service.currentDesktopAccessToken(id)).toBeNull()
    expect(await disk.loadTokens()).toEqual(replacement)
  })

  test.each(['login', 'logout', 'refresh'])('%s waits for the shared file lock and respects the last write', async action => {
    const initial = grant('initial')
    await service.saveTokens(initial)
    const file = path.join(tmpDir, 'echoflow-code', 'oauth.json')
    const acquire = lockfile.lock
    const attempted = Promise.withResolvers<string>()
    using observed = spyOn(lockfile, 'lock').mockImplementation((target, options) => {
      const pending = acquire(target, options)
      if (target === file) attempted.resolve(target)
      return pending
    })
    service.setRefreshFn(async () => ({
      ...grant('renewed'), subscriptionType: null, rateLimitTier: null,
    }))
    const peer = startPeer('metadata')
    let update: Promise<void | StoredOAuthTokens | null> | undefined
    try {
      await peer.waitForLock()
      if (action === 'login') update = service.saveTokens(grant('other'))
      else if (action === 'logout') update = service.deleteTokens()
      else update = service.recoverFromUnauthorized('initial')
      expect(await Promise.race([attempted.promise, update])).toBe(file)
      expect(await lockfile.check(file)).toBe(true)
      expect(await new HahaOAuthService().loadTokens()).toEqual(initial)
    } finally {
      try {
        await peer.finish()
      } finally {
        await update
      }
    }
    const stored = await service.loadTokens()
    if (action === 'logout') expect(stored).toBeNull()
    else if (action === 'login') expect(stored?.accessToken).toBe('other')
    else expect(stored).toMatchObject({
      accessToken: 'renewed', subscriptionType: 'team', future: { retain: true },
    })
    expect(await fs.readdir(path.dirname(file))).toEqual(action === 'logout' ? [] : ['oauth.json'])
  })

  test('an expired replacement and an unchanged rejected token cannot recover a 401', async () => {
    const expired = { ...grant('old'), expiresAt: 1 }
    await service.saveTokens(expired)
    service.setRefreshFn(async () => ({ ...grant('old'), rateLimitTier: null }))
    expect(await service.recoverFromUnauthorized('earlier')).toBeNull()
    expect(await service.recoverFromUnauthorized('old')).toBeNull()
    expect(await service.loadTokens()).toEqual(expired)
  })

  test('returns null when no token file exists', async () => {
    expect(await service.ensureFreshAccessToken()).toBeNull()
  })

  test('returns token unchanged if not expired', async () => {
    const tokens: StoredOAuthTokens = {
      accessToken: 'still-valid',
      refreshToken: 'refresh-xxx',
      expiresAt: Date.now() + 30 * 60_000,
      scopes: ['user:inference'],
      subscriptionType: 'max',
    }
    await service.saveTokens(tokens)

    expect(await service.ensureFreshAccessToken()).toBe('still-valid')
  })

  test('refreshes token when expired (within 5-min buffer)', async () => {
    process.env[SYSTEM_PROXY_URL_ENV] = 'http://127.0.0.1:17890'
    const oldTokens: StoredOAuthTokens = {
      accessToken: 'expired',
      refreshToken: 'refresh-xxx',
      expiresAt: Date.now() + 60_000,
      scopes: ['user:inference'],
      subscriptionType: 'max',
    }
    await service.saveTokens(oldTokens)

    let refreshProxyUrl: string | null | undefined
    service.setRefreshFn(async (_refreshToken, options) => {
      refreshProxyUrl = options?.proxyUrl
      return {
        accessToken: 'new-fresh-token',
        refreshToken: 'new-refresh-xxx',
        expiresAt: Date.now() + 3600_000,
        scopes: ['user:inference'],
        subscriptionType: 'max',
        rateLimitTier: null,
      }
    })

    const fresh = await service.ensureFreshAccessToken()
    expect(fresh).toBe('new-fresh-token')
    expect(refreshProxyUrl).toBe('http://127.0.0.1:17890')

    const loaded = await service.loadTokens()
    expect(loaded?.accessToken).toBe('new-fresh-token')
  })

  test('proactive renewal can rotate just the refresh token without recovering a concurrent 401', async () => {
    const original = { ...grant('current'), expiresAt: Date.now() + 60_000 }
    await service.saveTokens(original)
    const renewed = { ...grant('current'), refreshToken: 'next-refresh', rateLimitTier: null }
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    let calls = 0
    service.setRefreshFn(async () => {
      calls++
      started.resolve()
      await finish.promise
      return renewed
    })
    const renewal = service.ensureFreshTokens()
    await started.promise
    const read = Promise.withResolvers<void>()
    using load = spyOn(service, 'loadTokens').mockImplementationOnce(async () => {
      read.resolve()
      return original
    })
    const recovery = service.recoverFromUnauthorized(original.accessToken)
    await read.promise
    finish.resolve()
    expect(await renewal).toMatchObject({
      accessToken: original.accessToken, refreshToken: 'next-refresh', expiresAt: renewed.expiresAt,
    })
    expect(await recovery).toBeNull()
    expect((await service.loadTokens())?.refreshToken).toBe('next-refresh')
    expect(calls).toBe(1)
  })

  test('a 401 starting first shares a refresh-token-only rotation with expiry recovery', async () => {
    const original = { ...grant('current'), expiresAt: 1 }
    await service.saveTokens(original)
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const used: string[] = []
    service.setRefreshFn(async refreshToken => {
      used.push(refreshToken)
      started.resolve()
      await finish.promise
      return { ...grant('current'), refreshToken: 'next-refresh', rateLimitTier: null }
    })

    const recovery = service.recoverFromUnauthorized(original.accessToken)
    await started.promise
    const read = Promise.withResolvers<void>()
    using load = spyOn(service, 'loadTokens').mockImplementationOnce(async () => {
      read.resolve()
      return original
    })
    const renewal = service.ensureFreshTokens()
    await read.promise
    finish.resolve()
    expect(await recovery).toBeNull()
    expect(await renewal).toMatchObject({ accessToken: 'current', refreshToken: 'next-refresh' })
    expect((await service.loadTokens())?.refreshToken).toBe('next-refresh')
    expect(used).toEqual([original.refreshToken])

    service.setRefreshFn(async refreshToken => {
      used.push(refreshToken)
      return { ...grant('replacement'), rateLimitTier: null }
    })
    expect((await service.recoverFromUnauthorized('current'))?.accessToken).toBe('replacement')
    expect(used).toEqual([original.refreshToken, 'next-refresh'])
  })

  test('deduplicates concurrent expiry refreshes from parallel model requests', async () => {
    await service.saveTokens({
      accessToken: 'expiring-shared-token',
      refreshToken: 'refresh-shared-token',
      expiresAt: Date.now() + 60_000,
      scopes: ['user:inference'],
      subscriptionType: 'pro',
    })
    let refreshCalls = 0
    service.setRefreshFn(async () => {
      refreshCalls += 1
      await Promise.resolve()
      return {
        accessToken: 'expiry-recovered-token',
        refreshToken: 'refresh-next',
        expiresAt: Date.now() + 60 * 60_000,
        scopes: ['user:inference'],
        subscriptionType: 'pro',
        rateLimitTier: null,
      }
    })

    const [first, second] = await Promise.all([
      service.ensureFreshTokens(),
      service.ensureFreshTokens(),
    ])

    expect(first?.accessToken).toBe('expiry-recovered-token')
    expect(second?.accessToken).toBe('expiry-recovered-token')
    expect(refreshCalls).toBe(1)
  })

  test('a refresh finishing after logout cannot restore the grant', async () => {
    const tokens = { accessToken: 'old', refreshToken: 'refresh', scopes: [], expiresAt: 1, subscriptionType: null }
    await service.saveTokens(tokens)
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    service.setRefreshFn(async () => {
      started.resolve()
      await finish.promise
      return { ...tokens, accessToken: 'late', rateLimitTier: null }
    })
    const refresh = service.ensureFreshTokens()
    await started.promise
    await service.deleteTokens()
    finish.resolve()
    expect(await refresh).toBeNull()
    expect(await service.loadTokens()).toBeNull()
  })

  test('returns null when refresh fails', async () => {
    await service.saveTokens({
      accessToken: 'expired',
      refreshToken: 'bad-refresh',
      expiresAt: Date.now() + 60_000,
      scopes: ['user:inference'],
      subscriptionType: null,
    })
    service.setRefreshFn(async () => {
      throw new Error('401 Unauthorized')
    })

    expect(await service.ensureFreshAccessToken()).toBeNull()
  })

  test('forces a refresh after a server-side 401 even when the token is not locally expired', async () => {
    await service.saveTokens({
      accessToken: 'rejected-by-server',
      refreshToken: 'refresh-xxx',
      expiresAt: Date.now() + 30 * 60_000,
      scopes: ['user:inference'],
      subscriptionType: 'max',
    })
    service.setRefreshFn(async () => ({
      accessToken: 'accepted-after-refresh',
      refreshToken: null,
      expiresAt: Date.now() + 60 * 60_000,
      scopes: ['user:inference'],
      subscriptionType: null,
      rateLimitTier: null,
    }))

    const refreshed = await service.recoverFromUnauthorized('rejected-by-server')

    expect(refreshed).toMatchObject({
      accessToken: 'accepted-after-refresh',
      refreshToken: 'refresh-xxx',
      subscriptionType: 'max',
    })
    expect(await service.loadTokens()).toEqual(refreshed)
  })

  test('reuses a token already rotated by another session instead of refreshing it again', async () => {
    await service.saveTokens({
      accessToken: 'already-rotated',
      refreshToken: 'refresh-xxx',
      expiresAt: Date.now() + 30 * 60_000,
      scopes: ['user:inference'],
      subscriptionType: 'pro',
    })
    let refreshCalls = 0
    service.setRefreshFn(async () => {
      refreshCalls += 1
      throw new Error('refresh should not be called')
    })

    const refreshed = await service.recoverFromUnauthorized('older-rejected-token')

    expect(refreshed?.accessToken).toBe('already-rotated')
    expect(refreshCalls).toBe(0)
  })

  test('deduplicates concurrent recovery for the same rejected token', async () => {
    await service.saveTokens({
      accessToken: 'shared-rejected-token',
      refreshToken: 'refresh-xxx',
      expiresAt: Date.now() + 30 * 60_000,
      scopes: ['user:inference'],
      subscriptionType: 'pro',
    })
    let refreshCalls = 0
    service.setRefreshFn(async () => {
      refreshCalls += 1
      await Promise.resolve()
      return {
        accessToken: 'shared-recovered-token',
        refreshToken: 'refresh-next',
        expiresAt: Date.now() + 60 * 60_000,
        scopes: ['user:inference'],
        subscriptionType: 'pro',
        rateLimitTier: null,
      }
    })

    const [first, second] = await Promise.all([
      service.recoverFromUnauthorized('shared-rejected-token'),
      service.recoverFromUnauthorized('shared-rejected-token'),
    ])

    expect(first?.accessToken).toBe('shared-recovered-token')
    expect(second?.accessToken).toBe('shared-recovered-token')
    expect(refreshCalls).toBe(1)
  })
})
