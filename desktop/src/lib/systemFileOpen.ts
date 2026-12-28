import { openTargetsApi } from '../api/openTargets'
import { isPhoneWorkspaceFile } from '../../../src/shared/phoneWorkspace'
import { useWorkspaceContentStore } from '../stores/workspaceContentStore'
import { isWithinWorkDir } from './assistantOutputTargets'
import { getDesktopHost } from './desktopHost'
import { isAbsoluteLocalPath } from './handlePreviewLink'
import { getPhoneWorkspace, isPhoneWorkspaceMode } from './phoneWorkspace'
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

/** Bind preview and copy to the same file. The phone root may contain several session projects. */
export function phoneFileTarget(sessionId: string, path: string, workDir?: string) {
  const phone = getPhoneWorkspace()
  if (!phone?.connected) return null
  const root = useWorkspaceContentStore.getState().statusBySession[sessionId]?.workDir ?? workDir
  if (root && phone.projectRoot && !isWithinWorkDir(root, phone.projectRoot)) return null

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
  return { relPath, open: () => phone.openFile(sessionId, relPath) }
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
