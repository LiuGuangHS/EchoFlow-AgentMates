import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom'


const mocks = vi.hoisted(() => ({
  createSession: vi.fn(),
  appendPrompt: vi.fn(async () => ({ ok: true })),
  optimizeDraft: vi.fn(),
  listSessions: vi.fn(),
  getRepositoryContext: vi.fn(),
  getMessages: vi.fn(),
  getSlashCommands: vi.fn(),
  listSkills: vi.fn(),
  listAgents: vi.fn(),
  listReferences: vi.fn(),
  search: vi.fn(),
  browse: vi.fn(),
  getTasksForList: vi.fn(),
  resetTaskList: vi.fn(),
  getProviderAuthStatus: vi.fn(),
  wsClearHandlers: vi.fn(),
  wsConnect: vi.fn(),
  wsOnMessage: vi.fn(),
  wsSend: vi.fn(),
  wsDisconnect: vi.fn(),
  dialogOpen: vi.fn(),
  webviewDragHandlers: [] as Array<(event: { payload: unknown }) => void>,
  webviewUnlisten: vi.fn(),
  isMobile: false,
  isTauriRuntime: false,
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

vi.mock('../api/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/client')>(),
  rawRecordDiagnosticEvent: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../api/sessions', () => ({
  sessionsApi: {
    create: mocks.createSession,
    appendPrompt: mocks.appendPrompt,
    optimizeDraft: mocks.optimizeDraft,
    list: mocks.listSessions,
    getRepositoryContext: mocks.getRepositoryContext,
    getMessages: mocks.getMessages,
    getSlashCommands: mocks.getSlashCommands,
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

vi.mock('../api/websocket', () => ({
  wsManager: {
    clearHandlers: mocks.wsClearHandlers,
    connect: mocks.wsConnect,
    onConnectionState: vi.fn((_sessionId: string, handler: (state: string) => void) => {
      handler('connecting')
      return () => {}
    }),
    onMessage: mocks.wsOnMessage,
    send: mocks.wsSend,
    disconnect: mocks.wsDisconnect,
  },
}))

vi.mock('../hooks/useMobileViewport', () => ({
  useMobileViewport: () => mocks.isMobile,
}))

vi.mock('../lib/desktopRuntime', () => ({
  isTauriRuntime: () => mocks.isTauriRuntime,
  isDesktopRuntime: () => mocks.isTauriRuntime,
}))

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: mocks.dialogOpen,
}))

vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: vi.fn(async (handler: (event: { payload: unknown }) => void) => {
      mocks.webviewDragHandlers.push(handler)
      return mocks.webviewUnlisten
    }),
  }),
}))

vi.mock('@/components/composite/DirectoryPicker', () => ({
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

vi.mock('../components/controls/PermissionModeSelector', async () => {
  const React = await vi.importActual<typeof import('react')>('react')
  type Props = { compact?: boolean; value?: string; onChange?: (mode: string) => void; menuAlign?: string }
  return {
    PermissionModeSelector: React.forwardRef<{ open: () => void }, Props>(({ compact, value, onChange, menuAlign }, ref) => {
      React.useImperativeHandle(ref, () => ({ open: vi.fn() }), [])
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
    ModelSelector: React.forwardRef<{ open: () => void }, { compact?: boolean; fluid?: boolean }>(({ compact, fluid }, ref) => {
      const [open, setOpen] = React.useState(false)
      React.useImperativeHandle(ref, () => ({ open: () => setOpen(true) }), [])
      return (
        <>
          <button type="button" data-testid="model-selector" data-compact={compact ? 'true' : 'false'} data-fluid={fluid ? 'true' : 'false'}>
            Model
          </button>
          {open && <div data-testid="model-selector-dropdown">Model selector opened</div>}
        </>
      )
    }),
  }
})

import { EmptySession } from './EmptySession'
import { useChatStore } from '../stores/chatStore'
import { useProviderStore } from '../stores/providerStore'
import { useSessionRuntimeStore } from '../stores/sessionRuntimeStore'
import { useSessionStore } from '../stores/sessionStore'
import { useExpertiseStore } from '../stores/expertiseStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useTabStore } from '../stores/tabStore'
import { useUIStore } from '../stores/uiStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { usePluginStore } from '../stores/pluginStore'
import { useWorkflowStore } from '../stores/workflowStore'
import type { RepositoryContextResult } from '../api/sessions'
import { getComposerText, setComposerText } from '../components/chat/composerTestUtils'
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

describe('EmptySession expert launch', () => {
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
    Object.defineProperties(Range.prototype, {
      getClientRects: { configurable: true, value: () => [] },
      getBoundingClientRect: { configurable: true, value: () => ({ x: 0, y: 0, top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0, toJSON: () => ({}) }) },
    })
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

    mocks.createSession.mockResolvedValue({ sessionId: 'expert-session' })
    mocks.getRepositoryContext.mockResolvedValue(okRepositoryContext())
    mocks.listSessions.mockResolvedValue({ sessions: [], total: 0 })
    mocks.getMessages.mockResolvedValue({ messages: [] })
    mocks.getSlashCommands.mockResolvedValue({ commands: [] })
    mocks.listSkills.mockResolvedValue({ skills: [] })
    mocks.listAgents.mockResolvedValue({ activeAgents: [], allAgents: [] })
    mocks.listReferences.mockResolvedValue({ plugins: [], skills: [] })
    mocks.search.mockResolvedValue({ currentPath: '/workspace/project', parentPath: null, query: '', entries: [] })
    mocks.browse.mockResolvedValue({ currentPath: '/workspace/project', parentPath: null, entries: [] })
    mocks.getTasksForList.mockResolvedValue({ tasks: [] })
    mocks.resetTaskList.mockResolvedValue(undefined)
    mocks.getProviderAuthStatus.mockResolvedValue({ hasAuth: true, source: 'agentmates-provider' })
  })

  afterEach(() => {
    cleanup()
    useExpertiseStore.setState(useExpertiseStore.getInitialState(), true)
    vi.clearAllMocks()
  })

  it('offers research tasks and appends an editable reproduction brief before the first send', async () => {
    useExpertiseStore.setState({
      status: 'ready',
      preferences: { revision: 0, presets: [], projects: {}, defaults: ['research'] },
    })
    render(<EmptySession initialWorkDir="/workspace/project" />)
    const trigger = () => screen.getByRole('button', { name: 'Expertise: Research' })
    await waitFor(() => expect(trigger()).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Compare papers' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Check citations' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Fix the failing tests' })).not.toBeInTheDocument()
    setComposerText('Table 2, second row.')
    fireEvent.click(trigger())
    fireEvent.click(await screen.findByRole('button', { name: 'Presets' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Reproduce a paper' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    fireEvent.click(await screen.findByRole('button', { name: 'Reproduce a figure or table' }))
    const draft = getComposerText()
    expect(draft).toMatch(/^Table 2, second row\.\n/)
    expect(draft).toContain('data split')
    expect(draft).toContain('published and measured values')
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    setComposerText(draft + ' Use seed 42.')
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith('expert-session', expect.objectContaining({
      type: 'user_message', content: draft + ' Use seed 42.',
      expertise: { version: 1, ids: ['research', 'coding', 'data-analysis'] },
    })))
  })

  it('starts a chat with project expertise and a second manual choice on the same original message', async () => {
    useExpertiseStore.setState({
      status: 'ready',
      preferences: { revision: 0, presets: [], projects: { '/workspace/project': ['research'] }, defaults: ['writing'] },
    })
    mocks.getRepositoryContext.mockResolvedValue(okRepositoryContext({ workDir: '/workspace/project/src' }))
    render(<EmptySession initialWorkDir="/workspace/project/src" />)
    const trigger = await screen.findByRole('button', { name: 'Expertise: Research' })
    await waitFor(() => expect(trigger).toBeEnabled())
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Coding' }))
    expect(trigger).toHaveAttribute('title', expect.stringContaining('Coding'))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    setComposerText('Reproduce table 1')
    const run = screen.getByRole('button', { name: /Run/i })
    await waitFor(() => expect(run).toBeEnabled())
    fireEvent.click(run)
    const expertise = { version: 1, ids: ['research', 'coding'] }
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith('expert-session', expect.objectContaining({
      type: 'user_message', content: 'Reproduce table 1', expertise,
    })))
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ expertise }))
    expect(mocks.appendPrompt).toHaveBeenCalledWith({ sessionId: 'expert-session', display: 'Reproduce table 1' })
    expect(useChatStore.getState().sessions['expert-session']?.messages).toContainEqual(
      expect.objectContaining({ type: 'user_text', content: 'Reproduce table 1', expertise }),
    )
  })

  it('waits for the project default when a workspace action creates a session from a subdirectory', async () => {
    const workDir = '/workspace/project/src'
    useExpertiseStore.setState({
      status: 'ready',
      preferences: { revision: 0, presets: [], projects: { '/workspace/project': ['research'] }, defaults: ['writing'] },
    })
    let resolveProject!: (context: RepositoryContextResult) => void
    mocks.getRepositoryContext.mockImplementationOnce(() => new Promise(resolve => { resolveProject = resolve }))
    useUIStore.getState().startNewSessionDraft(workDir)
    const draft = useUIStore.getState().newSessionDraft!
    render(<EmptySession initialWorkDir={workDir} draftRevision={draft.revision} />)
    await waitFor(() => expect(mocks.getRepositoryContext).toHaveBeenCalled())
    await act(async () => useUIStore.getState().requestDraftWorkspace('toggle-side'))
    expect(mocks.createSession).not.toHaveBeenCalled()
    await act(async () => resolveProject(okRepositoryContext({ workDir })))
    await waitFor(() => expect(useUIStore.getState().draftWorkspaceRequest).toBeNull())
    expect(mocks.createSession).toHaveBeenCalledTimes(1)
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({
      workDir, expertise: { version: 1, ids: ['research'] },
    }))
    expect(mocks.wsSend).not.toHaveBeenCalledWith('expert-session', expect.objectContaining({ type: 'user_message' }))
  })

  it('honors a project-level General override in a subdirectory and clears manual choices for a new draft', async () => {
    useExpertiseStore.setState({
      status: 'ready',
      preferences: { revision: 0, presets: [], projects: { '/workspace/project': [] }, defaults: ['writing'] },
    })
    const { rerender } = render(<EmptySession draftRevision={1} />)
    fireEvent.click(screen.getByRole('button', { name: 'Expertise: Professional writing' }))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Research' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    mocks.getRepositoryContext.mockResolvedValue(okRepositoryContext({ workDir: '/workspace/project/docs' }))
    // Moving an empty retained draft preserves its manual selection. Only a new draft inherits project defaults.
    rerender(<EmptySession initialWorkDir="/workspace/project/docs" draftRevision={1} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Expertise: Professional writing, Research' })).toBeEnabled())
    rerender(<EmptySession initialWorkDir="/workspace/project/docs" draftRevision={2} />)
    const trigger = await screen.findByRole('button', { name: 'Expertise: General' })
    await waitFor(() => expect(trigger).toBeEnabled())
    setComposerText('A general question')
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith('expert-session', expect.objectContaining({
      type: 'user_message', content: 'A general question',
    })))
    expect(mocks.createSession.mock.calls[0]?.[0]).not.toHaveProperty('expertise')
    expect(mocks.wsSend.mock.calls.find(([, frame]) => frame.type === 'user_message')?.[1]).not.toHaveProperty('expertise')
  })

  it('preserves a selected method alongside a one-time expert delegation', async () => {
    useExpertiseStore.setState({
      status: 'ready',
      preferences: { revision: 0, presets: [], projects: {}, defaults: ['research', 'writing'] },
    })
    render(<EmptySession />)
    act(() => useUIStore.getState().requestExpertLaunch({ agentType: 'reviewer', prompt: 'Review this', displayName: 'Peer' }))
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    const expertise = { version: 1, ids: ['research', 'writing'] }
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith('expert-session', expect.objectContaining({
      type: 'user_message', content: '/agent reviewer Review this', expertise,
    })))
    expect(useChatStore.getState().sessions['expert-session']?.messages).toContainEqual(
      expect.objectContaining({ type: 'user_text', content: 'Review this', expertise }),
    )
  })

  it('keeps the original expertise in a paused first turn when a delegation is refused', async () => {
    useExpertiseStore.setState({
      status: 'ready',
      preferences: { revision: 0, presets: [], projects: {}, defaults: ['research'] },
    })
    const send = vi.spyOn(useChatStore.getState(), 'sendMessage').mockReturnValueOnce(false)
    try {
      render(<EmptySession />)
      act(() => useUIStore.getState().requestExpertLaunch({ agentType: 'reviewer', prompt: 'Review this', displayName: 'Peer' }))
      fireEvent.click(screen.getByRole('button', { name: /Run/i }))
      await waitFor(() => expect(send).toHaveBeenCalledOnce())
      expect(useChatStore.getState().sessions['expert-session']?.queuedUserMessages).toMatchObject([{
        paused: true,
        content: '/agent reviewer Review this',
        displayContent: 'Review this',
        expertise: { version: 1, ids: ['research'] },
      }])
      expect(mocks.wsSend.mock.calls.some(([, frame]) => frame.type === 'user_message')).toBe(false)
    } finally {
      send.mockRestore()
    }
  })

  it('allows a draft to opt out of default expertise and still delegate once to an Agent', async () => {
    useExpertiseStore.setState({
      status: 'ready',
      preferences: { revision: 0, presets: [], projects: {}, defaults: ['writing'] },
    })
    render(<EmptySession />)
    act(() => useUIStore.getState().requestExpertLaunch({ agentType: 'reviewer', prompt: 'Review this', displayName: 'Peer' }))
    fireEvent.click(screen.getByRole('button', { name: 'Expertise: Professional writing' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Reset to general' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: /Run/i }))
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith('expert-session', expect.objectContaining({
      type: 'user_message', content: '/agent reviewer Review this',
    })))
    expect(mocks.createSession.mock.calls[0]?.[0]).not.toHaveProperty('expertise')
    expect(mocks.wsSend.mock.calls.find(([, frame]) => frame.type === 'user_message')?.[1]).not.toHaveProperty('expertise')
  })

  it('prefills input from pendingExpertLaunch without auto-sending and submits /agent with displayContent', async () => {
    render(<EmptySession initialWorkDir="/workspace/project" />)
    act(() => {
      useUIStore.getState().requestExpertLaunch({ agentType: 'legal-team', prompt: 'Review this contract', displayName: 'Legal' })
    })

    await waitFor(() => expect(getComposerText()).toContain('Review this contract'))
    expect(useUIStore.getState().pendingExpertLaunch).toBeNull()
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()

    const runButton = screen.getByRole('button', { name: /Run/i })
    await waitFor(() => expect(runButton).not.toBeDisabled())
    fireEvent.click(runButton)

    await waitFor(() => {
      expect(mocks.wsSend).toHaveBeenCalledWith('expert-session', expect.objectContaining({
        type: 'user_message',
        content: '/agent legal-team Review this contract',
      }))
    })
    expect(mocks.createSession).toHaveBeenCalled()
    expect(mocks.createSession.mock.calls[0]?.[0]).not.toHaveProperty('agentProfile', 'lean')
    expect(mocks.appendPrompt).toHaveBeenCalledWith({ sessionId: 'expert-session', display: 'Review this contract' })
    const messages = useChatStore.getState().sessions['expert-session']?.messages ?? []
    expect(messages.find(m => m.type === 'user_text')).toMatchObject({ content: 'Review this contract' })
  })

  it('clears agent binding when input is manually cleared so next send is plain', async () => {
    render(<EmptySession initialWorkDir="/workspace/project" />)
    act(() => {
      useUIStore.getState().requestExpertLaunch({ agentType: 'solo-bot', prompt: 'Initial prompt', displayName: 'Solo' })
    })
    await waitFor(() => expect(getComposerText()).toContain('Initial prompt'))
    act(() => {
      setComposerText('', 0)
    })
    setComposerText('fresh question', 'fresh question'.length)
    const runButton = screen.getByRole('button', { name: /Run/i })
    await waitFor(() => expect(runButton).not.toBeDisabled())
    fireEvent.click(runButton)
    await waitFor(() => {
      expect(mocks.wsSend).toHaveBeenCalledWith('expert-session', expect.objectContaining({ content: 'fresh question' }))
    })
  })
})
