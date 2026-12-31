import { LoadingState } from '@/components/ui/LoadingState'
import { Copy, Download } from 'lucide-react'
import { runSessionMarkdown } from '@/lib/sessionMarkdown'
import { useSessionPins } from './useSessionPins'
import { SessionScheduleMark } from '@/components/tasks/SessionScheduleMark'
import { forwardRef, useEffect, useLayoutEffect, useState, useCallback, useMemo, useRef } from 'react'
import { Menu } from '@base-ui/react/menu'
import { Archive, ArrowDown, ArrowUp, Bell, CalendarClock, Check, Clock, Ellipsis, Folder, FolderOpen, FolderPlus, GitBranch, ListChecks, MessageSquare, Pencil, Pin, PinOff, RefreshCw, RotateCcw, Search, Settings, Smartphone, SquarePen, Store, Trash2, X } from 'lucide-react'
import { releaseWorkspaceSession } from '../../lib/workspace/releaseSession'
import { useSessionStore } from '../../stores/sessionStore'
import { useWorkbenchPreferences } from '@/stores/workbenchPreferences'
import { useUIStore } from '../../stores/uiStore'
import { useTranslation, type TranslationKey } from '../../i18n'
import { BrandSeal } from '@/components/composite/BrandSeal'
import { PRODUCT_IDENTITY, PRODUCT_NAME, PRODUCT_REPO_URL } from '@/lib/productIdentity.generated'
import { StatusDot } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { EmptyState } from '@/components/ui/EmptyState'
import { IconButton } from '@/components/ui/IconButton'
import { Input } from '@/components/ui/Input'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { pickerInputHandlers } from '@/lib/ime'
import { SessionRunningMark } from '@/components/layout/SessionRunningMark'
import { useDismissable } from '@/hooks/useDismissable'
import { GlobalSearchModal } from '../search/GlobalSearchModal'
import { FindInPageModal } from '../search/FindInPageModal'
import { ProjectEditorModal, type ProjectEditorSubmission } from './ProjectEditorModal'
import { SidebarTaskList } from './SidebarTaskList'
import { groupTaskInbox, needsDecision } from '@/features/taskInbox/taskInboxModel'
import { useTaskInbox } from '@/features/taskInbox/useTaskInbox'
import { useOpenInboxTask } from '@/features/taskInbox/useOpenInboxTask'
import { SidebarGitStatus } from '@/components/workbench/GitReviewStatus'
import { SIDEBAR_PROJECT_SESSION_PREVIEW_LIMIT } from '../../lib/sessionListPagination'
import { ProjectSessionList, notifyProjectHistoryAtSidebarBottom } from '@/components/layout/ProjectSessionList'
import { ArchivedSessionsPanel } from '@/components/layout/ArchivedSessionsPanel'
import { SidebarMenu, SidebarMenuItem } from '@/components/layout/SidebarMenuItem'
import { getPhoneWorkspace, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import { isPhoneWorkspaceSession } from '../../../../src/shared/phoneWorkspace'
import { isTouchH5Document } from '@/lib/touchH5'
import { ApiError } from '@/api/client'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { isSessionDeleteAbort } from '@/stores/tabClose'
import {
  getSessionProjectKey,
  getSessionProjectCompareKey,
  getSessionWorkspaceLabel,
  isWorktreeSession,
  normalizePathForCompare,
  normalizePathKey,
  projectTitle,
} from './sidebarTaskGroups'
import { sessionsApi } from '../../api/sessions'
import type { SessionListItem } from '../../types/session'
import { useTabStore, SETTINGS_TAB_ID, SCHEDULED_TAB_ID, MARKET_TAB_ID, CONNECTORS_TAB_ID } from '../../stores/tabStore'
import { useChatStore } from '../../stores/chatStore'
import { useShallow } from 'zustand/react/shallow'
import { useOpenTargetStore } from '../../stores/openTargetStore'
import {
  resetProjectDisplayName,
  resolveProjectDisplayName,
  savePhoneProjectDisplayName,
  setProjectDisplayName,
  useProjectDisplayNameRevision,
} from '../../stores/projectDisplayNameStore'
import {
  desktopUiPreferencesApi,
  type DesktopUiPreferencesResponse,
  type SidebarProjectPreferences,
} from '../../api/desktopUiPreferences'
import { getDesktopHost } from '../../lib/desktopHost'
import { hasRunningBackgroundTasks } from '../../lib/backgroundTasks'
import { collectAttentionIds, useTeamReviewIds } from '../../lib/sessionAttention'
import type { LiveActivityMap } from '../mobile/useLiveSessionActivity'
import { useMobileWaitingSessions } from '../mobile/mobileSessionStatus'
import { showMobileSessionChat } from '../mobile/mobileNavigation'
import { getSessionWorkspaceState, getSessionSeedWorkDir } from '../../lib/sessionWorkspace'
import { detectPlatform } from '../../lib/workspace/shortcuts'
import { SessionAttentionMark } from './SessionAttentionMark'
import {
  buildSidebarProjectPreferences,
  hasSidebarProjectPreferences,
  normalizeSidebarProjectPreferences,
  readCachedSidebarProjectPreferences,
  readStoredProjectCollapsed,
  readStoredProjectHidden,
  readStoredProjectOrder,
  readStoredProjectOrganization,
  readStoredProjectPins,
  readStoredProjectSortBy,
  writeCachedSidebarProjectPreferences,
  writeStoredProjectCollapsed,
  type SidebarProjectOrganization,
  type SidebarProjectSortBy,
} from './sidebarProjectPreferenceStorage'
import { useSessionListAutoRefresh } from '../../hooks/useSessionListAutoRefresh'
import { formatRelativeTime } from '../../lib/formatRelativeTime'

const desktopHost = getDesktopHost()
const isDesktopRuntime = desktopHost.isDesktop
const isWindows = typeof navigator !== 'undefined' && /Win/.test(navigator.platform)
const MOD_KEY = detectPlatform() === 'mac' ? '⌘' : 'Ctrl+'
/** 「素」 kbd: mono 11, 18px tall, `--radius-xs`, hairline, paper fill, tertiary ink. */
const KBD_CLASS = 'pointer-events-none inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[var(--radius-xs)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] px-1 font-mono text-[11px] leading-none text-[var(--color-text-tertiary)]'
/** The selected row is a white card lifted off the sidebar ground. */
const SIDEBAR_ROW_RAISED = 'bg-[var(--color-sidebar-item-active)] text-[var(--color-text-primary)] shadow-[0_0_0_1px_var(--color-border),var(--shadow-raised)]'
const ICON_STROKE = 1.75
const PROJECT_GROUP_VISIBLE_COUNT = SIDEBAR_PROJECT_SESSION_PREVIEW_LIMIT
// Long enough to notice a mistaken archive and take it back.
const ARCHIVE_UNDO_DURATION_MS = 6000
// Toast actions can outlive the sidebar. Match the exact action, even when
// several toasts share the same label or the next host reuses the session ID.
const archiveUndoOwners = new WeakMap<() => void, AbortSignal>()

function dismissExpiredArchiveUndos() {
  const { toasts, removeToast } = useUIStore.getState()
  for (const { id, action } of toasts) {
    if (action && archiveUndoOwners.get(action.onClick)?.aborted) removeToast(id)
  }
}

type SidebarHeaderMenuType = 'main' | 'organize' | 'sort'

type SessionTarget = {
  id: string
  createdAt: string
  projectKey: string
  owner: AbortSignal
  inboxOnly: boolean
}

type SessionAction = SessionTarget & ({ kind: 'menu'; x: number; y: number } | { kind: 'confirm' | 'deleting' })
type SessionRename = SessionTarget & { value: string; status: 'editing' | 'saving' | 'failed' }
type PhoneProjectRename = SessionTarget & { workspace: PhoneWorkspace; root: string }

function currentSessionFor(target: SessionTarget, inboxRow?: SessionListItem) {
  if (target.owner.aborted) return
  const row = useSessionStore.getState().sessions.find(session => session.id === target.id)
    ?? (target.inboxOnly ? inboxRow : undefined)
  if (row && !row.archived && row.createdAt === target.createdAt && getSessionProjectCompareKey(row) === target.projectKey) {
    return row
  }
}

// A withdrawal and a restore can share a render. Retire the old action before a
// click or blur on the previous DOM can commit it against a replacement row.
function useSessionAction<T extends SessionTarget>() {
  const [action, setAction] = useState<T | null>(null)
  const active = useRef<T | null>(null)
  const update = useCallback((next: T | null) => {
    active.current = next
    setAction(next)
  }, [])
  useEffect(() => useSessionStore.subscribe((next, previous) => {
    const target = active.current
    if (!target || next.sessions === previous.sessions) return
    if (target.inboxOnly && !previous.sessions.some(row => row.id === target.id) &&
        !next.sessions.some(row => row.id === target.id)) return
    if (!currentSessionFor(target)) update(null)
  }), [update])
  return [action, active, update] as const
}

type ProjectGroup = {
  key: string
  archiveRoot: string
  title: string
  subtitle: string | null
  workDir: string | undefined
  sessions: SessionListItem[]
}

type ProjectEditorState =
  | {
    mode: 'create'
    sourceFolder: string
    logicalRoot: string
    suggestedName: string
  }
  | {
    mode: 'edit'
    logicalRoot: string
  }

type SidebarProps = {
  liveActivity?: LiveActivityMap
  onNavigate?: () => void
  desktopUiPreferencesRequest?: Promise<DesktopUiPreferencesResponse> | null
  onDesktopUiPreferencesConsumed?: (request: Promise<DesktopUiPreferencesResponse>) => void
}

type SessionScrollAnchor = {
  sessionId: string
  topOffset: number
}

function openInFileManagerKey(platform: string | null): TranslationKey {
  switch (platform) {
    case 'darwin':
      return 'sidebar.openInFileManager.darwin'
    case 'win32':
      return 'sidebar.openInFileManager.win32'
    case 'linux':
      return 'sidebar.openInFileManager.linux'
    default:
      return 'sidebar.openInFileManager.default'
  }
}

export function Sidebar({
  liveActivity,
  onNavigate,
  desktopUiPreferencesRequest,
  onDesktopUiPreferencesConsumed,
}: SidebarProps) {
  const t = useTranslation()
  const workspace = getPhoneWorkspace()
  const touch = !!workspace && isTouchH5Document()
  const sessions = useSessionStore((s) => s.sessions)
  const projectHistory = useSessionStore((s) => s.projectHistory)
  const projectSessionTotals = useSessionStore((s) => s.projectSessionTotals)
  const projectArchivedTotals = useSessionStore((s) => s.projectArchivedTotals)
  const isLoading = useSessionStore((s) => s.isLoading)
  const indexStatus = useSessionStore((s) => s.indexStatus)
  const indexBuilding = indexStatus?.mode === 'on' && indexStatus.state === 'building'
  const fetchSessions = useSessionStore((s) => s.fetchSessions)
  const deleteSession = useSessionStore((s) => s.deleteSession)
  const deleteSessions = useSessionStore((s) => s.deleteSessions)
  const isBatchMode = useSessionStore((s) => s.isBatchMode)
  const selectedSessionIds = useSessionStore((s) => s.selectedSessionIds)
  const enterBatchMode = useSessionStore((s) => s.enterBatchMode)
  const exitBatchMode = useSessionStore((s) => s.exitBatchMode)
  const toggleSessionSelected = useSessionStore((s) => s.toggleSessionSelected)
  const selectSessions = useSessionStore((s) => s.selectSessions)
  const deselectSessions = useSessionStore((s) => s.deselectSessions)
  const renameSession = useSessionStore((s) => s.renameSession)
  const setSessionArchived = useSessionStore((s) => s.setSessionArchived)
  const setSessionsArchived = useSessionStore((s) => s.setSessionsArchived)
  const addToast = useUIStore((s) => s.addToast)
  const right = useWorkbenchPreferences(state => state.sidebarPosition === 'right')
  const sidebarOpen = useUIStore((s) => s.sidebarOpen)
  const toggleSidebar = useUIStore((s) => s.toggleSidebar)
  const activeModal = useUIStore((s) => s.activeModal)
  const openModal = useUIStore((s) => s.openModal)
  const closeModal = useUIStore((s) => s.closeModal)
  const activeTabId = useTabStore((s) => s.activeTabId)
  const canQueryGit = !workspace || (
    workspace.connected && workspace.projectRoot === undefined && isPhoneWorkspaceSession(activeTabId)
  )
  const tabs = useTabStore((s) => s.tabs)
  const activeSettingsTab = useUIStore((s) => s.activeSettingsTab)
  const showPhoneConnection = getDesktopHost().isDesktop
  const phoneConnectionActive = showPhoneConnection && activeTabId === SETTINGS_TAB_ID && activeSettingsTab === 'h5Access'
  // Only which sessions are running or waiting, never the session map itself:
  // that changes on every streamed token of every session, and re-rendering the
  // whole project tree for each one kept the window busy while long runs
  // streamed (#1480). `useShallow` keeps an unchanged id list from re-rendering.
  const runningChatSessionIds = useChatStore(useShallow((s) =>
    Object.keys(s.sessions).filter((sessionId) => {
      const sessionState = s.sessions[sessionId]!
      return sessionState.chatState !== 'idle' || hasRunningBackgroundTasks(sessionState.backgroundAgentTasks)
    })))
  const attentionSessionIdList = useChatStore(useShallow((s) => collectAttentionIds(s.sessions)))
  const teamReviewIds = useTeamReviewIds()
  const closeTab = useTabStore((s) => s.closeTab)
  const disconnectSession = useChatStore((s) => s.disconnectSession)
  const fileManagerPlatform = useOpenTargetStore((s) => (
    s.platform ?? s.targets.find((target) => target.kind === 'file_manager')?.platform ?? null
  ))
  const ensureOpenTargets = useOpenTargetStore((s) => s.ensureTargets)
  const menuOwner = connectionSignal()
  const [sessionAction, activeAction, updateSessionAction] = useSessionAction<SessionAction>()
  const contextMenu = sessionAction?.kind === 'menu' ? sessionAction : null
  const pendingDelete = sessionAction?.kind === 'menu' ? null : sessionAction
  const closeSessionMenu = useCallback(() => {
    if (activeAction.current?.kind === 'menu') updateSessionAction(null)
  }, [activeAction, updateSessionAction])
  // Archived sessions replace the project list in place, for one project or all.
  const [locateProject, setLocateProject] = useState<string | null>(null)
  const [archiveView, setArchiveView] = useState<{ projectRoot?: string } | null>(null)
  const [projectContextMenu, setProjectContextMenu] = useState<{
    key: string; x: number; y: number; workspace: PhoneWorkspace | null; owner: AbortSignal
  } | null>(null)
  const [phoneRename, activePhoneRename, setPhoneRename] = useSessionAction<PhoneProjectRename>()
  const [projectHeaderMenu, setProjectHeaderMenu] = useState<{ type: 'main'; x: number; y: number } | { type: 'create' } | null>(null)
  const [projectHeaderSubmenu, setProjectHeaderSubmenu] = useState<{ type: 'organize' | 'sort'; x: number; y: number } | null>(null)
  const [pendingBatchDeleteSessionIds, setPendingBatchDeleteSessionIds] = useState<string[] | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [isBatchArchiving, setIsBatchArchiving] = useState(false)
  const [rename, activeRename, setRename] = useSessionAction<SessionRename>()
  const [lastSelectedSessionId, setLastSelectedSessionId] = useState<string | null>(null)
  const [expandedProjectKeys, setExpandedProjectKeys] = useState<Set<string>>(new Set())
  const [storedCollapsed, setCollapsedProjectKeys] = useState<Set<string>>(() => readStoredProjectCollapsed())
  const [storedOrder, setProjectOrder] = useState<string[]>(() => readStoredProjectOrder())
  const { ids: pinnedIds, saving: savingPin, toggle: togglePin, forget: forgetPins, canPin } = useSessionPins(workspace ? null : desktopUiPreferencesRequest)
  const pinned = useMemo(() => new Set(pinnedIds), [pinnedIds])
  const [storedPins, setPinnedProjectKeys] = useState<Set<string>>(() => readStoredProjectPins())
  const [storedHidden, setHiddenProjectKeys] = useState<Set<string>>(() => readStoredProjectHidden())
  const [projectOrganization, setProjectOrganizationState] = useState<SidebarProjectOrganization>(() => readStoredProjectOrganization())
  const [projectSortBy, setProjectSortByState] = useState<SidebarProjectSortBy>(() => readStoredProjectSortBy())
  const [draggingProjectKey, setDraggingProjectKey] = useState<string | null>(null)
  const [projectDropTarget, setProjectDropTarget] = useState<{ key: string; position: 'before' | 'after' } | null>(null)
  const [projectEditor, setProjectEditor] = useState<ProjectEditorState | null>(null)
  const [projectEditorError, setProjectEditorError] = useState<string | null>(null)
  const [projectEditorLoading, setProjectEditorLoading] = useState(false)
  const projectDisplayNameRevision = useProjectDisplayNameRevision()
  const suppressProjectClickRef = useRef<string | null>(null)
  const sessionContextMenuRef = useRef<HTMLDivElement>(null)
  const projectContextMenuRef = useRef<HTMLDivElement>(null)
  const projectHeaderMenuRef = useRef<HTMLDivElement>(null)
  const projectHeaderSubmenuRef = useRef<HTMLDivElement>(null)
  const projectHeaderActionsRef = useRef<HTMLDivElement>(null)
  const sidebarPreferenceRevisionRef = useRef(0)
  const projectRootLookupRevisionRef = useRef(0)
  const projectRootLookupRef = useRef<{
    sourceFolder: string
    request: ReturnType<typeof sessionsApi.getRepositoryContext>
  } | null>(null)
  const sessionScrollAreaRef = useRef<HTMLDivElement>(null)
  const pendingSessionScrollAnchorRef = useRef<SessionScrollAnchor | null>(null)
  const refreshSessionsNow = useSessionListAutoRefresh(fetchSessions, indexBuilding)

  useEffect(() => useSessionStore.subscribe((nextState, previousState) => {
    if (nextState.sessions === previousState.sessions) return

    pendingSessionScrollAnchorRef.current = null
    if (
      nextState.indexStatus === previousState.indexStatus
      || nextState.indexStatus?.mode !== 'on'
      || nextState.indexStatus.state !== 'building'
    ) {
      return
    }

    const scrollArea = sessionScrollAreaRef.current
    if (!scrollArea || scrollArea.scrollTop <= 0) return
    pendingSessionScrollAnchorRef.current = readFirstVisibleSessionAnchor(scrollArea)
  }), [])

  useLayoutEffect(() => {
    const anchor = pendingSessionScrollAnchorRef.current
    pendingSessionScrollAnchorRef.current = null
    if (!anchor) return

    const scrollArea = sessionScrollAreaRef.current
    if (!scrollArea || scrollArea.scrollTop <= 0) return
    const row = findSessionRow(scrollArea, anchor.sessionId)
    if (!row) return

    const topOffset = row.getBoundingClientRect().top - scrollArea.getBoundingClientRect().top
    const delta = topOffset - anchor.topOffset
    if (Number.isFinite(delta) && delta !== 0) {
      scrollArea.scrollTop += delta
    }
  }, [sessions])

  useEffect(() => {
    if (workspace || !projectContextMenu) return
    void ensureOpenTargets()
  }, [ensureOpenTargets, projectContextMenu, workspace])

  const closeAllSidebarMenus = useCallback(() => {
    closeSessionMenu()
    setProjectContextMenu(null)
    setProjectHeaderMenu(null)
    setProjectHeaderSubmenu(null)
  }, [closeSessionMenu])

  useEffect(() => {
    if (!sidebarOpen || (touch && activeModal)) closeAllSidebarMenus()
  }, [sidebarOpen, touch, activeModal, closeAllSidebarMenus])

  const createOpen = projectHeaderMenu?.type === 'create'
  const menuOpen = !!(contextMenu || projectContextMenu || projectHeaderMenu || projectHeaderSubmenu)
  // Each menu already stops propagation on its own container, so listing them
  // as "inside" reproduces the previous behavior. `triggerRef` covers the two
  // project-header buttons: without it their own click would reopen the menu
  // this hook just closed.
  useDismissable({
    open: !touch && !createOpen && menuOpen,
    refs: [sessionContextMenuRef, projectContextMenuRef, projectHeaderMenuRef, projectHeaderSubmenuRef],
    triggerRef: projectHeaderActionsRef,
    onDismiss: closeAllSidebarMenus,
  })

  // Open archive tabs keep their metadata in the store, outside the default list.
  const filteredSessions = useMemo(() => sessions.filter((session) => !session.archived), [sessions])

  const projectGroups = useMemo(
    () => groupByProject(filteredSessions, projectSortBy, resolveProjectDisplayName, projectArchivedTotals),
    [filteredSessions, projectDisplayNameRevision, projectSortBy, projectArchivedTotals, workspace, workspace?.connected],
  )
  // A paired host can change the spelling of a root between snapshots. Resolve
  // aliases to the current original path and retain keys for unloaded projects.
  const { projectOrder, pinnedProjectKeys, hiddenProjectKeys, collapsedProjectKeys, currentProjectKey } = useMemo(() => {
    if (!workspace) return {
      projectOrder: storedOrder,
      pinnedProjectKeys: storedPins,
      hiddenProjectKeys: storedHidden,
      collapsedProjectKeys: storedCollapsed,
      currentProjectKey: (key: string) => key,
    }
    const roots = new Map(projectGroups.map(({ key }) => [normalizePathKey(key), key]))
    const currentProjectKey = (key: string) => roots.get(normalizePathKey(key)) ?? key
    return {
      projectOrder: [...new Set(storedOrder.map(currentProjectKey))],
      pinnedProjectKeys: new Set([...storedPins].map(currentProjectKey)),
      hiddenProjectKeys: new Set([...storedHidden].map(currentProjectKey)),
      collapsedProjectKeys: new Set([...storedCollapsed].map(currentProjectKey)),
      currentProjectKey,
    }
  }, [workspace, projectGroups, storedOrder, storedPins, storedHidden, storedCollapsed])
  const orderedProjectGroups = useMemo(
    () => applyProjectOrder(projectGroups, projectOrder, pinnedProjectKeys, projectOrganization, projectSortBy),
    [projectGroups, projectOrder, pinnedProjectKeys, projectOrganization, projectSortBy],
  )
  const visibleProjectGroups = useMemo(() => {
    if (hiddenProjectKeys.size === 0) return orderedProjectGroups
    return orderedProjectGroups.filter((project) => (
      !hiddenProjectKeys.has(project.key)
    ))
  }, [hiddenProjectKeys, orderedProjectGroups])
  const searchableProjects = useMemo(() => visibleProjectGroups.filter(
    project => project.sessions.length > 0 || (projectSessionTotals[project.key] ?? 0) > 0,
  ), [visibleProjectGroups, projectSessionTotals])
  /**
   * 任务视图和「整理侧边栏 → 按时间顺序」是同一个状态：铃铛亮 ⟺ 组织方式是
   * `time`。这个选项本来就承诺按时间排，此前却仍旧按工作区分组，两个入口指向
   * 一份持久化偏好比再引入一个平行开关更省事，也不会有两处互相说不通的状态。
   */
  const isTaskView = projectOrganization === 'time'
  useLayoutEffect(() => {
    if (projectContextMenu && (projectContextMenu.workspace !== workspace || projectContextMenu.owner.aborted)) {
      setProjectContextMenu(null)
    }
    if (phoneRename && (
      workspace !== phoneRename.workspace || !workspace?.connected || !sidebarOpen || activeModal ||
      isTaskView || isBatchMode || archiveView || hiddenProjectKeys.has(currentProjectKey(phoneRename.root))
    )) setPhoneRename(null)
  }, [projectContextMenu, workspace, workspace?.connected, phoneRename, sidebarOpen, activeModal,
    isTaskView, isBatchMode, archiveView, hiddenProjectKeys, currentProjectKey, setPhoneRename])
  const showInitialLoading = isLoading && sessions.length === 0
  const showRefreshLoading = showInitialLoading
  // Every index state is an implementation detail of how the list is loaded,
  // not something the user acts on. Even `degraded` only changes the source
  // the list is read from — the rows, their order, and search results stay
  // identical — so it stays silent in both the visible sidebar and the live
  // region instead of taking a row to explain itself.
  const selectedCount = selectedSessionIds.size
  // AppShell owns the phone poll and reconciles it with the connected sockets.
  const activity = workspace?.connected ? liveActivity : undefined
  const { runningSessionIds, permissionSessionIds } = useMemo(() => {
    const runningSessionIds = new Set(runningChatSessionIds)
    const permissionSessionIds = new Set(attentionSessionIdList)
    for (const tab of tabs) {
      if (tab.type === 'session' && tab.status === 'running') runningSessionIds.add(tab.sessionId)
    }
    activity?.forEach((state, id) => {
      if (state === 'waiting') permissionSessionIds.add(id)
      else runningSessionIds.add(id)
    })
    return { runningSessionIds, permissionSessionIds }
  }, [activity, attentionSessionIdList, runningChatSessionIds, tabs])
  useMobileWaitingSessions(workspace?.connected ? permissionSessionIds : undefined, storedHidden)
  // A team plan can outlive the turn. Its marker alone must not block archive.
  const attentionSessionIds = useMemo(() => teamReviewIds.size
    ? new Set([...permissionSessionIds, ...teamReviewIds])
    : permissionSessionIds, [permissionSessionIds, teamReviewIds])
  const inboxVisible = (sidebarOpen && isTaskView && !archiveView) || activeModal === 'globalSearch'
  const inbox = useTaskInbox(inboxVisible, sessions, runningSessionIds)
  // While the detailed inbox is loading, a phone wait has no request identity
  // or count. Keep real decisions and reminders in charge of their own rows.
  const taskActivity = useMemo(() => {
    if (!isTaskView || !workspace?.connected || inbox.complete || !attentionSessionIds.size) {
      return { items: inbox.items, ids: inbox.attention.ids }
    }
    const items = new Map(inbox.items)
    const ids = new Set(inbox.attention.ids)
    for (const id of attentionSessionIds) {
      const item = items.get(id)
      if (!item || item.reminder || needsDecision(item)) continue
      items.set(id, { ...item, uncertain: true })
      ids.add(id)
    }
    return { items, ids }
  }, [attentionSessionIds, inbox.attention.ids, inbox.complete, inbox.items, isTaskView, workspace?.connected])
  const forgetInboxRows = inbox.forget
  const openInboxTask = useOpenInboxTask(onNavigate)
  const sessionsById = useMemo(() => {
    const rows = new Map(sessions.map(session => [session.id, session]))
    if (isTaskView) {
      for (const [id, item] of inbox.items) rows.set(id, item.session)
    }
    return rows
  }, [inbox.items, isTaskView, sessions])
  const actionSession = sessionAction && sessionsById.get(sessionAction.id)
  useLayoutEffect(() => {
    // A task outside the recent list can disappear in an inbox refresh alone.
    if (sessionAction?.inboxOnly && !currentSessionFor(sessionAction, sessionsById.get(sessionAction.id))) updateSessionAction(null)
    if (rename?.inboxOnly && !currentSessionFor(rename, sessionsById.get(rename.id))) setRename(null)
  }, [rename, sessionAction, sessionsById, setRename, updateSessionAction])
  const pinnedRows = useMemo(() => pinnedIds.flatMap(id => {
    const row = sessionsById.get(id)
    return row && !row.archived && !hiddenProjectKeys.has(currentProjectKey(getSessionProjectKey(row))) ? [row] : []
  }), [pinnedIds, sessionsById, hiddenProjectKeys, currentProjectKey])
  const archiveBusy = useCallback((id: string) => {
    if (runningSessionIds.has(id) || permissionSessionIds.has(id)) return true
    const item = inbox.items.get(id)
    if (!item) return false
    if (item.execution === 'running' || item.execution === 'waiting_team' || item.uncertain) return true
    const idleTeamReview = workspace?.connected && teamReviewIds.has(id)
    return item.decisions.some(decision => !idleTeamReview || decision.kind !== 'team_plan')
  }, [permissionSessionIds, inbox.items, runningSessionIds, teamReviewIds, workspace?.connected])
  // Row times ("10m ago") and the task view's day buckets read the clock. They
  // used to refresh as a side effect of re-rendering on every streamed token;
  // a minute tick keeps them current without that.
  const [clockMinute, setClockMinute] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setClockMinute(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])
  const taskGroups = useMemo(() => {
    if (!isTaskView) return []
    // 隐藏的项目在任务视图里也要隐藏，否则两个视图对「有哪些会话」说法不一致。
    const visible = [...taskActivity.items.values()].filter(({ session }) =>
      !pinned.has(session.id) && !hiddenProjectKeys.has(currentProjectKey(getSessionProjectKey(session))))
    // `clockMinute` only schedules the regrouping; the buckets read the clock now.
    void clockMinute
    return groupTaskInbox(visible, Date.now())
  }, [clockMinute, currentProjectKey, hiddenProjectKeys, taskActivity.items, isTaskView, pinned])
  const displayedGroups = useMemo(() => pinnedRows.length
    ? [{ id: 'pinned' as const, sessions: pinnedRows }, ...taskGroups] : taskGroups, [pinnedRows, taskGroups])
  const filteredSessionIds = useMemo(() => [
    ...displayedGroups.flatMap(group => group.sessions.map(row => row.id)),
    ...(isTaskView ? [] : visibleProjectGroups.flatMap(group => group.sessions.filter(row => !pinned.has(row.id)).map(row => row.id))),
  ], [displayedGroups, isTaskView, pinned, visibleProjectGroups])
  const workspaceLabelFor = useCallback(
    (session: SessionListItem) => getSessionWorkspaceLabel(session, resolveProjectDisplayName),
    // 改过的项目名要跟着变；与 projectGroups 同一个 revision 依赖。
    [projectDisplayNameRevision, workspace, workspace?.connected],
  )
  const pendingBatchDeleteSessions = useMemo(
    () => (pendingBatchDeleteSessionIds ?? [])
      .map((sessionId) => sessionsById.get(sessionId))
      .filter((session): session is SessionListItem => Boolean(session)),
    [pendingBatchDeleteSessionIds, sessionsById],
  )
  const expanded = sidebarOpen
  const needsGroupAttention = (row: SessionListItem) => row.id !== activeTabId &&
    (teamReviewIds.has(row.id) || (!!workspace?.connected && permissionSessionIds.has(row.id)))
  const railReview = !expanded && !onNavigate && attentionSessionIds.size > 0 &&
    visibleProjectGroups.some(project => project.sessions.some(needsGroupAttention))
  // Only the packaged app has a version worth showing; the browser host
  // answers with a placeholder.
  const [appVersion, setAppVersion] = useState<string | null>(null)
  useEffect(() => {
    if (!isDesktopRuntime) return
    let cancelled = false
    Promise.resolve()
      .then(() => desktopHost.app.getVersion())
      .then((version) => {
        if (!cancelled && typeof version === 'string' && version.trim()) setAppVersion(version.trim())
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const applySidebarProjectPreferences = useCallback((preferences: SidebarProjectPreferences) => {
    setProjectOrder(preferences.projectOrder)
    setPinnedProjectKeys(new Set(preferences.pinnedProjects))
    setHiddenProjectKeys(new Set(preferences.hiddenProjects))
    setProjectOrganizationState(preferences.projectOrganization)
    setProjectSortByState(preferences.projectSortBy)
  }, [])

  const persistSidebarProjectPreferences = useCallback((preferences: SidebarProjectPreferences) => {
    const normalized = normalizeSidebarProjectPreferences(preferences)
    sidebarPreferenceRevisionRef.current += 1
    writeCachedSidebarProjectPreferences(normalized)
    // The phone bridge has no desktop UI preference routes.
    if (workspace) return
    if (desktopUiPreferencesRequest) {
      const request = desktopUiPreferencesRequest
      queueMicrotask(() => onDesktopUiPreferencesConsumed?.(request))
    }
    void desktopUiPreferencesApi.updateSidebarPreferences(normalized).catch(() => undefined)
  }, [desktopUiPreferencesRequest, onDesktopUiPreferencesConsumed, workspace])

  const restoreHiddenProjectForWorkDir = useCallback((workDir: string | null | undefined) => {
    if (!workDir) return
    setHiddenProjectKeys((current) => {
      const next = new Set([...current].filter((projectKey) => !projectPathMatches(projectKey, workDir, !!workspace)))
      if (next.size === current.size) return current
      persistSidebarProjectPreferences(buildSidebarProjectPreferences(
        projectOrder,
        pinnedProjectKeys,
        next,
        projectOrganization,
        projectSortBy,
      ))
      return next
    })
  }, [persistSidebarProjectPreferences, pinnedProjectKeys, projectOrder, projectOrganization, projectSortBy, workspace])

  useEffect(() => {
    if (workspace || !desktopUiPreferencesRequest) return

    let cancelled = false
    const request = desktopUiPreferencesRequest
    const startRevision = sidebarPreferenceRevisionRef.current

    void request
      .then((response) => {
        if (cancelled) return
        if (startRevision !== sidebarPreferenceRevisionRef.current) return

        const localPreferences = readCachedSidebarProjectPreferences()
        const serverPreferences = normalizeSidebarProjectPreferences(response.preferences.sidebar)
        const effectivePreferences = response.exists ? serverPreferences : localPreferences

        applySidebarProjectPreferences(effectivePreferences)
        writeCachedSidebarProjectPreferences(effectivePreferences)

        if (!response.exists && hasSidebarProjectPreferences(localPreferences)) {
          void desktopUiPreferencesApi.updateSidebarPreferences(localPreferences).catch(() => undefined)
        }
      })
      .catch(() => {
        // The sidebar remains usable with the local cache if the server is still booting.
      })
      .finally(() => {
        if (!cancelled) onDesktopUiPreferencesConsumed?.(request)
      })

    return () => {
      cancelled = true
    }
  }, [applySidebarProjectPreferences, desktopUiPreferencesRequest, onDesktopUiPreferencesConsumed, workspace])

  const handleContextMenu = useCallback((e: React.MouseEvent, id: string) => {
    e.preventDefault()
    const session = sessionsById.get(id)
    if (isBatchMode || !session || session.archived || isDeleting) return
    const action: SessionAction = {
      kind: 'menu', x: e.clientX, y: e.clientY, id, owner: menuOwner,
      inboxOnly: isTaskView && !sessions.some(row => row.id === id),
      createdAt: session.createdAt, projectKey: getSessionProjectCompareKey(session),
    }
    if (currentSessionFor(action, session)) updateSessionAction(action)
  }, [isBatchMode, isDeleting, isTaskView, menuOwner, sessions, sessionsById, updateSessionAction])

  const onSessionMenuItem = (run: (session: SessionListItem) => void) => () => {
    if (!contextMenu || activeAction.current !== contextMenu) return
    const session = currentSessionFor(contextMenu, sessionsById.get(contextMenu.id))
    closeSessionMenu()
    if (session) run(session)
  }

  const renderSessionActions = touch && !isBatchMode ? (session: SessionListItem) => (
    <IconButton
      icon={<Ellipsis size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
      label={t('echoflowsihub.more', { name: session.title || t('tabs.untitled') })}
      aria-haspopup="dialog"
      aria-expanded={contextMenu?.id === session.id}
      onClick={(event) => handleContextMenu(event, session.id)}
      size="2xl"
      tone="muted"
      surface="sidebar"
    />
  ) : undefined

  const handleProjectDragStart = useCallback((event: React.DragEvent, projectKey: string) => {
    if (isBatchMode) {
      event.preventDefault()
      return
    }
    suppressProjectClickRef.current = projectKey
    setDraggingProjectKey(projectKey)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', projectKey)
  }, [isBatchMode])

  const handleProjectDragOver = useCallback((event: React.DragEvent<HTMLElement>, projectKey: string) => {
    const sourceProjectKey = draggingProjectKey || event.dataTransfer.getData('text/plain')
    if (!sourceProjectKey || sourceProjectKey === projectKey || pinnedProjectKeys.has(sourceProjectKey) !== pinnedProjectKeys.has(projectKey)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    const position = getProjectDropPosition(event)
    setProjectDropTarget((current) => (
      current?.key === projectKey && current.position === position
        ? current
        : { key: projectKey, position }
    ))
  }, [draggingProjectKey, pinnedProjectKeys])

  const clearProjectDragState = useCallback(() => {
    setDraggingProjectKey(null)
    setProjectDropTarget(null)
    window.setTimeout(() => {
      suppressProjectClickRef.current = null
    }, 0)
  }, [])

  const moveProject = useCallback((sourceProjectKey: string, targetProjectKey: string, dropPosition: 'before' | 'after') => {
    setProjectContextMenu(null)
    if (!sourceProjectKey || sourceProjectKey === targetProjectKey ||
      !orderedProjectGroups.some(project => project.key === sourceProjectKey) ||
      pinnedProjectKeys.has(sourceProjectKey) !== pinnedProjectKeys.has(targetProjectKey)) {
      return
    }

    if (pinnedProjectKeys.has(sourceProjectKey)) {
      const next = new Set(moveProjectKey([...pinnedProjectKeys], sourceProjectKey, targetProjectKey, dropPosition))
      setPinnedProjectKeys(next)
      persistSidebarProjectPreferences(buildSidebarProjectPreferences(projectOrder, next, hiddenProjectKeys, projectOrganization, projectSortBy))
      return
    }
    const loadedOrder = orderedProjectGroups.filter(project => !pinnedProjectKeys.has(project.key)).map(project => project.key)
    const nextOrder = moveProjectKey(
      workspace ? [...new Set([...projectOrder, ...loadedOrder])] : loadedOrder,
      sourceProjectKey,
      targetProjectKey,
      dropPosition,
    )
    setProjectOrder(nextOrder)
    persistSidebarProjectPreferences(buildSidebarProjectPreferences(nextOrder, pinnedProjectKeys, hiddenProjectKeys, projectOrganization, projectSortBy))
  }, [hiddenProjectKeys, orderedProjectGroups, persistSidebarProjectPreferences, pinnedProjectKeys, projectOrder, projectOrganization, projectSortBy, workspace])

  const handleProjectDrop = useCallback((event: React.DragEvent<HTMLElement>, targetProjectKey: string) => {
    event.preventDefault()
    const sourceProjectKey = draggingProjectKey || event.dataTransfer.getData('text/plain')
    const dropPosition = projectDropTarget?.key === targetProjectKey
      ? projectDropTarget.position
      : getProjectDropPosition(event)
    moveProject(sourceProjectKey, targetProjectKey, dropPosition)
    clearProjectDragState()
  }, [clearProjectDragState, draggingProjectKey, moveProject, projectDropTarget])

  const openDraftForWorkDir = useCallback((workDir?: string) => {
    closeAllSidebarMenus()
    // Do not allocate a standard server session before the user can choose
    // the immutable agent profile in the new-chat composer.
    useUIStore.getState().startNewSessionDraft(workDir)
    const draft = useUIStore.getState().newSessionDraft
    // A phone draft can target a different folder, even from the blank origin.
    restoreHiddenProjectForWorkDir(draft?.origin ?? draft?.workDir ?? workDir)
    if (draft?.hasContent && workDir !== undefined) {
      const sameProject = draft.origin === undefined
        ? draft.workDir === workDir
        : normalizePathKey(draft.origin) === normalizePathKey(workDir)
      if (!sameProject) addToast({ type: 'info', message: t('sidebar.draftResumed') })
    }
    useSessionStore.getState().setActiveSession(null)
    useTabStore.getState().setActiveTab(null)
    onNavigate?.()
  }, [addToast, closeAllSidebarMenus, onNavigate, restoreHiddenProjectForWorkDir, t])

  // "New session" and its Cmd+N shortcut: a session in the project of the
  // chat on screen, with profile selection before its first send.
  const createSessionInCurrentProject = useCallback(() => {
    const currentTabId = useTabStore.getState().activeTabId
    const currentSession = currentTabId
      ? useSessionStore.getState().sessions.find((s) => s.id === currentTabId)
      : null
    // With no chat selected, let the store keep the mounted composer and its origin.
    openDraftForWorkDir(getSessionSeedWorkDir(currentSession))
  }, [openDraftForWorkDir])
  const newSessionRequest = useUIStore((s) => s.newSessionRequest)
  const handledNewSessionRequest = useRef(newSessionRequest)
  useEffect(() => {
    if (newSessionRequest === handledNewSessionRequest.current) return
    handledNewSessionRequest.current = newSessionRequest
    createSessionInCurrentProject()
  }, [createSessionInCurrentProject, newSessionRequest])

  const setCreateOpen = useCallback((open: boolean) => {
    if (open) {
      closeAllSidebarMenus()
      setProjectHeaderMenu({ type: 'create' })
    } else {
      setProjectHeaderMenu(current => current?.type === 'create' ? null : current)
    }
  }, [closeAllSidebarMenus])

  const openProjectHeaderMenu = useCallback((event: React.MouseEvent) => {
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    const width = 270
    setProjectContextMenu(null)
    closeSessionMenu()
    setProjectHeaderSubmenu(null)
    setProjectHeaderMenu({
      type: 'main',
      x: Math.max(10, Math.min(rect.right - width, window.innerWidth - width - 10)),
      y: rect.bottom + 8,
    })
  }, [closeSessionMenu])

  const openProjectHeaderSubmenu = useCallback((event: React.MouseEvent, type: 'organize' | 'sort') => {
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    const width = type === 'sort' ? 230 : 260
    setProjectHeaderSubmenu({
      type,
      x: Math.max(10, Math.min(rect.right + 8, window.innerWidth - width - 10)),
      y: Math.max(10, Math.min(rect.top - 8, window.innerHeight - 170)),
    })
  }, [])

  const updateProjectOrganization = useCallback((organization: SidebarProjectOrganization) => {
    setProjectHeaderMenu(null)
    setProjectHeaderSubmenu(null)
    setProjectOrganizationState(organization)
    const nextOrder = organization === 'project' || organization === 'time' ? [] : projectOrder
    if (nextOrder !== projectOrder) setProjectOrder(nextOrder)
    persistSidebarProjectPreferences(buildSidebarProjectPreferences(
      nextOrder,
      pinnedProjectKeys,
      hiddenProjectKeys,
      organization,
      projectSortBy,
    ))
  }, [hiddenProjectKeys, persistSidebarProjectPreferences, pinnedProjectKeys, projectOrder, projectSortBy])

  /**
   * 关掉任务视图要回到「上一次用的分组方式」，而不是硬回默认值：按项目排过的
   * 人切一次任务视图再切回来，不该被悄悄改成近期项目。
   */
  const lastGroupedOrganizationRef = useRef<SidebarProjectOrganization>('recentProject')
  useEffect(() => {
    if (projectOrganization !== 'time') lastGroupedOrganizationRef.current = projectOrganization
  }, [projectOrganization])

  const toggleTaskView = useCallback(() => {
    updateProjectOrganization(isTaskView ? lastGroupedOrganizationRef.current : 'time')
  }, [isTaskView, updateProjectOrganization])

  const updateProjectSortBy = useCallback((sortBy: SidebarProjectSortBy) => {
    setProjectHeaderMenu(null)
    setProjectHeaderSubmenu(null)
    setProjectSortByState(sortBy)
    const nextOrder: string[] = []
    setProjectOrder(nextOrder)
    persistSidebarProjectPreferences(buildSidebarProjectPreferences(
      nextOrder,
      pinnedProjectKeys,
      hiddenProjectKeys,
      projectOrganization,
      sortBy,
    ))
  }, [hiddenProjectKeys, persistSidebarProjectPreferences, pinnedProjectKeys, projectOrganization])

  useLayoutEffect(() => {
    if (!locateProject || !sidebarOpen || isTaskView || archiveView) return
    const header = [...(sessionScrollAreaRef.current?.querySelectorAll<HTMLButtonElement>('[data-project-key]') ?? [])]
      .find(node => node.dataset.projectKey === locateProject)
    if (!header) return
    header.scrollIntoView?.({ block: 'nearest' })
    header.focus({ preventScroll: true })
    setLocateProject(null)
  }, [locateProject, sidebarOpen, isTaskView, archiveView, visibleProjectGroups])

  function showProject(key: string) {
    setArchiveView(null)
    if (!sidebarOpen) useUIStore.getState().setSidebarOpen(true)
    if (isTaskView) updateProjectOrganization(lastGroupedOrganizationRef.current)
    if (collapsedProjectKeys.has(key)) {
      const next = new Set(collapsedProjectKeys)
      next.delete(key)
      writeStoredProjectCollapsed(next)
      setCollapsedProjectKeys(next)
    }
    setLocateProject(key)
  }

  const closeProjectEditor = useCallback(() => {
    projectRootLookupRevisionRef.current += 1
    projectRootLookupRef.current = null
    setProjectEditor(null)
    setProjectEditorError(null)
  }, [])

  const openProjectCreator = useCallback(() => {
    projectRootLookupRevisionRef.current += 1
    projectRootLookupRef.current = null
    setProjectHeaderMenu(null)
    setProjectHeaderSubmenu(null)
    setProjectEditorError(null)
    setProjectEditor({
      mode: 'create',
      sourceFolder: '',
      logicalRoot: '',
      suggestedName: '',
    })
  }, [])

  const updateProjectCreatorSourceFolder = useCallback((sourceFolder: string) => {
    const lookupRevision = ++projectRootLookupRevisionRef.current
    const fallbackSuggestedName = sourceFolder ? projectTitle(sourceFolder) : ''
    setProjectEditor((current) => current?.mode === 'create'
      ? {
        ...current,
        sourceFolder,
        logicalRoot: sourceFolder,
        suggestedName: fallbackSuggestedName,
      }
      : current)

    if (!sourceFolder.trim()) {
      projectRootLookupRef.current = null
      return
    }

    const request = sessionsApi.getRepositoryContext(sourceFolder)
    projectRootLookupRef.current = { sourceFolder, request }
    void request
      .then((context) => {
        if (projectRootLookupRevisionRef.current !== lookupRevision) return
        const logicalRoot = context.repoRoot || context.workDir || sourceFolder
        setProjectEditor((current) => current?.mode === 'create' && current.sourceFolder === sourceFolder
          ? {
            ...current,
            logicalRoot,
            suggestedName: projectTitle(logicalRoot),
          }
          : current)
      })
      .catch(() => {
        if (projectRootLookupRef.current?.request === request) {
          projectRootLookupRef.current = null
        }
      })
  }, [])

  const submitProjectCreation = useCallback(async ({ name, sourceFolder, logicalRoot, additionalDirectories }: ProjectEditorSubmission) => {
    setProjectEditorLoading(true)
    setProjectEditorError(null)
    try {
      const cachedLookup = projectRootLookupRef.current
      const contextRequest = (cachedLookup?.sourceFolder === sourceFolder
        ? cachedLookup.request
        : sessionsApi.getRepositoryContext(sourceFolder))
        .catch(() => null)
      const { projectKey } = await desktopUiPreferencesApi.updateProjectDirectories(sourceFolder, additionalDirectories)
      const { createSession } = useSessionStore.getState()
      const sessionId = projectKey === sourceFolder
        ? await createSession(sourceFolder)
        : await createSession(sourceFolder, { projectKey })
      restoreHiddenProjectForWorkDir(sourceFolder)

      useTabStore.getState().openTab(sessionId, t('sidebar.newSession'))
      useChatStore.getState().connectToSession(sessionId)
      closeProjectEditor()

      const context = await contextRequest
      const resolvedLogicalRoot = context?.repoRoot || context?.workDir || logicalRoot || sourceFolder
      try {
        await saveProjectDisplayName(resolvedLogicalRoot, name)
      } catch (displayNameError) {
        addToast({
          type: 'error',
          message: displayNameError instanceof Error
            ? displayNameError.message
            : t('sidebar.projectEditor.actionFailed'),
        })
      }
    } catch (error) {
      setProjectEditorError(error instanceof Error ? error.message : t('sidebar.sessionListFailed'))
    } finally {
      setProjectEditorLoading(false)
    }
  }, [addToast, closeProjectEditor, restoreHiddenProjectForWorkDir, t])

  const openProjectEditor = useCallback((project: ProjectGroup) => {
    if (project.key === 'unknown' || !project.workDir) return
    projectRootLookupRevisionRef.current += 1
    setProjectContextMenu(null)
    setProjectEditorError(null)
    setProjectEditor({ mode: 'edit', logicalRoot: project.key })
  }, [])

  const submitProjectEdit = useCallback(async ({ name, logicalRoot, additionalDirectories }: ProjectEditorSubmission) => {
    setProjectEditorLoading(true)
    setProjectEditorError(null)
    try {
      await desktopUiPreferencesApi.updateProjectDirectories(logicalRoot, additionalDirectories)
      await saveProjectDisplayName(logicalRoot, name)
      closeProjectEditor()
    } catch (error) {
      setProjectEditorError(error instanceof Error ? error.message : t('sidebar.sessionListFailed'))
    } finally {
      setProjectEditorLoading(false)
    }
  }, [closeProjectEditor, t])

  const restoreProjectFolderName = useCallback(async (logicalRoot: string) => {
    setProjectEditorLoading(true)
    setProjectEditorError(null)
    try {
      await resetProjectDisplayName(logicalRoot)
    } catch (error) {
      setProjectEditorError(error instanceof Error ? error.message : t('sidebar.sessionListFailed'))
      throw error
    } finally {
      setProjectEditorLoading(false)
    }
  }, [t])

  const togglePinnedProject = useCallback((projectKey: string) => {
    setProjectContextMenu(null)
    const next = new Set([projectKey, ...pinnedProjectKeys])
    if (pinnedProjectKeys.has(projectKey)) next.delete(projectKey)
    setPinnedProjectKeys(next)
    persistSidebarProjectPreferences(buildSidebarProjectPreferences(projectOrder, next, hiddenProjectKeys, projectOrganization, projectSortBy))
  }, [hiddenProjectKeys, persistSidebarProjectPreferences, pinnedProjectKeys, projectOrder, projectOrganization, projectSortBy])

  const restoreAllHiddenProjects = useCallback(() => {
    setProjectHeaderMenu(null)
    setProjectHeaderSubmenu(null)
    setHiddenProjectKeys((current) => {
      if (current.size === 0) return current
      const next = new Set<string>()
      persistSidebarProjectPreferences(buildSidebarProjectPreferences(
        projectOrder,
        pinnedProjectKeys,
        next,
        projectOrganization,
        projectSortBy,
      ))
      return next
    })
  }, [persistSidebarProjectPreferences, pinnedProjectKeys, projectOrder, projectOrganization, projectSortBy])

  const toggleHiddenProject = useCallback((project: ProjectGroup) => {
    const wasHidden = hiddenProjectKeys.has(project.key)
    setProjectContextMenu(null)
    setHiddenProjectKeys((current) => {
      const next = new Set(current)
      if (next.has(project.key)) {
        next.delete(project.key)
      } else {
        next.add(project.key)
      }
      persistSidebarProjectPreferences(buildSidebarProjectPreferences(projectOrder, pinnedProjectKeys, next, projectOrganization, projectSortBy))
      return next
    })
    if (!wasHidden) {
      addToast({
        type: 'info',
        message: t('sidebar.projectHidden', { project: project.title }),
      })
    }
  }, [addToast, hiddenProjectKeys, persistSidebarProjectPreferences, pinnedProjectKeys, projectOrder, projectOrganization, projectSortBy, t])

  const hideProjectFromSidebar = useCallback((project: ProjectGroup) => {
    setProjectContextMenu(null)
    if (hiddenProjectKeys.has(project.key)) return

    setHiddenProjectKeys((current) => {
      if (current.has(project.key)) return current
      const next = new Set(current)
      next.add(project.key)
      persistSidebarProjectPreferences(buildSidebarProjectPreferences(projectOrder, pinnedProjectKeys, next, projectOrganization, projectSortBy))
      return next
    })
    addToast({
      type: 'info',
      message: t('sidebar.projectHidden', { project: project.title }),
    })
  }, [addToast, hiddenProjectKeys, persistSidebarProjectPreferences, pinnedProjectKeys, projectOrder, projectOrganization, projectSortBy, t])

  const openProjectInFileManager = useCallback(async (project: ProjectGroup, owner: AbortSignal) => {
    if (owner.aborted) return
    setProjectContextMenu(null)
    try {
      if (!project.workDir) {
        throw new Error(t('sidebar.openInFileManagerUnavailable'))
      }
      const store = useOpenTargetStore.getState()
      await store.ensureTargets()
      if (owner.aborted) return
      const { targets } = useOpenTargetStore.getState()
      const target = targets.find((item) => item.id === 'finder')
        ?? targets.find((item) => item.kind === 'file_manager')
      if (!target) {
        throw new Error(t('sidebar.openInFileManagerUnavailable'))
      }
      await store.openTarget(target.id, project.workDir)
    } catch (error) {
      if (owner.aborted) return
      addToast({
        type: 'error',
        message: error instanceof Error ? error.message : t('sidebar.openInFileManagerFailed'),
      })
    }
  }, [addToast, t])

  useEffect(() => subscribeConnection(() => {
    setRename(null)
    setPhoneRename(null)
    setProjectContextMenu(null)
    updateSessionAction(null)
    setPendingBatchDeleteSessionIds(null)
    setIsDeleting(false)
    setIsBatchArchiving(false)
  }), [setRename, setPhoneRename, updateSessionAction])

  const showArchiveUndo = useCallback((owner: AbortSignal, ids: string[], message: string) => {
    const undo = async () => {
      if (owner.aborted) return
      const { failures } = await setSessionsArchived(ids, false)
      if (!owner.aborted && failures.length > 0) addToast({ type: 'error', message: t('sidebar.archiveRestoreFailed') })
    }
    archiveUndoOwners.set(undo, owner)
    owner.addEventListener('abort', dismissExpiredArchiveUndos, { once: true })
    addToast({
      type: 'success',
      message,
      duration: ARCHIVE_UNDO_DURATION_MS,
      action: { label: t('common.undo'), onClick: undo },
    })
  }, [addToast, setSessionsArchived, t])

  const handleArchive = useCallback(async (session: SessionListItem) => {
    const owner = connectionSignal()
    const { id } = session
    const title = session.title || t('tabs.untitled')
    try {
      await setSessionArchived(id, true)
    } catch (error) {
      if (owner.aborted) return
      addToast({
        type: 'error',
        message: t(error instanceof ApiError && error.status === 409 ? 'sidebar.archiveBusy' : 'sidebar.archiveFailed'),
      })
      return
    }
    if (owner.aborted) return
    forgetInboxRows([id])
    showArchiveUndo(owner, [id], t('sidebar.archivedToast', { title }))
  }, [addToast, forgetInboxRows, setSessionArchived, showArchiveUndo, t])

  const confirmDelete = useCallback(async () => {
    if (pendingDelete?.kind !== 'confirm' || activeAction.current !== pendingDelete || isDeleting) return
    if (!currentSessionFor(pendingDelete, sessionsById.get(pendingDelete.id))) {
      updateSessionAction(null)
      return
    }
    const { id, owner } = pendingDelete
    const request = { ...pendingDelete, kind: 'deleting' as const }
    updateSessionAction(request)
    setIsDeleting(true)
    try {
      await deleteSession(id)
    } catch (error) {
      if (owner.aborted || activeAction.current !== request) return
      if (isSessionDeleteAbort(error)) updateSessionAction(null)
      else {
        updateSessionAction(pendingDelete)
        addToast({ type: 'error', message: t('mobile.session.deleteFailed') })
      }
      return
    } finally {
      if (!owner.aborted) setIsDeleting(false)
    }
    if (owner.aborted) return
    // A successful store delete removes the row before this continuation runs.
    forgetPins([id])
    forgetInboxRows([id])
    disconnectSession(id)
    releaseWorkspaceSession(id)
    closeTab(id)
    if (activeAction.current === request) updateSessionAction(null)
  }, [activeAction, addToast, closeTab, deleteSession, disconnectSession, forgetInboxRows, forgetPins, isDeleting, pendingDelete, sessionsById, t, updateSessionAction])

  const handleBatchSessionClick = useCallback((event: React.MouseEvent, id: string) => {
    if (event.shiftKey && lastSelectedSessionId) {
      const start = filteredSessionIds.indexOf(lastSelectedSessionId)
      const end = filteredSessionIds.indexOf(id)
      if (start >= 0 && end >= 0) {
        const [from, to] = start < end ? [start, end] : [end, start]
        selectSessions(filteredSessionIds.slice(from, to + 1))
        setLastSelectedSessionId(id)
        return
      }
    }

    toggleSessionSelected(id)
    setLastSelectedSessionId(id)
  }, [filteredSessionIds, lastSelectedSessionId, selectSessions, toggleSessionSelected])

  /** 两个视图共用一份「点会话行」的行为，避免任务视图漏掉批量模式这一支。 */
  const handleSessionRowClick = useCallback((event: React.MouseEvent, session: SessionListItem) => {
    if (isBatchMode) {
      handleBatchSessionClick(event, session.id)
      return
    }
    const item = isTaskView && inbox.items.get(session.id)
    if (workspace && permissionSessionIds.has(session.id)) {
      if (menuOwner.aborted || workspace !== getPhoneWorkspace() || !workspace.connected) return
      const state = useSessionStore.getState()
      const row = state.sessions.find(candidate => candidate.id === session.id)
      if (row?.archived || state.archivedSessionIds.has(session.id) || (!row && !item)) return
      if (row) showMobileSessionChat(row.id)
    }
    if (item) {
      void openInboxTask(item, item.decisions[0] ?? (item.reviewCount ? 'review' : undefined))
      return
    }
    useSessionStore.getState().openHistoricalSession(session)
    useChatStore.getState().connectToSession(session.id)
    onNavigate?.()
  }, [handleBatchSessionClick, inbox.items, isBatchMode, isTaskView, menuOwner, onNavigate, openInboxTask, permissionSessionIds, workspace])

  const handleExitBatchMode = useCallback(() => {
    exitBatchMode()
    setLastSelectedSessionId(null)
    setPendingBatchDeleteSessionIds(null)
  }, [exitBatchMode])

  const openArchiveView = useCallback((projectRoot?: string) => {
    closeAllSidebarMenus()
    if (isBatchMode) handleExitBatchMode()
    setArchiveView({ projectRoot })
  }, [closeAllSidebarMenus, handleExitBatchMode, isBatchMode])

  const handleBatchArchive = useCallback(async (ids: string[]) => {
    const owner = connectionSignal()
    // Running or waiting sessions would be refused one by one; skip them up
    // front and count them with the server's refusals.
    const busyIds = ids.filter(archiveBusy)
    const eligibleIds = ids.filter((id) => !busyIds.includes(id))
    setIsBatchArchiving(true)
    try {
      const { successes, failures } = eligibleIds.length > 0
        ? await setSessionsArchived(eligibleIds, true)
        : { successes: [], failures: [] }
      if (owner.aborted) return
      if (successes.length > 0) {
        forgetInboxRows(successes)
        showArchiveUndo(owner, successes, t('sidebar.batchArchiveSucceeded', { count: successes.length }))
      }
      const failedCount = busyIds.length + failures.length
      if (failedCount > 0) {
        addToast({ type: 'error', message: t('sidebar.batchArchiveFailed', { count: failedCount }) })
      } else {
        handleExitBatchMode()
      }
    } finally {
      if (!owner.aborted) setIsBatchArchiving(false)
    }
  }, [addToast, archiveBusy, forgetInboxRows, handleExitBatchMode, setSessionsArchived, showArchiveUndo, t])

  const requestBatchDelete = useCallback((ids: string[]) => {
    if (ids.length === 0) return
    setPendingBatchDeleteSessionIds([...new Set(ids)])
  }, [])

  const confirmBatchDelete = useCallback(async () => {
    const ids = pendingBatchDeleteSessionIds ?? []
    if (ids.length === 0 || isDeleting) return

    const owner = connectionSignal()
    setIsDeleting(true)
    try {
      const result = await deleteSessions(ids)
      if (owner.aborted) return
      forgetPins(result.successes)
      forgetInboxRows(result.successes)
      for (const sessionId of result.successes) {
        disconnectSession(sessionId)
        releaseWorkspaceSession(sessionId)
        closeTab(sessionId)
      }

      if (result.failures.length > 0) {
        addToast({
          type: 'error',
          message: t('sidebar.batchDeleteFailed', { count: result.failures.length }),
        })
      } else {
        addToast({
          type: 'success',
          message: t('sidebar.batchDeleteSucceeded', { count: result.successes.length }),
        })
        handleExitBatchMode()
      }
      setPendingBatchDeleteSessionIds(null)
    } catch (error) {
      if (owner.aborted) return
      if (isSessionDeleteAbort(error)) {
        setPendingBatchDeleteSessionIds(null)
        return
      }
      addToast({
        type: 'error',
        message: error instanceof Error ? error.message : t('sidebar.batchDeleteFailed', { count: ids.length }),
      })
    } finally {
      if (!owner.aborted) setIsDeleting(false)
    }
  }, [addToast, closeTab, deleteSessions, disconnectSession, forgetInboxRows, forgetPins, handleExitBatchMode, isDeleting, pendingBatchDeleteSessionIds, t])

  const toggleGroupSelection = useCallback((ids: string[]) => {
    const allSelected = ids.every((id) => selectedSessionIds.has(id))
    if (allSelected) {
      deselectSessions(ids)
    } else {
      selectSessions(ids)
    }
  }, [deselectSessions, selectSessions, selectedSessionIds])

  const toggleProjectCollapsed = useCallback((projectKey: string) => {
    if (suppressProjectClickRef.current === projectKey) {
      suppressProjectClickRef.current = null
      return
    }
    setCollapsedProjectKeys((current) => {
      const next = new Set([...current].map(currentProjectKey))
      if (next.has(projectKey)) {
        next.delete(projectKey)
      } else {
        next.add(projectKey)
      }
      writeStoredProjectCollapsed(next)
      return next
    })
  }, [currentProjectKey])

  const toggleProjectSessionExpansion = useCallback((projectKey: string) => {
    setExpandedProjectKeys((current) => {
      const next = new Set(current)
      if (next.has(projectKey)) {
        next.delete(projectKey)
      } else {
        next.add(projectKey)
      }
      return next
    })
  }, [])

  function finishPhoneProjectRename(target: PhoneProjectRename, name: string | null) {
    if (activePhoneRename.current !== target) return false
    const ui = useUIStore.getState()
    if (!currentSessionFor(target) || !ui.sidebarOpen || ui.activeModal || !target.workspace.connected ||
        getPhoneWorkspace() !== target.workspace || useSessionStore.getState().isBatchMode ||
        [...readStoredProjectHidden()].some(root => normalizePathKey(root) === target.projectKey)) {
      setPhoneRename(null)
      return false
    }
    if (!savePhoneProjectDisplayName(target.workspace, target.root, name)) return false
    setPhoneRename(null)
    return true
  }

  async function finishRename() {
    if (!rename || rename.status === 'saving' || activeRename.current !== rename) return
    const title = rename.value.trim()
    const session = currentSessionFor(rename, sessionsById.get(rename.id))
    if (!session || !title || title === session.title) {
      setRename(null)
      return
    }
    const pending = { ...rename, status: 'saving' as const }
    setRename(pending)
    try {
      await renameSession(rename.id, title)
      if (activeRename.current === pending) setRename(null)
    } catch {
      if (activeRename.current === pending) setRename({ ...rename, status: 'failed' })
    }
  }

  const renameField = rename && (
    <Input
      key={rename.id}
      autoFocus
      size={touch ? 'xl' : 'md'}
      containerClassName={isTaskView || pinned.has(rename.id) ? 'flex-1' : 'flex-1 pl-5'}
      aria-label={t('common.rename')}
      aria-busy={rename.status === 'saving'}
      readOnly={rename.status === 'saving'}
      error={rename.status === 'failed' ? t('mobile.session.renameFailed') : undefined}
      value={rename.value}
      onChange={event => {
        if (activeRename.current === rename) setRename({ ...rename, value: event.target.value, status: 'editing' })
      }}
      {...pickerInputHandlers({
        onBlur: () => {
          if (rename.status === 'editing') void finishRename()
        },
        onKeyDown: event => {
          if (event.key !== 'Enter' && event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          if (rename.status === 'saving' || event.repeat) return
          if (event.key === 'Escape') setRename(null)
          else void finishRename()
        },
      })}
    />
  )

  useEffect(() => {
    if (!isBatchMode || (touch && menuOpen) || createOpen || projectEditor?.mode === 'create') return

    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, [contenteditable="true"]')) return

      if (event.key === 'Escape') {
        handleExitBatchMode()
      }

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault()
        selectSessions(filteredSessionIds)
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [filteredSessionIds, handleExitBatchMode, isBatchMode, menuOpen, selectSessions, touch, createOpen, projectEditor?.mode])

  return (
    <aside
      className={`sidebar-panel relative h-full flex flex-col bg-[var(--color-surface-sidebar)] ${right ? 'border-l' : 'border-r'} border-[var(--color-border)] select-none ${touch ? 'overflow-y-auto' : ''}`}
      data-state={expanded ? 'open' : 'closed'}
      aria-label={t('sidebar.regionLabel')}
    >
      <div
        data-testid="sidebar-title-region"
        data-desktop-drag-region
        className={`px-2 pb-2 ${right && isWindows && isDesktopRuntime ? 'pt-[52px]' : isDesktopRuntime && !isWindows && !right ? 'pt-[44px]' : 'pt-3'}`}
      >
        <div className={`flex ${expanded ? 'items-center justify-between gap-2' : 'flex-col items-center gap-2'}`}>
          {/* Let the wordmark wrap on narrow sidebars and keep its name on the collapsed rail. */}
          <div className={`flex min-w-0 items-center ${expanded ? 'gap-2 pl-2' : 'justify-center'}`}>
            {!expanded ? <BrandSeal size="sm" /> : null}
            <span
              role="img"
              aria-label={PRODUCT_NAME}
              className={expanded ? 'min-w-0 text-[15px] font-semibold leading-5 tracking-tight text-[var(--color-text-primary)]' : 'sr-only'}
            >
              {PRODUCT_IDENTITY.wordmark.primary} <span className="text-[var(--color-brand)]">{PRODUCT_IDENTITY.wordmark.accent}</span>
            </span>
          </div>
          <div className={`flex items-center ${expanded ? 'gap-0.5' : 'flex-col gap-2'} ${touch ? 'shrink-0' : ''}`}>
            {/* 折叠态下整个会话列表都不渲染，露一个切不动视图的铃铛只会让人点空。
                跟 GitHub 链接同一套处理：宽度夹到零、退出 tab 顺序，并且 `aria-hidden`
                ——`sidebar-copy--hidden` 只是 `max-width:0; opacity:0`，元素仍留在
                无障碍树里，少了这一条读屏还会念出一个按不动的按钮。 */}
            <span
              className={`sidebar-copy ${expanded ? 'sidebar-copy--visible' : 'sidebar-copy--hidden'} inline-flex`}
              aria-hidden={!expanded}
            >
              <IconButton
                icon={<Bell size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
                label={t('sidebar.taskView')}
                onClick={toggleTaskView}
                size={touch ? '2xl' : 'sm'}
                tone="muted"
                pressed={isTaskView}
                surface="sidebar"
                tabIndex={expanded ? undefined : -1}
                data-testid="sidebar-task-view-toggle"
              />
            </span>
            <a
              href={PRODUCT_REPO_URL}
              onClick={workspace ? (event) => {
                event.preventDefault()
                workspace.openExternal(PRODUCT_REPO_URL)
              } : undefined}
              target="_blank"
              rel="noopener noreferrer"
              className={`sidebar-copy ${expanded ? 'sidebar-copy--visible' : 'sidebar-copy--hidden'} inline-flex ${touch ? 'h-10 w-10' : 'h-7 w-7'} items-center justify-center rounded-[var(--radius-sm)] text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-sidebar-item-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]`}
              title="GitHub"
              tabIndex={expanded ? undefined : -1}
              aria-hidden={!expanded}
            >
              <GitHubIcon />
            </a>
            <button
              type="button"
              onClick={toggleSidebar}
              data-testid={expanded ? 'sidebar-collapse-button' : 'sidebar-expand-button'}
              className={`relative sidebar-toggle-button ${expanded ? 'sidebar-toggle-button--open' : 'sidebar-toggle-button--collapsed'} ${touch ? 'h-11 w-11' : expanded ? 'h-7 w-7' : 'h-8 w-8'} flex items-center justify-center rounded-[var(--radius-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-surface-sidebar)]`}
              aria-label={expanded ? t('sidebar.collapse') : t('sidebar.expand')}
              aria-description={railReview ? t('sidebar.sessionNeedsAttention') : undefined}
              title={expanded ? t('sidebar.collapse') : t('sidebar.expand')}
            >
              <SidebarToggleIcon collapsed={!expanded} />
              {railReview && <StatusDot tone="warning" className="pointer-events-none absolute right-0.5 top-0.5" />}
            </button>
          </div>
        </div>
      </div>

      <div className={`px-2.5 pb-1 flex flex-col ${expanded ? 'gap-0.5' : 'items-center gap-2'}`}>
        <NavItem
          primary
          touch={touch}
          active={false}
          collapsed={!expanded}
          label={t('sidebar.newSession')}
          onClick={createSessionInCurrentProject}
          icon={<SquarePen size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
          shortcut={`${MOD_KEY}N`}
        >
          {t('sidebar.newSession')}
        </NavItem>
        <NavItem
          touch={touch}
          active={activeTabId === SCHEDULED_TAB_ID}
          collapsed={!expanded}
          label={t('sidebar.scheduled')}
          onClick={() => {
            useTabStore.getState().openTab(SCHEDULED_TAB_ID, t('sidebar.scheduled'), 'scheduled')
            onNavigate?.()
          }}
          icon={<CalendarClock size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
        >
          {t('sidebar.scheduled')}
        </NavItem>
        {showPhoneConnection && <NavItem
          active={phoneConnectionActive}
          collapsed={!expanded}
          label={t('settings.tab.h5Access')}
          onClick={() => {
            useUIStore.getState().setPendingSettingsTab('h5Access')
            useUIStore.getState().setActiveSettingsTab('h5Access')
            useTabStore.getState().openTab(SETTINGS_TAB_ID, t('sidebar.settings'), 'settings')
          }}
          icon={<Smartphone size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
        >
          {t('settings.tab.h5Access')}
        </NavItem>}
        <NavItem
          touch={touch}
          active={activeTabId === MARKET_TAB_ID || activeTabId === CONNECTORS_TAB_ID}
          collapsed={!expanded}
          label={t('sidebar.extensions')}
          onClick={() => {
            useTabStore.getState().openTab(MARKET_TAB_ID, t('sidebar.extensions'), 'market')
            onNavigate?.()
          }}
          icon={<Store size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
        >
          {t('sidebar.extensions')}
        </NavItem>

      </div>

      {expanded ? (
        <>
          <div
            data-testid="sidebar-search-controls-section"
            className="sidebar-section sidebar-section--visible relative z-20 flex-none px-2.5 pb-1 pt-2"
            style={{ overflow: 'visible' }}
          >
            <button
              type="button"
              onClick={() => openModal('globalSearch')}
              className={`flex ${touch ? 'h-11' : 'h-8'} w-full min-w-0 items-center gap-2.5 rounded-[var(--radius-md)] border border-[var(--color-sidebar-search-border)] bg-[var(--color-sidebar-search-bg)] shadow-[var(--shadow-control-inset)] pl-2.5 pr-2 text-left text-[13px] text-[var(--color-text-tertiary)] transition-colors hover:border-[var(--color-border-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-surface-sidebar)]`}
              aria-label={t('search.global.trigger')}
              title={t('search.global.trigger')}
            >
              <Search size={14} strokeWidth={ICON_STROKE} className="pointer-events-none shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{t('search.global.trigger')}</span>
              {!touch && <kbd className={KBD_CLASS}>{MOD_KEY}K</kbd>}
            </button>
          </div>

          {/* Keep a header, project and session reachable in short drawers.
              The drawer scrolls once the list reaches its three-row minimum. */}
          <div
            data-testid="sidebar-session-list-section"
            className={`sidebar-section sidebar-section--visible flex flex-col ${touch ? 'grow shrink-0' : 'flex-1 min-h-0'}`}
          >
            {isBatchMode && (
              <div className="mx-2 mb-1 mt-2 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-2">
                <div className="flex items-center gap-1 pl-1">
                  <span className="min-w-0 flex-1 text-[12px] font-medium tabular-nums text-[var(--color-text-primary)]">
                    {t('sidebar.batchSelectedCount', { count: selectedCount })}
                  </span>
                  <Button
                    variant="ghost" size="sm" className={touch ? 'min-h-11 shrink-0' : 'shrink-0'}
                    onClick={() => {
                      if (filteredSessionIds.every((id) => selectedSessionIds.has(id))) {
                        deselectSessions(filteredSessionIds)
                      } else {
                        selectSessions(filteredSessionIds)
                      }
                    }}
                    disabled={filteredSessionIds.length === 0}
                  >
                    {filteredSessionIds.length > 0 && filteredSessionIds.every((id) => selectedSessionIds.has(id))
                      ? t('sidebar.batchDeselectAll')
                      : t('sidebar.batchSelectAll')}
                  </Button>
                  <IconButton
                    icon={<X size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />}
                    label={t('sidebar.batchExit')}
                    onClick={handleExitBatchMode}
                    size={touch ? '2xl' : 'xs'}
                    tone="muted"
                  />
                </div>
                <div className={`mt-2 grid gap-1.5 ${workspace ? 'grid-cols-1' : 'grid-cols-2'}`}>
                  <Button
                    variant="secondary"
                    size="base"
                    className={touch ? 'min-h-11' : undefined}
                    icon={<Archive size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />}
                    onClick={() => void handleBatchArchive([...selectedSessionIds])}
                    disabled={selectedCount === 0 || isBatchArchiving}
                    loading={isBatchArchiving}
                  >
                    {t('sidebar.batchArchiveSelected', { count: selectedCount })}
                  </Button>
                  {!workspace && <Button
                    variant="danger"
                    size="base"
                    onClick={() => requestBatchDelete([...selectedSessionIds])}
                    disabled={selectedCount === 0 || isBatchArchiving}
                  >
                    {t('sidebar.batchDeleteSelected', { count: selectedCount })}
                  </Button>}
                </div>
              </div>
            )}
            {/* Keep the focus ring inside the list and above the desktop settings dock. */}
            <div
              ref={sessionScrollAreaRef}
              onScroll={(event) => notifyProjectHistoryAtSidebarBottom(event.currentTarget)}
              data-testid="sidebar-session-scroll-area"
              className={`sidebar-scroll-area group/sidebar-list overflow-y-auto px-2.5 pt-3 ${touch ? 'h-40 grow shrink-0' : 'min-h-0 flex-1 pb-20 scroll-pt-3 scroll-pb-[60px]'}`}
              style={touch ? { paddingBottom: 12 } : undefined}
            >
              {/* Refresh and batch-manage used to sit beside the search box as
                  two full-size bordered buttons, which made them read as peers
                  of search. They are list maintenance, so they live with the
                  list: in this section header, revealed on hover like its other
                  actions. The header stays
                  rendered while the first load is in flight, so a stuck load can
                  still be retried by hand. */}
              {!archiveView && (
                <ProjectHeaderActions
                  touch={touch}
                  title={isTaskView ? t('sidebar.tasks') : t('sidebar.projects')}
                  menuLabel={t('sidebar.projectMenu')}
                  createLabel={t('sidebar.newProject')}
                  refreshLabel={t('sidebar.refreshSessions')}
                  refreshing={showRefreshLoading}
                  onRefresh={() => {
                    void refreshSessionsNow()
                    if (isTaskView) inbox.refresh()
                  }}
                  batchLabel={isBatchMode ? t('sidebar.batchExit') : t('sidebar.batchManage')}
                  batchActive={isBatchMode}
                  onToggleBatch={isBatchMode ? handleExitBatchMode : enterBatchMode}
                  onOpenMenu={openProjectHeaderMenu}
                  createOpen={createOpen}
                  onCreateOpenChange={setCreateOpen}
                  onCreateBlank={() => openDraftForWorkDir('')}
                  onUseExistingFolder={workspace ? undefined : openProjectCreator}
                  actionsRef={projectHeaderActionsRef}
                />
              )}
              {isTaskView && !archiveView && inbox.stale && (
                <p role="status" className="px-2 py-1 text-xs text-[var(--color-text-secondary)]">{t('inbox.stale')}</p>
              )}
              {archiveView ? null : showInitialLoading ? (
                <LoadingState variant="inline" size="sm" className="w-full justify-center px-2 py-4" label={t('common.loading')} />
              ) : (isTaskView ? displayedGroups.length === 0 : filteredSessions.length === 0 && visibleProjectGroups.length === 0) && (
                <div className="px-2 py-2">
                  <EmptyState variant="inline" title={t('sidebar.noSessions')} />
                </div>
              )}
              {archiveView ? (
                <ArchivedSessionsPanel projectRoot={archiveView.projectRoot} touch={touch} onBack={() => setArchiveView(null)} onNavigate={onNavigate} />
              ) : (isTaskView || pinnedRows.length > 0) && (
                <SidebarTaskList
                  groups={displayedGroups}
                  inbox={isTaskView ? { ...inbox, items: taskActivity.items, open: openInboxTask } : undefined}
                  activeTabId={activeTabId}
                  runningSessionIds={runningSessionIds}
                  attentionSessionIds={isTaskView ? taskActivity.ids : attentionSessionIds}
                  selectedSessionIds={selectedSessionIds}
                  isBatchMode={isBatchMode}
                  renamingId={rename?.id}
                  renameField={renameField}
                  workspaceLabelFor={workspaceLabelFor}
                  onSessionClick={handleSessionRowClick}
                  onSessionContextMenu={handleContextMenu}
                  renderActions={renderSessionActions}
                  t={t}
                />
              )}
              {!archiveView && !isTaskView && visibleProjectGroups.map((project) => {
                const unpinnedRows = project.sessions.filter(row => !pinned.has(row.id))
                const projectCollapsed = collapsedProjectKeys.has(project.key)
                const collapsedReview = projectCollapsed && unpinnedRows.some(needsGroupAttention)
                const sessionsExpanded = expandedProjectKeys.has(project.key)
                const visibleItems = projectCollapsed
                  ? []
                  : getVisibleProjectSessions(unpinnedRows, sessionsExpanded, activeTabId, attentionSessionIds)
                const hiddenCount = unpinnedRows.length - visibleItems.length
                const projectSessionTotal = projectSessionTotals[project.key]
                // Kept in the list only by its archive: no session left to show.
                const archiveOnly = project.sessions.length === 0 && !projectSessionTotal
                const hasUnloadedSessions = projectSessionTotal === undefined
                  ? false
                  : projectSessionTotal > project.sessions.length
                const showSessionFoldControl = sessionsExpanded || hasUnloadedSessions || unpinnedRows.length > PROJECT_GROUP_VISIBLE_COUNT
                const groupIds = unpinnedRows.map((session) => session.id)
                const groupSelectedCount = groupIds.filter((id) => selectedSessionIds.has(id)).length
                const history = projectHistory[project.key]
                const isProjectDragging = draggingProjectKey === project.key
                const isProjectPinned = pinnedProjectKeys.has(project.key)
                const dropBefore = projectDropTarget?.key === project.key && projectDropTarget.position === 'before'
                const dropAfter = projectDropTarget?.key === project.key && projectDropTarget.position === 'after'
                return (
                  <section
                    key={project.key}
                    data-testid={`sidebar-project-group-${domSafeProjectKey(project.key)}`}
                    onDragOver={(event) => handleProjectDragOver(event, project.key)}
                    onDrop={(event) => handleProjectDrop(event, project.key)}
                    onDragLeave={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                        setProjectDropTarget((current) => current?.key === project.key ? null : current)
                      }
                    }}
                    className={`group/project relative mb-2.5 transition-opacity ${isProjectDragging ? 'opacity-50' : ''}`}
                  >
                    {dropBefore && (
                      <div className="pointer-events-none absolute -top-1 left-1 right-1 z-10 h-0.5 rounded-full bg-[var(--color-brand)]" />
                    )}
                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        draggable={!isBatchMode}
                        data-project-key={project.key}
                        onDragStart={(event) => handleProjectDragStart(event, project.key)}
                        onDragEnd={clearProjectDragState}
                        onClick={() => toggleProjectCollapsed(project.key)}
                        data-state={projectCollapsed ? 'closed' : 'open'}
                        className={`flex min-w-0 flex-1 cursor-grab items-center gap-2 rounded-[var(--radius-sm)] px-2 text-left transition-colors active:cursor-grabbing hover:bg-[var(--color-sidebar-item-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] ${touch ? 'h-11' : 'h-7'}`}
                        aria-expanded={!projectCollapsed}
                        aria-label={t(projectCollapsed ? 'sidebar.expandProject' : 'sidebar.collapseProject', { project: project.title })}
                        aria-description={collapsedReview ? t('sidebar.sessionNeedsAttention') : undefined}
                        title={project.subtitle || project.title}
                      >
                        <span
                          data-testid={`sidebar-project-icon-${domSafeProjectKey(project.key)}`}
                          data-icon-state={projectCollapsed ? 'closed' : 'open'}
                          className={`project-folder flex h-4 w-4 shrink-0 items-center justify-center ${project.sessions.some(session => session.id === activeTabId) ? 'text-[var(--color-brand)]' : 'text-[var(--color-text-tertiary)]'}`}
                        >
                          {projectCollapsed ? (
                            <Folder size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
                          ) : (
                            <FolderOpen size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
                          )}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[var(--color-text-primary)]">
                          {project.title}
                        </span>
                        {collapsedReview && <SessionAttentionMark label={t('sidebar.sessionNeedsAttention')} />}
                        {isProjectPinned && (
                          <Pin size={12} strokeWidth={2} className="flex-shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />
                        )}
                        {!isBatchMode && !archiveOnly && (
                          <span
                            data-testid={`sidebar-project-count-${domSafeProjectKey(project.key)}`}
                            className={`flex-shrink-0 text-[11px] font-medium tabular-nums text-[var(--color-text-tertiary)] ${touch ? '' : 'group-hover/project:hidden group-focus-within/project:hidden'}`}
                          >
                            {projectSessionTotal ?? project.sessions.length}
                          </span>
                        )}
                      </button>
                      <div className="flex flex-shrink-0 items-center gap-1">
                        {isBatchMode && !archiveOnly && (
                          <Button
                            variant="ghost" size="sm"
                            className={touch ? 'min-h-11' : undefined}
                            onClick={() => toggleGroupSelection(groupIds)}
                            aria-label={t('sidebar.batchSelectGroup', { group: project.title })}
                          >
                            <span className={groupSelectedCount > 0 ? 'text-[var(--color-text-primary)]' : undefined}>
                              {groupSelectedCount === groupIds.length
                                ? t('sidebar.batchDeselectAll')
                                : t('sidebar.batchSelectAll')}
                            </span>
                          </Button>
                        )}
                        {!isBatchMode && (
                          <div className={`flex items-center gap-0.5 ${touch ? '' : 'pointer-events-none max-w-0 overflow-hidden opacity-0 transition-opacity duration-150 group-hover/project:pointer-events-auto group-hover/project:max-w-none group-hover/project:overflow-visible group-hover/project:opacity-100 group-focus-within/project:pointer-events-auto group-focus-within/project:max-w-none group-focus-within/project:overflow-visible group-focus-within/project:opacity-100'}`}>
                            <IconButton
                              icon={<Ellipsis size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
                              label={t('sidebar.projectActions', { project: project.title })}
                              aria-haspopup={touch ? 'dialog' : 'menu'}
                              aria-expanded={projectContextMenu?.key === project.key}
                              onClick={(event) => {
                                event.stopPropagation()
                                closeSessionMenu()
                                setProjectContextMenu({ key: project.key, x: event.clientX, y: event.clientY, workspace, owner: menuOwner })
                              }}
                              size={touch ? '2xl' : 'sm'}
                              tone="muted"
                              surface="sidebar"
                            />
                            <IconButton
                              icon={<SquarePen size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />}
                              label={t('sidebar.newSessionInProject', { project: project.title })}
                              onClick={(event) => {
                                event.stopPropagation()
                                void openDraftForWorkDir(project.workDir)
                              }}
                              size={touch ? '2xl' : 'sm'}
                              tone="muted"
                              surface="sidebar"
                            />
                          </div>
                        )}
                      </div>
                    </div>
                    {!projectCollapsed && (
                      <div className="mt-px">
                        {sidebarOpen && !isBatchMode && activeTabId && canQueryGit && project.sessions.some(row => row.id === activeTabId) && (
                          <SidebarGitStatus key={activeTabId} sessionId={activeTabId} />
                        )}
                        <ProjectSessionList
                          projectKey={project.key}
                          outerScrollRef={sessionScrollAreaRef}
                          testId={`sidebar-project-session-list-${domSafeProjectKey(project.key)}`}
                          expanded={sessionsExpanded}
                          hasHiddenSessions={hiddenCount > 0 || hasUnloadedSessions}
                          itemCount={visibleItems.length}
                          nextCursor={history?.nextCursor}
                          isLoading={history?.isLoading ?? false}
                          hasMore={history?.hasMore ?? (projectSessionTotal === undefined || hasUnloadedSessions)}
                          error={history?.error}
                          onExpand={() => setExpandedProjectKeys((current) => new Set([...current, project.key]))}
                          onLoadMore={() => useSessionStore.getState().loadMoreProjectSessions(project.key)}
                          onRelease={() => useSessionStore.getState().releaseProjectHistory(project.key)}
                        >
                          {visibleItems.map((session) => (
                            <div
                              key={session.id}
                              data-sidebar-session-id={session.id}
                              className="project-session-branch relative mb-px flex items-center last:mb-0"
                            >
                              {rename?.id === session.id ? renameField : (
                                <button
                                  onClick={(event) => handleSessionRowClick(event, session)}
                                  onContextMenu={(e) => handleContextMenu(e, session.id)}
                                  // `pl-8` puts the title on the project name's
                                  // line (8px inset + 16px folder + 8px gap), while
                                  // the row's own fill still spans the full width.
                                  className={`
                                    group/session relative flex min-w-0 flex-1 items-center rounded-[var(--radius-md)] pl-8 pr-2 ${touch ? 'h-11' : 'h-8'} text-left text-[13px] transition-[background,color,box-shadow] duration-150
                                    focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--color-surface-sidebar)]
                                    ${selectedSessionIds.has(session.id)
                                      ? `sidebar-session-row--selected ${SIDEBAR_ROW_RAISED} font-medium`
                                      : session.id === activeTabId
                                      // The open session is a white card lifted off the
                                      // sidebar ground: page fill, hairline, raised step.
                                      ? `sidebar-session-row--active ${SIDEBAR_ROW_RAISED} font-medium`
                                      : 'sidebar-session-row--idle text-[var(--color-text-secondary)] hover:bg-[var(--color-sidebar-item-hover)] hover:text-[var(--color-text-primary)]'
                                    }
                                  `}
                                  aria-current={session.id === activeTabId ? 'page' : undefined}
                                  aria-pressed={isBatchMode ? selectedSessionIds.has(session.id) : undefined}
                                  title={session.title || t('tabs.untitled')}
                                >
                                  {!isBatchMode && session.id === activeTabId && (
                                    <MessageSquare size={14} strokeWidth={ICON_STROKE} aria-hidden="true" className="absolute left-2.5 text-[var(--color-brand)]" />
                                  )}
                                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                                    {isBatchMode ? (
                                      <span
                                        className={`flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-[var(--radius-xs)] border transition-colors ${
                                          selectedSessionIds.has(session.id)
                                            ? 'border-[var(--color-brand)] bg-[var(--color-brand)] text-[var(--color-on-primary)]'
                                            // Hairline `--color-border` only reaches 1.2:1 here; a control
                                            // boundary needs 3:1 (WCAG 1.4.11).
                                            : 'border-[var(--color-border-strong)] bg-[var(--color-surface)]'
                                        }`}
                                        aria-hidden="true"
                                      >
                                        {selectedSessionIds.has(session.id) && (
                                          <Check size={12} strokeWidth={2} aria-hidden="true" />
                                        )}
                                      </span>
                                    ) : null}
                                    <span className="min-w-0 flex-1 truncate">{session.title || t('tabs.untitled')}</span>
                                    {getSessionWorkspaceState(session) === 'missing' && (
                                      <span
                                        className="flex-shrink-0 text-[11px] text-[var(--color-warning)]"
                                        title={session.workDir ?? ''}
                                      >
                                        {t('sidebar.missingDir')}
                                      </span>
                                    )}
                                    <SessionScheduleMark sessionId={session.id} />
                                    <SessionRowMeta
                                      isRunning={runningSessionIds.has(session.id)}
                                      needsAttention={attentionSessionIds.has(session.id)}
                                      isWorktree={isWorktreeSession(session)}
                                      modifiedAt={session.modifiedAt}
                                      t={t}
                                    />
                                  </span>
                                </button>
                              )}
                              {rename?.id !== session.id && renderSessionActions?.(session)}
                            </div>
                          ))}
                        </ProjectSessionList>
                        {archiveOnly && (
                          // Every session here is archived. The project keeps its
                          // place; its menu opens the archive.
                          <div className="flex h-[30px] items-center pl-8 pr-2 text-[12px] text-[var(--color-text-tertiary)]">
                            {t('sidebar.projectAllArchived')}
                          </div>
                        )}
                        {showSessionFoldControl && (
                          <div className="mt-px flex justify-start">
                            <button
                              type="button"
                              onClick={() => toggleProjectSessionExpansion(project.key)}
                              className={`inline-flex items-center justify-start rounded-[var(--radius-sm)] pl-8 pr-2 text-[12px] text-[var(--color-text-tertiary)] transition-colors hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] ${touch ? 'h-11' : 'h-7'}`}
                              aria-expanded={sessionsExpanded}
                            >
                              {sessionsExpanded
                                ? t('sidebar.showFewerSessions')
                                : t('sidebar.showMoreSessions')}
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                    {dropAfter && (
                      <div className="pointer-events-none absolute -bottom-1 left-1 right-1 z-10 h-0.5 rounded-full bg-[var(--color-brand)]" />
                    )}
                  </section>
                )
              })}
            </div>
          </div>
        </>
      ) : (
        <div className="flex-1" aria-hidden="true" />
      )}

      {(
        <div
          data-testid="sidebar-settings-dock"
          className={`sidebar-settings-dock bottom-0 left-0 right-0 flex items-center border-t border-[var(--color-border)] ${touch ? 'sticky shrink-0 p-1.5' : 'absolute p-2'} ${expanded ? 'gap-1' : 'justify-center'}`}
        >
          <div className={expanded ? 'flex min-w-0 flex-1' : 'flex'}>
          <NavItem
            touch={touch}
            active={activeTabId === SETTINGS_TAB_ID && !phoneConnectionActive}
            collapsed={!expanded}
            label={t('sidebar.settings')}
            onClick={() => {
              if (showPhoneConnection && activeSettingsTab === 'h5Access') {
                useUIStore.getState().setPendingSettingsTab(null)
                useUIStore.getState().setActiveSettingsTab('general')
              }
              useTabStore.getState().openTab(SETTINGS_TAB_ID, t('sidebar.settings'), 'settings')
              onNavigate?.()
            }}
            icon={<Settings size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
          >
            {t('sidebar.settings')}
          </NavItem>
          </div>
          {expanded && appVersion ? (
            <span
              data-testid="sidebar-app-version"
              className="shrink-0 px-2 font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]"
            >
              v{appVersion}
            </span>
          ) : null}
        </div>
      )}

      {contextMenu && actionSession && (
        <SidebarMenu
          ref={sessionContextMenuRef}
          touch={touch}
          title={actionSession.title || t('tabs.untitled')}
          onClose={closeAllSidebarMenus}
          className="min-w-[180px]"
          style={{ left: Math.max(4, Math.min(contextMenu.x, window.innerWidth - 224)), top: Math.max(4, Math.min(contextMenu.y, window.innerHeight - 250)) }}
        >
          {!workspace && canPin && <SidebarMenuItem
            icon={pinned.has(contextMenu.id) ? <PinOff size={16} strokeWidth={ICON_STROKE} /> : <Pin size={16} strokeWidth={ICON_STROKE} />}
            disabled={savingPin}
            onClick={onSessionMenuItem(session => void togglePin(session.id))}
          >
            {t(pinned.has(contextMenu.id) ? 'sidebar.unpinSession' : 'sidebar.pinSession')}
          </SidebarMenuItem>}
          {(['copy', 'export'] as const).map(action => (
            <SidebarMenuItem
              key={action}
              icon={action === 'copy' ? <Copy size={16} strokeWidth={ICON_STROKE} /> : <Download size={16} strokeWidth={ICON_STROKE} />}
              disabled={action === 'export' && !!workspace && (!workspace.markdownExport || !isPhoneWorkspaceSession(contextMenu.id))}
              onClick={onSessionMenuItem(async session => {
                const title = session.title || t('tabs.untitled')
                const message = await runSessionMarkdown(session.id, title, action, contextMenu.owner)
                if (!message || contextMenu.owner.aborted) return
                const success = message === 'common.copied' || message === 'common.fileSaved'
                addToast({ type: success ? 'success' : 'error', message: t(message) })
              })}
            >
              {t(action === 'copy' ? 'sidebar.copyMarkdown' : 'sidebar.exportMarkdown')}
            </SidebarMenuItem>
          ))}
          <SidebarMenuItem
            icon={<Pencil size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
            onClick={onSessionMenuItem(session => {
              setRename({ ...contextMenu, value: session.title, status: 'editing' })
            })}
          >
            {t('common.rename')}
          </SidebarMenuItem>
          <SidebarMenuItem
            icon={<Archive size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
            disabled={archiveBusy(contextMenu.id)}
            title={archiveBusy(contextMenu.id) ? t('sidebar.archiveBusy') : undefined}
            onClick={onSessionMenuItem(handleArchive)}
          >
            {t('sidebar.archiveSession')}
          </SidebarMenuItem>
          <div className="mx-1 my-1 border-t border-[var(--color-border)]" role="separator" />
          <SidebarMenuItem
            icon={<Trash2 size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
            onClick={onSessionMenuItem(() => updateSessionAction({ ...contextMenu, kind: 'confirm' }))}
            danger
          >
            {t('common.delete')}
          </SidebarMenuItem>
        </SidebarMenu>
      )}

      {projectContextMenu && (() => {
        if (projectContextMenu.workspace !== workspace || projectContextMenu.owner.aborted) return null
        const project = orderedProjectGroups.find((group) => group.key === projectContextMenu.key)
        if (!project) return null
        const anchor = project.sessions[0]
        const pinned = pinnedProjectKeys.has(project.key)
        const hidden = hiddenProjectKeys.has(project.key)
        const sameName = touch && visibleProjectGroups.some(group => group !== project && group.title === project.title)
        // Pinned projects keep their own order even when other projects sort by name.
        const movable = touch && (pinned || projectOrganization === 'recentProject')
          ? visibleProjectGroups.filter(group => pinnedProjectKeys.has(group.key) === pinned)
          : []
        const index = movable.indexOf(project)
        const previous = movable[index - 1]
        const next = index >= 0 ? movable[index + 1] : undefined
        return (
          <SidebarMenu
            ref={projectContextMenuRef}
            touch={touch}
            title={sameName ? `${project.title} · ${project.key}` : project.title}
            onClose={closeAllSidebarMenus}
            className="min-w-[230px]"
            style={positionProjectMenu(projectContextMenu.x, projectContextMenu.y)}
          >
            {workspace?.devicePreferences && anchor && !hidden && project.key !== 'unknown' && (
              <SidebarMenuItem
                icon={<SquarePen size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
                onClick={() => {
                  setProjectContextMenu(null)
                  const target = {
                    workspace, root: project.key, projectKey: getSessionProjectCompareKey(anchor),
                    owner: projectContextMenu.owner, id: anchor.id, createdAt: anchor.createdAt, inboxOnly: false,
                  }
                  if (currentSessionFor(target) && workspace === getPhoneWorkspace()) setPhoneRename(target)
                }}
              >
                {t('common.rename')}
              </SidebarMenuItem>
            )}
            {!workspace && project.key !== 'unknown' && project.workDir && (
              <SidebarMenuItem
                icon={<SquarePen size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
                onClick={() => openProjectEditor(project)}
              >
                {t('sidebar.projectEditor.editTitle')}
              </SidebarMenuItem>
            )}
            <SidebarMenuItem
              icon={<Archive size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
              onClick={() => openArchiveView(project.archiveRoot)}
            >
              {t('sidebar.archivedSessions')}
            </SidebarMenuItem>
            <SidebarMenuItem
              icon={pinned ? <PinOff size={16} strokeWidth={ICON_STROKE} aria-hidden="true" /> : <Pin size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
              onClick={() => togglePinnedProject(project.key)}
            >
              {t(pinned ? 'sidebar.unpinProject' : 'sidebar.pinProject')}
            </SidebarMenuItem>
            {previous && (
              <SidebarMenuItem
                icon={<ArrowUp size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
                onClick={() => moveProject(project.key, previous.key, 'before')}
              >
                {t('sidebar.moveProjectUp')}
              </SidebarMenuItem>
            )}
            {next && (
              <SidebarMenuItem
                icon={<ArrowDown size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
                onClick={() => moveProject(project.key, next.key, 'after')}
              >
                {t('sidebar.moveProjectDown')}
              </SidebarMenuItem>
            )}
            {!workspace && <SidebarMenuItem
              icon={<FolderOpen size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
              onClick={() => void openProjectInFileManager(project, projectContextMenu.owner)}
            >
              {t(openInFileManagerKey(fileManagerPlatform))}
            </SidebarMenuItem>}
            <SidebarMenuItem
              icon={hidden ? <RotateCcw size={16} strokeWidth={ICON_STROKE} aria-hidden="true" /> : <X size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
              onClick={() => toggleHiddenProject(project)}
              danger={!hidden}
            >
              {t(hidden ? 'sidebar.restoreProjectToSidebar' : 'sidebar.hideProjectFromSidebar')}
            </SidebarMenuItem>
          </SidebarMenu>
        )
      })()}

      {projectHeaderMenu?.type === 'main' && !(touch && projectHeaderSubmenu) && (
        <ProjectHeaderMenu
          ref={projectHeaderMenuRef}
          touch={touch}
          onClose={closeAllSidebarMenus}
          type={projectHeaderMenu.type}
          x={projectHeaderMenu.x}
          y={projectHeaderMenu.y}
          organization={projectOrganization}
          sortBy={projectSortBy}
          onOpenSubmenu={openProjectHeaderSubmenu}
          onSetOrganization={updateProjectOrganization}
          onSetSortBy={updateProjectSortBy}
          onRestoreHiddenProjects={restoreAllHiddenProjects}
          onOpenArchives={() => openArchiveView()}
          hiddenProjectCount={hiddenProjectKeys.size}
          t={t}
        />
      )}

      {projectHeaderSubmenu && (
        <ProjectHeaderMenu
          ref={projectHeaderSubmenuRef}
          touch={touch}
          onClose={() => setProjectHeaderSubmenu(null)}
          type={projectHeaderSubmenu.type}
          x={projectHeaderSubmenu.x}
          y={projectHeaderSubmenu.y}
          organization={projectOrganization}
          sortBy={projectSortBy}
          onOpenSubmenu={openProjectHeaderSubmenu}
          onSetOrganization={updateProjectOrganization}
          onSetSortBy={updateProjectSortBy}
          onRestoreHiddenProjects={restoreAllHiddenProjects}
          onOpenArchives={() => openArchiveView()}
          hiddenProjectCount={hiddenProjectKeys.size}
          t={t}
        />
      )}

      {phoneRename && (
        <PhoneProjectNameSheet
          root={phoneRename.root}
          onClose={() => setPhoneRename(null)}
          onSave={name => finishPhoneProjectRename(phoneRename, name)}
        />
      )}
      {projectEditor?.mode === 'create' && (
        <ProjectEditorModal
          open
          mode="create"
          sourceFolder={projectEditor.sourceFolder}
          logicalRoot={projectEditor.logicalRoot}
          suggestedName={projectEditor.suggestedName}
          loading={projectEditorLoading}
          error={projectEditorError}
          onClose={closeProjectEditor}
          onSourceFolderChange={updateProjectCreatorSourceFolder}
          onSubmit={submitProjectCreation}
        />
      )}
      {projectEditor?.mode === 'edit' && (() => {
        const customDisplayName = resolveProjectDisplayName(projectEditor.logicalRoot)
        const project = orderedProjectGroups.find((group) => group.key === projectEditor.logicalRoot)
        return (
          <ProjectEditorModal
            open
            mode="edit"
            logicalRoot={projectEditor.logicalRoot}
            initialName={customDisplayName ?? undefined}
            suggestedName={projectTitle(projectEditor.logicalRoot)}
            loading={projectEditorLoading}
            error={projectEditorError}
            onClose={closeProjectEditor}
            onSubmit={submitProjectEdit}
            onRestoreFolderName={customDisplayName
              ? () => restoreProjectFolderName(projectEditor.logicalRoot)
              : undefined}
            onRemoveFromSidebar={project
              ? () => {
                hideProjectFromSidebar(project)
                closeProjectEditor()
              }
              : undefined}
          />
        )
      })()}

      <ConfirmDialog
        open={pendingDelete !== null}
        onClose={() => updateSessionAction(null)}
        onConfirm={confirmDelete}
        loading={isDeleting}
        title={t('common.delete')}
        body={pendingDelete && actionSession && (
          <div className="space-y-3">
            <p className="text-sm leading-6 text-[var(--color-text-secondary)]">{t('sidebar.confirmDelete')}</p>
            <div className="max-h-32 overflow-y-auto rounded-[var(--radius-md)] bg-[var(--color-surface-container)] p-2 [overflow-wrap:anywhere]">
              <div className="text-sm font-medium text-[var(--color-text-primary)]" dir="auto">{actionSession.title || t('tabs.untitled')}</div>
              <div className="text-xs text-[var(--color-text-secondary)]" dir="auto">{workspaceLabelFor(actionSession)}</div>
            </div>
          </div>
        )}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        confirmVariant="danger"
      />
      <ConfirmDialog
        open={pendingBatchDeleteSessionIds !== null}
        onClose={() => {
          if (!isDeleting) setPendingBatchDeleteSessionIds(null)
        }}
        onConfirm={confirmBatchDelete}
        title={t('common.delete')}
        body={(
          <div className="space-y-3">
            <p className="text-sm leading-6 text-[var(--color-text-secondary)]">
              {t('sidebar.batchDeleteConfirm', { count: pendingBatchDeleteSessionIds?.length ?? 0 })}
            </p>
            <div>
              <div className="mb-1.5 text-xs font-medium text-[var(--color-text-primary)]">
                {t('sidebar.batchDeleteConfirmBody')}
              </div>
              <ul className="max-h-40 space-y-1 overflow-y-auto rounded-[var(--radius-md)] bg-[var(--color-surface-container)] p-2">
                {pendingBatchDeleteSessions.slice(0, 5).map((session) => (
                  <li key={session.id} className="truncate text-xs text-[var(--color-text-secondary)]">
                    {session.title || t('tabs.untitled')}
                  </li>
                ))}
                {(pendingBatchDeleteSessionIds?.length ?? 0) > 5 && (
                  <li className="text-xs text-[var(--color-text-tertiary)]">
                    {t('sidebar.batchDeleteMore', { count: (pendingBatchDeleteSessionIds?.length ?? 0) - 5 })}
                  </li>
                )}
              </ul>
            </div>
          </div>
        )}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        confirmVariant="danger"
        loading={isDeleting}
      />

      <GlobalSearchModal
        open={activeModal === 'globalSearch'}
        onClose={closeModal}
        projects={searchableProjects}
        onProject={showProject}
        attentionSessionIds={inbox.attention.ids}
        attentionSessions={inbox.attention.rows}
      />
      <FindInPageModal open={activeModal === 'findInPage'} onClose={closeModal} />
    </aside>
  )
}

function PhoneProjectNameSheet({ root, onClose, onSave }: {
  root: string
  onClose: () => void
  onSave: (name: string | null) => boolean
}) {
  const t = useTranslation()
  const alias = resolveProjectDisplayName(root)
  const folder = projectTitle(root)
  const [name, setName] = useState(alias ?? folder)
  const [failed, setFailed] = useState(false)
  const normalized = name.trim().replace(/\s+/g, ' ')
  const invalid = !normalized ? t('sidebar.projectEditor.nameRequired')
    : normalized.length > 80 ? t('sidebar.projectEditor.nameTooLong') : undefined
  const save = () => {
    if (invalid) return
    const value = normalized === folder.trim().replace(/\s+/g, ' ') ? null : normalized
    if (!onSave(value)) setFailed(true)
  }

  return (
    <MobileBottomSheet
      open
      title={t('common.rename')}
      closeLabel={t('common.close')}
      onClose={onClose}
      contentClassName="space-y-3 p-4"
    >
      <div className="max-h-[20dvh] overflow-y-auto font-mono text-xs text-[var(--color-text-secondary)] [overflow-wrap:anywhere]" dir="auto">
        {root}
      </div>
      <Input
        label={t('sidebar.projectEditor.name')}
        size="xl"
        value={name}
        hint={t('sidebar.projectEditor.realPathHint')}
        error={failed ? t('sidebar.projectEditor.actionFailed') : invalid}
        onChange={event => {
          setName(event.target.value)
          setFailed(false)
        }}
        {...pickerInputHandlers({
          onKeyDown: event => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            event.stopPropagation()
            if (!event.repeat) save()
          },
        })}
      />
      {alias && (
        <Button block variant="secondary" className="min-h-11" onClick={() => {
          if (!onSave(null)) setFailed(true)
        }}>
          {t('sidebar.projectEditor.restoreFolderName')}
        </Button>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" className="min-h-11" onClick={onClose}>{t('common.cancel')}</Button>
        <Button className="min-h-11" disabled={!!invalid} onClick={save}>{t('common.save')}</Button>
      </div>
    </MobileBottomSheet>
  )
}

function readFirstVisibleSessionAnchor(scrollArea: HTMLElement): SessionScrollAnchor | null {
  const scrollRect = scrollArea.getBoundingClientRect()
  const rows = scrollArea.querySelectorAll<HTMLElement>('[data-sidebar-session-id]')
  for (const row of rows) {
    const rowRect = row.getBoundingClientRect()
    if (rowRect.bottom <= scrollRect.top || rowRect.top >= scrollRect.bottom) continue
    const sessionId = row.dataset.sidebarSessionId
    if (!sessionId) continue
    return {
      sessionId,
      topOffset: rowRect.top - scrollRect.top,
    }
  }
  return null
}

function findSessionRow(scrollArea: HTMLElement, sessionId: string): HTMLElement | null {
  const rows = scrollArea.querySelectorAll<HTMLElement>('[data-sidebar-session-id]')
  for (const row of rows) {
    if (row.dataset.sidebarSessionId === sessionId) return row
  }
  return null
}

function ProjectHeaderActions({
  touch,
  title,
  menuLabel,
  createLabel,
  refreshLabel,
  refreshing,
  onRefresh,
  batchLabel,
  batchActive,
  onToggleBatch,
  onOpenMenu,
  createOpen,
  onCreateOpenChange,
  onCreateBlank,
  onUseExistingFolder,
  actionsRef,
}: {
  touch: boolean
  title: string
  menuLabel: string
  createLabel: string
  refreshLabel: string
  refreshing: boolean
  onRefresh: () => void
  batchLabel: string
  batchActive: boolean
  onToggleBatch: () => void
  onOpenMenu: (event: React.MouseEvent) => void
  createOpen: boolean
  onCreateOpenChange: (open: boolean) => void
  onCreateBlank: () => void
  onUseExistingFolder?: () => void
  /** Handed to `useDismissable` as the trigger, so opening does not self-close. */
  actionsRef: React.RefObject<HTMLDivElement>
}) {
  const t = useTranslation()
  const createTrigger = useRef<HTMLButtonElement>(null)
  const firstItem = useRef<HTMLButtonElement>(null)
  const returnToTrigger = useRef(false)
  const createOptions = [{ label: t('sidebar.newBlankSession'), icon: SquarePen, action: onCreateBlank }]
  if (onUseExistingFolder) {
    createOptions.push({
      label: t('sidebar.useExistingFolder'),
      icon: FolderOpen,
      action: () => {
        // The editor remembers its opener. Its menu item is about to unmount.
        createTrigger.current?.focus({ preventScroll: true })
        onUseExistingFolder()
      },
    })
  }
  const size = touch ? '2xl' : 'xs'
  const trigger = (
    <IconButton
      ref={createTrigger}
      icon={<FolderPlus size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />}
      label={createLabel}
      size={size}
      tone="muted"
      surface="sidebar"
      aria-haspopup={touch ? 'dialog' : 'menu'}
      aria-expanded={createOpen}
      onClick={touch ? () => onCreateOpenChange(true) : undefined}
    />
  )

  useEffect(() => {
    if (!createOpen || touch) return
    const close = () => onCreateOpenChange(false)
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && !event.target.contains(createTrigger.current)) return
      returnToTrigger.current = true
      close()
    }
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [createOpen, onCreateOpenChange, touch])

  return (
    <div
      data-testid="sidebar-projects-header"
      className={`group/sidebar-projects flex ${touch ? 'h-11' : 'h-7'} items-center justify-between pl-2 pr-0.5`}
    >
      <div className="min-w-0 truncate text-[12px] font-semibold text-[var(--color-text-tertiary)]">
        {title}
      </div>
      {/* Hover-revealed anywhere over the list, not only this row — and held
          open while batch mode is on, so the pressed toggle that ends it
          stays in sight. */}
      <div
        ref={actionsRef}
        className={`flex shrink-0 items-center gap-0.5 transition-opacity focus-within:opacity-100 ${touch || batchActive || createOpen ? 'opacity-100' : 'opacity-0'} group-hover/sidebar-projects:opacity-100 group-hover/sidebar-list:opacity-100`}
      >
        <IconButton
          icon={<RefreshCw size={14} strokeWidth={ICON_STROKE} className={refreshing ? 'animate-spin' : undefined} aria-hidden="true" />}
          label={refreshLabel}
          onClick={onRefresh}
          size={size}
          tone="muted"
          surface="sidebar"
        />
        <IconButton
          icon={batchActive
            ? <X size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
            : <ListChecks size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />}
          label={batchLabel}
          onClick={onToggleBatch}
          size={size}
          tone="muted"
          surface="sidebar"
          pressed={batchActive}
        />
        <IconButton
          icon={<Ellipsis size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />}
          label={menuLabel}
          onClick={onOpenMenu}
          size={size}
          tone="muted"
          surface="sidebar"
        />
        {touch ? (
          <>
            {trigger}
            {createOpen && (
              <SidebarMenu touch title={createLabel} style={{}} onClose={() => onCreateOpenChange(false)}>
                <SidebarMenuItem icon={<SquarePen size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />} onClick={onCreateBlank}>
                  {t('sidebar.newBlankSession')}
                </SidebarMenuItem>
              </SidebarMenu>
            )}
          </>
        ) : (
          <Menu.Root
            modal={false}
            open={createOpen}
            onOpenChange={(open, { reason }) => {
              returnToTrigger.current = !open && (reason === 'escape-key' || reason === 'trigger-press')
              onCreateOpenChange(open)
            }}
          >
            <Menu.Trigger render={trigger} />
            <Menu.Portal>
              <Menu.Positioner positionMethod="fixed" align="end" sideOffset={8} collisionPadding={10} className="z-[var(--z-dropdown)]">
                <Menu.Popup
                  aria-label={createLabel}
                  finalFocus={() => returnToTrigger.current}
                  onFocus={event => {
                    if (event.target === event.currentTarget) firstItem.current?.focus({ preventScroll: true })
                  }}
                  className="max-h-[var(--available-height)] w-[250px] max-w-[calc(100vw-20px)] overflow-y-auto overscroll-contain rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-1 shadow-[var(--shadow-dropdown)]"
                >
                  {createOptions.map(({ label, icon: Icon, action }, index) => (
                    <Menu.Item
                      key={label}
                      ref={index === 0 ? firstItem : undefined}
                      nativeButton
                      render={<button type="button" />}
                      label={label}
                      onClick={action}
                      className="flex min-h-8 w-full cursor-pointer items-center gap-2.5 rounded-[var(--radius-sm)] px-2.5 text-left text-[13px] text-[var(--color-text-primary)] focus:outline-hidden data-[highlighted]:bg-[var(--color-surface-hover)] focus-visible:bg-[var(--color-surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)] forced-colors:data-[highlighted]:underline"
                    >
                      <Icon size={16} strokeWidth={ICON_STROKE} className="shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />
                      {label}
                    </Menu.Item>
                  ))}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        )}
      </div>
    </div>
  )
}

/**
 * `forwardRef` because `useDismissable` needs the rendered menu element to tell
 * an inside click from an outside one. Without it the hook only ever sees
 * "outside" and the menu closes the moment any item is pressed.
 */
const ProjectHeaderMenu = forwardRef<HTMLDivElement, {
  touch: boolean
  onClose: () => void
  type: SidebarHeaderMenuType
  x: number
  y: number
  organization: SidebarProjectOrganization
  sortBy: SidebarProjectSortBy
  onOpenSubmenu: (event: React.MouseEvent, type: 'organize' | 'sort') => void
  onSetOrganization: (organization: SidebarProjectOrganization) => void
  onSetSortBy: (sortBy: SidebarProjectSortBy) => void
  onRestoreHiddenProjects: () => void
  onOpenArchives: () => void
  hiddenProjectCount: number
  t: ReturnType<typeof useTranslation>
}>(function ProjectHeaderMenu({
  touch,
  onClose,
  type,
  x,
  y,
  organization,
  sortBy,
  onOpenSubmenu,
  onSetOrganization,
  onSetSortBy,
  onRestoreHiddenProjects,
  onOpenArchives,
  hiddenProjectCount,
  t,
}, ref) {
  const width = type === 'sort' ? 230 : 270
  const menu = { ref, touch, onClose, style: { left: x, top: y, width } }

  if (type === 'organize') {
    return (
      <SidebarMenu {...menu} title={t('sidebar.organizeSidebar')}>
        <SidebarMenuItem icon={<Folder size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />} checked={organization === 'project'} onClick={() => onSetOrganization('project')}>
          {t('sidebar.organizeByProject')}
        </SidebarMenuItem>
        <SidebarMenuItem icon={<FolderOpen size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />} checked={organization === 'recentProject'} onClick={() => onSetOrganization('recentProject')}>
          {t('sidebar.organizeByRecentProject')}
        </SidebarMenuItem>
        <SidebarMenuItem icon={<Clock size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />} checked={organization === 'time'} onClick={() => onSetOrganization('time')}>
          {t('sidebar.organizeByTime')}
        </SidebarMenuItem>
      </SidebarMenu>
    )
  }

  if (type === 'sort') {
    return (
      <SidebarMenu {...menu} title={t('sidebar.sortCondition')}>
        <SidebarMenuItem icon={<Clock size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />} checked={sortBy === 'createdAt'} onClick={() => onSetSortBy('createdAt')}>
          {t('sidebar.sortByCreatedAt')}
        </SidebarMenuItem>
        <SidebarMenuItem icon={<RefreshCw size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />} checked={sortBy === 'updatedAt'} onClick={() => onSetSortBy('updatedAt')}>
          {t('sidebar.sortByUpdatedAt')}
        </SidebarMenuItem>
      </SidebarMenu>
    )
  }

  return (
    <SidebarMenu {...menu} title={t('sidebar.projectMenu')}>
      <SidebarMenuItem
        icon={<Folder size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
        submenu
        onMouseEnter={touch ? undefined : (event) => onOpenSubmenu(event, 'organize')}
        onClick={(event) => onOpenSubmenu(event, 'organize')}
      >
        {t('sidebar.organizeSidebar')}
      </SidebarMenuItem>
      <SidebarMenuItem
        icon={<Clock size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
        submenu
        onMouseEnter={touch ? undefined : (event) => onOpenSubmenu(event, 'sort')}
        onClick={(event) => onOpenSubmenu(event, 'sort')}
      >
        {t('sidebar.sortCondition')}
      </SidebarMenuItem>
      {hiddenProjectCount > 0 && (
        <SidebarMenuItem
          icon={<RotateCcw size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />}
          onClick={onRestoreHiddenProjects}
        >
          {t('sidebar.restoreHiddenProjects', { count: hiddenProjectCount })}
        </SidebarMenuItem>
      )}
      <SidebarMenuItem icon={<Archive size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />} onClick={onOpenArchives}>
        {t('sidebar.archivedSessions')}
      </SidebarMenuItem>
    </SidebarMenu>
  )
})

function groupByProject(
  sessions: SessionListItem[],
  sortBy: SidebarProjectSortBy,
  displayNameForProject: (projectKey: string) => string | null,
  archivedTotals: Record<string, number>,
): ProjectGroup[] {
  const groupsByKey = new Map<string, { archiveRoot?: string; sessions: SessionListItem[] }>()
  for (const session of sessions) {
    const compareKey = getSessionProjectCompareKey(session)
    const existing = groupsByKey.get(compareKey)
    if (existing) {
      existing.sessions.push(session)
    } else {
      groupsByKey.set(compareKey, { sessions: [session] })
    }
  }
  for (const [root, count] of Object.entries(archivedTotals)) {
    if (count <= 0) continue
    const compareKey = normalizePathKey(root)
    const existing = groupsByKey.get(compareKey)
    if (existing) existing.archiveRoot ??= root
    else groupsByKey.set(compareKey, { archiveRoot: root, sessions: [] })
  }

  // Only group by normalized paths. Project history and saved preferences use the original root.
  const groups = [...groupsByKey.values()].map(({ archiveRoot, sessions }) => {
    const sortedSessions = sessions.sort((a, b) => compareSessionsByTimestamp(a, b, sortBy))
    const newest = sortedSessions[0]
    const key = newest ? getSessionProjectKey(newest) : archiveRoot!
    const projectRoot = newest?.projectRoot || newest?.workDir || key
    return {
      key,
      archiveRoot: archivedTotals[key] ? key : archiveRoot ?? key,
      title: displayNameForProject(key) || projectTitle(projectRoot),
      subtitle: projectSubtitle(projectRoot, key),
      workDir: projectRoot || newest?.workDir || undefined,
      sessions: sortedSessions,
    }
  })

  return groups.sort((a, b) => compareSessionsByTimestamp(a.sessions[0], b.sessions[0], sortBy))
}

function applyProjectOrder(
  groups: ProjectGroup[],
  projectOrder: string[],
  pinnedProjectKeys: Set<string>,
  organization: SidebarProjectOrganization,
  sortBy: SidebarProjectSortBy,
): ProjectGroup[] {
  const pinIndex = new Map([...pinnedProjectKeys].map((key, index) => [key, index]))
  const orderIndex = new Map(projectOrder.map((key, index) => [key, index]))
  return [...groups].sort((a, b) => {
    const aPinned = pinnedProjectKeys.has(a.key)
    const bPinned = pinnedProjectKeys.has(b.key)
    if (aPinned !== bPinned) return aPinned ? -1 : 1
    if (aPinned) return pinIndex.get(a.key)! - pinIndex.get(b.key)!
    if (organization === 'project') {
      const titleOrder = a.title.localeCompare(b.title)
      return titleOrder || a.key.localeCompare(b.key)
    }
    const aIndex = orderIndex.get(a.key)
    const bIndex = orderIndex.get(b.key)
    if (aIndex !== undefined && bIndex !== undefined) return aIndex - bIndex
    if (aIndex !== undefined) return -1
    if (bIndex !== undefined) return 1
    return compareSessionsByTimestamp(a.sessions[0], b.sessions[0], sortBy)
  })
}

function moveProjectKey(
  projectKeys: string[],
  sourceKey: string,
  targetKey: string,
  position: 'before' | 'after',
): string[] {
  const withoutSource = projectKeys.filter((key) => key !== sourceKey)
  const targetIndex = withoutSource.indexOf(targetKey)
  if (targetIndex < 0) return projectKeys
  const insertIndex = position === 'before' ? targetIndex : targetIndex + 1
  return [
    ...withoutSource.slice(0, insertIndex),
    sourceKey,
    ...withoutSource.slice(insertIndex),
  ]
}

function getProjectDropPosition(event: React.DragEvent<HTMLElement>): 'before' | 'after' {
  const rect = event.currentTarget.getBoundingClientRect()
  return event.clientY <= rect.top + rect.height / 2 ? 'before' : 'after'
}

function normalizeProjectPathForComparison(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/g, '') || value
  return isWindows ? normalized.toLowerCase() : normalized
}

function isDriveRootComparisonPath(value: string): boolean {
  return /^[a-z]:$/i.test(value)
}

function projectPathMatches(projectKey: string, workDir: string, phone: boolean): boolean {
  const normalize = phone ? normalizePathKey : normalizeProjectPathForComparison
  const normalizedProjectKey = normalize(projectKey)
  const normalizedWorkDir = normalize(workDir)

  if (normalizedProjectKey === normalizedWorkDir) return true
  if (isDriveRootComparisonPath(normalizedProjectKey) || normalizedProjectKey.endsWith('/')) return false
  return normalizedWorkDir.startsWith(`${normalizedProjectKey}/`)
}

function getVisibleProjectSessions(
  sessions: SessionListItem[],
  expanded: boolean,
  activeSessionId: string | null,
  attentionSessionIds: ReadonlySet<string>,
): SessionListItem[] {
  if (expanded || sessions.length <= PROJECT_GROUP_VISIBLE_COUNT) return sessions

  const visible = sessions.slice(0, PROJECT_GROUP_VISIBLE_COUNT)
  // 折叠掉的行是要人自己去翻的。当前打开的会话不该被翻到看不见，正在等人的会话
  // 更不该：手机上没有 tab 栏，汉堡按钮上的提示点指向的就是抽屉里这一行，
  // 折叠起来等于信号在最后一步断了。它们按列表原有顺序排在前几行之后。
  // 已加载的行还包括列表摘要带回的较早待审团队主会话。
  const pinned = sessions
    .slice(PROJECT_GROUP_VISIBLE_COUNT)
    .filter((session) => session.id === activeSessionId || attentionSessionIds.has(session.id))
  return pinned.length > 0 ? [...visible, ...pinned] : visible
}

function compareSessionsByTimestamp(
  a: SessionListItem | undefined,
  b: SessionListItem | undefined,
  sortBy: SidebarProjectSortBy,
): number {
  return getSessionTimestamp(b, sortBy) - getSessionTimestamp(a, sortBy)
}

function getSessionTimestamp(session: SessionListItem | undefined, sortBy: SidebarProjectSortBy): number {
  const value = sortBy === 'createdAt' ? session?.createdAt : session?.modifiedAt
  const timestamp = new Date(value ?? 0).getTime()
  return Number.isFinite(timestamp) ? timestamp : 0
}

async function saveProjectDisplayName(projectKey: string, displayName: string): Promise<void> {
  const defaultDisplayName = projectTitle(projectKey).trim().replace(/\s+/g, ' ')
  if (displayName === defaultDisplayName) {
    await resetProjectDisplayName(projectKey)
    return
  }
  if (resolveProjectDisplayName(projectKey) === displayName) return
  await setProjectDisplayName(projectKey, displayName)
}

function projectSubtitle(projectRoot: string | null | undefined, fallbackKey: string): string | null {
  if (!projectRoot) return fallbackKey === 'unknown' ? null : fallbackKey
  return compactProjectPath(projectRoot)
}

function compactProjectPath(pathLike: string): string {
  const normalized = normalizePathForCompare(pathLike)
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length <= 3) return normalized
  return `.../${segments.slice(-3, -1).join('/')}`
}

function domSafeProjectKey(projectKey: string): string {
  return projectKey.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown'
}

function positionProjectMenu(clientX: number, clientY: number): React.CSSProperties {
  if (typeof window === 'undefined') return { left: clientX, top: clientY }
  const width = 230
  const height = 280
  return {
    left: Math.max(8, Math.min(clientX, window.innerWidth - width - 8)),
    top: Math.max(8, Math.min(clientY, window.innerHeight - height - 8)),
  }
}

function SessionRowMeta({
  isRunning,
  needsAttention,
  isWorktree,
  modifiedAt,
  t,
}: {
  isRunning: boolean
  needsAttention: boolean
  isWorktree: boolean
  modifiedAt: string
  t: (key: TranslationKey, params?: Record<string, string | number>) => string
}) {
  const relativeTime = formatRelativeTime(modifiedAt, t)
  const updatedLabel = t('session.lastUpdated', { time: relativeTime })

  return (
    <span
      className="ml-auto flex h-5 flex-shrink-0 items-center justify-end gap-1 whitespace-nowrap text-[11px] font-normal tabular-nums text-[var(--color-text-tertiary)]"
      title={updatedLabel}
    >
      {/* 等人比在跑更要紧：停在卡片上的会话按 chatState 也算「在跑」，但转圈会
          让人以为可以不管它。等你确认时，状态文字顶替相对时间。 */}
      {needsAttention ? (
        <span className="flex min-w-0 items-center gap-1 font-medium text-[var(--color-on-warning-container)]">
          <SessionAttentionMark label={t('sidebar.sessionNeedsAttention')} />
          {/* The mark already names the state; the words are for the eye. */}
          <span aria-hidden="true" className="max-w-[88px] truncate">{t('sidebar.sessionStatus.attention')}</span>
        </span>
      ) : (
        <>
          {isRunning && (
            <SessionRunningMark label={t('sidebar.sessionRunning')} />
          )}
          {/* Only a session that really runs in its own worktree gets the
              branch glyph; an ordinary session in its project needs no badge. */}
          {isWorktree && (
            <span
              className="inline-flex h-4 w-4 flex-shrink-0 items-center justify-center"
              title={t('sidebar.worktree')}
            >
              <GitBranch size={12} strokeWidth={2} aria-hidden="true" />
              <span className="sr-only">{t('sidebar.worktree')}</span>
            </span>
          )}
          <span className="flex-shrink-0">{relativeTime}</span>
        </>
      )}
    </span>
  )
}

function NavItem({
  active,
  primary = false,
  touch = false,
  collapsed,
  label,
  onClick,
  icon,
  shortcut,
  children,
}: {
  active: boolean
  primary?: boolean
  touch?: boolean
  collapsed: boolean
  label: string
  onClick: () => void
  icon: React.ReactNode
  shortcut?: string
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      title={collapsed ? label : undefined}
      className={`
        flex items-center text-[13px] transition-colors duration-150
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-surface-sidebar)]
        ${touch ? 'h-11' : primary || collapsed ? 'h-9' : 'h-8'}
        ${collapsed ? 'w-9 justify-center' : 'w-full min-w-0 gap-2.5 px-2.5'}
        ${primary
          ? 'workbench-key mb-1.5 rounded-[var(--radius-md)] border border-[var(--color-outline)] bg-[var(--color-surface)] font-medium text-[var(--color-brand)] hover:border-[var(--color-border-strong)]'
          : active
            ? `rounded-[var(--radius-md)] ${SIDEBAR_ROW_RAISED} font-medium`
            : 'rounded-[var(--radius-md)] text-[var(--color-text-secondary)] hover:bg-[var(--color-sidebar-item-hover)] hover:text-[var(--color-text-primary)]'
        }
      `}
    >
      <span className={`flex h-4 w-4 flex-shrink-0 items-center justify-center ${active ? 'text-[var(--color-brand)]' : primary ? '' : 'text-[var(--color-text-tertiary)]'}`}>
        {icon}
      </span>
      <span className={`sidebar-copy min-w-0 flex-1 text-left ${collapsed ? 'sidebar-copy--hidden' : 'sidebar-copy--visible'}`}>
        {children}
      </span>
      {shortcut && !collapsed && !touch ? (
        <kbd className={KBD_CLASS}>{shortcut}</kbd>
      ) : null}
    </button>
  )
}

function GitHubIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z" />
    </svg>
  )
}

function SidebarToggleIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      width={collapsed ? 16 : 14}
      height={collapsed ? 16 : 14}
      viewBox="0 0 14 14"
      fill="none"
      className={`sidebar-toggle-icon ${collapsed ? 'sidebar-toggle-icon--collapsed' : 'sidebar-toggle-icon--open'}`}
      aria-hidden="true"
    >
      <path
        d={collapsed ? 'M5 3 9 7l-4 4' : 'M9 3 5 7l4 4'}
        className="sidebar-toggle-chevron"
      />
    </svg>
  )
}
