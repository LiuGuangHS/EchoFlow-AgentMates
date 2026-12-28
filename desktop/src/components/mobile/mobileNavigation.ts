import { useEffect, useReducer, useRef, useState } from 'react'
import type { PhoneWorkspace } from '../../lib/phoneWorkspace'
import { useTabStore, type Tab } from '../../stores/tabStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useChatStore } from '../../stores/chatStore'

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
  useTabStore.setState({ activeTabId: null })
  useTabStore.getState().saveTabs()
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

const WORKSPACE_DIALOG = 'body > div > div[role="dialog"][aria-modal="true"]'

function dismissWorkspaceDialog() {
  // Body portals stack by their wrapper's z-index, then by insertion order.
  let top: HTMLElement | undefined
  let highest = -Infinity
  for (const dialog of document.querySelectorAll<HTMLElement>(WORKSPACE_DIALOG)) {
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

/** Android's back button goes through the same history entry as a swipe. */
export function usePhoneWorkspaceBack(
  workspace: PhoneWorkspace | null, tab: Tab | undefined, drawerOpen: boolean, closeDrawer: () => void,
) {
  const [dialog, setDialog] = useState<Element | null>(null)
  useEffect(() => {
    if (!workspace) return
    // Modal and MobileBottomSheet portal directly into the body. Observe only
    // its immediate children, never the streaming content inside the app.
    const sync = () => setDialog(document.querySelector(WORKSPACE_DIALOG))
    const observer = new MutationObserver(sync)
    observer.observe(document.body, { childList: true })
    sync()
    return () => observer.disconnect()
  }, [workspace])

  const depth = Number(drawerOpen) + Number(!!tab)
  useMobileHistoryGuard(depth, !!workspace, () => {
    if (dismissWorkspaceDialog()) return
    if (drawerOpen) closeDrawer()
    else if (isMobileRoutableTab(tab)) navigateMobileUp()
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
  goUpRef.current = goUp

  useEffect(() => {
    if (!enabled || ignoreNextPopRef.current) return
    // The last portal may already be gone before its observer reports the
    // removal. Re-arming then would require another back to undo the push.
    const needsGuard = depth > 0 || dialog?.isConnected
    if (needsGuard && !guardedRef.current) {
      window.history.pushState({ agentMatesMobileGuard: true } satisfies HistoryGuardState, '')
      guardedRef.current = true
    } else if (!needsGuard && guardedRef.current) {
      guardedRef.current = false
      if (isGuardState(window.history.state)) {
        ignoreNextPopRef.current = true
        window.history.back()
      }
    }
  }, [depth, enabled, popCount, dialog])

  useEffect(() => {
    if (!enabled) return
    const handlePopState = () => {
      // Reconcile even when the depth stays the same (a picker consumed
      // Escape, a busy dialog stayed open, or a drawer reopened mid-pop).
      if (!guardedRef.current && !ignoreNextPopRef.current) return
      recordPop()
      if (ignoreNextPopRef.current) {
        ignoreNextPopRef.current = false
        return
      }
      guardedRef.current = false
      goUpRef.current()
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
