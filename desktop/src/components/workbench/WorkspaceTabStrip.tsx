import { WorkspaceMenuItem } from '@/components/workbench/WorkspaceMenuItem'
import { Menu } from '@base-ui/react/menu'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { MessageCircle, FolderClosed, Globe, Ellipsis, SquareTerminal, SquareSplitVertical, X } from 'lucide-react'
import { IconButton } from '@/components/ui/IconButton'
import { tabChipClass, tabChipLabelClass } from '@/components/ui/tabChip'
import { subscribeConnection } from '@/api/connectionLifetime'
import { isImeComposing } from '@/lib/ime'
import { isTouchH5Document } from '@/lib/touchH5'
import { getTerminalRuntime, isTerminalRuntimeCurrent, subscribeTerminalRuntime, type TerminalRuntime } from '@/lib/terminalRuntime'
import { useTranslation } from '../../i18n'
import { useTabStore } from '@/stores/tabStore'
import { planWorkspaceClose, useWorkspaceStore, workspaceTabTitle } from '../../stores/workspaceStore'
import { WorkspaceAddMenu, type WorkspaceAddMenuProps } from './WorkspaceAddMenu'
import { WorkspaceFileIcon } from './WorkspaceFileIcon'
import type { WorkspaceDock, WorkspaceTab } from '../../lib/workspace/types'

const DRAG_START_THRESHOLD = 4

type ResourceMenu = {
  tabId: string
  activeTabId: string | null
  sessionId: string | null
  key: string
  trigger: HTMLElement
  anchor: HTMLElement | { getBoundingClientRect: () => DOMRect }
  runtime: TerminalRuntime | null
  startToken?: number
}

const KIND_ICON = {
  'side-chat': MessageCircle,
  file: FolderClosed,
  browser: Globe,
  review: SquareSplitVertical,
  terminal: SquareTerminal,
} as const

export type WorkspaceTabStripProps = {
  dock: WorkspaceDock
  placement?: 'window' | 'dock'
  tabs: WorkspaceTab[]
  activeTabId: string | null
  onActivate: (tabId: string) => void
  /** Double click pins a preview tab, matching the file tree's own gesture. */
  onPin: (tabId: string) => void
  onClose: (tabId: string) => void
  onCloseScope: (tabId: string, scope: 'others' | 'right' | 'all') => void
  onReorder: (tabId: string, targetIndex: number) => void
  onMoveDock?: (tabId: string, dock: WorkspaceDock) => void
  onReopenClosed: () => void
  canReopenClosed: boolean
  addMenu: Omit<WorkspaceAddMenuProps, 'dock'>
}

export function WorkspaceTabStrip({
  dock,
  placement = 'dock',
  tabs,
  activeTabId,
  onActivate,
  onPin,
  onClose,
  onCloseScope,
  onReorder,
  onMoveDock,
  onReopenClosed,
  canReopenClosed,
  addMenu,
}: WorkspaceTabStripProps) {
  const t = useTranslation()
  const touch = isTouchH5Document()
  const [, refreshTerminalState] = useState(0)
  useEffect(() => {
    const unsubscribers = tabs.filter((tab) => tab.kind === 'terminal').map((tab) =>
      subscribeTerminalRuntime(getTerminalRuntime(tab.runtimeId, 'idle'), () => refreshTerminalState((value) => value + 1)),
    )
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe())
  }, [tabs])
  const [menu, setMenu] = useState<ResourceMenu | null>(null)
  const currentMenu = useRef<ResourceMenu | null>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [focusedTabId, setFocusedTabId] = useState<string | null>(null)
  const dragRef = useRef<{ tabId: string; index: number; startX: number } | null>(null)
  const centersRef = useRef<number[]>([])
  const tabRefs = useRef(new Map<string, HTMLElement | null>())
  const tabButtonRefs = useRef(new Map<string, HTMLButtonElement | null>())
  const tabListRef = useRef<HTMLDivElement>(null)
  const suppressClickRef = useRef(false)

  useLayoutEffect(() => {
    const strip = tabListRef.current
    const active = activeTabId ? tabRefs.current.get(activeTabId) : null
    if (!strip || !active) return
    const viewport = strip.getBoundingClientRect()
    const tab = active.getBoundingClientRect()
    if (viewport.width <= 0 || tab.width <= 0) return
    // Change only this strip's horizontal offset. scrollIntoView can move the
    // entire conversation, and focusing the tab would steal the content focus
    // requested by file/browser/terminal openers.
    if (tab.left < viewport.left) strip.scrollLeft += tab.left - viewport.left
    else if (tab.right > viewport.right) {
      strip.scrollLeft += Math.min(tab.right - viewport.right, tab.left - viewport.left)
    }
  }, [activeTabId, tabs])

  const closeMenu = useCallback(() => {
    currentMenu.current = null
    setMenu(null)
  }, [])

  useLayoutEffect(() => {
    if (!menu) return
    const rendered = tabs.filter(tab => tab.dock === dock)
    if (addMenu.open || !menu.trigger.isConnected || activeTabId !== menu.activeTabId ||
        planWorkspaceClose(rendered, menu.tabId, 'all')?.key !== menu.key) {
      closeMenu()
    }
  }, [activeTabId, addMenu.open, closeMenu, dock, menu, tabs])

  useLayoutEffect(() => {
    // A host or dock can change between the invocation and the first render
    // of the popup, including a switch away and back within one React batch.
    const unsubscribeTabs = useTabStore.subscribe(state => {
      const menu = currentMenu.current
      if (menu && state.activeTabId !== menu.sessionId) closeMenu()
    })
    const unsubscribeWorkspace = useWorkspaceStore.subscribe((state, previous) => {
      const menu = currentMenu.current
      if (!menu?.sessionId) return
      const { sessionId } = menu
      const current = state.bySession[sessionId]
      if (current === previous.bySession[sessionId]) return
      const hidden = dock === 'side' ? current?.layout === 'hidden' : !current?.bottomOpen
      const selected = dock === 'side' ? current?.activeSideTabId : current?.activeBottomTabId
      if (!current || hidden || selected !== menu.activeTabId ||
          current.closed.at(-1) !== previous.bySession[sessionId]?.closed.at(-1) ||
          planWorkspaceClose(state.getTabs(sessionId, dock), menu.tabId, 'all')?.key !== menu.key) {
        closeMenu()
      }
    })
    const unsubscribeHost = subscribeConnection(() => {
      if (currentMenu.current) closeMenu()
    })
    return () => {
      unsubscribeHost()
      unsubscribeTabs()
      unsubscribeWorkspace()
    }
  }, [closeMenu, dock])

  /**
   * Roving tabindex: one tab is in the page's tab order, and the arrow keys
   * move which one. `tabIndex={isActive ? 0 : -1}` alone was half the pattern —
   * it made every tab but the active one unreachable by any means, since
   * nothing moved the tab stop.
   */
  const rovingTabId = focusedTabId && tabs.some((tab) => tab.id === focusedTabId)
    ? focusedTabId
    : activeTabId ?? tabs[0]?.id ?? null

  const focusTabAt = (index: number) => {
    const target = tabs[Math.max(0, Math.min(tabs.length - 1, index))]
    if (!target) return
    setFocusedTabId(target.id)
    tabButtonRefs.current.get(target.id)?.focus()
  }

  // Focus moves without switching content. Automatic activation would open a
  // page or attach a PTY for every tab the arrow keys pass over.
  const handleTabKeyDown = (event: React.KeyboardEvent, index: number) => {
    switch (event.key) {
      case 'ArrowRight':
        event.preventDefault()
        focusTabAt(index + 1)
        break
      case 'ArrowLeft':
        event.preventDefault()
        focusTabAt(index - 1)
        break
      case 'Home':
        event.preventDefault()
        focusTabAt(0)
        break
      case 'End':
        event.preventDefault()
        focusTabAt(tabs.length - 1)
        break
      default:
        break
    }
  }

  const openMenu = (tab: WorkspaceTab, trigger: HTMLElement, point?: DOMRect) => {
    const plan = planWorkspaceClose(menuDockTabs, tab.id, 'all')
    if (!plan) return
    const sessionId = useTabStore.getState().activeTabId
    if (sessionId && useWorkspaceStore.getState().getTab(sessionId, tab.id) !== tab) return
    const runtime = tab.kind === 'terminal' ? getTerminalRuntime(tab.runtimeId, 'idle') : null
    const next = {
      tabId: tab.id, activeTabId, sessionId, key: plan.key, trigger, runtime, startToken: runtime?.startToken,
      anchor: point ? { getBoundingClientRect: () => point } : trigger,
    }
    returnFocus.current = null
    currentMenu.current = next
    setMenu(next)
  }

  const handlePointerDown = (event: React.PointerEvent, tab: WorkspaceTab, index: number) => {
    if (event.button !== 0) return
    suppressClickRef.current = false
    // Freeze midpoints before anything transforms: reading the dragged tab's
    // live rect makes its own centre follow the pointer and it targets itself.
    centersRef.current = tabs.map((candidate) => {
      const rect = tabRefs.current.get(candidate.id)?.getBoundingClientRect()
      return rect ? rect.left + rect.width / 2 : Number.NaN
    })
    dragRef.current = { tabId: tab.id, index, startX: event.clientX }
  }

  const handlePointerMove = (event: React.PointerEvent) => {
    const pending = dragRef.current
    if (!pending) return
    if (!draggingId) {
      if (Math.abs(event.clientX - pending.startX) < DRAG_START_THRESHOLD) return
      setDraggingId(pending.tabId)
      suppressClickRef.current = true
    }
    const target = centersRef.current.findIndex(
      (centre) => Number.isFinite(centre) && event.clientX < centre,
    )
    const index = target < 0 ? tabs.length - 1 : target
    if (index !== pending.index) {
      onReorder(pending.tabId, index)
      pending.index = index
      centersRef.current = tabs.map((candidate) => {
        const rect = tabRefs.current.get(candidate.id)?.getBoundingClientRect()
        return rect ? rect.left + rect.width / 2 : Number.NaN
      })
    }
  }

  const endDrag = () => {
    dragRef.current = null
    setDraggingId(null)
  }

  const menuDockTabs = tabs.filter((tab) => tab.dock === dock)
  const menuTabIndex = menuDockTabs.findIndex((tab) => tab.id === menu?.tabId)
  const menuRuntime = menu?.runtime
  const activeTerminalTab = tabs.find((tab) => tab.id === activeTabId && tab.kind === 'terminal')
  const canCloseOthers = menuTabIndex >= 0 && menuDockTabs.length > 1
  const canCloseRight = menuTabIndex >= 0 && menuTabIndex < menuDockTabs.length - 1

  const menuItem = (label: string, select: () => void, disabled = false) => {
    // Native disabled rows are skipped by the existing keyboard contract.
    if (disabled) return <WorkspaceMenuItem label={label} onSelect={select} disabled />
    return (
      <Menu.Item
        nativeButton
        render={<button type="button" />}
        onClick={() => {
          if (!menu || currentMenu.current !== menu) return
          closeMenu()
          if (menuRuntime && (!isTerminalRuntimeCurrent(menuRuntime) || menuRuntime.startToken !== menu.startToken)) return
          menu.trigger.focus({ preventScroll: true })
          select()
        }}
        className="flex min-h-8 w-full items-center rounded-[var(--radius-sm)] px-2 text-left text-[13px] text-[var(--color-text-primary)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)] [[data-touch-h5]_&]:min-h-11"
      >
        {label}
      </Menu.Item>
    )
  }

  return (
    <div
      data-testid={`workspace-tab-strip-${dock}`}
      data-desktop-drag-region={placement === 'window' ? true : undefined}
      className={`flex min-w-0 shrink-0 items-center gap-1 pl-2 pr-1 [[data-touch-h5]_&]:min-h-[52px] ${placement === 'window' ? 'h-[52px] flex-1' : 'h-10 border-b border-[var(--color-border)] bg-[var(--color-surface-sidebar)]'}`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <div
          ref={tabListRef}
          role="tablist"
          aria-label={t('workspace.tabStrip')}
          aria-orientation="horizontal"
          // Sized to its tabs, so the empty strip beside it stays drag space.
          // In the titlebar this box is the no-drag rectangle and the tabs
          // inside report none: scrolled out, they would carve the session
          // strip to the left (globals.css, `.tab-strip-viewport`).
          className="tab-strip-viewport flex min-w-0 items-center gap-0.5 overflow-x-auto px-0.5 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerLeave={endDrag}
        >
          {tabs.map((tab, index) => {
            const Icon = KIND_ICON[tab.kind]
            const runtime = tab.kind === 'terminal' ? getTerminalRuntime(tab.runtimeId, 'idle') : null
            const title = runtime?.title?.trim() || workspaceTabTitle(tab, {
              newTab: t('workspace.newTabTitle'),
              review: t('workspace.reviewTabTitle'),
              sideChat: t('sideChat.title'),
              files: t('workspace.files.openTitle'),
              terminal: (ordinal) => t('workspace.terminalTabTitle', { n: ordinal }),
            })
            const isActive = tab.id === activeTabId
            const isRoving = tab.id === rovingTabId
            return (
              /*
                The tab and its close control are siblings inside a presentational
                wrapper. Nesting the close button *inside* `role="tab"` was
                invalid — a tab may not contain an interactive descendant — and
                left the close affordance unreachable by keyboard.
              */
              <div
                key={tab.id}
                ref={(node) => { tabRefs.current.set(tab.id, node) }}
                role="presentation"
                data-testid={`workspace-tab-wrap-${tab.id}`}
                data-preview={tab.preview ? 'true' : 'false'}
                data-dragging={draggingId === tab.id ? 'true' : 'false'}
                onPointerDown={(event) => handlePointerDown(event, tab, index)}
                onDoubleClick={() => onPin(tab.id)}
                onContextMenu={event => {
                  event.preventDefault()
                  const trigger = tabButtonRefs.current.get(tab.id)
                  if (trigger) openMenu(tab, trigger, new DOMRect(event.clientX, event.clientY))
                }}
                // The same chip as the session tabs above the chat (`ui/tabChip`).
                className={`${tabChipClass(isActive)} cursor-default gap-0.5 [[data-touch-h5]_&]:min-h-11 [[data-touch-h5]_&]:min-w-[176px]`}
              >
                <button
                  ref={(node) => { tabButtonRefs.current.set(tab.id, node) }}
                  type="button"
                  role="tab"
                  id={`workspace-tab-${dock}-${tab.id}`}
                  tabIndex={isRoving ? 0 : -1}
                  aria-selected={isActive}
                  title={tab.kind === 'terminal' ? [runtime?.shellInfo?.cwd || tab.cwd, runtime?.shellInfo?.shell].filter(Boolean).join(' · ') : title}
                  /*
                    The tab does carry a popup (right-click), so this is true.
                    `aria-expanded` deliberately stays off: on `role="tab"` it
                    describes the tab *panel*, so using it for the context menu
                    would announce the content as collapsed.
                  */
                  aria-haspopup="menu"
                  aria-keyshortcuts="Shift+F10 ContextMenu"
                  data-testid={`workspace-tab-${tab.id}`}
                  data-preview={tab.preview ? 'true' : 'false'}
                  onFocus={() => setFocusedTabId(tab.id)}
                  onClick={() => {
                    if (suppressClickRef.current) {
                      suppressClickRef.current = false
                      return
                    }
                    onActivate(tab.id)
                  }}
                  onMouseDown={(event) => {
                    if (event.button === 1) {
                      event.preventDefault()
                      event.stopPropagation()
                    }
                  }}
                  onMouseUp={(event) => {
                    if (event.button === 1) {
                      event.preventDefault()
                      event.stopPropagation()
                    }
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return
                    event.preventDefault()
                    event.stopPropagation()
                    onClose(tab.id)
                  }}
                  onKeyDown={(event) => {
                    if (event.defaultPrevented || isImeComposing(event.nativeEvent)) return
                    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                      event.preventDefault()
                      openMenu(tab, event.currentTarget)
                    } else handleTabKeyDown(event, index)
                  }}
                  className="flex h-7 min-w-0 flex-1 cursor-default items-center gap-1.5 rounded-[var(--radius-sm)] text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)] [[data-touch-h5]_&]:min-h-11"
                >
                  {tab.kind === 'file' && tab.path ? <WorkspaceFileIcon path={tab.path} /> : (
                    <Icon size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
                  )}
                  {/*
                    A preview tab is quieter and nothing else: it never takes the
                    active weight. A badge or a dotted border would make the
                    replaceable state louder than the file name, and the state only
                    matters at the moment the next single click replaces it.
                    (Italics were the old signal; CJK titles have no italic face.)
                  */}
                  <span className={tabChipLabelClass(isActive && !tab.preview)}>
                    {title}
                  </span>
                </button>
                {touch && (
                  <IconButton
                    icon={<Ellipsis size={16} strokeWidth={1.75} />}
                    label={`${t('workspace.tabMenu')} · ${title}`}
                    size="2xl"
                    tone="muted"
                    aria-haspopup="menu"
                    aria-expanded={menu?.tabId === tab.id}
                    tabIndex={isRoving ? 0 : -1}
                    onPointerDown={event => event.stopPropagation()}
                    onDoubleClick={event => event.stopPropagation()}
                    onClick={event => openMenu(tab, event.currentTarget)}
                  />
                )}
                <span className={`shrink-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 ${isActive || touch ? 'opacity-100' : 'opacity-0'}`}>
                  <IconButton
                    icon={<X size={12} strokeWidth={2} />}
                    label={t('workspace.tabClose', { title })}
                    size={touch ? '2xl' : '2xs'}
                    tone="muted"
                    showTooltip={false}
                    // Shares the tab's stop in the roving order: Tab reaches the
                    // active tab, then its close control, then the next control.
                    tabIndex={isRoving ? 0 : -1}
                    data-testid={`workspace-tab-close-${tab.id}`}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation()
                      onClose(tab.id)
                    }}
                  />
                </span>
              </div>
            )
          })}
        </div>

        <span className="tab-bar-interactive flex shrink-0 items-center">
          <WorkspaceAddMenu dock={dock} {...addMenu} />
        </span>
      </div>

      {activeTerminalTab && !touch ? (
        <span className="tab-bar-interactive flex shrink-0 items-center">
          <IconButton
            icon={<Ellipsis size={16} strokeWidth={1.75} />}
            label={t('workspace.tabMenu')}
            size="sm"
            tone="muted"
            aria-haspopup="menu"
            aria-expanded={menu?.tabId === activeTerminalTab.id}
            onClick={event => openMenu(activeTerminalTab, event.currentTarget)}
          />
        </span>
      ) : null}

      {menu ? (
        <Menu.Root
          key={menu.tabId}
          open
          modal={false}
          onOpenChange={(open, details) => {
            if (open || currentMenu.current !== menu) return
            if (details.reason === 'escape-key') {
              if (details.event.defaultPrevented || isImeComposing(details.event)) return details.cancel()
              returnFocus.current = menu.trigger
            }
            closeMenu()
          }}
        >
          <Menu.Portal>
            <Menu.Positioner
              anchor={menu.anchor}
              positionMethod="fixed"
              align="start"
              collisionPadding={8}
              collisionAvoidance={{ side: 'flip', align: 'shift', fallbackAxisSide: 'none' }}
              className="z-[var(--z-dropdown)]"
            >
              <Menu.Popup
                aria-label={t('workspace.tabMenu')}
                data-testid="workspace-tab-menu"
                finalFocus={() => returnFocus.current ?? false}
                onFocus={event => {
                  if (event.target === event.currentTarget) {
                    event.currentTarget.querySelector<HTMLElement>('[role="menuitem"]:enabled')?.focus({ preventScroll: true })
                  }
                }}
                className="max-h-[var(--available-height)] min-w-[190px] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-1 shadow-[var(--shadow-dropdown)]"
              >
                {menuRuntime && <>
                  {menuItem(t('settings.terminal.clear'), () => {
                    menuRuntime.terminal?.clear()
                    menuRuntime.terminal?.focus()
                  }, !menuRuntime.terminal)}
                  {menuItem(t('settings.terminal.restart'), () => menuRuntime.restart?.(),
                    !menuRuntime.restart || menuRuntime.status === 'starting' || menuRuntime.status === 'unavailable')}
                  <Menu.Separator className="-mx-1 my-1 border-t border-[var(--color-border)]" />
                </>}
                {menuItem(t('workspace.tabCloseCurrent'), () => onClose(menu.tabId))}
                {menuItem(t('workspace.tabCloseOthers'), () => onCloseScope(menu.tabId, 'others'), !canCloseOthers)}
                {menuItem(t('workspace.tabCloseRight'), () => onCloseScope(menu.tabId, 'right'), !canCloseRight)}
                {menuItem(t('workspace.tabCloseAll'), () => onCloseScope(menu.tabId, 'all'))}
                <Menu.Separator className="-mx-1 my-1 border-t border-[var(--color-border)]" />
                {menuItem(t('workspace.tabReopenClosed'), onReopenClosed, !canReopenClosed)}
                {onMoveDock && menuRuntime && menuItem(
                  dock === 'side' ? t('workspace.tabMoveToBottom') : t('workspace.tabMoveToSide'),
                  () => onMoveDock(menu.tabId, dock === 'side' ? 'bottom' : 'side'),
                )}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      ) : null}
    </div>
  )
}
