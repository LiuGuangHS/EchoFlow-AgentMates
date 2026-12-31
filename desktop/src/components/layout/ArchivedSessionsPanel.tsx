import { LoadingState } from '@/components/ui/LoadingState'
import { Button } from '@/components/ui/Button'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, Folder, RotateCcw } from 'lucide-react'
import { ApiError } from '@/api/client'
import { connectionSignal } from '@/api/connectionLifetime'
import { sessionsApi } from '@/api/sessions'
import { EmptyState } from '@/components/ui/EmptyState'
import { IconButton } from '@/components/ui/IconButton'
import { useMenuKeyboard } from '@/components/workbench/menuKeyboard'
import { useAnchoredPosition, type AnchoredRect } from '@/hooks/useAnchoredPosition'
import { useDismissable } from '@/hooks/useDismissable'
import { useLongPress } from '@/hooks/useLongPress'
import { useTranslation } from '@/i18n'
import { formatRelativeTime } from '@/lib/formatRelativeTime'
import { isImeComposing } from '@/lib/ime'
import { useChatStore } from '@/stores/chatStore'
import { resolveProjectDisplayName } from '@/stores/projectDisplayNameStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useTabStore } from '@/stores/tabStore'
import type { SessionListItem } from '@/types/session'
import { SidebarMenu, SidebarMenuItem } from './SidebarMenuItem'
import { getSessionProjectKey, normalizePathKey, projectTitle } from './sidebarTaskGroups'

type Props = {
  /** Limits the list to one project; omitted, every project's archive shows. */
  projectRoot?: string
  touch?: boolean
  onNavigate?: () => void
  onBack: () => void
}
type ArchivePage = { sessions: SessionListItem[]; nextCursor: string | null; offset: number; hasMore: boolean; total: number | null }
type ArchiveMenu = { session: SessionListItem; trigger: HTMLButtonElement; anchor: AnchoredRect }
const PAGE_SIZE = 50
const ICON_STROKE = 1.75

/**
 * Archived sessions, shown in place of the sidebar's project list. Rows read
 * like ordinary session rows; opening one keeps the list, and restoring one
 * returns it to its project.
 */
export function ArchivedSessionsPanel(props: Props) {
  const [owner, setOwner] = useState<AbortSignal | null>(connectionSignal)
  const { onBack } = props
  useLayoutEffect(() => {
    if (!owner) return
    const retire = () => {
      setOwner(null)
      onBack()
    }
    if (owner.aborted) return retire()
    owner.addEventListener('abort', retire, { once: true })
    return () => owner.removeEventListener('abort', retire)
  }, [owner, onBack])

  // Each directory owns its pagination and pending requests. Switching scope
  // must never let a late response replace the newly selected directory.
  return owner && <ArchivedSessionList key={props.projectRoot ?? ''} {...props} owner={owner} />
}

function titleForProject(projectKey: string): string {
  return resolveProjectDisplayName(projectKey) || projectTitle(projectKey)
}

function ArchiveRestoreMenu({ menu, touch, onClose, onRestore }: {
  menu: ArchiveMenu
  touch: boolean
  onClose: () => void
  onRestore: () => void
}) {
  const t = useTranslation()
  const title = menu.session.title || t('tabs.untitled')
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef(menu.trigger)
  const position = useAnchoredPosition({
    open: !touch, anchorRect: menu.anchor, floatingRef: menuRef, offset: 0, clampHeight: true,
  })
  const handleKey = useMenuKeyboard({
    open: !touch && position.ready, menuRef, triggerRef, onClose,
  })
  useDismissable({
    open: !touch, refs: [menuRef], onDismiss: onClose, stopEscapePropagation: true, closeOnViewportChange: true,
  })

  const restore = (
    <SidebarMenuItem icon={<RotateCcw size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />} onClick={onRestore}>
      {t('sidebar.restoreSession')}
    </SidebarMenuItem>
  )
  if (touch) {
    return <SidebarMenu touch title={title} style={{}} onClose={onClose}>{restore}</SidebarMenu>
  }
  // A fixed popup must escape the transformed and clipped sidebar scroller.
  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={title}
      style={position.style}
      className="choice-menu fixed z-[var(--z-dropdown)] w-[180px] max-w-[calc(100vw-16px)] overflow-y-auto"
      onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (!isImeComposing(event.nativeEvent)) handleKey(event)
      }}
      onBlur={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) onClose()
      }}
    >
      {restore}
    </div>,
    document.body,
  )
}

function ArchivedSessionList({ projectRoot, touch = false, onNavigate, onBack, owner }: Props & { owner: AbortSignal }) {
  const t = useTranslation()
  const errorId = useId()
  const activeTabId = useTabStore((s) => s.activeTabId)
  const projectArchivedTotals = useSessionStore((s) => s.projectArchivedTotals)
  const [page, setPage] = useState<ArchivePage>({ sessions: [], nextCursor: null, offset: 0, hasMore: false, total: null })
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [restoreError, setRestoreError] = useState(false)
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const [menu, setMenuState] = useState<ArchiveMenu | null>(null)
  const currentMenu = useRef<ArchiveMenu | null>(null)
  const setMenu = useCallback((next: ArchiveMenu | null) => {
    currentMenu.current = next
    setMenuState(next)
  }, [])
  const backRef = useRef<HTMLButtonElement>(null)
  const pageAction = useRef<HTMLButtonElement>(null)
  const rows = useRef(new Map<string, HTMLButtonElement>())
  const pendingFocus = useRef<{ sessionId?: string; previousId?: string }>()
  const pageRef = useRef(page)
  const mountedRef = useRef(false)
  const requestRef = useRef<AbortController | null>(null)
  const restoringRef = useRef<string | null>(null)
  const retryResetRef = useRef(true)

  const loadPage = useCallback(async (reset: boolean) => {
    if (owner.aborted || (requestRef.current && !reset)) return
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    const fromPager = pageAction.current !== null && pageAction.current === document.activeElement
    const current = () => mountedRef.current && !owner.aborted && requestRef.current === controller && !controller.signal.aborted
    setMenu(null)
    setLoading(true)
    setLoadError(false)
    let restart = reset
    try {
      const previous = pageRef.current
      let next: ArchivePage
      if (projectRoot) {
        const params = { projectRoot, archived: true, limit: PAGE_SIZE }
        let response
        try {
          response = await sessionsApi.listProjectHistory(
            !restart && previous.nextCursor ? { ...params, cursor: previous.nextCursor } : params,
            { signal: controller.signal },
          )
        } catch (error) {
          if (!current() || restart || !previous.nextCursor || !(error instanceof ApiError) || error.status !== 409) throw error
          // The server expires history snapshots. Retry once from the start;
          // a failed retry also needs to retry without the expired cursor.
          restart = true
          response = await sessionsApi.listProjectHistory(params, { signal: controller.signal })
        }
        next = { sessions: response.sessions, nextCursor: response.nextCursor, offset: 0, hasMore: response.nextCursor !== null, total: null }
      } else {
        const offset = restart ? 0 : previous.offset
        const response = await sessionsApi.list({ archived: true, limit: PAGE_SIZE, offset }, { signal: controller.signal })
        // The server pages before dropping stale or unreadable transcripts.
        const nextOffset = offset + PAGE_SIZE
        next = { sessions: response.sessions, nextCursor: null, offset: nextOffset, hasMore: nextOffset < response.total, total: response.total }
      }
      if (!current()) return
      // Older hosts may ignore filters or omit projectRoot on a legacy row.
      const root = projectRoot && normalizePathKey(projectRoot)
      if (next.sessions.some(session => session.archived !== true ||
        (root && session.projectRoot && normalizePathKey(session.projectRoot) !== root))) {
        throw new Error('Unexpected archive scope')
      }
      const items = new Map((restart ? [] : previous.sessions).map((session) => [session.id, session]))
      if (fromPager) pendingFocus.current = { sessionId: next.sessions.find(session => !items.has(session.id))?.id }
      for (const session of next.sessions) items.set(session.id, session)
      next.sessions = [...items.values()]
      pageRef.current = next
      setPage(next)
    } catch {
      if (current()) {
        if (fromPager) pendingFocus.current = {}
        retryResetRef.current = restart
        setLoadError(true)
      }
    } finally {
      if (current()) {
        requestRef.current = null
        setLoading(false)
      }
    }
  }, [owner, projectRoot, setMenu])

  useEffect(() => {
    mountedRef.current = true
    void loadPage(true)
    return () => {
      mountedRef.current = false
      requestRef.current?.abort()
    }
  }, [loadPage])

  const isCurrentRow = (session: SessionListItem) =>
    mountedRef.current && !owner.aborted && pageRef.current.sessions.includes(session)

  const canRestore = (session: SessionListItem) =>
    isCurrentRow(session) && !requestRef.current && !restoringRef.current

  const openMenu = (session: SessionListItem, trigger: HTMLButtonElement, anchor?: AnchoredRect) => {
    if (!canRestore(session)) return
    trigger.focus({ preventScroll: true })
    setMenu({ session, trigger, anchor: anchor ?? trigger.getBoundingClientRect() })
  }

  const pressedRow = useRef<Pick<ArchiveMenu, 'session' | 'trigger'>>()
  const hold = useLongPress({
    disabled: !!menu,
    onLongPress: () => {
      const row = pressedRow.current
      pressedRow.current = undefined
      if (touch && row) openMenu(row.session, row.trigger)
    },
  })
  const endRowPress = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.isPrimary === false) return
    pressedRow.current = undefined
    hold.onPointerUp()
  }
  const rowGestures = (session: SessionListItem): React.HTMLAttributes<HTMLButtonElement> => ({
    ...hold,
    onPointerDown: event => {
      if (event.isPrimary === false) return
      pressedRow.current = { session, trigger: event.currentTarget }
      hold.onPointerDown(event)
    },
    onPointerUp: endRowPress,
    onPointerLeave: endRowPress,
    onPointerCancel: endRowPress,
    onContextMenu: event => {
      event.preventDefault()
      if (menu) return
      // A refreshed page can reuse the same button during a native hold.
      pressedRow.current ??= { session, trigger: event.currentTarget }
      hold.onContextMenu(event)
    },
  })

  const restoreSession = async (session: SessionListItem) => {
    if (!canRestore(session)) return
    const sessionId = session.id
    const trigger = rows.current.get(sessionId)
    trigger?.focus({ preventScroll: true })
    setMenu(null)
    restoringRef.current = sessionId
    setRestoringId(sessionId)
    setRestoreError(false)
    try {
      await useSessionStore.getState().setSessionArchived(sessionId, false)
      if (!isCurrentRow(session)) return
      if (document.activeElement === trigger) {
        // Group order can change on refresh. Follow the visible neighbor by id.
        const visible = groups.flatMap(group => group.sessions)
        const index = visible.indexOf(session)
        pendingFocus.current = { sessionId: visible[index + 1]?.id, previousId: visible[index - 1]?.id }
      }
      const next = { ...pageRef.current, sessions: pageRef.current.sessions.filter((session) => session.id !== sessionId) }
      pageRef.current = next
      setPage(next)
      // Removing a row shifts all subsequent offsets. Rebuild the first page
      // instead of carrying an old offset forward and skipping an archive.
      await loadPage(true)
    } catch {
      if (mountedRef.current && !owner.aborted) setRestoreError(true)
    } finally {
      restoringRef.current = null
      if (mountedRef.current && !owner.aborted) setRestoringId(null)
    }
  }

  // The list stays put, so several archived sessions can be read in turn.
  const openSession = (session: SessionListItem) => {
    if (!isCurrentRow(session)) return
    setMenu(null)
    useSessionStore.getState().openHistoricalSession(session)
    useChatStore.getState().connectToSession(session.id)
    onNavigate?.()
  }

  // Across all projects, rows group under their project in server order.
  const groups = useMemo(() => {
    const byProject = new Map<string, SessionListItem[]>()
    for (const session of page.sessions) {
      const key = projectRoot ?? getSessionProjectKey(session)
      byProject.set(key, [...byProject.get(key) ?? [], session])
    }
    return [...byProject.entries()].map(([key, sessions]) => ({ key, sessions }))
  }, [page.sessions, projectRoot])

  useLayoutEffect(() => {
    if (loading || restoringId || !pendingFocus.current) return
    const { sessionId, previousId } = pendingFocus.current
    pendingFocus.current = undefined
    if (owner.aborted || (document.activeElement !== document.body && document.activeElement !== pageAction.current)) return
    const preferred = (sessionId && rows.current.get(sessionId)) || (previousId && rows.current.get(previousId))
    const first = page.sessions[0]
    const target = preferred || pageAction.current || (first && rows.current.get(first.id)) || backRef.current
    target?.focus()
  }, [loading, owner, page, restoringId])

  const total = projectRoot ? projectArchivedTotals[projectRoot] : page.total
  const hasError = loadError || restoreError
  const showInitialLoading = loading && page.sessions.length === 0

  return (
    <div
      data-testid="sidebar-archive-view"
      // The release click can land on the sheet portal. A new tap there starts a fresh gesture.
      onClickCapture={touch && menu ? hold.onClickCapture : undefined}
      onPointerDown={touch && menu ? hold.onPointerDown : undefined}
      onKeyDownCapture={touch && menu ? hold.onKeyDownCapture : undefined}
    >
      <div className={`flex ${touch ? 'h-11' : 'h-7'} items-center gap-1 pr-2`}>
        <IconButton
          ref={backRef}
          icon={<ChevronLeft size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
          label={t('sidebar.archiveBack')}
          onClick={onBack}
          size={touch ? '2xl' : 'xs'}
          tone="muted"
          surface="sidebar"
        />
        <div className="min-w-0 flex-1 truncate text-[12px] font-semibold text-[var(--color-text-secondary)]">
          {projectRoot ? t('sidebar.archivedSessionsInProject', { project: titleForProject(projectRoot) }) : t('sidebar.archivedSessions')}
        </div>
        {total !== null && total !== undefined && total > 0 && (
          <span className="flex-shrink-0 text-[11px] font-medium tabular-nums text-[var(--color-text-tertiary)]">{total}</span>
        )}
      </div>

      {hasError && (
        <div id={errorId} role="alert" className="flex items-center gap-2 py-1 pl-8 pr-2 text-[12px] text-[var(--color-error)]">
          <span className="min-w-0 flex-1">{t(loadError ? 'sidebar.archiveLoadFailed' : 'sidebar.archiveRestoreFailed')}</span>
          {loadError && (
            <Button
              ref={pageAction}
              variant="ghost" size="sm" className={touch ? 'min-h-11 min-w-11 shrink-0' : 'shrink-0'}
              disabled={loading || restoringId !== null}
              onClick={() => void loadPage(retryResetRef.current)}
            >
              {t('common.retry')}
            </Button>
          )}
        </div>
      )}

      <div className="mt-px" aria-busy={loading}>
        {groups.map((group) => (
          <section key={group.key} className="mb-2.5" aria-label={projectRoot ? undefined : titleForProject(group.key)}>
            {!projectRoot && (
              <div className="flex h-7 items-center gap-2 px-2" title={group.key}>
                <Folder size={16} strokeWidth={ICON_STROKE} className="flex-shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-[var(--color-text-secondary)]">{titleForProject(group.key)}</span>
                {(projectArchivedTotals[group.key] ?? 0) > 0 && (
                  <span className="flex-shrink-0 text-[11px] font-medium tabular-nums text-[var(--color-text-tertiary)]">{projectArchivedTotals[group.key]}</span>
                )}
              </div>
            )}
            {group.sessions.map((session) => {
              const title = session.title || t('tabs.untitled')
              const relativeTime = formatRelativeTime(session.modifiedAt, t)
              return (
                <div key={session.id} data-archived-session-id={session.id} className="group/archived relative mb-px flex items-center last:mb-0">
                  <button
                    ref={node => {
                      if (node) rows.current.set(session.id, node)
                      else rows.current.delete(session.id)
                    }}
                    type="button"
                    onClick={() => openSession(session)}
                    aria-keyshortcuts="Shift+F10 ContextMenu ArrowDown"
                    onKeyDown={event => {
                      if (event.defaultPrevented || isImeComposing(event.nativeEvent)) return
                      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10') || event.key === 'ArrowDown') {
                        event.preventDefault()
                        openMenu(session, event.currentTarget)
                      }
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      openMenu(session, event.currentTarget, new DOMRect(event.clientX, event.clientY))
                    }}
                    {...(touch ? rowGestures(session) : undefined)}
                    title={title}
                    className={`flex ${touch ? 'h-11 select-none [-webkit-touch-callout:none]' : 'h-[30px]'} min-w-0 flex-1 items-center gap-1.5 rounded-[var(--radius-sm)] pl-8 pr-2 text-left text-[13px] transition-[background,color,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] ${
                      session.id === activeTabId
                        ? 'bg-[var(--color-sidebar-item-active)] font-medium text-[var(--color-text-primary)] shadow-[0_0_0_1px_var(--color-border),var(--shadow-raised)]'
                        : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-sidebar-item-hover)] hover:text-[var(--color-text-primary)]'
                    }`}
                  >
                    <span className="min-w-0 flex-1 truncate">{title}</span>
                    {/* The restore control takes this place on hover and focus. */}
                    <span
                      className={`flex-shrink-0 whitespace-nowrap text-[11px] font-normal tabular-nums text-[var(--color-text-tertiary)] ${touch ? '' : 'group-hover/archived:invisible group-focus-within/archived:invisible'}`}
                      title={t('session.lastUpdated', { time: relativeTime })}
                    >
                      {relativeTime}
                    </span>
                  </button>
                  <div
                    className={touch ? 'flex shrink-0' : `absolute right-1 top-1/2 -translate-y-1/2 transition-opacity duration-150 group-hover/archived:pointer-events-auto group-hover/archived:opacity-100 group-focus-within/archived:pointer-events-auto group-focus-within/archived:opacity-100 ${
                      restoringId === session.id ? 'opacity-100' : 'pointer-events-none opacity-0'
                    }`}
                  >
                    <IconButton
                      icon={<RotateCcw size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />}
                      label={t('sidebar.archiveRestoreNamed', { title })}
                      aria-describedby={hasError ? errorId : undefined}
                      onClick={() => void restoreSession(session)}
                      disabled={loading || restoringId !== null}
                      loading={restoringId === session.id}
                      size={touch ? '2xl' : 'xs'}
                      tone="muted"
                      surface="sidebar"
                    />
                  </div>
                </div>
              )
            })}
          </section>
        ))}
      </div>

      {showInitialLoading && (
        <LoadingState variant="inline" size="sm" className="w-full justify-center px-2 py-4" label={t('common.loading')} />
      )}
      {!loading && !loadError && !page.hasMore && page.sessions.length === 0 && (
        <div className="px-2 py-2">
          <EmptyState variant="inline" title={t('sidebar.archiveEmpty')} />
        </div>
      )}
      {page.hasMore && !loadError && (
        <Button
          ref={pageAction}
          variant="ghost" size="sm" className={touch ? 'ml-6 min-h-11 min-w-11' : 'ml-6'}
          disabled={loading || restoringId !== null}
          onClick={() => void loadPage(false)}
        >
          {loading ? t('common.loading') : t('sidebar.archiveLoadMore')}
        </Button>
      )}

      {menu && (
        <ArchiveRestoreMenu
          key={menu.session.id}
          menu={menu}
          touch={touch}
          onClose={() => { if (currentMenu.current === menu) setMenu(null) }}
          onRestore={() => { if (currentMenu.current === menu) void restoreSession(menu.session) }}
        />
      )}
    </div>
  )
}
