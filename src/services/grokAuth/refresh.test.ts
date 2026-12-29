import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { GrokFetch } from './types.js'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { GROK_OAUTH_TOKEN_ENDPOINT } from './client.js'
import { clearFreshGrokTokenCache, ensureFreshGrokTokens, forceRefreshGrokTokens } from './refresh.js'
import { GROK_OAUTH_FILE_ENV_KEY, saveGrokOAuthTokens } from './storage.js'

function mockRefresh(reply: (params: URLSearchParams) => Response | Promise<Response>): GrokFetch {
  return async (input, init) => {
    expect(String(input)).toBe(GROK_OAUTH_TOKEN_ENDPOINT)
    return reply(new URLSearchParams(String(init?.body)))
  }
}

describe('Grok token refresh helper', () => {
  let tmpDir: string
  let tokenFile: string
  let original: string | undefined

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-refresh-'))
    tokenFile = path.join(tmpDir, 'tokens.json')
    original = process.env[GROK_OAUTH_FILE_ENV_KEY]
    process.env[GROK_OAUTH_FILE_ENV_KEY] = tokenFile
    clearFreshGrokTokenCache()
    await fs.writeFile(tokenFile, JSON.stringify({
      accessToken: 'expired', refreshToken: 'old-refresh', expiresAt: 1,
    }))
  })

  afterEach(async () => {
    clearFreshGrokTokenCache()
    if (original === undefined) delete process.env[GROK_OAUTH_FILE_ENV_KEY]
    else process.env[GROK_OAUTH_FILE_ENV_KEY] = original
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  test('refreshes once and persists a rotated refresh token', async () => {
    let calls = 0
    const fetchOverride: GrokFetch = async () => {
      calls++
      return Response.json({
        access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600,
      })
    }
    await expect(ensureFreshGrokTokens({ fetchOverride })).resolves.toMatchObject({
      accessToken: 'fresh-access', refreshToken: 'rotated-refresh',
    })
    await expect(ensureFreshGrokTokens({ fetchOverride })).resolves.toMatchObject({
      accessToken: 'fresh-access', refreshToken: 'rotated-refresh',
    })
    expect(calls).toBe(1)
    expect(JSON.parse(await fs.readFile(tokenFile, 'utf8'))).toMatchObject({
      accessToken: 'fresh-access', refreshToken: 'rotated-refresh',
    })
  })

  const accountB = {
    accessToken: 'access-b', refreshToken: 'refresh-b', expiresAt: 4_100_000_000_000,
  }

  async function pendingRefresh() {
    const started = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<Response>()
    const result = ensureFreshGrokTokens({
      fetchOverride: mockRefresh(params => {
        expect(params.get('refresh_token')).toBe('old-refresh')
        started.resolve()
        return reply.promise
      }),
    })
    await started.promise
    return { result, finish: reply.resolve }
  }

  for (const status of [200, 401]) {
    test(`a late ${status} refresh response cannot change B after A logs out`, async () => {
      const pending = await pendingRefresh()
      await fs.unlink(tokenFile)
      expect(saveGrokOAuthTokens(accountB)).toBe(true)
      const before = await fs.readFile(tokenFile, 'utf8')
      pending.finish(Response.json(status === 200
        ? { access_token: 'late-a', refresh_token: 'rotated-a' }
        : { error: 'invalid_grant' }, { status }))
      const result = await pending.result
      expect(await fs.readFile(tokenFile, 'utf8')).toBe(before)
      expect(result).toBeNull()
      await expect(ensureFreshGrokTokens({
        fetchOverride: mockRefresh(() => { throw new Error('unexpected refresh') }),
      })).resolves.toEqual(accountB)
    })
  }

  test('a refresh cannot recreate a deleted login', async () => {
    const pending = await pendingRefresh()
    await fs.unlink(tokenFile)
    pending.finish(Response.json({ access_token: 'late-a' }))
    await expect(pending.result).resolves.toBeNull()
    expect(await fs.readdir(tmpDir)).toEqual([])
  })

  test('a switched token file is never the target of an earlier refresh', async () => {
    const before = await fs.readFile(tokenFile, 'utf8')
    const pending = await pendingRefresh()
    const otherFile = path.join(tmpDir, 'other.json')
    await fs.writeFile(otherFile, before)
    process.env[GROK_OAUTH_FILE_ENV_KEY] = otherFile
    pending.finish(Response.json({ access_token: 'late-a' }))
    await expect(pending.result).resolves.toBeNull()
    expect(await fs.readFile(tokenFile, 'utf8')).toBe(before)
    expect(await fs.readFile(otherFile, 'utf8')).toBe(before)
  })

  test('an atomic re-login with the same credentials is a new generation', async () => {
    const before = await fs.readFile(tokenFile, 'utf8')
    const pending = await pendingRefresh()
    const replacement = path.join(tmpDir, 'login.json')
    await fs.writeFile(replacement, before)
    await fs.rename(replacement, tokenFile)
    pending.finish(Response.json({ access_token: 'late-a' }))
    await expect(pending.result).resolves.toBeNull()
    expect(await fs.readFile(tokenFile, 'utf8')).toBe(before)
  })

  test('a reused refresh token cannot restore an earlier cached access token', async () => {
    const fetchOverride = mockRefresh(() => Response.json({ access_token: 'fresh-a' }))
    await ensureFreshGrokTokens({ fetchOverride })
    const login = { ...accountB, refreshToken: 'old-refresh' }
    expect(saveGrokOAuthTokens(login)).toBe(true)
    await expect(ensureFreshGrokTokens({ fetchOverride })).resolves.toEqual(login)
  })

  test('expiry and forced renewals share a single rotation', async () => {
    let calls = 0
    const fetchOverride = mockRefresh(() => {
      calls++
      return Response.json({ access_token: 'fresh-a', refresh_token: 'rotated-a' })
    })
    const results = await Promise.all([
      ensureFreshGrokTokens({ fetchOverride }),
      forceRefreshGrokTokens({ fetchOverride }),
      ensureFreshGrokTokens({ fetchOverride }),
    ])
    expect(calls).toBe(1)
    const saved = JSON.parse(await fs.readFile(tokenFile, 'utf8'))
    expect(saved).toMatchObject({ accessToken: 'fresh-a', refreshToken: 'rotated-a' })
    expect(results).toEqual([saved, saved, saved])
  })

  test('a new login can refresh independently of an earlier pending rotation', async () => {
    const pending = await pendingRefresh()
    expect(saveGrokOAuthTokens({ ...accountB, expiresAt: 1 })).toBe(true)
    const renewed = await ensureFreshGrokTokens({
      fetchOverride: mockRefresh(params => {
        expect(params.get('refresh_token')).toBe('refresh-b')
        return Response.json({ access_token: 'fresh-b' })
      }),
    })
    pending.finish(Response.json({ access_token: 'late-a' }))
    await expect(pending.result).resolves.toBeNull()
    expect(renewed).toMatchObject({ accessToken: 'fresh-b', refreshToken: 'refresh-b' })
    expect(JSON.parse(await fs.readFile(tokenFile, 'utf8'))).toEqual(renewed)
  })

  test('another CLI process cannot rotate the same pending grant twice', async () => {
    const pending = await pendingRefresh()
    const child = Bun.spawn([process.execPath, '--no-env-file', '--eval', `
      import { ensureFreshGrokTokens } from './src/services/grokAuth/refresh.ts'
      const result = await ensureFreshGrokTokens({
        fetchOverride: async () => { throw new Error('duplicate token request') },
      })
      if (result) throw new Error('unexpected concurrent rotation')
    `], {
      cwd: path.resolve(import.meta.dir, '../../..'),
      env: createSandboxedTestEnvironment(path.join(tmpDir, 'child'), { GROK_OAUTH_FILE: tokenFile }),
      stderr: 'pipe',
    })
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    pending.finish(Response.json({ access_token: 'fresh-a' }))
    await expect(pending.result).resolves.toMatchObject({ accessToken: 'fresh-a' })
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
  })

  test('a failed refresh can be retried and an unrotated token stays usable', async () => {
    const fetchOverride = mockRefresh(() => new Response('invalid_grant', { status: 401 }))
    await expect(forceRefreshGrokTokens({ fetchOverride })).rejects.toThrow('Grok token refresh failed: 401')
    await expect(ensureFreshGrokTokens({
      fetchOverride: mockRefresh(() => Response.json({ access_token: 'recovered' })),
    })).resolves.toMatchObject({ accessToken: 'recovered', refreshToken: 'old-refresh' })
  })

  test('an error envelope in a 200 response cannot replace a usable grant', async () => {
    expect(saveGrokOAuthTokens(accountB)).toBe(true)
    const before = await fs.readFile(tokenFile, 'utf8')
    await expect(forceRefreshGrokTokens({
      fetchOverride: mockRefresh(() => Response.json({ error: 'invalid_grant' })),
    })).rejects.toThrow('Invalid Grok OAuth refresh response')
    expect(await fs.readFile(tokenFile, 'utf8')).toBe(before)
  })

  test('preserves unrelated desktop fields when refreshing legacy credentials', async () => {
    await fs.writeFile(tokenFile, JSON.stringify({
      access_token: 'expired', refresh_token: 'old-refresh', expires_at: 1,
      client_id: 'legacy-client', extra: { keep: true },
    }))
    await ensureFreshGrokTokens({
      fetchOverride: mockRefresh(params => {
        expect(params.get('client_id')).toBe('legacy-client')
        return Response.json({ access_token: 'fresh', refresh_token: 'rotated' })
      }),
    })
    const saved = JSON.parse(await fs.readFile(tokenFile, 'utf8'))
    expect(saved).toMatchObject({
      accessToken: 'fresh', refreshToken: 'rotated', clientId: 'legacy-client', extra: { keep: true },
    })
    expect(JSON.stringify(saved)).not.toContain('old-refresh')
  })
})
