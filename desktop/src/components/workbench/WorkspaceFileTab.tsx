import { FileRefreshStatus } from '@/components/workspace/FileRefreshStatus'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { Binary, ChevronDown, ChevronRight, CircleAlert, Database, ExternalLink, FolderClosed, FolderOpen, PanelLeftClose, PanelLeftOpen, SearchX } from 'lucide-react'
import { MediaPlayer } from '@/components/media/MediaPlayer'
import { workspaceMediaKind } from '@/lib/fileCapabilities'
import { workspaceMediaUrl } from '@/lib/mediaPreview'
import { copyTextToClipboard } from '@/lib/clipboard'
import { isSafeMarkdownImageSource } from '@/lib/markdownImages'
import { clearWindowSelection } from '@/hooks/useSelectionPopoverDismiss'
import { useUIStore } from '@/stores/uiStore'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { TargetIcon } from '@/components/composite/TargetIcon'
import { useWorkspaceFileOpenTargets } from '@/components/workspace/workspaceFileOpenTargets'
import { useDismissable } from '@/hooks/useDismissable'
import { useTranslation } from '../../i18n'
import { CodeSurface } from '../workspace/surfaces/CodeSurface'
import { DocumentSurface } from '../workspace/surfaces/document/DocumentSurface'
import { isDocumentPreviewType } from '../workspace/surfaces/document/documentViewers'
import { ImagePreview } from '../workspace/surfaces/ImagePreview'
import { MarkdownSurface } from '../workspace/surfaces/MarkdownSurface'
import { OpenInSystemButton } from '../workspace/surfaces/OpenInSystemButton'
import { PanelMessage } from '../workspace/surfaces/PanelMessage'
import {
  getElementForNode, getLineNumberFromNode, getLineRangeForText, type WorkspaceTextSelection,
} from '../workspace/surfaces/textSelection'
import { WorkspaceFileOpenWith } from '../workspace/WorkspaceFileOpenWith'
import { WorkspaceTreeSidebar } from '@/components/workbench/WorkspaceTreeSidebar'
import { WorkspaceFileTreePane } from './WorkspaceFileTreePane'
import { useMenuKeyboard } from './menuKeyboard'
import { useWorkspaceContentStore, type WorkspaceFileEntry, type WorkspaceFileView } from '../../stores/workspaceContentStore'
import { useWorkspaceChatContextStore, type WorkspaceChatReference } from '../../stores/workspaceChatContextStore'
import { workspaceOpen } from '../../lib/workspace/openTarget'
import { isRootedLocalPath } from '../../lib/handlePreviewLink'
import { resolveAbsoluteOpenPath } from '../../lib/systemFileOpen'
import { basenameOf, type WorkspaceFileTab as WorkspaceFileTabModel } from '../../lib/workspace/types'

const MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.mdx']

export type WorkspaceFileTabProps = {
  sessionId: string
  tab: WorkspaceFileTabModel
  /** The Android sheet owns navigation and native file actions. */
  phone?: boolean
  allowLineComments?: boolean
  onAddToChat?: (reference: Omit<WorkspaceChatReference, 'id'>) => void
}

function isMarkdown(path: string) {
  const lower = path.toLowerCase()
  return MARKDOWN_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

function TruncatedPreviewNotice({ text, phone }: { text: string; phone: boolean }) {
  const t = useTranslation()
  const noticeId = useId()
  const copyPreview = async () => {
    const copied = await copyTextToClipboard(text)
    useUIStore.getState().addToast({
      type: copied ? 'success' : 'error',
      message: t(copied ? 'common.copied' : 'common.copyFailed'),
    })
  }

  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--color-border)] px-3 py-1.5">
      <p id={noticeId} role="status" className="min-w-0 break-words text-xs text-[var(--color-text-secondary)]">
        {t(phone ? 'market.file.truncated' : 'trajectory.detail.truncated')}
      </p>
      <Button variant="ghost" size="sm" className={phone ? 'shrink-0 min-h-11' : 'shrink-0'} aria-describedby={noticeId} onClick={copyPreview}>
        {t('common.copy')} ({t('workspace.preview')})
      </Button>
    </div>
  )
}

function phoneSelectionRange(root: HTMLElement | null) {
  const selection = window.getSelection()
  if (!root || !selection || selection.isCollapsed || selection.rangeCount !== 1) return null
  const range = selection.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) return null
  const selector = '[data-workspace-code-text], .workspace-markdown-preview'
  const first = getElementForNode(range.startContainer)?.closest(selector)
  const last = getElementForNode(range.endContainer)?.closest(selector)
  if (!first || !last) return null
  return { selection, range, first, last }
}

// Count within one row so a multi-line DOM selection never quotes the gutters.
function sourceColumn(line: Element, node: Node, offset: number) {
  const prefix = document.createRange()
  prefix.setStart(line, 0)
  prefix.setEnd(node, offset)
  return prefix.toString().length
}

type CommentLines = (startLine: number, endLine: number) => void

function PhoneSelectionAction({ preview, value, onAdd, onComment }: {
  preview: RefObject<HTMLDivElement>
  value: string
  onAdd: (selection: WorkspaceTextSelection) => void
  onComment?: CommentLines
}) {
  const t = useTranslation()
  const [active, setActive] = useState(false)

  useEffect(() => {
    // Android can move both selection handles without a mouseup.
    const update = () => setActive(!!phoneSelectionRange(preview.current))
    document.addEventListener('selectionchange', update)
    return () => document.removeEventListener('selectionchange', update)
  }, [preview])

  if (!active) return null
  const apply = (comment?: CommentLines) => {
    const root = preview.current
    const current = phoneSelectionRange(root)
    if (!root || !current) return
    const { selection, range, first, last } = current
    if (first.matches('.workspace-markdown-preview')) {
      const text = selection.toString().trim()
      if (!text) return
      const lines = value.indexOf(text) === value.lastIndexOf(text) ? getLineRangeForText(value, text) : {}
      onAdd({ text, ...lines })
    } else {
      const startLine = getLineNumberFromNode(first, root)
      const endLine = getLineNumberFromNode(last, root)
      if (!startLine || !endLine || endLine < startLine) return
      const end = sourceColumn(last, range.endContainer, range.endOffset)
      if (comment) {
        // A drag ending at column zero excludes the following line.
        comment(startLine, endLine > startLine && end === 0 ? endLine - 1 : endLine)
      } else {
        const lines = value.split('\n').slice(startLine - 1, endLine)
        const start = sourceColumn(first, range.startContainer, range.startOffset)
        lines[lines.length - 1] = lines[lines.length - 1]!.slice(0, end)
        lines[0] = lines[0]!.slice(start)
        const text = lines.join('\n')
        if (!text.trim()) return
        onAdd({ text, startLine, endLine })
      }
    }
    clearWindowSelection()
    setActive(false)
  }

  return (
    <div className="mx-3 my-1 flex shrink-0 flex-wrap gap-2">
      <Button variant="secondary" className="min-h-11 grow"
        onPointerDown={event => event.preventDefault()} onClick={() => apply()}>
        {t('workspace.addSelectionToChat')}
      </Button>
      {onComment && (
        <Button variant="secondary" className="min-h-11 grow"
          onPointerDown={event => event.preventDefault()} onClick={() => apply(onComment)}>
          {t('workspace.localComment')}
        </Button>
      )}
    </div>
  )
}

/**
 * File content with its tree alongside it.
 *
 * The tree is a sibling of the content, not a mode the content replaces, so
 * opening a file never changes the shape of the panel — it changes what the
 * selected row points at. Narrow widths collapse the tree rather than dropping
 * the content, because the content is what was asked for.
 */
export function WorkspaceFileTab({
  sessionId, tab, phone = false, allowLineComments = !phone, onAddToChat,
}: WorkspaceFileTabProps) {
  const t = useTranslation()
  const treeToggleRef = useRef<HTMLButtonElement>(null)
  const treeOpen = useWorkspaceContentStore((state) => state.treeViewBySession[sessionId]?.open ?? true)
  const setTreeOpen = useCallback((next: boolean | ((open: boolean) => boolean)) => {
    const state = useWorkspaceContentStore.getState()
    const open = state.treeViewBySession[sessionId]?.open ?? true
    const nextOpen = typeof next === 'function' ? next(open) : next
    if (!nextOpen && document.activeElement?.closest('[data-testid="workspace-tree-sidebar"]')) {
      treeToggleRef.current?.focus({ preventScroll: true })
    }
    state.setTreeView(sessionId, { open: nextOpen })
  }, [sessionId])
  const [openWithOpen, setOpenWithOpen] = useState(false)
  const openWithRef = useRef<HTMLDivElement>(null)
  const openWithTriggerRef = useRef<HTMLButtonElement>(null)
  const openWithMenuId = useId()
  const loadFile = useWorkspaceContentStore((state) => state.loadFile)
  const loadStatus = useWorkspaceContentStore((state) => state.loadStatus)
  const phoneActions = phone && !!onAddToChat
  const [loadedPhoneFile, setLoadedPhoneFile] = useState<WorkspaceFileEntry>()
  const entry = useWorkspaceContentStore((state) => state.filesByKey[`${sessionId}::${tab.path}`])
  /**
   * The working directory is read here rather than taken as a prop: it used to
   * be an optional prop that the only render site never passed, so every
   * "open with" and every Markdown asset resolved against a workspace-relative
   * path and opened the wrong target (or nothing at all).
   */
  const workDir = useWorkspaceContentStore((state) => state.statusBySession[sessionId]?.workDir) ?? null
  const repoName = useWorkspaceContentStore((state) => state.statusBySession[sessionId]?.repoName) ?? null
  const path = tab.path
  const fileContentRef = useRef<HTMLDivElement>(null)
  const restoredSurface = useRef<{ node: HTMLElement; revealNonce: number | undefined }>()
  const [consumedReveal, setConsumedReveal] = useState<string | null>(null)
  const viewKey = `${sessionId}::${path}`
  // Explicit file opens replace the tab model, including same-path chat links.
  // Keep collapse local to this activation so a later open can reveal content.
  const [hiddenPreviewTab, setHiddenPreviewTab] = useState<WorkspaceFileTabModel | null>(null)
  const previewVisible = !!path && hiddenPreviewTab !== tab
  const revealKey = `${viewKey}::${tab.reveal?.nonce}`
  const restoredView = useRef<{ key: string; view: WorkspaceFileView | undefined }>()
  if (restoredView.current?.key !== viewKey) {
    restoredView.current = { key: viewKey, view: useWorkspaceContentStore.getState().fileViewByKey[viewKey] }
  }
  const savedView = restoredView.current.view
  const revealScroll = tab.reveal?.nonce !== savedView?.revealNonce && consumedReveal !== revealKey

  useLayoutEffect(() => {
    const surface = fileContentRef.current?.querySelector<HTMLElement>('[data-workspace-scroll-surface]')
    if (!surface) return
    // A surface whose content lays out asynchronously (a rendered document) has
    // nothing to scroll yet: restoring here would clamp the saved offset to 0 and
    // then write that 0 back over it. It restores its own position once laid out;
    // `onScrollCapture` below still records where the reader leaves it.
    if (surface.getAttribute('data-workspace-scroll-surface') === 'deferred') return
    if (restoredSurface.current?.node === surface && restoredSurface.current.revealNonce === tab.reveal?.nonce) return
    restoredSurface.current = { node: surface, revealNonce: tab.reveal?.nonce }
    surface.scrollTop = revealScroll ? 0 : savedView?.scrollTop ?? 0
    surface.scrollLeft = savedView?.scrollLeft ?? 0
    useWorkspaceContentStore.getState().setFileView(sessionId, path, {
      scrollTop: surface.scrollTop,
      scrollLeft: surface.scrollLeft,
      revealNonce: tab.reveal?.nonce,
    })
  }, [entry?.state, entry?.previewType, path, revealScroll, savedView, sessionId, tab.reveal?.nonce])

  useEffect(() => {
    if (phone) return
    const openSearch = (event: Event) => {
      if ((event as CustomEvent<{ sessionId: string }>).detail.sessionId === sessionId) setTreeOpen(true)
    }
    window.addEventListener('workspace-quick-open', openSearch)
    return () => window.removeEventListener('workspace-quick-open', openSearch)
  }, [phone, sessionId, setTreeOpen])

  useEffect(() => {
    if (!path) setTreeOpen(true)
  }, [path, setTreeOpen])

  useEffect(() => {
    void loadStatus(sessionId)
  }, [loadStatus, sessionId])

  useEffect(() => {
    if (!path) return
    if (!phone) {
      void loadFile(sessionId, path)
      return
    }
    const controller = new AbortController()
    let loaded: WorkspaceFileEntry | undefined
    void loadFile(sessionId, path, { force: true, signal: controller.signal }).then(() => {
      if (controller.signal.aborted) return
      loaded = useWorkspaceContentStore.getState().getFile(sessionId, path)
      if (phoneActions) setLoadedPhoneFile(loaded?.previewType === 'text' ? loaded : undefined)
    })
    return () => {
      controller.abort()
      // Keep zoom and scroll, but don't retain this sheet's image across another access check.
      const store = useWorkspaceContentStore.getState()
      if (loaded?.previewType === 'image' && store.getFile(sessionId, path) === loaded) {
        store.forgetFile(sessionId, path)
      }
    }
  }, [loadFile, path, phone, phoneActions, sessionId])

  const addReference = useCallback((reference: Omit<WorkspaceChatReference, 'id'>) => {
    if (onAddToChat) onAddToChat(reference)
    else useWorkspaceChatContextStore.getState().addReference(sessionId, reference)
  }, [onAddToChat, sessionId])

  const addSelectionToChat = useCallback((selection: WorkspaceTextSelection) => {
    addReference({
      kind: 'code-selection',
      path,
      name: basenameOf(path),
      lineStart: selection.startLine,
      lineEnd: selection.endLine,
      quote: selection.text,
    })
  }, [addReference, path])

  const addLineComment = useCallback((
    lineStart: number,
    lineEnd: number,
    note: string,
    quote: string,
  ) => {
    addReference({
      kind: 'code-comment',
      path,
      name: basenameOf(path),
      lineStart,
      lineEnd,
      quote,
      note,
    })
  }, [addReference, path])

  const closeOpenWith = useCallback(() => setOpenWithOpen(false), [])

  useDismissable({
    open: openWithOpen,
    refs: [openWithRef, openWithTriggerRef],
    onDismiss: closeOpenWith,
  })

  const handleOpenWithKeyDown = useMenuKeyboard({
    open: openWithOpen,
    menuRef: openWithRef,
    triggerRef: openWithTriggerRef,
    onClose: closeOpenWith,
  })

  const normalizedPath = path.replaceAll('\\', '/')
  const rootPrefix = workDir ? `${workDir.replaceAll('\\', '/').replace(/\/+$/, '')}/` : null
  const windowsRoot = rootPrefix && /^(?:[A-Za-z]:|\/\/)/.test(rootPrefix)
  const insideRoot = rootPrefix && (windowsRoot
    ? normalizedPath.toLowerCase().startsWith(rootPrefix.toLowerCase())
    : normalizedPath.startsWith(rootPrefix))
  // The server's canonical identity also resolves aliases and external chat
  // paths. Until it arrives, normalize separators without labelling a path
  // outside the project as project-relative.
  const watchPath = typeof entry?.watchPath === 'string' ? entry.watchPath : undefined
  const relativePath = (watchPath ?? (insideRoot ? normalizedPath.slice(rootPrefix.length) : normalizedPath)).replaceAll('\\', '/')
  const segments = relativePath ? relativePath.split('/').filter(Boolean) : []
  const projectSegment = repoName && relativePath && !relativePath.startsWith('/') && !/^[A-Za-z]:/.test(relativePath) ? repoName : null
  const breadcrumbSegments = projectSegment ? [projectSegment, ...segments] : segments
  const absolutePath = resolveAbsoluteOpenPath(path, workDir ?? undefined)
  const fileOpen = useWorkspaceFileOpenTargets(!phone && path ? absolutePath : null)
  // Every state below that cannot show the file offers the way out that always
  // works. It needs a real absolute path: until the workdir is known a relative
  // one would have the OS open nothing.
  const canOpenInSystem = !phone && !!path && isRootedLocalPath(absolutePath)
  const media = phone ? undefined : workspaceMediaKind(path)
  const truncated = useMemo(() => {
    if (entry?.state !== 'ok' || media) return false
    if (entry.truncated !== undefined) return entry.truncated
    // Older phone responses report the original file size in bytes without a truncation flag.
    return phone && entry.previewType === 'text' && typeof entry.size === 'number' &&
      typeof entry.content === 'string' && new TextEncoder().encode(entry.content).byteLength < entry.size
  }, [entry, media, phone])
  const phoneImage = phone && entry?.previewType === 'image'
  const matchesPhonePath = phone && watchPath?.normalize() === path.normalize()
  const mismatchedPath = phone && (phoneImage || entry?.watchPath !== undefined) && !matchesPhonePath
  const imageDataUrl = useMemo(() => {
    if (!phone) return entry?.dataUrl
    if (!matchesPhonePath || entry?.previewType !== 'image' || entry.truncated) return undefined
    const { dataUrl } = entry
    return typeof dataUrl === 'string' && dataUrl.startsWith('data:') && isSafeMarkdownImageSource(dataUrl)
      ? dataUrl : undefined
  }, [entry, matchesPhonePath, phone])
  // The store retains the last readable payload during refreshes and after failures.
  // Attach only text returned by this view's own successful read.
  const phoneText = phoneActions && matchesPhonePath && entry?.state === 'ok' && entry.previewType === 'text' &&
    entry === loadedPhoneFile && !entry.refreshError && typeof entry.content === 'string' ? entry.content : undefined
  const renderPhoneSelection = phoneText && !truncated
    ? (onComment?: CommentLines) => (
        <PhoneSelectionAction preview={fileContentRef} value={phoneText} onAdd={addSelectionToChat} onComment={onComment} />
      )
    : undefined
  const systemAction = canOpenInSystem ? <OpenInSystemButton absolutePath={absolutePath} /> : undefined

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {!phone && <div
        data-testid="workspace-file-header"
        className="flex h-10 shrink-0 items-center gap-1 border-b border-[var(--color-border)] pl-3 pr-2"
      >
        <nav
          aria-label={t('workspace.files.breadcrumb')}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-[12px] text-[var(--color-text-tertiary)]"
        >
          {breadcrumbSegments.length === 0 ? (
            <span className="truncate">/</span>
          ) : (
            breadcrumbSegments.map((segment, index) => (
              <span key={`${segment}-${index}`} className="flex min-w-0 items-center gap-0.5">
                {index > 0 ? (
                  <ChevronRight size={12} strokeWidth={2} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)] opacity-70" />
                ) : null}
                <span
                  className={`truncate ${index === breadcrumbSegments.length - 1 ? 'font-medium text-[var(--color-text-primary)]' : ''}`}
                >
                  {segment}
                </span>
              </span>
            ))
          )}
        </nav>
        {previewVisible ? <IconButton
          ref={treeToggleRef}
          icon={treeOpen
            ? <FolderOpen size={14} strokeWidth={1.75} />
            : <FolderClosed size={14} strokeWidth={1.75} />}
          label={t('workspace.files.toggleTree')}
          size="sm"
          tone="muted"
          pressed={treeOpen}
          data-testid="workspace-file-tree-toggle"
          onClick={() => setTreeOpen((open) => !open)}
        /> : null}
        {path ? (
          <>
            <IconButton
              icon={previewVisible ? <PanelLeftClose size={14} strokeWidth={1.75} /> : <PanelLeftOpen size={14} strokeWidth={1.75} />}
              label={t(previewVisible ? 'workspace.files.hidePreview' : 'workspace.files.showPreview')}
              size="sm"
              tone="muted"
              pressed={previewVisible}
              onClick={() => {
                setHiddenPreviewTab(previewVisible ? tab : null)
                if (previewVisible) setTreeOpen(true)
              }}
            />
            <span className="relative ml-1 flex h-7 shrink-0 items-stretch rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)]">
              <button
                type="button"
                data-testid="workspace-file-open-primary"
                disabled={!fileOpen.primaryTarget}
                aria-label={fileOpen.primaryTarget ? t('openWith.openInTarget', { target: fileOpen.primaryTarget.label }) : t('workspace.files.openWith')}
                onClick={() => { if (fileOpen.primaryTarget) fileOpen.openTarget(fileOpen.primaryTarget) }}
                className="flex min-w-0 items-center gap-1.5 rounded-l-[var(--radius-md)] pl-2 pr-2.5 text-[12px] text-[var(--color-text-primary)] transition-colors hover:bg-[var(--color-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] disabled:opacity-50"
              >
                <span aria-hidden="true" className="flex">{fileOpen.primaryTarget ? <TargetIcon target={fileOpen.primaryTarget} size={14} /> : <ExternalLink size={14} strokeWidth={1.75} />}</span>
                {t('workspace.files.openWith')}
              </button>
              <button
                ref={openWithTriggerRef}
                type="button"
                data-testid="workspace-file-open-with"
                aria-haspopup="menu"
                aria-expanded={openWithOpen}
                aria-controls={openWithOpen ? openWithMenuId : undefined}
                onClick={() => setOpenWithOpen((open) => !open)}
                aria-label={t('workspace.files.openWith')}
                className="flex w-6 items-center justify-center rounded-r-[var(--radius-md)] border-l border-[var(--color-border)] text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
              >
                <ChevronDown size={12} strokeWidth={2} aria-hidden="true" />
              </button>
              {openWithOpen ? (
                <div
                  ref={openWithRef}
                  id={openWithMenuId}
                  role="menu"
                  aria-label={t('workspace.files.openWith')}
                  onKeyDown={handleOpenWithKeyDown}
                  className="absolute right-0 top-[30px] z-[var(--z-dropdown)] max-h-[65vh] w-[220px] max-w-[calc(100vw-24px)] overflow-y-auto rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-1 shadow-[var(--shadow-dropdown)]"
                >
                  <WorkspaceFileOpenWith
                    absolutePath={absolutePath}
                    sessionId={sessionId}
                    workspacePath={path}
                    targets={fileOpen.targets}
                    loading={fileOpen.loading}
                    error={fileOpen.error}
                    onRefresh={() => { void loadFile(sessionId, path, { force: true }) }}
                    onAfterSelect={closeOpenWith}
                  />
                </div>
              ) : null}
            </span>
          </>
        ) : null}
      </div>}

      <div data-testid="workspace-file-body" className="relative flex min-h-0 min-w-0 flex-1">
        {path ? <div key={viewKey} ref={fileContentRef} data-testid="workspace-file-preview" hidden={!previewVisible} className={`${previewVisible ? 'flex' : 'hidden'} min-h-0 min-w-0 flex-1 flex-col`} onScrollCapture={(event) => {
          const surface = event.target
          if (!(surface instanceof HTMLElement) || !surface.hasAttribute('data-workspace-scroll-surface')) return
          setConsumedReveal(revealKey)
          useWorkspaceContentStore.getState().setFileView(sessionId, path, {
            scrollTop: surface.scrollTop,
            scrollLeft: surface.scrollLeft,
            revealNonce: tab.reveal?.nonce,
          })
        }}>
          {truncated && !phoneImage && typeof entry?.content === 'string' && !mismatchedPath && (!phoneActions || phoneText !== undefined) ? (
            <TruncatedPreviewNotice text={entry.content} phone={phone} />
          ) : truncated ? (
            <PanelMessage compact message={t('market.file.truncated')} />
          ) : null}
          {!entry || entry.state === 'loading' ? (
            <PanelMessage busy message={t('workspace.previewState.loading')} />
          ) : entry.state === 'missing' ? (
            <PanelMessage icon={SearchX} message={t('workspace.previewState.missing')} />
          ) : entry.state === 'error' ? (
            <PanelMessage icon={CircleAlert} tone="error" message={entry.error || t('workspace.loadError')} action={systemAction} />
          ) : media ? (
            previewVisible && (
              <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
                <div className={media === 'audio' ? 'w-full max-w-lg' : 'w-full'}>
                  <MediaPlayer
                    src={workspaceMediaUrl(sessionId, relativePath, entry.version,
                      'mediaToken' in entry && typeof entry.mediaToken === 'string' ? entry.mediaToken : undefined)}
                    kind={media}
                    size={entry.size}
                    label={basenameOf(path)}
                    systemAction={systemAction}
                    onRetry={() => { void loadFile(sessionId, path, { force: true }) }}
                  />
                </div>
              </div>
            )
          ) : entry.state === 'too_large' ? (
            <PanelMessage icon={Database} message={t('workspace.previewState.tooLarge')} action={systemAction} />
          ) : entry.state === 'binary' ? (
            <PanelMessage icon={Binary} message={t('workspace.previewState.binary')} action={systemAction} />
          ) : mismatchedPath ? (
            <PanelMessage tone="error" message={t('workspace.loadError')} />
          ) : entry.previewType === 'image' ? (
            <ImagePreview
              sessionId={sessionId}
              dataUrl={imageDataUrl}
              path={path}
              absolutePath={canOpenInSystem ? absolutePath : undefined}
              error={entry.error}
              initialView={savedView}
            />
          ) : phone && ((entry.previewType && entry.previewType !== 'text') || typeof entry.content !== 'string') ? (
            <PanelMessage message={t('workspace.document.unsupported')} />
          ) : isDocumentPreviewType(entry.previewType) ? (
            <DocumentSurface
              sessionId={sessionId}
              path={path}
              absolutePath={absolutePath}
              previewType={entry.previewType}
              version={entry.version}
              initialView={savedView}
              source={{
                reveal: tab.reveal,
                revealScroll,
                onAddLineComment: addLineComment,
                onAddSelection: addSelectionToChat,
              }}
            />
          ) : isMarkdown(path) && !tab.reveal?.sourceText ? (
            <>
              <MarkdownSurface
                value={entry.content ?? ''}
                path={path}
                sessionId={sessionId}
                workDir={workDir}
                onAddSelection={phone ? undefined : addSelectionToChat}
              />
              {renderPhoneSelection?.()}
            </>
          ) : (
            <CodeSurface
              value={entry.content ?? ''}
              language={entry.language ?? 'text'}
              reveal={tab.reveal}
              revealScroll={revealScroll}
              onAddLineComment={allowLineComments && (!phone || renderPhoneSelection) ? addLineComment : undefined}
              renderPhoneSelection={renderPhoneSelection}
              onAddSelection={phone ? undefined : addSelectionToChat}
            />
          )}
          {entry?.refreshError ? (
            <FileRefreshStatus reason={entry.refreshError} />
          ) : null}
        </div> : null}

      {!phone && <WorkspaceTreeSidebar open={!previewVisible || treeOpen} onOpenChange={setTreeOpen} fullWidth={!previewVisible}>
          <WorkspaceFileTreePane
            sessionId={sessionId}
            selectedPath={path || null}
            autoFocus={!path}
            onOpen={(nextPath) => {
              setHiddenPreviewTab(null)
              // A pick from the tree is a permanent tab of its own. Only the
              // empty Files launcher this tree is hosted in gets replaced —
              // everything else adds, so ten picks mean ten tabs.
              workspaceOpen.file(sessionId, nextPath, { replaceBlankPlaceholder: true })
            }}
          />
      </WorkspaceTreeSidebar>}
      </div>
    </div>
  )
}
