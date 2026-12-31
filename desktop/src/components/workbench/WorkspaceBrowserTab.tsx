import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Ellipsis,
  ExternalLink,
  Globe,
  MousePointer2,
  RefreshCw,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { SearchField } from '@/components/ui/SearchField'
import { Spinner } from '@/components/ui/Spinner'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { WorkspaceBrowserAddressBar } from '@/components/workbench/WorkspaceBrowserAddressBar'
import { WorkspaceBrowserSelectionBar } from '@/components/workbench/WorkspaceBrowserSelectionBar'
import { useDismissable } from '@/hooks/useDismissable'
import { useTranslation } from '../../i18n'
import { getDesktopHost } from '../../lib/desktopHost'
import { getServerBaseUrl } from '../../lib/desktopRuntime'
import { formatBytes } from '../../lib/formatBytes'
import { classifyPreviewLink } from '../../lib/previewLinkRouter'
import { isRootedLocalPath, localFileUrl, previewFsUrl } from '../../lib/handlePreviewLink'
import {
  isWorkspaceBrowserAvailable,
  workspaceBrowserHost,
} from '../../lib/workspace/browserHost'
import {
  ensureWorkspaceBrowserGuest,
  isWorkspaceBrowserGuestRegistered,
  placeWorkspaceBrowserGuest,
  registeredBrowserGuestId,
} from '../../lib/workspace/browserGuests'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import { useWorkspaceBrowserStore, type WorkspaceBrowserPageState } from '../../stores/workspaceBrowserStore'
import { isWorkspaceVisible, useWorkspaceStore } from '../../stores/workspaceStore'
import { type PreviewSelectionDraft, usePreviewSelectionStore } from '../../stores/previewSelectionStore'
import { normalizeBrowserAddress } from '../../lib/workspace/browserAddress'
import { discardBrowserSelections } from '../../lib/workspace/browserSelections'
import { buildPreviewPickerMessage } from '../../lib/previewSelectionPicker'
import { MIN_APP_ZOOM, MAX_APP_ZOOM } from '../../lib/appZoom'
import type { WorkspaceBrowserTab as WorkspaceBrowserTabModel } from '../../lib/workspace/types'

const MIN_ZOOM = MIN_APP_ZOOM
const MAX_ZOOM = MAX_APP_ZOOM
const ZOOM_STEP = 0.1

type BrowserPanel = 'downloads' | 'history' | null

type PendingNavigation = {
  browserTabId: string
  draft: PreviewSelectionDraft
  isCurrent: () => boolean
  run: () => void
  busy: boolean
}

export type WorkspaceBrowserTabProps = {
  sessionId: string
  tab: WorkspaceBrowserTabModel
  active: boolean
}

function resolveNavigationUrl(input: string, sessionId: string): string {
  const value = normalizeBrowserAddress(input)
  if (!value) return ''
  const classified = classifyPreviewLink(value)
  if (classified.kind === 'browser-file' && classified.path) {
    const base = getServerBaseUrl()
    return isRootedLocalPath(classified.path)
      ? localFileUrl(base, classified.path)
      : previewFsUrl(base, sessionId, classified.path)
  }
  return value
}

/**
 * One page, addressed by its own `browserTabId`.
 *
 * React here only decides *where the page is drawn*: the stage below is the
 * placeholder the page's `<webview>` is positioned over. Creating it,
 * navigating it and destroying it are the controller's and the host's business
 * — which is why unmounting this component (hiding the panel, switching tab,
 * switching task) parks the page and nothing more.
 */
export function WorkspaceBrowserTab({ sessionId, tab, active }: WorkspaceBrowserTabProps) {
  const t = useTranslation()
  const browserRootRef = useRef<HTMLDivElement>(null)
  const addressRef = useRef<HTMLInputElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuError, setMenuError] = useState<string | null>(null)
  const menuRequestRef = useRef<object | null>(null)
  const menuAllowedRef = useRef(false)
  const [panel, setPanel] = useState<BrowserPanel>(null)
  const [pendingNavigation, setPendingNavigation] = useState<PendingNavigation | null>(null)
  const pendingRef = useRef<PendingNavigation | null>(null)
  const hasPendingNavigation = pendingNavigation !== null
  const [findOpen, setFindOpen] = useState(false)
  const [findText, setFindText] = useState('')
  const [findDraft, setFindDraft] = useState<string | null>(null)
  const [previousMatch, setPreviousMatch] = useState<WorkspaceBrowserPageState['find']>()
  const findRequestRef = useRef(0)
  const findNavigationRef = useRef<number | null>(null)
  const findBarRef = useRef<HTMLDivElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const menuTriggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const appZoom = useSettingsStore((state) => state.uiZoom)
  const theme = useUIStore((state) => state.theme)
  const available = useMemo(() => isWorkspaceBrowserAvailable(), [])
  const browserTabId = tab.browserTabId
  // Bumped when this page's registration settles; readiness itself is read
  // from the guest registry, which also knows when a page was lost.
  const [, setRegistrationSettled] = useState(0)
  const [createAttempt, setCreateAttempt] = useState(0)
  const lifetimeRef = useRef<{ id: string; ready: boolean; cancelled: boolean } | null>(null)
  const navigationRequestRef = useRef(0)
  const page = useWorkspaceBrowserStore((state) => state.pageByTabId[browserTabId])
  const match = previousMatch !== undefined && page?.find !== previousMatch ? page?.find : null
  // Only a page the host adopted can take commands. A page registered by an
  // earlier mount is ready at once, so re-activating a tab does not flash a
  // disabled toolbar.
  const ready = isWorkspaceBrowserGuestRegistered(browserTabId)
  const initialAddressFocusRef = useRef({ browserTabId, pending: !tab.url && !ready, activated: false })
  if (initialAddressFocusRef.current.browserTabId !== browserTabId) {
    initialAddressFocusRef.current = { browserTabId, pending: !tab.url && !ready, activated: false }
  }
  const navigationId = page?.navigationId ?? 0
  const zoom = page?.zoomFactor ?? 1
  const historyByTabId = useWorkspaceBrowserStore((state) => state.historyByTabId)
  const history = historyByTabId[browserTabId]
  const visits = useMemo(() => Object.values(historyByTabId).flatMap((entries) => entries ?? []), [historyByTabId])
  const downloads = useWorkspaceBrowserStore((state) => state.downloads)
  const loading = page?.loading ?? false
  menuAllowedRef.current = active && !pendingNavigation

  const currentAddress = page?.url || tab.url || ''
  const annotationActive = page?.annotationActive ?? false

  useLayoutEffect(() => {
    const request = initialAddressFocusRef.current
    if (!request.pending || !available) return
    if (tab.url || (!active && request.activated)) { request.pending = false; return }
    if (!active) return
    request.activated = true
    if (ready) {
      request.pending = false
      addressRef.current?.focus({ preventScroll: true })
      return
    }
    // A disabled address bar cannot receive the workspace's initial focus
    // request. Retry on readiness only if the user has not moved elsewhere.
    const onFocus = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof Node) || target === document.body || target === document.documentElement) return
      const panel = browserRootRef.current?.closest('[role="tabpanel"]') ?? browserRootRef.current
      if (!panel?.contains(target)) request.pending = false
    }
    document.addEventListener('focusin', onFocus)
    return () => document.removeEventListener('focusin', onFocus)
  }, [active, available, browserTabId, ready, tab.url])

  useDismissable({ open: panel !== null, refs: [panelRef], onDismiss: () => setPanel(null) })

  useEffect(() => {
    if (!menuAllowedRef.current) {
      menuRequestRef.current = null
      setMenuOpen(false)
    }
  }, [active, pendingNavigation])

  // A tab can switch away and back before React renders the replacement.
  useLayoutEffect(() => {
    if (!menuOpen && !findOpen) return
    const checkOwner = () => {
      const foreground = useTabStore.getState().activeTabId
      const workspace = useWorkspaceStore.getState()
      const current = workspace.getActiveTab(sessionId, 'side')
      if (active && (!foreground || foreground === sessionId) && isWorkspaceVisible(workspace.getSession(sessionId)) &&
          current?.kind === 'browser' && current.browserTabId === browserTabId) return
      menuRequestRef.current = null
      setMenuOpen(false)
      findRequestRef.current++
      setFindOpen(false)
      setFindDraft(null)
      setPreviousMatch(undefined)
    }
    checkOwner()
    const stopSession = useTabStore.subscribe(checkOwner)
    const stopWorkspace = useWorkspaceStore.subscribe(checkOwner)
    return () => {
      stopSession()
      stopWorkspace()
    }
  }, [active, browserTabId, findOpen, menuOpen, sessionId])

  const stillOwned = useCallback(() => useWorkspaceStore.getState().findBrowserTabOwner(browserTabId)?.sessionId === sessionId, [browserTabId, sessionId])
  useLayoutEffect(() => {
    if (!findOpen) return
    // Parking a guest preserves its native highlights. Release only a search
    // that this bar started on the same, still-owned document.
    const guest = registeredBrowserGuestId(browserTabId)
    const host = getDesktopHost().browser
    return () => {
      const searched = findNavigationRef.current
      findNavigationRef.current = null
      if (searched === null || !stillOwned() || guest === undefined || guest !== registeredBrowserGuestId(browserTabId)) return
      if (host !== getDesktopHost().browser || searched !== useWorkspaceBrowserStore.getState().getPage(browserTabId).navigationId) return
      void workspaceBrowserHost.stopFind(browserTabId).catch((error: unknown) => {
        console.error('Failed to stop workspace browser search', error)
      })
    }
  }, [browserTabId, findOpen, stillOwned])

  const canCommand = useCallback(() => {
    const lifetime = lifetimeRef.current
    return lifetime?.id === browserTabId && !lifetime.cancelled && stillOwned() &&
      (lifetime.ready || isWorkspaceBrowserGuestRegistered(browserTabId))
  }, [browserTabId, stillOwned])
  const reportHostError = useCallback((error: unknown) => {
    const lifetime = lifetimeRef.current
    if (lifetime?.id !== browserTabId || lifetime.cancelled || !stillOwned()) return
    useWorkspaceStore.getState().updateBrowserTab(sessionId, browserTabId, {
      loadError: error instanceof Error ? error.message : String(error),
    })
  }, [browserTabId, sessionId, stillOwned])
  const runCommand = (command: () => Promise<unknown>) => {
    if (canCommand()) void command().catch(reportHostError)
  }
  const runNavigationCommand = (command: () => Promise<unknown>) => {
    if (!canCommand()) return
    const request = ++navigationRequestRef.current
    const before = useWorkspaceBrowserStore.getState().pageByTabId[browserTabId]?.navigationId ?? 0
    void command().catch((error: unknown) => {
      if (request !== navigationRequestRef.current) return
      const current = useWorkspaceBrowserStore.getState().pageByTabId[browserTabId]
      if (current && (current.navigationId > before + 1 || (current.navigationId > before && current.navigationOutcome === 'succeeded'))) return
      reportHostError(error)
    })
  }
  // Create once per page identity. `storageId` travels with it so a restored
  // tab reopens the same page rather than a blank one. A page that already
  // exists is only re-registered, never re-navigated.
  // A returning guest is already ready. Establish its lifetime before the
  // visibility layout effect, since registration won't change ready again.
  useLayoutEffect(() => {
    if (!available || !stillOwned()) return
    menuRequestRef.current = null
    setMenuOpen(false)
    setMenuError(null)
    setPanel(null)
    setFindOpen(false)
    setFindText('')
    setFindDraft(null)
    setPreviousMatch(undefined)
    const lifetime = { id: browserTabId, ready: false, cancelled: false }
    lifetimeRef.current = lifetime
    const request = ++navigationRequestRef.current
    void ensureWorkspaceBrowserGuest(browserTabId, async (webContentsId) => {
      const result = await workspaceBrowserHost.create(browserTabId, {
        storageId: tab.storageId,
        webContentsId,
        ...(tab.url ? { url: tab.url } : {}),
      })
      if (!result.ok) throw new Error(t('workspace.browser.unavailableTitle'))
    }).then(() => {
      if (lifetime.cancelled || !stillOwned()) return
      lifetime.ready = true
      setRegistrationSettled((count) => count + 1)
    }).catch((error: unknown) => {
      if (lifetime.cancelled || !stillOwned() || request !== navigationRequestRef.current) return
      reportHostError(error)
    })
    // Deliberately NOT closing on unmount: the page belongs to the tab, and the
    // tab outlives this component. `closeTab` is the only thing that ends it.
    return () => {
      const registered = lifetime.ready || isWorkspaceBrowserGuestRegistered(browserTabId)
      lifetime.cancelled = true
      if (registered && stillOwned()) {
        void workspaceBrowserHost.setVisible(browserTabId, false).catch((error: unknown) => {
          // Missing pages are an idempotent hide in the host. Other teardown
          // failures remain diagnostic errors rather than unhandled promises.
          console.error('Failed to hide workspace browser page', error)
        })
      }
    }
    // The URL is an initial input, not a reason to recreate a live page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserTabId, createAttempt])

  /*
    The page is a `<webview>` composited with the DOM, so menus, dialogs and
    other pages draw over it on their own. What remains is deciding when this
    surface shows it at all — and the teardown is load-bearing.

    The surface renders only the active tab, so unmount is the *normal* way a
    browser tab goes off screen: switching to a file tab, hiding the workspace
    or switching tasks. Releasing the placement parks the page (it keeps its
    state); without that it would stay drawn over whatever replaced it.

    Full-page panels and the retry overlay replace the page, and a tab with no
    address shows its empty state instead.
  */
  const pageVisible = active &&
    panel === null &&
    !tab.loadError &&
    Boolean(tab.url)

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!available || !stage) return
    return placeWorkspaceBrowserGuest(browserTabId, stage, pageVisible && ready)
  }, [available, browserTabId, pageVisible, ready])

  // Only the shown page acts as browser chrome in the host (shortcuts, the zoom
  // capsule), and a native menu of a page that goes away has to close with it.
  useLayoutEffect(() => {
    if (!canCommand()) return
    let current = true
    void workspaceBrowserHost.setVisible(browserTabId, pageVisible).catch((error: unknown) => {
      if (current) reportHostError(error)
    })
    return () => { current = false }
  }, [browserTabId, canCommand, pageVisible, ready, reportHostError])

  // The capsule is drawn inside the page itself, so it scrolls and zooms with
  // it. The host retains this configuration and replays it after each navigation.
  useEffect(() => {
    if (!ready || !available || !active || !canCommand()) return
    const styles = getComputedStyle(document.documentElement)
    const token = (name: string) => styles.getPropertyValue(name).trim()
    void workspaceBrowserHost.message(browserTabId, {
      v: 1, type: 'browser-controls', zoomFactor: zoom, appZoom,
      copy: {
        zoom: t('workspace.browser.zoom'), zoomOut: t('workspace.browser.zoomOut'),
        zoomIn: t('workspace.browser.zoomIn'), zoomReset: t('workspace.browser.zoomReset'),
      },
      colors: {
        background: token('--color-surface-container-lowest'), foreground: token('--color-text-primary'),
        muted: token('--color-text-secondary'), border: token('--color-border'),
        hover: token('--color-surface-hover'), focus: token('--color-border-focus'), shadow: token('--shadow-dropdown'),
      },
    }).catch(reportHostError)
  }, [active, appZoom, available, browserTabId, canCommand, ready, reportHostError, t, theme, zoom])

  const updatePending = useCallback((next: PendingNavigation | null) => {
    pendingRef.current = next
    setPendingNavigation(next)
  }, [])

  useLayoutEffect(() => {
    updatePending(null)
    return () => { pendingRef.current = null }
  }, [active, browserTabId, sessionId, tab.id, tab.loadError, currentAddress, navigationId, ready, createAttempt, updatePending])

  useLayoutEffect(() => {
    if (!hasPendingNavigation) return
    // Switching away and back can be batched into a single React render.
    const validate = () => {
      const pending = pendingRef.current
      if (!pending) return
      const draft = usePreviewSelectionStore.getState().bySession[pending.browserTabId]
      // A successful discard removes its own draft just before navigation resumes.
      const replaced = draft !== pending.draft && (draft !== undefined || !pending.busy)
      if (replaced || !pending.isCurrent()) updatePending(null)
    }
    validate()
    const stopSession = useTabStore.subscribe(validate)
    const stopWorkspace = useWorkspaceStore.subscribe(validate)
    const stopDraft = usePreviewSelectionStore.subscribe(validate)
    return () => {
      stopSession()
      stopWorkspace()
      stopDraft()
    }
  }, [hasPendingNavigation, updatePending])

  const capturePage = () => {
    const guest = registeredBrowserGuestId(browserTabId)
    const host = getDesktopHost().browser
    const request = navigationRequestRef.current
    const foreground = useTabStore.getState().activeTabId
    if (guest === undefined || (foreground && foreground !== sessionId)) return () => false
    return () => {
      if (!canCommand() || request !== navigationRequestRef.current || foreground !== useTabStore.getState().activeTabId) return false
      if (host !== getDesktopHost().browser || guest !== registeredBrowserGuestId(browserTabId)) return false
      const workspace = useWorkspaceStore.getState()
      const current = workspace.getActiveTab(sessionId, 'side')
      if (current?.kind !== 'browser' || current.id !== tab.id || current.browserTabId !== browserTabId) return false
      const live = useWorkspaceBrowserStore.getState().getPage(browserTabId)
      return isWorkspaceVisible(workspace.getSession(sessionId)) && current.loadError === tab.loadError &&
        live.navigationId === navigationId && (live.url || current.url || '') === currentAddress
    }
  }

  const runSelectionCommand = async (command: (isCurrent: () => boolean) => Promise<unknown>) => {
    if (!active || !canCommand() || pendingRef.current) return
    const samePage = capturePage()
    // A switch away and back can finish before React commits a render.
    let current = true
    const validate = () => { current &&= samePage() }
    const stopSession = useTabStore.subscribe(validate)
    const stopWorkspace = useWorkspaceStore.subscribe(validate)
    try {
      await command(() => current && samePage())
    } finally {
      stopSession()
      stopWorkspace()
    }
  }

  const requestNavigation = (run: () => void) => {
    if (!active || !canCommand() || pendingRef.current) return
    const draft = usePreviewSelectionStore.getState().bySession[browserTabId]
    if (!draft?.items.length) {
      run()
      return
    }
    const isCurrent = capturePage()
    if (isCurrent()) updatePending({ browserTabId, draft, isCurrent, run, busy: false })
  }

  const confirmNavigation = async () => {
    if (!pendingNavigation || pendingNavigation.busy || pendingRef.current !== pendingNavigation) return
    const pending = { ...pendingNavigation, busy: true }
    updatePending(pending)
    const cleared = await discardBrowserSelections(
      pending.browserTabId, pending.draft, () => pendingRef.current === pending && pending.isCurrent(),
    )
    if (pendingRef.current !== pending) return
    updatePending(null)
    if (cleared && pending.isCurrent() && !usePreviewSelectionStore.getState().bySession[pending.browserTabId]) {
      pending.run()
    }
  }

  const navigate = (input: string, onAccepted?: () => void) => {
    const url = resolveNavigationUrl(input, sessionId)
    if (!url) return
    requestNavigation(() => {
      useWorkspaceStore.getState().updateBrowserTab(sessionId, browserTabId, { loadError: null })
      addressRef.current?.blur()
      onAccepted?.()
      let samePage = false
      try { samePage = new URL(currentAddress).href === new URL(url).href } catch { /* A blank page has no URL yet. */ }
      runNavigationCommand(() => samePage
        ? workspaceBrowserHost.reload(browserTabId)
        : workspaceBrowserHost.navigate(browserTabId, url))
    })
  }

  const applyZoom = (next: number) => {
    if (!canCommand()) return
    const clamped = Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next)) * 10) / 10
    useWorkspaceBrowserStore.getState().setZoom(browserTabId, clamped)
    runCommand(() => workspaceBrowserHost.setZoom(browserTabId, clamped))
  }

  const pickElement = () => {
    if (useWorkspaceBrowserStore.getState().pageByTabId[browserTabId]?.annotationActive) {
      runCommand(() => workspaceBrowserHost.message(browserTabId, { v: 1, type: 'exit-picker' }))
      return
    }
    const selectionDraft = usePreviewSelectionStore.getState().bySession[browserTabId]
    const message = buildPreviewPickerMessage(selectionDraft?.items.length ? 'batch' : 'single', selectionDraft?.nextNumber ?? 1)
    if (message.type === 'enter-picker') {
      runCommand(() => workspaceBrowserHost.message(browserTabId, { ...message, persistent: true }))
    }
  }

  const runFind = (text: string, findNext: boolean) => {
    const samePage = capturePage()
    if (!active || !samePage()) return
    const request = ++findRequestRef.current
    findNavigationRef.current = text.trim() ? navigationId : null
    // The store retains the last reported counter until the host emits a new one.
    if (!findNext || previousMatch === undefined) {
      setPreviousMatch(text.trim() ? page?.find ?? null : undefined)
    }
    const command = text
      ? workspaceBrowserHost.find(browserTabId, text, { findNext, forward: true })
      : workspaceBrowserHost.stopFind(browserTabId)
    void command.catch((error: unknown) => {
      if (findRequestRef.current === request && samePage()) reportHostError(error)
    })
  }

  const closeFind = () => {
    setFindOpen(false)
    setFindDraft(null)
    runFind('', false)
    if (findBarRef.current?.contains(document.activeElement)) {
      menuTriggerRef.current?.focus({ preventScroll: true })
    }
  }

  const openMenu = async () => {
    if (!canCommand() || !menuAllowedRef.current || menuRequestRef.current) return
    const anchor = menuTriggerRef.current?.getBoundingClientRect()
    if (!anchor) return
    const focused = document.activeElement
    const samePage = capturePage()
    const lifetime = lifetimeRef.current
    const request = {}
    menuRequestRef.current = request
    setMenuError(null)
    setMenuOpen(true)
    const isCurrent = () => menuRequestRef.current === request && lifetimeRef.current === lifetime && canCommand()
    try {
      const action = await workspaceBrowserHost.showMenu(browserTabId, {
        x: anchor.left,
        y: anchor.bottom,
        zoomFactor: zoom,
        hasPage: Boolean(tab.url),
        canOpenExternal: Boolean(page?.url || tab.url),
        labels: {
          find: t('workspace.browser.findInPage'),
          print: t('workspace.browser.print'),
          zoom: t('workspace.browser.zoom'),
          zoomIn: t('workspace.browser.zoomIn'),
          zoomOut: t('workspace.browser.zoomOut'),
          zoomReset: t('workspace.browser.zoomReset'),
          capture: t('workspace.browser.capture'),
          pickElement: t('workspace.browser.pickElement'),
          downloads: t('workspace.browser.downloads'),
          history: t('workspace.browser.history'),
          openExternal: t('workspace.browser.openExternal'),
        },
      })
      // A native popup can finish after a tab switch or unmount. It must never
      // send a late command to the page that has since replaced its owner.
      if (!isCurrent() || !menuAllowedRef.current) return
      const currentPage = useWorkspaceBrowserStore.getState().pageByTabId[browserTabId]
      const currentZoom = currentPage?.zoomFactor ?? zoom
      if (!tab.url && (action === 'find' || action === 'print' || action === 'capture' || action === 'pickElement')) return
      switch (action) {
        case 'find':
          if (!samePage() || (document.activeElement !== focused && document.activeElement !== document.body)) return
          findRequestRef.current++
          setFindOpen(true)
          findInputRef.current?.focus({ preventScroll: true })
          break
        case 'print':
          runCommand(() => workspaceBrowserHost.printToPdf(browserTabId))
          break
        case 'zoomIn':
          applyZoom(currentZoom + ZOOM_STEP)
          break
        case 'zoomOut':
          applyZoom(currentZoom - ZOOM_STEP)
          break
        case 'zoomReset':
          applyZoom(1)
          break
        case 'capture':
          runCommand(() => workspaceBrowserHost.capture(browserTabId, 'full'))
          break
        case 'pickElement':
          pickElement()
          break
        case 'downloads':
          setPanel('downloads')
          break
        case 'history':
          setPanel('history')
          break
        case 'openExternal': {
          const url = currentPage?.url || tab.url
          if (url) await getDesktopHost().shell.open(url)
          break
        }
      }
    } catch (error) {
      // A menu failure does not mean the website failed to load. Keep the guest
      // visible and expose the command error in the app chrome.
      if (isCurrent()) setMenuError(error instanceof Error ? error.message : String(error))
    } finally {
      if (isCurrent()) setMenuOpen(false)
      if (menuRequestRef.current === request) menuRequestRef.current = null
    }
  }

  if (!available) {
    return (
      <div
        data-testid="workspace-browser-unavailable"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-8 text-center"
      >
        <span aria-hidden="true" className="mb-1 flex h-9 w-9 items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-surface-container)] text-[var(--color-text-tertiary)]">
          <Globe size={16} strokeWidth={1.75} />
        </span>
        <p className="text-[13px] font-medium text-[var(--color-text-primary)]">
          {t('workspace.browser.unavailableTitle')}
        </p>
        <p className="max-w-[360px] text-[12px] leading-[1.6] text-[var(--color-text-tertiary)]">
          {t('workspace.browser.unavailableBody')}
        </p>
        {tab.url ? (
          <Button
            variant="secondary"
            size="sm"
            className="mt-1"
            icon={<ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />}
            onClick={() => { void getDesktopHost().shell.open(tab.url!) }}
          >
            {t('workspace.browser.openExternal')}
          </Button>
        ) : null}
      </div>
    )
  }

  return (
    <div ref={browserRootRef} className="relative flex min-h-0 flex-1 flex-col">
      <div
        data-testid="workspace-browser-toolbar"
        className="flex h-10 shrink-0 items-center gap-0.5 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-2"
      >
        <IconButton
          icon={<ArrowLeft size={16} strokeWidth={1.75} />}
          label={t('workspace.browser.back')}
          size="sm"
          tone="muted"
          disabled={!ready || !page?.canGoBack}
          onClick={() => requestNavigation(() => runNavigationCommand(() => workspaceBrowserHost.goBack(browserTabId)))}
        />
        <IconButton
          icon={<ArrowRight size={16} strokeWidth={1.75} />}
          label={t('workspace.browser.forward')}
          size="sm"
          tone="muted"
          disabled={!ready || !page?.canGoForward}
          onClick={() => requestNavigation(() => runNavigationCommand(() => workspaceBrowserHost.goForward(browserTabId)))}
        />
        <IconButton
          icon={loading ? <Spinner size={14} /> : <RefreshCw size={14} strokeWidth={1.75} />}
          label={t(loading ? 'workspace.browser.stop' : 'workspace.browser.reload')}
          size="sm"
          tone="muted"
          aria-busy={loading}
          disabled={!ready}
          onClick={() => {
            if (loading) {
              navigationRequestRef.current += 1
              runCommand(() => workspaceBrowserHost.stop(browserTabId))
            } else requestNavigation(() => runNavigationCommand(() => workspaceBrowserHost.reload(browserTabId)))
          }}
        />
        <WorkspaceBrowserAddressBar
          key={browserTabId}
          ref={addressRef}
          currentAddress={currentAddress}
          active={active}
          disabled={!ready}
          blank={!tab.url}
          visits={visits}
          resolveAddress={(input) => resolveNavigationUrl(input, sessionId)}
          onNavigate={navigate}
          onOpenExternal={(url) => { void getDesktopHost().shell.open(url) }}
        />
        <IconButton
          icon={<MousePointer2 size={16} strokeWidth={1.75} />}
          label={t(annotationActive ? 'workspace.browser.annotationActive' : 'workspace.browser.pickElement')}
          pressed={annotationActive}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && annotationActive) {
              event.preventDefault()
              event.stopPropagation()
              runCommand(() => workspaceBrowserHost.message(browserTabId, { v: 1, type: 'exit-picker' }))
            }
          }}
          size="sm"
          tone="muted"
          disabled={!ready || !tab.url || !!tab.loadError}
          data-testid="workspace-browser-annotate"
          onClick={pickElement}
        />
        <IconButton
          ref={menuTriggerRef}
          icon={<Ellipsis size={16} strokeWidth={1.75} />}
          label={t('workspace.browser.menu')}
          size="sm"
          tone="muted"
          pressed={menuOpen}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={!ready}
          data-testid="workspace-browser-menu-trigger"
          onClick={() => { void openMenu() }}
        />
      </div>

      {menuError ? (
        <div role="alert" className="shrink-0 px-3 py-1.5 text-[12px] text-[var(--color-error)]">
          {menuError}
        </div>
      ) : null}
      {findOpen ? (
        <div
          ref={findBarRef}
          data-testid="workspace-browser-find"
          className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] px-2"
        >
          <SearchField
            ref={findInputRef}
            autoFocus
            size="sm"
            containerClassName="flex-1"
            value={findDraft ?? findText}
            label={t('workspace.browser.findInPage')}
            clearable={false}
            clearLabel={t('common.clearSearch')}
            placeholder={t('workspace.browser.findPlaceholder')}
            onCompositionStart={event => setFindDraft(event.currentTarget.value)}
            onCompositionEnd={event => {
              if (findDraft === null) return
              const input = event.currentTarget
              const value = input.value
              setFindDraft(null)
              setFindText(value)
              if (value === findText) return
              // The final change can follow compositionend. Let it supersede
              // this fallback, including when it supplies a different value.
              const request = ++findRequestRef.current
              queueMicrotask(() => {
                if (request !== findRequestRef.current || input !== document.activeElement || input.dataset.imeComposing) return
                runFind(value, false)
              })
            }}
            onBlur={() => {
              if (findDraft !== null) setFindDraft(null)
            }}
            onChange={value => {
              if (findInputRef.current?.dataset.imeComposing) {
                setFindDraft(value)
                return
              }
              setFindText(value)
              runFind(value, false)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                runFind(findText, true)
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                closeFind()
              }
            }}
          />
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]">
            {match
              ? t('workspace.browser.findMatches', {
                  index: match.active,
                  total: match.total,
                })
              : ''}
          </span>
          <IconButton
            icon={<X size={14} strokeWidth={1.75} />}
            label={t('workspace.browser.findClose')}
            size="xs"
            tone="muted"
            onClick={closeFind}
          />
        </div>
      ) : null}

      <div className="relative min-h-0 flex-1 overflow-hidden" data-testid="workspace-browser-stage">
        <div ref={stageRef} data-testid="workspace-browser-placeholder" className="absolute inset-0" />
        {!tab.url && !tab.loadError ? (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-8 text-center">
            <span aria-hidden="true" className="mb-1 flex h-10 w-10 items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-surface-container)] text-[var(--color-text-tertiary)]">
              <Globe size={20} strokeWidth={1.75} />
            </span>
            <p className="text-[15px] font-medium text-[var(--color-text-primary)]">
              {t('workspace.browser.emptyTitle')}
            </p>
            <p className="max-w-[360px] text-[13px] text-[var(--color-text-tertiary)]">
              {t('workspace.browser.emptyBody')}
            </p>
          </div>
        ) : null}
        {tab.loadError ? (
          <div
            role="alert"
            data-testid="workspace-browser-error"
            className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[var(--color-surface)] px-8 text-center"
          >
            <span aria-hidden="true" className="mb-1 flex h-9 w-9 items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-error-container)] text-[var(--color-on-error-container)]">
              <Globe size={16} strokeWidth={1.75} />
            </span>
            <p className="text-[13px] font-medium text-[var(--color-text-primary)]">
              {t('workspace.browser.loadFailed', { url: tab.url ?? '' })}
            </p>
            <p className="max-w-[420px] break-words font-mono text-[12px] text-[var(--color-text-tertiary)]">
              {tab.loadError}
            </p>
            <Button
              variant="secondary"
              size="sm"
              className="mt-1"
              icon={<RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />}
              onClick={() => {
                useWorkspaceStore.getState().updateBrowserTab(sessionId, browserTabId, { loadError: null })
                if (ready) runNavigationCommand(() => workspaceBrowserHost.reload(browserTabId, { ignoreCache: true }))
                else setCreateAttempt((attempt) => attempt + 1)
              }}
            >
              {t('workspace.browser.retry')}
            </Button>
          </div>
        ) : null}
      </div>

      <WorkspaceBrowserSelectionBar sessionId={sessionId} browserTabId={browserTabId} runOnPage={runSelectionCommand} />
      <ConfirmDialog
        open={hasPendingNavigation}
        loading={pendingNavigation?.busy}
        onClose={() => updatePending(null)}
        onConfirm={confirmNavigation}
        title={t('browser.selection.navigationTitle')}
        body={t('browser.selection.navigationBody', { count: pendingNavigation?.draft.items.length ?? 0 })}
        confirmLabel={t('browser.selection.navigationContinue')}
        cancelLabel={t('browser.selection.cancel')}
      />
      {panel !== null ? (
        <div
          ref={panelRef}
          data-testid={`workspace-browser-panel-${panel}`}
          className="absolute inset-x-0 bottom-0 top-10 z-[var(--z-raised)] flex flex-col border-t border-[var(--color-border)] bg-[var(--color-surface)]"
        >
          <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--color-border)] pl-3 pr-2">
            <span className="text-[13px] font-semibold text-[var(--color-text-primary)]">
              {t(panel === 'downloads' ? 'workspace.browser.downloads' : 'workspace.browser.history')}
            </span>
            <IconButton
              icon={<X size={14} strokeWidth={1.75} />}
              label={t('workspace.browser.closeOverlay')}
              size="xs"
              tone="muted"
              onClick={() => setPanel(null)}
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {panel === 'downloads' ? (
              downloads.length === 0 ? (
                <p className="px-2 py-3 text-[12px] text-[var(--color-text-tertiary)]">
                  {t('workspace.browser.downloadsEmpty')}
                </p>
              ) : (
                <ul className="space-y-0.5">
                  {downloads.map((item) => (
                    <li
                      key={item.id}
                      className="flex min-h-[30px] items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1"
                    >
                      <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--color-text-primary)]">
                        {item.filename}
                      </span>
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]">
                        {item.state === 'progressing' && item.totalBytes > 0
                          ? `${Math.round((item.receivedBytes / item.totalBytes) * 100)}%`
                          : formatBytes(item.receivedBytes)}
                      </span>
                      {item.state === 'completed' && item.savePath ? (
                        <IconButton
                          icon={<ExternalLink size={14} strokeWidth={1.75} />}
                          label={t('workspace.browser.revealDownload')}
                          size="xs"
                          tone="muted"
                          onClick={() => { void getDesktopHost().shell.openPath(item.savePath!) }}
                        />
                      ) : null}
                    </li>
                  ))}
                </ul>
              )
            ) : (history ?? []).length === 0 ? (
              <p className="px-2 py-3 text-[12px] text-[var(--color-text-tertiary)]">
                {t('workspace.browser.historyEmpty')}
              </p>
            ) : (
              <ul className="space-y-0.5">
                {[...(history ?? [])].reverse().map((visit) => (
                  <li key={`${visit.url}-${visit.visitedAt}`}>
                    <button
                      type="button"
                      onClick={() => {
                        setPanel(null)
                        navigate(visit.url)
                      }}
                      className="flex w-full flex-col items-start gap-0.5 rounded-[var(--radius-sm)] px-2 py-1.5 text-left transition-colors hover:bg-[var(--color-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
                    >
                      <span className="w-full truncate text-[13px] text-[var(--color-text-primary)]">
                        {visit.title || visit.url}
                      </span>
                      <span className="w-full truncate font-mono text-[11px] text-[var(--color-text-tertiary)]">
                        {visit.url}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}
