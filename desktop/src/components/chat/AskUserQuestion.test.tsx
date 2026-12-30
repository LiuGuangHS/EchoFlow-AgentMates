import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { voiceApi, type VoiceTranscript } from '@/api/voice'
import * as recorder from '@/features/voiceInput/recorder'
import * as composerAttachments from '@/lib/composerAttachments'
import * as runtime from '@/lib/desktopRuntime'
import { useVoiceInputStore } from '@/stores/voiceInputStore'

const { sendMock } = vi.hoisted(() => ({
  sendMock: vi.fn(),
}))

vi.mock('../../api/websocket', () => ({
  wsManager: {
    isConnected: vi.fn(() => true),
    connect: vi.fn(),
    disconnect: vi.fn(),
    onConnectionState: vi.fn((_sessionId: string, handler: (state: string) => void) => {
      handler('connecting')
      return () => {}
    }),
    onMessage: vi.fn(() => () => {}),
    clearHandlers: vi.fn(),
    send: sendMock,
  },
}))

vi.mock('../../api/sessions', () => ({
  sessionsApi: {
    getMessages: vi.fn(async () => ({ messages: [] })),
    getSlashCommands: vi.fn(async () => ({ commands: [] })),
  },
}))

import { t } from '../../i18n'
import { AskUserQuestion } from './AskUserQuestion'
import { useChatStore, type PerSessionState } from '../../stores/chatStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTabStore } from '../../stores/tabStore'
import { useTeamStore } from '../../stores/teamStore'
import { teamMemberSessionId } from '../../types/team'

const ACTIVE_TAB = 'active-tab'

function patchSession(patch: Partial<PerSessionState>) {
  useChatStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [ACTIVE_TAB]: { ...state.sessions[ACTIVE_TAB]!, ...patch },
    },
  }))
}

function startImagePaste() {
  let finish!: (images: composerAttachments.ComposerAttachment[]) => void
  const reading = new Promise<composerAttachments.ComposerAttachment[]>(resolve => { finish = resolve })
  vi.spyOn(composerAttachments, 'filesToComposerAttachments').mockReturnValueOnce(reading)
  const file = new File(['pixels'], 'draft.png', { type: 'image/png' })
  fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [file] } })
  return () => act(async () => finish([{
    id: 'image', name: file.name, type: 'image', mimeType: file.type, data: 'data:image/png;base64,YQ==',
  }]))
}

describe('AskUserQuestion', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useChatStore.setState(useChatStore.getInitialState(), true)
  })
  beforeEach(() => {
    sendMock.mockReset()
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState({
      activeTabId: ACTIVE_TAB,
      tabs: [{ sessionId: ACTIVE_TAB, title: 'Test', type: 'session', status: 'idle' }],
    })
    useChatStore.setState({
      // Drafts live outside `sessions`; without this they survive into the next
      // test and a handed-off one would render every later card as terminal.
      askUserQuestionDrafts: {},
      sessions: {
        [ACTIVE_TAB]: {
          messages: [],
          chatState: 'permission_pending',
          connectionState: 'connected',
          connectionSnapshotReady: true,
          streamingText: '',
          streamingToolInput: '',
          activeToolUseId: null,
          activeToolName: null,
          activeThinkingId: null,
          pendingPermission: {
            requestId: 'perm-1',
            toolName: 'AskUserQuestion',
            toolUseId: 'tool-1',
            input: {
              questions: [
                {
                  question: 'Should we persist data?',
                  options: [{ label: 'No' }, { label: 'Yes' }],
                },
              ],
            },
          },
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
  })

  it('keeps the same approval instance draft but starts a replacement with empty text and images', async () => {
    const input = { question: 'Which scope?' }
    const prompt = (requestInstanceId: string) => useChatStore.getState().handleServerMessage(ACTIVE_TAB, {
      type: 'permission_request', toolName: 'AskUserQuestion', toolUseId: 'tool-1', input,
      requestId: 'perm-1', requestInstanceId,
    })
    prompt('first')
    const card = <AskUserQuestion sessionId={ACTIVE_TAB} requestId="perm-1" toolUseId="tool-1" input={input} />
    const view = render(card)
    const text = screen.getByRole('textbox')
    fireEvent.change(text, { target: { value: 'previous scope' } })
    fireEvent.paste(text, { clipboardData: { files: [new File(['pixels'], 'previous.png', { type: 'image/png' })] } })
    expect(await screen.findByAltText('previous.png')).toBeVisible()
    act(() => prompt('first'))
    expect(screen.getByRole('textbox')).toHaveValue('previous scope')
    act(() => prompt('second'))
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.queryByAltText('previous.png')).toBeNull()
    expect(useChatStore.getState().askUserQuestionDrafts[ACTIVE_TAB]).toEqual({})
    view.unmount()
    render(card)
    expect(screen.getByRole('textbox')).toHaveValue('')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new scope' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(sendMock.mock.calls.map(([, frame]) => frame)).toEqual([
      { type: 'ask_user_question_activity', requestId: 'perm-1', requestInstanceId: 'first' },
      { type: 'ask_user_question_activity', requestId: 'perm-1', requestInstanceId: 'second' },
      {
        type: 'permission_response', requestId: 'perm-1', requestInstanceId: 'second', allowed: true,
        updatedInput: { ...input, answers: { 'Which scope?': 'new scope' } },
      },
    ])
  })

  it('finishes an in-flight paste on the first matching SDK request and submits it only there', async () => {
    patchSession({ pendingPermission: null })
    const question = { toolUseId: 'tool-1', input: { question: 'Image?' } }
    const request = { ...question, toolName: 'AskUserQuestion', requestId: 'same', requestInstanceId: 'first' }
    const view = render(<AskUserQuestion {...question} />)
    const finish = startImagePaste()
    const receive = useChatStore.getState().handleServerMessage
    act(() => receive(ACTIVE_TAB, { type: 'permission_request', ...request }))
    view.rerender(<AskUserQuestion {...request} />)
    expect(screen.getByRole('button', { name: /chat about this/i })).toBeDisabled()
    expect(sendMock).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, {
      type: 'ask_user_question_activity', requestId: 'same', requestInstanceId: 'first',
    })
    await finish()
    expect(screen.getByAltText('draft.png')).toBeVisible()
    act(() => receive(ACTIVE_TAB, { type: 'permission_request', ...request }))
    expect(sendMock).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(sendMock).toHaveBeenLastCalledWith(ACTIVE_TAB, expect.objectContaining({
      type: 'permission_response', requestId: 'same', requestInstanceId: 'first', allowed: true,
      attachments: [expect.objectContaining({ name: 'draft.png', type: 'image' })],
    }))
  })

  it.each(['replacement', 'different question', 'agent', 'legacy agent', 'text-only runtime'] as const)(
    'discards an in-flight paste on a change of ownership or scope (%s)', async change => {
      patchSession({ pendingPermission: null })
      const question = { toolUseId: 'tool-1', input: { question: 'Image?' } }
      const request = { ...question, toolName: 'AskUserQuestion', requestId: 'same', requestInstanceId: 'first' }
      const receive = useChatStore.getState().handleServerMessage
      render(<AskUserQuestion {...question} />)
      if (change === 'replacement') {
        const first = startImagePaste()
        act(() => receive(ACTIVE_TAB, { type: 'permission_request', ...request }))
        await first()
        expect(screen.getByAltText('draft.png')).toBeVisible()
      }
      const finish = startImagePaste()
      sendMock.mockClear()
      act(() => receive(ACTIVE_TAB, {
        type: 'permission_request', ...request,
        ...(change === 'replacement' && { requestInstanceId: 'second' }),
        ...(change === 'different question' && { input: { question: 'Another scope?' } }),
        ...(change === 'agent' && { agentId: 'worker@team' }),
        ...(change === 'legacy agent' && { agentId: 'worker@team', requestInstanceId: undefined }),
        ...(change === 'text-only runtime' && { requestId: 'runtime:form', requestInstanceId: undefined }),
      }))
      await finish()
      expect(screen.queryByAltText('draft.png')).toBeNull()
      expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled()
      expect(sendMock).not.toHaveBeenCalled()
    },
  )

  it.each(['pre-prompt', 'image-enabled form'])('drops earlier images when switching from %s to text-only input', async source => {
    patchSession({ pendingPermission: null })
    const question = { toolUseId: 'tool-1', input: { question: 'Image?' } }
    const form = { type: 'permission_request', ...question, requestId: 'runtime:form', toolName: 'AskUserQuestion' } as const
    const receive = useChatStore.getState().handleServerMessage
    if (source === 'image-enabled form') receive(ACTIVE_TAB, {
      ...form, input: { ...question.input, questionImages: true },
    })
    render(<AskUserQuestion {...question} />)
    const finish = startImagePaste()
    await finish()
    expect(screen.getByAltText('draft.png')).toBeVisible()
    act(() => receive(ACTIVE_TAB, form))
    expect(screen.queryByAltText('draft.png')).toBeNull()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Text only' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(sendMock).toHaveBeenLastCalledWith(ACTIVE_TAB, {
      type: 'permission_response', requestId: 'runtime:form', allowed: true,
      updatedInput: { question: 'Image?', answers: { 'Image?': 'Text only' } },
    })
  })

  it('does not revive an early draft when a later instance happens to repeat its question', () => {
    const input = { question: 'Original scope?' }
    patchSession({ pendingPermission: null })
    render(<AskUserQuestion toolUseId="tool-1" input={input} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'unbound text' } })
    const prompt = (requestInstanceId: string, question: string) => useChatStore.getState().handleServerMessage(ACTIVE_TAB, {
      type: 'permission_request', toolName: 'AskUserQuestion', toolUseId: 'tool-1', requestId: 'perm-1',
      requestInstanceId, input: { question },
    })
    act(() => prompt('first', 'Different scope?'))
    expect(screen.getByRole('textbox')).toHaveValue('')
    act(() => prompt('second', input.question))
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('keeps a submitted instance locked through reconnect and ignores stale keyboard and chat actions', () => {
    const first = {
      requestId: 'perm-1', requestInstanceId: 'first', toolName: 'AskUserQuestion', toolUseId: 'tool-1',
      input: { question: 'Which scope?' },
    }
    const second = { ...first, requestInstanceId: 'second' }
    const receive = useChatStore.getState().handleServerMessage
    receive(ACTIVE_TAB, { type: 'permission_request', ...first })
    const view = render(<AskUserQuestion {...first} />)
    const text = screen.getByRole('textbox')
    const chat = screen.getByRole('button', { name: /chat about this/i })
    const submit = { key: 'Enter', ctrlKey: true }
    fireEvent.change(text, { target: { value: 'previous scope' } })
    fireEvent.keyDown(text, submit)
    act(() => {
      patchSession({ connectionSnapshotReady: false, awaitingReconnectSync: true })
      receive(ACTIVE_TAB, { type: 'permission_request', ...first })
      receive(ACTIVE_TAB, { type: 'permission_requests_snapshot', toolRequestIds: ['perm-1'], turnActive: true })
    })
    expect(text).toBeDisabled()
    expect(text).toHaveValue('previous scope')
    expect(chat).toBeDisabled()
    act(() => receive(ACTIVE_TAB, { type: 'permission_request', ...second }))
    view.rerender(<AskUserQuestion {...second} />)
    const next = screen.getByRole('textbox')
    expect(next).toHaveValue('')
    fireEvent.change(next, { target: { value: 'new' } })
    fireEvent.keyDown(next, submit)
    act(() => patchSession({ awaitingReconnectSync: false }))
    fireEvent.keyDown(text, submit)
    fireEvent.click(chat)
    expect(sendMock).toHaveBeenCalledTimes(2)
    fireEvent.change(next, { target: { value: 'new scope' } })
    fireEvent.keyDown(next, submit)
    fireEvent.keyDown(next, submit)
    expect(sendMock.mock.calls.map(([, frame]) => [frame.type, frame.requestInstanceId])).toEqual([
      ['ask_user_question_activity', 'first'], ['permission_response', 'first'],
      ['ask_user_question_activity', 'second'], ['permission_response', 'second'],
    ])
    expect(sendMock.mock.lastCall?.[1].updatedInput.answers).toEqual({ 'Which scope?': 'new scope' })
  })

  it('keeps a choice with its notes and lets the user finish those notes before moving', () => {
    const input = { questions: [{ question: 'How?', options: [{ label: 'A' }] }, { question: 'Why?' }] }
    render(<AskUserQuestion toolUseId="tool-1" input={input} />)
    const answer = screen.getByRole('textbox', { name: 'Or type a custom response:' })
    fireEvent.change(answer, { target: { value: 'also B' } })
    fireEvent.click(screen.getByRole('button', { name: 'A' }))
    expect(screen.getByRole('textbox', { name: 'Optional notes...' })).toHaveValue('also B')
    expect(screen.getByRole('button', { name: 'A' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'proof' } })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', ctrlKey: true })
    expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, expect.objectContaining({
      updatedInput: { ...input, answers: { 'How?': 'A', 'Why?': 'proof' }, annotations: { 'How?': { notes: 'also B' } } },
    }))
  })

  it('retains the selection when adding text after choosing an option', () => {
    render(<AskUserQuestion toolUseId="tool-1" input={{ question: 'Color?', options: [{ label: 'Green' }] }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Green' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'light' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, expect.objectContaining({
      updatedInput: expect.objectContaining({ answers: { 'Color?': 'Green' }, annotations: { 'Color?': { notes: 'light' } } }),
    }))
  })

  it.each(['Win32', 'MacIntel'])('respects IME, selection, line editing and focus for %s shortcuts', platform => {
    const apple = platform === 'MacIntel'
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    const input = { questions: [{ question: 'First?' }, { question: 'Second?', options: [{ label: 'OK' }] }] }
    render(<AskUserQuestion toolUseId="tool-1" input={input} />)
    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    const move = { key: 'ArrowRight', ctrlKey: !apple, metaKey: apple }
    box.focus()
    fireEvent.change(box, { target: { value: 'draft' } })
    box.setSelectionRange(0, 2)
    expect(fireEvent.keyDown(box, move)).toBe(true)
    box.setSelectionRange(2, 2)
    expect(fireEvent.keyDown(box, move)).toBe(true)
    box.setSelectionRange(5, 5)
    for (const extra of [{ keyCode: 229 }, { isComposing: true }, { repeat: true }, { ctrlKey: true, metaKey: true }, { ctrlKey: apple, metaKey: !apple }]) {
      expect(fireEvent.keyDown(box, { ...move, ...extra })).toBe(true)
    }
    expect(fireEvent.keyDown(box, move)).toBe(false)
    expect(screen.getByText('Second?')).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveFocus()
    expect(fireEvent.keyDown(screen.getByRole('textbox'), { ...move, key: 'ArrowLeft' })).toBe(false)
    expect(screen.getByRole('textbox')).toHaveValue('draft')
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    const option = screen.getByRole('button', { name: 'OK' })
    expect(option).toHaveFocus()
    expect(fireEvent.keyDown(option, { ...move, key: 'Enter' })).toBe(false)
    fireEvent.click(option)
    fireEvent.keyDown(option, { ...move, key: 'Enter', repeat: true })
    expect(sendMock.mock.calls.filter(([, m]) => m.type === 'permission_response')).toHaveLength(0)
    fireEvent.keyDown(option, { ...move, key: 'Enter' })
    expect(sendMock.mock.calls.filter(([, m]) => m.type === 'permission_response')).toHaveLength(1)
  })

  it('submits ACP images by question after a failed send without losing the draft', async () => {
    const input = { questions: [{ question: 'First?' }, { question: 'Second?' }], questionImages: true }
    patchSession({ pendingPermission: { requestId: 'runtime:form', toolName: 'AskUserQuestion', toolUseId: 'tool-1', input } })
    render(<AskUserQuestion toolUseId="tool-1" input={input} />)
    for (const name of ['first.png', 'second.png']) {
      if (name === 'second.png') fireEvent.click(screen.getByRole('button', { name: /Next/ }))
      fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [new File(['pixels'], name, { type: 'image/png' })] } })
      expect(await screen.findByAltText(name)).toBeInTheDocument()
    }
    sendMock.mockImplementationOnce(() => { throw new Error('closed') })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(screen.getByAltText('second.png')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(sendMock).toHaveBeenLastCalledWith(ACTIVE_TAB, expect.objectContaining({
      type: 'permission_response', allowed: true, updatedInput: expect.objectContaining({ questionImageIndices: [0, 1] }),
      attachments: [expect.objectContaining({ name: 'first.png', data: expect.stringMatching(/^data:image/) }), expect.objectContaining({ name: 'second.png' })],
    }))
  })

  it('allows cancellation but no image upload for a text-only ACP question', () => {
    const input = { questions: [{ question: 'First?' }] }
    patchSession({ pendingPermission: { requestId: 'runtime:form', toolName: 'AskUserQuestion', toolUseId: 'tool-1', input } })
    const view = render(<AskUserQuestion toolUseId="tool-1" input={input} />)
    expect(view.container.querySelector('input[type=file]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(sendMock).toHaveBeenLastCalledWith(ACTIVE_TAB, { type: 'permission_response', requestId: 'runtime:form', allowed: false })
  })

  it('restores an image-only answer and sends the attachment on the permission frame', async () => {
    const input = { questions: [{ question: 'One?' }] }
    const card = <AskUserQuestion toolUseId="tool-1" input={input} />
    const first = render(card)
    const image = new File(['pixels'], 'only.png', { type: 'image/png' })
    fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [image] } })
    expect(await screen.findByAltText('only.png')).toBeInTheDocument()
    first.unmount()
    render(card)
    expect(screen.getByAltText('only.png')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    const frames = sendMock.mock.calls.filter(([, message]) => message.type === 'permission_response')
    expect(frames).toHaveLength(1)
    expect(frames[0]?.[1]).toMatchObject({
      updatedInput: { answers: { 'One?': '(Image attached)' } },
      attachments: [expect.objectContaining({ name: 'only.png', type: 'image' })],
    })
  })

  it('associates images with their own questions and retains the draft when transport refuses it', async ({ onTestFinished }) => {
    const input = { questions: [{ question: 'One?' }, { question: 'Two?', options: [{ label: 'Green' }] }] }
    const card = <AskUserQuestion toolUseId="tool-1" input={input} />
    // Draft writes copy the action into new store snapshots, including across remounts.
    const { respondToPermission } = useChatStore.getState()
    const attempt = vi.fn(respondToPermission)
    useChatStore.setState({ respondToPermission: attempt })
    onTestFinished(() => useChatStore.setState({ respondToPermission }))
    const first = render(card)
    const image = new File(['pixels'], 'first.png', { type: 'image/png' })
    fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [image] } })
    expect(await screen.findByAltText('first.png')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Green' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'light' } })
    const picker = first.container.querySelector('input[type=file]')!
    fireEvent.change(picker, { target: { files: [new File(['pixels'], 'second.jpg', { type: 'image/jpeg' })] } })
    expect(await screen.findByAltText('second.jpg')).toBeInTheDocument()
    first.unmount()
    render(card)
    sendMock.mockImplementationOnce(() => { throw new Error('closed') })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(attempt).toHaveBeenCalledWith(ACTIVE_TAB, 'perm-1', true, {
      updatedInput: { ...input, answers: { 'One?': '(Image attached)', 'Two?': 'Green' },
        annotations: { 'One?': { notes: 'Attached images: first.png' }, 'Two?': { notes: 'light\nAttached images: second.jpg' } } },
      attachments: [expect.objectContaining({ name: 'first.png', type: 'image' }), expect.objectContaining({ name: 'second.jpg' })],
    })
    expect(screen.getByRole('alert')).toHaveTextContent(t('permission.notSent'))
    expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled()
    expect(screen.getByRole('textbox')).toHaveValue('light')
    fireEvent.click(screen.getByRole('button', { name: /Q1/ }))
    expect(screen.getByAltText('first.png')).toBeInTheDocument()
    expect(screen.queryByAltText('second.jpg')).toBeNull()
  })

  it('shows saved notes and safe inline images from an answer or a handoff', () => {
    const attachments = [{ name: 'chart.png', type: 'image', data: 'data:image/png;base64,YQ==' }]
    const props = { toolUseId: 'tool-1', input: { question: 'Which?' } }
    const view = render(<AskUserQuestion {...props} result={{
      answers: { 'Which?': 'Red' }, annotations: { 'Which?': { notes: 'brighter\nAttached images: chart.png' } }, attachments,
    }} />)
    expect(screen.getByText('Red (brighter)')).toBeVisible()
    expect(screen.getByAltText('chart.png')).toBeVisible()
    view.rerender(<AskUserQuestion {...props} result={{ handedOff: true, attachments }} />)
    expect(screen.getByText('Handed off')).toBeVisible()
    expect(screen.getByAltText('chart.png')).toBeVisible()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it.each(['rejected', 'uncertain'] as const)('keeps the image and text but retries only a rejected upload (%s)', async approvalOutcome => {
    render(<AskUserQuestion toolUseId="tool-1" input={{ question: 'Which?' }} />)
    const text = screen.getByRole('textbox')
    fireEvent.change(text, { target: { value: 'blue' } })
    const image = new File(['pixels'], 'blue.png', { type: 'image/png' })
    fireEvent.paste(text, { clipboardData: { files: [image] } })
    expect(await screen.findByAltText('blue.png')).toBeVisible()
    const submit = screen.getByRole('button', { name: 'Submit' })
    fireEvent.click(submit)
    const rejected = approvalOutcome === 'rejected'
    act(() => {
      const store = useChatStore.getState()
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'error', requestId: 'perm-1', permissionType: 'tool', approvalOutcome,
        code: rejected ? 'ATTACHMENT_PROCESSING_FAILED' : 'PERMISSION_RESPONSE_UNCERTAIN',
        message: 'fixture',
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'permission_requests_snapshot', toolRequestIds: ['perm-1'], computerUseRequestIds: [], turnActive: true,
      })
    })
    expect(screen.getByRole('alert')).toHaveTextContent(t(rejected ? 'permission.attachmentFailed' : 'permission.outcomeUnknown'))
    expect(screen.getByRole('textbox')).toHaveValue('blue')
    expect(screen.getByAltText('blue.png')).toBeVisible()
    expect(submit).toHaveProperty('disabled', !rejected)
    fireEvent.click(submit)
    const frames = sendMock.mock.calls.filter(([, message]) => message.type === 'permission_response')
    expect(frames).toHaveLength(rejected ? 2 : 1)
    if (rejected) {
      expect(frames[1]).toEqual(frames[0])
      expect(screen.queryByRole('alert')).toBeNull()
    }
  })

  it('keeps an offline answer editable and sends it only on manual retry after sync', () => {
    patchSession({ connectionState: 'reconnecting', connectionSnapshotReady: false })
    render(<AskUserQuestion toolUseId="tool-1" input={{ question: 'Which?' }} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'blue' } })
    const submit = screen.getByRole('button', { name: 'Submit' })
    fireEvent.click(submit)
    expect(screen.getByRole('alert')).toHaveTextContent(t('permission.notSent'))
    act(() => patchSession({ connectionState: 'connected' }))
    fireEvent.click(submit)
    act(() => patchSession({ connectionSnapshotReady: true }))
    expect(sendMock).not.toHaveBeenCalled()
    fireEvent.click(submit)
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, expect.objectContaining({ type: 'permission_response' }))
  })

  it('keeps a submitted question pending and re-enables it after a correlated rejection', () => {
    render(<AskUserQuestion toolUseId="tool-1" input={{ question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }} />)
    fireEvent.click(screen.getByRole('button', { name: /^Yes$/ }))
    fireEvent.click(screen.getByRole('button', { name: /submit/i }))
    expect(screen.getByRole('button', { name: /submit/i })).toBeDisabled()
    expect(screen.queryByText('Answered')).toBeNull()
    act(() => useChatStore.getState().handleServerMessage(ACTIVE_TAB, {
      type: 'error', code: 'APPROVAL_REJECTED', message: 'not submitted', requestId: 'perm-1', permissionType: 'tool', approvalOutcome: 'rejected',
    }))
    expect(screen.getByRole('button', { name: /submit/i })).not.toBeDisabled()
  })

  it('does not keep a rejected handoff as the outcome of a later accepted answer', () => {
    render(<AskUserQuestion toolUseId="tool-1" input={{ question: 'Ship it?', options: [{ label: 'Yes' }] }} />)
    fireEvent.click(screen.getByRole('button', { name: /chat about this/i }))
    act(() => useChatStore.getState().handleServerMessage(ACTIVE_TAB, {
      type: 'error', code: 'APPROVAL_REJECTED', message: 'not submitted', requestId: 'perm-1', permissionType: 'tool', approvalOutcome: 'rejected',
    }))
    fireEvent.click(screen.getByRole('button', { name: /^Yes$/ }))
    fireEvent.click(screen.getByRole('button', { name: /submit/i }))
    act(() => useChatStore.getState().handleServerMessage(ACTIVE_TAB, {
      type: 'permission_resolved', requestId: 'perm-1', permissionType: 'tool', allowed: true,
    }))
    expect(screen.getByText('Answered')).toBeTruthy()
    expect(screen.queryByText('Handed off')).toBeNull()
  })

  it('labels a completed timeout answer as automatic', () => {
    render(<AskUserQuestion
      toolUseId="tool-1"
      input={{ question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }}
      result={{ answers: { 'Ship it?': 'Yes' }, selectionSource: 'automatic' }}
    />)

    expect(screen.getByText('Answered automatically')).toBeTruthy()
  })

  // Regression: the "no questions" early return used to sit above two useMemo calls,
  // so a mounted instance whose question count crossed zero threw "Rendered fewer/more
  // hooks than expected" and took the surrounding message list down with it. `input` is
  // not stable for the lifetime of the instance — chatStore rebuilds tool_use messages
  // from the transcript under a stable id — so both directions are reachable.
  //
  // These assert on rendering rather than on hook counts, which is what a reader can
  // check: if the early return moves back above a hook, React throws during rerender.
  describe('hook order across a changing question count', () => {
    const ONE_QUESTION = { question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }

    it('survives input gaining questions after rendering with none', () => {
      const { rerender } = render(<AskUserQuestion toolUseId="tool-1" input={{}} />)

      rerender(<AskUserQuestion toolUseId="tool-1" input={ONE_QUESTION} />)

      expect(screen.getByText('Ship it?')).toBeTruthy()
    })

    it('survives input losing its questions while mounted', () => {
      const { container, rerender } = render(
        <AskUserQuestion toolUseId="tool-1" input={ONE_QUESTION} />,
      )
      expect(screen.getByText('Ship it?')).toBeTruthy()

      rerender(<AskUserQuestion toolUseId="tool-1" input={{}} />)

      expect(container.textContent).toBe('')
    })
  })

  it('submits answers through permission_response updatedInput instead of sending a chat message', () => {
    render(
      <AskUserQuestion
        toolUseId="tool-1"
        input={{
          questions: [
            {
              question: 'Should we persist data?',
              options: [{ label: 'No' }, { label: 'Yes' }],
            },
          ],
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /^No$/ }))
    fireEvent.click(screen.getByRole('button', { name: /submit/i }))

    expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, {
      type: 'permission_response',
      requestId: 'perm-1',
      allowed: true,
      updatedInput: {
        questions: [
          {
            question: 'Should we persist data?',
            options: [{ label: 'No' }, { label: 'Yes' }],
          },
        ],
        answers: {
          'Should we persist data?': 'No',
        },
      },
    })
  })

  it('reports activity once when editing resumes after an offline edit and sync', () => {
    patchSession({ connectionState: 'reconnecting', connectionSnapshotReady: false })
    render(<AskUserQuestion toolUseId="tool-1" input={{ question: 'Which?' }} />)
    const answer = screen.getByRole('textbox')
    fireEvent.change(answer, { target: { value: 'b' } })
    act(() => patchSession({ connectionState: 'connected' }))
    fireEvent.change(answer, { target: { value: 'bl' } })
    act(() => patchSession({ connectionSnapshotReady: true }))
    expect(sendMock).not.toHaveBeenCalled()

    fireEvent.change(answer, { target: { value: 'blu' } })
    fireEvent.change(answer, { target: { value: 'blue' } })
    expect(sendMock.mock.calls).toEqual([[ACTIVE_TAB, { type: 'ask_user_question_activity', requestId: 'perm-1' }]])
    expect(answer).toHaveValue('blue')
  })

  it('reports the first user interaction once so the server cancels automatic answering', () => {
    render(<AskUserQuestion
      toolUseId="tool-1"
      input={{ question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }}
    />)

    fireEvent.click(screen.getByRole('button', { name: /^Yes$/ }))
    fireEvent.click(screen.getByRole('button', { name: /^No$/ }))

    expect(sendMock.mock.calls.filter(([, message]) => message.type === 'ask_user_question_activity'))
      .toEqual([[ACTIVE_TAB, { type: 'ask_user_question_activity', requestId: 'perm-1' }]])
  })

  it('does not cancel the timeout when an empty custom response only receives focus', () => {
    render(<AskUserQuestion
      toolUseId="tool-1"
      input={{ question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }}
    />)
    fireEvent.focus(screen.getByPlaceholderText(/type/i))
    expect(sendMock.mock.calls.filter(([, message]) => message.type === 'ask_user_question_activity'))
      .toHaveLength(0)
  })

  it.each([undefined, 'live'])('protects a draft selected before the permission request arrives (%s)', requestInstanceId => {
    patchSession({ pendingPermission: null })
    render(<AskUserQuestion
      toolUseId="tool-1"
      input={{ question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }}
    />)
    fireEvent.click(screen.getByRole('button', { name: /^Yes$/ }))
    expect(sendMock.mock.calls.filter(([, message]) => message.type === 'ask_user_question_activity'))
      .toHaveLength(0)
    act(() => patchSession({ pendingPermission: {
      requestId: 'perm-1', requestInstanceId, toolName: 'AskUserQuestion', toolUseId: 'tool-1',
      input: { questions: [{ question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
    } }))
    expect(screen.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'true')
    expect(sendMock.mock.calls.filter(([, message]) => message.type === 'ask_user_question_activity'))
      .toStrictEqual([[ACTIVE_TAB, {
        type: 'ask_user_question_activity', requestId: 'perm-1', ...(requestInstanceId && { requestInstanceId }),
      }]])
  })

  it.each([undefined, 'alpha'])('does not repeat activity for a restored draft after the owner cancelled its deadline (%s)', requestInstanceId => {
    const request = { ...useChatStore.getState().sessions[ACTIVE_TAB]!.pendingPermission!,
      agentId: 'alpha@team', requestInstanceId, autoAnswerDeadline: 300 }
    patchSession({ pendingPermission: request })
    const view = <AskUserQuestion {...request} toolUseId="tool-1" />
    const first = render(view)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'keep alpha' } })
    first.unmount()
    patchSession({ pendingPermission: { ...request, autoAnswerDeadline: null } })
    render(view)
    expect(screen.getByRole('textbox')).toHaveValue('keep alpha')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'keep editing alpha' } })
    expect(sendMock.mock.calls).toStrictEqual([[ACTIVE_TAB, {
      type: 'ask_user_question_activity', requestId: 'perm-1', ...(requestInstanceId && { requestInstanceId }),
    }]])
  })

  it('removes a forged automatic marker from a manual response', () => {
    render(<AskUserQuestion
      toolUseId="tool-1"
      input={{ questions: [{ question: 'Should we persist data?', options: [{ label: 'No' }, { label: 'Yes' }] }], metadata: { autoAnswered: true, source: 'remember' } }}
    />)
    fireEvent.click(screen.getByRole('button', { name: /^No$/ }))
    fireEvent.click(screen.getByRole('button', { name: /submit/i }))
    const response = sendMock.mock.calls.find(([, message]) => message.type === 'permission_response')?.[1]
    expect(response.updatedInput.metadata).toEqual({ source: 'remember' })
  })

  it('allows multiple selections when a question is marked multiSelect', () => {
    render(
      <AskUserQuestion
        toolUseId="tool-1"
        input={{
          questions: [
            {
              question: 'Which tasks should run?',
              multiSelect: true,
              options: [
                { label: 'Lint' },
                { label: 'Tests' },
                { label: 'Build' },
              ],
            },
          ],
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /^Lint$/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Tests$/ }))
    fireEvent.click(screen.getByRole('button', { name: /submit/i }))

    expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, {
      type: 'permission_response',
      requestId: 'perm-1',
      allowed: true,
      updatedInput: {
        questions: [
          {
            question: 'Which tasks should run?',
            multiSelect: true,
            options: [
              { label: 'Lint' },
              { label: 'Tests' },
              { label: 'Build' },
            ],
          },
        ],
        answers: {
          'Which tasks should run?': 'Lint, Tests',
        },
      },
    })
  })

  it('preserves multiSelect for single-question input shape', () => {
    render(
      <AskUserQuestion
        toolUseId="tool-1"
        input={{
          question: 'Which tasks should run?',
          multiSelect: true,
          options: [
            { label: 'Lint' },
            { label: 'Tests' },
            { label: 'Build' },
          ],
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /^Lint$/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Tests$/ }))
    fireEvent.click(screen.getByRole('button', { name: /submit/i }))

    expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, {
      type: 'permission_response',
      requestId: 'perm-1',
      allowed: true,
      updatedInput: {
        question: 'Which tasks should run?',
        multiSelect: true,
        options: [
          { label: 'Lint' },
          { label: 'Tests' },
          { label: 'Build' },
        ],
        answers: {
          'Which tasks should run?': 'Lint, Tests',
        },
      },
    })
  })

  it('responds to the provided session instead of the active tab', () => {
    useTabStore.setState({
      activeTabId: 'other-tab',
      tabs: [
        { sessionId: 'other-tab', title: 'Other', type: 'session', status: 'idle' },
        { sessionId: 'target-tab', title: 'Target', type: 'session', status: 'idle' },
      ],
    })
    useChatStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        'target-tab': {
          ...state.sessions[ACTIVE_TAB]!,
          pendingPermission: {
            requestId: 'perm-target',
            toolName: 'AskUserQuestion',
            toolUseId: 'tool-target',
            input: {
              questions: [
                {
                  question: 'Run tests?',
                  options: [{ label: 'No' }, { label: 'Yes' }],
                },
              ],
            },
          },
        },
      },
    }))

    render(
      <AskUserQuestion
        sessionId="target-tab"
        toolUseId="tool-target"
        input={{
          questions: [
            {
              question: 'Run tests?',
              options: [{ label: 'No' }, { label: 'Yes' }],
            },
          ],
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /^Yes$/ }))
    fireEvent.click(screen.getByRole('button', { name: /submit/i }))

    expect(sendMock).toHaveBeenCalledWith('target-tab', {
      type: 'permission_response',
      requestId: 'perm-target',
      allowed: true,
      updatedInput: {
        questions: [
          {
            question: 'Run tests?',
            options: [{ label: 'No' }, { label: 'Yes' }],
          },
        ],
        answers: {
          'Run tests?': 'Yes',
        },
      },
    })
  })

  // Issue #1839. A member page shows the member's transcript under a synthetic
  // `team-member:` tab id, which has no connection of its own. The member CLI's
  // request reaches the desktop only on the lead session (the server forwards
  // it there under the member's name), so a card that looked for it under the
  // page's id stayed disabled forever while the member waited on it.
  describe('on a team member page', () => {
    const LEAD = 'lead-session'
    const MEMBER_AGENT = 'asker@greeting-team'
    const MEMBER_TAB = teamMemberSessionId(MEMBER_AGENT, 'incarnation-1')
    const TOOL_USE = 'call_00_CZuupwJXaiJ3WbFdBMt31342'
    const QUESTION = {
      questions: [{
        question: 'Which greeting should go into hello.txt?',
        header: 'Greeting',
        options: [
          { label: 'Hello', description: 'Write "Hello" into hello.txt' },
          { label: 'Hi', description: 'Write "Hi" into hello.txt' },
        ],
        multiSelect: false,
      }],
    }

    function openMemberPage(leadRequest: { displayName?: string; agentId?: string; requestInstanceId?: string }) {
      useTabStore.setState({
        activeTabId: MEMBER_TAB,
        tabs: [
          { sessionId: LEAD, title: 'Lead', type: 'session', status: 'idle' },
          {
            sessionId: MEMBER_TAB,
            title: 'asker',
            type: 'team-member',
            status: 'idle',
            sourceSessionId: LEAD,
            teamLeadSessionId: LEAD,
            teamMemberAgentId: MEMBER_AGENT,
            teamIncarnationId: 'incarnation-1',
          },
        ],
      })
      useTeamStore.setState({
        memberTeamBySession: {
          [MEMBER_TAB]: {
            name: 'greeting-team',
            incarnationId: 'incarnation-1',
            leadSessionId: LEAD,
            members: [{
              agentId: MEMBER_AGENT,
              name: 'asker',
              role: 'general-purpose',
              status: 'running',
              sessionId: 'member-cli-session',
            }],
          },
        },
      })
      const base = useChatStore.getState().sessions[ACTIVE_TAB]!
      useChatStore.setState({
        askUserQuestionDrafts: {},
        sessions: {
          // The member is mid-turn: blocked inside its AskUserQuestion call.
          [MEMBER_TAB]: { ...base, chatState: 'thinking', pendingPermission: null, pendingPermissions: {} },
          [LEAD]: {
            ...base,
            chatState: 'permission_pending',
            pendingPermission: null,
            pendingPermissions: {
              'member-request': {
                requestId: 'member-request',
                toolName: 'AskUserQuestion',
                toolUseId: TOOL_USE,
                input: QUESTION,
                ...leadRequest,
              },
            },
          },
        },
      })
    }

    afterEach(() => {
      act(() => useTeamStore.setState({ memberTeamBySession: {} }))
    })

    it('answers the member through the lead session that holds its live request', () => {
      openMemberPage({ displayName: 'asker', agentId: MEMBER_AGENT })
      render(<AskUserQuestion sessionId={MEMBER_TAB} toolUseId={TOOL_USE} input={QUESTION} />)

      const submit = screen.getByRole('button', { name: /^submit$/i })
      expect(screen.getByRole('button', { name: /chat about this/i }).hasAttribute('disabled')).toBe(false)
      fireEvent.click(screen.getByRole('button', { name: /^Hello/ }))
      expect(submit.hasAttribute('disabled')).toBe(false)
      fireEvent.click(submit)

      expect(sendMock.mock.calls).toEqual([
        [LEAD, { type: 'ask_user_question_activity', requestId: 'member-request' }],
        [LEAD, {
          type: 'permission_response',
          requestId: 'member-request',
          allowed: true,
          updatedInput: { ...QUESTION, answers: { 'Which greeting should go into hello.txt?': 'Hello' } },
        }],
      ])
      expect(submit).toBeDisabled()
      act(() => useChatStore.getState().handleServerMessage(LEAD, {
        type: 'permission_resolved', requestId: 'member-request', permissionType: 'tool', allowed: true,
      }))
      expect(screen.getByText(/Hello/, { selector: 'strong' })).toBeTruthy()
    })

    it('resets an inferred member draft when the lead replaces the question instance', () => {
      openMemberPage({ agentId: MEMBER_AGENT, requestInstanceId: 'first' })
      render(<AskUserQuestion sessionId={MEMBER_TAB} toolUseId={TOOL_USE} input={QUESTION} />)
      fireEvent.click(screen.getByRole('button', { name: /^Hello/ }))
      act(() => useChatStore.getState().handleServerMessage(LEAD, {
        type: 'permission_request', requestId: 'member-request', requestInstanceId: 'second',
        toolName: 'AskUserQuestion', toolUseId: TOOL_USE, agentId: MEMBER_AGENT, input: QUESTION,
      }))
      expect(screen.getByRole('button', { name: /^submit$/i })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: /^Hi/ }))
      fireEvent.click(screen.getByRole('button', { name: /^submit$/i }))
      expect(sendMock.mock.calls).toEqual([
        [LEAD, { type: 'ask_user_question_activity', requestId: 'member-request', requestInstanceId: 'first' }],
        [LEAD, { type: 'ask_user_question_activity', requestId: 'member-request', requestInstanceId: 'second' }],
        [LEAD, {
          type: 'permission_response', requestId: 'member-request', requestInstanceId: 'second', allowed: true,
          updatedInput: { ...QUESTION, answers: { 'Which greeting should go into hello.txt?': 'Hi' } },
        }],
      ])
      act(() => useChatStore.getState().handleServerMessage(LEAD, {
        type: 'permission_resolved', permissionType: 'tool', requestId: 'member-request', requestInstanceId: 'second',
      }))
      expect(screen.getByText('Hi', { selector: 'strong' })).toBeVisible()
    })

    it('does not infer a member approval from its exact display name on a legacy frame', () => {
      openMemberPage({ displayName: 'asker' })
      render(<AskUserQuestion sessionId={MEMBER_TAB} toolUseId={TOOL_USE} input={QUESTION} />)
      fireEvent.click(screen.getByRole('button', { name: /^Hello/ }))
      expect(screen.getByRole('button', { name: /^submit$/i })).toBeDisabled()
      expect(screen.getByRole('button', { name: /chat about this/i })).toBeDisabled()
      expect(sendMock).not.toHaveBeenCalled()
    })

    it('answers only the selected member when another same-name worker asked first', () => {
      openMemberPage({ displayName: 'asker', agentId: 'other@greeting-team' })
      useChatStore.getState().handleServerMessage(LEAD, {
        type: 'permission_request', toolName: 'AskUserQuestion', toolUseId: TOOL_USE,
        agentId: MEMBER_AGENT, displayName: 'asker', requestId: 'mine', input: QUESTION,
      })
      render(<AskUserQuestion sessionId={MEMBER_TAB} toolUseId={TOOL_USE} input={QUESTION} />)
      fireEvent.click(screen.getByRole('button', { name: /^Hello/ }))
      fireEvent.click(screen.getByRole('button', { name: /^submit$/i }))
      expect(sendMock.mock.calls.map(([id, frame]) => [id, frame.type, frame.requestId])).toEqual([
        [LEAD, 'ask_user_question_activity', 'mine'], [LEAD, 'permission_response', 'mine'],
      ])
    })

    it('retires member approval controls when the selected worker execution changes', () => {
      openMemberPage({ displayName: 'asker', agentId: MEMBER_AGENT })
      render(<AskUserQuestion sessionId={MEMBER_TAB} toolUseId={TOOL_USE} input={QUESTION} />)
      fireEvent.click(screen.getByRole('button', { name: /^Hello/ }))
      const team = useTeamStore.getState().memberTeamBySession[MEMBER_TAB]!
      const previous = useTeamStore.getState().activeTeam
      try {
        act(() => useTeamStore.setState({ activeTeam: {
          ...team, members: [{ ...team.members[0]!, sessionId: 'restarted' }],
        } }))
        expect(screen.getByRole('button', { name: /^submit$/i })).toBeDisabled()
        expect(sendMock.mock.calls.map(([, frame]) => frame.type)).toEqual(['ask_user_question_activity'])
      } finally {
        act(() => useTeamStore.setState({ activeTeam: previous }))
      }
    })

    it('keeps a withdrawn member question from sending its draft as a new message', () => {
      const request = { ...useChatStore.getState().sessions[ACTIVE_TAB]!.pendingPermission!,
        displayName: 'asker', agentId: MEMBER_AGENT }
      patchSession({ pendingPermission: request })
      render(<AskUserQuestion {...request} toolUseId="tool-1" />)
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'private draft' } })
      act(() => useChatStore.getState().handleServerMessage(ACTIVE_TAB, {
        type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: [], computerUseRequestIds: [],
      }))
      expect(screen.queryByRole('button', { name: /send as new message/i })).toBeNull()
      expect(screen.getByRole('button', { name: /^submit$/i })).toBeDisabled()
      expect(screen.getByRole('button', { name: /chat about this/i })).toBeDisabled()
      expect(sendMock.mock.calls.map(([, frame]) => frame.type)).toEqual(['ask_user_question_activity'])
    })

    it("leaves another agent's request alone when it reuses the tool id", () => {
      openMemberPage({ displayName: 'reviewer' })
      render(<AskUserQuestion sessionId={MEMBER_TAB} toolUseId={TOOL_USE} input={QUESTION} />)

      fireEvent.click(screen.getByRole('button', { name: /^Hello/ }))

      expect(screen.getByRole('button', { name: /^submit$/i }).hasAttribute('disabled')).toBe(true)
      expect(sendMock).not.toHaveBeenCalled()
    })
  })

  describe('custom answer dictation', () => {
    const input = { questions: [{ question: 'First?' }, { question: 'Second?' }] }
    const button = (name: string | RegExp) => screen.getByRole('button', { name })
    const field = () => screen.getByRole('textbox')
    const responses = () => sendMock.mock.calls.filter(([, message]) => message.type === 'permission_response')
    const recording = () => ({
      getLevel: () => 0,
      stop: vi.fn(async () => ({ wav: new Blob(['fixture']), seconds: 2 })),
      cancel: vi.fn(),
    })

    beforeEach(() => {
      const previous = useVoiceInputStore.getState().catalog
      useVoiceInputStore.setState({ catalog: {
        supported: true,
        providers: [{
          info: { id: 'sensevoice-local', name: 'Fixture', location: 'local', languages: ['auto', 'en'] },
          preparation: { phase: 'ready' },
        }],
        preferences: {
          enabled: true, providerId: 'sensevoice-local', language: 'en', downloadSource: 'auto',
          correctionEnabled: false, correctionProviderId: null, correctionModelId: null,
        },
        limits: { maxAudioSeconds: 60, maxAudioBytes: 1000000 },
        correction: { defaultTarget: null, target: null },
      } })
      vi.spyOn(runtime, 'isDesktopRuntime').mockReturnValue(true)
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
      vi.spyOn(recorder, 'isVoiceCaptureSupported').mockReturnValue(true)
      vi.spyOn(recorder, 'startRecording').mockImplementation(async () => recording())
      vi.spyOn(voiceApi, 'transcribe').mockRejectedValue(new Error('Unexpected transcription'))
      return () => { useVoiceInputStore.setState({ catalog: previous }) }
    })

    async function begin() {
      await act(async () => { fireEvent.click(button(/^Dictate/)) })
      expect(button('Stop recording and transcribe')).toBeVisible()
    }

    async function recognize() {
      let finish!: (value: VoiceTranscript) => void
      const pending = new Promise<VoiceTranscript>(resolve => { finish = resolve })
      const transcribe = vi.mocked(voiceApi.transcribe).mockReturnValueOnce(pending)
      await begin()
      await act(async () => { fireEvent.click(button('Transcribe and send')) })
      const signal = transcribe.mock.lastCall![1].signal!
      expect(signal.aborted).toBe(false)
      return {
        signal,
        deliver: (text: string) => act(async () => { finish({ text, audioSeconds: 2, inferenceSeconds: 0.1 }) }),
      }
    }

    it('stops the microphone on question change and preserves both typed drafts', async () => {
      const capture = recording()
      vi.mocked(recorder.startRecording).mockResolvedValueOnce(capture)
      render(<AskUserQuestion toolUseId="tool-1" input={input} />)
      fireEvent.change(field(), { target: { value: 'keep' } })
      await begin()
      fireEvent.click(button(/Next/))
      expect(capture.cancel).toHaveBeenCalledTimes(1)
      expect(voiceApi.transcribe).not.toHaveBeenCalled()
      fireEvent.change(field(), { target: { value: 'other' } })
      fireEvent.click(button('Q1'))
      expect(field()).toHaveValue('keep')
      fireEvent.click(button('Q2'))
      expect(field()).toHaveValue('other')
      expect(responses()).toHaveLength(0)
    })

    it('ignores a late send after switching away and back while a new answer is in flight', async () => {
      render(<AskUserQuestion toolUseId="tool-1" input={input} />)
      const stale = await recognize()
      fireEvent.click(button('Q2'))
      expect(stale.signal.aborted).toBe(true)
      fireEvent.change(field(), { target: { value: 'second' } })
      fireEvent.click(button('Q1'))
      const current = await recognize()
      await stale.deliver('wrong')
      expect(field()).toHaveValue('')
      expect(responses()).toHaveLength(0)
      expect(current.signal.aborted).toBe(false)
      await current.deliver('first')
      expect(responses()).toHaveLength(1)
      expect(responses()[0]![1].updatedInput.answers).toEqual({ 'First?': 'first', 'Second?': 'second' })
    })

    it.each(['Escape', 'button', 'session switch'])('drops a pending voice submission on %s', async reason => {
      render(<AskUserQuestion sessionId={ACTIVE_TAB} toolUseId="tool-1" input={{ question: 'First?' }} />)
      fireEvent.change(field(), { target: { value: 'typed' } })
      const stale = await recognize()
      if (reason === 'Escape') fireEvent.keyDown(field(), { key: 'Escape' })
      else if (reason === 'button') fireEvent.click(button('Cancel recording (Esc)'))
      else act(() => useTabStore.setState({ activeTabId: 'other-tab' }))
      expect(stale.signal.aborted).toBe(true)
      await stale.deliver('ignored')
      expect(field()).toHaveValue('typed')
      expect(responses()).toHaveLength(0)
    })

    it('releases a microphone that opens after its question was left', async () => {
      const capture = recording()
      let opened!: (value: recorder.ActiveRecording) => void
      const pending = new Promise<recorder.ActiveRecording>(resolve => { opened = resolve })
      const start = vi.mocked(recorder.startRecording).mockReturnValueOnce(pending)
      render(<AskUserQuestion toolUseId="tool-1" input={input} />)
      fireEvent.click(button(/^Dictate/))
      fireEvent.click(button('Q2'))
      expect(start.mock.lastCall![0].signal?.aborted).toBe(true)
      await act(async () => { opened(capture) })
      expect(capture.cancel).toHaveBeenCalledTimes(1)
      expect(voiceApi.transcribe).not.toHaveBeenCalled()
      expect(button(/^Dictate/)).toBeVisible()
    })

    it('keeps equivalent renders live but discards a transcript when the question changes in place', async () => {
      const card = (question: string) => <AskUserQuestion toolUseId="tool-1" input={{ question }} />
      const view = render(card('First?'))
      const stale = await recognize()
      view.rerender(card('First?'))
      expect(stale.signal.aborted).toBe(false)
      view.rerender(card('Replacement?'))
      await stale.deliver('old answer')
      expect(responses()).toHaveLength(0)
      expect(field()).toHaveValue('')
      expect(stale.signal.aborted).toBe(true)
    })
  })

  it('keeps custom responses scoped to each question tab', () => {
    const input = {
      questions: [
        {
          header: 'Q1',
          question: 'First question?',
          options: [{ label: 'A1' }, { label: 'B1' }],
        },
        {
          header: 'Q2',
          question: 'Second question?',
          options: [{ label: 'A2' }, { label: 'B2' }],
        },
      ],
    }

    render(
      <AskUserQuestion
        toolUseId="tool-1"
        input={input}
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('Type your answer...'), {
      target: { value: 'transient-q1' },
    })
    fireEvent.change(screen.getByPlaceholderText('Type your answer...'), {
      target: { value: '' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^A1$/ }))
    // Picking a single-select option now advances on its own, so come back to
    // Q1 before carrying on with the per-tab isolation assertions below.
    fireEvent.click(screen.getByRole('button', { name: /Q1$/ }))
    // An answer with no choice is still free text. Deselect explicitly now
    // that typing while a choice is selected adds a note to that choice.
    fireEvent.click(screen.getByRole('button', { name: /^A1$/ }))
    expect(screen.getByRole('button', { name: /^A1$/ })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.change(screen.getByPlaceholderText('Type your answer...'), {
      target: { value: 'custom-q1' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Q2$/ }))

    expect((screen.getByPlaceholderText('Type your answer...') as HTMLTextAreaElement).value).toBe('')

    fireEvent.click(screen.getByRole('button', { name: /^A2$/ }))
    fireEvent.click(screen.getByRole('button', { name: /Q1$/ }))

    expect((screen.getByPlaceholderText('Type your answer...') as HTMLTextAreaElement).value).toBe('custom-q1')

    fireEvent.click(screen.getByRole('button', { name: /submit/i }))

    expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, {
      type: 'permission_response',
      requestId: 'perm-1',
      allowed: true,
      updatedInput: {
        ...input,
        answers: {
          'First question?': 'custom-q1',
          'Second question?': 'A2',
        },
      },
    })
  })

  it('uses a multiline custom response box and submits it with Ctrl+Enter', () => {
    render(
      <AskUserQuestion
        toolUseId="tool-1"
        input={{
          questions: [
            {
              question: 'What context should we restore?',
              options: [{ label: 'Skip' }],
            },
          ],
        }}
      />,
    )

    const textarea = screen.getByPlaceholderText('Type your answer...')
    expect(textarea.tagName).toBe('TEXTAREA')
    expect(textarea.getAttribute('rows')).toBe('3')

    fireEvent.change(textarea, {
      target: { value: 'First restored context line\nSecond restored context line' },
    })
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(sendMock.mock.calls.filter(([, message]) => message.type === 'permission_response')).toHaveLength(0)

    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })

    expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, {
      type: 'permission_response',
      requestId: 'perm-1',
      allowed: true,
      updatedInput: {
        questions: [
          {
            question: 'What context should we restore?',
            options: [{ label: 'Skip' }],
          },
        ],
        answers: {
          'What context should we restore?': 'First restored context line\nSecond restored context line',
        },
      },
    })
  })

  it('renders aborted permission results as terminal instead of asking again', () => {
    useChatStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        [ACTIVE_TAB]: {
          ...state.sessions[ACTIVE_TAB]!,
          pendingPermission: null,
          chatState: 'idle',
        },
      },
    }))

    render(
      <AskUserQuestion
        toolUseId="tool-1"
        input={{
          questions: [
            {
              question: 'Which scope?',
              options: [{ label: 'Single page' }, { label: 'Tabs' }],
            },
          ],
        }}
        result="Tool permission request failed: AbortError"
      />,
    )

    expect(screen.queryByPlaceholderText('Type your answer...')).toBeNull()
    expect(screen.queryByRole('button', { name: /submit/i })).toBeNull()
    expect(screen.getByText(/Tool permission request failed: AbortError/)).toBeTruthy()
  })

  describe('moving to the next question', () => {
    const TWO_QUESTIONS = {
      questions: [
        {
          header: 'Q1',
          question: 'First question?',
          options: [{ label: 'A1' }, { label: 'B1' }],
        },
        {
          header: 'Q2',
          question: 'Second question?',
          options: [{ label: 'A2' }, { label: 'B2' }],
        },
      ],
    }

    const nextButton = () => screen.getByRole('button', { name: /next/i })
    const typeCustomAnswer = (value: string) => fireEvent.change(
      screen.getByPlaceholderText('Type your answer...'),
      { target: { value } },
    )

    it('is not rendered for a single-question prompt', () => {
      render(
        <AskUserQuestion
          toolUseId="tool-1"
          input={{
            questions: [
              { question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] },
            ],
          }}
        />,
      )

      expect(screen.queryByRole('button', { name: /next/i })).toBeNull()
    })

    // ChatGPT gates its next arrow on the same condition: not being able to move
    // on is what keeps a question from being skipped by accident.
    it('is disabled until the question on screen is answered', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      expect(nextButton()).toHaveProperty('disabled', true)

      typeCustomAnswer('custom-q1')

      expect(nextButton()).toHaveProperty('disabled', false)
    })

    it('shows the next question when clicked', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      typeCustomAnswer('custom-q1')
      fireEvent.click(nextButton())

      expect(screen.getByText('Second question?')).toBeTruthy()
      expect(screen.queryByText('First question?')).toBeNull()
    })

    it('advances on its own after a single-select pick, without submitting', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      fireEvent.click(screen.getByRole('button', { name: /^A1$/ }))

      expect(screen.getByText('Second question?')).toBeTruthy()
      expect(sendMock.mock.calls.filter(([, message]) => message.type === 'permission_response')).toHaveLength(0)
    })

    it('stays put on a multi-select pick', () => {
      render(
        <AskUserQuestion
          toolUseId="tool-1"
          input={{
            questions: [
              {
                header: 'Q1',
                question: 'First question?',
                multiSelect: true,
                options: [{ label: 'A1' }, { label: 'B1' }],
              },
              {
                header: 'Q2',
                question: 'Second question?',
                options: [{ label: 'A2' }],
              },
            ],
          }}
        />,
      )

      fireEvent.click(screen.getByRole('button', { name: /^A1$/ }))

      expect(screen.getByText('First question?')).toBeTruthy()
      expect(screen.queryByText('Second question?')).toBeNull()
    })

    it('stays put when a pick is toggled back off', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      fireEvent.click(screen.getByRole('button', { name: /^A1$/ }))
      fireEvent.click(screen.getByRole('button', { name: /Q1$/ }))
      fireEvent.click(screen.getByRole('button', { name: /^A1$/ }))

      expect(screen.getByText('First question?')).toBeTruthy()
    })

    it('is not rendered on the last question', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      typeCustomAnswer('custom-q1')
      fireEvent.click(nextButton())

      expect(screen.getByText('Second question?')).toBeTruthy()
      expect(screen.queryByRole('button', { name: /next/i })).toBeNull()
    })

    it('submits every answer after walking the questions', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      fireEvent.click(screen.getByRole('button', { name: /^A1$/ }))
      fireEvent.click(screen.getByRole('button', { name: /^A2$/ }))
      fireEvent.click(screen.getByRole('button', { name: /submit/i }))

      expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, {
        type: 'permission_response',
        requestId: 'perm-1',
        allowed: true,
        updatedInput: {
          ...TWO_QUESTIONS,
          answers: {
            'First question?': 'A1',
            'Second question?': 'A2',
          },
        },
      })
    })
  })

  describe('chat about this', () => {
    const SCOPE_INPUT = {
      questions: [
        {
          question: 'Which scope?',
          options: [{ label: 'Single page' }, { label: 'Tabs' }],
        },
      ],
    }

    // The whole point of the button: you reach for it precisely when none of
    // the options fit, which is when nothing is selected. Gating it on
    // `allAnswered` like Submit would make it unreachable in its own use case.
    it('stays enabled with nothing selected, unlike submit', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      expect(screen.getByRole('button', { name: /submit/i })).toHaveProperty('disabled', true)
      expect(screen.getByRole('button', { name: /chat about this/i })).toHaveProperty(
        'disabled',
        false,
      )
    })

    it('denies the permission so the text reaches the model, rather than answering', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      fireEvent.click(screen.getByRole('button', { name: /chat about this/i }))

      expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, {
        type: 'permission_response',
        requestId: 'perm-1',
        allowed: false,
        denyMessage: '- "Which scope?"\n  (No answer provided)',
      })
    })

    it('carries answers already filled in so the handoff does not discard them', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      fireEvent.click(screen.getByRole('button', { name: /^Tabs$/ }))
      fireEvent.click(screen.getByRole('button', { name: /chat about this/i }))

      expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, {
        type: 'permission_response',
        requestId: 'perm-1',
        allowed: false,
        denyMessage: '- "Which scope?"\n  Answer: Tabs',
      })
    })

    it('reports the handoff instead of claiming the question was answered', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      fireEvent.click(screen.getByRole('button', { name: /^Tabs$/ }))
      fireEvent.click(screen.getByRole('button', { name: /chat about this/i }))

      expect(screen.getByRole('button', { name: /chat about this/i })).toBeDisabled()
      act(() => useChatStore.getState().handleServerMessage(ACTIVE_TAB, {
        type: 'permission_resolved', requestId: 'perm-1', permissionType: 'tool', allowed: false,
      }))
      expect(screen.getByText('Switched to chat for follow-up')).toBeTruthy()
      expect(screen.queryByText(/Answered:/)).toBeNull()
      expect(screen.queryByRole('button', { name: /chat about this/i })).toBeNull()
    })

    // Regression: the status badge is rendered from its own branch, so it kept
    // reading "Answered" after a handoff even while the body said otherwise.
    it('does not badge the handoff as answered', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      fireEvent.click(screen.getByRole('button', { name: /^Tabs$/ }))
      fireEvent.click(screen.getByRole('button', { name: /chat about this/i }))

      expect(screen.queryByText('Handed off')).toBeNull()
      act(() => useChatStore.getState().handleServerMessage(ACTIVE_TAB, {
        type: 'permission_resolved', requestId: 'perm-1', permissionType: 'tool', allowed: false,
      }))
      expect(screen.getByText('Handed off')).toBeTruthy()
      expect(screen.queryByText('Answered')).toBeNull()
    })

    it('ignores a second click once the handoff is sent', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      const chatButton = screen.getByRole('button', { name: /chat about this/i })
      fireEvent.click(chatButton)
      fireEvent.click(chatButton)

      expect(sendMock.mock.calls.filter(([, message]) => message.type === 'permission_response')).toHaveLength(1)
    })
  })

  /**
   * The card is rendered from the transcript, so it outlives the live permission
   * request it belongs to. Before this, that state rendered a fully editable form
   * whose Submit and Chat buttons were silently dead: a question nobody was
   * waiting for any more, with no way to answer it and nothing saying why.
   */
  describe('question with no live request left', () => {
    const SCOPE_INPUT = {
      questions: [
        {
          question: 'Which scope?',
          options: [{ label: 'Single page' }, { label: 'Tabs' }],
        },
      ],
    }

    const dropPendingRequest = (chatState: PerSessionState['chatState'] = 'idle') =>
      patchSession({ pendingPermission: null, pendingPermissions: {}, chatState })

    const submitButton = () => screen.getByRole('button', { name: /submit|send as new message/i })
    const chatButton = () => screen.getByRole('button', { name: /chat about this/i })

    // The accident's reverse guard: as long as the request is live, both actions
    // must stay usable. If this ever goes red, the fix has swallowed the prompt
    // it was supposed to protect.
    it('keeps both actions usable while a live request is waiting', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      expect(chatButton()).toHaveProperty('disabled', false)
      fireEvent.click(screen.getByRole('button', { name: /^Tabs$/ }))
      expect(submitButton()).toHaveProperty('disabled', false)
      expect(screen.queryByText(/no longer waiting/)).toBeNull()
    })

    it('says so, and sends the answers as a new message instead of answering', () => {
      dropPendingRequest()
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      expect(screen.getByText(/no longer waiting/)).toBeTruthy()
      expect(screen.getByText('Expired')).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: /^Single page$/ }))
      fireEvent.click(submitButton())

      expect(sendMock).toHaveBeenCalledTimes(1)
      expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, expect.objectContaining({
        type: 'user_message',
        content: expect.stringContaining('- "Which scope?"\n  Answer: Single page'),
      }))
      expect(sendMock).not.toHaveBeenCalledWith(
        ACTIVE_TAB,
        expect.objectContaining({ type: 'permission_response' }),
      )
    })

    it('hands the question back as a message when there is nothing to deny', () => {
      dropPendingRequest()
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      fireEvent.click(chatButton())

      expect(sendMock).toHaveBeenCalledTimes(1)
      expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, expect.objectContaining({
        type: 'user_message',
        content: expect.stringContaining('Start by asking them what they would like to clarify'),
      }))
    })

    // The card renders as soon as the tool_use block is complete, which is before
    // the can_use_tool request lands. Judging that window as expired would flash a
    // bogus notice — and a click there would send a message that cancels the very
    // turn waiting on the prompt.
    it('stays neutral while the session is still mid-turn', () => {
      dropPendingRequest('tool_executing')
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      expect(screen.queryByText(/no longer waiting/)).toBeNull()
      expect(submitButton()).toHaveProperty('disabled', true)
      expect(chatButton()).toHaveProperty('disabled', true)

      fireEvent.click(chatButton())
      expect(sendMock).not.toHaveBeenCalled()
    })

    // Server status messages can flip chatState to idle without touching the
    // permission record, so `pendingRequest` — not chatState — decides the channel.
    it('answers through the permission channel while a request still exists', () => {
      patchSession({ chatState: 'idle' })
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      fireEvent.click(screen.getByRole('button', { name: /^Tabs$/ }))
      fireEvent.click(submitButton())

      expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, {
        type: 'permission_response',
        requestId: 'perm-1',
        allowed: true,
        updatedInput: { ...SCOPE_INPUT, answers: { 'Which scope?': 'Tabs' } },
      })
    })

    it('queues the message when a new turn started between render and click', () => {
      dropPendingRequest()
      render(
        <AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} supersededByUserMessage />,
      )

      fireEvent.click(screen.getByRole('button', { name: /^Tabs$/ }))
      // The user already spoke past this question, so it stays expired — but the
      // session is busy again, and interrupting that turn would be worse.
      act(() => patchSession({ chatState: 'thinking' }))
      fireEvent.click(submitButton())

      expect(sendMock).not.toHaveBeenCalled()
      const queued = useChatStore.getState().sessions[ACTIVE_TAB]?.queuedUserMessages ?? []
      expect(queued).toHaveLength(1)
      expect(queued[0]?.content).toContain('Answer: Tabs')
    })

    it('reports the message as sent instead of leaving the form editable', () => {
      dropPendingRequest()
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      fireEvent.click(screen.getByRole('button', { name: /^Tabs$/ }))
      fireEvent.click(submitButton())

      expect(screen.getByText(/Sent as a new message/)).toBeTruthy()
      expect(screen.queryByPlaceholderText('Type your answer...')).toBeNull()
      expect(screen.queryByRole('button', { name: /send as new message/i })).toBeNull()
    })

    // While reconnecting, the replayed permission snapshot may not have arrived
    // yet: an empty pending map there means "unknown", not "expired".
    it('stays neutral while the session is not connected', () => {
      patchSession({
        pendingPermission: null,
        pendingPermissions: {},
        chatState: 'idle',
        connectionState: 'reconnecting',
      })
      render(<AskUserQuestion toolUseId="tool-1" input={SCOPE_INPUT} />)

      expect(screen.queryByText(/no longer waiting/)).toBeNull()
      expect(chatButton()).toHaveProperty('disabled', true)
      act(() => patchSession({ connectionState: 'connected', connectionSnapshotReady: false }))
      expect(screen.queryByText(/no longer waiting/)).toBeNull()
      expect(chatButton()).toBeDisabled()
      act(() => patchSession({ connectionSnapshotReady: true }))
      expect(chatButton()).toBeEnabled()
    })
  })

  /**
   * Switching tabs unmounts the whole session page (ContentRouter renders only
   * the active tab) and the virtualized message list unmounts cards that scroll
   * out of its window. The answers are the user's work, so they live in the
   * store while the card is gone.
   */
  describe('answers survive an unmount', () => {
    const TWO_QUESTIONS = {
      questions: [
        {
          header: 'Q1',
          question: 'First question?',
          options: [{ label: 'A1' }, { label: 'B1' }],
        },
        {
          header: 'Q2',
          question: 'Second question?',
          options: [{ label: 'A2' }],
        },
      ],
    }

    const storedDraft = () =>
      useChatStore.getState().askUserQuestionDrafts[ACTIVE_TAB]?.['tool-1']

    it('restores picks, free text and the question on screen', () => {
      const first = render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      fireEvent.click(screen.getByRole('button', { name: /^A1$/ }))
      fireEvent.change(screen.getByPlaceholderText('Type your answer...'), {
        target: { value: 'custom q2' },
      })
      first.unmount()

      render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      // The single-select pick advanced to Q2 before the unmount; both the tab
      // and the answer have to come back.
      expect(screen.getByText('Second question?')).toBeTruthy()
      expect((screen.getByPlaceholderText('Type your answer...') as HTMLTextAreaElement).value)
        .toBe('custom q2')
      fireEvent.click(screen.getByRole('button', { name: /Q1$/ }))
      expect(screen.getByRole('button', { name: /^A1$/ }).getAttribute('aria-pressed')).toBe('true')
    })

    it('does not resurrect the form once the question was submitted', () => {
      const first = render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      fireEvent.click(screen.getByRole('button', { name: /^A1$/ }))
      fireEvent.click(screen.getByRole('button', { name: /^A2$/ }))
      fireEvent.click(screen.getByRole('button', { name: /submit/i }))
      expect(screen.getByRole('button', { name: /submit/i })).toBeDisabled()
      expect(storedDraft()?.selections).toEqual({ 0: ['A1'], 1: ['A2'] })
      act(() => useChatStore.getState().handleServerMessage(ACTIVE_TAB, {
        type: 'permission_resolved', requestId: 'perm-1', permissionType: 'tool', allowed: true,
      }))
      first.unmount()

      expect(storedDraft()).toBeUndefined()

      render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} result={{ answers: {
        'First question?': 'A1',
        'Second question?': 'A2',
      } }} />)

      expect(screen.queryByPlaceholderText('Type your answer...')).toBeNull()
      expect(sendMock.mock.calls.filter(([, message]) => message.type === 'permission_response')).toHaveLength(1)
    })

    it('keeps the sent-as-message marker across a remount', () => {
      patchSession({ pendingPermission: null, pendingPermissions: {}, chatState: 'idle' })
      const first = render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      fireEvent.click(screen.getByRole('button', { name: /^A1$/ }))
      fireEvent.click(screen.getByRole('button', { name: /^A2$/ }))
      fireEvent.click(screen.getByRole('button', { name: /send as new message/i }))
      first.unmount()

      render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      expect(screen.getByText(/Sent as a new message/)).toBeTruthy()
      expect(screen.queryByRole('button', { name: /send as new message/i })).toBeNull()
      expect(sendMock).toHaveBeenCalledTimes(1)
    })

    it('leaves nothing behind when the card was never filled in', () => {
      const first = render(<AskUserQuestion toolUseId="tool-1" input={TWO_QUESTIONS} />)

      first.unmount()

      expect(storedDraft()).toBeUndefined()
    })
  })

  // Issue #1400. The input is whatever the model emitted. The server validates it and
  // answers a bad call with InputValidationError, but the transcript keeps the
  // tool_use as sent, so a card is rebuilt from it on every replay. One provider's
  // tool-call parser turned "`rm <path>`" inside a description into an object
  // ({ $text, path }); rendering that as a child threw React #31, which took the
  // whole app down — again on every launch, since the open tab is restored.
  describe('input the model got wrong', () => {
    // The exact shape from the report: text around an inline <path> became an object.
    const BROKEN_TEXT = {
      path: '`（一次一个，不用 wildcard）。CLAUDE.md 禁止 wildcard 删多个文件。',
      $text: '我会逐个执行 `rm ',
    }
    const INVALID_INPUT_RESULT =
      '<tool_use_error>InputValidationError: AskUserQuestion failed due to the following issue:\n' +
      'The parameter `questions[0].options[0].description` type is expected as `string` but provided as `object`</tool_use_error>'

    function singleQuestion(question: Record<string, unknown>) {
      return { questions: [{ question: 'Pick one?', ...question }] }
    }

    it('renders the rest of a question whose option description is an object', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={singleQuestion({
        question: 'Delete these 5 files?',
        header: 'Confirm',
        options: [
          { label: 'Delete all 5', description: BROKEN_TEXT },
          { label: 'Wait', description: 'Back up first.' },
        ],
      })} />)

      expect(screen.getByText('Delete these 5 files?')).toBeTruthy()
      // The broken description is dropped with nothing rendered in its place.
      expect(screen.getByRole('button', { name: /^Delete all 5$/ })).toBeTruthy()
      // Its sound sibling keeps its own.
      expect(screen.getByText('Back up first.')).toBeTruthy()
    })

    it('still answers a question that has a broken option, handing the original input back', () => {
      const input = singleQuestion({
        question: 'Delete these 5 files?',
        options: [{ label: 'Delete all 5', description: BROKEN_TEXT }, { label: 'Wait' }],
      })
      render(<AskUserQuestion toolUseId="tool-1" input={input} />)

      fireEvent.click(screen.getByRole('button', { name: /^Wait$/ }))
      fireEvent.click(screen.getByRole('button', { name: /submit/i }))

      // Only what is shown is cleaned up; the answer travels with the input untouched.
      expect(sendMock).toHaveBeenCalledWith(ACTIVE_TAB, {
        type: 'permission_response',
        requestId: 'perm-1',
        allowed: true,
        updatedInput: { ...input, answers: { 'Delete these 5 files?': 'Wait' } },
      })
    })

    it('shows a failed call from history together with its error result', () => {
      render(<AskUserQuestion
        toolUseId="tool-failed"
        input={singleQuestion({
          question: 'Delete these 5 files?',
          options: [{ label: 'Delete all 5', description: BROKEN_TEXT }, { label: 'Wait' }],
        })}
        result={INVALID_INPUT_RESULT}
      />)

      expect(screen.getByText('Delete these 5 files?')).toBeTruthy()
      expect(screen.getByText(/InputValidationError/)).toBeTruthy()
    })

    it('renders nothing for a question whose text is an object', () => {
      const { container } = render(<AskUserQuestion toolUseId="tool-1" input={singleQuestion({
        question: BROKEN_TEXT,
        options: [{ label: 'Yes' }],
      })} />)

      expect(container.textContent).toBe('')
    })

    it('drops an option whose label is an object and keeps its siblings', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={singleQuestion({
        options: [{ label: BROKEN_TEXT, description: 'goes with its label' }, { label: 'B' }],
      })} />)

      expect(screen.getByRole('button', { name: /^B$/ })).toBeTruthy()
      expect(screen.queryByText('goes with its label')).toBeNull()
    })

    it.each([
      ['a string', 'A or B'],
      ['an object', { A: 'first', B: 'second' }],
    ])('renders the question when options is %s instead of a list', (_shape, options) => {
      render(<AskUserQuestion toolUseId="tool-1" input={singleQuestion({ options })} />)

      expect(screen.getByText('Pick one?')).toBeTruthy()
      expect(screen.getByRole('textbox')).toBeTruthy()
    })

    it('skips null and non-object entries among the options', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={singleQuestion({
        options: [null, 'stray text', 7, { label: 'Real' }],
      })} />)

      expect(screen.getByRole('button', { name: /^Real$/ })).toBeTruthy()
      expect(screen.queryByText('stray text')).toBeNull()
    })

    it('skips entries of questions that are not questions', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={{
        questions: [null, 'stray text', { question: 'Real?', options: [{ label: 'Yes' }] }],
      }} />)

      expect(screen.getByText('Real?')).toBeTruthy()
      // One question is left, so there is no tab strip to number.
      expect(screen.queryByRole('button', { name: 'Q1' })).toBeNull()
    })

    it('numbers the tab of a question whose header is not text', () => {
      render(<AskUserQuestion toolUseId="tool-1" input={{
        questions: [
          { question: 'First?', header: BROKEN_TEXT, options: [{ label: 'A' }] },
          { question: 'Second?', header: 'Sound', options: [{ label: 'B' }] },
        ],
      }} />)

      expect(screen.getByRole('button', { name: 'Q1' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Sound' })).toBeTruthy()
    })

    // chatStore rebuilds tool_use messages under a stable id, so a mounted card can be
    // handed a repaired input after it was handed a broken one.
    it('recovers when a broken input is replaced by a sound one while mounted', () => {
      const { container, rerender } = render(<AskUserQuestion toolUseId="tool-1" input={singleQuestion({
        question: BROKEN_TEXT,
      })} />)
      expect(container.textContent).toBe('')

      rerender(<AskUserQuestion toolUseId="tool-1" input={singleQuestion({
        question: 'Ship it?',
        options: [{ label: 'Yes' }],
      })} />)

      expect(screen.getByText('Ship it?')).toBeTruthy()
    })
  })
})
