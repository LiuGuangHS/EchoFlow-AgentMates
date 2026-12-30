import { TaskEditorHost } from '@/components/tasks/TaskEditorHost'
import { QuotaPanel } from '@/components/settings/QuotaPanel'
import { useScheduledTasksSync } from '@/hooks/useScheduledTasksSync'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { installCompletionFeedback } from '@/lib/completionSound'
import { useWorkbenchPreferences, watchWorkbenchPreferences } from '@/stores/workbenchPreferences'
import { WindowControls, showWindowControls } from './WindowControls'
import { Sidebar } from './Sidebar'
import { ContentRouter } from './ContentRouter'
import { ToastContainer } from '@/components/layout/Toast'
import { UpdateChecker } from '@/components/layout/UpdateChecker'
import { useSettingsStore } from '../../stores/settingsStore'
import { useUIStore, type SettingsTab } from '../../stores/uiStore'
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts'
import { useElectronWindowDragRegions } from '../../hooks/useElectronWindowDragRegions'
import { useSidebarResize } from '../../hooks/useSidebarResize'
import {
  H5ConnectionRequiredError,
  initializeDesktopServerUrl,
  isDesktopRuntime,
  isLoopbackServerUrl,
  isH5ConnectionRequiredError,
  readStoredH5Connection,
} from '../../lib/desktopRuntime'
import { getDesktopHost } from '../../lib/desktopHost'
import {
  desktopUiPreferencesApi,
  type DesktopUiPreferencesResponse,
} from '../../api/desktopUiPreferences'
import {
  captureProjectDisplayNameHydrationRevision,
  hydrateProjectDisplayNames,
} from '../../stores/projectDisplayNameStore'
import { openDesktopNotificationTarget } from '../../lib/desktopNotificationNavigation'
import { TabBar } from './TabBar'
import { WorkspaceHeaderProvider } from './WorkspaceHeaderContext'
import { WorkspaceHandoffInbox } from '@/components/workbench/WorkspaceHandoffInbox'
import { StartupErrorView } from './StartupErrorView'
import { getTabNavigationVersion, useTabStore, SETTINGS_TAB_ID } from '../../stores/tabStore'
import { isSessionTabId } from '../../stores/tabClose'
import { useChatStore } from '../../stores/chatStore'
import { revealSearchMatch } from '../search/revealSearchMatch'
import { readMobileSessionSummary, useSessionStore } from '../../stores/sessionStore'
import { useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'
import { useTranslation } from '../../i18n'
import { H5ConnectionView } from './H5ConnectionView'
import { MobileShell } from '../mobile/MobileShell'
import { useLiveSessionActivity } from '../mobile/useLiveSessionActivity'
import { deriveMobileSessionStatus } from '../mobile/mobileSessionStatus'
import { MobileWorkspaceBar } from '../mobile/MobileTopBar'
import { showMobileSessionChat, usePhoneWorkspaceBack } from '../mobile/mobileNavigation'
import { getPhoneWorkspace, isPhoneWorkspaceMode } from '../../lib/phoneWorkspace'
import { isPhoneWorkspaceSession, type PhoneWorkspaceTarget } from '../../../../src/shared/phoneWorkspace'
import { useMobileShellLayout } from '../mobile/mobileShellLayout'
import { phoneAppCanAuthenticate, useMobileH5Handoff } from '../mobile/mobileH5Handoff'
import { getAuthToken, getBaseUrl } from '../../api/client'
import { connectionSignal, subscribeConnection } from '../../api/connectionLifetime'
import { isPublicAccessRuntime } from '../../lib/publicAccessRuntime'
import { connectExpertise } from '../../stores/expertiseStore'
import { useSessionCliRuntimeStore } from '../../stores/sessionCliRuntimeStore'
import { isLocalStoragePersistent } from '../../lib/browserStorage'
import type { Tab } from '../../stores/tabStore'

function isChatTab(tab: Tab | undefined) {
  return tab?.type === 'session'
}

export function AppShell() {
  const fetchSettings = useSettingsStore((s) => s.fetchAll)
  const sidebarOpen = useUIStore((s) => s.sidebarOpen)
  const [ready, setReady] = useState(false)
  const [quotaOpen, setQuotaOpen] = useState(false)
  const closeQuota = useCallback(() => setQuotaOpen(false), [])
  const [nativeNavigationReady, setNativeNavigationReady] = useState(false)
  useScheduledTasksSync(ready)
  const [startupError, setStartupError] = useState<string | null>(null)
  const [h5StartupError, setH5StartupError] = useState<H5ConnectionRequiredError | null>(null)
  const [bootstrapNonce, setBootstrapNonce] = useState(0)
  const [desktopUiPreferencesRequest, setDesktopUiPreferencesRequest] = useState<
    Promise<DesktopUiPreferencesResponse> | null
  >(null)
  const consumeDesktopUiPreferencesRequest = useCallback((request: Promise<DesktopUiPreferencesResponse>) => {
    setDesktopUiPreferencesRequest((current) => current === request ? null : current)
  }, [])
  const t = useTranslation()
  const desktopRuntime = isDesktopRuntime()
  const workspace = getPhoneWorkspace()
  const shellLayout = useMobileShellLayout(desktopRuntime)
  const drawer = !!workspace && shellLayout === 'phone'
  const mobileBrowser = !workspace && shellLayout !== 'desktop'
  // MobileSessionBrowser owns the browser poll. The embedded workspace shares
  // one snapshot across the drawer, sidebar and tabs, leaving socket state in charge.
  const live = useLiveSessionActivity(ready && !!workspace && isPhoneWorkspaceMode())
  const liveActivity = useChatStore(useShallow(state => {
    if (!live.size) return undefined
    const reported = Object.fromEntries(Array.from(live.keys(), id => [id, state.sessions[id]]))
    const { attentionIds, runningIds } = deriveMobileSessionStatus([], reported, live)
    return new Map([...live].filter(([id, activity]) =>
      activity === 'waiting' ? attentionIds.has(id) : runningIds.has(id)))
  }))
  const tabs = useTabStore((s) => s.tabs)
  const activeTabId = useTabStore((s) => s.activeTabId)
  const sessions = useSessionStore((s) => s.sessions)
  const activeSession = activeTabId
    ? sessions.find((session) => session.id === activeTabId) ?? null
    : null
  const sidebarWidth = useUIStore((s) => s.sidebarWidth)
  const right = useWorkbenchPreferences(state => state.sidebarPosition === 'right')
  useEffect(watchWorkbenchPreferences, [])
  useEffect(installCompletionFeedback, [])
  const sidebarResize = useSidebarResize(!mobileBrowser && !drawer, right)
  // Phones and tablets use the phone app once the connection is ready; this
  // app's own phone shell remains wherever that app cannot take over.
  const mobileHandoff = useMobileH5Handoff({
    ready,
    eligible: () =>
      !desktopRuntime &&
      mobileBrowser &&
      phoneAppCanAuthenticate({
        storagePersistent: isLocalStoragePersistent(),
        authToken: getAuthToken(),
        stored: readStoredH5Connection(),
        pageOrigin: window.location.origin,
      }),
    serverUrl: getBaseUrl,
  })
  const activeTab = tabs.find((tab) => tab.sessionId === activeTabId)
  const isActiveChatTab = isChatTab(activeTab)

  // Keep the desktop sidebar mounted: it also owns session refresh and new drafts.
  useEffect(() => {
    if (drawer) useUIStore.getState().setSidebarOpen(false)
  }, [drawer, activeTabId])

  const drawerOpen = drawer && sidebarOpen
  const closeDrawer = useCallback(() => useUIStore.getState().setSidebarOpen(false), [])
  usePhoneWorkspaceBack(ready ? workspace : null, activeTab, drawerOpen, closeDrawer)

  useEffect(() => {
    const sessionStore = useSessionStore.getState()
    if (activeSession) {
      if (sessionStore.activeSessionId !== activeSession.id) {
        sessionStore.setActiveSession(activeSession.id)
      }
      return
    }
    if (sessionStore.activeSessionId || activeTab?.type !== 'settings') return
    // A phone draft owns its project even after its composer has unmounted.
    if (workspace && useUIStore.getState().newSessionDraft) return

    const openSessionIds = new Set(
      tabs.filter((tab) => tab.type === 'session').map((tab) => tab.sessionId),
    )
    // SessionStore keeps sessions most-recent-first; intersecting with restored
    // tabs excludes Settings and synthetic teammate tabs.
    const fallbackSession = sessions.find((session) => openSessionIds.has(session.id))
    if (fallbackSession) {
      sessionStore.setActiveSession(fallbackSession.id)
    }
  }, [activeSession, activeTab?.type, sessions, tabs, workspace])

  useEffect(() => {
    let cancelled = false
    let unsubscribeExpertise: (() => void) | undefined

    const loadExpertise = (request?: Promise<DesktopUiPreferencesResponse>) => {
      if (isPublicAccessRuntime() || !isLoopbackServerUrl(getBaseUrl())) return
      const owner = connectionSignal()
      const host = getDesktopHost()
      const runtime = host.isDesktop && host.runtime?.getClaudeCode
        ? host.runtime.getClaudeCode().then(status => {
            if (!cancelled && !owner.aborted) useSessionCliRuntimeStore.setState({ defaultRuntime: status.defaultRuntimeId })
          }).catch(() => undefined)
        : undefined
      const preferences = request ?? desktopUiPreferencesApi.getPreferences()
      void connectExpertise(Promise.all([preferences, runtime]).then(([result]) => result))
    }

    const bootstrap = async () => {
      if (!cancelled) {
        setReady(false)
        setNativeNavigationReady(false)
        setStartupError(null)
        setH5StartupError(null)
        setDesktopUiPreferencesRequest(null)
      }

      try {
        await initializeDesktopServerUrl()
        await fetchSettings()
        if (cancelled) return

        if (!workspace) {
          const displayNameHydrationRevision = captureProjectDisplayNameHydrationRevision()
          const preferencesRequest = desktopUiPreferencesApi.getPreferences()
          setDesktopUiPreferencesRequest(preferencesRequest)
          loadExpertise(preferencesRequest)
          unsubscribeExpertise = subscribeConnection(() => {
            void connectExpertise()
            // URL and credentials can change together. Read only the final connection.
            const owner = connectionSignal()
            queueMicrotask(() => {
              if (!cancelled && !owner.aborted) loadExpertise()
            })
          })
          void preferencesRequest
            .then(({ preferences }) => {
              if (cancelled) return
              hydrateProjectDisplayNames(
                preferences.projectDisplayNames ?? {},
                displayNameHydrationRevision,
              )
              if (desktopRuntime && preferences.pet.enabled) {
                return getDesktopHost().pets.show()
              }
            })
            .catch(() => undefined)
        }

        setReady(true)

        const owner = connectionSignal()
        void (async () => {
          await useTabStore.getState().restoreTabs()
          if (cancelled || owner.aborted) return
          const { activeTabId: activeId, tabs } = useTabStore.getState()
          const activeTab = tabs.find((tab) => tab.sessionId === activeId)
          if (activeId && activeTab?.type === 'session') {
            useChatStore.getState().connectToSession(activeId)
          }
        })().catch(() => {}).finally(() => {
          if (!cancelled && (!workspace || !owner.aborted)) setNativeNavigationReady(true)
        })
      } catch (error) {
        if (!cancelled) {
          workspace?.startup('failed')
          if (!workspace && !desktopRuntime && isH5ConnectionRequiredError(error)) {
            setH5StartupError(error)
            setStartupError(null)
          } else {
            setStartupError(error instanceof Error ? error.message : String(error))
            setH5StartupError(null)
          }
          setReady(false)
        }
      }
    }

    void bootstrap()

    return () => {
      cancelled = true
      unsubscribeExpertise?.()
      void connectExpertise()
      useSessionCliRuntimeStore.setState({ defaultRuntime: undefined })
    }
  }, [bootstrapNonce, fetchSettings, desktopRuntime, workspace])

  // Restoring tabs can already have live sockets while navigation is blocked.
  const opening = useRef<{ sessionId: string; request: AbortController }>()
  useEffect(() => {
    if (!workspace || !ready) return
    const owner = connectionSignal()
    const isCurrent = () => !owner.aborted && workspace.connected && getPhoneWorkspace() === workspace
    return workspace.onSessionInvalidated((id, state) => {
      if (!isCurrent()) return
      if (opening.current?.sessionId === id) opening.current.request.abort()
      const chat = useChatStore.getState()
      if (state !== 'deleted') {
        void chat.invalidatePhoneSession(id, state)
        return
      }
      // Disconnect can publish interrupted inputs. Clear the native queue last.
      chat.disconnectSession(id)
      if (!isCurrent()) return
      useSessionStore.getState().applySessionDeletion(id)
      if (isCurrent()) useTabStore.getState().closeTab(id)
    })
  }, [ready, workspace])

  // Wait for tab restoration before consuming queued native navigation.
  useEffect(() => {
    const host = getDesktopHost()
    if ((!host.isDesktop && !workspace) || !ready || !nativeNavigationReady) return
    let disposed = false
    let unlisten: (() => void) | undefined
    const owner = connectionSignal()
    const isCurrent = () => !disposed && (!workspace || (!owner.aborted && getPhoneWorkspace() === workspace))
    const cancelOpening = () => opening.current?.request.abort()
    const openTarget = (target: PhoneWorkspaceTarget) => {
      if (drawer) closeDrawer()
      if (target.type === 'new') {
        useUIStore.getState().startNewSessionDraft(target.workDir)
        useSessionStore.getState().setActiveSession(null)
        useTabStore.getState().setActiveTab(null)
        return
      }
      if (target.type === 'session') showMobileSessionChat(target.sessionId)
      if (!openDesktopNotificationTarget(target) || target.type !== 'session' || !target.match || !workspace) return
      const request = new AbortController()
      opening.current = { sessionId: target.sessionId, request }
      const { messageId, role } = target.match
      revealSearchMatch(target.sessionId, { messageId, role }, request.signal, () => isCurrent() && workspace.connected)
    }
    const releaseTarget = workspace?.onNativeTarget(target => {
      if (!isCurrent() || workspace.connected === false) return
      cancelOpening()
      if (target.type !== 'session') return openTarget(target)
      const id = target.sessionId
      const state = useSessionStore.getState()
      const known = state.sessions.find(row => row.id === id)
      if (!isSessionTabId(id) || known?.archived || state.archivedSessionIds.has(id)) return
      // Legacy named socket channels have no transcript or summary route.
      if (known || !isPhoneWorkspaceSession(id)) return openTarget(target)

      const request = new AbortController()
      opening.current = { sessionId: id, request }
      const visit = getTabNavigationVersion()
      const draft = useUIStore.getState().newSessionDraft
      const selections = useSessionRuntimeStore.getState().selections
      void readMobileSessionSummary(id, request.signal).then(summary => {
        if (opening.current?.request === request) opening.current = undefined
        if (request.signal.aborted || !isCurrent() || !workspace.connected ||
            visit !== getTabNavigationVersion() || draft !== useUIStore.getState().newSessionDraft) return
        if (!summary) {
          useUIStore.getState().addToast({ type: 'warning', message: t('inbox.unavailable') })
          return
        }
        const [session] = state.hydrateHistoricalSessions([summary], selections)
        if (!session || session.archived || !isCurrent()) return
        state.setActiveSession(id)
        openTarget({ ...target, title: session.title })
      })
    })
    if (workspace) {
      window.addEventListener('phone-background', cancelOpening)
      window.addEventListener('click', cancelOpening, true)
      owner.addEventListener('abort', cancelOpening)
    }
    host.window.onNativeMenuNavigate((target) => {
      if (!isCurrent()) return
      cancelOpening()
      let destination: SettingsTab
      switch (target) {
        case 'about': destination = 'about'; break
        case 'settings': destination = 'general'; break
        case 'providers': destination = 'providers'; break
        case 'mobile-connection': destination = 'h5Access'; break
        case 'quota': setQuotaOpen(true); return
        default: return
      }
      useUIStore.getState().setPendingSettingsTab(destination)
      useTabStore.getState().openTab(SETTINGS_TAB_ID, t('settings.title'), 'settings')
    })
      .then((fn) => {
        if (!isCurrent()) fn()
        else {
          unlisten = fn
          workspace?.startup('ready')
        }
      })
      .catch(() => { if (isCurrent()) workspace?.startup('failed') })
    return () => {
      disposed = true
      cancelOpening()
      window.removeEventListener('phone-background', cancelOpening)
      window.removeEventListener('click', cancelOpening, true)
      owner.removeEventListener('abort', cancelOpening)
      releaseTarget?.()
      unlisten?.()
    }
  }, [ready, nativeNavigationReady, t, workspace, drawer, closeDrawer])

  useEffect(() => {
    const host = getDesktopHost()
    if (!host.isDesktop || !host.pets) return
    let unlisten: (() => void) | undefined
    let disposed = false
    host.pets.onNavigateSession((sessionId) => {
      openDesktopNotificationTarget({ type: 'session', sessionId })
    })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {})
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  useEffect(() => {
    if (!ready || !desktopRuntime || !isActiveChatTab || !activeTabId) return
    void desktopUiPreferencesApi.updatePetPreferences({ lastSessionId: activeTabId })
      .catch(() => undefined)
  }, [activeTabId, desktopRuntime, isActiveChatTab, ready])

  useKeyboardShortcuts()
  useElectronWindowDragRegions()

  if (!desktopRuntime && h5StartupError) {
    return (
      <H5ConnectionView
        initialServerUrl={h5StartupError.serverUrl}
        error={h5StartupError.message}
        onConnected={() => setBootstrapNonce((value) => value + 1)}
      />
    )
  }

  if (startupError) {
    return <StartupErrorView error={startupError} />
  }

  if (!ready || (mobileBrowser && mobileHandoff !== 'unavailable')) {
    return (
      <div className="app-shell-viewport flex items-center justify-center bg-[var(--color-surface)] text-[13px] text-[var(--color-text-tertiary)]">
        {t('app.launching')}
      </div>
    )
  }

  if (mobileBrowser) {
    return <><MobileShell layout={shellLayout} preferencesRequest={desktopUiPreferencesRequest} /><TaskEditorHost /></>
  }

  return (
    <div className="app-shell app-shell-viewport flex overflow-hidden bg-[var(--color-surface)]">
      {drawerOpen && (
        <button type="button" aria-label={t('sidebar.collapse')} onClick={closeDrawer}
          className="absolute inset-0 z-[var(--z-scrim)] bg-[var(--color-overlay-scrim)]" />
      )}
      <div
        id="sidebar-shell"
        ref={sidebarResize.shellRef}
        data-testid="sidebar-shell"
        data-state={sidebarOpen ? 'open' : 'closed'}
        data-mobile={drawer}
        hidden={drawer && !sidebarOpen}
        data-position={right ? 'right' : 'left'}
        className={right ? 'sidebar-shell order-last' : 'sidebar-shell'}
      >
        <Sidebar
          liveActivity={liveActivity}
          onNavigate={drawer ? closeDrawer : undefined}
          desktopUiPreferencesRequest={desktopUiPreferencesRequest}
          onDesktopUiPreferencesConsumed={consumeDesktopUiPreferencesRequest}
        />
        {!drawer && <div
          data-testid="sidebar-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('sidebar.resize')}
          aria-valuenow={sidebarOpen ? sidebarWidth : 0}
          tabIndex={0}
          className="sidebar-resize-handle"
          style={right ? { left: 0, right: 'auto', transform: 'scaleX(-1)' } : undefined}
          {...sidebarResize.handleProps}
        />}
      </div>
      <main
        id="content-area"
        onInputCapture={workspace && activeTabId === null ? event => {
          // A restored draft already has content. Mark the edit before the
          // composer's effect saves the updated text to the phone.
          if (event.target instanceof Element && event.target.closest('[data-composer-editor]')) {
            useTabStore.getState().noteDraftInput()
          }
        } : undefined}
        {...(drawerOpen ? { inert: '' } : {})}
        data-sidebar-state={sidebarOpen ? 'open' : 'closed'}
        className="min-w-0 flex-1 flex flex-col overflow-hidden"
      >
        <WorkspaceHeaderProvider>
          {workspace && (
            <MobileWorkspaceBar
              workspace={workspace}
              activeSessionId={activeTabId}
              liveActivity={liveActivity}
              onShowSidebar={drawer ? () => useUIStore.getState().setSidebarOpen(true) : undefined}
              onSettings={() => useTabStore.getState().openTab(SETTINGS_TAB_ID, t('sidebar.settings'), 'settings')}
            />
          )}
          {(!workspace || tabs.length > 0) && <TabBar liveActivity={liveActivity} />}
          {desktopRuntime && nativeNavigationReady && !workspace && <WorkspaceHandoffInbox />}
          <ContentRouter />
        </WorkspaceHeaderProvider>
      </main>
      {right && showWindowControls && (
        <div className="absolute right-0 top-0 z-[var(--z-nav)] flex h-[52px]">
          <WindowControls />
        </div>
      )}
      <ToastContainer />
      {quotaOpen && <QuotaPanel close={closeQuota} />}
      <UpdateChecker />
      <TaskEditorHost />
    </div>
  )
}
