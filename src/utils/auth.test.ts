import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import * as subprocess from 'execa'
import {
  getAnthropicApiKeyWithSource,
  getApiKeyFromConfigOrMacOSKeychain,
  removeApiKey,
  saveApiKey,
} from './auth.js'
import * as config from './config.js'

describe('getAnthropicApiKeyWithSource', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env.NODE_ENV = 'test'
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_AUTH_TOKEN
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
    delete process.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR
  })

  afterEach(() => {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, originalEnv)
  })

  test('accepts ANTHROPIC_AUTH_TOKEN as CI/test authentication without throwing', () => {
    process.env.ANTHROPIC_AUTH_TOKEN = 'fake-provider-bearer-token'

    expect(getAnthropicApiKeyWithSource()).toEqual({ key: null, source: 'none' })
  })

  test('still rejects CI/test calls with no authentication', () => {
    expect(() => getAnthropicApiKeyWithSource()).toThrow('env var is required')
  })

  test('returns an API key rather than the bearer token when both are configured', () => {
    process.env.ANTHROPIC_AUTH_TOKEN = 'fake-provider-bearer-token'
    process.env.ANTHROPIC_API_KEY = 'fake-api-key'

    expect(getAnthropicApiKeyWithSource()).toEqual({
      key: 'fake-api-key', source: 'ANTHROPIC_API_KEY',
    })
  })
})

describe('Console API key installation', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  if (!originalPlatform) throw new Error('Missing process.platform descriptor')
  const originalCommands = { ...subprocess }
  let stored: string | null
  let current: config.GlobalConfig
  let writeExitCode: number
  let skipWrite: boolean
  let failVerification: boolean
  let onDelete: (() => void) | undefined
  let locked: boolean
  let calls: string[]
  const claudeLogin = {
    account: { accountUuid: 'new', emailAddress: 'new@example.test' },
    ownsGrant: () => true,
    assertCurrent(candidate = current) {
      expect(candidate.primaryApiKey).toBe('previous-fallback')
      expect(candidate.oauthAccount).toBeUndefined()
    },
  }

  beforeEach(() => {
    stored = 'previous-key'
    current = {
      ...config.DEFAULT_GLOBAL_CONFIG,
      primaryApiKey: 'previous-fallback',
      customApiKeyResponses: { approved: ['older-key'], rejected: ['other-key'] },
    }
    writeExitCode = 0
    skipWrite = false
    failVerification = false
    onDelete = undefined
    locked = false
    calls = []
    spyOn(config, 'getGlobalConfig').mockImplementation(() => current)
    spyOn(config, 'saveGlobalConfig').mockImplementation(update => { current = update(current) })
    mock.module('execa', () => ({
      ...originalCommands,
      execaSync(file: string, args: string[]) {
        expect(file).toBe('security')
        expect(args[0]).toBe('find-generic-password')
        return { exitCode: stored === null ? 44 : 0, stdout: stored ?? '' }
      },
      async execa(file: string, args: string[], opts: { input?: string }) {
        expect(file).toBe('security')
        expect(args.join(' ')).not.toContain('console-key')
        const operation = args[0]
        if (!operation) throw new Error('Missing security operation')
        calls.push(operation)
        if (locked) return { exitCode: 36, stdout: '' }
        if (args[0] === 'find-generic-password') {
          if (failVerification && calls.includes('-i')) {
            failVerification = false
            return { exitCode: 36, stdout: '' }
          }
          return { exitCode: stored === null ? 44 : 0, stdout: stored ?? '' }
        }
        if (args[0] === 'delete-generic-password') {
          if (!skipWrite) stored = null
          onDelete?.()
          return { exitCode: 0, stdout: '' }
        }
        expect(args).toEqual(['-i'])
        expect(opts.input).toContain('add-generic-password -U')
        const hex = opts.input?.match(/-X "([a-f0-9]+)"/)?.[1]
        if (!hex) throw new Error('Expected stdin keychain update')
        if (!writeExitCode && !skipWrite) stored = Buffer.from(hex, 'hex').toString()
        return { exitCode: writeExitCode, stdout: '' }
      },
    }))
    Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform)
    getApiKeyFromConfigOrMacOSKeychain.cache.clear?.()
    mock.module('execa', () => originalCommands)
    mock.restore()
  })

  test('updates the keychain in place and retires a stale config fallback', async () => {
    expect(getApiKeyFromConfigOrMacOSKeychain()?.key).toBe('previous-key')
    await saveApiKey('console-key')
    expect(calls).not.toContain('delete-generic-password')
    expect(stored).toBe('console-key')
    expect(getApiKeyFromConfigOrMacOSKeychain()?.key).toBe('console-key')
    expect(current.primaryApiKey).toBeUndefined()
    expect(current.customApiKeyResponses).toEqual({
      approved: ['older-key', 'console-key'], rejected: ['other-key'],
    })
  })

  test('a successful command must actually replace the key that readers see', async () => {
    skipWrite = true
    await expect(saveApiKey('console-key')).rejects.toThrow(/keychain/i)
    expect(stored).toBe('previous-key')
    expect(config.saveGlobalConfig).not.toHaveBeenCalled()
  })

  test('a transient failure verifying the replacement restores the previous entry', async () => {
    failVerification = true
    await expect(saveApiKey('console-key')).rejects.toThrow(/keychain/i)
    expect(stored).toBe('previous-key')
    expect(config.saveGlobalConfig).not.toHaveBeenCalled()
  })

  test('an oversized command cannot truncate an existing keychain entry', async () => {
    await expect(saveApiKey('k'.repeat(2048))).rejects.toThrow(/keychain/i)
    expect(calls).not.toContain('-i')
    expect(stored).toBe('previous-key')
  })

  test('a rejected keychain update cannot discard the previous key or claim a successful login', async () => {
    writeExitCode = 1
    await expect(saveApiKey('console-key')).rejects.toThrow(/keychain/i)
    expect(stored).toBe('previous-key')
    expect(current.primaryApiKey).toBe('previous-fallback')
    expect(config.saveGlobalConfig).not.toHaveBeenCalled()
  })

  test('a locked keychain cannot be mistaken for a missing entry', async () => {
    locked = true
    await expect(saveApiKey('console-key')).rejects.toThrow(/keychain/i)
    expect(stored).toBe('previous-key')
    expect(config.saveGlobalConfig).not.toHaveBeenCalled()
  })

  test('the existing config fallback works if a new keychain item cannot be created', async () => {
    stored = null
    writeExitCode = 1
    await saveApiKey('console-key')
    expect(stored).toBeNull()
    expect(current.primaryApiKey).toBe('console-key')
    expect(getApiKeyFromConfigOrMacOSKeychain()?.key).toBe('console-key')
  })

  test.each(['previous-key', null])('restores the prior keychain entry after a config failure (%j)', async key => {
    stored = key
    spyOn(config, 'saveGlobalConfig').mockImplementation(() => { throw new Error('config rejected') })
    await expect(saveApiKey('console-key')).rejects.toThrow('config rejected')
    expect(stored).toBe(key)
  })

  test('a config failure cannot undo a concurrent keychain update', async () => {
    spyOn(config, 'saveGlobalConfig').mockImplementation(() => {
      stored = 'peer-key'
      throw new Error('config rejected')
    })
    await expect(saveApiKey('console-key')).rejects.toThrow('config rejected')
    expect(stored).toBe('peer-key')
  })

  test('a retried config updater still restores the original fallback and approvals', async () => {
    const previous = current
    spyOn(config, 'saveGlobalConfig').mockImplementationOnce(update => {
      current = update(current)
      current = update(current)
      throw new Error('config flush failed')
    })
    await expect(saveApiKey('console-key')).rejects.toThrow('config flush')
    expect(current).toEqual(previous)
    expect(stored).toBe('previous-key')
  })

  test('a failed Claude account write restores the retired Console key over stdin', async () => {
    spyOn(config, 'saveGlobalConfig').mockImplementation(() => { throw new Error('config rejected') })
    await expect(removeApiKey(claudeLogin)).rejects.toThrow('config rejected')
    expect(calls).toContain('delete-generic-password')
    expect(calls).toContain('-i')
    expect(getApiKeyFromConfigOrMacOSKeychain()?.key).toBe('previous-key')
    expect(current.primaryApiKey).toBe('previous-fallback')
  })

  test('a failed keychain deletion cannot publish a new Claude account', async () => {
    skipWrite = true
    await expect(removeApiKey(claudeLogin)).rejects.toThrow(/keychain/i)
    expect(stored).toBe('previous-key')
    expect(config.saveGlobalConfig).not.toHaveBeenCalled()
  })

  test('an error after deletion cannot restore the old key over a peer Claude login', async () => {
    const peer = { accountUuid: 'peer', emailAddress: 'peer@example.test' }
    onDelete = () => {
      current = { ...current, oauthAccount: peer, primaryApiKey: undefined }
      throw new Error('keychain interrupted')
    }
    await expect(removeApiKey(claudeLogin)).rejects.toThrow('keychain interrupted')
    expect(current.oauthAccount).toEqual(peer)
    expect(stored).toBeNull()
    expect(calls).not.toContain('-i')
  })

  test('the next Claude account cannot inherit a Console key from a late rollback', async () => {
    const peer = { accountUuid: 'peer', emailAddress: 'peer@example.test' }
    spyOn(config, 'saveGlobalConfig').mockImplementation(update => {
      current = { ...update(current), oauthAccount: peer }
      throw new Error('config rejected')
    })
    await expect(removeApiKey(claudeLogin)).rejects.toThrow('config rejected')
    expect(current.oauthAccount).toEqual(peer)
    expect(stored).toBeNull()
    expect(getApiKeyFromConfigOrMacOSKeychain()).toBeNull()
  })

  test('detects a refused config-only update', async () => {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' })
    spyOn(config, 'saveGlobalConfig').mockImplementation(() => {})
    await expect(saveApiKey('console-key')).rejects.toThrow(/save/i)
    expect(current.primaryApiKey).toBe('previous-fallback')
  })
})
