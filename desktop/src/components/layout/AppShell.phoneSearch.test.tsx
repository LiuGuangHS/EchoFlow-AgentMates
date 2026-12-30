import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '../../api/client'
import { endConnection } from '../../api/connectionLifetime'
import { sessionsApi, type SessionHistoryPage } from '../../api/sessions'
import { wsManager } from '../../api/websocket'
import * as desktopRuntime from '../../lib/desktopRuntime'
import * as phone from '../../lib/phoneWorkspace'
import { findChatRenderIndex } from '../../lib/trajectory/chatTarget'
import { createDefaultSessionState, mapHistoryMessagesToUiMessages, useChatStore } from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTabStore } from '../../stores/tabStore'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'
import { useWorkflowStore } from '../../stores/workflowStore'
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

function invalidate(state: 'pending' | 'changed' | 'deleted') {
  receive({ type: 'sessionInvalidated', sessionId: session.id, state })
}

let socketId: number | undefined

beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected request')))
  const posted: string[] = []
  socketId = undefined
  const workspace = new phone.PhoneWorkspace({ postMessage: data => {
    const frame = JSON.parse(data)
    posted.push(frame.type)
    if (frame.type === 'connect') socketId = frame.id
  } })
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
  if (socketId && wsManager.isConnected(session.id)) useChatStore.getState().disconnectSession(session.id)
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

it('pauses a pending queue while restored tabs are still waiting for their summaries', async () => {
  cleanup()
  let finish!: () => void
  const restoreTabs = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
  useTabStore.setState({ restoreTabs })
  const store = useChatStore.getState()
  store.queueUserMessage(session.id, { content: 'waiting', displayContent: 'waiting' })
  render(<AppShell />)
  await waitFor(() => expect(restoreTabs).toHaveBeenCalledOnce())
  act(() => invalidate('pending'))
  expect(store.getSession(session.id).queuedUserMessages).toMatchObject([{ paused: true }])
  await act(async () => finish())
})

it('pauses the covered workspace before completion and reads the changed transcript without reopening a tab', async () => {
  const history = vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [first] })
  vi.spyOn(useWorkflowStore.getState(), 'hydrateSession').mockResolvedValue(undefined)
  vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
  vi.spyOn(wsManager, 'isSynchronized').mockReturnValue(true)
  const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
  const store = useChatStore.getState()
  const workspace = phone.getPhoneWorkspace()!
  act(() => {
    useChatStore.setState({ sessions: { [session.id]: { ...chat(), chatState: 'thinking' } } })
    store.queueUserMessage(session.id, { content: 'old input', displayContent: 'old input' })
    receive({ type: 'visibility', active: false })
    invalidate('pending')
    store.handleServerMessage(session.id, { type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } })
  })
  expect(send).not.toHaveBeenCalled()
  expect(workspace.getQueue(session.id)).toMatchObject([{ content: 'old input', paused: true }])
  await act(async () => invalidate('changed'))
  act(() => receive({ type: 'visibility', active: true }))
  expect(history).toHaveBeenCalledOnce()
  expect(store.getSession(session.id).messages).toMatchObject([{ transcriptMessageId: first.id }])
  expect(useTabStore.getState().activeTabId).toBeNull()
  expect(send).not.toHaveBeenCalled()
})

it('forgets a confirmed native deletion including the open tab, draft and socket without a second delete', () => {
  const remove = vi.spyOn(sessionsApi, 'delete').mockResolvedValue({ ok: true })
  const disconnect = vi.spyOn(wsManager, 'disconnect')
  const workspace = phone.getPhoneWorkspace()!
  vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
  vi.spyOn(wsManager, 'createClientMessageId').mockReturnValue('submitted')
  const send = vi.spyOn(wsManager, 'send')
  act(() => {
    open()
    useChatStore.setState({ sessions: {} })
    useChatStore.getInitialState().connectToSession(session.id, { minimalBootstrap: true, prewarm: false })
    receive({ type: 'open', id: socketId })
    useChatStore.getState().sendMessage(session.id, 'waiting for receipt')
    workspace.saveSessionDraft(session.id, { input: 'session only', attachments: [] })
    workspace.saveNewDraft({ workDir: '/repo', team: false, input: 'separate draft', attachments: [] })
    useChatStore.getState().queueUserMessage(session.id, { content: 'queued', displayContent: 'queued' })
    receive({ type: 'visibility', active: false })
    invalidate('pending')
  })
  expect(useTabStore.getState().activeTabId).toBe(session.id)
  expect(wsManager.isConnected(session.id)).toBe(true)
  expect(workspace.getQueue(session.id)).toMatchObject([
    { id: 'submitted', delivery: 'uncertain' }, { content: 'queued', paused: true },
  ])
  expect(workspace.hasSessionDraft(session.id)).toBe(true)
  act(() => {
    invalidate('deleted')
    receive({ type: 'message', id: socketId, data: JSON.stringify({ type: 'user_message_replay', content: 'late' }) })
    receive({ type: 'closed', id: socketId })
  })
  expect(remove).not.toHaveBeenCalled()
  expect(disconnect).toHaveBeenCalledWith(session.id)
  expect(wsManager.isConnected(session.id)).toBe(false)
  expect(send).toHaveBeenCalledOnce()
  expect(useChatStore.getState().sessions[session.id]).toBeUndefined()
  expect(useSessionStore.getState().sessions).toEqual([])
  expect(useTabStore.getState().tabs).toEqual([])
  expect(useTabStore.getState().takeClosedSessionTab()).toBeNull()
  expect(workspace.hasSessionDraft(session.id)).toBe(false)
  expect(workspace.getProjectDraft('/repo')?.input).toBe('separate draft')
})

it('cancels a native jump whose summary arrives after deletion', async () => {
  act(() => useSessionStore.setState({ sessions: [] }))
  let finish!: (row: typeof session) => void
  const summary = vi.spyOn(sessionsApi, 'getSummary').mockReturnValue(new Promise(resolve => { finish = resolve }))
  act(() => open())
  expect(summary).toHaveBeenCalledOnce()
  act(() => invalidate('deleted'))
  await act(async () => finish(session))
  expect(useSessionStore.getState().sessions).toEqual([])
  expect(useTabStore.getState().tabs).toEqual([])
  expect(useChatStore.getState().connectToSession).not.toHaveBeenCalled()
})

it('stops cleaning up if disconnect synchronously replaces the connection with the same ID', async () => {
  const replacement = chat()
  vi.spyOn(wsManager, 'disconnect').mockImplementationOnce(() => {
    endConnection()
    useChatStore.setState({ sessions: { [session.id]: replacement } })
    useSessionStore.setState({ sessions: [{ ...session, title: 'New host' }] })
  })
  await act(async () => invalidate('deleted'))
  expect(useChatStore.getState().sessions[session.id]).toBe(replacement)
  expect(useSessionStore.getState().sessions).toMatchObject([{ title: 'New host' }])
})

it.each(['connection', 'workspace'])('ignores late invalidations for a reused ID after a %s change', async change => {
  const history = vi.spyOn(sessionsApi, 'getFullHistory')
  const disconnect = vi.spyOn(wsManager, 'disconnect')
  await act(async () => {
    if (change === 'connection') endConnection()
    else vi.mocked(phone.getPhoneWorkspace).mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    useSessionStore.setState({ sessions: [session] })
    useChatStore.setState({ sessions: { [session.id]: chat() } })
    useChatStore.getState().queueUserMessage(session.id, { content: 'other host', displayContent: 'other host' })
    disconnect.mockClear()
    invalidate('pending')
    invalidate('changed')
    invalidate('deleted')
  })
  expect(history).not.toHaveBeenCalled()
  expect(disconnect).not.toHaveBeenCalled()
  expect(useChatStore.getState().sessions[session.id]!.queuedUserMessages?.[0]?.paused).toBeFalsy()
  expect(useSessionStore.getState().sessions).toEqual([session])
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
