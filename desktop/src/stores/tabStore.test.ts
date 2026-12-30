import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'
import { sessionsApi } from '../api/sessions'
import { ApiError } from '../api/client'
import { endConnection } from '../api/connectionLifetime'
import { goMobileHome } from '../components/mobile/mobileNavigation'
import * as phone from '../lib/phoneWorkspace'
import { DESKTOP_PERSISTENCE_VERSION_KEY, runDesktopPersistenceMigrations } from '../lib/persistenceMigrations'
import { useSessionRuntimeStore } from './sessionRuntimeStore'
import { useSessionStore } from './sessionStore'
import { useUIStore } from './uiStore'
import { SETTINGS_TAB_ID, MARKET_TAB_ID, CONNECTORS_TAB_ID, useTabStore } from './tabStore'

vi.mock('../api/sessions', () => ({
  sessionsApi: {
    list: vi.fn(async () => ({ sessions: [] })),
    getSummary: vi.fn(),
    getHistoryPage: vi.fn(),
  },
}))

const initialSessionState = useSessionStore.getState()

function phoneWorkspace() {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  onTestFinished(() => { host.mockRestore() })
  return workspace
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function historicalSummary(id = 'historical-session') {
  return {
    id,
    title: 'Historical worktree',
    createdAt: '2020-01-01T00:00:00.000Z',
    modifiedAt: '2020-01-02T00:00:00.000Z',
    messageCount: 10,
    projectPath: '-workspace-repo-worktree',
    projectRoot: '/workspace/repo',
    workDir: '/workspace/repo/.claude/worktrees/old',
    workDirExists: false,
    workspaceState: 'worktree_removed' as const,
    permissionMode: 'plan',
    runtimeProviderId: 'historical-provider',
    runtimeModelId: 'historical-model',
    effortLevel: 'high' as const,
  }
}

describe('tabStore', () => {
  it('retains old tabs and extensions when an edit follows a failed layout copy', async () => {
    const key = 'agentmates-open-tabs'
    const layout = {
      split: 0.6,
      openTabs: [{ sessionId: 'old', title: 'Old', type: 'session', extra: 42 }],
      activeTabId: 'old',
    }
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.openTabs, JSON.stringify(layout))
    const report = runDesktopPersistenceMigrations({
      getItem: localStorage.getItem.bind(localStorage),
      removeItem: localStorage.removeItem.bind(localStorage),
      setItem(name, value) {
        if (name === key) throw new Error('quota')
        localStorage.setItem(name, value)
      },
    })
    expect(report.failedKeys).toContain(key)
    expect(localStorage.getItem(key)).toBeNull()
    vi.mocked(sessionsApi.getSummary).mockResolvedValue(historicalSummary('old'))
    const store = useTabStore.getState()
    await store.restoreTabs()
    store.openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      split: 0.6,
      openTabs: [{ sessionId: 'old', extra: 42 }, { sessionId: SETTINGS_TAB_ID }],
      activeTabId: SETTINGS_TAB_ID,
    })
    useTabStore.setState({ tabs: [], activeTabId: null })
    expect(runDesktopPersistenceMigrations().status).toBe('completed')
    await store.restoreTabs()
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['old', SETTINGS_TAB_ID])
    store.closeTab('old')
    store.closeTab(SETTINGS_TAB_ID)
    const cleared = localStorage.getItem(key)
    expect(JSON.parse(cleared!)).toMatchObject({ openTabs: [], activeTabId: null })
    runDesktopPersistenceMigrations()
    await store.restoreTabs()
    expect(localStorage.getItem(key)).toBe(cleared)
    expect(localStorage.getItem(LEGACY_STORAGE_KEY_MAP.openTabs)).toBe(JSON.stringify(layout))
  })

  it('keeps the empty layout written on closing the last tab across restoration', async () => {
    const store = useTabStore.getState()
    store.openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
    store.closeTab(SETTINGS_TAB_ID)
    runDesktopPersistenceMigrations()
    await store.restoreTabs()
    expect(JSON.parse(localStorage.getItem('agentmates-open-tabs')!)).toEqual({ openTabs: [], activeTabId: null })
  })

  it('keeps a live selection when an empty layout is read', async () => {
    const store = useTabStore.getState()
    store.openTab('live', 'Live')
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({ openTabs: [], activeTabId: null }))
    await store.restoreTabs()
    expect(useTabStore.getState().activeTabId).toBe('live')
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['live'])
  })

  it.each(['pending', 'unknown', 'future'])('does not shadow a %s legacy layout with a new tab', async state => {
    const key = 'agentmates-open-tabs'
    const raw = state === 'future' ? '{"version":2}' : '{"openTabs":[]}'
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.openTabs, raw)
    if (state !== 'future') localStorage.setItem(CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + key, state)
    expect(runDesktopPersistenceMigrations().status).not.toBe('completed')
    await useTabStore.getState().restoreTabs()
    useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
    expect(localStorage.getItem(key)).toBeNull()
    expect(localStorage.getItem(LEGACY_STORAGE_KEY_MAP.openTabs)).toBe(raw)
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it.each(['restore', 'save'])('reports a malformed legacy layout on %s without shadowing it', async operation => {
    const raw = '{"openTabs":null}'
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.openTabs, raw)

    if (operation === 'restore') {
      await useTabStore.getState().restoreTabs()
    } else {
      useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
    }

    expect(useUIStore.getState().toasts).toMatchObject([
      { type: 'error', action: { onClick: expect.any(Function) } },
    ])
    expect(localStorage.getItem('agentmates-open-tabs')).toBeNull()
    expect(localStorage.getItem(LEGACY_STORAGE_KEY_MAP.openTabs)).toBe(raw)
  })

  it('keeps extension fields through migration, restore, reorder and a second launch', async () => {
    const key = 'agentmates-open-tabs'
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      layout: { split: 0.6 },
      openTabs: [
        { sessionId: CONNECTORS_TAB_ID, title: 'Plugins', badge: { count: 3 } },
        { sessionId: SETTINGS_TAB_ID, title: 'Preferences', accent: 'blue' },
      ],
      activeTabId: CONNECTORS_TAB_ID,
    }))
    runDesktopPersistenceMigrations()
    await useTabStore.getState().restoreTabs()
    useTabStore.getState().moveTab(1, 0)
    useTabStore.getState().saveTabs()
    runDesktopPersistenceMigrations()
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      layout: { split: 0.6 },
      openTabs: [
        { sessionId: SETTINGS_TAB_ID, title: 'Preferences', type: 'settings', accent: 'blue' },
        { sessionId: MARKET_TAB_ID, title: 'Plugins', type: 'market', badge: { count: 3 } },
      ],
      activeTabId: MARKET_TAB_ID,
    })
  })

  it.each(['desktop', 'tabs'])('leaves a future %s schema byte-identical even after a save', async domain => {
    const key = 'agentmates-open-tabs'
    const raw = domain === 'desktop' ? '{ "openTabs": [] }' : '{ "version": 999, "openTabs": [], "extra": true }'
    if (domain === 'desktop') localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '999')
    localStorage.setItem(key, raw)
    expect(runDesktopPersistenceMigrations().status).toBe('unsupported')
    await useTabStore.getState().restoreTabs()
    useTabStore.getState().openTab('new', 'New')
    useTabStore.getState().saveTabs()
    expect(localStorage.getItem(key)).toBe(raw)
  })

  it('migrates an untyped connector tab identity and restores it without a server session', async () => {
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({ openTabs: [{ sessionId: CONNECTORS_TAB_ID, title: 'Connectors' }], activeTabId: CONNECTORS_TAB_ID }))
    await useTabStore.getState().restoreTabs()
    expect(useTabStore.getState().tabs[0]).toMatchObject({ sessionId: MARKET_TAB_ID, type: 'market' })
    useTabStore.getState().saveTabs()
    expect(JSON.parse(localStorage.getItem('agentmates-open-tabs')!).openTabs[0].type).toBe('market')
  })

  beforeEach(() => {
    vi.restoreAllMocks()
    useUIStore.setState({ toasts: [] })
    useTabStore.setState({ tabs: [], activeTabId: null, closedSessionTabs: [], pendingRestore: null })
    useSessionStore.setState({ ...initialSessionState, sessions: [], historicalSessionIds: new Set() })
    localStorage.clear()
    useSessionRuntimeStore.setState({ selections: {} })
    vi.mocked(sessionsApi.list).mockReset().mockResolvedValue({ sessions: [] } as never)
    vi.mocked(sessionsApi.getSummary).mockReset().mockRejectedValue(new ApiError(404, 'Session not found'))
    vi.mocked(sessionsApi.getHistoryPage).mockReset()
  })

  it('restores a saved first turn by id when only its empty history is available', async () => {
    const workspace = phoneWorkspace()
    workspace.saveSessionDraft('first', { input: 'review', attachments: [], pendingFirstSend: true })
    workspace.saveSessionDraft('other', { input: 'ordinary', attachments: [] })
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: 'first', title: 'Saved' }, { sessionId: 'other', title: 'Gone' }],
      activeTabId: 'first',
    }))
    vi.mocked(sessionsApi.getHistoryPage).mockResolvedValue({ messages: [] })
    await useTabStore.getState().restoreTabs()
    expect(useTabStore.getState().tabs).toMatchObject([{ sessionId: 'first', title: 'Saved' }])
    expect(useTabStore.getState().activeTabId).toBe('first')
    expect(useSessionStore.getState().sessions).toMatchObject([{ id: 'first', messageCount: 0 }])
    expect(sessionsApi.getHistoryPage).toHaveBeenCalledExactlyOnceWith('first', undefined, { signal: expect.any(AbortSignal) })
    expect(workspace.recoverableSessionIds()).toEqual(['first'])
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it('drops a late first-turn history lookup when the user closes the tab during restore', async () => {
    const workspace = phoneWorkspace()
    const id = 'closing-first'
    workspace.saveSessionDraft(id, { input: 'review', attachments: [], retryFirstSend: true })
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: id, title: 'Saved' }], activeTabId: id,
    }))
    let finishHistory!: () => void
    vi.mocked(sessionsApi.getHistoryPage).mockReturnValueOnce(new Promise(resolve => {
      finishHistory = () => resolve({ messages: [] })
    }))
    const store = useTabStore.getState()
    const restoring = store.restoreTabs()
    await vi.waitFor(() => expect(sessionsApi.getHistoryPage).toHaveBeenCalledOnce())
    store.openTab(id, 'Manual')
    store.closeTab(id)
    finishHistory()
    await restoring
    expect(useTabStore.getState().tabs).toEqual([])
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(workspace.recoverableSessionIds()).toEqual([id])
  })

  it('retires a deleted session while a saved layout lookup is pending', async () => {
    const id = 'deleted-during-restore'
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: id, title: 'Saved' }, { sessionId: SETTINGS_TAB_ID, title: 'Settings' }],
      activeTabId: id,
    }))
    let finishLookup!: () => void
    vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(new Promise(resolve => {
      finishLookup = () => resolve(historicalSummary(id))
    }))
    const restoring = useTabStore.getState().restoreTabs()
    await vi.waitFor(() => expect(sessionsApi.getSummary).toHaveBeenCalledOnce())
    useTabStore.getState().markSessionsDeleted([id])
    finishLookup()
    await restoring
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual([SETTINGS_TAB_ID])
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useUIStore.getState().toasts).toEqual([])
    const saved = JSON.parse(localStorage.getItem('agentmates-open-tabs')!)
    expect(saved.openTabs).toEqual([{ sessionId: SETTINGS_TAB_ID, title: 'Settings' }])
  })

  it('saves only layout fields when a phone draft and tab lookup are pending', async () => {
    const workspace = phoneWorkspace()
    const sessionId = 'phone-layout-fields'
    workspace.saveSessionDraft(sessionId, { input: 'private-session-draft', attachments: [], pendingFirstSend: true })
    workspace.saveNewDraft({ input: 'private-project-draft', workDir: '/private', team: false, attachments: [] })
    const saved = { sessionId, title: 'Saved', accent: 'blue' }
    const key = 'agentmates-open-tabs'
    localStorage.setItem(key, JSON.stringify({ openTabs: [saved], activeTabId: sessionId, split: 0.7 }))
    const read = createDeferred<ReturnType<typeof historicalSummary>>()
    vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(read.promise)
    const tabs = useTabStore.getState()
    const restoring = tabs.restoreTabs()
    await Promise.resolve()
    tabs.saveTabs()
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ openTabs: [saved], activeTabId: sessionId, split: 0.7 })
    tabs.openTab('current', 'Current')
    read.resolve(historicalSummary(sessionId))
    await restoring
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      openTabs: [saved, { sessionId: 'current', title: 'Current', type: 'session' }],
      activeTabId: 'current', split: 0.7,
    })
  })

  it('shares one original-id lookup between the sidebar and saved tabs at launch', async () => {
    const workspace = phoneWorkspace()
    const id = '5d0e8348-ce5f-4ff3-8190-ac08963312a8'
    workspace.saveSessionDraft(id, { input: 'first', attachments: [], pendingFirstSend: true })
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: id, title: 'Saved' }], activeTabId: id,
    }))
    vi.mocked(sessionsApi.getHistoryPage).mockResolvedValue({ messages: [] })
    await Promise.all([useSessionStore.getState().fetchSessions(), useTabStore.getState().restoreTabs()])
    expect(sessionsApi.getSummary).toHaveBeenCalledOnce()
    expect(sessionsApi.getHistoryPage).toHaveBeenCalledOnce()
    expect(useTabStore.getState().tabs).toMatchObject([{ sessionId: id, title: 'Saved' }])
    expect(useSessionStore.getState().sessions).toMatchObject([{ id, title: 'Saved' }])
  })

  it('shares the queued session probe and restores only a live original id behind home', async () => {
    const workspace = phoneWorkspace()
    const id = '9b59674d-5c3a-4d3a-85bc-60e977689d37'
    const gone = 'ca3fc0a3-3035-4075-b7ef-777434690814'
    const queue = [{ id: 'second', content: 'next', displayContent: 'next', createdAt: 1 }]
    workspace.saveQueue(id, queue)
    workspace.saveQueue(gone, queue)
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: id, title: 'Saved' }, { sessionId: gone, title: 'Gone' }],
      activeTabId: null,
    }))
    expect(runDesktopPersistenceMigrations(localStorage, { phoneWorkspace: true }).status).toBe('completed')
    vi.mocked(sessionsApi.getHistoryPage).mockImplementation(async sessionId => {
      if (sessionId === gone) throw new ApiError(404, 'Deleted')
      return { messages: [] }
    })
    await Promise.all([useSessionStore.getState().fetchSessions(), useTabStore.getState().restoreTabs()])
    expect(vi.mocked(sessionsApi.getSummary).mock.calls.map(([key]) => key)).toEqual([id, gone])
    expect(vi.mocked(sessionsApi.getHistoryPage).mock.calls.map(([key]) => key)).toEqual([id, gone])
    expect(useTabStore.getState()).toMatchObject({ tabs: [{ sessionId: id, title: 'Saved' }], activeTabId: null })
    expect(useSessionStore.getState().sessions).toMatchObject([{ id, title: 'Saved', messageCount: 0 }])
    expect(workspace.getQueue(gone)).toEqual(queue)
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it('ignores a late queued history probe when returning to the same device and session', async () => {
    const workspace = phoneWorkspace()
    const id = '8c994d13-002d-4565-981b-f0b17e6ce5c7'
    workspace.saveQueue(id, [{ id: 'second', content: 'next', displayContent: 'next', createdAt: 1 }])
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: id, title: 'Old' }], activeTabId: id,
    }))
    let finishHistory!: () => void
    vi.mocked(sessionsApi.getHistoryPage).mockReturnValueOnce(new Promise(resolve => {
      finishHistory = () => resolve({ messages: [] })
    }))
    const restoring = Promise.all([useSessionStore.getState().fetchSessions(), useTabStore.getState().restoreTabs()])
    await vi.waitFor(() => expect(sessionsApi.getHistoryPage).toHaveBeenCalledOnce())
    endConnection()
    endConnection()
    const current = historicalSummary(id)
    vi.mocked(sessionsApi.getSummary).mockResolvedValueOnce(current)
    await useSessionStore.getState().fetchSessions()
    finishHistory()
    await restoring
    expect(sessionsApi.getSummary).toHaveBeenCalledTimes(2)
    expect(useSessionStore.getState().sessions).toEqual([current])
    expect(useTabStore.getState()).toMatchObject({ tabs: [], activeTabId: null })
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it('keeps a new phone lookup independent of a late response from the previous workspace', async () => {
    const old = phoneWorkspace()
    const id = '5990a4fb-8a43-487e-8736-85eb40c9dd6c'
    const queue = [{ id: 'queued', content: 'next', displayContent: 'next', createdAt: 1 }]
    old.saveQueue(id, queue)
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: id, title: 'Previous' }], activeTabId: id,
    }))
    const previous = createDeferred<ReturnType<typeof historicalSummary>>()
    const next = createDeferred<ReturnType<typeof historicalSummary>>()
    vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(previous.promise).mockReturnValueOnce(next.promise)
    const restoring = useTabStore.getState().restoreTabs()
    await Promise.resolve()
    const current = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    current.saveQueue(id, queue)
    vi.mocked(phone.getPhoneWorkspace).mockReturnValue(current)
    const sidebar = useSessionStore.getState().fetchSessions()
    await Promise.resolve()
    previous.resolve({ ...historicalSummary(id), title: 'Previous' })
    await restoring
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useTabStore.getState()).toMatchObject({ tabs: [], activeTabId: null, pendingRestore: null })
    const row = { ...historicalSummary(id), title: 'Current' }
    next.resolve(row)
    await sidebar
    expect(sessionsApi.getSummary).toHaveBeenCalledTimes(2)
    expect(useSessionStore.getState().sessions).toEqual([row])
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it('does not start a history fallback after a manual close cancels the only restore', async () => {
    const workspace = phoneWorkspace()
    const id = 'closed-before-fallback'
    workspace.saveSessionDraft(id, { input: 'draft', attachments: [], retryFirstSend: true })
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: id, title: 'Saved' }], activeTabId: id,
    }))
    const read = createDeferred<ReturnType<typeof historicalSummary>>()
    vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(read.promise)
    const tabs = useTabStore.getState()
    const restoring = tabs.restoreTabs()
    await Promise.resolve()
    tabs.openTab(id, 'Manual')
    tabs.closeTab(id)
    read.reject(new ApiError(404, 'No disk summary'))
    await restoring
    expect(sessionsApi.getHistoryPage).not.toHaveBeenCalled()
    expect(useTabStore.getState().tabs).toEqual([])
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it.each(['own', 'other'])('drops a cleared phone queue during its %s history probe without losing other saved tabs', async stage => {
    const workspace = phoneWorkspace()
    const first = 'queue-first'
    const next = 'queue-next'
    const queue = [{ id: 'queued', content: 'next', displayContent: 'next', createdAt: 1 }]
    workspace.saveQueue(first, queue)
    workspace.saveQueue(next, queue)
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: first, title: 'First' }, { sessionId: next, title: 'Next' }], activeTabId: next,
    }))
    vi.mocked(sessionsApi.getHistoryPage).mockImplementation(async id => {
      if (id === (stage === 'own' ? first : next)) workspace.saveQueue(first, [])
      return { messages: [] }
    })
    await useTabStore.getState().restoreTabs()
    expect(useTabStore.getState()).toMatchObject({
      tabs: [{ sessionId: next, title: 'Next' }], activeTabId: next, pendingRestore: null,
    })
    expect(useSessionStore.getState().sessions.map(row => row.id)).toEqual([next])
    expect(workspace.getQueue(next)).toEqual(queue)
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it('retries a transient phone history failure with a fresh summary and the original title', async () => {
    const workspace = phoneWorkspace()
    const id = 'retry-first'
    workspace.saveSessionDraft(id, { input: 'later', attachments: [], pendingFirstSend: true })
    const saved = JSON.stringify({ openTabs: [{ sessionId: id, title: 'Work' }], activeTabId: id })
    localStorage.setItem('agentmates-open-tabs', saved)
    vi.mocked(sessionsApi.getHistoryPage).mockRejectedValueOnce(new ApiError(503, 'Offline'))
      .mockResolvedValueOnce({ messages: [{ id: 'old', type: 'user', content: 'old', timestamp: '2026-01-01T00:00:00Z' }] })
    const tabs = useTabStore.getState()
    await tabs.restoreTabs()
    expect(localStorage.getItem('agentmates-open-tabs')).toBe(saved)
    expect(useUIStore.getState().toasts[0]?.action).toBeDefined()
    await tabs.restoreTabs()
    expect(sessionsApi.getSummary).toHaveBeenCalledTimes(2)
    expect(sessionsApi.getHistoryPage).toHaveBeenCalledTimes(2)
    expect(useTabStore.getState().activeTabId).toBe(id)
    expect(useSessionStore.getState().sessions).toMatchObject([{
      id, title: 'Work', messageCount: 1, modifiedAt: '2026-01-01T00:00:00Z',
    }])
    expect(workspace.getPendingFirstDraft(id)?.input).toBe('later')
  })

  it.each([undefined, 'lean'] as const)('restores legacy tabs with server-owned profile %s before activation', async (agentProfile) => {
    const session = { ...historicalSummary(), ...(agentProfile ? { agentProfile } : {}) }
    // Old tab fixtures contain no profile; the server is authoritative after a restart.
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({ openTabs: [{ sessionId: session.id, title: session.title }], activeTabId: session.id }))
    vi.mocked(sessionsApi.getSummary).mockResolvedValue(session)
    await useTabStore.getState().restoreTabs()
    const restored = useSessionStore.getState().sessions.find(item => item.id === session.id)
    expect(restored?.agentProfile ?? 'standard').toBe(agentProfile ?? 'standard')
    expect(useTabStore.getState().activeTabId).toBe(session.id)
    useTabStore.getState().saveTabs()
    expect(JSON.parse(localStorage.getItem('agentmates-open-tabs')!).openTabs[0]).not.toHaveProperty('agentProfile')
  })

  it.each([false, true])('preserves a confirmed model switch during tab restoration (historical=%s)', async (historical) => {
    const summary = historicalSummary()
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: summary.id, title: summary.title }], activeTabId: summary.id,
    }))
    let resolveList!: (value: Awaited<ReturnType<typeof sessionsApi.list>>) => void
    vi.mocked(sessionsApi.list).mockImplementationOnce(() => new Promise((resolve) => { resolveList = resolve }))
    vi.mocked(sessionsApi.getSummary).mockResolvedValue(summary)
    const restore = useTabStore.getState().restoreTabs()
    const next = { providerId: 'deepseek', modelId: 'deepseek-v4-flash' }
    useSessionRuntimeStore.getState().setSelection(summary.id, next)
    useSessionRuntimeStore.getState().settleSelection(summary.id)
    resolveList({ sessions: historical ? [] : [summary], total: historical ? 0 : 1 })
    await restore
    expect(useSessionRuntimeStore.getState().selections[summary.id]).toEqual(next)
    expect(useTabStore.getState().activeTabId).toBe(summary.id)
  })

  it('starts with no tabs when restoring on launch is turned off, and keeps the saved tabs for later', async () => {
    const summary = historicalSummary('session-left-open')
    const saved = JSON.stringify({ openTabs: [{ sessionId: summary.id, title: summary.title, type: 'session' }], activeTabId: summary.id })
    localStorage.setItem('agentmates-open-tabs', saved)
    localStorage.setItem('agentmates-tab-behavior', JSON.stringify({ version: 1, sessionTabLimit: null, restoreOnLaunch: false }))
    vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [summary], total: 1 } as never)

    await useTabStore.getState().restoreTabs()

    expect(useTabStore.getState().tabs).toEqual([])
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(sessionsApi.list).not.toHaveBeenCalled()
    expect(localStorage.getItem('agentmates-open-tabs')).toBe(saved)

    // Turning it back on brings those tabs back on the next launch.
    localStorage.setItem('agentmates-tab-behavior', JSON.stringify({ version: 1, sessionTabLimit: null, restoreOnLaunch: true }))
    await useTabStore.getState().restoreTabs()
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual([summary.id])
  })

  describe('phone home focus', () => {
    const key = 'agentmates-open-tabs'
    const session = historicalSummary('last-active')
    const tab = { sessionId: session.id, title: session.title, type: 'session', accent: 'blue' }
    const saved = { origin: '/repo/A', workDir: '/repo/B', input: 'private draft', attachments: [], team: false }
    let workspace: phone.PhoneWorkspace

    beforeEach(() => {
      workspace = phoneWorkspace()
      const previous = useUIStore.getState().newSessionDraft
      useUIStore.setState({ newSessionDraft: null })
      localStorage.setItem(key, JSON.stringify({ openTabs: [tab], activeTabId: session.id, split: 0.7 }))
      vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [session], total: 1 })
      return () => { useUIStore.setState({ newSessionDraft: previous }) }
    })

    async function relaunch() {
      useTabStore.setState(useTabStore.getInitialState())
      useUIStore.setState({ newSessionDraft: null })
      runDesktopPersistenceMigrations(localStorage, { phoneWorkspace: true })
      const restoring = useTabStore.getState().restoreTabs()
      useUIStore.getState().startNewSessionDraft()
      await restoring
      return useTabStore.getState()
    }

    it.each([
      ['untouched', session.id],
      ['cleared', session.id],
      ['typing', null],
      ['edited', null],
      ['directory', null],
      ['retry', null],
    ] as const)('distinguishes the restored draft from a new edit (%s)', async (action, expected) => {
      workspace.saveNewDraft(saved, saved.origin)
      if (action === 'retry') vi.mocked(sessionsApi.list).mockRejectedValueOnce(new Error('Offline'))
      const store = useTabStore.getState()
      const restoring = store.restoreTabs()
      useUIStore.getState().startNewSessionDraft()
      // EmptySession republishes the same content when the composer mounts.
      workspace.saveNewDraft({ ...saved, mentions: [] }, saved.origin)
      const draft = useUIStore.getState().newSessionDraft!
      if (action === 'typing' || action === 'cleared') {
        // The receipt can arrive before the editor publishes its new text.
        store.noteDraftInput()
        useUIStore.getState().setNewSessionDraftContent(draft.revision, action === 'typing')
      } else if (action === 'directory') {
        useUIStore.setState({ newSessionDraft: { ...draft, workDir: '/repo/C' } })
      } else if (action === 'edited' || action === 'retry') {
        if (action === 'retry') await restoring
        workspace.saveNewDraft({ ...saved, input: 'edited' }, saved.origin)
      }
      await restoring
      if (action === 'retry') await store.restoreTabs()

      expect(useTabStore.getState().activeTabId).toBe(expected)
      expect(useTabStore.getState().tabs.map(item => item.sessionId)).toEqual([session.id])
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ openTabs: [tab], activeTabId: expected, split: 0.7 })
      expect((await relaunch()).activeTabId).toBe(expected)
    })

    it.each(['close settings', 'home', 'new draft'])('honors %s while an offline layout retry is outstanding', async action => {
      vi.mocked(sessionsApi.list).mockRejectedValueOnce(new Error('Offline'))
      const store = useTabStore.getState()
      await store.restoreTabs()
      const retry = store.restoreTabs()
      if (action === 'new draft') {
        useUIStore.getState().startNewSessionDraft('/repo/B')
        store.setActiveTab(null)
      } else {
        store.openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
        if (action === 'home') goMobileHome()
        else store.closeTab(SETTINGS_TAB_ID)
      }
      await retry
      const open = action === 'home' ? [session.id, SETTINGS_TAB_ID] : [session.id]
      expect(useTabStore.getState().activeTabId).toBeNull()
      expect(useTabStore.getState().tabs.map(item => item.sessionId)).toEqual(open)
      expect((await relaunch()).activeTabId).toBeNull()
    })

    it('gives a tab selected during retry priority over home and the edited draft', async () => {
      workspace.saveNewDraft(saved, saved.origin)
      vi.mocked(sessionsApi.list).mockRejectedValueOnce(new Error('Offline'))
      const store = await relaunch()
      store.setActiveTab(null)
      store.noteDraftInput()
      const retry = store.restoreTabs()
      store.openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
      await retry
      expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
      expect((await relaunch()).activeTabId).toBe(SETTINGS_TAB_ID)
    })

    it('keeps the selected session when a background tab is deleted during launch', async () => {
      const other = { sessionId: 'deleted-in-background', title: 'Old' }
      localStorage.setItem(key, JSON.stringify({ openTabs: [other, tab], activeTabId: session.id }))
      const store = useTabStore.getState()
      const restoring = store.restoreTabs()
      store.markSessionsDeleted([other.sessionId])
      await restoring
      expect(useTabStore.getState().activeTabId).toBe(session.id)
      expect((await relaunch()).activeTabId).toBe(session.id)
      expect(useTabStore.getState().tabs.map(item => item.sessionId)).toEqual([session.id])
    })
  })

  it('remembers closed chat tabs, newest last, without duplicates or page tabs', () => {
    useTabStore.getState().openTab('session-a', 'A')
    useTabStore.getState().openTab('session-b', 'B')
    useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
    const terminalId = useTabStore.getState().openTerminalTab('/tmp')

    useTabStore.getState().closeTab('session-a')
    useTabStore.getState().closeTab(SETTINGS_TAB_ID)
    useTabStore.getState().closeTab(terminalId)
    useTabStore.getState().closeTab('session-b')
    useTabStore.getState().openTab('session-a', 'A')
    useTabStore.getState().closeTab('session-a')

    expect(useTabStore.getState().closedSessionTabs).toEqual([
      { sessionId: 'session-b', title: 'B' },
      { sessionId: 'session-a', title: 'A' },
    ])
    expect(useTabStore.getState().takeClosedSessionTab()).toEqual({ sessionId: 'session-a', title: 'A' })
    expect(useTabStore.getState().closedSessionTabs).toEqual([{ sessionId: 'session-b', title: 'B' }])
  })

  it('keeps only the ten most recently closed chat tabs', () => {
    for (let index = 0; index < 12; index++) {
      useTabStore.getState().openTab(`session-${index}`, `S${index}`)
      useTabStore.getState().closeTab(`session-${index}`)
    }
    const closed = useTabStore.getState().closedSessionTabs.map((tab) => tab.sessionId)
    expect(closed).toHaveLength(10)
    expect(closed[0]).toBe('session-2')
    expect(closed[9]).toBe('session-11')
  })

  it('allows a reused session id back into closed tabs only on a new connection', () => {
    const store = useTabStore.getState()
    const id = 'deleted-on-previous-host'
    store.openTab(id, 'Old')
    store.markSessionsDeleted([id])
    store.closeTab(id)
    expect(store.takeClosedSessionTab()).toBeNull()
    endConnection()
    store.openTab(id, 'New')
    store.closeTab(id)
    expect(store.takeClosedSessionTab()).toEqual({ sessionId: id, title: 'New' })
  })

  it('refreshes an existing tab title when opening the same session again', () => {
    useTabStore.getState().openTab('session-1', '```json {"title":')
    useTabStore.getState().openTab('session-1', '使用bash写一个shell，随便写点什么东西')

    expect(useTabStore.getState().tabs).toHaveLength(1)
    expect(useTabStore.getState().tabs[0]).toMatchObject({
      sessionId: 'session-1',
      title: '使用bash写一个shell，随便写点什么东西',
      type: 'session',
    })
    expect(useTabStore.getState().activeTabId).toBe('session-1')
  })

  it('repairs an existing special tab type when opened through its canonical entrypoint', () => {
    useTabStore.setState({
      tabs: [{ sessionId: SETTINGS_TAB_ID, title: 'Market', type: 'market', status: 'idle' }],
      activeTabId: SETTINGS_TAB_ID,
    })

    useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')

    expect(useTabStore.getState().tabs).toEqual([
      {
        sessionId: SETTINGS_TAB_ID,
        title: 'Settings',
        type: 'settings',
        status: 'idle',
      },
    ])
    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
  })

  it('keeps same-tick terminal tabs independent', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      const store = useTabStore.getState()
      const firstId = store.openTerminalTab('/tmp/project')
      const secondId = store.openTerminalTab('/tmp/project')
      store.closeTab(firstId)

      expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual([secondId])
      expect(useTabStore.getState().activeTabId).toBe(secondId)
    } finally {
      random.mockRestore()
      now.mockRestore()
    }
  })

  it('stores a promoted terminal runtime id on new terminal tabs', () => {
    const tabId = useTabStore.getState().openTerminalTab('/tmp/project', '__session_terminal__session-1')

    expect(useTabStore.getState().tabs).toEqual([
      {
        sessionId: tabId,
        title: 'Terminal 1',
        type: 'terminal',
        status: 'idle',
        terminalCwd: '/tmp/project',
        terminalRuntimeId: '__session_terminal__session-1',
      },
    ])
    expect(useTabStore.getState().activeTabId).toBe(tabId)
  })



  it('returns a subagent tab to its source session before closing it', () => {
    useTabStore.getState().openTab('session-a', 'Session A')
    useTabStore.getState().openTab('session-b', 'Session B')
    const tabId = useTabStore.getState().openSubagentTab('session-b', 'tool-1', 'SubAgent run')

    useTabStore.getState().returnFromSubagent(tabId)

    expect(useTabStore.getState().activeTabId).toBe('session-b')
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['session-a', 'session-b'])
  })

  it('returns a nested subagent to the agent tab that opened it', () => {
    useTabStore.getState().openTab('session-root', 'Root session')
    const parentTabId = useTabStore.getState().openSubagentTab(
      'session-root',
      'agent-a',
      'Agent A',
    )
    const nestedTabId = useTabStore.getState().openSubagentTab(
      'session-root',
      'agent-a/worker-a/agent-b',
      'Agent B',
      undefined,
      parentTabId,
    )

    useTabStore.getState().returnFromSubagent(nestedTabId)

    expect(useTabStore.getState().activeTabId).toBe(parentTabId)
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual([
      'session-root',
      parentTabId,
    ])
  })

  it('closes a subagent tab even when its source session is gone', () => {
    useTabStore.getState().openTab('session-a', 'Session A')
    const tabId = useTabStore.getState().openSubagentTab('session-missing', 'tool-1', 'SubAgent run')

    useTabStore.getState().returnFromSubagent(tabId)

    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['session-a'])
    expect(useTabStore.getState().activeTabId).toBe('session-a')
  })

  it('ignores returnFromSubagent for non-subagent tabs', () => {
    useTabStore.getState().openTab('session-a', 'Session A')

    useTabStore.getState().returnFromSubagent('session-a')

    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['session-a'])
    expect(useTabStore.getState().activeTabId).toBe('session-a')
  })



  it('keeps legacy workbench descriptors ephemeral and restores their active source', () => {
    useTabStore.setState({
      tabs: [
        { sessionId: 'session-a', title: 'Task A', type: 'session', status: 'idle' },
        { sessionId: '__workbench__session-a', title: 'Workbench', type: 'workbench', status: 'idle', workbenchSessionId: 'session-a', sourceSessionId: 'session-a' },
      ],
      activeTabId: '__workbench__session-a',
    })
    useTabStore.getState().saveTabs()
    expect(JSON.parse(localStorage.getItem('agentmates-open-tabs')!)).toEqual({
      openTabs: [{ sessionId: 'session-a', title: 'Task A', type: 'session' }], activeTabId: 'session-a',
    })
  })

  it('opens one ephemeral SubAgent tab per source session and tool use', () => {
    const tabId = useTabStore.getState().openSubagentTab('session-1', 'tool-1', 'Kuhn', 'agent-1')
    const sameTabId = useTabStore.getState().openSubagentTab('session-1', 'tool-1', 'Kuhn updated', 'agent-1')

    expect(tabId).toBe('__subagent__session-1__tool-1')
    expect(sameTabId).toBe(tabId)
    expect(useTabStore.getState().tabs).toEqual([
      {
        sessionId: '__subagent__session-1__tool-1',
        title: 'Kuhn updated',
        type: 'subagent',
        status: 'idle',
        sourceSessionId: 'session-1',
        subagentToolUseId: 'tool-1',
        subagentTaskId: 'agent-1',
      },
    ])
    expect(useTabStore.getState().activeTabId).toBe('__subagent__session-1__tool-1')
    expect(localStorage.getItem('agentmates-open-tabs')).toBe(JSON.stringify({
      openTabs: [],
      activeTabId: null,
    }))
  })

  it('returns an ephemeral Agent Teams member to its workbench tab', () => {
    useTabStore.getState().openTab('session-1', 'Lead session')
    const workbenchTabId = useTabStore.getState().openTeamWorkbenchTab('session-1', 'Review team')
    const memberTabId = useTabStore.getState().openTeamMemberTab(
      'session-1',
      'reviewer@review-team',
      'Reviewer',
      workbenchTabId,
    )

    expect(useTabStore.getState().tabs.find((tab) => tab.sessionId === memberTabId)).toMatchObject({
      type: 'team-member',
      sourceSessionId: 'session-1',
      teamLeadSessionId: 'session-1',
      teamMemberAgentId: 'reviewer@review-team',
      returnTabId: workbenchTabId,
    })
    expect(localStorage.getItem('agentmates-open-tabs')).toBe(JSON.stringify({
      openTabs: [{ sessionId: 'session-1', title: 'Lead session', type: 'session' }],
      activeTabId: 'session-1',
    }))

    useTabStore.getState().returnFromTeamMember(memberTabId)

    expect(useTabStore.getState().activeTabId).toBe(workbenchTabId)
    expect(useTabStore.getState().tabs.some((tab) => tab.sessionId === memberTabId)).toBe(false)
  })

  it('ignores stale workbench and member return actions after switching tabs', () => {
    const tabs = useTabStore.getState()
    tabs.openTab('session-1', 'Lead session')
    const workbench = tabs.openTeamWorkbenchTab('session-1')
    const member = tabs.openTeamMemberTab('session-1', 'reviewer@team')
    tabs.openTab('other', 'Other')
    tabs.returnFromTeamMember(member)
    tabs.returnFromTeamWorkbench(workbench)
    expect(useTabStore.getState().activeTabId).toBe('other')
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['session-1', workbench, member, 'other'])
  })

  it('isolates the same member id across Team incarnations', () => {
    const oldTabId = useTabStore.getState().openTeamMemberTab(
      'shared-lead',
      'reviewer@same-name',
      'Old reviewer',
      undefined,
      'old-incarnation',
    )
    const newTabId = useTabStore.getState().openTeamMemberTab(
      'shared-lead',
      'reviewer@same-name',
      'New reviewer',
      undefined,
      'new-incarnation',
    )

    expect(newTabId).not.toBe(oldTabId)
    expect(useTabStore.getState().tabs.filter((tab) => tab.type === 'team-member')).toEqual([
      expect.objectContaining({ sessionId: oldTabId, teamIncarnationId: 'old-incarnation' }),
      expect.objectContaining({ sessionId: newTabId, teamIncarnationId: 'new-incarnation' }),
    ])
  })

  it('does not let async tab restore overwrite tabs opened while restore is in flight', async () => {
    let resolveSessions: (value: unknown) => void = () => {}
    vi.mocked(sessionsApi.list).mockReturnValueOnce(new Promise((resolve) => {
      resolveSessions = resolve
    }) as never)
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: 'session-1', title: 'Old Session', type: 'session' }],
      activeTabId: 'session-1',
    }))

    const restore = useTabStore.getState().restoreTabs()
    useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
    resolveSessions({ sessions: [{ id: 'session-1', title: 'Old Session' }] })
    await restore

    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    expect(useTabStore.getState().tabs).toEqual([
      {
        sessionId: SETTINGS_TAB_ID,
        title: 'Settings',
        type: 'settings',
        status: 'idle',
      },
    ])
  })

  it('restores the market tab without requiring a server session', async () => {
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: MARKET_TAB_ID, title: 'Market', type: 'market' }],
      activeTabId: MARKET_TAB_ID,
    }))

    await useTabStore.getState().restoreTabs()

    expect(useTabStore.getState().tabs).toEqual([
      {
        sessionId: MARKET_TAB_ID,
        title: 'Market',
        type: 'market',
        status: 'idle',
      },
    ])
    expect(useTabStore.getState().activeTabId).toBe(MARKET_TAB_ID)
  })

  it.each(['list', 'summary', 'failure'])('drops a late restore %s after switching connections twice', async stage => {
    const session = historicalSummary()
    const layout = JSON.stringify({ openTabs: [{ sessionId: session.id, title: 'Saved' }], activeTabId: session.id })
    localStorage.setItem('agentmates-open-tabs', layout)
    const list = vi.mocked(sessionsApi.list)
    const summary = vi.mocked(sessionsApi.getSummary)
    if (stage === 'failure') list.mockRejectedValueOnce(new Error('Old connection failed'))
    else summary.mockResolvedValueOnce(session)
    const restoring = useTabStore.getState().restoreTabs()
    if (stage === 'summary') {
      await Promise.resolve()
      expect(summary).toHaveBeenCalledOnce()
    }
    endConnection()
    endConnection()
    await restoring

    expect(useTabStore.getState()).toMatchObject({ tabs: [], activeTabId: null, pendingRestore: null })
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useSessionRuntimeStore.getState().selections).toEqual({})
    expect(useUIStore.getState().toasts).toEqual([])
    expect(localStorage.getItem('agentmates-open-tabs')).toBe(layout)
    expect(list.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    if (stage === 'summary') expect(summary.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    else expect(summary).not.toHaveBeenCalled()
  })

  it('does not retry or save pending tabs from a previous connection', async () => {
    const key = 'agentmates-open-tabs'
    localStorage.setItem(key, JSON.stringify({ openTabs: [{ sessionId: 'old', title: 'Old' }], activeTabId: 'old' }))
    vi.mocked(sessionsApi.list).mockRejectedValueOnce(new Error('Offline'))
    await useTabStore.getState().restoreTabs()
    const retry = useUIStore.getState().toasts[0]!.action!.onClick
    endConnection()
    useTabStore.getState().openTab('current', 'Current')
    retry()
    expect(sessionsApi.list).toHaveBeenCalledOnce()
    expect(JSON.parse(localStorage.getItem(key)!).openTabs.map((tab: { sessionId: string }) => tab.sessionId)).toEqual(['current'])
  })

  it('keeps the layout retryable when a restore summary has a different ID', async () => {
    const layout = JSON.stringify({ openTabs: [{ sessionId: 'saved', title: 'Saved' }], activeTabId: 'saved' })
    localStorage.setItem('agentmates-open-tabs', layout)
    vi.mocked(sessionsApi.getSummary).mockResolvedValueOnce(historicalSummary('wrong'))
    await useTabStore.getState().restoreTabs()
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useSessionRuntimeStore.getState().selections).toEqual({})
    expect(localStorage.getItem('agentmates-open-tabs')).toBe(layout)
    expect(useUIStore.getState().toasts[0]?.action).toBeDefined()
  })

  it('restores historical session tabs by id with metadata ready before activation', async () => {
    const historical = historicalSummary()
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [
        { sessionId: historical.id, title: 'Saved old title', type: 'session' },
      ],
      activeTabId: historical.id,
    }))
    vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [], total: 5000 })
    vi.mocked(sessionsApi.getSummary).mockResolvedValue(historical)
    let metadataAtActivation: unknown
    const unsubscribe = useTabStore.subscribe((state) => {
      if (state.activeTabId !== historical.id) return
      metadataAtActivation = {
        session: useSessionStore.getState().sessions.find((session) => session.id === historical.id),
        runtime: useSessionRuntimeStore.getState().selections[historical.id],
      }
    })

    try {
      await useTabStore.getState().restoreTabs()
    } finally {
      unsubscribe()
    }

    expect(sessionsApi.list).toHaveBeenCalledExactlyOnceWith({ limit: 200 }, { signal: expect.any(AbortSignal) })
    expect(sessionsApi.getSummary).toHaveBeenCalledExactlyOnceWith(historical.id, { signal: expect.any(AbortSignal) })
    expect(metadataAtActivation).toEqual({
      session: historical,
      runtime: { providerId: 'historical-provider', modelId: 'historical-model', effortLevel: 'high' },
    })
    expect(useTabStore.getState().tabs).toEqual([
      { sessionId: historical.id, title: historical.title, type: 'session', status: 'idle' },
    ])

    useTabStore.getState().closeTab(historical.id)
    await useSessionStore.getState().fetchSessions()
    expect(sessionsApi.list).toHaveBeenLastCalledWith({ view: 'sidebar', perProjectLimit: 6 })
    expect(useSessionStore.getState().sessions).toEqual([])
  })

  it('hydrates a restored session inside the recent page but outside the sidebar preview', async () => {
    const restored = historicalSummary('restored-eighth-session')
    const recent = Array.from({ length: 7 }, (_, index) => ({
      ...historicalSummary(`newer-session-${index}`),
      modifiedAt: '2026-08-01T00:00:00.000Z',
    }))
    useSessionStore.setState({ sessions: recent.slice(0, 6) })
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: restored.id, title: 'Saved title', type: 'session' }],
      activeTabId: restored.id,
    }))
    vi.mocked(sessionsApi.list)
      .mockResolvedValueOnce({ sessions: [...recent, restored], total: 8 })
      .mockResolvedValue({ sessions: recent.slice(0, 6), total: 8 })
    let metadataAtActivation: unknown
    const unsubscribe = useTabStore.subscribe((state) => {
      if (state.activeTabId === restored.id) {
        metadataAtActivation = useSessionStore.getState().sessions.find((session) => session.id === restored.id)
      }
    })
    try {
      await useTabStore.getState().restoreTabs()
    } finally {
      unsubscribe()
    }

    expect(metadataAtActivation).toEqual(restored)
    expect(sessionsApi.getSummary).not.toHaveBeenCalled()
    expect(useSessionStore.getState().historicalSessionIds).toEqual(new Set([restored.id]))
    expect(useSessionStore.getState().sessions).not.toContainEqual(recent[6])
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions).toContainEqual(restored)
    expect(useTabStore.getState().tabs[0]?.title).toBe(restored.title)
    useTabStore.getState().closeTab(restored.id)
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions).not.toContainEqual(restored)
  })

  it('restores un-migrated retired Trace tabs as the traced session chat tab', async () => {
    // Second guard behind persistenceMigrations: a schema-5 payload that
    // reaches restore unchanged must not resurrect the removed Trace page.
    const historical = historicalSummary()
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [
        { sessionId: '__traces__', title: 'Traces', type: 'traces' },
        { sessionId: `__trace__${historical.id}`, title: 'Saved trace title', type: 'trace', traceSessionId: historical.id },
        { sessionId: historical.id, title: 'Saved chat title', type: 'session' },
      ],
      activeTabId: `__trace__${historical.id}`,
    }))
    vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [], total: 0 })
    vi.mocked(sessionsApi.getSummary).mockResolvedValue(historical)

    await useTabStore.getState().restoreTabs()

    expect(sessionsApi.getSummary).toHaveBeenCalledExactlyOnceWith(historical.id, { signal: expect.any(AbortSignal) })
    expect(useTabStore.getState().tabs).toEqual([
      { sessionId: historical.id, title: historical.title, type: 'session', status: 'idle' },
    ])
    expect(useTabStore.getState().activeTabId).toBe(historical.id)

    useTabStore.getState().saveTabs()
    expect(JSON.parse(localStorage.getItem('agentmates-open-tabs')!)).toEqual({
      openTabs: [{ sessionId: historical.id, title: historical.title, type: 'session' }],
      activeTabId: historical.id,
    })
  })

  it('clears the saved tabs when only the retired Trace list was open', async () => {
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: '__traces__', title: 'Traces', type: 'traces' }],
      activeTabId: '__traces__',
    }))

    await useTabStore.getState().restoreTabs()

    expect(useTabStore.getState().tabs).toEqual([])
    expect(sessionsApi.list).not.toHaveBeenCalled()
    expect(localStorage.getItem('agentmates-open-tabs')).toBeNull()
  })

  it('drops only tabs whose individual historical summary returns 404', async () => {
    const available = historicalSummary('history-available')
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [
        { sessionId: 'history-missing', title: 'Deleted session', type: 'session' },
        { sessionId: available.id, title: 'Available session', type: 'session' },
      ],
      activeTabId: 'history-missing',
    }))
    vi.mocked(sessionsApi.getSummary)
      .mockRejectedValueOnce(new ApiError(404, 'Session not found'))
      .mockResolvedValueOnce(available)

    await useTabStore.getState().restoreTabs()

    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual([available.id])
    expect(useTabStore.getState().activeTabId).toBe(available.id)
    expect(sessionsApi.list).toHaveBeenCalledExactlyOnceWith({ limit: 200 }, { signal: expect.any(AbortSignal) })
  })

  it('preserves saved tabs when a historical lookup has a transient failure', async () => {
    const persisted = JSON.stringify({
      openTabs: [{ sessionId: 'history-offline', title: 'Saved session', type: 'session' }],
      activeTabId: 'history-offline',
    })
    localStorage.setItem('agentmates-open-tabs', persisted)
    vi.mocked(sessionsApi.getSummary).mockRejectedValueOnce(new ApiError(503, 'Server unavailable'))

    await useTabStore.getState().restoreTabs()

    expect(localStorage.getItem('agentmates-open-tabs')).toBe(persisted)
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useUIStore.getState().toasts[0]).toMatchObject({ type: 'error', action: { onClick: expect.any(Function) } })
    vi.mocked(sessionsApi.getSummary).mockResolvedValueOnce(historicalSummary('history-offline'))
    useUIStore.getState().toasts[0]!.action!.onClick()
    await vi.waitFor(() => expect(useTabStore.getState().activeTabId).toBe('history-offline'))
  })

  it('retains the snapshot when every saved session is unavailable', async () => {
    const saved = JSON.stringify({ openTabs: [{ sessionId: 'missing-all', title: 'Saved' }], activeTabId: 'missing-all' })
    localStorage.setItem('agentmates-open-tabs', saved)
    await useTabStore.getState().restoreTabs()
    expect(useTabStore.getState().tabs).toEqual([])
    expect(localStorage.getItem('agentmates-open-tabs')).toBe(saved)
    expect(useUIStore.getState().toasts[0]).toMatchObject({ type: 'error', action: { onClick: expect.any(Function) } })
    vi.mocked(sessionsApi.getSummary).mockResolvedValueOnce(historicalSummary('missing-all'))
    await useTabStore.getState().restoreTabs()
    expect(useTabStore.getState().activeTabId).toBe('missing-all')
  })

  it.each(['{broken', '{"openTabs":null}', '{"openTabs":[null]}'])('reports malformed saved data without deleting it: %s', async (saved) => {
    localStorage.setItem('agentmates-open-tabs', saved)
    await useTabStore.getState().restoreTabs()
    expect(localStorage.getItem('agentmates-open-tabs')).toBe(saved)
    expect(useUIStore.getState().toasts[0]?.type).toBe('error')
  })

  it('keeps saved tabs and offers retry when the recent session list is offline', async () => {
    const saved = JSON.stringify({ openTabs: [{ sessionId: 'list-offline', title: 'Saved' }], activeTabId: 'list-offline' })
    localStorage.setItem('agentmates-open-tabs', saved)
    vi.mocked(sessionsApi.list).mockRejectedValueOnce(new ApiError(503, 'offline'))
    await useTabStore.getState().restoreTabs()
    expect(localStorage.getItem('agentmates-open-tabs')).toBe(saved)
    expect(useUIStore.getState().toasts[0]).toMatchObject({ type: 'error', action: { onClick: expect.any(Function) } })
  })

  it('keeps the v0.7.7 layout and live tabs across a failed restore and retry', async () => {
    const key = 'agentmates-open-tabs'
    const saved = JSON.stringify({
      openTabs: [{ sessionId: 'old', title: 'Saved', type: 'session' }],
      activeTabId: 'old',
    })
    localStorage.setItem(key, saved)
    vi.mocked(sessionsApi.list).mockRejectedValueOnce(new Error('timeout'))
    const store = useTabStore.getState()
    await store.restoreTabs()
    const terminal = store.openTerminalTab('/tmp')
    expect(localStorage.getItem(key)).toBe(saved)
    store.openTab('new', 'New')
    expect(JSON.parse(localStorage.getItem(key)!).openTabs).toMatchObject([{ sessionId: 'old' }, { sessionId: 'new' }])

    vi.mocked(sessionsApi.getSummary).mockResolvedValueOnce(historicalSummary('old'))
    useUIStore.getState().toasts[0]!.action!.onClick()
    await vi.waitFor(() => expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['old', terminal, 'new']))
    expect(useTabStore.getState().activeTabId).toBe('new')
    store.closeTab('old')
    expect(JSON.parse(localStorage.getItem(key)!).openTabs).toEqual([{ sessionId: 'new', title: 'New', type: 'session' }])
  })

  it('honors tabs opened and closed while retrying a failed restore', async () => {
    const key = 'agentmates-open-tabs'
    localStorage.setItem(key, JSON.stringify({
      openTabs: [{ sessionId: 'old', title: 'Saved' }, { sessionId: 'closed', title: 'Closed' }],
      activeTabId: 'closed',
    }))
    vi.mocked(sessionsApi.list).mockRejectedValueOnce(new Error('timeout'))
    const store = useTabStore.getState()
    await store.restoreTabs()
    vi.mocked(sessionsApi.list).mockResolvedValueOnce({ sessions: [historicalSummary('old'), historicalSummary('closed')], total: 2 })
    const retry = store.restoreTabs()
    store.openTab('closed', 'Reopened')
    store.closeTab('closed')
    store.openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
    await retry
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['old', SETTINGS_TAB_ID])
    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    expect(JSON.parse(localStorage.getItem(key)!).openTabs).toMatchObject([{ sessionId: 'old' }, { sessionId: SETTINGS_TAB_ID }])
  })

  it.each(['before', 'during'])('restores B when A is closed %s its retry lookup', async timing => {
    const key = 'agentmates-open-tabs'
    localStorage.setItem(key, JSON.stringify({
      openTabs: [{ sessionId: 'A', title: 'A' }, { sessionId: 'B', title: 'B' }],
      activeTabId: 'A',
    }))
    vi.mocked(sessionsApi.list).mockRejectedValueOnce(new Error('timeout'))
    const store = useTabStore.getState()
    await store.restoreTabs()
    let rejectA!: (error: Error) => void
    vi.mocked(sessionsApi.getSummary).mockImplementation(async id => {
      if (id === 'A' && timing === 'during') return new Promise<never>((_, reject) => { rejectA = reject })
      return historicalSummary(id)
    })
    const retry = store.restoreTabs()
    if (timing === 'during') {
      await vi.waitFor(() => expect(sessionsApi.getSummary).toHaveBeenCalledWith('A', { signal: expect.any(AbortSignal) }))
    }
    store.openTab('A', 'Reopened')
    store.closeTab('A')
    if (timing === 'during') rejectA(new Error('timeout'))
    await retry

    if (timing === 'before') expect(vi.mocked(sessionsApi.getSummary).mock.calls.map(([id]) => id)).not.toContain('A')
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['B'])
    expect(useTabStore.getState().activeTabId).toBe('B')
    expect(JSON.parse(localStorage.getItem(key)!).openTabs).toMatchObject([{ sessionId: 'B' }])
  })

  it('reports storage write failures and offers to retry saving current tabs', async () => {
    useTabStore.getState().openTab('save-before', 'Before')
    const saved = localStorage.getItem('agentmates-open-tabs')
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota exceeded') })
    useTabStore.getState().openTab('save-after', 'After')
    expect(localStorage.getItem('agentmates-open-tabs')).toBe(saved)
    expect(useTabStore.getState().activeTabId).toBe('save-after')
    expect(useUIStore.getState().toasts[0]?.type).toBe('error')
    write.mockRestore()
    useUIStore.getState().toasts[0]!.action!.onClick()
    expect(JSON.parse(localStorage.getItem('agentmates-open-tabs')!).activeTabId).toBe('save-after')
  })

  it('does not activate or hydrate restored history after a user opens a tab during its lookup', async () => {
    const historical = historicalSummary()
    let resolveSummary!: (session: typeof historical) => void
    vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(new Promise((resolve) => {
      resolveSummary = resolve
    }))
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: historical.id, title: 'Saved session', type: 'session' }],
      activeTabId: historical.id,
    }))
    const restoring = useTabStore.getState().restoreTabs()
    await vi.waitFor(() => expect(sessionsApi.getSummary).toHaveBeenCalledOnce())
    useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
    resolveSummary(historical)
    await restoring

    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual([SETTINGS_TAB_ID])
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useSessionRuntimeStore.getState().selections[historical.id]).toBeUndefined()
  })

  it.each(['resolved', 'rejected'])('discards a %s historical lookup from a retired connection', async outcome => {
    const previous = historicalSummary()
    const saved = JSON.stringify({ openTabs: [{ sessionId: previous.id, title: 'Old' }], activeTabId: previous.id })
    localStorage.setItem('agentmates-open-tabs', saved)
    const lookup = createDeferred<typeof previous>()
    vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(lookup.promise)
    const restoring = useTabStore.getState().restoreTabs()
    await vi.waitFor(() => expect(sessionsApi.getSummary).toHaveBeenCalledOnce())
    endConnection()
    if (outcome === 'resolved') lookup.resolve(previous)
    else lookup.reject(new ApiError(503, 'offline'))
    await restoring

    expect(useTabStore.getState()).toMatchObject({ tabs: [], activeTabId: null, pendingRestore: null })
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useSessionRuntimeStore.getState().selections[previous.id]).toBeUndefined()
    expect(useUIStore.getState().toasts).toEqual([])
    expect(localStorage.getItem('agentmates-open-tabs')).toBe(saved)
  })

  it('bounds simultaneous historical summary lookups while restoring several tabs', async () => {
    const ids = ['history-a', 'history-b', 'history-c']
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: ids.map((sessionId) => ({ sessionId, title: sessionId, type: 'session' })),
      activeTabId: ids[0],
    }))
    let activeRequests = 0
    let maximumActiveRequests = 0
    vi.mocked(sessionsApi.getSummary).mockImplementation(async (id) => {
      activeRequests += 1
      maximumActiveRequests = Math.max(maximumActiveRequests, activeRequests)
      await new Promise((resolve) => setTimeout(resolve, 0))
      activeRequests -= 1
      return historicalSummary(id)
    })

    await useTabStore.getState().restoreTabs()

    expect(sessionsApi.getSummary).toHaveBeenCalledTimes(ids.length)
    expect(maximumActiveRequests).toBe(1)
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(ids)
    expect(sessionsApi.list).toHaveBeenCalledExactlyOnceWith({ limit: 200 }, { signal: expect.any(AbortSignal) })
  })

  it.each(['2026-08-01T00:00:00.000Z', '2026-08-02T00:00:00.000Z'])(
    'keeps recent metadata refreshed while restoring historical tabs (%s)',
    async (refreshedAt) => {
      const historical = historicalSummary()
      const savedRecent = {
        ...historicalSummary('recent-session'),
        modifiedAt: '2026-08-01T00:00:00.000Z',
        title: 'Before refresh',
        runtimeProviderId: 'provider-before',
        runtimeModelId: 'model-before',
      }
      const freshRecent = {
        ...savedRecent,
        modifiedAt: refreshedAt,
        title: 'After refresh',
        permissionMode: 'acceptEdits',
        runtimeProviderId: 'provider-after',
        runtimeModelId: 'model-after',
      }
      localStorage.setItem('agentmates-open-tabs', JSON.stringify({
        openTabs: [
          { sessionId: savedRecent.id, title: savedRecent.title, type: 'session' },
          { sessionId: historical.id, title: historical.title, type: 'session' },
        ],
        activeTabId: savedRecent.id,
      }))
      vi.mocked(sessionsApi.list)
        .mockResolvedValueOnce({ sessions: [savedRecent], total: 5000 })
        .mockResolvedValueOnce({ sessions: [freshRecent], total: 5000 })
      let resolveSummary!: (session: typeof historical) => void
      vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(new Promise((resolve) => {
        resolveSummary = resolve
      }))

      const restoring = useTabStore.getState().restoreTabs()
      await vi.waitFor(() => expect(sessionsApi.getSummary).toHaveBeenCalledOnce())
      await useSessionStore.getState().fetchSessions()
      resolveSummary(historical)
      await restoring

      expect(sessionsApi.list).toHaveBeenNthCalledWith(1, { limit: 200 }, { signal: expect.any(AbortSignal) })
      expect(sessionsApi.list).toHaveBeenNthCalledWith(2, { view: 'sidebar', perProjectLimit: 6 })
      expect(useSessionStore.getState().sessions.find((session) => session.id === freshRecent.id))
        .toEqual(freshRecent)
      expect(useSessionRuntimeStore.getState().selections[freshRecent.id]).toEqual({
        providerId: freshRecent.runtimeProviderId,
        modelId: freshRecent.runtimeModelId,
        effortLevel: freshRecent.effortLevel,
      })
      expect(useTabStore.getState().tabs.find((tab) => tab.sessionId === freshRecent.id)?.title)
        .toBe(freshRecent.title)
    },
  )

  it('hydrates restored tabs with authoritative transcript runtime metadata', async () => {
    useSessionRuntimeStore.setState({ selections: { 'session-1': {
      providerId: null,
      modelId: 'gpt-5.4',
      effortLevel: 'max',
    } } })
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [{ sessionId: 'session-1', title: 'Runtime session', type: 'session' }],
      activeTabId: 'session-1',
    }))
    vi.mocked(sessionsApi.list).mockResolvedValue({
      sessions: [{
        id: 'session-1',
        title: 'Runtime session',
        runtimeProviderId: 'provider-latest',
        runtimeModelId: 'anthropic/claude-opus-4.7',
        effortLevel: 'max',
      }],
      total: 1,
    } as never)

    await useTabStore.getState().restoreTabs()

    expect(useSessionRuntimeStore.getState().selections['session-1']).toEqual({
      providerId: 'provider-latest',
      modelId: 'anthropic/claude-opus-4.7',
      effortLevel: 'max',
    })
  })

  it('canonicalizes mismatched persisted special tab ids and types during restore', async () => {
    localStorage.setItem('agentmates-open-tabs', JSON.stringify({
      openTabs: [
        { sessionId: SETTINGS_TAB_ID, title: 'Settings', type: 'market' },
        { sessionId: MARKET_TAB_ID, title: 'Market', type: 'settings' },
      ],
      activeTabId: SETTINGS_TAB_ID,
    }))

    await useTabStore.getState().restoreTabs()

    expect(useTabStore.getState().tabs).toEqual([
      {
        sessionId: SETTINGS_TAB_ID,
        title: 'Settings',
        type: 'settings',
        status: 'idle',
      },
      {
        sessionId: MARKET_TAB_ID,
        title: 'Market',
        type: 'market',
        status: 'idle',
      },
    ])
    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
  })
})

it('maps both legacy market entry points to one canonical tab', () => {
  useTabStore.setState({ tabs: [], activeTabId: null })
  useTabStore.getState().openTab(MARKET_TAB_ID, 'Skills', 'market')
  useTabStore.getState().openTab(CONNECTORS_TAB_ID, 'Extensions', 'connectors')
  expect(useTabStore.getState().tabs).toHaveLength(1)
  expect(useTabStore.getState().tabs[0]).toMatchObject({ sessionId: MARKET_TAB_ID, type: 'market' })
  expect(useTabStore.getState().activeTabId).toBe(MARKET_TAB_ID)
})

it('restores duplicate legacy markets as one tab and retains their active selection', async () => {
  useTabStore.setState({ tabs: [], activeTabId: null })
  vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [] } as never)
  localStorage.setItem('agentmates-open-tabs', JSON.stringify({ openTabs: [
    { sessionId: SETTINGS_TAB_ID, title: 'Settings', type: 'settings' },
    { sessionId: MARKET_TAB_ID, title: 'Skills', type: 'market' },
    { sessionId: CONNECTORS_TAB_ID, title: 'Connectors', type: 'connectors' },
  ], activeTabId: CONNECTORS_TAB_ID }))
  await useTabStore.getState().restoreTabs()
  expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual([SETTINGS_TAB_ID, MARKET_TAB_ID])
  expect(useTabStore.getState().activeTabId).toBe(MARKET_TAB_ID)
})
