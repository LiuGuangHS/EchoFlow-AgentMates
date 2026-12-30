import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { sessionsApi } from '@/api/sessions'
import { wsManager } from '@/api/websocket'
import { getComposerText, setComposerText, stubRangeGeometry } from '@/components/chat/composerTestUtils'
import * as phone from '@/lib/phoneWorkspace'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import { ActiveSession } from './ActiveSession'

afterEach(() => {
  cleanup()
  const timer = useChatStore.getState().sessions.a?.elapsedTimer
  if (timer) clearInterval(timer)
  endConnection()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useChatStore.setState(useChatStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

async function openPairedSession() {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.connected = true
  workspace.remote = true
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    plan: null, sessions: [], projects: [], commands: [], activeAgents: [], skills: [], plugins: [],
  })))
  vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
  vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
  const synchronized = vi.spyOn(wsManager, 'isSynchronized').mockReturnValue(false)
  vi.spyOn(wsManager, 'createClientMessageId').mockReturnValueOnce('edit').mockReturnValueOnce('retry')
  const wire = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
  const prompts = () => wire.mock.calls.filter(([, frame]) => frame.type === 'user_message')

  const target = { targetUserMessageId: 'first', userMessageIndex: 0, userMessageCount: 1 }
  const code = { available: false, filesChanged: [], insertions: 0, deletions: 0 }
  vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({ checkpoints: [{ target, code }] })
  vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({ target, code, conversation: { messagesRemoved: 2 } })
  vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })

  useSettingsStore.setState({ locale: 'en' })
  useTabStore.getState().openTab('b', 'B')
  useTabStore.getState().openTab('a', 'A')
  useSessionStore.setState({
    sessions: ['a', 'b'].map(id => ({
      id, title: id, messageCount: id === 'a' ? 2 : 0, createdAt: '', modifiedAt: '', projectPath: '/repo', workDir: '/repo', workDirExists: true,
    })),
  })
  const ready = {
    ...createDefaultSessionState(), connectionState: 'connected' as const, connectionSnapshotReady: true,
    historyStatus: 'ready' as const, historyHydrated: true,
  }
  const original = { type: 'file' as const, name: 'original.ts', path: '/repo/original.ts' }
  useChatStore.setState({
    connectToSession: vi.fn(),
    sessions: {
      a: {
        ...ready,
        messages: [
          {
            id: 'ui-first', transcriptMessageId: 'first', type: 'user_text',
            content: 'Read this', attachments: [original], timestamp: 1,
          },
          { id: 'reply', type: 'assistant_text', content: 'Done', timestamp: 2 },
        ],
      },
      b: ready,
    },
  })
  const send = vi.spyOn(useChatStore.getState(), 'sendMessage')
  await act(async () => { render(<ActiveSession />) })
  return { workspace, synchronized, prompts, original, send }
}

it.each(['undo', 'edit'])('only retries the history read after a committed %s across tab changes', async action => {
  onTestFinished(stubRangeGeometry())
  const { workspace, original, prompts, send, synchronized } = await openPairedSession()
  synchronized.mockReturnValue(true)
  let finish!: (result: { messages: [] }) => void
  const history = vi.mocked(sessionsApi.getFullHistory)
    .mockRejectedValueOnce(new ApiError(503, { message: 'offline' }))
    .mockResolvedValueOnce({ messages: [{ id: 'first', type: 'user', content: 'Read this', timestamp: '2026-10-03T00:00:00Z' }] })
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  setComposerText('Later input')
  if (action === 'undo') {
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
    const confirm = await screen.findByRole('button', { name: 'Roll back conversation only' })
    await waitFor(() => expect(confirm).toBeEnabled())
    await act(async () => { fireEvent.click(confirm) })
  } else {
    const edit = screen.getByRole('button', { name: 'Edit and resend' })
    await waitFor(() => expect(edit).toBeEnabled())
    fireEvent.click(edit)
    setComposerText('Edited request')
    const editor = within(screen.getByTestId('user-message-editor'))
    await act(async () => { fireEvent.click(editor.getByRole('button', { name: 'Send' })) })
  }
  const content = action === 'undo' ? 'Read this' : 'Edited request'
  const retry = () => screen.getByRole('button', { name: 'Try again' })
  const recovered = () => expect(workspace.getQueue('a')).toMatchObject([{
    content, attachments: [original], paused: true, recoveredFromRewind: true,
  }])
  expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
  expect(history).toHaveBeenCalledOnce()
  recovered()
  expect(retry()).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Roll back conversation' })).toBeNull()
  expect(within(screen.getByTestId('pending-user-message')).getByRole('button', { name: 'Send' })).toBeDisabled()
  await act(async () => useTabStore.getState().setActiveTab('b'))
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  expect(screen.queryByTestId('pending-user-message')).toBeNull()
  await act(async () => useTabStore.getState().setActiveTab('a'))
  await act(async () => { fireEvent.click(retry()) })
  expect(history).toHaveBeenCalledTimes(2)
  recovered()
  expect(retry()).toBeEnabled()
  fireEvent.click(retry())
  expect(history).toHaveBeenCalledTimes(3)
  await act(async () => useTabStore.getState().setActiveTab('b'))
  await act(async () => finish({ messages: [] }))
  expect(useChatStore.getState().sessions.a?.messages).toEqual([])
  expect(useSessionStore.getState().sessions.find(session => session.id === 'a')?.messageCount).toBe(0)
  expect(getComposerText()).toBe('')
  await act(async () => useTabStore.getState().setActiveTab('a'))
  expect(screen.getByTestId('empty-session-hero')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  expect(getComposerText()).toBe('Later input')
  recovered()
  expect(within(screen.getByTestId('pending-user-message')).getByRole('button', { name: 'Send' })).toBeEnabled()
  expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
  expect(history).toHaveBeenCalledTimes(3)
  expect(send).not.toHaveBeenCalled()
  expect(prompts()).toEqual([])
})

it('keeps a refused paired edit separate from an attachment-only draft across tabs', async () => {
  onTestFinished(stubRangeGeometry())
  const { workspace, synchronized, prompts, original, send } = await openPairedSession()
  setComposerText('Later input')
  const edit = screen.getByRole('button', { name: 'Edit and resend' })
  await waitFor(() => expect(edit).toBeEnabled())
  fireEvent.click(edit)
  setComposerText('Edited request')
  const editor = within(screen.getByTestId('user-message-editor'))
  expect(editor.getByRole('textbox', { name: 'Edited message' })).toHaveTextContent('Edited request')
  await act(async () => { fireEvent.click(editor.getByRole('button', { name: 'Send' })) })
  expect(screen.getByTestId('empty-session-hero')).toBeInTheDocument()
  expect(send).toHaveReturnedWith(false)
  expect(getComposerText()).toBe('Later input')

  const later = { type: 'file' as const, name: 'later.ts', path: '/repo/later.ts' }
  act(() => useChatStore.getState().queueComposerPrefill('a', { mode: 'append', text: '', attachments: [later] }))
  setComposerText('')
  expect(workspace.getQueue('a')).toMatchObject([{
    content: 'Edited request', attachments: [original], paused: true, recoveredFromRewind: true,
  }])
  expect(workspace.getSessionDraft('a')).toMatchObject({ input: '', attachments: [later] })

  await act(async () => useTabStore.getState().setActiveTab('b'))
  expect(screen.queryByTestId('pending-user-message')).toBeNull()
  expect(screen.queryByTestId('composer-attachment-tray')).toBeNull()
  expect(getComposerText()).toBe('')
  await act(async () => useTabStore.getState().setActiveTab('a'))
  expect(send).toHaveBeenCalledOnce()
  expect(prompts()).toEqual([])

  synchronized.mockReturnValue(true)
  const row = screen.getByTestId('pending-user-message')
  expect(row).toHaveTextContent('Edited request')
  expect(row).toHaveTextContent('original.ts')
  expect(row).not.toHaveTextContent('later.ts')
  await act(async () => { fireEvent.click(within(row).getByRole('button', { name: 'Send' })) })
  expect(prompts()).toMatchObject([['a', { content: 'Edited request', attachments: [original] }]])
  expect(screen.queryByTestId('pending-user-message')).toBeNull()
  expect(getComposerText()).toBe('')
  const tray = screen.getByTestId('composer-attachment-tray')
  expect(tray).toHaveTextContent('later.ts')
  expect(tray).not.toHaveTextContent('original.ts')
  expect(workspace.getSessionDraft('a')).toMatchObject({ input: '', attachments: [later] })
  expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
  expect(sessionsApi.getFullHistory).toHaveBeenCalledOnce()
})
