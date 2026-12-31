import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import {
  getLastAPIRequest,
  getLastAPIRequestMessages,
  getSessionId,
  getTotalOutputTokens,
  setLastAPIRequest,
  setLastAPIRequestMessages,
} from '../../bootstrap/state.js'
import { CLI_SYSPROMPT_PREFIXES, getCLISyspromptPrefix } from '../../constants/system.js'
import { resolvePromptCacheKey } from '../../server/proxy/promptCacheKey.js'
import type { AnthropicRequest } from '../../server/proxy/transform/types.js'
import { buildProviderManagedEnv } from '../../server/services/providerRuntimeEnv.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { asAgentId } from '../../types/ids.js'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { runWithAgentContext } from '../../utils/agentContext.js'
import { clearOAuthTokenCache } from '../../utils/auth.js'
import { enableConfigs } from '../../utils/config.js'
import { getEchoFlowConfigDir } from '../../utils/echoFlowConfigRoot.js'
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import { PROVIDER_CLIENT_IDENTITY_ENV_KEY } from '../../utils/managedEnvConstants.js'
import { createUserMessage } from '../../utils/messages.js'
import { runWithAgentProviderRoute, withRequestProviderRoute } from '../../utils/model/providerEnvScope.js'
import { getQuerySourceForAgent } from '../../utils/promptCategory.js'
import { sideQuery } from '../../utils/sideQuery.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { countTokensViaHaikuFallback, countTokensWithAPI } from '../tokenEstimation.js'
import { DEEPSEEK_ANTHROPIC_BASE_URL, DEEPSEEK_PLATFORM_ORIGIN } from '../deepseekAuth/client.js'
import { writeDeepSeekOAuthTokenFile } from '../deepseekAuth/storage.js'
import { saveGrokOAuthTokens } from '../grokAuth/storage.js'
import { GROK_OAUTH_DUMMY_KEY } from '../grokAuth/fetch.js'
import { clearOpenAIOAuthTokenCache, deleteOpenAIOAuthTokens, saveOpenAIOAuthTokens } from '../openaiAuth/storage.js'
import { getAPIMetadata, getAPIRequestIdentity, queryModelWithStreaming } from './claude.js'
import { getAnthropicClient } from './client.js'
import { flushPromptSnapshotWritesForTests, resetPromptSnapshotStateForTests } from './promptSnapshot.js'
import {
  clearTraceCaptureStateForTests,
  drainTraceCaptureForTests,
  setTraceAppendBeforeWriteHookForTests,
  traceCaptureService,
} from './traceCapture.js'

const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
const originalMacro = globals.MACRO
const originalEnv = { ...process.env }
const model = 'claude-sonnet-4-6'
const messages = [{ role: 'user' as const, content: 'fixture' }]
const requests: Array<{
  path: string
  account?: string
  tag?: string
  header: string | null
  session?: string
  cache?: string
  device?: string
  stream?: boolean
  maxTokens?: number
  system: string[]
  fixtureAuth: boolean
  protection: string | null
}> = []
let sandbox: string
let server: ReturnType<typeof Bun.serve>
const failures: Array<404 | 500 | 529 | '404-no-retry' | 'empty'> = []
const fallbackFailures: Array<404 | 'empty'> = [404, 'empty']

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'request-identity-'))
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const body = await request.json() as AnthropicRequest
      const user = JSON.parse(body.metadata?.user_id ?? '{}')
      const header = request.headers.get('x-claude-code-session-id')
      requests.push({
        path: new URL(request.url).pathname, account: user.account_uuid, tag: user.tag,
        header, session: user.session_id, device: user.device_id,
        cache: resolvePromptCacheKey(body, header),
        stream: body.stream, maxTokens: body.max_tokens,
        system: Array.isArray(body.system) ? body.system.map(block => block.text) : [body.system ?? ''],
        fixtureAuth: request.headers.get('x-api-key') === 'fixture-only',
        protection: request.headers.get('x-anthropic-additional-protection'),
      })
      const failure = failures.shift()
      if (failure === 'empty') {
        return new Response('', { headers: { 'content-type': 'text/event-stream' } })
      }
      if (failure) {
        const status = failure === '404-no-retry' ? 404 : failure
        const headers = new Headers({ 'retry-after-ms': '1' })
        if (failure === '404-no-retry') headers.set('x-should-retry', 'false')
        return Response.json({ type: 'error', error: { type: 'api_error', message: `fixture ${status}` } },
          { status, headers })
      }
      if (request.url.includes('count_tokens')) return Response.json({ input_tokens: 13 })
      const message = {
        id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: 'fixture' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 7, output_tokens: 1 },
      }
      if (!body.stream) return Response.json(message)
      const events = [
        { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'fixture' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: message.usage },
        { type: 'message_stop' },
      ]
      return new Response(events.map(event =>
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, createSandboxedTestEnvironment(sandbox, {
    NODE_ENV: 'production', CLAUDE_CODE_SIMPLE: '1', ANTHROPIC_API_KEY: 'fixture-only',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }, originalEnv))
  globals.MACRO = { BUILD_TIME: '' }
  enableConfigs()
})

afterEach(() => {
  failures.length = 0
  requests.length = 0
})

afterAll(async () => {
  await server?.stop(true)
  await drainTraceCaptureForTests()
  clearTraceCaptureStateForTests()
  if (originalMacro === undefined) delete globals.MACRO
  else globals.MACRO = originalMacro
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  await rm(sandbox, { recursive: true, force: true })
})

type RequestOptions = Parameters<typeof queryModelWithStreaming>[0]['options']

function expectSessionHeader(request: (typeof requests)[number]) {
  if (!request.session) throw new Error('Missing session ID in request metadata')
  expect(request.header).toBe(request.session)
}

async function conversation(
  requestModel: string,
  agentId?: string,
  options: Partial<Pick<RequestOptions,
    'querySource' | 'apiAttemptBudget' | 'fetchOverride' | 'maxOutputTokensOverride' | 'onStreamingFallback'
  >> = {},
  onRetry?: () => void,
  systemPrompt: string[] = [],
) {
  let received = false
  let failed = false
  const fallbacks: string[] = []
  for await (const event of queryModelWithStreaming({
    messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt(systemPrompt),
    thinkingConfig: { type: 'disabled' }, tools: [], signal: new AbortController().signal,
    options: {
      model: requestModel, querySource: agentId ? 'agent:custom' : 'sdk',
      ...options,
      agentId: agentId ? asAgentId(agentId) : undefined,
      agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false,
      mcpTools: [], enablePromptCaching: false,
      getToolPermissionContext: async () => getEmptyToolPermissionContext(),
    },
  })) {
    if (event.type === 'assistant') {
      received = true
      failed ||= !!event.isApiErrorMessage
    }
    if (event.type === 'system' && event.subtype === 'streaming_fallback') {
      fallbacks.push(event.cause)
    }
    if (event.type === 'system' && event.subtype === 'api_error') onRetry?.()
  }
  expect(received).toBe(true)
  return { failed, fallbacks }
}

function auxiliary() {
  return sideQuery({ model, messages, querySource: 'permission_explainer', maxRetries: 1 })
}

function identityRoute(id: string, omit: boolean, requestModel = model, presetId = 'custom') {
  const env = buildProviderManagedEnv({
    id, name: id, presetId, apiFormat: 'anthropic', runtimeKind: 'anthropic_compatible',
    baseUrl: `http://127.0.0.1:${server.port}/${id}`, apiKey: 'fixture-only',
    models: { main: requestModel, haiku: model, sonnet: model, opus: model },
    requestCompatibility: omit ? { omitClientIdentity: true } : undefined,
  }, { proxyPath: '/proxy/providers/' + id, serverPort: server.port })
  return { providerId: id, providerName: id, model: requestModel, env }
}

function identityCount(request: typeof requests[number]) {
  return request.system.filter(text => CLI_SYSPROMPT_PREFIXES.has(text)).length
}

test('client identity choice is isolated across concurrent agents, the session and its auxiliary queries', async () => {
  await Promise.all(['default', 'custom'].map(id => {
    const route = identityRoute(id, id === 'custom', 'claude-haiku-4-5')
    return runWithAgentProviderRoute(route, async () => {
      await conversation(route.model + '[1m]', id, {}, undefined, ['Keep this role'])
      await sideQuery({ model: route.model, messages, system: 'Summarize', querySource: 'permission_explainer' })
      await auxiliary()
    })
  }))
  const direct = requests.filter(entry => entry.path.startsWith('/custom/'))
  expect(direct.map(identityCount)).toEqual([0, 0])
  expect(direct[0]?.system).toContain('Keep this role')
  expect(direct[1]?.system).toContain('Summarize')
  expect(requests.filter(entry => entry.path.startsWith('/default/')).map(identityCount)).toEqual([1, 1])
  expect(requests.filter(entry => entry.path === '/v1/messages').map(identityCount)).toEqual([1, 1])
})

test('client identity is fixed before fallback and preserves user content, authorization and attribution', async () => {
  const explicit = getCLISyspromptPrefix()
  process.env[PROVIDER_CLIENT_IDENTITY_ENV_KEY] = 'omit'
  process.env.CLAUDE_CODE_ADDITIONAL_PROTECTION = '1'
  try {
    failures.push(404)
    const result = await conversation(model, undefined, {
      onStreamingFallback: () => { delete process.env[PROVIDER_CLIENT_IDENTITY_ENV_KEY] },
    }, undefined, ['Fixture role', 'User instructions'])
    expect(result).toEqual({ failed: false, fallbacks: ['404_stream_creation'] })
    await sideQuery({ model, messages, skipSystemPromptPrefix: true, system: 'Explain', querySource: 'permission_explainer' })
    process.env[PROVIDER_CLIENT_IDENTITY_ENV_KEY] = 'omit'
    await sideQuery({ model, messages, system: explicit, querySource: 'permission_explainer' })
    await auxiliary()
  } finally {
    delete process.env[PROVIDER_CLIENT_IDENTITY_ENV_KEY]
    delete process.env.CLAUDE_CODE_ADDITIONAL_PROTECTION
  }
  expect(requests.map(identityCount)).toEqual([0, 0, 0, 1, 0])
  for (const entry of requests.slice(0, 2)) {
    expect(entry.system.join('\n')).toContain('Fixture role')
    expect(entry.system.join('\n')).toContain('User instructions')
  }
  for (const entry of requests) {
    expect(entry.fixtureAuth).toBe(true)
    expect(entry.protection).toBe('true')
    expectSessionHeader(entry)
    expect(entry.system.some(text => text.startsWith('x-anthropic-billing-header'))).toBe(true)
  }
  expect(requests[2]?.system).toContain('Explain')
  expect(requests[3]?.system).toContain(explicit)
})

test('client identity applies per actual model on a mixed-protocol gateway', async () => {
  const route = identityRoute('gateway', true, 'glm-5.3', 'opencode-go')
  for (const name of ['glm-5.3', 'qwen-3', 'gpt-5', 'gemini-3-pro']) {
    await runWithAgentProviderRoute({ ...route, model: name }, () =>
      sideQuery({ model: name, messages, system: 'Keep the selected role', querySource: 'permission_explainer' }))
  }
  expect(requests.map(identityCount)).toEqual([0, 0, 0, 1])
  expect(requests.every(request => request.path === '/proxy/providers/gateway/v1/messages')).toBe(true)
})

test('client identity keeps the prefix for malformed policies, official URLs and unsupported model routes', () => {
  const route = identityRoute('policy', false)
  const omit = () => runWithAgentProviderRoute(route, () => getAPIRequestIdentity(model).omitClientIdentity)
  const rule = { apiFormat: 'anthropic', prefixes: ['claude-'] }
  for (const policy of [
    'true', '{', '[]', '[null]',
    JSON.stringify([{ ...rule, prefixes: [' '] }]),
    JSON.stringify([{ ...rule, baseUrl: 42 }]),
    JSON.stringify([{ ...rule, baseUrl: 'https://api.anthropic.com' }]),
    JSON.stringify([{ ...rule, apiFormat: 'gemini' }, rule]),
  ]) {
    route.env[PROVIDER_CLIENT_IDENTITY_ENV_KEY] = policy
    expect(omit()).toBe(false)
  }
  route.env[PROVIDER_CLIENT_IDENTITY_ENV_KEY] = 'omit'
  expect(omit()).toBe(true)
  for (const baseUrl of ['https://api.anthropic.com.', 'https://claude.ai', 'invalid']) {
    route.env.ANTHROPIC_BASE_URL = baseUrl
    expect(omit()).toBe(false)
  }
})

function accountFixture(provider: 'OPENAI' | 'GROK' | 'DEEPSEEK') {
  const file = join(getEchoFlowConfigDir(), provider + '.json')
  const previous = { ...process.env }
  process.env['ECHOFLOW_' + provider + '_OAUTH_PROVIDER'] = '1'
  process.env[provider === 'OPENAI' ? 'OPENAI_CODEX_OAUTH_FILE' : provider + '_OAUTH_FILE'] = file
  if (provider === 'DEEPSEEK') process.env.ANTHROPIC_BASE_URL = DEEPSEEK_ANTHROPIC_BASE_URL
  return {
    model: { OPENAI: 'gpt-6-astra', GROK: 'grok-4', DEEPSEEK: 'deepseek-flash' }[provider],
    recipient(headers: Headers) {
      if (provider === 'OPENAI') return headers.get('chatgpt-account-id')
      if (provider === 'GROK') return headers.get('authorization')?.slice('Bearer '.length)
      return headers.get('x-dsh-auth-token')
    },
    signIn(account: string) {
      const tokens = { accessToken: account, refreshToken: 'refresh-' + account, expiresAt: 4_100_000_000_000 }
      if (provider === 'OPENAI') return saveOpenAIOAuthTokens({ ...tokens, accountId: account }).success
      if (provider === 'GROK') return saveGrokOAuthTokens(tokens)
      writeDeepSeekOAuthTokenFile(file, { token: account, issuer: DEEPSEEK_PLATFORM_ORIGIN, deviceId: 'fixture' })
      return true
    },
    [Symbol.dispose]() {
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, previous)
      clearOpenAIOAuthTokenCache()
    },
  }
}

for (const provider of ['OPENAI', 'GROK', 'DEEPSEEK'] as const) {
  test.each([404, 503])(`${provider} can retry HTTP %d with the same login`, async status => {
    using account = accountFixture(provider)
    expect(account.signIn('fixture-a')).toBe(true)
    const attempts: (string | null | undefined)[] = []
    const result = await conversation(account.model, undefined, {
      apiAttemptBudget: { remaining: 2 },
      fetchOverride: async (_input, init) => {
        attempts.push(account.recipient(new Headers(init?.headers)))
        return Response.json({ error: { message: 'fixture' } }, {
          status: attempts.length === 1 ? status : 400, headers: { 'retry-after-ms': '1' },
        })
      },
    })
    expect(attempts).toEqual(['fixture-a', 'fixture-a'])
    expect(result.fallbacks).toEqual(status === 404 ? ['404_stream_creation'] : [])
  })

  test(`${provider} rejects a new login during a retry delay with a reused SDK client`, async () => {
    using account = accountFixture(provider)
    expect(account.signIn('fixture-a')).toBe(true)
    const attempts: (string | null | undefined)[] = []
    let retries = 0
    const result = await conversation(account.model, undefined, {
      apiAttemptBudget: { remaining: 2 },
      fetchOverride: async (_input, init) => {
        attempts.push(account.recipient(new Headers(init?.headers)))
        return Response.json({ error: { message: 'busy' } }, {
          status: 503, headers: { 'retry-after-ms': '1' },
        })
      },
    }, () => {
      retries++
      expect(account.signIn('fixture-b')).toBe(true)
    })
    expect(retries).toBe(1)
    expect(attempts).toEqual(['fixture-a'])
    expect(result.failed).toBe(true)
  })

  test.each([404, 503])(`${provider} respects a no-retry response on HTTP %d`, async status => {
    using account = accountFixture(provider)
    expect(account.signIn('fixture-a')).toBe(true)
    const attempts: (string | null | undefined)[] = []
    const apiAttemptBudget = { remaining: 2 }
    const result = await conversation(account.model, undefined, {
      apiAttemptBudget,
      fetchOverride: async (_input, init) => {
        attempts.push(account.recipient(new Headers(init?.headers)))
        return Response.json({ error: { type: 'api_error', message: 'stop' } }, {
          status, headers: { 'x-should-retry': 'false' },
        })
      },
    })
    expect(attempts).toEqual(['fixture-a'])
    expect(result).toEqual({ failed: true, fallbacks: [] })
    expect(apiAttemptBudget.remaining).toBe(1)
  })

  test.each([404, 503])(`${provider} retry after HTTP %d cannot switch the account receiving a prompt`, async status => {
    using account = accountFixture(provider)
    expect(account.signIn('fixture-a')).toBe(true)
    const attempts: (string | null | undefined)[] = []
    const result = await conversation(account.model, undefined, {
      apiAttemptBudget: { remaining: 2 },
      fetchOverride: async (_input, init) => {
        attempts.push(account.recipient(new Headers(init?.headers)))
        if (status === 503) account.signIn('fixture-b')
        return Response.json({ error: { type: 'api_error', message: 'interrupted' } }, { status })
      },
      onStreamingFallback: () => { expect(account.signIn('fixture-b')).toBe(true) },
    })
    expect(attempts).toEqual(['fixture-a'])
    expect(result.failed).toBe(true)
    if (status === 404) expect(result.fallbacks).toEqual(['404_stream_creation'])
    const next: (string | null | undefined)[] = []
    await conversation(account.model, undefined, {
      apiAttemptBudget: { remaining: 1 },
      fetchOverride: async (_input, init) => {
        next.push(account.recipient(new Headers(init?.headers)))
        return Response.json({ error: { message: 'next turn' } }, { status: 400 })
      },
    })
    expect(next).toEqual(['fixture-b'])
  })
}

test('an explicit Grok transport keeps its own SDK credentials when Codex is also signed in', async () => {
  using codex = accountFixture('OPENAI')
  using grok = accountFixture('GROK')
  expect(codex.signIn('codex-account')).toBe(true)
  expect(grok.signIn('grok-account')).toBe(true)
  delete process.env.ANTHROPIC_API_KEY
  const client = await getAnthropicClient({ model: grok.model, maxRetries: 0 })
  expect(client.apiKey).toBe(GROK_OAUTH_DUMMY_KEY)
  expect(client.authToken).toBeNull()
})

test('signing out during a Codex fallback cannot redirect the prompt to the configured API key', async () => {
  using account = accountFixture('OPENAI')
  expect(account.signIn('fixture-a')).toBe(true)
  const attempts: (string | null | undefined)[] = []
  const result = await conversation(account.model, undefined, {
    apiAttemptBudget: { remaining: 2 },
    fetchOverride: async (_input, init) => {
      attempts.push(account.recipient(new Headers(init?.headers)))
      return new Response('stream missing', { status: 404 })
    },
    onStreamingFallback: () => { expect(deleteOpenAIOAuthTokens()).toBe(true) },
  })
  expect(attempts).toEqual(['fixture-a'])
  expect(result).toEqual({ failed: true, fallbacks: ['404_stream_creation'] })
})

function useOAuthSession() {
  const keys = [
    'CI', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_SIMPLE',
    'CLAUDE_CODE_ACCOUNT_UUID', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_EXTRA_METADATA',
  ]
  const previous = keys.map(key => process.env[key])
  delete process.env.CLAUDE_CODE_SIMPLE
  delete process.env.ANTHROPIC_API_KEY
  // Keep the OAuth fixture off the system keychain while exercising the real SDK.
  process.env.CI = '1'
  process.env.CLAUDE_CODE_ACCOUNT_UUID = 'session-account'
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fixture-only-oauth'
  process.env.CLAUDE_CODE_EXTRA_METADATA = JSON.stringify({ tag: 'fixture', account_uuid: 'override' })
  clearOAuthTokenCache()
  return {
    [Symbol.dispose]() {
      keys.forEach((key, index) => {
        const value = previous[index]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      })
      clearOAuthTokenCache()
    },
  }
}

test.each(['login', 'endpoint', 'API key', 'custom authorization'])('a 404 fallback cannot redirect a Claude prompt after a change of %s', async change => {
  using oauth = useOAuthSession()
  failures.push(404)
  const result = await conversation(model, undefined, {
    apiAttemptBudget: { remaining: 2 },
    onStreamingFallback() {
      if (change === 'endpoint') process.env.ANTHROPIC_BASE_URL += '/another'
      if (change === 'custom authorization') process.env.ANTHROPIC_CUSTOM_HEADERS = 'Authorization: Bearer fixture-other'
      if (change === 'login') process.env.CLAUDE_CODE_OAUTH_TOKEN = 'different'
      if (change === 'API key') {
        delete process.env.CLAUDE_CODE_OAUTH_TOKEN
        process.env.ANTHROPIC_API_KEY = 'fixture-only-second'
      }
      clearOAuthTokenCache()
    },
  })
  expect(requests.map(request => request.path)).toEqual(['/v1/messages'])
  expect(result).toEqual({ failed: true, fallbacks: ['404_stream_creation'] })
})

test.each(['/direct', '/proxy/providers/agent'])('an Agent provider at %s never receives the session OAuth UUID', async path => {
  using oauth = useOAuthSession()
  const route = {
    providerId: 'agent', providerName: 'Agent', model: 'claude-haiku-4-5',
    env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}${path}`, ANTHROPIC_API_KEY: 'fixture-agent' },
  }
  const agentId = 'a0000000000000001'
  failures.push(404)
  await runWithAgentProviderRoute(route, async () => {
    const result = await conversation(route.model + '[1m]', agentId)
    expect(result.failed).toBe(false)
    await sideQuery({ model: route.model, messages, querySource: 'permission_explainer' })
    await auxiliary()
  })
  expect(requests.map(request => request.path)).toEqual([
    `${path}/v1/messages`, `${path}/v1/messages`, `${path}/v1/messages`, '/v1/messages',
  ])
  expect(requests.map(request => !!request.stream)).toEqual([true, false, false, false])
  expect(requests.map(request => request.account)).toEqual(['', '', '', 'session-account'])
  expect(requests[3]?.device).toBeTruthy()
  expect(requests[0]?.session).toBe(requests[1]?.session)
  expect(requests[0]?.session).not.toBe(requests[2]?.session)
  for (const request of requests) {
    expect(request.tag).toBe('fixture')
    expect(request.device).toBe(requests[3]?.device)
    expect(request.cache).toBe(request.session)
  }
})

test('prebuilt identities respect both the original provider and the active request route', async () => {
  using oauth = useOAuthSession()
  process.env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
  const route = {
    providerId: 'agent', providerName: 'Agent', model,
    env: { ANTHROPIC_API_KEY: 'fixture-agent' },
  }
  const session = getAPIRequestIdentity(model)
  const routed = runWithAgentProviderRoute(route, () => getAPIRequestIdentity(model))
  expect(JSON.parse(getAPIMetadata(session).user_id)).toMatchObject({ account_uuid: 'session-account' })
  expect(JSON.parse(getAPIMetadata(routed).user_id)).toMatchObject({ account_uuid: '' })

  async function* request() {
    yield getAPIMetadata(session)
    yield getAPIMetadata()
  }
  await runWithAgentProviderRoute(route, async () => {
    expect(JSON.parse(getAPIMetadata(session).user_id)).toMatchObject({ account_uuid: '' })
    for await (const metadata of withRequestProviderRoute(model, request())) {
      expect(JSON.parse(metadata.user_id)).toMatchObject({ account_uuid: '' })
    }
  })
  expect(JSON.parse(getAPIMetadata().user_id)).toMatchObject({ account_uuid: 'session-account' })
})

test('one local session keeps stable model threads and isolates concurrent agents', async () => {
  const root = getSessionId()
  const previousTokens = getTotalOutputTokens()
  const local = JSON.parse(getAPIMetadata().user_id)
  await conversation(model)
  await conversation('claude-opus-4-6')
  await conversation(model + '[1m]')
  await Promise.all([conversation(model, 'a0000000000000001'), conversation(model, 'a0000000000000002')])
  await conversation(model, 'a0000000000000001')
  expect(requests).toHaveLength(6)
  expect(new Set(requests.map(request => request.session)).size).toBe(4)
  expect(requests[0]?.session).toBe(requests[2]?.session)
  expect(requests.slice(3, 5).map(request => request.session)).toContain(requests[5]?.session)
  for (const request of requests) {
    expectSessionHeader(request)
    expect(request.device).toBe(local.device_id)
    expect(request.account).toBe('')
  }
  expect(getSessionId()).toBe(root)
  expect(getTotalOutputTokens() - previousTokens).toBe(6)
  expect(JSON.parse(getAPIMetadata().user_id).session_id).toBe(root)
})

test('auxiliary retries reuse their own identity and counters stay separate', async () => {
  failures.push(500)
  await auxiliary()
  await Promise.all([auxiliary(), auxiliary()])
  expect(await countTokensViaHaikuFallback(messages, [])).toBe(7)
  expect(await countTokensWithAPI('fixture')).toBe(13)
  expect(requests).toHaveLength(6)
  expect(requests[0]?.header).toBe(requests[1]?.header)
  expect(new Set(requests.map(request => request.header)).size).toBe(5)
  for (const request of requests.slice(0, 5)) expectSessionHeader(request)
  expect(requests[5]?.session).toBeUndefined()
  expect(requests.map(request => request.header)).not.toContain(getSessionId())
})

test('stream restart and non-streaming fallback each retain the original request identity', async () => {
  const originalFallback = process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK
  try {
    failures.push(404)
    await conversation(model, undefined, { querySource: 'insights' })
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '1'
    failures.push('empty')
    await conversation(model, undefined, { querySource: 'insights' })
    expect(requests.map(request => !!request.stream)).toEqual([true, false, true, true])
    expect(requests[0]?.header).toBe(requests[1]?.header)
    expect(requests[2]?.header).toBe(requests[3]?.header)
    expect(requests[0]?.header).not.toBe(requests[2]?.header)
    for (const request of requests) expectSessionHeader(request)
  } finally {
    if (originalFallback === undefined) delete process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK
    else process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = originalFallback
  }
}, 15000)

test('a foreground custom agent retries a 529 on its original thread', async () => {
  failures.push(529)
  const apiAttemptBudget = { remaining: 2 }
  const result = await conversation(model, 'a0000000000000001', {
    querySource: getQuerySourceForAgent('fixture', false),
    apiAttemptBudget,
  })
  expect(requests.map(request => !!request.stream)).toEqual([true, true])
  expect(result).toEqual({ failed: false, fallbacks: [] })
  expect(requests[1]?.header).toBe(requests[0]?.header)
  expect(apiAttemptBudget.remaining).toBe(0)
})

test('a named built-in agent stops on 529 even with another attempt available', async () => {
  failures.push(529)
  const apiAttemptBudget = { remaining: 2 }
  const agentId = 'a0000000000000001'
  const result = await conversation(model, agentId, {
    querySource: getQuerySourceForAgent('Explore', true),
    apiAttemptBudget,
  })
  expect(requests.map(request => !!request.stream)).toEqual([true])
  expect(requests[0]?.header).toBe(getAPIRequestIdentity(model, { agentId }).sessionId)
  expect(result).toEqual({ failed: true, fallbacks: [] })
  expect(apiAttemptBudget.remaining).toBe(1)
})

test('a background query stops on 529 before spending the remaining budget', async () => {
  failures.push(529)
  const apiAttemptBudget = { remaining: 2 }
  const result = await conversation(model, undefined, { querySource: 'insights', apiAttemptBudget })
  expect(requests.map(request => !!request.stream)).toEqual([true])
  expect(result).toEqual({ failed: true, fallbacks: [] })
  expect(apiAttemptBudget.remaining).toBe(1)
})

test('a 404 fallback keeps the background source and stops on 529', async () => {
  failures.push(404, 529)
  const apiAttemptBudget = { remaining: 3 }
  const result = await conversation(model, undefined, { querySource: 'insights', apiAttemptBudget })
  expect(requests.map(request => !!request.stream)).toEqual([true, false])
  expect(result).toEqual({ failed: true, fallbacks: ['404_stream_creation'] })
  expect(apiAttemptBudget.remaining).toBe(1)
})

async function expectNo404Fallback() {
  const apiAttemptBudget = { remaining: 2 }
  let notified = false
  const result = await conversation(model, undefined, {
    apiAttemptBudget,
    onStreamingFallback: () => { notified = true },
  })
  expect(requests.map(request => !!request.stream)).toEqual([true])
  expect(result).toEqual({ failed: true, fallbacks: [] })
  expect(notified).toBe(false)
  expect(apiAttemptBudget.remaining).toBe(1)
}

test('a stream creation 404 respects x-should-retry: false', async () => {
  failures.push('404-no-retry')
  await expectNo404Fallback()
})

test('a stream creation 404 respects disabled non-streaming fallback', async () => {
  const previous = process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK
  try {
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '1'
    failures.push(404)
    await expectNo404Fallback()
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK
    else process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = previous
  }
})

test.each(fallbackFailures)('failure %p on the last attempt never announces or sends a fallback', async failure => {
  failures.push(failure)
  const apiAttemptBudget = { remaining: 1 }
  const result = await conversation(model, undefined, { apiAttemptBudget })
  expect(requests).toHaveLength(1)
  expect(result).toEqual({ failed: true, fallbacks: [] })
  expect(apiAttemptBudget.remaining).toBe(0)
})

test('a 404 fallback spends the shared budget before retrying a server failure', async () => {
  failures.push(404, 500)
  const apiAttemptBudget = { remaining: 2 }
  const result = await conversation(model, undefined, { apiAttemptBudget })
  expect(requests.map(request => !!request.stream)).toEqual([true, false])
  expect(result.failed).toBe(true)
  expect(apiAttemptBudget.remaining).toBe(0)
})

test.each(fallbackFailures)('a fallback after %p keeps the original fetch override', async failure => {
  failures.push(failure)
  let fetches = 0
  const result = await conversation(model, undefined, {
    fetchOverride: (input, init) => {
      fetches++
      return fetch(input, init)
    },
  })
  expect(result.failed).toBe(false)
  expect(requests.map(request => !!request.stream)).toEqual([true, false])
  expect(fetches).toBe(2)
})

test('the REPL request snapshot reflects the actual non-streaming output limit', async () => {
  const previous = getLastAPIRequest()
  const messages = getLastAPIRequestMessages()
  try {
    failures.push(404)
    const result = await conversation(model, undefined, {
      querySource: 'repl_main_thread:outputStyle:Learning',
      maxOutputTokensOverride: 80_000,
    })
    expect(result.failed).toBe(false)
    expect(requests.map(request => request.maxTokens)).toEqual([80_000, 64_000])
    const snapshot = getLastAPIRequest()
    expect(snapshot?.max_tokens).toBe(requests[1]?.maxTokens)
    // A Ctrl+B background session keeps the main REPL source.
    await runWithAgentContext({ agentType: 'subagent', agentId: 'background' }, () =>
      conversation(model, undefined, { querySource: 'repl_main_thread' }),
    )
    expect(getLastAPIRequest()).toBe(snapshot)
  } finally {
    setLastAPIRequest(previous)
    setLastAPIRequestMessages(messages)
  }
})

test('a 404 fallback keeps the agent snapshot and request identity', async () => {
  const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT
  const path = join(sandbox, 'agent-snapshots.jsonl')
  const agentId = 'a0000000000000002'
  try {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
    resetPromptSnapshotStateForTests({ resolvePath: () => path })
    failures.push(404)
    const result = await runWithAgentContext({ agentType: 'subagent', agentId }, () =>
      conversation(model, undefined, { querySource: getQuerySourceForAgent('Explore', true) }),
    )
    await flushPromptSnapshotWritesForTests()
    const records = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(records.filter(record => record.t === 'req')).toMatchObject([
      { scope: agentId, qs: 'agent:builtin:Explore', model },
    ])
    expect(result.failed).toBe(false)
    expect(requests.map(request => !!request.stream)).toEqual([true, false])
    const identity = getAPIRequestIdentity(model, { agentId })
    for (const request of requests) {
      expect(request.header).toBe(identity.sessionId)
      expect(request.session).toBe(identity.sessionId)
    }
  } finally {
    await flushPromptSnapshotWritesForTests()
    resetPromptSnapshotStateForTests()
    if (entrypoint === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT
    else process.env.CLAUDE_CODE_ENTRYPOINT = entrypoint
  }
})

async function runSnapshotQuery(agentId?: RequestOptions['agentId']) {
  const { query } = await import('../../query.js')
  let state = getDefaultAppState()
  const messages = [createUserMessage({ content: 'fixture' })]
  const replies: string[] = []
  for await (const event of query({
    messages,
    systemPrompt: asSystemPrompt(['snapshot fixture']),
    userContext: { currentDate: '2026-12-29' },
    systemContext: {},
    querySource: agentId ? 'agent:custom' : 'repl_main_thread',
    canUseTool: async () => { throw new Error('Unexpected tool call') },
    toolUseContext: {
      agentId,
      options: {
        commands: [], debug: false, mainLoopModel: model, tools: [],
        verbose: false, thinkingConfig: { type: 'disabled' },
        mcpClients: [], mcpResources: {}, isNonInteractiveSession: true,
        agentDefinitions: { activeAgents: [], allAgents: [] },
      },
      abortController: new AbortController(),
      readFileState: createFileStateCacheWithSizeLimit(1),
      getAppState: () => state,
      setAppState: update => { state = update(state) },
      setInProgressToolUseIDs: () => {},
      setResponseLength: () => {},
      updateFileHistoryState: () => {},
      updateAttributionState: () => {},
      messages,
    },
  })) {
    if (event.type !== 'assistant') continue
    for (const block of event.message.content) {
      if (block.type === 'text') replies.push(block.text)
    }
  }
  expect(replies).toEqual(['fixture'])
}

test('query scopes ctx and req together for background REPL and explicitly identified child turns', async () => {
  const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT
  const path = join(sandbox, 'query-snapshots.jsonl')
  const background = 'background'
  const child = asAgentId('a0000000000000003')
  const releaseWrites = Promise.withResolvers<void>()
  try {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
    resetPromptSnapshotStateForTests({ resolvePath: () => path })
    // Keep real trace writes pending until both queries and their prompt snapshots finish.
    setTraceAppendBeforeWriteHookForTests(() => releaseWrites.promise)
    failures.push(404)
    await runWithAgentContext({ agentType: 'subagent', agentId: background, subagentName: 'main-session' }, async () => {
      await runSnapshotQuery()
      await runSnapshotQuery(child)
    })
    await flushPromptSnapshotWritesForTests()
    const markers = (await readFile(path, 'utf8')).trim().split('\n')
      .map((line): unknown => JSON.parse(line))
      .filter(record => record && typeof record === 'object' && 't' in record &&
        (record.t === 'ctx' || record.t === 'req'))
    expect(markers).toMatchObject([
      { t: 'ctx', scope: background },
      { t: 'req', scope: background, qs: 'repl_main_thread', model },
      { t: 'ctx', scope: child },
      { t: 'req', scope: child, qs: 'agent:custom', model },
    ])
    expect(requests.map(request => !!request.stream)).toEqual([true, false, true])
    expect(requests.map(request => request.session)).toEqual(
      [background, background, child].map(agentId => getAPIRequestIdentity(model, { agentId }).sessionId),
    )
  } finally {
    setTraceAppendBeforeWriteHookForTests(null)
    releaseWrites.resolve()
    await drainTraceCaptureForTests()
    await flushPromptSnapshotWritesForTests()
    resetPromptSnapshotStateForTests()
    if (entrypoint === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT
    else process.env.CLAUDE_CODE_ENTRYPOINT = entrypoint
  }
  const trace = await traceCaptureService.getSessionTrace(getSessionId())
  expect(trace.calls.map(call => call.response?.status)).toEqual([404, 200, 200])
  expect(trace.events.filter(event => event.phase === 'api_call_completed')).toHaveLength(3)
})

test('official endpoint and native cloud SDK retain the local identity without header overrides', () => {
  const base = process.env.ANTHROPIC_BASE_URL
  try {
    process.env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
    const official = getAPIRequestIdentity(model)
    process.env.ANTHROPIC_BASE_URL = base
    process.env.CLAUDE_CODE_USE_VERTEX = '1'
    const vertex = getAPIRequestIdentity(model)
    for (const identity of [official, vertex]) {
      expect(identity.headers).toEqual({})
      expect(getAPIMetadata(identity)).toEqual(getAPIMetadata())
    }
  } finally {
    process.env.ANTHROPIC_BASE_URL = base
    delete process.env.CLAUDE_CODE_USE_VERTEX
  }
})

test('local proxy keeps trace ownership and gets independent cache identities', async () => {
  const base = process.env.ANTHROPIC_BASE_URL
  try {
    process.env.ANTHROPIC_BASE_URL = base + '/proxy/providers/fixture'
    await conversation(model)
    await auxiliary()
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(request.header).toBe(getSessionId())
      expect(request.cache).toBe(request.session)
    }
    expect(requests[0]?.cache).not.toBe(requests[1]?.cache)
  } finally {
    process.env.ANTHROPIC_BASE_URL = base
  }
})
