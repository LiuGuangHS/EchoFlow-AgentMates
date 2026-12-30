import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '../api/client'
import { endConnection } from '../api/connectionLifetime'
import { sessionsApi, type SessionHistoryPage } from '../api/sessions'
import { wsManager } from '../api/websocket'
import * as phone from '../lib/phoneWorkspace'
import { createDefaultSessionState, mapHistoryMessagesToUiMessages, useChatStore } from './chatStore'
import { useWorkflowStore } from './workflowStore'

const id = '7d28cbfc-601a-456b-be67-d2aa729605cd'
const old = { type: 'user' as const, id: 'old', content: 'removed', timestamp: '2026-01-01' }
const current = { ...old, id: 'current', content: 'remaining' }
const complete = { type: 'message_complete' as const, usage: { input_tokens: 1, output_tokens: 1 } }
const chat = () => useChatStore.getState()
const session = () => chat().sessions[id]!
const posted: string[] = []
let workspace: phone.PhoneWorkspace

beforeEach(() => {
  posted.length = 0
  workspace = new phone.PhoneWorkspace({ postMessage: value => posted.push(value) })
  workspace.connected = true
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
  vi.spyOn(wsManager, 'isSynchronized').mockReturnValue(true)
  vi.spyOn(wsManager, 'createClientMessageId').mockReturnValue('attempt')
  vi.spyOn(wsManager, 'send').mockImplementation(() => {})
  vi.spyOn(useWorkflowStore.getState(), 'hydrateSession').mockResolvedValue(undefined)
  vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [current] })
  useChatStore.setState({ sessions: { [id]: {
    ...createDefaultSessionState(), connectionState: 'connected', connectionSnapshotReady: true,
    historyStatus: 'ready', historyHydrated: true, messages: mapHistoryMessagesToUiMessages([old]),
  } } })
})

afterEach(() => {
  chat().disconnectSession(id)
  vi.restoreAllMocks()
  localStorage.clear()
})

it('cancels an automatic handoff if the socket check synchronously invalidates the selected row', () => {
  chat().queueUserMessage(id, { content: 'waiting', displayContent: 'waiting' })
  chat().handleServerMessage(id, { type: 'status', state: 'thinking' })
  vi.mocked(wsManager.isConnected).mockImplementationOnce(() => {
    void chat().invalidatePhoneSession(id, 'pending')
    return true
  })
  chat().handleServerMessage(id, complete)
  expect(wsManager.send).not.toHaveBeenCalled()
  expect(workspace.getQueue(id)).toMatchObject([{ content: 'waiting', paused: true }])
})

it('persists the paused tail without cloning a bridge write that still owns a late receipt', async () => {
  const sent = chat().queueUserMessage(id, { content: 'attempted', displayContent: 'attempted' })
  vi.mocked(wsManager.send).mockImplementationOnce(() => { throw new Error('unknown delivery') })
  expect(chat().sendQueuedUserMessage(id, sent)).toBe(false)
  const uncertain = session().queuedUserMessages![0]
  const attachments = [{ type: 'file' as const, path: '/repo/note.txt' }]
  const tail = chat().queueUserMessage(id, { content: 'next', displayContent: 'next', attachments })
  chat().setQueuedUserMessageEdit(id, tail, { text: 'edit in progress', mentions: [] })
  const draft = { input: 'new draft', attachments: [] }
  chat().setComposerDraft(id, draft)
  workspace.markFirstDraftPending(id, { input: 'first', attachments: [] }, 'first')
  workspace.saveSessionDraft(id, draft)

  void chat().invalidatePhoneSession(id, 'pending')
  expect(session().queuedUserMessages![0]).toBe(uncertain)
  const saved = JSON.parse(posted.at(-1)!)
  expect(saved).toMatchObject({ type: 'sessionQueue', sessionId: id })
  expect(JSON.parse(saved.value)).toMatchObject([
    { id: sent, paused: true, delivery: 'uncertain' }, { id: tail, paused: true, attachments },
  ])
  await chat().invalidatePhoneSession(id, 'changed')
  chat().handleServerMessage(id, { type: 'status', state: 'thinking', clientMessageId: 'attempt', stopTurnId: 'receipt' })
  chat().handleServerMessage(id, { type: 'user_message_replay', content: 'attempted', messageUuid: 'peer' })
  expect(workspace.getQueue(id)?.[0]).toMatchObject({ id: sent, interruptedCli: 'receipt' })
  chat().handleServerMessage(id, { type: 'user_message_replay', content: 'attempted', messageUuid: 'receipt' })
  chat().handleServerMessage(id, complete)
  expect(workspace.getQueue(id)).toMatchObject([{ id: tail, paused: true, attachments }])
  expect(session().queuedEdit).toMatchObject({ id: tail, text: 'edit in progress' })
  expect(session().composerDraft).toBe(draft)
  expect(workspace.getSessionDraft(id)?.input).toBe('new draft')
  expect(workspace.getPendingFirstDraft(id)?.input).toBe('first')
  expect(wsManager.send).toHaveBeenCalledOnce()
})

it('preserves a submitted prompt while replacing stale history and merging a newer live turn', async () => {
  chat().sendMessage(id, 'submitted')
  chat().handleServerMessage(id, { type: 'status', state: 'thinking', clientMessageId: 'attempt', stopTurnId: 'mine' })
  const pending = session().pendingCliInputs![0]
  const bubble = session().messages.at(-1)
  let finish!: (page: SessionHistoryPage) => void
  vi.mocked(sessionsApi.getFullHistory).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const read = chat().invalidatePhoneSession(id, 'changed')
  chat().handleServerMessage(id, { type: 'user_message_replay', content: 'new', messageUuid: 'live' })
  finish({ messages: [current] })
  await read
  expect(session().pendingCliInputs![0]).toBe(pending)
  expect(session().messages).toContain(bubble)
  expect(session().messages).toMatchObject([
    { transcriptMessageId: 'current' }, { id: 'attempt', awaitingReplay: true }, { transcriptMessageId: 'live' },
  ])
  chat().handleServerMessage(id, { type: 'user_message_replay', content: 'submitted', messageUuid: 'mine' })
  expect(session().pendingCliInputs).toEqual([])
  expect(workspace.getQueue(id)).toBeUndefined()
  expect(wsManager.send).toHaveBeenCalledOnce()
})

it('aborts both earlier history reads and ignores their late success or failure', async () => {
  let oldRead!: (page: SessionHistoryPage) => void
  let fail!: (error: Error) => void
  const history = vi.mocked(sessionsApi.getFullHistory)
    .mockReturnValueOnce(new Promise(resolve => { oldRead = resolve }))
    .mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
  const loading = chat().loadHistory(id)
  void chat().invalidatePhoneSession(id, 'pending')
  expect(history.mock.calls[0]![1]?.signal?.aborted).toBe(true)
  const changing = chat().invalidatePhoneSession(id, 'changed')
  await chat().invalidatePhoneSession(id, 'changed')
  expect(history.mock.calls[1]![1]?.signal?.aborted).toBe(true)
  oldRead({ messages: [old] })
  fail(new Error('superseded'))
  await Promise.all([loading, changing])
  expect(session().historyStatus).toBe('ready')
  expect(session().messages).toMatchObject([{ transcriptMessageId: 'current' }])
})

it('keeps the old queue paused through a 503, a later completion and a successful retry', async () => {
  vi.mocked(sessionsApi.getFullHistory).mockRejectedValueOnce(new ApiError(503, null))
  chat().queueUserMessage(id, { content: 'old', displayContent: 'old' })
  void chat().invalidatePhoneSession(id, 'pending')
  chat().queueUserMessage(id, { content: 'late', displayContent: 'late' })
  await chat().invalidatePhoneSession(id, 'changed')
  expect(session()).toMatchObject({ historyStatus: 'error', historyHydrated: false })
  chat().handleServerMessage(id, { type: 'status', state: 'thinking' })
  chat().handleServerMessage(id, complete)
  await chat().loadHistory(id)
  expect(session().messages).toMatchObject([{ transcriptMessageId: 'current' }])
  expect(workspace.getQueue(id)).toMatchObject([{ content: 'old', paused: true }, { content: 'late', paused: true }])
  expect(wsManager.send).not.toHaveBeenCalled()
})

it.each(['workspace', 'connection'])('does not apply a late history read to the next %s with the same session ID', async change => {
  let finish!: (page: SessionHistoryPage) => void
  vi.mocked(sessionsApi.getFullHistory).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const read = chat().invalidatePhoneSession(id, 'changed')
  if (change === 'connection') endConnection()
  else vi.mocked(phone.getPhoneWorkspace).mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
  const replacement = createDefaultSessionState()
  useChatStore.setState({ sessions: { [id]: replacement } })
  finish({ messages: [old] })
  await read
  expect(session()).toBe(replacement)
})

it('does not pause a replacement session when cancelling the previous read switches hosts', async () => {
  const replacement = createDefaultSessionState()
  const read = chat().loadHistory(id)
  vi.mocked(sessionsApi.getFullHistory).mock.calls[0]![1]!.signal!.addEventListener('abort', () => {
    endConnection()
    useChatStore.setState({ sessions: { [id]: replacement } })
  })
  await chat().invalidatePhoneSession(id, 'pending')
  await read
  expect(session()).toBe(replacement)
})

it('pauses a closed tab’s stored queue without opening a connection or reading its transcript', async () => {
  chat().queueUserMessage(id, { content: 'closed', displayContent: 'closed' })
  chat().disconnectSession(id)
  await chat().invalidatePhoneSession(id, 'pending')
  expect(workspace.getQueue(id)).toMatchObject([{ content: 'closed', paused: true }])
  await chat().invalidatePhoneSession(id, 'changed')
  expect(session()).toBeUndefined()
  expect(sessionsApi.getFullHistory).not.toHaveBeenCalled()
  expect(wsManager.send).not.toHaveBeenCalled()
})
