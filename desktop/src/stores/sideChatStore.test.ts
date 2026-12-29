import { beforeEach, expect, it, vi } from 'vitest'
import { sideChatsApi } from '@/api/sideChats'
import { endConnection } from '@/api/connectionLifetime'
import { useSideChatStore } from './sideChatStore'
import { isSideChatSession } from '@/lib/sideChatSessions'
import { useWorkspaceChatContextStore } from './workspaceChatContextStore'
const mocks = vi.hoisted(() => ({
  chat: {
    sessions: {} as Record<string, { chatState: string; connectionState: string }>,
    connectToSession: vi.fn(), disconnectSession: vi.fn(), stopGeneration: vi.fn(),
    queueUserMessage: vi.fn(() => 'row'), sendQueuedUserMessage: vi.fn(),
    queueComposerInsertion: vi.fn(), queueComposerPrefill: vi.fn(),
  },
  runtime: { selections: { parent: { providerId: 'provider-a', modelId: 'model-a' } }, setSelection: vi.fn(), clearSelection: vi.fn() },
}))
vi.mock('@/api/sideChats', () => ({ sideChatsApi: { create: vi.fn(), discard: vi.fn(), exists: vi.fn(), bindCleanup: vi.fn(), bindStudioCleanup: vi.fn() } }))
vi.mock('@/stores/chatStore', () => ({ useChatStore: { getState: () => mocks.chat } }))
vi.mock('@/stores/sessionRuntimeStore', () => ({ useSessionRuntimeStore: { getState: () => mocks.runtime } }))
vi.mock('@/stores/sessionStore', () => ({ useSessionStore: { getState: () => ({ sessions: [{ id: 'parent', permissionMode: 'default' }] }) } }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: { getState: () => ({}) } }))
vi.mock('@/stores/providerStore', () => ({ useProviderStore: { getState: () => ({ activeId: null, providers: [] }) } }))
beforeEach(() => {
  endConnection()
  vi.clearAllMocks()
  vi.mocked(sideChatsApi.bindCleanup).mockReturnValue(async () => {})
  useSideChatStore.setState({ entries: {} })
  useWorkspaceChatContextStore.setState({ referencesBySession: {} })
  mocks.chat.sessions = {}
  mocks.chat.connectToSession.mockImplementation((id: string) => {
    mocks.chat.sessions[id] = { chatState: 'idle', connectionState: 'connected' }
  })
  vi.mocked(sideChatsApi.create).mockResolvedValue({ sessionId: 'side-child', parentSessionId: 'parent', workDir: '/repo', title: 'Side chat', ephemeral: true })
  vi.mocked(sideChatsApi.discard).mockResolvedValue({})
})
it('never submits a late question to another host with the same parent ID', async () => {
  const cleanup = vi.fn(async () => {})
  vi.mocked(sideChatsApi.bindCleanup).mockReturnValueOnce(cleanup)
  let finish!: () => void
  vi.mocked(sideChatsApi.create).mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ sessionId: 'side-old', parentSessionId: 'parent', workDir: '/old', title: 'Old', ephemeral: true })
  }))
  const store = useSideChatStore.getState()
  const pending = store.open('parent', { question: 'private', submit: true })
  endConnection()
  expect(await store.open('parent')).toBe('side-child')
  finish()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(cleanup).toHaveBeenCalledWith('side-old')
  expect(mocks.chat.sendQueuedUserMessage).not.toHaveBeenCalled()
  expect(mocks.chat.queueUserMessage).not.toHaveBeenCalled()
  expect(mocks.chat.connectToSession).toHaveBeenCalledOnce()
  endConnection()
  expect(useSideChatStore.getState().entries).toEqual({})
})

it('survives transport loss and requires a fresh child after confirmed expiry without replay', async () => {
  const store = useSideChatStore.getState()
  const signal = new AbortController().signal
  const id = await store.open('parent', { question: 'once', submit: true })
  vi.mocked(sideChatsApi.exists).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  await store.check(id, signal)
  await store.check(id, signal)
  expect(mocks.chat.disconnectSession).not.toHaveBeenCalled()
  await store.check(id, signal)
  expect(mocks.chat.disconnectSession).toHaveBeenCalledWith(id, { keepTranscript: true })
  expect(useSideChatStore.getState().entries[id]?.expired).toBe(true)
  vi.mocked(sideChatsApi.create).mockResolvedValueOnce({ sessionId: 'side-new', parentSessionId: 'parent', workDir: '/repo', title: 'New', ephemeral: true })
  expect(await store.open('parent')).toBe('side-new')
  expect(mocks.chat.sendQueuedUserMessage).toHaveBeenCalledExactlyOnceWith(id, 'row')
  expect(mocks.chat.queueUserMessage).toHaveBeenCalledOnce()
  await store.close(id)
  expect(sideChatsApi.discard).not.toHaveBeenCalled()
})
it('discards late studio creation on the original host without attaching it to a reopened workshop', async () => {
  const first = new AbortController()
  const second = new AbortController()
  const discardFirst = vi.fn(async () => {})
  const discardSecond = vi.fn(async () => {})
  vi.mocked(sideChatsApi.bindStudioCleanup).mockReturnValueOnce(discardFirst).mockReturnValueOnce(discardSecond)
  const studio = { parentSessionId: 'theme-studio', ephemeral: true, workDir: '/fixture', title: 'Studio', engine: 'antigravity' } as const
  let finish!: () => void
  vi.mocked(sideChatsApi.create).mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ ...studio, sessionId: 'side-old' })
  })).mockResolvedValueOnce({ ...studio, sessionId: 'side-new' })
  const store = useSideChatStore.getState()
  const pending = store.open('theme-studio', { studioSignal: first.signal })
  first.abort()
  expect(await store.open('theme-studio', { studioSignal: second.signal })).toBe('side-new')
  finish()
  await expect(pending).rejects.toBe(first.signal.reason)
  expect(discardFirst).toHaveBeenCalledExactlyOnceWith('side-old')
  expect(mocks.chat.connectToSession).toHaveBeenCalledOnce()
  await store.close('side-new')
  expect(discardSecond).toHaveBeenCalledExactlyOnceWith('side-new')
  expect(sideChatsApi.discard).not.toHaveBeenCalled()
})

it('sends the first ACP side question without pinning the parent CLI provider', async () => {
  vi.mocked(sideChatsApi.create).mockResolvedValueOnce({
    sessionId: 'side-acp', parentSessionId: 'parent', workDir: '/repo', title: 'Side chat', ephemeral: true, engine: 'antigravity',
  })
  await useSideChatStore.getState().open('parent', { question: 'Is this safe?', submit: true })
  expect(mocks.runtime.setSelection).not.toHaveBeenCalled()
  expect(mocks.chat.connectToSession).toHaveBeenCalledWith('side-acp', {
    prewarm: false, applyRuntimeSelection: false, engine: 'antigravity',
  })
  expect(mocks.chat.queueUserMessage).toHaveBeenCalledWith('side-acp', { content: 'Is this safe?', displayContent: 'Is this safe?', paused: true })
  expect(mocks.chat.sendQueuedUserMessage).toHaveBeenCalledExactlyOnceWith('side-acp', 'row')
  await useSideChatStore.getState().close('side-acp')
})

it('creates independent runtime and attaches selected text only to the child', async () => {
  const reference = { kind: 'chat-selection' as const, path: '', name: 'Selection', quote: 'parent selected text' }
  const child = await useSideChatStore.getState().open('parent', { reference })
  expect(child).toBe('side-child')
  expect(isSideChatSession(child)).toBe(true)
  expect(mocks.runtime.setSelection).toHaveBeenCalledWith(child, { providerId: 'provider-a', modelId: 'model-a' })
  expect(mocks.chat.connectToSession).toHaveBeenCalledWith(child, { prewarm: false, applyRuntimeSelection: false })
  expect(useWorkspaceChatContextStore.getState().referencesBySession[child]?.[0]).toMatchObject(reference)
  expect(useWorkspaceChatContextStore.getState().referencesBySession.parent).toBeUndefined()
  expect(mocks.chat.sendQueuedUserMessage).not.toHaveBeenCalled()
  expect(mocks.chat.queueUserMessage).not.toHaveBeenCalled()
})
it('reuses the child for /btw and sends or queues exclusively to that child', async () => {
  const store = useSideChatStore.getState()
  await store.open('parent', { question: 'Why?', submit: true })
  expect(mocks.chat.queueUserMessage).toHaveBeenCalledWith('side-child', { content: 'Why?', displayContent: 'Why?', paused: true })
  mocks.chat.sessions['side-child'] = { chatState: 'streaming', connectionState: 'connected' }
  await store.open('parent', { question: 'Follow up', submit: true })
  expect(mocks.chat.queueUserMessage).toHaveBeenCalledWith('side-child', { content: 'Follow up', displayContent: 'Follow up' })
  expect(mocks.chat.sendQueuedUserMessage).toHaveBeenCalledExactlyOnceWith('side-child', 'row')
  expect(sideChatsApi.create).toHaveBeenCalledTimes(1)
})
it('keeps disconnected submissions separate from an existing draft and the next automatic turn', async () => {
  const store = useSideChatStore.getState()
  const child = await store.open('parent')
  const original = { chatState: 'idle', connectionState: 'reconnecting', composerDraft: { input: 'private draft' } }
  mocks.chat.sessions[child] = original
  await Promise.all(['First', 'Second'].map(question => store.open('parent', { question, submit: true })))
  expect(mocks.chat.sendQueuedUserMessage).not.toHaveBeenCalled()
  expect(mocks.chat.queueUserMessage.mock.calls).toEqual([
    [child, { content: 'First', displayContent: 'First', paused: true }],
    [child, { content: 'Second', displayContent: 'Second', paused: true }],
  ])
  expect(mocks.chat.queueComposerInsertion).not.toHaveBeenCalled()
  expect(original.composerDraft.input).toBe('private draft')
})

it('deduplicates simultaneous opens and keeps both selected snippets', async () => {
  const reference = { kind: 'chat-selection' as const, path: '', name: 'Selection', quote: 'one' }
  await Promise.all([useSideChatStore.getState().open('parent', { reference }), useSideChatStore.getState().open('parent', { reference: { ...reference, quote: 'two' } })])
  expect(sideChatsApi.create).toHaveBeenCalledTimes(1)
  expect(useWorkspaceChatContextStore.getState().referencesBySession['side-child']).toHaveLength(2)
})
it('close stops, disconnects and discards only the temporary child', async () => {
  await useSideChatStore.getState().open('parent')
  await useSideChatStore.getState().close('side-child')
  expect(mocks.chat.stopGeneration).not.toHaveBeenCalled()
  expect(mocks.chat.disconnectSession).toHaveBeenCalledWith('side-child')
  expect(sideChatsApi.discard).toHaveBeenCalledWith('parent', 'side-child')
  expect(mocks.runtime.clearSelection).toHaveBeenCalledWith('side-child')
  expect(useSideChatStore.getState().entries['side-child']).toBeUndefined()
})

it('retains a failed deletion for reopening and retry without losing the live child', async () => {
  const child = await useSideChatStore.getState().open('parent')
  vi.mocked(sideChatsApi.discard).mockRejectedValueOnce(new Error('offline'))
  await expect(useSideChatStore.getState().close(child)).rejects.toThrow('offline')
  expect(useSideChatStore.getState().entries[child]).toBeDefined()
  expect(mocks.chat.disconnectSession).not.toHaveBeenCalled()
  expect(mocks.runtime.clearSelection).not.toHaveBeenCalled()
  expect(await useSideChatStore.getState().open('parent')).toBe(child)
  expect(sideChatsApi.create).toHaveBeenCalledTimes(1)
  await useSideChatStore.getState().close(child)
  expect(useSideChatStore.getState().entries[child]).toBeUndefined()
})
it('focuses a selected-text child without replacing its draft; question drafts use insertion', async () => {
  await useSideChatStore.getState().open('parent', { reference: { kind: 'chat-selection', path: '', name: 'Reply', quote: 'text' } })
  expect(mocks.chat.queueComposerPrefill).toHaveBeenCalledWith('side-child', { text: '', mode: 'append' })
  await useSideChatStore.getState().open('parent', { question: 'Draft question' })
  expect(mocks.chat.queueComposerInsertion).toHaveBeenCalledWith('side-child', { text: 'Draft question' })
})
