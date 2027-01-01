/**
 * Models REST API
 *
 * GET  /api/models          — 获取可用模型列表
 * GET  /api/models/catalog?provider=<id> — 内置 OAuth 供应商账号可选的模型目录
 * GET  /api/models/current  — 获取当前选中的模型
 * PUT  /api/models/current  — 切换模型
 * GET  /api/effort          — 获取 Effort 等级
 * PUT  /api/effort          — 设置 Effort 等级
 */

import { join } from 'node:path'
import { SettingsService } from '../services/settingsService.js'
import { ManagedSettingsService } from '../services/managedSettingsService.js'
import { parseExpectedRevision, ProviderService, selectionTarget, siHubSource } from '../services/providerService.js'
import {
  echoFlowSiHubOAuthService, expectedSiHubGrantId, sameSiHubGrant, siHubGrantChanged,
} from '../services/echoFlowSiHubOAuthService.js'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from '../services/echoFlowConfigRoot.js'
import { normalizeJsonObject, replaceSnapshot, type JsonFileSnapshot } from '../services/recoverableJsonFile.js'
import type { SavedProvider } from '../types/provider.js'
import { ApiError, errorResponse } from '../middleware/errorHandler.js'
import { hasSavedModelCatalog, type ApiRequestContext } from '../remoteBrowserPolicy.js'
import { baseProviderModelId, resolveProviderSlotModelId } from '../../shared/providerModelSlots.js'
import { hasOpenAIAuthLogin } from '../../utils/auth.js'
import { getOpenAICodexModelCatalog } from '../../services/openaiAuth/modelCatalog.js'
import { getDesktopOpenAICodexModelCatalog } from '../services/openaiModelCatalog.js'
import {
  OPENAI_DEFAULT_MAIN_MODEL,
  type OpenAIModelCatalogEntry,
} from '../../services/openaiAuth/models.js'
import {
  OPENAI_OFFICIAL_PROVIDER_ID,
  OPENAI_OFFICIAL_PROVIDER_NAME,
  isOpenAIOfficialProviderId,
} from '../services/openaiOfficialProvider.js'
import { getDesktopGrokModelCatalog } from '../services/grokModelCatalog.js'
import {
  GROK_DEFAULT_MAIN_MODEL,
  type GrokModelCatalogEntry,
} from '../../services/grokAuth/models.js'
import {
  GROK_OFFICIAL_PROVIDER_ID,
  GROK_OFFICIAL_PROVIDER_NAME,
  isGrokOfficialProviderId,
} from '../services/grokOfficialProvider.js'
import {
  DEEPSEEK_ACCOUNT_PROVIDER,
  isDeepSeekAccountProviderId,
  listDeepSeekAccountModels,
} from '../services/deepseekAccountProvider.js'
import type { DeepSeekAccountModel } from '../../services/deepseekAuth/modelCatalog.js'
import {
  CLAUDE_OFFICIAL_PROVIDER_ID,
  isBuiltInProviderId,
} from '../types/provider.js'
import { resolveClaudeOfficialRuntimeModel } from '../services/claudeOfficialRuntime.js'
import { CLAUDE_MODEL_CATALOG as DEFAULT_MODELS, getDesktopClaudeModelCatalog } from '../services/claudeModelCatalog.js'
import {
  getPresetDefaultEnv,
  getPresetReasoningProviderKind,
  isManagedProviderDefault,
  resolveProviderRuntimeModels,
} from '../services/providerRuntimeEnv.js'
import {
  getModelReasoningCapabilityOverride,
  MODEL_REASONING_EFFORTS,
  resolveModelReasoningProfile,
  type ModelReasoningApiFormat,
  type ModelReasoningProviderKind,
} from '../../shared/modelReasoning.js'

// ─── Fallback models (used when no provider is configured) ────────────────────


const EFFORT_LEVELS = MODEL_REASONING_EFFORTS

// Standalone sessions (no provider, no Claude OAuth) start the CLI without an explicit model, so the
// CLI's own default runs. Keep this in step with what the `opus` alias resolves to there
// (getDefaultOpusModel) so the UI names the model that actually runs.
const DEFAULT_MODEL = 'claude-opus-5-5'
const DEFAULT_EFFORT = 'low'

const settingsService = new SettingsService()
const managedSettingsService = new ManagedSettingsService()
const providerService = new ProviderService()

type ApiModelInfo = {
  id: string
  name: string
  description: string
  context: string
  defaultReasoningEffort?: string
  supportedReasoningEfforts?: string[]
}

function addUniqueModel(
  models: ApiModelInfo[],
  model: ApiModelInfo | null,
): void {
  if (!model || !model.id.trim()) {
    return
  }

  if (models.some(existing => existing.id === model.id)) {
    return
  }

  models.push(model)
}

function buildProviderModelList(
  models: {
    main: string
    haiku: string
    sonnet: string
    opus: string
    fable?: string
  },
  apiFormat?: ModelReasoningApiFormat,
  presetDefaultEnv: Record<string, string> = {},
  providerKind?: ModelReasoningProviderKind,
  source?: SavedProvider['credentialSource'],
): ApiModelInfo[] {
  const modelList: ApiModelInfo[] = []

  const buildModel = (id: string, description: string): ApiModelInfo | null => {
    // A failed sync retains the saved pick for display, but the newer verified
    // catalog already limits which IDs and protocols can be selected.
    let format = apiFormat
    if (source?.kind === 'echoflowsihub-app-oauth') {
      format = echoFlowSiHubOAuthService.modelFormat(source, id)
      if (!format) return null
    }
    const reasoningProfile = format
      ? resolveModelReasoningProfile(
          id,
          format,
          getModelReasoningCapabilityOverride(id, models, presetDefaultEnv),
          providerKind,
        )
      : undefined
    return {
      id,
      name: id,
      description,
      context: '',
      ...(format
        ? {
            supportedReasoningEfforts: [...(reasoningProfile?.supportedReasoningEfforts ?? [])],
          }
        : {}),
      ...(reasoningProfile?.defaultReasoningEffort
        ? { defaultReasoningEffort: reasoningProfile.defaultReasoningEffort }
        : {}),
    }
  }

  addUniqueModel(modelList, buildModel(models.main, 'Main model'))
  addUniqueModel(modelList, models.haiku
    ? buildModel(models.haiku, 'Haiku model')
    : null)
  addUniqueModel(modelList, models.sonnet
    ? buildModel(models.sonnet, 'Sonnet model')
    : null)
  addUniqueModel(modelList, models.opus
    ? buildModel(models.opus, 'Opus model')
    : null)
  addUniqueModel(modelList, models.fable
    ? buildModel(models.fable, 'Fable model')
    : null)

  const ids = source?.kind === 'echoflowsihub-app-oauth'
    ? source.models.map(entry => entry.id)
    : source?.kind === 'echoflow-main-free' ? source.freeModels : undefined
  if (!ids) return modelList
  const available = new Set(ids)
  for (const id of available) addUniqueModel(modelList, buildModel(id, ''))
  return modelList.filter(model => available.has(model.id))
}

function buildOpenAIModelList(catalog: OpenAIModelCatalogEntry[]): ApiModelInfo[] {
  return catalog.map(model => ({
    id: model.value,
    name: model.label,
    description: model.description,
    context: model.contextWindow ? String(model.contextWindow) : '',
    defaultReasoningEffort: model.defaultReasoningEffort,
    supportedReasoningEfforts: model.supportedReasoningEfforts,
  }))
}

type CatalogRefreshOptions = { forceRefresh?: boolean; throwOnError?: boolean }

async function getOpenAIModelList(options?: CatalogRefreshOptions): Promise<ApiModelInfo[]> {
  return buildOpenAIModelList(await getDesktopOpenAICodexModelCatalog(options))
}

function buildGrokModelList(catalog: GrokModelCatalogEntry[]): ApiModelInfo[] {
  return catalog.map((model) => ({
    id: model.value,
    name: model.label,
    description: model.description,
    context: model.contextWindow ? String(model.contextWindow) : '',
    ...(model.reasoningEffort && { defaultReasoningEffort: model.reasoningEffort }),
    ...(model.supportsReasoningEffort === false
      ? { supportedReasoningEfforts: [] }
      : model.reasoningEfforts
        ? { supportedReasoningEfforts: model.reasoningEfforts }
        : {}),
  }))
}

async function getGrokModelList(options?: CatalogRefreshOptions): Promise<ApiModelInfo[]> {
  return buildGrokModelList(await getDesktopGrokModelCatalog(options))
}

// Effort levels come from the same reasoning profile the CLI runs with, so
// a catalog row offers exactly the levels a slot row for that model would.
function buildDeepSeekAccountModelList(catalog: readonly DeepSeekAccountModel[]): ApiModelInfo[] {
  const providerKind = getPresetReasoningProviderKind(DEEPSEEK_ACCOUNT_PROVIDER.presetId)
  return catalog.map((model) => {
    const reasoningProfile = resolveModelReasoningProfile(model.id, 'anthropic', undefined, providerKind)
    return {
      id: model.id,
      name: model.name,
      description: '',
      context: model.contextWindow ? String(model.contextWindow) : '',
      supportedReasoningEfforts: [...(reasoningProfile?.supportedReasoningEfforts ?? [])],
      ...(reasoningProfile?.defaultReasoningEffort
        ? { defaultReasoningEffort: reasoningProfile.defaultReasoningEffort }
        : {}),
    }
  })
}

function getConfiguredAnthropicModels(settingsEnv: Record<string, unknown>): ApiModelInfo[] {
  const resolveModel = (key: string): string => {
    const runtimeValue = process.env[key]?.trim()
    if (runtimeValue) return runtimeValue
    const settingsValue = settingsEnv[key]
    return typeof settingsValue === 'string' ? settingsValue.trim() : ''
  }

  return buildProviderModelList({
    main: resolveModel('ANTHROPIC_MODEL'),
    haiku: resolveModel('ANTHROPIC_DEFAULT_HAIKU_MODEL'),
    sonnet: resolveModel('ANTHROPIC_DEFAULT_SONNET_MODEL'),
    opus: resolveModel('ANTHROPIC_DEFAULT_OPUS_MODEL'),
    fable: resolveModel('ANTHROPIC_DEFAULT_FABLE_MODEL'),
  })
}

async function getOpenAIAuthModels(): Promise<ApiModelInfo[]> {
  if (!hasOpenAIAuthLogin()) {
    return []
  }

  return buildOpenAIModelList(await getOpenAICodexModelCatalog())
}

async function getStandaloneModelList(): Promise<ApiModelInfo[]> {
  const settings = await settingsService.getUserSettings()
  const settingsEnv = settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
    ? settings.env as Record<string, unknown>
    : {}
  const models = [...getConfiguredAnthropicModels(settingsEnv)]

  if (models.length === 0) {
    models.push(...DEFAULT_MODELS)
  }

  for (const model of await getOpenAIAuthModels()) {
    addUniqueModel(models, model)
  }

  return models
}

function normalizeEffortLevel(value: unknown): (typeof EFFORT_LEVELS)[number] {
  return typeof value === 'string' && EFFORT_LEVELS.includes(value as (typeof EFFORT_LEVELS)[number])
    ? value as (typeof EFFORT_LEVELS)[number]
    : DEFAULT_EFFORT
}

// ─── Router ───────────────────────────────────────────────────────────────────

export async function handleModelsApi(
  req: Request,
  url: URL,
  segments: string[],
  context: ApiRequestContext = {},
): Promise<Response> {
  try {
    const resource = segments[1] // 'models' | 'effort'
    const sub = segments[2] // 'current' | undefined

    // ── /api/effort ───────────────────────────────────────────────────
    if (resource === 'effort') {
      return await handleEffort(req, context)
    }

    // ── /api/models/* ─────────────────────────────────────────────────
    switch (sub) {
      case undefined:
        // GET /api/models — 优先从激活的 Provider 读取模型列表
        if (req.method !== 'GET') throw methodNotAllowed(req.method)
        return await handleModelsList(context)

      case 'current':
        return await handleCurrentModel(req, context)

      case 'catalog':
        if (req.method !== 'GET') throw methodNotAllowed(req.method)
        return await handleModelCatalog(url, context)

      default:
        throw ApiError.notFound(`Unknown models endpoint: ${sub}`)
    }
  } catch (error) {
    return errorResponse(error)
  }
}

// The DeepSeek account provider is built in (not in the saved list) but is a
// plain Anthropic-compatible model mapping, so it takes the saved-provider path
// instead of the catalog logic the Grok and OpenAI providers need.
async function resolveActiveProvider(
  providers: SavedProvider[],
  activeId: string | null,
): Promise<SavedProvider | null> {
  if (!activeId) return null
  const saved = providers.find((provider) => provider.id === activeId)
  if (saved) return saved
  if (isDeepSeekAccountProviderId(activeId)) {
    return providerService.getProvider(activeId)
  }
  return null
}

function baseModelId(id: string): string {
  return id.trim().replace(/\[1m\]$/i, '')
}

/**
 * The account's alias mapping, named the way the account names its models,
 * followed by the account models no alias points at (`deepseek-v4-pro[1m]`
 * and `deepseek-v4-pro` are one model).
 */
function withDeepSeekAccountCatalog(
  mapped: ApiModelInfo[],
  catalog: ApiModelInfo[],
): ApiModelInfo[] {
  const byBaseId = new Map(catalog.map((model) => [baseModelId(model.id), model]))
  const models = mapped.map((model) => {
    const listed = byBaseId.get(baseModelId(model.id))
    return listed ? { ...model, name: listed.name, context: listed.context } : model
  })
  const mappedBaseIds = new Set(models.map((model) => baseModelId(model.id)))
  for (const model of catalog) {
    if (!mappedBaseIds.has(baseModelId(model.id))) models.push(model)
  }
  return models
}

async function buildActiveProviderModelList(provider: SavedProvider): Promise<ApiModelInfo[]> {
  const mapped = buildProviderModelList(
    resolveProviderRuntimeModels(provider),
    provider.apiFormat,
    getPresetDefaultEnv(provider.presetId),
    getPresetReasoningProviderKind(provider.presetId),
    provider.credentialSource,
  )
  if (!isDeepSeekAccountProviderId(provider.id)) return mapped
  return withDeepSeekAccountCatalog(
    mapped,
    buildDeepSeekAccountModelList(await listDeepSeekAccountModels()),
  )
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

async function savedModelCatalog(provider: SavedProvider) {
  const status = await providerService.checkAuthStatus(provider.id).catch(() => null)
  const source = siHubSource(provider)
  if (source) {
    const { providers } = await providerService.listProviders()
    const current = providers.find(entry => entry.id === provider.id)
    if (!sameSiHubGrant(source, siHubSource(current))) throw siHubGrantChanged()
  }
  return {
    hasAuth: status?.hasAuth ?? null,
    models: status?.hasAuth ? await buildActiveProviderModelList(provider) : [],
  }
}

async function handleModelsList(context: ApiRequestContext): Promise<Response> {
  const { providers, activeId } = await providerService.listProviders()
  if (isOpenAIOfficialProviderId(activeId)) {
    return Response.json({
      models: await getOpenAIModelList(),
      provider: {
        id: OPENAI_OFFICIAL_PROVIDER_ID,
        name: OPENAI_OFFICIAL_PROVIDER_NAME,
      },
    })
  }
  if (isGrokOfficialProviderId(activeId)) {
    return Response.json({
      models: await getGrokModelList(),
      provider: {
        id: GROK_OFFICIAL_PROVIDER_ID,
        name: GROK_OFFICIAL_PROVIDER_NAME,
      },
    })
  }

  const activeProvider = await resolveActiveProvider(providers, activeId)
  if (activeProvider) {
    const catalog = context.remoteBrowser && hasSavedModelCatalog(activeProvider)
      ? await savedModelCatalog(activeProvider)
      : { models: await buildActiveProviderModelList(activeProvider) }
    return Response.json({
      ...catalog,
      provider: { id: activeProvider.id, name: activeProvider.name },
    })
  }
  if (await resolveClaudeOfficialRuntimeModel()) {
    return Response.json({ models: await getDesktopClaudeModelCatalog(), provider: null })
  }
  return Response.json({ models: await getStandaloneModelList(), provider: null, runtimeSource: 'standalone' })
}

// The models one built-in OAuth provider's account can use, whichever provider
// is active: the settings card of an inactive provider must not list the
// active provider's models.
async function handleModelCatalog(url: URL, context: ApiRequestContext): Promise<Response> {
  const providerId = url.searchParams.get('provider')
  if (!providerId || !isBuiltInProviderId(providerId)) {
    if (context.remoteBrowser && providerId && url.pathname === '/api/models/catalog' && url.searchParams.size === 1) {
      const { providers } = await providerService.listProviders()
      const saved = providers.find(provider => provider.id === providerId)
      if (saved && hasSavedModelCatalog(saved)) return Response.json(await savedModelCatalog(saved))
    }
    throw ApiError.notFound(`Official provider not found: ${providerId ?? ''}`)
  }
  const forceRefresh = url.searchParams.get('refresh') === 'true'
  const options = { forceRefresh, throwOnError: forceRefresh }
  try {
    const models = isOpenAIOfficialProviderId(providerId)
      ? await getOpenAIModelList(options)
      : isGrokOfficialProviderId(providerId)
        ? await getGrokModelList(options)
        : isDeepSeekAccountProviderId(providerId)
          ? buildDeepSeekAccountModelList(await listDeepSeekAccountModels({ ...options, forceRefresh: true }))
          : providerId === CLAUDE_OFFICIAL_PROVIDER_ID
            ? await getDesktopClaudeModelCatalog(options)
            : []
    return Response.json({ models })
  } catch {
    // Keep raw upstream errors and credentials out of API responses and logs.
    throw new ApiError(502, 'Could not refresh the account model list. Retry or sign in again.', 'MODEL_CATALOG_REFRESH_FAILED')
  }
}

function assertSelectionCurrent(req: Request, context: ApiRequestContext) {
  if (context.deviceSignal?.aborted || context.isDeviceCurrent?.() === false) {
    throw new ApiError(401, 'Remote access revoked', 'UNAUTHORIZED')
  }
  if (req.signal.aborted) throw new ApiError(499, 'Request cancelled', 'ABORTED')
}

async function handleCurrentModel(req: Request, context: ApiRequestContext): Promise<Response> {
  if (req.method === 'GET') {
    // Build the full model list: prefer active provider's models, fall back to defaults
    const root = getEchoFlowConfigDir()
    const { providers, activeId } = await providerService.listProviders()
    const isOpenAIProviderActive = isOpenAIOfficialProviderId(activeId)
    const isGrokProviderActive = isGrokOfficialProviderId(activeId)
    const activeProvider = await resolveActiveProvider(providers, activeId)
    const managedPath = join(getEchoFlowInternalDir(root), 'settings.json')
    const snapshot: JsonFileSnapshot = {}
    const settings = activeId
      ? await managedSettingsService.readSettings(managedPath, snapshot)
      : await settingsService.getUserSettings()
    const storedModel = typeof settings.model === 'string' ? settings.model : ''
    const storedTier = typeof settings.modelContext === 'string' ? settings.modelContext : undefined
    // Older PUTs split vendor IDs at the first colon. Rejoin those IDs on
    // read without rewriting the user's settings.
    const contextTier = storedTier?.toLowerCase() === '1m' ? storedTier : undefined
    const explicitModel = storedModel && storedTier && !contextTier
      ? `${storedModel}:${storedTier}`
      : storedModel
    const env = (settings.env as Record<string, string>) || {}
    const runtimeEnvModel = process.env.ANTHROPIC_MODEL?.trim() || ''
    const settingsEnvModel = typeof env.ANTHROPIC_MODEL === 'string'
      ? env.ANTHROPIC_MODEL.trim()
      : ''
    const claudeOfficialModel = activeId === null
      ? await resolveClaudeOfficialRuntimeModel(
          explicitModel || runtimeEnvModel || settingsEnvModel,
        )
      : null

    let currentModelId: string
    let currentModelName: string

    if (isOpenAIProviderActive) {
      currentModelId = explicitModel || env.ANTHROPIC_MODEL || OPENAI_DEFAULT_MAIN_MODEL
      currentModelName = currentModelId
    } else if (isGrokProviderActive) {
      currentModelId = explicitModel || env.ANTHROPIC_MODEL || GROK_DEFAULT_MAIN_MODEL
      currentModelName = currentModelId
    } else if (activeProvider) {
      // Provider is active — only use the provider-managed AgentMates settings.
      // This avoids leaking global ~/.claude/settings.json model choices into
      // the active provider flow.
      const mappedMain = resolveProviderSlotModelId(activeProvider, 'main')
      currentModelId = !contextTier && isManagedProviderDefault(activeProvider, explicitModel, env)
        ? mappedMain
        : explicitModel || settingsEnvModel || mappedMain
      currentModelName = currentModelId
    } else if (claudeOfficialModel) {
      currentModelId = claudeOfficialModel
      currentModelName = claudeOfficialModel
    } else {
      // No provider — use settings model with context tier
      currentModelId = explicitModel || runtimeEnvModel || settingsEnvModel || DEFAULT_MODEL
      currentModelName = currentModelId
    }

    const lookupId = contextTier ? `${currentModelId}:${contextTier}` : currentModelId

    // Build available models for name lookup
    const availableModels = isOpenAIProviderActive
      ? await getOpenAIModelList()
      : isGrokProviderActive
        ? await getGrokModelList()
        : activeProvider
          ? await buildActiveProviderModelList(activeProvider)
          : claudeOfficialModel
            ? await getDesktopClaudeModelCatalog()
            : await getStandaloneModelList()

    // A saved account model may omit the default alias's 1M marker. Reuse its
    // catalog metadata without changing the user's selected model id.
    const accountModelEntry = isDeepSeekAccountProviderId(activeId)
      ? availableModels.find((model) => baseModelId(model.id) === baseModelId(currentModelId))
      : undefined
    const modelEntry = availableModels.find((m) => m.id === lookupId)
      || availableModels.find((m) => m.id === currentModelId)
      || (accountModelEntry && { ...accountModelEntry, id: currentModelId })
      || {
        id: currentModelId,
        name: currentModelName,
        description: 'Custom model',
        context: contextTier || 'unknown',
      }

    await providerService.assertActiveModelCurrent(selectionTarget(activeId, activeProvider), root, snapshot)
    return Response.json({
      providerId: activeId,
      ...(explicitModel && !claudeOfficialModel && lookupId !== modelEntry.id && { selectedModelId: lookupId }),
      model: {
        ...modelEntry,
        ...(activeId && contextTier && { id: lookupId }),
        context: contextTier || modelEntry.context,
      },
    })
  }

  if (req.method === 'PUT') {
    const target = await providerService.readSelectionTarget()
    const body = await parseJsonBody(req)
    const modelId = body.modelId
    if (typeof modelId !== 'string' || !baseProviderModelId(modelId)) {
      throw ApiError.badRequest('Missing or invalid "modelId" in request body')
    }

    const assertCurrent = () => assertSelectionCurrent(req, context)
    assertCurrent()
    const expectedRevision = parseExpectedRevision(body.expectedRevision) ?? target.editRevision
    const expectedId = expectedProviderId(body)
    if (expectedId !== undefined && expectedId !== target.id) {
      throw ApiError.conflict('The active provider changed. Select the model again.')
    }
    const grantId = expectedSiHubGrantId(body.expectedGrantId, target.source)
    await providerService.setCurrentModel(modelId, target.id, assertCurrent, grantId, expectedRevision)
    return Response.json({ ok: true, model: modelId })
  }

  throw methodNotAllowed(req.method)
}

async function handleEffort(req: Request, context: ApiRequestContext): Promise<Response> {
  if (req.method === 'GET') {
    const settings = await settingsService.getUserSettings()
    const level = normalizeEffortLevel(settings.effort)
    return Response.json({ level, available: EFFORT_LEVELS })
  }

  if (req.method === 'PUT') {
    // Pin a bound caller before parsing. Older, unbound effort requests can
    // still edit user preferences when the provider index cannot be read.
    const target = await providerService.readSelectionTarget().catch((error: unknown) => ({ error }))
    const body = await parseJsonBody(req)
    const level = body.level
    if (typeof level !== 'string') {
      throw ApiError.badRequest('Missing or invalid "level" in request body')
    }
    if (!EFFORT_LEVELS.includes(level as (typeof EFFORT_LEVELS)[number])) {
      throw ApiError.badRequest(
        `Invalid effort level: "${level}". Valid levels: ${EFFORT_LEVELS.join(', ')}`,
      )
    }
    const expectedId = expectedProviderId(body)
    const expectedRevision = parseExpectedRevision(body.expectedRevision)
    const assertCurrent = () => assertSelectionCurrent(req, context)
    assertCurrent()
    if (expectedId === undefined && expectedRevision === undefined && body.expectedGrantId === undefined) {
      await settingsService.updateUserSettings({ effort: level }, update =>
        replaceSnapshot({ ...update, beforePublish: assertCurrent }))
    } else {
      if ('error' in target) throw target.error
      if (expectedId !== undefined && expectedId !== target.id) {
        throw ApiError.conflict('The active provider changed. Select the model again.')
      }
      const grantId = expectedSiHubGrantId(body.expectedGrantId, target.source)
      await providerService.saveBoundEffort(level, target.id, assertCurrent, grantId, expectedRevision ?? target.editRevision)
    }
    return Response.json({ ok: true, level })
  }

  throw methodNotAllowed(req.method)
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Omitted by older clients. An explicit null binds the Claude / standalone target.
function expectedProviderId(body: Record<string, unknown>): string | null | undefined {
  const id = body.expectedProviderId
  if (id === undefined) return undefined
  if (id === null) return null
  if (typeof id !== 'string' || !id.trim()) throw ApiError.badRequest('Invalid "expectedProviderId" in request body')
  return id
}

async function parseJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = normalizeJsonObject(await req.json())
    if (body) return body
  } catch {
    throw ApiError.badRequest('Invalid JSON body')
  }
  throw ApiError.badRequest('Expected a JSON object')
}

function methodNotAllowed(method: string): ApiError {
  return new ApiError(405, `Method ${method} not allowed`, 'METHOD_NOT_ALLOWED')
}
