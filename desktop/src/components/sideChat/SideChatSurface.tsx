import { useEffect } from 'react'
import { AntigravityControls } from '@/components/controls/CliRuntimeSelector'
import { ChatInput } from '@/components/chat/ChatInput'
import { MessageList } from '@/components/chat/MessageList'
import { useSideChatStore } from '@/stores/sideChatStore'
import { useTabStore } from '@/stores/tabStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { EmptyState } from '@/components/ui/EmptyState'
import { useChatStore } from '@/stores/chatStore'
import { useTranslation } from '@/i18n'

export function SideChatSurface({ parentSessionId, sideChatId, visible = true }: {
  parentSessionId: string
  sideChatId: string
  visible?: boolean
}) {
  const t = useTranslation()
  const engine = useChatStore(state => state.sessions[sideChatId]?.antigravity)
  const runId = useChatStore(state => state.sessions[sideChatId]?.runtimeSnapshot?.runId)
  const configuration = useChatStore(state => state.sessions[sideChatId]?.runtimeSnapshot?.configuration)
  const connection = useChatStore(state => state.sessions[sideChatId]?.connectionState)
  const connected = connection === 'connected'
  const setConfig = useChatStore(state => state.setAntigravityConfig)
  const entry = useSideChatStore(state => state.entries[sideChatId])
  const empty = useChatStore(state => !state.sessions[sideChatId]?.messages.length && !state.sessions[sideChatId]?.streamingText && (state.sessions[sideChatId]?.chatState ?? 'idle') === 'idle')
  useEffect(() => {
    if (!entry || entry.expired || entry.parentSessionId !== parentSessionId || parentSessionId === 'theme-studio' ||
        (connection !== 'reconnecting' && connection !== 'connected')) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = async () => {
      await useSideChatStore.getState().check(sideChatId, controller.signal)
      if (!controller.signal.aborted && connection === 'reconnecting') timer = setTimeout(check, 3000)
    }
    void check()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [connection, entry, parentSessionId, sideChatId])
  if (!entry || entry.parentSessionId !== parentSessionId) return null
  return (
    <section className="flex h-full min-h-0 flex-col bg-[var(--color-surface)]" aria-label={t('sideChat.title')} data-side-chat-id={sideChatId}>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {empty && !entry.expired && <div className="pointer-events-none absolute inset-0 flex items-center justify-center"><EmptyState variant="plain" title={t('sideChat.title')} description={t('sideChat.emptyDescription')} /></div>}
        <MessageList sessionId={sideChatId} compact />
      </div>
      {visible && !entry.expired && engine?.state === 'active' && (
        <div className="px-3 pb-2">
          <AntigravityControls
            key={JSON.stringify([sideChatId, runId, configuration?.revision])}
            antigravity={engine}
            configuration={configuration}
            disabled={!connected}
            onConfig={(key, value) => {
              // A native picker may finish between the store update and the next render.
              const workspace = useWorkspaceStore.getState()
              const parent = workspace.bySession[parentSessionId]
              if (parent) {
                const tab = workspace.getActiveTab(parentSessionId, 'side')
                if (parent.layout === 'hidden' || useTabStore.getState().activeTabId !== parentSessionId) return
                if (tab?.kind !== 'side-chat' || tab.sideChatId !== sideChatId) return
              }
              const current = useChatStore.getState().sessions[sideChatId]?.runtimeSnapshot
              if (current?.runId !== runId || current?.configuration?.revision !== configuration?.revision) return
              setConfig(sideChatId, key, value)
            }}
          />
        </div>
      )}
      {entry.expired
        ? <div role="status"><EmptyState variant="plain" size="sm" description={t('sideChat.expired')} /></div>
        : <ChatInput sessionId={sideChatId} compact visible={visible} />}
    </section>
  )
}
