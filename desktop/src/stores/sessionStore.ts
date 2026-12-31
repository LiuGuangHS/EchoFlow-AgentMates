import { create } from 'zustand'
import { isPhoneWorkspaceSession } from '../../../src/shared/phoneWorkspace'
import {
  sessionsApi,
  type BatchDeleteSessionsResponse,
  type BranchSessionResponse,
  type CreateSessionRequest,
  type ProjectSessionHistoryParams,
  type ProjectSessionHistoryResponse,
  type SidebarTeamReview,
} from '../api/sessions'
import { ApiError } from '../api/client'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { wsManager } from '../api/websocket'
import { newSessionExpertise, useExpertiseStore } from './expertiseStore'
import { useSessionCliRuntimeStore, usesBundledCli } from './sessionCliRuntimeStore'
import { useSessionRuntimeStore } from './sessionRuntimeStore'
import { useSettingsStore } from './settingsStore'
import { getRestorableSession, getTabNavigationVersion, useTabStore } from './tabStore'
import type { LocalIndexStatus, SessionListItem } from '../types/session'
import type { PermissionMode } from '../types/settings'
import type { RuntimeSelection } from '../types/runtime'
import { isPlaceholderSessionTitle } from '../lib/sessionTitle'
import { invalidateRecentProjectsCache } from '../lib/recentProjectsCache'
import { releaseWorkspaceSession } from '../lib/workspace/releaseSession'
import { useWorkspaceChatContextStore } from './workspaceChatContextStore'
import { getPhoneWorkspace } from '../lib/phoneWorkspace'
import { isDesktopRuntime } from '../lib/desktopRuntime'
import { SIDEBAR_PROJECT_SESSION_PREVIEW_LIMIT } from '../lib/sessionListPagination'

const PROJECT_HISTORY_PAGE_SIZE = 50

export type ProjectHistoryState = {
  isLoading: boolean
  error: string | null
  initialized: boolean
  hasMore: boolean
  nextCursor: string | null
  sessionIds: Set<string>
  excludedSessionIds?: Set<string>
  requestId: number
}
type RecentProjectBoundary = { beforeModifiedAt: string; beforeId: string }

export type CreateSessionOptions = Omit<CreateSessionRequest, 'workDir'> & {
  /** Local preference key when the chosen workDir is a subdirectory or an alias. */
  projectKey?: string
}

type BranchSessionResult = Pick<BranchSessionResponse, 'sessionId' | 'title' | 'workDir'>

// A trip to another tab and back ends the visit even if React skips the intermediate render.
export function captureBranchTabVisit(sessionId: string) {
  if (useTabStore.getState().activeTabId !== sessionId) return
  const owner = connectionSignal()
  const visit = getTabNavigationVersion()
  return () => !owner.aborted && getTabNavigationVersion() === visit
}

export type ArchiveSessionsFailure = { id: string; error: unknown }
export type ArchiveSessionsResult = { successes: string[]; failures: ArchiveSessionsFailure[] }

type SessionStore = {
  sessions: SessionListItem[]
  archivedSessionIds: ReadonlySet<string>
  teamReviews: SidebarTeamReview[]
  activeSessionId: string | null
  isLoading: boolean
  error: string | null
  indexStatus: LocalIndexStatus | null
  sessionListRequestId: number
  isBatchMode: boolean
  selectedSessionIds: Set<string>
  historicalSessionIds: Set<string>
  recentSessionIds: Set<string>
  recentProjectBoundaries: Record<string, RecentProjectBoundary>
  projectSessionTotals: Record<string, number>
  projectArchivedTotals: Record<string, number>
  projectHistory: Record<string, ProjectHistoryState>

  fetchSessions: (project?: string) => Promise<void>
  loadMoreProjectSessions: (projectRoot: string) => Promise<void>
  releaseProjectHistory: (projectRoot: string) => void
  hydrateHistoricalSessions: (sessions: SessionListItem[], runtimeSelections?: Record<string, RuntimeSelection>) => SessionListItem[]
  openHistoricalSession: (session: SessionListItem, runtimeSelections?: Record<string, RuntimeSelection>) => void
  createSession: (workDir?: string, options?: CreateSessionOptions) => Promise<string>
  branchSession: (
    sourceSessionId: string,
    targetMessageId: string,
    options?: { title?: string },
  ) => Promise<BranchSessionResult>
  deleteSession: (id: string, mode?: 'placeholder') => Promise<void>
  applySessionDeletion: (id: string, mode?: 'placeholder') => void
  deleteSessions: (ids: string[]) => Promise<BatchDeleteSessionsResponse>
  enterBatchMode: () => void
  exitBatchMode: () => void
  toggleSessionSelected: (id: string) => void
  selectSessions: (ids: string[]) => void
  deselectSessions: (ids: string[]) => void
  clearSessionSelection: () => void
  renameSession: (id: string, title: string) => Promise<void>
  setSessionArchived: (id: string, archived: boolean) => Promise<void>
  /** Archives or restores each id in order and refreshes the list once. */
  setSessionsArchived: (ids: string[], archived: boolean) => Promise<ArchiveSessionsResult>
  updateSessionTitle: (id: string, title: string) => void
  updateSessionMessageCount: (id: string, messageCount: number) => void
  updateSessionWorkDir: (id: string, workDir: string) => void
  updateSessionPermissionMode: (id: string, mode: PermissionMode) => void
  setActiveSession: (id: string | null) => void
}

let fetchSessionsRequestId = 0
let projectHistoryRequestId = 0
const projectHistoryRequests = new Map<string, {
  controller: AbortController
  requestId: number
  excludedSessionIds: Set<string>
}>()
// The local index can lag the create response by one refresh. Keep explicit
// ids from that response until the list has observed them at least once.
const pendingCreatedSessionIds = new Set<string>()
// Title notifications and collaboration tool results can arrive before the
// session-list projection has observed a newly-created transcript. Remember
// those authoritative names so a later stale `Untitled Session` row cannot
// erase them while the local index reconciles.
const pendingSessionTitles = new Map<string, string>()
const pendingSessionWorkDirs = new Map<string, string>()

export const useSessionStore = create<SessionStore>((set, get) => ({
  sessions: [],
  archivedSessionIds: new Set(),
  teamReviews: [],
  activeSessionId: null,
  isLoading: false,
  error: null,
  indexStatus: null,
  sessionListRequestId: 0,
  isBatchMode: false,
  selectedSessionIds: new Set(),
  historicalSessionIds: new Set(),
  recentSessionIds: new Set(),
  recentProjectBoundaries: {},
  projectSessionTotals: {},
  projectArchivedTotals: {},
  projectHistory: {},

  fetchSessions: async (project?: string) => {
    const owner = connectionSignal()
    const requestId = ++fetchSessionsRequestId
    const workspace = getPhoneWorkspace()
    const isCurrent = () => !owner.aborted && requestId === get().sessionListRequestId && workspace === getPhoneWorkspace()
    const runtimeSelections = useSessionRuntimeStore.getState().selections
    let recoverableIds: Set<string> | undefined
    // A failed refresh must not clear the list or surface a banner. The sidebar
    // polls this endpoint, so painting the failure and clearing it on the next
    // attempt makes the whole pane flicker.
    set({ isLoading: true, sessionListRequestId: requestId })
    try {
      const response = await sessionsApi.list(buildSessionListParams(project))
      if (!isCurrent()) return
      const raw = response.sessions
      const archivedIds = response.archivedSessionIds ? new Set(response.archivedSessionIds) : null
      const teamReviews: SidebarTeamReview[] = []
      const reviewSessions: SessionListItem[] = []
      if (!project && response.teamReviews?.length) {
        const previews = new Map(raw.map(session => [session.id, session]))
        for (const review of response.teamReviews) {
          const id = review.sessionId
          if (archivedIds?.has(id) || (workspace && !isPhoneWorkspaceSession(id))) continue
          const row = previews.get(id) ?? review.session
          if (!row || row.id !== id || row.archived) continue
          teamReviews.push(review)
          if (!previews.has(id)) reviewSessions.push(row)
        }
      }
      const listed = reviewSessions.length ? [...raw, ...reviewSessions] : raw
      const indexStatus = response.index ?? null
      if (workspace) {
        recoverableIds = new Set(workspace.recoverableSessionIds().filter(id =>
          isPhoneWorkspaceSession(id) && !archivedIds?.has(id)))
      }
      useSessionRuntimeStore.getState().syncFromSessions(listed, runtimeSelections)
      let syncedSessions: SessionListItem[] = []
      set((state) => {
        if (!isCurrent()) return state
        const openSessionIds = getOpenSessionIds()
        const projectSessionIds = getProjectHistorySessionIds(state.projectHistory)
        const historicalSessionIds = new Set([...state.historicalSessionIds]
          .filter((id) => openSessionIds.has(id)))
        // Off-page leads stay reachable until the next snapshot without moving the preview cursor.
        for (const session of reviewSessions) historicalSessionIds.add(session.id)
        // A closed phone tab can still own a first turn or queue. Keep the
        // original row without advancing the recent page's history cursor.
        if (recoverableIds?.size) {
          for (const { id } of state.sessions) if (recoverableIds.has(id)) historicalSessionIds.add(id)
        }
        const retainedSessions = state.sessions.filter((session) => (
          !state.historicalSessionIds.has(session.id) || historicalSessionIds.has(session.id) ||
          projectSessionIds.has(session.id) || pendingCreatedSessionIds.has(session.id)
        )).map((session) => archivedIds && Boolean(session.archived) !== archivedIds.has(session.id)
          ? { ...session, archived: archivedIds.has(session.id) }
          : session)
        const incomingSessions = reconcilePendingCreatedSessions(listed, retainedSessions)
        const incomingIds = new Set(incomingSessions.map((session) => session.id))
        const retainedHistory = retainedSessions.filter((session) => (
          (historicalSessionIds.has(session.id) || projectSessionIds.has(session.id)) && !incomingIds.has(session.id)
        ))
        const sessions = mergeSessionList(
          shouldRetainRenderedSessions(indexStatus)
            ? [...incomingSessions, ...retainedSessions]
            : [...incomingSessions, ...retainedHistory],
          state.sessions,
        )
        syncedSessions = sessions
        return {
          sessions,
          archivedSessionIds: archivedIds ?? state.archivedSessionIds,
          teamReviews,
          historicalSessionIds,
          recentSessionIds: new Set([
            ...(shouldRetainRenderedSessions(indexStatus) ? state.recentSessionIds : []),
            ...raw.map((session) => session.id),
          ]),
          recentProjectBoundaries: shouldRetainRenderedSessions(indexStatus) ? {} : buildRecentProjectBoundaries(raw),
          projectSessionTotals: response.projects
            ? Object.fromEntries(response.projects.map((project) => [project.projectRoot, project.total]))
            : {},
          projectArchivedTotals: response.projects
            ? Object.fromEntries(response.projects.map((project) => [project.projectRoot, project.archivedTotal ?? 0]))
            : {},
          indexStatus,
          isLoading: indexStatus?.state === 'building' && sessions.length === 0,
        }
      })
      if (isCurrent()) syncOpenSessionTabTitles(syncedSessions)
    } catch (err) {
      if (!isCurrent()) return
      console.error('[session-list] refresh failed', err)
      set({ isLoading: false })
    }

    // A saved queue is reachable even without a saved layout or a working index.
    // Resolve only missing ids, sequentially, without opening a tab or sending.
    if (!workspace || !isCurrent()) return
    const missing = recoverableIds ?? new Set(workspace.recoverableSessionIds().filter(isPhoneWorkspaceSession))
    if (!missing.size) return
    for (const { id } of get().sessions) missing.delete(id)
    for (const id of missing) {
      if (!isCurrent()) return
      const stillPending = () => isCurrent() && workspace.recoverableSessionIds().includes(id)
      if (!stillPending()) continue
      let session: SessionListItem
      try {
        session = await getRestorableSession(id, owner, stillPending)
      } catch {
        // Retry this id on a later refresh, without hiding the rest of the queue.
        continue
      }
      if (!session.archived && stillPending()) {
        get().hydrateHistoricalSessions([session], runtimeSelections)
      }
    }
  },

  loadMoreProjectSessions: async (projectRoot) => {
    if (!projectRoot) return
    const previous = get().projectHistory[projectRoot]
    if (previous?.isLoading || (previous?.initialized && !previous.hasMore)) return
    const requestId = ++projectHistoryRequestId
    const controller = new AbortController()
    const request = { controller, requestId, excludedSessionIds: new Set(previous?.excludedSessionIds) }
    projectHistoryRequests.set(projectRoot, request)
    set((state) => ({
      projectHistory: {
        ...state.projectHistory,
        [projectRoot]: {
          ...(previous ?? {
            initialized: false,
            hasMore: true,
            nextCursor: null,
            sessionIds: new Set<string>(),
          }),
          isLoading: true,
          error: null,
          requestId,
        },
      },
    }))
    // Publishing loading, cursor resets or results can synchronously release
    // this project or switch connections before the next side effect.
    const currentPage = () => {
      const page = get().projectHistory[projectRoot]
      return !controller.signal.aborted && page?.requestId === requestId ? page : undefined
    }
    const cursor = previous?.nextCursor
    try {
      if (!currentPage()) return
      let response: ProjectSessionHistoryResponse
      try {
        response = await sessionsApi.listProjectHistory(
          cursor
            ? { projectRoot, limit: PROJECT_HISTORY_PAGE_SIZE, cursor }
            : initialProjectHistoryParams(projectRoot, get()),
          { signal: controller.signal },
        )
      } catch (error) {
        const history = currentPage()
        if (!history) return
        if (!cursor || !(error instanceof ApiError) || error.status !== 409) throw error
        // Snapshot cursors can expire. Restart once, keeping visible rows and
        // discarding the expired cursor even if the replacement request fails.
        set((state) => ({
          projectHistory: {
            ...state.projectHistory,
            [projectRoot]: { ...history, nextCursor: null, initialized: false, hasMore: true },
          },
        }))
        if (!currentPage()) return
        response = await sessionsApi.listProjectHistory(initialProjectHistoryParams(projectRoot, get()), { signal: controller.signal })
      }
      if (!currentPage()) return
      const incoming = reconcileSessionSnapshots(
        response.sessions.filter((session) => !request.excludedSessionIds.has(session.id)),
        get().sessions,
      )
      set((state) => {
        const history = state.projectHistory[projectRoot]
        if (history?.requestId !== requestId) return state
        return {
          sessions: mergeSessionList([...incoming, ...state.sessions], state.sessions),
          projectHistory: {
            ...state.projectHistory,
            [projectRoot]: {
              ...history,
              sessionIds: new Set([...history.sessionIds, ...incoming.map((session) => session.id)]),
              nextCursor: response.nextCursor,
              hasMore: response.nextCursor !== null,
              initialized: true,
              isLoading: false,
              error: null,
            },
          },
        }
      })
      if (currentPage()) syncOpenSessionTabTitles(incoming)
    } catch (error) {
      const history = currentPage()
      if (!history) return
      set((state) => ({
        projectHistory: {
          ...state.projectHistory,
          [projectRoot]: { ...history, isLoading: false, error: error instanceof Error ? error.message : String(error) },
        },
      }))
    } finally {
      if (projectHistoryRequests.get(projectRoot) === request) projectHistoryRequests.delete(projectRoot)
    }
  },

  releaseProjectHistory: (projectRoot) => {
    projectHistoryRequests.get(projectRoot)?.controller.abort()
    projectHistoryRequests.delete(projectRoot)
    set((state) => {
      const history = state.projectHistory[projectRoot]
      if (!history) return state
      const { [projectRoot]: _released, ...projectHistory } = state.projectHistory
      const openSessionIds = getOpenSessionIds()
      const historicalSessionIds = new Set([
        ...state.historicalSessionIds,
        ...[...history.sessionIds].filter((id) => openSessionIds.has(id)),
      ])
      const remainingProjectIds = getProjectHistorySessionIds(projectHistory)
      return {
        projectHistory,
        historicalSessionIds,
        sessions: state.sessions.filter((session) => (
          !history.sessionIds.has(session.id) || state.recentSessionIds.has(session.id) ||
          remainingProjectIds.has(session.id) || historicalSessionIds.has(session.id) ||
          pendingCreatedSessionIds.has(session.id)
        )),
      }
    })
  },

  hydrateHistoricalSessions: (snapshots, runtimeSelections) => {
    if (snapshots.length === 0) return []
    const { sessions, recentSessionIds, historicalSessionIds } = get()
    const selected = reconcileSessionSnapshots(snapshots, sessions)
    const selectedIds = new Set(selected.map((session) => session.id))
    const archivedIds = new Set(selected.filter(session => session.archived).map(session => session.id))
    // Recent rows and opened history already went through runtime sync. A
    // cached click cannot confirm or replace a later choice. Project pages
    // hydrate on first open, and fresh reads carry their own request snapshot.
    const runtime = useSessionRuntimeStore.getState()
    const toSync = runtimeSelections ? selected : selected.filter(session => {
      if (!runtime.selections[session.id]) return true
      if (!recentSessionIds.has(session.id) && !historicalSessionIds.has(session.id)) return true
      const current = sessions.find(item => item.id === session.id)
      return !current || sessionModifiedTime(current) < sessionModifiedTime(session)
    })
    runtime.syncFromSessions(toSync, runtimeSelections)
    set((state) => ({
      sessions: mergeSessionList([
        ...selected,
        ...state.sessions.filter((item) => !selectedIds.has(item.id)),
      ], state.sessions),
      historicalSessionIds: new Set([...state.historicalSessionIds, ...selectedIds]),
      teamReviews: archivedIds.size ? state.teamReviews.filter(review => !archivedIds.has(review.sessionId)) : state.teamReviews,
    }))
    return selected
  },

  openHistoricalSession: (session, runtimeSelections) => {
    const [selected] = get().hydrateHistoricalSessions([session], runtimeSelections)
    if (!selected) return
    set({ activeSessionId: selected.id })
    useTabStore.getState().openTab(selected.id, selected.title)
  },

  createSession: async (workDir?: string, options?: CreateSessionOptions) => {
    const owner = connectionSignal()
    const workspace = getPhoneWorkspace()
    const requestedPermissionMode = options?.permissionMode ?? getDefaultSessionPermissionMode()
    // Only launches inheriting defaults need the startup preferences and runtime.
    // An explicit empty selection means General even in a project with defaults.
    let expertise = options?.expertise
    if (options?.agentProfile === 'lean') {
      expertise = undefined
    } else if (!expertise) {
      if (useExpertiseStore.getState().status === 'loading') {
        await waitForExpertise(owner)
        assertSessionOwner(owner, workspace)
      }
      if (usesBundledCli(useSessionCliRuntimeStore.getState())) {
        expertise = newSessionExpertise(useExpertiseStore.getState().preferences, options?.projectKey ?? workDir)
      }
    }
    const result = await sessionsApi.create({
      ...(workDir ? { workDir } : {}),
      ...(options?.agentProfile ? { agentProfile: options.agentProfile } : {}),
      ...(expertise?.ids.length ? { expertise } : {}),
      ...(options?.repository ? { repository: options.repository } : {}),
      ...(requestedPermissionMode ? { permissionMode: requestedPermissionMode } : {}),
      ...(options?.requestId !== undefined ? { requestId: options.requestId } : {}),
      ...(options?.recoverOnly ? { recoverOnly: true } : {}),
    })
    assertSessionOwner(owner, workspace)
    // A phone draft can only move to a session the native bridge can actually address.
    if (workspace && options?.requestId !== undefined && !isPhoneWorkspaceSession(result?.sessionId)) {
      throw new Error('Session creation could not be confirmed')
    }
    const { sessionId: id, workDir: resolvedWorkDir } = result
    invalidateRecentProjectsCache()
    const now = new Date().toISOString()
    const optimisticSession: SessionListItem = {
      id,
      title: 'New Session',
      createdAt: now,
      modifiedAt: now,
      messageCount: 0,
      projectPath: '',
      workDir: resolvedWorkDir ?? workDir ?? null,
      projectRoot: resolvedWorkDir ?? workDir ?? null,
      workDirExists: true,
      permissionMode: requestedPermissionMode,
      agentProfile: options?.agentProfile ?? 'standard',
    }

    pendingCreatedSessionIds.add(id)
    set((state) => ({
      sessions: state.sessions.some((session) => session.id === id)
        ? state.sessions
        : [optimisticSession, ...state.sessions],
      activeSessionId: id,
    }))

    void get().fetchSessions()
    return id
  },

  branchSession: async (sourceSessionId, targetMessageId, options) => {
    const owner = connectionSignal()
    const isCurrentVisit = captureBranchTabVisit(sourceSessionId)
    const result = await sessionsApi.branch(sourceSessionId, {
      targetMessageId,
      ...(options?.title ? { title: options.title } : {}),
    })
    owner.throwIfAborted()
    invalidateRecentProjectsCache()
    const sourceSession = get().sessions.find((session) => session.id === sourceSessionId)
    const now = new Date().toISOString()
    const optimisticSession: SessionListItem = {
      id: result.sessionId,
      title: result.title || 'New Session',
      createdAt: now,
      modifiedAt: now,
      messageCount: 0,
      projectPath: sourceSession?.projectPath ?? '',
      projectRoot: sourceSession?.projectRoot ?? sourceSession?.workDir ?? result.workDir ?? null,
      workDir: result.workDir ?? sourceSession?.workDir ?? null,
      workDirExists: true,
    }

    pendingCreatedSessionIds.add(result.sessionId)
    set((state) => ({
      sessions: state.sessions.some((session) => session.id === result.sessionId)
        ? state.sessions.map((session) =>
            session.id === result.sessionId
              ? { ...session, ...optimisticSession }
              : session)
        : [optimisticSession, ...state.sessions],
      // Direct store callers can branch without an active source tab.
      activeSessionId: isCurrentVisit && !isCurrentVisit() ? state.activeSessionId : result.sessionId,
    }))

    void get().fetchSessions()
    return {
      sessionId: result.sessionId,
      title: result.title,
      workDir: result.workDir,
    }
  },

  deleteSession: async (id, mode) => {
    const owner = connectionSignal()
    const workspace = getPhoneWorkspace()
    if (mode === 'placeholder') await discardUnusedSession(id, owner, workspace)
    else await sessionsApi.delete(id)
    assertSessionOwner(owner, workspace)
    get().applySessionDeletion(id, mode)
  },

  // The native phone route can already own the successful DELETE.
  applySessionDeletion: (id, mode) => {
    const owner = connectionSignal()
    const workspace = getPhoneWorkspace()
    releaseWorkspaceSession(id)
    // A draft saved after the conditional discard started belongs to a later edit.
    if (mode !== 'placeholder') {
      useWorkspaceChatContextStore.getState().clearSession(id)
      workspace?.clearSession(id)
    }
    if (owner.aborted || workspace !== getPhoneWorkspace()) return
    useTabStore.getState().markSessionsDeleted([id])
    pendingCreatedSessionIds.delete(id)
    pendingSessionTitles.delete(id)
    pendingSessionWorkDirs.delete(id)
    invalidateRecentProjectsCache()
    useSessionRuntimeStore.getState().clearSelection(id)
    excludeDeletedProjectSessions([id])
    set((s) => ({
      sessions: s.sessions.filter((session) => session.id !== id),
      teamReviews: s.teamReviews.filter(review => review.sessionId !== id),
      historicalSessionIds: removeIdsFromSet(s.historicalSessionIds, [id]),
      recentSessionIds: removeIdsFromSet(s.recentSessionIds, [id]),
      projectHistory: removeProjectHistorySessionIds(s.projectHistory, [id]),
      activeSessionId: s.activeSessionId === id ? null : s.activeSessionId,
      selectedSessionIds: removeIdsFromSet(s.selectedSessionIds, [id]),
      sessionListRequestId: ++fetchSessionsRequestId,
      isLoading: false,
    }))
  },

  deleteSessions: async (ids: string[]) => {
    const sessionIds = [...new Set(ids)].filter(Boolean)
    const owner = connectionSignal()
    const workspace = getPhoneWorkspace()
    const result = await sessionsApi.batchDelete(sessionIds)
    assertSessionOwner(owner, workspace)
    if (result.successes.length > 0) {
      invalidateRecentProjectsCache()
    }
    for (const id of result.successes) {
      releaseWorkspaceSession(id)
      useWorkspaceChatContextStore.getState().clearSession(id)
      workspace?.clearSession(id)
      pendingCreatedSessionIds.delete(id)
      pendingSessionTitles.delete(id)
      pendingSessionWorkDirs.delete(id)
      useSessionRuntimeStore.getState().clearSelection(id)
    }
    excludeDeletedProjectSessions(result.successes)
    useTabStore.getState().markSessionsDeleted(result.successes)
    set((s) => ({
      sessions: s.sessions.filter((session) => !result.successes.includes(session.id)),
      teamReviews: s.teamReviews.filter(review => !result.successes.includes(review.sessionId)),
      historicalSessionIds: removeIdsFromSet(s.historicalSessionIds, result.successes),
      recentSessionIds: removeIdsFromSet(s.recentSessionIds, result.successes),
      projectHistory: removeProjectHistorySessionIds(s.projectHistory, result.successes),
      activeSessionId: s.activeSessionId && result.successes.includes(s.activeSessionId)
        ? null
        : s.activeSessionId,
      selectedSessionIds: removeIdsFromSet(s.selectedSessionIds, result.successes),
      ...(result.successes.length > 0
        ? { sessionListRequestId: ++fetchSessionsRequestId, isLoading: false }
        : {}),
    }))
    return result
  },

  enterBatchMode: () => set({ isBatchMode: true }),
  exitBatchMode: () => set({ isBatchMode: false, selectedSessionIds: new Set() }),
  toggleSessionSelected: (id) => set((s) => {
    const selectedSessionIds = new Set(s.selectedSessionIds)
    if (selectedSessionIds.has(id)) {
      selectedSessionIds.delete(id)
    } else {
      selectedSessionIds.add(id)
    }
    return { selectedSessionIds }
  }),
  selectSessions: (ids) => set((s) => {
    const selectedSessionIds = new Set(s.selectedSessionIds)
    for (const id of ids) selectedSessionIds.add(id)
    return { selectedSessionIds }
  }),
  deselectSessions: (ids) => set((s) => ({
    selectedSessionIds: removeIdsFromSet(s.selectedSessionIds, ids),
  })),
  clearSessionSelection: () => set({ selectedSessionIds: new Set() }),

  setSessionArchived: async (id, archived) => {
    const owner = connectionSignal()
    const { failures } = await get().setSessionsArchived([id], archived)
    owner.throwIfAborted()
    if (failures.length > 0) throw failures[0]!.error
  },

  setSessionsArchived: async (ids, archived) => {
    const signal = connectionSignal()
    // A success would offer Undo against the current host. Retire the whole
    // operation if it loses its owner, even if an earlier write was accepted.
    const cancelled = () => ({ successes: [], failures: ids.map(id => ({ id, error: signal.reason })) })
    const successes: string[] = []
    const failures: ArchiveSessionsFailure[] = []
    const restoredSessions: SessionListItem[] = []
    // One request at a time: each archive is checked against the session's
    // activity on the server, and a batch must not race its own refresh.
    for (const id of ids) {
      try {
        // The restored row can be older than the sidebar preview and absent
        // from the cache. Read its metadata before the mutation, so a failed
        // read leaves the archive intact and a fully loaded project can regain
        // the actual row.
        const restored = archived ? null : await sessionsApi.getSummary(id, { signal })
        if (signal.aborted) return cancelled()
        if (!archived && restored?.id !== id) throw new Error('Mismatched session summary')
        const receipt = await sessionsApi.setArchived(id, archived)
        if (signal.aborted) return cancelled()
        if (receipt?.success !== true || (receipt.archived !== undefined && receipt.archived !== archived)) {
          throw new Error('Unconfirmed session archive state')
        }
        if (restored) restoredSessions.push({ ...restored, archived: false })
        successes.push(id)
      } catch (error) {
        if (signal.aborted) return cancelled()
        failures.push({ id, error })
      }
    }
    if (successes.length === 0) return { successes, failures }

    // This is a reversible visibility change. Keep open tabs, workspace state,
    // runtime selections and connections intact; only delete releases them.
    if (archived) {
      for (const id of successes) pendingCreatedSessionIds.delete(id)
      excludeDeletedProjectSessions(successes)
    } else {
      for (const request of projectHistoryRequests.values()) {
        for (const id of successes) request.excludedSessionIds.delete(id)
      }
    }
    invalidateRecentProjectsCache()
    const changed = new Set(successes)
    const openIds = getOpenSessionIds()
    const restoredIdsByRoot = new Map<string, string[]>()
    for (const session of restoredSessions) {
      const root = session.projectRoot || session.workDir || session.projectPath
      restoredIdsByRoot.set(root, [...restoredIdsByRoot.get(root) ?? [], session.id])
    }
    set((state) => ({
      sessions: archived
        ? state.sessions.map((session) => changed.has(session.id) ? { ...session, archived } : session)
        : mergeSessionList([...restoredSessions, ...state.sessions.filter((session) => !changed.has(session.id))], state.sessions),
      archivedSessionIds: archived
        ? new Set([...state.archivedSessionIds, ...successes])
        : new Set([...state.archivedSessionIds].filter(id => !changed.has(id))),
      recentSessionIds: archived ? removeIdsFromSet(state.recentSessionIds, successes) : state.recentSessionIds,
      teamReviews: state.teamReviews.filter(review => !changed.has(review.sessionId)),
      historicalSessionIds: successes.some((id) => openIds.has(id))
        ? new Set([...state.historicalSessionIds, ...successes.filter((id) => openIds.has(id))])
        : state.historicalSessionIds,
      selectedSessionIds: removeIdsFromSet(state.selectedSessionIds, successes),
      projectHistory: archived
        ? removeProjectHistorySessionIds(state.projectHistory, successes)
        : Object.fromEntries(Object.entries(state.projectHistory).map(([root, history]) => [root, {
          ...history,
          sessionIds: restoredIdsByRoot.has(root)
            ? new Set([...history.sessionIds, ...restoredIdsByRoot.get(root)!])
            : history.sessionIds,
          excludedSessionIds: removeIdsFromSet(history.excludedSessionIds ?? new Set(), successes),
        }])),
      // A response begun before this mutation may still contain the old flag.
      sessionListRequestId: ++fetchSessionsRequestId,
      isLoading: false,
    }))
    if (!signal.aborted) await get().fetchSessions()
    return signal.aborted ? cancelled() : { successes, failures }
  },

  renameSession: async (id: string, title: string) => {
    const owner = connectionSignal()
    const workspace = getPhoneWorkspace()
    await sessionsApi.rename(id, title)
    assertSessionOwner(owner, workspace)
    pendingSessionTitles.set(id, title)
    set((s) => ({
      sessions: s.sessions.map((session) =>
        session.id === id ? { ...session, title } : session,
      ),
    }))
  },

  updateSessionTitle: (id, title) => {
    const normalizedTitle = title.trim()
    if (!normalizedTitle) return
    pendingSessionTitles.set(id, normalizedTitle)
    set((s) => {
      let changed = false
      const sessions = s.sessions.map((session) => {
        if (session.id !== id || session.title === normalizedTitle) return session
        changed = true
        return { ...session, title: normalizedTitle }
      })
      return changed ? { sessions } : s
    })
  },

  updateSessionMessageCount: (id, messageCount) => {
    set((s) => ({
      sessions: s.sessions.map((session) =>
        session.id === id ? { ...session, messageCount } : session,
      ),
    }))
  },

  updateSessionWorkDir: (id, workDir) => {
    const current = get().sessions.find(session => session.id === id)
    if (current?.workDir === workDir && current.workDirExists) return
    pendingSessionWorkDirs.set(id, workDir)
    set(state => ({
      sessions: state.sessions.map(session => session.id === id ? withActiveWorkDir(session, workDir) : session),
    }))
  },

  updateSessionPermissionMode: (id, mode) => {
    set((s) => ({
      sessions: s.sessions.map((session) =>
        session.id === id ? { ...session, permissionMode: mode } : session,
      ),
    }))
  },

  setActiveSession: (id) => set({ activeSessionId: id }),
}))

subscribeConnection(() => {
  for (const { controller } of projectHistoryRequests.values()) controller.abort()
  projectHistoryRequests.clear()

  // Electron can rediscover the same local server on another port. Leave its
  // expanded projects in place and allow interrupted reads to be retried.
  if (isDesktopRuntime()) {
    useSessionStore.setState(state => ({
      teamReviews: [],
      isLoading: false,
      projectHistory: Object.fromEntries(Object.entries(state.projectHistory).map(([root, page]) =>
        [root, page.isLoading ? { ...page, isLoading: false } : page])),
    }))
    return
  }

  // A newer timestamp or a pending local title on the previous device must
  // not win reconciliation when the new device restores a tab with the same ID.
  const state = useSessionStore.getState()
  const projectIds = getProjectHistorySessionIds(state.projectHistory)
  const sessions = state.sessions.filter(({ id }) => (
    !state.recentSessionIds.has(id) && !state.historicalSessionIds.has(id) &&
    !projectIds.has(id) && !pendingCreatedSessionIds.has(id)
  ))
  pendingCreatedSessionIds.clear()
  pendingSessionTitles.clear()
  pendingSessionWorkDirs.clear()
  useSessionStore.setState({
    sessions, archivedSessionIds: new Set(), teamReviews: [], activeSessionId: null, isBatchMode: false, selectedSessionIds: new Set(),
    isLoading: false, indexStatus: null, projectHistory: {},
    historicalSessionIds: new Set(), recentSessionIds: new Set(), recentProjectBoundaries: {},
    projectSessionTotals: {}, projectArchivedTotals: {},
  })
})

// A native jump or a waiting ID is only a hint. Unlike saved queue recovery,
// neither can infer a session from messages when the summary is unavailable.
export async function readMobileSessionSummary(id: string, signal: AbortSignal) {
  if (signal.aborted || !isPhoneWorkspaceSession(id) || useSessionStore.getState().archivedSessionIds.has(id)) return
  const timeout = 5_000
  const expiresAt = Date.now() + timeout
  let row: SessionListItem
  try {
    row = await sessionsApi.getSummary(id, { signal, timeout })
  } catch {
    return
  }
  if (signal.aborted || Date.now() >= expiresAt || row?.id !== id || (row.archived !== undefined && row.archived !== false)) return
  if (typeof row.title !== 'string' || typeof row.projectPath !== 'string' ||
      (row.workDir !== null && typeof row.workDir !== 'string') ||
      (row.projectRoot != null && typeof row.projectRoot !== 'string') ||
      !(row.projectRoot || row.workDir || row.projectPath).trim() ||
      typeof row.workDirExists !== 'boolean' || typeof row.createdAt !== 'string' ||
      typeof row.modifiedAt !== 'string' || !Number.isSafeInteger(row.messageCount) || row.messageCount < 0 ||
      (row.runtimeModelId !== undefined && typeof row.runtimeModelId !== 'string') ||
      (row.runtimeProviderId != null && typeof row.runtimeProviderId !== 'string')) return
  const state = useSessionStore.getState()
  if (state.archivedSessionIds.has(id) || state.sessions.some(session => session.id === id && session.archived)) return
  return row
}

/** Drop only rows borrowed for a phone marker. Opening or paging a row takes ownership. */
export function releaseMobileWaitingSessions(rows: ReadonlySet<SessionListItem>) {
  if (!rows.size) return
  const state = useSessionStore.getState()
  const keep = new Set([
    ...getOpenSessionIds(), ...state.recentSessionIds, ...getProjectHistorySessionIds(state.projectHistory),
    ...state.teamReviews.map(review => review.sessionId), ...(getPhoneWorkspace()?.recoverableSessionIds() ?? []),
  ])
  const removed = state.sessions.filter(row => rows.has(row) && !keep.has(row.id) &&
    row.id !== state.activeSessionId && !pendingCreatedSessionIds.has(row.id)).map(row => row.id)
  if (!removed.length) return
  useSessionStore.setState({
    sessions: state.sessions.filter(row => !removed.includes(row.id)),
    historicalSessionIds: removeIdsFromSet(state.historicalSessionIds, removed),
    selectedSessionIds: removeIdsFromSet(state.selectedSessionIds, removed),
  })
}

function removeIdsFromSet(selected: Set<string>, ids: string[]): Set<string> {
  if (ids.length === 0) return selected
  const next = new Set(selected)
  for (const id of ids) next.delete(id)
  return next
}

function getOpenSessionIds(): Set<string> {
  return new Set(useTabStore.getState().tabs.flatMap((tab) => tab.type === 'session' ? [tab.sessionId] : []))
}

function getProjectHistorySessionIds(projectHistory: Record<string, ProjectHistoryState>): Set<string> {
  return new Set(Object.values(projectHistory).flatMap((history) => [...history.sessionIds]))
}

function initialProjectHistoryParams(
  projectRoot: string,
  state: Pick<SessionStore, 'recentProjectBoundaries'>,
): ProjectSessionHistoryParams {
  // Only the recent page forms a contiguous prefix. An individually restored
  // old tab cannot serve as the boundary without skipping the history gap.
  return {
    projectRoot,
    limit: PROJECT_HISTORY_PAGE_SIZE,
    ...state.recentProjectBoundaries[projectRoot],
  }
}

function buildRecentProjectBoundaries(sessions: SessionListItem[]): Record<string, RecentProjectBoundary> {
  const boundaries: Record<string, RecentProjectBoundary> = {}
  for (const session of sessions) {
    const root = session.projectRoot || session.workDir || session.projectPath
    const modifiedAt = Date.parse(session.modifiedAt)
    if (!root || !Number.isFinite(modifiedAt)) continue
    const existing = boundaries[root]
    if (!existing || modifiedAt < Date.parse(existing.beforeModifiedAt) ||
      (modifiedAt === Date.parse(existing.beforeModifiedAt) && session.id.localeCompare(existing.beforeId) > 0)) {
      boundaries[root] = { beforeModifiedAt: session.modifiedAt, beforeId: session.id }
    }
  }
  return boundaries
}

function excludeDeletedProjectSessions(ids: string[]): void {
  for (const request of projectHistoryRequests.values()) {
    for (const id of ids) request.excludedSessionIds.add(id)
  }
}

function removeProjectHistorySessionIds(
  projectHistory: Record<string, ProjectHistoryState>,
  ids: string[],
): Record<string, ProjectHistoryState> {
  if (ids.length === 0) return projectHistory
  return Object.fromEntries(Object.entries(projectHistory).map(([root, history]) => [
    root,
    {
      ...history,
      sessionIds: removeIdsFromSet(history.sessionIds, ids),
      excludedSessionIds: new Set([...(history.excludedSessionIds ?? []), ...ids]),
    },
  ]))
}

function buildSessionListParams(project: string | undefined) {
  return project
    ? { project, limit: SIDEBAR_PROJECT_SESSION_PREVIEW_LIMIT }
    : { view: 'sidebar' as const, perProjectLimit: SIDEBAR_PROJECT_SESSION_PREVIEW_LIMIT }
}

function getDefaultSessionPermissionMode(): PermissionMode | undefined {
  const mode = useSettingsStore.getState().permissionMode
  return mode === 'default' ? undefined : mode
}

function assertSessionOwner(owner: AbortSignal, workspace: ReturnType<typeof getPhoneWorkspace>) {
  owner.throwIfAborted()
  if (workspace !== getPhoneWorkspace()) throw new DOMException('Phone workspace changed', 'AbortError')
}

function waitForExpertise(owner: AbortSignal) {
  return new Promise<void>(resolve => {
    const unsubscribe = useExpertiseStore.subscribe(state => {
      if (state.status !== 'loading') finish()
    })
    function finish() {
      unsubscribe()
      owner.removeEventListener('abort', finish)
      resolve()
    }
    owner.addEventListener('abort', finish, { once: true })
  })
}

export function reconcileSessionSnapshots(
  snapshots: SessionListItem[],
  currentSessions: SessionListItem[],
): SessionListItem[] {
  const currentById = new Map(currentSessions.map((session) => [session.id, session]))
  // History pages and tab restoration both outlive sidebar refreshes. Keep
  // newer local data, including metadata edits with unchanged activity time.
  return snapshots.map((snapshot) => {
    const current = currentById.get(snapshot.id)
    return current && sessionModifiedTime(current) >= sessionModifiedTime(snapshot)
      ? (snapshot.archived !== undefined ? { ...current, archived: snapshot.archived } : current)
      : snapshot
  })
}

function withActiveWorkDir(session: SessionListItem, workDir: string): SessionListItem {
  return { ...session, workDir, workDirExists: true, workspaceState: 'available' }
}

function mergeSessionList(
  incoming: SessionListItem[],
  currentForTitle: SessionListItem[],
): SessionListItem[] {
  const currentById = new Map(currentForTitle.map((session) => [session.id, session]))
  const byId = new Map<string, SessionListItem>()

  for (const item of incoming) {
    const current = currentById.get(item.id)
    const titled = applyPendingSessionTitle(preserveLocalTitle(current, item))
    const pendingDir = pendingSessionWorkDirs.get(item.id)
    if (item !== current && pendingDir && item.workDir === pendingDir) pendingSessionWorkDirs.delete(item.id)
    const candidate = pendingDir && item.workDir !== pendingDir ? withActiveWorkDir(titled, pendingDir) : titled
    const existing = byId.get(candidate.id)
    if (!existing || sessionModifiedTime(candidate) > sessionModifiedTime(existing)) {
      byId.set(candidate.id, candidate)
    }
  }

  return [...byId.values()].sort((a, b) => sessionModifiedTime(b) - sessionModifiedTime(a))
}

function applyPendingSessionTitle(session: SessionListItem): SessionListItem {
  const pendingTitle = pendingSessionTitles.get(session.id)
  if (!pendingTitle) return session
  if (session.title === pendingTitle) {
    pendingSessionTitles.delete(session.id)
    return session
  }
  return { ...session, title: pendingTitle }
}

async function discardUnusedSession(id: string, owner: AbortSignal, workspace: ReturnType<typeof getPhoneWorkspace>) {
  const signal = wsManager.getDisconnectSignal(id)
  const closed = typeof signal === 'boolean' ? signal : await signal
  assertSessionOwner(owner, workspace)
  if (!closed || wsManager.getDisconnectSignal(id) !== true) {
    throw new DOMException('Session disconnect was not confirmed', 'AbortError')
  }
  if (workspace?.hasSessionDraft(id)) {
    throw new DOMException('Session has a draft', 'AbortError')
  }

  try {
    await sessionsApi.discardPlaceholder(id)
  } catch (error) {
    assertSessionOwner(owner, workspace)
    if (!pendingCreatedSessionIds.has(id) || (error instanceof ApiError && error.status < 500)) throw error
    // Only history can distinguish a memory-only session from a lost delete
    // receipt. A missing on-disk summary is normal with retention disabled.
    try {
      await sessionsApi.getHistoryPage(id, undefined, { signal: owner })
    } catch (readError) {
      assertSessionOwner(owner, workspace)
      if (readError instanceof ApiError && readError.status === 404) pendingCreatedSessionIds.delete(id)
    }
    throw error
  }
}

function reconcilePendingCreatedSessions(
  incoming: SessionListItem[],
  current: SessionListItem[],
): SessionListItem[] {
  const incomingIds = new Set(incoming.map((session) => session.id))
  for (const id of incomingIds) pendingCreatedSessionIds.delete(id)

  const pending = current.filter((session) => (
    pendingCreatedSessionIds.has(session.id) && !incomingIds.has(session.id)
  ))
  return pending.length > 0 ? [...incoming, ...pending] : incoming
}

function shouldRetainRenderedSessions(indexStatus: LocalIndexStatus | null): boolean {
  return indexStatus?.mode === 'on' && indexStatus.state === 'building'
}

function sessionModifiedTime(session: SessionListItem): number {
  const timestamp = new Date(session.modifiedAt).getTime()
  return Number.isFinite(timestamp) ? timestamp : 0
}

function preserveLocalTitle(
  current: SessionListItem | undefined,
  incoming: SessionListItem,
): SessionListItem {
  if (!current) return incoming
  if (isPlaceholderSessionTitle(incoming.title) && !isPlaceholderSessionTitle(current.title)) {
    return { ...incoming, title: current.title }
  }
  return incoming
}

function syncOpenSessionTabTitles(sessions: SessionListItem[]): void {
  const titleById = new Map(sessions.map((session) => [session.id, session.title]))
  const { tabs, updateTabTitle } = useTabStore.getState()
  for (const tab of tabs) {
    if (tab.type !== 'session') continue
    const title = titleById.get(tab.sessionId)
    if (title && title !== tab.title) {
      updateTabTitle(tab.sessionId, title)
    }
  }
}
