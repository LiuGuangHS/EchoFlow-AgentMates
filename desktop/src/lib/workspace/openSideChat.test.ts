import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { sideChatsApi } from '@/api/sideChats'
import { registerSideChatSession, unregisterSideChatSession } from '@/lib/sideChatSessions'
import { openSideChat } from '@/lib/workspace/openSideChat'
import { useChatStore } from '@/stores/chatStore'
import { useUIStore } from '@/stores/uiStore'
import { useWorkspaceChatContextStore } from '@/stores/workspaceChatContextStore'

const mocks = vi.hoisted(() => ({ openTab: vi.fn() }))
vi.mock('@/lib/workspace/openTarget', () => ({ workspaceOpen: { sideChat: mocks.openTab } }))
beforeEach(() => {
  mocks.openTab.mockReset().mockReturnValue('workspace-child')
  vi.spyOn(sideChatsApi, 'create').mockResolvedValue({
    sessionId: 'side-child', parentSessionId: 'parent', workDir: '/repo', title: 'Side chat', ephemeral: true, engine: 'antigravity',
  })
  vi.spyOn(sideChatsApi, 'bindCleanup').mockReturnValue(async () => {})
  vi.spyOn(sideChatsApi, 'discard').mockResolvedValue({})
  vi.spyOn(useChatStore.getState(), 'connectToSession').mockImplementation(() => {})
  vi.spyOn(useChatStore.getState(), 'queueComposerInsertion').mockImplementation(() => {})
  vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
})
afterEach(() => {
  endConnection()
  vi.restoreAllMocks()
  useChatStore.setState(useChatStore.getInitialState(), true)
})

it('forwards selected text and opens the independent child in its parent workspace', async () => {
  const reference = { kind: 'chat-selection' as const, path: 'chat://assistant/a', name: 'Answer', quote: 'Quoted text' }
  expect(await openSideChat('parent', { reference })).toBe('workspace-child')
  expect(sideChatsApi.create).toHaveBeenCalledWith('parent', expect.any(AbortSignal))
  expect(useWorkspaceChatContextStore.getState().referencesBySession['side-child']?.[0]).toMatchObject(reference)
  expect(mocks.openTab).toHaveBeenCalledWith('parent', 'side-child')
})
it('releases a child when a full workspace cannot open its tab', async () => {
  mocks.openTab.mockReturnValue(null)
  expect(await openSideChat('parent')).toBeNull()
  expect(sideChatsApi.discard).toHaveBeenCalledWith('parent', 'side-child')
})
it('keeps an existing child when the workspace cannot activate it', async () => {
  mocks.openTab.mockReturnValueOnce('workspace-child')
  expect(await openSideChat('parent')).toBe('workspace-child')
  mocks.openTab.mockReturnValueOnce(null)
  expect(await openSideChat('parent', { question: 'Keep this', submit: true })).toBeNull()
  expect(sideChatsApi.discard).not.toHaveBeenCalled()
  expect(useChatStore.getState().sessions['side-child']?.queuedUserMessages ?? []).toEqual([])
})
it('releases an unshown new child when workspace activation throws', async () => {
  mocks.openTab.mockImplementationOnce(() => { throw new Error('activation failed') })
  expect(await openSideChat('parent', { question: 'Keep this', submit: true })).toBeNull()
  expect(sideChatsApi.discard).toHaveBeenCalledExactlyOnceWith('parent', 'side-child')
})
it('drops a late opening error after switching hosts, even if the transport ignored abort', async () => {
  let fail!: () => void
  vi.mocked(sideChatsApi.create).mockReturnValueOnce(new Promise((_, reject) => {
    fail = () => reject(new Error('previous host'))
  }))
  const pending = openSideChat('parent', { question: 'Previous question', submit: true })
  endConnection()
  fail()
  expect(await pending).toBeNull()
  expect(mocks.openTab).not.toHaveBeenCalled()
  expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
})

it('surfaces an opening error without creating a tab', async () => {
  vi.mocked(sideChatsApi.create).mockRejectedValueOnce(new Error('Session missing'))
  expect(await openSideChat('parent')).toBeNull()
  expect(mocks.openTab).not.toHaveBeenCalled()
  expect(useUIStore.getState().addToast).toHaveBeenCalledWith({ type: 'error', message: 'Session missing' })
})

it('adds selected side-chat text to its existing parent workspace rather than nesting side chats', async () => {
  registerSideChatSession('side-source', 'parent')
  try {
    await openSideChat('side-source', { question: 'Explain this' })
    expect(sideChatsApi.create).toHaveBeenCalledWith('parent', expect.any(AbortSignal))
    expect(useChatStore.getState().queueComposerInsertion).toHaveBeenCalledWith('side-child', { text: 'Explain this' })
    expect(mocks.openTab).toHaveBeenCalledWith('parent', 'side-child')
  } finally { unregisterSideChatSession('side-source') }
})
