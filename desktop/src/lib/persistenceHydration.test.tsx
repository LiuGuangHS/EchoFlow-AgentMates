import React from 'react'
import ReactDOM, { type Root } from 'react-dom/client'
import { DESKTOP_PERSISTENCE_VERSION_KEY } from './legacyPreferenceMigration'
import { act, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CURRENT_DESKTOP_PERSISTENCE, INTERMEDIATE_DESKTOP_STORAGE_KEYS, LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'

const mocks = vi.hoisted(() => ({
  renderedEditors: [] as (string | null)[],
  list: vi.fn(),
  listForPath: vi.fn(),
  open: vi.fn(),
}))

vi.mock('../api/openTargets', () => ({ openTargetsApi: mocks }))
vi.mock('../api/sessions', () => ({
  sessionsApi: { list: async () => ({ sessions: [{ id: 'older' }, { id: 'previous' }] }) },
}))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('../theme/globals.css', () => ({}))
vi.mock('./workspace/persistenceBridge', () => ({ initWorkspacePersistence: vi.fn() }))
vi.mock('../stores/chatAppearanceStore', () => ({ initializeChatAppearance: vi.fn() }))
vi.mock('./touchH5', () => ({ initializeTouchH5: vi.fn() }))
vi.mock('./appZoom', async (importOriginal) => ({
  ...await importOriginal<typeof import('./appZoom')>(),
  initializeAppZoom: vi.fn().mockResolvedValue(1),
}))
vi.mock('../i18n/locale', async (importOriginal) => ({
  ...await importOriginal<typeof import('../i18n/locale')>(),
  initializeLocale: vi.fn().mockResolvedValue('en'),
}))
vi.mock('../lib/diagnosticsCapture', () => ({ installClientDiagnosticsCapture: vi.fn() }))
vi.mock('../stores/uiStore', () => ({ initializeTheme: vi.fn(), useUIStore: { getState: () => ({}) } }))
vi.mock('../components/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

async function editorApp() {
  const { useOpenTargetStore } = await import('../stores/openTargetStore')
  return {
    App: () => {
      const editor = useOpenTargetStore((state) => state.editorTargetId)
      mocks.renderedEditors.push(editor)
      return <output aria-label="preferred editor">{editor ?? 'automatic'}</output>
    },
  }
}

let root: Root | undefined

afterEach(async () => {
  vi.unstubAllGlobals()
  if (root) {
    await act(async () => root?.unmount())
    root = undefined
    mocks.renderedEditors.length = 0
    vi.doUnmock('../App')
    vi.resetModules()
  }
  document.body.innerHTML = ''
  localStorage.clear()
  delete window.__AGENTMATES_BOOTSTRAPPED__
  delete window.__AGENTMATES_SHOW_STARTUP_ERROR__
  vi.restoreAllMocks()
})

async function bootDesktop() {
  // Bind the renderer to this launch's store after vi.resetModules().
  vi.doMock('../App', editorApp)
  document.body.innerHTML = '<div id="root"></div>'
  const createRoot = ReactDOM.createRoot
  vi.spyOn(ReactDOM, 'createRoot').mockImplementation((...args) => {
    root = createRoot(...args)
    return root
  })

  const main = await act(async () => {
    const entry = await import('../main')
    await vi.dynamicImportSettled()
    return entry
  })
  expect(window.__AGENTMATES_BOOTSTRAPPED__).toBe(true)
  return main
}

it('shows the migrated editor on the first render even when its store was imported before main', async () => {
  localStorage.clear()
  localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '9')
  localStorage.setItem('agentmates-open-target-preferences', '{"version":1,"editorTargetId":"sublime"}')
  const fetch = vi.fn().mockRejectedValue(new Error('network is forbidden'))
  vi.stubGlobal('fetch', fetch)

  // Static imports may hydrate this store before main runs its migration body.
  const { readOpenTargetPreferences } = await import('../stores/openTargetStore')
  await bootDesktop()

  // A copied key alone is insufficient: the already-loaded store must refresh.
  expect(readOpenTargetPreferences().editorTargetId).toBe('sublime')
  expect((await screen.findByLabelText('preferred editor')).textContent).toBe('sublime')
  expect(mocks.renderedEditors.length).toBeGreaterThan(0)
  expect(new Set(mocks.renderedEditors)).toEqual(new Set(['sublime']))
  expect(fetch).not.toHaveBeenCalled()
  expect(mocks.list).not.toHaveBeenCalled()
  expect(mocks.open).not.toHaveBeenCalled()
})

describe('primary-window gate', () => {
  it('only the main window owns the workspace document', async () => {
    const { isPrimaryWorkspaceWindow } = await bootDesktop()

    expect(isPrimaryWorkspaceWindow('')).toBe(true)
    // The pet window shares this origin and loads the same entry. The
    // document is written whole, so a second writer would overwrite the main
    // window's state with whatever it hydrated when it opened.
    expect(isPrimaryWorkspaceWindow('?petWindow=1')).toBe(false)
  })
})

it.each([
  [LEGACY_STORAGE_KEY_MAP.persistenceVersion, '10'],
  [DESKTOP_PERSISTENCE_VERSION_KEY, 'broken'],
])('keeps an unsupported desktop schema in %s read-only through startup and edits', async (key, version) => {
  vi.resetModules()
  localStorage.setItem(key, version)
  localStorage.setItem('agentmates-open-tabs', '{ "openTabs": [] }')
  localStorage.setItem('agentmates-session-runtime', '{"previous":{"providerId":"grok-official","modelId":"grok-build","extra":42}}')
  localStorage.setItem('agentmates-tab-behavior', '{"version":1,"sessionTabLimit":8,"extra":true}')
  const write = vi.spyOn(Storage.prototype, 'setItem')
  const remove = vi.spyOn(Storage.prototype, 'removeItem')

  const { useSessionRuntimeStore } = await import('../stores/sessionRuntimeStore')
  const { runDesktopPersistenceMigrations } = await import('./persistenceMigrations')
  const report = runDesktopPersistenceMigrations()
  const { useTabStore } = await import('../stores/tabStore')
  const { useTabBehaviorStore } = await import('../stores/tabBehaviorStore')
  await useTabStore.getState().restoreTabs()
  useTabStore.getState().openTab('new', 'New')
  useSessionRuntimeStore.getState().setSelection('previous', { providerId: null, modelId: 'new' })
  useTabBehaviorStore.getState().setBehavior({ restoreOnLaunch: false })

  expect(report.status).toBe('unsupported')
  expect(useTabBehaviorStore.getState().saveFailed).toBe(true)
  expect(remove).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
})

it('retains reading preferences and editor extensions on edits following a failed copy', async () => {
  vi.resetModules()
  const { useOpenTargetStore, initializeOpenTargetPreferences } = await import('../stores/openTargetStore')
  const { readChatAppearance, persistChatAppearance, CHAT_APPEARANCE_STORAGE_KEY } = await import('./chatAppearance')
  const { runDesktopPersistenceMigrations } = await import('./persistenceMigrations')
  const editorKey = 'agentmates-open-target-preferences'
  const editor = { version: 1, editorTargetId: 'sublime', extra: 42 }
  const chat = { version: 1, font: 'serif', fontSize: 18, width: 'wide', extra: 43 }
  localStorage.setItem(LEGACY_STORAGE_KEY_MAP.openTargetPreferences, JSON.stringify(editor))
  localStorage.setItem(LEGACY_STORAGE_KEY_MAP.chatAppearance, JSON.stringify(chat))
  const report = runDesktopPersistenceMigrations({
    getItem: localStorage.getItem.bind(localStorage),
    removeItem: localStorage.removeItem.bind(localStorage),
    setItem(key, value) {
      if (key === editorKey || key === CHAT_APPEARANCE_STORAGE_KEY) throw new Error('quota')
      localStorage.setItem(key, value)
    },
  })
  expect(report.failedKeys).toEqual(expect.arrayContaining([editorKey, CHAT_APPEARANCE_STORAGE_KEY]))
  initializeOpenTargetPreferences()
  expect.soft(useOpenTargetStore.getState().editorTargetId).toBe('sublime')
  expect.soft(readChatAppearance()).toEqual({ font: 'serif', fontSize: 18, width: 'wide' })
  useOpenTargetStore.getState().setEditorTargetId('vscode')
  persistChatAppearance({ ...readChatAppearance(), fontSize: 20 })
  expect(runDesktopPersistenceMigrations().status).toBe('completed')
  expect.soft(JSON.parse(localStorage.getItem(editorKey)!)).toEqual({ ...editor, editorTargetId: 'vscode' })
  expect(JSON.parse(localStorage.getItem(CHAT_APPEARANCE_STORAGE_KEY)!)).toEqual({ ...chat, fontSize: 20 })
})

it('uses the old zoom after a failed copy without overriding a later clear', async () => {
  const { readStoredAppZoomLevel, APP_ZOOM_STORAGE_KEY } = await import('./appZoom')
  const { runDesktopPersistenceMigrations } = await import('./persistenceMigrations')
  localStorage.setItem(LEGACY_STORAGE_KEY_MAP.appZoom, '1.25')
  const report = runDesktopPersistenceMigrations({
    getItem: localStorage.getItem.bind(localStorage),
    removeItem: localStorage.removeItem.bind(localStorage),
    setItem(key, value) {
      if (key === APP_ZOOM_STORAGE_KEY) throw new Error('quota')
      localStorage.setItem(key, value)
    },
  })
  expect(report.failedKeys).toContain(APP_ZOOM_STORAGE_KEY)
  expect(readStoredAppZoomLevel()).toBe(1.25)
  expect(localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBeNull()
  runDesktopPersistenceMigrations()
  localStorage.removeItem(APP_ZOOM_STORAGE_KEY)
  expect(readStoredAppZoomLevel()).toBe(1)
})

it.each(['pending', 'unknown'])('blocks preference edits when the copy marker is %s', async marker => {
  vi.resetModules()
  const { useOpenTargetStore } = await import('../stores/openTargetStore')
  const { persistChatAppearance, DEFAULT_CHAT_APPEARANCE, CHAT_APPEARANCE_STORAGE_KEY } = await import('./chatAppearance')
  const { applyAppZoomLevel, APP_ZOOM_STORAGE_KEY } = await import('./appZoom')
  const keys = ['agentmates-open-target-preferences', CHAT_APPEARANCE_STORAGE_KEY, APP_ZOOM_STORAGE_KEY]
  for (const key of keys) localStorage.setItem(CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + key, marker)
  useOpenTargetStore.getState().setEditorTargetId('sublime')
  persistChatAppearance(DEFAULT_CHAT_APPEARANCE)
  vi.stubGlobal('document', document.implementation.createHTMLDocument())
  await applyAppZoomLevel(1.25)
  expect(keys.map(key => localStorage.getItem(key))).toEqual([null, null, null])
})

it('protects editor, zoom and chat preferences when the global version advances after startup', async () => {
  vi.resetModules()
  const { useOpenTargetStore } = await import('../stores/openTargetStore')
  const { persistChatAppearance, DEFAULT_CHAT_APPEARANCE } = await import('./chatAppearance')
  const { applyAppZoomLevel } = await import('./appZoom')
  const { runDesktopPersistenceMigrations } = await import('./persistenceMigrations')
  runDesktopPersistenceMigrations()
  localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '10')
  const write = vi.spyOn(Storage.prototype, 'setItem')
  useOpenTargetStore.getState().setEditorTargetId('sublime')
  persistChatAppearance({ ...DEFAULT_CHAT_APPEARANCE, fontSize: 18 })
  vi.stubGlobal('document', document.implementation.createHTMLDocument())
  await applyAppZoomLevel(1.25)
  expect(write).not.toHaveBeenCalled()
})

it('restores the v0.7.7 active session and its model on both launches', async () => {
  localStorage.setItem(LEGACY_STORAGE_KEY_MAP.persistenceVersion, '9')
  for (const [keys, id] of [[INTERMEDIATE_DESKTOP_STORAGE_KEYS, 'older'], [LEGACY_STORAGE_KEY_MAP, 'previous']] as const) {
    localStorage.setItem(keys.openTabs, JSON.stringify({ openTabs: [{ sessionId: id, title: id }], activeTabId: id }))
    localStorage.setItem(keys.sessionRuntime, JSON.stringify({ [id]: { providerId: null, modelId: id } }))
  }
  const fetch = vi.fn().mockRejectedValue(new Error('network is forbidden'))
  vi.stubGlobal('fetch', fetch)
  for (const launch of [1, 2]) {
    vi.resetModules()
    const { runDesktopPersistenceMigrations } = await import('./persistenceMigrations')
    await vi.importActual('./workspace/persistenceBridge')
    runDesktopPersistenceMigrations()
    const { useTabStore } = await import('../stores/tabStore')
    const { useSessionRuntimeStore } = await import('../stores/sessionRuntimeStore')
    await useTabStore.getState().restoreTabs()
    expect(useTabStore.getState(), `launch ${launch}`).toMatchObject({
      tabs: [{ sessionId: 'previous' }], activeTabId: 'previous',
    })
    expect(useSessionRuntimeStore.getState().selections).toEqual({ previous: { providerId: null, modelId: 'previous' } })
  }
  expect(fetch).not.toHaveBeenCalled()
})
