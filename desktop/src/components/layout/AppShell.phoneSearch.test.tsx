import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '../../api/client'
import { endConnection } from '../../api/connectionLifetime'
import { sessionsApi, type SessionHistoryPage } from '../../api/sessions'
import * as desktopRuntime from '../../lib/desktopRuntime'
import * as phone from '../../lib/phoneWorkspace'
import { findChatRenderIndex } from '../../lib/trajectory/chatTarget'
import { createDefaultSessionState, mapHistoryMessagesToUiMessages, useChatStore } from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTabStore } from '../../stores/tabStore'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'
import { AppShell } from './AppShell'

vi.mock('../mobile/mobileShellLayout', () => ({ useMobileShellLayout: () => 'phone' }))
vi.mock('./Sidebar', () => ({ Sidebar: () => null }))
vi.mock('./TabBar', () => ({ TabBar: () => null }))
vi.mock('./ContentRouter', () => ({ ContentRouter: () => null }))
vi.mock('../../hooks/useScheduledTasksSync', () => ({ useScheduledTasksSync: () => {} }))

const session = {
  id: '7d28cbfc-601a-456b-be67-d2aa729605cd', title: 'Search result',
  createdAt: '2026-01-01', modifiedAt: '2026-01-02', messageCount: 2,
  projectPath: '/repo', workDir: '/repo', workDirExists: true,
}
const first = {
  id: 'c305de69-edf6-4c53-a9cf-35dc807a9e24', type: 'assistant' as const,
  content: 'Repeated text', timestamp: session.createdAt,
}
const second = { ...first, id: 'c4f01411-69f4-4181-8986-f9e015321768' }
const page = (nextCursor: string | null) => ({
  nextCursor, hasMore: !!nextCursor, historyComplete: !nextCursor, sourceVersion: 'v1',
  scannedBytes: 40, omittedOversizedEntries: 0,
})
const chat = () => ({
  ...createDefaultSessionState(), connectionState: 'connected' as const,
  historyStatus: 'ready' as const, historyHydrated: true,
  messages: mapHistoryMessagesToUiMessages([first, second]),
})

function receive(event: object) {
  window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
}

function open(messageId?: string, role = 'assistant') {
  const match = messageId === undefined ? undefined : { messageId, role }
  receive({ type: 'target', target: { type: 'session', sessionId: session.id, match } })
}

beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected request')))
  const posted: string[] = []
  const workspace = new phone.PhoneWorkspace({ postMessage: data => posted.push(JSON.parse(data).type) })
  const started = workspace.start()
  receive({ type: 'welcome', name: 'Paired computer', remote: true })
  await started
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(desktopRuntime, 'initializeDesktopServerUrl').mockResolvedValue(window.location.origin)
  useSettingsStore.setState({ fetchAll: vi.fn(async () => {}), autoUpdateEnabled: false })
  useTabStore.setState({ restoreTabs: vi.fn(async () => {}) })
  useChatStore.setState({ connectToSession: vi.fn(), sessions: { [session.id]: chat() } })
  useSessionStore.setState({ sessions: [session] })
  render(<AppShell />)
  await waitFor(() => expect(posted).toContain('ready'))
})

afterEach(() => {
  cleanup()
  window.dispatchEvent(new Event('pagehide'))
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useChatStore.setState(useChatStore.getInitialState())
  useTabStore.setState(useTabStore.getInitialState())
  useSessionStore.setState(useSessionStore.getInitialState())
  useTrajectoryViewStore.setState(useTrajectoryViewStore.getInitialState())
  useSettingsStore.setState(useSettingsStore.getInitialState())
  localStorage.clear()
})

it('addresses duplicate text by UUID, including repeated selections in the active chat', () => {
  const history = vi.spyOn(sessionsApi, 'getHistoryPage')
  act(() => open(second.id))
  const { nav, consumeNav } = useTrajectoryViewStore.getState()
  expect(nav).toMatchObject({ to: 'chat', sessionId: session.id, target: { uuids: [second.id] } })
  const items = chat().messages.map(message => ({ kind: 'message' as const, message }))
  expect(nav?.to === 'chat' && findChatRenderIndex(items, nav.target)).toBe(1)
  act(() => consumeNav(nav!.nonce))
  act(() => open(second.id))
  expect(useTrajectoryViewStore.getState().nav?.nonce).toBeGreaterThan(nav!.nonce)
  act(() => open(first.id))
  expect(useTrajectoryViewStore.getState().nav).toMatchObject({ target: { uuids: [first.id] } })
  act(() => open())
  expect(useTabStore.getState().activeTabId).toBe(session.id)
  expect(useTrajectoryViewStore.getState().nav).toBeNull()
  expect(history).not.toHaveBeenCalled()
})

it('waits for reconnect sync and withdraws an unconsumed user hit when history is cleared', () => {
  const messages = [{ type: 'user_text' as const, id: first.id, content: first.content, timestamp: 1 }]
  const ready = { ...chat(), messages }
  act(() => useChatStore.setState({ sessions: { [session.id]: { ...ready, awaitingReconnectSync: true } } }))
  act(() => open(first.id, 'user'))
  expect(useTrajectoryViewStore.getState().nav).toBeNull()
  act(() => useChatStore.setState({ sessions: { [session.id]: ready } }))
  expect(useTrajectoryViewStore.getState().nav).toMatchObject({ target: { uuids: [first.id] } })
  act(() => useChatStore.getState().clearMessages(session.id))
  expect(useTrajectoryViewStore.getState().nav).toBeNull()
})

it('rejects malformed addresses and never guesses between blocks or across roles', () => {
  const history = vi.spyOn(sessionsApi, 'getHistoryPage')
  act(() => {
    open('../invalid')
    open(first.id, 'system')
  })
  expect(useTabStore.getState().activeTabId).toBeNull()
  const messages = mapHistoryMessagesToUiMessages([{ ...first, content: [
    { type: 'text', text: 'First block' },
    { type: 'tool_use', id: 'read', name: 'Read', input: {} },
    { type: 'text', text: 'Repeated text' },
  ] }, second])
  act(() => useChatStore.setState({ sessions: { [session.id]: {
    ...chat(), messages, historyWindowed: true, historyPage: page('older'),
  } } }))
  act(() => open(first.id))
  expect(useTabStore.getState().activeTabId).toBe(session.id)
  expect(useTrajectoryViewStore.getState().nav).toBeNull()
  act(() => open(second.id, 'user'))
  expect(useTrajectoryViewStore.getState().nav).toBeNull()
  expect(history).not.toHaveBeenCalled()
})

it('keeps a rejected cold session closed even when its previous transcript is cached', async () => {
  act(() => useSessionStore.setState({ sessions: [] }))
  const summary = vi.spyOn(sessionsApi, 'getSummary').mockRejectedValue(new ApiError(403, null))
  await act(async () => open(first.id))
  expect(summary).toHaveBeenCalledOnce()
  expect(useChatStore.getState().connectToSession).not.toHaveBeenCalled()
  expect(useTabStore.getState().activeTabId).toBeNull()
  expect(useTrajectoryViewStore.getState().nav).toBeNull()
})

it('waits for summary and initial history, then follows sparse pages until the exact older hit loads', async () => {
  act(() => useSessionStore.setState({ sessions: [] }))
  const summary = vi.spyOn(sessionsApi, 'getSummary').mockResolvedValue(session)
  const history = vi.spyOn(sessionsApi, 'getHistoryPage').mockImplementation(async (_, request) => {
    const remaining = Number(request?.cursor)
    return remaining > 1
      ? { messages: [], page: page(String(remaining - 1)) }
      : { messages: [first], page: page(null) }
  })
  act(() => useChatStore.setState({ sessions: { [session.id]: { ...chat(), historyStatus: 'loading' } } }))
  await act(async () => open(first.id))
  expect(summary).toHaveBeenCalledOnce()
  expect(useTabStore.getState().activeTabId).toBe(session.id)
  expect(history).not.toHaveBeenCalled()
  expect(useTrajectoryViewStore.getState().nav).toBeNull()
  await act(async () => useChatStore.setState({ sessions: { [session.id]: {
    ...chat(), messages: mapHistoryMessagesToUiMessages([second]), historyWindowed: true, historyPage: page('41'),
  } } }))
  expect(history).toHaveBeenCalledTimes(41)
  expect(history.mock.calls.every(([id]) => id === session.id)).toBe(true)
  expect(useTrajectoryViewStore.getState().nav).toMatchObject({ sessionId: session.id, target: { uuids: [first.id] } })
})

it.each(['repeated cursor', 'revoked access'])('ends the search on %s even if history changes later', async reason => {
  const history = vi.spyOn(sessionsApi, 'getHistoryPage')
  if (reason === 'revoked access') history.mockRejectedValue(new ApiError(401, null))
  else history.mockResolvedValue({ messages: [], page: page('older') })
  act(() => useChatStore.setState({ sessions: { [session.id]: {
    ...chat(), messages: [], historyWindowed: true, historyPage: page('older'),
  } } }))
  await act(async () => open(first.id))
  expect(history).toHaveBeenCalledOnce()
  act(() => useChatStore.setState({ sessions: { [session.id]: chat() } }))
  expect(useTrajectoryViewStore.getState().nav).toBeNull()
})

it.each(['archive', 'connection', 'device', 'background', 'another tab', 'newer hit', 'newer navigation'])(
  'drops the in-flight search after %s without consuming a newer jump', async change => {
    let finish!: (page: SessionHistoryPage) => void
    const history = vi.spyOn(sessionsApi, 'getHistoryPage').mockReturnValue(new Promise(resolve => { finish = resolve }))
    act(() => useChatStore.setState({ sessions: { [session.id]: {
      ...chat(), messages: mapHistoryMessagesToUiMessages([second]), historyWindowed: true, historyPage: page('older'),
    } } }))
    act(() => open(first.id))
    expect(history).toHaveBeenCalledOnce()
    act(() => {
      if (change === 'archive') useSessionStore.setState({ archivedSessionIds: new Set([session.id]) })
      if (change === 'connection') endConnection()
      if (change === 'device') vi.mocked(phone.getPhoneWorkspace).mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
      if (change === 'background') receive({ type: 'visibility', active: false })
      if (change === 'another tab') {
        useTabStore.getState().setActiveTab(null)
        useTabStore.getState().setActiveTab(session.id)
      }
      if (change === 'newer hit') open(second.id)
      if (change === 'newer navigation') useTrajectoryViewStore.getState().revealInChat(session.id, { uuids: [second.id] })
    })
    await act(async () => finish({ messages: [first], page: page('next') }))
    const { nav } = useTrajectoryViewStore.getState()
    if (change === 'newer hit' || change === 'newer navigation') {
      expect(nav).toMatchObject({ target: { uuids: [second.id] } })
    } else expect(nav).toBeNull()
    expect(history).toHaveBeenCalledOnce()
  },
)
