import { supportsClaudeFast, supportsClaudeXHigh } from '../../../../src/shared/runtimeModes'
import { resolveEchoFlowSiHubFormat } from '../../../../src/shared/modelApiFormats'
import { mappedProviderModels, type ModelSlot } from '../../../../src/shared/providerModelSlots'
import {
  applyAccountCatalog,
  canUsePairedModel,
  catalogEfforts,
  isAccountCatalog,
  isLegacyKeyedProvider,
  readPairedProviderAccess,
  suppressesModelEffort,
  type PairedProviderAccess,
} from '../../../../src/shared/pairedProviderCatalog'
import { formatTokenCount } from '@/lib/formatTokenCount'
import { useDismissable } from '@/hooks/useDismissable'
import { forwardRef, useCallback, useEffect, type KeyboardEvent, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowRight, Check, ChevronDown } from 'lucide-react'
import {
  COMPOSER_MENU_ITEM,
  COMPOSER_MENU_ITEM_ACTIVE,
  COMPOSER_MENU_SECTION,
} from '@/components/chat/composerMenuStyles'
import { getBundledPresetReasoningProviderKind } from '../../config/providerPresets'
import { OFFICIAL_MODELS } from '../../constants/modelCatalog'
import {
  BUILT_IN_PROVIDER_IDS,
  CLAUDE_OFFICIAL_PROVIDER_ID,
  OPENAI_OFFICIAL_MODELS,
  OPENAI_OFFICIAL_PROVIDER_ID,
} from '../../constants/openaiOfficialProvider'
import { useTranslation, type TranslationKey } from '../../i18n'
import { useChatStore } from '../../stores/chatStore'
import { useProviderStore } from '../../stores/providerStore'
import { echoflowApi, type EchoFlowSiHubStatus } from '@/api/echoflow'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { ModelWriteConflictError, modelsApi } from '@/api/models'
import { providersApi } from '@/api/providers'
import {
  canUsePhoneDraftProvider,
  hasPhoneProviderKey,
  localSiHubGrantId,
  needsSiHubLogin,
  pairedProviderAccess,
  usesPairedProviderApi,
} from '@/lib/providerModels'
import { formatTokenLimit, isMagpieProvider, magpieProviderDisplayName } from '../../stores/magpieStore'
import { isDraftRuntimeKey, useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'
import { useSettingsStore } from '../../stores/settingsStore'
import type { MagpieModel, ModelMapping, SavedProvider } from '../../types/provider'
import type { RuntimeSelection } from '../../types/runtime'
import type { ModelInfo, ReasoningEffortLevel } from '../../types/settings'
import { usePickerPopover } from './usePickerPopover'
import { useMobileViewport } from '../../hooks/useMobileViewport'
import { isDesktopRuntime } from '../../lib/desktopRuntime'
import {
  bindProviderSelection,
  getProviderModelApiFormat,
  getProviderModelCapabilityOverride,
  inheritProviderIntent,
  matchesProviderIntent,
  normalizeRuntimeSelection,
  reconcileRuntimeSelection,
  resolveDefaultRuntimeSelection,
  resolveCatalogEffort,
} from '../../lib/runtimeSelection'
import { getPhoneWorkspace } from '../../lib/phoneWorkspace'
import { useHahaOAuthStore } from '../../stores/hahaOAuthStore'
import { useHahaOpenAIOAuthStore } from '../../stores/hahaOpenAIOAuthStore'
import { useHahaGrokOAuthStore } from '../../stores/hahaGrokOAuthStore'
import {
  GROK_OFFICIAL_MODELS,
  GROK_OFFICIAL_PROVIDER_ID,
} from '../../constants/grokOfficialProvider'
import { useHahaDeepSeekOAuthStore } from '../../stores/hahaDeepSeekOAuthStore'
import {
  DEEPSEEK_ACCOUNT_CATALOG_MODELS,
  DEEPSEEK_ACCOUNT_PROVIDER_ID,
  buildDeepSeekAccountProvider,
} from '../../constants/deepseekAccountProvider'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { Badge } from '@/components/ui/Badge'
import { SearchField } from '@/components/ui/SearchField'
import { ReasoningEffortPopover } from './ReasoningEffortPopover'
import { useUIStore } from '../../stores/uiStore'
import { SETTINGS_TAB_ID, useTabStore } from '../../stores/tabStore'
import { resolveModelReasoningProfile } from '../../../../src/shared/modelReasoning'

type SelectorModel = ModelInfo & { unavailableReason?: string }

export type ModelProviderChoice = {
  providerId: string | null
  providerName: string
  isDefault: boolean
  models: SelectorModel[]
  availability?: 'loading' | 'missing' | 'error'
}

type Props = {
  value?: string
  onChange?: (modelId: string) => void
  onModelSelected?: () => void
  /**
   * Overrides the settings-store catalog for controlled pickers. This keeps
   * the shared search, portal, and viewport positioning while allowing a
   * feature to prepend semantic choices such as an inherited model.
   */
  models?: SelectorModel[]
  /** Server-authoritative catalog for delegation, without changing global provider state. */
  runtimeChoices?: ModelProviderChoice[]
  ariaLabel?: string
  describedBy?: string
  appearance?: 'toolbar' | 'field'
  runtimeSelection?: RuntimeSelection
  onRuntimeSelectionChange?: (selection: RuntimeSelection) => void
  runtimeKey?: string
  lockedProviderId?: string | null
  /** Lets a controlled runtime picker edit effort too, as the composer does. */
  effortEditable?: boolean
  /**
   * Receives effort changes on their own, for a picker that stands in for
   * several runtimes and must not copy its provider and model onto them.
   */
  onEffortChange?: (level: ReasoningEffortLevel) => void
  /**
   * Choices listed above the providers that are not provider-backed, e.g. an
   * Agent following its session. Their selections keep the given providerId.
   */
  leadingChoices?: ModelProviderChoice[]
  /** List only saved API providers, leaving out account sign-ins. */
  savedProvidersOnly?: boolean
  disabled?: boolean
  compact?: boolean
  fluid?: boolean
}

export type ModelSelectorHandle = {
  open: () => void
}

const PROVIDER_RETRY_DELAYS_MS = [1_000, 2_000, 4_000]
function officialChoices(
  providerId: string | null,
  models: ModelInfo[],
  isDefault: boolean,
  officialName: string,
): ModelProviderChoice {
  return {
    providerId,
    providerName: officialName,
    isDefault,
    models,
  }
}

function baseModelId(id: string): string {
  return id.trim().replace(/\[1m\]$/i, '')
}

/**
 * The account login keeps the API-key provider's alias rows (slot labels,
 * reasoning options) for the mapping the user saved in Settings, named the way
 * the account names its models, followed by
 * the account models no alias points at. While the account is the active
 * provider, `availableModels` carries the server's live `/models` listing.
 */
function deepSeekAccountChoice(
  activeId: string | null,
  providerName: string,
  labels: Record<ModelSlot, string>,
  availableModels: ModelInfo[],
  savedModels: ModelMapping,
): ModelProviderChoice {
  const provider = buildDeepSeekAccountProvider(savedModels)
  const isActive = activeId === DEEPSEEK_ACCOUNT_PROVIDER_ID
  const catalog = isActive && availableModels.length > 0
    ? availableModels
    : DEEPSEEK_ACCOUNT_CATALOG_MODELS
  const namesByBaseId = new Map(catalog.map((model) => [baseModelId(model.id), model.name]))
  const models = buildProviderModels(provider, labels).map((model) => ({
    ...model,
    name: namesByBaseId.get(baseModelId(model.id)) ?? model.name,
  }))
  const mappedBaseIds = new Set(models.map((model) => baseModelId(model.id)))
  for (const listed of catalog) {
    if (mappedBaseIds.has(baseModelId(listed.id))) continue
    mappedBaseIds.add(baseModelId(listed.id))
    models.push(buildProviderModelRow(provider, listed.id, listed.name, ''))
  }
  return {
    providerId: DEEPSEEK_ACCOUNT_PROVIDER_ID,
    providerName,
    isDefault: isActive,
    models,
  }
}

function mergeOfficialModels(availableModels: ModelInfo[]): ModelInfo[] {
  const merged = [...OFFICIAL_MODELS]
  const knownIds = new Set(merged.map(model => model.id))
  for (const model of availableModels) {
    if (!knownIds.has(model.id)) {
      knownIds.add(model.id)
      merged.push(model)
    }
  }
  return merged
}

function buildProviderModels(
  provider: SavedProvider,
  labels: Record<ModelSlot, string>,
  freeBadge?: string,
  nonChatReason?: string,
  paired = false,
): SelectorModel[] {
  const { byId } = mappedProviderModels(provider, slot => labels[slot])
  // Desktop keeps the mapped rows to explain stale mappings. A paired list
  // offers only the models the account currently supplies.
  applyAccountCatalog(provider, byId, !paired)
  const free = provider.credentialSource?.kind === 'echoflow-main-free' ? provider.credentialSource : undefined
  return [...byId.values()].map(entry => {
    const row = buildProviderModelRow(provider, entry.id, entry.id, entry.labels.join(' · '), free ? freeBadge : undefined)
    const id = baseModelId(entry.id)
    if (free?.freeModels.length && !free.freeModels.some(model => baseModelId(model) === id)) {
      return { ...row, unavailableReason: nonChatReason }
    }
    return row
  })
}

/**
 * Every model Magpie serves, in its catalog's order, then any mapped slot the
 * catalog no longer lists (so the provider's own choice never disappears).
 */
function buildMagpieProviderModels(
  provider: SavedProvider,
  labels: Record<ModelSlot, string>,
  catalog: readonly MagpieModel[],
  describe: (model: MagpieModel) => string,
): ModelInfo[] {
  const rows: ModelInfo[] = catalog.map(model => ({
    ...buildProviderModelRow(provider, model.runtimeId, model.id, describe(model)),
    context: '',
    maxOutputTokens: model.maxOutputTokens ?? provider.modelMaxOutputTokens?.[model.id],
  }))
  const listed = new Set(rows.map((row) => row.id))
  return [...rows, ...buildProviderModels(provider, labels).filter((row) => !listed.has(row.id))]
}

export function buildProviderModelRow(
  provider: SavedProvider,
  id: string,
  name: string,
  description: string,
  badge?: string,
): ModelInfo {
  const contextWindow = provider.modelContextWindows?.[id] ?? provider.modelContextWindows?.[baseModelId(id)]
  const reasoningProfile = resolveModelReasoningProfile(
    id,
    getProviderModelApiFormat(provider, id),
    getProviderModelCapabilityOverride(provider, id),
    getBundledPresetReasoningProviderKind(provider.presetId),
  )
  return {
    id,
    name,
    description,
    context: contextWindow ? formatTokenCount(contextWindow) : '',
    maxOutputTokens: provider.modelMaxOutputTokens?.[id] ?? provider.modelMaxOutputTokens?.[baseModelId(id)],
    supportedReasoningEfforts: [...(reasoningProfile?.supportedReasoningEfforts ?? [])],
    ...(reasoningProfile?.defaultReasoningEffort
      ? { defaultReasoningEffort: reasoningProfile.defaultReasoningEffort }
      : {}),
    ...(badge ? { badge } : {}),
  }
}

function buildProviderChoices(
  providers: SavedProvider[],
  activeId: string | null,
  availableModels: ModelInfo[],
  officialName: string,
  openAIOfficialName: string,
  grokOfficialName: string,
  deepSeekAccountName: string,
  deepSeekAccountModels: ModelMapping,
  labels: Record<ModelSlot, string>,
  officialAccess: ReadonlyMap<string, boolean | undefined>,
  magpieCatalogs: ReadonlyMap<SavedProvider, MagpieModel[]>,
  pairedSources: ReadonlyMap<SavedProvider, PairedProviderAccess<ModelInfo>> | undefined,
  describeMagpieModel: (model: MagpieModel) => string = (model) => model.displayName,
  freeBadge = '',
  nonChatReason = '',
): ModelProviderChoice[] {
  const claudeOfficialModels = activeId === null && availableModels.length > 0
    ? mergeOfficialModels(availableModels)
    : OFFICIAL_MODELS
  const openAIOfficialModels = activeId === OPENAI_OFFICIAL_PROVIDER_ID && availableModels.length > 0
    ? availableModels
    : OPENAI_OFFICIAL_MODELS
  const grokOfficialModels = activeId === GROK_OFFICIAL_PROVIDER_ID && availableModels.length > 0
    ? availableModels
    : GROK_OFFICIAL_MODELS

  const choices: ModelProviderChoice[] = []

  if (officialAccess.get(CLAUDE_OFFICIAL_PROVIDER_ID) === true) {
    choices.push(officialChoices(null, claudeOfficialModels, activeId === null, officialName))
  }
  if (officialAccess.get(OPENAI_OFFICIAL_PROVIDER_ID) === true) {
    choices.push(officialChoices(
      OPENAI_OFFICIAL_PROVIDER_ID,
      openAIOfficialModels,
      activeId === OPENAI_OFFICIAL_PROVIDER_ID,
      openAIOfficialName,
    ))
  }
  if (officialAccess.get(GROK_OFFICIAL_PROVIDER_ID) === true) {
    choices.push(officialChoices(
      GROK_OFFICIAL_PROVIDER_ID,
      grokOfficialModels,
      activeId === GROK_OFFICIAL_PROVIDER_ID,
      grokOfficialName,
    ))
  }
  if (officialAccess.get(DEEPSEEK_ACCOUNT_PROVIDER_ID) === true) {
    choices.push(deepSeekAccountChoice(activeId, deepSeekAccountName, labels, availableModels, deepSeekAccountModels))
  }

  for (const provider of providers) {
    const source = pairedSources?.get(provider)
    const choice = {
      providerId: provider.id,
      providerName: magpieProviderDisplayName(provider),
      isDefault: activeId === provider.id,
    }
    if (pairedSources && !isLegacyKeyedProvider(provider) && source?.auth !== 'ready') {
      choices.push({ ...choice, models: [], availability: source?.auth ?? 'loading' })
      continue
    }
    if (source?.models) {
      const models = source.models.map(model => ({
        ...model,
        description: model.description ?? '',
        context: model.context ?? '',
        ...(provider.presetId === 'echoflowai' ? { badge: freeBadge } : {}),
      }))
      choices.push({ ...choice, models })
      continue
    }
    const magpieCatalog = magpieCatalogs.get(provider)
    const models = magpieCatalog?.length
      ? buildMagpieProviderModels(provider, labels, magpieCatalog, describeMagpieModel)
      : buildProviderModels(provider, labels, freeBadge, nonChatReason, !!pairedSources)
    choices.push({ ...choice, models })
  }

  return choices
}

function modelMatchesSearch(model: ModelInfo, query: string): boolean {
  return [model.id, model.name, model.description, model.badge ?? '']
    .some(value => value.toLocaleLowerCase().includes(query))
}

export const ModelSelector = forwardRef<ModelSelectorHandle, Props>(function ModelSelector(props, ref) {
  // A different host can reuse every id. Retire the picker and its cached account
  // checks together, including pending opens and the effort popover.
  const [connection, setConnection] = useState(0)
  useLayoutEffect(() => subscribeConnection(() => setConnection(value => value + 1)), [])
  return <ModelPicker key={connection} ref={ref} {...props} />
})

const ModelPicker = forwardRef<ModelSelectorHandle, Props>(function ModelPicker({
  value,
  onChange,
  onModelSelected,
  models,
  runtimeChoices,
  ariaLabel,
  describedBy,
  appearance = 'toolbar',
  runtimeSelection: controlledRuntimeSelection,
  onRuntimeSelectionChange,
  runtimeKey,
  lockedProviderId,
  effortEditable = false,
  onEffortChange,
  leadingChoices,
  savedProvidersOnly: onlySaved = false,
  disabled: disabledByCaller = false,
  compact = false,
  fluid = false,
}: Props = {}, selectorRef) {
  const t = useTranslation()
  const [owner] = useState(connectionSignal)
  const defaultRequest = useRef<symbol>()
  const [defaultStatus, setDefaultStatus] = useState<'saving' | TranslationKey>()
  const defaultErrorId = useId()
  const savingDefault = defaultStatus === 'saving'
  const defaultError = savingDefault ? undefined : defaultStatus
  const disabled = disabledByCaller || savingDefault
  const isMobileBrowser = useMobileViewport() && !isDesktopRuntime()
  const workspace = getPhoneWorkspace()
  const isLocalPhone = !!workspace?.projectRoot
  const savedProvidersOnly = isLocalPhone || onlySaved
  const {
    currentModel: storeModel,
    availableModels,
    modelCatalogProviderId,
    effortLevel,
    activeProviderName,
    setModel,
  } = useSettingsStore()
  const {
    providers: savedProviders,
    activeId,
    deepSeekAccountModels,
    hasLoadedProviders,
    isActivating,
    isLoading: providersLoading,
    fetchProviders,
  } = useProviderStore()
  const isPairedPhone = usesPairedProviderApi(savedProviders)
  // The phone receives redacted keys. Settings still needs the unfiltered saved rows.
  const providers = useMemo(() => isLocalPhone
    ? savedProviders.filter(hasPhoneProviderKey)
    : savedProviders, [isLocalPhone, savedProviders])
  const claudeOAuthStatus = useHahaOAuthStore((s) => s.status)
  const fetchClaudeOAuthStatus = useHahaOAuthStore((s) => s.fetchStatus)
  const openAIOAuthStatus = useHahaOpenAIOAuthStore((s) => s.status)
  const fetchOpenAIOAuthStatus = useHahaOpenAIOAuthStore((s) => s.fetchStatus)
  const grokOAuthStatus = useHahaGrokOAuthStore((s) => s.status)
  const fetchGrokOAuthStatus = useHahaGrokOAuthStore((s) => s.fetchStatus)
  const deepSeekOAuthStatus = useHahaDeepSeekOAuthStore((s) => s.status)
  const fetchDeepSeekOAuthStatus = useHahaDeepSeekOAuthStore((s) => s.fetchStatus)
  const fastModeStatus = useChatStore(state => runtimeKey ? state.sessions[runtimeKey]?.fastModeStatus : undefined)
  const runtimeSelection = useSessionRuntimeStore((state) =>
    runtimeKey ? state.selections[runtimeKey] : undefined,
  )
  // A side chat has its own runtime key while its parent owns the active tab.
  const tabId = useTabStore(state => state.activeTabId)
  const [panel, setPanel] = useState<{
    kind: 'pending' | 'models' | 'effort'
    tabId: string | null
    runtimeKey?: string
    lockedProviderId?: string | null
    effortTarget?: RuntimeSelection
  }>()
  const currentPanel = panel && !disabled && panel.tabId === tabId &&
    panel.runtimeKey === runtimeKey && panel.lockedProviderId === lockedProviderId
    ? panel.kind : undefined
  const open = currentPanel === 'models'
  const pendingOpen = currentPanel === 'pending'
  const effortOpen = currentPanel === 'effort'
  const [searchQuery, setSearchQuery] = useState('')
  const [providerRetryTick, setProviderRetryTick] = useState(0)
  const [providerRetryScheduled, setProviderRetryScheduled] = useState(false)
  const [providerLoadError, setProviderLoadError] = useState(false)
  const [oauthStatusCheckSettled, setOauthStatusCheckSettled] = useState(false)
  const [pairedAccess, setPairedAccess] = useState(() => new Map<string, boolean>())
  const ref = useRef<HTMLDivElement>(null)
  const modelButtonRef = useRef<HTMLButtonElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  const requestedProvidersRef = useRef(false)
  const providerRetryAttemptRef = useRef(0)
  const providerRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const requestedOfficialAccessRef = useRef(false)

  const effortLabels: Record<ReasoningEffortLevel, string> = {
    low: t('settings.general.effort.low'),
    medium: t('settings.general.effort.medium'),
    high: t('settings.general.effort.high'),
    xhigh: t('settings.general.effort.xhigh'),
    max: t('settings.general.effort.max'),
  }

  const isControlled = value !== undefined
  const isRuntimeScoped =
    !isControlled &&
    (runtimeKey !== undefined || onRuntimeSelectionChange !== undefined)
  const canEditRuntimeEffort = runtimeKey !== undefined || effortEditable
  const desktopComposer = appearance === 'toolbar' && canEditRuntimeEffort && !isMobileBrowser && !workspace && !fluid

  const clearProviderRetryTimer = useCallback(() => {
    if (providerRetryTimerRef.current !== null) {
      clearTimeout(providerRetryTimerRef.current)
      providerRetryTimerRef.current = null
    }
  }, [])

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearProviderRetryTimer()
    }
  }, [clearProviderRetryTimer])

  const requestProviders = useCallback(() => {
    const current = useProviderStore.getState()
    if (owner.aborted || current.hasLoadedProviders || current.isLoading || requestedProvidersRef.current || providerRetryTimerRef.current !== null) return
    requestedProvidersRef.current = true
    setProviderRetryScheduled(false)
    setProviderLoadError(false)
    let threw = false
    const trackedRequest = Promise.resolve(fetchProviders())
      .catch(() => {
        threw = true
      })
    void trackedRequest.then(() => {
      // The store clears isLoading before this callback can schedule backoff.
      requestedProvidersRef.current = false
      if (!mountedRef.current) return
      const latest = useProviderStore.getState()
      if (latest.isLoading) return
      if (latest.hasLoadedProviders) {
        providerRetryAttemptRef.current = 0
        setProviderLoadError(false)
        return
      }
      const failed = threw || latest.error !== null
      if (!failed) return

      const delayMs = PROVIDER_RETRY_DELAYS_MS[providerRetryAttemptRef.current]
      providerRetryAttemptRef.current += 1
      setProviderLoadError(true)
      if (delayMs === undefined) {
        setPanel(current => current?.kind === 'pending' ? undefined : current)
        return
      }

      setProviderRetryScheduled(true)
      providerRetryTimerRef.current = setTimeout(() => {
        providerRetryTimerRef.current = null
        if (!mountedRef.current) return
        setProviderRetryScheduled(false)
        setProviderRetryTick((tick) => tick + 1)
      }, delayMs)
    })
  }, [fetchProviders, owner])

  useEffect(() => {
    if (hasLoadedProviders) {
      providerRetryAttemptRef.current = 0
      setProviderRetryScheduled(false)
      setProviderLoadError(false)
      clearProviderRetryTimer()
      return
    }
    if (runtimeChoices !== undefined || !isRuntimeScoped || providersLoading ||
      providerRetryAttemptRef.current > PROVIDER_RETRY_DELAYS_MS.length) return
    requestProviders()
  }, [clearProviderRetryTimer, requestProviders, hasLoadedProviders, isRuntimeScoped, providerRetryTick, providersLoading, runtimeChoices])

  const fetchOfficialAccess = useCallback(async () => {
    if (owner.aborted || savedProvidersOnly) return
    requestedOfficialAccessRef.current = true
    if (isPairedPhone) {
      const access = await Promise.all(BUILT_IN_PROVIDER_IDS.map(async id => {
        const status = await providersApi.authStatus(id).catch(() => null)
        return [id, status?.hasAuth === true] as const
      }))
      if (mountedRef.current) setPairedAccess(new Map(access))
      return
    }
    await Promise.allSettled([
      fetchClaudeOAuthStatus(),
      fetchOpenAIOAuthStatus(),
      fetchGrokOAuthStatus(),
      fetchDeepSeekOAuthStatus(),
    ])
    if (mountedRef.current) setOauthStatusCheckSettled(true)
  }, [
    fetchClaudeOAuthStatus,
    fetchDeepSeekOAuthStatus,
    fetchGrokOAuthStatus,
    fetchOpenAIOAuthStatus,
    isPairedPhone,
    owner,
    savedProvidersOnly,
  ])

  const searchRef = useRef<HTMLInputElement>(null)
  const listboxId = useId()
  const [activeKey, setActiveKey] = useState<string | null>(null)

  const closePanel = () => setPanel(undefined)
  const { position: dropdownPosition, closePicker: closeAndRestoreFocus } = usePickerPopover({
    open,
    sheet: isMobileBrowser,
    anchorRef: ref,
    triggerRef: modelButtonRef,
    panelRef: dropdownRef,
    onClose: closePanel,
    align: 'end',
    width: 360,
    margin: 16,
    gap: 8,
    preferredHeight: 180,
    maxHeight: 420,
  })
  // ChatInput restores focus to its composer after a model selection.
  const closePicker = onModelSelected ? closePanel : closeAndRestoreFocus

  // A pending open has no panel for the popover to measure or restore focus from.
  useDismissable({
    open: pendingOpen,
    refs: [ref],
    stopEscapePropagation: true,
    onDismiss: reason => {
      closePanel()
      if (reason === 'escape') modelButtonRef.current?.focus({ preventScroll: true })
    },
  })

  useEffect(() => {
    if (!open) {
      setSearchQuery('')
      setActiveKey(null)
    }
  }, [open])

  const roleLabels = useMemo(
    () => ({
      main: t('settings.providers.mainModel'),
      fable: t('settings.providers.fableModel'),
      haiku: t('settings.providers.haikuModel'),
      sonnet: t('settings.providers.sonnetModel'),
      opus: t('settings.providers.opusModel'),
    }),
    [t],
  )

  const selectableProviders = useMemo(() => savedProvidersOnly
    ? providers.filter(provider => (provider.runtimeKind ?? 'anthropic_compatible') === 'anthropic_compatible')
    : providers, [providers, savedProvidersOnly])
  const [pairedSources, setPairedSources] = useState(() => new Map<SavedProvider, PairedProviderAccess<ModelInfo>>())
  const explicitSelection = controlledRuntimeSelection ?? runtimeSelection
  const selectedId = explicitSelection ? explicitSelection.providerId : activeId
  const selectedSaved = selectableProviders.find(provider => provider.id === selectedId)
  const expectedGrantId = localSiHubGrantId(savedProviders, activeId)
  const expectedRevision = selectedSaved?.id === activeId ? selectedSaved?.editRevision : undefined
  useLayoutEffect(() => {
    defaultRequest.current = undefined
    setDefaultStatus(undefined)
  }, [activeId, availableModels, disabledByCaller, isActivating, isControlled, isRuntimeScoped,
    lockedProviderId, modelCatalogProviderId, selectedSaved, tabId])

  // Resolve the current effort control even before the first open. Opening
  // again rechecks every visible source, including its account binding.
  const checkSelected = !open && canEditRuntimeEffort && selectedSaved && !pairedSources.has(selectedSaved)
    ? selectedSaved : undefined
  useEffect(() => {
    if (!isPairedPhone || !isRuntimeScoped || runtimeChoices !== undefined || (!open && !checkSelected)) return
    let current = true
    setPairedSources(previous => previous.size ? new Map() : previous)
    for (const provider of checkSelected ? [checkSelected] : selectableProviders) {
      if (isLegacyKeyedProvider(provider) || (lockedProviderId !== undefined && provider.id !== lockedProviderId)) continue
      void pairedProviderAccess(provider).catch(() => ({ auth: 'error' as const })).then(access => {
        if (current) setPairedSources(previous => new Map(previous).set(provider, access))
      })
    }
    return () => { current = false }
  }, [isPairedPhone, isRuntimeScoped, runtimeChoices, open, checkSelected, selectableProviders, lockedProviderId])

  const canReadDesktopAccounts = !workspace && !isPairedPhone
  // Keep rows tied to the exact saved record. An edit can change the gateway
  // or credential without changing its ID while a request is still in flight.
  const [magpieCatalogs, setMagpieCatalogs] = useState(() => new Map<SavedProvider, MagpieModel[]>())
  useEffect(() => {
    setMagpieCatalogs(previous => previous.size ? new Map([...previous].filter(([record]) => providers.includes(record))) : previous)
  }, [providers])
  useEffect(() => {
    if (!canReadDesktopAccounts || !open || !isRuntimeScoped || runtimeChoices !== undefined) return
    let active = true
    for (const provider of providers) {
      if (!isMagpieProvider(provider) || (lockedProviderId !== undefined && provider.id !== lockedProviderId)) continue
      void providersApi.magpie(false, provider.id).then(({ models }) => {
        if (active) setMagpieCatalogs(previous => new Map(previous).set(provider, models ?? []))
      }).catch(() => {
        // A failed refresh leaves this record's last catalog or mapped slots visible.
      })
    }
    return () => { active = false }
  }, [canReadDesktopAccounts, open, isRuntimeScoped, runtimeChoices, providers, lockedProviderId])
  const describeMagpieModel = useCallback((model: MagpieModel) => [
    model.displayName,
    model.contextWindow !== undefined
      ? t('settings.providers.magpie.contextTag', { size: formatTokenLimit(model.contextWindow) })
      : model.isGroup ? null : t('settings.providers.magpie.unknownContext'),
    model.reasoningEfforts.length > 0 ? t('settings.providers.magpie.reasoningTag') : null,
  ].filter(Boolean).join(' · '), [t])

  const siHubTarget = isRuntimeScoped ? lockedProviderId : activeId
  const siHubProviders = useMemo(() => {
    if (!canReadDesktopAccounts || isControlled || runtimeChoices !== undefined) return []
    return selectableProviders.filter(provider => provider.credentialSource?.kind === 'echoflowsihub-app-oauth' &&
      (siHubTarget === undefined || provider.id === siHubTarget))
  }, [canReadDesktopAccounts, isControlled, runtimeChoices, selectableProviders, siHubTarget])
  const [siHubCheck, setSiHubCheck] = useState<{
    providers: SavedProvider[]
    panel: typeof panel
    account: EchoFlowSiHubStatus | null
  }>()
  useEffect(() => {
    if (!open || !siHubProviders.length) return
    let active = true
    void echoflowApi.echoflowsihubStatus().catch(() => null).then(account => {
      if (active) setSiHubCheck({ providers: siHubProviders, panel, account })
    })
    return () => { active = false }
  }, [open, panel, siHubProviders])

  // Retain the last confirmed restriction on the closed trigger. Each new
  // opening must verify the exact saved account again before enabling a row.
  const withSiHubAvailability = useMemo(() => {
    const account = siHubCheck?.providers === siHubProviders && (!open || siHubCheck.panel === panel)
      ? siHubCheck.account : undefined
    const verified = account?.loggedIn && account.availableModels ? new Set(account.availableModels) : undefined
    return (model: SelectorModel, providerId: string | null) => {
      const provider = siHubProviders.find(entry => entry.id === providerId)
      if (provider?.credentialSource?.kind !== 'echoflowsihub-app-oauth') return model
      const source = provider.credentialSource
      let reason: TranslationKey | undefined
      if (open && account === undefined) reason = 'common.loading'
      else if (account === null) reason = 'echoflowApiOfficialLogin.loadFailed'
      else if (account && needsSiHubLogin(source, account)) reason = 'echoflowsihub.loginRequired'
      else if (verified?.size === 0) reason = 'echoflowsihub.noModels'
      else if ((verified && !verified.has(model.id)) ||
          (account?.loggedIn && account.requiresModelSelection && !verified) ||
          (isRuntimeScoped && !resolveEchoFlowSiHubFormat(source, model.id))) {
        reason = 'echoflowsihub.modelUnavailable'
      }
      return reason ? { ...model, unavailableReason: t(reason) } : model
    }
  }, [siHubProviders, siHubCheck, open, panel, isRuntimeScoped, t])

  const officialAccess = useMemo(() => {
    if (savedProvidersOnly) return new Map<string, boolean>()
    if (isPairedPhone) return pairedAccess
    return new Map([
      [CLAUDE_OFFICIAL_PROVIDER_ID, claudeOAuthStatus?.loggedIn],
      [OPENAI_OFFICIAL_PROVIDER_ID, openAIOAuthStatus?.loggedIn],
      [GROK_OFFICIAL_PROVIDER_ID, grokOAuthStatus?.loggedIn],
      [DEEPSEEK_ACCOUNT_PROVIDER_ID, deepSeekOAuthStatus?.loggedIn],
    ])
  }, [savedProvidersOnly, isPairedPhone, pairedAccess, claudeOAuthStatus, openAIOAuthStatus, grokOAuthStatus, deepSeekOAuthStatus])

  const providerChoices = useMemo(
    () => [...(leadingChoices ?? []), ...(runtimeChoices ?? buildProviderChoices(
      selectableProviders,
      activeId,
      availableModels,
      t('settings.providers.officialName'),
      t('settings.providers.openaiOfficialName'),
      t('settings.providers.grokOfficialName'),
      t('settings.providers.deepseekAccountName'),
      deepSeekAccountModels,
      roleLabels,
      officialAccess,
      magpieCatalogs,
      isPairedPhone ? pairedSources : undefined,
      describeMagpieModel,
      t('settings.echoflowAPIOfficialLogin.freeTier'),
      t('model.notForChat'),
    ))],
    [
      isPairedPhone,
      pairedSources,
      magpieCatalogs,
      describeMagpieModel,
      leadingChoices,
      runtimeChoices,
      activeId,
      availableModels,
      selectableProviders,
      deepSeekAccountModels,
      roleLabels,
      t,
      officialAccess,
    ],
  )
  const normalizedSearchQuery = searchQuery.trim().toLocaleLowerCase()
  const selectableModels: SelectorModel[] = isControlled && models ? models : availableModels
  const filteredProviderChoices = useMemo(() => {
    const choices = lockedProviderId === undefined ? providerChoices : providerChoices.filter(choice => choice.providerId === lockedProviderId)
    if (!normalizedSearchQuery) return choices

    return choices.flatMap((choice) => {
      const providerMatches = choice.providerName.toLocaleLowerCase().includes(normalizedSearchQuery)
      const models = providerMatches
        ? choice.models
        : choice.models.filter(model => modelMatchesSearch(model, normalizedSearchQuery))
      return models.length > 0 ? [{ ...choice, models }] : []
    })
  }, [normalizedSearchQuery, providerChoices, lockedProviderId])
  const filteredAvailableModels = useMemo(
    () => normalizedSearchQuery
      ? selectableModels.filter(model => modelMatchesSearch(model, normalizedSearchQuery))
      : selectableModels,
    [normalizedSearchQuery, selectableModels],
  )

  const selectedModel = isControlled
    ? selectableModels.find((model) => model.id === value) || null
    : storeModel

  const requestedRuntimeSelection = isRuntimeScoped
    ? explicitSelection ?? resolveDefaultRuntimeSelection(
      activeId,
      activeProviderName,
      providers,
      storeModel?.id,
    )
    : null
  const isLeadingSelection = !!requestedRuntimeSelection && !!leadingChoices?.some(
    (choice) => choice.providerId === requestedRuntimeSelection.providerId,
  )
  const unavailableDraft = workspace && isDraftRuntimeKey(runtimeKey) &&
    requestedRuntimeSelection && hasLoadedProviders &&
    !canUsePhoneDraftProvider(requestedRuntimeSelection.providerId, savedProviders, isLocalPhone)
  const selectedAccount = isPairedPhone && runtimeChoices === undefined && selectedSaved && isAccountCatalog(selectedSaved)
  const resolvedRuntimeSelection = runtimeChoices !== undefined || isLeadingSelection || selectedAccount
    ? requestedRuntimeSelection
    : requestedRuntimeSelection && !unavailableDraft
    ? reconcileRuntimeSelection(requestedRuntimeSelection, {
      providers, activeId, hasLoadedProviders: hasLoadedProviders && lockedProviderId === undefined,
      currentModelId: storeModel?.id,
      defaultEffortLevel: effortLevel,
    })
    : null
  // Preserve explicit choices while official catalogs load. Local runtimes
  // can only restore a choice that's still available on the phone.
  const activeRuntimeSelection = resolvedRuntimeSelection && (
    ((!isLocalPhone || runtimeChoices !== undefined) && (controlledRuntimeSelection || runtimeSelection)) ||
    providerChoices.some((choice) => choice.providerId === resolvedRuntimeSelection.providerId)
  ) ? resolvedRuntimeSelection : null

  const selectedProviderChoice = activeRuntimeSelection
    ? providerChoices.find((choice) => choice.providerId === activeRuntimeSelection.providerId)
      ?? (activeRuntimeSelection.providerId === null
        ? officialChoices(null, mergeOfficialModels(activeId === null ? availableModels : []), activeId === null, t('settings.providers.officialName'))
        : activeRuntimeSelection.providerId === OPENAI_OFFICIAL_PROVIDER_ID
          ? officialChoices(OPENAI_OFFICIAL_PROVIDER_ID, activeId === OPENAI_OFFICIAL_PROVIDER_ID && availableModels.length ? availableModels : OPENAI_OFFICIAL_MODELS, activeId === OPENAI_OFFICIAL_PROVIDER_ID, t('settings.providers.openaiOfficialName'))
          : activeRuntimeSelection.providerId === GROK_OFFICIAL_PROVIDER_ID
            ? officialChoices(GROK_OFFICIAL_PROVIDER_ID, activeId === GROK_OFFICIAL_PROVIDER_ID && availableModels.length ? availableModels : GROK_OFFICIAL_MODELS, activeId === GROK_OFFICIAL_PROVIDER_ID, t('settings.providers.grokOfficialName'))
            : activeRuntimeSelection.providerId === DEEPSEEK_ACCOUNT_PROVIDER_ID
              ? deepSeekAccountChoice(activeId, t('settings.providers.deepseekAccountName'), roleLabels, availableModels, deepSeekAccountModels)
              : null)
    : null

  const selectedRuntimeModel: SelectorModel | null = activeRuntimeSelection
    ? {
      ...(selectedProviderChoice?.models.find((model) => model.id === activeRuntimeSelection.modelId)
        // Account defaults can change their 1M marker without changing the
        // catalog identity. Resolve metadata while retaining the session ID.
        ?? (activeRuntimeSelection.providerId === DEEPSEEK_ACCOUNT_PROVIDER_ID
          ? selectedProviderChoice?.models.find((model) => baseModelId(model.id) === baseModelId(activeRuntimeSelection.modelId))
          : undefined)
        ?? {
          name: activeRuntimeSelection.modelId,
          description: '',
          context: '',
        }),
      id: activeRuntimeSelection.modelId,
    }
    : null

  const providersById = useMemo(() => new Map(providers.map(provider => [provider.id, provider])), [providers])
  const effortSuppressed = (providerId: string | null | undefined, modelId: string) =>
    !!providerId && suppressesModelEffort(providersById.get(providerId), modelId)
  const selectedOfficialId = activeRuntimeSelection?.providerId ?? CLAUDE_OFFICIAL_PROVIDER_ID
  const shownModel = isRuntimeScoped ? selectedRuntimeModel : selectedModel
  const shownProviderId = activeRuntimeSelection ? activeRuntimeSelection.providerId : activeId
  const runtimeProvider = runtimeChoices === undefined && !isLeadingSelection && activeRuntimeSelection?.providerId
    ? providersById.get(activeRuntimeSelection.providerId) : undefined
  const effortTarget = panel?.effortTarget
  const effortTargetChanged = effortTarget && (!runtimeProvider || effortTarget.providerId !== runtimeProvider.id ||
    !matchesProviderIntent(effortTarget, runtimeProvider))
  const checkedModel = shownModel && withSiHubAvailability(shownModel, shownProviderId)
  // Only the previous selection is stale. The same model row remains available for an explicit choice.
  const current = checkedModel && !checkedModel.unavailableReason && runtimeProvider && activeRuntimeSelection &&
    !matchesProviderIntent(activeRuntimeSelection, runtimeProvider)
    ? { ...checkedModel, unavailableReason: t('echoflowsihub.accountChanged') }
    : checkedModel
  const unavailableSelection = current?.unavailableReason || selectedProviderChoice?.availability ||
    (isPairedPhone && runtimeChoices === undefined && officialAccess.get(selectedOfficialId) === false) ||
    (selectedAccount && !selectedProviderChoice?.models.some(model => model.id === selectedRuntimeModel?.id))
  const runtimeEffortSuppressedByProvider = unavailableSelection ||
    effortSuppressed(activeRuntimeSelection?.providerId, selectedRuntimeModel?.id ?? '')

  // 冷启动时先确认官方服务商可用性，避免在状态未就绪时闪现配置入口。
  const shouldFetchAccessForColdStart = Boolean(
    isRuntimeScoped &&
    runtimeChoices === undefined &&
    !savedProvidersOnly &&
    hasLoadedProviders &&
    !providersLoading &&
    !activeRuntimeSelection &&
    providerChoices.length === 0 &&
    BUILT_IN_PROVIDER_IDS.every(id => officialAccess.get(id) === undefined),
  )

  const officialCheckReady = savedProvidersOnly || oauthStatusCheckSettled ||
    BUILT_IN_PROVIDER_IDS.every(id => officialAccess.get(id) !== undefined)
  const checkAccessBeforeOpen = pendingOpen && hasLoadedProviders && !providersLoading && !providers.length && !officialCheckReady

  useEffect(() => {
    if (runtimeChoices !== undefined || !isRuntimeScoped || requestedOfficialAccessRef.current) return
    if (!open && !shouldFetchAccessForColdStart && !checkAccessBeforeOpen) return
    void fetchOfficialAccess()
  }, [fetchOfficialAccess, isRuntimeScoped, open, runtimeChoices, shouldFetchAccessForColdStart, checkAccessBeforeOpen])

  const providerChecksComplete =
    runtimeChoices !== undefined ||
    (hasLoadedProviders && !providersLoading && officialCheckReady)
  const isCheckingProviders =
    isRuntimeScoped &&
    runtimeChoices === undefined &&
    !activeRuntimeSelection &&
    (
      providersLoading ||
      providerRetryScheduled ||
      (!hasLoadedProviders && !providerLoadError) ||
      (providerChoices.length === 0 && !officialCheckReady)
    )
  const needsProviderConfiguration =
    isRuntimeScoped &&
    !activeRuntimeSelection &&
    providerChoices.length === 0 &&
    providerChecksComplete
  const buttonModelLabel = isRuntimeScoped
    ? selectedRuntimeModel?.name
      ?? (
        isCheckingProviders
          ? t('common.loading')
          : needsProviderConfiguration
            ? t(workspace ? 'model.configuration' : 'model.configureProvider')
            : t('model.selectModel')
      )
    : selectedModel?.name ?? t('model.selectModel')
  const buttonProviderLabel = isRuntimeScoped
    ? selectedProviderChoice?.providerName ?? null
    : null
  const runtimeEffortOptions = catalogEfforts(selectedRuntimeModel?.supportedReasoningEfforts)
  const requestedRuntimeEffort = activeRuntimeSelection?.effortLevel ?? effortLevel
  const selectedRuntimeEffort = selectedRuntimeModel && !runtimeEffortSuppressedByProvider
    ? resolveCatalogEffort(runtimeEffortOptions, selectedRuntimeModel.defaultReasoningEffort, requestedRuntimeEffort)
    : undefined
  // A controlled runtime without an effort launches on the model's own
  // default, which the global composer default must not pose as.
  const runtimeEffortUnset = runtimeKey === undefined &&
    controlledRuntimeSelection !== undefined &&
    controlledRuntimeSelection.effortLevel === undefined
  const showClaudeModes = runtimeKey !== undefined && activeRuntimeSelection?.providerId === null && lockedProviderId === undefined
  const ultracode = showClaudeModes && activeRuntimeSelection?.ultracode === true
  const runtimeEffortLabel = ultracode ? 'Ultracode' : selectedRuntimeEffort
    ? runtimeEffortUnset ? t('model.effortUnset') : effortLabels[selectedRuntimeEffort]
    : undefined
  const showEffortPill = canEditRuntimeEffort && !!selectedRuntimeEffort && runtimeEffortOptions.length > 0
  const showOpenAIFastMode = activeRuntimeSelection?.providerId === OPENAI_OFFICIAL_PROVIDER_ID && lockedProviderId === undefined

  const fastLabel = showClaudeModes ? 'Claude Fast' : t('model.openAIFastMode')
  const fastEnabled = showClaudeModes ? activeRuntimeSelection?.claudeFastMode === true
    : showOpenAIFastMode && activeRuntimeSelection?.openAIFastMode === true

  const navigateToProviderSettings = useCallback(() => {
    setPanel(undefined)
    useUIStore.getState().setPendingSettingsTab('providers')
    useTabStore.getState().openTab(SETTINGS_TAB_ID, t('sidebar.settings'), 'settings')
  }, [t])

  const openSelector = useCallback(() => {
    if (owner.aborted || disabled || tabId !== useTabStore.getState().activeTabId) return
    const pending = isRuntimeScoped && runtimeChoices === undefined && !providerChoices.length
    setPanel({ kind: pending ? 'pending' : 'models', tabId, runtimeKey, lockedProviderId })
    if (pending) requestProviders()
  }, [disabled, isRuntimeScoped, lockedProviderId, owner, providerChoices.length, requestProviders, runtimeChoices, runtimeKey, tabId])

  useEffect(() => {
    if (!panel) return
    if (owner.aborted || !currentPanel || panel.tabId !== useTabStore.getState().activeTabId ||
        (currentPanel === 'effort' && (!showEffortPill || effortTargetChanged))) {
      setPanel(undefined)
      return
    }
    if (currentPanel !== 'pending') return
    if (!isRuntimeScoped || runtimeChoices !== undefined) {
      setPanel(undefined)
      return
    }
    if (!hasLoadedProviders || providersLoading) return
    if (providerChoices.length || providers.length) {
      setPanel({ ...panel, kind: 'models' })
    } else if (officialCheckReady) {
      navigateToProviderSettings()
    }
  }, [panel, currentPanel, owner, showEffortPill, effortTargetChanged, isRuntimeScoped, runtimeChoices, hasLoadedProviders,
    providersLoading, providerChoices.length, providers.length, officialCheckReady, navigateToProviderSettings])

  useImperativeHandle(selectorRef, () => ({
    open: openSelector,
  }), [openSelector])

  // A tab change can arrive before React has committed the next composer.
  const canCommit = (kind: 'models' | 'effort') =>
    !owner.aborted && mountedRef.current && currentPanel === kind && tabId === useTabStore.getState().activeTabId

  const handleRuntimeSelect = (selection: RuntimeSelection) => {
    if (lockedProviderId !== undefined && selection.providerId !== lockedProviderId) return
    const provider = providers.find((entry) => entry.id === selection.providerId)
    const isLeadingChoice = !!leadingChoices?.some((choice) => choice.providerId === selection.providerId)
    const normalizedSelection = runtimeChoices !== undefined || isLeadingChoice ? selection : normalizeRuntimeSelection(
      selection,
      provider?.apiFormat,
      provider ? getBundledPresetReasoningProviderKind(provider.presetId) : undefined,
      { provider },
    )
    if (lockedProviderId !== undefined) normalizedSelection.effortLevel = activeRuntimeSelection?.effortLevel
    onRuntimeSelectionChange?.(normalizedSelection)
    if (runtimeKey && !owner.aborted) {
      useSessionRuntimeStore.getState().setSelection(runtimeKey, normalizedSelection)
      if (!isDraftRuntimeKey(runtimeKey)) {
        useChatStore.getState().setSessionRuntime(runtimeKey, normalizedSelection)
      }
    }
    if (open) closePicker()
  }

  const openEffortPanel = () => {
    // An implicit default has no stored selection yet. Pin it only for this interaction.
    let target: RuntimeSelection | undefined
    if (runtimeProvider && activeRuntimeSelection) {
      target = inheritProviderIntent(activeRuntimeSelection, { ...activeRuntimeSelection })
      bindProviderSelection(target, runtimeProvider)
    }
    setPanel({ kind: 'effort', tabId, runtimeKey, lockedProviderId, effortTarget: target })
  }

  const handleRuntimeEffortSelect = (level: ReasoningEffortLevel) => {
    if (!canCommit('effort') || !activeRuntimeSelection || lockedProviderId !== undefined) return
    // A provider refresh can land between rendering the slider and committing its next step.
    if (effortTarget) {
      const latest = useProviderStore.getState().providers.find(provider => provider.id === effortTarget.providerId)
      if (!latest || !matchesProviderIntent(effortTarget, latest)) return
    }
    if (onEffortChange) {
      onEffortChange(level)
      return
    }
    handleRuntimeSelect(inheritProviderIntent(effortTarget ?? activeRuntimeSelection, {
      ...activeRuntimeSelection,
      effortLevel: level,
      ...(ultracode ? { ultracode: false } : {}),
    }))
  }

  const handleFastModeChange = (enabled: boolean) => {
    if (!canCommit('effort') || !activeRuntimeSelection) return
    if (showOpenAIFastMode) handleRuntimeSelect({ ...activeRuntimeSelection, openAIFastMode: enabled })
    if (showClaudeModes) handleRuntimeSelect({ ...activeRuntimeSelection, claudeFastMode: enabled })
  }

  const describeModel = (model: SelectorModel, providerId?: string | null) => [
    model.context && t('model.contextLimit', { size: model.context }),
    model.maxOutputTokens && t('model.outputLimit', { size: model.maxOutputTokens }),
    model.supportedReasoningEfforts?.length && !model.unavailableReason && !effortSuppressed(providerId, model.id)
      ? t('model.effortLevels', { levels: catalogEfforts(model.supportedReasoningEfforts).map(level => effortLabels[level]).join(' / ') })
      : null,
    model.unavailableReason && t('model.unavailable', { reason: model.unavailableReason }),
  ].filter(Boolean).join(' · ')

  const sourceLabel = buttonProviderLabel ?? (!isRuntimeScoped && !models ? activeProviderName : null)
  const summary = [
    sourceLabel, buttonModelLabel, current?.description,
    current && describeModel(current, activeRuntimeSelection?.providerId),
  ].filter(Boolean).join(' · ')

  const groups = useMemo(() => {
    if (!open) return []
    const choices = isRuntimeScoped ? filteredProviderChoices : [null]
    return choices.map((choice, groupIndex) => ({
      choice,
      rows: (choice?.models ?? filteredAvailableModels).map((model, index) => ({
        model: withSiHubAvailability(model, choice ? choice.providerId : activeId),
        choice,
        key: JSON.stringify([choice?.providerId, model.id]),
        id: `${listboxId}-${groupIndex}-${index}`,
      })),
    }))
  }, [open, filteredProviderChoices, filteredAvailableModels, isRuntimeScoped, listboxId, withSiHubAvailability, activeId])
  const enabledRows = groups.flatMap(group => group.rows.filter(row => !row.model.unavailableReason))
  const activeIndex = enabledRows.findIndex(row => row.key === activeKey)
  const activeOptionId = enabledRows[activeIndex]?.id

  useEffect(() => {
    if (activeOptionId) document.getElementById(activeOptionId)?.scrollIntoView?.({ block: 'nearest' })
    else setActiveKey(null)
  }, [activeOptionId])

  async function saveDefaultModel(modelId: string) {
    if (defaultRequest.current) return
    const request = Symbol()
    defaultRequest.current = request
    const isCurrent = () => {
      const state = useProviderStore.getState()
      const settings = useSettingsStore.getState()
      return !owner.aborted && mountedRef.current && defaultRequest.current === request &&
        tabId === useTabStore.getState().activeTabId && state.activeId === activeId && !state.isActivating &&
        (!selectedSaved || state.providers.includes(selectedSaved)) &&
        settings.availableModels === availableModels && settings.modelCatalogProviderId === modelCatalogProviderId
    }
    let failure: TranslationKey | undefined
    let dispatched = false
    try {
      if (!isCurrent()) return
      setDefaultStatus('saving')
      if (lockedProviderId !== undefined) {
        if (lockedProviderId !== activeId || (modelCatalogProviderId !== undefined && modelCatalogProviderId !== activeId)) {
          failure = 'model.configurationApplyFailed'
          return
        }
        // A projected account's grant lives in the active catalog. Other sources
        // need the catalog read after the credential check, in case the host switched.
        let catalogRequest: ReturnType<typeof modelsApi.list> | undefined
        const readCatalog = () => {
          catalogRequest ??= modelsApi.list()
          return catalogRequest
        }
        const provider = selectedSaved ?? { id: activeId ?? CLAUDE_OFFICIAL_PROVIDER_ID }
        const access = await readPairedProviderAccess(provider, providersApi.authStatus, readCatalog)
        if (!isCurrent()) return
        if (!canUsePairedModel(provider, access, modelId)) {
          failure = access.auth === 'missing' ? 'settings.providers.credentialMissing' : 'model.configurationApplyFailed'
          return
        }
        const catalog = await readCatalog()
        if (!isCurrent()) return
        const catalogId = catalog.provider === null ? null : catalog.provider.id
        if (catalogId !== lockedProviderId || !catalog.models.some(model => model.id === modelId)) {
          failure = 'model.configurationApplyFailed'
          return
        }
      }

      dispatched = true
      if (expectedRevision !== undefined) await setModel(modelId, activeId, expectedGrantId, expectedRevision)
      else if (expectedGrantId !== undefined) await setModel(modelId, activeId, expectedGrantId)
      else if (lockedProviderId === undefined) await setModel(modelId)
      else await setModel(modelId, lockedProviderId)
      if (lockedProviderId !== undefined && useSettingsStore.getState().currentModel?.id !== modelId) {
        failure = 'model.configurationUnconfirmed'
      }
    } catch (error) {
      if (owner.aborted) return
      if (error instanceof ModelWriteConflictError) {
        // setModel already reconciled the host. That refresh can replace this field.
        useUIStore.getState().addToast({ type: 'error', message: t('model.configurationApplyFailed') })
      } else {
        failure = dispatched ? 'model.configurationUnconfirmed' : 'publicAccess.genericError'
      }
    } finally {
      if (defaultRequest.current === request) {
        if (mountedRef.current && !owner.aborted) setDefaultStatus(isCurrent() ? failure : undefined)
        defaultRequest.current = undefined
      }
    }
  }

  const selectRow = ({ model, choice }: typeof enabledRows[number]) => {
    if (!canCommit('models') || model.unavailableReason) return
    if (!choice) {
      if (isControlled) onChange?.(model.id)
      else void saveDefaultModel(model.id)
      closePicker()
      onModelSelected?.()
      return
    }
    const supported = catalogEfforts(model.supportedReasoningEfforts)
    const nextEffort = effortSuppressed(choice.providerId, model.id) ? undefined
      : resolveCatalogEffort(supported, model.defaultReasoningEffort, activeRuntimeSelection?.effortLevel, effortLevel)
    handleRuntimeSelect({
      providerId: choice.providerId,
      modelId: model.id,
      ...(nextEffort ? { effortLevel: nextEffort } : {}),
      ...(choice.providerId === null && showClaudeModes ? {
        ...(activeRuntimeSelection?.claudeFastMode !== undefined && supportsClaudeFast(model.id)
          ? { claudeFastMode: activeRuntimeSelection.claudeFastMode } : {}),
        ...(activeRuntimeSelection?.ultracode !== undefined && supportsClaudeXHigh(model.id)
          ? { ultracode: activeRuntimeSelection.ultracode } : {}),
      } : {}),
      ...(choice.providerId === OPENAI_OFFICIAL_PROVIDER_ID &&
        activeRuntimeSelection?.providerId === OPENAI_OFFICIAL_PROVIDER_ID &&
        activeRuntimeSelection.openAIFastMode !== undefined
        ? { openAIFastMode: activeRuntimeSelection.openAIFastMode }
        : {}),
    })
    onModelSelected?.()
  }

  const handleSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
    const count = enabledRows.length
    let nextIndex: number
    switch (event.key) {
      case 'Enter': {
        event.preventDefault()
        const row = enabledRows[activeIndex]
        if (row) selectRow(row)
        return
      }
      case 'ArrowDown':
        nextIndex = activeIndex + 1
        break
      case 'ArrowUp':
        nextIndex = activeIndex <= 0 ? count - 1 : activeIndex - 1
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = count - 1
        break
      default:
        return
    }
    event.preventDefault()
    if (count) setActiveKey(enabledRows[nextIndex % count]!.key)
  }

  const searchField = (
    <SearchField
      ref={searchRef}
      value={searchQuery}
      onChange={query => {
        setSearchQuery(query)
        setActiveKey(null)
      }}
      onClear={() => searchRef.current?.focus()}
      controlsId={listboxId}
      activeDescendantId={activeOptionId}
      onKeyDown={handleSearchKey}
      label={t('model.searchPlaceholder')}
      placeholder={t('model.searchPlaceholder')}
      clearLabel={t('model.clearSearch')}
      size={isMobileBrowser ? 'xl' : 'md'}
      autoFocus={!isMobileBrowser}
    />
  )

  const dropdownContent = (
    <>
      {/* The header stays OUTSIDE the scroll region: a sticky header inside
          `overflow-y-auto` depends on the engine compositing it above the
          scrolling layer, and on the desktop shell scrolled items paint
          through it (and above the panel edge). As a sibling above the
          scrollport, the list is hard-clipped below the header instead. */}
      {!isMobileBrowser && (
        <div className="flex-none border-b border-[var(--color-border)] px-1 pb-1.5">
          <div className={COMPOSER_MENU_SECTION}>
            {t('model.configuration')}
          </div>
          {searchField}
        </div>
      )}
      <div className={`overflow-y-auto ${isMobileBrowser ? 'p-1' : 'min-h-0 flex-1 p-1'}`}>
        {(groups.length === 0 || (!isRuntimeScoped && !filteredAvailableModels.length)) && (
          <div
            role="status"
            className={`flex items-center justify-center px-4 text-center text-[13px] text-[var(--color-text-tertiary)] ${isMobileBrowser ? 'min-h-28' : 'min-h-24'}`}
          >
            {t('model.noMatches')}
          </div>
        )}

        <div role="listbox" id={listboxId} aria-label={t('model.configuration')} className="space-y-1">
          {groups.map(({ choice, rows }) => (
            <div
              key={JSON.stringify(choice?.providerId ?? null)}
              role={choice ? 'group' : undefined}
              aria-label={choice?.providerName}
              className="space-y-px"
            >
              {choice && (
                <div aria-hidden="true" className={`flex items-center justify-between gap-2 ${COMPOSER_MENU_SECTION}`}>
                  <span className="truncate">{choice.providerName}</span>
                  {choice.isDefault && (
                    <span className="flex-shrink-0 font-normal">{t('settings.providers.default')}</span>
                  )}
                </div>
              )}
              {choice && rows.length === 0 && (
                <div role="option" aria-disabled="true" className={COMPOSER_MENU_ITEM}>
                  {choice.availability === 'loading' ? t('common.loading')
                    : choice.availability === 'missing' ? t('settings.providers.credentialMissing')
                    : choice.availability === 'error' ? t('echoflowsihub.catalogFailed')
                    : t('model.noConfiguredModels')}
                </div>
              )}
              {rows.map(row => {
                const { model } = row
                const isSelected = choice
                  ? activeRuntimeSelection?.providerId === choice.providerId && activeRuntimeSelection.modelId === model.id
                  : model.id === selectedModel?.id
                const details = describeModel(model, choice?.providerId)
                return (
                  <button
                    type="button"
                    role="option"
                    key={row.key}
                    id={row.id}
                    tabIndex={-1}
                    disabled={disabled || !!model.unavailableReason}
                    aria-disabled={disabled || !!model.unavailableReason}
                    aria-selected={isSelected}
                    aria-describedby={details ? `${row.id}-details` : undefined}
                    aria-current={isSelected || undefined}
                    onClick={() => selectRow(row)}
                    className={`${COMPOSER_MENU_ITEM} ${isMobileBrowser ? 'min-h-[56px] py-3' : ''} ${isSelected ? COMPOSER_MENU_ITEM_ACTIVE : ''} ${row.id === activeOptionId ? 'ring-2 ring-inset ring-[var(--color-border-focus)]' : ''}`}
                  >
                    <div className="grid min-w-0 flex-1 gap-px">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate font-mono text-[13px] text-[var(--color-text-primary)]">
                          {model.name}
                        </span>
                        {model.badge && (
                          <Badge tone="success" size="xs" className="flex-shrink-0">
                            {model.badge}
                          </Badge>
                        )}
                      </div>
                      {model.description && (
                        <div className={`truncate text-xs text-[var(--color-text-tertiary)] ${choice ? 'pr-[6px]' : ''}`}>
                          {model.description}
                        </div>
                      )}
                      {details && (
                        <div id={`${row.id}-details`} className="break-words text-xs text-[var(--color-text-secondary)]">
                          {details}
                        </div>
                      )}
                    </div>

                    {isSelected && (
                      <Check aria-hidden="true" size={14} strokeWidth={2} className="flex-shrink-0 text-[var(--color-brand)]" />
                    )}
                  </button>
                )
              })}
            </div>
          ))}
        </div>
      </div>

    </>
  )

  const dropdown = open && (isMobileBrowser || dropdownPosition)
    ? isMobileBrowser ? (
      <MobileBottomSheet
        open={open}
        onClose={closePanel}
        title={t('model.configuration')}
        closeLabel={t('tabs.close')}
        ariaLabel={t('model.configuration')}
        headerExtra={searchField}
        contentClassName="p-1"
        panelRef={dropdownRef}
        testId="model-selector-dropdown"
      >
        {dropdownContent}
      </MobileBottomSheet>
    ) : createPortal(
      <div
        ref={dropdownRef}
        data-testid="model-selector-dropdown"
        className="fixed z-[var(--z-dropdown)] flex flex-col overflow-hidden rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] shadow-[var(--shadow-dropdown)]"
        style={dropdownPosition ?? undefined}
      >
        {dropdownContent}
      </div>,
      document.body,
    )
    : null

  return (
    <div
      data-testid="model-selector-shell"
      className={`relative min-w-0 ${appearance === 'field' ? 'flex-1' : fluid ? 'shrink' : desktopComposer ? 'composer-model' : 'shrink-0'}`}
    >
      {/* On the phone composer this sits between two 44px buttons and opens a
          bottom sheet, so both halves stretch to the same 44px touch target
          `PermissionModeSelector` uses; `compact` alone would also shrink the
          desktop composer, which narrows for the right panel, not for touch. */}
      <div
        ref={ref}
        className={`flex min-w-0 items-stretch transition-colors ${
          appearance === 'field'
            ? 'h-10 w-full rounded-[var(--radius-md)] border border-[var(--color-outline)] bg-[var(--color-surface)] shadow-[var(--shadow-control-lift)] hover:border-[var(--color-border-strong)]'
            : `h-7 rounded-[var(--radius-md)] hover:bg-[var(--color-surface-hover)] ${desktopComposer ? 'ring-1 ring-inset ring-[var(--color-border)]' : ''} ${open || effortOpen ? 'bg-[var(--color-surface-hover)]' : desktopComposer ? 'bg-[var(--color-surface-container-low)]' : ''}`
        } ${isMobileBrowser ? 'min-h-11' : ''} ${fluid ? 'w-full' : ''} ${disabled ? 'opacity-50' : ''}`}
      >
        <button
          ref={modelButtonRef}
          type="button"
          aria-expanded={open}
          onClick={() => {
            if (disabled) return
            if (open) {
              closePanel()
              return
            }
            openSelector()
          }}
          disabled={disabled}
          aria-label={ariaLabel ?? (buttonProviderLabel ? `${buttonModelLabel}, ${buttonProviderLabel}` : buttonModelLabel)}
          aria-haspopup="listbox"
          aria-controls={open ? listboxId : undefined}
          aria-describedby={[describedBy, defaultError && defaultErrorId].filter(Boolean).join(' ') || undefined}
          aria-busy={savingDefault || undefined}
          title={summary}
          // `focus-visible:rounded-*` restores the other pair of corners while
          // focused. The ring traces `border-radius`, so on the half-rounded
          // halves of this segmented control it otherwise drew a box that was
          // rounded down one side and square down the other.
          className={`flex min-w-0 items-center gap-1.5 text-xs text-[var(--color-text-secondary)] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] disabled:cursor-not-allowed ${
            appearance === 'field'
              ? `h-full min-w-0 flex-1 px-3 text-left ${showEffortPill ? 'rounded-l-[var(--radius-md)] focus-visible:rounded-[var(--radius-md)]' : 'rounded-[var(--radius-md)]'}`
              : `rounded-l-[var(--radius-sm)] focus-visible:rounded-[var(--radius-sm)] pl-2 ${fluid ? 'flex-1' : ''} ${compact ? 'max-w-[112px]' : 'max-w-[220px]'} ${showEffortPill ? 'pr-1' : 'rounded-r-[var(--radius-sm)] pr-1.5'}`
          }`}
        >
          <span className={`${appearance === 'field' ? 'text-[13px]' : 'text-xs'} min-w-0 flex-1 truncate text-[var(--color-text-primary)]`}>
            {buttonModelLabel}
          </span>
          {(appearance === 'field' || !canEditRuntimeEffort) && !compact && buttonProviderLabel && (
            <span className="max-w-[108px] flex-shrink-0 truncate text-[11px] text-[var(--color-text-tertiary)]">
              {buttonProviderLabel}
            </span>
          )}
          {needsProviderConfiguration
            ? <ArrowRight aria-hidden="true" size={appearance === 'field' ? 16 : 12} strokeWidth={2} className="flex-shrink-0 text-[var(--color-text-tertiary)]" />
            : !showEffortPill && <ChevronDown aria-hidden="true" size={appearance === 'field' ? 16 : 12} strokeWidth={2} className="flex-shrink-0 text-[var(--color-text-tertiary)]" />}
        </button>

        {showEffortPill && selectedRuntimeEffort && (
          <ReasoningEffortPopover
            open={effortOpen}
            onOpenChange={(nextOpen) => {
              if (nextOpen) openEffortPanel()
              else if (effortOpen) closePanel()
            }}
            options={runtimeEffortOptions}
            value={ultracode ? 'xhigh' : runtimeEffortUnset ? null : selectedRuntimeEffort}
            labels={effortLabels}
            ariaLabel={t('model.effort')}
            onChange={handleRuntimeEffortSelect}
            fastMode={fastEnabled}
            fastModeStatus={fastModeStatus}
            onFastModeChange={showOpenAIFastMode || showClaudeModes ? handleFastModeChange : undefined}
            {...(showClaudeModes && activeRuntimeSelection ? {
              claudeModel: activeRuntimeSelection.modelId,
              ultracode,
              onUltracodeChange: (enabled: boolean) => {
                if (canCommit('effort')) handleRuntimeSelect({ ...activeRuntimeSelection, ultracode: enabled })
              },
            } : {})}
          >
            <button
              type="button"
              disabled={disabled || lockedProviderId !== undefined}
              aria-label={`${t('model.effort')}: ${runtimeEffortLabel}${fastEnabled ? ` · ${fastLabel}` : ''}`}
              // The effort rides on the model name as a small sunken pill; the
              // chevron moves here so the pair reads "model · effort ⌄".
              className={`flex shrink-0 items-center gap-1 pl-0.5 text-[var(--color-text-tertiary)] outline-none transition-colors hover:text-[var(--color-text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] disabled:cursor-not-allowed ${
                appearance === 'field'
                  ? 'rounded-r-[var(--radius-md)] pr-2.5 focus-visible:rounded-[var(--radius-md)]'
                  : 'rounded-r-[var(--radius-sm)] pr-1.5 focus-visible:rounded-[var(--radius-sm)]'
              }`}
            >
              <span className="inline-flex h-[18px] items-center rounded-full bg-[var(--color-surface-container)] px-1.5 text-[11px]">
                {runtimeEffortLabel}
              </span>
              {fastEnabled && (
                <span className="text-[11px] text-[var(--color-text-secondary)]">{fastLabel}</span>
              )}
              <ChevronDown aria-hidden="true" size={12} strokeWidth={2} className="flex-shrink-0" />
            </button>
          </ReasoningEffortPopover>
        )}
      </div>
      {dropdown}
      {defaultError && (
        <p id={defaultErrorId} role="alert" className="mt-1 text-xs text-[var(--color-error)]">{t(defaultError)}</p>
      )}
    </div>
  )
})
