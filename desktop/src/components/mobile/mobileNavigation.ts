import { createContext, useEffect, useReducer, useRef, useState } from 'react'
import { getPhoneWorkspace, type PhoneWorkspace } from '../../lib/phoneWorkspace'
import { useTabStore, type Tab } from '../../stores/tabStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useChatStore } from '../../stores/chatStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'

/**
 * Where the phone shell is. Home is the session list; a session, Settings and
 * the detail pages (a subagent run, a team member) stack on top of it. Every
 * other tab type is a desktop surface with no phone layout and is sent home.
 */
export type MobileRoute =
  | { kind: 'home' }
  | { kind: 'session'; tabId: string }
  | { kind: 'settings'; tabId: string }
  | { kind: 'detail'; tabId: string; parentSessionId: string | null }

const HOME: MobileRoute = { kind: 'home' }

export type MobileSettingsDetail = { onBack: () => void }
export const MobileSettingsDetailContext = createContext<((detail: MobileSettingsDetail | null) => void) | null>(null)

export function resolveMobileRoute(tabs: readonly Tab[], activeTabId: string | null): MobileRoute {
  if (!activeTabId) return HOME
  const tab = tabs.find((candidate) => candidate.sessionId === activeTabId)
  if (!tab) return HOME
  switch (tab.type) {
    case 'session':
      return { kind: 'session', tabId: tab.sessionId }
    case 'settings':
      return { kind: 'settings', tabId: tab.sessionId }
    case 'subagent':
      return { kind: 'detail', tabId: tab.sessionId, parentSessionId: tab.sourceSessionId ?? null }
    case 'team-member':
      return { kind: 'detail', tabId: tab.sessionId, parentSessionId: tab.teamLeadSessionId ?? null }
    default:
      return HOME
  }
}

/** How many pages sit above home; the browser history mirrors this. */
export function mobileRouteDepth(route: MobileRoute): number {
  if (route.kind === 'home') return 0
  if (route.kind === 'detail') return 2
  return 1
}

/** Whether a tab can be shown by the phone shell at all. */
export function isMobileRoutableTab(tab: Tab | undefined): boolean {
  return tab ? resolveMobileRoute([tab], tab.sessionId).kind !== 'home' : false
}

export function goMobileHome(): void {
  useTabStore.getState().setActiveTab(null)
}

/** An explicit phone jump must expose the chat even on an already open tab. */
export function showMobileSessionChat(sessionId: string) {
  useWorkspaceStore.getState().setLayout(sessionId, 'hidden')
  useTrajectoryViewStore.getState().setMode(sessionId, 'chat')
}

export function openMobileSession(sessionId: string): void {
  const tabs = useTabStore.getState().tabs
  if (tabs.some((tab) => tab.sessionId === sessionId && tab.type === 'session')) {
    useTabStore.getState().setActiveTab(sessionId)
  } else {
    const session = useSessionStore.getState().sessions.find((candidate) => candidate.id === sessionId)
    if (session) {
      useSessionStore.getState().openHistoricalSession(session)
    } else {
      useTabStore.getState().openTab(sessionId, '')
    }
  }
  useChatStore.getState().connectToSession(sessionId)
}

/**
 * One level up. A detail page is closed rather than kept: on a phone it is a
 * look at something inside its session, not a tab of its own to come back to,
 * and leaving it open would bring it back the next time the session is shown.
 */
export function navigateMobileUp(): void {
  const { tabs, activeTabId } = useTabStore.getState()
  const route = resolveMobileRoute(tabs, activeTabId)
  if (route.kind === 'home') return
  if (route.kind === 'detail') {
    useTabStore.getState().closeTab(route.tabId)
    if (route.parentSessionId) {
      openMobileSession(route.parentSessionId)
      return
    }
  }
  goMobileHome()
}

const MOBILE_DIALOG = 'body > div > div[role="dialog"][aria-modal="true"]'
const PHONE_MENU_CHANGE = 'phone-menu-change'
const HIDDEN_OWNER = '[hidden], [inert], [aria-hidden="true"]'

/** Inline menus signal their own lifetime so a streaming chat needs no subtree observer. */
export function usePhoneMenuBack(open: boolean) {
  const enabled = open && !!getPhoneWorkspace()
  useEffect(() => {
    if (!enabled) return
    const notify = () => { window.dispatchEvent(new Event(PHONE_MENU_CHANGE)) }
    notify()
    return notify
  }, [enabled])
  return enabled || undefined
}

function phoneMenu() {
  for (const menu of document.querySelectorAll<HTMLElement>('[data-phone-menu]')) {
    if (!menu.closest(HIDDEN_OWNER)) return menu
  }
  return null
}

function dismissPhoneMenu() {
  const menu = phoneMenu()
  if (!menu) return false
  // The editor still owns its suggestions after the keyboard hides. Other
  // menus handle Escape in capture through useDismissable.
  const target = menu.getAttribute('role') === 'listbox'
    ? Array.from(document.querySelectorAll<HTMLElement>('[data-composer-editor][aria-expanded="true"]'))
        .find(editor => !editor.closest(HIDDEN_OWNER) && editor.getAttribute('aria-controls') === menu.id)
    : menu
  if (!target) return false
  // Disabled ProseMirror editors skip their key handlers. In that case let
  // the composer's document-level dismiss handler receive the key.
  target.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape', cancelable: true, bubbles: target.getAttribute('contenteditable') === 'false',
  }))
  return true
}

function dismissMobileDialog() {
  // Body portals stack by their wrapper's z-index, then by insertion order.
  let top: HTMLElement | undefined
  let highest = -Infinity
  for (const dialog of document.querySelectorAll<HTMLElement>(MOBILE_DIALOG)) {
    const z = Number(getComputedStyle(dialog.parentElement!).zIndex) || 0
    if (z >= highest) {
      top = dialog
      highest = z
    }
  }
  if (!top) return false

  // Nested pickers can consume Escape in capture. Never bubble it to all the
  // document-level dialog handlers. Use only the top portal's own close path.
  if (top.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))) {
    // Modal and GlobalSearchModal put the scrim before the panel. A
    // MobileBottomSheet wraps the panel in its scrim.
    const scrim = top.previousElementSibling ?? top.parentElement
    if (scrim instanceof HTMLDivElement) scrim.click()
  }
  return true
}

export function useMobileDialog(enabled: boolean, includeMenus = false) {
  const [dialog, setDialog] = useState<Element | null>(null)
  useEffect(() => {
    if (!enabled) return
    // Modal and MobileBottomSheet portal directly into the body. Observe only
    // its immediate children, never the streaming content inside the app.
    const sync = () => setDialog(document.querySelector(MOBILE_DIALOG) ?? (includeMenus ? phoneMenu() : null))
    const observer = new MutationObserver(sync)
    observer.observe(document.body, { childList: true })
    if (includeMenus) window.addEventListener(PHONE_MENU_CHANGE, sync)
    sync()
    return () => {
      observer.disconnect()
      window.removeEventListener(PHONE_MENU_CHANGE, sync)
    }
  }, [enabled, includeMenus])
  return dialog
}

/** Android's back button goes through the same history entry as a swipe. */
export function usePhoneWorkspaceBack(
  workspace: PhoneWorkspace | null, tab: Tab | undefined, drawerOpen: boolean, closeDrawer: () => void,
) {
  const depth = Number(drawerOpen) + Number(!!tab)
  const dialog = useMobileDialog(!!workspace, depth === 0)
  useMobileHistoryGuard(depth, !!workspace, () => {
    if (drawerOpen) return closeDrawer()
    if (dismissPhoneMenu()) return
    if (isMobileRoutableTab(tab)) navigateMobileUp()
    else goMobileHome()
  }, dialog)
  const enabled = depth > 0 || !!dialog
  useEffect(() => { workspace?.setBackEnabled(enabled) }, [workspace, enabled])
}

type HistoryGuardState = { agentMatesMobileGuard: true }

function isGuardState(state: unknown): state is HistoryGuardState {
  return typeof state === 'object' && state !== null && (state as HistoryGuardState).agentMatesMobileGuard === true
}

/**
 * Lets the system back gesture (iOS edge swipe, Android back, WeChat's back
 * button) go up one page instead of leaving the app.
 *
 * While any page sits above home, one extra history entry is kept on top of
 * the stack. Going back pops it; the popstate handler then moves the shell up
 * a level and, if that level is still above home, pushes the entry again. An
 * in-app back button calls `history.back()` through the returned function so
 * the two paths stay one path. When the shell reaches home some other way (a
 * deleted session, a redirect), the spare entry is consumed quietly so the
 * next back leaves the app as expected instead of doing nothing.
 *
 * `goUp` is what one level up means; the shell passes its own when something
 * other than a route (the new-task sheet) is the top level.
 */
export function useMobileHistoryGuard(
  depth: number,
  enabled: boolean,
  goUp: () => void = navigateMobileUp,
  dialog?: Element | null,
): () => void {
  const guardedRef = useRef(false)
  const ignoreNextPopRef = useRef(false)
  const [popCount, recordPop] = useReducer((count: number) => count + 1, 0)
  const goUpRef = useRef(goUp)
  goUpRef.current = () => {
    if (!dismissMobileDialog()) goUp()
  }

  useEffect(() => {
    if (!enabled || ignoreNextPopRef.current) return
    // The last portal may already be gone before its observer reports the
    // removal. Re-arming then would require another back to undo the push.
    const needsGuard = depth > 0 || !!dialog?.isConnected
    const hasGuard = isGuardState(window.history.state)
    guardedRef.current = needsGuard
    if (needsGuard && !hasGuard) {
      window.history.pushState({ agentMatesMobileGuard: true } satisfies HistoryGuardState, '')
    } else if (!needsGuard && hasGuard) {
      ignoreNextPopRef.current = true
      window.history.back()
    }
  }, [depth, enabled, popCount, dialog])

  useEffect(() => {
    if (!enabled) return
    const handlePopState = () => {
      // Reconcile even when the depth stays the same (a picker consumed
      // Escape, a busy dialog stayed open, or a drawer reopened mid-pop).
      if (!guardedRef.current && !ignoreNextPopRef.current) return
      if (ignoreNextPopRef.current) {
        ignoreNextPopRef.current = false
      } else {
        guardedRef.current = false
        goUpRef.current()
      }
      // Queue dismissal before checking whether the same element still needs a guard.
      recordPop()
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [enabled])

  return () => {
    if (enabled && guardedRef.current && isGuardState(window.history.state)) {
      window.history.back()
      return
    }
    goUpRef.current()
  }
}
