import { connectionSignal } from '@/api/connectionLifetime'
import { t } from '@/i18n'
import { getSideChatParentSessionId } from '@/lib/sideChatSessions'
import { useSideChatStore } from '@/stores/sideChatStore'
import { useUIStore } from '@/stores/uiStore'
import { workspaceOpen } from '@/lib/workspace/openTarget'

/** Shared entry point for selected text, /btw and workspace navigation. */
export async function openSideChat(parentSessionId: string, options?: Parameters<ReturnType<typeof useSideChatStore.getState>['open']>[1]): Promise<string | null> {
  const owner = connectionSignal()
  try {
    parentSessionId = getSideChatParentSessionId(parentSessionId) ?? parentSessionId
    let tabId: string | null = null
    await useSideChatStore.getState().open(parentSessionId, options, id => {
      tabId = workspaceOpen.sideChat(parentSessionId, id)
      if (!tabId) throw new Error(t('sideQuestion.failed'))
    })
    return tabId
  } catch (error) {
    if (owner.aborted || (error instanceof DOMException && error.name === 'AbortError')) return null
    useUIStore.getState().addToast({ message: error instanceof Error ? error.message : String(error), type: 'error' })
    return null
  }
}
