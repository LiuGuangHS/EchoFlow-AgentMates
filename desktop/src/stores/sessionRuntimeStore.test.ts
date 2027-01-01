import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'
import type { SessionListItem } from '../types/session'
import { useSessionRuntimeStore } from './sessionRuntimeStore'
import { registerSideChatSession, unregisterSideChatSession } from '../lib/sideChatSessions'
import { getProviderIntent } from '../lib/runtimeSelection'

const EXPECTED_GROK_SELECTION = {
  providerId: 'grok-official',
  modelId: 'grok-4.7',
  effortLevel: 'high',
}

describe('verified runtime ownership', () => {
  const first = 'https://host.test/app'
  const second = 'https://host.test/other'
  const key = 'agentmates-session-runtime:h5:' + first
  const model = { providerId: 'custom', modelId: 'first-model' }
  const other = { providerId: null, modelId: 'other-model' }

  beforeEach(() => {
    vi.resetModules()
    localStorage.clear()
    vi.stubGlobal('fetch', async (url: string) => Response.json(
      url.endsWith('/api/h5-access/verify') ? { ok: true } : { status: 'ok' },
    ))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    Reflect.deleteProperty(window, 'desktopHost')
    history.replaceState({}, '', '/')
    localStorage.clear()
  })

  it('isolates paths, preserves pending choices on rotation and discards old empty snapshots even after returning', async () => {
    const { saveAndVerifyH5Connection: connect, clearStoredH5Connection } = await import('../lib/desktopRuntime')
    const { useSessionRuntimeStore: runtime } = await import('./sessionRuntimeStore')
    const { useSessionStore: sessions } = await import('./sessionStore')
    await connect('https://HOST.test:443/app/', 'fixture-first')
    const stale = runtime.getState().selections
    runtime.getState().setSelection('__draft__', model)
    const pending = runtime.getState().selections.__draft__
    await connect(first, 'fixture-renewed')
    expect(runtime.getState().selections.__draft__).toBe(pending)
    const row = { id: 'same', runtimeProviderId: 'custom', runtimeModelId: 'old' } as SessionListItem
    sessions.setState({ sessions: [row] })
    await connect(second, 'fixture-second')
    runtime.getState().syncFromSessions([row], stale)
    expect.soft(runtime.getState().selections).toEqual({})
    expect.soft(sessions.getState().sessions).toEqual([])
    runtime.getState().setSelection('__draft__', other)
    runtime.getState().moveSelection('__draft__', 'same')
    await connect(first, 'fixture-return')
    runtime.getState().syncFromSessions([row], stale)
    expect.soft(runtime.getState().selections).toEqual({ __draft__: model })
    const fresh = runtime.getState().selections
    runtime.getState().setSelection('unrelated', model)
    runtime.getState().syncFromSessions([row], fresh)
    expect(runtime.getState().selections.same?.modelId).toBe('old')
    await connect(second, 'fixture-second')
    expect(runtime.getState().selections).toEqual({ same: other })
    expect(Object.keys(localStorage).join()).not.toContain('fixture-')
    clearStoredH5Connection()
    expect(runtime.getState().selections).toEqual({})
    await connect(first, 'fixture-first')
    expect(runtime.getState().selections.__draft__).toEqual(model)
  })

  it.each(['main-key', 'dedicated-key', 'main-free', 'dedicated-oauth', 'dedicated-legacy'] as const)(
    'restores a %s draft only for its original host, route and version', async accountRoute => {
      const { useSessionRuntimeStore: runtime, setSessionRuntimeOwner: owner, draftRuntimeKey } = await import('./sessionRuntimeStore')
      const { useProviderStore } = await import('./providerStore')
      const { canUseProviderSelection } = await import('../lib/runtimeSelection')
      const provider = {
        id: model.providerId, name: 'fixture', presetId: 'echoflowai', apiFormat: 'openai_chat' as const,
        apiKey: '', baseUrl: 'https://fixture.invalid', models: { main: model.modelId, haiku: '', sonnet: '', opus: '' },
        accountRoute, hasModelCatalog: accountRoute === 'main-free' || accountRoute === 'dedicated-oauth',
        editRevision: 'a'.repeat(64),
      }
      const replacement = { ...provider, editRevision: 'b'.repeat(64) }
      const draft = draftRuntimeKey('/project')
      owner(`h5:${first}`)
      useProviderStore.setState({ providers: [provider], hasLoadedProviders: true })
      runtime.getState().setSelection(draft, { ...model })
      owner(`h5:${second}`)
      expect(runtime.getState().selections[draft]).toBeUndefined()
      useProviderStore.setState({ providers: [replacement] })
      runtime.getState().setSelection(draft, { ...model })
      owner(`h5:${first}`)
      const restored = runtime.getState().selections[draft]!
      expect(restored).toEqual(model)
      expect(canUseProviderSelection(restored, provider)).toBe(true)
      expect(canUseProviderSelection(restored, replacement)).toBe(false)
      expect(canUseProviderSelection(restored, { ...provider, editRevision: undefined })).toBe(false)
      expect(canUseProviderSelection(restored, { ...provider, accountRoute: undefined })).toBe(false)
      owner(`h5:${second}`)
      expect(canUseProviderSelection(runtime.getState().selections[draft]!, replacement)).toBe(true)
    },
  )

  it('keeps original draft versions separate when a second window reselects the same model before handoff', async () => {
    const { useSessionRuntimeStore: runtime, setSessionRuntimeOwner: owner } = await import('./sessionRuntimeStore')
    const { useProviderStore } = await import('./providerStore')
    const { canUseProviderSelection } = await import('../lib/runtimeSelection')
    const account = {
      id: model.providerId, name: 'fixture', presetId: 'echoflowsihub', apiFormat: 'anthropic' as const,
      apiKey: 'secret-key', baseUrl: 'https://fixture.invalid', models: { main: model.modelId, haiku: '', sonnet: '', opus: '' },
      credentialSource: {
        kind: 'echoflowsihub-app-oauth' as const, subject: 'secret-subject', bindingId: 'secret-binding', grantId: 'secret-grant',
        models: [{ id: model.modelId, protocol: 'anthropic_messages' as const }],
      },
      editRevision: 'a'.repeat(64),
    }
    const next = {
      ...account, editRevision: 'b'.repeat(64),
      credentialSource: { ...account.credentialSource, grantId: 'secret-replacement' },
    }
    owner(`h5:${first}`)
    useProviderStore.setState({ providers: [next] })
    runtime.getState().setSelection('__draft__', { ...model })
    const newer = localStorage.getItem(key)!
    useProviderStore.setState({ providers: [account] })
    runtime.getState().setSelection('__draft__', { ...model })
    expect(localStorage.getItem(key)).not.toContain('secret-')
    localStorage.setItem(key, newer)
    runtime.getState().moveSelection('__draft__', 'created')
    owner('disconnected')
    owner(`h5:${first}`)
    const { selections } = runtime.getState()
    expect(selections.__draft__).toEqual(model)
    expect(canUseProviderSelection(selections.__draft__!, next)).toBe(true)
    expect(canUseProviderSelection(selections.created!, account)).toBe(true)
    expect(canUseProviderSelection(selections.created!, next)).toBe(false)
    expect(localStorage.getItem(key)).not.toContain('secret-')
  })

  it('keeps a reselected first turn pinned until confirmation and discards damaged draft versions', async () => {
    const { useSessionRuntimeStore: runtime, setSessionRuntimeOwner: owner } = await import('./sessionRuntimeStore')
    const { useProviderStore } = await import('./providerStore')
    const { canUseProviderSelection } = await import('../lib/runtimeSelection')
    const provider = {
      id: model.providerId, name: 'fixture', presetId: 'echoflowai', apiFormat: 'openai_chat' as const,
      apiKey: 'hidden-key', baseUrl: 'https://fixture.invalid', models: { main: model.modelId, haiku: '', sonnet: '', opus: '' },
      credentialSource: {
        kind: 'echoflow-token' as const, endpoint: 'main' as const, accountId: 'hidden-account',
        tokenId: 'hidden-id', tokenName: 'hidden-name', keyRevision: 'hidden-revision',
      },
      editRevision: 'a'.repeat(64),
    }
    const replacement = { ...provider, editRevision: 'b'.repeat(64), apiKey: 'hidden-replacement' }
    localStorage.setItem(key, JSON.stringify({
      created: { ...model, draftProviderVersion: null },
      __draft__: { ...model, draftProviderVersion: 'main-key:corrupt' },
    }))
    owner(`h5:${first}`)
    useProviderStore.setState({ providers: [provider] })
    expect(canUseProviderSelection(runtime.getState().selections.__draft__!, provider)).toBe(false)
    expect(canUseProviderSelection(runtime.getState().selections.created!, provider)).toBe(false)
    runtime.getState().setSelection('created', { ...model })
    owner('disconnected')
    owner(`h5:${first}`)
    const pending = runtime.getState().selections.created!
    expect(canUseProviderSelection(pending, provider)).toBe(true)
    expect(canUseProviderSelection(pending, replacement)).toBe(false)
    expect(localStorage.getItem(key)).not.toContain('hidden-')
  })

  it('separates browser ports, cookie and bearer roles while desktop sidecar ports share the original map', async () => {
    const original = JSON.stringify({ same: { ...model, extension: true } })
    localStorage.setItem('agentmates-session-runtime', original)
    const { browserHost } = await import('../lib/desktopHost/browserHost')
    const { initializeDesktopServerUrl: start, saveAndVerifyH5Connection: connect } = await import('../lib/desktopRuntime')
    const { useSessionRuntimeStore: runtime } = await import('./sessionRuntimeStore')
    const getServerUrl = vi.fn().mockResolvedValue('http://127.0.0.1:53001')
    const desktop = {
      ...browserHost, kind: 'electron' as const, isDesktop: true,
      runtime: { ...browserHost.runtime, getServerUrl, getLocalAccessToken: async () => 'fixture-local' },
    }
    window.desktopHost = desktop
    await start()
    expect(runtime.getState().selections.same).toEqual({ ...model, extension: true })
    Reflect.deleteProperty(window, 'desktopHost')
    history.replaceState({}, '', '/?serverUrl=http://127.0.0.1:53001')
    await start()
    expect.soft(runtime.getState().selections).toEqual({})
    runtime.getState().setSelection('same', other)
    history.replaceState({}, '', '/?serverUrl=http://127.0.0.1:53002')
    await start()
    expect.soft(runtime.getState().selections).toEqual({})
    await connect(location.origin, 'fixture-h5')
    runtime.getState().setSelection('same', model)
    history.replaceState({}, '', '/remote?serverUrl=https://ignored.test')
    await start()
    expect.soft(runtime.getState().selections).toEqual({})
    runtime.getState().setSelection('same', other)
    history.replaceState({}, '', '/')
    await connect(location.origin, 'fixture-renewed')
    expect.soft(runtime.getState().selections.same).toEqual(model)
    window.desktopHost = desktop
    getServerUrl.mockResolvedValue('http://127.0.0.1:53002')
    await start()
    expect(runtime.getState().selections.same).toEqual({ ...model, extension: true })
    expect(localStorage.getItem('agentmates-session-runtime')).toBe(original)
  })

  it('keeps a phone document in memory without adopting models from the common asset origin', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    const original = JSON.stringify({ same: model })
    localStorage.setItem('agentmates-session-runtime', original)
    const { useSessionRuntimeStore: runtime } = await import('./sessionRuntimeStore')
    expect.soft(runtime.getState().selections).toEqual({})
    runtime.getState().setSelection('same', other)
    expect(runtime.getState().selections.same).toEqual(other)
    expect(localStorage.getItem('agentmates-session-runtime')).toBe(original)
  })

  it('binds early imports to the device preference mirror only after phone startup', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    const runtimeKey = 'agentmates-session-runtime'
    const shared = localStorage
    const original = JSON.stringify({ same: other })
    shared.setItem(runtimeKey, original)
    const sent: Array<{ type: string; key?: string; value?: string }> = []
    vi.stubGlobal('AgentMates', { postMessage: (data: string) => sent.push(JSON.parse(data)) })
    const { initializeDesktopServerUrl } = await import('../lib/desktopRuntime')
    const { useSessionRuntimeStore: runtime, setSessionRuntimeOwner } = await import('./sessionRuntimeStore')
    const phone = await import('../lib/phoneWorkspace')
    const saved = { ...model, extension: 42 }
    try {
      setSessionRuntimeOwner('phone')
      expect(runtime.getState().selections).toEqual({})
      const starting = phone.initializePhoneWorkspace()
      window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
        type: 'welcome', name: 'Device',
        composer: JSON.stringify({ input: 'keep', origin: '/A', workDir: '/B', team: false }),
        preferences: { [runtimeKey]: JSON.stringify({ __draft__: saved, same: model }) },
      }) }))
      await starting
      sessionStorage.clear()
      vi.stubGlobal('__AGENTMATES_MEMORY_STORAGE__', ['localStorage', 'sessionStorage'])
      vi.stubGlobal('localStorage', phone.getPhoneWorkspace()!.preferenceStorage(sessionStorage))
      await initializeDesktopServerUrl()
      expect(runtime.getState().selections).toEqual({ '__draft__:/A': saved, same: model })
      runtime.getState().setSelection('__draft__:/B', other)
      const pending = runtime.getState().selections['__draft__:/B']
      const stale = runtime.getState().selections
      setSessionRuntimeOwner('phone')
      expect(runtime.getState().selections['__draft__:/B']).toBe(pending)
      runtime.getState().syncFromSessions([{ id: 'late', runtimeProviderId: null, runtimeModelId: 'old' } as SessionListItem], stale)
      expect(runtime.getState().selections.late).toBeUndefined()
      runtime.getState().moveSelection('__draft__:/A', 'created')
      const last = sent.filter(message => message.type === 'preference' && message.key === runtimeKey).at(-1)
      expect(JSON.parse(last!.value!)).toEqual({ created: saved, '__draft__:/B': other, same: model })
      expect(shared.getItem(runtimeKey)).toBe(original)
    } finally {
      window.dispatchEvent(new Event('pagehide'))
      sessionStorage.clear()
    }
  })

  it('reloads project choices for a replacement phone and ignores writes and list responses from the old host', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    vi.stubGlobal('__AGENTMATES_MEMORY_STORAGE__', ['localStorage'])
    const phone = await import('../lib/phoneWorkspace')
    const original = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const replacement = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    original.connected = replacement.connected = true
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(original)
    try {
      const { useSessionRuntimeStore: runtime, draftRuntimeKey, setSessionRuntimeOwner } = await import('./sessionRuntimeStore')
      const project = draftRuntimeKey('/work')
      setSessionRuntimeOwner('phone')
      runtime.getState().setSelection(project, model)
      const previous = runtime.getState().selections
      const next = JSON.stringify({ [project]: other })
      current.mockReturnValue(replacement)
      localStorage.setItem('agentmates-session-runtime', next)
      runtime.getState().clearSelection(project)
      expect(localStorage.getItem('agentmates-session-runtime')).toBe(next)
      setSessionRuntimeOwner('phone')
      runtime.getState().syncFromSessions([{ id: 'late', runtimeProviderId: null, runtimeModelId: 'old' } as SessionListItem], previous)
      expect(runtime.getState().selections).toEqual({ [project]: other })
      expect(localStorage.getItem('agentmates-session-runtime')).toBe(next)
    } finally {
      current.mockRestore()
    }
  })

  it('migrates a legacy choice once by draft origin and keeps existing projects and future data intact', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    vi.stubGlobal('__AGENTMATES_MEMORY_STORAGE__', ['localStorage'])
    const runtimeKey = 'agentmates-session-runtime'
    const phone = await import('../lib/phoneWorkspace')
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    workspace.newDraft = { origin: 'D:/MyProject/', workDir: 'D:/other', input: 'keep me', attachments: [], team: false }
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const saved = { ...model, effortLevel: 'high', extension: { keep: true } }
    try {
      localStorage.setItem(runtimeKey, JSON.stringify({ __draft__: saved }))
      const { useSessionRuntimeStore: runtime, draftRuntimeKey, isDraftRuntimeKey, isPendingRuntime, setSessionRuntimeOwner } =
        await import('./sessionRuntimeStore')
      setSessionRuntimeOwner('phone')
      const project = draftRuntimeKey('d:/myproject')
      expect(draftRuntimeKey('')).not.toBe(draftRuntimeKey('/'))
      expect(draftRuntimeKey('/Repo')).not.toBe(draftRuntimeKey('/repo'))
      expect(isDraftRuntimeKey(project)).toBe(true)
      expect(isDraftRuntimeKey(draftRuntimeKey())).toBe(true)
      expect(isDraftRuntimeKey('__draft__other')).toBe(false)
      expect(runtime.getState().selections).toEqual({ [project]: saved })
      expect(JSON.parse(localStorage.getItem(runtimeKey)!)).toEqual({ [project]: saved })
      setSessionRuntimeOwner('disconnected')
      setSessionRuntimeOwner('phone')
      runtime.getState().moveSelection(project, 'new-session')
      expect(isPendingRuntime(runtime.getState().selections['new-session'])).toBe(true)
      expect(JSON.parse(localStorage.getItem(runtimeKey)!)).toEqual({ 'new-session': saved })

      setSessionRuntimeOwner('disconnected')
      const existing = JSON.stringify({ __draft__: saved, [project]: other })
      localStorage.setItem(runtimeKey, existing)
      setSessionRuntimeOwner('phone')
      expect(runtime.getState().selections[project]).toEqual(other)
      expect(localStorage.getItem(runtimeKey)).toBe(existing)

      setSessionRuntimeOwner('disconnected')
      const future = JSON.stringify({ version: 99, __draft__: saved })
      localStorage.setItem(runtimeKey, future)
      setSessionRuntimeOwner('phone')
      runtime.getState().setSelection(project, model)
      expect(localStorage.getItem(runtimeKey)).toBe(future)
    } finally {
      current.mockRestore()
    }
  })

  it('updates only owned keys and protects string versions, future schemas and saved draft extensions', async () => {
    const { saveAndVerifyH5Connection: connect } = await import('../lib/desktopRuntime')
    const { useSessionRuntimeStore: runtime } = await import('./sessionRuntimeStore')
    localStorage.setItem(key, JSON.stringify({ __draft__: { ...model, extension: 42 } }))
    await connect(first, 'fixture-first')
    expect.soft(runtime.getState().selections.__draft__).toEqual({ ...model, extension: 42 })
    localStorage.setItem(key, JSON.stringify({ __draft__: { ...model, extension: 42 }, another: other }))
    runtime.getState().moveSelection('__draft__', 'created')
    expect.soft(JSON.parse(localStorage.getItem(key)!)).toEqual({ created: { ...model, extension: 42 }, another: other })
    for (const future of [{ version: '2' }, { version: null }, { schemaVersion: 12 }]) {
      const raw = JSON.stringify({ ...future, selections: { same: other } }, null, 2)
      localStorage.setItem(key, raw)
      await connect(second, 'fixture-second')
      await connect(first, 'fixture-first')
      expect.soft(runtime.getState().selections).toEqual({})
      runtime.getState().setSelection('same', model)
      expect(localStorage.getItem(key)).toBe(raw)
    }
    const prior = JSON.stringify({ another: other })
    localStorage.setItem(key, prior)
    localStorage.setItem(CURRENT_DESKTOP_PERSISTENCE.versionKey, '99')
    runtime.getState().setSelection('same', model)
    expect(localStorage.getItem(key)).toBe(prior)
  })
})

describe('sessionRuntimeStore runtime cleanup', () => {
  beforeEach(() => {
    localStorage.clear()
    useSessionRuntimeStore.setState({ selections: {} })
  })

  it('keeps side-chat models in memory without changing the stored parent choice, even after close', () => {
    const store = useSessionRuntimeStore.getState()
    const parent = { providerId: 'example', modelId: 'parent-model' }
    store.setSelection('parent', parent)
    registerSideChatSession('side-runtime-test', 'parent')
    store.setSelection('side-runtime-test', { providerId: 'example', modelId: 'side-model' })
    expect(useSessionRuntimeStore.getState().selections['side-runtime-test']?.modelId).toBe('side-model')
    expect(JSON.parse(localStorage.getItem('agentmates-session-runtime')!)).toEqual({ parent })
    unregisterSideChatSession('side-runtime-test')
    store.setSelection('side-runtime-test', { providerId: 'example', modelId: 'late-update' })
    expect(JSON.parse(localStorage.getItem('agentmates-session-runtime')!)).toEqual({ parent })
  })

  it('keeps an explicit model choice through stale, matching, then stale metadata refreshes', () => {
    const store = useSessionRuntimeStore.getState()
    const oldSession = {
      id: 'switch-session', runtimeProviderId: 'kimi', runtimeModelId: 'k3[1m]',
    } as SessionListItem
    store.syncFromSessions([oldSession])
    const next = { providerId: 'deepseek', modelId: 'deepseek-v4-flash' }
    store.setSelection(oldSession.id, next)
    const startedWith = useSessionRuntimeStore.getState().selections

    for (const metadata of [oldSession, {
      ...oldSession, runtimeProviderId: next.providerId, runtimeModelId: next.modelId,
    }, oldSession]) {
      store.syncFromSessions([metadata], startedWith)
      expect(useSessionRuntimeStore.getState().selections[oldSession.id]).toEqual(next)
      expect(JSON.parse(localStorage.getItem('agentmates-session-runtime')!)[oldSession.id]).toEqual(next)
    }
  })

  it('accepts later remote changes after confirmation but ignores pre-confirmation requests', () => {
    const store = useSessionRuntimeStore.getState()
    const next = { providerId: 'deepseek', modelId: 'deepseek-v4-flash' }
    store.setSelection('confirmed', next)
    const oldRequest = useSessionRuntimeStore.getState().selections
    store.settleSelection('confirmed')
    const remote = { id: 'confirmed', runtimeProviderId: 'kimi', runtimeModelId: 'k3' } as SessionListItem
    store.syncFromSessions([remote], oldRequest)
    expect(useSessionRuntimeStore.getState().selections.confirmed).toEqual(next)
    store.syncFromSessions([remote], useSessionRuntimeStore.getState().selections)
    expect(useSessionRuntimeStore.getState().selections.confirmed).toEqual({ providerId: 'kimi', modelId: 'k3' })
  })

  it.each([undefined, null, ''])('keeps protected metadata without an owner (%s) blocked until explicit selection', providerId => {
    const store = useSessionRuntimeStore.getState()
    store.syncFromSessions([{
      id: 'incomplete', runtimeProviderId: providerId, runtimePreserveProvider: true, runtimeModelId: 'shared',
    } as SessionListItem])
    const blocked = useSessionRuntimeStore.getState().selections.incomplete!
    expect(getProviderIntent(blocked)).toBe('rejected')
    expect(localStorage.getItem('agentmates-session-runtime')).toBeNull()
    const next = { providerId: 'ordinary', modelId: 'explicit' }
    store.setSelection('incomplete', next)
    expect(useSessionRuntimeStore.getState().selections.incomplete).toBe(next)
  })

  it('retains the account marker when an older metadata projection updates a provider-only record', () => {
    const store = useSessionRuntimeStore.getState()
    const row = { id: 'cold', runtimeProviderId: 'provider' }
    store.syncFromSessions([{ ...row, runtimePreserveProvider: true } as SessionListItem])
    expect(localStorage.getItem('agentmates-session-runtime')).toBeNull()
    store.syncFromSessions([{ ...row, runtimeModelId: 'main', openAIFastMode: false } as SessionListItem])
    const updated = useSessionRuntimeStore.getState().selections.cold!
    expect(updated).toEqual({ providerId: 'provider', modelId: 'main' })
    expect(getProviderIntent(updated)).toBe('protected')
  })

  it('honors an explicit ordinary marker without inferring it from legacy Fast flags or erasing an existing account', () => {
    const store = useSessionRuntimeStore.getState()
    const row = { runtimeProviderId: 'provider', runtimeModelId: 'shared', openAIFastMode: false }
    store.syncFromSessions([
      { ...row, id: 'account', runtimePreserveProvider: true },
      { ...row, id: 'ordinary' },
    ] as SessionListItem[])
    expect(getProviderIntent(useSessionRuntimeStore.getState().selections.ordinary!)).toBe('restored')
    store.syncFromSessions(['ordinary', 'account'].map(id => ({
      ...row, id, runtimePreserveProvider: false,
    } as SessionListItem)))
    const { selections } = useSessionRuntimeStore.getState()
    expect(getProviderIntent(selections.ordinary!)).toBe('ordinary')
    expect(getProviderIntent(selections.account!)).toBe('protected')
  })

  it('preserves a moved draft choice and releases local ownership when cleared', () => {
    const store = useSessionRuntimeStore.getState()
    const next = { providerId: 'deepseek', modelId: 'deepseek-v4-flash' }
    const metadata = {
      id: 'new-session', runtimeProviderId: 'kimi', runtimeModelId: 'k3',
    } as SessionListItem
    store.setSelection('__draft__', next)
    store.moveSelection('__draft__', metadata.id)
    store.syncFromSessions([metadata])
    expect(useSessionRuntimeStore.getState().selections[metadata.id]).toEqual(next)
    store.clearSelection(metadata.id)
    store.syncFromSessions([metadata])
    expect(useSessionRuntimeStore.getState().selections[metadata.id]).toEqual({ providerId: 'kimi', modelId: 'k3' })
  })

  it.each(['grok-build', 'grok-composer-2.5-fast'])(
    'discards the retired Grok model %s before persisting it',
    (retiredModelId) => {
      useSessionRuntimeStore.getState().setSelection('session-grok', {
        providerId: 'grok-official',
        modelId: retiredModelId,
        effortLevel: 'max',
      })

      expect(useSessionRuntimeStore.getState().selections['session-grok']).toEqual(
        EXPECTED_GROK_SELECTION,
      )
      expect(JSON.parse(localStorage.getItem('agentmates-session-runtime')!)).toEqual({
        'session-grok': EXPECTED_GROK_SELECTION,
      })
    },
  )

  it('does not let retired Grok session metadata restore the removed model', () => {
    useSessionRuntimeStore.getState().syncFromSessions([{
      id: 'session-restored-grok',
      runtimeProviderId: 'grok-official',
      runtimeModelId: 'grok-build',
      effortLevel: 'max',
    } as SessionListItem])

    expect(useSessionRuntimeStore.getState().selections['session-restored-grok']).toEqual(
      EXPECTED_GROK_SELECTION,
    )
  })

  it.each([
    ['retry', '9', true], ['pending', '9', false], ['1', '9', false], ['retry', '10', false],
  ] as const)('only previews eligible legacy selections before migration (%s, schema %s)', async (completion, schema, eligible) => {
    const key = 'agentmates-session-runtime'
    const marker = CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + key
    const raw = JSON.stringify({ session: { providerId: 'grok-official', modelId: 'grok-build' } })
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.sessionRuntime, raw)
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.persistenceVersion, schema)
    localStorage.setItem(marker, completion)
    vi.resetModules()
    const { useSessionRuntimeStore: loaded } = await import('./sessionRuntimeStore')
    expect(loaded.getState().selections).toEqual(eligible ? { session: EXPECTED_GROK_SELECTION } : {})
    expect(localStorage.getItem(key)).toBeNull()
    expect(localStorage.getItem(marker)).toBe(completion)
    expect(localStorage.getItem(LEGACY_STORAGE_KEY_MAP.sessionRuntime)).toBe(raw)
  })

  it('edits a preview after a failed copy without shadowing other sessions or extensions on restart', async () => {
    const key = 'agentmates-session-runtime'
    const marker = CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + key
    const original = {
      first: { providerId: null, modelId: 'old', extension: { keep: true } },
      second: { providerId: 'other', modelId: 'unchanged', extra: [1, 2] },
    }
    const raw = JSON.stringify(original)
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.sessionRuntime, raw)
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.persistenceVersion, '9')
    vi.resetModules()
    const { useSessionRuntimeStore: loaded } = await import('./sessionRuntimeStore')
    const { runDesktopPersistenceMigrations } = await import('../lib/persistenceMigrations')
    const report = runDesktopPersistenceMigrations({
      getItem: localStorage.getItem.bind(localStorage),
      removeItem: localStorage.removeItem.bind(localStorage),
      setItem(name, value) {
        if (name === key) throw new Error('quota')
        localStorage.setItem(name, value)
      },
    })
    expect(report.failedKeys).toContain(key)
    expect(localStorage.getItem(marker)).toBe('retry')
    expect(localStorage.getItem(key)).toBeNull()
    expect(loaded.getState().selections).toEqual(original)

    loaded.getState().setSelection('first', { providerId: null, modelId: 'edited' })
    const expected = { ...original, first: { ...original.first, modelId: 'edited' } }
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(expected)
    expect(runDesktopPersistenceMigrations().status).toBe('completed')
    vi.resetModules()
    const { useSessionRuntimeStore: restarted } = await import('./sessionRuntimeStore')
    expect(restarted.getState().selections).toEqual(expected)
    expect(localStorage.getItem(LEGACY_STORAGE_KEY_MAP.sessionRuntime)).toBe(raw)
  })

  it.each([
    ['pending', false, false], ['pending', true, false], ['future', false, false], ['retry', false, true],
  ] as const)('does not write through a %s marker (current: %s, future legacy: %s)', (completion, current, future) => {
    const key = 'agentmates-session-runtime'
    const marker = CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + key
    const raw = JSON.stringify({ session: { providerId: null, modelId: 'old' } })
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.sessionRuntime, future ? '{"version":2,"selections":{}}' : raw)
    localStorage.setItem(marker, completion)
    if (current) localStorage.setItem(key, raw)
    const write = vi.spyOn(Storage.prototype, 'setItem')
    try {
      useSessionRuntimeStore.getState().setSelection('session', { providerId: null, modelId: 'edited' })
      expect(write).not.toHaveBeenCalled()
    } finally {
      write.mockRestore()
    }
  })

  it.each([CURRENT_DESKTOP_PERSISTENCE.versionKey, LEGACY_STORAGE_KEY_MAP.persistenceVersion])(
    'leaves runtime bytes untouched on startup and edits under a future schema in %s',
    async versionKey => {
      const key = 'agentmates-session-runtime'
      const raw = JSON.stringify({ session: { providerId: 'grok-official', modelId: 'grok-build', extension: 42 } })
      localStorage.setItem(key, raw)
      localStorage.setItem(versionKey, '10')
      vi.resetModules()
      const { useSessionRuntimeStore: loaded } = await import('./sessionRuntimeStore')
      expect(localStorage.getItem(key)).toBe(raw)
      loaded.getState().setSelection('session', { providerId: 'example', modelId: 'new-model' })
      expect(localStorage.getItem(key)).toBe(raw)
    },
  )

  it('cleans a retired Grok selection loaded from localStorage', async () => {
    localStorage.setItem('agentmates-session-runtime', JSON.stringify({
      'session-loaded-grok': {
        providerId: 'grok-official',
        modelId: 'grok-build',
        effortLevel: 'max',
      },
    }))
    vi.resetModules()

    const { useSessionRuntimeStore: loadedStore } = await import('./sessionRuntimeStore')

    expect(loadedStore.getState().selections['session-loaded-grok']).toEqual(
      EXPECTED_GROK_SELECTION,
    )
    expect(JSON.parse(localStorage.getItem('agentmates-session-runtime')!)).toEqual({
      'session-loaded-grok': EXPECTED_GROK_SELECTION,
    })
  })

  it('preserves a custom-provider xhigh selection loaded from localStorage', async () => {
    localStorage.setItem('agentmates-session-runtime', JSON.stringify({
      'session-loaded-kimi': {
        providerId: 'kimi-provider',
        modelId: 'k3',
        effortLevel: 'xhigh',
      },
    }))
    vi.resetModules()

    const { useSessionRuntimeStore: loadedStore } = await import('./sessionRuntimeStore')

    const expectedSelection = {
      providerId: 'kimi-provider',
      modelId: 'k3',
      effortLevel: 'xhigh',
    }
    expect(loadedStore.getState().selections['session-loaded-kimi']).toEqual(
      expectedSelection,
    )
    expect(JSON.parse(localStorage.getItem('agentmates-session-runtime')!)).toEqual({
      'session-loaded-kimi': expectedSelection,
    })
  })

  it('drops only the legacy Claude Official opus[1m] default and preserves the same suffix for third-party providers', async () => {
    localStorage.setItem('agentmates-session-runtime', JSON.stringify({
      'session-loaded-claude': {
        providerId: null,
        modelId: 'opus[1m]',
        effortLevel: 'max',
      },
      'session-loaded-minimax': {
        providerId: 'provider-minimax',
        modelId: 'MiniMax-M3[1m]',
        effortLevel: 'max',
      },
    }))
    vi.resetModules()

    const { useSessionRuntimeStore: loadedStore } = await import('./sessionRuntimeStore')

    expect(loadedStore.getState().selections['session-loaded-claude']).toBeUndefined()
    expect(loadedStore.getState().selections['session-loaded-minimax']).toEqual({
      providerId: 'provider-minimax',
      modelId: 'MiniMax-M3[1m]',
      effortLevel: 'max',
    })
    expect(JSON.parse(localStorage.getItem('agentmates-session-runtime')!)).toEqual({
      'session-loaded-minimax': {
        providerId: 'provider-minimax',
        modelId: 'MiniMax-M3[1m]',
        effortLevel: 'max',
      },
    })
  })

  it('migrates legacy selections without Fast to standard mode and strips Fast from non-OAuth providers', async () => {
    localStorage.setItem('agentmates-session-runtime', JSON.stringify({
      legacy: { providerId: 'openai-official', modelId: 'gpt-6-sol', effortLevel: 'high' },
      invalid: { providerId: 'api-provider', modelId: 'gpt-6-sol', effortLevel: 'high', openAIFastMode: true },
      enabled: { providerId: 'openai-official', modelId: 'gpt-6-sol', effortLevel: 'high', openAIFastMode: true },
    }))
    vi.resetModules()
    const { useSessionRuntimeStore: loadedStore } = await import('./sessionRuntimeStore')
    expect(loadedStore.getState().selections.legacy?.openAIFastMode).toBeUndefined()
    expect(loadedStore.getState().selections.invalid?.openAIFastMode).toBeUndefined()
    expect(loadedStore.getState().selections.enabled?.openAIFastMode).toBe(true)
    expect(JSON.parse(localStorage.getItem('agentmates-session-runtime')!).invalid.openAIFastMode).toBeUndefined()
  })

  it('retains unknown per-session data when modes change and skips writing a future format', () => {
    const key = 'agentmates-session-runtime'
    const model = { providerId: null, modelId: 'claude-opus-4-8' }
    const store = useSessionRuntimeStore.getState()
    localStorage.setItem(key, JSON.stringify({ previous: { ...model, extension: { value: 42 } } }))
    store.setSelection('previous', { ...model, claudeFastMode: true, ultracode: true })
    expect(JSON.parse(localStorage.getItem(key)!).previous).toEqual({
      ...model, extension: { value: 42 }, claudeFastMode: true, ultracode: true,
    })
    const future = JSON.stringify({ schemaVersion: 77, extras: ['future'] })
    localStorage.setItem(key, future)
    store.clearSelection('previous')
    expect(localStorage.getItem(key)).toBe(future)
  })

  it.each(['2', null])('refuses a versioned runtime envelope with version %j on edit', version => {
    const key = 'agentmates-session-runtime'
    const raw = JSON.stringify({ version, selections: {}, extension: 42 })
    localStorage.setItem(key, raw)
    useSessionRuntimeStore.getState().setSelection('session', { providerId: null, modelId: 'new' })
    expect(localStorage.getItem(key)).toBe(raw)
  })

  it.each(['edit', 'clear', 'sync'])('preserves another window’s additions, changes and clears on %s', action => {
    const key = 'agentmates-session-runtime'
    const store = useSessionRuntimeStore.getState()
    const old = { providerId: null, modelId: 'old' }
    const next = { providerId: null, modelId: 'new' }
    store.setSelection('changed', old)
    store.setSelection('removed', old)
    store.setSelection('session', old)
    store.settleSelection('session')
    const remote = { changed: { ...next, extension: true }, added: old }
    localStorage.setItem(key, JSON.stringify({ ...remote, session: old }))
    if (action === 'clear') store.clearSelection('session')
    else if (action === 'edit') store.setSelection('session', next)
    else store.syncFromSessions([{ id: 'session', runtimeProviderId: null, runtimeModelId: 'new' } as SessionListItem])
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(action === 'clear' ? remote : { ...remote, session: next })
  })

  it('removes only the settled choice when remote metadata resolves to no explicit runtime', () => {
    const key = 'agentmates-session-runtime'
    const store = useSessionRuntimeStore.getState()
    const old = { providerId: 'custom', modelId: 'old' }
    store.setSelection('mine', old)
    store.settleSelection('mine')
    const startedWith = useSessionRuntimeStore.getState().selections
    const added = { providerId: null, modelId: 'other', extension: { keep: true } }
    localStorage.setItem(key, JSON.stringify({ mine: old, added }))

    store.syncFromSessions([{
      id: 'mine', runtimeProviderId: null, runtimeModelId: 'opus[1m]',
    } as SessionListItem], startedWith)

    expect(useSessionRuntimeStore.getState().selections.mine).toBeUndefined()
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ added })
  })

  it('moves the latest draft extensions with the model without losing destination data', () => {
    const key = 'agentmates-session-runtime'
    const store = useSessionRuntimeStore.getState()
    const model = { providerId: null, modelId: 'draft' }
    store.setSelection('__draft__', model)
    localStorage.setItem(key, JSON.stringify({
      __draft__: { ...model, attachment: { id: 7 } },
      created: { providerId: 'other', modelId: 'old', effortLevel: 'high', extension: 42 },
    }))
    store.moveSelection('__draft__', 'created')
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      created: { ...model, attachment: { id: 7 }, extension: 42 },
    })
  })

  it('protects a restored draft from stale metadata after moving it into a new session', async () => {
    const key = 'agentmates-session-runtime'
    const draft = { providerId: null, modelId: 'restored', extension: { keep: true } }
    localStorage.setItem(key, JSON.stringify({ __draft__: draft }))
    vi.resetModules()
    const { useSessionRuntimeStore: loaded } = await import('./sessionRuntimeStore')
    loaded.getState().moveSelection('__draft__', 'created')
    loaded.getState().syncFromSessions([{
      id: 'created', runtimeProviderId: null, runtimeModelId: 'stale',
    } as SessionListItem])
    expect(loaded.getState().selections).toEqual({ created: draft })
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ created: draft })
  })

  it('keeps Fast through stale session-list refreshes and accepts an explicit remote disable', () => {
    const store = useSessionRuntimeStore.getState()
    store.setSelection('fast', { providerId: 'openai-official', modelId: 'gpt-6-sol', effortLevel: 'high', openAIFastMode: true })
    store.syncFromSessions([{ id: 'fast', runtimeProviderId: 'openai-official', runtimeModelId: 'gpt-6-sol', effortLevel: 'high' } as SessionListItem])
    expect(useSessionRuntimeStore.getState().selections.fast?.openAIFastMode).toBe(true)
    store.settleSelection('fast')
    store.syncFromSessions([{
      id: 'fast', runtimeProviderId: 'openai-official', runtimeModelId: 'gpt-6-sol', effortLevel: 'high', openAIFastMode: false,
    } as SessionListItem])
    expect(useSessionRuntimeStore.getState().selections.fast?.openAIFastMode).toBe(false)
  })

  it('does not restore a legacy Claude Official default from old session metadata', () => {
    useSessionRuntimeStore.getState().syncFromSessions([{
      id: 'legacy-claude-session',
      runtimeProviderId: null,
      runtimeModelId: 'opus[1m]',
      effortLevel: 'max',
    } as SessionListItem])

    expect(useSessionRuntimeStore.getState().selections['legacy-claude-session']).toBeUndefined()
  })
})
