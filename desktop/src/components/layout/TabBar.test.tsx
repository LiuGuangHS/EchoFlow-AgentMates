import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import '@testing-library/jest-dom'
import type { TeamPlanRecord } from '../../../../src/shared/teamPlan'
import type { PerSessionState } from '../../stores/chatStore'
import type { BackgroundAgentTask, ChatState, ServerMessage, UIMessage } from '../../types/chat'
import type { TeamWorkbenchSessionTimeline, TeamWorkbenchTask, TeamWorkbenchTimeline } from '../../types/team'
import type { WorkflowRun } from '../../types/workflow'
import { browserHost } from '../../lib/desktopHost/browserHost'
import { TOUCH_H5_ATTRIBUTE } from '@/lib/touchH5'
import { LONG_PRESS_DELAY_MS } from '@/hooks/useLongPress'
import { tabChipClass } from '@/components/ui/tabChip'

type ToolUseMessage = Extract<UIMessage, { type: 'tool_use' }>

const startDraggingMock = vi.hoisted(() => vi.fn(() => Promise.resolve()))
const windowControlsMock = vi.hoisted(() => ({
  show: true,
}))
const scrollIntoViewMock = vi.hoisted(() => vi.fn())
const openProjectMenuMock = vi.hoisted(() => ({
  paths: [] as Array<string | null | undefined>,
}))
const sessionsApiMock = vi.hoisted(() => ({
  batchDelete: vi.fn(),
  branch: vi.fn(),
  create: vi.fn(),
  getLiveStatus: vi.fn<typeof import('../../api/sessions').sessionsApi.getLiveStatus>(),
  list: vi.fn(),
  rename: vi.fn(),
  delete: vi.fn(() => Promise.resolve()),
  discardPlaceholder: vi.fn(() => Promise.resolve()),
}))
const teamsApiMock = vi.hoisted(() => ({
  getWorkbenchForSession: vi.fn<() => Promise<TeamWorkbenchSessionTimeline>>(),
}))

// The strip re-reveals a clipped active tab from its ResizeObserver, so the
// tests have to be able to fire one. jsdom lays nothing out, so the geometry
// the guard reads has to be stubbed alongside it.
const resizeObserverCallbacks = new Set<ResizeObserverCallback>()

function stubRect(element: Element, left: number, right: number) {
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left,
      right,
      width: right - left,
      top: 0,
      bottom: 46,
      height: 46,
      x: left,
      y: 0,
      toJSON: () => ({}),
    }),
  })
}

function fireStripResize() {
  act(() => {
    for (const callback of [...resizeObserverCallbacks]) {
      callback([], {} as ResizeObserver)
    }
  })
}

function makeChatSession(chatState: ChatState, overrides: Partial<PerSessionState> = {}): PerSessionState {
  return {
    messages: [],
    chatState,
    connectionState: 'connected',
    streamingText: '',
    streamingToolInput: '',
    activeToolUseId: null,
    activeToolName: null,
    activeThinkingId: null,
    pendingPermission: null,
    pendingComputerUsePermission: null,
    tokenUsage: { input_tokens: 0, output_tokens: 0 },
    streamingResponseChars: 0,
    elapsedSeconds: 0,
    statusVerb: '',
    slashCommands: [],
    agentTaskNotifications: {},
    backgroundAgentTasks: {},
    activeGoal: null,
    elapsedTimer: null,
    composerPrefill: null,
    composerDraft: null,
    ...overrides,
  }
}

function makeBackgroundTask(
  taskId: string,
  overrides: Partial<BackgroundAgentTask> = {},
): BackgroundAgentTask {
  return {
    taskId,
    toolUseId: `tool-${taskId}`,
    status: 'running',
    taskType: 'local_bash',
    description: `Task ${taskId}`,
    startedAt: 1,
    updatedAt: 2,
    ...overrides,
  }
}

function makeSessionWithTasks(chatState: ChatState, tasks: BackgroundAgentTask[]): PerSessionState {
  return {
    ...makeChatSession(chatState),
    backgroundAgentTasks: Object.fromEntries(tasks.map((task) => [task.taskId, task])),
  }
}

const completedTodoWriteMessage = (overrides: Partial<ToolUseMessage> = {}): UIMessage => ({
  id: 'todo-1',
  type: 'tool_use',
  toolName: 'TodoWrite',
  toolUseId: 'todo-1',
  input: {
    todos: [
      { content: 'Review existing implementation', status: 'completed' },
    ],
  },
  timestamp: 1000,
  ...overrides,
})

function teamWorkbenchTimeline(
  sessionId: string,
  options: { leadSessionId?: string; tasks?: TeamWorkbenchTask[] } = {},
): TeamWorkbenchTimeline {
  return {
    teamName: 'review-team',
    loading: false,
    error: null,
    snapshots: [{
      version: 'v1',
      generatedAt: '2026-08-08T00:00:00.000Z',
      team: {
        name: 'review-team',
        leadAgentId: 'lead',
        leadSessionId: options.leadSessionId ?? sessionId,
        createdAt: '2026-08-08T00:00:00.000Z',
        members: [
          { agentId: 'lead', role: 'Lead', status: 'running' },
          { agentId: 'security', role: 'Security reviewer', status: 'running' },
        ],
      },
      tasks: options.tasks ?? [],
      messages: [],
    }],
  }
}

vi.mock('../../i18n', () => {
  const t = (key: string, params?: Record<string, string | number>) => {
    const translations: Record<string, string> = {
      'sidebar.extensions': 'Extension Market',
      'sidebar.sessionNeedsAttention': 'Waiting for your approval',
      'workspace.tabMenu': 'Tab actions',
      'tabs.close': 'Close',
      'tabs.closeOthers': 'Close Others',
      'tabs.closeLeft': 'Close Left',
      'tabs.closeRight': 'Close Right',
      'tabs.closeIdle': 'Close Idle Sessions',
      'tabs.closeIdleFailed': 'Could not check session activity. Try again.',
      'tabs.closeAll': 'Close All',
      'tabs.reopenClosed': 'Reopen Closed Tab',
      'tabs.closeConfirmTitle': 'Session Running',
      'tabs.closeConfirmMessage': 'Still running',
      'tabs.closeConfirmKeep': 'Keep Running',
      'tabs.closeConfirmStop': 'Stop & Close',
      'tabs.closeAllConfirmTitle': 'Sessions Running',
      'tabs.closeAllConfirmMessage': '{count} sessions still running',
      'tabs.closeAllConfirmStop': 'Stop All & Close',
      'tabs.sessionRunning': 'Session running',
      'tabs.openTerminal': 'Open Terminal',
      'workspace.controls.toggleBottom': 'Toggle bottom panel',
      'workspace.controls.toggleSide': 'Show/hide side panel',
      'tabs.showWorkspace': 'Show Workspace',
      'tabs.hideWorkspace': 'Hide Workspace',
      'tabs.showBrowser': 'Show Browser',
      'tabs.hideBrowser': 'Hide Browser',
      'agentTeams.hideReport': 'Hide Agent Teams Run Report',
      'tabs.scrollLeft': 'Scroll tabs left',
      'tabs.scrollRight': 'Scroll tabs right',
      'tabs.jumpToAttention': 'Jump to the next waiting session ({count} waiting)',
      'tabs.closeTab': 'Close {title}',
      'tabs.untitled': 'Untitled',
      'settings.title': 'Localized Settings',
      'openProject.openProject': 'Open project',
      'openProject.openIn': 'Open in {target}',
      'openProject.openFailed': 'Could not open project',
      'common.cancel': 'Cancel',
      'common.close': 'Close',
      'session.activity.title': 'Activity',
    }

    let text = translations[key] ?? key
    if (params) {
      for (const [paramKey, paramValue] of Object.entries(params)) {
        text = text.replace(new RegExp(`\\{${paramKey}\\}`, 'g'), String(paramValue))
      }
    }
    return text
  }
  return { t, useTranslation: () => t }
})

vi.mock('../../api/sessions', () => ({
  sessionsApi: sessionsApiMock,
}))

vi.mock('../../api/teams', () => ({
  teamsApi: teamsApiMock,
}))

vi.mock('./OpenProjectMenu', () => ({
  OpenProjectMenu: ({ path }: { path: string | null | undefined }) => {
    if (!path) return null
    openProjectMenuMock.paths.push(path)
    return <div data-testid="open-project-menu">{path}</div>
  },
}))

vi.mock('./WindowControls', () => ({
  WindowControls: () => (windowControlsMock.show ? <div data-testid="window-controls" /> : null),
  get showWindowControls() {
    return windowControlsMock.show
  },
}))

describe('TabBar', () => {
  const installElectronDesktopHost = () => {
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        windowControls: true,
      },
      window: {
        ...browserHost.window,
        startDragging: startDraggingMock,
      },
    }
  }

  beforeEach(() => {
    resizeObserverCallbacks.clear()

    class ResizeObserverMock {
      constructor(private readonly callback: ResizeObserverCallback) {
        resizeObserverCallbacks.add(callback)
      }

      observe(_target: Element) {}

      disconnect() {
        resizeObserverCallbacks.delete(this.callback)
      }

      unobserve() {}
    }

    Object.defineProperty(window, 'ResizeObserver', {
      configurable: true,
      value: ResizeObserverMock,
    })

    installElectronDesktopHost()

    Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoViewMock,
    })

    startDraggingMock.mockClear()
    scrollIntoViewMock.mockClear()
    openProjectMenuMock.paths = []
    sessionsApiMock.delete.mockClear()
    sessionsApiMock.delete.mockResolvedValue(undefined)
    sessionsApiMock.discardPlaceholder.mockClear()
    teamsApiMock.getWorkbenchForSession.mockReset()
    windowControlsMock.show = true
    vi.resetModules()
  })

  afterEach(async () => {
    cleanup()

    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useActivityPanelStore } = await import('../../stores/activityPanelStore')
    const { useCLITaskStore } = await import('../../stores/cliTaskStore')
    const { useTeamStore } = await import('../../stores/teamStore')
    const { useWorkflowStore } = await import('../../stores/workflowStore')
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const { useUIStore } = await import('../../stores/uiStore')

    useTabStore.setState({ tabs: [], activeTabId: null })
    useChatStore.setState({
      sessions: {},
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useSessionStore.setState({
      sessions: [],
      teamReviews: [],
      activeSessionId: null,
      isLoading: false,
      error: null,
      isBatchMode: false,
      selectedSessionIds: new Set(),
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true)
    useActivityPanelStore.setState(useActivityPanelStore.getInitialState(), true)
    useCLITaskStore.setState(useCLITaskStore.getInitialState(), true)
    useTeamStore.setState(useTeamStore.getInitialState(), true)
    useWorkflowStore.setState({ runs: {} })
    useUIStore.setState({ newSessionDraft: null, draftWorkspaceRequest: null })

    Reflect.deleteProperty(window, 'desktopHost')
  })

  it('keeps long titles, horizontal scrolling and background close independently reachable on touch', async () => {
    window.desktopHost = browserHost
    const phone = await import('../../lib/phoneWorkspace')
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, 'true')
    try {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const title = 'Long session title '.repeat(24) + 'end'
      const disconnectSession = vi.fn()
      useChatStore.setState({ sessions: {}, disconnectSession })
      useTabStore.setState({
        tabs: [
          { sessionId: 'first', title: 'First', type: 'session', status: 'idle' },
          { sessionId: 'second', title, type: 'session', status: 'idle' },
          { sessionId: 'third', title: 'Third', type: 'session', status: 'idle' },
        ],
        activeTabId: 'first',
      })
      render(<TabBar />)
      const strip = screen.getByTestId('tab-bar-scroll-region')
      expect(screen.getByTestId('tab-bar')).toHaveClass('session-tabs')
      expect(strip).toHaveClass('overflow-x-auto')
      Object.defineProperties(strip, {
        scrollLeft: { configurable: true, value: 100 },
        clientWidth: { configurable: true, value: 160 },
        scrollWidth: { configurable: true, value: 600 },
      })
      fireEvent.touchMove(strip)
      fireEvent.scroll(strip)
      for (const name of ['Scroll tabs left', 'Scroll tabs right']) {
        expect(screen.getByRole('button', { name })).toHaveClass('w-11', 'session-tabs-scroll')
      }
      const select = screen.getByRole('button', { name: title })
      const close = screen.getByRole('button', { name: 'Close ' + title })
      expect(select).toHaveClass('min-w-11', 'h-11')
      expect(within(select).getByText(title)).toHaveClass('truncate')
      expect(select).not.toContainElement(close)
      expect(close).toHaveClass('h-11', 'w-11')
      expect(close.parentElement).not.toHaveClass('opacity-0')
      fireEvent.click(select)
      expect(useTabStore.getState().activeTabId).toBe('second')
      expect(disconnectSession).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Close Third' }))
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('third')
      expect(useTabStore.getState().activeTabId).toBe('second')
      expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['first', 'second'])
      fireEvent.click(close)
      expect(useTabStore.getState().activeTabId).toBe('first')
    } finally {
      document.documentElement.removeAttribute(TOUCH_H5_ATTRIBUTE)
      host.mockRestore()
    }
  })

  it('opens the active phone session tree and keeps the native picker as the fallback when the dock is full', async () => {
    window.desktopHost = browserHost
    vi.stubEnv('MODE', 'phone-workspace')
    const phone = await import('../../lib/phoneWorkspace')
    const messages: unknown[] = []
    const workspace = new phone.PhoneWorkspace({ postMessage: raw => messages.push(JSON.parse(raw)) })
    workspace.connected = true
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'
    try {
      const { TabBar } = await import('./TabBar')
      const { WorkspaceHeaderProvider } = await import('./WorkspaceHeaderContext')
      const { useTabStore } = await import('../../stores/tabStore')
      useTabStore.setState({ tabs: [{ sessionId, title: 'Main', type: 'session', status: 'idle' }], activeTabId: sessionId })
      render(<WorkspaceHeaderProvider><TabBar /></WorkspaceHeaderProvider>)
      const files = screen.getByRole('button', { name: 'workspace.launcher.files' })
      fireEvent.click(files)
      expect(useWorkspaceStore.getState().getActiveTab(sessionId, 'side')).toMatchObject({ kind: 'file', path: '', preview: true })
      expect(screen.queryByTestId('workspace-header-slot')).not.toBeInTheDocument()
      expect(screen.queryByTestId('workspace-toggle-bottom')).not.toBeInTheDocument()
      expect(messages).toEqual([])
      act(() => useWorkspaceStore.getState().setLayout(sessionId, 'hidden'))
      vi.spyOn(useWorkspaceStore.getState(), 'openTarget').mockReturnValueOnce(null)
      fireEvent.click(files)
      expect(messages).toEqual([{ type: 'files', sessionId }])
    } finally {
      host.mockRestore()
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
    }
  })

  it('opens phone files for the current session and hides the action outside sessions', async () => {
    window.desktopHost = browserHost
    const phone = await import('../../lib/phoneWorkspace')
    const messages: unknown[] = []
    const workspace = new phone.PhoneWorkspace({ postMessage: raw => messages.push(JSON.parse(raw)) })
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    try {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      useTabStore.setState({
        tabs: [
          { sessionId: 'first', title: 'First', type: 'session', status: 'idle' },
          { sessionId: 'second', title: 'Second', type: 'session', status: 'idle' },
        ],
        activeTabId: 'first',
      })
      render(<TabBar />)
      const files = { name: 'workspace.launcher.files' }
      fireEvent.click(screen.getByRole('button', files))
      act(() => useTabStore.setState({ activeTabId: 'second' }))
      fireEvent.click(screen.getByRole('button', files))
      expect(messages).toEqual([
        { type: 'files', sessionId: 'first' },
        { type: 'files', sessionId: 'second' },
      ])
      act(() => useTabStore.setState({ tabs: [], activeTabId: null }))
      expect(screen.queryByRole('button', files)).not.toBeInTheDocument()
    } finally {
      host.mockRestore()
    }
  })

  it('owns the workspace layout controls in the window header and preserves resources across layout changes', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const sessionId = 'layout-session'
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Layout session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    render(<TabBar />)

    const side = screen.getByTestId('workspace-toggle-side')
    const bottom = screen.getByTestId('workspace-toggle-bottom')
    expect(screen.getByTestId('tab-bar')).toContainElement(side)
    expect(screen.getByTestId('tab-bar')).toContainElement(bottom)
    expect(screen.queryByTestId('workspace-toggle-fullscreen')).not.toBeInTheDocument()
    expect(document.querySelectorAll('[data-workspace-focus="side-toggle"]')).toHaveLength(1)
    expect(document.querySelectorAll('[data-workspace-focus="bottom-toggle"]')).toHaveLength(1)

    fireEvent.click(side)
    act(() => {
      useWorkspaceStore.getState().openTarget(sessionId, { kind: 'browser', url: 'https://fixture.test' })
      useWorkspaceStore.getState().openTarget(sessionId, { kind: 'file', path: 'README.md' })
    })
    fireEvent.click(bottom)
    const before = useWorkspaceStore.getState().getSession(sessionId).tabs
    expect(before).toHaveLength(3)
    expect(screen.getByTestId('tab-bar')).toContainElement(screen.getByTestId('workspace-toggle-fullscreen'))
    fireEvent.click(screen.getByTestId('workspace-toggle-fullscreen'))
    expect(useWorkspaceStore.getState().getSession(sessionId).layout).toBe('full')
    fireEvent.click(screen.getByTestId('workspace-toggle-fullscreen'))
    expect(useWorkspaceStore.getState().getSession(sessionId).layout).toBe('split')
    fireEvent.click(side)
    expect(useWorkspaceStore.getState().getSession(sessionId).layout).toBe('hidden')
    fireEvent.click(side)
    fireEvent.click(bottom)
    fireEvent.click(bottom)
    expect(useWorkspaceStore.getState().getSession(sessionId).tabs).toEqual(before)

    act(() => {
      useTabStore.setState({ activeTabId: 'second-session' })
    })
    expect(side).toHaveAttribute('aria-pressed', 'false')
    expect(bottom).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(side)
    expect(useWorkspaceStore.getState().getSession('second-session').layout).toBe('split')
    expect(useWorkspaceStore.getState().getSession(sessionId).tabs).toEqual(before)
  })

  it('offers the project and workspace entry points on the retained new-session draft', async () => {
    const { TabBar } = await import('./TabBar')
    const { useUIStore } = await import('../../stores/uiStore')
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    useUIStore.setState({
      newSessionDraft: { workDir: '/repo/project', revision: 7, hasContent: false },
      draftWorkspaceRequest: null,
    })
    render(<TabBar />)

    expect(screen.getByTestId('open-project-menu')).toHaveTextContent('/repo/project')
    const side = screen.getByTestId('workspace-toggle-side')
    const bottom = screen.getByTestId('workspace-toggle-bottom')
    expect(screen.queryByTestId('workspace-toggle-fullscreen')).not.toBeInTheDocument()

    fireEvent.click(side)
    fireEvent.click(bottom)

    // The draft has no session yet, so the controls only record the intent.
    expect(useUIStore.getState().draftWorkspaceRequest).toMatchObject({
      action: 'toggle-bottom',
      revision: 7,
    })
    expect(useWorkspaceStore.getState().bySession).toEqual({})
  })

  it('keeps the draft workspace controls when the draft has no project yet', async () => {
    const { TabBar } = await import('./TabBar')
    const { useUIStore } = await import('../../stores/uiStore')
    useUIStore.setState({
      newSessionDraft: { workDir: '', revision: 8, hasContent: false },
      draftWorkspaceRequest: null,
    })
    render(<TabBar />)

    expect(screen.queryByTestId('open-project-menu')).not.toBeInTheDocument()
    expect(screen.getByTestId('workspace-toggle-side')).toBeInTheDocument()
    expect(screen.getByTestId('workspace-toggle-bottom')).toBeInTheDocument()
  })

  it('hides the activity button for no-activity chat session tabs', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const sessionId = 'session-1'

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Chat', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Chat', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: {
        [sessionId]: makeChatSession('idle'),
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()
  })

  it('keeps the activity button available for a persisted workflow-only run', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useWorkflowStore } = await import('../../stores/workflowStore')
    const sessionId = 'workflow-only-session'
    const workflowRun: WorkflowRun = {
      taskId: 'workflow-task',
      sourceSessionId: sessionId,
      sessionId,
      workflowName: 'review-flow',
      status: 'completed',
      startedAt: 1000,
      updatedAt: 2000,
      agentCount: 1,
      totalTokens: 42,
      toolCalls: 1,
      progress: [
        { type: 'workflow_phase', index: 1, title: 'Review' },
        {
          type: 'workflow_agent',
          index: 1,
          label: 'Review the shared surface',
          state: 'done',
          phaseIndex: 1,
          phaseTitle: 'Review',
          agentId: 'workflow-agent-1',
        },
      ],
    }

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Workflow session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Workflow session', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: { [sessionId]: makeChatSession('idle') },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useWorkflowStore.setState({ runs: { workflow: workflowRun } })

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.getByRole('button', { name: /activity/i })).toBeInTheDocument()
  })

  it('routes Agent Teams tasks to the workbench while keeping lead TodoWrite activity', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useTeamStore } = await import('../../stores/teamStore')
    const sessionId = 'team-task-ownership-session'

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Team lead', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Team lead', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: { [sessionId]: makeChatSession('idle') },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useTeamStore.setState({
      workbenchesBySession: {
        [sessionId]: teamWorkbenchTimeline(sessionId),
      },
    } as Partial<ReturnType<typeof useTeamStore.getState>>)

    const handleServerMessage = useChatStore.getState().handleServerMessage
    handleServerMessage(sessionId, {
      type: 'tool_use_complete',
      toolName: 'TaskCreate',
      toolUseId: 'team-task-create',
      input: { subject: 'Review shared auth task' },
    })

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()

    act(() => {
      handleServerMessage(sessionId, {
        type: 'tool_use_complete',
        toolName: 'TodoWrite',
        toolUseId: 'lead-personal-todo',
        input: {
          todos: [{ content: 'Summarize team delivery', status: 'in_progress' }],
        },
      })
    })

    expect(screen.getByRole('button', { name: /activity/i })).toBeInTheDocument()
  })

  it('keeps an owned Team DAG, roster, and member spawn out of Activity while preserving a direct SubAgent', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useTeamStore } = await import('../../stores/teamStore')
    const sessionId = 'completed-team-activity-session'
    const timeline = teamWorkbenchTimeline(sessionId, {
      tasks: [{
        id: 'A',
        subject: 'Review shared surface',
        description: '',
        status: 'completed',
        blocks: [],
        blockedBy: [],
        taskListId: 'review-team',
      }],
    })

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Team lead', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Team lead', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: { [sessionId]: makeChatSession('idle') },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    teamsApiMock.getWorkbenchForSession.mockResolvedValueOnce({
      sessionId,
      teamName: timeline.teamName,
      snapshots: timeline.snapshots,
      source: 'live',
    })

    await act(async () => {
      await useTeamStore.getState().fetchTeamForSession(sessionId, { force: true })
      const handleServerMessage = useChatStore.getState().handleServerMessage
      handleServerMessage(sessionId, {
        type: 'tool_use_complete',
        toolName: 'Agent',
        toolUseId: 'team-member-spawn',
        input: {
          team_name: timeline.teamName,
          name: 'late-reviewer',
          description: 'Review the shared Team DAG',
        },
      })
      handleServerMessage(sessionId, {
        type: 'tool_result',
        toolUseId: 'team-member-spawn',
        content: 'Agent launched successfully',
        isError: false,
      })
    })

    render(<TabBar />)

    // All three inputs belong to the Agent Teams workbench, not the lead run:
    // its canonical DAG, its member roster, and the transcript launch row.
    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()
    expect(screen.queryByTestId('session-activity-badge')).not.toBeInTheDocument()

    act(() => {
      useChatStore.getState().handleServerMessage(sessionId, {
        type: 'tool_use_complete',
        toolName: 'Agent',
        toolUseId: 'direct-subagent-spawn',
        input: { description: 'Inspect a main-session seam' },
      })
    })

    // This proves Team filtering did not disable Activity wholesale: a direct
    // SubAgent spawned by the main session still owns a row there.
    expect(screen.getByRole('button', { name: /activity/i })).toBeInTheDocument()
  })

  it('hides the activity button for output-only activity rows', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const sessionId = 'session-1'
    const chatSession = makeChatSession('idle')
    chatSession.agentTaskNotifications = {
      'bash-tool-1': {
        taskId: 'bg-bash-1',
        toolUseId: 'bash-tool-1',
        status: 'completed',
        summary: 'Task completed',
        outputFile: '/tmp/bg-test.log',
      },
    }

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Chat', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Chat', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: {
        [sessionId]: chatSession,
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()
    expect(screen.queryByTestId('session-activity-badge')).not.toBeInTheDocument()
  })

  it('shows the activity button for completed TodoWrite history and hides it while the workspace is open', async () => {
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const sessionId = 'session-1'
    const chatSession = makeChatSession('idle')
    chatSession.messages = [completedTodoWriteMessage()]

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Chat', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Chat', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: {
        [sessionId]: chatSession,
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.getByRole('button', { name: /activity/i })).toBeInTheDocument()
    expect(screen.queryByTestId('session-activity-badge')).not.toBeInTheDocument()

    act(() => {
      useWorkspaceStore.getState().openTarget(sessionId, { kind: 'file', path: 'a.ts' })
    })

    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()
  })

  it('does not re-derive Activity when another session streams (#1480)', async () => {
    // The strip derived Activity inside a store selector, and selectors run on
    // every update of every session. Each token of a background run cost one
    // pass over the on-screen session's whole transcript.
    const actual = await vi.importActual<typeof import('../activity/sessionActivityModel')>('../activity/sessionActivityModel')
    const derivedFor = vi.fn<(sessionId: string) => void>()
    vi.doMock('../activity/sessionActivityModel', () => ({
      ...actual,
      buildMainSessionActivityModel: (input: Parameters<typeof actual.buildMainSessionActivityModel>[0]) => {
        derivedFor(input.sessionId)
        return actual.buildMainSessionActivityModel(input)
      },
      getMainSessionActivityModel: (input: Parameters<typeof actual.getMainSessionActivityModel>[0]) => {
        derivedFor(input.sessionId)
        return actual.getMainSessionActivityModel(input)
      },
    }))
    try {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const onScreen = makeChatSession('idle')
      onScreen.messages = [completedTodoWriteMessage()]
      useTabStore.setState({
        tabs: [
          { sessionId: 'session-1', title: 'On screen', type: 'session', status: 'idle' },
          { sessionId: 'session-2', title: 'Background', type: 'session', status: 'running' },
        ],
        activeTabId: 'session-1',
      })
      useChatStore.setState({
        sessions: { 'session-1': onScreen, 'session-2': makeChatSession('streaming') },
        disconnectSession: vi.fn(),
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      await act(async () => {
        render(<TabBar />)
      })
      expect(screen.getByRole('button', { name: /activity/i })).toBeInTheDocument()

      derivedFor.mockClear()
      for (const chunk of ['Adding', 'Adding vehicle', 'Adding vehicle 401']) {
        act(() => {
          useChatStore.setState((state) => ({
            sessions: {
              ...state.sessions,
              'session-2': { ...state.sessions['session-2']!, streamingText: chunk },
            },
          }))
        })
      }
      expect(derivedFor).not.toHaveBeenCalled()

      // The on-screen session still drives it: clearing its history hides the button.
      act(() => {
        useChatStore.setState((state) => ({
          sessions: { ...state.sessions, 'session-1': { ...state.sessions['session-1']!, messages: [] } },
        }))
      })
      expect(derivedFor).toHaveBeenCalledWith('session-1')
      expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()
    } finally {
      vi.doUnmock('../activity/sessionActivityModel')
    }
  })

  it('shows the activity button for a background task that starts after mount', async () => {
    // The strip derives Activity from inputs it selects one by one, so each of
    // them has to reach the derivation when it changes on its own.
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    useTabStore.setState({
      tabs: [{ sessionId: 'session-1', title: 'Chat', type: 'session', status: 'idle' }],
      activeTabId: 'session-1',
    })
    useChatStore.setState({
      sessions: { 'session-1': makeChatSession('idle') },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })
    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()

    // Only the task record changes: the transcript array keeps its identity.
    const withTasks = (tasks: BackgroundAgentTask[]) => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          'session-1': {
            ...state.sessions['session-1']!,
            backgroundAgentTasks: Object.fromEntries(tasks.map((task) => [task.taskId, task])),
          },
        },
      }))
    }
    act(() => withTasks([makeBackgroundTask('bg-1', { taskType: 'local_agent' })]))
    expect(screen.getByRole('button', { name: /activity/i })).toBeInTheDocument()

    act(() => withTasks([]))
    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()
  })

  it('shows the activity button without a numeric badge for running or failed activity', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useActivityPanelStore } = await import('../../stores/activityPanelStore')
    const sessionId = 'session-1'
    const chatSession = makeChatSession('idle')
    chatSession.backgroundAgentTasks = {
      'agent-1': {
        taskId: 'agent-1',
        toolUseId: 'tool-1',
        status: 'running',
        taskType: 'local_agent',
        description: 'Explore',
        startedAt: 1,
        updatedAt: 2,
      },
      'agent-2': {
        taskId: 'agent-2',
        toolUseId: 'tool-2',
        status: 'failed',
        taskType: 'local_agent',
        description: 'Report',
        startedAt: 3,
        updatedAt: 4,
      },
    }

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Chat', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Chat', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: {
        [sessionId]: chatSession,
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const button = screen.getByRole('button', { name: /activity/i })
    expect(button).toBeInTheDocument()
    expect(screen.queryByTestId('session-activity-badge')).not.toBeInTheDocument()
    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(false)
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(button).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(button)

    expect(button).toHaveAttribute('data-active', 'true')
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(true)
  })

  it('leaves the team entry to the session-header strip', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useTeamStore } = await import('../../stores/teamStore')
    const sessionId = 'session-team'

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Team Chat', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Team Chat', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: {
        [sessionId]: makeChatSession('idle'),
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useTeamStore.setState({
      activeTeam: {
        name: 'review-team',
        leadAgentId: 'lead',
        leadSessionId: sessionId,
        members: [
          { agentId: 'lead', role: 'Lead', status: 'running' },
          { agentId: 'security', role: 'Security reviewer', status: 'running' },
        ],
      },
      workbenchesBySession: {
        [sessionId]: teamWorkbenchTimeline(sessionId),
      },
    } as Partial<ReturnType<typeof useTeamStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    // The toolbar carries no team toggle of its own — AgentTeamsStrip in the
    // session header owns that entry, under the very same condition.
    expect(screen.queryByRole('button', { name: /Agent Teams/i })).not.toBeInTheDocument()
    // A team existing is not a reason to take over the right-hand slot, so the
    // workspace entry stays reachable.
    expect(screen.getByRole('button', { name: 'Show Workspace' })).toBeInTheDocument()

    expect(useTeamStore.getState().workbenchesBySession[sessionId]?.snapshots).toHaveLength(1)
  })

  it('opens the workspace panel without mutating the team workbench timeline', async () => {
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useTeamStore } = await import('../../stores/teamStore')
    const sessionId = 'session-team'

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Team Chat', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Team Chat', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: { [sessionId]: makeChatSession('idle') },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useTeamStore.setState({
      workbenchesBySession: { [sessionId]: teamWorkbenchTimeline(sessionId) },
    } as Partial<ReturnType<typeof useTeamStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Show Workspace' }))

    expect(useWorkspaceStore.getState().getSession(sessionId).layout).not.toBe('hidden')
    expect(useTeamStore.getState().workbenchesBySession[sessionId]?.snapshots).toHaveLength(1)
  })

  it('hides team-only activity when the active team belongs to another session', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useTeamStore } = await import('../../stores/teamStore')
    const sessionId = 'session-team'

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Team Chat', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Team Chat', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: {
        [sessionId]: makeChatSession('idle'),
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useTeamStore.setState({
      activeTeam: {
        name: 'other-review-team',
        leadAgentId: 'lead',
        leadSessionId: 'other-session',
        members: [
          { agentId: 'security', role: 'Security reviewer', status: 'running' },
        ],
      },
      workbenchesBySession: {
        [sessionId]: teamWorkbenchTimeline(sessionId, {
          leadSessionId: 'other-session',
          tasks: [{
            id: 'other-task',
            subject: 'Other lead task',
            description: '',
            status: 'completed',
            blocks: [],
            blockedBy: [],
            taskListId: 'other-review-team',
          }],
        }),
      },
    } as Partial<ReturnType<typeof useTeamStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()
    expect(screen.queryByTestId('session-activity-badge')).not.toBeInTheDocument()
  })

  it('keeps the activity rail absent when a workbench arrives after initial render', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useTeamStore } = await import('../../stores/teamStore')
    const sessionId = 'session-team'

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Team Chat', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Team Chat', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: {
        [sessionId]: makeChatSession('idle'),
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()

    await act(async () => {
      useTeamStore.setState({
        activeTeam: {
          name: 'review-team',
          leadAgentId: 'lead',
          leadSessionId: sessionId,
          members: [
            { agentId: 'security', role: 'Security reviewer', status: 'error' },
          ],
        },
        workbenchesBySession: {
          [sessionId]: teamWorkbenchTimeline(sessionId),
        },
      } as Partial<ReturnType<typeof useTeamStore.getState>>)
    })

    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()
    expect(screen.queryByTestId('session-activity-badge')).not.toBeInTheDocument()
    // The workspace entry survives a team arriving mid-session, and the
    // toolbar gains nothing — the team entry lives in the session header.
    expect(screen.getByRole('button', { name: 'Show Workspace' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Agent Teams/i })).not.toBeInTheDocument()
  })

  it('does not show the activity button for settings tabs', async () => {
    const { TabBar } = await import('./TabBar')
    const { SETTINGS_TAB_ID, useTabStore } = await import('../../stores/tabStore')

    useTabStore.setState({
      tabs: [{ sessionId: SETTINGS_TAB_ID, title: 'Settings', type: 'settings', status: 'idle' }],
      activeTabId: SETTINGS_TAB_ID,
    })

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()
  })

  it('renders the settings tab title from the current locale instead of its persisted title', async () => {
    const { TabBar } = await import('./TabBar')
    const { SETTINGS_TAB_ID, useTabStore } = await import('../../stores/tabStore')

    useTabStore.setState({
      tabs: [{ sessionId: SETTINGS_TAB_ID, title: '设置', type: 'settings', status: 'idle' }],
      activeTabId: SETTINGS_TAB_ID,
    })

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.getByText('Localized Settings')).toBeInTheDocument()
    expect(screen.queryByText('设置')).not.toBeInTheDocument()
  })

  it('gives the settings tab the same chip width as every other tab', async () => {
    const { TabBar } = await import('./TabBar')
    const { SETTINGS_TAB_ID, useTabStore } = await import('../../stores/tabStore')

    useTabStore.setState({
      tabs: [
        { sessionId: SETTINGS_TAB_ID, title: 'Settings', type: 'settings', status: 'idle' },
        { sessionId: 'session-1', title: 'Chat', type: 'session', status: 'idle' },
      ],
      activeTabId: SETTINGS_TAB_ID,
    })

    await act(async () => {
      render(<TabBar />)
    })

    const settingsTab = screen.getByText('Localized Settings').closest('.tab-strip-item')
    const chatTab = screen.getByText('Chat').closest('.tab-strip-item')

    // The settings tab used to be pinned to 195px to line up with the old
    // settings rail; that rail is gone, and one strip has one tab width.
    for (const tab of [settingsTab, chatTab]) {
      expect(tab?.className).toContain('min-w-[112px]')
      expect(tab?.className).toContain('max-w-[200px]')
      expect(tab?.className).not.toContain('195px')
    }
  })

  it('shows current-session CLI tasks without a numeric activity badge', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useCLITaskStore } = await import('../../stores/cliTaskStore')
    const sessionId = 'session-1'

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Chat', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Chat', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: {
        [sessionId]: makeChatSession('idle'),
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useCLITaskStore.setState({
      sessionId,
      tasks: [
        {
          id: 'task-1',
          subject: 'Plan work',
          description: '',
          status: 'pending',
          blocks: [],
          blockedBy: [],
          taskListId: sessionId,
        },
        {
          id: 'task-2',
          subject: 'Ship work',
          description: '',
          status: 'in_progress',
          blocks: [],
          blockedBy: [],
          taskListId: sessionId,
        },
      ],
      completedAndDismissed: false,
    })

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByTestId('session-activity-badge')).not.toBeInTheDocument()
  })

  it('keeps running activity available without showing a numeric badge', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useActivityPanelStore } = await import('../../stores/activityPanelStore')
    const { createBackgroundTaskDismissKey } = await import('../../lib/backgroundTasks')
    const sessionId = 'session-1'
    const failedTask = {
      taskId: 'failed-task-1',
      toolUseId: 'failed-tool-1',
      status: 'failed' as const,
      taskType: 'local_bash',
      description: 'Failed run',
      startedAt: 1000,
      updatedAt: 2000,
    }
    const runningTask = {
      taskId: 'running-task-1',
      toolUseId: 'running-tool-1',
      status: 'running' as const,
      taskType: 'local_bash',
      description: 'Running run',
      startedAt: 1000,
      updatedAt: 2000,
    }
    const chatSession = makeChatSession('idle')
    chatSession.backgroundAgentTasks = {
      [failedTask.taskId]: failedTask,
      [runningTask.taskId]: runningTask,
    }

    useActivityPanelStore.getState().dismissBackgroundTaskKeys(sessionId, [
      createBackgroundTaskDismissKey(failedTask),
    ])
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Chat', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Chat', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: {
        [sessionId]: chatSession,
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByTestId('session-activity-badge')).not.toBeInTheDocument()
  })

  it('ignores CLI tasks from a different session in the activity badge', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const { useCLITaskStore } = await import('../../stores/cliTaskStore')

    useTabStore.setState({
      tabs: [{ sessionId: 'session-1', title: 'Chat', type: 'session', status: 'idle' }],
      activeTabId: 'session-1',
    })
    useSessionStore.setState({
      sessions: [{ id: 'session-1', title: 'Chat', workDir: '/tmp/project', workDirExists: true }],
    } as Partial<ReturnType<typeof useSessionStore.getState>>)
    useChatStore.setState({
      sessions: {
        'session-1': makeChatSession('idle'),
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useCLITaskStore.setState({
      sessionId: 'session-2',
      tasks: [{
        id: 'task-1',
        subject: 'Other session work',
        description: '',
        status: 'in_progress',
        blocks: [],
        blockedBy: [],
        taskListId: 'session-2',
      }],
      completedAndDismissed: false,
    })

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()
    expect(screen.queryByTestId('session-activity-badge')).not.toBeInTheDocument()
  })

  it('drops the glyph from chat tabs but keeps it on the ones that are not chats', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Idle Session', type: 'session', status: 'idle' },
        { sessionId: 'terminal-1', title: 'Terminal', type: 'terminal', status: 'idle' },
        { sessionId: 'market', title: 'Skill Market', type: 'market', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    // #1123 asked for icons and got one on every kind including `session` —
    // which is most of the strip, so the row filled up with identical bubbles
    // that said nothing the titles did not. The glyph now carries exactly one
    // message: "this tab is not a conversation".
    const glyphOf = (title: string) => screen.getByText(title).previousElementSibling
    expect(glyphOf('Idle Session')?.querySelector('svg')).toBeNull()
    expect(glyphOf('Terminal')?.querySelector('[data-tab-type-icon="terminal"]')).toHaveClass('lucide-square-terminal')
    expect(glyphOf('Extension Market')?.querySelector('[data-tab-type-icon="market"]')).toHaveClass('lucide-store')
    // Glyphs are svg now; no icon-font ligature text leaks into the title row.
    expect(glyphOf('Terminal')?.textContent).toBe('')
  })

  it('keeps the title still when a chat tab starts running', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Idle Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    // Collapsed, not removed. Now that an idle chat tab has no glyph the slot
    // has nothing to show, but it still has to *exist* — see below.
    const idleLabel = screen.getByText('Idle Session')
    const idleSlot = idleLabel.previousElementSibling as HTMLElement
    expect(idleSlot.className).toContain('w-0')
    const siblingsBeforeLabel = Array.from(idleLabel.parentElement?.children ?? [])
      .indexOf(idleLabel)

    await act(async () => {
      useTabStore.setState({
        tabs: [
          { sessionId: 'tab-1', title: 'Idle Session', type: 'session', status: 'running' },
        ],
        activeTabId: 'tab-1',
      })
    })

    // The real bug behind the icon request: the running dot used to be
    // *inserted* ahead of the label, so a title jumped sideways the moment its
    // session started and jumped back when it finished. The dot swaps into the
    // slot instead, which keeps the label's position in the row fixed; with no
    // idle glyph left to hold the slot open, the slot animates its own width
    // so the remaining 20px shift is a 150ms slide rather than a jump. That is
    // also why the spacing is per-child margin — flex `gap` is charged between
    // children whatever their width, so a zero-width slot would still cost 6px
    // and the collapse would do nothing.
    const runningLabel = screen.getByText('Idle Session')
    const runningSlot = runningLabel.previousElementSibling as HTMLElement
    expect(screen.getByRole('status')).toBeInTheDocument()
    expect(Array.from(runningLabel.parentElement?.children ?? []).indexOf(runningLabel))
      .toBe(siblingsBeforeLabel)
    expect(runningSlot.className).toContain('w-[14px]')
    expect(runningSlot.className).toContain('transition-[width,margin-right]')
    expect(runningLabel.parentElement?.className).not.toMatch(/\bgap-/)
  })

  it('confines native no-drag geometry to visible tabs through scrolling and resizing', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    useTabStore.setState({
      tabs: [
        { sessionId: 'hit-1', title: 'Hit one', type: 'session', status: 'idle' },
        { sessionId: 'hit-2', title: 'Hit two', type: 'session', status: 'idle' },
      ],
      activeTabId: null,
    })
    await act(async () => { render(<TabBar />) })
    const strip = screen.getByTestId('tab-bar-scroll-region')
    const items = strip.querySelectorAll<HTMLElement>('.tab-strip-item')
    let viewport = 600
    let position = 0
    Object.defineProperty(strip, 'clientWidth', { configurable: true, get: () => viewport })
    Object.defineProperty(strip, 'scrollLeft', { configurable: true, get: () => position })
    // As Chromium lays them out: the strip's `px-1` puts the first chip 4px
    // in, and offsetLeft does not move when the strip scrolls.
    items.forEach((item, index) => {
      Object.defineProperty(item, 'offsetLeft', { configurable: true, get: () => 4 + index * 142 })
      Object.defineProperty(item, 'offsetWidth', { configurable: true, get: () => 140 })
    })
    fireStripResize()
    const hitRegion = screen.getByTestId('tab-bar-hit-region')
    // The mask starts at the strip's left edge, so it reaches the last chip's
    // right edge (4 + 142 + 140). Measured from the first chip it stopped 4px
    // short, and pressing the last tab's edge dragged the window instead.
    expect(hitRegion).toHaveStyle({ width: '286px' })
    expect(strip).not.toContainElement(hitRegion)
    // The no-drag rectangle covers the 28px chips only (12px above and below
    // in the 52px strip), so the space around them still drags the window.
    expect(hitRegion).toHaveClass('pointer-events-none', 'top-[12px]', 'bottom-[12px]')
    viewport = 200
    fireStripResize()
    expect(hitRegion).toHaveStyle({ width: '200px' })
    position = 82
    fireEvent.scroll(strip)
    expect(hitRegion).toHaveStyle({ width: '200px' })
    // Scrolled to the end with room to spare: the mask stops where the last
    // chip now ends, not at the viewport edge.
    viewport = 250
    position = 40
    fireEvent.scroll(strip)
    expect(hitRegion).toHaveStyle({ width: '246px' })
    position = 0
    viewport = 600
    fireStripResize()
    expect(hitRegion).toHaveStyle({ width: '286px' })
  })

  it('scrolls by a fraction of the visible strip rather than a fixed tab width', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-2', title: 'Second Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-3', title: 'Third Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const scrollRegion = screen.getByTestId('tab-bar-scroll-region')
    const scrollByMock = vi.fn()
    Object.defineProperty(scrollRegion, 'clientWidth', { configurable: true, get: () => 400 })
    Object.defineProperty(scrollRegion, 'scrollWidth', { configurable: true, get: () => 1200 })
    Object.defineProperty(scrollRegion, 'scrollLeft', { configurable: true, get: () => 0 })
    Object.defineProperty(scrollRegion, 'scrollBy', { configurable: true, value: scrollByMock })

    act(() => {
      fireEvent.scroll(scrollRegion)
    })

    const rightButton = await waitFor(() => {
      const button = screen.getByRole('button', { name: 'Scroll tabs right' })
      expect(button).toBeInTheDocument()
      return button as HTMLButtonElement
    })

    fireEvent.click(rightButton)

    // Tabs size to their titles now, so the old fixed 180px step would
    // overshoot a row of short ones and undershoot a row of long ones.
    expect(scrollByMock).toHaveBeenCalledWith({ left: 300, behavior: 'smooth' })
  })

  it('scrolls the active tab into view when the active tab changes', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-2', title: 'Second Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-3', title: 'Third Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-4', title: 'Fourth Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-5', title: 'New Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })
    scrollIntoViewMock.mockClear()

    await act(async () => {
      useTabStore.getState().setActiveTab('tab-5')
    })

    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      block: 'nearest',
      inline: 'nearest',
      behavior: 'smooth',
    })
  })

  describe('keeping the active tab whole while the strip resizes', () => {
    // The chevrons are `w-7` siblings of the scroll region, so the moment the
    // strip is found to overflow they take 28px each out of it — after the
    // activation scroll has already landed on a scrollLeft computed without
    // them. Measured on a 1280px window with seven tabs: the scroll stopped at
    // 108 when the reachable end had moved to 164, and the last tab lost
    // exactly those 56px, taking the close button past the strip edge, where
    // elementFromPoint returned the toolbar's terminal button instead. So the
    // tab could not be closed at all, not merely not seen.
    async function renderOverflowingStrip() {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')

      useTabStore.setState({
        tabs: [
          { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
          { sessionId: 'tab-2', title: 'Second Session', type: 'session', status: 'idle' },
          { sessionId: 'tab-3', title: 'Third Session', type: 'session', status: 'idle' },
          { sessionId: 'tab-4', title: 'Fourth Session', type: 'session', status: 'idle' },
          { sessionId: 'tab-5', title: 'Last Session', type: 'session', status: 'idle' },
        ],
        activeTabId: 'tab-5',
      })
      useChatStore.setState({
        sessions: {},
        disconnectSession: vi.fn(),
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      await act(async () => {
        render(<TabBar />)
      })

      const strip = screen.getByTestId('tab-bar-scroll-region')
      const activeTab = strip.querySelector('[data-active="true"]') as HTMLElement
      expect(activeTab).toBeInTheDocument()

      // The strip runs 0–840 once both chevrons are in. Everything below moves
      // only the active tab's own rect against that.
      stubRect(strip, 0, 840)
      Object.defineProperty(strip, 'clientWidth', { configurable: true, get: () => 840 })
      Object.defineProperty(strip, 'scrollWidth', { configurable: true, get: () => 1004 })
      Object.defineProperty(strip, 'scrollLeft', { configurable: true, get: () => 108 })
      Object.defineProperty(strip, 'scrollBy', { configurable: true, value: vi.fn() })

      return { strip, activeTab, useTabStore }
    }

    it('re-reveals the active tab when a resize clips it', async () => {
      const { activeTab } = await renderOverflowingStrip()
      // 56px past the strip's right edge — the close button's slot.
      stubRect(activeTab, 640, 896)
      scrollIntoViewMock.mockClear()

      fireStripResize()

      expect(scrollIntoViewMock).toHaveBeenCalledWith({
        block: 'nearest',
        inline: 'nearest',
        behavior: 'smooth',
      })
    })

    it('leaves an already whole active tab where it is', async () => {
      const { activeTab } = await renderOverflowingStrip()
      stubRect(activeTab, 640, 840)
      scrollIntoViewMock.mockClear()

      fireStripResize()

      // Nothing is clipped, so a resize must not scroll. Without the tolerance
      // in the visibility test, subpixel edges would land here and re-scroll on
      // every single resize.
      expect(scrollIntoViewMock).not.toHaveBeenCalled()
    })

    it('leaves the strip alone once the user has driven it with a chevron', async () => {
      const { activeTab } = await renderOverflowingStrip()
      stubRect(activeTab, 640, 896)

      const leftChevron = await waitFor(() => {
        const button = screen.getByRole('button', { name: 'Scroll tabs left' })
        expect(button).toBeInTheDocument()
        return button as HTMLButtonElement
      })
      fireEvent.click(leftChevron)
      scrollIntoViewMock.mockClear()

      // A chevron press is itself a resize source: reaching an end retires one
      // chevron and leaving an end brings the other back, so a plain user
      // scroll fires this observer mid-flight. Realigning there snapped the
      // view straight back and made the left end unreachable.
      fireStripResize()

      expect(scrollIntoViewMock).not.toHaveBeenCalled()
    })

    it('takes the strip back over when the user switches tabs', async () => {
      const { activeTab, strip, useTabStore } = await renderOverflowingStrip()
      stubRect(activeTab, 640, 896)

      const leftChevron = await waitFor(() => {
        const button = screen.getByRole('button', { name: 'Scroll tabs left' })
        expect(button).toBeInTheDocument()
        return button as HTMLButtonElement
      })
      fireEvent.click(leftChevron)

      await act(async () => {
        useTabStore.getState().setActiveTab('tab-4')
      })
      const nextActiveTab = strip.querySelector('[data-active="true"]') as HTMLElement
      stubRect(nextActiveTab, 640, 896)
      scrollIntoViewMock.mockClear()

      fireStripResize()

      expect(scrollIntoViewMock).toHaveBeenCalledWith({
        block: 'nearest',
        inline: 'nearest',
        behavior: 'smooth',
      })
    })
  })

  it('keeps the overflow button flush against window controls on Windows', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Untitled Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-2', title: 'Settings', type: 'settings', status: 'idle' },
        { sessionId: 'tab-3', title: 'hello', type: 'session', status: 'idle' },
        { sessionId: 'tab-4', title: 'overflow', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const scrollRegion = screen.getByTestId('tab-bar').querySelector('.overflow-x-hidden')
    expect(scrollRegion).toBeInTheDocument()

    Object.defineProperty(scrollRegion!, 'clientWidth', {
      configurable: true,
      get: () => 240,
    })
    Object.defineProperty(scrollRegion!, 'scrollWidth', {
      configurable: true,
      get: () => 720,
    })
    Object.defineProperty(scrollRegion!, 'scrollLeft', {
      configurable: true,
      get: () => 0,
    })
    Object.defineProperty(scrollRegion!, 'scrollBy', {
      configurable: true,
      value: vi.fn(),
    })

    act(() => {
      fireEvent.scroll(scrollRegion!)
    })

    await waitFor(() => {
      expect(screen.getByTestId('window-controls')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Scroll tabs right' })).toBeInTheDocument()
    })

    const rightButton = screen.getByRole('button', { name: 'Scroll tabs right' })
    expect(rightButton?.nextElementSibling).toBe(screen.getByTestId('window-controls'))
  })

  it('shows the terminal toolbar when no tabs are open', async () => {
    windowControlsMock.show = false
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')

    useTabStore.setState({ tabs: [], activeTabId: null })

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Open Terminal' }))

    const terminalTabs = useTabStore.getState().tabs.filter((tab) => tab.type === 'terminal')
    expect(terminalTabs).toHaveLength(1)
    expect(useTabStore.getState().activeTabId).toBe(terminalTabs[0]?.sessionId)
    expect(screen.queryByTestId('window-controls')).not.toBeInTheDocument()
  })

  it('marks the tab bar as a native drag region', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Untitled Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.getByTestId('tab-bar')).toHaveAttribute('data-desktop-drag-region')
    expect(screen.getByTestId('tab-bar-scroll-region')).toHaveAttribute('data-desktop-drag-region')
    expect(screen.getByTestId('tab-bar-drag-gutter')).toHaveAttribute('data-desktop-drag-region')
    const tab = screen.getByText('Untitled Session').closest('.tab-bar-interactive')
    expect(tab).toBeInTheDocument()
    expect(tab).not.toHaveAttribute('data-desktop-drag-region')
  })

  it('lets only titlebar controls carve the drag region, not the content rendered after it', async () => {
    // Chromium reports a rectangle for every box whose app-region is drag or
    // no-drag — unclipped by overflow, whatever its opacity — and Electron
    // lets the later one win. ContentRouter renders after TabBar, so when
    // every button in the app was no-drag, the transcript scrolled under the
    // 52px titlebar (or kept mounted at opacity 0 behind Settings) punched
    // holes in the empty strip beside the tabs: Windows users could not drag
    // the window there once a few sessions were open.
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { resolveAppRegion } = await import('../../test/appRegion')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-2', title: 'Second Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    // Every kind of control, once in titlebar chrome and once in the content.
    const controls = () => (
      <>
        <button type="button">Copy prompt</button>
        <a href="#trajectory">View in trajectory</a>
        <div role="button" tabIndex={0}>Tool call</div>
        <div draggable="true">Session row</div>
        <input aria-label="Search" />
        <textarea aria-label="Note" />
        <select aria-label="Mode"><option>Auto</option></select>
      </>
    )
    const root = document.body.appendChild(document.createElement('div'))
    root.id = 'root'
    await act(async () => {
      render(
        <>
          <div data-testid="titlebar-chrome" data-desktop-drag-region>{controls()}</div>
          <TabBar />
          <main data-testid="content-under-titlebar">{controls()}</main>
        </>,
        { container: root },
      )
    })

    for (const control of Array.from(screen.getByTestId('titlebar-chrome').children)) {
      expect(resolveAppRegion(control), control.outerHTML).toBe('no-drag')
    }
    for (const control of Array.from(screen.getByTestId('content-under-titlebar').children)) {
      expect(resolveAppRegion(control), control.outerHTML).toBe('none')
    }

    const tabBar = screen.getByTestId('tab-bar')
    expect(resolveAppRegion(tabBar)).toBe('drag')
    expect(resolveAppRegion(screen.getByTestId('tab-bar-scroll-region'))).toBe('drag')
    expect(resolveAppRegion(screen.getByTestId('tab-bar-drag-gutter'))).toBe('drag')

    // Scrolled tabs report nothing; the stationary sibling stands in for them.
    expect(resolveAppRegion(screen.getByTestId('tab-bar-hit-region'))).toBe('no-drag')
    for (const title of ['First Session', 'Second Session']) {
      const tab = screen.getByText(title).closest('.tab-bar-interactive')!
      for (const node of [tab, ...Array.from(tab.querySelectorAll('*'))]) {
        expect(resolveAppRegion(node), node.outerHTML).toBe('none')
      }
    }

    // Every other control in the titlebar still takes its own clicks.
    const toolbarButtons = Array.from(tabBar.querySelectorAll('button'))
      .filter((button) => !button.closest('.tab-strip-scroll'))
    expect(toolbarButtons.length).toBeGreaterThan(0)
    for (const button of toolbarButtons) {
      expect(resolveAppRegion(button), button.outerHTML).toBe('no-drag')
    }
  })

  it('gives an overlay portalled over the titlebar its own pixels, but not a tooltip', async () => {
    const { resolveAppRegion } = await import('../../test/appRegion')
    const root = document.body.appendChild(document.createElement('div'))
    root.id = 'root'
    const menu = document.body.appendChild(document.createElement('div'))
    const item = menu.appendChild(document.createElement('button'))
    const tooltip = document.body.appendChild(document.createElement('div'))
    tooltip.setAttribute('role', 'tooltip')
    try {
      expect(resolveAppRegion(menu)).toBe('no-drag')
      // The menu's own box is the rectangle; a row scrolled inside it is not.
      expect(resolveAppRegion(item)).toBe('none')
      expect(resolveAppRegion(tooltip)).toBe('none')
      expect(resolveAppRegion(root)).toBe('none')
    } finally {
      root.remove()
      menu.remove()
      tooltip.remove()
    }
  })

  it('assigns titlebar clicks to the visible workspace menu, excluding its portal and scrolling rows', async () => {
    const { resolveAppRegion } = await import('../../test/appRegion')
    const { WorkspaceAddMenu } = await import('../workbench/WorkspaceAddMenu')
    render(<WorkspaceAddMenu dock="side" open onOpenChange={vi.fn()} onSelect={vi.fn()} />)
    const menu = await screen.findByRole('menu')
    const portal = menu.closest('[data-base-ui-portal]')!
    expect(resolveAppRegion(menu)).toBe('no-drag')
    expect(resolveAppRegion(portal)).toBe('none')
    for (const item of within(menu).getAllByRole('menuitem')) {
      expect(resolveAppRegion(item)).toBe('none')
    }
  })

  it('keeps the desktop tab strip at a roomier titlebar height', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Untitled Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const tabBar = screen.getByTestId('tab-bar')
    const scrollRegion = screen.getByTestId('tab-bar-scroll-region')
    const tab = screen.getByText('Untitled Session').closest('.tab-bar-interactive')

    // 52px, from the handoff. The strip and the drag gutter are siblings, so a
    // mismatch leaves the shorter one with a dead strip of titlebar that the
    // window drag region does not cover.
    expect(tabBar).toHaveClass('min-h-[52px]')
    expect(screen.getByTestId('tab-bar-drag-gutter')).toHaveClass('min-h-[52px]')

    // The tab is a 28px chip centred in the 52px strip, the same chip the
    // workspace's resource tabs use.
    expect(scrollRegion).toHaveClass('items-center')
    expect(scrollRegion.className).not.toMatch(/\bpt-/)
    expect(tab).toHaveClass('h-7')
    // The space around the chips stays inside the drag region: it belongs to
    // the scroll region, which carries the attribute, not to the tab.
    expect(scrollRegion).toHaveAttribute('data-desktop-drag-region')
    expect(tab).not.toHaveAttribute('data-desktop-drag-region')
  })

  it('renders mixed tab types without stray text consuming the window header', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const { WorkspaceHeaderProvider } = await import('./WorkspaceHeaderContext')
    useTabStore.setState({
      tabs: [
        { sessionId: 'header-session', title: 'Header session', type: 'session', status: 'idle' },
        { sessionId: '__settings__', title: 'Settings', type: 'settings', status: 'idle' },
        { sessionId: '__terminal__1', title: 'Terminal', type: 'terminal', status: 'idle' },
        { sessionId: '__market__', title: 'Market', type: 'market', status: 'idle' },
      ],
      activeTabId: 'header-session',
    })
    await act(async () => {
      render(<WorkspaceHeaderProvider><TabBar /></WorkspaceHeaderProvider>)
    })

    const expectNoHeaderText = () => {
      // A bare /* ... */ between JSX elements becomes an anonymous flex item.
      // jsdom still finds every tab even when that text collapses their width
      // in a browser, so check the rendered text nodes, not just tab presence.
      const strayText = [...screen.getByTestId('tab-bar').childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent?.trim())
        .filter(Boolean)
      expect(strayText).toEqual([])
    }
    expectNoHeaderText()
    for (const [title, id] of [
      ['Localized Settings', '__settings__'],
      ['Terminal', '__terminal__1'],
      ['Extension Market', '__market__'],
      ['Header session', 'header-session'],
    ] as const) {
      fireEvent.click(screen.getByText(title))
      expect(useTabStore.getState().activeTabId).toBe(id)
    }
    await act(async () => {
      useWorkspaceStore.getState().toggleWorkspace('header-session')
    })
    expectNoHeaderText()
  })

  it('keeps the window gutter on the panel paper while the workspace is open', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    // Imported here, not at the top of the file: `vi.resetModules()` hands the
    // strip a fresh provider module, and a statically imported one would be a
    // second React context that the strip can never see.
    const { WorkspaceHeaderProvider } = await import('./WorkspaceHeaderContext')
    const sessionId = 'gutter-session'

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Gutter session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      // The window owns the header slot; without it the strip falls back to
      // the dock and there is no header frame to paint.
      render(<WorkspaceHeaderProvider><TabBar /></WorkspaceHeaderProvider>)
    })

    const frame = screen.getByTestId('workspace-header-frame')
    const gutter = screen.getByTestId('tab-bar-drag-gutter')

    // Closed, the trough runs to the window edge and the gutter disappears
    // into it; the frame paints nothing of its own.
    expect(frame.className).not.toMatch(/\bbg-\[/)

    // Open, everything above the panel is one ground — the trough the
    // workspace's resource tabs sit in, not paper. The gutter is a transparent
    // sibling of the header, so the element that paints has to contain it.
    await act(async () => {
      useWorkspaceStore.getState().toggleWorkspace(sessionId)
    })
    expect(frame).toHaveClass('bg-[var(--color-surface-sidebar)]')
    expect(frame).not.toHaveClass('bg-[var(--color-surface)]')
    expect(frame).toContainElement(gutter)
  })

  it('keeps the open workspace header as window chrome instead of a no-drag tab strip', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const { WorkspaceHeaderProvider } = await import('./WorkspaceHeaderContext')
    const sessionId = 'header-drag-session'

    useTabStore.setState({
      tabs: [{ sessionId, title: 'Header drag session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<WorkspaceHeaderProvider><TabBar /></WorkspaceHeaderProvider>)
    })
    await act(async () => {
      useWorkspaceStore.getState().toggleWorkspace(sessionId)
    })

    const slot = screen.getByTestId('workspace-header-slot')
    const header = screen.getByTestId('workspace-window-header')
    // `tab-bar-interactive` marks the node *and every descendant* as no-drag.
    // The slot hosts the resource strip's leftover flex space, so that class
    // would make the circled empty titlebar undraggable on every platform.
    expect(slot).toHaveAttribute('data-desktop-drag-region')
    expect(slot.className).not.toMatch(/\btab-bar-interactive\b/)
    expect(header).toHaveAttribute('data-desktop-drag-region')
  })

  it('uses the shared tab chip, with selection strictly stronger than hover', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Active One', type: 'session', status: 'idle' },
        { sessionId: 'tab-2', title: 'Inactive One', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const active = screen.getByText('Active One').closest('.tab-bar-interactive')
    const inactive = screen.getByText('Inactive One').closest('.tab-bar-interactive')

    // One chip for both strips: the session tabs carry exactly the classes the
    // workspace's resource tabs do.
    expect(active?.className).toContain(tabChipClass(true))
    expect(inactive?.className).toContain(tabChipClass(false))

    // #1123 landed because the strip, the active tab and the content were all
    // `--color-surface`. The strip stays on the sidebar's ground and only the
    // active chip is filled with paper at rest.
    expect(active?.className).toContain('bg-[var(--color-surface)]')
    expect(inactive?.className).not.toMatch(/(?:^|\s)bg-/)

    // Paper against the trough is 1.05–1.10:1, so the active chip needs the
    // `--color-tab-edge` ring to have a shape; `--color-border` lands at
    // 1.12:1 there and cannot draw it (see contrast.test.ts).
    expect(active?.className).toContain('0_0_0_1px_var(--color-tab-edge)')
    expect(active?.className).not.toContain('var(--color-border)')

    // Hover rises to paper with the faint ring and never uses
    // `--color-surface-hover`, which is brighter than paper on the ink themes
    // and would make a hovered tab outshine the selected one.
    expect(inactive?.className).toContain('hover:bg-[var(--color-surface)]')
    expect(inactive?.className).toContain('hover:shadow-[0_0_0_1px_var(--color-tab-separator)]')
    expect(inactive?.className).not.toContain('surface-hover')
    expect(active?.className).not.toContain('--color-tab-separator')

    // Rings are shadows, not borders, so selecting a tab never moves its title.
    expect(active?.className).not.toMatch(/(?:^|\s)border(?:-|\s|$)/)
    expect(inactive?.className).not.toMatch(/(?:^|\s)border(?:-|\s|$)/)
  })

  it('keeps the strip on the frame ground so the active tab can lift off it', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Active One', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const strip = screen.getByTestId('tab-bar')

    // The two halves of the contract. If the strip ever goes back to
    // `--color-surface` the active tab's fill stops reading as a lift and the
    // whole bar flattens again, which is the regression #1123 reported.
    expect(strip).toHaveClass('bg-[var(--color-surface-sidebar)]')
    expect(screen.getByText('Active One').closest('.tab-bar-interactive')?.className)
      .toContain('bg-[var(--color-surface)]')

    // And it stays *exactly* the sidebar's ground — not a darkened trough.
    // Darkening it is the easy way to make the tabs pop, and it is the wrong
    // one: it turns the titlebar into a separate band running across the top
    // of the window instead of the same surface the sidebar is already on.
    expect(strip.className).not.toMatch(/bg-\[var\(--color-(?!surface-sidebar)/)

    // No rule under the strip: like the workspace's resource strip, it is
    // separated from the content by its ground alone.
    expect(strip.className).not.toMatch(/\bborder-b\b/)
  })

  it('marks every tab with its selection state', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Active One', type: 'session', status: 'idle' },
        { sessionId: 'tab-2', title: 'Inactive One', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const active = screen.getByText('Active One').closest('.tab-bar-interactive')
    const inactive = screen.getByText('Inactive One').closest('.tab-bar-interactive')

    // Chips are separated by spacing, not by the old hairline. `tab-strip-item`
    // stays as the hook drag measurement and these tests locate tabs by.
    expect(active).toHaveClass('tab-strip-item')
    expect(inactive).toHaveClass('tab-strip-item')
    expect(active).toHaveAttribute('data-active', 'true')
    expect(inactive).toHaveAttribute('data-active', 'false')
  })

  it('sizes tabs to their titles instead of a fixed width', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Short', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const tab = screen.getByText('Short').closest('.tab-bar-interactive') as HTMLElement

    expect(tab.className).toContain('min-w-[112px]')
    expect(tab.className).toContain('max-w-[200px]')
    // The inline `width`/`maxWidth` pair is what pinned every tab to 180px and
    // left short titles trailing dead space. Only `transform` belongs inline
    // now — it carries the drag offset.
    expect(tab.style.width).toBe('')
    expect(tab.style.maxWidth).toBe('')
  })

  it('passes the active session workdir into the open-project control', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Workspace Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useSessionStore.setState({
      sessions: [{
        id: 'tab-1',
        title: 'Workspace Session',
        createdAt: '2026-05-13T00:00:00.000Z',
        modifiedAt: '2026-05-13T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        workDir: '/repo/worktree',
        workDirExists: true,
      }],
      activeSessionId: 'tab-1',
    })

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.getByTestId('open-project-menu')).toHaveTextContent('/repo/worktree')
    expect(openProjectMenuMock.paths[openProjectMenuMock.paths.length - 1]).toBe('/repo/worktree')
  })

  it('does not rerender for chat payload changes when tab running state is unchanged', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Workspace Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {
        'tab-1': makeChatSession('idle'),
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useSessionStore.setState({
      sessions: [{
        id: 'tab-1',
        title: 'Workspace Session',
        createdAt: '2026-05-13T00:00:00.000Z',
        modifiedAt: '2026-05-13T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        workDir: '/repo/worktree',
        workDirExists: true,
      }],
      activeSessionId: 'tab-1',
    })

    await act(async () => {
      render(<TabBar />)
    })
    expect(openProjectMenuMock.paths[openProjectMenuMock.paths.length - 1]).toBe('/repo/worktree')

    openProjectMenuMock.paths = []
    await act(async () => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          'tab-1': {
            ...state.sessions['tab-1']!,
            streamingText: 'token churn should not affect tab chrome',
          },
        },
      }))
    })

    expect(openProjectMenuMock.paths).toEqual([])
  })

  it('hides the open-project control when the active session workdir is unavailable', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Workspace Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useSessionStore.setState({
      sessions: [{
        id: 'tab-1',
        title: 'Workspace Session',
        createdAt: '2026-05-13T00:00:00.000Z',
        modifiedAt: '2026-05-13T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        workDir: '/repo/worktree',
        workDirExists: false,
      }],
      activeSessionId: 'tab-1',
    })

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByTestId('open-project-menu')).not.toBeInTheDocument()
  })

  it('opens the source project for a cleaned worktree session', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Cleaned Worktree', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useSessionStore.setState({
      sessions: [{
        id: 'tab-1',
        title: 'Cleaned Worktree',
        createdAt: '2026-05-13T00:00:00.000Z',
        modifiedAt: '2026-05-13T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo-worktree',
        projectRoot: '/repo',
        workDir: '/repo/.claude/worktrees/desktop-main-12345678',
        workDirExists: false,
        workspaceState: 'worktree_removed',
      }],
      activeSessionId: 'tab-1',
    })

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.getByTestId('open-project-menu')).toBeInTheDocument()
    expect(openProjectMenuMock.paths[openProjectMenuMock.paths.length - 1]).toBe('/repo')
  })

  it('hides the open-project control outside the desktop shell', async () => {
    Reflect.deleteProperty(window, 'desktopHost')

    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Workspace Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useSessionStore.setState({
      sessions: [{
        id: 'tab-1',
        title: 'Workspace Session',
        createdAt: '2026-05-13T00:00:00.000Z',
        modifiedAt: '2026-05-13T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        workDir: '/repo/worktree',
        workDirExists: true,
      }],
      activeSessionId: 'tab-1',
    })

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByTestId('open-project-menu')).not.toBeInTheDocument()
  })

  it('marks the empty tab-bar gutter as a native drag region without runtime dragging', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Untitled Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const scrollRegion = screen.getByTestId('tab-bar-scroll-region')
    expect(scrollRegion).toBeInTheDocument()
    expect(scrollRegion).toHaveAttribute('data-desktop-drag-region')

    fireEvent.mouseDown(scrollRegion)

    expect(startDraggingMock).not.toHaveBeenCalled()
  })

  it('does not start dragging when clicking a tab', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'Untitled Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.mouseDown(screen.getByText('Untitled Session'))

    expect(startDraggingMock).not.toHaveBeenCalled()
  })

  it('closes a background tab with the middle button and keeps the selection after panning', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    useTabStore.setState({
      tabs: [
        { sessionId: 'focus', title: 'Focus', type: 'session', status: 'idle' },
        { sessionId: 'other', title: 'Sibling', type: 'session', status: 'idle' },
      ],
      activeTabId: 'focus',
    })
    render(<TabBar />)
    const tab = screen.getByText('Sibling')
    const strip = screen.getByTestId('tab-bar-scroll-region')
    Object.defineProperties(strip, { scrollWidth: { value: 600 }, clientWidth: { value: 260 } })
    const release = () => fireEvent(tab, new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    fireEvent.mouseDown(tab, { button: 1, clientX: 230 })
    fireEvent.mouseMove(window, { buttons: 4, clientX: 155 })
    fireEvent.mouseUp(tab, { button: 1 })
    release()
    expect(strip.scrollLeft).toBe(75)
    expect(useTabStore.getState().tabs).toHaveLength(2)
    fireEvent.mouseDown(tab, { button: 1 })
    fireEvent.mouseUp(tab, { button: 1 })
    release()
    await waitFor(() => expect(useTabStore.getState().tabs.map(row => row.sessionId)).toEqual(['focus']))
    expect(useTabStore.getState().activeTabId).toBe('focus')
  })

  it('reorders tabs via pointer drag', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-2', title: 'Second Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.getByTestId('tab-bar').querySelector('.tab-bar-interactive')).toBeInTheDocument()

    const firstTab = screen.getByText('First Session').closest('.tab-bar-interactive')
    const secondTab = screen.getByText('Second Session').closest('.tab-bar-interactive')

    expect(firstTab).toBeTruthy()
    expect(secondTab).toBeTruthy()

    Object.defineProperty(firstTab!, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 0, width: 180 }),
    })
    Object.defineProperty(secondTab!, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 180, width: 180 }),
    })

    fireEvent.mouseDown(firstTab!, { button: 0, clientX: 20, clientY: 10 })
    fireEvent.mouseMove(window, { clientX: 260, clientY: 10 })

    expect(firstTab).toHaveAttribute('data-dragging', 'true')
    fireEvent.blur(window)
    fireEvent.mouseUp(window)
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['tab-1', 'tab-2'])

    fireEvent.mouseDown(firstTab!, { button: 0, clientX: 20, clientY: 10 })
    fireEvent.mouseMove(window, { clientX: 260, clientY: 10 })
    expect(firstTab).toHaveAttribute('data-dragging', 'true')
    fireEvent.mouseUp(window)

    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['tab-2', 'tab-1'])
  })

  it('reorders the settings tab when its transformed drag preview follows the pointer', async () => {
    const { TabBar } = await import('./TabBar')
    const { SETTINGS_TAB_ID, useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
        { sessionId: SETTINGS_TAB_ID, title: 'Settings', type: 'settings', status: 'idle' },
        { sessionId: 'tab-2', title: 'Second Session', type: 'session', status: 'idle' },
      ],
      activeTabId: SETTINGS_TAB_ID,
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const firstTab = screen.getByText('First Session').closest('.tab-bar-interactive') as HTMLElement
    const settingsTab = screen.getByText('Localized Settings').closest('.tab-bar-interactive') as HTMLElement
    const secondTab = screen.getByText('Second Session').closest('.tab-bar-interactive') as HTMLElement

    stubRect(firstTab, 0, 140)
    stubRect(secondTab, 339, 479)
    Object.defineProperty(settingsTab, 'getBoundingClientRect', {
      configurable: true,
      value: () => {
        const translateX = Number(/translateX\(([-\d.]+)px\)/.exec(settingsTab.style.transform)?.[1] ?? 0)
        const left = 142 + translateX
        return { left, right: left + 195, width: 195 }
      },
    })

    // Grab the left half. Once the preview is transformed, reading its live rect
    // makes its midpoint chase the pointer and the tab incorrectly targets itself.
    fireEvent.mouseDown(settingsTab, { button: 0, clientX: 160, clientY: 10 })
    fireEvent.mouseMove(window, { clientX: 170, clientY: 10 })
    fireEvent.mouseMove(window, { clientX: 430, clientY: 10 })
    fireEvent.mouseUp(window)

    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual([
      'tab-1',
      'tab-2',
      SETTINGS_TAB_ID,
    ])
  })

  // Regression: the click-suppression flag set at drag start was only ever cleared
  // inside handleTabClick, which is reachable only from a tab's own onClick. Release
  // the drag away from any tab — below the strip, or outside the window — and nothing
  // consumes it, so the flag survives and eats the user's next tab click. finalizeDrag
  // clears every other drag ref but not this one.
  it('still activates a tab clicked after a drag that ended off the strip', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    const setActiveTab = vi.fn()
    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-2', title: 'Second Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
      setActiveTab,
    } as Partial<ReturnType<typeof useTabStore.getState>>)
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const firstTab = screen.getByText('First Session').closest('.tab-bar-interactive')
    const secondTab = screen.getByText('Second Session').closest('.tab-bar-interactive')
    for (const [element, left] of [[firstTab, 0], [secondTab, 180]] as const) {
      Object.defineProperty(element!, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ left, width: 180 }),
      })
    }

    // Drag the first tab and let go well below the strip, so the browser dispatches
    // no click on any tab — exactly the case that used to strand the flag.
    fireEvent.mouseDown(firstTab!, { button: 0, clientX: 20, clientY: 10 })
    fireEvent.mouseMove(window, { clientX: 40, clientY: 400 })
    fireEvent.mouseUp(window)

    setActiveTab.mockClear()
    fireEvent.mouseDown(secondTab!, { button: 0, clientX: 200, clientY: 10 })
    fireEvent.click(secondTab!)

    expect(setActiveTab).toHaveBeenCalledWith('tab-2')
  })

  it('does not reorder on a simple click without dragging', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-2', title: 'Second Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const firstTab = screen.getByText('First Session').closest('.tab-bar-interactive')
    expect(firstTab).toBeTruthy()

    fireEvent.mouseDown(firstTab!, { button: 0, clientX: 20, clientY: 10 })
    fireEvent.mouseUp(window)
    fireEvent.click(firstTab!)

    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['tab-1', 'tab-2'])
    expect(useTabStore.getState().activeTabId).toBe('tab-1')
  })

  it('closes a tab from the close button without activating drag behavior', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    const disconnectSession = vi.fn()

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
        { sessionId: 'tab-2', title: 'Second Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-2',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession,
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const firstTab = screen.getByText('First Session').closest('.tab-bar-interactive')
    const closeButton = screen.getByLabelText('Close First Session')

    expect(firstTab).toHaveClass('group')

    fireEvent.mouseDown(closeButton, { button: 0, clientX: 20, clientY: 10 })
    fireEvent.click(closeButton)
    fireEvent.mouseMove(window, { clientX: 260, clientY: 10 })
    fireEvent.mouseUp(window)

    expect(disconnectSession).toHaveBeenCalledWith('tab-1')
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['tab-2'])
    expect(useTabStore.getState().activeTabId).toBe('tab-2')
  })

  it('does not delete a session when its list and history failed to load', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'recovered-session', title: 'Recovered Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'recovered-session',
    })
    useSessionStore.setState({
      sessions: [],
      isLoading: false,
      error: 'Session list request timed out',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.click(screen.getByLabelText('Close Recovered Session'))

    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
    expect(useTabStore.getState().tabs).toEqual([])
  })

  it('does not delete a session whose server metadata reports messages', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const sessionId = 'persisted-session'

    useTabStore.setState({
      tabs: [{ sessionId, title: 'New Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'New Session',
        createdAt: '2026-08-13T00:00:00.000Z',
        modifiedAt: '2026-08-13T00:00:00.000Z',
        messageCount: 2,
        projectPath: '/repo',
        workDir: '/repo',
        workDirExists: true,
      }],
      isLoading: false,
      error: null,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: { ...makeChatSession('idle'), historyStatus: 'ready' },
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.click(screen.getByLabelText('Close New Session'))
    await Promise.resolve()

    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
  })

  it('requests conditional cleanup of a confirmed empty placeholder when closing its tab', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const sessionId = 'empty-session'

    useTabStore.setState({
      tabs: [{ sessionId, title: 'New Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'New Session',
        createdAt: '2026-08-13T00:00:00.000Z',
        modifiedAt: '2026-08-13T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        workDir: '/repo',
        workDirExists: true,
      }],
      isLoading: false,
      error: null,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: { ...makeChatSession('idle'), historyStatus: 'ready' },
      },
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.click(screen.getByLabelText('Close New Session'))

    await waitFor(() => {
      expect(sessionsApiMock.discardPlaceholder).toHaveBeenCalledWith(sessionId)
    })
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
  })

  it('closes terminal tabs without disconnecting chat sessions', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    const disconnectSession = vi.fn()

    useTabStore.setState({
      tabs: [
        { sessionId: '__terminal__1', title: 'Terminal 1', type: 'terminal', status: 'idle' },
      ],
      activeTabId: '__terminal__1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession,
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.getByLabelText('Open Terminal')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Close Terminal 1'))

    expect(disconnectSession).not.toHaveBeenCalled()
    expect(useTabStore.getState().tabs).toEqual([])
  })

  it('closes the market tab from the close button without disconnecting chat sessions', async () => {
    const { TabBar } = await import('./TabBar')
    const { MARKET_TAB_ID, useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    const disconnectSession = vi.fn()

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
        { sessionId: MARKET_TAB_ID, title: 'Market', type: 'market', status: 'idle' },
      ],
      activeTabId: MARKET_TAB_ID,
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession,
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.click(screen.getByLabelText('Close Extension Market'))

    expect(disconnectSession).not.toHaveBeenCalled()
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['tab-1'])
    expect(useTabStore.getState().activeTabId).toBe('tab-1')
  })

  it('opens the bottom terminal panel from the toolbar for an active session', async () => {
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Toggle bottom panel' }))

    const terminalTabs = useTabStore.getState().tabs.filter((tab) => tab.type === 'terminal')
    expect(terminalTabs).toHaveLength(0)
    expect(useWorkspaceStore.getState().getSession('tab-1').bottomOpen).toBe(true)
    expect(useWorkspaceStore.getState().getTabs('tab-1', 'bottom')).toHaveLength(1)
  })

  it('treats legacy session tabs without a type as bottom-panel terminal targets', async () => {
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'legacy-session', title: 'Legacy Session', status: 'idle' } as ReturnType<typeof useTabStore.getState>['tabs'][number],
      ],
      activeTabId: 'legacy-session',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Toggle bottom panel' }))

    expect(useTabStore.getState().tabs.some((tab) => tab.type === 'terminal')).toBe(false)
    expect(useWorkspaceStore.getState().getSession('legacy-session').bottomOpen).toBe(true)
  })

  it('toggles the workspace panel for the active session from the toolbar', async () => {
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Show Workspace' }))
    expect(useWorkspaceStore.getState().getSession('tab-1').layout).toBe('split')

    fireEvent.click(screen.getByRole('button', { name: 'Hide Workspace' }))
    expect(useWorkspaceStore.getState().getSession('tab-1').layout).toBe('hidden')
  })

  it('keeps workspace and terminal entry points available on H5', async () => {
    window.desktopHost = browserHost
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    useTabStore.setState({ tabs: [{ sessionId: 'h5-task', title: 'H5 Task', type: 'session', status: 'idle' }], activeTabId: 'h5-task' })
    await act(async () => { render(<TabBar />) })
    fireEvent.click(screen.getByRole('button', { name: 'Show Workspace' }))
    expect(useWorkspaceStore.getState().getSession('h5-task').layout).toBe('split')
    expect(screen.getByRole('button', { name: 'Toggle bottom panel' })).toBeInTheDocument()
  })

  it('does not render a browser toolbar button for session tabs', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByRole('button', { name: 'Show Browser' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Hide Browser' })).not.toBeInTheDocument()
  })

  it('hides the browser toolbar button for non-session tabs', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: '__terminal__1', title: 'Terminal 1', type: 'terminal', status: 'idle' },
        { sessionId: '__settings__', title: 'Settings', type: 'settings', status: 'idle' },
      ],
      activeTabId: '__terminal__1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    const { rerender } = render(<TabBar />)

    expect(screen.queryByRole('button', { name: 'Show Browser' })).not.toBeInTheDocument()

    await act(async () => {
      useTabStore.getState().setActiveTab('__settings__')
    })
    rerender(<TabBar />)

    expect(screen.queryByRole('button', { name: 'Show Browser' })).not.toBeInTheDocument()
  })

  it('hides the workspace toolbar button for non-session tabs', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: '__terminal__1', title: 'Terminal 1', type: 'terminal', status: 'idle' },
        { sessionId: '__settings__', title: 'Settings', type: 'settings', status: 'idle' },
      ],
      activeTabId: '__terminal__1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    const { rerender } = render(<TabBar />)

    expect(screen.queryByRole('button', { name: 'Show Workspace' })).not.toBeInTheDocument()

    await act(async () => {
      useTabStore.getState().setActiveTab('__settings__')
    })
    rerender(<TabBar />)

    expect(screen.queryByRole('button', { name: 'Show Workspace' })).not.toBeInTheDocument()
  })

  it('treats active SubAgent tabs as non-session tabs for toolbar state', async () => {
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useActivityPanelStore } = await import('../../stores/activityPanelStore')
    const tabId = '__subagent__session-1__tool-1'

    useTabStore.setState({
      tabs: [{
        sessionId: tabId,
        title: 'Kuhn',
        type: 'subagent',
        status: 'idle',
        sourceSessionId: 'session-1',
        subagentToolUseId: 'tool-1',
      }],
      activeTabId: tabId,
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByRole('button', { name: /activity/i })).not.toBeInTheDocument()
    expect(screen.queryByTestId('open-project-menu')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show Workspace' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open Terminal' }))

    expect(useTabStore.getState().tabs.some((tab) => tab.type === 'terminal')).toBe(true)
    expect(useWorkspaceStore.getState().bySession[tabId]).toBeUndefined()
    expect(useActivityPanelStore.getState().isOpen(tabId)).toBe(false)
  })

  it('treats the market tab as a non-session toolbar target', async () => {
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const { TabBar } = await import('./TabBar')
    const { MARKET_TAB_ID, useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    useTabStore.setState({
      tabs: [
        { sessionId: MARKET_TAB_ID, title: 'Market', type: 'market', status: 'idle' },
      ],
      activeTabId: MARKET_TAB_ID,
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.queryByTestId('open-project-menu')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show Workspace' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open Terminal' }))

    const terminalTabs = useTabStore.getState().tabs.filter((tab) => tab.type === 'terminal')
    expect(terminalTabs).toHaveLength(1)
    expect(useTabStore.getState().activeTabId).toBe(terminalTabs[0]?.sessionId)
    expect(useWorkspaceStore.getState().getSession(MARKET_TAB_ID).bottomOpen).toBe(false)
  })

  it('clears session panel state when closing a session tab', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useWorkspaceStore } = await import('../../stores/workspaceStore')
    const { useActivityPanelStore } = await import('../../stores/activityPanelStore')

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-1', title: 'First Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-1',
    })
    useChatStore.setState({
      sessions: {},
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useWorkspaceStore.getState().openTarget('tab-1', { kind: 'file', path: 'a.ts' })
    useWorkspaceStore.getState().openTarget('tab-1', { kind: 'terminal', cwd: '/repo', dock: 'bottom' })
    useActivityPanelStore.getState().open('tab-1')

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.click(screen.getByLabelText('Close First Session'))

    expect(useWorkspaceStore.getState().bySession['tab-1']).toBeUndefined()
    expect(useActivityPanelStore.getState().isOpen('tab-1')).toBe(false)
  })

  it('keeps Stop & Close scoped to the approval shown when the dialog opened', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useTeamPlanStore } = await import('../../stores/teamPlanStore')
    const { teamPlansApi } = await import('../../api/teamPlans')
    const { wsManager } = await import('../../api/websocket')
    const sessionId = 'lead'
    const team = { planId: 'addition', incarnationId: 'run', parentPlanId: 'original' }
    const approval = { requestId: 'approve-writer', revision: 3 }
    const leaderRuntime = { providerId: 'fixture', modelId: 'test' }
    const plan: TeamPlanRecord = {
      ...team, sessionId, schemaVersion: 1, state: 'review_pending', revision: 3, teamName: 'review',
      workDir: '/fixture', createdAt: 1, updatedAt: 1, leaderRuntime,
      members: [{ id: 'writer', name: 'Writer', agentType: 'writer', prompt: 'Write', runtime: leaderRuntime }],
      tasks: [{ id: 'write', subject: 'Write', ownerId: 'writer', dependencies: [] }],
    }
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const lookup = vi.spyOn(teamPlansApi, 'get').mockResolvedValueOnce({ plan }).mockResolvedValue({ plan: {
      ...plan, state: 'running', revision: 5,
      approvedSnapshot: { ...approval, leaderRuntime, approvedAt: 2, members: plan.members, tasks: plan.tasks },
    } })
    try {
      useTabStore.getState().openTab(sessionId, 'Lead')
      useChatStore.setState({ sessions: { lead: makeChatSession('thinking', { stopTurnId: 'turn' }) } })
      await useTeamPlanStore.getState().refresh(sessionId)
      render(<TabBar />)
      fireEvent.click(screen.getByLabelText('Close Lead'))
      expect(screen.getByRole('dialog', { name: 'Session Running' })).toBeInTheDocument()
      await act(() => useTeamPlanStore.getState().refresh(sessionId))
      lookup.mockClear()
      fireEvent.click(screen.getByText('Stop & Close'))
      expect(send).toHaveBeenCalledExactlyOnceWith(sessionId, {
        type: 'stop_generation', target: { sessionId, turnId: 'turn', team: { ...team, approval: null } },
      })
      await act(async () => useChatStore.getState().handleServerMessage(sessionId, {
        type: 'error', code: 'STOP_TARGET_CHANGED', message: 'Changed',
      }))
      expect(useTabStore.getState().tabs).toHaveLength(1)
      expect(lookup).toHaveBeenCalledWith(sessionId)
      fireEvent.click(screen.getByLabelText('Close Lead'))
      fireEvent.click(screen.getByText('Stop & Close'))
      expect(send).toHaveBeenLastCalledWith(sessionId, {
        type: 'stop_generation', target: { sessionId, turnId: 'turn', team: { ...team, approval } },
      })
      expect(useTabStore.getState().tabs).toHaveLength(1)
      await act(async () => useChatStore.getState().handleServerMessage(sessionId, { type: 'stop_accepted' }))
      expect(useTabStore.getState().tabs).toHaveLength(0)
    } finally {
      send.mockRestore()
      lookup.mockRestore()
      act(() => useTeamPlanStore.setState({ bySession: {} }))
    }
  })

  it('keeps a replacement turn running when Stop & Close was opened on the previous turn', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { wsManager } = await import('../../api/websocket')
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    try {
      useTabStore.getState().openTab('lead', 'Lead')
      useChatStore.setState({ sessions: { lead: makeChatSession('thinking', { stopTurnId: 'first' }) } })
      render(<TabBar />)
      fireEvent.click(screen.getByLabelText('Close Lead'))
      act(() => useChatStore.setState({ sessions: { lead: makeChatSession('streaming', { stopTurnId: 'second' }) } }))
      fireEvent.click(screen.getByText('Stop & Close'))
      expect(send).not.toHaveBeenCalled()
      expect(useTabStore.getState().tabs).toHaveLength(1)
      expect(useChatStore.getState().sessions.lead?.chatState).toBe('streaming')
    } finally {
      send.mockRestore()
    }
  })

  it('asks before stopping running sessions when closing all tabs', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')

    const disconnectSession = vi.fn()
    const stopGeneration = vi.fn(() => true)

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-running', title: 'Running Session', type: 'session', status: 'running' },
        { sessionId: 'tab-thinking', title: 'Thinking Session', type: 'session', status: 'running' },
        { sessionId: 'tab-idle', title: 'Idle Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-running',
    })
    useChatStore.setState({
      sessions: {
        'tab-running': makeChatSession('streaming', { stopTurnId: 'first' }),
        'tab-thinking': makeChatSession('thinking', { stopTurnId: 'second' }),
        'tab-idle': makeChatSession('idle'),
      },
      disconnectSession,
      stopGeneration,
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    fireEvent.contextMenu(screen.getByText('Running Session'))
    fireEvent.click(screen.getByText('Close All'))

    expect(screen.getByText('Sessions Running')).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Sessions Running' })).toBeInTheDocument()
    expect(screen.getByText('2 sessions still running')).toBeInTheDocument()
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['tab-running', 'tab-thinking', 'tab-idle'])
    expect(disconnectSession).not.toHaveBeenCalled()
    expect(stopGeneration).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('Stop All & Close'))

    expect(stopGeneration).toHaveBeenCalledWith('tab-running', { turnId: 'first', team: undefined })
    expect(stopGeneration).toHaveBeenCalledWith('tab-thinking', { turnId: 'second', team: undefined })
    expect(stopGeneration).toHaveBeenCalledTimes(2)
    expect(disconnectSession).toHaveBeenCalledWith('tab-running')
    expect(disconnectSession).toHaveBeenCalledWith('tab-thinking')
    expect(disconnectSession).toHaveBeenCalledWith('tab-idle')
    expect(useTabStore.getState().tabs).toEqual([])
  })

  // The "Session running" dialog counts background tasks as work in progress, so
  // its Stop & Close has to stop them. `stopGeneration` alone does not: the server
  // only interrupts the foreground turn and Agent tasks, which left a background
  // shell command (and the session it kept busy) alive after "Stop & Close" and
  // made the reopened session ask the same question again (issue #1398).
  //
  // These tests run the real chat-store actions on top of a recorded socket so
  // they see what would really leave the client, and in which order.
  describe('stopping background tasks when closing a running session', () => {
    async function recordSocketTraffic() {
      const { wsManager } = await import('../../api/websocket')
      const traffic: string[] = []
      vi.spyOn(wsManager, 'send').mockImplementation((sessionId, message) => {
        traffic.push(
          `send ${sessionId} ${message.type}${message.type === 'stop_background_task' ? ` ${message.taskId}` : ''}`,
        )
      })
      vi.spyOn(wsManager, 'disconnect').mockImplementation((sessionId) => {
        traffic.push(`disconnect ${sessionId}`)
      })
      return traffic
    }

    it('stops the background shell task that kept an otherwise idle session running', async () => {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const traffic = await recordSocketTraffic()

      useTabStore.setState({
        tabs: [{ sessionId: 'tab-shell', title: 'Shell Session', type: 'session', status: 'idle' }],
        activeTabId: 'tab-shell',
      })
      useChatStore.setState({
        sessions: {
          'tab-shell': makeSessionWithTasks('idle', [makeBackgroundTask('shell-1')]),
        },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      await act(async () => {
        render(<TabBar />)
      })

      fireEvent.click(screen.getByLabelText('Close Shell Session'))

      expect(screen.getByRole('dialog', { name: 'Session Running' })).toBeInTheDocument()
      expect(traffic).toEqual([])

      fireEvent.click(screen.getByText('Stop & Close'))

      expect(traffic).toEqual([
        'send tab-shell stop_generation',
        'send tab-shell stop_background_task shell-1',
        'disconnect tab-shell',
      ])
      expect(useTabStore.getState().tabs).toEqual([])
    })

    it('stops only the tasks that are still running and count as session activity', async () => {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const traffic = await recordSocketTraffic()

      useTabStore.setState({
        tabs: [{ sessionId: 'tab-mixed', title: 'Mixed Session', type: 'session', status: 'running' }],
        activeTabId: 'tab-mixed',
      })
      useChatStore.setState({
        sessions: {
          'tab-mixed': makeSessionWithTasks('thinking', [
            makeBackgroundTask('shell-running'),
            makeBackgroundTask('shell-done', { status: 'completed' }),
            makeBackgroundTask('shell-failed', { status: 'failed' }),
            makeBackgroundTask('shell-stopped', { status: 'stopped' }),
            // AutoDream is detached maintenance: it never counted as the session running.
            makeBackgroundTask('dream-running', { taskType: 'dream' }),
            // A teammate runtime is a container, not an activity row the user can stop.
            makeBackgroundTask('teammate-running', { taskType: 'in_process_teammate' }),
          ]),
        },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      await act(async () => {
        render(<TabBar />)
      })

      fireEvent.click(screen.getByLabelText('Close Mixed Session'))
      fireEvent.click(screen.getByText('Stop & Close'))

      expect(traffic).toEqual([
        'send tab-mixed stop_generation',
        'send tab-mixed stop_background_task shell-running',
        'disconnect tab-mixed',
      ])
    })

    it('does not stop a running Agent a second time after the session-level stop', async () => {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const traffic = await recordSocketTraffic()

      useTabStore.setState({
        tabs: [{ sessionId: 'tab-agent', title: 'Agent Session', type: 'session', status: 'idle' }],
        activeTabId: 'tab-agent',
      })
      useChatStore.setState({
        sessions: {
          'tab-agent': makeSessionWithTasks('idle', [
            makeBackgroundTask('agent-1', { taskType: 'local_agent' }),
            makeBackgroundTask('shell-1'),
          ]),
        },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      await act(async () => {
        render(<TabBar />)
      })

      fireEvent.click(screen.getByLabelText('Close Agent Session'))
      fireEvent.click(screen.getByText('Stop & Close'))

      // `stopGeneration` already marks the Agent as stopping; only the shell is left to stop.
      expect(traffic).toEqual([
        'send tab-agent stop_generation',
        'send tab-agent stop_background_task shell-1',
        'disconnect tab-agent',
      ])
    })

    it('sends no stop message when the user keeps the session running', async () => {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const traffic = await recordSocketTraffic()

      useTabStore.setState({
        tabs: [{ sessionId: 'tab-shell', title: 'Shell Session', type: 'session', status: 'idle' }],
        activeTabId: 'tab-shell',
      })
      useChatStore.setState({
        sessions: {
          'tab-shell': makeSessionWithTasks('idle', [makeBackgroundTask('shell-1')]),
        },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      await act(async () => {
        render(<TabBar />)
      })

      fireEvent.click(screen.getByLabelText('Close Shell Session'))
      fireEvent.click(screen.getByText('Keep Running'))

      expect(traffic).toEqual([])
      expect(useTabStore.getState().tabs).toEqual([])
      expect(useChatStore.getState().sessions['tab-shell']?.backgroundAgentTasks?.['shell-1']?.status).toBe('running')
    })

    it('stops the background tasks of every running session when closing all tabs', async () => {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const traffic = await recordSocketTraffic()

      useTabStore.setState({
        tabs: [
          { sessionId: 'tab-a', title: 'Session A', type: 'session', status: 'idle' },
          { sessionId: 'tab-b', title: 'Session B', type: 'session', status: 'idle' },
          { sessionId: 'tab-idle', title: 'Idle Session', type: 'session', status: 'idle' },
        ],
        activeTabId: 'tab-a',
      })
      useChatStore.setState({
        sessions: {
          'tab-a': makeSessionWithTasks('idle', [makeBackgroundTask('a-1')]),
          'tab-b': makeSessionWithTasks('idle', [makeBackgroundTask('b-1'), makeBackgroundTask('b-2')]),
          'tab-idle': makeSessionWithTasks('idle', [makeBackgroundTask('old', { status: 'completed' })]),
        },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      await act(async () => {
        render(<TabBar />)
      })

      fireEvent.contextMenu(screen.getByText('Session A'))
      fireEvent.click(screen.getByText('Close All'))

      expect(screen.getByRole('dialog', { name: 'Sessions Running' })).toBeInTheDocument()
      expect(traffic).toEqual([])

      fireEvent.click(screen.getByText('Stop All & Close'))

      expect(traffic).toEqual([
        'send tab-a stop_generation',
        'send tab-a stop_background_task a-1',
        'disconnect tab-a',
        'send tab-b stop_generation',
        'send tab-b stop_background_task b-1',
        'send tab-b stop_background_task b-2',
        'disconnect tab-b',
        'disconnect tab-idle',
      ])
      expect(useTabStore.getState().tabs).toEqual([])
    })

    it('leaves the tabs that stay open alone when closing the others', async () => {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const traffic = await recordSocketTraffic()

      useTabStore.setState({
        tabs: [
          { sessionId: 'tab-other', title: 'Other Session', type: 'session', status: 'idle' },
          { sessionId: 'tab-kept', title: 'Kept Session', type: 'session', status: 'idle' },
        ],
        activeTabId: 'tab-kept',
      })
      useChatStore.setState({
        sessions: {
          'tab-other': makeSessionWithTasks('idle', [makeBackgroundTask('other-1')]),
          'tab-kept': makeSessionWithTasks('idle', [makeBackgroundTask('kept-1')]),
        },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      await act(async () => {
        render(<TabBar />)
      })

      fireEvent.contextMenu(screen.getByText('Kept Session'))
      fireEvent.click(screen.getByText('Close Others'))
      fireEvent.click(screen.getByText('Stop & Close'))

      expect(traffic).toEqual([
        'send tab-other stop_generation',
        'send tab-other stop_background_task other-1',
        'disconnect tab-other',
      ])
      expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['tab-kept'])
      expect(useChatStore.getState().sessions['tab-kept']?.backgroundAgentTasks?.['kept-1']?.status).toBe('running')
    })
  })

  describe('tab action lifetime', () => {
    afterEach(async () => {
      cleanup()
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      useTabStore.setState(useTabStore.getInitialState(), true)
      useChatStore.setState(useChatStore.getInitialState(), true)
    })

    async function openStrip(running = false) {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const disconnectSession = vi.fn()
      const stopGeneration = vi.fn(() => true)
      useTabStore.setState({
        tabs: ['Left', 'Anchor', 'Right'].map(title => ({ sessionId: title, title, type: 'session', status: 'idle' })),
        activeTabId: 'Left',
        closedSessionTabs: [],
        saveTabs: vi.fn(),
      })
      useChatStore.setState({
        sessions: running ? { Right: makeChatSession('streaming', { stopTurnId: 'turn' }) } : {},
        disconnectSession,
        stopGeneration,
      })
      render(<TabBar />)
      const ids = () => useTabStore.getState().tabs.map(tab => tab.sessionId)
      return { user: userEvent.setup(), store: useTabStore.getState(), ids, disconnectSession, stopGeneration }
    }

    it.each(['Keep Running', 'Stop & Close'])('rejects %s on a reopened running tab, even within the same update', async action => {
      const { store, ids, disconnectSession, stopGeneration } = await openStrip(true)
      fireEvent.contextMenu(screen.getByText('Anchor'))
      fireEvent.click(screen.getByText('Close Right'))
      const confirm = screen.getByRole('button', { name: action })
      act(() => {
        store.closeTab('Right')
        store.openTab('Right', 'Right')
        fireEvent.click(confirm)
      })
      expect(stopGeneration).not.toHaveBeenCalled()
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(ids()).toEqual(['Left', 'Anchor', 'Right'])
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('drops the confirmation when changing hosts while keeping the same tab IDs', async () => {
      const { endConnection } = await import('../../api/connectionLifetime')
      const { ids, disconnectSession, stopGeneration } = await openStrip(true)
      fireEvent.contextMenu(screen.getByText('Anchor'))
      fireEvent.click(screen.getByText('Close All'))
      const confirm = screen.getByRole('button', { name: 'Stop & Close' })
      act(() => {
        endConnection()
        fireEvent.click(confirm)
      })
      expect(stopGeneration).not.toHaveBeenCalled()
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(ids()).toEqual(['Left', 'Anchor', 'Right'])
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('keeps confirmed targets through title and status updates and excludes newly added tabs', async () => {
      const { store, ids, disconnectSession, stopGeneration } = await openStrip(true)
      fireEvent.contextMenu(screen.getByText('Anchor'))
      act(() => store.updateTabTitle('Anchor', 'Updated'))
      fireEvent.click(screen.getByText('Close All'))
      act(() => {
        store.openTab('Extra', 'Extra')
        store.updateTabStatus('Right', 'running')
      })
      fireEvent.click(screen.getByText('Stop & Close'))
      expect(stopGeneration).toHaveBeenCalledExactlyOnceWith('Right', { turnId: 'turn', team: undefined })
      expect(disconnectSession.mock.calls.map(([id]) => id)).toEqual(['Left', 'Anchor', 'Right'])
      expect(ids()).toEqual(['Extra'])
    })

    it('retires a group confirmation if a background target changes type before paint', async () => {
      const { store, ids, disconnectSession, stopGeneration } = await openStrip(true)
      fireEvent.contextMenu(screen.getByText('Anchor'))
      fireEvent.click(screen.getByText('Close All'))
      const confirm = screen.getByRole('button', { name: 'Stop & Close' })
      act(() => {
        store.openTab('Anchor', 'Anchor', 'terminal')
        fireEvent.click(confirm)
      })
      expect(stopGeneration).not.toHaveBeenCalled()
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(ids()).toEqual(['Left', 'Anchor', 'Right'])
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('opens on the focused title without activating it and returns there on Escape', async () => {
      const { user } = await openStrip()
      const title = screen.getByRole('button', { name: 'Anchor' })
      title.focus()
      fireEvent.keyDown(title, { key: 'ArrowDown', isComposing: true })
      expect(screen.queryByRole('menu')).toBeNull()
      await user.keyboard('{Shift>}{F10}{/Shift}')
      await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Close' })).toHaveFocus())
      await user.keyboard('{ArrowDown}')
      expect(screen.getByRole('menuitem', { name: 'Close Others' })).toHaveFocus()
      fireEvent.keyDown(document.activeElement!, { key: 'Escape', keyCode: 229 })
      expect(screen.getByRole('menu')).toBeVisible()
      await user.keyboard('{Escape}')
      await waitFor(() => expect(title).toHaveFocus())
      expect(title.closest('[data-session-tab]')).toHaveAttribute('data-active', 'false')
      await user.keyboard('{Enter}')
      expect(title.closest('[data-session-tab]')).toHaveAttribute('data-active', 'true')
    })

    it.each([
      { title: 'Anchor', neighbor: 'Right', running: false },
      { title: 'Right', neighbor: 'Anchor', running: true },
    ])('returns to the adjacent title after closing background $title from its menu', async ({ title, neighbor, running }) => {
      const { ids, user, stopGeneration } = await openStrip(running)
      screen.getByRole('button', { name: title }).focus()
      await user.keyboard('{ArrowDown}')
      expect(screen.getByRole('menuitem', { name: 'Close' })).toHaveFocus()
      await user.keyboard('{Enter}')
      if (running) await user.click(screen.getByRole('button', { name: 'Keep Running' }))
      expect(ids()).toEqual(['Left', neighbor])
      expect(stopGeneration).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Left', pressed: true })).toBeVisible()
      expect(screen.getByRole('button', { name: neighbor, pressed: false })).toHaveFocus()
    })

    it.each([false, true])('keeps direct keyboard close next to the removed tab (running: %s)', async running => {
      const { ids, user } = await openStrip(running)
      screen.getByRole('button', { name: 'Close Right' }).focus()
      await user.keyboard('{Enter}')
      if (running) await user.click(screen.getByRole('button', { name: 'Keep Running' }))
      expect(ids()).toEqual(['Left', 'Anchor'])
      expect(screen.getByRole('button', { name: 'Anchor', pressed: false })).toHaveFocus()
    })

    it('retires a menu command when focus moves outside before repaint', async () => {
      const { ids, disconnectSession } = await openStrip()
      fireEvent.contextMenu(screen.getByText('Anchor'))
      const close = screen.getByRole('menuitem', { name: 'Close' })
      const other = screen.getByRole('button', { name: 'Right' })
      act(() => {
        other.focus()
        fireEvent.click(close)
      })
      expect(other).toHaveFocus()
      expect(screen.queryByRole('menu')).toBeNull()
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(ids()).toEqual(['Left', 'Anchor', 'Right'])
    })

    it('does not reuse the old menu command for a new target', async () => {
      const { ids, disconnectSession } = await openStrip()
      fireEvent.contextMenu(screen.getByText('Anchor'))
      const stale = screen.getByRole('menuitem', { name: 'Close' })
      fireEvent.contextMenu(screen.getByText('Right'))
      fireEvent.click(stale)
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(ids()).toEqual(['Left', 'Anchor', 'Right'])
      const current = screen.getByRole('menuitem', { name: 'Close' })
      expect(current).toHaveFocus()
      fireEvent.click(current)
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('Right')
    })

    it('does not close a replacement through the retired tab button before paint', async () => {
      const { store, ids, disconnectSession } = await openStrip()
      const close = screen.getByRole('button', { name: 'Close Anchor' })
      act(() => {
        store.closeTab('Anchor')
        store.openTab('Anchor', 'New instance')
        fireEvent.click(close)
      })
      expect(ids()).toEqual(['Left', 'Right', 'Anchor'])
      expect(disconnectSession).not.toHaveBeenCalled()
    })

    it('ignores a late activation of a removed title before paint', async () => {
      const { store, ids } = await openStrip()
      const { useTabStore } = await import('../../stores/tabStore')
      const title = screen.getByRole('button', { name: 'Anchor' })
      act(() => {
        store.closeTab('Anchor')
        fireEvent.click(title)
      })
      expect(ids()).toEqual(['Left', 'Right'])
      expect(useTabStore.getState().activeTabId).toBe('Left')
    })

    it.each(['before', 'after'])('cancels the gesture when its source closes %s drag starts', async phase => {
      const { store, ids } = await openStrip()
      const chips = screen.getByTestId('tab-bar-scroll-region').querySelectorAll('[data-session-tab]')
      chips.forEach((chip, index) => stubRect(chip, index * 100, index * 100 + 100))
      fireEvent.mouseDown(chips[0]!, { button: 0, clientX: 10 })
      if (phase === 'after') fireEvent.mouseMove(window, { clientX: 140 })
      act(() => store.closeTab('Left'))
      fireEvent.mouseMove(window, { clientX: 140 })
      fireEvent.mouseUp(window)
      expect(ids()).toEqual(['Anchor', 'Right'])
      expect(document.body.style.cursor).not.toBe('grabbing')
    })

    it('keeps menu ranges live when a tab appears to the right before paint', async () => {
      const { store, ids, disconnectSession } = await openStrip()
      fireEvent.contextMenu(screen.getByText('Anchor'))
      const closeRight = screen.getByRole('menuitem', { name: 'Close Right' })
      act(() => {
        store.openTab('Extra', 'Extra')
        fireEvent.click(closeRight)
      })
      expect(ids()).toEqual(['Left', 'Anchor'])
      expect(disconnectSession.mock.calls.map(([id]) => id)).toEqual(['Right', 'Extra'])
    })

    it('returns from the running confirmation to its keyboard trigger and can reopen safely', async () => {
      const { user, ids, stopGeneration } = await openStrip(true)
      const title = screen.getByRole('button', { name: 'Anchor' })
      title.focus()
      await user.keyboard('{ArrowDown}')
      await user.click(screen.getByRole('menuitem', { name: 'Close Right' }))
      expect(screen.getByRole('dialog')).toBeVisible()
      await user.keyboard('{Escape}')
      await waitFor(() => expect(title).toHaveFocus())
      await user.keyboard('{ContextMenu}')
      await user.click(screen.getByRole('menuitem', { name: 'Close Left' }))
      expect(ids()).toEqual(['Anchor', 'Right'])
      expect(stopGeneration).not.toHaveBeenCalled()
    })

    async function openTouchStrip() {
      window.desktopHost = browserHost
      const root = document.documentElement
      const previous = root.getAttribute(TOUCH_H5_ATTRIBUTE)
      root.setAttribute(TOUCH_H5_ATTRIBUTE, 'true')
      onTestFinished(() => {
        vi.useRealTimers()
        if (previous === null) root.removeAttribute(TOUCH_H5_ATTRIBUTE)
        else root.setAttribute(TOUCH_H5_ATTRIBUTE, previous)
      })
      const strip = await openStrip()
      const title = screen.getByRole('button', { name: 'Anchor' })
      const touch = (type: string, clientX = 20) =>
        fireEvent(title, Object.assign(new MouseEvent(type, { bubbles: true, clientX }), { pointerType: 'touch' }))
      return { ...strip, title, touch }
    }

    it('opens a background title on hold without treating a swipe or the release as a tap', async () => {
      const { ids, disconnectSession, title, touch } = await openTouchStrip()
      vi.useFakeTimers()
      touch('pointerdown')
      touch('pointermove', 65)
      act(() => { vi.advanceTimersByTime(LONG_PRESS_DELAY_MS) })
      expect(screen.queryByRole('menu')).toBeNull()
      touch('pointerup')
      touch('pointerdown')
      act(() => { vi.advanceTimersByTime(LONG_PRESS_DELAY_MS) })
      const menu = screen.getByRole('menu', { name: 'Tab actions' })
      fireEvent.contextMenu(title)
      expect(screen.getByRole('menu')).toBe(menu)
      touch('pointerup')
      expect(fireEvent.touchEnd(title)).toBe(false)
      fireEvent.click(title, { detail: 1 })
      expect(title).toHaveAttribute('aria-pressed', 'false')
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(ids()).toEqual(['Left', 'Anchor', 'Right'])
      fireEvent.keyDown(menu, { key: 'Escape' })
      expect(title).toHaveFocus()
      touch('pointerdown')
      touch('pointerup')
      fireEvent.click(title)
      expect(title).toHaveAttribute('aria-pressed', 'true')
    })

    it.each([
      ['rename', false], ['reopen', false], ['disconnect', false],
      ['rename', true], ['reopen', true], ['disconnect', true],
    ] as const)('binds a pending hold to its original tab across %s (native: %s)', async (change, native) => {
      const { store, title, touch, disconnectSession } = await openTouchStrip()
      const { endConnection } = await import('../../api/connectionLifetime')
      vi.useFakeTimers()
      touch('pointerdown')
      act(() => {
        if (change === 'rename') store.updateTabTitle('Anchor', 'Renamed')
        if (change === 'disconnect') endConnection()
        if (change === 'reopen') {
          store.closeTab('Anchor')
          store.openTab('Anchor', 'New instance')
        }
      })
      if (native) fireEvent.contextMenu(title)
      act(() => { vi.advanceTimersByTime(LONG_PRESS_DELAY_MS) })
      touch('pointerup')
      if (change === 'rename') {
        expect(screen.getByRole('menuitem', { name: 'Close' })).toHaveFocus()
        expect(screen.getByRole('button', { name: 'Tab actions · Renamed' })).toHaveAttribute('aria-expanded', 'true')
      } else {
        expect(screen.queryByRole('menu')).toBeNull()
      }
      expect(disconnectSession).not.toHaveBeenCalled()
    })

    it('requires a new touch to close a tab when the hold ends over its menu', async () => {
      const { ids, user, disconnectSession, title } = await openTouchStrip()
      const right = screen.getByRole('button', { name: 'Right' })
      fireEvent.pointerDown(right, { pointerType: 'touch' })
      fireEvent.pointerCancel(right)
      fireEvent.contextMenu(title)
      expect(screen.getByRole('button', { name: 'Tab actions · Anchor' })).toHaveAttribute('aria-expanded', 'true')
      const close = screen.getByRole('menuitem', { name: 'Close' })
      expect(screen.getByRole('menu')).toHaveClass('[[data-touch-h5]_&>button]:min-h-11')
      fireEvent.click(close, { detail: 1 })
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(ids()).toEqual(['Left', 'Anchor', 'Right'])
      await user.pointer({ keys: '[TouchA]', target: close })
      expect(ids()).toEqual(['Left', 'Right'])
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('Anchor')
      expect(screen.getByRole('button', { name: 'Right' })).toHaveFocus()
    })

    it('opens the touch control for a background tab without activating or closing it', async () => {
      window.desktopHost = browserHost
      const phone = await import('../../lib/phoneWorkspace')
      const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
      const root = document.documentElement
      const previous = root.getAttribute(TOUCH_H5_ATTRIBUTE)
      root.setAttribute(TOUCH_H5_ATTRIBUTE, 'true')
      try {
        const { user, ids } = await openStrip()
        const more = screen.getByRole('button', { name: 'Tab actions · Anchor' })
        expect(more).toHaveClass('h-11', 'w-11')
        expect(more).toHaveAttribute('aria-haspopup', 'menu')
        await user.pointer({ keys: '[TouchA]', target: more })
        expect(more).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('menu', { name: 'Tab actions' })).toBeVisible()
        expect(more.closest('[data-session-tab]')).toHaveAttribute('data-active', 'false')
        expect(ids()).toEqual(['Left', 'Anchor', 'Right'])
        await user.pointer({ keys: '[TouchA]', target: screen.getByRole('menuitem', { name: 'Close Left' }) })
        expect(ids()).toEqual(['Anchor', 'Right'])
      } finally {
        host.mockRestore()
        if (previous === null) root.removeAttribute(TOUCH_H5_ATTRIBUTE)
        else root.setAttribute(TOUCH_H5_ATTRIBUTE, previous)
      }
    })
  })

  async function renderTabMenu() {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const disconnectSession = vi.fn()
    const closeTab = vi.fn()
    useChatStore.setState({ disconnectSession })
    useTabStore.setState({
      tabs: [
        { sessionId: 'left', title: 'Left', type: 'session', status: 'idle' },
        { sessionId: 'target', title: 'Target', type: 'session', status: 'idle' },
        { sessionId: 'right', title: 'Right', type: 'session', status: 'idle' },
      ],
      activeTabId: 'left',
      closeTab,
    })
    render(<TabBar />)
    const previous = screen.getByRole('button', { name: 'Close Left' })
    previous.focus()
    fireEvent.contextMenu(screen.getByText('Target'))
    const removeTarget = () => useTabStore.setState(state => ({ tabs: state.tabs.filter(tab => tab.sessionId !== 'target') }))
    return { previous, removeTarget, closeTab, disconnectSession, useTabStore }
  }

  it('dismisses a lost tab menu without closing its neighbors and restores the previous control', async () => {
    const { previous, removeTarget, closeTab, disconnectSession } = await renderTabMenu()
    const closeRight = screen.getByRole('menuitem', { name: 'Close Right' })
    act(removeTarget)
    fireEvent.click(closeRight)
    expect(closeTab).not.toHaveBeenCalled()
    expect(disconnectSession).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(previous).toHaveFocus()
  })

  it('returns focus to a surviving tab when the menu opener disappears with the target', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    useTabStore.setState({
      tabs: [
        { sessionId: 'target', title: 'Target', type: 'session', status: 'idle' },
        { sessionId: 'survivor', title: 'Survivor', type: 'session', status: 'idle' },
      ],
      activeTabId: 'target',
    })
    render(<TabBar />)
    screen.getByRole('button', { name: 'Close Target' }).focus()
    fireEvent.contextMenu(screen.getByText('Target'))
    act(() => useTabStore.getState().closeTab('target'))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('button', { name: 'Survivor' })).toHaveFocus()
    expect(useTabStore.getState().activeTabId).toBe('survivor')
  })

  it.each(['Close', 'Close Others', 'Close Left', 'Close Right', 'Close Idle Sessions', 'Close All'])(
    'rejects %s when the target vanishes before the menu repaints', async command => {
      const { removeTarget, disconnectSession, closeTab } = await renderTabMenu()
      const item = screen.getByRole('menuitem', { name: command })
      act(() => {
        removeTarget()
        fireEvent.click(item)
      })
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(closeTab).not.toHaveBeenCalled()
      expect(screen.queryByRole('menu')).toBeNull()
    },
  )

  it('drops a restored background tab menu if the session closes and reopens before paint', async () => {
    const { removeTarget, useTabStore, closeTab, disconnectSession } = await renderTabMenu()
    const closeOthers = screen.getByRole('menuitem', { name: 'Close Others' })
    act(() => {
      removeTarget()
      useTabStore.getState().openTab('target', 'Reopened')
      fireEvent.click(closeOthers)
    })
    expect(closeTab).not.toHaveBeenCalled()
    expect(disconnectSession).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('keeps the tab menu visible at the viewport edge and releases it on resize', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    useTabStore.setState({
      tabs: [{ sessionId: 'edge', title: 'Edge', type: 'session', status: 'idle' }],
      activeTabId: 'edge',
    })
    const measure = HTMLElement.prototype.getBoundingClientRect
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') !== 'menu') return measure.call(this)
      return new DOMRect(0, 0, 200, 240)
    })
    try {
      render(<TabBar />)
      const trigger = screen.getByRole('button', { name: 'Edge' })
      trigger.focus()
      fireEvent.contextMenu(trigger, { clientX: window.innerWidth - 1, clientY: window.innerHeight - 1 })
      const menu = screen.getByRole('menu')
      expect(parseFloat(menu.style.left) + 200).toBeLessThanOrEqual(window.innerWidth)
      expect(parseFloat(menu.style.top) + 240).toBeLessThanOrEqual(window.innerHeight)
      expect(within(menu).getByRole('menuitem', { name: 'Close' })).toHaveFocus()
      fireEvent.resize(window)
      expect(menu).not.toBeInTheDocument()
      expect(trigger).toHaveFocus()
    } finally {
      rect.mockRestore()
    }
  })

  it('disables empty tab ranges and retires the menu when the same id is reopened', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    useTabStore.setState({
      tabs: [{ sessionId: 'target', title: 'Target', type: 'session', status: 'idle' }],
      activeTabId: 'target',
    })
    render(<TabBar />)
    fireEvent.contextMenu(screen.getByText('Target'))
    for (const name of ['Close Others', 'Close Left', 'Close Right']) {
      expect(screen.getByRole('menuitem', { name })).toBeDisabled()
    }
    act(() => {
      useTabStore.getState().closeTab('target')
      useTabStore.getState().openTab('target', 'Reopened')
    })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByText('Reopened')).toBeInTheDocument()
  })

  it('uses the current tab order and asks before closing the running right neighbor', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const stopGeneration = vi.fn()
    const disconnectSession = vi.fn()
    useChatStore.setState({ sessions: { running: makeChatSession('streaming') }, stopGeneration, disconnectSession })
    useTabStore.setState({
      tabs: [
        { sessionId: 'running', title: 'Running', type: 'session', status: 'running' },
        { sessionId: 'target', title: 'Target', type: 'session', status: 'idle' },
        { sessionId: 'other', title: 'Other', type: 'session', status: 'idle' },
      ],
      activeTabId: 'target',
    })
    render(<TabBar />)
    fireEvent.contextMenu(screen.getByText('Target'))
    act(() => {
      useTabStore.getState().moveTab(2, 0)
      useTabStore.getState().moveTab(1, 2)
      useTabStore.getState().updateTabTitle('target', 'Renamed')
      fireEvent.click(screen.getByRole('menuitem', { name: 'Close Right' }))
    })
    const dialog = screen.getByRole('dialog', { name: 'Session Running' })
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeInTheDocument()
    expect(useTabStore.getState().tabs).toHaveLength(3)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep Running' }))
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['other', 'target'])
    expect(stopGeneration).not.toHaveBeenCalled()
    expect(disconnectSession).not.toHaveBeenCalled()
  })

  describe('idle session menu', () => {
    const liveStatus = sessionsApiMock.getLiveStatus

    async function renderSessions(sessions: Record<string, PerSessionState> = { Current: makeChatSession('idle') }) {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const { useSessionStore } = await import('../../stores/sessionStore')
      const { useUIStore } = await import('../../stores/uiStore')
      const ids = Object.keys(sessions)
      const connectToSession = vi.fn()
      const disconnectSession = vi.fn()
      const stopGeneration = vi.fn(() => true)
      const addToast = vi.fn()
      liveStatus.mockReset().mockResolvedValue({ sessions: [] })
      useUIStore.setState({ addToast })
      useChatStore.setState({ sessions, connectToSession, disconnectSession, stopGeneration })
      useSessionStore.setState({
        sessions: ids.map(id => ({
          id, title: id, createdAt: '', modifiedAt: '', messageCount: 2,
          projectPath: '-repo', workDir: '/repo', workDirExists: true,
        })),
      })
      useTabStore.setState({
        tabs: ids.map(sessionId => ({ sessionId, title: sessionId, type: 'session' as const, status: 'idle' as const })),
        activeTabId: ids[0]!,
        closedSessionTabs: [],
      })
      const { unmount } = render(<TabBar />)
      const openIds = () => useTabStore.getState().tabs.map(tab => tab.sessionId)
      return { useTabStore, useChatStore, openIds, connectToSession, disconnectSession, stopGeneration, addToast, unmount }
    }

    function idleItem(title = 'Current') {
      fireEvent.contextMenu(screen.getByText(title))
      return screen.getByRole('menuitem', { name: 'Close Idle Sessions' })
    }

    function holdSnapshot() {
      let finish!: () => void
      liveStatus.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ sessions: [] })
      }))
      fireEvent.click(idleItem())
      expect(liveStatus).toHaveBeenCalledOnce()
      return () => act(async () => finish())
    }

    it.each([true, false])('follows a removed idle tab only if focus stayed there (moved: %s)', async moved => {
      const { openIds, disconnectSession } = await renderSessions({
        Left: makeChatSession('streaming'), Current: makeChatSession('idle'), Right: makeChatSession('streaming'),
      })
      const current = screen.getByRole('button', { name: 'Current' })
      current.focus()
      const finish = holdSnapshot()
      expect(current).toHaveFocus()
      const left = screen.getByRole('button', { name: 'Left' })
      const right = screen.getByRole('button', { name: 'Right' })
      if (moved) left.focus()
      await finish()
      expect(openIds()).toEqual(['Left', 'Right'])
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('Current')
      expect(moved ? left : right).toHaveFocus()
      expect(left).toHaveAttribute('aria-pressed', 'true')
    })

    it('close idle sessions includes the active and clicked tabs, protects local and remote work and allows reopening', async () => {
      const { SETTINGS_TAB_ID } = await import('../../stores/tabStore')
      const { useTabStore, useChatStore, openIds, connectToSession, disconnectSession, stopGeneration } = await renderSessions({
        Current: makeChatSession('idle'),
        Target: makeChatSession('idle'),
        Streaming: makeChatSession('streaming'),
        Marked: makeChatSession('idle'),
        Approval: makeChatSession('idle', {
          pendingPermission: { requestId: 'approval', toolName: 'Bash', toolUseId: 'tool', input: {} },
        }),
        Draft: makeChatSession('idle', { composerDraft: { input: 'unsent', attachments: [] } }),
        Queued: makeChatSession('idle'),
        Background: makeSessionWithTasks('idle', [makeBackgroundTask('shell')]),
        Cli: makeChatSession('idle', { cliRunState: 'running' }),
        Lead: makeChatSession('idle'),
        Remote: makeChatSession('idle'),
        Waiting: makeChatSession('idle'),
      })
      act(() => {
        useChatStore.getState().queueUserMessage('Queued', { content: 'later', displayContent: 'later', paused: true })
        const tabs = useTabStore.getState()
        tabs.updateTabStatus('Marked', 'running')
        tabs.openTeamMemberTab('Lead', 'worker', 'Worker')
        tabs.openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
        tabs.setActiveTab('Current')
      })
      const protectedIds = openIds().filter(id => id !== 'Current' && id !== 'Target')
      liveStatus.mockResolvedValueOnce({ sessions: [
        { id: 'Remote', activityState: 'running' }, { id: 'Waiting', activityState: 'waiting' },
      ] })
      const item = idleItem('Target')
      expect(liveStatus).not.toHaveBeenCalled()
      await act(async () => { fireEvent.click(item) })
      expect(liveStatus).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), { includeTeamWorkers: true })
      expect(openIds()).toEqual(protectedIds)
      expect(disconnectSession).toHaveBeenCalledTimes(2)
      expect(disconnectSession).toHaveBeenCalledWith('Current')
      expect(disconnectSession).toHaveBeenCalledWith('Target')
      expect(stopGeneration).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).toBeNull()

      const closed = useTabStore.getState().closedSessionTabs.map(tab => tab.sessionId)
      expect([...closed].sort()).toEqual(['Current', 'Target'])
      fireEvent.contextMenu(screen.getByText('Draft'))
      await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen Closed Tab' })) })
      expect(useTabStore.getState().activeTabId).toBe(closed.at(-1))
      expect(connectToSession).toHaveBeenCalledExactlyOnceWith(closed.at(-1))
    })

    it('close idle sessions is disabled without a local candidate', async () => {
      await renderSessions({
        Current: makeChatSession('idle', { composerDraft: { input: 'keep', attachments: [] } }),
        Busy: makeChatSession('thinking'),
      })
      expect(idleItem()).toBeDisabled()
      expect(liveStatus).not.toHaveBeenCalled()
    })

    it('retires an open menu on host change before the action can run against matching tab IDs', async () => {
      const { endConnection } = await import('../../api/connectionLifetime')
      const { openIds, disconnectSession } = await renderSessions()
      const item = idleItem()
      await act(async () => {
        endConnection()
        fireEvent.click(item)
      })
      expect(screen.queryByRole('menu')).toBeNull()
      expect(liveStatus).not.toHaveBeenCalled()
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(openIds()).toEqual(['Current'])
    })

    it('cancels an idle check even if the strip unmounts before the pending state renders', async () => {
      const { unmount, openIds, disconnectSession } = await renderSessions()
      const item = idleItem()
      await act(async () => {
        fireEvent.click(item)
        unmount()
      })
      expect(liveStatus.mock.calls[0]?.[0]?.aborted).toBe(true)
      expect(openIds()).toEqual(['Current'])
      expect(disconnectSession).not.toHaveBeenCalled()
    })

    it('rechecks new queue rows, approvals, pending composer inserts and team work on an idle lead', async ({ onTestFinished }) => {
      const { useTeamPlanStore } = await import('../../stores/teamPlanStore')
      onTestFinished(() => useTeamPlanStore.setState({ bySession: {} }))
      const { useChatStore, openIds, disconnectSession } = await renderSessions({
        Current: makeChatSession('idle'), Queued: makeChatSession('idle'), Approval: makeChatSession('idle'),
        Insertion: makeChatSession('idle'), Lead: makeChatSession('idle'),
      })
      const finish = holdSnapshot()
      act(() => {
        const chat = useChatStore.getState()
        chat.queueUserMessage('Queued', { content: 'later', displayContent: 'later', paused: true })
        chat.handleServerMessage('Approval', {
          type: 'permission_request', requestId: 'approval', toolName: 'Bash', toolUseId: 'tool', input: {},
        })
        chat.queueComposerInsertion('Insertion', { text: 'new draft' })
        useTeamPlanStore.setState({ bySession: { Lead: {
          plan: {
            schemaVersion: 1, planId: 'plan', sessionId: 'Lead', teamName: 'demo', incarnationId: 'run',
            revision: 1, state: 'running', workDir: '/demo', createdAt: 1, updatedAt: 1,
            leaderRuntime: { providerId: 'fixture', modelId: 'demo' }, members: [], tasks: [],
          },
          busy: false, loading: false, error: null, conflict: false,
        } } })
      })
      await finish()
      expect(openIds()).toEqual(['Queued', 'Approval', 'Insertion', 'Lead'])
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('Current')
    })

    it('protects an unsaved mounted editor while an idle snapshot is pending', async () => {
      const { MentionComposer } = await import('../chat/MentionComposer')
      const { setComposerText } = await import('../chat/composerTestUtils')
      const { openIds, disconnectSession } = await renderSessions({
        Current: makeChatSession('idle'), Spare: makeChatSession('idle'),
      })
      render(
        <div data-testid="chat-input-shell" data-session-id="Current">
          <MentionComposer value="" mentions={[]} onChange={vi.fn()} />
        </div>,
      )
      const finish = holdSnapshot()
      setComposerText('unfinished')
      await finish()
      expect(openIds()).toEqual(['Current'])
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('Spare')
      expect(idleItem()).toBeDisabled()
    })

    it('rechecks a sibling draft saved by the first close when invoked from the keyboard', async ({ onTestFinished }) => {
      const user = userEvent.setup()
      const { useTabStore, useChatStore, openIds, disconnectSession } = await renderSessions({
        Current: makeChatSession('idle'), Next: makeChatSession('idle'),
      })
      onTestFinished(useTabStore.subscribe((state, previous) => {
        if (state.tabs.length === 1 && previous.tabs.length === 2) {
          useChatStore.getState().setComposerDraft('Next', { input: 'just saved', attachments: [] })
        }
      }))
      const item = idleItem()
      await user.keyboard('{End}')
      expect(screen.getByRole('menuitem', { name: 'Close All' })).toHaveFocus()
      await user.keyboard('{ArrowUp}')
      expect(item).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(openIds()).toEqual(['Next'])
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('Current')
    })

    it('keeps all tabs on a malformed live snapshot and allows retry', async () => {
      const { openIds, disconnectSession, addToast } = await renderSessions()
      liveStatus.mockResolvedValueOnce({ sessions: [{ id: '', activityState: 'running' }] })
      const item = idleItem()
      await act(async () => { fireEvent.click(item) })
      expect(openIds()).toEqual(['Current'])
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(addToast).toHaveBeenCalledExactlyOnceWith({
        type: 'error', message: 'Could not check session activity. Try again.',
      })
      expect(idleItem()).toBeEnabled()
    })

    it('asks for background team activity before closing a remote lead whose own turn has finished', async () => {
      const { openIds, disconnectSession } = await renderSessions({
        Current: makeChatSession('idle'), RemoteLead: makeChatSession('idle'),
      })
      const { sessionsApi } = await vi.importActual<typeof import('../../api/sessions')>('../../api/sessions')
      liveStatus.mockImplementationOnce(sessionsApi.getLiveStatus)
      const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
        const includeWorkers = new URL(String(url), 'https://fixture.test').searchParams.get('includeTeamWorkers')
        return Response.json({ sessions: includeWorkers === '1' ? [{ id: 'RemoteLead', activityState: 'running' }] : [] })
      })
      try {
        const item = idleItem()
        await act(async () => { fireEvent.click(item) })
        expect(openIds()).toEqual(['RemoteLead'])
        expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('Current')
        expect(request).toHaveBeenCalledOnce()
        await sessionsApi.getLiveStatus()
        expect(String(request.mock.calls[1]?.[0])).toMatch(/\/api\/sessions\/live-status$/)
      } finally {
        request.mockRestore()
      }
    })

    it('lets the next connection check idle tabs while a cancelled transport is still settling', async () => {
      const { endConnection } = await import('../../api/connectionLifetime')
      const { openIds, disconnectSession } = await renderSessions()
      const finish = holdSnapshot()
      const oldSignal = liveStatus.mock.calls[0]![0]!
      expect(idleItem()).toBeDisabled()
      act(() => endConnection())
      expect(oldSignal.aborted).toBe(true)
      expect(idleItem()).toBeEnabled()
      let resolve!: () => void
      liveStatus.mockImplementationOnce(() => new Promise(done => {
        resolve = () => done({ sessions: [] })
      }))
      fireEvent.click(idleItem())
      await finish()
      expect(idleItem()).toBeDisabled()
      expect(openIds()).toEqual(['Current'])
      await act(async () => resolve())
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('Current')
    })

    it('cancels the check when the tab strip unmounts', async () => {
      const { openIds, disconnectSession, unmount } = await renderSessions()
      const finish = holdSnapshot()
      unmount()
      expect(liveStatus.mock.calls[0]![0]!.aborted).toBe(true)
      await finish()
      expect(openIds()).toEqual(['Current'])
      expect(disconnectSession).not.toHaveBeenCalled()
    })

    it('close idle sessions skips replaced tabs, later arrivals and work started during the snapshot', async () => {
      const { useTabStore, useChatStore, openIds, disconnectSession } = await renderSessions({
        Current: makeChatSession('idle'), Reopened: makeChatSession('idle'),
        Started: makeChatSession('idle'), Writing: makeChatSession('idle'),
      })
      const finish = holdSnapshot()
      expect(disconnectSession).not.toHaveBeenCalled()
      act(() => {
        const tabs = useTabStore.getState()
        tabs.closeTab('Reopened')
        tabs.openTab('Reopened', 'Reopened')
        useChatStore.setState(state => ({ sessions: { ...state.sessions, New: makeChatSession('idle') } }))
        tabs.openTab('New', 'New')
        useChatStore.getState().setPreparingTurn('Started', true)
        useChatStore.getState().setComposerDraft('Writing', { input: 'later', attachments: [] })
      })
      await finish()
      expect(openIds()).toEqual(['Started', 'Writing', 'Reopened', 'New'])
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('Current')
    })

    it('close idle sessions ignores a late snapshot from the previous connection even for the same tab id', async () => {
      const { connectionSignal, endConnection } = await import('../../api/connectionLifetime')
      const { openIds, disconnectSession, addToast } = await renderSessions()
      const finish = holdSnapshot()
      act(() => endConnection())
      const next = connectionSignal()
      await finish()
      expect(openIds()).toEqual(['Current'])
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(addToast).not.toHaveBeenCalled()
      expect(connectionSignal()).toBe(next)
    })

    it.each(['error', 'timeout'])('close idle sessions keeps the connection and allows retry after a status %s', async failure => {
      const { connectionSignal } = await import('../../api/connectionLifetime')
      const { openIds, disconnectSession, addToast } = await renderSessions()
      const owner = connectionSignal()
      const { sessionsApi } = await vi.importActual<typeof import('../../api/sessions')>('../../api/sessions')
      liveStatus.mockImplementationOnce(sessionsApi.getLiveStatus)
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        if (failure === 'timeout') {
          // Let the real client or the menu end a stalled request without sleeping.
          fetch.mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
            const signal = init!.signal!
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }))
        }
        fireEvent.click(idleItem())
        await act(async () => { await vi.runOnlyPendingTimersAsync() })
        expect(liveStatus).toHaveBeenCalledOnce()
        if (failure === 'timeout') expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
        expect(openIds()).toEqual(['Current'])
        expect(disconnectSession).not.toHaveBeenCalled()
        expect(addToast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          message: 'Could not check session activity. Try again.',
        }))
        expect(connectionSignal()).toBe(owner)
        expect(owner.aborted).toBe(false)
        const retry = idleItem()
        await act(async () => { fireEvent.click(retry) })
        expect(liveStatus).toHaveBeenCalledTimes(2)
        expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('Current')
        expect(openIds()).toEqual([])
        expect(connectionSignal()).toBe(owner)
      } finally {
        fetch.mockRestore()
        vi.useRealTimers()
      }
    })
  })

  it('reopens a closed chat tab from the tab menu, and offers it only after one was closed', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const { useSessionStore } = await import('../../stores/sessionStore')
    const connectToSession = vi.fn()
    const disconnectSession = vi.fn()

    useSessionStore.setState({
      sessions: [
        { id: 'tab-a', title: 'Session A', createdAt: '2026-10-01T00:00:00.000Z', modifiedAt: '2026-10-01T00:00:00.000Z', messageCount: 3, projectPath: '-repo', workDir: '/repo', workDirExists: true },
      ],
    } as never)
    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-a', title: 'Session A', type: 'session', status: 'idle' },
        { sessionId: 'tab-b', title: 'Session B', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-b',
      closedSessionTabs: [],
    })
    useChatStore.setState({
      sessions: { 'tab-a': makeChatSession('idle'), 'tab-b': makeChatSession('idle') },
      connectToSession,
      disconnectSession,
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    const previous = screen.getByRole('button', { name: 'Close Session B' })
    previous.focus()
    fireEvent.contextMenu(screen.getByText('Session B'))
    const menu = screen.getByRole('menu', { name: 'Tab actions' })
    expect(screen.getByRole('menuitem', { name: 'Close' })).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(screen.getByRole('menuitem', { name: 'Close All' })).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(menu).not.toBeInTheDocument()
    expect(previous).toHaveFocus()

    fireEvent.contextMenu(screen.getByText('Session B'))
    expect(screen.getByText('Reopen Closed Tab')).toBeDisabled()

    fireEvent.click(screen.getByText('Close Others'))
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['tab-b'])
    expect(disconnectSession).toHaveBeenCalledWith('tab-a')

    fireEvent.contextMenu(screen.getByText('Session B'))
    await act(async () => {
      fireEvent.click(screen.getByText('Reopen Closed Tab'))
    })

    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['tab-b', 'tab-a'])
    expect(useTabStore.getState().activeTabId).toBe('tab-a')
    expect(connectToSession).toHaveBeenCalledWith('tab-a')
    expect(screen.queryByText('Reopen Closed Tab')).not.toBeInTheDocument()
  })

  it('shows a running marker on tabs from tab status, live chat state, or background tasks', async () => {
    const { TabBar } = await import('./TabBar')
    const { useTabStore } = await import('../../stores/tabStore')
    const { useChatStore } = await import('../../stores/chatStore')
    const backgroundRunningSession = makeChatSession('idle')
    backgroundRunningSession.backgroundAgentTasks = {
      'agent-task-1': {
        taskId: 'agent-task-1',
        toolUseId: 'agent-tool-1',
        status: 'running',
        taskType: 'local_agent',
        description: 'Review screenshots',
        startedAt: 1,
        updatedAt: 2,
      },
    }

    useTabStore.setState({
      tabs: [
        { sessionId: 'tab-status-running', title: 'Status Running', type: 'session', status: 'running' },
        { sessionId: 'tab-chat-running', title: 'Chat Running', type: 'session', status: 'idle' },
        { sessionId: 'tab-background-running', title: 'Background Running', type: 'session', status: 'idle' },
        { sessionId: 'tab-idle', title: 'Idle', type: 'session', status: 'idle' },
      ],
      activeTabId: 'tab-status-running',
    })
    useChatStore.setState({
      sessions: {
        'tab-status-running': makeChatSession('idle'),
        'tab-chat-running': makeChatSession('thinking'),
        'tab-background-running': backgroundRunningSession,
        'tab-idle': makeChatSession('idle'),
      },
      disconnectSession: vi.fn(),
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    await act(async () => {
      render(<TabBar />)
    })

    expect(screen.getAllByLabelText('Session running')).toHaveLength(3)
    expect(screen.getByText('Idle').closest('[data-dragging]')?.querySelector('[aria-label="Session running"]')).toBeNull()
  })

  describe('a session waiting on the user', () => {
    // A tool approval, an AskUserQuestion card and an ExitPlanMode review all
    // arrive as `permission_request`; only the tool name differs.
    const request = (requestId: string, toolName = 'Bash'): ServerMessage => ({
      type: 'permission_request',
      requestId,
      toolName,
      toolUseId: `tu-${requestId}`,
      input: {},
    })
    const resolved = (requestId: string, allowed = true): ServerMessage => ({
      type: 'permission_resolved',
      requestId,
      permissionType: 'tool',
      allowed,
    })
    // The store keeps the newest request in `pendingPermission` as a
    // compatibility mirror and every outstanding one in `pendingPermissions`.
    const waiting = (...requestIds: string[]): Partial<PerSessionState> => {
      const requests = requestIds.map((requestId) => ({
        requestId,
        toolName: 'Bash',
        toolUseId: `tu-${requestId}`,
        input: {},
      }))
      return {
        pendingPermission: requests.at(-1) ?? null,
        pendingPermissions: Object.fromEntries(requests.map((request) => [request.requestId, request])),
      }
    }
    const tabOf = (title: string) => screen.getByText(title).closest<HTMLElement>('[data-dragging]')!
    const attentionMark = (title: string) =>
      within(tabOf(title)).queryByRole('img', { name: 'Waiting for your approval' })
    const runningMark = (title: string) => within(tabOf(title)).queryByLabelText('Session running')

    it('keeps a tool request ahead of a team review and ignores an older list after approval', async () => {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useSessionStore } = await import('../../stores/sessionStore')
      const { useTeamPlanStore } = await import('../../stores/teamPlanStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const review = { sessionId: 'lead', planId: 'p', incarnationId: 'i', revision: 3 }
      useTabStore.getState().openTab('lead', 'Team lead')
      useTabStore.getState().openTab('other', 'Reading')
      useChatStore.setState({ sessions: { lead: makeChatSession('idle', waiting('tool')) } })
      useSessionStore.setState({ teamReviews: [review] })
      const original = useTeamPlanStore.getState().bySession
      const { unmount } = render(<TabBar />)
      try {
        expect(screen.getByTestId('tab-attention-jump')).toHaveTextContent('1')
        act(() => useChatStore.setState({ sessions: { lead: makeChatSession('idle') } }))
        expect(attentionMark('Team lead')).toBeVisible()
        const plan = { ...review, revision: 4, state: 'running' } as TeamPlanRecord
        act(() => useTeamPlanStore.setState({ bySession: {
          lead: { plan, loading: false, busy: false, error: null, conflict: false },
        } }))
        expect(attentionMark('Team lead')).toBeNull()
        act(() => useSessionStore.setState({ teamReviews: [{ ...review }] }))
        expect(attentionMark('Team lead')).toBeNull()
        act(() => useChatStore.setState({ sessions: { lead: makeChatSession('idle', waiting('next-tool')) } }))
        expect(attentionMark('Team lead')).toBeVisible()
        act(() => useChatStore.setState({ sessions: { lead: makeChatSession('idle') } }))
        act(() => useSessionStore.setState({ teamReviews: [{ ...review, incarnationId: 'replacement' }] }))
        expect(attentionMark('Team lead')).toBeVisible()
        act(() => useSessionStore.setState({ teamReviews: [{ ...review, planId: 'addition' }] }))
        expect(attentionMark('Team lead')).toBeVisible()
        act(() => {
          useTeamPlanStore.setState({ bySession: {
            lead: { plan: { ...plan, sessionId: 'other' }, loading: false, busy: false, error: null, conflict: false },
          } })
          useSessionStore.setState({ teamReviews: [review] })
        })
        expect(attentionMark('Team lead')).toBeVisible()
      } finally {
        unmount()
        useTeamPlanStore.setState({ bySession: original })
      }
    })

    it('shows reported phone activity and jumps only to waiting sessions with tabs', async () => {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const store = useTabStore.getState()
      store.openTab('reading', 'Reading')
      store.openTab('working', 'Other run')
      store.openTab('approval', 'Other approval')
      store.setActiveTab('reading')
      const live = new Map([['working', 'running'], ['approval', 'waiting'], ['unopened', 'waiting']] as const)
      const { rerender } = render(<TabBar liveActivity={live} />)
      expect(runningMark('Other run')).toBeVisible()
      expect(attentionMark('Other approval')).toBeVisible()
      const jump = screen.getByTestId('tab-attention-jump')
      expect(jump).toHaveTextContent('1')
      fireEvent.click(jump)
      expect(useTabStore.getState().activeTabId).toBe('approval')
      expect(useTabStore.getState().tabs.every(tab => tab.status === 'idle')).toBe(true)
      rerender(<TabBar liveActivity={new Map()} />)
      expect(attentionMark('Other approval')).toBeNull()
      expect(runningMark('Other run')).toBeNull()
    })

    async function renderStrip(
      titles: Record<string, string>,
      activeTabId: string,
      sessions: Record<string, PerSessionState> = {},
    ) {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')

      useTabStore.setState({
        tabs: Object.entries(titles).map(([sessionId, title]) => ({
          sessionId,
          title,
          type: 'session' as const,
          status: 'idle' as const,
        })),
        activeTabId,
      })
      useChatStore.setState({
        sessions: Object.fromEntries(Object.keys(titles).map((id) => [id, sessions[id] ?? makeChatSession('idle')])),
        disconnectSession: vi.fn(),
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      await act(async () => {
        render(<TabBar />)
      })

      return {
        useChatStore,
        useTabStore,
        // The real reducer, driven the way the socket drives it.
        receive: (sessionId: string, message: ServerMessage) => act(() => {
          useChatStore.getState().handleServerMessage(sessionId, message)
        }),
      }
    }

    it('marks the tab while a request is open and gives it back to the running marker once answered', async () => {
      const { receive } = await renderStrip({ waiting: 'Waiting', quiet: 'Quiet' }, 'quiet')

      await receive('waiting', request('r1'))

      expect(tabOf('Waiting')).toHaveAttribute('data-attention', 'true')
      expect(attentionMark('Waiting')).toBeInTheDocument()
      // Parked on a card is "running" by chatState as well. The brand dot said
      // the session was working and could be left alone, which is exactly what
      // was not true of it, so it must not be drawn beside the mark.
      expect(runningMark('Waiting')).toBeNull()
      expect(tabOf('Quiet')).toHaveAttribute('data-attention', 'false')
      expect(attentionMark('Quiet')).toBeNull()

      await receive('waiting', resolved('r1'))

      expect(tabOf('Waiting')).toHaveAttribute('data-attention', 'false')
      expect(attentionMark('Waiting')).toBeNull()
      // An allowed tool runs on, so the tab is back to reporting that.
      expect(runningMark('Waiting')).toBeInTheDocument()
    })

    it('stays lit when a status message overwrites chatState under a card that is still open', async () => {
      const { receive, useChatStore } = await renderStrip({ waiting: 'Waiting' }, 'waiting')

      await receive('waiting', request('r1'))
      expect(useChatStore.getState().sessions.waiting?.chatState).toBe('permission_pending')
      await receive('waiting', { type: 'status', state: 'tool_executing' })

      // The precondition that makes this a regression test: a rule that read
      // chatState would see "not waiting" from here on, under a live card.
      expect(useChatStore.getState().sessions.waiting?.chatState).toBe('tool_executing')
      expect(tabOf('Waiting')).toHaveAttribute('data-attention', 'true')
      expect(attentionMark('Waiting')).toBeInTheDocument()
    })

    it('does not light for chatState alone, because nothing renders a card for it', async () => {
      await renderStrip({ empty: 'Empty' }, 'empty', { empty: makeChatSession('permission_pending') })

      expect(tabOf('Empty')).toHaveAttribute('data-attention', 'false')
      expect(attentionMark('Empty')).toBeNull()
      // It is still not idle, so the tab keeps saying it is running.
      expect(runningMark('Empty')).toBeInTheDocument()
    })

    it.each(['Bash', 'AskUserQuestion', 'ExitPlanMode'])('lights for a %s request', async (toolName) => {
      const { receive } = await renderStrip({ waiting: 'Waiting' }, 'waiting')

      await receive('waiting', request('r1', toolName))

      expect(attentionMark('Waiting')).toBeInTheDocument()
    })

    it('does not light for a Computer Use request, which has no card to answer', async () => {
      const computerUse = { requestId: 'cu-1', request: {} as never }
      await renderStrip({ cu: 'Computer use' }, 'cu', {
        cu: makeChatSession('idle', {
          pendingComputerUsePermission: computerUse,
          pendingComputerUsePermissions: { 'cu-1': computerUse },
        }),
      })

      expect(tabOf('Computer use')).toHaveAttribute('data-attention', 'false')
      expect(attentionMark('Computer use')).toBeNull()
    })

    it('outranks the running marker for a session that is also mid-turn', async () => {
      await renderStrip({ busy: 'Busy' }, 'busy', { busy: makeChatSession('thinking', waiting('r1')) })

      expect(attentionMark('Busy')).toBeInTheDocument()
      expect(runningMark('Busy')).toBeNull()
    })

    it('still shows the error dot for a failed tab that is neither running nor waiting', async () => {
      const { useTabStore } = await renderStrip({ failed: 'Failed', quiet: 'Quiet' }, 'quiet')

      act(() => {
        useTabStore.getState().updateTabStatus('failed', 'error')
      })

      // The dot is decorative and has no name, so it is found by its danger colour.
      expect(tabOf('Failed').querySelector('[class*="--color-error"]')).toBeInTheDocument()
      expect(attentionMark('Failed')).toBeNull()
      expect(runningMark('Failed')).toBeNull()
      expect(tabOf('Quiet').querySelector('[class*="--color-error"]')).toBeNull()
    })

    it('ranks waiting above an earlier failure: the failed turn is over, the card is not', async () => {
      const { receive, useTabStore } = await renderStrip({ failed: 'Failed', quiet: 'Quiet' }, 'quiet')
      act(() => {
        useTabStore.getState().updateTabStatus('failed', 'error')
      })

      await receive('failed', request('rf'))

      expect(attentionMark('Failed')).toBeInTheDocument()
      expect(tabOf('Failed').querySelector('[class*="--color-error"]')).toBeNull()

      // And it goes once the card is answered.
      await receive('failed', resolved('rf', false))
      expect(attentionMark('Failed')).toBeNull()
    })

    it('lights a background tab and the active tab alike, and only the ones that are waiting', async () => {
      const { receive } = await renderStrip({ a: 'Alpha', b: 'Bravo', c: 'Charlie' }, 'a')

      await receive('a', request('ra'))
      await receive('c', request('rc'))

      expect(tabOf('Alpha')).toHaveAttribute('data-attention', 'true')
      expect(tabOf('Bravo')).toHaveAttribute('data-attention', 'false')
      expect(tabOf('Charlie')).toHaveAttribute('data-attention', 'true')
      expect(screen.getAllByRole('img', { name: 'Waiting for your approval' })).toHaveLength(2)
    })

    it('stays lit until the last of several requests is answered', async () => {
      const { receive } = await renderStrip({ waiting: 'Waiting' }, 'waiting')

      await receive('waiting', request('r1'))
      await receive('waiting', request('r2', 'AskUserQuestion'))
      await receive('waiting', resolved('r1'))

      expect(attentionMark('Waiting')).toBeInTheDocument()

      await receive('waiting', resolved('r2'))

      expect(attentionMark('Waiting')).toBeNull()
    })

    it('swaps the mark into the same 14px slot the running dot uses, so the title does not move', async () => {
      const { receive } = await renderStrip({ waiting: 'Waiting' }, 'waiting')
      const slot = () => tabOf('Waiting').firstElementChild as HTMLElement

      await receive('waiting', { type: 'status', state: 'thinking' })
      expect(runningMark('Waiting')).toBeInTheDocument()
      expect(slot()).toHaveClass('w-[14px]', 'mr-1.5')

      await receive('waiting', request('r1'))
      expect(attentionMark('Waiting')).toBeInTheDocument()
      expect(slot()).toHaveClass('w-[14px]', 'mr-1.5')
    })

    it('does not rerender when requests change without changing which tabs are waiting', async () => {
      const { TabBar } = await import('./TabBar')
      const { useTabStore } = await import('../../stores/tabStore')
      const { useChatStore } = await import('../../stores/chatStore')
      const { useSessionStore } = await import('../../stores/sessionStore')

      useTabStore.setState({
        tabs: [{ sessionId: 'tab-1', title: 'Workspace Session', type: 'session', status: 'idle' }],
        activeTabId: 'tab-1',
      })
      useChatStore.setState({
        sessions: {
          'tab-1': makeChatSession('idle', waiting('r1')),
          ghost: makeChatSession('idle'),
        },
        disconnectSession: vi.fn(),
      } as Partial<ReturnType<typeof useChatStore.getState>>)
      useSessionStore.setState({
        sessions: [{
          id: 'tab-1',
          title: 'Workspace Session',
          createdAt: '2026-05-13T00:00:00.000Z',
          modifiedAt: '2026-05-13T00:00:00.000Z',
          messageCount: 0,
          projectPath: '/repo',
          workDir: '/repo/worktree',
          workDirExists: true,
        }],
        activeSessionId: 'tab-1',
      })

      await act(async () => {
        render(<TabBar />)
      })
      expect(openProjectMenuMock.paths[openProjectMenuMock.paths.length - 1]).toBe('/repo/worktree')

      openProjectMenuMock.paths = []
      await act(async () => {
        useChatStore.setState((state) => ({
          sessions: {
            ...state.sessions,
            // Same request, fresh objects: what a replayed permission_request does.
            'tab-1': { ...state.sessions['tab-1']!, ...waiting('r1') },
            // A session with no tab is not this strip's business.
            ghost: { ...state.sessions.ghost!, ...waiting('r2') },
          },
        }))
      })
      expect(openProjectMenuMock.paths).toEqual([])

      // Positive control: a change that does alter the set does rerender.
      await act(async () => {
        useChatStore.getState().handleServerMessage('tab-1', resolved('r1'))
      })
      expect(openProjectMenuMock.paths.length).toBeGreaterThan(0)
    })

    describe('scrolled out of view', () => {
      // The strip is 840 wide and scrolled to 300, so both chevrons are in. Each
      // case moves only the tabs' own rects against that.
      async function renderScrolledStrip() {
        const view = await renderStrip({ a: 'Alpha', b: 'Bravo', c: 'Charlie', d: 'Delta' }, 'b')
        const strip = screen.getByTestId('tab-bar-scroll-region')
        stubRect(strip, 0, 840)
        Object.defineProperty(strip, 'clientWidth', { configurable: true, get: () => 840 })
        Object.defineProperty(strip, 'scrollWidth', { configurable: true, get: () => 1600 })
        Object.defineProperty(strip, 'scrollLeft', { configurable: true, get: () => 300 })
        Object.defineProperty(strip, 'scrollBy', { configurable: true, value: vi.fn() })

        const place = (title: string, left: number, right: number) => stubRect(tabOf(title), left, right)
        place('Alpha', -400, -260)
        place('Bravo', 20, 160)
        place('Charlie', 600, 740)
        place('Delta', 900, 1040)
        const scrolled = () => act(() => { fireEvent.scroll(strip) })
        scrolled()

        return { ...view, place, scrolled }
      }
      const hintOn = (side: 'left' | 'right') => screen.queryByTestId(`tab-strip-attention-${side}`)

      it('hints on the right chevron when a waiting tab is cut off past the right edge', async () => {
        const { receive } = await renderScrolledStrip()

        await receive('d', request('rd'))

        expect(hintOn('right')).toBeInTheDocument()
        expect(hintOn('left')).not.toBeInTheDocument()
      })

      it('hints on the left chevron when a waiting tab is cut off past the left edge', async () => {
        const { receive } = await renderScrolledStrip()

        await receive('a', request('ra'))

        expect(hintOn('left')).toBeInTheDocument()
        expect(hintOn('right')).not.toBeInTheDocument()
      })

      it('hints on both sides when waiting tabs are cut off on both', async () => {
        const { receive } = await renderScrolledStrip()

        await receive('a', request('ra'))
        await receive('d', request('rd'))

        expect(hintOn('left')).toBeInTheDocument()
        expect(hintOn('right')).toBeInTheDocument()
      })

      it('describes the hint to a screen reader without renaming the chevron', async () => {
        const { receive } = await renderScrolledStrip()

        await receive('d', request('rd'))

        const chevron = screen.getByRole('button', { name: 'Scroll tabs right' })
        const describedBy = chevron.getAttribute('aria-describedby')
        expect(describedBy).toBeTruthy()
        expect(document.getElementById(describedBy!)).toHaveTextContent('Waiting for your approval')
        expect(chevron).toHaveAttribute('title', 'Waiting for your approval')
        // The other chevron has nothing to say and says nothing.
        expect(screen.getByRole('button', { name: 'Scroll tabs left' })).not.toHaveAttribute('aria-describedby')
      })

      it('lets go of the hint once the waiting tab is scrolled fully into view', async () => {
        const { receive, place, scrolled } = await renderScrolledStrip()
        await receive('d', request('rd'))
        expect(hintOn('right')).toBeInTheDocument()

        place('Delta', 500, 640)
        scrolled()

        expect(hintOn('right')).not.toBeInTheDocument()
      })

      it('says nothing for a tab that is cut off but not waiting', async () => {
        const { receive } = await renderScrolledStrip()

        // Someone else is waiting, and in view. Alpha and Delta are out of view
        // but idle: being out of view is not what the hint is about.
        await receive('c', request('rc'))

        expect(hintOn('left')).not.toBeInTheDocument()
        expect(hintOn('right')).not.toBeInTheDocument()
      })

      it('says nothing for a waiting tab that is whole, because its own mark is on screen', async () => {
        const { receive } = await renderScrolledStrip()

        await receive('b', request('rb'))
        await receive('c', request('rc'))

        expect(hintOn('left')).not.toBeInTheDocument()
        expect(hintOn('right')).not.toBeInTheDocument()
      })

      it('gives a subpixel of slack, and no more than that', async () => {
        const { receive, place, scrolled } = await renderScrolledStrip()
        await receive('d', request('rd'))

        // One pixel past the strip's 840 edge is layout rounding, not a clip.
        place('Delta', 700, 841)
        scrolled()
        expect(hintOn('right')).not.toBeInTheDocument()

        place('Delta', 700, 842)
        scrolled()
        expect(hintOn('right')).toBeInTheDocument()
      })

      it('follows a request that arrives and is answered while the strip stands still', async () => {
        const { receive } = await renderScrolledStrip()
        // No scroll and no resize from here on: only the store moves.
        expect(hintOn('right')).not.toBeInTheDocument()

        await receive('d', request('rd'))
        expect(hintOn('right')).toBeInTheDocument()

        await receive('d', resolved('rd'))
        expect(hintOn('right')).not.toBeInTheDocument()
      })
    })

    describe('jumping to the next one', () => {
      const jump = () => screen.queryByTestId('tab-attention-jump')

      it('is not offered while nothing is waiting', async () => {
        await renderStrip({ a: 'Alpha', b: 'Bravo' }, 'a')

        expect(jump()).not.toBeInTheDocument()
      })

      it('is not offered when the only waiting session is the one on screen', async () => {
        const { receive } = await renderStrip({ a: 'Alpha', b: 'Bravo' }, 'a')

        await receive('a', request('ra'))

        // Its own mark is lit, but there is nowhere else to go.
        expect(attentionMark('Alpha')).toBeInTheDocument()
        expect(jump()).not.toBeInTheDocument()
      })

      it('counts the other waiting sessions and sits with the toolbar buttons', async () => {
        const { receive } = await renderStrip({ a: 'Alpha', b: 'Bravo', c: 'Charlie', d: 'Delta' }, 'a')

        await receive('a', request('ra'))
        await receive('c', request('rc'))
        await receive('d', request('rd'))

        // Alpha is on screen, so it is not somewhere to jump to.
        const button = within(screen.getByTestId('workspace-window-header')).getByTestId('tab-attention-jump')
        expect(button).toHaveTextContent('2')
        expect(button).toHaveAccessibleName('Jump to the next waiting session (2 waiting)')
      })

      it('takes you to the next waiting tab after the active one, in strip order', async () => {
        const { receive, useTabStore } = await renderStrip({ a: 'Alpha', b: 'Bravo', c: 'Charlie', d: 'Delta' }, 'a')
        await receive('c', request('rc'))
        await receive('d', request('rd'))

        fireEvent.click(jump()!)
        expect(useTabStore.getState().activeTabId).toBe('c')

        // From Charlie the only other waiting tab is Delta, and then back again.
        fireEvent.click(jump()!)
        expect(useTabStore.getState().activeTabId).toBe('d')
        fireEvent.click(jump()!)
        expect(useTabStore.getState().activeTabId).toBe('c')
      })

      it('wraps past the end of the strip', async () => {
        const { receive, useTabStore } = await renderStrip({ a: 'Alpha', b: 'Bravo', c: 'Charlie', d: 'Delta' }, 'd')
        await receive('a', request('ra'))
        await receive('c', request('rc'))

        fireEvent.click(jump()!)

        expect(useTabStore.getState().activeTabId).toBe('a')
      })

      it('brings the tab it lands on into view', async () => {
        const { receive } = await renderStrip({ a: 'Alpha', b: 'Bravo', c: 'Charlie' }, 'a')
        await receive('c', request('rc'))
        scrollIntoViewMock.mockClear()

        fireEvent.click(jump()!)

        expect(scrollIntoViewMock).toHaveBeenCalled()
      })

      it('counts down as requests are answered and leaves with the last one', async () => {
        const { receive } = await renderStrip({ a: 'Alpha', b: 'Bravo', c: 'Charlie' }, 'a')
        await receive('b', request('rb'))
        await receive('c', request('rc'))
        expect(jump()).toHaveTextContent('2')

        await receive('b', resolved('rb'))
        expect(jump()).toHaveTextContent('1')

        await receive('c', resolved('rc'))
        expect(jump()).not.toBeInTheDocument()
      })

      it('is offered from a tab that is not a session, such as Settings', async () => {
        const { TabBar } = await import('./TabBar')
        const { useTabStore } = await import('../../stores/tabStore')
        const { useChatStore } = await import('../../stores/chatStore')
        useTabStore.setState({
          tabs: [
            { sessionId: '__settings__', title: 'Settings', type: 'settings', status: 'idle' },
            { sessionId: 'a', title: 'Alpha', type: 'session', status: 'idle' },
          ],
          activeTabId: '__settings__',
        })
        useChatStore.setState({
          sessions: { a: makeChatSession('idle', waiting('ra')) },
          disconnectSession: vi.fn(),
        } as Partial<ReturnType<typeof useChatStore.getState>>)
        await act(async () => {
          render(<TabBar />)
        })

        fireEvent.click(jump()!)

        expect(useTabStore.getState().activeTabId).toBe('a')
      })
    })
  })
})
