import { connectionSignal } from '@/api/connectionLifetime'
import { sessionsApi } from '@/api/sessions'
import type { TranslationKey } from '@/i18n'
import { copyTextToClipboard } from '@/lib/clipboard'
import { getDesktopHost } from '@/lib/desktopHost'
import { getServerBaseUrl, isLoopbackServerUrl } from '@/lib/desktopRuntime'
import { isFileActionPath } from '@/lib/filePathBoundary'
import { isAbsoluteLocalPath } from '@/lib/handlePreviewLink'
import type { OpenWithItem } from '@/lib/openWithItems'
import { isPublicAccessRuntime } from '@/lib/publicAccessRuntime'
import { reportOpenFailure, resolveAbsoluteOpenPath } from '@/lib/systemFileOpen'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'

/** The portal and its selected action belong to the panel that opened them. */
export function watchAssistantMenu(link: HTMLAnchorElement) {
  const controller = new window.AbortController()
  const { signal } = controller
  const cancel = () => controller.abort()
  // A panel can hide and return in the same task, before the observer runs.
  function leftPanel({ type, removedNodes, attributeName, oldValue }: MutationRecord) {
    if (type === 'childList') return Array.from(removedNodes).some(node => node.contains(link))
    if (attributeName === 'class') return oldValue?.split(/\s+/).includes('hidden')
    if (attributeName === 'aria-hidden') return oldValue === 'true'
    return oldValue !== null // hidden or inert
  }
  const observer = new MutationObserver(records => {
    if (records.some(leftPanel) || !current()) cancel()
  })
  function current() {
    return !signal.aborted && link.isConnected && document.visibilityState !== 'hidden'
      && !link.closest('[hidden], [inert], [aria-hidden="true"], .hidden') && !observer.takeRecords().some(leftPanel)
  }
  for (let panel: HTMLElement | null = link; panel; panel = panel.parentElement) {
    observer.observe(panel, {
      childList: true,
      attributeFilter: ['hidden', 'inert', 'aria-hidden', 'class'],
      attributeOldValue: true,
    })
  }
  // Side chats and member views can have a different session ID from their tab.
  const { activeTabId, tabs } = useTabStore.getState()
  const hasHost = tabs.some(tab => tab.sessionId === activeTabId)
  const unsubscribe = useTabStore.subscribe((state, previous) => {
    if (state.activeTabId !== activeTabId ||
      (hasHost && state.tabs !== previous.tabs && !state.tabs.some(tab => tab.sessionId === activeTabId))) cancel()
  })
  document.addEventListener('visibilitychange', cancel, { signal })
  connectionSignal().addEventListener('abort', cancel, { signal })
  signal.addEventListener('abort', () => {
    observer.disconnect()
    unsubscribe()
  }, { once: true })
  return { signal, current, cancel }
}

type FileMenuOptions = {
  sessionId: string
  workDir?: string
  owner: ReturnType<typeof watchAssistantMenu>
  t: (key: TranslationKey) => string
}

/** An ordinary open-with menu always offers a system opener, even without targets. */
export async function assistantFileMenu(
  file: string,
  { sessionId, workDir, owner, t }: FileMenuOptions,
): Promise<OpenWithItem[]> {
  const path = resolveAbsoluteOpenPath(file, workDir).replaceAll('\\', '/')
  function unsupported() {
    useUIStore.getState().addToast({ type: 'error', message: t('workspace.document.unsupported') })
  }
  if (!isAbsoluteLocalPath(path) || !isFileActionPath(path)) {
    unsupported()
    return []
  }

  const host = getDesktopHost()
  const bridge = host.remoteHosts
  const server = getServerBaseUrl()
  const current = () => owner.current() && getServerBaseUrl() === server
  try {
    const initial = bridge && (await bridge.request({ action: 'status' })).connection
    if (!current() || (initial && initial.activeId !== 'local')) return []

    async function sameHost() {
      if (!current()) return false
      if (!bridge || !initial) return true
      const { connection } = await bridge.request({ action: 'status' })
      return current() && connection.activeId === 'local' && connection.generation === initial.generation
    }

    // A cached "not missing" includes inaccessible paths. Recheck the workspace
    // boundary at reveal time too: a link can change while the menu is open.
    async function confirmedFile() {
      if (!current()) return false
      const { files } = await sessionsApi.statWorkspaceFiles(sessionId, [path], owner.signal)
      if (!await sameHost() || !current()) return false
      const stat = files.find(entry => entry.path === path)
      if (stat?.state === 'file') return true
      if (stat?.state === 'unavailable') unsupported()
      else reportOpenFailure(path)
      return false
    }

    if (!await confirmedFile()) return []

    async function copyPath() {
      try {
        if (!await sameHost() || !current()) return
        if (await copyTextToClipboard(path)) return
      } catch {
        // The host or clipboard may become unavailable after the menu opens.
      }
      if (current()) useUIStore.getState().addToast({ type: 'error', message: t('common.copyFailed') })
    }

    const items: OpenWithItem[] = [
      { id: 'copy-path', label: t('openWith.copyPath'), icon: 'copy', onSelect: copyPath },
    ]
    if (host.isDesktop && host.capabilities.shell && !isPublicAccessRuntime()
      && /^https?:\/\//i.test(server) && isLoopbackServerUrl(server)) {
      items.push({
        id: 'reveal', label: t('openWith.revealIn.default'), icon: 'file-manager',
        onSelect: async () => {
          try {
            if (!await sameHost() || !await confirmedFile() || !current()) return
            await host.shell.showItemInFolder(path)
          } catch {
            if (current()) reportOpenFailure(path)
          }
        },
      })
    }
    return items
  } catch {
    if (current()) reportOpenFailure(path)
    return []
  }
}
