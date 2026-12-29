import { handlePreviewLink, isAbsoluteLocalPath, isRootedLocalPath } from './handlePreviewLink'
import { getServerBaseUrl, isLoopbackHostname } from './desktopRuntime'
import { isPublicAccessRuntime } from './publicAccessRuntime'
import { connectionSignal } from '../api/connectionLifetime'
import { useWorkbenchPreferences } from '../stores/workbenchPreferences'
import { getDesktopHost } from './desktopHost'
import { isWithinWorkDir } from './assistantOutputTargets'
import { isWorkspaceDocumentFile, workspaceMediaKind } from './fileCapabilities'
import { useWorkspaceContentStore } from '../stores/workspaceContentStore'
import { sessionsApi } from '../api/sessions'
import { workspaceOpen } from './workspace/openTarget'
import { openLocalFileWithSystem, openPhoneWorkspaceFile, reportOpenFailure, resolveAbsoluteOpenPath } from './systemFileOpen'
import { getPhoneWorkspace, isPhoneWorkspaceMode } from './phoneWorkspace'
import { isWorkspaceFileMissing } from './workspaceFileStats'
import { classifyPreviewLink, type PreviewLinkTarget } from './previewLinkRouter'

/**
 * Cheap, synchronous guess at whether the workspace preview can reach this document.
 *
 * The file routes serve the session workdir and the roots registered for files a
 * turn changed; a document elsewhere (`~/thesis.docx`, another drive) would open
 * a tab that goes straight to a 403. A relative path is resolved against the
 * workdir by the server, which is reachable unless its `../` climbs out of the
 * workdir — `../shared/spec.pdf` is as far outside as its absolute form.
 *
 * This is only a string comparison, so a `false` is not final: the workdir the
 * server reports is canonical (`/private/tmp/app`), while the path in the chat is
 * whatever form the model wrote (`/tmp/app/report.pdf`). Symlinked folders, registered
 * access roots and a workdir that has not loaded yet all look "outside" here. Only
 * the server, which resolves real paths, can settle those — see
 * the server probe in openPreviewLink.
 */
function documentReachableInWorkspace(path: string, workDir: string | undefined): boolean {
  if (!isRootedLocalPath(path)) return !workDir || isWithinWorkDir(resolveAbsoluteOpenPath(path, workDir), workDir)
  if (!workDir || !isAbsoluteLocalPath(path)) return false
  return isWithinWorkDir(path, workDir)
}

function isLocalServer(serverBaseUrl: string) {
  if (isPublicAccessRuntime()) return false
  try {
    const url = new URL(serverBaseUrl)
    return (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHostname(url.hostname)
  } catch {
    return false
  }
}

// A file URL's authority is lost when the link router extracts its pathname.
export function rejectRemoteFileUrl(href: PreviewLinkTarget): boolean {
  if (typeof href !== 'string' || !/^file:/i.test(href.trim())) return false
  try {
    const url = new URL(href)
    if (!url.hostname && !url.pathname.startsWith('//')) return false
    reportOpenFailure(url.pathname)
  } catch {
    reportOpenFailure(href)
  }
  return true
}

export function openPreviewLink(href: PreviewLinkTarget, sessionId: string): boolean {
  if (rejectRemoteFileUrl(href)) return true
  if (isPhoneWorkspaceMode()) {
    const { path, line, column, url } = classifyPreviewLink(href)
    if (path) openPhoneWorkspaceFile(sessionId, path, line ? { line, column } : undefined)
    else if (url) getPhoneWorkspace()?.openExternal(url)
    else return false
    return true
  }
  const serverBaseUrl = getServerBaseUrl()
  const signal = connectionSignal()
  const { fileLinkAction } = useWorkbenchPreferences.getState()

  async function openFile(path: string, preview?: () => string | null, checkDocument = false) {
    const bridge = getDesktopHost().remoteHosts
    const initial = bridge && (await bridge.request({ action: 'status' })).connection
    if (signal.aborted) return
    if (initial && initial.activeId !== 'local') return reportOpenFailure(path)

    const missing = isWorkspaceFileMissing(sessionId, path)
    const isMissing = typeof missing === 'boolean' ? missing : await missing
    if (signal.aborted) return
    if (isMissing) return reportOpenFailure(path)

    const workDir = useWorkspaceContentStore.getState().statusBySession[sessionId]?.workDir
    const allowSystem = fileLinkAction !== 'preview' && isLocalServer(serverBaseUrl)
    let useSystem = !preview || (fileLinkAction === 'system' && allowSystem)
    if (!useSystem && checkDocument && !documentReachableInWorkspace(path, workDir)) {
      try {
        const result = await sessionsApi.getWorkspaceFile(sessionId, path)
        if (signal.aborted) return
        if (result.state === 'missing' || result.state === 'error') return reportOpenFailure(path)
      } catch {
        useSystem = true
      }
    }

    if (bridge && initial) {
      const { connection } = await bridge.request({ action: 'status' })
      if (connection.activeId !== 'local' || connection.generation !== initial.generation) return
    }
    if (signal.aborted) return
    if (!useSystem && preview) {
      const tab = preview()
      if (tab === null) reportOpenFailure(path)
      return
    }

    const absolutePath = resolveAbsoluteOpenPath(path, workDir)
    if (!allowSystem || !isRootedLocalPath(absolutePath)) return reportOpenFailure(path)
    await openLocalFileWithSystem(absolutePath)
  }

  function routeFile(path: string, preview?: () => string | null, checkDocument = false) {
    if (!path.trim() || path.includes('\0') || /^[\\/]{2}/.test(path)) return reportOpenFailure(path)
    void openFile(path, preview, checkDocument).catch(() => {
      if (!signal.aborted) reportOpenFailure(path)
    })
  }

  return handlePreviewLink(href, {
    sessionId,
    serverBaseUrl,
    openBrowser: (id, url) => {
      const { path } = classifyPreviewLink(href)
      if (path) routeFile(path, () => workspaceOpen.browser(id, url))
      else workspaceOpen.browser(id, url)
    },
    openFilePreview: (id, path, reveal) => {
      routeFile(path, () => workspaceOpen.file(id, path, reveal ?? {}),
        isWorkspaceDocumentFile(path) || !!workspaceMediaKind(path))
    },
    openSystemFile: path => routeFile(path),
    openExternal: (url) => {
      void getDesktopHost().shell.open(url)
        .catch(() => window.open(url, '_blank'))
    },
  })
}
