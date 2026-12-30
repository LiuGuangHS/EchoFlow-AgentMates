import type { ReactNode } from 'react'

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

import '@testing-library/jest-dom'

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { endConnection } from '@/api/connectionLifetime'
import { sessionsApi } from '@/api/sessions'
import { PhoneWorkspace } from '@/lib/phoneWorkspace'
import { useUIStore } from '../../stores/uiStore'
import { SETTINGS_TAB_ID, useTabStore, type Tab } from '../../stores/tabStore'
import { useProviderStore } from '../../stores/providerStore'
import { H5Settings } from '../../pages/settings/H5Settings'

import { useSessionStore } from '../../stores/sessionStore'

import { createDefaultSessionState, useChatStore } from '../../stores/chatStore'

import { useActivityPanelStore } from '../../stores/activityPanelStore'

import type { SessionListItem } from '../../types/session'

import { LONG_PRESS_DELAY_MS } from '../../hooks/useLongPress'

const mocks = vi.hoisted(() => ({
  pinSession: vi.fn(async (id: string, pin: boolean) => ({ pinnedSessions: pin ? [id] : [] })),
  live: [] as Array<{ id: string; activityState: 'running' | 'waiting' }>,
}))

vi.mock('../../api/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/sessions')>()
  return {
    ...actual,
    sessionsApi: {
      ...actual.sessionsApi,
      pinSession: mocks.pinSession,
      getLiveStatus: vi.fn(async () => ({ sessions: mocks.live })),
    },
  }
})

vi.mock('../../i18n', () => ({
  useTranslation: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

vi.mock('../layout/ContentRouter', () => ({
  ContentRouter: ({ homePage }: { homePage?: ReactNode }) => {
    const activeTabId = useTabStore((state) => state.activeTabId)
    if (!activeTabId) return <>{homePage ?? <div>desktop new-session page</div>}</>
    if (activeTabId === SETTINGS_TAB_ID) return <H5Settings />
    return <div data-testid="routed-page">page for {activeTabId}</div>
  },
}))

vi.mock('../../pages/settings/H5GeneralSettings', () => ({ H5GeneralSettings: () => null }))
vi.mock('../../pages/settings/ProviderSettings', () => ({ ProviderSettings: () => <div>Provider detail</div> }))
vi.mock('../../pages/ActivitySettings', () => ({ ActivitySettings: () => <div>Activity detail</div> }))
vi.mock('../../pages/BrowserUseSettings', () => ({ RemoteBrowserSettings: () => null }))

vi.mock('../../pages/EmptySession', () => ({
  EmptySession: ({ initialWorkDir }: { initialWorkDir?: string }) => (
    <div data-testid="new-task-page">new task in {initialWorkDir || '(no project)'}</div>
  ),
}))

vi.mock('../layout/UpdateChecker', () => ({ UpdateChecker: () => null }))

vi.mock('../layout/Toast', () => ({ ToastContainer: () => null }))

import { MobileShell } from './MobileShell'
import { MobileWorkspaceBar } from './MobileTopBar'

import { SHEET_DISMISS_DISTANCE_PX } from './MobileNewTaskSheet'

class TestPointerEvent extends MouseEvent {
  pointerType: string
  isPrimary: boolean
  constructor(type: string, init: MouseEventInit & { pointerType?: string; isPrimary?: boolean } = {}) {
    super(type, init)
    this.pointerType = init.pointerType ?? 'touch'
    this.isPrimary = init.isPrimary ?? true
  }
}

function session(id: string, title: string, minutesAgo = 5, project = '/work/cc-haha'): SessionListItem {
  const modifiedAt = new Date(Date.now() - minutesAgo * 60_000).toISOString()
  return {
    id,
    title,
    createdAt: modifiedAt,
    modifiedAt,
    messageCount: 3,
    projectPath: project,
    projectRoot: project,
    workDir: project,
    workDirExists: true,
  }
}

const connectToSession = vi.fn()

const disconnectSession = vi.fn()

const renameSession = vi.fn(async () => undefined)

const deleteSession = vi.fn(async () => undefined)

function seed({
  tabs = [],
  activeTabId = null,
  sessions = [session('s-login', 'Fix login i18n'), session('s-release', 'Draft release notes', 90)],
}: { tabs?: Tab[]; activeTabId?: string | null; sessions?: SessionListItem[] } = {}) {
  useTabStore.setState({ tabs, activeTabId })
  useSessionStore.setState({
    sessions,
    isLoading: false,
    error: null,
    fetchSessions: vi.fn(async () => undefined),
    renameSession,
    deleteSession,
  })
  useChatStore.setState({ sessions: {}, connectToSession, disconnectSession })
}

function renderShell(layout: 'phone' | 'tablet' = 'phone') {
  return render(<MobileShell layout={layout} preferencesRequest={null} />)
}

async function systemBack() {
  await act(async () => {
    const popped = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }))
    window.history.back()
    await popped
  })
}

describe('MobileShell', () => {
  beforeAll(() => {
    if (!('PointerEvent' in window)) {
      Object.defineProperty(window, 'PointerEvent', { configurable: true, value: TestPointerEvent })
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.live = []
    useUIStore.setState({ pendingSettingsTab: null })
    useProviderStore.setState({ fetchProviders: vi.fn(async () => {}) })
    window.history.replaceState(null, '', '/')
    seed()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens on the session list, with sessions waiting elsewhere listed first', async () => {
    mocks.live = [{ id: 's-release', activityState: 'waiting' }]
    renderShell()

    const list = await screen.findByTestId('mobile-session-list')
    await waitFor(() => {
      expect(within(list).getAllByRole('heading')[0]).toHaveTextContent('mobile.group.attention')
    })
    const sections = within(list).getAllByRole('region')
    expect(within(sections[0]!).getByText('Draft release notes')).toBeInTheDocument()
    // Home is the list alone; a new task is one tap away, not a composer.
    expect(screen.queryByTestId('new-task-page')).not.toBeInTheDocument()
    expect(screen.getByTestId('mobile-new-task')).toHaveTextContent('mobile.home.newTask')
    expect(screen.queryByTestId('mobile-top-bar')).not.toBeInTheDocument()
  })

  it('opens a verified off-preview H5 wait only on tap and ignores an already answered socket', async ({ onTestFinished }) => {
    const waiting = session('7d28cbfc-601a-456b-be67-d2aa729605cd', 'Waiting elsewhere', 90)
    const answered = '8d28cbfc-601a-456b-be67-d2aa729605cd'
    mocks.live = [waiting.id, answered].map(id => ({ id, activityState: 'waiting' }))
    useChatStore.setState({ sessions: { [answered]: { ...createDefaultSessionState(), connectionState: 'connected' } } })
    const summary = vi.spyOn(sessionsApi, 'getSummary').mockResolvedValue(waiting)
    onTestFinished(() => { summary.mockRestore() })
    renderShell()
    const group = await screen.findByRole('region', { name: 'mobile.group.attention · 1' })
    expect(summary).toHaveBeenCalledExactlyOnceWith(waiting.id, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(connectToSession).not.toHaveBeenCalled()
    fireEvent.click(within(group).getByText(waiting.title))
    expect(connectToSession).toHaveBeenCalledExactlyOnceWith(waiting.id)
    expect(useSessionStore.getState().activeSessionId).toBe(waiting.id)
    expect(useTabStore.getState().activeTabId).toBe(waiting.id)
  })

  it('keeps a viewed archived session out of the mobile default list and project filters', async () => {
    seed({ sessions: [session('active', 'Active conversation'), { ...session('archived', 'Archived conversation', 90, '/work/archive-only'), archived: true }] })
    renderShell()
    expect(await screen.findByText('Active conversation')).toBeInTheDocument()
    expect(screen.queryByText('Archived conversation')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'archive-only' })).not.toBeInTheDocument()
  })

  it('opens a new task over the list in the filtered project, and the back gesture closes it', async () => {
    seed({
      sessions: [
        session('s-login', 'Fix login i18n'),
        session('s-crawl', 'Export comments', 60, '/work/media-crawler'),
      ],
    })
    renderShell()

    const filter = await screen.findByRole('button', { name: 'media-crawler' })
    expect(filter).toHaveClass('min-h-11', 'min-w-11')
    fireEvent.click(filter)
    fireEvent.click(screen.getByTestId('mobile-new-task'))

    const sheet = screen.getByTestId('mobile-new-task-sheet')
    expect(within(sheet).getByRole('dialog', { name: 'mobile.newTask.title' })).toBeInTheDocument()
    expect(within(sheet).getByTestId('new-task-page')).toHaveTextContent('new task in /work/media-crawler')
    // The list stays underneath, and the sheet is a level the system back leaves.
    expect(screen.getByTestId('mobile-session-list')).toBeInTheDocument()
    expect(window.history.state).toEqual({ agentMatesMobileGuard: true })

    act(() => { window.history.back() })

    await waitFor(() => expect(screen.queryByTestId('mobile-new-task-sheet')).not.toBeInTheDocument())
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(window.history.state).toBeNull()
  })

  it('starts a new task in the project of the newest task when no filter is picked', async () => {
    seed({
      sessions: [
        // Touched most recently, but started long ago.
        { ...session('s-old', 'Long running refactor', 600, '/work/legacy'), modifiedAt: new Date().toISOString() },
        session('s-new', 'Export comments', 30, '/work/media-crawler'),
      ],
    })
    renderShell()

    fireEvent.click(await screen.findByTestId('mobile-new-task'))

    expect(screen.getByTestId('new-task-page')).toHaveTextContent('new task in /work/media-crawler')
  })

  it('closes the new task with Cancel or a long enough pull on its bar', async () => {
    renderShell()

    fireEvent.click(await screen.findByTestId('mobile-new-task'))
    fireEvent.click(within(screen.getByTestId('mobile-new-task-sheet')).getByRole('button', { name: 'common.cancel' }))
    await waitFor(() => expect(screen.queryByTestId('mobile-new-task-sheet')).not.toBeInTheDocument())

    fireEvent.click(screen.getByTestId('mobile-new-task'))
    const grabber = screen.getByTestId('mobile-new-task-grabber')
    // A small nudge springs back.
    fireEvent.pointerDown(grabber, { clientY: 100 })
    fireEvent.pointerMove(grabber, { clientY: 115 })
    fireEvent.pointerUp(grabber, { clientY: 115 })
    // Closing goes through history.back(), which lands a tick later: wait it out.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(screen.getByTestId('mobile-new-task-sheet')).toBeInTheDocument()
    expect(window.history.state).toEqual({ agentMatesMobileGuard: true })

    fireEvent.pointerDown(grabber, { clientY: 100 })
    fireEvent.pointerMove(grabber, { clientY: 100 + SHEET_DISMISS_DISTANCE_PX + 10 })
    fireEvent.pointerUp(grabber, { clientY: 100 + SHEET_DISMISS_DISTANCE_PX + 10 })
    await waitFor(() => expect(screen.queryByTestId('mobile-new-task-sheet')).not.toBeInTheDocument())
    expect(window.history.state).toBeNull()
  })

  it('swaps the new task for the session it started, with Back going to the list', async () => {
    renderShell()
    fireEvent.click(await screen.findByTestId('mobile-new-task'))

    // What sending does: open the new session's tab.
    act(() => useTabStore.getState().openTab('s-started', 'New Session'))

    expect(screen.queryByTestId('mobile-new-task-sheet')).not.toBeInTheDocument()
    expect(screen.getByTestId('routed-page')).toHaveTextContent('page for s-started')
    expect(window.history.state).toEqual({ agentMatesMobileGuard: true })

    fireEvent.click(screen.getByTestId('mobile-back'))

    await waitFor(() => expect(useTabStore.getState().activeTabId).toBeNull())
    expect(screen.queryByTestId('mobile-new-task-sheet')).not.toBeInTheDocument()
    expect(screen.getByTestId('mobile-session-list')).toBeInTheDocument()
  })

  it('goes into a session and comes back with the Back button', async () => {
    renderShell()

    fireEvent.click(await screen.findByText('Fix login i18n'))

    expect(connectToSession).toHaveBeenCalledWith('s-login')
    expect(screen.getByTestId('routed-page')).toHaveTextContent('page for s-login')
    expect(screen.getByTestId('mobile-top-bar')).toHaveTextContent('Fix login i18n')
    expect(window.history.state).toEqual({ agentMatesMobileGuard: true })

    fireEvent.click(screen.getByTestId('mobile-back'))

    await waitFor(() => expect(useTabStore.getState().activeTabId).toBeNull())
    expect(screen.getByTestId('mobile-session-list')).toBeInTheDocument()
  })

  it('goes up one level from settings details with the system and header back buttons', async () => {
    window.history.replaceState({ source: 'fixture' }, '', '/')
    renderShell()
    fireEvent.click(await screen.findByRole('button', { name: 'sidebar.settings' }))
    const guardedLength = window.history.length
    fireEvent.click(screen.getByTestId('h5-settings-providers'))
    expect(screen.getByText('Provider detail')).toBeVisible()
    await systemBack()
    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    expect(screen.getByTestId('h5-settings-providers')).toBeVisible()
    expect(window.history.state).toEqual({ agentMatesMobileGuard: true })

    fireEvent.click(screen.getByRole('button', { name: /settings.tab.activity/ }))
    expect(screen.getByText('Activity detail')).toBeVisible()
    expect(screen.getByTestId('mobile-top-bar')).toHaveTextContent('sidebar.settings')
    expect(screen.getByTestId('mobile-back')).toHaveAccessibleName('h5Settings.allSettings')
    fireEvent.click(screen.getByTestId('mobile-back'))
    expect(await screen.findByTestId('h5-settings-providers')).toBeVisible()
    expect(window.history.length).toBe(guardedLength)
    await systemBack()
    expect(screen.getByTestId('mobile-session-list')).toBeVisible()
    expect(window.history.state).toEqual({ source: 'fixture' })
  })

  it('reuses the current history guard after remounting on settings', async () => {
    const first = renderShell()
    fireEvent.click(await screen.findByRole('button', { name: 'sidebar.settings' }))
    const guardedLength = window.history.length
    first.unmount()
    renderShell()
    expect(window.history.length).toBe(guardedLength)
    await systemBack()
    expect(screen.getByTestId('mobile-session-list')).toBeVisible()
    expect(window.history.state).toBeNull()
  })

  it('keeps a linked settings detail local to its tab when switching away and reopening', async () => {
    useUIStore.setState({ pendingSettingsTab: 'activity', activeSettingsTab: 'general' })
    renderShell('tablet')
    const pane = within(screen.getByTestId('mobile-tablet-pane'))
    const settings = pane.getByRole('button', { name: 'sidebar.settings' })
    fireEvent.click(settings)
    expect(screen.getByText('Activity detail')).toBeVisible()
    await systemBack()
    expect(screen.getByTestId('h5-settings-providers')).toBeVisible()
    expect(useUIStore.getState().activeSettingsTab).toBe('general')
    fireEvent.click(screen.getByTestId('h5-settings-providers'))
    fireEvent.click(pane.getByText('Fix login i18n'))
    expect(useTabStore.getState().activeTabId).toBe('s-login')
    fireEvent.click(settings)
    expect(screen.getByTestId('h5-settings-providers')).toBeVisible()
    await systemBack()
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(window.history.state).toBeNull()
  })

  it('lets the system back gesture leave a detail page for its session', async () => {
    const tabs: Tab[] = [
      { sessionId: 's-login', title: 'Fix login i18n', type: 'session', status: 'idle' },
      {
        sessionId: '__subagent__s-login:tool-1',
        title: 'Explore the H5 shell',
        type: 'subagent',
        status: 'idle',
        sourceSessionId: 's-login',
        subagentToolUseId: 'tool-1',
      },
    ]
    seed({ tabs, activeTabId: '__subagent__s-login:tool-1' })
    renderShell()

    expect(screen.getByTestId('mobile-top-bar')).toHaveTextContent('Explore the H5 shell')

    act(() => { window.history.back() })

    await waitFor(() => expect(useTabStore.getState().activeTabId).toBe('s-login'))
    expect(useTabStore.getState().tabs.some((tab) => tab.type === 'subagent')).toBe(false)
    // Still above home, so the next back must be caught too.
    await waitFor(() => expect(window.history.state).toEqual({ agentMatesMobileGuard: true }))
  })

  it.each(['phone', 'tablet'] as const)('returns through the team to the original chat on %s', async layout => {
    const lead = 's-login'
    seed({
      tabs: [{ sessionId: lead, title: 'Fix login i18n', type: 'session', status: 'idle' }],
      activeTabId: lead,
    })
    const chat = { ...createDefaultSessionState(), composerDraft: { input: 'unsent', attachments: [] } }
    useChatStore.setState({ sessions: { [lead]: chat } })
    renderShell(layout)
    const tabs = useTabStore.getState()
    const guardedLength = window.history.length
    act(() => { tabs.openTeamWorkbenchTab(lead, 'Review') })
    const workbench = useTabStore.getState().tabs.find(tab => tab.type === 'team')!.sessionId
    expect(screen.getByTestId('routed-page')).toHaveTextContent(workbench)
    expect(screen.queryByTestId('mobile-top-bar')).not.toBeInTheDocument()
    expect(window.history.state).toEqual({ agentMatesMobileGuard: true })
    if (layout === 'tablet') {
      const pane = within(screen.getByTestId('mobile-tablet-pane'))
      expect((await pane.findByText('Fix login i18n')).closest('button')).toHaveAttribute('aria-current', 'true')
    }

    act(() => { tabs.openTeamMemberTab(lead, 'worker@review', 'Worker') })
    expect(screen.getByTestId('mobile-top-bar')).toHaveTextContent('Worker')
    fireEvent.click(screen.getByTestId('mobile-back'))
    await waitFor(() => expect(useTabStore.getState().activeTabId).toBe(workbench))
    await systemBack()
    expect(useTabStore.getState().activeTabId).toBe(lead)
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual([lead])
    expect(useChatStore.getState().sessions[lead]).toBe(chat)
    expect(connectToSession).not.toHaveBeenCalled()
    expect(disconnectSession).not.toHaveBeenCalled()
    expect(window.history.state).toEqual({ agentMatesMobileGuard: true })
    expect(window.history.length).toBe(guardedLength)
  })

  it('returns a directly opened member to the chat even with a background workbench', async () => {
    const lead = 's-login'
    const tabs = useTabStore.getState()
    tabs.openTab(lead, 'Fix login i18n')
    const workbench = tabs.openTeamWorkbenchTab(lead, 'Review')
    tabs.setActiveTab(lead)
    renderShell()
    act(() => { tabs.openTeamMemberTab(lead, 'worker@review', 'Worker') })
    fireEvent.click(screen.getByTestId('mobile-back'))
    await waitFor(() => expect(useTabStore.getState().activeTabId).toBe(lead))
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual([lead, workbench])
  })

  it('does not send a member back to a replacement workbench with the same id', async () => {
    const tabs = useTabStore.getState()
    tabs.openTab('s-login', 'Fix login i18n')
    const workbench = tabs.openTeamWorkbenchTab('s-login', 'Review')
    renderShell()
    expect(useTabStore.getState().activeTabId).toBe(workbench)
    act(() => { tabs.openTeamMemberTab('s-login', 'worker@review', 'Worker') })
    const member = useTabStore.getState().activeTabId
    act(() => {
      tabs.closeTab(workbench)
      tabs.openTeamWorkbenchTab('s-login', 'Replacement')
      tabs.setActiveTab(member)
    })
    await systemBack()
    expect(useTabStore.getState().activeTabId).toBe('s-login')
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['s-login', workbench])
  })

  it('closes a tablet session menu before leaving the team workbench', async () => {
    const tabs = useTabStore.getState()
    tabs.openTab('s-login', 'Fix login i18n')
    const workbench = tabs.openTeamWorkbenchTab('s-login', 'Review')
    renderShell('tablet')
    expect(useTabStore.getState().activeTabId).toBe(workbench)
    fireEvent.contextMenu(await screen.findByText('Draft release notes'))
    expect(screen.getByTestId('mobile-session-actions')).toBeVisible()
    await systemBack()
    expect(screen.queryByTestId('mobile-session-actions')).toBeNull()
    expect(useTabStore.getState().activeTabId).toBe(workbench)
    await systemBack()
    expect(useTabStore.getState().activeTabId).toBe('s-login')
  })

  it('keeps a team tab with no matching lead out of the phone route', async () => {
    const tabs = useTabStore.getState()
    tabs.openTab('s-login', 'Fix login i18n')
    const orphan = tabs.openTeamWorkbenchTab('missing', 'Review')
    renderShell()
    expect(await screen.findByTestId('mobile-session-list')).toBeVisible()
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toContain(orphan)
    expect(connectToSession).not.toHaveBeenCalled()
  })

  it('sends a desktop-only tab home instead of showing a blank frame', async () => {
    seed({
      tabs: [{ sessionId: '__terminal__1', title: 'Terminal', type: 'terminal', status: 'idle' }],
      activeTabId: '__terminal__1',
    })
    renderShell()

    await waitFor(() => expect(useTabStore.getState().activeTabId).toBeNull())
    expect(useTabStore.getState().tabs).toHaveLength(1)
  })

  it('keeps the list beside the session on a tablet, without a Back for it', async () => {
    seed({
      tabs: [{ sessionId: 's-login', title: 'Fix login i18n', type: 'session', status: 'idle' }],
      activeTabId: 's-login',
    })
    renderShell('tablet')

    const pane = screen.getByTestId('mobile-tablet-pane')
    const row = await within(pane).findByText('Fix login i18n')
    expect(row.closest('button')).toHaveAttribute('aria-current', 'true')
    expect(screen.getByTestId('mobile-top-bar')).toHaveTextContent('Fix login i18n')
    expect(screen.queryByTestId('mobile-back')).not.toBeInTheDocument()
  })

  it('shows a new task beside the list on a tablet instead of a sheet over it', async () => {
    seed({
      tabs: [{ sessionId: 's-login', title: 'Fix login i18n', type: 'session', status: 'idle' }],
      activeTabId: 's-login',
    })
    renderShell('tablet')
    const pane = screen.getByTestId('mobile-tablet-pane')
    await within(pane).findByText('Fix login i18n')

    fireEvent.click(within(pane).getByTestId('mobile-new-task'))

    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(screen.getByTestId('new-task-page')).toHaveTextContent('new task in /work/cc-haha')
    expect(screen.queryByTestId('mobile-new-task-sheet')).not.toBeInTheDocument()
  })

  it('uses the shared activity snapshot on the drawer button without starting another poll', () => {
    const workspace = new PhoneWorkspace({ postMessage: vi.fn() })
    const onShowSidebar = vi.fn()
    const props = { workspace, onShowSidebar, onSettings: vi.fn() }
    const liveActivity = new Map([['s-release', 'waiting']] as const)
    const { rerender } = render(<MobileWorkspaceBar {...props} activeSessionId="s-login" liveActivity={liveActivity} />)
    const menu = screen.getByRole('button', { name: 'sidebar.expand' })
    expect(menu).toHaveAttribute('aria-controls', 'sidebar-shell')
    expect(within(menu.parentElement!).getByTestId('mobile-attention-dot')).toBeVisible()
    fireEvent.click(menu)
    expect(onShowSidebar).toHaveBeenCalledOnce()
    rerender(<MobileWorkspaceBar {...props} activeSessionId="s-release" liveActivity={liveActivity} />)
    expect(screen.queryByTestId('mobile-attention-dot')).toBeNull()
    rerender(<MobileWorkspaceBar {...props} activeSessionId={null} liveActivity={liveActivity} onShowSidebar={undefined} />)
    expect(screen.queryByRole('button', { name: 'sidebar.expand' })).toBeNull()
    expect(screen.queryByTestId('mobile-attention-dot')).toBeNull()
    expect(sessionsApi.getLiveStatus).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'paired', projectRoot: undefined, canStartPhone: true, shortcut: true },
    { name: 'paired only', projectRoot: undefined, canStartPhone: false, shortcut: false },
    { name: 'local', projectRoot: '/projects', canStartPhone: true, shortcut: false },
  ])('keeps device and tools shortcuts for $name and honors the phone capability', ({ name, projectRoot, canStartPhone, shortcut }) => {
    const postMessage = vi.fn()
    const workspace = new PhoneWorkspace({ postMessage })
    Object.assign(workspace, { name, projectRoot, canStartPhone })
    const onSettings = vi.fn()
    render(<MobileWorkspaceBar workspace={workspace} activeSessionId={null} onSettings={onSettings} />)
    fireEvent.click(screen.getByText(name))
    fireEvent.click(screen.getByRole('button', { name: 'mobile.workspace.phoneTools' }))
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.settings' }))
    expect(onSettings).toHaveBeenCalledOnce()
    const local = screen.queryByRole('button', { name: 'mobile.workspace.returnToPhone' })
    expect(Boolean(local)).toBe(shortcut)
    if (local) fireEvent.click(local)
    const pages = shortcut ? ['hosts', 'dashboard', 'phone'] : ['hosts', 'dashboard']
    expect(postMessage.mock.calls.map(([data]) => JSON.parse(data))).toEqual(pages.map(page => ({ type: 'navigate', page })))
  })

  it('puts the parallel work behind a pill in the session bar, once there is some', async () => {
    seed({
      tabs: [{ sessionId: 's-login', title: 'Fix login i18n', type: 'session', status: 'idle' }],
      activeTabId: 's-login',
    })
    renderShell()
    expect(screen.queryByTestId('mobile-activity-pill')).not.toBeInTheDocument()

    act(() => useActivityPanelStore.getState().setMobileSummary('s-login', { visible: true, count: 3 }))
    const pill = screen.getByTestId('mobile-activity-pill')
    expect(pill).toHaveTextContent('mobile.activity.inProgress:{"count":3}')

    fireEvent.click(pill)
    expect(useActivityPanelStore.getState().isOpen('s-login')).toBe(true)
    act(() => useActivityPanelStore.getState().close())
  })

  it('pins from the long-press menu and keeps each row in one group', async () => {
    renderShell()
    const row = (await screen.findByText('Draft release notes')).closest('button')!
    vi.useFakeTimers()
    fireEvent.pointerDown(row, { pointerType: 'touch', isPrimary: true, clientX: 1, clientY: 1 })
    act(() => { vi.advanceTimersByTime(LONG_PRESS_DELAY_MS) })
    fireEvent.pointerUp(row)
    vi.useRealTimers()
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.pinSession' }))
    await waitFor(() => expect(mocks.pinSession).toHaveBeenCalledWith('s-release', true))
    const list = screen.getByTestId('mobile-session-list')
    expect(within(list).getAllByRole('heading')[0]).toHaveTextContent('mobile.group.pinned')
    expect(within(list).getAllByText('Draft release notes')).toHaveLength(1)
  })

  it.each(['scrim', 'menu item', 'neighbouring row'])('ignores the long-press release retargeted to the %s', async target => {
    renderShell()
    const row = (await screen.findByText('Fix login i18n')).closest('button')!
    vi.useFakeTimers()
    fireEvent.pointerDown(row, { pointerType: 'touch', isPrimary: true })
    act(() => { vi.advanceTimersByTime(LONG_PRESS_DELAY_MS) })
    const actions = screen.getByTestId('mobile-session-actions')
    const scrim = actions.parentElement!
    const rename = within(actions).getByRole('menuitem', { name: 'common.rename' })
    const releaseTarget = target === 'scrim' ? scrim : target === 'menu item' ? rename : screen.getByText('Draft release notes')
    fireEvent.pointerUp(row)
    fireEvent.click(releaseTarget, { detail: 1 })
    vi.useRealTimers()
    expect(actions).toBeVisible()
    expect(connectToSession).not.toHaveBeenCalled()
    fireEvent.pointerDown(scrim)
    fireEvent.pointerUp(scrim)
    fireEvent.click(scrim, { detail: 1 })
    expect(actions).not.toBeInTheDocument()
    fireEvent.pointerDown(row)
    fireEvent.pointerUp(row)
    fireEvent.click(row, { detail: 1 })
    expect(connectToSession).toHaveBeenCalledExactlyOnceWith('s-login')
  })

  it('closes the top session sheet before the tablet route and keeps only one guard', async () => {
    seed({
      tabs: [{ sessionId: 's-login', title: 'Fix login i18n', type: 'session', status: 'idle' }],
      activeTabId: 's-login',
    })
    renderShell('tablet')
    const guardedLength = window.history.length
    fireEvent.contextMenu(await screen.findByText('Draft release notes'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'common.rename' }))
    expect(screen.getByTestId('mobile-session-rename')).toBeVisible()
    await systemBack()
    expect(screen.queryByTestId('mobile-session-rename')).toBeNull()
    expect(useTabStore.getState().activeTabId).toBe('s-login')
    expect(renameSession).not.toHaveBeenCalled()
    expect(window.history.length).toBe(guardedLength)
    await systemBack()
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(window.history.state).toBeNull()
  })

  it('allows keyboard activation of the original row after a retargeted release and Escape', async () => {
    renderShell()
    const row = (await screen.findByText('Fix login i18n')).closest('button')!
    row.focus()
    vi.useFakeTimers()
    fireEvent.pointerDown(row, { pointerType: 'touch' })
    act(() => { vi.advanceTimersByTime(LONG_PRESS_DELAY_MS) })
    fireEvent.pointerUp(row)
    const actions = screen.getByTestId('mobile-session-actions')
    fireEvent.click(actions.parentElement!, { detail: 1 })
    fireEvent.keyDown(actions, { key: 'Escape' })
    vi.useRealTimers()
    expect(row).toHaveFocus()
    fireEvent.click(row, { detail: 0 })
    expect(connectToSession).toHaveBeenCalledExactlyOnceWith('s-login')
  })

  it('reopens actions during an explicit close without leaving history above the list', async () => {
    renderShell()
    const row = await screen.findByText('Fix login i18n')
    fireEvent.contextMenu(row)
    await waitFor(() => expect(window.history.state).toEqual({ agentMatesMobileGuard: true }))
    const guardedLength = window.history.length
    const popped = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }))
    fireEvent.click(screen.getByRole('button', { name: 'common.close' }))
    await act(async () => { await Promise.resolve() })
    fireEvent.contextMenu(screen.getByText('Draft release notes'))
    await act(async () => { await popped })
    expect(screen.getByRole('dialog', { name: 'Draft release notes' })).toBeVisible()
    expect(window.history.length).toBe(guardedLength)
    await systemBack()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(window.history.state).toBeNull()
  })

  it('renames a session from the press-and-hold sheet', async () => {
    renderShell()
    const row = (await screen.findByText('Fix login i18n')).closest('button')!

    vi.useFakeTimers()
    fireEvent.pointerDown(row, { pointerType: 'touch', isPrimary: true, clientX: 5, clientY: 5 })
    act(() => { vi.advanceTimersByTime(LONG_PRESS_DELAY_MS) })
    fireEvent.pointerUp(row)
    fireEvent.click(row)
    vi.useRealTimers()

    // The press opened the sheet, not the session underneath it.
    expect(useTabStore.getState().activeTabId).toBeNull()
    const sheet = screen.getByTestId('mobile-session-actions')
    fireEvent.click(within(sheet).getByRole('menuitem', { name: 'common.rename' }))

    const field = within(screen.getByTestId('mobile-session-rename')).getByRole('textbox')
    expect(screen.getByRole('button', { name: 'common.save' })).toHaveClass('min-h-11')
    expect(screen.getByRole('button', { name: 'common.cancel' })).toHaveClass('min-h-11')
    fireEvent.change(field, { target: { value: 'Login copy in five languages' } })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => expect(renameSession).toHaveBeenCalledWith('s-login', 'Login copy in five languages'))
  })

  it.each(['late success', 'late failure', 'abort'])('ignores a mobile deletion %s without closing or retrying', async outcome => {
    seed({ tabs: [{ sessionId: 's-login', title: 'Fix login i18n', type: 'session', status: 'idle' }] })
    const before = useUIStore.getState().toasts
    deleteSession.mockImplementationOnce(async () => {
      if (outcome === 'abort') throw new DOMException('Expired', 'AbortError')
      endConnection()
      if (outcome === 'late failure') throw new Error('Unavailable')
      return undefined
    })
    renderShell()
    const row = (await screen.findByText('Fix login i18n')).closest('button')!
    fireEvent.contextMenu(row)
    fireEvent.click(within(screen.getByTestId('mobile-session-actions')).getByRole('menuitem', { name: 'common.delete' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.delete' }))
    })

    expect(deleteSession.mock.calls).toEqual([['s-login']])
    expect(disconnectSession).not.toHaveBeenCalled()
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['s-login'])
    expect(useUIStore.getState().toasts).toEqual(before)
  })

  it('deletes a session after confirming, and lets go of its socket and tab', async () => {
    seed({ tabs: [{ sessionId: 's-login', title: 'Fix login i18n', type: 'session', status: 'idle' }] })
    renderShell()
    const row = (await screen.findByText('Fix login i18n')).closest('button')!

    fireEvent.contextMenu(row)
    fireEvent.click(within(screen.getByTestId('mobile-session-actions')).getByRole('menuitem', { name: 'common.delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }))

    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith('s-login'))
    await waitFor(() => expect(disconnectSession).toHaveBeenCalledWith('s-login'))
    expect(useTabStore.getState().tabs).toHaveLength(0)
  })
})
