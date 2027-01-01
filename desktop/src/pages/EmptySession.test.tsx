import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import '@testing-library/jest-dom'
import { rawRecordDiagnosticEvent } from '../api/client'
import { endConnection } from '../api/connectionLifetime'
import { sessionCollaborationApi } from '../api/sessionCollaboration'
import { workflowsApi } from '../api/workflows'
import { t } from '../i18n'
import { PhoneWorkspace } from '../lib/phoneWorkspace'
import { setProviderIntent } from '../lib/runtimeSelection'
import type { SavedProvider } from '../types/provider'
import type { WorkspaceEvent, WorkspaceRequest } from '../../../src/shared/phoneWorkspace'
import { parseSlashCommand } from '../../../src/utils/slashCommandParsing'
import { ContentRouter } from '../components/layout/ContentRouter'

const originalRangeGetClientRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
const originalRangeGetBoundingClientRect = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')

const mocks = vi.hoisted(() => ({
  createSession: vi.fn(),
  discardPlaceholder: vi.fn(async (_id: string) => undefined),
  promptHistory: vi.fn<typeof sessionsApi.promptHistory>(),
  appendPrompt: vi.fn(async () => ({ ok: true })),
  optimizeDraft: vi.fn(),
  listSessions: vi.fn(),
  getGitInfo: vi.fn(),
  getRepositoryContext: vi.fn(),
  getMessages: vi.fn(),
  getSlashCommands: vi.fn(),
  listSkills: vi.fn(),
  draftCommands: vi.fn(),
  listAgents: vi.fn(),
  listReferences: vi.fn(),
  search: vi.fn(),
  browse: vi.fn(),
  getTasksForList: vi.fn(),
  resetTaskList: vi.fn(),
  getProviderAuthStatus: vi.fn(),
  wsClearHandlers: vi.fn(),
  wsConnect: vi.fn(),
  firstOpen: vi.fn(async (_id: string, _signal?: AbortSignal) => true),
  synchronized: vi.fn(() => true),
  wsOnMessage: vi.fn(),
  wsSend: vi.fn(),
  wsDisconnect: vi.fn(),
  dialogOpen: vi.fn(),
  webviewUnlisten: vi.fn(),
  isMobile: false,
  workspace: null as PhoneWorkspace | null,
  usePhoneSocket: false,
  isDesktopRuntime: false,
  voiceSupported: vi.fn(() => false),
  voiceStartRecording: vi.fn(),
  voiceTranscribe: vi.fn(),
  voiceCatalog: vi.fn(async () => ({
    supported: false,
    providers: [],
    preferences: { enabled: false, providerId: 'sensevoice-local', language: 'auto', downloadSource: 'auto', correctionEnabled: false, correctionProviderId: null, correctionModelId: null },
    limits: { maxAudioSeconds: 60, maxAudioBytes: 1_000_000 },
    correction: { defaultTarget: null, target: null },
  })),
}))

vi.mock('../lib/phoneWorkspace', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/phoneWorkspace')>(),
  getPhoneWorkspace: () => mocks.workspace,
  getPhoneTransport: () => mocks.usePhoneSocket ? mocks.workspace : null,
}))

vi.mock('./ActiveSession', () => ({ ActiveSession: () => null }))
vi.mock('../components/workbench/WorkspaceBrowserGuestLayer', () => ({ WorkspaceBrowserGuestLayer: () => null }))

vi.mock('../api/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/client')>(),
  rawRecordDiagnosticEvent: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../api/sessions', () => ({
  sessionsApi: {
    create: mocks.createSession,
    discardPlaceholder: mocks.discardPlaceholder,
    promptHistory: mocks.promptHistory,
    appendPrompt: mocks.appendPrompt,
    optimizeDraft: mocks.optimizeDraft,
    list: mocks.listSessions,
    getGitInfo: mocks.getGitInfo,
    getRepositoryContext: mocks.getRepositoryContext,
    getMessages: mocks.getMessages,
    getSlashCommands: mocks.getSlashCommands,
    getRecentProjects: async () => ({ projects: [] }),
  },
}))

vi.mock('@/api/voice', () => ({
  voiceApi: {
    catalog: mocks.voiceCatalog,
    transcribe: mocks.voiceTranscribe,
    providerStatus: vi.fn(),
    updatePreferences: vi.fn(),
    prepare: vi.fn(),
    cancelPrepare: vi.fn(),
    removeAssets: vi.fn(),
  },
}))

vi.mock('@/features/voiceInput/recorder', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/voiceInput/recorder')>()),
  isVoiceCaptureSupported: mocks.voiceSupported,
  startRecording: mocks.voiceStartRecording,
}))

vi.mock('../api/skills', () => ({
  skillsApi: {
    list: mocks.listSkills,
    commands: mocks.draftCommands,
  },
}))

vi.mock('../api/composerReferences', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/composerReferences')>(),
  composerReferencesApi: { list: mocks.listReferences },
}))

vi.mock('../api/agents', () => ({
  agentsApi: {
    list: mocks.listAgents,
  },
}))

vi.mock('../api/providers', () => ({
  providersApi: {
    authStatus: mocks.getProviderAuthStatus,
    list: vi.fn(() => { throw new Error('No provider list fixture') }),
  },
}))

vi.mock('../api/filesystem', () => ({
  filesystemApi: {
    search: mocks.search,
    browse: mocks.browse,
  },
}))

vi.mock('../api/cliTasks', () => ({
  cliTasksApi: {
    getTasksForList: mocks.getTasksForList,
    resetTaskList: mocks.resetTaskList,
  },
}))

vi.mock('../api/websocket', async importOriginal => {
  const { wsManager } = await importOriginal<typeof import('../api/websocket')>()
  const stub = {
    clearHandlers: mocks.wsClearHandlers,
    connect: mocks.wsConnect,
    isConnected: () => true,
    waitForInitialOpen: mocks.firstOpen,
    isSynchronized: mocks.synchronized,
    getDisconnectSignal: () => true,
    onConnectionState: vi.fn((_sessionId: string, handler: (state: string) => void) => {
      handler(mocks.workspace ? 'connected' : 'connecting')
      return () => {}
    }),
    onMessage: mocks.wsOnMessage,
    send: mocks.wsSend,
    disconnect: mocks.wsDisconnect,
  }
  return { get wsManager() { return mocks.usePhoneSocket ? wsManager : stub } }
})

vi.mock('../hooks/useMobileViewport', () => ({
  useMobileViewport: () => mocks.isMobile,
}))

vi.mock('../lib/desktopRuntime', () => ({
  isDesktopRuntime: () => mocks.isDesktopRuntime,
}))

vi.mock('@/components/composite/DirectoryPicker', async importOriginal => ({
  ...await importOriginal<typeof import('@/components/composite/DirectoryPicker')>(),
  RecentProjectsPanel: ({ value, onSelect }: { value: string; onSelect: (path: string) => void }) => (
    <button type="button" aria-label="Pick project" data-value={value} onClick={() => onSelect('/workspace/project')}>
      Pick project
    </button>
  ),
}))

// The launch controls' project editor is out of scope here; its folder field
// would pull the mocked picker module back in.
vi.mock('@/components/layout/ProjectEditorModal', () => ({
  ProjectEditorModal: () => null,
}))

vi.mock('../components/controls/PermissionModeSelector', async importOriginal => {
  const React = await vi.importActual<typeof import('react')>('react')
  const { PermissionModeSelector } = await importOriginal<typeof import('../components/controls/PermissionModeSelector')>()
  return {
    PermissionModeSelector: React.forwardRef<React.ComponentRef<typeof PermissionModeSelector>, React.ComponentProps<typeof PermissionModeSelector>>((props, ref) => {
      if (mocks.usePhoneSocket) return <PermissionModeSelector {...props} ref={ref} />
      const { compact, value, onChange, menuAlign } = props
      return (
        <button
          type="button"
          data-testid="permission-mode-selector"
          data-compact={compact ? 'true' : 'false'}
          data-menu-align={menuAlign}
          aria-label={`Permission mode: ${value ?? 'default'}`}
          onClick={() => onChange?.('auto')}
        >
          {value ?? 'default'}
        </button>
      )
    }),
  }
})

vi.mock('../components/controls/ModelSelector', async () => {
  const React = await vi.importActual<typeof import('react')>('react')
  return {
    ModelSelector: React.forwardRef<{ open: () => void }, { compact?: boolean; fluid?: boolean; runtimeKey?: string; disabled?: boolean }>(({ compact, fluid, runtimeKey, disabled }, ref) => {
      const [open, setOpen] = React.useState(false)
      // The picker drops its panel when session creation disables the trigger.
      React.useImperativeHandle(ref, () => ({ open: () => setOpen(!disabled) }), [disabled])
      React.useEffect(() => { if (disabled) setOpen(false) }, [disabled])
      return (
        <>
          <button type="button" disabled={disabled} data-testid="model-selector" data-runtime-key={runtimeKey} data-compact={compact ? 'true' : 'false'} data-fluid={fluid ? 'true' : 'false'}>
            Model
          </button>
          {open && <div data-testid="model-selector-dropdown">Model selector opened</div>}
        </>
      )
    }),
  }
})

import { EmptySession } from './EmptySession'
import { ChatInput } from '../components/chat/ChatInput'
import { ApiError } from '../api/client'
import { wsManager } from '../api/websocket'
import { useChatStore } from '../stores/chatStore'
import { installHiddenSessionRelease } from '../stores/hiddenSessionRelease'
import { useProviderStore } from '../stores/providerStore'
import { draftRuntimeKey, setSessionRuntimeOwner, useSessionRuntimeStore } from '../stores/sessionRuntimeStore'
import { useSessionStore } from '../stores/sessionStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useTabStore } from '../stores/tabStore'
import { useUIStore } from '../stores/uiStore'
import { useWorkbenchPreferences } from '../stores/workbenchPreferences'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { usePluginStore } from '../stores/pluginStore'
import { useWorkflowStore } from '../stores/workflowStore'
import type { PromptHistoryItem, RepositoryContextResult, sessionsApi } from '../api/sessions'
import { browserHost } from '../lib/desktopHost/browserHost'
import { AGENT_TEAMS_NOTICE_STORAGE_KEY } from '../lib/agentTeamsNotice'
import { getComposerElement, getComposerText, getComposerView, setComposerSelection, setComposerText } from '../components/chat/composerTestUtils'
import { useVoiceInputStore } from '../stores/voiceInputStore'

function okRepositoryContext(overrides: Partial<RepositoryContextResult> = {}): RepositoryContextResult {
  return {
    state: 'ok',
    workDir: '/workspace/project',
    repoRoot: '/workspace/project',
    repoName: 'project',
    currentBranch: 'main',
    defaultBranch: 'main',
    dirty: false,
    branches: [{
      name: 'main',
      current: true,
      local: true,
      remote: false,
      checkedOut: true,
      worktreePath: '/workspace/project',
    }],
    worktrees: [{
      path: '/workspace/project',
      branch: 'main',
      current: true,
    }],
    ...overrides,
  }
}

function notGitRepositoryContext(): RepositoryContextResult {
  return {
    state: 'not_git_repo',
    workDir: '/workspace/project',
    repoRoot: null,
    repoName: null,
    currentBranch: null,
    defaultBranch: null,
    dirty: false,
    branches: [],
    worktrees: [],
  }
}

// A test can still be waiting for session creation. Finish only the lookups
// started by the draft and its menus, after checking the immediate UI.
async function finishDraftLoads() {
  const lookups = [
    ...mocks.listReferences.mock.results,
    ...mocks.listAgents.mock.results,
    ...mocks.listSkills.mock.results,
    ...mocks.draftCommands.mock.results,
  ]
  await act(async () => {
    await Promise.all(lookups.map(result => result.value))
  })
}

/** Opens the run-location pill's menu. */
async function openLaunchMenu() {
  fireEvent.click(await screen.findByRole('button', { name: /^Location/ }))
}

/**
 * Picks the mocked project. The directory list is no longer a standing button
 * on a bar under the composer — it is a view of the run-location pill's menu,
 * which a fresh session opens directly onto.
 */
async function pickProject() {
  await openLaunchMenu()
  fireEvent.click(await screen.findByRole('button', { name: 'Pick project' }))
  // Picking a repo holds the menu open on the root view, where the branch and
  // worktree rows have just appeared. Close it so callers start from a clean
  // slate and open it themselves when they mean to.
  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => {
    expect(screen.queryByRole('menu', { name: 'Location' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pick project' })).not.toBeInTheDocument()
  })
}

// The Agent mode is a row of the "+" menu: open it, pick the segment, close it.
function chooseMode(mode: 'Standard' | 'Lean') {
  fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
  fireEvent.click(screen.getByRole('radio', { name: mode }))
  fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
}

describe('EmptySession', () => {
  const initialSessionState = useSessionStore.getInitialState()
  const initialChatState = useChatStore.getInitialState()
  const initialTabState = useTabStore.getInitialState()
  const initialWorkspaceState = useWorkspaceStore.getInitialState()
  const initialRuntimeState = useSessionRuntimeStore.getInitialState()
  const initialUiState = useUIStore.getInitialState()
  const initialPluginState = usePluginStore.getInitialState()
  const initialProviderState = useProviderStore.getInitialState()
  const initialWorkflowState = useWorkflowStore.getInitialState()

  beforeEach(() => {
    vi.clearAllMocks()
    // ProseMirror selection scrolling needs geometry APIs absent in jsdom.
    Object.defineProperties(Range.prototype, {
      getClientRects: { configurable: true, value: () => [] },
      getBoundingClientRect: { configurable: true, value: () => ({
        x: 0, y: 0, top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0,
        toJSON: () => ({}),
      }) },
    })
    mocks.isMobile = false
    mocks.workspace = null
    mocks.isDesktopRuntime = false
    // Fixtures reuse draft-session. End its previous connection so pending
    // titles and directory changes cannot override the next fixture's list.
    endConnection()
    mocks.voiceSupported.mockReturnValue(false)
    useVoiceInputStore.setState({ catalog: null, loading: false, error: null })
    useSettingsStore.setState({ locale: 'en', activeProviderName: null, permissionMode: 'default', leanModeEnabled: false })
    useSessionStore.setState(initialSessionState, true)
    useChatStore.setState(initialChatState, true)
    useTabStore.setState(initialTabState, true)
    useWorkspaceStore.setState(initialWorkspaceState, true)
    useSessionRuntimeStore.setState(initialRuntimeState, true)
    useUIStore.setState(initialUiState, true)
    usePluginStore.setState(initialPluginState, true)
    useProviderStore.setState(initialProviderState, true)
    useWorkflowStore.setState(initialWorkflowState, true)

    mocks.createSession.mockResolvedValue({ sessionId: 'draft-session' })
    mocks.getGitInfo.mockResolvedValue(null)
    mocks.getRepositoryContext.mockResolvedValue(okRepositoryContext())
    mocks.listSessions.mockResolvedValue({
      sessions: [{
        id: 'draft-session',
        title: 'New Session',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      total: 1,
    })
    mocks.getMessages.mockResolvedValue({ messages: [] })
    mocks.getSlashCommands.mockResolvedValue({ commands: [] })
    mocks.listSkills.mockResolvedValue({ skills: [] })
    mocks.draftCommands.mockResolvedValue({ commands: [] })
    mocks.listAgents.mockResolvedValue({ activeAgents: [], allAgents: [] })
    mocks.listReferences.mockResolvedValue({ plugins: [], skills: [] })
    mocks.search.mockResolvedValue({
      currentPath: '/workspace/project',
      parentPath: null,
      query: '',
      entries: [],
    })
    mocks.browse.mockResolvedValue({ currentPath: '/workspace/project', parentPath: null, entries: [] })
    mocks.getTasksForList.mockResolvedValue({ tasks: [] })
    mocks.resetTaskList.mockResolvedValue(undefined)
    mocks.getProviderAuthStatus.mockResolvedValue({
      hasAuth: true,
      source: 'agentmates-provider',
    })
  })

  afterEach(() => {
    cleanup()
    for (const [name, descriptor] of [
      ['getClientRects', originalRangeGetClientRects],
      ['getBoundingClientRect', originalRangeGetBoundingClientRect],
    ] as const) {
      if (descriptor) Object.defineProperty(Range.prototype, name, descriptor)
      else Reflect.deleteProperty(Range.prototype, name)
    }
    Reflect.deleteProperty(window, 'desktopHost')
    useSessionStore.setState(initialSessionState, true)
    useChatStore.setState(initialChatState, true)
    useTabStore.setState(initialTabState, true)
    useWorkspaceStore.setState(initialWorkspaceState, true)
    useSessionRuntimeStore.setState(initialRuntimeState, true)
    useUIStore.setState(initialUiState, true)
    usePluginStore.setState(initialPluginState, true)
    useProviderStore.setState(initialProviderState, true)
    useWorkflowStore.setState(initialWorkflowState, true)
  })

  it('drops a starter into the draft and keeps what was already typed', async () => {
    render(<EmptySession />)

    const starters = screen.getByRole('group', { name: 'Suggestions' })
    fireEvent.click(within(starters).getByRole('button', { name: 'Fix the failing tests' }))
    await waitFor(() => expect(getComposerText()).toBe('Fix the failing tests'))

    // A second pick appends on a new line rather than replacing the draft.
    fireEvent.click(within(starters).getByRole('button', { name: 'Build a new feature' }))
    await waitFor(() => expect(getComposerText()).toBe('Fix the failing tests\nBuild a new feature'))
  })

  const phoneProvider = {
    id: 'ready', name: 'Ready', presetId: 'custom', baseUrl: 'https://fixture.invalid', apiKey: '',
    apiFormat: 'anthropic' as const, hasApiKey: true, models: { main: 'ready-model', haiku: '', sonnet: '', opus: '' },
  }
  const pairedAccount = {
    ...phoneProvider, id: 'catalog', name: 'Catalog', hasApiKey: false, hasModelCatalog: true, presetId: 'zhipuglm',
  }

  async function confirmFirstRuntime(sessionId: string) {
    const config = mocks.wsSend.mock.calls[0]![1]
    expect(config).toMatchObject({ type: 'set_runtime_config', preserveProvider: true })
    const { providerId, modelId, effortLevel, runtimeRequestId } = config
    expect(runtimeRequestId).toEqual(expect.any(String))
    await act(async () => {
      mocks.wsOnMessage.mock.lastCall![1]({
        type: 'runtime_config_applied', providerId, modelId, effortLevel, configVersion: 1,
      })
    })
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
    await act(async () => {
      mocks.wsOnMessage.mock.lastCall![1]({
        type: 'runtime_config_applied', providerId, modelId, effortLevel, runtimeRequestId, configVersion: 1,
      })
    })
  }

  function phoneDrafts(projectRoot?: string) {
    const workspace = new PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = projectRoot
    workspace.remote = !projectRoot
    mocks.workspace = workspace
    mocks.isMobile = true
    useSettingsStore.setState({ agentTeamsEnabled: true })
    useProviderStore.setState({ providers: [phoneProvider], activeId: phoneProvider.id, hasLoadedProviders: true })
    return workspace
  }

  async function openDraft(origin: string) {
    await act(async () => useUIStore.getState().startNewSessionDraft(origin))
  }

  it('returns from a named project to the same default Android draft and its original model', async () => {
    const workspace = phoneDrafts('/projects')
    render(<ContentRouter />)
    setComposerText('default notes')
    const selection = { providerId: phoneProvider.id, modelId: phoneProvider.models.main }
    const key = screen.getByTestId('model-selector').dataset.runtimeKey!
    act(() => useSessionRuntimeStore.getState().setSelection(key, selection))
    expect(workspace.getProjectDraft('/projects')?.input).toBe('default notes')
    expect(workspace.getProjectDraft('')).toBeUndefined()
    fireEvent.click(screen.getByRole('button', { name: 'Default project' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Project name' }), { target: { value: 'Beta' } })
    fireEvent.click(screen.getByRole('button', { name: 'Open project' }))
    setComposerText('Beta notes')
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }))
    const defaultProject = await screen.findByRole('option', { name: 'Default project' })
    await act(async () => { fireEvent.click(defaultProject) })
    expect(getComposerText()).toBe('default notes')
    expect(screen.getByTestId('model-selector').dataset.runtimeKey).toBe(key)
    expect(useSessionRuntimeStore.getState().selections[key]).toMatchObject(selection)
    expect(workspace.getProjectDraft('/projects/Beta')?.input).toBe('Beta notes')
    expect(useUIStore.getState().newSessionDraft?.origin).toBe('/projects')
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it('uses the local picker to reopen old unassigned drafts alongside a newer default draft', async () => {
    const workspace = phoneDrafts('/projects')
    workspace.saveNewDraft({ input: 'old', origin: '', workDir: '/projects', team: false, attachments: [] }, '')
    workspace.saveNewDraft({ input: 'new', workDir: '/projects', team: false, attachments: [] }, '/projects')
    render(<ContentRouter />)
    expect(getComposerText()).toBe('new')
    fireEvent.click(screen.getByRole('button', { name: 'Default project' }))
    const unassigned = await screen.findByRole('button', { name: 'Draft without a project' })
    await act(async () => { fireEvent.click(unassigned) })
    expect(getComposerText()).toBe('old')
    expect(workspace.getProjectDraft('/projects')?.input).toBe('new')
  })

  it('reopens an inactive default Android draft when starting in the local root', async () => {
    const workspace = phoneDrafts('/projects')
    workspace.saveNewDraft({ input: 'notes', workDir: '/projects', team: false, attachments: [] }, '/projects')
    workspace.saveNewDraft({ input: 'other', workDir: '/projects/Other', team: false, attachments: [] }, '/projects/Other')
    workspace.saveNewDraft(undefined, '/projects/Other')
    await act(async () => { render(<ContentRouter />) })
    expect(getComposerText()).toBe('notes')
    expect(workspace.newDraft?.input).toBe('notes')
  })

  it('opens independent unsent projects from the local picker before either has a session', async () => {
    const workspace = phoneDrafts('/projects')
    render(<ContentRouter />)
    fireEvent.click(screen.getByRole('button', { name: 'Default project' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Project name' }), { target: { value: 'Alpha' } })
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    setComposerText('draft Alpha')
    expect(workspace.getProjectDraft('/projects/Alpha')?.input).toBe('draft Alpha')

    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Project name' }), { target: { value: 'Beta' } })
    fireEvent.click(screen.getByRole('button', { name: 'Open project' }))
    expect(getComposerText()).toBe('')
    setComposerText('draft Beta')
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }))
    const alpha = await screen.findByRole('option', { name: 'Alpha' })
    await act(async () => { fireEvent.click(alpha) })
    expect(getComposerText()).toBe('draft Alpha')
    expect(workspace.getProjectDraft('/projects/Beta')?.input).toBe('draft Beta')
    expect(workspace.getProjectDraft('')).toBeUndefined()
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it.each([true, false])('restores all Android project draft fields after A/B/A and reactivates A (local=%s)', async local => {
    const workspace = phoneDrafts(local ? '/projects' : undefined)
    const a = '/projects/A'
    const b = '/projects/B'
    workspace.saveNewDraft({
      input: 'inspect @notes.md', workDir: a, team: true,
      attachments: [{ id: 'file1', type: 'file', name: 'guide.md', data: 'data:text/plain;base64,YQ==' }],
      mentions: [{ label: 'notes.md', path: a + '/notes.md', tokenOrdinal: 0, isDirectory: false }],
    }, a)
    render(<ContentRouter />)
    expect(getComposerText()).toBe('inspect @notes.md')
    fireEvent.click(screen.getByRole('button', { name: 'Fix the failing tests' }))
    await openDraft(b)
    expect(getComposerText()).toBe('')
    expect(screen.queryByText('guide.md')).toBeNull()
    expect(document.querySelector('.composer-mention')).toBeNull()
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
    setComposerText('only B')

    await openDraft(a)
    expect(getComposerText()).toBe('inspect @notes.md\nFix the failing tests')
    expect(screen.getByText('guide.md')).toBeVisible()
    expect(document.querySelector('.composer-mention')).toHaveAttribute('data-mention-path', a + '/notes.md')
    expect(screen.getByTestId('agent-team-chip')).toBeVisible()
    expect(workspace.newDraft?.input).toBe(getComposerText())
    expect(workspace.getProjectDraft(b)?.input).toBe('only B')
    await openDraft(b)
    expect(getComposerText()).toBe('only B')
    setComposerText('')
    expect(workspace.getProjectDraft(b)).toBeUndefined()
    expect(workspace.newDraft).toBeUndefined()
    expect(workspace.getProjectDraft(a)?.attachments[0]?.name).toBe('guide.md')
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it('uses the model and effort selected in each Android project after A/B/A and moves only the submitted choice', async () => {
    phoneDrafts('/projects')
    const another = { ...phoneProvider, id: 'another', name: 'Another', models: { ...phoneProvider.models, main: 'second' } }
    useProviderStore.setState({ providers: [phoneProvider, another] })
    const a = { providerId: phoneProvider.id, modelId: phoneProvider.models.main, effortLevel: 'high' as const }
    const b = { providerId: another.id, modelId: another.models.main, effortLevel: 'low' as const }
    const runtime = useSessionRuntimeStore.getState()
    const picker = () => screen.getByTestId('model-selector').dataset.runtimeKey!
    await openDraft('/projects/A')
    render(<ContentRouter />)
    setComposerText('send A')
    const aKey = picker()
    act(() => runtime.setSelection(aKey, a))
    await openDraft('/projects/B')
    setComposerText('keep B')
    const bKey = picker()
    expect(useSessionRuntimeStore.getState().selections[bKey]).toBeUndefined()
    act(() => runtime.setSelection(bKey, b))
    await openDraft('/projects/A')
    expect(picker()).toBe(aKey)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
    expect(mocks.getProviderAuthStatus).toHaveBeenCalledExactlyOnceWith(a.providerId)
    expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', { type: 'set_runtime_config', ...a })
    expect(useSessionRuntimeStore.getState().selections).toMatchObject({ 'draft-session': a, [bKey]: b })
    expect(useSessionRuntimeStore.getState().selections[aKey]).toBeUndefined()
  })

  it('marks a restored Android draft as edited on Run while tab restoration is pending', async () => {
    const workspace = phoneDrafts('/projects')
    const a = '/projects/A'
    workspace.saveNewDraft({ input: 'check this', workDir: a, attachments: [], mentions: [], team: false }, a)
    const noteDraftInput = vi.fn(useTabStore.getState().noteDraftInput)
    useTabStore.setState({
      noteDraftInput,
      pendingRestore: {
        workspace, initialDraft: workspace.newDraft,
        openTabs: [{ sessionId: 'other', title: 'Other' }], activeTabId: 'other',
      },
    })
    render(<ContentRouter />)
    expect(getComposerText()).toBe('check this')
    expect(noteDraftInput).not.toHaveBeenCalled()
    expect(useTabStore.getState().pendingRestore?.draftEdited).not.toBe(true)

    let finish!: () => void
    mocks.createSession.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ sessionId: 'draft-session' })
    }))
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(finish).toBeTypeOf('function'))
    const pending = useTabStore.getState().pendingRestore
    await act(async () => finish())
    expect(noteDraftInput).toHaveBeenCalledOnce()
    expect(noteDraftInput).toHaveBeenCalledBefore(mocks.createSession)
    expect(pending?.draftEdited).toBe(true)
    expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', expect.objectContaining({ content: 'check this' }))
  })

  it('keeps Android origin A when changing its send target to B, including on cold restore and send', async () => {
    const workspace = phoneDrafts('/projects')
    mocks.createSession.mockResolvedValueOnce({ sessionId: 'redirected-project' })
    const a = '/projects/A'
    const b = '/projects/B'
    workspace.saveNewDraft({ input: 'only B', workDir: b, attachments: [], mentions: [], team: false }, b)
    await openDraft(a)
    const first = render(<ContentRouter />)
    setComposerText('from A')
    const composer = getComposerElement()
    fireEvent.click(screen.getByRole('button', { name: 'A' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Project name' }), { target: { value: 'B' } })
    fireEvent.click(screen.getByRole('button', { name: 'Use current draft here' }))
    await openDraft(a)
    expect(getComposerElement()).toBe(composer)
    expect(workspace.getProjectDraft(b)?.input).toBe('only B')
    expect(workspace.getProjectDraft(a)).toMatchObject({ input: 'from A', workDir: b })
    await openDraft(b)
    expect(getComposerText()).toBe('only B')
    await openDraft(a)
    first.unmount()
    useUIStore.setState({ newSessionDraft: null })
    render(<ContentRouter />)
    expect(getComposerText()).toBe('from A')
    expect(screen.getByRole('button', { name: 'B' })).toBeVisible()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ workDir: b }))
    expect(mocks.wsSend).toHaveBeenCalledWith('redirected-project', expect.objectContaining({ content: 'from A' }))
    expect(workspace.getProjectDraft(a)).toBeUndefined()
    expect(workspace.getProjectDraft(b)?.input).toBe('only B')
  })

  it('keeps an Android team-only draft with no selected directory distinct from the filesystem root', async () => {
    const workspace = phoneDrafts()
    workspace.saveNewDraft({ input: '', workDir: '', attachments: [], mentions: [], team: true }, '')
    render(<ContentRouter />)
    expect(screen.getByTestId('agent-team-chip')).toBeVisible()
    await openDraft('/')
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
    setComposerText('root')
    await openDraft('')
    expect(getComposerText()).toBe('')
    expect(screen.getByTestId('agent-team-chip')).toBeVisible()
    expect(useUIStore.getState().newSessionDraft?.hasContent).toBe(true)
    expect(workspace.getProjectDraft('/')?.input).toBe('root')
  })

  it('restores a paired Android project with an explicitly cleared send directory', async () => {
    const workspace = phoneDrafts()
    const origin = 'C:\\Dev\\Notes'
    workspace.saveNewDraft({ input: 'no target', origin, workDir: '', attachments: [], mentions: [], team: false }, origin)
    await openDraft('c:/dev/notes/')
    render(<ContentRouter />)
    expect(getComposerText()).toBe('no target')
    expect(useUIStore.getState().newSessionDraft?.workDir).toBe('')
    expect(mocks.draftCommands).toHaveBeenCalledWith(undefined, false)
    await openDraft('')
    expect(getComposerText()).toBe('')
    expect(workspace.getProjectDraft(origin)?.input).toBe('no target')
  })

  it('leaves an inactive Android draft unopened after clearing the active project until explicitly selected', async () => {
    const workspace = phoneDrafts()
    const unselected = { input: 'no folder', workDir: '', team: false, attachments: [], extra: { source: 'old' } }
    workspace.saveNewDraft(unselected, '')
    workspace.saveNewDraft({ input: 'to clear', workDir: '/project', team: false, attachments: [] }, '/project')
    workspace.saveNewDraft(undefined, '/project')
    render(<ContentRouter />)
    expect(getComposerText()).toBe('')
    expect(workspace.newDraft).toBeUndefined()
    await openDraft('')
    expect(getComposerText()).toBe('no folder')
    setComposerText('updated')
    expect(workspace.newDraft).toMatchObject({ input: 'updated', extra: unselected.extra })
  })

  it('keeps a legacy Android draft missing its directory separate from an explicit device root', async () => {
    const workspace = phoneDrafts('/projects')
    const started = workspace.start()
    onTestFinished(() => { window.dispatchEvent(new Event('pagehide')) })
    window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      type: 'welcome', name: 'Local', projectRoot: '/projects',
      composer: JSON.stringify({ input: 'legacy' }),
    }) }))
    await started
    render(<ContentRouter />)
    expect(getComposerText()).toBe('legacy')
    expect(workspace.getProjectDraft('')?.workDir).toBe('/projects')
    await openDraft('/projects')
    expect(getComposerText()).toBe('')
    setComposerText('root')
    await openDraft('')
    expect(getComposerText()).toBe('legacy')
    expect(workspace.getProjectDraft('/projects')?.input).toBe('root')
  })

  it.each(['B', 'reopened A', 'edited A'])('keeps the newer Android draft in %s when an old creation completes', async current => {
    const workspace = phoneDrafts('/projects')
    let complete!: (value: { sessionId: string }) => void
    mocks.createSession.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    await openDraft('/projects/A')
    render(<ContentRouter />)
    setComposerText('submitted')
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))
    if (current !== 'edited A') {
      await openDraft('/projects/B')
      setComposerText('new B')
      if (current === 'reopened A') await openDraft('/projects/A')
    }
    if (current !== 'B') setComposerText('new A')
    await act(async () => complete({ sessionId: 'old-task' }))
    expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toEqual([
      ['old-task', expect.objectContaining({ content: 'submitted' })],
    ])
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(getComposerText()).toBe(current === 'B' ? 'new B' : 'new A')
    expect(workspace.newDraft?.input).toBe(getComposerText())
    expect(workspace.getProjectDraft('/projects/A')?.input).toBe(current === 'B' ? undefined : 'new A')
    if (current !== 'edited A') expect(workspace.getProjectDraft('/projects/B')?.input).toBe('new B')
  })

  it.each([
    { local: true, input: '/doctor', message: 'This CLI or platform does not support this action.' },
    { local: false, input: '/memory', message: 'Change on the computer' },
    { local: true, input: '/context', message: 'No active session selected.' },
    { local: false, input: '/status', message: 'No active session selected.' },
    { local: false, input: '/cost', message: 'No active session selected.' },
  ])('keeps a blocked phone command and attachments in the retained draft ($input)', async ({ local, input, message }) => {
    const workspace = new PhoneWorkspace({ postMessage: vi.fn() })
    if (local) workspace.projectRoot = '/app/project'
    workspace.newDraft = {
      input, workDir: workspace.projectRoot ?? '', mentions: [], team: false,
      attachments: [{ id: 'note', type: 'file', name: 'note.md', data: 'data:text/plain;base64,YQ==' }],
    }
    mocks.workspace = workspace
    useUIStore.getState().startNewSessionDraft()
    await act(async () => {
      render(<EmptySession draftRevision={useUIStore.getState().newSessionDraft!.revision} />)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    expect(getComposerText()).toBe(input)
    expect(workspace.newDraft).toMatchObject({ input, attachments: [{ name: 'note.md' }] })
    expect(useUIStore.getState().toasts.at(-1)?.message).toBe(message)
    expect(useUIStore.getState().pendingSettingsTab).toBeNull()
    expect(useTabStore.getState().activeTabId).not.toBe('__settings__')
    expect(mocks.getProviderAuthStatus).not.toHaveBeenCalled()
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it.each([
    { input: '/plugins', tab: 'plugins' },
    { input: '/skills', tab: 'skills' },
  ])('opens reachable Android settings for $input while retaining the project attachment', async ({ input, tab }) => {
    const workspace = phoneDrafts()
    workspace.saveNewDraft({
      input, workDir: '/project', mentions: [], team: false,
      attachments: [{ id: 'note', type: 'file', name: 'note.md', data: 'data:text/plain;base64,YQ==' }],
    }, '/project')
    useUIStore.getState().startNewSessionDraft()
    render(<EmptySession draftRevision={useUIStore.getState().newSessionDraft!.revision} />)
    const run = screen.getByRole('button', { name: 'Run' })
    await waitFor(() => expect(run).toBeEnabled())
    fireEvent.click(run)
    expect(useUIStore.getState().pendingSettingsTab).toBe(tab)
    expect(useTabStore.getState().activeTabId).toBe('__settings__')
    expect(workspace.getProjectDraft('/project')).toMatchObject({ input: '', attachments: [{ name: 'note.md' }] })
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('filters phone command results without replacing a blocked command with a similar project command on Enter', async () => {
    mocks.workspace = Object.assign(new PhoneWorkspace({ postMessage: vi.fn() }), { projectRoot: '/app/project' })
    mocks.draftCommands.mockResolvedValue({ commands: [
      { name: 'doctor', description: 'Desktop diagnostics', kind: 'command' },
      { name: 'doctor-notes', description: 'Check notes', kind: 'command', source: 'project' },
    ] })
    useSettingsStore.setState({ chatSendBehavior: 'enter' })
    render(<EmptySession />)
    setComposerText('/doctor')
    expect(await screen.findByRole('option', { name: '/doctor-notes' })).toBeVisible()
    expect(screen.queryByRole('option', { name: '/doctor' })).toBeNull()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(getComposerText()).toBe('/doctor')
    expect(useUIStore.getState().toasts.at(-1)?.type).toBe('info')
    expect(mocks.createSession).not.toHaveBeenCalled()

    setComposerText('/config')
    fireEvent.click(screen.getByRole('option', { name: '/config' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
    expect(useUIStore.getState().pendingSettingsTab).toBe('general')
    expect(useTabStore.getState().activeTabId).toBe('__settings__')
    expect(getComposerText()).toBe('')
  })

  it('lists only reachable phone commands in draft help and keeps the model picker usable', async () => {
    mocks.workspace = new PhoneWorkspace({ postMessage: vi.fn() })
    render(<EmptySession />)
    const run = screen.getByRole('button', { name: 'Run' })
    setComposerText('/help')
    fireEvent.click(run)
    expect(await screen.findByText('/config')).toBeVisible()
    expect(screen.getByText('/plugin')).toBeVisible()
    expect(screen.getByText('/skills')).toBeVisible()
    for (const command of ['/doctor', '/memory', '/mcp', '/save-workflow', '/btw', '/status', '/cost', '/context']) {
      expect(screen.queryByText(command)).toBeNull()
    }
    setComposerText('/model')
    fireEvent.click(run)
    expect(await screen.findByTestId('model-selector-dropdown')).toBeVisible()
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it.each([
    { local: true, deleted: false, explicit: true },
    { local: true, deleted: false, explicit: false },
    { local: true, deleted: true, explicit: true },
    { local: false, deleted: true, explicit: true },
  ])('keeps a stale Android draft until the user chooses its provider again (%j)', async ({ local, deleted, explicit }) => {
    mocks.isMobile = true
    phoneDrafts(local ? '/app/project' : undefined)
    const sessionId = `reselected-${local}-${deleted}-${explicit}`
    mocks.createSession.mockResolvedValue({ sessionId })
    const old = { ...phoneProvider, id: 'old', name: 'Old', hasApiKey: false, apiFormat: 'openai_chat' as const }
    useProviderStore.setState({
      hasLoadedProviders: true,
      providers: deleted ? [phoneProvider] : [old, phoneProvider],
      activeId: explicit ? phoneProvider.id : old.id,
    })
    const runtime = useSessionRuntimeStore.getState()
    if (explicit) runtime.setSelection('__draft__', { providerId: old.id, modelId: 'old-model' })
    render(<EmptySession />)
    setComposerText('keep my draft', 13)
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    expect(await screen.findByTestId('model-selector-dropdown')).toBeInTheDocument()
    expect(getComposerText()).toBe('keep my draft')
    expect(mocks.getProviderAuthStatus).not.toHaveBeenCalled()
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()

    act(() => runtime.setSelection('__draft__', { providerId: phoneProvider.id, modelId: phoneProvider.models.main }))
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith(sessionId,
      expect.objectContaining({ type: 'user_message', content: 'keep my draft' })))
    expect(mocks.getProviderAuthStatus).toHaveBeenCalledExactlyOnceWith(phoneProvider.id)
    expect(mocks.createSession).toHaveBeenCalledTimes(1)
    expect(mocks.wsSend.mock.calls[0]?.[1]).toMatchObject({
      type: 'set_runtime_config', providerId: phoneProvider.id, modelId: phoneProvider.models.main,
    })
    expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toHaveLength(1)
  })

  it('restores the retained Android draft in its project and clears it only after successful creation', async () => {
    const post = vi.fn()
    const workspace = new PhoneWorkspace({ postMessage: data => post(JSON.parse(data)) })
    workspace.projectRoot = '/app/project'
    workspace.newDraft = {
      input: 'inspect @notes.md', workDir: '/app/project/Notes', team: true,
      attachments: [{ id: 'file1', type: 'file', name: 'guide.md', data: 'data:text/plain;base64,YQ==' }],
      mentions: [{ label: 'notes.md', path: '/app/project/Notes/notes.md', tokenOrdinal: 0, isDirectory: false }],
    }
    mocks.workspace = workspace
    mocks.isMobile = true
    useSettingsStore.setState({ agentTeamsEnabled: true })
    useProviderStore.setState({ providers: [phoneProvider], activeId: phoneProvider.id, hasLoadedProviders: true })
    useUIStore.getState().startNewSessionDraft()
    const draft = useUIStore.getState().newSessionDraft!
    render(<EmptySession draftRevision={draft.revision} />)
    expect(getComposerText()).toBe('inspect @notes.md')
    expect(document.querySelector('.composer-mention')).toHaveAttribute('data-mention-path', '/app/project/Notes/notes.md')
    expect(screen.getByRole('button', { name: 'Notes' })).toBeVisible()
    expect(screen.getByText('guide.md')).toBeVisible()
    expect(mocks.createSession).not.toHaveBeenCalled()
    mocks.createSession.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ sessionId: 'restored-draft' })
    const run = screen.getByRole('button', { name: 'Run' })
    await act(async () => { fireEvent.click(run) })
    expect(workspace.newDraft?.input).toBe('inspect @notes.md')
    expect(mocks.wsSend).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(run) })
    const sent = mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
    expect(sent).toHaveLength(1)
    expect(sent[0]![1].content).toContain('@"/app/project/Notes/notes.md"')
    expect(sent[0]![1].content).toContain('Agent Team')
    expect(sent[0]![1].attachments[0].name).toBe('guide.md')
    expect(workspace.newDraft).toBeUndefined()
    const handoff = post.mock.calls.at(-1)![0]
    expect(handoff).toMatchObject({ type: 'sessionDraft', sessionId: 'restored-draft', fromProject: '/app/project/Notes' })
    expect(handoff).not.toHaveProperty('attachments')
    expect(JSON.parse(handoff.composer)).toMatchObject({ input: 'inspect @notes.md', agentTeam: true, pendingFirstSend: sent[0]![1].content })
    expect(workspace.getProjectDraft('/app/project/Notes')).toBeUndefined()
    expect(workspace.getSessionDraft('restored-draft')).toBeUndefined()
    expect(workspace.getPendingFirstDraft('restored-draft')?.attachments[0]?.name).toBe('guide.md')
    expect(post.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.wsSend.mock.invocationCallOrder.at(-1)!)
  })

  describe('durable Android creation', () => {
    const origin = '/projects/A'
    const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const run = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
    const sent = () => mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')

    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>(done => { resolve = done })
      return { promise, resolve }
    }

    async function start(paired = false) {
      const workspace = phoneDrafts(paired ? undefined : '/projects')
      if (paired) {
        useProviderStore.setState({ providers: [pairedAccount], activeId: pairedAccount.id })
        useSessionRuntimeStore.getState().setSelection(draftRuntimeKey(origin), {
          providerId: pairedAccount.id, modelId: pairedAccount.models.main,
        })
      }
      workspace.connected = true
      workspace.durableDrafts = true
      const flush = vi.spyOn(workspace, 'flushDrafts').mockResolvedValue(true)
      mocks.createSession.mockResolvedValue({ sessionId })
      await openDraft(origin)
      let view!: ReturnType<typeof render>
      await act(async () => { view = render(<ContentRouter />) })
      setComposerText('create once')
      return { workspace, flush, view }
    }

    afterEach(() => {
      mocks.createSession.mockReset()
    })

    it.each(['unchanged', 'during ACK', 'during flush'])('commits the paired draft only for the confirmed selection (%s)', async change => {
      const { workspace, flush } = await start(true)
      await run()
      expect(flush).toHaveBeenCalledOnce()
      expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('create once')
      const writing = deferred<boolean>()
      flush.mockReturnValueOnce(writing.promise)
      const replaceSelection = () => {
        const runtime = useSessionRuntimeStore.getState()
        runtime.setSelection(sessionId, { ...runtime.selections[sessionId]! })
      }
      if (change === 'during ACK') {
        const unsubscribe = useChatStore.subscribe(({ sessions }) => {
          if (!sessions[sessionId]?.confirmedRuntime) return
          unsubscribe()
          replaceSelection()
        })
        onTestFinished(unsubscribe)
      }
      await confirmFirstRuntime(sessionId)
      expect(flush).toHaveBeenCalledTimes(change === 'during ACK' ? 1 : 2)
      expect(sent()).toEqual([])
      await act(async () => {
        if (change === 'during flush') replaceSelection()
        writing.resolve(true)
      })
      if (change === 'unchanged') {
        expect(sent()).toEqual([[sessionId, expect.objectContaining({ content: 'create once' })]])
      } else {
        expect(sent()).toEqual([])
        expect(useChatStore.getState().getSession(sessionId).composerDraft?.input).toBe('create once')
      }
    })

    it('gates create and the first frame on their own native acknowledgements', async () => {
      const messages: WorkspaceRequest[] = []
      const workspace = new PhoneWorkspace({ postMessage: data => messages.push(JSON.parse(data)) })
      const receive = (event: WorkspaceEvent) => window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
      const ready = workspace.start()
      onTestFinished(() => { window.dispatchEvent(new Event('pagehide')) })
      receive({
        type: 'welcome', name: 'Fixture', durableDrafts: true, projectRoot: '/projects', activeDraft: origin,
        drafts: { [origin]: {
          composer: JSON.stringify({ input: 'first frame', workDir: origin, team: false }),
          attachments: JSON.stringify([{ id: 'note', type: 'file', name: 'a.md', data: 'data:text/plain;base64,YQ==' }]),
        } },
      })
      await ready
      mocks.workspace = workspace
      mocks.createSession.mockResolvedValue({ sessionId })
      useProviderStore.setState({ providers: [phoneProvider], activeId: phoneProvider.id, hasLoadedProviders: true })
      await act(async () => { render(<ContentRouter />) })
      await run()
      await run()
      const requests = () => messages.filter(message => message.type === 'flushDrafts')
      expect(requests()).toHaveLength(1)
      const requestId = workspace.getProjectDraft(origin)?.pendingCreationId
      expect(requestId).toBeTruthy()
      expect(mocks.createSession).not.toHaveBeenCalled()
      const ack = (id: number) => act(async () => { receive({ type: 'response', id, status: 204 }) })
      await ack(requests()[0]!.id)
      expect(mocks.createSession).toHaveBeenCalledExactlyOnceWith({ requestId, permissionMode: 'default', workDir: origin })
      expect(requests()).toHaveLength(2)
      expect(messages).toContainEqual(expect.objectContaining({ type: 'sessionDraft', sessionId, fromProject: origin }))
      await ack(requests()[0]!.id)
      expect(sent()).toEqual([])
      await ack(requests()[1]!.id)
      expect(sent()).toEqual([[sessionId, expect.objectContaining({
        content: 'first frame', attachments: [expect.objectContaining({ name: 'a.md' })],
      })]])
      expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('first frame')
    })

    it('saves a receipt key before creating and recovers only on a fresh click after remount', async () => {
      const { workspace, flush, view } = await start()
      const writing = deferred<boolean>()
      flush.mockReturnValueOnce(writing.promise)
      mocks.createSession.mockRejectedValueOnce(new Error('reply lost'))
      await run()
      expect(flush).toHaveBeenCalledOnce()
      expect(mocks.createSession).not.toHaveBeenCalled()
      const requestId = workspace.getProjectDraft(origin)?.pendingCreationId
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/i)
      expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled()
      await act(async () => writing.resolve(true))
      const body = { workDir: origin, permissionMode: 'default', requestId }
      expect(mocks.createSession).toHaveBeenCalledExactlyOnceWith(body)
      expect(sent()).toEqual([])
      expect(getComposerText()).toBe('create once')
      view.unmount()
      await act(async () => { render(<ContentRouter />) })
      setComposerText('revised after reconnect')
      expect(mocks.createSession).toHaveBeenCalledOnce()
      await run()
      expect(mocks.createSession).toHaveBeenLastCalledWith({ ...body, recoverOnly: true })
      expect(sent()).toEqual([[sessionId, expect.objectContaining({ content: 'revised after reconnect' })]])
      expect(workspace.getProjectDraft(origin)).toBeUndefined()
      expect(workspace.getPendingFirstDraft(sessionId)).not.toHaveProperty('pendingCreationId')
    })

    it('keeps an uncommitted draft editable without creating or recovering a request never sent', async () => {
      const { flush, workspace } = await start()
      flush.mockResolvedValueOnce(false)
      await run()
      expect(mocks.createSession).not.toHaveBeenCalled()
      expect(useUIStore.getState().toasts.at(-1)?.message).toContain('storage')
      expect(workspace.getProjectDraft(origin)?.pendingCreationId).toBeUndefined()
      await run()
      expect(mocks.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: expect.any(String) }))
      expect(mocks.createSession.mock.calls[0]![0]).not.toHaveProperty('recoverOnly')
      expect(sent()).toHaveLength(1)
    })

    it.each([404, 405, 409])('asks before a new creation when the original receipt cannot be recovered (%s)', async status => {
      const { workspace } = await start()
      mocks.createSession.mockRejectedValueOnce(new Error('connection lost'))
        .mockRejectedValueOnce(new ApiError(status, null))
        .mockRejectedValueOnce(new ApiError(status, null))
      await run()
      const original = mocks.createSession.mock.calls[0]![0]
      await run()
      expect(mocks.createSession).toHaveBeenLastCalledWith({ ...original, recoverOnly: true })
      expect(sent()).toEqual([])
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Keep editing' })) })
      expect(workspace.getProjectDraft(origin)?.pendingCreationId).toBe(original.requestId)
      expect(getComposerText()).toBe('create once')
      await run()
      expect(mocks.createSession).toHaveBeenCalledTimes(3)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create a new session' })) })
      expect(mocks.createSession).toHaveBeenCalledTimes(4)
      expect(mocks.createSession.mock.calls[3]![0]).toEqual({
        workDir: origin, permissionMode: 'default', requestId: expect.any(String),
      })
      expect(mocks.createSession.mock.calls[3]![0].requestId).not.toBe(original.requestId)
      expect(sent()).toHaveLength(1)
    })

    it('leaves a recovery with its original project when the editor changes during confirmation', async () => {
      const { workspace } = await start()
      mocks.createSession.mockRejectedValueOnce(new Error('connection lost'))
        .mockRejectedValueOnce(new ApiError(409, null))
      await run()
      await run()
      expect(screen.getByRole('button', { name: 'Keep editing' })).toBeVisible()
      await openDraft('/projects/B')
      setComposerText('other project')
      expect(screen.queryByRole('button', { name: 'Keep editing' })).toBeNull()
      expect(mocks.createSession).toHaveBeenCalledTimes(2)
      expect(sent()).toEqual([])
      expect(workspace.getProjectDraft(origin)?.input).toBe('create once')
      expect(workspace.newDraft?.input).toBe('other project')
    })

    it.each(['host', 'connection', 'editor'] as const)('ignores a delayed storage acknowledgement after changing the %s', async change => {
      const { flush, workspace } = await start()
      const otherHost = new PhoneWorkspace({ postMessage: vi.fn() })
      const writing = deferred<boolean>()
      flush.mockReturnValueOnce(writing.promise)
      await run()
      expect(mocks.createSession).not.toHaveBeenCalled()
      if (change === 'host') mocks.workspace = otherHost
      if (change === 'connection') await act(async () => endConnection())
      if (change === 'editor') setComposerText('newer draft')
      await act(async () => writing.resolve(true))
      expect(mocks.createSession).not.toHaveBeenCalled()
      expect(sent()).toEqual([])
      expect(workspace.getProjectDraft(origin)?.input).toBe(change === 'editor' ? 'newer draft' : 'create once')
      if (change === 'editor') expect(workspace.getProjectDraft(origin)?.pendingCreationId).toBeUndefined()
      expect(otherHost.getProjectDraft(origin)).toBeUndefined()
    })

    it('keeps the original lookup key if an edit cancels the replacement before its POST', async () => {
      const { workspace, flush } = await start()
      mocks.createSession.mockRejectedValueOnce(new Error('reply lost'))
        .mockRejectedValueOnce(new ApiError(409, null))
      await run()
      const previous = workspace.getProjectDraft(origin)?.pendingCreationId
      await run()
      const writing = deferred<boolean>()
      flush.mockReturnValueOnce(writing.promise)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create a new session' })) })
      setComposerText('another edit')
      await act(async () => writing.resolve(true))
      expect(mocks.createSession).toHaveBeenCalledTimes(2)
      expect(workspace.getProjectDraft(origin)).toMatchObject({ input: 'another edit', pendingCreationId: previous })
      expect(sent()).toEqual([])
    })

    it('does not replay a recovered creation over an unconfirmed first turn in the same session', async () => {
      const { workspace } = await start()
      mocks.createSession.mockRejectedValueOnce(new Error('connection lost'))
      await run()
      const original = mocks.createSession.mock.calls[0]![0]
      const pending = workspace.markFirstDraftPending(sessionId, { input: 'earlier', attachments: [] }, 'earlier')
      await run()
      expect(mocks.createSession).toHaveBeenCalledTimes(2)
      expect(mocks.createSession).toHaveBeenLastCalledWith({ ...original, recoverOnly: true })
      expect(sent()).toEqual([])
      expect(workspace.getPendingFirstDraft(sessionId)).toBe(pending)
      expect(workspace.getProjectDraft(origin)?.input).toBe('create once')
      expect(mocks.discardPlaceholder).not.toHaveBeenCalled()
    })

    it.each(['saved', 'quota', 'offline', 'host'] as const)('awaits the session handoff before sending (%s)', async outcome => {
      const { flush, workspace } = await start()
      const handedOff = deferred<boolean>()
      flush.mockResolvedValueOnce(true).mockReturnValueOnce(handedOff.promise)
      await run()
      expect(flush).toHaveBeenCalledTimes(2)
      expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('create once')
      expect(workspace.getProjectDraft(origin)).toBeUndefined()
      expect(sent()).toEqual([])
      if (outcome === 'offline') window.dispatchEvent(new Event('offline'))
      const newHost = new PhoneWorkspace({ postMessage: vi.fn() })
      if (outcome === 'host') mocks.workspace = newHost
      await act(async () => handedOff.resolve(outcome !== 'quota'))
      expect(mocks.createSession).toHaveBeenCalledOnce()
      expect(sent()).toHaveLength(outcome === 'saved' ? 1 : 0)
      if (outcome === 'host') {
        expect(useTabStore.getState().activeTabId).toBeNull()
        expect(newHost.hasSessionDraft(sessionId)).toBe(false)
        expect(newHost.newDraft).toBeUndefined()
        return
      }
      expect(useTabStore.getState().activeTabId).toBe(sessionId)
      expect(useChatStore.getState().sessions[sessionId]?.isPreparingTurn).toBe(false)
      if (outcome !== 'saved') {
        expect(workspace.getSessionDraft(sessionId)).toMatchObject({ input: 'create once', retryFirstSend: true })
        if (outcome === 'quota') expect(useUIStore.getState().toasts.at(-1)?.message).toContain('storage')
      }
    })

    it.each(['permission', 'tab', 'typing'] as const)('retains the editor on a %s change during the first handshake', async change => {
      const { workspace } = await start()
      const opened = deferred<boolean>()
      mocks.firstOpen.mockReturnValueOnce(opened.promise)
      await run()
      expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('create once')
      if (change === 'permission') act(() => useSettingsStore.setState({ permissionMode: 'bypassPermissions' }))
      if (change === 'tab') act(() => useTabStore.getState().openTab('other', 'Other'))
      if (change === 'typing') setComposerText('revised')
      await act(async () => opened.resolve(true))
      expect(sent()).toEqual([])
      expect(useTabStore.getState().activeTabId).toBe(change === 'tab' ? 'other' : null)
      expect(workspace.hasSessionDraft(sessionId)).toBe(false)
      expect(workspace.getProjectDraft(origin)?.input).toBe(change === 'typing' ? 'revised' : 'create once')
      expect(workspace.getProjectDraft(origin)?.pendingCreationId).toBeUndefined()
      expect(mocks.discardPlaceholder).toHaveBeenCalledExactlyOnceWith(sessionId)
    })

    it('retains both projects when the original socket opens after switching drafts', async () => {
      const { workspace } = await start()
      const opened = deferred<boolean>()
      mocks.firstOpen.mockReturnValueOnce(opened.promise)
      await run()
      await openDraft('/projects/B')
      setComposerText('other project')
      await act(async () => opened.resolve(true))
      expect(sent()).toEqual([])
      expect(useTabStore.getState().activeTabId).toBeNull()
      expect(workspace.newDraft?.input).toBe('other project')
      expect(workspace.getSessionDraft(sessionId)).toMatchObject({ input: 'create once', retryFirstSend: true })
      expect(mocks.discardPlaceholder).not.toHaveBeenCalled()
    })

    it('does not dispatch into a different host selected while the session tab opens', async () => {
      const { workspace } = await start()
      const replacement = new PhoneWorkspace({ postMessage: vi.fn() })
      const unsubscribe = useTabStore.subscribe(state => {
        if (state.activeTabId === sessionId) mocks.workspace = replacement
      })
      onTestFinished(unsubscribe)
      await run()
      expect(mocks.workspace).toBe(replacement)
      expect(sent()).toEqual([])
      expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('create once')
      expect(replacement.hasSessionDraft(sessionId)).toBe(false)
    })

    it('ignores an acknowledgement for a first-turn snapshot that has already been replaced', async () => {
      const { workspace, flush } = await start()
      const writing = deferred<boolean>()
      flush.mockResolvedValueOnce(true).mockReturnValueOnce(writing.promise)
      await run()
      const replacement = workspace.markFirstDraftPending(sessionId, { input: 'newer', attachments: [] }, 'newer')
      await act(async () => writing.resolve(true))
      expect(sent()).toEqual([])
      expect(workspace.getPendingFirstDraft(sessionId)).toBe(replacement)
      expect(mocks.appendPrompt).not.toHaveBeenCalled()
    })

    it.each(['accepted', 'refused'] as const)('ends work on the original host when send switches hosts synchronously (%s)', async outcome => {
      const replacement = new PhoneWorkspace({ postMessage: vi.fn() })
      const newer = { input: 'other host', attachments: [] }
      const send = vi.fn(() => {
        mocks.workspace = replacement
        useChatStore.getState().setComposerDraft(sessionId, newer)
        if (outcome === 'refused') return false as const
      })
      useChatStore.setState({ sendMessage: send })
      const { workspace } = await start()
      const opening = deferred<boolean>()
      mocks.firstOpen.mockReturnValueOnce(opening.promise)
      await run()
      if (outcome === 'refused') await act(async () => useUIStore.getState().requestDraftWorkspace('toggle-side'))
      await act(async () => opening.resolve(true))
      expect(send).toHaveBeenCalledOnce()
      expect(mocks.appendPrompt).not.toHaveBeenCalled()
      expect(useChatStore.getState().sessions[sessionId]?.composerDraft).toEqual(newer)
      expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('create once')
      expect(replacement.hasSessionDraft(sessionId)).toBe(false)
      expect(useWorkspaceStore.getState().getSession(sessionId).layout).toBe('hidden')
      expect(useUIStore.getState().toasts).toEqual([])
    })
  })

  describe('Android first send', () => {
    const sessionId = 'phone-first-send'
    let release: () => void
    beforeEach(() => {
      const { agentTeamsEnabled, permissionMode } = useSettingsStore.getState()
      const key = 'agentmates-session-runtime'
      const previous = localStorage.getItem(key)
      localStorage.removeItem(key)
      useSettingsStore.setState({ agentTeamsEnabled: true })
      return () => {
        useSettingsStore.setState({ agentTeamsEnabled, permissionMode })
        if (previous === null) localStorage.removeItem(key)
        else localStorage.setItem(key, previous)
      }
    })

    async function run(remote: boolean, team = false, repository?: RepositoryContextResult, editDraft?: () => Promise<void>) {
      vi.useFakeTimers()
      mocks.usePhoneSocket = true
      release = installHiddenSessionRelease(useChatStore)
      mocks.isMobile = true
      mocks.createSession.mockResolvedValue({ sessionId })
      mocks.getRepositoryContext.mockResolvedValue(repository ?? notGitRepositoryContext())
      mocks.listSessions.mockResolvedValue({ sessions: [], total: 0 })
      const outbound: WorkspaceRequest[] = []
      const device = { name: 'Fixture', remote, projectRoot: remote ? undefined : '/app/project' }
      const saved: { composer?: string, attachments?: string } = {
        composer: JSON.stringify({ input: 'review this', workDir: device.projectRoot ?? repository?.workDir ?? '', team }),
        attachments: JSON.stringify([{ id: 'file', type: 'file', name: 'notes.md', data: 'data:text/plain;base64,YQ==' }]),
      }
      const workspace = new PhoneWorkspace({ postMessage: data => {
        const message: WorkspaceRequest = JSON.parse(data)
        outbound.push(message)
        if (message.type !== 'draft') return
        saved.composer = message.composer ?? undefined
        if (message.composer === null) saved.attachments = undefined
        else if (message.attachments !== undefined) saved.attachments = message.attachments
      } })
      const receive = (event: WorkspaceEvent) => window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
      const started = workspace.start()
      receive({ type: 'welcome', ...device, ...saved })
      await started
      mocks.workspace = workspace
      useProviderStore.setState({ providers: [phoneProvider], activeId: phoneProvider.id, hasLoadedProviders: true })
      useUIStore.getState().startNewSessionDraft()
      let view!: ReturnType<typeof render>
      await act(async () => { view = render(<EmptySession draftRevision={useUIStore.getState().newSessionDraft!.revision} />) })
      if (editDraft) await editDraft()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      const connects = () => outbound.filter(message => message.type === 'connect')
      const frames = () => outbound.filter(message => message.type === 'send').map(message => JSON.parse(message.data))
      const clears = () => outbound.filter(message => message.type === 'draft' && message.composer === null)
      const showRetry = async () => {
        expect(clears()).toHaveLength(0)
        const switchTo = async (id: string) => {
          await act(async () => { view.rerender(<StrictMode><ChatInput sessionId={id} /></StrictMode>) })
        }
        await switchTo(sessionId)
        expect(getComposerText()).toBe('review this')
        expect(clears()).toHaveLength(0)
        return switchTo
      }
      const restore = async () => {
        await act(async () => { window.dispatchEvent(new Event('pagehide')) })
        const next = new PhoneWorkspace({ postMessage: vi.fn() })
        const ready = next.start()
        receive({ type: 'welcome', ...device, ...saved })
        await ready
        return next.newDraft
      }
      expect(connects()).toHaveLength(1)
      return { workspace, receive, connects, frames, clears, showRetry, restore, view, id: connects()[0]!.id }
    }

    afterEach(() => {
      cleanup()
      release()
      for (const id of wsManager.getConnectedSessionIds()) useChatStore.getState().disconnectSession(id)
      window.dispatchEvent(new Event('pagehide'))
      mocks.usePhoneSocket = false
      vi.useRealTimers()
    })

    it.each([
      { menu: 'Agents', item: 'debugger', commandName: 'agent', args: 'debugger 检查代码' },
      { menu: 'Workflows', item: 'audit', commandName: 'audit', args: '检查代码' },
    ])('sends the selected $item once with the typed first prompt after the phone handshake', async ({ menu, item, commandName, args }) => {
      mocks.listAgents.mockResolvedValue({ activeAgents: [{ agentType: 'debugger', isActive: true }], allAgents: [] })
      const list = vi.spyOn(workflowsApi, 'list').mockResolvedValue({
        workflows: [{ name: 'audit', description: 'Review changes', source: 'projectSettings' }],
      })
      onTestFinished(() => list.mockRestore())
      const { receive, frames, id, connects } = await run(false, false, undefined, async () => {
        setComposerText('检查代码')
        await act(async () => { fireEvent.click(screen.getByLabelText('Open composer tools')) })
        const sheet = within(screen.getByTestId('mobile-composer-sheet'))
        fireEvent.click(sheet.getByText(menu))
        await act(async () => { fireEvent.click(sheet.getByText(item)) })
        expect(mocks.createSession).not.toHaveBeenCalled()
        expect(getComposerElement()).toHaveFocus()
      })
      const sent = () => frames().filter(frame => frame.type === 'user_message')
      expect(sent()).toHaveLength(0)
      await act(async () => { receive({ type: 'open', id }) })
      expect(sent()).toHaveLength(1)
      expect(sent()[0].content).toBe(`/${commandName} ${args}`)
      expect(parseSlashCommand(sent()[0].content)).toEqual({ commandName, args, isMcp: false })
      expect(sent()[0].selectedCommand).toEqual({ kind: menu === 'Agents' ? 'agent' : 'workflow', name: item })
      expect(sent()[0].attachments).toEqual([expect.objectContaining({ name: 'notes.md' })])
      await act(async () => {
        receive({ type: 'closed', id })
        await vi.advanceTimersByTimeAsync(1000)
        receive({ type: 'open', id: connects()[1]!.id })
      })
      expect(mocks.createSession).toHaveBeenCalledOnce()
      expect(sent()).toHaveLength(1)
    })

    it('cancels the pending team request when its chip is removed before open', async () => {
      const { receive, frames, id, restore } = await run(true, true)
      fireEvent.click(screen.getByRole('button', { name: 'Remove Agent Teams' }))
      await act(async () => { receive({ type: 'open', id }) })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([])
      expect(await restore()).toMatchObject({ input: 'review this', team: false, attachments: [{ name: 'notes.md' }] })
    })

    it('does not launch in the former permission mode after the user selects Ask before open', async () => {
      useSettingsStore.setState({ permissionMode: 'bypassPermissions' })
      const selection = { providerId: phoneProvider.id, modelId: phoneProvider.models.main }
      const key = draftRuntimeKey('')
      useSessionRuntimeStore.getState().setSelection(key, selection)
      const { receive, connects, frames, id, clears } = await run(true)
      expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'bypassPermissions' }))
      fireEvent.click(screen.getByRole('button', { name: 'Bypass' }))
      fireEvent.click(screen.getByRole('menuitem', { name: /Ask permissions/ }))
      await act(async () => { receive({ type: 'open', id }) })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([])
      expect(useUIStore.getState().newSessionDraft?.hasContent).toBe(true)
      expect(useSessionStore.getState().activeSessionId).toBeNull()
      expect(getComposerText()).toBe('review this')
      expect(clears()).toHaveLength(0)
      expect(useSessionRuntimeStore.getState().selections[key]).toMatchObject(selection)
      mocks.createSession.mockResolvedValueOnce({ sessionId: 'revised-permission' })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(mocks.createSession).toHaveBeenLastCalledWith(expect.objectContaining({ permissionMode: 'default' }))
      expect(connects()[1]).toMatchObject({ sessionId: 'revised-permission' })
      await act(async () => { receive({ type: 'open', id: connects()[1]!.id }) })
      expect(frames().filter(frame => frame.type === 'user_message')).toHaveLength(1)
      expect(clears()).toHaveLength(1)
    })

    it('restores a refused first turn with its team and attachment on returning to this device', async () => {
      const { receive, frames, id, restore } = await run(false, true)
      await act(async () => {
        receive({ type: 'open', id })
        receive({ type: 'message', id, data: '{"type":"antigravity_session","state":"resume"}' })
      })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([])
      expect(await restore()).toMatchObject({
        input: 'review this', team: true, workDir: '/app/project', attachments: [{ name: 'notes.md' }],
      })
    })

    it('keeps edits to a timed-out first turn on the device even when the WebView is replaced', async () => {
      const { showRetry, restore } = await run(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(12_000) })
      await showRetry()
      setComposerText('revised after timeout')
      expect(await restore()).toMatchObject({ input: 'revised after timeout', attachments: [{ name: 'notes.md' }] })
    })

    it('keeps a manual first-turn retry editable until reconnect sync and sends it only on a fresh click', async () => {
      const { workspace, receive, connects, frames, clears, showRetry, id } = await run(true)
      await act(async () => { receive({ type: 'closed', id }) })
      await showRetry()
      const retry = () => fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      retry()
      expect(getComposerText()).toBe('review this')
      expect(clears()).toHaveLength(0)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
        receive({ type: 'open', id: connects()[1]!.id })
      })
      retry()
      expect(getComposerText()).toBe('review this')
      await act(async () => {
        receive({ type: 'message', id: connects()[1]!.id, data: '{"type":"session_state","turnState":"idle"}' })
      })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([])
      retry()
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([
        expect.objectContaining({ content: 'review this', attachments: [expect.objectContaining({ name: 'notes.md' })] }),
      ])
      expect(clears()).toHaveLength(1)
      expect(mocks.createSession).toHaveBeenCalledTimes(1)
      expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('review this')
    })

    it('never clears a newer native draft when the old attempt completes', async () => {
      const { workspace, receive, id, restore } = await run(true)
      workspace.saveNewDraft({ input: 'next draft', workDir: '', team: false, attachments: [] })
      await act(async () => { receive({ type: 'open', id }) })
      expect(await restore()).toMatchObject({ input: 'next draft', attachments: [] })
    })

    it('keeps team state on its own tab and restores it only for the retry', async () => {
      const { receive, showRetry, id, frames } = await run(true, true)
      await act(async () => { window.dispatchEvent(new Event('offline')) })
      expect(useChatStore.getState().getSession(sessionId).composerDraft?.phoneFirstTurn).toEqual({ team: true })
      const switchTo = await showRetry()
      expect(screen.getByTestId('agent-team-chip')).toBeVisible()
      await switchTo('unrelated')
      expect(screen.queryByTestId('agent-team-chip')).toBeNull()
      await switchTo(sessionId)
      expect(screen.getByTestId('agent-team-chip')).toBeVisible()
      await act(async () => { receive({ type: 'open', id }) })
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([
        expect.objectContaining({ content: expect.stringContaining('Agent Team') }),
      ])
    })

    it('keeps a returned team draft editable across a project switch until manual send on the new connection', async () => {
      const { workspace, receive, showRetry, frames, connects, clears } = await run(true, true)
      await act(async () => { window.dispatchEvent(new Event('offline')) })
      const switchTo = await showRetry()
      const workDir = '/workspace/project'
      const newId = 'phone-other-project'
      mocks.createSession.mockResolvedValueOnce({ sessionId: newId, workDir })
      fireEvent.click(screen.getByRole('button', { name: /^Location/ }))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pick project' })) })
      expect(useTabStore.getState().activeTabId).toBe(newId)
      await switchTo(newId)
      expect(useChatStore.getState().sessions[sessionId]?.composerDraft).toBeFalsy()
      expect(screen.getByTestId('agent-team-chip')).toBeVisible()
      expect(workspace.newDraft).toMatchObject({ workDir, team: true })
      const retry = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      await retry()
      expect(getComposerText()).toBe('review this')
      expect(clears()).toHaveLength(0)
      await act(async () => { receive({ type: 'open', id: connects()[1]!.id }) })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([])
      await retry()
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([
        expect.objectContaining({ content: expect.stringContaining('Agent Team'), attachments: [expect.objectContaining({ name: 'notes.md' })] }),
      ])
      expect(clears()).toHaveLength(1)
    })

    it('keeps the already created branch on manual retry if Git info is unavailable', async () => {
      const { receive, id, showRetry, frames } = await run(true, false, okRepositoryContext())
      expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ repository: { branch: 'main', worktree: false } }))
      await act(async () => { window.dispatchEvent(new Event('offline')) })
      await showRetry()
      await act(async () => { receive({ type: 'open', id }) })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(mocks.createSession).toHaveBeenCalledTimes(1)
      expect(frames().filter(frame => frame.type === 'user_message')).toHaveLength(1)
    })

    it.each(['team', 'permission'])('cancels a manual retry after a %s change while resolving the launch branch', async change => {
      useSettingsStore.setState({ permissionMode: 'bypassPermissions' })
      const { receive, id, showRetry, frames, workspace } = await run(true, change === 'team', okRepositoryContext())
      await act(async () => { window.dispatchEvent(new Event('offline')) })
      mocks.getGitInfo.mockResolvedValue({ workDir: '/workspace/project', branch: 'main' })
      await showRetry()
      await act(async () => { receive({ type: 'open', id }) })
      let finish!: (context: RepositoryContextResult) => void
      mocks.getRepositoryContext.mockImplementation(() => new Promise(resolve => { finish = resolve }))
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      if (change === 'team') {
        fireEvent.click(screen.getByRole('button', { name: 'Remove Agent Teams' }))
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Bypass' }))
        fireEvent.click(screen.getByRole('menuitem', { name: /Ask permissions/ }))
        expect(frames()).toContainEqual({ type: 'set_permission_mode', mode: 'default' })
      }
      mocks.getRepositoryContext.mockResolvedValue(okRepositoryContext())
      await act(async () => { finish(okRepositoryContext()) })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([])
      expect(workspace.newDraft).toMatchObject({ input: 'review this', team: false })
      if (change === 'permission') {
        await act(async () => { receive({ type: 'message', id, data: '{"type":"permission_mode_changed","mode":"default"}' }) })
      }
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([
        expect.objectContaining({ content: 'review this' }),
      ])
    })

    it.each(['opening', 'reconnecting', 'offline'])('cancels a retry across a network change during branch resolution (%s)', async change => {
      const { receive, id, showRetry, frames, clears, connects } = await run(true, false, okRepositoryContext())
      await act(async () => { window.dispatchEvent(new Event('offline')) })
      mocks.getGitInfo.mockResolvedValue({ workDir: '/workspace/project', branch: 'main' })
      await showRetry()
      if (change !== 'opening') await act(async () => { receive({ type: 'open', id }) })
      let finish!: (context: RepositoryContextResult) => void
      const resolving = new Promise<RepositoryContextResult>(resolve => { finish = resolve })
      mocks.getRepositoryContext.mockReturnValue(resolving)
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      await act(async () => {
        if (change === 'opening') receive({ type: 'open', id })
        if (change === 'reconnecting') {
          receive({ type: 'closed', id })
          await vi.advanceTimersByTimeAsync(1000)
          receive({ type: 'open', id: connects()[1]!.id })
          receive({ type: 'message', id: connects()[1]!.id, data: '{"type":"session_state","turnState":"idle"}' })
        }
        if (change === 'offline') {
          window.dispatchEvent(new Event('offline'))
          window.dispatchEvent(new Event('online'))
        }
        finish(okRepositoryContext())
      })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([])
      expect(getComposerText()).toBe('review this')
      expect(clears()).toHaveLength(0)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(frames().filter(frame => frame.type === 'user_message')).toHaveLength(1)
    })

    it('keeps a manual retry editable when launching an isolated worktree needs a new socket', async () => {
      const workDir = '/workspace/project'
      const newId = 'phone-worktree'
      const { receive, id, showRetry, frames, connects, clears } = await run(true, true, okRepositoryContext())
      await act(async () => { window.dispatchEvent(new Event('offline')) })
      mocks.getGitInfo.mockImplementation(async id => id === newId ? null : { workDir, branch: 'main' })
      const switchTo = await showRetry()
      await act(async () => { receive({ type: 'open', id }) })
      mocks.createSession.mockResolvedValueOnce({ sessionId: newId, workDir })
      fireEvent.click(screen.getByRole('button', { name: /^Location/ }))
      fireEvent.click(screen.getByRole('menuitemradio', { name: /Isolated worktree/ }))
      fireEvent.keyDown(document, { key: 'Escape' })
      const retry = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      await retry()
      expect(useTabStore.getState().activeTabId).toBe(newId)
      await switchTo(newId)
      expect(getComposerElement()).toHaveAttribute('contenteditable', 'true')
      expect(getComposerText()).toBe('review this')
      expect(clears()).toHaveLength(0)
      await act(async () => { receive({ type: 'open', id: connects()[1]!.id }) })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([])
      await retry()
      expect(mocks.createSession).toHaveBeenCalledTimes(2)
      expect(frames().filter(frame => frame.type === 'user_message')).toHaveLength(1)
      expect(clears()).toHaveLength(1)
    })

    it('honors a team removal on a returned draft even if a new draft has taken the device slot', async () => {
      const { workspace, receive, showRetry, id, frames, restore } = await run(true, true)
      await act(async () => { window.dispatchEvent(new Event('offline')) })
      const switchTo = await showRetry()
      workspace.saveNewDraft({ input: 'next', workDir: '', attachments: [], team: false })
      fireEvent.click(screen.getByRole('button', { name: 'Remove Agent Teams' }))
      await switchTo('unrelated')
      await switchTo(sessionId)
      expect(screen.queryByTestId('agent-team-chip')).toBeNull()
      await act(async () => { receive({ type: 'open', id }) })
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([
        expect.objectContaining({ content: 'review this' }),
      ])
      expect(await restore()).toMatchObject({ input: 'next' })
    })

    it('keeps a hidden draft reachable from New Session when the user navigates away before open', async () => {
      const { receive, view, frames, id } = await run(true)
      const revision = useUIStore.getState().newSessionDraft!.revision
      await act(async () => {
        useTabStore.getState().openTab('elsewhere', 'Other session')
        view.rerender(<EmptySession draftRevision={revision} visible={false} />)
      })
      await act(async () => { receive({ type: 'open', id }) })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([])
      expect(useTabStore.getState().activeTabId).toBe('elsewhere')
      expect(useUIStore.getState().newSessionDraft).toMatchObject({ revision, hasContent: true })
    })

    it('retains a last edit if the phone view closes immediately during the handshake', async () => {
      const { restore } = await run(true)
      setComposerText('latest before switch')
      const draft = await restore()
      expect(draft).toMatchObject({ input: 'latest before switch', attachments: [{ name: 'notes.md' }] })
    })

    it('leaves a new device draft alone when the previous session is retried', async () => {
      const { workspace, receive, showRetry, frames, id, restore } = await run(true)
      await act(async () => { window.dispatchEvent(new Event('offline')) })
      await showRetry()
      workspace.saveNewDraft({ input: 'next draft', workDir: '', team: false, attachments: [] })
      setComposerText('retry the old session')
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      await act(async () => { receive({ type: 'open', id }) })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([])
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([
        expect.objectContaining({ content: 'retry the old session' }),
      ])
      expect(await restore()).toMatchObject({ input: 'next draft', attachments: [] })
    })

    it.each([false, true])('returns a draft for manual send when the original socket closes before open (remote=%s)', async remote => {
      const { receive, connects, frames, id } = await run(remote)
      await act(async () => {
        receive({ type: 'closed', id })
        await vi.advanceTimersByTimeAsync(1000)
        receive({ type: 'open', id: connects()[1]!.id })
        receive({ type: 'open', id })
      })
      expect(frames().map(frame => frame.type)).not.toContain('user_message')
      expect(useTabStore.getState().activeTabId).toBe(sessionId)
      expect(useChatStore.getState().getSession(sessionId)).toMatchObject({
        chatState: 'idle', isPreparingTurn: false, messages: [],
        composerDraft: { input: 'review this', attachments: [{ name: 'notes.md' }] },
      })
    })

    it('cancels a first send across an offline/online transition even if the original socket later opens', async () => {
      const { receive, frames, id } = await run(true)
      await act(async () => {
        window.dispatchEvent(new Event('offline'))
        window.dispatchEvent(new Event('online'))
        receive({ type: 'open', id })
      })
      expect(frames().map(frame => frame.type)).not.toContain('user_message')
      expect(useChatStore.getState().getSession(sessionId).composerDraft?.input).toBe('review this')
    })

    it('cancels a first send if connectivity changed while creating the session', async () => {
      mocks.createSession.mockImplementationOnce(async () => {
        window.dispatchEvent(new Event('offline'))
        return { sessionId }
      })
      const { receive, frames, id } = await run(true)
      await act(async () => { receive({ type: 'open', id }) })
      expect(frames().map(frame => frame.type)).not.toContain('user_message')
      expect(useChatStore.getState().getSession(sessionId).composerDraft?.input).toBe('review this')
    })

    it('preserves the unsent draft when the store refuses the first turn on open', async () => {
      const { receive, frames, id } = await run(true)
      await act(async () => {
        receive({ type: 'open', id })
        receive({ type: 'message', id, data: '{"type":"antigravity_session","state":"resume"}' })
      })
      expect(frames().map(frame => frame.type)).not.toContain('user_message')
      expect(mocks.appendPrompt).not.toHaveBeenCalled()
      expect(useChatStore.getState().getSession(sessionId)).toMatchObject({
        isPreparingTurn: false, composerDraft: { input: 'review this', attachments: [{ name: 'notes.md' }] },
      })
    })

    it('cancels on Wi-Fi to cellular without a socket close or an offline event', async () => {
      const original = Object.getOwnPropertyDescriptor(navigator, 'connection')
      const connection = Object.assign(new EventTarget(), { type: 'wifi' })
      Object.defineProperty(navigator, 'connection', { configurable: true, value: connection })
      onTestFinished(() => {
        if (original) Object.defineProperty(navigator, 'connection', original)
        else Reflect.deleteProperty(navigator, 'connection')
      })
      const { workspace, receive, frames, id } = await run(true)
      await act(async () => { connection.dispatchEvent(new Event('change')) })
      expect(workspace.newDraft?.input).toBe('review this')
      await act(async () => {
        connection.type = 'cellular'
        connection.dispatchEvent(new Event('change'))
        receive({ type: 'open', id })
      })
      expect(frames().map(frame => frame.type)).not.toContain('user_message')
      expect(useChatStore.getState().getSession(sessionId).composerDraft?.input).toBe('review this')
    })

    it('keeps edits made during the handshake and ignores a late open', async () => {
      const { receive, frames, id } = await run(true)
      setComposerText('revised', 7)
      await act(async () => { receive({ type: 'open', id }) })
      expect(frames().map(frame => frame.type)).not.toContain('user_message')
      expect(useChatStore.getState().getSession(sessionId).composerDraft?.input).toBe('revised')
    })

    it('releases a stalled handshake and keeps the original draft editable', async () => {
      const { receive, frames, id } = await run(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(12_000) })
      expect(useChatStore.getState().getSession(sessionId)).toMatchObject({
        isPreparingTurn: false, composerDraft: { input: 'review this' },
      })
      await act(async () => { receive({ type: 'open', id }) })
      expect(frames().map(frame => frame.type)).not.toContain('user_message')
    })

    async function runPaired(explicit: boolean, provider: SavedProvider = pairedAccount) {
      const previous = useSettingsStore.getState()
      onTestFinished(() => useSettingsStore.setState(previous, true))
      const selection = { providerId: provider.id, modelId: provider.models.main }
      const socket = await run(true, false, undefined, async () => {
        await act(async () => {
          useProviderStore.setState({ providers: [provider], activeId: provider.id })
          useSettingsStore.setState({ activeProviderName: provider.name, currentModel: null })
          if (explicit) useSessionRuntimeStore.getState().setSelection(draftRuntimeKey(''), selection)
        })
      })
      const { receive, frames, id } = socket
      const configs = () => frames().filter(frame => frame.type === 'set_runtime_config')
      const ack = (kind: 'matched' | 'legacy' | 'stale' | 'corrected' = 'matched', config = configs()[0]) => {
        expect(config).toMatchObject({ ...selection, preserveProvider: true, runtimeRequestId: expect.any(String) })
        receive({ type: 'message', id, data: JSON.stringify({
          type: 'runtime_config_applied', ...selection, effortLevel: config.effortLevel, configVersion: 1,
          ...(kind === 'corrected' && { providerId: phoneProvider.id, requestedConfig: { ...selection, effortLevel: config.effortLevel } }),
          ...(kind !== 'legacy' && { runtimeRequestId: kind === 'stale' ? 'unrelated' : config.runtimeRequestId }),
        }) })
      }
      return { ...socket, ack, configs }
    }

    it.each([
      { explicit: true, early: true, reply: 'matched' }, { explicit: true, early: false, reply: 'matched' },
      { explicit: false, early: true, reply: 'legacy' }, { explicit: false, early: false, reply: 'matched' },
    ] as const)('sends one paired first turn with attachments after ACK (explicit=$explicit, early=$early)', async ({ explicit, early, reply }) => {
      const { receive, frames, id, ack, clears, configs } = await runPaired(explicit)
      await act(async () => {
        receive({ type: 'open', id })
        if (early) ack(reply)
      })
      if (!early || reply === 'legacy') {
        await act(async () => {
          if (!early) ack('stale')
          await vi.advanceTimersByTimeAsync(12_500)
        })
        expect(frames().map(frame => frame.type)).not.toContain('user_message')
        expect(clears()).toHaveLength(0)
        expect(useChatStore.getState().getSession(sessionId).isPreparingTurn).toBe(true)
        await act(async () => { ack() })
      }
      expect(configs()).toHaveLength(1)
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([
        expect.objectContaining({
          content: 'review this', attachments: [expect.objectContaining({ name: 'notes.md' })],
          runtimeRequestId: configs()[0].runtimeRequestId,
        }),
      ])
      const session = useChatStore.getState().getSession(sessionId)
      expect(session.confirmedRuntime).toBe(useSessionRuntimeStore.getState().selections[sessionId])
      expect(session.composerDraft).toBeNull()
      await act(async () => {
        ack(reply)
        ack()
      })
      expect(frames().filter(frame => frame.type === 'user_message')).toHaveLength(1)
      expect(clears()).toHaveLength(1)
    })

    it.each(['main-key', 'dedicated-key'] as const)('confirms a paired first turn on a projected %s without a catalog', async accountRoute => {
      const provider = { ...phoneProvider, accountRoute, hasModelCatalog: false, editRevision: 'selected-revision' }
      const { receive, frames, id, ack, configs, clears } = await runPaired(false, provider)
      await act(async () => {
        receive({ type: 'open', id })
        receive({ type: 'message', id, data: JSON.stringify({ type: 'connected', sessionId, runtimeRequestIds: true }) })
        ack('legacy')
      })
      expect(configs()[0]).toMatchObject({ editRevision: provider.editRevision, preserveProvider: true })
      expect(frames().some(frame => frame.type === 'user_message')).toBe(false)
      expect(clears()).toHaveLength(0)
      await act(async () => { ack() })
      expect(frames().filter(frame => frame.type === 'user_message')).toMatchObject([
        { content: 'review this', runtimeRequestId: configs()[0].runtimeRequestId },
      ])
      expect(clears()).toHaveLength(1)
    })

    it('keeps a paired first draft when a replacement selection is confirmed in the socket-open tick', async () => {
      const { receive, frames, id, ack, configs, restore } = await runPaired(true)
      await act(async () => {
        receive({ type: 'open', id })
        ack('legacy')
        const runtime = useSessionRuntimeStore.getState()
        const next = { ...runtime.selections[sessionId]! }
        runtime.setSelection(sessionId, next)
        useChatStore.getState().setSessionRuntime(sessionId, next)
        expect(configs()).toHaveLength(2)
        ack('matched', configs()[1])
      })
      expect(frames().some(frame => frame.type === 'user_message')).toBe(false)
      expect(await restore()).toMatchObject({ input: 'review this', attachments: [{ name: 'notes.md' }] })
    })

    it('keeps a paired first draft if native handoff replaces its confirmed account before dispatch', async () => {
      const { workspace, receive, frames, id, ack, restore } = await runPaired(true)
      const markPending = workspace.markFirstDraftPending.bind(workspace)
      vi.spyOn(workspace, 'markFirstDraftPending').mockImplementationOnce((...args) => {
        const entry = markPending(...args)
        useSessionRuntimeStore.getState().setSelection(sessionId, { providerId: null, modelId: 'other' })
        return entry
      })
      await act(async () => {
        receive({ type: 'open', id })
        ack()
      })
      expect(workspace.markFirstDraftPending).toHaveBeenCalledOnce()
      expect(frames().some(frame => frame.type === 'user_message')).toBe(false)
      expect(await restore()).toMatchObject({ input: 'review this', attachments: [{ name: 'notes.md' }] })
    })

    it('retries a timed-out paired first draft once after the new request is confirmed in ChatInput', async () => {
      const { receive, frames, id, ack, configs, showRetry, clears } = await runPaired(true)
      await act(async () => {
        receive({ type: 'open', id })
        ack('legacy')
        await vi.advanceTimersByTimeAsync(15_000)
      })
      await showRetry()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(configs()).toHaveLength(2)
      expect(configs()[1].runtimeRequestId).not.toBe(configs()[0].runtimeRequestId)
      await act(async () => {
        ack()
        ack('legacy', configs()[1])
      })
      expect(getComposerText()).toBe('review this')
      expect(clears()).toHaveLength(0)
      expect(frames().some(frame => frame.type === 'user_message')).toBe(false)
      await act(async () => { ack('matched', configs()[1]) })
      expect(frames().filter(frame => frame.type === 'user_message')).toMatchObject([{
        content: 'review this', runtimeRequestId: configs()[1].runtimeRequestId, attachments: [{ name: 'notes.md' }],
      }])
      expect(clears()).toHaveLength(1)
      expect(getComposerText()).toBe('')
      expect(mocks.createSession).toHaveBeenCalledOnce()
    })

    it.each(['refused', 'closed', 'offline', 'timeout', 'edited', 'superseded', 'corrected', 'legacy host', 'new key'])('keeps a paired first draft when the runtime wait is %s', async outcome => {
      const { receive, frames, id, ack, restore } = await runPaired(true)
      await act(async () => { receive({ type: 'open', id }) })
      expect(useChatStore.getState().getSession(sessionId).isPreparingTurn).toBe(true)
      await act(async () => {
        if (outcome === 'legacy host') {
          receive({ type: 'message', id, data: JSON.stringify({ type: 'connected', sessionId }) })
          ack('legacy')
        }
        if (outcome === 'corrected') {
          ack('legacy')
          ack('corrected')
        }
        if (outcome === 'new key') {
          useProviderStore.setState({ providers: [{ ...pairedAccount, editRevision: 'new-key' }] })
          ack()
        }
        if (outcome === 'refused') receive({ type: 'message', id, data: JSON.stringify({
          type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'refused', runtimeRequestId: frames()[0].runtimeRequestId,
        }) })
        if (outcome === 'closed') receive({ type: 'closed', id })
        if (outcome === 'offline') window.dispatchEvent(new Event('offline'))
        if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(15_000)
        if (outcome === 'edited') setComposerText('revised')
        if (outcome === 'superseded') {
          const runtime = useSessionRuntimeStore.getState()
          const next = { ...runtime.selections[sessionId]! }
          runtime.setSelection(sessionId, next)
          useChatStore.getState().setSessionRuntime(sessionId, next)
        }
      })
      const draft = { input: outcome === 'edited' ? 'revised' : 'review this', attachments: [{ name: 'notes.md' }] }
      expect(useChatStore.getState().getSession(sessionId)).toMatchObject({ isPreparingTurn: false, composerDraft: draft })
      await act(async () => { ack() })
      expect(frames().map(frame => frame.type)).not.toContain('user_message')
      expect(await restore()).toMatchObject(draft)
    })

    it('keeps the phone draft through the first handshake, then sends once after the runtime config', async () => {
      const { workspace, receive, frames, connects, clears, id } = await run(true)
      expect(workspace.newDraft?.input).toBe('review this')
      await act(async () => { receive({ type: 'open', id }) })
      expect(workspace.newDraft).toBeUndefined()
      expect(frames()[0]).toMatchObject({ type: 'set_runtime_config', providerId: phoneProvider.id })
      expect(frames()[0]).not.toHaveProperty('preserveProvider')
      await act(async () => {
        receive({ type: 'closed', id })
        await vi.advanceTimersByTimeAsync(1000)
        receive({ type: 'open', id: connects()[1]!.id })
      })
      expect(frames().filter(frame => frame.type === 'user_message')).toEqual([
        expect.objectContaining({ content: 'review this', attachments: [expect.objectContaining({ name: 'notes.md' })] }),
      ])
      expect(useChatStore.getState().getSession(sessionId).composerDraft).toBeNull()
      expect(clears()).toHaveLength(1)
    })
  })

  it.each(['closed', 'offline', 'replaced', 'ready', 'refused', 'unknown'] as const)(
    'keeps the original Android session through the first socket handshake (%s)', async outcome => {
      const workspace = phoneDrafts('/projects')
      const sessionId = 'first-session'
      mocks.createSession.mockResolvedValueOnce({ sessionId })
      await openDraft('/projects/A')
      render(<ContentRouter />)
      setComposerText('first attempt')
      const opened = Promise.withResolvers<boolean>()
      mocks.firstOpen.mockImplementationOnce(() => opened.promise)
      const run = screen.getByRole('button', { name: 'Run' })
      fireEvent.click(run)
      fireEvent.click(run)
      await waitFor(() => expect(mocks.firstOpen).toHaveBeenCalledOnce())
      expect(mocks.createSession).toHaveBeenCalledOnce()
      expect(useChatStore.getState().sessions[sessionId]?.isPreparingTurn).toBe(true)
      const sent = () => mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
      expect(sent()).toEqual([])
      expect(workspace.hasSessionDraft(sessionId)).toBe(true)
      if (outcome === 'offline') {
        window.dispatchEvent(new Event('offline'))
        window.dispatchEvent(new Event('online'))
      }
      if (outcome === 'replaced') mocks.synchronized.mockReturnValueOnce(false)
      if (outcome === 'refused') {
        useChatStore.setState(state => ({ sessions: {
          [sessionId]: { ...state.sessions[sessionId]!, antigravity: { state: 'pending' } },
        } }))
      }
      if (outcome === 'unknown') {
        mocks.wsSend.mockImplementation((_id, frame) => {
          if (frame.type === 'user_message') throw Error('write interrupted')
        })
        onTestFinished(() => { mocks.wsSend.mockReset() })
      }
      await act(async () => opened.resolve(outcome !== 'closed'))
      expect(useChatStore.getState().sessions[sessionId]?.isPreparingTurn).toBe(false)
      expect(useTabStore.getState().activeTabId).toBe(sessionId)
      expect(workspace.getProjectDraft('/projects/A')).toBeUndefined()
      expect(workspace.firstDraftSessionIds()).toEqual([sessionId])
      if (outcome === 'ready' || outcome === 'unknown') {
        expect(sent()).toHaveLength(1)
        expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('first attempt')
      } else {
        expect(sent()).toEqual([])
        expect(workspace.getSessionDraft(sessionId)?.input).toBe('first attempt')
        expect(workspace.getSessionDraft(sessionId)?.phoneFirstTurn?.team).toBe(false)
        expect(useChatStore.getState().sessions[sessionId]?.composerDraft?.input).toBe('first attempt')
        expect(workspace.getPendingFirstDraft(sessionId)).toBeUndefined()
      }
      workspace.saveSessionDraft(sessionId)
      expect(workspace.hasSessionDraft(sessionId)).toBe(false)
    },
  )

  it.each([true, false])('keeps desktop starters and the actual composer in the Android workspace (local=%s)', async local => {
    mocks.isMobile = true
    phoneDrafts(local ? '/app/project' : undefined)
    mocks.createSession.mockResolvedValue({ sessionId: 'android-' + local })
    useProviderStore.setState({ providers: [phoneProvider], activeId: phoneProvider.id, hasLoadedProviders: true })
    render(<EmptySession initialWorkDir={local ? '/app/project/Notes' : ''} />)
    expect(mocks.draftCommands).toHaveBeenCalledWith(local ? '/app/project/Notes' : undefined, false)
    expect(mocks.listSkills).not.toHaveBeenCalled()
    const starters = screen.getByRole('group', { name: 'Suggestions' })
    fireEvent.click(within(starters).getByRole('button', { name: 'Fix the failing tests' }))
    await waitFor(() => expect(getComposerText()).toBe('Fix the failing tests'))
    expect(mocks.createSession).not.toHaveBeenCalled()
    if (local) {
      expect(screen.getByRole('button', { name: 'Notes' })).toBeInTheDocument()
      expect(mocks.getRepositoryContext).not.toHaveBeenCalled()
    }
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))
    expect(mocks.createSession.mock.calls[0]![0].workDir).toBe(local ? '/app/project/Notes' : undefined)
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith('android-' + local,
      expect.objectContaining({ content: 'Fix the failing tests' })))
  })

  it('keeps the starter row off the phone layout, where the composer docks to the bottom', () => {
    mocks.isMobile = true

    render(<EmptySession />)

    expect(screen.queryByTestId('new-session-starter')).not.toBeInTheDocument()
    expect(screen.getByTestId('empty-session-composer-shell')).toHaveClass('absolute', 'bottom-0')
    return finishDraftLoads()
  })

  it('puts the project above the hero on a phone, where the keyboard cannot cover it', async () => {
    mocks.isMobile = true

    render(<EmptySession />)

    const launch = screen.getByTestId('empty-session-mobile-launch')
    const pill = await within(launch).findByRole('button', { name: /^Location:/ })
    expect(pill).toHaveClass('h-10')
    // Read before the hero and outside the docked composer.
    expect(launch.compareDocumentPosition(screen.getByRole('heading', { level: 1 })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByTestId('empty-session-composer-shell')).not.toContainElement(pill)
    expect(screen.getAllByRole('button', { name: /^Location:/ })).toHaveLength(1)
  })

  it('starts in the folder it is given, holding Run until that repository is read', async () => {
    mocks.isMobile = true
    // Its own id: the session store keeps per-id bookkeeping across tests.
    mocks.createSession.mockResolvedValue({ sessionId: 'phone-session' })
    let resolveContext: (context: RepositoryContextResult) => void = () => {}
    mocks.getRepositoryContext.mockReturnValue(new Promise<RepositoryContextResult>((resolve) => {
      resolveContext = resolve
    }))

    render(<EmptySession initialWorkDir="/workspace/project" />)
    setComposerText('draft question', 14)

    const runButton = screen.getByRole('button', { name: /Run/i })
    expect(mocks.getRepositoryContext).toHaveBeenCalledWith('/workspace/project')
    expect(runButton).toBeDisabled()

    await act(async () => { resolveContext(okRepositoryContext()) })
    expect(await screen.findByRole('button', { name: 'Location: project / main' })).toBeInTheDocument()
    await waitFor(() => expect(runButton).not.toBeDisabled())

    fireEvent.click(runButton)

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({
        workDir: '/workspace/project',
        repository: { branch: 'main', worktree: false },
        permissionMode: 'default',
      })
    })
    await waitFor(() => {
      expect(mocks.wsSend).toHaveBeenCalledWith('phone-session', expect.objectContaining({ content: 'draft question' }))
    })
  })

  it('uses compact composer controls on phone-sized H5 browsers', async () => {
    mocks.isMobile = true

    render(<EmptySession />)

    await waitFor(() => {
      expect(screen.getByTestId('permission-mode-selector')).toHaveAttribute('data-compact', 'true')
    })
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-compact', 'true')
    expect(screen.getByRole('button', { name: 'Run' })).toHaveClass('h-11', 'w-11')
    expect(screen.getByTestId('empty-session-composer-shell')).toHaveClass('px-3')
    expect(screen.getByTestId('empty-session-composer-panel')).toHaveClass('rounded-[var(--radius-xl)]', 'p-2')
    setComposerText('draft', 5)
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-fluid', 'true')
    expect(screen.getByRole('button', { name: 'Open composer tools' })).toBeEnabled()
  })

  it.each(['@', '/', '/empty', '+'] as const)('hides withdrawn bundled capabilities in %s while keeping personal skills and other plugins', async (entry) => {
    const withdrawnPackage = 'office-frontend-design@haha-connectors'
    mocks.listReferences.mockResolvedValue({
      plugins: [
        { kind: 'plugin', id: withdrawnPackage, name: 'office-frontend-design', displayName: 'Removed frontend plugin', description: 'Design', source: withdrawnPackage, modelText: 'Use removed plugin' },
        { kind: 'plugin', id: 'design-tools@community', name: 'design-tools', displayName: 'Design tools', description: 'Design', source: 'community', modelText: 'Use design tools' },
      ],
      skills: [
        { kind: 'skill', id: 'office-frontend-design:frontend-design', name: 'frontend-design', displayName: 'Removed frontend skill', description: 'Design', source: withdrawnPackage, modelText: '/office-frontend-design:frontend-design' },
        { kind: 'skill', id: 'frontend-design', name: 'frontend-design', displayName: 'Personal frontend design', description: 'Design', source: 'user', modelText: '/frontend-design' },
      ],
    })
    const legacyCommands = [
      { name: 'office-frontend-design:frontend-design', description: 'Removed frontend skill', kind: 'skill' as const, source: 'plugin' as const, userInvocable: true },
      { name: 'frontend-design', description: 'Personal frontend design', kind: 'skill' as const, source: 'user' as const, userInvocable: true },
    ]
    mocks.listSkills.mockResolvedValue({ skills: legacyCommands })
    render(<EmptySession />)
    if (entry === '+') {
      fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
      fireEvent.change(screen.getByRole('combobox', { name: 'Search skills, connectors, files…' }), { target: { value: 'design' } })
    } else if (entry === '/empty') setComposerText('/', 1)
    else setComposerText(`${entry}design`, 7)
    expect(await screen.findByRole('option', { name: 'Personal frontend design' })).toBeInTheDocument()
    expect(await screen.findByRole('option', { name: 'Design tools' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Removed frontend/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /office-frontend-design/ })).not.toBeInTheDocument()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    if (entry === '/empty') {
      const options = screen.getAllByRole('option')
      const skillIndex = options.indexOf(screen.getByRole('option', { name: 'Personal frontend design' }))
      const pluginIndex = options.indexOf(screen.getByRole('option', { name: 'Design tools' }))
      expect(skillIndex).toBeGreaterThan(options.indexOf(screen.getByRole('option', { name: '/model' })))
      expect(pluginIndex).toBeGreaterThan(skillIndex)
      for (let index = 0; index < pluginIndex; index++) fireEvent.keyDown(getComposerElement(), { key: 'ArrowDown' })
      expect(screen.getByRole('option', { name: 'Design tools' })).toHaveAttribute('aria-selected', 'true')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(document.querySelector('.composer-mention')).toHaveTextContent('Design tools')
      expect(mocks.wsSend).not.toHaveBeenCalled()
      await finishDraftLoads()
    }
  })

  it.each(['empty', 'replacement'] as const)('refreshes skills when opening plus and drops stale entries during a pending %s response', async (result) => {
    const oldSkill = { kind: 'skill' as const, id: 'old-skill', name: 'old-skill', displayName: 'Old skill', description: 'Previously enabled', source: 'user', modelText: '/old-skill' }
    const newSkill = { ...oldSkill, id: 'new-skill', name: 'new-skill', displayName: 'New skill', modelText: '/new-skill' }
    mocks.listReferences.mockResolvedValue({ plugins: [], skills: [oldSkill] })
    render(<EmptySession />)
    await act(async () => { await Promise.resolve() })
    const initialCalls = mocks.listReferences.mock.calls.length
    let resolveRefresh!: (value: { plugins: [], skills: typeof oldSkill[] }) => void
    mocks.listReferences.mockImplementation(() => new Promise(resolve => { resolveRefresh = resolve }))

    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    await waitFor(() => expect(mocks.listReferences.mock.calls.length).toBeGreaterThan(initialCalls))
    fireEvent.click(await screen.findByRole('option', { name: /^Skills/ }))
    fireEvent.click(await screen.findByRole('option', { name: /^All skills/ }))
    expect(screen.queryByRole('option', { name: 'Old skill' })).not.toBeInTheDocument()

    await act(async () => resolveRefresh({ plugins: [], skills: result === 'replacement' ? [newSkill] : [] }))
    expect(screen.queryByRole('option', { name: 'Old skill' })).not.toBeInTheDocument()
    if (result === 'replacement') expect(await screen.findByRole('option', { name: 'New skill' })).toBeInTheDocument()
    else expect(screen.queryByRole('option', { name: 'New skill' })).not.toBeInTheDocument()
  })

  it('links the draft tools to the search panel and returns focus on Escape without sending', async () => {
    render(<EmptySession />)
    setComposerText('Review', 6)
    const trigger = screen.getByRole('button', { name: 'Open composer tools' })
    trigger.focus()
    fireEvent.click(trigger)
    const search = screen.getByRole('combobox', { name: 'Search skills, connectors, files…' })
    expect(search).toHaveFocus()
    expect(trigger).not.toHaveAttribute('aria-haspopup')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(document.getElementById(trigger.getAttribute('aria-controls')!)).toContainElement(search)

    fireEvent.keyDown(search, { key: 'Escape', isComposing: true })
    expect(search).toHaveFocus()
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).not.toHaveAttribute('aria-controls')
    expect(getComposerText()).toBe('Review')
    expect(mocks.createSession).not.toHaveBeenCalled()
    await finishDraftLoads()
  })

  it('returns to the draft immediately after choosing slash commands from the tools', async () => {
    render(<EmptySession />)
    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click(await screen.findByRole('option', { name: /^Slash commands/ }))
    expect(getComposerText()).toBe('/')
    expect(getComposerElement()).toHaveFocus()
    expect(mocks.createSession).not.toHaveBeenCalled()
    await finishDraftLoads()
  })

  it('focuses the inserted agent command without submitting the draft', async () => {
    mocks.listAgents.mockResolvedValue({
      activeAgents: [{ agentType: 'debugger', description: 'Debug failures', isActive: true }],
      allAgents: [],
    })
    render(<EmptySession />)
    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click(await screen.findByRole('option', { name: /^Agents/ }))
    fireEvent.click(await screen.findByRole('option', { name: /debugger/ }))
    expect(getComposerText()).toBe('/agent debugger ')
    expect(getComposerElement()).toHaveFocus()
    expect(mocks.createSession).not.toHaveBeenCalled()
    await finishDraftLoads()
  })

  it('inserts a structured project file mention selected through the plus menu search', async () => {
    mocks.search.mockResolvedValue({
      currentPath: '/workspace/project', parentPath: null, query: 'README',
      entries: [{ name: 'README.md', path: '/workspace/project/README.md', relativePath: 'README.md', isDirectory: false }],
    })
    render(<EmptySession />)
    await pickProject()
    setComposerText('Please review ', 14)
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search skills, connectors, files…' }), { target: { value: 'README' } })
    fireEvent.click(await screen.findByRole('option', { name: 'README.md' }))

    await waitFor(() => {
      expect(document.querySelector('.composer-mention')).toHaveAttribute('data-mention-path', '/workspace/project/README.md')
    })
    expect(document.querySelector('.composer-mention')).toHaveTextContent('@README.md')
    expect(getComposerText()).toContain('Please review @README.md')
    expect(mocks.search).toHaveBeenCalledWith('README', '/workspace/project', { signal: expect.any(AbortSignal) })
    expect(screen.queryByRole('combobox', { name: 'Search skills, connectors, files…' })).not.toBeInTheDocument()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it('keeps user-only skills as slash text when no mention capability is available', async () => {
    mocks.listSkills.mockResolvedValue({ skills: [{ name: 'manual-only', description: 'User invocation only', userInvocable: true, disableModelInvocation: true }] })
    render(<EmptySession />)
    setComposerText('/manual', 7)
    fireEvent.click(await screen.findByText('manual-only'))
    await waitFor(() => expect(getComposerText()).toBe('/manual-only '))
    expect(document.querySelector('.composer-mention')).not.toBeInTheDocument()
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it('hides previous directory skills while the new directory is loading', async () => {
    let resolveProject!: (result: { skills: { name: string, description: string, userInvocable: boolean }[] }) => void
    mocks.listSkills.mockImplementation((cwd?: string) => cwd
      ? new Promise(resolve => { resolveProject = resolve })
      : Promise.resolve({ skills: [{ name: 'old-directory-skill', description: 'Old scope', userInvocable: true }] }))
    render(<EmptySession />)
    setComposerText('/directory', 10)
    expect(await screen.findByText('old-directory-skill')).toBeInTheDocument()
    await pickProject()
    setComposerText('/directory', 10)
    expect(screen.queryByText('old-directory-skill')).not.toBeInTheDocument()
    await act(async () => resolveProject({ skills: [{ name: 'new-directory-skill', description: 'New scope', userInvocable: true }] }))
    expect(await screen.findByText('new-directory-skill')).toBeInTheDocument()
    expect(screen.queryByText('old-directory-skill')).not.toBeInTheDocument()
  })

  it('ignores late mention candidates from a previous directory', async () => {
    const staleResolvers: ((result: { plugins: unknown[], skills: unknown[] }) => void)[] = []
    const candidate = (id: string) => ({
      kind: 'plugin', id, name: id, displayName: id, description: 'Plugin',
      source: 'plugin', modelText: `Use ${id}`,
    })
    mocks.listReferences.mockImplementation((cwd?: string) => cwd
      ? Promise.resolve({ plugins: [candidate('current-plugin')], skills: [] })
      : new Promise(resolve => { staleResolvers.push(resolve) }))
    render(<EmptySession />)
    await waitFor(() => expect(staleResolvers.length).toBeGreaterThan(0))
    await pickProject()
    setComposerText('@', 1)
    expect(await screen.findByText('current-plugin')).toBeInTheDocument()
    await act(async () => {
      staleResolvers.forEach(resolve => resolve({ plugins: [candidate('stale-plugin')], skills: [] }))
    })
    expect(screen.queryByText('stale-plugin')).not.toBeInTheDocument()
    expect(screen.getByText('current-plugin')).toBeInTheDocument()
  })

  it('refreshes empty-session slash commands after plugin reloads', async () => {
    mocks.listSkills
      .mockResolvedValueOnce({ skills: [] })
      .mockResolvedValueOnce({
        skills: [
          {
            name: 'draw:render',
            description: 'Render with the drawing plugin.',
            userInvocable: true,
          },
        ],
      })

    render(<EmptySession />)

    await waitFor(() => {
      expect(mocks.listSkills).toHaveBeenCalledTimes(1)
    })

    act(() => {
      usePluginStore.setState({
        lastReloadSummary: {
          enabled: 1,
          disabled: 0,
          skills: 1,
          agents: 0,
          hooks: 0,
          mcpServers: 0,
          lspServers: 0,
          errors: 0,
        },
      })
    })

    await waitFor(() => {
      expect(mocks.listSkills).toHaveBeenCalledTimes(2)
    })
  })

  it('finds /clear without recommending it in an empty session', async () => {
    render(<EmptySession />)

    setComposerText('/', 1)
    expect(await screen.findByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: '/clear' })).not.toBeInTheDocument()

    setComposerText('/clear', 6)
    expect(await screen.findByRole('option', { name: '/clear' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: '/goal' })).not.toBeInTheDocument()
  })

  it('prioritizes enabled plugin slash commands by command name when filtering', async () => {
    mocks.listSkills.mockResolvedValueOnce({
      skills: [
        {
          name: 'agent-team-orchestrator',
          description: 'Agent Teams can use Subagent orchestration.',
          userInvocable: true,
        },
        {
          name: 'lark-calendar',
          description: 'Includes suggestion helpers.',
          userInvocable: true,
        },
        {
          name: 'superpowers:brainstorming',
          description: 'Creative work planning.',
          userInvocable: true,
        },
      ],
    })

    render(<EmptySession />)

    await waitFor(() => {
      expect(mocks.listSkills).toHaveBeenCalledTimes(1)
    })

    setComposerText('/su', 3)

    await waitFor(() => {
      const commandOptions = screen.getAllByRole('option')
      expect(commandOptions[0]).toHaveTextContent('superpowers:brainstorming')
    })
  })

  it('uses the grouped accessible slash menu and preserves skill source labels', async () => {
    mocks.listSkills.mockResolvedValueOnce({
      skills: [
        {
          name: 'project-audit',
          description: 'Audit this project.',
          source: 'project',
          userInvocable: true,
        },
        {
          name: 'drawing:render',
          description: 'Render with the drawing plugin.',
          source: 'plugin',
          userInvocable: true,
        },
      ],
    })

    render(<EmptySession />)

    await waitFor(() => {
      expect(mocks.listSkills).toHaveBeenCalledTimes(1)
    })

    setComposerText('/a', 2)

    const listbox = await screen.findByRole('listbox', { name: 'Slash commands' })
    const combobox = screen.getByRole('combobox', { name: 'Message' })
    const systemCommand = screen.getByText('/status')
    const skillsHeading = screen.getByText('Skills')
    const projectSkill = screen.getByText('project-audit')
    const pluginSkill = screen.getByText('drawing:render')

    expect(systemCommand.compareDocumentPosition(skillsHeading)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    expect(skillsHeading.compareDocumentPosition(projectSkill)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    expect(projectSkill.closest('[role="option"]')).toHaveTextContent('Project')
    expect(pluginSkill.closest('[role="option"]')).toHaveTextContent('Plugin')
    expect(combobox).toHaveAttribute('aria-controls', listbox.id)
    expect(combobox).toHaveAttribute(
      'aria-activedescendant',
      screen.getAllByRole('option')[0]!.id,
    )
  })

  it('offers active agents as slash entries that insert /agent with the selected type', async () => {
    mocks.listAgents.mockResolvedValue({
      activeAgents: [
        {
          agentType: 'debugger',
          description: 'Debug failures',
          modelDisplay: 'OPUS',
          source: 'userSettings',
          isActive: true,
        },
      ],
      allAgents: [],
    })

    render(<EmptySession />)

    await waitFor(() => {
      expect(mocks.listAgents).toHaveBeenCalledWith(undefined)
    })

    setComposerText('/debug', 6)

    const agentOption = await screen.findByText('/agent debugger')
    fireEvent.click(agentOption)

    expect(getComposerText()).toBe('/agent debugger ')
    await finishDraftLoads()
  })

  it('opens the draft model selector for /model without creating or sending a session', async () => {
    useSettingsStore.setState({
      chatSendBehavior: 'enter',
    })

    render(<EmptySession />)

    const input = getComposerElement()
    setComposerText('/model', 6)

    fireEvent.keyDown(input, { key: 'Enter' })

    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(await screen.findByTestId('model-selector-dropdown')).toHaveTextContent('Model selector opened')
    expect(getComposerText()).toBe('')
  })

  // Same guard as the ChatInput hero test: this flex row is what the new-tab
  // page renders, and an unbreakable run (long URL, hash) would otherwise
  // grow the composer past the panel border.
  it('keeps min-w-0 on the composer wrapper so unbreakable runs cannot widen it', () => {
    render(<EmptySession />)

    const wrapper = getComposerElement().parentElement
    expect(wrapper).toHaveClass('flex-1')
    expect(wrapper).toHaveClass('min-w-0')
    return finishDraftLoads()
  })

  it('shows /save-workflow help without creating or sending a session', async () => {
    useSettingsStore.setState({ chatSendBehavior: 'enter' })

    render(<EmptySession />)

    setComposerText('/save-workflow', '/save-workflow'.length)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.getProviderAuthStatus).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(await screen.findByText('Save workflow')).toBeInTheDocument()
    expect(screen.getByText(/Complete a workflow in this session/)).toBeInTheDocument()
    expect(getComposerText()).toBe('')
  })

  it('selects a highlighted agent entry from /agent without creating a session', async () => {
    useSettingsStore.setState({
      chatSendBehavior: 'enter',
    })
    mocks.listAgents.mockResolvedValue({
      activeAgents: [
        {
          agentType: 'debugger',
          description: 'Debug failures',
          modelDisplay: 'OPUS',
          source: 'userSettings',
          isActive: true,
        },
      ],
      allAgents: [],
    })

    render(<EmptySession />)

    await waitFor(() => {
      expect(mocks.listAgents).toHaveBeenCalledWith(undefined)
    })

    const input = getComposerElement()
    setComposerText('/agent', 6)

    await screen.findByText('/agent debugger')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(getComposerText()).toBe('/agent debugger ')
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    await finishDraftLoads()
  })

  // The launch controls used to be a bar welded under the composer, which is
  // what forced the panel's squared bottom edge and the third divider line.
  // They are one pill in the toolbar now, so the panel is fully rounded and
  // the row the pill sits in is the same one holding "+" and the model.
  it('puts the run-location pill in the composer toolbar, not on a bar of its own', async () => {
    render(<EmptySession />)

    const panel = screen.getByTestId('empty-session-composer-panel')
    expect(panel).toHaveClass('rounded-[var(--radius-3xl)]', 'p-3', 'glass-panel--composer')
    expect(panel).toHaveClass('workbench-composer')
    expect(screen.getByTestId('empty-session-toolbar')).toHaveClass('composer-controls')
    expect(panel.querySelector('[contenteditable="true"]')).toHaveClass('min-h-12', 'max-h-[200px]')
    expect(panel).not.toHaveClass('rounded-b-none')

    await pickProject()

    const pill = await screen.findByRole('button', { name: 'Location: project / main' })
    expect(panel).toContainElement(pill)
    expect(pill).toHaveClass('h-7')

    // Same toolbar row as Run — that row is the whole point of the change.
    const toolbarRow = pill.closest('.justify-between')
    expect(toolbarRow).toContainElement(screen.getByRole('button', { name: /Run/i }))
  })

  it('creates a session with the selected project and branch when submitted', async () => {
    render(<EmptySession />)

    setComposerText('draft question', 14)
    await pickProject()

    expect(mocks.createSession).not.toHaveBeenCalled()

    await waitFor(() => {
      expect(screen.getByText('main')).toBeInTheDocument()
    })

    const runButton = screen.getByRole('button', { name: /Run/i })
    await waitFor(() => {
      expect(runButton).not.toBeDisabled()
    })

    fireEvent.click(runButton)

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({
        workDir: '/workspace/project',
        repository: { branch: 'main', worktree: false },
        permissionMode: 'default',
      })
    })

    expect(useTabStore.getState().activeTabId).toBe('draft-session')
    expect(useTabStore.getState().tabs).toEqual([
      { sessionId: 'draft-session', title: 'draft question', type: 'session', status: 'idle' },
    ])
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'draft-session',
      workDir: '/workspace/project',
    })
    const messages = useChatStore.getState().sessions['draft-session']?.messages ?? []
    expect(messages[messages.length - 1]).toMatchObject({
      type: 'user_text',
      content: 'draft question',
    })
    expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', {
      type: 'user_message',
      content: 'draft question',
      attachments: [],
    })
    expect(mocks.wsConnect).toHaveBeenCalledWith('draft-session')
    expect(mocks.appendPrompt).toHaveBeenCalledWith({ sessionId: 'draft-session', display: 'draft question' })
    expect(useSessionRuntimeStore.getState().selections['draft-session']).toBeUndefined()
  })

  it('prompt history arrows skip project reads when off and still record the first send', async () => {
    const previous = useWorkbenchPreferences.getState()
    onTestFinished(() => useWorkbenchPreferences.setState(previous, true))
    useWorkbenchPreferences.setState({ promptHistoryArrows: false })
    render(<EmptySession />)
    await pickProject()
    setComposerText('first question', 5)
    const run = screen.getByRole('button', { name: 'Run' })
    await waitFor(() => expect(run).toBeEnabled())

    for (const key of ['ArrowUp', 'ArrowDown']) {
      expect(fireEvent.keyDown(getComposerElement(), { key })).toBe(true)
    }
    expect(mocks.promptHistory).not.toHaveBeenCalled()
    expect(getComposerText()).toBe('first question')
    expect(mocks.createSession).not.toHaveBeenCalled()

    fireEvent.click(run)
    await waitFor(() => expect(mocks.appendPrompt).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'draft-session', display: 'first question',
    }))
    expect(mocks.createSession).toHaveBeenCalledOnce()
  })

  it('prompt history arrows restore only the current project draft after moving a pending history read', async () => {
    const previous = useWorkbenchPreferences.getState()
    onTestFinished(() => {
      useWorkbenchPreferences.setState(previous, true)
      mocks.promptHistory.mockReset()
    })
    const first = '/workspace/first'
    const second = '/workspace/project'
    useUIStore.getState().startNewSessionDraft(first)
    const revision = useUIStore.getState().newSessionDraft!.revision
    mocks.getRepositoryContext.mockResolvedValueOnce({ ...notGitRepositoryContext(), workDir: first })
    const pending = Promise.withResolvers<{ entries: PromptHistoryItem[] }>()
    mocks.promptHistory.mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ entries: [{ display: 'second project history', timestamp: 2 }] })
    const view = render(<EmptySession draftRevision={revision} initialWorkDir={first} />)
    fireEvent.keyDown(getComposerElement(), { key: 'ArrowUp' })
    const [scope, signal] = mocks.promptHistory.mock.calls[0]!
    expect(scope.project).toBe(first)
    expect(signal.aborted).toBe(false)

    view.rerender(<EmptySession draftRevision={revision} initialWorkDir={second} />)
    expect(signal.aborted).toBe(true)
    setComposerText('second project draft')
    fireEvent.keyDown(getComposerElement(), { key: 'ArrowUp' })
    await waitFor(() => expect(getComposerText()).toBe('second project history'))
    expect(mocks.promptHistory.mock.calls[1]![0].project).toBe(second)
    act(() => useWorkbenchPreferences.setState({ promptHistoryArrows: false }))
    expect(getComposerText()).toBe('second project draft')

    await act(async () => pending.resolve({ entries: [{ display: 'first project history', timestamp: 1 }] }))
    expect(getComposerText()).toBe('second project draft')
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it('optimizes with this draft selection and discards a reply after changing model or hiding the draft', async () => {
    const chosen = { providerId: 'custom', modelId: 'model-1' }
    useSessionRuntimeStore.getState().setSelection('__draft__', chosen)
    const view = render(<EmptySession />)
    setComposerText('a draft', 7)
    for (const next of [{ providerId: null, modelId: 'claude-sonnet-4-5' }, null]) {
      let resolve!: (result: { text: string }) => void
      mocks.optimizeDraft.mockReturnValueOnce(new Promise(done => { resolve = done }))
      fireEvent.click(screen.getByRole('button', { name: 'Improve draft' }))
      const [id, text, signal, selection] = mocks.optimizeDraft.mock.calls.at(-1)!
      expect([id, text, selection]).toEqual([null, 'a draft', next ? chosen : { providerId: null, modelId: 'claude-sonnet-4-5' }])
      if (next) act(() => useSessionRuntimeStore.getState().setSelection('__draft__', next))
      else view.rerender(<EmptySession visible={false} />)
      expect(signal.aborted).toBe(true)
      await act(async () => resolve({ text: 'late' }))
      expect(getComposerText()).toBe('a draft')
    }
  })

  it('opens the desktop runtime chooser with the latest unsent draft and model before credentials or prewarm', async () => {
    mocks.isDesktopRuntime = true
    const selected = { providerId: 'custom', modelId: 'loopback' }
    useSessionRuntimeStore.getState().setSelection('__draft__', selected)
    render(<EmptySession initialWorkDir="/workspace/project" />)
    setComposerText('/model', 6)
    const choose = screen.getByRole('button', { name: 'Choose agent' })
    await waitFor(() => expect(choose).toBeEnabled())
    fireEvent.click(choose)
    await waitFor(() => expect(mocks.wsConnect).toHaveBeenCalledWith('draft-session'))
    expect(useTabStore.getState().activeTabId).toBe('draft-session')
    expect(useSessionRuntimeStore.getState().selections['draft-session']).toEqual(selected)
    const session = useChatStore.getState().sessions['draft-session']!
    expect(session.composerDraft?.input).toBe('/model')
    expect(session.repositoryLaunchDraft).toMatchObject({ workDir: '/workspace/project', branchAutomatic: true })
    expect(mocks.getProviderAuthStatus).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('stores and replays a draft runtime only when the user explicitly selected one', async () => {
    useSessionRuntimeStore.getState().setSelection('__draft__', {
      providerId: 'provider-explicit',
      modelId: 'model-explicit',
    })

    render(<EmptySession />)

    setComposerText('draft question', 14)

    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'default' })
    })

    expect(useSessionRuntimeStore.getState().selections['draft-session']).toEqual({
      providerId: 'provider-explicit',
      modelId: 'model-explicit',
    })
    expect(useSessionRuntimeStore.getState().selections['__draft__']).toBeUndefined()
    expect(mocks.wsSend.mock.calls.slice(0, 2)).toEqual([
      [
        'draft-session',
        {
          type: 'set_runtime_config',
          providerId: 'provider-explicit',
          modelId: 'model-explicit',
        },
      ],
      ['draft-session', { type: 'prewarm_session' }],
    ])
  })

  it('creates a new session with the draft Auto permission mode', async () => {
    render(<EmptySession />)

    fireEvent.click(screen.getByRole('button', { name: 'Permission mode: default' }))
    setComposerText('run automatically', 17)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'auto' })
    })
  })

  // The draft now stays mounted while Settings is open. A mode copied once at
  // mount kept launching "skip permissions" after the user turned it off.
  it('follows the global permission default until this draft picks its own mode', async () => {
    mocks.createSession.mockResolvedValue({ sessionId: 'followed-mode-session' })
    useSettingsStore.setState({ permissionMode: 'bypassPermissions' })
    render(<EmptySession />)
    expect(screen.getByRole('button', { name: 'Permission mode: bypassPermissions' })).toBeInTheDocument()

    act(() => useSettingsStore.setState({ permissionMode: 'default' }))
    expect(screen.getByRole('button', { name: 'Permission mode: default' })).toBeInTheDocument()

    setComposerText('ask before acting', 17)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'default' })
    })
  })

  it('keeps a permission mode picked in this draft when the global default changes', async () => {
    mocks.createSession.mockResolvedValue({ sessionId: 'picked-mode-session' })
    render(<EmptySession />)
    // The mocked selector picks Auto.
    fireEvent.click(screen.getByRole('button', { name: 'Permission mode: default' }))
    act(() => useSettingsStore.setState({ permissionMode: 'bypassPermissions' }))
    expect(screen.getByRole('button', { name: 'Permission mode: auto' })).toBeInTheDocument()

    setComposerText('run automatically', 17)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'auto' })
    })
  })

  it('carries the global effort into the first draft selection for ChatGPT Official', async () => {
    useSettingsStore.setState({ effortLevel: 'low' })
    useProviderStore.setState({
      providers: [],
      activeId: 'openai-official',
      providerOrder: ['claude-official', 'openai-official', 'grok-official'],
      hasLoadedProviders: true,
    })

    render(<EmptySession />)

    setComposerText('draft question', 14)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'default' })
    })

    expect(useSessionRuntimeStore.getState().selections['draft-session']).toMatchObject({
      providerId: 'openai-official',
      effortLevel: 'low',
    })
  })

  it('carries the global effort and the bundled DeepSeek model into the first draft selection for the DeepSeek Account', async () => {
    const previous = useSettingsStore.getState()
    const restoreSettings = {
      effortLevel: previous.effortLevel,
      currentModel: previous.currentModel,
      activeProviderName: previous.activeProviderName,
    }
    useSettingsStore.setState({ effortLevel: 'high', currentModel: null, activeProviderName: 'DeepSeek Account' })
    useProviderStore.setState({
      providers: [],
      activeId: 'deepseek-account',
      providerOrder: ['claude-official', 'openai-official', 'grok-official', 'deepseek-account'],
      hasLoadedProviders: true,
    })

    render(<EmptySession />)

    setComposerText('draft question', 14)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'default' })
    })

    try {
      expect(useSessionRuntimeStore.getState().selections['draft-session']).toEqual({
        providerId: 'deepseek-account',
        modelId: 'deepseek-flash[1m]',
        effortLevel: 'high',
      })
    } finally {
      act(() => useSettingsStore.setState(restoreSettings))
    }
  })

  it.each([true, false])('materializes raw provider models with 1M=%s before the first draft message', async (enabled) => {
    useProviderStore.setState({
      providers: [{
        id: 'provider-minimax',
        presetId: 'minimax',
        name: 'MiniMax',
        apiKey: 'sk-minimax',
        baseUrl: 'https://api.minimaxi.com/anthropic',
        apiFormat: 'anthropic',
        runtimeKind: 'anthropic_compatible',
        models: {
          main: 'MiniMax-M3',
          haiku: 'MiniMax-M3',
          sonnet: 'MiniMax-M3',
          opus: 'MiniMax-M3',
        },
        model1mSupport: { main: enabled, fable: enabled, haiku: enabled, sonnet: enabled, opus: enabled },
        toolSearchEnabled: true,
      }],
      activeId: 'provider-minimax',
      providerOrder: ['provider-minimax', 'claude-official', 'openai-official', 'grok-official'],
      hasLoadedProviders: true,
    })

    render(<EmptySession />)

    setComposerText('draft question', 14)

    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'default' })
    })

    expect(useSessionRuntimeStore.getState().selections['draft-session']).toEqual({
      providerId: 'provider-minimax',
      modelId: enabled ? 'MiniMax-M3[1m]' : 'MiniMax-M3',
      effortLevel: 'low',
    })
    expect(mocks.wsSend.mock.calls.slice(0, 3)).toEqual([
      [
        'draft-session',
        {
          type: 'set_runtime_config',
          providerId: 'provider-minimax',
          modelId: enabled ? 'MiniMax-M3[1m]' : 'MiniMax-M3',
          effortLevel: 'low',
        },
      ],
      ['draft-session', { type: 'prewarm_session' }],
      [
        'draft-session',
        {
          type: 'user_message',
          content: 'draft question',
          attachments: [],
        },
      ],
    ])
  })

  it('materializes the resolved Claude OAuth model before the first draft message', async () => {
    mocks.getProviderAuthStatus.mockResolvedValue({
      hasAuth: true,
      source: 'claude-oauth',
      activeProvider: 'Claude Official',
    })
    useSettingsStore.setState({
      currentModel: {
        id: 'claude-sonnet-5',
        name: 'Sonnet 5',
        description: 'Claude OAuth Pro default',
        context: '1m',
      },
      effortLevel: 'high',
      activeProviderName: null,
    })
    useProviderStore.setState({
      providers: [],
      activeId: null,
      providerOrder: ['claude-official', 'openai-official', 'grok-official'],
      hasLoadedProviders: true,
    })

    render(<EmptySession />)
    setComposerText('Claude OAuth question', 21)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'default' })
    })

    expect(useSessionRuntimeStore.getState().selections['draft-session']).toEqual({
      providerId: null,
      modelId: 'claude-sonnet-5',
      effortLevel: 'high',
    })
    expect(mocks.wsSend.mock.calls.slice(0, 3)).toEqual([
      [
        'draft-session',
        {
          type: 'set_runtime_config',
          providerId: null,
          modelId: 'claude-sonnet-5',
          effortLevel: 'high',
        },
      ],
      ['draft-session', { type: 'prewarm_session' }],
      [
        'draft-session',
        {
          type: 'user_message',
          content: 'Claude OAuth question',
          attachments: [],
        },
      ],
    ])
  })

  it('opens provider settings instead of creating a session when no model authentication exists', async () => {
    mocks.getProviderAuthStatus.mockResolvedValue({ hasAuth: false, source: 'none' })

    render(<EmptySession />)

    setComposerText('draft question', 14)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.getProviderAuthStatus).toHaveBeenCalledTimes(1)
    })
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(useUIStore.getState().pendingSettingsTab).toBe('providers')
    expect(useTabStore.getState().activeTabId).toBe('__settings__')
  })

  // The gate used to ask only about the global default. A draft that picked a
  // saved DeepSeek model while the default Claude login had expired was sent to
  // Settings with no session and no word about why.
  it('checks the credentials of the model chosen in the draft, not the global default', async () => {
    mocks.createSession.mockResolvedValue({ sessionId: 'explicit-auth-session' })
    mocks.getProviderAuthStatus.mockImplementation(async (providerId?: string) => (
      providerId === 'provider-explicit'
        ? { hasAuth: true, source: 'agentmates-provider' }
        : { hasAuth: false, source: 'none' }
    ))
    useSessionRuntimeStore.getState().setSelection('__draft__', {
      providerId: 'provider-explicit',
      modelId: 'model-explicit',
    })

    render(<EmptySession />)
    setComposerText('draft question', 14)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'default' })
    })
    expect(mocks.getProviderAuthStatus).toHaveBeenCalledTimes(1)
    expect(mocks.getProviderAuthStatus).toHaveBeenCalledWith('provider-explicit')
    expect(useSessionRuntimeStore.getState().selections['explicit-auth-session']).toEqual({
      providerId: 'provider-explicit',
      modelId: 'model-explicit',
    })
    expect(useTabStore.getState().activeTabId).toBe('explicit-auth-session')
    expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  })

  it('asks about Claude Official by its id when the draft chose an official Claude model', async () => {
    mocks.createSession.mockResolvedValue({ sessionId: 'official-auth-session' })
    useSessionRuntimeStore.getState().setSelection('__draft__', {
      providerId: null,
      modelId: 'claude-sonnet-5',
    })

    render(<EmptySession />)
    setComposerText('draft question', 14)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))
    expect(mocks.getProviderAuthStatus).toHaveBeenCalledTimes(1)
    expect(mocks.getProviderAuthStatus).toHaveBeenCalledWith('claude-official')
  })

  it('names the chosen model when it has no usable credentials and keeps the draft', async () => {
    mocks.getProviderAuthStatus.mockResolvedValue({ hasAuth: false, source: 'none' })
    useProviderStore.setState({
      providers: [{
        id: 'provider-explicit',
        presetId: 'deepseek',
        name: 'My DeepSeek',
        apiKey: 'sk-test',
        baseUrl: 'https://api.deepseek.test/anthropic',
        apiFormat: 'anthropic',
        models: { main: 'deepseek-flash', haiku: 'deepseek-flash', sonnet: 'deepseek-flash', opus: 'deepseek-flash' },
      }],
      activeId: null,
      hasLoadedProviders: true,
    })
    useSessionRuntimeStore.getState().setSelection('__draft__', {
      providerId: 'provider-explicit',
      modelId: 'deepseek-flash',
    })

    render(<EmptySession />)
    setComposerText('draft question', 14)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => expect(useTabStore.getState().activeTabId).toBe('__settings__'))
    expect(mocks.getProviderAuthStatus).toHaveBeenCalledTimes(1)
    expect(mocks.getProviderAuthStatus).toHaveBeenCalledWith('provider-explicit')
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(useUIStore.getState().pendingSettingsTab).toBe('providers')
    expect(useUIStore.getState().toasts).toContainEqual(expect.objectContaining({
      type: 'warning',
      message: 'deepseek-flash (My DeepSeek) has no usable credentials. Sign in or add an API key in Model Settings, or pick another model.',
    }))
    expect(getComposerText()).toBe('draft question')
  })

  it('still checks the global default, and names it, when the draft has no model of its own', async () => {
    mocks.getProviderAuthStatus.mockResolvedValue({ hasAuth: false, source: 'none' })
    useSettingsStore.setState({
      currentModel: { id: 'claude-sonnet-5', name: 'Sonnet 5', description: 'Default', context: '1m' },
    })
    useProviderStore.setState({ providers: [], activeId: null, hasLoadedProviders: true })

    render(<EmptySession />)
    setComposerText('draft question', 14)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => expect(useTabStore.getState().activeTabId).toBe('__settings__'))
    expect(mocks.getProviderAuthStatus).toHaveBeenCalledTimes(1)
    // No providerId: the server keeps evaluating the global default.
    expect(mocks.getProviderAuthStatus.mock.calls[0]?.[0]).toBeUndefined()
    expect(useUIStore.getState().toasts).toContainEqual(expect.objectContaining({
      type: 'warning',
      message: 'Sonnet 5 (Claude Official) has no usable credentials. Sign in or add an API key in Model Settings, or pick another model.',
    }))
  })

  describe('pending first-message files', () => {
    it.each(['Take photo', 'Choose from photos'])('blocks phone submission during %s until the first attachment is ready', async choice => {
      const workspace = phoneDrafts('/projects')
      workspace.photoPicker = true
      const photo = Promise.withResolvers<{ name: string; data: string }[]>()
      workspace.pickImages = vi.fn(() => photo.promise)
      await openDraft('/projects/Alpha')
      render(<ContentRouter />)
      setComposerText('inspect')
      fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
      fireEvent.click(screen.getByText('Add files or photos'))
      fireEvent.click(screen.getByText(choice))
      const run = screen.getByRole('button', { name: 'Run' })
      await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
      expect(mocks.createSession).not.toHaveBeenCalled()
      expect(run).toBeDisabled()
      expect(run).toHaveAttribute('aria-busy', 'true')
      await act(async () => photo.resolve([{ name: 'photo.jpg', data: 'cGl4ZWxz' }]))
      expect(run).toBeEnabled()
      expect(mocks.createSession).not.toHaveBeenCalled()
      fireEvent.click(run)
      await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', expect.objectContaining({
        type: 'user_message', content: 'inspect',
        attachments: [expect.objectContaining({ name: 'photo.jpg', data: 'data:image/jpeg;base64,cGl4ZWxz' })],
      })))
    })

    it('includes a restored file in the phone budget before reading another document', async () => {
      const workspace = phoneDrafts()
      const previous = { id: 'old', type: 'file' as const, name: 'keep.pdf', data: 'A'.repeat(512 * 1024) }
      workspace.saveNewDraft({ input: 'check this', workDir: '/a', team: false, attachments: [previous] }, '/a')
      render(<ContentRouter />)
      const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
      onTestFinished(() => read.mockRestore())
      const file = new File(['fixture'], 'late.txt')
      vi.spyOn(file, 'size', 'get').mockReturnValue(384 * 1024)
      await act(async () => {
        fireEvent.drop(screen.getByTestId('empty-session-composer-panel'), { dataTransfer: { types: ['Files'], files: [file] } })
      })
      expect(read).not.toHaveBeenCalled()
      expect(workspace.getProjectDraft('/a')?.attachments).toEqual([previous])
      expect(getComposerText()).toBe('check this')
      expect(useUIStore.getState().toasts.at(-1)?.type).toBe('error')
      expect(mocks.createSession).not.toHaveBeenCalled()
    })

    it('starts a new scene without carrying over a file that already finished reading', async () => {
      render(<EmptySession />)
      setComposerText('private draft')
      const file = new File(['private'], 'private.txt', { type: 'text/plain' })
      fireEvent.drop(screen.getByTestId('empty-session-composer-panel'), {
        dataTransfer: { types: ['Files'], files: [file] },
      })
      expect(await screen.findByText('private.txt')).toBeInTheDocument()
      act(() => useUIStore.getState().seedSceneDraft('new scene'))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', {
        type: 'user_message', content: 'new scene', attachments: [],
      })
    })

    it.each([
      ['drop', 'project'], ['paste', 'project'], ['select', 'project'], ['picker', 'project'],
      ['drop', 'scene'], ['paste', 'revision'], ['drop', 'send'], ['paste', 'replace'], ['drop', 'typing'],
    ] as const)('checks a delayed %s after %s at the outgoing frame', async (source, change) => {
      const readers: FileReader[] = []
      const read = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader) {
        readers.push(this)
      })
      onTestFinished(() => read.mockRestore())
      useUIStore.getState().startNewSessionDraft()
      const revision = useUIStore.getState().newSessionDraft!.revision
      const view = render(<EmptySession draftRevision={revision} />)
      setComposerText('draft', 5)
      const file = new File(['late'], 'late.txt', { type: 'text/plain' })
      const transfer = { types: ['Files'], files: [file], getData: () => '' }
      const picker = view.container.querySelector<HTMLInputElement>('input[type="file"]')!
      const select = () => fireEvent.change(picker, { target: { files: [file] } })
      if (source === 'drop') {
        fireEvent.drop(screen.getByTestId('empty-session-composer-panel'), { dataTransfer: transfer })
      } else if (source === 'paste') {
        fireEvent.paste(getComposerElement(), { clipboardData: transfer })
      } else {
        const open = vi.spyOn(picker, 'click')
        onTestFinished(() => open.mockRestore())
        fireEvent.click(screen.getByLabelText('Open composer tools'))
        fireEvent.click(screen.getByText('Add files or photos'))
        expect(open).toHaveBeenCalledOnce()
        if (source === 'select') select()
      }
      expect(readers).toHaveLength(source === 'picker' ? 0 : 1)
      const send = async () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      if (change === 'project') {
        await pickProject()
        expect(useUIStore.getState().newSessionDraft?.workDir).toBe('/workspace/project')
      } else if (change === 'scene') {
        act(() => useUIStore.getState().seedSceneDraft('draft'))
        expect(useUIStore.getState().pendingSceneDraft).toBeNull()
      } else if (change === 'revision') {
        act(() => {
          useUIStore.setState({ newSessionDraft: null })
          useUIStore.getState().startNewSessionDraft()
        })
        view.rerender(<EmptySession draftRevision={useUIStore.getState().newSessionDraft!.revision} />)
      } else if (change === 'send') {
        await send()
        expect(getComposerText()).toBe('')
        setComposerText('next')
      } else if (change === 'replace') {
        setComposerText('different')
      } else {
        const editor = getComposerView()
        act(() => editor.dispatch(editor.state.tr.insertText(' continued')))
      }
      await act(async () => {
        if (source === 'picker') select()
        for (const reader of readers) {
          Object.defineProperty(reader, 'result', { value: 'data:text/plain;base64,bGF0ZQ==' })
          reader.dispatchEvent(new Event('load'))
        }
      })
      if (change === 'send') {
        expect(screen.queryByTestId('composer-attachment-tray')).toBeNull()
      } else {
        await send()
      }
      const frames = mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
      expect(frames).toEqual([['draft-session', expect.objectContaining({
        content: change === 'typing' ? 'draft continued' : change === 'replace' ? 'different' : 'draft',
        attachments: change === 'typing' ? [expect.objectContaining({ name: 'late.txt' })] : [],
      })]])
    })
  })

  it.each([true, false])('returns focus after removing the last image only to a visible draft (visible=%s)', async visible => {
    const workspace = new PhoneWorkspace({ postMessage: vi.fn() })
    workspace.newDraft = {
      input: 'draft', workDir: '', mentions: [], team: false,
      attachments: [{ id: 'shot', type: 'image', name: 'draft.png', data: 'data:image/png;base64,AAAA' }],
    }
    mocks.workspace = workspace
    useUIStore.getState().startNewSessionDraft()
    const revision = useUIStore.getState().newSessionDraft!.revision
    render(<EmptySession draftRevision={revision} visible={visible} />)
    const remove = await screen.findByRole('button', { name: 'Remove draft.png' })
    const editor = getComposerView()
    const focus = vi.spyOn(editor, 'focus')
    onTestFinished(() => { focus.mockRestore() })
    remove.focus()
    fireEvent.click(remove)
    await Promise.resolve()
    expect(remove).not.toBeInTheDocument()
    expect(focus).toHaveBeenCalledTimes(visible ? 1 : 0)
    if (visible) expect(editor.dom).toHaveFocus()
    else expect(editor.dom).not.toHaveFocus()
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('adds the phone camera result to the same project draft without creating a session', async () => {
    const workspace = phoneDrafts('/projects')
    workspace.photoPicker = true
    const pick = vi.fn().mockResolvedValue([{ name: 'photo.jpg', data: 'cGl4ZWxz' }])
    workspace.pickImages = pick
    await openDraft('/projects/Alpha')
    render(<ContentRouter />)
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    fireEvent.click(screen.getByText('Add files or photos'))
    fireEvent.click(screen.getByText('Take photo'))
    await waitFor(() => expect(workspace.getProjectDraft('/projects/Alpha')?.attachments).toMatchObject([
      { type: 'image', name: 'photo.jpg', mimeType: 'image/jpeg', data: 'data:image/jpeg;base64,cGl4ZWxz' },
    ]))
    expect(pick).toHaveBeenCalledExactlyOnceWith('camera', expect.any(AbortSignal))
    expect(mocks.createSession).not.toHaveBeenCalled()
    await openDraft('/projects/Beta')
    expect(screen.queryByRole('button', { name: 'Remove photo.jpg' })).toBeNull()
    await openDraft('/projects/Alpha')
    expect(screen.getByRole('button', { name: 'Remove photo.jpg' })).toBeVisible()
  })

  it('uses native desktop file paths for draft attachments', async () => {
    mocks.isDesktopRuntime = true
    window.desktopHost = {
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        appMode: false,
        dialogs: true,
        notifications: false,
        previewWebview: false,
        shell: false,
        terminal: false,
        updates: false,
        windowControls: false,
        zoom: false,
      },
      dialogs: {
        open: mocks.dialogOpen,
      },
      webview: {
        onDragDropEvent: vi.fn().mockResolvedValue(mocks.webviewUnlisten),
      },
    } as any
    mocks.dialogOpen.mockResolvedValueOnce([
      'C:\\Users\\Nanmi\\Desktop\\huge-a.log',
      '/Users/nanmi/tmp/huge-b.zip',
    ])

    render(<EmptySession />)

    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    fireEvent.click(screen.getByText('Add files or photos'))

    expect(await screen.findByText('huge-a.log')).toBeInTheDocument()
    expect(await screen.findByText('huge-b.zip')).toBeInTheDocument()

    setComposerText('check these files', 'check these files'.length)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'default' })
    })
    expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', {
      type: 'user_message',
      content: 'check these files',
      attachments: [
        expect.objectContaining({
          type: 'file',
          name: 'huge-a.log',
          path: 'C:\\Users\\Nanmi\\Desktop\\huge-a.log',
          data: undefined,
        }),
        expect.objectContaining({
          type: 'file',
          name: 'huge-b.zip',
          path: '/Users/nanmi/tmp/huge-b.zip',
          data: undefined,
        }),
      ],
    })
  })

  it('shows a drop affordance and sends dropped desktop files as path attachments', async () => {
    mocks.isDesktopRuntime = true
    const droppedFile = new File(['large file'], 'ignored-name.log', { type: 'text/plain' })
    Object.defineProperty(droppedFile, 'path', {
      configurable: true,
      value: '/Users/nanmi/drop/session-context.log',
    })
    const dataTransfer = {
      types: ['Files'],
      files: [droppedFile],
      dropEffect: '',
    }

    render(<EmptySession />)

    const panel = screen.getByTestId('empty-session-composer-panel')
    fireEvent.dragEnter(panel, { dataTransfer })
    expect(screen.getByTestId('empty-session-drop-overlay')).toBeInTheDocument()

    fireEvent.drop(panel, { dataTransfer })

    expect(await screen.findByText('session-context.log')).toBeInTheDocument()
    expect(screen.queryByTestId('empty-session-drop-overlay')).not.toBeInTheDocument()

    setComposerText('use this context', 'use this context'.length)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'default' })
    })
    expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', {
      type: 'user_message',
      content: 'use this context',
      attachments: [
        expect.objectContaining({
          type: 'file',
          name: 'session-context.log',
          path: '/Users/nanmi/drop/session-context.log',
          data: undefined,
        }),
      ],
    })
  })

  it('pastes copied desktop files into a new-session draft as path attachments', async () => {
    mocks.isDesktopRuntime = true
    const copiedFile = new File(['{\"name\":\"cc-haha\"}'], 'ignored-name.json', {
      type: 'application/json',
    })
    Object.defineProperty(copiedFile, 'path', {
      configurable: true,
      value: 'C:\\Users\\Nanmi\\Desktop\\project-context.json',
    })
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      webview: {
        ...browserHost.webview,
        onDragDropEvent: vi.fn().mockResolvedValue(mocks.webviewUnlisten),
      },
    }

    render(<EmptySession />)

    fireEvent.paste(getComposerElement(), {
      clipboardData: {
        files: [],
        // ProseMirror reads text data before consulting our paste handler, so
        // the stub has to answer like a real DataTransfer.
        getData: () => '',
        items: [{
          kind: 'file',
          type: 'application/json',
          getAsFile: () => copiedFile,
        }],
      },
    })

    expect(await screen.findByText('project-context.json')).toBeInTheDocument()

    setComposerText('use this context', 'use this context'.length)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'default' })
    })
    expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', {
      type: 'user_message',
      content: 'use this context',
      attachments: [
        expect.objectContaining({
          type: 'file',
          name: 'project-context.json',
          path: 'C:\\Users\\Nanmi\\Desktop\\project-context.json',
          data: undefined,
        }),
      ],
    })
  })

  it('selects a plugin on the landing composer and sends its runtime request only after Run', async () => {
    const modelText = 'Use plugin "hyperframes@curated" for this request.'
    mocks.listReferences.mockResolvedValue({ skills: [], plugins: [{
      kind: 'plugin', id: 'hyperframes@curated', name: 'hyperframes', displayName: 'HyperFrames',
      description: 'Create HTML videos', source: 'curated', modelText,
    }] })
    render(<EmptySession />)
    setComposerText('@hyper', 6)
    fireEvent.click(await screen.findByRole('option', { name: 'HyperFrames' }))
    await waitFor(() => expect(document.querySelector('[data-mention-kind="plugin"]')).toBeInTheDocument())
    expect(mocks.createSession).not.toHaveBeenCalled()
    fireEvent.keyDown(document.querySelector('[data-mention-kind="plugin"]')!, { key: 'Enter' })
    expect(await screen.findByRole('dialog', { name: 'HyperFrames' })).toHaveTextContent('Create HTML videos')
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', {
      type: 'user_message', content: modelText, attachments: [],
    }))
  })

  it('sends a selected @ directory as an inline @"path" in the first draft message', async () => {
    mocks.search.mockResolvedValueOnce({
      currentPath: '/workspace/project',
      parentPath: null,
      query: 'backend',
      entries: [
        { name: 'backend', path: '/workspace/project/backend', relativePath: 'backend', isDirectory: true },
      ],
    })

    render(<EmptySession />)

    setComposerText('@backend 讲一下这个目录。', '@backend'.length)
    fireEvent.click(await screen.findByRole('option', { name: /backend/i }))

    await waitFor(() => {
      expect(getComposerText()).toBe('@backend/ 讲一下这个目录。')
    })
    expect(document.querySelector('.composer-mention')).toHaveTextContent('@backend/')

    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalled()
    })
    expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', {
      type: 'user_message',
      content: '@"/workspace/project/backend" 讲一下这个目录。',
      attachments: [],
    })
    expect(getComposerText()).toBe('')
  })

  it('keeps slash and @ popovers visible above the empty-session drop target', async () => {
    mocks.search.mockResolvedValueOnce({
      currentPath: '/workspace/project',
      parentPath: null,
      query: '',
      entries: [
        { name: 'README.md', path: '/workspace/project/README.md', isDirectory: false },
      ],
    })

    render(<EmptySession />)

    const panel = screen.getByTestId('empty-session-composer-panel')

    setComposerText('/mcp', 4)
    expect(await screen.findByRole('option', { name: '/mcp' })).toBeInTheDocument()
    expect(panel).toHaveClass('overflow-visible')
    expect(panel).not.toHaveClass('overflow-hidden')

    setComposerText('@readme', 7)
    expect(await screen.findByText('README.md')).toBeInTheDocument()
    expect(panel).toHaveClass('overflow-visible')
    expect(panel).not.toHaveClass('overflow-hidden')
  })

  describe('protected desktop first turn', () => {
    const sessionId = 'draft-session'
    const account = {
      ...phoneProvider, id: 'linked', name: 'Linked', hasApiKey: false,
      models: { ...phoneProvider.models, main: 'linked-model' },
      credentialSource: {
        kind: 'echoflowsihub-app-oauth' as const, subject: 'user', bindingId: 'first',
        models: [{ id: 'linked-model', protocol: 'anthropic_messages' as const }],
      },
    }
    const choice = { providerId: account.id, modelId: account.models.main }

    beforeEach(() => {
      const previous = useSettingsStore.getState()
      onTestFinished(() => useSettingsStore.setState(previous, true))
      mocks.isDesktopRuntime = true
      useProviderStore.setState({ providers: [account, phoneProvider], activeId: account.id, hasLoadedProviders: true })
      useSettingsStore.setState({ activeProviderName: account.name, currentModel: null })
    })

    it.each(['default', 'picked', 'failed'] as const)(
      'waits for the current model after the provider list arrives (%s)', async mode => {
        const { modelsApi } = await import('../api/models')
        const { providersApi } = await import('../api/providers')
        const extra = { id: 'saved-off-slot', name: 'Saved', description: '', context: '' }
        const linked = {
          ...account, editRevision: 'a'.repeat(64),
          credentialSource: {
            ...account.credentialSource,
            models: [...account.credentialSource.models, { id: extra.id, protocol: 'anthropic_messages' as const }],
          },
        }
        useProviderStore.setState({ activeId: phoneProvider.id, providers: [linked, phoneProvider] })
        if (mode === 'picked') useSessionRuntimeStore.getState().setSelection('__draft__', { ...choice })
        vi.mocked(providersApi.list).mockResolvedValueOnce({
          providers: [linked, phoneProvider], activeId: linked.id, providerOrder: [linked.id, phoneProvider.id],
        })
        const catalog = vi.spyOn(modelsApi, 'list').mockResolvedValue({ models: [extra], provider: { id: linked.id, name: linked.name } })
        const pending = Promise.withResolvers<Awaited<ReturnType<typeof modelsApi.getCurrent>>>()
        const current = vi.spyOn(modelsApi, 'getCurrent').mockReturnValue(pending.promise)
        onTestFinished(() => {
          catalog.mockRestore()
          current.mockRestore()
        })
        const loading = useProviderStore.getState().fetchProviders()
        await waitFor(() => expect(current).toHaveBeenCalled())
        expect(useProviderStore.getState()).toMatchObject({ activeId: linked.id, hasLoadedProviders: true, isLoading: true })
        expect(useSettingsStore.getState().currentModel).toBeNull()
        render(<EmptySession />)
        setComposerText('keep this task')
        const run = screen.getByRole('button', { name: 'Run' })
        await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
        expect(mocks.createSession).not.toHaveBeenCalled()
        expect(mocks.getProviderAuthStatus).not.toHaveBeenCalled()
        expect(run).toBeDisabled()
        expect(screen.getByTestId('model-selector')).toBeDisabled()
        expect(screen.queryByRole('button', { name: 'Improve draft' })).not.toBeInTheDocument()
        expect(getComposerText()).toBe('keep this task')
        await act(async () => {
          if (mode === 'failed') pending.reject(new Error('current model unavailable'))
          else pending.resolve({ providerId: linked.id, model: extra })
          await loading
        })
        expect(run).toBeEnabled()
        expect(mocks.wsSend).not.toHaveBeenCalled()
        await act(async () => { fireEvent.click(run) })
        if (mode === 'failed') {
          expect(mocks.createSession).not.toHaveBeenCalled()
          expect(getComposerText()).toBe('keep this task')
          expect(screen.getByTestId('model-selector-dropdown')).toBeVisible()
          return
        }
        expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
          type: 'set_runtime_config', providerId: linked.id, modelId: mode === 'picked' ? choice.modelId : extra.id,
          preserveProvider: true, editRevision: linked.editRevision,
        }))
        act(() => vi.mocked(wsManager.onConnectionState).mock.lastCall![1]('connected'))
        await confirmFirstRuntime(sessionId)
        expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toHaveLength(1)
      },
    )

    it('keeps the editor when the active catalog starts loading during the credential check', async () => {
      const auth = Promise.withResolvers<{ hasAuth: boolean }>()
      mocks.getProviderAuthStatus.mockReturnValueOnce(auth.promise)
      render(<EmptySession />)
      setComposerText('still editing')
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      await waitFor(() => expect(mocks.getProviderAuthStatus).toHaveBeenCalledOnce())
      await act(async () => {
        useProviderStore.setState({ isLoading: true })
        auth.resolve({ hasAuth: true })
      })
      expect(mocks.createSession).not.toHaveBeenCalled()
      expect(getComposerText()).toBe('still editing')
      act(() => useProviderStore.setState({ isLoading: false }))
      expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled()
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it.each([
      { source: 'default', during: 'create', change: 'removed' },
      { source: 'default', during: 'auth', change: 'rebound' },
      { source: 'picked', during: 'create', change: 'rebound' },
      { source: 'restored', during: 'auth', change: 'rebound' },
      { source: 'protected', during: 'auth', change: 'rebound' },
    ] as const)('keeps the $source account binding when $change during $during', async ({ source, during, change }) => {
      if (source === 'picked') useSessionRuntimeStore.getState().setSelection('__draft__', { ...choice })
      if (source === 'restored' || source === 'protected') {
        const restored = { ...choice }
        setProviderIntent(restored, source)
        useSessionRuntimeStore.setState({ selections: { __draft__: restored } })
      }
      const pending = Promise.withResolvers<void>()
      const request = during === 'auth' ? mocks.getProviderAuthStatus : mocks.createSession
      request.mockImplementationOnce(async () => {
        await pending.promise
        return during === 'auth' ? { hasAuth: true } : { sessionId }
      })
      render(<EmptySession />)
      setComposerText('private task')
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      await waitFor(() => expect(request).toHaveBeenCalledOnce())
      const replacement = change === 'removed' ? phoneProvider : {
        ...account, credentialSource: { ...account.credentialSource, bindingId: 'replacement' },
      }
      await act(async () => {
        useProviderStore.setState({ activeId: replacement.id, providers: [replacement] })
        pending.resolve()
      })
      expect(mocks.getProviderAuthStatus).toHaveBeenCalledWith(account.id)
      expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'set_runtime_config' }))
      expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
      expect(useSessionRuntimeStore.getState().selections[sessionId]).toMatchObject(choice)
      expect(useChatStore.getState().getSession(sessionId).composerDraft?.input).toBe('private task')
    })

    it('keeps the desktop draft if opening its tab replaces the selected account', async () => {
      const unsubscribe = useTabStore.subscribe(({ activeTabId }) => {
        if (activeTabId !== sessionId) return
        unsubscribe()
        useSessionRuntimeStore.getState().setSelection(sessionId, {
          providerId: phoneProvider.id, modelId: phoneProvider.models.main,
        })
      })
      onTestFinished(unsubscribe)
      render(<EmptySession />)
      setComposerText('private task')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(useSessionRuntimeStore.getState().selections[sessionId]?.providerId).toBe(phoneProvider.id)
      expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
      expect(useChatStore.getState().getSession(sessionId).composerDraft?.input).toBe('private task')
    })

    it.each(['retired model', 'new authorization'])('offers a new choice before creating a session with a %s', async reason => {
      const retired = reason === 'retired model'
      useSessionRuntimeStore.getState().setSelection('__draft__', retired ? { ...choice, modelId: 'retired' } : { ...choice })
      if (!retired) useProviderStore.setState({
        providers: [{ ...account, credentialSource: { ...account.credentialSource, grantId: 'replaced' } }],
      })
      render(<EmptySession />)
      setComposerText('private task')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(mocks.createSession).not.toHaveBeenCalled()
      expect(screen.getByTestId('model-selector-dropdown')).toBeVisible()
      expect(useUIStore.getState().toasts.at(-1)?.message).toBe(t(retired ? 'echoflowsihub.modelUnavailable' : 'delegation.unavailable'))
      expect(getComposerText()).toBe('private task')
    })

    it.each(['same', 'replaced', 'removed', 'unversioned', 'legacy'] as const)(
      'checks the reconnected desktop draft before creating a session (%s)', async state => {
        const key = 'agentmates-session-runtime'
        const previous = localStorage.getItem(key)
        onTestFinished(() => {
          if (previous === null) localStorage.removeItem(key)
          else localStorage.setItem(key, previous)
        })
        localStorage.removeItem(key)
        const original = { ...account, editRevision: state === 'unversioned' ? undefined : 'a'.repeat(64) }
        useProviderStore.setState({ providers: [original] })
        if (state === 'legacy') localStorage.setItem(key, JSON.stringify({ __draft__: choice }))
        else useSessionRuntimeStore.getState().setSelection('__draft__', { ...choice })
        setSessionRuntimeOwner('disconnected')
        setSessionRuntimeOwner('desktop')
        const current = state === 'replaced' ? {
          ...account, editRevision: 'b'.repeat(64), credentialSource: { ...account.credentialSource, grantId: 'replacement' },
        } : original
        useProviderStore.setState({ providers: state === 'removed' ? [phoneProvider] : [current, phoneProvider] })
        render(<EmptySession />)
        setComposerText('private draft')
        const run = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
        await run()
        if (state !== 'same' && state !== 'legacy') {
          expect(mocks.createSession).not.toHaveBeenCalled()
          expect(mocks.getProviderAuthStatus).not.toHaveBeenCalled()
          expect(mocks.wsSend).not.toHaveBeenCalled()
          expect(getComposerText()).toBe('private draft')
          expect(screen.getByTestId('model-selector-dropdown')).toBeVisible()
          expect(useUIStore.getState().toasts.at(-1)?.message).toBe(t('delegation.unavailable'))
          if (state !== 'replaced') return
          act(() => useSessionRuntimeStore.getState().setSelection('__draft__', { ...choice }))
          await run()
        }
        expect(mocks.createSession).toHaveBeenCalledTimes(1)
        expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
          type: 'set_runtime_config', ...choice, preserveProvider: true, editRevision: current.editRevision,
        }))
        act(() => vi.mocked(wsManager.onConnectionState).mock.lastCall![1]('connected'))
        await confirmFirstRuntime(sessionId)
        expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toEqual([
          [sessionId, expect.objectContaining({ content: 'private draft' })],
        ])
        expect(JSON.parse(localStorage.getItem(key)!).__draft__).toBeUndefined()
      },
    )

    it('sends the submitted default once after its ACK even when another provider becomes active', async () => {
      const auth = Promise.withResolvers<{ hasAuth: boolean }>()
      mocks.getProviderAuthStatus.mockReturnValueOnce(auth.promise)
      render(<EmptySession />)
      setComposerText('private task')
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      await act(async () => {
        useProviderStore.setState({ activeId: phoneProvider.id })
        auth.resolve({ hasAuth: true })
      })
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        type: 'set_runtime_config', ...choice, preserveProvider: true,
      }))
      act(() => vi.mocked(wsManager.onConnectionState).mock.lastCall![1]('connected'))
      await confirmFirstRuntime(sessionId)
      expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toEqual([
        [sessionId, expect.objectContaining({ content: 'private task' })],
      ])
    })

    it.each(['expert', 'directory'])('preserves the %s when saving an unmodified refused queue entry', async mode => {
      mocks.search.mockResolvedValueOnce({
        currentPath: '/workspace/project', parentPath: null, query: 'backend',
        entries: [{ name: 'backend', path: '/workspace/project/backend', relativePath: 'backend', isDirectory: true }],
      })
      const view = render(<EmptySession />)
      if (mode === 'expert') {
        act(() => useUIStore.getState().requestExpertLaunch({ agentType: 'reviewer', prompt: 'Review this', displayName: 'Peer' }))
      } else {
        setComposerText('@backend review this', '@backend'.length)
        fireEvent.click(await screen.findByRole('option', { name: /backend/i }))
        await waitFor(() => expect(getComposerText()).toBe('@backend/ review this'))
      }
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      const chat = useChatStore.getState()
      act(() => vi.mocked(wsManager.onConnectionState).mock.lastCall![1]('connected'))
      const content = mode === 'expert' ? '/agent reviewer Review this' : '@"/workspace/project/backend" review this'
      expect(chat.getSession(sessionId).queuedUserMessages?.[0]?.content).toBe(content)
      act(() => chat.handleServerMessage(sessionId, { type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'refused' }))
      view.rerender(<ChatInput sessionId={sessionId} />)
      const row = within(await screen.findByTestId('pending-user-message'))
      fireEvent.click(row.getByRole('button', { name: 'Edit queued message' }))
      fireEvent.click(row.getByRole('button', { name: 'Save' }))
      expect(chat.getSession(sessionId).queuedUserMessages?.[0]).toMatchObject({ content, paused: true })
      expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
    })
  })

  it('keeps the unsent document when the connection changes during provider lookup', async () => {
    const auth = Promise.withResolvers<{ hasAuth: boolean }>()
    mocks.getProviderAuthStatus.mockReturnValueOnce(auth.promise)
    render(<EmptySession />)
    setComposerText('belongs to the previous server')
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(mocks.getProviderAuthStatus).toHaveBeenCalledOnce())
    await act(async () => {
      endConnection()
      auth.resolve({ hasAuth: true })
    })
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(getComposerText()).toBe('belongs to the previous server')
  })

  it('keeps the submitting draft model when auth completes after a newer selection', async () => {
    let completeAuth!: (value: { hasAuth: boolean }) => void
    mocks.getProviderAuthStatus.mockImplementationOnce(() => new Promise(resolve => { completeAuth = resolve }))
    const first = { providerId: 'first-provider', modelId: 'first-model' }
    const second = { providerId: 'second-provider', modelId: 'second-model' }
    useSessionRuntimeStore.getState().setSelection('__draft__', first)
    useUIStore.getState().startNewSessionDraft('/tmp/first')
    const view = render(<EmptySession />)
    setComposerText('first task', 10)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.getProviderAuthStatus).toHaveBeenCalled())
    act(() => {
      useUIStore.getState().startNewSessionDraft('/tmp/second')
      useSessionRuntimeStore.getState().setSelection('__draft__', second)
    })
    view.unmount()
    await act(async () => completeAuth({ hasAuth: true }))
    expect(useSessionRuntimeStore.getState().selections['draft-session']).toEqual(first)
    expect(useSessionRuntimeStore.getState().selections.__draft__).toEqual(second)
  })

  function renderRuntimeDraft(selection: { providerId: string, modelId: string }) {
    const key = 'agentmates-session-runtime'
    const previous = localStorage.getItem(key)
    onTestFinished(() => {
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
    })
    localStorage.removeItem(key)
    useSessionRuntimeStore.getState().setSelection('__draft__', selection)
    render(<EmptySession />)
    setComposerText('first task', 10)
    return key
  }

  it.each([
    { providerId: 'second-provider', modelId: 'second-model' },
    { providerId: 'openai-official', modelId: 'gpt-6-sol', openAIFastMode: true },
  ])('keeps another window’s draft selection %j when creation finishes', async next => {
    const submitted = { providerId: 'openai-official', modelId: 'gpt-6-sol' }
    const remote = { ...next, extension: { window: 'second' } }
    let complete!: (value: { sessionId: string }) => void
    mocks.createSession.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    const key = renderRuntimeDraft(submitted)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))

    localStorage.setItem(key, JSON.stringify({ __draft__: remote }))
    await act(async () => complete({ sessionId: 'draft-session' }))
    expect(useSessionRuntimeStore.getState().selections['draft-session']).toEqual(submitted)
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ __draft__: remote, 'draft-session': submitted })
  })

  it('keeps the draft if saving the created session selection fails once', async () => {
    const submitted = { providerId: 'first-provider', modelId: 'first-model' }
    const key = renderRuntimeDraft(submitted)
    const original = Storage.prototype.setItem
    let failed = false
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name, value) {
      if (!failed && name === key && JSON.parse(value)['draft-session']) {
        failed = true
        throw new Error('quota')
      }
      original.call(this, name, value)
    })
    try {
      fireEvent.click(screen.getByRole('button', { name: /Run/i }))
      await waitFor(() => expect(mocks.wsConnect).toHaveBeenCalledWith('draft-session'))
      expect(failed).toBe(true)
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ __draft__: submitted })
      expect(useSessionRuntimeStore.getState().selections).toMatchObject({
        __draft__: submitted, 'draft-session': submitted,
      })
    } finally {
      write.mockRestore()
    }
  })

  it('does not clear or activate a newer draft when an older creation finishes', async () => {
    let complete!: (value: { sessionId: string }) => void
    mocks.createSession.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    useUIStore.getState().startNewSessionDraft('/tmp/first')
    const view = render(<EmptySession />)
    setComposerText('first task', 10)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))
    act(() => {
      useUIStore.getState().startNewSessionDraft('/tmp/second')
      useTabStore.getState().setActiveTab(null)
    })
    const newerDraft = useUIStore.getState().newSessionDraft
    view.unmount()
    await act(async () => complete({ sessionId: 'first-session' }))
    expect(useUIStore.getState().newSessionDraft).toEqual(newerDraft)
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(useSessionStore.getState().activeSessionId).toBeNull()
  })

  it('hides the mode row by default and creates a standard conversation', async () => {
    render(<EmptySession />)
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    expect(screen.queryByRole('radiogroup', { name: 'Agent mode' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    setComposerText('edit a file', 11)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalled())
    expect(mocks.createSession.mock.calls[0]![0]).not.toHaveProperty('agentProfile')
  })

  it('clears a hidden lean selection when the setting is disabled, without losing draft text', async () => {
    useSettingsStore.setState({ leanModeEnabled: true })
    const { rerender } = render(<EmptySession />)
    chooseMode('Lean')
    setComposerText('keep these edits', 16)
    rerender(<EmptySession visible={false} />)
    act(() => useSettingsStore.setState({ leanModeEnabled: false }))
    rerender(<EmptySession visible />)
    expect(screen.queryByTestId('agent-profile-chip')).not.toBeInTheDocument()
    expect(getComposerText()).toBe('keep these edits')
    act(() => useSettingsStore.setState({ leanModeEnabled: true }))
    // Switched back on, the hidden lean choice is gone: the draft is standard.
    expect(screen.queryByTestId('agent-profile-chip')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    expect(screen.getByRole('radio', { name: 'Standard' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    act(() => useSettingsStore.setState({ leanModeEnabled: false }))
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalled())
    expect(mocks.createSession.mock.calls[0]![0]).not.toHaveProperty('agentProfile')
  })

  describe('first-message session references', () => {
    const title = 'Auth review'
    const frames = () => mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
    const run = async () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })

    async function selectSession(id: string) {
      const list = vi.spyOn(sessionCollaborationApi, 'list').mockResolvedValue({
        sessions: ['id-a', 'id-b'].map(sessionId => ({
          sessionId, title, cwd: '/repo', status: 'idle', updatedAt: '2026-12-01T00:00:00Z',
        })),
      })
      onTestFinished(() => list.mockRestore())
      setComposerText('@Auth', 5)
      const options = await screen.findAllByRole('option', { name: title })
      expect(options).toHaveLength(2)
      await act(async () => { fireEvent.click(screen.getByTitle(id)) })
      expect(document.querySelector('[data-mention-kind="session"]')).toHaveAttribute('data-mention-id', id)
    }

    it.each(['id-a', 'id-b'])('uses the selected ID %s even when the project changes and creation is delayed', async id => {
      let finish!: (result: { sessionId: string }) => void
      mocks.createSession.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      render(<EmptySession />)
      await selectSession(id)
      await pickProject()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled())
      await run()
      expect(mocks.createSession).toHaveBeenCalledOnce()
      expect(frames()).toHaveLength(0)
      setComposerText('later text')
      await act(async () => finish({ sessionId: 'new-session' }))
      expect(frames()).toEqual([['new-session', {
        type: 'user_message', content: '@Auth review', attachments: [], sessionReferences: [{ sessionId: id }],
      }]])
      expect(useChatStore.getState().sessions['new-session']?.messages.find(row => row.type === 'user_text'))
        .toMatchObject({ content: '@Auth review', sessionReferences: [{ sessionId: id }] })
      expect(useChatStore.getState().sessions['new-session']?.composerDraft)
        .toEqual({ input: 'later text', mentions: [], attachments: [] })
    })

    it.each(['unchanged', 'retyped', 'removed file'])('keeps a refused first message after a delayed creation (%s)', async edit => {
      let finish!: (result: { sessionId: string }) => void
      mocks.createSession.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      mocks.wsConnect.mockImplementationOnce((sessionId: string) => {
        useChatStore.getState().handleServerMessage(sessionId, { type: 'antigravity_session', state: 'resume' })
      })
      render(<EmptySession />)
      await selectSession('id-b')
      const file = new File(['first'], 'first.txt', { type: 'text/plain' })
      fireEvent.drop(screen.getByTestId('empty-session-composer-panel'), {
        dataTransfer: { types: ['Files'], files: [file] },
      })
      expect(await screen.findByText(file.name)).toBeVisible()
      await run()
      // Retyping the same label as plain text must not restore the old pill.
      if (edit === 'retyped') setComposerText('@Auth review ')
      if (edit === 'removed file') fireEvent.click(screen.getByRole('button', { name: 'Remove first.txt' }))
      await act(async () => finish({ sessionId: 'draft-session' }))

      const session = useChatStore.getState().sessions['draft-session']!
      expect(frames()).toHaveLength(0)
      expect(session.messages).toHaveLength(0)
      expect(mocks.appendPrompt).not.toHaveBeenCalled()
      const mentions = [{ kind: 'session', id: 'id-b', label: title, tokenOrdinal: 0 }]
      const attachments = [{ name: file.name, data: 'data:text/plain;base64,Zmlyc3Q=' }]
      if (edit === 'retyped') {
        expect(session.composerDraft).toEqual({ input: '@Auth review ', mentions: [], attachments: [] })
        expect(session.queuedUserMessages).toMatchObject([{
          paused: true, content: '@Auth review', composer: { text: '@Auth review ', mentions },
          attachments, sessionReferences: [{ sessionId: 'id-b' }],
        }])
      } else {
        expect(session.composerDraft).toMatchObject({
          input: '@Auth review ', mentions, attachments: edit === 'removed file' ? [] : attachments,
        })
        expect(session.queuedUserMessages).toHaveLength(0)
      }
    })

    it.each(['plain text', 'removed pill'])('sends an identical label as literal text after %s', async source => {
      render(<EmptySession />)
      if (source === 'removed pill') await selectSession('id-b')
      setComposerText('@Auth review')
      expect(document.querySelector('[data-mention-kind="session"]')).toBeNull()
      await run()
      expect(frames()).toEqual([['draft-session', { type: 'user_message', content: '@Auth review', attachments: [] }]])
    })

    it('transfers the unsent pill to the runtime chooser', async () => {
      mocks.isDesktopRuntime = true
      render(<EmptySession />)
      await selectSession('id-b')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose agent' })) })
      expect(frames()).toHaveLength(0)
      expect(useChatStore.getState().sessions['draft-session']?.composerDraft).toMatchObject({
        input: '@Auth review ', mentions: [{ kind: 'session', id: 'id-b', label: title, tokenOrdinal: 0 }],
      })
    })

    it('checks the reference bytes before creating a session and keeps an oversized draft editable', async () => {
      const access = vi.spyOn(await import('../lib/publicAccessRuntime'), 'isPublicAccessRuntime').mockReturnValue(true)
      onTestFinished(() => access.mockRestore())
      render(<EmptySession />)
      await selectSession('id-a')
      const file = { type: 'file', name: 'limit.txt', mimeType: 'text/plain', data: 'data:text/plain;base64,' }
      const literal = { type: 'user_message', content: '@Auth review', attachments: [file] }
      const remaining = 1024 * 1024 - new TextEncoder().encode(JSON.stringify(literal)).length
      // Fill the remaining space with complete base64 groups. Only the literal frame fits.
      const upload = new File([new Uint8Array(Math.floor(remaining / 4) * 3)], file.name, { type: file.mimeType })
      fireEvent.drop(screen.getByTestId('empty-session-composer-panel'), {
        dataTransfer: { types: ['Files'], files: [upload] },
      })
      expect(await screen.findByText(file.name)).toBeVisible()
      await run()
      expect(mocks.createSession).not.toHaveBeenCalled()
      expect(frames()).toHaveLength(0)
      expect(document.querySelector('[data-mention-id="id-a"]')).toBeInTheDocument()
      expect(screen.getByText(file.name)).toBeVisible()
      setComposerText('@Auth review')
      await run()
      expect(mocks.createSession).toHaveBeenCalledOnce()
      expect(frames()).toHaveLength(1)
      expect(frames()[0]![1].sessionReferences).toBeUndefined()
      expect(frames()[0]![1].attachments[0].name).toBe(file.name)
    })
  })

  it.each(['file', 'skill'] as const)('preserves %s reference metadata through mode selection and submission', async (kind) => {
    useSettingsStore.setState({ leanModeEnabled: true })
    const modelText = 'Use the Skill tool with skill: "code-review" for this request.'
    mocks.listReferences.mockResolvedValue({ plugins: [], skills: [{
      kind: 'skill', id: 'code-review', name: 'code-review', displayName: 'Code review',
      description: 'Review code', source: 'user', modelText,
    }] })
    mocks.search.mockResolvedValue({
      currentPath: '/workspace/project', parentPath: null, query: 'README',
      entries: [{ name: 'README.md', path: '/workspace/project/README.md', relativePath: 'README.md', isDirectory: false }],
    })
    render(<EmptySession />)
    await pickProject()
    if (kind === 'file') {
      fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
      fireEvent.change(screen.getByRole('combobox', { name: 'Search skills, connectors, files…' }), { target: { value: 'README' } })
      fireEvent.click(await screen.findByRole('option', { name: 'README.md' }))
    } else {
      setComposerText('@code', 5)
      fireEvent.click(await screen.findByRole('option', { name: 'Code review' }))
    }
    await waitFor(() => expect(document.querySelector('.composer-mention')).toBeInTheDocument())
    // Both reselecting the current mode and switching modes must keep the live document metadata.
    for (const mode of ['Standard', 'Lean', 'Standard', 'Lean'] as const) {
      chooseMode(mode)
      expect(document.querySelector('.composer-mention')).toBeInTheDocument()
    }
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', {
      type: 'user_message', content: kind === 'file' ? '@"/workspace/project/README.md"' : modelText, attachments: [],
    }))
  })

  it('resets plan to asking permission when the draft switches to lean', () => {
    useSettingsStore.setState({ leanModeEnabled: true })
    useSettingsStore.setState({ permissionMode: 'plan' })
    render(<EmptySession />)
    chooseMode('Lean')
    expect(useUIStore.getState().toasts.some(toast => toast.message.includes('Ask permissions'))).toBe(true)
    expect(screen.getByRole('button', { name: 'Permission mode: default' })).toBeInTheDocument()
    return finishDraftLoads()
  })

  it('keeps the lean reset from plan when the global default changes afterwards', async () => {
    mocks.createSession.mockResolvedValue({ sessionId: 'lean-reset-session' })
    useSettingsStore.setState({ leanModeEnabled: true, permissionMode: 'plan' })
    render(<EmptySession />)
    chooseMode('Lean')
    expect(useUIStore.getState().toasts.some(toast => toast.message.includes('Ask permissions'))).toBe(true)

    // The reset is this draft's own mode now, announced to the user.
    act(() => useSettingsStore.setState({ permissionMode: 'acceptEdits' }))
    expect(screen.getByRole('button', { name: 'Permission mode: default' })).toBeInTheDocument()

    setComposerText('edit a file', 11)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({ permissionMode: 'default', agentProfile: 'lean' })
    })
  })

  it('keeps an unsupported command editable and explains how to use it', () => {
    useSettingsStore.setState({ leanModeEnabled: true })
    render(<EmptySession />)
    chooseMode('Lean')
    setComposerText('/agent review this', 18)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(getComposerText()).toBe('/agent review this')
    expect(useUIStore.getState().toasts.some(toast => toast.message === 'This command is unavailable in lean mode. Switch this draft to Standard and try again.')).toBe(true)
    return finishDraftLoads()
  })

  // A lean session trusts the names its own list carries, so a project
  // `.claude/commands/review.md` runs there although the desktop has a built-in
  // `review` row of its own. The draft has to give the same answer before the
  // session exists, or the command could only be used by starting without it.
  it('lets a lean draft run a project command that shares a name with a desktop built-in', async () => {
    useSettingsStore.setState({ leanModeEnabled: true })
    mocks.listReferences.mockResolvedValue({ plugins: [], skills: [{
      kind: 'skill', id: 'review', name: 'review', displayName: 'review',
      description: 'Project review command', source: 'projectSettings',
      modelText: 'Use the Skill tool with skill: "review" for this request.',
    }] })
    render(<EmptySession />)
    chooseMode('Lean')
    await waitFor(() => expect(mocks.listReferences).toHaveBeenCalledWith(undefined, undefined, 'lean'))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    // The menu offers it too, not only the send.
    setComposerText('/review', 7)
    expect(await screen.findByRole('option', { name: '/review' })).toBeInTheDocument()
    setComposerText('/review src', 11)
    // Closing the slash menu fetches the lists again: Run lands while they are empty.
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ agentProfile: 'lean' })))
    expect(useUIStore.getState().toasts.some(toast => toast.message.includes('unavailable in lean mode'))).toBe(false)
  })

  it('still refuses a desktop built-in name in a lean draft when the project has no command of that name', async () => {
    useSettingsStore.setState({ leanModeEnabled: true })
    render(<EmptySession />)
    chooseMode('Lean')
    await waitFor(() => expect(mocks.listReferences).toHaveBeenCalledWith(undefined, undefined, 'lean'))
    await finishDraftLoads()
    setComposerText('/review', 7)
    expect(screen.queryByRole('option', { name: '/review' })).not.toBeInTheDocument()
    setComposerText('/review src', 11)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts.some(toast => toast.message === 'This command is unavailable in lean mode. Switch this draft to Standard and try again.')).toBe(true)
    await finishDraftLoads()
  })

  // The runtime refuses a skill that forks a subagent, so a lean draft must not
  // offer it in the menu or let a send reach that refusal. The server says which
  // skills those are; the choice of lean is made after the list was fetched.
  const forkedAndInlineSkills = {
    skills: [
      { name: 'inline-skill', description: 'Runs inline', source: 'user', userInvocable: true, leanCompatible: true },
      { name: 'forked-skill', description: 'Forks a subagent', source: 'user', userInvocable: true, leanCompatible: false },
    ],
  }

  it('keeps a skill the lean runtime cannot run out of a lean draft, but not out of a standard one', async () => {
    mocks.listSkills.mockResolvedValue(forkedAndInlineSkills)
    useSettingsStore.setState({ leanModeEnabled: true })
    render(<EmptySession />)
    await waitFor(() => expect(mocks.listSkills).toHaveBeenCalled())

    setComposerText('/forked', 7)
    expect(await screen.findByRole('option', { name: /forked-skill/ })).toBeInTheDocument()

    chooseMode('Lean')
    setComposerText('/forke', 6)
    setComposerText('/forked', 7)
    await waitFor(() => expect(screen.queryByRole('option', { name: /forked-skill/ })).not.toBeInTheDocument())
    setComposerText('/inline', 7)
    expect(await screen.findByRole('option', { name: /inline-skill/ })).toBeInTheDocument()
  })

  it('refuses to send a skill the lean runtime cannot run, and sends one it can', async () => {
    mocks.listSkills.mockResolvedValue(forkedAndInlineSkills)
    useSettingsStore.setState({ leanModeEnabled: true })
    render(<EmptySession />)
    chooseMode('Lean')
    await waitFor(() => expect(mocks.listSkills).toHaveBeenCalled())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

    setComposerText('/forked-skill go', 16)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts.some(toast => toast.message === 'This command is unavailable in lean mode. Switch this draft to Standard and try again.')).toBe(true)

    setComposerText('/inline-skill go', 16)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ agentProfile: 'lean' })))
  })

  it('allows an absolute path prompt in lean mode', async () => {
    useSettingsStore.setState({ leanModeEnabled: true })
    render(<EmptySession />)
    chooseMode('Lean')
    setComposerText('/tmp/cart.js fix this file', 26)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ agentProfile: 'lean' })))
  })

  it('retains the lean mode and unsent text while the draft is hidden', () => {
    useSettingsStore.setState({ leanModeEnabled: true })
    const { rerender } = render(<EmptySession />)
    chooseMode('Lean')
    setComposerText('keep these edits', 16)
    rerender(<EmptySession visible={false} />)
    rerender(<EmptySession visible />)
    expect(screen.getByTestId('agent-profile-chip')).toHaveTextContent('Lean')
    expect(getComposerText()).toBe('keep these edits')
    return finishDraftLoads()
  })

  it('creates a lean conversation and leaves its draft editable when creation fails', async () => {
    useSettingsStore.setState({ leanModeEnabled: true })
    mocks.createSession.mockRejectedValueOnce(new Error('create failed'))
    render(<EmptySession />)
    expect(screen.queryByTestId('agent-profile-chip')).not.toBeInTheDocument()
    chooseMode('Lean')
    expect(screen.getByTestId('agent-profile-chip')).toHaveTextContent('Lean')
    setComposerText('edit a file', 11)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ agentProfile: 'lean' })))
    // The draft stays editable after a failure, so the chip can be taken off again.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Switch back to Standard mode' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Switch back to Standard mode' }))
    expect(screen.queryByTestId('agent-profile-chip')).not.toBeInTheDocument()
    await finishDraftLoads()
  })

  // The mode is a row of the "+" menu, with its explanation under it, and the
  // toolbar only marks a lean draft. A permanent "Standard ▾" and an info
  // button used to sit on the row; they cut the project to "claude-cod…" and
  // pushed the trailing group onto a second line. Real widths are measured in
  // a browser; these pin the structure that keeps that from coming back.
  it('picks the mode in the + menu, explains it there, and marks only a lean draft on the toolbar', () => {
    useSettingsStore.setState({ leanModeEnabled: true })
    render(<EmptySession />)
    expect(screen.queryByTestId('agent-profile-chip')).not.toBeInTheDocument()
    expect(screen.queryByTestId('agent-profile-control')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    const row = screen.getByRole('radiogroup', { name: 'Agent mode' })
    expect(within(row).getByRole('radio', { name: 'Standard' })).toBeChecked()
    expect(screen.getByTestId('agent-profile-detail')).toHaveTextContent('Choose before the first message')
    fireEvent.click(within(row).getByRole('radio', { name: 'Lean' }))
    // Lean's limits are read next to the choice, and the toolbar says "Lean".
    expect(screen.getByTestId('agent-profile-detail')).toHaveTextContent('web fetch, sub-agents, task lists')
    expect(screen.getByTestId('agent-profile-detail')).toHaveTextContent('Unavailable Connectors (MCP), Agent Teams')
    expect(screen.getByTestId('agent-profile-chip')).toHaveTextContent(/^Lean$/)
    return finishDraftLoads()
  })

  it('takes a lean draft back to Standard from the chip', async () => {
    useSettingsStore.setState({ leanModeEnabled: true })
    render(<EmptySession />)
    chooseMode('Lean')
    fireEvent.click(screen.getByRole('button', { name: 'Switch back to Standard mode' }))
    expect(screen.queryByTestId('agent-profile-chip')).not.toBeInTheDocument()
    setComposerText('edit a file', 11)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalled())
    expect(mocks.createSession.mock.calls[0]![0]).not.toHaveProperty('agentProfile')
  })

  it('drops an armed Agent Team when the draft switches to lean, and says so', () => {
    useSettingsStore.setState({ leanModeEnabled: true, agentTeamsEnabled: true })
    window.localStorage.setItem(AGENT_TEAMS_NOTICE_STORAGE_KEY, JSON.stringify({ version: 1, dismissed: true }))
    try {
      render(<EmptySession />)
      fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
      fireEvent.click(screen.getByRole('switch', { name: /Agent Teams/ }))
      expect(screen.getByTestId('agent-team-chip')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('radio', { name: 'Lean' }))
      expect(screen.queryByTestId('agent-team-chip')).not.toBeInTheDocument()
      expect(useUIStore.getState().toasts.some(toast => toast.message.includes('Agent Teams'))).toBe(true)
      // Back on Standard the team is not armed again behind the user's back.
      fireEvent.click(screen.getByRole('radio', { name: 'Standard' }))
      expect(screen.queryByTestId('agent-team-chip')).not.toBeInTheDocument()
    } finally {
      window.localStorage.removeItem(AGENT_TEAMS_NOTICE_STORAGE_KEY)
    }
    return finishDraftLoads()
  })

  it('fixes the mode while the conversation is being created', async () => {
    useSettingsStore.setState({ leanModeEnabled: true })
    mocks.createSession.mockReturnValue(new Promise(() => {}))
    render(<EmptySession />)
    chooseMode('Lean')
    setComposerText('edit a file', 11)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: 'Switch back to Standard mode' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    expect(within(screen.getByRole('radiogroup', { name: 'Agent mode' })).getByRole('radio', { name: 'Standard' })).toBeDisabled()
    await finishDraftLoads()
  })

  // jsdom lays nothing out, so this pins the pieces a real-browser measurement
  // showed to matter. The desktop row never wraps, with or without the lean
  // mode: the leading group (the "+", chips, location) gives up width and the
  // location truncates, while the trailing group keeps its own. The row used to
  // wrap its trailing group onto a second line to make room for a lean control,
  // which left the first line's right half empty.
  it.each([false, true])('keeps the desktop toolbar to one row, the location giving way (lean mode %s)', async (leanModeEnabled) => {
    mocks.isMobile = false
    useSettingsStore.setState({ leanModeEnabled })
    await act(async () => { render(<EmptySession />) })
    const toolbar = screen.getByTestId('empty-session-toolbar')
    const leading = screen.getByTestId('empty-session-toolbar-leading')
    const trailing = screen.getByTestId('empty-session-toolbar-trailing')
    expect(toolbar).not.toHaveClass('flex-wrap')
    expect(leading).toHaveClass('min-w-0', 'shrink')
    expect(trailing).toHaveClass('shrink-0')
    expect(trailing).not.toHaveClass('min-w-max')
    // The permission glyph leads the trailing group; the usage ring is not on a draft.
    expect(trailing.firstElementChild).toContainElement(screen.getByRole('button', { name: /^Permission mode/ }))
    // The trigger is at the card's right: its menu opens leftwards, inside the card.
    expect(screen.getByTestId('permission-mode-selector')).toHaveAttribute('data-menu-align', 'right')
    expect(screen.queryByTestId('context-usage-indicator')).not.toBeInTheDocument()
    expect(leading).not.toContainElement(screen.getByRole('button', { name: /^Permission mode/ }))
  })

  // A phone keeps the row it always had; its mode lives in the "+" sheet.
  it.each([
    { leanModeEnabled: false, phone: true },
    { leanModeEnabled: true, phone: true },
  ])('leaves the phone toolbar as it always was (%j)', async ({ leanModeEnabled, phone }) => {
    mocks.isMobile = phone
    useSettingsStore.setState({ leanModeEnabled })
    await act(async () => { render(<EmptySession />) })
    const toolbar = screen.getByTestId('empty-session-toolbar')
    const trailing = screen.getByTestId('empty-session-toolbar-trailing')
    const model = screen.getByTestId('model-selector')
    expect(phone).toBe(true)
    expect(toolbar).toHaveClass('flex-wrap', 'gap-1')
    expect(trailing).toHaveClass('min-w-0', 'flex-1')
    expect(trailing).not.toHaveClass('min-w-max')
    expect(model).toHaveAttribute('data-fluid', 'false')
    // No slot around the picker: it is a direct child of the trailing group.
    expect(model.parentElement).toBe(trailing)
    expect(screen.queryByTestId('agent-profile-control')).not.toBeInTheDocument()
  })

  it('opens the model picker from the narrow phone toolbar without consuming the draft', async () => {
    phoneDrafts()
    const model = 'a-long-model-id-for-a-narrow-column'
    useSessionRuntimeStore.getState().setSelection('__draft__', { providerId: phoneProvider.id, modelId: model })
    await act(async () => { render(<EmptySession />) })
    setComposerText('keep these details')
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-fluid', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    const sheet = within(screen.getByTestId('mobile-composer-sheet'))
    fireEvent.click(sheet.getByRole('button', { name: /a-long-model-id/ }))
    expect(await screen.findByTestId('model-selector-dropdown')).toBeVisible()
    expect(screen.queryByTestId('mobile-composer-sheet')).not.toBeInTheDocument()
    expect(getComposerText()).toBe('keep these details')
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it('keeps the mode off the phone toolbar and in the + sheet, beside permissions and model', async () => {
    mocks.isMobile = true
    useSettingsStore.setState({ leanModeEnabled: true })
    render(<EmptySession />)
    // The chip, its info button and the badge covered the "+" on a 390px phone.
    expect(screen.queryByRole('button', { name: /^Agent mode:/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'About lean mode' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('agent-profile-control')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    const row = within(screen.getByTestId('mobile-composer-sheet')).getByRole('button', { name: /^Agent mode/ })
    expect(row).toHaveTextContent('Standard')
    fireEvent.click(row)

    // One sheet at a time: the + sheet closes before the mode sheet opens.
    const modeSheet = await screen.findByTestId('agent-profile-sheet')
    expect(screen.queryByTestId('mobile-composer-sheet')).not.toBeInTheDocument()
    fireEvent.click(within(modeSheet).getByRole('radio', { name: /Lean · experimental/ }))
    expect(screen.queryByTestId('agent-profile-sheet')).not.toBeInTheDocument()

    // The choice is the draft's mode: the row reads it back, and Run creates a lean session.
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    expect(within(screen.getByTestId('mobile-composer-sheet')).getByRole('button', { name: /^Agent mode/ })).toHaveTextContent('Lean · experimental')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('mobile-composer-sheet')).not.toBeInTheDocument()
    setComposerText('edit a file', 11)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ agentProfile: 'lean' })))
  })

  it('resets plan to asking permission when the phone sheet switches the draft to lean, as the desktop chip does', async () => {
    mocks.isMobile = true
    useSettingsStore.setState({ leanModeEnabled: true, permissionMode: 'plan' })
    render(<EmptySession />)
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    fireEvent.click(within(screen.getByTestId('mobile-composer-sheet')).getByRole('button', { name: /^Agent mode/ }))
    fireEvent.click(within(await screen.findByTestId('agent-profile-sheet')).getByRole('radio', { name: /Lean · experimental/ }))
    expect(useUIStore.getState().toasts.some(toast => toast.message.includes('Ask permissions'))).toBe(true)
    expect(screen.getByRole('button', { name: 'Permission mode: default' })).toBeInTheDocument()
    await finishDraftLoads()
  })

  it('offers no mode row on the phone while lean mode is switched off in Settings', () => {
    mocks.isMobile = true
    render(<EmptySession />)
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    const sheet = screen.getByTestId('mobile-composer-sheet')
    expect(within(sheet).getByRole('button', { name: /Execution Permissions/ })).toBeInTheDocument()
    expect(within(sheet).queryByRole('button', { name: /^Agent mode/ })).not.toBeInTheDocument()
    return finishDraftLoads()
  })

  it('holds the phone mode row while the conversation is being created', async () => {
    mocks.isMobile = true
    useSettingsStore.setState({ leanModeEnabled: true })
    mocks.createSession.mockReturnValue(new Promise(() => {}))
    render(<EmptySession />)
    setComposerText('edit a file', 11)
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    expect(within(screen.getByTestId('mobile-composer-sheet')).getByRole('button', { name: /^Agent mode/ })).toBeDisabled()
    await finishDraftLoads()
  })

  it('starts in a selected non-Git project without showing a repository warning', async () => {
    mocks.getRepositoryContext.mockResolvedValueOnce(notGitRepositoryContext())

    render(<EmptySession />)

    setComposerText('draft question', 14)
    await pickProject()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Run/i })).not.toBeDisabled()
    })

    expect(screen.queryByText('Current project is not a Git repository.')).not.toBeInTheDocument()

    // Without a repo the pill carries the folder alone, and there are no
    // branch or worktree rows to drop back to — so the menu opens straight on
    // the directory list instead of a root view holding a single row.
    await openLaunchMenu()
    expect(await screen.findByRole('button', { name: 'Pick project' })).toBeInTheDocument()
    expect(screen.queryByRole('menu', { name: 'Location' })).not.toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Pick project' })).not.toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({
        workDir: '/workspace/project',
        permissionMode: 'default',
      })
    })
  })

  it('shows an actionable repository error when direct branch switching is blocked', async () => {
    mocks.createSession.mockRejectedValueOnce(new ApiError(400, {
      error: 'REPOSITORY_DIRTY_WORKTREE',
      message: 'Working tree has uncommitted changes.',
    }))

    render(<EmptySession />)

    setComposerText('draft question', 14)
    await pickProject()

    await waitFor(() => {
      expect(screen.getByText('main')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(toasts[toasts.length - 1]?.message).toBe(
        'Current project has uncommitted changes. Direct branch switching was blocked; enable "Isolated worktree" or commit/stash your changes first.',
      )
    })
    expect(useTabStore.getState().activeTabId).toBeNull()
  })

  it('keeps Run disabled until repository context resolves for a selected project', async () => {
    let resolveContext: (context: RepositoryContextResult) => void = () => {}
    mocks.getRepositoryContext.mockImplementationOnce(() => new Promise<RepositoryContextResult>((resolve) => {
      resolveContext = resolve
    }))

    render(<EmptySession />)

    setComposerText('draft question', 14)
    await pickProject()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Run/i })).toBeDisabled()
    })

    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    expect(mocks.createSession).not.toHaveBeenCalled()

    resolveContext(okRepositoryContext())

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Run/i })).not.toBeDisabled()
    })
  })

  it('falls back to a visible branch when the current branch is an internal desktop worktree branch', async () => {
    mocks.getRepositoryContext.mockResolvedValueOnce(okRepositoryContext({
      currentBranch: 'worktree-desktop-feature-a-12345678',
      defaultBranch: 'main',
      branches: [
        {
          name: 'main',
          current: false,
          local: true,
          remote: false,
          checkedOut: false,
        },
        {
          name: 'feature/a',
          current: false,
          local: true,
          remote: false,
          checkedOut: false,
        },
      ],
      worktrees: [{
        path: '/workspace/project/.claude/worktrees/desktop-feature-a-12345678',
        branch: 'worktree-desktop-feature-a-12345678',
        current: true,
      }],
    }))

    render(<EmptySession />)

    setComposerText('draft question', 14)
    await pickProject()

    await waitFor(() => {
      expect(screen.getByText('main')).toBeInTheDocument()
      // Branch text can render before the request's finally clears loading
      // and the launch-readiness effect enables sending. Wait for the action, too.
      expect(screen.getByRole('button', { name: /Run/i })).not.toBeDisabled()
    })

    expect(screen.queryByText('worktree-desktop-feature-a-12345678')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({
        workDir: '/workspace/project',
        repository: { branch: 'main', worktree: false },
        permissionMode: 'default',
      })
    })
  })

  const longBranch = 'feature/super-long-branch-name-for-repository-launch-controls-e2e'
  function longBranchContext() {
    return okRepositoryContext({
      currentBranch: longBranch,
      defaultBranch: 'main',
      branches: [{
        name: longBranch,
        current: true,
        local: true,
        remote: false,
        checkedOut: true,
        worktreePath: '/workspace/project',
      }],
      worktrees: [{
        path: '/workspace/project',
        branch: longBranch,
        current: true,
      }],
    })
  }

  it('keeps the repository launch context on one row and truncates long branch names', async () => {
    mocks.getRepositoryContext.mockResolvedValueOnce(longBranchContext())
    render(<EmptySession />)

    setComposerText('draft question', 14)
    await pickProject()

    const pill = await screen.findByRole('button', { name: `Location: project / ${longBranch}` })
    // The name sits in a <bdi>; the truncation and direction live on its wrapper.
    const branchWrap = within(pill).getByText(longBranch).closest('[dir="rtl"]')

    // Truncation happens inside the pill so the toolbar row never wraps.
    expect(branchWrap?.className).toContain('truncate')
    expect(pill.className).toContain('max-w-full')

    // `dir="rtl"` moves the ellipsis to the front, so what survives is the
    // tail — `…launch-controls-e2e`, not the useless `feature/super-long…`.
    expect(branchWrap).not.toBeNull()
  })

  // A worktree on a detached HEAD (a Codex-managed one, a checked-out tag or PR)
  // has no branch to follow. Launching "on" the default branch would switch the
  // user off their commit, or be refused outright when that branch is checked
  // out in the main worktree, so nothing is chosen for it and it launches as it is.
  const detachedWorktreeContext = () => okRepositoryContext({
    currentBranch: null,
    defaultBranch: 'main',
    branches: [
      {
        name: 'main',
        current: false,
        local: true,
        remote: false,
        checkedOut: true,
        worktreePath: '/workspace/project',
      },
      {
        name: 'feature/a',
        current: false,
        local: true,
        remote: false,
        checkedOut: false,
      },
    ],
    worktrees: [{
      path: '/workspace/project/.codex/worktrees/detached/project',
      branch: null,
      current: true,
    }],
  })

  it('launches a detached worktree as it is instead of switching it onto a default branch checked out elsewhere', async () => {
    mocks.getRepositoryContext.mockResolvedValueOnce(detachedWorktreeContext())

    render(<EmptySession />)

    setComposerText('draft question', 14)
    await pickProject()

    // No branch is chosen for it, so there is nothing to warn about.
    expect(await screen.findByRole('button', { name: 'Location: project' })).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: /already checked out/ })).not.toBeInTheDocument()

    // Staying on the current worktree is the live, selected choice.
    await openLaunchMenu()
    const currentWorktree = await screen.findByRole('menuitemradio', { name: /Current worktree/ })
    expect(currentWorktree).not.toBeDisabled()
    expect(currentWorktree).toHaveAttribute('aria-checked', 'true')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('menu', { name: 'Location' })).not.toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({
        workDir: '/workspace/project',
        permissionMode: 'default',
      })
    })
  })

  // Picking a project resets the draft's launch state and holds Send until the
  // controls report ready. Picking the one already in use changes nothing, so
  // nothing is reported again: Send used to stay disabled for good there.
  it.each([
    { label: 'a detached worktree', context: () => detachedWorktreeContext() },
    { label: 'a plain folder', context: () => notGitRepositoryContext() },
  ])('keeps Send enabled after the current project is picked again in $label', async ({ context }) => {
    mocks.getRepositoryContext.mockResolvedValue(context())
    mocks.createSession.mockResolvedValue({ sessionId: 'repicked-session' })

    render(<EmptySession />)
    setComposerText('draft question', 14)
    await pickProject()
    await waitFor(() => expect(screen.getByRole('button', { name: /Run/i })).not.toBeDisabled())

    await openLaunchMenu()
    // A repo opens on the root view; a plain folder has nothing but the directory list.
    const directoryRow = screen.queryByRole('menuitem', { name: /Directory/ })
    if (directoryRow) fireEvent.click(directoryRow)
    fireEvent.click(await screen.findByRole('button', { name: 'Pick project' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('menu', { name: 'Location' })).not.toBeInTheDocument()
    })

    const run = screen.getByRole('button', { name: /Run/i })
    await waitFor(() => expect(run).not.toBeDisabled())
    fireEvent.click(run)
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'default' })))
  })

  it('keeps current worktree selectable, with its warning, when the user picks a branch checked out elsewhere', async () => {
    mocks.getRepositoryContext.mockResolvedValue(detachedWorktreeContext())

    render(<EmptySession />)

    setComposerText('draft question', 14)
    await pickProject()
    await screen.findByRole('button', { name: 'Location: project' })

    await openLaunchMenu()
    fireEvent.click(await screen.findByRole('menuitem', { name: /Branch/ }))
    fireEvent.click(await screen.findByRole('option', { name: /^main/ }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('menu', { name: 'Location' })).not.toBeInTheDocument()
    })

    const warning = await screen.findByRole('status', {
      name: 'Selected branch is already checked out in another worktree. Direct launch may be blocked by Git; use "Isolated worktree" to avoid changing directories.',
    })
    expect(warning).toHaveTextContent('Branch already checked out')

    // Staying on the current worktree has to remain a live choice even when the
    // branch picked is checked out elsewhere — it must not render disabled.
    await openLaunchMenu()
    const currentWorktree = await screen.findByRole('menuitemradio', { name: /Current worktree/ })
    expect(currentWorktree).not.toBeDisabled()
    expect(currentWorktree).toHaveAttribute('aria-checked', 'true')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('menu', { name: 'Location' })).not.toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /Run/i }))

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith({
        workDir: '/workspace/project',
        repository: { branch: 'main', worktree: false },
        permissionMode: 'default',
      })
    })
  })

  // The retained new-session draft: "New session" may move it to another
  // project only while nothing unsent is in it, so it has to say when it holds
  // something.
  describe('as the retained new-session draft', () => {
    it('consumes pendingSceneDraft into composer input once without auto-sending', () => {
      useUIStore.getState().seedSceneDraft('参考 /tmp/internal/playbooks/1-a.html 做同款')
      render(<EmptySession />)
      expect(getComposerText()).toBe('参考 /tmp/internal/playbooks/1-a.html 做同款')
      expect(useUIStore.getState().pendingSceneDraft).toBeNull()
      expect(mocks.createSession).not.toHaveBeenCalled()
      return finishDraftLoads()
    })

    it('tells the draft whether it holds unsent text', () => {
      useUIStore.getState().startNewSessionDraft('')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} />)
      const hasContent = () => useUIStore.getState().newSessionDraft?.hasContent
      expect(hasContent()).toBe(false)

      setComposerText('   ', 3)
      expect(hasContent()).toBe(false)
      setComposerText('keep me', 7)
      expect(hasContent()).toBe(true)
      setComposerText('', 0)
      expect(hasContent()).toBe(false)
      return finishDraftLoads()
    })

    it('counts an attachment as unsent content', async () => {
      mocks.isDesktopRuntime = true
      const file = new File(['notes'], 'ignored-name.md', { type: 'text/markdown' })
      Object.defineProperty(file, 'path', { configurable: true, value: '/Users/nanmi/drop/notes.md' })
      useUIStore.getState().startNewSessionDraft('')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} />)

      fireEvent.drop(screen.getByTestId('empty-session-composer-panel'), {
        dataTransfer: { types: ['Files'], files: [file], dropEffect: '' },
      })
      expect(await screen.findByText('notes.md')).toBeInTheDocument()
      expect(useUIStore.getState().newSessionDraft?.hasContent).toBe(true)
    })

    it('keeps an oversized first message editable and sends once after removing the attachment', async () => {
      useUIStore.getState().startNewSessionDraft()
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} />)
      setComposerText('keep my first prompt')
      // The base64 alone fills 16 MiB before the data URL and JSON envelope.
      const file = new File([new Uint8Array(12 * 1024 * 1024)], 'large.bin')
      fireEvent.drop(screen.getByTestId('empty-session-composer-panel'), {
        dataTransfer: { types: ['Files'], files: [file], dropEffect: '' },
      })
      await screen.findByText('large.bin')
      const run = screen.getByRole('button', { name: 'Run' })
      await act(async () => { fireEvent.click(run) })
      expect(useUIStore.getState().toasts.at(-1)?.message).toContain('16 MiB')
      expect(getComposerText()).toBe('keep my first prompt')
      expect(useUIStore.getState().newSessionDraft?.revision).toBe(draft.revision)
      expect(mocks.createSession).not.toHaveBeenCalled()
      expect(mocks.wsSend).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: 'Remove large.bin' }))
      await act(async () => { fireEvent.click(run) })
      expect(mocks.createSession).toHaveBeenCalledTimes(1)
      expect(mocks.wsSend.mock.calls.filter(([, message]) => message.type === 'user_message')).toEqual([
        ['draft-session', { type: 'user_message', content: 'keep my first prompt', attachments: [] }],
      ])
    })

    it('hands an armed phone team draft to the workspace without submitting a first turn', async () => {
      const workspace = phoneDrafts('/projects')
      const origin = '/projects/A'
      workspace.saveNewDraft({ input: '', workDir: origin, attachments: [], mentions: [], team: true }, origin)
      await openDraft(origin)
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} draftOrigin={origin} initialWorkDir={origin} />)
      expect(screen.getByTestId('agent-team-chip')).toBeVisible()
      await act(async () => useUIStore.getState().requestDraftWorkspace('toggle-side'))
      await waitFor(() => expect(useChatStore.getState().sessions['draft-session']?.composerPrefill)
        .toMatchObject({ text: '', agentTeam: true, mode: 'replace' }))
      expect(workspace.getProjectDraft(origin)).toBeUndefined()
      expect(mocks.wsSend).not.toHaveBeenCalledWith('draft-session', expect.objectContaining({ type: 'user_message' }))
    })

    it('assigns a session and carries text, attachments and file pills when a workspace control is used', async () => {
      mocks.isDesktopRuntime = true
      mocks.createSession.mockResolvedValue({ sessionId: 'materialized-session' })
      mocks.search.mockResolvedValue({
        currentPath: '/workspace/project',
        parentPath: null,
        query: 'README',
        entries: [{ name: 'README.md', path: '/workspace/project/README.md', relativePath: 'README.md', isDirectory: false }],
      })
      useUIStore.getState().startNewSessionDraft('/workspace/project')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" />)

      setComposerText('Review this change', 'Review this change'.length)
      const file = new File(['notes'], 'ignored-name.md', { type: 'text/markdown' })
      Object.defineProperty(file, 'path', { configurable: true, value: '/workspace/project/notes.md' })
      fireEvent.drop(screen.getByTestId('empty-session-composer-panel'), {
        dataTransfer: { types: ['Files'], files: [file], dropEffect: '' },
      })
      expect(await screen.findByText('notes.md')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
      fireEvent.change(screen.getByRole('combobox', { name: 'Search skills, connectors, files…' }), { target: { value: 'README' } })
      fireEvent.click(await screen.findByRole('option', { name: 'README.md' }))
      await waitFor(() => expect(getComposerText()).toContain('@README.md'))

      act(() => useUIStore.getState().requestDraftWorkspace('toggle-side'))

      await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))
      expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({
        workDir: '/workspace/project',
        permissionMode: 'default',
      }))
      await waitFor(() => {
        expect(useWorkspaceStore.getState().getSession('materialized-session').layout).toBe('split')
      })
      expect(useUIStore.getState().newSessionDraft).toBeNull()
      expect(useTabStore.getState().activeTabId).toBe('materialized-session')
      expect(mocks.wsSend).not.toHaveBeenCalledWith(
        'materialized-session',
        expect.objectContaining({ type: 'user_message' }),
      )

      const prefill = useChatStore.getState().sessions['materialized-session']?.composerPrefill
      expect(prefill?.text).toContain('@README.md')
      expect(prefill?.mentions).toEqual([
        expect.objectContaining({ label: 'README.md', path: '/workspace/project/README.md' }),
      ])
      expect(prefill?.attachments).toEqual([
        expect.objectContaining({ name: 'notes.md', path: '/workspace/project/notes.md' }),
      ])
    })

    it('opens the bottom panel in the new session folder', async () => {
      mocks.createSession.mockResolvedValue({ sessionId: 'bottom-session' })
      useUIStore.getState().startNewSessionDraft('/workspace/project')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" />)

      act(() => useUIStore.getState().requestDraftWorkspace('toggle-bottom'))

      await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))
      await waitFor(() => {
        const state = useWorkspaceStore.getState().getSession('bottom-session')
        expect(state.bottomOpen).toBe(true)
        expect(state.tabs.find((tab) => tab.kind === 'terminal')).toMatchObject({
          kind: 'terminal',
          cwd: '/workspace/project',
        })
      })
    })

    it('completes workspace setup in the background after the user switches tabs', async () => {
      let complete!: (value: { sessionId: string }) => void
      mocks.createSession.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
      useUIStore.getState().startNewSessionDraft('/workspace/project')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" />)

      act(() => useUIStore.getState().requestDraftWorkspace('toggle-side'))
      await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))
      act(() => useTabStore.getState().openTab('other-session', 'Other session'))

      await act(async () => complete({ sessionId: 'background-session' }))

      expect(useTabStore.getState().activeTabId).toBe('other-session')
      expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toContain('background-session')
      expect(useWorkspaceStore.getState().getSession('background-session').layout).toBe('split')
      expect(useUIStore.getState().draftWorkspaceRequest).toBeNull()
    })

    it('does not apply an in-flight workspace action to a newer draft revision', async () => {
      let complete!: (value: { sessionId: string }) => void
      mocks.createSession.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
      useUIStore.getState().startNewSessionDraft('/workspace/project')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" />)

      act(() => useUIStore.getState().requestDraftWorkspace('toggle-side'))
      await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))
      act(() => useUIStore.setState({
        newSessionDraft: { workDir: '/another/project', revision: draft.revision + 1, hasContent: false },
      }))

      await act(async () => complete({ sessionId: 'stale-session' }))

      expect(useUIStore.getState().newSessionDraft?.revision).toBe(draft.revision + 1)
      expect(useWorkspaceStore.getState().getSession('stale-session').layout).toBe('hidden')
      expect(useTabStore.getState().activeTabId).not.toBe('stale-session')
      expect(rawRecordDiagnosticEvent).toHaveBeenCalledWith({
        type: 'draft_workspace_request_stale',
        severity: 'warn',
        summary: 'A draft workspace request became stale before it could be consumed.',
      })
    })

    it('retains a workspace action requested while Run is creating the session', async () => {
      let complete!: (value: { sessionId: string }) => void
      mocks.createSession.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
      useUIStore.getState().startNewSessionDraft('/workspace/project')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" />)
      setComposerText('run this task', 'run this task'.length)

      const runButton = screen.getByRole('button', { name: /Run/i })
      await waitFor(() => expect(runButton).not.toBeDisabled())
      fireEvent.click(runButton)
      await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))
      act(() => useUIStore.getState().requestDraftWorkspace('toggle-side'))

      await act(async () => complete({ sessionId: 'run-workspace-session' }))
      await waitFor(() => {
        expect(useWorkspaceStore.getState().getSession('run-workspace-session').layout).toBe('split')
        expect(useUIStore.getState().draftWorkspaceRequest).toBeNull()
      })
      expect(mocks.createSession).toHaveBeenCalledTimes(1)
      expect(mocks.wsSend).toHaveBeenCalledWith('run-workspace-session', expect.objectContaining({
        type: 'user_message',
        content: 'run this task',
      }))
      expect(useChatStore.getState().sessions['run-workspace-session']?.composerPrefill).toBeNull()
    })

    it('keeps a failed request queued and consumes it after the next Run retry', async () => {
      let resolveContext!: (context: RepositoryContextResult) => void
      mocks.getRepositoryContext.mockImplementationOnce(() => new Promise(resolve => { resolveContext = resolve }))
      mocks.createSession.mockRejectedValueOnce(new Error('temporary failure'))
      useUIStore.getState().startNewSessionDraft('/workspace/project')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" />)
      setComposerText('retry this task', 'retry this task'.length)

      act(() => useUIStore.getState().requestDraftWorkspace('toggle-side'))
      await waitFor(() => expect(useUIStore.getState().toasts.some((toast) => toast.type === 'error')).toBe(true))
      expect(useUIStore.getState().draftWorkspaceRequest).toMatchObject({
        action: 'toggle-side',
        revision: draft.revision,
      })
      expect(useUIStore.getState().newSessionDraft).not.toBeNull()

      const runButton = screen.getByRole('button', { name: /Run/i })
      expect(runButton).toBeDisabled()
      // Run is unavailable until repository context finishes loading, even
      // after the failed creation has reported its toast. Retry via the UI
      // only once that independent prerequisite has completed.
      await act(async () => resolveContext(okRepositoryContext()))
      await waitFor(() => expect(runButton).not.toBeDisabled())
      fireEvent.click(runButton)
      await waitFor(() => {
        expect(useWorkspaceStore.getState().getSession('draft-session').layout).toBe('split')
        expect(useUIStore.getState().draftWorkspaceRequest).toBeNull()
      })
      expect(mocks.createSession).toHaveBeenCalledTimes(2)
    })

    it('keeps the draft and its input when the workspace action cannot create a session', async () => {
      mocks.getProviderAuthStatus.mockResolvedValue({ hasAuth: false, source: 'none' })
      useUIStore.getState().startNewSessionDraft('/workspace/project')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" />)
      setComposerText('keep this draft', 'keep this draft'.length)

      act(() => useUIStore.getState().requestDraftWorkspace('toggle-side'))

      await waitFor(() => expect(useUIStore.getState().toasts.length).toBeGreaterThan(0))
      expect(useUIStore.getState().draftWorkspaceRequest).toMatchObject({
        action: 'toggle-side',
        revision: draft.revision,
      })
      expect(mocks.createSession).not.toHaveBeenCalled()
      expect(useUIStore.getState().newSessionDraft).not.toBeNull()
      expect(getComposerText()).toBe('keep this draft')
      expect(useWorkspaceStore.getState().bySession).toEqual({})
    })

    it('assigns only one session when the workspace control is pressed twice', async () => {
      mocks.createSession.mockResolvedValue({ sessionId: 'double-click-session' })
      useUIStore.getState().startNewSessionDraft('/workspace/project')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" />)

      act(() => {
        useUIStore.getState().requestDraftWorkspace('toggle-side')
        useUIStore.getState().requestDraftWorkspace('toggle-side')
      })

      await waitFor(() => {
        expect(useWorkspaceStore.getState().getSession('double-click-session').layout).toBe('split')
      })
      expect(mocks.createSession).toHaveBeenCalledTimes(1)
    })

    it('preserves draft after a second workspace click while session creation is pending', async () => {
      let complete!: (value: { sessionId: string }) => void
      mocks.createSession.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
      useUIStore.getState().startNewSessionDraft('/workspace/project')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" />)
      setComposerText('must preserve this input', 'must preserve this input'.length)
      act(() => useUIStore.getState().requestDraftWorkspace('toggle-side'))
      await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))
      act(() => useUIStore.getState().requestDraftWorkspace('toggle-side'))
      await act(async () => complete({ sessionId: 'twice-session' }))
      expect(mocks.createSession).toHaveBeenCalledTimes(1)
      expect(useWorkspaceStore.getState().getSession('twice-session').layout).toBe('split')
      expect(useUIStore.getState().newSessionDraft).toBeNull()
      expect(useChatStore.getState().sessions['twice-session']?.composerPrefill?.text).toBe('must preserve this input')
    })

    it('preserves typing while workspace creation is pending', async () => {
      let complete!: (value: { sessionId: string }) => void
      mocks.createSession.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
      useUIStore.getState().startNewSessionDraft('/workspace/project')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" />)
      setComposerText('first input', 'first input'.length)
      act(() => useUIStore.getState().requestDraftWorkspace('toggle-side'))
      await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1))
      expect(getComposerElement()).toHaveAttribute('contenteditable', 'true')
      setComposerText('first input plus more', 'first input plus more'.length)
      expect(getComposerText()).toBe('first input plus more')
      await act(async () => complete({ sessionId: 'typing-session' }))
      expect(useUIStore.getState().newSessionDraft).toBeNull()
      expect(useChatStore.getState().sessions['typing-session']?.composerPrefill?.text).toBe('first input plus more')
    })

    it('does not report into a draft it does not belong to', () => {
      useUIStore.getState().startNewSessionDraft('')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision + 1} />)
      setComposerText('typed elsewhere', 15)
      expect(useUIStore.getState().newSessionDraft).toBe(draft)
      return finishDraftLoads()
    })

    // Run is enabled with only a project chosen, so a draft without a word in
    // it can be on its way while "New session" is clicked for another project.
    // Moving it then would aim the launch at the wrong repository: the send
    // keeps the project it started with, the controls would answer for the new one.
    it('is not empty while it is being sent, so "New session" cannot move it to another project mid-send', async () => {
      let resolveAuth!: (status: { hasAuth: boolean; source: string }) => void
      mocks.getProviderAuthStatus.mockImplementationOnce(() => new Promise((resolve) => { resolveAuth = resolve }))
      mocks.createSession.mockResolvedValue({ sessionId: 'sending-draft-session' })
      useUIStore.getState().startNewSessionDraft('/workspace/project')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" />)
      const runButton = screen.getByRole('button', { name: /Run/i })
      await waitFor(() => expect(runButton).not.toBeDisabled())
      expect(useUIStore.getState().newSessionDraft?.hasContent).toBe(false)

      fireEvent.click(runButton)
      await waitFor(() => expect(useUIStore.getState().newSessionDraft?.hasContent).toBe(true))
      // "New session" for another project while the send waits for its credentials check.
      act(() => { useUIStore.getState().startNewSessionDraft('/workspace/other') })
      expect(useUIStore.getState().newSessionDraft).toMatchObject({ revision: draft.revision, workDir: '/workspace/project' })

      resolveAuth({ hasAuth: true, source: 'env' })
      await waitFor(() => {
        expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ workDir: '/workspace/project' }))
      })
      expect(mocks.createSession).toHaveBeenCalledTimes(1)
    })

    it('moves to the project it is sent to in place, keeping its mode, permission and model', async () => {
      mocks.createSession.mockResolvedValue({ sessionId: 'moved-draft-session' })
      useSettingsStore.setState({ leanModeEnabled: true })
      useSessionRuntimeStore.getState().setSelection('__draft__', { providerId: 'provider-explicit', modelId: 'model-explicit' })
      useUIStore.getState().startNewSessionDraft('')
      const draft = useUIStore.getState().newSessionDraft!
      const { rerender } = render(<EmptySession draftRevision={draft.revision} initialWorkDir="" visible={false} />)
      chooseMode('Lean')
      // The mocked selector picks Auto.
      fireEvent.click(screen.getByRole('button', { name: 'Permission mode: default' }))
      const composer = getComposerElement()

      // What ContentRouter renders once "New session" moved the empty draft.
      rerender(<EmptySession draftRevision={draft.revision} initialWorkDir="/workspace/project" visible />)

      expect(getComposerElement()).toBe(composer)
      expect(await screen.findByRole('button', { name: 'Location: project / main' })).toBeInTheDocument()
      expect(screen.getByTestId('agent-profile-chip')).toHaveTextContent('Lean')
      expect(screen.getByRole('button', { name: 'Permission mode: auto' })).toBeInTheDocument()

      setComposerText('work here', 9)
      const runButton = screen.getByRole('button', { name: /Run/i })
      await waitFor(() => expect(runButton).not.toBeDisabled())
      fireEvent.click(runButton)
      await waitFor(() => {
        expect(mocks.createSession).toHaveBeenCalledWith({
          workDir: '/workspace/project',
          repository: { branch: 'main', worktree: false },
          permissionMode: 'auto',
          agentProfile: 'lean',
        })
      })
      expect(useSessionRuntimeStore.getState().selections['moved-draft-session']).toEqual({
        providerId: 'provider-explicit',
        modelId: 'model-explicit',
      })
    })

    it('keeps its own project in the draft seed when the user picks one', async () => {
      useUIStore.getState().startNewSessionDraft('')
      const draft = useUIStore.getState().newSessionDraft!
      render(<EmptySession draftRevision={draft.revision} />)
      await pickProject()
      expect(useUIStore.getState().newSessionDraft).toMatchObject({ revision: draft.revision, workDir: '/workspace/project' })
    })

    it('leaves the draft seed alone when it is not the draft', async () => {
      useUIStore.getState().startNewSessionDraft('/workspace/draft')
      const draft = useUIStore.getState().newSessionDraft
      render(<EmptySession />)
      await pickProject()
      expect(useUIStore.getState().newSessionDraft).toBe(draft)
    })
  })

  // A draft can wait for hours now. The server switches the checkout to any
  // launch branch that is not the current one, so a branch chosen for the user
  // when the draft was first read must not be sent as if they had asked for it.
  describe('launch branch freshness', () => {
    function twoBranchContext(currentBranch: 'main' | 'feature-x'): RepositoryContextResult {
      return okRepositoryContext({
        currentBranch,
        branches: (['main', 'feature-x'] as const).map((name) => ({
          name,
          current: name === currentBranch,
          local: true,
          remote: false,
          checkedOut: name === currentBranch,
          worktreePath: name === currentBranch ? '/workspace/project' : undefined,
        })),
      })
    }

    async function sendFrom(text: string) {
      setComposerText(text, text.length)
      const runButton = screen.getByRole('button', { name: /Run/i })
      await waitFor(() => expect(runButton).not.toBeDisabled())
      fireEvent.click(runButton)
    }

    it('follows the checkout when the draft comes back after the repository moved', async () => {
      mocks.createSession.mockResolvedValue({ sessionId: 'moved-checkout-session' })
      mocks.getRepositoryContext.mockResolvedValue(twoBranchContext('main'))
      const { rerender } = render(<EmptySession initialWorkDir="/workspace/project" />)
      expect(await screen.findByRole('button', { name: 'Location: project / main' })).toBeInTheDocument()

      rerender(<EmptySession initialWorkDir="/workspace/project" visible={false} />)
      mocks.getRepositoryContext.mockResolvedValue(twoBranchContext('feature-x'))
      rerender(<EmptySession initialWorkDir="/workspace/project" visible />)
      expect(await screen.findByRole('button', { name: 'Location: project / feature-x' })).toBeInTheDocument()

      await sendFrom('continue here')
      await waitFor(() => {
        expect(mocks.createSession).toHaveBeenCalledWith({
          workDir: '/workspace/project',
          repository: { branch: 'feature-x', worktree: false },
          permissionMode: 'default',
        })
      })
    })

    it('reads the checkout again at send time for a branch chosen automatically', async () => {
      mocks.createSession.mockResolvedValue({ sessionId: 'send-time-checkout-session' })
      mocks.getRepositoryContext.mockResolvedValue(twoBranchContext('main'))
      render(<EmptySession initialWorkDir="/workspace/project" />)
      expect(await screen.findByRole('button', { name: 'Location: project / main' })).toBeInTheDocument()

      // Switched in a terminal while the page stayed open.
      mocks.getRepositoryContext.mockResolvedValue(twoBranchContext('feature-x'))
      await sendFrom('continue here')
      await waitFor(() => {
        expect(mocks.createSession).toHaveBeenCalledWith({
          workDir: '/workspace/project',
          repository: { branch: 'feature-x', worktree: false },
          permissionMode: 'default',
        })
      })
    })

    it('keeps a branch the user picked while the draft was hidden, and sends it', async () => {
      mocks.createSession.mockResolvedValue({ sessionId: 'picked-branch-session' })
      mocks.getRepositoryContext.mockResolvedValue(twoBranchContext('main'))
      const { rerender } = render(<EmptySession initialWorkDir="/workspace/project" />)
      fireEvent.click(await screen.findByRole('button', { name: 'Location: project / main' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: /Branch/ }))
      fireEvent.click(await screen.findByRole('option', { name: /feature-x/ }))
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(await screen.findByRole('button', { name: 'Location: project / feature-x' })).toBeInTheDocument()

      rerender(<EmptySession initialWorkDir="/workspace/project" visible={false} />)
      const reads = mocks.getRepositoryContext.mock.calls.length
      rerender(<EmptySession initialWorkDir="/workspace/project" visible />)
      await waitFor(() => expect(mocks.getRepositoryContext.mock.calls.length).toBeGreaterThan(reads))
      expect(screen.getByRole('button', { name: 'Location: project / feature-x' })).toBeInTheDocument()

      await sendFrom('work on the feature')
      await waitFor(() => {
        expect(mocks.createSession).toHaveBeenCalledWith({
          workDir: '/workspace/project',
          repository: { branch: 'feature-x', worktree: false },
          permissionMode: 'default',
        })
      })
    })
  })

  describe('voice input', () => {
    let finishTranscription: (text: string) => void
    let activeRecording: { getLevel: () => number; stop: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> }

    beforeEach(() => {
      activeRecording = {
        getLevel: () => 0,
        stop: vi.fn(async () => ({ wav: new Blob(['wav']), seconds: 2 })),
        cancel: vi.fn(),
      }
      mocks.voiceSupported.mockReturnValue(true)
      useVoiceInputStore.setState({
        catalog: {
          supported: true,
          providers: [{
            info: { id: 'sensevoice-local', name: 'SenseVoice', location: 'local', languages: ['auto', 'zh'] },
            preparation: { phase: 'ready' },
          }],
          preferences: { enabled: true, providerId: 'sensevoice-local', language: 'zh', downloadSource: 'auto', correctionEnabled: false, correctionProviderId: null, correctionModelId: null },
          limits: { maxAudioSeconds: 60, maxAudioBytes: 1_000_000 },
          correction: { defaultTarget: null, target: null },
        },
      })
      mocks.voiceStartRecording.mockImplementation(async () => activeRecording)
      mocks.voiceTranscribe.mockImplementation(() => new Promise((resolve) => {
        finishTranscription = (text) => resolve({ text, audioSeconds: 2, inferenceSeconds: 0.1 })
      }))
      // Voice input exists only in the desktop app (the outer beforeEach resets this).
      mocks.isDesktopRuntime = true
      // jsdom has no canvas; the recording bar's trace draws nothing without one.
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    })

    async function dictate() {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Dictate( \(.+\))?$/ }))
      })
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Stop recording and transcribe' }))
      })
      await screen.findByRole('button', { name: 'Transcribing…' })
    }

    it('puts the microphone between the model picker and the send button', async () => {
      await act(async () => { render(<EmptySession />) })

      const model = screen.getByTestId('model-selector')
      const voice = screen.getByTestId('voice-input')
      const run = screen.getByRole('button', { name: 'Run' })
      expect(model.nextElementSibling).toBe(voice)
      expect(voice.nextElementSibling).toBe(run)
    })

    it('keeps the microphone right after the model picker when the lean mode is enabled', async () => {
      useSettingsStore.setState({ leanModeEnabled: true })
      await act(async () => { render(<EmptySession />) })

      const model = screen.getByTestId('model-selector')
      const voice = screen.getByTestId('voice-input')
      const run = screen.getByRole('button', { name: 'Run' })
      expect(model.nextElementSibling).toBe(voice)
      expect(voice.nextElementSibling).toBe(run)
    })

    it('does not render the microphone until dictation is ready', async () => {
      mocks.voiceSupported.mockReturnValue(false)
      await act(async () => { render(<EmptySession />) })
      expect(screen.queryByTestId('voice-input')).toBeNull()
    })

    it('does not render the microphone in the browser (H5)', async () => {
      mocks.isDesktopRuntime = false
      await act(async () => { render(<EmptySession />) })
      expect(screen.queryByTestId('voice-input')).toBeNull()
    })

    it('writes dictated text at the caret without starting a session', async () => {
      render(<EmptySession />)
      setComposerText('ab', 1)
      vi.spyOn(getComposerView(), 'hasFocus').mockReturnValue(true)
      setComposerSelection(1)

      await dictate()
      await act(async () => {
        finishTranscription('你好')
      })

      expect(getComposerText()).toBe('a你好b')
      expect(mocks.createSession).not.toHaveBeenCalled()
    })

    it('keeps a long branch and attachment controls through recording cancellation and the first send', async () => {
      mocks.getRepositoryContext.mockResolvedValue(longBranchContext())
      mocks.getGitInfo.mockResolvedValue({
        workDir: '/workspace/project', repoName: 'project', branch: longBranch, changedFiles: 0, worktree: null,
      })
      window.desktopHost = {
        ...browserHost,
        kind: 'electron',
        isDesktop: true,
        capabilities: { ...browserHost.capabilities, dialogs: true },
        dialogs: { ...browserHost.dialogs, open: mocks.dialogOpen },
      }
      mocks.dialogOpen.mockResolvedValueOnce(['/workspace/project/brief.txt'])
      const view = render(<EmptySession initialWorkDir="/workspace/project" />)
      const toolbar = screen.getByTestId('empty-session-toolbar')
      const location = await within(toolbar).findByRole('button', { name: `Location: project / ${longBranch}` })
      setComposerText('review the brief')
      fireEvent.click(screen.getByRole('button', { name: 'Permission mode: default' }))
      await act(async () => {
        fireEvent.click(within(toolbar).getByRole('button', { name: /^Dictate/ }))
      })

      const cancel = within(toolbar).getByRole('button', { name: 'Cancel recording (Esc)' })
      expect(toolbar).not.toHaveAttribute('data-model-row')
      expect(screen.getByTestId('empty-session-toolbar-leading')).not.toBeVisible()
      expect(screen.getByTestId('empty-session-toolbar-trailing')).not.toBeVisible()
      fireEvent.click(cancel)

      expect(activeRecording.cancel).toHaveBeenCalledOnce()
      expect(screen.queryByTestId('voice-recording-bar')).toBeNull()
      expect(toolbar).toHaveAttribute('data-model-row')
      expect(location).toBeVisible()
      expect(within(toolbar).getByRole('button', { name: 'Permission mode: auto' })).toBeEnabled()
      expect(getComposerText()).toBe('review the brief')
      expect(mocks.createSession).not.toHaveBeenCalled()
      fireEvent.click(within(toolbar).getByRole('button', { name: 'Open composer tools' }))
      fireEvent.click(await screen.findByRole('option', { name: /Add files or photos/ }))
      expect(await screen.findByText('brief.txt')).toBeVisible()
      fireEvent.click(within(toolbar).getByRole('button', { name: 'Run' }))

      await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', {
        type: 'user_message',
        content: 'review the brief',
        attachments: [expect.objectContaining({ path: '/workspace/project/brief.txt' })],
      }))
      expect(mocks.createSession).toHaveBeenCalledExactlyOnceWith({
        workDir: '/workspace/project',
        repository: { branch: longBranch, worktree: false },
        permissionMode: 'auto',
      })
      expect(useTabStore.getState().activeTabId).toBe('draft-session')
      await act(async () => { view.rerender(<ChatInput sessionId="draft-session" />) })
      const live = within(screen.getByTestId('chat-input-toolbar'))
      expect(live.getByTestId('run-location-readonly')).toHaveTextContent(longBranch)
      expect(live.getByRole('button', { name: 'Open composer tools' })).toBeEnabled()
      expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toHaveLength(1)
    })

    it('starts the session with the dictated text when sent from the recording bar', async () => {
      render(<EmptySession />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Dictate( \(.+\))?$/ }))
      })
      // The bar takes the toolbar's row: its controls, Run included, are hidden.
      expect(screen.getByTestId('voice-recording-bar')).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Run' })).toBeNull()

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Transcribe and send' }))
      })
      expect(mocks.createSession).not.toHaveBeenCalled()
      await act(async () => {
        finishTranscription('你好')
      })

      await waitFor(() => {
        expect(mocks.wsSend).toHaveBeenCalledWith('draft-session', {
          type: 'user_message',
          content: '你好',
          attachments: [],
        })
      })
    })

    it('keeps the text aside when the draft was edited while it was being recognised', async () => {
      render(<EmptySession />)
      setComposerText('hello', 5)

      await dictate()
      setComposerText('hello there', 11)
      await act(async () => {
        finishTranscription('dictated')
      })

      expect(getComposerText()).toBe('hello there')
      expect(screen.getByTestId('voice-input-pending-text')).toHaveTextContent('dictated')
    })

    it('holds a result that arrives during an IME composition in the composer', async () => {
      render(<EmptySession />)
      await dictate()

      fireEvent.compositionStart(getComposerElement())
      await act(async () => {
        finishTranscription('你好')
      })

      expect(getComposerText()).toBe('')
      expect(screen.getByTestId('voice-input-pending-text')).toHaveTextContent('你好')
    })

    it('releases the microphone when the page is left mid-recording', async () => {
      const { unmount } = render(<EmptySession />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Dictate( \(.+\))?$/ }))
      })
      await screen.findByRole('button', { name: 'Stop recording and transcribe' })

      unmount()

      expect(activeRecording.cancel).toHaveBeenCalledTimes(1)
    })
  })

  describe('paired first-message runtime', () => {
    const account = pairedAccount
    const extra = { id: 'glm-5.3', name: 'Extra', description: '', context: '' }

    beforeEach(() => {
      const previous = useSettingsStore.getState()
      const stored = localStorage.getItem('agentmates-session-runtime')
      onTestFinished(() => {
        useSettingsStore.setState(previous, true)
        if (stored === null) localStorage.removeItem('agentmates-session-runtime')
        else localStorage.setItem('agentmates-session-runtime', stored)
      })
      phoneDrafts()
      useProviderStore.setState({ activeId: account.id, providers: [account] })
      useSettingsStore.setState({ activeProviderName: account.name, effortLevel: 'high', availableModels: [] })
    })

    it.each([
      { levels: ['low', 'xhigh'], expected: 'xhigh' },
      { levels: ['high', 'xhigh'], expected: 'high' },
      { levels: ['low'], expected: 'low' },
      { levels: [], expected: undefined },
    ] as const)('sends the current off-slot model with catalog levels $levels', async ({ levels, expected }) => {
      useSettingsStore.setState({
        currentModel: { ...extra, supportedReasoningEfforts: [...levels], defaultReasoningEffort: 'xhigh' },
      })
      render(<EmptySession />)
      setComposerText('first')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })

      const runtime = { providerId: account.id, modelId: extra.id, ...(expected ? { effortLevel: expected } : {}) }
      await confirmFirstRuntime('draft-session')
      expect(mocks.wsSend.mock.calls).toEqual([
        ['draft-session', expect.objectContaining({ type: 'set_runtime_config', ...runtime, preserveProvider: true })],
        ['draft-session', { type: 'prewarm_session' }],
        ['draft-session', expect.objectContaining({ type: 'user_message', content: 'first' })],
      ])
      expect(useSessionRuntimeStore.getState().selections['draft-session']).toEqual(runtime)
    })

    it('uses the matching account list for a current model without effort metadata', async () => {
      useSettingsStore.setState({
        currentModel: extra,
        availableModels: [{ ...extra, supportedReasoningEfforts: ['low', 'xhigh'], defaultReasoningEffort: 'xhigh' }],
      })
      render(<EmptySession />)
      setComposerText('first')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(mocks.wsSend).toHaveBeenNthCalledWith(1, 'draft-session', expect.objectContaining({
        type: 'set_runtime_config', providerId: account.id, modelId: extra.id, effortLevel: 'xhigh', preserveProvider: true,
      }))
      await confirmFirstRuntime('draft-session')
      expect(mocks.wsSend).toHaveBeenLastCalledWith('draft-session', expect.objectContaining({ type: 'user_message', content: 'first' }))
    })

    it('moves a real picker choice into the first frame without applying the active provider defaults', async () => {
      const { ModelSelector } = await vi.importActual<typeof import('../components/controls/ModelSelector')>(
        '../components/controls/ModelSelector',
      )
      const { modelsApi } = await import('../api/models')
      const reply = { hasAuth: true, models: [{ ...extra, supportedReasoningEfforts: ['low' as const, 'xhigh' as const] }] }
      const catalog = vi.spyOn(modelsApi, 'catalog').mockResolvedValue(reply)
      onTestFinished(() => { catalog.mockRestore() })
      mocks.getProviderAuthStatus.mockImplementation(async id => ({ hasAuth: id === account.id }))
      useProviderStore.setState({ providers: [phoneProvider, account], activeId: phoneProvider.id })
      useSettingsStore.setState({ activeProviderName: phoneProvider.name, currentModel: null })
      const picker = render(<ModelSelector runtimeKey="__draft__" compact />)
      fireEvent.click(screen.getByRole('button', { name: /ready-model/ }))
      fireEvent.click(await screen.findByRole('option', { name: /Extra/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Effort: Low' }))
      fireEvent.keyDown(screen.getByRole('slider', { name: 'Effort' }), { key: 'ArrowRight' })
      const runtime = { providerId: account.id, modelId: extra.id, effortLevel: 'xhigh' }
      expect(useSessionRuntimeStore.getState().selections.__draft__).toEqual(runtime)
      expect(mocks.wsSend).not.toHaveBeenCalled()
      picker.unmount()

      render(<EmptySession />)
      setComposerText('chosen')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(mocks.getProviderAuthStatus).toHaveBeenLastCalledWith(account.id)
      await confirmFirstRuntime('draft-session')
      expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'set_runtime_config')).toEqual([
        ['draft-session', expect.objectContaining({ type: 'set_runtime_config', ...runtime, preserveProvider: true })],
      ])
      expect(mocks.wsSend).toHaveBeenLastCalledWith('draft-session', expect.objectContaining({ type: 'user_message', content: 'chosen' }))
      expect(useSessionRuntimeStore.getState().selections.__draft__).toBeUndefined()
      expect(useSessionRuntimeStore.getState().selections['draft-session']).toEqual(runtime)
      expect(useChatStore.getState().getSession('draft-session').confirmedRuntime)
        .toBe(useSessionRuntimeStore.getState().selections['draft-session'])
      expect(useProviderStore.getState().activeId).toBe(phoneProvider.id)
    })
  })
})
