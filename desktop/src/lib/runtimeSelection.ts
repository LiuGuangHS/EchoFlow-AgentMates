import { supportsClaudeFast, supportsClaudeXHigh } from '../../../src/shared/runtimeModes'
import { baseProviderModelId, resolveProviderSlotModelId } from '../../../src/shared/providerModelSlots'
import {
  catalogEfforts, hasProjectedCatalog, isAccountCatalog, isProtectedProvider, providerAccountRoute, suppressesModelEffort,
} from '../../../src/shared/pairedProviderCatalog'
import { OFFICIAL_DEFAULT_MODEL_ID } from '../constants/modelCatalog'
import {
  BUILT_IN_PROVIDER_IDS,
  OPENAI_OFFICIAL_DEFAULT_MODEL_ID,
  OPENAI_OFFICIAL_MODELS,
  OPENAI_OFFICIAL_PROVIDER_ID,
} from '../constants/openaiOfficialProvider'
import type { SavedProvider } from '../types/provider'
import type { RuntimeSelection } from '../types/runtime'
import {
  GROK_OFFICIAL_DEFAULT_MODEL_ID,
  GROK_OFFICIAL_MODELS,
  GROK_OFFICIAL_PROVIDER_ID,
} from '../constants/grokOfficialProvider'
import {
  DEEPSEEK_ACCOUNT_DEFAULT_MODEL_ID,
  DEEPSEEK_ACCOUNT_PROVIDER_ID,
} from '../constants/deepseekAccountProvider'
import {
  getModelReasoningCapabilityOverride,
  isModelReasoningEffort,
  resolveModelReasoningProfile,
  type ModelReasoningApiFormat,
  type ModelReasoningProviderKind,
} from '../../../src/shared/modelReasoning'
import { resolveEchoFlowSiHubFormat } from '../../../src/shared/modelApiFormats'
import { BUNDLED_PROVIDER_PRESETS, getBundledPresetReasoningProviderKind } from '../config/providerPresets'
import type { ModelInfo, ReasoningEffortLevel } from '../types/settings'

const PROVIDER_MODEL_SLOTS = ['main', 'haiku', 'sonnet', 'opus', 'fable'] as const

export { resolveProviderSlotModelId }

const PROVIDER_PRESET_DEFAULT_ENVS = new Map(
  BUNDLED_PROVIDER_PRESETS.map(preset => [preset.id, preset.defaultEnv ?? {}]),
)

export function getProviderModelCapabilityOverride(
  provider: SavedProvider,
  modelId: string,
): string | undefined {
  return getModelReasoningCapabilityOverride(
    modelId,
    {
      ...provider.models,
      haiku: resolveProviderSlotModelId(provider, 'haiku'),
      sonnet: resolveProviderSlotModelId(provider, 'sonnet'),
      opus: resolveProviderSlotModelId(provider, 'opus'),
    },
    PROVIDER_PRESET_DEFAULT_ENVS.get(provider.presetId) ?? {},
  )
}

export function getProviderModelApiFormat(provider: SavedProvider | undefined, modelId: string) {
  return resolveEchoFlowSiHubFormat(provider?.credentialSource, modelId) ?? provider?.apiFormat
}

/** Effort levels a saved provider's model accepts; undefined when unknown. */
export function getProviderModelReasoningEfforts(
  provider: SavedProvider,
  modelId: string,
): ReasoningEffortLevel[] | undefined {
  const efforts = resolveModelReasoningProfile(
    modelId,
    getProviderModelApiFormat(provider, modelId),
    getProviderModelCapabilityOverride(provider, modelId),
    getBundledPresetReasoningProviderKind(provider.presetId),
  )?.supportedReasoningEfforts
  return efforts ? [...efforts] : undefined
}

export function resolveProviderRuntimeModelId(provider: SavedProvider, modelId: string): string {
  // The host names account models exactly. A mapped slot can have its own
  // 1M flag even when the catalog also offers the unmarked model.
  if (isAccountCatalog(provider)) return modelId
  const candidates = PROVIDER_MODEL_SLOTS
    .filter((slot) => provider.models[slot]?.trim() &&
      baseProviderModelId(provider.models[slot]!) === baseProviderModelId(modelId))
    .map((slot) => resolveProviderSlotModelId(provider, slot))
  // A provider can map one ID to slots with different capabilities. Preserve
  // an exact runtime choice; otherwise reconcile old IDs in main-first order.
  return candidates.find((candidate) => candidate === modelId.trim()) ?? candidates[0] ?? modelId
}

export function resolveConfiguredProviderModelId(provider: SavedProvider, modelId?: string): string {
  const main = resolveProviderSlotModelId(provider, 'main')
  if (isAccountCatalog(provider)) {
    // A recommendation is only valid on first use. Retain retired IDs so
    // the picker and the send gate agree about the need for a new choice.
    if (modelId) return modelId
    const source = provider.credentialSource
    if (source?.kind === 'echoflow-main-free' && source.freeModels?.length && !source.freeModels.includes(main)) {
      return source.freeModels[0]!
    }
    return main
  }
  if (!modelId) return main
  const resolved = resolveProviderRuntimeModelId(provider, modelId)
  return PROVIDER_MODEL_SLOTS.some(slot => resolveProviderSlotModelId(provider, slot) === resolved) ? resolved : main
}

export function resolveActiveProviderRuntimeSelection(
  activeId: string | null,
  activeProviderName: string | null,
  providers: SavedProvider[],
  currentModelId: string | undefined,
): RuntimeSelection | null {
  const activeProvider = activeId
    ? providers.find((provider) => provider.id === activeId)
    : activeProviderName
      ? providers.find((provider) => provider.name === activeProviderName)
      : undefined
  const inferredProviderId = activeId ?? activeProvider?.id ?? null
  if (!inferredProviderId) return null

  // Activation can be acknowledged before the settings snapshot switches.
  // The new account cannot validate an off-slot ID from the previous one.
  const staleCatalog = activeProvider && isAccountCatalog(activeProvider) &&
    activeProviderName != null && activeProvider.name !== activeProviderName
  const activeModelId = staleCatalog ? undefined : currentModelId
  const configuredModelId = activeProvider && resolveConfiguredProviderModelId(activeProvider, activeModelId)

  return {
    providerId: inferredProviderId,
    modelId: configuredModelId || activeModelId || (
      inferredProviderId === OPENAI_OFFICIAL_PROVIDER_ID
        ? OPENAI_OFFICIAL_DEFAULT_MODEL_ID
        : inferredProviderId === GROK_OFFICIAL_PROVIDER_ID
          ? GROK_OFFICIAL_DEFAULT_MODEL_ID
          : inferredProviderId === DEEPSEEK_ACCOUNT_PROVIDER_ID
            ? DEEPSEEK_ACCOUNT_DEFAULT_MODEL_ID
            : OFFICIAL_DEFAULT_MODEL_ID
    ),
  }
}

export function resolveDefaultRuntimeSelection(
  activeId: string | null,
  activeProviderName: string | null,
  providers: SavedProvider[],
  currentModelId: string | undefined,
): RuntimeSelection {
  return resolveActiveProviderRuntimeSelection(
    activeId,
    activeProviderName,
    providers,
    currentModelId,
  ) ?? {
    providerId: null,
    modelId: currentModelId || OFFICIAL_DEFAULT_MODEL_ID,
  }
}

type RuntimeCatalog = {
  currentModel?: ModelInfo | null
  availableModels?: readonly ModelInfo[]
}

// Only an opaque host revision and public route can survive draft recovery.
// The local binding stays in memory and is populated after that version matches.
type ProviderIntent = 'ordinary' | 'restored' | 'protected' | 'rejected' | {
  binding: string | null
  draftVersion?: string | null
}
let providerIntents = new WeakMap<RuntimeSelection, ProviderIntent>()

export function readDraftProviderVersion(value: unknown): string | null {
  return typeof value === 'string' &&
    /^(?:main-free|main-key|dedicated-oauth|dedicated-key|dedicated-legacy|catalog):[a-f0-9]{64}$/.test(value) ? value : null
}

function draftProviderVersion(provider: SavedProvider): string | null {
  const route = providerAccountRoute(provider) ?? (hasProjectedCatalog(provider) ? 'catalog' : undefined)
  return readDraftProviderVersion(`${route}:${provider.editRevision}`)
}

export function providerIntent(provider: SavedProvider): ProviderIntent {
  const source = provider.credentialSource
  if (source?.kind === 'echoflowsihub-app-oauth') {
    return { binding: JSON.stringify([source.kind, source.subject, source.bindingId, source.grantId]) }
  }
  if (source?.kind === 'echoflow-token') {
    // A replacement Key can retain its token ID. The host revision includes
    // the credential without copying its value into the selection.
    return { binding: JSON.stringify([
      source.kind, source.endpoint, source.accountId, source.tokenId, source.personal, source.keyRevision, provider.editRevision,
    ]) }
  }
  if (source?.kind === 'echoflow-main-free') {
    return { binding: JSON.stringify([source.kind, source.accountId, source.tokenId, source.keyRevision]) }
  }
  // Paired Key routes have no model catalog or inline credential source.
  return isProtectedProvider(provider)
    ? { binding: JSON.stringify(['projected', provider.accountRoute, provider.editRevision]) }
    : 'ordinary'
}

export function resetProviderIntents() {
  providerIntents = new WeakMap()
}

export function getProviderIntent(selection: RuntimeSelection) {
  return providerIntents.get(selection)
}

export function setProviderIntent(selection: RuntimeSelection, intent: ProviderIntent) {
  providerIntents.set(selection, intent)
}

/** Pin a new draft before the account list can change or the session exists. */
export function pinDraftProvider(selection: RuntimeSelection, provider: SavedProvider | undefined) {
  const intent = getProviderIntent(selection)
  if (typeof intent !== 'object' || intent.draftVersion !== undefined) return
  const draftVersion = provider && matchesProviderIntent(selection, provider) ? draftProviderVersion(provider) : null
  setProviderIntent(selection, { ...intent, draftVersion })
}

/** Caller has checked the choice against this provider. Retain its draft guard until the ACK. */
export function bindProviderSelection(selection: RuntimeSelection, provider: SavedProvider) {
  const previous = getProviderIntent(selection)
  const live = providerIntent(provider)
  if (typeof previous === 'object' && typeof live === 'object') live.draftVersion = previous.draftVersion
  setProviderIntent(selection, live)
  return live
}

export function inheritProviderIntent(original: RuntimeSelection, next: RuntimeSelection) {
  const intent = getProviderIntent(original)
  if (intent && next !== original && next.providerId === original.providerId) setProviderIntent(next, intent)
  return next
}

/** Ordinary edits can change slots. A new sign-in requires an explicit choice. */
export function matchesProviderIntent(selection: RuntimeSelection, provider: SavedProvider) {
  const intent = getProviderIntent(selection)
  if (intent === 'rejected') return false
  const live = providerIntent(provider)
  if (typeof intent === 'object') {
    if (typeof live !== 'object') return false
    if (intent.draftVersion && intent.draftVersion !== draftProviderVersion(provider)) return false
    return intent.binding === null ? !!intent.draftVersion : live.binding === intent.binding
  }
  if (intent === 'protected') return typeof live === 'object'
  return intent !== 'ordinary' || live === 'ordinary'
}

export function canUseProviderSelection(selection: RuntimeSelection, provider: SavedProvider) {
  if (selection.providerId !== provider.id || !matchesProviderIntent(selection, provider)) return false
  const modelId = selection.modelId || resolveProviderSlotModelId(provider, 'main')
  if (!modelId.trim()) return false
  const source = provider.credentialSource
  if (source?.kind === 'echoflowsihub-app-oauth') return source.models.some(model => model.id === modelId)
  if (source?.kind === 'echoflow-main-free') return source.freeModels.includes(modelId)
  return true
}

/** Expected correction for an unmarked, missing legacy route. The host must
 * verify the original session before the renderer may adopt this target. */
export function legacyRuntimeTarget(
  selection: RuntimeSelection, providers: SavedProvider[], activeId: string | null, currentModelId?: string,
) {
  if (getProviderIntent(selection) !== 'restored' || !selection.providerId || !selection.modelId ||
      providers.some(provider => provider.id === selection.providerId)) return
  const target = resolveDefaultRuntimeSelection(activeId, null, providers, currentModelId)
  if (target.providerId === selection.providerId ||
      baseProviderModelId(target.modelId) === baseProviderModelId(selection.modelId)) return
  const active = providers.find(provider => provider.id === target.providerId)
  if (!active && target.providerId && !BUILT_IN_PROVIDER_IDS.some(id => id === target.providerId)) return
  if (active && isProtectedProvider(active)) return
  return target
}

/** Resolve restored choices only after the saved-provider list is authoritative. */
export function reconcileRuntimeSelection(
  selection: RuntimeSelection,
  context: RuntimeCatalog & {
    providers: SavedProvider[]
    hasLoadedProviders: boolean
    activeId: string | null
    currentModelId?: string
    defaultEffortLevel?: RuntimeSelection['effortLevel']
    preserveProvider?: boolean
  },
): RuntimeSelection {
  let provider = context.providers.find((entry) => entry.id === selection.providerId)
  const isOfficial = selection.providerId === null ||
    selection.providerId === OPENAI_OFFICIAL_PROVIDER_ID ||
    selection.providerId === GROK_OFFICIAL_PROVIDER_ID ||
    selection.providerId === DEEPSEEK_ACCOUNT_PROVIDER_ID
  if (!provider && !isOfficial && context.hasLoadedProviders) {
    // A known ordinary provider keeps the legacy default fallback. Without
    // provenance, don't silently alias the same model on another account.
    const intent = getProviderIntent(selection)
    if (context.preserveProvider || (intent && intent !== 'ordinary')) return selection
    const fallback = resolveDefaultRuntimeSelection(
      context.activeId, null, context.providers, context.currentModelId,
    )
    if (!intent && baseProviderModelId(fallback.modelId) === baseProviderModelId(selection.modelId)) return selection
    provider = context.providers.find((entry) => entry.id === fallback.providerId)
    selection = context.defaultEffortLevel ? { ...fallback, effortLevel: context.defaultEffortLevel } : fallback
  } else if (provider) {
    const modelId = resolveProviderRuntimeModelId(provider, selection.modelId || resolveProviderSlotModelId(provider, 'main'))
    if (modelId !== selection.modelId) selection = inheritProviderIntent(selection, { ...selection, modelId })
  }
  return normalizeRuntimeSelection(
    selection,
    provider?.apiFormat,
    provider ? getBundledPresetReasoningProviderKind(provider.presetId) : undefined,
    {
      provider,
      currentModel: provider?.id === context.activeId ? context.currentModel : undefined,
      availableModels: context.availableModels,
    },
  )
}

export function resolveCatalogEffort(
  supported: readonly ReasoningEffortLevel[],
  modelDefault: ReasoningEffortLevel | undefined,
  ...preferences: (ReasoningEffortLevel | undefined)[]
): ReasoningEffortLevel | undefined {
  return preferences.find(level => level !== undefined && supported.includes(level))
    ?? supported.find(level => level === modelDefault)
    ?? supported[0]
}

export function normalizeRuntimeSelection(
  selection: RuntimeSelection,
  apiFormat?: ModelReasoningApiFormat,
  providerKind?: ModelReasoningProviderKind,
  source?: RuntimeCatalog & { provider?: SavedProvider },
): RuntimeSelection {
  return inheritProviderIntent(selection, normalizeRuntimeFields(selection, apiFormat, providerKind, source))
}

function normalizeRuntimeFields(
  selection: RuntimeSelection,
  apiFormat?: ModelReasoningApiFormat,
  providerKind?: ModelReasoningProviderKind,
  source?: RuntimeCatalog & { provider?: SavedProvider },
): RuntimeSelection {
  if (selection.claudeFastMode !== undefined && (
    selection.providerId !== null || typeof selection.claudeFastMode !== 'boolean' || !supportsClaudeFast(selection.modelId)
  )) {
    const { claudeFastMode: _ignored, ...runtime } = selection
    selection = runtime
  }
  if (selection.ultracode !== undefined && (
    selection.providerId !== null || typeof selection.ultracode !== 'boolean' || !supportsClaudeXHigh(selection.modelId)
  )) {
    const { ultracode: _ignored, ...runtime } = selection
    selection = runtime
  }
  if (selection.openAIFastMode !== undefined && (
    selection.providerId !== OPENAI_OFFICIAL_PROVIDER_ID ||
    typeof selection.openAIFastMode !== 'boolean'
  )) {
    const { openAIFastMode: _ignoredFastMode, ...runtime } = selection
    selection = runtime
  }
  if (
    selection.effortLevel === undefined ||
    selection.providerId === null
  ) {
    return selection
  }

  if (selection.providerId === GROK_OFFICIAL_PROVIDER_ID || selection.providerId === OPENAI_OFFICIAL_PROVIDER_ID) {
    const models = selection.providerId === GROK_OFFICIAL_PROVIDER_ID ? GROK_OFFICIAL_MODELS : OPENAI_OFFICIAL_MODELS
    const model = models.find((entry) => entry.id === selection.modelId)
    // Models only known from the live catalog (e.g. grok-4.6) are absent from
    // the bundled desktop list. Keep their effort untouched and let the server
    // validate it against the live catalog instead of silently dropping it.
    if (!model) return selection
    const effortLevel = model.supportedReasoningEfforts?.includes(selection.effortLevel)
      ? selection.effortLevel
      : model.defaultReasoningEffort ?? model.supportedReasoningEfforts?.[0]
    if (effortLevel === selection.effortLevel) return selection
    const { effortLevel: _unsupportedEffort, ...runtime } = selection
    return effortLevel ? { ...runtime, effortLevel } : runtime
  }

  const provider = source?.provider
  let effortLevel: ReasoningEffortLevel | undefined
  if (suppressesModelEffort(provider, selection.modelId)) {
    effortLevel = undefined
  } else if (provider && hasProjectedCatalog(provider)) {
    // Explicit choices have already been checked against this account's
    // catalog. Only a new default needs to resolve the global preference.
    const current = source?.currentModel
    if (current?.id !== selection.modelId) return selection
    const model = current.supportedReasoningEfforts !== undefined ? current
      : source?.availableModels?.find(entry => entry.id === selection.modelId) ?? current
    effortLevel = resolveCatalogEffort(
      catalogEfforts(model.supportedReasoningEfforts), model.defaultReasoningEffort, selection.effortLevel,
    )
  } else {
    if (!provider && !apiFormat && !providerKind && isModelReasoningEffort(selection.effortLevel)) return selection
    const profile = resolveModelReasoningProfile(
      selection.modelId,
      getProviderModelApiFormat(provider, selection.modelId) ?? apiFormat,
      provider && getProviderModelCapabilityOverride(provider, selection.modelId),
      providerKind,
    )
    effortLevel = profile?.supportedReasoningEfforts.includes(selection.effortLevel)
      ? selection.effortLevel
      : profile?.defaultReasoningEffort
  }
  if (effortLevel === selection.effortLevel) return selection
  const { effortLevel: _unsupportedEffort, ...runtime } = selection
  return effortLevel ? { ...runtime, effortLevel } : runtime
}
