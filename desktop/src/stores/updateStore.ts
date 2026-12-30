import { gt, valid } from 'semver'
import { create } from 'zustand'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { getDesktopHost } from '../lib/desktopHost'
import type { DesktopHost, DesktopUpdate } from '../lib/desktopHost'
import type { UpdateProxySettings } from '../types/settings'
import { useSettingsStore } from './settingsStore'

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'restarting'
  | 'waiting-for-mac'
  | 'error'

type CheckOptions = {
  silent?: boolean
  autoDownload?: boolean
  background?: boolean
}

const DISMISSED_UPDATE_VERSION_KEY = 'agentmates-dismissed-update-version'
const RELAUNCH_WATCHDOG_MS = 15_000
const UPDATE_CHECK_INTERVAL_MS = 8 * 60 * 60 * 1_000
const UPDATE_CHECK_MIN_INTERVAL_MS = 5 * 60 * 1_000
const ONLINE_RECOVERY_HANDLER_KEY = '__echoflowUpdateNetworkRecoveryHandler__'

type UpdateStore = {
  status: UpdateStatus
  availableVersion: string | null
  availableSelectionId?: string
  releaseNotes: string | null
  progressPercent: number
  downloadedBytes: number
  totalBytes: number | null
  error: string | null
  checkedAt: number | null
  shouldPrompt: boolean
  initialize: () => Promise<void>
  checkForUpdates: (options?: CheckOptions) => Promise<DesktopUpdate | null>
  downloadUpdate: (options?: { automatic?: boolean }) => Promise<void>
  installUpdate: () => Promise<void>
  dismissPrompt: () => void
}

let pendingUpdate: DesktopUpdate | null = null
let pendingUpdateProxyKey: string | null = null
let pendingUpdateDownloaded = false
let downloadPromise: Promise<void> | null = null
let latestCheck = 0
let startupCheckPromise: Promise<void> | null = null
let relaunchWatchdog: ReturnType<typeof setTimeout> | null = null
let periodicCheckTimer: ReturnType<typeof setInterval> | null = null
let networkRecoveryListener: (() => void) | null = null

function clearRelaunchWatchdog() {
  if (!relaunchWatchdog) return
  clearTimeout(relaunchWatchdog)
  relaunchWatchdog = null
}

function macDownloadPending(error: unknown) {
  return getErrorMessage(error).includes('[UPDATE_MAC_PENDING]')
}

function showPendingMacDownload() {
  // Closing the wrapper would issue another cancel IPC. The native request
  // stays with the main process until a later check can offer it again.
  replacePendingUpdate(null, null)
  useUpdateStore.setState({ ...initialUpdateState, status: 'waiting-for-mac', checkedAt: Date.now() })
}

async function recoverForRetry(host: DesktopHost, update: DesktopUpdate) {
  let waitingForMac = false
  try {
    if (await host.updates.cancelInstall(update.selectionId) === false) return false
  } catch (error) {
    waitingForMac = macDownloadPending(error)
    // A lost cancellation reply after relaunch leaves native acceptance unknown.
    if (!waitingForMac && useUpdateStore.getState().status === 'restarting') return false
  }
  if (pendingUpdate !== update || !isInstalling(useUpdateStore.getState().status)) return false
  void host.runtime.getServerUrl().catch(() => undefined)
  if (waitingForMac) showPendingMacDownload()
  return !waitingForMac
}

function scheduleRelaunchWatchdog(host: DesktopHost, update: DesktopUpdate) {
  clearRelaunchWatchdog()
  relaunchWatchdog = setTimeout(async () => {
    relaunchWatchdog = null
    if (pendingUpdate !== update || useUpdateStore.getState().status !== 'restarting') return

    if (!await recoverForRetry(host, update)) return
    useUpdateStore.setState((state) => ({
      ...state,
      status: 'downloaded',
      error: 'Restart did not start automatically. Try installing the update again.',
      shouldPrompt: true,
      progressPercent: 100,
    }))
  }, RELAUNCH_WATCHDOG_MS)
  return relaunchWatchdog
}

function readDismissedUpdateVersion(): string | null {
  if (typeof window === 'undefined') return null

  try {
    return window.localStorage.getItem(DISMISSED_UPDATE_VERSION_KEY)
  } catch {
    return null
  }
}

function writeDismissedUpdateVersion(version: string | null) {
  if (typeof window === 'undefined') return

  try {
    if (version) {
      window.localStorage.setItem(DISMISSED_UPDATE_VERSION_KEY, version)
    } else {
      window.localStorage.removeItem(DISMISSED_UPDATE_VERSION_KEY)
    }
  } catch {
    // Ignore storage write failures.
  }
}

function getUpdateProxyUrl(settings: UpdateProxySettings = useSettingsStore.getState().updateProxy) {
  if (settings.mode !== 'manual') return null
  const proxy = settings.url.trim()
  return proxy || null
}

function getUpdateProxyKey(settings: UpdateProxySettings = useSettingsStore.getState().updateProxy) {
  const proxy = getUpdateProxyUrl(settings)
  return proxy ? `manual:${proxy}` : 'system'
}

function getUpdateCheckOptions() {
  const proxy = getUpdateProxyUrl()
  return proxy ? { proxy } : undefined
}

function getUpdateHost(): DesktopHost | null {
  const host = getDesktopHost()
  return host.capabilities.updates ? host : null
}

function hasAcceptedUpdate(status: UpdateStatus) {
  return status === 'downloading' || status === 'downloaded' || status === 'installing' || status === 'restarting'
}

function isInstalling(status: UpdateStatus) {
  return status === 'installing' || status === 'restarting'
}

function replacePendingUpdate(next: DesktopUpdate | null, proxyKey: string | null) {
  const previous = pendingUpdate
  pendingUpdate = next
  pendingUpdateProxyKey = next ? proxyKey : null
  pendingUpdateDownloaded = false
  return previous
}

async function setPendingUpdate(next: DesktopUpdate | null, proxyKey: string | null) {
  const previous = replacePendingUpdate(next, proxyKey)
  if (previous && !next) {
    try {
      await previous.close()
    } catch {
      // Ignore stale resource cleanup failures.
    }
  }
}

async function discardDownloadAfterProxyChange() {
  const checkId = latestCheck
  await setPendingUpdate(null, null)
  if (checkId !== latestCheck || pendingUpdate) return
  useUpdateStore.setState({
    status: 'available', progressPercent: 0, downloadedBytes: 0, totalBytes: null, shouldPrompt: false,
  })
}

async function refreshUpdateForAction(store: UpdateStore, automatic = false) {
  const owner = connectionSignal()
  const { availableVersion, availableSelectionId } = store
  if (pendingUpdate) await setPendingUpdate(null, null)
  if (owner.aborted) return null
  const update = await store.checkForUpdates({ autoDownload: false, silent: automatic })
  if (owner.aborted || update !== pendingUpdate || pendingUpdateProxyKey !== getUpdateProxyKey()) return null
  // A different release needs a new user action on its own version and notes.
  if (availableVersion && (update?.version !== availableVersion || update.selectionId !== availableSelectionId)) return null
  return update
}

function shouldPromptForVersion(version: string | null) {
  return useSettingsStore.getState().autoUpdateEnabled && !!version && readDismissedUpdateVersion() !== version
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function canRunBackgroundCheck(checkedAt: number | null): boolean {
  if (checkedAt === null) return true
  return Date.now() - checkedAt >= UPDATE_CHECK_MIN_INTERVAL_MS
}

function waitForStartup(owner: AbortSignal) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(finish, 5000)
    function finish() {
      clearTimeout(timer)
      owner.removeEventListener('abort', finish)
      resolve()
    }
    owner.addEventListener('abort', finish, { once: true })
  })
}

function installAutomaticCheckScheduling(runCheck: () => void) {
  if (!periodicCheckTimer) {
    periodicCheckTimer = setInterval(() => {
      if (!useSettingsStore.getState().autoUpdateEnabled) return
      runCheck()
    }, UPDATE_CHECK_INTERVAL_MS)
    // Do not keep the Node process alive on the eight-hour handle.
    ;(periodicCheckTimer as unknown as { unref?: () => void }).unref?.()
  }
  if (networkRecoveryListener || typeof window === 'undefined') return
  const listener = () => {
    if (!useSettingsStore.getState().autoUpdateEnabled) return
    runCheck()
  }
  networkRecoveryListener = listener
  // Re-importing this module (fresh store in tests) must not leave stale
  // online handlers behind: replace any previously registered one first.
  const target = window as unknown as Window & Record<string, unknown>
  const previous = target[ONLINE_RECOVERY_HANDLER_KEY] as (() => void) | undefined
  if (previous) window.removeEventListener('online', previous)
  target[ONLINE_RECOVERY_HANDLER_KEY] = listener
  window.addEventListener('online', listener)
}

function parseAppVersion(version: string | null | undefined) {
  return version ? valid(version.trim().replace(/^V/, 'v')) : null
}

function isUpdateNewerThanCurrent(updateVersion: string, currentVersion: string | null) {
  const offered = parseAppVersion(updateVersion)
  const installed = parseAppVersion(currentVersion)
  // Defer to the host when either version cannot be compared.
  return offered === null || installed === null || gt(offered, installed)
}

async function getCurrentAppVersion(host: DesktopHost) {
  try {
    return await host.app.getVersion()
  } catch {
    return null
  }
}

async function closeIgnoredUpdate(update: DesktopUpdate) {
  try {
    await update.close()
  } catch {
    // Best effort: a stale same-version update should not keep the prompt alive.
  }
}

const initialUpdateState = {
  status: 'idle',
  availableVersion: null,
  availableSelectionId: undefined,
  releaseNotes: null,
  progressPercent: 0,
  downloadedBytes: 0,
  totalBytes: null,
  error: null,
  checkedAt: null,
  shouldPrompt: false,
} as const

export const useUpdateStore = create<UpdateStore>((set, get) => ({
  ...initialUpdateState,

  initialize: async () => {
    if (!getUpdateHost()) return
    const owner = connectionSignal()
    installAutomaticCheckScheduling(() => {
      if (!owner.aborted) void get().checkForUpdates({ silent: true, background: true })
    })
    if (!useSettingsStore.getState().autoUpdateEnabled) return
    if (!startupCheckPromise) {
      startupCheckPromise = waitForStartup(owner).then(async () => {
        const { status } = get()
        if (owner.aborted || status === 'checking') return
        if (hasAcceptedUpdate(status)) {
          if (status !== 'downloaded' || useSettingsStore.getState().updateProxyPending) return
          if (pendingUpdateProxyKey === getUpdateProxyKey()) {
            set({ shouldPrompt: shouldPromptForVersion(get().availableVersion) })
            return
          }
        }
        await get().checkForUpdates({ silent: true })
      }).finally(() => {
        if (!owner.aborted) startupCheckPromise = null
      })
    }

    await startupCheckPromise
  },

  checkForUpdates: async ({ silent = false, autoDownload = true, background = false } = {}) => {
    const host = getUpdateHost()
    if (!host) return null
    const status = get().status
    if (isInstalling(status)) return pendingUpdate
    const owner = connectionSignal()
    const enabled = useSettingsStore.getState().autoUpdateEnabled
    if ((silent || background) && !enabled) return null
    // A new proxy applies to the next transfer. The accepted download still
    // owns the shared native selection and its progress while settings change.
    if (status === 'checking' || status === 'downloading') return pendingUpdate
    if (background && (status === 'downloaded' || !canRunBackgroundCheck(get().checkedAt))) return pendingUpdate

    const updateProxyKey = getUpdateProxyKey()
    const checkId = ++latestCheck
    const ownsCheck = () => checkId === latestCheck && get().status === 'checking'
    clearRelaunchWatchdog()

    set((state) => ({
      ...state,
      status: 'checking',
      error: null,
    }))

    try {
      if (owner.aborted) return null
      let update = await host.updates.check(getUpdateCheckOptions())
      // Closing a late wrapper would send a cancellation to the same updater.
      if (owner.aborted) return null
      if (!ownsCheck()) return pendingUpdate
      const currentVersion = update ? await getCurrentAppVersion(host) : null
      if (owner.aborted) return null
      if (!ownsCheck()) return pendingUpdate
      if (update && !isUpdateNewerThanCurrent(update.version, currentVersion)) {
        await closeIgnoredUpdate(update)
        if (owner.aborted) return null
        if (!ownsCheck()) return pendingUpdate
        update = null
      }

      await setPendingUpdate(update, updateProxyKey)
      if (owner.aborted) return null
      if (!ownsCheck()) return pendingUpdate

      const checkedAt = Date.now()

      if (!update) {
        writeDismissedUpdateVersion(null)
        set((state) => ({
          ...state,
          status: 'up-to-date',
          availableVersion: null,
          availableSelectionId: undefined,
          releaseNotes: null,
          progressPercent: 0,
          downloadedBytes: 0,
          totalBytes: null,
          checkedAt,
          error: null,
          shouldPrompt: false,
        }))
        return null
      }

      const dismissedVersion = readDismissedUpdateVersion()
      const shouldOffer = dismissedVersion !== update.version

      set((state) => ({
        ...state,
        status: 'available',
        availableVersion: update.version,
        availableSelectionId: update.selectionId,
        releaseNotes: update.body ?? null,
        progressPercent: 0,
        downloadedBytes: 0,
        totalBytes: null,
        checkedAt,
        error: null,
        shouldPrompt: false,
      }))

      if (!owner.aborted && autoDownload && enabled && (shouldOffer || !silent)) {
        void get().downloadUpdate({ automatic: true }).catch(() => {
          // The store records the failure and keeps the manual install path retryable.
        })
      }
      return update
    } catch (error) {
      if (owner.aborted) return null
      if (!ownsCheck()) return pendingUpdate
      if (macDownloadPending(error)) {
        showPendingMacDownload()
        return null
      }
      // Electron clears its selection before checking, including on failure.
      await setPendingUpdate(null, null)
      if (owner.aborted) return null
      if (!ownsCheck()) return pendingUpdate
      set({ shouldPrompt: false, progressPercent: 0, downloadedBytes: 0, totalBytes: null })
      if (!silent) {
        set((state) => ({
          ...state,
          status: 'error',
          error: getErrorMessage(error),
          checkedAt: Date.now(),
        }))
      } else {
        set((state) => ({
          ...state,
          status: state.availableVersion ? 'available' : 'idle',
          checkedAt: Date.now(),
        }))
      }
      return null
    }
  },

  downloadUpdate: async ({ automatic = false } = {}) => {
    if (!getUpdateHost() || isInstalling(get().status) || (automatic && !useSettingsStore.getState().autoUpdateEnabled)) return
    if (downloadPromise) return downloadPromise
    const owner = connectionSignal()
    clearRelaunchWatchdog()

    let update = pendingUpdate
    if (!update || pendingUpdateProxyKey !== getUpdateProxyKey()) {
      update = await refreshUpdateForAction(get(), automatic)
      if (!update || owner.aborted || isInstalling(get().status) || (automatic && !useSettingsStore.getState().autoUpdateEnabled)) return
      if (downloadPromise) return downloadPromise
    }

    if (pendingUpdateDownloaded) {
      set((state) => ({
        ...state,
        status: 'downloaded',
        progressPercent: 100,
        shouldPrompt: shouldPromptForVersion(state.availableVersion),
      }))
      return
    }

    set((state) => ({
      ...state,
      status: 'downloading',
      error: null,
      shouldPrompt: false,
      progressPercent: 0,
      downloadedBytes: 0,
      totalBytes: null,
    }))

    const downloadingUpdate = update
    const downloadingProxyKey = pendingUpdateProxyKey
    const activeDownload = (async () => {
      let totalBytes: number | null = null
      let downloadedBytes = 0

      await downloadingUpdate.download((event) => {
        if (event.event === 'Started') {
          totalBytes = event.data.contentLength ?? null
          downloadedBytes = 0
          set((state) => ({
            ...state,
            totalBytes,
            downloadedBytes: 0,
            progressPercent: 0,
          }))
        } else if (event.event === 'Progress') {
          downloadedBytes += event.data.chunkLength
          const progressPercent =
            totalBytes && totalBytes > 0
              ? Math.min(Math.round((downloadedBytes / totalBytes) * 100), 100)
              : 0

          set((state) => ({
            ...state,
            downloadedBytes,
            totalBytes,
            progressPercent,
          }))
        } else if (event.event === 'Finished') {
          set((state) => ({
            ...state,
            progressPercent: 100,
          }))
        }
      })

      if (pendingUpdate !== downloadingUpdate) return
      // The system proxy shown while a new host loads is only a placeholder.
      if (!useSettingsStore.getState().updateProxyPending && getUpdateProxyKey() !== downloadingProxyKey) {
        return discardDownloadAfterProxyChange()
      }

      pendingUpdateDownloaded = true
      set((state) => ({
        ...state,
        status: 'downloaded',
        error: null,
        shouldPrompt: shouldPromptForVersion(state.availableVersion),
        progressPercent: 100,
      }))
    })()
    downloadPromise = activeDownload

    try {
      await downloadPromise
    } catch (error) {
      // A newer download may already own the UI; never overwrite it with this failure.
      if (pendingUpdate === downloadingUpdate && downloadPromise === activeDownload) {
        set((state) => ({
          ...state,
          status: 'available',
          error: getErrorMessage(error),
          shouldPrompt: false,
        }))
      }
      throw error
    } finally {
      if (downloadPromise === activeDownload) {
        downloadPromise = null
      }
    }
  },

  installUpdate: async () => {
    const host = getUpdateHost()
    if (!host || isInstalling(get().status) || get().status === 'checking') return
    if (downloadPromise && pendingUpdateProxyKey !== getUpdateProxyKey()) return

    let update = pendingUpdate
    if (!update || pendingUpdateProxyKey !== getUpdateProxyKey()) {
      update = await refreshUpdateForAction(get())
      if (!update) return
    }

    let prepareInstallAttempted = false
    let watchdog: ReturnType<typeof setTimeout> | null = null
    try {
      writeDismissedUpdateVersion(null)
      if (!pendingUpdateDownloaded) {
        await get().downloadUpdate()
      }
      if (!pendingUpdateDownloaded || update !== pendingUpdate || get().status !== 'downloaded') return
      if (!useSettingsStore.getState().updateProxyPending && pendingUpdateProxyKey !== getUpdateProxyKey()) {
        return discardDownloadAfterProxyChange()
      }

      set((state) => ({
        ...state,
        status: 'installing',
        error: null,
        shouldPrompt: false,
        progressPercent: 100,
      }))

      prepareInstallAttempted = true
      await host.updates.prepareInstall(update.selectionId)
      await update.install()

      set((state) => ({
        ...state,
        status: 'restarting',
        progressPercent: 100,
      }))

      watchdog = scheduleRelaunchWatchdog(host, update)
      await host.updates.relaunch(update.selectionId)
    } catch (error) {
      // A timeout owns recovery once it fires, including any later manual retry.
      if (watchdog && watchdog !== relaunchWatchdog) return
      clearRelaunchWatchdog()
      if (!watchdog && macDownloadPending(error)) {
        // The prepare IPC refused before stopping services or acquiring consent.
        showPendingMacDownload()
        return
      }
      if (prepareInstallAttempted && !await recoverForRetry(host, update)) return
      const message = getErrorMessage(error)
      // Electron can prepend its remote method name to the install error.
      const cacheError = message.match(/\[UPDATE_CACHE_INVALID\] (.*)/s)?.[1]
      if (message.includes('[UPDATE_SELECTION_CHANGED]')) {
        await setPendingUpdate(null, null)
        set({ status: 'available', progressPercent: 0, downloadedBytes: 0, totalBytes: null, error: message, shouldPrompt: false })
        return
      }
      if (cacheError !== undefined && pendingUpdate === update && isInstalling(get().status)) {
        pendingUpdateDownloaded = false
        set({
          status: 'available',
          progressPercent: 0,
          downloadedBytes: 0,
          totalBytes: null,
          error: cacheError,
          shouldPrompt: false,
        })
        return
      }
      set({
        status: pendingUpdateDownloaded ? 'downloaded' : 'available',
        error: message,
        shouldPrompt: true,
      })
    }
  },

  dismissPrompt: () => {
    writeDismissedUpdateVersion(get().availableVersion)
    set((state) => ({
      ...state,
      shouldPrompt: false,
    }))
  },
}))

subscribeConnection(() => {
  startupCheckPromise = null
  if (periodicCheckTimer) clearInterval(periodicCheckTimer)
  periodicCheckTimer = null
  if (networkRecoveryListener) window.removeEventListener('online', networkRecoveryListener)
  networkRecoveryListener = null

  // Only metadata checks belong to the old connection. An accepted transfer
  // or install belongs to the desktop host and must keep its wrapper.
  const { status } = useUpdateStore.getState()
  if (status === 'downloaded') useUpdateStore.setState({ shouldPrompt: false })
  if (hasAcceptedUpdate(status)) return
  void setPendingUpdate(null, null)
  useUpdateStore.setState(initialUpdateState)
})
