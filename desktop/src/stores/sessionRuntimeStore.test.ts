import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'
import type { SessionListItem } from '../types/session'
import { useSessionRuntimeStore } from './sessionRuntimeStore'
import { registerSideChatSession, unregisterSideChatSession } from '../lib/sideChatSessions'

const EXPECTED_GROK_SELECTION = {
  providerId: 'grok-official',
  modelId: 'grok-4.7',
  effortLevel: 'high',
}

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
