import type { SessionMatch } from '../../api/search'
import { currentHistoryLifecycle, useChatStore } from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useTabStore } from '../../stores/tabStore'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'
import type { UIMessage } from '../../types/chat'

// Native search sends only an address. Desktop search can additionally
// disambiguate rendered blocks of the same message using the local excerpt.
type SearchMatch = Pick<SessionMatch, 'messageId' | 'role'> & { snippet?: string }

// Only an absent UUID warrants fetching older history. A conflicting or
// ambiguous entry is already loaded and should leave the chat at its own position.
function matchingMessageKey(messages: UIMessage[], match: SearchMatch, checkedHead?: UIMessage) {
  const type = match.role === 'user' ? 'user_text' : 'assistant_text'
  const candidates: { id: string; content: string }[] = []
  for (const message of messages) {
    // loadOlderHistory prepends rows, retaining the existing message objects.
    if (message === checkedHead) break
    if (message.type !== 'user_text' && message.type !== 'assistant_text') continue
    if ((message.transcriptMessageId ?? message.id) !== match.messageId) continue
    if (message.type !== type) return null
    candidates.push(message)
  }
  if (!candidates.length) return undefined
  if (candidates.length === 1) return match.messageId
  // A tool call can split one assistant entry into several rendered text blocks.
  // Sending the shared UUID would always select the first one.
  if (!match.snippet) return null
  const excerpt = match.snippet.replace(/^…|…$/g, '').replace(/\s+/g, ' ').trim()
  if (!excerpt) return null
  const blocks = candidates.filter(message => message.content.replace(/\s+/g, ' ').includes(excerpt))
  return blocks.length === 1 ? blocks[0]!.id : null
}

export function revealSearchMatch(
  sessionId: string,
  match: SearchMatch,
  owner: AbortSignal,
  isCurrent: () => boolean = () => true,
) {
  // JSONL line numbers do not survive projection into the chat timeline.
  if (typeof match.messageId !== 'string' || !match.messageId.trim()) return
  if (owner.aborted || useTabStore.getState().activeTabId !== sessionId) return

  const cursors = new Set<string>()
  let lifecycle: number | undefined
  let checkedHead: UIMessage | undefined
  let stopped = false
  let paging = false
  let target: { uuids: string[] } | undefined
  owner.addEventListener('abort', stop)
  const unsubscribe = [
    useTabStore.subscribe(state => {
      if (state.activeTabId !== sessionId) stop()
    }),
    useSessionStore.subscribe((state, previous) => {
      if (state.archivedSessionIds.has(sessionId)) return stop()
      if (state.sessions !== previous.sessions && state.sessions.some(item => item.id === sessionId && item.archived)) stop()
    }),
    useChatStore.subscribe((state, previous) => {
      const chat = state.sessions[sessionId]
      const before = previous.sessions[sessionId]
      if (chat === before) return
      if (!chat) return stop()
      if (lifecycle !== undefined && (
        chat.connectionState === 'disconnected' || currentHistoryLifecycle(sessionId) !== lifecycle
      )) return stop()
      // Live edits can change the already scanned part of the conversation.
      if (chat.messages !== before?.messages && chat.historyPage === before?.historyPage) checkedHead = undefined
      advance()
    }),
    useTrajectoryViewStore.subscribe((state, previous) => {
      if (state.modes[sessionId] !== previous.modes[sessionId] && state.modes[sessionId] === 'trajectory') return stop()
      if (state.nav !== previous.nav && !(state.nav?.to === 'chat' && state.nav.target === target)) stop()
    }),
  ]

  function stop() {
    if (stopped) return
    stopped = true
    owner.removeEventListener('abort', stop)
    for (const release of unsubscribe) release()
    const { nav, consumeNav } = useTrajectoryViewStore.getState()
    if (nav?.to === 'chat' && nav.target === target) consumeNav(nav.nonce)
  }

  // ActiveSession owns connection and initial hydration. MessageList consumes
  // revealInChat once, so wait for the requested row before publishing it.
  function advance() {
    if (stopped || paging || target) return
    if (!isCurrent()) return stop()
    const chat = useChatStore.getState().sessions[sessionId]
    // A reactivated tab can briefly expose its previous connection's cache.
    if (!chat || chat.connectionState === 'disconnected' || chat.awaitingReconnectSync) return
    lifecycle ??= currentHistoryLifecycle(sessionId)
    if (chat.historyStatus === 'loading' || chat.historyPageLoading) return
    if (chat.historyStatus === 'error') return stop()
    if (chat.historyStatus === 'idle' && !chat.historyHydrated) return
    const key = matchingMessageKey(chat.messages, match, checkedHead)
    if (key === null) return stop()
    if (key) {
      target = { uuids: [key] }
      useTrajectoryViewStore.getState().revealInChat(sessionId, target)
      return
    }
    const cursor = chat.historyPage?.nextCursor
    if (!chat.historyWindowed || !cursor || chat.historyError || cursors.has(cursor)) return stop()
    cursors.add(cursor)
    checkedHead = chat.messages[0]
    paging = true
    void useChatStore.getState().loadOlderHistory(sessionId).then(() => {
      paging = false
      advance()
    }, stop)
  }

  advance()
  return stop
}
