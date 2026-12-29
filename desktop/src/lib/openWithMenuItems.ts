import {
  buildOpenWithItems,
  describeFileType,
  type OpenWithContext,
  type OpenWithDeps,
  type OpenWithItem,
} from './openWithItems'
import { openWithContextForHref } from './openWithContextForHref'
import { fileExtension, isEditorOpenableFile, isWorkspaceDocumentFile } from './fileCapabilities'
import { isAbsoluteLocalPath } from './handlePreviewLink'
import { getServerBaseUrl } from './desktopRuntime'
import { getDesktopHost } from './desktopHost'
import { copyTextToClipboard } from './clipboard'
import { connectionSignal } from '../api/connectionLifetime'
import { sessionsApi } from '../api/sessions'
import type { OpenTarget } from '../stores/openTargetStore'
import { workspaceOpen } from './workspace/openTarget'
import { useOpenTargetStore } from '../stores/openTargetStore'
import { useUIStore } from '@/stores/uiStore'
import { phoneFileTarget, reportOpenFailure } from './systemFileOpen'
import { rejectRemoteFileUrl } from './openPreviewLink'
import { isPhoneWorkspaceMode } from './phoneWorkspace'
import type { PreviewLinkTarget } from './previewLinkRouter'

type Translate = (key: string, vars?: Record<string, string>) => string

function canCopyFileContent(path: string) {
  // The server resolves trailing directory segments before classifying the file.
  if (/(?:^|[\\/])\.{0,2}$/.test(path)) return false
  // The preview API returns whole images as data URLs and documents as metadata.
  // Neither is a bounded text read. APNG is also served as an image by the server.
  return isEditorOpenableFile(path) && !isWorkspaceDocumentFile(path)
    && describeFileType(path).categoryKey !== 'openWith.fileType.image' && fileExtension(path) !== 'apng'
}

/**
 * Bind {@link OpenWithDeps} to the real stores, once.
 *
 * Same reasoning as `openPreviewLink`: the chat body, the output cards and the
 * workspace file tree all build this menu, and three hand-copied dependency
 * objects is how they drift. Anything added here — the copy entries, say —
 * shows up in all three at once.
 *
 * Only the dependency wiring is shared, not how `targets` are fetched: the file
 * tree already has them from a selector and must stay synchronous so its menu
 * does not render a frame short.
 */
export type OpenWithMenuOptions = {
  sessionId: string
  workDir?: string
  t: Translate
  /**
   * Set where the surrounding menu already offers one — the workspace file tree
   * has its own "copy path" / "copy absolute path" pair above this block, and a
   * third entry with the same label reads as a bug.
   */
  omitCopyPath?: boolean
}

export function openWithMenuDeps(
  ctx: OpenWithContext,
  { sessionId, t, omitCopyPath }: OpenWithMenuOptions,
): OpenWithDeps {
  const signal = connectionSignal()

  async function copyFileContent(path: string) {
    if (signal.aborted) return
    const fail = () => {
      if (!signal.aborted) useUIStore.getState().addToast({ type: 'error', message: t('common.copyFailed') })
    }

    try {
      // Re-read at click time. A previously complete file may now be truncated.
      const result = await sessionsApi.getWorkspaceFile(sessionId, path)
      if (signal.aborted) return
      if (result.state !== 'ok' || (result.previewType && result.previewType !== 'text')
        || typeof result.content !== 'string') return fail()
      const readBytes = result.readBytes ?? new TextEncoder().encode(result.content).byteLength
      if (result.truncated || readBytes < result.size) {
        // A partial preview can still be opened. Otherwise the read failed outright.
        useUIStore.getState().addToast({
          type: ctx.kind === 'file' && ctx.previewable ? 'warning' : 'error',
          message: `${t('common.copyFailed')} ${t('market.file.truncated')}`,
        })
        return
      }
      if (!await copyTextToClipboard(result.content)) fail()
    } catch {
      fail()
    }
  }

  return {
    openInAppBrowser: (url) => { workspaceOpen.browser(sessionId, url) },
    openSystem: (target) => {
      void getDesktopHost().shell.openPath(target).catch(() => window.open(target, '_blank'))
    },
    openWorkspacePreview: (relPath) => {
      workspaceOpen.file(sessionId, relPath)
    },
    openTarget: (id, absolutePath) => {
      void useOpenTargetStore.getState().openTarget(id, absolutePath)
    },
    // Read at build time rather than passed down: every caller would otherwise
    // have to remember to thread it, and the one that forgot would silently show
    // a different editor than the settings page promises.
    ...(useOpenTargetStore.getState().editorTargetId
      ? { preferredEditorTargetId: useOpenTargetStore.getState().editorTargetId ?? undefined }
      : {}),
    // A URL context has no path and no readable contents, so the copy entries are
    // left out entirely rather than shown disabled.
    ...(ctx.kind === 'file'
      ? {
          ...(omitCopyPath
            ? {}
            : {
                copyPath: (absolutePath: string) => {
                  void copyTextToClipboard(absolutePath)
                },
              }),
          copyFileContent: canCopyFileContent(ctx.relPath ?? ctx.absolutePath) ? copyFileContent : undefined,
        }
      : {}),
    t,
  }
}

/** Build the menu from targets the caller already holds. */
export function buildOpenWithMenuItems(
  ctx: OpenWithContext,
  targets: OpenTarget[],
  opts: OpenWithMenuOptions,
): OpenWithItem[] {
  if (isPhoneWorkspaceMode()) {
    if (ctx.kind !== 'file') return []
    const target = phoneFileTarget(opts.sessionId, ctx.absolutePath, opts.workDir)
    if (!target) {
      reportOpenFailure(ctx.absolutePath)
      return []
    }
    const file = { kind: 'file' as const, absolutePath: ctx.absolutePath, relPath: target.relPath, previewable: true }
    return buildOpenWithItems(file, [], { ...openWithMenuDeps(file, opts), openWorkspacePreview: target.open })
      .filter(item => item.id === 'preview' || item.icon === 'copy')
  }
  return buildOpenWithItems(ctx, targets, openWithMenuDeps(ctx, opts))
}

/**
 * Build the menu for a reference written in the prose (`src/app.ts:42`, a URL, …),
 * resolving the open targets first.
 */
export async function buildOpenWithMenuItemsForHref(
  href: PreviewLinkTarget,
  opts: OpenWithMenuOptions,
): Promise<OpenWithItem[]> {
  if (isPhoneWorkspaceMode() && rejectRemoteFileUrl(href)) return []
  const ctx = openWithContextForHref(href, {
    sessionId: opts.sessionId,
    serverBaseUrl: getServerBaseUrl(),
    workDir: opts.workDir,
  })
  if (!ctx) {
    const path = typeof href === 'string' ? href.trim() : href.path
    if (!path || path.startsWith('#')) return []
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(path)?.[1]
    if (scheme && scheme.toLowerCase() !== 'file' && !isAbsoluteLocalPath(path)) return []
    useUIStore.getState().addToast({ type: 'error', message: opts.t('workspace.document.unsupported') })
    return []
  }

  if (isPhoneWorkspaceMode() || ctx.kind !== 'file') return buildOpenWithMenuItems(ctx, [], opts)

  let targets: OpenTarget[]
  try {
    targets = await useOpenTargetStore.getState().getTargetsForPath(ctx.absolutePath)
  } catch {
    // The server refuses a path that is not there, and this used to reject into a
    // floating promise: the menu simply never opened, with nothing said. A
    // reference the assistant wrote can outlive the file, so say which one and why
    // rather than leaving the click looking broken.
    reportOpenFailure(ctx.absolutePath)
    return []
  }
  return buildOpenWithMenuItems(ctx, targets, opts)
}
