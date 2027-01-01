import { describe, expect, test } from 'bun:test'
import providerPresets from '../../../src/server/config/providerPresets.json'
import { BUILT_IN_PROVIDER_IDS } from '../../../src/server/types/provider'
import { ApiClient, type FetchAdapter } from './client'
import {
  OFFICIAL_RUNTIME_SOURCES,
  canSetRuntimeEffort,
  contextLabel,
  currentModelEfforts,
  effortUnavailableReason,
  isOrdinaryRuntimeProvider,
  loadRuntimeDirectory,
  loadRuntimeModels,
  modelDetail,
  preserveRuntimeProvider,
  restoredProviderKind,
  runtimeSelection,
  runtimeModelSelection,
  runtimeSourceName,
  savedProviderModels,
  savePhoneModel,
  saveRuntimeDefaults,
  type Provider,
  type ProviderPreset,
} from './runtimeCatalog'

// Runtime-load the production policy without pulling the desktop's type graph into mobile tsc.
const policyModule = new URL(
  '../../../src/server/publicAccess.ts',
  import.meta.url
).href
const { isPublicBusinessPathAllowed } = (await import(policyModule)) as {
  isPublicBusinessPathAllowed(url: URL, method: string): boolean
}
const presetMetadata = providerPresets as ProviderPreset[]
const provider = (
  id: string,
  presetId = 'custom',
  model = 'deepseek-flash'
): Provider => ({
  id,
  name: id,
  presetId,
  apiFormat: 'anthropic',
  baseUrl: 'https://fixture.invalid',
  models: { main: model, haiku: model, sonnet: model, opus: model },
})
const signal = () => new AbortController().signal
function clientFixture(
  options: {
    missing?: string[]
    failAuth?: string[]
    failCatalog?: string
    globalAuthOnly?: boolean
    auth?: 'lan' | 'remote'
    providers?: Provider[]
    currentProviderId?: string | null
    catalogProviderId?: string
    selectedModelId?: string
  } = {}
) {
  const requests: string[] = []
  const providers = options.providers ?? [provider('custom-active'), provider('inactive')]
  const available = [
    {
      id: 'server-model',
      name: 'From selected account',
      supportedReasoningEfforts: ['low', 'max'],
      defaultReasoningEffort: 'max',
    },
  ]
  const fetch: FetchAdapter = async (input, init) => {
    const url = new URL(input)
    requests.push(url.pathname + url.search)
    expect(init.method).toBe('GET')
    // These are the real public-access whitelist and built-in identities, not the mobile fixture server.
    expect(isPublicBusinessPathAllowed(url, init.method)).toBe(true)
    let body: unknown
    if (url.pathname === '/api/providers')
      body = {
        providers,
        activeId: 'custom-active',
      }
    else if (url.pathname === '/api/models/current') body = {
      model: { id: 'active-model', context: '1m' },
      providerId: options.currentProviderId,
      selectedModelId: options.selectedModelId,
    }
    else if (url.pathname === '/api/effort') body = { level: 'medium' }
    else if (url.pathname === '/api/models')
      body = {
        models: [
          {
            id: 'active-model',
            name: 'Active',
            supportedReasoningEfforts: ['medium'],
          },
        ],
        provider: { id: options.catalogProviderId ?? 'custom-active', name: 'Custom' },
      }
    else if (url.pathname === '/api/providers/presets')
      body = { presets: providerPresets }
    else if (url.pathname === '/api/providers/auth-status') {
      const id = url.searchParams.get('providerId')!
      expect([...BUILT_IN_PROVIDER_IDS, ...providers.map(item => item.id)]).toContain(id)
      if (options.failAuth?.includes(id)) throw new Error('offline')
      body = { hasAuth: !options.globalAuthOnly && !options.missing?.includes(id), source: 'none' }
    } else if (url.pathname === '/api/models/catalog') {
      if (options.failCatalog && url.searchParams.get('provider') === options.failCatalog)
        return Response.json({ error: 'unavailable' }, { status: 502 })
      expect([...BUILT_IN_PROVIDER_IDS] as string[]).toContain(
        url.searchParams.get('provider')!
      )
      body = { models: available }
    } else throw new Error(`Unexpected endpoint: ${input}`)
    return {
      ok: true,
      status: 200,
      url: input,
      redirected: false,
      text: async () => JSON.stringify(body),
    }
  }
  return {
    client: new ApiClient(
      {
        id: 'fixture',
        name: 'Fixture',
        url: 'https://fixture.invalid',
        auth: options.auth ?? 'remote',
      },
      'fake-native-token',
      { fetch }
    ),
    requests,
    available,
  }
}

describe('runtime choices use desktop provider identities and capability contracts', () => {
  test.each([{ currentProviderId: null }, { currentProviderId: 'other' }, { catalogProviderId: 'other' }])(
    'does not offer a default whose provider changed between reads (%j)', async options => {
      const { client } = clientFixture(options)
      await expect(loadRuntimeDirectory(client, signal(), true)).rejects.toMatchObject({ status: 409 })
    },
  )

  test('current default honors an explicit model suffix without deriving it from capacity', async () => {
    const { client } = clientFixture({ selectedModelId: 'active-model:1m', currentProviderId: 'custom-active' })
    const directory = await loadRuntimeDirectory(client, signal(), true)
    expect(directory.current?.modelId).toBe('active-model:1m')
  })

  test('model settings load the selected device defaults and directory in one pass', async () => {
    const { client, requests } = clientFixture()
    const directory = await loadRuntimeDirectory(client, signal(), true)
    expect(directory.current).toEqual({ modelId: 'active-model', effortLevel: 'medium' })
    expect(directory.activeId).toBe('custom-active')
    expect(requests.filter(path => path === '/api/providers')).toHaveLength(1)
  })

  test('saving an active model only updates the requested settings on its own device', async () => {
    const writes: string[] = []
    const bodies: unknown[] = []
    const client = new ApiClient({ name: 'Desk', id: 'computer', auth: 'remote', url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async (input, init) => {
        const url = new URL(input)
        expect(url.hostname).toBe('fixture.invalid')
        if (init.method === 'GET') return Response.json({ activeId: 'active' })
        writes.push(init.method + ' ' + url.pathname)
        bodies.push(JSON.parse(String(init.body)))
        return Response.json({})
      },
    })
    await saveRuntimeDefaults(client, { providerId: 'active', modelId: 'model', effortLevel: 'medium' })
    expect(writes).toEqual(['PUT /api/models/current', 'PUT /api/effort'])
    await saveRuntimeDefaults(client, { providerId: null, modelId: 'official' })
    expect(writes.slice(2)).toEqual(['POST /api/providers/official', 'PUT /api/models/current'])
    expect(bodies).toEqual([
      { modelId: 'model', expectedProviderId: 'active' },
      { level: 'medium', expectedProviderId: 'active' },
      {},
      { modelId: 'official', expectedProviderId: null },
    ])
  })

  test.each(['create', 'key'])('phone save and use keeps a later choice after a delayed %s receipt', async mode => {
    const existing = { ...provider('phone-local'), hasApiKey: true }
    const writes: string[] = []
    let activeId = 'previous'
    const client = new ApiClient({ name: 'Phone', id: '@phone', auth: 'lan', url: 'http://127.0.0.1:41911' }, 'fixture', {
      fetch: async (input, init) => {
        const path = new URL(input).pathname
        if (init.method === 'GET') return Response.json({ activeId, providers: [existing] })
        writes.push(init.method + ' ' + path)
        const body = JSON.parse(String(init.body))
        if (body.models) {
          const receipt = body.activateOnSave === true
            ? { modelSelectionCommitted: true, committedModelId: existing.models.main }
            : {}
          activeId = 'chosen-later'
          return Response.json({ provider: existing, ...receipt })
        }
        activeId = existing.id
        return Response.json({ ok: true })
      },
    })
    await savePhoneModel(client, {
      name: existing.name, model: existing.models.main!, baseUrl: existing.baseUrl, apiKey: 'fixture-new', apiFormat: 'anthropic',
    }, mode === 'create' ? undefined : existing)
    expect(activeId).toBe('chosen-later')
    expect(writes).toEqual([mode === 'create' ? 'POST /api/providers' : 'PUT /api/providers/phone-local'])
  })

  test('a missing phone save receipt on a capable host stops before reactivating the edited provider', async () => {
    const existing = { ...provider('phone-local'), hasApiKey: true }
    const writes: string[] = []
    const client = new ApiClient({ name: 'Phone', id: '@phone', auth: 'lan', url: 'http://127.0.0.1:41911' }, 'fixture', {
      fetch: async (input, init) => {
        if (init.method === 'GET') return Response.json({
          activeId: 'chosen-later', providers: [existing], selectModelOnActivation: true,
        })
        writes.push(init.method + ' ' + new URL(input).pathname)
        return Response.json({ provider: existing, modelSelectionCommitted: true })
      },
    })
    await expect(savePhoneModel(client, {
      model: existing.models.main!, baseUrl: existing.baseUrl, apiFormat: 'anthropic', apiKey: 'fixture',
    }, existing)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(writes).toEqual(['PUT /api/providers/phone-local'])
  })

  test.each(['saved', null])('a non-main activation preserves a later selection on a capable %s host', async providerId => {
    const writes: string[] = []
    let current = 'old'
    const client = new ApiClient({ name: 'Desk', id: 'computer', auth: 'remote', url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async (input, init) => {
        const path = new URL(input).pathname
        if (init.method === 'GET') return Response.json({ activeId: 'old', selectModelOnActivation: true })
        writes.push(init.method + ' ' + path)
        const body = JSON.parse(String(init.body))
        if (init.method === 'POST') {
          current = 'chosen-later'
          return Response.json({ ok: true, modelSelectionCommitted: true, committedModelId: body.selectModelId ?? 'main' })
        }
        current = body.modelId
        return Response.json({ ok: true })
      },
    })
    await saveRuntimeDefaults(client, { providerId, modelId: 'fast:1m' })
    expect(current).toBe('chosen-later')
    expect(writes).toEqual(['POST /api/providers/' + (providerId === null ? 'official' : 'saved/activate')])
  })

  test('a missing selection receipt on a capable host stops before any follow-up writes', async () => {
    const writes: string[] = []
    const client = new ApiClient({ name: 'Desk', id: 'computer', auth: 'remote', url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async (input, init) => {
        if (init.method === 'GET') return Response.json({ activeId: 'old', selectModelOnActivation: true })
        writes.push(init.method + ' ' + new URL(input).pathname)
        return Response.json({ ok: true, modelSelectionCommitted: true })
      },
    })
    await expect(saveRuntimeDefaults(client, { providerId: 'other', modelId: 'fast', effortLevel: 'medium' }))
      .rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(writes).toEqual(['POST /api/providers/other/activate'])
  })

  test.each(['saved', null])('activation receipt preserves a later model choice for %s and still saves effort', async providerId => {
    const activation = providerId === null ? '/api/providers/official' : '/api/providers/saved/activate'
    const writes: string[] = []
    let current = 'old'
    const client = new ApiClient({ name: 'Desk', id: 'computer', auth: 'remote', url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async (input, init) => {
        const path = new URL(input).pathname
        if (init.method === 'GET') return Response.json({ activeId: 'previous' })
        writes.push(init.method + ' ' + path)
        if (path === activation) {
          const receipt = { ok: true, modelSelectionCommitted: true, committedModelId: 'main:1m' }
          // A second device picks a different model before this response arrives.
          current = 'later'
          return Response.json(receipt)
        }
        if (path === '/api/models/current') current = JSON.parse(String(init.body)).modelId
        if (path === '/api/effort') expect(JSON.parse(String(init.body))).toEqual({ level: 'medium', expectedProviderId: providerId })
        return Response.json({ ok: true })
      },
    })
    await saveRuntimeDefaults(client, { providerId, modelId: 'main:1m', effortLevel: 'medium' })
    expect(current).toBe('later')
    expect(writes).toEqual(['POST ' + activation, 'PUT /api/effort'])
  })

  test.each([
    { modelSelectionCommitted: true },
    { committedModelId: 'main:1m' },
    { modelSelectionCommitted: false, committedModelId: 'main:1m' },
    { modelSelectionCommitted: true, committedModelId: 'main' },
    { modelSelectionCommitted: true, committedModelId: 'other:1m' },
  ])('activation receipt still requires the requested model write for %j', async receipt => {
    const models: unknown[] = []
    const client = new ApiClient({ name: 'Desk', id: 'computer', auth: 'remote', url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async (input, init) => {
        const path = new URL(input).pathname
        if (init.method === 'GET') return Response.json({ activeId: 'previous' })
        if (path === '/api/providers/saved/activate') return Response.json({ ok: true, ...receipt })
        expect(path).toBe('/api/models/current')
        expect(init.method).toBe('PUT')
        models.push(JSON.parse(String(init.body)))
        return Response.json({ ok: true })
      },
    })
    await saveRuntimeDefaults(client, { providerId: 'saved', modelId: 'main:1m' })
    expect(models).toEqual([{ modelId: 'main:1m', expectedProviderId: 'saved' }])
  })

  test('the Claude alias checks official authorization and binds to the active null identity', async () => {
    const requests: unknown[] = []
    const client = new ApiClient({ name: 'Desk', id: 'computer', auth: 'remote', url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async (input, init) => {
        const url = new URL(input)
        requests.push([init.method, url.pathname + url.search, init.body && JSON.parse(String(init.body))])
        if (url.pathname === '/api/providers') return Response.json({ activeId: null, providers: [] })
        if (url.pathname === '/api/providers/auth-status') return Response.json({ hasAuth: true })
        return Response.json({ ok: true })
      },
    })
    await saveRuntimeDefaults(client, { providerId: 'claude-official', modelId: 'claude-haiku-5-5', effortLevel: 'low' })
    expect(requests).toEqual([
      ['GET', '/api/providers', undefined],
      ['GET', '/api/providers/auth-status?providerId=claude-official', undefined],
      ['PUT', '/api/models/current', { modelId: 'claude-haiku-5-5', expectedProviderId: null }],
      ['PUT', '/api/effort', { level: 'low', expectedProviderId: null }],
    ])
  })

  test.each(['/api/models/current', '/api/effort'])('stops on a bound model conflict at %s without replaying activation or effort', async conflictAt => {
    const writes: unknown[] = []
    const client = new ApiClient({ name: 'Desk', id: 'computer', auth: 'lan', url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async (input, init) => {
        const { pathname } = new URL(input)
        if (pathname === '/api/providers') return Response.json({ providers: [provider('next')], activeId: 'previous' })
        if (pathname === '/api/providers/auth-status') return Response.json({ hasAuth: true })
        writes.push([pathname, JSON.parse(String(init.body))])
        return pathname === conflictAt
          ? Response.json({ error: 'CONFLICT', message: 'Provider changed' }, { status: 409 })
          : Response.json({ ok: true })
      },
    })
    await expect(saveRuntimeDefaults(client, { providerId: 'next', modelId: 'deepseek-flash', effortLevel: 'medium' }))
      .rejects.toMatchObject({ status: 409 })
    expect(writes).toEqual([
      ['/api/providers/next/activate', {}],
      ['/api/models/current', { modelId: 'deepseek-flash', expectedProviderId: 'next' }],
      ...(conflictAt === '/api/effort' ? [['/api/effort', { level: 'medium', expectedProviderId: 'next' }]] : []),
    ])
  })

  test('a removed saved account cannot overwrite the current model after the picker was opened', async () => {
    const writes: string[] = []
    const checks: string[] = []
    const client = new ApiClient({ name: 'Desk', id: 'computer', auth: 'remote', url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async (input, init) => {
        const url = new URL(input)
        if (init.method !== 'GET') writes.push(init.method + ' ' + url.pathname)
        if (url.pathname === '/api/providers/auth-status') {
          checks.push(url.search)
          return Response.json({ hasAuth: false })
        }
        return Response.json({ providers: [], activeId: 'another' })
      },
    })
    await expect(saveRuntimeDefaults(client, { providerId: 'removed', modelId: 'extra' }))
      .rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    await expect(saveRuntimeDefaults(client, { providerId: null, modelId: 'official' }))
      .rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    expect(checks).toEqual(['?providerId=claude-official'])
    expect(writes).toEqual([])
  })

  test('a revoked or changed projected catalog cannot switch defaults from an old selection', async () => {
    const account = { ...provider('account'), hasModelCatalog: true }
    const writes: string[] = []
    let hasAuth = false
    const client = new ApiClient({ name: 'Desk', id: 'computer', auth: 'remote', url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async (input, init) => {
        const url = new URL(input)
        if (init.method !== 'GET') {
          writes.push(init.method + ' ' + url.pathname)
          return Response.json({})
        }
        if (url.pathname === '/api/providers') return Response.json({ providers: [account], activeId: 'another' })
        expect(url.pathname + url.search).toBe('/api/models/catalog?provider=account')
        return Response.json({ hasAuth, models: [{ id: 'extra', name: 'Extra' }] })
      },
    })
    const select = (modelId: string) => saveRuntimeDefaults(client, { providerId: account.id, modelId })
    await expect(select('extra')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    hasAuth = true
    await expect(select('removed')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    expect(writes).toEqual([])
    await select('extra')
    expect(writes).toEqual(['POST /api/providers/account/activate', 'PUT /api/models/current'])
  })

  test('settings names resolve the actual official identities and saved providers', () => {
    for (const source of OFFICIAL_RUNTIME_SOURCES)
      expect(runtimeSourceName(source.id, [])).toBe(source.name)
    expect(
      runtimeSourceName('saved', [{ id: 'saved', name: 'My DeepSeek' }])
    ).toBe('My DeepSeek')
    expect(runtimeSourceName('unknown', [])).toBe('电脑默认来源')
  })
  test('custom default still exposes all built-in accounts with provider-specific authentication', async () => {
    const fixture = clientFixture()
    const directory = await loadRuntimeDirectory(fixture.client, signal())
    expect(OFFICIAL_RUNTIME_SOURCES.map((source) => source.authId)).toEqual([
      ...BUILT_IN_PROVIDER_IDS,
    ])
    expect(directory.sources.map((source) => source.id)).toEqual([
      null,
      'openai-official',
      'grok-official',
      'deepseek-account',
      'custom-active',
      'inactive',
    ])
    expect(directory.sources.every((source) => source.auth === 'ready')).toBe(
      true
    )
    for (const id of BUILT_IN_PROVIDER_IDS)
      expect(fixture.requests).toContain(
        `/api/providers/auth-status?providerId=${id}`
      )
    expect(fixture.requests).not.toContain('/api/providers/auth-status')
  })

  test('switching back to Claude uses its explicit catalog and null runtime identity', async () => {
    const fixture = clientFixture()
    const directory = await loadRuntimeDirectory(fixture.client, signal())
    const models = await loadRuntimeModels(
      fixture.client,
      directory,
      null,
      signal()
    )
    expect(fixture.requests.at(-1)).toBe(
      '/api/models/catalog?provider=claude-official'
    )
    expect(runtimeSelection(null, models[0], 'max', false)).toEqual({
      providerId: null,
      modelId: 'server-model',
      effortLevel: 'max',
    })
    expect(models).toEqual(fixture.available)
  })

  test('inactive official accounts retain the server model capabilities; current provider uses its own list', async () => {
    const fixture = clientFixture()
    const directory = await loadRuntimeDirectory(fixture.client, signal())
    for (const id of ['openai-official', 'grok-official', 'deepseek-account']) {
      expect(
        await loadRuntimeModels(fixture.client, directory, id, signal())
      ).toEqual(fixture.available)
      expect(fixture.requests.at(-1)).toBe(`/api/models/catalog?provider=${id}`)
    }
    expect(
      await loadRuntimeModels(
        fixture.client,
        directory,
        'custom-active',
        signal()
      )
    ).toEqual(directory.defaults.models)
  })

  test('missing and failed account authorization remain distinct and never fetch a selectable catalog', async () => {
    const fixture = clientFixture({
      missing: ['claude-official', 'openai-official'],
      failAuth: ['grok-official'],
    })
    const directory = await loadRuntimeDirectory(fixture.client, signal())
    expect(directory.sources.find((source) => source.id === null)?.auth).toBe(
      'missing'
    )
    expect(
      directory.sources.find((source) => source.id === 'grok-official')?.auth
    ).toBe('error')
    const before = fixture.requests.length
    for (const id of [
      null,
      'openai-official',
      'grok-official',
      'deleted-provider',
    ])
      expect(
        await loadRuntimeModels(fixture.client, directory, id, signal())
      ).toEqual([])
    expect(fixture.requests).toHaveLength(before)
  })

  test('inactive saved provider resolves real preset capability differences without activating it or requesting an unsupported catalog', async () => {
    const standard = presetMetadata.find(
      (preset) => preset.reasoningProviderKind === 'zhipu_standard_api'
    )!
    expect(standard).toBeDefined()
    const fixture = clientFixture({
      providers: [
        provider('custom-active'),
        provider('standard', standard.id, 'glm-5.3'),
        provider('coding', 'custom', 'glm-5.3'),
      ],
    })
    const directory = await loadRuntimeDirectory(fixture.client, signal())
    const before = fixture.requests.length
    const standardModels = await loadRuntimeModels(
      fixture.client,
      directory,
      'standard',
      signal()
    )
    const codingModels = await loadRuntimeModels(
      fixture.client,
      directory,
      'coding',
      signal()
    )
    expect(standardModels[0].supportedReasoningEfforts).toEqual([
      'low',
      'high',
      'max',
    ])
    expect(codingModels[0].supportedReasoningEfforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(standardModels[0].defaultReasoningEffort).toBe('max')
    expect(fixture.requests).toHaveLength(before)
  })

  test('older computers check saved providers individually before offering defaults or mapped models', async () => {
    const fixture = clientFixture({
      providers: [provider('custom-active'), provider('signed out'), provider('check-failed'), provider('working')],
      missing: ['custom-active', 'signed out'],
      failAuth: ['check-failed'],
    })
    const directory = await loadRuntimeDirectory(fixture.client, signal())
    expect(fixture.requests).toContain('/api/providers/auth-status?providerId=signed%20out')
    expect(directory.sources.filter(source => !source.builtin).map(source => source.auth))
      .toEqual(['missing', 'missing', 'error', 'ready'])
    for (const id of ['custom-active', 'signed out', 'check-failed']) {
      expect(await loadRuntimeModels(fixture.client, directory, id, signal())).toEqual([])
    }
    const models = await loadRuntimeModels(fixture.client, directory, 'working', signal())
    expect(models.map(model => model.id)).toEqual(['deepseek-flash'])
    expect(fixture.requests.some(path => path.startsWith('/api/models/catalog'))).toBe(false)
  })

  test('disables direct gateway effort for current and mapped models while keeping GPT relay effort', async () => {
    const active = { ...provider('custom-active'), disableExperimentalBetas: true }
    const other = { ...provider('other'), disableExperimentalBetas: true }
    const gpt = { ...provider('relay', 'custom', 'gpt-5.6-sol'), disableExperimentalBetas: true }
    const { client } = clientFixture({ providers: [active, other, gpt] })
    const directory = await loadRuntimeDirectory(client, signal())
    for (const item of [active, other]) {
      const models = await loadRuntimeModels(client, directory, item.id, signal())
      expect(models[0].supportedReasoningEfforts).toEqual([])
      expect(currentModelEfforts(models, models[0].id)).toEqual({ efforts: [] })
      expect(runtimeModelSelection(item.id, models[0], { providerId: item.id, modelId: models[0].id, effortLevel: 'high' }))
        .not.toHaveProperty('effortLevel')
    }
    const models = await loadRuntimeModels(client, directory, gpt.id, signal())
    expect(models[0].supportedReasoningEfforts).toContain('xhigh')
  })

  test('only unmarked paired rows at the two legacy SiHub origins require a desktop upgrade', async () => {
    const main = { ...provider('main'), baseUrl: 'https://API.echoflowai.cc:443/', hasApiKey: true }
    const dedicated = { ...provider('dedicated', 'echoflowai'), baseUrl: 'https://expapi.echoflowai.cc', hasApiKey: true }
    const providers = [
      main, dedicated,
      { ...main, id: 'projected', hasModelCatalog: false },
      { ...dedicated, id: 'versioned', editRevision: 'v1' },
      { ...dedicated, id: 'other', baseUrl: 'https://api.echoflowai.cc.example.org' },
      { ...main, id: 'port', baseUrl: 'https://api.echoflowai.cc:8443' },
    ]
    for (const auth of ['remote', 'lan'] as const) {
      const { client, requests } = clientFixture({ auth, providers })
      for (const row of providers) {
        const ambiguous = auth === 'remote' && (row === main || row === dedicated)
        const restored = await restoredProviderKind(client, row.id, row.models.main, signal())
        expect(restored?.kind).toBe(ambiguous ? 'ambiguous' : 'ordinary')
      }
      expect(requests).toEqual(providers.map(() => '/api/providers'))
    }
  })

  test.each(['api', 'expapi'])('the v0.7.7 LAN projection cannot identify a key at %s.echoflowai.cc', async site => {
    const row = { ...provider('line'), baseUrl: 'https://' + site + '.echoflowai.cc', apiKey: '', hasApiKey: true }
    const providers = [
      row,
      { ...row, id: 'third', baseUrl: 'https://cdn.echoflowai.cc' },
      { ...row, id: 'inline-key', apiKey: 'fixture' },
      { ...row, id: 'versioned', editRevision: 'v2' },
      { ...row, id: 'modern', hasModelCatalog: false },
      { ...row, id: 'bound', accountRoute: 'main-key' as const, editRevision: 'v3', hasModelCatalog: false },
      { ...row, id: 'inline-source', credentialSource: { kind: 'echoflow-token', endpoint: 'main' } },
    ]
    const { client } = clientFixture({ auth: 'lan', providers })
    const directory = await loadRuntimeDirectory(client, signal())
    expect(directory.sources.find(source => source.id === row.id)).toMatchObject({ auth: 'ambiguous', ordinaryProvider: false })
    expect(await loadRuntimeModels(client, directory, row.id, signal())).toEqual([])
    for (const source of providers) {
      const restored = await restoredProviderKind(client, source.id, row.models.main, signal())
      const account = source.id === 'bound' || source.id === 'inline-source'
      expect(restored?.kind).toBe(source === row ? 'ambiguous' : account ? 'account' : 'ordinary')
    }
    const writes: string[] = []
    const desk = new ApiClient(client.host, 'fixture', {
      fetch: async (url, init) => {
        if (init.method !== 'GET') writes.push(new URL(url).pathname)
        return Response.json({ activeId: 'other', providers })
      },
    })
    await expect(saveRuntimeDefaults(desk, { providerId: row.id, modelId: row.models.main, effortLevel: 'low' }))
      .rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: expect.stringContaining('升级电脑') })
    expect(writes).toEqual([])
  })

  test('public account routes and old LAN tokens stay protected even with a saved key', async () => {
    const keyed = { ...provider('key'), hasApiKey: true, hasModelCatalog: false }
    const routes = ['main-free', 'main-key', 'dedicated-oauth', 'dedicated-key', 'dedicated-legacy'] as const
    const accounts = routes.map(accountRoute => ({ ...keyed, id: accountRoute, accountRoute }))
    const legacy = [
      { kind: 'echoflow-token', endpoint: 'main' },
      { kind: 'echoflow-token', personal: true },
      { kind: 'echoflow-token' },
    ].map((credentialSource, i) => ({ ...keyed, id: 'old-' + i, credentialSource }))
    const { client } = clientFixture({ providers: [keyed, ...accounts, ...legacy] })
    const directory = await loadRuntimeDirectory(client, signal())
    for (const account of [...accounts, ...legacy]) {
      expect(isOrdinaryRuntimeProvider(account)).toBe(false)
      const source = directory.sources.find(row => row.id === account.id)!
      expect(preserveRuntimeProvider(source.id, source.ordinaryProvider)).toBe(true)
    }
    expect(isOrdinaryRuntimeProvider(keyed)).toBe(true)
    expect(preserveRuntimeProvider(keyed.id, true)).toBe(false)
    for (const builtin of OFFICIAL_RUNTIME_SOURCES) {
      expect(preserveRuntimeProvider(builtin.id)).toBe(false)
      expect(preserveRuntimeProvider(builtin.authId)).toBe(false)
    }
  })

  test('runtime sources and restored identities carry only the public revision from the list', async () => {
    const editRevision = ' opaque/+== '
    const bound = {
      ...provider('bound'), accountRoute: 'main-key' as const, hasModelCatalog: false,
      hasApiKey: true, editRevision, bindingId: 'fake-private', tokenId: 'fake-private',
    }
    const ordinary = { ...provider('custom'), hasApiKey: true, editRevision: 'other' }
    const old = { ...provider('old'), hasApiKey: true }
    const { client, requests } = clientFixture({ providers: [bound, ordinary, old] })
    const directory = await loadRuntimeDirectory(client, signal())
    expect(directory.sources.find(row => row.id === bound.id)).toEqual({
      id: bound.id, name: bound.name, builtin: false, auth: 'ready', ordinaryProvider: false, editRevision,
    })
    expect(directory.sources.find(row => row.id === ordinary.id)?.editRevision).toBe('other')
    expect(directory.sources.filter(row => row.builtin).every(row => row.editRevision === undefined)).toBe(true)
    const restore = (id: string, model?: string) => restoredProviderKind(client, id, model, signal())
    expect(await restore(bound.id, bound.models.main)).toEqual({ kind: 'account', editRevision })
    expect(await restore(bound.id, 'removed')).toBeUndefined()
    expect(await restore(bound.id)).toBeUndefined()
    expect(await restore('deleted', bound.models.main)).toBeUndefined()
    expect(await restore(ordinary.id, 'custom-id')).toEqual({ kind: 'ordinary', editRevision: 'other' })
    expect(await restore(old.id)).toEqual({ kind: 'ordinary' })
    expect(requests.some(path => path.includes('/models/catalog'))).toBe(false)
  })

  test('protected keys restore only the authorized exact model and owner, including legacy main keys', async () => {
    const active = {
      ...provider('custom-active'), accountRoute: 'dedicated-key' as const, hasApiKey: true, hasModelCatalog: false,
    }
    const old = {
      ...provider('old'), credentialSource: { kind: 'echoflow-token', endpoint: 'main' }, hasApiKey: true,
      models: { main: 'long' }, model1mSupport: { main: true },
    }
    const providers = [active, old]
    const { client } = clientFixture({ providers })
    expect(await restoredProviderKind(client, active.id, 'active-model', signal())).toEqual({ kind: 'account' })
    expect(await restoredProviderKind(client, active.id, active.models.main, signal())).toBeUndefined()
    expect(await restoredProviderKind(client, old.id, 'long[1m]', signal())).toEqual({ kind: 'account' })
    expect(await restoredProviderKind(client, old.id, 'long', signal())).toBeUndefined()
    for (const options of [{ missing: [active.id] }, { catalogProviderId: 'other' }]) {
      const fixture = clientFixture({ providers, ...options })
      expect(await restoredProviderKind(fixture.client, active.id, 'active-model', signal())).toBeUndefined()
    }
  })

  test('protected key defaults reject a removed model before activation', async () => {
    const account = { ...provider('line'), accountRoute: 'dedicated-key', hasModelCatalog: false }
    const writes: string[] = []
    const client = new ApiClient({ name: 'Desk', id: 'computer', auth: 'remote', url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async input => {
        const path = new URL(input).pathname
        if (path === '/api/providers') return Response.json({ activeId: 'other', providers: [account] })
        if (path === '/api/providers/auth-status') return Response.json({ hasAuth: true })
        writes.push(path)
        return Response.json({})
      },
    })
    await expect(saveRuntimeDefaults(client, { providerId: account.id, modelId: 'gone' }))
      .rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    expect(writes).toEqual([])
  })

  test('older LAN account sources keep authorized extra models and drop stale slots without requesting the new catalog', async () => {
    const free = {
      ...provider('free', 'echoflowai', 'stale'),
      credentialSource: { kind: 'echoflow-main-free', freeModels: ['one', 'extra', 'one'] },
    }
    const account = {
      ...provider('account', 'echoflowsihub', 'stale'),
      credentialSource: {
        kind: 'echoflowsihub-app-oauth',
        models: [{ id: 'extra', protocol: 'openai_responses' }],
      },
    }
    const expired = { ...free, id: 'expired', hasApiKey: true }
    const fixture = clientFixture({ auth: 'lan', providers: [free, account, expired], missing: ['expired'] })
    const directory = await loadRuntimeDirectory(fixture.client, signal())
    const ids = async (id: string) => (await loadRuntimeModels(fixture.client, directory, id, signal())).map(model => model.id)
    expect(await ids('free')).toEqual(['one', 'extra'])
    expect(await ids('account')).toEqual(['extra'])
    expect(await ids('expired')).toEqual([])
    expect(fixture.requests).toContain('/api/providers/auth-status?providerId=expired')
    expect(fixture.requests.some(path => path.startsWith('/api/models/catalog'))).toBe(false)

    const active = { ...free, id: 'custom-active' }
    const lan = clientFixture({ auth: 'lan', providers: [active] })
    const listed = await loadRuntimeDirectory(lan.client, signal())
    const visible = await loadRuntimeModels(lan.client, listed, active.id, signal())
    expect(visible).toEqual([])
    expect(await restoredProviderKind(lan.client, active.id, 'active-model', signal())).toBeUndefined()
    expect(await restoredProviderKind(lan.client, active.id, 'one', signal())).toBeUndefined()
    active.credentialSource.freeModels.push('active-model')
    const refreshed = await loadRuntimeDirectory(lan.client, signal())
    expect((await loadRuntimeModels(lan.client, refreshed, active.id, signal())).map(model => model.id))
      .toEqual(['active-model'])
  })

  test('uses only the projected catalog, reuses the active result and normalizes duplicate rows and efforts', async () => {
    const active = { ...provider('active'), hasModelCatalog: true, hasApiKey: false }
    const inactive = { ...active, id: 'other', editRevision: 'catalog-version' }
    const reads: string[] = []
    const client = new ApiClient({ name: 'Desk', id: 'computer', auth: 'remote', url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async input => {
        const url = new URL(input)
        const path = url.pathname + url.search
        reads.push(path)
        if (path === '/api/providers') return Response.json({ activeId: active.id, providers: [active, inactive] })
        if (path === '/api/providers/presets') return Response.json({ presets: [] })
        if (path === '/api/models') return Response.json({ provider: active, hasAuth: true, models: [{ id: 'one', name: 'One' }] })
        if (path === '/api/models/catalog?provider=other') return Response.json({
          hasAuth: true, models: [
            { id: 'extra', name: 'Extra', supportedReasoningEfforts: ['xhigh', 'low', 'bad', 'low'], defaultReasoningEffort: 'medium' },
            { id: 'extra', name: 'Duplicate' },
          ],
        })
        return Response.json({ hasAuth: false })
      },
    })
    const directory = await loadRuntimeDirectory(client, signal())
    expect(await loadRuntimeModels(client, directory, active.id, signal())).toEqual([{ id: 'one', name: 'One' }])
    expect(await loadRuntimeModels(client, directory, inactive.id, signal())).toEqual([
      { id: 'extra', name: 'Extra', supportedReasoningEfforts: ['low', 'xhigh'] },
    ])
    expect(reads.filter(path => path.startsWith('/api/models'))).toEqual(['/api/models', '/api/models/catalog?provider=other'])
    expect(await restoredProviderKind(client, inactive.id, 'extra', signal()))
      .toEqual({ kind: 'account', editRevision: 'catalog-version' })
    expect(await restoredProviderKind(client, inactive.id, inactive.models.main, signal())).toBeUndefined()
  })

  test('an unavailable or unconfirmed saved catalog cannot fall back to mapped models', async () => {
    const account = { ...provider('account'), hasModelCatalog: true }
    const fixture = clientFixture({ providers: [account, provider('ordinary')], failCatalog: account.id })
    const directory = await loadRuntimeDirectory(fixture.client, signal())
    expect(fixture.requests).toContain('/api/models/catalog?provider=account')
    expect(directory.sources.find(source => source.id === 'account')?.auth).toBe('error')
    expect(await loadRuntimeModels(fixture.client, directory, account.id, signal())).toEqual([])
    expect(directory.sources.find(source => source.id === 'ordinary')?.auth).toBe('ready')
  })

  test('a computer with only global auth status still offers its independently keyed saved provider', async () => {
    const saved = { ...provider('keyed'), hasApiKey: true }
    const fixture = clientFixture({ providers: [provider('custom-active'), saved], globalAuthOnly: true })
    const directory = await loadRuntimeDirectory(fixture.client, signal())
    expect(await loadRuntimeModels(fixture.client, directory, 'custom-active', signal())).toEqual([])
    const models = await loadRuntimeModels(fixture.client, directory, saved.id, signal())
    expect(models.map(model => model.id)).toEqual(['deepseek-flash'])
    expect(fixture.requests.some(path => path.startsWith('/api/models/catalog'))).toBe(false)
  })

  test('a current computer’s explicit auth result takes precedence over a saved key indicator', async () => {
    const saved = { ...provider('keyed'), hasApiKey: true, hasModelCatalog: false }
    const fixture = clientFixture({ providers: [saved], missing: [saved.id] })
    const directory = await loadRuntimeDirectory(fixture.client, signal())
    expect(directory.sources.find(source => source.id === saved.id)?.auth).toBe('missing')
    expect(await loadRuntimeModels(fixture.client, directory, saved.id, signal())).toEqual([])
  })

  test('saved mappings retain context variants and apply preset capability overrides instead of treating metadata as models', () => {
    const saved = provider('mapped', 'fixture-preset', 'mapped[1m]')
    saved.model1mSupport = { main: true, opus: false }
    saved.models.haiku = 'small'
    saved.models.sonnet = 'small'
    saved.models.metadata = 'never-a-model'
    const models = savedProviderModels(saved, [
      {
        id: 'fixture-preset',
        defaultEnv: {
          ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES:
            'thinking,effort',
          ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES: '',
        },
      },
    ])
    expect(models.map((model) => model.id)).toEqual([
      'mapped[1m]',
      'small',
      'mapped',
    ])
    expect(
      models.find((model) => model.id === 'mapped')?.supportedReasoningEfforts
    ).toEqual(['low', 'medium', 'high'])
    expect(
      models.find((model) => model.id === 'small')?.supportedReasoningEfforts
    ).toEqual([])
  })

  test('global OpenAI/Grok effort is omitted while per-session supported effort still applies', () => {
    const model = {
      id: 'test',
      name: 'test',
      supportedReasoningEfforts: ['low', 'max'],
    }
    for (const id of ['openai-official', 'grok-official']) {
      expect(canSetRuntimeEffort(id, true)).toBe(false)
      expect(runtimeSelection(id, model, 'max', true)).toEqual({
        providerId: id,
        modelId: 'test',
      })
      expect(runtimeSelection(id, model, 'max', false).effortLevel).toBe('max')
    }
    for (const id of [null, 'deepseek-account', 'saved'])
      expect(runtimeSelection(id, model, 'max', true).effortLevel).toBe('max')
    expect(runtimeSelection('saved', model, 'unsupported', false)).toEqual({
      providerId: 'saved',
      modelId: 'test',
    })
  })
})

test('model rows show description and a readable context size without inventing either', () => {
  expect(contextLabel('200k')).toBe('200K 上下文')
  expect(contextLabel('1m')).toBe('1M 上下文')
  expect(contextLabel('128000')).toBe('128K 上下文')
  expect(contextLabel('1048576')).toBe('1M 上下文')
  expect(contextLabel('1500000')).toBe('1.5M 上下文')
  expect(contextLabel('')).toBeUndefined()
  expect(contextLabel('unknown')).toBeUndefined()
  expect(contextLabel('0')).toBeUndefined()
  expect(modelDetail({ description: '日常编码', context: '200k' })).toBe(
    '日常编码 · 200K 上下文'
  )
  expect(modelDetail({ description: 'Main model' })).toBe('主模型')
  expect(modelDetail({ description: 'Sonnet model', context: '1m' })).toBe('Sonnet 模型 · 1M 上下文')
  expect(modelDetail({ description: 'Main model for QA' })).toBe('Main model for QA')
  expect(modelDetail({ description: 'main · sonnet' })).toBe('main · sonnet')
  expect(modelDetail({ context: '' })).toBe('')
})


test('model selection retains only effort supported by the destination model', () => {
  const previous = { providerId: 'provider-a', modelId: 'one', effortLevel: 'high' }
  expect(runtimeModelSelection('provider-b', {
    id: 'two', name: 'Two', supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low',
  }, previous)).toEqual({ providerId: 'provider-b', modelId: 'two', effortLevel: 'high' })
  expect(runtimeModelSelection('provider-b', {
    id: 'three', name: 'Three', supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'low',
  }, previous).effortLevel).toBe('low')
  expect(runtimeModelSelection('provider-b', { id: 'plain', name: 'Plain' }, previous).effortLevel).toBeUndefined()
})

test('model changes preserve fast mode only within the same official OpenAI account', () => {
  const previous = { providerId: 'openai-official', modelId: 'one', openAIFastMode: true }
  const model = { id: 'two', name: 'Two' }
  expect(runtimeModelSelection('openai-official', model, previous).openAIFastMode).toBe(true)
  expect(runtimeModelSelection('provider-b', model, previous).openAIFastMode).toBeUndefined()
})

describe('effort control explanation', () => {
  const base = { source: { auth: 'ready' as const }, canSetEffort: true }
  test('each reason names what the user has to fix', () => {
    expect(effortUnavailableReason({ ...base, source: { auth: 'missing' } })).toContain('请先在电脑上登录')
    expect(effortUnavailableReason({ ...base, source: { auth: 'error' } })).toContain('尚未确认此供应商的授权状态')
    expect(effortUnavailableReason({ ...base, source: undefined })).toContain('供应商已不可用')
    expect(effortUnavailableReason({ ...base, canSetEffort: false })).toContain('沿用电脑默认强度')
    expect(effortUnavailableReason(base)).toBe('当前模型没有可调的思考强度。')
  })
})

describe('current model efforts', () => {
  const models = [
    { id: 'deepseek-flash', name: 'deepseek-flash', supportedReasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high' },
    { id: 'plain-chat', name: 'plain-chat', supportedReasoningEfforts: [] },
  ]

  test('limits selectable effort to unique supported levels and drops unsupported defaults', () => {
    const model = {
      id: 'custom', name: 'Custom',
      supportedReasoningEfforts: ['xhigh', 'invalid', 'low', 'low'], defaultReasoningEffort: 'max',
    }
    expect(currentModelEfforts([model], model.id)).toEqual({ efforts: ['low', 'xhigh'] })
    expect(runtimeSelection('saved', model, 'invalid', false)).toEqual({ providerId: 'saved', modelId: model.id })
    expect(currentModelEfforts([{ ...model, supportedReasoningEfforts: [] }], model.id)).toEqual({ efforts: [] })
  })

  test('uses the listed model, ignoring the 1M context suffix', () => {
    expect(currentModelEfforts(models, 'deepseek-flash')).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'high' })
    // 列表里只有不带后缀的那一项：会话里的 [1m] / :1m 仍能拿到它的档位。
    expect(currentModelEfforts(models, 'deepseek-flash[1m]')).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'high' })
    expect(currentModelEfforts(models, 'DeepSeek-Flash:1M'.toLowerCase())).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'high' })
  })

  test('a model missing from the list still gets the generic levels instead of an error', () => {
    // 和桌面端一致：只去掉少数模型才支持的「超高」，由电脑校验。
    expect(currentModelEfforts(models, 'custom-model')).toEqual({ efforts: ['low', 'medium', 'high', 'max'] })
    expect(currentModelEfforts([], 'deepseek-flash[1m]').efforts).toEqual(['low', 'medium', 'high', 'max'])
  })

  test('a model that declares no adjustable effort has none', () => {
    expect(currentModelEfforts(models, 'plain-chat').efforts).toEqual([])
  })
})
