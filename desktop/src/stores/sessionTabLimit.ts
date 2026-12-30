import { connectionSignal } from '../api/connectionLifetime'
import { useChatStore } from './chatStore'
import { hasForegroundWork, hasSessionDraft, isCliStillWorking } from './hiddenSessionRelease'
import {
  closeTabsWithPolicy, getRunningSessionIds, hasDeferredRuntimeChoice, hasSessionDependents, isSessionTab,
} from './tabClose'
import { useTabBehaviorStore } from './tabBehaviorStore'
import { getTabLastViewed, useTabStore, type Tab } from './tabStore'
import { useTeamPlanStore } from './teamPlanStore'
import { useWorkspaceStore } from './workspaceStore'

/**
 * A chat tab the limit must not take away: the person is in the middle of
 * something there, or another open tab is a view into it.
 */
export function isProtectedSessionTab(tab: Tab, tabs: Tab[]): boolean {
  const sessionId = tab.sessionId
  const session = useChatStore.getState().sessions[sessionId]
  if (tab.status === 'running' || session?.stopTurnId || session?.pendingStop || session?.nativeStopPending) return true
  if (session?.awaitingReconnectSync || session?.pendingCliInputs?.length || session?.pendingQueuedMessageId) return true
  if (session?.composerInsertion || session?.queuedEdit) return true
  if (session && (session.isSwitchingProject || hasForegroundWork(session) || isCliStillWorking(session))) return true
  const team = useTeamPlanStore.getState().bySession[sessionId]
  if (team?.busy || team?.draft?.dirty || team?.plan?.state === 'review_pending') return true
  if (team?.control?.members.some(member => member.state === 'waiting_approval')) return true
  // Closing the owner destroys these resources even when its chat is idle.
  const workspace = useWorkspaceStore.getState().bySession[sessionId]
  if (workspace?.tabs.some(item => item.kind === 'side-chat' || item.kind === 'browser' ||
    (item.kind === 'terminal' && item.status === 'live'))) return true
  if (hasDeferredRuntimeChoice(sessionId, session)) return true
  return hasSessionDraft(sessionId, session) || hasSessionDependents(sessionId, tabs) || getRunningSessionIds([tab]).length > 0
}

/** ChatInput saves on switch or unmount. Read mounted editors once per batch
 * so an in-progress draft is protected before it reaches the chat store. */
export function getIdleSessionTabs(tabs: Tab[]): Tab[] {
  const drafts = new Set<string>()
  if (typeof document !== 'undefined') {
    for (const shell of document.querySelectorAll<HTMLElement>('[data-testid="chat-input-shell"][data-session-id]')) {
      const id = shell.dataset.sessionId
      if (!id) continue
      if (!shell.querySelector('[data-composer-editor][data-empty]') ||
          shell.querySelector('[data-testid="composer-attachment-tray"], [data-testid="agent-team-chip"], [data-testid="voice-recording-bar"]')) {
        drafts.add(id)
      }
    }
  }
  return tabs.filter(tab => isSessionTab(tab) && !drafts.has(tab.sessionId) && !isProtectedSessionTab(tab, tabs))
}

/**
 * Keeps at most the chosen number of chat tabs open by closing the ones looked
 * at least recently. It only acts when a chat tab is added or the limit is
 * changed, so a tab never disappears while the person is not doing anything.
 * Protected tabs may push the count over the limit for a while.
 */
export function installSessionTabLimit(): () => void {
  let installed = true
  let scheduledFor: AbortSignal | undefined

  const enforce = (owner: AbortSignal) => {
    const limit = useTabBehaviorStore.getState().behavior.sessionTabLimit
    if (limit === null) return
    const { tabs, activeTabId } = useTabStore.getState()
    if (tabs.filter(isSessionTab).length <= limit) return
    // Tabs not looked at in this run (restored ones) go first, leftmost first.
    const candidates = getIdleSessionTabs(tabs)
      .filter(tab => tab.sessionId !== activeTabId)
      .map((tab, index) => ({ tab, index, seen: getTabLastViewed(tab.sessionId) }))
      .sort((a, b) => a.seen - b.seen || a.index - b.index)
    for (const { tab } of candidates) {
      // Disconnect and close notify stores synchronously. A sibling can gain
      // a draft or start work before its turn to close.
      if (!installed || owner.aborted || useTabBehaviorStore.getState().behavior.sessionTabLimit !== limit) return
      const current = useTabStore.getState()
      if (current.tabs.filter(isSessionTab).length <= limit) return
      if (current.activeTabId === tab.sessionId || !current.tabs.includes(tab) || isProtectedSessionTab(tab, current.tabs)) continue
      closeTabsWithPolicy([tab], [], false)
    }
  }

  const schedule = () => {
    const owner = connectionSignal()
    if (scheduledFor === owner) return
    scheduledFor = owner
    // Decide after the update that triggered it has settled.
    queueMicrotask(() => {
      if (!installed || owner.aborted) return
      scheduledFor = undefined
      enforce(owner)
    })
  }

  const unsubscribeTabs = useTabStore.subscribe((state, previous) => {
    if (state.tabs === previous.tabs) return
    const previousIds = new Set(previous.tabs.map((tab) => tab.sessionId))
    if (state.tabs.some((tab) => isSessionTab(tab) && !previousIds.has(tab.sessionId))) schedule()
  })
  const unsubscribeBehavior = useTabBehaviorStore.subscribe((state, previous) => {
    if (state.behavior.sessionTabLimit !== previous.behavior.sessionTabLimit) schedule()
  })
  schedule()

  return () => {
    installed = false
    unsubscribeTabs()
    unsubscribeBehavior()
  }
}
