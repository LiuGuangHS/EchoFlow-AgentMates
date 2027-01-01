import * as fs from 'fs'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import * as path from 'path'
import { getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { isMagpieProvider, MAGPIE_CLIENT_KEY } from './magpieGateway.js'

import {
  getClaudeCodeModelCapabilities,
  type ModelReasoningProviderKind,
} from '../../shared/modelReasoning.js'
import {
  supportsClientIdentityOption,
  withoutClientIdentityOption,
  type ModelApiFormatRule,
} from '../../shared/modelApiFormats.js'
import { resolveProviderSlotModelId } from '../../shared/providerModelSlots.js'
import { isLocalProtocolProxy } from '../../services/api/outputBudget.js'
import { decodeJsonText, parseStoredJson } from '../../utils/jsonRead.js'
import {
  MODEL_CONTEXT_WINDOWS_ENV_KEY,
  MODEL_MAX_OUTPUT_TOKENS_ENV_KEY,
  normalizeModelContextKey,
} from '../../utils/model/modelContextWindows.js'
import {
  PROVIDER_ACCOUNT_ENV_KEYS,
  PROVIDER_CLIENT_IDENTITY_ENV_KEY,
  PROVIDER_MAX_OUTPUT_TOKENS_ENV_KEY,
} from '../../utils/managedEnvConstants.js'
import {
  IMAGE_GENERATION_API_KEY_ENV_KEY,
  IMAGE_GENERATION_BASE_URL_ENV_KEY,
  IMAGE_GENERATION_MODEL_ENV_KEY,
  IMAGE_GENERATION_PROVIDER_ID_ENV_KEY,
  IMAGE_GENERATION_PROVIDER_KIND_ENV_KEY,
  IMAGE_GENERATION_PROTOCOL_ENV_KEY,
} from '../../services/imageGeneration/config.js'
import { ApiError } from '../middleware/errorHandler.js'
import { PROVIDER_PRESETS } from '../config/providerPresets.js'
import type {
  ApiFormat,
  ModelApiFormat,
  ModelMapping,
  ProviderAuthStrategy,
  ProviderProxyConfig,
  ProvidersIndex,
  SavedProvider,
} from '../types/provider.js'
import {
  ApiFormatSchema,
  BUILT_IN_PROVIDER_IDS,
  isBuiltInProviderId,
  DEEPSEEK_ACCOUNT_PROVIDER_ID,
  ECHOFLOWSIHUB_DISPLAY_NAME,
  EchoFlowSiHubSourceSchema,
  GROK_OFFICIAL_PROVIDER_ID,
  OPENAI_OFFICIAL_PROVIDER_ID,
  PROVIDER_DEEPSEEK_ACCOUNT_MODEL_IDS_SCHEMA_VERSION,
  PROVIDER_TOOL_SEARCH_OPT_IN_SCHEMA_VERSION,
  supportsEnvironmentAuth,
} from '../types/provider.js'
import {
  ATTRIBUTION_HEADER_ENV_KEY,
  attributionHeaderEnvForModel,
} from './attributionHeaderPolicy.js'
import {
  buildOpenAIOfficialRuntimeEnv,
  isOpenAIOfficialProviderId,
} from './openaiOfficialProvider.js'
import {
  buildGrokOfficialRuntimeEnv,
  isGrokOfficialProviderId,
} from './grokOfficialProvider.js'
import {
  DEEPSEEK_ACCOUNT_PROVIDER,
  applyDeepSeekAccountRuntimeEnv,
  migrateLegacyDeepSeekAccountModels,
  isDeepSeekAccountProviderId,
} from './deepseekAccountProvider.js'

export const MANAGED_PROVIDER_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ENABLE_TOOL_SEARCH',
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  ATTRIBUTION_HEADER_ENV_KEY,
  MODEL_CONTEXT_WINDOWS_ENV_KEY,
  MODEL_MAX_OUTPUT_TOKENS_ENV_KEY,
  PROVIDER_MAX_OUTPUT_TOKENS_ENV_KEY,
  PROVIDER_CLIENT_IDENTITY_ENV_KEY,
  ...PROVIDER_ACCOUNT_ENV_KEYS,
] as const

const AUTH_ENV_KEYS = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])
const MODEL_SLOTS = ['main', 'haiku', 'sonnet', 'opus'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isProviderModels(value: unknown): value is SavedProvider['models'] {
  return (
    isRecord(value) &&
    typeof value.main === 'string' &&
    (value.fable === undefined || typeof value.fable === 'string') &&
    typeof value.haiku === 'string' &&
    typeof value.sonnet === 'string' &&
    typeof value.opus === 'string'
  )
}

function isProviderModel1mSupport(value: unknown): value is SavedProvider['model1mSupport'] {
  return (
    isRecord(value) &&
    MODEL_SLOTS.every((slot) => typeof value[slot] === 'boolean')
  )
}

function isImageGenerationConfig(
  value: unknown,
): value is NonNullable<SavedProvider['imageGeneration']> {
  return (
    isRecord(value) &&
    typeof value.model === 'string' &&
    (value.baseUrl === undefined || typeof value.baseUrl === 'string') &&
    (value.apiKey === undefined || typeof value.apiKey === 'string')
  )
}

function isSavedProvider(value: unknown): value is SavedProvider {
  if (!isRecord(value)) return false
  const runtimeKind = value.runtimeKind
  return (
    typeof value.id === 'string' &&
    typeof value.presetId === 'string' &&
    typeof value.name === 'string' &&
    typeof value.apiKey === 'string' &&
    typeof value.baseUrl === 'string' &&
    (
      runtimeKind === undefined ||
      runtimeKind === 'anthropic_compatible' ||
      runtimeKind === 'openai_oauth' ||
      runtimeKind === 'grok_oauth' ||
      runtimeKind === 'deepseek_oauth'
    ) &&
    isProviderModels(value.models) &&
    (value.model1mSupport === undefined || isProviderModel1mSupport(value.model1mSupport)) &&
    (value.imageGeneration === undefined || isImageGenerationConfig(value.imageGeneration)) &&
    (value.proxy === undefined || isProviderProxyConfig(value.proxy))
  )
}

function isProviderProxyConfig(value: unknown): value is ProviderProxyConfig {
  if (!isRecord(value)) return false
  return (
    (value.mode === 'follow_global' || value.mode === 'direct' || value.mode === 'manual') &&
    (value.url === undefined || typeof value.url === 'string')
  )
}

export function normalizeToolSearchEnabled(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (['0', 'false', 'off', 'no'].includes(normalized)) return false
    if (['1', 'true', 'on', 'yes', 'auto'].includes(normalized) || normalized.startsWith('auto:')) {
      return true
    }
  }
  return false
}

export function normalizeDisableExperimentalBetas(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (['0', 'false', 'off', 'no'].includes(normalized)) return false
    if (['1', 'true', 'on', 'yes'].includes(normalized)) return true
  }
  return false
}

export function normalizeModelMapping(models: ModelMapping, previous?: ModelMapping): ModelMapping {
  const { fable: _fable, ...rest } = { ...previous, ...models }
  return { ...rest, ...runtimeModelMapping(models) }
}

// Only known slots participate in model selection and capability detection.
export function runtimeModelMapping(models: ModelMapping): ModelMapping {
  const main = models.main.trim()
  const fable = models.fable?.trim()
  return {
    main,
    ...(fable ? { fable } : {}),
    haiku: models.haiku.trim() || main,
    sonnet: models.sonnet.trim() || main,
    opus: models.opus.trim() || main,
  }
}

function normalizeModel1mSupport(
  model1mSupport: SavedProvider['model1mSupport'] | undefined,
): SavedProvider['model1mSupport'] | undefined {
  if (!model1mSupport) return undefined
  // All false explicitly disables a tier encoded in a legacy model ID.
  return {
    ...model1mSupport,
    main: model1mSupport.main === true,
    fable: model1mSupport.fable === true,
    haiku: model1mSupport.haiku === true,
    sonnet: model1mSupport.sonnet === true,
    opus: model1mSupport.opus === true,
  }
}

export function normalizeImageGeneration(
  value: SavedProvider['imageGeneration'] | undefined,
): SavedProvider['imageGeneration'] | undefined {
  const model = value?.model.trim()
  if (!model) return undefined
  const { model: _model, baseUrl: _baseUrl, apiKey: _apiKey, protocol, ...rest } = value!
  const baseUrl = value?.baseUrl?.trim()
  const apiKey = value?.apiKey?.trim()
  return {
    ...rest,
    protocol: protocol ?? 'openai_images',
    model,
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
  }
}

export function managedModelId(settings: Record<string, unknown>) {
  const { model, modelContext } = settings
  if (typeof model !== 'string' || !model) return
  return typeof modelContext === 'string' && modelContext ? `${model}:${modelContext}` : model
}

// Activation writes both the main pick and its runtime mapping. A model alone
// can also be an explicit selection from an older settings file.
export function isManagedProviderDefault(
  provider: SavedProvider,
  model: string | undefined,
  env: unknown,
): boolean {
  const main = resolveProviderSlotModelId(provider, 'main')
  return (model === provider.models.main || model === main) && isRecord(env) && env.ANTHROPIC_MODEL === main
}

export function resolveProviderRuntimeModels(provider: SavedProvider): ModelMapping {
  const fable = resolveProviderSlotModelId(provider, 'fable')
  return {
    main: resolveProviderSlotModelId(provider, 'main'),
    ...(fable && { fable }),
    haiku: resolveProviderSlotModelId(provider, 'haiku'),
    sonnet: resolveProviderSlotModelId(provider, 'sonnet'),
    opus: resolveProviderSlotModelId(provider, 'opus'),
  }
}

/**
 * Load-time guard for the per-provider proxy override. Invalid shapes and
 * `manual` without a URL degrade to absent (follow global) rather than
 * blocking the whole index from loading.
 */
export function normalizeProviderProxyConfig(value: unknown): ProviderProxyConfig | undefined {
  if (!isProviderProxyConfig(value)) return undefined
  const { url: savedUrl, ...rest } = value
  if (value.mode === 'manual') {
    const url = savedUrl?.trim()
    if (!url) return undefined
    return { ...rest, mode: 'manual', url }
  }
  return rest
}

// Keep the original field order for native route fingerprints.
export function runtimeProviderProxy(proxy?: ProviderProxyConfig): ProviderProxyConfig | undefined {
  if (!proxy || proxy.mode === 'follow_global') return undefined
  return proxy.mode === 'manual' ? { mode: 'manual', url: proxy.url } : { mode: 'direct' }
}

export function normalizeSavedProvider(provider: SavedProvider): SavedProvider {
  const {
    disableExperimentalBetas: rawDisableExperimentalBetas,
    imageGeneration: rawImageGeneration,
    model1mSupport: rawModel1mSupport,
    proxy: rawProxy,
    supportsNestedToolResultMedia: rawSupportsNestedToolResultMedia,
    ...rest
  } = provider as SavedProvider & { proxy?: unknown }
  const rawProvider = provider as SavedProvider & Record<string, unknown>
  const model1mSupport = normalizeModel1mSupport(rawModel1mSupport)
  const imageGeneration = normalizeImageGeneration(rawImageGeneration)
  const proxy = normalizeProviderProxyConfig(rawProxy)
  const source = provider.credentialSource
  if (source?.kind === 'echoflow-main-free') rest.apiKey = ''
  if (source?.kind === 'echoflowsihub-app-oauth') {
    rest.apiKey = ''
    if (rest.name === 'echoflowsihub') rest.name = ECHOFLOWSIHUB_DISPLAY_NAME
    // Keep a damaged reference available for reauthorization, with no usable catalog.
    if (!EchoFlowSiHubSourceSchema.safeParse(source).success) rest.credentialSource = { ...source, models: [] }
  }
  return {
    ...rest,
    apiFormat: provider.apiFormat ?? 'anthropic',
    runtimeKind: provider.runtimeKind ?? 'anthropic_compatible',
    models: normalizeModelMapping(provider.models),
    ...(proxy !== undefined && { proxy }),
    toolSearchEnabled: normalizeToolSearchEnabled(rawProvider.toolSearchEnabled),
    ...(typeof rawSupportsNestedToolResultMedia === 'boolean'
      ? { supportsNestedToolResultMedia: rawSupportsNestedToolResultMedia }
      : {}),
    ...(normalizeDisableExperimentalBetas(rawDisableExperimentalBetas) ? { disableExperimentalBetas: true } : {}),
    ...(model1mSupport !== undefined ? { model1mSupport } : {}),
    ...(imageGeneration !== undefined ? { imageGeneration } : {}),
  }
}

function buildImageGenerationManagedEnv(
  provider: SavedProvider,
): Record<string, string> {
  const imageGeneration = normalizeImageGeneration(provider.imageGeneration)
  if (!imageGeneration) return {}

  return {
    [IMAGE_GENERATION_PROVIDER_KIND_ENV_KEY]: 'openai_images',
    [IMAGE_GENERATION_PROVIDER_ID_ENV_KEY]: provider.id,
    [IMAGE_GENERATION_BASE_URL_ENV_KEY]: imageGeneration.baseUrl ?? provider.baseUrl,
    [IMAGE_GENERATION_API_KEY_ENV_KEY]: imageGeneration.apiKey ?? provider.apiKey,
    [IMAGE_GENERATION_MODEL_ENV_KEY]: imageGeneration.model,
    [IMAGE_GENERATION_PROTOCOL_ENV_KEY]: imageGeneration.protocol ?? 'openai_images',
  }
}

function defaultProviderOrder(providers: SavedProvider[]): string[] {
  return [
    ...providers.map((provider) => provider.id),
    ...BUILT_IN_PROVIDER_IDS,
  ]
}

function normalizeProviderOrder(value: unknown, providers: SavedProvider[]): string[] {
  const providerIds = providers.map((provider) => provider.id)
  const knownIds = new Set<string>([
    ...providerIds,
    ...BUILT_IN_PROVIDER_IDS,
  ])
  const source = Array.isArray(value)
    ? value
    : defaultProviderOrder(providers)
  const seen = new Set<string>()
  const order: string[] = []

  for (const id of source) {
    if (typeof id !== 'string' || !knownIds.has(id) || seen.has(id)) continue
    seen.add(id)
    order.push(id)
  }

  for (const id of defaultProviderOrder(providers)) {
    if (seen.has(id)) continue
    seen.add(id)
    order.push(id)
  }

  return order
}

// Readers can skip an unsupported record. A writer would erase it when
// serializing the filtered list, so check the original snapshot before edits.
export function assertProviderIndexWritable(raw: Buffer | undefined): void {
  if (!raw) return
  const text = decodeJsonText(raw)
  if (!text.trim()) return
  const index = parseStoredJson(text)
  if (!isRecord(index) || !Array.isArray(index.providers) || !index.providers.every(isSavedProvider)) {
    throw ApiError.conflict('The provider index contains unsupported records. Check providers.json before saving.')
  }
}

export function providerEnvForWrite(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (!isRecord(value)) {
    throw ApiError.conflict('Invalid stored environment. Preserve the settings file for inspection.')
  }
  return value
}

export function normalizeProvidersIndex(value: unknown): ProvidersIndex | null {
  if (!isRecord(value) || !Array.isArray(value.providers)) {
    return null
  }

  const {
    activeProviderId: legacyActiveProviderId,
    providerOrder: rawProviderOrder,
    officialProviderModels: rawOfficialProviderModels,
    ...rest
  } = value
  const schemaVersion = typeof value.schemaVersion === 'number' ? value.schemaVersion : 1
  const providers = value.providers
    .filter(isSavedProvider)
    .map((provider) => normalizeSavedProvider(provider))
    .map((provider) => schemaVersion < PROVIDER_TOOL_SEARCH_OPT_IN_SCHEMA_VERSION
      ? { ...provider, toolSearchEnabled: false }
      : provider)
  const rawActiveId =
    typeof value.activeId === 'string'
      ? value.activeId
      : typeof legacyActiveProviderId === 'string'
        ? legacyActiveProviderId
        : null
  const activeId = rawActiveId && (
    providers.some((provider) => provider.id === rawActiveId) ||
    isOpenAIOfficialProviderId(rawActiveId) ||
    isGrokOfficialProviderId(rawActiveId) ||
    isDeepSeekAccountProviderId(rawActiveId)
  )
    ? rawActiveId
    : null
  const officialProviderModels: Record<string, unknown> = isRecord(rawOfficialProviderModels)
    ? { ...rawOfficialProviderModels }
    : {}
  for (const id of BUILT_IN_PROVIDER_IDS) {
    if (isProviderModels(officialProviderModels[id])) {
      officialProviderModels[id] = normalizeModelMapping(officialProviderModels[id])
    } else {
      delete officialProviderModels[id]
    }
  }
  // Readers can see an index the startup migration has not rewritten yet.
  const deepSeekAccountModels = officialProviderModels[DEEPSEEK_ACCOUNT_PROVIDER_ID]
  if (
    schemaVersion < PROVIDER_DEEPSEEK_ACCOUNT_MODEL_IDS_SCHEMA_VERSION &&
    isProviderModels(deepSeekAccountModels)
  ) {
    officialProviderModels[DEEPSEEK_ACCOUNT_PROVIDER_ID] =
      migrateLegacyDeepSeekAccountModels(deepSeekAccountModels)
  }

  return {
    ...rest,
    schemaVersion,
    activeId,
    providers,
    providerOrder: normalizeProviderOrder(rawProviderOrder, providers),
    officialProviderModels,
  }
}

// Runtime-only tombstones for old saved records that omitted these fields.
// Do not expose retired gateways, URLs or promotional metadata as presets.
const RETIRED_PROVIDER_RUNTIME: Record<string, {
  defaultEnv?: Record<string, string>
  modelContextWindows: Record<string, number>
}> = {
  magpie: {
    defaultEnv: { ANTHROPIC_AUTH_TOKEN: MAGPIE_CLIENT_KEY },
    modelContextWindows: {},
  },
  shengsuanyun: {
    defaultEnv: { API_TIMEOUT_MS: '3000000', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    modelContextWindows: {
      'anthropic/claude-sonnet-4.6': 1000000,
      'anthropic/claude-haiku-4.5:thinking': 200000,
      'anthropic/claude-opus-4.7': 1000000,
    },
  },
  xuanshuapi: {
    defaultEnv: { CLAUDE_CODE_SUBAGENT_MODEL: 'claude-sonnet-5' },
    modelContextWindows: {
      'claude-opus-5': 1000000, 'claude-fable-5': 1000000, 'claude-opus-4-8': 1000000,
      'claude-sonnet-5': 1000000, 'claude-haiku-4-5': 200000, 'claude-haiku-4-5-20251001': 200000,
    },
  },
  fennoai: {
    modelContextWindows: {
      'claude-opus-5': 1000000, 'claude-opus-4-8': 1000000, 'claude-sonnet-5': 1000000,
      'claude-sonnet-4-6': 200000, 'claude-haiku-4-5': 200000, 'claude-haiku-4-5-20251001': 200000,
    },
  },
  qiniuai: {
    modelContextWindows: {
      'deepseek/deepseek-v4-pro': 1000000, 'deepseek/deepseek-v4-flash': 1000000,
      'z-ai/glm-5.2': 1000000, 'z-ai/glm-5.1': 200000, 'moonshotai/kimi-k3': 262144,
      'moonshotai/kimi-k2.7-code': 262144, 'minimax/minimax-m3': 1000000,
    },
  },
}

export function getPresetDefaultEnv(presetId: string): Record<string, string> {
  return PROVIDER_PRESETS.find((preset) => preset.id === presetId)?.defaultEnv
    ?? (Object.hasOwn(RETIRED_PROVIDER_RUNTIME, presetId) ? RETIRED_PROVIDER_RUNTIME[presetId]?.defaultEnv : undefined)
    ?? {}
}

export function getPresetReasoningProviderKind(
  presetId: string,
): ModelReasoningProviderKind | undefined {
  return PROVIDER_PRESETS.find((preset) => preset.id === presetId)?.reasoningProviderKind
}

function omitAuthEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !AUTH_ENV_KEYS.has(key.toUpperCase())),
  )
}

export function getPresetAuthStrategy(presetId: string): ProviderAuthStrategy {
  return PROVIDER_PRESETS.find((preset) => preset.id === presetId)?.authStrategy ?? 'auth_token'
}

/**
 * Per-model protocol rules for path-bound gateways. Resolved from the preset
 * rather than the saved provider on purpose: the rules ship with the app version,
 * so they need neither persistence nor a migration nor an edit-form control.
 */
export function getPresetModelApiFormats(presetId: string): ModelApiFormatRule<ModelApiFormat>[] {
  return PROVIDER_PRESETS.find((preset) => preset.id === presetId)?.modelApiFormats ?? []
}

export function getPresetUpstreamHeaders(presetId: string): Record<string, string> {
  return PROVIDER_PRESETS.find((preset) => preset.id === presetId)?.upstreamHeaders ?? {}
}

/**
 * The format this provider's record stands for.
 *
 * Normally that is simply the saved `apiFormat`. A preset that declares per-model
 * rules is the exception: a single recorded value cannot express a per-model
 * split, so the preset — not the record — is authoritative for those. Without
 * this, anything that writes the record an unhelpful format (a cc-switch import
 * defaulting to anthropic, a hand edit, the format dropdown) would silently
 * disable every rule and point the CLI straight at the upstream.
 */
export function resolveProviderApiFormat(
  provider: Pick<SavedProvider, 'presetId' | 'apiFormat'>,
): ApiFormat {
  const providerFormat = provider.apiFormat ?? 'anthropic'
  if (getPresetModelApiFormats(provider.presetId).length === 0) return providerFormat
  return PROVIDER_PRESETS.find((preset) => preset.id === provider.presetId)?.apiFormat ?? providerFormat
}

function getPresetModelContextWindows(presetId: string): Record<string, number> {
  return PROVIDER_PRESETS.find((preset) => preset.id === presetId)?.modelContextWindows
    ?? (Object.hasOwn(RETIRED_PROVIDER_RUNTIME, presetId) ? RETIRED_PROVIDER_RUNTIME[presetId]?.modelContextWindows : undefined)
    ?? {}
}

function getProviderCapabilityEnv(
  provider: SavedProvider,
  models: SavedProvider['models'],
): Record<string, string> {
  // A future format in an existing record has no protocol-specific profile.
  // Keep model defaults here and let the proxy reject an unsupported route.
  const apiFormat = ApiFormatSchema.safeParse(resolveProviderApiFormat(provider)).data
  const providerKind = getPresetReasoningProviderKind(provider.presetId)
  return {
    ...(models.fable
      ? {
          ANTHROPIC_DEFAULT_FABLE_MODEL_SUPPORTED_CAPABILITIES:
            getClaudeCodeModelCapabilities(models.fable, apiFormat, undefined, providerKind),
        }
      : {}),
    ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES:
      getClaudeCodeModelCapabilities(models.haiku, apiFormat, undefined, providerKind),
    ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES:
      getClaudeCodeModelCapabilities(models.sonnet, apiFormat, undefined, providerKind),
    ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES:
      getClaudeCodeModelCapabilities(models.opus, apiFormat, undefined, providerKind),
  }
}

export function resolveProviderApiKey(
  provider: SavedProvider,
  presetDefaultEnv: Record<string, string>,
): string {
  if (supportsEnvironmentAuth(resolveProviderApiFormat(provider))) return provider.apiKey.trim()
  return provider.apiKey
    || presetDefaultEnv.ANTHROPIC_AUTH_TOKEN
    || presetDefaultEnv.ANTHROPIC_API_KEY
    || ''
}

export function buildProviderAuthEnv(
  provider: SavedProvider,
  presetDefaultEnv: Record<string, string>,
  needsProxy: boolean,
): Record<string, string> {
  if (needsProxy) {
    return { ANTHROPIC_API_KEY: 'proxy-managed' }
  }

  const strategy = provider.authStrategy ?? getPresetAuthStrategy(provider.presetId)
  const key = resolveProviderApiKey(provider, presetDefaultEnv)

  switch (strategy) {
    case 'api_key':
      return key ? { ANTHROPIC_API_KEY: key } : {}
    case 'auth_token':
    case 'auth_token_empty_api_key':
      return {
        ANTHROPIC_API_KEY: '',
        ...(key ? { ANTHROPIC_AUTH_TOKEN: key } : {}),
      }
    case 'dual_same_token':
      return key ? { ANTHROPIC_API_KEY: key, ANTHROPIC_AUTH_TOKEN: key } : {}
    case 'dual_dummy':
      return { ANTHROPIC_API_KEY: 'dummy', ANTHROPIC_AUTH_TOKEN: 'dummy' }
  }
}

export function getManagedEnvKeys(): string[] {
  const keys = new Set<string>(MANAGED_PROVIDER_ENV_KEYS)
  for (const preset of [...PROVIDER_PRESETS, ...Object.values(RETIRED_PROVIDER_RUNTIME)]) {
    for (const key of Object.keys(preset.defaultEnv ?? {})) {
      keys.add(key)
    }
  }
  return [...keys]
}

export function providerNeedsProxy(
  apiFormat: ApiFormat,
  supportsNestedToolResultMedia?: boolean,
): boolean {
  return apiFormat !== 'anthropic' || supportsNestedToolResultMedia === false
}

export function usesAccountProxy(provider: SavedProvider): boolean {
  return provider.credentialSource?.kind === 'echoflowsihub-app-oauth'
    || provider.credentialSource?.kind === 'echoflow-main-free'
    || provider.credentialSource?.kind === 'echoflow-token'
}

const processRevisionKey = randomBytes(32)

export function accountProxyRevision(provider: SavedProvider, authorization?: string | null): string {
  const route = JSON.stringify([
    provider.id, provider.presetId, provider.baseUrl, provider.apiFormat, provider.credentialSource,
  ])
  // A legacy writer can replace a saved Key without a keyRevision. Scope the
  // comparison to this process, or to the authenticated CLI/host handoff.
  // OAuth and welfare credentials rotate independently of their saved source.
  if (provider.credentialSource?.kind === 'echoflow-token') {
    return createHmac('sha256', authorization ?? processRevisionKey).update(route).update(provider.apiKey).digest('hex')
  }
  return createHash('sha256').update(route).digest('hex')
}

export function savedProviderNeedsProxy(provider: SavedProvider): boolean {
  return usesAccountProxy(provider) || providerNeedsProxy(resolveProviderApiFormat(provider), provider.supportsNestedToolResultMedia)
}

function clientIdentityPolicy(provider: SavedProvider, format: ApiFormat): string | undefined {
  if (provider.requestCompatibility?.omitClientIdentity !== true || provider.credentialSource ||
      provider.runtimeKind !== 'anthropic_compatible' || isBuiltInProviderId(provider.id) ||
      isBuiltInProviderId(provider.presetId) || provider.presetId === 'official' ||
      provider.presetId === 'echoflowsihub' || isMagpieProvider(provider) ||
      !supportsClientIdentityOption(format, provider.baseUrl)) return

  // A helper request can use a different protocol from the main model. The CLI
  // needs the proxy's ordered rules to decide for each model.
  const rules = getPresetModelApiFormats(provider.presetId)
  return rules.length ? JSON.stringify(rules) : 'omit'
}

export function buildProviderManagedEnv(
  provider: SavedProvider,
  options?: { proxyPath?: string; serverPort?: number },
): Record<string, string> {
  if (provider.runtimeKind === 'openai_oauth') {
    return buildOpenAIOfficialRuntimeEnv(provider.models)
  }
  if (provider.runtimeKind === 'grok_oauth') {
    return buildGrokOfficialRuntimeEnv(provider.models)
  }
  if (provider.runtimeKind === 'deepseek_oauth') {
    // Same request shape as the DeepSeek API provider; only the credential
    // differs (see applyDeepSeekAccountRuntimeEnv).
    return applyDeepSeekAccountRuntimeEnv(
      buildProviderManagedEnv(
        {
          ...provider, runtimeKind: 'anthropic_compatible', apiKey: '',
          requestCompatibility: withoutClientIdentityOption(provider.requestCompatibility),
        },
        options,
      ),
    )
  }

  const apiFormat: ApiFormat = resolveProviderApiFormat(provider)
  // Anthropic-format providers normally connect directly to the upstream. When
  // the provider opts out of nested tool-result media, route through the proxy
  // so images/documents are lifted out of tool_result before forwarding. A
  // preset with per-model rules resolves to an OpenAI format here, which also
  // forces the proxy — the only place those rules are applied.
  const needsProxy = savedProviderNeedsProxy(provider)
  const proxyPath = options?.proxyPath ?? '/proxy'
  const serverPort = options?.serverPort ?? 3456
  const baseUrl = needsProxy
    ? `http://127.0.0.1:${serverPort}${proxyPath}`
    : provider.baseUrl

  const models = runtimeModelMapping(provider.models)
  const runtimeModels = resolveProviderRuntimeModels({ ...provider, models })
  const fable52 = 'claude-fable-5-2'
  const modelContextWindows = {
    ...(Object.values(models).some(model => normalizeModelContextKey(model) === fable52) && { [fable52]: 1_000_000 }),
    ...getPresetModelContextWindows(provider.presetId),
    ...(provider.modelContextWindows ?? {}),
  }

  const presetDefaultEnv = getPresetDefaultEnv(provider.presetId)
  const providerCapabilityEnv = getProviderCapabilityEnv(provider, models)
  const maxOutputTokens = provider.requestCompatibility?.maxOutputTokens
  const clientIdentity = clientIdentityPolicy(provider, apiFormat)

  return {
    ...providerCapabilityEnv,
    ...omitAuthEnv(presetDefaultEnv),
    ...(clientIdentity && { [PROVIDER_CLIENT_IDENTITY_ENV_KEY]: clientIdentity }),
    ...(typeof maxOutputTokens === 'number' && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 && {
      [PROVIDER_MAX_OUTPUT_TOKENS_ENV_KEY]: String(maxOutputTokens),
    }),
    ...(provider.autoCompactWindow !== undefined && {
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(provider.autoCompactWindow),
    }),
    ...(Object.keys(modelContextWindows).length > 0 && {
      [MODEL_CONTEXT_WINDOWS_ENV_KEY]: JSON.stringify(modelContextWindows),
    }),
    ...(provider.modelMaxOutputTokens && Object.keys(provider.modelMaxOutputTokens).length > 0 && {
      [MODEL_MAX_OUTPUT_TOKENS_ENV_KEY]: JSON.stringify(provider.modelMaxOutputTokens),
    }),
    ...(apiFormat === 'anthropic' && {
      ENABLE_TOOL_SEARCH: provider.toolSearchEnabled === true ? 'true' : 'false',
    }),
    ...(provider.disableExperimentalBetas === true && {
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
    }),
    ANTHROPIC_BASE_URL: baseUrl,
    ...buildProviderAuthEnv(provider, presetDefaultEnv, needsProxy),
    ANTHROPIC_MODEL: runtimeModels.main,
    ...(runtimeModels.fable && {
      ANTHROPIC_DEFAULT_FABLE_MODEL: runtimeModels.fable,
    }),
    ANTHROPIC_DEFAULT_HAIKU_MODEL: runtimeModels.haiku,
    ANTHROPIC_DEFAULT_SONNET_MODEL: runtimeModels.sonnet,
    ANTHROPIC_DEFAULT_OPUS_MODEL: runtimeModels.opus,
    ...attributionHeaderEnvForModel(runtimeModels.main),
    ...buildImageGenerationManagedEnv(provider),
  }
}

function readProvidersIndexSync(configDir: string): ProvidersIndex | null {
  const file = path.join(getEchoFlowInternalDir(configDir), 'providers.json')
  const raw = decodeJsonText(fs.readFileSync(file))
  return normalizeProvidersIndex(parseStoredJson(raw))
}

type ActiveProviderOptions = {
  selectedModelId?: string
  serverPort?: number
  standaloneProxy?: (provider: SavedProvider | null) => { serverPort: number; proxyPath: string }
}

export function readActiveProviderManagedEnv(
  configDir: string,
  options?: ActiveProviderOptions,
): Record<string, string> | null {
  let provider: SavedProvider | undefined
  try {
    const index = readProvidersIndexSync(configDir)
    if (!index?.activeId) return null

    if (isOpenAIOfficialProviderId(index.activeId)) {
      return buildOpenAIOfficialRuntimeEnv(index.officialProviderModels[OPENAI_OFFICIAL_PROVIDER_ID])
    }
    if (isGrokOfficialProviderId(index.activeId)) {
      return buildGrokOfficialRuntimeEnv(index.officialProviderModels[GROK_OFFICIAL_PROVIDER_ID])
    }
    if (isDeepSeekAccountProviderId(index.activeId)) {
      const models = index.officialProviderModels[DEEPSEEK_ACCOUNT_PROVIDER_ID]
      return buildProviderManagedEnv(
        { ...DEEPSEEK_ACCOUNT_PROVIDER, ...(models && { models }) },
        { serverPort: options?.serverPort },
      )
    }

    provider = index.providers.find((entry) => entry.id === index.activeId)
    if (!provider) return null
    if (!options?.standaloneProxy || !savedProviderNeedsProxy(provider)) {
      return buildProviderManagedEnv(provider, { serverPort: options?.serverPort })
    }
  } catch {
    return null
  }
  // Bind from the same snapshot as the runtime environment. A listener
  // failure must propagate instead of falling back to another account.
  const proxy = options.standaloneProxy(provider)
  // Account providers allow picks outside the mapped slots. Preserve the
  // pick through both CLI settings passes so the proxy can check its eligibility.
  if (options.selectedModelId && usesAccountProxy(provider)) {
    provider = { ...provider, models: { ...provider.models, main: options.selectedModelId } }
  }
  return buildProviderManagedEnv(provider, proxy)
}

export type SavedProviderRuntime = {
  provider: SavedProvider
  needsProxy: boolean
}

/**
 * Read one saved API provider by id for a per-Agent route. Account sign-ins
 * (OpenAI/Grok/DeepSeek) and Claude Official carry their credential in the
 * process-wide transport, so they cannot serve a single request in a process
 * that runs another provider; they are reported as missing here.
 */
export function readSavedProviderRuntime(
  configDir: string,
  providerId: string,
): SavedProviderRuntime | null {
  try {
    const index = readProvidersIndexSync(configDir)
    const provider = index?.providers.find((entry) => entry.id === providerId)
    if (
      !provider ||
      provider.runtimeKind !== 'anthropic_compatible' ||
      provider.presetId === 'official'
    ) return null
    return {
      provider,
      needsProxy: savedProviderNeedsProxy(provider),
    }
  } catch {
    return null
  }
}

export function activeProviderNeedsProxy(configDir: string): boolean {
  try {
    const index = readProvidersIndexSync(configDir)
    if (
      !index?.activeId ||
      isOpenAIOfficialProviderId(index.activeId) ||
      isGrokOfficialProviderId(index.activeId) ||
      isDeepSeekAccountProviderId(index.activeId)
    ) {
      return false
    }

    const provider = index.providers.find((entry) => entry.id === index.activeId)
    if (!provider) return false

    // Keep in sync with buildProviderManagedEnv: anthropic-format providers
    // that opt out of nested tool-result media also route through the proxy,
    // and a preset with per-model rules resolves to an OpenAI format.
    return savedProviderNeedsProxy(provider)
  } catch {
    return false
  }
}

export function mergeActiveProviderManagedEnv(
  settingsEnv: Record<string, string>,
  configDir: string,
  options?: ActiveProviderOptions,
): Record<string, string> {
  const activeProviderEnv = readActiveProviderManagedEnv(configDir, options)
  if (!activeProviderEnv) {
    // A lost index can leave the desktop's generic /proxy in managed settings.
    // A standalone CLI must never follow that listener's current default.
    if (options?.standaloneProxy && settingsEnv.ANTHROPIC_API_KEY === 'proxy-managed' &&
        isLocalProtocolProxy(settingsEnv.ANTHROPIC_BASE_URL)) {
      const { serverPort, proxyPath } = options.standaloneProxy(null)
      return { ...settingsEnv, ANTHROPIC_BASE_URL: `http://127.0.0.1:${serverPort}${proxyPath}` }
    }
    return settingsEnv
  }

  const cleanedEnv = { ...settingsEnv }
  for (const key of getManagedEnvKeys()) {
    delete cleanedEnv[key]
  }
  return {
    ...cleanedEnv,
    ...activeProviderEnv,
  }
}
