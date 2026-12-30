import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { sessionsApi, type SessionRewindResponse } from '@/api/sessions'
import { endConnection } from '@/api/connectionLifetime'
import { wsManager } from '@/api/websocket'
import * as phone from '@/lib/phoneWorkspace'
import * as publicAccess from '@/lib/publicAccessRuntime'
import * as budget from '@/lib/userMessageBudget'
import { useExpertiseStore } from '@/stores/expertiseStore'
import { useChatStore, type PerSessionState } from '@/stores/chatStore'
import { useSessionRuntimeStore } from '@/stores/sessionRuntimeStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSessionCliRuntimeStore } from '@/stores/sessionCliRuntimeStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import type { UIMessage } from '@/types/chat'
import type { TranslationKey } from '@/i18n/locales/en'
import { restoreUserMessageDraft, useUserMessageEditResend, type EditableTurnCard } from './useUserMessageEditResend'
import type { UserMessageEditDraft } from './userMessageEdit'
import type { ExpertiseSelection } from '../../../../src/shared/expertise'

const messages: UIMessage[] = [
  { id: 'shared-user', type: 'user_text', content: 'continue', timestamp: 1 },
  { id: 'reply', type: 'assistant_text', content: 'Done', timestamp: 2 },
]
const draft: UserMessageEditDraft = { text: 'edited prompt', attachments: [], sessionReferences: [] }
const target = { targetUserMessageId: 'shared-user', userMessageIndex: 0, userMessageCount: 1 }
const preview: SessionRewindResponse = {
  target, conversation: { messagesRemoved: 2 },
  code: { available: false, filesChanged: [], insertions: 0, deletions: 0 },
}
const codePreview: SessionRewindResponse = {
  ...preview, restoreRevision: 'reviewed-files',
  code: { available: true, filesChanged: ['app.ts'], insertions: 1, deletions: 0 },
}
const translate = (key: TranslationKey) => key

function makeSession(): PerSessionState {
  return {
    messages, chatState: 'idle', connectionState: 'connected', historyStatus: 'ready', historyHydrated: true,
    streamingText: '', streamingToolInput: '', activeToolUseId: null, activeToolName: null, activeThinkingId: null,
    pendingPermission: null, pendingComputerUsePermission: null,
    tokenUsage: { input_tokens: 0, output_tokens: 0 }, streamingResponseChars: 0, elapsedSeconds: 0,
    statusVerb: '', apiRetry: null, slashCommands: [], agentTaskNotifications: {}, elapsedTimer: null,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise })
  return { promise, resolve, reject }
}

const card: EditableTurnCard = { target: { messageId: 'shared-user', expectedContent: 'continue' }, checkpoint: { target } }
const completed = new Set(['shared-user'])

type Availability = {
  messages: UIMessage[]
  turnCards: EditableTurnCard[]
  blockedReason: string | null
  pendingReason: string | null
}

function setup(availability: Partial<Availability> = {}) {
  const setRewindingTurnId = vi.fn()
  return renderHook((props: { sessionId: string } & Partial<Availability>) => useUserMessageEditResend({
    sessionId: props.sessionId,
    messages: props.messages ?? messages,
    turnCards: props.turnCards ?? [card],
    completedMessageIds: completed,
    blockedReason: props.blockedReason ?? null,
    pendingReason: props.pendingReason ?? null,
    disabled: false, rewindingTurnId: null, setRewindingTurnId, t: translate,
  }), { initialProps: { sessionId: 'session-a', ...availability } })
}

describe('useUserMessageEditResend expertise', () => {
  const expertise: ExpertiseSelection = { version: 1, ids: ['coding', 'data-analysis'] }
  const prompt = { id: 'shared-user', type: 'user_text', content: 'continue', timestamp: 1, expertise } as const
  const unconfirmed: EditableTurnCard = { target: card.target, unconfirmed: true }
  const sessionId = 'session-a'
  const originalRuntime = useSessionCliRuntimeStore.getState()
  const originalExpertise = useExpertiseStore.getState()
  const originalSessions = useSessionStore.getState().sessions
  const originalChat = useChatStore.getState()
  const originalToasts = useUIStore.getState().toasts

  beforeEach(() => {
    vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
    useSessionCliRuntimeStore.getState().apply(sessionId, 'bundled')
    useExpertiseStore.setState({ status: 'ready' })
    useChatStore.setState({
      ...useChatStore.getInitialState(),
      sessions: { [sessionId]: { ...makeSession(), messages: [prompt, messages[1]!] } },
    }, true)
    useUIStore.setState({ toasts: [] })
    vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(preview)
    vi.spyOn(useChatStore.getState(), 'sendMessage').mockImplementation(() => {})
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    useSessionCliRuntimeStore.setState(originalRuntime, true)
    useExpertiseStore.setState(originalExpertise, true)
    useSessionStore.setState({ sessions: originalSessions })
    useChatStore.setState(originalChat, true)
    useUIStore.setState({ toasts: originalToasts })
  })

  function editUnconfirmed(selection: ExpertiseSelection = expertise) {
    const pending = { ...prompt, expertise: selection, awaitingReplay: true }
    useChatStore.setState({ sessions: { [sessionId]: { ...makeSession(), messages: [pending] } } })
    return setup({ messages: [pending], turnCards: [unconfirmed] })
  }

  describe('CLI input identity', () => {
    const clientMessageId = '4294967295-4294967295-4294967295-4294967295'
    const prefix = 'Referenced chat context:\nUser message:\n```\n复核 🐳\n\n/audit quoted\n```\n\n'
    const commandInput = '/audit 检查 @source'
    const sessionReferences = [{ sessionId: 'source' }]
    const selectedCommand = { kind: 'workflow', name: 'audit', contextLength: prefix.length } as const
    const modelContent = '<command-name>/audit</command-name>\n<command-args>检查 @source</command-args>'

    function editWorkflow() {
      const original: UIMessage = {
        ...prompt, content: commandInput, commandInput, modelContent, sessionReferences, selectedCommand,
        attachments: [{ type: 'file', name: 'User message', referenceKind: 'chat-selection', quote: '复核 🐳\n\n/audit quoted' }],
      }
      const rows = [original, messages[1]!]
      useChatStore.setState({ sessions: { [sessionId]: { ...makeSession(), messages: rows } } })
      const { result } = setup({
        messages: rows, turnCards: [{ target: { messageId: prompt.id, expectedContent: modelContent }, checkpoint: { target } }],
      })
      return result.current.editActionByMessageId.get(prompt.id)!
    }

    beforeEach(() => {
      const { sendMessage, reloadHistory } = useChatStore.getInitialState()
      useChatStore.setState({ sendMessage, reloadHistory })
      vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })
      vi.spyOn(wsManager, 'send').mockImplementation(() => {})
      vi.spyOn(wsManager, 'createClientMessageId').mockReturnValue(clientMessageId)
      vi.spyOn(publicAccess, 'isPublicAccessRuntime').mockReturnValue(true)
    })

    afterEach(() => {
      const timer = useChatStore.getState().sessions[sessionId]?.elapsedTimer
      if (timer) clearInterval(timer)
    })

    function atLimit() {
      const text = '复核 "🌏"'
      const sessionReferences = [{ sessionId: 'session-b' }]
      const frame = { type: 'user_message', content: text, attachments: [], sessionReferences, expertise, clientMessageId }
      const remaining = 1024 * 1024 - new TextEncoder().encode(JSON.stringify(frame)).byteLength
      return { ...draft, text: text + 'x'.repeat(remaining), sessionReferences }
    }

    it('counts the selected workflow before rewind and sends exactly the budgeted frame once', async () => {
      const check = vi.spyOn(budget, 'checkUserMessageBudget')
      const action = editWorkflow()
      const text = commandInput + ' 再查'
      const frame = {
        type: 'user_message', content: prefix + text, attachments: [], expertise, sessionReferences, selectedCommand, clientMessageId,
      }
      await act(async () => action.onSubmit({ ...action.getDraft(), text }))
      expect(check.mock.calls[0]![0]).toEqual(frame)
      expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
      expect(sessionsApi.rewind).toHaveBeenLastCalledWith(sessionId, expect.objectContaining({ expectedContent: modelContent }))
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(sessionId, frame)
    })

    it('keeps the original turn when the selected command puts the complete frame one byte over budget', async () => {
      const action = editWorkflow()
      const frame = {
        type: 'user_message', content: prefix + commandInput, attachments: [], expertise, sessionReferences, selectedCommand, clientMessageId,
      }
      const remaining = 1024 * 1024 - new TextEncoder().encode(JSON.stringify(frame)).byteLength
      const original = useChatStore.getState().getSession(sessionId).messages
      await act(async () => action.onSubmit({ ...action.getDraft(), text: commandInput + 'x'.repeat(remaining + 1) }))
      expect(sessionsApi.rewind).not.toHaveBeenCalled()
      expect(useChatStore.getState().getSession(sessionId).messages).toBe(original)
      expect(wsManager.send).not.toHaveBeenCalled()
      expect(useUIStore.getState().toasts.at(-1)?.type).toBe('error')
    })

    it('prefills the editable command without a stale context offset when the write is refused', async () => {
      const action = editWorkflow()
      const store = useChatStore.getState()
      vi.spyOn(store, 'sendMessage').mockReturnValueOnce(false)
      const text = commandInput + ' 再查'
      await act(async () => action.onSubmit({ ...action.getDraft(), text }))
      const prefill = store.getSession(sessionId).composerPrefill!
      expect(prefill.selectedCommand).toEqual({ kind: 'workflow', name: 'audit' })
      expect(prefill).toMatchObject({
        text, expertise, mentions: [{ kind: 'session', id: 'source' }],
        attachments: [{ referenceKind: 'chat-selection', quote: '复核 🐳\n\n/audit quoted' }],
      })
      expect(wsManager.send).not.toHaveBeenCalled()
    })

    it('refuses to rewind if the original message loses its selection while the editor is open', async () => {
      const action = editWorkflow()
      const edited = action.getDraft()
      useChatStore.setState(state => ({
        sessions: { [sessionId]: {
          ...state.sessions[sessionId]!,
          messages: state.sessions[sessionId]!.messages.map(row =>
            row.type === 'user_text' ? { ...row, selectedCommand: undefined } : row),
        } },
      }))
      await act(async () => action.onSubmit(edited))
      expect(sessionsApi.rewind).not.toHaveBeenCalled()
      expect(wsManager.send).not.toHaveBeenCalled()
      expect(useUIStore.getState().toasts.at(-1)?.message).toBe('chat.rewindTargetChanged')
    })

    it('keeps a recovered command paused alongside a newer draft until an explicit retry', () => {
      const action = editWorkflow()
      const store = useChatStore.getState()
      vi.spyOn(wsManager, 'isSynchronized').mockReturnValue(true)
      store.setComposerDraft(sessionId, { input: 'newer draft', attachments: [] })
      expect(restoreUserMessageDraft(sessionId, action.getDraft(), translate)).toBe(false)
      const queued = store.getSession(sessionId).queuedUserMessages![0]!
      expect(queued).toMatchObject({ paused: true, selectedCommand, sessionReferences, composer: { prefix, text: commandInput } })
      expect(wsManager.send).not.toHaveBeenCalled()
      const text = commandInput + ' 再查'
      expect(store.updateQueuedUserMessage(sessionId, queued.id, { text, mentions: queued.composer!.mentions, modelText: text })).toBe(true)
      expect(store.sendQueuedUserMessage(sessionId, queued.id)).toBe(true)
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(sessionId, {
        type: 'user_message', content: prefix + text, attachments: [], expertise, sessionReferences, selectedCommand, clientMessageId,
      })
      expect(store.getSession(sessionId).composerDraft?.input).toBe('newer draft')
    })

    it.each(['rewind', 'unconfirmed'])('keeps the original %s history when the client ID puts the frame one byte over budget', async path => {
      const { result } = path === 'unconfirmed' ? editUnconfirmed() : setup({ messages: [prompt, messages[1]!] })
      const original = useChatStore.getState().getSession(sessionId).messages
      const edited = atLimit()
      edited.text += 'x'
      act(() => result.current.editActionByMessageId.get(prompt.id)!.onStart())
      await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(edited))
      expect(wsManager.createClientMessageId).toHaveBeenCalledExactlyOnceWith(sessionId)
      expect(sessionsApi.rewind).not.toHaveBeenCalled()
      expect(sessionsApi.getFullHistory).not.toHaveBeenCalled()
      expect(wsManager.send).not.toHaveBeenCalled()
      const session = useChatStore.getState().getSession(sessionId)
      expect(session.messages).toBe(original)
      expect(session.composerPrefill).toBeFalsy()
      expect(result.current.editActionByMessageId.get(prompt.id)!.editing).toBe(true)
      expect(result.current.editActionByMessageId.get(prompt.id)!.getDraft()).toBe(edited)
      expect(useUIStore.getState().toasts.at(-1)?.type).toBe('error')
    })

    it('uses one ID through confirmation, rewind, history reload and the exact-limit wire write', async () => {
      vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
      const check = vi.spyOn(budget, 'checkUserMessageBudget')
      const { result } = setup({ messages: [prompt, messages[1]!] })
      const edited = atLimit()
      await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(edited))
      expect(check.mock.calls.map(([frame]) => frame.clientMessageId)).toEqual([clientMessageId])
      await act(async () => result.current.dialog.actions[1]!.onClick())
      expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
      expect(sessionsApi.getFullHistory).toHaveBeenCalledOnce()
      expect(wsManager.createClientMessageId).toHaveBeenCalledExactlyOnceWith(sessionId)
      expect(check.mock.calls.map(([frame]) => frame.clientMessageId)).toEqual(Array(4).fill(clientMessageId))
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(sessionId, {
        type: 'user_message', content: edited.text, attachments: [], sessionReferences: edited.sessionReferences, expertise, clientMessageId,
      })
      const session = useChatStore.getState().getSession(sessionId)
      expect(session.messages.map(message => message.id)).toEqual([clientMessageId])
      expect(session.pendingCliInputs?.map(input => input.id)).toEqual([clientMessageId])
    })

    it('drops a cancelled ID and ignores the old confirmation when the same edit is submitted again', async () => {
      vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce('cancelled').mockReturnValueOnce('retry')
      const { result } = setup({ messages: [prompt, messages[1]!] })
      await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
      const stale = result.current.dialog.actions[1]!.onClick
      act(() => result.current.dialog.onClose())
      expect(result.current.editActionByMessageId.get(prompt.id)!.getDraft()).not.toHaveProperty('preparedCliInput')
      await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
      await act(async () => stale())
      expect(wsManager.send).not.toHaveBeenCalled()
      await act(async () => result.current.dialog.actions[1]!.onClick())
      expect(wsManager.createClientMessageId).toHaveBeenCalledTimes(2)
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({ clientMessageId: 'retry' }))
    })

    it('reuses the preflight ID when replacing an unconfirmed prompt without a rewind', async () => {
      const { result } = editUnconfirmed()
      await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
      expect(sessionsApi.rewind).not.toHaveBeenCalled()
      expect(wsManager.createClientMessageId).toHaveBeenCalledExactlyOnceWith(sessionId)
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(sessionId, {
        type: 'user_message', content: draft.text, attachments: [], expertise, clientMessageId,
      })
      expect(useChatStore.getState().getSession(sessionId).messages.map(message => message.id)).toEqual([clientMessageId])
    })

    it('sends a slash edit without generating a client ID', async () => {
      const { result } = editUnconfirmed({ version: 1, ids: [] })
      await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit({ ...draft, text: '  /help' }))
      expect(wsManager.createClientMessageId).not.toHaveBeenCalled()
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(sessionId, { type: 'user_message', content: '/help', attachments: [] })
    })

    it('preserves the legacy wire frame on a connection without directed receipts', async () => {
      vi.mocked(wsManager.createClientMessageId).mockReturnValueOnce(undefined).mockReturnValue('unexpected-second-id')
      const { result } = editUnconfirmed({ version: 1, ids: [] })
      await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
      expect.soft(wsManager.createClientMessageId).toHaveBeenCalledExactlyOnceWith(sessionId)
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(sessionId, { type: 'user_message', content: draft.text, attachments: [] })
      expect(vi.mocked(wsManager.send).mock.calls[0]![1]).not.toHaveProperty('clientMessageId')
      expect(useChatStore.getState().getSession(sessionId).pendingCliInputs).toBeUndefined()
    })
  })

  it.each([expertise, { version: 1, ids: [] }] satisfies ExpertiseSelection[])('resends the original selection $ids without a rewind', async (selection) => {
    const { result } = editUnconfirmed(selection)
    await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(useChatStore.getState().sendMessage).toHaveBeenCalledWith(sessionId, draft.text, [], {
      displayContent: draft.text, displayAttachments: [], expertise: selection,
    })
  })

  it('retains the historical selection through confirmation and code restore', async () => {
    vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
    const { result } = setup({ messages: [prompt, messages[1]!] })
    await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
    await act(async () => result.current.dialog.actions[2]!.onClick())
    expect(sessionsApi.rewind).toHaveBeenLastCalledWith(sessionId, expect.objectContaining({ mode: 'both' }))
    expect(useChatStore.getState().sendMessage).toHaveBeenCalledWith(sessionId, draft.text, [], expect.objectContaining({ expertise }))
  })

  it('budgets the complete edited frame before discarding an unacknowledged prompt', async () => {
    const check = vi.spyOn(budget, 'checkUserMessageBudget').mockReturnValue(false)
    const { result } = editUnconfirmed()
    const sessionReferences = [{ sessionId: 'session-b' }]
    await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit({ ...draft, sessionReferences }))
    expect(check).toHaveBeenCalledWith({ type: 'user_message', content: draft.text, attachments: [], sessionReferences, expertise })
    expect(useChatStore.getState().sessions[sessionId]!.messages).toHaveLength(1)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
  })

  it('keeps the original bubble when the effective CLI cannot send expertise', async () => {
    const createId = vi.spyOn(wsManager, 'createClientMessageId')
    const { result } = editUnconfirmed()
    const submit = result.current.editActionByMessageId.get(prompt.id)!.onSubmit
    act(() => useSessionCliRuntimeStore.getState().apply(sessionId, 'installed'))
    await act(async () => submit(draft))
    expect(useChatStore.getState().sessions[sessionId]!.messages).toHaveLength(1)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(createId).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts.at(-1)?.message).toBe('expertise.unavailable')
  })

  it('keeps an expert turn intact on a client without local expertise support', async () => {
    useExpertiseStore.setState({ status: 'disabled' })
    const { result } = setup({ messages: [prompt, messages[1]!] })
    await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(result.current.editActionByMessageId.get(prompt.id)!.getDraft().text).toBe(draft.text)
    expect(useUIStore.getState().toasts.at(-1)?.message).toBe('expertise.unavailable')
  })

  it('refuses a lean session before preview or rewind', async () => {
    useSessionStore.setState({ sessions: [{
      id: sessionId, agentProfile: 'lean', title: 'Lean', createdAt: '', modifiedAt: '', messageCount: 2,
      projectPath: '/tmp/project', workDir: '/tmp/project', workDirExists: true,
    }] })
    const { result } = setup({ messages: [prompt, messages[1]!] })
    await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
  })

  it('rechecks the runtime when confirming a rewind and keeps the editor draft on refusal', async () => {
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(codePreview)
    const { result } = setup({ messages: [prompt, messages[1]!] })
    act(() => result.current.editActionByMessageId.get(prompt.id)!.onStart())
    await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
    const confirm = result.current.dialog.actions[2]!.onClick
    act(() => useSessionCliRuntimeStore.getState().request(sessionId, 'installed'))
    await act(async () => confirm())
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
    expect(sessionsApi.rewind).toHaveBeenCalledWith(sessionId, expect.objectContaining({ dryRun: true }))
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(result.current.dialog.open).toBe(false)
    expect(result.current.editActionByMessageId.get(prompt.id)!.getDraft().text).toBe(draft.text)
  })

  it('checks again before an automatic rewind if an engine took over during the preview', async () => {
    const pending = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockReturnValueOnce(pending.promise)
    const { result } = setup({ messages: [prompt, messages[1]!] })
    act(() => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
    act(() => useChatStore.setState(state => ({
      sessions: { [sessionId]: { ...state.sessions[sessionId]!, antigravity: { state: 'active' } } },
    })))
    await act(async () => { pending.resolve(preview) })
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts.at(-1)?.message).toBe('expertise.unavailable')
  })

  it.each(['rewound', 'unconfirmed'])('returns expertise and text to the composer on a refused %s send', async source => {
    vi.spyOn(wsManager, 'createClientMessageId').mockReturnValueOnce('refused')
    vi.mocked(useChatStore.getState().sendMessage).mockReturnValueOnce(false)
    const prefill = vi.spyOn(useChatStore.getState(), 'queueComposerPrefill')
    const { result } = source === 'unconfirmed' ? editUnconfirmed() : setup({ messages: [prompt, messages[1]!] })
    await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
    expect(prefill).toHaveBeenCalledWith(sessionId, { text: draft.text, attachments: [], expertise }, { restoreMissingSession: true })
    expect(useChatStore.getState().sessions[sessionId]?.composerPrefill?.expertise).toEqual(expertise)
    expect(useChatStore.getState().sessions[sessionId]?.composerPrefill).not.toHaveProperty('preparedCliInput')
  })

  it('keeps a refused edit and its expertise in a paused row if another draft has arrived', async () => {
    const store = useChatStore.getState()
    vi.spyOn(wsManager, 'createClientMessageId').mockReturnValueOnce('refused')
    const newer = { input: 'A separate draft', attachments: [] }
    const writing: ExpertiseSelection = { version: 1, ids: ['writing'] }
    vi.mocked(store.sendMessage).mockImplementationOnce(() => {
      store.setComposerDraft(sessionId, newer)
      store.setComposerExpertise(sessionId, writing)
      return false
    })
    const { result } = editUnconfirmed()
    await act(async () => result.current.editActionByMessageId.get(prompt.id)!.onSubmit(draft))
    const session = store.getSession(sessionId)
    expect(session.composerDraft).toEqual(newer)
    expect(session.composerExpertise).toEqual(writing)
    expect(session.composerPrefill).toBeFalsy()
    expect(session.queuedUserMessages).toMatchObject([{ paused: true, content: draft.text, expertise }])
    expect(session.queuedUserMessages![0]).not.toHaveProperty('preparedCliInput')
    expect(session.queuedUserMessages![0]).not.toHaveProperty('clientMessageId')
    const synchronized = vi.spyOn(wsManager, 'isSynchronized').mockReturnValue(false)
    expect(store.sendQueuedUserMessage(sessionId, session.queuedUserMessages![0]!.id)).toBe(false)
    expect(store.getSession(sessionId).queuedUserMessages).toEqual(session.queuedUserMessages)
    expect(store.sendMessage).toHaveBeenCalledOnce()
    synchronized.mockReturnValue(true)
    expect(store.sendQueuedUserMessage(sessionId, session.queuedUserMessages![0]!.id)).toBe(true)
    expect(store.sendMessage).toHaveBeenCalledTimes(2)
    expect(store.sendMessage).toHaveBeenLastCalledWith(sessionId, draft.text, [], expect.objectContaining({ expertise }))
  })

  it.each(['loading', 'failed'] as const)('keeps an undone legacy turn general while preferences are %s', status => {
    useExpertiseStore.setState({ status, preferences: undefined })
    expect(restoreUserMessageDraft(sessionId, draft, translate)).toBe(true)
    const store = useChatStore.getState()
    const restored = store.getSession(sessionId).composerPrefill!
    useExpertiseStore.setState({ status: 'ready' })
    store.clearComposerPrefill(sessionId, restored.nonce)
    expect(store.getSession(sessionId).composerExpertise).toEqual({ version: 1, ids: [] })
  })
})

describe('useUserMessageEditResend session and recovery boundaries', () => {
  beforeEach(() => {
    useChatStore.setState({ ...useChatStore.getInitialState(), sessions: { 'session-a': makeSession(), 'session-b': makeSession() } }, true)
    useUIStore.setState({ toasts: [] })
    vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
    vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(preview)
    vi.spyOn(useChatStore.getState(), 'sendMessage').mockImplementation(() => {})
  })

  const initialSelections = useSessionRuntimeStore.getState().selections
  const teamsEnabled = useSettingsStore.getState().agentTeamsEnabled

  afterEach(() => {
    vi.restoreAllMocks()
    useSessionRuntimeStore.setState({ selections: initialSelections })
    useSettingsStore.setState({ agentTeamsEnabled: teamsEnabled })
  })

  function localWorkspace() {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = '/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  }

  function updateSession(changes: Partial<PerSessionState>) {
    useChatStore.setState(state => ({
      sessions: { ...state.sessions, 'session-a': { ...state.sessions['session-a']!, ...changes } },
    }))
  }

  const localReceipt: SessionRewindResponse = {
    ...codePreview, mode: 'conversation', conversation: { messagesRemoved: 2, removedMessageIds: ['shared-user', 'reply'] },
  }

  it('previews and commits a phone-local edit by original id and text once, even with file evidence', async () => {
    localWorkspace()
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(codePreview).mockResolvedValue(localReceipt)
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockImplementation(async () => updateSession({ messages: [] }))
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    const selector = { targetUserMessageId: 'shared-user', expectedContent: 'continue', mode: 'conversation' }
    expect(vi.mocked(sessionsApi.rewind).mock.calls).toEqual([
      ['session-a', { ...selector, dryRun: true }], ['session-a', selector],
    ])
    expect(result.current.dialog.open).toBe(false)
    expect(useChatStore.getState().sendMessage).toHaveBeenCalledExactlyOnceWith('session-a', draft.text, [], expect.any(Object))
  })

  it('binds the phone-local commit to the preview without sending an index or a file mode', async () => {
    localWorkspace()
    vi.mocked(sessionsApi.rewind)
      .mockResolvedValueOnce({ ...codePreview, previewToken: 'phone-snapshot', lastUserMessageId: 'shared-user' })
      .mockResolvedValueOnce(localReceipt)
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockImplementation(async () => updateSession({ messages: [] }))
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    const selector = { targetUserMessageId: 'shared-user', expectedContent: 'continue', mode: 'conversation' }
    expect(vi.mocked(sessionsApi.rewind).mock.calls).toEqual([
      ['session-a', { ...selector, dryRun: true }],
      ['session-a', { ...selector, previewToken: 'phone-snapshot' }],
    ])
    expect(useChatStore.getState().sendMessage).toHaveBeenCalledOnce()
  })

  it.each(['preview', 'history'])('keeps a late %s away from a replacement device with the same session id', async stage => {
    const workspace = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    const switchDevice = () => workspace.mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    vi.mocked(sessionsApi.rewind).mockImplementationOnce(async () => {
      if (stage === 'preview') switchDevice()
      return preview
    })
    const store = useChatStore.getState()
    const reload = vi.spyOn(store, 'reloadHistory').mockImplementation(async () => { switchDevice() })
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(stage === 'preview' ? 1 : 2)
    expect(reload).toHaveBeenCalledTimes(stage === 'preview' ? 0 : 1)
    expect(store.sendMessage).not.toHaveBeenCalled()
    expect(store.getSession('session-a').composerPrefill).toBeFalsy()
    expect(store.getSession('session-a').queuedUserMessages ?? []).toHaveLength(0)
  })

  it('retains the edited draft if the socket closes before the store observes a disconnect', async () => {
    const { result } = setup()
    vi.mocked(wsManager.isConnected).mockReturnValue(false)
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(result.current.editActionByMessageId.get('shared-user')!.getDraft()).toEqual(draft)
  })

  it('refuses to commit a local preview for another prompt', async () => {
    localWorkspace()
    vi.mocked(sessionsApi.rewind).mockResolvedValue({ ...preview, target: { ...target, targetUserMessageId: 'other' } })
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
  })

  it('rejects a team edit before preview when the engine is bound', async () => {
    updateSession({ antigravity: { state: 'resume' } })
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit({ ...draft, agentTeam: true }))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
  })

  it.each(['team disabled', 'model changed'])('blocks a team edit when %s after the preview', async change => {
    vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    const teamDraft = { ...draft, agentTeam: true }
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(teamDraft))
    if (change === 'team disabled') useSettingsStore.setState({ agentTeamsEnabled: false })
    else useSessionRuntimeStore.setState({ selections: { 'session-a': { providerId: null, modelId: 'changed' } } })
    await act(async () => result.current.dialog.actions[1]!.onClick())
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(result.current.editActionByMessageId.get('shared-user')!.getDraft()).toEqual(teamDraft)
  })

  it('keeps an edit in the original session if the selected model changes after rollback', async () => {
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockImplementation(async () => {
      useSessionRuntimeStore.setState({ selections: { 'session-a': { providerId: 'other', modelId: 'changed' } } })
    })
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions['session-a']!.composerPrefill?.text).toBe(draft.text)
  })

  it('requires a fresh edit if the selected model changes while typing', async () => {
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    act(() => result.current.editActionByMessageId.get('shared-user')!.onStart())
    useSessionRuntimeStore.setState({ selections: { 'session-a': { providerId: null, modelId: 'changed' } } })
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(result.current.editActionByMessageId.get('shared-user')!.getDraft()).toEqual(draft)
  })

  it('rejects a changed turn even when the later prompt count stayed the same', async () => {
    vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    updateSession({ historyMutationEpoch: 1 })
    await act(async () => result.current.dialog.actions[1]!.onClick())
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
  })

  it('checks the complete team frame again if the phone budget shrinks during confirmation', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    const teamDraft = { ...draft, text: 'x'.repeat(1024 * 1024 - 220), agentTeam: true, sessionReferences: [{ sessionId: 'source' }] }
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(teamDraft))
    workspace.remote = true
    await act(async () => result.current.dialog.actions[1]!.onClick())
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts.at(-1)?.type).toBe('error')
  })

  it.each(['wrong receipt', 'stale history'])('withholds the local resend after %s', async reason => {
    localWorkspace()
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockResolvedValue(
      reason === 'wrong receipt' ? { ...localReceipt, conversation: { messagesRemoved: 1, removedMessageIds: ['other'] } } : localReceipt,
    )
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockImplementation(async () => {
      if (reason === 'wrong receipt') updateSession({ messages: [] })
    })
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
  })

  it.each([
    { antigravity: { state: 'active' } },
    { awaitingReconnectSync: true },
    { chatState: 'thinking' },
    { messages: [{ id: 'shared-user', type: 'user_text', content: 'different', timestamp: 1 }] },
  ] satisfies Partial<PerSessionState>[])('rechecks the live session at confirmation for %o', async changes => {
    vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
    const stop = vi.spyOn(useChatStore.getState(), 'stopGeneration').mockReturnValue(false)
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit({ ...draft, agentTeam: true }))
    updateSession(changes)
    await act(async () => result.current.dialog.actions[1]!.onClick())
    expect(stop).not.toHaveBeenCalled()
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(result.current.editActionByMessageId.get('shared-user')!.getDraft()).toMatchObject({ ...draft, agentTeam: true })
  })

  it.each([false, true])('preserves paired code rollback and consumes a confirmation once (remote %s)', async remote => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.remote = remote
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    const confirm = result.current.dialog.actions[2]!.onClick
    await act(async () => { confirm(); confirm() })
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
    expect(sessionsApi.rewind).toHaveBeenLastCalledWith('session-a', {
      targetUserMessageId: 'shared-user', userMessageIndex: 0, expectedContent: 'continue', mode: 'both',
      expectedUserMessageCount: 1, expectedRestoreRevision: 'reviewed-files',
    })
    expect(useChatStore.getState().sendMessage).toHaveBeenCalledTimes(1)
  })

  it('does not offer another send after a transport exception with unknown delivery', async () => {
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockImplementation(async () => updateSession({ messages: [] }))
    const send = vi.mocked(useChatStore.getState().sendMessage).mockImplementation(() => { throw new Error('receipt lost') })
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit({ ...draft, agentTeam: true }))
    expect(send).toHaveBeenCalledOnce()
    expect(useChatStore.getState().sessions['session-a']?.composerPrefill).toBeFalsy()
    expect(useUIStore.getState().toasts.at(-1)).toMatchObject({ type: 'warning', message: 'teams.memberDeliveryUnknown' })
  })

  it('returns the team edit without queuing a send if the socket closes during reload', async () => {
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockImplementation(async () => {
      updateSession({ messages: [] })
      vi.mocked(wsManager.isConnected).mockReturnValue(false)
    })
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit({ ...draft, agentTeam: true }))
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions['session-a']?.composerPrefill).toMatchObject({ text: draft.text, agentTeam: true })
  })

  it('preserves a competing live prompt that arrives before the rewind receipt', async () => {
    const response = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockReturnValueOnce(response.promise)
    const history = vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })
    const { result } = setup()
    act(() => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    await waitFor(() => expect(sessionsApi.rewind).toHaveBeenCalledTimes(2))
    useChatStore.getState().handleServerMessage('session-a', { type: 'user_message_replay', content: 'Competing prompt' })
    await act(async () => { response.resolve(preview) })
    const current = useChatStore.getState()
    expect(current.sessions['session-a']?.messages).toContainEqual(expect.objectContaining({ content: 'Competing prompt' }))
    expect(history).not.toHaveBeenCalled()
    expect(current.sendMessage).not.toHaveBeenCalled()
    expect(current.sessions['session-a']?.composerPrefill?.text).toBe(draft.text)
  })

  it('withholds a resend after disconnect and reopen of the same session during rewind', async () => {
    const response = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockReturnValueOnce(response.promise)
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockImplementation(async () => updateSession({ messages: [] }))
    const { result } = setup()
    act(() => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    await waitFor(() => expect(sessionsApi.rewind).toHaveBeenCalledTimes(2))
    useChatStore.getState().disconnectSession('session-a')
    updateSession(makeSession())
    await act(async () => { response.resolve(preview) })
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions['session-a']?.composerPrefill?.text).toBe(draft.text)
  })

  it('drops a previous host’s late rewind result even when the session id is reused', async () => {
    const response = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockReturnValueOnce(response.promise)
    const reload = vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    act(() => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    await waitFor(() => expect(sessionsApi.rewind).toHaveBeenCalledTimes(2))
    act(() => endConnection())
    await act(async () => { response.resolve(preview) })
    expect(reload).not.toHaveBeenCalled()
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions['session-a']?.composerPrefill).toBeFalsy()
  })

  it.each(['runtime changed', 'send refused'])('returns the complete team edit to the composer after %s', async reason => {
    const send = vi.mocked(useChatStore.getState().sendMessage).mockReturnValue(false)
    const prefill = vi.spyOn(useChatStore.getState(), 'queueComposerPrefill')
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockImplementation(async () => {
      if (reason === 'runtime changed') updateSession({ antigravity: { state: 'active' } })
    })
    const { result } = setup()
    const teamDraft = { ...draft, agentTeam: true, sessionReferences: [{ sessionId: 'source' }] }
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(teamDraft))
    expect(send).toHaveBeenCalledTimes(reason === 'runtime changed' ? 0 : 1)
    expect(useChatStore.getState().sessions['session-a']?.composerPrefill).toMatchObject(teamDraft)
    expect(prefill).toHaveBeenCalledExactlyOnceWith('session-a', teamDraft, { restoreMissingSession: true })
    expect(useChatStore.getState().sessions['session-a']?.composerPrefill).toMatchObject(teamDraft)
  })

  function selectSourceTab() {
    const previous = useTabStore.getState().activeTabId
    onTestFinished(() => useTabStore.setState({ activeTabId: previous }))
    useTabStore.setState({ activeTabId: 'session-a' })
    return () => {
      useTabStore.setState({ activeTabId: 'session-b' })
      useTabStore.setState({ activeTabId: 'session-a' })
    }
  }

  it('rejects a captured confirmation after leaving and returning to the same panel', async () => {
    const leaveAndReturn = selectSourceTab()
    vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    const confirm = result.current.dialog.actions.at(-1)!.onClick
    act(leaveAndReturn)
    await act(async () => confirm())
    expect(sessionsApi.rewind).toHaveBeenCalledOnce()
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(result.current.editActionByMessageId.get('shared-user')!.getDraft()).toEqual(draft)
  })

  it.each(['commit', 'reload'])('recovers for the original tab visit without resending after a round trip during %s', async stage => {
    const leaveAndReturn = selectSourceTab()
    const committed = deferred<SessionRewindResponse>()
    const refreshed = deferred<void>()
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockReturnValueOnce(committed.promise)
    const store = useChatStore.getState()
    const reload = vi.spyOn(store, 'reloadHistory').mockReturnValueOnce(refreshed.promise)
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    if (stage === 'commit') act(leaveAndReturn)
    await act(async () => committed.resolve(preview))
    expect(reload).toHaveBeenCalledOnce()
    if (stage === 'reload') act(leaveAndReturn)
    await act(async () => refreshed.resolve())
    expect(store.sendMessage).not.toHaveBeenCalled()
    expect(store.getSession('session-a').composerPrefill?.text).toBe(draft.text)
    expect(store.getSession('session-b').composerPrefill).toBeFalsy()
  })

  it('ignores a submit captured by a cancelled editor after reopening the same row', async () => {
    const { result } = setup()
    const action = () => result.current.editActionByMessageId.get('shared-user')!
    act(() => action().onStart())
    const submit = action().onSubmit
    act(() => action().onCancel())
    act(() => action().onStart())
    act(() => action().onDraftChange({ ...draft, text: 'later' }))
    await act(async () => submit(draft))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(action().getDraft().text).toBe('later')
  })

  it('drops the prior host’s editor and callbacks when the next host reuses a session and row', async () => {
    const { result, rerender } = setup()
    const action = () => result.current.editActionByMessageId.get('shared-user')!
    act(() => action().onStart())
    const old = action()
    act(() => old.onDraftChange(draft))
    act(() => endConnection())
    rerender({ sessionId: 'session-a' })
    expect(action().editing).toBe(false)
    expect(action().getDraft().text).toBe('continue')
    act(() => old.onDraftChange(draft))
    await act(async () => old.onSubmit(draft))
    expect(action().getDraft().text).toBe('continue')
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
  })

  it('keeps a newer inline draft when an earlier preview resolves', async () => {
    const pending = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockReturnValueOnce(pending.promise)
    const { result } = setup()
    const action = () => result.current.editActionByMessageId.get('shared-user')!
    act(() => action().onStart())
    act(() => action().onSubmit(draft))
    act(() => action().onDraftChange({ ...draft, text: 'later' }))
    await act(async () => pending.resolve(preview))
    expect(sessionsApi.rewind).toHaveBeenCalledOnce()
    expect(action().getDraft().text).toBe('later')
    expect(action().submitting).toBe(false)
  })

  it.each(['preview', 'confirmation', 'refresh'])('retires an edit after brief CLI activity during %s', async stage => {
    const store = useChatStore.getState()
    const runBetweenRenders = () => {
      for (const state of ['running', 'idle']) {
        store.handleServerMessage('session-a', { type: 'system_notification', subtype: 'session_state_changed', data: { state } })
      }
    }
    vi.mocked(sessionsApi.rewind).mockImplementationOnce(async () => {
      if (stage === 'preview') runBetweenRenders()
      return stage === 'confirmation' ? codePreview : preview
    })
    const reload = vi.spyOn(store, 'reloadHistory').mockImplementation(async () => {
      if (stage === 'refresh') runBetweenRenders()
      updateSession({ messages: [] })
    })
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    if (stage === 'confirmation') {
      const confirm = result.current.dialog.actions.at(-1)!.onClick
      act(runBetweenRenders)
      await act(async () => confirm())
    }
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(stage === 'refresh' ? 2 : 1)
    expect(reload).toHaveBeenCalledTimes(stage === 'refresh' ? 1 : 0)
    expect(store.sendMessage).not.toHaveBeenCalled()
    if (stage === 'refresh') expect(store.getSession('session-a').composerPrefill?.text).toBe(draft.text)
    else expect(result.current.editActionByMessageId.get('shared-user')!.getDraft()).toEqual(draft)
  })

  it('keeps the inline draft while the CLI is still running behind an idle chat', async () => {
    updateSession({ cliRunState: 'running' })
    const { result } = setup()
    const action = () => result.current.editActionByMessageId.get('shared-user')!
    act(() => action().onStart())
    await act(async () => action().onSubmit(draft))
    expect(action().getDraft()).toEqual(draft)
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
  })

  it('preserves the edited local bubble after a late CLI receipt removes its replace action', async () => {
    const row = { id: 'unconfirmed', type: 'user_text', content: 'continue', timestamp: 1, awaitingReplay: true } as const
    const local = { target: { messageId: row.id, expectedContent: row.content }, unconfirmed: true } as const
    updateSession({ messages: [row] })
    const { result, rerender } = setup({ messages: [row], turnCards: [local] })
    const action = () => result.current.editActionByMessageId.get(row.id)!
    act(() => action().onStart())
    act(() => action().onDraftChange(draft))
    const submit = action().onSubmit
    updateSession({ pendingCliInputs: [{
      id: row.id, messageUuid: 'accepted', content: row.content, displayContent: row.content, createdAt: 1,
    }] })
    rerender({ sessionId: 'session-a', messages: [row], turnCards: [] })
    expect(action()).toMatchObject({ editing: true, disabled: true })
    await act(async () => submit(draft))
    expect(action().getDraft()).toEqual(draft)
    expect(useChatStore.getState().getSession('session-a').messages).toEqual([row])
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
  })

  it.each([
    { windowed: false, sameBranch: false },
    { windowed: true, sameBranch: false },
    { windowed: true, sameBranch: true },
  ])('checks retained prompt identity on history replacement (windowed=$windowed, sameBranch=$sameBranch)', async ({ windowed, sameBranch }) => {
    const earlier = { id: 'earlier', type: 'user_text', content: 'same', transcriptMessageId: 'original', timestamp: 0 } as const
    const history = [earlier, ...messages]
    const older = windowed ? [{ ...earlier, id: 'older', transcriptMessageId: 'older' }] : []
    const selected = { ...target, userMessageIndex: older.length + 1, userMessageCount: older.length + 2 }
    updateSession({ messages: history, historyWindowed: windowed })
    vi.mocked(sessionsApi.rewind).mockResolvedValue({ ...preview, target: selected })
    const store = useChatStore.getState()
    vi.spyOn(store, 'reloadHistory').mockImplementation(async () => {
      const retained = { ...earlier, id: 'reloaded', transcriptMessageId: sameBranch ? 'original' : 'other-branch' }
      updateSession({ messages: [...older, retained], historyWindowed: false })
    })
    const visible = { targetUserMessageId: target.targetUserMessageId, userMessageIndex: 1 }
    const { result } = setup({ messages: history, turnCards: [{ target: card.target, checkpoint: { target: visible } }] })
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(store.reloadHistory).toHaveBeenCalledOnce()
    expect(store.sendMessage).toHaveBeenCalledTimes(sameBranch ? 1 : 0)
    if (!sameBranch) expect(store.getSession('session-a').composerPrefill?.text).toBe(draft.text)
  })

  it.each(['removed', 'retained'])('reads back a lost rewind response once without replaying the edit (%s)', async outcome => {
    const store = useChatStore.getState()
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockRejectedValueOnce(new TypeError('Network unavailable'))
    const read = vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({
      messages: outcome === 'removed' ? [] : [
        { type: 'user', id: 'shared-user', content: 'continue', timestamp: '2026-01-01T00:00:00Z' },
      ],
    })
    const { result } = setup()
    const action = () => result.current.editActionByMessageId.get('shared-user')!
    act(() => action().onStart())
    await act(async () => action().onSubmit(draft))
    expect(read).toHaveBeenCalledOnce()
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
    expect(store.sendMessage).not.toHaveBeenCalled()
    if (outcome === 'removed') {
      expect(store.getSession('session-a').composerPrefill?.text).toBe(draft.text)
    } else {
      expect(action().getDraft()).toEqual(draft)
      expect(store.getSession('session-a').composerPrefill).toBeFalsy()
    }
  })

  it('uses the same paired host for readback after the phone bridge loses the receipt', async () => {
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockRejectedValueOnce(new Error('Host unavailable'))
    const read = vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(read).toHaveBeenCalledOnce()
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().getSession('session-a').composerPrefill?.text).toBe(draft.text)
  })

  it('keeps a paused edit through the reconnect history read after a simultaneous socket and receipt loss', async () => {
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockImplementationOnce(async () => {
      updateSession({
        connectionState: 'reconnecting', awaitingReconnectSync: true, connectionSnapshotReady: false,
        historyStatus: 'idle', historyHydrated: false,
      })
      throw new TypeError('Network unavailable')
    })
    const read = vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })
    const store = useChatStore.getState()
    const { result } = setup()
    const action = () => result.current.editActionByMessageId.get('shared-user')!
    act(() => action().onStart())
    await act(async () => action().onSubmit(draft))
    expect(read).not.toHaveBeenCalled()
    act(() => {
      updateSession({ connectionState: 'connected' })
      store.handleServerMessage('session-a', { type: 'session_state', turnState: 'idle' })
    })
    await waitFor(() => expect(store.getSession('session-a').historyHydrated).toBe(true))
    expect(read).toHaveBeenCalledOnce()
    expect(store.getSession('session-a').messages).toEqual([])
    expect(store.getSession('session-a').queuedUserMessages).toMatchObject([
      { paused: true, recoveredFromRewind: true, content: draft.text },
    ])
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
    expect(store.sendMessage).not.toHaveBeenCalled()
  })

  it('keeps the full edit on a preview conflict without reloading or resending', async () => {
    const reload = vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    vi.mocked(sessionsApi.rewind)
      .mockResolvedValueOnce({ ...codePreview, previewToken: 'first-preview' })
      .mockRejectedValueOnce(new Error('Preview changed. Review it again.'))
    const withContext: UserMessageEditDraft = {
      ...draft,
      attachments: [{ id: 'file', type: 'file', name: 'app.ts', path: '/repo/app.ts', quote: 'value', sendable: true }],
      sessionReferences: [{ sessionId: 'referenced-session' }],
    }
    const { result } = setup()
    const action = () => result.current.editActionByMessageId.get('shared-user')!
    act(() => action().onStart())
    await act(async () => action().onSubmit(withContext))
    const restore = result.current.dialog.actions.at(-1)!.onClick
    await act(async () => restore())
    expect(sessionsApi.rewind).toHaveBeenLastCalledWith('session-a', expect.objectContaining({
      mode: 'both', previewToken: 'first-preview', expectedRestoreRevision: 'reviewed-files',
    }))
    expect(result.current.dialog.open).toBe(false)
    expect(action().editing).toBe(true)
    expect(action().getDraft()).toEqual(withContext)
    expect(useUIStore.getState().toasts.at(-1)?.type).toBe('error')
    await act(async () => restore())
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
    expect(reload).not.toHaveBeenCalled()
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
  })

  it('invalidates captured confirmations on cancel, including after reopening the same edit', async () => {
    vi.mocked(sessionsApi.rewind).mockResolvedValue({ ...codePreview, previewToken: 'preview' })
    const { result } = setup()
    const submit = () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft)
    await act(async () => submit())
    const old = result.current.dialog.actions.at(-1)!.onClick
    act(() => result.current.dialog.onClose())
    await act(async () => submit())
    await act(async () => old())
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
    expect(result.current.dialog.open).toBe(true)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
  })

  it('ignores a text-only preview that resolves after cancelling the editor', async () => {
    const pending = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockReturnValueOnce(pending.promise)
    const { result } = setup()
    const action = () => result.current.editActionByMessageId.get('shared-user')!
    act(() => action().onStart())
    act(() => action().onSubmit(draft))
    act(() => action().onCancel())
    await act(async () => { pending.resolve(preview) })
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
  })

  it('passes the history binding on an immediate conversation-only resend', async () => {
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce({ ...preview, previewToken: 'text-preview' })
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(sessionsApi.rewind).toHaveBeenLastCalledWith('session-a', expect.objectContaining({
      mode: 'conversation', previewToken: 'text-preview',
    }))
    expect(useChatStore.getState().sendMessage).toHaveBeenCalledTimes(1)
  })

  it('keeps an explicit conversation choice when a file preview lacks a revision', async () => {
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce({ ...codePreview, restoreRevision: undefined })
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(result.current.dialog.actions.map(a => a.label)).toEqual(['common.cancel', 'chat.editResendConversationOnly'])
    expect(sessionsApi.rewind).toHaveBeenCalledOnce()
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    await act(async () => result.current.dialog.actions[1]!.onClick())
    expect(sessionsApi.rewind).toHaveBeenLastCalledWith('session-a', expect.objectContaining({ mode: 'conversation' }))
    expect(useChatStore.getState().sendMessage).toHaveBeenCalledOnce()
  })

  it.each([preview, codePreview])('ignores a pending preview after switching session instead of rewinding either session', async (response) => {
    const pending = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockReturnValueOnce(pending.promise)
    const { result, rerender } = setup()
    act(() => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    rerender({ sessionId: 'session-b' })
    await act(async () => { pending.resolve(response) })
    expect(result.current.dialog.open).toBe(false)
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
  })

  it('rejects a captured editor submit action after switching session', async () => {
    const { result, rerender } = setup()
    const submitOld = result.current.editActionByMessageId.get('shared-user')!.onSubmit
    rerender({ sessionId: 'session-b' })
    await act(async () => submitOld(draft))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
  })

  it('rejects oversized UTF-8 content before rewinding or discarding the original', async () => {
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit({
      ...draft, text: '🌏'.repeat(4 * 1024 * 1024),
    }))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts.at(-1)?.type).toBe('error')
  })

  it('ignores a stale preview even after switching back to its original session', async () => {
    const pending = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockReturnValueOnce(pending.promise)
    const { result, rerender } = setup()
    act(() => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    rerender({ sessionId: 'session-b' })
    rerender({ sessionId: 'session-a' })
    await act(async () => { pending.resolve(codePreview) })
    expect(result.current.dialog.open).toBe(false)
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
  })

  it('hides the old dialog and rejects its captured action after switching session', async () => {
    vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
    const { result, rerender } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(result.current.dialog.open).toBe(true)
    const confirmOld = result.current.dialog.actions[1]!.onClick
    rerender({ sessionId: 'session-b' })
    expect(result.current.dialog.open).toBe(false)
    await act(async () => confirmOld())
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
  })

  it('refuses a preview that selected a different same-text prompt', async () => {
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce({
      ...preview, target: { ...target, targetUserMessageId: 'another-prompt' },
    })
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(sessionsApi.rewind).toHaveBeenCalledOnce()
    expect(result.current.dialog.open).toBe(false)
    expect(useUIStore.getState().toasts.at(-1)).toMatchObject({ type: 'warning', message: 'chat.rewindStale' })
    expect(result.current.editActionByMessageId.get('shared-user')!.getDraft()).toEqual(draft)
  })

  it('consumes one confirmation only once and ignores it after cancellation', async () => {
    vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
    vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    const cancelled = result.current.dialog.actions[1]!.onClick
    act(() => result.current.dialog.onClose())
    await act(async () => cancelled())
    expect(sessionsApi.rewind).toHaveBeenCalledOnce()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    const confirm = result.current.dialog.actions[1]!.onClick
    await act(async () => {
      confirm()
      confirm()
    })
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(3)
    expect(vi.mocked(sessionsApi.rewind).mock.calls[2]![1]).not.toHaveProperty('expectedRestoreRevision')
    expect(useChatStore.getState().sendMessage).toHaveBeenCalledOnce()
  })

  it('hands the edit back if a new turn arrived during a committed rewind', async () => {
    const pending = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockReturnValueOnce(pending.promise)
    const store = useChatStore.getState()
    const reload = vi.spyOn(store, 'reloadHistory').mockResolvedValue(undefined)
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
    store.handleServerMessage('session-a', { type: 'user_message_replay', messageUuid: 'turn-B', content: 'New B' })
    store.handleServerMessage('session-a', { type: 'status', state: 'idle' })
    await act(async () => pending.resolve(preview))
    expect(reload).not.toHaveBeenCalled()
    expect(store.sendMessage).not.toHaveBeenCalled()
    expect(store.getSession('session-a').composerPrefill?.text).toBe(draft.text)
    expect(store.getSession('session-a').messages.at(-1)).toMatchObject({ content: 'New B' })
  })

  it('keeps an approval received during history reload even when an idle status follows it', async () => {
    const history = deferred<Awaited<ReturnType<typeof sessionsApi.getFullHistory>>>()
    const load = vi.spyOn(sessionsApi, 'getFullHistory').mockReturnValueOnce(history.promise)
    const store = useChatStore.getState()
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(load).toHaveBeenCalledOnce()
    store.handleServerMessage('session-a', { type: 'permission_request', requestId: 'B', toolName: 'Read', input: {} })
    store.handleServerMessage('session-a', { type: 'status', state: 'idle' })
    await act(async () => history.resolve({ messages: [] }))
    expect(store.getSession('session-a').pendingPermission?.requestId).toBe('B')
    expect(store.sendMessage).not.toHaveBeenCalled()
    expect(store.getSession('session-a').composerPrefill?.text).toBe(draft.text)
  })

  it('preserves the edited draft when the store explicitly rejects the post-rewind send', async () => {
    const store = useChatStore.getState()
    vi.spyOn(store, 'reloadHistory').mockResolvedValue(undefined)
    vi.mocked(store.sendMessage).mockReturnValueOnce(false)
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(store.sendMessage).toHaveBeenCalledOnce()
    expect(store.getSession('session-a').composerPrefill?.text).toBe(draft.text)
  })

  it('does not offer an automatic retry when a post-rewind write has an unknown outcome', async () => {
    const store = useChatStore.getState()
    vi.spyOn(store, 'reloadHistory').mockResolvedValue(undefined)
    vi.mocked(store.sendMessage).mockImplementationOnce(() => { throw new Error('socket closed during write') })
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(store.sendMessage).toHaveBeenCalledOnce()
    expect(store.getSession('session-a').queuedUserMessages ?? []).toHaveLength(0)
    expect(store.getSession('session-a').composerPrefill).toBeFalsy()
    expect(useUIStore.getState().toasts.at(-1)?.message).toBe('settings.runtime.native.unknown')
  })

  it('keeps a saved draft and its approval when the edited turn returns after an intervening request', async () => {
    const pending = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockReturnValueOnce(pending.promise)
    const store = useChatStore.getState()
    const saved = { input: 'later question', attachments: [] }
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit({
      ...draft, agentTeam: true,
      attachments: [{ id: 'file', type: 'file', name: 'app.ts', path: '/repo/app.ts', lineStart: 3, quote: 'value', sendable: true }],
    }))
    store.setComposerDraft('session-a', saved)
    store.handleServerMessage('session-a', { type: 'permission_request', requestId: 'B', toolName: 'Read', input: {} })
    await act(async () => pending.resolve(preview))
    const session = store.getSession('session-a')
    expect(session.pendingPermission?.requestId).toBe('B')
    expect(store.sendMessage).not.toHaveBeenCalled()
    expect(session.composerDraft).toEqual(saved)
    expect(session.composerPrefill).toBeFalsy()
    expect(session.queuedUserMessages).toMatchObject([{
      paused: true, recoveredFromRewind: true, content: expect.stringContaining('edited prompt'),
      attachments: [{ path: '/repo/app.ts', lineStart: 3, quote: 'value' }],
      composer: { prefix: expect.stringContaining('<agent-team-request>') },
    }])
    expect(session.queuedUserMessages![0]!.composer?.prefix).toContain('Referenced workspace context:')
  })

  it('finishes an already committed rewind in its original session after navigation', async () => {
    const pending = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockReturnValueOnce(pending.promise)
    const reload = vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
    const { result, rerender } = setup()
    act(() => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    await waitFor(() => expect(sessionsApi.rewind).toHaveBeenCalledTimes(2))
    rerender({ sessionId: 'session-b' })
    await act(async () => { pending.resolve(preview) })
    expect(reload).toHaveBeenCalledWith('session-a', expect.objectContaining({ messages }), { requireApplied: true })
    expect(useChatStore.getState().sendMessage).toHaveBeenCalledWith('session-a', draft.text, [], expect.any(Object))
  })

  it('recovers the draft when its source tab closes during the committed rewind', async () => {
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })
    const pending = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockResolvedValueOnce(preview).mockReturnValueOnce(pending.promise)
    const withContext: UserMessageEditDraft = {
      ...draft,
      attachments: [{ id: 'file', type: 'file', name: 'app.ts', path: '/repo/app.ts', lineStart: 3, quote: 'value', sendable: true }],
      sessionReferences: [{ sessionId: 'referenced-session' }],
    }
    const { result, unmount } = setup()
    act(() => result.current.editActionByMessageId.get('shared-user')!.onSubmit(withContext))
    await waitFor(() => expect(sessionsApi.rewind).toHaveBeenCalledTimes(2))
    act(() => useChatStore.getState().disconnectSession('session-a'))
    unmount()
    await act(async () => { pending.resolve(preview) })
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions['session-a']?.composerPrefill).toMatchObject({
      text: draft.text, attachments: withContext.attachments, sessionReferences: withContext.sessionReferences,
    })
    expect(useChatStore.getState().sessions['session-b']?.composerPrefill).toBeUndefined()
  })

  it('isolates drafts in branched sessions that share a transcript message id', () => {
    const { result, rerender } = setup()
    act(() => {
      const action = result.current.editActionByMessageId.get('shared-user')!
      action.onStart()
      action.onDraftChange(draft)
    })
    rerender({ sessionId: 'session-b' })
    expect(result.current.editActionByMessageId.get('shared-user')!.editing).toBe(false)
    expect(result.current.editActionByMessageId.get('shared-user')!.getDraft().text).toBe('continue')
    rerender({ sessionId: 'session-a' })
    expect(result.current.editActionByMessageId.get('shared-user')!.getDraft().text).toBe(draft.text)
  })

  it('rejects a stale full reload even when an older host omitted the removed ids', async () => {
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [
      { type: 'user', id: 'shared-user', content: 'continue', timestamp: '2026-01-01T00:00:00Z' },
    ] })
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(2)
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    const session = useChatStore.getState().sessions['session-a']!
    expect(session.messages).toBe(messages)
    expect(session.composerPrefill?.text).toBe(draft.text)
  })

  it('hands the complete draft to the composer when the real history reload fails', async () => {
    vi.spyOn(sessionsApi, 'getFullHistory').mockRejectedValue(new Error('history offline'))
    const original = useExpertiseStore.getState()
    onTestFinished(() => useExpertiseStore.setState(original, true))
    useExpertiseStore.setState({ status: 'ready' })
    useChatStore.getState().setComposerExpertise('session-a', { version: 1, ids: ['coding'] })
    const withContext: UserMessageEditDraft = {
      ...draft,
      attachments: [{ id: 'file', type: 'file', name: 'app.ts', path: '/repo/app.ts', lineStart: 3, lineEnd: 5, quote: 'for (;;) {}', sendable: true }],
      sessionReferences: [{ sessionId: 'referenced-session' }],
    }
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(withContext))
    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions['session-a']!.composerPrefill).toMatchObject({
      text: draft.text, attachments: withContext.attachments, sessionReferences: withContext.sessionReferences,
      expertise: { version: 1, ids: [] },
    })
    const pending = useChatStore.getState().sessions['session-a']!
    expect(pending.composerExpertise).toEqual({ version: 1, ids: ['coding'] })
    act(() => useChatStore.getState().clearComposerPrefill('session-a', pending.composerPrefill!.nonce))
    expect(useChatStore.getState().sessions['session-a']!.composerExpertise).toEqual({ version: 1, ids: [] })
    expect(useUIStore.getState().toasts).toContainEqual(expect.objectContaining({ type: 'warning' }))
  })

  it('keeps skill pills when the failed resend is handed back to the composer', async () => {
    vi.spyOn(sessionsApi, 'getFullHistory').mockRejectedValue(new Error('history offline'))
    const mentions = [{
      kind: 'skill' as const, id: 'frontend-design', label: 'Frontend Design', modelText: 'Use the frontend-design skill',
      path: '', isDirectory: false, tokenOrdinal: 0,
    }]
    const withPill: UserMessageEditDraft = { ...draft, text: '@Frontend Design landing page', mentions }
    const { result } = setup()
    await act(async () => result.current.editActionByMessageId.get('shared-user')!.onSubmit(withPill))
    expect(useChatStore.getState().sessions['session-a']!.composerPrefill).toMatchObject({
      text: withPill.text, mentions,
    })
  })

  it('ignores a failed preview after the editor unmounts', async () => {
    const pending = deferred<SessionRewindResponse>()
    vi.mocked(sessionsApi.rewind).mockReturnValueOnce(pending.promise)
    const { result, unmount } = setup()
    act(() => result.current.editActionByMessageId.get('shared-user')!.onSubmit(draft))
    unmount()
    await act(async () => { pending.reject(new Error('late failure')) })
    expect(useUIStore.getState().toasts).toEqual([])
    expect(sessionsApi.rewind).toHaveBeenCalledTimes(1)
  })

  // The action used to vanish whenever an edit could not start, which read as
  // the feature being gone. It now stays, disabled, and says why.
  describe('availability', () => {
    type Result = ReturnType<typeof setup>['result']
    const actionOf = (result: Result) => result.current.editActionByMessageId.get('shared-user')

    it('keeps a blocked prompt visible with the reason, refuses its submit, and re-enables it once unblocked', async () => {
      const { result, rerender } = setup({ blockedReason: 'Wait for background tasks' })
      expect(actionOf(result)).toMatchObject({ disabled: true, disabledReason: 'Wait for background tasks' })
      await act(async () => actionOf(result)!.onSubmit(draft))
      expect(sessionsApi.rewind).not.toHaveBeenCalled()

      rerender({ sessionId: 'session-a' })
      expect(actionOf(result)).toMatchObject({ disabled: false })
      expect(actionOf(result)!.disabledReason).toBeUndefined()
    })

    it('reports the block before a missing rewind target', () => {
      const { result } = setup({ turnCards: [], blockedReason: 'Wait for this turn', pendingReason: 'Checking' })
      expect(actionOf(result)).toMatchObject({ disabled: true, disabledReason: 'Wait for this turn' })
    })

    it('says a prompt is being checked until its own target arrives', () => {
      const { result, rerender } = setup({ turnCards: [], pendingReason: 'Checking' })
      expect(actionOf(result)).toMatchObject({ disabled: true, disabledReason: 'Checking' })
      // Other prompts may still be loading; this one already has its target.
      rerender({ sessionId: 'session-a', turnCards: [card], pendingReason: 'Checking' })
      expect(actionOf(result)).toMatchObject({ disabled: false })
      expect(actionOf(result)!.disabledReason).toBeUndefined()
    })

    it('offers nothing once the settled targets leave the prompt out', () => {
      const { result } = setup({ turnCards: [] })
      expect(actionOf(result)).toBeUndefined()
    })

    it('keeps an open editor and its draft while background work blocks the edit', () => {
      const { result, rerender } = setup()
      act(() => {
        actionOf(result)!.onStart()
        actionOf(result)!.onDraftChange(draft)
      })
      // Running background tasks also withhold the turn cards.
      rerender({ sessionId: 'session-a', turnCards: [], blockedReason: 'Wait for background tasks' })
      expect(actionOf(result)).toMatchObject({ editing: true, disabled: true, disabledReason: 'Wait for background tasks' })
      expect(actionOf(result)!.getDraft().text).toBe(draft.text)
    })

    it('never offers the files back for a conversation-only target, whatever the dry run finds', async () => {
      vi.mocked(sessionsApi.rewind).mockResolvedValue(codePreview)
      vi.spyOn(useChatStore.getState(), 'reloadHistory').mockResolvedValue(undefined)
      const { result } = setup({ turnCards: [{ ...card, conversationOnly: true }] })
      await act(async () => actionOf(result)!.onSubmit(draft))
      await waitFor(() => expect(sessionsApi.rewind).toHaveBeenCalledTimes(2))
      expect(sessionsApi.rewind).toHaveBeenLastCalledWith('session-a', expect.objectContaining({ mode: 'conversation' }))
      expect(result.current.dialog.open).toBe(false)
      await waitFor(() => expect(useChatStore.getState().sendMessage).toHaveBeenCalledWith('session-a', draft.text, [], expect.any(Object)))
    })
  })
})

describe('useUserMessageEditResend unconfirmed prompt', () => {
  const unconfirmedMessages: UIMessage[] = [
    { id: 'lost', type: 'user_text', content: 'Build a pgae', awaitingReplay: true, timestamp: 1 },
  ]
  const unconfirmedCard: EditableTurnCard = { target: { messageId: 'lost', expectedContent: 'Build a pgae' }, unconfirmed: true }

  function setupUnconfirmed(storeMessages: UIMessage[] = unconfirmedMessages) {
    useChatStore.setState({
      ...useChatStore.getInitialState(),
      sessions: { 'session-a': { ...makeSession(), messages: storeMessages } },
    }, true)
    useUIStore.setState({ toasts: [] })
    vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
    vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(preview)
    vi.spyOn(useChatStore.getState(), 'sendMessage').mockImplementation(() => {})
    return renderHook(() => useUserMessageEditResend({
      sessionId: 'session-a',
      messages: unconfirmedMessages,
      turnCards: [unconfirmedCard],
      completedMessageIds: new Set(),
      blockedReason: null,
      pendingReason: null,
      disabled: false, rewindingTurnId: null, setRewindingTurnId: vi.fn(), t: translate,
    }))
  }

  afterEach(() => { vi.restoreAllMocks() })

  it('drops the unsent bubble and sends the edit without touching the transcript', async () => {
    const { result } = setupUnconfirmed()
    act(() => result.current.editActionByMessageId.get('lost')!.onStart())
    await act(async () => result.current.editActionByMessageId.get('lost')!.onSubmit({ ...draft, text: 'Build a page' }))

    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions['session-a']!.messages).toEqual([])
    expect(useChatStore.getState().sendMessage).toHaveBeenCalledWith('session-a', 'Build a page', [], expect.any(Object))
    expect(result.current.editActionByMessageId.get('lost')!.editing).toBe(false)
  })

  it('restores a refused unconfirmed edit with its real mentions and file without retrying', async () => {
    const { result } = setupUnconfirmed()
    const store = useChatStore.getState()
    const send = vi.mocked(store.sendMessage).mockReturnValueOnce(false)
    const edit = {
      text: 'Run @review', sessionReferences: [{ sessionId: 'source' }],
      attachments: [{ id: 'file', type: 'file' as const, name: 'guide.md', path: '/repo/guide.md', sendable: true }],
      mentions: [{ kind: 'skill' as const, id: 'review', label: 'review', modelText: 'Use skill "review" for this request.',
        path: '', isDirectory: false, tokenOrdinal: 0 }],
    }
    await act(async () => result.current.editActionByMessageId.get('lost')!.onSubmit(edit))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledOnce()
    expect(store.getSession('session-a').composerPrefill).toMatchObject(edit)
    expect(useUIStore.getState().toasts.at(-1)?.message).toBe('settings.runtime.native.not_sent')
  })

  it('keeps the original unconfirmed bubble if an approval arrived before submission', async () => {
    const { result } = setupUnconfirmed()
    const store = useChatStore.getState()
    store.handleServerMessage('session-a', { type: 'permission_request', requestId: 'B', toolName: 'Read', input: {} })
    store.handleServerMessage('session-a', { type: 'status', state: 'idle' })
    await act(async () => result.current.editActionByMessageId.get('lost')!.onSubmit(draft))
    expect(store.sendMessage).not.toHaveBeenCalled()
    expect(store.getSession('session-a').messages[0]).toMatchObject({ id: 'lost' })
    expect(store.getSession('session-a').pendingPermission?.requestId).toBe('B')
  })

  it('prefills explicit general expertise when resending a legacy unconfirmed prompt fails', async () => {
    const { result } = setupUnconfirmed()
    vi.mocked(useChatStore.getState().sendMessage).mockReturnValueOnce(false)
    const original = useExpertiseStore.getState()
    onTestFinished(() => useExpertiseStore.setState(original, true))
    useExpertiseStore.setState({ status: 'ready' })
    await act(async () => result.current.editActionByMessageId.get('lost')!.onSubmit(draft))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions['session-a']).toMatchObject({
      composerPrefill: { text: draft.text, attachments: [], expertise: { version: 1, ids: [] } },
    })
  })

  it('keeps the editor and the bubble when the prompt was acknowledged in the meantime', async () => {
    // The replay landed after the card was built: the CLI has this prompt, so
    // replacing it locally would leave the model's history and the screen apart.
    const { result } = setupUnconfirmed([{ ...unconfirmedMessages[0]!, awaitingReplay: undefined } as UIMessage])
    act(() => result.current.editActionByMessageId.get('lost')!.onStart())
    await act(async () => result.current.editActionByMessageId.get('lost')!.onSubmit(draft))

    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions['session-a']!.messages).toHaveLength(1)
    expect(useUIStore.getState().toasts.some((toast) => toast.message === 'chat.editResendStale')).toBe(true)
    expect(result.current.editActionByMessageId.get('lost')!.editing).toBe(true)
  })

  it('keeps the team edit if delivery was refused after removing an unconfirmed bubble', async () => {
    const { result } = setupUnconfirmed()
    const prefill = vi.spyOn(useChatStore.getState(), 'queueComposerPrefill')
    vi.mocked(useChatStore.getState().sendMessage).mockReturnValue(false)
    const teamDraft = { ...draft, agentTeam: true, sessionReferences: [{ sessionId: 'source' }] }
    await act(async () => result.current.editActionByMessageId.get('lost')!.onSubmit(teamDraft))
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    expect(prefill).toHaveBeenCalledExactlyOnceWith('session-a', teamDraft, { restoreMissingSession: true })
  })

  it('refuses to drop a prompt once the session is running again', async () => {
    const { result } = setupUnconfirmed()
    useChatStore.setState({ sessions: { 'session-a': { ...useChatStore.getState().sessions['session-a']!, chatState: 'thinking' } } })
    act(() => result.current.editActionByMessageId.get('lost')!.onStart())
    await act(async () => result.current.editActionByMessageId.get('lost')!.onSubmit(draft))

    expect(useChatStore.getState().sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions['session-a']!.messages).toHaveLength(1)
  })
})
