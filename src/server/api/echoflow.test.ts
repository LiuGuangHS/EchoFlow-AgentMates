import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { handleEchoFlowApi } from './echoflow.js'
import { deviceTokenName, echoFlowAccountService } from '../services/echoflowApiService.js'
import { echoFlowMainFreeService } from '../services/echoFlowMainFreeService.js'
import { providerEditRevision, ProviderService, type ProviderProcessBinding } from '../services/providerService.js'
import { runtimeProviderBinding } from '../services/sessionModelCatalog.js'

let temporaryConfigDir: string
let previousConfigDir: string | undefined
let previousBridgeToken: string | undefined
let originalFetch: typeof fetch

beforeEach(async () => {
  temporaryConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echoflow-api-route-test-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  previousBridgeToken = process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN
  process.env.CLAUDE_CONFIG_DIR = temporaryConfigDir
  process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN = 'bridge-token'
  originalFetch = globalThis.fetch
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  echoFlowAccountService.clearCredential('main')
  echoFlowAccountService.clearCredential('dedicated')
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousBridgeToken === undefined) delete process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN
  else process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN = previousBridgeToken
  await fs.rm(temporaryConfigDir, { recursive: true, force: true })
})

function stubSite(options: { selfStatus?: number; userId?: number; revoke?: () => Promise<Response> } = {}) {
  const calls: { url: string; headers: Headers }[] = []
  let tokens: unknown[] = []
  globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: new Headers(init?.headers) })
    if (url.endsWith('/api/user/self')) {
      if (options.selfStatus && options.selfStatus !== 200) {
        return Response.json(
          { success: false, message: '无权进行此操作，未登录且未提供 access token' },
          { status: options.selfStatus },
        )
      }
      return Response.json({ success: true, data: { id: options.userId ?? 851842, username: 'zhijun2003', quota: 1_000_000 } })
    }
    if (url.includes('/api/desktop/attest?') && init?.method === 'DELETE' && options.revoke) return options.revoke()
    if (url.endsWith('/api/desktop/attest') && init?.method === 'POST') {
      const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60 })).toString('base64url')
      return Response.json({ success: true, data: { key: `dsk-${payload}.signature` } })
    }
    if (url.endsWith('/api/desktop-config/model-delivery')) {
      return Response.json({ success: true, data: { free_models: ['main-free-model', 'second-free-model'] } })
    }
    if (url.endsWith('/desktop/v1/free-tier/status')) {
      return Response.json({ success: true, data: { enabled: true, free_models: ['main-free-model'], per_user_rpm: 4, per_user_daily_requests: 100, used_today: 5, remaining_today: 95, daily_reset_at: 1_800_000_000 } })
    }
    if (url.endsWith('/api/token/') && init?.method === 'POST') {
      tokens = [{ id: 9, name: typeof init?.body === 'string' ? (JSON.parse(init.body) as { name?: string }).name ?? 'echoflow-code' : 'echoflow-code', key: 'sk-created', status: 'enabled' }]
      return Response.json({ success: true, message: '', data: 'sk-created' })
    }
    if (url.endsWith('/api/token/9/reset_key') && init?.method === 'POST') {
      tokens = tokens.map((item) => ({ ...(item as Record<string, unknown>), key: 'sk-rotated' }))
      return Response.json({ success: true, data: 'rotated' })
    }
    return Response.json({ success: true, data: { items: tokens } })
  }))
  return calls
}

function route(pathname: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(`http://localhost${pathname}`)
  const segments = url.pathname.split('/').filter(Boolean)
  return handleEchoFlowApi(new Request(url, init), url, segments)
}

function signIn(extra: Record<string, unknown> = {}): Promise<Response> {
  return route('/api/echoflow/account/credential', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-echoflow-site-session-bridge': 'bridge-token' },
    body: JSON.stringify({ endpoint: 'main', kind: 'session', cookie: 'session=live', userId: '851842', ...extra }),
  })
}

function mainStation(options: {
  userId?: number
  tokens?: Record<string, unknown>[]
  list?: () => Response | Promise<Response>
  status?: () => Response
  delivery?: () => Response
  create?: (name: string) => Response | Promise<Response>
} = {}) {
  const tokens = [...(options.tokens ?? [])]
  const calls: string[] = []
  const catalogKeys: string[] = []
  const paidKeys: string[] = []
  const usageKeys: string[] = []
  const ok = (data: unknown) => Response.json({ success: true, data })
  globalThis.fetch = offlineFetch(async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'https://api.echoflowai.cc') throw new Error('unexpected station')
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${url.pathname}`)
    switch (url.pathname) {
      case '/api/user/self': return ok({ id: options.userId ?? 851842 })
      case '/api/status': return ok({})
      case '/api/desktop/attest': return ok({ key: 'dsk-fixture', expires_at: Date.now() / 1000 + 172800 })
      case '/desktop/v1/free-tier/status':
        return options.status?.() ?? ok({ enabled: true, free_models: ['fixture'], remaining_today: 8 })
      case '/api/desktop-config/model-delivery':
        catalogKeys.push(new Headers(init?.headers).get('authorization') ?? '')
        return options.delivery?.() ?? ok({ free_models: ['fixture'] })
      case '/v1/models':
        paidKeys.push(new Headers(init?.headers).get('authorization') ?? '')
        return ok([{ id: 'paid-model', protocol: 'openai_chat' }])
      case '/api/usage/token/':
        usageKeys.push(new Headers(init?.headers).get('authorization') ?? '')
        return ok({})
      case '/api/token/':
        if (method === 'GET') return options.list?.() ?? ok({ items: tokens })
        if (method === 'POST') {
          const { name } = JSON.parse(String(init?.body))
          if (options.create) return options.create(name)
          tokens.push({ id: 30, name, status: 1, key: 'sk-****once' })
          return ok({ id: 30, key: 'sk-app-once' })
        }
    }
    throw new Error('unexpected main-station request')
  })
  return { calls, catalogKeys, paidKeys, usageKeys, tokens, creations: () => calls.filter(call => call === 'POST /api/token/').length }
}

function enableFree(input: Record<string, string> = {}) {
  return route('/api/echoflow/free-provider', {
    method: 'POST', body: JSON.stringify({ userId: '851842', ...input }),
  })
}

function prepareMain(userId = '851842') {
  return route('/api/echoflow/prepare-main-token', { method: 'POST', body: JSON.stringify({ userId }) })
}

// v0.7.7 wrote the station, token ID and key, without an account ID.
async function legacyMainProvider(tokenId = '11', name = 'Before upgrade') {
  const result = await route('/api/echoflow/provider', {
    method: 'POST',
    body: JSON.stringify({
      endpoint: 'main', tokenId, name, baseUrl: 'https://api.echoflowai.cc', apiFormat: 'anthropic',
      models: { main: 'sonnet', sonnet: 'sonnet', opus: 'opus', haiku: 'haiku' },
    }),
  })
  expect(result.status).toBe(201)
  const { provider } = await result.json()
  expect(provider.credentialSource).not.toHaveProperty('accountId')
  return new ProviderService().getProvider(provider.id)
}

describe('main-station application credentials', () => {
  test('v0.7.7 an explicit model editor can target its exact legacy row after a read-only catalog lookup', async () => {
    const station = mainStation({ tokens: [{ id: 11, name: 'business', key: 'sk-original' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const original = await legacyMainProvider()
    const providers = new ProviderService()
    const source = { kind: 'account', endpoint: 'main', userId: '851842', id: '11' }
    const channel = (selection = {}) => route('/api/echoflow/channel', {
      method: 'POST', body: JSON.stringify({ source, ...selection }),
    })
    const read = await channel()
    expect(read.status).toBe(200)
    const result = await read.json()
    expect(result).toMatchObject({ providerId: original.id, editRevision: providerEditRevision(original) })
    expect(JSON.stringify(result)).not.toContain('sk-original')
    expect(await providers.getProvider(original.id)).toEqual(original)
    const selection = {
      model: 'paid-model', apiFormat: 'openai_chat', providerId: result.providerId, expectedRevision: result.editRevision,
    }
    expect((await channel(selection)).status).toBe(200)
    expect((await channel(selection)).status).toBe(409)
    expect((await providers.listProviders()).providers).toMatchObject([{
      id: original.id, models: { main: 'paid-model', opus: 'opus' }, credentialSource: { accountId: source.userId },
    }])
    expect(station.creations()).toBe(0)
  })

  test('v0.7.7 a delayed automatic create cannot overwrite a newly restored legacy mapping', async () => {
    const station = mainStation({ tokens: [{ id: 11, name: 'echoflow-code', key: 'sk-original' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const { token } = await (await prepareMain()).json()
    const original = await legacyMainProvider()
    const providers = new ProviderService()
    await providers.activateProvider(original.id, undefined, 'opus')
    const source = { kind: 'account', endpoint: 'main', userId: '851842', id: token.id }
    const response = await route('/api/echoflow/channel', {
      method: 'POST', body: JSON.stringify({ source, model: 'paid-model', providerId: null }),
    })
    expect(response.status).toBe(409)
    expect(await providers.getProvider(original.id)).toEqual(original)
    expect((await providers.getManagedSettings()).model).toBe('opus')
    expect(station.creations()).toBe(0)
  })

  test.each(['credential', 'token'])('v0.7.7 checks a peer %s change at the owner commit point', async field => {
    const station = mainStation({ tokens: [{ id: 11, name: 'business', key: 'sk-original' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const original = await legacyMainProvider()
    const directory = path.join(temporaryConfigDir, 'echoflow-code')
    const file = path.join(directory, 'echoflow-account.json')
    const write = fs.writeFile
    let replaced = false
    const staged = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await write(...args)
      if (!String(args[0]).startsWith(path.join(directory, 'providers.json.tmp.'))) return
      const data = JSON.parse(await fs.readFile(file, 'utf8'))
      data.accounts.main[field + 'Revision'] = crypto.randomUUID()
      await write(file, JSON.stringify(data))
      replaced = true
    })
    try {
      const response = await prepareMain()
      expect(replaced).toBe(true)
      expect(response.status).toBe(409)
      expect(await new ProviderService().getProvider(original.id)).toEqual(original)
      expect(station.creations()).toBe(0)
    } finally {
      staged.mockRestore()
    }
  })

  test('v0.7.7 matching token IDs and masked tails cannot move a provider to another account', async () => {
    const station = mainStation({ tokens: [{ id: 11, name: 'echoflow-code', key: 'sk-original-1234' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const original = await legacyMainProvider()
    const before = runtimeProviderBinding(original)!
    const nextStation = mainStation({
      userId: 222, tokens: [{ id: 11, name: 'echoflow-code', key: 'sk-replaced-1234' }],
    })
    await signIn({ userId: '222' })
    await echoFlowAccountService.refreshAccount()
    const response = await route('/api/echoflow/select-token', {
      method: 'POST', body: JSON.stringify({ endpoint: 'main', userId: '222', tokenId: '11', providerId: original.id }),
    })
    expect(response.status).toBe(409)
    expect((await prepareMain('222')).status).toBe(200)
    const saved = await new ProviderService().getProvider(original.id)
    expect(saved).toEqual(original)
    expect(runtimeProviderBinding(saved)?.runtimeAccountRevision).not.toBe(before.runtimeAccountRevision)
    expect(nextStation.usageKeys).toEqual(['Bearer sk-replaced-1234'])
    expect(nextStation.creations()).toBe(0)
    expect(station.creations()).toBe(0)
  })

  test.each(['missing', 'masked', 'duplicate', 'disabled'])('v0.7.7 refuses a %s legacy key without issuing a replacement', async state => {
    const station = mainStation({ tokens: [{ id: 11, name: 'business', key: 'sk-original' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const original = await legacyMainProvider()
    const file = path.join(temporaryConfigDir, 'echoflow-code', 'echoflow-account.json')
    const data = JSON.parse(await fs.readFile(file, 'utf8'))
    const tokens = data.accounts.main.tokens
    if (state === 'missing') tokens.length = 0
    if (state === 'masked') delete tokens[0].key
    if (state === 'duplicate') tokens.push({ ...tokens[0], key: 'sk-other' })
    if (state === 'disabled') tokens[0].status = 'disabled'
    await fs.writeFile(file, JSON.stringify(data))
    const response = await prepareMain()
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'token_unavailable' })
    expect(station.creations()).toBe(0)
    expect(station.usageKeys).toEqual([])
    expect(await new ProviderService().getProvider(original.id)).toEqual(original)
  })

  test('v0.7.7 ambiguous legacy bindings require an explicit provider choice', async () => {
    const station = mainStation({ tokens: [{ id: 11, name: 'business', key: 'sk-original' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const first = await legacyMainProvider()
    const second = await legacyMainProvider('11', 'Second mapping')
    const providers = new ProviderService()
    expect((await prepareMain()).status).toBe(409)
    expect((await providers.listProviders()).providers).toEqual([first, second])
    await providers.activateProvider(second.id)
    const receipt = await prepareMain()
    expect((await receipt.json()).providerId).toBe(second.id)
    expect(await providers.getProvider(first.id)).toEqual(first)
    expect(station.creations()).toBe(0)
  })

  test.each(['edit', 'delete', 'new login', 'peer login'])('v0.7.7 rejects a stale paid preparation after %s', async change => {
    const station = mainStation({ tokens: [{ id: 11, name: 'business', key: 'sk-original' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const original = await legacyMainProvider()
    const providers = new ProviderService()
    const previousFetch = globalThis.fetch
    let probes = 0
    globalThis.fetch = offlineFetch(async (input, init) => {
      if (String(input).endsWith('/api/usage/token/')) {
        probes++
        if (change === 'edit') await providers.updateProvider(original.id, { notes: 'concurrent' })
        if (change === 'delete') await providers.deleteProvider(original.id)
        if (change === 'new login') await signIn()
        if (change === 'peer login') {
          const file = path.join(temporaryConfigDir, 'echoflow-code', 'echoflow-account.json')
          const data = JSON.parse(await fs.readFile(file, 'utf8'))
          data.accounts.main.credentialRevision = crypto.randomUUID()
          await fs.writeFile(file, JSON.stringify(data))
        }
      }
      return previousFetch(input, init)
    })
    expect((await prepareMain()).ok).toBe(false)
    expect(probes).toBe(1)
    expect(station.creations()).toBe(0)
    const expected = change === 'edit' ? { ...original, notes: 'concurrent' } : original
    expect((await providers.listProviders()).providers).toEqual(change === 'delete' ? [] : [expected])
  })

  test.each(['echoflow-code', 'business'])('v0.7.7 paid preparation reuses the bound %s key without selecting a new default', async name => {
    const station = mainStation({ tokens: [{ id: 11, name, key: 'sk-original' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const original = await legacyMainProvider()
    const providers = new ProviderService()
    await providers.activateProvider(original.id, undefined, 'opus')
    const settings = await providers.getManagedSettings()
    expect(settings.model).toBe('opus')
    const response = await prepareMain()
    expect(response.status).toBe(200)
    expect(await response.clone().text()).not.toContain('sk-original')
    const receipt = await response.json()
    expect(receipt.token.id).toBe('11')
    expect(station.creations()).toBe(0)
    const saved = await providers.getProvider(original.id)
    expect(receipt).toMatchObject({ providerId: saved.id, editRevision: providerEditRevision(saved) })
    const source = original.credentialSource
    if (source?.kind !== 'echoflow-token' || source.endpoint !== 'main') throw new Error('Expected a legacy main key')
    expect(saved).toEqual({
      ...original, credentialSource: { ...source, accountId: '851842' },
    })
    expect(await providers.getManagedSettings()).toEqual(settings)
    expect((await providers.listProviders()).activeId).toBe(original.id)
    expect((await prepareMain()).status).toBe(200)
    expect((await providers.listProviders()).providers).toEqual([saved])
    expect(station.creations()).toBe(0)
  })

  test('v0.7.7 keeps the private session revision when the same main key gains its verified owner', async () => {
    mainStation({ tokens: [{ id: 11, name: 'business', key: 'sk-original' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const original = await legacyMainProvider()
    const before = runtimeProviderBinding(original)!
    const result = await route('/api/echoflow/select-token', {
      method: 'POST',
      body: JSON.stringify({ endpoint: 'main', userId: '851842', tokenId: '11', providerId: original.id }),
    })
    expect(result.status).toBe(200)
    const saved = await new ProviderService().getProvider(original.id)
    const source = saved.credentialSource
    if (source?.kind !== 'echoflow-token') throw new Error('Expected the account key')
    expect(source.accountId).toBe('851842')
    expect(runtimeProviderBinding(saved)?.runtimeAccountRevision).toBe(before.runtimeAccountRevision)
    expect(runtimeProviderBinding(saved)?.providerBinding).toBe(before.providerBinding)
    expect(providerEditRevision(saved)).not.toBe(providerEditRevision(original))
    for (const changed of [
      { ...saved, apiKey: 'sk-rotated' },
      { ...saved, credentialSource: { ...source, accountId: 'other' } },
      { ...saved, credentialSource: { ...source, tokenId: '12' } },
      { ...saved, credentialSource: { ...source, keyRevision: crypto.randomUUID() } },
      { ...saved, credentialSource: { ...source, endpoint: 'dedicated' as const } },
    ]) {
      expect(runtimeProviderBinding(changed)?.runtimeAccountRevision).not.toBe(before.runtimeAccountRevision)
    }
    expect(await result.text()).not.toContain(before.runtimeAccountRevision)
  })

  test.each(['free', 'paid'] as const)('a late %s catalog cannot recreate its deleted provider', async kind => {
    const station = mainStation({ tokens: [{ id: 11, name: deviceTokenName(), key: 'sk-fixture' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const service = new ProviderService()
    const configure = (target?: { providerId: string; expectedRevision: string }) => kind === 'free'
      ? enableFree({ tokenId: '11', ...target })
      : route('/api/echoflow/channel', {
          method: 'POST', body: JSON.stringify({
            source: { kind: 'account', endpoint: 'main', userId: '851842', id: '11' },
            model: 'paid-model', ...target,
          }),
        })
    expect((await configure()).ok).toBe(true)
    const provider = (await service.listProviders()).providers[0]!
    const target = { providerId: provider.id, expectedRevision: providerEditRevision(provider) }
    const previousFetch = globalThis.fetch
    const waitPath = kind === 'free' ? '/api/desktop-config/model-delivery' : '/v1/models'
    let deleted = false
    globalThis.fetch = offlineFetch(async (input, init) => {
      const result = await previousFetch(input, init)
      if (String(input).endsWith(waitPath) && !deleted) {
        deleted = true
        await service.deleteProvider(provider.id)
      }
      return result
    })
    const stale = await configure(target)
    expect(deleted).toBe(true)
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ error: 'CONFLICT' })
    expect((await service.listProviders()).providers).toEqual([])
    expect(station.creations()).toBe(0)
  })

  test('a stale allowance refresh never reads quota or a model catalog for the replacement account', async () => {
    const station = mainStation()
    await signIn()
    const stale = await route('/api/echoflow/free-tier?refresh=1&userId=previous')
    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual({ error: 'grant_changed' })
    expect(station.calls.some(call => call.includes('attest') || call.includes('free-tier') || call.includes('delivery'))).toBe(false)
    expect((await route('/api/echoflow/free-tier?userId=851842')).ok).toBe(true)
    expect(station.creations()).toBe(0)
  })

  test('two dialogs that both started without a Key mapping cannot overwrite one another', async () => {
    const station = mainStation({ tokens: [{ id: 11, name: 'shared', key: 'sk-fixture' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const source = { kind: 'account', endpoint: 'main', userId: '851842', id: '11' }
    const save = () => route('/api/echoflow/channel', {
      method: 'POST', body: JSON.stringify({ source, model: 'paid-model', providerId: null }),
    })
    expect((await save()).status).toBe(200)
    const stale = await save()
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ error: 'CONFLICT' })
    expect((await new ProviderService().listProviders()).providers).toHaveLength(1)
    expect(station.creations()).toBe(0)
  })

  test.each([true, false])('recovers a saved billing key only after checking its owner (match=%s)', async match => {
    const token = { id: 11, name: deviceTokenName(), key: 'sk-billingExistingKey1234' }
    const station = mainStation({ tokens: [token] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const saved = await route('/api/echoflow/channel', {
      method: 'POST', body: JSON.stringify({
        source: { kind: 'account', endpoint: 'main', userId: '851842', id: '11' }, model: 'paid-model',
      }),
    })
    expect(saved.ok).toBe(true)
    const original = token.key
    await echoFlowAccountService.disconnectAccount()
    token.key = 'sk-****1234'
    await signIn({ cookie: 'session=again' })
    await echoFlowAccountService.refreshAccount()
    const previousFetch = globalThis.fetch
    let checked = 0
    globalThis.fetch = offlineFetch(async (input, init) => {
      if (String(input).endsWith('/api/token/search')) {
        checked++
        expect(new Headers(init?.headers).get('x-token-search')).toBe(original)
        return Response.json({ success: true, data: [{ id: match ? 11 : 99, name: token.name, key_tail: '1234' }] })
      }
      return previousFetch(input, init)
    })
    const prepared = await prepareMain()
    expect(station.creations()).toBe(0)
    expect(checked).toBe(1)
    expect(prepared.ok).toBe(match)
    expect(await prepared.clone().text()).not.toContain(original)
    if (match) expect(await prepared.json()).toMatchObject({ token: { id: '11', hasKey: true } })
    const account = await echoFlowAccountService.getAccount()
    expect(account?.tokens?.find(item => item.id === '11')?.hasKey).toBe(match)
    expect((await new ProviderService().listProviders()).providers).toHaveLength(1)
  })

  test('a pinned key missing from one refresh can recover by ID without signing a replacement', async () => {
    const station = mainStation({ tokens: [{ id: 11, name: 'work', key: 'sk-original' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    expect((await enableFree({ tokenId: '11' })).status).toBe(201)
    station.tokens.length = 0
    await echoFlowAccountService.refreshAccount()
    expect((await enableFree()).ok).toBe(false)
    station.tokens.push({ id: 11, name: 'work', key: 'sk-****inal' })
    const status = await route('/api/echoflow/free-tier?refresh=1')
    expect((await status.json()).status).toMatchObject({ ready: false, canPrepare: true })
    expect((await (await enableFree()).json()).provider.credentialSource.tokenId).toBe('11')
    expect(station.catalogKeys).toEqual(['Bearer sk-original', 'Bearer sk-original'])
    expect(station.creations()).toBe(0)
  })

  test.each(['baseUrl', 'presetId'] as const)('boundMainToken ignores a historical custom %s for both funding sources', async field => {
    const station = mainStation({ tokens: [
      { id: 11, name: 'custom', key: 'sk-manual' },
      { id: 12, name: deviceTokenName(), key: 'sk-application' },
    ] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const source = { kind: 'account', endpoint: 'main', userId: '851842', id: '11' }
    const paid = await route('/api/echoflow/channel', {
      method: 'POST', body: JSON.stringify({ source, model: 'paid-model' }),
    })
    expect(paid.status).toBe(200)
    expect((await enableFree({ tokenId: '11' })).status).toBe(201)
    const file = path.join(temporaryConfigDir, 'echoflow-code', 'providers.json')
    const historical = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(historical.providers).toHaveLength(2)
    for (const provider of historical.providers) {
      provider[field] = field === 'baseUrl' ? 'https://custom.invalid' : 'custom'
    }
    await fs.writeFile(file, JSON.stringify(historical))
    station.catalogKeys.length = 0
    expect((await (await prepareMain()).json()).token.id).toBe('12')
    expect((await (await route('/api/echoflow/free-tier?refresh=1')).json()).status.ready).toBe(true)
    expect((await (await enableFree()).json()).provider.credentialSource.tokenId).toBe('12')
    expect(station.catalogKeys).toEqual(['Bearer sk-application', 'Bearer sk-application'])
    expect(station.creations()).toBe(0)
  })

  test('free and paid setup each preserve only their own manually selected token', async () => {
    const station = mainStation({ tokens: [
      { id: 11, name: 'billing', key: 'sk-billing' },
      { id: 12, name: 'free', key: 'sk-welfare' },
      { id: 13, name: deviceTokenName(), key: 'sk-application' },
    ] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const source = { kind: 'account', endpoint: 'main', userId: '851842', id: '11' }
    const paid = await route('/api/echoflow/channel', {
      method: 'POST', body: JSON.stringify({ source, model: 'paid-model' }),
    })
    expect(paid.status).toBe(200)
    expect((await (await enableFree()).json()).provider.credentialSource.tokenId).toBe('13')
    const manual = (await (await enableFree({ tokenId: '12' })).json()).provider
    expect(manual.credentialSource.tokenId).toBe('12')
    // Saving a second configuration does not activate it. With no active
    // binding of this kind, the default remains the local application key.
    expect((await (await enableFree()).json()).provider.credentialSource.tokenId).toBe('13')
    await new ProviderService().activateProvider(manual.id)
    expect((await (await prepareMain()).json()).token.id).toBe('11')
    expect((await (await enableFree()).json()).provider.credentialSource.tokenId).toBe('12')
    expect(station.catalogKeys).toEqual(['Bearer sk-application', 'Bearer sk-welfare', 'Bearer sk-application', 'Bearer sk-welfare'])
    expect(station.creations()).toBe(0)
  })

  test.each(['business', 'echoflow-desktop-foreign'])('an unbound %s key stays out of status and legacy free setup', async name => {
    const station = mainStation({ tokens: [{ id: 11, name, key: 'sk-private' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const status = await route('/api/echoflow/free-tier?refresh=1')
    expect((await status.json()).status).toMatchObject({ enabled: true, ready: false, canPrepare: true })
    expect(station.catalogKeys).toEqual([])
    expect(station.creations()).toBe(0)
    const setup = await route('/api/echoflow/free-provider', { method: 'POST', body: '{}' })
    expect(setup.status).toBe(201)
    expect((await setup.json()).provider.credentialSource.tokenId).toBe('30')
    expect(station.catalogKeys).toEqual(['Bearer sk-app-once'])
    expect(station.creations()).toBe(1)
    expect((await echoFlowAccountService.selectAccountToken('main', '11')).key).toBe('sk-private')
  })

  test('the paid preparation receipt opens and saves a main channel without touching welfare or business keys', async () => {
    const station = mainStation({ tokens: [{ id: 11, name: 'user-business', key: 'sk-private' }] })
    await signIn()
    const { token } = await (await prepareMain()).json()
    expect(token.id).toBe('30')
    const source = { kind: 'account', endpoint: 'main', userId: '851842', id: token.id }
    const catalog = await route('/api/echoflow/channel', { method: 'POST', body: JSON.stringify({ source }) })
    const { models, group } = await catalog.json()
    expect(models).toContainEqual(expect.objectContaining({ id: 'paid-model', protocol: 'openai_chat' }))
    const saved = await route('/api/echoflow/channel', {
      method: 'POST', body: JSON.stringify({ source, group, model: models[0].id }),
    })
    expect(saved.status).toBe(200)
    const stored = await new ProviderService().getProvider((await saved.json()).id)
    expect(stored.name).toBe('EchoFlow SiHub 主站计费')
    expect(stored.credentialSource).toMatchObject({
      kind: 'echoflow-token', accountId: '851842', tokenId: token.id, tokenName: token.name, endpoint: 'main',
    })
    expect(station.paidKeys).toEqual(['Bearer sk-app-once', 'Bearer sk-app-once'])
    expect(station.creations()).toBe(1)
    expect(station.calls.some(call => call.includes('attest') || call.includes('free-tier'))).toBe(false)
  })

  test.each([
    [deviceTokenName(), 'EchoFlow SiHub 主站计费'],
    [`${deviceTokenName()}-abc123`, 'EchoFlow SiHub 主站计费'],
    ['agentmates', 'EchoFlow SiHub 主站计费'],
    ['echoflow-code', 'EchoFlow SiHub 主站计费'],
    ['研发账号', 'EchoFlow · 研发账号'],
    ['agentmates-work', 'EchoFlow · agentmates-work'],
    [`${deviceTokenName()}-manual`, `EchoFlow · ${deviceTokenName()}-manual`],
  ])('new paid channel names preserve the original token name for %s', async (name, expected) => {
    mainStation({ tokens: [{ id: 11, name, key: 'sk-paid' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const source = { kind: 'account', endpoint: 'main', userId: '851842', id: '11' }
    const result = await route('/api/echoflow/channel', {
      method: 'POST', body: JSON.stringify({ source, model: 'paid-model' }),
    })
    expect(result.status).toBe(200)
    const saved = await new ProviderService().getProvider((await result.json()).id)
    expect(saved.name).toBe(expected)
    expect(saved.credentialSource).toMatchObject({ tokenId: '11', tokenName: name })
    expect((await echoFlowAccountService.getAccount())?.tokens?.[0]?.name).toBe(name)
  })

  test.each([
    { name: '团队专属名称', userId: '851842' },
    { name: 'EchoFlow · echoflow-code', userId: undefined },
  ])('resaving a paid channel keeps the existing provider named $name', async ({ name, userId }) => {
    mainStation({ tokens: [{ id: 11, name: 'echoflow-code', key: 'sk-paid' }] })
    await signIn()
    await echoFlowAccountService.refreshAccount()
    const created = await route('/api/echoflow/provider', {
      method: 'POST',
      body: JSON.stringify({
        endpoint: 'main', userId, tokenId: '11', name,
        baseUrl: 'https://api.echoflowai.cc', apiFormat: 'openai_chat',
        models: { main: 'old-model', haiku: 'old-model', sonnet: 'old-model', opus: 'old-model' },
      }),
    })
    expect(created.status).toBe(201)
    const { provider } = await created.json()
    const source = { kind: 'account', endpoint: 'main', userId: '851842', id: '11' }
    const result = await route('/api/echoflow/channel', {
      method: 'POST', body: JSON.stringify({ source, model: 'paid-model' }),
    })
    expect(result.status).toBe(200)
    expect((await result.json()).id).toBe(provider.id)
    const { providers } = await new ProviderService().listProviders()
    expect(providers).toHaveLength(1)
    expect(providers[0]).toMatchObject({
      name, models: { main: 'paid-model' }, credentialSource: { tokenId: '11', tokenName: 'echoflow-code' },
    })
  })

  test('a dedicated personal key named agentmates keeps the dedicated channel name', async () => {
    const key = await echoFlowAccountService.updatePersonalKey({ name: 'agentmates', key: 'sk-dedicated' })
    globalThis.fetch = offlineFetch(async () => Response.json({ data: [{ id: 'dedicated-model', protocol: 'openai_chat' }] }))
    const source = { kind: 'personal', id: key.id }
    const result = await route('/api/echoflow/channel', {
      method: 'POST', body: JSON.stringify({ source, model: 'dedicated-model' }),
    })
    expect(result.status).toBe(200)
    const saved = await new ProviderService().getProvider((await result.json()).id)
    expect(saved.name).toBe('EchoFlow SiHub · agentmates')
  })

  test('inactive applications, exhausted keys and malformed lists never trigger a replacement', async () => {
    const lists = [
      [{ id: 11, name: deviceTokenName(), key: 'sk-revoked', status: 2 }],
      [{ id: 11, name: 'echoflow-code', remain_quota: 0, unlimited_quota: false }],
      { items: [null] },
      { items: [], total: 3 },
    ]
    for (const data of lists) {
      const station = mainStation({ list: () => Response.json({ success: true, data }) })
      await signIn()
      expect((await enableFree()).ok).toBe(false)
      expect(station.creations()).toBe(0)
      await echoFlowAccountService.disconnectAccount()
    }
  })

  test('a cancelled preparation stops before the write even when listing has already begun', async () => {
    const started = Promise.withResolvers<void>()
    const listed = Promise.withResolvers<Response>()
    const station = mainStation({ list: () => {
      started.resolve()
      return listed.promise
    } })
    await signIn()
    const cancel = new AbortController()
    const pending = route('/api/echoflow/prepare-main-token', {
      method: 'POST', body: JSON.stringify({ userId: '851842' }), signal: cancel.signal,
    })
    await started.promise
    cancel.abort()
    listed.resolve(Response.json({ success: true, data: [] }))
    expect((await pending).ok).toBe(false)
    expect(station.creations()).toBe(0)
  })

  test('a newer allowance failure supersedes a cached ready badge without creating another key', async () => {
    let remaining = 4
    const station = mainStation({
      tokens: [{ id: 18, name: deviceTokenName(), key: 'sk-one' }],
      status: () => Response.json({ success: true, data: { enabled: true, remaining_today: remaining } }),
    })
    await signIn()
    await echoFlowAccountService.refreshAccount('main')
    expect((await (await route('/api/echoflow/free-tier')).json()).status.ready).toBe(true)
    remaining = 0
    expect((await enableFree()).status).toBe(429)
    const after = await (await route('/api/echoflow/free-tier')).json()
    expect(after.status).toMatchObject({ ready: false, reason: 'quota_exhausted', remainingToday: 0 })
    expect(station.creations()).toBe(0)
  })

  test('the paid and free setup routes share one main-station key and only return its summary', async () => {
    const issued = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    const station = mainStation({ create: name => {
      station.tokens.push({ id: 30, name, status: 1 })
      started.resolve()
      return issued.promise
    } })
    await signIn()
    const paid = prepareMain()
    await started.promise
    const free = enableFree()
    issued.resolve(Response.json({ success: true, data: { id: 30, key: 'sk-common-secret' } }))
    const summary = await paid
    expect(summary.status).toBe(200)
    expect(summary.headers.get('cache-control')).toBe('no-store')
    const { token } = await summary.json()
    expect(token).toMatchObject({ id: '30', name: deviceTokenName(), hasKey: true, keyPreview: 'sk-****cret' })
    expect(token).not.toHaveProperty('key')
    expect(JSON.stringify(token)).not.toContain('sk-common-secret')
    const result = await free
    expect(result.status).toBe(201)
    expect((await result.json()).provider.credentialSource.tokenId).toBe(token.id)
    expect((await (await prepareMain()).json()).token.id).toBe(token.id)
    expect(station.creations()).toBe(1)
  })

  test('returns the upstream wait time for a rate limited free setup without creating a Key', async () => {
    const station = mainStation({
      status: () => new Response(null, {
        status: 429, headers: { 'retry-after': '60', 'retry-after-ms': '60000', 'x-private': 'private' },
      }),
    })
    await signIn()
    const result = await enableFree()
    expect(result.status).toBe(429)
    expect(await result.json()).toEqual({ error: 'rate_limited' })
    expect(result.headers.get('retry-after')).toBe('60')
    expect(result.headers.get('retry-after-ms')).toBe('60000')
    expect(result.headers.has('x-private')).toBe(false)
    expect(station.creations()).toBe(0)
  })

  test('prepare-main-token needs the live local main account, independently of welfare eligibility', async () => {
    const station = mainStation({ status: () => new Response(null, { status: 429 }) })
    const url = new URL('http://localhost/api/echoflow/prepare-main-token')
    const remote = await handleEchoFlowApi(new Request(url, {
      method: 'POST', body: JSON.stringify({ userId: '851842' }),
    }), url, ['api', 'echoflow', 'prepare-main-token'], { remoteBrowser: true })
    expect(remote.status).toBe(403)
    expect((await prepareMain()).status).toBe(400)
    expect(station.calls).toEqual([])
    await signIn()
    for (const body of [{}, { userId: '851842', endpoint: 'dedicated' }, { userId: '' }]) {
      const bad = await route(url.pathname, { method: 'POST', body: JSON.stringify(body) })
      expect(bad.status).toBe(400)
    }
    expect((await prepareMain('42')).status).toBe(400)
    expect((await enableFree({ userId: '42' })).status).toBe(400)
    expect(station.creations()).toBe(0)
    expect((await prepareMain()).status).toBe(200)
    expect(station.creations()).toBe(1)
    expect(station.calls.some(call => call.includes('attest') || call.includes('free-tier'))).toBe(false)
    expect((await new ProviderService().listProviders()).providers).toEqual([])
  })

  test('an explicit free token takes precedence over an existing provider and cannot fall back', async () => {
    const station = mainStation({ tokens: [
      { id: 11, name: 'work', key: 'sk-work' },
      { id: 12, name: deviceTokenName(), key: 'sk-device' },
      { id: 13, name: 'masked', key: 'sk-****0000' },
      { id: 14, name: 'disabled', key: 'sk-disabled', status: 2 },
      { id: 15, name: 'exhausted', key: 'sk-limit', remain_quota: 0, unlimited_quota: false },
    ] })
    await signIn()
    await echoFlowAccountService.refreshAccount('main')
    const first = await enableFree({ tokenId: '11' })
    expect(first.status).toBe(201)
    expect((await (await enableFree()).json()).provider.credentialSource.tokenId).toBe('11')
    const next = await enableFree({ tokenId: '12' })
    expect((await next.json()).provider.credentialSource.tokenId).toBe('12')
    for (const tokenId of ['13', '14', '15', 'gone']) {
      const failed = await enableFree({ tokenId })
      expect(failed.status).toBe(400)
      expect(await failed.json()).toMatchObject({ error: 'token_unavailable' })
    }
    expect(station.creations()).toBe(0)
    expect(station.catalogKeys).toEqual(['Bearer sk-work', 'Bearer sk-work', 'Bearer sk-device'])
  })

  test('a previous application provider with a masked key can be repaired after signing in again', async () => {
    const old = { id: 11, name: deviceTokenName(), key: 'sk-device' }
    const station = mainStation({ tokens: [old] })
    await signIn()
    await echoFlowAccountService.refreshAccount('main')
    expect((await enableFree()).status).toBe(201)
    await echoFlowAccountService.disconnectAccount()
    old.key = 'sk-****vice'
    await signIn()
    await echoFlowAccountService.refreshAccount('main')
    expect((await enableFree({ tokenId: '11' })).status).toBe(400)
    expect(station.creations()).toBe(0)
    const status = await (await route('/api/echoflow/free-tier')).json()
    expect(status.status).toMatchObject({ ready: false, enabled: true, canPrepare: true })
    const restored = await enableFree()
    expect(restored.status).toBe(201)
    expect((await restored.json()).provider.credentialSource.tokenId).toBe('30')
    expect(station.creations()).toBe(1)
    const account = await echoFlowAccountService.getAccount()
    expect(account?.tokens?.find(token => token.id === '11')?.hasKey).toBe(false)
    const fresh = account?.tokens?.find(token => token.id === '30')
    expect(fresh?.name).not.toBe(old.name)
    expect(Buffer.byteLength(fresh!.name)).toBeLessThanOrEqual(30)
  })

  test('a key-only receipt waits for a stable gateway ID and survives more than one delayed list', async () => {
    const station = mainStation({ create: () => Response.json({ success: true, data: 'sk-key-once' }) })
    await signIn()
    const first = await enableFree()
    expect(first.status).toBe(502)
    expect(await first.json()).toMatchObject({ error: 'token_list_failed' })
    expect((await new ProviderService().listProviders()).providers).toEqual([])
    expect((await prepareMain()).status).toBe(502)
    station.tokens.push({ id: 19, name: deviceTokenName(), key: 'sk-****once' })
    const status = await route('/api/echoflow/free-tier?refresh=1')
    expect((await status.json()).status).toMatchObject({ ready: false, canPrepare: true })
    expect(station.creations()).toBe(1)
    const confirmed = await enableFree()
    expect(confirmed.status).toBe(201)
    expect((await confirmed.json()).provider.credentialSource.tokenId).toBe('19')
    expect(station.catalogKeys).toEqual(['Bearer sk-key-once'])
    expect(station.creations()).toBe(1)
  })

  test('an overlapping setup cannot retry a confirmed refusal until a later click', async () => {
    const response = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    const station = mainStation({ create: () => {
      started.resolve()
      return response.promise
    } })
    await signIn()
    const first = enableFree()
    await started.promise
    const parallel = prepareMain()
    response.resolve(Response.json({ success: false, message: 'refused' }, { status: 400 }))
    expect((await first).ok).toBe(false)
    expect((await parallel).ok).toBe(false)
    expect(station.creations()).toBe(1)
  })

  test('a catalog outage preserves quota and the new key, retrying only delivery', async () => {
    let failed = true
    const station = mainStation({
      delivery: () => failed
        ? Response.json({ message: 'sk-app-once' }, { status: 503 })
        : Response.json({ success: true, data: { free_models: ['fixture'] } }),
    })
    await signIn()
    const first = await enableFree()
    expect(first.status).toBe(502)
    expect(await first.json()).toEqual({ error: 'catalog_failed' })
    const summary = await (await route('/api/echoflow/free-tier')).json()
    expect(summary.status).toMatchObject({
      enabled: true, ready: false, canPrepare: false, remainingToday: 8, reason: 'catalog_failed',
    })
    failed = false
    expect((await enableFree()).status).toBe(201)
    expect((await (await route('/api/echoflow/free-tier')).json()).status.ready).toBe(true)
    expect(station.creations()).toBe(1)
  })

  test('masked history keeps quota visible but needs explicit setup before becoming ready', async () => {
    const station = mainStation({ tokens: [{ id: 11, name: 'echoflow-code', key: 'sk-****1234', status: 1 }] })
    expect((await signIn()).ok).toBe(true)
    await echoFlowAccountService.refreshAccount('main')
    const summary = await (await route('/api/echoflow/free-tier?refresh=1')).json()
    expect(station.creations()).toBe(0)
    expect(summary.status).toMatchObject({
      enabled: true, ready: false, canPrepare: true, reason: 'token_unavailable',
      remainingToday: 8, freeModels: ['fixture'],
    })
    expect(await echoFlowMainFreeService.hasLocalCredential('851842', '11')).toBe(false)
    const result = await enableFree()
    expect(result.status).toBe(201)
    const payload = await result.json()
    expect(payload.provider.credentialSource).toMatchObject({ accountId: '851842', tokenId: '30' })
    expect(JSON.stringify(payload)).not.toContain('sk-app-once')
    expect(station.catalogKeys).toEqual(['Bearer sk-app-once'])
    expect(await echoFlowMainFreeService.hasLocalCredential('851842', '30')).toBe(true)
    expect(await echoFlowMainFreeService.hasLocalCredential('851842', '11')).toBe(false)
    expect((await (await route('/api/echoflow/free-tier')).json()).status).toMatchObject({ ready: true, enabled: true })
    expect(station.creations()).toBe(1)
    expect(station.tokens[0]).toMatchObject({ id: 11, name: 'echoflow-code' })
  })

  test('an explicit click replaces only the missing application key when the list contains masks', async () => {
    const station = mainStation({ tokens: [
      { id: 11, name: 'user-work', key: 'sk-manual', status: 1 },
      { id: 12, name: 'agentmates', key: 'sk-****1234', status: 1 },
    ] })
    await signIn()
    await echoFlowAccountService.refreshAccount('main')
    const result = await enableFree()
    expect(result.status).toBe(201)
    expect(station.creations()).toBe(1)
    expect(station.catalogKeys).toEqual(['Bearer sk-app-once'])
    expect(station.calls.some(call => call.startsWith('DELETE') || call.includes('reset_key'))).toBe(false)
    expect(await echoFlowAccountService.selectAccountToken('main', '11')).toMatchObject({ key: 'sk-manual' })
  })

  test('a missing or delayed local list is read before issuing another device token', async () => {
    const station = mainStation({ tokens: [
      { id: 11, name: 'business', key: 'sk-business' },
      { id: 12, name: deviceTokenName(), key: 'sk-device' },
    ] })
    await signIn()
    expect((await echoFlowAccountService.getAccount())?.tokens).toBeUndefined()
    const result = await enableFree()
    expect(result.status).toBe(201)
    expect(station.creations()).toBe(0)
    expect(station.catalogKeys).toEqual(['Bearer sk-device'])
  })

  test('a failed initial list never authorizes creation, including on explicit retry', async () => {
    const station = mainStation({ list: () => new Response(null, { status: 502 }) })
    await signIn()
    const result = await enableFree()
    expect(station.creations()).toBe(0)
    expect(await result.json()).toMatchObject({ error: 'token_list_failed' })
    expect((await (await route('/api/echoflow/free-tier')).json()).status).toMatchObject({
      enabled: true, ready: false, canPrepare: false, reason: 'token_list_failed',
    })
    expect((await prepareMain()).status).toBe(502)
    expect(station.creations()).toBe(0)
  })

  test.each([
    ['free_not_enabled', () => Response.json({ success: true, data: { enabled: false } })],
    ['quota_exhausted', () => Response.json({ success: true, data: { enabled: true, remaining_today: 0 } })],
    ['quota_exhausted', () => Response.json({ success: true, data: { enabled: true, used_today: 5, per_user_daily_requests: 5 } })],
    ['rate_limited', () => new Response(null, { status: 429 })],
    ['status_failed', () => new Response(null, { status: 503 })],
    ['status_failed', () => Response.json({ success: true, data: {} })],
  ] as const)('a fresh %s blocks setup before creation (case %#)', async (reason, status) => {
    const station = mainStation({ status })
    await signIn()
    const response = await enableFree()
    expect(station.creations()).toBe(0)
    expect(await response.json()).toMatchObject({ error: reason })
    const summary = (await (await route('/api/echoflow/free-tier')).json()).status
    expect(summary).toMatchObject({ ready: false, canPrepare: false, reason })
    if (reason === 'quota_exhausted') expect(summary.enabled).toBe(true)
  })
})

describe('EchoFlow account routes', () => {
  test.each(['PUT', 'DELETE'])('a stale %s cannot refresh or revoke the new main account', async method => {
    const calls = stubSite({ userId: 42 })
    await signIn({ userId: '42', cookie: 'session=current' })
    await route('/api/echoflow/free-tier')
    const version = echoFlowAccountService.accountVersion('main').signal
    calls.length = 0
    const response = await route('/api/echoflow/account', {
      method, body: JSON.stringify({ userId: '851842' }),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'grant_changed' })
    expect(calls).toHaveLength(0)
    expect(version.aborted).toBe(false)
    expect(await echoFlowAccountService.getAccount()).toMatchObject({ userId: '42', live: true })
    expect(await echoFlowMainFreeService.hasLocalCredential('42')).toBe(true)
  })

  test.each(['PUT', 'DELETE'])('a %s body delayed across a login cannot use the new session for the same user', async method => {
    const calls = stubSite()
    await signIn()
    const url = new URL('http://localhost/api/echoflow/account')
    const req = new Request(url, { method, body: '{}' })
    const body = Promise.withResolvers<unknown>()
    req.json = () => body.promise
    const action = handleEchoFlowApi(req, url, ['api', 'echoflow', 'account'])
    await signIn({ cookie: 'session=replaced' })
    calls.length = 0
    body.resolve({ endpoint: 'main', userId: '851842' })
    const response = await action
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'grant_changed' })
    expect(calls).toHaveLength(0)
    expect(echoFlowAccountService.liveSessionCredential()?.cookie).toBe('session=replaced')
  })

  test('a scoped DELETE detects replacement while revoking the old device and retains the new session', async () => {
    const site = {
      userId: 851842,
      revoke: async () => {
        site.userId = 42
        await signIn({ userId: '42', cookie: 'session=replacement' })
        return Response.json({ success: true })
      },
    }
    stubSite(site)
    await signIn()
    await route('/api/echoflow/free-tier')
    const response = await route('/api/echoflow/account', {
      method: 'DELETE', body: JSON.stringify({ userId: '851842' }),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'grant_changed' })
    expect(await echoFlowAccountService.getAccount()).toMatchObject({ userId: '42', live: true })
  })

  test('a scoped refresh and disconnect work for the current account, including an expired session', async () => {
    const site = { selfStatus: 200 }
    stubSite(site)
    await signIn()
    const body = JSON.stringify({ endpoint: 'main', userId: '851842' })
    expect((await route('/api/echoflow/account', { method: 'PUT', body })).status).toBe(200)
    site.selfStatus = 401
    const rejected = await route('/api/echoflow/account', { method: 'PUT', body })
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toMatchObject({ error: 'token_invalid' })
    expect((await route('/api/echoflow/account', { method: 'DELETE', body })).status).toBe(200)
    expect(await echoFlowAccountService.getAccount()).toBeNull()
  })

  test.each(['PUT', 'DELETE'])('a malformed %s owner cannot default to the main account', async method => {
    const calls = stubSite()
    await signIn()
    calls.length = 0
    for (const body of ['{"userId":""}', '{"userId":null}', '{"userId":']) {
      const result = await route('/api/echoflow/account', { method, body })
      expect(result.status).toBe(400)
      expect(await result.json()).toEqual({ error: 'invalid_request' })
    }
    expect(calls).toHaveLength(0)
    expect(await echoFlowAccountService.getAccount()).toMatchObject({ userId: '851842', live: true })
  })

  test.each([
    [42, 200],
    [851842, 200],
    [42, 401],
  ] as const)('a delayed DELETE returning for a replacement login %i with response %i cannot sign it out', async (userId, status) => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<Response>()
    const site = {
      userId: 851842,
      revoke: () => {
        started.resolve()
        return release.promise
      },
    }
    stubSite(site)
    expect((await signIn()).ok).toBe(true)
    expect((await route('/api/echoflow/free-tier')).ok).toBe(true)
    const pending = route('/api/echoflow/account', { method: 'DELETE' })
    await started.promise
    try {
      site.userId = userId
      expect((await signIn({ userId: String(userId), cookie: 'session=new' })).ok).toBe(true)
      expect((await route('/api/echoflow/free-tier?refresh=1')).ok).toBe(true)
    } finally {
      release.resolve(Response.json({ success: status === 200, message: 'invalid session' }, { status }))
    }
    expect((await pending).ok).toBe(true)
    expect(await (await route('/api/echoflow')).json()).toMatchObject({ account: { userId: String(userId), live: true } })
    expect(await echoFlowMainFreeService.hasLocalCredential(String(userId))).toBe(true)
  })

  test.each(['absent', 'rejected', 'revoke rejected'])('DELETE clears local account state when %s', async mode => {
    const site = {
      selfStatus: 200,
      revoke: async () => Response.json({ success: false, message: 'invalid session' }, { status: 401 }),
    }
    stubSite(site)
    if (mode !== 'absent') {
      expect((await signIn()).ok).toBe(true)
      await route('/api/echoflow/free-tier')
    }
    if (mode === 'rejected') {
      site.selfStatus = 401
      expect((await route('/api/echoflow/account', { method: 'PUT', body: '{}' })).ok).toBe(false)
      expect(await echoFlowAccountService.getAccount()).toMatchObject({ live: false })
    }
    expect((await route('/api/echoflow/account', { method: 'DELETE' })).ok).toBe(true)
    expect(await echoFlowAccountService.getAccount()).toBeNull()
    expect(await echoFlowMainFreeService.hasLocalCredential()).toBe(false)
  })

  test('exposes the free-tier allowance and creates a provider without persisting a call key in providers.json', async () => {
    stubSite()
    expect((await signIn()).status).toBe(200)
    await route('/api/echoflow/create-token', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'main' }),
    })

    const statusResponse = await route('/api/echoflow/free-tier')
    expect(statusResponse.status).toBe(200)
    expect(await statusResponse.json()).toMatchObject({ status: { enabled: true, freeModels: ['main-free-model', 'second-free-model'], remainingToday: 95 } })

    const providerResponse = await route('/api/echoflow/free-provider', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'second-free-model' }),
    })
    expect(providerResponse.status).toBe(201)
    const payload = await providerResponse.json() as { provider: { credentialSource: { kind: string; freeModels: string[] }; models: { main: string }; apiKey: string } }
    expect(payload.provider).toMatchObject({
      credentialSource: { kind: 'echoflow-main-free', freeModels: ['main-free-model', 'second-free-model'] },
      models: { main: 'second-free-model' },
      apiKey: '',
    })
    const providerFile = path.join(temporaryConfigDir, 'echoflow-code', 'providers.json')
    expect(await fs.readFile(providerFile, 'utf8')).not.toContain('sk-created')
  })

  test('a free catalog prepared under a previous login cannot commit after same-account sign-in', async () => {
    stubSite()
    await signIn()
    await route('/api/echoflow/create-token', { method: 'POST', body: '{}' })
    const prepare = echoFlowMainFreeService.prepareProvider.bind(echoFlowMainFreeService)
    const delayed = spyOn(echoFlowMainFreeService, 'prepareProvider').mockImplementationOnce(async (input, signal) => {
      const prepared = await prepare(input, signal)
      expect((await signIn({ cookie: 'session=replaced' })).ok).toBe(true)
      return prepared
    })
    try {
      const stale = await route('/api/echoflow/free-provider', { method: 'POST', body: '{}' })
      expect(stale.status).toBe(400)
      expect(await stale.json()).toMatchObject({ error: 'token_invalid' })
      expect((await new ProviderService().listProviders()).providers).toEqual([])
    } finally {
      delayed.mockRestore()
    }
  })

  test('a concurrent reset returns a conflict while the original request finishes', async () => {
    const requests = stubSite()
    await signIn()
    await route('/api/echoflow/create-token', { method: 'POST', body: '{}' })
    const existing = globalThis.fetch
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    globalThis.fetch = offlineFetch(async (input, init) => {
      if (String(input).endsWith('/reset_key')) {
        entered.resolve()
        await release.promise
      }
      return existing(input, init)
    })
    const reset = () => route('/api/echoflow/reset-token-key', {
      method: 'POST', body: JSON.stringify({ tokenId: '9' }),
    })
    const original = reset()
    try {
      await entered.promise
      const duplicate = await reset()
      expect(duplicate.status).toBe(409)
      expect(await duplicate.json()).toEqual({ error: 'token_reset_in_progress' })
    } finally {
      release.resolve()
      await original
    }
    expect((await original).status).toBe(200)
    expect(requests.filter(request => request.url.endsWith('/reset_key'))).toHaveLength(1)
  })

  test('resetting the call key retires a free process even when its account and token IDs match', async () => {
    stubSite()
    await signIn()
    await route('/api/echoflow/create-token', { method: 'POST', body: '{}' })
    const response = await route('/api/echoflow/free-provider', { method: 'POST', body: '{}' })
    const { provider } = await response.json() as { provider: { id: string } }
    const providers = new ProviderService()
    const capture: { binding?: ProviderProcessBinding } = {}
    await providers.resolveProcessProvider(provider.id, capture)
    try {
      const reset = await route('/api/echoflow/reset-token-key', {
        method: 'POST', body: JSON.stringify({ tokenId: '9' }),
      })
      expect(reset.status).toBe(200)
      expect(capture.binding?.controller.signal.aborted).toBe(true)
      expect((await providers.getProvider(provider.id)).apiKey).toBe('')
      const providerFile = path.join(temporaryConfigDir, 'echoflow-code', 'providers.json')
      expect(await fs.readFile(providerFile, 'utf8')).not.toContain('sk-rotated')
    } finally {
      capture.binding?.controller.abort()
    }
  })

  test('refresh retries only local publication after a successful remote key reset', async () => {
    const calls = stubSite()
    await signIn()
    await route('/api/echoflow/create-token', { method: 'POST', body: '{}' })
    const saved = await route('/api/echoflow/provider', {
      method: 'POST',
      body: JSON.stringify({
        endpoint: 'main', userId: '851842', tokenId: '9', name: 'linked provider',
        baseUrl: 'https://api.echoflowai.cc', apiFormat: 'openai_chat',
        models: { main: 'main-model', haiku: 'main-model', sonnet: 'main-model', opus: 'main-model' },
      }),
    })
    expect(saved.status).toBe(201)
    const { provider } = await saved.json()
    const publication = spyOn(ProviderService.prototype, 'updateEchoFlowAccountTokenKey')
      .mockRejectedValueOnce(new Error('fixture: unavailable directory'))
    try {
      const reset = await route('/api/echoflow/reset-token-key', {
        method: 'POST', body: JSON.stringify({ userId: '851842', tokenId: '9' }),
      })
      expect(reset.status).toBe(503)
      expect(await reset.json()).toEqual({
        error: 'key_sync_pending', message: 'Refresh the account to finish syncing the saved API key.',
      })
      const current = await echoFlowAccountService.getAccount()
      expect(current?.tokens?.find(item => item.id === '9')).toMatchObject({ pendingProviderSync: true })
      const refreshed = await route('/api/echoflow/account', {
        method: 'PUT', body: JSON.stringify({ userId: '851842', endpoint: 'main' }),
      })
      expect(refreshed.ok).toBe(true)
      const summary = (await refreshed.json()).account.tokens.find((item: { id: string }) => item.id === '9')
      expect(summary.pendingProviderSync).toBeFalsy()
      expect(summary.hasKey).toBe(true)
      expect(publication).toHaveBeenCalledTimes(2)
      expect(calls.filter(call => call.url.endsWith('/reset_key'))).toHaveLength(1)
      expect((await new ProviderService().getProvider(provider.id)).apiKey).toBe('sk-rotated')
    } finally {
      publication.mockRestore()
    }
  })

  test('resets a main call-token key and returns only its masked value', async () => {
    stubSite()
    await signIn()
    await route('/api/echoflow/create-token', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'main' }),
    })
    const providerResponse = await route('/api/echoflow/provider', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'main', userId: '851842', tokenId: '9', name: 'linked provider',
        baseUrl: 'https://api.echoflowai.cc', apiFormat: 'openai_chat',
        models: { main: 'main-model', haiku: 'main-model', sonnet: 'main-model', opus: 'main-model' },
      }),
    })
    expect(providerResponse.status).toBe(201)
    const response = await route('/api/echoflow/reset-token-key', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'main', tokenId: '9' }),
    })
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('keyPreview')
    expect(body).not.toContain('rotated')
    const providerFile = path.join(temporaryConfigDir, 'echoflow-code', 'providers.json')
    expect(await fs.readFile(providerFile, 'utf8')).toContain('sk-rotated')
  })

  test('creates a call token through the signed-in session and returns the refreshed account', async () => {
    stubSite()
    expect((await signIn()).status).toBe(200)

    const response = await route('/api/echoflow/create-token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'main' }),
    })

    expect(response.status).toBe(200)
    const body = await response.json() as { account: { tokens: { name: string; keyPreview: string }[] } }
    expect(body.account.tokens.map((token) => token.name)).toHaveLength(1)
    expect(body.account.tokens[0]!.name).toMatch(/^echoflow-desktop-[0-9a-f]{6}$/)
    // The renderer must never receive the raw key.
    expect(JSON.stringify(body)).not.toContain('sk-created')
  })

  test('rejects invalid management credential headers before contacting the gateway', async () => {
    const calls = stubSite()
    for (const body of [{ userId: 'x'.repeat(129), managementToken: 'fixture' }, { userId: '7', managementToken: 'bad\nvalue' }]) {
      const response = await route('/api/echoflow/account', { method: 'POST', body: JSON.stringify(body) })
      expect(await response.json()).toEqual({ error: 'invalid_request' })
    }
    expect(calls).toHaveLength(0)
  })

  test.each(['<html>PRIVATE BODY</html>', '{"opaque":"PRIVATE BODY"}', '{"message":"rejected session=live"}'])('omits unsafe upstream detail %#', async (body) => {
    globalThis.fetch = offlineFetch(mock(async () => new Response(body, { status: 401 })))
    const response = await signIn()
    expect(await response.json()).toEqual({ error: 'token_invalid' })
  })

  test('omits a bearer echoed in an HTTP 200 refusal', async () => {
    globalThis.fetch = offlineFetch(mock(async () => Response.json({ success: false, message: 'expired token fixture-bearer' })))
    const response = await signIn({ kind: 'bearer', endpoint: 'dedicated', accessToken: 'fixture-bearer' })
    expect(await response.json()).toEqual({ error: 'token_invalid' })
  })

  test.each([{ cookie: 'session=\u0001' }, { userAgent: '\r\nMozilla' }, { userId: '7\n' }])('rejects invalid session header bytes before fetch %#', async (input) => {
    const calls = stubSite()
    expect((await signIn(input)).status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test('replays the sign-in window fingerprint on every gateway call', async () => {
    const calls = stubSite()
    const userAgent = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/134.0.0.0 Safari/537.36 EchoFlow Code/0.7.2'

    expect((await signIn({ userAgent, acceptLanguage: 'zh-CN' })).status).toBe(200)

    const self = calls.find((call) => call.url.endsWith('/api/user/self'))
    expect(self?.headers.get('user-agent')).toBe(userAgent)
    expect(self?.headers.get('accept-language')).toBe('zh-CN')
  })

  test('refuses a fingerprint header that could split the request apart', async () => {
    stubSite()

    const response = await signIn({ userAgent: 'Mozilla/5.0\r\nX-Injected: 1' })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid_request' })
  })

  test('passes the gateway message back when it refuses the sign-in', async () => {
    stubSite({ selfStatus: 401 })

    const response = await signIn()

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'token_invalid',
      detail: '无权进行此操作，未登录且未提供 access token',
    })
  })

  test('rejects a token request for an unknown endpoint before it reaches the gateway', async () => {
    stubSite()

    const response = await route('/api/echoflow/create-token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'elsewhere' }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid_request' })
  })
})

describe('account-scoped token management', () => {
  const actions = [
    ['account', 'PUT', {}],
    ['create-token', 'POST', { name: 'new-key' }],
    ['reset-token-key', 'POST', { tokenId: '9' }],
    ['bind-token-key', 'POST', { tokenId: '9', key: 'sk-pastedFixture12345678' }],
    ['update-tokens', 'PUT', { ids: ['9'], updateFields: ['name'], fields: { name: 'updated' } }],
    ['groups', 'GET', {}],
    ['token-usage', 'GET', {}],
  ] as const

  function request(action: string, method: string, body: object, userId: string) {
    const url = `/api/echoflow/${action}`
    if (method === 'GET') return route(`${url}?userId=${userId}`)
    return route(url, { method, body: JSON.stringify({ ...body, userId }) })
  }

  function stationWithSharedTokenId() {
    const calls: { path: string; userId: string | null }[] = []
    const ok = (data: unknown) => Response.json({ success: true, data })
    globalThis.fetch = offlineFetch(async (input, init) => {
      const { pathname } = new URL(String(input))
      const userId = new Headers(init?.headers).get('new-api-user')
      calls.push({ path: pathname, userId })
      switch (pathname) {
        case '/api/status': return ok({})
        case '/api/v1/auth/me': return ok({ id: userId })
        case '/api/v1/keys': return ok([{ id: 9, name: 'desk', key: `sk-dedicated-${userId}` }])
        case '/api/user/self': return ok({ id: userId })
        case '/api/token/':
          if (init?.method === 'POST') return ok({ id: 11, key: 'sk-issued-fixture' })
          return ok([{ id: 9, name: 'desk', key: `sk-existing-${userId}` }])
        case '/api/token/9/reset_key': return ok('rotated-fixture')
        case '/api/token/search': return ok([{ id: 9, key_tail: '5678' }])
        case '/api/token/batch': return ok({})
        case '/api/user/self/groups': return ok({ default: 'Default' })
        case '/api/data/self': return ok([{ token_name: 'desk', quota: 42 }])
        default: throw new Error('unexpected management request')
      }
    })
    return {
      calls,
      login: (id: string) => echoFlowAccountService.bindAccount(id, `fixture-${id}`),
    }
  }

  test.each([true, false])('select-token protects a previous owner with a shared token ID (pinned %s)', async pinned => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    const saved = await route('/api/echoflow/provider', {
      method: 'POST', body: JSON.stringify({
        endpoint: 'main', tokenId: '9', ...(pinned && { userId: '1' }), name: 'saved',
        baseUrl: 'https://api.echoflowai.cc', apiFormat: 'openai_chat',
        models: { main: 'model', haiku: 'model', sonnet: 'model', opus: 'model' },
      }),
    })
    const { provider } = await saved.json()
    const select = (userId?: string) => route('/api/echoflow/select-token', {
      method: 'POST', body: JSON.stringify({ tokenId: '9', providerId: provider.id, userId }),
    })
    await station.login('2')
    for (const userId of [undefined, '1', '2']) {
      const result = await select(userId)
      expect(result.status).toBe(409)
      expect(await result.json()).toEqual({ error: 'grant_changed' })
    }
    const providers = new ProviderService()
    expect((await providers.getProvider(provider.id)).apiKey).toBe('sk-existing-1')
    await station.login('1')
    expect((await select()).status).toBe(200)
    expect((await providers.getProvider(provider.id)).credentialSource).toMatchObject({ accountId: '1', tokenId: '9' })
  })

  test('select-token rechecks a provider changed before acquiring the index lease', async () => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    const providers = new ProviderService()
    const saved = await providers.addProvider({
      name: 'old', presetId: 'echoflowai', apiKey: 'sk-old', baseUrl: 'https://api.echoflowai.cc',
      authStrategy: 'auth_token', apiFormat: 'openai_chat',
      models: { main: 'model', haiku: 'model', sonnet: 'model', opus: 'model' },
    })
    const update = providers.updateProvider.bind(providers)
    const delayed = spyOn(ProviderService.prototype, 'updateProvider').mockImplementation(async (...args) => {
      await update(saved.id, {
        apiKey: 'sk-existing-2', baseUrl: saved.baseUrl, expectedRevision: providerEditRevision(saved),
        credentialSource: { kind: 'echoflow-token', endpoint: 'main', tokenId: '9', tokenName: 'desk', accountId: '2' },
      })
      return update(...args)
    })
    try {
      const result = await request('select-token', 'POST', { tokenId: '9', providerId: saved.id }, '1')
      expect(result.status).toBe(409)
      expect((await providers.getProvider(saved.id)).apiKey).toBe('sk-existing-2')
    } finally {
      delayed.mockRestore()
    }
  })

  test.each(['PUT', 'DELETE'])('a dedicated %s is scoped to the dedicated owner even with a matching main user ID', async method => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    await echoFlowAccountService.bindAccount('2', 'fixture-dedicated', 'dedicated')
    station.calls.length = 0
    const stale = await request('account', method, { endpoint: 'dedicated' }, '1')
    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual({ error: 'grant_changed' })
    expect(station.calls).toEqual([])
    expect((await echoFlowAccountService.selectAccountToken('dedicated', '9', '2')).key).toBe('sk-dedicated-2')
    const current = await request('account', method, { endpoint: 'dedicated' }, '2')
    expect(current.status).toBe(200)
    const accounts = await echoFlowAccountService.getAccounts()
    if (method === 'DELETE') expect(accounts.dedicated).toBeNull()
    else expect(accounts.dedicated).toMatchObject({ userId: '2', live: true })
    expect(accounts.main).toMatchObject({ userId: '1', live: true })
  })

  test.each(['bind-token-key', 'reset-token-key'])('%s forwards the original login signal across its own key rotation', async action => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    const login = echoFlowAccountService.accountCredentialSignal('main')
    const tokens = echoFlowAccountService.accountSignal('main')
    const update = spyOn(ProviderService.prototype, 'updateEchoFlowAccountTokenKey')
    try {
      const response = await request(action, 'POST', { tokenId: '9', key: 'sk-pastedFixture12345678' }, '1')
      expect(response.status).toBe(200)
      expect(tokens.aborted).toBe(true)
      expect(login.aborted).toBe(false)
      expect(update).toHaveBeenCalledTimes(1)
      expect(update.mock.calls[0]?.[4]).toBe(login)
      await station.login('2')
      expect(login.aborted).toBe(true)
    } finally {
      update.mockRestore()
    }
  })

  test.each(['bind-token-key', 'reset-token-key'])('%s cannot publish to a linked provider after reauthorization', async action => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    const saved = await request('provider', 'POST', {
      endpoint: 'main', tokenId: '9', name: 'original binding',
      baseUrl: 'https://api.echoflowai.cc', apiFormat: 'openai_chat',
      models: { main: 'model', haiku: 'model', sonnet: 'model', opus: 'model' },
    }, '1')
    expect(saved.status).toBe(201)
    const { id } = (await saved.json()).provider
    const providers = new ProviderService()
    const publish = providers.updateEchoFlowAccountTokenKey.bind(providers)
    const update = spyOn(ProviderService.prototype, 'updateEchoFlowAccountTokenKey').mockImplementation(async (...args) => {
      await station.login('1')
      await publish(...args)
    })
    try {
      const result = await request(action, 'POST', { tokenId: '9', key: 'sk-pastedFixture12345678' }, '1')
      expect(result.status).toBe(409)
      expect(await result.json()).toEqual({ error: 'grant_changed' })
      expect(update).toHaveBeenCalledTimes(1)
      expect((await providers.getProvider(id)).apiKey).toBe('sk-existing-1')
    } finally {
      update.mockRestore()
    }
  })

  test.each(actions)('%s blocks a stale owner before accessing a shared token ID', async (action, method, body) => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    await station.login('2')
    station.calls.length = 0
    const result = await request(action, method, body, '1')
    expect(result.status).toBe(409)
    expect(await result.json()).toEqual({ error: 'grant_changed' })
    expect(station.calls).toEqual([])
    expect((await echoFlowAccountService.selectAccountToken('main', '9', '2')).key).toBe('sk-existing-2')
    expect((await request(action, method, body, '2')).status).toBe(200)
    expect(station.calls[0]?.userId).toBe('2')
  })

  test.each(actions)('%s discards a late response after a switch to the same token ID', async (action, method, body) => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    const fetch = globalThis.fetch
    const waiting = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    globalThis.fetch = offlineFetch(async (input, init) => {
      const response = await fetch(input, init)
      if (new Headers(init?.headers).get('new-api-user') === '1') {
        waiting.resolve()
        await release.promise
      }
      return response
    })
    const result = request(action, method, body, '1')
    try {
      await waiting.promise
      await station.login('2')
    } finally {
      release.resolve()
    }
    const response = await result
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'grant_changed' })
    expect((await echoFlowAccountService.selectAccountToken('main', '9', '2')).key).toBe('sk-existing-2')
  })

  test('a legacy body delayed across a new login cannot issue a key, even for the same user', async () => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    const input = Promise.withResolvers<unknown>()
    const url = new URL('http://localhost/api/echoflow/create-token')
    const req = new Request(url, { method: 'POST' })
    req.json = () => input.promise
    const result = handleEchoFlowApi(req, url, ['api', 'echoflow', 'create-token'])
    await station.login('1')
    station.calls.length = 0
    input.resolve({ name: 'stale' })
    const response = await result
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'grant_changed' })
    expect(station.calls).toEqual([])
  })

  test('dedicated token management checks its own account independently of a main login change', async () => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    const fetch = globalThis.fetch
    const dedicated: string[] = []
    globalThis.fetch = offlineFetch(async (input, init) => {
      const url = new URL(String(input))
      if (url.hostname === 'api.echoflowai.cc') return fetch(input, init)
      dedicated.push(url.pathname)
      if (url.pathname === '/api/v1/auth/me') return Response.json({ data: { id: '2' } })
      if (url.pathname === '/api/v1/groups/available') {
        await station.login('3')
        return Response.json({ items: [{ id: 7, name: 'dedicated' }] })
      }
      return Response.json({ data: [] })
    })
    await echoFlowAccountService.bindAccount('2', 'dedicated-fixture', 'dedicated')
    dedicated.length = 0
    for (const response of [
      await route('/api/echoflow/groups?endpoint=dedicated&userId=1'),
      await request('create-token', 'POST', { endpoint: 'dedicated' }, '1'),
      await request('bind-token-key', 'POST', { endpoint: 'dedicated', tokenId: '9', key: 'sk-pastedFixture12345678' }, '1'),
    ]) {
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: 'grant_changed' })
    }
    expect(dedicated).toEqual([])
    const own = await route('/api/echoflow/groups?endpoint=dedicated&userId=2')
    expect(own.status).toBe(200)
    expect(dedicated).toEqual(['/api/v1/groups/available'])
    expect(await echoFlowAccountService.getAccount()).toMatchObject({ userId: '3' })
  })

  test('a token search rejection cannot echo a pasted key without its prefix', async () => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    globalThis.fetch = offlineFetch(async () => Response.json({
      success: false, message: 'invalid session with pastedFixture12345678',
    }, { status: 401 }))
    const response = await request('bind-token-key', 'POST', { tokenId: '9', key: 'sk-pastedFixture12345678' }, '1')
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'token_invalid' })
  })

  test('a replacement login wins over a late rejection from the old account', async () => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    const fetch = globalThis.fetch
    globalThis.fetch = offlineFetch(async (input, init) => {
      if (init?.method === 'POST') {
        await station.login('2')
        return Response.json({ success: false, message: 'invalid session' }, { status: 401 })
      }
      return fetch(input, init)
    })
    const result = await request('create-token', 'POST', {}, '1')
    expect(result.status).toBe(409)
    expect(await result.json()).toEqual({ error: 'grant_changed' })
    expect(await echoFlowAccountService.getAccount()).toMatchObject({ userId: '2', live: true })
  })

  test('a gateway rejection still reports an expired credential for the original login', async () => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    globalThis.fetch = offlineFetch(async () => Response.json({ success: false, message: 'invalid session' }, { status: 401 }))
    const result = await request('create-token', 'POST', {}, '1')
    expect(result.status).toBe(400)
    expect(await result.json()).toMatchObject({ error: 'token_invalid' })
    expect(await echoFlowAccountService.getAccount()).toMatchObject({ userId: '1', live: false })
  })

  test('a disabled token can still be bound for later use without publishing a provider key', async () => {
    const token = { id: 9, name: 'paused', status: 'disabled' }
    mainStation({ tokens: [token] })
    const station = globalThis.fetch
    await signIn()
    await echoFlowAccountService.refreshAccount()
    globalThis.fetch = offlineFetch(async () => Response.json({ success: true, data: [{ id: 9, key_tail: '5678' }] }))
    const update = spyOn(ProviderService.prototype, 'updateEchoFlowAccountTokenKey')
    try {
      const result = await request('bind-token-key', 'POST', { tokenId: '9', key: 'sk-pastedFixture12345678' }, '851842')
      expect(result.status).toBe(200)
      expect(await result.json()).toMatchObject({ token: { id: '9', status: 'disabled', hasKey: true, pendingProviderSync: true } })
      expect(update).not.toHaveBeenCalled()
      token.status = 'enabled'
      globalThis.fetch = station
      const refresh = await request('account', 'PUT', { endpoint: 'main' }, '851842')
      expect(refresh.ok).toBe(true)
      const current = (await refresh.json()).account.tokens[0]
      expect(current.pendingProviderSync).toBeUndefined()
      expect(update).toHaveBeenCalledTimes(1)
      expect((await echoFlowAccountService.selectAccountToken('main', '9', '851842')).key).toBe('sk-pastedFixture12345678')
    } finally {
      update.mockRestore()
    }
  })

  test('account replacement after a reset cannot publish the old key under the new owner', async () => {
    const station = stationWithSharedTokenId()
    await station.login('1')
    const reset = echoFlowAccountService.resetAccountTokenKey.bind(echoFlowAccountService)
    const finish = spyOn(echoFlowAccountService, 'resetAccountTokenKey').mockImplementation(async (...args) => {
      const token = await reset(...args)
      await station.login('2')
      return token
    })
    const update = spyOn(ProviderService.prototype, 'updateEchoFlowAccountTokenKey')
    try {
      const response = await request('reset-token-key', 'POST', { tokenId: '9' }, '1')
      expect(update).not.toHaveBeenCalled()
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: 'grant_changed' })
      expect((await echoFlowAccountService.selectAccountToken('main', '9', '2')).key).toBe('sk-existing-2')
    } finally {
      update.mockRestore()
      finish.mockRestore()
    }
  })
})

describe('EchoFlow stage 4B/4C API routes', () => {
  test.each([
    [{ currency_type: 'USD', quota_per_unit: 2000 }, '$0.25'],
    [{ currency_type: 'CNY', quota_per_unit: 1000, usd_exchange_rate: 7 }, '¥3.50'],
    [{ currency_type: 'CUSTOM', quota_per_unit: 200, custom_currency_symbol: '€', custom_currency_exchange_rate: 2 }, '€5.00'],
    [{ currency_type: 'TOKENS' }, '500'],
  ] as const)('token usage text matches the station unit without changing raw usage %#', async (currency, expected) => {
    mainStation({ tokens: [{ id: 12, name: 'desk' }, { id: 13, name: 'unused' }] })
    const original = globalThis.fetch
    globalThis.fetch = offlineFetch(async (input, init) => {
      const { pathname } = new URL(String(input))
      if (pathname === '/api/status') return Response.json({ success: true, data: currency })
      if (pathname === '/api/data/self') return Response.json({
        success: true, data: [{ token_name: 'desk', quota: 200 }, { token_name: 'desk', quota: 300 }],
      })
      return original(input, init)
    })
    await signIn()
    await echoFlowAccountService.refreshAccount('main')
    const response = await route('/api/echoflow/token-usage')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      usage: { desk: 500 }, tokenUsage: { '12': 500 }, tokenUsageText: { '12': expected },
    })
  })

  test('bind-token-key rejects invalid format and binds a matching key', async () => {
    stubSite()
    await signIn()
    await route('/api/echoflow/create-token', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'main' }),
    })
    const bad = await route('/api/echoflow/bind-token-key', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'main', tokenId: '9', key: 'bad' }),
    })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ error: 'invalid_key_format' })

    const original = globalThis.fetch
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/token/search')) {
        expect(new Headers(init?.headers).get('x-token-search')).toBe('sk-validPastedKey1234567890')
        expect(url).not.toContain('validPastedKey')
        return Response.json({ success: true, data: [{ id: 9, name: 'bound', key_tail: '' }] })
      }
      return original(input, init)
    }))
    const ok = await route('/api/echoflow/bind-token-key', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'main', tokenId: '9', key: 'validPastedKey1234567890' }),
    })
    expect(ok.status).toBe(200)
    expect((await ok.json()).token.keyPreview).toContain('7890')
  })

  test('update-tokens validates fields and calls batch endpoint', async () => {
    stubSite()
    await signIn()
    const bad = await route('/api/echoflow/update-tokens', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'main', ids: ['abc'], updateFields: ['name'], fields: { name: 'ok' } }),
    })
    expect(bad.status).toBe(400)
  })

  test('groups and token-usage GET routes return station data', async () => {
    stubSite()
    const original = globalThis.fetch
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/user/self/groups')) {
        return Response.json({ success: true, group_ids: { default: 1 }, ratios: { default: 1 }, data: { default: 'Default' } })
      }
      if (url.includes('/api/data/self')) {
        expect(url).toContain('group_by=token')
        return Response.json({ success: true, data: [{ token_name: 'desk', quota: 42 }] })
      }
      return original(input, init)
    }))
    await signIn()
    const groups = await route('/api/echoflow/groups?endpoint=main')
    expect(groups.status).toBe(200)
    expect((await groups.json()).groups[0].name).toBe('default')
    const usage = await route('/api/echoflow/token-usage')
    expect(usage.status).toBe(200)
    expect((await usage.json()).usage.desk).toBe(42)
  })
})
