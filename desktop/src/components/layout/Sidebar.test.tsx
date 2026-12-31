import { ContentRouter } from './ContentRouter'
import { useSessionPins } from './useSessionPins'
import { ApiError, getBaseUrl, setBaseUrl } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { reviewApi } from '@/api/review'
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts'
import * as phone from '@/lib/phoneWorkspace'
import type { WorkspaceEvent, WorkspaceRequest } from '../../../../src/shared/phoneWorkspace'
import { TOUCH_H5_ATTRIBUTE } from '@/lib/touchH5'
import { usePhoneWorkspaceBack } from '../mobile/mobileNavigation'
import { MobileAttentionDot } from './MobileAttentionDot'
vi.mock('../../pages/ActiveSession', () => ({ ActiveSession: () => null }))
vi.mock('../../pages/Settings', () => ({ Settings: () => null }))
vi.mock('../../pages/ScheduledTasks', () => ({ ScheduledTasks: () => null }))
vi.mock('../../pages/ExtensionMarket', () => ({ ExtensionMarket: () => null }))
vi.mock('../../pages/TerminalSettings', () => ({ TerminalSettings: () => null }))
vi.mock('../../pages/EmptySession', () => ({
  EmptySession: () => <input aria-label="Draft text" />,
}))
import { Profiler, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { resolveAppRegion } from '../../test/appRegion'
import type {
  DesktopUiPreferencesResponse,
  SidebarProjectPreferences,
} from '../../api/desktopUiPreferences'

const desktopUiPreferencesApiMock = vi.hoisted(() => ({
  getProjectDirectories: vi.fn(),
  updateProjectDirectories: vi.fn(),
  updateSidebarPreferences: vi.fn(),
  updateProjectDisplayName: vi.fn(),
}))

vi.mock('../../api/desktopUiPreferences', () => ({
  desktopUiPreferencesApi: desktopUiPreferencesApiMock,
}))

const sessionsApiMock = vi.hoisted(() => ({
  pinSession: vi.fn(),
  setArchived: vi.fn(),
  getSummary: vi.fn(),
  getAttention: vi.fn(),
  getFullHistory: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
  listProjectHistory: vi.fn(),
  getGitInfo: vi.fn(),
  getRepositoryContext: vi.fn(),
  getRecentProjects: vi.fn(),
  createRepositoryBranch: vi.fn(),
}))

const repositoryContextMock = sessionsApiMock.getRepositoryContext

vi.mock('../../api/sessions', () => ({
  sessionsApi: sessionsApiMock,
}))

const agentsApiMock = vi.hoisted(() => ({
  list: vi.fn(),
}))

vi.mock('../../api/agents', () => ({
  agentsApi: agentsApiMock,
}))

const openTargetStoreMock = vi.hoisted(() => ({
  ensureTargets: vi.fn(),
  openTarget: vi.fn(),
  platform: 'darwin',
  targets: [{ id: 'finder', kind: 'file_manager', label: 'Finder', platform: 'darwin' }],
}))

vi.mock('../../stores/openTargetStore', () => ({
  useOpenTargetStore: Object.assign(
    (selector: (state: typeof openTargetStoreMock) => unknown) => selector(openTargetStoreMock),
    { getState: () => openTargetStoreMock },
  ),
}))

vi.mock('../../i18n', () => ({
  useTranslation: () => (key: string, params?: Record<string, string | number>) => {
    const translations: Record<string, string> = {
      'sidebar.newSession': 'New Session',
      'sidebar.scheduled': 'Scheduled',
      'sidebar.extensions': 'Extension Market',
      'sidebar.settings': 'Settings',
      'settings.tab.h5Access': 'Phone connection',
      'sidebar.searchPlaceholder': 'Search sessions',
      'sidebar.noSessions': 'No sessions',
      'sidebar.noMatching': 'No matching sessions',
      'sidebar.sessionListFailed': 'Session list failed',
      'sidebar.refreshSessions': 'Refresh sessions',
      'search.global.trigger': 'Search chats',
      'sidebar.projects': 'Projects',
      'sidebar.projectMenu': 'Project menu',
      'sidebar.newProject': 'New project',
      'sidebar.archiveAllChats': 'Archive all chats',
      'sidebar.archivedSessionsInProject': 'Archived in {project}',
      'sidebar.organizeSidebar': 'Organize sidebar',
      'sidebar.sortCondition': 'Sort condition',
      'sidebar.organizeByProject': 'By project',
      'sidebar.organizeByRecentProject': 'Recent projects',
      'sidebar.organizeByTime': 'By time',
      'sidebar.sortByCreatedAt': 'Created time',
      'sidebar.sortByUpdatedAt': 'Updated time',
      'sidebar.newBlankProject': 'New blank project',
      'sidebar.newBlankSession': 'New blank session',
      'sidebar.projectEditor.editTitle': 'Edit project',
      'sidebar.projectEditor.name': 'Project name',
      'sidebar.projectEditor.realPathHint': 'This project path is fixed and cannot be changed here.',
      'sidebar.projectEditor.restoreFolderName': 'Restore folder name',
      'sidebar.projectEditor.actionFailed': 'Could not save the project changes.',
      'sidebar.projectEditor.nameRequired': 'A project name is required.',
      'sidebar.projectEditor.nameTooLong': 'Project names can be at most 80 characters.',
      'sidebar.useExistingFolder': 'Use existing folder',
      'sidebar.chooseProjectFolderUnavailable': 'Folder selection is only available in the desktop app.',
      'sidebar.projectActions': 'Project actions for {project}',
      'echoflowsihub.more': 'More actions for {name}',
      'sidebar.archiveRestoreNamed': 'Restore session: {title}',
      'sidebar.pinProject': 'Pin Project',
      'sidebar.unpinProject': 'Unpin Project',
      'sidebar.moveProjectUp': 'Move project up',
      'sidebar.moveProjectDown': 'Move project down',
      'sidebar.openInFileManager.darwin': 'Open in Finder',
      'sidebar.openInFileManager.win32': 'Open in File Explorer',
      'sidebar.openInFileManager.linux': 'Open in File Manager',
      'sidebar.openInFileManager.default': 'Open in File Manager',
      'sidebar.openInFileManagerFailed': 'Could not open the project in the file manager.',
      'sidebar.openInFileManagerUnavailable': 'No file manager is available.',
      'sidebar.hideProjectFromSidebar': 'Hide from Sidebar',
      'sidebar.restoreProjectToSidebar': 'Restore to Sidebar',
      'sidebar.restoreHiddenProjects': 'Restore hidden projects ({count})',
      'sidebar.projectHidden': '{project} was hidden from the sidebar. Existing sessions were not deleted.',
      'sidebar.newSessionInProject': 'New session in {project}',
      'sidebar.showMoreSessions': 'Expand display',
      'sidebar.showFewerSessions': 'Collapse display',
      'sidebar.expandProject': 'Expand {project}',
      'sidebar.collapseProject': 'Collapse {project}',
      'sidebar.worktree': 'worktree',
      'sidebar.sessionRunning': 'Session running',
      'sidebar.sessionNeedsAttention': 'Waiting for your approval',
      'sidebar.taskView': 'Task view',
      'sidebar.tasks': 'Tasks',
      'inbox.itemMenu': 'Task actions for {name}',
      'inbox.attentionCount': 'Chats: {sessions} · Requests: {requests}',
      'inbox.pendingCount': 'Pending: {count}',
      'inbox.question': 'Answer question',
      'inbox.teamPlan': 'Review team plan',
      'inbox.remindShort': 'Remind in 15 minutes',
      'inbox.cancel': 'Cancel reminder',
      'inbox.later': 'Snoozed',
      'inbox.uncertain': 'Check in chat',
      'sidebar.taskGroup.running': 'In progress',
      'sidebar.taskGroup.today': 'Today',
      'sidebar.taskGroup.yesterday': 'Yesterday',
      'sidebar.taskGroup.last7Days': 'Previous 7 days',
      'sidebar.taskGroup.last30Days': 'Previous 30 days',
      'sidebar.taskGroup.earlier': 'Earlier',
      'common.retry': 'Retry',
      'common.loading': 'Loading...',
      'common.cancel': 'Cancel',
      'common.delete': 'Delete',
      'common.rename': 'Rename',
      'common.save': 'Save',
      'sidebar.timeGroup.today': 'Today',
      'sidebar.timeGroup.yesterday': 'Yesterday',
      'sidebar.timeGroup.last7days': 'Last 7 Days',
      'sidebar.timeGroup.last30days': 'Last 30 Days',
      'sidebar.timeGroup.older': 'Older',
      'sidebar.missingDir': 'Missing',
      'sidebar.confirmDelete': 'Delete this session? This cannot be undone.',
      'sidebar.batchManage': 'Batch manage',
      'sidebar.batchSelectedCount': '{count} selected',
      'sidebar.batchSelectAll': 'Select all',
      'sidebar.batchDeselectAll': 'Deselect all',
      'sidebar.batchSelectGroup': 'Select {group}',
      'sidebar.batchDeleteSelected': 'Delete selected ({count})',
      'sidebar.batchDeleteConfirm': 'Delete {count} sessions? This cannot be undone.',
      'sidebar.batchDeleteConfirmBody': 'The following sessions will be deleted:',
      'sidebar.batchDeleteMore': '...and {count} more',
      'sidebar.batchExit': 'Cancel batch mode',
      'sidebar.batchDeleteSucceeded': 'Deleted {count} sessions.',
      'sidebar.batchDeleteFailed': '{count} sessions could not be deleted.',
      'sidebar.collapse': 'Collapse sidebar',
      'sidebar.expand': 'Expand sidebar',
      'session.lastUpdated': 'last updated {time}',
      'sidebar.sessionStatus.attention': 'Needs you',
      'session.timeJustNow': 'just now',
      'session.timeMinutes': '{n}m ago',
      'session.timeHours': '{n}h ago',
      'session.timeDays': '{n}d ago',
    }

    let text = translations[key] ?? key
    for (const [name, value] of Object.entries(params ?? {})) {
      text = text.replace(new RegExp(`\\{${name}\\}`, 'g'), String(value))
    }
    return text
  },
}))

vi.mock('./ProjectEditorModal', () => ({
  ProjectEditorModal: (props: {
    open: boolean
    mode: 'create' | 'edit'
    sourceFolder?: string
    logicalRoot?: string
    initialName?: string
    suggestedName?: string
    loading?: boolean
    error?: string | null
    onClose: () => void
    onSourceFolderChange?: (path: string) => void
    onSubmit: (submission: { name: string; sourceFolder: string; logicalRoot: string }) => void | Promise<void>
    onRestoreFolderName?: () => void | Promise<void>
    onRemoveFromSidebar?: () => void | Promise<void>
  }) => {
    if (!props.open) return null
    const sourceFolder = props.sourceFolder ?? props.logicalRoot ?? ''
    const logicalRoot = props.logicalRoot ?? sourceFolder
    const name = props.mode === 'create' ? 'Created project' : 'Edited project'

    return (
      <div
        role="dialog"
        aria-label={`${props.mode} project editor`}
        data-testid="project-editor-modal"
        data-source-folder={sourceFolder}
        data-logical-root={logicalRoot}
        data-initial-name={props.initialName ?? ''}
        data-suggested-name={props.suggestedName ?? ''}
        data-loading={props.loading ? 'true' : 'false'}
      >
        {props.mode === 'create' && (
          <>
            <button type="button" onClick={() => props.onSourceFolderChange?.('/workspace/repository/packages/app')}>
              Choose project source
            </button>
            <button type="button" onClick={() => props.onSourceFolderChange?.('/workspace/other')}>
              Choose other project source
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => void props.onSubmit({ name, sourceFolder, logicalRoot })}
        >
          Submit {props.mode} project
        </button>
        {props.suggestedName && (
          <button
            type="button"
            onClick={() => void props.onSubmit({
              name: props.suggestedName!.trim().replace(/\s+/g, ' '),
              sourceFolder,
              logicalRoot,
            })}
          >
            Submit folder project name
          </button>
        )}
        {props.onRestoreFolderName && (
          <button type="button" onClick={() => void props.onRestoreFolderName?.()}>
            Restore folder name
          </button>
        )}
        {props.onRemoveFromSidebar && (
          <button type="button" onClick={() => void props.onRemoveFromSidebar?.()}>
            Remove project from sidebar
          </button>
        )}
        <button type="button" onClick={props.onClose}>Close project editor</button>
      </div>
    )
  },
}))

import { Sidebar } from './Sidebar'
import { ToastContainer } from './Toast'
import { browserHost } from '@/lib/desktopHost/browserHost'
import { useChatStore } from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useTabStore } from '../../stores/tabStore'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { useUIStore } from '../../stores/uiStore'
import {
  captureProjectDisplayNameHydrationRevision,
  hydrateProjectDisplayNames,
} from '../../stores/projectDisplayNameStore'
import type { SessionListItem } from '../../types/session'
import type { PerSessionState } from '../../stores/chatStore'

const PROJECT_ORDER_STORAGE_KEY = 'agentmates-sidebar-project-order'
const PROJECT_PINNED_STORAGE_KEY = 'agentmates-sidebar-pinned-projects'
const PROJECT_HIDDEN_STORAGE_KEY = 'agentmates-sidebar-hidden-projects'
const PROJECT_COLLAPSED_STORAGE_KEY = 'agentmates-sidebar-collapsed-projects'
const PROJECT_ORGANIZATION_STORAGE_KEY = 'agentmates-sidebar-project-organization'
const PROJECT_SORT_STORAGE_KEY = 'agentmates-sidebar-project-sort'

function makeSession(
  id: string,
  title: string,
  projectRoot: string,
  modifiedAt: string,
): SessionListItem {
  return {
    id,
    title,
    createdAt: modifiedAt,
    modifiedAt,
    messageCount: 1,
    projectPath: projectRoot,
    projectRoot,
    workDir: projectRoot,
    workDirExists: true,
  }
}

function makeChatSessionState(overrides: Partial<PerSessionState> = {}): PerSessionState {
  return {
    messages: [],
    chatState: 'idle',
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

// 一条挂起的授权请求，形状与 store 里的一致：`pendingPermission` 是最新一条的镜像，
// `pendingPermissions` 是全集。
const openRequest: Partial<PerSessionState> = {
  pendingPermission: { requestId: 'r1', toolName: 'Bash', toolUseId: 'tu-1', input: {} },
  pendingPermissions: { r1: { requestId: 'r1', toolName: 'Bash', toolUseId: 'tu-1', input: {} } },
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function makeDesktopUiPreferencesResponse({
  exists = true,
  sidebar = {
    projectOrder: [],
    pinnedProjects: [],
    hiddenProjects: [],
    projectOrganization: 'recentProject',
    projectSortBy: 'updatedAt',
  },
  projectDisplayNames = {},
}: {
  exists?: boolean
  sidebar?: SidebarProjectPreferences
  projectDisplayNames?: Record<string, string>
} = {}): DesktopUiPreferencesResponse {
  return {
    exists,
    preferences: {
      schemaVersion: 5,
      sidebar,
      projectDisplayNames,
      profile: {
        displayName: 'cc-haha',
        subtitle: 'github.com/LiuGuangHS/EchoFlow-ClaudeCode',
        avatarFile: null,
        avatarUpdatedAt: null,
      },
      pet: {
        enabled: false,
        selectedPetId: 'dada-code',
        size: 144,
        showTaskPanel: true,
        collapsed: false,
        motionEnabled: true,
        lastSessionId: null,
      },
    },
  }
}

function SidebarRemountHarness({ request }: { request: Promise<DesktopUiPreferencesResponse> }) {
  const [open, setOpen] = useState(true)
  const [preferencesRequest, setPreferencesRequest] = useState<
    Promise<DesktopUiPreferencesResponse> | null
  >(request)

  return (
    <>
      <button type="button" onClick={() => setOpen((current) => !current)}>
        {open ? 'Unmount sidebar harness' : 'Mount sidebar harness'}
      </button>
      {open && (
        <Sidebar
          desktopUiPreferencesRequest={preferencesRequest}
          onDesktopUiPreferencesConsumed={(consumedRequest) => {
            setPreferencesRequest((current) => current === consumedRequest ? null : current)
          }}
        />
      )}
    </>
  )
}

function makeDataTransfer() {
  const data = new Map<string, string>()
  return {
    effectAllowed: '',
    dropEffect: '',
    setData: vi.fn((type: string, value: string) => data.set(type, value)),
    getData: vi.fn((type: string) => data.get(type) ?? ''),
  }
}

function projectGroupNames(): string[] {
  return screen
    .getAllByTestId(/^sidebar-project-group-/)
    .map((group) => group.textContent ?? '')
    .map((text) => {
      if (text.includes('alpha')) return 'alpha'
      if (text.includes('beta')) return 'beta'
      if (text.includes('gamma')) return 'gamma'
      return text
    })
}

describe('Sidebar', () => {
  it('keeps history inside project groups without a global history entry or dialog', () => {
    render(<Sidebar />)
    expect(screen.queryByRole('button', { name: 'sessionHistory.title' })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  const connectToSession = vi.fn()
  const disconnectSession = vi.fn()
  const fetchSessions = vi.fn()
  const createSession = vi.fn()
  const deleteSession = vi.fn()
  const deleteSessions = vi.fn()
  const setSessionArchived = vi.fn()
  const setSessionsArchived = vi.fn()
  const addToast = vi.fn()

  beforeEach(() => {
    connectToSession.mockReset()
    disconnectSession.mockReset()
    fetchSessions.mockReset()
    createSession.mockReset()
    deleteSession.mockReset()
    deleteSessions.mockReset()
    setSessionArchived.mockReset()
    setSessionsArchived.mockReset()
    setSessionsArchived.mockResolvedValue({ successes: [], failures: [] })
    addToast.mockReset()
    desktopUiPreferencesApiMock.updateSidebarPreferences.mockReset()
    desktopUiPreferencesApiMock.getProjectDirectories.mockReset()
    desktopUiPreferencesApiMock.updateProjectDirectories.mockReset()
    desktopUiPreferencesApiMock.getProjectDirectories.mockImplementation(async (workDir: string) => ({ projectKey: workDir, mainDirectory: workDir, additionalDirectories: [] }))
    desktopUiPreferencesApiMock.updateProjectDirectories.mockImplementation(async (workDir: string, additionalDirectories: string[]) => ({ ok: true, projectKey: workDir, mainDirectory: workDir, additionalDirectories }))
    desktopUiPreferencesApiMock.updateProjectDisplayName.mockReset()
    desktopUiPreferencesApiMock.updateProjectDisplayName.mockImplementation((projectKey: string, displayName: string | null) => Promise.resolve({
      ok: true,
      projectKey,
      displayName,
    }))
    repositoryContextMock.mockReset()
    repositoryContextMock.mockImplementation(async (workDir: string) => ({ repoRoot: null, workDir }))
    sessionsApiMock.create.mockReset()
    sessionsApiMock.getFullHistory.mockReset()
    sessionsApiMock.getAttention.mockReset().mockImplementation(() => new Promise(() => {}))
    sessionsApiMock.getSummary.mockReset()
    sessionsApiMock.list.mockReset()
    sessionsApiMock.listProjectHistory.mockReset()
    sessionsApiMock.listProjectHistory.mockResolvedValue({ sessions: [], nextCursor: null })
    sessionsApiMock.getGitInfo.mockReset()
    sessionsApiMock.getRecentProjects.mockReset()
    sessionsApiMock.createRepositoryBranch.mockReset()
    agentsApiMock.list.mockReset()
    agentsApiMock.list.mockResolvedValue({ activeAgents: [], allAgents: [] })
    act(() => {
      hydrateProjectDisplayNames({}, Number.MAX_SAFE_INTEGER)
    })
    desktopUiPreferencesApiMock.updateSidebarPreferences.mockResolvedValue({
      ok: true,
      preferences: {
        schemaVersion: 1,
        sidebar: {
          projectOrder: [],
          pinnedProjects: [],
          hiddenProjects: [],
          projectOrganization: 'recentProject',
          projectSortBy: 'updatedAt',
        },
      },
    })
    openTargetStoreMock.ensureTargets.mockReset()
    openTargetStoreMock.openTarget.mockReset()
    openTargetStoreMock.platform = 'darwin'
    openTargetStoreMock.targets = [{ id: 'finder', kind: 'file_manager', label: 'Finder', platform: 'darwin' }]
    window.localStorage.removeItem(PROJECT_ORDER_STORAGE_KEY)
    window.localStorage.removeItem(PROJECT_PINNED_STORAGE_KEY)
    window.localStorage.removeItem(PROJECT_HIDDEN_STORAGE_KEY)
    window.localStorage.removeItem(PROJECT_COLLAPSED_STORAGE_KEY)
    window.localStorage.removeItem(PROJECT_ORGANIZATION_STORAGE_KEY)
    window.localStorage.removeItem(PROJECT_SORT_STORAGE_KEY)

    useTabStore.setState({ tabs: [], activeTabId: null })
    useUIStore.setState({ newSessionDraft: null, activeSettingsTab: 'providers', pendingSettingsTab: null })
    useSessionStore.setState({
      sessions: [],
      archivedSessionIds: new Set(),
      teamReviews: [],
      projectHistory: {},
      projectSessionTotals: {},
      projectArchivedTotals: {},
      recentSessionIds: new Set(),
      recentProjectBoundaries: {},
      historicalSessionIds: new Set(),
      activeSessionId: null,
      isLoading: false,
      error: null,
      indexStatus: null,
      isBatchMode: false,
      selectedSessionIds: new Set(),
      fetchSessions,
      createSession,
      deleteSession,
      deleteSessions,
      setSessionArchived,
      setSessionsArchived,
    })
    useChatStore.setState({
      sessions: {},
      connectToSession,
      disconnectSession,
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useUIStore.setState({
      sidebarOpen: true,
      addToast,
    } as Partial<ReturnType<typeof useUIStore.getState>>)
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    window.localStorage.removeItem('agentmates-task-reminders')
    act(() => {
      hydrateProjectDisplayNames({}, Number.MAX_SAFE_INTEGER)
    })
    useTabStore.setState({ tabs: [], activeTabId: null })
    useUIStore.setState({ newSessionDraft: null })
    window.localStorage.removeItem(PROJECT_ORDER_STORAGE_KEY)
    window.localStorage.removeItem(PROJECT_PINNED_STORAGE_KEY)
    window.localStorage.removeItem(PROJECT_HIDDEN_STORAGE_KEY)
    window.localStorage.removeItem(PROJECT_COLLAPSED_STORAGE_KEY)
    window.localStorage.removeItem(PROJECT_ORGANIZATION_STORAGE_KEY)
    window.localStorage.removeItem(PROJECT_SORT_STORAGE_KEY)
  })

  it('offers Git status only for the active session project and cancels when collapsed', async () => {
    const query = vi.spyOn(reviewApi, 'getGitStatus').mockImplementation(() => new Promise(() => {}))
    try {
      useSessionStore.setState({ sessions: [
        makeSession('alpha-1', 'First', '/workspace/alpha', '2026-01-01'),
        makeSession('beta-1', 'Second', '/workspace/beta', '2026-01-02'),
      ] })
      useTabStore.setState({ activeTabId: 'alpha-1' })
      render(<Sidebar />)
      const group = within(screen.getByTestId('sidebar-project-group-workspace-alpha'))
      const button = group.getByRole('button', { name: 'workspace.review.git.query' })
      expect(screen.getAllByRole('button', { name: 'workspace.review.git.query' })).toHaveLength(1)
      expect(query).not.toHaveBeenCalled()
      button.focus()
      expect(button).toHaveFocus()
      fireEvent.click(button)
      expect(query.mock.calls[0]?.[0]).toBe('alpha-1')
      fireEvent.click(group.getByRole('button', { expanded: true }))
      await waitFor(() => expect(query.mock.calls[0]?.[2]?.signal?.aborted).toBe(true))
    } finally {
      query.mockRestore()
    }
  })

  it('keeps an archive-only project as a quiet row and browses its archive in place of the list', async () => {
    const archived = { ...makeSession('archived-1', 'Archived conversation', '/workspace/alpha', '2026-01-01'), archived: true }
    useSessionStore.setState({ sessions: [archived], projectArchivedTotals: { '/workspace/alpha': 1 } })
    sessionsApiMock.listProjectHistory.mockResolvedValue({ sessions: [archived], nextCursor: null })
    render(<Sidebar />)

    const group = screen.getByTestId('sidebar-project-group-workspace-alpha')
    expect(within(group).queryByText('Archived conversation')).not.toBeInTheDocument()
    expect(within(group).getByText('sidebar.projectAllArchived')).toBeInTheDocument()
    expect(screen.queryByTestId('sidebar-project-count-workspace-alpha')).not.toBeInTheDocument()
    expect(within(group).queryByRole('button', { name: /sidebar\.archivedSessions/ })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.archivedSessions' }))

    const view = screen.getByTestId('sidebar-archive-view')
    expect(await within(view).findByText('Archived conversation')).toBeInTheDocument()
    expect(sessionsApiMock.listProjectHistory).toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot: '/workspace/alpha', archived: true }), expect.anything(),
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByTestId('sidebar-projects-header')).not.toBeInTheDocument()
    expect(screen.queryByTestId('sidebar-project-group-workspace-alpha')).not.toBeInTheDocument()

    fireEvent.click(within(view).getByRole('button', { name: 'sidebar.archiveBack' }))
    expect(screen.queryByTestId('sidebar-archive-view')).not.toBeInTheDocument()
    expect(screen.getByTestId('sidebar-projects-header')).toBeInTheDocument()
    expect(screen.getByTestId('sidebar-project-group-workspace-alpha')).toBeInTheDocument()
  })

  it.each(['D:\\Work\\ProjectX', '\\\\Server\\Share\\ProjectX'])('uses the original archive-only project root for %s', async (projectRoot) => {
    const archived = { ...makeSession('archived', 'Archived thread', projectRoot, '2026-01-01'), archived: true }
    useSessionStore.setState({ projectArchivedTotals: { [projectRoot]: 1 } })
    sessionsApiMock.listProjectHistory.mockResolvedValue({ sessions: [archived], nextCursor: null })
    render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: /Project actions for ProjectX/i }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.archivedSessions' }))
    expect(await screen.findByText('Archived thread')).toBeVisible()
    expect(sessionsApiMock.listProjectHistory).toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot, archived: true }), expect.anything(),
    )
  })

  it('keeps archive-only projects in the sidebar and out of ordinary project search', () => {
    useSessionStore.setState({
      sessions: [makeSession('legacy', 'Older host', '/workspace/live', '2026-01-02')],
      projectArchivedTotals: { '/workspace/archived': 2 },
    })
    render(<Sidebar />)
    expect(screen.getByText('sidebar.projectAllArchived')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Search chats' }))
    try {
      const search = within(screen.getByRole('dialog'))
      fireEvent.change(search.getByRole('searchbox'), { target: { value: 'workspace' } })
      expect(search.getByText('live')).toBeVisible()
      expect(search.queryByText('archived')).not.toBeInTheDocument()
    } finally {
      act(() => useUIStore.getState().closeModal())
    }
  })

  it('opens a differently spelled Windows archive from its existing ordinary project group', async () => {
    const ordinaryRoot = 'd:/work/projectx'
    const ordinary = makeSession('ordinary', 'Existing thread', ordinaryRoot, '2026-01-01')
    const projectRoot = 'D:\\Work\\ProjectX'
    const archived = { ...makeSession('older', 'Archived thread', projectRoot, '2025-01-01'), archived: true }
    useSessionStore.setState({
      sessions: [ordinary],
      projectArchivedTotals: { [ordinaryRoot]: 0, [projectRoot]: 1 },
    })
    sessionsApiMock.listProjectHistory.mockResolvedValue({ sessions: [archived], nextCursor: null })
    render(<Sidebar />)
    expect(screen.getByTitle(ordinary.title)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /Project actions for ProjectX/i }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.archivedSessions' }))
    expect(await screen.findByText(archived.title)).toBeVisible()
    expect(sessionsApiMock.listProjectHistory).toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot, archived: true }), expect.anything(),
    )
  })

  it('offers no group selection for an archive-only project in batch mode', () => {
    useSessionStore.setState({
      sessions: [makeSession('live-1', 'Live session', '/workspace/beta', '2026-01-02')],
      projectArchivedTotals: { '/workspace/alpha': 2 },
      isBatchMode: true,
    })
    render(<Sidebar />)

    expect(screen.getByRole('button', { name: 'Select beta' })).toHaveTextContent('Select all')
    expect(screen.queryByRole('button', { name: 'Select alpha' })).not.toBeInTheDocument()
    expect(within(screen.getByTestId('sidebar-project-group-workspace-alpha')).getByText('sidebar.projectAllArchived')).toBeInTheDocument()
  })

  it('does not put an archive entry inside a project that still has sessions', () => {
    useSessionStore.setState({
      sessions: [makeSession('live-1', 'Live session', '/workspace/alpha', '2026-01-02')],
      projectSessionTotals: { '/workspace/alpha': 1 },
      projectArchivedTotals: { '/workspace/alpha': 5 },
    })
    render(<Sidebar />)

    const group = screen.getByTestId('sidebar-project-group-workspace-alpha')
    expect(within(group).getByText('Live session')).toBeInTheDocument()
    expect(within(group).queryByText(/sidebar\.archivedSessions/)).not.toBeInTheDocument()
    expect(within(group).queryByText('sidebar.projectAllArchived')).not.toBeInTheDocument()
    expect(screen.getByTestId('sidebar-project-count-workspace-alpha')).toHaveTextContent('1')
  })

  it('opens every archived session from the projects menu and leaves batch mode first', async () => {
    useSessionStore.setState({
      sessions: [makeSession('live-1', 'Live session', '/workspace/alpha', '2026-01-02')],
      isBatchMode: true,
    })
    sessionsApiMock.list.mockResolvedValue({ sessions: [], total: 0 })
    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.archivedSessions' }))

    const view = screen.getByTestId('sidebar-archive-view')
    expect(within(view).getByText('sidebar.archivedSessions')).toBeInTheDocument()
    await waitFor(() => expect(sessionsApiMock.list).toHaveBeenCalledWith(
      expect.objectContaining({ archived: true, offset: 0 }), expect.anything(),
    ))
    expect(useSessionStore.getState().isBatchMode).toBe(false)
    expect(screen.queryByRole('button', { name: 'Cancel batch mode' })).not.toBeInTheDocument()
  })

  describe('inline session rename', () => {
    const renameSession = vi.fn()
    const first = makeSession('first', 'First title', '/workspace/alpha', '2026-01-02')
    const second = makeSession('second', 'Second title', '/workspace/alpha', '2026-01-01')

    beforeEach(() => {
      renameSession.mockReset().mockResolvedValue(undefined)
      useSessionStore.setState({ sessions: [first, second], renameSession })
    })

    afterEach(() => {
      useSessionStore.setState({ renameSession: useSessionStore.getInitialState().renameSession })
    })

    function startRename(title: string) {
      fireEvent.contextMenu(screen.getByText(title))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
      return screen.getByRole('textbox', { name: 'Rename' })
    }

    it.each(['project', 'task'])('keeps IME candidates local and submits only once in %s view', async (view) => {
      const pending = createDeferred<void>()
      renameSession.mockReturnValueOnce(pending.promise)
      render(<Sidebar />)
      if (view === 'task') fireEvent.click(screen.getByRole('button', { name: 'Task view' }))
      const field = startRename(first.title)
      fireEvent.compositionStart(field)
      fireEvent.change(field, { target: { value: 'xiangmu' } })
      fireEvent.keyDown(field, { key: 'Enter' })
      fireEvent.keyDown(field, { key: 'Escape' })
      expect(renameSession).not.toHaveBeenCalled()
      expect(field).toHaveFocus()
      if (view === 'task') expect(field.closest('[data-sidebar-session-id]')).toHaveTextContent('alpha')
      fireEvent.compositionEnd(field)
      fireEvent.change(field, { target: { value: ' 项目 ' } })
      fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })
      expect(renameSession).not.toHaveBeenCalled()
      fireEvent.keyDown(field, { key: 'Enter' })
      fireEvent.keyDown(field, { key: 'Enter', repeat: true })
      fireEvent.blur(field)
      expect(renameSession.mock.calls).toEqual([[first.id, '项目']])
      expect(field).toHaveAttribute('aria-busy', 'true')
      await act(async () => pending.resolve())
      expect(field).not.toBeInTheDocument()
    })

    it('keeps a failed draft editable without retrying it on blur', async () => {
      renameSession.mockRejectedValueOnce(new Error('offline'))
      render(<Sidebar />)
      const field = startRename(first.title)
      fireEvent.change(field, { target: { value: 'Revised title' } })
      await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }) })
      expect(field).toHaveValue('Revised title')
      expect(field).toHaveAccessibleDescription('mobile.session.renameFailed')
      fireEvent.blur(field)
      expect(renameSession).toHaveBeenCalledOnce()
      await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }) })
      expect(renameSession).toHaveBeenCalledTimes(2)
      expect(field).not.toBeInTheDocument()
    })

    it('drops an unsaved rename on a connection change and skips unchanged titles', () => {
      render(<Sidebar />)
      fireEvent.blur(startRename(first.title))
      expect(screen.queryByRole('textbox', { name: 'Rename' })).not.toBeInTheDocument()
      const field = startRename(first.title)
      fireEvent.change(field, { target: { value: 'Local draft' } })
      act(() => { endConnection() })
      expect(field).not.toBeInTheDocument()
      expect(renameSession).not.toHaveBeenCalled()
    })

    it('retires an inline edit when the session is removed and reappears before repaint', () => {
      render(<Sidebar />)
      const field = startRename(first.title)
      fireEvent.change(field, { target: { value: 'Local draft' } })
      act(() => {
        useSessionStore.setState({ sessions: [second] })
        useSessionStore.setState({ sessions: [first, second] })
        fireEvent.keyDown(field, { key: 'Enter' })
      })
      expect(renameSession).not.toHaveBeenCalled()
      expect(field).not.toBeInTheDocument()
    })

    it('does not clear the next draft when a prior save finishes', async () => {
      const pending = createDeferred<void>()
      renameSession.mockReturnValueOnce(pending.promise)
      render(<Sidebar />)
      const previous = startRename(first.title)
      fireEvent.change(previous, { target: { value: 'Previous draft' } })
      fireEvent.blur(previous)
      const current = startRename(second.title)
      fireEvent.change(current, { target: { value: 'Current draft' } })
      await act(async () => pending.resolve())
      expect(current).toBeInTheDocument()
      expect(current).toHaveValue('Current draft')
      fireEvent.keyDown(current, { key: 'Escape' })
      expect(renameSession.mock.calls).toEqual([[first.id, 'Previous draft']])
      expect(current).not.toBeInTheDocument()
    })
  })

  it('archives from the session menu and offers one undo', async () => {
    useSessionStore.setState({ sessions: [makeSession('archive-target', 'Archive target', '/workspace/alpha', '2026-01-01')] })
    setSessionArchived.mockResolvedValueOnce(undefined)
    render(<Sidebar />)
    fireEvent.contextMenu(screen.getByText('Archive target'))
    const menu = screen.getByRole('menu')
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'sidebar.pinSession', 'sidebar.copyMarkdown', 'sidebar.exportMarkdown',
      'Rename', 'sidebar.archiveSession', 'Delete',
    ])
    expect(within(menu).getByRole('separator')).toBeInTheDocument()

    fireEvent.click(within(menu).getByRole('menuitem', { name: 'sidebar.archiveSession' }))

    await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success',
      message: 'sidebar.archivedToast',
      action: expect.objectContaining({ label: 'common.undo' }),
    })))
    expect(setSessionArchived).toHaveBeenCalledWith('archive-target', true)
    expect(setSessionsArchived).not.toHaveBeenCalled()

    await act(async () => addToast.mock.calls[0]![0].action.onClick())
    expect(setSessionsArchived).toHaveBeenCalledWith(['archive-target'], false)
  })

  it('leaves a rejected session usable and without an undo', async () => {
    useSessionStore.setState({ sessions: [makeSession('archive-target', 'Archive target', '/workspace/alpha', '2026-01-01')] })
    setSessionArchived.mockRejectedValueOnce(new Error('fixture write failure'))
    render(<Sidebar />)
    fireEvent.contextMenu(screen.getByText('Archive target'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.archiveSession' }))
    await waitFor(() => expect(setSessionArchived).toHaveBeenCalledWith('archive-target', true))
    await waitFor(() => expect(addToast).toHaveBeenCalledWith({ type: 'error', message: 'sidebar.archiveFailed' }))
    expect(addToast).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Archive target')).toBeInTheDocument()
    expect(disconnectSession).not.toHaveBeenCalled()
    expect(deleteSession).not.toHaveBeenCalled()
  })

  it('disables archiving when the session is waiting for approval', () => {
    useSessionStore.setState({ sessions: [makeSession('archive-waiting', 'Waiting session', '/workspace/alpha', '2026-01-01')] })
    useChatStore.setState({ sessions: { 'archive-waiting': makeChatSessionState(openRequest) } })
    render(<Sidebar />)
    fireEvent.contextMenu(screen.getByText('Waiting session'))
    const archive = screen.getByRole('menuitem', { name: 'sidebar.archiveSession' })
    expect(archive).toBeDisabled()
    expect(archive).toHaveAttribute('title', 'sidebar.archiveBusy')
  })

  it('archives the batch selection, skips busy sessions, and undoes the archived ones together', async () => {
    useSessionStore.setState({
      sessions: [
        makeSession('batch-1', 'First batch session', '/workspace/alpha', '2026-01-03'),
        makeSession('batch-2', 'Second batch session', '/workspace/alpha', '2026-01-02'),
        makeSession('batch-waiting', 'Waiting batch session', '/workspace/alpha', '2026-01-01'),
      ],
    })
    useChatStore.setState({ sessions: { 'batch-waiting': makeChatSessionState(openRequest) } })
    setSessionsArchived.mockResolvedValueOnce({ successes: ['batch-1', 'batch-2'], failures: [] })
    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Batch manage' }))
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByText('3 selected')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.batchArchiveSelected' }))

    await waitFor(() => expect(setSessionsArchived).toHaveBeenCalledWith(['batch-1', 'batch-2'], true))
    await waitFor(() => expect(addToast).toHaveBeenCalledWith({ type: 'error', message: 'sidebar.batchArchiveFailed' }))
    const success = addToast.mock.calls.find(([toast]) => toast.type === 'success')![0]
    expect(success).toMatchObject({ message: 'sidebar.batchArchiveSucceeded', action: { label: 'common.undo' } })
    // A refused session stays selected, so batch mode stays open for it.
    expect(useSessionStore.getState().isBatchMode).toBe(true)

    await act(async () => success.action.onClick())
    expect(setSessionsArchived).toHaveBeenLastCalledWith(['batch-1', 'batch-2'], false)
  })

  describe('archive undo ownership', () => {
    const row = makeSession('shared', 'Shared session', '/workspace/alpha', '2026-01-01')
    let originalUrl: string

    beforeEach(() => {
      vi.useFakeTimers()
      originalUrl = getBaseUrl()
      setBaseUrl('https://a.invalid')
      addToast.mockImplementation(useUIStore.getInitialState().addToast)
      setSessionArchived.mockImplementation(useSessionStore.getInitialState().setSessionArchived)
      setSessionsArchived.mockImplementation(useSessionStore.getInitialState().setSessionsArchived)
      sessionsApiMock.getSummary.mockResolvedValue({ ...row, archived: true })
      sessionsApiMock.setArchived.mockImplementation(async (_id: string, archived: boolean) => ({ success: true, archived }))
      useSessionStore.setState({ sessions: [row] })
    })

    afterEach(() => {
      cleanup()
      setBaseUrl(originalUrl)
      useUIStore.setState({ toasts: [] })
      sessionsApiMock.getSummary.mockReset()
      sessionsApiMock.setArchived.mockReset()
      addToast.mockReset()
      setSessionArchived.mockReset()
      setSessionsArchived.mockReset()
    })

    async function archive(mode: 'single' | 'batch') {
      if (mode === 'single') {
        fireEvent.contextMenu(screen.getByText(row.title))
        await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.archiveSession' })) })
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Batch manage' }))
        fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'sidebar.batchArchiveSelected' })) })
      }
    }

    describe.each(['single', 'batch'] as const)('%s archive', mode => {
      it.each(['A → B', 'A → B → A'])('retires the visible undo and its captured callback on %s', async route => {
        render(<><Sidebar /><ToastContainer /></>)
        await archive(mode)
        const undo = screen.getByRole('button', { name: 'common.undo' })
        const action = useUIStore.getState().toasts[0]!.action!
        const other = vi.fn()
        act(() => {
          vi.advanceTimersByTime(5900)
          useUIStore.getState().addToast({ type: 'success', message: 'Unrelated', action: { label: 'common.undo', onClick: other } })
          setBaseUrl('https://b.invalid')
          if (route === 'A → B → A') setBaseUrl('https://a.invalid')
          useSessionStore.setState({ sessions: [{ ...row, title: 'Replacement', archived: true }] })
        })

        expect.soft(undo).not.toBeInTheDocument()
        await act(async () => { fireEvent.click(undo) })
        expect.soft(sessionsApiMock.setArchived.mock.calls).toEqual([[row.id, true]])
        await act(async () => action.onClick())
        expect(sessionsApiMock.getSummary).not.toHaveBeenCalled()
        expect(sessionsApiMock.setArchived).toHaveBeenCalledOnce()
        expect(useSessionStore.getState().sessions[0]).toMatchObject({ title: 'Replacement', archived: true })
        fireEvent.click(screen.getByRole('button', { name: 'common.undo' }))
        expect(other).toHaveBeenCalledOnce()
      })

      it('restores once through the real toast within six seconds on the same connection', async () => {
        render(<><Sidebar /><ToastContainer /></>)
        await archive(mode)
        act(() => { vi.advanceTimersByTime(5999) })
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'common.undo' })) })
        expect(sessionsApiMock.setArchived.mock.calls).toEqual([[row.id, true], [row.id, false]])
        expect(useSessionStore.getState().sessions[0]?.archived).toBe(false)
        expect(screen.queryByRole('button', { name: 'common.undo' })).not.toBeInTheDocument()
      })

      it('ignores a late archive failure and preserves the new selection', async () => {
        const pending = createDeferred<unknown>()
        sessionsApiMock.setArchived.mockReturnValueOnce(pending.promise)
        render(<Sidebar />)
        await archive(mode)
        expect(sessionsApiMock.setArchived).toHaveBeenCalledOnce()
        await act(async () => {
          endConnection()
          useSessionStore.setState({ isBatchMode: true, selectedSessionIds: new Set([row.id]) })
          pending.reject(new Error('Late failure'))
        })
        expect(addToast).not.toHaveBeenCalled()
        expect(useSessionStore.getState().selectedSessionIds).toEqual(new Set([row.id]))
      })
    })

    it('expires the undo after six seconds without restoring', async () => {
      render(<><Sidebar /><ToastContainer /></>)
      await archive('single')
      expect(screen.getByRole('button', { name: 'common.undo' })).toBeInTheDocument()
      act(() => { vi.advanceTimersByTime(6000) })
      expect(screen.queryByRole('button', { name: 'common.undo' })).not.toBeInTheDocument()
      expect(sessionsApiMock.setArchived.mock.calls).toEqual([[row.id, true]])
    })

    it('ignores a stale single success after switching hosts', async () => {
      const pending = createDeferred<void>()
      setSessionArchived.mockReturnValueOnce(pending.promise)
      render(<Sidebar />)
      await archive('single')
      await act(async () => {
        endConnection()
        pending.resolve()
      })
      expect(addToast).not.toHaveBeenCalled()
    })

    it.each(['same', 'changed'])('reports undo failures only on their own connection (%s)', async connection => {
      render(<><Sidebar /><ToastContainer /></>)
      await archive('single')
      const pending = createDeferred<unknown>()
      sessionsApiMock.setArchived.mockReturnValueOnce(pending.promise)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'common.undo' })) })
      expect(sessionsApiMock.setArchived.mock.calls).toEqual([[row.id, true], [row.id, false]])
      await act(async () => {
        if (connection === 'changed') endConnection()
        pending.reject(new Error('Late undo failure'))
      })
      expect(useUIStore.getState().toasts.map(toast => toast.message)).toEqual(
        connection === 'same' ? ['sidebar.archiveRestoreFailed'] : [],
      )
      expect(sessionsApiMock.setArchived).toHaveBeenCalledTimes(2)
    })

    it('unlocks the replacement batch and keeps it busy when the earlier archive finishes', async () => {
      const earlier = createDeferred<unknown>()
      const current = createDeferred<unknown>()
      setSessionsArchived.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(current.promise)
      render(<Sidebar />)
      await archive('batch')
      const submit = () => screen.getByRole('button', { name: 'sidebar.batchArchiveSelected' })
      expect(submit()).toBeDisabled()
      act(() => {
        endConnection()
        useSessionStore.setState({ isBatchMode: true, selectedSessionIds: new Set([row.id]) })
      })
      expect(submit()).toBeEnabled()
      fireEvent.click(submit())
      await act(async () => earlier.resolve({ successes: [row.id], failures: [] }))
      expect(submit()).toBeDisabled()
      expect(useSessionStore.getState().selectedSessionIds).toEqual(new Set([row.id]))
      expect(addToast).not.toHaveBeenCalled()
      await act(async () => current.resolve({ successes: [row.id], failures: [] }))
      expect(addToast).toHaveBeenCalledOnce()
      expect(useSessionStore.getState().isBatchMode).toBe(false)
    })
  })

  it('opens an editable draft without allocating a session from the sidebar', async () => {
    createSession.mockResolvedValue('session-new-1')

    render(<Sidebar />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'New Session' }))
    })

    await waitFor(() => {
      expect(useUIStore.getState().newSessionDraft?.workDir).toBe('')
      expect(createSession).not.toHaveBeenCalled()
      expect(connectToSession).not.toHaveBeenCalled()
    })

    expect(useTabStore.getState().tabs).toEqual([])
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(screen.getByRole('complementary')).not.toHaveAttribute('data-desktop-drag-region')
    expect(screen.getByTestId('sidebar-title-region')).toHaveAttribute('data-desktop-drag-region')
  })

  it('keeps every control in the title region clickable on the drag region', async () => {
    // Only controls inside a drag region are no-drag now, so the rule has to
    // name every kind the titlebars hold — the repository link here is an <a>,
    // not a button, and dropping `a` from the rule would let a press on it
    // drag the window instead.
    const root = document.body.appendChild(document.createElement('div'))
    root.id = 'root'
    render(<Sidebar />, { container: root })

    const titleRegion = screen.getByTestId('sidebar-title-region')
    expect(resolveAppRegion(titleRegion)).toBe('drag')
    const controls = Array.from(titleRegion.querySelectorAll('a, button'))
    expect(controls.some((control) => control.tagName === 'A')).toBe(true)
    expect(controls.some((control) => control.tagName === 'BUTTON')).toBe(true)
    for (const control of controls) {
      expect(resolveAppRegion(control), control.outerHTML).toBe('no-drag')
    }
  })

  it('answers the Cmd+N request like the New Session item, in the project on screen', async () => {
    createSession.mockResolvedValue('session-from-shortcut')
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString()),
      ],
    })
    useTabStore.setState({
      tabs: [{ sessionId: 'alpha-1', title: 'Alpha Session', type: 'session', status: 'idle' }],
      activeTabId: 'alpha-1',
    })

    render(<Sidebar />)
    expect(createSession).not.toHaveBeenCalled()

    await act(async () => {
      useUIStore.getState().requestNewSession()
    })

    await waitFor(() => {
      expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/workspace/alpha')
      expect(createSession).not.toHaveBeenCalled()
      expect(connectToSession).not.toHaveBeenCalled()
    })
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['alpha-1'])
  })

  it('retains the effective draft project on another Cmd+N before the first send', () => {
    useUIStore.getState().startNewSessionDraft('/workspace/changed-draft')
    useTabStore.setState({ activeTabId: null })
    render(<Sidebar />)
    const revision = useUIStore.getState().newSessionDraft!.revision
    act(() => useUIStore.getState().requestNewSession())
    expect(useUIStore.getState().newSessionDraft).toEqual({ workDir: '/workspace/changed-draft', revision, hasContent: false })
    expect(createSession).not.toHaveBeenCalled()
  })

  // Production order: the first paint has no active tab, so ContentRouter
  // makes the desktop draft before the saved tabs are restored. That empty
  // draft used to swallow every later "New session" into a project-less
  // composer and announce a draft that did not exist.
  it('lands New Session in the restored chat project although a draft was made before the tabs came back', () => {
    useSessionStore.setState({ sessions: [makeSession('alpha-1', 'Alpha', '/workspace/alpha', new Date().toISOString())] })
    render(<><Sidebar /><ContentRouter /></>)
    const startupDraft = useUIStore.getState().newSessionDraft
    expect(startupDraft?.workDir).toBe('')

    act(() => useTabStore.setState({
      tabs: [{ sessionId: 'alpha-1', title: 'Alpha', type: 'session', status: 'idle' }],
      activeTabId: 'alpha-1',
    }))
    fireEvent.click(screen.getByRole('button', { name: 'New Session' }))

    expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/workspace/alpha')
    expect(addToast).not.toHaveBeenCalled()
    // Moved, not replaced: the same composer, so nothing in it is lost.
    expect(useUIStore.getState().newSessionDraft).toEqual({ ...startupDraft, workDir: '/workspace/alpha' })
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(screen.getByTestId('new-session-draft-panel')).not.toHaveAttribute('inert')
    expect(createSession).not.toHaveBeenCalled()
  })

  it('keeps a project draft selected while saved tabs are loading even before any typing', async () => {
    const saved = makeSession('previous', 'Previous', '/workspace/beta', '2026-01-02')
    const current = makeSession('alpha', 'Alpha', '/workspace/alpha', '2026-01-01')
    useSessionStore.setState({ sessions: [current] })
    const pending = createDeferred<{ sessions: typeof saved[]; total: number }>()
    sessionsApiMock.list.mockReturnValueOnce(pending.promise)
    const storageKey = 'agentmates-open-tabs'
    const previous = localStorage.getItem(storageKey)
    localStorage.setItem(storageKey, JSON.stringify({
      openTabs: [{ sessionId: saved.id, title: saved.title, type: 'session' }],
      activeTabId: saved.id,
    }))
    try {
      const restore = useTabStore.getState().restoreTabs()
      render(<><Sidebar /><ContentRouter /></>)
      fireEvent.click(screen.getByRole('button', { name: 'New session in alpha' }))
      expect(useUIStore.getState().newSessionDraft).toMatchObject({ workDir: '/workspace/alpha', hasContent: false })
      await act(async () => {
        pending.resolve({ sessions: [saved, current], total: 2 })
        await restore
      })
      expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual([saved.id])
      expect(useTabStore.getState().activeTabId).toBeNull()
      expect(screen.getByTestId('new-session-draft-panel')).not.toHaveAttribute('inert')
      expect(createSession).not.toHaveBeenCalled()
    } finally {
      if (previous === null) localStorage.removeItem(storageKey)
      else localStorage.setItem(storageKey, previous)
    }
  })

  it('moves an empty draft to the project whose + was pressed, without a toast', () => {
    useSessionStore.setState({ sessions: [makeSession('alpha', 'Alpha', '/workspace/alpha', new Date().toISOString())] })
    useUIStore.getState().startNewSessionDraft('/workspace/previous')
    const { revision } = useUIStore.getState().newSessionDraft!
    render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: 'New session in alpha' }))
    expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/workspace/alpha')
    expect(addToast).not.toHaveBeenCalled()
    expect(useUIStore.getState().newSessionDraft).toEqual({ workDir: '/workspace/alpha', revision, hasContent: false })
    expect(useTabStore.getState().activeTabId).toBeNull()
  })

  it('starts a blank session from an empty draft that had a project', () => {
    useUIStore.getState().startNewSessionDraft('/workspace/previous')
    render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'New blank session' }))
    expect(useUIStore.getState().newSessionDraft?.workDir).toBe('')
    expect(addToast).not.toHaveBeenCalled()
  })

  it('returns to the same unsent composer through real sidebar navigation after closing settings', () => {
    useSessionStore.setState({ sessions: [makeSession('old', 'Old', '/workspace/old', new Date().toISOString())] })
    useTabStore.setState({ tabs: [{ sessionId: 'old', title: 'Old', type: 'session', status: 'idle' }], activeTabId: 'old' })
    render(<><Sidebar /><ContentRouter /></>)
    fireEvent.click(screen.getByRole('button', { name: 'New Session' }))
    const composer = screen.getByLabelText('Draft text')
    fireEvent.change(composer, { target: { value: 'Keep these unsent edits' } })
    const draft = useUIStore.getState().newSessionDraft
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    act(() => useTabStore.getState().closeTab(useTabStore.getState().activeTabId!))
    expect(useTabStore.getState().activeTabId).toBe('old')
    fireEvent.click(screen.getByRole('button', { name: 'New Session' }))
    expect(screen.getByLabelText('Draft text')).toBe(composer)
    expect(composer).toHaveValue('Keep these unsent edits')
    expect(useUIStore.getState().newSessionDraft).toBe(draft)
    expect(screen.getByTestId('new-session-draft-panel')).not.toHaveAttribute('inert')
  })

  it('preserves an unsent draft when another project requests a new chat and explains the return', () => {
    useSessionStore.setState({ sessions: [makeSession('alpha', 'Alpha', '/workspace/alpha', new Date().toISOString())] })
    useUIStore.getState().startNewSessionDraft('/workspace/unsent')
    // What the composer reports once something is typed or attached.
    useUIStore.getState().setNewSessionDraftContent(useUIStore.getState().newSessionDraft!.revision, true)
    const draft = useUIStore.getState().newSessionDraft
    render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: 'New session in alpha' }))
    expect(useUIStore.getState().newSessionDraft).toBe(draft)
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(addToast).toHaveBeenCalledWith({ type: 'info', message: 'sidebar.draftResumed' })
  })

  it('returns to an unsent draft in the same project without a toast', () => {
    useSessionStore.setState({ sessions: [makeSession('alpha', 'Alpha', '/workspace/alpha', new Date().toISOString())] })
    useUIStore.getState().startNewSessionDraft('/workspace/alpha')
    useUIStore.getState().setNewSessionDraftContent(useUIStore.getState().newSessionDraft!.revision, true)
    const draft = useUIStore.getState().newSessionDraft
    render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: 'New session in alpha' }))
    expect(useUIStore.getState().newSessionDraft).toBe(draft)
    expect(addToast).not.toHaveBeenCalled()
  })

  it('does not replay a Cmd+N request made before the sidebar mounted', async () => {
    useUIStore.getState().requestNewSession()

    render(<Sidebar />)
    await act(async () => {})

    expect(createSession).not.toHaveBeenCalled()
  })

  it('exposes a single full product name on both the sidebar and the collapsed rail', () => {
    render(<Sidebar />)

    const region = screen.getByTestId('sidebar-title-region')

    expect(region).toHaveTextContent('EchoFlow AgentMates')
    expect(region).not.toHaveTextContent('Claude Code')
    expect(within(region).getByRole('img', { name: 'EchoFlow AgentMates' })).toBeVisible()
    fireEvent.click(screen.getByTestId('sidebar-collapse-button'))
    expect(within(region).getByRole('img', { name: 'EchoFlow AgentMates' })).toBeInTheDocument()
  })

  it('groups sessions by project and expands overflow rows', () => {
    const base = new Date('2026-05-15T10:00:00.000Z').getTime()
    useSessionStore.setState({
      sessions: [
        ...Array.from({ length: 11 }, (_, index) => (
          makeSession(
            `alpha-${index + 1}`,
            index === 0 ? 'Alpha newest' : index === 10 ? 'Alpha hidden' : `Alpha ${index + 1}`,
            '/workspace/alpha',
            new Date(base - index * 1000).toISOString(),
          )
        )),
        makeSession('beta-1', 'Beta only', '/workspace/beta', new Date(base - 4000).toISOString()),
      ],
    })

    render(<Sidebar />)

    expect(screen.getByText('Projects')).toBeInTheDocument()
    expect(screen.getByText('alpha')).toBeInTheDocument()
    expect(screen.queryByText('/workspace/alpha')).not.toBeInTheDocument()
    expect(screen.getByText('beta')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Alpha newest/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Alpha hidden/ })).not.toBeInTheDocument()
    // Rows span the full width (so the selected card does) and carry the
    // indent themselves: `pl-8` lands the title on the project name's line.
    expect(screen.getByRole('button', { name: /Alpha newest/ })).toHaveClass('pl-8')
    expect(screen.getByTestId('sidebar-project-count-workspace-alpha')).toHaveTextContent('11')
    expect(screen.getByRole('button', { name: 'Collapse alpha' })).toHaveAttribute('data-state', 'open')
    expect(screen.getByTestId('sidebar-project-icon-workspace-alpha')).toHaveAttribute('data-icon-state', 'open')

    fireEvent.click(screen.getByRole('button', { name: 'Expand display' }))

    expect(screen.getByRole('button', { name: /Alpha hidden/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Collapse display' })).toBeInTheDocument()
  })

  describe('a folded project with a session waiting on the user', () => {
    // Eleven sessions against a six-row preview: the last two are past the fold.
    function seedFoldedProject() {
      const base = new Date('2026-05-15T10:00:00.000Z').getTime()
      useSessionStore.setState({
        sessions: Array.from({ length: 11 }, (_, index) => (
          makeSession(
            `alpha-${index + 1}`,
            index === 10 ? 'Alpha waiting' : index === 9 ? 'Alpha folded' : `Alpha ${index + 1}`,
            '/workspace/alpha',
            new Date(base - index * 1000).toISOString(),
          )
        )),
      })
    }

    it('keeps the waiting row on screen while its quiet neighbour stays folded away', () => {
      seedFoldedProject()
      useChatStore.setState({
        sessions: { 'alpha-11': makeChatSessionState({ chatState: 'tool_executing', ...openRequest }) },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      render(<Sidebar />)

      // On a phone the dot on the menu button points at this row, and there is no
      // tab strip to fall back on: a row folded out of the drawer would end the
      // signal one step short.
      const waitingRow = screen.getByRole('button', { name: /Alpha waiting/ })
      expect(within(waitingRow).getByLabelText('Waiting for your approval')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Alpha folded/ })).not.toBeInTheDocument()
    })

    it('folds the row away again once it stops waiting', () => {
      seedFoldedProject()
      useChatStore.setState({
        sessions: { 'alpha-11': makeChatSessionState({ chatState: 'tool_executing', ...openRequest }) },
      } as Partial<ReturnType<typeof useChatStore.getState>>)
      render(<Sidebar />)
      expect(screen.getByRole('button', { name: /Alpha waiting/ })).toBeInTheDocument()

      act(() => {
        useChatStore.setState({
          sessions: {
            'alpha-11': makeChatSessionState({ chatState: 'tool_executing', pendingPermission: null, pendingPermissions: {} }),
          },
        } as Partial<ReturnType<typeof useChatStore.getState>>)
      })

      expect(screen.queryByRole('button', { name: /Alpha waiting/ })).not.toBeInTheDocument()
    })

    it('keeps the open session and a waiting one visible together, in list order', () => {
      seedFoldedProject()
      useTabStore.setState({
        tabs: [{ sessionId: 'alpha-10', title: 'Alpha folded', type: 'session', status: 'idle' }],
        activeTabId: 'alpha-10',
      })
      useChatStore.setState({
        sessions: { 'alpha-11': makeChatSessionState({ chatState: 'tool_executing', ...openRequest }) },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      render(<Sidebar />)

      const rows = screen.getAllByRole('button', { name: /^Alpha / }).map((row) => row.textContent ?? '')
      expect(rows.at(-2)).toContain('Alpha folded')
      expect(rows.at(-1)).toContain('Alpha waiting')
    })
  })

  it('stays still while a session streams and updates only when it starts or stops running (#1480)', () => {
    // Every streamed token rewrote the chat-store session map. The sidebar read
    // the whole map, so each token re-rendered every project and row — with a
    // few hundred sessions and two long /goal runs streaming, the window spent
    // most of its time here and a click on New Session waited seconds.
    const base = new Date('2026-05-15T10:00:00.000Z').getTime()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha streaming', '/workspace/alpha', new Date(base).toISOString()),
        makeSession('alpha-2', 'Alpha quiet', '/workspace/alpha', new Date(base - 1000).toISOString()),
      ],
    })
    useChatStore.setState({
      sessions: { 'alpha-1': makeChatSessionState({ chatState: 'streaming' }) },
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    const onRender = vi.fn()
    render(<Profiler id="sidebar" onRender={onRender}><Sidebar /></Profiler>)
    expect(within(screen.getByRole('button', { name: /Alpha streaming/ })).getByLabelText('Session running')).toBeInTheDocument()

    onRender.mockClear()
    for (const chunk of ['Run', 'Running the', 'Running the tests']) {
      act(() => {
        useChatStore.setState((state) => ({
          sessions: {
            ...state.sessions,
            'alpha-1': { ...state.sessions['alpha-1']!, streamingText: chunk, streamingResponseChars: chunk.length },
          },
        }))
      })
    }
    expect(onRender).not.toHaveBeenCalled()

    act(() => {
      useChatStore.setState((state) => ({
        sessions: { ...state.sessions, 'alpha-1': { ...state.sessions['alpha-1']!, chatState: 'idle' } },
      }))
    })
    expect(onRender).toHaveBeenCalled()
    expect(within(screen.getByRole('button', { name: /Alpha streaming/ })).queryByLabelText('Session running')).not.toBeInTheDocument()

    onRender.mockClear()
    act(() => {
      useChatStore.setState((state) => ({
        sessions: { ...state.sessions, 'alpha-2': makeChatSessionState({ chatState: 'thinking' }) },
      }))
    })
    expect(onRender).toHaveBeenCalled()
    expect(within(screen.getByRole('button', { name: /Alpha quiet/ })).getByLabelText('Session running')).toBeInTheDocument()
  })

  it('keeps row times current on its own once streaming no longer re-renders it (#1480)', () => {
    // Row times used to refresh only because every streamed token re-rendered
    // the sidebar. Without that they need their own clock.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-15T10:00:00.000Z'))
    useSessionStore.setState({
      sessions: [makeSession('alpha-1', 'Alpha quiet', '/workspace/alpha', '2026-05-15T10:00:00.000Z')],
    })
    render(<Sidebar />)
    const row = () => screen.getByRole('button', { name: /Alpha quiet/ })
    expect(within(row()).getByText('just now')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(10 * 60_000)
    })
    expect(within(row()).getByText('10m ago')).toBeInTheDocument()
  })

  it('does not show a fold control when a project is at or below the collapse threshold', () => {
    const base = new Date('2026-05-15T10:00:00.000Z').getTime()
    useSessionStore.setState({
      sessions: [
        ...Array.from({ length: 6 }, (_, index) => (
          makeSession(
            `alpha-${index + 1}`,
            `Alpha ${index + 1}`,
            '/workspace/alpha',
            new Date(base - index * 1000).toISOString(),
          )
        )),
        makeSession('beta-1', 'Beta only', '/workspace/beta', new Date(base - 7000).toISOString()),
      ],
    })

    render(<Sidebar />)

    expect(screen.getByRole('button', { name: /Alpha 1/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Alpha 6/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Beta only/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Expand display' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Collapse display' })).not.toBeInTheDocument()
  })

  it('does not show a fold control after a short project is auto-expanded for history', () => {
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha one', '/workspace/alpha', '2026-05-15T10:00:00.000Z'),
        makeSession('alpha-2', 'Alpha two', '/workspace/alpha', '2026-05-14T10:00:00.000Z'),
      ],
    })

    render(<Sidebar />)

    const scroller = screen.getByTestId('sidebar-project-session-list-workspace-alpha')
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 80 },
      scrollHeight: { configurable: true, value: 80 },
    })
    fireEvent.wheel(scroller, { deltaY: 20 })

    expect(screen.getByRole('button', { name: /Alpha one/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Alpha two/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Expand display' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Collapse display' })).not.toBeInTheDocument()
  })

  it('lets a manual session refresh supersede a stuck automatic refresh', async () => {
    fetchSessions.mockReturnValue(new Promise(() => {}))

    render(<Sidebar />)

    await waitFor(() => expect(fetchSessions).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh sessions' }))

    await waitFor(() => expect(fetchSessions).toHaveBeenCalledTimes(2))
  })

  it('keeps the session refresh control usable when a background refresh is still loading existing sessions', async () => {
    useSessionStore.setState({
      sessions: [
        makeSession('session-loaded', 'Loaded session', '/workspace/alpha', '2026-05-15T10:00:00.000Z'),
      ],
      isLoading: true,
    })

    render(<Sidebar />)

    const refreshButton = screen.getByRole('button', { name: 'Refresh sessions' })
    expect(refreshButton).not.toBeDisabled()
    expect(refreshButton.querySelector('svg')).not.toHaveClass('animate-spin')

    fireEvent.click(refreshButton)
    await waitFor(() => expect(fetchSessions).toHaveBeenCalled())
  })

  it('exposes the full session title as a row tooltip when the label is truncated', () => {
    const longTitle = '这是一个非常非常长的会话标题，用来验证侧边栏截断后仍然可以通过气泡查看完整内容'
    useSessionStore.setState({
      sessions: [
        makeSession('session-long-title', longTitle, '/workspace/alpha', '2026-05-15T10:00:00.000Z'),
      ],
    })

    render(<Sidebar />)

    expect(screen.getByRole('button', { name: new RegExp(longTitle) })).toHaveAttribute('title', longTitle)
  })

  it('reorders project groups by dragging project headers while preserving expanded state', async () => {
    const base = new Date('2026-05-15T10:00:00.000Z').getTime()
    useSessionStore.setState({
      sessions: [
        ...Array.from({ length: 11 }, (_, index) => (
          makeSession(
            `alpha-${index + 1}`,
            index === 10 ? 'Alpha hidden' : `Alpha ${index + 1}`,
            '/workspace/alpha',
            new Date(base - index * 1000).toISOString(),
          )
        )),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', new Date(base - 20_000).toISOString()),
        makeSession('gamma-1', 'Gamma Session', '/workspace/gamma', new Date(base - 30_000).toISOString()),
      ],
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Expand display' }))
    expect(screen.getByRole('button', { name: /Alpha hidden/ })).toBeInTheDocument()
    expect(projectGroupNames().slice(0, 3)).toEqual(['alpha', 'beta', 'gamma'])

    const dataTransfer = makeDataTransfer()
    const alphaGroup = screen.getByTestId('sidebar-project-group-workspace-alpha')
    vi.spyOn(alphaGroup, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 100,
      left: 0,
      right: 280,
      width: 280,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    fireEvent.dragStart(screen.getByRole('button', { name: 'Collapse gamma' }), { dataTransfer })
    fireEvent.dragOver(alphaGroup, { clientY: -10, dataTransfer })
    fireEvent.drop(alphaGroup, { clientY: -10, dataTransfer })

    await waitFor(() => {
      expect(projectGroupNames().slice(0, 3)).toEqual(['alpha', 'gamma', 'beta'])
    })
    expect(screen.getByRole('button', { name: /Alpha hidden/ })).toBeInTheDocument()
    expect(JSON.parse(window.localStorage.getItem(PROJECT_ORDER_STORAGE_KEY) ?? '[]').slice(0, 3)).toEqual([
      '/workspace/alpha',
      '/workspace/gamma',
      '/workspace/beta',
    ])
  })

  it('restores the saved project drag order on render', () => {
    window.localStorage.setItem(PROJECT_ORDER_STORAGE_KEY, JSON.stringify([
      '/workspace/beta',
      '/workspace/alpha',
    ]))
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', now),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', now),
        makeSession('gamma-1', 'Gamma Session', '/workspace/gamma', now),
      ],
    })

    render(<Sidebar />)

    expect(projectGroupNames().slice(0, 3)).toEqual(['beta', 'alpha', 'gamma'])
  })

  it('collapses a project group without removing the project header', () => {
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', now),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', now),
      ],
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Collapse alpha' }))

    expect(screen.getByText('alpha')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Alpha Session/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Beta Session/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Expand alpha' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Expand alpha' })).toHaveAttribute('data-state', 'closed')
    expect(screen.getByTestId('sidebar-project-icon-workspace-alpha')).toHaveAttribute('data-icon-state', 'closed')
  })

  it('restores a collapsed project group after a remount', () => {
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', now),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', now),
      ],
    })

    const { unmount } = render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse alpha' }))
    expect(JSON.parse(window.localStorage.getItem(PROJECT_COLLAPSED_STORAGE_KEY) ?? '[]')).toEqual(['/workspace/alpha'])

    // A fresh mount stands in for an app restart: the group must stay collapsed.
    unmount()
    render(<Sidebar />)

    expect(screen.getByRole('button', { name: 'Expand alpha' })).toHaveAttribute('data-state', 'closed')
    expect(screen.queryByRole('button', { name: /Alpha Session/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Beta Session/ })).toBeInTheDocument()
  })

  it('uses a bounded per-project session scroller for large expanded groups', () => {
    const base = new Date('2026-05-15T10:00:00.000Z').getTime()
    useSessionStore.setState({
      sessions: Array.from({ length: 14 }, (_, index) => (
        makeSession(`alpha-${index + 1}`, `Alpha ${index + 1}`, '/workspace/alpha', new Date(base - index * 1000).toISOString())
      )),
    })

    render(<Sidebar />)

    const expandButton = screen.getByRole('button', { name: 'Expand display' })
    expect(expandButton).toHaveAttribute('aria-expanded', 'false')
    expect(expandButton.parentElement).toHaveClass('justify-start')
    expect(expandButton).toHaveClass('text-[var(--color-text-tertiary)]', 'pl-8')

    fireEvent.click(expandButton)

    expect(screen.getByTestId('sidebar-project-session-list-workspace-alpha')).toHaveClass('max-h-[420px]', 'overflow-y-auto')
    expect(screen.getByRole('button', { name: 'Collapse display' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: /Alpha 14/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Collapse display' }))

    expect(screen.getByRole('button', { name: 'Expand display' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: /Alpha 14/ })).not.toBeInTheDocument()
  })

  it('offers automatic history expansion when the preview contains exactly six rows', async () => {
    const base = new Date('2026-05-15T10:00:00.000Z').getTime()
    const seventh = makeSession('alpha-7', 'Alpha 7', '/workspace/alpha', new Date(base - 6000).toISOString())
    sessionsApiMock.listProjectHistory.mockResolvedValueOnce({ sessions: [seventh], nextCursor: null })
    useSessionStore.setState({
      sessions: Array.from({ length: 6 }, (_, index) => (
        makeSession(`alpha-${index + 1}`, `Alpha ${index + 1}`, '/workspace/alpha', new Date(base - index * 1000).toISOString())
      )),
      projectSessionTotals: { '/workspace/alpha': 42 },
    })

    render(<Sidebar />)

    const expandButton = screen.getByRole('button', { name: 'Expand display' })
    expect(screen.queryByTitle(seventh.title)).not.toBeInTheDocument()
    const scroller = screen.getByTestId('sidebar-project-session-list-workspace-alpha')
    const outer = screen.getByTestId('sidebar-session-scroll-area')
    outer.getBoundingClientRect = () => ({ top: 0, bottom: 900 } as DOMRect)
    scroller.getBoundingClientRect = () => ({ top: 100, bottom: 400 } as DOMRect)
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 420 },
      scrollHeight: { configurable: true, value: 300 },
    })
    fireEvent.click(expandButton)

    expect(scroller).toHaveClass('max-h-[420px]', 'overflow-y-auto')
    await waitFor(() => {
      expect(sessionsApiMock.listProjectHistory).toHaveBeenCalledWith(
        expect.objectContaining({ projectRoot: '/workspace/alpha', limit: 50 }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )
    })
    fireEvent.click(await within(scroller).findByTitle(seventh.title))
    expect(connectToSession).toHaveBeenCalledWith(seventh.id)
  })

  it('scrolls older sessions into their existing project and releases them on collapse', async () => {
    const recent = Array.from({ length: 14 }, (_, index) => (
      makeSession(`alpha-${index}`, `Alpha ${index}`, '/workspace/alpha', '2026-05-15T10:00:00.000Z')
    ))
    useSessionStore.setState({ sessions: recent, recentSessionIds: new Set(recent.map((session) => session.id)) })
    const old = makeSession('alpha-old', 'An older project conversation', '/workspace/alpha', '2020-01-01T00:00:00.000Z')
    sessionsApiMock.listProjectHistory.mockResolvedValue({ sessions: [old], nextCursor: null })
    render(<Sidebar />)
    expect(sessionsApiMock.listProjectHistory).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Expand display' }))
    const scroller = screen.getByTestId('sidebar-project-session-list-workspace-alpha')
    const outer = screen.getByTestId('sidebar-session-scroll-area')
    outer.getBoundingClientRect = () => ({ top: 0, bottom: 900 } as DOMRect)
    scroller.getBoundingClientRect = () => ({ top: 100, bottom: 520 } as DOMRect)
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 420 },
      scrollHeight: { configurable: true, value: 900 },
    })
    fireEvent.scroll(scroller, { target: { scrollTop: 480 } })
    expect(await within(scroller).findByText('An older project conversation')).toBeInTheDocument()
    expect(sessionsApiMock.listProjectHistory).toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot: '/workspace/alpha', limit: 50 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse display' }))
    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(recent.map((session) => session.id))
    expect(useSessionStore.getState().projectHistory['/workspace/alpha']).toBeUndefined()
  })

  it('creates a new session from the project group context', async () => {
    createSession.mockResolvedValue('session-alpha-new')
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString()),
      ],
    })

    render(<Sidebar />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'New session in alpha' }))
    })

    await waitFor(() => {
      expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/workspace/alpha')
      expect(createSession).not.toHaveBeenCalled()
    })
  })

  it('keeps the selected project in the draft without a post-create metadata race', () => {
    const existing = makeSession('tmp-existing', 'Existing tmp session', '/private/tmp', new Date().toISOString())
    useSessionStore.setState({ sessions: [existing] })
    render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: 'New session in tmp' }))
    expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/private/tmp')
    expect(sessionsApiMock.create).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions).toEqual([existing])
  })

  it('opens the new project menu from the keyboard and restores its trigger on Escape', async () => {
    const user = userEvent.setup()
    render(<Sidebar />)
    const trigger = screen.getByRole('button', { name: 'New project' })
    trigger.focus()
    await user.keyboard('{ArrowDown}')
    const blank = screen.getByRole('menuitem', { name: 'New blank session' })
    await waitFor(() => expect(blank).toHaveFocus())
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await user.keyboard('{ArrowDown}')
    const folder = screen.getByRole('menuitem', { name: 'Use existing folder' })
    await waitFor(() => expect(folder).toHaveFocus())
    await user.keyboard('{ArrowDown}')
    await waitFor(() => expect(blank).toHaveFocus())
    await user.keyboard('{ArrowUp}')
    await waitFor(() => expect(folder).toHaveFocus())
    await user.keyboard('{Escape}')
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(createSession).not.toHaveBeenCalled()
    expect(useUIStore.getState().newSessionDraft).toBeNull()
  })

  it('keeps the create menu keyboard actions separate from batch Escape', async () => {
    const user = userEvent.setup()
    render(<Sidebar />)
    await user.click(screen.getByRole('button', { name: 'Batch manage' }))
    const trigger = screen.getByRole('button', { name: 'New project' })
    trigger.focus()
    await user.keyboard('[Space]')
    const blank = screen.getByRole('menuitem', { name: 'New blank session' })
    await waitFor(() => expect(blank).toHaveFocus())
    await user.keyboard('{Escape}')
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(useSessionStore.getState().isBatchMode).toBe(true)
    await user.keyboard('{Escape}')
    expect(useSessionStore.getState().isBatchMode).toBe(false)
    await user.keyboard('{Enter}')
    const first = screen.getByRole('menuitem', { name: 'New blank session' })
    await waitFor(() => expect(first).toHaveFocus())
    await user.keyboard('{ArrowDown}')
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Use existing folder' })).toHaveFocus())
    await user.keyboard('{Enter}')
    expect(screen.getByRole('dialog', { name: 'create project editor' })).toBeVisible()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(createSession).not.toHaveBeenCalled()
    expect(useUIStore.getState().newSessionDraft).toBeNull()
  })

  it('returns from the real project editor to the create trigger before exiting batch mode', async ({ onTestFinished }) => {
    const editor = await import('./ProjectEditorModal')
    const actual = await vi.importActual<typeof editor>('./ProjectEditorModal')
    const spy = vi.spyOn(editor, 'ProjectEditorModal').mockImplementation(actual.ProjectEditorModal)
    onTestFinished(() => spy.mockRestore())
    const user = userEvent.setup()
    render(<Sidebar />)
    await user.click(screen.getByRole('button', { name: 'Batch manage' }))
    const trigger = screen.getByRole('button', { name: 'New project' })
    trigger.focus()
    await user.keyboard('{ArrowUp}')
    const folder = screen.getByRole('menuitem', { name: 'Use existing folder' })
    await waitFor(() => expect(folder).toHaveFocus())
    await user.keyboard('{Enter}')
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(useSessionStore.getState().isBatchMode).toBe(true)
    await waitFor(() => expect(trigger).toHaveFocus())
    await user.keyboard('{Escape}')
    expect(useSessionStore.getState().isBatchMode).toBe(false)
    expect(createSession).not.toHaveBeenCalled()
  })

  it('keeps the create menu on its own click region and retires it when its anchor moves', async () => {
    const root = document.body.appendChild(document.createElement('div'))
    root.id = 'root'
    const user = userEvent.setup()
    render(<Sidebar />, { container: root })
    const trigger = screen.getByRole('button', { name: 'New project' })
    const scroll = screen.getByTestId('sidebar-session-scroll-area')
    const title = screen.getByTestId('sidebar-title-region')
    expect(trigger).toHaveClass('w-6', 'h-6')
    expect(resolveAppRegion(title)).toBe('drag')
    expect(resolveAppRegion(trigger)).toBe('none')
    await user.click(trigger)
    const menu = await screen.findByRole('menu', { name: 'New project' })
    expect(resolveAppRegion(menu)).toBe('no-drag')
    expect(scroll).not.toContainElement(menu)
    const blank = within(menu).getByRole('menuitem', { name: 'New blank session' })
    await waitFor(() => expect(blank).toHaveFocus())
    fireEvent.scroll(menu)
    expect(menu).toBeVisible()
    fireEvent.scroll(scroll)
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.queryByRole('menu')).toBeNull()
    await user.click(trigger)
    await screen.findByRole('menu', { name: 'New project' })
    fireEvent.resize(window)
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(useUIStore.getState().newSessionDraft).toBeNull()
  })

  it('closes the create menu on another command or collapse without reviving an old selection', async () => {
    const user = userEvent.setup()
    render(<Sidebar />)
    const trigger = screen.getByRole('button', { name: 'New project' })
    const other = screen.getByRole('button', { name: 'Project menu' })
    await user.click(other)
    await user.click(trigger)
    await screen.findByRole('menu', { name: 'New project' })
    expect(screen.queryByRole('menuitem', { name: 'Sort condition' })).toBeNull()
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    await user.click(trigger)
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    await user.click(trigger)
    await screen.findByRole('menu', { name: 'New project' })
    await user.click(other)
    expect(screen.queryByRole('menuitem', { name: 'New blank session' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Sort condition' })).toBeVisible()
    expect(other).toHaveFocus()
    await user.click(trigger)
    await screen.findByRole('menu', { name: 'New project' })
    act(() => useUIStore.getState().setSidebarOpen(false))
    expect(screen.queryByRole('menu')).toBeNull()
    act(() => useUIStore.getState().setSidebarOpen(true))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(useUIStore.getState().newSessionDraft).toBeNull()
  })

  it('shows project header menus and starts a blank project session', async () => {
    createSession.mockResolvedValue('session-blank-project')
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString()),
      ],
    })

    render(<Sidebar />)

    expect(screen.getByTestId('sidebar-projects-header')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    expect(screen.getByRole('menuitem', { name: 'New blank session' })).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'New blank session' }))
    })

    await waitFor(() => {
      expect(useUIStore.getState().newSessionDraft?.workDir).toBe('')
      expect(createSession).not.toHaveBeenCalled()
    })
  })

  it('keeps project controls available when there are no projects', () => {
    render(<Sidebar />)

    expect(screen.getByTestId('sidebar-projects-header')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    expect(screen.getByRole('menuitem', { name: 'New blank session' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Use existing folder' })).toBeInTheDocument()
  })

  it('uses hydrated display names while preserving the project path used by actions', async () => {
    act(() => {
      hydrateProjectDisplayNames(
        { '/workspace/alpha': 'Custom alpha' },
        captureProjectDisplayNameHydrationRevision(),
      )
    })
    createSession.mockResolvedValue('custom-alpha-new')
    useSessionStore.setState({
      sessions: [makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString())],
    })

    render(<Sidebar />)

    await waitFor(() => expect(screen.getByText('Custom alpha')).toBeInTheDocument())
    const header = screen.getByRole('button', { name: 'Collapse Custom alpha' })
    expect(header).toHaveAttribute('title', '/workspace/alpha')

    fireEvent.click(screen.getByRole('button', { name: 'New session in Custom alpha' }))
    await waitFor(() => expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/workspace/alpha'))
  })

  it('creates a named project at its resolved root while launching the selected source folder', async () => {
    repositoryContextMock.mockResolvedValue({ repoRoot: '/workspace/repository' })
    createSession.mockResolvedValue('created-project-session')

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Use existing folder' }))

    const editor = screen.getByTestId('project-editor-modal')
    expect(editor).toHaveAttribute('data-source-folder', '')
    fireEvent.click(screen.getByRole('button', { name: 'Choose project source' }))

    await waitFor(() => expect(repositoryContextMock).toHaveBeenCalledWith('/workspace/repository/packages/app'))
    await waitFor(() => {
      expect(editor).toHaveAttribute('data-source-folder', '/workspace/repository/packages/app')
      expect(editor).toHaveAttribute('data-logical-root', '/workspace/repository')
      expect(editor).toHaveAttribute('data-suggested-name', 'repository')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Submit create project' }))
    await waitFor(() => {
      expect(desktopUiPreferencesApiMock.updateProjectDisplayName).toHaveBeenCalledWith(
        '/workspace/repository',
        'Created project',
      )
      expect(createSession).toHaveBeenCalledWith('/workspace/repository/packages/app')
      expect(connectToSession).toHaveBeenCalledWith('created-project-session')
    })
    expect(createSession.mock.invocationCallOrder[0]).toBeLessThan(
      desktopUiPreferencesApiMock.updateProjectDisplayName.mock.invocationCallOrder[0]!,
    )
    expect(repositoryContextMock).toHaveBeenCalledTimes(1)
  })

  it('uses the resolved project key for expertise defaults while launching the chosen subdirectory', async () => {
    const sourceFolder = '/workspace/repository/packages/app'
    const projectKey = '/workspace/repository'
    desktopUiPreferencesApiMock.updateProjectDirectories.mockResolvedValueOnce({
      ok: true, projectKey, mainDirectory: sourceFolder, additionalDirectories: [],
    })
    createSession.mockResolvedValue('created-project-session')
    render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Use existing folder' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose project source' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit create project' }))
    await waitFor(() => expect(connectToSession).toHaveBeenCalledWith('created-project-session'))
    expect(createSession).toHaveBeenCalledExactlyOnceWith(sourceFolder, { projectKey })
    expect(repositoryContextMock).toHaveBeenCalledOnce()
  })

  it('opens the session before repository context resolves and falls back after lookup failure', async () => {
    const repositoryContext = createDeferred<{ repoRoot: string | null; workDir?: string }>()
    repositoryContextMock.mockReturnValueOnce(repositoryContext.promise)
    createSession.mockResolvedValue('created-project-session')

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Use existing folder' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose project source' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit create project' }))

    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith('/workspace/repository/packages/app')
      expect(connectToSession).toHaveBeenCalledWith('created-project-session')
      expect(screen.queryByTestId('project-editor-modal')).not.toBeInTheDocument()
    })
    expect(desktopUiPreferencesApiMock.updateProjectDisplayName).not.toHaveBeenCalled()

    await act(async () => {
      repositoryContext.reject(new Error('repository context unavailable'))
      await repositoryContext.promise.catch(() => undefined)
    })

    await waitFor(() => expect(desktopUiPreferencesApiMock.updateProjectDisplayName).toHaveBeenCalledWith(
      '/workspace/repository/packages/app',
      'Created project',
    ))
  })

  it('resets instead of persisting a redundant alias when creating with the folder name', async () => {
    repositoryContextMock.mockResolvedValue({
      repoRoot: '/workspace/repository',
      workDir: '/workspace/repository/packages/app',
    })
    createSession.mockResolvedValue('created-project-session')

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Use existing folder' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose project source' }))
    await waitFor(() => expect(screen.getByTestId('project-editor-modal')).toHaveAttribute(
      'data-suggested-name',
      'repository',
    ))
    fireEvent.click(screen.getByRole('button', { name: 'Submit folder project name' }))

    await waitFor(() => {
      expect(connectToSession).toHaveBeenCalledWith('created-project-session')
      expect(screen.queryByTestId('project-editor-modal')).not.toBeInTheDocument()
    })
    expect(desktopUiPreferencesApiMock.updateProjectDisplayName).toHaveBeenCalledWith(
      '/workspace/repository',
      null,
    )
  })

  it('opens the session before reporting a project display-name save failure', async () => {
    let rejectDisplayNameSave!: (error: Error) => void
    const displayNameSave = new Promise<never>((_resolve, reject) => {
      rejectDisplayNameSave = reject
    })
    repositoryContextMock.mockResolvedValue({
      repoRoot: '/workspace/repository',
      workDir: '/workspace/repository/packages/app',
    })
    createSession.mockResolvedValue('created-project-session')
    desktopUiPreferencesApiMock.updateProjectDisplayName.mockReturnValueOnce(displayNameSave)

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Use existing folder' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose project source' }))
    await waitFor(() => expect(repositoryContextMock).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Submit create project' }))

    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith('/workspace/repository/packages/app')
      expect(connectToSession).toHaveBeenCalledWith('created-project-session')
      expect(screen.queryByTestId('project-editor-modal')).not.toBeInTheDocument()
    })
    expect(addToast).not.toHaveBeenCalled()

    await act(async () => {
      rejectDisplayNameSave(new Error('Display name save failed'))
      await displayNameSave.catch(() => undefined)
    })

    await waitFor(() => expect(addToast).toHaveBeenCalledWith({
      type: 'error',
      message: 'Display name save failed',
    }))
    expect(deleteSession).not.toHaveBeenCalled()
    expect(deleteSessions).not.toHaveBeenCalled()
  })

  it('does not persist an orphan display name when session creation fails', async () => {
    repositoryContextMock.mockResolvedValue({
      repoRoot: '/workspace/repository',
      workDir: '/workspace/repository/packages/app',
    })
    createSession.mockRejectedValueOnce(new Error('Session creation failed'))

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Use existing folder' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose project source' }))
    await waitFor(() => expect(repositoryContextMock).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Submit create project' }))

    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith('/workspace/repository/packages/app')
      expect(screen.getByTestId('project-editor-modal')).toBeInTheDocument()
    })
    expect(desktopUiPreferencesApiMock.updateProjectDisplayName).not.toHaveBeenCalled()
    expect(connectToSession).not.toHaveBeenCalled()
  })

  it('uses the resolved non-git workDir as the project display-name key', async () => {
    repositoryContextMock.mockResolvedValue({
      repoRoot: null,
      workDir: '/real/workspace/project',
    })
    createSession.mockResolvedValue('created-project-session')

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Use existing folder' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose project source' }))

    await waitFor(() => {
      const editor = screen.getByTestId('project-editor-modal')
      expect(editor).toHaveAttribute('data-source-folder', '/workspace/repository/packages/app')
      expect(editor).toHaveAttribute('data-logical-root', '/real/workspace/project')
      expect(editor).toHaveAttribute('data-suggested-name', 'project')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Submit create project' }))
    await waitFor(() => {
      expect(desktopUiPreferencesApiMock.updateProjectDisplayName).toHaveBeenCalledWith(
        '/real/workspace/project',
        'Created project',
      )
      expect(createSession).toHaveBeenCalledWith('/workspace/repository/packages/app')
    })
  })

  it('keeps the latest logical root when an earlier lookup finishes late', async () => {
    let resolveFirstLookup: (value: { repoRoot: string | null }) => void = () => undefined
    const firstLookup = new Promise<{ repoRoot: string | null }>((resolve) => {
      resolveFirstLookup = resolve
    })
    repositoryContextMock
      .mockImplementationOnce(() => firstLookup)
      .mockResolvedValueOnce({ repoRoot: '/workspace/other' })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Use existing folder' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose project source' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose other project source' }))

    await waitFor(() => expect(repositoryContextMock).toHaveBeenNthCalledWith(2, '/workspace/other'))
    await waitFor(() => {
      const editor = screen.getByTestId('project-editor-modal')
      expect(editor).toHaveAttribute('data-source-folder', '/workspace/other')
      expect(editor).toHaveAttribute('data-logical-root', '/workspace/other')
      expect(editor).toHaveAttribute('data-suggested-name', 'other')
    })

    await act(async () => {
      resolveFirstLookup({ repoRoot: '/workspace/repository' })
      await Promise.resolve()
    })

    const editor = screen.getByTestId('project-editor-modal')
    expect(editor).toHaveAttribute('data-source-folder', '/workspace/other')
    expect(editor).toHaveAttribute('data-logical-root', '/workspace/other')
    expect(editor).toHaveAttribute('data-suggested-name', 'other')
  })

  it('edits, resets, and removes a project without changing its real path or sessions', async () => {
    act(() => {
      hydrateProjectDisplayNames(
        { '/workspace/alpha': 'Custom alpha' },
        captureProjectDisplayNameHydrationRevision(),
      )
    })
    useSessionStore.setState({
      sessions: [makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString())],
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for Custom alpha' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit project' }))
    const editor = screen.getByTestId('project-editor-modal')
    expect(editor).toHaveAttribute('data-logical-root', '/workspace/alpha')
    expect(editor).toHaveAttribute('data-initial-name', 'Custom alpha')

    fireEvent.click(screen.getByRole('button', { name: 'Submit edit project' }))
    await waitFor(() => {
      expect(desktopUiPreferencesApiMock.updateProjectDisplayName).toHaveBeenNthCalledWith(
        1,
        '/workspace/alpha',
        'Edited project',
      )
      expect(screen.getByText('Edited project')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Collapse Edited project' })).toHaveAttribute('title', '/workspace/alpha')

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for Edited project' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit project' }))
    fireEvent.click(screen.getByRole('button', { name: 'Restore folder name' }))
    await waitFor(() => {
      expect(desktopUiPreferencesApiMock.updateProjectDisplayName).toHaveBeenNthCalledWith(
        2,
        '/workspace/alpha',
        null,
      )
      expect(screen.getByText('alpha')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Close project editor' }))
    fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit project' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove project from sidebar' }))

    await waitFor(() => expect(screen.queryByTestId('sidebar-project-group-workspace-alpha')).not.toBeInTheDocument())
    expect(deleteSession).not.toHaveBeenCalled()
    expect(deleteSessions).not.toHaveBeenCalled()
  })

  it('resets the alias when an edit saves the default folder name', async () => {
    act(() => {
      hydrateProjectDisplayNames(
        { '/workspace/alpha': 'Custom alpha' },
        captureProjectDisplayNameHydrationRevision(),
      )
    })
    useSessionStore.setState({
      sessions: [makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString())],
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for Custom alpha' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit project' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit folder project name' }))

    await waitFor(() => {
      expect(desktopUiPreferencesApiMock.updateProjectDisplayName).toHaveBeenCalledWith(
        '/workspace/alpha',
        null,
      )
      expect(screen.getByText('alpha')).toBeInTheDocument()
    })
  })

  it('resets the default name before a stale alias hydration finishes', async () => {
    const hydrationRevision = captureProjectDisplayNameHydrationRevision()
    useSessionStore.setState({
      sessions: [makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString())],
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit project' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit folder project name' }))

    await waitFor(() => expect(desktopUiPreferencesApiMock.updateProjectDisplayName).toHaveBeenCalledWith(
      '/workspace/alpha',
      null,
    ))

    act(() => {
      hydrateProjectDisplayNames(
        { '/workspace/alpha': 'Stale custom alpha' },
        hydrationRevision,
      )
    })

    expect(screen.getByText('alpha')).toBeInTheDocument()
    expect(screen.queryByText('Stale custom alpha')).not.toBeInTheDocument()
  })

  it('recognizes a normalized whitespace basename as the default project name', async () => {
    const projectKey = '/workspace/My  project '
    act(() => {
      hydrateProjectDisplayNames(
        { [projectKey]: 'Custom project' },
        captureProjectDisplayNameHydrationRevision(),
      )
    })
    useSessionStore.setState({
      sessions: [makeSession('project-1', 'Project Session', projectKey, new Date().toISOString())],
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for Custom project' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit project' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit folder project name' }))

    await waitFor(() => expect(desktopUiPreferencesApiMock.updateProjectDisplayName).toHaveBeenCalledWith(
      projectKey,
      null,
    ))
  })

  it('keeps remove-from-sidebar idempotent after delayed preferences hide the project', async () => {
    const preferencesResponse = createDeferred<DesktopUiPreferencesResponse>()
    useSessionStore.setState({
      sessions: [makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString())],
    })

    render(<Sidebar desktopUiPreferencesRequest={preferencesResponse.promise} />)

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit project' }))

    await act(async () => {
      preferencesResponse.resolve(makeDesktopUiPreferencesResponse({
        sidebar: {
          projectOrder: [],
          pinnedProjects: [],
          hiddenProjects: ['/workspace/alpha'],
          projectOrganization: 'recentProject',
          projectSortBy: 'updatedAt',
        },
      }))
      await preferencesResponse.promise
    })

    await waitFor(() => {
      expect(screen.queryByTestId('sidebar-project-group-workspace-alpha')).not.toBeInTheDocument()
      expect(screen.getByTestId('project-editor-modal')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Remove project from sidebar' }))

    await waitFor(() => expect(screen.queryByTestId('project-editor-modal')).not.toBeInTheDocument())
    expect(screen.queryByTestId('sidebar-project-group-workspace-alpha')).not.toBeInTheDocument()
    expect(desktopUiPreferencesApiMock.updateSidebarPreferences).not.toHaveBeenCalled()
  })

  it('sorts same-named projects by their stable real-path keys', async () => {
    act(() => {
      hydrateProjectDisplayNames(
        {
          '/workspace/alpha': 'Same name',
          '/workspace/beta': 'Same name',
        },
        captureProjectDisplayNameHydrationRevision(),
      )
    })
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', '2026-05-01T00:00:00.000Z'),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', '2026-05-02T00:00:00.000Z'),
      ],
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Organize sidebar' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'By project' }))

    await waitFor(() => {
      expect(screen.getAllByTestId(/^sidebar-project-group-/).map((group) => group.getAttribute('data-testid'))).toEqual([
        'sidebar-project-group-workspace-alpha',
        'sidebar-project-group-workspace-beta',
      ])
    })
  })

  it('persists project header sort preferences through desktop UI settings', async () => {
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', '2026-03-01T00:00:00.000Z'),
        {
          ...makeSession('beta-1', 'Beta Session', '/workspace/beta', '2026-02-01T00:00:00.000Z'),
          createdAt: '2026-04-01T00:00:00.000Z',
        },
      ],
    })

    render(<Sidebar />)

    expect(projectGroupNames().slice(0, 2)).toEqual(['alpha', 'beta'])

    fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sort condition' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Created time' }))

    await waitFor(() => {
      expect(desktopUiPreferencesApiMock.updateSidebarPreferences).toHaveBeenCalledWith({
        projectOrder: [],
        pinnedProjects: [],
        hiddenProjects: [],
        projectOrganization: 'recentProject',
        projectSortBy: 'createdAt',
      })
      expect(projectGroupNames().slice(0, 2)).toEqual(['beta', 'alpha'])
    })
    expect(window.localStorage.getItem(PROJECT_SORT_STORAGE_KEY)).toBe('createdAt')
  })

  it('hides archive-all from the project header menu', () => {
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', now),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', now),
      ],
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))

    expect(screen.queryByRole('menuitem', { name: 'Archive all chats' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Organize sidebar' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Sort condition' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  describe('touch workspace', () => {
    const session = makeSession('phone-session', '待办清单'.repeat(40), '/workspace/alpha', '2026-01-01')

    beforeEach(() => {
      document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, 'true')
      const workspace = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
      useSessionStore.setState({ sessions: [session] })
      return () => {
        workspace.mockRestore()
        document.documentElement.removeAttribute(TOUCH_H5_ATTRIBUTE)
        useUIStore.getState().closeModal()
      }
    })

    it('reveals an older team review in its project and opens only the lead on click', async () => {
      phone.getPhoneWorkspace()!.connected = true
      const lead = makeSession('2d28cbfc-601a-456b-be67-d2aa729605cd', 'Team lead', '/repo', '2025-02-01')
      const recent = Array.from({ length: 6 }, (_, i) => makeSession('recent-' + i, 'Recent ' + i, '/repo', '2026-01-01'))
      sessionsApiMock.list.mockResolvedValueOnce({
        sessions: recent, total: 7, projects: [{ projectRoot: '/repo', total: 7 }],
        teamReviews: [{ sessionId: lead.id, planId: 'p', incarnationId: 'i', revision: 3, session: lead }],
      })
      await useSessionStore.getInitialState().fetchSessions()
      const navigate = vi.fn()
      render(<Sidebar onNavigate={navigate} />)
      expect(useTabStore.getState().activeTabId).toBeNull()
      expect(connectToSession).not.toHaveBeenCalled()
      const row = screen.getByRole('button', { name: /^Team lead/ })
      expect(within(row).getByLabelText('Waiting for your approval')).toBeVisible()
      expect(sessionsApiMock.listProjectHistory).not.toHaveBeenCalled()
      fireEvent.click(row)
      expect(connectToSession).toHaveBeenCalledExactlyOnceWith(lead.id)
      expect(useTabStore.getState().activeTabId).toBe(lead.id)
      expect(navigate).toHaveBeenCalledOnce()
    })

    it('resolves an off-preview phone approval without connecting until the marked row is tapped', async ({ onTestFinished }) => {
      phone.getPhoneWorkspace()!.connected = true
      const waiting = makeSession('7d28cbfc-601a-456b-be67-d2aa729605cd', 'Older approval', '/repo', '2025-02-01')
      const recent = Array.from({ length: 6 }, (_, i) => makeSession('recent-' + i, 'Recent ' + i, '/repo', '2026-01-0' + (6 - i)))
      sessionsApiMock.list.mockResolvedValueOnce({ sessions: recent, total: 7, projects: [{ projectRoot: '/repo', total: 7 }] })
      await useSessionStore.getInitialState().fetchSessions()
      const summary = createDeferred<SessionListItem>()
      sessionsApiMock.getSummary.mockReturnValue(summary.promise)
      const files = useWorkspaceStore.getState()
      const trajectory = useTrajectoryViewStore.getState()
      onTestFinished(() => {
        useWorkspaceStore.setState(files, true)
        useTrajectoryViewStore.setState(trajectory, true)
      })
      files.openTarget(waiting.id, { kind: 'file', path: 'notes.md' })
      trajectory.setMode(waiting.id, 'trajectory')
      const navigate = vi.fn()
      const live = new Map([[waiting.id, 'waiting'], ['missing', 'waiting'], [recent[0]!.id, 'running']] as const)
      render(<>
        <MobileAttentionDot activeSessionId={null} liveActivity={live} />
        <Sidebar onNavigate={navigate} liveActivity={live} />
      </>)
      expect(screen.queryByTestId('mobile-attention-dot')).toBeNull()
      expect(sessionsApiMock.getSummary).toHaveBeenCalledExactlyOnceWith(waiting.id, expect.objectContaining({ signal: expect.any(AbortSignal) }))
      await act(async () => summary.resolve(waiting))
      expect(screen.getByTestId('mobile-attention-dot')).toBeVisible()
      const row = screen.getByTitle(waiting.title)
      expect(within(row).getByLabelText('Waiting for your approval')).toBeVisible()
      expect(useSessionStore.getState().recentProjectBoundaries['/repo']).toEqual({
        beforeId: recent[5]!.id, beforeModifiedAt: recent[5]!.modifiedAt,
      })
      expect(useSessionStore.getState().recentSessionIds.size).toBe(6)
      expect(sessionsApiMock.listProjectHistory).not.toHaveBeenCalled()
      expect(useTabStore.getState().activeTabId).toBeNull()
      expect(connectToSession).not.toHaveBeenCalled()
      expect(files.getSession(waiting.id).layout).toBe('split')
      expect(useTrajectoryViewStore.getState().modes[waiting.id]).toBe('trajectory')
      fireEvent.click(row)
      expect(files.getSession(waiting.id).layout).toBe('hidden')
      expect(useTrajectoryViewStore.getState().modes[waiting.id]).toBe('chat')
      expect(useSessionStore.getState().activeSessionId).toBe(waiting.id)
      expect(useTabStore.getState().activeTabId).toBe(waiting.id)
      expect(connectToSession).toHaveBeenCalledExactlyOnceWith(waiting.id)
      expect(navigate).toHaveBeenCalledOnce()
    })

    it('keeps invalid, hidden, archived and unauthorized waits out of the phone drawer', async () => {
      phone.getPhoneWorkspace()!.connected = true
      window.localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify(['d:/hidden/']))
      const ids = Array.from({ length: 6 }, (_, i) => i + 'd28cbfc-601a-456b-be67-d2aa729605cd')
      sessionsApiMock.list.mockResolvedValueOnce({ sessions: [session], total: 7, archivedSessionIds: [ids[5]] })
      await useSessionStore.getInitialState().fetchSessions()
      sessionsApiMock.getSummary
        .mockResolvedValueOnce(makeSession(ids[0]!, 'Hidden', 'D:/Hidden', '2025-01-01'))
        .mockResolvedValueOnce({ ...session, id: ids[1], archived: true })
        .mockResolvedValueOnce({ ...session, id: ids[4] })
        .mockResolvedValueOnce({ id: ids[3] })
        .mockRejectedValueOnce(new ApiError(403, null))
      const live = new Map([...ids, '../bad', '__settings__'].map(id => [id, 'waiting'] as const))
      await act(async () => {
        render(<>
          <MobileAttentionDot activeSessionId={null} liveActivity={live} />
          <Sidebar liveActivity={live} />
        </>)
      })
      expect(sessionsApiMock.getSummary.mock.calls.map(([id]) => id)).toEqual(ids.slice(0, 5))
      expect(screen.queryByTestId('mobile-attention-dot')).toBeNull()
      expect(useSessionStore.getState().sessions).toEqual([session])
      expect(connectToSession).not.toHaveBeenCalled()
    })

    it.each(['answer', 'disconnect', 'device change'])('drops an off-preview summary arriving after %s', async event => {
      phone.getPhoneWorkspace()!.connected = true
      const waiting = makeSession('7d28cbfc-601a-456b-be67-d2aa729605cd', 'Late approval', '/repo', '2025-02-01')
      const summary = createDeferred<SessionListItem>()
      sessionsApiMock.getSummary.mockReturnValue(summary.promise)
      const { rerender } = render(<Sidebar liveActivity={new Map([[waiting.id, 'waiting']])} />)
      expect(sessionsApiMock.getSummary).toHaveBeenCalledOnce()
      if (event === 'answer') rerender(<Sidebar liveActivity={new Map()} />)
      if (event === 'disconnect') act(() => endConnection())
      if (event === 'device change') vi.mocked(phone.getPhoneWorkspace).mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
      await act(async () => summary.resolve(waiting))
      expect(screen.queryByTitle(waiting.title)).toBeNull()
      expect(useSessionStore.getState().historicalSessionIds.has(waiting.id)).toBe(false)
      expect(connectToSession).not.toHaveBeenCalled()
    })

    it('releases an off-preview row once the request is answered unless the user has opened it', async () => {
      phone.getPhoneWorkspace()!.connected = true
      const waiting = makeSession('7d28cbfc-601a-456b-be67-d2aa729605cd', 'Older approval', '/repo', '2025-02-01')
      sessionsApiMock.getSummary.mockResolvedValue(waiting)
      const live = new Map([[waiting.id, 'waiting']] as const)
      const { rerender } = render(<Sidebar liveActivity={live} />)
      expect(await screen.findByTitle(waiting.title)).toBeVisible()
      rerender(<Sidebar liveActivity={new Map()} />)
      expect(screen.queryByTitle(waiting.title)).toBeNull()
      expect(useSessionStore.getState().historicalSessionIds.has(waiting.id)).toBe(false)
      rerender(<Sidebar liveActivity={live} />)
      fireEvent.click(await screen.findByTitle(waiting.title))
      rerender(<Sidebar liveActivity={new Map()} />)
      expect(screen.getByTitle(waiting.title)).toHaveAttribute('aria-current', 'page')
      expect(connectToSession).toHaveBeenCalledExactlyOnceWith(waiting.id)
    })

    it('marks a collapsed phone project and rail only for a visible pending tool approval', () => {
      phone.getPhoneWorkspace()!.connected = true
      window.localStorage.setItem(PROJECT_COLLAPSED_STORAGE_KEY, JSON.stringify(['/workspace/alpha']))
      window.localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify(['d:/hidden/']))
      useSessionStore.setState({ sessions: [
        session,
        { ...makeSession('archived', 'Archived', '/workspace/alpha', '2026-01-01'), archived: true },
        makeSession('hidden', 'Hidden', 'D:/Hidden', '2026-01-01'),
      ] })
      const excluded = new Map([['archived', 'waiting'], ['hidden', 'waiting']] as const)
      const live = new Map([...excluded, [session.id, 'waiting']] as const)
      const { rerender } = render(<Sidebar liveActivity={live} />)
      const expand = screen.getByRole('button', { name: 'Expand alpha' })
      expect(expand).toHaveAccessibleDescription('Waiting for your approval')
      expect(within(expand).getByLabelText('Waiting for your approval')).toBeVisible()
      act(() => useTabStore.setState({ activeTabId: session.id }))
      expect(expand).not.toHaveAttribute('aria-description')
      act(() => useTabStore.setState({ activeTabId: null }))
      fireEvent.click(screen.getByTestId('sidebar-collapse-button'))
      const rail = screen.getByTestId('sidebar-expand-button')
      expect(rail).toHaveAccessibleDescription('Waiting for your approval')
      rerender(<Sidebar liveActivity={excluded} />)
      expect(rail).not.toHaveAttribute('aria-description')
      fireEvent.click(rail)
      expect(screen.getByRole('button', { name: 'Expand alpha' })).not.toHaveAttribute('aria-description')
      expect(connectToSession).not.toHaveBeenCalled()
      expect(sessionsApiMock.listProjectHistory).not.toHaveBeenCalled()
    })

    it('shows live work and approvals for unopened phone sessions and clears a finished snapshot', () => {
      phone.getPhoneWorkspace()!.connected = true
      useSessionStore.setState({ sessions: [
        makeSession('working', 'Other run', '/repo', '2026-01-01'),
        makeSession('waiting', 'Other approval', '/repo', '2026-01-01'),
      ] })
      const live = new Map([['working', 'running'], ['waiting', 'waiting']] as const)
      const { rerender } = render(<Sidebar liveActivity={live} />)
      const work = within(screen.getByRole('button', { name: /^Other run/ }))
      const approval = within(screen.getByRole('button', { name: /^Other approval/ }))
      expect(work.getByLabelText('Session running')).toBeVisible()
      expect(approval.getByLabelText('Waiting for your approval')).toBeVisible()
      expect(approval.queryByLabelText('Session running')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'More actions for Other approval' }))
      expect(screen.getByRole('menuitem', { name: 'sidebar.archiveSession' })).toBeDisabled()
      rerender(<Sidebar liveActivity={new Map()} />)
      expect(work.queryByLabelText('Session running')).toBeNull()
      expect(approval.queryByLabelText('Waiting for your approval')).toBeNull()
      expect(screen.getByRole('menuitem', { name: 'sidebar.archiveSession' })).toBeEnabled()
      expect(connectToSession).not.toHaveBeenCalled()
      expect(sessionsApiMock.getAttention).not.toHaveBeenCalled()
    })

    it('drops a paired phone snapshot on disconnect and keeps the socket card after the poll clears', () => {
      const workspace = phone.getPhoneWorkspace()!
      workspace.connected = true
      const live = new Map([[session.id, 'waiting']] as const)
      const { rerender } = render(<Sidebar liveActivity={live} />)
      const row = within(screen.getByTitle(session.title))
      expect(row.getByLabelText('Waiting for your approval')).toBeVisible()
      workspace.connected = false
      act(() => endConnection())
      expect(row.queryByLabelText('Waiting for your approval')).toBeNull()
      workspace.connected = true
      act(() => useChatStore.setState({ sessions: { [session.id]: makeChatSessionState(openRequest) } }))
      rerender(<Sidebar />)
      expect(row.getByLabelText('Waiting for your approval')).toBeVisible()
      expect(connectToSession).not.toHaveBeenCalled()
    })

    it('retires the paired Computer Use marker and archive lock on a lost phone connection', () => {
      const workspace = phone.getPhoneWorkspace()!
      workspace.connected = true
      useChatStore.setState({ sessions: {
        [session.id]: makeChatSessionState({
          pendingComputerUsePermission: {
            requestId: 'cu',
            request: { requestId: 'cu', reason: 'Test', apps: [], requestedFlags: {}, screenshotFiltering: 'native' },
          },
        }),
      } })
      render(<Sidebar />)
      const row = within(screen.getByTitle(session.title))
      expect(row.getByLabelText('Waiting for your approval')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'More actions for ' + session.title }))
      expect(screen.getByRole('menuitem', { name: 'sidebar.archiveSession' })).toBeDisabled()
      workspace.connected = false
      act(() => endConnection())
      expect(row.queryByLabelText('Waiting for your approval')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'More actions for ' + session.title }))
      expect(screen.getByRole('menuitem', { name: 'sidebar.archiveSession' })).toBeEnabled()
    })

    it('skips phone work and approvals during batch archive but allows an idle team review', async () => {
      phone.getPhoneWorkspace()!.connected = true
      useSessionStore.setState({
        sessions: [
          session,
          makeSession('working', 'Other run', '/repo', '2026-01-01'),
          makeSession('waiting', 'Other approval', '/repo', '2026-01-01'),
        ],
        teamReviews: [{ sessionId: session.id, planId: 'plan', incarnationId: 'team', revision: 1 }],
      })
      const live = new Map([['working', 'running'], ['waiting', 'waiting']] as const)
      setSessionsArchived.mockResolvedValueOnce({ successes: [session.id], failures: [] })
      render(<Sidebar liveActivity={live} />)
      expect(within(screen.getByTitle(session.title)).getByLabelText('Waiting for your approval')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Batch manage' }))
      fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
      fireEvent.click(screen.getByRole('button', { name: 'sidebar.batchArchiveSelected' }))
      await waitFor(() => expect(setSessionsArchived).toHaveBeenCalledExactlyOnceWith([session.id], true))
      expect(connectToSession).not.toHaveBeenCalled()
    })

    it('keeps the precise inbox action for an idle phone team review without locking archive', async () => {
      phone.getPhoneWorkspace()!.connected = true
      const plan = { planId: 'plan', incarnationId: 'run', revision: 2 }
      useSessionStore.setState({ teamReviews: [{ sessionId: session.id, ...plan }] })
      sessionsApiMock.getAttention.mockResolvedValue({
        version: 1, scope: 'attention', complete: true, sessions: [
          { id: session.id, complete: true, activityState: 'waiting', decisions: [{ kind: 'team_plan', ...plan }] },
        ],
      })
      render(<Sidebar />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Task view' })) })
      const group = within(screen.getByTestId('sidebar-task-group-attention'))
      expect(group.getByText('Review team plan')).toBeVisible()
      expect(group.getByText('Chats: 1 · Requests: 1')).toBeVisible()
      expect(group.queryByLabelText('Session running')).toBeNull()
      fireEvent.click(group.getByRole('button', { name: 'More actions for ' + session.title }))
      expect(screen.getByRole('menuitem', { name: 'sidebar.archiveSession' })).toBeEnabled()
      expect(connectToSession).not.toHaveBeenCalled()
    })

    it('projects a coarse phone wait into the inbox without inventing a decision and opens only on tap', async () => {
      phone.getPhoneWorkspace()!.connected = true
      const waiting = makeSession('waiting', 'Other approval', '/repo', '2026-01-01')
      useSessionStore.setState({ sessions: [session, waiting] })
      const navigate = vi.fn()
      const live = new Map([[session.id, 'running'], [waiting.id, 'waiting']] as const)
      render(<Sidebar liveActivity={live} onNavigate={navigate} />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Task view' })) })
      const run = within(screen.getByTestId('sidebar-task-group-running'))
      expect(run.getByLabelText('Session running')).toBeVisible()
      const group = within(screen.getByTestId('sidebar-task-group-attention'))
      expect(group.getByLabelText('Waiting for your approval')).toBeVisible()
      expect(group.queryByLabelText('Session running')).toBeNull()
      expect(group.queryByText(/Chats:/)).toBeNull()
      expect(group.queryByRole('button', { name: /Task actions/ })).toBeNull()
      expect(connectToSession).not.toHaveBeenCalled()
      fireEvent.click(group.getByTitle(waiting.title))
      expect(connectToSession).toHaveBeenCalledExactlyOnceWith(waiting.id)
      expect(useTabStore.getState().activeTabId).toBe(waiting.id)
      expect(navigate).toHaveBeenCalledOnce()
    })

    it.each([
      [200, { type: 'success', message: 'common.fileSaved' }],
      [204, undefined],
      [500, { type: 'error', message: 'sidebar.exportFailed' }],
    ] as const)('waits for the phone Markdown picker receipt (%i) for the tapped session', async (status, toast) => {
      const row = makeSession('2d28cbfc-601a-456b-be67-d2aa729605cd', '旅行/计划', '/repo', '2026-01-01')
      useSessionStore.setState({ sessions: [row, session] })
      useTabStore.setState({ activeTabId: session.id })
      const saves: Extract<WorkspaceRequest, { type: 'saveExport' }>[] = []
      const workspace = new phone.PhoneWorkspace({ postMessage: data => {
        const message: WorkspaceRequest = JSON.parse(data)
        if (message.type === 'saveExport') saves.push(message)
      } })
      vi.mocked(phone.getPhoneWorkspace).mockReturnValue(workspace)
      const receive = (event: WorkspaceEvent) => window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
      try {
        const started = workspace.start()
        receive({ type: 'welcome', name: 'Desk', remote: true, fileExport: true, markdownExport: true })
        await started
        sessionsApiMock.getFullHistory.mockResolvedValueOnce({
          messages: [{ id: '1', type: 'user', timestamp: '', content: '出发 🌱' }],
        })
        render(<Sidebar />)
        fireEvent.click(screen.getByRole('button', { name: 'More actions for ' + row.title }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.exportMarkdown' }))
        expect(sessionsApiMock.getFullHistory).toHaveBeenCalledExactlyOnceWith(row.id, { signal: expect.any(AbortSignal) })
        await waitFor(() => expect(saves).toHaveLength(1))
        expect(saves[0]).toMatchObject({
          sessionId: row.id, name: '旅行-计划.md',
          data: Buffer.from('# 旅行/计划\n\n## User\n\n出发 🌱\n').toString('base64'),
        })
        expect(addToast).not.toHaveBeenCalled()
        await act(async () => { receive({ type: 'response', id: saves[0]!.id, status }) })
        if (toast) expect(addToast).toHaveBeenCalledExactlyOnceWith(toast)
        else expect(addToast).not.toHaveBeenCalled()
        expect(click).not.toHaveBeenCalled()
        expect(connectToSession).not.toHaveBeenCalled()
      } finally {
        click.mockRestore()
        window.dispatchEvent(new Event('pagehide'))
      }
    })

    it.each([
      ['an older phone', '2d28cbfc-601a-456b-be67-d2aa729605cd', false],
      ['an unsupported session ID', 'phone-session', true],
    ] as const)('disables only Markdown export for %s', async (_, id, markdownExport) => {
      const workspace = phone.getPhoneWorkspace()!
      workspace.connected = true
      workspace.fileExport = true
      workspace.markdownExport = markdownExport
      const row = makeSession(id, 'Plan', '/repo', '2026-01-01')
      useSessionStore.setState({ sessions: [row] })
      const copy = vi.spyOn(await import('@/lib/clipboard'), 'copyTextToClipboard').mockResolvedValue(true)
      try {
        render(<Sidebar />)
        fireEvent.click(screen.getByRole('button', { name: 'More actions for Plan' }))
        const download = screen.getByRole('menuitem', { name: 'sidebar.exportMarkdown' })
        expect(download).toBeDisabled()
        fireEvent.click(download)
        expect(sessionsApiMock.getFullHistory).not.toHaveBeenCalled()
        sessionsApiMock.getFullHistory.mockResolvedValueOnce({ messages: [] })
        fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.copyMarkdown' }))
        await waitFor(() => expect(addToast).toHaveBeenCalledExactlyOnceWith({ type: 'success', message: 'common.copied' }))
        expect(copy).toHaveBeenCalledExactlyOnceWith('# Plan\n')
      } finally {
        copy.mockRestore()
      }
    })

    it('opens GitHub in the phone browser without navigating this workspace', () => {
      const post = vi.fn()
      vi.mocked(phone.getPhoneWorkspace).mockReturnValue(new phone.PhoneWorkspace({ postMessage: data => post(JSON.parse(data)) }))
      render(<Sidebar />)
      const link = screen.getByTitle('GitHub') as HTMLAnchorElement
      expect(fireEvent.click(link)).toBe(false)
      expect(post).toHaveBeenCalledWith({ type: 'external', url: link.href })
    })

    it('exposes project controls without hover and starts a draft in the tapped project', () => {
      const onNavigate = vi.fn()
      render(<Sidebar onNavigate={onNavigate} />)
      for (const name of ['Refresh sessions', 'Batch manage', 'Project menu', 'New project', 'Project actions for alpha', 'New session in alpha']) {
        const action = screen.getByRole('button', { name })
        expect(action.parentElement).not.toHaveClass('opacity-0')
        expect(action.parentElement).not.toHaveClass('pointer-events-none')
        expect(action).toHaveClass('h-11', 'w-11')
      }
      fireEvent.click(screen.getByRole('button', { name: 'New session in alpha' }))
      expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/workspace/alpha')
      expect(onNavigate).toHaveBeenCalledOnce()
      expect(createSession).not.toHaveBeenCalled()
    })

    it.each(['New Session', 'Ctrl+N'])('keeps the draft origin and revision on %s after changing its target', (action) => {
      const workspace = phone.getPhoneWorkspace()!
      const alpha = '/workspace/alpha'
      const beta = '/workspace/beta'
      workspace.saveNewDraft({ origin: beta, workDir: beta, input: 'Beta', attachments: [], team: false }, beta)
      workspace.saveNewDraft({ origin: alpha, workDir: beta, input: 'Alpha', attachments: [], team: true }, alpha)
      useUIStore.getState().startNewSessionDraft(alpha)
      const draft = useUIStore.getState().newSessionDraft
      localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify([alpha, beta]))
      renderHook(useKeyboardShortcuts)
      render(<Sidebar />)

      if (action === 'Ctrl+N') fireEvent.keyDown(document, { key: 'n', ctrlKey: true })
      else fireEvent.click(screen.getByRole('button', { name: 'New Session' }))

      expect(useUIStore.getState().newSessionDraft).toBe(draft)
      expect(workspace.newDraft).toMatchObject({ input: 'Alpha', team: true, origin: alpha, workDir: beta })
      expect(workspace.getProjectDraft(beta)?.input).toBe('Beta')
      expect(JSON.parse(localStorage.getItem(PROJECT_HIDDEN_STORAGE_KEY)!)).toEqual([beta])
      expect(addToast).not.toHaveBeenCalled()
      expect(createSession).not.toHaveBeenCalled()
      expect(connectToSession).not.toHaveBeenCalled()
    })

    it('selects the draft by project origin from an active chat and project buttons without a false resume notice', () => {
      const workspace = phone.getPhoneWorkspace()!
      const alpha = 'D:\\Work\\Alpha'
      const beta = 'D:\\Work\\Beta'
      const chat = makeSession('alpha-chat', 'First', 'd:/work/alpha', '2026-01-01')
      useSessionStore.setState({ sessions: [chat, makeSession('beta-chat', 'Second', beta, '2026-01-02')] })
      workspace.saveNewDraft({ origin: alpha, workDir: beta, input: 'Alpha draft', attachments: [], team: false }, alpha)
      workspace.saveNewDraft({ origin: beta, workDir: beta, input: 'Beta draft', attachments: [], team: false }, beta)
      useUIStore.getState().startNewSessionDraft(beta)
      useTabStore.setState({ activeTabId: chat.id })
      render(<Sidebar />)

      fireEvent.click(screen.getByRole('button', { name: 'New Session' }))
      expect(workspace.newDraft?.input).toBe('Alpha draft')
      fireEvent.click(screen.getByRole('button', { name: 'New session in Beta' }))
      expect(workspace.newDraft?.input).toBe('Beta draft')
      fireEvent.click(screen.getByRole('button', { name: 'New session in alpha' }))
      expect(workspace.newDraft?.input).toBe('Alpha draft')
      expect(useUIStore.getState().newSessionDraft).toMatchObject({ origin: alpha, workDir: beta })
      expect(addToast).not.toHaveBeenCalled()
    })

    it('keeps a blank origin separate from the local default project and its saved draft', () => {
      const workspace = phone.getPhoneWorkspace()!
      const root = '/workspace/alpha'
      workspace.projectRoot = root
      workspace.saveNewDraft({ origin: root, workDir: root, input: 'Root', attachments: [], team: false }, root)
      localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify([root]))
      render(<Sidebar />)
      fireEvent.click(screen.getByRole('button', { name: 'New project' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'New blank session' }))
      const draft = useUIStore.getState().newSessionDraft
      expect(draft).toMatchObject({ origin: '', workDir: root, hasContent: false })
      fireEvent.click(screen.getByRole('button', { name: 'New Session' }))
      expect(useUIStore.getState().newSessionDraft).toBe(draft)
      expect(workspace.getProjectDraft(root)?.input).toBe('Root')
      expect(screen.queryByTitle(session.title)).not.toBeInTheDocument()
      expect(addToast).not.toHaveBeenCalled()
    })

    it.each(['phone', 'lan', 'remote', 'disconnected', 'invalid session'])('offers the shared Git action only on a paired project (%s)', async target => {
      const workspace = phone.getPhoneWorkspace()!
      workspace.connected = target !== 'disconnected'
      workspace.remote = target === 'remote'
      if (target === 'phone') workspace.projectRoot = '/workspace/alpha'
      const id = target === 'invalid session' ? session.id : 'feded000-7777-4000-8000-456789abcdef'
      useSessionStore.setState({ sessions: [{ ...session, id }] })
      useTabStore.setState({ activeTabId: id })
      const query = vi.spyOn(reviewApi, 'getGitStatus').mockResolvedValue({ state: 'not_git_repo' })
      try {
        render(<Sidebar />)
        const button = screen.queryByRole('button', { name: 'workspace.review.git.query' })
        expect(query).not.toHaveBeenCalled()
        if (target !== 'lan' && target !== 'remote') {
          expect(button).toBeNull()
          return
        }
        expect(button).toHaveClass('min-h-11')
        fireEvent.click(button!)
        await waitFor(() => expect(query).toHaveBeenCalledExactlyOnceWith(id, undefined, { signal: expect.any(AbortSignal) }))
        expect(await screen.findByText('workspace.review.notGitRepo')).toBeVisible()
      } finally {
        query.mockRestore()
      }
    })

    it('keeps project preferences local and offers only actions supported by the workspace bridge', () => {
      useTabStore.setState({ activeTabId: session.id })
      render(<Sidebar />)
      expect(screen.queryByRole('button', { name: 'workspace.review.git.query' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
      expect(openTargetStoreMock.ensureTargets).not.toHaveBeenCalled()
      expect(screen.queryByRole('menuitem', { name: 'Open in Finder' })).not.toBeInTheDocument()
      expect(screen.queryByRole('menuitem', { name: 'Edit project' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('menuitem', { name: 'Pin Project' }))
      expect(JSON.parse(localStorage.getItem(PROJECT_PINNED_STORAGE_KEY)!)).toEqual(['/workspace/alpha'])
      expect(desktopUiPreferencesApiMock.updateSidebarPreferences).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'New project' }))
      expect(screen.queryByRole('menuitem', { name: 'Use existing folder' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('menuitem', { name: 'New blank session' }))
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    })

    function projectAction(project: string, action: string) {
      fireEvent.click(screen.getByRole('button', { name: 'Project actions for ' + project }))
      fireEvent.click(screen.getByRole('menuitem', { name: action }))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    }

    describe('device project names', () => {
      const key = 'agentmates-sidebar-project-display-names'
      const memory = window.localStorage
      const schemaKey = 'agentmates.persistence.schemaVersion'

      async function openDevice(preferences: Record<string, string> = {}, projectRoot?: string) {
        const writes: WorkspaceRequest[] = []
        const postMessage = vi.fn((raw: string) => {
          const message: WorkspaceRequest = JSON.parse(raw)
          if (message.type === 'preference') writes.push(message)
        })
        const workspace = new phone.PhoneWorkspace({ postMessage })
        vi.mocked(phone.getPhoneWorkspace).mockReturnValue(workspace)
        const ready = workspace.start()
        window.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ type: 'welcome', name: 'Device', preferences, projectRoot }),
        }))
        await ready
        vi.stubGlobal('localStorage', workspace.preferenceStorage(memory))
        return { postMessage, writes }
      }

      function editName(title: string, group?: HTMLElement) {
        const scope = group ? within(group) : screen
        fireEvent.click(scope.getByRole('button', { name: 'Project actions for ' + title }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
        return screen.getByRole('textbox', { name: 'Project name' })
      }

      afterEach(() => {
        window.dispatchEvent(new Event('pagehide'))
        vi.unstubAllGlobals()
        memory.removeItem(key)
        memory.removeItem(schemaKey)
      })

      it('renames just the selected local project, restores it on reopen and resets to its folder name', async () => {
        const other = makeSession('other', 'Second', '/workspace/alpha/alpha', '2026-01-02')
        useSessionStore.setState({ sessions: [session, other] })
        const old = { [PROJECT_PINNED_STORAGE_KEY]: JSON.stringify(['/workspace/alpha']) }
        const { writes } = await openDevice(old, '/workspace/alpha')
        const view = render(<Sidebar />)
        const field = editName('alpha', screen.getByTestId('sidebar-project-group-workspace-alpha'))
        expect(field).toHaveValue('alpha')
        expect(field).toHaveClass('h-11')
        expect(field).toHaveAccessibleDescription('This project path is fixed and cannot be changed here.')
        expect(within(screen.getByRole('dialog')).getByText('/workspace/alpha')).toBeVisible()
        fireEvent.change(field, { target: { value: '  Summer   项目  ' } })
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(screen.getByRole('button', { name: 'Collapse Summer 项目' })).toHaveAttribute('title', '/workspace/alpha')
        expect(screen.getByRole('button', { name: 'Collapse alpha' })).toHaveAttribute('title', '/workspace/alpha/alpha')
        fireEvent.click(screen.getByRole('button', { name: 'New session in Summer 项目' }))
        expect(useUIStore.getState().newSessionDraft).toMatchObject({ origin: '/workspace/alpha', workDir: '/workspace/alpha' })
        expect(writes).toEqual([{ type: 'preference', key, value: expect.any(String) }])
        const saved = memory.getItem(key)
        if (!saved) throw new Error('Missing device project names')
        expect(writes[0]).toMatchObject({ value: saved })
        expect(memory.getItem(PROJECT_PINNED_STORAGE_KEY)).toBe(old[PROJECT_PINNED_STORAGE_KEY])
        view.unmount()
        window.dispatchEvent(new Event('pagehide'))
        memory.removeItem(key)
        const reopened = await openDevice({ ...old, [key]: saved }, '/workspace/alpha')
        render(<Sidebar />)
        expect(editName('Summer 项目')).toHaveValue('Summer 项目')
        fireEvent.click(screen.getByRole('button', { name: 'Restore folder name' }))
        expect(screen.getAllByRole('button', { name: 'Collapse alpha' })).toHaveLength(2)
        expect(reopened.writes).toHaveLength(1)
        expect(JSON.parse(memory.getItem(key) ?? '{}')).toEqual({ version: 1, names: {} })
        expect(desktopUiPreferencesApiMock.getProjectDirectories).not.toHaveBeenCalled()
        expect(desktopUiPreferencesApiMock.updateProjectDirectories).not.toHaveBeenCalled()
        expect(desktopUiPreferencesApiMock.updateProjectDisplayName).not.toHaveBeenCalled()
        expect(desktopUiPreferencesApiMock.updateSidebarPreferences).not.toHaveBeenCalled()
        expect(createSession).not.toHaveBeenCalled()
      })

      it.each([
        ['D:\\Work\\alpha', 'd:/work/ALPHA/'],
        ['\\\\Server\\Share\\alpha', '//server/share/ALPHA/'],
      ])('resolves a paired alias for %s across path spellings, hiding and archiving', async (root, alias) => {
        const alpha = makeSession('alpha', 'Paired', root, '2026-01-01')
        useSessionStore.setState({ sessions: [alpha] })
        const { writes } = await openDevice()
        render(<Sidebar />)
        fireEvent.change(editName('alpha'), { target: { value: 'Review' } })
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        const renamed = makeSession('alpha', 'Paired', alias, '2026-01-01')
        act(() => useSessionStore.setState({ sessions: [renamed] }))
        projectAction('Review', 'Hide from Sidebar')
        expect(screen.queryByRole('button', { name: 'Collapse Review' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Restore hidden projects (1)' }))
        expect(screen.getByRole('button', { name: 'Collapse Review' })).toHaveAttribute('data-project-key', alias)
        fireEvent.change(editName('Review'), { target: { value: 'Stale edit' } })
        act(() => useSessionStore.setState({ sessions: [], projectArchivedTotals: { [root]: 1 } }))
        expect(screen.queryByRole('dialog')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Project actions for Review' }))
        expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull()
        fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.archivedSessions' }))
        await waitFor(() => expect(sessionsApiMock.listProjectHistory).toHaveBeenCalledWith(
          expect.objectContaining({ projectRoot: root, archived: true }), expect.anything(),
        ))
        expect(within(screen.getByTestId('sidebar-archive-view')).getByText('Archived in Review')).toBeVisible()
        expect(writes.filter(message => message.type === 'preference' && message.key === key)).toHaveLength(1)
      })

      it('keeps POSIX case, unknown fields and unloaded names across edits and task view', async () => {
        const upper = makeSession('upper', 'Second', '/workspace/Alpha', '2026-01-02')
        useSessionStore.setState({ sessions: [session, upper] })
        const original = { version: 1, names: { '/workspace/Alpha': 'Upper', '/other': 'Unloaded' }, extra: 17 }
        await openDevice({ [key]: JSON.stringify(original) })
        render(<Sidebar />)
        const input = editName('alpha')
        fireEvent.change(input, { target: { value: 'Lower' } })
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(JSON.parse(memory.getItem(key) ?? '{}')).toEqual({
          ...original, names: { ...original.names, '/workspace/alpha': 'Lower' },
        })
        fireEvent.click(screen.getByRole('button', { name: 'Task view' }))
        expect(screen.getByText('Upper')).toBeVisible()
        expect(screen.getByText('Lower')).toBeVisible()
      })

      it('keeps a failed bridge write editable and retries the same name exactly once', async () => {
        const { postMessage, writes } = await openDevice()
        render(<Sidebar />)
        const field = editName('alpha')
        fireEvent.change(field, { target: { value: 'Retry' } })
        postMessage.mockImplementationOnce(() => { throw new Error('Port unavailable') })
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        expect(screen.getByText('Could not save the project changes.')).toBeVisible()
        expect(field).toHaveValue('Retry')
        expect(memory.getItem(key)).toBeNull()
        expect(writes).toEqual([])
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        expect(screen.getByRole('button', { name: 'Collapse Retry' })).toBeVisible()
        expect(writes).toHaveLength(1)
      })

      it.each([
        '{',
        JSON.stringify({ version: 2, names: { '/workspace/alpha': 'Future' } }),
        JSON.stringify({ version: 1, names: { '/unloaded': 42 } }),
      ])('preserves an unreadable or newer device preference %s', async raw => {
        const { writes } = await openDevice({ [key]: raw })
        render(<Sidebar />)
        fireEvent.change(editName('alpha'), { target: { value: 'New name' } })
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        expect(screen.getByText('Could not save the project changes.')).toBeVisible()
        expect(memory.getItem(key)).toBe(raw)
        expect(writes).toEqual([])
      })

      it('checks the persistence version again before restoring and keeps the original alias', async () => {
        const raw = JSON.stringify({ version: 1, names: { '/workspace/alpha': 'Original' } })
        const { writes } = await openDevice({ [key]: raw })
        render(<Sidebar />)
        editName('Original')
        memory.setItem(schemaKey, '9999')
        fireEvent.click(screen.getByRole('button', { name: 'Restore folder name' }))
        expect(screen.getByText('Could not save the project changes.')).toBeVisible()
        expect(memory.getItem(key)).toBe(raw)
        expect(writes).toEqual([])
      })

      it('keeps the same path separate across the desktop and two devices with the same name', async () => {
        hydrateProjectDisplayNames({ '/workspace/alpha': 'Desktop' }, captureProjectDisplayNameHydrationRevision())
        const raw = JSON.stringify({ version: 1, names: { '/workspace/alpha': 'First phone' } })
        const first = await openDevice({ [key]: raw })
        const { rerender } = render(<Sidebar />)
        expect(editName('First phone')).toHaveValue('First phone')
        window.dispatchEvent(new Event('pagehide'))
        memory.removeItem(key)
        const second = await openDevice()
        rerender(<Sidebar />)
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(editName('alpha')).toHaveValue('alpha')
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        vi.mocked(phone.getPhoneWorkspace).mockReturnValue(null)
        rerender(<Sidebar />)
        expect(screen.getByRole('button', { name: 'Collapse Desktop' })).toBeVisible()
        expect(first.writes).toEqual([])
        expect(second.writes).toEqual([])
      })

      it('ignores a late desktop preference result while editing the device project', async () => {
        const { writes } = await openDevice()
        const request = createDeferred<DesktopUiPreferencesResponse>()
        render(<Sidebar desktopUiPreferencesRequest={request.promise} />)
        const input = editName('alpha')
        const desktop = makeDesktopUiPreferencesResponse()
        desktop.preferences.sidebar.hiddenProjects = ['/workspace/alpha']
        desktop.preferences.sidebar.pinnedSessions = ['foreign-session']
        await act(async () => request.resolve(desktop))
        expect(input).toBeVisible()
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        expect(screen.getByRole('button', { name: 'Collapse alpha' })).toBeVisible()
        expect(sessionsApiMock.getSummary).not.toHaveBeenCalled()
        expect(writes).toEqual([])
      })

      it('checks hidden roots with the device path comparison before saving', async () => {
        const { writes } = await openDevice()
        useSessionStore.setState({ sessions: [makeSession('win', 'Windows', 'D:\\Work\\alpha', '2026-01-02')] })
        render(<Sidebar />)
        fireEvent.change(editName('alpha'), { target: { value: 'Stale edit' } })
        memory.setItem(PROJECT_HIDDEN_STORAGE_KEY, '["d:/work/ALPHA/"]')
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(writes).toEqual([])
      })

      it('rejects invalid names and does not save on composition, Escape or cancel', async () => {
        const { writes } = await openDevice()
        render(<Sidebar />)
        const input = editName('alpha')
        const save = screen.getByRole('button', { name: 'Save' })
        fireEvent.change(input, { target: { value: '   ' } })
        expect(save).toBeDisabled()
        expect(screen.getByText('A project name is required.')).toBeVisible()
        fireEvent.change(input, { target: { value: 'x'.repeat(81) } })
        expect(save).toBeDisabled()
        expect(screen.getByText('Project names can be at most 80 characters.')).toBeVisible()
        fireEvent.change(input, { target: { value: '项目' } })
        fireEvent.compositionStart(input)
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyDown(input, { key: 'Escape' })
        expect(input).toBeVisible()
        fireEvent.compositionEnd(input)
        fireEvent.keyDown(input, { key: 'Escape' })
        expect(screen.queryByRole('dialog')).toBeNull()
        fireEvent.change(editName('alpha'), { target: { value: 'Canceled' } })
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(writes).toEqual([])
      })

      it.each(['disconnect', 'replace', 'archive and restore', 'close drawer'])('retires editing on %s', async event => {
        const { writes } = await openDevice()
        const { rerender } = render(<Sidebar />)
        fireEvent.change(editName('alpha'), { target: { value: 'Retired' } })
        const save = screen.getByRole('button', { name: 'Save' })
        act(() => {
          if (event === 'disconnect') endConnection()
          if (event === 'replace') vi.mocked(phone.getPhoneWorkspace).mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
          if (event === 'archive and restore') {
            useSessionStore.setState({ sessions: [{ ...session, archived: true }] })
            useSessionStore.setState({ sessions: [session] })
          }
          if (event === 'close drawer') useUIStore.setState({ sidebarOpen: false })
          fireEvent.click(save)
        })
        rerender(<Sidebar />)
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(writes).toEqual([])
        expect(memory.getItem(key)).toBeNull()
      })
    })

    it('persists touch project actions through the six device preferences and restores them on reopen', async () => {
      const preferences: Record<string, string> = {}
      const workspace = new phone.PhoneWorkspace({ postMessage: raw => {
        const message = JSON.parse(raw)
        if (message.type === 'preference') preferences[message.key] = message.value
      } })
      vi.mocked(phone.getPhoneWorkspace).mockReturnValue(workspace)
      const memory = window.localStorage
      vi.stubGlobal('localStorage', workspace.preferenceStorage(memory))
      try {
        const beta = makeSession('beta', 'Second', '/workspace/beta', '2026-01-02')
        const gamma = makeSession('gamma', 'Third', '/workspace/gamma', '2026-01-03')
        useSessionStore.setState({ sessions: [{ ...session, modifiedAt: '2026-01-04' }, beta, gamma] })
        const onNavigate = vi.fn()
        const view = render(<Sidebar onNavigate={onNavigate} />)
        expect(projectGroupNames()).toEqual(['alpha', 'gamma', 'beta'])
        fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Sort condition' }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Created time' }))
        expect(projectGroupNames()).toEqual(['gamma', 'beta', 'alpha'])
        projectAction('beta', 'Hide from Sidebar')
        projectAction('alpha', 'Move project up')
        expect(projectGroupNames()).toEqual(['alpha', 'gamma'])
        fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Restore hidden projects (1)' }))
        projectAction('beta', 'Pin Project')
        fireEvent.click(screen.getByRole('button', { name: 'Collapse alpha' }))
        projectAction('gamma', 'Hide from Sidebar')
        expect(projectGroupNames()).toEqual(['beta', 'alpha'])
        expect(onNavigate).not.toHaveBeenCalled()
        expect(preferences).toMatchObject({
          [PROJECT_ORDER_STORAGE_KEY]: JSON.stringify(['/workspace/alpha', '/workspace/gamma', '/workspace/beta']),
          [PROJECT_PINNED_STORAGE_KEY]: JSON.stringify(['/workspace/beta']),
          [PROJECT_COLLAPSED_STORAGE_KEY]: JSON.stringify(['/workspace/alpha']),
          [PROJECT_HIDDEN_STORAGE_KEY]: JSON.stringify(['/workspace/gamma']),
          [PROJECT_ORGANIZATION_STORAGE_KEY]: 'recentProject',
          [PROJECT_SORT_STORAGE_KEY]: 'createdAt',
        })

        view.unmount()
        for (const key of Object.keys(preferences)) memory.removeItem(key)
        const reopened = new phone.PhoneWorkspace({ postMessage: vi.fn() })
        vi.mocked(phone.getPhoneWorkspace).mockReturnValue(reopened)
        const ready = reopened.start()
        window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'welcome', name: 'PC', preferences }) }))
        await ready
        vi.stubGlobal('localStorage', reopened.preferenceStorage(memory))
        render(<Sidebar />)
        expect(projectGroupNames()).toEqual(['beta', 'alpha'])
        expect(screen.getByRole('button', { name: 'Expand alpha' })).toHaveClass('h-11')
        expect(screen.queryByTitle(session.title)).not.toBeInTheDocument()
        projectAction('beta', 'Unpin Project')
        expect(projectGroupNames()).toEqual(['alpha', 'beta'])
        expect(desktopUiPreferencesApiMock.updateSidebarPreferences).not.toHaveBeenCalled()
        expect(openTargetStoreMock.ensureTargets).not.toHaveBeenCalled()
      } finally {
        window.dispatchEvent(new Event('pagehide'))
        vi.unstubAllGlobals()
      }
    })

    it('identifies a same-named project in the touch menu and preserves unloaded entries when reordering', () => {
      const other = makeSession('other', 'Second', '/other/alpha', '2026-01-02')
      useSessionStore.setState({ sessions: [session, other] })
      localStorage.setItem(PROJECT_ORDER_STORAGE_KEY, JSON.stringify(['/unloaded', session.projectRoot, other.projectRoot]))
      render(<Sidebar />)
      const group = screen.getByTestId('sidebar-project-group-other-alpha')
      fireEvent.click(within(group).getByRole('button', { name: 'Project actions for alpha' }))
      expect(screen.getByRole('dialog')).toHaveAccessibleName(/\/other\/alpha/)
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move project up' }))
      expect(screen.getAllByTestId(/^sidebar-project-group-/)[0]).toBe(group)
      expect(JSON.parse(localStorage.getItem(PROJECT_ORDER_STORAGE_KEY)!)).toEqual([
        '/unloaded', other.projectRoot, session.projectRoot,
      ])
    })

    it('moves only within the visible pin group and omits ineffective moves in name order', () => {
      localStorage.setItem(PROJECT_PINNED_STORAGE_KEY, JSON.stringify(['/workspace/alpha', '/workspace/gamma']))
      useSessionStore.setState({ sessions: [
        session,
        makeSession('beta', 'Second', '/workspace/beta', '2026-01-02'),
        makeSession('gamma', 'Third', '/workspace/gamma', '2026-01-03'),
        makeSession('delta', 'Fourth', '/workspace/delta', '2026-01-04'),
      ] })
      render(<Sidebar />)
      fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Organize sidebar' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'By project' }))
      expect(localStorage.getItem(PROJECT_ORGANIZATION_STORAGE_KEY)).toBe('project')
      fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
      expect(screen.queryByRole('menuitem', { name: 'Move project up' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move project down' }))
      expect(JSON.parse(localStorage.getItem(PROJECT_PINNED_STORAGE_KEY)!)).toEqual(['/workspace/gamma', '/workspace/alpha'])
      expect(projectGroupNames().slice(0, 3)).toEqual(['gamma', 'alpha', 'beta'])
      fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
      expect(screen.queryByRole('menuitem', { name: 'Move project down' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move project up' }))
      fireEvent.click(screen.getByRole('button', { name: 'Project actions for beta' }))
      expect(screen.queryByRole('menuitem', { name: /Move project/ })).not.toBeInTheDocument()
      expect(desktopUiPreferencesApiMock.updateSidebarPreferences).not.toHaveBeenCalled()
    })

    it.each([
      ['D:\\Work\\alpha', 'd:/work/ALPHA/'],
      ['\\\\Server\\Share\\alpha', '//server/share/ALPHA/'],
    ])('matches saved device preferences for %s and keeps original project paths for new actions', (root, alias) => {
      const beta = makeSession('beta', 'Second', '/workspace/beta', '2026-01-02')
      const alpha = makeSession('alpha', 'First', root, '2026-01-01')
      const other = makeSession('other', 'Another alpha', '/workspace/Alpha', '2026-01-03')
      useSessionStore.setState({ sessions: [alpha, beta, other, session] })
      localStorage.setItem(PROJECT_PINNED_STORAGE_KEY, JSON.stringify([alias]))
      localStorage.setItem(PROJECT_COLLAPSED_STORAGE_KEY, JSON.stringify([alias]))
      localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify(['/workspace/alpha']))
      localStorage.setItem(PROJECT_ORDER_STORAGE_KEY, JSON.stringify([beta.projectRoot, alias]))
      render(<Sidebar />)

      expect(screen.getAllByTestId(/^sidebar-project-group-/)).toHaveLength(3)
      expect(screen.getByTitle(other.title)).toBeInTheDocument()
      expect(screen.queryByTitle(session.title)).not.toBeInTheDocument()
      expect(screen.getAllByTestId(/^sidebar-project-group-/)[0]).toContainElement(screen.getByRole('button', { name: 'Expand alpha' }))
      fireEvent.click(screen.getByRole('button', { name: 'Expand alpha' }))
      expect(screen.getByTitle(alpha.title)).toBeInTheDocument()
      expect(JSON.parse(localStorage.getItem(PROJECT_COLLAPSED_STORAGE_KEY)!)).toEqual([])
      projectAction('alpha', 'Unpin Project')
      expect(JSON.parse(localStorage.getItem(PROJECT_PINNED_STORAGE_KEY)!)).toEqual([])
      expect(screen.getAllByTestId(/^sidebar-project-group-/)[1]).toContainElement(screen.getByTitle(alpha.title))
      projectAction('alpha', 'Pin Project')
      expect(JSON.parse(localStorage.getItem(PROJECT_PINNED_STORAGE_KEY)!)).toEqual([root])
    })

    it('hides every spelling of a paired project in task view and restores only the draft origin', () => {
      const root = 'D:\\Work\\Alpha'
      const first = makeSession('first', 'First spelling', root, '2026-01-01')
      const second = makeSession('second', 'Second spelling', 'd:/work/alpha', '2026-01-02')
      useSessionStore.setState({ sessions: [first, second, session] })
      useTabStore.setState({ activeTabId: first.id })
      localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify(['D:\\', 'd:/work/alpha']))
      render(<Sidebar />)
      fireEvent.click(screen.getByRole('button', { name: 'Task view' }))
      expect(screen.queryByTitle(first.title)).not.toBeInTheDocument()
      expect(screen.queryByTitle(second.title)).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'New Session' }))
      expect(screen.getByTitle(first.title)).toBeInTheDocument()
      expect(screen.getByTitle(second.title)).toBeInTheDocument()
      expect(JSON.parse(localStorage.getItem(PROJECT_HIDDEN_STORAGE_KEY)!)).toEqual(['D:\\'])
      expect(useUIStore.getState().newSessionDraft?.origin).toBe(root)
    })

    it.each(['project', 'task'])('opens the existing %s row actions separately from a long session title', (view) => {
      const onNavigate = vi.fn()
      render(<Sidebar onNavigate={onNavigate} />)
      if (view === 'task') fireEvent.click(screen.getByRole('button', { name: 'Task view' }))
      const row = screen.getByTitle(session.title)
      const action = screen.getByRole('button', { name: 'More actions for ' + session.title })
      expect(row).toHaveClass('min-w-0')
      expect(within(row).getByText(session.title)).toHaveClass('truncate')
      expect(row).not.toContainElement(action)
      fireEvent.click(action)
      expect(screen.getByRole('dialog', { name: session.title })).toBeInTheDocument()
      expect(screen.queryByRole('menuitem', { name: 'sidebar.pinSession' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
      expect(screen.getByRole('textbox')).toHaveValue(session.title)
      expect(onNavigate).not.toHaveBeenCalled()
      expect(connectToSession).not.toHaveBeenCalled()
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
      fireEvent.click(screen.getByTitle(session.title))
      expect(connectToSession).toHaveBeenCalledWith(session.id)
      expect(onNavigate).toHaveBeenCalledOnce()
    })

    it('keeps batch selection separate from row actions and supports batch archive', async () => {
      setSessionsArchived.mockResolvedValueOnce({ successes: [session.id], failures: [] })
      render(<Sidebar />)
      fireEvent.click(screen.getByRole('button', { name: 'Batch manage' }))
      // The batch toolbar and fixed desktop dock used to cover the list on a short screen.
      expect(screen.getByRole('complementary')).toHaveClass('overflow-y-auto')
      expect(screen.getByTestId('sidebar-session-scroll-area')).toHaveClass('shrink-0')
      expect(screen.getByTestId('sidebar-session-scroll-area')).not.toHaveClass('scroll-pb-[60px]')
      expect(screen.getByTestId('sidebar-settings-dock')).toHaveClass('sticky')
      expect(screen.queryByRole('button', { name: /More actions for/ })).not.toBeInTheDocument()
      fireEvent.click(screen.getByTitle(session.title))
      expect(screen.getByTitle(session.title)).toHaveAttribute('aria-pressed', 'true')
      expect(screen.queryByRole('button', { name: 'Delete selected (1)' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'sidebar.batchArchiveSelected' }))
      await waitFor(() => expect(setSessionsArchived).toHaveBeenCalledWith([session.id], true))
      expect(connectToSession).not.toHaveBeenCalled()
    })

    it('closes the drawer when the current archived session is selected again', async () => {
      sessionsApiMock.listProjectHistory.mockResolvedValueOnce({ sessions: [{ ...session, archived: true }], nextCursor: null })
      useTabStore.setState({ activeTabId: session.id })
      const onNavigate = vi.fn()
      render(<Sidebar onNavigate={onNavigate} />)
      fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.archivedSessions' }))
      fireEvent.click(await screen.findByTitle(session.title))
      expect(onNavigate).toHaveBeenCalledOnce()
      expect(connectToSession).toHaveBeenCalledWith(session.id)
      expect(setSessionArchived).not.toHaveBeenCalled()
    })

    it('restores an archived session without hover or opening its transcript', async () => {
      sessionsApiMock.listProjectHistory.mockResolvedValueOnce({ sessions: [{ ...session, archived: true }], nextCursor: null })
      render(<Sidebar />)
      fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.archivedSessions' }))
      const restore = await screen.findByRole('button', { name: 'Restore session: ' + session.title })
      expect(restore.parentElement).not.toHaveClass('pointer-events-none')
      fireEvent.click(restore)
      await waitFor(() => expect(setSessionArchived).toHaveBeenCalledWith(session.id, false))
      expect(connectToSession).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'sidebar.archiveBack' }))
      expect(screen.getByTitle(session.title)).toBeInTheDocument()
    })

    it('uses the full navigation rows for touch while Ctrl+N and Ctrl+K still work', () => {
      renderHook(useKeyboardShortcuts)
      const { container } = render(<Sidebar />)
      expect(container.querySelector('kbd')).toBeNull()
      for (const name of ['New Session', 'Search chats', 'Settings']) {
        expect(screen.getByRole('button', { name })).toHaveClass('h-11')
      }
      fireEvent.keyDown(document, { key: 'n', ctrlKey: true })
      expect(useUIStore.getState().newSessionDraft).not.toBeNull()
      fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
      expect(useUIStore.getState().activeModal).toBe('globalSearch')
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(useUIStore.getState().activeModal).toBeNull()
    })

    it('returns through the submenu, menu and drawer one at a time with the draft intact', async () => {
      useUIStore.getState().startNewSessionDraft('/workspace/unsent')
      const revision = useUIStore.getState().newSessionDraft!.revision
      useUIStore.getState().setNewSessionDraftContent(revision, true)
      renderHook(() => {
        const open = useUIStore(state => state.sidebarOpen)
        usePhoneWorkspaceBack(phone.getPhoneWorkspace(), undefined, open, () => useUIStore.getState().setSidebarOpen(false))
      })
      const back = () => act(async () => {
        const popped = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }))
        window.history.back()
        await popped
      })
      render(<Sidebar />)
      fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Sort condition' }))
      expect(screen.getByRole('menuitem', { name: 'Created time' })).toBeInTheDocument()
      await back()
      expect(screen.queryByRole('menuitem', { name: 'Created time' })).not.toBeInTheDocument()
      expect(screen.getByRole('menuitem', { name: 'Sort condition' })).toBeInTheDocument()
      await back()
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(useUIStore.getState().sidebarOpen).toBe(true)
      await back()
      expect(useUIStore.getState().sidebarOpen).toBe(false)
      act(() => useUIStore.getState().setSidebarOpen(true))
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(useUIStore.getState().newSessionDraft).toEqual({
        revision, origin: '/workspace/unsent', workDir: '/workspace/unsent', hasContent: true,
      })
      await back()
    })

    it('keeps context clicks and Escape, and clears an open project menu when the drawer closes', () => {
      render(<Sidebar />)
      fireEvent.contextMenu(screen.getByTitle(session.title))
      expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
      act(() => useUIStore.getState().setSidebarOpen(false))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      act(() => useUIStore.getState().setSidebarOpen(true))
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(connectToSession).not.toHaveBeenCalled()
    })
  })

  it('keeps project row actions hidden until project hover or focus', () => {
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString()),
      ],
    })

    render(<Sidebar />)

    const actionButton = screen.getByRole('button', { name: 'Project actions for alpha' })
    expect(screen.getByRole('button', { name: 'New Session' }).querySelector('kbd')).toHaveTextContent(/N$/)
    expect(screen.getByRole('button', { name: 'Search chats' }).querySelector('kbd')).toHaveTextContent(/K$/)
    expect(screen.getByRole('button', { name: 'New Session' })).toHaveClass('workbench-key')
    expect(screen.getByRole('button', { name: 'Search chats' })).toHaveClass('shadow-[var(--shadow-control-inset)]')
    expect(screen.queryByRole('button', { name: /More actions for/ })).not.toBeInTheDocument()
    expect(actionButton.parentElement).toHaveClass('opacity-0')
    expect(actionButton.parentElement).toHaveClass('group-hover/project:opacity-100')
    expect(actionButton.parentElement).toHaveClass('group-focus-within/project:opacity-100')
  })

  it('shows the project action menu with pin and Finder actions', async () => {
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', now),
      ],
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))

    expect(screen.getByRole('menuitem', { name: 'Edit project' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Pin Project' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Open in Finder' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Hide from Sidebar' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Create Permanent Worktree' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Rename Project' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Archive Conversations' })).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open in Finder' }))
    })

    expect(openTargetStoreMock.ensureTargets).toHaveBeenCalledTimes(2)
    expect(openTargetStoreMock.openTarget).toHaveBeenCalledWith('finder', '/workspace/alpha')
  })

  function renderFileManagerCommand() {
    useSessionStore.setState({
      sessions: [makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', '2026-01-01')],
    })
    render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
    return screen.getByRole('menuitem', { name: 'Open in Finder' })
  }

  it.each(['same', 'changed', 'reconnected'])('binds file-manager discovery to the project menu connection (%s)', async connection => {
    const discovery = createDeferred<void>()
    openTargetStoreMock.ensureTargets.mockReturnValue(discovery.promise)
    fireEvent.click(renderFileManagerCommand())
    expect(openTargetStoreMock.ensureTargets).toHaveBeenCalledTimes(2)
    expect(openTargetStoreMock.openTarget).not.toHaveBeenCalled()

    await act(async () => {
      if (connection !== 'same') endConnection()
      if (connection === 'reconnected') endConnection()
      openTargetStoreMock.targets = [{
        id: 'explorer', kind: 'file_manager', label: 'Explorer', platform: 'win32',
      }]
      discovery.resolve()
    })
    if (connection === 'same') {
      expect(openTargetStoreMock.openTarget).toHaveBeenCalledExactlyOnceWith('explorer', '/workspace/alpha')
    } else {
      expect(openTargetStoreMock.openTarget).not.toHaveBeenCalled()
    }
    expect(addToast).not.toHaveBeenCalled()
  })

  it('ignores a file-manager click from a retired project menu before the next render', async () => {
    const command = renderFileManagerCommand()
    await act(async () => {
      endConnection()
      fireEvent.click(command)
    })
    expect(openTargetStoreMock.ensureTargets).toHaveBeenCalledOnce()
    expect(openTargetStoreMock.openTarget).not.toHaveBeenCalled()
    expect(addToast).not.toHaveBeenCalled()
  })

  it.each(['same', 'changed'])('reports a file-manager error only on its original connection (%s)', async connection => {
    const opening = createDeferred<void>()
    openTargetStoreMock.openTarget.mockReturnValueOnce(opening.promise)
    const command = renderFileManagerCommand()
    await act(async () => { fireEvent.click(command) })
    expect(openTargetStoreMock.openTarget).toHaveBeenCalledExactlyOnceWith('finder', '/workspace/alpha')
    await act(async () => {
      if (connection === 'changed') endConnection()
      opening.reject(new Error('Finder unavailable'))
    })
    if (connection === 'same') {
      expect(addToast).toHaveBeenCalledExactlyOnceWith({ type: 'error', message: 'Finder unavailable' })
    } else {
      expect(addToast).not.toHaveBeenCalled()
    }
  })

  it.each([
    ['win32', 'explorer', 'Open in File Explorer'],
    ['linux', 'file-manager', 'Open in File Manager'],
  ])('uses the %s file-manager name in project actions', (platform, targetId, actionName) => {
    openTargetStoreMock.platform = platform
    openTargetStoreMock.targets = [{
      id: targetId,
      kind: 'file_manager',
      label: actionName,
      platform,
    }]
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString()),
      ],
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))

    expect(screen.getByRole('menuitem', { name: actionName })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Open in Finder' })).not.toBeInTheDocument()
  })

  it('keeps restored pins separate from live session data and aborts old reads after changing hosts', async () => {
    const loaded = makeSession('loaded', 'Newer', '/a', '2026-02-01')
    const waiting = createDeferred<SessionListItem>()
    sessionsApiMock.getSummary.mockReturnValueOnce(waiting.promise)
    useSessionStore.setState({ sessions: [loaded] })
    const response = makeDesktopUiPreferencesResponse()
    response.preferences.sidebar.pinnedSessions = ['loaded', 'older']
    const preferences = Promise.resolve(response)
    const { result } = renderHook(() => useSessionPins(preferences))
    await waitFor(() => expect(result.current.ids).toEqual(['loaded', 'older']))
    expect(sessionsApiMock.getSummary).toHaveBeenCalledWith('older', { signal: expect.any(AbortSignal) })
    const { signal } = sessionsApiMock.getSummary.mock.calls.at(-1)![1]
    act(() => endConnection())
    expect(signal.aborted).toBe(true)
    expect(result.current.ids).toEqual([])
    await act(async () => waiting.resolve(makeSession('older', 'Stale', '/a', '2026-01-01')))
    expect(useSessionStore.getState().sessions).toEqual([loaded])
    expect(useSessionStore.getState().historicalSessionIds).toEqual(new Set())
  })

  it('rolls back a failed pin and clears persisted pins only for confirmed deletions', async () => {
    useSessionStore.setState({ sessions: [makeSession('a', 'A', '/a', '2026-01-01')] })
    const { result } = renderHook(() => useSessionPins(null))
    sessionsApiMock.pinSession.mockRejectedValueOnce(new Error('denied'))
    await act(async () => result.current.toggle('a'))
    expect(result.current.ids).toEqual([])
    expect(result.current.saving).toBe(false)
    sessionsApiMock.pinSession.mockResolvedValueOnce({ pinnedSessions: ['a'] })
    await act(async () => result.current.toggle('a'))
    expect(result.current.ids).toEqual(['a'])
    expect(useSessionStore.getState().historicalSessionIds.has('a')).toBe(false)
    sessionsApiMock.pinSession.mockResolvedValueOnce({ pinnedSessions: [] })
    await act(async () => result.current.forget(['b', 'a']))
    expect(result.current.ids).toEqual([])
    expect(sessionsApiMock.pinSession).toHaveBeenLastCalledWith('a', false)
    expect(sessionsApiMock.pinSession).not.toHaveBeenCalledWith('b', false)
  })

  it('downloads Markdown from the browser menu for a legacy ID without a save toast', async () => {
    const item = makeSession('abc', 'Browser plan', '/workspace/alpha', '2026-01-01')
    useSessionStore.setState({ sessions: [item] })
    sessionsApiMock.getFullHistory.mockResolvedValueOnce({ messages: [] })
    const downloads: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download)
    })
    try {
      render(<Sidebar />)
      fireEvent.contextMenu(screen.getByText(item.title))
      await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.exportMarkdown' })) })
      expect(downloads).toEqual(['Browser plan.md'])
      expect(addToast).not.toHaveBeenCalled()
    } finally {
      click.mockRestore()
    }
  })

  it('pins a session above projects without duplicating it and exports the original history', async () => {
    const item = makeSession('abc', 'Ready', '/workspace/alpha', '2026-01-01')
    useSessionStore.setState({ sessions: [item] })
    sessionsApiMock.pinSession.mockResolvedValueOnce({ pinnedSessions: ['abc'] })
    sessionsApiMock.getFullHistory.mockResolvedValueOnce({ messages: [], page: { historyComplete: false } })
    render(<Sidebar />)
    const menu = () => fireEvent.contextMenu(screen.getByRole('button', { name: /Ready/ }))
    menu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.pinSession' }))
    const pins = await screen.findByTestId('sidebar-task-group-pinned')
    expect(sessionsApiMock.pinSession).toHaveBeenCalledWith('abc', true)
    expect(within(pins).getByText('Ready')).toBeVisible()
    expect(screen.getAllByText('Ready')).toHaveLength(1)
    menu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'sidebar.exportMarkdown' }))
    await waitFor(() => expect(sessionsApiMock.getFullHistory).toHaveBeenCalledWith('abc', { signal: expect.any(AbortSignal) }))
    await waitFor(() => expect(addToast).toHaveBeenCalledWith({ type: 'error', message: 'sidebar.incompleteHistory' }))
  })

  it('keeps pins in newest-pin order while sessions change, including across sort changes', () => {
    const first = makeSession('a', 'A session', '/workspace/alpha', '2026-01-01')
    const second = makeSession('b', 'B session', '/workspace/beta', '2025-01-01')
    useSessionStore.setState({ sessions: [first, second] })
    render(<Sidebar />)
    for (const project of ['alpha', 'beta']) {
      fireEvent.click(screen.getByRole('button', { name: 'Project actions for ' + project }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Pin Project' }))
    }
    expect(projectGroupNames()).toEqual(['beta', 'alpha'])
    act(() => useSessionStore.setState({ sessions: [{ ...first, modifiedAt: '2026-03-01' }, second] }))
    expect(projectGroupNames()).toEqual(['beta', 'alpha'])
    expect(JSON.parse(localStorage.getItem(PROJECT_PINNED_STORAGE_KEY)!)).toEqual(['/workspace/beta', '/workspace/alpha'])
  })

  it('pins a project above the rest of the project list', async () => {
    const base = new Date('2026-05-15T10:00:00.000Z').getTime()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date(base).toISOString()),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', new Date(base - 20_000).toISOString()),
      ],
    })

    render(<Sidebar />)

    expect(projectGroupNames().slice(0, 2)).toEqual(['alpha', 'beta'])

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for beta' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin Project' }))

    await waitFor(() => {
      expect(projectGroupNames().slice(0, 2)).toEqual(['beta', 'alpha'])
    })
    expect(JSON.parse(window.localStorage.getItem(PROJECT_PINNED_STORAGE_KEY) ?? '[]')).toEqual(['/workspace/beta'])
  })

  it('removes a project from the sidebar without deleting its sessions', async () => {
    const base = new Date('2026-05-15T10:00:00.000Z').getTime()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date(base).toISOString()),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', new Date(base - 20_000).toISOString()),
      ],
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for beta' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Hide from Sidebar' }))

    await waitFor(() => {
      expect(screen.queryByText('beta')).not.toBeInTheDocument()
    })
    expect(screen.getByText('alpha')).toBeInTheDocument()
    expect(deleteSessions).not.toHaveBeenCalled()
    expect(deleteSession).not.toHaveBeenCalled()
    expect(JSON.parse(window.localStorage.getItem(PROJECT_HIDDEN_STORAGE_KEY) ?? '[]')).toEqual(['/workspace/beta'])
    expect(addToast).toHaveBeenCalledWith({
      type: 'info',
      message: 'beta was hidden from the sidebar. Existing sessions were not deleted.',
    })
  })

  it('keeps hidden projects out of the sidebar without the removed project filter', () => {
    window.localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify(['/workspace/beta']))
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', now),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', now),
      ],
    })

    render(<Sidebar />)

    expect(screen.getByText('alpha')).toBeInTheDocument()
    expect(screen.queryByText('beta')).not.toBeInTheDocument()
    expect(screen.queryByTestId('project-filter')).not.toBeInTheDocument()
  })

  it('restores hidden projects from the project header menu', async () => {
    window.localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify(['/workspace/beta']))
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', now),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', now),
      ],
    })

    render(<Sidebar />)

    expect(screen.getByText('alpha')).toBeInTheDocument()
    expect(screen.queryByText('beta')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restore hidden projects (1)' }))

    await waitFor(() => {
      expect(screen.getByText('beta')).toBeInTheDocument()
    })
    expect(JSON.parse(window.localStorage.getItem(PROJECT_HIDDEN_STORAGE_KEY) ?? '[]')).toEqual([])
    expect(desktopUiPreferencesApiMock.updateSidebarPreferences).toHaveBeenCalledWith({
      projectOrder: [],
      pinnedProjects: [],
      hiddenProjects: [],
      projectOrganization: 'recentProject',
      projectSortBy: 'updatedAt',
    })
  })

  it('restores a hidden project when a new session is created in that project', async () => {
    window.localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify(['/workspace/beta']))
    createSession.mockResolvedValue('beta-new')
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', now),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', now),
      ],
    })
    useTabStore.setState({
      tabs: [{ sessionId: 'beta-1', title: 'Beta Session', type: 'session', status: 'idle' }],
      activeTabId: 'beta-1',
    })

    render(<Sidebar />)

    expect(screen.queryByText('beta')).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'New Session' }))
    })

    await waitFor(() => {
      expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/workspace/beta')
      expect(screen.getByText('beta')).toBeInTheDocument()
    })
    expect(JSON.parse(window.localStorage.getItem(PROJECT_HIDDEN_STORAGE_KEY) ?? '[]')).toEqual([])
    expect(desktopUiPreferencesApiMock.updateSidebarPreferences).toHaveBeenCalledWith({
      projectOrder: [],
      pinnedProjects: [],
      hiddenProjects: [],
      projectOrganization: 'recentProject',
      projectSortBy: 'updatedAt',
    })
  })

  it('uses server sidebar preferences across browser and desktop storage contexts', async () => {
    const preferencesRequest = Promise.resolve(makeDesktopUiPreferencesResponse({
      sidebar: {
        projectOrder: ['/workspace/beta', '/workspace/alpha'],
        pinnedProjects: ['/workspace/beta'],
        hiddenProjects: ['/workspace/alpha'],
        projectOrganization: 'recentProject',
        projectSortBy: 'updatedAt',
      },
    }))
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', now),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', now),
      ],
    })

    const onPreferencesConsumed = vi.fn()
    render(
      <Sidebar
        desktopUiPreferencesRequest={preferencesRequest}
        onDesktopUiPreferencesConsumed={onPreferencesConsumed}
      />,
    )

    await waitFor(() => {
      expect(screen.queryByText('alpha')).not.toBeInTheDocument()
      expect(screen.getByText('beta')).toBeInTheDocument()
      expect(onPreferencesConsumed).toHaveBeenCalledWith(preferencesRequest)
    })
    expect(JSON.parse(window.localStorage.getItem(PROJECT_ORDER_STORAGE_KEY) ?? '[]')).toEqual([
      '/workspace/beta',
      '/workspace/alpha',
    ])
    expect(JSON.parse(window.localStorage.getItem(PROJECT_PINNED_STORAGE_KEY) ?? '[]')).toEqual(['/workspace/beta'])
    expect(JSON.parse(window.localStorage.getItem(PROJECT_HIDDEN_STORAGE_KEY) ?? '[]')).toEqual(['/workspace/alpha'])
  })

  it('invalidates stale bootstrap preferences before a sidebar remount', async () => {
    const preferencesResponse = createDeferred<DesktopUiPreferencesResponse>()
    useSessionStore.setState({
      sessions: [makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString())],
    })

    render(<SidebarRemountHarness request={preferencesResponse.promise} />)

    fireEvent.click(screen.getByRole('button', { name: 'Project actions for alpha' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Hide from Sidebar' }))
    await waitFor(() => {
      expect(screen.queryByTestId('sidebar-project-group-workspace-alpha')).not.toBeInTheDocument()
      expect(desktopUiPreferencesApiMock.updateSidebarPreferences).toHaveBeenCalledWith({
        projectOrder: [],
        pinnedProjects: [],
        hiddenProjects: ['/workspace/alpha'],
        projectOrganization: 'recentProject',
        projectSortBy: 'updatedAt',
      })
    })

    fireEvent.click(screen.getByRole('button', { name: 'Unmount sidebar harness' }))
    fireEvent.click(screen.getByRole('button', { name: 'Mount sidebar harness' }))
    expect(screen.queryByTestId('sidebar-project-group-workspace-alpha')).not.toBeInTheDocument()

    await act(async () => {
      preferencesResponse.resolve(makeDesktopUiPreferencesResponse())
      await preferencesResponse.promise
    })

    expect(screen.queryByTestId('sidebar-project-group-workspace-alpha')).not.toBeInTheDocument()
    expect(JSON.parse(window.localStorage.getItem(PROJECT_HIDDEN_STORAGE_KEY) ?? '[]')).toEqual([
      '/workspace/alpha',
    ])
  })

  it('migrates cached local sidebar preferences when the server file is missing after update', async () => {
    const preferencesRequest = Promise.resolve(makeDesktopUiPreferencesResponse({ exists: false }))
    window.localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify(['/workspace/beta']))
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString()),
        makeSession('beta-1', 'Beta Session', '/workspace/beta', new Date().toISOString()),
      ],
    })

    render(<Sidebar desktopUiPreferencesRequest={preferencesRequest} />)

    await waitFor(() => {
      expect(desktopUiPreferencesApiMock.updateSidebarPreferences).toHaveBeenCalledWith({
        projectOrder: [],
        pinnedProjects: [],
        hiddenProjects: ['/workspace/beta'],
        projectOrganization: 'recentProject',
        projectSortBy: 'updatedAt',
      })
    })
    expect(screen.queryByText('beta')).not.toBeInTheDocument()
  })

  it('ignores corrupt hidden project storage for backward compatibility', () => {
    window.localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, '{bad json')
    useSessionStore.setState({
      sessions: [
        makeSession('alpha-1', 'Alpha Session', '/workspace/alpha', new Date().toISOString()),
      ],
    })

    render(<Sidebar />)

    expect(screen.getByText('alpha')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Alpha Session/ })).toBeInTheDocument()
  })

  it('keeps persisted worktree sessions under the source project group', () => {
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('source-1', 'Source Session', '/workspace/repo', now),
        {
          ...makeSession('worktree-1', 'Worktree Session', '/workspace/repo/.claude/worktrees/desktop-main-12345678', now),
          projectRoot: '/workspace/repo',
        },
        {
          ...makeSession('subdir-1', 'Subdir Session', '/workspace/repo/packages/app', now),
          projectRoot: '/workspace/repo',
        },
      ],
    })

    render(<Sidebar />)

    expect(screen.getByText('repo')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Source Session/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Worktree Session/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Subdir Session/ })).toBeInTheDocument()
    expect(screen.getAllByText('worktree')).toHaveLength(1)
  })

  it('does not label a cleaned worktree as a missing project directory', () => {
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [{
        ...makeSession(
          'cleaned-worktree',
          'Cleaned Worktree Session',
          '/workspace/repo/.claude/worktrees/desktop-main-12345678',
          now,
        ),
        projectRoot: '/workspace/repo',
        workDirExists: false,
        workspaceState: 'worktree_removed',
      }],
    })

    render(<Sidebar />)

    expect(screen.getByRole('button', { name: /Cleaned Worktree Session/ })).toBeInTheDocument()
    expect(screen.queryByText('Missing')).not.toBeInTheDocument()
    expect(screen.getByText('worktree')).toBeInTheDocument()
  })

  it('keeps a Windows drive root session separate from sessions in child projects', () => {
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('drive-root', 'Drive Root Session', 'D:\\', now),
        makeSession('drive-project', 'Drive Project Session', 'D:\\SomeProject', now),
      ],
    })

    render(<Sidebar />)

    expect(screen.getByText('D:')).toBeInTheDocument()
    expect(screen.getByText('SomeProject')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Drive Root Session/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Drive Project Session/ })).toBeInTheDocument()
  })

  it('does not restore a hidden Windows drive root when creating a child project session', async () => {
    window.localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify(['D:\\']))
    createSession.mockResolvedValue('child-new')
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        makeSession('child-1', 'Child Session', 'D:\\workspace\\code\\cc-haha', now),
      ],
    })
    useTabStore.setState({
      tabs: [{ sessionId: 'child-1', title: 'Child Session', type: 'session', status: 'idle' }],
      activeTabId: 'child-1',
    })

    render(<Sidebar />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'New Session' }))
    })

    await waitFor(() => {
      expect(useUIStore.getState().newSessionDraft?.workDir).toBe('D:\\workspace\\code\\cc-haha')
    })
    expect(JSON.parse(window.localStorage.getItem(PROJECT_HIDDEN_STORAGE_KEY) ?? '[]')).toEqual(['D:\\'])
    expect(desktopUiPreferencesApiMock.updateSidebarPreferences).not.toHaveBeenCalled()
  })

  it('starts a new session in the project root when the active session ran in an isolated worktree', async () => {
    createSession.mockResolvedValue('new-from-worktree')
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [{
        ...makeSession('worktree-active', 'Worktree Session', '/workspace/repo/.claude/worktrees/desktop-main-12345678', now),
        projectRoot: '/workspace/repo',
      }],
    })
    useTabStore.setState({
      tabs: [{ sessionId: 'worktree-active', title: 'Worktree Session', type: 'session', status: 'idle' }],
      activeTabId: 'worktree-active',
    })

    render(<Sidebar />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'New Session' }))
    })

    await waitFor(() => {
      expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/workspace/repo')
    })
  })

  it('right-aligns running status, worktree marker, and update time on session rows', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-19T12:00:00.000Z'))

    useSessionStore.setState({
      sessions: [
        {
          ...makeSession('running-worktree', 'Running Worktree', '/workspace/repo/.claude/worktrees/desktop-main-12345678', '2026-05-19T07:00:00.000Z'),
          projectRoot: '/workspace/repo',
        },
        makeSession('background-running', 'Background Running', '/workspace/repo', '2026-05-19T10:30:00.000Z'),
        makeSession('idle-source', 'Idle Source', '/workspace/repo', '2026-05-19T11:40:00.000Z'),
      ],
    })
    useTabStore.setState({
      tabs: [
        { sessionId: 'running-worktree', title: 'Running Worktree', type: 'session', status: 'running' },
        { sessionId: 'background-running', title: 'Background Running', type: 'session', status: 'idle' },
        { sessionId: 'idle-source', title: 'Idle Source', type: 'session', status: 'idle' },
      ],
      activeTabId: 'running-worktree',
    })
    useChatStore.setState({
      sessions: {
        'background-running': makeChatSessionState({
          backgroundAgentTasks: {
            'agent-task-1': {
              taskId: 'agent-task-1',
              toolUseId: 'agent-tool-1',
              status: 'running',
              taskType: 'local_agent',
              description: 'Review screenshots',
              startedAt: 1,
              updatedAt: 2,
            },
          },
        }),
      },
    })

    render(<Sidebar />)

    const runningRow = screen.getByRole('button', { name: /Running Worktree/ })
    expect(within(runningRow).getByLabelText('Session running')).toBeInTheDocument()
    expect(within(runningRow).getByText('worktree')).toHaveClass('sr-only')
    expect(within(runningRow).getByText('5h ago')).toBeInTheDocument()

    const backgroundRunningRow = screen.getByRole('button', { name: /Background Running/ })
    expect(within(backgroundRunningRow).getByLabelText('Session running')).toBeInTheDocument()

    const idleRow = screen.getByRole('button', { name: /Idle Source/ })
    expect(within(idleRow).queryByLabelText('Session running')).not.toBeInTheDocument()
    expect(within(idleRow).getByText('20m ago')).toBeInTheDocument()
    const idleMeta = within(idleRow).getByTitle('last updated 20m ago')
    expect(idleMeta).toHaveClass('flex-shrink-0', 'whitespace-nowrap')
    expect(idleMeta).not.toHaveClass('min-w-[78px]')
  })

  it('opens a draft even when server session creation is unavailable', () => {
    createSession.mockRejectedValue(new Error('boom'))
    render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: 'New Session' }))
    expect(useUIStore.getState().newSessionDraft?.workDir).toBe('')
    expect(createSession).not.toHaveBeenCalled()
    expect(addToast).not.toHaveBeenCalled()
    expect(useTabStore.getState().tabs).toEqual([])
  })

  describe('session menu and delete target', () => {
    const row = makeSession('shared', 'Planning', '/workspace/alpha', '2026-01-02')
    const other = makeSession('other', 'Notes', '/workspace/alpha', '2026-01-01')

    function openMenu() {
      useSessionStore.setState({ sessions: [row, other] })
      useTabStore.setState({
        tabs: [row, other].map(({ id, title }) => ({ sessionId: id, title, type: 'session', status: 'idle' })),
        activeTabId: row.id,
      })
      render(<Sidebar />)
      fireEvent.contextMenu(screen.getByRole('button', { name: /Planning/ }))
      return screen.getByRole('menuitem', { name: 'Delete' })
    }

    function openConfirmation() {
      fireEvent.click(openMenu())
      return within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' })
    }

    it.each(['menu', 'confirmation'])('retires the %s when a list refresh archives the row', async stage => {
      const action = stage === 'menu' ? openMenu() : openConfirmation()
      sessionsApiMock.list.mockResolvedValueOnce({
        sessions: [other], archivedSessionIds: [row.id], index: { mode: 'on', state: 'building' },
      })
      await act(async () => useSessionStore.getInitialState().fetchSessions())
      expect(useSessionStore.getState().sessions.find(item => item.id === row.id)?.archived).toBe(true)
      expect(action).not.toBeInTheDocument()
      act(() => useSessionStore.setState({ sessions: [row, other] }))
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(deleteSession).not.toHaveBeenCalled()
    })

    it.each(['withdrawal', 'archive', 'project', 'creation', 'connection'])(
      'rejects the old confirm before repaint, even after %s and immediate return', async change => {
        const confirm = openConfirmation()
        await act(async () => {
          if (change === 'connection') endConnection()
          if (change === 'withdrawal') useSessionStore.setState({ sessions: [other] })
          if (change === 'archive') useSessionStore.setState({ sessions: [{ ...row, archived: true }, other] })
          if (change === 'project') useSessionStore.setState({ sessions: [{ ...row, projectRoot: '/workspace/beta' }] })
          if (change === 'creation') useSessionStore.setState({ sessions: [{ ...row, createdAt: '2026-01-03' }] })
          useSessionStore.setState({ sessions: [row, other] })
          fireEvent.click(confirm)
        })
        expect(deleteSession).not.toHaveBeenCalled()
        expect(disconnectSession).not.toHaveBeenCalled()
        expect(useTabStore.getState().activeTabId).toBe(row.id)
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      },
    )

    it.each(['Delete', 'Rename', 'sidebar.archiveSession', 'sidebar.pinSession', 'sidebar.exportMarkdown'])(
      'blocks a stale %s click before the withdrawn menu unmounts', async name => {
        openMenu()
        const item = screen.getByRole('menuitem', { name })
        sessionsApiMock.pinSession.mockClear()
        sessionsApiMock.getFullHistory.mockClear()
        await act(async () => {
          useSessionStore.setState({ sessions: [other] })
          useSessionStore.setState({ sessions: [row, other] })
          fireEvent.click(item)
        })
        expect(screen.queryByRole('menu')).not.toBeInTheDocument()
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
        expect(setSessionArchived).not.toHaveBeenCalled()
        expect(sessionsApiMock.pinSession).not.toHaveBeenCalled()
        expect(sessionsApiMock.getFullHistory).not.toHaveBeenCalled()
      },
    )

    it('retires the ordinary menu on a connection change even for an identical row', () => {
      const action = openMenu()
      act(() => endConnection())
      expect(action).not.toBeInTheDocument()
    })

    it('identifies the live session through reordering and renaming and finishes an accepted delete', async () => {
      const result = createDeferred<void>()
      deleteSession.mockReturnValueOnce(result.promise)
      const remove = openMenu()
      const renamed = { ...row, title: 'Updated plan', modifiedAt: '2026-01-04' }
      act(() => useSessionStore.setState({ sessions: [{ ...other, modifiedAt: '2026-01-05' }, renamed] }))
      fireEvent.click(remove)
      const dialog = screen.getByRole('dialog')
      expect(dialog).toHaveTextContent(renamed.title)
      expect(dialog).toHaveTextContent('alpha')
      act(() => useSessionStore.setState({ sessions: [other, { ...renamed, title: 'Final plan' }] }))
      expect(dialog).toHaveTextContent('Final plan')
      const confirm = within(dialog).getByRole('button', { name: 'Delete' })
      act(() => {
        fireEvent.click(confirm)
        fireEvent.click(confirm)
      })
      expect(deleteSession.mock.calls).toEqual([[row.id]])
      act(() => useSessionStore.setState({ sessions: [other] }))
      await act(async () => result.resolve())
      expect(disconnectSession.mock.calls).toEqual([[row.id]])
      expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual([other.id])
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })

  it('requires confirmation before deleting a session from the sidebar', async () => {
    deleteSession.mockResolvedValue(undefined)
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          title: 'Open Session',
          createdAt: new Date().toISOString(),
          modifiedAt: new Date().toISOString(),
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
      ],
    })
    useTabStore.setState({
      tabs: [{ sessionId: 'session-1', title: 'Open Session', type: 'session', status: 'idle' }],
      activeTabId: 'session-1',
    })

    render(<Sidebar />)

    fireEvent.contextMenu(screen.getByRole('button', { name: /Open Session/ }))

    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))

    expect(deleteSession).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog')
    expect(dialog).toBeInTheDocument()
    expect(screen.getByText('Delete this session? This cannot be undone.')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    })

    await waitFor(() => {
      expect(deleteSession).toHaveBeenCalledWith('session-1')
      expect(disconnectSession).toHaveBeenCalledWith('session-1')
    })

    expect(useTabStore.getState().tabs).toEqual([])
    expect(useTabStore.getState().activeTabId).toBeNull()
  })

  describe.each(['single', 'batch'])('%s session deletion', mode => {
    it.each(['late success', 'late failure', 'abort', 'failure'])('handles %s without replaying or closing the current tab', async outcome => {
      const pending = createDeferred<unknown>()
      const remove = mode === 'batch' ? deleteSessions : deleteSession
      remove.mockReturnValueOnce(pending.promise)
      const row = makeSession('shared', 'Shared session', '/workspace/project', new Date().toISOString())
      useSessionStore.setState({ sessions: [row] })
      useTabStore.setState({
        tabs: [{ sessionId: row.id, type: 'session', title: row.title, status: 'idle' }],
        activeTabId: row.id,
      })
      render(<Sidebar />)
      if (mode === 'batch') {
        fireEvent.click(screen.getByRole('button', { name: 'Batch manage' }))
        fireEvent.click(screen.getByRole('button', { name: /Shared session/ }))
        fireEvent.click(screen.getByRole('button', { name: 'Delete selected (1)' }))
      } else {
        fireEvent.contextMenu(screen.getByRole('button', { name: /Shared session/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
      }
      const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' })
      fireEvent.click(confirm)
      expect(confirm).toBeDisabled()

      const switched = outcome === 'late success' || outcome === 'late failure'
      if (switched) {
        act(() => {
          endConnection()
          useSessionStore.setState({ isBatchMode: true, selectedSessionIds: new Set(['current']) })
        })
      }
      await act(async () => {
        if (outcome === 'late success') pending.resolve(mode === 'batch' ? { successes: [row.id], failures: [] } : undefined)
        else if (outcome === 'abort') pending.reject(new DOMException('Expired', 'AbortError'))
        else pending.reject(new Error('Unavailable'))
      })

      expect(remove).toHaveBeenCalledOnce()
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(useTabStore.getState().activeTabId).toBe(row.id)
      if (switched) expect(useSessionStore.getState().selectedSessionIds).toEqual(new Set(['current']))
      if (outcome === 'failure') {
        expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
        expect(confirm).toBeEnabled()
      } else {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        expect(addToast).not.toHaveBeenCalled()
      }
    })
  })

  it('selects and deletes multiple sessions from batch mode', async () => {
    deleteSessions.mockResolvedValue({
      ok: true,
      successes: ['session-1', 'session-2'],
      failures: [],
    })
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          title: 'First Session',
          createdAt: now,
          modifiedAt: now,
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
        {
          id: 'session-2',
          title: 'Second Session',
          createdAt: now,
          modifiedAt: now,
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
      ],
    })
    useTabStore.setState({
      tabs: [
        { sessionId: 'session-1', title: 'First Session', type: 'session', status: 'idle' },
        { sessionId: 'session-2', title: 'Second Session', type: 'session', status: 'idle' },
      ],
      activeTabId: 'session-1',
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Batch manage' }))
    fireEvent.click(screen.getByRole('button', { name: /First Session/ }))
    fireEvent.click(screen.getByRole('button', { name: /Second Session/ }))

    expect(screen.getByText('2 selected')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Delete selected (2)' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Delete 2 sessions? This cannot be undone.')).toBeInTheDocument()
    expect(within(dialog).getByText('First Session')).toBeInTheDocument()
    expect(within(dialog).getByText('Second Session')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    })

    await waitFor(() => {
      expect(deleteSessions).toHaveBeenCalledWith(['session-1', 'session-2'])
      expect(disconnectSession).toHaveBeenCalledWith('session-1')
      expect(disconnectSession).toHaveBeenCalledWith('session-2')
    })
    expect(useTabStore.getState().tabs).toEqual([])
    expect(addToast).toHaveBeenCalledWith({
      type: 'success',
      message: 'Deleted 2 sessions.',
    })
  })

  it('renders batch-selected sessions as separated selected rows', () => {
    const now = new Date().toISOString()
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          title: 'First Session',
          createdAt: now,
          modifiedAt: now,
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
        {
          id: 'session-2',
          title: 'Second Session',
          createdAt: now,
          modifiedAt: now,
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
        {
          id: 'session-3',
          title: 'Third Session',
          createdAt: now,
          modifiedAt: now,
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
      ],
    })
    useTabStore.setState({
      tabs: [{ sessionId: 'session-2', title: 'Second Session', type: 'session', status: 'idle' }],
      activeTabId: 'session-2',
    })

    render(<Sidebar />)

    fireEvent.click(screen.getByRole('button', { name: 'Batch manage' }))
    fireEvent.click(screen.getByRole('button', { name: /First Session/ }))

    expect(screen.getByRole('button', { name: /First Session/ }).parentElement).toHaveClass('mb-px')
    expect(screen.getByRole('button', { name: /First Session/ })).toHaveClass('sidebar-session-row--selected')
    // Both the batch selection and the open session are the white card lifted
    // off the sidebar ground: paper fill, hairline ring, raised shadow step.
    for (const name of [/First Session/, /Second Session/]) {
      expect(screen.getByRole('button', { name })).toHaveClass(
        'bg-[var(--color-sidebar-item-active)]',
        'shadow-[0_0_0_1px_var(--color-border),var(--shadow-raised)]',
      )
    }
    expect(screen.getByRole('button', { name: /Third Session/ })).not.toHaveClass('bg-[var(--color-sidebar-item-active)]')
    expect(screen.getByRole('button', { name: /Second Session/ })).toHaveClass('sidebar-session-row--active')
    expect(screen.getByRole('button', { name: /Second Session/ })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('button', { name: /First Session/ })).not.toHaveAttribute('aria-current')
    expect(screen.getByRole('button', { name: /Third Session/ })).toHaveClass('sidebar-session-row--idle')
  })

  it('collapses into an icon rail and expands back', async () => {
    render(<Sidebar />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    })

    expect(useUIStore.getState().sidebarOpen).toBe(false)
    expect(screen.queryByRole('button', { name: 'Search chats' })).not.toBeInTheDocument()
    expect(screen.getByRole('complementary')).toHaveAttribute('data-state', 'closed')
    expect(screen.getByTestId('sidebar-expand-button')).toHaveClass('sidebar-toggle-button--collapsed')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }))
    })

    expect(useUIStore.getState().sidebarOpen).toBe(true)
    expect(screen.getByRole('button', { name: 'Search chats' })).toBeInTheDocument()
    expect(screen.getByRole('complementary')).toHaveAttribute('data-state', 'open')
  })

  it('shows the brand mark only on the rail, where the wordmark is clamped away', async () => {
    render(<Sidebar />)

    // The mark is the self-owned app-icon asset, not an inline svg. Scope to the
    // header title region and match that asset specifically — the GitHub link
    // in the same header also carries an icon and would answer a looser query.
    const brandMark = () =>
      screen.getByTestId('sidebar-title-region').querySelector('img[src*="app-icon"]')

    // Expanded, the name carries the brand and the mark beside it is clutter.
    expect(brandMark()).toBeNull()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    })

    // Collapsed, the copy is width-clamped to zero, so the mark is the only
    // thing left to identify the app.
    expect(brandMark()).not.toBeNull()
    expect(brandMark()).toHaveAttribute('aria-hidden', 'true')
  })

  it('renders search controls without the removed embedded project filter', () => {
    render(<Sidebar />)

    expect(screen.getByTestId('sidebar-search-controls-section')).toHaveStyle({ overflow: 'visible' })
    expect(screen.getByTestId('sidebar-search-controls-section')).toHaveClass('relative', 'z-20')
    expect(screen.getByRole('button', { name: 'Search chats' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /All projects/i })).not.toBeInTheDocument()
    expect(screen.queryByTestId('project-filter')).not.toBeInTheDocument()
  })

  it('keeps the session list section in a constrained flex column for scrolling', () => {
    render(<Sidebar />)

    expect(screen.getByTestId('sidebar-session-list-section')).toHaveClass('flex', 'flex-1', 'min-h-0', 'flex-col')
  })

  it('keeps the settings dock opaque above the scrolling session list', () => {
    render(<Sidebar />)

    expect(screen.getByTestId('sidebar-settings-dock')).toHaveClass('sidebar-settings-dock')
    expect(screen.getByTestId('sidebar-settings-dock')).toHaveClass('absolute', 'bottom-0')
    expect(screen.getByTestId('sidebar-session-scroll-area')).toHaveClass('scroll-pt-3', 'scroll-pb-[60px]')
  })

  // 「素」: refresh and batch-manage are list maintenance, not peers of search.
  // They moved from beside the search box into the projects header, where the
  // other list actions already sit, and must stay reachable there.
  it('keeps refresh and batch-manage in the projects header instead of beside search', () => {
    useSessionStore.setState({
      sessions: [makeSession('alpha-1', 'Alpha one', '/workspace/alpha', '2026-05-15T10:00:00.000Z')],
    })
    render(<Sidebar />)

    const header = screen.getByTestId('sidebar-projects-header')
    const search = screen.getByTestId('sidebar-search-controls-section')
    for (const name of ['Refresh sessions', 'Batch manage', 'Project menu']) {
      expect(within(header).getByRole('button', { name })).toBeInTheDocument()
      expect(within(search).queryByRole('button', { name })).not.toBeInTheDocument()
    }

    // Still a working toggle from its new home, and held in sight while on.
    fireEvent.click(within(header).getByRole('button', { name: 'Batch manage' }))
    const exit = within(header).getByRole('button', { name: 'Cancel batch mode' })
    expect(exit).toHaveAttribute('aria-pressed', 'true')
    expect(exit.parentElement).toHaveClass('opacity-100')
  })

  it('keeps the refresh control reachable while the first load is still in flight', async () => {
    useSessionStore.setState({ sessions: [], isLoading: true })
    render(<Sidebar />)
    await waitFor(() => expect(fetchSessions).toHaveBeenCalledTimes(1))

    const refresh = within(screen.getByTestId('sidebar-projects-header')).getByRole('button', { name: 'Refresh sessions' })
    expect(refresh.querySelector('svg')).toHaveClass('animate-spin')
    fireEvent.click(refresh)
    await waitFor(() => expect(fetchSessions).toHaveBeenCalledTimes(2))
  })

  it('swaps the relative time for a short waiting label on a session that needs the user', () => {
    useSessionStore.setState({
      sessions: [makeSession('waiting', 'Waiting row', '/workspace/alpha', new Date(Date.now() - 20 * 60_000).toISOString())],
    })
    useChatStore.setState({
      sessions: { waiting: makeChatSessionState({ chatState: 'tool_executing', ...openRequest }) },
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    render(<Sidebar />)

    const row = screen.getByRole('button', { name: /Waiting row/ })
    expect(within(row).getByLabelText('Waiting for your approval')).toBeInTheDocument()
    expect(within(row).getByText('Needs you')).toHaveAttribute('aria-hidden', 'true')
    expect(within(row).queryByText('20m ago')).not.toBeInTheDocument()
  })

  it('draws the worktree branch only on sessions that really run in their own checkout', () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString()
    useSessionStore.setState({
      sessions: [
        // git spells the root through /private, the shell does not: same place.
        { ...makeSession('tmp', 'Temp project', '/private/var/folders/x/T/proj', at), workDir: '/var/folders/x/T/proj' },
        { ...makeSession('wt', 'Worktree run', '/workspace/alpha', at), workDir: '/workspace/alpha/.claude/worktrees/feature' },
      ],
    })
    render(<Sidebar />)

    expect(within(screen.getByRole('button', { name: /Temp project/ })).queryByText('worktree')).not.toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: /Worktree run/ })).getByText('worktree')).toHaveClass('sr-only')
  })

  it('keeps one unified extension market entry in desktop navigation', () => {
    render(<Sidebar />)

    expect(screen.queryByRole('button', { name: 'sidebar.connectors' })).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Extension Market' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Extension Market' }))

    expect(useTabStore.getState().activeTabId).toBe('__market__')
    expect(useTabStore.getState().tabs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: '__market__', title: 'Extension Market', type: 'market' }),
      ]),
    )
  })

  it.each([true, false])('opens phone connection directly from the desktop sidebar (expanded=%s)', (expanded) => {
    const previousHost = window.desktopHost
    window.desktopHost = { ...browserHost, kind: 'electron', isDesktop: true }
    useUIStore.setState({ sidebarOpen: expanded, activeSettingsTab: 'providers', pendingSettingsTab: 'about' })
    try {
      render(<Sidebar />)
      fireEvent.click(screen.getByRole('button', { name: 'Phone connection' }))
      expect(useUIStore.getState().activeSettingsTab).toBe('h5Access')
      expect(useUIStore.getState().pendingSettingsTab).toBe('h5Access')
      expect(useTabStore.getState().activeTabId).toBe('__settings__')
      expect(screen.getByRole('button', { name: 'Phone connection' })).toHaveAttribute('aria-current', 'page')
      expect(screen.getByRole('button', { name: 'Settings' })).not.toHaveAttribute('aria-current')
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
      expect(useUIStore.getState().activeSettingsTab).toBe('general')
      expect(useUIStore.getState().pendingSettingsTab).toBeNull()
      expect(screen.getByRole('button', { name: 'Settings' })).toHaveAttribute('aria-current', 'page')
    } finally {
      window.desktopHost = previousHost
    }
  })

  it('keeps the desktop phone setup entry out of the browser sidebar', () => {
    render(<Sidebar />)
    expect(screen.queryByRole('button', { name: 'Phone connection' })).not.toBeInTheDocument()
  })

  it('shows a loading state instead of an empty session list while initial fetch is pending', () => {
    useSessionStore.setState({ isLoading: true, sessions: [] })

    render(<Sidebar />)

    expect(screen.getByText('Loading...')).toBeInTheDocument()
    expect(screen.queryByText('No sessions')).not.toBeInTheDocument()
  })

  // Indexing is background housekeeping the user cannot act on, so a partially
  // built index must look exactly like a finished one: rows visible, no counter.
  it('keeps indexed rows visible while building without surfacing progress', () => {
    useSessionStore.setState({
      sessions: [makeSession('indexed-row', 'Indexed row', '/workspace/alpha', '2026-07-15T00:00:00.000Z')],
      indexStatus: {
        mode: 'on',
        state: 'building',
        discovered: 10,
        indexed: 2,
        degradedSources: 0,
        databaseBytes: 4096,
        walBytes: 0,
        lastUpdatedAt: '2026-07-15T00:00:00.000Z',
        lastErrorCode: null,
      },
    })

    render(<Sidebar />)

    expect(screen.getByRole('button', { name: /Indexed row/ })).toBeInTheDocument()
    expect(screen.queryByTestId('sidebar-index-progress')).not.toBeInTheDocument()
    expect(screen.queryByText(/2\s*\/\s*10/)).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it.each(['ready', 'off'] as const)('hides visible index status when state is %s', (state) => {
    useSessionStore.setState({
      sessions: [makeSession('ready-row', 'Ready row', '/workspace/alpha', '2026-07-15T00:00:00.000Z')],
      indexStatus: {
        mode: state === 'off' ? 'off' : 'on',
        state,
        discovered: 1,
        indexed: 1,
        degradedSources: 0,
        databaseBytes: 4096,
        walBytes: 0,
        lastUpdatedAt: '2026-07-15T00:00:00.000Z',
        lastErrorCode: null,
      },
    })

    render(<Sidebar />)

    expect(screen.queryByTestId('sidebar-index-progress')).not.toBeInTheDocument()
    expect(screen.queryByTestId('sidebar-index-degraded')).not.toBeInTheDocument()
  })

  it('shows degraded fallback inline without emitting an error toast', () => {
    useSessionStore.setState({
      sessions: [makeSession('fallback-row', 'Fallback row', '/workspace/alpha', '2026-07-15T00:00:00.000Z')],
      error: null,
      indexStatus: {
        mode: 'on',
        state: 'degraded',
        discovered: 2,
        indexed: 1,
        degradedSources: 1,
        databaseBytes: 4096,
        walBytes: 0,
        lastUpdatedAt: '2026-07-15T00:00:00.000Z',
        lastErrorCode: 'source_unreadable',
      },
    })

    render(<Sidebar />)

    expect(screen.getByRole('button', { name: /Fallback row/ })).toBeInTheDocument()
    expect(screen.queryByTestId('sidebar-index-degraded')).not.toBeInTheDocument()
    expect(screen.queryByText('Using standard history loading')).not.toBeInTheDocument()
    expect(screen.queryByText('Session list failed')).not.toBeInTheDocument()
    expect(addToast).not.toHaveBeenCalled()
  })

  it('keeps a failed refresh off the sidebar so polling cannot flash a banner', () => {
    useSessionStore.setState({
      sessions: [makeSession('kept-row', 'Kept row', '/workspace/alpha', '2026-07-15T00:00:00.000Z')],
      isLoading: false,
      error: 'upstream exploded',
    })

    render(<Sidebar />)

    expect(screen.getByRole('button', { name: /Kept row/ })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('Session list failed')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('does not replace an empty list with a failure banner', () => {
    useSessionStore.setState({ sessions: [], isLoading: false, error: 'upstream exploded' })

    render(<Sidebar />)

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('Session list failed')).not.toBeInTheDocument()
    expect(screen.getByText('No sessions')).toBeInTheDocument()
  })

  it('says there are no sessions once the list loads empty', () => {
    useSessionStore.setState({ sessions: [], isLoading: false, error: null })

    render(<Sidebar />)

    expect(screen.getByText('No sessions')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the initial loading state during an empty first build', () => {
    useSessionStore.setState({
      sessions: [],
      isLoading: true,
      indexStatus: {
        mode: 'on',
        state: 'building',
        discovered: 10,
        indexed: 0,
        degradedSources: 0,
        databaseBytes: 4096,
        walBytes: 0,
        lastUpdatedAt: '2026-07-15T00:00:00.000Z',
        lastErrorCode: null,
      },
    })

    render(<Sidebar />)

    expect(screen.getByText('Loading...')).toBeInTheDocument()
    expect(screen.queryByText('No sessions')).not.toBeInTheDocument()
    expect(screen.queryByTestId('sidebar-index-progress')).not.toBeInTheDocument()
  })

  it('keeps row, scroll container, active state, and selection stable across progress ticks', () => {
    const session = makeSession('stable-row', 'Stable row', '/workspace/alpha', '2026-07-15T00:00:00.000Z')
    useSessionStore.setState({
      sessions: [session],
      isBatchMode: true,
      selectedSessionIds: new Set([session.id]),
      indexStatus: {
        mode: 'on',
        state: 'building',
        discovered: 10,
        indexed: 2,
        degradedSources: 0,
        databaseBytes: 4096,
        walBytes: 0,
        lastUpdatedAt: '2026-07-15T00:00:00.000Z',
        lastErrorCode: null,
      },
    })
    useTabStore.setState({
      tabs: [{ sessionId: session.id, title: session.title, type: 'session', status: 'idle' }],
      activeTabId: session.id,
    })
    render(<Sidebar />)

    const row = screen.getByRole('button', { name: /Stable row/ })
    const scrollArea = screen.getByTestId('sidebar-session-scroll-area')
    scrollArea.scrollTop = 37

    act(() => {
      useSessionStore.setState((current) => ({
        indexStatus: current.indexStatus && { ...current.indexStatus, indexed: 3 },
      }))
    })

    expect(screen.getByRole('button', { name: /Stable row/ })).toBe(row)
    expect(screen.getByTestId('sidebar-session-scroll-area')).toBe(scrollArea)
    expect(scrollArea.scrollTop).toBe(37)
    expect(row).toHaveClass('sidebar-session-row--selected')
    expect(useTabStore.getState().activeTabId).toBe(session.id)
  })

  it('keeps the first visible session anchored when building inserts a newer row above it', () => {
    const anchored = makeSession('anchored-row', 'Anchored row', '/workspace/alpha', '2026-07-15T00:00:01.000Z')
    const older = makeSession('older-row', 'Older row', '/workspace/alpha', '2026-07-15T00:00:00.000Z')
    useSessionStore.setState({
      sessions: [anchored, older],
      indexStatus: {
        mode: 'on',
        state: 'building',
        discovered: 10,
        indexed: 2,
        degradedSources: 0,
        databaseBytes: 4096,
        walBytes: 0,
        lastUpdatedAt: '2026-07-15T00:00:00.000Z',
        lastErrorCode: null,
      },
    })

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const isScrollArea = this.dataset.testid === 'sidebar-session-scroll-area'
      const insertedRowsMounted = ['Inserted row', 'Top row', 'Ready row']
        .filter((title) => document.querySelector(`[title="${title}"]`))
        .length
      const top = isScrollArea
        ? 0
        : this.getAttribute('data-sidebar-session-id') === anchored.id
          ? 20 + insertedRowsMounted * 30
          : this.getAttribute('data-sidebar-session-id') === older.id
            ? 50 + insertedRowsMounted * 30
            : 20
      const height = isScrollArea ? 200 : 30
      return {
        x: 0,
        y: top,
        top,
        right: 300,
        bottom: top + height,
        left: 0,
        width: 300,
        height,
        toJSON: () => ({}),
      }
    })

    try {
      render(<Sidebar />)
      const scrollArea = screen.getByTestId('sidebar-session-scroll-area')
      scrollArea.scrollTop = 40

      act(() => {
        useSessionStore.setState({
          sessions: [
            makeSession('inserted-row', 'Inserted row', '/workspace/alpha', '2026-07-15T00:00:02.000Z'),
            anchored,
            older,
          ],
          indexStatus: {
            ...useSessionStore.getState().indexStatus!,
            indexed: 3,
            lastUpdatedAt: '2026-07-15T00:00:01.000Z',
          },
        })
      })

      expect(screen.getByRole('button', { name: /Anchored row/ })).toBeInTheDocument()
      expect(scrollArea.scrollTop).toBe(70)

      scrollArea.scrollTop = 0
      act(() => {
        useSessionStore.setState({
          sessions: [
            makeSession('top-row', 'Top row', '/workspace/alpha', '2026-07-15T00:00:03.000Z'),
            ...useSessionStore.getState().sessions,
          ],
          indexStatus: {
            ...useSessionStore.getState().indexStatus!,
            indexed: 4,
            lastUpdatedAt: '2026-07-15T00:00:02.000Z',
          },
        })
      })
      expect(scrollArea.scrollTop).toBe(0)

      scrollArea.scrollTop = 40
      act(() => {
        useSessionStore.setState({
          sessions: [
            makeSession('ready-row', 'Ready row', '/workspace/alpha', '2026-07-15T00:00:04.000Z'),
            ...useSessionStore.getState().sessions,
          ],
          indexStatus: {
            ...useSessionStore.getState().indexStatus!,
            state: 'ready',
            indexed: 10,
            lastUpdatedAt: '2026-07-15T00:00:03.000Z',
          },
        })
      })
      expect(scrollArea.scrollTop).toBe(40)
    } finally {
      rectSpy.mockRestore()
    }
  })

  // No index state is announced. Even the degraded fallback only swaps the
  // source the list is read from — the rows themselves do not change — so a
  // screen reader is not told about work that needs no reaction.
  it.each(['building', 'ready', 'off', 'degraded'] as const)('stays silent while the index is %s', (state) => {
    useSessionStore.setState({
      sessions: [makeSession('live-row', 'Live row', '/workspace/alpha', '2026-07-15T00:00:00.000Z')],
      indexStatus: {
        mode: state === 'off' ? 'off' : 'on',
        state,
        discovered: 10,
        indexed: state === 'ready' ? 10 : 2,
        degradedSources: state === 'degraded' ? 1 : 0,
        databaseBytes: 4096,
        walBytes: 0,
        lastUpdatedAt: '2026-07-15T00:00:00.000Z',
        lastErrorCode: state === 'degraded' ? 'source_unreadable' : null,
      },
    })

    render(<Sidebar />)

    expect(screen.getByRole('button', { name: /Live row/ })).toBeInTheDocument()
    expect(screen.queryByTestId('sidebar-index-degraded')).not.toBeInTheDocument()
    expect(screen.queryByText('Using standard history loading')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('refreshes sessions manually and through low-frequency visible polling', async () => {
    vi.useFakeTimers()

    render(<Sidebar />)
    await act(async () => {
      await Promise.resolve()
    })

    expect(fetchSessions).toHaveBeenCalledTimes(1)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh sessions' }))
      await Promise.resolve()
    })
    expect(fetchSessions).toHaveBeenCalledTimes(2)

    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      await Promise.resolve()
    })
    expect(fetchSessions).toHaveBeenCalledTimes(2)

    await act(async () => {
      vi.advanceTimersByTime(30_000)
      await Promise.resolve()
    })
    expect(fetchSessions).toHaveBeenCalledTimes(3)
  })

  it('does not overlap automatic session refreshes when the previous request is still pending', async () => {
    vi.useFakeTimers()
    fetchSessions.mockReturnValue(new Promise(() => {}))

    render(<Sidebar />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(fetchSessions).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(90_000)
      await Promise.resolve()
    })

    expect(fetchSessions).toHaveBeenCalledTimes(1)
  })

  it('does not poll for session changes while the document is hidden', async () => {
    vi.useFakeTimers()
    const originalVisibility = document.visibilityState
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    })

    render(<Sidebar />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(fetchSessions).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(30_000)
      await Promise.resolve()
    })
    expect(fetchSessions).toHaveBeenCalledTimes(1)

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    })
    expect(fetchSessions).toHaveBeenCalledTimes(2)

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: originalVisibility,
    })
  })

  it('keeps the project row actions hover-gated on desktop', () => {
    useSessionStore.setState({
      sessions: [makeSession('alpha-1', 'Alpha newest', '/workspace/alpha', new Date('2026-05-15T10:00:00.000Z').toISOString())],
    })
    render(<Sidebar />)

    const actions = screen.getByRole('button', { name: 'Project actions for alpha' })
    expect(actions).toHaveClass('h-7', 'w-7')
    expect(actions.parentElement).toHaveClass('pointer-events-none', 'opacity-0')
  })

  describe('task view', () => {
    /**
     * 相对当天算，不用假时钟：`buildSidebarTaskGroups` 读 `Date.now()`，而
     * `waitFor` 跟 fake timers 相处不好。固定到本地 09:00 也让「测试凌晨跑」
     * 不会把「今天」滑成「昨天」。
     */
    function daysAgoIso(days: number): string {
      const date = new Date()
      date.setDate(date.getDate() - days)
      date.setHours(9, 0, 0, 0)
      return date.toISOString()
    }

    function seedSessions() {
      useSessionStore.setState({
        sessions: [
          makeSession('today-1', 'Today Session', '/workspace/alpha', daysAgoIso(0)),
          makeSession('yesterday-1', 'Yesterday Session', '/workspace/beta', daysAgoIso(1)),
          makeSession('week-1', 'This Week Session', '/workspace/beta', daysAgoIso(4)),
          makeSession('month-1', 'This Month Session', '/workspace/gamma', daysAgoIso(20)),
          makeSession('old-1', 'Ancient Session', '/workspace/gamma', daysAgoIso(90)),
        ],
      })
    }

    function toggleBell() {
      fireEvent.click(screen.getByRole('button', { name: 'Task view' }))
    }

    it('replaces the project grouping with day buckets when the bell is switched on', async () => {
      seedSessions()
      render(<Sidebar />)

      expect(screen.getAllByTestId(/^sidebar-project-group-/).length).toBeGreaterThan(0)

      await act(async () => { toggleBell() })

      expect(screen.queryAllByTestId(/^sidebar-project-group-/)).toHaveLength(0)
      expect(screen.getAllByTestId(/^sidebar-task-group-/).map((group) => group.getAttribute('data-testid')))
        .toEqual([
          'sidebar-task-group-today',
          'sidebar-task-group-yesterday',
          'sidebar-task-group-last7Days',
          'sidebar-task-group-last30Days',
          'sidebar-task-group-earlier',
        ])
      expect(screen.getByText('Tasks')).toBeInTheDocument()
    })

    it('shows the owning workspace under each task title', async () => {
      act(() => {
        hydrateProjectDisplayNames(
          { '/workspace/alpha': 'Thunderbird glasses' },
          captureProjectDisplayNameHydrationRevision(),
        )
      })
      seedSessions()
      render(<Sidebar />)

      await act(async () => { toggleBell() })

      // 标题和所属目录必须在同一行里：这正是分组视图找不到任务时缺的那条信息。
      const todayRow = screen.getByRole('button', { name: /Today Session/ })
      expect(within(todayRow).getByText('Thunderbird glasses')).toBeInTheDocument()

      const yesterdayRow = screen.getByRole('button', { name: /Yesterday Session/ })
      expect(within(yesterdayRow).getByText('beta')).toBeInTheDocument()
    })

    it('hoists a running session into the in-progress group instead of its day bucket', async () => {
      seedSessions()
      useSessionStore.setState({
        sessions: [
          ...useSessionStore.getState().sessions,
          // 同一个时间桶里的第二条：跑起来的那条离开后，这条必须还留在原位，
          // 否则「搬走了」和「整段没了」两种实现都能让测试变绿。
          makeSession('week-2', 'Other Week Session', '/workspace/beta', daysAgoIso(5)),
        ],
      })
      render(<Sidebar />)

      await act(async () => { toggleBell() })

      act(() => {
        useTabStore.getState().openTab('week-1', 'This Week Session')
        useTabStore.getState().updateTabStatus('week-1', 'running')
      })

      const runningGroup = await screen.findByTestId('sidebar-task-group-running')
      expect(within(runningGroup).getByRole('button', { name: /This Week Session/ })).toBeInTheDocument()
      expect(within(runningGroup).getByLabelText('Session running')).toBeInTheDocument()

      const weekGroup = screen.getByTestId('sidebar-task-group-last7Days')
      expect(within(weekGroup).queryByRole('button', { name: /This Week Session/ })).not.toBeInTheDocument()
      expect(within(weekGroup).getByRole('button', { name: /Other Week Session/ })).toBeInTheDocument()
    })

    it('carries the running spinner over when the bell is pressed mid-run', async () => {
      seedSessions()
      useSessionStore.setState({
        sessions: [
          ...useSessionStore.getState().sessions,
          // 同桶的第二条：跑起来的那条离开后这条要留在原位，否则「挪走了」和
          // 「整段没了」两种实现都能让断言变绿。
          makeSession('yesterday-2', 'Other Yesterday Session', '/workspace/beta', daysAgoIso(1)),
        ],
      })
      render(<Sidebar />)

      // 先跑起来，再切视图 —— 另一条用例是反过来的顺序，两条都要覆盖：
      // taskGroups 的 memo 对 isTaskView 做了短路，只测「先切后跑」的话，
      // 一个在切换时读不到当前运行集合的实现照样能过。
      act(() => {
        useTabStore.getState().openTab('yesterday-1', 'Yesterday Session')
        useTabStore.getState().updateTabStatus('yesterday-1', 'running')
      })
      // `^` 是必需的：`Other Yesterday Session` 也会匹配没锚定的模式。
      const projectRow = screen.getByRole('button', { name: /^Yesterday Session/ })
      expect(within(projectRow).getByLabelText('Session running')).toBeInTheDocument()

      await act(async () => { toggleBell() })

      const runningGroup = screen.getByTestId('sidebar-task-group-running')
      const taskRow = within(runningGroup).getByRole('button', { name: /^Yesterday Session/ })
      const spinner = within(taskRow).getByLabelText('Session running')
      expect(spinner).toBeInTheDocument()
      // 分组视图那边转的是同一个 spinner，不是另画一个静止图标。
      expect(spinner.querySelector('svg')).toHaveClass('animate-spin')

      const yesterdayGroup = screen.getByTestId('sidebar-task-group-yesterday')
      expect(within(yesterdayGroup).queryByRole('button', { name: /^Yesterday Session/ })).not.toBeInTheDocument()
      expect(within(yesterdayGroup).getByRole('button', { name: /Other Yesterday Session/ })).toBeInTheDocument()
    })

    it('marks a session that is stopped on a permission prompt as waiting, not running', async () => {
      seedSessions()
      sessionsApiMock.getAttention.mockResolvedValue({ version: 1, scope: 'attention', complete: true, sessions: [] })
      useChatStore.setState({
        sessions: {
          // chatState 故意不是 'permission_pending'：`status` 消息会在卡片还开着时
          // 把它改成别的，只看 chatState 的实现在这里会熄灯。
          'today-1': makeChatSessionState({ chatState: 'tool_executing', ...openRequest }),
        },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      render(<Sidebar />)
      await act(async () => { toggleBell() })

      const attentionGroup = screen.getByTestId('sidebar-task-group-attention')
      expect(within(attentionGroup).getByText('Chats: 1 · Requests: 1')).toBeInTheDocument()
      expect(screen.queryByTestId('sidebar-task-group-running')).not.toBeInTheDocument()
      const waitingRow = within(attentionGroup).getByRole('button', { name: /^Today Session/ })
      expect(within(waitingRow).getByLabelText('Waiting for your approval')).toBeInTheDocument()
      expect(within(waitingRow).queryByLabelText('Session running')).not.toBeInTheDocument()
    })

    it('gets an older lead with multiple decisions, snoozes it, and protects its active work from archive', async () => {
      seedSessions()
      const row = makeSession('older', 'Archived project work', '/workspace/alpha', daysAgoIso(150))
      sessionsApiMock.getAttention.mockResolvedValue({
        scope: 'attention', version: 1, hostId: 'dev', complete: true, sessions: [
          { id: row.id, complete: true, activityState: 'waiting', decisions: [
            { kind: 'question', toolName: 'AskUserQuestion', requestId: 'q', requestInstanceId: 'i' },
            { kind: 'team_plan', planId: 'plan', incarnationId: 'team', revision: 1 },
          ] },
        ],
      })
      sessionsApiMock.getSummary.mockResolvedValue(row)
      render(<Sidebar />)
      expect(sessionsApiMock.getAttention).not.toHaveBeenCalled()
      await act(async () => { toggleBell() })
      const group = await screen.findByTestId('sidebar-task-group-attention')
      expect(within(group).getByText('Chats: 1 · Requests: 2')).toBeInTheDocument()
      expect(within(group).getByText('Pending: 2')).toBeInTheDocument()
      expect(screen.getAllByText(row.title)).toHaveLength(1)
      expect(useSessionStore.getState().sessions.some(session => session.id === row.id)).toBe(false)
      const menu = () => screen.getByRole('button', { name: 'Task actions for ' + row.title })
      fireEvent.click(menu())
      const list = await screen.findByRole('listbox')
      expect(within(list).getByRole('option', { name: '1. Answer question' })).toBeInTheDocument()
      expect(within(list).getByRole('option', { name: '2. Review team plan' })).toBeInTheDocument()
      await act(async () => {
        fireEvent.click(within(list).getByRole('option', { name: 'Remind in 15 minutes' }))
      })
      const later = screen.getByTestId('sidebar-task-group-later')
      expect(screen.queryByTestId('sidebar-task-group-attention')).not.toBeInTheDocument()
      const button = within(later).getByRole('button', { name: /^Archived project work/ })
      expect(menu()).toHaveFocus()
      expect(within(button).queryByLabelText('Session running')).not.toBeInTheDocument()
      fireEvent.contextMenu(button)
      expect(screen.getByRole('menuitem', { name: 'sidebar.archiveSession' })).toBeDisabled()
      fireEvent.keyDown(document, { key: 'Escape' })
      fireEvent.click(menu())
      const cancel = await screen.findByRole('option', { name: 'Cancel reminder' })
      await act(async () => { fireEvent.click(cancel) })
      expect(menu()).toHaveFocus()
      expect(screen.getByTestId('sidebar-task-group-attention')).toBeInTheDocument()
      expect(screen.queryByTestId('sidebar-task-group-later')).not.toBeInTheDocument()
      expect(connectToSession).not.toHaveBeenCalled()
      sessionsApiMock.getSummary.mockReset()
    })

    it('restores keyboard focus across groups and never shows a spinner for a snoozed approval', async () => {
      seedSessions()
      const id = 'today-1'
      useChatStore.setState({ sessions: {
        [id]: makeChatSessionState({ ...openRequest, chatState: 'permission_pending' }),
        'week-1': makeChatSessionState({ chatState: 'thinking' }),
      } })
      sessionsApiMock.getAttention.mockResolvedValue({
        version: 1, scope: 'attention', hostId: 'dev', complete: true, sessions: [],
      })
      render(<Sidebar />)
      await act(async () => { toggleBell() })
      const trigger = () => screen.getByRole('button', { name: 'Task actions for Today Session' })
      trigger().focus()
      fireEvent.keyDown(trigger(), { key: 'Enter' })
      const menu = await screen.findByRole('listbox')
      await waitFor(() => expect(menu).toHaveFocus())
      fireEvent.keyDown(menu, { key: 'End' })
      fireEvent.keyDown(menu, { key: 'ArrowUp' })
      await act(async () => { fireEvent.keyDown(menu, { key: 'Enter' }) })
      const later = screen.getByTestId('sidebar-task-group-later')
      expect(within(later).getByText('Today Session')).toBeInTheDocument()
      expect(within(later).queryByLabelText('Session running')).not.toBeInTheDocument()
      expect(trigger()).toHaveFocus()
      expect(screen.getAllByLabelText('Session running')).toHaveLength(1)
      expect(useChatStore.getState().sessions[id]?.pendingPermission).toEqual(openRequest.pendingPermission)
    })

    it('keeps focus on the new control when a failed reminder write is followed by a rerender', async () => {
      seedSessions()
      sessionsApiMock.getAttention.mockResolvedValue({
        version: 1, scope: 'attention', hostId: 'dev', complete: true, sessions: [],
      })
      const { rerender } = render(<Sidebar />)
      await act(async () => { toggleBell() })
      fireEvent.click(screen.getByRole('button', { name: 'Task actions for Today Session' }))
      // Another client upgraded the reminder file while the menu was open.
      localStorage.setItem('agentmates-task-reminders', JSON.stringify({ version: 99, reminders: [] }))
      fireEvent.click(await screen.findByRole('option', { name: 'Remind in 15 minutes' }))
      expect(addToast).toHaveBeenCalledWith({ type: 'error', message: 'inbox.reminderFailed' })
      expect(screen.queryByTestId('sidebar-task-group-later')).not.toBeInTheDocument()

      const bell = screen.getByRole('button', { name: 'Task view' })
      bell.focus()
      rerender(<Sidebar />)
      expect(bell).toHaveFocus()
    })

    it('omits exact counts on a coarse host and never revives an archived row', async () => {
      seedSessions()
      const archived = { ...makeSession('archived', 'Already archived', '/workspace/alpha', daysAgoIso(7)), archived: true }
      useSessionStore.setState({ sessions: [...useSessionStore.getState().sessions, archived] })
      sessionsApiMock.getAttention.mockResolvedValue({
        scope: 'attention', version: 1, complete: false,
        sessions: ['today-1', archived.id].map(id => ({ id, complete: false, activityState: 'waiting', decisions: [] })),
      })
      render(<Sidebar />)
      await act(async () => { toggleBell() })
      const group = await screen.findByTestId('sidebar-task-group-attention')
      expect(within(group).getByText('Check in chat')).toBeInTheDocument()
      expect(within(group).queryByText(/Chats:/)).not.toBeInTheDocument()
      expect(screen.queryByText(archived.title)).not.toBeInTheDocument()
      expect(within(group).queryByRole('button', { name: /Task actions/ })).not.toBeInTheDocument()
    })

    it('does not call a session waiting from chatState alone, since no card exists for it', async () => {
      seedSessions()
      useChatStore.setState({
        sessions: {
          'today-1': makeChatSessionState({ chatState: 'permission_pending' }),
        },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      render(<Sidebar />)
      await act(async () => { toggleBell() })

      const runningGroup = screen.getByTestId('sidebar-task-group-running')
      const row = within(runningGroup).getByRole('button', { name: /Today Session/ })
      expect(within(row).queryByLabelText('Waiting for your approval')).not.toBeInTheDocument()
      expect(within(row).getByLabelText('Session running')).toBeInTheDocument()
    })

    it('marks a waiting session in the project view too, in place of the running spinner', () => {
      seedSessions()
      // 没有为它开 tab：侧边栏要能标出没有 tab 的会话，tab 栏那边看不到它。
      useChatStore.setState({
        sessions: {
          'today-1': makeChatSessionState({ chatState: 'tool_executing', ...openRequest }),
          'yesterday-1': makeChatSessionState({ chatState: 'thinking' }),
        },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      render(<Sidebar />)

      const waitingRow = screen.getByRole('button', { name: /Today Session/ })
      expect(within(waitingRow).getByLabelText('Waiting for your approval')).toBeInTheDocument()
      expect(within(waitingRow).queryByLabelText('Session running')).not.toBeInTheDocument()

      // 只是在跑、没有在等的会话仍然转圈。
      const busyRow = screen.getByRole('button', { name: /^Yesterday Session/ })
      expect(within(busyRow).getByLabelText('Session running')).toBeInTheDocument()
      expect(within(busyRow).queryByLabelText('Waiting for your approval')).not.toBeInTheDocument()
    })

    it('hands a project-view row back to the spinner once the request is answered', () => {
      seedSessions()
      useChatStore.setState({
        sessions: {
          'today-1': makeChatSessionState({ chatState: 'tool_executing', ...openRequest }),
        },
      } as Partial<ReturnType<typeof useChatStore.getState>>)

      render(<Sidebar />)
      expect(within(screen.getByRole('button', { name: /Today Session/ })).getByLabelText('Waiting for your approval'))
        .toBeInTheDocument()

      // 往返：授权被处理后标志要撤掉，会话还在跑，所以回到转圈。
      act(() => {
        useChatStore.setState({
          sessions: {
            'today-1': makeChatSessionState({ chatState: 'tool_executing', pendingPermission: null, pendingPermissions: {} }),
          },
        } as Partial<ReturnType<typeof useChatStore.getState>>)
      })

      const row = screen.getByRole('button', { name: /Today Session/ })
      expect(within(row).queryByLabelText('Waiting for your approval')).not.toBeInTheDocument()
      expect(within(row).getByLabelText('Session running')).toBeInTheDocument()
    })

    it('lights the bell when the organize menu picks by time, because they are one state', async () => {
      seedSessions()
      render(<Sidebar />)

      expect(screen.getByRole('button', { name: 'Task view' })).toHaveAttribute('aria-pressed', 'false')

      fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Organize sidebar' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'By time' }))

      expect(screen.getByRole('button', { name: 'Task view' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByTestId('sidebar-task-list')).toBeInTheDocument()
    })

    it('returns to the grouping that was in use, not to the default, when switched off', async () => {
      seedSessions()
      render(<Sidebar />)

      fireEvent.click(screen.getByRole('button', { name: 'Project menu' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Organize sidebar' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'By project' }))

      await act(async () => { toggleBell() })
      expect(screen.getByTestId('sidebar-task-list')).toBeInTheDocument()

      await act(async () => { toggleBell() })

      // 回到「按项目」，而不是悄悄把用户的选择重置成默认的 recentProject。
      expect(screen.queryByTestId('sidebar-task-list')).not.toBeInTheDocument()
      await waitFor(() => {
        expect(desktopUiPreferencesApiMock.updateSidebarPreferences).toHaveBeenLastCalledWith(
          expect.objectContaining({ projectOrganization: 'project' }),
        )
      })
    })

    it('keeps hidden projects hidden in the task view too', async () => {
      seedSessions()
      window.localStorage.setItem(PROJECT_HIDDEN_STORAGE_KEY, JSON.stringify(['/workspace/gamma']))

      render(<Sidebar />)
      await act(async () => { toggleBell() })

      expect(screen.getByRole('button', { name: /Today Session/ })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /This Month Session/ })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Ancient Session/ })).not.toBeInTheDocument()
    })

    it('opens and connects the session when a task row is clicked', async () => {
      seedSessions()
      render(<Sidebar />)
      await act(async () => { toggleBell() })

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Yesterday Session/ }))
      })

      expect(connectToSession).toHaveBeenCalledWith('yesterday-1')
      expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toContain('yesterday-1')
    })

    it('takes the bell out of reach while the sidebar is collapsed', () => {
      seedSessions()
      useUIStore.setState({ sidebarOpen: false } as Partial<ReturnType<typeof useUIStore.getState>>)

      render(<Sidebar />)

      // 折叠态不渲染会话列表，能聚焦或被读出来但切不动视图的铃铛只会让人点空。
      // `sidebar-copy--hidden` 只夹宽度和透明度，所以两条都得自己钉住。
      expect(screen.getByTestId('sidebar-task-view-toggle')).toHaveAttribute('tabindex', '-1')
      expect(screen.queryByRole('button', { name: 'Task view' })).not.toBeInTheDocument()
    })

    it('keeps the bell reachable once the sidebar is expanded again', () => {
      seedSessions()
      render(<Sidebar />)

      const bell = screen.getByRole('button', { name: 'Task view' })
      expect(bell).toBeInTheDocument()
      expect(bell).not.toHaveAttribute('tabindex', '-1')
    })
  })
})
