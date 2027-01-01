import type { ClientMessage, ServerMessage, UIAttachment } from '../../types/chat'
import { t } from '@/i18n'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { sideChatsApi } from '@/api/sideChats'
import { wsManager } from '@/api/websocket'
import { workspaceOpen } from '@/lib/workspace/openTarget'
import { useUIStore } from '@/stores/uiStore'
import { useExpertiseStore } from '@/stores/expertiseStore'
import { ExpertiseReview } from '@/components/expertise/ExpertiseReview'
import { useSessionCliRuntimeStore } from '@/stores/sessionCliRuntimeStore'
import { getComposerViewForTesting } from './MentionComposer'
import { useTeamPlanStore } from '@/stores/teamPlanStore'
import { useTeamStore } from '@/stores/teamStore'
import type { TeamDetail, TeamMember } from '@/types/team'
import type { ExpertiseSelection } from '../../../../src/shared/expertise'
import type { TeamPlanRecord } from '../../../../src/shared/teamPlan'
import { useSideChatStore } from '@/stores/sideChatStore'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import '@testing-library/jest-dom'
import { withAgentTeamRequest } from '@/lib/agentTeamRequest'
import { COMPUTER_USE_ENABLE_REQUEST } from '@/lib/computerUseEnable'
import { AGENT_TEAMS_NOTICE_STORAGE_KEY, dismissAgentTeamsNotice } from '@/lib/agentTeamsNotice'
import { readRecentSkills, RECENT_SKILLS_STORAGE_KEY } from '@/lib/recentSkills'
import { act, StrictMode } from 'react'

const viewportMocks = vi.hoisted(() => ({
  isMobile: false,
}))

const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
const originalRangeGetClientRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
const originalRangeGetBoundingClientRect = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')

const mocks = vi.hoisted(() => ({
  promptHistory: vi.fn(),
  appendPrompt: vi.fn(async () => ({ ok: true })),
  optimizeDraft: vi.fn(),
  sideOpen: vi.fn(),
  create: vi.fn(),
  getExpertise: vi.fn(),
  updateExpertise: vi.fn(),
  delete: vi.fn(),
  discardPlaceholder: vi.fn(),
  list: vi.fn(),
  getMessages: vi.fn(),
  getHistoryPage: vi.fn(),
  getGitInfo: vi.fn(),
  getSlashCommands: vi.fn(),
  listAgents: vi.fn(),
  listReferences: vi.fn(),
  listSessionReferences: vi.fn(),
  getRepositoryContext: vi.fn(),
  createRepositoryBranch: vi.fn(),
  getRecentProjects: vi.fn(),
  search: vi.fn(),
  browse: vi.fn(),
  wsSend: vi.fn(),
  synchronized: vi.fn(() => true),
  dialogOpen: vi.fn(),
  webviewDragHandlers: [] as Array<(event: { payload: unknown }) => void>,
  webviewUnlisten: vi.fn(),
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

vi.mock('@/lib/workspace/openSideChat', () => ({ openSideChat: mocks.sideOpen }))

vi.mock('../../api/sessions', () => ({
  sessionsApi: {
    promptHistory: mocks.promptHistory,
    appendPrompt: mocks.appendPrompt,
    optimizeDraft: mocks.optimizeDraft,
    create: mocks.create,
    getExpertise: mocks.getExpertise,
    updateExpertise: mocks.updateExpertise,
    delete: mocks.delete,
    discardPlaceholder: mocks.discardPlaceholder,
    list: mocks.list,
    getMessages: mocks.getMessages,
    getFullHistory: mocks.getMessages,
    getHistoryPage: mocks.getHistoryPage,
    getGitInfo: mocks.getGitInfo,
    getSlashCommands: mocks.getSlashCommands,
    getRepositoryContext: mocks.getRepositoryContext,
    createRepositoryBranch: mocks.createRepositoryBranch,
    getRecentProjects: mocks.getRecentProjects,
  },
}))

vi.mock('../../api/sessionCollaboration', () => ({ sessionCollaborationApi: { list: mocks.listSessionReferences } }))

vi.mock('../../api/composerReferences', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../api/composerReferences')>(),
  composerReferencesApi: { list: mocks.listReferences },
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

vi.mock('../../api/agents', () => ({
  agentsApi: {
    list: mocks.listAgents,
  },
}))

vi.mock('../../api/filesystem', () => ({
  filesystemApi: {
    search: mocks.search,
    browse: mocks.browse,
  },
}))

vi.mock('../../api/websocket', () => ({
  wsManager: {
    createClientMessageId: vi.fn(),
    isConnected: vi.fn(() => true),
    isSynchronized: mocks.synchronized,
    waitForInitialOpen: vi.fn(async () => true),
    getDisconnectSignal: vi.fn(() => true),
    connect: vi.fn(),
    disconnect: vi.fn(),
    onConnectionState: vi.fn((_sessionId: string, handler: (state: string) => void) => {
      handler('connecting')
      return () => {}
    }),
    onMessage: vi.fn(() => () => {}),
    clearHandlers: vi.fn(),
    send: mocks.wsSend,
  },
}))

vi.mock('../../hooks/useMobileViewport', () => ({
  useMobileViewport: () => viewportMocks.isMobile,
}))

vi.mock('../controls/PermissionModeSelector', async () => {
  const React = await vi.importActual<typeof import('react')>('react')
  // Surfaces `compact` because that prop is the difference between the labelled
  // pill and the bare icon the real selector renders, and the composer decides
  // it from the column width.
  type Props = { compact?: boolean; sessionId?: string; trigger?: string; menuAlign?: string }
  return {
    PermissionModeSelector: React.forwardRef<{ open: () => void }, Props>(({ compact, sessionId, trigger, menuAlign }, ref) => {
      React.useImperativeHandle(ref, () => ({ open: vi.fn() }), [])
      return (
        <button type="button" data-testid="permission-mode-selector" data-session={sessionId} data-compact={compact ? 'true' : 'false'} data-trigger={trigger} data-menu-align={menuAlign}>
          Permissions
        </button>
      )
    }),
  }
})

vi.mock('../controls/ModelSelector', async () => {
  const React = await vi.importActual<typeof import('react')>('react')
  return {
    ModelSelector: React.forwardRef<{ open: () => void }, { fluid?: boolean; runtimeKey?: string; disabled?: boolean }>(({ fluid, runtimeKey, disabled }, ref) => {
      const [open, setOpen] = React.useState(false)
      React.useImperativeHandle(ref, () => ({ open: () => setOpen(!disabled) }), [disabled])
      return (
        <div data-testid="model-selector-shell" data-session={runtimeKey} className={fluid ? 'min-w-0 flex-1' : 'shrink-0'}>
          <button type="button" disabled={disabled}>Model</button>
          {open && <div data-testid="model-selector-dropdown">Model selector opened</div>}
        </div>
      )
    }),
  }
})

import { CliRuntimeSelector } from '../controls/CliRuntimeSelector'
import { ChatInput } from './ChatInput'
import { buildUserMessageResendPayload, createUserMessageEditDraft } from './userMessageEdit'
import { restoreUserMessageDraft } from './useUserMessageEditResend'
import { AskUserQuestion } from './AskUserQuestion'
import { getComposerElement, getComposerText, getComposerView, setComposerSelection, setComposerText } from './composerTestUtils'
import { useVoiceInputStore } from '../../stores/voiceInputStore'
import { extractRestoredUserDisplay, useChatStore, type RepositoryLaunchDraftState } from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import { isProtectedSessionTab } from '../../stores/sessionTabLimit'
import { closeTabsWithPolicy } from '../../stores/tabClose'
import { useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'
import { useProviderStore } from '../../stores/providerStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTabStore } from '../../stores/tabStore'
import { useWorkspaceChatContextStore } from '../../stores/workspaceChatContextStore'
import { useWorkflowStore } from '../../stores/workflowStore'
import { workflowsApi } from '../../api/workflows'
import * as sessions from '../../api/sessions'
import { computerUseApi } from '../../api/computerUse'
import { browserHost } from '../../lib/desktopHost/browserHost'
import * as phone from '../../lib/phoneWorkspace'
import type { PhoneDraft, WorkspaceEvent, WorkspaceRequest } from '../../../../src/shared/phoneWorkspace'
import { parseSlashCommand } from '../../../../src/utils/slashCommandParsing'
import { settingsApi } from '../../api/settings'
import { useCapabilityCatalogStore } from '../../stores/capabilityCatalogStore'
import type { SlashCommandOption } from '../../types/slashCommand'
import {
  captureProjectDisplayNameHydrationRevision,
  hydrateProjectDisplayNames,
} from '../../stores/projectDisplayNameStore'

// Keep first-render and same-turn assertions synchronous. Only wait for the
// lookups issued by this test, including refreshes when a menu closes.
async function finishComposerLoads() {
  const lookups = [
    ...mocks.listReferences.mock.results,
    ...mocks.listAgents.mock.results,
    ...mocks.getGitInfo.mock.results,
  ]
  await act(async () => {
    await Promise.all(lookups.map(result => result.value))
  })
}

/**
 * Opens the run-location pill's menu. Directory, branch and worktree all live
 * behind it now — they used to be three standing buttons on a bar under the
 * composer.
 */
async function openLocationMenu() {
  fireEvent.click(await screen.findByRole('button', { name: /^Location/ }))
}

/** Opens the pill, then drills into its branch list. */
async function openBranchList() {
  await openLocationMenu()
  fireEvent.click(await screen.findByRole('menuitem', { name: /Branch/ }))
  return screen.findByRole('listbox', { name: 'Select branch' })
}

function okRepositoryContext() {
  return {
    state: 'ok' as const,
    workDir: '/repo',
    repoRoot: '/repo',
    repoName: 'repo',
    currentBranch: 'main',
    defaultBranch: 'main',
    dirty: false,
    branches: [
      {
        name: 'main',
        current: true,
        local: true,
        remote: false,
        checkedOut: true,
        worktreePath: '/repo',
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
      path: '/repo',
      branch: 'main',
      current: true,
    }],
  }
}

describe('ChatInput file mentions', () => {
  const sessionId = 'session-file-mention'
  const initialChatState = useChatStore.getInitialState()
  const initialSessionState = useSessionStore.getInitialState()
  const initialTabState = useTabStore.getInitialState()
  const initialWorkspaceContextState = useWorkspaceChatContextStore.getInitialState()
  const reviewComment = {
    kind: 'code-comment', path: 'src/a.ts', name: 'a.ts', lineStart: 2, lineEnd: 2,
    source: { kind: 'unstaged' }, snapshot: 'v1', diffSide: 'new', hunkId: 'unstaged:file-0-hunk-0',
    note: 'Check scope', quote: '  let x',
  } as const
  const reviewNotes = (id = sessionId) => useWorkspaceChatContextStore.getState().reviewNotesBySession[id] ?? []

  const installElectronFileHost = () => {
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        dialogs: true,
      },
      dialogs: {
        ...browserHost.dialogs,
        open: mocks.dialogOpen,
      },
      webview: {
        ...browserHost.webview,
        onDragDropEvent: async (handler) => {
          mocks.webviewDragHandlers.push(handler as (event: { payload: unknown }) => void)
          return mocks.webviewUnlisten
        },
      },
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.removeItem(RECENT_SKILLS_STORAGE_KEY)
    localStorage.removeItem(AGENT_TEAMS_NOTICE_STORAGE_KEY)
    useSideChatStore.setState({ entries: {} })
    useTeamPlanStore.setState({ bySession: {} })
    useTeamStore.setState({ workbenchesBySession: {} })
    mocks.voiceSupported.mockReturnValue(false)
    useVoiceInputStore.setState({ catalog: null, loading: false, error: null })
    mocks.sideOpen.mockResolvedValue('side-tab')
    mocks.createRepositoryBranch.mockReset()
    act(() => {
      hydrateProjectDisplayNames({}, Number.MAX_SAFE_INTEGER)
    })
    mocks.webviewDragHandlers.length = 0
    Reflect.deleteProperty(window, 'desktopHost')
    mocks.listSessionReferences.mockResolvedValue({ sessions: [] })
    viewportMocks.isMobile = false
    useSettingsStore.setState({ locale: 'en' })
    useChatStore.setState(initialChatState, true)
    useSessionStore.setState(initialSessionState, true)
    useTabStore.setState(initialTabState, true)
    useWorkspaceChatContextStore.setState(initialWorkspaceContextState, true)
    useWorkflowStore.setState({ runs: {}, openRunId: null })

    useTabStore.setState({
      activeTabId: sessionId,
      tabs: [{ sessionId, title: 'Project', type: 'session', status: 'idle' }],
    })
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Project',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/repo',
        workDir: '/repo',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'existing', type: 'assistant_text', content: 'ready', timestamp: 1 }],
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
          elapsedTimer: null,
        },
      },
    })
    // jsdom does not implement these layout APIs. ProseMirror reads Range
    // geometry when a newline transaction scrolls the new selection into view.
    Object.defineProperties(Range.prototype, {
      getClientRects: {
        configurable: true,
        value: () => [],
      },
      getBoundingClientRect: {
        configurable: true,
        value: () => ({
          x: 0,
          y: 0,
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          width: 0,
          height: 0,
          toJSON: () => ({}),
        }),
      },
    })
    // The branch list also scrolls its active row whenever the selection moves.
    Element.prototype.scrollIntoView = vi.fn()
    mocks.getGitInfo.mockResolvedValue({ branch: 'main', repoName: 'repo', workDir: '/repo', changedFiles: 0 })
    mocks.getRepositoryContext.mockResolvedValue(okRepositoryContext())
    mocks.getRecentProjects.mockResolvedValue({ projects: [] })
    mocks.create.mockResolvedValue({ sessionId: 'created-session', workDir: '/repo' })
    mocks.delete.mockResolvedValue({ ok: true })
    mocks.discardPlaceholder.mockResolvedValue({ ok: true })
    mocks.list.mockResolvedValue({ sessions: [], total: 0 })
    mocks.getMessages.mockResolvedValue({ messages: [] })
    mocks.getSlashCommands.mockResolvedValue({ commands: [] })
    mocks.listAgents.mockResolvedValue({ activeAgents: [], allAgents: [] })
    mocks.listReferences.mockResolvedValue({ skills: [], plugins: [] })
    mocks.browse.mockResolvedValue({ currentPath: '/repo', parentPath: null, entries: [] })
    mocks.search.mockResolvedValue({ currentPath: '/repo', parentPath: null, entries: [] })
  })

  afterEach(() => {
    for (const session of Object.values(useChatStore.getState().sessions)) {
      if (session.elapsedTimer) clearInterval(session.elapsedTimer)
    }
    vi.restoreAllMocks()
    act(() => {
      hydrateProjectDisplayNames({}, Number.MAX_SAFE_INTEGER)
    })
    vi.unstubAllGlobals()
    if (originalOffsetWidth) {
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, 'offsetWidth')
    }
    if (originalRangeGetClientRects) {
      Object.defineProperty(Range.prototype, 'getClientRects', originalRangeGetClientRects)
    } else {
      Reflect.deleteProperty(Range.prototype, 'getClientRects')
    }
    if (originalRangeGetBoundingClientRect) {
      Object.defineProperty(Range.prototype, 'getBoundingClientRect', originalRangeGetBoundingClientRect)
    } else {
      Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
    }
  })

  // jsdom lays nothing out, so the composer column's width has to be stated.
  // Only the shell answers: that is the single node the composer measures, and
  // a blanket stub would let an unrelated element satisfy the assertion.
  function stubComposerColumnWidth(initialWidth: number) {
    let width = initialWidth
    const subscribers = new Set<() => void>()

    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset.testid === 'chat-input-shell' ? width : 0
      },
    })

    class StubResizeObserver {
      constructor(private readonly callback: () => void) {}
      observe() { subscribers.add(this.callback) }
      unobserve() { subscribers.delete(this.callback) }
      disconnect() { subscribers.delete(this.callback) }
    }
    vi.stubGlobal('ResizeObserver', StubResizeObserver)

    return {
      resizeTo(nextWidth: number) {
        width = nextWidth
        act(() => {
          subscribers.forEach((notify) => notify())
        })
      },
    }
  }

  it('keeps the editor named when the column narrows and the hint becomes shorter', async () => {
    const column = stubComposerColumnWidth(680)
    await act(async () => { render(<ChatInput />) })
    const editor = screen.getByRole('textbox', { name: 'Message' })
    expect(editor).toHaveClass('min-h-7', 'max-h-[200px]', 'overflow-y-auto')
    expect(screen.getByTestId('chat-input-panel')).toHaveClass('workbench-composer')
    expect(screen.getByTestId('chat-input-toolbar')).toHaveClass('composer-controls')
    expect(editor).toHaveAttribute('aria-placeholder', 'Ask EchoFlow AgentMates to edit, debug or explain...')
    column.resizeTo(320)
    expect(screen.getByRole('textbox', { name: 'Message' })).toBe(editor)
    expect(editor).toHaveClass('min-h-[36px]')
    expect(editor).toHaveAccessibleName('Message')
    expect(editor).toHaveAttribute('aria-placeholder', 'Ask anything...')
    expect(editor).toHaveAttribute('data-placeholder', 'Ask anything...')
  })

  it('explains a cleaned worktree without calling the source project missing', () => {
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Cleaned Worktree',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/repo-worktree',
        projectRoot: '/repo',
        workDir: '/repo/.claude/worktrees/desktop-main-12345678',
        workDirExists: false,
        workspaceState: 'worktree_removed',
      }],
    })

    render(<ChatInput />)

    const editor = screen.getByRole('textbox')
    expect(editor).toHaveClass('chat-reading-text')
    expect(editor).toHaveAttribute(
      'data-placeholder',
      'This temporary workspace was cleaned up. Start a new session in the original project to continue.',
    )
    expect(editor).toHaveAttribute('contenteditable', 'false')
    return finishComposerLoads()
  })

  it('passes diff metadata to the composer card and clears the reference after send', async () => {
    act(() => {
      useWorkspaceChatContextStore.getState().addReference(sessionId, {
        kind: 'code-comment',
        path: 'src/a.ts',
        absolutePath: '/repo/src/a.ts',
        name: 'a.ts',
        lineStart: 11,
        lineEnd: 12,
        diffSide: 'new',
        hunkId: 'hunk-1',
        note: 'Use a shared helper',
        quote: 'const result = buildResult()\nreturn result',
      })
    })

    render(<ChatInput compact />)

    expect(screen.getByTestId('diff-comment-card')).toHaveTextContent('src/a.ts · new L11-L12')
    expect(screen.getByTestId('diff-comment-card')).toHaveTextContent('Use a shared helper')

    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })

    await waitFor(() => {
      expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toEqual([])
    })
    expect(screen.queryByTestId('diff-comment-card')).not.toBeInTheDocument()
  })

  it('distinguishes identical review drafts even when snapshot prefixes collide, and removes only the selected one', async () => {
    const user = userEvent.setup()
    const context = useWorkspaceChatContextStore.getState()
    const first = 'same-prefix-aaa'
    const second = 'same-prefix-bbb'
    context.addReference(sessionId, { ...reviewComment, snapshot: first })
    context.addReference(sessionId, { ...reviewComment, snapshot: second })
    await act(async () => { render(<ChatInput compact />) })
    const cards = screen.getAllByTestId('diff-comment-card')
    expect(cards).toHaveLength(2)
    expect(cards[0]).toHaveTextContent(`Version 1 · Snapshot ${first}`)
    expect(cards[1]).toHaveTextContent(`Version 1 · Snapshot ${second}`)
    const remove = screen.getByRole('button', { name: /Remove .*same-prefix-bbb/ })
    const retained = screen.getByRole('button', { name: /Remove .*same-prefix-aaa/ })
    remove.focus()
    await user.keyboard('{Enter}')
    expect(retained).toHaveFocus()
    expect(reviewNotes()).toMatchObject([{ snapshot: first }])
    expect(screen.getByTestId('diff-comment-card')).toHaveTextContent(first.slice(0, 12))
  })

  it('tracks the matching review receipt across unmount, ignoring another client and duplicate completion', () => {
    const context = useWorkspaceChatContextStore.getState()
    context.addReference(sessionId, reviewComment)
    vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('input-id')
    const view = render(<ChatInput compact />)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(reviewNotes()).toMatchObject([{ status: 'sending', deliveryId: 'input-id' }])
    const request = mocks.wsSend.mock.calls.find(([, frame]) => frame.type === 'user_message')![1]
    expect(request.content).toContain('  let x')
    view.unmount()
    const receive = (message: ServerMessage) => useChatStore.getState().handleServerMessage(sessionId, message)
    receive({ type: 'status', state: 'thinking', clientMessageId: 'input-id', stopTurnId: 'mine' })
    receive({ type: 'user_message_replay', content: request.content, messageUuid: 'other' })
    expect(reviewNotes()[0]?.status).toBe('sending')
    receive({ type: 'user_message_replay', content: request.content, messageUuid: 'mine' })
    expect(reviewNotes()[0]?.status).toBe('delivered')
    receive({ type: 'message_complete', usage: { input_tokens: 1, output_tokens: 2 } })
    expect(context.getPendingReviewCount(sessionId)).toBe(1)
    context.resolveReviewNote(sessionId, reviewNotes()[0]!)
    receive({ type: 'message_complete', usage: { input_tokens: 1, output_tokens: 2 } })
    expect(reviewNotes()[0]?.status).toBe('resolved')
    expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toHaveLength(1)
  })

  it.each(['error', 'error with approval', 'stop', 'stop pending', 'lost completion'] as const)(
    'never verifies an earlier review on a later successful turn after %s', outcome => {
      const context = useWorkspaceChatContextStore.getState()
      context.addReference(sessionId, reviewComment)
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('input-id')
      const view = render(<ChatInput compact />)
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      view.unmount()
      const chat = useChatStore.getState()
      const receive = (message: ServerMessage) => chat.handleServerMessage(sessionId, message)
      const complete = () => receive({
        type: 'message_complete', usage: { input_tokens: 5, output_tokens: 4 },
        timing: { ttft_ms: 20, decode_ms: 10, duration_ms: 35, duration_api_ms: 30 },
      })
      receive({ type: 'status', state: 'thinking', clientMessageId: 'input-id', stopTurnId: 'mine' })
      receive({ type: 'input_turn_snapshot', messageUuids: ['another'] })
      expect(reviewNotes()[0]?.status).toBe('sending')
      receive({ type: 'input_turn_start', messageUuids: ['mine'] })
      expect(reviewNotes()[0]?.status).toBe('delivered')
      if (outcome === 'error with approval') {
        receive({ type: 'permission_request', requestId: 'tool', toolName: 'Read', input: {} })
        receive({ type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'Invalid config' })
        receive({ type: 'error', requestId: 'tool', permissionType: 'tool', message: 'Approval refused', code: 'INVALID_REQUEST' })
        expect(reviewNotes()[0]?.status).toBe('delivered')
        receive({ type: 'error', code: 'USER_TURN_FAILED', message: 'Interrupted' })
        expect(reviewNotes()[0]?.status).toBe('failed')
      } else if (outcome === 'error') {
        receive({ type: 'error', code: 'USER_TURN_FAILED', message: 'Interrupted' })
      } else if (outcome === 'lost completion') {
        receive({ type: 'status', state: 'idle' })
      } else {
        expect(chat.stopGeneration(sessionId, { notifyOnFailure: false })).toBe(true)
        expect(reviewNotes()[0]?.status).toBe('delivered')
        if (outcome === 'stop') receive({ type: 'stop_accepted' })
        else complete()
      }
      expect(context.getPendingReviewCount(sessionId)).toBe(0)
      receive({ type: 'status', state: 'thinking', stopTurnId: 'unrelated' })
      receive({ type: 'user_message_replay', content: 'Another prompt', messageUuid: 'unrelated' })
      complete()
      expect(context.getPendingReviewCount(sessionId)).toBe(0)
      expect(reviewNotes()[0]?.status).toBe(outcome === 'lost completion' ? 'delivered' : 'failed')
    },
  )

  it('keeps a local optimistic review unverified after a completion with usage and timings', () => {
    const context = useWorkspaceChatContextStore.getState()
    context.addReference(sessionId, reviewComment)
    vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('optimistic')
    const view = render(<ChatInput compact />)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    view.unmount()
    expect(useChatStore.getState().sessions[sessionId]?.messages.at(-1)).toMatchObject({ id: 'optimistic', awaitingReplay: true })
    useChatStore.getState().handleServerMessage(sessionId, {
      type: 'message_complete', usage: { input_tokens: 3, output_tokens: 5 },
      timing: { ttft_ms: 12, decode_ms: 12, duration_ms: 30, duration_api_ms: 24 },
    })
    expect(reviewNotes()[0]?.status).toBe('unknown')
    expect(context.getPendingReviewCount(sessionId)).toBe(0)
  })

  it('keeps an untagged review unknown even if a later replay coalesces with the optimistic row', () => {
    const context = useWorkspaceChatContextStore.getState()
    context.addReference(sessionId, reviewComment)
    vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('local')
    const view = render(<ChatInput compact />)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    view.unmount()
    const chat = useChatStore.getState()
    const row = chat.sessions[sessionId]!.messages.at(-1)!
    if (row.type !== 'user_text') throw new Error('Expected a local user row')
    chat.handleServerMessage(sessionId, { type: 'status', state: 'idle' })
    chat.handleServerMessage(sessionId, { type: 'status', state: 'thinking', stopTurnId: 'foreign' })
    chat.handleServerMessage(sessionId, {
      type: 'user_message_replay', content: row.modelContent ?? row.content, messageUuid: 'foreign',
    })
    chat.handleServerMessage(sessionId, { type: 'message_complete', usage: { input_tokens: 2, output_tokens: 3 } })
    expect(reviewNotes()[0]?.status).toBe('unknown')
    expect(context.getPendingReviewCount(sessionId)).toBe(0)
  })

  it('does not verify a late review receipt from an interrupted turn', () => {
    const context = useWorkspaceChatContextStore.getState()
    context.addReference(sessionId, reviewComment)
    vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('local')
    const view = render(<ChatInput compact />)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    view.unmount()
    const receive = (message: ServerMessage) => useChatStore.getState().handleServerMessage(sessionId, message)
    receive({ type: 'status', state: 'thinking', clientMessageId: 'local', stopTurnId: 'mine' })
    receive({ type: 'error', code: 'USER_TURN_FAILED', message: 'Interrupted' })
    expect(reviewNotes()[0]?.status).toBe('unknown')
    receive({ type: 'status', state: 'thinking', stopTurnId: 'foreign' })
    receive({ type: 'input_turn_snapshot', messageUuids: ['mine'] })
    expect(reviewNotes()[0]).toMatchObject({ status: 'failed', turnOutcome: 'failed' })
    receive({ type: 'message_complete', usage: { input_tokens: 2, output_tokens: 3 } })
    expect(context.getPendingReviewCount(sessionId)).toBe(0)
  })

  it('keeps a refused review draft and records an uncertain transport write without resending', async () => {
    const context = useWorkspaceChatContextStore.getState()
    context.addReference(sessionId, reviewComment)
    vi.spyOn(useChatStore.getState(), 'sendMessage').mockReturnValueOnce(false)
    await act(async () => { render(<ChatInput compact />) })
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(reviewNotes()[0]?.status).toBe('draft')
    expect(screen.getByTestId('diff-comment-card')).toBeVisible()
    mocks.wsSend.mockImplementationOnce(() => { throw new Error('connection lost after write') })
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(reviewNotes()[0]?.status).toBe('unknown')
    expect(screen.queryByTestId('diff-comment-card')).toBeNull()
    await act(async () => useChatStore.getState().handleServerMessage(sessionId, {
      type: 'message_complete', usage: { input_tokens: 0, output_tokens: 0 },
    }))
    expect(context.getPendingReviewCount(sessionId)).toBe(0)
    expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toHaveLength(1)
  })

  it('holds a long run of selected-text references in a capped tray above the editor (#1838)', () => {
    act(() => {
      for (let index = 0; index < 20; index += 1) {
        useWorkspaceChatContextStore.getState().addReference(sessionId, {
          kind: 'chat-selection',
          path: 'chat://assistant/reply-1',
          name: 'AI reply',
          quote: `selected passage ${index}`,
          sourceRole: 'assistant',
          messageId: 'reply-1',
        })
      }
    })

    render(<ChatInput />)

    const tray = within(screen.getByTestId('chat-input-panel')).getByTestId('composer-attachment-tray')
    expect(within(tray).getAllByRole('button', { name: 'Remove AI reply' })).toHaveLength(20)
    expect(tray.className).toMatch(/(^|\s)max-h-\[/)
    expect(tray).toHaveClass('overflow-y-auto')
    expect(tray).not.toContainElement(screen.getByRole('textbox'))
    return finishComposerLoads()
  })

  it('keeps unsent composer drafts isolated when switching between session tabs', async () => {
    const historySessionId = 'history-session'
    useTabStore.setState({
      activeTabId: sessionId,
      tabs: [
        { sessionId, title: 'New session', type: 'session', status: 'idle' },
        { sessionId: historySessionId, title: 'History session', type: 'session', status: 'idle' },
      ],
    })
    useSessionStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'New session',
          createdAt: '2026-05-01T00:00:00.000Z',
          modifiedAt: '2026-05-01T00:00:00.000Z',
          messageCount: 0,
          projectPath: '/repo',
          workDir: '/repo',
          workDirExists: true,
        },
        {
          id: historySessionId,
          title: 'History session',
          createdAt: '2026-05-01T00:00:00.000Z',
          modifiedAt: '2026-05-01T00:00:00.000Z',
          messageCount: 1,
          projectPath: '/repo',
          workDir: '/repo',
          workDirExists: true,
        },
      ],
      activeSessionId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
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
          elapsedTimer: null,
        },
        [historySessionId]: {
          messages: [{ id: 'history-message', type: 'assistant_text', content: 'ready', timestamp: 1 }],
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
          elapsedTimer: null,
        },
      },
    })

    render(<ChatInput variant="hero" />)

    setComposerText('new tab draft', 13)
    expect(getComposerText()).toBe('new tab draft')

    act(() => {
      useTabStore.setState({ activeTabId: historySessionId })
    })

    await waitFor(() => {
      expect(getComposerText()).toBe('')
    })

    setComposerText('history tab draft', 17)

    act(() => {
      useTabStore.setState({ activeTabId: sessionId })
    })

    await waitFor(() => {
      expect(getComposerText()).toBe('new tab draft')
    })

    act(() => {
      useTabStore.setState({ activeTabId: historySessionId })
    })

    await waitFor(() => {
      expect(getComposerText()).toBe('history tab draft')
    })
  })

  it('protects mounted text and attachment-only drafts through tab close and handoff', async () => {
    const view = render(<ChatInput sessionId={sessionId} />)
    const { tabs } = useTabStore.getState()
    const protectedNow = () => isProtectedSessionTab(tabs[0]!, tabs)
    expect(protectedNow()).toBe(false)
    setComposerText('still editing')
    expect(protectedNow()).toBe(true)
    setComposerText('')
    expect(protectedNow()).toBe(false)
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
      text: '', attachments: [{ type: 'file', path: '/repo/test.pdf', name: 'test.pdf' }],
    }))
    await waitFor(() => expect(useChatStore.getState().sessions[sessionId]?.composerPrefill).toBeNull())
    expect(protectedNow()).toBe(true)
    setComposerText('independent draft')
    act(() => closeTabsWithPolicy(tabs, [], false))
    expect(useChatStore.getState().sessions[sessionId]?.messages[0]?.id).toBe('existing')
    view.unmount()
    expect(useChatStore.getState().sessions[sessionId]?.composerDraft).toMatchObject({
      input: 'independent draft', attachments: [{ name: 'test.pdf' }],
    })
    useTabStore.getState().openTab(sessionId, 'Project')
    const reopened = render(<ChatInput sessionId={sessionId} />)
    expect(getComposerText()).toBe('independent draft')
    expect(screen.getByTestId('composer-attachment-tray')).toHaveTextContent('test.pdf')
    reopened.unmount()
    useChatStore.getState().clearComposerDraft(sessionId)
    expect(protectedNow()).toBe(false)
  })

  it('prevents the previous browser editor from sending or overwriting the next host draft', async () => {
    const session = useChatStore.getState().sessions[sessionId]!
    const view = render(<ChatInput sessionId={sessionId} />)
    setComposerText('first host')
    const previousRun = screen.getByRole('button', { name: 'Run' })
    const nextDraft = { input: 'second host', attachments: [{ id: 'new', type: 'file' as const, name: 'new.pdf' }] }
    await act(async () => {
      endConnection()
      useChatStore.setState({ sessions: { [sessionId]: { ...session, composerDraft: nextDraft } } })
      fireEvent.click(previousRun)
    })
    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions[sessionId]?.composerDraft).toEqual(nextDraft)
    expect(getComposerText()).toBe('second host')
    expect(screen.getByTestId('composer-attachment-tray')).toHaveTextContent('new.pdf')
    expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled()
    view.unmount()
    expect(useChatStore.getState().sessions[sessionId]?.composerDraft).toMatchObject(nextDraft)
  })

  it('retains the mounted desktop draft across local sidecar rediscovery', async () => {
    installElectronFileHost()
    const view = render(<ChatInput sessionId={sessionId} />)
    setComposerText('local draft')
    await act(async () => endConnection())
    const { tabs } = useTabStore.getState()
    expect(isProtectedSessionTab(tabs[0]!, tabs)).toBe(true)
    view.unmount()
    expect(useChatStore.getState().sessions[sessionId]?.composerDraft?.input).toBe('local draft')
  })

  it('keeps a retained conversation draft when settings becomes the selected tab', async () => {
    useTabStore.setState((state) => ({
      tabs: [...state.tabs, { sessionId: '__settings__', title: 'Settings', type: 'settings', status: 'idle' }],
    }))
    const { rerender } = render(<ChatInput sessionId={sessionId} />)
    setComposerText('keep this draft', 15)
    act(() => getComposerElement().focus())
    expect(getComposerElement()).toHaveFocus()

    await act(async () => useTabStore.getState().setActiveTab('__settings__'))
    rerender(<ChatInput sessionId={sessionId} visible={false} />)

    expect(getComposerText()).toBe('keep this draft')
    expect(getComposerElement()).not.toHaveFocus()
    expect(within(screen.getByTestId('model-selector-shell')).getByRole('button')).toBeDisabled()
    expect(useChatStore.getState().sessions['__settings__']).toBeUndefined()

    act(() => useTabStore.getState().setActiveTab(sessionId))
    rerender(<ChatInput sessionId={sessionId} visible />)
    expect(getComposerText()).toBe('keep this draft')
    expect(within(screen.getByTestId('model-selector-shell')).getByRole('button')).toBeEnabled()
  })

  it.each(['standard', 'lean'] as const)('keeps the unsent draft and %s profile when switching project on an empty active session', async (agentProfile) => {
    installElectronFileHost()
    mocks.dialogOpen.mockResolvedValueOnce('/other')
    mocks.create.mockResolvedValueOnce({ sessionId: 'session-project-switch', workDir: '/other' })
    mocks.getRepositoryContext.mockImplementation(async (workDir: string) => ({
      ...okRepositoryContext(),
      workDir,
      repoRoot: workDir,
      repoName: workDir.split('/').filter(Boolean).pop() ?? 'repo',
    }))
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        agentProfile,
        title: 'Project',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        workDir: '/repo',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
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
          elapsedTimer: null,
        },
      },
    })

    render(<ChatInput variant="hero" />)

    setComposerText('draft before switching project', 30)

    await openLocationMenu()
    fireEvent.click(screen.getAllByTitle('/repo')[0]!)
    // The directory list is a view of the location menu now, not a second
    // dropdown portalled outside it.
    fireEvent.click(await screen.findByRole('button', { name: /Choose a different folder/ }))

    await waitFor(() => {
      expect(mocks.create).toHaveBeenCalledWith({ workDir: '/other', ...(agentProfile === 'lean' ? { agentProfile } : {}) })
    })
    await waitFor(() => {
      expect(useTabStore.getState().activeTabId).toBe('session-project-switch')
    })
    expect(getComposerText()).toBe('draft before switching project')
  })

  it('keeps the original launch target and draft after a failed project switch, then retries the same folder', async () => {
    installElectronFileHost()
    let rejectCreate!: (error: Error) => void
    mocks.create.mockReturnValueOnce(new Promise((_, reject) => { rejectCreate = reject }))
    mocks.getRepositoryContext.mockImplementation(async (workDir: string) => ({
      ...okRepositoryContext(), workDir, repoRoot: workDir, repoName: workDir.slice(1),
    }))
    const original = { workDir: '/repo', branch: 'feature/a', branchAutomatic: false, useWorktree: true }
    useSessionStore.setState(state => ({ sessions: state.sessions.map(row => ({ ...row, messageCount: 0 })) }))
    useChatStore.setState(state => ({ sessions: {
      [sessionId]: { ...state.sessions[sessionId]!, messages: [], repositoryLaunchDraft: original },
    } }))
    render(<ChatInput variant="hero" />)
    setComposerText('keep this draft')
    const location = await screen.findByRole('button', { name: 'Location: repo / feature/a' })
    async function pickOtherProject() {
      mocks.dialogOpen.mockResolvedValueOnce('/other')
      fireEvent.click(location)
      fireEvent.click(await screen.findByRole('menuitem', { name: /Directory/ }))
      const chooseFolder = await screen.findByRole('button', { name: /Choose a different folder/ })
      await act(async () => { fireEvent.click(chooseFolder) })
    }

    await pickOtherProject()
    await waitFor(() => expect(mocks.create).toHaveBeenCalledWith({ workDir: '/other' }))
    expect(location).toBeDisabled()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    await act(async () => { rejectCreate(new Error('project creation failed')) })
    expect(useUIStore.getState().toasts.at(-1)?.message).toBe('project creation failed')
    expect(useTabStore.getState().activeTabId).toBe(sessionId)
    expect(useChatStore.getState().sessions[sessionId]?.repositoryLaunchDraft).toEqual(original)
    expect(location).toHaveAccessibleName('Location: repo / feature/a')
    expect(location).toBeEnabled()
    expect(getComposerText()).toBe('keep this draft')
    expect(mocks.delete).not.toHaveBeenCalled()
    expect(mocks.discardPlaceholder).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))

    fireEvent.keyDown(document, { key: 'Escape' })
    mocks.create.mockResolvedValueOnce({ sessionId: 'retried-switch', workDir: '/other' })
    await pickOtherProject()
    await waitFor(() => expect(useTabStore.getState().activeTabId).toBe('retried-switch'))
    expect(await screen.findByRole('button', { name: 'Location: other / main' })).toBeEnabled()
    expect(useChatStore.getState().sessions['retried-switch']?.repositoryLaunchDraft).toMatchObject({
      workDir: '/other', branch: 'main', branchAutomatic: true, useWorktree: false,
    })
    expect(getComposerText()).toBe('keep this draft')
    expect(mocks.create).toHaveBeenCalledTimes(2)
  })

  it('restores a team edit with pills and files and sends one team request only on explicit submit', async () => {
    const skill = 'Use the Skill tool with skill: "review" for this request.'
    const view = render(<ChatInput compact />)
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
      text: '@review Check this', agentTeam: true,
      mentions: [{ kind: 'skill', label: 'review', id: 'review', path: '', isDirectory: false, tokenOrdinal: 0, modelText: skill }],
      attachments: [{ type: 'file', name: 'notes.md', path: '/repo/notes.md' }],
      sessionReferences: [{ sessionId: 'source' }],
    }))
    expect(screen.getByTestId('agent-team-chip')).toBeVisible()
    expect(getComposerText()).toContain('@review Check this')
    expect(getComposerText()).not.toContain('agent-team-request')
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByLabelText('Open composer tools'))
    const row = await screen.findByRole('option', { name: /Agent Teams/ })
    expect(within(row).getByRole('switch')).toBeChecked()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(mocks.wsSend).not.toHaveBeenCalled()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, {
      type: 'user_message', content: withAgentTeamRequest(skill + ' Check this'),
      attachments: [expect.objectContaining({ path: '/repo/notes.md' })], sessionReferences: [{ sessionId: 'source' }],
    })
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
    view.unmount()
  })

  it('restores an existing session label once and lets the user disarm the team edit from the menu', async () => {
    const prompt = 'Compare @source with this'
    useChatStore.getState().queueComposerPrefill(sessionId, {
      text: prompt, agentTeam: true, sessionReferences: [{ sessionId: 'source' }],
    })
    const view = render(<ChatInput compact />)
    expect(getComposerText().trim()).toBe(prompt)
    expect(getComposerElement().querySelector('[data-mention-kind="session"]')).toHaveTextContent('@source')
    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click(await screen.findByRole('option', { name: /Agent Teams/ }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, {
      type: 'user_message', content: prompt, attachments: [], sessionReferences: [{ sessionId: 'source' }],
    })
    view.unmount()
  })

  it.each(['disabled', 'bound', 'lean'])('keeps the recovered team request until explicitly removed when %s', reason => {
    const enabled = useSettingsStore.getState().agentTeamsEnabled
    try {
      if (reason === 'disabled') useSettingsStore.setState({ agentTeamsEnabled: false })
      if (reason === 'bound') useChatStore.getState().handleServerMessage(sessionId, { type: 'antigravity_session', state: 'active' })
      if (reason === 'lean') useSessionStore.setState(state => ({
        sessions: state.sessions.map(row => ({ ...row, agentProfile: 'lean' as const })),
      }))
      useChatStore.getState().queueComposerPrefill(sessionId, { text: 'Recovered', agentTeam: true })
      const view = render(<ChatInput compact />)
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).not.toHaveBeenCalled()
      expect(getComposerText()).toBe('Recovered')
      fireEvent.click(screen.getByRole('button', { name: 'Remove Agent Teams' }))
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({ content: 'Recovered' }))
      view.unmount()
    } finally {
      act(() => useSettingsStore.setState({ agentTeamsEnabled: enabled }))
    }
  })

  it('keeps a recovered team edit scoped to its session through tab changes and WebView restoration', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = '/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    useTabStore.setState(state => ({
      tabs: [...state.tabs, { sessionId: 'other', title: 'Other', type: 'session', status: 'idle' }],
    }))
    useChatStore.setState(state => ({ sessions: { ...state.sessions, other: { ...state.sessions[sessionId]! } } }))
    const view = render(<ChatInput compact sessionId={sessionId} />)
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, { text: 'Recovered', agentTeam: true }))
    expect(workspace.getSessionDraft(sessionId)).toMatchObject({ input: 'Recovered', agentTeam: true })
    view.rerender(<ChatInput compact sessionId="other" />)
    expect(getComposerText()).toBe('')
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
    setComposerText('Other')
    view.rerender(<ChatInput compact sessionId={sessionId} />)
    expect(getComposerText()).toBe('Recovered')
    expect(screen.getByTestId('agent-team-chip')).toBeVisible()
    view.unmount()
    useChatStore.getState().clearComposerDraft(sessionId)
    const restored = render(<ChatInput compact sessionId={sessionId} />)
    expect(getComposerText()).toBe('Recovered')
    fireEvent.click(screen.getByRole('button', { name: 'Remove Agent Teams' }))
    expect(workspace.getSessionDraft(sessionId)?.agentTeam).toBeFalsy()
    expect(workspace.getSessionDraft('other')?.input).toBe('Other')
    expect(mocks.wsSend).not.toHaveBeenCalled()
    restored.unmount()
  })

  it('drops a late album selection after leaving the conversation and still uses the file input for documents', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.photoPicker = true
    let finish!: (images: Array<{ name: string; data: string }>) => void
    const pick = vi.fn().mockReturnValue(new Promise(resolve => { finish = resolve }))
    workspace.pickImages = pick
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    viewportMocks.isMobile = true
    const view = render(<ChatInput compact sessionId={sessionId} />)
    const file = vi.spyOn(view.container.querySelector<HTMLInputElement>('input[type="file"]')!, 'click')
    const open = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
      fireEvent.click(screen.getByText('Add files or photos'))
    }
    open()
    fireEvent.click(screen.getByText('Choose files'))
    expect(file).toHaveBeenCalledOnce()
    open()
    fireEvent.click(screen.getByText('Choose from photos'))
    expect(pick).toHaveBeenCalledExactlyOnceWith('photos', expect.any(AbortSignal))
    view.rerender(<ChatInput compact sessionId={sessionId} visible={false} />)
    expect(pick.mock.calls[0]![1].aborted).toBe(true)
    await act(async () => finish([{ name: 'late.jpg', data: 'cGl4ZWxz' }]))
    expect(workspace.getSessionDraft(sessionId)).toBeUndefined()
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('keeps a restored empty phone session on its original project without requesting repository controls', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = '/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    viewportMocks.isMobile = true
    useSessionStore.setState(state => ({
      sessions: state.sessions.map(s => ({ ...s, messageCount: 0, workDir: '/project/Notes', projectRoot: '/project/Notes' })),
    }))
    useChatStore.setState(state => ({ sessions: { [sessionId]: { ...state.sessions[sessionId]!, messages: [] } } }))
    workspace.saveSessionDraft(sessionId, { input: 'resume once', attachments: [] })
    await act(async () => { render(<ChatInput variant="hero" />) })
    expect(getComposerText()).toBe('resume once')
    expect(mocks.getRepositoryContext).not.toHaveBeenCalled()
    expect(screen.getByText('Notes')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({ type: 'user_message', content: 'resume once' }))
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it.each(['send', 'queue'] as const)('keeps the next host editor when phone %s changes the connection synchronously', async operation => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const next = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const changeHost = vi.fn(() => {
      endConnection()
      host.mockReturnValue(next)
      next.saveSessionDraft(sessionId, { input: 'other host', attachments: [] })
      useChatStore.getState().setComposerDraft(sessionId, { input: 'other host', attachments: [] })
      return 'queued'
    })
    useChatStore.setState(state => ({
      sessions: { [sessionId]: { ...state.sessions[sessionId]!, chatState: operation === 'queue' ? 'streaming' : 'idle' } },
      ...(operation === 'queue' ? { queueUserMessage: changeHost } : { sendMessage: () => { changeHost() } }),
    }))
    const view = render(<ChatInput compact />)
    setComposerText('first host')
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(changeHost).toHaveBeenCalledOnce()
    expect(useChatStore.getState().sessions[sessionId]?.composerDraft?.input).toBe('other host')
    view.unmount()
    expect(next.getSessionDraft(sessionId)?.input).toBe('other host')
    expect(useChatStore.getState().sessions[sessionId]?.composerDraft?.input).toBe('other host')
  })

  it('only retries a returned first turn on a synchronized connection and retains its unconfirmed handoff', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = '/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    workspace.transferFirstDraft(sessionId, { input: 'recover here', attachments: [], workDir: '/project', team: false }, '/project')
    workspace.restoreFirstDraft(sessionId)
    render(<ChatInput compact sessionId={sessionId} />)
    setComposerText('edited retry')
    const run = () => fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    mocks.synchronized.mockReturnValueOnce(false)
    run()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(getComposerText()).toBe('edited retry')
    run()
    expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({ type: 'user_message', content: 'edited retry' }))
    expect(mocks.create).not.toHaveBeenCalled()
    expect(workspace.getSessionDraft(sessionId)).toBeUndefined()
    expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('edited retry')
    await finishComposerLoads()
  })

  it.each(['unconfirmed', 'received', 'absolute upload', 'newer input', 'image only', 'mention', 'missing file', 'mention missing file'] as const)(
    'checks the first send against the original session before restoring a phone draft (%s)', async outcome => {
      const frames: WorkspaceRequest[] = []
      const workspace = new phone.PhoneWorkspace({ postMessage: data => frames.push(JSON.parse(data)) })
      workspace.projectRoot = '/project'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      const image = outcome === 'image only'
      const mention = outcome === 'mention' || outcome === 'mention missing file'
      const input = image ? '' : mention ? 'read @notes.md' : 'first turn'
      const content = image ? 'Please analyze the attached image.' : mention ? 'read @"/project/notes.md"' : input
      // The CLI materializes disk uploads as leading references. Text alone
      // confirms inline images only, even when a file's caption also matches.
      const uploaded = '05e54b73-79e2-4959-9c8c-ef69b81d61ba-notes.md'
      const upload = '/uploads/' + sessionId + '/' + uploaded
      const receipt = outcome === 'received' || outcome === 'mention'
        ? extractRestoredUserDisplay('@"' + upload + '" ' + content)
        : { content }
      workspace.transferFirstDraft(sessionId, {
        input, team: true, workDir: '/project',
        attachments: image
          ? [{ id: 'photo', type: 'image', name: 'photo.png', data: 'data:image/png;base64,YQ==' }]
          : [{ id: 'notes', type: 'file', name: 'notes.md', data: 'data:text/plain;base64,YQ==' }],
      }, '/project', mention ? content : input)
      const view = render(<ChatInput compact sessionId={sessionId} />)
      expect(getComposerText()).toBe('')
      expect(frames).toHaveLength(1)
      if (outcome === 'newer input') setComposerText('second turn')
      const echo = outcome === 'absolute upload'
        ? { content, attachments: [{ type: 'file' as const, name: uploaded, path: '/host' + upload }] }
        : receipt
      act(() => useChatStore.setState(state => ({
        sessions: { [sessionId]: {
          ...state.sessions[sessionId]!,
          historyStatus: 'ready', connectionSnapshotReady: true,
          messages: outcome === 'unconfirmed' || outcome === 'newer input'
            ? []
            : [{ type: 'user_text', id: 'received', timestamp: 1, ...echo }],
        } },
      })))
      if (outcome === 'unconfirmed' || outcome === 'missing file' || outcome === 'mention missing file') {
        expect(getComposerText()).toBe(input)
        expect(screen.getByTestId('agent-team-chip')).toBeVisible()
        expect(screen.getByText('notes.md')).toBeVisible()
        expect(workspace.getSessionDraft(sessionId)?.input).toBe(input)
        expect(useUIStore.getState().toasts.at(-1)?.type).toBe('warning')
      } else if (outcome === 'newer input') {
        expect(getComposerText()).toBe('second turn')
        expect(workspace.getSessionDraft(sessionId)?.input).toBe('second turn')
        expect(workspace.getPendingFirstDraft(sessionId)).toBeUndefined()
        expect(frames.at(-1)).toMatchObject({ type: 'sessionQueue', settleFirst: true })
        expect(workspace.getQueue(sessionId)).toMatchObject([{
          paused: true, firstSend: true, delivery: 'uncertain', content: 'first turn',
          attachments: [{ name: 'notes.md', data: 'data:text/plain;base64,YQ==' }],
        }])
        expect(workspace.recoverableSessionIds()).toContain(sessionId)
      } else {
        expect(getComposerText()).toBe('')
        expect(screen.queryByTestId('agent-team-chip')).toBeNull()
        expect(frames.at(-1)).toEqual({ type: 'sessionDraft', sessionId, composer: null })
      }
      expect(mocks.wsSend).not.toHaveBeenCalled()
      view.unmount()
    },
  )

  it.each(['first turn', 'read @"/project/notes.md"'])('keeps a phone upload editable when the echo lacks its file (%s)', async content => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = '/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const input = content === 'first turn' ? content : 'read @notes.md'
    workspace.transferFirstDraft(sessionId, {
      input, team: true, workDir: '/project',
      attachments: [{ id: 'notes', type: 'file', name: 'notes.md', data: 'data:text/plain;base64,YQ==' }],
    }, '/project', content)
    await act(async () => { render(<ChatInput compact sessionId={sessionId} />) })
    act(() => useChatStore.setState(state => ({
      sessions: { [sessionId]: {
        ...state.sessions[sessionId]!, historyStatus: 'ready', connectionSnapshotReady: true,
        messages: [{ type: 'user_text', id: 'received', timestamp: 1, content }],
      } },
    })))
    expect(getComposerText()).toBe(input)
    expect(workspace.getSessionDraft(sessionId)).toMatchObject({
      input, retryFirstSend: true, attachments: [{ name: 'notes.md', data: 'data:text/plain;base64,YQ==' }],
    })
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('restores independent phone drafts from a new WebView and sends only the selected team and references', async () => {
    const sessionDrafts: Record<string, PhoneDraft> = {}
    const host = new phone.PhoneWorkspace({
      postMessage(data) {
        const frame = JSON.parse(data) as WorkspaceRequest
        if (frame.type !== 'sessionDraft') return
        const { sessionId: id, composer, attachments } = frame
        if (composer === null) delete sessionDrafts[id]
        else sessionDrafts[id] = { composer, attachments: attachments ?? sessionDrafts[id]?.attachments }
      },
    })
    host.projectRoot = '/project'
    const phoneWorkspace = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
    useTabStore.setState(state => ({
      tabs: [...state.tabs, { sessionId: 'other', title: 'Other', type: 'session', status: 'idle' }],
    }))
    useChatStore.setState(state => ({ sessions: { ...state.sessions, other: { ...state.sessions[sessionId]! } } }))
    const skill = 'Use the Skill tool with skill: "review" for this request.'
    const view = render(<ChatInput compact sessionId={sessionId} />)
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
      text: '@review Compare', agentTeam: true,
      mentions: [{ kind: 'skill', label: 'review', id: 'review', path: '', isDirectory: false, tokenOrdinal: 0, modelText: skill }],
      sessionReferences: [{ sessionId: 'source' }],
      attachments: [
        { type: 'file', name: 'notes.md', path: '/repo/notes.md' },
        { type: 'file', name: 'app.ts', path: '/repo/app.ts', lineStart: 3, quote: 'check this', diffSide: 'new', hunkId: 'h1' },
      ],
    }))
    view.rerender(<ChatInput compact sessionId="other" />)
    act(() => useWorkspaceChatContextStore.getState().addReference('other', {
      kind: 'chat-selection', path: '', name: 'Reply', quote: 'second chat only', sourceRole: 'assistant', messageId: 'reply',
    }))
    const welcome = JSON.stringify({ type: 'welcome', name: 'phone', projectRoot: '/project', sessionDrafts })
    view.unmount()
    useChatStore.getState().clearComposerDraft(sessionId)
    useChatStore.getState().clearComposerDraft('other')
    useWorkspaceChatContextStore.setState(initialWorkspaceContextState, true)

    const rebuilt = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    phoneWorkspace.mockReturnValue(rebuilt)
    try {
      const ready = rebuilt.start()
      window.dispatchEvent(new MessageEvent('message', { data: welcome }))
      await ready
      const tabs = (first: boolean) => <>
        <ChatInput compact sessionId={sessionId} visible={first} />
        <ChatInput compact sessionId="other" visible={!first} />
      </>
      const next = render(tabs(false))
      const [first, other] = screen.getAllByTestId('chat-input-shell')
      expect(within(other!).getByRole('button', { name: 'Remove Reply' })).toBeInTheDocument()
      expect(within(other!).queryByTestId('agent-team-chip')).toBeNull()
      expect(within(first!).getByTestId('agent-team-chip')).toBeVisible()
      expect(within(first!).getByRole('button', { name: 'Remove notes.md' })).toBeVisible()
      expect(within(first!).getByRole('button', { name: /Remove app.ts/ })).toBeVisible()
      expect(first!.querySelector('[data-mention-kind="session"]')).toHaveTextContent('@source')
      expect(mocks.wsSend).not.toHaveBeenCalled()
      next.rerender(tabs(true))
      fireEvent.keyDown(within(first!).getByRole('textbox'), { key: 'Enter' })
      expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, {
        type: 'user_message',
        content: withAgentTeamRequest([
          'Referenced workspace context:', '@"/repo/app.ts:new:L3":',
          '```typescript', 'check this', '```', '', skill + ' Compare',
        ].join('\n')),
        sessionReferences: [{ sessionId: 'source' }],
        attachments: [expect.objectContaining({ name: 'notes.md' }), expect.objectContaining({ name: 'app.ts', quote: 'check this' })],
      })
      expect(rebuilt.getSessionDraft(sessionId)).toBeUndefined()
      expect(rebuilt.getSessionDraft('other')).toMatchObject({ input: '', workspaceReferences: [{ quote: 'second chat only' }] })
      next.rerender(tabs(false))
      fireEvent.click(within(other!).getByRole('button', { name: 'Remove Reply' }))
      expect(rebuilt.getSessionDraft('other')).toBeUndefined()
      next.unmount()
    } finally {
      window.dispatchEvent(new Event('pagehide'))
    }
  })

  it('keeps a team-only draft across session switches until the user removes it', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    dismissAgentTeamsNotice()
    const view = render(<ChatInput compact sessionId={sessionId} />)
    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click(await screen.findByRole('option', { name: /Agent Teams/ }))
    expect(workspace.getSessionDraft(sessionId)).toMatchObject({ input: '', agentTeam: true })
    view.rerender(<ChatInput compact sessionId="other" />)
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
    expect(useChatStore.getState().sessions[sessionId]?.composerDraft?.agentTeam).toBe(true)
    view.rerender(<ChatInput compact sessionId={sessionId} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove Agent Teams' }))
    expect(workspace.getSessionDraft(sessionId)).toBeUndefined()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    view.unmount()
  })

  it('keeps an armed team draft blocked when settings change and restores a delayed prefill on removal', async () => {
    const enabled = useSettingsStore.getState().agentTeamsEnabled
    dismissAgentTeamsNotice()
    const view = render(<ChatInput compact />)
    try {
      fireEvent.click(screen.getByLabelText('Open composer tools'))
      fireEvent.click(await screen.findByRole('option', { name: /Agent Teams/ }))
      fireEvent.keyDown(document, { key: 'Escape' })
      setComposerText('Team draft')
      act(() => useSettingsStore.setState({ agentTeamsEnabled: false }))
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).not.toHaveBeenCalled()
      expect(getComposerText()).toBe('Team draft')
      setComposerText('')
      act(() => useChatStore.getState().queueComposerPrefill(sessionId, { text: 'Recovered' }))
      expect(getComposerText()).toBe('')
      fireEvent.click(screen.getByRole('button', { name: 'Remove Agent Teams' }))
      expect(getComposerText()).toBe('Recovered')
    } finally {
      view.unmount()
      useSettingsStore.setState({ agentTeamsEnabled: enabled })
    }
  })

  it('releases a late prefill when the team-only draft is disarmed', () => {
    useChatStore.getState().setComposerDraft(sessionId, { input: '', attachments: [], agentTeam: true })
    const view = render(<ChatInput compact />)
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, { text: 'Recovered' }))
    expect(getComposerText()).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Remove Agent Teams' }))
    expect(getComposerText()).toBe('Recovered')
    expect(mocks.wsSend).not.toHaveBeenCalled()
    view.unmount()
  })

  it('does not offer an unconfirmed team edit again as a WebView draft after a transport exception', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    useChatStore.getState().queueComposerPrefill(sessionId, { text: 'Check this', agentTeam: true })
    const view = render(<ChatInput compact />)
    mocks.wsSend.mockImplementationOnce(() => { throw new Error('Delivery uncertain') })
    await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
    expect(mocks.wsSend).toHaveBeenCalledOnce()
    expect(useUIStore.getState().toasts.at(-1)?.message).toBe(t('teams.memberDeliveryUnknown'))
    expect(useChatStore.getState().sessions[sessionId]?.messages.at(-1)).toMatchObject({
      type: 'user_text', content: 'Check this', awaitingReplay: true,
    })
    expect(workspace.getSessionDraft(sessionId)).toBeUndefined()
    view.unmount()
    const restored = render(<ChatInput compact />)
    expect(getComposerText()).toBe('')
    expect(mocks.wsSend).toHaveBeenCalledOnce()
    restored.unmount()
  })

  it('protects a restored reference-only draft from a late prefill and remembers explicit removal', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    useWorkspaceChatContextStore.getState().addReference(sessionId, {
      id: 'file', kind: 'file', path: 'mine.md', name: 'mine.md', absolutePath: '/repo/mine.md',
    })
    render(<ChatInput compact />).unmount()
    useWorkspaceChatContextStore.setState(initialWorkspaceContextState, true)
    useChatStore.getState().queueComposerPrefill(sessionId, { text: 'Recovered', agentTeam: true })
    const view = render(<ChatInput compact />)
    expect(getComposerText()).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Remove mine.md' }))
    expect(getComposerText()).toBe('Recovered')
    expect(workspace.getSessionDraft(sessionId)).toMatchObject({ agentTeam: true, workspaceReferences: [] })
    expect(mocks.wsSend).not.toHaveBeenCalled()
    view.unmount()
  })

  it('keeps a newer draft separate from a late team edit until the composer is empty', () => {
    const view = render(<ChatInput compact />)
    setComposerText('My next draft')
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, { text: 'Recovered', agentTeam: true }, { restoreMissingSession: true }))
    expect(getComposerText()).toBe('My next draft')
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
    setComposerText('')
    expect(getComposerText()).toBe('Recovered')
    expect(screen.getByTestId('agent-team-chip')).toBeVisible()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    view.unmount()
  })

  it('preserves an attachment-only draft ahead of a recovered team edit on remount', () => {
    const chat = useChatStore.getState()
    chat.setComposerDraft(sessionId, { input: '', mentions: [], attachments: [
      { id: 'file', name: 'mine.md', type: 'file', path: '/repo/mine.md' },
    ] })
    chat.queueComposerPrefill(sessionId, { text: 'Recovered', agentTeam: true }, { restoreMissingSession: true })
    const view = render(<ChatInput compact />)
    expect(getComposerText()).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Remove mine.md' }))
    expect(getComposerText()).toBe('Recovered')
    expect(screen.getByTestId('agent-team-chip')).toBeVisible()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    view.unmount()
  })

  it('keeps the recovered team edit through an appended screenshot and a refused send', () => {
    const view = render(<ChatInput compact />)
    const chat = useChatStore.getState()
    act(() => chat.queueComposerPrefill(sessionId, { text: 'Recovered', agentTeam: true }))
    act(() => chat.queueComposerPrefill(sessionId, {
      text: '', mode: 'append', attachments: [{ type: 'image', name: 'shot.png', data: 'data:image/png;base64,QQ==' }],
    }))
    const send = vi.fn().mockReturnValueOnce(false)
    act(() => useChatStore.setState({ sendMessage: send }))
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(getComposerText()).toBe('Recovered')
    expect(screen.getByTestId('agent-team-chip')).toBeVisible()
    expect(screen.getByAltText('shot.png')).toBeVisible()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenLastCalledWith(sessionId, withAgentTeamRequest('Recovered'),
      [expect.objectContaining({ name: 'shot.png' })], expect.objectContaining({ displayContent: 'Recovered' }))
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
    view.unmount()
  })

  describe('restoring an edited command', () => {
    const commandInput = '/audit 检查 @source'
    const modelContent = '<command-name>/audit</command-name><command-args>检查 @source</command-args>'
    const selectedCommand = { kind: 'workflow', name: 'audit' } as const
    const sessionReferences = [{ sessionId: 'source' }]
    const file = { type: 'file', name: 'example.ts', path: '/repo/src/example.ts', lineStart: 2 } as const
    const original = { type: 'file', name: 'notes.md', path: '/repo/notes.md' } as const
    const cases: { kind: string; attachments: UIAttachment[]; context: string }[] = [
      { kind: 'plain input', attachments: [], context: '' },
      {
        kind: 'code selection',
        attachments: [{ ...file, quote: '  const value = "🐳"  ' }],
        context: 'Referenced workspace context:\n@"/repo/src/example.ts:L2":\n```typescript\n  const value = "🐳"  \n```',
      },
      {
        kind: 'a bound and a context-only code selection',
        attachments: [
          { ...file, referencePath: 'src/example.ts', quote: '  bound()' },
          { type: 'file', name: 'example.ts', referencePath: 'example.ts', lineStart: 9, quote: '  quoted()  ' },
        ],
        context: [
          'Referenced workspace context:', '@"src/example.ts:L2":', '```typescript', '  bound()', '```',
          '@"example.ts:L9":', '```typescript', '  quoted()  ', '```',
        ].join('\n'),
      },
      {
        kind: 'indented diff comment and original upload',
        attachments: [original, { ...file, diffSide: 'old', hunkId: 'h1', note: '检查缩进', quote: '  return value  ' }],
        context: 'Referenced workspace context:\n@"/repo/src/example.ts:old:L2":\nComment: 检查缩进\n```typescript\n  return value  \n```',
      },
      {
        kind: 'pathless chat quote',
        attachments: [{
          type: 'file', name: '引用', referenceKind: 'chat-selection', sourceRole: 'assistant',
          quote: '  🐳 @source\n\n/audit quoted  ',
        }],
        context: 'Referenced chat context:\nAssistant message:\n```\n  🐳 @source\n\n/audit quoted  \n```',
      },
    ]
    it.each(cases)('resends $kind once in the original project after switching tabs', async ({ attachments, context }) => {
      const prefix = context ? context + '\n\n' : ''
      const selection = prefix ? { ...selectedCommand, contextLength: prefix.length } : selectedCommand
      const draft = createUserMessageEditDraft({
        content: commandInput, commandInput, modelContent, sessionReferences, attachments, selectedCommand: selection,
      })
      useSessionStore.setState(state => ({ sessions: [...state.sessions, {
        ...state.sessions[0]!, id: 'other', workDir: '/other', projectPath: '/other',
      }] }))
      useChatStore.setState(state => ({ sessions: { ...state.sessions, other: { ...state.sessions[sessionId]! } } }))
      useTabStore.setState(state => ({
        tabs: [...state.tabs, { sessionId: 'other', title: 'Other', type: 'session', status: 'idle' }],
      }))
      render(<ChatInput compact />)
      await act(async () => { expect(restoreUserMessageDraft(sessionId, draft, t)).toBe(true) })
      act(() => useTabStore.setState({ activeTabId: 'other' }))
      expect(getComposerText()).toBe('')
      expect(screen.queryByTestId('composer-attachment-tray')).toBeNull()
      act(() => useTabStore.setState({ activeTabId: sessionId }))
      expect(getComposerText()).toBe(commandInput)
      expect(getComposerElement().querySelectorAll('[data-mention-kind="session"]')).toHaveLength(1)
      expect(mocks.wsSend).not.toHaveBeenCalled()
      await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
      expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({
        type: 'user_message', content: prefix + commandInput, sessionReferences, selectedCommand: selection,
        attachments: attachments.filter(item => item.path).map(({ path, quote }) => expect.objectContaining({ path, quote })),
      }))
      expect(useSessionStore.getState().sessions.find(row => row.id === sessionId)?.workDir).toBe('/repo')
      expect(reviewNotes()).toEqual([])
      expect(mocks.create).not.toHaveBeenCalled()

      const envelope = '\n\n<session_references>\nReferences\n[{"sessionId":"source"}]\n</session_references>'
      const xml = modelContent.replace('</command-args>', envelope + '</command-args>')
      const files = attachments.flatMap(item => item.path ? [{ type: item.type, name: item.name, path: item.path }] : [])
      act(() => useChatStore.getState().handleServerMessage(sessionId, {
        type: 'user_message_replay', content: commandInput, messageUuid: 'mine', sessionReferences,
        promptCommand: {
          xml, selectedCommand: selection,
          ...(prefix && { commandMaterials: { context: prefix, ...(files.length && { attachments: files }) } }),
        },
      }))
      const rows = useChatStore.getState().sessions[sessionId]!.messages.filter(row => row.type === 'user_text')
      expect(rows).toMatchObject([{ commandInput, modelContent: xml, transcriptMessageId: 'mine' }])
      const second = buildUserMessageResendPayload(createUserMessageEditDraft(rows[0]!), {
        contextReferencesOnly: () => 'context only',
      })
      expect(second?.content).toBe(prefix + commandInput)
      expect(second?.options.selectedCommand).toEqual(selection)
      expect(second?.attachments).toMatchObject(files)
    })

    it('keeps legacy command XML and slashes inside recovered quotes unselected', async () => {
      const draft = createUserMessageEditDraft({
        content: commandInput, commandInput, modelContent,
        attachments: [{ type: 'file', name: 'Assistant message', referenceKind: 'chat-selection', quote: '/audit quoted' }],
      })
      render(<ChatInput compact />)
      await act(async () => { expect(restoreUserMessageDraft(sessionId, draft, t)).toBe(true) })
      await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
      expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, {
        type: 'user_message', content: 'Referenced chat context:\nAssistant message:\n```\n/audit quoted\n```\n\n' + commandInput,
        attachments: [],
      })
    })

    it('keeps a delayed Agent pick separate from identical text already typed in the composer', async () => {
      const text = '/agent debugger 检查'
      const pick = { kind: 'agent', name: 'debugger' } as const
      render(<ChatInput compact />)
      setComposerText(text)
      await act(async () => useChatStore.getState().queueComposerPrefill(sessionId, { text, selectedCommand: pick }))
      expect(useChatStore.getState().sessions[sessionId]?.composerPrefill?.selectedCommand).toEqual(pick)
      await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
      expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, { type: 'user_message', content: text, attachments: [] })
      expect(getComposerText()).toBe(text)
      act(() => useChatStore.getState().handleServerMessage(sessionId, {
        type: 'message_complete', usage: { input_tokens: 1, output_tokens: 2 },
      }))
      await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
      expect(mocks.wsSend).toHaveBeenCalledTimes(2)
      expect(mocks.wsSend).toHaveBeenLastCalledWith(sessionId, {
        type: 'user_message', content: text, attachments: [], selectedCommand: pick,
      })
    })
  })

  it('restores path-only files and images from an edit fallback without losing their paths', async () => {
    render(<ChatInput compact />)
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
      text: 'edited prompt',
      attachments: [
        { type: 'file', name: 'notes.md', path: '/repo/notes.md' },
        { type: 'image', name: 'shot.png', path: '/repo/shot.png', mimeType: 'image/png' },
      ],
    }))
    await waitFor(() => expect(getComposerText()).toBe('edited prompt'))
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      content: 'edited prompt',
      attachments: [
        expect.objectContaining({ type: 'file', path: '/repo/notes.md' }),
        expect.objectContaining({ type: 'image', path: '/repo/shot.png', mimeType: 'image/png' }),
      ],
    }))
  })

  it('restores removable workspace and session references from an edit fallback', async () => {
    render(<ChatInput compact />)
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
      text: 'edited prompt',
      attachments: [{ type: 'file', name: 'app.ts', path: '/repo/app.ts', lineStart: 3, lineEnd: 5, quote: 'for (;;) {}', note: 'stop this loop', diffSide: 'new', hunkId: 'hunk-1' }],
      sessionReferences: [{ sessionId: 'referenced-session' }],
    }))
    await waitFor(() => expect(getComposerText()).toContain('edited prompt'))
    expect(screen.getByRole('button', { name: /Remove app.ts/ })).toBeTruthy()
    expect(getComposerElement().querySelector('[data-mention-kind="session"]')).toBeTruthy()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      content: expect.stringContaining('for (;;) {}'),
      attachments: [expect.objectContaining({ path: '/repo/app.ts', lineStart: 3, lineEnd: 5, quote: 'for (;;) {}', note: 'stop this loop' })],
      sessionReferences: [{ sessionId: 'referenced-session' }],
    }))
    const message = useChatStore.getState().sessions[sessionId]!.messages.findLast((row) => row.type === 'user_text')
    expect(message).toMatchObject({ attachments: [expect.objectContaining({ diffSide: 'new', hunkId: 'hunk-1' })] })
  })

  it('restores a refused team edit with its file and removable references for one explicit retry', () => {
    const send = vi.spyOn(useChatStore.getState(), 'sendMessage').mockReturnValueOnce(false)
    render(<ChatInput compact />)
    const skill = 'Use the Skill tool with skill: "review" for this request.'
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
      text: '@review Check this', agentTeam: true,
      mentions: [{ kind: 'skill', label: 'review', id: 'review', path: '', isDirectory: false, tokenOrdinal: 0, modelText: skill }],
      attachments: [{ type: 'file', name: 'notes.md', path: '/repo/notes.md' }],
      sessionReferences: [{ sessionId: 'source' }],
    }, { restoreMissingSession: true }))
    expect(screen.getByTestId('agent-team-chip')).toBeVisible()
    expect(getComposerElement().querySelectorAll('[data-mention-kind="session"]')).toHaveLength(1)
    expect(mocks.wsSend).not.toHaveBeenCalled()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(screen.getByTestId('agent-team-chip')).toBeVisible()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(send).toHaveBeenCalledTimes(2)
    expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, {
      type: 'user_message', content: withAgentTeamRequest(skill + ' Check this'),
      attachments: [expect.objectContaining({ path: '/repo/notes.md' })], sessionReferences: [{ sessionId: 'source' }],
    })
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
    return finishComposerLoads()
  })

  it('keeps a late team prefill behind the live draft and lets the user remove the team from the menu', async () => {
    render(<ChatInput compact />)
    setComposerText('Do this first')
    const text = 'Compare @source with this'
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
      text, agentTeam: true, sessionReferences: [{ sessionId: 'source' }],
    }))
    expect(getComposerText()).toBe('Do this first')
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
    setComposerText('')
    expect(getComposerText()).toBe(text)
    expect(getComposerElement().querySelectorAll('[data-mention-kind="session"]')).toHaveLength(1)
    expect(screen.getByTestId('agent-team-chip')).toBeVisible()
    fireEvent.click(screen.getByLabelText('Open composer tools'))
    const teamRow = await screen.findByRole('option', { name: /Agent Teams/ })
    expect(within(teamRow).getByRole('switch')).toBeChecked()
    fireEvent.click(teamRow)
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, {
      type: 'user_message', content: text, attachments: [], sessionReferences: [{ sessionId: 'source' }],
    })
    await finishComposerLoads()
  })

  it('restores file mention pills from a draft prefill', async () => {
    render(<ChatInput compact />)
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
      text: 'review @README.md please',
      mentions: [{
        label: 'README.md',
        path: '/repo/README.md',
        isDirectory: false,
        tokenOrdinal: 0,
      }],
    }))

    await waitFor(() => expect(getComposerText()).toBe('review @README.md please'))
    expect(getComposerElement().querySelector('.composer-mention')).toHaveAttribute(
      'data-mention-path',
      '/repo/README.md',
    )

    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      content: 'review @"/repo/README.md" please',
    }))
  })

  it('restores an unsent composer draft after the composer unmounts', async () => {
    const { unmount } = render(<ChatInput compact />)

    setComposerText('keep this prompt while I inspect another tab', 43)
    expect(getComposerText()).toBe('keep this prompt while I inspect another tab')

    unmount()
    render(<ChatInput compact />)

    await waitFor(() => {
      expect(getComposerText()).toBe('keep this prompt while I inspect another tab')
    })
  })

  it('sends a workspace directory named icons.png to a text-only ACP session', async () => {
    useChatStore.getState().handleServerMessage(sessionId, { type: 'antigravity_session', state: 'active', image: false })
    useWorkspaceChatContextStore.getState().addReference(sessionId, {
      kind: 'file', name: 'icons.png', path: 'icons.png', absolutePath: '/repo/icons.png', isDirectory: true,
    })
    await act(async () => { render(<ChatInput compact />) })
    setComposerText('check')
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({
      type: 'user_message',
      attachments: [expect.objectContaining({ type: 'file', path: '/repo/icons.png', isDirectory: true })],
    }))
    expect(getComposerText()).toBe('')
  })

  it('keeps an ACP attachment through unsupported capability and a failed socket write', async () => {
    const bind = (image: boolean) => act(() => useChatStore.getState().handleServerMessage(sessionId, {
      type: 'antigravity_session', state: 'active', image,
    }))
    bind(false)
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
      text: 'review', attachments: [{ type: 'image', name: 'pic.png', mimeType: 'image/png', data: 'data:image/png;base64,QQ==' }],
    }))
    render(<ChatInput compact />)
    await waitFor(() => expect(getComposerText()).toBe('review'))
    const submit = () => fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    submit()
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
    bind(true)
    mocks.wsSend.mockImplementationOnce(() => { throw new Error('disconnected') })
    submit()
    expect(getComposerText()).toBe('review')
    expect(screen.getByAltText('pic.png')).toBeInTheDocument()
    submit()
    await waitFor(() => expect(getComposerText()).toBe(''))
    expect(mocks.wsSend).toHaveBeenLastCalledWith(sessionId, expect.objectContaining({
      type: 'user_message', content: 'review', attachmentRequestId: expect.any(String),
      attachments: [expect.objectContaining({ name: 'pic.png' })],
    }))
  })

  it('retains the draft and attachment when the serialized message exceeds the transport limit', async () => {
    act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
      text: 'keep my draft',
      attachments: [{ type: 'image', name: 'large.png', mimeType: 'image/png', data: 'A'.repeat(16 * 1024 * 1024) }],
    }))
    render(<ChatInput compact />)
    await waitFor(() => expect(getComposerText()).toBe('keep my draft'))
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
    expect(getComposerText()).toBe('keep my draft')
    expect(screen.getByAltText('large.png')).toBeInTheDocument()
    expect(useUIStore.getState().toasts.at(-1)?.message).toContain('16 MiB')
  })

  it('appends a delayed browser screenshot without clearing an unsent draft after remount', async () => {
    const { unmount } = render(<ChatInput compact />)

    setComposerText('draft written while the agent is still running', 44)
    expect(getComposerText()).toBe('draft written while the agent is still running')

    unmount()

    act(() => {
      useChatStore.getState().queueComposerPrefill(sessionId, {
        text: '',
        mode: 'append',
        attachments: [{
          type: 'image',
          name: 'screenshot-full.png',
          mimeType: 'image/png',
          data: 'data:image/png;base64,DELAYED',
        }],
      })
    })

    render(<ChatInput compact />)

    await waitFor(() => {
      expect(getComposerText()).toBe('draft written while the agent is still running')
      expect(screen.getByAltText('screenshot-full.png')).toBeInTheDocument()
    })
  })

  it.each([true, false])('returns focus after removing the last image only to a visible chat (visible=%s)', async visible => {
    const view = render(<ChatInput compact />)
    act(() => {
      useChatStore.getState().queueComposerPrefill(sessionId, {
        text: 'draft', mode: 'append',
        attachments: [{ type: 'image', name: 'chat.png', data: 'data:image/png;base64,AAAA' }],
      })
    })
    const remove = screen.getByRole('button', { name: 'Remove chat.png' })
    view.rerender(<ChatInput compact visible={visible} />)
    const editor = getComposerView()
    const focus = vi.spyOn(editor, 'focus')
    remove.focus()
    fireEvent.click(remove)
    await act(async () => {
      await Promise.resolve()
      expect(remove).not.toBeInTheDocument()
      expect(focus).toHaveBeenCalledTimes(visible ? 1 : 0)
      if (visible) expect(editor.dom).toHaveFocus()
      else expect(editor.dom).not.toHaveFocus()
      // The pending prefill frame must not focus a second time or revive a hidden chat.
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    })
    expect(focus).toHaveBeenCalledTimes(visible ? 1 : 0)
  })

  it.each(['visible', 'hidden', 'disabled'])('returns focus after removing the last image in a %s chat', async state => {
    useChatStore.getState().setComposerDraft(sessionId, {
      input: 'draft',
      attachments: [{ id: 'shot', type: 'image', name: 'chat.png', data: 'data:image/png;base64,AAAA' }],
    })
    if (state === 'disabled') useChatStore.getState().setPreparingTurn(sessionId, true)
    render(<ChatInput compact visible={state !== 'hidden'} />)
    const remove = await screen.findByRole('button', { name: 'Remove chat.png' })
    const editor = getComposerView()
    const focus = vi.spyOn(editor, 'focus')
    remove.focus()
    fireEvent.click(remove)
    await Promise.resolve()
    expect(remove).not.toBeInTheDocument()
    expect(focus).toHaveBeenCalledTimes(state === 'visible' ? 1 : 0)
    if (state === 'visible') expect(editor.dom).toHaveFocus()
    else expect(editor.dom).not.toHaveFocus()
    expect(getComposerText()).toBe('draft')
  })

  it('does not replay a handled browser screenshot after the composer remounts', async () => {
    const { unmount } = render(<ChatInput compact />)

    act(() => {
      useChatStore.getState().queueComposerPrefill(sessionId, {
        text: '',
        mode: 'append',
        attachments: [{
          type: 'image',
          name: 'screenshot-full.png',
          mimeType: 'image/png',
          data: 'data:image/png;base64,OLD',
        }],
      })
    })

    await waitFor(() => {
      expect(screen.getByAltText('screenshot-full.png')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByLabelText('Remove screenshot-full.png'))

    await waitFor(() => {
      expect(screen.queryByAltText('screenshot-full.png')).not.toBeInTheDocument()
    })

    unmount()
    render(<ChatInput compact />)

    await waitFor(() => {
      expect(screen.queryByAltText('screenshot-full.png')).not.toBeInTheDocument()
    })
  })

  it('two composers isolate child send, references, controls and focus from the parent', async () => {
    const child = 'side-scoped'
    useSideChatStore.setState({ entries: { [child]: { sessionId: child, parentSessionId: sessionId, workDir: '/child', title: 'Side chat', ephemeral: true } } })
    useChatStore.setState(state => ({ sessions: { ...state.sessions, [child]: useChatStore.getState().getSession(child) } }))
    useWorkspaceChatContextStore.getState().addReference(child, { kind: 'chat-selection', path: '', name: 'Selection', quote: 'quoted parent text' })
    const { container } = render(<><ChatInput sessionId={sessionId} compact /><ChatInput sessionId={child} compact /></>)
    const shells = screen.getAllByTestId('chat-input-shell')
    const parentEditor = shells[0]!.querySelector('[data-composer-editor]') as HTMLElement
    const childEditor = shells[1]!.querySelector('[data-composer-editor]') as HTMLElement
    const parentView = getComposerViewForTesting(parentEditor)!
    const childView = getComposerViewForTesting(childEditor)!
    act(() => parentView.dispatch(parentView.state.tr.insertText('parent draft')))
    act(() => childView.dispatch(childView.state.tr.insertText('child question')))
    childEditor.focus()
    act(() => useChatStore.setState(state => ({ sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId]!, chatState: 'streaming' } } })))
    expect(document.activeElement).toBe(childEditor)
    expect(within(shells[1] as HTMLElement).getByTestId('permission-mode-selector')).toHaveAttribute('data-session', child)
    expect(within(shells[1] as HTMLElement).getByTestId('model-selector-shell')).toHaveAttribute('data-session', child)
    fireEvent.keyDown(childEditor, { key: 'Enter' })
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith(child, expect.objectContaining({ type: 'user_message', content: expect.stringContaining('quoted parent text') })))
    expect(useChatStore.getState().sessions[child]?.messages.find(message => message.type === 'user_text')).toMatchObject({ attachments: [expect.objectContaining({ referenceKind: 'chat-selection', quote: 'quoted parent text' })] })
    expect(parentEditor.textContent).toBe('parent draft')
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
    expect(container.querySelector('[data-session-id="side-scoped"]')).toBeInTheDocument()
    expect(mocks.listReferences).toHaveBeenCalledWith('/child', undefined, undefined)
  })

  it('accepts asynchronous image paste in an explicit child while the global tab stays on its parent', async () => {
    const child = 'side-paste'
    useSideChatStore.setState({ entries: { [child]: { sessionId: child, parentSessionId: sessionId, workDir: '/child', title: 'Side chat', ephemeral: true } } })
    render(<><ChatInput sessionId={sessionId} compact /><ChatInput sessionId={child} compact /></>)
    const shells = screen.getAllByTestId('chat-input-shell')
    const editor = shells[1]!.querySelector('[data-composer-editor]') as HTMLElement
    const file = new File(['image'], 'child.png', { type: 'image/png' })
    fireEvent.paste(editor, { clipboardData: { files: [], getData: () => '', items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] } })
    await waitFor(() => expect(within(shells[1] as HTMLElement).getByRole('img')).toBeInTheDocument())
    expect(within(shells[0] as HTMLElement).queryByRole('img')).not.toBeInTheDocument()
  })

  it('requires a permission change before sending a restored lean plan session', () => {
    useSessionStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, agentProfile: 'lean' as const, permissionMode: 'plan' })) }))
    render(<ChatInput compact />)
    setComposerText('Fix the calculation', 19)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
    expect(getComposerText()).toBe('Fix the calculation')
    expect(useUIStore.getState().toasts.at(-1)?.message).toContain('Choose another permission mode')
    expect(useSessionStore.getState().sessions[0]?.permissionMode).toBe('plan')
    return finishComposerLoads()
  })

  it('sends an absolute file path as ordinary input in lean mode', async () => {
    useSessionStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, agentProfile: 'lean' as const })) }))
    render(<ChatInput compact />)
    setComposerText('/tmp/cart.js fix the total', 26)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' })))
  })

  it('restores the immutable lean badge with lean creation disabled and rejects the typed side-chat shortcut', () => {
    useSettingsStore.setState({ leanModeEnabled: false })
    useSessionStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, agentProfile: 'lean' as const })) }))
    render(<ChatInput compact />)
    expect(screen.getByText('Lean')).toHaveAttribute('title', 'Mode is fixed for this conversation. Start a new chat to change it.')
    expect(mocks.listReferences).toHaveBeenCalledWith('/repo', undefined, 'lean')
    expect(screen.queryByRole('button', { name: /^Agent mode:/ })).not.toBeInTheDocument()
    setComposerText('/btw Why this change?', 21)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.sideOpen).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
    expect(getComposerText()).toBe('/btw Why this change?')
    expect(useUIStore.getState().toasts.some(toast => toast.message === 'This command is unavailable in lean mode. Start a standard chat to use it.')).toBe(true)
    return finishComposerLoads()
  })

  // The badge used to read "Lean · experimental" next to an info button. On a
  // phone that pair squeezed the model beside it down to a single letter
  // ("e  Low"), and on desktop it pushed the trailing controls onto a second
  // line. The toolbar now carries a short, locked chip, and the "+" menu has
  // the Agent mode row with the explanation; the phone has it in its + sheet.
  it('marks a lean conversation with a locked chip and explains the mode in the + menu', () => {
    useSessionStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, agentProfile: 'lean' as const })) }))
    render(<ChatInput compact />)
    expect(screen.queryByText('Lean · experimental')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'About lean mode' })).not.toBeInTheDocument()
    const chip = screen.getByTestId('agent-profile-chip')
    expect(chip).toHaveTextContent('Lean')
    expect(within(chip).queryByRole('button')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    const row = screen.getByRole('radiogroup', { name: 'Agent mode' })
    expect(within(row).getByRole('radio', { name: 'Lean' })).toBeChecked()
    expect(within(row).getByRole('radio', { name: 'Standard' })).toBeDisabled()
    const detail = screen.getByTestId('agent-profile-detail')
    expect(detail).toHaveTextContent('Mode is fixed for this conversation')
    expect(detail).toHaveTextContent('Unavailable')
    return finishComposerLoads()
  })

  it('shows a standard conversation no mode chip and no mode row', () => {
    render(<ChatInput compact />)
    expect(screen.queryByTestId('agent-profile-chip')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    expect(screen.queryByRole('radiogroup', { name: 'Agent mode' })).not.toBeInTheDocument()
    return finishComposerLoads()
  })

  it('moves the locked lean badge off the phone toolbar into the + sheet, leaving the model its room', async () => {
    viewportMocks.isMobile = true
    useSessionStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, agentProfile: 'lean' as const })) }))
    render(<ChatInput />)
    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })
    expect(screen.queryByText('Lean')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'About lean mode' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('agent-profile-control')).not.toBeInTheDocument()
    expect(screen.getByTestId('model-selector-shell')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    const row = within(screen.getByTestId('mobile-composer-sheet')).getByRole('button', { name: /^Agent mode/ })
    expect(row).toHaveTextContent('Lean · experimental')
    fireEvent.click(row)

    // One sheet at a time, and a locked mode has nothing to choose, only to read.
    const modeSheet = await screen.findByTestId('agent-profile-sheet')
    expect(screen.queryByTestId('mobile-composer-sheet')).not.toBeInTheDocument()
    expect(within(modeSheet).queryByRole('radio')).not.toBeInTheDocument()
    expect(modeSheet).toHaveTextContent('Mode is fixed for this conversation')
    expect(modeSheet).toHaveTextContent('Unavailable')
  })

  // On desktop the lean badge and its info button used to share the row with
  // the project, branch and model, and the row wrapped its trailing group onto a
  // second line to make room, which left the first line's right half empty.
  // The lean mode is a chip in the leading group now, so the row never wraps.
  // jsdom lays nothing out; this pins the pieces that keep that from coming back.
  it.each([false, true])('keeps the desktop toolbar to one row, the leading group giving way (lean session %s)', (lean) => {
    stubComposerColumnWidth(640)
    if (lean) useSessionStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, agentProfile: 'lean' as const })) }))
    render(<ChatInput compact />)
    const toolbar = screen.getByTestId('chat-input-toolbar')
    const leading = screen.getByTestId('chat-input-toolbar-leading')
    const trailing = screen.getByTestId('chat-input-toolbar-trailing')

    expect(toolbar).not.toHaveClass('flex-wrap')
    expect(leading).toHaveClass('min-w-0', 'shrink')
    expect(trailing).toHaveClass('shrink-0')
    expect(trailing).not.toHaveClass('min-w-max')
    expect(trailing).toContainElement(screen.getByTestId('model-selector-shell'))
    expect(screen.queryByTestId('agent-profile-control')).not.toBeInTheDocument()
    if (lean) expect(leading).toContainElement(screen.getByTestId('agent-profile-chip'))
    // Permission leads the trailing group as a quiet glyph; it is not in the leading one.
    const permission = screen.getByTestId('permission-mode-selector')
    expect(permission).toHaveAttribute('data-trigger', 'quiet')
    // The trigger is at the card's right: its menu opens leftwards, inside the card.
    expect(permission).toHaveAttribute('data-menu-align', 'right')
    expect(trailing.firstElementChild).toContainElement(permission)
    expect(leading).not.toContainElement(permission)
    return finishComposerLoads()
  })

  // A phone keeps the row it always had; its mode lives in the + sheet.
  it.each([
    { label: 'a standard session on a phone', phone: true, lean: false },
    { label: 'a lean session on a phone, whose badge moved to the + sheet', phone: true, lean: true },
  ])('leaves the toolbar as it always was for $label', async ({ phone, lean }) => {
    viewportMocks.isMobile = phone
    if (!phone) stubComposerColumnWidth(640)
    if (lean) useSessionStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, agentProfile: 'lean' as const })) }))
    render(<ChatInput compact={!phone} />)
    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })
    const toolbar = screen.getByTestId('chat-input-toolbar')
    const trailing = screen.getByTestId('chat-input-toolbar-trailing')
    const model = screen.getByTestId('model-selector-shell')

    expect(phone).toBe(true)
    expect(toolbar).not.toHaveClass('flex-wrap')
    expect(toolbar).toHaveClass('gap-1')
    expect(trailing).toHaveClass('min-w-0', 'flex-1')
    expect(trailing).not.toHaveClass('min-w-max')
    // No slot around the picker: it is a direct child of the trailing group.
    expect(model.parentElement).toBe(trailing)
  })

  it('offers no mode row on a standard phone session', async () => {
    viewportMocks.isMobile = true
    render(<ChatInput />)
    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    const sheet = screen.getByTestId('mobile-composer-sheet')
    expect(within(sheet).getByRole('button', { name: /Execution Permissions/ })).toBeInTheDocument()
    expect(within(sheet).queryByRole('button', { name: /^Agent mode/ })).not.toBeInTheDocument()
    await finishComposerLoads()
  })

  describe('phone commands', () => {
    const phoneId = 'aaaaaaaa-1111-2222-3333-444444444444'

    function connectStandardSession() {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      useTabStore.setState({
        activeTabId: phoneId,
        tabs: [{ sessionId: phoneId, title: 'Project', type: 'session', status: 'idle' }],
      })
      useSessionStore.setState(state => ({
        activeSessionId: phoneId, sessions: [{ ...state.sessions[0]!, id: phoneId }],
      }))
      useChatStore.setState(state => ({ sessions: { ...state.sessions, [phoneId]: state.sessions[sessionId]! } }))
      return workspace
    }

    it('offers session MCP status and workflow saving on a connected standard phone session', async () => {
      connectStandardSession()
      const getInspection = vi.fn().mockResolvedValue({
        active: true,
        status: {
          sessionId: phoneId, workDir: '/repo', permissionMode: 'default',
          mcpServers: [{ name: 'Project tools', status: 'connected' }],
        },
      })
      const api = { ...sessions.sessionsApi, getInspection }
      vi.spyOn(sessions, 'sessionsApi', 'get').mockReturnValue(api)
      render(<ChatInput sessionId={phoneId} />)
      setComposerText('/mcp')
      expect(await screen.findByRole('option', { name: '/mcp' })).toHaveTextContent(t('slashCmd.mcp.sessionDescription'))
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      expect(await screen.findByText('Project tools')).toBeVisible()
      expect(getInspection).toHaveBeenCalledWith(phoneId, { statusOnly: true, signal: expect.any(AbortSignal) })
      fireEvent.keyDown(getComposerElement(), { key: 'Escape' })
      setComposerText('/save-workflow')
      expect(await screen.findByRole('option', { name: '/save-workflow' })).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      expect(await screen.findByText(t('slash.saveWorkflow.noCompletedRun'))).toBeVisible()
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    function renderPhoneCommands() {
      const workspace = connectStandardSession()
      workspace.remote = true
      viewportMocks.isMobile = true
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
      mocks.listAgents.mockResolvedValue({ activeAgents: [{ agentType: 'debugger', isActive: true }], allAgents: [] })
      vi.spyOn(workflowsApi, 'list').mockResolvedValue({
        workflows: [{ name: 'audit', description: 'Review changes', source: 'projectSettings' }],
      })
      render(<ChatInput sessionId={phoneId} />)
    }

    async function pickPhoneCommand(menu: string, item: string) {
      fireEvent.click(screen.getByLabelText('Open composer tools'))
      const sheet = within(screen.getByTestId('mobile-composer-sheet'))
      fireEvent.click(await sheet.findByText(menu))
      const option = await sheet.findByText(item)
      await act(async () => { fireEvent.click(option) })
    }

    it.each([
      { menu: 'Agents', item: 'debugger', commandName: 'agent', args: 'debugger 检查代码' },
      { menu: 'Workflows', item: 'audit', commandName: 'audit', args: '检查代码' },
    ])('sends the selected $item once with the phone follow-up, attachment and session reference', async ({ menu, item, commandName, args }) => {
      renderPhoneCommands()
      act(() => useChatStore.getState().queueComposerPrefill(phoneId, {
        text: '检查代码', sessionReferences: [{ sessionId: 'source' }],
        attachments: [{ type: 'file', name: 'notes.md', path: '/repo/notes.md' }],
      }))
      await pickPhoneCommand(menu, item)
      expect(document.querySelector('[data-mention-kind="session"]')).toHaveTextContent('@source')
      expect(mocks.wsSend).not.toHaveBeenCalled()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      const sent = mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
      expect(sent).toHaveLength(1)
      expect(parseSlashCommand(sent[0]![1].content)).toEqual({ commandName, args, isMcp: false })
      expect(sent[0]).toEqual([phoneId, expect.objectContaining({
        content: `/${commandName} ${args}`,
        selectedCommand: { kind: menu === 'Agents' ? 'agent' : 'workflow', name: item },
        attachments: [expect.objectContaining({ name: 'notes.md', path: '/repo/notes.md' })],
        sessionReferences: [{ sessionId: 'source' }],
      })])
      expect(mocks.create).not.toHaveBeenCalled()
    })

    it.each([
      ['Agents', 'debugger', '/agent debugger', 'agent'],
      ['Workflows', 'audit', '/audit', 'workflow'],
    ])('identifies the chosen %s input after the complete review and chat context', async (menu, name, head, kind) => {
      renderPhoneCommands()
      act(() => {
        const context = useWorkspaceChatContextStore.getState()
        context.addReference(phoneId, reviewComment)
        context.addReference(phoneId, {
          kind: 'chat-selection', path: 'chat://assistant/from', name: 'Reply', sourceRole: 'assistant', messageId: 'from',
          quote: '复核 🐳\n\n/audit quoted\n/clear',
        })
      })
      setComposerText('检查代码')
      await pickPhoneCommand(menu, name)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      const frames = mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
      expect(frames).toHaveLength(1)
      const frame = frames[0]![1]
      const body = head + ' 检查代码'
      expect(frame.content).toContain('  let x')
      expect(frame.content).toContain('复核 🐳\n\n/audit quoted\n/clear')
      expect(frame.content.endsWith('\n\n' + body)).toBe(true)
      expect(frame.selectedCommand).toEqual({ kind, name, contextLength: frame.content.length - body.length })
    })

    it.each([true, false])('revalidates the picked command after a queued edit (unchanged head %s)', async keep => {
      renderPhoneCommands()
      act(() => {
        useWorkspaceChatContextStore.getState().addReference(phoneId, reviewComment)
        useChatStore.setState(state => ({ sessions: {
          ...state.sessions, [phoneId]: { ...state.sessions[phoneId]!, chatState: 'streaming' },
        } }))
      })
      setComposerText('检查')
      await pickPhoneCommand('Workflows', 'audit')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Queue message' })) })
      const queue = () => useChatStore.getState().sessions[phoneId]!.queuedUserMessages!
      const pick = queue()[0]!.selectedCommand
      expect(pick).toMatchObject({ kind: 'workflow', name: 'audit', contextLength: expect.any(Number) })
      expect(phone.getPhoneWorkspace()?.getQueue(phoneId)?.[0]?.selectedCommand).toEqual(pick)
      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      const body = keep ? '/audit 新正文' : '/other 新正文'
      setQueuedPromptText(body)
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      const edited = queue()[0]!
      expect(edited.content.slice(pick!.contextLength)).toBe(body)
      expect(edited.selectedCommand).toEqual(keep ? pick : undefined)
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it.each(['typed', 'removed', 'second pick'])('does not create a command selection for a %s slash line', async scenario => {
      renderPhoneCommands()
      act(() => useWorkspaceChatContextStore.getState().addReference(phoneId, reviewComment))
      if (scenario === 'removed') {
        setComposerText('检查')
        await pickPhoneCommand('Workflows', 'audit')
        setComposerText('检查')
      }
      setComposerText('/audit 检查')
      if (scenario === 'second pick') await pickPhoneCommand('Agents', 'debugger')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      const frames = mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
      expect(frames).toHaveLength(1)
      expect(frames[0]![1].selectedCommand).toBeUndefined()
      expect(frames[0]![1].content).toContain('Referenced workspace context:')
    })

    it('keeps phone slash completion in place and a second tool behind the existing command', async () => {
      renderPhoneCommands()
      setComposerText('检查 /au后续', '检查 /au'.length)
      await pickPhoneCommand('Workflows', 'audit')
      expect(getComposerText()).toBe('检查 /audit 后续')
      setComposerText('/agent debugger 检查代码')
      await pickPhoneCommand('Workflows', 'audit')
      expect(getComposerText()).toBe('/agent debugger 检查代码 /audit ')
      expect(mocks.wsSend).not.toHaveBeenCalled()
      expect(mocks.create).not.toHaveBeenCalled()
    })

    it('opens workflow saving for the current phone project from composer tools', async () => {
      const workspace = connectStandardSession()
      workspace.projectRoot = '/repo'
      vi.spyOn(workflowsApi, 'list').mockResolvedValue({ workflows: [] })
      viewportMocks.isMobile = true
      render(<ChatInput sessionId={phoneId} />)
      setComposerText('keep this draft')
      fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
      fireEvent.click(await screen.findByText(t('chat.capabilities.workflows')))
      fireEvent.click(await screen.findByText(t('chat.capabilities.saveWorkflow')))
      expect(await screen.findByText(t('slash.saveWorkflow.noCompletedRun'))).toBeVisible()
      expect(getComposerText()).toBe('keep this draft')
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it.each(['mcp', 'save-workflow'])('keeps /%s in a retained phone editor when a different tab is active', async command => {
      connectStandardSession()
      render(<ChatInput sessionId={sessionId} />)
      const text = '/' + command
      setComposerText(text)
      expect(screen.queryByRole('option', { name: text })).toBeNull()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(getComposerText()).toBe(text)
      expect(useUIStore.getState().toasts.at(-1)?.message).toBe(t('slash.inspector.error.noActiveSession'))
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it.each(['mcp', 'save-workflow'])('rechecks phone connectivity before opening /%s', async command => {
      const workspace = connectStandardSession()
      render(<ChatInput sessionId={phoneId} />)
      const text = '/' + command
      setComposerText(text)
      workspace.connected = false
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(getComposerText()).toBe(text)
      expect(useUIStore.getState().toasts.at(-1)?.message).toBe(t('settings.runtime.antigravity.unavailable'))
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it('keeps a handed-off retry on its tab when a new project takes the phone draft slot', () => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      workspace.saveNewDraft({ input: 'Review', workDir: '/repo', team: true, attachments: [] }, '/repo', sessionId)
      const view = render(<ChatInput compact sessionId={sessionId} />)
      expect(screen.getByTestId('agent-team-chip')).toBeVisible()
      const newer = { input: 'Later', workDir: '/next', team: false, attachments: [] }
      workspace.saveNewDraft(newer, '/next')
      view.rerender(<ChatInput compact sessionId="other" />)
      expect(screen.queryByTestId('agent-team-chip')).toBeNull()
      view.rerender(<ChatInput compact sessionId={sessionId} />)
      expect(getComposerText()).toBe('Review')
      expect(screen.getByTestId('agent-team-chip')).toBeVisible()
      vi.mocked(wsManager.isSynchronized).mockReturnValueOnce(false)
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).not.toHaveBeenCalled()
      expect(getComposerText()).toBe('Review')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, {
        type: 'user_message', content: withAgentTeamRequest('Review'), attachments: [],
      })
      expect(workspace.newDraft).toBe(newer)
      expect(workspace.getSessionDraft(sessionId)).toBeUndefined()
      return finishComposerLoads()
    })

    it('keeps the visible phone draft recoverable without requiring a tab switch or unmount', async () => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      workspace.saveSessionDraft(sessionId, { input: 'recovered', mentions: [], attachments: [] })
      render(<ChatInput sessionId={sessionId} />)
      expect(getComposerText()).toBe('recovered')
      setComposerText('keep this')
      expect(workspace.getSessionDraft(sessionId)?.input).toBe('keep this')
      expect(workspace.getSessionDraft('unrelated')).toBeUndefined()
      setComposerText('')
      expect(workspace.getSessionDraft(sessionId)).toBeUndefined()
      expect(mocks.wsSend).not.toHaveBeenCalled()
      await finishComposerLoads()
    })

    it.each([
      { input: '/memory', local: true, tab: 'memory' },
      { input: '/plugin', local: false, tab: 'plugins' },
      { input: '/plugins', local: true, tab: 'plugins' },
      { input: '/skills', local: true, tab: 'skills' },
    ])('opens the reachable $tab tab from $input without sending', ({ input, local, tab }) => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      if (local) workspace.projectRoot = '/repo'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      useUIStore.setState({ pendingSettingsTab: null })
      render(<ChatInput sessionId={sessionId} />)
      setComposerText(input)
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      expect(useUIStore.getState().pendingSettingsTab).toBe(tab)
      expect(useTabStore.getState().activeTabId).toBe('__settings__')
      expect(mocks.wsSend).not.toHaveBeenCalled()
      return finishComposerLoads()
    })

    it.each([
      { input: '/memory', local: false },
      { input: '/doctor', local: false },
      { input: '/BTW keep this question', local: false },
      { input: '/save-workflow', local: true },
    ])('keeps $input in the session draft without opening a desktop action or sending', ({ input, local }) => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      if (local) workspace.projectRoot = '/repo'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      useUIStore.setState({ toasts: [], pendingSettingsTab: null })
      useSettingsStore.setState({ chatSendBehavior: 'enter' })
      const view = render(<ChatInput sessionId={sessionId} />)
      setComposerText(input)
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(getComposerText()).toBe(input)
      expect(useUIStore.getState().toasts.at(-1)?.type).toBe('info')
      expect(useUIStore.getState().pendingSettingsTab).toBeNull()
      expect(useTabStore.getState().activeTabId).toBe(sessionId)
      expect(mocks.sideOpen).not.toHaveBeenCalled()
      expect(mocks.wsSend).not.toHaveBeenCalled()
      expect(useChatStore.getState().sessions[sessionId]?.queuedUserMessages ?? []).toEqual([])
      view.unmount()
      expect(useChatStore.getState().sessions[sessionId]?.composerDraft?.input).toBe(input)
    })

    it('offers inspection commands and opens status in an existing phone session', async () => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      workspace.projectRoot = '/repo'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      const getInspection = vi.fn().mockResolvedValue({
        active: true, status: { sessionId, workDir: '/repo', permissionMode: 'default', model: 'Phone model' },
      })
      const api = { ...sessions.sessionsApi, getInspection }
      vi.spyOn(sessions, 'sessionsApi', 'get').mockReturnValue(api)
      render(<ChatInput />)
      for (const name of ['/cost', '/context', '/status']) {
        setComposerText(name)
        expect(await screen.findByRole('option', { name })).toBeVisible()
      }
      fireEvent.click(screen.getByRole('option', { name: '/status' }))
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      expect(await screen.findByText('Phone model')).toBeVisible()
      expect(getInspection.mock.calls.filter(([, options]) => options.statusOnly)).toHaveLength(1)
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it('filters the paired command menu and keeps model selection and namespaced skills', async () => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.remote = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      useSettingsStore.setState({ chatSendBehavior: 'enter' })
      useChatStore.setState(state => ({ sessions: { [sessionId]: {
        ...state.sessions[sessionId]!,
        slashCommands: [
          { name: 'plugins', description: 'Desktop settings' },
          { name: 'plugin:check', description: 'Inspect a document', kind: 'skill', source: 'plugin' },
        ],
      } } }))
      render(<ChatInput />)
      setComposerText('/model')
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      expect(await screen.findByTestId('model-selector-dropdown')).toBeVisible()
      setComposerText('/plug')
      expect(await screen.findByRole('option', { name: 'plugin:check' })).toBeVisible()
      expect(screen.queryAllByRole('option', { name: /^\/plugins?$/ }).length).toBeGreaterThan(0)
      fireEvent.click(screen.getByRole('option', { name: 'plugin:check' }))
      expect(getComposerText().trim()).toBe('/plugin:check')
      expect(mocks.wsSend).not.toHaveBeenCalled()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, {
        type: 'user_message', content: '/plugin:check', attachments: [],
      })
    })
  })

  describe('lean slash commands', () => {
    const leanUnavailable = 'This command is unavailable in lean mode. Start a standard chat to use it.'
    // `.claude/commands/foo.md` as the server lists it for a lean session: a
    // sourceless command that already passed the lean runtime rule.
    const legacyCommand = { name: 'foo', description: 'Project legacy command', argumentHint: '<topic>', kind: 'command' as const }
    const pressEnter = () => act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
    const openLeanSession = (slashCommands: SlashCommandOption[]) => {
      useUIStore.setState({ toasts: [] })
      useSessionStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, agentProfile: 'lean' as const })) }))
      useChatStore.setState({ sessions: { [sessionId]: { ...useChatStore.getState().sessions[sessionId]!, slashCommands } } })
    }

    it('offers and sends a legacy custom command the lean session list includes', async () => {
      openLeanSession([legacyCommand])
      // The lean mention list carries the same file as a skill identity.
      mocks.listReferences.mockResolvedValue({ plugins: [], skills: [{ kind: 'skill', id: 'foo', name: 'foo', displayName: 'foo', description: 'Project legacy command', source: 'projectSettings', modelText: 'Use the Skill tool with skill: "foo" for this request.' }] })
      render(<ChatInput compact />)
      setComposerText('/fo', 3)
      expect(await screen.findByRole('option', { name: '/foo' })).toBeInTheDocument()
      setComposerText('/foo bar', 8)
      await pressEnter()
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, { type: 'user_message', content: '/foo bar', attachments: [] })
      expect(useUIStore.getState().toasts.map(toast => toast.message)).not.toContain(leanUnavailable)
    })

    it.each(['/agent debug this', '/plan', '/team build it', '/workflow run', '/btw why'])('keeps rejecting %s next to a listed custom command', async (text) => {
      openLeanSession([legacyCommand])
      render(<ChatInput compact />)
      setComposerText(text, text.length)
      await pressEnter()
      expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
      expect(mocks.sideOpen).not.toHaveBeenCalled()
      expect(getComposerText()).toBe(text)
      expect(useUIStore.getState().toasts.at(-1)?.message).toBe(leanUnavailable)
    })

    it.each([
      ['a listed command of that name', '/btw why', [legacyCommand, { name: 'btw', description: 'Project note command', kind: 'command' as const }]],
      ['uppercase input', '/BTW why', [legacyCommand]],
    ])('keeps /btw unavailable with %s', async (_case, text, slashCommands) => {
      // The desktop turns /btw into a side chat before any runtime sees it, and
      // lean offers no side chat — so no list entry can make it available.
      openLeanSession(slashCommands)
      render(<ChatInput compact />)
      setComposerText(text, text.length)
      await pressEnter()
      expect(mocks.sideOpen).not.toHaveBeenCalled()
      expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
      expect(useUIStore.getState().toasts.at(-1)?.message).toBe(leanUnavailable)
    })

    it('runs a listed command that shares a desktop built-in name, as the runtime would', async () => {
      // A project `review.md` shadows the built-in /review in the CLI loader, and
      // the server listed it for this lean session.
      openLeanSession([{ name: 'review', description: 'Project review command', kind: 'command' }])
      render(<ChatInput compact />)
      setComposerText('/review src', 11)
      await pressEnter()
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, { type: 'user_message', content: '/review src', attachments: [] })
    })

    it('keeps lean built-ins and leaves unlisted names to the runtime while the session list is unavailable', async () => {
      // Empty while the request is in flight, and after it failed.
      openLeanSession([])
      render(<ChatInput compact />)
      setComposerText('/co', 3)
      expect(await screen.findByRole('option', { name: '/compact' })).toBeInTheDocument()
      expect(screen.getByRole('option', { name: '/context' })).toBeInTheDocument()
      expect(screen.queryByRole('option', { name: '/config' })).not.toBeInTheDocument()
      setComposerText('/foo bar', 8)
      await pressEnter()
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, { type: 'user_message', content: '/foo bar', attachments: [] })
      expect(useUIStore.getState().toasts.map(toast => toast.message)).not.toContain(leanUnavailable)
    })
  })

  describe('/btw handoff', () => {
    const child = 'side-question'
    const enter = () => fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    const frames = () => mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
    const question = '/btw Is it safe?'

    function deferConnection() {
      let change!: Parameters<typeof wsManager.onConnectionState>[1]
      vi.mocked(wsManager.onConnectionState).mockImplementationOnce((_id, notify) => {
        change = notify
        notify('connecting')
        return () => {}
      })
      vi.mocked(wsManager.isConnected).mockImplementation(id => useChatStore.getState().sessions[id]?.connectionState === 'connected')
      return (state: 'connected' | 'reconnecting') => change(state)
    }

    function deferFailure() {
      let fail!: () => void
      vi.mocked(sideChatsApi.create).mockReturnValueOnce(new Promise((_, reject) => {
        fail = () => reject(new Error('offline'))
      }))
      return fail
    }

    beforeEach(async () => {
      const { openSideChat } = await vi.importActual<typeof import('@/lib/workspace/openSideChat')>('@/lib/workspace/openSideChat')
      mocks.sideOpen.mockImplementation(openSideChat)
      vi.spyOn(sideChatsApi, 'bindCleanup').mockReturnValue(async () => {})
      vi.spyOn(sideChatsApi, 'discard').mockResolvedValue({})
      vi.spyOn(sideChatsApi, 'create').mockResolvedValue({
        sessionId: child, parentSessionId: sessionId, workDir: '/repo', title: 'Side chat', ephemeral: true, engine: 'antigravity',
      })
      vi.spyOn(workspaceOpen, 'sideChat').mockReturnValue('side-tab')
    })

    afterEach(async () => {
      await act(async () => endConnection())
      vi.mocked(wsManager.isConnected).mockReturnValue(true)
    })

    it.each(['create', 'full', 'throw'] as const)('returns the original command on %s failure before sending', async failure => {
      if (failure === 'create') vi.mocked(sideChatsApi.create).mockRejectedValueOnce(new Error('offline'))
      if (failure === 'full') vi.mocked(workspaceOpen.sideChat).mockReturnValueOnce(null)
      if (failure === 'throw') vi.mocked(workspaceOpen.sideChat).mockImplementationOnce(() => { throw new Error('cannot open') })
      if (failure !== 'create') vi.mocked(wsManager.onConnectionState).mockImplementationOnce((_id, notify) => {
        notify('connected')
        return () => {}
      })
      render(<ChatInput compact />)
      setComposerText(question)
      await act(async () => { enter() })
      expect(frames()).toEqual([])
      expect(getComposerText()).toBe(question)
      expect(useSideChatStore.getState().entries[child]).toBeUndefined()
      expect(sideChatsApi.discard).toHaveBeenCalledTimes(failure === 'create' ? 0 : 1)
    })

    it('keeps a failed /btw recoverable beside a newer draft without sending either', async () => {
      const fail = deferFailure()
      render(<ChatInput compact />)
      setComposerText(question)
      enter()
      setComposerText('new draft')
      await act(async () => fail())
      expect(getComposerText()).toBe('new draft')
      expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled()
      setComposerText('')
      const restore = screen.getByRole('button', { name: 'Restore' })
      restore.focus()
      expect(restore).toHaveFocus()
      expect(restore).toHaveAccessibleDescription('Not delivered')
      expect(restore).toHaveAttribute('aria-describedby', screen.getByRole('alert').id)
      fireEvent.click(restore)
      expect(getComposerText()).toBe(question)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(restore).not.toBeInTheDocument()
      expect(frames()).toEqual([])
      expect(mocks.appendPrompt).not.toHaveBeenCalled()
    })

    it('keeps an opening failure scoped to the source even when a different session is now active', async () => {
      const fail = deferFailure()
      const view = render(<ChatInput sessionId={sessionId} compact />)
      setComposerText(question)
      enter()
      view.rerender(<ChatInput sessionId="other" compact />)
      setComposerText('other draft')
      await act(async () => fail())
      expect(getComposerText()).toBe('other draft')
      expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
      await act(async () => view.rerender(<ChatInput sessionId={sessionId} compact />))
      expect(screen.getByRole('button', { name: 'Restore' })).toHaveAccessibleDescription('Not delivered')
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
      expect(getComposerText()).toBe(question)
      expect(frames()).toEqual([])
    })

    it.each(['cli', 'antigravity'] as const)('delivers a cold %s question once on its first connection, keeping the next draft', async engine => {
      if (engine === 'cli') vi.mocked(sideChatsApi.create).mockResolvedValueOnce({
        sessionId: child, parentSessionId: sessionId, workDir: '/repo', title: 'Child', ephemeral: true,
      })
      const connection = deferConnection()
      render(<ChatInput compact />)
      setComposerText(question)
      await act(async () => { enter() })
      expect(frames()).toEqual([])
      expect(useChatStore.getState().sessions[child]?.queuedUserMessages?.map(row => row.content)).toEqual(['Is it safe?'])
      setComposerText('new draft')
      act(() => connection('connected'))
      expect(frames()).toEqual([[child, expect.objectContaining({ content: 'Is it safe?' })]])
      expect(useChatStore.getState().sessions[child]?.queuedUserMessages).toEqual([])
      expect(getComposerText()).toBe('new draft')
    })

    it('releases the unshown session when the initial socket cannot be constructed', async () => {
      vi.mocked(wsManager.connect).mockImplementationOnce(() => { throw new Error('connect failed') })
      render(<ChatInput compact />)
      setComposerText(question)
      await act(async () => { enter() })
      expect(getComposerText()).toBe(question)
      expect(workspaceOpen.sideChat).not.toHaveBeenCalled()
      expect(sideChatsApi.discard).toHaveBeenCalledExactlyOnceWith(sessionId, child)
      expect(useSideChatStore.getState().entries[child]).toBeUndefined()
      expect(frames()).toEqual([])
    })

    it('withdraws a pending first send as soon as the tab closes, even if discard fails', async () => {
      const connection = deferConnection()
      vi.mocked(sideChatsApi.discard).mockRejectedValueOnce(new Error('offline'))
      render(<ChatInput compact />)
      setComposerText(question)
      await act(async () => { enter() })
      await act(async () => {
        await expect(useSideChatStore.getState().close(child)).rejects.toThrow('offline')
        connection('connected')
      })
      expect(frames()).toEqual([])
      expect(useChatStore.getState().sessions[child]?.queuedUserMessages).toMatchObject([{ content: 'Is it safe?', paused: true }])
    })

    it('withdraws the first send when the user edits the waiting row and requires an explicit send', async () => {
      const connection = deferConnection()
      const view = render(<ChatInput sessionId={sessionId} compact />)
      setComposerText(question)
      await act(async () => { enter() })
      await act(async () => view.rerender(<ChatInput sessionId={child} compact />))
      const row = within(screen.getByTestId('pending-user-message'))
      fireEvent.click(row.getByRole('button', { name: 'Edit queued message' }))
      setComposerText('revised')
      fireEvent.click(row.getByRole('button', { name: 'Save' }))
      act(() => connection('connected'))
      expect(frames()).toEqual([])
      fireEvent.click(row.getByRole('button', { name: 'Send' }))
      expect(frames()).toEqual([[child, expect.objectContaining({ content: 'revised' })]])
    })

    it('keeps both concurrent questions when the write fails and leaves a newer parent draft alone', async () => {
      const connection = deferConnection()
      const view = render(<ChatInput sessionId={sessionId} compact />)
      setComposerText(question)
      enter()
      setComposerText('/btw second')
      enter()
      setComposerText('third')
      mocks.wsSend.mockImplementationOnce(() => { throw new Error('socket closed') })
      await act(async () => { await Promise.resolve() })
      act(() => connection('connected'))
      expect(sideChatsApi.create).toHaveBeenCalledOnce()
      expect(getComposerText()).toBe('third')
      expect(frames()).toEqual([[child, expect.objectContaining({ content: 'Is it safe?' })]])
      expect(useChatStore.getState().sessions[child]?.messages).toEqual([])
      await act(async () => view.rerender(<ChatInput sessionId={child} compact />))
      const rows = screen.getAllByTestId('pending-user-message')
      expect(rows).toHaveLength(2)
      expect(rows[0]).toHaveTextContent('Is it safe?')
      expect(rows[1]).toHaveTextContent('second')
      fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Send' }))
      expect(frames()).toHaveLength(2)
      expect(screen.getByTestId('pending-user-message')).toHaveTextContent('second')
    })

    it('leaves an interrupted cold question for manual send even after a later completion', async () => {
      const connection = deferConnection()
      const view = render(<ChatInput sessionId={sessionId} compact />)
      setComposerText(question)
      await act(async () => { enter() })
      act(() => {
        connection('reconnecting')
        connection('connected')
        const chat = useChatStore.getState()
        chat.handleServerMessage(child, { type: 'session_state', turnState: 'running' })
        chat.handleServerMessage(child, { type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } })
      })
      await act(async () => view.rerender(<ChatInput sessionId={child} compact />))
      expect(frames()).toEqual([])
      const pending = screen.getByTestId('pending-user-message')
      expect(pending).toHaveTextContent('Is it safe?')
      fireEvent.click(within(pending).getByRole('button', { name: 'Send' }))
      expect(frames()).toEqual([[child, expect.objectContaining({ content: 'Is it safe?' })]])
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
    })
  })

  it.each(['idle', 'streaming'] as const)('routes /btw immediately while %s without main send or queue', async (chatState) => {
    const initial = useChatStore.getState().sessions[sessionId]!
    useChatStore.setState({ sessions: { [sessionId]: { ...initial, chatState } } })
    const before = useChatStore.getState().sessions[sessionId]?.messages
    render(<ChatInput compact />)
    setComposerText('/btw Why this change?', 21)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    await waitFor(() => expect(mocks.sideOpen).toHaveBeenCalledTimes(1))
    expect(mocks.sideOpen).toHaveBeenCalledWith(sessionId, { question: 'Why this change?', submit: true })
    expect(useChatStore.getState().sessions[sessionId]?.queuedUserMessages ?? []).toEqual([])
    expect(useChatStore.getState().sessions[sessionId]?.messages).toEqual(before)
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
    expect(getComposerText()).toBe('')
  })

  it('navigates local prompts first, merges project history and restores the unsent text', async () => {
    useChatStore.setState(state => ({ sessions: { [sessionId]: {
      ...state.sessions[sessionId]!,
      messages: [
        { id: 'u', type: 'user_text', content: 'my prompt', modelContent: 'private path', timestamp: 1 },
        { id: 't', type: 'user_text', content: 'notification', teammateFrom: 'agent', timestamp: 2 },
      ],
    } } }))
    mocks.promptHistory.mockResolvedValueOnce({ entries: [
      { display: 'my prompt', sessionId, timestamp: 5 },
      { display: 'project', sessionId: 'other', timestamp: 4 },
    ] })
    render(<ChatInput />)
    setComposerText('unsent')
    const key = (key: string) => fireEvent.keyDown(getComposerElement(), { key })
    key('ArrowUp')
    expect(getComposerText()).toBe('my prompt')
    expect(mocks.promptHistory).not.toHaveBeenCalled()
    key('ArrowUp')
    await waitFor(() => expect(getComposerText()).toBe('project'))
    key('ArrowDown')
    expect(getComposerText()).toBe('my prompt')
    key('ArrowDown')
    expect(getComposerText()).toBe('unsent')
    key('ArrowUp')
    setComposerText('edited')
    key('ArrowDown')
    expect(getComposerText()).toBe('edited')
  })

  it('aborts old history on typing and keeps an edited draft after slow resolution', async () => {
    let finish!: (value: unknown) => void
    mocks.promptHistory.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    render(<ChatInput />)
    setComposerText('a\nb\nc', 2)
    fireEvent.keyDown(getComposerElement(), { key: 'ArrowUp' })
    expect(mocks.promptHistory).not.toHaveBeenCalled()
    setComposerText('live')
    fireEvent.keyDown(getComposerElement(), { key: 'ArrowUp' })
    setComposerText('edited')
    expect(mocks.promptHistory.mock.calls[0]![1].aborted).toBe(true)
    await act(async () => finish({ entries: [{ display: 'old', timestamp: 1 }] }))
    expect(getComposerText()).toBe('edited')
  })

  it('restores unsent native text only into an empty editor and shows uncertain delivery', () => {
    installElectronFileHost()
    const receive = (message: ServerMessage) => act(() => useChatStore.getState().handleServerMessage(sessionId, message))
    render(<ChatInput compact />)
    receive({ type: 'native_agent_session', state: 'active' })
    for (const next of ['', 'new draft']) {
      setComposerText('original  ')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      const messageUuid = mocks.wsSend.mock.lastCall![1].nativeMessageUuid
      receive({ type: 'native_delivery', state: 'unknown', messageUuid })
      expect(screen.getByText(t('settings.runtime.native.unknown'))).toBeVisible()
      expect(getComposerText()).toBe('')
      if (next) setComposerText(next)
      receive({ type: 'native_delivery', state: 'not_sent', messageUuid })
      expect(getComposerText()).toBe(next || 'original  ')
    }
    return finishComposerLoads()
  })

  it.each(['consumed', 'accepted', 'unknown'] as const)(
    'keeps the %s receipt and draft when native history verification fails', async state => {
      installElectronFileHost()
      useSettingsStore.setState({ locale: 'zh' })
      const chat = useChatStore.getState()
      const receive = (frame: ServerMessage) => act(() => chat.handleServerMessage(sessionId, frame))
      const messageUuid = crypto.randomUUID()
      const receipt = { type: 'native_delivery', state, messageUuid } as const
      const status = t(`settings.runtime.native.${state}`)
      const resume = () => screen.getByRole('button', { name: t('settings.runtime.native.resume') })
      const changeRuntime = vi.fn()

      function SessionRuntime() {
        const nativeAgent = useChatStore(store => store.sessions[sessionId]?.nativeAgent)
        return <CliRuntimeSelector effectiveRuntime={undefined} requestedRuntime={undefined} status={undefined}
          hasInstalledRuntime={false} onChange={changeRuntime} nativeAgent={nativeAgent}
          onOpenNativeAgent={() => chat.openNativeAgent(sessionId)} />
      }

      await act(async () => { render(<><SessionRuntime /><ChatInput compact /></>) })
      setComposerText('keep this draft')
      receive({ type: 'native_agent_session', state: 'resume', pendingMessageUuid: messageUuid })
      receive(receipt)
      expect(screen.getByText(status)).toBeVisible()
      expect(mocks.wsSend.mock.calls).toEqual([[sessionId, { type: 'get_native_delivery', messageUuid }]])

      for (const attempt of [1, 2]) {
        fireEvent.click(resume())
        expect(mocks.wsSend).toHaveBeenLastCalledWith(sessionId, { type: 'open_native_agent' })
        receive({ type: 'native_agent_session', state: 'failed', reason: 'history' })
        // A late lookup after the retry still describes the previous message.
        if (attempt === 2) receive(receipt)
        expect(chat.getSession(sessionId).nativeDelivery).toMatchObject({ state, messageUuid })
        expect(screen.getByRole('status')).toHaveTextContent(state === 'unknown' ? status : '上一条消息已接收，处理结果未确认。')
        if (state !== 'unknown') expect(screen.queryByText(status)).toBeNull()
        expect(screen.getByRole('alert')).toHaveTextContent(/原会话.*历史记录.*新建会话继续/)
        expect(resume()).toBeEnabled()
        expect(getComposerElement()).toHaveAttribute('contenteditable', 'false')
        expect(screen.getByRole('button', { name: t('common.run') })).toBeDisabled()
        fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
        expect(getComposerText()).toBe('keep this draft')
        expect(mocks.wsSend).toHaveBeenCalledTimes(1 + attempt)
      }

      fireEvent.click(resume())
      receive({ type: 'native_agent_session', state: 'active' })
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByText(status)).toBeVisible()
      expect(getComposerElement()).toHaveAttribute('contenteditable', 'true')
      expect(getComposerText()).toBe('keep this draft')
      receive({ type: 'native_delivery', state: 'cancelled', messageUuid })
      expect(screen.getByText(t('settings.runtime.native.cancelled'))).toBeVisible()
      expect(mocks.wsSend.mock.calls.map(([, frame]) => frame.type)).toEqual([
        'get_native_delivery', 'open_native_agent', 'open_native_agent', 'open_native_agent',
        ...(state === 'unknown' ? ['get_native_delivery'] : []),
      ])
      expect(changeRuntime).not.toHaveBeenCalled()
      expect(mocks.create).not.toHaveBeenCalled()
    },
  )

  it.each(['', 'new text'])('keeps the mounted editor safe during native history recovery (%s)', async next => {
    installElectronFileHost()
    const messageUuid = crypto.randomUUID()
    const receive = (frame: ServerMessage) => act(() => useChatStore.getState().handleServerMessage(sessionId, frame))
    render(<ChatInput compact />)
    receive({ type: 'native_agent_session', state: 'resume', pendingMessageUuid: messageUuid })
    expect(screen.getByText(t('settings.runtime.native.unknown'))).toBeVisible()
    expect(getComposerText()).toBe('')
    act(() => useChatStore.getState().openNativeAgent(sessionId))
    receive({ type: 'native_agent_session', state: 'active' })
    let finish!: (page: unknown) => void
    mocks.getHistoryPage.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    receive({ type: 'native_delivery', messageUuid, state: 'not_sent' })
    if (next) setComposerText(next)
    await act(async () => { finish({ messages: [{ type: 'user', id: messageUuid, content: 'saved' }] }) })
    expect(screen.getByText(t('settings.runtime.native.not_sent'))).toBeVisible()
    await waitFor(() => expect(getComposerText()).toBe(next || 'saved'))
    expect(mocks.wsSend.mock.calls.map(call => call[1].type)).toEqual(['get_native_delivery', 'open_native_agent', 'get_native_delivery'])
  })

  it('restores a late native refusal in its own tab only', () => {
    installElectronFileHost()
    const chat = useChatStore.getState()
    const { rerender } = render(<ChatInput sessionId={sessionId} compact />)
    act(() => chat.handleServerMessage(sessionId, { type: 'native_agent_session', state: 'active' }))
    setComposerText('original')
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    const messageUuid = mocks.wsSend.mock.lastCall![1].nativeMessageUuid
    rerender(<ChatInput sessionId="other" compact />)
    setComposerText('elsewhere')
    act(() => chat.handleServerMessage(sessionId, { type: 'native_delivery', state: 'not_sent', messageUuid }))
    expect(getComposerText()).toBe('elsewhere')
    rerender(<ChatInput sessionId={sessionId} compact />)
    expect(getComposerText()).toBe('original')
    return finishComposerLoads()
  })

  it('keeps the native draft through resume, blocks extra controls and sends only plain text after active', async () => {
    installElectronFileHost()
    const chat = useChatStore.getState()
    render(<ChatInput compact />)
    setComposerText('saved text', 10)
    act(() => chat.handleServerMessage(sessionId, { type: 'native_agent_session', state: 'resume' }))
    expect(getComposerElement()).toHaveAttribute('contenteditable', 'false')
    expect(getComposerText()).toBe('saved text')
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Open composer tools' })).toBeNull()
    expect(screen.queryByTestId('model-selector-shell')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Permission mode/ })).toBeNull()
    expect(screen.queryByRole('button', { name: t('chat.promptOptimize.action') })).toBeNull()
    act(() => chat.handleServerMessage(sessionId, { type: 'native_agent_session', state: 'active' }))
    const editor = getComposerElement()
    expect(editor).toHaveAttribute('contenteditable', 'true')
    const file = new File(['test'], 'file.png', { type: 'image/png' })
    fireEvent.paste(editor, { clipboardData: { files: [file], items: [], getData: () => '' } })
    expect(screen.queryByText('file.png')).toBeNull()
    setComposerText('/btw question', 13)
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(mocks.sideOpen).not.toHaveBeenCalled()
    expect(getComposerText()).toBe('/btw question')
    expect(mocks.wsSend).not.toHaveBeenCalled()
    setComposerText('hello @me', 9)
    expect(screen.queryByRole('combobox')).toBeNull()
    mocks.wsSend.mockImplementationOnce(() => { throw new Error('closed') })
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(getComposerText()).toBe('hello @me')
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenLastCalledWith(sessionId, { type: 'user_message', content: 'hello @me', nativeMessageUuid: expect.any(String) })
    expect(getComposerText()).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(screen.getByRole('button', { name: 'Stop' })).toBeDisabled()
    act(() => chat.handleServerMessage(sessionId, { type: 'status', state: 'idle' }))
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled()
    await finishComposerLoads()
  })

  it('optimizes an Antigravity draft, undoes it, and discards stale results after editing or switching hosts', async () => {
    act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'antigravity_session', state: 'active' }))
    render(<ChatInput />)
    const optimize = () => fireEvent.click(screen.getByRole('button', { name: t('chat.promptOptimize.action') }))
    setComposerText('first')
    mocks.optimizeDraft.mockResolvedValueOnce({ text: 'better' })
    optimize()
    await waitFor(() => expect(getComposerText()).toBe('better'))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(getComposerText()).toBe('first')
    for (const reason of ['edit', 'cancel', 'host']) {
      let finish!: (value: unknown) => void
      mocks.optimizeDraft.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      optimize()
      const signal = mocks.optimizeDraft.mock.calls.at(-1)![2]
      if (reason === 'edit') setComposerText('second')
      else if (reason === 'cancel') fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      else act(() => endConnection())
      expect(signal.aborted).toBe(true)
      await act(async () => finish({ text: 'stale' }))
      expect(getComposerText()).toBe('second')
    }
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
  })

  it('keeps context on the bound-engine sheet without dead model or permission actions', () => {
    viewportMocks.isMobile = true
    act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'antigravity_session', state: 'active' }))
    render(<ChatInput />)
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    const sheet = within(screen.getByTestId('mobile-composer-sheet'))
    expect(sheet.getByRole('button', { name: /^Context/ })).toBeInTheDocument()
    expect(sheet.queryByRole('button', { name: /Execution Permissions|^Model/ })).toBeNull()
    return finishComposerLoads()
  })

  it('uses the active ACP skill catalog and preserves a withdrawn command as a draft', async () => {
    const modelText = 'Use the Skill tool with skill: "check" for this request.'
    mocks.listReferences.mockResolvedValue({ plugins: [], skills: [{
      kind: 'skill', id: 'check', name: 'check', displayName: 'check', source: 'projectSettings', description: 'Check', modelText,
    }] })
    const bind = (localSkills: boolean) => act(() => useChatStore.getState().handleServerMessage(sessionId, {
      type: 'antigravity_session', state: 'active', localSkills,
    }))
    bind(false)
    render(<ChatInput />)
    expect(mocks.listReferences).not.toHaveBeenCalled()
    bind(true)
    await waitFor(() => expect(mocks.listReferences).toHaveBeenCalledWith(expect.anything(), undefined, undefined, 'antigravity'))
    setComposerText('/check file')
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message', content: modelText + ' file' })))
    bind(false)
    setComposerText('/check again')
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(getComposerText()).toBe('/check again')
  })

  it('keeps the local side conversation command on an active Antigravity session', async () => {
    act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'antigravity_session', state: 'active' }))
    render(<ChatInput />)
    setComposerText('/btw Why this change?', 21)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    await waitFor(() => expect(mocks.sideOpen).toHaveBeenCalledWith(sessionId, { question: 'Why this change?', submit: true }))
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
  })

  it('leaves /btw out of the slash menu until the session has a conversation to fork', async () => {
    useSessionStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, messageCount: 0 })) }))
    useChatStore.setState(state => ({ sessions: { [sessionId]: { ...state.sessions[sessionId]!, messages: [] } } }))
    render(<ChatInput />)
    const btwOptions = () => screen.queryAllByRole('option').filter(option => option.textContent?.startsWith('/btw'))
    setComposerText('/bt', 3)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
    expect(btwOptions()).toEqual([])

    act(() => useChatStore.setState(state => ({ sessions: { [sessionId]: { ...state.sessions[sessionId]!, messages: [{ id: 'first', type: 'user_text', content: 'hi', timestamp: 1 }] } } })))
    setComposerText('', 0)
    setComposerText('/bt', 3)
    await waitFor(() => expect(btwOptions()).toHaveLength(1))
  })

  it('opens an empty full side chat with /btw without sending a main message', async () => {
    render(<ChatInput compact />)
    setComposerText('/btw', 4)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    await waitFor(() => expect(mocks.sideOpen).toHaveBeenCalledWith(sessionId, { question: undefined, submit: true }))
    expect(useChatStore.getState().sessions[sessionId]?.queuedUserMessages ?? []).toEqual([])
  })

  it.each(['mobile', 'local', 'paired'])('queues the next message by touch without interrupting a running turn on %s', async host => {
    viewportMocks.isMobile = host === 'mobile'
    const workspace = viewportMocks.isMobile ? null : new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (workspace) {
      // A tablet can have a wide viewport and a fine pointer.
      stubComposerColumnWidth(1024)
      workspace.connected = true
      if (host === 'local') workspace.projectRoot = '/repo'
      else workspace.remote = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    }
    const { chatSendBehavior } = useSettingsStore.getState()
    onTestFinished(() => useSettingsStore.setState({ chatSendBehavior }))
    useSettingsStore.setState({ chatSendBehavior: 'modifierEnter' })
    render(<ChatInput sessionId={sessionId} />)
    expect(screen.getByRole('button', { name: 'Run' })).toHaveClass('h-11', 'w-11')
    await act(async () => {
      useChatStore.setState(state => ({ sessions: { [sessionId]: {
        ...state.sessions[sessionId]!, chatState: 'streaming',
      } } }))
    })
    const stop = screen.getByRole('button', { name: 'Stop' })
    expect(stop).toHaveClass('h-11', 'w-11')
    expect(screen.queryByRole('button', { name: 'Queue message' })).toBeNull()
    setComposerText('next task')
    const queue = screen.getByRole('button', { name: 'Queue message' })
    expect(queue).toHaveClass('h-11', 'w-11')
    expect(queue).toHaveAttribute('title', t('chat.queueMessage'))
    expect(stop).toBeEnabled()
    fireEvent.click(queue)
    if (workspace) expect(workspace.getQueue(sessionId)?.map(item => item.content)).toEqual(['next task'])
    expect(screen.getByTestId('pending-user-message')).toHaveTextContent('next task')
    expect(getComposerText()).toBe('')
    expect(screen.queryByRole('button', { name: 'Queue message' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('keeps a pending account prompt editable and disables duplicate sends until confirmation', async () => {
    const column = stubComposerColumnWidth(680)
    const message = { id: 'held', content: 'draft', displayContent: 'draft', createdAt: 1, paused: true }
    useChatStore.setState(state => ({ sessions: { [sessionId]: {
      ...state.sessions[sessionId]!, queuedUserMessages: [message],
      awaitingRuntime: {
        selection: { providerId: 'account', modelId: 'model' }, message,
        owner: new AbortController().signal, requestId: 'select',
      },
    } } }))
    await act(async () => { render(<ChatInput />) })
    const entry = screen.getByTestId('pending-user-message')
    const row = within(entry)
    expect(row.getByRole('button', { name: t('common.send') })).toBeDisabled()
    expect(row.getByRole('button', { name: t('chat.pendingMessageEdit') })).toBeEnabled()
    expect(row.getByRole('button', { name: t('chat.pendingMessageDelete') })).toBeEnabled()
    column.resizeTo(320)
    expect(entry).toHaveClass('grid', 'min-w-0')
    expect(row.getByRole('button', { name: t('common.send') })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Model' })).toBeEnabled()
    fireEvent.click(row.getByRole('button', { name: t('chat.pendingMessageEdit') }))
    expect(row.getByRole('button', { name: 'Save' })).toBeEnabled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('runs local commands by touch alongside Stop without queueing them', async () => {
    viewportMocks.isMobile = true
    useChatStore.setState(state => ({ sessions: { [sessionId]: {
      ...state.sessions[sessionId]!, chatState: 'streaming',
    } } }))
    render(<ChatInput compact />)
    setComposerText('/save-workflow')
    expect(screen.queryByRole('button', { name: 'Queue message' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    expect(await screen.findByText(t('slash.saveWorkflow.noCompletedRun'))).toBeVisible()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
    expect(screen.queryByTestId('pending-user-message')).toBeNull()
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('keeps a returned first turn out of the touch queue during another turn', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    workspace.saveSessionDraft(sessionId, { input: 'retry me', attachments: [], retryFirstSend: true })
    useChatStore.setState(state => ({ sessions: { [sessionId]: {
      ...state.sessions[sessionId]!, chatState: 'streaming',
    } } }))
    await act(async () => { render(<ChatInput compact />) })
    expect(getComposerText()).toBe('retry me')
    expect(screen.queryByRole('button', { name: 'Queue message' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('queues prompts submitted while a turn is running until the user guides them', async () => {
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'assistant-stream', type: 'assistant_text', content: 'working', timestamp: 1 }],
          chatState: 'streaming',
          connectionState: 'connected',
          streamingText: 'still answering',
          streamingToolInput: '',
          activeToolUseId: null,
          activeToolName: null,
          activeThinkingId: null,
          pendingPermission: null,
          pendingComputerUsePermission: null,
          tokenUsage: { input_tokens: 0, output_tokens: 0 },
          streamingResponseChars: 0,
          elapsedSeconds: 12,
          statusVerb: '',
          slashCommands: [],
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })

    render(<ChatInput compact />)

    setComposerText('please adjust the current direction', 35)
    expect(screen.queryByRole('button', { name: 'Queue message' })).toBeNull()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({
      type: 'user_message',
    }))
    expect(getComposerText()).toBe('')
    expect(screen.getByTestId('pending-user-message')).toHaveTextContent('please adjust the current direction')

    fireEvent.click(screen.getByRole('button', { name: /Guide now/i }))

    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: 'please adjust the current direction',
      attachments: [],
    })
    expect(screen.queryByTestId('pending-user-message')).not.toBeInTheDocument()
    expect(useChatStore.getState().sessions[sessionId]?.messages).toMatchObject([
      { type: 'assistant_text', content: 'workingstill answering' },
      { type: 'user_text', content: 'please adjust the current direction' },
    ])

    act(() => {
      useChatStore.getState().handleServerMessage(sessionId, {
        type: 'tool_result',
        toolUseId: 'tool-1',
        content: 'tool finished',
        isError: false,
      })
      useChatStore.getState().handleServerMessage(sessionId, {
        type: 'user_message_replay',
        content: 'please adjust the current direction',
      })
    })

    const guidedMessages = useChatStore.getState().sessions[sessionId]?.messages
      .filter((message) => message.type === 'user_text' && message.content === 'please adjust the current direction')
    expect(guidedMessages).toHaveLength(1)
    await finishComposerLoads()
  })

  describe('while a question is waiting for an answer', () => {
    /**
     * The model is blocked inside the AskUserQuestion tool call, so nothing typed
     * here can reach it until the question resolves. Letting the composer take a
     * message anyway reads as "I already replied" and is how questions get
     * abandoned — the card is the only way forward.
     */
    const setQuestionPending = (pending: boolean) => {
      act(() => {
        useChatStore.setState((state) => ({
          sessions: {
            ...state.sessions,
            [sessionId]: {
              ...state.sessions[sessionId]!,
              chatState: pending ? 'permission_pending' : 'idle',
              pendingPermission: pending
                ? {
                    requestId: 'ask-1',
                    toolName: 'AskUserQuestion',
                    toolUseId: 'question-1',
                    input: {},
                  }
                : null,
            },
          },
        }))
      })
    }

    // The assertion is made without dispatching any transaction: `editable` is
    // only re-read when ProseMirror updates the view, so a disabled flip with no
    // document change used to leave the editor typing-editable.
    it('locks the composer and explains why', () => {
      setQuestionPending(true)

      render(<ChatInput compact />)

      expect(getComposerElement()).toHaveAttribute('contenteditable', 'false')
      expect(getComposerElement()).toHaveAttribute(
        'data-placeholder',
        'Answer the question above first.',
      )
      return finishComposerLoads()
    })

    it('drops a submit instead of queueing it behind the question', () => {
      setQuestionPending(true)

      render(<ChatInput compact />)

      setComposerText('never mind, do it the other way', 32)
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

      expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({
        type: 'user_message',
      }))
      expect(useChatStore.getState().sessions[sessionId]?.queuedUserMessages ?? []).toEqual([])
      expect(screen.queryByTestId('pending-user-message')).not.toBeInTheDocument()
      return finishComposerLoads()
    })

    it('blocks "Guide now" until the question is gone', () => {
      setQuestionPending(true)
      useChatStore.getState().queueUserMessage(sessionId, {
        content: 'queued while the question was up',
        displayContent: 'queued while the question was up',
      })

      render(<ChatInput compact />)

      expect(screen.getByRole('button', { name: /Guide now/i })).toHaveProperty('disabled', true)

      setQuestionPending(false)

      expect(screen.getByRole('button', { name: /Guide now/i })).toHaveProperty('disabled', false)
      return finishComposerLoads()
    })

    it('unlocks once the question is answered or stopped', () => {
      stubComposerColumnWidth(640)
      setQuestionPending(true)

      render(<ChatInput compact />)

      expect(getComposerElement()).toHaveAttribute('contenteditable', 'false')

      setQuestionPending(false)

      expect(getComposerElement()).toHaveAttribute('contenteditable', 'true')
      expect(getComposerElement()).toHaveAttribute(
        'data-placeholder',
        'Ask EchoFlow AgentMates to edit, debug or explain...',
      )
      return finishComposerLoads()
    })
  })

  describe('composer expertise', () => {
    const general: ExpertiseSelection = { version: 1, ids: [] }
    const research: ExpertiseSelection = { version: 1, ids: ['research'] }
    const combined: ExpertiseSelection = { version: 1, ids: ['research', 'coding'] }
    beforeEach(() => {
      useExpertiseStore.setState({
        status: 'ready',
        preferences: { defaults: ['writing'], projects: {}, presets: [], revision: 0 },
      })
      mocks.getExpertise.mockReset().mockResolvedValue({ expertise: research })
      mocks.updateExpertise.mockReset().mockImplementation(async (_, expertise) => ({ expertise }))
    })
    afterEach(() => {
      localStorage.removeItem(AGENT_TEAMS_NOTICE_STORAGE_KEY)
      act(() => {
        useExpertiseStore.setState(useExpertiseStore.getInitialState(), true)
        useSessionCliRuntimeStore.setState(useSessionCliRuntimeStore.getInitialState(), true)
      })
    })

    it('uses the restored session instead of new-chat defaults and snapshots a queued message across a change', async () => {
      const session = useChatStore.getState().sessions[sessionId]!
      useChatStore.setState({ sessions: { [sessionId]: { ...session, chatState: 'streaming' } } })
      render(<ChatInput compact />)
      const trigger = await screen.findByRole('button', { name: 'Expertise: Research' })
      expect(mocks.getExpertise).toHaveBeenCalledWith(sessionId)
      fireEvent.click(trigger)
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Coding' }))
      await waitFor(() => expect(mocks.updateExpertise).toHaveBeenCalledWith(sessionId, combined, research))
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      setComposerText('replicate figure 4')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(screen.getByTestId('pending-user-message')).toHaveTextContent('Coding')
      expect(useChatStore.getState().sessions[sessionId]?.queuedUserMessages).toMatchObject([{ expertise: combined }])
      fireEvent.click(trigger)
      fireEvent.click(await screen.findByRole('button', { name: 'Reset to general' }))
      await waitFor(() => expect(mocks.updateExpertise).toHaveBeenCalledWith(sessionId, general, combined))
      act(() => useChatStore.getState().handleServerMessage(sessionId, {
        type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 },
      }))
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        type: 'user_message', content: 'replicate figure 4', expertise: combined,
      }))
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      await waitFor(() => expect(trigger).toHaveAccessibleName('Expertise: General'))
    })

    it('shares the effective selection with blank-session starters without a second read', async () => {
      const update = vi.fn()
      render(<ChatInput sessionId={sessionId} onStarterExpertise={update} />)
      await waitFor(() => expect(update).toHaveBeenLastCalledWith({ sessionId, ids: research.ids }))
      act(() => useChatStore.getState().setComposerExpertise(sessionId, combined))
      expect(update).toHaveBeenLastCalledWith({ sessionId, ids: combined.ids })
      act(() => useChatStore.getState().setComposerExpertise(sessionId, general))
      expect(update).toHaveBeenLastCalledWith(undefined)
      act(() => useChatStore.getState().setComposerExpertise(sessionId))
      expect(update).toHaveBeenLastCalledWith({ sessionId, ids: research.ids })
      expect(mocks.getExpertise).toHaveBeenCalledTimes(1)
      expect(mocks.updateExpertise).not.toHaveBeenCalled()
    })

    it('appends an editable citation review to a draft without replacing its text, changing expertise or auto-sending', async () => {
      render(<>
        <ExpertiseReview
          sessionId={sessionId}
          turn={{
            prompt: { id: 'review', type: 'user_text', timestamp: 1, content: 'Review the papers', expertise: research },
            tools: [],
          }}
          reply="See 10.5555/absent."
        />
        <ChatInput compact />
      </>)
      const trigger = await screen.findByRole('button', { name: 'Expertise: Research' })
      setComposerText('Keep my draft.', 4)
      fireEvent.click(screen.getByRole('button', { name: /Check citations/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Draft follow-up' }))
      await waitFor(() => expect(getComposerText()).toContain('10.5555/absent'))
      expect(getComposerText()).toMatch(/^Keep my draft\.\n\n/)
      expect(trigger).toHaveAccessibleName('Expertise: Research')
      expect(mocks.wsSend.mock.calls.some(([, message]) => message.type === 'user_message')).toBe(false)
      const content = getComposerText()
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        type: 'user_message', content, expertise: research,
      }))
    })

    it('keeps session expertise across a one-message Agent Teams request', async () => {
      dismissAgentTeamsNotice()
      render(<ChatInput compact />)
      await screen.findByRole('button', { name: 'Expertise: Research' })
      setComposerText('Check these sources')
      fireEvent.click(screen.getByLabelText('Open composer tools'))
      fireEvent.click((await screen.findByRole('option', { name: /Agent Teams/ })).querySelector('input[type="checkbox"]')!)
      await screen.findByTestId('agent-team-chip')
      await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        type: 'user_message', content: withAgentTeamRequest('Check these sources'), expertise: research,
      }))
      expect(screen.queryByTestId('agent-team-chip')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Expertise: Research' })).toBeEnabled()
    })

    it('serializes rapid changes and never sends the new turn before a failed write is resolved', async () => {
      let release!: () => void
      mocks.getExpertise.mockResolvedValueOnce({ expertise: general })
      mocks.updateExpertise.mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve({ expertise: research })
      })).mockRejectedValueOnce({ status: 409 })
      render(<ChatInput />)
      const trigger = () => screen.getByRole('button', { name: 'Expertise: General' })
      await waitFor(() => expect(trigger()).toBeEnabled())
      fireEvent.click(trigger())
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Research' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Coding' }))
      expect(mocks.updateExpertise).toHaveBeenCalledTimes(1)
      expect(mocks.updateExpertise).toHaveBeenCalledWith(sessionId, research, general)
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      setComposerText('draft preserved')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
      await act(async () => release())
      expect(mocks.updateExpertise).toHaveBeenLastCalledWith(sessionId, combined, research)
      await screen.findByRole('button', { name: 'Expertise: Research' })
      expect(mocks.getExpertise).toHaveBeenCalledTimes(2)
      expect(useUIStore.getState().toasts.at(-1)?.message).toBe(t('expertise.conflict'))
      expect(getComposerText()).toBe('draft preserved')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        type: 'user_message', content: 'draft preserved', expertise: research,
      }))
    })

    it('rejects stale loads after switching tabs and offers retry without consuming text', async () => {
      let release!: () => void
      mocks.getExpertise.mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve({ expertise: combined })
      })).mockRejectedValueOnce(new Error('temporarily offline'))
      const { rerender } = render(<ChatInput sessionId={sessionId} />)
      await waitFor(() => expect(mocks.getExpertise).toHaveBeenCalledWith(sessionId))
      const next = 'next-session'
      act(() => {
        useSessionStore.setState(state => ({ sessions: [...state.sessions, { ...state.sessions[0]!, id: next }] }))
        useChatStore.setState(state => ({ sessions: { ...state.sessions, [next]: { ...state.sessions[sessionId]! } } }))
      })
      rerender(<ChatInput sessionId={next} />)
      const retry = await screen.findByRole('button', { name: /expertise.*retry/i })
      setComposerText('retry with selection')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(getComposerText()).toBe('retry with selection')
      await act(async () => release())
      expect(retry).toBeEnabled()
      fireEvent.click(retry)
      await screen.findByRole('button', { name: 'Expertise: Research' })
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).toHaveBeenCalledWith(next, expect.objectContaining({
        type: 'user_message', content: 'retry with selection', expertise: research,
      }))
    })

    it('requires a one-message choice if desktop preferences fail before reading the session', async () => {
      useExpertiseStore.setState({ status: 'failed', preferences: undefined })
      render(<ChatInput />)
      await screen.findByRole('button', { name: /expertise.*retry/i })
      setComposerText('keep my draft')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(getComposerText()).toBe('keep my draft')
      expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))

      const generalOnce = () => screen.getByRole('button', { name: 'This message only: General' })
      fireEvent.click(generalOnce())
      await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
      const messages = mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
      expect(messages).toHaveLength(1)
      expect(messages[0]?.[1]).toMatchObject({ content: 'keep my draft' })
      expect(messages[0]?.[1]).not.toHaveProperty('expertise')
      expect(generalOnce()).toBeEnabled()
      expect(mocks.updateExpertise).not.toHaveBeenCalled()
    })

    it('can retry desktop preferences while preserving a recovered edit and its original selection', async () => {
      const expertise = useExpertiseStore.getState().preferences
      useExpertiseStore.setState({ status: 'failed', preferences: undefined })
      render(<ChatInput />)
      act(() => useChatStore.getState().queueComposerPrefill(sessionId, { text: 'retry original', expertise: combined }))
      expect(getComposerText()).toBe('retry original')
      const retry = screen.getByRole('button', { name: /expertise.*retry/i })
      const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ preferences: { expertise } }))
      fireEvent.click(retry)
      await waitFor(() => expect(screen.getByRole('button', { name: /^This message only: Research.*Coding/ })).toBeEnabled())
      expect(String(request.mock.calls[0]?.[0])).toContain('/api/desktop-ui/preferences')
      await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        type: 'user_message', content: 'retry original', expertise: combined,
      }))
      expect(await screen.findByRole('button', { name: 'Expertise: Research' })).toBeEnabled()
      expect(mocks.updateExpertise).not.toHaveBeenCalled()
    })

    it('can send one general message after an unsupported selection without overwriting the session', async () => {
      mocks.getExpertise.mockRejectedValueOnce({ status: 409 })
      render(<ChatInput />)
      const generalOnce = await screen.findByRole('button', { name: 'This message only: General' })
      setComposerText('one plain message')
      fireEvent.click(generalOnce)
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      const frame = mocks.wsSend.mock.calls.find(([, frame]) => frame.type === 'user_message')?.[1]
      expect(frame).toMatchObject({ content: 'one plain message' })
      expect(frame).not.toHaveProperty('expertise')
      expect(await screen.findByRole('button', { name: /expertise.*retry/i })).toBeEnabled()
      expect(mocks.updateExpertise).not.toHaveBeenCalled()
    })

    it('never dispatches an old queued selection to a new desktop connection', async () => {
      let release!: () => void
      mocks.updateExpertise.mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve({ expertise: combined })
      }))
      render(<ChatInput />)
      fireEvent.click(await screen.findByRole('button', { name: 'Expertise: Research' }))
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Coding' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Data analysis' }))
      expect(mocks.updateExpertise).toHaveBeenCalledOnce()
      mocks.getExpertise.mockResolvedValueOnce({ expertise: general })
      act(() => useExpertiseStore.setState(state => ({ scope: state.scope + 1 })))
      await screen.findByRole('button', { name: 'Expertise: General' })
      await act(async () => release())
      expect(mocks.updateExpertise).toHaveBeenCalledOnce()
      expect(screen.getByRole('button', { name: 'Expertise: General' })).toBeEnabled()
    })

    it('carries the saved session selection across a branch change when only this message uses general', async () => {
      const replacement = 'replacement-general-once'
      mocks.create.mockResolvedValueOnce({ sessionId: replacement, workDir: '/repo' })
      useExpertiseStore.setState({ status: 'failed', preferences: undefined })
      useSessionStore.setState(state => ({ sessions: [{ ...state.sessions[0]!, messageCount: 0 }] }))
      useChatStore.setState(state => ({ sessions: { [sessionId]: { ...state.sessions[sessionId]!, messages: [] } } }))
      render(<ChatInput variant="hero" />)
      setComposerText('one general turn')
      fireEvent.click(await screen.findByRole('button', { name: 'This message only: General' }))
      await openBranchList()
      fireEvent.click(await screen.findByRole('option', { name: /feature\/a/ }))

      mocks.getExpertise.mockRejectedValueOnce(new Error('session unavailable'))
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      await waitFor(() => expect(useUIStore.getState().toasts.at(-1)?.message).toBe(t('expertise.loadFailed')))
      expect(mocks.create).not.toHaveBeenCalled()
      expect(mocks.discardPlaceholder).not.toHaveBeenCalled()
      expect(getComposerText()).toBe('one general turn')

      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      await waitFor(() => expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
        repository: { branch: 'feature/a', worktree: false }, expertise: research,
      })))
      const sent = mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
      expect(sent).toHaveLength(1)
      expect(sent[0]?.[0]).toBe(replacement)
      expect(sent[0]?.[1]).toMatchObject({ content: 'one general turn' })
      expect(sent[0]?.[1]).not.toHaveProperty('expertise')
    })

    it('preserves session expertise separately from a one-time edit when launching on another branch', async () => {
      const replacement = 'replacement-recovered-edit'
      mocks.create.mockResolvedValueOnce({ sessionId: replacement, workDir: '/repo' })
      useSessionStore.setState(state => ({ sessions: [{ ...state.sessions[0]!, messageCount: 0 }] }))
      useChatStore.setState(state => ({ sessions: { [sessionId]: { ...state.sessions[sessionId]!, messages: [] } } }))
      render(<ChatInput variant="hero" />)
      await screen.findByRole('button', { name: 'Expertise: Research' })
      act(() => useChatStore.getState().queueComposerPrefill(sessionId, { text: 'redo', expertise: combined }))
      await screen.findByRole('button', { name: /^This message only:/ })
      await openBranchList()
      fireEvent.click(await screen.findByRole('option', { name: /feature\/a/ }))
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      await waitFor(() => expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
        repository: { branch: 'feature/a', worktree: false }, expertise: research,
      })))
      expect(mocks.wsSend).toHaveBeenCalledWith(replacement, expect.objectContaining({
        type: 'user_message', content: 'redo', expertise: combined,
      }))
      expect(useChatStore.getState().sessions[replacement]?.composerExpertise).toBeUndefined()
    })

    it('does not reload a different tab when an earlier session write fails', async () => {
      let rejectWrite!: () => void
      mocks.updateExpertise.mockImplementationOnce(() => new Promise((_, reject) => {
        rejectWrite = () => reject({ status: 409 })
      }))
      const { rerender } = render(<ChatInput sessionId={sessionId} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Expertise: Research' }))
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Coding' }))
      expect(mocks.updateExpertise).toHaveBeenCalledOnce()
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      const next = 'other-session'
      act(() => {
        useSessionStore.setState(state => ({ sessions: [...state.sessions, { ...state.sessions[0]!, id: next }] }))
        useChatStore.setState(state => ({ sessions: { ...state.sessions, [next]: { ...state.sessions[sessionId]! } } }))
      })
      mocks.getExpertise.mockResolvedValueOnce({ expertise: general })
      rerender(<ChatInput sessionId={next} />)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Expertise: General' })).toBeEnabled())
      await act(async () => rejectWrite())
      expect(mocks.getExpertise).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('button', { name: 'Expertise: General' })).toBeEnabled()
    })

    it('keeps a late recovery and its expertise together behind an active draft', async () => {
      render(<ChatInput />)
      await screen.findByRole('button', { name: 'Expertise: Research' })
      setComposerText('Current draft')
      act(() => useChatStore.getState().queueComposerPrefill(sessionId, { text: 'Recovered', expertise: combined }))
      expect(getComposerText()).toBe('Current draft')
      expect(screen.getByRole('button', { name: 'Expertise: Research' })).toBeEnabled()
      expect(useChatStore.getState().sessions[sessionId]?.composerExpertise).toBeUndefined()
      setComposerText('')
      expect(getComposerText()).toBe('Recovered')
      expect(screen.getByRole('button', { name: /^This message only: Research.*Coding/ })).toBeEnabled()
      expect(mocks.updateExpertise).not.toHaveBeenCalled()
    })

    it.each(['upload', 'workspace reference'])('keeps recovered expertise until the last %s is removed', async kind => {
      render(<ChatInput compact />)
      await screen.findByRole('button', { name: 'Expertise: Research' })
      act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
        text: 'Review this',
        expertise: combined,
        attachments: [{
          type: 'file', name: 'notes.md', path: '/repo/notes.md',
          ...(kind === 'workspace reference' && { lineStart: 3, quote: 'Check this fact' }),
        }],
      }))
      setComposerText('')
      expect(useChatStore.getState().sessions[sessionId]?.composerExpertise).toEqual(combined)
      fireEvent.click(screen.getByRole('button', { name: /Remove notes.md/ }))
      expect(useChatStore.getState().sessions[sessionId]?.composerExpertise).toBeUndefined()
      setComposerText('New question')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        type: 'user_message', content: 'New question', expertise: research,
      }))
      expect(mocks.updateExpertise).not.toHaveBeenCalled()
    })

    it('sends a recovered edit with its original expertise only once, including an original general turn', async () => {
      render(<ChatInput />)
      await screen.findByRole('button', { name: 'Expertise: Research' })
      for (const restored of [combined, general]) {
        const text = 'retry ' + restored.ids.join(' + ')
        act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
          text, expertise: restored,
        }))
        expect(await screen.findByRole('button', { name: /^This message only:/ })).toBeEnabled()
        expect(getComposerText()).toBe(text)
        await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
        const frame = mocks.wsSend.mock.calls.find(([, frame]) => frame.content === text.trim())?.[1]
        expect(frame).toBeDefined()
        expect(frame.expertise).toEqual(restored.ids.length ? restored : undefined)
        expect(await screen.findByRole('button', { name: 'Expertise: Research' })).toBeEnabled()
        await act(async () => useChatStore.getState().handleServerMessage(sessionId, {
          type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 },
        }))
      }
      expect(mocks.updateExpertise).not.toHaveBeenCalled()
    })

    it('hides unsupported runtimes and does not read preferences for a lean conversation', async () => {
      useSessionCliRuntimeStore.setState({ defaultRuntime: 'installed' })
      render(<ChatInput />)
      expect(screen.queryByRole('button', { name: /^Expertise:/ })).toBeNull()
      act(() => {
        useSessionStore.setState(state => ({ sessions: state.sessions.map(s => ({ ...s, agentProfile: 'lean' })) }))
        useSessionCliRuntimeStore.getState().apply(sessionId, 'bundled')
      })
      expect(screen.queryByRole('button', { name: /^Expertise:/ })).toBeNull()
      await waitFor(() => expect(screen.getByText('Lean')).toBeVisible())
      expect(mocks.getExpertise).not.toHaveBeenCalled()
    })
  })

  it('guides with the current draft and keeps the other queued messages in order', () => {
    const store = useChatStore.getState()
    store.queueUserMessage(sessionId, { content: 'outdated', displayContent: 'outdated' })
    store.queueUserMessage(sessionId, { content: 'later', displayContent: 'later' })
    const session = useChatStore.getState().sessions[sessionId]!
    useChatStore.setState({ sessions: { [sessionId]: { ...session, chatState: 'streaming', connectionState: 'connected' } } })
    render(<ChatInput compact />)
    setComposerText('   ', 3)
    expect(screen.getAllByRole('button', { name: 'Guide now' })[0]).toHaveAttribute('title', 'Guide now')
    setComposerText('latest draft', 12)
    const current = screen.getAllByRole('button', { name: 'Guide with current draft' })[0]!
    expect(current).toHaveAttribute('title', 'Guide with current draft')
    fireEvent.click(current)
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message', content: 'latest draft' }))
    expect(getComposerText()).toBe('')
    expect(useChatStore.getState().sessions[sessionId]?.queuedUserMessages?.map(item => item.content)).toEqual(['later'])
    return finishComposerLoads()
  })

  function setQueuedPromptText(text: string) {
    const view = getComposerViewForTesting(screen.getByLabelText('Queued message text'))!
    act(() => view.dispatch(view.state.tr.insertText(text, 0, view.state.doc.content.size)))
  }

  describe('queued prompt edits', () => {
    const session = () => useChatStore.getState().sessions[sessionId]!
    const frames = () => mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message').map(([, frame]) => frame)
    const complete = () => act(async () => useChatStore.getState().handleServerMessage(sessionId, {
      type: 'message_complete', usage: { input_tokens: 1, output_tokens: 2 },
    }))

    beforeEach(() => {
      useChatStore.setState({ sessions: { [sessionId]: { ...session(), chatState: 'streaming' } } })
    })

    afterEach(() => {
      const timer = session().elapsedTimer
      if (timer) clearInterval(timer)
    })

    function enqueue(text: string) {
      setComposerText(text, text.length)
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    }

    it('holds a recovered rewind draft through busy and offline states and sends it separately from live edits', async () => {
      const store = useChatStore.getState()
      const original = { type: 'file' as const, path: '/repo/original.pdf', name: 'original.pdf' }
      render(<ChatInput compact />)
      setComposerText('later draft')
      act(() => store.queueComposerPrefill(sessionId, {
        text: '', mode: 'append', attachments: [{ type: 'file', name: 'later.pdf', path: '/repo/later.pdf' }],
      }))
      act(() => {
        restoreUserMessageDraft(sessionId, {
          text: 'Original', attachments: [{ ...original, id: 'original', sendable: true }], sessionReferences: [],
        }, t)
      })
      expect(session().queuedUserMessages).toMatchObject([{ paused: true, recoveredFromRewind: true, attachments: [original] }])
      const row = within(screen.getByTestId('pending-user-message'))
      expect(row.queryByRole('button', { name: /Guide/ })).toBeNull()
      const send = row.getByRole('button', { name: 'Send' })
      expect(send).toBeDisabled()
      await complete()
      expect(frames()).toEqual([])
      act(() => useChatStore.setState({ sessions: { [sessionId]: { ...session(), connectionState: 'disconnected' } } }))
      expect(send).toBeDisabled()
      act(() => useChatStore.setState({ sessions: { [sessionId]: { ...session(), connectionState: 'connected' } } }))
      expect(send).toBeEnabled()
      mocks.synchronized.mockReturnValueOnce(false)
      fireEvent.click(send)
      expect(frames()).toEqual([])
      fireEvent.click(send)
      expect(frames()).toMatchObject([{ content: 'Original', attachments: [original] }])
      expect(getComposerText()).toBe('later draft')
      expect(screen.getByTestId('composer-attachment-tray')).toHaveTextContent('later.pdf')
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
    })

    it('still guides with the current draft for an ordinary paused desktop row', async () => {
      useChatStore.getState().queueUserMessage(sessionId, { content: 'First', displayContent: 'First', paused: true })
      render(<ChatInput compact />)
      setComposerText('replacement')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Guide with current draft' })) })
      expect(frames()).toMatchObject([{ content: 'replacement' }])
      expect(getComposerText()).toBe('')
    })

    it('binds a queued review to its new message ID and keeps later drafts through a rejection and manual resend', async () => {
      const context = useWorkspaceChatContextStore.getState()
      context.addReference(sessionId, reviewComment)
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('send-1').mockReturnValueOnce('send-2')
      render(<ChatInput compact />)
      enqueue('inspect')
      expect(reviewNotes()).toMatchObject([{ status: 'queued', queueId: session().queuedUserMessages![0]!.id }])
      act(() => context.addReference(sessionId, { ...reviewComment, snapshot: 'v2' }))
      await complete()
      expect(reviewNotes()).toMatchObject([{ status: 'sending', deliveryId: 'send-1' }, { status: 'draft' }])
      act(() => useChatStore.getState().handleServerMessage(sessionId, {
        type: 'error', code: 'RUNTIME_BUSY', clientMessageId: 'send-1', message: 'Not sent',
      }))
      expect(reviewNotes()[0]?.status).toBe('failed')
      await complete()
      expect(frames()).toHaveLength(1)
      fireEvent.click(screen.getByRole('button', { name: 'Resend' }))
      expect(reviewNotes()).toMatchObject([{ status: 'sending', deliveryId: 'send-2' }, { status: 'draft', snapshot: 'v2' }])
      act(() => context.confirmReviewDelivery(sessionId, 'send-1'))
      expect(reviewNotes()[0]?.status).toBe('sending')
      expect(frames()).toHaveLength(2)
    })

    async function refuseQueuedReview() {
      const context = useWorkspaceChatContextStore.getState()
      const chat = useChatStore.getState()
      context.addReference(sessionId, reviewComment)
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('original')
      render(<ChatInput compact />)
      enqueue('inspect')
      await complete()
      expect(frames()).toMatchObject([{ clientMessageId: 'original', attachments: [{ note: reviewComment.note }] }])
      act(() => {
        chat.handleServerMessage(sessionId, { type: 'status', state: 'thinking', clientMessageId: 'original', stopTurnId: 'mine' })
        chat.handleServerMessage(sessionId, { type: 'error', code: 'CLI_NOT_RUNNING', clientMessageId: 'original', message: 'Not sent' })
        chat.handleServerMessage(sessionId, { type: 'status', state: 'idle' })
        context.addReference(sessionId, { ...reviewComment, snapshot: 'v2' })
      })
      setComposerText('next draft')
      expect(reviewNotes()).toMatchObject([
        { status: 'failed', queueId: 'original', messageUuid: 'mine' },
        { status: 'draft', snapshot: 'v2' },
      ])
      return frames()[0].content
    }

    it.each([['replay', 'Cancel'], ['history', 'Save']] as const)(
      'keeps a refused review confirmed by late %s before an unchanged queued edit ends with %s', async (receipt, action) => {
        const content = await refuseQueuedReview()
        const chat = useChatStore.getState()
        fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
        if (receipt === 'history') {
          mocks.getMessages.mockResolvedValueOnce({ messages: [
            { type: 'user', id: 'mine', content, timestamp: '2026-04-06T00:00:00Z' },
          ] })
          await act(async () => chat.reloadHistory(sessionId))
        } else {
          act(() => chat.handleServerMessage(sessionId, { type: 'user_message_replay', content, messageUuid: 'mine' }))
        }
        expect(session().queuedEdit).toMatchObject({ id: 'original', originalAccepted: true, originalMessageUuid: 'mine' })
        expect(reviewNotes()[0]).toMatchObject({ status: 'delivered', turnOutcome: 'unknown' })
        fireEvent.click(screen.getByRole('button', { name: action }))
        expect(session().queuedUserMessages).toEqual([])
        expect(reviewNotes()).toMatchObject([
          { status: 'delivered', snapshot: 'v1', deliveryId: 'original', messageUuid: 'mine', turnOutcome: 'unknown' },
          { status: 'draft', snapshot: 'v2' },
        ])
        expect(reviewNotes()[0]?.queueId).toBeUndefined()
        expect(getComposerText()).toBe('next draft')
        expect(frames()).toHaveLength(1)
      },
    )

    it('does not verify a refused review replayed during another successful turn', async () => {
      const content = await refuseQueuedReview()
      const chat = useChatStore.getState()
      act(() => {
        chat.handleServerMessage(sessionId, { type: 'status', state: 'thinking', stopTurnId: 'peer' })
        chat.handleServerMessage(sessionId, { type: 'user_message_replay', content, messageUuid: 'mine' })
      })
      await complete()
      expect(session().queuedUserMessages).toEqual([])
      expect(reviewNotes()).toMatchObject([
        { status: 'delivered', deliveryId: 'original', messageUuid: 'mine', turnOutcome: 'unknown' },
        { status: 'draft', snapshot: 'v2' },
      ])
      expect(useWorkspaceChatContextStore.getState().getPendingReviewCount(sessionId)).toBe(0)
      expect(getComposerText()).toBe('next draft')
      expect(frames()).toHaveLength(1)
    })

    it('keeps a revised refused review queued when only the original is replayed', async () => {
      const content = await refuseQueuedReview()
      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      setQueuedPromptText('inspect again')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      act(() => useChatStore.getState().handleServerMessage(sessionId, {
        type: 'user_message_replay', content, messageUuid: 'mine',
      }))
      expect(session().queuedUserMessages).toMatchObject([{ displayContent: 'inspect again' }])
      expect(reviewNotes()[0]).toMatchObject({ status: 'failed', queueId: 'original' })
      expect(frames()).toHaveLength(1)
    })

    async function connectPhoneWithUncertainWrite() {
      const { wsManager: connection } = await vi.importActual<typeof import('@/api/websocket')>('@/api/websocket')
      const writes: Extract<ClientMessage, { type: 'user_message' }>[] = []
      let socketId = 0
      const workspace = new phone.PhoneWorkspace({
        postMessage(data) {
          const request = JSON.parse(data) as WorkspaceRequest
          if (request.type === 'connect') socketId = request.id
          if (request.type !== 'send') return
          const frame = JSON.parse(request.data) as ClientMessage
          if (frame.type !== 'user_message') return
          writes.push(frame)
          throw new Error('Bridge failed after forwarding the prompt')
        },
      })
      vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      const emit = (event: WorkspaceEvent) => {
        window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
      }
      onTestFinished(() => {
        connection.disconnect(sessionId)
        emit({ type: 'closed', id: socketId })
        window.dispatchEvent(new Event('pagehide'))
      })
      const ready = workspace.start()
      emit({ type: 'welcome', name: 'phone', projectRoot: '/repo' })
      await ready
      connection.connect(sessionId)
      connection.onMessage(sessionId, message => useChatStore.getState().handleServerMessage(sessionId, message))
      emit({ type: 'open', id: socketId })
      expect(connection.isSynchronized(sessionId)).toBe(true)
      vi.mocked(wsManager.createClientMessageId).mockImplementationOnce(id => connection.createClientMessageId(id))
      vi.mocked(wsManager.send).mockImplementationOnce((id, message) => connection.send(id, message))
      const receive = (message: ServerMessage) => act(() => {
        emit({ type: 'message', id: socketId, data: JSON.stringify(message) })
      })
      return { workspace, writes, receive }
    }

    it.each([
      ['replay', 'Cancel'], ['replay', 'Save'], ['history', 'Cancel'], ['history', 'Save'],
    ] as const)('settles the original phone review after a bridge write throws and %s arrives before %s', async (receipt, action) => {
      const { workspace, writes, receive } = await connectPhoneWithUncertainWrite()
      const context = useWorkspaceChatContextStore.getState()
      context.addReference(sessionId, reviewComment)
      render(<ChatInput compact />)
      enqueue('inspect')
      const queueId = session().queuedUserMessages![0]!.id
      await complete()
      expect(writes).toMatchObject([{ attachments: [{ note: reviewComment.note }] }])
      const { clientMessageId, content } = writes[0]!
      expect(clientMessageId).toBeTruthy()
      expect(clientMessageId).not.toBe(queueId)
      expect(workspace.getQueue(sessionId)).toMatchObject([{ id: queueId, delivery: 'uncertain', paused: true }])
      receive({ type: 'status', state: 'thinking', clientMessageId, stopTurnId: 'mine' })
      setComposerText('next draft')
      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      setQueuedPromptText('revised')
      receive({ type: 'user_message_replay', content, messageUuid: 'peer' })
      expect(reviewNotes()).toMatchObject([{ status: 'unknown', queueId, deliveryId: clientMessageId, messageUuid: 'mine' }])
      expect(session().queuedEdit?.originalAccepted).toBeUndefined()

      if (receipt === 'history') {
        receive({ type: 'status', state: 'idle' })
        mocks.getMessages.mockResolvedValueOnce({ messages: [
          { type: 'user', id: 'mine', content, timestamp: '2026-04-06T00:00:00Z' },
        ] })
        await act(async () => useChatStore.getState().reloadHistory(sessionId))
      } else {
        receive({ type: 'user_message_replay', content, messageUuid: 'mine' })
      }
      expect(session().queuedEdit).toMatchObject({ id: queueId, text: 'revised', originalAccepted: true, originalMessageUuid: 'mine' })
      expect(reviewNotes()[0]).toMatchObject({ status: 'delivered', queueId: undefined, turnOutcome: 'unknown' })
      expect(workspace.getQueue(sessionId)).toBeUndefined()
      fireEvent.click(screen.getByRole('button', { name: action }))
      receive({ type: 'status', state: 'thinking', stopTurnId: 'another' })
      await complete()
      const expected = action === 'Save' ? [{ id: queueId, displayContent: 'revised', paused: true }] : []
      expect(session().queuedUserMessages).toMatchObject(expected)
      expect(workspace.getQueue(sessionId) ?? []).toMatchObject(expected)
      expect(reviewNotes()).toMatchObject([{
        status: 'delivered', queueId: undefined, deliveryId: clientMessageId, messageUuid: 'mine', turnOutcome: 'unknown',
      }])
      expect(context.getPendingReviewCount(sessionId)).toBe(0)
      expect(getComposerText()).toBe('next draft')
      expect(frames()).toHaveLength(1)
      expect(writes).toHaveLength(1)
    })

    it('does not attribute the replacement guide to a deleted or superseded review', async () => {
      const context = useWorkspaceChatContextStore.getState()
      context.addReference(sessionId, reviewComment)
      await act(async () => { render(<ChatInput compact />) })
      enqueue('review')
      fireEvent.click(screen.getByRole('button', { name: 'Delete queued message' }))
      expect(reviewNotes()).toHaveLength(0)
      act(() => context.addReference(sessionId, reviewComment))
      enqueue('review again')
      setComposerText('replacement')
      fireEvent.click(screen.getByRole('button', { name: 'Guide with current draft' }))
      expect(frames()[0].content).toBe('replacement')
      expect(reviewNotes()).toHaveLength(0)
    })

    it('requires the runtime attachment receipt even when another replay has replaced the optimistic review', async () => {
      useChatStore.setState({ sessions: { [sessionId]: { ...session(), antigravity: { state: 'active' } } } })
      useWorkspaceChatContextStore.getState().addReference(sessionId, reviewComment)
      render(<ChatInput compact />)
      enqueue('inspect')
      await complete()
      const { attachmentRequestId } = frames()[0]
      const row = session().messages.at(-1)!
      if (row.type !== 'user_text') throw new Error('Expected a local user row')
      const content = row.modelContent ?? row.content
      const receive = (message: ServerMessage) => act(() => useChatStore.getState().handleServerMessage(sessionId, message))
      receive({ type: 'user_message_replay', content, messageUuid: 'foreign' })
      expect(reviewNotes()[0]?.status).toBe('sending')
      receive({ type: 'user_message_replay', content, attachmentRequestId, messageUuid: 'mine' })
      expect(reviewNotes()[0]?.status).toBe('delivered')
      await complete()
      expect(reviewNotes()[0]?.status).toBe('pending')
    })

    it.each(['error', 'unconfirmed completion'] as const)('keeps an uncertain runtime review for its exact late receipt after %s', async outcome => {
      useChatStore.setState({ sessions: { [sessionId]: { ...session(), antigravity: { state: 'active' } } } })
      useWorkspaceChatContextStore.getState().addReference(sessionId, reviewComment)
      render(<ChatInput compact />)
      enqueue('runtime review')
      await complete()
      const { content, attachmentRequestId } = frames()[0]
      expect(attachmentRequestId).toBeTruthy()
      const receive = (message: ServerMessage) => act(() => useChatStore.getState().handleServerMessage(sessionId, message))
      if (outcome === 'error') {
        receive({ type: 'error', code: 'USER_TURN_FAILED', message: 'unknown' })
      } else {
        receive({ type: 'status', state: 'streaming' })
        await complete()
      }
      expect(reviewNotes()[0]?.status).toBe('unknown')
      receive({ type: 'status', state: 'thinking', stopTurnId: 'unrelated' })
      receive({ type: 'user_message_replay', content, attachmentRequestId, messageUuid: 'received' })
      await complete()
      expect(reviewNotes()[0]).toMatchObject(outcome === 'error'
        ? { status: 'failed', turnOutcome: 'failed' }
        : { status: 'delivered', turnOutcome: 'unknown' })
      expect(useWorkspaceChatContextStore.getState().getPendingReviewCount(sessionId)).toBe(0)
      expect(frames()).toHaveLength(1)
    })

    it('distinguishes queued attachments and describes each action without exposing model-only paths', () => {
      const store = useChatStore.getState()
      store.queueUserMessage(sessionId, {
        content: 'model-only prompt', displayContent: 'same',
        attachments: [{ type: 'file', path: '/hidden/internal.bin', name: 'internal.bin' }],
        displayAttachments: [{ type: 'file', name: 'frontend.ts' }],
      })
      store.queueUserMessage(sessionId, {
        content: 'same', displayContent: 'same',
        attachments: [{ type: 'file', path: 'C:\\repo\\backend.ts' }],
      })
      render(<ChatInput compact />)
      const rows = screen.getAllByTestId('pending-user-message')
      for (const [index, name] of ['frontend.ts', 'backend.ts'].entries()) {
        const row = within(rows[index]!)
        expect(row.getByText(name)).toBeVisible()
        expect(row.getByText('same')).toBeVisible()
        expect(rows[index]).not.toHaveTextContent(/model-only|internal|repo/)
        for (const button of row.getAllByRole('button')) {
          expect(button).toHaveAccessibleDescription(expect.stringContaining(name))
        }
      }
      const first = within(rows[0]!)
      fireEvent.click(first.getByRole('button', { name: 'Edit queued message' }))
      expect(first.getByText('frontend.ts')).toBeVisible()
      setQueuedPromptText('revised')
      fireEvent.click(first.getByRole('button', { name: 'Save' }))
      expect(first.getByText('frontend.ts')).toBeVisible()
      expect(first.getByText('revised')).toBeVisible()
      expect(first.getByRole('button', { name: 'Edit queued message' })).toHaveFocus()
      fireEvent.click(within(rows[1]!).getByRole('button', { name: 'Edit queued message' }))
      fireEvent.keyDown(screen.getByLabelText('Queued message text'), { key: 'Escape' })
      expect(within(rows[1]!).getByRole('button', { name: 'Edit queued message' })).toHaveFocus()
      expect(frames()).toEqual([])
      return finishComposerLoads()
    })

    it('blocks a refused CLI retry until approvals clear and sends the original attachment without consuming a new draft', async () => {
      const store = useChatStore.getState()
      const clientMessageId = crypto.randomUUID()
      const attachments = [{ type: 'file' as const, path: '/repo/one.ts' }]
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce(clientMessageId)
      store.sendMessage(sessionId, 'same', attachments)
      store.handleServerMessage(sessionId, { type: 'status', state: 'thinking', stopTurnId: 'first', clientMessageId })
      store.handleServerMessage(sessionId, { type: 'error', code: 'RUNTIME_BUSY', message: 'busy', clientMessageId })
      render(<ChatInput compact />)
      setComposerText('keep this')
      const row = within(screen.getByTestId('pending-user-message'))
      const resend = row.getByRole('button', { name: 'Resend' })
      act(() => store.handleServerMessage(sessionId, { type: 'permission_request', requestId: 'approval', toolName: 'Read', input: {} }))
      expect(resend).toBeDisabled()
      await complete()
      expect(resend).toBeEnabled()
      expect(resend).toHaveAccessibleDescription(/one\.ts/)
      expect(frames()).toHaveLength(1)
      fireEvent.click(resend)
      expect(frames()).toHaveLength(2)
      expect(frames()[1]).toMatchObject({ content: 'same', attachments })
      expect(getComposerText()).toBe('keep this')
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
    })

    async function editRefusedCliPrompt() {
      const store = useChatStore.getState()
      store.handleServerMessage(sessionId, { type: 'status', state: 'idle' })
      store.setComposerDraft(sessionId, {
        input: 'check @one.ts', attachments: [],
        mentions: [{ label: 'one.ts', path: '/repo/one.ts', isDirectory: false, tokenOrdinal: 0 }],
      })
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('original')
      await act(async () => { render(<ChatInput compact />) })
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(frames()).toMatchObject([{ clientMessageId: 'original', content: 'check @"/repo/one.ts"' }])
      setComposerText('next draft')
      act(() => {
        store.handleServerMessage(sessionId, { type: 'status', state: 'thinking', clientMessageId: 'original', stopTurnId: 'turn' })
        store.handleServerMessage(sessionId, { type: 'error', code: 'CLI_NOT_RUNNING', message: 'Not written', clientMessageId: 'original' })
        store.handleServerMessage(sessionId, { type: 'status', state: 'idle' })
      })
      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      expect(screen.getByLabelText('Queued message text').querySelector('[data-mention-label]')).toBeInTheDocument()
      return () => act(() => store.handleServerMessage(sessionId, {
        type: 'user_message_replay', content: 'check @"/repo/one.ts"', messageUuid: 'turn',
      }))
    }

    it.each(['before', 'after'])('retires a refused CLI retry on a late receipt %s saving an unchanged edit', async timing => {
      const confirm = await editRefusedCliPrompt()
      if (timing === 'before') confirm()
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      if (timing === 'after') {
        expect(screen.getByRole('button', { name: 'Resend' })).toBeEnabled()
        confirm()
      }
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
      expect(getComposerText()).toBe('next draft')
      expect(frames()).toHaveLength(1)
    })

    it('keeps a refused CLI edit that replaced a file pill with identical plain text despite a late receipt', async () => {
      const confirm = await editRefusedCliPrompt()
      setQueuedPromptText('check @one.ts')
      fireEvent.keyDown(screen.getByLabelText('Queued message text'), { key: 'Enter' })
      confirm()
      expect(frames()).toHaveLength(1)
      fireEvent.click(screen.getByRole('button', { name: 'Resend' }))
      expect(frames().map(frame => frame.content)).toEqual(['check @"/repo/one.ts"', 'check @one.ts'])
      expect(getComposerText()).toBe('next draft')
    })

    it('locks a refused CLI retry after binding an ACP runtime', () => {
      const store = useChatStore.getState()
      const clientMessageId = crypto.randomUUID()
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce(clientMessageId)
      store.sendMessage(sessionId, 'check locally')
      store.handleServerMessage(sessionId, { type: 'error', code: 'RUNTIME_BUSY', message: 'busy', clientMessageId })
      store.handleServerMessage(sessionId, { type: 'antigravity_session', state: 'active' })
      render(<ChatInput compact />)
      expect(screen.getByRole('button', { name: 'Resend' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Delete queued message' })).toBeEnabled()
      expect(frames()).toHaveLength(1)
      return finishComposerLoads()
    })

    it('edits an older paused phone queue item without injecting the stored session label into the request', async () => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      useChatStore.setState({ sessions: { [sessionId]: { ...session(), connectionSnapshotReady: true, historyStatus: 'ready' } } })
      useChatStore.getState().queueUserMessage(sessionId, {
        content: 'Review', displayContent: 'Review', paused: true, sessionReferences: [{ sessionId: 'previous' }],
      })
      render(<ChatInput compact />)
      const row = within(screen.getByTestId('pending-user-message'))
      expect(row.getByRole('button', { name: 'Send' })).toBeDisabled()
      fireEvent.click(row.getByRole('button', { name: 'Edit queued message' }))
      const editor = screen.getByRole('textbox', { name: 'Queued message text' })
      expect(editor.querySelector('[data-mention-kind="session"]')).toHaveAttribute('data-mention-id', 'previous')
      const view = getComposerViewForTesting(editor)!
      act(() => view.dispatch(view.state.tr.insertText('Please ', 1)))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(row.getByRole('button', { name: 'Send' })).toBeDisabled()
      await complete()
      expect(frames()).toEqual([])
      fireEvent.click(row.getByRole('button', { name: 'Send' }))
      expect(frames()[0]).toMatchObject({ content: 'Please Review', sessionReferences: [{ sessionId: 'previous' }] })
    })

    it.each(['Save', 'Cancel'] as const)('holds the whole queue across a tab switch and a new turn until explicit send after %s', async action => {
      const panel = render(<ChatInput compact />)
      enqueue('old instruction')
      enqueue('later')
      fireEvent.click(screen.getAllByRole('button', { name: 'Edit queued message' })[0]!)
      setQueuedPromptText('new instruction')
      act(() => useTabStore.setState({ activeTabId: 'another-session' }))
      expect(screen.queryByLabelText('Queued message text')).not.toBeInTheDocument()
      await complete()
      expect(frames()).toEqual([])
      panel.unmount()
      act(() => useTabStore.setState({ activeTabId: sessionId }))
      render(<ChatInput compact />)
      expect(screen.getByLabelText('Queued message text')).toHaveTextContent('new instruction')
      act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'status', state: 'thinking' }))
      fireEvent.click(screen.getByRole('button', { name: action }))
      await complete()
      expect(frames()).toEqual([])
      const head = within(screen.getAllByTestId('pending-user-message')[0]!)
      expect(head.getByText('Paused')).toBeVisible()
      setComposerText('independent draft')
      act(() => useChatStore.setState({ sessions: { [sessionId]: { ...session(), awaitingReconnectSync: true } } }))
      expect(head.getByRole('button', { name: 'Send' })).toBeDisabled()
      await act(async () => useChatStore.getState().handleServerMessage(sessionId, { type: 'session_state', turnState: 'idle' }))
      fireEvent.click(head.getByRole('button', { name: 'Send' }))
      expect(frames().map(frame => frame.content)).toEqual([action === 'Save' ? 'new instruction' : 'old instruction'])
      expect(getComposerText()).toBe('independent draft')
      expect(session().queuedUserMessages?.map(item => item.content)).toEqual(['later'])
    })

    it('keeps an IME edit in a hidden panel and lets the user discard the row without releasing the next one', async () => {
      const panel = render(<ChatInput sessionId={sessionId} compact />)
      enqueue('old instruction')
      enqueue('later')
      fireEvent.click(screen.getAllByRole('button', { name: 'Edit queued message' })[0]!)
      const editor = screen.getByLabelText('Queued message text')
      setQueuedPromptText('未确认')
      fireEvent.keyDown(editor, { key: 'Enter', isComposing: true })
      fireEvent.keyDown(editor, { key: 'Enter', keyCode: 229 })
      expect(editor).toBeInTheDocument()
      panel.rerender(<ChatInput sessionId={sessionId} compact visible={false} />)
      await complete()
      expect(frames()).toEqual([])
      panel.rerender(<ChatInput sessionId={sessionId} compact />)
      expect(screen.getByLabelText('Queued message text')).toHaveTextContent('未确认')
      fireEvent.keyDown(editor, { key: 'Escape' })
      fireEvent.click(screen.getAllByRole('button', { name: 'Delete queued message' })[0]!)
      await complete()
      expect(frames()).toEqual([])
      expect(session().queuedUserMessages?.map(item => item.content)).toEqual(['later'])
    })

    it('allows the earlier row through and restores the second original on Escape before its turn ends', async () => {
      render(<ChatInput compact />)
      enqueue('first')
      enqueue('second')
      fireEvent.click(screen.getAllByRole('button', { name: 'Edit queued message' })[1]!)
      setQueuedPromptText('unconfirmed')
      expect(screen.getByRole('button', { name: 'Edit queued message' })).toBeDisabled()
      await complete()
      expect(frames().map(frame => frame.content)).toEqual(['first'])
      act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'content_start', blockType: 'text' }))
      fireEvent.keyDown(screen.getByLabelText('Queued message text'), { key: 'Escape' })
      await complete()
      expect(frames().map(frame => frame.content)).toEqual(['first', 'second'])
    })

    it('sends one queued prompt per turn even if another completion arrives during reference validation', async () => {
      useChatStore.getState().setComposerDraft(sessionId, {
        input: '@Auth review',
        mentions: [{ kind: 'session', label: 'Auth', id: 'prior', path: '', isDirectory: false, tokenOrdinal: 0 }],
        attachments: [],
      })
      await act(async () => { render(<ChatInput compact />) })
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      enqueue('second')
      await complete()
      expect(frames()).toEqual([{
        type: 'user_message', content: '@Auth review', sessionReferences: [{ sessionId: 'prior' }], attachments: [],
      }])
      const receive = (msg: ServerMessage) => act(() => useChatStore.getState().handleServerMessage(sessionId, msg))
      receive({ type: 'status', state: 'thinking', stopTurnId: 'validating' })
      await complete()
      enqueue('third')
      expect(frames()).toHaveLength(1)
      expect(session().queuedUserMessages?.map(item => item.content)).toEqual(['second', 'third'])
      receive({ type: 'user_message_replay', content: '@Auth review', messageUuid: 'validating' })
      await complete()
      expect(frames().map(frame => frame.content)).toEqual(['@Auth review', 'second'])
      receive({ type: 'status', state: 'thinking', attemptStart: true })
      await complete()
      expect(frames().map(frame => frame.content)).toEqual(['@Auth review', 'second', 'third'])
      expect(session().queuedUserMessages).toEqual([])
    })

    it('queues Enter behind the next ACP prompt during a trailing idle signal from the prior turn', async () => {
      useChatStore.setState({ sessions: { [sessionId]: { ...session(), antigravity: { state: 'active' } } } })
      render(<ChatInput compact />)
      enqueue('first')
      await complete()
      act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'status', state: 'idle' }))
      enqueue('second')
      expect(frames().map(frame => frame.content)).toEqual(['first'])
      expect(session().queuedUserMessages?.map(item => item.content)).toEqual(['second'])
      act(() => useChatStore.getState().handleServerMessage(sessionId, {
        type: 'user_message_replay', content: 'first', messageUuid: 'committed',
      }))
      await complete()
      expect(frames().map(frame => frame.content)).toEqual(['first', 'second'])
    })

    it('keeps a restored session reference out of the model text when editing a queued team prompt', () => {
      render(<ChatInput compact />)
      act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
        text: 'Check this', agentTeam: true, sessionReferences: [{ sessionId: 'source' }],
      }))
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(session().queuedUserMessages?.[0]?.content).toBe(withAgentTeamRequest('Check this'))
      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      const editor = screen.getByLabelText('Queued message text')
      expect(editor.querySelector('[data-mention-kind="session"]')).toHaveAttribute('data-mention-id', 'source')
      const view = getComposerViewForTesting(editor)!
      act(() => view.dispatch(view.state.tr.insertText('Now ', 1)))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(frames()).toEqual([])
      fireEvent.click(screen.getByRole('button', { name: 'Guide now' }))
      expect(frames()).toEqual([{
        type: 'user_message', content: withAgentTeamRequest('Now Check this'),
        attachments: [], sessionReferences: [{ sessionId: 'source' }],
      }])
      return finishComposerLoads()
    })

    it('retains the other same-name pills through an identical-text replacement and another edit', async () => {
      const reference = { kind: 'session' as const, label: 'same', path: '', isDirectory: false }
      useChatStore.getState().setComposerDraft(sessionId, {
        input: '@same @same @same @a.ts @a.ts',
        mentions: [
          { ...reference, id: 'first', tokenOrdinal: 1 },
          { ...reference, id: 'second', tokenOrdinal: 2 },
          { label: 'a.ts', path: '/one/a.ts', isDirectory: false, tokenOrdinal: 0 },
          { label: 'a.ts', path: '/two/a.ts', isDirectory: false, tokenOrdinal: 1 },
        ],
        attachments: [],
      })
      await act(async () => { render(<ChatInput compact />) })
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(session().queuedUserMessages![0]).toMatchObject({
        content: '@same @same @same @"/one/a.ts" @"/two/a.ts"',
        sessionReferences: [{ sessionId: 'first' }, { sessionId: 'second' }],
      })
      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      const editor = screen.getByRole('textbox', { name: 'Queued message text' })
      expect(editor).toHaveFocus()
      const view = getComposerViewForTesting(editor)!
      // Retype one of each pair as ordinary text. The projection stays identical.
      const tr = view.state.tr
      view.state.doc.descendants((node, pos) => {
        if (node.attrs.id === 'first' || node.attrs.path === '/one/a.ts') {
          tr.insertText('@' + node.attrs.label, tr.mapping.map(pos), tr.mapping.map(pos + node.nodeSize))
        }
      })
      // Enter can flush the last DOM edit and save it before React renders again.
      act(() => {
        view.dispatch(tr)
        fireEvent.keyDown(editor, { key: 'Enter' })
      })
      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      const reopened = screen.getByLabelText('Queued message text')
      expect(reopened.querySelectorAll('[data-mention-label]')).toHaveLength(2)
      const nextView = getComposerViewForTesting(reopened)!
      act(() => nextView.dispatch(nextView.state.tr.insertText('review ', 1)))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      fireEvent.click(screen.getByRole('button', { name: 'Guide now' }))
      expect(frames()).toEqual([{
        type: 'user_message', content: 'review @same @same @same @a.ts @"/two/a.ts"', attachments: [],
        sessionReferences: [{ sessionId: 'second' }],
      }])
    })

    it('edits the last pill after an unacknowledged ACP upload returns for manual retry', async () => {
      useChatStore.setState({ sessions: { [sessionId]: { ...session(), antigravity: { state: 'active' } } } })
      useChatStore.getState().setComposerDraft(sessionId, {
        input: '@a.ts @same ',
        mentions: [
          { label: 'a.ts', path: '/repo/a.ts', isDirectory: false, tokenOrdinal: 0 },
          { kind: 'session', label: 'same', id: 'prior', path: '', isDirectory: false, tokenOrdinal: 0 },
        ],
        attachments: [{ id: 'upload', name: 'keep.txt', type: 'file', path: '/repo/keep.txt' }],
      })
      await act(async () => { render(<ChatInput compact />) })
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      await complete()
      expect(frames()[0].attachmentRequestId).toBeTruthy()
      act(() => useChatStore.getState().handleServerMessage(sessionId, {
        type: 'error', code: 'USER_TURN_FAILED', message: 'failed',
      }))
      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      fireEvent.keyDown(screen.getByLabelText('Queued message text'), { key: 'Backspace' })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(session().queuedUserMessages![0]!.delivery).toBe('uncertain')
      expect(frames()).toHaveLength(1)
      fireEvent.click(screen.getByRole('button', { name: 'Resend' }))
      expect(frames()[1]).toMatchObject({ content: '@"/repo/a.ts"', attachments: [{ path: '/repo/keep.txt' }] })
      expect(frames()[1].sessionReferences).toBeUndefined()
      expect(frames()[1].attachmentRequestId).not.toBe(frames()[0].attachmentRequestId)
    })

    it('budgets the edited pills and upload before replacing the queue item', async () => {
      vi.spyOn(await import('@/lib/publicAccessRuntime'), 'isPublicAccessRuntime').mockReturnValue(true)
      const prefix = 'review the updated request '.repeat(4)
      const upload = { type: 'file' as const, name: 'notes.txt', data: '' }
      const frame = { type: 'user_message', content: prefix + '@same', attachments: [upload] }
      // The literal label fits exactly. The same visible text with a session ID exceeds the limit.
      const remaining = 1024 * 1024 - new TextEncoder().encode(JSON.stringify(frame)).length
      useChatStore.getState().setComposerDraft(sessionId, {
        input: '@same',
        mentions: [{ kind: 'session', label: 'same', id: 'prior', path: '', isDirectory: false, tokenOrdinal: 0 }],
        attachments: [{ ...upload, id: 'upload', data: 'x'.repeat(remaining) }],
      })
      await act(async () => { render(<ChatInput compact />) })
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      const editor = screen.getByLabelText('Queued message text')
      const view = getComposerViewForTesting(editor)!
      act(() => view.dispatch(view.state.tr.insertText(prefix, 1)))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(editor).toHaveTextContent(frame.content)
      expect(session().queuedUserMessages![0]!.content).toBe('@same')
      expect(session().queuedUserMessages![0]!.sessionReferences).toEqual([{ sessionId: 'prior' }])
      setQueuedPromptText(frame.content)
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(editor).not.toBeInTheDocument()
      await complete()
      expect(frames()[0].content).toBe(frame.content)
      expect(frames()[0].sessionReferences).toBeUndefined()
    })

    it('preserves the independent upload, original workspace context and team wrapper after replacing an inline skill', async () => {
      dismissAgentTeamsNotice()
      useWorkspaceChatContextStore.getState().addReference(sessionId, {
        kind: 'code-selection', path: 'src/a.ts', absolutePath: '/repo/src/a.ts', name: 'a.ts', lineStart: 4, quote: 'const a = 1',
      })
      useChatStore.getState().setComposerDraft(sessionId, {
        input: 'old @inspect',
        mentions: [{ kind: 'skill', id: 'inspect', label: 'inspect', modelText: 'Run inspect', path: '', isDirectory: false, tokenOrdinal: 0 }],
        attachments: [{ id: 'upload', name: 'keep.txt', type: 'file', path: '/repo/keep.txt' }],
      })
      render(<ChatInput compact />)
      fireEvent.click(screen.getByLabelText('Open composer tools'))
      fireEvent.click(await screen.findByRole('option', { name: /Agent Teams/ }))
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      const queued = session().queuedUserMessages![0]!
      const context = 'Referenced workspace context:\n@"src/a.ts:L4":\n```typescript\nconst a = 1\n```'
      expect(queued.content).toBe(withAgentTeamRequest(context + '\n\nold Run inspect'))
      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      setQueuedPromptText('new prompt')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(session().queuedUserMessages![0]!.displayAttachments).toEqual(queued.displayAttachments)
      await complete()
      expect(frames()).toEqual([{
        type: 'user_message', content: withAgentTeamRequest(context + '\n\nnew prompt'),
        attachments: [
          expect.objectContaining({ path: '/repo/keep.txt' }),
          expect.objectContaining({ path: '/repo/src/a.ts', quote: 'const a = 1' }),
        ],
      }])
    })

    it.each(['completion', 'manual retry'])('drops replaced instructions and session references on %s', async (route) => {
      if (route === 'manual retry') {
        useChatStore.setState({ sessions: { [sessionId]: { ...session(), antigravity: { state: 'active' } } } })
      }
      mocks.listSessionReferences.mockResolvedValue({ sessions: [
        { sessionId: 'prior', title: 'Auth review', cwd: '/other', status: 'idle', updatedAt: 1 },
      ] })
      mocks.search.mockResolvedValue({
        currentPath: '/repo', parentPath: '/', query: 'main',
        entries: [{ name: 'main.ts', path: '/repo/src/main.ts', isDirectory: false }],
      })
      render(<ChatInput compact />)
      setComposerText('delete @main', 12)
      fireEvent.click(await screen.findByRole('option', { name: /main\.ts/ }))
      const view = getComposerView()
      setComposerSelection(getComposerText().length)
      act(() => view.dispatch(view.state.tr.insertText('@Auth')))
      fireEvent.click(await screen.findByRole('option', { name: 'Auth review' }))
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      const queued = session().queuedUserMessages![0]!
      expect(queued).toMatchObject({
        content: 'delete @"/repo/src/main.ts" @Auth review', sessionReferences: [{ sessionId: 'prior' }],
      })
      if (route === 'manual retry') {
        fireEvent.click(screen.getByRole('button', { name: 'Guide now' }))
        act(() => useChatStore.getState().handleServerMessage(sessionId, {
          type: 'error', code: 'RUNTIME_BUSY', guideId: queued.id, message: 'busy',
        }))
      }

      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      setQueuedPromptText('new prompt')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await complete()
      if (route === 'manual retry') {
        expect(frames()).toHaveLength(1)
        act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'status', state: 'thinking' }))
        fireEvent.click(screen.getByRole('button', { name: 'Resend' }))
        expect(frames()[1].guideId).toBeTruthy()
        expect(frames()[1].guideId).not.toBe(queued.id)
      }
      expect(frames()).toHaveLength(route === 'manual retry' ? 2 : 1)
      expect.soft(frames().at(-1).content).toBe('new prompt')
      expect(frames().at(-1).sessionReferences).toBeUndefined()
    })
  })

  it('edits and deletes queued prompts without sending them', async () => {
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'assistant-stream', type: 'assistant_text', content: 'working', timestamp: 1 }],
          chatState: 'streaming',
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
          elapsedSeconds: 12,
          statusVerb: '',
          slashCommands: [],
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })

    render(<ChatInput compact />)

    setComposerText('first queued draft', 18)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    fireEvent.click(screen.getByRole('button', { name: /Edit queued message/i }))
    setQueuedPromptText('edited queued draft')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.getByTestId('pending-user-message')).toHaveTextContent('edited queued draft')

    fireEvent.click(screen.getByRole('button', { name: /Delete queued message/i }))

    expect(screen.queryByTestId('pending-user-message')).not.toBeInTheDocument()
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({
      type: 'user_message',
    }))
    await finishComposerLoads()
  })

  it.each([
    ['ultracode: review the patch', true, true],
    ['Ultracode review the patch', true, true],
    ['ultracode: review the patch', false, false],
    ['> ultracode: review the patch', true, false],
    ['`ultracode` is code', true, false],
    ['ultracode = false', true, false],
    ['read ultracode.ts', true, false],
  ] as const)('sets explicit one-turn intent on %s when enabled=%s', async (content, enabled, expected) => {
    useSettingsStore.setState({ workflowKeywordTriggerEnabled: enabled })
    useSessionRuntimeStore.getState().setSelection(sessionId, { providerId: null, modelId: 'claude-opus-4-8' })
    render(<ChatInput compact />)
    setComposerText(content, content.length)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      type: 'user_message', content,
    })))
    const frame = mocks.wsSend.mock.calls.find(([, value]) => value.type === 'user_message')?.[1]
    expect(frame?.ultracode).toBe(expected ? true : undefined)
  })

  it('recovers a phone queue into the existing chat cards without draining it on restart or replacing new input', async () => {
    const frames: WorkspaceRequest[] = []
    const original = new phone.PhoneWorkspace({ postMessage: data => frames.push(JSON.parse(data)) })
    const bound = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(original)
    const store = useChatStore.getState()
    const attachments = [{ type: 'file' as const, name: 'note.md', data: 'data:text/plain;base64,YQ==' }]
    const id = store.queueUserMessage(sessionId, { content: 'first', displayContent: 'first', attachments, displayAttachments: attachments })
    store.queueUserMessage(sessionId, { content: 'second', displayContent: 'second' })
    expect(store.updateQueuedUserMessage(sessionId, id, 'edited')).toBe(true)
    const frame = frames.at(-1)
    if (frame?.type !== 'sessionQueue' || !frame.value) throw Error('message queue not saved')
    const host = new phone.PhoneWorkspace({ postMessage: data => frames.push(JSON.parse(data)) })
    bound.mockReturnValue(host)
    const starting = host.start()
    window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      type: 'welcome', name: 'phone', projectRoot: '/project', queues: { [sessionId]: frame.value },
    }) }))
    await starting
    try {
      useChatStore.setState({ sessions: {} })
      await act(async () => store.connectToSession(sessionId))
      useChatStore.setState(state => ({ sessions: { [sessionId]: {
        ...state.sessions[sessionId]!, connectionState: 'connected', connectionSnapshotReady: true,
        chatState: 'streaming', historyStatus: 'ready',
      } } }))
      render(<ChatInput compact sessionId={sessionId} />)
      const first = () => within(screen.getAllByTestId('pending-user-message')[0]!)
      expect(first().getByText('edited')).toBeVisible()
      expect(first().getByRole('button', { name: 'Send' })).toBeDisabled()
      act(() => store.handleServerMessage(sessionId, { type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } }))
      const sent = () => mocks.wsSend.mock.calls.filter(([, message]) => message.type === 'user_message')
      expect(sent()).toEqual([])
      await waitFor(() => expect(first().getByRole('button', { name: 'Send' })).toBeEnabled())
      setComposerText('keep this new input')
      const send = () => fireEvent.click(first().getByRole('button', { name: 'Send' }))
      vi.mocked(wsManager.isSynchronized).mockReturnValueOnce(false)
      send()
      expect(sent()).toEqual([])
      send()
      expect(sent()).toEqual([[sessionId, expect.objectContaining({ content: 'edited', attachments })]])
      expect(getComposerText()).toBe('keep this new input')
      expect(host.getQueue(sessionId)?.map(item => item.content)).toEqual(['second'])
      fireEvent.click(first().getByRole('button', { name: 'Delete queued message' }))
      expect(host.getQueue(sessionId)).toBeUndefined()
      expect(frames).toContainEqual({ type: 'sessionQueue', sessionId, value: null })
      expect(host.getSessionDraft(sessionId)?.input).toBe('keep this new input')
    } finally {
      window.dispatchEvent(new Event('pagehide'))
    }
  })

  it('sends a queued prompt as the next tail message when the running turn completes', async () => {
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'assistant-stream', type: 'assistant_text', content: 'working', timestamp: 1 }],
          chatState: 'streaming',
          connectionState: 'connected',
          streamingText: 'done now',
          streamingToolInput: '',
          activeToolUseId: null,
          activeToolName: null,
          activeThinkingId: null,
          pendingPermission: null,
          pendingComputerUsePermission: null,
          tokenUsage: { input_tokens: 0, output_tokens: 0 },
          streamingResponseChars: 0,
          elapsedSeconds: 12,
          statusVerb: '',
          slashCommands: [],
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })

    render(<ChatInput compact />)

    setComposerText('continue after completion', 25)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    expect(screen.getByTestId('pending-user-message')).toHaveTextContent('continue after completion')
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({
      type: 'user_message',
    }))

    act(() => {
      useChatStore.getState().handleServerMessage(sessionId, {
        type: 'message_complete',
        usage: { input_tokens: 1, output_tokens: 2 },
      })
    })

    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: 'continue after completion',
      attachments: [],
    })
    expect(useChatStore.getState().sessions[sessionId]?.messages).toMatchObject([
      { type: 'assistant_text', content: 'workingdone now' },
      { type: 'user_text', content: 'continue after completion' },
    ])
    await finishComposerLoads()
  })

  it('retains the draft after Antigravity fails until Claude is confirmed', () => {
    render(<ChatInput />)
    setComposerText('keep me', 7)
    act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'antigravity_session', state: 'failed' }))
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(getComposerText()).toBe('keep me')
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
    act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'cli_runtime_applied', cliRuntimeId: 'bundled' }))
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message', content: 'keep me' }))
    return finishComposerLoads()
  })

  it('keeps the selected Antigravity session when an empty composer has a worktree draft', () => {
    useSessionStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, messageCount: 0 })) }))
    useChatStore.setState(state => ({ sessions: { [sessionId]: {
      ...state.sessions[sessionId]!, messages: [], antigravity: { state: 'active' },
      repositoryLaunchDraft: { workDir: '/repo', branch: 'main', useWorktree: true },
    } } }))
    render(<ChatInput variant="hero" />)
    expect(screen.queryByTestId('model-selector-shell')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Location:/ })).toBeNull()
    return finishComposerLoads()
  })

  it('shows branch and worktree launch controls for an empty active Git session', async () => {
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Project',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        workDir: '/repo',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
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
          elapsedTimer: null,
        },
      },
    })

    render(<ChatInput variant="hero" />)

    const panel = screen.getByTestId('chat-input-panel')
    expect(panel).toHaveClass('rounded-[var(--radius-3xl)]', 'p-3', 'glass-panel--composer')
    expect(panel).not.toHaveClass('rounded-b-none')

    // One pill in the toolbar instead of a three-button bar welded to the
    // panel's bottom edge — which is what used to square off that edge.
    const pill = await screen.findByRole('button', { name: 'Location: repo / main' })
    expect(panel).toContainElement(pill)
    // A 28px toolbar control like its neighbours, not a bordered pill.
    expect(pill).toHaveClass('h-7')
    expect(screen.queryByText('Select a project...')).not.toBeInTheDocument()

    await openLocationMenu()
    const menu = await screen.findByRole('menu', { name: 'Location' })
    expect(within(menu).getByRole('menuitem', { name: /Branch/ })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitemradio', { name: /Current worktree/ })).toHaveAttribute('aria-checked', 'true')
    expect(within(menu).getByRole('menuitemradio', { name: /Isolated worktree/ })).toBeInTheDocument()
  })

  // Sending the first message used to move the run location from inside the
  // panel to a chip below it. It stays in the toolbar now and only loses its
  // affordances, so nothing shifts under the cursor.
  //
  // The variant here is `default` on purpose: ActiveSession renders the hero
  // composer only while the session is empty, so a live session is always the
  // default one. Asserting this against `hero` passed while the shipped
  // composer still dropped the chip below the panel.
  it('swaps the pill for a read-only chip in the same row once the session has messages', async () => {
    // beforeEach seeds one message, so this is a live session, not a draft.
    render(<ChatInput variant="default" />)

    const chip = await screen.findByTestId('run-location-readonly')
    expect(chip).toHaveTextContent('repo')
    expect(chip).toHaveTextContent('main')

    expect(screen.getByTestId('chat-input-toolbar')).toContainElement(chip)
    expect(screen.getByTestId('chat-input-panel')).toContainElement(chip)
    expect(screen.queryByTestId('run-location-outside')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Location/ })).not.toBeInTheDocument()
  })

  it('reactively uses the active session project root display name while retaining the active worktree path in context', async () => {
    const worktreePath = '/repo/.claude/worktrees/desktop-main-12345678'
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Project',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/repo',
        projectRoot: '/repo',
        workDir: worktreePath,
        workDirExists: true,
      }],
      activeSessionId: sessionId,
    })
    mocks.getGitInfo.mockResolvedValue({
      branch: 'main',
      repoName: 'repo',
      workDir: worktreePath,
      changedFiles: 0,
      worktree: {
        enabled: true,
        path: worktreePath,
        plannedPath: null,
        sourceWorkDir: '/repo',
        slug: 'desktop-main-12345678',
        branch: 'main',
      },
    })

    render(<ChatInput />)

    const chip = await screen.findByTestId('run-location-readonly')
    expect(chip).toHaveTextContent('repo')

    act(() => {
      hydrateProjectDisplayNames(
        { '/repo': 'Personal repo' },
        captureProjectDisplayNameHydrationRevision(),
      )
    })

    expect(chip).toHaveTextContent('Personal repo')

    // Once the alias takes over the label, the worktree details tooltip is the
    // only place still naming the real project root and the active worktree
    // path — the toolbar variant carries no `title` for a worktree.
    expect(chip).not.toHaveAttribute('title')
    fireEvent.mouseEnter(screen.getByTestId('worktree-details-trigger'))

    const tooltip = await screen.findByRole('tooltip')
    // Exact-text lookups: '/repo' is a prefix of the worktree path, so a
    // substring assertion would pass even if the project root row went missing.
    expect(within(tooltip).getByText('/repo')).toBeInTheDocument()
    expect(within(tooltip).getByText(worktreePath)).toBeInTheDocument()
  })

  // The narrow layouts never adopted the in-toolbar pill: there is no room for
  // it beside the model selector, so they keep the location on its own line
  // below the panel.
  it('keeps the run location below the panel when the composer column is narrow', async () => {
    stubComposerColumnWidth(360)

    render(<ChatInput compact />)

    const chip = await screen.findByTestId('run-location-outside')
    expect(chip).toHaveTextContent('repo')
    expect(screen.getByTestId('chat-input-panel')).not.toContainElement(chip)
    expect(screen.queryByTestId('run-location-readonly')).not.toBeInTheDocument()
  })

  // The bug this replaces: `compact` is wired to "is the workspace panel open",
  // so opening the panel dropped the location to a second line and shrank the
  // permission mode to a bare icon even on a column with room to spare — the
  // panel is resizable and the window is not fixed, so its open state says
  // nothing about the width the composer actually got.
  it('keeps the run location in the toolbar when a workspace panel leaves the column wide', async () => {
    stubComposerColumnWidth(580)

    render(<ChatInput compact />)

    const chip = await screen.findByTestId('run-location-readonly')
    expect(screen.getByTestId('chat-input-toolbar')).toContainElement(chip)
    expect(screen.queryByTestId('run-location-outside')).not.toBeInTheDocument()

    // The same width buys back the labelled permission pill.
    expect(screen.getByTestId('permission-mode-selector')).toHaveAttribute('data-compact', 'false')
  })

  // The run button's word is the cheaper thing to drop — the icon keeps its
  // `aria-label` and tooltip, while dropping the location costs a whole line
  // and the directory the turn runs in. So the label goes first, at a width
  // where keeping both would squeeze the location down to its ellipsis.
  it('keeps the same circle when it turns into the stop button mid-turn', async () => {
    // Send and stop are one control that swaps role, so the shape has to
    // survive the swap — a round send that becomes a pill on stop would move
    // the whole toolbar every time a turn starts. Only the fill and the glyph
    // change.
    stubComposerColumnWidth(700)

    render(<ChatInput compact />)

    const send = screen.getByRole('button', { name: 'Run' })
    expect(send).toHaveClass('rounded-full', 'h-8', 'w-8')
    // Terracotta is the send key's alone.
    expect(send).toHaveClass('bg-[var(--color-brand)]')
    expect(send.querySelector('[data-icon="send"]')).toBeInTheDocument()

    await act(async () => {
      useChatStore.setState({
        sessions: {
          ...useChatStore.getState().sessions,
          [sessionId]: { ...useChatStore.getState().sessions[sessionId]!, chatState: 'streaming' },
        },
      })
    })

    const stop = screen.getByRole('button', { name: 'Stop' })
    expect(stop).toHaveClass('rounded-full', 'h-8', 'w-8')
    // Mid-turn the same circle turns ink with a filled square — a running turn
    // must not read as the error-red danger button.
    expect(stop).toHaveClass('bg-[var(--color-btn-primary-bg)]')
    expect(stop).not.toHaveClass('bg-[var(--color-error)]')
    expect(stop.querySelector('[data-icon="stop"]')).toBeInTheDocument()
    expect(stop).not.toBeDisabled()
  })

  it.each(['local_agent', 'remote_agent'])('keeps Run available alongside Stop for an idle session with a running %s', (taskType) => {
    useChatStore.setState({
      sessions: {
        ...useChatStore.getState().sessions,
        [sessionId]: {
          ...useChatStore.getState().sessions[sessionId]!,
          chatState: 'idle',
          backgroundAgentTasks: {
            agent: {
              taskId: 'agent',
              taskType,
              status: 'running',
              startedAt: 1,
              updatedAt: 1,
            },
          },
        },
      },
    })

    render(<ChatInput compact />)

    setComposerText('continue while the agent runs', 29)

    const run = screen.getByRole('button', { name: 'Run' })
    const stop = screen.getByRole('button', { name: 'Stop' })
    expect(run).not.toBeDisabled()
    expect(stop).not.toBeDisabled()

    fireEvent.click(stop)
    fireEvent.click(run)

    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, { type: 'stop_generation' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: 'continue while the agent runs',
      attachments: [],
    })
    return finishComposerLoads()
  })

  it('keeps the rendered pending addition when another window approves during a foreground Stop click', () => {
    const leaderRuntime = { providerId: 'fake-provider', modelId: 'fake-model' }
    const team = { incarnationId: 'team', planId: 'addition', parentPlanId: 'original' }
    const plan: TeamPlanRecord = {
      ...team, schemaVersion: 1, sessionId, teamName: 'review', revision: 3, state: 'review_pending',
      workDir: '/repo', createdAt: 1, updatedAt: 2, leaderRuntime, members: [], tasks: [],
    }
    const entry = { plan, loading: false, busy: false, error: null, conflict: false }
    useTeamPlanStore.setState({ bySession: { [sessionId]: entry } })
    vi.spyOn(useTeamPlanStore.getState(), 'refresh').mockResolvedValue()
    const chat = useChatStore.getState()
    chat.handleServerMessage(sessionId, { type: 'status', state: 'thinking', stopTurnId: 'turn' })
    render(<ChatInput compact />)
    const button = screen.getByRole('button', { name: 'Stop' })
    const approval = { requestId: 'approve-writer', revision: 3 }
    button.addEventListener('click', () => {
      useTeamPlanStore.setState({ bySession: { [sessionId]: { ...entry, plan: {
        ...plan, state: 'running', revision: 5,
        approvedSnapshot: { ...approval, approvedAt: 3, leaderRuntime, members: [], tasks: [] },
      } } } })
    }, { once: true })
    fireEvent.click(button)
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'stop_generation', target: { sessionId, turnId: 'turn', team: { ...team, approval: null } },
    })
    act(() => chat.handleServerMessage(sessionId, { type: 'error', code: 'STOP_TARGET_CHANGED', message: 'Changed' }))
    expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'stop_generation')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(mocks.wsSend).toHaveBeenLastCalledWith(sessionId, {
      type: 'stop_generation', target: { sessionId, turnId: 'turn', team: { ...team, approval } },
    })
    return finishComposerLoads()
  })

  it.each(['launching', 'running'] as const)('offers Stop for an approved %s team with an idle lead and no background-agent notification', state => {
    const leaderRuntime = { providerId: 'fake-provider', modelId: 'fake-model' }
    const plan: TeamPlanRecord = {
      schemaVersion: 1, planId: 'approved-plan', sessionId, teamName: 'approved-team',
      incarnationId: 'incarnation', revision: 2, state, workDir: '/repo', createdAt: 1, updatedAt: 2,
      leaderRuntime, members: [], tasks: [],
      approvedSnapshot: { requestId: 'approve', revision: 1, approvedAt: 2, leaderRuntime, members: [], tasks: [] },
    }
    const entry = { plan, loading: false, busy: false, error: null, conflict: false }
    // Team process workers do not create local_agent/remote_agent notifications.
    expect(useChatStore.getState().sessions[sessionId]!.chatState).toBe('idle')
    expect(useChatStore.getState().sessions[sessionId]!.backgroundAgentTasks ?? {}).toEqual({})
    useTeamPlanStore.setState({ bySession: { other: { ...entry, plan: { ...plan, sessionId: 'other' } } } })
    render(<ChatInput compact />)
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()

    act(() => { useTeamPlanStore.setState({ bySession: { [sessionId]: entry } }) })
    expect(screen.getByRole('button', { name: 'Run' })).toBeInTheDocument()
    const button = screen.getByRole('button', { name: 'Stop' })
    button.addEventListener('click', () => {
      useTeamPlanStore.setState({ bySession: { [sessionId]: { ...entry, plan: {
        ...plan, revision: 6, approvedSnapshot: { ...plan.approvedSnapshot!, requestId: 'retry', revision: 5 },
      } } } })
    }, { once: true })
    fireEvent.click(button)
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'stop_generation',
      target: {
        sessionId, turnId: null,
        team: { incarnationId: plan.incarnationId, planId: plan.planId, approval: { requestId: 'approve', revision: 1 } },
      },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'stop_generation')).toHaveLength(1)

    act(() => { useTeamPlanStore.setState({ bySession: { [sessionId]: { ...entry, plan: { ...plan, state: 'interrupted' } } } }) })
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
    return finishComposerLoads()
  })

  it('stops offering Stop once Stop has paused every member of a running team', () => {
    const plan: TeamPlanRecord = {
      schemaVersion: 1, planId: 'approved-plan', sessionId, teamName: 'approved-team',
      incarnationId: 'incarnation', revision: 2, state: 'running', workDir: '/repo', createdAt: 1, updatedAt: 2,
      leaderRuntime: { providerId: 'fake-provider', modelId: 'fake-model' }, members: [], tasks: [],
    }
    useTeamPlanStore.setState({ bySession: { [sessionId]: { plan, loading: false, busy: false, error: null, conflict: false } } })
    const showTeam = (readerActivity: TeamMember['activity']) => {
      const team: TeamDetail = {
        name: 'approved-team',
        leadAgentId: 'team-lead@approved-team',
        leadSessionId: sessionId,
        members: [
          // The lead's own row never says whether the team still runs.
          { agentId: 'team-lead@approved-team', name: 'team-lead', role: 'team-lead', status: 'idle' },
          { agentId: 'reader@approved-team', name: 'reader', role: 'reader', status: 'idle', activity: readerActivity },
          { agentId: 'writer@approved-team', name: 'writer', role: 'writer', status: 'completed', activity: 'exited' },
        ],
      }
      useTeamStore.setState({
        workbenchesBySession: {
          [sessionId]: { teamName: team.name, loading: false, error: null, snapshots: [{ version: '1', generatedAt: '', team, tasks: [], messages: [] }] },
        },
      })
    }
    act(() => showTeam('active'))
    render(<ChatInput compact />)
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()

    // The plan stays running while paused, so only the members tell that
    // nothing is left to stop; a Stop button here invites endless clicking.
    act(() => showTeam('stopped'))
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()

    act(() => showTeam('idle'))
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
    return finishComposerLoads()
  })

  it.each(['local_bash', 'dream'])('does not turn Run into Stop for a running %s task', (taskType) => {
    useChatStore.setState({
      sessions: {
        ...useChatStore.getState().sessions,
        [sessionId]: {
          ...useChatStore.getState().sessions[sessionId]!,
          chatState: 'idle',
          backgroundAgentTasks: {
            task: {
              taskId: 'task',
              taskType,
              status: 'running',
              startedAt: 1,
              updatedAt: 1,
            },
          },
        },
      },
    })

    render(<ChatInput compact />)

    expect(screen.getByRole('button', { name: 'Run' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
    return finishComposerLoads()
  })

  // This used to assert that the run button shed its label before the location
  // moved. The button has no label to shed any more — it is one round icon at
  // every width — so what needs pinning is that it does *not* change with the
  // column, leaving the location as the only thing that degrades (next test).
  it('keeps the send button a fixed circle as the column narrows', async () => {
    const column = stubComposerColumnWidth(700)

    render(<ChatInput compact />)

    expect(await screen.findByTestId('run-location-readonly')).toBeInTheDocument()
    const wide = screen.getByRole('button', { name: 'Run' })
    expect(wide).not.toHaveTextContent('Run')
    expect(wide).toHaveClass('rounded-full', 'h-8', 'w-8')

    column.resizeTo(580)

    expect(screen.getByTestId('run-location-readonly')).toBeInTheDocument()
    const narrow = screen.getByRole('button', { name: 'Run' })
    expect(narrow).not.toHaveTextContent('Run')
    expect(narrow).toHaveClass('rounded-full', 'h-8', 'w-8')
  })

  it('moves the run location out of the toolbar as the column is dragged narrow', async () => {
    const column = stubComposerColumnWidth(580)

    render(<ChatInput compact />)

    expect(await screen.findByTestId('run-location-readonly')).toBeInTheDocument()

    column.resizeTo(360)

    expect(await screen.findByTestId('run-location-outside')).toBeInTheDocument()
    expect(screen.queryByTestId('run-location-readonly')).not.toBeInTheDocument()
    expect(screen.getByTestId('permission-mode-selector')).toHaveAttribute('data-compact', 'true')

    column.resizeTo(580)

    expect(await screen.findByTestId('run-location-readonly')).toBeInTheDocument()
    expect(screen.queryByTestId('run-location-outside')).not.toBeInTheDocument()
  })

  it('keeps the full card beside a panel until the column actually narrows', async () => {
    const column = stubComposerColumnWidth(580)

    render(<ChatInput compact />)

    await screen.findByTestId('run-location-readonly')
    const panel = screen.getByTestId('chat-input-panel')
    expect(panel).toHaveClass('rounded-[var(--radius-3xl)]', 'p-3')
    expect(screen.getByTestId('chat-input-toolbar')).toHaveClass('pt-1.5')
    expect(screen.getByTestId('chat-input-toolbar').className).not.toMatch(/-m[xy]-\d/)

    column.resizeTo(360)
    expect(panel).toHaveClass('rounded-[var(--radius-xl)]', 'p-2')
    column.resizeTo(580)
    expect(panel).toHaveClass('rounded-[var(--radius-3xl)]', 'p-3')
  })

  it('uses the persisted message count to keep reopened sessions in context mode while history loads', async () => {
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Project',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 2,
        projectPath: '/repo',
        workDir: '/repo',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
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
          elapsedTimer: null,
        },
      },
    })

    render(<ChatInput variant="hero" />)

    expect(await screen.findByText('repo')).toBeInTheDocument()
    expect(screen.getByText('main')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Select branch:/ })).not.toBeInTheDocument()
    expect(screen.queryByText('Current worktree')).not.toBeInTheDocument()
  })

  it('starts an empty active session on the selected branch without an isolated worktree', async () => {
    let resolveCreate!: (value: { sessionId: string; workDir: string }) => void
    mocks.create.mockReturnValueOnce(new Promise((resolve) => {
      resolveCreate = resolve
    }))
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Project',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        workDir: '/repo',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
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
          elapsedTimer: null,
        },
      },
    })

    render(<ChatInput variant="hero" />)

    await openBranchList()
    fireEvent.click(await screen.findByRole('option', { name: /feature\/a/ }))
    setComposerText('run on feature branch', 21)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    await waitFor(() => {
      expect(mocks.create).toHaveBeenCalledWith({
        workDir: '/repo',
        repository: { branch: 'feature/a', worktree: false },
      })
    })

    // Session creation can take seconds. The click must cross the store
    // boundary immediately so the transcript can replace its empty hero with
    // a live placeholder before the new session id exists.
    expect(useChatStore.getState().sessions[sessionId]?.isPreparingTurn).toBe(true)

    resolveCreate({ sessionId: 'created-direct', workDir: '/repo' })

    await waitFor(() => {
      expect(mocks.wsSend).toHaveBeenCalledWith('created-direct', {
        type: 'user_message',
        content: 'run on feature branch',
        attachments: [],
      })
    })
    expect(useChatStore.getState().sessions['created-direct']?.isPreparingTurn).toBe(false)
    expect(mocks.discardPlaceholder).toHaveBeenCalledWith(sessionId)
    expect(mocks.delete).not.toHaveBeenCalled()
  })

  it('launches on a branch created from the picker instead of falling back to the current branch', async () => {
    const headCommit = 'a'.repeat(40)
    const initialContext = {
      ...okRepositoryContext(),
      headCommit,
      dirty: true,
      branches: okRepositoryContext().branches.map((branch) => ({ ...branch, commit: headCommit })),
    }
    const createdContext = {
      ...initialContext,
      branches: [
        ...initialContext.branches,
        {
          name: 'qa/launch-picker',
          current: false,
          local: true,
          remote: false,
          checkedOut: false,
          commit: headCommit,
        },
      ],
    }
    mocks.getRepositoryContext.mockResolvedValue(initialContext)
    mocks.createRepositoryBranch.mockImplementation(() => new Promise((resolve) => {
      window.setTimeout(() => resolve({
        branch: 'qa/launch-picker',
        baseRef: 'main',
        context: createdContext,
      }), 0)
    }))
    mocks.create.mockResolvedValueOnce({ sessionId: 'created-picker-branch', workDir: '/repo' })
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Project',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        workDir: '/repo',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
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
          elapsedTimer: null,
        },
      },
    })

    render(
      <StrictMode>
        <ChatInput variant="hero" />
      </StrictMode>,
    )

    await openBranchList()
    fireEvent.click(screen.getByRole('button', { name: 'Create branch…' }))
    fireEvent.change(await screen.findByLabelText('Branch name'), {
      target: { value: 'qa/launch-picker' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    expect(await screen.findByRole('button', { name: 'Location: repo / qa/launch-picker' }))
      .toBeInTheDocument()
    expect(useChatStore.getState().sessions[sessionId]?.repositoryLaunchDraft?.branch)
      .toBe('qa/launch-picker')
    expect(screen.queryByRole('status', { name: /Uncommitted changes/ })).not.toBeInTheDocument()

    setComposerText('show the current branch', 23)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    await waitFor(() => {
      expect(mocks.create).toHaveBeenCalledWith({
        workDir: '/repo',
        repository: { branch: 'qa/launch-picker', worktree: false },
      })
    })
    expect(mocks.wsSend).toHaveBeenCalledWith('created-picker-branch', {
      type: 'user_message',
      content: 'show the current branch',
      attachments: [],
    })
  })

  it('preserves explicit permission mode when replacing an empty session for branch launch', async () => {
    mocks.create.mockResolvedValueOnce({ sessionId: 'created-permission', workDir: '/repo' })
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Project',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        workDir: '/repo',
        workDirExists: true,
        permissionMode: 'acceptEdits',
      }],
      activeSessionId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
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
          elapsedTimer: null,
        },
      },
    })

    render(<ChatInput variant="hero" />)

    await openBranchList()
    fireEvent.click(await screen.findByRole('option', { name: /feature\/a/ }))
    setComposerText('run with preserved permissions', 30)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    await waitFor(() => {
      expect(mocks.create).toHaveBeenCalledWith({
        workDir: '/repo',
        repository: { branch: 'feature/a', worktree: false },
        permissionMode: 'acceptEdits',
      })
    })
    expect(mocks.wsSend).toHaveBeenCalledWith('created-permission', {
      type: 'user_message',
      content: 'run with preserved permissions',
      attachments: [],
    })
  })

  // An empty chat can wait for its first message while the checkout moves (a
  // `git switch` in a terminal), and the server switches the checkout to any
  // launch branch that is not the current one. A branch the controls chose on
  // their own has to follow the repository, not be launched as it was.
  describe('a launch branch chosen for the user while the chat waited', () => {
    function seedEmptySession(repositoryLaunchDraft?: RepositoryLaunchDraftState) {
      useSessionStore.setState({
        sessions: [{
          id: sessionId,
          title: 'Project',
          createdAt: '2026-05-01T00:00:00.000Z',
          modifiedAt: '2026-05-01T00:00:00.000Z',
          messageCount: 0,
          projectPath: '/repo',
          workDir: '/repo',
          workDirExists: true,
        }],
        activeSessionId: sessionId,
      })
      useChatStore.setState({
        sessions: {
          [sessionId]: {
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
            elapsedTimer: null,
            ...(repositoryLaunchDraft ? { repositoryLaunchDraft } : {}),
          },
        },
      })
    }

    /** The repository after `git switch feature/a` in a terminal. */
    function movedToFeatureA() {
      const context = okRepositoryContext()
      return {
        ...context,
        currentBranch: 'feature/a',
        branches: context.branches.map((branch) => ({
          ...branch,
          current: branch.name === 'feature/a',
          checkedOut: branch.name === 'feature/a',
        })),
      }
    }

    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>(finish => { resolve = finish })
      return { promise, resolve }
    }

    function returnedPhoneDraft(team = false) {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      const { agentTeamsEnabled } = useSettingsStore.getState()
      onTestFinished(() => {
        vi.mocked(wsManager.onConnectionState).mockReset()
        useSettingsStore.setState({ agentTeamsEnabled })
      })
      useSettingsStore.setState({ agentTeamsEnabled: true })
      seedEmptySession()
      vi.mocked(wsManager.onConnectionState).mockImplementation((_id, handler) => {
        handler('connected')
        return () => {}
      })
      workspace.transferFirstDraft(sessionId, {
        input: 'review the change', attachments: [{ name: 'notes.md', type: 'file', id: 'notes', data: 'data:text/plain;base64,YQ==' }],
        workDir: '/repo', team,
      }, '/repo', 'review the change', { branch: 'main', worktree: false })
      workspace.restoreFirstDraft(sessionId)
      return workspace
    }

    it.each(['saved', 'quota', 'network', 'edit', 'other target'] as const)(
      'waits for a durable Android retry on the same session (%s)', async outcome => {
        const workspace = returnedPhoneDraft()
        workspace.projectRoot = '/repo'
        workspace.durableDrafts = true
        const commit = deferred<boolean>()
        const flush = vi.spyOn(workspace, 'flushDrafts').mockImplementation(() => commit.promise)
        const view = render(<ChatInput variant="hero" />)
        const run = await screen.findByRole('button', { name: 'Run' })
        fireEvent.click(run)
        fireEvent.click(run)
        await waitFor(() => expect(flush).toHaveBeenCalledOnce())
        const sent = () => mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
        expect(sent()).toEqual([])
        expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('review the change')
        if (outcome === 'network') window.dispatchEvent(new Event('offline'))
        if (outcome === 'edit') workspace.saveSessionDraft(sessionId, { input: 'revised', attachments: [] })
        if (outcome === 'other target') vi.mocked(phone.getPhoneWorkspace).mockReturnValue(null)
        await act(async () => commit.resolve(outcome !== 'quota'))
        expect(mocks.create).not.toHaveBeenCalled()
        if (outcome === 'saved') {
          expect(sent()).toEqual([[sessionId, expect.objectContaining({ content: 'review the change' })]])
          expect(getComposerText()).toBe('')
        } else {
          expect(sent()).toEqual([])
          if (outcome === 'other target') return
          if (outcome === 'quota') expect(useUIStore.getState().toasts.at(-1)?.message).toBe(t('chat.phoneDraftSaveFailed'))
          expect(workspace.getPendingFirstDraft(sessionId)).toBeUndefined()
          expect(workspace.getSessionDraft(sessionId)).toMatchObject({
            input: outcome === 'edit' ? 'revised' : 'review the change', retryFirstSend: true,
          })
          expect(useChatStore.getState().sessions[sessionId]?.isPreparingTurn).toBe(false)
          if (outcome === 'edit') {
            view.unmount()
            await act(async () => { render(<ChatInput variant="hero" />) })
            expect(getComposerText()).toBe('revised')
            expect(screen.queryByText('notes.md')).toBeNull()
            expect(sent()).toEqual([])
          }
        }
      },
    )

    it.each(['matched', 'new key', 'reselected', 'offline', 'host switch'] as const)(
      'keeps a paired account retry bound through confirmation and native storage (%s)', async outcome => {
        const workspace = returnedPhoneDraft()
        workspace.remote = true
        workspace.durableDrafts = true
        const commit = deferred<boolean>()
        const flush = vi.spyOn(workspace, 'flushDrafts').mockReturnValue(commit.promise)
        const previous = useProviderStore.getState()
        const runtime = useSessionRuntimeStore.getState()
        const saved = localStorage.getItem('agentmates-session-runtime')
        onTestFinished(() => {
          useProviderStore.setState(previous, true)
          useSessionRuntimeStore.setState(runtime, true)
          if (saved === null) localStorage.removeItem('agentmates-session-runtime')
          else localStorage.setItem('agentmates-session-runtime', saved)
        })
        const provider = {
          id: 'line', name: 'Dedicated', presetId: 'custom', apiKey: '', hasApiKey: true,
          apiFormat: 'anthropic' as const, baseUrl: 'https://fixture.invalid', hasModelCatalog: false,
          accountRoute: 'dedicated-key' as const, editRevision: 'selected-key',
          models: { main: 'chosen', haiku: '', sonnet: '', opus: '' },
        }
        useProviderStore.setState({ providers: [provider], hasLoadedProviders: true, activeId: provider.id })
        const selected = { providerId: provider.id, modelId: provider.models.main }
        runtime.setSelection(sessionId, selected)
        const chat = useChatStore.getState()
        const sent = () => mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
        await act(async () => { render(<ChatInput variant="hero" />) })
        const run = screen.getByRole('button', { name: 'Run' })
        if (outcome === 'host switch') {
          const next = new phone.PhoneWorkspace({ postMessage: vi.fn() })
          mocks.wsSend.mockImplementationOnce(() => {
            endConnection()
            vi.mocked(phone.getPhoneWorkspace).mockReturnValue(next)
            chat.setComposerDraft(sessionId, { input: 'other host', attachments: [] })
          })
          await act(async () => { fireEvent.click(run) })
          expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({ type: 'set_runtime_config' }))
          expect(chat.getSession(sessionId).composerDraft?.input).toBe('other host')
          expect(chat.getSession(sessionId).isPreparingTurn).not.toBe(true)
          expect(flush).not.toHaveBeenCalled()
          return
        }
        await act(async () => { fireEvent.click(run) })
        expect(run).toBeDisabled()
        fireEvent.click(run)
        expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({
          type: 'set_runtime_config', ...selected, preserveProvider: true, editRevision: 'selected-key',
        }))
        const { runtimeRequestId } = mocks.wsSend.mock.calls[0]![1]
        const snapshot = { type: 'runtime_config_applied' as const, ...selected, configVersion: 1 }
        await act(async () => { chat.handleServerMessage(sessionId, snapshot) })
        expect(flush).not.toHaveBeenCalled()
        expect(workspace.getSessionDraft(sessionId)?.retryFirstSend).toBe(true)
        await act(async () => { chat.handleServerMessage(sessionId, { ...snapshot, runtimeRequestId }) })
        expect(flush).toHaveBeenCalledOnce()
        expect(sent()).toEqual([])
        await act(async () => {
          if (outcome === 'new key') useProviderStore.setState({ providers: [{ ...provider, editRevision: 'new-key' }] })
          if (outcome === 'reselected') runtime.setSelection(sessionId, { ...selected })
          if (outcome === 'offline') window.dispatchEvent(new Event('offline'))
          commit.resolve(true)
        })
        if (outcome === 'matched') {
          expect(sent()).toMatchObject([[sessionId, {
            content: 'review the change', runtimeRequestId, attachments: [{ name: 'notes.md' }],
          }]])
          expect(getComposerText()).toBe('')
        } else {
          expect(sent()).toEqual([])
          expect(getComposerText()).toBe('review the change')
          expect(workspace.getSessionDraft(sessionId)).toMatchObject({
            input: 'review the change', retryFirstSend: true, attachments: [{ name: 'notes.md' }],
          })
        }
      },
    )

    async function pickOtherFolder() {
      mocks.dialogOpen.mockResolvedValueOnce('/other')
      await openLocationMenu()
      fireEvent.click(await screen.findByRole('menuitem', { name: /Directory/ }))
      const chooseFolder = await screen.findByRole('button', { name: /Choose a different folder/ })
      await act(async () => { fireEvent.click(chooseFolder) })
    }

    it.each(['empty', 'cleared'])('keeps the same folder request after remounting the phone editor (%s)', async initial => {
      installElectronFileHost()
      seedEmptySession()
      const frames: WorkspaceRequest[] = []
      const workspace = new phone.PhoneWorkspace({
        postMessage(data) {
          const frame: WorkspaceRequest = JSON.parse(data)
          frames.push(frame)
          if (frame.type === 'flushDrafts') {
            window.dispatchEvent(new MessageEvent('message', {
              data: JSON.stringify({ type: 'response', id: frame.id, status: 204 }),
            }))
          }
        },
      })
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      const ready = workspace.start()
      onTestFinished(() => { window.dispatchEvent(new Event('pagehide')) })
      window.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'welcome', name: 'phone', durableDrafts: true }),
      }))
      await ready
      const recovered = '0d43f2a4-c08b-45ed-82b7-380f1062afc2'
      mocks.create.mockRejectedValueOnce(new Error('reply lost')).mockResolvedValue({ sessionId: recovered, workDir: '/other' })
      const first = render(<ChatInput variant="hero" />)
      if (initial === 'cleared') setComposerText('remove me')
      await pickOtherFolder()
      await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce())
      const requestId = workspace.getSessionDraft(sessionId)?.pendingCreationId
      expect(requestId).toEqual(expect.any(String))
      expect(mocks.create).toHaveBeenCalledWith({ workDir: '/other', requestId })
      if (initial === 'cleared') setComposerText('')
      first.unmount()
      await act(async () => { render(<ChatInput variant="hero" />) })
      expect(getComposerText()).toBe('')
      expect(workspace.getSessionDraft(sessionId)).toMatchObject({ input: '', attachments: [], pendingCreationId: requestId })
      await pickOtherFolder()
      await waitFor(() => expect(useTabStore.getState().activeTabId).toBe(recovered))
      expect(mocks.create).toHaveBeenCalledTimes(2)
      expect(mocks.create).toHaveBeenLastCalledWith({ workDir: '/other', requestId, recoverOnly: true })
      expect(frames.filter(frame => frame.type === 'flushDrafts')).toHaveLength(1)
      expect(workspace.hasSessionDraft(sessionId)).toBe(false)
      expect(workspace.hasSessionDraft(recovered)).toBe(false)
      expect(mocks.discardPlaceholder).toHaveBeenCalledExactlyOnceWith(sessionId)
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it.each([false, true])('keeps the original folder receipt after a missing lookup (durable %s)', async durable => {
      installElectronFileHost()
      seedEmptySession()
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      workspace.durableDrafts = durable
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      const requestId = '6bbb1244-0a51-4db3-b8ab-12d952f351a8'
      workspace.saveSessionDraft(sessionId, { input: 'keep my work', attachments: [], pendingCreationId: requestId })
      mocks.create.mockRejectedValueOnce(new ApiError(404, { message: 'Missing receipt' }))
      render(<ChatInput variant="hero" />)
      await pickOtherFolder()
      if (durable) {
        fireEvent.click(await screen.findByRole('button', { name: t('empty.keepEditing') }))
      }
      await waitFor(() => expect(useChatStore.getState().sessions[sessionId]?.isSwitchingProject).toBe(false))
      expect(screen.queryByRole('button', { name: t('empty.createAnother') })).toBeNull()
      expect(mocks.create).toHaveBeenCalledExactlyOnceWith({ workDir: '/other', requestId, recoverOnly: true })
      expect(workspace.getSessionDraft(sessionId)?.pendingCreationId).toBe(requestId)
      expect(getComposerText()).toBe('keep my work')
      expect(mocks.discardPlaceholder).not.toHaveBeenCalled()
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it('keeps an uncertain phone retry bound to its client ID after a synchronous transport error', async () => {
      const workspace = returnedPhoneDraft()
      workspace.projectRoot = '/repo'
      workspace.durableDrafts = true
      vi.spyOn(workspace, 'flushDrafts').mockResolvedValue(true)
      const clientMessageId = 'b17aede5-d6b4-4846-923b-ff72595ac940'
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce(clientMessageId)
      mocks.wsSend.mockImplementationOnce(() => { throw new Error('receipt lost') })
      const view = render(<ChatInput compact />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({
        type: 'user_message', clientMessageId, content: 'review the change',
      }))
      expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('review the change')
      expect(workspace.getSessionDraft(sessionId)).toBeUndefined()
      expect(getComposerText()).toBe('')
      setComposerText('new input')
      view.unmount()
      await act(async () => { render(<ChatInput compact />) })
      expect(getComposerText()).toBe('new input')
      expect(workspace.getPendingFirstDraft(sessionId)?.input).toBe('review the change')
      expect(mocks.wsSend).toHaveBeenCalledOnce()
      expect(mocks.create).not.toHaveBeenCalled()
    })

    it('recovers a missing folder-switch response without moving the Android draft twice', async () => {
      installElectronFileHost()
      const workspace = returnedPhoneDraft(true)
      const recovered = '76c0373b-fa46-45df-b9a1-337b33615cdd'
      workspace.durableDrafts = true
      vi.spyOn(workspace, 'flushDrafts').mockResolvedValue(true)
      mocks.create.mockRejectedValueOnce(new Error('reply lost'))
        .mockResolvedValueOnce({ sessionId: recovered, workDir: '/other' })
      mocks.getRepositoryContext.mockImplementation(async (workDir: string) => ({
        ...okRepositoryContext(), workDir, repoRoot: workDir, repoName: workDir.slice(1),
      }))
      render(<ChatInput variant="hero" />)
      await pickOtherFolder()
      await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce())
      const requestId = workspace.getSessionDraft(sessionId)?.pendingCreationId
      expect(requestId).toEqual(expect.any(String))
      expect(mocks.create).toHaveBeenCalledWith({ workDir: '/other', requestId })
      expect(mocks.discardPlaceholder).not.toHaveBeenCalled()
      await pickOtherFolder()
      await waitFor(() => expect(useTabStore.getState().activeTabId).toBe(recovered))
      expect(mocks.create).toHaveBeenLastCalledWith({ workDir: '/other', requestId, recoverOnly: true })
      expect(mocks.discardPlaceholder).toHaveBeenCalledExactlyOnceWith(sessionId)
      expect(workspace.getSessionDraft(recovered)).toMatchObject({
        input: 'review the change', attachments: [{ name: 'notes.md' }], agentTeam: true,
      })
      expect(workspace.getSessionDraft(recovered)?.pendingCreationId).toBeUndefined()
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it('moves a returned Android draft and its file to the selected folder once, without its former branch', async () => {
      installElectronFileHost()
      const workspace = returnedPhoneDraft(true)
      const newId = 'switched-project'
      mocks.create.mockResolvedValueOnce({ sessionId: newId, workDir: '/other' })
      mocks.dialogOpen.mockResolvedValueOnce('/other')
      mocks.getRepositoryContext.mockImplementation(async (workDir: string) => ({
        ...okRepositoryContext(), workDir, repoRoot: workDir, repoName: workDir.slice(1),
      }))
      render(<ChatInput variant="hero" />)
      await openLocationMenu()
      fireEvent.click(await screen.findByRole('menuitem', { name: /Directory/ }))
      fireEvent.click(await screen.findByRole('button', { name: /Choose a different folder/ }))
      await waitFor(() => expect(useTabStore.getState().activeTabId).toBe(newId))
      expect(mocks.create).toHaveBeenCalledExactlyOnceWith({ workDir: '/other' })
      expect(mocks.discardPlaceholder).toHaveBeenCalledExactlyOnceWith(sessionId)
      expect(workspace.hasSessionDraft(sessionId)).toBe(false)
      expect(workspace.getSessionDraft(newId)).toMatchObject({
        agentTeam: true, input: 'review the change', attachments: [{ name: 'notes.md' }], retryFirstSend: true,
      })
      expect(workspace.getSessionDraft(newId)?.repository).toBeUndefined()
      expect(useChatStore.getState().sessions[sessionId]?.composerDraft).toBeFalsy()
      expect(screen.getByTestId('agent-team-chip')).toBeVisible()
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it.each([false, true])('keeps a returned turn for an explicit send after changing branch (ready %s)', async ready => {
      const workspace = returnedPhoneDraft()
      const newId = ready ? 'updated-branch' : 'interrupted-branch'
      mocks.create.mockResolvedValueOnce({ sessionId: newId, workDir: '/repo' })
      render(<ChatInput variant="hero" />)
      await openBranchList()
      fireEvent.click(await screen.findByRole('option', { name: /feature\/a/ }))
      fireEvent.click(await screen.findByRole('menuitemradio', { name: /Isolated worktree/ }))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
        workDir: '/repo', repository: { branch: 'feature/a', worktree: true },
      })
      expect(wsManager.waitForInitialOpen).not.toHaveBeenCalled()
      expect(mocks.discardPlaceholder).toHaveBeenCalledExactlyOnceWith(sessionId)
      expect(workspace.hasSessionDraft(sessionId)).toBe(false)
      expect(useTabStore.getState().activeTabId).toBe(newId)
      expect(useChatStore.getState().sessions[newId]?.isPreparingTurn).toBe(false)
      const sent = () => mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')
      expect(sent()).toEqual([])
      vi.mocked(wsManager.isSynchronized).mockReturnValueOnce(ready)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      if (!ready) {
        expect(sent()).toEqual([])
        expect(getComposerText()).toBe('review the change')
        expect(workspace.getSessionDraft(newId)).toMatchObject({
          repository: { branch: 'feature/a', worktree: true }, retryFirstSend: true, attachments: [{ name: 'notes.md' }],
        })
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
      }
      expect(mocks.create).toHaveBeenCalledOnce()
      expect(sent()).toEqual([[newId, expect.objectContaining({ content: 'review the change' })]])
      expect(workspace.getPendingFirstDraft(newId)?.input).toBe('review the change')
    })

    it.each(['permission', 'team', 'network'])('halts a returned Android draft when %s changes while reading the branch', async change => {
      const workspace = returnedPhoneDraft(change === 'team')
      useSessionStore.getState().updateSessionPermissionMode(sessionId, 'bypassPermissions')
      render(<ChatInput variant="hero" />)
      expect(await screen.findByRole('button', { name: 'Location: repo / main' })).toBeEnabled()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled())
      expect(useChatStore.getState().sessions[sessionId]?.repositoryLaunchDraft).toMatchObject({
        branch: 'main', branchAutomatic: true,
      })
      let finish!: () => void
      mocks.getRepositoryContext.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(okRepositoryContext()) }))
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      await waitFor(() => expect(finish).toBeTypeOf('function'))
      if (change === 'permission') act(() => useSessionStore.getState().updateSessionPermissionMode(sessionId, 'default'))
      if (change === 'team') fireEvent.click(screen.getByRole('button', { name: 'Remove Agent Teams' }))
      if (change === 'network') window.dispatchEvent(new Event('offline'))
      await act(async () => finish())
      expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toEqual([])
      expect(mocks.create).not.toHaveBeenCalled()
      expect(getComposerText()).toBe('review the change')
      expect(workspace.getSessionDraft(sessionId)).toMatchObject({ agentTeam: false, retryFirstSend: true })
    })

    it('launches on the checkout as it is at send time', async () => {
      mocks.create.mockResolvedValueOnce({ sessionId: 'created-fresh-branch', workDir: '/repo' })
      seedEmptySession()
      render(<ChatInput variant="hero" />)
      expect(await screen.findByRole('button', { name: 'Location: repo / main' })).toBeInTheDocument()

      mocks.getRepositoryContext.mockResolvedValue(movedToFeatureA())
      setComposerText('continue here', 13)
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

      await waitFor(() => {
        expect(mocks.create).toHaveBeenCalledWith({
          workDir: '/repo',
          repository: { branch: 'feature/a', worktree: false },
        })
      })
    })

    it('says in the store which branch the controls chose, and that a pick is the user\'s', async () => {
      seedEmptySession()
      render(<ChatInput variant="hero" />)
      expect(await screen.findByRole('button', { name: 'Location: repo / main' })).toBeInTheDocument()
      await waitFor(() => {
        expect(useChatStore.getState().sessions[sessionId]?.repositoryLaunchDraft?.branchAutomatic).toBe(true)
      })

      await openBranchList()
      fireEvent.click(await screen.findByRole('option', { name: /feature\/a/ }))
      await waitFor(() => {
        expect(useChatStore.getState().sessions[sessionId]?.repositoryLaunchDraft).toMatchObject({
          branch: 'feature/a',
          branchAutomatic: false,
        })
      })
    })

    // The controls sit on the toolbar when the column is wide enough and below the
    // composer when it is not: two instances in ChatInput, both of which carry
    // the same wiring.
    const PLACEMENTS = [
      { width: 640, where: 'on the toolbar' },
      { width: 320, where: 'below the composer' },
    ]

    /** A second empty chat in the same project, next to the one `seedEmptySession` made. */
    function addEmptySession(
      id: string,
      repositoryLaunchDraft: RepositoryLaunchDraftState,
      composerDraft?: { input: string; attachments: never[]; mentions: never[] },
    ) {
      useSessionStore.setState(state => ({
        sessions: [...state.sessions, {
          id,
          title: 'Project',
          createdAt: '2026-05-01T00:00:00.000Z',
          modifiedAt: '2026-05-01T00:00:00.000Z',
          messageCount: 0,
          projectPath: '/repo',
          workDir: '/repo',
          workDirExists: true,
        }],
      }))
      useChatStore.setState(state => ({
        sessions: {
          ...state.sessions,
          [id]: {
            ...state.sessions[sessionId]!,
            repositoryLaunchDraft,
            ...(composerDraft ? { composerDraft } : {}),
          },
        },
      }))
    }

    async function startWorktreeSend() {
      installElectronFileHost()
      seedEmptySession({ workDir: '/repo', branch: 'main', branchAutomatic: true, useWorktree: true })
      render(<ChatInput variant="hero" />)
      await screen.findByRole('button', { name: 'Location: repo / main' })
      let finish!: (context: ReturnType<typeof okRepositoryContext>) => void
      mocks.getRepositoryContext.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      setComposerText('send once')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      return () => act(async () => { finish(okRepositoryContext()) })
    }

    it.each(['save', 'create'] as const)('does not replace or send over a newer phone draft during worktree %s', async stage => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      workspace.connected = true
      workspace.durableDrafts = true
      const saved = deferred<boolean>()
      const created = deferred<{ sessionId: string; workDir: string }>()
      const flush = vi.spyOn(workspace, 'flushDrafts').mockReturnValueOnce(saved.promise)
      mocks.create.mockReturnValue(created.promise)
      const finish = await startWorktreeSend()
      await finish()
      expect(mocks.create).not.toHaveBeenCalled()
      expect(flush).toHaveBeenCalledOnce()
      const draft = workspace.getSessionDraft(sessionId)!
      expect(draft.pendingCreationId).toEqual(expect.any(String))
      if (stage === 'create') {
        await act(async () => saved.resolve(true))
        expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
          workDir: '/repo', repository: { branch: 'main', worktree: true }, requestId: draft.pendingCreationId,
        })
      }
      workspace.saveSessionDraft(sessionId, { ...draft, input: 'keep this revision' })
      await act(async () => {
        saved.resolve(true)
        created.resolve({ sessionId: 'c1549d33-cdc6-4b5b-a4ba-82569260ee73', workDir: '/repo' })
      })
      expect(mocks.create).toHaveBeenCalledTimes(stage === 'save' ? 0 : 1)
      expect(workspace.getSessionDraft(sessionId)?.input).toBe('keep this revision')
      expect(useTabStore.getState().activeTabId).toBe(sessionId)
      expect(mocks.discardPlaceholder).not.toHaveBeenCalledWith(sessionId)
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it('keeps references added while the submitted branch is being checked', async () => {
      seedEmptySession()
      const store = useWorkspaceChatContextStore.getState()
      store.addReference(sessionId, { kind: 'file', name: 'sent.ts', path: 'sent.ts' })
      render(<ChatInput variant="hero" />)
      await screen.findByRole('button', { name: 'Location: repo / main' })
      // The branch label can render before the launch controls report readiness.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled())
      let finish!: (context: ReturnType<typeof okRepositoryContext>) => void
      mocks.getRepositoryContext.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(useChatStore.getState().sessions[sessionId]?.isPreparingTurn).toBe(true)
      act(() => store.addReference(sessionId, { kind: 'file', name: 'later.ts', path: 'later.ts' }))
      await act(async () => finish(okRepositoryContext()))
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        attachments: [expect.objectContaining({ path: 'sent.ts' })],
      }))
      expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]?.map(ref => ref.path)).toEqual(['later.ts'])
    })

    it('moves the captured review and a later draft separately when the launch replaces its empty chat', async () => {
      const context = useWorkspaceChatContextStore.getState()
      context.addReference(sessionId, reviewComment)
      const finish = await startWorktreeSend()
      act(() => {
        context.addReference(sessionId, { ...reviewComment, snapshot: 'v2' })
        context.addReference(sessionId, { kind: 'file', name: 'other.ts', path: 'other.ts' })
      })
      await finish()
      expect(reviewNotes()).toEqual([])
      expect(reviewNotes('created-session')).toMatchObject([
        { snapshot: 'v1', status: 'sending' }, { snapshot: 'v2', status: 'draft' },
      ])
      expect(useWorkspaceChatContextStore.getState().referencesBySession['created-session']).toMatchObject([
        { snapshot: 'v2' }, { kind: 'file', path: 'other.ts' },
      ])
      expect(mocks.wsSend).toHaveBeenCalledWith('created-session', expect.objectContaining({
        attachments: [expect.objectContaining({ path: 'src/a.ts' })],
      }))
    })

    it('keeps project-specific review drafts in their original chat on a folder switch', async () => {
      installElectronFileHost()
      seedEmptySession()
      useWorkspaceChatContextStore.getState().addReference(sessionId, reviewComment)
      mocks.dialogOpen.mockResolvedValueOnce('/other')
      mocks.create.mockResolvedValueOnce({ sessionId: 'other-project', workDir: '/other' })
      render(<ChatInput variant="hero" />)
      setComposerText('take my text')
      await openLocationMenu()
      fireEvent.click(screen.getAllByTitle('/repo')[0]!)
      fireEvent.click(await screen.findByRole('button', { name: /Choose a different folder/ }))
      await waitFor(() => expect(useTabStore.getState().activeTabId).toBe('other-project'))
      expect(getComposerText()).toBe('take my text')
      expect(screen.queryByTestId('diff-comment-card')).toBeNull()
      expect(reviewNotes('other-project')).toEqual([])
      expect(mocks.discardPlaceholder).not.toHaveBeenCalled()
      await act(async () => useTabStore.getState().setActiveTab(sessionId))
      expect(screen.getByTestId('diff-comment-card')).toHaveTextContent('Check scope')
      expect(reviewNotes()[0]?.status).toBe('draft')
    })

    it.each(['opened', 'edited', 'offline'] as const)('checks the moved phone draft again after the new socket opens (%s)', async outcome => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      workspace.durableDrafts = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      vi.spyOn(workspace, 'flushDrafts').mockResolvedValue(true)
      const open = deferred<boolean>()
      vi.mocked(wsManager.waitForInitialOpen).mockReturnValueOnce(open.promise)
      vi.mocked(wsManager.onConnectionState).mockImplementation((_id, handler) => {
        handler('connected')
        return () => {}
      })
      onTestFinished(() => { vi.mocked(wsManager.onConnectionState).mockReset() })
      // Optimistic titles are keyed by session ID across store resets.
      const id = {
        opened: '9e878150-4a1e-4d24-bc72-f6bd356d9bf3',
        edited: '5967cfad-6c76-4b47-8516-f148227ecaca',
        offline: 'd37ef086-a618-40b1-b1a3-5d5fe5b00030',
      }[outcome]
      mocks.create.mockResolvedValueOnce({ sessionId: id, workDir: '/repo' })
      const finish = await startWorktreeSend()
      await finish()
      expect(wsManager.waitForInitialOpen).toHaveBeenCalledWith(id, expect.any(AbortSignal))
      expect(mocks.wsSend).not.toHaveBeenCalled()
      const moved = workspace.getSessionDraft(id)!
      expect(moved).toMatchObject({ input: 'send once', retryFirstSend: true })
      if (outcome === 'edited') workspace.saveSessionDraft(id, { ...moved, input: 'revised while opening' })
      if (outcome === 'offline') window.dispatchEvent(new Event('offline'))
      await act(async () => open.resolve(true))
      if (outcome === 'opened') {
        expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ content: 'send once' }))
        expect(workspace.getPendingFirstDraft(id)?.input).toBe('send once')
      } else {
        expect(mocks.wsSend).not.toHaveBeenCalled()
        expect(workspace.getSessionDraft(id)?.input).toBe(outcome === 'edited' ? 'revised while opening' : 'send once')
      }
    })

    it('holds runtime selection from the first branch read through replacement and releases it for retry', async () => {
      const finish = await startWorktreeSend()
      const chat = useChatStore.getState()
      act(() => {
        chat.handleServerMessage(sessionId, { type: 'antigravity_session', state: 'available', repositoryLaunch: true })
        chat.openAntigravity(sessionId)
      })
      expect(mocks.wsSend).not.toHaveBeenCalled()
      expect(useChatStore.getState().sessions[sessionId]?.isPreparingTurn).toBe(true)

      mocks.create.mockRejectedValueOnce(new Error('worktree unavailable'))
      await finish()
      expect(mocks.create).toHaveBeenCalledTimes(1)
      expect(getComposerText()).toBe('send once')
      expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled()
      act(() => chat.openAntigravity(sessionId))
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, { type: 'open_antigravity', repository: { worktree: true } })
    })

    it('lets the user retry a refused first send in the worktree already created', async ({ onTestFinished }) => {
      // A first send keeps its optimistic title by id until the session list catches up.
      const newId = 'retry-worktree'
      mocks.create.mockResolvedValueOnce({ sessionId: newId, workDir: '/repo' })
      onTestFinished(() => {
        const timer = useChatStore.getState().sessions[newId]?.elapsedTimer
        if (timer) clearInterval(timer)
      })
      const finish = await startWorktreeSend()
      // The composer preflight passed. Refuse the final frame at the store boundary.
      vi.spyOn(await import('@/lib/userMessageBudget'), 'checkUserMessageBudget').mockReturnValueOnce(false)
      await finish()
      expect(useTabStore.getState().activeTabId).toBe(newId)
      expect(mocks.wsSend).not.toHaveBeenCalled()
      expect(mocks.appendPrompt).not.toHaveBeenCalled()
      expect(getComposerText()).toBe('send once')
      expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled()

      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      await waitFor(() => expect(mocks.wsSend).toHaveBeenCalledWith(newId, {
        type: 'user_message', content: 'send once', attachments: [],
      }))
      expect(mocks.create).toHaveBeenCalledOnce()
      expect(mocks.wsSend).toHaveBeenCalledOnce()
      expect(getComposerText()).toBe('')
    })

    it.each(['native_agent_session', 'antigravity_session'] as const)(
      'keeps the %s binding received while reading the branch instead of replacing the chat',
      async type => {
        const finish = await startWorktreeSend()
        act(() => useChatStore.getState().handleServerMessage(sessionId, { type, state: 'active' }))
        await finish()
        expect(mocks.create).not.toHaveBeenCalled()
        expect(mocks.delete).not.toHaveBeenCalled()
        expect(mocks.discardPlaceholder).not.toHaveBeenCalled()
        expect(mocks.wsSend).not.toHaveBeenCalled()
        expect(useChatStore.getState().sessions[sessionId]?.repositoryLaunchDraft).toBeNull()
        expect(getComposerText()).toBe('send once')
        expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled()
      },
    )

    it.each(['runtime', 'message'])('discards a late project replacement when the original chat has a new %s', async change => {
      installElectronFileHost()
      seedEmptySession()
      mocks.dialogOpen.mockResolvedValueOnce('/other')
      let finish!: (result: { sessionId: string, workDir: string }) => void
      mocks.create.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      mocks.list.mockImplementationOnce(async () => ({ sessions: useSessionStore.getState().sessions }))
      render(<ChatInput variant="hero" />)
      setComposerText('keep here')
      await openLocationMenu()
      fireEvent.click(await screen.findByRole('menuitem', { name: /Directory/ }))
      fireEvent.click(await screen.findByRole('button', { name: /Choose a different folder/ }))
      await waitFor(() => expect(mocks.create).toHaveBeenCalledWith({ workDir: '/other' }))

      act(() => {
        if (change === 'runtime') {
          useChatStore.getState().handleServerMessage(sessionId, { type: 'native_agent_session', state: 'active' })
        } else {
          // The session list can refresh before the new transcript arrives.
          useSessionStore.setState(state => ({ sessions: state.sessions.map(row => ({ ...row, messageCount: 1 })) }))
        }
      })
      await act(async () => { finish({ sessionId: 'unused-replacement', workDir: '/other' }) })
      expect(mocks.discardPlaceholder.mock.calls).toEqual([['unused-replacement']])
      expect(mocks.delete).not.toHaveBeenCalled()
      expect(useTabStore.getState().activeTabId).toBe(sessionId)
      expect(useSessionStore.getState().activeSessionId).toBe(sessionId)
      expect(getComposerText()).toBe('keep here')
      expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled()
    })

    it.each([
      { originChanged: true, claim: 'message' },
      { originChanged: true, claim: 'antigravity_session' },
      { originChanged: false, claim: 'message' },
      { originChanged: false, claim: 'title' },
      { originChanged: false, claim: 'native_agent_session' },
    ] as const)('keeps both chats when the replacement already has a $claim (origin changed: $originChanged)', async ({ originChanged, claim }) => {
      const finishRead = await startWorktreeSend()
      const newId = `claimed-${claim}-${originChanged}`
      let finishCreate!: (result: { sessionId: string, workDir: string }) => void
      mocks.create.mockReturnValueOnce(new Promise(resolve => { finishCreate = resolve }))
      mocks.list.mockImplementationOnce(async () => ({ sessions: useSessionStore.getState().sessions }))
      await finishRead()
      expect(mocks.create).toHaveBeenCalledTimes(1)

      // The sidebar can discover the newly persisted id before the POST response arrives.
      act(() => {
        if (originChanged) {
          useChatStore.getState().handleServerMessage(sessionId, { type: 'native_agent_session', state: 'active' })
        }
        // A title event can also precede the first, still untitled list row.
        if (claim === 'title') useSessionStore.getState().updateSessionTitle(newId, 'Already in use')
        useSessionStore.setState(state => ({
          sessions: [...state.sessions, {
            ...state.sessions[0]!, id: newId, title: 'Untitled Session', messageCount: claim === 'message' ? 1 : 0,
          }],
        }))
        if (claim === 'native_agent_session' || claim === 'antigravity_session') {
          useChatStore.setState(state => ({ sessions: { ...state.sessions, [newId]: state.getSession(newId) } }))
          useChatStore.getState().handleServerMessage(newId, { type: claim, state: 'resume' })
        }
      })
      await act(async () => { finishCreate({ sessionId: newId, workDir: '/repo' }) })

      expect(mocks.delete).not.toHaveBeenCalled()
      expect(mocks.discardPlaceholder).not.toHaveBeenCalled()
      expect(mocks.wsSend).not.toHaveBeenCalled()
      expect(useTabStore.getState().activeTabId).toBe(sessionId)
      expect(useSessionStore.getState().activeSessionId).toBe(sessionId)
      expect(useSessionStore.getState().sessions.map(row => row.id)).toContain(newId)
      if (claim === 'title') {
        expect(useSessionStore.getState().sessions.find(row => row.id === newId)?.title).toBe('Already in use')
      }
      expect(useChatStore.getState().sessions[sessionId]?.isPreparingTurn).toBe(false)
      expect(getComposerText()).toBe('send once')
    })

    it('keeps the original queue and respects a server refusal to discard the replacement', async () => {
      const finishRead = await startWorktreeSend()
      // Another test sends a prompt to the default fixture ID. Its optimistic
      // title stays pending until the server confirms it in a later listing.
      const replacementId = 'unclaimed-queue-replacement'
      mocks.list.mockImplementationOnce(async () => ({ sessions: useSessionStore.getState().sessions }))
      mocks.discardPlaceholder.mockRejectedValueOnce(new Error('session already claimed'))
      mocks.create.mockImplementationOnce(async () => {
        useChatStore.getState().queueUserMessage(sessionId, { content: 'keep in queue', displayContent: 'keep in queue' })
        return { sessionId: replacementId, workDir: '/repo' }
      })
      await finishRead()
      expect(mocks.discardPlaceholder.mock.calls).toEqual([[replacementId]])
      expect(mocks.delete).not.toHaveBeenCalled()
      expect(useSessionStore.getState().sessions.map(row => row.id)).toContain(replacementId)
      expect(useChatStore.getState().sessions[sessionId]?.queuedUserMessages?.[0]?.content).toBe('keep in queue')
      expect(getComposerText()).toBe('send once')
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it('ignores late Git info from the previous chat when launching an explicit branch', async () => {
      const newId = 'explicit-branch'
      mocks.create.mockResolvedValueOnce({ sessionId: newId, workDir: '/repo' })
      let finishFirst!: (info: { workDir: string, branch: string }) => void
      mocks.getGitInfo.mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve }))
      seedEmptySession()
      addEmptySession('second', { workDir: '/repo', branch: 'main', branchAutomatic: false, useWorktree: false })
      render(<ChatInput variant="hero" />)
      await screen.findByRole('button', { name: 'Location: repo / main' })

      mocks.getRepositoryContext.mockResolvedValue(movedToFeatureA())
      mocks.getGitInfo.mockResolvedValue({ workDir: '/repo', branch: 'feature/a' })
      await act(async () => { useTabStore.setState({ activeTabId: 'second' }) })
      expect(mocks.getGitInfo).toHaveBeenCalledWith('second')
      await act(async () => { finishFirst({ workDir: '/repo', branch: 'main' }) })
      setComposerText('use main')
      expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled()
      await act(async () => { fireEvent.keyDown(getComposerElement(), { key: 'Enter' }) })
      expect(mocks.create).toHaveBeenCalledWith({
        workDir: '/repo', repository: { branch: 'main', worktree: false },
      })
      expect(mocks.wsSend).toHaveBeenCalledWith(newId, expect.objectContaining({ content: 'use main' }))
    })

    it('keeps a pending project switch and its draft scoped to the originating chat', async () => {
      installElectronFileHost()
      mocks.dialogOpen.mockResolvedValueOnce('/other')
      let finishCreate!: (value: { sessionId: string; workDir: string }) => void
      mocks.create.mockReturnValueOnce(new Promise(resolve => { finishCreate = resolve }))
      const draft = { workDir: '/repo', branch: 'main', useWorktree: false, branchAutomatic: true }
      seedEmptySession(draft)
      addEmptySession('session-second', draft, { input: 'second draft', attachments: [], mentions: [] })
      mocks.list.mockResolvedValueOnce({ sessions: useSessionStore.getState().sessions })
      useTabStore.setState(state => ({
        tabs: [...state.tabs, { sessionId: 'session-second', title: 'Second', type: 'session', status: 'idle' }],
      }))
      render(<ChatInput variant="hero" />)
      setComposerText('first draft')
      fireEvent.click(await screen.findByRole('button', { name: 'Location: repo / main' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: /Directory/ }))
      fireEvent.click(await screen.findByRole('button', { name: /Choose a different folder/ }))
      await waitFor(() => expect(mocks.create).toHaveBeenCalledWith({ workDir: '/other' }))

      act(() => {
        useTabStore.setState({ activeTabId: 'session-second' })
        useSessionStore.getState().setActiveSession('session-second')
      })
      expect(await screen.findByRole('button', { name: 'Location: repo / main' })).toBeEnabled()
      expect(getComposerText()).toBe('second draft')
      await act(async () => { finishCreate({ sessionId: 'switched-first', workDir: '/other' }) })
      expect(useTabStore.getState().activeTabId).toBe('session-second')
      expect(useSessionStore.getState().activeSessionId).toBe('session-second')
      expect(getComposerText()).toBe('second draft')
      expect(useChatStore.getState().sessions['switched-first']?.composerDraft?.input).toBe('first draft')
    })

    // ChatInput is reused as the user moves between empty chats, so what the
    // controls hold about *which* branch they chose themselves must follow the
    // chat, not stay with the one shown before.
    it.each(PLACEMENTS)('judges each empty chat by its own record of who chose its branch, with the controls $where', async ({ width }) => {
      stubComposerColumnWidth(width)
      mocks.getRepositoryContext.mockResolvedValue(movedToFeatureA())
      seedEmptySession({ workDir: '/repo', branch: 'main', useWorktree: false, branchAutomatic: false })
      addEmptySession('session-second', { workDir: '/repo', branch: 'main', useWorktree: false, branchAutomatic: true })
      render(<ChatInput variant="hero" />)
      // The first chat's `main` was picked by the user, so it stays.
      expect(await screen.findByRole('button', { name: 'Location: repo / main' })).toBeInTheDocument()

      act(() => { useTabStore.setState({ activeTabId: 'session-second' }) })

      // The second chat's `main` was chosen for the user, so it follows the checkout.
      expect(await screen.findByRole('button', { name: 'Location: repo / feature/a' })).toBeInTheDocument()
      await waitFor(() => {
        expect(useChatStore.getState().sessions['session-second']?.repositoryLaunchDraft?.branch).toBe('feature/a')
      })
      expect(useChatStore.getState().sessions[sessionId]?.repositoryLaunchDraft).toMatchObject({ branch: 'main', branchAutomatic: false })
    })

    // The send waits for the launch branch to be read again. A user who moves to
    // another chat in that moment must not lose that chat's draft to the clear
    // that follows the send.
    it.each([false, true])('leaves another chat\'s draft alone when the user moves to it while the send waits (phone %s)', async onPhone => {
      const workspace = onPhone ? new phone.PhoneWorkspace({ postMessage: vi.fn() }) : null
      if (workspace) {
        vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
        useTabStore.setState(state => ({
          tabs: [...state.tabs, { sessionId: 'session-second', title: 'Other', type: 'session', status: 'idle' }],
        }))
      }
      seedEmptySession({ workDir: '/repo', branch: 'main', useWorktree: false, branchAutomatic: true })
      addEmptySession(
        'session-second',
        { workDir: '/repo', branch: 'main', useWorktree: false, branchAutomatic: true },
        { input: 'half-written reply in the second chat', attachments: [], mentions: [] },
      )
      render(<ChatInput variant="hero" />)
      expect(await screen.findByRole('button', { name: 'Location: repo / main' })).toBeInTheDocument()

      let finishRead!: (context: ReturnType<typeof okRepositoryContext>) => void
      mocks.getRepositoryContext.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve as typeof finishRead }))
      setComposerText('send me from the first chat', 27)
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      await waitFor(() => expect(finishRead).toBeTypeOf('function'))

      act(() => { useTabStore.setState({ activeTabId: 'session-second' }) })
      await waitFor(() => expect(getComposerText()).toBe('half-written reply in the second chat'))
      const tools = screen.getByRole('button', { name: 'Open composer tools' })
      fireEvent.click(tools)
      expect(tools).toHaveAttribute('aria-expanded', 'true')
      expect(getComposerElement()).toHaveAttribute('contenteditable', 'true')

      await act(async () => { finishRead(okRepositoryContext()) })

      await waitFor(() => {
        expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message', content: 'send me from the first chat' }))
      })
      // The first chat's saved draft went with the send; the second chat's did not.
      expect(getComposerText()).toBe('half-written reply in the second chat')
      expect(tools).toHaveAttribute('aria-expanded', 'true')
      expect(useChatStore.getState().sessions[sessionId]?.composerDraft).toBeFalsy()
      if (workspace) {
        expect(workspace.getSessionDraft(sessionId)).toBeUndefined()
        expect(workspace.getSessionDraft('session-second')?.input).toBe('half-written reply in the second chat')
      }
    })

    it.each(PLACEMENTS)('does not read the repository on a window focus while the chat is hidden, with the controls $where', async ({ width }) => {
      stubComposerColumnWidth(width)
      seedEmptySession()
      const { rerender } = render(<ChatInput variant="hero" />)
      expect(await screen.findByRole('button', { name: 'Location: repo / main' })).toBeInTheDocument()
      rerender(<ChatInput variant="hero" visible={false} />)
      const reads = mocks.getRepositoryContext.mock.calls.length

      act(() => { window.dispatchEvent(new Event('focus')) })
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

      expect(mocks.getRepositoryContext).toHaveBeenCalledTimes(reads)
    })

    it.each([
      { branchAutomatic: true, expected: 'feature/a' },
      { branchAutomatic: false, expected: 'main' },
    ])('after the controls are mounted again, a stored branch follows the checkout only when it was chosen for the user (%j)', async ({ branchAutomatic, expected }) => {
      mocks.getRepositoryContext.mockResolvedValue(movedToFeatureA())
      seedEmptySession({ workDir: '/repo', branch: 'main', useWorktree: false, branchAutomatic })
      render(<ChatInput variant="hero" />)

      expect(await screen.findByRole('button', { name: `Location: repo / ${expected}` })).toBeInTheDocument()
      await waitFor(() => {
        expect(useChatStore.getState().sessions[sessionId]?.repositoryLaunchDraft?.branch).toBe(expected)
      })
    })
  })

  it('seeds the launch draft from the project root when the empty session sits in a stale worktree', async () => {
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Project',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        projectRoot: '/repo',
        workDir: '/repo/.claude/worktrees/desktop-main-12345678',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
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
          elapsedTimer: null,
        },
      },
    })

    render(<ChatInput variant="hero" />)

    await waitFor(() => {
      expect(useChatStore.getState().sessions[sessionId]?.repositoryLaunchDraft?.workDir).toBe('/repo')
    })
  })

  it('starts an empty active session on the selected branch inside an isolated worktree', async () => {
    mocks.create.mockResolvedValueOnce({
      sessionId: 'created-worktree',
      workDir: '/repo/.claude/worktrees/desktop-feature-a-12345678',
    })
    mocks.list.mockImplementationOnce(() => new Promise(() => {}))
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Project',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/repo',
        workDir: '/repo',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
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
          elapsedTimer: null,
        },
      },
    })

    render(<ChatInput variant="hero" />)

    await openBranchList()
    fireEvent.click(await screen.findByRole('option', { name: /feature\/a/ }))
    // Picking a branch returns to the root view, where both worktree modes are
    // one click away — no second menu to open.
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Isolated worktree/ }))
    expect(await screen.findByText('Isolated')).toBeInTheDocument()
    setComposerText('run in a worktree', 17)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    await waitFor(() => {
      expect(mocks.create).toHaveBeenCalledWith({
        workDir: '/repo',
        repository: { branch: 'feature/a', worktree: true },
      })
    })
    expect(mocks.discardPlaceholder).toHaveBeenCalledWith(sessionId)
    expect(mocks.delete).not.toHaveBeenCalled()
    expect(mocks.wsSend).toHaveBeenCalledWith('created-worktree', {
      type: 'user_message',
      content: 'run in a worktree',
      attachments: [],
    })
    expect(useSessionStore.getState().sessions[0]?.workDir)
      .toBe('/repo/.claude/worktrees/desktop-feature-a-12345678')
  })

  it('keeps an isolated worktree choice scoped to its empty session across tab switches and remounts', async () => {
    const otherSessionId = 'other-empty-session'
    const baseChatState = useChatStore.getState().sessions[sessionId]!
    useTabStore.setState({
      activeTabId: sessionId,
      tabs: [
        { sessionId, title: 'Repo A', type: 'session', status: 'idle' },
        { sessionId: otherSessionId, title: 'Repo B', type: 'session', status: 'idle' },
      ],
    })
    useSessionStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'Repo A',
          createdAt: '2026-05-01T00:00:00.000Z',
          modifiedAt: '2026-05-01T00:00:00.000Z',
          messageCount: 0,
          projectPath: '/repo-a',
          workDir: '/repo-a',
          workDirExists: true,
        },
        {
          id: otherSessionId,
          title: 'Repo B',
          createdAt: '2026-05-01T00:00:00.000Z',
          modifiedAt: '2026-05-01T00:00:00.000Z',
          messageCount: 0,
          projectPath: '/repo-b',
          workDir: '/repo-b',
          workDirExists: true,
        },
      ],
      activeSessionId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: { ...baseChatState, messages: [] },
        [otherSessionId]: { ...baseChatState, messages: [] },
      },
    })
    mocks.getGitInfo.mockImplementation(async (activeSessionId: string) => {
      const workDir = activeSessionId === otherSessionId ? '/repo-b' : '/repo-a'
      return {
        branch: 'main',
        repoName: workDir.slice(1),
        workDir,
        changedFiles: 0,
      }
    })
    mocks.getRepositoryContext.mockImplementation(async (workDir: string) => ({
      ...okRepositoryContext(),
      workDir,
      repoRoot: workDir,
      repoName: workDir.slice(1),
    }))
    mocks.create.mockResolvedValueOnce({
      sessionId: 'created-restored-worktree',
      workDir: '/repo-a/.claude/worktrees/desktop-main-restored',
    })

    const view = render(<ChatInput variant="hero" />)

    await openLocationMenu()
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Isolated worktree/ }))
    expect(await screen.findByText('Isolated')).toBeInTheDocument()

    act(() => {
      useTabStore.setState({ activeTabId: otherSessionId })
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Location: repo-b/ })).toBeInTheDocument()
    })
    expect(screen.queryByText('Isolated')).not.toBeInTheDocument()

    act(() => {
      useTabStore.setState({ activeTabId: sessionId })
    })
    expect(await screen.findByText('Isolated')).toBeInTheDocument()
    expect(useChatStore.getState().sessions[sessionId]?.repositoryLaunchDraft?.useWorktree).toBe(true)
    expect(useChatStore.getState().sessions[otherSessionId]?.repositoryLaunchDraft?.useWorktree).toBe(false)

    view.unmount()
    render(<ChatInput variant="hero" />)
    expect(await screen.findByText('Isolated')).toBeInTheDocument()

    setComposerText('keep the isolated worktree', 26)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    await waitFor(() => {
      expect(mocks.create).toHaveBeenCalledWith({
        workDir: '/repo-a',
        repository: { branch: 'main', worktree: true },
      })
    })
  })

  it('keeps mention pills in the unsent draft across session tab switches', async () => {
    mocks.search.mockResolvedValueOnce({
      currentPath: '/repo',
      parentPath: '/',
      query: 'backend',
      entries: [
        { name: 'backend', path: '/repo/backend', relativePath: 'backend', isDirectory: true },
      ],
    })
    const historySessionId = 'history-session'
    useTabStore.setState({
      activeTabId: sessionId,
      tabs: [
        { sessionId, title: 'New session', type: 'session', status: 'idle' },
        { sessionId: historySessionId, title: 'History session', type: 'session', status: 'idle' },
      ],
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          ...useChatStore.getState().sessions[sessionId]!,
        },
        [historySessionId]: {
          ...useChatStore.getState().sessions[sessionId]!,
        },
      },
    })

    render(<ChatInput compact />)

    setComposerText('总结一下 @backend 这个目录', '总结一下 @backend'.length)
    fireEvent.click(await screen.findByRole('option', { name: /backend/i }))
    await waitFor(() => {
      expect(getComposerText()).toBe('总结一下 @backend/ 这个目录')
    })

    act(() => {
      useTabStore.setState({ activeTabId: historySessionId })
    })

    await waitFor(() => {
      expect(getComposerText()).toBe('')
    })

    act(() => {
      useTabStore.setState({ activeTabId: sessionId })
    })

    // The pill, not just its text: path and directory attrs survive the round
    // trip through the composer draft.
    await waitFor(() => {
      expect(getComposerText()).toBe('总结一下 @backend/ 这个目录')
    })
    expect(document.querySelector('.composer-mention')).toHaveAttribute('data-mention-path', '/repo/backend')
  })

  it.each(['unknown', 'mixed'] as const)(
    'sends from an existing session despite retained %s protocol metadata', async (sessionApiFormat) => {
      // A rollback must keep sessions usable even when old lock fields remain.
      useSessionStore.setState({
        sessions: useSessionStore.getState().sessions.map((session) => ({ ...session, sessionApiFormat })),
      })
      const legacyChat = { ...useChatStore.getState().getSession(sessionId), sessionApiFormat }
      useChatStore.setState({ sessions: { [sessionId]: legacyChat } })
      render(<ChatInput compact />)

      setComposerText('Continue this session')
      expect(getComposerElement()).toHaveAttribute('contenteditable', 'true')
      expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled()
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))

      await waitFor(() => {
        expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
          type: 'user_message', content: 'Continue this session', attachments: [],
        })
      })
      expect(getComposerText()).toBe('')
    },
  )

  it.each(['@', '/'])('selects an installed plugin with %s as a clickable chip before sending its explicit identity', async (trigger) => {
    const modelText = 'Use plugin "hyperframes@curated" and its available skills for this request.'
    mocks.listReferences.mockResolvedValue({ skills: [], plugins: [{
      kind: 'plugin', id: 'hyperframes@curated', name: 'hyperframes', displayName: 'HyperFrames',
      description: 'Create HTML videos', source: 'curated', icon: '/connectors/hyperframes.svg', modelText,
    }] })
    render(<ChatInput compact />)
    setComposerText(`${trigger}hyper`, 6)
    fireEvent.click(await screen.findByRole('option', { name: /hyperframes/i }))
    await waitFor(() => expect(document.querySelector('[data-mention-kind="plugin"]')).toBeInTheDocument())
    expect(mocks.wsSend).not.toHaveBeenCalled()
    const chip = document.querySelector('[data-mention-kind="plugin"]') as HTMLElement
    expect(chip.querySelector('img')).toHaveAttribute('src', '/connectors/hyperframes.svg')
    fireEvent.keyDown(chip, { key: 'Enter' })
    expect(await screen.findByRole('dialog', { name: 'HyperFrames' })).toHaveTextContent('Create HTML videos')
    expect(mocks.wsSend).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message', content: modelText, attachments: [],
    })
  })

  it('sends selected session references separately and preserves them when a running turn queues the prompt', async () => {
    mocks.listSessionReferences.mockResolvedValue({ sessions: [{ sessionId: 'prior', title: 'Auth review', cwd: '/other', status: 'idle', updatedAt: 1 }] })
    render(<ChatInput compact />)
    setComposerText('@Auth', 5)
    fireEvent.click(await screen.findByRole('option', { name: 'Auth review' }))
    expect(document.querySelector('[data-mention-kind="session"]')).toHaveTextContent('Auth review')
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message', content: '@Auth review', attachments: [], sessionReferences: [{ sessionId: 'prior' }],
    })
    setComposerText('@Auth', 5)
    fireEvent.click(await screen.findByRole('option', { name: 'Auth review' }))
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(useChatStore.getState().sessions[sessionId]?.queuedUserMessages?.[0]).toMatchObject({ sessionReferences: [{ sessionId: 'prior' }] })
    await finishComposerLoads()
  })

  it('asks for @ candidates with the session provider and refetches when the provider changes', async () => {
    const imagegen = {
      kind: 'skill' as const, id: 'imagegen', name: 'imagegen', displayName: 'imagegen',
      description: 'Generate images', source: 'bundled', modelText: 'Use the Skill tool with skill: "imagegen" for this request.',
    }
    mocks.listReferences.mockImplementation(async (_cwd?: string, providerId?: string) => ({
      plugins: [], skills: providerId === 'grok-official' ? [imagegen] : [],
    }))
    act(() => useSessionRuntimeStore.getState().setSelection(sessionId, { providerId: null, modelId: 'opus' }))
    try {
      render(<ChatInput compact />)
      await waitFor(() => expect(mocks.listReferences).toHaveBeenLastCalledWith(expect.anything(), 'claude-official', undefined))
      act(() => useSessionRuntimeStore.getState().setSelection(sessionId, { providerId: 'grok-official', modelId: 'grok-4.7' }))
      await waitFor(() => expect(mocks.listReferences).toHaveBeenLastCalledWith(expect.anything(), 'grok-official', undefined))
      setComposerText('@imagegen', 9)
      fireEvent.click(await screen.findByRole('option', { name: /imagegen/i }))
      await waitFor(() => expect(document.querySelector('[data-mention-kind="skill"]')).toBeInTheDocument())
    } finally {
      await act(async () => { useSessionRuntimeStore.getState().clearSelection(sessionId) })
    }
  })

  it('selects an exact slash skill on Enter without executing and preserves its canonical identity', async () => {
    mocks.listReferences.mockResolvedValue({ plugins: [], skills: [{
      kind: 'skill', id: 'skill:team:review', name: 'team:review', displayName: 'Review',
      description: 'Review a change', source: 'plugin', modelText: 'Use the Skill tool with skill: "team:review" for this request.',
    }] })
    render(<ChatInput compact />)
    setComposerText('/team:review', 12)
    await screen.findByRole('option', { name: /Review/i })
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    await waitFor(() => expect(document.querySelector('[data-mention-kind="skill"]')).toBeInTheDocument())
    expect(mocks.wsSend).not.toHaveBeenCalled()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message', content: 'Use the Skill tool with skill: "team:review" for this request.', attachments: [],
    })
    // The sent bubble names the pill from what this composer listed.
    expect(useCapabilityCatalogStore.getState().entries['skill:skill:team:review']).toEqual({ label: 'Review' })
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
    useChatStore.setState({ sessions: { [sessionId]: { ...useChatStore.getState().sessions[sessionId]!, slashCommands: legacyCommands } } })
    render(<ChatInput compact />)
    if (entry === '+') {
      fireEvent.click(screen.getByLabelText('Open composer tools'))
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
      await finishComposerLoads()
    }
  })

  it.each(['empty', 'replacement'] as const)('refreshes skills when opening plus and drops stale entries during a pending %s response', async (result) => {
    const oldSkill = { kind: 'skill' as const, id: 'old-skill', name: 'old-skill', displayName: 'Old skill', description: 'Previously enabled', source: 'user', modelText: '/old-skill' }
    const newSkill = { ...oldSkill, id: 'new-skill', name: 'new-skill', displayName: 'New skill', modelText: '/new-skill' }
    mocks.listReferences.mockResolvedValue({ plugins: [], skills: [oldSkill] })
    render(<ChatInput compact />)
    await act(async () => { await Promise.resolve() })
    const initialCalls = mocks.listReferences.mock.calls.length
    let resolveRefresh!: (value: { plugins: [], skills: typeof oldSkill[] }) => void
    mocks.listReferences.mockImplementation(() => new Promise(resolve => { resolveRefresh = resolve }))

    fireEvent.click(screen.getByLabelText('Open composer tools'))
    await waitFor(() => expect(mocks.listReferences.mock.calls.length).toBeGreaterThan(initialCalls))
    fireEvent.click(await screen.findByRole('option', { name: /^Skills/ }))
    fireEvent.click(await screen.findByRole('option', { name: /^All skills/ }))
    expect(screen.queryByRole('option', { name: 'Old skill' })).not.toBeInTheDocument()

    await act(async () => resolveRefresh({ plugins: [], skills: result === 'replacement' ? [newSkill] : [] }))
    expect(screen.queryByRole('option', { name: 'Old skill' })).not.toBeInTheDocument()
    if (result === 'replacement') expect(await screen.findByRole('option', { name: 'New skill' })).toBeInTheDocument()
    else expect(screen.queryByRole('option', { name: 'New skill' })).not.toBeInTheDocument()
  })

  it('keeps the tools search open through composition and inserts a single file with Enter', async () => {
    mocks.search.mockResolvedValue({
      currentPath: '/repo', parentPath: null, query: 'README',
      entries: [{ name: 'README.md', path: '/repo/README.md', relativePath: 'README.md', isDirectory: false }],
    })
    render(<ChatInput />)
    setComposerText('Review  today', 7)
    const trigger = screen.getByRole('button', { name: 'Open composer tools' })
    fireEvent.click(trigger)
    const search = screen.getByRole('combobox', { name: 'Search skills, connectors, files…' })
    fireEvent.change(search, { target: { value: 'README' } })
    await screen.findByRole('option', { name: 'README.md' })
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(search, { key: 'Escape', keyCode: 229 })
    expect(search).toHaveFocus()
    expect(getComposerText()).toBe('Review  today')
    fireEvent.keyDown(search, { key: 'Enter' })
    await waitFor(() => expect(getComposerElement()).toHaveFocus())
    expect(getComposerText()).toMatch(/^Review @README\.md +today$/)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('returns to the editor immediately after choosing slash commands from the tools', async () => {
    render(<ChatInput />)
    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click(await screen.findByRole('option', { name: /^Slash commands/ }))
    expect(getComposerText()).toBe('/')
    expect(getComposerElement()).toHaveFocus()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    await finishComposerLoads()
  })

  it('inserts a structured project file mention selected through the plus menu search', async () => {
    mocks.search.mockResolvedValue({
      currentPath: '/repo', parentPath: null, query: 'README',
      entries: [{ name: 'README.md', path: '/repo/README.md', relativePath: 'README.md', isDirectory: false }],
    })
    render(<ChatInput compact />)
    setComposerText('Please review ', 14)
    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search skills, connectors, files…' }), { target: { value: 'README' } })
    fireEvent.click(await screen.findByRole('option', { name: 'README.md' }))

    await waitFor(() => {
      expect(document.querySelector('.composer-mention')).toHaveAttribute('data-mention-path', '/repo/README.md')
    })
    expect(document.querySelector('.composer-mention')).toHaveTextContent('@README.md')
    expect(getComposerText()).toContain('Please review @README.md')
    expect(mocks.search).toHaveBeenCalledWith('README', '/repo', { signal: expect.any(AbortSignal) })
    expect(screen.queryByRole('combobox', { name: 'Search skills, connectors, files…' })).not.toBeInTheDocument()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      type: 'user_message', content: 'Please review @"/repo/README.md"',
      attachments: [],
    }))
  })

  it('inserts a skill mention badge from the capability menu', async () => {
    mocks.listReferences.mockResolvedValue({ plugins: [], skills: [{
      kind: 'skill', id: 'design', name: 'design', displayName: 'Design',
      description: 'Create interfaces', source: 'user', modelText: 'Use the Skill tool with skill: "design" for this request.',
    }] })
    render(<ChatInput compact />)

    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click(await screen.findByRole('option', { name: /^Skills/ }))
    fireEvent.click(await screen.findByRole('option', { name: /^All skills/ }))
    fireEvent.click(await screen.findByRole('option', { name: /Design/ }))

    await waitFor(() => expect(document.querySelector('[data-mention-kind="skill"]')).toBeInTheDocument())
    expect(mocks.wsSend).not.toHaveBeenCalled()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message', content: 'Use the Skill tool with skill: "design" for this request.', attachments: [],
    })
  })

  it('inserts /agent text from the capability menu without sending', async () => {
    mocks.listAgents.mockResolvedValue({
      activeAgents: [{ agentType: 'debugger', description: 'Debug failures', source: 'userSettings', isActive: true }],
      allAgents: [],
    })
    render(<ChatInput compact />)

    fireEvent.click(screen.getByLabelText('Open composer tools'))
    // Agents sit on the menu's first level; there is no More row to open first.
    expect(screen.queryByRole('option', { name: 'More tools' })).not.toBeInTheDocument()
    fireEvent.click(await screen.findByRole('option', { name: /^Agents/ }))
    fireEvent.click(await screen.findByRole('option', { name: /debugger/ }))

    await waitFor(() => expect(getComposerText()).toBe('/agent debugger '))
    expect(getComposerElement()).toHaveFocus()
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('turns Computer Use on from the capability menu only after the consent dialog', async () => {
    vi.spyOn(computerUseApi, 'getStatus').mockResolvedValue({
      supported: true,
      platform: 'darwin',
      engine: 'macos-native',
      permissions: { accessibility: true, screenRecording: true },
    } as Awaited<ReturnType<typeof computerUseApi.getStatus>>)
    vi.spyOn(computerUseApi, 'getAuthorizedApps').mockResolvedValue({
      enabled: false,
      authorizedApps: [],
      grantFlags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false },
      pythonPath: null,
    })
    const setAuthorizedApps = vi.spyOn(computerUseApi, 'setAuthorizedApps').mockResolvedValue({ ok: true })
    const openPermissionCard = vi.spyOn(computerUseApi, 'openPermissionCard').mockResolvedValue({ ok: true })
    render(<ChatInput compact />)

    fireEvent.click(screen.getByLabelText('Open composer tools'))
    const row = await screen.findByRole('option', { name: /Computer use/ })
    await waitFor(() => expect(row.querySelector('input[type="checkbox"]')).not.toBeChecked())

    // The switch asks first; dismissing the dialog changes nothing.
    fireEvent.click(row.querySelector('input[type="checkbox"]')!)
    const dialog = await screen.findByRole('dialog')
    expect(setAuthorizedApps).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(setAuthorizedApps).not.toHaveBeenCalled()

    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click((await screen.findByRole('option', { name: /Computer use/ })).querySelector('input[type="checkbox"]')!)
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Enable Computer Use' }))
    await waitFor(() => expect(setAuthorizedApps).toHaveBeenCalledWith(COMPUTER_USE_ENABLE_REQUEST))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    // Permissions already granted: no macOS permission card.
    expect(openPermissionCard).not.toHaveBeenCalled()
  })

  it('turns Computer Use off from the capability menu without asking', async () => {
    vi.spyOn(computerUseApi, 'getStatus').mockResolvedValue({ supported: true, platform: 'darwin' } as Awaited<ReturnType<typeof computerUseApi.getStatus>>)
    vi.spyOn(computerUseApi, 'getAuthorizedApps').mockResolvedValue({
      enabled: true,
      authorizedApps: [],
      grantFlags: { clipboardRead: true, clipboardWrite: true, systemKeyCombos: true },
      pythonPath: null,
    })
    const setAuthorizedApps = vi.spyOn(computerUseApi, 'setAuthorizedApps').mockRejectedValue(new Error('disk full'))
    render(<ChatInput compact />)

    fireEvent.click(screen.getByLabelText('Open composer tools'))
    const row = await screen.findByRole('option', { name: /Computer use/ })
    await waitFor(() => expect(row.querySelector('input[type="checkbox"]')).toBeChecked())
    fireEvent.click(row.querySelector('input[type="checkbox"]')!)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(setAuthorizedApps).toHaveBeenCalledWith({ enabled: false })
    // The write failed: the switch rolls back.
    await waitFor(() => expect(row.querySelector('input[type="checkbox"]')).toBeChecked())
  })

  it('disables the Agent Teams switch and row on an active Antigravity session', async () => {
    act(() => useChatStore.getState().handleServerMessage(sessionId, {
      type: 'antigravity_session', state: 'active', localSkills: true,
    }))
    render(<ChatInput compact />)
    fireEvent.click(screen.getByLabelText('Open composer tools'))
    const row = await screen.findByRole('option', { name: /Agent Teams/ })
    expect(row).toHaveAttribute('aria-disabled', 'true')
    expect(row).toHaveAttribute('title', t('settings.runtime.antigravity.teamUnavailable'))
    expect(within(row).getByRole('switch')).toBeDisabled()
    fireEvent.click(row)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('agent-team-chip')).toBeNull()
  })

  it.each(['antigravity_session', 'native_agent_session'] as const)(
    'keeps an armed CLI draft blocked until explicitly disarmed after %s binds',
    async type => {
      installElectronFileHost()
      const chat = useChatStore.getState()
      act(() => chat.handleServerMessage(sessionId, { type: 'antigravity_session', state: 'available' }))
      render(<ChatInput compact />)
      setComposerText('Review this')
      fireEvent.click(screen.getByLabelText('Open composer tools'))
      fireEvent.click(await screen.findByRole('option', { name: /Agent Teams/ }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Turn on anyway' }))
      act(() => chat.handleServerMessage(sessionId, { type, state: 'active' }))
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).not.toHaveBeenCalled()
      expect(getComposerText()).toBe('Review this')
      expect(useChatStore.getState().sessions[sessionId]?.queuedUserMessages ?? []).toHaveLength(0)
      fireEvent.click(screen.getByRole('button', { name: 'Remove Agent Teams' }))
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      expect(mocks.wsSend).toHaveBeenCalledTimes(1)
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message', content: 'Review this' }))
    },
  )

  it('sends one message as an Agent Team request while the bubble keeps the typed text', async () => {
    render(<ChatInput compact />)
    setComposerText('Ship the release checklist', 26)

    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click((await screen.findByRole('option', { name: /Agent Teams/ })).querySelector('input[type="checkbox"]')!)

    // Arming costs tokens and time, so the first attempt explains that. Cancel
    // leaves the composer plain; confirming arms it.
    const notice = await screen.findByRole('dialog')
    expect(notice).toHaveTextContent('Uses a lot of tokens')
    fireEvent.click(within(notice).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('agent-team-chip')).not.toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click((await screen.findByRole('option', { name: /Agent Teams/ })).querySelector('input[type="checkbox"]')!)
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Turn on anyway' }))
    const chip = await screen.findByTestId('agent-team-chip')
    expect(chip).toHaveTextContent('Agent Teams')

    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: withAgentTeamRequest('Ship the release checklist'),
      attachments: [],
    })
    const messages = useChatStore.getState().sessions[sessionId]?.messages ?? []
    expect(messages[messages.length - 1]).toMatchObject({ type: 'user_text', content: 'Ship the release checklist' })
    // Armed for one message only.
    expect(screen.queryByTestId('agent-team-chip')).not.toBeInTheDocument()

    // The first turn finished; the next message goes out as a plain one.
    act(() => {
      useChatStore.setState(state => ({ sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId]!, chatState: 'idle' } } }))
    })
    setComposerText('Follow-up', 9)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenLastCalledWith(sessionId, { type: 'user_message', content: 'Follow-up', attachments: [] })
  })

  it('disarms Agent Team from the chip before sending', async () => {
    dismissAgentTeamsNotice()
    render(<ChatInput compact />)
    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click((await screen.findByRole('option', { name: /Agent Teams/ })).querySelector('input[type="checkbox"]')!)
    fireEvent.click(within(await screen.findByTestId('agent-team-chip')).getByRole('button', { name: 'Remove Agent Teams' }))
    expect(screen.queryByTestId('agent-team-chip')).not.toBeInTheDocument()

    setComposerText('Just me', 7)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, { type: 'user_message', content: 'Just me', attachments: [] })
    await finishComposerLoads()
  })

  it('lists a skill under Recently used after it was sent', async () => {
    const design = {
      kind: 'skill' as const, id: 'design', name: 'design', displayName: 'Design',
      description: 'Create interfaces', source: 'user', modelText: 'Use the Skill tool with skill: "design" for this request.',
    }
    mocks.listReferences.mockResolvedValue({ plugins: [], skills: [design] })
    render(<ChatInput compact />)

    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click(await screen.findByRole('option', { name: /^Skills/ }))
    expect(screen.queryByText('Recently used')).not.toBeInTheDocument()
    fireEvent.click(await screen.findByRole('option', { name: /^All skills/ }))
    fireEvent.click(await screen.findByRole('option', { name: /Design/ }))
    expect(document.querySelector('[data-mention-kind="skill"]')).toBeInTheDocument()
    expect(getComposerElement()).toHaveFocus()
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(readRecentSkills()).toEqual(['design'])

    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click(await screen.findByRole('option', { name: /^Skills/ }))
    expect(await screen.findByText('Recently used')).toBeInTheDocument()
    expect(screen.getByRole('combobox')).toHaveFocus()
    expect(screen.getByRole('option', { name: /Design/ })).toBeInTheDocument()
  })

  it('inserts a selected @ file as an inline mention pill and sends its absolute path', async () => {
    mocks.search.mockResolvedValueOnce({
      currentPath: '/repo/backend/src',
      parentPath: '/repo/backend',
      query: 'conditions.py',
      entries: [
        { name: 'conditions.py', path: '/repo/backend/src/conditions.py', isDirectory: false },
      ],
    })

    render(<ChatInput compact />)

    const mention = '@backend/src/conditions.py'
    setComposerText(`${mention} 记一下这个文件讲了什么东西。`, mention.length)

    fireEvent.click(await screen.findByRole('option', { name: 'conditions.py' }))

    // The trigger text becomes an inline pill — no attachment chip is added.
    await waitFor(() => {
      expect(getComposerText()).toBe('@conditions.py 记一下这个文件讲了什么东西。')
    })
    expect(document.querySelector('.composer-mention')).toHaveTextContent('@conditions.py')
    expect(screen.queryByTestId('attachment-chip')).not.toBeInTheDocument()

    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: '@"/repo/backend/src/conditions.py" 记一下这个文件讲了什么东西。',
      attachments: [],
    })
    const messages = useChatStore.getState().sessions[sessionId]?.messages ?? []
    expect(messages[messages.length - 1]).toMatchObject({
      type: 'user_text',
      content: '@conditions.py 记一下这个文件讲了什么东西。',
      modelContent: '@"/repo/backend/src/conditions.py" 记一下这个文件讲了什么东西。',
    })
    expect(getComposerText()).toBe('')
  })

  it('appends a queued expertise follow-up once when reopening a draft with a file mention', async () => {
    const chat = useChatStore.getState()
    chat.setComposerDraft(sessionId, {
      input: 'check @one.ts',
      attachments: [],
      mentions: [{ label: 'one.ts', path: '/repo/one.ts', isDirectory: false, tokenOrdinal: 0 }],
    })
    chat.queueComposerInsertion(sessionId, { text: 'Check the citations.', appendParagraph: true })
    await act(async () => { render(<StrictMode><ChatInput compact /></StrictMode>) })
    expect(getComposerText()).toBe('check @one.ts\n\nCheck the citations.')
    expect(getComposerElement().querySelector('[data-mention-label]')).toBeInTheDocument()
    expect(useChatStore.getState().sessions[sessionId]?.composerInsertion).toBeNull()
    expect(mocks.wsSend).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'user_message' }))
  })

  it('inserts queued inline workspace citations at the current cursor and keeps file context attached', async () => {
    render(<ChatInput compact />)

    setComposerText('请看实现', 2)

    act(() => {
      useChatStore.getState().queueComposerInsertion(sessionId, {
        text: '@"src/App.tsx"',
        reference: {
          kind: 'file',
          path: 'src/App.tsx',
          absolutePath: '/repo/src/App.tsx',
          name: 'App.tsx',
        },
      })
    })

    await waitFor(() => {
      expect(getComposerText()).toBe('请看 @"src/App.tsx" 实现')
    })
    expect(screen.getByText('App.tsx')).toBeInTheDocument()
    expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toMatchObject([
      {
        kind: 'file',
        path: 'src/App.tsx',
        absolutePath: '/repo/src/App.tsx',
        name: 'App.tsx',
      },
    ])

    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: '请看 @"src/App.tsx" 实现',
      attachments: [{
        type: 'file',
        name: 'App.tsx',
        path: '/repo/src/App.tsx',
        isDirectory: undefined,
        lineStart: undefined,
        lineEnd: undefined,
        note: undefined,
        quote: undefined,
      }],
    })
    const messages = useChatStore.getState().sessions[sessionId]?.messages ?? []
    expect(messages[messages.length - 1]).toMatchObject({
      type: 'user_text',
      content: '请看 @"src/App.tsx" 实现',
      modelContent: '@"/repo/src/App.tsx" 请看 @"src/App.tsx" 实现',
      attachments: [{ name: 'App.tsx', path: 'src/App.tsx' }],
    })
  })

  it('inserts a selected @ directory as an inline mention pill and sends its absolute path', async () => {
    mocks.search.mockResolvedValueOnce({
      currentPath: '/repo',
      parentPath: '/',
      query: 'backend',
      entries: [
        { name: 'backend', path: '/repo/backend', relativePath: 'backend', isDirectory: true },
      ],
    })

    render(<ChatInput compact />)

    setComposerText('@backend 讲一下这个目录。', '@backend'.length)

    fireEvent.click(await screen.findByRole('option', { name: /backend/i }))

    await waitFor(() => {
      expect(getComposerText()).toBe('@backend/ 讲一下这个目录。')
    })
    const pill = document.querySelector('.composer-mention')
    expect(pill).toHaveTextContent('@backend/')
    expect(pill).toHaveAttribute('data-mention-path', '/repo/backend')

    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: '@"/repo/backend" 讲一下这个目录。',
      attachments: [],
    })
    const messages = useChatStore.getState().sessions[sessionId]?.messages ?? []
    expect(messages[messages.length - 1]).toMatchObject({
      type: 'user_text',
      content: '@backend/ 讲一下这个目录。',
      modelContent: '@"/repo/backend" 讲一下这个目录。',
    })
  })

  it('serializes only the pill when the same token also exists as literal text', async () => {
    mocks.search.mockResolvedValueOnce({
      currentPath: '/repo',
      parentPath: '/',
      query: 'main',
      entries: [
        { name: 'main.ts', path: '/repo/src/main.ts', isDirectory: false },
      ],
    })

    render(<ChatInput compact />)

    // The first `@main.ts` is literal text the user typed; only the second
    // one goes through the picker and becomes a pill.
    setComposerText('@main.ts 对比 @main', '@main.ts 对比 @main'.length)
    fireEvent.click(await screen.findByRole('option', { name: /main\.ts/ }))

    await waitFor(() => {
      expect(getComposerText()).toBe('@main.ts 对比 @main.ts ')
    })
    expect(document.querySelectorAll('.composer-mention')).toHaveLength(1)

    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    // The literal occurrence stays verbatim; the pill — and only the pill —
    // becomes the @"absolute path" form.
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: '@main.ts 对比 @"/repo/src/main.ts"',
      attachments: [],
    })
  })

  it('deletes a mention pill atomically with Backspace', async () => {
    mocks.search.mockResolvedValueOnce({
      currentPath: '/repo',
      parentPath: '/',
      query: 'backend',
      entries: [
        { name: 'backend', path: '/repo/backend', relativePath: 'backend', isDirectory: true },
      ],
    })

    render(<ChatInput compact />)

    setComposerText('看下 @backend 这个目录', '看下 @backend'.length)
    fireEvent.click(await screen.findByRole('option', { name: /backend/i }))

    await waitFor(() => {
      expect(getComposerText()).toBe('看下 @backend/ 这个目录')
    })

    // Keep the caret exactly where the real picker transition placed it:
    // after the separator space that insertion adds behind the atom. One
    // Backspace must remove that insertion unit, not consume the invisible
    // separator first and make the user press Backspace a second time.
    fireEvent.keyDown(getComposerElement(), { key: 'Backspace' })
    expect(getComposerText()).toBe('看下 这个目录')
    expect(document.querySelector('.composer-mention')).not.toBeInTheDocument()

    // Nothing to serialize any more: the path is gone from the model text too.
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: '看下 这个目录',
      attachments: [],
    })
  })

  it('uses native desktop file paths instead of inlining selected files', async () => {
    installElectronFileHost()
    mocks.dialogOpen.mockResolvedValueOnce([
      '/Users/nanmi/tmp/large-a.log',
      'C:\\Users\\Nanmi\\Desktop\\large-b.zip',
    ])

    render(<ChatInput compact />)

    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click(screen.getByText('Add files or photos'))

    expect(await screen.findByText('large-a.log')).toBeInTheDocument()
    expect(await screen.findByText('large-b.zip')).toBeInTheDocument()

    const input = getComposerElement()
    setComposerText('analyze these', 'analyze these'.length)
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: 'analyze these',
      attachments: [
        expect.objectContaining({
          type: 'file',
          name: 'large-a.log',
          path: '/Users/nanmi/tmp/large-a.log',
          data: undefined,
        }),
        expect.objectContaining({
          type: 'file',
          name: 'large-b.zip',
          path: 'C:\\Users\\Nanmi\\Desktop\\large-b.zip',
          data: undefined,
        }),
      ],
    })
  })

  it('accepts native desktop file drops on the active session composer as path-only attachments', async () => {
    installElectronFileHost()

    render(<ChatInput compact />)

    const panel = screen.getByTestId('chat-input-panel')
    Object.defineProperty(panel, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        right: 640,
        bottom: 180,
        width: 640,
        height: 180,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })

    await waitFor(() => {
      expect(mocks.webviewDragHandlers).toHaveLength(1)
    })

    act(() => {
      mocks.webviewDragHandlers[0]?.({
        payload: { type: 'over', position: { x: 24, y: 24 } },
      })
    })
    expect(screen.getByTestId('chat-input-drop-overlay')).toBeInTheDocument()

    act(() => {
      mocks.webviewDragHandlers[0]?.({
        payload: {
          type: 'drop',
          position: { x: 24, y: 24 },
          paths: ['/Users/nanmi/drop/large-a.log'],
        },
      })
    })

    expect(await screen.findByText('large-a.log')).toBeInTheDocument()
    expect(screen.queryByTestId('chat-input-drop-overlay')).not.toBeInTheDocument()

    const input = getComposerElement()
    setComposerText('analyze dropped file', 'analyze dropped file'.length)
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: 'analyze dropped file',
      attachments: [
        expect.objectContaining({
          type: 'file',
          name: 'large-a.log',
          path: '/Users/nanmi/drop/large-a.log',
          data: undefined,
        }),
      ],
    })
  })

  it('pastes copied desktop files into the active session as path-only attachments', async () => {
    installElectronFileHost()
    const copiedFile = new File(['# Project notes'], 'ignored-name.md', { type: 'text/markdown' })
    Object.defineProperty(copiedFile, 'path', {
      configurable: true,
      value: 'C:\\Users\\Nanmi\\Desktop\\project-notes.md',
    })

    render(<ChatInput compact />)

    const input = getComposerElement()
    fireEvent.paste(input, {
      clipboardData: {
        files: [],
        // ProseMirror reads text data before consulting our paste handler, so
        // the stub has to answer like a real DataTransfer.
        getData: () => '',
        items: [{
          kind: 'file',
          type: 'text/markdown',
          getAsFile: () => copiedFile,
        }],
      },
    })

    expect(await screen.findByText('project-notes.md')).toBeInTheDocument()

    setComposerText('review this document', 'review this document'.length)
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: 'review this document',
      attachments: [
        expect.objectContaining({
          type: 'file',
          name: 'project-notes.md',
          path: 'C:\\Users\\Nanmi\\Desktop\\project-notes.md',
          data: undefined,
        }),
      ],
    })
  })

  it('preserves Feishu-style paragraph breaks when pasting text', async () => {
    render(<ChatInput compact />)

    const input = getComposerElement()
    fireEvent.paste(input, {
      clipboardData: {
        files: [],
        items: [],
        types: ['text/plain', 'text/html'],
        getData: (type: string) => {
          if (type === 'text/plain') return '第一行\r\n第二行\r\n\r\n第四行'
          if (type === 'text/html') {
            return '<div><span>第一行</span></div><div><span>第二行</span></div><div><br></div><div><span>第四行</span></div>'
          }
          return ''
        },
      },
    })

    await waitFor(() => {
      expect(getComposerText()).toBe('第一行\n第二行\n\n第四行')
    })
  })

  describe('pending composer files', () => {
    function startFile(source: 'paste' | 'drop' | 'select' | 'picker') {
      const readers: FileReader[] = []
      vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader) {
        readers.push(this)
      })
      const file = new File(['late'], 'late.txt', { type: 'text/plain' })
      const transfer = { types: ['Files'], files: [file], getData: () => '' }
      const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!
      const select = () => fireEvent.change(picker, { target: { files: [file] } })
      if (source === 'drop') {
        fireEvent.drop(screen.getByTestId('chat-input-panel'), { dataTransfer: transfer })
      } else if (source === 'paste') {
        fireEvent.paste(getComposerElement(), { clipboardData: transfer })
      } else {
        const open = vi.spyOn(picker, 'click')
        fireEvent.click(screen.getByLabelText('Open composer tools'))
        fireEvent.click(screen.getByText('Add files or photos'))
        expect(open).toHaveBeenCalledOnce()
        if (source === 'select') select()
      }
      expect(readers).toHaveLength(source === 'picker' ? 0 : 1)
      return async (success = true) => {
        await act(async () => {
          if (source === 'picker') select()
          for (const reader of readers) {
            if (success) Object.defineProperty(reader, 'result', { value: 'data:text/plain;base64,bGF0ZQ==' })
            reader.dispatchEvent(new Event(success ? 'load' : 'error'))
            reader.dispatchEvent(new Event('loadend'))
          }
        })
      }
    }

    const send = () => fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
    const frames = () => mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')

    it.each(['send', 'queue', 'failure'] as const)('blocks phone submission during file reads (%s)', async action => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'))
      viewportMocks.isMobile = true
      if (action === 'queue') {
        useChatStore.setState(state => ({ sessions: { [sessionId]: {
          ...state.sessions[sessionId]!, chatState: 'streaming',
        } } }))
      }
      render(<ChatInput compact />)
      setComposerText('read this')
      const finish = startFile('select')
      send()
      expect(getComposerText()).toBe('read this')
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
      const submit = screen.getByRole('button', { name: action === 'queue' ? 'Queue message' : 'Run' })
      expect(submit).toBeDisabled()
      expect(submit).toHaveAttribute('aria-busy', 'true')
      if (action === 'queue') expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
      await finish(action !== 'failure')
      expect(submit).toBeEnabled()
      expect(frames()).toEqual([])
      if (action === 'failure') {
        expect(getComposerText()).toBe('read this')
        expect(useUIStore.getState().toasts.at(-1)?.type).toBe('error')
        return
      }
      fireEvent.click(submit)
      const outgoing = action === 'queue' ? workspace.getQueue(sessionId) : frames().map(([, frame]) => frame)
      expect(outgoing).toMatchObject([{
        content: 'read this', attachments: [{ name: 'late.txt', data: 'data:text/plain;base64,bGF0ZQ==' }],
      }])
    })

    it.each(['', 'current draft'])('blocks phone guidance during file reads with "%s"', async draft => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      useChatStore.setState(state => ({ sessions: { [sessionId]: {
        ...state.sessions[sessionId]!, chatState: 'streaming',
      } } }))
      useChatStore.getState().queueUserMessage(sessionId, { content: 'Original', displayContent: 'Original' })
      render(<ChatInput compact />)
      if (draft) setComposerText(draft)
      const guide = screen.getByRole('button', { name: /Guide/ })
      let finish!: ReturnType<typeof startFile>
      act(() => {
        finish = startFile('paste')
        fireEvent.click(guide)
      })
      expect(frames()).toEqual([])
      expect(guide).toBeDisabled()
      expect(guide).toHaveAttribute('aria-busy', 'true')
      await finish()
      expect(guide).toBeEnabled()
      fireEvent.click(guide)
      expect(frames()).toMatchObject([[sessionId, { content: draft, attachments: [{ name: 'late.txt' }] }]])
    })

    it.each(['drop', 'paste', 'select', 'picker'] as const)('isolates a late %s when switching chats', async source => {
      const child = 'side-files'
      useSideChatStore.setState({ entries: {
        [child]: { sessionId: child, parentSessionId: sessionId, workDir: '/child', title: 'Side', ephemeral: true },
      } })
      useChatStore.setState(state => ({ sessions: { ...state.sessions, [child]: { ...state.sessions[sessionId]! } } }))
      const view = render(<ChatInput sessionId={sessionId} compact />)
      setComposerText('original')
      const finish = startFile(source)
      view.rerender(<ChatInput sessionId={child} compact />)
      setComposerText('child')
      await finish()
      send()
      expect(frames()).toEqual([[child, { type: 'user_message', content: 'child', attachments: [] }]])
      await act(async () => view.rerender(<ChatInput sessionId={sessionId} compact />))
      expect(getComposerText()).toBe('original')
    })

    it.each(['drop', 'paste', 'select', 'picker'] as const)('invalidates a %s on same-text rewind', async source => {
      render(<ChatInput compact />)
      setComposerText('same')
      const finish = startFile(source)
      act(() => useChatStore.getState().queueComposerPrefill(sessionId, {
        text: 'same', attachments: [{ type: 'file', path: '/repo/kept.md', name: 'kept.md' }],
      }))
      await finish()
      send()
      expect(frames()).toEqual([[sessionId, expect.objectContaining({
        content: 'same', attachments: [expect.objectContaining({ name: 'kept.md' })],
      })]])
    })

    it.each(['send', 'queue', 'history', 'clear', 'replace', 'same-text edit'] as const)('discards a late drop after %s', async action => {
      useChatStore.setState(state => ({ sessions: { [sessionId]: {
        ...state.sessions[sessionId]!,
        chatState: action === 'queue' ? 'streaming' : 'idle',
        messages: [{ id: 'older', type: 'user_text', content: 'earlier prompt', timestamp: 1 }],
      } } }))
      render(<ChatInput compact />)
      setComposerText('original')
      const finish = startFile('drop')
      if (action === 'send' || action === 'queue') {
        send()
        expect(getComposerText()).toBe('')
        act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'status', state: 'idle' }))
        setComposerText('next')
      } else if (action === 'history') {
        fireEvent.keyDown(getComposerElement(), { key: 'ArrowUp' })
        expect(getComposerText()).toBe('earlier prompt')
      } else {
        if (action === 'clear') setComposerText('')
        setComposerText(action === 'replace' ? 'different' : 'original')
      }
      const next = getComposerText()
      await finish()
      expect(screen.queryByTestId('composer-attachment-tray')).toBeNull()
      send()
      expect(frames().at(-1)).toEqual([sessionId, { type: 'user_message', content: next, attachments: [] }])
    })

    it('keeps a pending side chat file through typing and an append-only prefill', async () => {
      const child = 'side-files'
      useSideChatStore.setState({ entries: {
        [child]: { sessionId: child, parentSessionId: sessionId, workDir: '/child', title: 'Side', ephemeral: true },
      } })
      useChatStore.setState(state => ({ sessions: { ...state.sessions, [child]: { ...state.sessions[sessionId]! } } }))
      render(<ChatInput sessionId={child} compact />)
      setComposerText('same', 4)
      const finish = startFile('drop')
      const editor = getComposerView()
      act(() => editor.dispatch(editor.state.tr.insertText(' draft')))
      act(() => useChatStore.getState().queueComposerPrefill(child, {
        text: '', mode: 'append', attachments: [{ type: 'file', path: '/child/keep.md', name: 'keep.md' }],
      }))
      await finish()
      send()
      expect(frames()).toEqual([[child, expect.objectContaining({
        content: 'same draft',
        attachments: [expect.objectContaining({ name: 'keep.md' }), expect.objectContaining({ name: 'late.txt' })],
      })]])
    })

    it('retires a hidden chooser before opening another one in the same session', async () => {
      const view = render(<ChatInput compact />)
      setComposerText('keep')
      const finish = startFile('picker')
      view.rerender(<ChatInput compact visible={false} />)
      view.rerender(<ChatInput compact />)
      fireEvent.click(screen.getByLabelText('Open composer tools'))
      fireEvent.click(screen.getByText('Add files or photos'))
      const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')!
      fireEvent.change(input, { target: { files: [new File(['new'], 'new.txt')] } })
      await finish()
      send()
      expect(frames()).toEqual([[sessionId, expect.objectContaining({
        content: 'keep', attachments: [expect.objectContaining({ name: 'new.txt' })],
      })]])
    })

    it('invalidates the native picker before a rewind can inherit its result', async () => {
      installElectronFileHost()
      let choose!: (paths: string[]) => void
      mocks.dialogOpen.mockReturnValueOnce(new Promise(resolve => { choose = resolve }))
      render(<ChatInput compact />)
      fireEvent.click(screen.getByLabelText('Open composer tools'))
      fireEvent.click(screen.getByText('Add files or photos'))
      expect(mocks.dialogOpen).toHaveBeenCalledOnce()
      act(() => useChatStore.getState().queueComposerPrefill(sessionId, { text: 'restored' }))
      await act(async () => choose(['/private/late.txt']))
      send()
      expect(frames()).toEqual([[sessionId, { type: 'user_message', content: 'restored', attachments: [] }]])
    })
  })

  it('ignores pasted files that finish loading after the prompt was sent', async () => {
    class DeferredFileReader {
      result: string | ArrayBuffer | null = null
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null

      readAsDataURL(file: Blob) {
        pendingReaders.push({ reader: this, file })
      }
    }
    const pendingReaders: Array<{ reader: DeferredFileReader; file: Blob }> = []
    vi.stubGlobal('FileReader', DeferredFileReader)

    render(<ChatInput compact />)

    const input = getComposerElement()
    const file = new File(['image'], 'late.png', { type: 'image/png' })

    fireEvent.paste(input, {
      clipboardData: {
        files: [],
        // ProseMirror reads text data before consulting our paste handler, so
        // the stub has to answer like a real DataTransfer.
        getData: () => '',
        items: [{
          kind: 'file',
          type: 'image/png',
          getAsFile: () => file,
        }],
      },
    })
    expect(pendingReaders).toHaveLength(1)

    setComposerText('send now', 'send now'.length)
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: 'send now',
      attachments: [],
    })

    act(() => {
      pendingReaders[0]!.reader.result = 'data:image/png;base64,LATE'
      pendingReaders[0]!.reader.onload?.({} as ProgressEvent<FileReader>)
    })

    await waitFor(() => {
      expect(screen.queryByAltText(/pasted-image-/)).not.toBeInTheDocument()
    })
  })

  it('keeps slash and @ popovers outside the drop target clipping context', async () => {
    mocks.search.mockResolvedValueOnce({
      currentPath: '/repo',
      parentPath: null,
      query: '',
      entries: [
        { name: 'README.md', path: '/repo/README.md', isDirectory: false },
      ],
    })

    render(<ChatInput compact />)

    const panel = screen.getByTestId('chat-input-panel')

    setComposerText('/mcp', 4)
    expect(await screen.findByRole('option', { name: '/mcp' })).toBeInTheDocument()
    expect(panel).toHaveClass('overflow-visible')
    expect(panel).not.toHaveClass('overflow-hidden')

    setComposerText('@readme', 7)
    expect(await screen.findByText('README.md')).toBeInTheDocument()
    expect(panel).toHaveClass('overflow-visible')
    expect(panel).not.toHaveClass('overflow-hidden')
  })

  it.each([320, 400, 529, 530, 640])('keeps the toolbar actions at their width and lets the leading group give way in a %ipx desktop column', async (width) => {
    stubComposerColumnWidth(width)
    await act(async () => { render(<ChatInput compact />) })
    expect(screen.getByTestId('chat-input-toolbar')).toHaveAttribute('data-model-row')
    expect(screen.getByRole('button', { name: 'Model' })).toBeEnabled()
    expect(screen.getByTestId('chat-input-toolbar-leading')).toHaveClass('min-w-0', 'shrink')
    if (width >= 530) {
      expect(screen.getByTestId('chat-input-toolbar-location')).toHaveClass('min-w-0', 'flex-1')
    }
    expect(screen.getByTestId('chat-input-toolbar-trailing')).toHaveClass('shrink-0', 'justify-end')
    expect(screen.getByTestId('model-selector-shell')).toHaveClass('shrink-0')
    expect(screen.getByRole('button', { name: 'Run' })).toHaveClass('shrink-0')
  })

  it('uses larger icon-only mobile action buttons for browser H5 access', async () => {
    viewportMocks.isMobile = true
    mocks.search.mockResolvedValueOnce({
      currentPath: '/repo',
      parentPath: null,
      query: 'cond',
      entries: [
        { name: 'conditions.py', path: '/repo/conditions.py', isDirectory: false },
      ],
    })

    render(<ChatInput />)

    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })

    setComposerText('ship it', 7)

    expect(screen.getByRole('button', { name: 'Open composer tools' })).toHaveClass('h-11', 'w-11')
    expect(screen.getByRole('button', { name: 'Run' })).toHaveClass('h-11', 'w-11')
    expect(screen.queryByText('Run')).not.toBeInTheDocument()
    expect(screen.getByTestId('chat-input-shell')).toHaveClass('px-3')
    expect(screen.getByTestId('chat-input-shell').className).toContain('safe-area-inset-bottom')
    // `glass-panel--composer` carries the composer step of the shadow scale.
    // The phone branch used to swap it for a `shadow-[…]` utility, which loses
    // to `.glass-panel`'s own `box-shadow` on stylesheet order — so the phone
    // composer silently rendered the floating-overlay shadow instead.
    expect(screen.getByTestId('chat-input-panel')).toHaveClass('glass-panel--composer')
    expect(screen.getByTestId('chat-input-panel')).not.toHaveClass('workbench-composer')
    expect(screen.getByTestId('chat-input-panel')).toHaveClass('rounded-[var(--radius-xl)]')
    expect(screen.getByTestId('chat-input-panel')).not.toHaveClass('rounded-b-none')
    expect(screen.getByTestId('chat-input-toolbar-leading')).toHaveClass('shrink-0', 'gap-1')
    expect(screen.getByTestId('chat-input-toolbar-trailing')).toHaveClass('min-w-0', 'flex-1', 'justify-end', 'gap-1')
    expect(screen.getByTestId('model-selector-shell')).toHaveClass('min-w-0', 'flex-1')

    setComposerText('@cond', 5)

    expect(await screen.findByText('conditions.py')).toBeInTheDocument()
    const fileSearchMenu = screen.getByRole('listbox', { name: 'References' })
    expect(fileSearchMenu).toHaveClass('min-w-0')
    expect(fileSearchMenu).not.toHaveClass('min-w-[480px]')
    expect(fileSearchMenu).not.toHaveTextContent('Navigate')
  })

  it('opens the composer usage panel with a timed Antigravity reply without token totals', async () => {
    const receive = useChatStore.getState().handleServerMessage
    receive(sessionId, { type: 'antigravity_session', state: 'active',
      snapshot: { runId: 'agy', seq: 1, contextUsed: 40, contextSize: 100 } })
    render(<ChatInput />)
    act(() => {
      receive(sessionId, { type: 'status', state: 'thinking' })
      receive(sessionId, { type: 'content_start', blockType: 'text' })
      receive(sessionId, { type: 'content_delta', text: 'a'.repeat(160) })
      receive(sessionId, { type: 'runtime_turn', runtime: {
        sessionId, runId: 'agy', seq: 2, eventId: 'event', at: 100, turnId: 'turn', origin: 'user',
        source: 'engine', kind: 'turn.completed', reason: 'end_turn',
      } })
      receive(sessionId, { type: 'message_complete', usageScope: 'unavailable',
        usage: { input_tokens: 0, output_tokens: 0 },
        timing: { duration_ms: 42000, duration_api_ms: 2300, ttft_ms: 300, decode_ms: 2000 } })
    })
    fireEvent.click(screen.getByTestId('context-usage-indicator'))
    expect(await screen.findByTestId('turn-speed')).toHaveTextContent('≈20 tok/s')
    expect(screen.getByTestId('turn-wait')).toHaveTextContent('300ms')
    expect(screen.getByTestId('measured-turns')).toHaveTextContent('1')
  })

  it('links mobile tools to the dialog and preserves the draft on close and outside taps', async () => {
    viewportMocks.isMobile = true
    render(<ChatInput />)
    setComposerText('Keep my draft', 13)
    const trigger = screen.getByRole('button', { name: 'Open composer tools' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
    for (const target of ['close', 'scrim']) {
      trigger.focus()
      fireEvent.click(trigger)
      const sheet = screen.getByRole('dialog', { name: 'Tools and settings' })
      expect(sheet).toHaveFocus()
      expect(document.getElementById(trigger.getAttribute('aria-controls')!)).toBe(sheet)
      fireEvent.click(target === 'close' ? within(sheet).getByRole('button', { name: 'Close' }) : sheet.parentElement!)
      expect(trigger).toHaveFocus()
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(getComposerText()).toBe('Keep my draft')
    }
    await finishComposerLoads()
  })

  it('keeps a deferred phone model action with the composer that opened the tools sheet', async () => {
    viewportMocks.isMobile = true
    const { rerender } = render(<ChatInput sessionId={sessionId} />)
    const chooseModel = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
      fireEvent.click(screen.getByRole('button', { name: /Model and effort/ }))
    }
    chooseModel()
    rerender(<ChatInput sessionId="second" />)
    await act(async () => {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    })
    expect(screen.getByTestId('model-selector-shell')).toHaveAttribute('data-session', 'second')
    expect(screen.queryByTestId('model-selector-dropdown')).toBeNull()

    chooseModel()
    expect(await screen.findByTestId('model-selector-dropdown')).toBeVisible()
  })

  it('opens the paired browser list from the active chat without requiring an on-screen replay anchor', async () => {
    viewportMocks.isMobile = true
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.browserViewer = true
    const openBrowser = vi.spyOn(workspace, 'openBrowser').mockReturnValue(true)
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    render(<ChatInput />)
    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    const sheet = within(screen.getByTestId('mobile-composer-sheet'))
    expect(sheet.queryByRole('button', { name: 'Browser' })).toBeNull()
    act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'browser_activity', sessionId, activities: [] }))
    fireEvent.click(sheet.getByRole('button', { name: 'Browser' }))
    expect(screen.queryByTestId('mobile-composer-sheet')).toBeNull()
    await waitFor(() => expect(openBrowser).toHaveBeenCalledExactlyOnceWith(sessionId))
    expect(mocks.wsSend).not.toHaveBeenCalled()
  })

  it('moves the low-frequency controls off the phone toolbar into the + sheet', async () => {
    viewportMocks.isMobile = true

    render(<ChatInput />)
    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })

    // Context usage stays mounted to keep tracking, but takes no toolbar slot.
    expect(screen.getByTestId('context-usage-indicator')).not.toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Open composer tools' }))
    const sheet = screen.getByTestId('mobile-composer-sheet')
    expect(within(sheet).getByRole('button', { name: /Execution Permissions/ })).toHaveTextContent('Ask permissions')
    // The phone sheet must not grab focus: that would throw the keyboard up
    // over the list that was just opened.
    expect(within(sheet).getByRole('combobox')).not.toHaveFocus()

    fireEvent.click(within(sheet).getByRole('button', { name: /^Context/ }))

    // One sheet at a time: the + sheet closes before the breakdown opens.
    expect(screen.queryByTestId('mobile-composer-sheet')).not.toBeInTheDocument()
    expect(await screen.findByTestId('context-usage-sheet')).toBeInTheDocument()
  })

  it('keeps the same targeted Stop on a phone while approval replaces the composer', async () => {
    viewportMocks.isMobile = true
    const turnId = 'first-turn'
    const request = { requestId: 'request', toolName: 'Write', input: { file_path: '/project/file' } }
    useChatStore.setState(state => ({ sessions: { [sessionId]: {
      ...state.sessions[sessionId]!, chatState: 'thinking', stopTurnId: turnId, pendingPermission: request,
    } } }))
    await act(async () => { render(<ChatInput />) })
    const dock = within(screen.getByTestId('mobile-approval-dock'))
    const stop = dock.getByRole('button', { name: 'Stop' })
    expect(stop).toHaveClass('h-11', 'w-11')
    fireEvent.click(stop)
    expect(mocks.wsSend).toHaveBeenCalledExactlyOnceWith(sessionId, { type: 'stop_generation', target: { sessionId, turnId } })
    expect(stop).toBeDisabled()
    expect(useChatStore.getState().sessions[sessionId]?.pendingPermission).toBe(request)
  })

  it('hands the phone composer slot to the approval bar while a request waits, and takes it back', async () => {
    viewportMocks.isMobile = true
    render(<ChatInput />)
    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })
    const request = { requestId: 'perm-1', toolName: 'Bash', toolUseId: 'toolu-1', input: { command: 'bun run build' } }

    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: { ...state.sessions[sessionId]!, pendingPermission: request, pendingPermissions: { [request.requestId]: request } },
        },
      }))
    })
    expect(screen.getByTestId('mobile-approval-dock')).toHaveTextContent('bun run build')
    expect(screen.queryByTestId('chat-input-panel')).not.toBeInTheDocument()

    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: { ...state.sessions[sessionId]!, pendingPermission: null, pendingPermissions: {} },
        },
      }))
    })
    expect(screen.queryByTestId('mobile-approval-dock')).not.toBeInTheDocument()
    expect(screen.getByTestId('chat-input-panel')).toBeInTheDocument()
  })

  it('leaves the desktop composer alone while a request waits, since the card is in the transcript', async () => {
    render(<ChatInput />)
    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })
    const request = { requestId: 'perm-1', toolName: 'Bash', toolUseId: 'toolu-1', input: { command: 'bun run build' } }
    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: { ...state.sessions[sessionId]!, pendingPermission: request, pendingPermissions: { [request.requestId]: request } },
        },
      }))
    })
    expect(screen.queryByTestId('mobile-approval-dock')).not.toBeInTheDocument()
    expect(screen.getByTestId('chat-input-panel')).toBeInTheDocument()
  })

  it('keeps the active-session toolbar in flow so multiline caret cannot render behind controls', async () => {
    render(<ChatInput />)

    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })

    const input = screen.getByRole('textbox')
    const toolbar = screen.getByTestId('chat-input-toolbar')

    expect(toolbar).not.toHaveClass('absolute')
    expect(toolbar).toHaveClass('pt-1.5')
    expect(input).not.toHaveClass('pb-12')
    expect(input).not.toHaveClass('pb-14')
  })

  // The draft and the live session render the same composer, so the row that
  // carries the location, the permission mode and the model has to sit in the
  // same place in both. The live one used to weld itself to the panel edge
  // with `-mx-4 -mb-4`, which pulled every control 4px left and stretched the
  // divider across the panel the moment the first message landed.
  it('keeps the composer toolbar in place when a draft turns into a live session', async () => {
    const { unmount } = render(<ChatInput variant="hero" />)

    const draftToolbar = screen.getByTestId('chat-input-toolbar')
    const draftPanel = screen.getByTestId('chat-input-panel')
    const draftGeometry = { toolbar: draftToolbar.className, panel: draftPanel.className }
    expect(draftToolbar.className).not.toMatch(/-m[xy]-\d/)
    unmount()

    const live = render(<ChatInput variant="default" />)

    // Same row, same card: nothing shifts when the first message lands.
    expect(screen.getByTestId('chat-input-toolbar').className).toBe(draftGeometry.toolbar)
    expect(screen.getByTestId('chat-input-panel').className).toBe(draftGeometry.panel)
    live.unmount()

    // The narrow composer is the same card too; only the shell's outer
    // padding follows `compact`.
    render(<ChatInput compact />)

    expect(screen.getByTestId('chat-input-toolbar').className).toBe(draftGeometry.toolbar)
    expect(screen.getByTestId('chat-input-toolbar').className).not.toMatch(/-m[xy]-\d/)
    await finishComposerLoads()
  })

  // The hero row is `flex`, and a paragraph holding an unbreakable run (a
  // long URL, a hash) has a huge min-content size that `overflow-wrap:
  // break-word` does not shrink. Without `min-w-0` the flex item refuses to
  // shrink below it, so the whole editor grows past the panel's right border
  // and every line stops wrapping at the panel edge.
  it('keeps min-w-0 on the hero composer wrapper so unbreakable runs cannot widen it', async () => {
    render(<ChatInput variant="hero" />)

    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })

    const wrapper = getComposerElement().parentElement
    expect(wrapper).toHaveClass('flex-1')
    expect(wrapper).toHaveClass('min-w-0')
    expect(getComposerElement()).toHaveClass('chat-reading-text')
  })

  it.each([false, true])('shares the transcript reading width with compact=%s', (compact) => {
    const { container } = render(<ChatInput compact={compact} />)
    const readingColumn = Array.from(container.querySelectorAll('div')).find((element) =>
      element.classList.contains('max-w-[var(--chat-content-max-width)]'))
    expect(readingColumn).toBeTruthy()
    expect(readingColumn?.contains(getComposerElement())).toBe(true)
    expect(getComposerElement()).toHaveClass('chat-reading-text')
    return finishComposerLoads()
  })

  it('uses Shift+Enter for a newline when Enter is the configured send shortcut', async () => {
    useSettingsStore.setState({
      chatSendBehavior: 'enter',
    })

    render(<ChatInput />)

    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })

    const input = getComposerElement()
    setComposerText('firstsecond', 5)

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })

    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(getComposerText()).toBe('first\nsecond')

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: 'first\nsecond',
      attachments: [],
    })
  })

  it.each([
    ['Ctrl+Enter', { ctrlKey: true }],
    ['Command+Enter', { metaKey: true }],
  ])('uses Enter or Shift+Enter for newlines and %s to send when configured', async (_shortcut, modifier) => {
    useSettingsStore.setState({
      chatSendBehavior: 'modifierEnter',
    })

    render(<ChatInput />)

    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })

    const input = getComposerElement()
    setComposerText('firstsecond', 5)

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(getComposerText()).toBe('first\nsecond')

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(getComposerText()).toBe('first\n\nsecond')

    fireEvent.keyDown(input, { key: 'Enter', ...modifier })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: 'first\n\nsecond',
      attachments: [],
    })
  })

  it('opens the model selector for /model without sending a user message', async () => {
    useSettingsStore.setState({
      chatSendBehavior: 'enter',
    })

    render(<ChatInput />)

    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })

    const input = getComposerElement()
    setComposerText('/model', 6)

    fireEvent.keyDown(input, { key: 'Enter' })

    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(await screen.findByTestId('model-selector-dropdown')).toHaveTextContent('Model selector opened')
    expect(getComposerText()).toBe('')
  })

  it('opens actionable /save-workflow help locally without creating a silent user turn', async () => {
    useSettingsStore.setState({ chatSendBehavior: 'enter' })
    render(<ChatInput />)

    const beforeMessages = useChatStore.getState().sessions[sessionId]!.messages
    setComposerText('/save-workflow', '/save-workflow'.length)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(await screen.findByText('Save workflow')).toBeInTheDocument()
    expect(screen.getByText(/Complete a workflow in this session/)).toBeInTheDocument()
    expect(useChatStore.getState().sessions[sessionId]!.messages).toBe(beforeMessages)
    expect(getComposerText()).toBe('')
  })

  it('saves a completed runtime workflow through the composer command', async () => {
    useSettingsStore.setState({ chatSendBehavior: 'enter' })
    const runId = 'wf_save-flow-abc'
    act(() => {
      const handle = useChatStore.getState().handleServerMessage
      handle(sessionId, {
        type: 'system_notification',
        subtype: 'task_started',
        data: {
          task_id: 'workflow-save-flow',
          task_type: 'local_workflow',
          workflow_name: 'generated-audit',
          workflow_run_id: runId,
        },
      })
      handle(sessionId, {
        type: 'system_notification',
        subtype: 'task_progress',
        data: {
          task_id: 'workflow-save-flow',
          workflow_run_id: runId,
          workflow_progress: [
            { type: 'workflow_phase', index: 1, title: 'Scan' },
            {
              type: 'workflow_agent',
              index: 1,
              label: 'scan routes',
              state: 'done',
              phaseIndex: 1,
              agentId: 'agent-save-flow',
            },
          ],
        },
      })
      handle(sessionId, {
        type: 'system_notification',
        subtype: 'task_notification',
        data: {
          task_id: 'workflow-save-flow',
          workflow_run_id: runId,
          status: 'completed',
        },
      })
    })

    const script = [
      "export const meta = { name: 'generated-audit', description: 'Audit routes' }",
      "return await agent('scan routes')",
    ].join('\n')
    const getRun = vi.spyOn(workflowsApi, 'getRun').mockResolvedValue({
      runId,
      sessionId,
      workflowName: 'generated-audit',
      scriptPath: '/tmp/generated-audit.js',
      startedAt: 1,
      completedAgents: 1,
      status: 'completed',
      script,
      agents: [],
    })
    const save = vi.spyOn(workflowsApi, 'save').mockResolvedValue({
      ok: true,
      name: 'release-audit',
      filePath: '/repo/.claude/workflows/release-audit.js',
    })

    render(<ChatInput />)
    setComposerText('/save-workflow', '/save-workflow'.length)
    fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

    await waitFor(() => expect(getRun).toHaveBeenCalledWith(sessionId, runId))
    fireEvent.change(
      await screen.findByRole('textbox', { name: 'Command name' }),
      { target: { value: 'release-audit' } },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save workflow' }))

    await waitFor(() => {
      expect(save).toHaveBeenCalledWith(
        script,
        'project',
        '/repo',
        'release-audit',
      )
    })
    expect(await screen.findByText(t('slash.saveWorkflow.success', { name: 'release-audit' }))).toBeInTheDocument()
    fireEvent.keyDown(getComposerElement(), { key: 'Escape' })
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'))
    const list = vi.spyOn(workflowsApi, 'list').mockResolvedValue({ workflows: [
      { name: 'release-audit', description: 'Audit routes', source: 'projectSettings' },
    ] })
    fireEvent.click(screen.getByLabelText('Open composer tools'))
    fireEvent.click(await screen.findByRole('option', { name: /^Workflows/ }))
    const workflow = await screen.findByRole('option', { name: /release-audit/ })
    await act(async () => { fireEvent.click(workflow) })
    expect(list).toHaveBeenCalledWith('/repo')
    expect(getComposerText()).toBe('/release-audit ')
    expect(mocks.wsSend).not.toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({ type: 'user_message' }),
    )
  })

  it('submits /clear from an active session instead of completing it to /goal', async () => {
    render(<ChatInput />)

    setComposerText('/clear', 6)
    expect(await screen.findByRole('option', { name: '/clear' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: '/goal' })).not.toBeInTheDocument()

    act(() => fireEvent.keyDown(getComposerElement(), { key: 'Enter' }))
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message', content: '/clear', attachments: [],
    })
    await finishComposerLoads()
  })

  it('prioritizes active-session slash commands by command name when filtering', async () => {
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          ...useChatStore.getState().sessions[sessionId]!,
          slashCommands: [
            {
              name: 'agent-team-orchestrator',
              description: 'Agent Teams can use Subagent orchestration.',
              kind: 'skill',
              source: 'user',
            },
            {
              name: 'lark-calendar',
              description: 'Includes suggestion helpers.',
              kind: 'skill',
              source: 'user',
            },
            {
              name: 'superpowers:brainstorming',
              description: 'Creative work planning.',
              kind: 'skill',
              source: 'user',
            },
          ],
        },
      },
    })

    render(<ChatInput />)

    await waitFor(() => {
      expect(mocks.getGitInfo).toHaveBeenCalledWith(sessionId)
    })

    setComposerText('/su', 3)

    await waitFor(() => {
      const commandButtons = screen
        .getAllByRole('option')
        .filter((option) => option.textContent?.includes('Creative work planning.'))
      expect(commandButtons[0]).toHaveTextContent('superpowers:brainstorming')
      expect(commandButtons[0]).toHaveTextContent('Personal')
    })
  })

  it('groups commands before skills and shows each skill source accurately', async () => {
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          ...useChatStore.getState().sessions[sessionId]!,
          slashCommands: [
            {
              name: 'future-native-command',
              description: 'A CLI command unknown to this desktop build.',
              kind: 'command',
            },
            {
              name: 'audit',
              description: 'Audit product UX.',
              kind: 'skill',
              source: 'project',
            },
            {
              name: 'drawing:render',
              description: 'Render an illustration.',
              kind: 'skill',
              source: 'plugin',
            },
          ],
        },
      },
    })

    render(<ChatInput />)

    setComposerText('/a', 2)

    const systemCommand = await screen.findByRole('option', { name: '/status' })
    const futureNativeCommand = screen.getByText('/future-native-command')
    const skillsHeading = screen.getByText('Skills')
    const projectSkill = screen.getByText('audit')
    const pluginSkill = screen.getByText('drawing:render')
    const listbox = screen.getByRole('listbox', { name: 'Slash commands' })
    const combobox = screen.getByRole('combobox')

    expect(systemCommand.compareDocumentPosition(skillsHeading)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    expect(futureNativeCommand.compareDocumentPosition(skillsHeading)).toBe(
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

    render(<ChatInput />)

    await waitFor(() => {
      expect(mocks.listAgents).toHaveBeenCalledWith('/repo')
    })

    setComposerText('/debug', 6)

    const agentOption = await screen.findByText('/agent debugger')
    fireEvent.click(agentOption)

    expect(getComposerText()).toBe('/agent debugger ')
    await finishComposerLoads()
  })

  it('selects a highlighted agent entry from /agent without sending until the configured send shortcut is used', async () => {
    useSettingsStore.setState({
      chatSendBehavior: 'modifierEnter',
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

    render(<ChatInput />)

    await waitFor(() => {
      expect(mocks.listAgents).toHaveBeenCalledWith('/repo')
    })

    const input = getComposerElement()
    setComposerText('/agent', 6)

    await screen.findByText('/agent debugger')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(getComposerText()).toBe('/agent debugger ')
    expect(mocks.wsSend).not.toHaveBeenCalled()

    const prompt = '/agent debugger investigate this failure'
    setComposerText(prompt, prompt.length)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mocks.wsSend).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
      type: 'user_message',
      content: prompt,
      attachments: [],
    })
    await finishComposerLoads()
  })

  it('highlights only actionable ultracode tokens and follows the persisted setting in both directions', async () => {
    const updateUser = vi.spyOn(settingsApi, 'updateUser').mockResolvedValue({ ok: true })

    try {
      render(<ChatInput />)

      const highlightedKeywords = () =>
        Array.from(document.querySelectorAll('[data-workflow-keyword="true"]'))
          .map((element) => element.textContent)

      const complexPrompt = 'ultracode：audit routes, error propagation, and missing tests with several agents'
      setComposerText(complexPrompt, complexPrompt.length)
      await waitFor(() => {
        expect(highlightedKeywords()).toEqual(['ultracode'])
      })

      for (const literalPrompt of [
        '```text\nultracode\n```',
        'explain "ultracode" without running it',
        'open docs/ultracode/readme.md',
        'pass --ultracode to the CLI',
        'inspect the ultracode-runner package',
      ]) {
        setComposerText(literalPrompt, literalPrompt.length)
        await waitFor(() => {
          expect(highlightedKeywords()).toEqual([])
        })
      }

      setComposerText(complexPrompt, complexPrompt.length)
      await waitFor(() => {
        expect(highlightedKeywords()).toEqual(['ultracode'])
      })

      await act(async () => {
        await useSettingsStore.getState().setWorkflowKeywordTriggerEnabled(false)
      })
      await waitFor(() => {
        expect(highlightedKeywords()).toEqual([])
      })

      await act(async () => {
        await useSettingsStore.getState().setWorkflowKeywordTriggerEnabled(true)
      })
      await waitFor(() => {
        expect(highlightedKeywords()).toEqual(['ultracode'])
      })

      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
        type: 'user_message',
        content: complexPrompt,
        attachments: [],
      })
      expect(updateUser).toHaveBeenNthCalledWith(1, { workflowKeywordTriggerEnabled: false })
      expect(updateUser).toHaveBeenNthCalledWith(2, { workflowKeywordTriggerEnabled: true })
    } finally {
      updateUser.mockRestore()
    }
  })

  describe('prompt suggestions', () => {
    const ghost = () => getComposerElement().querySelector('[data-prompt-suggestion]')

    function offerSuggestion(suggestion: string) {
      act(() => {
        useSettingsStore.setState({ nextPromptSuggestionsEnabled: true })
        useChatStore.getState().handleServerMessage(sessionId, { type: 'prompt_suggestion', suggestion })
      })
    }

    beforeEach(async () => {
      useSettingsStore.setState({ chatSendBehavior: 'enter' })
      await act(async () => { render(<ChatInput />) })
    })

    afterEach(() => {
      act(() => useSettingsStore.setState({ nextPromptSuggestionsEnabled: false }))
    })

    it('shows the predicted prompt as ghost text and Tab fills the draft without sending it', () => {
      offerSuggestion('run the tests')

      expect(ghost()).toHaveTextContent('run the tests')
      expect(ghost()?.querySelector('kbd')).toHaveTextContent('Tab')
      expect(ghost()).toHaveAttribute('aria-hidden', 'true')
      // The ghost takes the placeholder's line instead of overlapping it.
      expect(getComposerElement()).toHaveAttribute('data-placeholder', '')

      fireEvent.keyDown(getComposerElement(), { key: 'Tab' })

      expect(getComposerText()).toBe('run the tests')
      expect(ghost()).toBeNull()
      expect(mocks.wsSend).not.toHaveBeenCalled()

      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, {
        type: 'user_message',
        content: 'run the tests',
        attachments: [],
      })
      expect(useChatStore.getState().sessions[sessionId]?.promptSuggestion).toBeNull()
    })

    it('accepts with ArrowRight, hides while typing, comes back on an empty draft, and Esc dismisses it', () => {
      offerSuggestion('commit this')

      fireEvent.keyDown(getComposerElement(), { key: 'ArrowRight' })
      expect(getComposerText()).toBe('commit this')
      expect(ghost()).toBeNull()

      setComposerText('')
      expect(ghost()).toHaveTextContent('commit this')
      setComposerText('n')
      expect(ghost()).toBeNull()
      // Tab on a non-empty draft is not an accept.
      fireEvent.keyDown(getComposerElement(), { key: 'Tab' })
      expect(getComposerText()).toBe('n')
      setComposerText('')
      expect(ghost()).toHaveTextContent('commit this')

      fireEvent.keyDown(getComposerElement(), { key: 'Escape' })
      expect(ghost()).toBeNull()
      expect(useChatStore.getState().sessions[sessionId]?.promptSuggestion).toBeNull()
      fireEvent.keyDown(getComposerElement(), { key: 'Tab' })
      expect(getComposerText()).toBe('')
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it('never sends the suggestion from Enter on an empty draft', () => {
      offerSuggestion('push it')

      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })

      expect(mocks.wsSend).not.toHaveBeenCalled()
      expect(getComposerText()).toBe('')
      expect(ghost()).toHaveTextContent('push it')
    })

    it('stays hidden while the setting is off, a modifier is held, or the composer tools menu owns Tab', async () => {
      offerSuggestion('run the tests')
      act(() => useSettingsStore.setState({ nextPromptSuggestionsEnabled: false }))
      expect(ghost()).toBeNull()
      fireEvent.keyDown(getComposerElement(), { key: 'Tab' })
      expect(getComposerText()).toBe('')

      act(() => useSettingsStore.setState({ nextPromptSuggestionsEnabled: true }))
      expect(ghost()).toHaveTextContent('run the tests')
      fireEvent.keyDown(getComposerElement(), { key: 'Tab', shiftKey: true })
      expect(getComposerText()).toBe('')

      await act(async () => { fireEvent.click(screen.getByLabelText('Open composer tools')) })
      expect(ghost()).toBeNull()
      fireEvent.keyDown(getComposerElement(), { key: 'Tab' })
      expect(getComposerText()).toBe('')
    })
  })

  describe('voice input', () => {
    let finishTranscription: (text: string) => void
    const recording = () => ({
      getLevel: vi.fn(() => 0),
      stop: vi.fn(async () => ({ wav: new Blob(['wav']), seconds: 2 })),
      cancel: vi.fn(),
    })

    function armVoice() {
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
    }

    let activeRecording: ReturnType<typeof recording>

    async function dictate() {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Dictate( \(.+\))?$/ }))
      })
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Stop recording and transcribe' }))
      })
      await screen.findByRole('button', { name: 'Transcribing…' })
    }

    beforeEach(() => {
      activeRecording = recording()
      armVoice()
      // Voice input exists only in the desktop app.
      window.desktopHost = { ...browserHost, kind: 'electron', isDesktop: true }
      // jsdom has no canvas; the recording bar's trace draws nothing without one.
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    })

    it('stops the question microphone on switching and rejects late words from the previous answer', async () => {
      const input = { questions: [{ question: 'First?' }, { question: 'Second?' }] }
      useChatStore.setState(state => ({
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...state.sessions[sessionId]!,
            chatState: 'permission_pending',
            pendingPermission: { requestId: 'ask-1', toolName: 'AskUserQuestion', toolUseId: 'question-1', input },
          },
        },
      }))
      render(<AskUserQuestion toolUseId="question-1" input={input} />)
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'notes' } })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Dictate/ }))
      })
      expect(screen.getByTestId('voice-recording-bar')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: /Q2/ }))
      expect(activeRecording.cancel).toHaveBeenCalledOnce()
      expect(screen.queryByTestId('voice-recording-bar')).toBeNull()
      activeRecording = recording()
      await dictate()
      fireEvent.click(screen.getByRole('button', { name: /Q1/ }))
      await act(async () => { finishTranscription('stale words') })
      expect(screen.getByRole('textbox')).toHaveValue('notes')
      expect(screen.queryByText('stale words')).toBeNull()
      await dictate()
      await act(async () => { finishTranscription(' now') })
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toContain('now')
    })

    it('puts the microphone between the model picker and the send button', async () => {
      await act(async () => { render(<ChatInput />) })

      const trailing = screen.getByTestId('chat-input-toolbar-trailing')
      const order = Array.from(trailing.children).map((child) => (child as HTMLElement).dataset.testid ?? child.textContent)
      const model = order.indexOf('model-selector-shell')
      const voice = order.indexOf('voice-input')
      expect(model).toBeGreaterThanOrEqual(0)
      expect(voice).toBe(model + 1)
      expect(trailing.lastElementChild).toBe(screen.getByRole('button', { name: 'Run' }))
    })

    it('hides the predicted prompt while recording so Tab cannot mix it into the transcript', async () => {
      const ghost = () => getComposerElement().querySelector('[data-prompt-suggestion]')
      render(<ChatInput />)
      act(() => {
        useSettingsStore.setState({ nextPromptSuggestionsEnabled: true })
        useChatStore.getState().handleServerMessage(sessionId, { type: 'prompt_suggestion', suggestion: '跑一下测试' })
      })
      try {
        expect(ghost()).not.toBeNull()

        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: /^Dictate( \(.+\))?$/ }))
        })
        expect(ghost()).toBeNull()
        fireEvent.keyDown(getComposerElement(), { key: 'Tab' })
        expect(getComposerText()).toBe('')

        fireEvent.click(screen.getByRole('button', { name: 'Cancel recording (Esc)' }))
        expect(ghost()).not.toBeNull()
      } finally {
        act(() => useSettingsStore.setState({ nextPromptSuggestionsEnabled: false }))
      }
    })

    it('does not render the microphone until dictation is ready', async () => {
      useVoiceInputStore.setState({
        catalog: { ...useVoiceInputStore.getState().catalog!, preferences: { enabled: false, providerId: 'sensevoice-local', language: 'zh', downloadSource: 'auto', correctionEnabled: false, correctionProviderId: null, correctionModelId: null } },
      })
      await act(async () => { render(<ChatInput />) })
      expect(screen.queryByTestId('voice-input')).toBeNull()
    })

    it('does not render the microphone in the browser (H5)', async () => {
      Reflect.deleteProperty(window, 'desktopHost')
      await act(async () => { render(<ChatInput />) })
      expect(screen.queryByTestId('voice-input')).toBeNull()
    })

    it('writes dictated text at the caret without sending anything', async () => {
      render(<ChatInput />)
      setComposerText('ab', 1)
      vi.spyOn(getComposerView(), 'hasFocus').mockReturnValue(true)
      setComposerSelection(1)

      await dictate()
      await act(async () => {
        finishTranscription('你好')
      })

      expect(getComposerText()).toBe('a你好b')
      expect(mocks.wsSend).not.toHaveBeenCalled()
    })

    it('resends a refused dictated prompt only on a manual retry after reconnect, preserving the next draft', async ({ onTestFinished }) => {
      const store = useChatStore.getState()
      store.disconnectSession(sessionId)
      store.connectToSession(sessionId, { minimalBootstrap: true })
      onTestFinished(() => store.disconnectSession(sessionId))
      const change = vi.mocked(wsManager.onConnectionState).mock.lastCall![1]
      const receive = vi.mocked(wsManager.onMessage).mock.lastCall![1]
      change('connected')
      receive({ type: 'session_state', turnState: 'idle' })
      store.setComposerDraft(sessionId, {
        input: '', attachments: [{ id: 'file', type: 'file', name: 'first.ts', path: '/repo/first.ts' }],
      })
      const frames = () => mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message').map(([, frame]) => frame)
      await act(async () => { render(<ChatInput />) })
      await dictate()
      await act(async () => finishTranscription('check this file'))
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('original')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(frames()).toMatchObject([{
        clientMessageId: 'original', content: 'check this file', attachments: [{ path: '/repo/first.ts' }],
      }])
      const [original] = frames()
      const refusal = { type: 'error' as const, code: 'CLI_NOT_RUNNING', message: 'Not written', clientMessageId: 'original' }
      act(() => {
        receive({ type: 'status', state: 'thinking', clientMessageId: 'original', stopTurnId: 'turn' })
        receive(refusal)
        receive({ type: 'status', state: 'idle' })
      })
      const resend = screen.getByRole('button', { name: 'Resend' })
      expect(resend).toHaveAccessibleDescription(/first\.ts/)
      act(() => change('reconnecting'))
      expect(resend).toBeDisabled()
      setComposerText('next draft')
      act(() => change('connected'))
      expect(resend).toBeDisabled()
      act(() => {
        receive({ type: 'session_state', turnState: 'idle' })
        receive({ type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: [], computerUseRequestIds: [] })
        receive({ type: 'user_message_replay', content: 'check this file', messageUuid: 'another-turn' })
      })
      expect(resend).toBeEnabled()
      expect(getComposerText()).toBe('next draft')
      expect(frames()).toHaveLength(1)
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('retry')
      fireEvent.click(resend)
      act(() => receive(refusal))
      expect(frames()).toEqual([original, { ...original, clientMessageId: 'retry' }])
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
      expect(getComposerText()).toBe('next draft')
    })

    it('matches the late receipt after saving an unchanged refused dictation with one-time expertise', async ({ onTestFinished }) => {
      const chat = useChatStore.getState()
      const expertise: ExpertiseSelection = { version: 1, ids: ['coding'] }
      useExpertiseStore.setState({
        status: 'ready', preferences: { defaults: [], projects: {}, presets: [], revision: 0 },
      })
      onTestFinished(() => useExpertiseStore.setState(useExpertiseStore.getInitialState(), true))
      mocks.getExpertise.mockResolvedValueOnce({ expertise: { version: 1, ids: ['research'] } })
      render(<ChatInput compact />)
      await screen.findByRole('button', { name: 'Expertise: Research' })
      act(() => chat.setComposerExpertise(sessionId, expertise))
      await dictate()
      await act(async () => finishTranscription('check this file'))
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('original')
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        type: 'user_message', content: 'check this file', clientMessageId: 'original', expertise,
      }))
      setComposerText('next draft')
      act(() => {
        chat.handleServerMessage(sessionId, { type: 'status', state: 'thinking', clientMessageId: 'original', stopTurnId: 'turn' })
        chat.handleServerMessage(sessionId, { type: 'error', code: 'CLI_NOT_RUNNING', message: 'Not written', clientMessageId: 'original' })
        chat.handleServerMessage(sessionId, { type: 'status', state: 'idle' })
      })
      fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(screen.getByRole('button', { name: 'Resend' })).toHaveAccessibleDescription(/Coding/)
      act(() => chat.handleServerMessage(sessionId, {
        type: 'user_message_replay', messageUuid: 'turn', content: 'check this file', expertise,
      }))
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
      expect(screen.getByRole('button', { name: 'Expertise: Research' })).toBeEnabled()
      expect(getComposerText()).toBe('next draft')
      expect(mocks.wsSend.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toHaveLength(1)
    })

    it('hands the toolbar row to the recording bar and gives it back', async () => {
      render(<ChatInput />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Dictate( \(.+\))?$/ }))
      })

      expect(screen.getByTestId('voice-recording-bar')).toBeVisible()
      expect(screen.getByTestId('chat-input-toolbar-leading')).not.toBeVisible()
      expect(screen.getByTestId('chat-input-toolbar-trailing')).not.toBeVisible()
      // Hidden, not unmounted: the model picker keeps its own state.
      expect(screen.getByTestId('model-selector-shell')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Cancel recording (Esc)' }))

      expect(screen.queryByTestId('voice-recording-bar')).toBeNull()
      expect(screen.getByTestId('chat-input-toolbar-trailing')).toBeVisible()
      expect(screen.getByRole('button', { name: /^Dictate( \(.+\))?$/ })).toBeVisible()
    })

    it('sends the dictated text through the composer\'s own send path', async () => {
      render(<ChatInput />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Dictate( \(.+\))?$/ }))
      })
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Transcribe and send' }))
      })
      expect(mocks.wsSend).not.toHaveBeenCalled()

      await act(async () => {
        finishTranscription('你好')
      })

      expect(mocks.wsSend).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        type: 'user_message',
        content: '你好',
      }))
      expect(getComposerText()).toBe('')
    })

    it('keeps the text aside when the message was sent while it was being recognised', async () => {
      useSettingsStore.setState({ chatSendBehavior: 'enter' })
      render(<ChatInput />)
      setComposerText('question')

      await dictate()
      // The send button is hidden behind the recording bar; Enter still sends.
      fireEvent.keyDown(getComposerElement(), { key: 'Enter' })
      expect(getComposerText()).toBe('')
      await act(async () => {
        finishTranscription('late words')
      })

      // The draft looked identical (empty) before and after, but it is a
      // different draft; the text waits for the user instead of landing in it.
      expect(getComposerText()).toBe('')
      expect(screen.getByTestId('voice-input-pending-text')).toHaveTextContent('late words')
    })

    it('holds a result that arrives during an IME composition in the composer', async () => {
      render(<ChatInput />)
      await dictate()

      fireEvent.compositionStart(getComposerElement())
      await act(async () => {
        finishTranscription('你好')
      })

      expect(getComposerText()).toBe('')
      expect(screen.getByTestId('voice-input-pending-text')).toHaveTextContent('你好')
    })

    it('abandons the recording when the composer is hidden', async () => {
      const { rerender } = render(<ChatInput sessionId={sessionId} />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Dictate( \(.+\))?$/ }))
      })
      await screen.findByRole('button', { name: 'Stop recording and transcribe' })

      rerender(<ChatInput sessionId={sessionId} visible={false} />)

      expect(activeRecording.cancel).toHaveBeenCalledTimes(1)
    })
  })

})
