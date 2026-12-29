import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getGrokOAuthTokens,
  getGrokOAuthTokensAsync,
  GROK_OAUTH_FILE_ENV_KEY,
  saveGrokOAuthTokens,
} from '../../services/grokAuth/storage.js'
import type { GrokOAuthTokens } from '../../services/grokAuth/types.js'
import { plainTextStorage } from './plainTextStorage'
import type { SecureStorage, SecureStorageData } from './types.js'

let configDir: string
let previousConfigDir: string | undefined

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'secure-storage-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
})

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

// Pins the end state only. update() also passes mode: 0o600 at creation so
// the file is never briefly world-readable before the chmod, but that transient
// window isn't observable here — the chmod would produce this same result.
describe('plainTextStorage.update', () => {
  test('creates the credentials file readable only by its owner', () => {
    const result = plainTextStorage.update({ claudeAiOauth: { accessToken: 'fixture' } })
    expect(result.success).toBe(true)

    const mode = statSync(join(configDir, '.credentials.json')).mode & 0o777
    expect(mode).toBe(0o600)
  })

  test('reports that credentials are stored in plaintext', () => {
    expect(plainTextStorage.update({}).warning).toContain('plaintext')
  })
})

describe('plainTextStorage.read', () => {
  test('round-trips what update wrote', () => {
    const data = {
      claudeAiOauth: { accessToken: 'fixture-token', refreshToken: 'fixture-refresh' },
    }
    plainTextStorage.update(data)
    expect(plainTextStorage.read()).toEqual(data)
  })

  test('shared credentials round-trip independently of the Grok token file', async () => {
    const storage: SecureStorage = plainTextStorage
    const shared = {
      claudeAiOauth: { accessToken: 'legacy-claude', extra: true },
      openaiCodexOauth: {
        accessToken: 'openai', refreshToken: 'refresh', expiresAt: 1000, extra: 'retained',
      },
      mcpXaaIdp: { issuer: { idToken: 'id', expiresAt: 1000 } },
      mcpXaaIdpConfig: { issuer: { clientSecret: 'fixture' } },
      trustedDeviceToken: 'device',
      pluginSecrets: { plugin: { key: 'fixture' } },
      future: { revision: 2 },
    } satisfies SecureStorageData
    expect(storage.update(shared).success).toBe(true)
    const previous = process.env[GROK_OAUTH_FILE_ENV_KEY]
    process.env[GROK_OAUTH_FILE_ENV_KEY] = join(configDir, 'grok.json')
    try {
      const grok: GrokOAuthTokens = {
        accessToken: 'grok', refreshToken: 'grok-refresh', expiresAt: 2000,
      }
      expect(saveGrokOAuthTokens(grok)).toBe(true)
      expect(storage.read()).toEqual(shared)
      expect(await storage.readAsync()).toEqual(shared)
      expect(storage.delete()).toBe(true)
      expect(getGrokOAuthTokens()).toEqual(grok)
      expect(await getGrokOAuthTokensAsync()).toEqual(grok)
    } finally {
      if (previous === undefined) delete process.env[GROK_OAUTH_FILE_ENV_KEY]
      else process.env[GROK_OAUTH_FILE_ENV_KEY] = previous
    }
  })

  test('returns null when nothing has been written', () => {
    expect(plainTextStorage.read()).toBeNull()
  })

  test('returns null rather than throwing on a corrupt file', async () => {
    await Bun.write(join(configDir, '.credentials.json'), '{ not json')
    expect(plainTextStorage.read()).toBeNull()
    expect(await plainTextStorage.readAsync()).toBeNull()
  })
})

describe('plainTextStorage.delete', () => {
  test('removes the file and treats a missing file as success', () => {
    plainTextStorage.update({})
    expect(plainTextStorage.delete()).toBe(true)
    expect(plainTextStorage.delete()).toBe(true)
  })
})
