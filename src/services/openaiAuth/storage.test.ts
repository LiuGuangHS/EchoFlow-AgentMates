import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import * as browser from '../../utils/browser.js'
import { AuthCodeListener } from '../oauth/auth-code-listener.js'
import * as client from './client.js'
import { buildOpenAICodexFetch } from './fetch.js'
import { ensureFreshOpenAITokens, OpenAIOAuthService } from './index.js'
import { OpenAICodexTurnState } from './turnState.js'
import {
  clearOpenAIOAuthTokenCache,
  deleteOpenAIOAuthTokens,
  getOpenAIOAuthTokens,
  getOpenAIOAuthTokensAsync,
  saveOpenAIOAuthTokens,
} from './storage.js'
import { plainTextStorage } from '../../utils/secureStorage/plainTextStorage.js'
import * as secureStorage from '../../utils/secureStorage/index.js'
import {
  clearKeychainCache,
  keychainCacheState,
  KEYCHAIN_CACHE_TTL_MS,
} from '../../utils/secureStorage/macOsKeychainHelpers.js'
import type { OpenAIOAuthTokens } from './types.js'

describe('OpenAI OAuth desktop token file storage', () => {
  let tmpDir: string
  let tokenPath: string
  let originalTokenFile: string | undefined
  let originalConfigDir: string | undefined
  let originalHome: string | undefined
  let originalUserProfile: string | undefined
  let originalCwd: string
  let originalKeychainState: typeof keychainCacheState

  beforeEach(async () => {
    originalKeychainState = { ...keychainCacheState }
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'openai-oauth-storage-'))
    tokenPath = path.join(tmpDir, 'openai-oauth.json')
    originalTokenFile = process.env.OPENAI_CODEX_OAUTH_FILE
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR
    originalHome = process.env.HOME
    originalUserProfile = process.env.USERPROFILE
    originalCwd = process.cwd()
    process.env.CLAUDE_CONFIG_DIR = tmpDir
    process.env.HOME = tmpDir
    process.env.USERPROFILE = tmpDir
    process.env.OPENAI_CODEX_OAUTH_FILE = tokenPath
    clearOpenAIOAuthTokenCache()
  })

  afterEach(async () => {
    Object.assign(keychainCacheState, originalKeychainState)
    plainTextStorage.delete()
    if (originalTokenFile === undefined) {
      delete process.env.OPENAI_CODEX_OAUTH_FILE
    } else {
      process.env.OPENAI_CODEX_OAUTH_FILE = originalTokenFile
    }
    if (originalConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    }
    if (originalHome === undefined) {
      delete process.env.HOME
    } else {
      process.env.HOME = originalHome
    }
    if (originalUserProfile === undefined) {
      delete process.env.USERPROFILE
    } else {
      process.env.USERPROFILE = originalUserProfile
    }
    process.chdir(originalCwd)
    clearOpenAIOAuthTokenCache()
    await fsp.rm(tmpDir, { recursive: true, force: true })
  })

  function seedSecureStorage(tokens: OpenAIOAuthTokens): void {
    delete process.env.OPENAI_CODEX_OAUTH_FILE
    clearOpenAIOAuthTokenCache()
    expect(
      plainTextStorage.update({ openaiCodexOauth: tokens }).success,
    ).toBe(true)
    process.env.OPENAI_CODEX_OAUTH_FILE = tokenPath
    clearOpenAIOAuthTokenCache()
  }

  function unsetTokenFileOverride(): void {
    delete process.env.OPENAI_CODEX_OAUTH_FILE
    clearOpenAIOAuthTokenCache()
  }

  // Simulate a second process by writing directly to the isolated backing store.
  // Both read paths in this process share the real Keychain cache and its TTL.
  function useCachedStorage(afterWrite?: () => void) {
    unsetTokenFileOverride()
    clearKeychainCache()
    function read() {
      const { cache } = keychainCacheState
      if (Date.now() - cache.cachedAt < KEYCHAIN_CACHE_TTL_MS) return cache.data
      const data = plainTextStorage.read()
      keychainCacheState.cache = { data, cachedAt: Date.now() }
      return data
    }
    return spyOn(secureStorage, 'getSecureStorage').mockReturnValue({
      ...plainTextStorage,
      read,
      readAsync: async () => read(),
      update(data) {
        const result = plainTextStorage.update(data)
        if (result.success) {
          keychainCacheState.cache = { data, cachedAt: Date.now() }
          afterWrite?.()
        }
        return result
      },
    })
  }

  describe('OpenAI OAuth sign-in', () => {
    const start = AuthCodeListener.prototype.start
    const result = { access_token: 'signed-in', refresh_token: 'fixture-refresh' }
    const service = new OpenAIOAuthService()
    const listeners: AuthCodeListener[] = []
    const skipBrowser = { skipBrowserOpen: true }
    let startSpy: ReturnType<typeof spyOn>

    beforeEach(() => {
      // Independently running CLI and server tests must not compete for port 1455.
      startSpy = spyOn(AuthCodeListener.prototype, 'start').mockImplementation(function (
        this: AuthCodeListener, port, host,
      ) {
        expect(port).toBe(client.OPENAI_CODEX_OAUTH_PORT)
        listeners.push(this)
        return start.call(this, 0, host)
      })
    })

    afterEach(() => {
      service.cleanup()
      for (const listener of listeners.splice(0)) listener.close()
      startSpy.mockRestore()
    })

    function manual(url: string, code: string) {
      const state = new URL(url).searchParams.get('state')
      if (!state) throw new Error('Sign-in URL has no state')
      service.handleManualAuthCodeInput({ authorizationCode: code, state })
    }

    test('manual input uses the pending browser state and cannot exchange an unrelated code', async () => {
      using exchange = spyOn(client, 'exchangeOpenAICodeForTokens').mockResolvedValue(result)
      await expect(service.startOAuthFlow(async () => {
        service.handleManualAuthCodeInput({ authorizationCode: 'fixture', state: 'unrelated' })
      }, skipBrowser)).rejects.toThrow('Invalid state parameter')
      expect(exchange).not.toHaveBeenCalled()
      expect(fs.existsSync(tokenPath)).toBe(false)
      expect(listeners[0]?.getPort()).toBe(0)
      await expect(service.startOAuthFlow(async url => manual(url, 'retry'), skipBrowser))
        .resolves.toMatchObject({ accessToken: 'signed-in' })
      expect(exchange).toHaveBeenCalledTimes(1)
      expect(exchange.mock.calls[0]?.[0].code).toBe('retry')
      expect(getOpenAIOAuthTokens()?.accessToken).toBe('signed-in')
    })

    test('a failed URL handler releases the callback listener before retry', async () => {
      await expect(service.startOAuthFlow(async () => {
        throw new Error('URL display unavailable')
      }, skipBrowser)).rejects.toThrow('URL display unavailable')
      expect(listeners[0]?.getPort()).toBe(0)
    })

    test.each([true, false])('the waiting browser receives the exchange result, success=%s', async success => {
      using exchange = spyOn(client, 'exchangeOpenAICodeForTokens')
      if (success) exchange.mockResolvedValue(result)
      else exchange.mockRejectedValue(new Error('fixture denied'))
      const shown = Promise.withResolvers<URL>()
      const login = service.startOAuthFlow(async url => shown.resolve(new URL(url)), skipBrowser)
      const { searchParams } = await shown.promise
      const callback = new URL(searchParams.get('redirect_uri')!)
      expect(callback.hostname).toBe('localhost')
      expect(callback.pathname).toBe(client.OPENAI_CODEX_REDIRECT_PATH)
      callback.searchParams.set('code', 'fixture')
      callback.searchParams.set('state', searchParams.get('state')!)
      const response = fetch(callback, { signal: AbortSignal.timeout(2_000), redirect: 'manual' })
      if (success) await expect(login).resolves.toMatchObject({ accessToken: 'signed-in' })
      else await expect(login).rejects.toThrow('fixture denied')
      const page = await response
      expect(page.status).toBe(200)
      expect(await page.text()).toContain(success ? 'Authorization Successful' : 'Authorization Failed')
      expect(fs.existsSync(tokenPath)).toBe(success)
      expect(exchange).toHaveBeenCalledTimes(1)
      expect(listeners[0]?.getPort()).toBe(0)
    })

    test('logging out during a manual exchange keeps the user signed out', async () => {
      const entered = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<typeof result>()
      using exchange = spyOn(client, 'exchangeOpenAICodeForTokens').mockImplementation(() => {
        entered.resolve()
        return finish.promise
      })
      const login = service.startOAuthFlow(async url => manual(url, 'logout'), skipBrowser)
      await entered.promise
      expect(service.logout()).toBe(true)
      finish.resolve(result)
      await expect(login).rejects.toThrow('cancelled')
      expect(fs.existsSync(tokenPath)).toBe(false)
      expect(exchange).toHaveBeenCalledTimes(1)
    })

    test('closing the prompt during URL presentation cancels the deferred browser launch', async () => {
      using open = spyOn(browser, 'openBrowser').mockResolvedValue(true)
      const shown = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const login = service.startOAuthFlow(async () => {
        shown.resolve()
        await resume.promise
      })
      await shown.promise
      service.cleanup()
      resume.resolve()
      await expect(login).rejects.toThrow('cancelled')
      expect(open).not.toHaveBeenCalled()
      expect(listeners[0]?.getPort()).toBe(0)
    })

    test('a superseded exchange cannot publish or close the next sign-in', async () => {
      const entered = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<typeof result>()
      using exchange = spyOn(client, 'exchangeOpenAICodeForTokens')
        .mockImplementationOnce(() => {
          entered.resolve()
          return finish.promise
        })
        .mockResolvedValue(result)
      const first = service.startOAuthFlow(async url => manual(url, 'first'), skipBrowser)
      await entered.promise
      const ready = Promise.withResolvers<string>()
      const second = service.startOAuthFlow(async url => ready.resolve(url), skipBrowser)
      const next = await ready.promise
      finish.resolve({ ...result, access_token: 'old-result' })
      await expect(first).rejects.toThrow('cancelled')
      expect(fs.existsSync(tokenPath)).toBe(false)
      expect(listeners[1]!.getPort()).toBeGreaterThan(0)
      manual(next, 'second')
      await expect(second).resolves.toMatchObject({ accessToken: 'signed-in' })
      expect(exchange).toHaveBeenCalledTimes(2)
      expect(exchange.mock.calls[0]?.[0].codeVerifier).not.toBe(exchange.mock.calls[1]?.[0].codeVerifier)
      expect(getOpenAIOAuthTokens()?.accessToken).toBe('signed-in')
    })
  })

  describe('OpenAI OAuth refresh', () => {
    const expired = { accessToken: 'old-a', refreshToken: 'refresh-a', expiresAt: 1 }
    const rotated = { access_token: 'new-a', refresh_token: 'rotated-a' }
    const nextLogin = { accessToken: 'access-b', refreshToken: 'refresh-b', expiresAt: 4_100_000_000_000 }

    beforeEach(async () => {
      await fsp.writeFile(tokenPath, JSON.stringify({ ...expired, desktopField: 'preserved' }))
    })

    test('the service and standalone helper share one rotation and preserve desktop metadata', async () => {
      using refresh = spyOn(client, 'refreshOpenAITokens').mockResolvedValue(rotated)
      const [tokens, access] = await Promise.all([
        ensureFreshOpenAITokens(),
        new OpenAIOAuthService().ensureFreshAccessToken(),
      ])
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(access).toBe('new-a')
      expect(tokens).toMatchObject({ accessToken: 'new-a', refreshToken: 'rotated-a' })
      expect(JSON.parse(await fsp.readFile(tokenPath, 'utf8'))).toMatchObject({
        accessToken: 'new-a', refreshToken: 'rotated-a', desktopField: 'preserved',
      })
    })

    test('a new login can refresh while the previous login is still waiting', async () => {
      const started = Promise.withResolvers<void>()
      const reply = Promise.withResolvers<typeof rotated>()
      using refresh = spyOn(client, 'refreshOpenAITokens').mockImplementation(async token => {
        if (token === 'refresh-b') return { access_token: 'new-b' }
        started.resolve()
        return reply.promise
      })
      const pending = ensureFreshOpenAITokens()
      try {
        await started.promise
        await fsp.writeFile(tokenPath, JSON.stringify({ ...nextLogin, expiresAt: 1 }))
        await expect(new OpenAIOAuthService().ensureFreshTokens()).resolves.toMatchObject({
          accessToken: 'new-b', refreshToken: 'refresh-b',
        })
      } finally {
        reply.resolve(rotated)
      }
      await expect(pending).resolves.toBeNull()
      await expect(getOpenAIOAuthTokensAsync()).resolves.toMatchObject({
        accessToken: 'new-b', refreshToken: 'refresh-b',
      })
    })

    test('a timeout releases the shared refresh and a later request can retry', async () => {
      const timeout = new DOMException('timed out', 'TimeoutError')
      using refresh = spyOn(client, 'refreshOpenAITokens')
        .mockRejectedValueOnce(timeout).mockResolvedValueOnce(rotated)
      await expect(new OpenAIOAuthService().ensureFreshTokens()).rejects.toBe(timeout)
      expect(refresh.mock.calls[0][1]?.timeoutMs).toBeGreaterThan(0)
      await expect(ensureFreshOpenAITokens()).resolves.toMatchObject({ accessToken: 'new-a' })
      expect(refresh).toHaveBeenCalledTimes(2)
    })

    test('a refresh for another known account cannot replace the original login', async () => {
      const original = { ...expired, accountId: 'account-a' }
      await fsp.writeFile(tokenPath, JSON.stringify(original))
      const claims = Buffer.from(JSON.stringify({ chatgpt_account_id: 'account-b' })).toString('base64url')
      using refresh = spyOn(client, 'refreshOpenAITokens').mockResolvedValue({
        ...rotated, id_token: 'fixture.' + claims + '.fixture',
      })
      expect(await ensureFreshOpenAITokens()).toBeNull()
      expect(JSON.parse(await fsp.readFile(tokenPath, 'utf8'))).toEqual(original)
    })

    test('a late refresh cannot recreate a logged-out account', async () => {
      using refresh = spyOn(client, 'refreshOpenAITokens').mockImplementation(async () => {
        expect(new OpenAIOAuthService().logout()).toBe(true)
        return rotated
      })
      await expect(new OpenAIOAuthService().ensureFreshTokens()).resolves.toBeNull()
      expect(fs.existsSync(tokenPath)).toBe(false)
      expect(getOpenAIOAuthTokens()).toBeNull()
    })

    test('a failed refresh belongs only to the login that started it', async () => {
      using refresh = spyOn(client, 'refreshOpenAITokens').mockImplementation(async () => {
        await fsp.writeFile(tokenPath, JSON.stringify(nextLogin))
        throw new Error('invalid_grant')
      })
      await expect(new OpenAIOAuthService().ensureFreshTokens()).resolves.toBeNull()
      expect(getOpenAIOAuthTokens()).toEqual(nextLogin)
    })

    test('a missing desktop login invalidates the synchronous token cache', async () => {
      expect(getOpenAIOAuthTokens()).toEqual(expired)
      await fsp.unlink(tokenPath)
      await expect(ensureFreshOpenAITokens()).resolves.toBeNull()
      expect(getOpenAIOAuthTokens()).toBeNull()
    })

    test.each(['different', 'identical'])('a login replaced just after publishing a rotation cannot inherit the result with %s credentials', async credentials => {
      using refresh = spyOn(client, 'refreshOpenAITokens').mockResolvedValue(rotated)
      const renameSync = fs.renameSync
      const other = path.join(tmpDir, 'other.json')
      await fsp.writeFile(other, JSON.stringify(nextLogin))
      using rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        renameSync(from, to)
        if (to !== tokenPath) return
        if (credentials === 'identical') fs.copyFileSync(tokenPath, other)
        renameSync(other, tokenPath)
      })
      await expect(new OpenAIOAuthService().ensureFreshTokens()).resolves.toBeNull()
      if (credentials === 'identical') {
        expect(getOpenAIOAuthTokens()).toMatchObject({ accessToken: 'new-a', refreshToken: 'rotated-a' })
      } else {
        expect(getOpenAIOAuthTokens()).toEqual(nextLogin)
      }
    })

    test.each(['change file', 'replace file'])('does not rotate identical credentials after a %s operation', async operation => {
      const original = await fsp.readFile(tokenPath, 'utf8')
      const other = path.join(tmpDir, 'other.json')
      using refresh = spyOn(client, 'refreshOpenAITokens').mockImplementation(async () => {
        await fsp.writeFile(other, original)
        if (operation === 'change file') process.env.OPENAI_CODEX_OAUTH_FILE = other
        else await fsp.rename(other, tokenPath)
        return rotated
      })
      await expect(new OpenAIOAuthService().ensureFreshTokens()).resolves.toBeNull()
      expect(await fsp.readFile(tokenPath, 'utf8')).toBe(original)
      if (operation === 'change file') expect(await fsp.readFile(other, 'utf8')).toBe(original)
    })

    test('a failed file save never publishes the rotation and a later request can retry', async () => {
      using refresh = spyOn(client, 'refreshOpenAITokens').mockResolvedValue(rotated)
      const before = await fsp.readFile(tokenPath, 'utf8')
      const rename = spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('rename failed') })
      try {
        await expect(ensureFreshOpenAITokens()).resolves.toBeNull()
        await expect(new OpenAIOAuthService().ensureFreshTokens()).rejects.toThrow('rename failed')
        expect(await fsp.readFile(tokenPath, 'utf8')).toBe(before)
        expect(getOpenAIOAuthTokens()).toEqual(expired)
        expect((await fsp.readdir(tmpDir)).filter(name => name.includes('.tmp.'))).toEqual([])
      } finally {
        rename.mockRestore()
      }
      await expect(ensureFreshOpenAITokens()).resolves.toMatchObject({ accessToken: 'new-a' })
    })

    test('a failed secure storage update leaves the shared read snapshot intact', async () => {
      unsetTokenFileOverride()
      const snapshot = { openaiCodexOauth: expired, otherProvider: 'untouched' }
      using storage = spyOn(secureStorage, 'getSecureStorage').mockReturnValue(plainTextStorage)
      using read = spyOn(plainTextStorage, 'read').mockReturnValue(snapshot)
      using readAsync = spyOn(plainTextStorage, 'readAsync').mockResolvedValue(snapshot)
      using update = spyOn(plainTextStorage, 'update').mockReturnValue({ success: false })
      using refresh = spyOn(client, 'refreshOpenAITokens').mockResolvedValue(rotated)
      await expect(ensureFreshOpenAITokens()).resolves.toBeNull()
      expect(update).toHaveBeenCalledTimes(1)
      expect(getOpenAIOAuthTokens()).toEqual(expired)
      expect(snapshot).toEqual({ openaiCodexOauth: expired, otherProvider: 'untouched' })
    })

    test('a secure refresh preserves unrelated credentials and account metadata', async () => {
      unsetTokenFileOverride()
      using storage = spyOn(secureStorage, 'getSecureStorage').mockReturnValue(plainTextStorage)
      const original = { openaiCodexOauth: { ...expired, extra: 'retained' }, otherProvider: 'untouched' }
      expect(plainTextStorage.update(original).success).toBe(true)
      using refresh = spyOn(client, 'refreshOpenAITokens').mockResolvedValue(rotated)
      await expect(ensureFreshOpenAITokens()).resolves.toMatchObject({ accessToken: 'new-a' })
      expect(plainTextStorage.read()).toMatchObject({
        openaiCodexOauth: { accessToken: 'new-a', refreshToken: 'rotated-a', extra: 'retained' },
        otherProvider: 'untouched',
      })
    })

    test('a secure login replaced while reading cannot start a refresh with the old token', async () => {
      unsetTokenFileOverride()
      using storage = spyOn(secureStorage, 'getSecureStorage').mockReturnValue(plainTextStorage)
      expect(saveOpenAIOAuthTokens(expired).success).toBe(true)
      const reply = Promise.withResolvers<{ openaiCodexOauth: OpenAIOAuthTokens }>()
      using read = spyOn(plainTextStorage, 'readAsync').mockReturnValueOnce(reply.promise)
      using refresh = spyOn(client, 'refreshOpenAITokens').mockResolvedValue(rotated)
      const pending = new OpenAIOAuthService().ensureFreshTokens()
      expect(saveOpenAIOAuthTokens(nextLogin).success).toBe(true)
      reply.resolve({ openaiCodexOauth: expired })
      await expect(pending).resolves.toBeNull()
      expect(refresh).not.toHaveBeenCalled()
      expect(getOpenAIOAuthTokens()).toEqual(nextLogin)
    })

    test('a secure login replaced outside the service cannot be overwritten by a late response', async () => {
      unsetTokenFileOverride()
      using storage = spyOn(secureStorage, 'getSecureStorage').mockReturnValue(plainTextStorage)
      expect(saveOpenAIOAuthTokens(expired).success).toBe(true)
      using refresh = spyOn(client, 'refreshOpenAITokens').mockImplementation(async () => {
        expect(plainTextStorage.update({ openaiCodexOauth: nextLogin }).success).toBe(true)
        return rotated
      })
      await expect(new OpenAIOAuthService().ensureFreshTokens()).resolves.toBeNull()
      await expect(getOpenAIOAuthTokensAsync()).resolves.toEqual(nextLogin)
    })

    test.each(['switch', 'logout'])('a cached refresh cannot undo an external %s', async change => {
      using storage = useCachedStorage()
      expect(plainTextStorage.update({ openaiCodexOauth: expired }).success).toBe(true)
      const replacement = change === 'switch'
        ? { openaiCodexOauth: nextLogin, otherProvider: 'updated' }
        : { otherProvider: 'updated' }
      using refresh = spyOn(client, 'refreshOpenAITokens').mockImplementation(async () => {
        expect(plainTextStorage.update(replacement).success).toBe(true)
        return rotated
      })
      const result = await new OpenAIOAuthService().ensureFreshTokens()
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(plainTextStorage.read()).toEqual(replacement)
      expect(result).toBeNull()
      expect(getOpenAIOAuthTokens()).toEqual(change === 'switch' ? nextLogin : null)
    })

    test('an external switch does not inherit a cached refresh failure', async () => {
      using storage = useCachedStorage()
      expect(plainTextStorage.update({ openaiCodexOauth: expired }).success).toBe(true)
      using refresh = spyOn(client, 'refreshOpenAITokens').mockImplementation(async () => {
        plainTextStorage.update({ openaiCodexOauth: nextLogin })
        throw new Error('invalid_grant')
      })
      await expect(new OpenAIOAuthService().ensureFreshTokens()).resolves.toBeNull()
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(getOpenAIOAuthTokens()).toEqual(nextLogin)
    })

    test('a request that saw no login cannot adopt an external login or block the next request', async () => {
      using storage = useCachedStorage()
      expect(getOpenAIOAuthTokens()).toBeNull()
      expect(plainTextStorage.update({ openaiCodexOauth: nextLogin }).success).toBe(true)
      await expect(ensureFreshOpenAITokens()).resolves.toBeNull()
      await expect(ensureFreshOpenAITokens()).resolves.toEqual(nextLogin)
    })

    test.each(['expired', 'valid'])('callers cannot reuse a cached %s login read before an external switch', async state => {
      using storage = useCachedStorage()
      using refresh = spyOn(client, 'refreshOpenAITokens').mockResolvedValue(rotated)
      const original = state === 'expired' ? expired : { ...expired, expiresAt: nextLogin.expiresAt }
      expect(plainTextStorage.update({ openaiCodexOauth: original }).success).toBe(true)
      const store = secureStorage.getSecureStorage()
      const release = Promise.withResolvers<void>()
      using read = spyOn(store, 'readAsync').mockImplementationOnce(async () => {
        const snapshot = store.read()
        await release.promise
        return snapshot
      })
      const first = ensureFreshOpenAITokens()
      try {
        expect(read).toHaveBeenCalledTimes(1)
        expect(plainTextStorage.update({ openaiCodexOauth: nextLogin }).success).toBe(true)
        const second = ensureFreshOpenAITokens()
        release.resolve()
        await expect(Promise.all([first, second])).resolves.toEqual([null, null])
        expect(refresh).not.toHaveBeenCalled()
        expect(getOpenAIOAuthTokens()).toEqual(nextLogin)
      } finally {
        release.resolve()
        await first
      }
    })

    test('a successful cached write cannot publish a grant already replaced in storage', async () => {
      using storage = useCachedStorage(() => {
        expect(plainTextStorage.update({ openaiCodexOauth: nextLogin }).success).toBe(true)
      })
      expect(plainTextStorage.update({ openaiCodexOauth: expired }).success).toBe(true)
      using refresh = spyOn(client, 'refreshOpenAITokens').mockResolvedValue(rotated)
      const result = await new OpenAIOAuthService().ensureFreshTokens()
      expect(plainTextStorage.read()?.openaiCodexOauth).toEqual(nextLogin)
      expect(result).toBeNull()
      expect(getOpenAIOAuthTokens()).toEqual(nextLogin)
    })

    test.each([
      ['switch', 'compression'],
      ['logout', 'compression'],
      ['switch', 'routing'],
    ])('a cached login cannot authorize a message after an external %s during %s', async (change, phase) => {
      using storage = useCachedStorage()
      const original = { ...expired, expiresAt: nextLogin.expiresAt }
      expect(plainTextStorage.update({ openaiCodexOauth: original }).success).toBe(true)
      expect(getOpenAIOAuthTokens()).toEqual(original)
      const replacement = change === 'switch' ? { openaiCodexOauth: nextLogin } : {}
      using turn = new OpenAICodexTurnState(new AbortController().signal)
      using routing = spyOn(turn, 'get').mockImplementation(() => {
        if (phase === 'routing') plainTextStorage.update(replacement)
        return 'turn-state'
      })
      using compress = spyOn(Bun, 'zstdCompress').mockImplementation(async body => {
        if (phase === 'compression') plainTextStorage.update(replacement)
        return Bun.zstdCompressSync(body)
      })
      const recipients: (string | null)[] = []
      const send = buildOpenAICodexFetch(async (_url, init) => {
        recipients.push(new Headers(init?.headers).get('authorization'))
        return Response.json({ id: 'fixture', status: 'completed', output: [] })
      }, 'test', turn)
      const compression = process.env.ECHOFLOW_OPENAI_REQUEST_COMPRESSION
      process.env.ECHOFLOW_OPENAI_REQUEST_COMPRESSION = '1'
      try {
        const response = await send('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          body: JSON.stringify({ model: 'gpt-6-astra', messages: [{ role: 'user', content: 'for account A' }] }),
        })
        expect(recipients).toEqual([])
        expect(response.status).toBe(401)
        expect(response.headers.get('x-should-retry')).toBe('false')
      } finally {
        if (compression === undefined) delete process.env.ECHOFLOW_OPENAI_REQUEST_COMPRESSION
        else process.env.ECHOFLOW_OPENAI_REQUEST_COMPRESSION = compression
      }
      expect(routing).toHaveBeenCalledTimes(1)
      expect(compress).toHaveBeenCalledTimes(1)
      expect(getOpenAIOAuthTokens()).toEqual(change === 'switch' ? nextLogin : null)
    })

    test('a 200 error envelope cannot overwrite the previous login', async () => {
      using request = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: 'failed' }))
      const before = await fsp.readFile(tokenPath, 'utf8')
      await expect(ensureFreshOpenAITokens()).resolves.toBeNull()
      expect(request).toHaveBeenCalledTimes(1)
      expect(await fsp.readFile(tokenPath, 'utf8')).toBe(before)
    })
  })

  test('reads desktop token file synchronously', async () => {
    await fsp.writeFile(
      tokenPath,
      JSON.stringify({
        accessToken: 'desktop-access',
        refreshToken: 'desktop-refresh',
        expiresAt: 4_100_000_000_000,
        idToken: 'desktop-id-token',
        email: 'user@example.com',
        accountId: 'acct_desktop',
      }),
      'utf-8',
    )

    const tokens = getOpenAIOAuthTokens()

    expect(tokens).toMatchObject({
      accessToken: 'desktop-access',
      refreshToken: 'desktop-refresh',
      expiresAt: 4_100_000_000_000,
      idToken: 'desktop-id-token',
      email: 'user@example.com',
      accountId: 'acct_desktop',
    })
  })

  test('reads desktop token file asynchronously', async () => {
    await fsp.writeFile(
      tokenPath,
      JSON.stringify({
        accessToken: 'async-access',
        refreshToken: 'async-refresh',
        expiresAt: 4_100_000_000_000,
        email: null,
        accountId: null,
      }),
      'utf-8',
    )

    const tokens = await getOpenAIOAuthTokensAsync()

    expect(tokens?.accessToken).toBe('async-access')
    expect(tokens?.refreshToken).toBe('async-refresh')
  })

  test('writes refreshed tokens back to the desktop token file', async () => {
    const result = saveOpenAIOAuthTokens({
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      expiresAt: 4_100_000_000_000,
      idToken: 'fresh-id-token',
      email: 'fresh@example.com',
      accountId: 'acct_fresh',
    })

    expect(result).toEqual({ success: true })
    const raw = JSON.parse(
      fs.readFileSync(tokenPath, 'utf-8'),
    ) as Record<string, unknown>
    expect(raw).toMatchObject({
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      idToken: 'fresh-id-token',
      email: 'fresh@example.com',
      accountId: 'acct_fresh',
    })
    if (process.platform !== 'win32') {
      expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600)
    }
  })

  test('file-backed save clears legacy secure storage tokens', async () => {
    seedSecureStorage({
      accessToken: 'secure-access',
      refreshToken: 'secure-refresh',
      expiresAt: 4_100_000_000_000,
    })

    const result = saveOpenAIOAuthTokens({
      accessToken: 'file-access',
      refreshToken: 'file-refresh',
      expiresAt: 4_100_000_000_123,
    })

    expect(result).toEqual({ success: true })
    expect(getOpenAIOAuthTokens()?.accessToken).toBe('file-access')

    unsetTokenFileOverride()
    expect(getOpenAIOAuthTokens()).toBeNull()
    await expect(getOpenAIOAuthTokensAsync()).resolves.toBeNull()
  })

  test('deletes the desktop token file when the env override is set', async () => {
    await fsp.writeFile(
      tokenPath,
      JSON.stringify({
        accessToken: 'desktop-access',
        refreshToken: 'desktop-refresh',
        expiresAt: 4_100_000_000_000,
      }),
      'utf-8',
    )

    expect(deleteOpenAIOAuthTokens()).toBe(true)
    expect(fs.existsSync(tokenPath)).toBe(false)
  })

  test('returns null from both getters when env override is set but file is missing', async () => {
    seedSecureStorage({
      accessToken: 'secure-access',
      refreshToken: 'secure-refresh',
      expiresAt: 4_100_000_000_000,
    })

    expect(getOpenAIOAuthTokens()).toBeNull()
    await expect(getOpenAIOAuthTokensAsync()).resolves.toBeNull()
  })

  test('returns null from both getters when env override file contains corrupt json', async () => {
    seedSecureStorage({
      accessToken: 'secure-access',
      refreshToken: 'secure-refresh',
      expiresAt: 4_100_000_000_000,
    })
    await fsp.writeFile(tokenPath, '{ definitely-not-json', 'utf-8')

    expect(getOpenAIOAuthTokens()).toBeNull()
    await expect(getOpenAIOAuthTokensAsync()).resolves.toBeNull()
  })

  test('does not fall back to secure storage after deleting env override file', async () => {
    seedSecureStorage({
      accessToken: 'secure-access',
      refreshToken: 'secure-refresh',
      expiresAt: 4_100_000_000_000,
    })
    await fsp.writeFile(
      tokenPath,
      JSON.stringify({
        accessToken: 'desktop-access',
        refreshToken: 'desktop-refresh',
        expiresAt: 4_100_000_000_000,
      }),
      'utf-8',
    )

    expect(deleteOpenAIOAuthTokens()).toBe(true)
    expect(getOpenAIOAuthTokens()).toBeNull()
    await expect(getOpenAIOAuthTokensAsync()).resolves.toBeNull()

    unsetTokenFileOverride()
    expect(getOpenAIOAuthTokens()).toBeNull()
    await expect(getOpenAIOAuthTokensAsync()).resolves.toBeNull()
  })

  test('reloads sync tokens when OPENAI_CODEX_OAUTH_FILE changes without clearing cache', async () => {
    const tokenPathA = path.join(tmpDir, 'openai-oauth-a.json')
    const tokenPathB = path.join(tmpDir, 'openai-oauth-b.json')
    await fsp.writeFile(
      tokenPathA,
      JSON.stringify({
        accessToken: 'access-a',
        refreshToken: 'refresh-a',
        expiresAt: 4_100_000_000_001,
      }),
      'utf-8',
    )
    await fsp.writeFile(
      tokenPathB,
      JSON.stringify({
        accessToken: 'access-b',
        refreshToken: 'refresh-b',
        expiresAt: 4_100_000_000_002,
      }),
      'utf-8',
    )

    process.env.OPENAI_CODEX_OAUTH_FILE = tokenPathA
    expect(getOpenAIOAuthTokens()?.accessToken).toBe('access-a')

    process.env.OPENAI_CODEX_OAUTH_FILE = tokenPathB
    expect(getOpenAIOAuthTokens()?.accessToken).toBe('access-b')
  })

  test('prefers env-pinned file authority when OPENAI_CODEX_OAUTH_FILE matches the secure-storage sentinel', async () => {
    const sentinelPath = path.join(tmpDir, '__secure-storage__')
    seedSecureStorage({
      accessToken: 'secure-access',
      refreshToken: 'secure-refresh',
      expiresAt: 4_100_000_000_000,
    })

    process.chdir(tmpDir)
    process.env.OPENAI_CODEX_OAUTH_FILE = sentinelPath
    await fsp.writeFile(
      sentinelPath,
      JSON.stringify({
        accessToken: 'file-access',
        refreshToken: 'file-refresh',
        expiresAt: 4_100_000_000_123,
      }),
      'utf-8',
    )
    clearOpenAIOAuthTokenCache()

    expect(getOpenAIOAuthTokens()).toMatchObject({
      accessToken: 'file-access',
      refreshToken: 'file-refresh',
      expiresAt: 4_100_000_000_123,
    })
    await expect(getOpenAIOAuthTokensAsync()).resolves.toMatchObject({
      accessToken: 'file-access',
      refreshToken: 'file-refresh',
      expiresAt: 4_100_000_000_123,
    })
  })

  test('rejects external file authority without reading, changing, or deleting its tokens', async () => {
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'openai-oauth-external-'))
    const externalFile = path.join(outside, 'tokens.json')
    const contents = JSON.stringify({ accessToken: 'outside', refreshToken: 'outside-refresh', expiresAt: 4_100_000_000_000 })
    try {
      await fsp.writeFile(externalFile, contents)
      process.env.OPENAI_CODEX_OAUTH_FILE = externalFile
      expect(() => getOpenAIOAuthTokens()).toThrow('outside the selected storage root')
      await expect(getOpenAIOAuthTokensAsync()).rejects.toThrow('outside the selected storage root')
      expect(saveOpenAIOAuthTokens({ accessToken: 'replacement', refreshToken: 'replacement', expiresAt: 1 }).success).toBe(false)
      expect(deleteOpenAIOAuthTokens()).toBe(false)
      expect(await fsp.readFile(externalFile, 'utf8')).toBe(contents)
      expect(await fsp.readdir(outside)).toEqual(['tokens.json'])
    } finally {
      await fsp.rm(outside, { recursive: true, force: true })
    }
  })

  test('rejects a relative token override rather than resolving it against cwd', async () => {
    process.env.OPENAI_CODEX_OAUTH_FILE = 'openai-oauth.json'
    expect(() => getOpenAIOAuthTokens()).toThrow('absolute path')
    await expect(getOpenAIOAuthTokensAsync()).rejects.toThrow('absolute path')
  })

  test('cleans up tmp file if desktop token rename fails', async () => {
    const renameSyncSpy = spyOn(fs, 'renameSync').mockImplementation(() => {
      const error = new Error('rename failed') as NodeJS.ErrnoException
      error.code = 'EXDEV'
      throw error
    })

    const result = saveOpenAIOAuthTokens({
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      expiresAt: 4_100_000_000_000,
    })

    renameSyncSpy.mockRestore()

    expect(result.success).toBe(false)
    const tmpFiles = (await fsp.readdir(tmpDir)).filter((name) =>
      name.startsWith('openai-oauth.json.tmp.'),
    )
    expect(tmpFiles).toEqual([])
  })
})
