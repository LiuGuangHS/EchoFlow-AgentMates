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
import { useUIStore } from '@/stores/uiStore'

type FileMenuOptions = {
  sessionId: string
  workDir?: string
  link: HTMLAnchorElement
  signal: AbortSignal
  t: (key: TranslationKey) => string
}

/** An ordinary open-with menu always offers a system opener, even without targets. */
export async function assistantFileMenu(
  file: string,
  { sessionId, workDir, link, signal, t }: FileMenuOptions,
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
  const owner = connectionSignal()
  // The lookup signal ends when the menu mounts. The link and connection
  // continue to own its actions, even if the same session is reconnected.
  const current = () => !owner.aborted && link.isConnected && getServerBaseUrl() === server
  try {
    const initial = bridge && (await bridge.request({ action: 'status' })).connection
    if (signal.aborted || !current() || (initial && initial.activeId !== 'local')) return []

    async function sameHost() {
      if (!current()) return false
      if (!bridge || !initial) return true
      const { connection } = await bridge.request({ action: 'status' })
      return current() && connection.activeId === 'local' && connection.generation === initial.generation
    }

    // A cached "not missing" includes inaccessible paths. Recheck the workspace
    // boundary at reveal time too: a link can change while the menu is open.
    async function confirmedFile(lifetime: AbortSignal) {
      const { files } = await sessionsApi.statWorkspaceFiles(sessionId, [path], lifetime)
      if (!await sameHost() || lifetime.aborted) return false
      const stat = files.find(entry => entry.path === path)
      if (stat?.state === 'file') return true
      if (stat?.state === 'unavailable') unsupported()
      else reportOpenFailure(path)
      return false
    }

    if (!await confirmedFile(signal)) return []

    async function copyPath() {
      try {
        if (!await sameHost()) return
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
            if (!await sameHost() || !await confirmedFile(owner)) return
            await host.shell.showItemInFolder(path)
          } catch {
            if (current()) reportOpenFailure(path)
          }
        },
      })
    }
    return items
  } catch {
    if (!signal.aborted && current()) reportOpenFailure(path)
    return []
  }
}
