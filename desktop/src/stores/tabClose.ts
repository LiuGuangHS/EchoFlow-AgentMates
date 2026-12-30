import { sameRuntimeModes } from '../../../src/shared/runtimeModes'
import { ApiError } from '../api/client'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { t } from '../i18n'
import { useUIStore } from './uiStore'
import { getPhoneWorkspace } from '../lib/phoneWorkspace'
import { hasRunningBackgroundTasks, listRunningBackgroundTasks } from '../lib/backgroundTasks'
import { reconcileRuntimeSelection, resolveDefaultRuntimeSelection } from '../lib/runtimeSelection'
import { isPlaceholderSessionTitle } from '../lib/sessionTitle'
import { captureTeamStop, isSessionTeamRunning, matchesTeamControl } from '../lib/teamRunning'
import { releaseWorkspaceSession } from '../lib/workspace/releaseSession'
import type { BackgroundAgentTask } from '../types/chat'
import { useChatStore, usesNativeAgent, type PerSessionState } from './chatStore'
import { hasForegroundWork, hasSessionDraft, isCliStillWorking } from './hiddenSessionRelease'
import { useProviderStore } from './providerStore'
import { isPendingRuntime, useSessionRuntimeStore } from './sessionRuntimeStore'
import { useSessionStore } from './sessionStore'
import { useSettingsStore } from './settingsStore'
import { useTeamPlanStore } from './teamPlanStore'
import { useTeamStore } from './teamStore'
import {
  CONNECTORS_TAB_ID,
  MARKET_TAB_ID,
  SCHEDULED_TAB_ID,
  SETTINGS_TAB_ID,
  SUBAGENT_TAB_PREFIX,
  TEAM_MEMBER_TAB_PREFIX,
  TEAM_TAB_PREFIX,
  TERMINAL_TAB_PREFIX,
  WORKBENCH_TAB_PREFIX,
  getRestorableSession,
  getTabNavigationVersion,
  useTabStore,
  type Tab,
} from './tabStore'

// A reopen must wait for deletion to settle, so it cannot reconnect to a
// placeholder that is about to disappear. Failed deletions remain reopenable.
const pendingEmptySessionDeletions = new Map<string, Promise<boolean>>()

// Closed tabs and pending cleanups belong to the connection that created them.
subscribeConnection(() => {
  pendingEmptySessionDeletions.clear()
  if (useTabStore.getState().closedSessionTabs.length) useTabStore.setState({ closedSessionTabs: [] })
})

export function isSessionDeleteAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}

export function isSessionTabId(tabId: string | null) {
  if (!tabId) return false
  return tabId !== SETTINGS_TAB_ID &&
    tabId !== SCHEDULED_TAB_ID &&
    tabId !== MARKET_TAB_ID &&
    tabId !== CONNECTORS_TAB_ID &&
    !tabId.startsWith(TERMINAL_TAB_PREFIX) &&
    !tabId.startsWith(WORKBENCH_TAB_PREFIX) &&
    !tabId.startsWith(SUBAGENT_TAB_PREFIX) &&
    !tabId.startsWith(TEAM_TAB_PREFIX) &&
    !tabId.startsWith(TEAM_MEMBER_TAB_PREFIX)
}

export function isSessionTab(tab: Tab | null | undefined) {
  if (!tab) return false
  const tabType = (tab as Partial<Tab>).type
  if (tabType === 'session') return true
  if (tabType) return false
  return isSessionTabId(tab.sessionId)
}

export function hasSessionDependents(sessionId: string, tabs: Tab[]): boolean {
  return Boolean(useTeamStore.getState().teamNameBySession[sessionId]) || tabs.some(tab =>
    tab.sourceSessionId === sessionId || tab.teamLeadSessionId === sessionId || tab.workbenchSessionId === sessionId,
  )
}

/** Chat tabs whose turn, background tasks or Agent Team are still going. */
export function getRunningSessionIds(targetTabs: Tab[]): string[] {
  const chatSessions = useChatStore.getState().sessions
  const teamPlans = useTeamPlanStore.getState().bySession
  const teamWorkbenches = useTeamStore.getState().workbenchesBySession
  return targetTabs
    .filter((tab) => isSessionTab(tab))
    .filter((tab) => {
      const sessionState = chatSessions[tab.sessionId]
      if (sessionState &&
        (sessionState.chatState !== 'idle' || hasRunningBackgroundTasks(sessionState.backgroundAgentTasks))) {
        return true
      }
      // The lead can be idle while its teammates are mid-turn (#1524).
      return isSessionTeamRunning(tab.sessionId, teamPlans[tab.sessionId], teamWorkbenches[tab.sessionId])
    })
    .map((tab) => tab.sessionId)
}

function foregroundRevision(session: PerSessionState | undefined) {
  return session && session.chatState !== 'idle' ? session.turnStartRevision ?? 0 : null
}

function captureTabStopTarget(sessionId: string) {
  const session = useChatStore.getState().sessions[sessionId]
  const tasks = listRunningBackgroundTasks(session?.backgroundAgentTasks)
  return {
    turnId: session?.stopTurnId ?? null,
    foregroundRevision: foregroundRevision(session),
    ...captureTeamStop(useTeamPlanStore.getState().bySession[sessionId]),
    background: new Map(tasks.map(({ taskId, taskType, startedAt, toolUseId, workflowRunId }) =>
      [taskId, { taskType, startedAt, toolUseId, workflowRunId }] as const)),
  }
}

/** A confirmation can outlive a turn, team approval or background attempt. */
export function captureTabStopTargets(sessionIds: string[]) {
  return new Map(sessionIds.map(id => [id, captureTabStopTarget(id)] as const))
}

// Tasks can finish or report progress. Every task still running must belong
// to an attempt the user saw, even if a later attempt reused its task id.
function matchesBackgroundAttempts(target: ReturnType<typeof captureTabStopTarget>, tasks: BackgroundAgentTask[]) {
  return tasks.every(task => {
    const previous = target.background.get(task.taskId)
    return previous && previous.startedAt === task.startedAt && previous.taskType === task.taskType &&
      previous.toolUseId === task.toolUseId && previous.workflowRunId === task.workflowRunId
  })
}

// Desktop defers the model until the first turn. EmptySession also seeds the
// default as pending, so only a local override makes this an unfinished chat.
export function hasDeferredRuntimeChoice(sessionId: string, session: PerSessionState | undefined): boolean {
  if (!session?.deferRuntimeConfig || session.messages.length) return false
  const choice = useSessionRuntimeStore.getState().selections[sessionId]
  if (!choice || !isPendingRuntime(choice)) return false

  const providers = useProviderStore.getState()
  const { activeProviderName, currentModel, effortLevel } = useSettingsStore.getState()
  const fallback = resolveDefaultRuntimeSelection(
    providers.activeId, activeProviderName, providers.providers, currentModel?.id,
  )
  const automatic = reconcileRuntimeSelection({ ...fallback, effortLevel }, providers)
  return choice.providerId !== automatic.providerId || choice.modelId !== automatic.modelId ||
    (choice.effortLevel !== undefined && choice.effortLevel !== automatic.effortLevel) ||
    !sameRuntimeModes(choice, automatic)
}

async function discardClosedPlaceholder(sessionId: string, closed: PerSessionState, owner: AbortSignal): Promise<boolean> {
  // ChatInput saves the mounted editor on tab change or unmount. A draft or
  // reconnect can recreate the chat entry that disconnectSession just removed.
  await Promise.resolve()
  const { tabs } = useTabStore.getState()
  if (owner.aborted || useChatStore.getState().sessions[sessionId] ||
      tabs.some(tab => tab.sessionId === sessionId) || hasSessionDependents(sessionId, tabs)) return false

  // Phone drafts and model picks can both arrive without recreating the chat entry.
  if (hasSessionDraft(sessionId, closed) || hasDeferredRuntimeChoice(sessionId, closed)) return false
  const store = useSessionStore.getState()
  const row = store.sessions.find(session => session.id === sessionId)
  if (row?.messageCount !== 0 || row.archived || !isPlaceholderSessionTitle(row.title)) return false

  try {
    await store.deleteSession(sessionId, 'placeholder')
    return true
  } catch (error) {
    // A socket that did not confirm closure also cancels cleanup. On the
    // same connection the user can still reopen that session.
    if (owner.aborted || isSessionDeleteAbort(error)) return false
    console.error('[tabs] Empty session deletion failed:', error)
    useUIStore.getState().addToast({ type: 'error', message: t('tabs.emptySessionDeleteFailed') })
    return false
  }
}

// Stop waits on the session socket, which can outlive a tab closed with Keep
// Running. Retire the close on the first removal, even if the same id returns.
// A title or status update (including Stop acceptance) replaces the tab object.
function closeAfterStop(
  sessionId: string,
  owner: AbortSignal,
  result: Promise<string | undefined>,
  target: ReturnType<typeof captureTabStopTarget>,
  close: () => void,
) {
  const matches = (tab: Tab) => tab.sessionId === sessionId && isSessionTab(tab)
  if (owner.aborted || !useTabStore.getState().tabs.some(matches)) return

  let pending = true
  const unsubscribe = useTabStore.subscribe((state, previous) => {
    if (state.tabs !== previous.tabs && !state.tabs.some(matches)) cancel()
  })
  function cancel() {
    pending = false
    unsubscribe()
    owner.removeEventListener('abort', cancel)
  }
  owner.addEventListener('abort', cancel, { once: true })
  void result.then(failure => {
    if (!pending) return
    cancel()
    if (failure !== undefined) return
    // Acceptance clears the stopped turn. Another turn or team can already
    // own this tab by the time this continuation runs.
    const session = useChatStore.getState().sessions[sessionId]
    if (!session || session.stopTurnId || session.pendingStop || hasForegroundWork(session)) return
    if (!matchesBackgroundAttempts(target, listRunningBackgroundTasks(session.backgroundAgentTasks))) return
    const entry = useTeamPlanStore.getState().bySession[sessionId]
    if (!matchesTeamControl(sessionId, target, entry)) return
    const approval = entry?.plan?.approvedSnapshot
    if (target.team && (target.team.approval?.requestId !== approval?.requestId ||
        target.team.approval?.revision !== approval?.revision)) return
    close()
  })
}

/**
 * Everything closing a tab does. A running chat listed in `runningSessionIds`
 * keeps its socket so the work can finish, unless `stopRunning` stops it first.
 * The session itself is never deleted, except an unused "New session".
 */
export function closeTabsWithPolicy(
  targetTabs: Tab[],
  runningSessionIds: string[],
  stopRunning: boolean,
  stopTargets?: ReturnType<typeof captureTabStopTargets>,
): void {
  const owner = connectionSignal()
  const runningSessionSet = new Set(runningSessionIds)
  const targets = stopRunning ? stopTargets ?? captureTabStopTargets(runningSessionIds) : undefined

  // Keep the original running classification: after acceptance the store
  // already reads idle, but this was never an unused placeholder.
  const finishClose = (tab: Tab) => {
    if (owner.aborted) return
    let emptySession: PerSessionState | undefined
    if (isSessionTab(tab)) {
      let isRunning = runningSessionSet.has(tab.sessionId)
      // A sibling that started during confirmation was never offered for Stop.
      // Keep Running may still hide it, with its connection intact.
      if (!isRunning && runningSessionIds.length && getRunningSessionIds([tab]).length) {
        if (stopRunning) return
        isRunning = true
      }
      if (!isRunning || stopRunning) {
        const chat = useChatStore.getState()
        const session = chat.sessions[tab.sessionId]
        if (hasSessionDraft(tab.sessionId, session) || hasDeferredRuntimeChoice(tab.sessionId, session)) {
          // A kept draft must not let an outstanding launch resume after close.
          if (session?.isPreparingTurn) chat.setPreparingTurn(tab.sessionId, false)
          if (session?.isSwitchingProject) chat.setSwitchingProject(tab.sessionId, false)
          chat.disconnectSession(tab.sessionId, { keepTranscript: true })
        } else {
          if (!isRunning && session?.historyStatus === 'ready' && !session.historyWindowed &&
            session.messages.length === 0 && !session.streamingText && !session.isSwitchingProject &&
            !hasForegroundWork(session) && !isCliStillWorking(session) && !usesNativeAgent(session) &&
            (!session.antigravity || session.antigravity.state === 'available')) {
            emptySession = session
          }
          chat.disconnectSession(tab.sessionId)
        }
      }
      releaseWorkspaceSession(tab.sessionId)
    }
    useTabStore.getState().closeTab(tab.sessionId)
    if (owner.aborted) return
    if (emptySession && !pendingEmptySessionDeletions.has(tab.sessionId)) {
      const deletion = discardClosedPlaceholder(tab.sessionId, emptySession, owner).finally(() => {
        if (!owner.aborted) pendingEmptySessionDeletions.delete(tab.sessionId)
      })
      pendingEmptySessionDeletions.set(tab.sessionId, deletion)
    }
  }

  for (const tab of targetTabs) {
    if (owner.aborted) return
    if (targets && isSessionTab(tab) && runningSessionSet.has(tab.sessionId)) {
      const target = targets.get(tab.sessionId)
      const entry = useTeamPlanStore.getState().bySession[tab.sessionId]
      const chat = useChatStore.getState()
      const session = chat.sessions[tab.sessionId]
      const runningTasks = listRunningBackgroundTasks(session?.backgroundAgentTasks)
      // The first stop frame can already stop the whole session, including
      // its background work. Validate before sending even that first frame.
      if (!target || !matchesTeamControl(tab.sessionId, target, entry) ||
          ((stopTargets || target.team) && !getRunningSessionIds([tab]).length) ||
          (!target.turnId && target.foregroundRevision !== foregroundRevision(session)) ||
          !matchesBackgroundAttempts(target, runningTasks)) {
        useUIStore.getState().addToast({ type: 'error', message: t('chat.stopTargetChanged') })
        continue
      }
      if (!chat.stopGeneration(tab.sessionId, { turnId: target.turnId, team: target.team })) continue
      const pending = useChatStore.getState().sessions[tab.sessionId]?.pendingStop
      if (pending) {
        // The targeted server stop already includes this turn's background tasks.
        closeAfterStop(tab.sessionId, owner, pending.result, target, () => finishClose(tab))
        continue
      }
      // Keep this tab open if any remaining task stop failed before disconnect.
      // stopBackgroundTask skips agents already marked by stopGeneration.
      if (!runningTasks.every(task => chat.stopBackgroundTask(tab.sessionId, task.taskId))) continue
    }
    finishClose(tab)
  }
}

/**
 * Brings back the most recently closed chat tab that still has a session.
 * Entries whose session was deleted since are dropped on the way.
 */
export async function reopenClosedSessionTab(): Promise<boolean> {
  const owner = connectionSignal()
  const workspace = getPhoneWorkspace()
  const { closedSessionTabs, takeClosedSessionTab } = useTabStore.getState()
  const navigation = getTabNavigationVersion()
  for (const closed of [...closedSessionTabs].reverse()) {
    // Leave the entry in place until we can open it. Deleting it or closing
    // the same id again supersedes this request, unlike a title/status change.
    const isCurrent = () => {
      const state = useTabStore.getState()
      return !owner.aborted && workspace === getPhoneWorkspace() && getTabNavigationVersion() === navigation &&
        state.closedSessionTabs[state.closedSessionTabs.length - 1] === closed
    }
    if (!isCurrent()) return false
    const deletion = pendingEmptySessionDeletions.get(closed.sessionId)
    if (deletion) {
      if (await deletion) continue
      if (!isCurrent()) return false
    }
    if (useTabStore.getState().tabs.some((tab) => tab.sessionId === closed.sessionId)) {
      takeClosedSessionTab()
      continue
    }

    let session = useSessionStore.getState().sessions.find((s) => s.id === closed.sessionId)
    if (!session) {
      try {
        session = await getRestorableSession(closed.sessionId, owner, isCurrent)
        if (!isCurrent()) return false
      } catch (error) {
        if (!isCurrent() || !(error instanceof ApiError && error.status === 404)) return false
        takeClosedSessionTab()
        continue
      }
    }
    takeClosedSessionTab()
    useSessionStore.getState().openHistoricalSession(session)
    useChatStore.getState().connectToSession(session.id)
    return true
  }
  return false
}
