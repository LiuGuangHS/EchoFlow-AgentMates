import { supportsClaudeFast, supportsClaudeXHigh } from '../../../src/shared/runtimeModes'
import { baseProviderModelId, resolveProviderSlotModelId } from '../../../src/shared/providerModelSlots'
import { catalogEfforts, hasProjectedCatalog, suppressesModelEffort } from '../../../src/shared/pairedProviderCatalog'
import { OFFICIAL_DEFAULT_MODEL_ID } from '../constants/modelCatalog'
import {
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
  if (hasProjectedCatalog(provider) || resolveEchoFlowSiHubFormat(provider.credentialSource, modelId)) return modelId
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
  if (hasProjectedCatalog(provider)) return modelId || main
  const source = provider.credentialSource
  if (source?.kind === 'echoflow-main-free') {
    const catalog = source.freeModels
    if (!catalog?.length) return modelId || main
    if (modelId && catalog.includes(modelId)) return modelId
    return catalog.includes(main) ? main : catalog[0]!
  }
  if (!modelId) return main
  if (source?.kind === 'echoflowsihub-app-oauth') {
    return resolveEchoFlowSiHubFormat(source, modelId) ? modelId : main
  }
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
  const staleCatalog = activeProvider && hasProjectedCatalog(activeProvider) &&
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

/** Resolve restored choices only after the saved-provider list is authoritative. */
export function reconcileRuntimeSelection(
  selection: RuntimeSelection,
  context: RuntimeCatalog & {
    providers: SavedProvider[]
    hasLoadedProviders: boolean
    activeId: string | null
    currentModelId?: string
    defaultEffortLevel?: RuntimeSelection['effortLevel']
  },
): RuntimeSelection {
  let provider = context.providers.find((entry) => entry.id === selection.providerId)
  const isOfficial = selection.providerId === null ||
    selection.providerId === OPENAI_OFFICIAL_PROVIDER_ID ||
    selection.providerId === GROK_OFFICIAL_PROVIDER_ID ||
    selection.providerId === DEEPSEEK_ACCOUNT_PROVIDER_ID
  if (!provider && !isOfficial && context.hasLoadedProviders) {
    // Deleted/recreated providers must not carry their old model or effort into
    // the default provider. Use the same choice for rendering and transport.
    const fallback = resolveDefaultRuntimeSelection(
      context.activeId, null, context.providers, context.currentModelId,
    )
    provider = context.providers.find((entry) => entry.id === fallback.providerId)
    selection = context.defaultEffortLevel ? { ...fallback, effortLevel: context.defaultEffortLevel } : fallback
  } else if (provider) {
    let modelId = selection.modelId
    if (provider.credentialSource?.kind === 'echoflow-main-free') {
      if (context.hasLoadedProviders) modelId = resolveConfiguredProviderModelId(provider, modelId)
    } else {
      modelId = resolveProviderRuntimeModelId(provider, modelId)
    }
    if (modelId !== selection.modelId) selection = { ...selection, modelId }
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
