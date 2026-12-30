import { wsManager } from '@/api/websocket'
import { useChatStore, type PerSessionState } from '@/stores/chatStore'
import { useWorkspaceChatContextStore, type WorkspaceChatReference } from '@/stores/workspaceChatContextStore'
import { deliveredReviewNote, isReviewReference, type WorkspaceReviewNote } from './reviewNote'

function appendedUserRow(previous: PerSessionState | undefined, current: PerSessionState | undefined) {
  const row = current?.messages.at(-1)
  if (row?.type !== 'user_text' || previous?.messages === current?.messages ||
      previous?.messages.some(item => item.id === row.id)) return
  return row
}

function awaitingReceipt(note: WorkspaceReviewNote) {
  return !!note.queueId || note.status === 'sending' ||
    (note.status === 'delivered' && !note.turnOutcome) || (note.status === 'unknown' && !!note.deliveryId)
}

function hasReplay(note: WorkspaceReviewNote, previous: PerSessionState | undefined, current: PerSessionState) {
  const id = note.deliveryId
  if (!id) return false
  // A same-text replay from another window can take over an optimistic
  // bubble. Only an SDK UUID assigned to our input can confirm a CLI row.
  if (note.messageUuid) {
    return previous?.messages !== current.messages && current.messages.some(row => row.type === 'user_text' && row.transcriptMessageId === note.messageUuid &&
      !row.awaitingReplay && !row.optimisticQueued && !row.pending)
  }
  // Runtime attachments and guides use their own request IDs. A replay
  // retires that exact pending request in the same update.
  const pending = previous?.pendingRuntimeAttachment?.id === id || previous?.pendingRuntimeGuides?.some(item => item.id === id)
  const recovered = previous?.queuedUserMessages?.some(item => item.id === id && item.delivery === 'uncertain')
  if (!pending && !recovered) return false
  if (current.pendingRuntimeAttachment?.id === id || current.pendingRuntimeGuides?.some(item => item.id === id)) return false
  const row = current.messages.find(item => item.id === id)
  if (row?.type !== 'user_text' || row.awaitingReplay || row.optimisticQueued || row.pending) return false
  return pending || !previous?.messages.includes(row)
}

function interruptedTurn(previous: PerSessionState, current: PerSessionState) {
  if (current.chatState === 'idle' && (previous.pendingStop ||
      (current.stopAllSubagentsRequested && !previous.stopAllSubagentsRequested))) return true
  // Permission and configuration refusals can add an error row without
  // terminating the active generation or invalidating its history read.
  const last = current.messages.at(-1)
  return last?.type === 'error' && last !== previous.messages.at(-1) &&
    current.historyMutationEpoch !== previous.historyMutationEpoch &&
    (current.chatState === 'idle' || current.chatState === 'permission_pending')
}

function reconcileReceipt(
  sessionId: string,
  note: WorkspaceReviewNote,
  previous: PerSessionState | undefined,
  current: PerSessionState | undefined,
): WorkspaceReviewNote | undefined {
  if (!awaitingReceipt(note)) return note
  if (!current) {
    return {
      ...note, status: note.status === 'delivered' ? 'delivered' : 'unknown',
      turnOutcome: note.turnOutcome ?? 'unknown', queueId: undefined, updatedAt: Date.now(),
    }
  }
  // A directed thinking status reserves a stop target before the CLI
  // consumes the input. The preceding batch can still finish in this gap.
  const preparingTarget = current.stopTurnId && current.pendingCliInputs?.some(input => input.messageUuid === current.stopTurnId)
  const changedTurn = previous && current.chatState !== 'idle' && (
    previous.chatState === 'idle' ||
    (previous.stopTurnId && previous.stopTurnId !== current.stopTurnId && !preparingTarget)
  )
  // The socket drains buffered inputs before sync_state. A fresh receipt
  // on that socket can therefore precede the reconnect snapshot.
  const lostConnection = current.connectionState === 'disconnected' || current.connectionState === 'reconnecting'
  if (note.status === 'delivered') {
    const starting = note.startingBatch && (!current.stopTurnId || note.startingBatch.has(current.stopTurnId)) &&
      !appendedUserRow(previous, current)?.awaitingReplay
    if ((changedTurn && !starting) || lostConnection || (previous?.messages.length && !current.messages.length)) {
      return { ...note, startingBatch: undefined, turnOutcome: 'unknown', updatedAt: Date.now() }
    }
    if (starting && current.chatState !== 'idle') return { ...note, startingBatch: undefined }
    return note
  }
  const pending = current.pendingCliInputs?.find(item => item.id === note.deliveryId)
  if (pending?.messageUuid && !note.messageUuid) note = { ...note, messageUuid: pending.messageUuid }
  if (pending && note.status === 'sending' && (!lostConnection || wsManager.isQueuedInput(sessionId, pending.id))) return note
  // A late acknowledgement of a recovered queue item proves delivery only.
  // A manual resend below will have its own ID and a fresh turn.
  const previousInput = note.messageUuid && note.messageUuid === previous?.stopTurnId
  if (note.deliveryId && !note.turnOutcome && (lostConnection || (changedTurn && (note.status === 'unknown' || previousInput)))) {
    note = { ...note, turnOutcome: 'unknown' }
  }
  const id = note.queueId ?? note.deliveryId
  const queued = current.queuedUserMessages?.find(item => item.id === id)
  // After a bridge write throws, the local queue ID can differ from the
  // delivery ID. A saved revision can reuse the row but not the original UUID.
  const retryUuid = note.queueId && note.deliveryId ? note.messageUuid : undefined
  const edit = current.queuedEdit
  const acceptedOriginal = retryUuid && edit?.originalAccepted &&
    edit.id === note.queueId && edit.originalMessageUuid === retryUuid
  if (queued && !acceptedOriginal) {
    const status = queued.delivery === 'uncertain' ? 'unknown' : queued.delivery === 'rejected' ? 'failed' : 'queued'
    return status === note.status && note.queueId === queued.id
      ? note
      : { ...note, status, queueId: queued.id, updatedAt: Date.now() }
  }

  if (acceptedOriginal || hasReplay(note, previous, current)) {
    const turnOutcome = note.turnOutcome ?? (retryUuid || current.chatState === 'idle' || changedTurn ? 'unknown' : undefined)
    return deliveredReviewNote({ ...note, turnOutcome })
  }

  if (note.queueId) {
    const removed = previous?.queuedUserMessages?.find(item => item.id === note.queueId)
    const sent = appendedUserRow(previous, current)
    // A guide can replace a queued prompt with a completely different draft.
    // Only a handoff of the original attachments belongs to this comment.
    const input = current.pendingCliInputs?.find(item => item.id === sent?.id)
      ?? current.pendingRuntimeGuides?.find(item => item.id === sent?.id)
      ?? current.pendingRuntimeAttachment
    if (removed && sent && (input?.id === sent.id
      ? input.attachments === removed.attachments
      : sent.id === current.pendingQueuedMessageId)) {
      return {
        ...note, status: 'sending', queueId: undefined, turnOutcome: undefined,
        deliveryId: sent.id, messageUuid: undefined, updatedAt: Date.now(),
      }
    }
    if (note.status === 'unknown') return { ...note, queueId: undefined }
    // Explicit deletion (or replacement) cancels this version only.
    return note.previous
  }

  if (note.status === 'sending' && (!current.messages.some(row => row.id === note.deliveryId) || current.chatState === 'idle' ||
      lostConnection)) {
    return { ...note, status: 'unknown', updatedAt: Date.now() }
  }
  return note
}

// Keep following a submitted version after its composer unmounts. This observes
// the existing chat queue only; it never initiates a send or a retry.
const watching = new Set<string>()

function watchReceipts(sessionId: string) {
  if (watching.has(sessionId)) return
  watching.add(sessionId)
  const stopChat = useChatStore.subscribe((state, before) => {
    const previous = before.sessions[sessionId]
    const current = state.sessions[sessionId]
    if (current === previous || (current?.messages === previous?.messages &&
        current?.queuedUserMessages === previous?.queuedUserMessages &&
        current?.pendingCliInputs === previous?.pendingCliInputs &&
        current?.pendingRuntimeGuides === previous?.pendingRuntimeGuides &&
        current?.pendingRuntimeAttachment === previous?.pendingRuntimeAttachment &&
        current?.stopAllSubagentsRequested === previous?.stopAllSubagentsRequested &&
        current?.connectionState === previous?.connectionState && current?.chatState === previous?.chatState &&
        current?.stopTurnId === previous?.stopTurnId &&
        current?.awaitingReconnectSync === previous?.awaitingReconnectSync)) return
    const context = useWorkspaceChatContextStore.getState()
    context.updateReviewNotes(sessionId, note => reconcileReceipt(sessionId, note, previous, current))
    if (previous && current && interruptedTurn(previous, current)) {
      const last = current.messages.at(-1)
      const failedWrite = last?.type === 'error' && last.code === 'USER_TURN_FAILED'
      context.failReviewTurn(sessionId, current.pendingCliInputs?.filter(input =>
        !failedWrite || input.messageUuid !== current.stopTurnId))
    }
  })
  const stopContext = useWorkspaceChatContextStore.subscribe(state => {
    if (state.reviewNotesBySession[sessionId]?.some(awaitingReceipt)) return
    watching.delete(sessionId)
    stopChat()
    stopContext()
  })
}

export function submitWorkspaceReferences(
  sessionId: string,
  refs: WorkspaceChatReference[],
  before: PerSessionState | undefined,
  queueId?: string,
  unknown = false,
) {
  if (!refs.length) return
  const current = useChatStore.getState().sessions[sessionId]
  const deliveryId = queueId ? undefined : appendedUserRow(before, current)?.id
  const context = useWorkspaceChatContextStore.getState()
  context.submitReferences(sessionId, refs, { queueId, deliveryId, unknown })
  if (refs.some(isReviewReference) && (queueId || deliveryId) &&
      useWorkspaceChatContextStore.getState().reviewNotesBySession[sessionId]?.some(awaitingReceipt)) {
    watchReceipts(sessionId)
    context.updateReviewNotes(sessionId, note => reconcileReceipt(sessionId, note, current, current))
  }
}
