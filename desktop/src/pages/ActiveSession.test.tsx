import { ApiError } from '../api/client'
import { searchApi } from '../api/search'
import { sessionsApi } from '../api/sessions'
import * as chatMessages from '../components/chat/MessageList'
import { GlobalSearchModal } from '../components/search/GlobalSearchModal'
import { TaskInboxPanel } from '../features/taskInbox/TaskInboxPanel'
import { taskInboxItem } from '../features/taskInbox/taskInboxModel'
import { useOpenInboxTask } from '../features/taskInbox/useOpenInboxTask'
import { openSideChat } from '@/lib/workspace/openSideChat'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { act, useState } from 'react'
import type { ServerMessage } from '../types/chat'
import type { TeamWorkbenchSessionTimeline, TeamWorkbenchSnapshot } from '../types/team'

vi.mock('../components/agentTeams/AgentTeamsPlanCard', () => ({
  AgentTeamsPlanCard: ({ sessionId }: { sessionId: string }) => <div data-testid="durable-team-plan" data-session-id={sessionId} />,
}))

vi.mock('@/lib/workspace/openSideChat', () => ({ openSideChat: vi.fn(async () => 'tab-side') }))

const viewportMocks = vi.hoisted(() => ({
  isMobile: false,
}))
const sessionApiMocks = vi.hoisted(() => ({
  getGitInfo: vi.fn(),
}))
const teamApiMocks = vi.hoisted(() => ({
  getMemberTranscript: vi.fn(() => Promise.resolve({ messages: [] })),
  getTeam: vi.fn(),
  listTeams: vi.fn(),
  getWorkbenchForSession: vi.fn(
    (_sessionId: string): Promise<TeamWorkbenchSessionTimeline> => Promise.reject(new Error('not a team session')),
  ),
  getWorkbench: vi.fn(),
  sendMemberMessage: vi.fn(),
}))

const browserHostMocks = vi.hoisted(() => ({
  available: false,
  create: vi.fn(async () => ({ ok: true as const })),
  setVisible: vi.fn(async () => ({ ok: true as const })),
  message: vi.fn(async () => ({ ok: true as const })),
}))

vi.mock('../lib/workspace/browserHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/workspace/browserHost')>()
  return {
    ...actual,
    isWorkspaceBrowserAvailable: () => browserHostMocks.available,
    workspaceBrowserHost: {
      ...actual.workspaceBrowserHost,
      create: browserHostMocks.create,
      setVisible: browserHostMocks.setVisible,
      message: browserHostMocks.message,
    },
  }
})

vi.mock('../api/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/sessions')>()
  return {
    ...actual,
    sessionsApi: {
      ...actual.sessionsApi,
      getGitInfo: sessionApiMocks.getGitInfo,
    },
  }
})

vi.mock('../hooks/useMobileViewport', () => ({
  useMobileViewport: () => viewportMocks.isMobile,
}))

vi.mock('../components/chat/MessageList', () => ({
  MessageList: ({ compact, sessionId }: { compact?: boolean; sessionId?: string }) => (
    <div data-testid="message-list" data-compact={compact ? 'true' : 'false'} data-session-id={sessionId} />
  ),
}))

vi.mock('../components/trajectory/TrajectoryView', async importOriginal => {
  const { default: View } = await importOriginal<typeof import('../components/trajectory/TrajectoryView')>()
  return {
    default: (props: React.ComponentProps<typeof View>) => props.phone ? <View {...props} /> : (
      <div data-testid="trajectory-view" data-session-id={props.sessionId} data-visible={props.visible ? 'true' : 'false'} data-running={props.running ? 'true' : 'false'} />
    ),
  }
})

vi.mock('../components/chat/ChatInput', () => ({
  ChatInput: ({ compact, variant, sessionId, visible }: { compact?: boolean; variant?: string; sessionId?: string; visible?: boolean }) => (
    <div data-testid="chat-input" data-compact={compact ? 'true' : 'false'} data-variant={variant} data-session-id={sessionId} data-visible={visible ? 'true' : 'false'} />
  ),
}))

vi.mock('../api/teams', () => ({
  teamsApi: {
    getMemberTranscript: teamApiMocks.getMemberTranscript,
    get: teamApiMocks.getTeam,
    list: teamApiMocks.listTeams,
    getWorkbenchForSession: teamApiMocks.getWorkbenchForSession,
    getWorkbench: teamApiMocks.getWorkbench,
    sendMemberMessage: teamApiMocks.sendMemberMessage,
  },
}))

vi.mock('./TerminalSettings', () => ({
  TerminalSettings: ({
    active,
    cwd,
    onOpenInTab,
    onClose,
    runtimeId,
    preserveOnUnmount,
    testId,
  }: {
    active?: boolean
    cwd?: string
    onOpenInTab?: () => void
    onClose?: () => void
    runtimeId?: string
    preserveOnUnmount?: boolean
    testId: string
  }) => (
    <div
      data-testid={testId}
      data-active={active ? 'true' : 'false'}
      data-cwd={cwd ?? ''}
      data-preserve-on-unmount={preserveOnUnmount ? 'true' : 'false'}
      data-runtime-id={runtimeId ?? ''}
    >
      <button type="button" onClick={onOpenInTab}>Open in Tab</button>
      <button type="button" onClick={onClose}>Close terminal panel</button>
    </div>
  ),
}))

import { ActiveSession } from './ActiveSession'
import * as phone from '../lib/phoneWorkspace'
import { openPreviewLink } from '../lib/openPreviewLink'
import { workspaceOpen } from '../lib/workspace/openTarget'
import { useWorkspaceContentStore } from '../stores/workspaceContentStore'
import { useOpenTargetStore } from '../stores/openTargetStore'
import { wsManager } from '../api/websocket'
import { getDesktopHost } from '../lib/desktopHost'
import { installFakeBrowserGuests, isBrowserPageShown } from '../test/fakeBrowserGuests'
import { approvalConnectionReady, createDefaultSessionState, listPendingPermissions, useChatStore } from '../stores/chatStore'
import { useSessionCliRuntimeStore } from '../stores/sessionCliRuntimeStore'
import { useSessionRuntimeStore } from '../stores/sessionRuntimeStore'
import { useProviderStore } from '../stores/providerStore'
import { useCLITaskStore } from '../stores/cliTaskStore'
import { useSessionStore } from '../stores/sessionStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useTabStore } from '../stores/tabStore'
import { useTeamStore } from '../stores/teamStore'
import { useTeamPlanStore } from '../stores/teamPlanStore'
import type { TeamPlanRecord } from '../../../src/shared/teamPlan'
import { useActivityPanelStore } from '../stores/activityPanelStore'
import { useSessionDelegationStore } from '../stores/sessionDelegationStore'
import { sessionCollaborationApi, type SessionDelegationSnapshot } from '../api/sessionCollaboration'
import { useTrajectoryViewStore } from '../stores/trajectoryViewStore'
import { clearTrajectoryDataCache } from '../components/trajectory/useTrajectoryData'
import { usePhoneWorkspaceBack } from '../components/mobile/mobileNavigation'
import {
  WORKSPACE_BOTTOM_DEFAULT_HEIGHT,
  WORKSPACE_BOTTOM_MAX_HEIGHT,
  WORKSPACE_BOTTOM_MIN_HEIGHT,
  WORKSPACE_SIDE_DEFAULT_WIDTH,
  useWorkspaceStore,
} from '../stores/workspaceStore'

beforeEach(() => {
  vi.mocked(openSideChat).mockClear()
  sessionApiMocks.getGitInfo.mockReset()
  sessionApiMocks.getGitInfo.mockResolvedValue({
    branch: 'main',
    repoName: 'project',
    workDir: '/workspace/project',
    changedFiles: 0,
    worktree: null,
  })
  teamApiMocks.getMemberTranscript.mockReset()
  teamApiMocks.getMemberTranscript.mockResolvedValue({ messages: [] })
  teamApiMocks.getTeam.mockReset()
  teamApiMocks.listTeams.mockReset()
  teamApiMocks.getWorkbenchForSession.mockReset()
  teamApiMocks.getWorkbenchForSession.mockRejectedValue(new Error('not a team session'))
  teamApiMocks.getWorkbench.mockReset()
  teamApiMocks.sendMemberMessage.mockReset()
})

let disposeGuests: (() => void) | null = null

afterEach(() => {
  cleanup()
  disposeGuests?.()
  disposeGuests = null
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  browserHostMocks.available = false
  for (const mock of [browserHostMocks.create, browserHostMocks.setVisible, browserHostMocks.message]) {
    mock.mockClear()
  }
  viewportMocks.isMobile = false
  useTabStore.setState({ tabs: [], activeTabId: null })
  useSessionStore.setState({ sessions: [], activeSessionId: null, isLoading: false, error: null })
  // Zustand copies spied actions into new state objects. restoreAllMocks only
  // restores the object on which the spy was installed.
  useChatStore.setState(useChatStore.getInitialState(), true)
  useSessionCliRuntimeStore.setState(useSessionCliRuntimeStore.getInitialState(), true)
  useSettingsStore.setState({ locale: 'en' })
  useTeamStore.getState().stopMemberPolling()
  useTeamStore.setState(useTeamStore.getInitialState(), true)
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true)
  useActivityPanelStore.setState(useActivityPanelStore.getInitialState(), true)
  useCLITaskStore.setState(useCLITaskStore.getInitialState(), true)
  useSessionDelegationStore.setState({ bySession: {} })
  useTrajectoryViewStore.setState({ modes: {}, opened: {}, nav: null })
})

describe('ActiveSession trajectory view', () => {
  function seedSession(id: string) {
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState({ activeTabId: id, tabs: [{ sessionId: id, title: 'Main', type: 'session', status: 'idle' }] })
    useSessionStore.setState({ sessions: [{ id, title: 'Main', messageCount: 1, createdAt: '', modifiedAt: '', projectPath: '/repo', workDir: '/repo', workDirExists: true }] })
    useChatStore.setState({ sessions: { [id]: { ...createDefaultSessionState(), connectionState: 'connected', historyStatus: 'ready', historyHydrated: true, messages: [{ id: 'm', type: 'assistant_text', content: 'main', timestamp: 1 }] } } })
  }

  describe('full workspace navigation', () => {
    const id = 'fullscreen-chat'

    beforeEach(async () => {
      const actual = await vi.importActual<typeof chatMessages>('../components/chat/MessageList')
      vi.spyOn(chatMessages, 'MessageList').mockImplementation(actual.MessageList)
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ plan: null, tasks: [] })))
      seedSession(id)
      workspaceOpen.terminal(id, '/repo', { dock: 'side' })
    })

    function maximizeOverTrajectory() {
      useTrajectoryViewStore.getState().setMode(id, 'trajectory')
      useWorkspaceStore.getState().toggleFullscreen(id)
    }

    async function expectChatTarget(key: string) {
      const column = screen.getByTestId('active-session-chat-column')
      expect(column).not.toHaveClass('hidden')
      await waitFor(() => expect(column.querySelector('.chat-render-item--navigation-target'))
        .toHaveAttribute('data-chat-render-item-key', key))
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
      expect(column).not.toHaveClass('hidden')
      expect(screen.getByRole('tab', { name: /^Chat/ })).toHaveAttribute('aria-selected', 'true')
    }

    function expectSplit(terminal: HTMLElement) {
      expect(screen.getByTestId('workbench-panel')).toHaveAttribute('data-workspace-layout', 'split')
      expect(screen.getByTestId('workspace-terminal-host-1')).toBe(terminal)
    }

    it.each(['full', 'split', 'compact'])('reveals the second identical search hit in the %s layout', async layout => {
      if (layout === 'full') maximizeOverTrajectory()
      if (layout === 'compact') {
        vi.stubGlobal('ResizeObserver', class {
          constructor(private callback: ResizeObserverCallback) {}
          observe(row: Element) {
            if (row.getAttribute('data-testid') === 'active-session-content-row') {
              this.callback([{ contentRect: { width: 760 } } as ResizeObserverEntry], this)
            }
          }
          unobserve() {}
          disconnect() {}
        })
      }
      const tab = useWorkspaceStore.getState().getActiveTab(id, 'side')
      const messages = ['first', 'second'].map(key => ({
        type: 'user_text' as const, id: key, content: 'Repeated text', timestamp: 1,
      }))
      const chat = useChatStore.getState().sessions[id]!
      useChatStore.setState({ sessions: { [id]: { ...chat, messages } } })
      vi.spyOn(searchApi, 'searchSessions').mockResolvedValue({
        results: [{
          sessionId: id, title: 'Main', projectPath: '/repo', workDir: '/repo', modifiedAt: '', matchCount: 2,
          matches: messages.map((message, index) => ({
            role: 'user' as const, messageId: message.id, lineNumber: index + 1, snippet: message.content, highlights: [],
          })),
        }],
        total: 1, truncated: false,
      })
      function Search() {
        const [open, setOpen] = useState(true)
        return <GlobalSearchModal open={open} onClose={() => setOpen(false)} />
      }
      render(<><ActiveSession sessionId={id} /><Search /></>)
      const terminal = screen.getByTestId('workspace-terminal-host-1')
      const column = screen.getByTestId('active-session-chat-column')
      expect(column.classList.contains('hidden')).toBe(layout !== 'split')
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Repeated' } })
      const hits = await screen.findAllByRole('option', { name: /Repeated text/ })
      expect(hits).toHaveLength(2)
      fireEvent.click(hits[1]!)
      await expectChatTarget('second')
      expect(useWorkspaceStore.getState().getActiveTab(id, 'side')).toBe(tab)
      if (layout === 'compact') expect(screen.queryByTestId('workbench-panel')).toBeNull()
      else expectSplit(terminal)
    })

    it('reveals the second inbox approval for the same tool only after synchronization', async () => {
      maximizeOverTrajectory()
      const receive = useChatStore.getState().handleServerMessage
      for (const requestId of ['one', 'two']) {
        receive(id, {
          type: 'permission_request', requestId, requestInstanceId: 'instance-' + requestId, toolName: 'Read',
          toolUseId: 'same-tool', input: { file_path: '/' + requestId }, agentId: requestId + '@team',
        })
      }
      const chat = useChatStore.getState().sessions[id]!
      const item = taskInboxItem({
        session: useSessionStore.getState().sessions[0]!,
        local: { permissions: listPendingPermissions(chat), synced: approvalConnectionReady(chat), waitingTeam: false },
        now: Date.now(), running: false, reviewCount: 0,
      })
      function Inbox() {
        const open = useOpenInboxTask()
        return <TaskInboxPanel item={item} actions={{ open, items: new Map([[id, item]]), complete: true }} />
      }
      render(<><ActiveSession sessionId={id} /><Inbox /></>)
      const terminal = screen.getByTestId('workspace-terminal-host-1')
      fireEvent.click(screen.getByRole('button', { name: 'Task actions for Main' }))
      fireEvent.click(await screen.findByRole('option', { name: /^2\. .*Read/ }))
      expect(screen.getByTestId('active-session-chat-column')).toHaveClass('hidden')
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
      act(() => receive(id, { type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: ['one', 'two'] }))
      const second = useChatStore.getState().sessions[id]!.messages.find(row =>
        row.type === 'permission_request' && row.requestInstanceId === 'instance-two',
      )
      await expectChatTarget(second!.id)
      expectSplit(terminal)
    })
  })

  it('remembers an absent workbench when returning to an ordinary session and rediscovers on reconnect', async () => {
    useTeamStore.getState().clearTeam()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ plan: null })))
    teamApiMocks.getWorkbenchForSession.mockImplementation(async (sessionId: string) => {
      throw new ApiError(404, {
        error: 'NOT_FOUND',
        message: `No Agent Teams workbench for session: ${sessionId}`,
      })
    })
    const connect = vi.spyOn(useChatStore.getState(), 'connectToSession').mockImplementation(() => {})
    try {
      seedSession('ordinary-a')
      const view = render(<ActiveSession sessionId="ordinary-a" />)
      await act(async () => {})
      await act(async () => {
        seedSession('ordinary-b')
        view.rerender(<ActiveSession sessionId="ordinary-b" />)
      })
      await act(async () => {
        seedSession('ordinary-a')
        view.rerender(<ActiveSession sessionId="ordinary-a" />)
      })
      expect(teamApiMocks.getWorkbenchForSession.mock.calls).toEqual([
        ['ordinary-a'], ['ordinary-b'],
      ])
      await act(async () => {
        useChatStore.getState().handleServerMessage('ordinary-a', { type: 'connected', sessionId: 'ordinary-a' })
      })
      expect(teamApiMocks.getWorkbenchForSession.mock.calls).toEqual([
        ['ordinary-a'], ['ordinary-b'], ['ordinary-a'],
      ])
      expect(screen.getByRole('heading', { name: 'Main' })).toBeInTheDocument()
    } finally {
      connect.mockRestore()
      useTeamStore.getState().clearTeam()
    }
  })

  it('opens local Android history without probing Git or polling computer delegation', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = '/phone/project'
    const phoneHost = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const refresh = vi.spyOn(useSessionDelegationStore.getState(), 'refresh')
    try {
      seedSession('phone-history')
      await act(async () => { render(<ActiveSession sessionId="phone-history" />) })
      expect(screen.getByRole('heading', { name: 'Main' })).toBeInTheDocument()
      expect(sessionApiMocks.getGitInfo).not.toHaveBeenCalled()
      expect(refresh).not.toHaveBeenCalled()
    } finally {
      refresh.mockRestore()
      phoneHost.mockRestore()
    }
  })

  it.each(['phone', 'computer'])('keeps a populated Android %s chat usable without the unavailable side chat', async target => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (target === 'phone') workspace.projectRoot = '/phone/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    viewportMocks.isMobile = true
    seedSession('android-history')
    await act(async () => { render(<ActiveSession sessionId="android-history" />) })
    expect(screen.getByTestId('message-list')).toHaveAttribute('data-session-id', 'android-history')
    expect(screen.getByTestId('chat-input')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Side chat' })).not.toBeInTheDocument()
  })

  const computerUseRequest = {
    type: 'computer_use_permission_request', requestId: 'cu-1',
    request: {
      requestId: 'cu-1', reason: 'Verify the current document', screenshotFiltering: 'native',
      requestedFlags: { clipboardRead: true, clipboardWrite: true, systemKeyCombos: true },
      apps: [
        { requestedName: 'First private app', isSentinel: false, alreadyGranted: true, proposedTier: 'full',
          resolved: { displayName: 'Private name', bundleId: 'internal.bundle' } },
        { requestedName: 'Second private app', isSentinel: false, alreadyGranted: false, proposedTier: 'read' },
      ],
    },
  } satisfies Extract<ServerMessage, { type: 'computer_use_permission_request' }>

  describe('legacy Computer Use', () => {
    const id = '289796c3-a839-49f4-a1b7-a01165378abe'
    const request = computerUseRequest

    function prepare(device: 'local' | 'LAN' | 'public' | 'desktop') {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected browser fetch')))
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      workspace.remote = device === 'public'
      if (device === 'local') workspace.projectRoot = '/phone'
      const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(device === 'desktop' ? null : workspace)
      vi.spyOn(useChatStore.getState(), 'connectToSession').mockImplementation(() => {})
      vi.spyOn(useWorkspaceContentStore.getState(), 'loadStatus').mockResolvedValue(undefined)
      vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
      const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
      viewportMocks.isMobile = device === 'LAN' || device === 'local'
      seedSession(id)
      const store = useChatStore.getState()
      store.handleServerMessage(id, request)
      store.handleServerMessage(id, { type: 'permission_requests_snapshot', computerUseRequestIds: ['cu-1'], turnActive: true })
      return { host, send, receive: (event: ServerMessage) => act(() => store.handleServerMessage(id, event)) }
    }

    it.each(['LAN', 'public'] as const)('offers only refresh and whole-request refusal on the paired %s workspace', async device => {
      const { send, receive } = prepare(device)
      await act(async () => { render(<ActiveSession sessionId={id} />) })
      const panel = within(screen.getByTestId('session-decision-dock')).getByRole('region', { name: 'Computer Use' })
      expect(screen.getByTestId('chat-input')).toBeVisible()
      expect(panel).toHaveTextContent('Change on the computer')
      expect(panel).toHaveTextContent('System Permissions')
      expect(panel).toHaveTextContent('all supported applications')
      expect(panel).toHaveTextContent(request.request.reason)
      expect(panel).not.toHaveTextContent(/private app|Private name|internal.bundle/)
      const controls = within(panel)
      expect(controls.getAllByRole('button')).toHaveLength(2)
      expect(send).not.toHaveBeenCalled()
      fireEvent.click(controls.getByRole('button', { name: 'Recheck Status' }))
      expect(send).toHaveBeenCalledExactlyOnceWith(id, { type: 'sync_state' })
      receive(request)
      receive({ type: 'permission_requests_snapshot', computerUseRequestIds: ['cu-1'], turnActive: true })
      const deny = controls.getByRole('button', { name: 'Deny' })
      fireEvent.click(deny)
      fireEvent.click(deny)
      expect(send).toHaveBeenCalledTimes(2)
      expect(send).toHaveBeenLastCalledWith(id, {
        type: 'computer_use_permission_response', requestId: 'cu-1',
        response: {
          userConsented: false, granted: [],
          denied: [
            { bundleId: 'internal.bundle', reason: 'user_denied' },
            { bundleId: 'Second private app', reason: 'user_denied' },
          ],
          flags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false },
        },
      })
      expect(controls.getByRole('button', { name: 'Deny' })).toBeDisabled()
      expect(controls.getByRole('button', { name: 'Recheck Status' })).toBeEnabled()
      receive({ type: 'permission_resolved', permissionType: 'tool', requestId: 'cu-1', allowed: true })
      expect(panel).toBeVisible()
      receive({ type: 'permission_resolved', permissionType: 'computer_use', requestId: 'cu-1', allowed: false })
      expect(panel).not.toBeInTheDocument()
    })

    it('keeps tool and computer decisions independent through a failed write, replay and snapshot', async () => {
      const { send, receive } = prepare('LAN')
      receive({ type: 'permission_request', requestId: 'cu-1', toolName: 'Read', input: {} })
      receive({ ...request, requestId: 'cu-2', request: { ...request.request, requestId: 'cu-2', reason: 'Second task', apps: [] } })
      await act(async () => { render(<ActiveSession sessionId={id} />) })
      const panel = within(screen.getByRole('region', { name: 'Computer Use' }))
      const buttons = () => panel.getAllByRole('button', { name: 'Deny' })
      expect(buttons()).toHaveLength(2)
      send.mockImplementationOnce(() => { throw new Error('closed') })
      fireEvent.click(buttons()[0]!)
      expect(panel.getByRole('alert')).toHaveTextContent('Approval not sent')
      fireEvent.click(buttons()[0]!)
      receive(request)
      expect(panel.getByRole('alert')).toHaveTextContent('Approval outcome unknown')
      expect(buttons()[0]).toBeDisabled()
      expect(buttons()[1]).toBeEnabled()
      fireEvent.click(buttons()[1]!)
      expect(send).toHaveBeenLastCalledWith(id, {
        type: 'computer_use_permission_response', requestId: 'cu-2',
        response: { granted: [], denied: [], userConsented: false, flags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false } },
      })
      receive({ type: 'permission_requests_snapshot', toolRequestIds: ['cu-1'], turnActive: true })
      expect(buttons()).toHaveLength(2)
      receive({ type: 'permission_requests_snapshot', computerUseRequestIds: [], turnActive: true })
      expect(screen.queryByRole('region', { name: 'Computer Use' })).toBeNull()
      expect(useChatStore.getState().sessions[id]?.pendingPermission?.requestId).toBe('cu-1')
    })

    it('rejects stale device and replaced request actions and waits for a synchronized socket before refusal', async () => {
      const { host, send, receive } = prepare('public')
      await act(async () => { render(<ActiveSession sessionId={id} />) })
      const deny = () => screen.getByRole('button', { name: 'Deny' })
      const old = deny()
      receive({ ...request, request: { ...request.request, reason: 'Replacement' } })
      fireEvent.click(old)
      expect(send).not.toHaveBeenCalled()
      act(() => useChatStore.setState(state => ({
        sessions: { [id]: { ...state.sessions[id]!, connectionSnapshotReady: false } },
      })))
      expect(deny()).toBeDisabled()
      receive({ type: 'permission_requests_snapshot', computerUseRequestIds: ['cu-1'], turnActive: true })
      expect(deny()).toBeEnabled()
      const replacement = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      replacement.connected = true
      host.mockReturnValue(replacement)
      fireEvent.click(deny())
      fireEvent.click(screen.getByRole('button', { name: 'Recheck Status' }))
      expect(send).not.toHaveBeenCalled()
    })

    it.each(['local', 'desktop'] as const)('keeps the compatibility actions off %s', async device => {
      const { send } = prepare(device)
      await act(async () => { render(<ActiveSession sessionId={id} />) })
      expect(screen.queryByRole('region', { name: 'Computer Use' })).toBeNull()
      expect(send).not.toHaveBeenCalled()
    })
  })

  describe('embedded workspace files', () => {
    const id = '073b8670-9249-4ea5-8241-93295d30d2e6'
    const base = '/api/sessions/' + id + '/workspace/'
    const guide = 'docs/Guide #1%2F.md'
    const source = 'src/example%20.ts'
    const messages: unknown[] = []

    function prepareFiles(paired = false) {
      vi.stubEnv('MODE', 'phone-workspace')
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected browser fetch')))
      viewportMocks.isMobile = true
      const host = new phone.PhoneWorkspace({ postMessage: raw => messages.push(JSON.parse(raw)) })
      host.connected = true
      if (!paired) host.projectRoot = '/repo'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
      vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(host)
      vi.spyOn(useChatStore.getState(), 'connectToSession').mockImplementation(() => {})
      const discover = vi.spyOn(useOpenTargetStore.getState(), 'getTargetsForPath').mockResolvedValue([])
      const matches = [{ name: 'example%20.ts', path: source, isDirectory: false }]
      const request = vi.spyOn(host, 'request').mockImplementation(async (_method, path) => {
        const url = new URL(path, 'https://fixture.invalid')
        const file = url.searchParams.get('path') ?? ''
        if (url.pathname === base + 'status') {
          return Response.json({ state: 'ok', workDir: paired ? 'D:/project' : '/repo', isGitRepo: false, changedFiles: [] })
        }
        if (url.pathname === base + 'tree') {
          const entries = file ? [{ name: 'Guide #1%2F.md', path: guide, isDirectory: false }]
            : [{ name: 'docs', path: 'docs', isDirectory: true }, { name: 'manual.pdf', path: 'manual.pdf', isDirectory: false }]
          return Response.json({ state: 'ok', path: file, entries })
        }
        if (url.pathname === base + 'search') {
          return Response.json({ state: 'ok', query: url.searchParams.get('query'), truncated: false, entries: matches })
        }
        if (url.pathname === base + 'file') {
          if (file === 'unknown.dat') return Response.json({ state: 'binary', path: file })
          const content = file === guide
            ? '# Guide\n\n[jump](../src/example%2520.ts#L2) ![photo](https://fixture.invalid/photo.jpg) ![local](./photo.jpg)'
            : 'const a = 1\nconst b = 2'
          return Response.json({ state: 'ok', path: file, content, language: 'typescript', truncated: file === source })
        }
        return Response.json({ plan: null })
      })
      seedSession(id)
      return { request, discover, matches, host }
    }

    afterEach(() => {
      cleanup()
      vi.unstubAllEnvs()
      useWorkspaceContentStore.getState().clearSession(id)
      messages.length = 0
    })

    it('uses the shared tree, Markdown links and numbered source while keeping native import and sharing', async () => {
      const { request, discover } = prepareFiles()
      await act(async () => { render(<ActiveSession sessionId={id} />) })
      const composer = screen.getByTestId('chat-input')
      await act(async () => { workspaceOpen.file(id, '', { preview: true }) })
      const sheet = screen.getByRole('dialog', { name: 'Files' })
      const folder = within(sheet).getByRole('treeitem', { name: 'docs' })
      expect(folder).toHaveClass('h-11')
      expect(within(sheet).getByRole('searchbox')).not.toHaveFocus()
      fireEvent.contextMenu(folder)
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      fireEvent.click(within(sheet).getByRole('button', { name: 'Import' }))
      expect(messages).toEqual([{ type: 'files', sessionId: id }])
      fireEvent.click(folder)
      fireEvent.click(await screen.findByRole('treeitem', { name: 'Guide #1%2F.md' }))
      expect(await screen.findByRole('heading', { name: 'Guide' })).toBeVisible()
      expect(sheet.querySelector('img')).toBeNull()
      fireEvent.click(screen.getByRole('link', { name: 'jump' }))
      const code = await screen.findByTestId('workspace-code')
      expect(code.querySelector('[data-workspace-line-number="2"]')).toHaveTextContent('const b = 2')
      expect(useWorkspaceStore.getState().getActiveTab(id, 'side')).toMatchObject({ path: source, reveal: { line: 2 } })
      expect(useWorkspaceStore.getState().bySession[id]?.tabs).toHaveLength(1)
      expect(screen.getByText(/Preview truncated/)).toBeVisible()
      expect(within(sheet).queryByRole('button', { name: /comment/i })).not.toBeInTheDocument()
      fireEvent.click(within(sheet).getByRole('button', { name: 'Open file' }))
      expect(messages.at(-1)).toEqual({ type: 'file', sessionId: id, path: source })
      expect(discover).not.toHaveBeenCalled()
      const reads = request.mock.calls.filter(([, path]) => path.startsWith(base))
      expect(reads.every(([method]) => method === 'GET')).toBe(true)
      expect(reads.filter(([, path]) => path.startsWith(base + 'file')).map(([, path]) =>
        new URL(path, 'https://fixture.invalid').searchParams.get('path'))).toEqual([guide, source])
      fireEvent.click(within(sheet).getByRole('button', { name: 'File tree' }))
      expect(await screen.findByRole('treeitem', { name: 'Guide #1%2F.md' })).toBeVisible()
      fireEvent.click(screen.getByRole('treeitem', { name: 'manual.pdf' }))
      expect(messages.at(-1)).toEqual({ type: 'file', sessionId: id, path: 'manual.pdf' })
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.getByTestId('chat-input')).toBe(composer)
      expect(fetch).not.toHaveBeenCalled()
    })

    it('unmounts paired decisions and the trajectory switch behind files and other tabs', async () => {
      prepareFiles(true)
      useChatStore.getState().handleServerMessage(id, computerUseRequest)
      await act(async () => { render(<ActiveSession sessionId={id} />) })
      const notice = () => screen.getByRole('region', { name: 'Computer Use' })
      const trigger = () => screen.getByRole('tab', { name: 'Trajectory' })
      const first = notice()
      const firstTrigger = trigger()
      await act(async () => { workspaceOpen.file(id, '', { preview: true }) })
      expect(screen.getByRole('dialog', { name: 'Files' })).toBeVisible()
      expect(first).not.toBeInTheDocument()
      expect(firstTrigger).not.toBeInTheDocument()
      fireEvent.keyDown(document, { key: 'Escape' })
      const restored = notice()
      expect(trigger()).toBeVisible()
      act(() => useTabStore.setState({ activeTabId: 'other' }))
      expect(restored).not.toBeInTheDocument()
      expect(screen.queryByRole('tab', { name: 'Trajectory' })).toBeNull()
      act(() => useTabStore.setState({ activeTabId: id }))
      expect(notice()).toBeVisible()
    })

    it('keeps paired file links in the foreground session and offers native fallback for binary content', async () => {
      const { discover } = prepareFiles(true)
      await act(async () => { render(<ActiveSession sessionId={id} />) })
      await act(async () => { openPreviewLink({ path: 'D:/project/' + source, line: 2, column: 4 }, id) })
      expect(screen.getByTestId('workspace-code')).toBeVisible()
      expect(useWorkspaceStore.getState().getActiveTab(id, 'side')).toMatchObject({ path: source, reveal: { line: 2, column: 4 } })
      expect(messages).toEqual([])
      await act(async () => { workspaceOpen.file(id, 'unknown.dat', { preview: true }) })
      expect(screen.getByText('Binary file preview is unavailable.')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Open file' }))
      expect(messages).toEqual([{ type: 'file', sessionId: id, path: 'unknown.dat' }])
      expect(discover).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'File tree' }))
      expect(await screen.findByRole('treeitem', { name: 'docs' })).toBeVisible()
      expect(messages).toEqual([{ type: 'file', sessionId: id, path: 'unknown.dat' }])
      fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
      fireEvent.click(await screen.findByRole('button', { name: 'All files' }))
      expect(messages.at(-1)).toEqual({ type: 'files', sessionId: id })
      expect(screen.queryByRole('button', { name: 'Import' })).toBeNull()
    })

    it('rejects a stale path and leaves other desktop docks unavailable even after rotation', async () => {
      const { request } = prepareFiles()
      viewportMocks.isMobile = false
      const store = useWorkspaceStore.getState()
      store.openTarget(id, { kind: 'terminal', dock: 'bottom', cwd: '/repo' })
      store.openTarget(id, { kind: 'browser', url: 'https://fixture.invalid' })
      await act(async () => { render(<ActiveSession sessionId={id} />) })
      expect(screen.queryByTestId('session-terminal-panel')).not.toBeInTheDocument()
      expect(screen.queryByTestId('workspace-surface-side')).not.toBeInTheDocument()
      expect(browserHostMocks.create).not.toHaveBeenCalled()
      await act(async () => { workspaceOpen.file(id, '../outside.ts') })
      expect(screen.getByRole('alert')).toHaveTextContent(/outside the workspace/)
      expect(request.mock.calls.some(([, path]) => path.startsWith(base + 'file'))).toBe(false)
      expect(messages).toEqual([])
    })

    it('rechecks the device project root before loading a restored tree', async () => {
      const { host, request } = prepareFiles()
      host.projectRoot = '/other-project'
      await act(async () => { render(<ActiveSession sessionId={id} />) })
      await act(async () => { workspaceOpen.file(id, '', { preview: true }) })
      expect(screen.getByRole('alert')).toHaveTextContent(/outside the workspace/)
      expect(request.mock.calls.some(([, path]) => path.startsWith(base + 'tree'))).toBe(false)
      expect(screen.queryByRole('searchbox')).toBeNull()
    })

    it('refreshes the same search after a native import and ignores paths outside the session', async () => {
      const { matches } = prepareFiles()
      matches.push({ path: '../example-secret.ts', name: 'example-secret.ts', isDirectory: false })
      await act(async () => { render(<ActiveSession sessionId={id} />) })
      await act(async () => { workspaceOpen.file(id, '', { preview: true }) })
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'example' } })
      expect(await screen.findByRole('treeitem', { name: 'example%20.ts' })).toBeVisible()
      expect(screen.queryByRole('treeitem', { name: 'example-secret.ts' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Import' }))
      matches.push({ path: 'example-new.ts', name: 'example-new.ts', isDirectory: false })
      fireEvent.click(screen.getByRole('button', { name: 'Refresh workspace' }))
      fireEvent.click(await screen.findByRole('treeitem', { name: 'example-new.ts' }))
      const preview = screen.getByRole('dialog', { name: 'example-new.ts' })
      await waitFor(() => expect(within(preview).getByTestId('workspace-code')).toBeVisible())
      expect(messages).toEqual([{ type: 'files', sessionId: id }])
    })

    it('keeps other sessions and media native and avoids the desktop browser for HTML and links', async () => {
      prepareFiles(true)
      const member = '2e4e33f7-ad4e-4cd4-801e-a724ecb28e37'
      await act(async () => { render(<ActiveSession sessionId={id} />) })
      await act(async () => { openPreviewLink('index.html', id) })
      expect(screen.getByTestId('workspace-code')).toBeVisible()
      openPreviewLink({ path: source }, member)
      openPreviewLink('logo.png', id)
      openPreviewLink('voice.mp3', id)
      openPreviewLink('https://fixture.invalid/read', id)
      expect(messages).toEqual([
        { type: 'file', sessionId: member, path: source },
        { type: 'file', sessionId: id, path: 'logo.png' },
        { type: 'file', sessionId: id, path: 'voice.mp3' },
        { type: 'external', url: 'https://fixture.invalid/read' },
      ])
      expect(useWorkspaceStore.getState().bySession[member]).toBeUndefined()
      expect(screen.getByRole('dialog', { name: 'index.html' })).toBeVisible()
      expect(browserHostMocks.create).not.toHaveBeenCalled()
    })

    it('aborts an unfinished preview when the session is covered', async () => {
      prepareFiles()
      const load = vi.spyOn(sessionsApi, 'getWorkspaceFile').mockImplementation((_id, _path, signal) =>
        new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })))
      const view = render(<ActiveSession sessionId={id} />)
      await act(async () => { workspaceOpen.file(id, source, { preview: true }) })
      expect(screen.getByRole('dialog', { name: source })).toBeVisible()
      await act(async () => { view.rerender(<ActiveSession sessionId={id} active={false} />) })
      expect(load.mock.calls[0]?.[2]?.aborted).toBe(true)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(useWorkspaceContentStore.getState().getFile(id, source)).toBeUndefined()
    })
  })

  it('retains the known tab title when summary metadata is unavailable', async () => {
    const id = 'history-with-unavailable-summary'
    seedSession(id)
    useTabStore.setState({ tabs: [{ sessionId: id, title: 'Known search result title', type: 'session', status: 'idle' }] })
    useSessionStore.setState({ sessions: [] })
    await act(async () => { render(<ActiveSession sessionId={id} />) })
    expect(screen.getByRole('heading', { name: 'Known search result title' })).toBeInTheDocument()
    act(() => useSessionStore.setState({ sessions: [{
      id, title: 'Authoritative loaded title', messageCount: 1, createdAt: '', modifiedAt: '',
      projectPath: '/repo', workDir: '/repo', workDirExists: true,
    }] }))
    expect(screen.getByRole('heading', { name: 'Authoritative loaded title' })).toBeInTheDocument()
  })

  it('swaps the chat body for the trajectory while keeping the chat and composer mounted', async () => {
    const id = 'trajectory-session'
    seedSession(id)
    render(<ActiveSession sessionId={id} />)
    const list = screen.getByTestId('message-list')
    const input = screen.getByTestId('chat-input')
    const decisions = screen.getByTestId('session-decision-dock')
    expect(decisions).toHaveClass('px-6')
    expect(decisions.firstElementChild).toHaveClass('max-w-[var(--chat-content-max-width)]')
    // Never mounted (so never fetched) until the user opens it.
    expect(screen.queryByTestId('trajectory-view')).not.toBeInTheDocument()

    const chatTab = screen.getByRole('tab', { name: 'Chat' })
    const trajectoryTab = screen.getByRole('tab', { name: 'Trajectory' })
    const chatPanel = screen.getByRole('tabpanel', { name: 'Chat' })
    expect(chatPanel).toContainElement(list)
    expect(chatPanel).toHaveAttribute('aria-labelledby', chatTab.id)
    expect(chatTab).toHaveAttribute('aria-controls', chatPanel.id)
    expect(trajectoryTab).not.toHaveAttribute('aria-controls')
    fireEvent.click(trajectoryTab)
    const trajectory = await screen.findByTestId('trajectory-view')
    const ledger = screen.getByRole('tabpanel', { name: 'Trajectory' })
    expect(ledger).toContainElement(trajectory)
    expect(ledger).toHaveAttribute('aria-labelledby', trajectoryTab.id)
    expect(trajectoryTab).toHaveAttribute('aria-controls', ledger.id)
    expect(document.getElementById(chatTab.getAttribute('aria-controls')!)).toBe(chatPanel)
    expect(trajectory).toHaveAttribute('data-visible', 'true')
    expect(trajectory).toHaveAttribute('data-session-id', id)
    expect(screen.getByTestId('message-list')).toBe(list)
    expect(list.parentElement).toHaveClass('hidden')
    // The composer leaves the ledger the full height but stays mounted, so its
    // draft is still there on the way back.
    expect(screen.getByTestId('chat-input')).toBe(input)
    expect(input).toHaveAttribute('data-visible', 'false')
    expect(screen.getByTestId('session-composer-slot')).toHaveClass('hidden')
    expect(screen.getByTestId('session-decision-dock')).toBe(decisions)
    expect(decisions).toHaveClass('hidden')

    fireEvent.click(screen.getByRole('tab', { name: 'Chat' }))
    expect(screen.getByTestId('trajectory-view')).toBe(trajectory)
    expect(trajectory).toHaveAttribute('data-visible', 'false')
    expect(screen.getByTestId('session-trajectory-panel')).toHaveClass('hidden')
    expect(document.getElementById(trajectoryTab.getAttribute('aria-controls')!)).toBe(ledger)
    expect(list.parentElement).not.toHaveClass('hidden')
    expect(screen.getByTestId('chat-input')).toBe(input)
    expect(input).toHaveAttribute('data-visible', 'true')
    expect(screen.getByTestId('session-composer-slot')).not.toHaveClass('hidden')
    expect(decisions).not.toHaveClass('hidden')
  })

  it('marks 对话 while a card waits there and the trajectory hides it', async () => {
    const id = 'attention-session'
    seedSession(id)
    render(<ActiveSession sessionId={id} />)
    const chatTab = () => screen.getByRole('tab', { name: /^Chat/ })
    const mark = () => within(chatTab()).queryByRole('img', { name: 'Waiting for your approval' })
    const setPending = (pending: boolean) => act(() => {
      const session = useChatStore.getState().sessions[id]!
      const permission = { requestId: 'req-1', toolName: 'Bash', input: { command: 'ls' } }
      useChatStore.setState({
        sessions: {
          [id]: {
            ...session,
            pendingPermission: pending ? permission : null,
            pendingPermissions: pending ? { 'req-1': permission } : {},
          },
        },
      })
    })

    // In 对话 the card itself is on screen; the mark would only repeat it.
    setPending(true)
    expect(mark()).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: 'Trajectory' }))
    await screen.findByTestId('trajectory-view')
    expect(mark()).toBeInTheDocument()
    expect(chatTab()).toHaveAccessibleName('Chat Waiting for your approval')

    setPending(false)
    expect(mark()).toBeNull()
    setPending(true)
    expect(mark()).toBeInTheDocument()

    fireEvent.click(chatTab())
    expect(chatTab()).toHaveAttribute('aria-selected', 'true')
    expect(mark()).toBeNull()
  })

  it('opens the trajectory when a chat tool card asks to reveal a row there', async () => {
    const id = 'reveal-session'
    seedSession(id)
    render(<ActiveSession sessionId={id} />)
    act(() => useTrajectoryViewStore.getState().revealInTrajectory(id, 't:toolu_1'))
    expect(await screen.findByTestId('trajectory-view')).toHaveAttribute('data-visible', 'true')
    expect(screen.getByRole('tab', { name: 'Trajectory' })).toHaveAttribute('aria-selected', 'true')
  })

  it('offers no trajectory switch on the mobile web', async () => {
    viewportMocks.isMobile = true
    const id = 'mobile-trajectory'
    vi.spyOn(useChatStore.getState(), 'connectToSession').mockImplementation(() => {})
    vi.spyOn(useWorkspaceContentStore.getState(), 'loadStatus').mockResolvedValue(undefined)
    seedSession(id)
    useTrajectoryViewStore.setState({ modes: { [id]: 'trajectory' }, opened: { [id]: true }, nav: null })
    await act(async () => { render(<ActiveSession sessionId={id} />) })
    expect(screen.queryByRole('tab', { name: 'Trajectory' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('trajectory-view')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-list').parentElement).not.toHaveClass('hidden')
    expect(screen.getByTestId('message-list').closest('[role="tabpanel"]')).toBeNull()
  })

  describe('Android trajectory', () => {
    const id = '4cd9c978-2253-4ee2-a4dd-fc6d6980cfab'
    const other = '1079a384-96ae-41a0-80af-3bc2fe9ac126'
    const path = '/api/sessions/' + id + '/trajectory'
    const page = {
      rows: [
        { id: 'u:private-id', kind: 'user', turn: 2, ts: '2026-12-29T00:00:00Z', preview: 'private prompt', loc: [[0, 18]] },
        { id: 'a:response', kind: 'assistant', turn: 2, ts: '2026-12-29T00:00:01Z', preview: 'private reply', loc: [[18, 60]],
          usage: { input: 123, output: 4, cacheRead: 0, cacheWrite: 0 }, durationMs: 600 },
        { id: 't:tool', kind: 'tool', turn: 2, ts: '2026-12-29T00:00:02Z', loc: [[60, 82]], toolName: 'Bash', parentId: 'a:response',
          preview: 'private tool', inputPreview: 'private input', inputSummary: 'private command', resultPreview: 'private result',
          resultTs: '2026-12-29T00:00:03Z', isError: true, agentId: 'private-agent' },
      ],
      snapshots: [{ id: 's:private', kind: 'system', ts: '2026-12-29T00:00:00Z', loc: [], preview: 'private prompt',
        snapshot: { scope: 'main', change: 'initial', sys: 'private-snapshot' } }],
      olderCursor: 'older+page', tailToken: 'tail/2', historyComplete: false, turnBase: 1, omittedOversizedEntries: 0,
    }

    function prepare(device: 'local' | 'lan' | 'remote' = 'local', pages?: { tail: object; older?: object }) {
      vi.stubEnv('MODE', 'phone-workspace')
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected browser fetch')))
      viewportMocks.isMobile = true
      const host = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      host.connected = true
      if (device === 'local') host.projectRoot = '/repo'
      host.remote = device === 'remote'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
      vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(host)
      vi.spyOn(useChatStore.getState(), 'connectToSession').mockImplementation(() => {})
      vi.spyOn(useWorkspaceContentStore.getState(), 'loadStatus').mockResolvedValue(undefined)
      const request = vi.spyOn(host, 'request').mockImplementation(async (_method, url) => {
        if (url === path) return Response.json(pages?.tail ?? page)
        if (url === path + '?cursor=older%2Bpage') return Response.json(pages?.older ?? {
          ...page, rows: [{ ...page.rows[0], id: 'u:old', turn: 1, loc: [[0, 1]] }], olderCursor: null,
        })
        if (url === path + '?after=tail%2F2') return Response.json({ ...page, rows: [] })
        return Response.json({ plan: null })
      })
      seedSession(id)
      const reads = () => request.mock.calls.filter(([, url]) => /\/(trajectory|trace)/.test(url))
        .map(([method, url]) => [method, url])
      return { host, request, reads }
    }

    afterEach(() => {
      vi.unstubAllEnvs()
      clearTrajectoryDataCache()
    })

    it.each(['local', 'lan', 'remote'] as const)('opens only the %s summary, pages through the bridge and returns to the pending approval in the same chat', async device => {
      const { reads } = prepare(device)
      render(<ActiveSession sessionId={id} />)
      const input = screen.getByTestId('chat-input')
      const messages = screen.getByTestId('message-list')
      expect(reads()).toEqual([])
      const trigger = screen.getByRole('tab', { name: 'Trajectory' })
      expect(trigger.parentElement).toHaveClass('[&>button]:min-h-11')
      expect(trigger.closest('.phone-session-tools')).toBeVisible()
      expect(screen.getByTestId('session-decision-dock')).toHaveClass('session-decisions')
      expect(input.closest('.session-entry')).toBeVisible()
      fireEvent.click(trigger)
      const sheet = await screen.findByRole('dialog', { name: 'Trajectory' })
      const list = await within(sheet).findByRole('list', { name: 'Trajectory' })
      expect(within(list).getAllByRole('listitem')).toHaveLength(3)
      expect(within(list).getByText('Bash')).toBeVisible()
      expect(within(list).getByText('600ms')).toBeVisible()
      expect(within(list).getByText('123↑ 4↓')).toBeVisible()
      expect(screen.getByTestId('trajectory-totals')).toHaveTextContent('1 turns · 1 steps · 1 tool calls · 127 tok')
      expect(screen.getByTestId('trajectory-totals')).toHaveTextContent('1 failed')
      expect(sheet.innerHTML).not.toContain('private')
      expect(within(sheet).queryByRole('searchbox')).toBeNull()
      expect(within(sheet).queryByRole('button', { name: 'Stop' })).toBeNull()
      expect(screen.queryByTestId('trajectory-no-snapshots')).toBeNull()
      for (const row of within(list).getAllByRole('listitem')) {
        expect(row.parentElement).toHaveStyle({ height: '44px' })
        fireEvent.click(row)
      }
      fireEvent.keyDown(list, { key: 'End' })
      expect(screen.queryByTestId('trajectory-detail')).toBeNull()
      fireEvent.click(within(list).getByRole('button', { name: 'Collapse Turn 2' }))
      expect(within(list).queryByText('Bash')).toBeNull()
      fireEvent.click(within(list).getByRole('button', { name: 'Expand Turn 2' }))
      const tools = within(sheet).getByRole('button', { name: 'Hide tools' })
      fireEvent.click(tools)
      expect(within(list).queryByText('Bash')).toBeNull()
      fireEvent.click(tools)
      expect(within(list).getByText('Bash')).toBeVisible()
      fireEvent.click(within(list).getByRole('button', { name: 'Load earlier records' }))
      expect(await within(list).findByText('Turn 1')).toBeVisible()
      expect(reads()).toEqual([['GET', path], ['GET', path + '?cursor=older%2Bpage']])
      expect(sheet.innerHTML).not.toContain('private')
      const permission = { requestId: 'pending', toolName: 'Bash', input: { command: 'ls' } }
      act(() => useChatStore.setState(state => ({ sessions: {
        [id]: { ...state.sessions[id]!, pendingPermission: permission, pendingPermissions: { pending: permission } },
      } })))
      expect(input).toHaveAttribute('data-visible', 'false')
      fireEvent.click(within(sheet).getByRole('tab', { name: 'Chat Waiting for your approval' }))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByTestId('message-list')).toBe(messages)
      expect(screen.getByTestId('chat-input')).toBe(input)
      expect(input).toHaveAttribute('data-visible', 'true')
      expect(useChatStore.getState().sessions[id]?.pendingPermission).toBe(permission)
      expect(screen.getByTestId('session-decision-dock')).not.toHaveClass('hidden')
      fireEvent.click(screen.getByRole('tab', { name: 'Trajectory' }))
      await waitFor(() => expect(reads()).toEqual([
        ['GET', path], ['GET', path + '?cursor=older%2Bpage'], ['GET', path + '?after=tail%2F2'],
      ]))
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByRole('tab', { name: 'Chat' })).toHaveAttribute('aria-selected', 'true')
      expect(fetch).not.toHaveBeenCalled()
    })

    it('preserves measured request time and counts a split response once when paging backwards', async () => {
      const reply = {
        id: 'a:shared', messageId: 'shared', requestId: 'round', kind: 'assistant', turn: 2,
        preview: 'private reply', model: 'private model', ts: '2026-12-29T00:00:04Z', loc: [[80, 110]],
        usage: { input: 12, output: 3, cacheRead: 5, cacheWrite: 3 },
      }
      const { reads } = prepare('remote', {
        tail: {
          ...page, rows: [{ ...reply, durationMs: 640, ttftMs: 123, tokensPerSecond: 23 }],
          requestMetrics: [{ requestId: 'earlier', durationMs: 0, extra: 'private metric' }],
        },
        older: {
          ...page, olderCursor: null, historyComplete: true, tailToken: '', rows: [
            { ...reply, turn: 1, requestId: 'earlier', ts: '2026-12-29T00:00:00Z', loc: [[0, 20]] },
            { ...reply, id: 'r:["shared","round"]', ts: '2026-12-29T00:00:01Z', loc: [[30, 60]],
              usage: { input: 12, output: 0, cacheRead: 0, cacheWrite: 0 } },
          ],
        },
      })
      render(<ActiveSession sessionId={id} />)
      fireEvent.click(screen.getByRole('tab', { name: 'Trajectory' }))
      const sheet = await screen.findByRole('dialog', { name: 'Trajectory' })
      const list = await within(sheet).findByRole('list')
      expect(within(list).getByText('640ms')).toBeVisible()
      expect(within(sheet).getByTestId('trajectory-totals')).toHaveTextContent('From turn 2 (loaded)')
      fireEvent.click(within(list).getByRole('button', { name: 'Load earlier records' }))
      expect(await within(list).findByText('0ms')).toBeVisible()
      expect(within(list).getByText('640ms')).toBeVisible()
      expect(within(list).getAllByText('20↑ 3↓')).toHaveLength(2)
      expect(within(sheet).getByTestId('trajectory-totals')).toHaveTextContent('2 turns · 2 steps · 0 tool calls · 46 tok')
      expect(within(sheet).queryByRole('button', { name: 'Load earlier records' })).toBeNull()
      expect(sheet.innerHTML).not.toMatch(/private|123ms|tokensPerSecond/)
      expect(reads()).toEqual([['GET', path], ['GET', path + '?cursor=older%2Bpage']])
    })

    it('counts the input and output reported by an older host without cache fields', async () => {
      const { reads } = prepare('lan', {
        tail: {
          ...page, olderCursor: null, historyComplete: true,
          rows: [{ ...page.rows[1], usage: { input: 5, output: 2, extra: 'private stats' } }],
        },
      })
      render(<ActiveSession sessionId={id} />)
      fireEvent.click(screen.getByRole('tab', { name: 'Trajectory' }))
      const list = await screen.findByRole('list', { name: 'Trajectory' })
      expect(list).toHaveTextContent('5↑ 2↓')
      expect(screen.getByTestId('trajectory-totals')).toHaveTextContent('1 turns · 1 steps · 0 tool calls · 7 tok')
      expect(screen.getByRole('dialog').innerHTML).not.toContain('private')
      expect(reads()).toEqual([['GET', path]])
    })

    it('waits for the earlier tool call before displaying a duration for a result-only row', async () => {
      const resultTs = '2026-12-29T00:00:04Z'
      const { reads } = prepare('local', {
        tail: {
          ...page, rows: [{ id: 't:tool', kind: 'tool', turn: 2, ts: resultTs, resultTs,
            resultPreview: 'private result', loc: [[82, 120]] }],
        },
        older: {
          ...page, olderCursor: null, historyComplete: true, tailToken: '',
          rows: [{ ...page.rows[2], resultTs: undefined, resultPreview: undefined }],
        },
      })
      render(<ActiveSession sessionId={id} />)
      fireEvent.click(screen.getByRole('tab', { name: 'Trajectory' }))
      const list = await screen.findByRole('list', { name: 'Trajectory' })
      expect(list).toHaveTextContent('(call is in earlier history)')
      expect(list).not.toHaveTextContent('0ms')
      fireEvent.click(within(list).getByRole('button', { name: 'Load earlier records' }))
      expect(await within(list).findByText('Bash')).toBeVisible()
      expect(within(list).getByText('2.00s')).toBeVisible()
      expect(within(list).getAllByRole('listitem')).toHaveLength(1)
      expect(screen.getByRole('dialog').innerHTML).not.toContain('private')
      expect(reads()).toEqual([['GET', path], ['GET', path + '?cursor=older%2Bpage']])
    })

    it('can reach earlier history past a snapshot-only page and dismisses the sheet with Android back', async () => {
      const { host, request, reads } = prepare()
      const original = request.getMockImplementation()!
      request.mockImplementation((method, url, ...args) => url === path
        ? Promise.resolve(Response.json({ ...page, rows: [] }))
        : original(method, url, ...args))
      vi.spyOn(window.history, 'pushState').mockImplementation(() => {})
      function PhoneSession() {
        usePhoneWorkspaceBack(host, useTabStore.getState().tabs[0], false, () => {})
        return <ActiveSession sessionId={id} />
      }
      render(<PhoneSession />)
      const trigger = screen.getByRole('tab', { name: 'Trajectory' })
      trigger.focus()
      const chat = screen.getByRole('tab', { name: 'Chat' })
      const chatPanel = screen.getByRole('tabpanel', { name: 'Chat' })
      expect(chat).toHaveAttribute('aria-controls', chatPanel.id)
      expect(trigger).not.toHaveAttribute('aria-controls')
      await act(async () => { fireEvent.click(trigger) })
      const sheet = await screen.findByRole('dialog', { name: 'Trajectory' })
      expect(await within(sheet).findByText('No trajectory yet')).toBeVisible()
      const sheetTab = within(sheet).getByRole('tab', { name: 'Trajectory' })
      const sheetPanel = within(sheet).getByRole('tabpanel', { name: 'Trajectory' })
      expect(sheetTab.id).not.toBe(trigger.id)
      expect(sheetTab).toHaveAttribute('aria-controls', sheetPanel.id)
      expect(sheetPanel).toHaveAttribute('aria-labelledby', sheetTab.id)
      expect(sheetPanel).toContainElement(within(sheet).getByText('No trajectory yet'))
      expect(trigger).not.toHaveAttribute('aria-controls')
      for (const tab of screen.getAllByRole('tab', { hidden: true })) {
        expect(document.getElementById(tab.id)).toBe(tab)
      }
      expect(sheet.innerHTML).not.toContain('private')
      fireEvent.click(within(sheet).getByRole('button', { name: 'Load earlier records' }))
      await within(sheet).findByRole('listitem')
      expect(reads()).toEqual([['GET', path], ['GET', path + '?cursor=older%2Bpage']])
      try {
        act(() => useTeamPlanStore.setState({ bySession: { [id]: {
          plan: { teamName: 'review', state: 'review_pending' } as TeamPlanRecord,
          loading: false, busy: false, error: null, conflict: false,
        } } }))
        expect(within(sheet).getByRole('tab', { name: 'Chat Waiting for your approval' })).toBeVisible()
        await act(async () => { fireEvent(window, new PopStateEvent('popstate')) })
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(useTabStore.getState().activeTabId).toBe(id)
        expect(screen.getByTestId('durable-team-plan')).toHaveAttribute('data-session-id', id)
        expect(screen.getByTestId('session-decision-dock')).not.toHaveClass('hidden')
        expect(trigger).toHaveFocus()
        expect(screen.getByRole('tabpanel', { name: 'Chat' })).toBe(chatPanel)
        expect(trigger).not.toHaveAttribute('aria-controls')
      } finally {
        act(() => useTeamPlanStore.setState({ bySession: {} }))
      }
    })

    it('returns from the read-only summary to a paired Computer Use request without answering it', async () => {
      const { reads } = prepare('lan')
      const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
      useChatStore.getState().handleServerMessage(id, computerUseRequest)
      render(<ActiveSession sessionId={id} />)
      const notice = screen.getByRole('region', { name: 'Computer Use' })
      fireEvent.click(screen.getByRole('tab', { name: 'Trajectory' }))
      const sheet = await screen.findByRole('dialog', { name: 'Trajectory' })
      expect(await within(sheet).findByText('Bash')).toBeVisible()
      expect(notice).not.toBeInTheDocument()
      expect(within(sheet).queryByRole('button', { name: 'Deny' })).toBeNull()
      fireEvent.click(within(sheet).getByRole('tab', { name: 'Chat Waiting for your approval' }))
      expect(screen.getByRole('region', { name: 'Computer Use' })).toHaveTextContent(computerUseRequest.request.reason)
      expect(reads()).toEqual([['GET', path]])
      expect(send).not.toHaveBeenCalled()
    })

    function pendingRead() {
      const { request, reads } = prepare()
      let finish!: () => void
      let signal!: AbortSignal
      const original = request.getMockImplementation()!
      request.mockImplementation((method, url, abort, ...args) => {
        if (url !== path) return original(method, url, abort, ...args)
        signal = abort
        return new Promise<Response>(resolve => { finish = () => resolve(Response.json(page)) })
      })
      return { request, reads, original, finish: () => finish(), get signal() { return signal } }
    }

    it('aborts on background, retries on foreground and hides raw bridge errors', async () => {
      const pending = pendingRead()
      render(<ActiveSession sessionId={id} />)
      fireEvent.click(screen.getByRole('tab', { name: 'Trajectory' }))
      await waitFor(() => expect(pending.reads()).toEqual([['GET', path]]))
      fireEvent(window, new Event('phone-background'))
      expect(pending.signal.aborted).toBe(true)
      await act(async () => pending.finish())
      expect(pending.reads()).toHaveLength(1)
      pending.request.mockImplementation(pending.original).mockRejectedValueOnce(new Error('private bridge error'))
      fireEvent(window, new Event('phone-foreground'))
      const sheet = screen.getByRole('dialog')
      expect(await within(sheet).findByRole('alert')).toHaveTextContent("Couldn't load the trajectory")
      expect(sheet.innerHTML).not.toContain('private')
      expect(within(sheet).queryByTestId('trajectory-totals')).toBeNull()
      fireEvent.click(within(sheet).getByRole('button', { name: 'Retry' }))
      expect(await within(sheet).findByText('Bash')).toBeVisible()
      expect(pending.reads()).toEqual([['GET', path], ['GET', path], ['GET', path]])
    })

    it('rejects a late local reply and refuses to retry against a replacement host', async () => {
      const pending = pendingRead()
      render(<ActiveSession sessionId={id} />)
      fireEvent.click(screen.getByRole('tab', { name: 'Trajectory' }))
      await waitFor(() => expect(pending.reads()).toEqual([['GET', path]]))
      const replacement = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      replacement.connected = true
      const remoteRead = vi.spyOn(replacement, 'request').mockResolvedValue(Response.json(page))
      vi.mocked(phone.getPhoneWorkspace).mockReturnValue(replacement)
      vi.mocked(phone.getPhoneTransport).mockReturnValue(replacement)
      await act(async () => pending.finish())
      const sheet = screen.getByRole('dialog')
      expect(within(sheet).queryByText('Bash')).toBeNull()
      await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Retry' })) })
      expect(pending.reads()).toEqual([['GET', path]])
      expect(remoteRead).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
    })

    it('cancels a hidden read, ignores the old response and leaves another session in chat', async () => {
      const pending = pendingRead()
      const view = render(<ActiveSession sessionId={id} />)
      fireEvent.click(screen.getByRole('tab', { name: 'Trajectory' }))
      await waitFor(() => expect(pending.reads()).toEqual([['GET', path]]))
      view.rerender(<ActiveSession sessionId={id} active={false} />)
      expect(pending.signal.aborted).toBe(true)
      expect(screen.queryByRole('dialog')).toBeNull()
      act(() => seedSession(other))
      view.rerender(<ActiveSession sessionId={other} />)
      await act(async () => pending.finish())
      expect(screen.queryByTestId('trajectory-view')).toBeNull()
      expect(screen.getByRole('tab', { name: 'Chat' })).toHaveAttribute('aria-selected', 'true')
      expect(screen.getByTestId('chat-input')).toHaveAttribute('data-session-id', other)
      expect(pending.reads()).toEqual([['GET', path]])
    })

    it.each(['lan', 'remote'] as const)('keeps the trajectory closed on a disconnected %s device at either width', async device => {
      const { host, reads } = prepare(device)
      host.connected = false
      useTrajectoryViewStore.getState().setMode(id, 'trajectory')
      const view = render(<ActiveSession sessionId={id} />)
      for (const mobile of [true, false]) {
        viewportMocks.isMobile = mobile
        await act(async () => { view.rerender(<ActiveSession sessionId={id} />) })
        expect(screen.queryByRole('tab', { name: 'Trajectory' })).toBeNull()
        expect(screen.queryByTestId('session-trajectory-panel')).toBeNull()
        expect(screen.getByTestId('chat-input')).toHaveAttribute('data-visible', 'true')
      }
      expect(reads()).toEqual([])
    })

    it.each(['lan', 'remote'] as const)('keeps restored %s sessions in summary mode across rotation and drops the result on lost access', async device => {
      const { request, reads } = prepare(device)
      const original = request.getMockImplementation()!
      let allowed = true
      request.mockImplementation(async (method, url, ...args) => {
        if (!url.startsWith(path)) return original(method, url, ...args)
        if (!allowed) return Response.json({ message: 'private device error' }, { status: device === 'remote' ? 401 : 403 })
        return Response.json({
          rows: [{ id: 'a:step', kind: 'assistant', turn: 1, ts: '2026-12-29T00:00:01Z',
            loc: [[10, 10]], requestId: 'step', usage: { input: 6, output: 1, cacheRead: 2, cacheWrite: 0 } }],
          requestMetrics: [{ requestId: 'step', durationMs: 320 }],
          olderCursor: 'older', tailToken: 'after', historyComplete: false,
        })
      })
      useTrajectoryViewStore.getState().revealInTrajectory(id, 't:private')
      const view = render(<ActiveSession sessionId={id} />)
      const dialog = await screen.findByRole('dialog', { name: 'Trajectory' })
      const list = await within(dialog).findByRole('list')
      expect(within(list).getByText('320ms')).toBeVisible()
      expect(within(list).getByText('8↑ 1↓')).toBeVisible()
      viewportMocks.isMobile = false
      view.rerender(<ActiveSession sessionId={id} />)
      expect(screen.getByRole('dialog')).toBe(dialog)
      fireEvent.click(within(list).getByRole('listitem'))
      fireEvent.keyDown(list, { key: 'End' })
      expect(screen.queryByTestId('trajectory-detail')).toBeNull()
      expect(within(dialog).queryByRole('searchbox')).toBeNull()
      expect(reads()).toEqual([['GET', path]])
      allowed = false
      fireEvent.click(within(list).getByRole('button', { name: 'Load earlier records' }))
      expect(await within(dialog).findByRole('alert')).toHaveTextContent("Couldn't load the trajectory")
      expect(dialog.innerHTML).not.toContain('private')
      expect(within(dialog).queryByTestId('trajectory-totals')).toBeNull()
      expect(within(dialog).queryByRole('list')).toBeNull()
      fireEvent.click(within(dialog).getByRole('tab', { name: 'Chat' }))
      expect(screen.getByTestId('chat-input')).toHaveAttribute('data-visible', 'true')
      allowed = true
      fireEvent.click(screen.getByRole('tab', { name: 'Trajectory' }))
      await screen.findByRole('list', { name: 'Trajectory' })
      expect(reads()).toEqual([['GET', path], ['GET', path + '?cursor=older'], ['GET', path]])
      expect(fetch).not.toHaveBeenCalled()
    })

    it('requires a connected workspace and a foreground session accepted by the bridge', () => {
      const { host, reads } = prepare()
      host.connected = false
      const view = render(<ActiveSession sessionId={id} />)
      expect(screen.queryByRole('tab', { name: 'Trajectory' })).toBeNull()
      host.connected = true
      act(() => useTabStore.setState({ activeTabId: other }))
      expect(screen.queryByRole('tab', { name: 'Trajectory' })).toBeNull()
      act(() => useTabStore.setState({ activeTabId: id, tabs: [{ sessionId: id, type: 'subagent', status: 'idle', title: 'Child' }] }))
      expect(screen.queryByRole('tab', { name: 'Trajectory' })).toBeNull()
      act(() => seedSession('legacy'))
      view.rerender(<ActiveSession sessionId="legacy" />)
      expect(screen.queryByRole('tab', { name: 'Trajectory' })).toBeNull()
      expect(reads()).toEqual([])
    })
  })
})

describe('ActiveSession task polling', () => {
  it('opens side chat through the workspace without replacing the main surface', async () => {
    const id = 'side-question-session'
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState({ activeTabId: id, tabs: [{ sessionId: id, title: 'Main', type: 'session', status: 'idle' }] })
    useSessionStore.setState({ sessions: [{ id, title: 'Main', messageCount: 1, createdAt: '', modifiedAt: '', projectPath: '/repo', workDir: '/repo', workDirExists: true }] })
    useChatStore.setState({ sessions: { [id]: { ...createDefaultSessionState(), connectionState: 'connected', historyStatus: 'ready', historyHydrated: true, messages: [{ id: 'm', type: 'assistant_text', content: 'main', timestamp: 1 }] } } })
    useWorkspaceStore.getState().setLayout(id, 'split')
    await act(async () => { render(<ActiveSession sessionId={id} />) })
    const workbench = screen.getByTestId('workbench-panel')
    const main = screen.getByTestId('message-list')
    fireEvent.click(screen.getAllByRole('button', { name: 'Side chat' })[0]!)
    expect(openSideChat).toHaveBeenCalledWith(id)
    expect(screen.getByTestId('workbench-panel')).toBe(workbench)
    expect(workbench).not.toHaveClass('hidden')
    expect(screen.getByTestId('message-list')).toBe(main)
  })

  it.each([false, true])('offers no side chat in a blank session until it has a conversation (mobile: %s)', async (isMobile) => {
    viewportMocks.isMobile = isMobile
    const id = `blank-side-parent-${isMobile ? 'mobile' : 'desktop'}`
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState({ activeTabId: id, tabs: [{ sessionId: id, title: 'Untitled Session', type: 'session', status: 'idle' }] })
    useSessionStore.setState({ sessions: [{ id, title: 'Untitled Session', messageCount: 0, createdAt: '', modifiedAt: '', projectPath: '/repo', workDir: '/repo', workDirExists: true }] })
    useChatStore.setState({ sessions: { [id]: { ...createDefaultSessionState(), connectionState: 'connected', historyStatus: 'ready', historyHydrated: true } } })
    if (!isMobile) useWorkspaceStore.getState().setLayout(id, 'split')
    await act(async () => { render(<ActiveSession sessionId={id} />) })

    expect(screen.getByTestId('empty-session-hero')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Side chat' })).not.toBeInTheDocument()
    if (!isMobile) {
      expect(screen.getByTestId('workspace-launcher-review')).toBeInTheDocument()
      expect(screen.queryByTestId('workspace-launcher-side-chat')).not.toBeInTheDocument()
    }

    act(() => useChatStore.setState(state => ({ sessions: { ...state.sessions, [id]: { ...state.sessions[id]!, messages: [{ id: 'u', type: 'user_text', content: 'hi', timestamp: 1 }] } } })))

    expect(screen.queryByTestId('empty-session-hero')).not.toBeInTheDocument()
    const launcherEntry = screen.queryByTestId('workspace-launcher-side-chat')
    expect(Boolean(launcherEntry)).toBe(!isMobile)
    const headerEntry = screen.getAllByRole('button', { name: 'Side chat' }).filter(button => button !== launcherEntry)
    expect(headerEntry).toHaveLength(1)
    fireEvent.click(headerEntry[0]!)
    expect(openSideChat).toHaveBeenCalledWith(id)
  })

  it('does not offer side chats for restored lean sessions', async () => {
    const id = 'lean-parent'
    useTabStore.setState({ activeTabId: id, tabs: [{ sessionId: id, title: 'Main', type: 'session', status: 'idle' }] })
    useSessionStore.setState({ sessions: [{ id, agentProfile: 'lean', title: 'Main', messageCount: 1, createdAt: '', modifiedAt: '', projectPath: '/repo', workDir: '/repo', workDirExists: true }] })
    useChatStore.setState({ sessions: { [id]: { ...createDefaultSessionState(), connectionState: 'connected', historyStatus: 'ready', historyHydrated: true } } })
    await act(async () => { render(<ActiveSession sessionId={id} />) })
    expect(screen.queryByRole('button', { name: 'Side chat' })).not.toBeInTheDocument()
  })

  it('can hide a mobile side chat without destroying its temporary tab', async () => {
    viewportMocks.isMobile = true
    const id = 'mobile-side-parent'
    useTabStore.setState({ activeTabId: id, tabs: [{ sessionId: id, title: 'Main', type: 'session', status: 'idle' }] })
    useSessionStore.setState({ sessions: [{ id, title: 'Main', messageCount: 1, createdAt: '', modifiedAt: '', projectPath: '/repo', workDir: '/repo', workDirExists: true }] })
    useChatStore.setState({ sessions: { [id]: { ...createDefaultSessionState(), connectionState: 'connected', historyStatus: 'ready', historyHydrated: true } } })
    const tabId = useWorkspaceStore.getState().openTarget(id, { kind: 'side-chat', sideChatId: 'side-mobile' })!
    await act(async () => { render(<ActiveSession sessionId={id} />) })
    expect(screen.getByTestId('workbench-panel')).toHaveAttribute('data-workspace-layout', 'full')
    fireEvent.click(screen.getByRole('button', { name: 'Hide Workspace' }))
    expect(screen.queryByTestId('workbench-panel')).not.toBeInTheDocument()
    expect(useWorkspaceStore.getState().getTab(id, tabId)).not.toBeNull()
    expect(screen.getByTestId('active-session-chat-column')).not.toHaveClass('hidden')
  })

  it('keeps the same message list bound to its session while settings is selected', async () => {
    const sessionId = 'retained-session'
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Retained Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
    })
    useTabStore.setState({
      tabs: [
        { sessionId, title: 'Retained Session', type: 'session', status: 'idle' },
        { sessionId: '__settings__', title: 'Settings', type: 'settings', status: 'idle' },
      ],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          ...createDefaultSessionState(),
          connectionState: 'connected',
          messages: [{ id: 'existing', type: 'assistant_text', content: 'ready', timestamp: 1 }],
          historyStatus: 'ready',
          historyHydrated: true,
        },
      },
    })

    const { rerender } = render(<ActiveSession sessionId={sessionId} active />)
    const messageList = screen.getByTestId('message-list')
    const chatInput = screen.getByTestId('chat-input')

    act(() => useTabStore.getState().setActiveTab('__settings__'))
    await act(async () => { rerender(<ActiveSession sessionId={sessionId} active={false} />) })

    expect(screen.getByTestId('message-list')).toBe(messageList)
    expect(screen.getByTestId('chat-input')).toBe(chatInput)
    expect(messageList).toHaveAttribute('data-session-id', sessionId)
    expect(chatInput).toHaveAttribute('data-session-id', sessionId)
    expect(chatInput).toHaveAttribute('data-visible', 'false')
    expect(useChatStore.getState().sessions['__settings__']).toBeUndefined()
  })

  it('parks the workspace browser page while another page covers the retained session', async () => {
    // ContentRouter hides a retained session with opacity only. The old native
    // page ignored CSS and kept painting over the market page; the page must
    // also stop acting as browser chrome (shortcuts) while it is off screen.
    disposeGuests = installFakeBrowserGuests()
    browserHostMocks.available = true
    const sessionId = 'browser-retained-session'
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Browser', createdAt: '', modifiedAt: '', messageCount: 1, projectPath: '/repo', workDir: '/repo', workDirExists: true }],
      activeSessionId: sessionId,
    })
    useTabStore.setState({
      tabs: [
        { sessionId, title: 'Browser', type: 'session', status: 'idle' },
        { sessionId: '__market__', title: 'Market', type: 'market', status: 'idle' },
      ],
      activeTabId: sessionId,
    })
    useChatStore.setState({ sessions: { [sessionId]: { ...createDefaultSessionState(), connectionState: 'connected', historyStatus: 'ready', historyHydrated: true } } })
    const tabId = useWorkspaceStore.getState().openTarget(sessionId, { kind: 'browser', url: 'https://example.test/' })!
    const tab = useWorkspaceStore.getState().getTab(sessionId, tabId)
    if (tab?.kind !== 'browser') throw new Error('expected a browser tab')
    useWorkspaceStore.getState().setLayout(sessionId, 'split')

    const { rerender } = render(<ActiveSession sessionId={sessionId} active />)
    await waitFor(() => expect(browserHostMocks.setVisible).toHaveBeenLastCalledWith(tab.browserTabId, true))
    expect(isBrowserPageShown(tab.browserTabId)).toBe(true)

    act(() => useTabStore.getState().setActiveTab('__market__'))
    rerender(<ActiveSession sessionId={sessionId} active={false} />)
    expect(browserHostMocks.setVisible).toHaveBeenLastCalledWith(tab.browserTabId, false)
    expect(isBrowserPageShown(tab.browserTabId)).toBe(false)

    act(() => useTabStore.getState().setActiveTab(sessionId))
    rerender(<ActiveSession sessionId={sessionId} active />)
    expect(browserHostMocks.setVisible).toHaveBeenLastCalledWith(tab.browserTabId, true)
    expect(isBrowserPageShown(tab.browserTabId)).toBe(true)
    // Hiding is presentation only; the page itself must survive the round trip.
    expect(browserHostMocks.create).toHaveBeenCalledTimes(1)
  })

  it('shows cleaned worktrees as retained history and uses the source project for tools', async () => {
    const sessionId = 'cleaned-worktree-session'
    useSettingsStore.setState({ locale: 'en' })

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Cleaned Worktree Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/repo-worktree',
        projectRoot: '/repo',
        workDir: '/repo/.claude/worktrees/desktop-main-12345678',
        workDirExists: false,
        workspaceState: 'worktree_removed',
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Cleaned Worktree Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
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
    await act(async () => { render(<ActiveSession />) })

    expect(screen.getByText(
      'The temporary workspace was cleaned up. History is still available; start a new session in /repo to continue.',
    )).toBeInTheDocument()

    // Open the terminal the way a user does, through the workspace launcher,
    // so the cwd under test is the one ActiveSession actually hands down: the
    // source project, not the worktree path that no longer exists.
    act(() => {
      useWorkspaceStore.getState().toggleWorkspace(sessionId)
    })
    act(() => {
      fireEvent.click(screen.getByTestId('workspace-launcher-terminal'))
    })

    expect(screen.getByTestId('workspace-terminal-host-1')).toHaveAttribute('data-cwd', '/repo')
  })

  it('treats a persisted historical session as non-empty before messages finish loading', async () => {
    const sessionId = 'history-loading-session'

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'History Loading Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 2,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'History Loading Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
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

    await act(async () => { render(<ActiveSession />) })

    expect(screen.getByTestId('message-list')).toBeInTheDocument()
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-variant', 'default')
  })

  it('replaces the empty hero with the transcript as soon as first-turn preparation begins', async () => {
    const sessionId = 'preparing-first-turn-session'
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'New Session',
        createdAt: '2026-08-07T00:00:00.000Z',
        modifiedAt: '2026-08-07T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'New Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          ...useChatStore.getState().getSession(sessionId),
          connectionState: 'connected',
          historyStatus: 'ready',
        },
      },
    })

    await act(async () => { render(<ActiveSession />) })
    expect(screen.getByTestId('empty-session-hero')).toBeInTheDocument()
    expect(screen.getByTestId('durable-team-plan')).toBeInTheDocument()
    act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'antigravity_session', state: 'available' }))
    expect(screen.getByRole('button', { name: 'Antigravity CLI' })).toBeEnabled()
    act(() => useChatStore.getState().setSwitchingProject(sessionId, true))
    expect(screen.queryByRole('button', { name: 'Antigravity CLI' })).toBeNull()
    expect(screen.getByTestId('empty-session-hero')).toBeInTheDocument()
    act(() => useChatStore.getState().setSwitchingProject(sessionId, false))
    expect(screen.getByRole('button', { name: 'Antigravity CLI' })).toBeEnabled()
    act(() => useChatStore.getState().setRepositoryLaunchDraft(sessionId, {
      workDir: '/repo', branch: 'main', branchAutomatic: true, useWorktree: true,
    }))
    expect(screen.queryByRole('button', { name: 'Antigravity CLI' })).toBeNull()
    act(() => useChatStore.getState().handleServerMessage(sessionId, {
      type: 'antigravity_session', state: 'available', repositoryLaunch: true,
    }))
    expect(screen.getByRole('button', { name: 'Antigravity CLI' })).toBeEnabled()
    act(() => useChatStore.getState().clearRepositoryLaunchDraft(sessionId))
    expect(screen.getByRole('button', { name: 'Antigravity CLI' })).toBeEnabled()
    const workDir = '/workspace/project/.claude/worktrees/desktop-main-12345678'
    act(() => useChatStore.getState().handleServerMessage(sessionId, { type: 'antigravity_session', state: 'active', workDir }))
    expect(useSessionStore.getState().sessions.find(row => row.id === sessionId)?.workDir).toBe(workDir)

    act(() => {
      useChatStore.getState().setPreparingTurn(sessionId, true)
    })

    expect(screen.queryByTestId('empty-session-hero')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-list')).toBeInTheDocument()
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-variant', 'default')
  })

  it('turns a blank session into the new-session page: project question, starters and recent threads', async () => {
    const sessionId = 'blank-new-session'
    const base = Date.now()
    const listItem = (id: string, title: string, messageCount: number, minutesAgo: number, workDir = '/workspace/project') => ({
      id,
      title,
      createdAt: new Date(base - minutesAgo * 60_000).toISOString(),
      modifiedAt: new Date(base - minutesAgo * 60_000).toISOString(),
      messageCount,
      projectPath: workDir,
      workDir,
      workDirExists: true,
    })
    useSessionStore.setState({
      sessions: [
        listItem(sessionId, 'New Session', 0, 0),
        listItem('older', 'Older thread', 4, 120),
        listItem('newer', 'Newer thread', 2, 5),
        listItem('elsewhere', 'Other project thread', 3, 1, '/workspace/other'),
      ],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'New Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          ...useChatStore.getState().getSession(sessionId),
          connectionState: 'connected',
          historyStatus: 'ready',
        },
      },
    })

    await act(async () => { render(<ActiveSession />) })

    const hero = screen.getByTestId('empty-session-hero')
    expect(within(hero).getByRole('heading', { level: 1 })).toHaveTextContent('project')
    // Only this project's threads with something in them, newest first; the
    // blank session itself is not "recent".
    const starter = screen.getByTestId('new-session-starter')
    const recentTitles = within(starter).getAllByRole('listitem').map((item) => item.textContent ?? '')
    expect(recentTitles).toHaveLength(2)
    expect(recentTitles[0]).toContain('Newer thread')
    expect(recentTitles[1]).toContain('Older thread')

    // A starter chip goes through the composer's insertion queue, so it lands
    // at the cursor without wiping attachments a replace would clear.
    const chips = within(within(starter).getByRole('group')).getAllByRole('button')
    expect(chips).toHaveLength(4)
    fireEvent.click(chips[1]!)
    expect(useChatStore.getState().sessions[sessionId]?.composerInsertion?.text).toBe(chips[1]!.textContent)
  })

  it('labels result usage that includes cache tokens without implying the Trace input/output total', async () => {
    const sessionId = 'deepseek-cache-token-session'

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'DeepSeek Cache Token Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'DeepSeek Cache Token Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          ...createDefaultSessionState(),
          connectionState: 'connected',
        },
      },
    })
    render(<ActiveSession />)

    await act(async () => {
      useChatStore.getState().handleServerMessage(sessionId, {
        type: 'message_complete',
        usage: {
          input_tokens: 107_600,
          output_tokens: 11_400,
          cache_read_tokens: 4_971_000,
          cache_creation_tokens: 10_000,
        },
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    const tokenBadge = screen.getByTitle(/cache read 4,971,000.*cache write 10,000/i)
    expect(tokenBadge).toHaveTextContent('5.1M tokens incl. cache')
  })

  it('shows the worktree name in the header and reveals its directory on focus', async () => {
    const worktreeSessionId = 'worktree-header-session'
    const regularSessionId = 'regular-header-session'
    const worktreeName = 'desktop-feature-worktree-header'
    const plannedPath = `/workspace/project/.claude/worktrees/${worktreeName}`

    sessionApiMocks.getGitInfo.mockImplementation(async (sessionId: string) => ({
      branch: 'feature/worktree-header',
      repoName: 'project',
      workDir: sessionId === worktreeSessionId ? plannedPath : '/workspace/project',
      changedFiles: 0,
      worktree: sessionId === worktreeSessionId ? {
        enabled: true,
        path: null,
        plannedPath,
        sourceWorkDir: '/workspace/project',
        slug: worktreeName,
        branch: 'worktree/feature-worktree-header',
      } : null,
    }))

    useSessionStore.setState({
      sessions: [
        {
          id: worktreeSessionId,
          title: 'Worktree Header Session',
          createdAt: '2026-08-07T00:00:00.000Z',
          modifiedAt: '2026-08-07T00:00:00.000Z',
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: plannedPath,
          workDirExists: true,
        },
        {
          id: regularSessionId,
          title: 'Regular Header Session',
          createdAt: '2026-08-07T00:00:00.000Z',
          modifiedAt: '2026-08-07T00:00:00.000Z',
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
      ],
      activeSessionId: worktreeSessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [
        { sessionId: worktreeSessionId, title: 'Worktree Header Session', type: 'session', status: 'idle' },
        { sessionId: regularSessionId, title: 'Regular Header Session', type: 'session', status: 'idle' },
      ],
      activeTabId: worktreeSessionId,
    })
    const idleSessionState = {
      chatState: 'idle' as const,
      connectionState: 'connected' as const,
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
    }
    useChatStore.setState({
      sessions: {
        [worktreeSessionId]: {
          ...idleSessionState,
          messages: [{ id: 'worktree-message', type: 'assistant_text', content: 'ready', timestamp: 1 }],
        },
        [regularSessionId]: {
          ...idleSessionState,
          messages: [{ id: 'regular-message', type: 'assistant_text', content: 'ready', timestamp: 1 }],
        },
      },
    })

    render(<ActiveSession />)

    const indicator = await screen.findByTestId('session-worktree-indicator')
    expect(indicator).toHaveTextContent(worktreeName)
    expect(screen.getByRole('heading', { name: 'Worktree Header Session' })).toBeInTheDocument()
    expect(within(screen.getByTestId('session-header')).queryByText(plannedPath)).not.toBeInTheDocument()

    fireEvent.focus(indicator)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(plannedPath)

    act(() => {
      useTabStore.getState().setActiveTab(regularSessionId)
    })

    await waitFor(() => {
      expect(screen.queryByTestId('session-worktree-indicator')).not.toBeInTheDocument()
    })
    expect(screen.getByRole('heading', { name: 'Regular Header Session' })).toBeInTheDocument()
  })

  it('shows a loading state for historical sessions while messages are loading', async () => {
    const sessionId = 'history-visible-loading-session'

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'History Loading Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 2,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'History Loading Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          ...useChatStore.getState().getSession(sessionId),
          connectionState: 'connected',
          historyStatus: 'loading',
        },
      },
    })

    await act(async () => { render(<ActiveSession />) })

    expect(screen.getByRole('status')).toHaveTextContent(/Loading|加载中/)
    expect(screen.queryByTestId('message-list')).not.toBeInTheDocument()
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-variant', 'default')
  })

  it('renders the current goal as a lightweight header strip without a page-level panel', async () => {
    const sessionId = 'goal-visible-session'

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Goal Visible Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Goal Visible Session', type: 'session', status: 'running' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{
            id: 'goal-event',
            type: 'goal_event',
            action: 'created',
            status: 'active',
            objective: 'ship the smoke test',
            budget: '0 / 2,000 tokens',
            continuations: '0',
            timestamp: 1,
          }],
          activeGoal: {
            action: 'created',
            status: 'active',
            objective: 'ship the smoke test',
            budget: '0 / 2,000 tokens',
            continuations: '0',
            updatedAt: 1,
          },
          chatState: 'thinking',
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

    await act(async () => { render(<ActiveSession />) })

    expect(screen.queryByTestId('active-goal-panel')).not.toBeInTheDocument()
    expect(screen.getByTestId('active-goal-strip')).toBeInTheDocument()
    expect(screen.getByTestId('active-goal-strip')).toHaveTextContent('ship the smoke test')
    expect(screen.getByTestId('message-list')).toBeInTheDocument()
  })

  it('does not keep a completed goal pinned in the header', async () => {
    const sessionId = 'goal-completed-session'

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Goal Completed Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 3,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Goal Completed Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{
            id: 'goal-completed-event',
            type: 'goal_event',
            action: 'completed',
            status: 'complete',
            message: 'Goal marked complete.',
            timestamp: 3,
          }],
          activeGoal: {
            action: 'completed',
            status: 'complete',
            message: 'Goal marked complete.',
            updatedAt: 3,
          },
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

    await act(async () => { render(<ActiveSession />) })

    expect(screen.queryByTestId('active-goal-strip')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-list')).toBeInTheDocument()
  })

  it('keeps persistent activity surfaces out of the composer area', async () => {
    const sessionId = 'activity-clean-composer-session'

    useCLITaskStore.setState({
      sessionId,
      tasks: [{
        id: 'task-1',
        subject: 'Write tests',
        description: '',
        status: 'in_progress',
        blocks: [],
        blockedBy: [],
        taskListId: sessionId,
      }],
      completedAndDismissed: false,
    })
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Activity Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Activity Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [],
          backgroundAgentTasks: {
            'agent-task-1': {
              taskId: 'agent-task-1',
              toolUseId: 'agent-tool-1',
              status: 'running',
              taskType: 'local_agent',
              description: 'Explore code',
              startedAt: 1,
              updatedAt: 2,
            },
          },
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

    await act(async () => { render(<ActiveSession />) })

    const chatColumn = screen.getByTestId('active-session-chat-column')
    expect(chatColumn).toContainElement(screen.getByTestId('chat-input'))
    expect(chatColumn).toHaveClass('relative')
    expect(screen.queryByTestId('session-task-bar')).not.toBeInTheDocument()
    expect(screen.queryByTestId('team-status-bar')).not.toBeInTheDocument()
    expect(screen.queryByTestId('background-tasks-bar')).not.toBeInTheDocument()
    expect(screen.queryByTestId('background-tasks-button')).not.toBeInTheDocument()
  })

  it('renders the activity panel as a rail and hides it when the workspace opens', async () => {
    const sessionId = 'activity-panel-open-session'

    useCLITaskStore.setState({
      sessionId,
      tasks: [{
        id: 'task-1',
        subject: 'Implement panel',
        description: 'Move persistent rows',
        status: 'in_progress',
        blocks: [],
        blockedBy: [],
        taskListId: sessionId,
      }],
      completedAndDismissed: false,
    })
    useActivityPanelStore.getState().open(sessionId)
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Activity Panel Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Activity Panel Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [
            {
              id: 'agent-tool-1',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: 'agent-tool-1',
              input: { description: 'Explore repo' },
              timestamp: 1,
            },
            {
              id: 'agent-result-1',
              type: 'tool_result',
              toolUseId: 'agent-tool-1',
              content: 'Done',
              isError: false,
              timestamp: 2,
            },
          ],
          backgroundAgentTasks: {
            'bash-task-1': {
              taskId: 'bash-task-1',
              toolUseId: 'bash-tool-1',
              status: 'running',
              taskType: 'local_bash',
              description: 'Run smoke checks',
              startedAt: 1,
              updatedAt: 2,
            },
          },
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
          agentTaskNotifications: {
            'agent-task-1': {
              taskId: 'agent-task-1',
              toolUseId: 'agent-tool-1',
              status: 'completed',
              summary: 'Explore repo',
              timestamp: '2026-07-03T00:00:00.000Z',
            },
          },
          elapsedTimer: null,
        },
      },
    })

    render(<ActiveSession />)

    const chatColumn = screen.getByTestId('active-session-chat-column')
    const panel = screen.getByTestId('session-activity-panel')
    expect(chatColumn).not.toContainElement(panel)
    expect(panel).toHaveAttribute('data-placement', 'rail')
    expect(panel).toHaveAttribute('role', 'dialog')
    expect(within(panel).getByText('Implement panel')).toBeInTheDocument()
    expect(within(panel).getAllByText('Run smoke checks')).not.toHaveLength(0)
    expect(within(panel).getAllByText('Explore repo')).not.toHaveLength(0)
    expect(chatColumn).toContainElement(screen.getByTestId('chat-input'))
    expect(screen.queryByTestId('session-task-bar')).not.toBeInTheDocument()
    expect(screen.queryByTestId('background-tasks-button')).not.toBeInTheDocument()

    act(() => {
      useWorkspaceStore.getState().openTarget(sessionId, { kind: 'file', path: 'src/a.ts' })
    })

    expect(screen.getByTestId('workbench-panel')).toBeInTheDocument()
    expect(screen.queryByTestId('session-activity-panel')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(false)
    })
  })

  it('does not render the activity panel when the store is open without visible activity', async () => {
    const sessionId = 'activity-open-empty-session'

    useActivityPanelStore.getState().open(sessionId)
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Empty Activity Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Empty Activity Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'msg-1', type: 'assistant_text', content: 'hello', timestamp: 1 }],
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
          backgroundAgentTasks: {},
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })

    render(<ActiveSession />)

    expect(screen.queryByTestId('session-activity-panel')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(false)
    }, { timeout: 4000 })
  })

  it('on a phone, publishes the activity to the top bar pill instead of throwing the sheet over the chat', async () => {
    viewportMocks.isMobile = true
    const sessionId = 'activity-phone-session'
    useCLITaskStore.setState({ fetchSessionTasks: vi.fn().mockResolvedValue(undefined) })
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Phone Activity Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Phone Activity Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [],
          chatState: 'thinking',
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
          backgroundAgentTasks: {},
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })

    render(<ActiveSession />)
    act(() => {
      useCLITaskStore.setState({
        sessionId,
        tasks: [{
          id: 'task-1',
          subject: 'Draft implementation plan',
          description: 'Create the first activity row',
          status: 'in_progress',
          blocks: [],
          blockedBy: [],
          taskListId: sessionId,
        }],
        completedAndDismissed: false,
      })
    })

    await waitFor(() => {
      expect(useActivityPanelStore.getState().mobileSummaryBySession[sessionId]).toEqual({ visible: true, count: 1 })
    })
    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(false)

    act(() => useActivityPanelStore.getState().open(sessionId))
    expect(await screen.findByTestId('session-activity-sheet')).toBeInTheDocument()
    act(() => useActivityPanelStore.getState().close())
  })

  it('keeps new activity collapsed until opened and seals unfinished tasks when the turn becomes idle', async () => {
    const sessionId = 'activity-auto-open-session'
    const fetchSessionTasks = vi.fn().mockResolvedValue(undefined)

    useCLITaskStore.setState({ fetchSessionTasks })
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Auto Open Activity Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Auto Open Activity Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [],
          chatState: 'thinking',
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
          backgroundAgentTasks: {},
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })

    await act(async () => { render(<ActiveSession />) })

    expect(screen.queryByTestId('session-activity-panel')).not.toBeInTheDocument()
    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(false)

    act(() => {
      useCLITaskStore.setState({
        sessionId,
        tasks: [{
          id: 'task-1',
          subject: 'Draft implementation plan',
          description: 'Create the first activity row',
          status: 'in_progress',
          blocks: [],
          blockedBy: [],
          taskListId: sessionId,
        }],
        completedAndDismissed: false,
      })
    })

    // #1639: the activity badge may update without reopening the conversation overlay.
    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(false)
    expect(screen.queryByTestId('session-activity-panel')).not.toBeInTheDocument()

    act(() => useActivityPanelStore.getState().open(sessionId))
    expect(screen.getByTestId('session-activity-panel')).toHaveAttribute('data-placement', 'rail')
    expect(screen.getByText('Draft implementation plan')).toBeInTheDocument()
    expect(within(screen.getByTestId('session-activity-panel')).getByLabelText('Task in progress')).toBeInTheDocument()

    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...state.sessions[sessionId]!,
            chatState: 'idle',
          },
        },
      }))
    })

    expect(within(screen.getByTestId('session-activity-panel')).getByLabelText('Stopped')).toBeInTheDocument()
    expect(within(screen.getByTestId('session-activity-panel')).queryByLabelText('Task in progress')).not.toBeInTheDocument()
    expect(screen.queryByText(/session active|会话活跃中/)).not.toBeInTheDocument()

    act(() => {
      useActivityPanelStore.getState().close(sessionId)
      useCLITaskStore.setState({ tasks: [] })
    })
    act(() => {
      useChatStore.setState((state) => ({
        sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId]!, chatState: 'thinking' } },
      }))
      useCLITaskStore.setState({ tasks: [{
        id: 'task-2', subject: 'Next turn task', description: '', status: 'in_progress',
        blocks: [], blockedBy: [], taskListId: sessionId,
      }] })
    })
    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(false)
    expect(screen.queryByTestId('session-activity-panel')).not.toBeInTheDocument()
  })

  it('renders completed historical TodoWrite activity in the rail', async () => {
    const sessionId = 'activity-todowrite-history-session'

    useActivityPanelStore.getState().open(sessionId)
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'TodoWrite History Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'TodoWrite History Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{
            id: 'todo-1',
            type: 'tool_use',
            toolName: 'TodoWrite',
            toolUseId: 'todo-1',
            input: {
              todos: [
                { content: 'Review historical implementation', status: 'completed' },
              ],
            },
            timestamp: 1,
          }],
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
          backgroundAgentTasks: {},
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })

    await act(async () => { render(<ActiveSession />) })

    const panel = screen.getByTestId('session-activity-panel')
    expect(panel).toHaveAttribute('data-placement', 'rail')
    expect(within(panel).getByText('Review historical implementation')).toBeInTheDocument()
  })

  it('isolates Agent Teams tasks before the first workbench snapshot while preserving lead activity', async () => {
    const sessionId = 'team-task-ownership-session'
    vi.useFakeTimers()

    useActivityPanelStore.getState().open(sessionId)
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Team Task Ownership',
        createdAt: '2026-08-10T00:00:00.000Z',
        modifiedAt: '2026-08-10T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Team Task Ownership', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: { [sessionId]: createDefaultSessionState() },
    })
    const handleServerMessage = useChatStore.getState().handleServerMessage
    handleServerMessage(sessionId, {
      type: 'team_created',
      teamName: 'test-team',
    })
    expect(useTeamStore.getState().teamNameBySession[sessionId]).toBe('test-team')
    expect(useTeamStore.getState().workbenchesBySession[sessionId]).toBeUndefined()
    handleServerMessage(sessionId, {
      type: 'tool_use_complete',
      toolName: 'TaskCreate',
      toolUseId: 'team-task-create',
      input: { subject: 'Review shared auth task' },
    })
    handleServerMessage(sessionId, {
      type: 'tool_use_complete',
      toolName: 'TodoWrite',
      toolUseId: 'lead-personal-todo',
      input: {
        todos: [{ content: 'Summarize team delivery', status: 'in_progress' }],
      },
    })
    useCLITaskStore.setState({
      sessionId,
      tasks: [{
        id: '1',
        subject: 'Finish the lead release checklist',
        description: 'Created before the team task list existed',
        status: 'in_progress',
        blocks: [],
        blockedBy: [],
        taskListId: sessionId,
      }],
      fetchSessionTasks: vi.fn().mockResolvedValue(undefined),
    })

    await act(async () => {
      render(<ActiveSession />)
      await Promise.resolve()
    })

    const panel = screen.getByTestId('session-activity-panel')
    expect(within(panel).getByText('Finish the lead release checklist')).toBeInTheDocument()
    expect(within(panel).getByText('Summarize team delivery')).toBeInTheDocument()
    expect(within(panel).queryByText('Review shared auth task')).not.toBeInTheDocument()
    vi.clearAllTimers()
  })

  it('ignores unrelated active team rows when deciding Activity visibility', async () => {
    const sessionId = 'activity-unrelated-team-session'

    useActivityPanelStore.getState().open(sessionId)
    useTeamStore.setState({
      teams: [],
      activeTeam: {
        name: 'other-team',
        leadAgentId: 'team-lead@other-team',
        leadSessionId: 'other-session',
        members: [
          {
            agentId: 'security-reviewer@other-team',
            role: 'security-reviewer',
            status: 'running',
            currentTask: 'Auditing another session',
          },
        ],
      },
      memberColors: new Map(),
      error: null,
    })
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Unrelated Team Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Unrelated Team Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'msg-1', type: 'assistant_text', content: 'hello', timestamp: 1 }],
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
          backgroundAgentTasks: {},
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })

    render(<ActiveSession />)

    expect(screen.queryByText('security-reviewer')).not.toBeInTheDocument()
    expect(screen.queryByTestId('session-activity-panel')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(false)
    }, { timeout: 4000 })
  })

  it('opens a SubAgent detail tab from the activity panel', () => {
    const sessionId = 'activity-subagent-open-session'

    useActivityPanelStore.getState().open(sessionId)
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'SubAgent Activity Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'SubAgent Activity Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [
            {
              id: 'agent-tool-1',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: 'agent-tool-1',
              input: { description: 'Review workspace seams' },
              timestamp: 1,
            },
            {
              id: 'agent-result-1',
              type: 'tool_result',
              toolUseId: 'agent-tool-1',
              content: 'Done',
              isError: false,
              timestamp: 2,
            },
          ],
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
          backgroundAgentTasks: {},
          agentTaskNotifications: {
            'agent-task-1': {
              taskId: 'agent-task-1',
              toolUseId: 'agent-tool-1',
              status: 'completed',
              summary: 'Review workspace seams',
              timestamp: '2026-07-03T00:00:00.000Z',
            },
          },
          elapsedTimer: null,
        },
      },
    })

    render(<ActiveSession />)

    fireEvent.click(screen.getByRole('button', { name: /Open run Review workspace seams.*Completed/ }))

    const tab = useTabStore.getState().tabs.find((candidate) => candidate.sessionId === '__subagent__activity-subagent-open-session__agent-tool-1')
    expect(tab).toMatchObject({
      sessionId: '__subagent__activity-subagent-open-session__agent-tool-1',
      title: 'Review workspace seams',
      type: 'subagent',
      status: 'idle',
      sourceSessionId: sessionId,
      subagentToolUseId: 'agent-tool-1',
      subagentTaskId: 'agent-task-1',
    })
    expect(useTabStore.getState().activeTabId).toBe('__subagent__activity-subagent-open-session__agent-tool-1')
    expect(useActivityPanelStore.getState().openSessionId).toBe(
      '__subagent__activity-subagent-open-session__agent-tool-1',
    )
  })

  it('opens the full team workbench directly from the header strip', () => {
    const sessionId = 'team-activity-panel-session'

    useActivityPanelStore.getState().open(sessionId)
    useTeamStore.setState({
      teams: [],
      activeTeam: {
        name: 'test-team',
        leadAgentId: 'team-lead@test-team',
        leadSessionId: sessionId,
        members: [
          {
            agentId: 'team-lead@test-team',
            role: 'team-lead',
            status: 'running',
          },
          {
            agentId: 'security-reviewer@test-team',
            role: 'security-reviewer',
            status: 'running',
            currentTask: 'Auditing auth flow',
          },
        ],
      },
      memberColors: new Map(),
      error: null,
      workbenchesBySession: {
        [sessionId]: {
          teamName: 'test-team',
          loading: false,
          error: null,
          snapshots: [{
            version: 'v1',
            generatedAt: '2026-08-08T00:00:00.000Z',
            team: {
              name: 'test-team',
              leadAgentId: 'team-lead@test-team',
              leadSessionId: sessionId,
              members: [
                { agentId: 'team-lead@test-team', role: 'team-lead', status: 'running' },
                {
                  agentId: 'security-reviewer@test-team',
                  role: 'security-reviewer',
                  status: 'running',
                  currentTask: 'Auditing auth flow',
                },
              ],
            },
            tasks: [],
            messages: [],
          }],
        },
      },
    })
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Team Activity Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Team Activity Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'msg-1', type: 'assistant_text', content: 'hello', timestamp: 1 }],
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
          backgroundAgentTasks: {},
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })

    render(<ActiveSession />)

    // Discovering a team must not seize the right-hand slot or compact the
    // transcript; the header strip is the whole of its main-session footprint.
    const strip = screen.getByTestId('agent-teams-strip')
    expect(screen.queryByTestId('agent-teams-workbench-panel')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-list')).toHaveAttribute('data-compact', 'false')

    act(() => {
      fireEvent.click(strip)
    })

    const teamTabId = `__team__${sessionId}`
    expect(useTabStore.getState().activeTabId).toBe(teamTabId)
    expect(useTabStore.getState().tabs.find((tab) => tab.sessionId === teamTabId)).toMatchObject({
      type: 'team',
      teamLeadSessionId: sessionId,
      title: 'test-team',
    })
    expect(screen.queryByTestId('agent-teams-workbench-panel')).not.toBeInTheDocument()
    expect(useTeamStore.getState().workbenchesBySession[sessionId]?.snapshots).toHaveLength(1)
  })

  it('shows an interrupted team as interrupted in the header strip, though its tasks read as running', async () => {
    const sessionId = 'team-interrupted-strip-session'
    useTeamStore.setState({
      workbenchesBySession: {
        [sessionId]: {
          teamName: 'cut-team', loading: false, error: null,
          snapshots: [{
            version: 'v1', generatedAt: '2026-10-27T00:00:00.000Z',
            team: {
              name: 'cut-team', leadAgentId: 'team-lead@cut-team', leadSessionId: sessionId,
              members: [
                { agentId: 'team-lead@cut-team', role: 'team-lead', status: 'idle' },
                { agentId: 'lister@cut-team', name: 'lister', role: 'lister', status: 'idle' },
              ],
            },
            tasks: [{ id: '1', subject: 'List files', description: '', status: 'pending', owner: 'lister', blocks: [], blockedBy: [], taskListId: 'cut-team' }],
            messages: [],
          }],
        },
      },
    })
    useSessionStore.setState({
      sessions: [{ id: sessionId, title: 'Interrupted Team Session', createdAt: '2026-10-27T00:00:00.000Z', modifiedAt: '2026-10-27T00:00:00.000Z', messageCount: 1, projectPath: '/workspace/project', workDir: '/workspace/project', workDirExists: true }],
      activeSessionId: sessionId, isLoading: false, error: null,
    })
    useTabStore.setState({ tabs: [{ sessionId, title: 'Interrupted Team Session', type: 'session', status: 'idle' }], activeTabId: sessionId })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'msg-1', type: 'assistant_text', content: 'hello', timestamp: 1 }],
          chatState: 'idle', connectionState: 'connected', streamingText: '', streamingToolInput: '',
          activeToolUseId: null, activeToolName: null, activeThinkingId: null, pendingPermission: null, pendingComputerUsePermission: null,
          tokenUsage: { input_tokens: 0, output_tokens: 0 }, streamingResponseChars: 0, elapsedSeconds: 0, statusVerb: '',
          slashCommands: [], backgroundAgentTasks: {}, agentTaskNotifications: {}, elapsedTimer: null,
        },
      },
    })
    try {
      await act(async () => { render(<ActiveSession />) })
      expect(screen.getByTestId('agent-teams-strip')).toHaveTextContent('Parallel execution')

      act(() => {
        useTeamPlanStore.setState({ bySession: { [sessionId]: {
          plan: { teamName: 'cut-team', state: 'interrupted' } as TeamPlanRecord,
          loading: false, busy: false, error: null, conflict: false,
        } } })
      })
      const strip = screen.getByTestId('agent-teams-strip')
      expect(strip).toHaveTextContent('Interrupted')
      expect(strip).not.toHaveTextContent('Parallel execution')
    } finally {
      act(() => useTeamPlanStore.setState({ bySession: {} }))
    }
  })

  it('updates the Team workbench without leaking its DAG, roster, or transcript spawns into main Activity', async () => {
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })
    const sessionId = 'team-activity-runtime-state-session'
    const teamName = 'runtime-state-team'
    const taskDefinitions = [
      { id: 'A', subject: 'Map routes' },
      { id: 'B', subject: 'Review security' },
      { id: 'C', subject: 'Verify integration' },
      { id: 'D', subject: 'Write report' },
    ]
    const snapshot = (
      version: string,
      statuses: Record<string, 'pending' | 'in_progress' | 'completed'>,
    ): TeamWorkbenchSnapshot => ({
      version,
      generatedAt: `2026-08-10T00:00:0${version === 'v1' ? '1' : '2'}.000Z`,
      team: {
        name: teamName,
        leadAgentId: `team-lead@${teamName}`,
        leadSessionId: sessionId,
        createdAt: '2026-08-10T00:00:00.000Z',
        members: [
          { agentId: `team-lead@${teamName}`, role: 'team-lead', status: 'running' },
          { agentId: `route-mapper@${teamName}`, role: 'route-mapper', status: 'running' },
          { agentId: `security-reviewer@${teamName}`, role: 'security-reviewer', status: 'running' },
          { agentId: `integration-tester@${teamName}`, role: 'integration-tester', status: 'running' },
        ],
      },
      tasks: taskDefinitions.map(({ id, subject }) => ({
        id,
        subject,
        description: subject,
        status: statuses[id] ?? 'pending',
        blocks: [],
        blockedBy: [],
        taskListId: teamName,
      })),
      messages: version === 'v2'
        ? [{
            id: 'route-mapper-to-security-reviewer',
            from: 'route-mapper',
            to: 'security-reviewer',
            recipients: ['security-reviewer'],
            kind: 'direct',
            text: '**Routes mapped.** Review the auth boundary.',
            timestamp: '2026-08-10T00:00:02.000Z',
          }]
        : [],
    })
    const initialSnapshot = snapshot('v1', {
      A: 'pending',
      B: 'pending',
      C: 'pending',
      D: 'completed',
    })
    const completedSnapshot = snapshot('v2', {
      A: 'completed',
      B: 'completed',
      C: 'completed',
      D: 'completed',
    })

    teamApiMocks.getWorkbenchForSession.mockResolvedValue({
      sessionId,
      teamName,
      source: 'live',
      snapshots: [initialSnapshot],
    })
    teamApiMocks.getTeam.mockResolvedValue(completedSnapshot.team)
    teamApiMocks.getWorkbench.mockResolvedValue(completedSnapshot)
    useActivityPanelStore.getState().open(sessionId)
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Runtime State Team',
        createdAt: '2026-08-10T00:00:00.000Z',
        modifiedAt: '2026-08-10T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Runtime State Team', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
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
          backgroundAgentTasks: {},
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })

    useChatStore.getState().handleServerMessage(sessionId, {
      type: 'team_created',
      teamName,
    })
    useChatStore.getState().sendMessage(sessionId, 'Coordinate the four-task team')
    for (const { id, subject } of taskDefinitions) {
      useChatStore.getState().handleServerMessage(sessionId, {
        type: 'tool_use_complete',
        toolName: 'TaskCreate',
        toolUseId: `create-${id}`,
        input: { subject },
      })
      useChatStore.getState().handleServerMessage(sessionId, {
        type: 'tool_result',
        toolUseId: `create-${id}`,
        content: `Task #${id} created successfully: ${subject}`,
        isError: false,
      })
    }
    for (const id of ['A', 'B', 'C']) {
      useChatStore.getState().handleServerMessage(sessionId, {
        type: 'tool_use_complete',
        toolName: 'TaskUpdate',
        toolUseId: `failed-update-${id}`,
        input: { taskId: id, status: 'completed' },
      })
      useChatStore.getState().handleServerMessage(sessionId, {
        type: 'tool_result',
        toolUseId: `failed-update-${id}`,
        content: 'Task not found',
        isError: false,
      })
    }
    useChatStore.getState().handleServerMessage(sessionId, {
      type: 'tool_use_complete',
      toolName: 'TaskUpdate',
      toolUseId: 'completed-update-D',
      input: { taskId: 'D', status: 'completed' },
    })
    useChatStore.getState().handleServerMessage(sessionId, {
      type: 'tool_result',
      toolUseId: 'completed-update-D',
      content: 'Updated task #D status',
      isError: false,
    })
    useChatStore.getState().handleServerMessage(sessionId, {
      type: 'tool_use_complete',
      toolName: 'Agent',
      toolUseId: 'spawn-late-reviewer',
      input: {
        team_name: teamName,
        name: 'late-reviewer',
        description: 'Review the shared Team DAG',
      },
    })
    useChatStore.getState().handleServerMessage(sessionId, {
      type: 'tool_result',
      toolUseId: 'spawn-late-reviewer',
      content: 'Agent launched successfully',
      isError: false,
    })
    useChatStore.getState().handleServerMessage(sessionId, {
      type: 'message_complete',
      usage: { input_tokens: 1, output_tokens: 1 },
    })

    render(<ActiveSession />)

    await waitFor(() => {
      expect(within(screen.getByTestId('agent-teams-strip')).getByText(/1\/4/)).toBeInTheDocument()
    })
    // Opening a stale Activity preference must not give Team-only state a
    // panel. The shared DAG, roster, and member launch all belong to the Team
    // tab/workbench, not to the main agent's run.
    expect(screen.queryByTestId('session-activity-panel')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(false)
    }, { timeout: 4000 })
    expect(useChatStore.getState().sessions[sessionId]?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'tool_use', toolUseId: 'spawn-late-reviewer' }),
    ]))

    act(() => {
      useChatStore.getState().handleServerMessage(sessionId, {
        type: 'team_workbench_updated',
        teamName,
      })
    })

    await waitFor(() => {
      expect(within(screen.getByTestId('agent-teams-strip')).getByText(/4\/4/)).toBeInTheDocument()
    })
    expect(screen.queryByTestId('session-activity-panel')).not.toBeInTheDocument()
    const timeline = useTeamStore.getState().workbenchesBySession[sessionId]
    expect(timeline?.snapshots.map(current => current.version)).toEqual(['v1', 'v2'])
    expect(timeline?.snapshots.at(-1)?.messages).toEqual([
      expect.objectContaining({ id: 'route-mapper-to-security-reviewer' }),
    ])

    act(() => {
      useChatStore.getState().handleServerMessage(sessionId, {
        type: 'tool_use_complete',
        toolName: 'Agent',
        toolUseId: 'direct-main-subagent',
        input: { description: 'Inspect a main-session seam' },
      })
    })

    // Filtering is ownership-based, not a blanket Activity shutdown: a
    // direct SubAgent spawned by the main session still appears when Activity is opened.
    act(() => useActivityPanelStore.getState().open(sessionId))
    const panel = await screen.findByTestId('session-activity-panel')
    expect(within(panel).getByText('Inspect a main-session seam')).toBeInTheDocument()
  })

  it('clears the last visible background task by closing Activity while preserving later runs', async () => {
    const sessionId = 'activity-background-clear-session'
    const otherSessionId = 'activity-background-other-session'

    useActivityPanelStore.getState().open(sessionId)
    useSessionStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'Background Clear Session',
          createdAt: '2026-05-07T00:00:00.000Z',
          modifiedAt: '2026-05-07T00:00:00.000Z',
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
        {
          id: otherSessionId,
          title: 'Other Session',
          createdAt: '2026-05-07T00:00:00.000Z',
          modifiedAt: '2026-05-07T00:00:00.000Z',
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
      ],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [
        { sessionId, title: 'Background Clear Session', type: 'session', status: 'idle' },
        { sessionId: otherSessionId, title: 'Other Session', type: 'session', status: 'idle' },
      ],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'msg-1', type: 'assistant_text', content: 'hello', timestamp: 1 }],
          backgroundAgentTasks: {
            'bash-task-1': {
              taskId: 'bash-task-1',
              toolUseId: 'bash-tool-1',
              status: 'completed',
              taskType: 'local_bash',
              description: 'Finished smoke run',
              startedAt: 1000,
              updatedAt: 2000,
            },
          },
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
        [otherSessionId]: {
          messages: [{ id: 'msg-2', type: 'assistant_text', content: 'other', timestamp: 2 }],
          backgroundAgentTasks: {},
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

    await act(async () => { render(<ActiveSession />) })

    expect(screen.getByText('Finished smoke run')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /clear finished/i }))

    expect(screen.queryByText('Finished smoke run')).not.toBeInTheDocument()
    // The panel close is debounced so transient empty states cannot hide it.
    await waitFor(() => {
      expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(false)
    }, { timeout: 4000 })
    expect(screen.queryByTestId('session-activity-panel')).not.toBeInTheDocument()

    act(() => {
      useTabStore.getState().setActiveTab(otherSessionId)
    })
    await act(async () => {
      useTabStore.getState().setActiveTab(sessionId)
    })

    expect(screen.queryByText('Finished smoke run')).not.toBeInTheDocument()

    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...state.sessions[sessionId]!,
            backgroundAgentTasks: {
              'bash-task-1': {
                taskId: 'bash-task-1',
                toolUseId: 'bash-tool-2',
                status: 'completed',
                taskType: 'local_bash',
                description: 'Finished smoke rerun',
                startedAt: 3000,
                updatedAt: 4000,
              },
            },
          },
        },
      }))
    })

    expect(screen.queryByText('Finished smoke rerun')).not.toBeInTheDocument()

    act(() => {
      useActivityPanelStore.getState().open(sessionId)
    })

    expect(screen.getByText('Finished smoke rerun')).toBeInTheDocument()
  })

  it('keeps the session header active while a background task is still running after the turn completes', async () => {
    const sessionId = 'background-shell-running-session'

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Background Shell Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: new Date().toISOString(),
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Background Shell Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'msg-1', type: 'assistant_text', content: 'task started', timestamp: 1 }],
          backgroundAgentTasks: {
            'bash-task-1': {
              taskId: 'bash-task-1',
              toolUseId: 'bash-tool-1',
              status: 'running',
              taskType: 'local_bash',
              description: 'Run page integration checks',
              startedAt: 1,
              updatedAt: 2,
            },
          },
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

    await act(async () => { render(<ActiveSession />) })

    expect(screen.getByText(/session active|会话活跃中/)).toBeInTheDocument()
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-variant', 'default')
  })

  it('refreshes CLI tasks repeatedly while a turn is active', async () => {
    vi.useFakeTimers()

    const sessionId = 'polling-session'
    const originalCliTaskState = useCLITaskStore.getState()
    const fetchSessionTasks = vi.fn().mockResolvedValue(undefined)

    useCLITaskStore.setState({
      sessionId,
      tasks: [],
      fetchSessionTasks,
    })

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Polling Session',
        createdAt: '2026-04-10T00:00:00.000Z',
        modifiedAt: '2026-04-10T00:00:00.000Z',
        messageCount: 1,
        projectPath: '',
        workDir: null,
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Polling Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [],
          chatState: 'thinking',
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

    const { unmount } = render(<ActiveSession />)

    expect(fetchSessionTasks).toHaveBeenCalledWith(sessionId)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2200)
    })

    expect(
      fetchSessionTasks.mock.calls.filter(([currentSessionId]) => currentSessionId === sessionId),
    ).toHaveLength(4)

    unmount()
    useCLITaskStore.setState(originalCliTaskState)
  })

  it('renders the workspace panel to the right of chat and supports resizing', async () => {
    const sessionId = 'workspace-session'

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Workspace Session',
        createdAt: '2026-04-10T00:00:00.000Z',
        modifiedAt: '2026-04-10T00:00:00.000Z',
        messageCount: 1,
        projectPath: '',
        workDir: '/tmp/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Workspace Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'msg-1', type: 'assistant_text', content: 'hello', timestamp: 1 }],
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
    useWorkspaceStore.getState().openTarget(sessionId, { kind: 'file', path: 'src/a.ts' })

    await act(async () => { render(<ActiveSession />) })

    const contentRow = screen.getByTestId('active-session-content-row')
    const chatColumn = screen.getByTestId('active-session-chat-column')
    const resizeHandle = screen.getByTestId('workspace-resize-handle')

    const workbenchPanel = screen.getByTestId('workbench-panel')
    // A bare 70% cap ignored the chat column's 400px floor plus the 1px
    // handle: at 1160px of row a persisted 860px panel was clamped to 812px and
    // ran 53px past the window edge. Both bounds now deduct that 401px.
    expect(workbenchPanel.style.maxWidth).toBe('')
    expect(workbenchPanel).toHaveClass('max-w-[min(70%,calc(100%_-_401px))]')
    expect(workbenchPanel).toHaveClass('min-w-[min(420px,54%,calc(100%_-_401px))]')
    expect(resizeHandle).toHaveClass('w-px')
    expect(chatColumn).toHaveClass('min-w-[400px]')

    expect(within(contentRow).getByTestId('message-list')).toBeInTheDocument()
    expect(within(contentRow).getByTestId('message-list')).toHaveAttribute('data-compact', 'true')
    // The unified surface renders a tab strip even for a single tab, and the
    // four-entry launcher when the workspace is empty.
    expect(within(workbenchPanel).getByTestId('workspace-surface-side')).toBeInTheDocument()
    expect(within(workbenchPanel).getByTestId('workspace-tab-strip-side')).toBeInTheDocument()
    expect(within(chatColumn).getByTestId('chat-input')).toBeInTheDocument()
    expect(within(chatColumn).getByTestId('chat-input')).toHaveAttribute('data-compact', 'true')
    expect(chatColumn).toHaveClass('flex-1')
    expect(chatColumn).not.toHaveClass('shrink-0')
    expect(chatColumn).not.toHaveClass('border-r')
    expect(workbenchPanel).not.toHaveClass('border-l')
    expect(resizeHandle).toHaveClass('w-px', 'bg-[var(--color-border)]')
    expect(resizeHandle.firstElementChild).toHaveClass('-inset-x-1')
    expect(contentRow.children[0]).toBe(chatColumn)
    expect(contentRow.children[1]).toBe(resizeHandle)
    expect(contentRow.children[2]).toBe(workbenchPanel)

    act(() => {
      fireEvent.keyDown(resizeHandle, { key: 'ArrowLeft' })
    })

    expect(useWorkspaceStore.getState().sideWidth).toBe(WORKSPACE_SIDE_DEFAULT_WIDTH + 32)

    vi.spyOn(workbenchPanel, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      width: 558,
      height: 720,
      top: 0,
      right: 558,
      bottom: 720,
      left: 0,
      toJSON: () => ({}),
    })

    act(() => {
      const pointerDown = createEvent.pointerDown(resizeHandle)
      Object.defineProperty(pointerDown, 'button', { value: 0 })
      Object.defineProperty(pointerDown, 'clientX', { value: 100 })
      fireEvent(resizeHandle, pointerDown)
    })

    act(() => {
      const pointerMove = new Event('pointermove')
      Object.defineProperty(pointerMove, 'clientX', { value: 132 })
      window.dispatchEvent(pointerMove)
      window.dispatchEvent(new Event('pointerup'))
    })

    expect(useWorkspaceStore.getState().sideWidth).toBe(526)
  })

  it('does not render the workspace panel when closed', async () => {
    const regularSessionId = 'regular-session'

    useSessionStore.setState({
      sessions: [{
        id: regularSessionId,
        title: 'Regular Session',
        createdAt: '2026-04-10T00:00:00.000Z',
        modifiedAt: '2026-04-10T00:00:00.000Z',
        messageCount: 0,
        projectPath: '',
        workDir: '/tmp/project',
        workDirExists: true,
      }],
      activeSessionId: regularSessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId: regularSessionId, title: 'Regular Session', type: 'session', status: 'idle' }],
      activeTabId: regularSessionId,
    })
    useChatStore.setState({
      sessions: {
        [regularSessionId]: {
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

    await act(async () => { render(<ActiveSession />) })
    expect(screen.queryByTestId('workspace-surface-side')).not.toBeInTheDocument()
  })

  it('keeps chat as the primary surface on mobile by hiding workspace and terminal panels', async () => {
    const sessionId = 'mobile-session'
    viewportMocks.isMobile = true

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Mobile Session',
        createdAt: '2026-04-10T00:00:00.000Z',
        modifiedAt: '2026-04-10T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/tmp/project-root',
        workDir: '/tmp/project-root',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Mobile Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'msg-1', type: 'assistant_text', content: 'hello', timestamp: 1 }],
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
    useWorkspaceStore.getState().openTarget(sessionId, { kind: 'file', path: 'src/a.ts' })
    useWorkspaceStore.getState().toggleBottomPanel(
      sessionId,
      useSessionStore.getState().sessions.find((entry) => entry.id === sessionId)?.workDir ?? '',
    )

    await act(async () => { render(<ActiveSession />) })

    expect(screen.getByTestId('active-session-chat-column')).toHaveClass('min-w-0')
    expect(screen.getByTestId('message-list')).toHaveAttribute('data-compact', 'false')
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-compact', 'false')
    expect(screen.queryByRole('heading', { name: 'Mobile Session' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('workspace-surface-side')).not.toBeInTheDocument()
    expect(screen.queryByTestId('workspace-resize-handle')).not.toBeInTheDocument()
    expect(screen.queryByTestId('session-terminal-panel')).not.toBeInTheDocument()
    expect(screen.queryByTestId('terminal-resize-handle')).not.toBeInTheDocument()
  })

  it('renders a bottom terminal panel in the current session cwd and can promote it to a tab', async () => {
    const sessionId = 'terminal-session'

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Terminal Session',
        createdAt: '2026-04-10T00:00:00.000Z',
        modifiedAt: '2026-04-10T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/tmp/project-root',
        workDir: '/tmp/project-root/packages/app',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Terminal Session', status: 'idle' } as ReturnType<typeof useTabStore.getState>['tabs'][number]],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'msg-1', type: 'assistant_text', content: 'hello', timestamp: 1 }],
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
    useWorkspaceStore.getState().toggleBottomPanel(
      sessionId,
      useSessionStore.getState().sessions.find((entry) => entry.id === sessionId)?.workDir ?? '',
    )

    render(<ActiveSession />)

    const panel = screen.getByTestId('session-terminal-panel')
    const resizeHandle = screen.getByTestId('terminal-resize-handle')
    const host = screen.getByTestId(`workspace-terminal-host-1`)

    expect(panel).toHaveStyle({ height: `${WORKSPACE_BOTTOM_DEFAULT_HEIGHT}px` })
    expect(host).toHaveAttribute('data-cwd', '/tmp/project-root/packages/app')
    expect(host).toHaveAttribute('data-active', 'true')
    expect(host).toHaveAttribute('data-preserve-on-unmount', 'true')
    expect(resizeHandle).toHaveAttribute('aria-valuemin', `${WORKSPACE_BOTTOM_MIN_HEIGHT}`)
    expect(resizeHandle).toHaveAttribute('aria-valuemax', `${WORKSPACE_BOTTOM_MAX_HEIGHT}`)
    // The hit target overlays the existing panel border instead of adding a
    // second visible line and a spacer above the terminal tabs.
    expect(panel).toHaveClass('relative', 'border-t')
    expect(resizeHandle).toHaveClass('absolute', 'bg-transparent')
    expect(resizeHandle.firstElementChild).toHaveClass('bg-transparent')

    act(() => {
      fireEvent.keyDown(resizeHandle, { key: 'ArrowUp' })
    })
    expect(useWorkspaceStore.getState().bottomHeight).toBe(WORKSPACE_BOTTOM_DEFAULT_HEIGHT + 24)

    await act(async () => {
      const pointerDown = createEvent.pointerDown(resizeHandle)
      Object.defineProperty(pointerDown, 'button', { value: 0 })
      Object.defineProperty(pointerDown, 'clientY', { value: 300 })
      fireEvent(resizeHandle, pointerDown)
    })

    await act(async () => {
      const pointerMove = new Event('pointermove')
      Object.defineProperty(pointerMove, 'clientY', { value: 260 })
      window.dispatchEvent(pointerMove)
      window.dispatchEvent(new Event('pointerup'))
    })
    expect(useWorkspaceStore.getState().bottomHeight).toBe(WORKSPACE_BOTTOM_DEFAULT_HEIGHT + 64)

    act(() => {
      fireEvent.keyDown(resizeHandle, { key: 'End' })
    })
    expect(useWorkspaceStore.getState().bottomHeight).toBe(WORKSPACE_BOTTOM_MAX_HEIGHT)

    act(() => {
      fireEvent.keyDown(resizeHandle, { key: 'Home' })
    })
    expect(useWorkspaceStore.getState().bottomHeight).toBe(WORKSPACE_BOTTOM_MIN_HEIGHT)

    act(() => {
      fireEvent.doubleClick(resizeHandle)
    })
    expect(useWorkspaceStore.getState().bottomHeight).toBe(WORKSPACE_BOTTOM_DEFAULT_HEIGHT)

    // Moving the terminal to the side dock keeps the same PTY and creates no
    // global app tab — the old "Open in Tab" promotion is gone on purpose.
    const terminalTabId = useWorkspaceStore.getState().getTabs(sessionId, 'bottom')[0]!.id
    const runtimeId = (useWorkspaceStore.getState().getTab(sessionId, terminalTabId) as {
      runtimeId: string
    }).runtimeId

    act(() => {
      useWorkspaceStore.getState().moveTabToDock(sessionId, terminalTabId, 'side')
    })

    expect(useWorkspaceStore.getState().getTabs(sessionId, 'side')).toHaveLength(1)
    expect((useWorkspaceStore.getState().getTab(sessionId, terminalTabId) as {
      runtimeId: string
    }).runtimeId).toBe(runtimeId)
    expect(useTabStore.getState().tabs.some((tab) => tab.type === 'terminal')).toBe(false)
  })

  it('keeps the docked terminal usable on a new empty session', async () => {
    const sessionId = 'empty-terminal-session'

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Empty Terminal Session',
        createdAt: '2026-04-10T00:00:00.000Z',
        modifiedAt: '2026-04-10T00:00:00.000Z',
        messageCount: 0,
        projectPath: '/tmp/project-root',
        workDir: '/tmp/project-root',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Empty Terminal Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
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
    useWorkspaceStore.getState().toggleBottomPanel(
      sessionId,
      useSessionStore.getState().sessions.find((entry) => entry.id === sessionId)?.workDir ?? '',
    )

    await act(async () => { render(<ActiveSession />) })

    expect(screen.getByTestId('active-session-chat-column')).toHaveClass('min-h-0')
    expect(screen.getByTestId('empty-session-hero')).toHaveClass('min-h-0')
    expect(screen.getByTestId('empty-session-hero')).toHaveClass('pb-6')
    expect(screen.getByTestId('empty-session-hero')).not.toHaveClass('pb-32')
    expect(screen.getByTestId('session-terminal-panel')).toHaveStyle({ height: '420px' })
    expect(screen.getByTestId('terminal-resize-handle')).toHaveAttribute('aria-valuemax', '760')
  })

  it('keeps the docked terminal mounted when the panel is hidden', async () => {
    const sessionId = 'terminal-hide-session'

    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Terminal Hide Session',
        createdAt: '2026-04-10T00:00:00.000Z',
        modifiedAt: '2026-04-10T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/tmp/project-root',
        workDir: '/tmp/project-root',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Terminal Hide Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'msg-1', type: 'assistant_text', content: 'hello', timestamp: 1 }],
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
    useWorkspaceStore.getState().toggleBottomPanel(
      sessionId,
      useSessionStore.getState().sessions.find((entry) => entry.id === sessionId)?.workDir ?? '',
    )

    await act(async () => { render(<ActiveSession />) })

    const runtimeIdBefore = screen
      .getByTestId('workspace-terminal-host-1')
      .getAttribute('data-runtime-id')
    expect(runtimeIdBefore).toBeTruthy()

    act(() => useWorkspaceStore.getState().toggleBottomPanel(sessionId, '/tmp/project'))

    expect(useWorkspaceStore.getState().getSession(sessionId).bottomOpen).toBe(false)
    // Hidden, not unmounted, and still the same PTY: re-opening must come back
    // to the same shell rather than starting a new one.
    expect(screen.getByTestId('session-terminal-panel')).toHaveClass('hidden')
    expect(screen.getByTestId('workspace-terminal-host-1')).toHaveAttribute('data-active', 'false')
    expect(screen.getByTestId('workspace-terminal-host-1'))
      .toHaveAttribute('data-runtime-id', runtimeIdBefore!)
  })
})

describe('ActiveSession header', () => {
  // 回归锚点：标题曾经是 text-[22px] 且不截断，长标题会折成两行再加一行元数据，
  // 连同 pt-6/pb-4 把聊天区顶掉约 120px。标题必须单行截断，元数据留在它下面那行。
  const longTitle = 'Create a todo_cccc-ccccbb directory, write a throwaway todo app with react + vite + tailwindcss, then start it'

  function mountSessionWithLongTitle(sessionId: string) {
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: longTitle,
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: new Date().toISOString(),
        messageCount: 2,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: longTitle, type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [
            { id: 'msg-1', type: 'user_text', content: 'hi', timestamp: 1 },
            { id: 'msg-2', type: 'assistant_text', content: 'hello', timestamp: 2 },
          ],
          chatState: 'idle',
          connectionState: 'connected',
          streamingText: '',
          streamingToolInput: '',
          activeToolUseId: null,
          activeToolName: null,
          activeThinkingId: null,
          pendingPermission: null,
          pendingComputerUsePermission: null,
          tokenUsage: { input_tokens: 12000, output_tokens: 3000 },
          streamingResponseChars: 0,
          elapsedSeconds: 0,
          statusVerb: '',
          slashCommands: [],
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })
  }

  it('offers the native agent after a local capability, then shows the confirmed account and model on resume', async () => {
    const id = 'native-main'
    mountSessionWithLongTitle(id)
    vi.stubGlobal('desktopHost', { ...getDesktopHost(), isDesktop: true })
    vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const chat = useChatStore.getState()
    useSessionStore.setState(state => ({ sessions: state.sessions.map(row => ({ ...row, messageCount: 0 })) }))
    useChatStore.setState({ sessions: { [id]: { ...chat.sessions[id]!, messages: [] } } })
    const savedProviders = useProviderStore.getState()
    const selection = { providerId: 'my-model-service', modelId: 'chat-v1' }
    useProviderStore.setState({ activeId: null, providers: [{
      id: selection.providerId, name: 'Local API', presetId: 'custom', apiKey: 'fake-key',
      apiFormat: 'openai_chat', baseUrl: 'http://127.0.0.1:1',
      models: { main: selection.modelId, haiku: '', opus: '', sonnet: '' },
    }] })
    try {
      await act(async () => { render(<ActiveSession />) })
      expect(screen.queryByTestId('open-native-agent')).toBeNull()
      act(() => chat.handleServerMessage(id, { type: 'native_agent_session', state: 'available' }))
      const open = screen.getByRole('button', { name: 'EchoFlow AgentMates built-in Agent' })
      expect(open).toBeDisabled()
      expect(open).toHaveAccessibleDescription(/Text only.*your own API key/)
      act(() => useSessionRuntimeStore.getState().setSelection(id, selection))
      act(() => chat.setRepositoryLaunchDraft(id, {
        workDir: '/workspace/other', branch: 'main', branchAutomatic: true, useWorktree: false,
      }))
      expect(screen.queryByTestId('open-native-agent')).toBeNull()
      expect(screen.getByRole('button', { name: 'CLI runtime' })).toBeEnabled()
      act(() => {
        chat.clearRepositoryLaunchDraft(id)
        chat.setSwitchingProject(id, true)
      })
      expect(screen.queryByTestId('open-native-agent')).toBeNull()
      expect(screen.getByTestId('empty-session-hero')).toBeInTheDocument()
      act(() => chat.setSwitchingProject(id, false))
      fireEvent.click(screen.getByRole('button', { name: 'EchoFlow AgentMates built-in Agent' }))
      expect(send).toHaveBeenCalledWith(id, { type: 'open_native_agent', ...selection })
      expect(screen.getByTestId('native-agent-session')).toHaveAttribute('data-state', 'pending')
      expect(screen.queryByRole('button', { name: 'CLI runtime' })).toBeNull()
      act(() => chat.handleServerMessage(id, { type: 'native_agent_session', state: 'failed', reason: 'provider' }))
      expect(screen.getByRole('alert')).toHaveTextContent(/API key/)
      act(() => chat.handleServerMessage(id, { type: 'native_agent_session', state: 'resume', ...selection }))
      fireEvent.click(screen.getByRole('button', { name: 'Resume built-in Agent' }))
      expect(send).toHaveBeenLastCalledWith(id, { type: 'open_native_agent' })
      const draft = { input: 'keep this local', attachments: [] }
      act(() => chat.setComposerDraft(id, draft))
      for (const [reason, alert] of [
        ['unavailable', 'The built-in Agent is unavailable. Reconnect and try again.'],
        ['startup', 'The built-in Agent failed to start. Try again.'],
      ] as const) {
        const before = send.mock.calls.length
        act(() => chat.handleServerMessage(id, { type: 'native_agent_session', state: 'failed', reason }))
        expect(screen.getByRole('alert')).toHaveTextContent(alert)
        expect(screen.getByTestId('native-agent-session')).toHaveTextContent('Local API · chat-v1')
        expect(screen.queryByRole('button', { name: 'CLI runtime' })).toBeNull()
        act(() => { expect(chat.sendMessage(id, draft.input)).toBe(false) })
        expect(useChatStore.getState().sessions[id]?.composerDraft).toEqual(draft)
        expect(send).toHaveBeenCalledTimes(before)
        fireEvent.click(screen.getByRole('button', { name: 'Resume built-in Agent' }))
        expect(send.mock.calls.slice(before)).toEqual([[id, { type: 'open_native_agent' }]])
      }
      act(() => chat.handleServerMessage(id, {
        type: 'native_agent_session', state: 'active', workDir: '/workspace/checkout', ...selection,
      }))
      expect(screen.getByTestId('native-agent-session')).toHaveTextContent('Local API · chat-v1')
      expect(useSessionStore.getState().sessions[0]?.workDir).toBe('/workspace/checkout')
      expect(screen.queryByTestId('open-native-agent')).toBeNull()
    } finally {
      act(() => {
        useSessionRuntimeStore.getState().clearSelection(id)
        useProviderStore.setState(savedProviders, true)
      })
    }
  })

  it.each(['retained', 'switching'])('retires the CLI menu of a %s session without sending its choice', async mode => {
    const sessionId = 'cli-a'
    mountSessionWithLongTitle(sessionId)
    const host = getDesktopHost()
    const getClaudeCode = vi.fn(async () => ({ defaultRuntimeId: 'bundled', hasInstalledRuntime: true }))
    vi.stubGlobal('desktopHost', { ...host, isDesktop: true, runtime: { ...host.runtime, getClaudeCode } })
    vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const change = vi.spyOn(useChatStore.getState(), 'setSessionCliRuntime')
    const view = render(<ActiveSession sessionId={sessionId} />)
    const trigger = screen.getByRole('button', { name: 'CLI runtime' })
    fireEvent.keyDown(trigger, { key: 'Enter' })
    const list = screen.getByRole('listbox', { name: 'CLI runtime' })
    const option = await screen.findByRole('option', { name: 'External Agent on this computer' })
    await waitFor(() => expect(list).toHaveFocus())
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(list).toHaveAttribute('aria-activedescendant', option.id)

    if (mode === 'retained') {
      act(() => useTabStore.getState().setActiveTab(null))
      view.rerender(<ActiveSession sessionId={sessionId} active={false} />)
      fireEvent.click(option)
    } else {
      await act(async () => {
        useTabStore.getState().openTab('cli-b', 'B', 'session')
        fireEvent.keyDown(list, { key: 'Enter' })
        view.rerender(<ActiveSession sessionId="cli-b" />)
      })
    }
    expect(change).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: 'set_cli_runtime' }))
    expect(useSessionCliRuntimeStore.getState().requestedBySessionId).toEqual({})
    expect(list).not.toBeInTheDocument()
    expect(trigger).not.toHaveFocus()
  })

  it.each(['hidden', 'return', 'revision', 'run', 'before commit'])('retires the open Antigravity choice on %s', async mode => {
    const id = 'acp-session'
    mountSessionWithLongTitle(id)
    vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const change = vi.spyOn(useChatStore.getState(), 'setAntigravityConfig')
    const publish = (runId: string, revision: string, seq: number) => useChatStore.getState().handleServerMessage(id, {
      type: 'antigravity_session', state: 'active', canConfigure: true,
      snapshot: { runId, seq, configuration: { revision, permissionModes: [], model: {
        current: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }],
      } } },
    })
    publish('first', 'v1', 1)
    const view = render(<ActiveSession sessionId={id} />)
    const field = await screen.findByRole('combobox', { name: 'Model' })
    act(() => field.focus())
    const choose = () => fireEvent.change(field, { target: { value: 'large' } })
    if (mode === 'hidden' || mode === 'return') {
      view.rerender(<ActiveSession sessionId={id} active={false} />)
      if (mode === 'return') view.rerender(<ActiveSession sessionId={id} />)
      choose()
    } else {
      act(() => {
        publish(mode === 'run' ? 'next' : 'first', mode === 'run' ? 'v1' : 'v2', 2)
        if (mode === 'before commit') choose()
      })
      if (mode !== 'before commit') choose()
    }
    expect(change).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalledWith(id, expect.objectContaining({ type: 'set_antigravity_config' }))
    if (mode === 'hidden' || mode === 'return') return
    const current = screen.getByRole('combobox', { name: 'Model' })
    expect(current).not.toHaveFocus()
    act(() => current.focus())
    fireEvent.change(current, { target: { value: 'large' } })
    expect(change).toHaveBeenCalledExactlyOnceWith(id, 'model', 'large')
    expect(send).toHaveBeenCalledWith(id, {
      type: 'set_antigravity_config', key: 'model', value: 'large', revision: mode === 'run' ? 'v1' : 'v2',
    })
  })

  it('switches the active session CLI only after a server receipt', async () => {
    const sessionId = 'cli-runtime-session'
    mountSessionWithLongTitle(sessionId)
    const host = getDesktopHost()
    const getClaudeCode = vi.fn(async () => ({ defaultRuntimeId: 'installed', hasInstalledRuntime: true }))
    vi.stubGlobal('desktopHost', { ...host, isDesktop: true, runtime: { ...host.runtime, getClaudeCode } })
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
    render(<ActiveSession />)
    await waitFor(() => expect(getClaudeCode).toHaveBeenCalled())

    const control = screen.getByRole('button', { name: 'CLI runtime' })
    expect(control).toHaveTextContent(/^CLI runtime$/)
    fireEvent.click(control)
    const installed = screen.getByRole('option', { name: 'External Agent on this computer' })
    expect(installed).toHaveAttribute('aria-selected', 'false')
    fireEvent.click(installed)
    expect(send).toHaveBeenCalledWith(sessionId, { type: 'set_cli_runtime', cliRuntimeId: 'installed' })
    expect(control).toBeDisabled()

    act(() => useChatStore.getState().handleServerMessage('another-session', {
      type: 'cli_runtime_applied', cliRuntimeId: 'installed',
    }))
    expect(control).toBeDisabled()

    act(() => useChatStore.getState().handleServerMessage(sessionId, {
      type: 'cli_runtime_applied', cliRuntimeId: 'installed',
    }))
    expect(control).toBeEnabled()
    expect(control).toHaveTextContent('External Agent on this computer')
  })

  it('keeps a long title on one truncated line and hovers the full text', async () => {
    const sessionId = 'long-title-session'
    mountSessionWithLongTitle(sessionId)

    await act(async () => { render(<ActiveSession />) })

    const heading = within(screen.getByTestId('session-header')).getByRole('heading', { level: 1 })
    expect(heading).toHaveTextContent(longTitle)
    expect(heading).toHaveAttribute('title', longTitle)
    expect(heading).toHaveClass('truncate')
    expect(heading.className).not.toMatch(/text-\[22px\]/)
  })

  it('gives the metadata its own line under the title', async () => {
    const sessionId = 'header-meta-session'
    mountSessionWithLongTitle(sessionId)

    await act(async () => { render(<ActiveSession />) })

    expect(screen.getByTestId('session-chat-surface')).toHaveAttribute(
      'data-session-chat-kind',
      'main',
    )
    const header = screen.getByTestId('session-header')
    const heading = within(header).getByRole('heading', { level: 1 })
    const titleRow = heading.parentElement as HTMLElement
    const meta = titleRow.nextElementSibling as HTMLElement

    // 元数据挤在标题右侧时会离标题很远，读起来像飘在角落的另一块内容。
    expect(within(titleRow).queryByText('2 messages')).not.toBeInTheDocument()
    expect(within(meta).getByText('2 messages')).toBeInTheDocument()
    expect(within(meta).getByText('15k API tokens')).toBeInTheDocument()
    expect(header).toHaveClass('session-heading', 'px-6', 'py-3')
  })

  it('leads the metadata with where the session runs: project folder, then branch', async () => {
    const sessionId = 'header-place-session'
    mountSessionWithLongTitle(sessionId)

    render(<ActiveSession />)

    const project = screen.getByTestId('session-header-project')
    expect(project).toHaveTextContent('project')
    expect(project.querySelector('svg.lucide-folder')).toHaveAttribute('aria-hidden', 'true')
    // The branch arrives with the git info request.
    const branch = await screen.findByTestId('session-header-branch')
    expect(branch).toHaveTextContent('main')
    expect(branch.querySelector('svg.lucide-git-branch')).toHaveAttribute('aria-hidden', 'true')

    const metaRow = project.parentElement as HTMLElement
    const order = [...metaRow.children].map((child) => child.getAttribute('data-testid'))
    expect(order.indexOf('session-header-project')).toBe(0)
    expect(order.indexOf('session-header-branch')).toBeGreaterThan(0)
  })

  it('keeps the separators between metadata items, never in front of them', async () => {
    const sessionId = 'idle-header-session'
    mountSessionWithLongTitle(sessionId)

    await act(async () => { render(<ActiveSession />) })

    const heading = within(screen.getByTestId('session-header')).getByRole('heading', { level: 1 })
    const meta = (heading.parentElement as HTMLElement).nextElementSibling as HTMLElement

    // 分隔符（3px 圆点）只出现在两项之间，开头不该有；它是纯装饰，读屏时不该被念出来。
    // 图标也带 aria-hidden，所以这里只数元数据行的直接子元素。
    const children = [...meta.children]
    const separators = children.filter((child) => child.getAttribute('aria-hidden') === 'true')
    expect(children[0]?.getAttribute('aria-hidden')).not.toBe('true')
    expect(separators.length).toBeGreaterThan(0)
    expect(separators).toHaveLength(children.length - separators.length - 1)
  })
})

describe('ActiveSession activity panel auto-close grace', () => {
  const sessionId = 'activity-grace-session'

  function seedActivitySession(overrides: Record<string, unknown> = {}) {
    useSessionStore.setState({
      sessions: [{
        id: sessionId,
        title: 'Activity Grace Session',
        createdAt: '2026-08-02T00:00:00.000Z',
        modifiedAt: '2026-08-02T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      activeSessionId: sessionId,
      isLoading: false,
      error: null,
    })
    useTabStore.setState({
      tabs: [{ sessionId, title: 'Activity Grace Session', type: 'session', status: 'idle' }],
      activeTabId: sessionId,
    })
    useChatStore.setState({
      sessions: {
        [sessionId]: {
          messages: [{ id: 'm1', type: 'assistant_text', content: 'ready', timestamp: 1 }],
          chatState: 'idle',
          connectionState: 'connected',
          historyStatus: 'ready',
          historyError: null,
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
          backgroundAgentTasks: {
            'agent-task-1': {
              taskId: 'agent-task-1',
              taskType: 'agent',
              status: 'running',
              startedAt: 1,
              updatedAt: 1,
            },
          },
          elapsedTimer: null,
          ...overrides,
        },
      },
    })
  }

  function patchSession(overrides: Record<string, unknown>) {
    useChatStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        [sessionId]: { ...state.sessions[sessionId], ...overrides },
      },
    }) as never)
  }

  it('labels the goal as waiting while teammates work and only shows a loop for foreground work', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const goal = { action: 'status', objective: 'ship docs', updatedAt: 1 }
    seedActivitySession({
      activeGoal: { ...goal, status: 'waiting_team', message: 'Goal waiting for teammates: review pending' },
    })
    await act(async () => { render(<ActiveSession />) })
    const strip = screen.getByTestId('active-goal-strip')
    expect(strip).toHaveTextContent('Waiting for teammates')
    expect(screen.getByText('Waiting for teammates')).toHaveAttribute('title', 'Reason for waiting: review pending')
    expect(strip).toHaveTextContent('ship docs')
    expect(strip).not.toHaveTextContent(/Loop running|waiting_team|Goal waiting for teammates:/)
    act(() => patchSession({ chatState: 'thinking' }))
    expect(strip).toHaveTextContent('Waiting for teammates')
    act(() => patchSession({ activeGoal: { ...goal, status: 'continuing' } }))
    expect(strip).toHaveTextContent('Loop running')
    act(() => patchSession({ chatState: 'idle' }))
    expect(strip).not.toHaveTextContent('Loop running')
    act(() => patchSession({ activeGoal: null }))
    expect(screen.queryByTestId('active-goal-strip')).toBeNull()
  })

  it('keeps the panel open through transient empty states and only closes after the grace period', async () => {
    vi.useFakeTimers()
    seedActivitySession()
    await act(async () => { render(<ActiveSession />) })
    act(() => {
      useActivityPanelStore.getState().open(sessionId)
    })
    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(true)

    // History reload window: activity caches are briefly drained while loading.
    await act(async () => {
      patchSession({ backgroundAgentTasks: {}, messages: [], historyStatus: 'loading' })
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(true)

    // Empty but settled: still within the grace period. The debounce timer is
    // scheduled when React flushes the effect at act exit, so patch and
    // advance in separate acts to keep the timeline honest.
    act(() => {
      patchSession({ historyStatus: 'ready' })
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(true)

    // The empty state outlives the grace period: genuinely no activity left.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(false)
  })

  it('cancels the pending close when activity reappears inside the grace period', async () => {
    vi.useFakeTimers()
    seedActivitySession()
    await act(async () => { render(<ActiveSession />) })
    act(() => {
      useActivityPanelStore.getState().open(sessionId)
    })

    act(() => {
      patchSession({ backgroundAgentTasks: {}, messages: [], historyStatus: 'ready' })
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    act(() => {
      patchSession({
        messages: [{ id: 'm2', type: 'assistant_text', content: 'back', timestamp: 2 }],
        backgroundAgentTasks: {
          'agent-task-1': {
            taskId: 'agent-task-1',
            taskType: 'agent',
            status: 'running',
            startedAt: 1,
            updatedAt: 1,
          },
        },
      })
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })

    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(true)
  })
})

describe('ActiveSession delegated sessions', () => {
  const sessionId = 'delegating-session'
  const delegation: SessionDelegationSnapshot = {
    batches: [{ id: 'batch', requestId: 'r', callerSessionId: sessionId, revision: 1, state: 'launched', sessions: [
      { id: 'sec', title: 'Security review', prompt: 'Review security', runtime: { providerId: 'p', modelId: 'm' }, sessionId: 'child-sec', launched: true },
    ] }],
    models: [{ providerId: 'p', providerName: 'Provider', modelId: 'm', modelName: 'Model', supportedEfforts: [], isDefault: true }],
    sessions: [{ sessionId: 'child-sec', runtime: { providerId: 'p', modelId: 'm' }, state: 'running', paused: false }],
    changes: [],
  }

  // On a phone the activity sheet is stacked above dialogs, so the model
  // dialog opened from it rendered underneath, behind the sheet's scrim.
  it.each([
    { phone: true, panelStaysOpen: false },
    { phone: false, panelStaysOpen: true },
  ])('opens the model dialog from the activity panel above it (phone: $phone)', async ({ phone, panelStaysOpen }) => {
    viewportMocks.isMobile = phone
    vi.spyOn(sessionCollaborationApi, 'get').mockResolvedValue(delegation)
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState({ activeTabId: sessionId, tabs: [{ sessionId, title: 'Main', type: 'session', status: 'idle' }] })
    useSessionStore.setState({ sessions: [{ id: sessionId, title: 'Main', messageCount: 1, createdAt: '', modifiedAt: '', projectPath: '/repo', workDir: '/repo', workDirExists: true }] })
    useChatStore.setState({ sessions: { [sessionId]: { ...createDefaultSessionState(), connectionState: 'connected', historyStatus: 'ready', historyHydrated: true, messages: [{ id: 'm', type: 'assistant_text', content: 'delegated', timestamp: 1 }] } } })

    await act(async () => { render(<ActiveSession />) })
    await waitFor(() => expect(useSessionDelegationStore.getState().bySession[sessionId]?.rows).toHaveLength(1))
    act(() => useActivityPanelStore.getState().open(sessionId))
    const panel = await screen.findByTestId(phone ? 'session-activity-sheet' : 'session-activity-panel')

    await act(async () => { fireEvent.click(within(panel).getByRole('button', { name: 'Change models' })) })
    expect(await screen.findByRole('dialog', { name: 'Session assignments' })).toBeInTheDocument()
    expect(useActivityPanelStore.getState().isOpen(sessionId)).toBe(panelStaysOpen)
  })
})
