import { openTargetsApi } from '../api/openTargets'
import { isPhoneWorkspaceFile, isPhoneWorkspaceRoute } from '../../../src/shared/phoneWorkspace'
import { useTabStore } from '../stores/tabStore'
import { useWorkspaceContentStore } from '../stores/workspaceContentStore'
import { isWithinWorkDir } from './assistantOutputTargets'
import { getDesktopHost } from './desktopHost'
import { isEditorOpenableFile, isWorkspaceDocumentFile } from './fileCapabilities'
import { isAbsoluteLocalPath, type PreviewLinkReveal } from './handlePreviewLink'
import { describeFileType } from './openWithItems'
import { getPhoneWorkspace, isPhoneWorkspaceMode, type PhoneWorkspace } from './phoneWorkspace'
import { workspaceOpen } from './workspace/openTarget'
import { t } from '../i18n'
import { useUIStore } from '../stores/uiStore'

/**
 * Say that a path could not be opened, naming it.
 *
 * Every one of these paths comes from something the assistant wrote — prose, a
 * checkpoint, a directory listing — and any of them can outlive the file. The
 * failures used to land in floating promises, so a click on a stale reference
 * did nothing at all and read as a broken button.
 */
export function reportOpenFailure(path: string): void {
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path
  useUIStore.getState().addToast({ type: 'error', message: t('openWith.openFailed', { name }) })
}

/** Only a foreground conversation owns a visible file surface. */
export function isForegroundSession(sessionId: string) {
  const { activeTabId, tabs } = useTabStore.getState()
  return activeTabId === sessionId && tabs.some(tab => tab.sessionId === sessionId && tab.type === 'session')
}

export function canReadPhoneWorkspace(phone: PhoneWorkspace, sessionId: string, workDir?: string) {
  return phone.connected && isPhoneWorkspaceRoute('GET', `/api/sessions/${sessionId}/workspace/tree`) &&
    (!workDir || !phone.projectRoot || isWithinWorkDir(workDir, phone.projectRoot))
}

/** Older session IDs can still use the native picker even when the bridge cannot read their tree. */
export function openPhoneWorkspaceFiles(sessionId: string) {
  const phone = getPhoneWorkspace()
  if (!phone) return
  if (isForegroundSession(sessionId) && canReadPhoneWorkspace(phone, sessionId) &&
    workspaceOpen.file(sessionId, '', { preview: true })) return
  phone.openFiles(sessionId)
}

/** Bind preview and copy to the same file. The phone root may contain several session projects. */
export function phoneFileTarget(sessionId: string, path: string, workDir?: string, reveal?: PreviewLinkReveal) {
  const phone = getPhoneWorkspace()
  const root = useWorkspaceContentStore.getState().statusBySession[sessionId]?.workDir ?? workDir
  if (!phone || !canReadPhoneWorkspace(phone, sessionId, root)) return null

  let relative = path.replace(/\\/g, '/')
  if (relative.startsWith('//') || relative.split('/').includes('..')) return null
  if (isAbsoluteLocalPath(relative)) {
    if (!root) return null
    const prefix = root.replace(/\\/g, '/').replace(/\/+$/, '') + '/'
    const windows = /^[a-z]:\//i.test(prefix)
    if (windows ? !relative.toLowerCase().startsWith(prefix.toLowerCase()) : !relative.startsWith(prefix)) return null
    relative = relative.slice(prefix.length)
  }
  const relPath = relative.split('/').filter(part => part && part !== '.').join('/')
  if (!isPhoneWorkspaceFile(sessionId, relPath)) return null
  const openNative = () => phone.openFile(sessionId, relPath)
  const open = (source: 'tree' | 'link') => {
    if (!phone.connected || phone !== getPhoneWorkspace()) return reportOpenFailure(relPath)
    // Only the workspace tree has an inline raster preview. Chat images open in the native reader.
    const image = describeFileType(relPath).categoryKey === 'openWith.fileType.image' || /\.apng$/i.test(relPath)
    const previewable = image
      ? source === 'tree' && /\.(?:avif|gif|jpe?g|png|webp)$/i.test(relPath)
      : isEditorOpenableFile(relPath) && !isWorkspaceDocumentFile(relPath)
    if (previewable && isForegroundSession(sessionId) &&
      workspaceOpen.file(sessionId, relPath, { preview: true, ...reveal })) return
    openNative()
  }
  return { relPath, open: () => open('link'), openFromTree: () => open('tree'), openNative }
}

/** Workspace listings already carry literal paths, just like parsed chat references. */
export function openPhoneWorkspaceFile(sessionId: string, path: string, reveal?: PreviewLinkReveal): void {
  const target = phoneFileTarget(sessionId, path, undefined, reveal)
  if (!target) return reportOpenFailure(path)
  target.open()
}

export function resolveAbsoluteOpenPath(path: string, workDir?: string): string {
  if (path === '~' || path.startsWith('~/') || path.startsWith('~\\')) return path
  if (path.startsWith('/') || path.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(path) || !workDir) return path
  return `${workDir.replace(/[\\/]+$/, '')}/${path.replace(/^[\\/]+/, '')}`
}

/**
 * Prefer Electron's guarded shell bridge. Browser/H5 builds have no native shell,
 * so fall back to the local server's equally validated system-default target.
 */
export async function openLocalFileWithSystem(path: string): Promise<void> {
  if (isPhoneWorkspaceMode()) throw new Error('Phone file previews require a session')
  try {
    await getDesktopHost().shell.openPath(path)
    return
  } catch {
    const result = await openTargetsApi.listForPath(path)
    const target = result.targets.find((candidate) => candidate.kind === 'system_default')
    if (!target) throw new Error('No system application is available for this file')
    await openTargetsApi.open(target.id, path)
  }
}
