import axios from 'axios'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import * as subprocess from 'execa'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { getIsInteractive, setIsInteractive } from '../../bootstrap/state.js'
import { getBridgeAccessToken } from '../../bridge/bridgeConfig.js'
import { clearTrustedDeviceTokenCache, getTrustedDeviceToken } from '../../bridge/trustedDevice.js'
import { CONSOLE_OAUTH_SCOPES } from '../../constants/oauth.js'
import type { SDKControlRequestInner } from '../../entrypoints/sdk/controlTypes.js'
import * as growthbook from '../../services/analytics/growthbook.js'
import * as analytics from '../../services/analytics/index.js'
import * as firstTokenDate from '../../services/api/firstTokenDate.js'
import * as oauth from '../../services/oauth/client.js'
import * as profiles from '../../services/oauth/getOauthProfile.js'
import { OAuthService } from '../../services/oauth/index.js'
import { parseOAuthTokenResponse } from '../../services/oauth/types.js'
import * as policy from '../../services/policyLimits/index.js'
import * as remoteSettings from '../../services/remoteManagedSettings/index.js'
import * as auth from '../../utils/auth.js'
import { clearOAuthTokenCache, hasProfileScope, saveOAuthTokensIfNeeded } from '../../utils/auth.js'
import * as descriptor from '../../utils/authFileDescriptor.js'
import * as portable from '../../utils/authPortable.js'
import * as config from '../../utils/config.js'
import * as env from '../../utils/env.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { safeParseJSONWithoutCache } from '../../utils/json.js'
import * as lockfile from '../../utils/lockfile.js'
import * as log from '../../utils/log.js'
import * as storage from '../../utils/secureStorage/index.js'
import { plainTextStorage } from '../../utils/secureStorage/plainTextStorage.js'
import * as settings from '../../utils/settings/settings.js'
import * as telemetry from '../../utils/telemetry/instrumentation.js'
import { Stream } from '../../utils/stream.js'
import { getCoreUserData, resetUserCache } from '../../utils/user.js'
import { streamJsonOptions, unexpectedToolCall } from '../__tests__/headlessFixtures.js'
import { authLogin, installOAuthTokens } from './auth.js'

const previousAccount = { accountUuid: 'previous', emailAddress: 'old@example.test' }
const readGlobalConfig = config.getGlobalConfig
const writeGlobalConfig = config.saveGlobalConfig
const replaceKeychain = portable.replaceApiKeyInMacOSKeychain
const readKeychain = portable.readApiKeyFromMacOSKeychain
const fetchFirstTokenDate = firstTokenDate.fetchAndStoreClaudeCodeFirstTokenDate
const previousStorage = {
  claudeAiOauth: { accessToken: 'previous-token', scopes: ['user:profile', 'user:inference'] },
  trustedDeviceToken: 'previous-device',
  pluginSecrets: { fixture: { key: 'independent' } },
}
let configDir: string
const restoreEnv: (() => void)[] = []

function exchange(scope: string, refreshToken?: string) {
  return oauth.formatOAuthTokens(parseOAuthTokenResponse({
    access_token: 'new-token',
    refresh_token: refreshToken,
    expires_in: 3600,
    scope,
    account: { uuid: 'next', email_address: 'next@example.test' },
    organization: { uuid: 'next-org' },
  }), { subscriptionType: null })
}

beforeEach(() => {
  configDir = fs.mkdtempSync(join(tmpdir(), 'oauth-install-'))
  for (const key of [
    'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_BRIDGE_OAUTH_TOKEN',
    'CLAUDE_TRUSTED_DEVICE_TOKEN', 'CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    'CLAUDE_CODE_OAUTH_SCOPES',
  ]) {
    const previous = process.env[key]
    restoreEnv.push(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
    delete process.env[key]
  }
  process.env.CLAUDE_CONFIG_DIR = configDir
  expect(getClaudeConfigHomeDir()).toBe(configDir)
  let current: config.GlobalConfig = {
    ...config.DEFAULT_GLOBAL_CONFIG,
    oauthAccount: { ...previousAccount },
    primaryApiKey: 'previous-key',
    hasCompletedOnboarding: true,
  }
  spyOn(config, 'getGlobalConfig').mockImplementation(() => current)
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => { current = update(current) })
  spyOn(storage, 'getSecureStorage').mockReturnValue(plainTextStorage)
  spyOn(descriptor, 'getOAuthTokenFromFileDescriptor').mockReturnValue(null)
  spyOn(descriptor, 'getApiKeyFromFileDescriptor').mockReturnValue(null)
  spyOn(portable, 'maybeRemoveApiKeyFromMacOSKeychainThrows').mockResolvedValue(undefined)
  spyOn(portable, 'readApiKeyFromMacOSKeychain').mockResolvedValue(null)
  spyOn(portable, 'replaceApiKeyInMacOSKeychain').mockResolvedValue(undefined)
  spyOn(telemetry, 'flushTelemetry').mockResolvedValue(undefined)
  spyOn(analytics, 'logEvent').mockImplementation(() => {})
  spyOn(growthbook, 'getFeatureValue_CACHED_MAY_BE_STALE').mockReturnValue(true)
  spyOn(growthbook, 'refreshGrowthBookAfterAuthChange').mockImplementation(() => {})
  spyOn(policy, 'clearPolicyLimitsCache').mockResolvedValue(undefined)
  spyOn(remoteSettings, 'clearRemoteManagedSettingsCache').mockResolvedValue(undefined)
  spyOn(profiles, 'getOauthProfileFromOauthToken').mockResolvedValue(undefined)
  spyOn(oauth, 'fetchAndStoreUserRoles').mockResolvedValue(undefined)
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue(null)
  spyOn(auth, 'saveApiKey')
  spyOn(firstTokenDate, 'fetchAndStoreClaudeCodeFirstTokenDate').mockResolvedValue(undefined)
  clearOAuthTokenCache()
  clearTrustedDeviceTokenCache()
  expect(plainTextStorage.update(previousStorage).success).toBe(true)
  expect(getBridgeAccessToken()).toBe('previous-token')
  expect(getTrustedDeviceToken()).toBe('previous-device')
})

afterEach(() => {
  mock.restore()
  auth.getApiKeyFromConfigOrMacOSKeychain.cache.clear?.()
  clearOAuthTokenCache()
  clearTrustedDeviceTokenCache()
  for (const restore of restoreEnv.splice(0)) restore()
  fs.rmSync(configDir, { recursive: true, force: true })
})

function expectPreviousLogin() {
  expect(plainTextStorage.read()).toEqual(previousStorage)
  expect(config.getGlobalConfig().oauthAccount).toEqual(previousAccount)
  expect(config.getGlobalConfig().primaryApiKey).toBe('previous-key')
  expect(getBridgeAccessToken()).toBe('previous-token')
  expect(getTrustedDeviceToken()).toBe('previous-device')
  expect(oauth.fetchAndStoreUserRoles).not.toHaveBeenCalled()
  expect(firstTokenDate.fetchAndStoreClaudeCodeFirstTokenDate).not.toHaveBeenCalled()
}

test('access-only issuance is valid, but cannot replace a persistent login', async () => {
  const tokens = exchange('user:inference')
  expect(tokens.refreshToken).toBeNull()
  expect(saveOAuthTokensIfNeeded(tokens).success).toBe(true)
  expectPreviousLogin()
  await expect(installOAuthTokens(tokens)).rejects.toThrow(/refresh/i)
  expectPreviousLogin()
})

test.each([null, 0, 1])('does not install an unusable expiry (%j)', async expiresAt => {
  const tokens = exchange('user:inference', 'new-refresh')
  await expect(installOAuthTokens({ ...tokens, expiresAt })).rejects.toThrow(/OAuth/i)
  expectPreviousLogin()
})

test('a grant that expires while fetching the profile cannot displace the old login', async () => {
  const now = spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const tokens = exchange('user:profile user:inference', 'new-refresh')
  spyOn(profiles, 'getOauthProfileFromOauthToken').mockImplementation(async () => {
    now.mockReturnValue(1_800_003_600_000)
    return undefined
  })
  await expect(installOAuthTokens(tokens)).rejects.toThrow(/OAuth/i)
  expectPreviousLogin()
})

test('auth login reports a failed write without announcing success or replacing the account', async () => {
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(OAuthService.prototype, 'startOAuthFlow').mockResolvedValue(
    exchange('user:profile user:inference', 'new-refresh'),
  )
  spyOn(plainTextStorage, 'update').mockReturnValue({ success: false })
  spyOn(log, 'logError').mockImplementation(() => {})
  const out = spyOn(process.stdout, 'write').mockReturnValue(true)
  const err = spyOn(process.stderr, 'write').mockReturnValue(true)
  const exit = spyOn(process, 'exit').mockImplementation(code => { throw new Error(`exit ${code}`) })
  await expect(authLogin({ claudeai: true })).rejects.toThrow('exit 1')
  expect(exit.mock.calls).toEqual([[1]])
  expect(out).not.toHaveBeenCalledWith('Login successful.\n')
  expect(err.mock.calls[0]?.[0]).toContain('Login failed:')
  expectPreviousLogin()
})

test.each([false, true])('rejects a missing write even when storage reports success=%j', async success => {
  spyOn(plainTextStorage, 'update').mockReturnValue({ success })
  const tokens = exchange('user:profile user:inference', 'new-refresh')
  await expect(installOAuthTokens(tokens)).rejects.toThrow(/OAuth/i)
  expectPreviousLogin()
})

test('an injected bearer matching the exchange does not prove the new grant was saved', async () => {
  const tokens = exchange('user:inference', 'new-refresh')
  const old = {
    claudeAiOauth: {
      accessToken: tokens.accessToken,
      refreshToken: 'old-refresh',
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
    },
  }
  expect(plainTextStorage.update(old).success).toBe(true)
  process.env.CLAUDE_CODE_OAUTH_TOKEN = tokens.accessToken
  clearOAuthTokenCache()
  expect(getBridgeAccessToken()).toBe(tokens.accessToken)
  spyOn(plainTextStorage, 'update').mockReturnValue({ success: true })
  await expect(installOAuthTokens(tokens)).rejects.toThrow(/OAuth/i)
  expect(plainTextStorage.read()).toEqual(old)
  expect(config.getGlobalConfig().oauthAccount).toEqual(previousAccount)
})

test('a failed chmod after the credentials write restores the previous login', async () => {
  spyOn(fs, 'chmodSync').mockImplementationOnce(() => {
    throw new Error('Failed to restrict the fixture file permissions')
  })
  await expect(installOAuthTokens(exchange('user:inference', 'new-refresh'))).rejects.toThrow(/OAuth/i)
  expectPreviousLogin()
})

test.each(['throw', 'refuse'])('a config %s during Claude login preserves the previous identity', async failure => {
  spyOn(config, 'saveGlobalConfig').mockImplementation(() => {
    if (failure === 'throw') throw new Error('config unavailable')
  })
  await expect(installOAuthTokens(exchange('user:inference', 'new-refresh'))).rejects.toThrow(/config/i)
  expectPreviousLogin()
})

test('a rejected Console account write also restores the config key and approval list', async () => {
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  const old = config.getGlobalConfig()
  let saved = old
  spyOn(config, 'getGlobalConfig').mockImplementation(() => saved)
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => {
    const next = update(saved)
    if (next.oauthAccount?.accountUuid === 'next') throw new Error('config unavailable')
    saved = next
  })
  await expect(installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))).rejects.toThrow(/config/i)
  expectPreviousLogin()
  expect(config.getGlobalConfig().customApiKeyResponses).toEqual(old.customApiKeyResponses)
})

test('a failure after writing the account undoes only this login’s config changes', async () => {
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  let saved = config.getGlobalConfig()
  saved = { ...saved, customApiKeyResponses: { approved: ['kept'], rejected: ['denied'] } }
  spyOn(config, 'getGlobalConfig').mockImplementation(() => saved)
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => {
    saved = update(saved)
    if (saved.oauthAccount?.accountUuid === 'next') {
      saved = {
        ...saved,
        verbose: true,
        customApiKeyResponses: {
          approved: [...(saved.customApiKeyResponses?.approved ?? []), 'peer-approved'],
          rejected: ['denied', 'peer-rejected'],
        },
      }
      throw new Error('config flush failed')
    }
  })
  await expect(installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))).rejects.toThrow('config flush')
  expectPreviousLogin()
  expect(saved.verbose).toBe(true)
  expect(saved.customApiKeyResponses).toEqual({
    approved: ['kept', 'peer-approved'], rejected: ['denied', 'peer-rejected'],
  })
})

test('a peer Console login owns the empty OAuth slot when config publication fails', async () => {
  const peer = { accountUuid: 'peer', emailAddress: 'peer@example.test' }
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  let saved = config.getGlobalConfig()
  spyOn(config, 'getGlobalConfig').mockImplementation(() => saved)
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => {
    saved = update(saved)
    if (saved.oauthAccount?.accountUuid === 'next') {
      saved = { ...saved, oauthAccount: peer, primaryApiKey: 'peer-key' }
      throw new Error('config flush failed')
    }
  })
  await expect(installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))).rejects.toThrow('config flush')
  expect(saved.oauthAccount).toEqual(peer)
  expect(saved.primaryApiKey).toBe('peer-key')
  expect(getBridgeAccessToken()).toBeUndefined()
  expect(getTrustedDeviceToken()).toBeUndefined()
})

test('a failed credential write cannot resurrect OAuth over a peer Console login', async () => {
  const peer = { accountUuid: 'peer', emailAddress: 'peer@example.test' }
  const update = plainTextStorage.update
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  spyOn(plainTextStorage, 'update').mockImplementationOnce(data => {
    expect(update(data).success).toBe(true)
    config.saveGlobalConfig(current => ({ ...current, oauthAccount: peer, primaryApiKey: 'peer-key' }))
    return { success: false }
  })
  await expect(installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))).rejects.toThrow(/OAuth/i)
  expect(config.getGlobalConfig().oauthAccount).toEqual(peer)
  expect(config.getGlobalConfig().primaryApiKey).toBe('peer-key')
  expect(getBridgeAccessToken()).toBeUndefined()
  expect(getTrustedDeviceToken()).toBeUndefined()
  expect(auth.saveApiKey).not.toHaveBeenCalled()
})

test('rollback cannot attach the previous account or key to a newer unprofiled grant', async () => {
  const restoreKey = mock(async () => {})
  spyOn(portable, 'replaceApiKeyInMacOSKeychain').mockResolvedValue(restoreKey)
  let saved = config.getGlobalConfig()
  spyOn(config, 'getGlobalConfig').mockImplementation(() => saved)
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => {
    const next = update(saved)
    if (next === saved) return
    saved = next
    if (!saved.oauthAccount) {
      expect(plainTextStorage.update({ claudeAiOauth: { accessToken: 'peer' } }).success).toBe(true)
      throw new Error('config flush failed')
    }
  })
  const tokens = exchange('user:inference', 'new-refresh')
  await expect(installOAuthTokens({ ...tokens, tokenAccount: undefined })).rejects.toThrow('config flush')
  expect(getBridgeAccessToken()).toBe('peer')
  expect(saved.oauthAccount).toBeUndefined()
  expect(saved.primaryApiKey).toBeUndefined()
  expect(restoreKey).not.toHaveBeenCalled()
})

test('a failed write never rolls back a different writer’s credentials', async () => {
  const update = plainTextStorage.update
  const peer = { claudeAiOauth: { accessToken: 'peer' }, trustedDeviceToken: 'peer-device' }
  spyOn(plainTextStorage, 'update').mockImplementationOnce(() => {
    expect(update(peer).success).toBe(true)
    return { success: false }
  })
  await expect(installOAuthTokens(exchange('user:inference', 'new-refresh'))).rejects.toThrow(/OAuth/i)
  expect(plainTextStorage.read()).toEqual(peer)
})

test('a transient credential verification failure restores the previous login', async () => {
  const update = plainTextStorage.update
  spyOn(plainTextStorage, 'update').mockImplementationOnce(data => {
    const result = update(data)
    spyOn(plainTextStorage, 'read').mockReturnValueOnce(null)
    return result
  })
  await expect(installOAuthTokens(exchange('user:inference', 'new-refresh'))).rejects.toThrow(/verify/i)
  expectPreviousLogin()
})

test('a new login waits for a slow renewal of the old grant before taking its snapshot', async () => {
  useOnDiskConfig()
  const old = { ...previousStorage.claudeAiOauth, refreshToken: 'old-refresh', expiresAt: 1 }
  expect(plainTextStorage.update({ ...previousStorage, claudeAiOauth: old }).success).toBe(true)
  clearOAuthTokenCache()
  const exchanging = Promise.withResolvers<void>()
  spyOn(oauth, 'refreshOAuthToken').mockImplementation(async () => {
    exchanging.resolve()
    await Bun.sleep(5200)
    return {
      ...old, accessToken: 'renewed', expiresAt: Date.now() + 3600_000,
      subscriptionType: null, rateLimitTier: null,
    }
  })
  const renewal = auth.checkAndRefreshOAuthTokenIfNeeded()
  await Promise.race([exchanging.promise, renewal])
  try {
    expect(await lockfile.check(configDir)).toBe(true)
    await installOAuthTokens(exchange('user:inference', 'new-refresh'), 'cli')
  } finally {
    await renewal
  }
  expect(await renewal).toBe(true)
  expect(getBridgeAccessToken()).toBe('new-token')
  expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe('next')
  expect(await lockfile.check(configDir)).toBe(false)
})

test('a cancelled SDK login stops waiting for the refresh lock', async () => {
  const release = await lockfile.lock(configDir)
  const acquire = lockfile.lock
  let active = true
  spyOn(lockfile, 'lock').mockImplementationOnce((path, options) => {
    active = false
    return acquire(path, options)
  })
  try {
    const attempt = installOAuthTokens(exchange('user:inference', 'new-refresh'), () => {
      if (!active) throw new Error('Login cancelled')
    })
    await expect(attempt).rejects.toThrow('cancelled')
    expect(await lockfile.check(configDir)).toBe(true)
    expectPreviousLogin()
  } finally {
    await release()
  }
})

test('a new login can finish when it supersedes a pending Keychain write', async () => {
  const writing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const restoreKey = mock(async () => {})
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  spyOn(portable, 'replaceApiKeyInMacOSKeychain').mockImplementationOnce(async () => {
    writing.resolve()
    await release.promise
    return restoreKey
  })
  let current = true
  const first = installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')), () => {
    if (!current) throw new Error('Login cancelled')
  })
  await writing.promise
  current = false
  const second = installOAuthTokens(exchange('user:inference', 'new-refresh'))
  release.resolve()
  await expect(first).rejects.toThrow('cancelled')
  await second
  expect(restoreKey).toHaveBeenCalledTimes(1)
  expect(getBridgeAccessToken()).toBe('new-token')
  expect(config.getGlobalConfig().primaryApiKey).toBeUndefined()
  expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe('next')
})

test('roles belong to the installed account even if the login changes during cache cleanup', async () => {
  const accounts: (string | undefined)[] = []
  spyOn(oauth, 'fetchAndStoreUserRoles').mockImplementation(async () => {
    accounts.push(config.getGlobalConfig().oauthAccount?.accountUuid)
  })
  spyOn(remoteSettings, 'clearRemoteManagedSettingsCache').mockImplementation(async () => {
    config.saveGlobalConfig(current => ({ ...current, oauthAccount: previousAccount }))
  })
  await installOAuthTokens(exchange('user:profile user:inference', 'new-refresh'))
  expect(accounts).toEqual(['next'])
  expect(config.getGlobalConfig().oauthAccount).toEqual(previousAccount)
  expect(firstTokenDate.fetchAndStoreClaudeCodeFirstTokenDate).not.toHaveBeenCalled()
})

test('a replaced grant stops follow-up requests even while the account config is unchanged', async () => {
  spyOn(remoteSettings, 'clearRemoteManagedSettingsCache').mockImplementation(async () => {
    expect(plainTextStorage.update({
      ...plainTextStorage.read(),
      claudeAiOauth: { accessToken: 'peer-token' },
    }).success).toBe(true)
  })
  await installOAuthTokens(exchange('user:profile user:inference', 'new-refresh'))
  expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe('next')
  expect(plainTextStorage.read()?.claudeAiOauth?.accessToken).toBe('peer-token')
  expect(firstTokenDate.fetchAndStoreClaudeCodeFirstTokenDate).not.toHaveBeenCalled()
})

function serveFirstTokenDate(respond: () => unknown) {
  const adapter = axios.defaults.adapter
  restoreEnv.push(() => { axios.defaults.adapter = adapter })
  const requests: { path: string; authorization: string }[] = []
  axios.defaults.adapter = async request => {
    requests.push({
      path: new URL(request.url ?? '').pathname,
      authorization: String(request.headers.get('Authorization')),
    })
    return { config: request, data: await respond(), status: 200, statusText: 'OK', headers: {} }
  }
  spyOn(firstTokenDate, 'fetchAndStoreClaudeCodeFirstTokenDate').mockImplementation(fetchFirstTokenDate)
  return requests
}

test.each([undefined, null, '2020-01-01T00:00:00Z'])(
  'a successful account switch fetches the date for the new login (previous %j)', async previous => {
    config.saveGlobalConfig(current => ({ ...current, claudeCodeFirstTokenDate: previous }))
    const date = '2025-05-05T00:00:00Z'
    const requests = serveFirstTokenDate(() => ({ first_token_date: date }))
    await installOAuthTokens(exchange('user:profile user:inference', 'new-refresh'))
    expect(requests).toEqual([{
      path: '/api/organization/claude_code_first_token_date', authorization: 'Bearer new-token',
    }])
    expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe('next')
    expect(config.getGlobalConfig().claudeCodeFirstTokenDate).toBe(date)
  },
)

test('a same-account login keeps a cached null date', async () => {
  config.saveGlobalConfig(current => ({
    ...current,
    oauthAccount: { accountUuid: 'next', organizationUuid: 'next-org', emailAddress: 'next@example.test' },
    claudeCodeFirstTokenDate: null,
  }))
  const requests = serveFirstTokenDate(() => ({ first_token_date: '2025-01-01' }))
  await installOAuthTokens(exchange('user:profile user:inference', 'new-refresh'))
  expect(requests).toEqual([])
  expect(config.getGlobalConfig().claudeCodeFirstTokenDate).toBeNull()
})

test('two logins without account IDs cannot share the earlier grant’s date', async () => {
  config.saveGlobalConfig(current => ({
    ...current, oauthAccount: undefined, claudeCodeFirstTokenDate: '2021-01-01',
  }))
  const requests = serveFirstTokenDate(() => ({ first_token_date: null }))
  const tokens = exchange('user:profile user:inference', 'new-refresh')
  await installOAuthTokens({ ...tokens, tokenAccount: undefined })
  expect(requests).toHaveLength(1)
  expect(config.getGlobalConfig().claudeCodeFirstTokenDate).toBeNull()
})

test('a failed account switch leaves the cached date with the previous login', async () => {
  config.saveGlobalConfig(current => ({ ...current, claudeCodeFirstTokenDate: '2021-01-01' }))
  spyOn(plainTextStorage, 'update').mockReturnValue({ success: false })
  await expect(installOAuthTokens(exchange('user:inference', 'new-refresh'))).rejects.toThrow(/OAuth/)
  expectPreviousLogin()
  expect(config.getGlobalConfig().claudeCodeFirstTokenDate).toBe('2021-01-01')
})

test('the previous organization’s date cannot survive a switch with a failed metadata request', async () => {
  config.saveGlobalConfig(current => ({
    ...current,
    oauthAccount: { accountUuid: 'next', organizationUuid: 'other-org', emailAddress: 'next@example.test' },
    claudeCodeFirstTokenDate: '2020-02-01T00:00:00Z',
  }))
  spyOn(log, 'logError').mockImplementation(() => {})
  const requests = serveFirstTokenDate(() => { throw new Error('metadata unavailable') })
  await installOAuthTokens(exchange('user:profile user:inference', 'new-refresh'))
  expect(getBridgeAccessToken()).toBe('new-token')
  expect(config.getGlobalConfig().oauthAccount?.organizationUuid).toBe('next-org')
  expect(config.getGlobalConfig().claudeCodeFirstTokenDate).toBeUndefined()
  expect(requests).toHaveLength(1)
})

test('a cancelled SDK sign-in cannot publish metadata from an in-flight request', async () => {
  let active = true
  const requests = serveFirstTokenDate(() => {
    active = false
    return { first_token_date: '2025-02-01' }
  })
  const login = installOAuthTokens(exchange('user:profile user:inference', 'new-refresh'), () => {
    if (!active) throw new Error('Login cancelled')
  })
  await expect(login).rejects.toThrow('cancelled')
  expect(requests).toHaveLength(1)
  expect(config.getGlobalConfig().claudeCodeFirstTokenDate).toBeUndefined()
})

test('an injected bearer cannot supply metadata for the newly installed account', async () => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'external-bearer'
  const requests = serveFirstTokenDate(() => ({ first_token_date: '2025-01-01' }))
  await installOAuthTokens(exchange('user:profile user:inference', 'new-refresh'))
  expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe('next')
  expect(config.getGlobalConfig().claudeCodeFirstTokenDate).toBeUndefined()
  expect(requests).toEqual([])
})

test('a delayed first-token response cannot overwrite the next successful login', async () => {
  const started = Promise.withResolvers<void>()
  const delayed = Promise.withResolvers<{ first_token_date: string }>()
  const requests = serveFirstTokenDate(() => {
    if (requests.length === 1) {
      started.resolve()
      return delayed.promise
    }
    return { first_token_date: null }
  })
  const tokens = exchange('user:profile user:inference', 'new-refresh')
  const first = installOAuthTokens(tokens)
  try {
    await Promise.race([started.promise, first])
    expect(requests).toHaveLength(1)
    await installOAuthTokens({
      ...tokens, accessToken: 'second', refreshToken: 'second-refresh',
      tokenAccount: { uuid: 'second', emailAddress: 'second@example.test', organizationUuid: 'second-org' },
    })
    expect(config.getGlobalConfig().claudeCodeFirstTokenDate).toBeNull()
  } finally {
    delayed.resolve({ first_token_date: '2020-01-01' })
    await first
  }
  expect(requests.map(request => request.authorization)).toEqual(['Bearer new-token', 'Bearer second'])
  expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe('second')
  expect(config.getGlobalConfig().claudeCodeFirstTokenDate).toBeNull()
  expect(getBridgeAccessToken()).toBe('second')
})

test.each([
  { uuid: 'other', organization: 'next-org' },
  { uuid: 'next', organization: 'other-org' },
])('the fallback profile must match the exchanged account and organization (%j)', async conflict => {
  spyOn(profiles, 'getOauthProfileFromOauthToken').mockResolvedValue({
    account: { uuid: conflict.uuid, email: 'fixture@example.test', created_at: undefined },
    organization: { uuid: conflict.organization },
  })
  await expect(installOAuthTokens(exchange('user:profile user:inference', 'new-refresh')))
    .rejects.toThrow(/account|organization/i)
  expectPreviousLogin()
})

test('a matching fallback profile and a rotated grant are published together', async () => {
  spyOn(profiles, 'getOauthProfileFromOauthToken').mockResolvedValue({
    account: { uuid: 'next', email: 'fresh@example.test', display_name: 'New', created_at: '2020-01-02' },
    organization: { uuid: 'next-org', has_extra_usage_enabled: false, billing_type: 'fixture' },
  })
  await installOAuthTokens(exchange('user:profile user:inference', 'new-refresh'))
  expect(getBridgeAccessToken()).toBe('new-token')
  expect(config.getGlobalConfig().oauthAccount).toEqual({
    accountUuid: 'next', emailAddress: 'fresh@example.test', displayName: 'New',
    organizationUuid: 'next-org', hasExtraUsageEnabled: false,
    billingType: 'fixture', accountCreatedAt: '2020-01-02',
  })
})

test('a refreshable inference login replaces Bridge credentials without granting profile access', async () => {
  const tokens = exchange('user:inference', 'new-refresh')
  await installOAuthTokens(tokens)
  expect(getBridgeAccessToken()).toBe('new-token')
  expect(hasProfileScope()).toBe(false)
  expect(getTrustedDeviceToken()).toBeUndefined()
  expect(plainTextStorage.read()?.pluginSecrets).toEqual(previousStorage.pluginSecrets)
  expect(plainTextStorage.read()?.claudeAiOauth).toEqual({
    accessToken: 'new-token',
    refreshToken: 'new-refresh',
    expiresAt: tokens.expiresAt,
    scopes: ['user:inference'],
    subscriptionType: null,
    rateLimitTier: null,
  })
  expect(config.getGlobalConfig().oauthAccount).toMatchObject({
    accountUuid: 'next', organizationUuid: 'next-org', emailAddress: 'next@example.test',
  })
  expect(config.getGlobalConfig().primaryApiKey).toBeUndefined()
  expect(config.getGlobalConfig().hasCompletedOnboarding).toBe(true)
  expect(oauth.requestConsoleApiKey).not.toHaveBeenCalled()
  expect(auth.saveApiKey).not.toHaveBeenCalled()
  expect(oauth.fetchAndStoreUserRoles).toHaveBeenCalledWith('new-token')
  expect(firstTokenDate.fetchAndStoreClaudeCodeFirstTokenDate).toHaveBeenCalledTimes(1)
})

test('profile-less login cannot inherit the previous organization or Bridge device', async () => {
  const tokens = exchange('user:profile user:inference', 'new-refresh')
  await installOAuthTokens({ ...tokens, tokenAccount: undefined })
  expect(config.getGlobalConfig().oauthAccount).toBeUndefined()
  expect(getTrustedDeviceToken()).toBeUndefined()
  expect(getBridgeAccessToken()).toBe('new-token')
})

test('Console without a returned API key fails before discarding the previous login', async () => {
  const tokens = exchange(CONSOLE_OAUTH_SCOPES.join(' '))
  await expect(installOAuthTokens(tokens)).rejects.toThrow('Unable to create API key')
  expect(oauth.requestConsoleApiKey).toHaveBeenCalledWith('new-token')
  expect(auth.saveApiKey).not.toHaveBeenCalled()
  expectPreviousLogin()
})

test('a failed OAuth store update cannot activate a Console key alongside the previous account', async () => {
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  spyOn(plainTextStorage, 'update').mockReturnValue({ success: false })
  await expect(installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))).rejects.toThrow(/OAuth/i)
  expect(auth.saveApiKey).not.toHaveBeenCalled()
  expectPreviousLogin()
})

test('a Console key write failure restores the previous OAuth grant and Bridge device', async () => {
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  spyOn(auth, 'saveApiKey').mockRejectedValue(new Error('key storage unavailable'))
  await expect(installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))).rejects.toThrow('key storage')
  expectPreviousLogin()
})

test('restoring a failed Console login merges concurrent plugin and MCP changes', async () => {
  const independent = {
    pluginSecrets: { fixture: { key: 'edited' } },
    mcpOAuthClientConfig: { fixture: { clientSecret: 'fixture-client' } },
    future: { enabled: true },
  }
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  spyOn(auth, 'saveApiKey').mockImplementation(async () => {
    expect(plainTextStorage.update({ ...plainTextStorage.read(), ...independent }).success).toBe(true)
    throw new Error('key storage unavailable')
  })
  await expect(installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))).rejects.toThrow('key storage')
  expect(plainTextStorage.read()).toEqual({ ...previousStorage, ...independent })
  expect(getBridgeAccessToken()).toBe('previous-token')
  expect(getTrustedDeviceToken()).toBe('previous-device')
})

test('compensation for a failed Console key write preserves a concurrent login', async () => {
  const peer = { ...previousStorage, claudeAiOauth: { accessToken: 'peer' } }
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  spyOn(auth, 'saveApiKey').mockImplementation(async () => {
    expect(plainTextStorage.update(peer).success).toBe(true)
    throw new Error('key storage unavailable')
  })
  await expect(installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))).rejects.toThrow('key storage')
  expect(plainTextStorage.read()).toEqual(peer)
  expect(oauth.fetchAndStoreUserRoles).not.toHaveBeenCalled()
})

test.each([false, true])('a Console response cannot displace a peer login (config visible: %j)', async visible => {
  const peer = { claudeAiOauth: { accessToken: 'peer' }, trustedDeviceToken: 'peer-device' }
  const account = { accountUuid: 'peer', emailAddress: 'peer@example.test' }
  spyOn(oauth, 'requestConsoleApiKey').mockImplementation(async () => {
    expect(plainTextStorage.update(peer).success).toBe(true)
    if (visible) config.saveGlobalConfig(current => ({ ...current, oauthAccount: account }))
    return 'late-key'
  })
  await expect(installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))).rejects.toThrow(/changed/i)
  expect(plainTextStorage.read()).toEqual(peer)
  expect(config.getGlobalConfig().oauthAccount).toEqual(visible ? account : previousAccount)
  expect(auth.saveApiKey).not.toHaveBeenCalled()
  expect(oauth.fetchAndStoreUserRoles).not.toHaveBeenCalled()
})

test('a late profile cannot install a grant over a peer logout', async () => {
  spyOn(profiles, 'getOauthProfileFromOauthToken').mockImplementation(async () => {
    expect(plainTextStorage.delete()).toBe(true)
    config.saveGlobalConfig(current => ({ ...current, oauthAccount: undefined, primaryApiKey: undefined }))
    return undefined
  })
  await expect(installOAuthTokens(exchange('user:inference', 'new-refresh'))).rejects.toThrow(/changed/i)
  expect(plainTextStorage.read()).toBeNull()
  expect(config.getGlobalConfig().oauthAccount).toBeUndefined()
  expect(oauth.fetchAndStoreUserRoles).not.toHaveBeenCalled()
})

function useOnDiskConfig() {
  const file = join(configDir, '.claude.json')
  const nodeEnv = process.env.NODE_ENV
  restoreEnv.push(() => {
    config._setGlobalConfigCacheForTesting(null)
    if (nodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = nodeEnv
  })
  fs.writeFileSync(file, JSON.stringify(config.getGlobalConfig()))
  spyOn(env, 'getGlobalClaudeFile').mockReturnValue(file)
  spyOn(config, 'getGlobalConfig').mockImplementation(readGlobalConfig)
  spyOn(config, 'saveGlobalConfig').mockImplementation(writeGlobalConfig)
  process.env.NODE_ENV = 'production'
  config.enableConfigs()
  expect(config.refreshGlobalConfigFromDisk()).toBe(true)
  return file
}

test.each([
  { consoleLogin: false, previous: '2020-01-01' },
  { consoleLogin: true, previous: null },
])('the first account write retires the old date on disk (Console: $consoleLogin)', async ({ consoleLogin, previous }) => {
  const shared = { futureSetting: { enabled: true } }
  config.saveGlobalConfig(current => ({ ...current, ...shared, claudeCodeFirstTokenDate: previous }))
  const file = useOnDiskConfig()
  const writes: unknown[] = []
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => {
    writeGlobalConfig(update)
    writes.push(safeParseJSONWithoutCache(fs.readFileSync(file, 'utf8')))
  })
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  const tokens = consoleLogin
    ? exchange(CONSOLE_OAUTH_SCOPES.join(' '))
    : exchange('user:inference', 'new-refresh')
  await installOAuthTokens(tokens)
  expect(writes[0]).toMatchObject({ ...shared, oauthAccount: { accountUuid: 'next' } })
  expect(writes[0]).not.toHaveProperty('claudeCodeFirstTokenDate')
  expect(writes).toHaveLength(1)
  expect(config.getGlobalConfig().primaryApiKey).toBe(consoleLogin ? 'console-key' : undefined)
})

test.each(['refuse', 'throw'])('date invalidation failure (%s) rejects the entire account switch', async failure => {
  config.saveGlobalConfig(current => ({ ...current, claudeCodeFirstTokenDate: null }))
  const file = useOnDiskConfig()
  const before = fs.readFileSync(file, 'utf8')
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => {
    writeGlobalConfig(current => {
      const next = update(current)
      if (next.claudeCodeFirstTokenDate !== undefined) return next
      if (failure === 'throw') throw new Error('config unavailable')
      return current
    })
  })
  await expect(installOAuthTokens(exchange('user:inference', 'new-refresh'))).rejects.toThrow(/config/i)
  expect(fs.readFileSync(file, 'utf8')).toBe(before)
  expectPreviousLogin()
  expect(config.getGlobalConfig().claudeCodeFirstTokenDate).toBeNull()
  expect(policy.clearPolicyLimitsCache).not.toHaveBeenCalled()
})

test('a rejected date change cannot pass verification for two profile-less grants', async () => {
  config.saveGlobalConfig(current => ({
    ...current, oauthAccount: undefined, primaryApiKey: undefined, claudeCodeFirstTokenDate: '2020-01-01',
  }))
  const file = useOnDiskConfig()
  const before = fs.readFileSync(file, 'utf8')
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => {
    writeGlobalConfig(current => {
      const next = update(current)
      return next.claudeCodeFirstTokenDate === undefined ? current : next
    })
  })
  const tokens = exchange('user:inference', 'new-refresh')
  await expect(installOAuthTokens({ ...tokens, tokenAccount: undefined })).rejects.toThrow(/config/i)
  expect(plainTextStorage.read()).toEqual(previousStorage)
  expect(fs.readFileSync(file, 'utf8')).toBe(before)
  expect(safeParseJSONWithoutCache(fs.readFileSync(file, 'utf8'))).toMatchObject({
    claudeCodeFirstTokenDate: '2020-01-01',
  })
  expect(oauth.fetchAndStoreUserRoles).not.toHaveBeenCalled()
})

test.each([null, '2020-01-01'])('a failed flush restores the previous account and date (%j) on disk', async previous => {
  config.saveGlobalConfig(current => ({ ...current, claudeCodeFirstTokenDate: previous }))
  const file = useOnDiskConfig()
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  let published: unknown
  spyOn(config, 'saveGlobalConfig').mockImplementationOnce(update => {
    writeGlobalConfig(update)
    published = safeParseJSONWithoutCache(fs.readFileSync(file, 'utf8'))
    writeGlobalConfig(current => ({ ...current, futureSetting: { edited: true } }))
    throw new Error('config flush failed')
  })
  await expect(installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))).rejects.toThrow('config flush')
  expect(published).toMatchObject({ oauthAccount: { accountUuid: 'next' }, primaryApiKey: 'console-key' })
  expect(published).not.toHaveProperty('claudeCodeFirstTokenDate')
  expect(safeParseJSONWithoutCache(fs.readFileSync(file, 'utf8'))).toMatchObject({
    oauthAccount: previousAccount, primaryApiKey: 'previous-key',
    claudeCodeFirstTokenDate: previous, futureSetting: { edited: true },
  })
  expectPreviousLogin()
})

test.each(['roles', 'org validation'])('CLI login reports replacement during %s without announcing success', async phase => {
  const file = useOnDiskConfig()
  const peer = { accountUuid: 'peer', emailAddress: 'peer@example.test' }
  function replaceLogin() {
    const configOnDisk = { ...config.getGlobalConfig(), oauthAccount: peer, primaryApiKey: 'peer-key' }
    fs.writeFileSync(file, JSON.stringify(configOnDisk))
    expect(plainTextStorage.update({}).success).toBe(true)
  }
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  if (phase === 'roles') {
    spyOn(OAuthService.prototype, 'startOAuthFlow').mockResolvedValue(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))
    spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
    spyOn(oauth, 'fetchAndStoreUserRoles').mockImplementation(async () => replaceLogin())
  } else {
    process.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN = 'new-refresh'
    process.env.CLAUDE_CODE_OAUTH_SCOPES = 'user:inference'
    spyOn(oauth, 'refreshOAuthToken').mockResolvedValue(exchange('user:inference', 'new-refresh'))
    spyOn(auth, 'validateForceLoginOrg').mockImplementation(async () => {
      replaceLogin()
      return { valid: true }
    })
  }
  spyOn(log, 'logError').mockImplementation(() => {})
  const out = spyOn(process.stdout, 'write').mockReturnValue(true)
  const err = spyOn(process.stderr, 'write').mockReturnValue(true)
  const exit = spyOn(process, 'exit').mockImplementation(code => { throw new Error(`exit ${code}`) })
  await expect(authLogin({ console: phase === 'roles' })).rejects.toThrow('exit 1')
  expect(exit.mock.calls).toEqual([[1]])
  expect(out).not.toHaveBeenCalledWith('Login successful.\n')
  expect(err.mock.calls[0]?.[0]).toContain('OAuth login changed')
  expect(safeParseJSONWithoutCache(fs.readFileSync(file, 'utf8'))).toMatchObject({
    oauthAccount: peer, primaryApiKey: 'peer-key',
  })
  expect(plainTextStorage.read()?.claudeAiOauth).toBeUndefined()
})

test('SDK completion rejects a Console key replaced by another process during role lookup', async () => {
  await using sdk = await openSdkLogin()
  useOnDiskConfig()
  spyOn(oauth, 'exchangeCodeForTokens').mockResolvedValue(parseOAuthTokenResponse({
    access_token: 'console-token', scope: CONSOLE_OAUTH_SCOPES.join(' '), expires_in: 3600,
  }))
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  let peerExit: number | undefined
  spyOn(oauth, 'fetchAndStoreUserRoles').mockImplementation(async () => {
    // A second writer can finish before the config watcher's next poll.
    const peer = Bun.spawnSync([
      process.execPath, '--no-env-file', '--no-install', '-e', `
        const fs = require('node:fs')
        const file = '.claude.json'
        const config = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (config.primaryApiKey !== 'console-key' || config.oauthAccount) process.exit(1)
        fs.writeFileSync(file, JSON.stringify({ ...config, primaryApiKey: 'peer-key' }))
      `,
    ], { cwd: configDir, env: createSandboxedTestEnvironment(configDir), timeout: 5000 })
    peerExit = peer.exitCode
  })
  sdk.send('console-callback', await sdk.start('console'))
  expect(await sdk.response()).toMatchObject({
    request_id: 'console-callback', subtype: 'error', error: expect.stringMatching(/changed/i),
  })
  expect(peerExit).toBe(0)
  expect(config.getGlobalConfig().primaryApiKey).toBe('peer-key')
  expect(config.getGlobalConfig().oauthAccount).toBeUndefined()
  expect(getBridgeAccessToken()).toBeUndefined()
})

test('a late Console response cannot displace a Keychain-only login without a profile', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  if (!platform) throw new Error('Missing process.platform descriptor')
  const commands = { ...subprocess }
  restoreEnv.push(() => {
    Object.defineProperty(process, 'platform', platform)
    mock.module('execa', () => commands)
  })
  let key = 'initial-key'
  const writes: string[] = []
  mock.module('execa', () => ({
    ...commands,
    async execa(file: string, args: string[]) {
      expect(file).toBe('security')
      if (args[0] === 'find-generic-password') return { exitCode: 0, stdout: key }
      writes.push(args.join(' '))
      return { exitCode: 1, stdout: '' }
    },
  }))
  Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' })
  spyOn(portable, 'readApiKeyFromMacOSKeychain').mockImplementation(readKeychain)
  spyOn(portable, 'replaceApiKeyInMacOSKeychain').mockImplementation(replaceKeychain)
  expect(plainTextStorage.delete()).toBe(true)
  config.saveGlobalConfig(current => ({ ...current, oauthAccount: undefined, primaryApiKey: undefined }))
  spyOn(oauth, 'requestConsoleApiKey').mockImplementation(async () => {
    key = 'peer-key'
    return 'late-key'
  })
  const tokens = exchange(CONSOLE_OAUTH_SCOPES.join(' '))
  await expect(installOAuthTokens({ ...tokens, tokenAccount: undefined })).rejects.toThrow(/changed/i)
  expect(writes).toEqual([])
  expect(key).toBe('peer-key')
  expect(config.getGlobalConfig().primaryApiKey).toBeUndefined()
  expect(oauth.fetchAndStoreUserRoles).not.toHaveBeenCalled()
})

test('Console installs the API key without requiring a refresh token', async () => {
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  await installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))
  expect(config.getGlobalConfig().primaryApiKey).toBe('console-key')
  expect(config.getGlobalConfig().customApiKeyResponses?.approved).toContain('console-key')
  expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe('next')
  expect(getBridgeAccessToken()).toBeUndefined()
  expect(getTrustedDeviceToken()).toBeUndefined()
  expect(firstTokenDate.fetchAndStoreClaudeCodeFirstTokenDate).not.toHaveBeenCalled()
})

test('a Console key saved to the keychain retires the previous config fallback', async () => {
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('keychain-key')
  spyOn(portable, 'replaceApiKeyInMacOSKeychain').mockResolvedValue(async () => {})
  await installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))
  expect(auth.saveApiKey).toHaveBeenCalledWith('keychain-key', expect.objectContaining({
    account: expect.objectContaining({ accountUuid: 'next' }),
  }))
  expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe('next')
  expect(config.getGlobalConfig().primaryApiKey).toBeUndefined()
  expect(portable.maybeRemoveApiKeyFromMacOSKeychainThrows).not.toHaveBeenCalled()
  expect(getBridgeAccessToken()).toBeUndefined()
})

test('Console can use a managed API key without writing an empty OAuth store', async () => {
  expect(plainTextStorage.delete()).toBe(true)
  spyOn(plainTextStorage, 'update').mockReturnValue({ success: false })
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('keychain-key')
  spyOn(portable, 'replaceApiKeyInMacOSKeychain').mockResolvedValue(async () => {})
  await installOAuthTokens(exchange(CONSOLE_OAUTH_SCOPES.join(' ')))
  expect(auth.saveApiKey).toHaveBeenCalledWith('keychain-key', expect.objectContaining({
    account: expect.objectContaining({ accountUuid: 'next' }),
  }))
  expect(config.getGlobalConfig().primaryApiKey).toBeUndefined()
  expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe('next')
  expect(getBridgeAccessToken()).toBeUndefined()
  expect(getTrustedDeviceToken()).toBeUndefined()
})

async function openSdkLogin() {
  const { __runHeadlessStreamingForTests } = await import('../print.js')
  const { StructuredIO } = await import('../structuredIO.js')
  const { getDefaultAppState } = await import('../../state/AppStateStore.js')
  spyOn(oauth, 'exchangeCodeForTokens').mockImplementation(async code => parseOAuthTokenResponse({
    access_token: code,
    refresh_token: code === 'claude' ? 'claude-refresh' : null,
    scope: code === 'claude' ? 'user:inference' : CONSOLE_OAUTH_SCOPES.join(' '),
    expires_in: 3600,
    account: { uuid: code, email_address: code + '@example.test' },
  }))
  const wasInteractive = getIsInteractive()
  const originalKey = process.env.ANTHROPIC_API_KEY
  restoreEnv.push(() => {
    setIsInteractive(wasInteractive)
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = originalKey
  })
  process.env.ANTHROPIC_API_KEY = 'fixture-api-key'
  setIsInteractive(false)
  const input = new Stream<string>()
  let state = getDefaultAppState()
  const output = __runHeadlessStreamingForTests(
    new StructuredIO(input), [], [], [], [], unexpectedToolCall, {},
    () => state, update => { state = update(state) }, [], streamJsonOptions,
  )[Symbol.asyncIterator]()
  function send(id: string, request: SDKControlRequestInner) {
    input.enqueue(JSON.stringify({ type: 'control_request', request_id: id, request }) + '\n')
  }
  async function response() {
    while (true) {
      const item = await output.next()
      if (item.done === true) throw new Error('Missing login response')
      if (item.value.type === 'control_response') return item.value.response
    }
  }
  async function start(code: string) {
    send(code, { subtype: 'claude_authenticate', loginWithClaudeAi: code === 'claude' })
    const result = await response()
    if (result.subtype === 'error') throw new Error(result.error)
    const url = result.response?.manualUrl
    if (typeof url !== 'string') throw new Error('Missing manual login URL')
    const loginState = new URL(url).searchParams.get('state')
    if (!loginState) throw new Error('Missing login state')
    return { subtype: 'claude_oauth_callback', authorizationCode: code, state: loginState } satisfies SDKControlRequestInner
  }
  return {
    send, response, start,
    async [Symbol.asyncDispose]() {
      input.done()
      await output.return?.()
    },
  }
}

function useManagedSdkCredentials() {
  // Exercise the managed config reader without a CI or environment override.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  if (!platform) throw new Error('Missing process.platform descriptor')
  const { CI } = process.env
  restoreEnv.push(() => {
    Object.defineProperty(process, 'platform', platform)
    if (CI === undefined) delete process.env.CI
    else process.env.CI = CI
  })
  Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' })
  delete process.env.CI
  delete process.env.ANTHROPIC_API_KEY
  return useOnDiskConfig()
}

test('SDK login reads first-token metadata with the installed grant and preserves a peer’s disk write', async () => {
  await using sdk = await openSdkLogin()
  config.saveGlobalConfig(current => ({ ...current, claudeCodeFirstTokenDate: '2020-01-01' }))
  const file = useManagedSdkCredentials()
  let dateAtRequest: string | null | undefined
  const requests = serveFirstTokenDate(() => {
    const saved = config.getGlobalConfig()
    dateAtRequest = saved.claudeCodeFirstTokenDate
    fs.writeFileSync(file, JSON.stringify({ ...saved, claudeCodeFirstTokenDate: null, verbose: true }))
    return { first_token_date: '2025-12-02' }
  })
  sdk.send('claude-callback', await sdk.start('claude'))
  expect(await sdk.response()).toMatchObject({
    request_id: 'claude-callback', subtype: 'success',
    response: { account: { email: 'claude@example.test' } },
  })
  expect(requests).toEqual([{
    path: '/api/organization/claude_code_first_token_date', authorization: 'Bearer claude',
  }])
  expect(dateAtRequest).toBeUndefined()
  expect(config.refreshGlobalConfigFromDisk()).toBe(true)
  expect(config.getGlobalConfig()).toMatchObject({
    oauthAccount: { accountUuid: 'claude' }, claudeCodeFirstTokenDate: null, verbose: true,
  })
})

test.each([false, true])('SDK replacement during lock release resets only the published identities (replacement succeeds: %j)', async succeeds => {
  await using sdk = await openSdkLogin()
  config.saveGlobalConfig(current => ({ ...current, userID: 'fixture-user' }))
  const file = useManagedSdkCredentials()
  const previousMacro = Object.getOwnPropertyDescriptor(globalThis, 'MACRO')
  Object.defineProperty(globalThis, 'MACRO', {
    configurable: true,
    value: { VERSION: 'fixture' },
  })
  restoreEnv.push(() => {
    if (previousMacro) Object.defineProperty(globalThis, 'MACRO', previousMacro)
    else Reflect.deleteProperty(globalThis, 'MACRO')
  })
  resetUserCache()
  restoreEnv.push(resetUserCache)
  expect(getCoreUserData(true).accountUuid).toBe('previous')
  if (succeeds) spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')

  const released = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const acquire = lockfile.lock
  let paused = false
  spyOn(lockfile, 'lock').mockImplementation(async (path, options) => {
    const release = await acquire(path, options)
    return async () => {
      await release()
      if (paused || path !== configDir || config.getGlobalConfig().oauthAccount?.accountUuid !== 'claude') return
      paused = true
      released.resolve()
      await resume.promise
    }
  })

  try {
    sdk.send('old-callback', await sdk.start('claude'))
    await released.promise
    expect(safeParseJSONWithoutCache(fs.readFileSync(file, 'utf8'))).toMatchObject({
      oauthAccount: { accountUuid: 'claude' },
    })
    sdk.send('replacement', await sdk.start('console'))
    expect(await sdk.response()).toMatchObject({
      request_id: 'replacement', subtype: succeeds ? 'success' : 'error',
      ...(!succeeds && { error: expect.stringMatching(/Unable to create API key/) }),
    })
    const replacement = succeeds ? getCoreUserData(true) : undefined
    resume.resolve()
    expect(await sdk.response()).toMatchObject({
      request_id: 'old-callback', subtype: 'error', error: expect.stringMatching(/cancel/i),
    })
    const active = succeeds ? 'console' : 'claude'
    expect(getCoreUserData(true)).toMatchObject({ accountUuid: active, email: active + '@example.test' })
    if (replacement) expect(getCoreUserData(true)).toBe(replacement)
    expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe(active)
    expect(safeParseJSONWithoutCache(fs.readFileSync(file, 'utf8'))).toMatchObject({
      oauthAccount: { accountUuid: active },
    })
    expect(config.getGlobalConfig().primaryApiKey).toBe(succeeds ? 'console-key' : undefined)
    expect(getBridgeAccessToken()).toBe(succeeds ? undefined : 'claude')
    expect(remoteSettings.clearRemoteManagedSettingsCache).toHaveBeenCalledTimes(succeeds ? 2 : 1)
    expect(policy.clearPolicyLimitsCache).toHaveBeenCalledTimes(succeeds ? 2 : 1)
    expect(firstTokenDate.fetchAndStoreClaudeCodeFirstTokenDate).not.toHaveBeenCalled()
  } finally {
    resume.resolve()
  }
})

test('the SDK completes a Console sign-in and reports the installed account', async () => {
  await using sdk = await openSdkLogin()
  useManagedSdkCredentials()
  spyOn(oauth, 'requestConsoleApiKey').mockResolvedValue('console-key')
  sdk.send('console-callback', await sdk.start('console'))
  expect(await sdk.response()).toMatchObject({
    request_id: 'console-callback', subtype: 'success',
    response: { account: { email: 'console@example.test', apiKeySource: '/login managed key' } },
  })
  expect(auth.getAnthropicApiKey()).toBe('console-key')
  expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe('console')
  expect(config.getGlobalConfig().primaryApiKey).toBe('console-key')
  expect(getBridgeAccessToken()).toBeUndefined()
  expect(getTrustedDeviceToken()).toBeUndefined()
})

test('a superseded SDK Console callback cannot replace a completed Claude login', async () => {
  await using sdk = await openSdkLogin()
  const { start, send, response } = sdk
  const keyRequested = Promise.withResolvers<void>()
  const key = Promise.withResolvers<string>()
  spyOn(oauth, 'requestConsoleApiKey').mockImplementation(() => {
    keyRequested.resolve()
    return key.promise
  })
  try {
    const consoleCallback = await start('console')
    send('console-callback', consoleCallback)
    await keyRequested.promise
    const claudeCallback = await start('claude')
    send('late-callback', consoleCallback)
    expect(await response()).toMatchObject({ request_id: 'late-callback', subtype: 'error' })
    send('claude-callback', claudeCallback)
    expect(await response()).toMatchObject({ request_id: 'claude-callback', subtype: 'success' })
    expect(getBridgeAccessToken()).toBe('claude')
    key.resolve('late-console-key')
    expect(await response()).toMatchObject({
      request_id: 'console-callback', subtype: 'error', error: expect.stringMatching(/cancel/i),
    })
    expect(config.getGlobalConfig().oauthAccount?.accountUuid).toBe('claude')
    expect(getBridgeAccessToken()).toBe('claude')
    expect(auth.saveApiKey).not.toHaveBeenCalled()
  } finally {
    key.resolve('late-console-key')
  }
})
