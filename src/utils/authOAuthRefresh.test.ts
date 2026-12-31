import Anthropic, { APIUserAbortError } from '@anthropic-ai/sdk'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { StructuredIO } from '../cli/structuredIO.js'
import { CLAUDE_AI_OAUTH_SCOPES } from '../constants/oauth.js'
import { fetchBootstrapData } from '../services/api/bootstrap.js'
import { queryModelWithStreaming } from '../services/api/claude.js'
import { getAnthropicClient, type MessageClient } from '../services/api/client.js'
import { type ApiAttemptBudget, withRetry } from '../services/api/withRetry.js'
import { createClaudeAiProxyFetch } from '../services/mcp/client.js'
import {
  exchangeCodeForTokens,
  fetchAndStoreUserRoles,
  populateOAuthAccountInfoIfNeeded,
  refreshOAuthToken,
} from '../services/oauth/client.js'
import { getEmptyToolPermissionContext } from '../Tool.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  clearOAuthTokenCache,
  clearStoredClaudeAIOAuthTokens,
  getAuthTokenSource,
  getClaudeAIOAuthTokens,
  getClaudeAIOAuthTokensAsync,
  getSubscriptionType,
  handleOAuth401Error,
  hasProfileScope,
  isClaudeAISubscriber,
} from './auth.js'
import * as descriptor from './authFileDescriptor.js'
import * as configStore from './config.js'
import { getGlobalConfig } from './config.js'
import { getGlobalClaudeFile } from './env.js'
import { getFsImplementation, setFsImplementation } from './fsOperations.js'
import { returnValue } from './generators.js'
import { getAuthHeaders, withOAuth401Retry } from './http.js'
import * as lockfile from './lockfile.js'
import { createUserMessage } from './messages.js'
import * as privacy from './privacyLevel.js'
import { _resetKeepAliveForTesting } from './proxy.js'
import * as storage from './secureStorage/index.js'
import { plainTextStorage } from './secureStorage/plainTextStorage.js'
import * as timers from './sleep.js'
import { asSystemPrompt } from './systemPromptType.js'

const grant = {
  accessToken: 'rejected',
  refreshToken: 'refresh-old',
  scopes: ['user:inference', 'user:profile'],
  subscriptionType: 'pro',
  rateLimitTier: 'old-tier',
  futureField: { enabled: true },
}
const mcpGrant = { ...grant, scopes: [...grant.scopes, 'user:mcp_servers'] }
const rotation = {
  access_token: 'rotated',
  expires_in: 3600,
  scope: 'user:profile user:inference',
}
const mcpRotation = { ...rotation, scope: mcpGrant.scopes.join(' ') }
const account = { accountUuid: 'account-a', emailAddress: 'a@example.test' }
const restore: (() => void)[] = []
const requests: unknown[] = []
const sentAuthorizations: (string | null)[] = []
let apiBase: string
let onSettingsRequest: () => Response
let onMessageRequest: () => Response
let onTokenRequest: () => Response
let onProfileRequest: () => Response
let onRolesRequest: () => Response
let configDir: string
let injectedFd: string | null

function writeGrant(tokens: unknown) {
  writeFileSync(join(configDir, '.credentials.json'), JSON.stringify({
    claudeAiOauth: tokens,
    otherEntry: 'preserved',
  }))
}

function seed(tokens: unknown) {
  writeGrant(tokens)
  clearOAuthTokenCache()
}

function cacheDiskLogin() {
  process.env.NODE_ENV = 'production'
  getGlobalClaudeFile.cache.clear?.()
  restore.push(() => {
    configStore._setGlobalConfigCacheForTesting(null)
    getGlobalClaudeFile.cache.clear?.()
  })
  const file = getGlobalClaudeFile()
  expect(dirname(file)).toBe(configDir)
  writeFileSync(file, JSON.stringify({ oauthAccount: account, userID: 'fixture-user' }))
  // Prime the real read-through cache without waiting for a watcher tick.
  expect(configStore.refreshGlobalConfigFromDisk()).toBe(true)
  return file
}

function peerGrant() {
  return { ...grant, accessToken: 'peer', refreshToken: 'peer-refresh', expiresAt: Date.now() + 3600_000 }
}

function writePeerGrant() {
  writeGrant(peerGrant())
}

function updateSettings() {
  return axios.patch(`${apiBase}/api/oauth/account/settings`, { grove_enabled: true }, {
    headers: getAuthHeaders().headers,
  })
}

function messageClient(apiKey?: string) {
  return new Anthropic({
    baseURL: apiBase,
    apiKey: apiKey ?? null,
    authToken: apiKey ? null : getClaudeAIOAuthTokens()?.accessToken,
    maxRetries: 0,
  })
}

function sdkClient() {
  return getAnthropicClient({
    model: 'claude-opus-4-7',
    source: 'sdk',
    maxRetries: 0,
    fetchOverride: (_, init) => fetch(`${apiBase}/v1/messages`, init),
  })
}

function messageAttempts(
  getClient: () => MessageClient | Promise<MessageClient> = messageClient,
  options: { signal?: AbortSignal; apiAttemptBudget?: ApiAttemptBudget } = {},
) {
  const model = 'claude-opus-4-7'
  return withRetry(
    async () => getClient(),
    async client => client.messages.create({
      model, messages: [{ role: 'user', content: 'fixture' }], max_tokens: 1,
    }),
    { model, querySource: 'sdk', thinkingConfig: { type: 'disabled' }, maxRetries: 1, ...options },
  )
}

function sendMessage(getClient: () => Anthropic = messageClient) {
  return returnValue(messageAttempts(getClient))
}

function sendWithDisconnect(
  code: 'ECONNRESET' | 'EPIPE',
  onDisconnect?: () => void,
  getClient: () => MessageClient | Promise<MessageClient> = messageClient,
) {
  restore.push(_resetKeepAliveForTesting)
  return returnValue(messageAttempts(async () => {
    const client = await getClient()
    if (sentAuthorizations.length) return client
    return client.withOptions({
      fetch: async (_, init) => {
        sentAuthorizations.push(new Headers(init?.headers).get('authorization'))
        onDisconnect?.()
        throw Object.assign(new Error('socket hang up'), { code })
      },
    })
  }))
}

function switchAccount(expiresAt = Date.now() + 3600_000) {
  seed({ ...grant, accessToken: 'access-b', refreshToken: 'refresh-b', expiresAt })
  getGlobalConfig().oauthAccount = { accountUuid: 'account-b', emailAddress: 'b@example.test' }
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'claude-refresh-'))
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === '/v1/oauth/token') {
        requests.push(await request.json())
        return onTokenRequest()
      }
      if (path === '/api/oauth/profile') return onProfileRequest()
      if (path === '/api/oauth/claude_cli/roles') return onRolesRequest()
      if (path === '/v1/messages' || path === '/gateway/v1/messages') {
        sentAuthorizations.push(request.headers.get('authorization'))
        if (sentAuthorizations.length === 1) return onMessageRequest()
        return Response.json({ type: 'message', content: [] })
      }
      if (path === '/api/oauth/account/settings' || path === '/api/claude_cli/bootstrap') {
        sentAuthorizations.push(request.headers.get('authorization'))
        return onSettingsRequest()
      }
      return new Response(null, { status: 404 })
    },
  })
  restore.push(() => server.stop(true))
  apiBase = `http://127.0.0.1:${server.port}`
  sentAuthorizations.length = 0
  onMessageRequest = () => Response.json({
    type: 'error', error: { type: 'authentication_error', message: 'Unauthorized' },
  }, { status: 401 })
  onSettingsRequest = () => sentAuthorizations.length === 1
    ? new Response('Unauthorized', { status: 401 })
    : new Response(null, { status: 204 })
  const env = {
    NODE_ENV: 'test',
    USER_TYPE: 'ant',
    ANTHROPIC_BASE_URL: apiBase,
    ANTHROPIC_CUSTOM_HEADERS: undefined,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    USE_LOCAL_OAUTH: '1',
    CLAUDE_LOCAL_OAUTH_API_BASE: apiBase,
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_REMOTE: undefined,
    CLAUDE_CODE_ENTRYPOINT: undefined,
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: undefined,
    ECHOFLOW_CLAUDE_OAUTH_GRANT_ID: undefined,
    ECHOFLOW_DESKTOP_SERVER_URL: undefined,
    ECHOFLOW_SESSION_ID: undefined,
    CLAUDE_CODE_ACCOUNT_UUID: undefined,
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
    CLAUDE_CODE_CUSTOM_OAUTH_URL: undefined,
    CLAUDE_CODE_SIMPLE: undefined,
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
  }
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]
    restore.push(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const backend = spyOn(storage, 'getSecureStorage').mockReturnValue(plainTextStorage)
  injectedFd = null
  const fd = spyOn(descriptor, 'getOAuthTokenFromFileDescriptor').mockImplementation(() => injectedFd)
  const keyFd = spyOn(descriptor, 'getApiKeyFromFileDescriptor').mockReturnValue(null)
  restore.push(() => backend.mockRestore(), () => fd.mockRestore(), () => keyFd.mockRestore())
  const config = getGlobalConfig()
  const previous = config.oauthAccount
  restore.push(() => {
    if (previous === undefined) delete config.oauthAccount
    else config.oauthAccount = previous
  })
  config.oauthAccount = { ...account }
  requests.length = 0
  onTokenRequest = () => Response.json(rotation)
  onProfileRequest = () => Response.json({
    account: { uuid: 'account-a', email: account.emailAddress, display_name: 'A' },
    organization: { uuid: 'org-a', organization_type: 'claude_max' },
  })
  onRolesRequest = () => new Response(null, { status: 404 })
  seed({ ...grant, expiresAt: Date.now() + 3600_000 })
})

afterEach(() => {
  for (const reset of restore.splice(0).reverse()) reset()
  clearOAuthTokenCache()
  rmSync(configDir, { recursive: true, force: true })
})

function desktopLogin(uuid?: string) {
  process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
  process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
  process.env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID = 'grant-a'
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'desktop-first'
  if (uuid) process.env.CLAUDE_CODE_ACCOUNT_UUID = uuid
  clearOAuthTokenCache()
}

async function applyDesktopUpdate(variables: Record<string, string>) {
  async function* input() {
    yield JSON.stringify({ type: 'update_environment_variables', variables }) + '\n'
  }
  expect(await Array.fromAsync(new StructuredIO(input()).structuredInput)).toEqual([])
}

test.each([
  { status: 401, source: 'env', message: 'temporary failure' },
  { status: 403, source: 'fd', message: 'OAuth token has been revoked' },
])('CCR SDK retries a transient $status with the same injected $source grant', async ({ status, source, message }) => {
  process.env.CLAUDE_CODE_REMOTE = 'true'
  if (source === 'env') process.env.CLAUDE_CODE_OAUTH_TOKEN = 'ccr-fixture'
  else injectedFd = 'ccr-fixture'
  onMessageRequest = () => Response.json({
    type: 'error', error: { type: 'authentication_error', message },
  }, { status, headers: { 'x-should-retry': 'false' } })
  const apiAttemptBudget = { remaining: 2 }
  const attempts = messageAttempts(sdkClient, { apiAttemptBudget })
  expect(await attempts.next()).toMatchObject({ done: false, value: { error: { status } } })
  await expect(returnValue(attempts)).resolves.toMatchObject({ type: 'message' })
  expect(sentAuthorizations).toEqual(['Bearer ccr-fixture', 'Bearer ccr-fixture'])
  expect(apiAttemptBudget.remaining).toBe(0)
  expect(requests).toHaveLength(0)
})

test.each(['token', 'endpoint', 'account', 'headers', 'mode', 'ordinary 403'])('CCR SDK stops when the sender changes (%s)', async change => {
  process.env.CLAUDE_CODE_REMOTE = 'true'
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'ccr-fixture'
  const status = change === 'ordinary 403' ? 403 : 401
  onMessageRequest = () => Response.json({ error: { message: 'temporary failure' } }, { status })
  const attempts = messageAttempts(sdkClient)
  expect((await attempts.next()).done).toBe(false)
  if (change === 'endpoint') process.env.ANTHROPIC_BASE_URL = `${apiBase}/gateway`
  else if (change === 'account') process.env.CLAUDE_CODE_ACCOUNT_UUID = 'different-account'
  else if (change === 'headers') process.env.ANTHROPIC_CUSTOM_HEADERS = 'Authorization: Bearer other-fixture'
  else if (change === 'mode') delete process.env.CLAUDE_CODE_REMOTE
  else process.env.CLAUDE_CODE_OAUTH_TOKEN = 'other-ccr-fixture'
  await expect(returnValue(attempts)).rejects.toMatchObject({ originalError: { status } })
  expect(sentAuthorizations).toEqual(['Bearer ccr-fixture'])
  expect(requests).toHaveLength(0)
})

test.each(['local', 'exhausted'])('injected SDK credentials do not bypass %s retry limits', async reason => {
  if (reason === 'exhausted') process.env.CLAUDE_CODE_REMOTE = 'true'
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'injected-fixture'
  const apiAttemptBudget = { remaining: reason === 'local' ? 2 : 1 }
  await expect(returnValue(messageAttempts(sdkClient, { apiAttemptBudget })))
    .rejects.toMatchObject({ originalError: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer injected-fixture'])
  expect(requests).toHaveLength(0)
})

test.each(['desktop-account', undefined])('SDK retries the current 401 after a desktop rotation (UUID %j)', async uuid => {
  desktopLogin(uuid)
  const attempts = messageAttempts()
  expect(await attempts.next()).toMatchObject({ done: false, value: { error: { status: 401 } } })
  await applyDesktopUpdate({
    ECHOFLOW_CLAUDE_OAUTH_GRANT_ID: 'grant-a',
    CLAUDE_CODE_OAUTH_TOKEN: 'desktop-next',
    CLAUDE_CODE_ACCOUNT_UUID: uuid ?? '',
  })
  await expect(returnValue(attempts)).resolves.toMatchObject({ type: 'message' })
  expect(sentAuthorizations).toEqual(['Bearer desktop-first', 'Bearer desktop-next'])
  expect(requests).toHaveLength(0)
})

test.each(['renew', 'cancel'])('SDK waits for a desktop rotation beyond the first backoff (%s)', async action => {
  desktopLogin('desktop-account')
  process.env.ECHOFLOW_DESKTOP_SERVER_URL = apiBase
  process.env.ECHOFLOW_SESSION_ID = 'session-a'
  const controller = new AbortController()
  const apiAttemptBudget = { remaining: 2 }
  const attempts = messageAttempts(messageClient, { signal: controller.signal, apiAttemptBudget })
  const retry = await attempts.next()
  if (retry.done === true) throw new Error('Expected a retryable 401')
  expect(retry.value.error.status).toBe(401)
  const pending = returnValue(attempts).catch((error: unknown) => error)
  try {
    await Bun.sleep(retry.value.retryInMs + 50)
    if (action === 'cancel') {
      controller.abort()
      expect(await pending).toBeInstanceOf(APIUserAbortError)
      expect(sentAuthorizations).toEqual(['Bearer desktop-first'])
    } else {
      await applyDesktopUpdate({
        ECHOFLOW_CLAUDE_OAUTH_GRANT_ID: 'grant-a',
        CLAUDE_CODE_OAUTH_TOKEN: 'desktop-next',
        CLAUDE_CODE_ACCOUNT_UUID: 'desktop-account',
      })
      expect(await pending).toMatchObject({ type: 'message' })
      expect(sentAuthorizations).toEqual(['Bearer desktop-first', 'Bearer desktop-next'])
      expect(apiAttemptBudget.remaining).toBe(0)
    }
    expect(requests).toHaveLength(0)
  } finally {
    controller.abort()
    await pending
  }
})

test('SDK does not wait for a desktop rotation after exhausting the attempt budget', async () => {
  desktopLogin()
  process.env.ECHOFLOW_DESKTOP_SERVER_URL = apiBase
  process.env.ECHOFLOW_SESSION_ID = 'session-a'
  const attempts = messageAttempts(messageClient, { apiAttemptBudget: { remaining: 1 } })
  await expect(attempts.next()).rejects.toMatchObject({ originalError: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer desktop-first'])
  expect(requests).toHaveLength(0)
})

test.each([
  { reason: 'same token', token: 'desktop-first', grantId: 'grant-a', uuid: 'desktop-account' },
  { reason: 'logout', token: '', grantId: '', uuid: '' },
  { reason: 'other login', token: 'desktop-next', grantId: 'grant-b', uuid: 'desktop-account' },
  { reason: 'other account', token: 'desktop-next', grantId: 'grant-a', uuid: 'other-account' },
])('SDK stops a desktop 401 on $reason', async ({ token, grantId, uuid }) => {
  desktopLogin('desktop-account')
  const attempts = messageAttempts()
  expect((await attempts.next()).done).toBe(false)
  await applyDesktopUpdate({
    ECHOFLOW_CLAUDE_OAUTH_GRANT_ID: grantId,
    CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_CODE_ACCOUNT_UUID: uuid,
  })
  await expect(returnValue(attempts)).rejects.toMatchObject({ originalError: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer desktop-first'])
  expect(requests).toHaveLength(0)
})

test('SDK rechecks the desktop grant after rebuilding the client', async () => {
  desktopLogin()
  const attempts = messageAttempts(() => {
    const client = messageClient()
    if (sentAuthorizations.length) process.env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID = 'grant-b'
    return client
  })
  expect((await attempts.next()).done).toBe(false)
  await applyDesktopUpdate({
    ECHOFLOW_CLAUDE_OAUTH_GRANT_ID: 'grant-a',
    CLAUDE_CODE_OAUTH_TOKEN: 'desktop-next',
    CLAUDE_CODE_ACCOUNT_UUID: '',
  })
  await expect(returnValue(attempts)).rejects.toMatchObject({ originalError: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer desktop-first'])
})

const differentAccount = JSON.stringify({ oauthAccount: { ...account, accountUuid: 'account-b' } })

test.each(['401', '404', 'fallback', 'restart'])('CLI SDK stream cannot resend the message after another process changes the login (%s)', async phase => {
  // The isolated Bun test runner skips the build metadata preload used by API logging.
  const previousMacro = Object.getOwnPropertyDescriptor(globalThis, 'MACRO')
  Object.assign(globalThis, { MACRO: { VERSION: '0.0.0-test', BUILD_TIME: '' } })
  restore.push(() => {
    if (previousMacro) Object.defineProperty(globalThis, 'MACRO', previousMacro)
    else Reflect.deleteProperty(globalThis, 'MACRO')
  })
  const file = cacheDiskLogin()
  if (phase === '404') onMessageRequest = () => new Response('unavailable', { status: 404 })
  if (phase === 'restart' || phase === 'fallback') {
    onMessageRequest = () => new Response('', { headers: { 'content-type': 'text/event-stream' } })
  }
  if (phase === 'restart') {
    const flag = process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '1'
    restore.push(() => {
      if (flag === undefined) delete process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK
      else process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = flag
    })
  }
  const handoff = phase === '401' ? 'api_error' : 'streaming_fallback'
  const events: string[] = []
  for await (const event of queryModelWithStreaming({
    messages: [createUserMessage({ content: 'only for account A' })],
    systemPrompt: asSystemPrompt([]),
    thinkingConfig: { type: 'disabled' },
    tools: [],
    signal: new AbortController().signal,
    options: {
      model: 'claude-opus-4-7', querySource: 'sdk', apiAttemptBudget: { remaining: 2 },
      agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false,
      mcpTools: [], enablePromptCaching: false,
      getToolPermissionContext: async () => getEmptyToolPermissionContext(),
      fetchOverride: (_, init) => fetch(`${apiBase}/v1/messages`, init),
    },
  })) {
    if (event.type === 'system' && event.subtype === handoff && !events.length) {
      if (event.subtype === 'streaming_fallback') {
        const cause: Record<string, typeof event.cause> = {
          '404': '404_stream_creation',
          fallback: 'stream_error',
          restart: 'stream_retry',
        }
        expect(event.cause).toBe(cause[phase])
      }
      events.push(event.subtype)
      const peer = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
        const { writeFileSync } = await import('node:fs')
        const { config, grant, file } = await Bun.stdin.json()
        writeFileSync('.credentials.json', JSON.stringify({ claudeAiOauth: grant }))
        writeFileSync(file, config)
      `], {
        cwd: configDir,
        stdin: Buffer.from(JSON.stringify({ config: differentAccount, grant: peerGrant(), file })),
      })
      expect(await peer.exited).toBe(0)
      expect(getGlobalConfig().oauthAccount).toEqual(account)
    }
    if (event.type === 'assistant') events.push(event.isApiErrorMessage ? 'error' : 'answer')
  }
  expect(events).toEqual([handoff, 'error'])
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
  expect(await getClaudeAIOAuthTokensAsync()).toMatchObject({ accessToken: 'peer' })
  expect(readFileSync(file, 'utf8')).toBe(differentAccount)
})

test.each([
  { change: 'account', contents: differentAccount },
  { change: 'organization', contents: JSON.stringify({ oauthAccount: { ...account, organizationUuid: 'org-b' } }) },
  { change: 'logout', contents: '{}' },
  { change: 'truncated', contents: '{' },
  { change: 'unreadable', contents: undefined },
])('SDK refuses a peer grant before the config watcher catches up ($change)', async ({ contents }) => {
  const file = cacheDiskLogin()
  const attempts = messageAttempts(sdkClient)
  expect(await attempts.next()).toMatchObject({ done: false, value: { error: { status: 401 } } })
  writePeerGrant()
  if (contents === undefined) rmSync(file)
  else writeFileSync(file, contents)
  expect(getGlobalConfig().oauthAccount).toEqual(account)
  await expect(returnValue(attempts)).rejects.toMatchObject({ originalError: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
  expect(await getClaudeAIOAuthTokensAsync()).toMatchObject({ accessToken: 'peer' })
  if (contents !== undefined) expect(readFileSync(file, 'utf8')).toBe(contents)
})

test('SDK refuses an unpublished peer grant while the login writer owns the directory', async () => {
  cacheDiskLogin()
  const attempts = messageAttempts(sdkClient)
  expect((await attempts.next()).done).toBe(false)
  const release = await lockfile.lock(configDir)
  try {
    writePeerGrant()
    await expect(returnValue(attempts)).rejects.toMatchObject({ originalError: { status: 401 } })
    expect(sentAuthorizations).toEqual(['Bearer rejected'])
    expect(requests).toHaveLength(0)
  } finally {
    await release()
  }
})

test('SDK accepts a committed peer rotation with matching disk identity and older config fields', async () => {
  const file = cacheDiskLogin()
  const attempts = messageAttempts(sdkClient)
  expect((await attempts.next()).done).toBe(false)
  writePeerGrant()
  const contents = '\uFEFF' + JSON.stringify({ oauthAccount: { accountUuid: account.accountUuid }, future: 1 })
  writeFileSync(file, contents)
  await expect(returnValue(attempts)).resolves.toMatchObject({ type: 'message' })
  expect(sentAuthorizations).toEqual(['Bearer rejected', 'Bearer peer'])
  expect(readFileSync(file, 'utf8')).toBe(contents)
  expect(requests).toHaveLength(0)
})

test.each([
  { phase: 'exchange', stored: 'rejected' },
  { phase: 'failure', stored: 'peer' },
  { phase: 'release', stored: 'rotated' },
])('SDK rechecks the disk account across refresh $phase', async ({ phase, stored }) => {
  const file = cacheDiskLogin()
  onProfileRequest = () => new Response(null, { status: 404 })
  if (phase === 'release') {
    const lock = spyOn(lockfile, 'lock').mockResolvedValueOnce(async () => {
      writeFileSync(file, differentAccount)
    })
    restore.push(() => lock.mockRestore())
  } else {
    onTokenRequest = () => {
      writeFileSync(file, differentAccount)
      if (phase === 'exchange') return Response.json(rotation)
      writePeerGrant()
      return new Response(null, { status: 503 })
    }
  }
  await expect(returnValue(messageAttempts(sdkClient))).rejects.toMatchObject({ originalError: { status: 401 } })
  expect(requests).toHaveLength(1)
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(readFileSync(file, 'utf8')).toBe(differentAccount)
  expect((await getClaudeAIOAuthTokensAsync())?.accessToken).toBe(stored)
})

test('a shared in-flight refresh cannot recover using a different disk login after a failed exchange', async () => {
  const file = cacheDiskLogin()
  seed({ ...grant, expiresAt: 1 })
  using read = spyOn(plainTextStorage, 'readAsync')
  let recovery: Promise<boolean> | undefined
  onTokenRequest = () => {
    read.mockResolvedValueOnce(plainTextStorage.read())
    recovery = handleOAuth401Error(grant.accessToken)
    writePeerGrant()
    writeFileSync(file, differentAccount)
    return new Response(null, { status: 503 })
  }
  const renewed = await checkAndRefreshOAuthTokenIfNeeded()
  expect(await recovery).toBe(false)
  expect(renewed).toBe(false)
  expect(requests).toHaveLength(1)
  expect((await getClaudeAIOAuthTokensAsync())?.accessToken).toBe('peer')
})

test('SDK cancellation during disk verification stops the resend and propagates the abort', async () => {
  const file = cacheDiskLogin()
  const controller = new AbortController()
  const attempts = messageAttempts(sdkClient, { signal: controller.signal })
  expect((await attempts.next()).done).toBe(false)
  writePeerGrant()
  const fs = getFsImplementation()
  restore.push(() => setFsImplementation(fs))
  setFsImplementation({
    ...fs,
    async readFile(path, options) {
      const result = await fs.readFile(path, options)
      if (path === file) controller.abort()
      return result
    },
  })
  await expect(returnValue(attempts)).rejects.toBeInstanceOf(APIUserAbortError)
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
})

test('SDK checks the disk account before reconnect can refresh a replacement login', async () => {
  const file = cacheDiskLogin()
  let clients = 0
  await expect(sendWithDisconnect('EPIPE', () => {
    writeGrant({ ...peerGrant(), expiresAt: 1 })
    writeFileSync(file, differentAccount)
  }, () => {
    clients++
    if (clients > 1) configStore.refreshGlobalConfigFromDisk()
    return sdkClient()
  })).rejects.toMatchObject({ originalError: { cause: { code: 'EPIPE' } } })
  expect(requests).toHaveLength(0)
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(clients).toBe(1)
})

test('SDK verifies the disk account after reconnect builds a replacement client', async () => {
  const file = cacheDiskLogin()
  await expect(sendWithDisconnect('EPIPE', writePeerGrant, async () => {
    const client = await sdkClient()
    if (sentAuthorizations.length) writeFileSync(file, differentAccount)
    return client
  })).rejects.toMatchObject({ originalError: { cause: { code: 'EPIPE' } } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
})

test('SDK checks the disk account before reusing a client on a transient 500', async () => {
  const file = cacheDiskLogin()
  onMessageRequest = () => Response.json({ error: { message: 'unavailable' } }, { status: 500 })
  const attempts = messageAttempts(sdkClient)
  expect((await attempts.next()).done).toBe(false)
  writePeerGrant()
  writeFileSync(file, differentAccount)
  await expect(returnValue(attempts)).rejects.toMatchObject({ originalError: { status: 500 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
})

test.each([grant.refreshToken, null])('SDK retry stops on account switch (refresh %s)', async refreshToken => {
  seed({ ...grant, refreshToken, expiresAt: Date.now() + 3600_000 })
  const reject = onMessageRequest
  onMessageRequest = () => {
    switchAccount()
    return reject()
  }
  await expect(sendMessage()).rejects.toMatchObject({ originalError: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
})

test.each([grant.refreshToken, null])('SDK stops after ECONNRESET on account switch (refresh %s)', async refreshToken => {
  seed({ ...grant, refreshToken, expiresAt: Date.now() + 3600_000 })
  await expect(sendWithDisconnect('ECONNRESET', switchAccount)).rejects.toMatchObject({
    originalError: { cause: { code: 'ECONNRESET' } },
  })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
})

test('SDK reconnect does not proactively refresh the new login', async () => {
  const getClient = () => getAnthropicClient({
    maxRetries: 0,
    fetchOverride: (_, init) => fetch(`${apiBase}/v1/messages`, init),
  })
  await expect(sendWithDisconnect('EPIPE', () => switchAccount(1), getClient)).rejects.toMatchObject({
    originalError: { cause: { code: 'EPIPE' } },
  })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
})

test('SDK reconnects with a peer rotation on the same account without forcing renewal', async () => {
  await expect(sendWithDisconnect('EPIPE', () => {
    seed({ ...grant, accessToken: 'peer', refreshToken: 'peer-refresh', expiresAt: Date.now() + 3600_000 })
  })).resolves.toMatchObject({ type: 'message' })
  expect(sentAuthorizations).toEqual(['Bearer rejected', 'Bearer peer'])
  expect(requests).toHaveLength(0)
})

test('SDK reconnects with the original access-only credential', async () => {
  seed({ ...grant, refreshToken: null, expiresAt: null })
  await expect(sendWithDisconnect('ECONNRESET')).resolves.toMatchObject({ type: 'message' })
  expect(sentAuthorizations).toEqual(['Bearer rejected', 'Bearer rejected'])
  expect(requests).toHaveLength(0)
})

test('SDK rechecks the organization after rebuilding a disconnected client', async () => {
  const getClient = () => {
    const client = messageClient()
    if (sentAuthorizations.length) getGlobalConfig().oauthAccount = { ...account, organizationUuid: 'org-b' }
    return client
  }
  await expect(sendWithDisconnect('EPIPE', undefined, getClient)).rejects.toMatchObject({
    originalError: { cause: { code: 'EPIPE' } },
  })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
})

test('SDK reconnect cannot switch an API key to a stored OAuth login', async () => {
  const getClient = () => sentAuthorizations.length ? messageClient() : messageClient('fixture-key')
  await expect(sendWithDisconnect('ECONNRESET', undefined, getClient)).rejects.toMatchObject({
    originalError: { cause: { code: 'ECONNRESET' } },
  })
  expect(sentAuthorizations).toEqual([null])
  expect(requests).toHaveLength(0)
})

test('SDK reconnect requires grant continuity when there is no profile', async () => {
  delete getGlobalConfig().oauthAccount
  await expect(sendWithDisconnect('EPIPE', () => {
    seed({ ...grant, accessToken: 'other', refreshToken: 'other-refresh', expiresAt: Date.now() + 3600_000 })
  })).rejects.toMatchObject({ originalError: { cause: { code: 'EPIPE' } } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
})

test('SDK retry checks the replacement client before sending again', async () => {
  await expect(sendMessage(() => {
    if (sentAuthorizations.length) switchAccount()
    return messageClient()
  })).rejects.toMatchObject({ originalError: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(1)
})

test('SDK retry refuses to resend a refreshed bearer to a different endpoint', async () => {
  await expect(sendMessage(() => {
    const client = messageClient()
    if (sentAuthorizations.length) client.baseURL += '/gateway'
    return client
  })).rejects.toMatchObject({ originalError: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(1)
})

test.each(['failure', 'same bearer'])('SDK retry stops after renewal returns %s', async outcome => {
  onTokenRequest = () => outcome === 'failure'
    ? Response.json({ error: 'invalid_grant' }, { status: 400 })
    : Response.json({ ...rotation, access_token: grant.accessToken, refresh_token: 'next-refresh' })
  await expect(sendMessage()).rejects.toMatchObject({ originalError: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(1)
})

test('SDK retry leaves API key recovery independent of a stored Claude login', async () => {
  await expect(sendMessage(() => messageClient('fixture-key'))).resolves.toMatchObject({ type: 'message' })
  expect(sentAuthorizations).toEqual([null, null])
  expect(requests).toHaveLength(0)
})

test('SDK retry cannot switch from an API key to an OAuth login after a 401', async () => {
  const getClient = () => sentAuthorizations.length ? messageClient() : messageClient('fixture-key')
  await expect(sendMessage(getClient)).rejects.toMatchObject({ originalError: { status: 401 } })
  expect(sentAuthorizations).toEqual([null])
  expect(requests).toHaveLength(0)
})

test('SDK retry accepts a peer rotation for a revoked 403 on the same account', async () => {
  onMessageRequest = () => {
    seed({ ...grant, accessToken: 'peer', refreshToken: 'peer-refresh', expiresAt: Date.now() + 3600_000 })
    return Response.json({
      type: 'error', error: { type: 'permission_error', message: 'OAuth token has been revoked' },
    }, { status: 403 })
  }
  await expect(sendMessage()).resolves.toMatchObject({ type: 'message' })
  expect(sentAuthorizations).toEqual(['Bearer rejected', 'Bearer peer'])
  expect(requests).toHaveLength(0)
})

test('SDK retry refreshes the rejected bearer and sends the new token for the same login', async () => {
  await expect(sendMessage()).resolves.toMatchObject({ type: 'message' })
  expect(sentAuthorizations).toEqual(['Bearer rejected', 'Bearer rotated'])
  expect(requests).toHaveLength(1)
})

test.each(['known', 'missing'])('MCP 401 cannot follow a different login with a %s profile', async profile => {
  seed({ ...mcpGrant, expiresAt: Date.now() + 3600_000 })
  if (profile === 'missing') delete getGlobalConfig().oauthAccount
  const rejected = new Response('Original rejection', { status: 401 })
  const proxy = createClaudeAiProxyFetch(async (_, init) => {
    sentAuthorizations.push(new Headers(init?.headers).get('authorization'))
    if (sentAuthorizations.length > 1) return new Response(null, { status: 204 })
    seed({ ...mcpGrant, accessToken: 'access-b', refreshToken: 'refresh-b', expiresAt: Date.now() + 3600_000 })
    if (profile === 'known') {
      getGlobalConfig().oauthAccount = { accountUuid: 'account-b', emailAddress: 'b@example.test' }
    }
    return rejected
  })
  const response = await proxy(apiBase)
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(response).toBe(rejected)
  expect(requests).toHaveLength(0)
})

test('MCP 401 rechecks the login when a refresh lock is released', async () => {
  seed({ ...mcpGrant, expiresAt: Date.now() + 3600_000 })
  onTokenRequest = () => Response.json(mcpRotation)
  using lock = spyOn(lockfile, 'lock').mockResolvedValueOnce(async () => {
    switchAccount()
  })
  const proxy = createClaudeAiProxyFetch(globalThis.fetch)
  const response = await proxy(`${apiBase}/v1/messages`)
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(response.status).toBe(401)
  expect(requests).toHaveLength(1)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('access-b')
})

test('MCP 401 accepts a peer rotation with a separate inference API key', async () => {
  process.env.ANTHROPIC_API_KEY = 'fixture-key'
  seed({ ...mcpGrant, expiresAt: Date.now() + 3600_000 })
  expect(isClaudeAISubscriber()).toBe(false)
  onMessageRequest = () => {
    seed({ ...mcpGrant, accessToken: 'peer', refreshToken: 'peer-refresh', expiresAt: Date.now() + 3600_000 })
    return new Response(null, { status: 401 })
  }
  const proxy = createClaudeAiProxyFetch(globalThis.fetch)
  const response = await proxy(`${apiBase}/v1/messages`)
  expect(response.status).toBe(200)
  expect(sentAuthorizations).toEqual(['Bearer rejected', 'Bearer peer'])
  expect(requests).toHaveLength(0)
})

test('MCP 401 reuses a peer renewal during lock contention', async () => {
  seed({ ...mcpGrant, expiresAt: Date.now() + 3600_000 })
  using lock = spyOn(lockfile, 'lock').mockRejectedValueOnce(
    Object.assign(new Error('locked'), { code: 'ELOCKED' }),
  )
  using wait = spyOn(timers, 'sleep').mockImplementationOnce(async () => {
    seed({ ...mcpGrant, accessToken: 'peer', refreshToken: 'peer-refresh', expiresAt: Date.now() + 3600_000 })
  })
  const proxy = createClaudeAiProxyFetch(globalThis.fetch)
  const response = await proxy(`${apiBase}/v1/messages`)
  expect(response.status).toBe(200)
  expect(sentAuthorizations).toEqual(['Bearer rejected', 'Bearer peer'])
  expect(requests).toHaveLength(0)
})

test('MCP 401 does not retry after losing the connector scope on renewal', async () => {
  seed({ ...mcpGrant, expiresAt: Date.now() + 3600_000 })
  const proxy = createClaudeAiProxyFetch(globalThis.fetch)
  const response = await proxy(`${apiBase}/v1/messages`)
  expect(response.status).toBe(401)
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(1)
})

test('concurrent MCP 401s share a refresh and retry each request only once', async () => {
  seed({ ...mcpGrant, expiresAt: Date.now() + 3600_000 })
  onTokenRequest = () => Response.json(mcpRotation)
  const attempts: (string | null)[][] = []
  const proxy = createClaudeAiProxyFetch(async (_, init) => {
    const headers = new Headers(init?.headers)
    attempts.push([headers.get('authorization'), headers.get('mcp-session-id'), String(init?.body)])
    return new Response(null, { status: 401 })
  })
  const responses = await Promise.all(['a', 'b'].map(id => proxy(apiBase, {
    method: 'POST', headers: { 'mcp-session-id': id }, body: `request-${id}`,
  })))
  expect(responses.map(response => response.status)).toEqual([401, 401])
  expect(attempts).toHaveLength(4)
  expect(attempts).toEqual(expect.arrayContaining([
    ['Bearer rejected', 'a', 'request-a'],
    ['Bearer rejected', 'b', 'request-b'],
    ['Bearer rotated', 'a', 'request-a'],
    ['Bearer rotated', 'b', 'request-b'],
  ]))
  expect(requests).toHaveLength(1)
})

test.each(['abort', 'network error'])('MCP 401 keeps the original response on %s', async failure => {
  seed({ ...mcpGrant, expiresAt: Date.now() + 3600_000 })
  const controller = new AbortController()
  onTokenRequest = () => {
    if (failure === 'abort') controller.abort()
    return Response.json(mcpRotation)
  }
  const rejected = new Response('Unauthorized', { status: 401 })
  const proxy = createClaudeAiProxyFetch(async (_, init) => {
    sentAuthorizations.push(new Headers(init?.headers).get('authorization'))
    if (sentAuthorizations.length > 1) throw new Error('network error')
    return rejected
  })
  const response = await proxy(apiBase, { signal: controller.signal })
  expect(response).toBe(rejected)
  expect(await response.text()).toBe('Unauthorized')
  expect(sentAuthorizations).toEqual(failure === 'abort'
    ? ['Bearer rejected']
    : ['Bearer rejected', 'Bearer rotated'])
  expect(requests).toHaveLength(1)
})

test('HTTP retry never sends an account update or a refresh to the login that replaced the sender', async () => {
  onSettingsRequest = () => {
    switchAccount()
    return new Response('Unauthorized', { status: 401 })
  }
  await expect(withOAuth401Retry(updateSettings)).rejects.toMatchObject({ response: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
  expect(await getClaudeAIOAuthTokensAsync()).toMatchObject({ accessToken: 'access-b', refreshToken: 'refresh-b' })
})

test('HTTP retry cannot infer an account match from two missing profiles', async () => {
  delete getGlobalConfig().oauthAccount
  onSettingsRequest = () => {
    seed({ ...grant, accessToken: 'another', refreshToken: 'another-refresh', expiresAt: Date.now() + 3600_000 })
    return new Response('Unauthorized', { status: 401 })
  }
  await expect(withOAuth401Retry(updateSettings)).rejects.toMatchObject({ response: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
})

test('HTTP retry rejects a new unprofiled login found by the first asynchronous credential read', async () => {
  delete getGlobalConfig().oauthAccount
  using read = spyOn(plainTextStorage, 'readAsync').mockImplementationOnce(async () => {
    seed({ ...grant, accessToken: 'access-b', refreshToken: 'refresh-b', expiresAt: Date.now() + 3600_000 })
    return plainTextStorage.read()
  })
  await expect(withOAuth401Retry(updateSettings)).rejects.toMatchObject({ response: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('access-b')
})

test('HTTP retry does not spend an unrelated refresh token without a profile', async () => {
  delete getGlobalConfig().oauthAccount
  using read = spyOn(plainTextStorage, 'readAsync').mockImplementationOnce(async () => {
    seed({ ...grant, refreshToken: 'unrelated', expiresAt: Date.now() + 3600_000 })
    return plainTextStorage.read()
  })
  await expect(withOAuth401Retry(updateSettings)).rejects.toMatchObject({ response: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(0)
  expect(getClaudeAIOAuthTokens()?.refreshToken).toBe('unrelated')
})

test.each(['known', 'missing'])('HTTP retry rechecks a %s profile if login changes while releasing the refresh lock', async profile => {
  if (profile === 'missing') delete getGlobalConfig().oauthAccount
  using lock = spyOn(lockfile, 'lock').mockResolvedValueOnce(async () => {
    seed({ ...grant, accessToken: 'access-b', refreshToken: 'refresh-b', expiresAt: Date.now() + 3600_000 })
    if (profile === 'known') {
      getGlobalConfig().oauthAccount = { accountUuid: 'account-b', emailAddress: 'b@example.test' }
    }
  })
  await expect(withOAuth401Retry(updateSettings)).rejects.toMatchObject({ response: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(1)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('access-b')
})

test('HTTP retry propagates the original 401 when renewal keeps the rejected access token', async () => {
  onTokenRequest = () => Response.json({
    ...rotation, access_token: grant.accessToken, refresh_token: 'next-refresh',
  })
  await expect(withOAuth401Retry(updateSettings)).rejects.toMatchObject({ response: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(1)
  expect((await getClaudeAIOAuthTokensAsync())?.refreshToken).toBe('next-refresh')
})

test('HTTP retry propagates the original 401 when renewal fails', async () => {
  onTokenRequest = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
  await expect(withOAuth401Retry(updateSettings)).rejects.toMatchObject({ response: { status: 401 } })
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(requests).toHaveLength(1)
})

test('HTTP retry ignores an API key rejection even with a stored OAuth login', async () => {
  const send = () => axios.get(`${apiBase}/api/oauth/account/settings`, {
    headers: { 'x-api-key': 'fixture-api-key' },
  })
  await expect(withOAuth401Retry(send)).rejects.toMatchObject({ response: { status: 401 } })
  expect(sentAuthorizations).toEqual([null])
  expect(requests).toHaveLength(0)
})

test.each([
  { scope: 'user:inference user:profile', expected: ['Bearer rejected', 'Bearer rotated'] },
  { scope: 'user:inference', expected: ['Bearer rejected'] },
])('HTTP retry keeps bootstrap on its original OAuth login (%j)', async ({ scope, expected }) => {
  using traffic = spyOn(privacy, 'isEssentialTrafficOnly').mockReturnValueOnce(false)
  process.env.ANTHROPIC_API_KEY = 'fixture-fallback'
  expect(isClaudeAISubscriber()).toBe(false)
  onTokenRequest = () => Response.json({ ...rotation, scope })
  await fetchBootstrapData()
  expect(requests).toHaveLength(1)
  expect(sentAuthorizations).toEqual([...expected])
})

test('bootstrap caches nested client data and model options once and rejects invalid updates', async () => {
  using traffic = spyOn(privacy, 'isEssentialTrafficOnly').mockReturnValue(false)
  process.env.ANTHROPIC_API_KEY = 'fixture-fallback'
  const config = getGlobalConfig()
  for (const key of ['clientDataCache', 'additionalModelOptionsCache']) {
    const previous = Object.getOwnPropertyDescriptor(config, key)
    restore.push(() => {
      if (previous) Object.defineProperty(config, key, previous)
      else Reflect.deleteProperty(config, key)
    })
  }
  config.clientDataCache = { previous: true }
  config.additionalModelOptionsCache = []
  using save = spyOn(configStore, 'saveGlobalConfig')
  const clientData = {
    experiments: { preview: { enabled: true, variants: ['a', 'b'] } },
    future_field: [null, 7, { name: 'new' }],
  }
  const option = { model: 'fixture-model', name: 'Fixture', description: 'Preview model' }
  const expectedOptions = [
    { value: 'fixture-model', label: 'Fixture', description: 'Preview model' },
  ]
  onSettingsRequest = () => Response.json({
    client_data: clientData,
    additional_model_options: [option],
    future_response_field: true,
  })
  await fetchBootstrapData()
  expect(sentAuthorizations).toEqual(['Bearer rejected'])
  expect(config.clientDataCache).toEqual(clientData)
  expect(config.additionalModelOptionsCache).toEqual(expectedOptions)
  expect(save).toHaveBeenCalledTimes(1)

  await fetchBootstrapData()
  expect(sentAuthorizations).toHaveLength(2)
  expect(save).toHaveBeenCalledTimes(1)
  const invalidResponses = [
    { client_data: ['invalid'], additional_model_options: [] },
    { client_data: 'invalid', additional_model_options: [] },
    { client_data: { changed: true }, additional_model_options: [{ ...option, name: 1 }] },
  ]
  for (const invalid of invalidResponses) {
    onSettingsRequest = () => Response.json(invalid)
    await fetchBootstrapData()
    expect(save).toHaveBeenCalledTimes(1)
    expect(config.clientDataCache).toEqual(clientData)
    expect(config.additionalModelOptionsCache).toEqual(expectedOptions)
  }
  expect(sentAuthorizations).toHaveLength(2 + invalidResponses.length)
})

test.each(['known', 'missing'])('HTTP retry accepts a local rotation exactly once with a %s profile', async profile => {
  if (profile === 'missing') delete getGlobalConfig().oauthAccount
  onTokenRequest = () => Response.json({ ...rotation, refresh_token: 'next-refresh' })
  const response = await withOAuth401Retry(updateSettings)
  expect(response.status).toBe(204)
  expect(sentAuthorizations).toEqual(['Bearer rejected', 'Bearer rotated'])
  expect(requests).toHaveLength(1)
})

test('HTTP retry reuses a peer renewal for an opted-in revoked 403', async () => {
  onSettingsRequest = () => {
    if (sentAuthorizations.length > 1) return new Response(null, { status: 204 })
    seed({ ...grant, accessToken: 'peer', expiresAt: Date.now() + 3600_000 })
    return new Response('OAuth token has been revoked', { status: 403 })
  }
  const response = await withOAuth401Retry(updateSettings, { also403Revoked: true })
  expect(response.status).toBe(204)
  expect(sentAuthorizations).toEqual(['Bearer rejected', 'Bearer peer'])
  expect(requests).toHaveLength(0)
})

test('concurrent 401s force one refresh before local expiry and preserve the grant', async () => {
  expect(await checkAndRefreshOAuthTokenIfNeeded()).toBe(false)
  const results = await Promise.all(Array.from({ length: 5 }, () => handleOAuth401Error('rejected')))
  expect(results).toEqual([true, true, true, true, true])
  expect(requests).toEqual([expect.objectContaining({
    grant_type: 'refresh_token',
    refresh_token: grant.refreshToken,
    scope: CLAUDE_AI_OAUTH_SCOPES.join(' '),
  })])
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('rotated')
  expect(plainTextStorage.read()).toEqual({
    otherEntry: 'preserved',
    claudeAiOauth: {
      ...grant,
      accessToken: 'rotated',
      expiresAt: expect.any(Number),
      scopes: ['user:profile', 'user:inference'],
      subscriptionType: 'max',
    },
  })
  expect(getGlobalConfig().oauthAccount?.displayName).toBe('A')
  expect(await handleOAuth401Error('rejected')).toBe(true)
  expect(requests).toHaveLength(1)
})

test('401 and expiry recovery share a rotation', async () => {
  seed({ ...grant, expiresAt: 1 })
  const results = await Promise.all([
    checkAndRefreshOAuthTokenIfNeeded(),
    handleOAuth401Error('rejected'),
  ])
  expect(results[1]).toBe(true)
  expect(requests).toHaveLength(1)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('rotated')
})

test('proactive renewal can extend the same access token and rotate the refresh token', async () => {
  const expiresAt = Date.now() + 60_000
  seed({ ...grant, expiresAt })
  onTokenRequest = () => Response.json({
    ...rotation, access_token: grant.accessToken, refresh_token: 'next-refresh',
  })
  expect(await checkAndRefreshOAuthTokenIfNeeded()).toBe(true)
  const renewed = getClaudeAIOAuthTokens()
  expect(renewed?.refreshToken).toBe('next-refresh')
  expect(renewed?.expiresAt).toBeGreaterThan(expiresAt)
  expect(await checkAndRefreshOAuthTokenIfNeeded()).toBe(false)
  expect(requests).toHaveLength(1)
})

test('a 401 joining a proactive renewal still needs a different access token', async () => {
  seed({ ...grant, expiresAt: Date.now() + 60_000 })
  using read = spyOn(plainTextStorage, 'readAsync')
  let recovery: Promise<boolean> | undefined
  onTokenRequest = () => {
    // The 401 must observe the grant before the loopback response arrives.
    read.mockResolvedValueOnce(plainTextStorage.read())
    recovery = handleOAuth401Error(grant.accessToken)
    return Response.json({
      ...rotation, access_token: grant.accessToken, refresh_token: 'next-refresh',
    })
  }
  const renewed = await checkAndRefreshOAuthTokenIfNeeded()
  expect(await recovery).toBe(false)
  expect(renewed).toBe(true)
  expect(requests).toHaveLength(1)
})

test('a 401 starting first saves the next refresh token for a concurrent expiry check without retrying the rejected access token', async () => {
  seed({ ...grant, expiresAt: 1 })
  onTokenRequest = () => Response.json({
    ...rotation, access_token: grant.accessToken, refresh_token: 'next-refresh',
  })

  const [recovered, renewed] = await Promise.all([
    handleOAuth401Error(grant.accessToken),
    checkAndRefreshOAuthTokenIfNeeded(),
  ])
  expect(recovered).toBe(false)
  expect(requests).toHaveLength(1)
  expect(await getClaudeAIOAuthTokensAsync()).toMatchObject({
    accessToken: grant.accessToken, refreshToken: 'next-refresh',
  })
  expect(renewed).toBe(true)
  expect(await checkAndRefreshOAuthTokenIfNeeded()).toBe(false)

  onTokenRequest = () => Response.json(rotation)
  expect(await handleOAuth401Error(grant.accessToken)).toBe(true)
  expect(requests[1]).toMatchObject({ refresh_token: 'next-refresh' })
})

test('the grant rotated while waiting for the lock is reused', async () => {
  const lock = spyOn(lockfile, 'lock').mockImplementation(async () => {
    seed({ ...grant, accessToken: 'peer', expiresAt: Date.now() + 3600_000 })
    return async () => {}
  })
  restore.push(() => lock.mockRestore())
  expect(await handleOAuth401Error('rejected')).toBe(true)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('peer')
  expect(requests).toHaveLength(0)
})

test('lock contention never turns a forced refresh into a refresh of another grant', async () => {
  using lock = spyOn(lockfile, 'lock').mockRejectedValueOnce(
    Object.assign(new Error('locked'), { code: 'ELOCKED' }),
  )
  using wait = spyOn(timers, 'sleep').mockImplementationOnce(async () => {
    seed({ ...grant, accessToken: 'different', refreshToken: 'different-refresh', expiresAt: 1 })
  })
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(lock).toHaveBeenCalledTimes(1)
  expect(wait).toHaveBeenCalledTimes(1)
  expect(requests).toHaveLength(0)
})

test('loss of the lock during an exchange prevents publishing the result', async () => {
  let released = false
  using lock = spyOn(lockfile, 'lock').mockImplementationOnce(async (_file, options) => {
    onTokenRequest = () => {
      options?.onCompromised?.(new Error('lease expired'))
      return Response.json(rotation)
    }
    return async () => { released = true }
  })
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(lock).toHaveBeenCalledTimes(1)
  expect(released).toBe(true)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('rejected')
})

test('a late refresh cannot restore a logged-out grant', async () => {
  seed({ ...grant, expiresAt: 1 })
  onTokenRequest = () => {
    clearStoredClaudeAIOAuthTokens()
    return Response.json(rotation)
  }
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(plainTextStorage.read()).toEqual({ otherEntry: 'preserved' })
  expect(getGlobalConfig().oauthAccount).toEqual(account)
})

test('a late refresh cannot overwrite a new login or its profile', async () => {
  seed({ ...grant, expiresAt: 1 })
  const next = { accountUuid: 'account-b', emailAddress: 'b@example.test' }
  onTokenRequest = () => {
    seed({ ...grant, accessToken: 'new-login', refreshToken: 'other', expiresAt: Date.now() + 3600_000 })
    getGlobalConfig().oauthAccount = next
    return Response.json(rotation)
  }
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('new-login')
  expect(getGlobalConfig().oauthAccount).toEqual(next)
})

test('a failed write does not report success or publish profile changes', async () => {
  seed({ ...grant, expiresAt: 1 })
  const write = spyOn(plainTextStorage, 'update').mockReturnValue({ success: false })
  restore.push(() => write.mockRestore())
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(write).toHaveBeenCalledTimes(1)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('rejected')
  expect(getGlobalConfig().oauthAccount).toEqual(account)
})

test('a fallback write shadowed by the old keychain entry cannot recover a 401', async () => {
  using write = spyOn(plainTextStorage, 'update').mockReturnValue({ success: true })
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(write).toHaveBeenCalledTimes(1)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('rejected')
  expect(getGlobalConfig().oauthAccount).toEqual(account)
})

test('a failed forced request cannot recover using the same unexpired token', async () => {
  onTokenRequest = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(requests).toHaveLength(1)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('rejected')
})

test('a refreshed grant with a conflicting account cannot replace the CLI login', async () => {
  onTokenRequest = () => Response.json({
    ...rotation,
    account: { uuid: 'account-b', email_address: 'b@example.test' },
  })
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('rejected')
  expect(getGlobalConfig().oauthAccount).toEqual(account)
})

test('conflicting organization data cannot change the active grant', async () => {
  getGlobalConfig().oauthAccount = { ...account, organizationUuid: 'another-org' }
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('rejected')
})

test('when the host takes over authentication, a pending refresh cannot update storage', async () => {
  onTokenRequest = () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'injected'
    return Response.json(rotation)
  }
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(plainTextStorage.read()).toMatchObject({ claudeAiOauth: grant })
})

test('a null account creation date keeps profile identity checks and subscription updates', async () => {
  let uuid = 'account-b'
  onProfileRequest = () => Response.json({
    account: { uuid, email: account.emailAddress, created_at: null, display_name: 'A' },
    organization: { uuid: 'org-a', organization_type: 'claude_max' },
  })
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('rejected')
  uuid = account.accountUuid
  expect(await handleOAuth401Error('rejected')).toBe(true)
  expect(getSubscriptionType()).toBe('max')
  expect(getGlobalConfig().oauthAccount?.displayName).toBe('A')
  expect(getGlobalConfig().oauthAccount?.accountCreatedAt).toBeUndefined()
})

test('a malformed optional profile leaves a rotated grant usable with its previous plan', async () => {
  onProfileRequest = () => Response.json({
    account: { uuid: 'account-a', email: account.emailAddress },
    organization: { uuid: 'org-a', rate_limit_tier: 42 },
  })
  expect(await handleOAuth401Error('rejected')).toBe(true)
  expect(getClaudeAIOAuthTokens()).toMatchObject({
    accessToken: 'rotated', subscriptionType: 'pro', rateLimitTier: 'old-tier',
  })
})

test('a refresh without a scope echo retains only the previously granted scopes', async () => {
  seed({ ...grant, scopes: ['user:inference'], expiresAt: 1 })
  onTokenRequest = () => Response.json({
    access_token: 'rotated', refresh_token: 'rotated-refresh', expires_in: 3600,
  })
  onProfileRequest = () => new Response(null, { status: 403 })
  expect(await checkAndRefreshOAuthTokenIfNeeded()).toBe(true)
  expect(getClaudeAIOAuthTokens()).toMatchObject({
    accessToken: 'rotated', refreshToken: 'rotated-refresh',
    scopes: ['user:inference'], subscriptionType: 'pro',
  })
  expect(hasProfileScope()).toBe(false)
  await expect(refreshOAuthToken('unrelated')).rejects.toThrow('Invalid OAuth token response')
  await expect(exchangeCodeForTokens('code', 'state', 'verifier', 54321))
    .rejects.toThrow('Invalid OAuth token response')
})

test('a late roles request cannot attach the old organization to a new login', async () => {
  const next = { accountUuid: 'account-b', emailAddress: 'b@example.test' }
  onRolesRequest = () => {
    getGlobalConfig().oauthAccount = next
    return Response.json({ organization_name: 'A', organization_role: 'admin', workspace_role: null })
  }
  await fetchAndStoreUserRoles(grant.accessToken)
  expect(getGlobalConfig().oauthAccount).toEqual(next)
})

test.each(['account', 'organization', 'unprofiled'])('a late profile cannot replace a disk login before the watcher runs (%s)', async change => {
  const file = cacheDiskLogin()
  configStore.enableConfigs()
  if (change === 'unprofiled') {
    writeFileSync(file, '{}')
    expect(configStore.refreshGlobalConfigFromDisk()).toBe(true)
  }
  const peer = JSON.stringify({
    oauthAccount: change === 'unprofiled' ? undefined : {
      ...account, accountUuid: change === 'account' ? 'account-b' : account.accountUuid,
      organizationUuid: 'org-b',
    },
    claudeCodeFirstTokenDate: null, futureField: 'preserved',
  })
  const profile = onProfileRequest
  let peerExit: number | undefined
  onProfileRequest = () => {
    const writer = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '-e', `
      const { writeFileSync } = await import('node:fs')
      const { file, config, grant } = await Bun.stdin.json()
      if (grant) writeFileSync('.credentials.json', JSON.stringify({ claudeAiOauth: grant }))
      writeFileSync(file, config)
    `], {
      cwd: configDir,
      stdin: Buffer.from(JSON.stringify({
        file, config: peer, grant: change === 'organization' ? undefined : peerGrant(),
      })),
      timeout: 5000,
    })
    peerExit = writer.exitCode
    return profile()
  }
  const populated = await populateOAuthAccountInfoIfNeeded()
  expect(peerExit).toBe(0)
  expect(readFileSync(file, 'utf8')).toBe(peer)
  expect(populated).toBe(false)
})

test('startup profile still fills a missing account for the original disk grant', async () => {
  const file = cacheDiskLogin()
  configStore.enableConfigs()
  writeFileSync(file, JSON.stringify({ userID: 'fixture-user', futureField: 'preserved' }))
  expect(configStore.refreshGlobalConfigFromDisk()).toBe(true)
  expect(await populateOAuthAccountInfoIfNeeded()).toBe(true)
  expect(getGlobalConfig().oauthAccount).toMatchObject({ ...account, organizationUuid: 'org-a' })
  expect(readFileSync(file, 'utf8')).toContain('preserved')
})

test('a late profile lookup cannot restore a signed-out account', async () => {
  let lookedUp = false
  onProfileRequest = () => {
    lookedUp = true
    clearStoredClaudeAIOAuthTokens()
    delete getGlobalConfig().oauthAccount
    return Response.json({
      account: { uuid: 'account-a', email: account.emailAddress },
      organization: { uuid: 'org-a' },
    })
  }
  expect(await populateOAuthAccountInfoIfNeeded()).toBe(false)
  expect(lookedUp).toBe(true)
  expect(getGlobalConfig().oauthAccount).toBeUndefined()
})

test('a non-refreshable or non-inference credential never causes a retry', async () => {
  for (const change of [{ refreshToken: null }, { scopes: ['user:profile'] }]) {
    seed({ ...grant, ...change, expiresAt: 1 })
    expect(await checkAndRefreshOAuthTokenIfNeeded()).toBe(false)
    expect(await handleOAuth401Error('rejected')).toBe(false)
  }
  expect(requests).toHaveLength(0)
})

test('invalid or unchanged successful responses cannot replace the rejected grant', async () => {
  seed({ ...grant, expiresAt: 1 })
  for (const invalid of [
    { ...rotation, expires_in: undefined },
    { ...rotation, access_token: 'rejected' },
    { ...rotation, scope: 'user:profile' },
    { ...rotation, scope: '' },
    { ...rotation, scope: null },
  ]) {
    onTokenRequest = () => Response.json(invalid)
    expect(await handleOAuth401Error('rejected')).toBe(false)
    expect(getClaudeAIOAuthTokens()?.accessToken).toBe('rejected')
  }
  expect(requests).toHaveLength(5)
})

test('unrelated refreshes neither inherit nor update the CLI account', async () => {
  const config = getGlobalConfig()
  config.oauthAccount = {
    ...account,
    billingType: 'stripe_subscription',
    accountCreatedAt: '2025-01-01',
    subscriptionCreatedAt: '2026-01-01',
  }
  const result = await refreshOAuthToken('another-grant')
  expect(result.subscriptionType).toBe('max')
  expect(result.rateLimitTier).toBeNull()
  expect(config.oauthAccount.displayName).toBeUndefined()
})

test('an empty legacy refresh field keeps an inference login without permitting renewal', async () => {
  seed({
    accessToken: 'legacy', refreshToken: '', expiresAt: Date.now() + 3600_000,
    scopes: ['user:inference'], subscriptionType: 'pro',
  })
  expect(getAuthTokenSource()).toEqual({ source: 'claude.ai', hasToken: true })
  expect(isClaudeAISubscriber()).toBe(true)
  expect(hasProfileScope()).toBe(false)
  expect(getSubscriptionType()).toBe('pro')
  expect(getClaudeAIOAuthTokens()?.refreshToken).toBeNull()
  expect(await getClaudeAIOAuthTokensAsync()).toEqual(getClaudeAIOAuthTokens())
  expect(await handleOAuth401Error('legacy')).toBe(false)
  expect(requests).toHaveLength(0)
  expect(plainTextStorage.read()?.claudeAiOauth?.refreshToken).toBe('')
})

test('both secure storage readers normalize older records and reject malformed credentials', async () => {
  seed({ accessToken: 'legacy' })
  const expected = {
    accessToken: 'legacy', refreshToken: null, expiresAt: null, scopes: [],
    subscriptionType: null, rateLimitTier: null,
  }
  expect(getClaudeAIOAuthTokens()).toEqual(expected)
  expect(await getClaudeAIOAuthTokensAsync()).toEqual(expected)
  seed({ ...grant, expiresAt: 'invalid' })
  expect(getClaudeAIOAuthTokens()).toBeNull()
  expect(await getClaudeAIOAuthTokensAsync()).toBeNull()
  expect(await handleOAuth401Error('rejected')).toBe(false)
  expect(requests).toHaveLength(0)
})
