import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'
import { ApiError } from '../api/client'
import type { Locale } from '../i18n/locale'
import terminalSettingsV1 from '../test/fixtures/terminal-settings-v1.json'
import { browserHost } from '../lib/desktopHost/browserHost'

vi.mock('../api/traces', () => ({
  tracesApi: { getSettings: vi.fn().mockResolvedValue({ enabled: true, storageDir: '/tmp/test-traces' }) },
}))

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function mockSystemLanguages(languages: string[], language = languages[0] ?? '') {
  vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(languages)
  vi.spyOn(window.navigator, 'language', 'get').mockReturnValue(language)
}

describe('settingsStore locale defaults', () => {
  const initialLang = document.documentElement.lang

  function installLocaleHost() {
    const setLocalePreference = vi.fn().mockResolvedValue(undefined)
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      app: { ...browserHost.app, setLocalePreference },
    }
    return window.desktopHost.app
  }

  beforeEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
    window.localStorage.clear()
  })

  afterEach(() => {
    delete window.desktopHost
    vi.restoreAllMocks()
    window.localStorage.clear()
    document.documentElement.lang = initialLang
  })

  it.each([
    ['en-GB', 'en'],
    ['zh-CN', 'zh'],
    ['zh-SG', 'zh'],
    ['zh-Hant', 'zh-TW'],
    ['zh-HK', 'zh-TW'],
    ['ja-JP', 'jp'],
    ['ko-KR', 'kr'],
  ] as const)('maps the system language %s to %s', async (systemLanguage, expectedLocale) => {
    mockSystemLanguages([systemLanguage])

    const { useSettingsStore } = await import('./settingsStore')

    expect(useSettingsStore.getState().locale).toBe(expectedLocale)
  })

  it('uses the first supported language in the system preference list', async () => {
    mockSystemLanguages(['fr-FR', 'ja-JP', 'en-US'])

    const { useSettingsStore } = await import('./settingsStore')

    expect(useSettingsStore.getState().locale).toBe('jp')
  })

  it('defaults to English when no system language is supported', async () => {
    mockSystemLanguages(['fr-FR', 'de-DE'])

    const { useSettingsStore } = await import('./settingsStore')

    expect(useSettingsStore.getState().locale).toBe('en')
  })

  it('keeps a stored locale override', async () => {
    mockSystemLanguages(['en-US'])
    window.localStorage.setItem('agentmates-locale', 'zh-TW')

    const { useSettingsStore } = await import('./settingsStore')

    expect(useSettingsStore.getState().locale).toBe('zh-TW')
    expect(document.documentElement.lang).toBe('zh-TW')

    useSettingsStore.getState().setLocale('jp')

    expect(window.localStorage.getItem('agentmates-locale')).toBe('jp')
    expect(document.documentElement.lang).toBe('ja')
  })

  it.each([
    [CURRENT_DESKTOP_PERSISTENCE.versionKey, '10'],
    [LEGACY_STORAGE_KEY_MAP.persistenceVersion, '10'],
    [CURRENT_DESKTOP_PERSISTENCE.versionKey, 'broken'],
  ])('keeps a manual change in memory when %s becomes %s before the edit', async (key, version) => {
    const host = installLocaleHost()
    const { LOCALE_STORAGE_KEY } = await import('../i18n/locale')
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh')
    const { useSettingsStore } = await import('./settingsStore')
    localStorage.setItem(key, version)
    const before = { ...localStorage }
    useSettingsStore.getState().setLocale('jp')
    expect(useSettingsStore.getState().locale).toBe('jp')
    expect(document.documentElement.lang).toBe('ja')
    expect.soft({ ...localStorage }).toEqual(before)
    expect.soft(host.setLocalePreference).not.toHaveBeenCalled()

    vi.resetModules()
    const { initializeLocale } = await import('../i18n/locale')
    await initializeLocale(host)
    const restarted = await import('./settingsStore')
    expect(restarted.useSettingsStore.getState().locale).toBe('zh')
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(host.setLocalePreference).not.toHaveBeenCalled()
  })

  it.each(['pending', 'unknown'])('leaves the %s locale copy untouched on a manual choice', async marker => {
    const host = installLocaleHost()
    const { LOCALE_STORAGE_KEY } = await import('../i18n/locale')
    const { useSettingsStore } = await import('./settingsStore')
    localStorage.setItem(CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + LOCALE_STORAGE_KEY, marker)
    useSettingsStore.getState().setLocale('kr')
    expect(document.documentElement.lang).toBe('ko')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull()
    expect(host.setLocalePreference).not.toHaveBeenCalled()
  })

  it.each([CURRENT_DESKTOP_PERSISTENCE.versionKey, 'agentmates-locale'])('keeps manual changes usable without writing through an unreadable %s', async key => {
    const host = installLocaleHost()
    const { useSettingsStore } = await import('./settingsStore')
    const read = Storage.prototype.getItem
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, name) {
      if (name === key) throw new Error('read unavailable')
      return read.call(this, name)
    })
    const write = vi.spyOn(Storage.prototype, 'setItem')
    useSettingsStore.getState().setLocale('kr')
    expect(useSettingsStore.getState().locale).toBe('kr')
    expect(document.documentElement.lang).toBe('ko')
    expect(write).not.toHaveBeenCalled()
    expect(host.setLocalePreference).not.toHaveBeenCalled()
  })

  it('keeps Electron sync available when a supported local write runs out of space', async () => {
    const host = installLocaleHost()
    const { useSettingsStore } = await import('./settingsStore')
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('quota') })
    useSettingsStore.getState().setLocale('zh-TW')
    expect(document.documentElement.lang).toBe('zh-TW')
    expect(host.setLocalePreference).toHaveBeenCalledExactlyOnceWith('zh-TW')
  })

  it('persists a manual desktop choice and restores it after a simulated restart', async () => {
    mockSystemLanguages(['zh-CN'])
    const host = installLocaleHost()
    const firstLoad = await import('./settingsStore')
    firstLoad.useSettingsStore.getState().setLocale('jp')

    await vi.waitFor(() => {
      expect(host.setLocalePreference).toHaveBeenCalledExactlyOnceWith('jp')
    })
    expect(window.localStorage.getItem('agentmates-locale')).toBe('jp')

    vi.resetModules()
    mockSystemLanguages(['ko-KR'])
    const { initializeLocale } = await import('../i18n/locale')
    await initializeLocale(host)
    const restarted = await import('./settingsStore')

    expect(restarted.useSettingsStore.getState().locale).toBe('jp')
    expect(document.documentElement.lang).toBe('ja')
    expect(host.setLocalePreference).toHaveBeenCalledTimes(2)
    expect(host.setLocalePreference).toHaveBeenLastCalledWith('jp')
  })

  it('keeps the local choice when desktop persistence fails', async () => {
    mockSystemLanguages(['en-US'])
    const persistenceError = new Error('disk unavailable')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      app: {
        ...browserHost.app,
        setLocalePreference: vi.fn().mockRejectedValue(persistenceError),
      },
    }

    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.getState().setLocale('kr')

    await vi.waitFor(() => {
      expect(consoleError).toHaveBeenCalledWith(
        '[desktop] Failed to persist locale preference',
        persistenceError,
      )
    })
    expect(useSettingsStore.getState().locale).toBe('kr')
    expect(window.localStorage.getItem('agentmates-locale')).toBe('kr')
  })

  it('applies a locale event from another desktop window', async () => {
    mockSystemLanguages(['en-US'])
    const setLocalePreference = vi.fn().mockResolvedValue(undefined)
    let emitLocale: ((locale: Locale) => void) | undefined
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      app: {
        ...browserHost.app,
        getLocalePreference: vi.fn().mockResolvedValue('en'),
        setLocalePreference,
        onLocaleChanged: vi.fn(async (handler) => {
          emitLocale = handler
          return () => {}
        }),
      },
    }

    const { useSettingsStore } = await import('./settingsStore')
    const { initializeLocale } = await import('../i18n/locale')
    await initializeLocale(window.desktopHost.app)

    emitLocale?.('zh-TW')

    expect(useSettingsStore.getState().locale).toBe('zh-TW')
    expect(document.documentElement.lang).toBe('zh-TW')
    expect(localStorage.getItem('agentmates-locale')).toBeNull()
    expect(setLocalePreference).not.toHaveBeenCalled()
  })
})

describe('settingsStore effort default', () => {
  it('starts at low before the server value loads', async () => {
    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')

    expect(useSettingsStore.getState().effortLevel).toBe('low')
  })
})

describe('settingsStore UI zoom', () => {
  beforeEach(() => {
    vi.resetModules()
    window.localStorage.clear()
    document.documentElement.removeAttribute('data-app-zoom-percent')
    document.documentElement.style.removeProperty('--app-zoom')
    document.body.style.removeProperty('zoom')
  })

  it('hydrates from the app zoom storage key', async () => {
    window.localStorage.setItem('agentmates-app-zoom', '1.25')

    const { useSettingsStore } = await import('./settingsStore')

    expect(useSettingsStore.getState().uiZoom).toBe(1.25)
  })

  it('applies and persists UI zoom changes through the shared app zoom controller', async () => {
    const { useSettingsStore } = await import('./settingsStore')

    useSettingsStore.getState().setUiZoom(1.25)

    await vi.waitFor(() => {
      expect(window.localStorage.getItem('agentmates-app-zoom')).toBe('1.25')
    })
    expect(useSettingsStore.getState().uiZoom).toBe(1.25)
    expect(document.documentElement.getAttribute('data-app-zoom-percent')).toBe('125')
  })

  it('clamps UI zoom changes to the supported range', async () => {
    const { useSettingsStore } = await import('./settingsStore')

    useSettingsStore.getState().setUiZoom(9)

    await vi.waitFor(() => {
      expect(window.localStorage.getItem('agentmates-app-zoom')).toBe('2')
    })
    expect(useSettingsStore.getState().uiZoom).toBe(2)
  })
})

describe('settingsStore Auto mode consent', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
  })

  it('persists first-use Auto consent in user settings', async () => {
    const updateUser = vi.fn().mockResolvedValue({})
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser,
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().acceptAutoModeOptIn()

    expect(updateUser).toHaveBeenCalledWith({ skipAutoPermissionPrompt: true })
    expect(useSettingsStore.getState().autoModeOptInAccepted).toBe(true)
  })
})

describe('settingsStore model refresh', () => {
  function model(id: string) {
    return { id, name: id, description: '', context: '' }
  }

  const getCurrent = vi.fn()
  const setCurrent = vi.fn()
  const getEffort = vi.fn()
  const setEffort = vi.fn()
  const list = vi.fn()
  beforeEach(() => {
    vi.resetModules()
    getCurrent.mockReset().mockResolvedValue({ model: model('a') })
    setCurrent.mockReset().mockResolvedValue({ ok: true })
    getEffort.mockReset().mockResolvedValue({ level: 'medium' })
    setEffort.mockReset().mockResolvedValue({ ok: true })
    list.mockReset().mockResolvedValue({ models: [model('a')], provider: { id: 'a', name: 'A' } })
    vi.doMock('../api/models', async importOriginal => ({
      ...await importOriginal<typeof import('../api/models')>(),
      modelsApi: { getCurrent, setCurrent, getEffort, setEffort, list },
    }))
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue({ language: 'es' }),
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: { get: vi.fn().mockResolvedValue({ settings: { enabled: false } }) },
    }))
  })

  afterEach(() => {
    vi.doUnmock('../api/settings')
    vi.doUnmock('../api/models')
    vi.doUnmock('../api/h5Access')
    vi.doUnmock('./providerStore')
  })

  function holdEffort() {
    const delayed = createDeferred<{ level: string }>()
    getEffort.mockReturnValueOnce(delayed.promise)
    return delayed
  }

  async function localAccount(grantId: string, editRevision?: string) {
    const { useProviderStore } = await import('./providerStore')
    const provider = {
      id: 'a', name: 'Account', presetId: 'echoflowsihub', apiKey: '', baseUrl: 'https://fixture.invalid', editRevision,
      apiFormat: 'anthropic' as const, models: { main: 'a', haiku: '', sonnet: '', opus: '' },
      credentialSource: {
        kind: 'echoflowsihub-app-oauth' as const, subject: 'same', bindingId: 'same', grantId,
        models: [{ id: 'a', protocol: 'anthropic_messages' as const }],
      },
    }
    useProviderStore.setState({ providers: [provider], activeId: provider.id, hasLoadedProviders: true })
    return useProviderStore
  }

  it('keeps model selection pending through the PUT and readback and blocks effort for the old model', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('grant', 'a'.repeat(64))
    await store.getState().fetchAll()
    const put = createDeferred<void>()
    const reading = createDeferred<void>()
    const read = createDeferred<{ model: ReturnType<typeof model> }>()
    setCurrent.mockReturnValueOnce(put.promise)
    getCurrent.mockImplementationOnce(() => {
      reading.resolve()
      return read.promise
    })
    const saving = store.getState().setModel('next')
    const duringWrite = store.getState().modelSelectionPending
    put.resolve()
    await reading.promise
    const duringRead = store.getState().modelSelectionPending
    const effort = store.getState().setEffort('high')
    read.resolve({ model: model('next') })
    await Promise.all([saving, effort])
    expect([duringWrite, duringRead, store.getState().modelSelectionPending]).toEqual([true, true, false])
    expect(store.getState().currentModel?.id).toBe('next')
    expect(setEffort).not.toHaveBeenCalled()
  })

  it.each(['failed', 'different'])('retires a stale versioned model after a %s readback and retries reads only', async outcome => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('grant', 'a'.repeat(64))
    await store.getState().fetchAll()
    if (outcome === 'failed') getCurrent.mockRejectedValueOnce(new Error('read failed'))
    else getCurrent.mockResolvedValueOnce({ providerId: 'a', model: model('a') })
    await expect(store.getState().setModel('next')).rejects.toThrow()
    expect(store.getState()).toMatchObject({ modelSelectionPending: false, currentModel: null })
    await store.getState().setEffort('high')
    expect(setEffort).not.toHaveBeenCalled()
    getCurrent.mockResolvedValueOnce({ providerId: 'a', model: model('next') })
    await store.getState().fetchAll()
    expect(store.getState().currentModel?.id).toBe('next')
    expect(setCurrent).toHaveBeenCalledOnce()
  })

  it('keeps a newer selection pending when a superseded read fails and releases it on disconnect', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const reading = createDeferred<void>()
    const earlier = createDeferred<void>()
    const later = createDeferred<void>()
    getCurrent.mockImplementationOnce(() => {
      reading.resolve()
      return earlier.promise
    })
    const first = store.getState().setModel('first')
    await reading.promise
    setCurrent.mockReturnValueOnce(later.promise)
    const second = store.getState().setModel('second')
    earlier.reject(new Error('late'))
    await expect(first).rejects.toThrow('late')
    const stillPending = store.getState().modelSelectionPending
    endConnection()
    const afterDisconnect = store.getState().modelSelectionPending
    later.resolve()
    await expect(second).rejects.toMatchObject({ name: 'AbortError' })
    expect([stillPending, afterDisconnect]).toEqual([true, false])
  })

  it.each([undefined, 'a'.repeat(64)])('separates a dragged effort from the last confirmed level on revision %s', async revision => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('grant', revision)
    await store.getState().fetchAll()
    const low = createDeferred<void>()
    const high = createDeferred<void>()
    const secondStarted = createDeferred<void>()
    setEffort.mockReturnValueOnce(low.promise).mockImplementationOnce(() => {
      secondStarted.resolve()
      return high.promise
    })
    getEffort.mockRejectedValueOnce(new Error('read failed'))
    const first = store.getState().setEffort('low')
    const dragging = store.getState()
    const second = store.getState().setEffort('high')
    const earlyWrites = setEffort.mock.calls.length
    low.resolve()
    await first
    await secondStarted.promise
    const afterFirst = store.getState()
    high.reject(new Error('write failed'))
    await second
    expect(earlyWrites).toBe(1)
    expect(dragging).toMatchObject({ pendingEffortLevel: 'low', effortLevel: 'medium' })
    expect(afterFirst).toMatchObject({ pendingEffortLevel: 'high', effortLevel: 'low' })
    expect(store.getState()).toMatchObject({ pendingEffortLevel: undefined, effortLevel: 'low' })
    expect(getEffort).toHaveBeenCalledTimes(2)
    expect(setEffort).toHaveBeenCalledTimes(2)
  })

  it('reconciles a lost effort acknowledgement by readback without resending the write', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('grant', 'a'.repeat(64))
    await store.getState().fetchAll()
    setEffort.mockRejectedValueOnce(new Error('response lost'))
    getEffort.mockResolvedValueOnce({ level: 'high' })
    await store.getState().setEffort('high')
    expect(store.getState()).toMatchObject({ pendingEffortLevel: undefined, effortLevel: 'high' })
    expect(getEffort).toHaveBeenCalledTimes(2)
    expect(setEffort).toHaveBeenCalledOnce()
  })

  it.each(['choice', 'connection', 'revision'])('ignores a failed effort write’s delayed readback after a new %s', async change => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    await localAccount('grant', 'a'.repeat(64))
    await store.getState().fetchAll()
    const reading = createDeferred<void>()
    const delayed = createDeferred<{ level: string }>()
    getEffort.mockImplementationOnce(() => {
      reading.resolve()
      return delayed.promise
    })
    setEffort.mockRejectedValueOnce(new Error('response lost'))
    const first = store.getState().setEffort('low')
    await reading.promise
    if (change === 'choice') await store.getState().setEffort('high')
    if (change === 'connection') endConnection()
    if (change === 'revision') await localAccount('grant', 'b'.repeat(64))
    delayed.resolve({ level: 'low' })
    await first
    expect(store.getState()).toMatchObject({ pendingEffortLevel: undefined, effortLevel: change === 'choice' ? 'high' : 'medium' })
  })

  it('pins the displayed revision for both model and effort writes, even without explicit arguments', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const revision = 'a'.repeat(64)
    await localAccount('grant', revision)
    await store.getState().fetchAll()
    expect(store.getState().modelCatalogRevision).toBe(revision)
    await store.getState().setModel('a')
    expect(setCurrent).toHaveBeenCalledOnce()
    expect(setCurrent.mock.calls[0]?.slice(0, 4)).toStrictEqual(['a', 'a', 'grant', revision])
    await store.getState().setEffort('high')
    expect(setEffort).toHaveBeenCalledExactlyOnceWith('high', 'a', revision)
    expect(store.getState().effortLevel).toBe('high')
  })

  it.each(['catalog', 'component'])('rejects a stale %s revision before either write', async source => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const old = 'a'.repeat(64)
    const current = 'b'.repeat(64)
    await localAccount('grant', source === 'catalog' ? old : current)
    await store.getState().fetchAll()
    await localAccount('grant', current)
    const displayed = source === 'component' ? old : undefined
    await expect(store.getState().setModel('a', 'a', 'grant', displayed)).rejects.toMatchObject({
      status: 409, body: { error: 'CONFLICT' },
    })
    await store.getState().setEffort('high', 'a', displayed)
    expect(setCurrent).not.toHaveBeenCalled()
    expect(setEffort).not.toHaveBeenCalled()
    expect(store.getState().effortLevel).toBe('medium')
  })

  it('rejects a catalog read across a revision change with an unchanged account and grant', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('grant', 'a'.repeat(64))
    const delayed = holdEffort()
    const loading = store.getState().fetchAll()
    await localAccount('grant', 'b'.repeat(64))
    delayed.resolve({ level: 'high' })
    await expect(loading).rejects.toMatchObject({ status: 409, body: { error: 'CONFLICT' } })
    expect(store.getState()).toMatchObject({ currentModel: null, availableModels: [], effortLevel: 'low', isLoading: false })
  })

  it.each(['put', 'readback'])('discards a late model %s after a same-grant revision change', async stage => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const revision = 'a'.repeat(64)
    await localAccount('grant', revision)
    await store.getState().fetchAll()
    getCurrent.mockClear()
    const entered = createDeferred<void>()
    const pending = createDeferred<{ model: ReturnType<typeof model> }>()
    const delay = () => {
      entered.resolve()
      return pending.promise
    }
    if (stage === 'put') setCurrent.mockImplementationOnce(delay)
    else getCurrent.mockImplementationOnce(delay)
    const saving = store.getState().setModel('previous', 'a', 'grant', revision)
    await entered.promise
    await localAccount('grant', 'b'.repeat(64))
    store.setState({ currentModel: model('replacement'), modelCatalogRevision: 'b'.repeat(64) })
    pending.resolve({ model: model('previous') })
    await expect(saving).rejects.toMatchObject({ status: 409, body: { error: 'CONFLICT' } })
    expect(getCurrent).toHaveBeenCalledTimes(stage === 'put' ? 0 : 1)
    expect(store.getState().currentModel?.id).toBe('replacement')
  })

  it('does not publish a late effort success to a replacement revision', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const revision = 'a'.repeat(64)
    await localAccount('grant', revision)
    await store.getState().fetchAll()
    const pending = createDeferred<void>()
    setEffort.mockReturnValueOnce(pending.promise)
    const saving = store.getState().setEffort('high', 'a', revision)
    await localAccount('grant', 'b'.repeat(64))
    pending.resolve()
    await saving
    expect(setEffort).toHaveBeenCalledExactlyOnceWith('high', 'a', revision)
    expect(store.getState().effortLevel).toBe('medium')
  })

  it('keeps a newer catalog revision even while the provider list is behind', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('grant', 'a'.repeat(64))
    await store.getState().fetchAll()
    const put = createDeferred<void>()
    setCurrent.mockReturnValueOnce(put.promise)
    const saving = store.getState().setModel('chosen')
    store.setState({ modelCatalogRevision: 'b'.repeat(64), currentModel: model('newer') })
    put.resolve()
    await expect(saving).rejects.toMatchObject({ status: 409, body: { error: 'CONFLICT' } })
    expect(store.getState().currentModel?.id).toBe('newer')
  })

  it('loads global effort when the initial provider catalog is populated in parallel', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const delayed = holdEffort()
    const loading = store.getState().fetchAll()
    const revision = 'a'.repeat(64)
    await localAccount('grant', revision)
    store.setState({
      modelCatalogProviderId: 'a', modelCatalogGrantId: 'grant', modelCatalogRevision: revision,
      availableModels: [model('current')], currentModel: model('current'),
    })
    delayed.resolve({ level: 'medium' })
    await loading
    expect(store.getState()).toMatchObject({ currentModel: { id: 'current' }, effortLevel: 'medium' })
  })

  it('keeps a confirmed effort over a slower settings read from the same revision', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('grant', 'a'.repeat(64))
    await store.getState().fetchAll()
    const delayed = holdEffort()
    const loading = store.getState().fetchAll()
    await store.getState().setEffort('high')
    delayed.resolve({ level: 'low' })
    await loading
    expect(store.getState().effortLevel).toBe('high')
  })

  it('reloads once after a revision-bound effort conflict without retrying the PUT', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { ApiError } = await import('../api/client')
    const revision = 'a'.repeat(64)
    await localAccount('grant', revision)
    await store.getState().fetchAll()
    const reloadProviderDefaults = vi.fn().mockResolvedValue(true)
    vi.doMock('./providerStore', () => ({ reloadProviderDefaults }))
    setEffort.mockRejectedValueOnce(new ApiError(409, { error: 'CONFLICT' }))
    await store.getState().setEffort('high', 'a', revision)
    expect(setEffort).toHaveBeenCalledExactlyOnceWith('high', 'a', revision)
    expect(reloadProviderDefaults).toHaveBeenCalledOnce()
    expect(store.getState().effortLevel).toBe('medium')
  })

  it('pins the displayed local catalog to its grant through fetchAll and a direct picker write', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('shown')
    await store.getState().fetchAll()
    expect(store.getState().modelCatalogGrantId).toBe('shown')
    await store.getState().setModel('a')
    expect(setCurrent).toHaveBeenCalledExactlyOnceWith('a', 'a', 'shown')
  })

  it('rejects a stale displayed grant before dispatch instead of using the replacement', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('shown')
    await store.getState().fetchAll()
    await localAccount('replacement')
    await expect(store.getState().setModel('a')).rejects.toMatchObject({
      status: 409, body: { error: 'grant_changed' },
    })
    expect(setCurrent).not.toHaveBeenCalled()
  })

  it('checks the actual provider on a protected readback before initial catalog hydration', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('shown')
    getCurrent.mockResolvedValueOnce({ providerId: 'other', model: model('other') })
    await expect(store.getState().setModel('a')).rejects.toMatchObject({ status: 409 })
    expect(setCurrent).toHaveBeenCalledExactlyOnceWith('a', 'a', 'shown')
    expect(store.getState().currentModel).toBeNull()
  })

  it('rejects an explicit stale picker grant even if the catalog has already been replaced', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('replacement')
    await store.getState().fetchAll()
    await expect(store.getState().setModel('a', 'a', 'stale')).rejects.toMatchObject({
      status: 409, body: { error: 'grant_changed' },
    })
    expect(setCurrent).not.toHaveBeenCalled()
  })

  it('discards a model read that raced a peer login with the same provider id', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await localAccount('first')
    const delayed = holdEffort()
    const pending = store.getState().fetchAll()
    await localAccount('replacement')
    delayed.resolve({ level: 'low' })
    await expect(pending).rejects.toMatchObject({ status: 409, body: { error: 'grant_changed' } })
    expect(store.getState()).toMatchObject({ currentModel: null, availableModels: [], isLoading: false })
  })

  it('keeps a newer catalog after A → B → A while applying unrelated settings', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await store.getState().fetchAll()
    store.setState({ responseLanguage: '' })
    const delayed = holdEffort()
    const old = store.getState().fetchAll()
    store.setState({ availableModels: [model('b')], currentModel: model('b'), activeProviderName: 'B' })
    store.setState({ availableModels: [model('a2')], currentModel: model('a2'), activeProviderName: 'A' })
    delayed.resolve({ level: 'medium' })
    await old
    expect(store.getState()).toMatchObject({
      availableModels: [model('a2')], currentModel: model('a2'), activeProviderName: 'A',
      responseLanguage: 'es', isLoading: false,
    })
    expect(setCurrent).not.toHaveBeenCalled()
  })

  it('keeps a selection that finishes before the slowest full refresh read', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const delayed = holdEffort()
    const old = store.getState().fetchAll()
    getCurrent.mockResolvedValueOnce({ model: model('chosen') })
    await store.getState().setModel('chosen')
    delayed.resolve({ level: 'low' })
    await old
    expect(store.getState()).toMatchObject({ currentModel: model('chosen'), availableModels: [model('a')] })
    expect(setCurrent).toHaveBeenCalledExactlyOnceWith('chosen')
  })

  it.each([null, 'saved'])('passes the explicit target %s through a rejected model write without a fallback', async target => {
    const { useSettingsStore: store } = await import('./settingsStore')
    store.setState({ currentModel: model('previous') })
    setCurrent.mockRejectedValueOnce(new ApiError(409, { error: 'CONFLICT' }))
    await expect(store.getState().setModel('chosen', target)).rejects.toMatchObject({ status: 409 })
    expect(setCurrent).toHaveBeenCalledExactlyOnceWith('chosen', target)
    expect(getCurrent).not.toHaveBeenCalled()
    expect(store.getState().currentModel?.id).toBe('previous')
  })

  it.each([null, 'saved'])('binds ordinary choices to the displayed catalog owner %s', async id => {
    const { useSettingsStore: store } = await import('./settingsStore')
    list.mockResolvedValueOnce({ models: [model('a')], provider: id ? { id, name: 'Saved' } : null })
    await store.getState().fetchAll()
    expect(store.getState().modelCatalogProviderId).toBe(id)
    await store.getState().setModel('chosen')
    expect(setCurrent).toHaveBeenCalledExactlyOnceWith('chosen', id)
  })

  it('hydrates the replacement model on the phone refresh after a rejected bound PUT', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { ModelWriteConflictError } = await import('../api/models')
    const reloadProviderDefaults = vi.fn(() => store.getState().fetchAll())
    vi.doMock('./providerStore', () => ({ reloadProviderDefaults }))
    store.setState({ modelCatalogProviderId: 'previous', currentModel: model('old') })
    const conflict = new ModelWriteConflictError(409, { error: 'CONFLICT' })
    setCurrent.mockRejectedValueOnce(conflict)
    getCurrent.mockResolvedValueOnce({ providerId: 'a', model: model('active') })
    await expect(store.getState().setModel('chosen')).rejects.toBe(conflict)
    expect(reloadProviderDefaults).toHaveBeenCalledOnce()
    expect(setCurrent).toHaveBeenCalledExactlyOnceWith('chosen', 'previous')
    expect(store.getState()).toMatchObject({ modelCatalogProviderId: 'a', currentModel: { id: 'active' } })
  })

  it('restores the displayed effort and only reloads on a bound effort conflict', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { ApiError } = await import('../api/client')
    const reloadProviderDefaults = vi.fn().mockResolvedValue(undefined)
    vi.doMock('./providerStore', () => ({ reloadProviderDefaults }))
    store.setState({ effortLevel: 'medium' })
    setEffort.mockRejectedValueOnce(new ApiError(409, {}))
      .mockRejectedValueOnce(new ApiError(403, {}))
      .mockRejectedValueOnce(new ApiError(409, {}))
    await store.getState().setEffort('low')
    await store.getState().setEffort('low', 'saved')
    expect(reloadProviderDefaults).not.toHaveBeenCalled()
    store.setState({ modelCatalogProviderId: null })
    await store.getState().setEffort('high')
    expect(setEffort.mock.calls).toEqual([['low'], ['low', 'saved'], ['high', null]])
    expect(store.getState().effortLevel).toBe('medium')
    expect(reloadProviderDefaults).toHaveBeenCalledOnce()
  })

  it('rejects mixed catalog and current owners without publishing either response', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    getCurrent.mockResolvedValueOnce({ providerId: null, model: model('other') })
    await expect(store.getState().fetchAll()).rejects.toMatchObject({ status: 409 })
    expect(store.getState()).toMatchObject({ currentModel: null, availableModels: [], isLoading: false })
  })

  it('rejects a changed owner on readback without repeating an accepted model save', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    await store.getState().fetchAll()
    getCurrent.mockResolvedValueOnce({ providerId: 'b', model: model('other') })
    await expect(store.getState().setModel('chosen')).rejects.toMatchObject({ status: 409 })
    expect(setCurrent).toHaveBeenCalledExactlyOnceWith('chosen', 'a')
    expect(store.getState().currentModel).toEqual(model('a'))
  })

  it('leaves a failed pending choice alone and permits a fresh authoritative read', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    store.setState({ currentModel: model('previous') })
    const put = createDeferred<void>()
    setCurrent.mockReturnValueOnce(put.promise)
    const choosing = store.getState().setModel('chosen')
    await store.getState().fetchAll()
    put.reject(new Error('offline'))
    await expect(choosing).rejects.toThrow('offline')
    expect(store.getState().currentModel?.id).toBe('previous')
    expect(setCurrent).toHaveBeenCalledOnce()
    await store.getState().fetchAll()
    expect(store.getState().currentModel?.id).toBe('a')
  })

  it.each(['success', 'failure'])('discards a previous connection’s late refresh %s', async outcome => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const delayed = holdEffort()
    const old = store.getState().fetchAll()
    endConnection()
    store.setState({ responseLanguage: 'fr', activeProviderName: 'B', error: null })
    if (outcome === 'success') delayed.resolve({ level: 'medium' })
    else delayed.reject(new Error('lost host'))
    await old.catch(() => {})
    expect(store.getState()).toMatchObject({
      responseLanguage: 'fr', activeProviderName: 'B', availableModels: [], currentModel: null,
      error: null, isLoading: false,
    })
  })

  it('does not read back a pending choice on a different host or block its first refresh', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const put = createDeferred<void>()
    setCurrent.mockReturnValueOnce(put.promise)
    const choosing = store.getState().setModel('old')
    endConnection()
    await store.getState().fetchAll()
    expect(store.getState().currentModel?.id).toBe('a')
    put.resolve()
    await choosing.catch(() => {})
    expect(getCurrent).toHaveBeenCalledOnce()
    expect(setCurrent).toHaveBeenCalledExactlyOnceWith('old')
  })

  it('keeps a newer refresh when an older request fails after it', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const delayed = holdEffort()
    const old = store.getState().fetchAll()
    await store.getState().fetchAll()
    delayed.reject(new Error('late'))
    await old.catch(() => {})
    expect(store.getState()).toMatchObject({ error: null, isLoading: false, currentModel: model('a') })
  })
})

describe('settingsStore lean mode preference', () => {
  function installSettingsFixture(user: Record<string, unknown> = {}, updateUser = vi.fn().mockResolvedValue({ ok: true })) {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(async () => ({ ...user })),
        updateUser,
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: { get: vi.fn().mockResolvedValue({ settings: { enabled: false } }) },
    }))
    return updateUser
  }

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  it('migrates an old fixture to off and restores an explicitly saved choice after restart', async () => {
    const user: Record<string, unknown> = { unknownFuturePreference: { keep: true } }
    const updateUser = vi.fn(async (patch: Record<string, unknown>) => {
      Object.assign(user, patch)
      return { ok: true }
    })
    installSettingsFixture(user, updateUser)
    const { useSettingsStore } = await import('./settingsStore')
    await useSettingsStore.getState().fetchAll()
    expect(useSettingsStore.getState().leanModeEnabled).toBe(false)
    expect(updateUser).not.toHaveBeenCalled()
    await useSettingsStore.getState().setLeanModeEnabled(true)
    vi.resetModules()
    const restarted = await import('./settingsStore')
    await restarted.useSettingsStore.getState().fetchAll()
    expect(restarted.useSettingsStore.getState().leanModeEnabled).toBe(true)
    expect(user).toEqual({ unknownFuturePreference: { keep: true }, leanModeEnabled: true })
    await restarted.useSettingsStore.getState().setLeanModeEnabled(false)
    expect(updateUser).toHaveBeenLastCalledWith({ leanModeEnabled: false })
  })
  it('does not change availability when a save fails', async () => {
    installSettingsFixture({ leanModeEnabled: true }, vi.fn().mockRejectedValue(new Error('fixture failure')))
    const { useSettingsStore } = await import('./settingsStore')
    await useSettingsStore.getState().fetchAll()
    await expect(useSettingsStore.getState().setLeanModeEnabled(false)).rejects.toThrow('fixture failure')
    expect(useSettingsStore.getState().leanModeEnabled).toBe(true)
  })
  it('does not let an earlier settings fetch overwrite a completed save', async () => {
    installSettingsFixture({ leanModeEnabled: false })
    const { settingsApi } = await import('../api/settings')
    let finishRead!: (value: Record<string, unknown>) => void
    vi.mocked(settingsApi.getUser).mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
    const { useSettingsStore } = await import('./settingsStore')
    const fetch = useSettingsStore.getState().fetchAll()
    await useSettingsStore.getState().setLeanModeEnabled(true)
    finishRead({ leanModeEnabled: false })
    await fetch
    expect(useSettingsStore.getState().leanModeEnabled).toBe(true)
  })
  it('serializes overlapping saves and publishes only persisted choices', async () => {
    let finishFirst!: () => void
    const updateUser = vi.fn()
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishFirst = resolve }))
      .mockResolvedValue({ ok: true })
    installSettingsFixture({}, updateUser)
    const { useSettingsStore } = await import('./settingsStore')
    const first = useSettingsStore.getState().setLeanModeEnabled(true)
    const second = useSettingsStore.getState().setLeanModeEnabled(false)
    await Promise.resolve()
    expect(updateUser).toHaveBeenCalledTimes(1)
    expect(useSettingsStore.getState().leanModeEnabled).toBe(false)
    finishFirst()
    await Promise.all([first, second])
    expect(updateUser.mock.calls).toEqual([[{ leanModeEnabled: true }], [{ leanModeEnabled: false }]])
    expect(useSettingsStore.getState().leanModeEnabled).toBe(false)
  })
})

describe('settingsStore automatic update preference', () => {
  function installSettingsFixture(user: Record<string, unknown> = {}, updateUser = vi.fn().mockResolvedValue({ ok: true })) {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(async () => ({ ...user })),
        updateUser,
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: { get: vi.fn().mockResolvedValue({ settings: { enabled: false } }) },
    }))
    return updateUser
  }

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  it('upgrades an old settings fixture without the preference to enabled', async () => {
    const original = { unknownFuturePreference: { keep: true }, updateProxy: { mode: 'system' } }
    const updateUser = installSettingsFixture(original)
    const { useSettingsStore } = await import('./settingsStore')

    expect(useSettingsStore.getState().autoUpdateEnabled).toBe(true)
    await useSettingsStore.getState().fetchAll()

    expect(useSettingsStore.getState().autoUpdateEnabled).toBe(true)
    expect(updateUser).not.toHaveBeenCalled()
    expect(original).toEqual({ unknownFuturePreference: { keep: true }, updateProxy: { mode: 'system' } })
  })

  it('persists disabled automatic updates and restores them on the next store startup', async () => {
    const user: Record<string, unknown> = { unknownFuturePreference: 'keep' }
    const updateUser = vi.fn(async (patch: Record<string, unknown>) => {
      Object.assign(user, patch)
      return { ok: true }
    })
    installSettingsFixture(user, updateUser)
    const { useSettingsStore } = await import('./settingsStore')
    await useSettingsStore.getState().fetchAll()
    await useSettingsStore.getState().setAutoUpdateEnabled(false)

    expect(updateUser).toHaveBeenCalledWith({ autoUpdateEnabled: false })
    expect(useSettingsStore.getState().autoUpdateEnabled).toBe(false)

    vi.resetModules()
    const restarted = await import('./settingsStore')
    await restarted.useSettingsStore.getState().fetchAll()

    expect(restarted.useSettingsStore.getState().autoUpdateEnabled).toBe(false)
    expect(user).toEqual({ unknownFuturePreference: 'keep', autoUpdateEnabled: false })
    await restarted.useSettingsStore.getState().setAutoUpdateEnabled(true)
    expect(updateUser).toHaveBeenLastCalledWith({ autoUpdateEnabled: true })
  })

  it.each([true, false])('rolls back to the persisted value %s when saving fails', async previous => {
    const failure = new Error('fixture write failed')
    const updateUser = vi.fn().mockRejectedValue(failure)
    installSettingsFixture({ autoUpdateEnabled: previous }, updateUser)
    const { useSettingsStore } = await import('./settingsStore')
    await useSettingsStore.getState().fetchAll()
    const saving = useSettingsStore.getState().setAutoUpdateEnabled(!previous)

    expect(useSettingsStore.getState().autoUpdateEnabled).toBe(!previous)
    await expect(saving).rejects.toBe(failure)
    expect(useSettingsStore.getState().autoUpdateEnabled).toBe(previous)
  })

  it('keeps overlapping saves ordered and does not restore a stale failed choice', async () => {
    let rejectFirst!: (error: Error) => void
    const updateUser = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject }))
      .mockResolvedValueOnce({ ok: true })
    installSettingsFixture({}, updateUser)
    const { useSettingsStore } = await import('./settingsStore')
    const first = useSettingsStore.getState().setAutoUpdateEnabled(false)
    const firstRejected = expect(first).rejects.toThrow('fixture first save failed')
    await vi.waitFor(() => expect(updateUser).toHaveBeenCalledTimes(1))
    const second = useSettingsStore.getState().setAutoUpdateEnabled(true)
    rejectFirst(new Error('fixture first save failed'))
    await firstRejected
    await second

    expect(updateUser.mock.calls).toEqual([[{ autoUpdateEnabled: false }], [{ autoUpdateEnabled: true }]])
    expect(useSettingsStore.getState().autoUpdateEnabled).toBe(true)
  })

  it.each(['load-before-save', 'load-during-save', 'load-during-save-completes-after-save'] as const)('does not let %s restore automatic updates from a stale settings response', async timing => {
    let finishSave!: () => void
    let finishRead!: (settings: Record<string, unknown>) => void
    const user: Record<string, unknown> = { autoUpdateEnabled: true }
    const updateUser = vi.fn()
      .mockImplementationOnce(async (patch: Record<string, unknown>) => {
        await new Promise<void>(resolve => { finishSave = resolve })
        Object.assign(user, patch)
        return { ok: true }
      })
      .mockRejectedValueOnce(new Error('fixture later save failed'))
    installSettingsFixture(user, updateUser)
    const { useSettingsStore } = await import('./settingsStore')
    const { settingsApi } = await import('../api/settings')
    await useSettingsStore.getState().fetchAll()
    vi.mocked(settingsApi.getUser).mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
    let loading: Promise<void>
    let saving: Promise<void>
    if (timing === 'load-before-save') {
      loading = useSettingsStore.getState().fetchAll()
      saving = useSettingsStore.getState().setAutoUpdateEnabled(false)
      await vi.waitFor(() => expect(updateUser).toHaveBeenCalledTimes(1))
      finishSave()
      await saving
      finishRead({ autoUpdateEnabled: true })
      await loading
    } else {
      saving = useSettingsStore.getState().setAutoUpdateEnabled(false)
      await vi.waitFor(() => expect(updateUser).toHaveBeenCalledTimes(1))
      loading = useSettingsStore.getState().fetchAll()
      if (timing === 'load-during-save-completes-after-save') {
        finishSave()
        await saving
      }
      finishRead({ autoUpdateEnabled: true })
      await loading
      expect(useSettingsStore.getState().autoUpdateEnabled).toBe(false)
      if (timing === 'load-during-save') {
        finishSave()
        await saving
      }
    }

    expect(useSettingsStore.getState().autoUpdateEnabled).toBe(false)
    expect(user.autoUpdateEnabled).toBe(false)
    await expect(useSettingsStore.getState().setAutoUpdateEnabled(true)).rejects.toThrow('fixture later save failed')
    expect(useSettingsStore.getState().autoUpdateEnabled).toBe(false)
  })
})

describe('settingsStore update proxy persistence', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  it('defaults old user settings to automatic system proxy mode', async () => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue({}),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().fetchAll()

    expect(useSettingsStore.getState().updateProxy).toEqual({
      mode: 'system',
      url: '',
    })
  })

  it('persists manual update proxy settings trimmed', async () => {
    const updateUser = vi.fn().mockResolvedValue({})
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser,
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn(),
        getCurrent: vi.fn(),
        setCurrent: vi.fn(),
        getEffort: vi.fn(),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn(),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().setUpdateProxy({
      mode: 'manual',
      url: '  http://127.0.0.1:7890  ',
    })

    expect(useSettingsStore.getState().updateProxy).toEqual({
      mode: 'manual',
      url: 'http://127.0.0.1:7890',
    })
    expect(updateUser).toHaveBeenCalledWith({
      updateProxy: {
        mode: 'manual',
        url: 'http://127.0.0.1:7890',
      },
    })
  })
})

describe('settingsStore network persistence', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  it.each([undefined, 14_400_000, 43_200_000, 2_147_483_000])('loads old defaults or a long saved request timeout (%s ms)', async timeoutMs => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue(timeoutMs === undefined ? {} : { network: { aiRequestTimeoutMs: timeoutMs } }),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().fetchAll()

    expect(useSettingsStore.getState().network).toEqual({
      aiRequestTimeoutMs: timeoutMs ?? 1_800_000,
      proxy: {
        mode: 'system',
        url: '',
      },
    })
  })

  it('persists explicit system network mode without a stale manual URL', async () => {
    const updateUser = vi.fn().mockResolvedValue({})
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser,
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn(),
        getCurrent: vi.fn(),
        setCurrent: vi.fn(),
        getEffort: vi.fn(),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn(),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().setNetwork({
      aiRequestTimeoutMs: 600_000,
      proxy: {
        mode: 'system',
        url: '  http://stale.example:8080  ',
      },
    })

    expect(useSettingsStore.getState().network).toEqual({
      aiRequestTimeoutMs: 600_000,
      proxy: {
        mode: 'system',
        url: '',
      },
    })
    expect(updateUser).toHaveBeenCalledWith({
      network: {
        aiRequestTimeoutMs: 600_000,
        proxy: {
          mode: 'system',
          url: '',
        },
      },
    })
  })

  it('persists direct network proxy mode without keeping stale proxy URLs active', async () => {
    const updateUser = vi.fn().mockResolvedValue({})
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser,
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn(),
        getCurrent: vi.fn(),
        setCurrent: vi.fn(),
        getEffort: vi.fn(),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn(),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().setNetwork({
      aiRequestTimeoutMs: 600_000,
      proxy: {
        mode: 'direct',
        url: '  http://127.0.0.1:7890  ',
      },
    })

    expect(useSettingsStore.getState().network).toEqual({
      aiRequestTimeoutMs: 600_000,
      proxy: {
        mode: 'direct',
        url: '',
      },
    })
    expect(updateUser).toHaveBeenCalledWith({
      network: {
        aiRequestTimeoutMs: 600_000,
        proxy: {
          mode: 'direct',
          url: '',
        },
      },
    })
  })

  it.each([[14_400_000, 14_400_000], [43_200_000, 43_200_000], [2_147_483_000, 2_147_483_000], [Number.MAX_SAFE_INTEGER, 2_147_483_000]])('persists long request budgets and clamps timer overflow (%s ms)', async (inputMs, expectedMs) => {
    const updateUser = vi.fn().mockResolvedValue({})
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser,
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn(),
        getCurrent: vi.fn(),
        setCurrent: vi.fn(),
        getEffort: vi.fn(),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn(),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().setNetwork({
      aiRequestTimeoutMs: inputMs,
      proxy: {
        mode: 'manual',
        url: '  http://127.0.0.1:7890  ',
      },
    })

    expect(useSettingsStore.getState().network).toEqual({
      aiRequestTimeoutMs: expectedMs,
      proxy: {
        mode: 'manual',
        url: 'http://127.0.0.1:7890',
      },
    })
    expect(updateUser).toHaveBeenCalledWith({
      network: {
        aiRequestTimeoutMs: expectedMs,
        proxy: {
          mode: 'manual',
          url: 'http://127.0.0.1:7890',
        },
      },
    })
  })

  it('persists the chat send behavior preference and normalizes invalid values', async () => {
    const updateUser = vi.fn().mockResolvedValue({})
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue({
          chatSendBehavior: 'unexpected',
        }),
        updateUser,
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().fetchAll()
    expect(useSettingsStore.getState().chatSendBehavior).toBe('enter')

    await useSettingsStore.getState().setChatSendBehavior('modifierEnter')

    expect(useSettingsStore.getState().chatSendBehavior).toBe('modifierEnter')
    expect(updateUser).toHaveBeenCalledWith({ chatSendBehavior: 'modifierEnter' })
  })
})

describe('settingsStore app mode', () => {
  const installElectronAppModeHost = (appMode: Partial<typeof browserHost.appMode>) => {
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        appMode: true,
      },
      appMode: {
        ...browserHost.appMode,
        ...appMode,
      },
    }
  }

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    Reflect.deleteProperty(window, 'desktopHost')
  })

  it('hydrates app mode from the Electron desktop host', async () => {
    const getAppMode = vi.fn().mockResolvedValue({
      mode: 'portable',
      portableDir: 'D:\\cc-haha-data',
      activeConfigDir: 'D:\\cc-haha-data',
      configDirSource: 'portable',
    })
    installElectronAppModeHost({ get: getAppMode })

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().fetchAppMode()

    expect(getAppMode).toHaveBeenCalledTimes(1)
    expect(useSettingsStore.getState().appMode).toEqual({
      mode: 'portable',
      portableDir: 'D:\\cc-haha-data',
      activeConfigDir: 'D:\\cc-haha-data',
      configDirSource: 'portable',
    })
  })

  it('requires an explicit custom directory instead of inventing a default portable path', async () => {
    const setAppMode = vi.fn().mockResolvedValue(undefined)
    installElectronAppModeHost({ set: setAppMode })

    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({
      appMode: {
        mode: 'default',
        portableDir: null,
        activeConfigDir: 'C:\\Users\\test\\.claude',
        configDirSource: 'system',
      },
      appModeRequiresRestart: false,
    })

    await expect(useSettingsStore.getState().setAppMode('portable')).rejects.toThrow('Choose an absolute custom data directory')
    expect(setAppMode).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().appModeRequiresRestart).toBe(false)
  })

  it('persists a user-selected custom directory', async () => {
    const setAppMode = vi.fn().mockResolvedValue(undefined)
    installElectronAppModeHost({ set: setAppMode })

    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({
      appMode: {
        mode: 'default',
        portableDir: null,
        activeConfigDir: 'C:\\Users\\test\\.claude',
        configDirSource: 'system',
      },
      appModeRequiresRestart: false,
    })

    await useSettingsStore.getState().setAppMode('portable', 'D:\\portable-data')

    expect(setAppMode).toHaveBeenCalledWith({
      mode: 'portable',
      portableDir: 'D:\\portable-data',
    })
    expect(useSettingsStore.getState().appMode).toMatchObject({
      mode: 'portable',
      portableDir: 'D:\\portable-data',
      activeConfigDir: 'C:\\Users\\test\\.claude',
      configDirSource: 'system',
    })
    expect(useSettingsStore.getState().appModeRequiresRestart).toBe(true)
  })

  it('rolls back and surfaces app mode persistence failures', async () => {
    const error = new Error('Data storage directory is not writable')
    const setAppMode = vi.fn().mockRejectedValue(error)
    installElectronAppModeHost({ set: setAppMode })

    const { useSettingsStore } = await import('./settingsStore')
    const prevAppMode = {
      mode: 'default' as const,
      portableDir: null,
      activeConfigDir: 'C:\\Users\\test\\.claude',
      configDirSource: 'system' as const,
    }
    useSettingsStore.setState({
      appMode: prevAppMode,
      appModeRequiresRestart: false,
    })

    await expect(useSettingsStore.getState().setAppMode('portable', 'D:\\blocked-data'))
      .rejects.toThrow('Data storage directory is not writable')
    expect(useSettingsStore.getState().appMode).toEqual(prevAppMode)
    expect(useSettingsStore.getState().appModeRequiresRestart).toBe(false)
  })

  it('switches app mode back to the system data source', async () => {
    const setAppMode = vi.fn().mockResolvedValue(undefined)
    installElectronAppModeHost({ set: setAppMode })

    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({
      appMode: {
        mode: 'portable',
        portableDir: 'D:\\portable-data',
        activeConfigDir: 'D:\\portable-data',
        configDirSource: 'portable',
      },
      appModeRequiresRestart: false,
    })

    await useSettingsStore.getState().setAppMode('default', null)

    expect(setAppMode).toHaveBeenCalledWith({
      mode: 'default',
      portableDir: null,
    })
    expect(useSettingsStore.getState().appMode).toEqual({
      mode: 'default',
      portableDir: null,
      activeConfigDir: 'D:\\portable-data',
      configDirSource: 'portable',
    })
    expect(useSettingsStore.getState().appModeRequiresRestart).toBe(true)
  })
})

describe('settingsStore desktop notification persistence', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  it('defaults desktop notifications to explicit opt-in', async () => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn(),
        getCurrent: vi.fn(),
        setCurrent: vi.fn(),
        getEffort: vi.fn(),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    expect(useSettingsStore.getState().desktopNotificationsEnabled).toBe(false)
  })

  it('keeps desktop notifications disabled when user settings do not opt in', async () => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue({}),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().fetchAll()

    expect(useSettingsStore.getState().desktopNotificationsEnabled).toBe(false)
  })

  it('persists the latest desktop notification toggle when saves overlap', async () => {
    const pendingSaves: Array<() => void> = []
    const updateUser = vi.fn(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          pendingSaves.push(() => resolve({ ok: true }))
        }),
    )

    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser,
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn(),
        getCurrent: vi.fn(),
        setCurrent: vi.fn(),
        getEffort: vi.fn(),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    const firstSave = useSettingsStore.getState().setDesktopNotificationsEnabled(false)
    await vi.waitFor(() => {
      expect(updateUser).toHaveBeenCalledWith({ desktopNotificationsEnabled: false })
    })

    const secondSave = useSettingsStore.getState().setDesktopNotificationsEnabled(true)
    expect(useSettingsStore.getState().desktopNotificationsEnabled).toBe(true)

    pendingSaves.shift()?.()
    await vi.waitFor(() => {
      expect(updateUser).toHaveBeenCalledWith({ desktopNotificationsEnabled: true })
    })
    pendingSaves.shift()?.()
    await Promise.all([firstSave, secondSave])

    expect(updateUser).toHaveBeenLastCalledWith({ desktopNotificationsEnabled: true })
    expect(useSettingsStore.getState().desktopNotificationsEnabled).toBe(true)
  })
})

describe('settingsStore thinking persistence', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  it('persists both enabled and disabled thinking states explicitly', async () => {
    const updateUser = vi.fn().mockResolvedValue({})

    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser,
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn(),
        getCurrent: vi.fn(),
        setCurrent: vi.fn(),
        getEffort: vi.fn(),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn(),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().setThinkingEnabled(false)
    await useSettingsStore.getState().setThinkingEnabled(true)

    expect(updateUser).toHaveBeenNthCalledWith(1, { alwaysThinkingEnabled: false })
    expect(updateUser).toHaveBeenNthCalledWith(2, { alwaysThinkingEnabled: true })
    expect(useSettingsStore.getState().thinkingEnabled).toBe(true)
  })

  it('rolls back the thinking toggle when persistence fails', async () => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser: vi.fn().mockRejectedValue(new Error('save failed')),
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn(),
        getCurrent: vi.fn(),
        setCurrent: vi.fn(),
        getEffort: vi.fn(),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn(),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().setThinkingEnabled(false)

    expect(useSettingsStore.getState().thinkingEnabled).toBe(true)
  })
})

describe('settingsStore workflow keyword persistence', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  it('keeps the Ultracode trigger enabled for an old settings file with no field', async () => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue({}),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            token: null,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
            fixedPort: null,
            disconnectGraceSeconds: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().fetchAll()

    expect(useSettingsStore.getState().workflowKeywordTriggerEnabled).toBe(true)
  })

  it('persists both disabling and restoring the Ultracode trigger', async () => {
    const updateUser = vi.fn().mockResolvedValue({})
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser,
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().setWorkflowKeywordTriggerEnabled(false)
    await useSettingsStore.getState().setWorkflowKeywordTriggerEnabled(true)

    expect(updateUser).toHaveBeenNthCalledWith(1, { workflowKeywordTriggerEnabled: false })
    expect(updateUser).toHaveBeenNthCalledWith(2, { workflowKeywordTriggerEnabled: true })
    expect(useSettingsStore.getState().workflowKeywordTriggerEnabled).toBe(true)
  })
})

describe('settingsStore next-prompt suggestions', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  // Each suggestion costs an extra model request, so only an explicit `true`
  // turns it on: an old settings file, or a malformed value, stays off.
  it.each([
    [{}, false],
    [{ nextPromptSuggestionsEnabled: 'true' }, false],
    [{ nextPromptSuggestionsEnabled: false }, false],
    [{ nextPromptSuggestionsEnabled: true }, true],
  ])('loads %j as enabled=%s', async (userSettings, expected) => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue(userSettings),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            token: null,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
            fixedPort: null,
            disconnectGraceSeconds: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')
    await useSettingsStore.getState().fetchAll()

    expect(useSettingsStore.getState().nextPromptSuggestionsEnabled).toBe(expected)
  })
})

describe('settingsStore Agent Teams persistence', () => {
  const updateUser = vi.fn()
  const getUser = vi.fn()

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
    updateUser.mockReset().mockResolvedValue({ ok: true })
    getUser.mockReset().mockResolvedValue({})
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser,
        updateUser,
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: { get: vi.fn().mockResolvedValue({ settings: {} }) },
    }))
    vi.doMock('../api/traces', () => ({
      tracesApi: { getSettings: vi.fn().mockResolvedValue({ enabled: true, storageDir: '/tmp/test-traces' }) },
    }))
  })

  it.each([
    [{}, true],
    [{ agentTeamsEnabled: true }, true],
    [{ agentTeamsEnabled: false }, false],
  ])('loads Agent Teams from user settings %j', async (settings, expected) => {
    getUser.mockResolvedValue(settings)
    const { useSettingsStore } = await import('./settingsStore')
    expect(useSettingsStore.getState().agentTeamsEnabled).toBe(true)
    await useSettingsStore.getState().fetchAll()
    expect(useSettingsStore.getState().agentTeamsEnabled).toBe(expected)
  })

  it('persists disabling and re-enabling Agent Teams', async () => {
    const { useSettingsStore } = await import('./settingsStore')
    await useSettingsStore.getState().setAgentTeamsEnabled(false)
    expect(useSettingsStore.getState().agentTeamsEnabled).toBe(false)
    await useSettingsStore.getState().setAgentTeamsEnabled(true)
    expect(updateUser).toHaveBeenNthCalledWith(1, { agentTeamsEnabled: false })
    expect(updateUser).toHaveBeenNthCalledWith(2, { agentTeamsEnabled: true })
    expect(useSettingsStore.getState().agentTeamsEnabled).toBe(true)
  })

  it.each([true, false])('rolls back an optimistic update from %s and rejects on save failure', async (previous) => {
    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({ agentTeamsEnabled: previous })
    const deferred = createDeferred<{ ok: boolean }>()
    updateUser.mockReturnValueOnce(deferred.promise)
    const saving = useSettingsStore.getState().setAgentTeamsEnabled(!previous)
    expect(useSettingsStore.getState().agentTeamsEnabled).toBe(!previous)
    const failure = new Error('disk full')
    const rejected = expect(saving).rejects.toBe(failure)
    deferred.reject(failure)
    await rejected
    expect(useSettingsStore.getState().agentTeamsEnabled).toBe(previous)
  })
})

describe('settingsStore Auto-dream persistence', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  it('keeps Auto-dream off unless user settings opt in', async () => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue({}),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    expect(useSettingsStore.getState().autoDreamEnabled).toBe(false)
    await useSettingsStore.getState().fetchAll()
    expect(useSettingsStore.getState().autoDreamEnabled).toBe(false)
  })

  it('hydrates and persists Auto-dream explicitly', async () => {
    const updateUser = vi.fn().mockResolvedValue({})

    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue({ autoDreamEnabled: true }),
        updateUser,
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().fetchAll()
    expect(useSettingsStore.getState().autoDreamEnabled).toBe(true)

    await useSettingsStore.getState().setAutoDreamEnabled(false)

    expect(updateUser).toHaveBeenCalledWith({ autoDreamEnabled: false })
    expect(useSettingsStore.getState().autoDreamEnabled).toBe(false)
  })
})

describe('settingsStore connection-bound saves', () => {
  type Preferences = ReturnType<typeof import('./settingsStore').useSettingsStore.getState>
  const updateUser = vi.fn()
  const getUser = vi.fn()
  const setPermissionMode = vi.fn()

  beforeEach(() => {
    vi.resetModules()
    updateUser.mockReset().mockResolvedValue({ ok: true })
    getUser.mockReset().mockResolvedValue({})
    setPermissionMode.mockReset().mockResolvedValue({ ok: true })
    vi.doMock('../api/settings', () => ({
      settingsApi: { updateUser, getUser, setPermissionMode, getPermissionMode: async () => ({ mode: 'default' }) },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: async () => ({ models: [] }),
        getCurrent: async () => ({ model: null }),
        getEffort: async () => ({ level: 'medium' }),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: { get: async () => ({ settings: { enabled: false } }) },
    }))
  })

  afterEach(() => {
    vi.doUnmock('../api/settings')
    vi.doUnmock('../api/models')
    vi.doUnmock('../api/h5Access')
  })

  it('clears confirmed Auto consent until the replacement host loads its own preference', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    await store.getState().acceptAutoModeOptIn()
    expect(store.getState().autoModeOptInAccepted).toBe(true)
    endConnection()
    expect(store.getState().autoModeOptInAccepted).toBe(false)
    getUser.mockResolvedValueOnce({ skipAutoPermissionPrompt: true })
    await store.getState().fetchAll()
    expect(store.getState().autoModeOptInAccepted).toBe(true)
    expect(updateUser).toHaveBeenCalledExactlyOnceWith({ skipAutoPermissionPrompt: true })
  })

  it.each([200, 403])('retires a previous host’s Auto consent after switching away and back (%s)', async status => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const old = createDeferred<{ ok: true }>()
    updateUser.mockReturnValueOnce(old.promise)
    const result = Promise.allSettled([store.getState().acceptAutoModeOptIn()])
    expect(updateUser).toHaveBeenCalledExactlyOnceWith({ skipAutoPermissionPrompt: true })
    expect(store.getState().autoModeOptInAccepted).toBe(true)
    endConnection()
    endConnection()
    const accepted = status === 403
    getUser.mockResolvedValueOnce({ skipAutoPermissionPrompt: accepted })
    await store.getState().fetchAll()
    if (status === 403) old.reject(new ApiError(403, { error: 'Forbidden' }))
    else old.resolve({ ok: true })
    const [reply] = await result
    expect(store.getState().autoModeOptInAccepted).toBe(accepted)
    expect(reply).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
    expect(updateUser).toHaveBeenCalledOnce()
  })

  it('rolls back denied Auto consent on its own host and preserves a later save against an older read', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const denied = new ApiError(403, { error: 'Forbidden' })
    updateUser.mockRejectedValueOnce(denied)
    await expect(store.getState().acceptAutoModeOptIn()).rejects.toBe(denied)
    expect(store.getState().autoModeOptInAccepted).toBe(false)
    const old = createDeferred<Record<string, unknown>>()
    getUser.mockReturnValueOnce(old.promise)
    const loading = store.getState().fetchAll()
    await store.getState().acceptAutoModeOptIn()
    old.resolve({ skipAutoPermissionPrompt: false })
    await loading
    expect(store.getState().autoModeOptInAccepted).toBe(true)
    expect(updateUser).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['maxConcurrentSubagents', 2, 3, 8, (state: Preferences) => state.setMaxConcurrentSubagents(3)],
    ['agentTeamsEnabled', false, true, true, (state: Preferences) => state.setAgentTeamsEnabled(true)],
    ['autoDreamEnabled', true, false, false, (state: Preferences) => state.setAutoDreamEnabled(false)],
  ] as const)('keeps the replacement host’s %s after the old host replies 403', async (key, initial, next, replacement, save) => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const old = createDeferred<void>()
    updateUser.mockReturnValueOnce(old.promise)
    store.setState({ [key]: initial })
    const saving = save(store.getState())
    expect(store.getState()[key]).toBe(next)
    expect(updateUser).toHaveBeenCalledExactlyOnceWith({ [key]: next })
    endConnection()
    getUser.mockResolvedValueOnce({ [key]: replacement })
    await store.getState().fetchAll()
    expect(store.getState()[key]).toBe(replacement)
    const denied = new ApiError(403, { error: 'Forbidden' })
    old.reject(denied)
    await expect(saving).rejects.toBe(denied)
    expect(store.getState()[key]).toBe(replacement)
    expect(updateUser).toHaveBeenCalledOnce()
  })

  it('rolls back a rejected Auto-dream update and propagates the error on the same host', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const denied = new ApiError(403, { error: 'Forbidden' })
    updateUser.mockRejectedValueOnce(denied)
    await expect(store.getState().setAutoDreamEnabled(true)).rejects.toBe(denied)
    expect(store.getState().autoDreamEnabled).toBe(false)
  })

  it('clears web search credentials as soon as the connection changes and ignores a late rollback', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const previous = createDeferred<void>()
    store.setState({ webSearch: { mode: 'brave', braveApiKey: 'fixture-initial' } })
    updateUser.mockReturnValueOnce(previous.promise)
    const saving = store.getState().setWebSearch({ mode: 'tavily', tavilyApiKey: 'fixture-edit' })
    expect(updateUser).toHaveBeenCalledExactlyOnceWith({
      webSearch: { mode: 'tavily', tavilyApiKey: 'fixture-edit', braveApiKey: '', deepseekApiKey: '' },
    })
    endConnection()
    const cleared = store.getState().webSearch
    endConnection()
    getUser.mockResolvedValueOnce({ webSearch: { mode: 'deepseek', deepseekApiKey: 'fixture-active' } })
    await store.getState().fetchAll()
    previous.reject(new Error('previous host failed'))
    await saving
    expect(cleared).toEqual({ mode: 'auto', tavilyApiKey: '', braveApiKey: '', deepseekApiKey: '' })
    expect(store.getState().webSearch).toEqual({
      mode: 'deepseek', tavilyApiKey: '', braveApiKey: '', deepseekApiKey: 'fixture-active',
    })
    expect(updateUser).toHaveBeenCalledOnce()
  })

  it.each(['thinking', 'permission'])('ignores a late %s rollback after switching away and back', async kind => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const prior = createDeferred<void>()
    const write = kind === 'thinking' ? updateUser : setPermissionMode
    write.mockReturnValueOnce(prior.promise)
    store.setState({ thinkingEnabled: true, permissionMode: 'default' })
    const saving = kind === 'thinking'
      ? store.getState().setThinkingEnabled(false)
      : store.getState().setPermissionMode('plan')
    expect(write).toHaveBeenCalledExactlyOnceWith(kind === 'thinking' ? { alwaysThinkingEnabled: false } : 'plan')
    endConnection()
    endConnection()
    store.setState({ thinkingEnabled: false, permissionMode: 'plan' })
    prior.reject(new Error('previous host failed'))
    await saving
    expect(store.getState()).toMatchObject({ thinkingEnabled: false, permissionMode: 'plan' })
    expect(write).toHaveBeenCalledOnce()
  })

  it('rolls back rejected search and permission changes on their own host', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const original = { mode: 'brave' as const, braveApiKey: 'fixture-saved' }
    store.setState({ webSearch: original, permissionMode: 'default' })
    updateUser.mockResolvedValueOnce({ ok: false })
    setPermissionMode.mockRejectedValueOnce(new Error('offline'))
    await store.getState().setWebSearch({ mode: 'auto' })
    await store.getState().setPermissionMode('plan')
    expect(store.getState()).toMatchObject({ webSearch: original, permissionMode: 'default' })
  })

  it('keeps a saved web search edit when an older settings read returns late', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const old = createDeferred<Record<string, unknown>>()
    getUser.mockReturnValueOnce(old.promise)
    const loading = store.getState().fetchAll()
    await store.getState().setWebSearch({ mode: 'brave', braveApiKey: 'fixture-edited' })
    old.resolve({ webSearch: { mode: 'auto' }, language: 'es' })
    await loading
    expect(store.getState()).toMatchObject({
      webSearch: { mode: 'brave', braveApiKey: 'fixture-edited' }, responseLanguage: 'es',
    })
  })

  it('keeps the next host’s response language and output style after late failures', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const phone = await import('../lib/phoneWorkspace')
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    const previous = createDeferred<void>()
    try {
      updateUser.mockReturnValueOnce(previous.promise).mockReturnValueOnce(previous.promise)
      const old = Promise.allSettled([
        store.getState().setResponseLanguage('english'),
        store.getState().setOutputStyle('Learning'),
      ])
      expect(updateUser).toHaveBeenCalledTimes(2)
      endConnection()
      store.setState({ responseLanguage: 'fr', outputStyle: 'Explanatory' })
      previous.reject(new Error('old host error'))
      await old
      expect(store.getState()).toMatchObject({
        responseLanguage: 'fr', outputStyle: 'Explanatory', outputStyleError: null, outputStylesLoading: false,
      })
    } finally {
      host.mockRestore()
    }
  })

  it('sends an explicit empty language in the desktop response language reset PUT', async () => {
    vi.doUnmock('../api/settings')
    const { setApiConnection } = await import('../api/client')
    const { useSettingsStore: store } = await import('./settingsStore')
    setApiConnection('https://settings.invalid', null)
    store.setState({ responseLanguage: 'chinese' })
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }))
    try {
      await store.getState().setResponseLanguage('')
      expect(request).toHaveBeenCalledOnce()
      expect(request).toHaveBeenCalledWith('https://settings.invalid/api/settings/user', expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ language: '' }),
      }))
      expect(store.getState().responseLanguage).toBe('')
    } finally {
      request.mockRestore()
    }
  })

  it('rolls back a rejected response language reset only on the originating host', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const previous = createDeferred<void>()
    store.setState({ responseLanguage: 'chinese' })
    updateUser.mockResolvedValueOnce({ ok: false }).mockReturnValueOnce(previous.promise)
    await store.getState().setResponseLanguage('')
    expect(store.getState().responseLanguage).toBe('chinese')

    const reset = store.getState().setResponseLanguage('')
    expect(updateUser).toHaveBeenNthCalledWith(2, { language: '' })
    endConnection()
    await store.getState().fetchAll()
    previous.reject(new Error('previous host failed'))
    await reset
    expect(store.getState().responseLanguage).toBe('')
  })

  it.each([false, true])('restores the last saved response language after rapid edits (first accepted: %s)', async accepted => {
    const { useSettingsStore: store } = await import('./settingsStore')
    getUser.mockResolvedValueOnce({ language: 'chinese' })
    await store.getState().fetchAll()
    const first = createDeferred<void>()
    const second = createDeferred<void>()
    updateUser.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { setResponseLanguage } = store.getState()
    const earlier = setResponseLanguage('english')
    expect(updateUser).toHaveBeenCalledWith({ language: 'english' })
    const results = Promise.allSettled([earlier, setResponseLanguage('')])
    await Promise.resolve()
    const dispatched = updateUser.mock.calls.length
    expect(store.getState().responseLanguage).toBe('')

    if (accepted) first.resolve()
    else first.reject(new Error('first save failed'))
    await vi.waitFor(() => expect(updateUser).toHaveBeenCalledTimes(2))
    expect(store.getState().responseLanguage).toBe('')
    second.reject(new Error('reset failed'))
    expect((await results).map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(updateUser.mock.calls).toEqual([[{ language: 'english' }], [{ language: '' }]])
    expect({ dispatched, restored: store.getState().responseLanguage }).toEqual({
      dispatched: 1,
      restored: accepted ? 'english' : 'chinese',
    })
  })

  it.each(['before', 'during'])('ignores stale response language reads started %s a save', async timing => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { fetchAll, setResponseLanguage } = store.getState()
    const stale = createDeferred<object>()
    getUser.mockReturnValueOnce(stale.promise)
    const earlier = timing === 'before' ? fetchAll() : null
    const saving = setResponseLanguage('japanese')
    const refresh = earlier ?? fetchAll()
    await saving
    stale.resolve({ language: 'chinese', chatSendBehavior: 'modifierEnter' })
    await refresh
    expect(store.getState()).toMatchObject({ responseLanguage: 'japanese', chatSendBehavior: 'modifierEnter' })

    getUser.mockResolvedValueOnce({ language: 'zh-CN' })
    await fetchAll()
    expect(store.getState().responseLanguage).toBe('zh-CN')
  })

  it('clears the response language and retires pending edits across A → B → A', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { setApiConnection } = await import('../api/client')
    const { fetchAll, setResponseLanguage } = store.getState()
    setApiConnection('https://alpha.invalid', null)
    getUser.mockResolvedValueOnce({ language: 'chinese' })
    await fetchAll()
    setApiConnection('https://beta.invalid', null)
    const afterLoadedHost = store.getState().responseLanguage
    getUser.mockResolvedValueOnce({ language: 'french' })
    await fetchAll()

    const old = createDeferred<void>()
    updateUser.mockReturnValueOnce(old.promise)
    const retired = Promise.allSettled([setResponseLanguage('english'), setResponseLanguage('japanese')])
    setApiConnection('https://alpha.invalid', null)
    const afterPendingHost = store.getState().responseLanguage
    const current = setResponseLanguage('german')
    const sent = updateUser.mock.calls.map(([patch]) => patch)
    old.reject(new Error('retired host failed'))
    await expect(current).resolves.toBeUndefined()
    expect((await retired).map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
    expect({ afterLoadedHost, afterPendingHost, sent }).toEqual({
      afterLoadedHost: '',
      afterPendingHost: '',
      sent: [{ language: 'english' }, { language: 'german' }],
    })
    expect(updateUser).toHaveBeenCalledTimes(2)
    expect(store.getState().responseLanguage).toBe('german')
  })

  it('restores the confirmed chat send behavior when both consecutive saves fail', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    getUser.mockResolvedValueOnce({ chatSendBehavior: 'modifierEnter' })
    await store.getState().fetchAll()
    const first = createDeferred<void>()
    const second = createDeferred<void>()
    updateUser.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { setChatSendBehavior } = store.getState()
    const earlier = setChatSendBehavior('enter')
    await vi.waitFor(() => expect(updateUser).toHaveBeenCalledOnce())
    expect(store.getState().chatSendBehavior).toBe('enter')
    const results = Promise.allSettled([earlier, setChatSendBehavior('modifierEnter')])
    await Promise.resolve()
    const dispatched = updateUser.mock.calls.length
    expect(store.getState().chatSendBehavior).toBe('modifierEnter')

    first.reject(new Error('first save failed'))
    await vi.waitFor(() => expect(updateUser).toHaveBeenCalledTimes(2))
    second.reject(new Error('second save failed'))
    expect((await results).map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(updateUser.mock.calls.map(([patch]) => patch)).toEqual([
      { chatSendBehavior: 'enter' },
      { chatSendBehavior: 'modifierEnter' },
    ])
    expect({ dispatched, restored: store.getState().chatSendBehavior }).toEqual({
      dispatched: 1,
      restored: 'modifierEnter',
    })
  })

  it('keeps the last accepted chat send behavior after a failed reversal and a stale refresh', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { setChatSendBehavior, fetchAll } = store.getState()
    const stale = createDeferred<object>()
    getUser.mockReturnValueOnce(stale.promise)
    const refresh = fetchAll()
    updateUser.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false })
    const results = await Promise.allSettled([setChatSendBehavior('modifierEnter'), setChatSendBehavior('enter')])
    stale.resolve({ chatSendBehavior: 'enter' })
    await refresh
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
    expect(store.getState().chatSendBehavior).toBe('modifierEnter')
    await fetchAll()
    expect(store.getState().chatSendBehavior).toBe('enter')
  })

  it('updates only the phone request timeout and rolls back a rejected WebFetch preference', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const phone = await import('../lib/phoneWorkspace')
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = '/private/project'
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    try {
      await store.getState().setNetwork({ aiRequestTimeoutMs: 60000, proxy: { mode: 'system', url: '' } })
      expect(updateUser).toHaveBeenCalledWith({ network: { aiRequestTimeoutMs: 60000 } })
      updateUser.mockResolvedValueOnce({ ok: false })
      await store.getState().setSkipWebFetchPreflight(false)
      expect(store.getState().skipWebFetchPreflight).toBe(true)
      expect(updateUser).toHaveBeenLastCalledWith({ skipWebFetchPreflight: false })
      const { useUIStore } = await import('./uiStore')
      expect(useUIStore.getState().toasts.at(-1)?.type).toBe('error')
    } finally {
      host.mockRestore()
    }
  })

  it('retires an old WebFetch save without applying it or its rollback to the next connection', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const previous = createDeferred<void>()
    updateUser.mockReturnValueOnce(previous.promise)
    const pending = store.getState().setSkipWebFetchPreflight(false)
    await vi.waitFor(() => expect(updateUser).toHaveBeenCalledOnce())
    const queued = store.getState().setSkipWebFetchPreflight(true)
    endConnection()
    store.setState({ skipWebFetchPreflight: false })
    previous.reject(new Error('old write'))
    await Promise.all([pending, queued])
    expect(updateUser).toHaveBeenCalledOnce()
    expect(store.getState().skipWebFetchPreflight).toBe(false)
  })

  const writes = [
    ['chatSendBehavior', (s: Preferences) => s.setChatSendBehavior('modifierEnter')],
    ['desktopTerminal', (s: Preferences) => s.setDesktopTerminal({ startupShell: 'pwsh' })],
    ['network', (s: Preferences) => s.setNetwork({ aiRequestTimeoutMs: 90_000, proxy: { mode: 'direct', url: '' } })],
    ['localRedaction', (s: Preferences) => s.setLocalRedaction({ enabled: true, personalInfo: true, customWords: ['fixture'] })],
    ['autoQuestion', (s: Preferences) => s.setAutoQuestion({ enabled: true, timeoutMinutes: 10 })],
    ['autoUpdateEnabled', (s: Preferences) => s.setAutoUpdateEnabled(false)],
    ['desktopNotificationsEnabled', (s: Preferences) => s.setDesktopNotificationsEnabled(true)],
    ['leanModeEnabled', (s: Preferences) => s.setLeanModeEnabled(true)],
    ['autoCompactPercent', (s: Preferences) => s.setAutoCompactPercent(70)],
    ['outputLimitRetry', (s: Preferences) => s.setOutputLimitRetry('off')],
  ] as const

  it.each(writes)('never sends a queued %s write after A → B → A', async (key, write) => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { setApiConnection } = await import('../api/client')
    setApiConnection('https://alpha.invalid', null)
    const result = Promise.allSettled([write(store.getState())])
    setApiConnection('https://beta.invalid', null)
    setApiConnection('https://alpha.invalid', null)
    const [outcome] = await result
    expect(updateUser).not.toHaveBeenCalled()
    // GeneralSettings invokes the notification toggle without a rejection handler.
    if (key === 'desktopNotificationsEnabled') expect(outcome.status).toBe('fulfilled')
    else expect(outcome).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
  })

  it.each(writes)('isolates late %s replies and lets the next host save immediately', async (key, write) => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const previous = createDeferred<void>()
    updateUser.mockReturnValueOnce(previous.promise)
    const old = Promise.allSettled([write(store.getState()), write(store.getState())])
    await vi.waitFor(() => expect(updateUser).toHaveBeenCalledOnce())
    endConnection()
    await store.getState().fetchAll()
    const fromNewHost = store.getState()[key]
    const current = Promise.allSettled([write(store.getState())])
    try {
      await vi.waitFor(() => expect(updateUser).toHaveBeenCalledTimes(2))
    } finally {
      previous.resolve()
      await Promise.all([old, current])
    }
    expect((await current)[0].status).toBe('fulfilled')
    expect(updateUser).toHaveBeenCalledTimes(2)
    expect(store.getState()[key]).not.toEqual(fromNewHost)
    if (key !== 'desktopNotificationsEnabled') {
      for (const outcome of await old) {
        expect(outcome).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
      }
    }
  })

  it.each(writes)('rolls back a negative %s acknowledgement and accepts a retry', async (key, write) => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const previous = store.getState()[key]
    updateUser.mockResolvedValueOnce({ ok: false })
    const [outcome] = await Promise.allSettled([write(store.getState())])
    expect(outcome.status).toBe(key === 'desktopNotificationsEnabled' ? 'fulfilled' : 'rejected')
    expect(store.getState()[key]).toEqual(previous)
    await write(store.getState())
    expect(updateUser).toHaveBeenCalledTimes(2)
    expect(store.getState()[key]).toEqual(updateUser.mock.calls[1]?.[0][key])
  })

  it('distinguishes a failed notification re-enable from the previously confirmed on state', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { setDesktopNotificationsEnabled: toggle } = store.getState()
    const first = createDeferred<void>()
    const last = createDeferred<void>()
    updateUser.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
    const on = toggle(true)
    await vi.waitFor(() => expect(updateUser).toHaveBeenCalledOnce())
    const off = toggle(false)
    const again = toggle(true)
    first.resolve()
    await Promise.all([on, off])
    const during = store.getState().desktopNotificationsSaveStatus
    last.reject(new Error('save failed'))
    await expect(again).resolves.toBeUndefined()
    expect(during).toBe('saving')
    expect(store.getState()).toMatchObject({ desktopNotificationsEnabled: true, desktopNotificationsSaveStatus: 'failed' })
    expect(updateUser.mock.calls).toEqual([[{ desktopNotificationsEnabled: true }], [{ desktopNotificationsEnabled: true }]])
    await toggle(false)
    expect(store.getState()).toMatchObject({ desktopNotificationsEnabled: false, desktopNotificationsSaveStatus: 'idle' })
  })

  it('keeps a new notification save pending while a retired host settles', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const first = createDeferred<void>()
    const next = createDeferred<void>()
    updateUser.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
    const old = store.getState().setDesktopNotificationsEnabled(true)
    await vi.waitFor(() => expect(updateUser).toHaveBeenCalledOnce())
    endConnection()
    const reset = store.getState().desktopNotificationsSaveStatus
    const current = store.getState().setDesktopNotificationsEnabled(true)
    first.reject(new Error('old reply'))
    await old
    const during = store.getState().desktopNotificationsSaveStatus
    next.resolve()
    await current
    expect(reset).toBe('idle')
    expect(during).toBe('saving')
    expect(store.getState()).toMatchObject({ desktopNotificationsEnabled: true, desktopNotificationsSaveStatus: 'idle' })
  })

  it('keeps accepted edits in order on the same connection and saves unrelated preferences independently', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { setApiConnection } = await import('../api/client')
    setApiConnection('https://alpha.invalid', null)
    await store.getState().fetchAll()
    const first = createDeferred<void>()
    updateUser.mockReturnValueOnce(first.promise)
    const font = store.getState().setDesktopTerminal({ fontFamily: 'Alpha' })
    const shell = store.getState().setDesktopTerminal({ startupShell: 'pwsh' })
    setApiConnection('https://alpha.invalid/', null)
    try {
      await store.getState().setOutputLimitRetry('off')
      expect(updateUser).toHaveBeenCalledTimes(2)
      expect(updateUser).toHaveBeenLastCalledWith({ outputLimitRetry: 'off' })
    } finally {
      first.resolve()
      await Promise.all([font, shell])
    }
    expect(updateUser).toHaveBeenCalledTimes(3)
    expect(updateUser.mock.calls[2]?.[0].desktopTerminal).toMatchObject({ fontFamily: 'Alpha', startupShell: 'pwsh' })
    expect(store.getState().outputLimitRetry).toBe('off')
  })

  it.each(['before', 'during'])('ignores stale network reads started %s a save', async timing => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { setNetwork, fetchAll, network } = store.getState()
    const next = { ...network, aiRequestTimeoutMs: 90_000 }
    const old = createDeferred<object>()
    getUser.mockReturnValueOnce(old.promise)
    const refresh = timing === 'before' ? fetchAll() : null
    const saving = setNetwork(next)
    const loading = refresh ?? fetchAll()
    await saving
    old.resolve({ network, language: 'fr' })
    await loading
    expect(store.getState()).toMatchObject({ network: next, responseLanguage: 'fr' })
    getUser.mockResolvedValueOnce({ network })
    await fetchAll()
    expect(store.getState().network).toEqual(network)
  })

  it.each([true, false])('orders network writes from both panels and rolls back only unconfirmed changes (second ok: %s)', async ok => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { setNetwork, network } = store.getState()
    const first = createDeferred<void>()
    const next = { ...network, aiRequestTimeoutMs: 120_000 }
    updateUser.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ ok })
    const writes = Promise.allSettled([
      setNetwork({ ...network, aiRequestTimeoutMs: 90_000 }),
      setNetwork(next),
    ])
    await Promise.resolve()
    const dispatched = updateUser.mock.calls.length
    expect(store.getState().network).toEqual(next)
    first.reject(new Error('earlier save failed'))
    const [earlier, latest] = await writes
    expect(dispatched).toBe(1)
    expect(updateUser.mock.calls.map(([patch]) => patch.network.aiRequestTimeoutMs)).toEqual([90_000, 120_000])
    expect(earlier.status).toBe('rejected')
    expect(latest.status).toBe(ok ? 'fulfilled' : 'rejected')
    expect(store.getState().network).toEqual(ok ? next : network)
  })

  it('drops a previous network proxy and ignores a late failure after returning to the same host', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { setApiConnection } = await import('../api/client')
    const alpha = { aiRequestTimeoutMs: 60_000, proxy: { mode: 'manual' as const, url: 'http://alpha.invalid:8000' } }
    setApiConnection('https://alpha.invalid', null)
    getUser.mockResolvedValueOnce({ network: alpha })
    await store.getState().fetchAll()
    const old = createDeferred<void>()
    updateUser.mockReturnValueOnce(old.promise)
    const saving = Promise.allSettled([store.getState().setNetwork({ ...alpha, aiRequestTimeoutMs: 90_000 })])
    await vi.waitFor(() => expect(updateUser).toHaveBeenCalledOnce())
    setApiConnection('https://beta.invalid', null)
    const reset = store.getState().network
    setApiConnection('https://alpha.invalid', null)
    await store.getState().fetchAll()
    const next = { aiRequestTimeoutMs: 132_000, proxy: { mode: 'direct' as const, url: '' } }
    await store.getState().setNetwork(next)
    old.reject(new Error('retired request'))
    expect((await saving)[0]).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
    expect(reset).toEqual(store.getInitialState().network)
    expect(store.getState().network).toEqual(next)
    expect(updateUser).toHaveBeenCalledTimes(2)
  })

  it('suspends automatic updates and drops the old proxy until the current connection loads', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { setApiConnection } = await import('../api/client')
    const proxy = { mode: 'manual', url: 'http://alpha.invalid:8080' }
    getUser.mockResolvedValueOnce({ autoUpdateEnabled: true, updateProxy: proxy })
    await store.getState().fetchAll()
    const old = createDeferred<object>()
    getUser.mockReturnValueOnce(old.promise)
    const slowRead = store.getState().fetchAll()
    setApiConnection('https://beta.invalid', null)
    expect(store.getState()).toMatchObject({ autoUpdateEnabled: false, updateProxy: { mode: 'system', url: '' } })
    getUser.mockRejectedValueOnce(new Error('offline'))
    await expect(store.getState().fetchAll()).rejects.toThrow('offline')
    old.resolve({ autoUpdateEnabled: true, updateProxy: proxy })
    await slowRead
    expect(store.getState().autoUpdateEnabled).toBe(false)
    await store.getState().fetchAll()
    expect(store.getState().autoUpdateEnabled).toBe(true)
    expect(updateUser).not.toHaveBeenCalled()
  })

  it('does not roll back the new update proxy when an old save fails', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const old = createDeferred<void>()
    updateUser.mockReturnValueOnce(old.promise)
    const saving = store.getState().setUpdateProxy({ mode: 'manual', url: 'http://alpha.invalid:8080' })
    endConnection()
    const proxy = { mode: 'manual', url: 'http://beta.invalid:8080' }
    getUser.mockResolvedValueOnce({ updateProxy: proxy })
    await store.getState().fetchAll()
    old.reject(new Error('old proxy failed'))
    await expect(saving).rejects.toThrow('old proxy failed')
    expect(store.getState().updateProxy).toEqual(proxy)
  })

  it('drops an unconfirmed automatic update opt-in on connection replacement', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    getUser.mockResolvedValueOnce({ autoUpdateEnabled: false })
    await store.getState().fetchAll()
    const toggle = store.getState().setAutoUpdateEnabled(true)
    endConnection()
    await expect(toggle).rejects.toMatchObject({ name: 'AbortError' })
    expect(store.getState().autoUpdateEnabled).toBe(false)
    expect(updateUser).not.toHaveBeenCalled()
    await store.getState().fetchAll()
    expect(store.getState().autoUpdateEnabled).toBe(true)
  })

  it.each(['fulfilled', 'rejected'])('ignores a %s old terminal write when rolling back on B', async outcome => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const previous = createDeferred<void>()
    updateUser.mockReturnValueOnce(previous.promise)
    const old = Promise.allSettled([store.getState().setDesktopTerminal({ fontFamily: 'Alpha' })])
    await vi.waitFor(() => expect(updateUser).toHaveBeenCalledOnce())
    endConnection()
    getUser.mockResolvedValueOnce({ desktopTerminal: { startupShell: 'cmd', fontFamily: 'Beta' } })
    await store.getState().fetchAll()
    const beta = store.getState().desktopTerminal
    if (outcome === 'fulfilled') previous.resolve()
    else previous.reject(new Error('old host error'))
    await old
    expect(store.getState().desktopTerminal).toEqual(beta)
    updateUser.mockRejectedValueOnce(new Error('new host error'))
    await expect(store.getState().setDesktopTerminal({ fontSize: 22 })).rejects.toThrow('new host error')
    expect(store.getState().desktopTerminal).toEqual(beta)
    expect(updateUser).toHaveBeenLastCalledWith({ desktopTerminal: { ...beta, fontSize: 22 } })
  })

  it('never merges old shell or font values into a partial edit before B loads', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { endConnection } = await import('../api/connectionLifetime')
    await store.getState().setDesktopTerminal({ fontFamily: 'Alpha', customShellPath: 'Alpha.exe' })
    endConnection()
    await store.getState().setDesktopTerminal({ startupShell: 'cmd' })
    expect(updateUser.mock.calls[1]?.[0].desktopTerminal).toEqual({ startupShell: 'cmd' })
    expect(store.getState().desktopTerminal).toMatchObject({ startupShell: 'cmd', fontFamily: '', customShellPath: '' })
    await store.getState().setDesktopTerminal({ fontFamily: ' Beta ', fontSize: 18 })
    expect(updateUser.mock.calls[2]?.[0].desktopTerminal).toEqual({ fontFamily: 'Beta', fontSize: 18 })
  })

  it('keeps newer shell and redaction choices when an older settings read finishes', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const pending = createDeferred<object>()
    getUser.mockReturnValueOnce(pending.promise)
    const refresh = store.getState().fetchAll()
    const redaction = { enabled: true, personalInfo: false, customWords: ['current'] }
    await store.getState().setLocalRedaction(redaction)
    await store.getState().setDesktopTerminal({ startupShell: 'cmd' })
    pending.resolve({ language: 'fr' })
    await refresh
    expect(store.getState()).toMatchObject({
      responseLanguage: 'fr', desktopTerminal: { startupShell: 'cmd' }, localRedaction: redaction,
    })
  })

  it('does not acknowledge an explicit negative reply or carry a failed font change into a queued shell save', async () => {
    const { useSettingsStore: store } = await import('./settingsStore')
    const { setDesktopTerminal } = store.getState()
    await setDesktopTerminal({ fontFamily: 'Confirmed' })
    updateUser.mockResolvedValueOnce({ ok: false })
    const results = await Promise.allSettled([
      setDesktopTerminal({ fontFamily: 'Rejected' }),
      setDesktopTerminal({ startupShell: 'pwsh' }),
    ])
    expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled'])
    expect(updateUser.mock.calls[2]?.[0].desktopTerminal).toMatchObject({ fontFamily: 'Confirmed', startupShell: 'pwsh' })
    expect(store.getState().desktopTerminal).toMatchObject({ fontFamily: 'Confirmed', startupShell: 'pwsh' })
  })
})

describe('settingsStore desktop terminal persistence', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  it('hydrates desktop terminal settings from user settings and falls back to system defaults', async () => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue(terminalSettingsV1),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    expect(useSettingsStore.getState().desktopTerminal).toEqual({
      startupShell: 'system',
      customShellPath: '',
      fontFamily: '',
      fontSize: 13,
    })

    await useSettingsStore.getState().fetchAll()

    expect(useSettingsStore.getState().desktopTerminal).toEqual({
      startupShell: 'pwsh',
      customShellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      fontFamily: '',
      fontSize: 13,
    })
    const { settingsApi } = await import('../api/settings')
    expect(settingsApi.updateUser).not.toHaveBeenCalled()
    expect(terminalSettingsV1.desktopTerminal).not.toHaveProperty('fontFamily')

    vi.mocked(settingsApi.getUser).mockResolvedValue({ desktopTerminal: { fontFamily: ' Menlo ', fontSize: 18 } })
    await useSettingsStore.getState().fetchAll()
    expect(useSettingsStore.getState().desktopTerminal).toEqual({
      startupShell: 'system', customShellPath: '', fontFamily: 'Menlo', fontSize: 18,
    })
    vi.mocked(settingsApi.getUser).mockResolvedValue({})
    await useSettingsStore.getState().fetchAll()
    expect(useSettingsStore.getState().desktopTerminal).toEqual({
      startupShell: 'system', customShellPath: '', fontFamily: '', fontSize: 13,
    })
    expect(settingsApi.updateUser).not.toHaveBeenCalled()
  })

  it('preserves shell and font preferences across partial saves and rolls back failed typography', async () => {
    const updateUser = vi.fn().mockResolvedValue({ ok: true })
    vi.doMock('../api/settings', () => ({ settingsApi: { updateUser } }))
    const { useSettingsStore } = await import('./settingsStore')
    const save = useSettingsStore.getState().setDesktopTerminal
    await save({ startupShell: 'cmd' })
    await save({ fontFamily: ' MesloLGS NF ', fontSize: 18 })
    await save({ startupShell: 'pwsh' })
    const expected = { startupShell: 'pwsh', customShellPath: '', fontFamily: 'MesloLGS NF', fontSize: 18 }
    expect(updateUser).toHaveBeenLastCalledWith({ desktopTerminal: expected })
    expect(useSettingsStore.getState().desktopTerminal).toEqual(expected)
    updateUser.mockRejectedValueOnce(new Error('disk full'))
    await expect(save({ fontFamily: 'Hack Nerd Font Mono', fontSize: 24 })).rejects.toThrow('disk full')
    expect(useSettingsStore.getState().desktopTerminal).toEqual(expected)
    await save({ fontFamily: '', fontSize: 13 })
    expect(useSettingsStore.getState().desktopTerminal).toEqual({ ...expected, fontFamily: '', fontSize: 13 })
  })

  it('persists desktop terminal settings explicitly', async () => {
    const updateUser = vi.fn().mockResolvedValue({ ok: true })

    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser,
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn(),
        getCurrent: vi.fn(),
        setCurrent: vi.fn(),
        getEffort: vi.fn(),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().setDesktopTerminal({
      startupShell: 'custom',
      customShellPath: 'C:\\tools\\pwsh.exe',
      fontFamily: '',
      fontSize: 13,
    })

    expect(updateUser).toHaveBeenCalledWith({
      desktopTerminal: {
        startupShell: 'custom',
        customShellPath: 'C:\\tools\\pwsh.exe',
        fontFamily: '',
        fontSize: 13,
      },
    })
    expect(useSettingsStore.getState().desktopTerminal).toEqual({
      startupShell: 'custom',
      customShellPath: 'C:\\tools\\pwsh.exe',
      fontFamily: '',
      fontSize: 13,
    })
  })

  it('does not let an older failed save roll back a newer successful selection', async () => {
    const firstSave = createDeferred<Record<string, unknown>>()
    const updateUser = vi.fn()
      .mockImplementationOnce(() => firstSave.promise)
      .mockResolvedValueOnce({ ok: true })

    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser,
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')
    const oldRequest = useSettingsStore.getState().setDesktopTerminal({
      startupShell: 'powershell',
      customShellPath: '',
      fontFamily: '',
      fontSize: 13,
    })
    const oldRequestResult = oldRequest.catch((error) => error)
    const newRequest = useSettingsStore.getState().setDesktopTerminal({
      startupShell: 'pwsh',
      customShellPath: '',
      fontFamily: '',
      fontSize: 13,
    })

    expect(useSettingsStore.getState().desktopTerminal).toEqual({
      startupShell: 'pwsh',
      customShellPath: '',
      fontFamily: '',
      fontSize: 13,
    })
    await vi.waitFor(() => {
      expect(updateUser).toHaveBeenCalledTimes(1)
    })

    const saveError = new Error('first save failed')
    firstSave.reject(saveError)

    expect(await oldRequestResult).toBe(saveError)
    await newRequest
    expect(updateUser).toHaveBeenNthCalledWith(2, {
      desktopTerminal: {
        startupShell: 'pwsh',
        customShellPath: '',
        fontFamily: '',
        fontSize: 13,
      },
    })
    expect(useSettingsStore.getState().desktopTerminal).toEqual({
      startupShell: 'pwsh',
      customShellPath: '',
      fontFamily: '',
      fontSize: 13,
    })
  })

  it('rolls back a latest failed save to the last successfully persisted terminal settings', async () => {
    const updateUser = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error('second save failed'))

    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser,
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')
    const firstRequest = useSettingsStore.getState().setDesktopTerminal({
      startupShell: 'powershell',
      customShellPath: '',
      fontFamily: '',
      fontSize: 13,
    })
    const secondRequest = useSettingsStore.getState().setDesktopTerminal({
      startupShell: 'pwsh',
      customShellPath: '',
      fontFamily: '',
      fontSize: 13,
    })

    await firstRequest
    await expect(secondRequest).rejects.toThrow('second save failed')

    expect(useSettingsStore.getState().desktopTerminal).toEqual({
      startupShell: 'powershell',
      customShellPath: '',
      fontFamily: '',
      fontSize: 13,
    })
  })
})

describe('settingsStore theme persistence', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.style.colorScheme = ''
  })

  it('falls back to the pure white theme when user settings have no theme', async () => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue({}),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')
    const { useUIStore, initializeTheme, teardownTheme } = await import('./uiStore')
    // The renderer bootstrap applies the theme; fetchAll must not disturb it.
    initializeTheme()

    await useSettingsStore.getState().fetchAll()

    expect(useUIStore.getState().theme).toBe('white')
    expect(document.documentElement.getAttribute('data-theme')).toBe('white')
    expect(document.documentElement.style.colorScheme).toBe('light')
    teardownTheme()
  })

  it('keeps the desktop theme independent from the Claude user theme', async () => {
    window.localStorage.setItem('cc-haha-theme', 'dark')
    const { runDesktopPersistenceMigrations } = await import('../lib/persistenceMigrations')
    runDesktopPersistenceMigrations()
    const updateUser = vi.fn()
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue({ theme: 'light', unknownField: 'keep-me' }),
        updateUser,
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')
    const { useUIStore, initializeTheme, teardownTheme } = await import('./uiStore')
    // The renderer bootstrap applies the theme; fetchAll must not disturb it.
    initializeTheme()

    await useSettingsStore.getState().fetchAll()

    expect(useUIStore.getState().theme).toBe('dark')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(document.documentElement.style.colorScheme).toBe('dark')

    await useSettingsStore.getState().setTheme('warm-classic')

    expect(window.localStorage.getItem('agentmates-theme')).toBe('warm-classic')
    expect(window.localStorage.getItem('echoflow-code-theme')).toBeNull()
    expect(updateUser).not.toHaveBeenCalled()
    teardownTheme()
  })
})

describe('settingsStore delegates versioned theme intent', () => {
  beforeEach(() => { vi.resetModules(); window.localStorage.clear() })

  it('keeps desktop picks following the OS and applies H5 manual intent as one operation', async () => {
    const { useSettingsStore } = await import('./settingsStore')
    const { useUIStore } = await import('./uiStore')
    useUIStore.getState().setFollowSystemTheme(true)
    await useSettingsStore.getState().setTheme('ink-blue')
    expect(useUIStore.getState()).toMatchObject({ theme: 'white', followSystemTheme: true, darkTheme: 'ink-blue' })
    const write = vi.spyOn(Storage.prototype, 'setItem')
    await useSettingsStore.getState().setTheme('celadon', false)
    const records = write.mock.calls.filter(([key]) => key === 'agentmates-theme-preferences').map(([, value]) => JSON.parse(value))
    expect(records).toHaveLength(2)
    expect(records[0]).toMatchObject({ theme: 'celadon', followSystem: false, mirrorSync: { pending: true } })
    expect(records[1]).toMatchObject({ theme: 'celadon', followSystem: false, mirrorSync: { pending: false } })
    expect(useUIStore.getState()).toMatchObject({ theme: 'celadon', followSystemTheme: false, themePersistence: { status: 'saved' } })
    write.mockRestore()
  })
})

describe('settingsStore H5 access behavior', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  it.each([404, 405])('falls back to disabled defaults only for legacy H5 endpoint status %s', async (status) => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue({}),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockRejectedValue(new ApiError(status, { message: 'legacy' })),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({
      h5Access: {
        enabled: true,
        token: null,
        tokenPreview: 'h5_prev',
        allowedOrigins: ['https://prev.example'],
        publicBaseUrl: 'https://prev.example/app',
        fixedPort: null,
        disconnectGraceSeconds: null,
      },
    })

    await useSettingsStore.getState().fetchAll()

    expect(useSettingsStore.getState().h5Access).toEqual({
      enabled: false,
      token: null,
      tokenPreview: null,
      allowedOrigins: [],
      publicBaseUrl: null,
      fixedPort: null,
      disconnectGraceSeconds: null,
    })
    expect(useSettingsStore.getState().h5AccessError).toBeNull()
  })

  it('preserves the last known H5 state and surfaces an H5 error on non-legacy load failures', async () => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn().mockResolvedValue({}),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockRejectedValue(new ApiError(500, { message: 'H5 unavailable' })),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({
      h5Access: {
        enabled: true,
        token: null,
        tokenPreview: 'h5_prev',
        allowedOrigins: ['https://prev.example'],
        publicBaseUrl: 'https://prev.example/app',
        fixedPort: null,
        disconnectGraceSeconds: null,
      },
    })

    await useSettingsStore.getState().fetchAll()

    expect(useSettingsStore.getState().h5Access).toEqual({
      enabled: true,
      token: null,
      tokenPreview: 'h5_prev',
      allowedOrigins: ['https://prev.example'],
      publicBaseUrl: 'https://prev.example/app',
      fixedPort: null,
      disconnectGraceSeconds: null,
    })
    expect(useSettingsStore.getState().h5AccessError).toBe('H5 unavailable')
  })

  // Since issue #767 the server persists the token and returns it inside
  // settings for local-trusted callers, so the store keeps it too — that is
  // what lets the QR code survive desktop restarts.
  it('handles H5 enable, regenerate, and disable transitions and mirrors the persisted token', async () => {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser: vi.fn(),
        updateUser: vi.fn(),
        getPermissionMode: vi.fn(),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn(),
        getCurrent: vi.fn(),
        setCurrent: vi.fn(),
        getEffort: vi.fn(),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn(),
        enable: vi.fn().mockResolvedValue({
          settings: {
            enabled: true,
            token: 'raw-enable-token',
            tokenPreview: 'h5_first',
            allowedOrigins: [],
            publicBaseUrl: null,
            fixedPort: null,
            disconnectGraceSeconds: null,
          },
          token: 'raw-enable-token',
        }),
        disable: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            token: 'raw-regenerated-token',
            tokenPreview: 'h5_second',
            allowedOrigins: [],
            publicBaseUrl: null,
            fixedPort: null,
            disconnectGraceSeconds: null,
          },
        }),
        regenerate: vi.fn().mockResolvedValue({
          settings: {
            enabled: true,
            token: 'raw-regenerated-token',
            tokenPreview: 'h5_second',
            allowedOrigins: ['https://phone.example'],
            publicBaseUrl: 'https://phone.example/app',
            fixedPort: null,
            disconnectGraceSeconds: null,
          },
          token: 'raw-regenerated-token',
        }),
        update: vi.fn(),
      },
    }))

    const { useSettingsStore } = await import('./settingsStore')

    await expect(useSettingsStore.getState().enableH5Access()).resolves.toBe('raw-enable-token')
    expect(useSettingsStore.getState().h5Access).toEqual({
      enabled: true,
      token: 'raw-enable-token',
      tokenPreview: 'h5_first',
      allowedOrigins: [],
      publicBaseUrl: null,
      fixedPort: null,
      disconnectGraceSeconds: null,
    })

    await expect(useSettingsStore.getState().regenerateH5AccessToken()).resolves.toBe('raw-regenerated-token')
    expect(useSettingsStore.getState().h5Access).toEqual({
      enabled: true,
      token: 'raw-regenerated-token',
      tokenPreview: 'h5_second',
      allowedOrigins: ['https://phone.example'],
      publicBaseUrl: 'https://phone.example/app',
      fixedPort: null,
      disconnectGraceSeconds: null,
    })

    // Disable keeps the token so a later re-enable restores paired devices.
    await expect(useSettingsStore.getState().disableH5Access()).resolves.toBeUndefined()
    expect(useSettingsStore.getState().h5Access).toEqual({
      enabled: false,
      token: 'raw-regenerated-token',
      tokenPreview: 'h5_second',
      allowedOrigins: [],
      publicBaseUrl: null,
      fixedPort: null,
      disconnectGraceSeconds: null,
    })
    expect(useSettingsStore.getState().h5AccessError).toBeNull()
    expect('h5AccessGeneratedToken' in useSettingsStore.getState()).toBe(false)
  })
})

describe('settingsStore session retention persistence', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  function mockApis(
    updateUser: ReturnType<typeof vi.fn>,
    getUser: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue({}),
  ) {
    vi.doMock('../api/settings', () => ({
      settingsApi: {
        getUser,
        updateUser,
        getPermissionMode: vi.fn().mockResolvedValue({ mode: 'default' }),
        setPermissionMode: vi.fn(),
        getCliLauncherStatus: vi.fn(),
      },
    }))
    vi.doMock('../api/models', () => ({
      modelsApi: {
        list: vi.fn().mockResolvedValue({ models: [] }),
        getCurrent: vi.fn().mockResolvedValue({ model: null }),
        setCurrent: vi.fn(),
        getEffort: vi.fn().mockResolvedValue({ level: 'medium' }),
        setEffort: vi.fn(),
      },
    }))
    vi.doMock('../api/h5Access', () => ({
      h5AccessApi: {
        get: vi.fn().mockResolvedValue({
          settings: {
            enabled: false,
            tokenPreview: null,
            allowedOrigins: [],
            publicBaseUrl: null,
          },
        }),
        enable: vi.fn(),
        disable: vi.fn(),
        regenerate: vi.fn(),
        update: vi.fn(),
      },
    }))
  }

  it('treats 0 as an explicit value and persists it', async () => {
    const updateUser = vi.fn().mockResolvedValue({})
    mockApis(updateUser)
    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().setCleanupPeriodDays(0)

    expect(useSettingsStore.getState().cleanupPeriodDays).toBe(0)
    expect(updateUser).toHaveBeenCalledWith({ cleanupPeriodDays: 0 })
  })

  it('rolls the optimistic value back when persisting fails', async () => {
    const updateUser = vi.fn().mockRejectedValue(new Error('offline'))
    mockApis(updateUser)
    const { useSettingsStore } = await import('./settingsStore')

    await expect(
      useSettingsStore.getState().setCleanupPeriodDays(90),
    ).rejects.toThrow('offline')
    expect(useSettingsStore.getState().cleanupPeriodDays).toBeNull()
  })

  it('rejects out-of-range values without calling the API', async () => {
    const updateUser = vi.fn()
    mockApis(updateUser)
    const { useSettingsStore } = await import('./settingsStore')

    await expect(useSettingsStore.getState().setCleanupPeriodDays(-1)).rejects.toThrow()
    await expect(useSettingsStore.getState().setCleanupPeriodDays(3651)).rejects.toThrow()
    expect(updateUser).not.toHaveBeenCalled()
  })

  it('reads the stored retention and falls back to null for invalid values', async () => {
    const getUser = vi.fn().mockResolvedValue({ cleanupPeriodDays: 30 })
    mockApis(vi.fn(), getUser)
    const { useSettingsStore } = await import('./settingsStore')

    await useSettingsStore.getState().fetchAll()
    expect(useSettingsStore.getState().cleanupPeriodDays).toBe(30)

    getUser.mockResolvedValue({ cleanupPeriodDays: 'thirty' })
    await useSettingsStore.getState().fetchAll()
    expect(useSettingsStore.getState().cleanupPeriodDays).toBeNull()
  })
})
