import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '../api/client'
import { endConnection } from '../api/connectionLifetime'
import { useSettingsStore } from './settingsStore'
import * as phone from '../lib/phoneWorkspace'
import { modelsApi } from '../api/models'
import type { SavedProvider } from '../types/provider'

const {
  providersApiMock,
  chatStoreState,
  runtimeStoreState,
  setSessionRuntimeMock,
  setSelectionMock,
  settingsFetchAllMock,
} = vi.hoisted(() => ({
  providersApiMock: {
    list: vi.fn(),
    authStatus: vi.fn(),
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    reorder: vi.fn(),
    activate: vi.fn(),
    activateOfficial: vi.fn(),
    getOfficialModels: vi.fn(),
    updateOfficialModels: vi.fn(),
    test: vi.fn(),
    testConfig: vi.fn(),
    scanCcSwitch: vi.fn(),
    importCcSwitch: vi.fn(),
    fetchModels: vi.fn(),
  },
  chatStoreState: {
    sessions: {} as Record<string, { connectionState: string; chatState: string }>,
    setSessionRuntime: vi.fn(),
  },
  runtimeStoreState: {
    selections: {} as Record<string, { providerId: string | null; modelId: string }>,
    setSelection: vi.fn(),
  },
  setSessionRuntimeMock: vi.fn(),
  setSelectionMock: vi.fn(),
  settingsFetchAllMock: vi.fn(),
}))

vi.mock('../api/providers', () => ({
  providersApi: providersApiMock,
}))

vi.mock('./chatStore', () => ({
  useChatStore: {
    getState: () => ({
      ...chatStoreState,
      setSessionRuntime: setSessionRuntimeMock,
    }),
  },
}))

vi.mock('./sessionRuntimeStore', () => ({
  useSessionRuntimeStore: {
    getState: () => ({
      ...runtimeStoreState,
      setSelection: setSelectionMock,
    }),
  },
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function model(id: string) {
  return { id, name: id, description: '', context: '' }
}

let activeModel = ''
beforeEach(async () => {
  const { useProviderStore } = await import('./providerStore')
  activeModel = ''
  useSettingsStore.setState({ fetchAll: settingsFetchAllMock })
  vi.spyOn(api, 'get').mockImplementation(async path => {
    const { activeId: id, providers } = useProviderStore.getState()
    if (path === '/api/models') {
      const main = providers.find(provider => provider.id === id)?.models.main
      return { models: [model(main ?? activeModel)], provider: id ? { id, name: id } : null }
    }
    if (path === '/api/models/current') return { model: model(activeModel) }
    throw new Error('Unexpected read ' + path)
  })
  vi.spyOn(api, 'put').mockImplementation(async (path, body) => {
    expect(path).toBe('/api/models/current')
    activeModel = (body as { modelId: string }).modelId
    return { ok: true, model: activeModel }
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

function makeProvider(overrides: Partial<SavedProvider> = {}): SavedProvider {
  return {
    id: 'provider-a',
    presetId: 'custom',
    name: 'Provider A',
    apiKey: 'key-a',
    baseUrl: 'https://example.invalid/api',
    apiFormat: 'anthropic',
    models: {
      main: 'model-main',
      haiku: 'model-haiku',
      sonnet: 'model-sonnet',
      opus: 'model-opus',
    },
    ...overrides,
  }
}

describe('providerStore presets', () => {
  it('starts with the provider presets bundled into the desktop app', async () => {
    const { useProviderStore } = await import('./providerStore')

    expect(useProviderStore.getState().presets).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'custom' }),
      expect.objectContaining({ id: 'deepseek' }),
    ]))
  })
})

describe('providerStore runtime refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    chatStoreState.sessions = {}
    runtimeStoreState.selections = {}
    providersApiMock.list.mockResolvedValue({ providers: [], activeId: null })
  })

  it('does not rewrite an out-of-slot draft or idle session when the paired list omits the account catalog', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = { ...makeProvider({ apiKey: '' }), hasModelCatalog: true, hasApiKey: false }
    const selection = { providerId: account.id, modelId: 'extra', effortLevel: 'low' }
    runtimeStoreState.selections = { __draft__: selection, idle: selection }
    chatStoreState.sessions = { idle: { connectionState: 'connected', chatState: 'idle' } }
    providersApiMock.list.mockResolvedValue({ providers: [account], activeId: account.id })
    useProviderStore.setState({ providers: [], activeId: null, hasLoadedProviders: false })
    await useProviderStore.getState().fetchProviders()
    expect(setSelectionMock).not.toHaveBeenCalled()
    expect(setSessionRuntimeMock).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('ignores a late list and reconciles removed OAuth models without changing the default', async () => {
    const { useProviderStore } = await import('./providerStore')
    const provider = makeProvider()
    const oauth = {
      kind: 'echoflowsihub-app-oauth' as const, subject: 'u', bindingId: 'b',
      models: [{ id: provider.models.main, protocol: 'anthropic_messages' as const }],
    }
    const fresh = { ...provider, credentialSource: oauth }
    const before = { ...fresh, credentialSource: {
      ...oauth, models: [...oauth.models, { id: 'removed', protocol: 'openai_responses' as const }],
    } }
    runtimeStoreState.selections = { idle: { providerId: provider.id, modelId: 'removed' } }
    useProviderStore.setState({ providers: [before], activeId: provider.id, hasLoadedProviders: true })
    let resolveList!: (value: { providers: SavedProvider[]; activeId: string }) => void
    providersApiMock.list.mockReturnValueOnce(new Promise(resolve => { resolveList = resolve }))
    const previous = useProviderStore.getState().fetchProviders()
    providersApiMock.list.mockResolvedValue({ providers: [fresh], activeId: provider.id })
    await useProviderStore.getState().fetchProviders()
    resolveList({ providers: [before], activeId: provider.id })
    await previous
    expect(useProviderStore.getState().providers).toEqual([fresh])
    expect(setSelectionMock).toHaveBeenCalledExactlyOnceWith('idle', { providerId: provider.id, modelId: provider.models.main })
    expect(settingsFetchAllMock).not.toHaveBeenCalled()
    useProviderStore.setState({ providers: [], activeId: null, hasLoadedProviders: false })
  })

  it('reconciles the default model after the EchoFlow account editor updates an active provider', async () => {
    const { useProviderStore } = await import('./providerStore')
    const provider = makeProvider()
    const configured = {
      ...provider,
      credentialSource: { kind: 'echoflow-token' as const, endpoint: 'main' as const, tokenId: '7', accountId: '1' },
    }
    const before = { ...configured, models: { ...configured.models, main: 'former' } }
    activeModel = configured.models.main
    useProviderStore.setState({ providers: [before], activeId: configured.id, hasLoadedProviders: true })
    providersApiMock.list.mockResolvedValue({ providers: [configured], activeId: configured.id })
    chatStoreState.sessions = { idle: { connectionState: 'connected', chatState: 'idle' } }
    await useProviderStore.getState().fetchProviders()
    expect(setSelectionMock).toHaveBeenCalledWith('idle', { providerId: provider.id, modelId: provider.models.main })
    expect(useSettingsStore.getState().currentModel?.id).toBe(configured.models.main)
    expect(api.put).not.toHaveBeenCalled()
    useProviderStore.setState({ providers: [], activeId: null, hasLoadedProviders: false })
  })

  it('reapplies an updated active provider to idle connected sessions using default runtime', async () => {
    const provider = makeProvider()
    providersApiMock.update.mockResolvedValue({ provider })
    providersApiMock.list.mockResolvedValue({ providers: [provider], activeId: provider.id })
    chatStoreState.sessions = {
      'session-a': { connectionState: 'connected', chatState: 'idle' },
    }

    const { useProviderStore } = await import('./providerStore')
    await useProviderStore.getState().updateProvider(provider.id, { apiKey: 'new-key' })

    expect(setSelectionMock).toHaveBeenCalledWith('session-a', {
      providerId: provider.id,
      modelId: 'model-main',
    })
    expect(setSessionRuntimeMock).toHaveBeenCalledWith('session-a', {
      providerId: provider.id,
      modelId: 'model-main',
    })
    expect(api.put).not.toHaveBeenCalled()
  })

  it('keeps an explicit provider model selection when the model still exists', async () => {
    const provider = makeProvider()
    providersApiMock.update.mockResolvedValue({ provider })
    providersApiMock.list.mockResolvedValue({ providers: [provider], activeId: null })
    chatStoreState.sessions = {
      'session-a': { connectionState: 'connected', chatState: 'idle' },
    }
    runtimeStoreState.selections = {
      'session-a': { providerId: provider.id, modelId: 'model-opus' },
    }

    const { useProviderStore } = await import('./providerStore')
    await useProviderStore.getState().updateProvider(provider.id, { apiKey: 'new-key' })

    expect(setSessionRuntimeMock).toHaveBeenCalledWith('session-a', {
      providerId: provider.id,
      modelId: 'model-opus',
    })
  })

  it.each([true, false])('refreshes saved model capabilities for idle, disconnected and draft selections (1m=%s)', async (enabled) => {
    const provider = makeProvider({ model1mSupport: { main: enabled, fable: false, haiku: false, sonnet: false, opus: enabled } })
    providersApiMock.update.mockResolvedValue({ provider })
    providersApiMock.list.mockResolvedValue({ providers: [provider], activeId: provider.id })
    chatStoreState.sessions = {
      idle: { connectionState: 'connected', chatState: 'idle' },
      offline: { connectionState: 'disconnected', chatState: 'idle' },
      busy: { connectionState: 'connected', chatState: 'streaming' },
    }
    const previous = `model-opus${enabled ? '' : '[1m]'}`
    runtimeStoreState.selections = Object.fromEntries(
      ['idle', 'offline', 'busy', '__draft__', 'restored'].map((key) => [key, {
        providerId: provider.id,
        modelId: previous,
        effortLevel: 'high',
      }]),
    )

    const { useProviderStore } = await import('./providerStore')
    await useProviderStore.getState().updateProvider(provider.id, { model1mSupport: provider.model1mSupport })

    const selection = { providerId: provider.id, modelId: `model-opus${enabled ? '[1m]' : ''}`, effortLevel: 'high' }
    for (const key of ['idle', 'offline', '__draft__', 'restored']) {
      expect(setSelectionMock).toHaveBeenCalledWith(key, selection)
    }
    expect(setSelectionMock).not.toHaveBeenCalledWith('busy', expect.anything())
    expect(setSessionRuntimeMock.mock.calls).toEqual([['idle', selection]])
  })

  it('does not restart busy sessions while a provider update is saved', async () => {
    const provider = makeProvider()
    providersApiMock.update.mockResolvedValue({ provider })
    providersApiMock.list.mockResolvedValue({ providers: [provider], activeId: provider.id })
    chatStoreState.sessions = {
      'session-a': { connectionState: 'connected', chatState: 'streaming' },
      'session-b': { connectionState: 'disconnected', chatState: 'idle' },
    }

    const { useProviderStore } = await import('./providerStore')
    await useProviderStore.getState().updateProvider(provider.id, { apiKey: 'new-key' })

    expect(setSelectionMock).not.toHaveBeenCalled()
    expect(setSessionRuntimeMock).not.toHaveBeenCalled()
  })

  it('keeps restored echoflowsihub catalog choices outside the default slots', async () => {
    const provider = makeProvider({
      presetId: 'echoflowsihub', apiKey: '',
      credentialSource: {
        kind: 'echoflowsihub-app-oauth', subject: 'u_1', bindingId: 'b_1',
        models: [{ id: 'model-main', protocol: 'anthropic_messages' }, { id: 'extra', protocol: 'openai_responses' }],
      },
    })
    providersApiMock.list.mockResolvedValue({ providers: [provider], activeId: provider.id })
    chatStoreState.sessions = { restored: { connectionState: 'connected', chatState: 'idle' } }
    runtimeStoreState.selections = { restored: { providerId: provider.id, modelId: 'extra' } }
    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState({ hasLoadedProviders: false })
    await useProviderStore.getState().fetchProviders()
    expect(setSelectionMock).not.toHaveBeenCalled()
    expect(setSessionRuntimeMock).not.toHaveBeenCalled()
    const { resolveDefaultRuntimeSelection } = await import('../lib/runtimeSelection')
    expect(resolveDefaultRuntimeSelection(provider.id, null, [provider], 'extra')).toEqual(runtimeStoreState.selections.restored)
  })

  it('keeps free catalog selections across reload, then reconciles only idle choices when the model disappears', async () => {
    const { useProviderStore } = await import('./providerStore')
    const source = {
      kind: 'echoflow-main-free' as const, tokenId: '9', tokenName: 'fixture',
      freeModels: ['free-a', 'free-b'], chatFreeModels: ['free-a'],
    }
    const provider = makeProvider({
      presetId: 'echoflowai', apiKey: '', apiFormat: 'openai_chat',
      models: { main: 'free-a', haiku: 'free-a', sonnet: 'free-a', opus: 'free-a' },
      credentialSource: source,
    })
    const selection = { providerId: provider.id, modelId: 'free-b', effortLevel: 'high' as const }
    chatStoreState.sessions = {
      idle: { connectionState: 'connected', chatState: 'idle' },
      offline: { connectionState: 'disconnected', chatState: 'idle' },
      busy: { connectionState: 'connected', chatState: 'streaming' },
    }
    runtimeStoreState.selections = { idle: selection, offline: selection, __draft__: selection, busy: selection }
    useProviderStore.setState({ providers: [], activeId: null, hasLoadedProviders: false })
    providersApiMock.list.mockRejectedValueOnce(new Error('offline'))
    await useProviderStore.getState().fetchProviders()
    expect(useProviderStore.getState().hasLoadedProviders).toBe(false)
    providersApiMock.list.mockResolvedValue({ providers: [provider], activeId: provider.id })
    await useProviderStore.getState().fetchProviders()
    expect(setSelectionMock).not.toHaveBeenCalled()
    expect(setSessionRuntimeMock).not.toHaveBeenCalled()

    const changed = { ...provider, credentialSource: { ...source, freeModels: ['free-a'] } }
    providersApiMock.list.mockResolvedValue({ providers: [changed], activeId: provider.id })
    await useProviderStore.getState().fetchProviders()
    const fallback = { ...selection, modelId: 'free-a' }
    expect(setSelectionMock).toHaveBeenCalledTimes(3)
    for (const sessionId of ['idle', 'offline', '__draft__']) {
      expect(setSelectionMock).toHaveBeenCalledWith(sessionId, fallback)
    }
    expect(setSessionRuntimeMock).toHaveBeenCalledExactlyOnceWith('idle', fallback)
    expect(settingsFetchAllMock).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('reconciles restored selections when provider capabilities arrive after connection', async () => {
    const provider = makeProvider({ model1mSupport: { main: true, fable: false, haiku: false, sonnet: false, opus: false } })
    providersApiMock.list.mockResolvedValue({ providers: [provider], activeId: provider.id })
    chatStoreState.sessions = { restored: { connectionState: 'connected', chatState: 'idle' } }
    runtimeStoreState.selections = { restored: { providerId: provider.id, modelId: 'model-main' } }
    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState({ hasLoadedProviders: false })

    await useProviderStore.getState().fetchProviders()

    expect(setSessionRuntimeMock).toHaveBeenCalledWith('restored', { providerId: provider.id, modelId: 'model-main[1m]' })
    expect(setSelectionMock).toHaveBeenCalledWith('restored', { providerId: provider.id, modelId: 'model-main[1m]' })
  })

  it('keeps the saved DeepSeek account mapping from the providers list', async () => {
    const saved = { main: 'deepseek-flash', haiku: 'deepseek-flash', sonnet: 'deepseek-v4-pro', opus: 'deepseek-v4-pro' }
    providersApiMock.list.mockResolvedValue({ providers: [], activeId: null, deepSeekAccountModels: saved })
    const { useProviderStore } = await import('./providerStore')

    await useProviderStore.getState().fetchProviders()
    expect(useProviderStore.getState().deepSeekAccountModels).toEqual(saved)

    // An older server without the field leaves the known mapping in place.
    providersApiMock.list.mockResolvedValue({ providers: [], activeId: null })
    await useProviderStore.getState().fetchProviders()
    expect(useProviderStore.getState().deepSeekAccountModels).toEqual(saved)
  })

  it('restores the configured OpenAI model when activating built-in ChatGPT Official', async () => {
    activeModel = 'gpt-6-astra'
    providersApiMock.activate.mockResolvedValue({ ok: true })
    providersApiMock.list.mockResolvedValue({
      providers: [],
      activeId: 'openai-official',
    })

    const { useProviderStore } = await import('./providerStore')
    await useProviderStore.getState().activateProvider('openai-official')

    expect(useSettingsStore.getState().currentModel?.id).toBe('gpt-6-astra')
    expect(api.put).not.toHaveBeenCalled()
    expect(providersApiMock.getOfficialModels).not.toHaveBeenCalled()
  })

  it('restores the configured Grok model when activating built-in Grok Official', async () => {
    activeModel = 'grok-4.7-fast'
    providersApiMock.activate.mockResolvedValue({ ok: true })
    providersApiMock.list.mockResolvedValue({ providers: [], activeId: 'grok-official' })

    const { useProviderStore } = await import('./providerStore')
    await useProviderStore.getState().activateProvider('grok-official')

    expect(useSettingsStore.getState().currentModel?.id).toBe('grok-4.7-fast')
    expect(api.put).not.toHaveBeenCalled()
    expect(providersApiMock.getOfficialModels).not.toHaveBeenCalled()
  })

  it('restores the configured DeepSeek model when activating the built-in DeepSeek Account', async () => {
    activeModel = 'deepseek-v4-pro[1m]'
    providersApiMock.activate.mockResolvedValue({ ok: true })
    providersApiMock.list.mockResolvedValue({ providers: [], activeId: 'deepseek-account' })

    const { useProviderStore } = await import('./providerStore')
    await useProviderStore.getState().activateProvider('deepseek-account')

    expect(useSettingsStore.getState().currentModel?.id).toBe('deepseek-v4-pro[1m]')
    expect(api.put).not.toHaveBeenCalled()
    expect(providersApiMock.getOfficialModels).not.toHaveBeenCalled()
  })

  it('keeps the built-in DeepSeek Account in the display order when the server order omits it', async () => {
    providersApiMock.list.mockResolvedValue({ providers: [], activeId: null })

    const { useProviderStore } = await import('./providerStore')
    expect(useProviderStore.getInitialState().providerOrder).toContain('deepseek-account')
    await useProviderStore.getState().fetchProviders()

    expect(useProviderStore.getState().providerOrder).toContain('deepseek-account')
  })

  it('restores the configured Claude model when activating Claude Official', async () => {
    activeModel = 'claude-sonnet-5'
    providersApiMock.activateOfficial.mockResolvedValue({ ok: true })
    providersApiMock.list.mockResolvedValue({ providers: [], activeId: null })

    const { useProviderStore } = await import('./providerStore')
    await useProviderStore.getState().activateOfficial()

    expect(useSettingsStore.getState().currentModel?.id).toBe('claude-sonnet-5')
    expect(api.put).not.toHaveBeenCalled()
    expect(providersApiMock.getOfficialModels).not.toHaveBeenCalled()
  })

  it('sets the provider main model when activating a saved provider', async () => {
    const provider = makeProvider()
    providersApiMock.activate.mockResolvedValue({ ok: true })
    providersApiMock.list.mockResolvedValue({
      providers: [provider],
      activeId: provider.id,
    })

    const { useProviderStore } = await import('./providerStore')
    await useProviderStore.getState().activateProvider(provider.id)

    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'model-main', expectedProviderId: provider.id })
    expect(useSettingsStore.getState().currentModel?.id).toBe('model-main')
  })

  it('sets the provider main model when updating the active saved provider', async () => {
    const provider = makeProvider({ models: { main: 'model-flash', haiku: 'model-flash', sonnet: 'model-pro', opus: 'model-pro' } })
    providersApiMock.update.mockResolvedValue({ provider })
    providersApiMock.list.mockResolvedValue({
      providers: [provider],
      activeId: provider.id,
    })

    const { useProviderStore } = await import('./providerStore')
    await useProviderStore.getState().updateProvider(provider.id, { models: provider.models })

    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'model-flash', expectedProviderId: provider.id })
    expect(useSettingsStore.getState().currentModel?.id).toBe('model-flash')
  })
})

describe('current provider writes', () => {
  const a = makeProvider()
  const b = makeProvider({ id: 'provider-b', name: 'Provider B', models: { ...a.models, main: 'b-main' } })
  let activeId: string
  let providers: SavedProvider[]

  beforeEach(async () => {
    vi.clearAllMocks()
    const { useProviderStore } = await import('./providerStore')
    providers = [a, b]
    activeId = b.id
    activeModel = b.models.main
    useProviderStore.setState({ providers, activeId, hasLoadedProviders: true, isLoading: false, error: null })
    providersApiMock.activate.mockImplementation(async id => { activeId = id })
    providersApiMock.list.mockImplementation(async () => ({ providers, activeId }))
    providersApiMock.update.mockImplementation(async (id, input) => {
      const provider = { ...providers.find(item => item.id === id), ...input }
      providers = providers.map(item => item.id === id ? provider : item)
      return { provider }
    })
  })

  afterEach(async () => {
    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState(useProviderStore.getInitialState(), true)
  })

  function holdList() {
    const started = deferred<void>()
    const finish = deferred<void>()
    providersApiMock.list.mockImplementationOnce(async () => {
      const response = { providers, activeId }
      started.resolve()
      await finish.promise
      return response
    })
    return { started: started.promise, release: finish.resolve }
  }

  it('keeps the Magpie creation receipt without reloading a replacement connection', async () => {
    const { useProviderStore } = await import('./providerStore')
    const input = { presetId: 'magpie', name: 'Magpie', apiKey: '', baseUrl: 'http://127.0.0.1:4100', models: a.models }
    const created = makeProvider(input)
    const pending = deferred<{ provider: SavedProvider }>()
    providersApiMock.create.mockReturnValueOnce(pending.promise)
    const receipt = useProviderStore.getState().createProvider(input)
    endConnection()
    endConnection()
    pending.resolve({ provider: created })

    await expect(receipt).resolves.toEqual(created)
    expect(providersApiMock.create).toHaveBeenCalledOnce()
    expect(providersApiMock.list).not.toHaveBeenCalled()
    expect(useProviderStore.getState().hasLoadedProviders).toBe(false)
  })

  it.each(['before queue', 'while queued'])('cancels a retired activation %s without dispatching or acknowledging it', async timing => {
    const { useProviderStore } = await import('./providerStore')
    const prior = deferred<void>()
    vi.mocked(api.put).mockReturnValueOnce(prior.promise)
    const selecting = modelsApi.setCurrent('pending', b.id)
    let current = timing === 'while queued'
    const request = { isCurrent: vi.fn(() => current), onAccepted: vi.fn() }
    const activation = useProviderStore.getState().activateProvider(a.id, request)
    const checkedImmediately = request.isCurrent.mock.calls.length
    current = false
    prior.resolve()
    await selecting
    await expect(activation).rejects.toMatchObject({ name: 'AbortError' })
    expect(checkedImmediately).toBe(1)
    expect(request.onAccepted).not.toHaveBeenCalled()
    expect(providersApiMock.activate).not.toHaveBeenCalled()
    expect(providersApiMock.list).not.toHaveBeenCalled()
    expect(useProviderStore.getState().activeId).toBe(b.id)
  })

  it('acknowledges a successful activation once before the refresh and preserves a newer choice', async () => {
    const { useProviderStore } = await import('./providerStore')
    const held = holdList()
    const onAccepted = vi.fn(() => useProviderStore.getState().activeId)
    const activation = useProviderStore.getState().activateProvider(a.id, { isCurrent: () => true, onAccepted })
    await held.started
    const accepted = onAccepted.mock.results[0]?.value
    await useSettingsStore.getState().setModel('chosen', a.id)
    held.release()
    await activation
    expect(accepted).toBe(a.id)
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'chosen', expectedProviderId: a.id })
    expect(useSettingsStore.getState().currentModel?.id).toBe('chosen')
  })

  it('does not acknowledge a rejected activation or dispatch the queued choice', async () => {
    const { useProviderStore } = await import('./providerStore')
    const onAccepted = vi.fn()
    const conflict = new ApiError(409, { message: 'Changed before activation' })
    providersApiMock.activate.mockRejectedValueOnce(conflict)
    const activation = useProviderStore.getState().activateProvider(a.id, { isCurrent: () => true, onAccepted })
    const choice = useSettingsStore.getState().setModel('chosen', a.id)
    await expect(activation).rejects.toBe(conflict)
    await expect(choice).rejects.toBe(conflict)
    expect(onAccepted).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('acknowledges once when the host accepts activation but the current-model read then conflicts', async () => {
    const { useProviderStore } = await import('./providerStore')
    const onAccepted = vi.fn()
    const conflict = new ApiError(409, { error: 'CONFLICT' })
    providersApiMock.activate.mockImplementationOnce(async () => {
      activeId = a.id
      return { ok: true, modelSelectionCommitted: true, committedModelId: a.models.main }
    })
    vi.mocked(api.get).mockResolvedValueOnce({ models: [model(a.models.main)], provider: a })
      .mockRejectedValueOnce(conflict)
    await expect(useProviderStore.getState().activateProvider(a.id, { isCurrent: () => true, onAccepted }))
      .rejects.toBe(conflict)
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(useProviderStore.getState().activeId).toBe(a.id)
    expect(providersApiMock.activate).toHaveBeenCalledOnce()
    expect(api.put).not.toHaveBeenCalled()
  })

  it.each(['activate', 'edit'])('keeps a later same-provider choice after a committed %s receipt', async action => {
    const { useProviderStore } = await import('./providerStore')
    const receipt = { modelSelectionCommitted: true, committedModelId: a.models.main }
    const edited = { ...b, models: a.models }
    providersApiMock.list.mockImplementationOnce(async () => {
      activeModel = 'later:choice:1m'
      return { providers, activeId }
    })
    if (action === 'activate') {
      providersApiMock.activate.mockImplementationOnce(async () => {
        activeId = a.id
        return { ok: true, ...receipt }
      })
      await useProviderStore.getState().activateProvider(a.id)
    } else {
      providersApiMock.update.mockImplementationOnce(async () => {
        providers = [a, edited]
        return { provider: edited, ...receipt }
      })
      await useProviderStore.getState().updateProvider(b.id, { models: edited.models })
    }
    expect(api.put).not.toHaveBeenCalled()
    expect(useSettingsStore.getState()).toMatchObject({
      modelCatalogProviderId: activeId, currentModel: { id: 'later:choice:1m' },
    })
  })

  it('reports the successful edit separately from a failed refresh without resending the write', async () => {
    const { useProviderStore } = await import('./providerStore')
    providersApiMock.update.mockResolvedValueOnce({ provider: b, modelSelectionCommitted: true })
    vi.mocked(api.get).mockRejectedValueOnce(new Error('offline'))
    const saved = useProviderStore.getState().updateProvider(b.id, { models: b.models })
    await expect(saved).rejects.toMatchObject({ name: 'ProviderRefreshError', message: 'offline' })
    await expect(saved).rejects.not.toHaveProperty('provider')
    expect(providersApiMock.update).toHaveBeenCalledOnce()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('refreshes the active catalog after a tier-only receipt without overwriting a later picker choice', async () => {
    const { useProviderStore } = await import('./providerStore')
    const flags = { main: true, fable: false, haiku: false, sonnet: false, opus: false }
    const edited = { ...b, model1mSupport: flags }
    providersApiMock.update.mockImplementationOnce(async () => {
      providers = [a, edited]
      activeModel = 'later'
      return { provider: edited, modelSelectionCommitted: true, committedModelId: 'b-main[1m]' }
    })
    vi.mocked(api.get).mockResolvedValueOnce({ provider: b, models: [model('b-main[1m]')] })
    await useProviderStore.getState().updateProvider(b.id, { model1mSupport: flags })
    expect(useSettingsStore.getState()).toMatchObject({
      modelCatalogProviderId: b.id, currentModel: { id: 'later' }, availableModels: [{ id: 'b-main[1m]' }],
    })
    expect(api.put).not.toHaveBeenCalled()
  })

  it('keeps explicit JSON changes in the provider write when the combined edit conflicts', async () => {
    const { saveProviderEdit } = await import('./providerStore')
    const conflict = new ApiError(409, { error: 'CONFLICT' })
    const input = {
      notes: 'editor',
      expectedRevision: 'a'.repeat(64),
      settingsChanges: [{ env: true, key: 'EXTRA', previous: 'before', value: 'after' }],
    }
    const legacySave = vi.fn(async () => {})
    providersApiMock.update.mockRejectedValueOnce(conflict)
    await expect(saveProviderEdit(b.id, input, legacySave)).rejects.toBe(conflict)
    expect(legacySave).not.toHaveBeenCalled()
    expect(providersApiMock.update).toHaveBeenCalledExactlyOnceWith(b.id, input)
    expect(providersApiMock.list).not.toHaveBeenCalled()
    await saveProviderEdit(b.id, { notes: 'legacy' }, legacySave)
    expect(legacySave).toHaveBeenCalledOnce()
    expect(providersApiMock.update).toHaveBeenLastCalledWith(b.id, { notes: 'legacy' })
  })

  it('forwards the editor revision unchanged through the queue and propagates a stale edit once', async () => {
    const { useProviderStore } = await import('./providerStore')
    const expectedRevision = 'a'.repeat(64)
    const stale = new ApiError(409, { error: 'CONFLICT' })
    providersApiMock.update.mockRejectedValueOnce(stale)
    const prior = deferred<void>()
    vi.mocked(api.put).mockReturnValueOnce(prior.promise)
    const pending = modelsApi.setCurrent('earlier', b.id)
    const edit = useProviderStore.getState().updateProvider(b.id, { expectedRevision, notes: 'change' })
    const refreshed = { ...b, editRevision: 'b'.repeat(64) }
    useProviderStore.setState({ providers: [a, refreshed] })
    expect(providersApiMock.update).not.toHaveBeenCalled()
    prior.resolve()
    await pending
    await expect(edit).rejects.toBe(stale)
    expect(providersApiMock.update).toHaveBeenCalledExactlyOnceWith(b.id, { expectedRevision, notes: 'change' })
    expect(useProviderStore.getState().providers[1]).toBe(refreshed)
    expect(api.put).toHaveBeenCalledOnce()
  })

  it('skips repair if a second editor has already replaced the saved main on an older host', async () => {
    const { useProviderStore } = await import('./providerStore')
    const newer = { ...b, models: { ...b.models, main: 'newer' } }
    providersApiMock.list.mockResolvedValueOnce({ providers: [a, newer], activeId: b.id })
    activeModel = 'manual'
    await useProviderStore.getState().updateProvider(b.id, { models: { ...b.models, main: 'earlier' } })
    expect(api.put).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().currentModel?.id).toBe('manual')
  })

  it('keeps the effective 1M slot on an older host and repairs only a mismatched model', async () => {
    const { useProviderStore } = await import('./providerStore')
    const model1mSupport = { main: true, fable: false, haiku: false, sonnet: false, opus: false }
    providers = [{ ...a, model1mSupport }, b]
    activeModel = 'model-main[1m]'
    await useProviderStore.getState().activateProvider(a.id)
    expect(api.put).not.toHaveBeenCalled()
    await useProviderStore.getState().updateProvider(a.id, {
      models: { ...a.models, main: 'new:7b' }, model1mSupport,
    })
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', {
      modelId: 'new:7b[1m]', expectedProviderId: a.id,
    })
  })

  it('does not resend a main model already applied by the host on activation and edit', async () => {
    const { useProviderStore } = await import('./providerStore')
    providersApiMock.activate.mockImplementationOnce(async () => {
      activeId = a.id
      activeModel = a.models.main
    })
    await useProviderStore.getState().activateProvider(a.id)
    expect(useSettingsStore.getState().currentModel?.id).toBe(a.models.main)
    activeModel = 'updated:tag:0'
    await useProviderStore.getState().updateProvider(a.id, { models: { ...a.models, main: activeModel } })
    expect(useSettingsStore.getState().currentModel?.id).toBe('updated:tag:0')
    expect(api.put).not.toHaveBeenCalled()
  })

  it('preserves an explicit choice when a form submits an unchanged main', async () => {
    const { useProviderStore } = await import('./providerStore')
    activeModel = 'manual'
    useSettingsStore.setState({ currentModel: model('manual') })
    await useProviderStore.getState().updateProvider(b.id, { models: { ...b.models, opus: 'new-opus' } })
    expect(api.put).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().currentModel?.id).toBe('manual')
  })

  it('recognizes an older host edit even if a list observed the new main before acknowledgement', async () => {
    const { useProviderStore } = await import('./providerStore')
    const edited = { ...b, models: { ...b.models, main: 'edited' } }
    providersApiMock.update.mockImplementationOnce(async () => {
      providers = [a, edited]
      await useProviderStore.getState().fetchProviders()
      return { provider: edited }
    })
    await useProviderStore.getState().updateProvider(b.id, { models: edited.models })
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'edited', expectedProviderId: b.id })
    expect(useSettingsStore.getState().currentModel?.id).toBe('edited')
  })

  it('keeps the newer catalog after a secondary edit while the activation catalog is delayed', async () => {
    const { useProviderStore } = await import('./providerStore')
    const started = deferred<void>()
    const release = deferred<void>()
    activeModel = a.models.main
    const get = vi.mocked(api.get).getMockImplementation()!
    vi.mocked(api.get).mockImplementation(async path => {
      if (path !== '/api/models') return get(path)
      const { main, opus } = providers.find(entry => entry.id === activeId)!.models
      if (opus === a.models.opus) {
        started.resolve()
        await release.promise
      }
      return { provider: a, models: [model(main), model(opus)] }
    })
    const activating = useProviderStore.getState().activateProvider(a.id)
    await started.promise
    await useProviderStore.getState().updateProvider(a.id, { models: { ...a.models, opus: 'new-opus' } })
    release.resolve()
    await activating
    expect(useSettingsStore.getState().availableModels.map(entry => entry.id)).toEqual([a.models.main, 'new-opus'])
    expect(api.put).not.toHaveBeenCalled()
  })

  it('only repairs an older host after a successful read of the active provider', async () => {
    const { useProviderStore } = await import('./providerStore')
    vi.mocked(api.get).mockRejectedValueOnce(new Error('read failed'))
    await expect(useProviderStore.getState().activateProvider(a.id)).rejects.toThrow('read failed')
    expect(api.put).not.toHaveBeenCalled()
    expect(providersApiMock.activate).toHaveBeenCalledOnce()
  })

  it('rechecks a manual choice made while reading the older host default', async () => {
    const { useProviderStore } = await import('./providerStore')
    const hold = deferred<void>()
    const reading = deferred<void>()
    const get = vi.mocked(api.get).getMockImplementation()!
    vi.mocked(api.get).mockImplementation(async path => {
      const result = await get(path)
      if (path === '/api/models/current' && activeModel !== 'manual') {
        reading.resolve()
        await hold.promise
      }
      return result
    })
    const pending = useProviderStore.getState().activateProvider(a.id)
    await reading.promise
    await useSettingsStore.getState().setModel('manual')
    hold.resolve()
    await pending
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'manual' })
    expect(useSettingsStore.getState().currentModel?.id).toBe('manual')
  })

  it('discards a delayed A list after switching to B and back to a changed A', async () => {
    const { useProviderStore } = await import('./providerStore')
    activeModel = 'previous-host-default'
    const { activateProvider } = useProviderStore.getState()
    const held = holdList()
    const first = activateProvider(a.id)
    await held.started
    await activateProvider(b.id)
    providers = [{ ...a, models: { ...a.models, main: 'a-current' } }, b]
    await activateProvider(a.id)
    held.release()
    await first
    expect(api.put).toHaveBeenCalledTimes(2)
    expect(vi.mocked(api.put).mock.calls.map(call => call[1])).toEqual([
      { modelId: 'b-main', expectedProviderId: b.id },
      { modelId: 'a-current', expectedProviderId: a.id },
    ])
    expect(useProviderStore.getState().activeId).toBe(a.id)
    expect(useSettingsStore.getState().currentModel?.id).toBe('a-current')
  })

  it.each(['activate', 'edit'])('keeps a new model choice while the %s list is pending', async action => {
    const { useProviderStore } = await import('./providerStore')
    const store = useProviderStore.getState()
    const held = holdList()
    const pending = action === 'activate'
      ? store.activateProvider(a.id)
      : store.updateProvider(b.id, { models: { ...b.models, main: 'edited-main' } })
    await held.started
    await useSettingsStore.getState().setModel('user-chosen')
    held.release()
    await pending
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'user-chosen' })
    expect(useSettingsStore.getState().currentModel?.id).toBe('user-chosen')
  })

  it('waits for an acknowledged activation before sending a new explicit choice', async () => {
    const { useProviderStore } = await import('./providerStore')
    const hold = deferred<void>()
    providersApiMock.activate.mockImplementationOnce(async () => { await hold.promise; activeId = a.id })
    const activate = useProviderStore.getState().activateProvider(a.id)
    const choose = useSettingsStore.getState().setModel('user-chosen')
    const early = vi.mocked(api.put).mock.calls.length
    hold.resolve()
    await Promise.all([activate, choose])
    expect(early).toBe(0)
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'user-chosen' })
    expect(useSettingsStore.getState().currentModel?.id).toBe('user-chosen')
  })

  it('applies the saved main once if a background list saw the change before the POST returned', async () => {
    const { useProviderStore } = await import('./providerStore')
    const hold = deferred<void>()
    providersApiMock.activate.mockImplementationOnce(async () => {
      activeId = a.id
      await hold.promise
    })
    const pending = useProviderStore.getState().activateProvider(a.id)
    await useProviderStore.getState().fetchProviders()
    hold.resolve()
    await pending
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: a.models.main, expectedProviderId: a.id })
    expect(useSettingsStore.getState().currentModel?.id).toBe(a.models.main)
  })

  it('serializes rapid A→B→A requests and writes only the final saved main', async () => {
    const { useProviderStore } = await import('./providerStore')
    const hold = deferred<void>()
    providersApiMock.activate.mockImplementationOnce(async () => {
      await hold.promise
      activeId = a.id
    })
    const { activateProvider } = useProviderStore.getState()
    const pending = [activateProvider(a.id), activateProvider(b.id), activateProvider(a.id)]
    expect(providersApiMock.activate).toHaveBeenCalledOnce()
    hold.resolve()
    await Promise.all(pending)
    expect(providersApiMock.activate.mock.calls).toEqual([[a.id], [b.id], [a.id]])
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: a.models.main, expectedProviderId: a.id })
    expect(useProviderStore.getState().activeId).toBe(a.id)
  })

  it('never writes the old main when the host reports a different active id after a switch', async () => {
    const { useProviderStore } = await import('./providerStore')
    providersApiMock.list.mockResolvedValueOnce({ providers, activeId: b.id })
    await useProviderStore.getState().activateProvider(a.id)
    expect(useProviderStore.getState().activeId).toBe(b.id)
    expect(api.put).not.toHaveBeenCalled()
  })

  it('reloads the actual provider after a 409 on automatic repair without repeating either write', async () => {
    const { useProviderStore } = await import('./providerStore')
    vi.mocked(api.put).mockImplementationOnce(async () => {
      activeId = b.id
      activeModel = b.models.sonnet
      throw new ApiError(409, { error: 'CONFLICT' })
    })
    await expect(useProviderStore.getState().activateProvider(a.id)).rejects.toMatchObject({ status: 409 })
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(a.id)
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: a.models.main, expectedProviderId: a.id })
    expect(useProviderStore.getState().activeId).toBe(b.id)
    expect(useSettingsStore.getState().currentModel?.id).toBe(b.models.sonnet)
  })

  it('reloads the actual catalog after a rejected bound picker PUT without retrying the choice', async () => {
    useSettingsStore.setState({ modelCatalogProviderId: a.id })
    activeModel = b.models.opus
    vi.mocked(api.put).mockRejectedValueOnce(new ApiError(409, { error: 'CONFLICT' }))
    await expect(useSettingsStore.getState().setModel('choice')).rejects.toMatchObject({ status: 409 })
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'choice', expectedProviderId: a.id })
    expect(providersApiMock.list).toHaveBeenCalledOnce()
    expect(useSettingsStore.getState()).toMatchObject({ modelCatalogProviderId: b.id, currentModel: { id: activeModel } })
  })

  it('discards another provider’s catalog returned alongside a current model read', async () => {
    const { useProviderStore } = await import('./providerStore')
    vi.mocked(api.get).mockResolvedValueOnce({ models: [model('unrelated')], provider: b })
    await useProviderStore.getState().activateProvider(a.id)
    expect(api.put).not.toHaveBeenCalled()
    expect(useSettingsStore.getState()).toMatchObject({ currentModel: null, availableModels: [], activeProviderName: null })
  })

  it('rejects a choice queued for a failed activation and permits the next switch', async () => {
    const { useProviderStore } = await import('./providerStore')
    providersApiMock.activate.mockRejectedValueOnce(new Error('denied'))
    const activate = useProviderStore.getState().activateProvider(a.id)
    const choose = useSettingsStore.getState().setModel('wrong-target')
    expect((await Promise.allSettled([activate, choose])).map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(api.put).not.toHaveBeenCalled()
    expect(useProviderStore.getState().activeId).toBe(b.id)
    await useProviderStore.getState().activateProvider(a.id)
    expect(activeModel).toBe(a.models.main)
  })

  it('orders activation requests behind a pending PUT and recovers after its failure', async () => {
    const { useProviderStore } = await import('./providerStore')
    const hold = deferred<void>()
    vi.mocked(api.put).mockImplementationOnce(async () => { await hold.promise; throw new Error('offline') })
    const choice = useSettingsStore.getState().setModel('pending')
    const next = useProviderStore.getState().activateProvider(a.id)
    const early = providersApiMock.activate.mock.calls.length
    hold.resolve()
    await expect(choice).rejects.toThrow('offline')
    await next
    expect(early).toBe(0)
    expect(activeModel).toBe(a.models.main)
  })

  it('rechecks the target after a transient list failure and never replays activation', async () => {
    const { useProviderStore } = await import('./providerStore')
    providers = [{ ...a, models: { ...a.models, main: 'a-fresh' } }, b]
    providersApiMock.list.mockRejectedValueOnce(new Error('offline'))
    await useProviderStore.getState().activateProvider(a.id)
    expect(providersApiMock.activate).toHaveBeenCalledOnce()
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'a-fresh', expectedProviderId: a.id })
    expect(useSettingsStore.getState().currentModel?.id).toBe('a-fresh')
  })

  it('leaves the acknowledged target visible on a failed list, without writing a cached main', async () => {
    const { useProviderStore } = await import('./providerStore')
    providersApiMock.list.mockRejectedValue(new Error('offline'))
    useSettingsStore.setState({ currentModel: model('old'), availableModels: [model('old')] })
    await useProviderStore.getState().activateProvider(a.id)
    expect(useProviderStore.getState()).toMatchObject({ activeId: a.id, error: 'offline', isLoading: false })
    expect(useSettingsStore.getState().currentModel).toBeNull()
    expect(useSettingsStore.getState().availableModels).toEqual([])
    expect(api.put).not.toHaveBeenCalled()
  })

  it('does not publish the previous provider model when the new choice fails', async () => {
    const { useProviderStore } = await import('./providerStore')
    const held = holdList()
    const pending = useProviderStore.getState().activateProvider(a.id)
    await held.started
    vi.mocked(api.put).mockRejectedValueOnce(new Error('offline'))
    await expect(useSettingsStore.getState().setModel('user-picked')).rejects.toThrow('offline')
    held.release()
    await pending
    expect(api.put).toHaveBeenCalledOnce()
    expect(useSettingsStore.getState().currentModel).toBeNull()
  })

  it('cancels an old automatic PUT even if the next activation response is lost', async () => {
    const { useProviderStore } = await import('./providerStore')
    const held = holdList()
    const activate = useProviderStore.getState().activateProvider
    const first = activate(a.id)
    await held.started
    providersApiMock.activate.mockImplementationOnce(async () => {
      activeId = b.id
      throw new Error('response lost')
    })
    await expect(activate(b.id)).rejects.toThrow('response lost')
    held.release()
    await first
    expect(api.put).not.toHaveBeenCalled()
    expect(useProviderStore.getState().activeId).toBe(b.id)
    expect(providersApiMock.activate).toHaveBeenCalledTimes(2)
  })

  it('lets a new switch finish while reconciling a lost response', async () => {
    const { useProviderStore } = await import('./providerStore')
    const held = holdList()
    const activate = useProviderStore.getState().activateProvider
    providersApiMock.activate.mockRejectedValueOnce(new Error('lost'))
    const failed = expect(activate(a.id)).rejects.toThrow('lost')
    await held.started
    const next = activate(a.id)
    const dispatched = providersApiMock.activate.mock.calls.length
    held.release()
    await Promise.all([failed, next])
    expect(dispatched).toBe(2)
    expect(useProviderStore.getState().activeId).toBe(a.id)
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: a.models.main, expectedProviderId: a.id })
  })

  it('ignores a late current model response from a previous manual selection', async () => {
    const first = deferred<{ model: ReturnType<typeof model> }>()
    const reading = deferred<void>()
    vi.mocked(api.get).mockImplementationOnce(() => {
      reading.resolve()
      return first.promise
    })
    const old = useSettingsStore.getState().setModel('old')
    await reading.promise
    await useSettingsStore.getState().setModel('new')
    first.resolve({ model: model('old') })
    await old
    expect(useSettingsStore.getState().currentModel?.id).toBe('new')
    expect(api.put).toHaveBeenCalledTimes(2)
  })

  it('discards a pending choice on disconnect without blocking the new connection', async () => {
    const { useProviderStore } = await import('./providerStore')
    const hold = deferred<{ ok: true; modelSelectionCommitted: true; committedModelId: string }>()
    providersApiMock.activate.mockReturnValueOnce(hold.promise)
    const activate = useProviderStore.getState().activateProvider
    const onAccepted = vi.fn()
    const old = Promise.allSettled([
      activate(a.id, { isCurrent: () => true, onAccepted }),
      useSettingsStore.getState().setModel('obsolete'),
    ])
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(a.id)
    endConnection()
    activeModel = 'new-host-previous-default'
    await activate(b.id)
    hold.resolve({ ok: true, modelSelectionCommitted: true, committedModelId: a.models.main })
    expect((await old).map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(onAccepted).not.toHaveBeenCalled()
    expect(providersApiMock.list).toHaveBeenCalledOnce()
    expect(useProviderStore.getState().activeId).toBe(b.id)
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'b-main', expectedProviderId: b.id })
    expect(useSettingsStore.getState().currentModel?.id).toBe('b-main')
  })

  it('never writes to a different host after a delayed list, even for identical provider IDs', async () => {
    const { useProviderStore } = await import('./providerStore')
    const held = holdList()
    const onAccepted = vi.fn()
    const retired = useProviderStore.getState().activateProvider(a.id, { isCurrent: () => true, onAccepted })
    await held.started
    expect(onAccepted).toHaveBeenCalledOnce()
    endConnection()
    providers = [{ ...a, models: { ...a.models, main: 'other-host' } }]
    await useProviderStore.getState().fetchProviders()
    held.release()
    await retired
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(api.get).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
    expect(useProviderStore.getState().providers).toEqual(providers)
  })

  it('ignores an old model catalog even when its current model has already returned', async () => {
    const { useProviderStore } = await import('./providerStore')
    const hold = deferred<void>()
    const entered = deferred<void>()
    const get = vi.mocked(api.get).getMockImplementation()!
    vi.mocked(api.get).mockImplementation(async path => {
      const result = await get(path)
      if (path === '/api/models' && activeId === a.id) {
        entered.resolve()
        await hold.promise
      }
      return result
    })
    const first = useProviderStore.getState().activateProvider(a.id)
    await Promise.race([first, entered.promise])
    await useProviderStore.getState().activateProvider(b.id)
    hold.resolve()
    await first
    expect(useSettingsStore.getState()).toMatchObject({
      activeProviderName: b.id, currentModel: { id: 'b-main' }, availableModels: [{ id: 'b-main' }],
    })
  })
})

describe('phone provider activation', () => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  const saved = makeProvider({ apiKey: '', hasApiKey: true })

  beforeEach(async () => {
    vi.clearAllMocks()
    workspace.projectRoot = undefined
    workspace.remote = false
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState({ providers: [saved], hasLoadedProviders: true, activeId: saved.id })
    providersApiMock.authStatus.mockReset()
    providersApiMock.getOfficialModels.mockResolvedValue({ models: saved.models })
    providersApiMock.activate.mockResolvedValue({ ok: true })
    providersApiMock.activateOfficial.mockResolvedValue({ ok: true })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState(useProviderStore.getInitialState(), true)
  })

  it.each([
    ['claude-official', false],
    ['openai-official', true],
    ['grok-official', false],
    ['deepseek-account', true],
  ] as const)('checks %s on the paired host before activating and reads back its defaults', async (id, remote) => {
    workspace.remote = remote
    const { useProviderStore } = await import('./providerStore')
    const store = useProviderStore.getState()
    let allow!: (status: { hasAuth: boolean }) => void
    providersApiMock.authStatus.mockReturnValueOnce(new Promise(resolve => { allow = resolve }))
    const claude = id === 'claude-official'
    const activeId = claude ? null : id
    providersApiMock.list.mockResolvedValue({ providers: [saved], activeId })

    const pending = claude ? store.activateOfficial() : store.activateProvider(id)
    expect(providersApiMock.authStatus).toHaveBeenCalledExactlyOnceWith(id)
    expect(providersApiMock.activate).not.toHaveBeenCalled()
    expect(providersApiMock.activateOfficial).not.toHaveBeenCalled()
    allow({ hasAuth: true })
    await pending

    expect(providersApiMock.activate.mock.calls).toEqual(claude ? [] : [[id]])
    expect(providersApiMock.activateOfficial).toHaveBeenCalledTimes(claude ? 1 : 0)
    expect(useProviderStore.getState().activeId).toBe(activeId)
    expect(providersApiMock.getOfficialModels).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
    expect(settingsFetchAllMock).toHaveBeenCalledOnce()
  })

  it('rechecks a dialog after paired authorization and before dispatch', async () => {
    const { useProviderStore } = await import('./providerStore')
    const approval = deferred<{ hasAuth: boolean }>()
    providersApiMock.authStatus.mockReturnValueOnce(approval.promise)
    let current = true
    const onAccepted = vi.fn()
    const pending = useProviderStore.getState().activateProvider('openai-official', { isCurrent: () => current, onAccepted })
    expect(providersApiMock.authStatus).toHaveBeenCalledOnce()
    current = false
    approval.resolve({ hasAuth: true })
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(onAccepted).not.toHaveBeenCalled()
    expect(providersApiMock.activate).not.toHaveBeenCalled()
    expect(useProviderStore.getState().isActivating).toBe(false)
  })

  it.each([false, 'true', undefined])('leaves the current default intact when hasAuth is %j', async hasAuth => {
    const { useProviderStore } = await import('./providerStore')
    providersApiMock.authStatus.mockResolvedValueOnce({ hasAuth })
    await expect(useProviderStore.getState().activateOfficial()).rejects.toThrow()
    expect(useProviderStore.getState().activeId).toBe(saved.id)
    expect(providersApiMock.activateOfficial).not.toHaveBeenCalled()
    expect(providersApiMock.list).not.toHaveBeenCalled()
    expect(settingsFetchAllMock).not.toHaveBeenCalled()
  })

  it('does not replay a paired activation when the settings refresh fails', async () => {
    const { useProviderStore } = await import('./providerStore')
    const id = 'openai-official'
    providersApiMock.authStatus.mockResolvedValueOnce({ hasAuth: true })
    providersApiMock.list.mockResolvedValue({ providers: [saved], activeId: id })
    settingsFetchAllMock.mockRejectedValueOnce(new Error('offline'))
    await expect(useProviderStore.getState().activateProvider(id)).rejects.toThrow('offline')
    expect(useProviderStore.getState().activeId).toBe(id)
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(id)
    expect(providersApiMock.getOfficialModels).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
  })

  it.each([false, true])('requires the saved catalog approval before making a provider default (remote=%s)', async remote => {
    workspace.remote = remote
    const { useProviderStore } = await import('./providerStore')
    const account = { ...saved, id: 'account', hasApiKey: false, hasModelCatalog: true }
    const providers = [saved, account]
    useProviderStore.setState({ providers })
    providersApiMock.list.mockResolvedValue({ providers, activeId: account.id })
    const models = [{ id: account.models.main, name: 'Main', description: '', context: '' }]
    const catalog = vi.spyOn(modelsApi, 'catalog')
    const activate = () => useProviderStore.getState().activateProvider(account.id)
    for (const reply of [{ hasAuth: false, models }, { models }, { hasAuth: true, models: [] }]) {
      catalog.mockResolvedValueOnce(reply)
      await expect(activate()).rejects.toThrow()
      expect(useProviderStore.getState().activeId).toBe(saved.id)
      expect(providersApiMock.activate).not.toHaveBeenCalled()
      expect(api.put).not.toHaveBeenCalled()
    }
    const approved = { hasAuth: true, models }
    catalog.mockResolvedValueOnce(approved)
    await activate()
    expect(catalog).toHaveBeenLastCalledWith(account.id)
    expect(providersApiMock.authStatus).not.toHaveBeenCalled()
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(account.id)
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: account.models.main, expectedProviderId: account.id })
  })

  it('does not activate a paired account removed while an earlier model write was pending', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = { ...saved, id: 'account', hasApiKey: false, hasModelCatalog: true }
    useProviderStore.setState({ providers: [saved, account] })
    const prior = deferred<void>()
    vi.mocked(api.put).mockReturnValueOnce(prior.promise)
    const choice = modelsApi.setCurrent('manual')
    const pending = useProviderStore.getState().activateProvider(account.id)
    useProviderStore.setState({ providers: [saved] })
    prior.resolve()
    await choice
    await expect(pending).rejects.toThrow()
    expect(providersApiMock.activate).not.toHaveBeenCalled()
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'manual' })
    expect(useProviderStore.getState().activeId).toBe(saved.id)
  })

  it('retires a pending catalog approval without unlocking activation on the next connection', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = { ...saved, id: 'account', hasApiKey: false, hasModelCatalog: true }
    const approval = { hasAuth: true, models: [model(account.models.main)] }
    const old = deferred<typeof approval>()
    const current = deferred<typeof approval>()
    vi.spyOn(modelsApi, 'catalog').mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const activate = () => {
      useProviderStore.setState({ providers: [account], activeId: null })
      return useProviderStore.getState().activateProvider(account.id)
    }
    const retired = activate()
    endConnection()
    const next = activate()
    old.resolve(approval)
    await expect(retired).rejects.toThrow()
    expect(providersApiMock.activate).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
    expect(useProviderStore.getState().isActivating).toBe(true)
    providersApiMock.list.mockResolvedValue({ providers: [account], activeId: account.id })
    current.resolve(approval)
    await next
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(account.id)
    expect(useProviderStore.getState().isActivating).toBe(false)
  })

  it('rejects an authorized older LAN account whose main model is no longer delivered', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = makeProvider({
      id: 'older', apiKey: '', presetId: 'echoflowai',
      credentialSource: { kind: 'echoflow-main-free', tokenId: 'fake', tokenName: 'fixture', freeModels: ['extra'] },
    })
    useProviderStore.setState({ providers: [saved, account] })
    providersApiMock.authStatus.mockResolvedValueOnce({ hasAuth: true, source: 'none' })
    await expect(useProviderStore.getState().activateProvider(account.id)).rejects.toThrow()
    expect(providersApiMock.activate).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
    expect(useProviderStore.getState().activeId).toBe(saved.id)
  })

  it('checks an explicitly non-catalog provider even when a key is present and accepts keyless computer credentials', async () => {
    const { useProviderStore } = await import('./providerStore')
    const other = { ...saved, id: 'other', hasModelCatalog: false }
    useProviderStore.setState({ providers: [saved, other] })
    providersApiMock.authStatus.mockResolvedValueOnce({ hasAuth: false })
    await expect(useProviderStore.getState().activateProvider(other.id)).rejects.toThrow()
    expect(providersApiMock.activate).not.toHaveBeenCalled()
    const keyless = { ...other, hasApiKey: false }
    useProviderStore.setState({ providers: [saved, keyless] })
    providersApiMock.authStatus.mockResolvedValueOnce({ hasAuth: true, source: 'none' })
    providersApiMock.list.mockResolvedValue({ providers: [saved, keyless], activeId: other.id })
    await useProviderStore.getState().activateProvider(other.id)
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(other.id)
    expect(providersApiMock.authStatus.mock.calls).toEqual([[other.id], [other.id]])
  })

  it('skips automatic repair when an older paired host has already switched away from the listed provider', async () => {
    const { useProviderStore } = await import('./providerStore')
    const other = makeProvider({ id: 'other', name: 'Other' })
    const providers = [saved, other]
    providersApiMock.list.mockResolvedValueOnce({ providers, activeId: saved.id })
      .mockResolvedValue({ providers, activeId: other.id })
    activeModel = 'other-main'
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider: other, models: [model(activeModel)] })
    await useProviderStore.getState().activateProvider(saved.id)
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(saved.id)
    expect(api.put).not.toHaveBeenCalled()
    expect(useProviderStore.getState().activeId).toBe(other.id)
  })

  it('requires a saved key only for local activation and still sets the saved main model', async () => {
    const { useProviderStore } = await import('./providerStore')
    const legacy = makeProvider({ id: 'legacy', apiKey: '', hasApiKey: false })
    workspace.projectRoot = '/phone/project'
    useProviderStore.setState({ providers: [legacy, saved], activeId: null })
    const store = useProviderStore.getState()
    await expect(store.activateProvider(legacy.id)).rejects.toThrow()
    await expect(store.activateOfficial()).rejects.toThrow()
    expect(providersApiMock.activateOfficial).not.toHaveBeenCalled()
    expect(providersApiMock.activate).not.toHaveBeenCalled()
    providersApiMock.list.mockResolvedValue({ providers: [legacy, saved], activeId: saved.id })
    await store.activateProvider(saved.id)
    expect(providersApiMock.authStatus).not.toHaveBeenCalled()
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(saved.id)
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: saved.models.main, expectedProviderId: saved.id })
    expect(settingsFetchAllMock).toHaveBeenCalledOnce()
  })

  it('keeps saved providers on a paired host independent of the local key requirement', async () => {
    const { useProviderStore } = await import('./providerStore')
    const provider = makeProvider({ id: 'paired', apiKey: '', hasApiKey: false })
    providersApiMock.list.mockResolvedValue({ providers: [provider], activeId: provider.id })
    await useProviderStore.getState().activateProvider(provider.id)
    expect(providersApiMock.authStatus).not.toHaveBeenCalled()
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(provider.id)
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: provider.models.main, expectedProviderId: provider.id })
  })
})

describe('providerStore reorderProviders', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    chatStoreState.sessions = {}
    runtimeStoreState.selections = {}
    providersApiMock.list.mockResolvedValue({ providers: [], activeId: null })
  })

  it('optimistically applies the new order before the request resolves', async () => {
    const a = makeProvider({ id: 'a', name: 'A' })
    const b = makeProvider({ id: 'b', name: 'B' })
    const c = makeProvider({ id: 'c', name: 'C' })

    let resolveReorder: (value: { providers: SavedProvider[]; providerOrder?: string[] }) => void = () => {}
    providersApiMock.reorder.mockReturnValue(
      new Promise((resolve) => {
        resolveReorder = resolve
      }),
    )

    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState({ providers: [a, b, c], activeId: null })

    const promise = useProviderStore.getState().reorderProviders(['c', 'a', 'b'])

    // Optimistic update is visible immediately, before the API resolves.
    expect(useProviderStore.getState().providers.map((p) => p.id)).toEqual(['c', 'a', 'b'])

    resolveReorder({ providers: [c, a, b] })
    await promise

    expect(providersApiMock.reorder).toHaveBeenCalledWith(['c', 'a', 'b'])
    expect(useProviderStore.getState().providers.map((p) => p.id)).toEqual(['c', 'a', 'b'])
  })

  it('optimistically applies full display order including built-in providers', async () => {
    const a = makeProvider({ id: 'a', name: 'A' })
    const b = makeProvider({ id: 'b', name: 'B' })
    providersApiMock.reorder.mockResolvedValue({
      providers: [b, a],
      providerOrder: ['openai-official', 'b', 'claude-official', 'a', 'grok-official', 'deepseek-account'],
    })

    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState({
      providers: [a, b],
      providerOrder: ['a', 'b', 'claude-official', 'openai-official', 'grok-official', 'deepseek-account'],
      activeId: null,
    })

    const reordered = ['openai-official', 'b', 'claude-official', 'a', 'grok-official', 'deepseek-account']
    await useProviderStore.getState().reorderProviders(reordered)

    expect(providersApiMock.reorder).toHaveBeenCalledWith(reordered)
    expect(useProviderStore.getState().providerOrder).toEqual(reordered)
    expect(useProviderStore.getState().providers.map((p) => p.id)).toEqual(['b', 'a'])
  })

  it('keeps the dragged order and active provider after settings refetches the list', async () => {
    const a = makeProvider({ id: 'a', name: 'A' })
    const b = makeProvider({ id: 'b', name: 'B' })
    const draggedOrder = ['openai-official', 'b', 'claude-official', 'a', 'grok-official', 'deepseek-account']
    providersApiMock.reorder.mockResolvedValue({ providers: [b, a], providerOrder: draggedOrder })
    providersApiMock.list.mockResolvedValue({ providers: [b, a], activeId: a.id, providerOrder: draggedOrder })

    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState({
      providers: [a, b],
      providerOrder: ['a', 'b', 'claude-official', 'openai-official', 'grok-official', 'deepseek-account'],
      activeId: a.id,
    })

    await useProviderStore.getState().reorderProviders(draggedOrder)
    expect(providersApiMock.reorder).toHaveBeenCalledWith(draggedOrder)
    expect(useProviderStore.getState().activeId).toBe(a.id)
    // Closing and reopening Settings mounts the page and calls fetchProviders again.
    await useProviderStore.getState().fetchProviders()

    expect(useProviderStore.getState().providerOrder).toEqual(draggedOrder)
    expect(useProviderStore.getState().providers.map((p) => p.id)).toEqual(['b', 'a'])
    expect(useProviderStore.getState().activeId).toBe(a.id)
  })

  it('falls back to saved providers plus built-ins when an older server omits providerOrder', async () => {
    const a = makeProvider({ id: 'a', name: 'A' })
    const b = makeProvider({ id: 'b', name: 'B' })
    providersApiMock.list.mockResolvedValue({ providers: [b, a], activeId: a.id })

    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState({
      providers: [],
      providerOrder: ['openai-official', 'claude-official', 'grok-official', 'deepseek-account'],
      activeId: null,
    })

    await useProviderStore.getState().fetchProviders()

    expect(useProviderStore.getState().providerOrder).toEqual([
      'b', 'a', 'claude-official', 'openai-official', 'grok-official', 'deepseek-account',
    ])
    expect(useProviderStore.getState().providers.map((p) => p.id)).toEqual(['b', 'a'])
    expect(useProviderStore.getState().activeId).toBe(a.id)
  })

  it('rolls back to the previous order when the request fails', async () => {
    const a = makeProvider({ id: 'a', name: 'A' })
    const b = makeProvider({ id: 'b', name: 'B' })
    providersApiMock.reorder.mockRejectedValue(new Error('network down'))

    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState({ providers: [a, b], activeId: null })

    await useProviderStore.getState().reorderProviders(['b', 'a'])

    // Rolls back to the pre-drag order and surfaces the error.
    expect(useProviderStore.getState().providers.map((p) => p.id)).toEqual(['a', 'b'])
    expect(useProviderStore.getState().error).toBe('network down')
  })

  it('refetches instead of reordering when the id set is stale', async () => {
    const a = makeProvider({ id: 'a', name: 'A' })
    const b = makeProvider({ id: 'b', name: 'B' })
    providersApiMock.list.mockResolvedValue({ providers: [a, b], activeId: null })

    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState({ providers: [a, b], activeId: null })

    // Only one id supplied — the list changed under us, so don't persist a bad order.
    await useProviderStore.getState().reorderProviders(['a'])

    expect(providersApiMock.reorder).not.toHaveBeenCalled()
    expect(providersApiMock.list).toHaveBeenCalled()
  })
})

describe('providerStore cc-switch import', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    chatStoreState.sessions = {}
    runtimeStoreState.selections = {}
    providersApiMock.list.mockResolvedValue({ providers: [], activeId: null })
  })

  it('returns the scan result untouched', async () => {
    const scan = {
      available: true,
      source: 'json' as const,
      configDir: '/Users/tester/.cc-switch',
      candidates: [],
    }
    providersApiMock.scanCcSwitch.mockResolvedValue(scan)

    const { useProviderStore } = await import('./providerStore')

    await expect(useProviderStore.getState().scanCcSwitch()).resolves.toEqual(scan)
  })

  it('refreshes the provider list through the shared path after importing', async () => {
    const imported = makeProvider({ id: 'imported-1', name: 'Imported' })
    providersApiMock.importCcSwitch.mockResolvedValue({ imported: [imported], skipped: [] })
    providersApiMock.list.mockResolvedValue({ providers: [imported], activeId: null })

    const { useProviderStore } = await import('./providerStore')
    const result = await useProviderStore.getState().importCcSwitch(['source-1'])

    expect(providersApiMock.importCcSwitch).toHaveBeenCalledWith(['source-1'])
    expect(providersApiMock.list).toHaveBeenCalled()
    expect(result.imported).toEqual([imported])
    expect(useProviderStore.getState().providers).toEqual([imported])
  })

  // Refetching after a wholly skipped import would only churn the list and drop
  // any in-flight optimistic order for nothing.
  it('skips the refresh when the server imported nothing', async () => {
    providersApiMock.importCcSwitch.mockResolvedValue({
      imported: [],
      skipped: [{ sourceId: 'source-1', reason: 'no-api-key' }],
    })

    const { useProviderStore } = await import('./providerStore')
    const result = await useProviderStore.getState().importCcSwitch(['source-1'])

    expect(providersApiMock.list).not.toHaveBeenCalled()
    expect(result.skipped).toHaveLength(1)
  })

  it('propagates an import failure to the caller instead of swallowing it', async () => {
    providersApiMock.importCcSwitch.mockRejectedValue(new Error('config locked'))

    const { useProviderStore } = await import('./providerStore')

    await expect(useProviderStore.getState().importCcSwitch(['source-1'])).rejects.toThrow('config locked')
    expect(providersApiMock.list).not.toHaveBeenCalled()
  })
})

describe('providerStore fetchModels', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    providersApiMock.list.mockResolvedValue({ providers: [], activeId: null })
  })

  it('passes the typed request through and returns the model list', async () => {
    providersApiMock.fetchModels.mockResolvedValue({
      ok: true,
      models: [{ id: 'gpt-5', ownedBy: 'openai' }],
      endpoint: 'https://api.example.invalid/v1/models',
    })

    const { useProviderStore } = await import('./providerStore')
    const result = await useProviderStore.getState().fetchModels({
      baseUrl: 'https://api.example.invalid',
      apiKey: 'sk-test',
    })

    expect(providersApiMock.fetchModels).toHaveBeenCalledWith({
      baseUrl: 'https://api.example.invalid',
      apiKey: 'sk-test',
    })
    expect(result).toEqual(expect.objectContaining({ ok: true }))
  })

  // An upstream failure is a resolved `ok: false`, not a rejection — resolving
  // it as an error would hide the code the UI switches on.
  it('resolves an upstream failure rather than throwing', async () => {
    providersApiMock.fetchModels.mockResolvedValue({
      ok: false,
      errorCode: 'auth-failed',
      message: '401 Unauthorized',
      httpStatus: 401,
      endpointsTried: ['https://api.example.invalid/v1/models'],
    })

    const { useProviderStore } = await import('./providerStore')
    const result = await useProviderStore.getState().fetchModels({
      baseUrl: 'https://api.example.invalid',
      apiKey: 'sk-bad',
    })

    expect(result).toEqual(expect.objectContaining({ ok: false, errorCode: 'auth-failed' }))
  })
})
