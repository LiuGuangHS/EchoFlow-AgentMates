import { PRODUCT_NAME } from '../lib/productIdentity.generated'
import { getPhoneWorkspace } from '../lib/phoneWorkspace'
import { create } from 'zustand'
import { ApiError } from '../api/client'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { settingsApi } from '../api/settings'
import { modelsApi } from '../api/models'
import { h5AccessApi } from '../api/h5Access'
import { tracesApi } from '../api/traces'
import { DEFAULT_TERMINAL_FONT_SIZE, normalizeTerminalFontSize } from '../lib/terminalTheme'
import {
  isAutoCompactPercent,
  isMaxConcurrentSubagents,
  type AppMode,
  type AppModeConfig,
  type ChatSendBehavior,
  type DesktopTerminalSettings,
  type DesktopTerminalStartupShell,
  type H5AccessDiagnostics,
  type H5AccessSettings,
  type NetworkSettings,
  type OutputLimitRetry,
  type OutputStyleOption,
  type OutputStylesResponse,
  type PermissionMode,
  type EffortLevel,
  type ModelInfo,
  type ThemeMode,
  type UpdateProxyMode,
  type UpdateProxySettings,
  type UserSettings,
  type WebSearchSettings,
} from '../types/settings'
import type { TraceCaptureSettings } from '../types/trace'
import { getDesktopHost } from '../lib/desktopHost'
import { readDesktopPreference } from '../lib/legacyPreferenceMigration'
import { t, type Locale } from '../i18n'
import {
  APP_ZOOM_CONTROL_STEP,
  DEFAULT_APP_ZOOM,
  MAX_APP_ZOOM,
  MIN_APP_ZOOM,
  applyAppZoomLevel,
  normalizeAppZoomLevel,
  readStoredAppZoomLevel,
} from '../lib/appZoom'
import { useUIStore } from './uiStore'
import { normalizeLocalRedactionSettings, type LocalRedactionSettings } from '../../../src/shared/localRedactionSettings'
import {
  DEFAULT_AUTO_QUESTION_SETTINGS,
  normalizeAutoQuestionSettings,
  type AutoQuestionSettings,
} from '../../../src/shared/autoQuestionSettings'
import {
  applyDocumentLocale,
  getInitialLocale,
  LOCALE_STORAGE_KEY,
  subscribeLocaleChanges,
} from '../i18n/locale'

export const UI_ZOOM_MIN = MIN_APP_ZOOM
export const UI_ZOOM_MAX = MAX_APP_ZOOM
export const UI_ZOOM_STEP = APP_ZOOM_CONTROL_STEP
export const UI_ZOOM_DEFAULT = DEFAULT_APP_ZOOM

/** Mirrors DEFAULT_SESSION_RETENTION_DAYS in src/utils/cleanup.ts. */
export const DEFAULT_CLEANUP_PERIOD_DAYS = 365
/** Mirrors MAX_SESSION_RETENTION_DAYS in src/server/api/settings.ts. */
export const MAX_CLEANUP_PERIOD_DAYS = 3650

type SettingsStore = {
  permissionMode: PermissionMode
  currentModel: ModelInfo | null
  effortLevel: EffortLevel
  thinkingEnabled: boolean
  workflowKeywordTriggerEnabled: boolean
  nextPromptSuggestionsEnabled: boolean
  leanModeEnabled: boolean
  agentTeamsEnabled: boolean
  autoCompactPercent: number | null
  outputLimitRetry: OutputLimitRetry
  maxConcurrentSubagents: number | null
  autoDreamEnabled: boolean
  autoQuestion: AutoQuestionSettings
  localRedaction: LocalRedactionSettings
  autoModeOptInAccepted: boolean
  availableModels: ModelInfo[]
  activeProviderName: string | null
  locale: Locale
  // No `theme` here on purpose: uiStore owns it. A copy in this store went
  // stale the moment the OS flipped the appearance without going through
  // setTheme, and the Settings picker highlighted a theme that was no longer
  // on screen. Read `useUIStore(s => s.theme)` instead.
  chatSendBehavior: ChatSendBehavior
  outputStyle: string
  outputStyles: OutputStyleOption[]
  outputStyleScope: OutputStylesResponse['scope']
  outputStyleWorkDir: string | null
  outputStylesLoading: boolean
  outputStyleError: string | null
  skipWebFetchPreflight: boolean
  desktopNotificationsEnabled: boolean
  desktopNotificationsSaveStatus: 'idle' | 'saving' | 'failed'
  desktopTerminal: DesktopTerminalSettings
  webSearch: WebSearchSettings
  updateProxy: UpdateProxySettings
  updateProxyPending: boolean
  autoUpdateEnabled: boolean
  network: NetworkSettings
  networkPending: boolean
  /** null = never configured; the UI falls back to DEFAULT_CLEANUP_PERIOD_DAYS. */
  cleanupPeriodDays: number | null
  traceCapture: TraceCaptureSettings
  h5Access: H5AccessSettings
  h5AccessDiagnostics: H5AccessDiagnostics | null
  h5AccessError: string | null
  responseLanguage: string
  uiZoom: number
  isLoading: boolean
  error: string | null
  proxyManagedSettingsWarning: boolean

  appMode: AppModeConfig
  appModeRequiresRestart: boolean

  fetchAll: () => Promise<void>
  fetchH5Access: () => Promise<void>
  setPermissionMode: (mode: PermissionMode) => Promise<void>
  setModel: (modelId: string) => Promise<void>
  setEffort: (level: EffortLevel) => Promise<void>
  setThinkingEnabled: (enabled: boolean) => Promise<void>
  setWorkflowKeywordTriggerEnabled: (enabled: boolean) => Promise<void>
  setNextPromptSuggestionsEnabled: (enabled: boolean) => Promise<void>
  setLeanModeEnabled: (enabled: boolean) => Promise<void>
  setAgentTeamsEnabled: (enabled: boolean) => Promise<void>
  setAutoCompactPercent: (value: number | null) => Promise<void>
  setOutputLimitRetry: (value: OutputLimitRetry) => Promise<void>
  setMaxConcurrentSubagents: (value: number | null) => Promise<void>
  setAutoDreamEnabled: (enabled: boolean) => Promise<void>
  setAutoQuestion: (settings: AutoQuestionSettings) => Promise<void>
  setLocalRedaction: (settings: LocalRedactionSettings) => Promise<void>
  acceptAutoModeOptIn: () => Promise<void>
  setLocale: (locale: Locale) => void
  setTheme: (theme: ThemeMode, followSystem?: boolean) => Promise<void>
  setChatSendBehavior: (behavior: ChatSendBehavior) => Promise<void>
  fetchOutputStyles: (workDir?: string | null) => Promise<void>
  setOutputStyle: (outputStyle: string, workDir?: string | null) => Promise<void>
  setSkipWebFetchPreflight: (enabled: boolean) => Promise<void>
  setDesktopNotificationsEnabled: (enabled: boolean) => Promise<void>
  setDesktopTerminal: (settings: Partial<DesktopTerminalSettings>) => Promise<void>
  setWebSearch: (settings: WebSearchSettings) => Promise<void>
  setUpdateProxy: (settings: UpdateProxySettings) => Promise<void>
  setAutoUpdateEnabled: (enabled: boolean) => Promise<void>
  setNetwork: (settings: NetworkSettings) => Promise<void>
  setCleanupPeriodDays: (days: number) => Promise<void>
  setTraceCaptureEnabled: (enabled: boolean) => Promise<void>
  enableH5Access: () => Promise<string>
  disableH5Access: () => Promise<void>
  regenerateH5AccessToken: () => Promise<string>
  updateH5AccessSettings: (input: {
    allowedOrigins?: string[]
    publicBaseUrl?: string | null
    fixedPort?: number | null
    disconnectGraceSeconds?: number | null
  }) => Promise<void>
  setResponseLanguage: (language: string) => Promise<void>
  fetchAppMode: () => Promise<void>
  setAppMode: (mode: AppMode, portableDir?: string | null) => Promise<void>
  setUiZoom: (zoom: number) => void
}

type NetworkSettingsInput = Partial<Omit<NetworkSettings, 'proxy'>> & {
  proxy?: Partial<NetworkSettings['proxy']>
}

const DEFAULT_H5_ACCESS_SETTINGS: H5AccessSettings = {
  enabled: false,
  token: null,
  tokenPreview: null,
  allowedOrigins: [],
  publicBaseUrl: null,
  fixedPort: null,
  disconnectGraceSeconds: null,
}

const DEFAULT_DESKTOP_TERMINAL_SETTINGS: DesktopTerminalSettings = {
  startupShell: 'system',
  customShellPath: '',
  fontFamily: '',
  fontSize: DEFAULT_TERMINAL_FONT_SIZE,
}

const DEFAULT_UPDATE_PROXY_SETTINGS: UpdateProxySettings = {
  mode: 'system',
  url: '',
}

// Keep milliseconds within the signed 32-bit timer limit, matching the server.
export const NETWORK_TIMEOUT_MAX_SECONDS = Math.floor(2_147_483_647 / 1000)

const DEFAULT_NETWORK_SETTINGS: NetworkSettings = {
  aiRequestTimeoutMs: 1_800_000,
  proxy: {
    mode: 'system',
    url: '',
  },
}

const DEFAULT_OUTPUT_STYLE = 'default'
const DEFAULT_OUTPUT_STYLE_OPTIONS: OutputStyleOption[] = [
  {
    value: DEFAULT_OUTPUT_STYLE,
    label: 'Default',
    description: `${PRODUCT_NAME} completes coding tasks efficiently and provides concise responses`,
    source: 'built-in',
  },
]

// The phone can change only built-in styles at user scope. GeneralSettings
// supplies their translated labels and descriptions, as it does on desktop.
export const PHONE_OUTPUT_STYLE_OPTIONS: OutputStyleOption[] = [
  DEFAULT_OUTPUT_STYLE, 'Explanatory', 'Learning',
].map(value => ({ value, label: value, description: '', source: 'built-in' }))

const DEFAULT_TRACE_CAPTURE_SETTINGS: TraceCaptureSettings = {
  enabled: true,
  storageDir: '',
}

const initialLocale = getInitialLocale()
applyDocumentLocale(initialLocale)
let settingsReadVersion = 0
let modelSaveVersion = 0
let pendingModelSave: AbortSignal | undefined

type QueuedPreference =
  | 'desktopTerminal' | 'localRedaction' | 'autoQuestion' | 'autoUpdateEnabled' | 'network'
  | 'desktopNotificationsEnabled' | 'leanModeEnabled' | 'autoCompactPercent' | 'outputLimitRetry'

// Release the old controls immediately. An already dispatched PUT can still
// settle on its original host, but its result must not reach the new one.
async function persistPreference(owner: AbortSignal, patch: Partial<UserSettings>) {
  owner.throwIfAborted()
  let release!: () => void
  const disconnected = new Promise<void>(resolve => { release = resolve })
  owner.addEventListener('abort', release, { once: true })
  try {
    const result: { ok?: boolean } | void = await Promise.race([settingsApi.updateUser(patch), disconnected])
    if (result?.ok === false) throw new Error(t('publicAccess.genericError'))
  } finally {
    owner.removeEventListener('abort', release)
  }
}

// Serialize each preference independently. A replacement connection gets fresh
// queues, so it never waits for, or rolls back to, the previous host's writes.
function preferenceQueue<K extends QueuedPreference>(
  key: K,
  mode: 'optimistic' | 'confirmed',
) {
  type Value = SettingsStore[K]
  const owner = connectionSignal()
  let tail = Promise.resolve()
  let pending = false
  let confirmed: Value

  function save(value: Value | ((previous: Value) => Value), patch?: Partial<Value>) {
    const current = useSettingsStore.getState()[key]
    if (!pending) confirmed = current
    const apply = (previous: Value) => typeof value === 'function' ? value(previous) : value
    const next = apply(current)
    const request = tail.then(async () => {
      if (key === 'desktopNotificationsEnabled' && useSettingsStore.getState()[key] !== next) return
      // Rebase partial terminal edits on successful saves, never on a failed draft.
      const outgoing = apply(confirmed)
      try {
        await persistPreference(owner, { [key]: patch ?? outgoing })
        owner.throwIfAborted()
        confirmed = outgoing
        if (mode === 'confirmed' || (tail === settled && useSettingsStore.getState()[key] !== outgoing)) {
          useSettingsStore.setState({ [key]: outgoing })
        }
      } catch (error) {
        if (owner.aborted) throw new DOMException(t('workspace.browser.use.cancelled'), 'AbortError')
        if (mode !== 'confirmed' && tail === settled) useSettingsStore.setState({ [key]: confirmed })
        throw error
      }
    })
    const finish = () => {
      if (tail === settled) pending = false
    }
    const settled = request.then(finish, finish)
    tail = settled
    pending = true
    if (key === 'desktopNotificationsEnabled') {
      // A failed re-enable can roll back to true. Keep the non-rejecting
      // switch contract, but distinguish that rollback from a successful save.
      useSettingsStore.setState({ [key]: next, desktopNotificationsSaveStatus: 'saving' })
      const publish = (status: 'idle' | 'failed') => {
        if (!owner.aborted && tail === settled) useSettingsStore.setState({ desktopNotificationsSaveStatus: status })
      }
      return request.then(() => publish('idle'), () => publish('failed'))
    }
    if (mode !== 'confirmed') useSettingsStore.setState({ [key]: next })
    return request
  }

  // A refresh cannot overwrite a save pending when the read began or started later.
  function beginRead() {
    const version = pending ? undefined : tail
    return (loaded: Value) => version === tail ? loaded : useSettingsStore.getState()[key]
  }

  return {
    save,
    beginRead,
  }
}

function createPreferenceQueues() {
  return {
    desktopTerminal: preferenceQueue('desktopTerminal', 'optimistic'),
    localRedaction: preferenceQueue('localRedaction', 'optimistic'),
    autoUpdateEnabled: preferenceQueue('autoUpdateEnabled', 'optimistic'),
    network: preferenceQueue('network', 'optimistic'),
    autoQuestion: preferenceQueue('autoQuestion', 'optimistic'),
    desktopNotificationsEnabled: preferenceQueue('desktopNotificationsEnabled', 'optimistic'),
    leanModeEnabled: preferenceQueue('leanModeEnabled', 'confirmed'),
    autoCompactPercent: preferenceQueue('autoCompactPercent', 'confirmed'),
    outputLimitRetry: preferenceQueue('outputLimitRetry', 'confirmed'),
  }
}

let preferences = createPreferenceQueues()
let terminalLoaded = true

export const useSettingsStore = create<SettingsStore>((set, get) => ({
  permissionMode: 'default',
  currentModel: null,
  effortLevel: 'low',
  thinkingEnabled: true,
  workflowKeywordTriggerEnabled: true,
  nextPromptSuggestionsEnabled: false,
  leanModeEnabled: false,
  agentTeamsEnabled: true,
  autoCompactPercent: null,
  outputLimitRetry: 'auto',
  maxConcurrentSubagents: null,
  autoDreamEnabled: false,
  autoQuestion: DEFAULT_AUTO_QUESTION_SETTINGS,
  localRedaction: normalizeLocalRedactionSettings(null),
  autoModeOptInAccepted: false,
  availableModels: [],
  activeProviderName: null,
  locale: initialLocale,
  chatSendBehavior: 'enter',
  outputStyle: DEFAULT_OUTPUT_STYLE,
  outputStyles: DEFAULT_OUTPUT_STYLE_OPTIONS,
  outputStyleScope: 'userSettings',
  outputStyleWorkDir: null,
  outputStylesLoading: false,
  outputStyleError: null,
  skipWebFetchPreflight: true,
  desktopNotificationsEnabled: false,
  desktopNotificationsSaveStatus: 'idle',
  desktopTerminal: DEFAULT_DESKTOP_TERMINAL_SETTINGS,
  webSearch: { mode: 'auto', tavilyApiKey: '', braveApiKey: '', deepseekApiKey: '' },
  updateProxy: DEFAULT_UPDATE_PROXY_SETTINGS,
  updateProxyPending: false,
  autoUpdateEnabled: true,
  network: DEFAULT_NETWORK_SETTINGS,
  networkPending: false,
  cleanupPeriodDays: null,
  traceCapture: DEFAULT_TRACE_CAPTURE_SETTINGS,
  h5Access: DEFAULT_H5_ACCESS_SETTINGS,
  h5AccessDiagnostics: null,
  h5AccessError: null,
  responseLanguage: '',
  uiZoom: readStoredAppZoomLevel(),
  isLoading: false,
  error: null,
  proxyManagedSettingsWarning: false,

  appMode: {
    mode: 'default',
    portableDir: null,
    activeConfigDir: null,
    configDirSource: 'system',
  },
  appModeRequiresRestart: false,
  setUiZoom: (zoom: number) => {
    const level = normalizeAppZoomLevel(zoom)
    set({ uiZoom: level })
    void applyAppZoomLevel(level)
  },

  fetchAll: async () => {
    const owner = connectionSignal()
    const readVersion = ++settingsReadVersion
    const modelVersion = pendingModelSave === owner ? undefined : modelSaveVersion
    const { availableModels, activeProviderName, currentModel } = get()
    const readTerminal = preferences.desktopTerminal.beginRead()
    const readRedaction = preferences.localRedaction.beginRead()
    const readAutoUpdate = preferences.autoUpdateEnabled.beginRead()
    const readNetwork = preferences.network.beginRead()
    const readAutoQuestion = preferences.autoQuestion.beginRead()
    const readNotifications = preferences.desktopNotificationsEnabled.beginRead()
    const readLeanMode = preferences.leanModeEnabled.beginRead()
    const readCompact = preferences.autoCompactPercent.beginRead()
    const readRetry = preferences.outputLimitRetry.beginRead()
    set({ isLoading: true, error: null })
    try {
      const previousH5Access = get().h5Access
      const [
        { mode },
        modelsRes,
        { model },
        { level },
        userSettings,
        h5AccessResult,
        traceCapture,
      ] = await Promise.all([
        settingsApi.getPermissionMode(),
        modelsApi.list(),
        modelsApi.getCurrent(),
        modelsApi.getEffort(),
        settingsApi.getUser(),
        loadH5AccessSettings(previousH5Access),
        loadTraceCaptureSettings(),
      ])
      if (readVersion !== settingsReadVersion) return
      if (owner.aborted) {
        set({ isLoading: false })
        return
      }
      // The provider store replaces the catalog on every switch, even A → B → A.
      // Other settings can still arrive after the catalog or a picker write.
      const current = get()
      const hydrateCatalog = current.availableModels === availableModels && current.activeProviderName === activeProviderName
      const hydrateModel = hydrateCatalog && modelVersion === modelSaveVersion && current.currentModel === currentModel
      const loadedTerminal = normalizeDesktopTerminalSettings(userSettings.desktopTerminal)
      const desktopTerminal = readTerminal(loadedTerminal)
      if (desktopTerminal === loadedTerminal) terminalLoaded = true
      const outputLimitRetry = userSettings.outputLimitRetry === 'on' || userSettings.outputLimitRetry === 'off'
        ? userSettings.outputLimitRetry
        : 'auto'
      // Nothing to do for the theme here: uiStore already applied it at
      // startup, and re-applying would re-persist and re-report it on every
      // provider switch.
      set({
        permissionMode: mode,
        // 服务端响应异常可能缺 models 字段,兜底为空数组防止下游渲染崩溃
        ...(hydrateCatalog && {
          availableModels: modelsRes.models ?? [],
          activeProviderName: modelsRes.provider?.name ?? null,
        }),
        ...(hydrateModel && { currentModel: model }),
        effortLevel: level,
        thinkingEnabled: userSettings.alwaysThinkingEnabled !== false,
        workflowKeywordTriggerEnabled: userSettings.workflowKeywordTriggerEnabled !== false,
        // Opt-in: every suggestion is an extra model request.
        nextPromptSuggestionsEnabled: userSettings.nextPromptSuggestionsEnabled === true,
        // Forward read migration: older settings leave the experiment disabled.
        leanModeEnabled: readLeanMode(userSettings.leanModeEnabled === true),
        agentTeamsEnabled: userSettings.agentTeamsEnabled !== false,
        outputLimitRetry: readRetry(outputLimitRetry),
        autoCompactPercent: readCompact(isAutoCompactPercent(userSettings.autoCompactPercent) ? userSettings.autoCompactPercent : null),
        // 读取时升级：旧设置或非法值归一为不限，不改写用户 JSON。
        maxConcurrentSubagents: isMaxConcurrentSubagents(userSettings.maxConcurrentSubagents)
          ? userSettings.maxConcurrentSubagents
          : null,
        autoDreamEnabled: userSettings.autoDreamEnabled === true,
        autoQuestion: readAutoQuestion(normalizeAutoQuestionSettings(userSettings.autoQuestion)),
        localRedaction: readRedaction(normalizeLocalRedactionSettings(userSettings.localRedaction)),
        autoModeOptInAccepted: userSettings.skipAutoPermissionPrompt === true,
        chatSendBehavior: normalizeChatSendBehavior(userSettings.chatSendBehavior),
        outputStyle: normalizeOutputStyle(userSettings.outputStyle),
        skipWebFetchPreflight: userSettings.skipWebFetchPreflight !== false,
        desktopNotificationsEnabled: readNotifications(userSettings.desktopNotificationsEnabled === true),
        desktopTerminal,
        webSearch: normalizeWebSearchSettings(userSettings.webSearch),
        updateProxy: normalizeUpdateProxySettings(userSettings.updateProxy),
        updateProxyPending: false,
        autoUpdateEnabled: readAutoUpdate(userSettings.autoUpdateEnabled !== false),
        network: readNetwork(normalizeNetworkSettings(userSettings.network)),
        networkPending: false,
        cleanupPeriodDays: normalizeCleanupPeriodDays(userSettings.cleanupPeriodDays),
        traceCapture,
        h5Access: h5AccessResult.settings,
        h5AccessDiagnostics: h5AccessResult.diagnostics,
        h5AccessError: h5AccessResult.error,
        responseLanguage: typeof userSettings.language === 'string' ? userSettings.language : '',
        proxyManagedSettingsWarning: hasProxyManagedOnlyUserSettings(userSettings),
        isLoading: false,
        error: null,
      })
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to load desktop settings'
      if (readVersion === settingsReadVersion) {
        set(owner.aborted ? { isLoading: false } : { isLoading: false, error: message })
      }
      throw error
    }
  },

  fetchH5Access: async () => {
    const result = await loadH5AccessSettings(get().h5Access)
    set({
      h5Access: result.settings,
      h5AccessDiagnostics: result.diagnostics,
      h5AccessError: result.error,
    })
  },

  setPermissionMode: async (mode) => {
    const prev = get().permissionMode
    set({ permissionMode: mode })
    try {
      await settingsApi.setPermissionMode(mode)
    } catch {
      set({ permissionMode: prev })
    }
  },

  setModel: async (modelId) => {
    const owner = connectionSignal()
    const version = ++modelSaveVersion
    pendingModelSave = owner
    try {
      await modelsApi.setCurrent(modelId)
      owner.throwIfAborted()
      const { model } = await modelsApi.getCurrent()
      owner.throwIfAborted()
      set({ currentModel: model })
    } finally {
      if (modelSaveVersion === version) pendingModelSave = undefined
    }
  },

  setEffort: async (level) => {
    const prev = get().effortLevel
    set({ effortLevel: level })
    try {
      await modelsApi.setEffort(level)
    } catch {
      set({ effortLevel: prev })
    }
  },

  setThinkingEnabled: async (enabled) => {
    const prev = get().thinkingEnabled
    set({ thinkingEnabled: enabled })
    try {
      await settingsApi.updateUser({ alwaysThinkingEnabled: enabled })
    } catch {
      set({ thinkingEnabled: prev })
    }
  },

  setWorkflowKeywordTriggerEnabled: async (enabled) => {
    const prev = get().workflowKeywordTriggerEnabled
    set({ workflowKeywordTriggerEnabled: enabled })
    try {
      await settingsApi.updateUser({ workflowKeywordTriggerEnabled: enabled })
    } catch (error) {
      set({ workflowKeywordTriggerEnabled: prev })
      throw error
    }
  },

  setNextPromptSuggestionsEnabled: async (enabled) => {
    const prev = get().nextPromptSuggestionsEnabled
    set({ nextPromptSuggestionsEnabled: enabled })
    try {
      await settingsApi.updateUser({ nextPromptSuggestionsEnabled: enabled })
    } catch (error) {
      set({ nextPromptSuggestionsEnabled: prev })
      throw error
    }
  },

  setLeanModeEnabled: enabled => preferences.leanModeEnabled.save(enabled),

  setAgentTeamsEnabled: async (enabled) => {
    const prev = get().agentTeamsEnabled
    set({ agentTeamsEnabled: enabled })
    try {
      await settingsApi.updateUser({ agentTeamsEnabled: enabled })
    } catch (error) {
      set({ agentTeamsEnabled: prev })
      throw error
    }
  },

  setOutputLimitRetry: value => preferences.outputLimitRetry.save(value),

  setAutoCompactPercent: value => {
    if (!isAutoCompactPercent(value)) return Promise.reject(new RangeError('Invalid autoCompactPercent'))
    return preferences.autoCompactPercent.save(value)
  },

  setMaxConcurrentSubagents: async (value) => {
    if (!isMaxConcurrentSubagents(value)) {
      throw new Error('SubAgent concurrency limit must be a positive safe integer or null')
    }
    const previous = get().maxConcurrentSubagents
    set({ maxConcurrentSubagents: value })
    try {
      await settingsApi.updateUser({ maxConcurrentSubagents: value })
    } catch (error) {
      set({ maxConcurrentSubagents: previous })
      throw error
    }
  },

  setAutoDreamEnabled: async (enabled) => {
    const prev = get().autoDreamEnabled
    set({ autoDreamEnabled: enabled })
    try {
      await settingsApi.updateUser({ autoDreamEnabled: enabled })
    } catch (error) {
      set({ autoDreamEnabled: prev })
      throw error
    }
  },

  setAutoQuestion: settings => preferences.autoQuestion.save(normalizeAutoQuestionSettings(settings)),

  acceptAutoModeOptIn: async () => {
    const previous = get().autoModeOptInAccepted
    set({ autoModeOptInAccepted: true })
    try {
      await settingsApi.updateUser({ skipAutoPermissionPrompt: true })
    } catch (error) {
      set({ autoModeOptInAccepted: previous })
      throw error
    }
  },

  setLocale: (locale) => {
    set({ locale })
    applyDocumentLocale(locale)
    // Both the renderer and Electron persist this choice. Keep the live
    // language usable even when the profile must stay read-only.
    try {
      if (!readDesktopPreference(localStorage, LOCALE_STORAGE_KEY).writable) return
    } catch { return }
    try { localStorage.setItem(LOCALE_STORAGE_KEY, locale) } catch { /* noop */ }
    void getDesktopHost().app.setLocalePreference(locale).catch((error) => {
      console.error('[desktop] Failed to persist locale preference', error)
    })
  },

  // Kept as the Settings page's entry point; uiStore owns the state.
  setTheme: async (theme, followSystem) => {
    useUIStore.getState().setTheme(theme, followSystem)
  },

  setChatSendBehavior: async (behavior) => {
    const prev = get().chatSendBehavior
    const next = normalizeChatSendBehavior(behavior)
    set({ chatSendBehavior: next })
    try {
      await settingsApi.updateUser({ chatSendBehavior: next })
    } catch (error) {
      set({ chatSendBehavior: prev })
      throw error
    }
  },

  fetchOutputStyles: async (workDir) => {
    const owner = connectionSignal()
    set({ outputStylesLoading: true, outputStyleError: null })
    try {
      const response = await settingsApi.getOutputStyles(workDir)
      if (owner.aborted) return
      set({
        outputStyle: normalizeOutputStyle(response.outputStyle),
        outputStyles: normalizeOutputStyleOptions(response.styles),
        outputStyleScope: response.scope,
        outputStyleWorkDir: response.workDir,
        outputStylesLoading: false,
        outputStyleError: null,
      })
    } catch (error) {
      if (owner.aborted) return
      set({
        outputStylesLoading: false,
        outputStyleError: getErrorMessage(error, 'Failed to load output styles.'),
      })
      throw error
    }
  },

  setOutputStyle: async (outputStyle, workDir) => {
    const owner = connectionSignal()
    const workspace = getPhoneWorkspace()
    if (workspace && !PHONE_OUTPUT_STYLE_OPTIONS.some(style => style.value === outputStyle)) {
      throw new Error('Unsupported phone output style')
    }
    const prev = {
      outputStyle: get().outputStyle,
      outputStyleScope: get().outputStyleScope,
      outputStyleWorkDir: get().outputStyleWorkDir,
      outputStyleError: get().outputStyleError,
    }
    set({
      outputStyle,
      outputStyleError: null,
      ...(workspace && { outputStylesLoading: true }),
    })
    try {
      if (workspace) {
        await settingsApi.updateUser({ outputStyle })
        if (!owner.aborted) set({ outputStyleScope: 'userSettings', outputStyleWorkDir: null })
        return
      }
      const result = await settingsApi.setOutputStyle(outputStyle, workDir)
      if (owner.aborted) return
      set({
        outputStyle: normalizeOutputStyle(result.outputStyle),
        outputStyleScope: result.scope,
        outputStyleWorkDir: result.workDir,
        outputStyleError: null,
      })
    } catch (error) {
      if (owner.aborted) throw error
      set({
        outputStyle: prev.outputStyle,
        outputStyleScope: prev.outputStyleScope,
        outputStyleWorkDir: prev.outputStyleWorkDir,
        outputStyleError: getErrorMessage(error, 'Failed to save output style.'),
      })
      throw error
    } finally {
      if (workspace && !owner.aborted) set({ outputStylesLoading: false })
    }
  },

  setSkipWebFetchPreflight: async (enabled) => {
    const prev = get().skipWebFetchPreflight
    set({ skipWebFetchPreflight: enabled })
    try {
      await settingsApi.updateUser({ skipWebFetchPreflight: enabled })
    } catch {
      set({ skipWebFetchPreflight: prev })
    }
  },

  setDesktopNotificationsEnabled: enabled => preferences.desktopNotificationsEnabled.save(enabled),

  setDesktopTerminal: settings => {
    const normalized = normalizeDesktopTerminalSettings(settings)
    const patch = {
      ...(settings.startupShell !== undefined && { startupShell: normalized.startupShell }),
      ...(settings.customShellPath !== undefined && { customShellPath: normalized.customShellPath }),
      ...(settings.fontFamily !== undefined && { fontFamily: normalized.fontFamily }),
      ...(settings.fontSize !== undefined && { fontSize: normalized.fontSize }),
    }
    const apply = (previous: DesktopTerminalSettings) => ({ ...previous, ...patch })
    // The server merges terminal fields. Until this host loads, send only edited
    // fields so a shell change cannot reset a font (or vice versa).
    return preferences.desktopTerminal.save(apply, terminalLoaded ? undefined : patch)
  },

  setWebSearch: async (webSearch) => {
    const prev = get().webSearch
    const next = normalizeWebSearchSettings(webSearch)
    set({ webSearch: next })
    try {
      await settingsApi.updateUser({ webSearch: next })
    } catch {
      set({ webSearch: prev })
    }
  },

  setUpdateProxy: async (settings) => {
    const owner = connectionSignal()
    const { updateProxy, updateProxyPending } = get()
    const next = normalizeUpdateProxySettings(settings)
    set({ updateProxy: next, updateProxyPending: false })
    try {
      owner.throwIfAborted()
      await settingsApi.updateUser({ updateProxy: next })
    } catch (error) {
      if (!owner.aborted) set({ updateProxy, updateProxyPending })
      throw error
    }
  },

  setAutoUpdateEnabled: enabled => preferences.autoUpdateEnabled.save(enabled),

  setLocalRedaction: settings => preferences.localRedaction.save(normalizeLocalRedactionSettings(settings)),

  setNetwork: settings => preferences.network.save(normalizeNetworkSettings(settings)),

  setCleanupPeriodDays: async (days) => {
    const next = normalizeCleanupPeriodDays(days)
    if (next === null) {
      throw new Error(`Invalid cleanup period: ${days}`)
    }
    const owner = connectionSignal()
    const prev = get().cleanupPeriodDays
    set({ cleanupPeriodDays: next })
    try {
      await persistPreference(owner, { cleanupPeriodDays: next })
      owner.throwIfAborted()
    } catch (error) {
      if (!owner.aborted && get().cleanupPeriodDays === next) set({ cleanupPeriodDays: prev })
      throw error
    }
  },

  setTraceCaptureEnabled: async (enabled) => {
    const prev = get().traceCapture
    set({ traceCapture: { ...prev, enabled } })
    try {
      const next = await tracesApi.updateSettings({ enabled })
      set({ traceCapture: normalizeTraceCaptureSettings(next) })
    } catch (error) {
      set({ traceCapture: prev })
      throw error
    }
  },

  enableH5Access: async () => {
    set({ h5AccessError: null })
    try {
      const { settings, token } = await h5AccessApi.enable()
      set({
        h5Access: normalizeH5AccessSettings(settings),
        h5AccessError: null,
      })
      await refreshH5DiagnosticsSilent(set)
      return token
    } catch (error) {
      set({ h5AccessError: getErrorMessage(error, 'Failed to enable H5 access.') })
      throw error
    }
  },

  disableH5Access: async () => {
    set({ h5AccessError: null })
    try {
      const { settings } = await h5AccessApi.disable()
      set({
        h5Access: normalizeH5AccessSettings(settings),
        h5AccessError: null,
      })
      await refreshH5DiagnosticsSilent(set)
    } catch (error) {
      set({ h5AccessError: getErrorMessage(error, 'Failed to disable H5 access.') })
      throw error
    }
  },

  regenerateH5AccessToken: async () => {
    set({ h5AccessError: null })
    try {
      const { settings, token } = await h5AccessApi.regenerate()
      set({
        h5Access: normalizeH5AccessSettings(settings),
        h5AccessError: null,
      })
      await refreshH5DiagnosticsSilent(set)
      return token
    } catch (error) {
      set({ h5AccessError: getErrorMessage(error, 'Failed to regenerate the H5 token.') })
      throw error
    }
  },

  updateH5AccessSettings: async (input) => {
    set({ h5AccessError: null })
    try {
      const { settings } = await h5AccessApi.update(input)
      set({
        h5Access: normalizeH5AccessSettings(settings),
        h5AccessError: null,
      })
      await refreshH5DiagnosticsSilent(set)
    } catch (error) {
      set({ h5AccessError: getErrorMessage(error, 'Failed to update H5 access settings.') })
      throw error
    }
  },

  setResponseLanguage: async (language) => {
    const owner = connectionSignal()
    const prev = get().responseLanguage
    set({ responseLanguage: language })
    try {
      // The phone bridge drops undefined fields. An empty string resets the host preference.
      await settingsApi.updateUser({ language: getPhoneWorkspace() ? language : language || undefined })
    } catch {
      if (!owner.aborted && get().responseLanguage === language) set({ responseLanguage: prev })
    }
  },

  fetchAppMode: async () => {
    const host = getDesktopHost()
    if (!host.isDesktop) return
    try {
      const result: AppModeConfig = await host.appMode.get()
      set({ appMode: result })
    } catch { /* silently ignore - not in Tauri or command unavailable */ }
  },

  setAppMode: async (mode, portableDir) => {
    const host = getDesktopHost()
    if (!host.isDesktop) return
    const prev = get().appMode
    const selectedCustomDir = mode === 'portable' ? portableDir?.trim() || null : null
    if (mode === 'portable' && !selectedCustomDir) {
      throw new Error('Choose an absolute custom data directory')
    }
    const newMode: AppModeConfig = {
      ...prev,
      mode,
      portableDir: selectedCustomDir,
    }
    set({ appMode: newMode, appModeRequiresRestart: true })
    try {
      await host.appMode.set({
        mode,
        portableDir: newMode.portableDir || null,
      })
    } catch (error) {
      set({ appMode: prev, appModeRequiresRestart: false })
      throw error
    }
  },
}))

subscribeConnection(() => {
  preferences = createPreferenceQueues()
  terminalLoaded = false
  // Composite edits reuse the displayed fields. Don't feed the old host's
  // shell paths, redaction words or question timeout into the next edit.
  const initial = useSettingsStore.getInitialState()
  useSettingsStore.setState({
    desktopTerminal: initial.desktopTerminal,
    localRedaction: initial.localRedaction,
    autoQuestion: initial.autoQuestion,
    desktopNotificationsEnabled: initial.desktopNotificationsEnabled,
    desktopNotificationsSaveStatus: 'idle',
    outputStylesLoading: false,
    outputStyleError: null,
    // Only this connection's settings or an explicit opt-in can start updates.
    autoUpdateEnabled: false,
    updateProxy: initial.updateProxy,
    updateProxyPending: true,
    // Saving either field replaces both the proxy and the timeout.
    network: initial.network,
    networkPending: true,
  })
})

export function hasProxyManagedOnlyUserSettings(settings: UserSettings): boolean {
  const keys = Object.keys(settings)
  if (keys.length !== 1 || keys[0] !== 'env') return false

  const env = settings.env
  if (typeof env !== 'object' || env === null || Array.isArray(env)) return false

  const values = env as Record<string, unknown>
  return values.ANTHROPIC_API_KEY === 'PROXY_MANAGED'
    || values.ANTHROPIC_AUTH_TOKEN === 'PROXY_MANAGED'
}

subscribeLocaleChanges((locale) => {
  useSettingsStore.setState({ locale })
  applyDocumentLocale(locale)
})

function normalizeWebSearchSettings(settings: WebSearchSettings | undefined): WebSearchSettings {
  // Forward read migration: older settings keep their mode and keys; the new key defaults empty.
  return {
    ...settings,
    mode: settings?.mode ?? 'auto',
    tavilyApiKey: settings?.tavilyApiKey ?? '',
    braveApiKey: settings?.braveApiKey ?? '',
    deepseekApiKey: settings?.deepseekApiKey ?? '',
  }
}

function normalizeChatSendBehavior(value: unknown): ChatSendBehavior {
  return value === 'modifierEnter' ? 'modifierEnter' : 'enter'
}

function normalizeOutputStyle(value: unknown): string {
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : DEFAULT_OUTPUT_STYLE
}

function normalizeOutputStyleOptions(styles: OutputStyleOption[] | undefined): OutputStyleOption[] {
  if (!Array.isArray(styles) || styles.length === 0) return DEFAULT_OUTPUT_STYLE_OPTIONS
  const normalized = styles
    .filter((style): style is OutputStyleOption =>
      typeof style?.value === 'string' &&
      style.value.trim().length > 0 &&
      typeof style.label === 'string' &&
      typeof style.description === 'string',
    )
    .map(style => ({
      ...style,
      value: style.value.trim(),
      label: style.label.trim() || style.value.trim(),
      description: style.description.trim(),
    }))
  return normalized.length > 0 ? normalized : DEFAULT_OUTPUT_STYLE_OPTIONS
}

function isUpdateProxyMode(value: unknown): value is UpdateProxyMode {
  return value === 'system' || value === 'manual'
}

function normalizeUpdateProxySettings(
  settings: Partial<UpdateProxySettings> | undefined,
): UpdateProxySettings {
  const mode = isUpdateProxyMode(settings?.mode)
    ? settings.mode
    : DEFAULT_UPDATE_PROXY_SETTINGS.mode
  return {
    mode,
    url: typeof settings?.url === 'string' ? settings.url.trim() : '',
  }
}

function normalizeNetworkSettings(
  settings: NetworkSettingsInput | undefined,
): NetworkSettings {
  const timeout = typeof settings?.aiRequestTimeoutMs === 'number' && Number.isFinite(settings.aiRequestTimeoutMs)
    ? Math.min(Math.max(Math.round(settings.aiRequestTimeoutMs), 30_000), NETWORK_TIMEOUT_MAX_SECONDS * 1000)
    : DEFAULT_NETWORK_SETTINGS.aiRequestTimeoutMs
  const proxyMode = settings?.proxy?.mode === 'manual'
    ? 'manual'
    : settings?.proxy?.mode === 'direct'
      ? 'direct'
      : 'system'

  return {
    aiRequestTimeoutMs: timeout,
    proxy: {
      mode: proxyMode,
      url: proxyMode === 'manual' && typeof settings?.proxy?.url === 'string'
        ? settings.proxy.url.trim()
        : '',
    },
  }
}

/**
 * Returns the stored retention in days, or null when the user never set one
 * (the UI then shows DEFAULT_CLEANUP_PERIOD_DAYS). 0 is a real value: it means
 * "stop persisting transcripts", not "unset".
 */
function normalizeCleanupPeriodDays(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_CLEANUP_PERIOD_DAYS
  ) {
    return null
  }
  return value
}

function normalizeTraceCaptureSettings(
  settings: TraceCaptureSettings | undefined,
): TraceCaptureSettings {
  return {
    enabled: settings?.enabled !== false,
    storageDir: typeof settings?.storageDir === 'string' ? settings.storageDir : '',
  }
}

function normalizeDesktopTerminalSettings(
  settings: Partial<DesktopTerminalSettings> | undefined,
): DesktopTerminalSettings {
  const startupShell = isDesktopTerminalStartupShell(settings?.startupShell)
    ? settings.startupShell
    : DEFAULT_DESKTOP_TERMINAL_SETTINGS.startupShell

  return {
    startupShell,
    customShellPath: typeof settings?.customShellPath === 'string'
      ? settings.customShellPath
      : DEFAULT_DESKTOP_TERMINAL_SETTINGS.customShellPath,
    // Forward read migration for shell-only settings. Do not rewrite the
    // user-owned JSON until a preference is explicitly saved.
    fontFamily: typeof settings?.fontFamily === 'string' ? settings.fontFamily.trim() : '',
    fontSize: normalizeTerminalFontSize(settings?.fontSize),
  }
}

function normalizeH5AccessSettings(settings: H5AccessSettings | undefined): H5AccessSettings {
  return {
    enabled: settings?.enabled === true,
    token: typeof settings?.token === 'string' && settings.token ? settings.token : null,
    tokenPreview: settings?.tokenPreview ?? null,
    allowedOrigins: Array.isArray(settings?.allowedOrigins) ? settings.allowedOrigins : [],
    publicBaseUrl: settings?.publicBaseUrl ?? null,
    fixedPort: typeof settings?.fixedPort === 'number' ? settings.fixedPort : null,
    disconnectGraceSeconds: typeof settings?.disconnectGraceSeconds === 'number' ? settings.disconnectGraceSeconds : null,
  }
}

async function loadTraceCaptureSettings(): Promise<TraceCaptureSettings> {
  if (getPhoneWorkspace()) return DEFAULT_TRACE_CAPTURE_SETTINGS
  try {
    return normalizeTraceCaptureSettings(await tracesApi.getSettings())
  } catch {
    return DEFAULT_TRACE_CAPTURE_SETTINGS
  }
}

async function refreshH5DiagnosticsSilent(
  set: (partial: Partial<SettingsStore>) => void,
): Promise<void> {
  // Best-effort diagnostics refresh. Failure here must not surface as an
  // error on the main H5 action (enable/disable/regenerate/update), because
  // the main action has already succeeded by the time we reach this point.
  try {
    const response = await h5AccessApi.get()
    const diagnostics = response?.diagnostics ?? null
    set({ h5AccessDiagnostics: diagnostics })
  } catch {
    // silent: keep previous diagnostics value
  }
}

async function loadH5AccessSettings(previousH5Access: H5AccessSettings): Promise<{
  settings: H5AccessSettings
  diagnostics: H5AccessDiagnostics | null
  error: string | null
}> {
  if (getPhoneWorkspace()) return { settings: previousH5Access, diagnostics: null, error: null }
  try {
    const { settings, diagnostics } = await h5AccessApi.get()
    return {
      settings: normalizeH5AccessSettings(settings),
      diagnostics: diagnostics ?? null,
      error: null,
    }
  } catch (error) {
    if (isLegacyH5EndpointError(error)) {
      return {
        settings: DEFAULT_H5_ACCESS_SETTINGS,
        diagnostics: null,
        error: null,
      }
    }

    return {
      settings: previousH5Access,
      diagnostics: null,
      error: getErrorMessage(error, 'Failed to load H5 access settings.'),
    }
  }
}

function isLegacyH5EndpointError(error: unknown) {
  const status = error instanceof ApiError
    ? error.status
    : typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
      ? error.status
      : null
  return status === 404 || status === 405
}

function getErrorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback
}

function isDesktopTerminalStartupShell(value: unknown): value is DesktopTerminalStartupShell {
  return value === 'system'
    || value === 'pwsh'
    || value === 'powershell'
    || value === 'cmd'
    || value === 'custom'
}
