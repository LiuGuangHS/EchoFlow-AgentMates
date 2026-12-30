import { create } from 'zustand'
import { sessionsApi } from '../api/sessions'
import { ApiError } from '../api/client'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { dropSession as dropVirtualHeightSession } from '../components/chat/virtualHeightCache'
import { createLocalTerminalRuntimeId, destroyTerminalRuntime } from '../lib/terminalRuntime'
import { useSessionRuntimeStore } from './sessionRuntimeStore'
import { t } from '../i18n'
import { teamMemberSessionId } from '../types/team'
import { readTabBehavior, tabExtensions, unsupportedTabLayout } from '../lib/tabBehavior'
import { readTabLayoutPreference } from '../lib/persistenceMigrations'
import { getPhoneWorkspace, type PhoneWorkspace } from '../lib/phoneWorkspace'
import { mentionsEqual } from '../lib/composerMentions'
import type { SessionListItem } from '../types/session'
import { useUIStore } from './uiStore'

const TAB_STORAGE_KEY = 'agentmates-open-tabs'
const MAX_CLOSED_SESSION_TABS = 10
// Delete flows close the tab after deleting. A different host can reuse the ID.
const deletedSessionIds = new Set<string>()
let restoreRequestId = 0

export const SETTINGS_TAB_ID = '__settings__'
export const SCHEDULED_TAB_ID = '__scheduled__'
export const CONNECTORS_TAB_ID = '__connectors__'
export const MARKET_TAB_ID = '__market__'
export const TERMINAL_TAB_PREFIX = '__terminal__'
export const WORKBENCH_TAB_PREFIX = '__workbench__'
export const SUBAGENT_TAB_PREFIX = '__subagent__'
export const TEAM_TAB_PREFIX = '__team__'
export const TEAM_MEMBER_TAB_PREFIX = 'team-member:'

export type TabType = 'session' | 'settings' | 'scheduled' | 'connectors' | 'market' | 'terminal' | 'workbench' | 'subagent' | 'team' | 'team-member' | 'trace'
type PersistentSpecialTabType = 'settings' | 'scheduled' | 'connectors' | 'market'

// Retired tab shapes that older builds persisted. `persistenceMigrations`
// rewrites them at startup; restoreTabs tolerates them as a second guard.
export const TRACE_TAB_PREFIX = '__trace__'
const LEGACY_TRACE_LIST_TAB_ID = '__traces__'
const LEGACY_TRACE_TAB_PREFIX = TRACE_TAB_PREFIX

export type Tab = {
  sessionId: string
  title: string
  type: TabType
  status: 'idle' | 'running' | 'error'
  terminalCwd?: string
  terminalRuntimeId?: string
  workbenchSessionId?: string
  sourceSessionId?: string
  sourceTurnKey?: string
  sourceElementId?: string
  subagentToolUseId?: string
  subagentTaskId?: string
  traceSessionId?: string
  teamLeadSessionId?: string
  teamMemberAgentId?: string
  teamIncarnationId?: string
  returnTabId?: string
}

type PersistedTab = {
  sessionId: string
  title: string
  // Typed as string: old builds also persisted the retired 'trace'/'traces'.
  type?: string
  traceSessionId?: string
}

export type ClosedSessionTab = {
  sessionId: string
  title: string
}

type TabPersistence = {
  openTabs: PersistedTab[]
  activeTabId?: string | null
}

// Keep the original composer snapshot in memory across retries only.
type PendingRestore = TabPersistence & {
  workspace: PhoneWorkspace | null
  initialDraft?: PhoneWorkspace['newDraft']
  draftEdited?: boolean
  selectedDraftRevision?: number
}

function tabSelection(activeTabId: string | null, pending: PendingRestore | null) {
  // Closing the last live tab and navigating Home both supersede a pending
  // phone selection, even if the subsequent storage write fails.
  if (activeTabId === null && pending?.workspace && pending.workspace === getPhoneWorkspace()) {
    return { activeTabId, pendingRestore: { ...pending, activeTabId } }
  }
  return { activeTabId }
}

function draftKeepsFocus({ workspace, initialDraft, draftEdited, selectedDraftRevision }: PendingRestore): boolean {
  const draft = useUIStore.getState().newSessionDraft
  if (!draft) return false
  if (!workspace) return draft.hasContent || draft.revision === selectedDraftRevision

  // The directory picker updates the UI before the phone receives the draft.
  const initialDir = initialDraft?.workDir ?? (initialDraft?.origin || workspace.projectRoot || '')
  if (draft.workDir !== initialDir) return true
  if (!draft.hasContent) return false
  if (!initialDraft || draftEdited) return true

  // Mounting the composer republishes a fresh wrapper around the saved content.
  const current = workspace.newDraft
  return !current || current.input !== initialDraft.input || current.attachments !== initialDraft.attachments ||
    Boolean(current.team) !== Boolean(initialDraft.team) ||
    !mentionsEqual(current.mentions ?? [], initialDraft.mentions ?? [])
}

function readSavedTabs(): TabPersistence | null | undefined {
  // undefined means that the current client must leave this layout untouched.
  const { current, legacy, writable } = readTabLayoutPreference(localStorage)
  if (!writable) return undefined
  const raw = current ?? legacy
  if (raw === null) return null
  const parsed = JSON.parse(raw)
  if (unsupportedTabLayout(parsed)) return undefined
  // Legacy arrays had no selection. A phone layout can explicitly select home.
  if (Array.isArray(parsed)) return { openTabs: parsed }
  if (!parsed || !Array.isArray(parsed.openTabs)) throw new Error('Invalid saved tabs')
  return parsed
}

async function readSessionSummary(sessionId: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const session = await sessionsApi.getSummary(sessionId, { signal })
  signal.throwIfAborted()
  if (session?.id !== sessionId) throw new Error('Mismatched session summary')
  return session
}

// Only share in-flight phone reads. A cancelled sidebar refresh must not
// cancel a saved tab that still needs the same history probe, or vice versa.
const recoveryReads = new Map<string, {
  workspace: PhoneWorkspace
  signal: AbortSignal
  readers: Array<() => boolean>
  result: Promise<SessionListItem>
}>()

export function getRestorableSession(
  sessionId: string, signal: AbortSignal, stillWanted: () => boolean = () => true,
): Promise<SessionListItem> {
  const workspace = getPhoneWorkspace()
  if (!workspace?.recoverableSessionIds().includes(sessionId)) return readSessionSummary(sessionId, signal)
  const pending = recoveryReads.get(sessionId)
  if (pending?.workspace === workspace && pending.signal === signal && pending.readers.some(current => current())) {
    pending.readers.push(stillWanted)
    return pending.result
  }

  const readers = [stillWanted]
  const assertPending = () => {
    signal.throwIfAborted()
    if (workspace !== getPhoneWorkspace() || !readers.some(current => current()) ||
        !workspace.recoverableSessionIds().includes(sessionId)) {
      throw new DOMException('Session recovery cancelled', 'AbortError')
    }
  }
  const result = readSessionSummary(sessionId, signal).catch(async error => {
    if (!(error instanceof ApiError) || error.status !== 404) throw error
    assertPending()
    // Memory-only sessions have no disk summary. Empty history confirms
    // the original session exists, but says nothing about delivery.
    const page = await sessionsApi.getHistoryPage(sessionId, undefined, { signal })
    assertPending()
    if (!Array.isArray(page?.messages)) throw new Error('Invalid session history')
    const { messages } = page
    const { pendingRestore, closedSessionTabs } = useTabStore.getState()
    const savedTitle = pendingRestore?.workspace === workspace &&
      pendingRestore.openTabs.find(tab => tab.sessionId === sessionId)?.title
    const title = savedTitle || closedSessionTabs.find(tab => tab.sessionId === sessionId)?.title
    const createdAt = messages[0]?.timestamp ?? new Date(0).toISOString()
    return {
      id: sessionId,
      title: title || t('tabs.untitled'),
      createdAt,
      modifiedAt: messages[messages.length - 1]?.timestamp ?? createdAt,
      messageCount: messages.length,
      projectPath: '',
      workDir: null,
      workDirExists: true,
    }
  }).finally(() => {
    if (recoveryReads.get(sessionId)?.result === result) recoveryReads.delete(sessionId)
    assertPending()
  })
  recoveryReads.set(sessionId, { workspace, signal, readers, result })
  return result
}

type TabStore = {
  tabs: Tab[]
  activeTabId: string | null
  pendingRestore: PendingRestore | null
  /** Chat tabs closed in this run, newest last. Kept in memory only. */
  closedSessionTabs: ClosedSessionTab[]

  openTab: (sessionId: string, title: string, type?: TabType) => void
  openTraceTab: (sessionId: string, title?: string) => string
  openTerminalTab: (cwd?: string, terminalRuntimeId?: string) => string
  openSubagentTab: (
    sourceSessionId: string,
    toolUseId: string,
    title?: string,
    taskId?: string,
    returnTabId?: string,
  ) => string
  returnFromSubagent: (tabId: string) => void
  openTeamWorkbenchTab: (leadSessionId: string, title?: string) => string
  returnFromTeamWorkbench: (tabId: string) => void
  openTeamMemberTab: (
    leadSessionId: string,
    agentId: string,
    title?: string,
    returnTabId?: string,
    incarnationId?: string,
  ) => string
  returnFromTeamMember: (tabId: string) => void
  closeTab: (sessionId: string) => void
  setActiveTab: (sessionId: string | null) => void
  noteDraftInput: () => void
  updateTabTitle: (sessionId: string, title: string) => void
  updateTabStatus: (sessionId: string, status: Tab['status']) => void
  replaceTabSession: (oldSessionId: string, newSessionId: string) => void
  moveTab: (fromIndex: number, toIndex: number) => void
  takeClosedSessionTab: () => ClosedSessionTab | null
  rememberClosedSessionTab: (tab: ClosedSessionTab) => void
  /** Deleted sessions have nothing left to reopen, now or when their tab closes later. */
  markSessionsDeleted: (sessionIds: string[]) => void

  saveTabs: () => void
  restoreTabs: () => Promise<void>
}

const PERSISTENT_SPECIAL_TAB_IDS: Record<PersistentSpecialTabType, string> = {
  settings: SETTINGS_TAB_ID,
  scheduled: SCHEDULED_TAB_ID,
  market: MARKET_TAB_ID,
  connectors: CONNECTORS_TAB_ID,
}

function getPersistentSpecialTabType(tab: { sessionId: string; type?: string }): PersistentSpecialTabType | null {
  if (tab.sessionId === SETTINGS_TAB_ID) return 'settings'
  if (tab.sessionId === SCHEDULED_TAB_ID) return 'scheduled'
  if (tab.sessionId === CONNECTORS_TAB_ID) return 'market'
  if (tab.sessionId === MARKET_TAB_ID) return 'market'
  if (tab.type === 'connectors' || tab.type === 'settings' || tab.type === 'scheduled' || tab.type === 'market') {
    return tab.type === 'connectors' ? 'market' : tab.type
  }
  return null
}

/**
 * Rewrites the retired Trace tabs: the list tab is dropped and a per-session
 * trace tab becomes that session's chat tab (where the 轨迹 view now lives).
 */
function normalizeLegacyPersistedTab(tab: PersistedTab): PersistedTab | null {
  if (tab.sessionId === LEGACY_TRACE_LIST_TAB_ID || tab.type === 'traces') return null
  // Trace tabs are session-scoped: after a restart they reopen as the traced
  // session's chat tab, where the 轨迹 view now lives.
  if (tab.type === 'trace' || tab.sessionId.startsWith(LEGACY_TRACE_TAB_PREFIX)) {
    const sessionId = tab.traceSessionId || tab.sessionId.slice(LEGACY_TRACE_TAB_PREFIX.length)
    return sessionId && !sessionId.startsWith(LEGACY_TRACE_TAB_PREFIX)
      ? { sessionId, title: tab.title, type: 'session' }
      : null
  }
  return tab
}

function normalizeLegacyActiveTabId(activeTabId: string | null | undefined): string | null {
  if (!activeTabId || activeTabId === LEGACY_TRACE_LIST_TAB_ID) return null
  if (activeTabId.startsWith(LEGACY_TRACE_TAB_PREFIX)) {
    return activeTabId.slice(LEGACY_TRACE_TAB_PREFIX.length) || null
  }
  return activeTabId
}

function getPersistedSessionId(tab: PersistedTab): string | null {
  if (getPersistentSpecialTabType(tab)) return null
  if (
    tab.type === 'terminal' || tab.type === 'workbench' || tab.type === 'subagent' ||
    tab.type === 'team' || tab.type === 'team-member'
  ) return null
  return tab.sessionId
}

export const useTabStore = create<TabStore>((set, get) => ({
  tabs: [],
  activeTabId: null,
  pendingRestore: null,
  closedSessionTabs: [],

  openTab: (sessionId, title, type) => {
    if (sessionId === CONNECTORS_TAB_ID || type === 'connectors') { sessionId = MARKET_TAB_ID; type = 'market' }
    const { tabs } = get()
    const existing = tabs.find((t) => t.sessionId === sessionId)
    if (existing) {
      set({
        tabs: tabs.map((tab) =>
          tab.sessionId === sessionId
            ? {
                ...tab,
                title,
                type: type ?? tab.type ?? 'session',
              }
            : tab,
        ),
        activeTabId: sessionId,
      })
    } else {
      set({
        tabs: [...tabs, { sessionId, title, type: type ?? 'session', status: 'idle' }],
        activeTabId: sessionId,
      })
    }
    get().saveTabs()
  },

  openTraceTab: (sessionId, title = 'Trace') => {
    const traceTabId = `${TRACE_TAB_PREFIX}${sessionId}`
    const { tabs } = get()
    const existing = tabs.find(tab => tab.sessionId === traceTabId)
    if (existing) {
      set({
        tabs: tabs.map(tab => (
          tab.sessionId === traceTabId
            ? { ...tab, title, type: 'trace', traceSessionId: sessionId }
            : tab
        )),
        activeTabId: traceTabId,
      })
    } else {
      set({
        tabs: [...tabs, {
          sessionId: traceTabId,
          title,
          type: 'trace',
          traceSessionId: sessionId,
          status: 'idle',
        }],
        activeTabId: traceTabId,
      })
    }
    get().saveTabs()
    return traceTabId
  },

  openTerminalTab: (cwd, terminalRuntimeId) => {
    const { tabs } = get()
    const nextIndex = Math.max(
      0,
      ...tabs
        .filter((tab) => tab.type === 'terminal')
        .map((tab) => {
          const match = /^Terminal (\d+)$/.exec(tab.title)
          return match ? Number(match[1]) : 0
        }),
    ) + 1
    const sessionId = `${TERMINAL_TAB_PREFIX}${createLocalTerminalRuntimeId()}`
    set({
      tabs: [...tabs, { sessionId, title: `Terminal ${nextIndex}`, type: 'terminal', status: 'idle', terminalCwd: cwd, terminalRuntimeId }],
      activeTabId: sessionId,
    })
    get().saveTabs()
    return sessionId
  },

  openSubagentTab: (sourceSessionId, toolUseId, title = 'SubAgent', taskId, returnTabId) => {
    const tabId = `${SUBAGENT_TAB_PREFIX}${sourceSessionId}__${toolUseId}`
    const { tabs } = get()
    const existing = tabs.find((tab) => tab.sessionId === tabId)
    const tab: Tab = {
      sessionId: tabId,
      title,
      type: 'subagent',
      status: 'idle',
      sourceSessionId,
      subagentToolUseId: toolUseId,
      ...(taskId ? { subagentTaskId: taskId } : {}),
      ...(returnTabId ? { returnTabId } : {}),
    }

    set({
      tabs: existing
        ? tabs.map((current) => current.sessionId === tabId ? tab : current)
        : [...tabs, tab],
      activeTabId: tabId,
    })
    get().saveTabs()
    return tabId
  },

  returnFromSubagent: (tabId) => {
    const tab = get().tabs.find((current) => current.sessionId === tabId)
    if (tab?.type !== 'subagent') return

    const returnTabId = tab.returnTabId ?? tab.sourceSessionId
    if (returnTabId && get().tabs.some((current) => current.sessionId === returnTabId)) {
      get().setActiveTab(returnTabId)
    }
    get().closeTab(tabId)
  },

  openTeamWorkbenchTab: (leadSessionId, title = t('agentTeams.name')) => {
    const tabId = `${TEAM_TAB_PREFIX}${leadSessionId}`
    const { tabs } = get()
    const tab: Tab = {
      sessionId: tabId,
      title,
      type: 'team',
      status: 'idle',
      teamLeadSessionId: leadSessionId,
      sourceSessionId: leadSessionId,
    }

    set({
      tabs: tabs.some((current) => current.sessionId === tabId)
        ? tabs.map((current) => current.sessionId === tabId ? tab : current)
        : [...tabs, tab],
      activeTabId: tabId,
    })
    get().saveTabs()
    return tabId
  },

  returnFromTeamWorkbench: (tabId) => {
    if (get().activeTabId !== tabId) return
    const tab = get().tabs.find((current) => current.sessionId === tabId)
    if (tab?.type !== 'team') return

    if (tab.sourceSessionId && get().tabs.some((current) => current.sessionId === tab.sourceSessionId)) {
      get().setActiveTab(tab.sourceSessionId)
    }
    get().closeTab(tabId)
  },

  openTeamMemberTab: (leadSessionId, agentId, title = 'Agent', returnTabId, incarnationId) => {
    const tabId = teamMemberSessionId(agentId, incarnationId)
    const { tabs, activeTabId } = get()
    const resolvedReturnTabId = returnTabId ?? (
      activeTabId && tabs.some((tab) => tab.sessionId === activeTabId && tab.type === 'team')
        ? activeTabId
        : `${TEAM_TAB_PREFIX}${leadSessionId}`
    )
    const tab: Tab = {
      sessionId: tabId,
      title,
      type: 'team-member',
      status: 'idle',
      sourceSessionId: leadSessionId,
      teamLeadSessionId: leadSessionId,
      teamMemberAgentId: agentId,
      teamIncarnationId: incarnationId,
      returnTabId: resolvedReturnTabId,
    }

    const origin = tabViews.get(resolvedReturnTabId)
    set({
      tabs: tabs.some((current) => current.sessionId === tabId)
        ? tabs.map((current) => current.sessionId === tabId ? tab : current)
        : [...tabs, tab],
      activeTabId: tabId,
    })
    const memberView = tabViews.get(tabId)
    if (memberView) {
      memberView.origin = origin && { openedAt: origin.openedAt, owner: connectionSignal() }
    }
    get().saveTabs()
    return tabId
  },

  returnFromTeamMember: (tabId) => {
    const { tabs, activeTabId } = get()
    if (activeTabId !== tabId) return
    const tab = tabs.find((current) => current.sessionId === tabId)
    if (tab?.type !== 'team-member') return

    const target = tabs.find(current => current.sessionId === tab.returnTabId)
    if (target) {
      const view = tabViews.get(target.sessionId)
      const origin = tabViews.get(tabId)?.origin
      if (view && origin?.openedAt === view.openedAt && target.type === 'team' &&
          target.teamLeadSessionId === tab.teamLeadSessionId) {
        view.returningMember = { tab, owner: origin.owner }
      }
      get().setActiveTab(target.sessionId)
    } else if (tab.teamLeadSessionId) {
      get().openTeamWorkbenchTab(tab.teamLeadSessionId)
    }
    get().closeTab(tabId)
  },

  closeTab: (sessionId) => {
    const { tabs, activeTabId, pendingRestore } = get()
    const index = tabs.findIndex((t) => t.sessionId === sessionId)
    if (index < 0) return

    const newTabs = tabs.filter((t) => t.sessionId !== sessionId)
    if (activeTabId === sessionId) {
      const next = newTabs[index] ?? newTabs[newTabs.length - 1]
      set({ tabs: newTabs, ...tabSelection(next?.sessionId ?? null, pendingRestore) })
    } else {
      set({ tabs: newTabs })
    }
    get().saveTabs()
    const closedTab = tabs[index]
    if (closedTab?.type === 'session') {
      get().rememberClosedSessionTab({ sessionId: closedTab.sessionId, title: closedTab.title })
    }
    if (closedTab?.type === 'terminal') {
      destroyTerminalRuntime(closedTab.terminalRuntimeId ?? closedTab.sessionId)
    }
    dropVirtualHeightSession(sessionId)
  },

  noteDraftInput: () => {
    const pending = get().pendingRestore
    if (pending?.initialDraft && !pending.draftEdited && pending.workspace === getPhoneWorkspace()) {
      set({ pendingRestore: { ...pending, draftEdited: true } })
    }
  },

  setActiveTab: (sessionId) => {
    const pending = get().pendingRestore
    if (sessionId === null && pending?.workspace === null) {
      // Selecting New Session explicitly owns focus, even before the first edit.
      const selectedDraftRevision = useUIStore.getState().newSessionDraft?.revision
      set({ activeTabId: null, pendingRestore: { ...pending, selectedDraftRevision } })
    } else {
      set(tabSelection(sessionId, pending))
    }
    get().saveTabs()
  },

  updateTabTitle: (sessionId, title) => {
    if (!get().tabs.some(tab => tab.sessionId === sessionId && tab.title !== title)) return
    set((s) => ({
      tabs: s.tabs.map((t) => (t.sessionId === sessionId ? { ...t, title } : t)),
    }))
    get().saveTabs()
  },

  updateTabStatus: (sessionId, status) => {
    if (!get().tabs.some(tab => tab.sessionId === sessionId && tab.status !== status)) return
    set((s) => ({
      tabs: s.tabs.map((t) => (t.sessionId === sessionId ? { ...t, status } : t)),
    }))
  },

  replaceTabSession: (oldSessionId, newSessionId) => {
    const { activeTabId } = get()
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.sessionId === oldSessionId ? { ...t, sessionId: newSessionId } : t,
      ),
      activeTabId: activeTabId === oldSessionId ? newSessionId : activeTabId,
    }))
    get().saveTabs()
  },

  moveTab: (fromIndex, toIndex) => {
    if (fromIndex === toIndex) return
    const { tabs } = get()
    if (fromIndex < 0 || fromIndex >= tabs.length || toIndex < 0 || toIndex >= tabs.length) return
    const newTabs = [...tabs]
    const [moved] = newTabs.splice(fromIndex, 1)
    newTabs.splice(toIndex, 0, moved!)
    set({ tabs: newTabs })
    get().saveTabs()
  },

  takeClosedSessionTab: () => {
    const { closedSessionTabs } = get()
    const last = closedSessionTabs[closedSessionTabs.length - 1]
    if (!last) return null
    set({ closedSessionTabs: closedSessionTabs.slice(0, -1) })
    return last
  },

  rememberClosedSessionTab: (tab) => {
    if (deletedSessionIds.has(tab.sessionId)) return
    set((s) => ({
      closedSessionTabs: [
        ...s.closedSessionTabs.filter((closed) => closed.sessionId !== tab.sessionId),
        tab,
      ].slice(-MAX_CLOSED_SESSION_TABS),
    }))
  },

  markSessionsDeleted: (sessionIds) => {
    for (const sessionId of sessionIds) deletedSessionIds.add(sessionId)
    const { closedSessionTabs, pendingRestore } = get()
    if (closedSessionTabs.some(tab => deletedSessionIds.has(tab.sessionId))) {
      set({ closedSessionTabs: closedSessionTabs.filter(tab => !deletedSessionIds.has(tab.sessionId)) })
    }
    if (pendingRestore && pendingRestore.workspace === getPhoneWorkspace()) {
      const openTabs = pendingRestore.openTabs.filter(tab => !deletedSessionIds.has(tab.sessionId))
      if (openTabs.length === pendingRestore.openTabs.length) return
      set({ pendingRestore: { ...pendingRestore, openTabs } })
      get().saveTabs()
    }
  },

  saveTabs: () => {
    const { tabs, activeTabId, pendingRestore } = get()
    const workspace = getPhoneWorkspace()
    const pending = pendingRestore?.workspace === workspace ? pendingRestore : null
    // Manual opens own subsequent closes, even if reading or writing storage fails.
    const liveIds = pending && new Set(tabs.map(tab => tab.sessionId))
    const retained = pending?.openTabs.filter(tab => !liveIds?.has(tab.sessionId)) ?? []
    const retainedActive = retained.find(tab => tab.sessionId === pending?.activeTabId) ?? retained[0]
    if (pending && retained.length !== pending.openTabs.length) {
      set({ pendingRestore: { ...pending, openTabs: retained } })
    }
    const persistableTabs = tabs.filter((tab) => (
      tab.type !== 'terminal' &&
      tab.type !== 'workbench' &&
      tab.type !== 'subagent' &&
      tab.type !== 'team' &&
      tab.type !== 'team-member'
    ))
    const activeTab = tabs.find((tab) => tab.sessionId === activeTabId)
    // Detached views (workbench, team) restore to the session they were spun
    // out of rather than to a stale synthetic tab id.
    const detachedOrigin = (
      activeTab?.type === 'workbench' ||
      activeTab?.type === 'team' ||
      activeTab?.type === 'team-member'
    )
      ? activeTab.sourceSessionId
      : undefined
    const persistedActiveTabId = activeTabId && persistableTabs.some((tab) => tab.sessionId === activeTabId)
      ? activeTabId
      : detachedOrigin && persistableTabs.some((tab) => tab.sessionId === detachedOrigin)
        ? detachedOrigin
        : (persistableTabs[0]?.sessionId ?? null)
    try {
      const saved = readSavedTabs()
      if (saved === undefined) return
      const previous = new Map<string, PersistedTab>()
      for (const tab of saved?.openTabs ?? []) {
        if (!tab || typeof tab.sessionId !== 'string') continue
        const normalized = normalizeLegacyPersistedTab(tab)
        if (!normalized) continue
        const special = getPersistentSpecialTabType(normalized)
        const id = special ? PERSISTENT_SPECIAL_TAB_IDS[special] : normalized.sessionId
        if (!previous.has(id)) previous.set(id, tab)
      }
      // Only project tab records into storage. The pending workspace stays in memory.
      const keepHome = workspace && activeTabId === null && (!pending || pending.activeTabId === null)
      const data: TabPersistence = {
        ...saved,
        openTabs: [
          ...retained.map(tab => previous.get(tab.sessionId) ?? tab),
          ...persistableTabs.map(({ sessionId, title, type }) => ({
            ...tabExtensions(previous.get(sessionId) ?? {}), sessionId, title, type,
          })),
        ],
        activeTabId: keepHome ? null : persistedActiveTabId ?? retainedActive?.sessionId ?? null,
      }
      localStorage.setItem(TAB_STORAGE_KEY, JSON.stringify(data))
    } catch (error) {
      console.error('[tabs] Saving tabs failed:', error)
      if (!useUIStore.getState().toasts.some((toast) => toast.message === t('tabs.saveFailed'))) {
        useUIStore.getState().addToast({
          type: 'error',
          message: t('tabs.saveFailed'),
          action: { label: t('common.retry'), onClick: () => get().saveTabs() },
        })
      }
    }
  },

  restoreTabs: async () => {
    const signal = connectionSignal()
    const workspace = getPhoneWorkspace()
    const requestId = ++restoreRequestId
    const isCurrent = () => !signal.aborted && getPhoneWorkspace() === workspace && requestId === restoreRequestId
    try {
      const restoreStartedWith = get()
      const retry = restoreStartedWith.pendingRestore?.workspace === workspace ? restoreStartedWith.pendingRestore : null
      const runtimeSelections = useSessionRuntimeStore.getState().selections
      const restoreStillCurrent = () => {
        if (!isCurrent()) return false
        const current = get()
        // An explicit retry merges with live edits. Initial launch still yields to navigation.
        if (retry) return current.pendingRestore !== null
        return current.tabs === restoreStartedWith.tabs &&
          current.activeTabId === restoreStartedWith.activeTabId
      }
      // Opting out of restore leaves the saved tabs in place, so turning it
      // back on brings back the tabs of the last run rather than nothing.
      if (!readTabBehavior().restoreOnLaunch) return
      const parsed = retry ?? readSavedTabs()
      if (!parsed) return
      if (parsed.openTabs.some((tab) => (
        !tab || typeof tab.sessionId !== 'string' || typeof tab.title !== 'string'
      ))) throw new Error('Invalid saved tabs')
      const data: PendingRestore = {
        ...(retry ?? { workspace, initialDraft: workspace?.draftSessionId ? undefined : workspace?.newDraft }),
        openTabs: parsed.openTabs.flatMap((tab) => {
          const normalized = normalizeLegacyPersistedTab(tab)
          if (!normalized) return []
          const special = getPersistentSpecialTabType(normalized)
          return special ? [{ ...normalized, sessionId: PERSISTENT_SPECIAL_TAB_IDS[special], type: special }] : [normalized]
        }),
        activeTabId: parsed.activeTabId === null ? null : normalizeLegacyActiveTabId(parsed.activeTabId) ?? undefined,
      }
      const activeTab = parsed.openTabs.find(tab => tab.sessionId === parsed.activeTabId)
      const special = activeTab && getPersistentSpecialTabType(activeTab)
      if (special) data.activeTabId = PERSISTENT_SPECIAL_TAB_IDS[special]
      if (data.openTabs.length === 0) {
        if (retry) {
          set({ pendingRestore: null })
          return
        }
        if (parsed.openTabs.length && Object.keys(parsed).every(key => key === 'openTabs' || key === 'activeTabId')) {
          localStorage.removeItem(TAB_STORAGE_KEY)
        }
        return
      }

      set({ pendingRestore: data })
      const { sessions } = await sessionsApi.list({ limit: 200 }, { signal })
      if (!restoreStillCurrent()) return
      const sessionsById = new Map(sessions.map((session) => [session.id, session]))
      const missingIds = new Set<string>()
      const phoneLookups = new Set(workspace?.recoverableSessionIds().filter(id => !sessionsById.has(id)))
      const stillRecoverable = (id: string) => !phoneLookups.has(id) || !!workspace?.recoverableSessionIds().includes(id)
      const stillPending = (sessionId: string) => {
        const pending = get().pendingRestore
        return stillRecoverable(sessionId) &&
          (pending === data || !!pending?.openTabs.some(tab => getPersistedSessionId(tab) === sessionId))
      }
      // The recent page cannot prove an old saved tab was deleted. Resolve
      // only missing saved ids, sequentially so large tab sets stay bounded.
      for (const tab of data.openTabs) {
        const sessionId = getPersistedSessionId(tab)
        if (!sessionId || sessionsById.has(sessionId) || missingIds.has(sessionId)) continue
        if (!stillPending(sessionId)) continue
        try {
          const session = await getRestorableSession(sessionId, signal, () => restoreStillCurrent() && stillPending(sessionId))
          if (!restoreStillCurrent()) return
          if (!stillPending(sessionId)) continue
          sessionsById.set(sessionId, session)
        } catch (error) {
          if (!restoreStillCurrent()) return
          if (!stillPending(sessionId)) continue
          if (error instanceof ApiError && error.status === 404) {
            missingIds.add(sessionId)
          } else {
            // Keep persisted tabs intact on a timeout or unavailable server.
            throw error
          }
        }
      }

      // Avoid the sessionStore -> tabStore static import cycle. There must
      // be no await between reconciliation and activating the restored tabs.
      const { useSessionStore, reconcileSessionSnapshots } = await import('./sessionStore')
      if (!restoreStillCurrent()) return
      const pending = get().pendingRestore
      if (!pending) return
      const recentSessions = reconcileSessionSnapshots(sessions, useSessionStore.getState().sessions)
      for (const session of recentSessions) sessionsById.set(session.id, session)
      // A queue can drain while a different saved tab is still being read.
      const openTabs = pending.openTabs.filter(tab => stillRecoverable(tab.sessionId))
      const restoredSessionIds = new Set(openTabs.flatMap((tab) => {
        const id = getPersistedSessionId(tab)
        return id ? [id] : []
      }))
      // A saved tab can be in this recent page but outside the sidebar's six
      // rows. Every restored chat needs metadata before activation and must
      // retain it across sidebar refreshes; unrelated recent rows stay bounded.
      const restoredSessions = [...restoredSessionIds].flatMap((id) => {
        const session = sessionsById.get(id)
        return session ? [session] : []
      })
      const hydrated = useSessionStore.getState().hydrateHistoricalSessions(restoredSessions, runtimeSelections)
      for (const session of hydrated) sessionsById.set(session.id, session)
      useSessionRuntimeStore.getState().syncFromSessions(recentSessions, runtimeSelections)

      const validTabs: Tab[] = openTabs
        .filter((t) => {
          // Special tabs are always valid
          if (getPersistentSpecialTabType(t)) return true
          const sessionId = getPersistedSessionId(t)
          return sessionId !== null && sessionsById.has(sessionId)
        })
        .map((t) => {
          const specialType = getPersistentSpecialTabType(t)
          if (specialType) {
            return { sessionId: PERSISTENT_SPECIAL_TAB_IDS[specialType], title: t.title, type: specialType, status: 'idle' as const }
          }
          return {
            sessionId: t.sessionId,
            title: sessionsById.get(t.sessionId)?.title || t.title,
            type: 'session' as const,
            status: 'idle' as const,
          }
        })

      const uniqueTabs = validTabs.filter((tab, index) => validTabs.findIndex(other => other.sessionId === tab.sessionId) === index)
      if (uniqueTabs.length === 0) {
        // A restore attempt is not permission to discard the last saved layout.
        // Keep it available for another attempt, even if every lookup was 404.
        if (restoredSessionIds.size > 0) {
          throw new Error('Saved sessions are unavailable')
        }
        set({ pendingRestore: null })
        return
      }

      const activeId = uniqueTabs.find(tab => tab.sessionId === data.activeTabId)?.sessionId ?? uniqueTabs[0]!.sessionId
      const { tabs: live, activeTabId } = get()
      const liveIds = new Set(live.map(tab => tab.sessionId))
      const keepHome = activeTabId === null && ((workspace && pending.activeTabId === null) || draftKeepsFocus(pending))
      set({
        tabs: [...uniqueTabs.filter(tab => !liveIds.has(tab.sessionId)), ...live],
        activeTabId: activeTabId ?? (keepHome ? null : activeId),
        pendingRestore: null,
      })
      // Editing the composer can select Home without a tab navigation.
      if (workspace && keepHome && pending.activeTabId !== null && isCurrent()) get().saveTabs()
    } catch (error) {
      if (!isCurrent() || (error instanceof DOMException && error.name === 'AbortError')) return
      console.error('[tabs] Restoring tabs failed:', error)
      useUIStore.getState().addToast({
        type: 'error',
        message: t('tabs.restoreFailed'),
        action: {
          label: t('common.retry'),
          onClick: () => { if (isCurrent()) void get().restoreTabs() },
        },
      })
    } finally {
      if (requestId === restoreRequestId && workspace !== getPhoneWorkspace() && get().pendingRestore?.workspace === workspace) {
        set({ pendingRestore: null })
      }
    }
  },
}))

// A pending layout is merged with live tabs on save or retry. Only the
// connection that supplied its session metadata can complete that merge.
subscribeConnection(() => {
  deletedSessionIds.clear()
  recoveryReads.clear()
  if (useTabStore.getState().pendingRestore) useTabStore.setState({ pendingRestore: null })
})

// When each open tab was last on screen in this run. Kept beside the store for
// the life of the page, so anything reading it (the tab limit) can come and go
// without losing the order, and pruned as tabs close.
export type TabLifetime = { readonly openedAt: number }
type TabView = TabLifetime & {
  lastViewedAt: number
  origin?: { openedAt: number; owner: AbortSignal }
  returningMember?: { tab: Tab; owner: AbortSignal }
}
let viewClock = 0
const tabViews = new Map<string, TabView>()
useTabStore.subscribe((state, previous) => {
  if (state.activeTabId !== previous.activeTabId) {
    const now = ++viewClock
    const previousView = previous.activeTabId && tabViews.get(previous.activeTabId)
    if (previousView) delete previousView.returningMember
    if (state.activeTabId) {
      const view = tabViews.get(state.activeTabId)
      if (view) view.lastViewedAt = now
      else tabViews.set(state.activeTabId, { openedAt: now, lastViewedAt: now })
    }
  }
  if (state.tabs === previous.tabs) return
  const openIds = new Set(state.tabs.map((tab) => tab.sessionId))
  for (const tabId of tabViews.keys()) {
    if (!openIds.has(tabId)) tabViews.delete(tabId)
  }
})

/** Includes navigation to and from home, where there is no tab lifetime. */
export function getTabNavigationVersion(): number {
  return viewClock
}

/** Larger is more recent; 0 for a tab not shown since the page loaded. */
export function getTabLastViewed(tabId: string): number {
  return tabViews.get(tabId)?.lastViewedAt ?? 0
}

/** Stable across title and status updates. A reopened tab gets a new identity. */
export function getTabLifetime(tabId: string): TabLifetime | undefined {
  return tabViews.get(tabId)
}

export function takeReturningTeamMember(tabId: string): Tab | undefined {
  const view = tabViews.get(tabId)
  if (!view?.returningMember || useTabStore.getState().activeTabId !== tabId) return
  const { tab, owner } = view.returningMember
  delete view.returningMember
  if (!owner.aborted) return tab
}
