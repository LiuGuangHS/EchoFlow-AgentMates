import { api } from '@/api/client'
import { connectionSignal } from '@/api/connectionLifetime'
import { sessionsApi } from '@/api/sessions'
import { openWorkspaceTarget, workspaceOpen } from '@/lib/workspace/openTarget'
import { currentHistoryLifecycle, useChatStore } from '@/stores/chatStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useTabStore } from '@/stores/tabStore'
import { useTrajectoryViewStore } from '@/stores/trajectoryViewStore'
import { useWorkspaceContentStore } from '@/stores/workspaceContentStore'
import { useWorkspaceReviewStore } from '@/stores/workspaceReviewStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import {
  handoffFileVersion, handoffLineCount, handoffRoute, isWorkspaceHandoff, maxHandoffHistoryPages, type WorkspaceHandoff,
} from '../../../../src/shared/workspaceHandoff'

/** ActiveSession owns the socket and history. Publish the one-shot jump only after the row exists. */
function revealMessage(sessionId: string, messageId: string, signal: AbortSignal, expiresAt: number) {
  return new Promise<boolean>(resolve => {
    const owner = connectionSignal()
    const cursors = new Set<string>()
    let sourceVersion: string | undefined
    let lifecycle: number | undefined
    let nonce: number | undefined
    let releaseNav: (() => void) | undefined
    const timer = setTimeout(cancel, Math.min(15_000, expiresAt - Date.now()))
    const releaseChat = useChatStore.subscribe(check)
    const releaseTab = useTabStore.subscribe(check)
    signal.addEventListener('abort', cancel, { once: true })
    owner.addEventListener('abort', cancel, { once: true })
    function cancel() {
      finish(false)
    }
    function finish(found: boolean) {
      clearTimeout(timer)
      releaseChat()
      releaseTab()
      releaseNav?.()
      signal.removeEventListener('abort', cancel)
      owner.removeEventListener('abort', cancel)
      if (!found && nonce !== undefined) useTrajectoryViewStore.getState().consumeNav(nonce)
      resolve(found)
    }
    function check() {
      if (signal.aborted || owner.aborted || Date.now() >= expiresAt || useTabStore.getState().activeTabId !== sessionId) return cancel()
      const chat = useChatStore.getState().sessions[sessionId]
      if (!chat || chat.connectionState === 'disconnected') {
        if (lifecycle !== undefined) cancel()
        return
      }
      lifecycle ??= currentHistoryLifecycle(sessionId)
      if (currentHistoryLifecycle(sessionId) !== lifecycle) return cancel()
      if (nonce !== undefined) return
      if (chat.awaitingReconnectSync || chat.historyStatus === 'loading' || chat.historyPageLoading) return
      if (sourceVersion !== undefined && chat.historyPage?.sourceVersion !== sourceVersion) return cancel()
      if (chat.messages.some(message => (message.type === 'user_text' || message.type === 'assistant_text') &&
          (message.transcriptMessageId ?? message.id) === messageId)) {
        // MessageList consumes this after layout. Keep cancellation live until that exact jump is gone.
        const target = { uuids: [messageId] }
        useTrajectoryViewStore.getState().revealInChat(sessionId, target)
        const nav = useTrajectoryViewStore.getState().nav
        if (nav?.to !== 'chat' || nav.target !== target) return cancel()
        nonce = nav.nonce
        releaseNav = useTrajectoryViewStore.subscribe(state => {
          if (state.nav?.nonce !== nonce) finish(state.nav === null)
          else if (state.modes[sessionId] !== 'chat') cancel()
        })
        return
      }
      if (chat.historyStatus === 'error') return cancel()
      if (!chat.historyHydrated) return
      const cursor = chat.historyPage?.nextCursor
      if (!cursor || cursors.has(cursor) || cursors.size >= maxHandoffHistoryPages - 1) return cancel()
      // loadOlderHistory owns the request and publishes historyPageLoading before the next check.
      sourceVersion = chat.historyPage?.sourceVersion
      cursors.add(cursor)
      void useChatStore.getState().loadOlderHistory(sessionId).catch(cancel)
    }
    check()
  })
}

export async function openHandoff(item: WorkspaceHandoff, signal: AbortSignal) {
  if (signal.aborted || !isWorkspaceHandoff(item) || item.expiresAt <= Date.now()) return false
  const { hostId, id, sessionId, target } = item
  const connection = connectionSignal()
  const active = useTabStore.getState().activeTabId
  const current = () => !signal.aborted && !connection.aborted && item.expiresAt > Date.now() &&
    useTabStore.getState().activeTabId === active
  const accepted = await api.post<unknown>(handoffRoute + '/open', { id, hostId }, { signal, timeout: 15_000 })
  if (!current() || !isWorkspaceHandoff(accepted) || accepted.hostId !== hostId || accepted.id !== id ||
      accepted.sessionId !== sessionId || accepted.expiresAt !== item.expiresAt ||
      JSON.stringify(accepted.target) !== JSON.stringify(target)) return false

  const summary = await sessionsApi.getSummary(sessionId, { signal, timeout: 10_000 })
  if (!current() || summary.id !== sessionId || summary.archived) return false
  if (target.kind === 'file') {
    const files = useWorkspaceContentStore.getState()
    await files.loadFile(sessionId, target.path, { force: true, signal })
    const file = files.getFile(sessionId, target.path)
    if (!current() || file?.state !== 'ok' || file.refreshError || file.watchPath !== target.path ||
        typeof file.content !== 'string' || (file.previewType && file.previewType !== 'text') ||
        target.line > handoffLineCount(file.content)) return false
    if (target.version !== undefined) {
      const version = await handoffFileVersion(file.content, file.size, file.version)
      if (target.version !== version || !current() || files.getFile(sessionId, target.path) !== file) return false
    }
  }
  const source = { kind: 'uncommitted' } as const
  if (target.kind === 'review') {
    const reviews = useWorkspaceReviewStore.getState()
    await reviews.load(sessionId, source, { force: true, signal })
    const review = reviews.getEntry(sessionId, source)
    if (!current() || review.error || review.stale || review.loading || review.status?.state !== 'ok' ||
        review.status.snapshot !== target.snapshot) return false
  }

  useSessionStore.getState().openHistoricalSession(summary)
  if (signal.aborted || connection.aborted || useTabStore.getState().activeTabId !== sessionId) return false
  if (target.kind === 'file') {
    return !!openWorkspaceTarget({
      sessionId,
      target: { kind: 'file', path: target.path, reveal: { line: target.line, sourceText: true } },
    })
  }
  if (target.kind === 'review') return !!workspaceOpen.review(sessionId, { source })
  useWorkspaceStore.getState().setLayout(sessionId, 'hidden')
  useTrajectoryViewStore.getState().setMode(sessionId, 'chat')
  return target.kind === 'session' || revealMessage(sessionId, target.messageId, signal, item.expiresAt)
}
