import { supportsClaudeFast, supportsClaudeXHigh } from '../../../../src/shared/runtimeModes'
import { mappedProviderModels, type ModelSlot } from '../../../../src/shared/providerModelSlots'
import { formatTokenCount } from '@/lib/formatTokenCount'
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
  OPENAI_OFFICIAL_MODELS,
  OPENAI_OFFICIAL_PROVIDER_ID,
} from '../../constants/openaiOfficialProvider'
import { useTranslation } from '../../i18n'
import { useChatStore } from '../../stores/chatStore'
import { useProviderStore } from '../../stores/providerStore'
import { echoflowApi, type EchoFlowSiHubStatus } from '@/api/echoflow'
import { providersApi } from '@/api/providers'
import { needsSiHubLogin } from '@/lib/providerModels'
import { formatTokenLimit, isMagpieProvider, magpieProviderDisplayName } from '../../stores/magpieStore'
import { DRAFT_RUNTIME_SELECTION_KEY, useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'
import { useSettingsStore } from '../../stores/settingsStore'
import type { MagpieModel, ModelMapping, SavedProvider } from '../../types/provider'
import type { RuntimeSelection } from '../../types/runtime'
import type { ModelInfo, ReasoningEffortLevel } from '../../types/settings'
import { useDismissable } from '@/hooks/useDismissable'
import { useMobileViewport } from '../../hooks/useMobileViewport'
import { isDesktopRuntime } from '../../lib/desktopRuntime'
import {
  getProviderModelApiFormat,
  getProviderModelCapabilityOverride,
  normalizeRuntimeSelection,
  reconcileRuntimeSelection,
  resolveDefaultRuntimeSelection,
} from '../../lib/runtimeSelection'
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
import {
  isOpenAIReasoningModel,
  isModelReasoningEffort,
  normalizeModelReasoningEffort,
  resolveModelReasoningProfile,
} from '../../../../src/shared/modelReasoning'

type SelectorModel = ModelInfo & { unavailableReason?: string }

export type ModelProviderChoice = {
  providerId: string | null
  providerName: string
  isDefault: boolean
  models: SelectorModel[]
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

type DropdownPosition = {
  top: number | undefined
  bottom: number | undefined
  left: number
  width: number
  maxHeight: number
}

const DROPDOWN_WIDTH = 360
const DROPDOWN_GAP = 8
const VIEWPORT_MARGIN = 16
const DROPDOWN_MAX_HEIGHT = 420
const DROPDOWN_MIN_HEIGHT = 180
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
): SelectorModel[] {
  const { byId } = mappedProviderModels(provider, slot => labels[slot])

  if (provider.credentialSource?.kind === 'echoflowsihub-app-oauth') {
    for (const { id } of provider.credentialSource.models) {
      if (!byId.has(id)) byId.set(id, { id, labels: [] })
    }
  }
  // A free provider maps all four slots to one model, so its other free rows
  // reach the picker through the authoritative catalog captured at configuration
  // time. Older records may have a narrower chatFreeModels compatibility field.
  if (provider.credentialSource?.kind === 'echoflow-main-free') {
    for (const id of provider.credentialSource.freeModels) {
      if (!byId.has(id)) byId.set(id, { id, labels: [] })
    }
  }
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

function buildProviderModelRow(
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
  claudeOfficialLoggedIn: boolean,
  openAIOfficialLoggedIn: boolean,
  grokOfficialLoggedIn: boolean,
  deepSeekAccountLoggedIn: boolean,
  magpieCatalogs: ReadonlyMap<SavedProvider, MagpieModel[]>,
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

  if (claudeOfficialLoggedIn) {
    choices.push(officialChoices(null, claudeOfficialModels, activeId === null, officialName))
  }
  if (openAIOfficialLoggedIn) {
    choices.push(officialChoices(
      OPENAI_OFFICIAL_PROVIDER_ID,
      openAIOfficialModels,
      activeId === OPENAI_OFFICIAL_PROVIDER_ID,
      openAIOfficialName,
    ))
  }
  if (grokOfficialLoggedIn) {
    choices.push(officialChoices(
      GROK_OFFICIAL_PROVIDER_ID,
      grokOfficialModels,
      activeId === GROK_OFFICIAL_PROVIDER_ID,
      grokOfficialName,
    ))
  }
  if (deepSeekAccountLoggedIn) {
    choices.push(deepSeekAccountChoice(activeId, deepSeekAccountName, labels, availableModels, deepSeekAccountModels))
  }

  for (const provider of providers) {
    const magpieCatalog = magpieCatalogs.get(provider)
    choices.push({
      providerId: provider.id,
      providerName: magpieProviderDisplayName(provider),
      isDefault: activeId === provider.id,
      models: magpieCatalog?.length
        ? buildMagpieProviderModels(provider, labels, magpieCatalog, describeMagpieModel)
        : buildProviderModels(provider, labels, freeBadge, nonChatReason),
    })
  }

  return choices
}

function modelMatchesSearch(model: ModelInfo, query: string): boolean {
  return [model.id, model.name, model.description, model.badge ?? '']
    .some(value => value.toLocaleLowerCase().includes(query))
}

export const ModelSelector = forwardRef<ModelSelectorHandle, Props>(function ModelSelector({
  value,
  onChange,
  onModelSelected,
  models,
  runtimeChoices,
  ariaLabel,
  appearance = 'toolbar',
  runtimeSelection: controlledRuntimeSelection,
  onRuntimeSelectionChange,
  runtimeKey,
  lockedProviderId,
  effortEditable = false,
  onEffortChange,
  leadingChoices,
  savedProvidersOnly = false,
  disabled = false,
  compact = false,
  fluid = false,
}: Props = {}, selectorRef) {
  const t = useTranslation()
  const isMobileBrowser = useMobileViewport() && !isDesktopRuntime()
  const {
    currentModel: storeModel,
    availableModels,
    effortLevel,
    activeProviderName,
    setModel,
  } = useSettingsStore()
  const {
    providers,
    activeId,
    deepSeekAccountModels,
    hasLoadedProviders,
    isLoading: providersLoading,
    fetchProviders,
  } = useProviderStore()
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
  const [open, setOpen] = useState(false)
  const [pendingOpen, setPendingOpen] = useState<{ runtimeKey?: string; lockedProviderId?: string | null }>()
  const [effortOpen, setEffortOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [dropdownPosition, setDropdownPosition] = useState<DropdownPosition | null>(null)
  const [providerRetryTick, setProviderRetryTick] = useState(0)
  const [providerRetryScheduled, setProviderRetryScheduled] = useState(false)
  const [providerLoadError, setProviderLoadError] = useState(false)
  const [oauthStatusCheckSettled, setOauthStatusCheckSettled] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const effortButtonRef = useRef<HTMLButtonElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  const requestedProvidersRef = useRef(false)
  const providerRetryAttemptRef = useRef(0)
  const providerRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const requestedOAuthStatusRef = useRef(false)

  const EFFORT_OPTIONS: { value: ReasoningEffortLevel; label: string }[] = [
    { value: 'low', label: t('settings.general.effort.low') },
    { value: 'medium', label: t('settings.general.effort.medium') },
    { value: 'high', label: t('settings.general.effort.high') },
    { value: 'xhigh', label: t('settings.general.effort.xhigh') },
    { value: 'max', label: t('settings.general.effort.max') },
  ]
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

  const clearProviderRetryTimer = useCallback(() => {
    if (providerRetryTimerRef.current !== null) {
      clearTimeout(providerRetryTimerRef.current)
      providerRetryTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearProviderRetryTimer()
    }
  }, [clearProviderRetryTimer])

  const requestProviders = useCallback(() => {
    const current = useProviderStore.getState()
    if (current.hasLoadedProviders || current.isLoading || requestedProvidersRef.current || providerRetryTimerRef.current !== null) return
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
        setPendingOpen(undefined)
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
  }, [fetchProviders])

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

  const fetchAllOAuthStatuses = useCallback((): Promise<void> => {
    requestedOAuthStatusRef.current = true
    return Promise.allSettled([
      fetchClaudeOAuthStatus(),
      fetchOpenAIOAuthStatus(),
      fetchGrokOAuthStatus(),
      fetchDeepSeekOAuthStatus(),
    ]).then(() => {
      if (mountedRef.current) setOauthStatusCheckSettled(true)
    })
  }, [
    fetchClaudeOAuthStatus,
    fetchDeepSeekOAuthStatus,
    fetchGrokOAuthStatus,
    fetchOpenAIOAuthStatus,
  ])

  const triggerRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listboxId = useId()
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const closeSelector = useCallback(() => {
    setOpen(false)
    triggerRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    if (!open) return
    const preserveComposition = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && (event.isComposing || event.keyCode === 229) && event.target === searchRef.current) {
        event.stopPropagation()
      }
    }
    window.addEventListener('keydown', preserveComposition, true)
    return () => window.removeEventListener('keydown', preserveComposition, true)
  }, [open])

  useDismissable({
    open: open || !!pendingOpen,
    stopEscapePropagation: true,
    refs: [ref, dropdownRef],
    onDismiss: reason => {
      setPendingOpen(undefined)
      if (reason === 'escape') closeSelector()
      else setOpen(false)
    },
  })

  const updateDropdownPosition = useCallback(() => {
    const anchor = ref.current
    if (!anchor) return

    const rect = anchor.getBoundingClientRect()
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight
    const width = Math.min(DROPDOWN_WIDTH, Math.max(0, viewportWidth - VIEWPORT_MARGIN * 2))
    const left = Math.min(
      Math.max(VIEWPORT_MARGIN, rect.right - width),
      Math.max(VIEWPORT_MARGIN, viewportWidth - width - VIEWPORT_MARGIN),
    )
    const spaceBelow = viewportHeight - rect.bottom - DROPDOWN_GAP - VIEWPORT_MARGIN
    const spaceAbove = rect.top - DROPDOWN_GAP - VIEWPORT_MARGIN
    const placeBelow = spaceBelow >= DROPDOWN_MIN_HEIGHT || spaceBelow >= spaceAbove
    const availableHeight = Math.max(
      DROPDOWN_MIN_HEIGHT,
      placeBelow ? spaceBelow : spaceAbove,
    )
    const maxHeight = Math.min(DROPDOWN_MAX_HEIGHT, availableHeight)

    setDropdownPosition({
      top: placeBelow ? rect.bottom + DROPDOWN_GAP : undefined,
      bottom: placeBelow ? undefined : (viewportHeight - rect.top + DROPDOWN_GAP),
      left,
      width,
      maxHeight,
    })
  }, [])

  useLayoutEffect(() => {
    if (!open) {
      setDropdownPosition(null)
      return
    }
    updateDropdownPosition()
  }, [open, updateDropdownPosition])

  useEffect(() => {
    if (!open) {
      setSearchQuery('')
      setActiveKey(null)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    window.addEventListener('resize', updateDropdownPosition)
    window.addEventListener('scroll', updateDropdownPosition, true)
    return () => {
      window.removeEventListener('resize', updateDropdownPosition)
      window.removeEventListener('scroll', updateDropdownPosition, true)
    }
  }, [open, updateDropdownPosition])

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

  // Keep rows tied to the exact saved record. An edit can change the gateway
  // or credential without changing its ID while a request is still in flight.
  const [magpieCatalogs, setMagpieCatalogs] = useState(() => new Map<SavedProvider, MagpieModel[]>())
  useEffect(() => {
    setMagpieCatalogs(previous => previous.size ? new Map([...previous].filter(([record]) => providers.includes(record))) : previous)
  }, [providers])
  useEffect(() => {
    if (!open || !isRuntimeScoped || runtimeChoices !== undefined) return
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
  }, [open, isRuntimeScoped, runtimeChoices, providers, lockedProviderId])
  const describeMagpieModel = useCallback((model: MagpieModel) => [
    model.displayName,
    model.contextWindow !== undefined
      ? t('settings.providers.magpie.contextTag', { size: formatTokenLimit(model.contextWindow) })
      : model.isGroup ? null : t('settings.providers.magpie.unknownContext'),
    model.reasoningEfforts.length > 0 ? t('settings.providers.magpie.reasoningTag') : null,
  ].filter(Boolean).join(' · '), [t])

  const siHubProviders = useMemo(() => {
    if (!open || !isRuntimeScoped || runtimeChoices !== undefined) return []
    return providers.filter(provider => provider.credentialSource?.kind === 'echoflowsihub-app-oauth' &&
      (lockedProviderId === undefined || provider.id === lockedProviderId))
  }, [open, isRuntimeScoped, runtimeChoices, providers, lockedProviderId])
  const [siHubCheck, setSiHubCheck] = useState<{ providers: SavedProvider[]; account: EchoFlowSiHubStatus | null }>()
  useEffect(() => {
    if (!siHubProviders.length) return
    let active = true
    void echoflowApi.echoflowsihubStatus().catch(() => null).then(account => {
      if (active) setSiHubCheck({ providers: siHubProviders, account })
    })
    return () => { active = false }
  }, [siHubProviders])

  const providerChoices = useMemo(
    () => [...(leadingChoices ?? []), ...(runtimeChoices ?? buildProviderChoices(
      savedProvidersOnly
        ? providers.filter((provider) => (provider.runtimeKind ?? 'anthropic_compatible') === 'anthropic_compatible')
        : providers,
      activeId,
      availableModels,
      t('settings.providers.officialName'),
      t('settings.providers.openaiOfficialName'),
      t('settings.providers.grokOfficialName'),
      t('settings.providers.deepseekAccountName'),
      deepSeekAccountModels,
      roleLabels,
      claudeOAuthStatus?.loggedIn === true && !savedProvidersOnly,
      openAIOAuthStatus?.loggedIn === true && !savedProvidersOnly,
      grokOAuthStatus?.loggedIn === true && !savedProvidersOnly,
      deepSeekOAuthStatus?.loggedIn === true && !savedProvidersOnly,
      magpieCatalogs,
      describeMagpieModel,
      t('settings.echoflowAPIOfficialLogin.freeTier'),
      t('model.notForChat'),
    ))],
    [
      magpieCatalogs,
      describeMagpieModel,
      leadingChoices,
      savedProvidersOnly,
      runtimeChoices,
      activeId,
      availableModels,
      providers,
      deepSeekAccountModels,
      roleLabels,
      t,
      claudeOAuthStatus,
      grokOAuthStatus,
      openAIOAuthStatus,
      deepSeekOAuthStatus,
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
    ? controlledRuntimeSelection ?? runtimeSelection ?? resolveDefaultRuntimeSelection(
      activeId,
      activeProviderName,
      providers,
      storeModel?.id,
    )
    : null
  const isLeadingSelection = !!requestedRuntimeSelection && !!leadingChoices?.some(
    (choice) => choice.providerId === requestedRuntimeSelection.providerId,
  )
  const resolvedRuntimeSelection = runtimeChoices !== undefined || isLeadingSelection
    ? requestedRuntimeSelection
    : requestedRuntimeSelection
    ? reconcileRuntimeSelection(requestedRuntimeSelection, {
      providers, activeId, hasLoadedProviders: hasLoadedProviders && lockedProviderId === undefined,
      currentModelId: storeModel?.id,
      defaultEffortLevel: effortLevel,
    })
    : null
  // OAuth catalogs are loaded lazily. Their absence must not erase an already
  // selected model, even while another provider is the global default.
  const activeRuntimeSelection = resolvedRuntimeSelection && (
    controlledRuntimeSelection || runtimeSelection ||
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

  const suppressedEffortProviders = useMemo(() => new Set(providers
    .filter(provider => provider.disableExperimentalBetas && (provider.apiFormat ?? 'anthropic') === 'anthropic')
    .map(provider => provider.id)), [providers])
  const effortSuppressed = (providerId: string | null | undefined, modelId: string) =>
    !!providerId && suppressedEffortProviders.has(providerId) && !isOpenAIReasoningModel(modelId)
  const runtimeEffortSuppressedByProvider = effortSuppressed(activeRuntimeSelection?.providerId, selectedRuntimeModel?.id ?? '')

  // 冷启动时，只有 providers 已加载完且为空、且没有任何官方登录态时，
  // 才需要提前查 OAuth 状态，否则「配置模型供应商」会在状态未就绪时闪现。
  const shouldFetchOAuthForColdStart = Boolean(
    isRuntimeScoped &&
    runtimeChoices === undefined &&
    !savedProvidersOnly &&
    hasLoadedProviders &&
    !providersLoading &&
    !activeRuntimeSelection &&
    providerChoices.length === 0 &&
    claudeOAuthStatus === null &&
    openAIOAuthStatus === null &&
    grokOAuthStatus === null &&
    deepSeekOAuthStatus === null,
  )

  const allOAuthStatusesKnown =
    savedProvidersOnly ||
    (
      claudeOAuthStatus !== null &&
      openAIOAuthStatus !== null &&
      grokOAuthStatus !== null &&
      deepSeekOAuthStatus !== null
    )
  const oauthCheckReady = allOAuthStatusesKnown || oauthStatusCheckSettled
  const checkLoginBeforeOpen = pendingOpen && hasLoadedProviders && !providersLoading && !providers.length && !oauthCheckReady

  useEffect(() => {
    if (runtimeChoices !== undefined || !isRuntimeScoped || requestedOAuthStatusRef.current) return
    if (!open && !shouldFetchOAuthForColdStart && !checkLoginBeforeOpen) return
    void fetchAllOAuthStatuses()
  }, [fetchAllOAuthStatuses, isRuntimeScoped, open, runtimeChoices, shouldFetchOAuthForColdStart, checkLoginBeforeOpen])

  const providerChecksComplete =
    runtimeChoices !== undefined ||
    (hasLoadedProviders && !providersLoading && oauthCheckReady)
  const isCheckingProviders =
    isRuntimeScoped &&
    runtimeChoices === undefined &&
    !activeRuntimeSelection &&
    (
      providersLoading ||
      providerRetryScheduled ||
      (!hasLoadedProviders && !providerLoadError) ||
      (providerChoices.length === 0 && !oauthCheckReady)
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
            ? t('model.configureProvider')
            : t('model.selectModel')
      )
    : selectedModel?.name ?? t('model.selectModel')
  const buttonProviderLabel = isRuntimeScoped
    ? selectedProviderChoice?.providerName ?? null
    : null
  const supportedRuntimeEfforts = selectedRuntimeModel?.supportedReasoningEfforts
  const requestedRuntimeEffort = activeRuntimeSelection?.effortLevel ?? effortLevel
  const selectedRuntimeEffort = selectedRuntimeModel && !runtimeEffortSuppressedByProvider
    ? supportedRuntimeEfforts?.length === 0
      ? undefined
      : supportedRuntimeEfforts === undefined || supportedRuntimeEfforts.includes(requestedRuntimeEffort)
        ? requestedRuntimeEffort
        : selectedRuntimeModel.defaultReasoningEffort ?? supportedRuntimeEfforts[0]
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
  const runtimeEffortOptions = supportedRuntimeEfforts === undefined
    ? EFFORT_OPTIONS.filter((option) => option.value !== 'xhigh')
    : EFFORT_OPTIONS.filter((option) => supportedRuntimeEfforts.includes(option.value))
  const showEffortPill = canEditRuntimeEffort && !!selectedRuntimeEffort && runtimeEffortOptions.length > 0
  const showOpenAIFastMode = activeRuntimeSelection?.providerId === OPENAI_OFFICIAL_PROVIDER_ID && lockedProviderId === undefined

  const fastLabel = showClaudeModes ? 'Claude Fast' : t('model.openAIFastMode')
  const fastEnabled = showClaudeModes ? activeRuntimeSelection?.claudeFastMode === true
    : showOpenAIFastMode && activeRuntimeSelection?.openAIFastMode === true

  const navigateToProviderSettings = useCallback(() => {
    setOpen(false)
    useUIStore.getState().setPendingSettingsTab('providers')
    useTabStore.getState().openTab(SETTINGS_TAB_ID, t('sidebar.settings'), 'settings')
  }, [t])

  const openSelector = useCallback(() => {
    if (disabled) return
    setEffortOpen(false)
    if (runtimeChoices !== undefined || !isRuntimeScoped || providerChoices.length > 0) {
      setPendingOpen(undefined)
      setOpen(true)
      return
    }

    setPendingOpen({ runtimeKey, lockedProviderId })
    requestProviders()
  }, [disabled, isRuntimeScoped, lockedProviderId, providerChoices.length, requestProviders, runtimeChoices, runtimeKey])

  useEffect(() => {
    if (!pendingOpen) return
    if (disabled || !isRuntimeScoped || runtimeChoices !== undefined ||
      pendingOpen.runtimeKey !== runtimeKey || pendingOpen.lockedProviderId !== lockedProviderId) {
      setPendingOpen(undefined)
      return
    }
    if (!hasLoadedProviders || providersLoading) return
    if (providerChoices.length || providers.length) {
      setPendingOpen(undefined)
      setOpen(true)
    } else if (oauthCheckReady) {
      setPendingOpen(undefined)
      navigateToProviderSettings()
    }
  }, [pendingOpen, disabled, isRuntimeScoped, runtimeChoices, runtimeKey, lockedProviderId, hasLoadedProviders,
    providersLoading, providerChoices.length, providers.length, oauthCheckReady, navigateToProviderSettings])

  useImperativeHandle(selectorRef, () => ({
    open: openSelector,
  }), [openSelector])

  const handleRuntimeSelect = (selection: RuntimeSelection) => {
    if (lockedProviderId !== undefined && selection.providerId !== lockedProviderId) return
    const provider = providers.find((entry) => entry.id === selection.providerId)
    const isLeadingChoice = !!leadingChoices?.some((choice) => choice.providerId === selection.providerId)
    const normalizedSelection = runtimeChoices !== undefined || isLeadingChoice ? selection : normalizeRuntimeSelection(
      selection,
      getProviderModelApiFormat(provider, selection.modelId),
      provider ? getBundledPresetReasoningProviderKind(provider.presetId) : undefined,
    )
    if (lockedProviderId !== undefined) normalizedSelection.effortLevel = activeRuntimeSelection?.effortLevel
    onRuntimeSelectionChange?.(normalizedSelection)
    if (runtimeKey) {
      useSessionRuntimeStore.getState().setSelection(runtimeKey, normalizedSelection)
      if (runtimeKey !== DRAFT_RUNTIME_SELECTION_KEY) {
        useChatStore.getState().setSessionRuntime(runtimeKey, normalizedSelection)
      }
    }
    setOpen(false)
  }

  const handleRuntimeEffortSelect = (level: ReasoningEffortLevel) => {
    if (!activeRuntimeSelection || lockedProviderId !== undefined) return
    if (onEffortChange) {
      onEffortChange(level)
      return
    }
    handleRuntimeSelect({
      ...activeRuntimeSelection,
      effortLevel: level,
      ...(ultracode ? { ultracode: false } : {}),
    })
  }

  const handleFastModeChange = (enabled: boolean) => {
    if (!activeRuntimeSelection) return
    if (showOpenAIFastMode) handleRuntimeSelect({ ...activeRuntimeSelection, openAIFastMode: enabled })
    if (showClaudeModes) handleRuntimeSelect({ ...activeRuntimeSelection, claudeFastMode: enabled })
  }

  const describeModel = (model: SelectorModel, providerId?: string | null) => [
    model.context && t('model.contextLimit', { size: model.context }),
    model.maxOutputTokens && t('model.outputLimit', { size: model.maxOutputTokens }),
    model.supportedReasoningEfforts?.length && !model.unavailableReason && !effortSuppressed(providerId, model.id)
      ? t('model.effortLevels', { levels: model.supportedReasoningEfforts.map(level => effortLabels[level]).join(' / ') })
      : null,
    model.unavailableReason && t('model.unavailable', { reason: model.unavailableReason }),
  ].filter(Boolean).join(' · ')

  const current = isRuntimeScoped ? selectedRuntimeModel : selectedModel
  const sourceLabel = buttonProviderLabel ?? (!isRuntimeScoped && !models ? activeProviderName : null)
  const summary = [
    sourceLabel, buttonModelLabel, current?.description,
    current && describeModel(current, activeRuntimeSelection?.providerId),
  ].filter(Boolean).join(' · ')

  const groups = useMemo(() => {
    if (!open) return []
    const choices = isRuntimeScoped ? filteredProviderChoices : [null]
    const account = siHubCheck?.providers === siHubProviders ? siHubCheck.account : undefined
    return choices.map((choice, groupIndex) => {
      const provider = siHubProviders.find(entry => entry.id === choice?.providerId)
      let unavailableReason: string | undefined
      if (needsSiHubLogin(provider?.credentialSource, account)) {
        if (account === undefined) unavailableReason = t('common.loading')
        else if (account === null) unavailableReason = t('echoflowApiOfficialLogin.loadFailed')
        else unavailableReason = t('echoflowsihub.loginRequired')
      }
      return {
        choice,
        rows: (choice?.models ?? filteredAvailableModels).map((model, index) => ({
          model: unavailableReason ? { ...model, unavailableReason } : model,
          choice,
          key: JSON.stringify([choice?.providerId, model.id]),
          id: `${listboxId}-${groupIndex}-${index}`,
        })),
      }
    })
  }, [open, filteredProviderChoices, filteredAvailableModels, isRuntimeScoped, listboxId, siHubCheck, siHubProviders, t])
  const enabledRows = groups.flatMap(group => group.rows.filter(row => !row.model.unavailableReason))
  const activeIndex = enabledRows.findIndex(row => row.key === activeKey)
  const activeOptionId = enabledRows[activeIndex]?.id

  useEffect(() => {
    if (activeOptionId) document.getElementById(activeOptionId)?.scrollIntoView?.({ block: 'nearest' })
    else setActiveKey(null)
  }, [activeOptionId])

  const selectRow = ({ model, choice }: typeof enabledRows[number]) => {
    if (disabled || model.unavailableReason) return
    if (!onModelSelected) triggerRef.current?.focus({ preventScroll: true })
    if (!choice) {
      if (isControlled) onChange?.(model.id)
      else void setModel(model.id)
      setOpen(false)
      onModelSelected?.()
      return
    }
    const supportedEfforts = model.supportedReasoningEfforts
    const explicitEffort = activeRuntimeSelection?.effortLevel
    const selectedProvider = providers.find(
      (provider) => provider.id === choice.providerId,
    )
    const normalizedProviderEffort = explicitEffort &&
      isModelReasoningEffort(explicitEffort)
      ? normalizeModelReasoningEffort(
          model.id,
          explicitEffort,
          getProviderModelApiFormat(selectedProvider, model.id),
          selectedProvider
            ? getProviderModelCapabilityOverride(selectedProvider, model.id)
            : undefined,
          selectedProvider
            ? getBundledPresetReasoningProviderKind(selectedProvider.presetId)
            : undefined,
        )
      : undefined
    const supportedProviderEffort = normalizedProviderEffort && (
      supportedEfforts === undefined ||
      supportedEfforts.includes(normalizedProviderEffort)
    )
      ? normalizedProviderEffort
      : undefined
    const nextEffort = supportedEfforts === undefined
      ? explicitEffort ?? effortLevel
      : supportedEfforts.length
        ? supportedProviderEffort
          ?? (explicitEffort && supportedEfforts.includes(explicitEffort)
          ? explicitEffort
          : supportedEfforts.includes(effortLevel)
            ? effortLevel
            : model.defaultReasoningEffort ?? supportedEfforts[0])
        : undefined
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
                  {t('model.noConfiguredModels')}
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
                        <div className="truncate text-xs text-[var(--color-text-tertiary)]">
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

  const dropdown = open && dropdownPosition
    ? isMobileBrowser ? (
      <MobileBottomSheet
        open={open}
        onClose={() => setOpen(false)}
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
        style={{
          top: dropdownPosition.top,
          bottom: dropdownPosition.bottom,
          left: dropdownPosition.left,
          width: dropdownPosition.width,
          maxHeight: dropdownPosition.maxHeight,
        }}
      >
        {dropdownContent}
      </div>,
      document.body,
    )
    : null

  return (
    <div
      data-testid="model-selector-shell"
      className={`relative min-w-0 ${appearance === 'field' ? 'flex-1' : fluid ? 'shrink' : 'shrink-0'}`}
    >
      {/* No fill at rest: on the composer row the model name is type, not a
          control chip — the handoff reserves filled pills for the permission
          and context chips and gives this one a hover ground only. */}
      {/* On the phone composer this sits between two 44px buttons and opens a
          bottom sheet, so both halves stretch to the same 44px touch target
          `PermissionModeSelector` uses; `compact` alone would also shrink the
          desktop composer, which narrows for the right panel, not for touch. */}
      <div
        ref={ref}
        className={`flex min-w-0 items-stretch transition-colors ${
          appearance === 'field'
            ? 'h-10 w-full rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] hover:border-[var(--color-outline)]'
            : `h-7 rounded-[var(--radius-sm)] hover:bg-[var(--color-surface-hover)] ${open || effortOpen ? 'bg-[var(--color-surface-hover)]' : ''}`
        } ${isMobileBrowser ? 'min-h-11' : ''} ${fluid ? 'w-full' : ''} ${disabled ? 'opacity-50' : ''}`}
      >
        <button
          type="button"
          onClick={() => {
            if (disabled) return
            if (open) {
              setOpen(false)
              return
            }
            openSelector()
          }}
          disabled={disabled}
          aria-label={ariaLabel ?? (buttonProviderLabel ? `${buttonModelLabel}, ${buttonProviderLabel}` : buttonModelLabel)}
          ref={triggerRef}
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={open ? listboxId : undefined}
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
          <button
            ref={effortButtonRef}
            type="button"
            disabled={disabled || lockedProviderId !== undefined}
            aria-label={`${t('model.effort')}: ${runtimeEffortLabel}${fastEnabled ? ` · ${fastLabel}` : ''}`}
            aria-expanded={effortOpen}
            onClick={() => {
              if (disabled) return
              setOpen(false)
              setEffortOpen(!effortOpen)
            }}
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
        )}
      </div>
      {dropdown}
      {canEditRuntimeEffort && selectedRuntimeEffort && (
        <ReasoningEffortPopover
          open={effortOpen}
          anchorRef={effortButtonRef}
          options={runtimeEffortOptions.map((option) => option.value)}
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
            onUltracodeChange: (enabled: boolean) => handleRuntimeSelect({ ...activeRuntimeSelection, ultracode: enabled }),
          } : {})}
          onClose={() => setEffortOpen(false)}
        />
      )}
    </div>
  )
})
