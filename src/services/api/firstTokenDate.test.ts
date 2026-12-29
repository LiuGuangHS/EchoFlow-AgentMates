import axios from 'axios'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { clearOAuthTokenCache } from '../../utils/auth.js'
import * as descriptor from '../../utils/authFileDescriptor.js'
import * as config from '../../utils/config.js'
import * as log from '../../utils/log.js'
import * as storage from '../../utils/secureStorage/index.js'
import { plainTextStorage } from '../../utils/secureStorage/plainTextStorage.js'
import { fetchAndStoreClaudeCodeFirstTokenDate } from './firstTokenDate.js'

const date = '2024-02-29T09:30:00.000Z'
const account = { accountUuid: 'a', organizationUuid: 'org-a', emailAddress: 'a@example.test' }
const originalAdapter = axios.defaults.adapter
let current: config.GlobalConfig
let requests: string[]
let reply: () => unknown
let now: number

beforeEach(() => {
  now = 1_800_000_000_000
  spyOn(Date, 'now').mockImplementation(() => now)
  current = { ...config.DEFAULT_GLOBAL_CONFIG, oauthAccount: { ...account } }
  spyOn(config, 'getGlobalConfig').mockImplementation(() => current)
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => { current = update(current) })
  spyOn(storage, 'getSecureStorage').mockReturnValue(plainTextStorage)
  spyOn(plainTextStorage, 'read').mockReturnValue({
    claudeAiOauth: {
      accessToken: 'fixture', refreshToken: 'refresh', expiresAt: now + 3600_000,
      scopes: ['user:inference', 'user:profile'],
    },
  })
  spyOn(descriptor, 'getOAuthTokenFromFileDescriptor').mockReturnValue(null)
  spyOn(descriptor, 'getApiKeyFromFileDescriptor').mockReturnValue(null)
  spyOn(log, 'logError').mockImplementation(() => {})
  clearOAuthTokenCache()
  requests = []
  reply = () => ({ first_token_date: date })
  axios.defaults.adapter = async request => {
    requests.push(String(request.headers.get('Authorization')))
    return { config: request, data: await reply(), status: 200, statusText: 'OK', headers: {} }
  }
})

afterEach(() => {
  axios.defaults.adapter = originalAdapter
  mock.restore()
  clearOAuthTokenCache()
})

test.each([date, '2024-02-29', '2024-02-29T06:30:00-03:00', null])(
  'caches the first valid response once, including an explicit null (%j)', async value => {
    reply = () => ({ first_token_date: value })
    await fetchAndStoreClaudeCodeFirstTokenDate()
    await fetchAndStoreClaudeCodeFirstTokenDate()
    expect(requests).toEqual(['Bearer fixture'])
    expect(current.claudeCodeFirstTokenDate).toBe(value)
    expect(config.saveGlobalConfig).toHaveBeenCalledTimes(1)
  },
)

test.each([
  {}, null, { first_token_date: false }, { first_token_date: 0 },
  { first_token_date: [date] }, { first_token_date: 'not a date' },
  { first_token_date: '2025-02-29T00:00:00Z' },
])('invalid data leaves the date unset and retryable (%j)', async invalid => {
  reply = () => invalid
  await fetchAndStoreClaudeCodeFirstTokenDate()
  expect(current.claudeCodeFirstTokenDate).toBeUndefined()
  expect(config.saveGlobalConfig).not.toHaveBeenCalled()
  reply = () => ({ first_token_date: date })
  await fetchAndStoreClaudeCodeFirstTokenDate()
  expect(current.claudeCodeFirstTokenDate).toBe(date)
  expect(requests).toHaveLength(2)
})

test.each([null, date])('the first same-login write wins against a slower response (%j)', async first => {
  const slow = Promise.withResolvers<unknown>()
  const started = Promise.withResolvers<void>()
  reply = () => {
    started.resolve()
    return slow.promise
  }
  const pending = fetchAndStoreClaudeCodeFirstTokenDate()
  try {
    await Promise.race([started.promise, pending])
    expect(requests).toHaveLength(1)
    reply = () => ({ first_token_date: first })
    await fetchAndStoreClaudeCodeFirstTokenDate()
    expect(current.claudeCodeFirstTokenDate).toBe(first)
  } finally {
    slow.resolve({ first_token_date: '2025-01-01T00:00:00Z' })
    await pending
  }
  expect(requests).toHaveLength(2)
  expect(current.claudeCodeFirstTokenDate).toBe(first)
})

test.each([
  { ...account, accountUuid: 'b' },
  { ...account, organizationUuid: 'org-b' },
  undefined,
])('the config updater sees a login change even if the cached account is stale (%j)', async replacement => {
  const latest = { ...current, oauthAccount: replacement, verbose: true }
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => { current = update(latest) })
  await fetchAndStoreClaudeCodeFirstTokenDate()
  expect(requests).toEqual(['Bearer fixture'])
  expect(current).toBe(latest)
  expect(current.claudeCodeFirstTokenDate).toBeUndefined()
})

test('same-account profile edits survive a successful write', async () => {
  reply = () => {
    current = { ...current, oauthAccount: { ...account, organizationRole: 'admin' }, verbose: true }
    return { first_token_date: date }
  }
  await fetchAndStoreClaudeCodeFirstTokenDate()
  expect(current).toMatchObject({
    claudeCodeFirstTokenDate: date, oauthAccount: { ...account, organizationRole: 'admin' }, verbose: true,
  })
})

test('a config-only peer write wins over the stale in-memory snapshot', async () => {
  const latest = { ...current, claudeCodeFirstTokenDate: '2024-01-01', verbose: true }
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => { current = update(latest) })
  await fetchAndStoreClaudeCodeFirstTokenDate()
  expect(current).toBe(latest)
})

test('a credential removed during the request cannot publish through a memoized bearer', async () => {
  reply = () => {
    spyOn(plainTextStorage, 'read').mockReturnValue(null)
    return { first_token_date: date }
  }
  await fetchAndStoreClaudeCodeFirstTokenDate()
  expect(requests).toHaveLength(1)
  expect(current.claudeCodeFirstTokenDate).toBeUndefined()
})

test.each([true, false])('a peer grant supersedes a pending response (profile present %j)', async profiled => {
  if (!profiled) current.oauthAccount = undefined
  reply = () => {
    spyOn(plainTextStorage, 'read').mockReturnValue({
      claudeAiOauth: {
        accessToken: 'fixture', refreshToken: 'peer', expiresAt: now + 3600_000,
        scopes: ['user:inference', 'user:profile'],
      },
    })
    return { first_token_date: date }
  }
  await fetchAndStoreClaudeCodeFirstTokenDate()
  expect(requests).toEqual(['Bearer fixture'])
  expect(current.claudeCodeFirstTokenDate).toBeUndefined()
})

test('an expired credential cannot start a metadata request', async () => {
  now += 3600_000
  await fetchAndStoreClaudeCodeFirstTokenDate()
  expect(requests).toHaveLength(0)
  expect(current.claudeCodeFirstTokenDate).toBeUndefined()
})

test('a grant that expires during the request cannot publish the response', async () => {
  reply = () => {
    now += 3600_000
    return { first_token_date: date }
  }
  await fetchAndStoreClaudeCodeFirstTokenDate()
  expect(requests).toEqual(['Bearer fixture'])
  expect(current.claudeCodeFirstTokenDate).toBeUndefined()
})
