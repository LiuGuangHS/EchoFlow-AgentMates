import { create } from 'zustand'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { sideChatsApi, type SideChatSession } from '@/api/sideChats'
import type { ComposerMention } from '@/lib/composerMentions'
import { registerSideChatSession, unregisterSideChatSession } from '@/lib/sideChatSessions'
import { resolveDefaultRuntimeSelection } from '@/lib/runtimeSelection'
import { useChatStore } from '@/stores/chatStore'
import { useSessionRuntimeStore } from '@/stores/sessionRuntimeStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useProviderStore } from '@/stores/providerStore'
import { useWorkspaceChatContextStore, type WorkspaceChatReference } from '@/stores/workspaceChatContextStore'

type OpenOptions = {
  studioSignal?: AbortSignal
  submit?: boolean
  question?: string
  reference?: Omit<WorkspaceChatReference, 'id'> & { id?: string }
}
type SideChatStore = {
  entries: Record<string, (SideChatSession & { expired?: boolean }) | undefined>
  failedQuestions: { sessionId: string; input: string; mentions: ComposerMention[] }[]
  check: (id: string, signal: AbortSignal) => Promise<void>
  open: (parentSessionId: string, options?: OpenOptions, activate?: (id: string) => void) => Promise<string>
  close: (sideChatId: string) => Promise<void>
}
const creating = new WeakMap<AbortSignal, Map<string, Promise<string>>>()
const detach = new Map<string, () => void>()
const studioCleanup = new Map<string, (id: string) => Promise<void>>()
const closing = new Map<string, Promise<void>>()
const firstConnection = new Map<string, () => void>()

// Side conversations and their drafts live only for this app lifetime. The
// workspace owns tab activation; this store owns the independent child runtime.
export const useSideChatStore = create<SideChatStore>((set, get) => ({
  entries: {},
  failedQuestions: [],
  check: async (id, signal) => {
    const entry = get().entries[id]
    if (!entry || entry.expired || entry.parentSessionId === 'theme-studio' || closing.has(id)) return
    const host = connectionSignal()
    const exists = await sideChatsApi.exists(entry.parentSessionId, id, signal).catch(() => undefined)
    if (exists !== false || signal.aborted || host.aborted || get().entries[id] !== entry || closing.has(id)) return
    set(state => ({ entries: { ...state.entries, [id]: { ...entry, expired: true } } }))
    useChatStore.getState().disconnectSession(id, { keepTranscript: true })
  },
  open: async (parentSessionId, options = {}, activate) => {
    const studio = parentSessionId === 'theme-studio' && options.studioSignal
    const signal = studio || connectionSignal()
    signal.throwIfAborted()
    let id = studio ? undefined : Object.values(get().entries).find(entry =>
      entry?.parentSessionId === parentSessionId && !entry.expired && !closing.has(entry.sessionId),
    )?.sessionId
    let created = false
    if (!id) {
      const group = creating.get(signal) ?? new Map<string, Promise<string>>()
      creating.set(signal, group)
      let pending = group.get(parentSessionId)
      if (!pending) {
        created = true
        pending = (async () => {
          const cleanup = studio ? sideChatsApi.bindStudioCleanup() : sideChatsApi.bindCleanup(parentSessionId)
          const child = await sideChatsApi.create(parentSessionId, signal)
          if (signal.aborted) {
            await cleanup(child.sessionId).catch(() => {})
            throw signal.reason
          }
          if (studio) studioCleanup.set(child.sessionId, cleanup)
          else {
            const onAbort = () => {
              const current = get().entries[child.sessionId]
              if (!current) return
              if (!current.expired && !closing.has(child.sessionId)) void cleanup(child.sessionId).catch(() => {})
              release(child.sessionId)
            }
            signal.addEventListener('abort', onAbort, { once: true })
            detach.set(child.sessionId, () => signal.removeEventListener('abort', onAbort))
          }
          const parent = useSessionStore.getState().sessions.find(session => session.id === parentSessionId)
          registerSideChatSession(child.sessionId, parentSessionId)
          if (child.engine !== 'antigravity') {
            const settings = useSettingsStore.getState()
            const providers = useProviderStore.getState()
            const selection = useSessionRuntimeStore.getState().selections[parentSessionId]
              ?? (parent?.runtimeModelId ? { providerId: parent.runtimeProviderId ?? null, modelId: parent.runtimeModelId, effortLevel: parent.effortLevel }
                : resolveDefaultRuntimeSelection(providers.activeId, settings.activeProviderName, providers.providers, settings.currentModel?.id))
            useSessionRuntimeStore.getState().setSelection(child.sessionId, { ...selection })
          }
          set(state => ({ entries: { ...state.entries, [child.sessionId]: {
            ...child, permissionMode: child.permissionMode ?? (parent?.permissionMode === 'bypassPermissions' ? 'default' : parent?.permissionMode as SideChatSession['permissionMode']),
          } } }))
          try {
            useChatStore.getState().connectToSession(child.sessionId, {
              prewarm: false, applyRuntimeSelection: false, ...(child.engine && { engine: child.engine }),
            })
          } catch (error) {
            await get().close(child.sessionId)
            throw error
          }
          return child.sessionId
        })().finally(() => { group.delete(parentSessionId) })
        group.set(parentSessionId, pending)
      }
      id = await pending
    }
    signal.throwIfAborted()
    // A coalesced opener can resume after the creator already failed to open
    // the tab. Only the creator owns cleanup, and only before any handoff.
    const entry = get().entries[id]
    if (!entry || entry.expired || closing.has(id)) throw new DOMException('Side chat closed', 'AbortError')
    try {
      activate?.(id)
    } catch (error) {
      if (created) await get().close(id)
      throw error
    }
    signal.throwIfAborted()
    if (options.reference) {
      useWorkspaceChatContextStore.getState().addReference(id, options.reference)
      useChatStore.getState().queueComposerPrefill(id, { text: '', mode: 'append' })
    }
    if (options.question?.trim()) {
      const text = options.question.trim()
      if (options.submit) submitQuestion(id, text, created)
      else useChatStore.getState().queueComposerInsertion(id, { text })
    }
    return id
  },
  close: async id => {
    cancelFirstSend(id)
    const existing = closing.get(id)
    if (existing) return existing
    const entry = get().entries[id]
    if (!entry) return
    const pending = (async () => {
      // Keep the registry until cleanup finishes so late WebSocket messages
      // cannot make the temporary session eligible for persistence.
      const cleanup = studioCleanup.get(id)
      let failed = false
      if (cleanup) {
        try { await cleanup(id) } catch { failed = true }
        studioCleanup.delete(id)
      } else if (!entry.expired) await sideChatsApi.discard(entry.parentSessionId, id)
      if (get().entries[id] === entry) release(id)
      if (failed) throw new Error('Could not close theme studio')
    })().finally(() => { closing.delete(id) })
    closing.set(id, pending)
    return pending
  },
}))

function submitQuestion(id: string, text: string, created: boolean) {
  const chat = useChatStore.getState()
  const session = chat.sessions[id]
  const ready = session?.connectionState === 'connected' && !session.awaitingReconnectSync
  const message = { content: text, displayContent: text }
  if (ready && session.chatState !== 'idle') {
    chat.queueUserMessage(id, message)
    return
  }

  // Use the connected-only queue path for both CLI and ACP. A failed write
  // leaves this exact row available for manual send, never a socket backlog.
  const rowId = chat.queueUserMessage(id, { ...message, paused: true })
  if (session?.queuedUserMessages?.length) return
  if (ready) {
    chat.sendQueuedUserMessage(id, rowId)
    return
  }
  if (!created || session?.connectionState !== 'connecting') return

  // The first connection may finish the original submit once. Any edit,
  // removal or connection gap ends that authorization, even after reconnect.
  const owner = connectionSignal()
  const initial = useChatStore.getState().sessions[id]?.queuedUserMessages?.[0]
  if (initial?.id !== rowId) return
  const unsubscribe = useChatStore.subscribe(({ sessions }) => {
    const current = sessions[id]
    const valid = !owner.aborted && current?.queuedUserMessages?.[0] === initial &&
      !current.queuedEdit && current.chatState === 'idle' && !current.awaitingReconnectSync
    if (valid && current.connectionState === 'connecting') return
    cancelFirstSend(id)
    if (valid && current.connectionState === 'connected') chat.sendQueuedUserMessage(id, rowId)
  })
  firstConnection.set(id, unsubscribe)
}

function cancelFirstSend(id: string) {
  firstConnection.get(id)?.()
  firstConnection.delete(id)
}

subscribeConnection(() => useSideChatStore.setState({ failedQuestions: [] }))

function release(id: string) {
  cancelFirstSend(id)
  detach.get(id)?.()
  detach.delete(id)
  useChatStore.getState().disconnectSession(id)
  useWorkspaceChatContextStore.getState().clearSession(id)
  useSessionRuntimeStore.getState().clearSelection(id)
  unregisterSideChatSession(id)
  useSideChatStore.setState(state => {
    const { [id]: _removed, ...entries } = state.entries
    return { entries, failedQuestions: state.failedQuestions.filter(item => item.sessionId !== id) }
  })
}
