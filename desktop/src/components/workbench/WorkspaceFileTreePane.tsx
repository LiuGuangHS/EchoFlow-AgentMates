import { WorkspaceMenuItem } from '@/components/workbench/WorkspaceMenuItem'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Ellipsis, MessageCirclePlus } from 'lucide-react'
import { subscribeConnection } from '@/api/connectionLifetime'
import { IconButton } from '@/components/ui/IconButton'
import { SearchField } from '@/components/ui/SearchField'
import { Button } from '@/components/ui/Button'
import { WorkspaceFileIcon } from '@/components/workbench/WorkspaceFileIcon'
import { sessionsApi, type WorkspaceSearchResult } from '@/api/sessions'
import { EmptyState } from '@/components/ui/EmptyState'
import { LoadingState } from '@/components/ui/LoadingState'
import { useTranslation } from '../../i18n'
import { EMPTY_WORKSPACE_TREE_VIEW, useWorkspaceContentStore } from '../../stores/workspaceContentStore'
import { basenameOf } from '../../lib/workspace/types'
import { useRovingTree } from './treeKeyboard'
import { useWorkspaceChatContextStore, type WorkspaceChatReference } from '@/stores/workspaceChatContextStore'
import { useTabStore } from '@/stores/tabStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { isImeComposing } from '@/lib/ime'
import { isTouchH5Document } from '@/lib/touchH5'
import { useDismissable } from '@/hooks/useDismissable'
import { useAnchoredPosition, type AnchoredRect } from '@/hooks/useAnchoredPosition'
import { WorkspaceFileOpenWith } from '@/components/workspace/WorkspaceFileOpenWith'
import { resolveAbsoluteOpenPath } from '@/lib/systemFileOpen'
import { isPhoneWorkspaceFile } from '../../../../src/shared/phoneWorkspace'
import { useMenuKeyboard } from '@/components/workbench/menuKeyboard'

export type WorkspaceFileTreePaneProps = {
  sessionId: string
  /** Highlighted row; the path of whatever the content area is showing. */
  selectedPath: string | null
  /** Every activation opens its own tab; repeat opens of one path dedup in the store. */
  onOpen: (path: string) => void
  autoFocus?: boolean
  phone?: boolean
  readErrorAction?: ReactNode
  allowDirectoryReferences?: boolean
  onAddToChat?: (reference: Omit<WorkspaceChatReference, 'id'>) => void
}

type TreeRow = {
  path: string
  name: string
  depth: number
  isDirectory: boolean
  expanded: boolean
}

type FileMenu = {
  id: number
  sessionId: string
  triggerRef: { current: HTMLElement | null }
  row: TreeRow
  anchor: AnchoredRect
}

type ContentState = ReturnType<typeof useWorkspaceContentStore.getState>

// The CLI parses a directory as a quoted @mention. Fragments, nested mentions
// and trimmed names can resolve to a different entry than the tapped row.
function isLiteralDirectoryMention(path: string) {
  return path === path.trim() && !/["#]|\s@/.test(path) && !path.endsWith(' (agent)')
}

function lostMenuTarget({ sessionId, row }: FileMenu, state: ContentState, previous: ContentState) {
  const root = previous.statusBySession[sessionId]?.workDir
  const status = state.statusBySession[sessionId]
  // The first status response supplies a missing root. A known root can never
  // be substituted under the relative path of a menu that is already open.
  if (status?.state === 'missing_workdir' || (root && root !== status?.workDir)) return true
  const view = state.treeViewBySession[sessionId] ?? EMPTY_WORKSPACE_TREE_VIEW
  const before = previous.treeViewBySession[sessionId] ?? EMPTY_WORKSPACE_TREE_VIEW
  if ((before.open && !view.open) || before.filter.trim() !== view.filter.trim()) return true
  if (state.treeByKey === previous.treeByKey &&
      state.expandedBySession[sessionId] === previous.expandedBySession[sessionId]) return false

  // Check only the target's branch. Search can list a file whose parent has
  // never been loaded, so a missing cache entry alone is not a removal.
  let path = row.path
  while (path) {
    const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')))
    if (parent && !view.filter.trim() && !state.isExpanded(sessionId, parent)) return true
    const key = `${sessionId}::${parent}`
    const listing = state.treeByKey[key]
    if (listing !== previous.treeByKey[key]) {
      if (listing?.state !== 'ok' || !Array.isArray(listing.entries)) return true
      const entry = listing.entries.find(candidate => candidate?.path === path)
      if (!entry) return true
      const isTarget = path === row.path
      if (entry.isDirectory !== (isTarget ? row.isDirectory : true)) return true
      if (isTarget && entry.name !== row.name) return true
    }
    path = parent
  }
  return false
}

/**
 * The tree lives beside the content, not instead of it.
 *
 * That is the whole point of the layout change: the previous panel hid its
 * navigation the moment a file opened, so browsing a repository meant the
 * structure kept appearing and disappearing. Here it stays put and the content
 * changes underneath the selection.
 */
export function WorkspaceFileTreePane({
  sessionId,
  selectedPath,
  onOpen,
  autoFocus = false,
  phone = false,
  readErrorAction,
  allowDirectoryReferences = false,
  onAddToChat,
}: WorkspaceFileTreePaneProps) {
  const t = useTranslation()
  const touch = !phone && isTouchH5Document()
  const [contextMenu, setContextMenu] = useState<FileMenu | null>(null)
  const currentMenu = useRef<FileMenu | null>(null)
  const menu = !phone && contextMenu?.sessionId === sessionId ? contextMenu : null
  const menuRef = useRef<HTMLDivElement>(null)
  const nextMenuId = useRef(0)
  const openMenu = (row: TreeRow, trigger: HTMLElement, point?: { x: number; y: number }) => {
    if (useWorkspaceContentStore.getState().statusBySession[sessionId]?.state === 'missing_workdir') return
    const next = {
      id: ++nextMenuId.current, sessionId, row, triggerRef: { current: trigger },
      anchor: point
        ? { top: point.y, bottom: point.y, left: point.x, right: point.x }
        : trigger.getBoundingClientRect(),
    }
    if (currentMenu.current) currentMenu.current.triggerRef.current = null
    currentMenu.current = next
    setContextMenu(next)
  }
  const closeMenu = useCallback(() => {
    currentMenu.current = null
    setContextMenu(null)
  }, [])
  const invalidateMenu = useCallback(() => {
    if (!currentMenu.current) return
    currentMenu.current.triggerRef.current = null
    closeMenu()
  }, [closeMenu])

  // A change can arrive before the first menu render or switch A → B → A
  // within one render. Revoke the invocation synchronously in either case.
  useLayoutEffect(() => {
    const unsubscribeContent = useWorkspaceContentStore.subscribe((state, previous) => {
      const target = currentMenu.current
      if (target && lostMenuTarget(target, state, previous)) invalidateMenu()
    })
    const unsubscribeTabs = useTabStore.subscribe((state, previous) => {
      if (state.activeTabId !== previous.activeTabId) invalidateMenu()
    })
    const unsubscribeWorkspace = useWorkspaceStore.subscribe((state, previous) => {
      if (!currentMenu.current) return
      const next = state.bySession[sessionId]
      const before = previous.bySession[sessionId]
      if (next?.activeSideTabId !== before?.activeSideTabId ||
          (next?.layout === 'hidden' && before?.layout !== 'hidden')) invalidateMenu()
    })
    const unsubscribeHost = subscribeConnection(invalidateMenu)
    return () => {
      unsubscribeContent()
      unsubscribeTabs()
      unsubscribeWorkspace()
      unsubscribeHost()
    }
  }, [invalidateMenu, sessionId])

  useDismissable({ open: menu !== null, refs: [menuRef], onDismiss: closeMenu })
  // Both the initial root and the list of native applications can arrive
  // after opening. Remeasure the popup without remounting its focused items.
  const [measuredMenu, setMeasuredMenu] = useState<{ current: HTMLDivElement } | null>(null)
  useLayoutEffect(() => {
    const popup = menuRef.current
    if (!popup || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setMeasuredMenu({ current: popup }))
    observer.observe(popup)
    return () => {
      observer.disconnect()
      setMeasuredMenu(null)
    }
  }, [menu])
  const menuPosition = useAnchoredPosition({
    open: menu !== null,
    anchorRect: menu?.anchor ?? { top: 0, bottom: 0, left: 0, right: 0 },
    floatingRef: measuredMenu ?? menuRef,
    offset: 0,
  })
  const handleMenuKeyDown = useMenuKeyboard({
    open: menu !== null && menuPosition.ready,
    menuRef,
    triggerRef: menu?.triggerRef,
    onClose: closeMenu,
  })
  const workDir = useWorkspaceContentStore((state) => state.statusBySession[sessionId]?.workDir)
  const loadStatus = useWorkspaceContentStore((state) => state.loadStatus)
  useEffect(() => {
    if (menu && !workDir) void loadStatus(sessionId)
  }, [menu, workDir, loadStatus, sessionId])
  const treeView = useWorkspaceContentStore((state) => state.treeViewBySession[sessionId] ?? EMPTY_WORKSPACE_TREE_VIEW)
  const setTreeView = useWorkspaceContentStore((state) => state.setTreeView)
  const { filter } = treeView
  const setFilter = (filter: string) => setTreeView(sessionId, { filter, scrollTop: 0 })
  const [search, setSearch] = useState<(WorkspaceSearchResult & { sessionId: string; revision: number }) | null>(null)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  // Files always navigates the project; changed-file navigation belongs to Review.
  // Ignore the old in-memory mode so a previously selected mode cannot hide files.
  const watchPath = useWorkspaceContentStore((state) => selectedPath ? state.filesByKey[`${sessionId}::${selectedPath}`]?.watchPath : undefined)
  const candidatePath = watchPath ?? selectedPath
  // Absolute chat targets acquire their root-relative identity from the server.
  // Never turn an unvalidated absolute path into ancestors outside the workspace.
  const selectedTreePath = candidatePath && !/^(?:[\\/]|[a-zA-Z]:)/.test(candidatePath)
    ? candidatePath.replaceAll('\\', '/') : null
  const revealedPath = useRef<string | null>(null)
  // Search results may include a watched file parent with no cached listing,
  // so refresh from the accepted watch event rather than tree object identity.
  const watchRevision = useWorkspaceContentStore(state => state.watchRevisionBySession[sessionId] ?? 0)

  useEffect(() => {
    if (autoFocus && treeView.open) inputRef.current?.focus()
    const focusSearch = (event: Event) => {
      if ((event as CustomEvent<{ sessionId: string }>).detail.sessionId !== sessionId) return
      inputRef.current?.focus()
      inputRef.current?.select()
    }
    window.addEventListener('workspace-quick-open', focusSearch)
    return () => window.removeEventListener('workspace-quick-open', focusSearch)
  }, [autoFocus, sessionId, setTreeView, treeView.open])

  useEffect(() => {
    const query = filter.trim()
    setSearch(previous => previous?.sessionId === sessionId && previous.query === query ? previous : null)
    setSearchError(null)
    setSearching(!!query)
    if (!query) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void sessionsApi.searchWorkspace(sessionId, query, controller.signal).then((result) => {
        if (controller.signal.aborted) return
        if (phone && (result?.state !== 'ok' || result.query !== query || !Array.isArray(result.entries))) {
          setSearch(null)
          setSearchError(t('workspace.loadError'))
        } else {
          setSearch({ ...result, sessionId, revision: watchRevision })
        }
        setSearching(false)
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return
        setSearch(null)
        setSearchError(error instanceof Error ? error.message : String(error))
        setSearching(false)
      })
    }, 120)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [filter, phone, sessionId, t, watchRevision])
  const loadTree = useWorkspaceContentStore((state) => state.loadTree)
  const toggleDirectory = useWorkspaceContentStore((state) => state.toggleDirectory)
  const treeByKey = useWorkspaceContentStore((state) => state.treeByKey)
  const treeLoadingByKey = useWorkspaceContentStore((state) => state.treeLoadingByKey)
  const expandedBySession = useWorkspaceContentStore((state) => state.expandedBySession)
  const rootLoading = useWorkspaceContentStore((state) => state.treeLoadingByKey[`${sessionId}::`])

  useEffect(() => {
    if (!phone) {
      void loadTree(sessionId, '')
      return
    }
    // The phone has no file watcher. Revalidate visible directories on entry
    // and on a manual refresh after importing through the native picker.
    const controller = new AbortController()
    const options = { force: true, signal: controller.signal }
    void loadTree(sessionId, '', options)
    const expanded = new Set(useWorkspaceContentStore.getState().expandedBySession[sessionId])
    for (const path of expanded) {
      if (!isPhoneWorkspaceFile(sessionId, path)) continue
      const visible = path.split('/').every((_, index, parts) => index === 0 || expanded.has(parts.slice(0, index).join('/')))
      if (visible) void loadTree(sessionId, path, options)
    }
    return () => controller.abort()
  }, [loadTree, phone, sessionId])

  useEffect(() => {
    if (!selectedTreePath || filter.trim()) return
    const segments = selectedTreePath.split('/').filter(Boolean)
    for (let depth = 1; depth < segments.length; depth += 1) {
      const path = segments.slice(0, depth).join('/')
      const store = useWorkspaceContentStore.getState()
      if (!store.isExpanded(sessionId, path)) void toggleDirectory(sessionId, path)
      else void loadTree(sessionId, path)
    }
    // Follow a new active file, not every tree update: collapsing its parent or
    // scrolling elsewhere must remain under the user's control.
  }, [filter, loadTree, selectedTreePath, sessionId, toggleDirectory])

  const expanded = useMemo(
    () => new Set(expandedBySession[sessionId] ?? []),
    [expandedBySession, sessionId],
  )

  const treeFailures = useMemo(() => filter.trim() ? [] : ['', ...expanded].flatMap((path) => {
    if (phone && path && !isPhoneWorkspaceFile(sessionId, path)) return []
    const key = `${sessionId}::${path}`
    // A completed 204 stores undefined. An unrequested directory has no key.
    if (!Object.prototype.hasOwnProperty.call(treeByKey, key)) return []
    const entry = treeByKey[key]
    if (entry?.state === 'ok' && Array.isArray(entry.entries)) return []
    return [{ path, state: entry?.state, error: entry?.error }]
  }), [expanded, filter, phone, sessionId, treeByKey])

  const rows = useMemo(() => {
    const query = filter.trim().toLowerCase()
    const out: TreeRow[] = []
    // Search is bounded by the server and does not walk every directory in the
    // renderer. Build ancestor rows from returned paths so unopened parents
    // cannot hide matching descendants.
    const matches = search?.sessionId === sessionId && search.query === filter.trim() ? search.entries : null
    if (matches) {
      const byPath = new Map<string, TreeRow>()
      for (const file of matches) {
        if (phone && !isPhoneWorkspaceFile(sessionId, file?.path)) continue
        const parts = file.path.split('/').filter(Boolean)
        const prefix = file.path.startsWith('/') ? '/' : ''
        parts.forEach((name, depth) => {
          const path = prefix + parts.slice(0, depth + 1).join('/')
          const isDirectory = depth < parts.length - 1
          byPath.set(path, { path, name, depth, isDirectory, expanded: isDirectory })
        })
      }
      // Search hits are ranked by relevance and can interleave directories.
      // Group each parent's children before flattening or a later src/c.ts
      // would appear below test/b.ts and ArrowLeft would focus the wrong root.
      const children = new Map<string, TreeRow[]>()
      for (const row of byPath.values()) {
        const separator = row.path.lastIndexOf('/')
        const parent = separator <= 0 ? '' : row.path.slice(0, separator)
        const siblings = children.get(parent) ?? []
        siblings.push(row)
        children.set(parent, siblings)
      }
      const ordered: TreeRow[] = []
      const append = (parent: string) => {
        for (const row of children.get(parent) ?? []) {
          ordered.push(row)
          if (row.isDirectory) append(row.path)
        }
      }
      append('')
      return ordered
    }

    const walk = (path: string, depth: number) => {
      const node = treeByKey[`${sessionId}::${path}`]
      if (node?.state !== 'ok' || !Array.isArray(node.entries)) return
      for (const entry of node.entries) {
        if (phone && !isPhoneWorkspaceFile(sessionId, entry?.path)) continue
        const matches = !query || entry.path.toLowerCase().includes(query)
        // A filter must not make a directory's matching children unreachable,
        // so a directory survives when anything under it survives. That is why
        // the recursion happens before the row is dropped.
        const childStart = out.length
        if (entry.isDirectory && (expanded.has(entry.path) || query)) {
          walk(entry.path, depth + 1)
        }
        const hasVisibleChildren = out.length > childStart
        if (!matches && !hasVisibleChildren) {
          out.length = childStart
          continue
        }
        out.splice(childStart, 0, {
          path: entry.path,
          name: entry.name,
          depth,
          isDirectory: entry.isDirectory,
          expanded: entry.isDirectory && (expanded.has(entry.path) || (!!query && hasVisibleChildren)),
        })
      }
    }

    walk('', 0)
    return out
  }, [expanded, filter, phone, search, sessionId, treeByKey])

  useLayoutEffect(() => {
    if (contextMenu && (!menu || !rows.some(row =>
      row.path === menu.row.path && row.isDirectory === menu.row.isDirectory && row.name === menu.row.name,
    ))) invalidateMenu()
  }, [contextMenu, invalidateMenu, menu, rows])

  // Keep focus across unrelated watch events. Only the confirmed result can
  // act, including for clicks delivered before the next render.
  const searchRevision = search?.sessionId === sessionId && search.query === filter.trim() ? search.revision : undefined
  const isSearchRefreshing = () => searchRevision !== undefined &&
    searchRevision !== (useWorkspaceContentStore.getState().watchRevisionBySession[sessionId] ?? 0)

  useLayoutEffect(() => {
    revealedPath.current = null
  }, [filter, selectedTreePath, sessionId])

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = treeView.scrollTop
  }, [rows, sessionId, treeView.scrollTop])

  useLayoutEffect(() => {
    if (!selectedTreePath || !treeView.open || filter.trim()) return
    const identity = `${sessionId}::${selectedTreePath}`
    if (revealedPath.current === identity) return
    const row = scrollRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!row) return
    row.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    revealedPath.current = identity
  }, [filter, rows, selectedTreePath, sessionId, treeView.open])

  const handleActivate = (row: TreeRow) => {
    if (isSearchRefreshing()) return
    if (row.isDirectory) {
      void toggleDirectory(sessionId, row.path)
      return
    }
    onOpen(row.path)
  }

  const addRowToChat = (row: TreeRow) => {
    if (isSearchRefreshing()) return
    const reference = {
      kind: 'file' as const, path: row.path, name: row.name || basenameOf(row.path), isDirectory: row.isDirectory,
    }
    if (onAddToChat) onAddToChat(reference)
    else useWorkspaceChatContextStore.getState().addReference(sessionId, reference)
  }

  const { activePath, handleKeyDown, registerRow, setFocusedPath } = useRovingTree(rows, {
    selectedPath: selectedTreePath,
    onActivate: handleActivate,
    onToggleDirectory: (row) => { void toggleDirectory(sessionId, row.path) },
  })

  useEffect(() => {
    // Give the new active file the tab stop without moving DOM focus away from
    // the surface (or search field) that opened it.
    setFocusedPath(null)
  }, [selectedTreePath, sessionId, setFocusedPath])

  return (
    <div
      data-testid="workspace-file-tree"
      onKeyDownCapture={event => {
        if (!event.defaultPrevented && !isImeComposing(event.nativeEvent)) return
        if (event.target instanceof HTMLButtonElement && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
        event.stopPropagation()
      }}
      className="flex h-full min-h-0 w-full flex-col border-l border-[var(--color-border)] bg-[var(--color-surface)]"
    >
      <div className="shrink-0 px-2 pb-2 pt-2.5">
        <SearchField
          ref={inputRef}
          data-workspace-autofocus={autoFocus && treeView.open ? '' : undefined}
          onKeyDown={(event) => {
            if (!event.defaultPrevented && event.key === 'ArrowDown') {
              event.preventDefault()
              scrollRef.current?.querySelector<HTMLElement>('[role="treeitem"]')?.focus()
            }
          }}
          value={filter}
          onChange={setFilter}
          size={phone ? 'xl' : 'sm'}
          label={t('workspace.files.filter')}
          placeholder={t('workspace.files.filter')}
          clearLabel={t('workspace.clearFilter')}
          data-testid="workspace-file-tree-filter"
        />
      </div>

      {searchError ? <p role="alert" className="px-3 pb-1 text-xs text-[var(--color-error)]">{searchError}</p> : null}
      {searching ? <p role="status" className="px-3 pb-1 text-xs text-[var(--color-text-tertiary)]">{t('workspace.searching')}</p> : null}
      {search?.truncated ? <p role="status" className="px-3 pb-1 text-xs text-[var(--color-text-tertiary)]">{t('workspace.searchResultsTruncated', { count: search.entries.length })}</p> : null}
      {treeFailures.length > 0 ? (
        <div className="max-h-[40%] shrink-0 overflow-y-auto px-2 py-1">
          {treeFailures.map((failure) => {
            const name = failure.path || t('workspace.files.projectRoot')
            return (
              <div key={failure.path} role="alert" className="py-1 text-xs text-[var(--color-error)]">
                <p className="break-words">{t(failure.state === 'missing' ? 'workspace.files.directoryMissing' : 'workspace.files.directoryError', { path: name })}</p>
                {failure.error ? <p className="break-words text-[var(--color-text-secondary)]">{failure.error}</p> : null}
                <Button variant="ghost" size="xs" className={phone ? 'min-h-11 min-w-11' : undefined} aria-label={`${t('common.retry')}: ${name}`} loading={treeLoadingByKey[`${sessionId}::${failure.path}`]} onClick={() => { void loadTree(sessionId, failure.path, { force: true }) }}>
                  {t('common.retry')}
                </Button>
              </div>
            )
          })}
        </div>
      ) : null}
      {readErrorAction && (searchError || treeFailures.length > 0) && (
        <div className="shrink-0 px-2 pb-1">{readErrorAction}</div>
      )}
      <div ref={scrollRef} onScroll={(event) => setTreeView(sessionId, { scrollTop: event.currentTarget.scrollTop })} className="min-h-0 flex-1 overflow-auto px-2 pb-2" role="tree" aria-label={t('workspace.files.tree')}>
        {rootLoading && rows.length === 0 ? (
          <LoadingState size="sm" labelHidden label={t('common.loading')} />
        ) : rows.length === 0 && (treeFailures.length > 0 || searchError) ? null : rows.length === 0 ? (
          <EmptyState variant="inline" title={t('workspace.files.empty')} />
        ) : (
          rows.map((row) => {
            const isSelected = !row.isDirectory && row.path === selectedTreePath
            return (
              <div
                key={row.path}
                ref={registerRow(row.path)}
                role="treeitem"
                aria-label={phone || touch ? row.name || basenameOf(row.path) : undefined}
                aria-keyshortcuts={phone ? undefined : 'Shift+F10 ContextMenu'}
                aria-haspopup={phone ? undefined : 'menu'}
                // Exactly one row is tabbable; the arrow keys move the tab stop.
                tabIndex={row.path === activePath ? 0 : -1}
                aria-selected={isSelected}
                aria-expanded={row.isDirectory ? row.expanded : undefined}
                // Depth is conveyed by padding for sighted users; without this
                // it reaches assistive tech as a flat list.
                aria-level={row.depth + 1}
                data-testid={`workspace-tree-row-${row.path}`}
                onClick={() => {
                  setFocusedPath(row.path)
                  handleActivate(row)
                }}
                onFocus={() => setFocusedPath(row.path)}
                onContextMenu={(event) => {
                  event.preventDefault()
                  if (phone) return
                  openMenu(row, event.currentTarget, { x: event.clientX, y: event.clientY })
                }}
                onKeyDown={(event) => {
                  if (event.defaultPrevented || event.target !== event.currentTarget) return
                  if (!phone && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
                    event.preventDefault()
                    openMenu(row, event.currentTarget)
                    return
                  }
                  handleKeyDown(event, row)
                }}
                style={{ paddingLeft: 6 + row.depth * 16 }}
                className={[
                  'relative flex cursor-default items-center gap-1.5 rounded-[var(--radius-sm)] text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]',
                  phone || touch ? 'h-11' : 'h-7',
                  !touch && 'pr-2',
                  isSelected
                    ? 'bg-[var(--color-surface-selected)] font-medium text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-hover)]',
                ].join(' ')}
              >
                {Array.from({ length: row.depth }, (_, depth) => (
                  <span key={depth} aria-hidden="true" data-workspace-tree-guide className="pointer-events-none absolute inset-y-0 border-l border-[var(--color-border)]" style={{ left: 13 + depth * 16 }} />
                ))}
                <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[var(--color-text-tertiary)]">
                  {row.isDirectory
                    ? row.expanded
                      ? <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                      : <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
                    : <WorkspaceFileIcon path={row.path} />}
                </span>
                <span className="min-w-0 flex-1 truncate" title={row.path}>
                  {row.name || basenameOf(row.path)}
                </span>
                {phone && onAddToChat && (!row.isDirectory || (allowDirectoryReferences && isLiteralDirectoryMention(row.path))) && (
                  <IconButton
                    size="2xl"
                    icon={<MessageCirclePlus size={18} aria-hidden="true" />}
                    label={t('workspace.addSelectionToChat') + ': ' + row.path}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
                    }}
                    onClick={event => {
                      event.stopPropagation()
                      addRowToChat(row)
                    }}
                  />
                )}
                {touch && (
                  <IconButton
                    icon={<Ellipsis size={16} strokeWidth={1.75} />}
                    label={`${t('tasks.moreActions')} · ${row.path}`}
                    size="2xl"
                    tone="muted"
                    tabIndex={-1}
                    aria-haspopup="menu"
                    aria-expanded={menu?.row.path === row.path}
                    onClick={event => {
                      event.stopPropagation()
                      openMenu(row, event.currentTarget)
                    }}
                  />
                )}
              </div>
            )
          })
        )}
      </div>
      {menu ? (
        <div
          key={menu.id}
          ref={menuRef}
          role="menu"
          aria-label={`${t('tasks.moreActions')} · ${menu.row.path}`}
          aria-busy={searchRevision !== undefined && searchRevision !== watchRevision}
          onClickCapture={event => {
            // Native button activation (including Enter/Space) must be stopped
            // before OpenWith starts a read, a clipboard write or a shell call.
            if (currentMenu.current === menu && !isSearchRefreshing()) return
            event.preventDefault()
            event.stopPropagation()
          }}
          onKeyDown={event => {
            if (event.key === 'Escape') event.stopPropagation()
            if (!event.defaultPrevented) handleMenuKeyDown(event)
          }}
          style={menuPosition.style}
          className="fixed z-[var(--z-dropdown)] max-h-[calc(100vh-16px)] w-max min-w-[160px] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-1 shadow-[var(--shadow-dropdown)] [[data-touch-h5]_&>button]:min-h-11"
        >
          <WorkspaceMenuItem
            label={t('workspace.addSelectionToChat')}
            onSelect={() => {
              addRowToChat(menu.row)
              closeMenu()
            }}
          />
          {workDir ? (
            <WorkspaceFileOpenWith
              absolutePath={resolveAbsoluteOpenPath(menu.row.path, workDir)}
              sessionId={sessionId}
              workspacePath={menu.row.path}
              isDirectory={menu.row.isDirectory}
              onPreview={() => onOpen(menu.row.path)}
              onAfterSelect={closeMenu}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
