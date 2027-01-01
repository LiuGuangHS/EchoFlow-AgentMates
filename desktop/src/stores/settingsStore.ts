import { PRODUCT_NAME } from '../lib/productIdentity.generated'
import { getPhoneWorkspace } from '../lib/phoneWorkspace'
import { checkProviderRevision, checkSiHubGrant, localSiHubGrantId, providerRevision } from '../lib/providerModels'
import { create } from 'zustand'
import { ApiError } from '../api/client'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { settingsApi } from '../api/settings'
import { modelChoiceProviderId, ModelWriteConflictError, modelsApi, queueModelWrite } from '../api/models'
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
import { useProviderStore } from './providerStore'
import { MAX_AI_REQUEST_TIMEOUT_MS, normalizeNetworkSettings } from '../../../src/shared/networkSettings'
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
  /** The latest picker or activation is still queued, writing or confirming its selection. */
  modelSelectionPending: boolean
  /** Drafts use the confirmed level. The slider also follows pending pointer changes. */
  effortLevel: EffortLevel
  pendingEffortLevel: EffortLevel | undefined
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
  modelCatalogProviderId: string | null | undefined
  /** Local-only grant that supplied the displayed catalog, including a legacy null version. */
  modelCatalogGrantId: string | null | undefined
  /** Provider record that supplied the displayed models and effort options. */
  modelCatalogRevision: string | undefined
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
  setModel: (modelId: string, expectedProviderId?: string | null, expectedGrantId?: string | null, expectedRevision?: string) => Promise<void>
  setEffort: (level: EffortLevel, expectedProviderId?: string | null, expectedRevision?: string) => Promise<void>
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

export const NETWORK_TIMEOUT_MAX_SECONDS = MAX_AI_REQUEST_TIMEOUT_MS / 1000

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
let pendingSelection: symbol | undefined
let effortSaveVersion = 0

export function beginModelSelection() {
  const request = Symbol()
  pendingSelection = request
  useSettingsStore.setState({ modelSelectionPending: true })
  return () => {
    if (pendingSelection !== request) return
    pendingSelection = undefined
    useSettingsStore.setState({ modelSelectionPending: false })
  }
}

function checkModelOwner(expected: string | null | undefined, actual: string | null | undefined) {
  if (expected !== undefined && actual !== undefined && expected !== actual) {
    throw new ApiError(409, { message: 'The active provider changed. Reload the model list.' })
  }
}

function modelWriteTarget(
  expectedProviderId: string | null | undefined,
  expectedGrantId: string | null | undefined,
  expectedRevision: string | undefined,
) {
  const { providers, activeId } = useProviderStore.getState()
  const target = expectedProviderId === undefined ? modelChoiceProviderId(activeId) : expectedProviderId
  const grantId = localSiHubGrantId(providers, target)
  const revision = providerRevision(providers, target)
  const boundId = grantId === undefined && revision === undefined ? expectedProviderId : target
  if (expectedGrantId !== undefined) checkSiHubGrant(expectedGrantId, grantId)
  if (expectedRevision !== undefined) checkProviderRevision(expectedRevision, revision)
  const checkCatalog = () => {
    const catalog = useSettingsStore.getState()
    if (catalog.modelCatalogProviderId !== target) return
    if (catalog.modelCatalogGrantId !== undefined) checkSiHubGrant(catalog.modelCatalogGrantId, grantId)
    if (catalog.modelCatalogRevision !== undefined) checkProviderRevision(catalog.modelCatalogRevision, revision)
  }
  checkCatalog()

  // An activation may still be queued at click time. Check its actual target
  // immediately before dispatch and again before publishing the response.
  const checkSelection = () => {
    const current = useProviderStore.getState()
    checkSiHubGrant(grantId, localSiHubGrantId(current.providers, target))
    checkProviderRevision(revision, providerRevision(current.providers, target))
    if (revision !== undefined) checkModelOwner(target, current.activeId)
    checkCatalog()
  }
  return { boundId, grantId, revision, checkSelection }
}

async function reconcileSelectionConflict(owner: AbortSignal, version: number) {
  try {
    const { reloadProviderDefaults } = await import('./providerStore')
    if (!owner.aborted && version === modelSaveVersion) await reloadProviderDefaults()
  } catch {
    // Keep the original rejection when the host is unreachable during refresh.
  }
}

type QueuedPreference =
  | 'desktopTerminal' | 'localRedaction' | 'autoQuestion' | 'autoUpdateEnabled' | 'network'
  | 'responseLanguage' | 'chatSendBehavior' | 'skipWebFetchPreflight'
  | 'webSearch' | 'thinkingEnabled' | 'autoModeOptInAccepted'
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
    if (result && result.ok === false) throw new Error(t('publicAccess.genericError'))
  } finally {
    owner.removeEventListener('abort', release)
  }
}

// Serialize each preference independently. A replacement connection gets fresh
// queues, so it never waits for, or rolls back to, the previous host's writes.
function preferenceQueue<K extends QueuedPreference>(
  key: K,
  mode: 'optimistic' | 'confirmed',
  settingsKey?: keyof UserSettings,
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
    const persist = async () => {
      if (key === 'desktopNotificationsEnabled' && useSettingsStore.getState()[key] !== next) return
      // Rebase partial terminal edits on successful saves, never on a failed draft.
      const outgoing = apply(confirmed)
      try {
        await persistPreference(owner, { [settingsKey ?? key]: patch ?? outgoing })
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
    }
    // Keep synchronous dispatch for these controls while queueing subsequent edits.
    const startNow = !pending && (
      key === 'responseLanguage' || key === 'webSearch' || key === 'thinkingEnabled' || key === 'autoModeOptInAccepted' ||
      (key === 'chatSendBehavior' && !!getPhoneWorkspace())
    )
    let started: Promise<void> | undefined
    const request = tail.then(() => started ?? persist())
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
    if (startNow) started = persist()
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
    responseLanguage: preferenceQueue('responseLanguage', 'optimistic', 'language'),
    thinkingEnabled: preferenceQueue('thinkingEnabled', 'optimistic', 'alwaysThinkingEnabled'),
    autoModeOptInAccepted: preferenceQueue('autoModeOptInAccepted', 'optimistic', 'skipAutoPermissionPrompt'),
    webSearch: preferenceQueue('webSearch', 'optimistic'),
    chatSendBehavior: preferenceQueue('chatSendBehavior', 'optimistic'),
    skipWebFetchPreflight: preferenceQueue('skipWebFetchPreflight', 'optimistic'),
    autoQuestion: preferenceQueue('autoQuestion', 'optimistic'),
    desktopNotificationsEnabled: preferenceQueue('desktopNotificationsEnabled', 'optimistic'),
    leanModeEnabled: preferenceQueue('leanModeEnabled', 'confirmed'),
    autoCompactPercent: preferenceQueue('autoCompactPercent', 'confirmed'),
    outputLimitRetry: preferenceQueue('outputLimitRetry', 'confirmed'),
  }
}

let preferences = createPreferenceQueues()
let terminalLoaded = true

async function saveRuntimePreference<K extends 'maxConcurrentSubagents' | 'agentTeamsEnabled' | 'autoDreamEnabled'>(
  key: K,
  value: SettingsStore[K],
) {
  const owner = connectionSignal()
  const previous = useSettingsStore.getState()[key]
  useSettingsStore.setState({ [key]: value })
  try {
    owner.throwIfAborted()
    await settingsApi.updateUser({ [key]: value })
  } catch (error) {
    if (!owner.aborted && useSettingsStore.getState()[key] === value) {
      useSettingsStore.setState({ [key]: previous })
    }
    throw error
  }
}

export const useSettingsStore = create<SettingsStore>((set, get) => ({
  permissionMode: 'default',
  currentModel: null,
  modelSelectionPending: false,
  effortLevel: 'low',
  pendingEffortLevel: undefined,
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
  modelCatalogProviderId: undefined,
  modelCatalogGrantId: undefined,
  modelCatalogRevision: undefined,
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
  webSearch: normalizeWebSearchSettings(undefined),
  updateProxy: DEFAULT_UPDATE_PROXY_SETTINGS,
  updateProxyPending: false,
  autoUpdateEnabled: true,
  network: normalizeNetworkSettings(undefined),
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
    const effortVersion = get().pendingEffortLevel === undefined ? effortSaveVersion : undefined
    const { availableModels, activeProviderName, currentModel, effortLevel } = get()
    const providersAtRead = useProviderStore.getState().providers
    const readTerminal = preferences.desktopTerminal.beginRead()
    const readRedaction = preferences.localRedaction.beginRead()
    const readAutoUpdate = preferences.autoUpdateEnabled.beginRead()
    const readNetwork = preferences.network.beginRead()
    const readResponseLanguage = preferences.responseLanguage.beginRead()
    const readThinking = preferences.thinkingEnabled.beginRead()
    const readAutoConsent = preferences.autoModeOptInAccepted.beginRead()
    const readWebSearch = preferences.webSearch.beginRead()
    const readChatSendBehavior = preferences.chatSendBehavior.beginRead()
    const readWebFetch = preferences.skipWebFetchPreflight.beginRead()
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
        { model, providerId },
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
      const modelCatalogProviderId = modelsRes.provider === null ? null : modelsRes.provider?.id
      const modelCatalogGrantId = localSiHubGrantId(providersAtRead, modelCatalogProviderId)
      const modelCatalogRevision = providerRevision(providersAtRead, modelCatalogProviderId)
      if (hydrateCatalog) {
        const { providers } = useProviderStore.getState()
        checkModelOwner(modelCatalogProviderId, providerId)
        checkSiHubGrant(modelCatalogGrantId, localSiHubGrantId(providers, modelCatalogProviderId))
        checkProviderRevision(modelCatalogRevision, providerRevision(providers, modelCatalogProviderId))
      }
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
          modelCatalogProviderId,
          modelCatalogGrantId,
          modelCatalogRevision,
          activeProviderName: modelsRes.provider?.name ?? null,
        }),
        ...(hydrateModel && { currentModel: model }),
        // Effort is global. The initial provider list can arrive during this read.
        ...(effortVersion === effortSaveVersion && current.effortLevel === effortLevel && { effortLevel: level }),
        thinkingEnabled: readThinking(userSettings.alwaysThinkingEnabled !== false),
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
        autoModeOptInAccepted: readAutoConsent(userSettings.skipAutoPermissionPrompt === true),
        chatSendBehavior: readChatSendBehavior(normalizeChatSendBehavior(userSettings.chatSendBehavior)),
        outputStyle: normalizeOutputStyle(userSettings.outputStyle),
        skipWebFetchPreflight: readWebFetch(userSettings.skipWebFetchPreflight !== false),
        desktopNotificationsEnabled: readNotifications(userSettings.desktopNotificationsEnabled === true),
        desktopTerminal,
        webSearch: readWebSearch(normalizeWebSearchSettings(userSettings.webSearch)),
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
        responseLanguage: readResponseLanguage(typeof userSettings.language === 'string' ? userSettings.language : ''),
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
    const owner = connectionSignal()
    const prev = get().permissionMode
    set({ permissionMode: mode })
    try {
      owner.throwIfAborted()
      await settingsApi.setPermissionMode(mode)
    } catch {
      if (!owner.aborted && get().permissionMode === mode) set({ permissionMode: prev })
    }
  },

  setModel: async (modelId, expectedProviderId = get().modelCatalogProviderId, expectedGrantId, expectedRevision) => {
    const owner = connectionSignal()
    const { boundId, grantId, revision, checkSelection } = modelWriteTarget(expectedProviderId, expectedGrantId, expectedRevision)
    const previousModel = get().currentModel
    const version = ++modelSaveVersion
    pendingModelSave = owner
    const finishSelection = beginModelSelection()
    try {
      if (revision !== undefined) await modelsApi.setCurrent(modelId, boundId, grantId, revision, checkSelection)
      else if (grantId !== undefined) await modelsApi.setCurrent(modelId, boundId, grantId)
      else if (boundId === undefined) await modelsApi.setCurrent(modelId)
      else await modelsApi.setCurrent(modelId, boundId)
      owner.throwIfAborted()
      if (version !== modelSaveVersion) return
      checkSelection()
      // A successful PUT supersedes the previous model even if its GET fails.
      if (revision !== undefined) set({ currentModel: null })
      const { model, providerId } = await modelsApi.getCurrent()
      owner.throwIfAborted()
      if (version !== modelSaveVersion) return
      checkSelection()
      checkModelOwner(boundId, providerId)
      checkModelOwner(get().modelCatalogProviderId, providerId === undefined ? boundId : providerId)
      if (revision !== undefined && model.id !== modelId) {
        throw new ApiError(409, { error: 'CONFLICT', message: 'The selected model could not be confirmed.' })
      }
      set({ currentModel: model })
    } catch (error) {
      if (owner.aborted || version !== modelSaveVersion) throw error
      // A lost PUT response may already have replaced the model on the host.
      if (revision !== undefined && get().currentModel === previousModel &&
          (!(error instanceof ApiError) || error.status >= 500)) {
        set({ currentModel: null })
      }
      if (error instanceof ModelWriteConflictError) {
        // The paired refresh uses fetchAll, which skips models during a pending save.
        pendingModelSave = undefined
        await reconcileSelectionConflict(owner, version)
      }
      throw error
    } finally {
      if (modelSaveVersion === version) pendingModelSave = undefined
      finishSelection()
    }
  },

  setEffort: async (level, expectedProviderId = get().modelCatalogProviderId, expectedRevision) => {
    if (get().modelSelectionPending) return
    const owner = connectionSignal()
    const version = modelSaveVersion
    let target
    try {
      target = modelWriteTarget(expectedProviderId, undefined, expectedRevision)
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) return
      throw error
    }
    const { boundId, revision, checkSelection } = target
    if (revision !== undefined && !get().currentModel) return
    const effortVersion = ++effortSaveVersion
    const latest = () => !owner.aborted && effortVersion === effortSaveVersion
    set({ pendingEffortLevel: level })
    let dispatched = false
    try {
      await queueModelWrite(async () => {
        checkSelection()
        dispatched = true
        if (revision !== undefined) await modelsApi.setEffort(level, boundId, revision)
        else if (expectedProviderId === undefined) await modelsApi.setEffort(level)
        else await modelsApi.setEffort(level, expectedProviderId)
        dispatched = false
        owner.throwIfAborted()
        checkSelection()
        // Every successful stop is a fallback if the next stop fails.
        set({ effortLevel: level })
      }, 'select')
    } catch (error) {
      if (!dispatched || !latest()) return
      if (boundId !== undefined && error instanceof ApiError && error.status === 409) {
        await reconcileSelectionConflict(owner, version)
      }
      if (!latest()) return
      try {
        const saved = await modelsApi.getEffort()
        if (!latest()) return
        checkSelection()
        set({ effortLevel: saved.level })
      } catch {
        // Keep the last confirmation if the host or the selected provider changed.
      }
    } finally {
      if (latest()) set({ pendingEffortLevel: undefined })
    }
  },

  setThinkingEnabled: enabled => preferences.thinkingEnabled.save(enabled).catch(() => {}),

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

  setAgentTeamsEnabled: enabled => saveRuntimePreference('agentTeamsEnabled', enabled),

  setOutputLimitRetry: value => preferences.outputLimitRetry.save(value),

  setAutoCompactPercent: value => {
    if (!isAutoCompactPercent(value)) return Promise.reject(new RangeError('Invalid autoCompactPercent'))
    return preferences.autoCompactPercent.save(value)
  },

  setMaxConcurrentSubagents: async (value) => {
    if (!isMaxConcurrentSubagents(value)) {
      throw new Error('SubAgent concurrency limit must be a positive safe integer or null')
    }
    await saveRuntimePreference('maxConcurrentSubagents', value)
  },

  setAutoDreamEnabled: enabled => saveRuntimePreference('autoDreamEnabled', enabled),

  setAutoQuestion: settings => preferences.autoQuestion.save(normalizeAutoQuestionSettings(settings)),

  acceptAutoModeOptIn: () => preferences.autoModeOptInAccepted.save(true),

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

  setChatSendBehavior: behavior => preferences.chatSendBehavior.save(normalizeChatSendBehavior(behavior)),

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

  setSkipWebFetchPreflight: async enabled => {
    const owner = connectionSignal()
    try {
      await preferences.skipWebFetchPreflight.save(enabled)
    } catch {
      if (!owner.aborted && getPhoneWorkspace()) {
        useUIStore.getState().addToast({ type: 'error', message: t('publicAccess.genericError') })
      }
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

  setWebSearch: settings => preferences.webSearch.save(normalizeWebSearchSettings(settings)).catch(() => {}),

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

  setNetwork: settings => {
    const next = normalizeNetworkSettings(settings)
    const patch = getPhoneWorkspace() ? { aiRequestTimeoutMs: next.aiRequestTimeoutMs } : undefined
    return preferences.network.save(next, patch)
  },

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

  // Empty language explicitly resets the host preference. The picker only observes the rollback.
  setResponseLanguage: language => preferences.responseLanguage.save(language).catch(() => {}),

  fetchAppMode: async () => {
    const host = getDesktopHost()
    if (!host.isDesktop) return
    try {
      const result: AppModeConfig = await host.appMode.get()
      set({ appMode: result })
    } catch { /* The host may not provide app mode. */ }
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
  pendingSelection = undefined
  // Composite edits reuse the displayed fields. Don't feed the old host's
  // shell paths, redaction words or question timeout into the next edit.
  const initial = useSettingsStore.getInitialState()
  useSettingsStore.setState({
    modelSelectionPending: false,
    pendingEffortLevel: undefined,
    modelCatalogProviderId: undefined,
    modelCatalogGrantId: undefined,
    modelCatalogRevision: undefined,
    webSearch: initial.webSearch,
    autoModeOptInAccepted: initial.autoModeOptInAccepted,
    responseLanguage: initial.responseLanguage,
    chatSendBehavior: initial.chatSendBehavior,
    skipWebFetchPreflight: initial.skipWebFetchPreflight,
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
