/**
 * Provider Service — preset-based provider configuration
 *
 * Storage: <EchoFlow config root>/echoflow-code/providers.json (lightweight index)
 * Active provider env vars written to <EchoFlow config root>/echoflow-code/settings.json
 * (isolated from the original Claude Code's ~/.claude/settings.json)
 */

import * as fs from 'fs/promises'
import * as path from 'path'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { stringifyJsonUpdate } from '../../utils/jsonRead.js'
import { PROVIDER_DERIVED_ENV_KEYS } from '../../utils/managedEnvConstants.js'
import { isLoopbackHost } from '../h5AccessPolicy.js'
import { FREE_BUDGET_REFERENCE } from '../proxy/echoFlowMainFreeRetry.js'
import { isVertexEndpointUrl } from '../proxy/geminiEndpoint.js'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { ApiError } from '../middleware/errorHandler.js'
import { buildOpenaiEndpoint } from '../proxy/openaiEndpoint.js'
import { normalizeAnthropicBaseUrl } from '../../services/api/anthropicBaseUrl.js'
import { redactDiagnosticText } from './diagnosticRedaction.js'
import {
  assertJsonFileUnchanged, normalizeJsonObject, readRecoverableJsonFile, replaceSnapshot, withJsonFileLease,
  type CommitJsonUpdate, type JsonFileSnapshot, type JsonFileUpdate,
} from './recoverableJsonFile.js'
import { assertProviderSettingsReady, commitProviderSettings, recoverProviderSettings } from './providerSettingsCommit.js'
import { ManagedSettingsService } from './managedSettingsService.js'
import { getTraceSettingsRevision, isTraceCaptureEnabled } from './traceCaptureService.js'
import { attributionHeaderEnvForModel } from './attributionHeaderPolicy.js'
import { anthropicToOpenaiChat } from '../proxy/transform/anthropicToOpenaiChat.js'
import { anthropicToOpenaiResponses } from '../proxy/transform/anthropicToOpenaiResponses.js'
import { isCloudProbeTarget, probeCloudProvider } from './providerRequestCompatibility.js'
import { resolveRequestCompatibility } from '../proxy/transform/requestCompatibility.js'
import { hoistToolResultMediaForCompatibility, shouldHoistNestedToolResultMedia } from '../proxy/transform/anthropicMediaHoist.js'
import { getChatResponseError, openaiChatToAnthropic } from '../proxy/transform/openaiChatToAnthropic.js'
import { responsesTerminalStop } from '../proxy/transform/openaiResponsesTerminal.js'
import { openaiResponsesToAnthropic } from '../proxy/transform/openaiResponsesToAnthropic.js'
import type { AnthropicRequest } from '../proxy/transform/types.js'
import {
  OPENAI_OFFICIAL_PROVIDER,
  isOpenAIOfficialProviderId,
} from './openaiOfficialProvider.js'
import { hahaOpenAIOAuthService } from './hahaOpenAIOAuthService.js'
import { hahaOAuthService } from './hahaOAuthService.js'
import {
  ECHOFLOWSIHUB_OAUTH, EchoFlowSiHubError, echoFlowSiHubOAuthService, sameSiHubGrant, siHubGrantChanged,
} from './echoFlowSiHubOAuthService.js'
import { ECHOFLOW_BASE_URLS, echoFlowAccountService } from './echoflowApiService.js'
import { ECHOFLOW_MAIN_FREE_BASE_URL, echoFlowMainFreeService } from './echoFlowMainFreeService.js'
import {
  GROK_MODEL_CATALOG_ENV_KEY,
  GROK_OFFICIAL_PROVIDER,
  isGrokOfficialProviderId,
} from './grokOfficialProvider.js'
import {
  DEEPSEEK_ACCOUNT_PROVIDER,
  isDeepSeekAccountProviderId,
} from './deepseekAccountProvider.js'
import { hahaDeepSeekOAuthService } from './hahaDeepSeekOAuthService.js'
import {
  CLAUDE_OFFICIAL_DEFAULT_MODELS,
} from './claudeOfficialRuntime.js'
import { modelSelection, SettingsService } from './settingsService.js'
import { readLocalRedactionState, shouldForceProxyForRedaction } from '../../services/localRedactionGuard.js'
import {
  fetchMagpieModels,
  isMagpieProvider,
  MAGPIE_DEFAULT_PORT,
  magpieBaseUrl,
  magpieModelLimits,
  normalizeMagpieBaseUrl,
  resolveMagpieBaseUrl,
  probeMagpie,
  type MagpieModel,
  type MagpieStatus,
} from './magpieGateway.js'
import { ensureMagpieAgentPlugin } from './magpieAgentPlugin.js'
import { hahaGrokOAuthService } from './hahaGrokOAuthService.js'
import {
  assertSupportedSchema,
  CURRENT_PROVIDER_INDEX_SCHEMA_VERSION,
  ensureSettingsFileUpgraded,
} from './persistentStorageMigrations.js'
import {
  accountProxyRevision,
  assertProviderIndexWritable,
  buildProviderAuthEnv,
  buildProviderManagedEnv,
  getManagedEnvKeys,
  getPresetAuthStrategy,
  getPresetDefaultEnv,
  getPresetModelApiFormats,
  getPresetReasoningProviderKind,
  getPresetUpstreamHeaders,
  managedModelId,
  normalizeImageGeneration,
  normalizeModelMapping,
  normalizeProviderProxyConfig,
  normalizeProvidersIndex,
  normalizeSavedProvider,
  providerEnvForWrite,
  readSavedProviderRuntime,
  runtimeModelMapping,
  runtimeProviderProxy,
  providerNeedsProxy,
  resolveProviderApiFormat,
  resolveProviderApiKey,
} from './providerRuntimeEnv.js'
import {
  resolveEchoFlowSiHubFormat,
  resolveModelApiBaseUrl,
  resolveModelApiRule,
  withoutClientIdentityOption,
  type ModelApiFormatRule,
} from '../../shared/modelApiFormats.js'
import { resolveModelReasoningProfile } from '../../shared/modelReasoning.js'
import { isFullProviderSettingsEnv, resolveProviderSlotModelId } from '../../shared/providerModelSlots.js'
import { applyUpstreamHeaders, resolveUpstreamHeaders } from '../proxy/upstreamHeaders.js'
import {
  getNetworkProxyFetchOptions,
  getNetworkProxyUrl,
  loadNetworkSettings,
  type NetworkSettings,

  resolveProviderNetworkSettings,
} from './networkSettings.js'
import { normalizeModelStringForAPI } from '../../utils/model/model.js'
import { sequential } from '../../utils/sequential.js'
import type {
  SavedProvider,
  EchoFlowTokenSource,
  EchoFlowSiHubSource,
  EchoFlowMainFreeSource,
  ProviderProxyConfig,
  ProvidersIndex,
  ProviderSettingsChange,
  CreateProviderInput,
  UpdateProviderInput,
  TestProviderInput,
  ProviderTestResult,
  ProviderTestStepResult,
  ApiFormat,
  ModelApiFormat,
  ModelMapping,
  ProviderAuthStrategy,
  RequestCompatibility,
} from '../types/provider.js'
import {
  BUILT_IN_PROVIDER_IDS,
  ApiFormatSchema,
  ECHOFLOWSIHUB_DISPLAY_NAME,
  EchoFlowSiHubSourceSchema,
  EchoFlowMainFreeSourceSchema,
  EchoFlowTokenInputSchema,
  ProviderEditRevisionSchema,
  CLAUDE_OFFICIAL_PROVIDER_ID,
  DEEPSEEK_ACCOUNT_PROVIDER_ID,
  GROK_OFFICIAL_PROVIDER_ID,
  OPENAI_OFFICIAL_PROVIDER_ID,
  isBuiltInProviderId,
  supportsEnvironmentAuth,
} from '../types/provider.js'
import { LEGACY_PERSISTED_TAGS, readEnvWithLegacy } from '../../shared/brandCompatibility.js'

type ProviderAuthStatus = {
  hasAuth: boolean
  source: 'agentmates-provider' | typeof LEGACY_PERSISTED_TAGS.providerSource | 'claude-oauth' | 'openai-oauth' | 'grok-oauth' | 'deepseek-oauth' | 'echoflowsihub-app-oauth' | 'echoflow-main-free' | 'original-settings' | 'env' | 'none'
  activeProvider?: string
}

export type ProxyProvider = {
  echoflowsihub?: EchoFlowSiHubSource
  echoflowMainFree?: EchoFlowMainFreeSource
  id: string
  name: string
  baseUrl: string
  apiKey: string
  apiFormat: ApiFormat
  supportsNestedToolResultMedia: boolean
  authStrategy: ProviderAuthStrategy
  modelApiFormats: ModelApiFormatRule<ModelApiFormat>[]
  upstreamHeaders: Record<string, string>
  requestCompatibility?: RequestCompatibility
  proxy?: ProviderProxyConfig
}

// Keep the single path segment expected by the CLI's loopback access-token guard.
// Only this server process owns the snapshot. A retired reference never resolves by provider ID.
const PROCESS_PROXY_PREFIX = '~process-'
export function isProcessProxyReference(id?: string): boolean {
  return id?.startsWith(PROCESS_PROXY_PREFIX) === true
}

export type ProviderProcessBinding = {
  controller: AbortController
  proxy?: ProviderProxyConfig
  updateRecordingPermission?: (canRecordInput?: boolean) => boolean
  prepareKeyRefresh: () => Promise<(() => void) | undefined>
  validateKey?: () => void
  onRevoke?: () => void
}

export function beginProviderTrace(sessionId: string | null, canRecord: () => boolean) {
  const id = sessionId?.trim()
  if (!id) return null
  try {
    if (!canRecord()) return null
    const revision = getTraceSettingsRevision()
    if (!revision) return null
    if (!isTraceCaptureEnabled()) return null
    return { sessionId: id, canWrite: () => canRecord() && getTraceSettingsRevision() === revision }
  } catch {
    // An unavailable trace directory must not prevent forwarding.
    return null
  }
}

type ProcessBinding = Pick<ProviderProcessBinding, 'controller' | 'onRevoke' | 'updateRecordingPermission' | 'validateKey'> & {
  nativeModelId?: string
}
// Native grants share revocation with CLI bindings, but a symbol can never
// be resolved by the desktop's /proxy/providers/:id HTTP endpoint.
const processProxies = new Map<string | symbol, { config: ProxyProvider; binding: ProcessBinding }>()
const pendingProviderReads = new Set<{ id: string; revoked: boolean; siHubRevoked?: boolean; nativeModelId?: string }>()

type EchoFlowProviderChange = 'authorize' | 'sync' | 'select'

function revokeProcessBinding(binding: ProcessBinding) {
  binding.controller.abort()
  binding.onRevoke?.()
}

function registerProcessProxy(reference: string | symbol, config: ProxyProvider, binding: ProcessBinding) {
  processProxies.set(reference, { config, binding })
  binding.controller.signal.addEventListener('abort', () => processProxies.delete(reference), { once: true })
}

function revokeProcessProxies(providerId: string, nativeChanged?: (modelId: string) => boolean) {
  const revoked = (modelId?: string) => !nativeChanged || (modelId !== undefined && nativeChanged(modelId))
  for (const read of pendingProviderReads) {
    if (read.id === providerId && revoked(read.nativeModelId)) read.revoked = true
  }
  for (const { config, binding } of processProxies.values()) {
    if (config.id !== providerId || !revoked(binding.nativeModelId)) continue
    revokeProcessBinding(binding)
  }
}

// Only Electron's SystemProxyBridge advertises this exact listen(0) origin
// through the dedicated variable. A loopback HTTP(S)_PROXY is an ordinary proxy.
function nativeSystemBridgePort(network: NetworkSettings, proxyUrl: string | null): number | undefined {
  if (network.proxy.mode !== 'system' || !proxyUrl ||
      proxyUrl !== readEnvWithLegacy(process.env, 'SYSTEM_PROXY_URL') || !URL.canParse(proxyUrl)) return
  const port = Number(new URL(proxyUrl).port)
  return port >= 1024 && proxyUrl === `http://127.0.0.1:${port}` ? port : undefined
}

const DEFAULT_INDEX: ProvidersIndex = {
  schemaVersion: CURRENT_PROVIDER_INDEX_SCHEMA_VERSION,
  activeId: null,
  providers: [],
  providerOrder: [...BUILT_IN_PROVIDER_IDS],
  officialProviderModels: {},
}

export function toPublicProvider(provider: SavedProvider): SavedProvider {
  return {
    ...provider,
    apiKey: '',
    ...(provider.imageGeneration ? { imageGeneration: { ...provider.imageGeneration, apiKey: '' } } : {}),
  }
}

function isPermutation(candidateIds: string[], expectedIds: string[]): boolean {
  const expectedSet = new Set(expectedIds)
  const candidateSet = new Set(candidateIds)
  return (
    candidateIds.length === expectedIds.length &&
    candidateSet.size === candidateIds.length &&
    expectedIds.every((id) => candidateSet.has(id)) &&
    candidateIds.every((id) => expectedSet.has(id))
  )
}

function savedProviderIds(providers: SavedProvider[]): string[] {
  return providers.map((provider) => provider.id)
}

function fullProviderOrderIds(providers: SavedProvider[]): string[] {
  return [
    ...savedProviderIds(providers),
    ...BUILT_IN_PROVIDER_IDS,
  ]
}

function sortSavedProvidersByOrder(providers: SavedProvider[], providerOrder: string[]): SavedProvider[] {
  const byId = new Map(providers.map((provider) => [provider.id, provider]))
  return providerOrder
    .map((id) => byId.get(id))
    .filter((provider): provider is SavedProvider => provider !== undefined)
}

function mergeSavedOrderIntoDisplayOrder(providerOrder: string[], savedOrder: string[]): string[] {
  const savedSet = new Set(savedOrder)
  const queue = [...savedOrder]
  return providerOrder.map((id) => {
    if (!savedSet.has(id)) return id
    return queue.shift() ?? id
  })
}

// Older service callers rely on the same API format default as CreateProviderSchema.
type ProviderDraft = Omit<CreateProviderInput, 'apiFormat'> & { apiFormat?: ApiFormat }
type ProviderCreate = ProviderDraft & { activateOnSave?: boolean }
type ProviderEdit = UpdateProviderInput & {
  activateOnSave?: boolean
  expectedRevision?: string
  expectedCredentialSource?: UpdateProviderInput['credentialSource']
}
export type ExpectedEchoFlowProvider = { providerId: string; expectedRevision?: string }
export type LegacyMainTarget = Required<ExpectedEchoFlowProvider> & { signal: AbortSignal; isCurrent: () => boolean }
type CatalogUpdate = { previousRevision: string; editRevision: string }

// Include redacted credentials in the comparison without exposing a reusable
// hash of them. Restarting the host also expires outstanding edit forms.
const editRevisionKey = randomBytes(32)

export function providerEditRevision(provider: SavedProvider): string {
  return createHmac('sha256', editRevisionKey).update(JSON.stringify(provider)).digest('hex')
}

export function parseExpectedRevision(value: unknown): string | undefined {
  if (value === undefined) return
  const parsed = ProviderEditRevisionSchema.safeParse(value)
  if (!parsed.success) throw ApiError.badRequest('Invalid "expectedRevision" in request body')
  return parsed.data
}

export function assertProviderRevision(provider: SavedProvider | undefined, expectedRevision?: string) {
  if (expectedRevision !== undefined && (!provider || providerEditRevision(provider) !== expectedRevision)) {
    throw ApiError.conflict('This provider changed. Reload it before retrying.')
  }
}

function savedTokenSource(input: EchoFlowTokenSource, apiKey: string, existing?: SavedProvider): EchoFlowTokenSource {
  const { keyRevision: _ignored, ...source } = input
  if (!existing) return source
  const previous = existing.credentialSource
  const sameKey = existing.apiKey === apiKey
  // Attaching a legacy source to an account requires the same full key.
  const sameBinding = previous?.kind === source.kind && previous.endpoint === source.endpoint &&
    previous.tokenId === source.tokenId && previous.personal === source.personal &&
    (previous.accountId === source.accountId || (sameKey && (!previous.accountId || !source.accountId)))
  const next = sameBinding ? { ...previous, ...source } : source
  if (sameBinding && sameKey) return next
  return { ...next, keyRevision: crypto.randomUUID() }
}

function assertTokenEdit(existing: SavedProvider, input: ProviderEdit) {
  const source = existing.credentialSource
  const expected = input.expectedCredentialSource
  if (expected !== undefined && !isDeepStrictEqual(expected, source ? EchoFlowTokenInputSchema.safeParse(source).data : null)) {
    throw ApiError.badRequest('Manage EchoFlow credentials through the account controls')
  }
  // An initial server-side binding may reuse the canonical URL of a manual
  // provider. Replacing an existing binding also requires its saved revision.
  if (input.credentialSource) {
    if (existing.presetId !== 'echoflowai' || !input.apiKey?.trim() || (source && input.expectedRevision === undefined) ||
        (input.baseUrl ?? existing.baseUrl) !== ECHOFLOW_BASE_URLS[input.credentialSource.endpoint]) {
      throw ApiError.badRequest('Invalid EchoFlow account binding')
    }
    return
  }
  if (source?.kind !== 'echoflow-token') return
  if (input.credentialSource === null ||
      (input.apiKey !== undefined && input.apiKey !== existing.apiKey) ||
      (input.baseUrl !== undefined && input.baseUrl !== existing.baseUrl) ||
      (input.runtimeKind !== undefined && input.runtimeKind !== existing.runtimeKind)) {
    throw ApiError.badRequest('Manage EchoFlow credentials through the account controls')
  }
}

// Image generation inherits the text key unless it has its own credential.
// Preserve old destinations on unrelated edits, but never redirect a saved key.
function assertTokenImageDestination(
  provider: Pick<SavedProvider, 'credentialSource' | 'imageGeneration' | 'baseUrl' | 'apiKey'>,
  existing?: SavedProvider,
) {
  const image = provider.imageGeneration
  if (provider.credentialSource?.kind !== 'echoflow-token' || !image) return
  const destination = image.baseUrl || provider.baseUrl
  const key = image.apiKey || provider.apiKey
  const previous = existing?.imageGeneration
  const previousDestination = previous?.baseUrl || existing?.baseUrl
  if (previous && destination === previousDestination && key === (previous.apiKey || existing?.apiKey)) return
  if ((destination !== provider.baseUrl && key === provider.apiKey) ||
      (previous?.apiKey && key === previous.apiKey && destination !== previousDestination)) {
    throw ApiError.badRequest('Use a separate image API key for a different destination')
  }
}

function buildSavedProvider(input: ProviderDraft): SavedProvider {
  const imageGeneration = normalizeImageGeneration(input.imageGeneration)
  assertTokenImageDestination({ ...input, imageGeneration })
  return {
    id: crypto.randomUUID(),
    presetId: input.presetId,
    name: input.name,
    apiKey: input.apiKey,
    ...(input.credentialSource && { credentialSource: savedTokenSource(input.credentialSource, input.apiKey) }),
    ...(input.authStrategy !== undefined && { authStrategy: input.authStrategy }),
    baseUrl: input.baseUrl,
    apiFormat: input.apiFormat ?? 'anthropic',
    runtimeKind: input.runtimeKind ?? 'anthropic_compatible',
    models: normalizeModelMapping(input.models),
    ...(input.model1mSupport !== undefined && { model1mSupport: input.model1mSupport }),
    ...(input.autoCompactWindow !== undefined && { autoCompactWindow: input.autoCompactWindow }),
    ...(input.modelContextWindows !== undefined && { modelContextWindows: input.modelContextWindows }),
    ...(input.modelMaxOutputTokens !== undefined && { modelMaxOutputTokens: input.modelMaxOutputTokens }),
    toolSearchEnabled: input.toolSearchEnabled ?? false,
    ...(input.disableExperimentalBetas === true && { disableExperimentalBetas: true }),
    ...(input.supportsNestedToolResultMedia !== undefined && { supportsNestedToolResultMedia: input.supportsNestedToolResultMedia }),
    ...(input.requestCompatibility !== undefined && { requestCompatibility: input.requestCompatibility }),
    ...(imageGeneration !== undefined && { imageGeneration }),
    ...(input.proxy !== undefined && { proxy: input.proxy }),
    ...(input.notes !== undefined && { notes: input.notes }),
  }
}

function appendProvider(index: ProvidersIndex, input: ProviderDraft) {
  const provider = buildSavedProvider(input)
  index.providerOrder = appendNewProviderToOrder(index.providerOrder, provider.id, index.providers)
  index.providers.push(provider)
  return provider
}

function activateSavedProvider(index: ProvidersIndex, provider: SavedProvider) {
  if (!provider.apiKey.trim()) throw ApiError.badRequest('An API key is required to save and use this provider')
  index.activeId = provider.id
}

function appendNewProviderToOrder(providerOrder: string[], providerId: string, existingProviders: SavedProvider[]): string[] {
  const existingProviderIds = new Set(existingProviders.map((provider) => provider.id))
  const lastSavedIndex = providerOrder.reduce(
    (latest, id, index) => existingProviderIds.has(id) ? index : latest,
    -1,
  )
  if (lastSavedIndex !== -1) {
    return [
      ...providerOrder.slice(0, lastSavedIndex + 1),
      providerId,
      ...providerOrder.slice(lastSavedIndex + 1),
    ]
  }

  const firstBuiltInIndex = providerOrder.findIndex((id) => BUILT_IN_PROVIDER_IDS.includes(id as typeof BUILT_IN_PROVIDER_IDS[number]))
  if (firstBuiltInIndex === -1) return [...providerOrder, providerId]
  return [
    ...providerOrder.slice(0, firstBuiltInIndex),
    providerId,
    ...providerOrder.slice(firstBuiltInIndex),
  ]
}

// Provider and model routes use separate services but share one active index.
// Serialize their commits, leaving network probes outside the queue.
const queueProviderWrite = sequential(<T>(write: () => Promise<T>) => write())
let clearingProviderAt: string | undefined

// Pasted objects edit individual fields. Arrays, scalars and null replace the previous value.
function mergeSettingsFragment(stored: Record<string, unknown>, fragment: Record<string, unknown>): Record<string, unknown> {
  const edits = Object.entries(fragment).map(([key, value]) => {
    const previous = Object.hasOwn(stored, key) ? normalizeJsonObject(stored[key]) : null
    const patch = normalizeJsonObject(value)
    return [key, previous && patch ? mergeSettingsFragment(previous, patch) : value]
  })
  return { ...stored, ...Object.fromEntries(edits) }
}

function applySettingsChanges(settings: Record<string, unknown>, changes: ProviderSettingsChange[], editingActive: boolean) {
  const managed = new Set(getManagedEnvKeys())
  const next = { ...settings }
  const env = { ...providerEnvForWrite(settings.env) }
  for (const change of changes) {
    const { key, env: inEnv, previous } = change
    if (inEnv) {
      if (managed.has(key.toUpperCase()) || ('value' in change && typeof change.value !== 'string')) {
        throw ApiError.badRequest('Invalid provider environment edit')
      }
      next.env = env
    } else if (['env', 'model', 'modelContext', 'requestCompatibility', 'schemaVersion'].includes(key)) {
      throw ApiError.badRequest('This field is managed by the provider or the model picker')
    }
    const target = inEnv ? env : next
    const current = Object.hasOwn(target, key) ? target[key] : undefined
    if (!isDeepStrictEqual(current, previous)) {
      throw ApiError.conflict('Model settings changed while editing. Reload before retrying.')
    }
    if ('remove' in change) {
      if (!editingActive) throw ApiError.conflict('The active provider changed. Reload before removing settings.')
      delete env[key]
      continue
    }
    const { value } = change
    const stored = normalizeJsonObject(current)
    const fragment = normalizeJsonObject(value)
    Object.defineProperty(target, key, {
      value: stored && fragment ? mergeSettingsFragment(stored, fragment) : value,
      enumerable: true, configurable: true, writable: true,
    })
  }
  return next
}

export function siHubSource(provider?: SavedProvider | null) {
  const source = provider?.credentialSource
  return source?.kind === 'echoflowsihub-app-oauth' ? source : undefined
}

export function findSiHubProvider(
  { providers, activeId }: Pick<ProvidersIndex, 'providers' | 'activeId'>,
  source: Pick<EchoFlowSiHubSource, 'subject' | 'bindingId' | 'grantId'>,
  allowRebinding = false,
) {
  const accounts = providers.filter(provider => siHubSource(provider)?.subject === source.subject)
  const matching = accounts.filter(provider => siHubSource(provider)?.bindingId === source.bindingId)
  const current = matching.filter(provider => sameSiHubGrant(siHubSource(provider), source))
  const preferred = (entries: SavedProvider[]) => entries.find(provider => provider.id === activeId) ?? entries[0]
  // A duplicate saved before reauthorization may still have the same binding.
  // Keep a stale match visible to the writer so it can reject it under lease.
  return preferred(current) ?? preferred(matching) ?? (allowRebinding ? preferred(accounts) : undefined)
}

function freeModelUnavailable() {
  return new ApiError(409, 'Choose an available main station free model.', 'model_unavailable')
}

// A token can back several saved mappings. The order in the picker does not
// indicate which mapping the user meant to edit.
function boundEchoFlowProvider(
  matches: SavedProvider[], index: Pick<ProvidersIndex, 'activeId' | 'providers'>, expected?: ExpectedEchoFlowProvider,
) {
  if (expected !== undefined) {
    // A targeted refresh must still own the exact row after a catalog lookup.
    const [target, duplicate] = index.providers.filter(provider => provider.id === expected.providerId)
    if (!target?.id || duplicate || !matches.includes(target)) {
      throw ApiError.conflict('The EchoFlow provider changed. Reload it before retrying.')
    }
    assertProviderRevision(target, expected.expectedRevision)
    return target
  }
  if (matches.length < 2) return matches[0]
  const active = matches.find(provider => provider.id === index.activeId)
  if (!active) throw ApiError.conflict('Multiple EchoFlow providers match. Activate the intended provider before saving.')
  return active
}

function mainKeySource(provider: SavedProvider) {
  const source = provider.credentialSource
  if (provider.presetId === 'echoflowai' && provider.baseUrl === ECHOFLOW_BASE_URLS.main &&
      source?.kind === 'echoflow-token' && source.endpoint === 'main' && !source.personal) return source
}

export function legacyMainSource(provider: SavedProvider) {
  const source = mainKeySource(provider)
  return source?.accountId === undefined ? source : undefined
}

export function legacyMainTarget(
  index: Pick<ProvidersIndex, 'activeId' | 'providers'>, userId: string, token?: { id: string; key: string },
) {
  // A known binding takes priority over any legacy candidate. The editor
  // names a particular token, while first use can only infer one active row.
  if (index.providers.some(provider => {
    const source = mainKeySource(provider)
    return source?.accountId === userId && (!token || source.tokenId === token.id)
  })) return
  const candidates = index.providers.filter(provider => {
    const source = legacyMainSource(provider)
    return source && (!token || (source.tokenId === token.id && provider.apiKey === token.key))
  })
  const provider = boundEchoFlowProvider(candidates, index)
  if (!provider) return
  if (index.providers.filter(row => row.id === provider.id).length !== 1) {
    throw ApiError.conflict('Duplicate main station provider ID.')
  }
  return { provider, source: legacyMainSource(provider)! }
}

function needsFreeModelSelection(source: EchoFlowMainFreeSource, main: string, pick?: string) {
  return !source.freeModels.includes(main) || (pick !== undefined && !source.freeModels.includes(pick))
}

function assertCatalogSelection(provider: SavedProvider | undefined, id: string | undefined, effectiveId?: string) {
  if (!provider) return
  const source = provider.credentialSource
  if (source?.kind === 'echoflow-main-free') {
    const { data } = EchoFlowMainFreeSourceSchema.safeParse(source)
    if (!data || needsFreeModelSelection(data, id ?? provider.models.main, effectiveId)) throw freeModelUnavailable()
    return
  }
  if (source?.kind !== 'echoflowsihub-app-oauth') return
  if (id === undefined) {
    if (!echoFlowSiHubOAuthService.modelFormat(source, effectiveId ?? provider.models.main)) {
      throw new ApiError(409, 'Choose an available EchoFlow SiHub model before activation.', 'model_unavailable')
    }
  } else if (!echoFlowSiHubOAuthService.modelFormat(source, id)) {
    throw ApiError.badRequest('Unknown EchoFlow SiHub model')
  }
}

function siHubNeedsMain(source: EchoFlowSiHubSource, settings: Record<string, unknown>): boolean {
  const id = managedModelId(settings)
  if (!id) return true
  // A sync can replace the catalog, but only the user can replace a paid model.
  if (!resolveEchoFlowSiHubFormat(source, id)) throw new EchoFlowSiHubError('model_unavailable')
  return false
}

type ProviderCommit = {
  // Omitted leaves managed settings alone. Null removes the current overrides.
  provider?: SavedProvider | null
  selectMain?: boolean
  selectedModelId?: string
  followMainFrom?: string
  refreshedCatalog?: EchoFlowSiHubSource
  validateActivation?: (effectiveId?: string) => void
  officialModels?: ModelMapping
  changes?: ProviderSettingsChange[]
  editingActive?: boolean
  beforePublish?: () => void
  onCommitted?: () => void
}

type ProviderIndexWrite = {
  index: ProvidersIndex
  commit: (options?: ProviderCommit) => Promise<string | undefined>
  verifyIndex: () => Promise<void>
}

type SelectionTarget = {
  id: string | null
  source?: EchoFlowSiHubSource
  free?: EchoFlowMainFreeSource
  editRevision?: string
}
type SelectionWrite = ProviderIndexWrite & { targetId: string | null; verifyGrant?: () => void }

// Legacy requests can omit the revision. Pin key-backed records across the
// request body read, just as OAuth already pins the grant before parsing.
export function selectionTarget(id: string | null, provider?: SavedProvider | null): SelectionTarget {
  const kind = provider?.credentialSource?.kind
  const editRevision = provider && (kind === 'echoflow-token' || kind === 'echoflow-main-free')
    ? providerEditRevision(provider) : undefined
  const free = provider?.credentialSource?.kind === 'echoflow-main-free' ? provider.credentialSource : undefined
  return { id, source: siHubSource(provider), free, editRevision }
}

// A login can change without touching the provider row. Check the local key
// before taking the provider lease (personal key saves lock the account first).
// File identities also catch a different process replacing the login or device.
async function withFreeSelection<T>(
  directory: string,
  source: EchoFlowMainFreeSource,
  legacy: boolean,
  write: (verify: () => void) => Promise<T>,
) {
  const account = path.join(directory, 'echoflow-account.json')
  const device = path.join(directory, 'echoflow-main-free.json')
  const snapshot = () => [account, device].map(file => {
    const stat = statSync(file, { bigint: true, throwIfNoEntry: false })
    return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs]
  })
  const changed = () => ApiError.conflict('Main station credentials changed. Reload the account.')
  const { signal, pending } = echoFlowAccountService.accountVersion('main')
  const { data } = EchoFlowMainFreeSourceSchema.safeParse(source)
  if (!data || pending) throw changed()
  // The first account read may upgrade v2 storage. Capture the resulting files.
  const login = await echoFlowAccountService.getAccount('main').catch(() => { throw changed() })
  const previous = snapshot()
  // Pre-account configuration calls can restore an unowned mapping offline.
  // HTTP writes always pin a revision, including calls from older clients.
  const offline = legacy && !data.accountId && !login && !data.keyRevision && previous.every(file => !file)
  // An omitted accountId tells the device service to check the original owner.
  const credential = offline ? undefined : await echoFlowMainFreeService.localCredential(data.accountId, data.tokenId)
  if (credential === null) throw changed()
  return withJsonFileLease(account, () => write(() => {
    if (credential && credential.expiresAt <= Date.now()) throw changed()
    if (signal.aborted || !isDeepStrictEqual(previous, snapshot())) throw changed()
  }))
}

export class ProviderService {
  private static serverPort = 3456
  private managedSettingsService = new ManagedSettingsService()
  private settingsService = new SettingsService()

  static setServerPort(port: number): void {
    ProviderService.serverPort = port
  }

  static getServerPort(): number {
    return ProviderService.serverPort
  }
  private getConfigDir(): string {
    return getEchoFlowConfigDir()
  }

  private getInternalStorageDir(): string {
    return getEchoFlowInternalDir(this.getConfigDir())
  }

  private getIndexPath(): string {
    return path.join(this.getInternalStorageDir(), 'providers.json')
  }

  private async readIndex(): Promise<ProvidersIndex> {
    const root = this.getConfigDir()
    const filePath = this.getIndexPath()
    await ensureSettingsFileUpgraded('providers.json')
    await recoverProviderSettings(root)
    return this.readIndexSnapshot(filePath)
  }

  private readIndexSnapshot(filePath: string, snapshot?: JsonFileSnapshot): Promise<ProvidersIndex> {
    return readRecoverableJsonFile({
      filePath,
      label: 'providers index',
      defaultValue: DEFAULT_INDEX,
      snapshot,
      normalize(value) {
        assertSupportedSchema(value, CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
        return normalizeProvidersIndex(value)
      },
    })
  }

  // Recover before taking the index lease. A receipt binds both index hashes,
  // so imports, reorders and model picks must also wait for its commit point.
  private withProviderWrite<T>(
    change: (write: ProviderIndexWrite) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const root = this.getConfigDir()
    const filePath = this.getIndexPath()
    return queueProviderWrite(async () => {
      signal?.throwIfAborted()
      await ensureSettingsFileUpgraded('providers.json')
      await recoverProviderSettings(root)
      let completed: { result: T } | undefined
      const run = async () => {
        signal?.throwIfAborted()
        if (this.getIndexPath() !== filePath) throw ApiError.conflict('Provider storage changed. Reload before retrying.')
        await assertProviderSettingsReady(root)
        const snapshot: JsonFileSnapshot = {}
        const index = await this.readIndexSnapshot(filePath, snapshot)
        assertProviderIndexWritable(snapshot.raw)
        let published = false
        const commit = async (options: ProviderCommit = {}) => {
          assertSupportedSchema(index, CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
          const contents = Buffer.from(stringifyJsonUpdate(index, snapshot.raw) + '\n')
          const update = { filePath, previous: snapshot.raw, contents }
          const committedModelId = await this.commitSelection(root, update, options, signal)
          published = true
          options.onCommitted?.()
          return committedModelId
        }
        // An older client may switch providers while the picker waits for settings.
        const verifyIndex = async () => {
          if (this.getIndexPath() !== filePath) throw ApiError.conflict('Provider storage changed. Reload before retrying.')
          await assertProviderSettingsReady(root)
          await assertJsonFileUnchanged(filePath, snapshot.raw)
        }
        const result = await change({ index, commit, verifyIndex })
        if (published) completed = { result }
        return result
      }
      try {
        return await withJsonFileLease(filePath + '.active', () => withJsonFileLease(filePath, run))
      } catch (error) {
        if (completed) {
          console.warn('[provider] The provider change completed, but releasing a storage lease failed.')
          return completed.result
        }
        throw error
      }
    })
  }

  async readSelectionTarget(id?: string | null): Promise<SelectionTarget> {
    if (id === null || isBuiltInProviderId(id)) return { id }
    const { activeId, providers } = await this.listProviders()
    const target = id ?? activeId
    return selectionTarget(target, providers.find(provider => provider.id === target))
  }

  // Both stations publish under the account lease before the provider index.
  // Capture the target first, then verify the exact source under both leases.
  private async withSelectionWrite<T>(
    id: string | null | undefined,
    expectedGrantId: string | null | undefined,
    expectedRevision: string | undefined,
    change: (write: SelectionWrite) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted()
    const file = this.getIndexPath()
    const { id: targetId, source, free, editRevision } = await this.readSelectionTarget(id)
    if (expectedGrantId !== undefined && (!source || expectedGrantId !== (source.grantId ?? null))) {
      throw siHubGrantChanged()
    }
    const write = (verifyGrant?: () => void) => this.withProviderWrite(async transaction => {
      if (this.getIndexPath() !== file) throw ApiError.conflict('Provider storage changed. Reload before retrying.')
      const provider = transaction.index.providers.find(entry => entry.id === targetId)
      if (!sameSiHubGrant(source, siHubSource(provider))) throw siHubGrantChanged()
      if (provider?.credentialSource?.kind === 'echoflow-main-free' && !free) {
        throw ApiError.conflict('The provider changed. Select the model again.')
      }
      assertProviderRevision(provider, expectedRevision)
      if (free) assertProviderRevision(provider, editRevision)
      verifyGrant?.()
      return change({ ...transaction, targetId, verifyGrant })
    }, signal)
    if (source) return echoFlowSiHubOAuthService.withSelectionGrant(source, expectedGrantId === undefined, write)
    if (free) return withFreeSelection(this.getInternalStorageDir(), free, expectedRevision === undefined, write)
    return write()
  }

  private async commitSelection(
    root: string,
    index: JsonFileUpdate,
    options: ProviderCommit,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const { provider, officialModels, selectMain, selectedModelId } = options
    let committed = false
    let committedModelId: string | undefined
    const commit = async (managed?: JsonFileUpdate, managedModelId?: string, retainedId?: string) => {
      // A reactivation retains the pick read under the settings lease. A newer
      // verified catalog can invalidate it even while the files are staged.
      const validate = () => options.validateActivation?.(managedModelId ?? retainedId)
      validate()
      const beforePublish = () => {
        options.beforePublish?.()
        validate()
      }
      const publish = async (user?: JsonFileUpdate) => {
        if (this.getConfigDir() !== root) throw ApiError.conflict('Provider storage changed. Reload before retrying.')
        await commitProviderSettings(root, { ...index, beforePublish }, managed, user, signal)
        committed = true
        committedModelId = officialModels && selectMain ? selectedModelId ?? officialModels.main : managedModelId
      }
      if (officialModels) return this.settingsService.updateOfficialModelMapping(officialModels, selectMain, publish, selectedModelId)
      await publish()
    }

    // The recovery path takes the same leases in index, managed, user order.
    signal?.throwIfAborted()
    await assertJsonFileUnchanged(index.filePath, index.previous)
    if (provider === null) clearingProviderAt = index.filePath
    try {
      if (provider === undefined && !options.changes?.length) await commit()
      else await this.syncToSettings(provider, commit, options)
    } catch (error) {
      if (committed) {
        console.warn('[provider] The provider change committed, but releasing a settings lease failed.')
        return committedModelId
      }
      signal?.throwIfAborted()
      if (error instanceof ApiError || error instanceof EchoFlowSiHubError) throw error
      throw ApiError.internal(`Failed to write providers index: ${error}`)
    } finally {
      clearingProviderAt = undefined
    }
    return committedModelId
  }

  async getManagedSettings(snapshot?: JsonFileSnapshot): Promise<Record<string, unknown>> {
    return this.managedSettingsService.readSettings(undefined, snapshot)
  }

  async assertActiveModelCurrent(expected: SelectionTarget, root: string, snapshot: JsonFileSnapshot) {
    const current = await this.readSelectionTarget()
    if (this.getConfigDir() !== root || current.id !== expected.id) {
      throw ApiError.conflict('The active provider changed. Reload the model list.')
    }
    // Reauthorization can preserve the ID and every byte of the settings.
    if (!sameSiHubGrant(expected.source, current.source)) throw siHubGrantChanged()
    if (expected.editRevision !== current.editRevision) {
      throw ApiError.conflict('The active provider changed. Reload the model list.')
    }
    // An A → B → A switch can restore the ID after we read B's model.
    if (expected.id) await assertJsonFileUnchanged(path.join(getEchoFlowInternalDir(root), 'settings.json'), snapshot.raw)
  }

  async readActiveModelSettings(expectedId: string | null, root: string, provider?: SavedProvider) {
    const target = provider ? selectionTarget(provider.id, provider) : await this.readSelectionTarget(expectedId)
    if (target.id !== expectedId) throw ApiError.conflict('The active provider changed. Reload the model list.')
    const userSettings = await this.settingsService.getUserSettings()
    const snapshot: JsonFileSnapshot = {}
    const modelSettings = expectedId ? await this.getManagedSettings(snapshot) : userSettings
    const assertCurrent = () => this.assertActiveModelCurrent(target, root, snapshot)
    return { userSettings, modelSettings, assertCurrent }
  }

  async applyManagedSettingsEdit(settings: Record<string, unknown>): Promise<void> {
    if (!normalizeJsonObject(settings)) throw ApiError.badRequest('Expected a settings object')
    const env = normalizeJsonObject(settings.env)
    if (settings.env !== undefined && (!env || Object.values(env).some(value => typeof value !== 'string'))) {
      throw ApiError.badRequest('Expected an environment object with string values')
    }
    // A failed switch may restore provider keys while the editor waits for the lease.
    const switchingToOfficial = clearingProviderAt === this.getIndexPath()
    await this.managedSettingsService.updateSettings(current => {
      const next = mergeSettingsFragment(current, settings)
      if (env) {
        const previous = providerEnvForWrite(current.env)
        if (!switchingToOfficial && isFullProviderSettingsEnv(env)) {
          // Only the provider commit owns hidden routing fields. A disconnect
          // after this preview write must leave the active provider usable.
          const derived = new Set<string>(PROVIDER_DERIVED_ENV_KEYS)
          const hidden = Object.entries(previous).filter(([key]) => derived.has(key.toUpperCase()))
          next.env = { ...Object.fromEntries(hidden), ...env }
        }
      }
      return { settings: next, result: undefined }
    })
  }

  async updateManagedSettings(
    settings: Record<string, unknown>,
    envPatch?: Record<string, string>,
    commitProvider?: CommitJsonUpdate,
  ): Promise<void> {
    // Capture this before waiting for the managed lease. A failed switch may
    // restore the previous provider's keys before an independent edit runs.
    const switchingToOfficial = clearingProviderAt === this.getIndexPath()
    await this.managedSettingsService.updateSettings(current => {
      const next = { ...current, ...settings }
      if (envPatch) {
        next.env = { ...providerEnvForWrite(current.env), ...envPatch }
      } else if (settings.env && switchingToOfficial) {
        const env = { ...settings.env as Record<string, string> }
        const previous = current.env as Record<string, string> | undefined
        for (const key of getManagedEnvKeys()) {
          if (previous && Object.hasOwn(previous, key) && !Object.hasOwn(env, key)) env[key] = previous[key]!
        }
        next.env = env
      }
      return { settings: next, result: undefined }
    }, undefined, commitProvider)
  }

  async setCurrentModel(
    id: string,
    expectedId?: string | null,
    beforePublish?: () => void,
    expectedGrantId?: string | null,
    expectedRevision?: string,
  ): Promise<void> {
    const selection = modelSelection(id)
    await this.updateCurrentModel(expectedId, selection, attributionHeaderEnvForModel(selection.model), beforePublish, expectedGrantId, expectedRevision)
  }

  async updateCurrentModel(
    expectedId: string | null | undefined,
    settings: Record<string, unknown>,
    envPatch: Record<string, string>,
    beforePublish?: () => void,
    expectedGrantId?: string | null,
    expectedRevision?: string,
  ): Promise<void> {
    return this.writeSelectionSettings(expectedId, expectedGrantId, expectedRevision, beforePublish,
      (targetId, publish) => targetId
        ? this.updateManagedSettings(settings, envPatch, publish)
        : this.settingsService.updateUserSettings(settings, publish),
      managedModelId(settings))
  }

  async saveBoundEffort(
    level: string,
    expectedId: string | null,
    beforePublish: () => void,
    expectedGrantId?: string | null,
    expectedRevision?: string,
  ) {
    // Effort belongs to user settings even for an active managed model.
    return this.writeSelectionSettings(expectedId, expectedGrantId, expectedRevision, beforePublish,
      (_targetId, publish) => this.settingsService.updateUserSettings({ effort: level }, publish))
  }

  private async writeSelectionSettings(
    expectedId: string | null | undefined,
    expectedGrantId: string | null | undefined,
    expectedRevision: string | undefined,
    beforePublish: (() => void) | undefined,
    save: (targetId: string | null, publish: CommitJsonUpdate) => Promise<void>,
    model?: string,
  ) {
    let committed = false
    try {
      await this.withSelectionWrite(expectedId, expectedGrantId, expectedRevision, async ({ index, targetId, verifyIndex, verifyGrant }) => {
        if (index.activeId !== targetId) throw ApiError.conflict('The active provider changed. Select the model again.')
        const provider = index.providers.find(entry => entry.id === targetId)
        if (model !== undefined) assertCatalogSelection(provider, model)
        const publish: CommitJsonUpdate = async update => {
          const checkSelection = () => {
            beforePublish?.()
            verifyGrant?.()
            if (model !== undefined) assertCatalogSelection(provider, model)
          }
          await replaceSnapshot({ ...update, beforePublish: checkSelection }, undefined, verifyIndex)
          committed = true
        }
        await save(targetId, publish)
      })
    } catch (error) {
      if (!committed) throw error
      console.warn('[provider] The selection committed, but releasing a storage lease failed.')
    }
  }

  // --- CRUD ---

  async listProviders(): Promise<{ providers: SavedProvider[]; activeId: string | null; providerOrder: string[] }> {
    const index = await this.readIndex()
    return {
      providers: index.providers,
      activeId: index.activeId,
      providerOrder: index.providerOrder,
    }
  }

  async getProvider(id: string): Promise<SavedProvider> {
    const index = await this.readIndex()
    if (isOpenAIOfficialProviderId(id)) {
      return {
        ...OPENAI_OFFICIAL_PROVIDER,
        models: this.resolveOfficialProviderModels(index, OPENAI_OFFICIAL_PROVIDER_ID),
      }
    }
    if (isGrokOfficialProviderId(id)) {
      return {
        ...GROK_OFFICIAL_PROVIDER,
        models: this.resolveOfficialProviderModels(index, GROK_OFFICIAL_PROVIDER_ID),
      }
    }
    if (isDeepSeekAccountProviderId(id)) {
      return {
        ...DEEPSEEK_ACCOUNT_PROVIDER,
        models: this.resolveOfficialProviderModels(index, DEEPSEEK_ACCOUNT_PROVIDER_ID),
      }
    }

    const provider = index.providers.find((p) => p.id === id)
    if (!provider) throw ApiError.notFound(`Provider not found: ${id}`)
    return provider
  }

  private resolveOfficialProviderModels(
    index: ProvidersIndex,
    id: (typeof BUILT_IN_PROVIDER_IDS)[number],
  ): ModelMapping {
    const configured = index.officialProviderModels[id]
    if (configured) return normalizeModelMapping(configured)
    if (id === OPENAI_OFFICIAL_PROVIDER_ID) return OPENAI_OFFICIAL_PROVIDER.models
    if (id === GROK_OFFICIAL_PROVIDER_ID) return GROK_OFFICIAL_PROVIDER.models
    if (id === DEEPSEEK_ACCOUNT_PROVIDER_ID) return DEEPSEEK_ACCOUNT_PROVIDER.models
    return CLAUDE_OFFICIAL_DEFAULT_MODELS
  }

  async getOfficialProviderModels(id: string): Promise<ModelMapping> {
    if (!isBuiltInProviderId(id)) {
      throw ApiError.notFound(`Official provider not found: ${id}`)
    }
    const index = await this.readIndex()
    return this.resolveOfficialProviderModels(index, id)
  }

  async updateOfficialProviderModels(
    id: string,
    models: ModelMapping,
    signal?: AbortSignal,
  ): Promise<ModelMapping> {
    if (!isBuiltInProviderId(id)) {
      throw ApiError.notFound(`Official provider not found: ${id}`)
    }

    return this.withProviderWrite(async ({ index, commit }) => {
      const normalized = normalizeModelMapping(models, index.officialProviderModels[id])
      const mainChanged = this.resolveOfficialProviderModels(index, id).main !== normalized.main
      index.officialProviderModels = {
        ...index.officialProviderModels,
        [id]: normalized,
      }

      if (id === CLAUDE_OFFICIAL_PROVIDER_ID && index.activeId === null) {
        await commit({ officialModels: normalized, selectMain: mainChanged })
      } else if (index.activeId === id) {
        const provider = id === OPENAI_OFFICIAL_PROVIDER_ID
          ? { ...OPENAI_OFFICIAL_PROVIDER, models: normalized }
          : id === DEEPSEEK_ACCOUNT_PROVIDER_ID
            ? { ...DEEPSEEK_ACCOUNT_PROVIDER, models: normalized }
            : { ...GROK_OFFICIAL_PROVIDER, models: normalized }
        await commit({ provider, selectMain: mainChanged })
      } else {
        await commit()
      }

      return normalized
    }, signal)
  }

  revokeEchoFlowSiHubBindings() {
    for (const read of pendingProviderReads) read.siHubRevoked = true
    for (const { config, binding } of processProxies.values()) {
      if (config.echoflowsihub) revokeProcessBinding(binding)
    }
  }

  async configureEchoFlowSiHub(
    source: EchoFlowSiHubSource,
    requested: string | { initialModel: string } | undefined,
    signal: AbortSignal,
    change: EchoFlowProviderChange = 'authorize',
    expectedProviderId?: string | null,
    verifyGrant?: () => void,
    expectedRevision?: string,
  ): Promise<void> {
    return this.withProviderWrite(async write => {
      const { index } = write
      const existing = findSiHubProvider(index, source, change === 'authorize')
      const pinned = expectedProviderId ? index.providers.find(entry => entry.id === expectedProviderId) : existing
      if (change !== 'authorize' && pinned && !sameSiHubGrant(siHubSource(pinned), source)) {
        throw siHubGrantChanged()
      }
      assertProviderRevision(existing, expectedRevision)
      if ((change === 'sync' && !existing) || (expectedProviderId !== undefined && (existing?.id ?? null) !== expectedProviderId)) {
        throw new EchoFlowSiHubError('model_unavailable')
      }
      if (change === 'select' && !existing && findSiHubProvider(index, source, true)) throw new EchoFlowSiHubError('invalid_grant')
      // Resolve the saved pick under the lease. The gateway's initial model is
      // only for creation, never consent to replace an existing paid default.
      let main = typeof requested === 'object' ? requested.initialModel : requested
      if (existing && change !== 'select') {
        const previous = existing.models.main
        // Existing service callers may refresh a retired slot explicitly while
        // a separate, still-available managed pick remains in use.
        const refreshSlot = typeof requested === 'string' && index.activeId === existing.id &&
          !resolveEchoFlowSiHubFormat(source, previous)
        const pick = refreshSlot ? managedModelId(await this.getManagedSettings()) : undefined
        if (!pick || !resolveEchoFlowSiHubFormat(source, pick)) main = previous
      }
      let apiFormat: ApiFormat | undefined = main ? resolveEchoFlowSiHubFormat(source, main) : undefined
      if (!apiFormat && change === 'sync') throw new EchoFlowSiHubError('model_unavailable')
      // A retired ID has no current protocol. Keep the old mapping metadata
      // for display only. Proxy routing always requires a verified catalog ID.
      if (!apiFormat && change === 'authorize' && existing && main === existing.models.main && source.models.length) {
        apiFormat = existing.apiFormat
      }
      if (!apiFormat || !main) throw ApiError.badRequest('Unknown EchoFlow SiHub model')
      const provider: SavedProvider = {
        ...existing,
        id: existing?.id ?? crypto.randomUUID(),
        name: ECHOFLOWSIHUB_DISPLAY_NAME,
        presetId: 'echoflowsihub',
        baseUrl: ECHOFLOWSIHUB_OAUTH.issuer,
        apiKey: '',
        authStrategy: 'auth_token',
        apiFormat,
        runtimeKind: 'anthropic_compatible',
        models: normalizeModelMapping({ main, sonnet: main, opus: main, haiku: main }, existing?.models),
        credentialSource: { ...existing?.credentialSource, ...source },
      }
      await this.saveEchoFlowProvider(write, existing, provider, signal, change, verifyGrant)
    }, signal)
  }

  async configureEchoFlowMainFree(
    input: EchoFlowMainFreeSource,
    main: string,
    signal: AbortSignal,
    displayName: string | undefined,
    change: 'sync' | 'select' = 'select',
    expected?: ExpectedEchoFlowProvider,
  ): Promise<string> {
    // A catalog read can predate a key reset. Only use the revision under the lease.
    const { keyRevision: _ignored, ...source } = input
    const result = await this.withProviderWrite(async write => {
      const { index } = write
      const matching = index.providers.filter(provider =>
        provider.presetId === 'echoflowai' && provider.baseUrl === ECHOFLOW_MAIN_FREE_BASE_URL &&
        provider.credentialSource?.kind === source.kind &&
        provider.credentialSource.tokenId === source.tokenId &&
        provider.credentialSource.accountId === source.accountId)
      const existing = boundEchoFlowProvider(matching, index, expected)
      if (existing && (change === 'sync' || !main)) {
        // The server's first recommendation is only for a new configuration.
        // Publish the verified list even after removal so a restart or a stale
        // process cannot re-enable a retired model. Never write the picker here.
        const active = existing.id === index.activeId
        const refresh = async () => {
          const pick = active ? managedModelId(await this.getManagedSettings()) : undefined
          signal.throwIfAborted()
          const needsSelection = needsFreeModelSelection(source, existing.models.main, pick)
          const updated = {
            ...existing,
            name: displayName ?? existing.name,
            credentialSource: { ...existing.credentialSource, ...source },
          }
          if (!isDeepStrictEqual(existing, updated)) {
            index.providers[index.providers.indexOf(existing)] = updated
            await write.commit({ onCommitted: () => revokeProcessProxies(existing.id) })
          } else {
            await write.verifyIndex()
          }
          return { id: existing.id, needsSelection }
        }
        return active ? withJsonFileLease(path.join(this.getInternalStorageDir(), 'settings.json'), refresh) : refresh()
      }
      if (!source.freeModels.includes(main)) throw freeModelUnavailable()
      const provider: SavedProvider = {
        ...existing,
        id: existing?.id ?? crypto.randomUUID(),
        name: displayName ?? existing?.name ?? 'EchoFlow SiHub 福利模型',
        presetId: 'echoflowai',
        baseUrl: ECHOFLOW_MAIN_FREE_BASE_URL,
        apiKey: '',
        authStrategy: 'auth_token',
        apiFormat: 'openai_chat',
        runtimeKind: 'anthropic_compatible',
        models: normalizeModelMapping({ main, sonnet: main, opus: main, haiku: main }, existing?.models),
        credentialSource: { ...existing?.credentialSource, ...source },
      }
      await this.saveEchoFlowProvider(write, existing, provider, signal)
      return { id: provider.id, needsSelection: false }
    }, signal)
    if (result.needsSelection) throw freeModelUnavailable()
    return result.id
  }

  async updateEchoFlowAccountTokenKey(
    endpoint: 'main' | 'dedicated',
    tokenId: string,
    accountId: string,
    apiKey: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.withProviderWrite(async ({ index, commit }) => {
      signal?.throwIfAborted()
      const changed: string[] = []
      let legacyOwner: string | null | undefined
      for (const provider of index.providers) {
        const source = provider.credentialSource
        if (source?.kind !== 'echoflow-token' && source?.kind !== 'echoflow-main-free') continue
        if (source.tokenId !== tokenId) continue
        if (source.kind === 'echoflow-main-free') {
          // Free providers hold a reference only. Never copy a call key into them.
          if (endpoint !== 'main') continue
          // Token sync may already hold the account lease. Read only device
          // ownership, once per transaction, including an unknown owner (null).
          if (source.accountId === undefined && legacyOwner === undefined) {
            legacyOwner = await echoFlowMainFreeService.legacyOwner()
            signal?.throwIfAborted()
          }
          const owner = source.accountId === undefined ? legacyOwner : source.accountId
          if (!owner || owner !== accountId) continue
        } else {
          if (source.accountId !== accountId || source.personal || source.endpoint !== endpoint ||
              provider.apiKey === apiKey) continue
          // An older editor could retain the source after changing the destination.
          if (provider.presetId !== 'echoflowai' || provider.baseUrl !== ECHOFLOW_BASE_URLS[endpoint]) continue
          provider.apiKey = apiKey
        }
        source.keyRevision = crypto.randomUUID()
        changed.push(provider.id)
      }
      if (!changed.length) return
      // Refresh a managed image key inherited from the active text provider as
      // part of the same transaction. A free provider stores only a reference.
      const active = index.providers.find(provider => provider.id === index.activeId &&
        provider.credentialSource?.kind === 'echoflow-token' && changed.includes(provider.id))
      await commit({
        provider: active,
        onCommitted: () => {
          for (const id of changed) revokeProcessProxies(id)
        },
      })
    }, signal)
  }

  // First paid use can confirm a v0.7.7 owner, but cannot select a model or
  // reapply managed settings. Recheck the target after the station probe.
  async attachLegacyMainOwner(
    expected: LegacyMainTarget, userId: string, tokenId: string, key: string,
  ) {
    const account = path.join(this.getInternalStorageDir(), 'echoflow-account.json')
    const write = () => this.withProviderWrite(async ({ index, commit }) => {
      const target = legacyMainTarget(index, userId)
      if (!target || target.provider.id !== expected.providerId || target.source.tokenId !== tokenId ||
          target.provider.apiKey !== key) {
        throw ApiError.conflict('The main station binding changed. Reload before continuing.')
      }
      const { provider, source } = target
      assertProviderRevision(provider, expected.expectedRevision)
      provider.credentialSource = { ...source, accountId: userId }
      await commit({
        beforePublish: () => {
          if (!expected.isCurrent()) throw ApiError.conflict('The main station key changed. Reload before continuing.')
        },
        onCommitted: () => revokeProcessProxies(provider.id),
      })
      return { providerId: provider.id, editRevision: providerEditRevision(provider) }
    }, expected.signal)
    return withJsonFileLease(account, write)
  }

  async configureEchoFlowKey(input: CreateProviderInput, signal: AbortSignal, expected?: ExpectedEchoFlowProvider | null) {
    const source = input.credentialSource
    if (!source) throw ApiError.badRequest('Missing credential source')
    return this.withProviderWrite(async write => {
      const { index } = write
      const matching: SavedProvider[] = []
      const legacy: SavedProvider[] = []
      for (const provider of index.providers) {
        const saved = provider.credentialSource
        if (provider.presetId !== input.presetId || provider.baseUrl !== input.baseUrl ||
            saved?.kind !== 'echoflow-token' || saved.endpoint !== source.endpoint ||
            saved.tokenId !== source.tokenId || saved.personal !== source.personal) continue
        // An unowned legacy row is a fallback, never a match ahead of the actual owner.
        if (!saved.accountId && !saved.personal) {
          if (provider.apiKey === input.apiKey) legacy.push(provider)
        } else if (saved.accountId === source.accountId) {
          matching.push(provider)
        }
      }
      // A creation started with no target cannot edit a restored main mapping.
      if (expected === null && (matching.length || (source.endpoint === 'main' && legacy.length))) {
        throw ApiError.conflict('This Key is already configured. Reload before saving.')
      }
      const existing = boundEchoFlowProvider(matching.length ? matching : legacy, index, expected ?? undefined)
      const provider = existing ? {
        ...existing,
        apiKey: input.apiKey,
        apiFormat: input.apiFormat,
        models: { ...existing.models, main: input.models.main },
        credentialSource: savedTokenSource(source, input.apiKey, existing),
      } : buildSavedProvider(input)
      if (existing) {
        for (const slot of ['haiku', 'sonnet', 'opus', 'fable'] as const) {
          if (existing.models[slot] === existing.models.main) provider.models[slot] = input.models.main
        }
      }
      await this.saveEchoFlowProvider(write, existing, provider, signal)
      return provider.id
    }, signal)
  }

  private async saveEchoFlowProvider(
    { index, commit }: ProviderIndexWrite,
    existing: SavedProvider | undefined,
    provider: SavedProvider,
    signal: AbortSignal,
    change: EchoFlowProviderChange = 'select',
    beforePublish?: () => void,
  ) {
    signal.throwIfAborted()
    const active = existing && index.activeId === existing.id
    const catalog = siHubSource(provider)
    const unchanged = change === 'sync' && isDeepStrictEqual(existing, provider)
    // Older syncs could publish the catalog while leaving a removed pick in managed settings.
    if (unchanged && (!active || !catalog || !siHubNeedsMain(catalog, await this.getManagedSettings()))) {
      beforePublish?.()
      return
    }
    if (existing) {
      index.providers[index.providers.indexOf(existing)] = provider
    } else {
      index.providerOrder = appendNewProviderToOrder(index.providerOrder, provider.id, index.providers)
      index.providers.push(provider)
    }
    await commit({
      provider: active ? provider : undefined,
      selectMain: active && (catalog || provider.credentialSource?.kind === 'echoflow-main-free'
        ? change === 'select' : existing.models.main !== provider.models.main),
      // Reauthorization must be able to commit a replacement grant even if a
      // previous default was retired. The picker will require a new choice.
      refreshedCatalog: change === 'sync' ? catalog : undefined,
      beforePublish,
      onCommitted: () => {
        // A new authorization supersedes the previous grant even for the same subject.
        if (change === 'authorize') this.revokeEchoFlowSiHubBindings()
        else if (existing && !unchanged) revokeProcessProxies(existing.id)
      },
    })
  }

  async addProvider(input: ProviderCreate, signal?: AbortSignal, changes?: ProviderSettingsChange[]): Promise<SavedProvider> {
    return (await this.addProviderWithReceipt(input, signal, changes)).provider
  }

  async addProviderWithReceipt(input: ProviderCreate, signal?: AbortSignal, changes?: ProviderSettingsChange[]) {
    return this.withProviderWrite(async ({ index, commit }) => {
      const provider = appendProvider(index, input)
      if (input.activateOnSave) activateSavedProvider(index, provider)
      const committedModelId = await commit({
        provider: input.activateOnSave ? provider : undefined,
        selectMain: input.activateOnSave,
        changes,
      })
      return { provider, committedModelId }
    }, signal)
  }

  /**
   * Append several providers in one pass.
   *
   * Bulk imports (cc-switch) read the index once and write it once so a partial
   * failure cannot leave half the batch behind. The persisted shape is identical
   * to addProvider, so no storage migration is involved.
   */
  async importProviders(
    inputs: ProviderDraft[],
    signal?: AbortSignal,
    options: { skipExistingNames?: boolean; isCurrent?: () => boolean } = {},
  ): Promise<SavedProvider[]> {
    if (inputs.length === 0) return []

    return this.withProviderWrite(async ({ index, commit }) => {
      const beforePublish = () => {
        if (options.isCurrent?.() === false) throw ApiError.conflict('Provider import target changed.')
      }
      beforePublish()
      // The remote preview can predate a local edit. Reserve names only after
      // acquiring the index lease, including entries accepted in this batch.
      const names = options.skipExistingNames
        ? new Set(index.providers.map(provider => provider.name.trim()))
        : undefined
      const imported: SavedProvider[] = []
      for (const input of inputs) {
        if (names?.has(input.name.trim())) continue
        const provider = appendProvider(index, input)
        names?.add(provider.name.trim())
        imported.push(provider)
      }

      if (imported.length) await commit({ beforePublish })
      return imported
    }, signal)
  }

  async updateProvider(id: string, input: ProviderEdit, signal?: AbortSignal): Promise<SavedProvider> {
    return (await this.updateProviderWithReceipt(id, input, signal)).provider
  }

  async updateProviderWithReceipt(id: string, input: ProviderEdit, signal?: AbortSignal, changes?: ProviderSettingsChange[]) {
    return this.withProviderWrite(async ({ index, commit }) => {
      const idx = index.providers.findIndex((p) => p.id === id)
      const existing = index.providers[idx]
      if (!existing) throw ApiError.notFound(`Provider not found: ${id}`)
      if (input.expectedRevision !== undefined && providerEditRevision(existing) !== input.expectedRevision) {
        throw ApiError.conflict('This provider changed while editing. Reload it before saving.')
      }
      if (existing.credentialSource?.kind === 'echoflowsihub-app-oauth') {
        throw ApiError.badRequest('Manage EchoFlow SiHub through account authorization')
      }
      if (existing.credentialSource?.kind === 'echoflow-main-free') {
        throw ApiError.badRequest('Manage this provider through the main-station free-tier controls')
      }
      assertTokenEdit(existing, input)
      const imageGeneration = input.imageGeneration
        ? normalizeImageGeneration({
          ...existing.imageGeneration,
          ...input.imageGeneration,
          baseUrl: input.imageGeneration.baseUrl,
          apiKey: input.imageGeneration.apiKey,
        })
        : input.imageGeneration
      const updated: SavedProvider = {
        ...existing,
        ...(input.name !== undefined && { name: input.name }),
        ...(input.apiKey !== undefined && { apiKey: input.apiKey }),
        ...(input.authStrategy !== undefined && { authStrategy: input.authStrategy }),
        ...(input.baseUrl !== undefined && { baseUrl: input.baseUrl }),
        ...(input.apiFormat !== undefined && { apiFormat: input.apiFormat }),
        ...(input.runtimeKind !== undefined && { runtimeKind: input.runtimeKind }),
        ...(input.models !== undefined && { models: normalizeModelMapping(input.models, existing.models) }),
        ...(input.model1mSupport && { model1mSupport: { ...existing.model1mSupport, ...input.model1mSupport } }),
        ...(typeof input.autoCompactWindow === 'number' && { autoCompactWindow: input.autoCompactWindow }),
        ...(input.modelContextWindows !== undefined && input.modelContextWindows !== null && { modelContextWindows: input.modelContextWindows }),
        ...(input.modelMaxOutputTokens !== undefined && input.modelMaxOutputTokens !== null && { modelMaxOutputTokens: input.modelMaxOutputTokens }),
        ...(input.toolSearchEnabled !== undefined && { toolSearchEnabled: input.toolSearchEnabled }),
        ...(input.supportsNestedToolResultMedia !== undefined && { supportsNestedToolResultMedia: input.supportsNestedToolResultMedia }),
        ...(input.requestCompatibility !== undefined && input.requestCompatibility !== null && { requestCompatibility: input.requestCompatibility }),
        ...(input.disableExperimentalBetas === true && { disableExperimentalBetas: true }),
        ...(imageGeneration !== undefined && imageGeneration !== null && { imageGeneration }),
        ...(input.proxy && { proxy: normalizeProviderProxyConfig({ ...existing.proxy, ...input.proxy, url: input.proxy.url }) }),
        ...(input.notes !== undefined && { notes: input.notes }),
      }
      const source = input.credentialSource === undefined ? existing.credentialSource : input.credentialSource
      if (source === null) {
        delete updated.credentialSource
      } else if (source?.kind === 'echoflow-token') {
        updated.credentialSource = savedTokenSource(source, updated.apiKey, existing)
      }
      if (input.proxy === null) {
        delete updated.proxy
      }
      if (input.model1mSupport === null) {
        delete updated.model1mSupport
      }
      if (input.autoCompactWindow === null) {
        delete updated.autoCompactWindow
      }
      if (input.modelContextWindows === null) {
        delete updated.modelContextWindows
      }
      if (input.modelMaxOutputTokens === null) {
        delete updated.modelMaxOutputTokens
      }
      if (input.requestCompatibility === null) {
        delete updated.requestCompatibility
      }
      if (input.disableExperimentalBetas === false) {
        delete updated.disableExperimentalBetas
      }
      if (imageGeneration === null) {
        delete updated.imageGeneration
      }
      assertTokenImageDestination(updated, existing)

      // Only the provider that already owned the preview may remove omitted fields.
      const editingActive = index.activeId === id
      if (input.activateOnSave) activateSavedProvider(index, updated)
      index.providers[idx] = updated
      const previousMain = resolveProviderSlotModelId(existing, 'main')
      const mainChanged = previousMain !== resolveProviderSlotModelId(updated, 'main')
      const committedModelId = await commit({
        provider: index.activeId === id ? updated : undefined,
        changes,
        editingActive,
        selectMain: input.activateOnSave || (mainChanged && existing.models.main !== updated.models.main),
        followMainFrom: mainChanged ? previousMain : undefined,
        onCommitted: () => {
          if ((existing.apiKey && !updated.apiKey) ||
              existing.credentialSource?.kind !== updated.credentialSource?.kind ||
              (existing.credentialSource?.kind === 'echoflow-token' && updated.credentialSource?.kind === 'echoflow-token' &&
                existing.credentialSource.keyRevision !== updated.credentialSource.keyRevision)) {
            revokeProcessProxies(id)
          } else {
            // A native grant cannot refresh credentials or switch endpoints between turns.
            revokeProcessProxies(id, modelId =>
              this.nativeModelScope(existing, modelId)?.identity !== this.nativeModelScope(updated, modelId)?.identity)
          }
        },
      })

      return { provider: updated, committedModelId }
    }, signal)
  }

  async deleteProvider(id: string, signal?: AbortSignal): Promise<void> {
    await this.deleteProviders([id], signal)
  }

  async deleteProviders(ids: string[], signal?: AbortSignal): Promise<void> {
    if (ids.length === 0) return
    return this.withProviderWrite(async ({ index, commit }) => {
      const removing = new Set(ids)
      const known = new Set(index.providers.map(provider => provider.id))
      for (const id of removing) {
        if (!known.has(id)) throw ApiError.notFound(`Provider not found: ${id}`)
      }
      if (index.activeId && removing.has(index.activeId)) {
        throw ApiError.conflict('Cannot delete the active provider. Switch to another provider first.')
      }

      index.providers = index.providers.filter(provider => !removing.has(provider.id))
      index.providerOrder = index.providerOrder.filter(id => !removing.has(id))
      await commit()
      for (const id of removing) revokeProcessProxies(id)
    }, signal)
  }

  /**
   * Reorder providers to match the given display id order.
   *
   * New clients send a full display-order permutation including the built-in
   * official providers. Legacy clients may still send only saved provider ids;
   * in that case the saved providers are reordered inside the current display
   * order without moving the built-in official rows.
   */
  async reorderProviders(orderedIds: string[], signal?: AbortSignal): Promise<{ providers: SavedProvider[]; providerOrder: string[] }> {
    return this.withProviderWrite(async ({ index, commit }) => {
      const currentSavedIds = savedProviderIds(index.providers)
      const isFullDisplayPermutation = isPermutation(orderedIds, fullProviderOrderIds(index.providers))
      const isLegacySavedPermutation = isPermutation(orderedIds, currentSavedIds)

      if (!isFullDisplayPermutation && !isLegacySavedPermutation) {
        throw ApiError.badRequest('orderedIds must be a permutation of existing provider ids and built-in provider ids')
      }

      index.providerOrder = isFullDisplayPermutation
        ? orderedIds
        : mergeSavedOrderIntoDisplayOrder(index.providerOrder, orderedIds)
      index.providers = sortSavedProvidersByOrder(index.providers, index.providerOrder)
      await commit()

      return {
        providers: index.providers,
        providerOrder: index.providerOrder,
      }
    }, signal)
  }

  // --- Activation ---

  async activateProvider(
    id: string,
    signal?: AbortSignal,
    selectedModelId?: string,
    expectedGrantId?: string | null,
    expectedRevision?: string,
  ): Promise<string | undefined> {
    return this.withSelectionWrite(id, expectedGrantId, expectedRevision, async ({ index, commit, verifyGrant }) => {
      const provider = isOpenAIOfficialProviderId(id)
        ? {
            ...OPENAI_OFFICIAL_PROVIDER,
            models: this.resolveOfficialProviderModels(index, OPENAI_OFFICIAL_PROVIDER_ID),
          }
        : isGrokOfficialProviderId(id)
          ? {
              ...GROK_OFFICIAL_PROVIDER,
              models: this.resolveOfficialProviderModels(index, GROK_OFFICIAL_PROVIDER_ID),
            }
          : isDeepSeekAccountProviderId(id)
            ? {
                ...DEEPSEEK_ACCOUNT_PROVIDER,
                models: this.resolveOfficialProviderModels(index, DEEPSEEK_ACCOUNT_PROVIDER_ID),
              }
            : index.providers.find((p) => p.id === id)
      if (!provider) throw ApiError.notFound(`Provider not found: ${id}`)

      const switching = index.activeId !== id
      index.activeId = id
      const officialAccount = provider.runtimeKind === 'openai_oauth' ||
        provider.runtimeKind === 'grok_oauth' || provider.runtimeKind === 'deepseek_oauth'
      return commit({
        provider: !officialAccount && provider.presetId === 'official' ? null : provider,
        selectMain: switching || officialAccount,
        selectedModelId,
        validateActivation: effectiveId => assertCatalogSelection(provider, selectedModelId, effectiveId),
        beforePublish: verifyGrant,
      })
    }, signal)
  }

  // --- Magpie (local gateway) ---

  /**
   * Magpie as this computer runs it now, with its catalog. Saved Magpie
   * providers follow it: a moved port and each model's window and reply limit
   * are written back to them, so every session, settings sync and Agent route
   * built from the saved provider sees the same limits.
   */
  async getMagpieState(options?: { force?: boolean; providerId?: string }): Promise<{
    status: MagpieStatus
    models: MagpieModel[] | null
    catalogUpdate?: CatalogUpdate
  }> {
    const index = await this.readIndex()
    const saved = index.providers.filter(isMagpieProvider)
    const target = options?.providerId
      ? saved.find(provider => provider.id === options.providerId)
      : saved.find(provider => provider.id === index.activeId) ?? saved[0]
    if (options?.providerId && !target) throw ApiError.notFound('Magpie provider not found')
    const discovered = resolveMagpieBaseUrl()
    const configured = target && normalizeMagpieBaseUrl(target.baseUrl)
    if (target?.baseUrl && !configured) throw ApiError.badRequest('Invalid Magpie endpoint')
    // Legacy auto-discovery records use the default loopback port. An explicit
    // credential stays bound to the saved endpoint, even when discovery moves.
    const automatic = !target?.apiKey && (!configured || configured === magpieBaseUrl(MAGPIE_DEFAULT_PORT))
    const baseUrl = automatic ? discovered : configured
    if (!baseUrl) throw ApiError.badRequest('Missing Magpie endpoint')
    const apiKey = target?.apiKey
    let status = await probeMagpie({ baseUrl, apiKey })
    // A previously discovered port can move again. Prefer any working saved
    // address, and limit recovery to credential-free local gateway roots.
    const localRoot = /^http:\/\/127\.0\.0\.1:\d+$/
    if (!status.running && !apiKey && baseUrl !== discovered && localRoot.test(baseUrl) && localRoot.test(discovered)) {
      status = await probeMagpie({ baseUrl: discovered })
    }
    const models = status.running ? await fetchMagpieModels(status.baseUrl, { force: options?.force, apiKey }) : null
    const catalogUpdate = status.running && target
      ? await this.syncMagpieProvider(target, status.baseUrl, models)
      : undefined
    if (status.running) {
      // Best-effort branding for Magpie's Agents list, Usage and Routing cards;
      // failures never block Magpie model discovery or session startup.
      void ensureMagpieAgentPlugin().catch(() => {})
    }
    return { status, models, ...(options?.providerId && catalogUpdate && { catalogUpdate }) }
  }

  /** Before a Magpie session starts, so it launches with the current catalog's limits. */
  async refreshMagpieProvider(id: string | null | undefined): Promise<void> {
    const index = await this.readIndex()
    const provider = index.providers.find((candidate) => candidate.id === (id ?? index.activeId))
    if (!provider || !isMagpieProvider(provider)) return
    try {
      await this.getMagpieState({ providerId: provider.id })
    } catch {
      // Not running: the session reports that itself; the last limits stay.
    }
  }

  private async syncMagpieProvider(
    target: SavedProvider, baseUrl: string, models: MagpieModel[] | null,
  ): Promise<CatalogUpdate | undefined> {
    return this.withProviderWrite(async ({ index, commit }) => {
      const position = index.providers.findIndex(provider => provider.id === target.id)
      // An external editor may have changed the endpoint or limits during the probe.
      if (position < 0 || JSON.stringify(index.providers[position]) !== JSON.stringify(target)) return
      const next = { ...target }
      if (normalizeMagpieBaseUrl(target.baseUrl) !== baseUrl) next.baseUrl = baseUrl
      if (models) {
        const limits = magpieModelLimits(models)
        if (Object.keys(limits.modelContextWindows).length) next.modelContextWindows = limits.modelContextWindows
        else delete next.modelContextWindows
        if (Object.keys(limits.modelMaxOutputTokens).length) next.modelMaxOutputTokens = limits.modelMaxOutputTokens
        else delete next.modelMaxOutputTokens
      }
      if (JSON.stringify(next) === JSON.stringify(target)) return
      index.providers[position] = next
      await commit({ provider: next.id === index.activeId ? next : undefined })
      // Reading back reorders optional fields such as proxy after the new limits.
      return {
        previousRevision: providerEditRevision(target),
        editRevision: providerEditRevision(normalizeSavedProvider(next)),
      }
    })
  }

  async activateOfficial(signal?: AbortSignal, selectedModelId?: string, expectedId?: string): Promise<string | undefined> {
    return this.withProviderWrite(async ({ index, commit }) => {
      if (expectedId !== undefined && index.activeId !== expectedId) {
        throw ApiError.conflict('The active provider changed before fallback.')
      }
      index.activeId = null
      return commit({
        provider: null,
        officialModels: this.resolveOfficialProviderModels(index, CLAUDE_OFFICIAL_PROVIDER_ID),
        selectMain: true,
        selectedModelId,
      })
    }, signal)
  }

  // --- Settings sync ---

  private buildManagedEnv(
    provider: SavedProvider,
    options?: { proxyPath?: string },
  ): Record<string, string> {
    const proxyPath = options?.proxyPath ?? '/proxy'
    const serverPort = ProviderService.serverPort
    // Local redaction must never silently degrade into a plaintext direct
    // connection. When it is enabled — or the settings cannot be read — every
    // provider must go through the proxy, which owns the redact/restore protocol.
    if (shouldForceProxyForRedaction()) {
      // OAuth runtimes install a direct transport fetch that ignores the base
      // URL, so they need a plain proxy env with no OAuth-only env flags.
      if (provider.runtimeKind === 'openai_oauth' || provider.runtimeKind === 'grok_oauth') {
        return {
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${serverPort}${proxyPath}`,
          ANTHROPIC_API_KEY: 'proxy-managed',
          ANTHROPIC_MODEL: provider.models.main,
        }
      }
      // providerNeedsProxy() is true whenever nested tool-result media is
      // unsupported. Reusing that existing seam yields the proxy-shaped env
      // (loopback base URL + proxy-managed key, no upstream credential) without
      // changing the out-of-scope runtime-env module.
      return buildProviderManagedEnv(
        { ...provider, supportsNestedToolResultMedia: false },
        { proxyPath, serverPort },
      )
    }
    return buildProviderManagedEnv(provider, { proxyPath, serverPort })
  }

  async getProviderRuntimeEnv(id: string): Promise<Record<string, string>> {
    return this.buildProviderRuntimeEnv(await this.getProvider(id))
  }

  async resolveProcessProvider(id: string, capture?: { binding?: ProviderProcessBinding }) {
    const read = { id, revoked: false, siHubRevoked: false }
    pendingProviderReads.add(read)
    try {
      const provider = await this.getProvider(id)
      if (read.revoked || (read.siHubRevoked && provider.credentialSource?.kind === 'echoflowsihub-app-oauth')) {
        throw ApiError.conflict('Provider binding expired. Reopen the session.')
      }
      const env = this.buildProviderRuntimeEnv(provider, capture)
      if (capture?.binding && provider.credentialSource?.kind === 'echoflow-token') {
        // The standalone CLI and Agent have their own AccountProxyRoutes.
        // Host processes must also detect older peers that only replace apiKey.
        const { binding } = capture
        const root = this.getConfigDir()
        const revision = accountProxyRevision(provider)
        binding.validateKey = () => {
          const current = root === this.getConfigDir() && readSavedProviderRuntime(root, id)
          if (!current || accountProxyRevision(current.provider) !== revision) revokeProcessBinding(binding)
        }
      }
      return { provider, env }
    } finally {
      pendingProviderReads.delete(read)
    }
  }

  buildProviderRuntimeEnv(provider: SavedProvider, capture?: { binding?: ProviderProcessBinding }): Record<string, string> {
    const proxyPath = `/proxy/providers/${provider.id}`
    const env = this.buildManagedEnv(provider, { proxyPath })
    if (!capture || isBuiltInProviderId(provider.id) || env.ANTHROPIC_API_KEY !== 'proxy-managed') return env
    const origin = `http://127.0.0.1:${ProviderService.serverPort}`
    if (env.ANTHROPIC_BASE_URL !== origin + proxyPath) return env
    const config = this.toProxyConfig(provider)
    if (!config) throw ApiError.badRequest('Invalid provider proxy configuration')
    const reference = (config.echoflowMainFree ? FREE_BUDGET_REFERENCE : PROCESS_PROXY_PREFIX) + crypto.randomUUID()
    const controller = new AbortController()
    // Only manually keyed providers refresh credentials between turns. Account
    // keys stay with their original binding, including during retries.
    const prepareKeyRefresh = async () => {
      if (controller.signal.aborted) return
      if (provider.credentialSource) {
        binding.validateKey?.()
        return
      }
      const current = await this.getProvider(provider.id).catch(() => null)
      if (!current || controller.signal.aborted ||
          current.baseUrl !== provider.baseUrl || current.presetId !== provider.presetId ||
          current.runtimeKind !== provider.runtimeKind || current.apiFormat !== provider.apiFormat ||
          (current.authStrategy ?? getPresetAuthStrategy(current.presetId)) !== config.authStrategy ||
          JSON.stringify(current.credentialSource) !== JSON.stringify(provider.credentialSource)) return
      const key = resolveProviderApiKey(current, getPresetDefaultEnv(current.presetId))
      return () => { config.apiKey = key }
    }
    const binding: ProviderProcessBinding = { controller, proxy: config.proxy, prepareKeyRefresh }
    if (config.echoflowMainFree) {
      const credential = echoFlowAccountService.accountCredentialSignal('main')
      credential.addEventListener('abort', () => revokeProcessBinding(binding), { once: true, signal: controller.signal })
    }
    capture.binding = binding
    registerProcessProxy(reference, config, binding)
    env.ANTHROPIC_BASE_URL = origin + '/proxy/providers/' + reference
    return env
  }

  private nativeModelScope(provider: SavedProvider, modelId: string) {
    if (provider.runtimeKind !== 'anthropic_compatible' || provider.credentialSource !== undefined ||
        isBuiltInProviderId(provider.presetId) || provider.presetId === 'official' ||
        provider.presetId === 'echoflowsihub' || isMagpieProvider(provider)) return null
    const model = normalizeModelStringForAPI(modelId)
    const models = runtimeModelMapping(provider.models)
    if (!model.trim() || !Object.values(models).some(id => normalizeModelStringForAPI(id) === model)) return null
    const config = this.toProxyConfig(provider)
    if (!config || config.authStrategy === 'dual_dummy' || !URL.canParse(config.baseUrl)) return null
    const rule = resolveModelApiRule(config.modelApiFormats, model)
    const format = rule?.apiFormat ?? config.apiFormat
    const target = new URL(resolveModelApiBaseUrl(config.baseUrl, rule))
    if (!ApiFormatSchema.safeParse(format).success || supportsEnvironmentAuth(format) ||
        (format === 'gemini' && isVertexEndpointUrl(target.href)) ||
        !['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash ||
        (format === 'anthropic' && target.search) ||
        (!provider.apiKey.trim() && !isLoopbackHost(target.hostname))) return null

    // The selected model must still be authorized. Display fields, other model
    // slots and image-generation credentials have no part in a text grant.
    const identity = JSON.stringify({
      id: provider.id, presetId: provider.presetId, modelId, format, endpoint: target.href,
      principal: provider.apiKey.trim() ? 'api_key' : 'local', key: config.apiKey,
      authStrategy: config.authStrategy, upstreamHeaders: config.upstreamHeaders,
      requestCompatibility: format === 'anthropic' ? undefined : config.requestCompatibility,
      proxy: runtimeProviderProxy(config.proxy),
    })
    return { config, identity }
  }

  private async resolveNativeModel(providerId: string, modelId: string) {
    if (!providerId || isBuiltInProviderId(providerId) || isProcessProxyReference(providerId)) {
      throw ApiError.badRequest('Native sessions require an API key or a loopback endpoint')
    }
    const scope = this.nativeModelScope(await this.getProvider(providerId), modelId)
    if (!scope) throw ApiError.badRequest('Unsupported native provider or model')
    const { config, identity } = scope
    // Validate redaction before the general settings reader can recover a damaged file.
    readLocalRedactionState()
    const network = resolveProviderNetworkSettings(await loadNetworkSettings(), config.proxy)
    const proxyUrl = getNetworkProxyUrl(network)
    const bridgePort = nativeSystemBridgePort(network, proxyUrl)
    // Persist the bridge identity across launches. Keep the original serialized
    // fields and order for every other route so existing grants still match.
    const fingerprint = createHash('sha256').update(JSON.stringify({
      identity, network,
      proxyUrl: bridgePort === undefined ? proxyUrl : { kind: 'desktop-system-bridge' },
      noProxy: proxyUrl ? process.env.no_proxy || process.env.NO_PROXY || '' : '',
    })).digest('hex')
    // Recheck the exact desktop origin synchronously across the input fsync.
    const isBridgeCurrent = () => bridgePort === undefined || nativeSystemBridgePort(network, proxyUrl) === bridgePort
    return { config, fingerprint, network, bridgePort, isBridgeCurrent }
  }

  async nativeModelFingerprint(providerId: string, modelId: string): Promise<string> {
    return (await this.resolveNativeModel(providerId, modelId)).fingerprint
  }

  async openNativeModelRoute(providerId: string, modelId: string) {
    const { serveNativeModelRoute } = await import('../proxy/nativeModelRoute.js')
    const read = { id: providerId, revoked: false, nativeModelId: modelId }
    pendingProviderReads.add(read)
    try {
      const { config, fingerprint, network, bridgePort, isBridgeCurrent } = await this.resolveNativeModel(providerId, modelId)
      if (read.revoked) throw ApiError.conflict('Provider binding expired. Reopen the session.')
      const controller = new AbortController()
      const signal = controller.signal
      const close = () => controller.abort()
      const validate = async () => {
        signal.throwIfAborted()
        // A live route must still use the exact bridge it opened with, even on retries.
        const current = await this.resolveNativeModel(providerId, modelId).catch(() => null)
        if (!current || current.fingerprint !== fingerprint || current.bridgePort !== bridgePort) close()
        signal.throwIfAborted()
      }
      const route = serveNativeModelRoute({ config, modelId, network, validate, signal })
      registerProcessProxy(Symbol(), config, { controller, nativeModelId: modelId })
      return { ...route, fingerprint, signal, close, isBridgeCurrent }
    } finally {
      pendingProviderReads.delete(read)
    }
  }

  private async syncToSettings(
    provider: SavedProvider | null | undefined,
    commit: (update: JsonFileUpdate, selectedModelId?: string, retainedId?: string) => Promise<void>,
    { selectMain, followMainFrom, refreshedCatalog, selectedModelId: requested, changes, editingActive = false }: ProviderCommit,
  ): Promise<void> {
    let selectedModelId: string | undefined
    let currentId: string | undefined
    await this.managedSettingsService.updateSettings(current => {
      const settings = changes?.length ? applySettingsChanges(current, changes, editingActive) : current
      if (provider === undefined) return { settings, result: undefined }
      const cleanedEnv = { ...providerEnvForWrite(settings.env) }

      for (const key of getManagedEnvKeys()) {
        delete cleanedEnv[key]
      }
      const providerEnv = provider ? this.buildManagedEnv(provider) : {}
      // Discovered capabilities belong to this server's launch snapshot, not
      // persisted settings that outlive the authenticated catalog cache.
      delete providerEnv[GROK_MODEL_CATALOG_ENV_KEY]

      // Only a pick still following the main slot should track a tier-only
      // change. Read the effective pick while holding the settings lease.
      currentId = managedModelId(settings)
      const followMain = followMainFrom !== undefined && (!currentId || currentId === followMainFrom)
      const needsMain = refreshedCatalog && siHubNeedsMain(refreshedCatalog, settings)
      selectedModelId = provider
        ? requested ?? (selectMain || followMain || needsMain ? providerEnv.ANTHROPIC_MODEL : undefined)
        : undefined
      const selection = selectedModelId !== undefined ? modelSelection(selectedModelId) : undefined
      const model = selection ? selection.model : settings.model
      const env = {
        ...cleanedEnv,
        ...providerEnv,
        ...(provider && attributionHeaderEnvForModel(typeof model === 'string' ? model : provider.models.main)),
      }
      return {
        settings: {
          ...settings,
          ...selection,
          env: provider || Object.keys(env).length ? env : undefined,
        },
        result: undefined,
      }
    }, undefined, update => commit(update, selectedModelId, currentId))
  }

  // --- Auth status ---

  /**
   * Check whether a provider can authenticate.
   *
   * Without `providerId` this evaluates the global default (`activeId`, where
   * null is Claude Official) and keeps its historical fallbacks: a default
   * without a credential of its own still counts ANTHROPIC_API_KEY /
   * ANTHROPIC_AUTH_TOKEN from process.env or the original
   * ~/.claude/settings.json. (Desktop sessions on that default also start the
   * CLI without the inherited variables; the env fallback is left as it was.)
   *
   * With `providerId` (a saved provider id or a built-in id) only a
   * credential the CLI started for that provider receives counts, so a saved
   * provider or built-in account never borrows ambient credentials. For
   * Claude Official that is its desktop OAuth, then the original
   * ~/.claude/settings.json, whose env the CLI applies itself. process.env
   * does not count: conversationService strips the inherited ANTHROPIC_*
   * variables from every CLI started with an explicit runtime provider
   * (Claude Official's is null), so a credential found only there leaves
   * that CLI at "Not logged in". An unknown id has no auth.
   */
  async checkAuthStatus(providerId?: string): Promise<ProviderAuthStatus> {
    const index = await this.readIndex()
    return providerId === undefined
      ? this.evaluateProviderAuth(index, index.activeId ?? CLAUDE_OFFICIAL_PROVIDER_ID, true)
      : this.evaluateProviderAuth(index, providerId, false)
  }

  private async evaluateProviderAuth(
    index: ProvidersIndex,
    id: string,
    globalDefault: boolean,
  ): Promise<ProviderAuthStatus> {
    if (id === CLAUDE_OFFICIAL_PROVIDER_ID) {
      const tokens = await hahaOAuthService.ensureFreshTokens()
      if (tokens?.accessToken) {
        return {
          hasAuth: true,
          source: 'claude-oauth',
          activeProvider: 'Claude Official',
        }
      }
      return globalDefault ? this.checkAmbientAuth() : this.checkOriginalSettingsAuth()
    }
    if (isOpenAIOfficialProviderId(id)) {
      const tokens = await hahaOpenAIOAuthService.ensureFreshTokens()
      const hasAuth = !!(tokens?.accessToken && tokens.refreshToken)
      return {
        hasAuth,
        source: hasAuth ? 'openai-oauth' : 'none',
        activeProvider: OPENAI_OFFICIAL_PROVIDER.name,
      }
    }
    if (isGrokOfficialProviderId(id)) {
      const tokens = await hahaGrokOAuthService.ensureFreshTokens()
      const hasAuth = !!(tokens?.accessToken && tokens.refreshToken)
      return {
        hasAuth,
        source: hasAuth ? 'grok-oauth' : 'none',
        activeProvider: GROK_OFFICIAL_PROVIDER.name,
      }
    }
    if (isDeepSeekAccountProviderId(id)) {
      const tokens = await hahaDeepSeekOAuthService.loadTokens()
      return {
        hasAuth: !!tokens,
        source: tokens ? 'deepseek-oauth' : 'none',
        activeProvider: DEEPSEEK_ACCOUNT_PROVIDER.name,
      }
    }

    const provider = index.providers.find(p => p.id === id)
    if (provider?.credentialSource?.kind === 'echoflow-main-free') {
      const { data } = EchoFlowMainFreeSourceSchema.safeParse(provider.credentialSource)
      const hasAuth = !!data && await echoFlowMainFreeService.hasLocalCredential(data.accountId, data.tokenId)
      return { hasAuth, source: hasAuth ? provider.credentialSource.kind : 'none', activeProvider: provider.name }
    }
    if (provider?.credentialSource?.kind === 'echoflowsihub-app-oauth') {
      const hasAuth = provider.credentialSource.models.length > 0 && Boolean(await echoFlowSiHubOAuthService.accessToken(provider.credentialSource))
      return { hasAuth, source: hasAuth ? provider.credentialSource.kind : 'none', activeProvider: provider.name }
    }
    // A key cleared by a legacy editor must not inherit proxy or ambient auth.
    if (provider?.credentialSource?.kind === 'echoflow-token' && !provider.apiKey?.trim()) {
      return { hasAuth: false, source: 'none', activeProvider: provider.name }
    }
    if (provider) {
      const presetDefaultEnv = getPresetDefaultEnv(provider.presetId)
      const needsProxy = providerNeedsProxy(
        provider.apiFormat ?? 'anthropic',
        provider.supportsNestedToolResultMedia,
      )
      const authEnv = buildProviderAuthEnv(provider, presetDefaultEnv, needsProxy)
      if (Object.values(authEnv).some(value => value.length > 0)) {
        return { hasAuth: true, source: 'agentmates-provider', activeProvider: provider.name }
      }
    }
    if (globalDefault) return this.checkAmbientAuth()
    return provider
      ? { hasAuth: false, source: 'none', activeProvider: provider.name }
      : { hasAuth: false, source: 'none' }
  }

  /** The global default's fallbacks: process.env, then the original settings file. */
  private async checkAmbientAuth(): Promise<ProviderAuthStatus> {
    // process.env covers .env files and the inherited environment.
    if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) {
      return { hasAuth: true, source: 'env' }
    }

    return this.checkOriginalSettingsAuth()
  }

  /** The original ~/.claude/settings.json, whose env the CLI applies at startup. */
  private async checkOriginalSettingsAuth(): Promise<ProviderAuthStatus> {
    try {
      const originalPath = path.join(this.getConfigDir(), 'settings.json')
      const raw = await fs.readFile(originalPath, 'utf-8')
      const settings = JSON.parse(raw) as { env?: Record<string, string> }
      const env = settings.env ?? {}
      if (env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY) {
        return { hasAuth: true, source: 'original-settings' }
      }
    } catch {
      // File doesn't exist or invalid
    }

    return { hasAuth: false, source: 'none' }
  }

  // --- Proxy support ---

  private toProxyConfig(provider: SavedProvider): ProxyProvider | null {
    if (provider.credentialSource?.kind === 'echoflow-token' && !provider.apiKey?.trim()) return null
    if (provider.credentialSource?.kind === 'echoflow-main-free') {
      const parsed = EchoFlowMainFreeSourceSchema.safeParse(provider.credentialSource)
      if (!parsed.success || provider.presetId !== 'echoflowai') return null
      return {
        id: provider.id, name: provider.name, echoflowMainFree: parsed.data,
        baseUrl: ECHOFLOW_MAIN_FREE_BASE_URL, apiKey: '', apiFormat: 'openai_chat',
        authStrategy: 'auth_token' as const, supportsNestedToolResultMedia: true,
        modelApiFormats: [], upstreamHeaders: {},
      }
    }
    if (provider.credentialSource?.kind === 'echoflowsihub-app-oauth') {
      const parsed = EchoFlowSiHubSourceSchema.safeParse(provider.credentialSource)
      if (!parsed.success || provider.baseUrl !== ECHOFLOWSIHUB_OAUTH.issuer || provider.presetId !== 'echoflowsihub') return null
      return {
        id: provider.id, name: provider.name, echoflowsihub: parsed.data,
        baseUrl: ECHOFLOWSIHUB_OAUTH.issuer, apiKey: '', apiFormat: provider.apiFormat,
        authStrategy: 'auth_token' as const, supportsNestedToolResultMedia: true,
        modelApiFormats: [], upstreamHeaders: {},
      }
    }
    const presetDefaultEnv = getPresetDefaultEnv(provider.presetId)
    const requestCompatibility = withoutClientIdentityOption(provider.requestCompatibility)
    return {
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      apiKey: resolveProviderApiKey(provider, presetDefaultEnv),
      apiFormat: resolveProviderApiFormat(provider),
      supportsNestedToolResultMedia: provider.supportsNestedToolResultMedia ?? true,
      authStrategy: provider.authStrategy ?? getPresetAuthStrategy(provider.presetId),
      modelApiFormats: getPresetModelApiFormats(provider.presetId),
      upstreamHeaders: getPresetUpstreamHeaders(provider.presetId),
      ...(requestCompatibility !== undefined && { requestCompatibility }),
      ...(provider.proxy !== undefined && { proxy: provider.proxy }),
    }
  }

  async getProviderForProxy(providerId?: string): Promise<(ProxyProvider & {
    bindingSignal?: AbortSignal
    allowLocalRecording?: boolean
    canRecordLocally?: () => boolean
  }) | null> {
    if (providerId && isProcessProxyReference(providerId)) {
      const entry = processProxies.get(providerId)
      if (!entry) return null
      entry.binding.validateKey?.()
      const bindingSignal = entry.binding.controller.signal
      if (bindingSignal.aborted) return null
      return {
        ...entry.config,
        bindingSignal,
        allowLocalRecording: entry.binding.updateRecordingPermission?.(),
        canRecordLocally: entry.binding.updateRecordingPermission,
      }
    }
    if (providerId) {
      if (
        isOpenAIOfficialProviderId(providerId) ||
        isGrokOfficialProviderId(providerId) ||
        isDeepSeekAccountProviderId(providerId)
      ) {
        return null
      }
      return this.toProxyConfig(await this.getProvider(providerId))
    }

    const index = await this.readIndex()
    if (!index.activeId) return null
    if (
      isOpenAIOfficialProviderId(index.activeId) ||
      isGrokOfficialProviderId(index.activeId) ||
      isDeepSeekAccountProviderId(index.activeId)
    ) {
      return null
    }
    const provider = await this.getProvider(index.activeId).catch(() => null)
    return provider ? this.toProxyConfig(provider) : null
  }

  async getActiveProviderForProxy(): Promise<{
    baseUrl: string
    apiKey: string
    apiFormat: ApiFormat
    supportsNestedToolResultMedia: boolean
    authStrategy: ProviderAuthStrategy
    modelApiFormats: ModelApiFormatRule<ModelApiFormat>[]
    upstreamHeaders: Record<string, string>
    requestCompatibility?: RequestCompatibility
  } | null> {
    return this.getProviderForProxy()
  }

  // --- Test ---

  async testProvider(
    id: string,
    overrides?: { modelId?: string },
  ): Promise<ProviderTestResult> {
    const provider = await this.getProvider(id)
    const baseUrl = provider.baseUrl
    const modelId = overrides?.modelId || provider.models.main
    if (provider.credentialSource?.kind === 'echoflowsihub-app-oauth' || provider.credentialSource?.kind === 'echoflow-main-free') {
      const { providerTextCompletion } = await import('./providerTextCompletion.js')
      const start = Date.now()
      const result = await providerTextCompletion({ provider, modelId, system: '', user: 'Say "ok".', maxTokens: 64 })
      return {
        connectivity: {
          success: result.ok,
          latencyMs: Date.now() - start,
          modelUsed: modelId,
          ...(result.ok === false && { error: result.message, httpStatus: result.status }),
        },
      }
    }
    // The per-model rule is resolved by testProviderConfig, same as the proxy.
    const apiFormat = resolveProviderApiFormat(provider)
    const authStrategy = provider.authStrategy ?? getPresetAuthStrategy(provider.presetId)
    const presetDefaultEnv = getPresetDefaultEnv(provider.presetId)
    const apiKey = resolveProviderApiKey(provider, presetDefaultEnv)
      || (authStrategy === 'dual_dummy' && !supportsEnvironmentAuth(apiFormat) ? 'dummy' : '')

    if (!baseUrl || (!apiKey && !supportsEnvironmentAuth(apiFormat))) {
      return { connectivity: { success: false, latencyMs: 0, error: 'Missing baseUrl or apiKey' } }
    }
    return this.testProviderConfig({
      baseUrl,
      apiKey,
      modelId,
      authStrategy,
      apiFormat,
      presetId: provider.presetId,
      proxy: provider.proxy,
      supportsNestedToolResultMedia: provider.supportsNestedToolResultMedia,
      requestCompatibility: provider.requestCompatibility,
    })
  }

  async testProviderConfig(input: TestProviderInput): Promise<ProviderTestResult> {
    const modelId = normalizeModelStringForAPI(input.modelId)
    const base = input.baseUrl.replace(/\/+$/, '')
    const networkSettings = resolveProviderNetworkSettings(await loadNetworkSettings(), input.proxy)

    // The unsaved-config test has no saved provider to read a preset from, so the
    // caller passes its presetId and the server resolves the same rules the proxy
    // would. Keeps the probe honest without accepting rule data over HTTP.
    const presetId = input.presetId ?? ''
    const authStrategy = input.authStrategy ?? (presetId ? getPresetAuthStrategy(presetId) : 'api_key')
    const modelApiFormats = presetId ? getPresetModelApiFormats(presetId) : []
    const upstreamHeaders = resolveUpstreamHeaders(
      presetId ? getPresetUpstreamHeaders(presetId) : {},
      { sessionId: connectivityProbeSessionId() },
    )
    // Same resolution the proxy performs, so the probe reaches what production
    // would. Whether the *provider* needs local request handling is independent of
    // the protocol this particular model routes to.
    const providerFormat = resolveProviderApiFormat({ presetId, apiFormat: input.apiFormat })
    const modelApiRule = resolveModelApiRule(modelApiFormats, modelId)
    const format: ModelApiFormat = modelApiRule?.apiFormat ?? providerFormat
    if (!ApiFormatSchema.safeParse(format).success) {
      return { connectivity: { success: false, latencyMs: 0, error: 'Unknown provider protocol' } }
    }
    if (!input.apiKey.trim() && !supportsEnvironmentAuth(format)) {
      return { connectivity: { success: false, latencyMs: 0, error: 'Missing apiKey' } }
    }
    const target: ProbeTarget = {
      supportsNestedToolResultMedia: input.supportsNestedToolResultMedia,
      base: resolveModelApiBaseUrl(base, modelApiRule),
      apiKey: input.apiKey,
      format,
      authStrategy,
      networkSettings,
      requestCompatibility: withoutClientIdentityOption(input.requestCompatibility),
      upstreamHeaders,
    }
    const reasoning = resolveProbeReasoning(modelId, format, presetId)
    const probeRequest = (answerTokens: number): AnthropicRequest => ({
      model: modelId,
      max_tokens: answerTokens + (reasoning?.thinking.budget_tokens ?? 0),
      messages: [{ role: 'user', content: PROBE_PROMPT }],
      ...reasoning,
    })

    // ── Step 1: Basic connectivity ───────────────────────────
    // Directly call the upstream API to verify URL, key, and model.
    const step1 = await this.testConnectivity(target, probeRequest(16))

    // If connectivity failed, no point running step 2
    if (!step1.success) {
      return { connectivity: step1 }
    }

    if (!providerNeedsProxy(providerFormat, input.supportsNestedToolResultMedia)) {
      return { connectivity: step1 }
    }

    // ── Step 2: Full proxy pipeline ──────────────────────────
    // Anthropic request → transform → upstream → transform back → validate
    const step2 = await this.testProxyPipeline(
      target,
      probeRequest(64),
      shouldHoistNestedToolResultMedia({
        providerApiFormat: providerFormat,
        resolvedApiFormat: format,
        supportsNestedToolResultMedia: input.supportsNestedToolResultMedia,
      }),
    )

    return { connectivity: step1, proxy: step2 }
  }

  /** Step 1: Direct upstream call to verify connectivity, auth, and model. */
  private async testConnectivity(
    target: ProbeTarget,
    request: AnthropicRequest,
  ): Promise<ProviderTestStepResult> {
    if (isCloudProbeTarget(target)) return probeCloudProvider(target, request, 'connectivity')
    const start = Date.now()
    const { format, requestCompatibility } = target
    const modelId = request.model
    let httpStatus: number | undefined
    try {
      const body = buildDirectProbeBody(request, format, requestCompatibility)
      const post = createProbeSender(target)
      const response = await post(body)
      httpStatus = response.status
      const resBody = await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null
        throw error
      }) as Record<string, unknown> | null
      const latencyMs = Date.now() - start
      const upstreamError = resBody?.error
      if (!response.ok || (upstreamError && typeof upstreamError === 'object')) {
        const message = (upstreamError as Record<string, unknown> | undefined)?.message
        const fallback = response.ok ? 'Error in response body' : `HTTP ${httpStatus}`
        const error = typeof message === 'string' && message ? redactProbeError(message, target.apiKey) : fallback
        return { success: false, latencyMs, error, modelUsed: modelId, httpStatus }
      }

      // Validate response structure
      const valid = validateResponseBody(resBody, format)
      if (valid.ok === false) {
        return { success: false, latencyMs, error: valid.error, modelUsed: modelId, httpStatus }
      }

      return { success: true, latencyMs, modelUsed: valid.model || modelId, httpStatus }
    } catch (err: unknown) {
      const error = describeProbeFailure(err, target, 'Request')
      return { success: false, latencyMs: Date.now() - start, error, modelUsed: modelId, httpStatus }
    }
  }

  /** Step 2: Full proxy pipeline — Anthropic → transform → upstream → transform back → validate. */
  private async testProxyPipeline(
    target: ProbeTarget,
    anthropicReq: AnthropicRequest,
    hoistNestedMedia: boolean,
  ): Promise<ProviderTestStepResult> {
    if (isCloudProbeTarget(target)) return probeCloudProvider(target, anthropicReq, 'proxy')
    const start = Date.now()
    const { format, requestCompatibility } = target
    const modelId = anthropicReq.model
    let httpStatus: number | undefined
    try {
      let transformedBody: unknown
      if (format === 'openai_chat') {
        transformedBody = anthropicToOpenaiChat(anthropicReq, { requestCompatibility, budgetSource: 'explicit' })
      } else if (format === 'openai_responses') {
        transformedBody = anthropicToOpenaiResponses(anthropicReq, { requestCompatibility, budgetSource: 'explicit' })
      } else {
        transformedBody = hoistNestedMedia ? hoistToolResultMediaForCompatibility(anthropicReq) : anthropicReq
      }
      const post = createProbeSender(target)
      const response = await post(transformedBody)
      httpStatus = response.status

      if (!response.ok) {
        const errText = redactProbeError(await response.text(), target.apiKey)
        const latencyMs = Date.now() - start
        return { success: false, latencyMs, modelUsed: modelId, httpStatus,
          error: `Upstream HTTP ${httpStatus}: ${errText.slice(0, 200)}` }
      }

      // Transform response back to Anthropic format
      const responseBody = await response.json()
      const anthropicRes = format === 'openai_chat'
        ? openaiChatToAnthropic(responseBody, modelId)
        : format === 'openai_responses'
          ? openaiResponsesToAnthropic(responseBody, modelId)
          : responseBody

      const latencyMs = Date.now() - start

      // Validate the final Anthropic response
      if (anthropicRes.type !== 'message' || !Array.isArray(anthropicRes.content)) {
        return { success: false, latencyMs, modelUsed: modelId,
          error: 'Proxy transform produced invalid Anthropic response' }
      }

      return { success: true, latencyMs, modelUsed: anthropicRes.model || modelId, httpStatus: response.status }
    } catch (err: unknown) {
      const error = describeProbeFailure(err, target, 'Proxy pipeline')
      return { success: false, latencyMs: Date.now() - start, error, modelUsed: modelId, httpStatus }
    }
  }
}

// ─── Helpers ───────────────────────────────────────────────

/**
 * A connectivity probe is not part of a conversation, but gateways that bind the
 * wire format to the path (OpenCode Go) reject a request carrying no session id.
 * Probes get a fresh one so the test sends the same header shape production does.
 */
function connectivityProbeSessionId(): string {
  const random = globalThis.crypto?.randomUUID?.()
  return random ? `agentmates-probe-${random}` : 'agentmates-probe'
}

const PROBE_PROMPT = 'Say "ok" and nothing else.'

type ProbeTarget = {
  base: string
  apiKey: string
  format: ModelApiFormat
  supportsNestedToolResultMedia?: boolean
  authStrategy: ProviderAuthStrategy
  networkSettings: NetworkSettings
  requestCompatibility?: RequestCompatibility
  upstreamHeaders: Record<string, string>
}

// Providers can echo a bare key without an auth header. Mask it before truncation
// and before the result reaches either the client or provider_test_failed.
function redactProbeError(message: string, apiKey: string): string {
  const key = apiKey.trim()
  return redactDiagnosticText(key ? message.replaceAll(key, '[REDACTED]') : message)
}

function describeProbeFailure(error: unknown, target: ProbeTarget, step: 'Request' | 'Proxy pipeline'): string {
  if ((error instanceof DOMException || error instanceof Error) && error.name === 'TimeoutError') {
    return `${step} timed out (${Math.round(target.networkSettings.aiRequestTimeoutMs / 1000)}s)`
  }
  return redactProbeError(error instanceof Error ? error.message : String(error), target.apiKey)
}

function resolveProbeReasoning(modelId: string, format: ModelApiFormat, presetId: string) {
  // Only the resolved Messages route needs Anthropic thinking parameters.
  if (format !== 'anthropic') return
  const profile = resolveModelReasoningProfile(
    modelId,
    format,
    undefined,
    getPresetReasoningProviderKind(presetId),
  )
  if (!profile?.claudeCodeCapabilities.split(',').includes('required_thinking')) return

  // Manual thinking needs at least 1024 tokens in addition to the short answer.
  const effort = profile.defaultReasoningEffort
  return {
    thinking: { type: 'enabled', budget_tokens: 1024 },
    ...(effort && { output_config: { effort } }),
  }
}

function buildDirectProbeBody(
  request: AnthropicRequest,
  format: ModelApiFormat,
  requestCompatibility?: RequestCompatibility,
): Record<string, unknown> {
  if (format === 'anthropic') return request
  const { outputBudget, serviceTier } = resolveRequestCompatibility(request, {
    protocol: format,
    requestCompatibility,
    budgetSource: 'explicit',
  })
  const budget = outputBudget.field === 'omit' ? undefined : outputBudget.effective
  const budgetParams = {
    ...(budget !== undefined && { [outputBudget.field]: budget }),
    ...(serviceTier && { service_tier: serviceTier }),
  }
  if (format === 'openai_chat') {
    return { model: request.model, ...budgetParams, stream: false, messages: request.messages }
  }
  return { model: request.model, ...budgetParams, input: [{ type: 'message', role: 'user', content: PROBE_PROMPT }] }
}

/** Direct and transformed probes share the route, credentials and timeout policy. */
function createProbeSender(target: ProbeTarget) {
  const { base, apiKey, format, authStrategy, networkSettings, upstreamHeaders } = target
  const headers = applyUpstreamHeaders<Record<string, string>>({}, upstreamHeaders)
  headers['Content-Type'] = 'application/json'
  let url: string
  if (format === 'anthropic') {
    url = `${normalizeAnthropicBaseUrl(base)}/v1/messages`
    headers['anthropic-version'] = '2023-06-01'
    Object.assign(headers, buildAnthropicAuthHeaders(apiKey, authStrategy))
  } else {
    url = buildOpenaiEndpoint(base, format === 'openai_chat' ? 'chat/completions' : 'responses')
    headers.Authorization = `Bearer ${apiKey}`
  }
  const proxyOptions = getNetworkProxyFetchOptions(networkSettings, url)
  return (payload: unknown) => fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(networkSettings.aiRequestTimeoutMs),
    ...proxyOptions,
  })
}

function buildAnthropicAuthHeaders(apiKey: string, authStrategy: ProviderAuthStrategy): Record<string, string> {
  switch (authStrategy) {
    case 'api_key':
      return { 'x-api-key': apiKey }
    case 'auth_token':
    case 'auth_token_empty_api_key':
      return { Authorization: `Bearer ${apiKey}` }
    case 'dual_same_token':
      return { 'x-api-key': apiKey, Authorization: `Bearer ${apiKey}` }
    case 'dual_dummy':
      return { 'x-api-key': 'dummy', Authorization: 'Bearer dummy' }
  }
}

function validateResponseBody(
  body: Record<string, unknown> | null,
  format: ModelApiFormat,
): { ok: true; model?: string } | { ok: false; error: string } {
  if (!body) return { ok: false, error: 'Empty response — not a valid API endpoint' }

  if (format === 'openai_chat') {
    const error = getChatResponseError(body)
    if (error) throw new Error(error)
    if (!Array.isArray(body.choices) || body.choices.length === 0) {
      return { ok: false, error: 'Response missing choices — not a valid Chat Completions endpoint' }
    }
    return { ok: true, model: (body.model as string) || undefined }
  }
  if (format === 'openai_responses') {
    // Some gateways omit status in the connectivity reply. Honor any explicit
    // terminal result before attempting the second, transformed request.
    if (body.status !== undefined || body.error) responsesTerminalStop(body)
    if (!Array.isArray(body.output)) {
      return { ok: false, error: 'Response missing output — not a valid Responses API endpoint' }
    }
    return { ok: true, model: (body.model as string) || undefined }
  }
  // anthropic
  if (body.type !== 'message' || !Array.isArray(body.content)) {
    return { ok: false, error: 'Not a valid Anthropic Messages endpoint' }
  }
  return { ok: true, model: (body.model as string) || undefined }
}
