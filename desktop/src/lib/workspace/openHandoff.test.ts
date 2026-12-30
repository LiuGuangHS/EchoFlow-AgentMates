import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useTabStore } from '@/stores/tabStore'
import { useTrajectoryViewStore } from '@/stores/trajectoryViewStore'
import { useWorkspaceReviewStore } from '@/stores/workspaceReviewStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { handoffRoute, type HandoffTarget, type WorkspaceHandoff } from '../../../../src/shared/workspaceHandoff'
import { openHandoff } from './openHandoff'

const sessionId = crypto.randomUUID()
const messageId = crypto.randomUUID()
const snapshot = 'a'.repeat(32)
const revision = snapshot + ':' + 'b'.repeat(64)
const summary = {
  id: sessionId, title: 'Task', modifiedAt: '2026-12-30', createdAt: '2026-12-29',
  workDir: '/repo', workDirExists: true, projectPath: '/repo', messageCount: 2,
}

function setup(target: HandoffTarget, overrides: { revision?: string; response?: Partial<WorkspaceHandoff> } = {}) {
  const item = { sessionId, id: crypto.randomUUID(), hostId: crypto.randomUUID(), target, expiresAt: Date.now() + 60_000 }
  const api = vi.fn(async (input: string, options: RequestInit) => {
    const path = new URL(input).pathname
    if (path === handoffRoute + '/open') return Response.json({ ...item, ...overrides.response })
    if (options.method !== 'GET') throw new Error('Unexpected mutation')
    if (path.endsWith('/summary')) return Response.json(summary)
    if (path.endsWith('/review')) return Response.json({
      state: 'ok', source: { kind: 'uncommitted' }, files: [], snapshot, viewRevision: overrides.revision ?? revision,
    })
    throw new Error('Unexpected API call')
  })
  vi.stubGlobal('fetch', api)
  return { item, api }
}

beforeEach(() => {
  useTabStore.setState({ tabs: [], activeTabId: 'original' })
})

afterEach(() => {
  useTabStore.setState(useTabStore.getInitialState(), true)
  useChatStore.setState(useChatStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useTrajectoryViewStore.setState(useTrajectoryViewStore.getInitialState(), true)
  useWorkspaceStore.setState({ bySession: {} })
  useWorkspaceReviewStore.setState({ byKey: {} })
  vi.unstubAllGlobals()
})

it('opens the session chat even if a workspace or trajectory was in front', async () => {
  const { item } = setup({ kind: 'session' })
  useTrajectoryViewStore.getState().setMode(sessionId, 'trajectory')
  useWorkspaceStore.getState().setLayout(sessionId, 'full')
  expect(await openHandoff(item, new AbortController().signal)).toBe(true)
  expect(useTabStore.getState().activeTabId).toBe(sessionId)
  expect(useWorkspaceStore.getState().getSession(sessionId).layout).toBe('hidden')
  expect(useTrajectoryViewStore.getState().modes[sessionId]).toBe('chat')
})

it.each(['ready', 'disconnect', 'abort', 'other tab', 'host change'])('guards a deferred message reveal on %s', async outcome => {
  const { item } = setup({ kind: 'message', messageId })
  const controller = new AbortController()
  const result = openHandoff(item, controller.signal)
  await vi.waitFor(() => expect(useTabStore.getState().activeTabId).toBe(sessionId))
  const chat = createDefaultSessionState()
  useChatStore.setState({ sessions: { [sessionId]: { ...chat, connectionState: 'connected', historyStatus: 'loading' } } })
  expect(useTrajectoryViewStore.getState().nav).toBeNull()
  if (outcome === 'disconnect') useChatStore.setState({ sessions: { [sessionId]: chat } })
  if (outcome === 'abort') controller.abort()
  if (outcome === 'other tab') useTabStore.setState({ activeTabId: 'original' })
  if (outcome === 'host change') endConnection()
  useChatStore.setState({ sessions: {
    [sessionId]: {
      ...chat, connectionState: 'connected', historyStatus: 'ready', historyHydrated: true,
      messages: [{ type: 'assistant_text', id: 'block-1', transcriptMessageId: messageId, content: 'Text', timestamp: 1 }],
    },
  } })
  if (outcome === 'ready') {
    const { nav, consumeNav } = useTrajectoryViewStore.getState()
    expect(nav).toMatchObject({ sessionId, to: 'chat', target: { uuids: [messageId] } })
    consumeNav(nav!.nonce)
  } else expect(useTrajectoryViewStore.getState().nav).toBeNull()
  expect(await result).toBe(outcome === 'ready')
})

it.each(['match', 'repeated cursor', 'changed source'])('loads older history for a mixed text UUID until %s', async outcome => {
  const { item, api } = setup({ kind: 'message', messageId })
  const page = {
    sourceVersion: 'original', nextCursor: 'one', hasMore: true, historyComplete: false,
    scannedBytes: 1024, omittedOversizedEntries: 0,
  }
  useChatStore.setState({ sessions: {
    [sessionId]: {
      ...createDefaultSessionState(), connectionState: 'connected', historyHydrated: true, historyStatus: 'ready',
      historyPage: page, messages: [{ id: 'new', type: 'assistant_text', content: 'Text', timestamp: 1 }],
    },
  } })
  const respond = api.getMockImplementation()!
  const cursors: string[] = []
  api.mockImplementation(async (input, options) => {
    const url = new URL(input)
    if (!url.pathname.endsWith('/messages')) return respond(input, options)
    const cursor = url.searchParams.get('cursor')!
    cursors.push(cursor)
    if (outcome === 'repeated cursor') return Response.json({ page, messages: [] })
    return Response.json({
      page: {
        ...page, nextCursor: cursor === 'one' ? 'two' : null, hasMore: cursor === 'one',
        sourceVersion: outcome === 'changed source' ? 'replacement' : page.sourceVersion,
      },
      messages: cursor === 'one' ? [] : [{
        id: messageId, timestamp: '2026-12-30T01:00:00Z', type: 'tool_use',
        content: [{ type: 'text', text: 'Text' }, { type: 'tool_use', name: 'Read', id: 'call', input: {} }],
      }],
    })
  })
  const result = openHandoff(item, new AbortController().signal)
  if (outcome !== 'match') {
    expect(await result).toBe(false)
    expect(cursors).toEqual(['one'])
    expect(useTrajectoryViewStore.getState().nav).toBeNull()
    return
  }
  await vi.waitFor(() => expect(useTrajectoryViewStore.getState().nav).toMatchObject({ to: 'chat', target: { uuids: [messageId] } }))
  expect(cursors).toEqual(['one', 'two'])
  const { nav, consumeNav } = useTrajectoryViewStore.getState()
  consumeNav(nav!.nonce)
  expect(await result).toBe(true)
})

it.each([true, false])('opens the existing review surface only for a matching view revision (%s)', async same => {
  const { item, api } = setup({ kind: 'review', snapshot: revision }, { revision: same ? revision : 'changed' })
  expect(await openHandoff(item, new AbortController().signal)).toBe(same)
  expect(api.mock.calls.filter(([, options]) => options.method !== 'GET')).toHaveLength(1)
  const tab = useWorkspaceStore.getState().getActiveTab(sessionId, 'side')
  if (same) expect(tab).toMatchObject({ kind: 'review', source: { kind: 'uncommitted' } })
  else expect(tab).toBeNull()
})

it.each(['host', 'tab', 'replacement'])('does not leave a pending jump to be replayed after a %s change', async change => {
  const { item } = setup({ kind: 'message', messageId })
  useChatStore.setState({ sessions: {
    [sessionId]: {
      ...createDefaultSessionState(), connectionState: 'connected', historyHydrated: true,
      messages: [{ type: 'user_text', id: 'block', transcriptMessageId: messageId, content: 'Text', timestamp: 1 }],
    },
  } })
  const result = openHandoff(item, new AbortController().signal)
  await vi.waitFor(() => expect(useTrajectoryViewStore.getState().nav?.sessionId).toBe(sessionId))
  if (change === 'replacement') useTrajectoryViewStore.getState().revealInChat(sessionId, { uuids: ['other'] })
  if (change === 'tab') useTabStore.setState({ activeTabId: 'other' })
  else endConnection()
  expect(await result).toBe(false)
  const nav = useTrajectoryViewStore.getState().nav
  if (change === 'replacement') expect(nav).toMatchObject({ target: { uuids: ['other'] } })
  else expect(nav).toBeNull()
})

it('rejects an expired request before the network and a substituted open before navigation', async () => {
  const { item, api } = setup({ kind: 'session' }, { response: { hostId: crypto.randomUUID() } })
  const { signal } = new AbortController()
  expect(await openHandoff({ ...item, expiresAt: 1 }, signal)).toBe(false)
  expect(api).not.toHaveBeenCalled()
  expect(await openHandoff(item, signal)).toBe(false)
  expect(api).toHaveBeenCalledOnce()
  expect(useTabStore.getState().activeTabId).toBe('original')
})
