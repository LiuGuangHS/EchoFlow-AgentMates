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

function siHubProvider(grantId?: string): SavedProvider {
  return makeProvider({
    apiKey: '', presetId: 'echoflowsihub',
    credentialSource: {
      kind: 'echoflowsihub-app-oauth', subject: 'same', bindingId: 'channel', grantId,
      models: ['model-main', 'extra'].map(id => ({ id, protocol: 'openai_responses' as const })),
    },
  })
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
  beforeEach(async () => {
    const { useProviderStore } = await import('./providerStore')
    useProviderStore.setState(useProviderStore.getInitialState(), true)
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

  it('ignores a late list and keeps retired OAuth selections until the user chooses a replacement', async () => {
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
    const retired = { providerId: provider.id, modelId: 'removed' }
    runtimeStoreState.selections = { idle: retired, __draft__: retired }
    chatStoreState.sessions = { idle: { connectionState: 'connected', chatState: 'idle' } }
    useProviderStore.setState({ providers: [before], activeId: provider.id, hasLoadedProviders: true })
    let resolveList!: (value: { providers: SavedProvider[]; activeId: string }) => void
    providersApiMock.list.mockReturnValueOnce(new Promise(resolve => { resolveList = resolve }))
    const previous = useProviderStore.getState().fetchProviders()
    await vi.dynamicImportSettled()
    providersApiMock.list.mockResolvedValue({ providers: [fresh], activeId: provider.id })
    await useProviderStore.getState().fetchProviders()
    resolveList({ providers: [before], activeId: provider.id })
    await previous
    expect(useProviderStore.getState().providers).toEqual([fresh])
    expect(setSelectionMock).not.toHaveBeenCalled()
    expect(setSessionRuntimeMock).not.toHaveBeenCalled()
    expect(runtimeStoreState.selections).toEqual({ idle: retired, __draft__: retired })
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

  it.each(['before receipt', 'after receipt', 'rejected edit'])(
    'reconciles each restored selection once when first load overlaps an edit (%s)', async timing => {
      const { useProviderStore } = await import('./providerStore')
      const flags = { main: true, fable: false, haiku: false, sonnet: false, opus: false }
      const edited = makeProvider({ model1mSupport: flags })
      const other = makeProvider({ id: 'provider-b', model1mSupport: flags })
      const result = { providers: [edited, other], activeId: edited.id }
      const first = deferred<typeof result>()
      const receipt = deferred<void>()
      providersApiMock.list.mockReturnValueOnce(first.promise).mockResolvedValue(result)
      providersApiMock.update.mockImplementationOnce(async () => {
        await receipt.promise
        if (timing === 'rejected edit') throw new Error('edit rejected')
        return { provider: edited, modelSelectionCommitted: true }
      })
      for (const provider of result.providers) {
        chatStoreState.sessions[provider.id] = { connectionState: 'connected', chatState: 'idle' }
        runtimeStoreState.selections[provider.id] = { providerId: provider.id, modelId: provider.models.main }
      }
      const publish = (id: string, selection: typeof runtimeStoreState.selections[string]) => {
        runtimeStoreState.selections[id] = selection
      }
      setSelectionMock.mockImplementationOnce(publish).mockImplementationOnce(publish)
      const loading = useProviderStore.getState().fetchProviders()
      // Leave just the list response pending, with the chat store already loaded.
      await vi.dynamicImportSettled()
      const saving = useProviderStore.getState().updateProvider(edited.id, { model1mSupport: flags })
      if (timing !== 'after receipt') {
        first.resolve(result)
        await loading
        expect(setSessionRuntimeMock).toHaveBeenCalledWith(other.id, expect.anything())
      }
      receipt.resolve()
      if (timing === 'rejected edit') await expect(saving).rejects.toThrow('edit rejected')
      else await saving
      if (timing === 'after receipt') {
        first.resolve(result)
        await loading
      }
      expect(useProviderStore.getState()).toMatchObject({ ...result, isLoading: false, error: null })
      for (const provider of result.providers) {
        const selection = { providerId: provider.id, modelId: 'model-main[1m]' }
        expect(setSessionRuntimeMock).toHaveBeenCalledWith(provider.id, selection)
        expect(runtimeStoreState.selections[provider.id]).toEqual(selection)
      }
      expect(setSelectionMock).toHaveBeenCalledTimes(2)
      expect(setSessionRuntimeMock).toHaveBeenCalledTimes(2)
      expect(providersApiMock.update).toHaveBeenCalledOnce()
    },
  )

  it('reapplies an unchanged model once when a newer first list supersedes the key edit read', async () => {
    const { useProviderStore } = await import('./providerStore')
    const provider = makeProvider()
    const selection = { providerId: provider.id, modelId: provider.models.opus }
    runtimeStoreState.selections = { idle: selection }
    chatStoreState.sessions = { idle: { connectionState: 'connected', chatState: 'idle' } }
    const result = { providers: [provider], activeId: provider.id }
    const entered = deferred<void>()
    const first = deferred<typeof result>()
    const last = deferred<typeof result>()
    providersApiMock.update.mockResolvedValueOnce({ provider })
    providersApiMock.list.mockImplementationOnce(() => {
      entered.resolve()
      return first.promise
    }).mockReturnValueOnce(last.promise)
    const saving = useProviderStore.getState().updateProvider(provider.id, { apiKey: 'rotated' })
    await entered.promise
    await vi.dynamicImportSettled()
    const latest = useProviderStore.getState().fetchProviders()
    first.resolve(result)
    await saving
    expect(setSessionRuntimeMock).not.toHaveBeenCalled()
    last.resolve(result)
    await latest
    expect(setSessionRuntimeMock).toHaveBeenCalledExactlyOnceWith('idle', selection)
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

  it.each(['reauthorized', 'rejected'])('does not assign a refreshed grant to a %s session', async reason => {
    const { useProviderStore } = await import('./providerStore')
    const { providerIntent, setProviderIntent } = await import('../lib/runtimeSelection')
    const source = {
      kind: 'echoflowsihub-app-oauth' as const, subject: 'same', bindingId: 'binding', grantId: crypto.randomUUID(),
      models: ['model-main', 'new'].map(id => ({ id, protocol: 'openai_responses' as const })),
    }
    const previous = makeProvider({ credentialSource: source })
    const next = {
      ...previous, models: { ...previous.models, main: 'new' },
      credentialSource: { ...source, grantId: crypto.randomUUID() },
    }
    const choice = { providerId: previous.id, modelId: previous.models.main }
    setProviderIntent(choice, reason === 'rejected' ? 'rejected' : providerIntent(previous))
    useProviderStore.setState({ hasLoadedProviders: true, providers: [previous], activeId: null })
    providersApiMock.list.mockResolvedValue({ providers: [next], activeId: null })
    chatStoreState.sessions = { idle: { connectionState: 'connected', chatState: 'idle' } }
    runtimeStoreState.selections = { idle: choice }
    await useProviderStore.getState().fetchProviders()
    expect(setSelectionMock).not.toHaveBeenCalled()
    expect(setSessionRuntimeMock).not.toHaveBeenCalled()
  })

  it('refreshes the active catalog without rebinding an existing idle session to a different grant', async () => {
    const { useProviderStore } = await import('./providerStore')
    const before = siHubProvider('before')
    const after = { ...siHubProvider('after'), models: { ...before.models, main: 'extra' } }
    useProviderStore.setState({ providers: [before], activeId: before.id, hasLoadedProviders: true })
    providersApiMock.list.mockResolvedValue({ providers: [after], activeId: after.id })
    activeModel = 'extra'
    chatStoreState.sessions = { idle: { connectionState: 'connected', chatState: 'idle' } }
    await useProviderStore.getState().fetchProviders()
    expect(useSettingsStore.getState()).toMatchObject({ modelCatalogGrantId: 'after', currentModel: { id: 'extra' } })
    expect(setSelectionMock).not.toHaveBeenCalled()
    expect(setSessionRuntimeMock).not.toHaveBeenCalled()
  })

  it('keeps explicit free model selections across reload and removal until the user chooses a replacement', async () => {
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
    expect(useProviderStore.getState().providers).toEqual([changed])
    expect(setSelectionMock).not.toHaveBeenCalled()
    expect(setSessionRuntimeMock).not.toHaveBeenCalled()
    for (const sessionId of ['idle', 'offline', '__draft__', 'busy']) {
      expect(runtimeStoreState.selections[sessionId]).toEqual({
        providerId: provider.id, modelId: 'free-b', effortLevel: 'high',
      })
    }
    expect(settingsFetchAllMock).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('recommends a delivered free model only to an idle connected session without a choice', async () => {
    const { useProviderStore } = await import('./providerStore')
    const source = { kind: 'echoflow-main-free' as const, tokenId: '9', tokenName: 'fixture', freeModels: ['free-a'] }
    const previous = makeProvider({ credentialSource: source })
    const changed = {
      ...previous, models: { ...previous.models, main: 'retired' },
      credentialSource: { ...source, freeModels: ['free-new'] },
    }
    chatStoreState.sessions = {
      idle: { connectionState: 'connected', chatState: 'idle' },
      selected: { connectionState: 'connected', chatState: 'idle' },
      offline: { connectionState: 'disconnected', chatState: 'idle' },
      busy: { connectionState: 'connected', chatState: 'streaming' },
    }
    runtimeStoreState.selections = { selected: { providerId: previous.id, modelId: 'free-a' } }
    useProviderStore.setState({ providers: [previous], activeId: previous.id, hasLoadedProviders: true })
    providersApiMock.list.mockResolvedValue({ providers: [changed], activeId: changed.id })
    activeModel = 'free-new'
    await useProviderStore.getState().fetchProviders()
    const firstUse = { providerId: changed.id, modelId: 'free-new' }
    expect(setSelectionMock).toHaveBeenCalledExactlyOnceWith('idle', firstUse)
    expect(setSessionRuntimeMock).toHaveBeenCalledExactlyOnceWith('idle', firstUse)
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

  it('reads the actual picker model when only the active provider ID changes', async () => {
    const { useProviderStore } = await import('./providerStore')
    const { resolveActiveProviderRuntimeSelection } = await import('../lib/runtimeSelection')
    const next = { ...siHubProvider('grant'), editRevision: 'a'.repeat(64) }
    const previous = { ...b, editRevision: 'b'.repeat(64) }
    providers = [next, previous]
    useProviderStore.setState({ providers })
    useSettingsStore.setState({
      currentModel: model(activeModel), modelCatalogProviderId: previous.id, modelCatalogRevision: previous.editRevision,
    })
    activeId = next.id
    activeModel = 'extra'
    vi.spyOn(modelsApi, 'list').mockResolvedValue({
      provider: { id: next.id, name: next.name }, models: [model(next.models.main), model(activeModel)],
    })
    const read = Promise.withResolvers<Awaited<ReturnType<typeof modelsApi.getCurrent>>>()
    const entered = deferred<void>()
    vi.spyOn(modelsApi, 'getCurrent').mockImplementationOnce(() => {
      entered.resolve()
      return read.promise
    })
    const refreshing = useProviderStore.getState().fetchProviders()
    await Promise.race([entered.promise, refreshing])
    const loading = useProviderStore.getState().isLoading
    read.resolve({ providerId: next.id, model: model(activeModel) })
    await refreshing
    const settings = useSettingsStore.getState()
    expect(loading).toBe(true)
    expect(useProviderStore.getState()).toMatchObject({ activeId: next.id, isLoading: false, error: null })
    expect(settings).toMatchObject({
      modelCatalogProviderId: next.id, modelCatalogGrantId: 'grant', modelCatalogRevision: next.editRevision,
      activeProviderName: next.name, currentModel: { id: activeModel },
    })
    expect(resolveActiveProviderRuntimeSelection(activeId, settings.activeProviderName, providers, settings.currentModel?.id))
      .toEqual({ providerId: next.id, modelId: 'extra' })
    expect(modelsApi.getCurrent).toHaveBeenCalledOnce()
    expect(api.put).not.toHaveBeenCalled()
    expect(providersApiMock.activate).not.toHaveBeenCalled()
  })

  it('retries only the unconfirmed catalog after a failed active-ID switch read on an older host', async () => {
    const { useProviderStore } = await import('./providerStore')
    activeId = a.id
    activeModel = a.models.sonnet
    const current = vi.spyOn(modelsApi, 'getCurrent').mockRejectedValueOnce(new Error('missing current model'))
    await useProviderStore.getState().fetchProviders()
    expect(useProviderStore.getState()).toMatchObject({ activeId, error: 'missing current model', isLoading: false })
    expect(useSettingsStore.getState().currentModel).toBeNull()
    await useProviderStore.getState().fetchProviders()
    expect(useSettingsStore.getState()).toMatchObject({ currentModel: { id: activeModel }, modelCatalogProviderId: a.id })
    expect(useProviderStore.getState()).toMatchObject({ error: null, isLoading: false })
    expect(current).toHaveBeenCalledTimes(2)
    expect(api.put).not.toHaveBeenCalled()
    expect(providersApiMock.activate).not.toHaveBeenCalled()
  })

  it('keeps the newest read when another list observes the same active-ID switch during confirmation', async () => {
    const { useProviderStore } = await import('./providerStore')
    activeId = a.id
    activeModel = a.models.opus
    const entered = deferred<void>()
    const first = deferred<Awaited<ReturnType<typeof modelsApi.getCurrent>>>()
    vi.spyOn(modelsApi, 'getCurrent').mockImplementationOnce(() => {
      entered.resolve()
      return first.promise
    })
    const pending = useProviderStore.getState().fetchProviders()
    await Promise.race([entered.promise, pending])
    await useProviderStore.getState().fetchProviders()
    const observed = useSettingsStore.getState().currentModel?.id
    first.resolve({ model: model(a.models.main), providerId: a.id })
    await pending
    expect(observed).toBe(activeModel)
    expect(useSettingsStore.getState().currentModel?.id).toBe(activeModel)
    expect(api.put).not.toHaveBeenCalled()
  })

  it('retires the failed catalog read on reset before loading an unrelated default', async () => {
    const { useProviderStore, reloadProviderDefaults } = await import('./providerStore')
    activeId = a.id
    const current = vi.spyOn(modelsApi, 'getCurrent').mockRejectedValueOnce(new Error('offline'))
    await useProviderStore.getState().fetchProviders()
    expect(useProviderStore.getState().error).toBe('offline')
    useProviderStore.setState(useProviderStore.getInitialState(), true)
    const choice = model('already-selected')
    useSettingsStore.setState({ modelCatalogProviderId: null, currentModel: choice })
    providersApiMock.list.mockResolvedValue({ providers: [a], activeId: null })
    await useProviderStore.getState().fetchProviders()
    expect(await reloadProviderDefaults(undefined, a.id)).toBe(true)
    expect(useSettingsStore.getState().currentModel).toBe(choice)
    expect(current).toHaveBeenCalledOnce()
  })

  it('discards an older explicit default read even when both lists have the same active provider', async () => {
    const { reloadProviderDefaults } = await import('./providerStore')
    const first = deferred<Awaited<ReturnType<typeof modelsApi.getCurrent>>>()
    const entered = deferred<void>()
    const current = vi.spyOn(modelsApi, 'getCurrent').mockImplementationOnce(() => {
      entered.resolve()
      return first.promise
    })
    const stale = reloadProviderDefaults()
    await entered.promise
    activeModel = b.models.opus
    expect(await reloadProviderDefaults()).toBe(true)
    first.resolve({ providerId: b.id, model: model('former') })
    expect(await stale).toBe(false)
    expect(useSettingsStore.getState().currentModel?.id).toBe(activeModel)
    expect(current).toHaveBeenCalledTimes(2)
  })

  it('keeps activation pending from the queue through the final read and retries only the unconfirmed model read', async () => {
    const { useProviderStore, reloadProviderDefaults } = await import('./providerStore')
    const { queueModelWrite } = await import('../api/models')
    const account = { ...a, editRevision: 'a'.repeat(64) }
    providers = [account, b]
    useProviderStore.setState({ providers })
    useSettingsStore.setState({ currentModel: model('previous') })
    const hold = deferred<void>()
    const earlier = queueModelWrite(() => hold.promise)
    const entered = deferred<void>()
    const read = deferred<void>()
    providersApiMock.activate.mockImplementationOnce(async () => {
      activeId = account.id
      activeModel = account.models.main
      return { ok: true, modelSelectionCommitted: true }
    })
    vi.spyOn(modelsApi, 'getCurrent').mockImplementationOnce(async () => {
      entered.resolve()
      await read.promise
      throw new Error('read failed')
    })
    const activation = useProviderStore.getState().activateProvider(account.id)
    const queued = useSettingsStore.getState().modelSelectionPending
    hold.resolve()
    await earlier
    await entered.promise
    const confirming = useSettingsStore.getState().modelSelectionPending
    read.resolve()
    await expect(activation).rejects.toThrow('read failed')
    expect([queued, confirming]).toEqual([true, true])
    expect(useSettingsStore.getState()).toMatchObject({ modelSelectionPending: false, currentModel: null })
    expect(await reloadProviderDefaults()).toBe(true)
    expect(useSettingsStore.getState().currentModel?.id).toBe(activeModel)
    expect(providersApiMock.activate).toHaveBeenCalledOnce()
    expect(api.put).not.toHaveBeenCalled()
  })

  it.each(['picker', 'activation'])('retires the old model when a versioned %s response is lost on the same provider', async kind => {
    const { useProviderStore, reloadProviderDefaults } = await import('./providerStore')
    const account = { ...b, editRevision: 'a'.repeat(64) }
    providers = [a, account]
    useProviderStore.setState({ providers })
    useSettingsStore.setState({
      currentModel: model(activeModel), modelCatalogProviderId: account.id, modelCatalogRevision: account.editRevision,
    })
    const selectModelId = account.models.opus
    const lost = async () => {
      activeModel = selectModelId
      throw new Error('response lost')
    }
    if (kind === 'picker') vi.mocked(api.put).mockImplementationOnce(lost)
    else providersApiMock.activate.mockImplementationOnce(lost)
    const write = kind === 'picker'
      ? useSettingsStore.getState().setModel(selectModelId)
      : useProviderStore.getState().activateProvider(account.id, { selectModelId })
    await expect(write).rejects.toThrow('response lost')
    expect(useSettingsStore.getState()).toMatchObject({ currentModel: null, modelSelectionPending: false })
    expect(await reloadProviderDefaults()).toBe(true)
    expect(useSettingsStore.getState().currentModel?.id).toBe(selectModelId)
    expect(api.put).toHaveBeenCalledTimes(kind === 'picker' ? 1 : 0)
    expect(providersApiMock.activate).toHaveBeenCalledTimes(kind === 'activation' ? 1 : 0)
  })

  it('keeps the prior model out of a versioned activation whose requested model was not confirmed', async () => {
    const { useProviderStore, reloadProviderDefaults } = await import('./providerStore')
    const account = { ...b, editRevision: 'a'.repeat(64) }
    providers = [a, account]
    useProviderStore.setState({ providers })
    providersApiMock.activate.mockResolvedValueOnce({ ok: true, modelSelectionCommitted: true })
    const onAccepted = vi.fn()
    const selectModelId = account.models.opus
    await expect(useProviderStore.getState().activateProvider(account.id, { selectModelId, onAccepted }))
      .rejects.toMatchObject({ name: 'ProviderRefreshError' })
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(useSettingsStore.getState()).toMatchObject({ modelSelectionPending: false, currentModel: null })
    activeModel = selectModelId
    await reloadProviderDefaults()
    expect(useSettingsStore.getState().currentModel?.id).toBe(selectModelId)
    expect(providersApiMock.activate).toHaveBeenCalledOnce()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('keeps the displayed revision through activation, old-host model repair and a subsequent picker write', async () => {
    const { useProviderStore } = await import('./providerStore')
    const expectedRevision = 'a'.repeat(64)
    const account = { ...siHubProvider('grant'), editRevision: expectedRevision }
    providers = [account, b]
    useProviderStore.setState({ providers })
    await useProviderStore.getState().activateProvider(account.id, {
      expectedGrantId: 'grant', expectedRevision, selectModelId: 'extra',
    })
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(account.id, 'extra', 'grant', expectedRevision)
    expect(useSettingsStore.getState()).toMatchObject({
      modelCatalogRevision: expectedRevision, modelCatalogGrantId: 'grant', currentModel: { id: 'extra' },
    })
    await useSettingsStore.getState().setModel('model-main')
    const target = { expectedProviderId: account.id, expectedGrantId: 'grant', expectedRevision }
    expect(vi.mocked(api.put).mock.calls).toStrictEqual([
      ['/api/models/current', { ...target, modelId: 'extra' }],
      ['/api/models/current', { ...target, modelId: 'model-main' }],
    ])
    endConnection()
    expect(useSettingsStore.getState().modelCatalogRevision).toBeUndefined()
  })

  it.each(['rendered', 'queued', 'in flight'])('rejects a same-ID revision change while activation is %s', async when => {
    const { useProviderStore } = await import('./providerStore')
    const { queueModelWrite } = await import('../api/models')
    const before = { ...a, editRevision: 'a'.repeat(64) }
    const after = { ...a, editRevision: 'b'.repeat(64) }
    providers = [after, b]
    useProviderStore.setState({ providers: when === 'rendered' ? providers : [before, b] })
    const hold = deferred<void>()
    const pending = when === 'queued' ? queueModelWrite(() => hold.promise) : undefined
    if (when === 'in flight') providersApiMock.activate.mockReturnValueOnce(hold.promise)
    const onAccepted = vi.fn()
    const activation = useProviderStore.getState().activateProvider(a.id, {
      onAccepted, ...(when === 'rendered' && { expectedRevision: before.editRevision }),
    })
    useProviderStore.setState({ providers })
    hold.resolve()
    await pending
    await expect(activation).rejects.toMatchObject({ status: 409, body: { error: 'CONFLICT' } })
    expect(providersApiMock.activate.mock.calls).toStrictEqual(
      when === 'in flight' ? [[a.id, undefined, undefined, before.editRevision]] : [],
    )
    expect(useProviderStore.getState().activeId).toBe(b.id)
    expect(onAccepted).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('does not repair a selected model onto a replacement revision after an acknowledged activation', async () => {
    const { useProviderStore } = await import('./providerStore')
    const before = { ...a, editRevision: 'a'.repeat(64) }
    const after = { ...a, editRevision: 'b'.repeat(64) }
    providers = [after, b]
    useProviderStore.setState({ providers: [before, b] })
    const onAccepted = vi.fn()
    const activation = useProviderStore.getState().activateProvider(a.id, {
      selectModelId: a.models.opus, expectedRevision: before.editRevision, onAccepted,
    })
    await expect(activation).rejects.toMatchObject({ status: 409, body: { error: 'CONFLICT' } })
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(a.id, a.models.opus, undefined, before.editRevision)
    expect(api.put).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().modelCatalogRevision).toBe(after.editRevision)
  })

  it('refreshes an active revision after a rejected picker PUT and never replays the choice', async () => {
    const { useProviderStore } = await import('./providerStore')
    const before = { ...b, editRevision: 'a'.repeat(64) }
    const after = { ...b, editRevision: 'b'.repeat(64) }
    providers = [a, after]
    useProviderStore.setState({ providers: [a, before] })
    useSettingsStore.setState({ modelCatalogProviderId: b.id, modelCatalogRevision: before.editRevision })
    vi.mocked(api.put).mockRejectedValueOnce(new ApiError(409, { error: 'CONFLICT' }))
    await expect(useSettingsStore.getState().setModel('chosen')).rejects.toMatchObject({ status: 409 })
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', {
      modelId: 'chosen', expectedProviderId: b.id, expectedRevision: before.editRevision,
    })
    expect(providersApiMock.list).toHaveBeenCalledOnce()
    expect(vi.mocked(api.get).mock.calls).toStrictEqual([['/api/models'], ['/api/models/current']])
    expect(useSettingsStore.getState()).toMatchObject({ modelCatalogRevision: after.editRevision, currentModel: { id: activeModel } })
  })

  it.each(['model', 'effort'])('rechecks the provider revision just before a queued %s write', async kind => {
    const { useProviderStore } = await import('./providerStore')
    const { queueModelWrite } = await import('../api/models')
    const before = { ...b, editRevision: 'a'.repeat(64) }
    const after = { ...b, editRevision: 'b'.repeat(64) }
    useProviderStore.setState({ providers: [a, before] })
    useSettingsStore.setState({ currentModel: model(b.models.main) })
    const hold = deferred<void>()
    const pending = queueModelWrite(() => hold.promise)
    const settings = useSettingsStore.getState()
    const choice = kind === 'model' ? settings.setModel('picked') : settings.setEffort('high', b.id, before.editRevision)
    providers = [a, after]
    useProviderStore.setState({ providers })
    hold.resolve()
    await pending
    if (kind === 'model') await expect(choice).rejects.toMatchObject({ status: 409, body: { error: 'CONFLICT' } })
    else await choice
    expect(api.put).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().effortLevel).toBe(settings.effortLevel)
  })

  it.each([undefined, 'new-grant'])('pins the activation, old-host repair and picker to the displayed grant %s', async grantId => {
    const { useProviderStore } = await import('./providerStore')
    const account = siHubProvider(grantId)
    providers = [account, b]
    useProviderStore.setState({ providers })
    await useProviderStore.getState().activateProvider(account.id)
    const expectedGrantId = grantId ?? null
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(account.id, undefined, expectedGrantId)
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', {
      modelId: 'model-main', expectedProviderId: account.id, expectedGrantId,
    })
    expect(useSettingsStore.getState()).toMatchObject({
      modelCatalogProviderId: account.id, modelCatalogGrantId: expectedGrantId, currentModel: { id: 'model-main' },
    })
    await useSettingsStore.getState().setModel('extra')
    expect(api.put).toHaveBeenLastCalledWith('/api/models/current', {
      modelId: 'extra', expectedProviderId: account.id, expectedGrantId,
    })
    endConnection()
    expect(useSettingsStore.getState().modelCatalogGrantId).toBeUndefined()
  })

  it('sends the selected model and the displayed grant together and never downgrades a rejection', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = siHubProvider('displayed')
    providers = [account, b]
    useProviderStore.setState({ providers })
    const rejected = new ApiError(409, { error: 'grant_changed' })
    providersApiMock.activate.mockRejectedValueOnce(rejected)
    const request = { isCurrent: () => true, onAccepted: vi.fn(), selectModelId: 'extra', expectedGrantId: 'displayed' }
    await expect(useProviderStore.getState().activateProvider(account.id, request)).rejects.toBe(rejected)
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(account.id, 'extra', 'displayed')
    expect(request.onAccepted).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('accepts the settings card grant without requiring dialog callbacks', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = siHubProvider('displayed')
    providers = [account, b]
    useProviderStore.setState({ providers })
    activeModel = account.models.main
    await useProviderStore.getState().activateProvider(account.id, { expectedGrantId: 'displayed' })
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(account.id, undefined, 'displayed')
    expect(useSettingsStore.getState().modelCatalogGrantId).toBe('displayed')
    expect(api.put).not.toHaveBeenCalled()
  })

  it('binds an uncatalogued choice queued during SiHub activation to the same local grant', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = siHubProvider('shown')
    providers = [account, b]
    useProviderStore.setState({ providers })
    const hold = deferred<void>()
    providersApiMock.activate.mockImplementationOnce(async () => {
      await hold.promise
      activeId = account.id
      return { ok: true, modelSelectionCommitted: true }
    })
    const activation = useProviderStore.getState().activateProvider(account.id)
    const selecting = useSettingsStore.getState().setModel('extra')
    expect(api.put).not.toHaveBeenCalled()
    hold.resolve()
    await Promise.all([activation, selecting])
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', {
      modelId: 'extra', expectedProviderId: account.id, expectedGrantId: 'shown',
    })
    expect(useSettingsStore.getState().currentModel?.id).toBe('extra')
  })

  it.each(['dialog', 'queued', 'in flight'] as const)('rejects a replaced authorization while activation is %s', async when => {
    const { useProviderStore } = await import('./providerStore')
    const before = siHubProvider('first')
    const after = siHubProvider('second')
    const blocker = deferred<void>()
    providers = [after, b]
    useProviderStore.setState({ providers: when === 'dialog' ? providers : [before, b] })
    const request = {
      isCurrent: () => true, onAccepted: vi.fn(), selectModelId: 'extra',
      ...(when === 'dialog' && { expectedGrantId: 'first' }),
    }
    const { queueModelWrite } = await import('../api/models')
    const pending = when === 'queued' ? queueModelWrite(() => blocker.promise) : undefined
    if (when === 'in flight') providersApiMock.activate.mockReturnValueOnce(blocker.promise)
    const activation = useProviderStore.getState().activateProvider(before.id, request)
    useProviderStore.setState({ providers })
    blocker.resolve()
    await pending
    await expect(activation).rejects.toMatchObject({ status: 409, body: { error: 'grant_changed' } })
    expect(providersApiMock.activate).toHaveBeenCalledTimes(when === 'in flight' ? 1 : 0)
    expect(request.onAccepted).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
    expect(useProviderStore.getState().activeId).toBe(b.id)
  })

  it('never repairs the old selection onto a new grant returned after activation', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = siHubProvider('first')
    providers = [siHubProvider('replacement'), b]
    useProviderStore.setState({ providers: [account, b] })
    const request = { isCurrent: () => true, onAccepted: vi.fn(), selectModelId: 'extra' }
    await expect(useProviderStore.getState().activateProvider(account.id, request))
      .rejects.toMatchObject({ status: 409, body: { error: 'grant_changed' } })
    expect(request.onAccepted).toHaveBeenCalledOnce()
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(account.id, 'extra', 'first')
    expect(api.put).not.toHaveBeenCalled()
  })

  it('rejects confirmation if the grant changes during the final activation catalog read', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = siHubProvider('first')
    providers = [account, b]
    useProviderStore.setState({ providers })
    const started = deferred<void>()
    const release = deferred<void>()
    vi.mocked(api.get).mockImplementationOnce(async path => {
      expect(path).toBe('/api/models')
      started.resolve()
      await release.promise
      return { provider: account, models: [model('extra')] }
    })
    const onAccepted = vi.fn()
    const activation = useProviderStore.getState().activateProvider(account.id, { selectModelId: 'extra', onAccepted })
    await started.promise
    providers = [siHubProvider('replacement'), b]
    activeModel = account.models.main
    await useProviderStore.getState().fetchProviders()
    release.resolve()
    await expect(activation).rejects.toMatchObject({ status: 409, body: { error: 'grant_changed' } })
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(providersApiMock.activate).toHaveBeenCalledOnce()
    expect(api.put).not.toHaveBeenCalled()
    expect(useSettingsStore.getState()).toMatchObject({
      modelCatalogGrantId: 'replacement', currentModel: { id: account.models.main },
    })
  })

  it('discards an earlier readback after a grant-only provider refresh', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = siHubProvider('first')
    providers = [account, b]
    activeId = account.id
    activeModel = 'model-main'
    useProviderStore.setState({ providers, activeId })
    const { reloadProviderDefaults } = await import('./providerStore')
    await reloadProviderDefaults()
    const hold = deferred<{ model: ReturnType<typeof model>; providerId: string }>()
    const entered = deferred<void>()
    vi.mocked(api.get).mockImplementationOnce(() => {
      entered.resolve()
      return hold.promise
    })
    const pending = useSettingsStore.getState().setModel('extra')
    await entered.promise
    providers = [siHubProvider('replacement'), b]
    activeModel = 'model-main'
    await useProviderStore.getState().fetchProviders()
    hold.resolve({ model: model('extra'), providerId: account.id })
    await expect(pending).rejects.toMatchObject({ status: 409, body: { error: 'grant_changed' } })
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', {
      modelId: 'extra', expectedProviderId: account.id, expectedGrantId: 'first',
    })
    expect(useSettingsStore.getState()).toMatchObject({
      modelCatalogGrantId: 'replacement', currentModel: { id: 'model-main' },
    })
  })

  it('reconciles a rejected grant once and never repeats a rejected model change', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = siHubProvider('old')
    activeId = account.id
    providers = [siHubProvider('replacement'), b]
    useProviderStore.setState({ providers: [account, b], activeId })
    useSettingsStore.setState({ modelCatalogProviderId: activeId, modelCatalogGrantId: 'old' })
    activeModel = 'model-main'
    vi.mocked(api.put).mockRejectedValueOnce(new ApiError(409, { error: 'grant_changed' }))
    await expect(useSettingsStore.getState().setModel('extra')).rejects.toMatchObject({
      status: 409, body: { error: 'grant_changed' },
    })
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', {
      modelId: 'extra', expectedProviderId: activeId, expectedGrantId: 'old',
    })
    expect(providersApiMock.list).toHaveBeenCalledOnce()
    expect(vi.mocked(api.get).mock.calls).toStrictEqual([['/api/models'], ['/api/models/current']])
    expect(useSettingsStore.getState()).toMatchObject({
      modelCatalogGrantId: 'replacement', currentModel: { id: 'model-main' },
    })
  })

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

  it.each(['unpublished', 'wrong revision', 'failed'])(
    'reads a switched paired default once and permits a later explicit retry (%s)', async outcome => {
      const { reloadProviderDefaults } = await import('./providerStore')
      const next = { ...saved, id: 'next', editRevision: 'a'.repeat(64) }
      providersApiMock.list.mockResolvedValue({ providers: [next], activeId: next.id })
      const publish = (revision: string) => useSettingsStore.setState({
        modelCatalogProviderId: next.id, modelCatalogRevision: revision,
        availableModels: [model('chosen')], currentModel: model('chosen'),
      })
      settingsFetchAllMock.mockImplementationOnce(async () => {
        if (outcome === 'failed') throw new Error('offline')
        if (outcome === 'wrong revision') publish('b'.repeat(64))
      })
      expect(await reloadProviderDefaults()).toBe(false)
      expect(settingsFetchAllMock).toHaveBeenCalledOnce()
      settingsFetchAllMock.mockImplementationOnce(async () => publish(next.editRevision))
      expect(await reloadProviderDefaults()).toBe(true)
      expect(settingsFetchAllMock).toHaveBeenCalledTimes(2)
      expect(providersApiMock.list).toHaveBeenCalledTimes(2)
      expect(api.put).not.toHaveBeenCalled()
    },
  )

  it('requires a new paired model as well as its catalog when the active provider is unchanged', async () => {
    const { reloadProviderDefaults } = await import('./providerStore')
    providersApiMock.list.mockResolvedValue({ providers: [saved], activeId: saved.id })
    useSettingsStore.setState({ modelCatalogProviderId: saved.id, currentModel: model('old') })
    expect(await reloadProviderDefaults(undefined, 'inactive')).toBe(true)
    expect(settingsFetchAllMock).not.toHaveBeenCalled()
    settingsFetchAllMock.mockImplementationOnce(async () => {
      useSettingsStore.setState({ availableModels: [model('old')] })
    })
    expect(await reloadProviderDefaults()).toBe(false)
    settingsFetchAllMock.mockImplementationOnce(async () => {
      useSettingsStore.setState({ availableModels: [model('old')], currentModel: model('old') })
    })
    expect(await reloadProviderDefaults()).toBe(true)
    expect(settingsFetchAllMock).toHaveBeenCalledTimes(2)
  })

  it('does not confirm a superseded paired read from a newer snapshot or read a third time', async () => {
    const { reloadProviderDefaults } = await import('./providerStore')
    const next = { ...saved, id: 'other' }
    providersApiMock.list.mockResolvedValue({ providers: [next], activeId: next.id })
    const entered = deferred<void>()
    const first = deferred<void>()
    settingsFetchAllMock.mockImplementationOnce(() => {
      entered.resolve()
      return first.promise
    }).mockImplementationOnce(async () => {
      useSettingsStore.setState({
        modelCatalogProviderId: next.id, availableModels: [model('new')], currentModel: model('new'),
      })
    })
    const older = reloadProviderDefaults()
    await entered.promise
    const latest = await reloadProviderDefaults()
    first.resolve()
    expect(await older).toBe(false)
    expect(latest).toBe(true)
    expect(settingsFetchAllMock).toHaveBeenCalledTimes(2)
    expect(useSettingsStore.getState().currentModel?.id).toBe('new')
  })

  it('keeps legacy inline credentials out of paired activation, repair and selection', async () => {
    const { useProviderStore } = await import('./providerStore')
    const account = siHubProvider('local-only')
    useProviderStore.setState({ providers: [account], activeId: null })
    providersApiMock.authStatus.mockResolvedValueOnce({ hasAuth: true })
    providersApiMock.list.mockResolvedValue({ providers: [account], activeId: account.id })
    await useProviderStore.getState().activateProvider(account.id)
    await useSettingsStore.getState().setModel('extra', account.id)
    expect(providersApiMock.activate).toHaveBeenCalledExactlyOnceWith(account.id)
    expect(api.put).toHaveBeenCalledTimes(2)
    for (const [, body] of vi.mocked(api.put).mock.calls) {
      expect(body).not.toHaveProperty('expectedGrantId')
      expect(body).not.toHaveProperty('grantId')
    }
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

  it('reconciles a replacement revision returned by reorder without writing the old model', async () => {
    const { useProviderStore } = await import('./providerStore')
    const before = makeProvider({ editRevision: 'a'.repeat(64) })
    const after = { ...before, editRevision: 'b'.repeat(64) }
    const other = makeProvider({ id: 'other' })
    useProviderStore.setState({ providers: [before, other], activeId: before.id, hasLoadedProviders: true })
    useSettingsStore.setState({
      modelCatalogProviderId: before.id, modelCatalogRevision: before.editRevision, currentModel: model('old'),
    })
    activeModel = 'replacement'
    providersApiMock.reorder.mockResolvedValueOnce({ providers: [other, after] })
    providersApiMock.list.mockResolvedValueOnce({ providers: [other, after], activeId: after.id })
    await useProviderStore.getState().reorderProviders([other.id, before.id])
    expect(providersApiMock.reorder).toHaveBeenCalledOnce()
    expect(useSettingsStore.getState()).toMatchObject({
      modelCatalogRevision: after.editRevision, currentModel: { id: 'replacement' },
    })
    expect(api.put).not.toHaveBeenCalled()
  })

  it.each(['accepted', 'rejected'])('does not restore a local grant after a late %s reorder on another host', async result => {
    const { useProviderStore } = await import('./providerStore')
    const local = siHubProvider('local-only')
    const projected = makeProvider({ hasModelCatalog: true, apiKey: '' })
    const other = makeProvider({ id: 'other' })
    useProviderStore.setState({ providers: [local, other], activeId: local.id })
    const hold = deferred<void>()
    providersApiMock.reorder.mockImplementationOnce(async () => {
      await hold.promise
      if (result === 'rejected') throw new Error('old host')
      return { providers: [other, local] }
    })
    const pending = useProviderStore.getState().reorderProviders([other.id, local.id])
    endConnection()
    useProviderStore.setState({ providers: [projected], activeId: projected.id })
    hold.resolve()
    await pending
    expect(useProviderStore.getState().providers).toEqual([projected])
    expect(useProviderStore.getState().error).toBeNull()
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
