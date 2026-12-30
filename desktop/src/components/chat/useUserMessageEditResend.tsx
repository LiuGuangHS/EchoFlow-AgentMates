import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { SessionRewindMode, SessionRewindResponse } from '../../api/sessions'
import { wsManager } from '../../api/websocket'
import type { ActionDialogAction } from '@/components/ui/ActionDialog'
import type { TranslationKey } from '../../i18n/locales/en'
import {
  approvalConnectionReady, hasPendingPermissionRequests, isEngineUnresolved, prepareCliInput,
  supportsSessionExpertise, useChatStore, usesNativeAgent, type PreparedCliInput,
} from '../../stores/chatStore'
import { useExpertiseStore } from '../../stores/expertiseStore'
import { useSessionStore } from '../../stores/sessionStore'
import { isPendingRuntime, useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { hasSessionDraft } from '@/stores/hiddenSessionRelease'
import { useUIStore } from '../../stores/uiStore'
import { hasRunningBackgroundTasks } from '../../lib/backgroundTasks'
import { getPhoneWorkspace } from '../../lib/phoneWorkspace'
import { getSessionWorkspaceState } from '../../lib/sessionWorkspace'
import { checkUserMessageBudget, userMessageFrame } from '../../lib/userMessageBudget'
import type { UIMessage } from '../../types/chat'
import type { RuntimeSelection } from '../../types/runtime'
import {
  captureRewindGuard, captureRewindState, describeRewindResult, getApiErrorMessage, isCurrentRewind,
  isRewindHostCurrent, isRewindIdle, previewTurnRewind, reloadRewoundHistory, RewindTargetChangedError,
  rewindToTurnCheckpoint, type RewindCheckpointTarget, type RewindGuard, type RewindState,
} from './turnRewind'
import type { UserMessageEditAction } from './UserMessage'
import {
  buildUserMessageResendPayload,
  countLaterUserTurns,
  createUserMessageEditDraft,
  userMessageEditContext,
  withSessionMentions,
  userMessageComposerPrefill,
  type UserMessageEditDraft,
  type UserMessageResendPayload,
} from './userMessageEdit'

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string

/** The slice of a turn card the edit flow needs: who to rewind, and how. */
export type RewindableTurnCard = {
  target: { messageId: string; expectedContent: string }
  checkpoint: { target: RewindCheckpointTarget; restoreAvailable?: boolean }
  lastUserMessageId?: string
  /** Files are never offered back, whatever the dry run finds: only the conversation rewinds. */
  conversationOnly?: boolean
}

/**
 * A prompt stopped before the CLI acknowledged it. The transcript holds
 * nothing to rewind, so the edit replaces the bubble and sends the new text.
 */
export type UnconfirmedTurnCard = {
  target: { messageId: string; expectedContent: string }
  unconfirmed: true
}

export type EditableTurnCard = RewindableTurnCard | UnconfirmedTurnCard

type EditContext = {
  sessionId: string | null | undefined
  active: boolean
  rewinding?: boolean
}

type EditGuard = RewindGuard & {
  runtime: RuntimeSelection | undefined
}

type EditRequest = {
  context: EditContext
  guard: EditGuard
  visibleLaterTurns: number
  source: RewindState
  messageId: string
  card: RewindableTurnCard
  draft: UserMessageEditDraft
  payload: UserMessageResendPayload
  preparedCliInput: PreparedCliInput | undefined
}

type PendingConfirm = {
  request: EditRequest
  preview: SessionRewindResponse
  laterTurns: number
  hasFileChanges: boolean
}

type Options = {
  sessionId: string | null | undefined
  messages: UIMessage[]
  turnCards: EditableTurnCard[]
  /**
   * Prompts whose turn has completed. While an edit cannot start, these keep a
   * disabled action that says why instead of losing it: a pencil that silently
   * comes and goes with background work reads as a missing feature.
   */
  completedMessageIds: ReadonlySet<string>
  /** Why no edit can start in this session right now (a turn or background work is running). */
  blockedReason: string | null
  /** Why a completed prompt has no rewind target yet; null once the targets are settled. */
  pendingReason: string | null
  /** An agent tab, a side chat, an open undo dialog: no edit action at all. */
  disabled: boolean
  rewindingTurnId: string | null
  setRewindingTurnId: (messageId: string | null) => void
  t: Translate
}

export type UserMessageEditDialog = {
  open: boolean
  title: string
  body: ReactNode
  actions: ActionDialogAction[]
  loading: boolean
  onClose: () => void
}

function isEditableUserMessage(message: UIMessage | undefined): message is Extract<UIMessage, { type: 'user_text' }> {
  return Boolean(
    message &&
    message.type === 'user_text' &&
    !message.pending &&
    !message.optimisticQueued &&
    !message.teammateFrom &&
    !message.collaboration,
  )
}

function captureEditGuard(sessionId: string): EditGuard {
  return {
    ...captureRewindGuard(sessionId),
    runtime: useSessionRuntimeStore.getState().selections[sessionId],
  }
}

function editBlocked(
  sessionId: string,
  draft: UserMessageEditDraft,
  guard: EditGuard,
  payload: UserMessageResendPayload,
  card?: EditableTurnCard,
  laterTurns?: number,
): TranslationKey | undefined {
  const session = useChatStore.getState().sessions[sessionId]
  const listed = useSessionStore.getState().sessions.find(row => row.id === sessionId)
  if (payload.options.expertise?.ids.length && !supportsSessionExpertise(sessionId, session)) return 'expertise.unavailable'
  if (draft.agentTeam && !useSettingsStore.getState().agentTeamsEnabled) return 'chat.capabilities.teamsDisabled'
  if (!session || !approvalConnectionReady(session) || !wsManager.isConnected(sessionId) ||
      !isCurrentRewind(sessionId, guard) ||
      usesNativeAgent(session) || isEngineUnresolved(session) ||
      session.antigravity?.state === 'active' || session.isSwitchingProject || (draft.agentTeam && listed?.agentProfile === 'lean') ||
      getSessionWorkspaceState(listed) !== 'available' || isPendingRuntime(guard.runtime) ||
      useSessionRuntimeStore.getState().selections[sessionId] !== guard.runtime) {
    return 'chat.rewindTargetChanged'
  }
  if (session.chatState !== 'idle' || session.isPreparingTurn || session.streamingText.trim() ||
      session.activeThinkingId || session.activeToolUseId || session.activeToolName || hasPendingPermissionRequests(session)) {
    return 'chat.editMessageWaitForTurn'
  }
  if (hasRunningBackgroundTasks(session.backgroundAgentTasks)) return 'chat.editMessageWaitForBackgroundTasks'
  if (!card) return
  const message = session.messages.find(item => item.id === card.target.messageId)
  if (!isEditableUserMessage(message) || (message.modelContent ?? message.content) !== card.target.expectedContent ||
      (laterTurns !== undefined && countLaterUserTurns(session.messages, message.id) !== laterTurns) ||
      ('checkpoint' in card && message.transcriptMessageId && message.transcriptMessageId !== card.checkpoint.target.targetUserMessageId)) {
    return 'chat.rewindTargetChanged'
  }
}

function fitsBudget(payload: UserMessageResendPayload, preparedCliInput: PreparedCliInput | undefined) {
  const frame = userMessageFrame(
    payload.content, payload.attachments, payload.options.sessionReferences, undefined, payload.options.expertise,
  )
  if (preparedCliInput) frame.clientMessageId = preparedCliInput.clientMessageId
  return checkUserMessageBudget(frame)
}

// ChatInput saves its draft on tab changes. While mounted, ProseMirror's
// empty state and the attachment tray can be newer than that saved snapshot.
function composerOccupied(sessionId: string) {
  const session = useChatStore.getState().sessions[sessionId]
  if (hasSessionDraft(sessionId, session) || session?.composerInsertion) return true
  if (typeof document === 'undefined') return false
  for (const shell of document.querySelectorAll<HTMLElement>('[data-testid="chat-input-shell"][data-session-id]')) {
    if (shell.dataset.sessionId !== sessionId) continue
    if (!shell.querySelector('[data-composer-editor][data-empty]')) return true
    if (shell.querySelector('[data-testid="composer-attachment-tray"], [data-testid="agent-team-chip"], [data-testid="voice-recording-bar"]')) return true
  }
  return false
}

/** An undo or refused edit may finish after the user started another draft.
 * A paused row keeps the two documents separate until an explicit send. */
export function restoreUserMessageDraft(
  sessionId: string,
  draft: UserMessageEditDraft,
  t: Translate,
  payload?: UserMessageResendPayload,
) {
  const store = useChatStore.getState()
  if (composerOccupied(sessionId)) {
    const editable = withSessionMentions(draft)
    const pending = payload ?? buildUserMessageResendPayload(draft, {
      contextReferencesOnly: count => t('chat.contextReferencesOnly', { count }),
    })
    if (pending) {
      const context = userMessageEditContext(draft)
      store.queueUserMessage(sessionId, {
        paused: true, content: pending.content, attachments: pending.attachments, ...pending.options,
        composer: { text: editable.text, mentions: editable.mentions ?? [], prefix: context ? context + '\n\n' : '' },
      })
    }
    return false
  }
  // Remember a legacy prompt as General even when the local preferences are
  // still loading. A later retry must not attach the session's current selection.
  const original = payload?.options.expertise ?? draft.expertise
  const expertise = original ?? (useExpertiseStore.getState().status !== 'disabled' ? { version: 1 as const, ids: [] } : undefined)
  const restored = {
    ...userMessageComposerPrefill(draft),
    ...(expertise && { expertise }),
  }
  const prefill = payload || restored.attachments.length ? restored : { ...restored, attachments: undefined }
  if (payload || !store.sessions[sessionId]) {
    store.queueComposerPrefill(sessionId, prefill, { restoreMissingSession: true })
  } else {
    store.queueComposerPrefill(sessionId, prefill)
  }
  return true
}

function sendEdit(
  sessionId: string,
  payload: UserMessageResendPayload,
  preparedCliInput: PreparedCliInput | undefined,
  t: Translate,
  agentTeam?: boolean,
) {
  try {
    // An explicit undefined means preflight chose the legacy frame without a receipt ID.
    return useChatStore.getState().sendMessage(sessionId, payload.content, payload.attachments, {
      ...payload.options, preparedCliInput,
    }) !== false
  } catch {
    // The transport can fail after writing. Only an explicit refusal is safe to offer again.
    useUIStore.getState().addToast({ type: 'warning', message: t(agentTeam ? 'teams.memberDeliveryUnknown' : 'settings.runtime.native.unknown') })
    return 'unknown'
  }
}

/**
 * Edit a prompt in place, then rewind to before it and send the edit.
 *
 * Only turns the rewind API can already target are editable, and the rewind is
 * the existing one: a dry run first, so the dialog describes the same range the
 * real rewind will touch, then `conversation` or `both` exactly as "undo this
 * turn" does. Until the rewind succeeds nothing has changed and the editor
 * keeps the draft; after it succeeds the edit is sent, or handed to the
 * composer if it cannot be.
 */
export function useUserMessageEditResend({
  sessionId,
  messages,
  turnCards,
  completedMessageIds,
  blockedReason,
  pendingReason,
  disabled,
  rewindingTurnId,
  setRewindingTurnId,
  t,
}: Options) {
  const [editing, setEditing] = useState<{ sessionId: string; messageId: string; guard: EditGuard } | null>(null)
  const [submitting, setSubmitting] = useState<EditRequest | null>(null)
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null)
  const pendingRequest = useRef<EditRequest | null>(null)
  const draftsRef = useRef(new Map<string, UserMessageEditDraft>())
  // A new identity also invalidates A → B → A requests and captured dialog actions.
  const contextRef = useRef<EditContext>({ sessionId, active: true })
  if (contextRef.current.sessionId !== sessionId) contextRef.current = { sessionId, active: true }
  const context = contextRef.current
  const editingMessageId = editing && editing.sessionId === sessionId ? editing.messageId : null
  const submittingMessageId = submitting?.context === context ? submitting.messageId : null
  const isCurrentContext = useCallback((candidate: EditContext) =>
    candidate.active && contextRef.current === candidate, [])

  useEffect(() => {
    const current = contextRef.current
    current.active = true
    setRewindingTurnId(null)
    setConfirm(null)
    return () => {
      current.active = false
      pendingRequest.current = null
    }
  }, [sessionId, setRewindingTurnId])

  const messagesRef = useRef(messages)
  messagesRef.current = messages

  const messageById = useMemo(() => {
    const result = new Map<string, Extract<UIMessage, { type: 'user_text' }>>()
    for (const message of messages) {
      if (message.type === 'user_text') result.set(message.id, message)
    }
    return result
  }, [messages])

  const editableCards = useMemo(() => {
    const result = new Map<string, EditableTurnCard>()
    for (const card of turnCards) {
      if (isEditableUserMessage(messageById.get(card.target.messageId))) {
        result.set(card.target.messageId, card)
      }
    }
    return result
  }, [messageById, turnCards])

  const contextReferencesOnly = useCallback(
    (count: number) => t('chat.contextReferencesOnly', { count }),
    [t],
  )

  const closeEditor = useCallback((targetSessionId: string, messageId: string) => {
    draftsRef.current.delete(JSON.stringify([targetSessionId, messageId]))
    setEditing((current) => current?.sessionId === targetSessionId && current.messageId === messageId ? null : current)
  }, [])

  const runResend = useCallback(async (confirmation: PendingConfirm, mode: SessionRewindMode) => {
    const { request, preview } = confirmation
    const { context: requestContext, source, messageId, card, draft, payload, preparedCliInput, guard } = request
    const targetSessionId = requestContext.sessionId
    if (!targetSessionId || !isCurrentContext(requestContext) || pendingRequest.current !== request) return
    pendingRequest.current = null
    const addToast = useUIStore.getState().addToast
    const reason = editBlocked(targetSessionId, draft, guard, payload, card, request.visibleLaterTurns)
    if (reason || !fitsBudget(payload, preparedCliInput)) {
      if (reason) addToast({ type: 'warning', message: t(reason) })
      setConfirm(null)
      return
    }
    if (!isRewindIdle(source)) {
      setConfirm(null)
      addToast({ type: 'warning', message: t('chat.rewindStale') })
      return
    }
    requestContext.rewinding = true
    setRewindingTurnId(messageId)
    let result: SessionRewindResponse
    try {
      result = await rewindToTurnCheckpoint(targetSessionId, {
        checkpointTarget: preview.target,
        expectedContent: card.target.expectedContent,
        previewToken: preview.previewToken,
        restoreRevision: preview.restoreRevision,
        source,
      }, mode)
    } catch (error) {
      requestContext.rewinding = false
      if (isCurrentContext(requestContext)) {
        setConfirm(null)
        setRewindingTurnId(null)
        if (!isRewindHostCurrent(source)) return
        const message = error instanceof RewindTargetChangedError
          ? error.message
          : t('chat.editResendFailed', { detail: getApiErrorMessage(error) })
        addToast({ type: 'error', message })
      }
      return
    }

    // From here the old turn is gone. The edit must reach either the model or
    // the composer — never be dropped with the editor.
    if (draftsRef.current.get(JSON.stringify([targetSessionId, messageId])) === draft) {
      closeEditor(targetSessionId, messageId)
    }
    if (isCurrentContext(requestContext)) setConfirm(null)
    const refreshed = await reloadRewoundHistory(source, result.target.targetUserMessageId)
    if (!isRewindHostCurrent(source)) {
      requestContext.rewinding = false
      if (isCurrentContext(requestContext)) setRewindingTurnId(null)
      return
    }
    const current = useChatStore.getState().sessions[targetSessionId]
    const removedId = result.conversation.removedMessageIds?.[0]
    const stillPresent = removedId && current?.messages.some(message => message.type === 'user_text' &&
      (message.transcriptMessageId === removedId || message.id === removedId || message.id === messageId))
    const ready = refreshed && !stillPresent && isRewindIdle(source, { historyReplaced: true }) &&
      !editBlocked(targetSessionId, draft, guard, payload) && fitsBudget(payload, preparedCliInput)
    const sent = ready && sendEdit(targetSessionId, payload, preparedCliInput, t, draft.agentTeam)
    if (sent === false) {
      const prefilled = restoreUserMessageDraft(targetSessionId, draft, t, payload)
      addToast({ type: 'warning', message: t(prefilled ? 'chat.editResendPrefilled' : 'settings.runtime.native.not_sent') })
    } else if (sent === true && mode === 'both') {
      addToast(describeRewindResult(result, mode, t))
    }
    requestContext.rewinding = false
    if (isCurrentContext(requestContext)) setRewindingTurnId(null)
  }, [closeEditor, isCurrentContext, setRewindingTurnId, t])

  const submit = useCallback(async (messageId: string, draft: UserMessageEditDraft) => {
    const requestContext = context
    if (!isCurrentContext(requestContext) || requestContext.rewinding || pendingRequest.current) return
    const card = editableCards.get(messageId)
    if (!sessionId || !card || disabled || blockedReason || submittingMessageId || rewindingTurnId) return
    const expertise = messageById.get(messageId)?.expertise
    const payload = buildUserMessageResendPayload(draft, { contextReferencesOnly }, expertise)
    if (!payload) return
    draftsRef.current.set(JSON.stringify([sessionId, messageId]), draft)
    const guard = editing?.sessionId === sessionId && editing.messageId === messageId
      ? editing.guard
      : captureEditGuard(sessionId)
    const reason = editBlocked(sessionId, draft, guard, payload, card)
    if (reason) {
      useUIStore.getState().addToast({ type: 'warning', message: t(reason) })
      return
    }
    // Budget the exact wire ID before discarding a bubble or rewinding history.
    // It belongs to this attempt only, so recovery can reuse the draft safely.
    const preparedCliInput = prepareCliInput(sessionId, payload.content)
    if (!fitsBudget(payload, preparedCliInput)) return

    if ('unconfirmed' in card) {
      // A WebView may have handed this frame to the device before the socket gap.
      if (getPhoneWorkspace() || !isRewindIdle(captureRewindState(sessionId))) {
        useUIStore.getState().addToast({ type: 'warning', message: t('chat.rewindStale') })
        return
      }
      // Nothing was committed anywhere, so there is nothing to confirm: swap
      // the bubble for the edit. If the prompt got acknowledged meanwhile the
      // store refuses, and the editor stays open with the draft.
      if (!useChatStore.getState().discardUnconfirmedUserMessage(sessionId, messageId)) {
        useUIStore.getState().addToast({ type: 'warning', message: t('chat.editResendStale') })
        return
      }
      closeEditor(sessionId, messageId)
      if (sendEdit(sessionId, payload, preparedCliInput, t, draft.agentTeam) === false) {
        restoreUserMessageDraft(sessionId, draft, t, payload)
        useUIStore.getState().addToast({ type: 'warning', message: t('settings.runtime.native.not_sent') })
      }
      return
    }

    const source = captureRewindState(sessionId, card.lastUserMessageId)
    if (!isRewindIdle(source)) {
      useUIStore.getState().addToast({ type: 'warning', message: t('chat.rewindStale') })
      return
    }
    const request = {
      context: requestContext, messageId, card, draft, payload, preparedCliInput, guard, source,
      visibleLaterTurns: countLaterUserTurns(messagesRef.current, messageId),
    }
    pendingRequest.current = request
    setSubmitting(request)
    let preview: SessionRewindResponse
    try {
      preview = await previewTurnRewind(sessionId, {
        checkpointTarget: card.checkpoint.target,
        source,
        expectedContent: card.target.expectedContent,
      })
    } catch (error) {
      if (!isCurrentContext(requestContext) || pendingRequest.current !== request) return
      pendingRequest.current = null
      setSubmitting(null)
      if (!isRewindHostCurrent(source)) return
      useUIStore.getState().addToast(error instanceof RewindTargetChangedError
        ? { type: 'warning', message: t('chat.rewindStale') }
        : { type: 'error', message: t('chat.editResendFailed', { detail: getApiErrorMessage(error) }) })
      return
    }
    if (!isCurrentContext(requestContext) || pendingRequest.current !== request) return
    setSubmitting(null)
    if (!isRewindIdle(source)) {
      pendingRequest.current = null
      useUIStore.getState().addToast({ type: 'warning', message: t('chat.rewindStale') })
      return
    }

    const hasFileChanges = !source.projectRoot && !card.conversationOnly &&
      preview.code.available && preview.code.filesChanged.length > 0
    const laterTurns = Math.max(
      request.visibleLaterTurns,
      preview.target.userMessageCount - preview.target.userMessageIndex - 1,
    )
    const confirmation = { request, preview, laterTurns, hasFileChanges }
    // Nothing on disk to decide about and nothing beyond this turn to lose:
    // the edit is the whole consequence, so it goes straight through.
    if (!hasFileChanges && preview.restoreAvailable !== false && card.checkpoint.restoreAvailable !== false && laterTurns === 0) {
      await runResend(confirmation, 'conversation')
      return
    }
    setConfirm(confirmation)
  }, [blockedReason, closeEditor, context, contextReferencesOnly, disabled, editableCards, editing, isCurrentContext, messageById, rewindingTurnId, runResend, sessionId, submittingMessageId, t])

  const editActionByMessageId = useMemo(() => {
    const result = new Map<string, UserMessageEditAction>()
    if (!sessionId) return result
    const label = t('chat.editMessage')
    for (const messageId of new Set([...editableCards.keys(), ...completedMessageIds])) {
      const message = messageById.get(messageId)
      if (!isEditableUserMessage(message)) continue
      const card = editableCards.get(messageId)
      const editing = editingMessageId === messageId
      // A disabled session offers no new edits, but an open editor stays open
      // (disabled) instead of discarding what the user typed.
      if (disabled && !editing) continue
      const unavailableReason = blockedReason ?? (card ? null : pendingReason)
      // Settled targets without this prompt: the rewind API cannot address it.
      if (!card && !unavailableReason && !editing) continue
      result.set(messageId, {
        label,
        editing,
        submitting: submittingMessageId === messageId || rewindingTurnId === messageId,
        disabled: disabled || !card || Boolean(unavailableReason) ||
          Boolean(rewindingTurnId && rewindingTurnId !== messageId),
        ...(unavailableReason ? { disabledReason: unavailableReason } : {}),
        getDraft: () => draftsRef.current.get(JSON.stringify([sessionId, messageId])) ?? withSessionMentions(createUserMessageEditDraft(message)),
        onStart: () => {
          if (!isCurrentContext(context) || context.rewinding || pendingRequest.current) return
          const guard = captureEditGuard(sessionId)
          setEditing((current) => {
            if (current && (current.sessionId !== sessionId || current.messageId !== messageId)) {
              draftsRef.current.delete(JSON.stringify([current.sessionId, current.messageId]))
            }
            return { sessionId, messageId, guard }
          })
        },
        onCancel: () => {
          if (!isCurrentContext(context) || context.rewinding) return
          if (pendingRequest.current?.context === context && pendingRequest.current.messageId === messageId) {
            pendingRequest.current = null
            setSubmitting(null)
            setConfirm(null)
          }
          closeEditor(sessionId, messageId)
        },
        onDraftChange: (draft) => { draftsRef.current.set(JSON.stringify([sessionId, messageId]), draft) },
        onSubmit: (draft) => { void submit(messageId, draft) },
      })
    }
    return result
  }, [blockedReason, closeEditor, completedMessageIds, context, disabled, editableCards, editingMessageId, messageById, pendingReason, rewindingTurnId, sessionId, submit, submittingMessageId, t])

  const dialog = useMemo<UserMessageEditDialog>(() => {
    const busy = Boolean(rewindingTurnId)
    const close = () => {
      if (busy || !confirm || pendingRequest.current !== confirm.request) return
      pendingRequest.current = null
      setConfirm(null)
    }
    if (!confirm || !isCurrentContext(confirm.request.context)) {
      return { open: false, title: '', body: null, actions: [], loading: false, onClose: close }
    }
    const { preview, laterTurns, hasFileChanges } = confirm
    const incomplete = preview.restoreAvailable === false || confirm.request.card.checkpoint.restoreAvailable === false ||
      (hasFileChanges && !preview.restoreRevision)
    const canRestoreCode = hasFileChanges && !incomplete
    const unverified = preview.unverifiedChangeSources ?? []
    const lines = [
      laterTurns > 0
        ? t('chat.editResendDropsTurns', { count: laterTurns })
        : t('chat.editResendLatestBody'),
    ]
    let caution: string | null = null
    if (canRestoreCode) {
      lines.push(t('chat.editResendRestoreChoice', { count: preview.code.filesChanged.length }))
      if (unverified.length > 0) {
        caution = t('chat.turnChangesPartialCoverageConfirmBody', { sources: unverified.join(', ') })
      }
    } else if (incomplete) {
      caution = t('chat.turnChangesConversationOnlyConfirmBody')
    } else {
      lines.push(t('chat.editResendFilesUntouched'))
    }
    const body = (
      <div className="space-y-2 text-sm leading-6 text-[var(--color-text-secondary)]">
        {lines.map((line, index) => <p key={index}>{line}</p>)}
        {caution ? <p className="text-[var(--color-warning)]">{caution}</p> : null}
      </div>
    )
    const run = (mode: SessionRewindMode) => {
      void runResend(confirm, mode)
    }
    const actions: ActionDialogAction[] = [
      { label: t('common.cancel'), onClick: close, variant: 'secondary' },
      canRestoreCode
        ? { label: t('chat.editResendConversationOnly'), onClick: () => run('conversation'), variant: 'secondary', loading: busy }
        : {
            label: incomplete
              ? t('chat.editResendConversationOnly')
              : t('chat.editResendConversation'),
            onClick: () => run('conversation'),
            variant: 'danger',
            loading: busy,
          },
      ...(canRestoreCode
        ? [{ label: t('chat.editResendWithCode'), onClick: () => run('both'), variant: 'danger' as const, loading: busy }]
        : []),
    ]
    return {
      open: true,
      title: t('chat.editResendConfirmTitle'),
      body,
      actions,
      loading: busy,
      onClose: close,
    }
  }, [confirm, context, isCurrentContext, rewindingTurnId, runResend, t])

  return { editActionByMessageId, dialog }
}
