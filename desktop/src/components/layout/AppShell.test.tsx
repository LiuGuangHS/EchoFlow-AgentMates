import { useEffect } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as apiClient from '@/api/client'
import { providersApi } from '@/api/providers'
import type { LiveActivityMap } from '../mobile/useLiveSessionActivity'
import { endConnection } from '@/api/connectionLifetime'
import { useUIStore } from '../../stores/uiStore'
import { useExpertiseStore } from '../../stores/expertiseStore'
import { useSessionCliRuntimeStore } from '../../stores/sessionCliRuntimeStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'
import {
  hydrateProjectDisplayNames,
  resolveProjectDisplayName,
} from '../../stores/projectDisplayNameStore'

const mocks = vi.hoisted(() => ({
  workspace: null as null | {
    name: string
    startup: ReturnType<typeof vi.fn>
    navigate: ReturnType<typeof vi.fn>
    setBackEnabled: ReturnType<typeof vi.fn>
    onNativeMenuNavigate: ReturnType<typeof vi.fn>
    onNativeTarget: ReturnType<typeof vi.fn>
    onSessionInvalidated: ReturnType<typeof vi.fn>
    getProjectDraft?: ReturnType<typeof vi.fn>
  },
  initializeDesktopServerUrl: vi.fn(),
  isTauriRuntime: false,
  loopback: true,
  layout: 'desktop' as 'desktop' | 'phone' | 'tablet',
  mobileHandoff: 'unavailable' as 'checking' | 'leaving' | 'unavailable',
  mobileHandoffReady: [] as boolean[],
  mobileHandoffEligible: [] as boolean[],
  fetchAll: vi.fn(),
  restoreTabs: vi.fn(),
  noteDraftInput: vi.fn(),
  connectToSession: vi.fn(),
  getLiveStatus: vi.fn(),
  chatSessions: {} as Record<string, { connectionState: string; chatState: string }>,
  setActiveTab: vi.fn(),
  openTab: vi.fn(),
  getDesktopUiPreferences: vi.fn(),
  updatePetPreferences: vi.fn(),
  tabState: {
    activeTabId: null as string | null,
    tabs: [] as Array<{ sessionId: string; title: string; type: string; status: string }>,
  },
}))

vi.mock('../../api/sessions', () => ({ sessionsApi: { getLiveStatus: mocks.getLiveStatus } }))

vi.mock('../../lib/phoneWorkspace', async importOriginal => ({
  ...await importOriginal<typeof import('../../lib/phoneWorkspace')>(),
  getPhoneWorkspace: () => mocks.workspace,
  isPhoneWorkspaceMode: () => !!mocks.workspace,
}))

vi.mock('../../api/desktopUiPreferences', () => ({
  desktopUiPreferencesApi: {
    getPreferences: mocks.getDesktopUiPreferences,
    updatePetPreferences: mocks.updatePetPreferences,
  },
}))

vi.mock('../../lib/desktopRuntime', () => ({
  initializeDesktopServerUrl: mocks.initializeDesktopServerUrl,
  isTauriRuntime: () => mocks.isTauriRuntime,
  isDesktopRuntime: () => mocks.isTauriRuntime,
  isLoopbackServerUrl: () => mocks.loopback,
  isH5ConnectionRequiredError: (error: unknown) =>
    error instanceof Error && error.name === 'H5ConnectionRequiredError',
  readStoredH5Connection: () => ({ serverUrl: null, token: null }),
}))

vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: Object.assign(
    (selector: (state: { fetchAll: typeof mocks.fetchAll }) => unknown) => selector({ fetchAll: mocks.fetchAll }),
    { setState: vi.fn() },
  ),
}))

vi.mock('../mobile/mobileShellLayout', () => ({
  useMobileShellLayout: () => mocks.layout,
}))

// The probe and redirect have their own suite; here only what the shell shows
// while it runs, and when it is allowed to start.
vi.mock('../mobile/mobileH5Handoff', () => ({
  phoneAppCanAuthenticate: () => true,
  useMobileH5Handoff: ({ ready, eligible }: { ready: boolean; eligible: () => boolean }) => {
    mocks.mobileHandoffReady.push(ready)
    if (ready) mocks.mobileHandoffEligible.push(eligible())
    return mocks.mobileHandoff
  },
}))

// The phone and tablet frame has its own suite against real stores; here only
// the hand-off is checked: which layout it is given and whether the desktop UI
// preferences request reaches it, since no Sidebar mounts to consume it.
vi.mock('../mobile/MobileShell', () => ({
  MobileShell: ({ layout, preferencesRequest }: { layout: string; preferencesRequest: Promise<unknown> | null }) => (
    <div data-testid="mobile-shell-stub" data-layout={layout} data-has-preferences={preferencesRequest ? 'yes' : 'no'} />
  ),
}))

vi.mock('../../stores/tabStore', async importOriginal => {
  const useTabStore = (selector: (state: {
    tabs: typeof mocks.tabState.tabs
    activeTabId: string | null
    setActiveTab: typeof mocks.setActiveTab
  }) => unknown) => selector({
    tabs: mocks.tabState.tabs,
    activeTabId: mocks.tabState.activeTabId,
    setActiveTab: mocks.setActiveTab,
  })
  useTabStore.subscribe = vi.fn(() => vi.fn())
  useTabStore.getState = () => ({
    restoreTabs: mocks.restoreTabs,
    closedSessionTabs: [],
    noteDraftInput: mocks.noteDraftInput,
    activeTabId: mocks.tabState.activeTabId,
    tabs: mocks.tabState.tabs,
    openTab: mocks.openTab,
    setActiveTab: mocks.setActiveTab,
  })
  useTabStore.setState = (next: { activeTabId?: string | null }) => {
    if ('activeTabId' in next) mocks.tabState.activeTabId = next.activeTabId ?? null
  }
  return {
    ...await importOriginal<typeof import('../../stores/tabStore')>(),
    useTabStore,
  }
})

vi.mock('../../stores/chatStore', () => ({
  useChatStore: Object.assign((select: (state: { sessions: typeof mocks.chatSessions }) => unknown) =>
    select({ sessions: mocks.chatSessions }), {
    getState: () => ({
      connectToSession: mocks.connectToSession,
    }),
  }),
  listPendingPermissions: () => [],
}))

vi.mock('../../hooks/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: vi.fn(),
}))

vi.mock('../../i18n', () => {
  const translate = (key: string) => key === 'settings.title' ? 'Settings' : key
  return { useTranslation: () => translate }
})

vi.mock('./Sidebar', () => ({
  Sidebar: ({
    liveActivity,
    desktopUiPreferencesRequest,
    onDesktopUiPreferencesConsumed,
  }: {
    liveActivity?: LiveActivityMap
    desktopUiPreferencesRequest?: Promise<unknown> | null
    onDesktopUiPreferencesConsumed?: (request: Promise<unknown>) => void
  }) => {
    useEffect(() => {
      if (!desktopUiPreferencesRequest) return
      let cancelled = false
      void desktopUiPreferencesRequest
        .finally(() => {
          if (!cancelled) onDesktopUiPreferencesConsumed?.(desktopUiPreferencesRequest)
        })
        .catch(() => undefined)
      return () => {
        cancelled = true
      }
    }, [desktopUiPreferencesRequest, onDesktopUiPreferencesConsumed])
    return <aside data-activity={JSON.stringify([...(liveActivity ?? [])])}>sidebar loaded</aside>
  },
}))

vi.mock('./ContentRouter', () => ({
  ContentRouter: () => <section>content loaded</section>,
}))

vi.mock('./TabBar', () => ({
  TabBar: ({ liveActivity }: { liveActivity?: LiveActivityMap }) =>
    <nav data-activity={JSON.stringify([...(liveActivity ?? [])])}>tabs loaded</nav>,
}))

vi.mock('./H5ConnectionView', () => ({
  H5ConnectionView: ({ error, onConnected }: { error?: string | null; onConnected: () => void }) => (
    <div>
      <div>h5 connection view</div>
      <div>{error}</div>
      <button type="button" onClick={onConnected}>retry h5 bootstrap</button>
    </div>
  ),
}))

vi.mock('@/components/layout/Toast', () => ({
  ToastContainer: () => null,
}))

vi.mock('@/components/layout/UpdateChecker', () => ({
  UpdateChecker: () => <div>updates loaded</div>,
}))

import { AppShell } from './AppShell'

describe('AppShell boot flow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    act(() => {
      hydrateProjectDisplayNames({}, Number.MAX_SAFE_INTEGER)
    })
    mocks.isTauriRuntime = false
    mocks.loopback = true
    mocks.workspace = null
    mocks.layout = 'desktop'
    mocks.mobileHandoff = 'unavailable'
    mocks.mobileHandoffReady = []
    mocks.mobileHandoffEligible = []
    mocks.initializeDesktopServerUrl.mockResolvedValue('http://127.0.0.1:3456')
    mocks.fetchAll.mockResolvedValue(undefined)
    mocks.getLiveStatus.mockReset().mockResolvedValue({ sessions: [] })
    mocks.chatSessions = {}
    mocks.restoreTabs.mockResolvedValue(undefined)
    mocks.getDesktopUiPreferences.mockResolvedValue({
      exists: true,
      preferences: {
        schemaVersion: 3,
        sidebar: {},
        profile: {},
        projectDisplayNames: {},
        pet: {
          enabled: false,
          selectedPetId: 'dada-code',
          size: 144,
          collapsed: false,
          motionEnabled: true,
          lastSessionId: null,
        },
      },
    })
    mocks.updatePetPreferences.mockResolvedValue({
      ok: true,
      preferences: {
        schemaVersion: 3,
        sidebar: {},
        profile: {},
        projectDisplayNames: {},
        pet: {
          enabled: false,
          selectedPetId: 'dada-code',
          size: 144,
          collapsed: false,
          motionEnabled: true,
          lastSessionId: null,
        },
      },
    })
    mocks.openTab.mockReset()
    mocks.setActiveTab.mockImplementation((sessionId: string) => {
      mocks.tabState.activeTabId = sessionId
    })
    mocks.tabState.activeTabId = null
    mocks.tabState.tabs = []
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true)
    useTrajectoryViewStore.setState(useTrajectoryViewStore.getInitialState(), true)
    useSessionStore.setState({ sessions: [], teamReviews: [], activeSessionId: null, isLoading: false, error: null })
    useUIStore.setState({ sidebarOpen: true, newSessionDraft: null })
    Reflect.deleteProperty(window, 'desktopHost')
    window.history.pushState({}, '', '/')
  })

  it('hydrates expertise from the shared preferences request and respects the default runtime', async () => {
    mocks.isTauriRuntime = true
    const expertise = { revision: 2, defaults: ['coding'], projects: {}, presets: [] }
    mocks.getDesktopUiPreferences.mockResolvedValueOnce({ preferences: { expertise, pet: { enabled: false } } })
    window.desktopHost = {
      isDesktop: true,
      runtime: { getClaudeCode: async () => ({ defaultRuntimeId: 'installed' }) },
      window: { onNativeMenuNavigate: async () => vi.fn() },
    } as any
    const { unmount } = render(<AppShell />)
    await screen.findByText('sidebar loaded')
    expect(mocks.getDesktopUiPreferences).toHaveBeenCalledOnce()
    expect(useExpertiseStore.getState().preferences).toEqual(expertise)
    expect(useSessionCliRuntimeStore.getState().defaultRuntime).toBe('installed')
    unmount()
    expect(useExpertiseStore.getState().status).toBe('disabled')
    expect(useSessionCliRuntimeStore.getState().defaultRuntime).toBeUndefined()
  })

  it('drops local expertise on disconnect and reloads defaults only on a local reconnect', async () => {
    const expertise = { revision: 2, defaults: ['research'], projects: {}, presets: [] }
    mocks.getDesktopUiPreferences.mockResolvedValueOnce({ preferences: { expertise, pet: { enabled: false } } })
    render(<AppShell />)
    await screen.findByText('sidebar loaded')
    expect(useExpertiseStore.getState().preferences).toEqual(expertise)
    mocks.loopback = false
    act(() => endConnection())
    expect(useExpertiseStore.getState().status).toBe('disabled')
    expect(useExpertiseStore.getState().preferences).toBeUndefined()
    expect(mocks.getDesktopUiPreferences).toHaveBeenCalledOnce()
    mocks.loopback = true
    const next = { ...expertise, defaults: ['writing'] }
    mocks.getDesktopUiPreferences.mockResolvedValueOnce({ preferences: { expertise: next, pet: { enabled: false } } })
    await act(async () => endConnection())
    expect(useExpertiseStore.getState().preferences).toEqual(next)
  })

  it('excludes expertise on a remote connection even in a desktop window', async () => {
    mocks.isTauriRuntime = true
    mocks.loopback = false
    const expertise = { revision: 2, defaults: ['coding'], projects: {}, presets: [] }
    mocks.getDesktopUiPreferences.mockResolvedValueOnce({ preferences: { expertise, pet: { enabled: false } } })
    render(<AppShell />)
    await screen.findByText('sidebar loaded')
    expect(useExpertiseStore.getState().status).toBe('disabled')
  })

  it('renders the desktop chrome after server and settings bootstrap', async () => {
    render(<AppShell />)

    expect(screen.getByText('app.launching')).toBeInTheDocument()

    expect(await screen.findByText('sidebar loaded')).toBeInTheDocument()
    expect(screen.getByText('tabs loaded')).toBeInTheDocument()
    expect(screen.getByText('content loaded')).toBeInTheDocument()
    expect(screen.getByText('updates loaded')).toBeInTheDocument()
    expect(mocks.getLiveStatus).not.toHaveBeenCalled()

    const content = screen.getByText('content loaded')
    content.setAttribute('data-composer-editor', 'true')
    fireEvent.input(content)
    expect(mocks.noteDraftInput).not.toHaveBeenCalled()
  })

  it('shows a paired phone handoff only after restoring desktop tabs and waits for a click', async ({ onTestFinished }) => {
    mocks.isTauriRuntime = true
    let restored!: () => void
    mocks.restoreTabs.mockImplementationOnce(() => new Promise<void>(resolve => { restored = resolve }))
    const auth = vi.spyOn(apiClient, 'getAuthToken').mockReturnValue('fixture-desktop')
    const pending = {
      id: crypto.randomUUID(), hostId: crypto.randomUUID(), sessionId: crypto.randomUUID(),
      target: { kind: 'session' }, expiresAt: Date.now() + 60_000,
    }
    const handoffRequests: string[] = []
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      const path = new URL(url).pathname
      if (path === '/api/scheduled-tasks') return Response.json({ tasks: [] })
      handoffRequests.push(options.method + ' ' + path)
      return Response.json({ pending })
    })
    onTestFinished(() => {
      auth.mockRestore()
      vi.unstubAllGlobals()
    })
    render(<AppShell />)
    await waitFor(() => expect(mocks.restoreTabs).toHaveBeenCalled())
    expect(handoffRequests).toEqual([])
    await act(async () => restored())
    expect(await screen.findByRole('button', { name: 'workspace.handoff.open' })).toBeVisible()
    expect(handoffRequests).toEqual(['GET /api/workspace-handoff/inbox'])
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.connectToSession).not.toHaveBeenCalled()
  })

  function phoneWorkspace() {
    mocks.layout = 'phone'
    mocks.workspace = {
      name: 'Studio', navigate: vi.fn(), startup: vi.fn(), setBackEnabled: vi.fn(),
      onNativeTarget: vi.fn(() => vi.fn()), onNativeMenuNavigate: vi.fn(() => vi.fn()),
      onSessionInvalidated: vi.fn(() => vi.fn()),
    }
    return mocks.workspace
  }

  it.each(['cancelled', 'hidden'])('leaves the draft active when a %s empty chat arrives during restoration', async mode => {
    const workspace = phoneWorkspace()
    let finish!: () => void
    mocks.restoreTabs.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    const placeholder = {
      id: 'empty', title: 'New Session', messageCount: 0, createdAt: '', modifiedAt: '',
      projectPath: '/repo', workDir: '/repo', workDirExists: true,
    }
    render(<AppShell />)
    await screen.findByText('content loaded')
    if (mode === 'hidden') {
      mocks.tabState.tabs = [{ type: 'session', sessionId: placeholder.id, title: placeholder.title, status: 'idle' }]
    }
    // Creation temporarily sets the project context. The composer returns it
    // to the draft, then the empty row arrives again on the next refresh.
    act(() => useSessionStore.setState({ activeSessionId: placeholder.id, sessions: [placeholder] }))
    act(() => useSessionStore.getState().setActiveSession(null))
    await act(async () => {
      useSessionStore.setState({ sessions: [{ ...placeholder }] })
      finish()
    })
    await waitFor(() => expect(workspace.startup).toHaveBeenCalledWith('ready'))
    expect(useSessionStore.getState().activeSessionId).toBeNull()
    expect(mocks.tabState.activeTabId).toBeNull()
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.setActiveTab).not.toHaveBeenCalled()
    expect(mocks.connectToSession).not.toHaveBeenCalled()
  })

  it('marks the phone drawer for an unopened team review without opening or selecting it', async () => {
    phoneWorkspace()
    const lead = {
      id: 'lead', title: 'Team lead', projectPath: '/repo', workDir: '/repo', workDirExists: true,
      createdAt: '', modifiedAt: '', messageCount: 1,
    }
    useSessionStore.setState({
      sessions: [lead], teamReviews: [{ sessionId: lead.id, planId: 'p', incarnationId: 'i', revision: 3 }],
    })
    const { rerender } = render(<AppShell />)
    const button = await screen.findByRole('button', { name: 'sidebar.expand' })
    expect(button.parentElement).toContainElement(screen.getByTestId('mobile-attention-dot'))
    expect(mocks.getLiveStatus).toHaveBeenCalledOnce()
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.connectToSession).not.toHaveBeenCalled()
    mocks.tabState.tabs = [{ type: 'session', sessionId: lead.id, title: lead.title, status: 'idle' }]
    mocks.tabState.activeTabId = lead.id
    rerender(<AppShell />)
    expect(screen.queryByTestId('mobile-attention-dot')).toBeNull()
  })

  it('marks an unopened tool approval on the phone drawer and drops it on answer or a device change', async () => {
    phoneWorkspace()
    const row = {
      id: 'same', title: 'Other chat', projectPath: '/repo', workDir: '/repo', workDirExists: true,
      createdAt: '', modifiedAt: '', messageCount: 1,
    }
    useSessionStore.setState({ sessions: [row] })
    mocks.getLiveStatus.mockResolvedValue({ sessions: [{ id: row.id, activityState: 'waiting' }] })
    const { rerender } = render(<AppShell />)
    const button = await screen.findByRole('button', { name: 'sidebar.expand' })
    expect(button.parentElement).toContainElement(await screen.findByTestId('mobile-attention-dot'))
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.connectToSession).not.toHaveBeenCalled()
    mocks.chatSessions[row.id] = { connectionState: 'connected', chatState: 'idle' }
    rerender(<AppShell />)
    expect(screen.queryByTestId('mobile-attention-dot')).toBeNull()
    act(() => {
      endConnection()
      mocks.chatSessions = {}
      useSessionStore.setState({ sessions: [{ ...row, title: 'Another device' }] })
    })
    expect(screen.queryByTestId('mobile-attention-dot')).toBeNull()
    expect(mocks.getLiveStatus).toHaveBeenCalledOnce()
  })

  it('shares a phone live-status poll across the drawer and tabs and yields to connected chats', async () => {
    phoneWorkspace()
    mocks.tabState.tabs = [{ type: 'session', sessionId: 'other', title: 'Other', status: 'idle' }]
    mocks.chatSessions = { answered: { connectionState: 'connected', chatState: 'idle' } }
    mocks.getLiveStatus.mockResolvedValue({ sessions: [
      { id: 'other', activityState: 'waiting' },
      { id: 'answered', activityState: 'waiting' },
      { id: 'unopened', activityState: 'running' },
    ] })
    const { rerender, unmount } = render(<AppShell />)
    const expected = JSON.stringify([['other', 'waiting'], ['unopened', 'running']])
    await waitFor(() => expect(screen.getByText('tabs loaded')).toHaveAttribute('data-activity', expected))
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.expand' }))
    expect(screen.getByText('sidebar loaded')).toHaveAttribute('data-activity', expected)
    expect(mocks.getLiveStatus).toHaveBeenCalledOnce()
    mocks.chatSessions.other = { connectionState: 'connected', chatState: 'idle' }
    rerender(<AppShell />)
    for (const label of ['sidebar loaded', 'tabs loaded']) {
      expect(screen.getByText(label)).toHaveAttribute('data-activity', JSON.stringify([['unopened', 'running']]))
    }
    expect(mocks.getLiveStatus).toHaveBeenCalledOnce()
    expect(mocks.connectToSession).not.toHaveBeenCalled()
    unmount()
    expect(mocks.getLiveStatus.mock.calls[0]![0]?.aborted).toBe(true)
  })

  it.each(['此手机', 'Studio'])('uses the desktop sidebar, tabs and draft router inside the Android workspace on %s', async name => {
    mocks.layout = 'phone'
    mocks.workspace = {
      name, navigate: vi.fn(), startup: vi.fn(), setBackEnabled: vi.fn(),
      onNativeTarget: vi.fn(() => vi.fn()),
      onSessionInvalidated: vi.fn(() => vi.fn()),
      onNativeMenuNavigate: vi.fn(() => vi.fn()),
    }
    mocks.tabState.tabs = [{ type: 'session', sessionId: 'one', title: 'First', status: 'idle' }]
    render(<AppShell />)
    expect(await screen.findByText('content loaded')).toBeVisible()
    expect(screen.getByText('tabs loaded')).toBeVisible()
    expect(screen.queryByTestId('mobile-shell-stub')).not.toBeInTheDocument()
    expect(mocks.mobileHandoffEligible).not.toContain(true)
    await waitFor(() => expect(mocks.workspace!.startup).toHaveBeenCalledWith('ready'))
    expect(mocks.workspace.setBackEnabled).toHaveBeenLastCalledWith(false)
    expect(screen.getByText('sidebar loaded')).not.toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.expand' }))
    expect(screen.getByText('sidebar loaded')).toBeVisible()
    expect(screen.getByRole('main')).toHaveAttribute('inert')
    expect(mocks.workspace.setBackEnabled).toHaveBeenLastCalledWith(true)
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.collapse' }))
    expect(screen.getByRole('main')).not.toHaveAttribute('inert')
    expect(mocks.workspace.setBackEnabled).toHaveBeenLastCalledWith(false)
    await waitFor(() => expect(window.history.state).toEqual({}))
    fireEvent.click(screen.getByText(name))
    expect(mocks.workspace.navigate).toHaveBeenCalledWith('hosts')
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.settings' }))
    expect(mocks.openTab).toHaveBeenCalledWith('__settings__', 'sidebar.settings', 'settings')
  })

  it('distinguishes input in the phone draft from other fields while restoring tabs', async () => {
    phoneWorkspace()
    const { rerender } = render(<AppShell />)
    const content = await screen.findByText('content loaded')
    fireEvent.input(content)
    expect(mocks.noteDraftInput).not.toHaveBeenCalled()

    content.setAttribute('data-composer-editor', 'true')
    const paragraph = content.appendChild(document.createElement('p'))
    fireEvent.input(paragraph)
    expect(mocks.noteDraftInput).toHaveBeenCalledOnce()
    mocks.tabState.activeTabId = 'chat'
    rerender(<AppShell />)
    fireEvent.input(paragraph)
    expect(mocks.noteDraftInput).toHaveBeenCalledOnce()
  })

  it('opens the original settings tab for native model and reasoning shortcuts', async () => {
    mocks.layout = 'phone'
    let navigate: ((target: string) => void) | undefined
    const unlisten = vi.fn()
    mocks.workspace = {
      name: '此手机', navigate: vi.fn(), startup: vi.fn(), setBackEnabled: vi.fn(),
      onNativeTarget: vi.fn(() => vi.fn()),
      onSessionInvalidated: vi.fn(() => vi.fn()),
      onNativeMenuNavigate: vi.fn(handler => {
        navigate = handler
        return unlisten
      }),
    }
    const { unmount } = render(<AppShell />)
    await waitFor(() => expect(mocks.workspace!.startup).toHaveBeenCalledWith('ready'))
    expect(navigate).toBeDefined()
    for (const [target, tab] of [['providers', 'providers'], ['settings', 'general']] as const) {
      act(() => navigate!(target))
      expect(useUIStore.getState().pendingSettingsTab).toBe(tab)
      expect(mocks.openTab).toHaveBeenLastCalledWith('__settings__', 'Settings', 'settings')
    }
    expect(mocks.workspace.navigate).not.toHaveBeenCalled()
    unmount()
    expect(unlisten).toHaveBeenCalledOnce()
  })

  it('opens native results in the restored desktop tabs and starts a draft without creating a session', async () => {
    mocks.layout = 'phone'
    const stop = vi.fn()
    const onNativeTarget = vi.fn(() => stop)
    const stopInvalidation = vi.fn()
    mocks.workspace = {
      name: 'Studio', navigate: vi.fn(), startup: vi.fn(), setBackEnabled: vi.fn(),
      onNativeTarget, getProjectDraft: vi.fn(), onNativeMenuNavigate: vi.fn(() => vi.fn()),
      onSessionInvalidated: vi.fn(() => stopInvalidation),
    }
    const { unmount } = render(<AppShell />)
    await waitFor(() => expect(mocks.workspace!.startup).toHaveBeenCalledWith('ready'))
    expect(mocks.restoreTabs).toHaveBeenCalledBefore(onNativeTarget)
    const open = mocks.workspace.onNativeTarget.mock.calls[0]![0]
    act(() => open({ type: 'session', sessionId: 'one', title: 'Review' }))
    expect(mocks.openTab).toHaveBeenLastCalledWith('one', 'Review', 'session')
    expect(mocks.connectToSession).toHaveBeenCalledWith('one')
    act(() => open({ type: 'scheduled' }))
    expect(mocks.openTab).toHaveBeenLastCalledWith('__scheduled__', expect.any(String), 'scheduled')
    act(() => open({ type: 'new', workDir: '/repo' }))
    expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/repo')
    expect(mocks.setActiveTab).toHaveBeenLastCalledWith(null)
    expect(useSessionStore.getState().activeSessionId).toBeNull()
    expect(useUIStore.getState().sidebarOpen).toBe(false)
    unmount()
    expect(stop).toHaveBeenCalledOnce()
    expect(stopInvalidation).toHaveBeenCalledOnce()
  })

  it('reveals chat once for a native target even when the same tab is already active', async () => {
    const workspace = phoneWorkspace()
    mocks.tabState.activeTabId = 'one'
    mocks.tabState.tabs = [{ type: 'session', sessionId: 'one', title: 'First', status: 'idle' }]
    const files = useWorkspaceStore.getState()
    const trajectory = useTrajectoryViewStore.getState()
    const fileId = files.openTarget('one', { kind: 'file', path: 'notes.md' })
    trajectory.setMode('one', 'trajectory')
    files.openTarget('other', { kind: 'file', path: 'other.md' })
    trajectory.revealInTrajectory('other', 'row')
    const other = files.getSession('other')
    const request = useTrajectoryViewStore.getState().nav

    const { rerender } = render(<AppShell />)
    await waitFor(() => expect(workspace.startup).toHaveBeenCalledWith('ready'))
    const open = workspace.onNativeTarget.mock.calls[0]![0]
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.expand' }))
    expect(screen.getByRole('main')).toHaveAttribute('inert')
    expect(files.getSession('one').layout).toBe('split')
    expect(useTrajectoryViewStore.getState().modes.one).toBe('trajectory')

    act(() => open({ type: 'session', sessionId: 'one', title: 'Review' }))
    expect(screen.getByRole('main')).not.toHaveAttribute('inert')
    expect(mocks.openTab).toHaveBeenCalledWith('one', 'Review', 'session')
    expect(files.getSession('one')).toMatchObject({ layout: 'hidden', activeSideTabId: fileId })
    expect(useTrajectoryViewStore.getState().modes).toMatchObject({ one: 'chat', other: 'trajectory' })
    expect(files.getSession('other')).toBe(other)
    expect(useTrajectoryViewStore.getState().nav).toBe(request)

    act(() => {
      files.setLayout('one', 'full')
      trajectory.setMode('one', 'trajectory')
    })
    rerender(<AppShell />)
    act(() => open({ type: 'scheduled' }))
    expect(files.getSession('one').layout).toBe('full')
    expect(useTrajectoryViewStore.getState().modes.one).toBe('trajectory')
  })

  it('keeps a synthetic tab out of native session navigation', async () => {
    const workspace = phoneWorkspace()
    render(<AppShell />)
    await waitFor(() => expect(workspace.startup).toHaveBeenCalledWith('ready'))
    const open = workspace.onNativeTarget.mock.calls[0]![0]
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.expand' }))
    act(() => open({ type: 'session', sessionId: '__settings__' }))
    expect(screen.getByRole('main')).toHaveAttribute('inert')
    expect(useTrajectoryViewStore.getState().modes).toEqual({})
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.connectToSession).not.toHaveBeenCalled()
  })

  it('ignores a retired native target even when the next connection reuses the session id', async () => {
    const workspace = phoneWorkspace()
    render(<AppShell />)
    await waitFor(() => expect(workspace.startup).toHaveBeenCalledWith('ready'))
    const open = workspace.onNativeTarget.mock.calls[0]![0]
    act(() => {
      endConnection()
      useWorkspaceStore.getState().openTarget('same', { kind: 'file', path: 'current.md' })
      useTrajectoryViewStore.getState().setMode('same', 'trajectory')
    })
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.expand' }))
    act(() => open({ type: 'session', sessionId: 'same' }))
    act(() => workspace.onNativeMenuNavigate.mock.calls[0]![0]('providers'))
    expect(screen.getByRole('main')).toHaveAttribute('inert')
    expect(useWorkspaceStore.getState().getSession('same').layout).toBe('split')
    expect(useTrajectoryViewStore.getState().modes.same).toBe('trajectory')
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.connectToSession).not.toHaveBeenCalled()
  })

  it('does not connect a reused tab id for a retired phone workspace bootstrap', async () => {
    let finishRestore!: () => void
    mocks.restoreTabs.mockImplementationOnce(() => new Promise<void>(resolve => { finishRestore = resolve }))
    mocks.workspace = {
      name: 'Studio', navigate: vi.fn(), startup: vi.fn(), setBackEnabled: vi.fn(),
      onNativeTarget: vi.fn(() => vi.fn()), onNativeMenuNavigate: vi.fn(() => vi.fn()),
      onSessionInvalidated: vi.fn(() => vi.fn()),
    }
    render(<AppShell />)
    await waitFor(() => expect(mocks.restoreTabs).toHaveBeenCalledOnce())
    await act(async () => {
      endConnection()
      endConnection()
      mocks.tabState.activeTabId = 'same'
      mocks.tabState.tabs = [{ type: 'session', sessionId: 'same', title: 'New host', status: 'idle' }]
      finishRestore()
    })
    expect(mocks.connectToSession).not.toHaveBeenCalled()
    expect(mocks.workspace.startup).not.toHaveBeenCalled()
  })

  it('keeps the last real session as Settings project context', async () => {
    useSessionStore.setState({
      sessions: [{
        id: 'session-1',
        title: 'Project session',
        createdAt: '',
        modifiedAt: '',
        messageCount: 0,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: null,
    })
    mocks.tabState.activeTabId = 'session-1'
    mocks.tabState.tabs = [
      { sessionId: 'session-1', title: 'Project session', type: 'session', status: 'idle' },
      { sessionId: '__settings__', title: 'Settings', type: 'settings', status: 'idle' },
    ]

    const { rerender } = render(<AppShell />)

    await waitFor(() => {
      expect(useSessionStore.getState().activeSessionId).toBe('session-1')
    })

    mocks.tabState.activeTabId = '__settings__'
    rerender(<AppShell />)
    expect(useSessionStore.getState().activeSessionId).toBe('session-1')

    mocks.tabState.activeTabId = 'team-member:synthetic'
    mocks.tabState.tabs = [
      ...mocks.tabState.tabs,
      { sessionId: 'team-member:synthetic', title: 'Teammate', type: 'team-member', status: 'idle' },
    ]
    rerender(<AppShell />)
    expect(useSessionStore.getState().activeSessionId).toBe('session-1')
  })

  it('keeps the phone draft project when a background conversation arrives after opening Settings', async () => {
    phoneWorkspace()
    useUIStore.setState({ newSessionDraft: { workDir: '/project/B', revision: 1, hasContent: true } })
    mocks.tabState.activeTabId = '__settings__'
    mocks.tabState.tabs = [
      { sessionId: 'chat-a', title: 'Session A', type: 'session', status: 'idle' },
      { sessionId: '__settings__', title: 'Settings', type: 'settings', status: 'idle' },
    ]
    render(<AppShell />)
    expect(await screen.findByText('content loaded')).toBeInTheDocument()
    act(() => useSessionStore.setState({ sessions: [{
      id: 'chat-a', title: 'Session A', messageCount: 2, workDir: '/project/A',
      projectPath: '/project/A', createdAt: '', modifiedAt: '', workDirExists: true,
    }] }))
    expect(useSessionStore.getState().activeSessionId).toBeNull()
    expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/project/B')
  })

  it('restores the most recent open real session as Settings project context', async () => {
    const restoredSessions = [
      {
        id: 'session-recent',
        title: 'Recent project session',
        createdAt: '2026-07-21T02:00:00.000Z',
        modifiedAt: '2026-07-21T03:00:00.000Z',
        messageCount: 2,
        projectPath: '/workspace/recent',
        workDir: '/workspace/recent',
        workDirExists: true,
      },
      {
        id: 'session-older',
        title: 'Older project session',
        createdAt: '2026-07-20T02:00:00.000Z',
        modifiedAt: '2026-07-20T03:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/older',
        workDir: '/workspace/older',
        workDirExists: true,
      },
    ]
    mocks.tabState.activeTabId = '__settings__'
    mocks.tabState.tabs = [
      { sessionId: 'session-older', title: 'Older project session', type: 'session', status: 'idle' },
      { sessionId: '__settings__', title: 'Settings', type: 'settings', status: 'idle' },
      { sessionId: 'team-member:synthetic', title: 'Teammate', type: 'team-member', status: 'idle' },
      { sessionId: 'session-recent', title: 'Recent project session', type: 'session', status: 'idle' },
    ]

    const { rerender } = render(<AppShell />)

    expect(useSessionStore.getState().activeSessionId).toBeNull()
    act(() => {
      useSessionStore.setState({ sessions: restoredSessions })
    })

    await waitFor(() => {
      expect(useSessionStore.getState().activeSessionId).toBe('session-recent')
    })

    mocks.tabState.activeTabId = 'team-member:synthetic'
    rerender(<AppShell />)
    expect(useSessionStore.getState().activeSessionId).toBe('session-recent')
  })

  it('shows startup diagnostics instead of a blank shell when bootstrap fails', async () => {
    mocks.fetchAll.mockRejectedValueOnce(new Error('settings file could not be read'))

    render(<AppShell />)

    expect(await screen.findByText('app.serverFailed')).toBeInTheDocument()
    expect(screen.getByText('settings file could not be read')).toBeInTheDocument()
    expect(screen.queryByText('sidebar loaded')).not.toBeInTheDocument()
  })

  it('keeps the app usable when persisted tab restore fails', async () => {
    mocks.restoreTabs.mockRejectedValueOnce(new Error('old tab payload is invalid'))

    render(<AppShell />)

    expect(await screen.findByText('sidebar loaded')).toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.restoreTabs).toHaveBeenCalled()
    })
    expect(screen.queryByText('app.serverFailed')).not.toBeInTheDocument()
  })

  it('keeps the app usable when desktop UI preferences are unavailable', async () => {
    mocks.getDesktopUiPreferences.mockRejectedValueOnce(new Error('preferences unavailable'))

    render(<AppShell />)

    expect(await screen.findByText('sidebar loaded')).toBeInTheDocument()
    expect(screen.getByText('content loaded')).toBeInTheDocument()
    expect(screen.queryByText('app.serverFailed')).not.toBeInTheDocument()
  })

  it('reconnects the restored active session tab after boot', async () => {
    mocks.tabState.activeTabId = 'session-1'
    mocks.tabState.tabs = [
      {
        sessionId: 'session-1',
        title: 'Existing session',
        type: 'session',
        status: 'idle',
      },
    ]

    render(<AppShell />)

    await screen.findByText('sidebar loaded')
    await waitFor(() => {
      expect(mocks.connectToSession).toHaveBeenCalledWith('session-1')
    })
  })

  it('keeps the pet selection synchronized with the main window current task', async () => {
    mocks.isTauriRuntime = true
    mocks.tabState.activeTabId = 'session-current'
    mocks.tabState.tabs = [{
      sessionId: 'session-current',
      title: 'Current session',
      type: 'session',
      status: 'running',
    }]

    render(<AppShell />)

    await screen.findByText('sidebar loaded')
    await waitFor(() => {
      expect(mocks.updatePetPreferences).toHaveBeenCalledWith({
        lastSessionId: 'session-current',
      })
    })
  })

  it('boots the normal shell for a retired trace-window deep link', async () => {
    // Trace windows and `?traceSessionId=` deep links were removed with the
    // standalone Trace page; a stale URL must not hide the workspace shell.
    window.history.pushState({}, '', '/?traceWindow=1&traceSessionId=session-window')

    render(<AppShell />)

    await screen.findByText('sidebar loaded')
    await waitFor(() => expect(mocks.restoreTabs).toHaveBeenCalledTimes(1))
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it.each([
    ['about', 'about'],
    ['settings', 'general'],
    ['mobile-connection', 'h5Access'],
  ])('routes native %s navigation to the %s settings section', async (destination, section) => {
    let navigate: ((target: string) => void) | undefined
    const unlisten = vi.fn()
    const onNativeMenuNavigate = vi.fn((handler: (target: string) => void) => {
      navigate = handler
      return Promise.resolve(unlisten)
    })
    window.desktopHost = {
      isDesktop: true,
      window: {
        onNativeMenuNavigate,
      },
    } as any

    render(<AppShell />)

    await screen.findByText('sidebar loaded')
    await waitFor(() => expect(onNativeMenuNavigate).toHaveBeenCalledTimes(1))

    act(() => {
      navigate?.(destination)
    })

    expect(useUIStore.getState().pendingSettingsTab).toBe(section)
    expect(mocks.openTab).toHaveBeenCalledWith('__settings__', 'Settings', 'settings')
    mocks.openTab.mockClear()
    act(() => navigate?.('unknown-destination'))
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(useUIStore.getState().pendingSettingsTab).toBe(section)
  })

  it('opens a queued quota panel after tab restore fails and cancels its read on Escape', async ({ onTestFinished }) => {
    mocks.isTauriRuntime = true
    mocks.restoreTabs.mockRejectedValueOnce(new Error('offline'))
    const quota = vi.spyOn(providersApi, 'quota').mockResolvedValue({
      providerId: 'grok-official', signedIn: true, status: 'ok', planLabel: 'Fixture plan', windows: [],
    })
    onTestFinished(() => {
      quota.mockRestore()
      vi.unstubAllGlobals()
    })
    const onNativeMenuNavigate = async (navigate: (target: string) => void) => {
      navigate('quota')
      return vi.fn()
    }
    vi.stubGlobal('desktopHost', { isDesktop: true, window: { onNativeMenuNavigate } })
    render(<AppShell />)

    const panel = await screen.findByRole('dialog', { name: 'quota.title' })
    expect(panel).toHaveFocus()
    expect(await screen.findByText('Fixture plan')).toBeVisible()
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(quota).toHaveBeenCalledOnce()
    fireEvent.keyDown(panel, { key: 'Escape' })
    expect(panel).not.toBeInTheDocument()
    expect(quota.mock.calls[0]![2]?.aborted).toBe(true)
  })

  it('waits for tab restoration before subscribing to queued native navigation', async () => {
    let finishRestore!: () => void
    mocks.restoreTabs.mockImplementationOnce(() => new Promise<void>(resolve => { finishRestore = resolve }))
    const onNativeMenuNavigate = vi.fn().mockResolvedValue(vi.fn())
    window.desktopHost = { isDesktop: true, window: { onNativeMenuNavigate } } as any
    render(<AppShell />)
    await waitFor(() => expect(mocks.restoreTabs).toHaveBeenCalled())
    expect(onNativeMenuNavigate).not.toHaveBeenCalled()
    await act(async () => finishRestore())
    await waitFor(() => expect(onNativeMenuNavigate).toHaveBeenCalledTimes(1))
  })

  it('restores an enabled pet window and routes pet session navigation', async () => {
    mocks.isTauriRuntime = true
    mocks.getDesktopUiPreferences.mockResolvedValueOnce({
      exists: true,
      preferences: {
        schemaVersion: 3,
        sidebar: {},
        profile: {},
        projectDisplayNames: {},
        pet: {
          enabled: true,
          selectedPetId: 'dada-code',
          size: 144,
          collapsed: false,
          motionEnabled: true,
          lastSessionId: 'session-pet',
        },
      },
    })
    const show = vi.fn().mockResolvedValue(undefined)
    let navigate: ((sessionId: string) => void) | undefined
    window.desktopHost = {
      isDesktop: true,
      pets: {
        show,
        onNavigateSession: vi.fn((handler: (sessionId: string) => void) => {
          navigate = handler
          return Promise.resolve(vi.fn())
        }),
      },
      window: {
        onNativeMenuNavigate: vi.fn().mockResolvedValue(vi.fn()),
      },
    } as any

    render(<AppShell />)

    await screen.findByText('sidebar loaded')
    await waitFor(() => expect(show).toHaveBeenCalledTimes(1))
    act(() => navigate?.('session-pet'))
    expect(mocks.openTab).toHaveBeenCalledWith('session-pet', 'Session', 'session')
    expect(mocks.connectToSession).toHaveBeenCalledWith('session-pet')
  })

  it('shows the H5 connection view in browser mode when startup needs H5 auth', async () => {
    mocks.initializeDesktopServerUrl.mockRejectedValueOnce(
      Object.assign(new Error('Enter your H5 token to continue.'), {
        name: 'H5ConnectionRequiredError',
        serverUrl: 'https://remote.example.com',
      }),
    )

    render(<AppShell />)

    expect(await screen.findByText('h5 connection view')).toBeInTheDocument()
    expect(screen.getByText('Enter your H5 token to continue.')).toBeInTheDocument()
    expect(screen.queryByText('app.serverFailed')).not.toBeInTheDocument()
  })

  it('shows the H5 connection view for unreachable remote browser startup failures', async () => {
    mocks.initializeDesktopServerUrl.mockRejectedValueOnce(
      Object.assign(new Error('Unable to reach https://remote.example.com. Check the server URL or network access.'), {
        name: 'H5ConnectionRequiredError',
        serverUrl: 'https://remote.example.com',
      }),
    )

    render(<AppShell />)

    expect(await screen.findByText('h5 connection view')).toBeInTheDocument()
    expect(screen.getByText('Unable to reach https://remote.example.com. Check the server URL or network access.')).toBeInTheDocument()
    expect(screen.queryByText('app.serverFailed')).not.toBeInTheDocument()
  })

  it('retries bootstrap after a successful H5 connection', async () => {
    mocks.initializeDesktopServerUrl
      .mockRejectedValueOnce(
        Object.assign(new Error('The saved H5 token is no longer valid.'), {
          name: 'H5ConnectionRequiredError',
          serverUrl: 'https://remote.example.com',
        }),
      )
      .mockResolvedValueOnce('https://remote.example.com')

    render(<AppShell />)

    expect(await screen.findByText('h5 connection view')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'retry h5 bootstrap' }))

    await screen.findByText('sidebar loaded')
    expect(mocks.initializeDesktopServerUrl).toHaveBeenCalledTimes(2)
    expect(mocks.fetchAll).toHaveBeenCalledTimes(1)
  })

  it('keeps the Tauri startup error path unchanged', async () => {
    mocks.isTauriRuntime = true
    mocks.initializeDesktopServerUrl.mockRejectedValueOnce(
      Object.assign(new Error('desktop server startup failed'), {
        name: 'H5ConnectionRequiredError',
        serverUrl: 'https://remote.example.com',
      }),
    )

    render(<AppShell />)

    expect(await screen.findByText('app.serverFailed')).toBeInTheDocument()
    expect(screen.queryByText('h5 connection view')).not.toBeInTheDocument()
  })

  it('hydrates project display names on a phone, where no sidebar mounts to do it', async () => {
    mocks.layout = 'phone'
    mocks.getDesktopUiPreferences.mockResolvedValueOnce({
      exists: true,
      preferences: {
        schemaVersion: 5,
        sidebar: {},
        profile: {},
        projectDisplayNames: { '/workspace/project': 'Mobile alias' },
        pet: {
          enabled: false,
          selectedPetId: 'dada-code',
          size: 144,
          collapsed: false,
          motionEnabled: true,
          lastSessionId: null,
        },
      },
    })

    render(<AppShell />)

    const shell = await screen.findByTestId('mobile-shell-stub')
    expect(shell).toHaveAttribute('data-layout', 'phone')
    expect(mocks.getLiveStatus).not.toHaveBeenCalled()
    // The phone list reads hidden projects from this request.
    expect(shell).toHaveAttribute('data-has-preferences', 'yes')
    expect(screen.queryByText('sidebar loaded')).not.toBeInTheDocument()
    expect(screen.queryByText('tabs loaded')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(resolveProjectDisplayName('/workspace/project')).toBe('Mobile alias')
    })
    expect(mocks.getDesktopUiPreferences).toHaveBeenCalledTimes(1)
  })

  it('leaves a phone for the phone app only after the connection is ready, without flashing the built-in shell', async () => {
    mocks.layout = 'phone'
    mocks.mobileHandoff = 'leaving'

    render(<AppShell />)

    await waitFor(() => expect(mocks.mobileHandoffEligible.at(-1)).toBe(true))
    // Before bootstrap finished it was never asked to decide.
    expect(mocks.mobileHandoffReady[0]).toBe(false)
    expect(screen.getByText('app.launching')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-shell-stub')).not.toBeInTheDocument()
    expect(screen.queryByTestId('sidebar-shell')).not.toBeInTheDocument()
  })

  it('never hands a desktop window to the phone app', async () => {
    mocks.layout = 'desktop'
    mocks.mobileHandoff = 'leaving'

    render(<AppShell />)

    await screen.findByText('content loaded')
    expect(mocks.mobileHandoffEligible.length).toBeGreaterThan(0)
    expect(mocks.mobileHandoffEligible.every((eligible) => !eligible)).toBe(true)
  })

  it('hands a touch tablet to the mobile shell instead of the desktop chrome', async () => {
    mocks.layout = 'tablet'

    render(<AppShell />)

    expect(await screen.findByTestId('mobile-shell-stub')).toHaveAttribute('data-layout', 'tablet')
    expect(screen.queryByTestId('sidebar-shell')).not.toBeInTheDocument()
    expect(screen.queryByText('tabs loaded')).not.toBeInTheDocument()
  })

  it('keeps the sidebar, tab strip and resize handle on a desktop window', async () => {
    mocks.layout = 'desktop'

    render(<AppShell />)

    await screen.findByText('content loaded')
    expect(screen.getByText('sidebar loaded')).toBeInTheDocument()
    expect(screen.getByText('tabs loaded')).toBeInTheDocument()
    expect(screen.getByTestId('sidebar-resize-handle')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-shell-stub')).not.toBeInTheDocument()
  })
})
