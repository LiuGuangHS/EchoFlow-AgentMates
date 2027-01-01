import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { deviceTokenName, EchoFlowApiError, EchoFlowApiService } from './echoflowApiService.js'
import { EchoFlowMainFreeService } from './echoFlowMainFreeService.js'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { EchoFlowMainFreeSourceSchema, ProvidersIndexSchema } from '../types/provider.js'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'

let configDir: string
let oldConfigDir: string | undefined
let oldHome: string | undefined
let oldFetch: typeof fetch

beforeEach(async () => {
  configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echoflow-main-free-'))
  oldConfigDir = process.env.CLAUDE_CONFIG_DIR
  oldHome = process.env.HOME
  process.env.CLAUDE_CONFIG_DIR = configDir
  process.env.HOME = path.join(configDir, 'home')
  oldFetch = globalThis.fetch
})

afterEach(async () => {
  globalThis.fetch = oldFetch
  if (oldConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = oldConfigDir
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  await fs.rm(configDir, { recursive: true, force: true })
})

function attestKey(lifetimeMs = 7 * 24 * 60 * 60_000) {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor((Date.now() + lifetimeMs) / 1000) })).toString('base64url')
  return `dsk-${payload}.signature`
}

function createService(options: {
  attestStatus?: number
  waitForAttest?: () => Promise<void>
  waitForRevoke?: () => Promise<void>
  waitForCreate?: () => Promise<void>
  emptyAccount?: boolean
  tokenId?: string
  tokenKey?: string
} = {}) {
  let credential = new AbortController()
  const requests: { pathname: string; method: string }[] = []
  const token = { id: options.tokenId ?? '9', name: 'agentmates', keyPreview: 'sk-••••test', status: 'enabled' }
  const account = {
    userId: '851842', live: true,
    tokens: options.emptyAccount ? [] : [token],
  }
  const accounts = Object.assign(new EchoFlowApiService(), {
    accountVersion: () => ({ signal: credential.signal, pending: false }),
    accountSignal: () => credential.signal,
    liveSessionCredential: mock(() => account.live ? { kind: 'session', userId: account.userId, cookie: 'session=live' } : null),
    requestWithSession: mock(async (pathname: string, init: { method?: string }) => {
      requests.push({ pathname, method: init.method ?? 'GET' })
      if (init.method === 'DELETE') {
        await options.waitForRevoke?.()
        return { status: 200, data: { success: true } }
      }
      await options.waitForAttest?.()
      if (options.attestStatus && options.attestStatus !== 200) {
        throw new EchoFlowApiError('service_unavailable', options.attestStatus, 'station response')
      }
      return { status: 200, data: { success: true, data: { key: attestKey() + requests.length } } }
    }),
    getAccount: mock(async () => account),
    refreshAccount: mock(async () => account),
    listTokensWithCredential: mock(async () => account.tokens),
    selectAccountToken: mock(async (_endpoint: string, id: string) => ({
      id, name: token.name, key: options.tokenKey ?? 'sk-call-key', status: 'enabled',
    })),
    createAccountToken: mock(async (_endpoint: string, name: string) => {
      const owner = credential.signal
      await options.waitForCreate?.()
      owner.throwIfAborted()
      account.tokens.push({ ...token, name })
      return account
    }),
  })
  function login(userId: string, live = true) {
    credential.abort(new EchoFlowApiError('token_invalid'))
    credential = new AbortController()
    account.userId = userId
    account.live = live
  }
  return { service: new EchoFlowMainFreeService(accounts), account, accounts, requests, login }
}

function stubDelivery(models: string[], delivery?: { chatModels?: string[]; intentChatModels?: string[] }) {
  const calls: string[] = []
  globalThis.fetch = Object.assign(mock(async (input: string | URL | Request) => {
    const url = String(input)
    calls.push(url)
    if (url.endsWith('/api/desktop-config/model-delivery')) {
      return Response.json({
        success: true,
        data: {
          free_models: models,
          ...(delivery?.chatModels ? { chat_models: delivery.chatModels } : {}),
          ...(delivery?.intentChatModels ? { intent: { configured: true, chat_models: delivery.intentChatModels } } : {}),
        },
      })
    }
    if (url.endsWith('/desktop/v1/free-tier/status')) {
      return Response.json({ success: true, data: { enabled: true, free_models: models, per_user_rpm: 3, per_user_daily_requests: 100, used_today: 7, remaining_today: 93, daily_reset_at: 1_800_000_000 } })
    }
    return Response.json({ success: false }, { status: 404 })
  }), { preconnect() {} })
  return calls
}

async function setupTokenGateway(
  create: (attempt: number) => Response | Promise<Response>,
  list: unknown = { success: true, data: [] },
) {
  const accounts = new EchoFlowApiService()
  const tokenRequests: string[] = []
  const started = Promise.withResolvers<void>()
  let posts = 0
  globalThis.fetch = offlineFetch(async (input, init) => {
    const { pathname } = new URL(String(input))
    if (pathname === '/api/user/self') return Response.json({ success: true, data: { id: 851842 } })
    if (pathname === '/api/status') return Response.json({ success: true, data: {} })
    if (pathname === '/api/desktop/attest') return Response.json({ success: true, data: { key: attestKey() } })
    if (pathname === '/desktop/v1/free-tier/status') return Response.json({ success: true, data: { enabled: true, remaining_today: 7 } })
    if (pathname === '/api/token/') {
      tokenRequests.push(init?.method ?? 'GET')
      if (init?.method !== 'POST') return Response.json(posts ? list : { success: true, data: [] })
      started.resolve()
      return create(++posts)
    }
    if (pathname === '/api/desktop-config/model-delivery') {
      return Response.json({ success: true, data: { free_models: ['model-free-a'] } })
    }
    throw new Error(`Unexpected request: ${pathname}`)
  })
  await accounts.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
  return { service: new EchoFlowMainFreeService(accounts), accounts, tokenRequests, started: started.promise }
}

describe('main free-tier service', () => {
  test('forcing quota refresh reuses an unexpired device grant and refreshes the allowance', async () => {
    const { service, requests } = createService()
    const calls = stubDelivery(['model-free-a'])
    await service.status()
    await service.status(true)
    expect(requests).toHaveLength(1)
    expect(calls.filter(url => url.endsWith('/free-tier/status'))).toHaveLength(2)
  })

  test('an explicitly empty activity catalog blocks issuance while an omitted list stays compatible', async () => {
    const { service, accounts } = createService({ emptyAccount: true })
    stubDelivery([' ', ''])
    expect(await service.status()).toMatchObject({ ready: false, canPrepare: false, freeModels: [], reason: 'catalog_failed' })
    await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'catalog_failed' })
    expect(accounts.createAccountToken).not.toHaveBeenCalled()
  })

  test('a confirmed empty delivery never advertises the activity fallback as selectable', async () => {
    const { service } = createService()
    globalThis.fetch = offlineFetch(async url => Response.json({
      success: true, data: String(url).endsWith('/free-tier/status')
        ? { enabled: true, free_models: ['stale'] } : { free_models: [] },
    }))
    expect(await service.status()).toMatchObject({
      ready: false, canPrepare: false, freeModels: [], chatFreeModels: [], reason: 'catalog_failed',
    })
  })

  test.each(['direct', 'bridge'])('device 429 exposes only safe retry hints through %s', async transport => {
    const previousUrl = process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL
    const previousToken = process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN
    const retryAfter = 'Fri, 01 Jan 2027 06:00:00 GMT'
    try {
      const accounts = new EchoFlowApiService()
      const service = new EchoFlowMainFreeService(accounts)
      globalThis.fetch = offlineFetch(async () => Response.json({ success: true, data: { id: 7 } }))
      await accounts.setCredential('main', { kind: 'session', userId: '7', cookie: 'session=fixture' })
      if (transport === 'bridge') {
        process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL = 'http://127.0.0.1:1234'
        process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN = 'fixture-bridge'
      }
      globalThis.fetch = offlineFetch(async () => transport === 'direct'
        ? new Response('sk-private', { status: 429, headers: { 'retry-after': retryAfter, 'retry-after-ms': '2600' } })
        : Response.json({ status: 429, retryAfter, retryAfterMs: '2600', body: 'sk-private' }))
      await expect(service.ensureAttest()).rejects.toMatchObject({
        code: 'rate_limited', status: 429, retryAfter, retryAfterMs: '2600', detail: undefined,
      })
      globalThis.fetch = offlineFetch(async () => transport === 'direct'
        ? new Response('', { status: 429, headers: { 'retry-after': 'sk-private', 'retry-after-ms': 'cookie=secret' } })
        : Response.json({ status: 429, retryAfter: 'sk-private', retryAfterMs: 'cookie=secret' }))
      await expect(service.ensureAttest()).rejects.toMatchObject({
        code: 'rate_limited', status: 429, retryAfter: undefined, retryAfterMs: undefined,
      })
    } finally {
      if (previousUrl === undefined) delete process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL
      else process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL = previousUrl
      if (previousToken === undefined) delete process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN
      else process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN = previousToken
    }
  })

  test('free setup passes the application key list 429 delays through both service layers', async () => {
    stubDelivery(['model-free-a'])
    const { service, accounts } = createService({ emptyAccount: true })
    const retryAfter = 'Fri, 01 Jan 2027 06:00:00 GMT'
    accounts.refreshAccount.mockRejectedValueOnce(
      new EchoFlowApiError('service_unavailable', 429, 'private', undefined, retryAfter, '2150'),
    )
    await expect(service.prepareProvider({})).rejects.toMatchObject({
      code: 'rate_limited', status: 429, detail: undefined, retryAfter, retryAfterMs: '2150',
    })
    expect(accounts.createAccountToken).not.toHaveBeenCalled()
  })

  test('free setup keeps the issuance 429 delays without replaying an uncertain POST', async () => {
    const { service, accounts, tokenRequests } = await setupTokenGateway(() => new Response('sk-private', {
      status: 429, headers: { 'Retry-After': '60', 'Retry-After-Ms': '61000' },
    }))
    await expect(service.prepareProvider({})).rejects.toMatchObject({
      code: 'rate_limited', status: 429, detail: undefined, retryAfter: '60', retryAfterMs: '61000',
    })
    expect(await accounts.hasPendingDeviceToken('main', '851842')).toBe(true)
    await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'token_unavailable' })
    expect(tokenRequests).toEqual(['GET', 'POST', 'GET'])
  })

  test('free setup waits for device approval before creating a missing call token', async () => {
    const { service, accounts } = createService({ emptyAccount: true, attestStatus: 503 })
    await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'free_not_enabled' })
    expect(accounts.createAccountToken).not.toHaveBeenCalled()
    expect(accounts.selectAccountToken).not.toHaveBeenCalled()
  })

  test('concurrent free setup shares one creation while keeping separate model choices', async () => {
    stubDelivery(['model-free-a', 'model-free-b'])
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { service, accounts } = createService({
      emptyAccount: true,
      waitForCreate: () => { started.resolve(); return release.promise },
    })
    await service.status()
    expect(accounts.createAccountToken).not.toHaveBeenCalled()
    const pending = Promise.all([
      service.prepareProvider({ model: 'model-free-a' }),
      service.prepareProvider({ model: 'model-free-b' }),
    ])
    await started.promise
    release.resolve()
    const configured = await pending
    expect(configured.map(result => result.main)).toEqual(['model-free-a', 'model-free-b'])
    expect(configured.map(result => result.source.tokenId)).toEqual(['9', '9'])
    expect(accounts.createAccountToken).toHaveBeenCalledTimes(1)
  })

  test('free setup never replays an uncertain create and can use a later confirmed token', async () => {
    const rows: Record<string, unknown>[] = []
    const { service, accounts, tokenRequests } = await setupTokenGateway(
      () => new Response(null, { status: 502 }), { success: true, data: rows },
    )
    for (let i = 0; i < 2; i++) {
      await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'token_unavailable' })
      expect(await accounts.hasPendingDeviceToken('main', '851842')).toBe(true)
    }
    rows.push({ id: 'confirmed', name: deviceTokenName(), key: 'sk-resolved-application', status: 'enabled' })
    expect((await service.prepareProvider({})).source.tokenId).toBe('confirmed')
    expect(tokenRequests).toEqual(['GET', 'POST', 'GET', 'GET'])
    expect(await accounts.hasPendingDeviceToken('main', '851842')).toBe(false)
  })

  test('free setup waits for a gateway ID and suspends a changed mask without another issuance', async () => {
    const rows: Record<string, unknown>[] = []
    const { service, accounts, tokenRequests } = await setupTokenGateway(
      () => Response.json({ success: true, data: 'sk-issued1234' }), { success: true, data: rows },
    )
    await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'token_list_failed' })
    const pendingId = 'created:' + deviceTokenName()
    expect(await service.hasLocalCredential('851842', pendingId)).toBe(false)
    await expect(service.prepareProvider({ tokenId: pendingId })).rejects.toMatchObject({ code: 'token_unavailable' })
    expect(await service.status(true)).toMatchObject({ ready: false, canPrepare: false })
    rows.push({ id: 99, name: deviceTokenName(), key: 'sk-****1234' })
    expect(await service.status(true)).toMatchObject({ ready: false, canPrepare: true })
    const { source } = await service.prepareProvider({})
    expect(source.tokenId).toBe('99')
    expect(await service.hasLocalCredential(source.accountId, '99')).toBe(true)
    rows[0]!.key = 'sk-****9999'
    await accounts.refreshAccount()
    expect(await service.status(true)).toMatchObject({ ready: false, canPrepare: false, reason: 'token_unavailable' })
    expect(await service.canResolveInference(source.accountId, '99')).toBe(false)
    await expect(service.resolveInference(source, 'model-free-a')).rejects.toMatchObject({ code: 'token_unavailable' })
    await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'token_unavailable' })
    expect(tokenRequests.filter(method => method === 'POST')).toHaveLength(1)
  })

  test('a pending provider sync blocks old free inference and key preparation until publication', async () => {
    const row = { id: 99, name: deviceTokenName(), key: 'sk-****1234' }
    const { service, accounts, tokenRequests } = await setupTokenGateway(
      () => Response.json({ success: true, data: { id: 99, key: 'sk-issued1234' } }),
      { success: true, data: [row] },
    )
    const { source } = await service.prepareProvider({})
    const previous = globalThis.fetch
    globalThis.fetch = offlineFetch(async (url, init) => {
      if (String(url).endsWith('/99/reset_key')) {
        row.key = 'sk-****5678'
        return Response.json({ success: true, data: 'rotated5678' })
      }
      return previous(url, init)
    })
    await accounts.resetAccountTokenKey('main', '99', '851842', true)
    expect(await service.hasLocalCredential('851842', '99')).toBe(false)
    expect(await service.canResolveInference('851842', '99')).toBe(false)
    await expect(service.resolveInference(source, 'model-free-a')).rejects.toMatchObject({ code: 'token_unavailable' })
    await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'token_unavailable' })
    expect(await service.status(true)).toMatchObject({ enabled: true, ready: false, canPrepare: false })
    await accounts.syncAccountTokenKey('main', '99', '851842', async key => {
      expect(key).toBe('sk-rotated5678')
      expect(await service.canResolveInference('851842', '99')).toBe(false)
    })
    expect(await service.canResolveInference('851842', '99')).toBe(true)
    expect(await service.resolveInference(source, 'model-free-a')).toMatchObject({ skKey: 'sk-rotated5678' })
    expect(tokenRequests.filter(method => method === 'POST')).toHaveLength(1)
  })

  test('an ambiguous write survives reopening and a later confirmed application key restores setup', async () => {
    const rows: Record<string, unknown>[] = []
    const { service, tokenRequests } = await setupTokenGateway(
      () => new Response(null, { status: 502 }), { success: true, data: rows },
    )
    await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'token_unavailable' })
    const reopened = new EchoFlowApiService()
    await reopened.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=reopened' })
    const retry = new EchoFlowMainFreeService(reopened)
    expect(await retry.status()).toMatchObject({ enabled: true, ready: false, canPrepare: false })
    await expect(retry.prepareProvider({})).rejects.toMatchObject({ code: 'token_unavailable' })
    rows.push({ id: 28, name: 'agentmates', key: 'sk-unrelated', status: 1 })
    await reopened.refreshAccount('main')
    expect(await reopened.hasPendingDeviceToken('main', '851842')).toBe(true)
    await expect(retry.prepareProvider({})).rejects.toMatchObject({ code: 'token_unavailable' })
    rows.push({ id: 29, name: deviceTokenName(), key: 'sk-confirmed', status: 1 })
    expect(await retry.status(true)).toMatchObject({ ready: false, canPrepare: true })
    expect((await retry.prepareProvider({})).source.tokenId).toBe('29')
    expect(await reopened.hasPendingDeviceToken('main', '851842')).toBe(false)
    expect(tokenRequests.filter(method => method === 'POST')).toHaveLength(1)
  })

  test.each([
    [200, { success: false }],
    [200, { code: 17, message: 'group unavailable' }],
    [400, { success: false }],
    [422, { code: 17 }],
  ] as const)('free setup retries a create refusal (HTTP %i, case %#) only on a new request', async (status, refusal) => {
    const reply = Promise.withResolvers<Response>()
    const { service, accounts, tokenRequests, started } = await setupTokenGateway(attempt =>
      attempt === 1 ? reply.promise : Response.json({ success: true, data: { id: 9, key: 'sk-created' } }),
    )
    const first = service.prepareProvider({})
    await started
    expect(await accounts.hasPendingDeviceToken('main', '851842')).toBe(true)
    const overlapping = service.prepareProvider({})
    reply.resolve(Response.json(refusal, { status }))
    const failure = { status: 'rejected', reason: { code: 'token_unavailable' } }
    expect(await Promise.allSettled([first, overlapping])).toMatchObject([failure, failure])
    expect(tokenRequests).toEqual(['GET', 'POST'])
    expect(await accounts.hasPendingDeviceToken('main', '851842')).toBe(false)
    expect((await service.prepareProvider({})).source.tokenId).toBe('9')
    expect(await accounts.hasPendingDeviceToken('main', '851842')).toBe(false)
    expect(tokenRequests).toEqual(['GET', 'POST', 'GET', 'POST', 'GET'])
  })

  test('free setup never replays an accepted create when the following list is refused', async () => {
    const { service, accounts, tokenRequests } = await setupTokenGateway(
      () => Response.json({ success: true, data: { id: 9 } }),
      { success: false, message: 'group unavailable' },
    )
    await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'token_unavailable' })
    expect(tokenRequests).toEqual(['GET', 'POST', 'GET'])
    await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'token_list_failed' })
    expect(tokenRequests).toEqual(['GET', 'POST', 'GET', 'GET'])
    expect(await accounts.hasPendingDeviceToken('main', '851842')).toBe(true)
  })

  test.each([
    () => new Response('{'),
    () => Response.json({ success: true, code: 17 }),
    () => Response.json({ success: false, data: { id: 9, key: 'sk-created' } }),
    () => new Response('bad request', { status: 400 }),
    () => { throw new DOMException('timeout', 'TimeoutError') },
    () => Response.json({ success: false }, { status: 408 }),
    () => Response.json({ success: false }, { status: 503 }),
  ])('free setup never replays an ambiguous create response %#', async create => {
    const { service, accounts, tokenRequests } = await setupTokenGateway(create)
    for (let i = 0; i < 2; i++) {
      await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'token_unavailable' })
      expect(await accounts.hasPendingDeviceToken('main', '851842')).toBe(true)
    }
    expect(tokenRequests).toEqual(['GET', 'POST', 'GET'])
  })

  test('a late refusal cannot release an uncertain create from a newer login', async () => {
    const reply = Promise.withResolvers<Response>()
    const { service, accounts, tokenRequests, started } = await setupTokenGateway(attempt =>
      attempt === 1 ? reply.promise : new Response('', { status: 502 }),
    )
    const previous = service.prepareProvider({})
    await started
    await accounts.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=renewed' })
    await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'token_unavailable' })
    reply.resolve(Response.json({ success: false }, { status: 400 }))
    await expect(previous).rejects.toMatchObject({ code: 'token_unavailable' })
    await expect(service.prepareProvider({})).rejects.toMatchObject({ code: 'token_unavailable' })
    expect(tokenRequests).toEqual(['GET', 'POST', 'GET', 'GET'])
    expect(await accounts.hasPendingDeviceToken('main', '851842')).toBe(true)
  })

  test('a missing explicit token never causes automatic free setup', async () => {
    const { service, accounts } = createService({ emptyAccount: true })
    await expect(service.prepareProvider({ tokenId: 'gone' })).rejects.toMatchObject({ code: 'token_unavailable' })
    expect(accounts.createAccountToken).not.toHaveBeenCalled()
  })

  test('free setup rejects a retired explicit choice even when another model is still available', async () => {
    stubDelivery(['model-free-a'])
    const { service } = createService()
    await expect(service.prepareProvider({ model: 'retired' })).rejects.toMatchObject({ code: 'model_not_free' })
    expect((await service.prepareProvider({})).main).toBe('model-free-a')
  })

  test('free setup shares creation across a cancelled caller and resets it on a new login', async () => {
    stubDelivery(['model-free-a'])
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { service, account, accounts, login } = createService({
      emptyAccount: true,
      waitForCreate: () => { started.resolve(); return release.promise },
    })
    const abort = new AbortController()
    const cancelled = service.prepareProvider({}, abort.signal)
    await started.promise
    const other = service.prepareProvider({})
    abort.abort()
    release.resolve()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    expect((await other).source.accountId).toBe('851842')
    expect(accounts.createAccountToken).toHaveBeenCalledTimes(1)
    login('another')
    account.tokens = []
    expect((await service.prepareProvider({})).source.accountId).toBe('another')
    expect(accounts.createAccountToken).toHaveBeenCalledTimes(2)
  })

  test('free setup cannot provision for a replacement login during device approval', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { service, accounts, login } = createService({
      emptyAccount: true,
      waitForAttest: () => { started.resolve(); return release.promise },
    })
    const pending = service.prepareProvider({})
    await started.promise
    login('replacement')
    release.resolve()
    await expect(pending).rejects.toThrow()
    expect(accounts.createAccountToken).not.toHaveBeenCalled()
    stubDelivery(['model-free-a'])
    expect((await service.prepareProvider({})).source.accountId).toBe('replacement')
    expect(accounts.createAccountToken).toHaveBeenCalledTimes(1)
  })

  test('reuses a live device credential and configures a free model using the real model id', async () => {
    const calls = stubDelivery(['model-free-a', 'model-free-b'])
    const { service, accounts, requests } = createService()
    const provider = await service.prepareProvider({ model: 'model-free-b' })
    expect(provider.main).toBe('model-free-b')
    expect(provider.source).toMatchObject({ kind: 'echoflow-main-free', tokenId: '9', accountId: '851842' })
    expect(requests.filter(request => request.pathname === '/api/desktop/attest')).toHaveLength(1)
    expect(calls).toEqual([
      'https://api.echoflowai.cc/desktop/v1/free-tier/status',
      'https://api.echoflowai.cc/api/desktop-config/model-delivery',
    ])
    expect(await service.ensureAttest()).toMatchObject({ userId: '851842' })
    expect(accounts.requestWithSession).toHaveBeenCalledTimes(1)
    const state = await fs.readFile(path.join(getEchoFlowInternalDir(getEchoFlowConfigDir()), 'echoflow-main-free.json'), 'utf8')
    expect(state).not.toContain('sk-call-key')
    expect((await fs.stat(path.join(getEchoFlowInternalDir(getEchoFlowConfigDir()), 'echoflow-main-free.json'))).mode & 0o077).toBe(0)
  })

  test('rejects a model removed from the live server free list before inference', async () => {
    stubDelivery(['model-removed'])
    const { service } = createService()
    const provider = await service.prepareProvider({})
    globalThis.fetch = Object.assign(
      mock(async () => Response.json({ success: true, data: { free_models: ['model-still-free'] } })),
      { preconnect() {} },
    )
    await expect(service.resolveInference(provider.source, 'model-removed')).rejects.toMatchObject({ code: 'model_not_free' })
  })

  test.each(['60', 'Fri, 01 Jan 2027 06:00:00 GMT'])('a throttled catalog carries both retry headers through inference preflight (%s)', async retryAfter => {
    stubDelivery(['model-free-a'])
    const { service } = createService()
    const { source } = await service.prepareProvider({})
    globalThis.fetch = offlineFetch(async () => Response.json({ message: 'sk-call-key' }, {
      status: 429, headers: { 'Retry-After': retryAfter, 'Retry-After-Ms': '61500' },
    }))
    const error = await service.resolveInference(source, 'model-free-a').catch(caught => caught)
    expect(error).toMatchObject({ code: 'rate_limited', status: 429, retryAfter, retryAfterMs: '61500' })
    expect(JSON.stringify(error)).not.toContain('sk-call-key')
  })

  test('catalog failures never echo a key, a session cookie, or untrusted retry headers', async () => {
    const { service } = createService()
    for (const reply of [
      () => Response.json({ message: 'sk-call-key' }, {
        status: 429, headers: { 'Retry-After': 'sk-call-key', 'Retry-After-Ms': 'dsk-secret' },
      }),
      () => { throw new Error('Authorization: Bearer sk-call-key') },
      () => { throw new Error('session=live') },
    ]) {
      globalThis.fetch = offlineFetch(async () => reply())
      const error = await service.fetchModelDelivery('sk-call-key').catch(caught => caught)
      expect(error).toBeInstanceOf(Error)
      expect(error.retryAfter).toBeUndefined()
      expect(error.retryAfterMs).toBeUndefined()
      expect(String(error) + JSON.stringify(error)).not.toMatch(/sk-call-key|dsk-secret|session=live/)
    }
  })

  test('keeps every delivered free model available for chat', async () => {
    stubDelivery(['gpt-6-luna', 'gemini-3.5-flash-lite'], { chatModels: ['gpt-6-luna'] })
    const { service } = createService()
    const provider = await service.prepareProvider({ model: 'gemini-3.5-flash-lite' })
    expect(provider.main).toBe('gemini-3.5-flash-lite')
    await expect(service.resolveInference(provider.source, 'gemini-3.5-flash-lite')).resolves.toMatchObject({
      baseUrl: expect.stringContaining('/desktop/v1'),
    })
  })

  test('does not treat partial intent chat metadata as an availability allowlist', async () => {
    stubDelivery(['model-free-a', 'model-free-b'], { intentChatModels: ['model-free-a'] })
    const { service } = createService()
    const provider = await service.prepareProvider({ model: 'model-free-b' })
    expect(provider.main).toBe('model-free-b')
    const status = await service.status()
    expect(status.freeModels).toEqual(['model-free-a', 'model-free-b'])
    expect(status.chatFreeModels).toEqual(['model-free-a', 'model-free-b'])
  })

  test('keeps every free model usable when the station declares no chat delivery', async () => {
    stubDelivery(['model-free-a'])
    const { service } = createService()
    const provider = await service.prepareProvider({})
    expect(provider.main).toBe('model-free-a')
    expect((await service.status()).chatFreeModels).toEqual(['model-free-a'])
  })

  test('does not reject a free model when chat metadata contains another model', async () => {
    stubDelivery(['model-free-a'], { chatModels: ['model-paid-only'] })
    const { service } = createService()
    const provider = await service.prepareProvider({})
    expect(provider.main).toBe('model-free-a')
  })

  test('reports the main station free-tier-disabled response and does not write a credential', async () => {
    const { service } = createService({ attestStatus: 503 })
    await expect(service.ensureAttest()).rejects.toMatchObject({ code: 'free_not_enabled', status: 503 })
    await expect(fs.readFile(path.join(getEchoFlowInternalDir(getEchoFlowConfigDir()), 'echoflow-main-free.json'), 'utf8')).rejects.toThrow()
  })

  test('preserves an unknown future local store without rewriting it', async () => {
    const { service } = createService()
    const directory = getEchoFlowInternalDir(getEchoFlowConfigDir())
    const file = path.join(directory, 'echoflow-main-free.json')
    await fs.mkdir(directory, { recursive: true })
    const raw = JSON.stringify({ schemaVersion: 2, future: true })
    await fs.writeFile(file, raw)
    await expect(service.ensureAttest()).rejects.toMatchObject({ code: 'store_unreadable' })
    expect(await fs.readFile(file, 'utf8')).toBe(raw)
  })

  test('revokes the device credential through the live session and clears local state', async () => {
    const { service, requests } = createService()
    await service.ensureAttest()
    await service.revoke()
    expect(requests).toContainEqual({ pathname: expect.stringContaining('/api/desktop/attest?device_id='), method: 'DELETE' })
    const raw = await fs.readFile(path.join(getEchoFlowInternalDir(getEchoFlowConfigDir()), 'echoflow-main-free.json'), 'utf8')
    expect(JSON.parse(raw)).not.toHaveProperty('attest')
  })

  test.each(['other', '851842'])('a delayed revoke cannot remove a replacement device credential for %s', async userId => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { service, login } = createService({
      waitForRevoke: () => {
        started.resolve()
        return release.promise
      },
    })
    await service.ensureAttest()
    const pending = service.revoke()
    await started.promise
    try {
      login(userId)
      await service.ensureAttest(true)
    } finally {
      release.resolve()
      await pending
    }
    expect(await service.hasLocalCredential(userId)).toBe(true)
  })

  test('a cold logout cannot issue another device credential while revocation is pending', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { service, accounts, requests } = createService({
      waitForRevoke: () => {
        started.resolve()
        return release.promise
      },
    })
    await service.ensureAttest()
    const restored = new EchoFlowMainFreeService(accounts)
    const pending = restored.revoke()
    await started.promise
    try {
      stubDelivery(['previous'])
      expect(await restored.status()).toMatchObject({ ready: false, freeModels: [] })
    } finally {
      release.resolve()
      await pending
    }
    expect(requests.filter(request => request.method === 'POST')).toHaveLength(1)
    expect(await restored.hasLocalCredential()).toBe(false)
  })

  test('records the complete free model catalog on the configured provider', async () => {
    stubDelivery(['model-free-a', 'model-free-b'], { chatModels: ['model-free-b'] })
    const { service } = createService()
    const provider = await service.prepareProvider({})
    expect(provider.source).toMatchObject({
      freeModels: ['model-free-a', 'model-free-b'],
      chatFreeModels: ['model-free-a', 'model-free-b'],
    })
  })
})

describe('main free-tier stored provider shape', () => {
  test('accepts a provider saved before chatFreeModels existed', () => {
    const parsed = EchoFlowMainFreeSourceSchema.safeParse({
      kind: 'echoflow-main-free', tokenId: '9', tokenName: 'legacy', accountId: '851842',
      freeModels: ['free-a'],
    })
    expect(parsed.success).toBe(true)
    expect(parsed.success && parsed.data.chatFreeModels).toBeUndefined()
  })

  test('accepts a provider that carries chatFreeModels', () => {
    const parsed = EchoFlowMainFreeSourceSchema.safeParse({
      kind: 'echoflow-main-free', tokenId: '9', tokenName: 'current', accountId: '851842',
      freeModels: ['free-a', 'free-b'], chatFreeModels: ['free-a'],
    })
    expect(parsed.success).toBe(true)
    expect(parsed.success && parsed.data.chatFreeModels).toEqual(['free-a'])
  })

  test('keeps an unknown future field on a stored provider index', () => {
    const parsed = ProvidersIndexSchema.safeParse({
      activeId: null, providers: [], providerOrder: [], officialProviderModels: {},
      futureField: { keep: true },
    })
    expect(parsed.success).toBe(true)
  })
})

describe('free-tier status cache and stale fallback', () => {
  function stubStatusSequence(handlers: Array<() => Response | Promise<Response>>, model = 'model-free-a') {
    let idx = 0
    let deliveryCalls = 0
    globalThis.fetch = Object.assign(mock(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/desktop-config/model-delivery')) {
        deliveryCalls += 1
        return Response.json({ success: true, data: { free_models: [model], chat_models: [model] } })
      }
      if (url.endsWith('/desktop/v1/free-tier/status')) {
        const next = handlers[Math.min(idx, handlers.length - 1)]!
        idx += 1
        return next()
      }
      return Response.json({ success: false }, { status: 404 })
    }), { preconnect() {} })
    return { deliveryCount: () => deliveryCalls, statusCalls: () => idx }
  }

  test.each(['other', '851842'])('refreshes both catalog and quota after signing in as %s', async userId => {
    const { service, login } = createService()
    stubDelivery(['previous'])
    expect((await service.status()).remainingToday).toBe(93)
    login(userId)
    const counts = stubStatusSequence([() => Response.json({
      success: true, data: { enabled: true, remaining_today: 7 },
    })], 'current')
    const summary = await service.status()
    expect(summary).toMatchObject({ freeModels: ['current'], chatFreeModels: ['current'], remainingToday: 7 })
    expect(await service.status()).toEqual(summary)
    expect(counts.deliveryCount()).toBe(1)
    expect(counts.statusCalls()).toBe(1)
  })

  test.each(['http', 'offline'])('keeps the previous account out of the %s fallback', async failure => {
    const { service, login } = createService()
    stubDelivery(['previous'])
    await service.status()
    login('other')
    stubStatusSequence([() => {
      if (failure === 'offline') throw new Error('offline')
      return Response.json({ success: false }, { status: 502 })
    }], 'current')
    const summary = await service.status(true)
    expect(summary).toMatchObject({ ready: false, freeModels: ['current'], chatFreeModels: ['current'] })
    expect(summary.remainingToday).toBeUndefined()
    expect(summary.perDay).toBeUndefined()
    expect(summary.perMinute).toBeUndefined()
  })

  test('only a matching saved account can recover a device credential without a live session', async () => {
    const { service, login, accounts } = createService()
    await service.ensureAttest()
    login('851842', false)
    const calls = stubDelivery(['restored'])
    expect(await new EchoFlowMainFreeService(accounts).status()).toMatchObject({
      signedIn: false, enabled: true, ready: false, reason: 'session_required', freeModels: ['restored'],
    })
    login('other', false)
    expect(await new EchoFlowMainFreeService(accounts).status()).toMatchObject({
      signedIn: false, ready: false, freeModels: [],
    })
    expect(calls).toHaveLength(1)
  })

  test('an offline account recovers through its saved device after the previous catalog was cached', async () => {
    const accounts = new EchoFlowApiService()
    const service = new EchoFlowMainFreeService(accounts)
    const session = { kind: 'session' as const, userId: '851842', cookie: 'session=fixture' }
    let model = 'old'
    let issued = 0
    globalThis.fetch = Object.assign(mock(async (input: string | URL | Request) => {
      const pathname = new URL(String(input)).pathname
      if (pathname === '/api/user/self') return Response.json({ success: true, data: { id: 851842, username: 'fixture' } })
      if (pathname === '/api/desktop/attest') {
        issued += 1
        return Response.json({ success: true, data: { key: attestKey() + issued } })
      }
      if (pathname === '/desktop/v1/free-tier/status') {
        return Response.json({ success: true, data: { enabled: true, free_models: [model] } })
      }
      throw new Error('Unexpected request')
    }), { preconnect() {} })
    await accounts.setCredential('main', session)
    expect((await service.status()).freeModels).toEqual(['old'])
    accounts.clearCredential('main')
    model = 'recovered'
    expect(await service.status()).toMatchObject({
      signedIn: false, enabled: true, ready: false, reason: 'session_required', freeModels: ['recovered'], chatFreeModels: ['recovered'],
    })
    expect(await service.hasLocalCredential('851842')).toBe(true)
    expect(issued).toBe(1)
    await accounts.setCredential('main', { ...session, cookie: 'session=renewed' })
    model = 'refreshed'
    expect(await service.status(true)).toMatchObject({
      signedIn: true, enabled: true, ready: false, reason: 'token_list_failed', freeModels: ['refreshed'],
    })
    // Forcing the quota read reuses this owner's valid device. An explicit
    // device renewal must still issue a replacement under the new login.
    expect(issued).toBe(1)
    await service.ensureAttest(true)
    expect(issued).toBe(2)
    await accounts.disconnectAccount('main')
    expect(await service.status()).toMatchObject({ signedIn: false, ready: false, freeModels: [] })
  })

  test('a pending replacement login cannot use the previous device as an offline account', async () => {
    const accounts = new EchoFlowApiService()
    const service = new EchoFlowMainFreeService(accounts)
    const verification = Promise.withResolvers<Response>()
    let replacing = false
    globalThis.fetch = Object.assign(mock(async (input: string | URL | Request) => {
      const pathname = new URL(String(input)).pathname
      if (pathname === '/api/user/self') {
        if (replacing) return verification.promise
        return Response.json({ success: true, data: { id: 851842, username: 'fixture' } })
      }
      if (pathname === '/api/desktop/attest') return Response.json({ success: true, data: { key: attestKey() } })
      if (pathname === '/desktop/v1/free-tier/status') {
        return Response.json({ success: true, data: { enabled: true, free_models: ['previous'] } })
      }
      throw new Error('Unexpected request')
    }), { preconnect() {} })
    await accounts.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    await service.ensureAttest()
    replacing = true
    const pending = accounts.setCredential('main', { kind: 'session', userId: '42', cookie: 'session=new' })
    try {
      expect(await service.status()).toMatchObject({ signedIn: false, ready: false, freeModels: [] })
    } finally {
      verification.resolve(Response.json({ success: true, data: { id: 42, username: 'new' } }))
      await pending
    }
  })

  test('a failed forced renewal does not block concurrent reuse of a valid device credential', async () => {
    const options = { attestStatus: 200 }
    const { service } = createService(options)
    const stored = await service.ensureAttest()
    options.attestStatus = 502
    const [renewal, reuse] = await Promise.allSettled([service.ensureAttest(true), service.ensureAttest()])
    expect(renewal).toMatchObject({ status: 'rejected', reason: { code: 'attest_failed' } })
    expect(reuse).toEqual({ status: 'fulfilled', value: stored })
  })

  test('a failed renewal can use the same account device but a legacy provider cannot borrow it after switching', async () => {
    const options = { attestStatus: 200 }
    const { service, login } = createService(options)
    stubDelivery(['current'])
    await service.ensureAttest()
    options.attestStatus = 502
    expect(await service.status(true)).toMatchObject({ ready: true, freeModels: ['current'] })
    const legacy = { kind: 'echoflow-main-free' as const, tokenId: '9', tokenName: 'old', freeModels: ['current'] }
    await expect(service.resolveInference(legacy, 'current')).resolves.toMatchObject({ skKey: 'sk-call-key' })
    login('other')
    await expect(service.resolveInference(legacy, 'current')).rejects.toMatchObject({ code: 'attest_failed' })
  })

  const legacySource = { kind: 'echoflow-main-free' as const, tokenId: '9', tokenName: 'old', freeModels: ['current'] }

  async function saveLegacyDevice(expiresAt = Date.now() + 172_800_000) {
    const directory = getEchoFlowInternalDir(getEchoFlowConfigDir())
    const file = path.join(directory, 'echoflow-main-free.json')
    await fs.mkdir(directory, { recursive: true })
    await fs.writeFile(file, JSON.stringify({
      schemaVersion: 1, deviceId: 'legacy-device', extension: { keep: true },
      attest: { userId: '851842', key: 'dsk-previous', expiresAt, savedAt: Date.now() },
    }))
    return file
  }

  test('local credential inspection returns only expiry and reads legacy ownership without writes', async () => {
    const { service, requests, login } = createService()
    expect(await service.legacyOwner()).toBeNull()
    expect(await service.canResolveInference('851842', '9')).toBe(false)
    const expiresAt = Date.now() + 3600_000
    const file = await saveLegacyDevice(expiresAt)
    const original = await fs.readFile(file, 'utf8')
    expect(await service.legacyOwner()).toBe('851842')
    expect(await service.localCredential()).toEqual({ expiresAt })
    expect(await service.localCredential(undefined, '9')).toEqual({ expiresAt })
    expect(await service.localCredential('851842', '9')).toEqual({ expiresAt })
    expect(await service.canResolveInference('851842', '9')).toBe(true)
    expect(await service.localCredential('851842', 'other')).toBeNull()
    expect(await service.localCredential('other', '9')).toBeNull()
    login('other')
    expect(await service.localCredential(undefined, '9')).toBeNull()
    expect(await service.canResolveInference('other', '9')).toBe(false)
    expect(await service.legacyOwner()).toBe('851842')
    expect(await fs.readFile(file, 'utf8')).toBe(original)
    expect(requests).toEqual([])
  })

  test('inference preflight allows only a matching live session to renew an expired grant offline', async () => {
    const { service, accounts, requests } = createService()
    const file = await saveLegacyDevice(Date.now() - 1)
    const previous = await fs.readFile(file, 'utf8')
    expect(await service.legacyOwner()).toBe('851842')
    expect(await service.localCredential('851842', '9')).toBeNull()
    expect(await service.hasLocalCredential(undefined, '9')).toBe(false)
    expect(await service.canResolveInference(undefined, '9')).toBe(true)
    expect(await service.canResolveInference('851842', '9')).toBe(true)
    expect(await service.canResolveInference('851842', 'unknown')).toBe(false)
    expect(await service.canResolveInference('other', '9')).toBe(false)
    expect(await service.canResolveInference('851842')).toBe(false)
    accounts.liveSessionCredential.mockReturnValueOnce(null)
    expect(await service.canResolveInference('851842', '9')).toBe(false)
    expect(requests).toEqual([])
    expect(await fs.readFile(file, 'utf8')).toBe(previous)
    stubDelivery(['current'])
    await service.resolveInference(legacySource, 'current')
    expect(requests.filter(request => request.method === 'POST')).toHaveLength(1)
    expect(await service.hasLocalCredential(undefined, '9')).toBe(true)
    await service.revoke()
    expect(await service.legacyOwner()).toBe('851842')
    expect(await service.canResolveInference('851842', '9')).toBe(false)
    expect(await new EchoFlowMainFreeService(accounts).canResolveInference(undefined, '9')).toBe(false)
  })

  test('inference preflight notices a device revoked during the local token read', async () => {
    const { service, accounts } = createService()
    await saveLegacyDevice()
    const restored = new EchoFlowMainFreeService(accounts)
    accounts.selectAccountToken.mockImplementationOnce(async (_endpoint, id) => {
      await service.revoke()
      return { id, name: 'agentmates', key: 'sk-call-key', status: 'enabled' }
    })
    expect(await restored.canResolveInference(undefined, '9')).toBe(false)
  })

  test.each(['broken', 'future', 'unknown owner', 'no expiry'])(
    'inference preflight rejects a device with %s evidence without trying renewal', async issue => {
      const { service, requests } = createService()
      const file = await saveLegacyDevice()
      const state = JSON.parse(await fs.readFile(file, 'utf8'))
      if (issue === 'future') state.schemaVersion = 2
      if (issue === 'unknown owner') state.legacyAccountId = null
      if (issue === 'no expiry') state.attest.expiresAt = 0
      const raw = issue === 'broken' ? '{' : JSON.stringify(state)
      await fs.writeFile(file, raw)
      expect(await service.canResolveInference(undefined, '9')).toBe(false)
      expect(await service.localCredential(undefined, '9')).toBeNull()
      if (issue !== 'no expiry') expect(await service.legacyOwner()).toBeNull()
      expect(await fs.readFile(file, 'utf8')).toBe(raw)
      expect(requests).toEqual([])
    },
  )

  test.each(['inference', 'attest', 'status', 'logout', '401'])(
    'a legacy source stays with the original account across a successful switch via %s',
    async stage => {
      const options = { tokenKey: 'sk-original' }
      const { service, accounts, login } = createService(options)
      const file = await saveLegacyDevice()
      expect(await service.hasLocalCredential(undefined, '9')).toBe(true)
      if (stage === 'logout') await service.revoke()
      if (stage === '401') {
        stubStatusSequence([() => new Response(null, { status: 401 })], 'current')
        expect((await service.status(true)).ready).toBe(false)
      }
      login('other')
      options.tokenKey = 'sk-replacement'
      const calls = stubDelivery(['current'])
      if (stage === 'inference') {
        accounts.selectAccountToken.mockClear()
        await expect(service.resolveInference(legacySource, 'current')).rejects.toMatchObject({ status: 401 })
        expect(accounts.selectAccountToken).not.toHaveBeenCalled()
        expect(accounts.requestWithSession).not.toHaveBeenCalled()
        expect(calls).toEqual([])
      }
      if (stage === 'attest') await service.ensureAttest(true)
      expect(await service.status(true)).toMatchObject({ signedIn: true, ready: true })
      const restarted = new EchoFlowMainFreeService(accounts)
      accounts.selectAccountToken.mockClear()
      expect(await restarted.legacyOwner()).toBe('851842')
      expect(await restarted.canResolveInference(undefined, '9')).toBe(false)
      expect(await restarted.hasLocalCredential(undefined, '9')).toBe(false)
      expect(await restarted.hasLocalCredential('851842', '9')).toBe(false)
      await expect(restarted.resolveInference(legacySource, 'current')).rejects.toMatchObject({ status: 401 })
      expect(accounts.selectAccountToken).not.toHaveBeenCalled()
      const { source } = await restarted.prepareProvider({ userId: 'other', tokenId: '9' })
      expect(await restarted.hasLocalCredential('other', '9')).toBe(true)
      await expect(restarted.resolveInference(source, 'current')).resolves.toMatchObject({ skKey: 'sk-replacement' })
      expect(await restarted.hasLocalCredential(undefined, '9')).toBe(false)
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({ deviceId: 'legacy-device', extension: { keep: true } })
      login('851842')
      options.tokenKey = 'sk-original'
      await expect(restarted.resolveInference(legacySource, 'current')).resolves.toMatchObject({ skKey: 'sk-original' })
      expect(await restarted.hasLocalCredential(undefined, '9')).toBe(true)
    },
  )

  test('an account refresh cannot establish missing ownership for a legacy source', async () => {
    const { service, accounts, login } = createService()
    login('other')
    const calls = stubDelivery(['current'])
    await expect(service.resolveInference(legacySource, 'current')).rejects.toMatchObject({ status: 401 })
    expect(accounts.selectAccountToken).not.toHaveBeenCalled()
    expect(accounts.requestWithSession).not.toHaveBeenCalled()
    expect(calls).toEqual([])
    expect((await service.status(true)).ready).toBe(true)
    const restarted = new EchoFlowMainFreeService(accounts)
    expect(await restarted.hasLocalCredential(undefined, '9')).toBe(false)
    expect(await restarted.hasLocalCredential('other', '9')).toBe(true)
    await expect(restarted.resolveInference(legacySource, 'current')).rejects.toMatchObject({ status: 401 })
  })

  test('a legacy owner can retry an expired device renewal after a temporary outage', async () => {
    const options = { attestStatus: 502 }
    const { service, accounts } = createService(options)
    await saveLegacyDevice(Date.now() - 1)
    stubDelivery(['current'])
    await expect(service.resolveInference(legacySource, 'current')).rejects.toMatchObject({ code: 'attest_failed', status: 502 })
    options.attestStatus = 200
    await expect(new EchoFlowMainFreeService(accounts).resolveInference(legacySource, 'current')).resolves.toMatchObject({
      skKey: 'sk-call-key',
    })
  })

  test('a failed device grant cannot borrow the previous account credential', async () => {
    const options = { attestStatus: 200 }
    const { service, login } = createService(options)
    await service.ensureAttest()
    login('other')
    options.attestStatus = 502
    const calls = stubDelivery(['current'])
    expect(await service.status()).toMatchObject({ signedIn: true, ready: false, freeModels: ['current'] })
    expect(calls.some(url => url.endsWith('/free-tier/status'))).toBe(false)
  })

  test('a new login does not join an old status request or accept its late success', async () => {
    const { service, login } = createService()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<Response>()
    stubStatusSequence([() => {
      started.resolve()
      return release.promise
    }], 'previous')
    const previous = service.status()
    await started.promise
    login('851842')
    stubDelivery(['current'])
    const current = service.status()
    release.resolve(Response.json({ success: true, data: { enabled: true, remaining_today: 47 } }))
    expect(await current).toMatchObject({ ready: true, freeModels: ['current'], remainingToday: 93 })
    expect(await previous).toMatchObject({ ready: false, freeModels: [] })
    expect(await service.status()).toEqual(await current)
  })

  test('a late device grant cannot replace a new login or start another status lookup', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const options = { waitForAttest: () => {
      started.resolve()
      return release.promise
    } }
    const { service, login } = createService(options)
    const calls = stubDelivery(['current'])
    const previous = service.status()
    await started.promise
    login('other')
    options.waitForAttest = async () => {}
    const current = service.status()
    release.resolve()
    expect(await current).toMatchObject({ ready: true, freeModels: ['current'] })
    expect(await previous).toMatchObject({ ready: false, freeModels: [] })
    expect(await service.hasLocalCredential('other')).toBe(true)
    expect(calls.filter(url => url.endsWith('/free-tier/status'))).toHaveLength(1)
  })

  test('a late 401 for the old device key preserves a refreshed key on the same login', async () => {
    const { service } = createService()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<Response>()
    stubStatusSequence([() => {
      started.resolve()
      return release.promise
    }])
    const pending = service.status()
    await started.promise
    await service.ensureAttest(true)
    release.resolve(Response.json({ success: false }, { status: 401 }))
    expect((await pending).ready).toBe(false)
    expect(await service.hasLocalCredential('851842')).toBe(true)
  })

  test.each([200, 401])('logout discards a late %i without overwriting a new login', async status => {
    const { service, login } = createService()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<Response>()
    stubStatusSequence([() => {
      started.resolve()
      return release.promise
    }], 'previous')
    const previous = service.status()
    await started.promise
    await service.revoke()
    login('other')
    stubDelivery(['current'])
    const current = await service.status()
    release.resolve(Response.json({ success: true, data: { enabled: true, remaining_today: 47 } }, { status }))
    expect(await previous).toMatchObject({ ready: false, freeModels: [] })
    expect(current).toMatchObject({ ready: true, freeModels: ['current'] })
    expect(await service.status()).toEqual(current)
    expect(await service.hasLocalCredential('other')).toBe(true)
  })

  test('throttles status to one request per 30s, clamps remainingToday and coalesces concurrent calls', async () => {
    const counts = stubStatusSequence([() => Response.json({ success: true, data: { enabled: true, free_models: ['model-free-a'], remaining_today: -3, per_user_daily_requests: 50 } })])
    const { service } = createService()
    const [a, b] = await Promise.all([service.status(), service.status()])
    expect(a).toMatchObject({ ready: false, enabled: true, canPrepare: false, reason: 'quota_exhausted', remainingToday: 0, perDay: 50 })
    expect(b.remainingToday).toBe(0)
    const again = await service.status()
    expect(again.enabled).toBe(true)
    expect(counts.statusCalls()).toBe(1)
    expect(counts.deliveryCount()).toBe(1)
    const forced = await service.status(true)
    expect(forced).toMatchObject({ ready: false, remainingToday: 0, reason: 'quota_exhausted' })
    expect(counts.statusCalls()).toBe(2)
    expect(counts.deliveryCount()).toBe(2)
  })

  test('a cold status failure reports the device expiry only until the station rejects it', async () => {
    const { service } = createService()
    const { expiresAt } = await service.ensureAttest()
    stubStatusSequence([
      () => { throw new Error('offline') },
      () => new Response(null, { status: 401 }),
    ])
    expect(await service.status()).toMatchObject({
      ready: false, enabled: false, expiresAt, freeModels: ['model-free-a'], message: 'offline',
    })
    const rejected = await service.status()
    expect(rejected).toMatchObject({ ready: false, enabled: false, message: 'status_401' })
    expect(rejected).not.toHaveProperty('expiresAt')
    expect(await service.hasLocalCredential()).toBe(false)
  })

  test.each([200, 502])('a fallback error after 401 omits the rejected expiry (initial grant %i)', async attestStatus => {
    const options = { attestStatus }
    const { service } = createService(options)
    stubDelivery(['cached'])
    const cached = await service.status()
    expect(cached.expiresAt !== undefined).toBe(attestStatus === 200)
    // Fail the first catalog read after the 401 has cleared the device.
    const models = cached.freeModels
    Object.defineProperty(cached, 'freeModels', {
      get: mock(() => models).mockImplementationOnce(() => { throw new Error('catalog read failed') }),
    })
    options.attestStatus = 200
    stubStatusSequence([() => new Response(null, { status: 401 })])
    const failure = await service.status(true)
    expect(failure).toMatchObject({ ready: false, enabled: false, freeModels: ['cached'], message: 'catalog read failed' })
    expect(failure).not.toHaveProperty('expiresAt')
    expect(await service.hasLocalCredential()).toBe(false)
  })

  test('cancelling a status request discards the response without revoking the device', async () => {
    const { service } = createService()
    const controller = new AbortController()
    stubStatusSequence([
      () => {
        controller.abort()
        return new Response(null, { status: 401 })
      },
      () => Response.json({ success: true, data: { enabled: true } }),
    ])
    expect(await service.status(false, controller.signal)).toEqual({
      signedIn: false, ready: false, enabled: false, canPrepare: false, reason: 'session_required', freeModels: [], chatFreeModels: [],
    })
    expect(await service.hasLocalCredential()).toBe(true)
    expect((await service.status()).ready).toBe(true)
  })

  test('never claims enabled:true on network failure and serves stale usage without lying', async () => {
    stubStatusSequence([
      () => Response.json({ success: true, data: { enabled: true, remaining_today: 12 } }),
      () => { throw new Error('socket hang up') },
    ])
    const { service } = createService()
    const first = await service.status()
    expect(first).toMatchObject({ ready: true, enabled: true, remainingToday: 12 })
    const stale = await service.status(true)
    expect(stale.enabled).toBe(false)
    expect(stale.ready).toBe(false)
    expect(stale.remainingToday).toBe(12)
    expect(stale.message).toBeTruthy()
  })

  test('falls back to HTTP status on malformed replies and drops the device key only on 401', async () => {
    stubStatusSequence([
      () => Response.json({ success: true, data: { enabled: true, remaining_today: 12 } }),
      () => Response.json({ message: { detail: 'invalid' } }, { status: 503 }),
      () => new Response('not JSON', { status: 401 }),
    ])
    const { service } = createService()
    expect((await service.status()).remainingToday).toBe(12)
    expect(await service.status(true)).toMatchObject({
      ready: false, enabled: false, remainingToday: 12, message: 'status_503',
    })
    expect(await service.hasLocalCredential('851842')).toBe(true)
    expect(await service.status(true)).toMatchObject({
      ready: false, enabled: false, remainingToday: 12, message: 'status_401',
    })
    expect(await service.hasLocalCredential('851842')).toBe(false)
  })

  test('reads refusal message from envelope top-level message', async () => {
    stubStatusSequence([() => Response.json({ success: false, message: 'free tier paused by operator', data: { message: 'nested' } })])
    const { service } = createService()
    const summary = await service.status()
    expect(summary.enabled).toBe(false)
    expect(summary.ready).toBe(false)
    expect(summary.message).toBe('free tier paused by operator')
  })
})
