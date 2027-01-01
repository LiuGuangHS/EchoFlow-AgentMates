import { phoneId } from './localRuntime'
import { baseProviderModelId, mappedProviderModels, MODEL_SLOTS, resolveProviderSlotModelId } from '../../../src/shared/providerModelSlots'
import { resolveEchoFlowSiHubFormat } from '../../../src/shared/modelApiFormats'
import {
  applyAccountCatalog,
  canUsePairedModel,
  catalogEfforts,
  hasPhoneProviderKey,
  hasProjectedCatalog,
  isAccountCatalog,
  isLegacyKeyedProvider,
  isProtectedProvider,
  normalizeCatalogModels,
  providerAccountRoute,
  readPairedProviderAccess,
  suppressesModelEffort,
  type PairedProvider,
  type PairedProviderAccess,
} from '../../../src/shared/pairedProviderCatalog'
import {
  isModelReasoningEffort,
  getModelReasoningCapabilityOverride,
  resolveModelReasoningProfile,
  type ModelReasoningApiFormat,
  type ModelReasoningProviderKind,
} from '../../../src/shared/modelReasoning'
import { ApiError, type ApiClient } from './client'
import type { RuntimeConfig } from './types'

export type Provider = PairedProvider & {
  editRevision?: string
  name: string
  presetId: string
  apiFormat: string
  baseUrl: string
  models: Record<string, string>
  model1mSupport?: Record<string, boolean>
}
export type LocalModel = {
  name?: string
  apiFormat: 'anthropic' | 'openai_chat' | 'openai_responses'
  baseUrl: string
  model: string
  apiKey: string
}
export type ProviderList = {
  activeId: string | null
  providers: Provider[]
  selectModelOnActivation?: boolean
}

export type Model = {
  id: string
  name: string
  description?: string
  context?: string
  supportedReasoningEfforts?: string[]
  defaultReasoningEffort?: string
}
export type ProviderPreset = {
  id: string
  defaultEnv?: Record<string, string>
  reasoningProviderKind?: ModelReasoningProviderKind
}
export type RuntimeSource = {
  id: string | null
  name: string
  auth: PairedProviderAccess<Model>['auth'] | 'ambiguous'
  builtin: boolean
  ordinaryProvider?: boolean
  editRevision?: string
  models?: Model[]
}
type ModelCatalog = { models: Model[]; hasAuth?: boolean | null }
export type RuntimeDirectory = {
  providers: Provider[]
  presets: ProviderPreset[]
  activeId: string | null
  defaults: ModelCatalog & { provider: { id: string; name: string } | null }
  current?: { modelId: string; effortLevel: string }
  sources: RuntimeSource[]
}

// These are protocol identities, not saved provider rows. null explicitly means Claude.
export const OFFICIAL_RUNTIME_SOURCES = [
  { id: null, authId: 'claude-official', name: 'Claude 官方' },
  { id: 'openai-official', authId: 'openai-official', name: 'ChatGPT 官方' },
  { id: 'grok-official', authId: 'grok-official', name: 'Grok 官方' },
  { id: 'deepseek-account', authId: 'deepseek-account', name: 'DeepSeek 账号' },
] as const
export function runtimeSourceName(
  id: string | null,
  providers: { id: string; name: string }[]
) {
  return (
    providers.find((provider) => provider.id === id)?.name ??
    OFFICIAL_RUNTIME_SOURCES.find((source) => source.id === id)?.name ??
    '电脑默认来源'
  )
}
export const runtimeProviderIdentity = (id: string | null) =>
  id === 'claude-official' ? null : id

/** Older LAN lists can have inline account credentials even when a key is present. */
export function isOrdinaryRuntimeProvider(provider?: PairedProvider) {
  if (!provider || isProtectedProvider(provider) || provider.credentialSource) return false
  return provider.hasModelCatalog === false || provider.hasApiKey === true ||
    (provider.hasApiKey === undefined && 'apiKey' in provider && typeof provider.apiKey === 'string' && !!provider.apiKey)
}

export function preserveRuntimeProvider(providerId: string | null, ordinaryProvider?: boolean) {
  return !ordinaryProvider && !OFFICIAL_RUNTIME_SOURCES.some(source => source.id === providerId || source.authId === providerId)
}

// Older LAN providers can change between a bound key and a custom key without a revision.
export function runtimeSourceRoute(provider?: Provider) {
  if (!provider) return
  return providerAccountRoute(provider) ?? (isOrdinaryRuntimeProvider(provider) ? 'ordinary' : 'account')
}

function providerRevision(provider: Provider) {
  return typeof provider.editRevision === 'string' ? { editRevision: provider.editRevision } : {}
}

export function runtimeMainModelId(provider?: Provider) {
  return provider?.models && isProtectedProvider(provider) ? resolveProviderSlotModelId(provider, 'main') : ''
}

// v0.7.7 projects a bound key and a custom key at either site identically.
// A preset or model name alone says nothing about the selected source.
export const legacySourceNotice = '旧版电脑无法确认 SiHub 的模型来源。请升级电脑端后核对来源，或选择其他服务商。'

export function runtimeSourceNotice(source?: RuntimeSource) {
  if (source?.auth === 'ambiguous') return legacySourceNotice
  if (source?.auth === 'missing') return '请先在电脑上登录或配置此供应商，再重新读取。'
  if (source?.auth === 'error') return '尚未确认此供应商的授权状态，请重新读取后再选模型。'
  return '当前供应商已不可用，请重新选择。'
}

// A LAN scan can receive the v0.7.7 h5-browser projection too. Remember only
// the need for a fresh check across the new-task handoff, never its result.
const projectedLan = new WeakSet<ApiClient>()
export function usesPairedProjection(client?: ApiClient | null) {
  return !!client && (client.host.auth === 'remote' || projectedLan.has(client))
}

export function ambiguousPairedSource(client: ApiClient, provider?: Provider) {
  if (!provider || provider.editRevision !== undefined ||
      !isLegacyKeyedProvider(provider) || !isOrdinaryRuntimeProvider(provider)) return false
  if (client.host?.auth !== 'remote') {
    if (client.host?.auth !== 'lan' || client.host.id === phoneId ||
        !('apiKey' in provider) || provider.apiKey !== '') return false
    projectedLan.add(client)
  }
  try {
    const { origin } = new URL(provider.baseUrl)
    return origin === 'https://api.echoflowai.cc' || origin === 'https://expapi.echoflowai.cc'
  } catch {
    return false
  }
}

/** v0.7.7 can silently use the default when reopening a deleted provider. */
export async function restoredProviderKind(
  client: ApiClient,
  id: string | undefined,
  modelId: string | undefined,
  signal: AbortSignal,
  liveId?: string,
): Promise<{ kind: 'ordinary' | 'account' | 'ambiguous'; editRevision?: string; activeId?: string | null } | undefined> {
  const saved = await client.get<ProviderList>('/api/providers', { signal })
  // A legacy session with no runtime override follows the active provider. null explicitly means Claude.
  const providerId = id ?? saved.activeId
  if (providerId !== null && (typeof providerId !== 'string' || !providerId.trim())) return
  if (id === undefined && !preserveRuntimeProvider(providerId)) return { kind: 'ordinary', activeId: providerId }
  // Another device can change the live source after the summary was read.
  const provider = saved.providers.find(row => row.id === providerId)
  const live = liveId ? saved.providers.find(row => row.id === liveId) : undefined
  if (ambiguousPairedSource(client, provider) || ambiguousPairedSource(client, live))
    return { kind: 'ambiguous' }
  if (!provider || (liveId && !isOrdinaryRuntimeProvider(live))) return
  if (isOrdinaryRuntimeProvider(provider))
    return { kind: 'ordinary', ...providerRevision(live ?? provider), ...(id === undefined && { activeId: providerId }) }
  if (!modelId || !isProtectedProvider(provider)) return
  if (await canSelectRuntimeModel(client, provider, saved.activeId, modelId, signal))
    return { kind: 'account', ...providerRevision(provider) }
}

async function canSelectRuntimeModel(
  client: ApiClient,
  provider: Provider | PairedProvider,
  activeId: string | null,
  modelId: string,
  signal?: AbortSignal
) {
  const access = await sourceAccess(client, signal, provider)
  if (!canUsePairedModel(provider, access, modelId)) return false
  if (!isProtectedProvider(provider) || hasProjectedCatalog(provider)) return true
  // Older active accounts also have to match the current host catalog.
  if (provider.id === activeId) {
    const current = await client.get<RuntimeDirectory['defaults']>('/api/models', { signal })
    return current.provider?.id === provider.id && current.models?.some(model => model.id === modelId) === true
  }
  if (isAccountCatalog(provider)) return true
  return 'models' in provider && !!provider.models &&
    MODEL_SLOTS.some(slot => resolveProviderSlotModelId(provider, slot) === modelId)
}

export type CurrentModel = { model: Model; providerId?: string | null; selectedModelId?: string }

// A catalog row can describe the base model. Its context capacity alone never selects a suffix.
export function currentModelId(current: CurrentModel) {
  return current.selectedModelId || current.model.id
}

// A pre-upgrade host can omit the model owner. An explicit null identifies Claude.
export function checkRuntimeProvider(activeId: string | null, ...owners: (string | null | undefined)[]) {
  const expected = runtimeProviderIdentity(activeId)
  if (owners.some(owner => owner !== undefined && runtimeProviderIdentity(owner) !== expected)) {
    throw new ApiError('服务商已切换，请重新读取或选择模型。', 409, 'PROVIDER_CHANGED')
  }
  return expected
}

function phoneProviderName(value: LocalModel, existing?: Provider) {
  const name = value.name?.trim() ?? existing?.name
  // Legacy rows used the main model ID as their automatic name.
  if (!name || (name === existing?.name && name === existing.models.main)) return value.model.trim()
  return name
}

export function isPhoneProviderRename(value: LocalModel, existing?: Provider) {
  if (!existing || value.apiKey.trim()) return false
  const name = phoneProviderName(value, existing)
  return !!name && name !== existing.name && value.model.trim() === existing.models.main &&
    value.baseUrl.trim() === existing.baseUrl && value.apiFormat === existing.apiFormat
}

export function modelInput(value: LocalModel, existing?: Provider) {
  const baseUrl = value.baseUrl.trim().replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new Error('请输入完整的模型服务地址。')
  }
  const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash)
    throw new Error('请使用 HTTPS 服务地址，密钥请单独填写。手机本机地址可使用 HTTP。')
  const apiKey = value.apiKey.trim()
  const model = value.model.trim()
  const apiFormat = value.apiFormat
  if (!model) throw new Error('请输入模型 ID。')
  if (!apiKey && (!existing?.hasApiKey || existing.baseUrl !== baseUrl || existing.apiFormat !== apiFormat))
    throw new Error('请填写这个服务的 API 密钥。')
  const models: Provider['models'] = existing ? { ...existing.models } : { main: model, haiku: model, sonnet: model, opus: model }
  if (existing) {
    // Only aliases that followed the old main model should follow the edit.
    for (const slot of MODEL_SLOTS) {
      if (models[slot] === existing.models.main) models[slot] = model
    }
    models.main = model
  }
  return {
    presetId: existing?.presetId ?? 'custom',
    name: phoneProviderName(value, existing),
    baseUrl, apiKey, apiFormat, models,
    ...(existing?.apiFormat === apiFormat ? {} : {
      authStrategy: apiFormat === 'anthropic' ? 'api_key' : 'auth_token',
    }),
  }
}

type ModelSelectionReceipt = { modelSelectionCommitted?: boolean; committedModelId?: string }

// A late receipt must not overwrite a selection made in the meantime.
function confirmsModelSelection(receipt: ModelSelectionReceipt | undefined, modelId: string) {
  return receipt?.modelSelectionCommitted === true && receipt.committedModelId === modelId
}

function missingSelectionReceipt() {
  return new ApiError('未能确认模型选择，请刷新后核对当前服务商和模型。', 0, 'INVALID_RESPONSE')
}

export async function savePhoneModel(
  client: ApiClient,
  value: LocalModel,
  existing?: Provider,
  signal?: AbortSignal
) {
  if (client.host.id !== phoneId) throw new Error('请先切换到此手机。')
  let result: { provider: Provider } & ModelSelectionReceipt
  if (existing) {
    const rename = isPhoneProviderRename(value, existing)
    const input = rename
      ? { name: phoneProviderName(value, existing) }
      : { ...modelInput(value, existing), activateOnSave: true }
    try {
      result = await client.put('/api/providers/' + encodeURIComponent(existing.id), {
        ...input,
        ...(typeof existing.editRevision === 'string' && { expectedRevision: existing.editRevision }),
      })
    } catch (error) {
      // A rejected edit keeps the form open. Ambiguous failures still trigger a reload.
      if (error instanceof ApiError && error.status === 409)
        throw new Error('服务商设置已变更，请先保留填写内容，再重新打开模型设置核对。')
      throw error
    }
    if (rename) return
  } else {
    result = await client.post('/api/providers', { ...modelInput(value), activateOnSave: true })
  }

  const providerId = result?.provider?.id
  const modelId = result?.provider?.models && resolveProviderSlotModelId(result.provider, 'main')
  if (!providerId || !modelId || (existing && providerId !== existing.id))
    throw new ApiError('本机返回的服务商或模型无效', 0, 'INVALID_RESPONSE')
  if (confirmsModelSelection(result, modelId)) return
  // Older hosts save the record first and require a separate activation.
  const saved = await client.get<ProviderList>('/api/providers', { signal })
  if (saved.selectModelOnActivation === true) throw missingSelectionReceipt()
  await applyRuntimeDefaults(client, { providerId, modelId }, saved, signal)
}

function hasPhoneProvider(list: ProviderList, id = list.activeId) {
  return list.providers.some(provider => provider.id === id && hasPhoneProviderKey(provider))
}

// The settings page passes the selected config directly to saveRuntimeDefaults.
// Keep the edit intent local to that object, outside runtime and persisted data.
const defaultEdits = new WeakMap<RuntimeConfig, {
  editRevision?: string
  route: ReturnType<typeof runtimeSourceRoute>
  providerChanged: boolean
  modelChanged: boolean
}>()

export function runtimeDefaultSelection(
  directory: RuntimeDirectory,
  source: RuntimeSource,
  model: Model,
  editedModel: boolean,
  editedEffort?: string
) {
  const providerChanged = source.id !== directory.activeId
  const modelChanged = providerChanged || model.id !== directory.current?.modelId
  if (modelChanged && !editedModel) return null
  const effort = editedEffort !== directory.current?.effortLevel ? editedEffort : undefined
  const config = runtimeSelection(source.id, model, effort, true)
  if (!modelChanged && !config.effortLevel) return null
  const route = runtimeSourceRoute(directory.providers.find(row => row.id === source.id))
  defaultEdits.set(config, { editRevision: source.editRevision, route, providerChanged, modelChanged })
  return config
}

// Older hosts can confirm the provider before they accept the model.
export type RuntimeDefaultTarget = { providerId: string | null; modelId?: string }

export async function saveRuntimeDefaults(
  client: ApiClient,
  config: RuntimeConfig,
  signal?: AbortSignal,
  onCommit?: (target: RuntimeDefaultTarget) => void,
) {
  if (client.host.id === phoneId && !runtimeProviderIdentity(config.providerId))
    throw new Error('请选择本机模型服务。')
  const saved = await client.get<ProviderList>('/api/providers', { signal })
  await applyRuntimeDefaults(client, config, saved, signal, onCommit)
}

// Let the host finish a submitted write. Each subsequent write still belongs
// to the connection and model directory that started the edit.
function checkDefaultEdit(signal?: AbortSignal) {
  if (signal?.aborted) throw new ApiError('请求已取消', 0, 'ABORTED')
}

async function applyRuntimeDefaults(
  client: ApiClient,
  config: RuntimeConfig,
  saved: ProviderList,
  signal?: AbortSignal,
  onCommit?: (target: RuntimeDefaultTarget) => void,
) {
  const { modelId, effortLevel } = config
  const providerId = runtimeProviderIdentity(config.providerId)
  const activeId = runtimeProviderIdentity(saved.activeId)
  const edit = defaultEdits.get(config)
  const saveModel = edit?.modelChanged ?? true
  const version = edit?.editRevision === undefined ? {} : { expectedRevision: edit.editRevision }
  const local = client.host.id === phoneId
  function checkSelection(list: ProviderList, expectedActive: string | null) {
    if (local && !hasPhoneProvider(list, providerId))
      throw new ApiError('本机服务商已失效，请重新选择或编辑服务商并填写密钥', 0, 'PROVIDER_UNAVAILABLE')
    const provider = list.providers?.find(row => row.id === providerId)
    if (ambiguousPairedSource(client, provider))
      throw new ApiError(legacySourceNotice, 409, 'PROVIDER_UNAVAILABLE')
    if (!edit) return
    if (edit.editRevision !== provider?.editRevision || edit.route !== runtimeSourceRoute(provider) ||
        runtimeProviderIdentity(list.activeId) !== expectedActive)
      throw new ApiError('服务商设置已变更，请重新选择模型。', 409, 'PROVIDER_UNAVAILABLE')
  }
  // A model or effort edit must never reactivate a provider switched away on the host.
  checkSelection(saved, edit?.providerChanged ? activeId : providerId)
  if (!local && Array.isArray(saved.providers)) {
    const official = OFFICIAL_RUNTIME_SOURCES.find(source => source.id === providerId)
    const provider = official ? { id: official.authId } : saved.providers.find(entry => entry.id === providerId)
    if (!provider || !(await canSelectRuntimeModel(client, provider, saved.activeId, modelId, signal)))
      throw new ApiError('电脑上的服务商授权或模型已变更，请重新读取。', 0, 'PROVIDER_UNAVAILABLE')
  }
  // Auth, catalog and earlier writes can all finish after the selected account has changed.
  const recheck = edit?.route !== undefined && (!local || edit.editRevision !== undefined)
  let modelCommitted = false
  if (activeId !== providerId) {
    if (recheck) checkSelection(await client.get<ProviderList>('/api/providers', { signal }), activeId)
    const path = providerId === null
      ? '/api/providers/official'
      : '/api/providers/' + encodeURIComponent(providerId) + '/activate'
    const select = saved.selectModelOnActivation === true
    checkDefaultEdit(signal)
    const activation = await client.post<ModelSelectionReceipt>(path, {
      ...(select && { selectModelId: modelId }),
      ...version,
    })
    modelCommitted = confirmsModelSelection(activation, modelId)
    if (select && !modelCommitted) throw missingSelectionReceipt()
    onCommit?.({ providerId, modelId: modelCommitted ? modelId : undefined })
  }
  if (saveModel && !modelCommitted) {
    if (recheck) checkSelection(await client.get<ProviderList>('/api/providers', { signal }), providerId)
    checkDefaultEdit(signal)
    await client.put('/api/models/current', { modelId, expectedProviderId: providerId, ...version })
    onCommit?.({ providerId, modelId })
  }
  if (effortLevel) {
    if (recheck) checkSelection(await client.get<ProviderList>('/api/providers', { signal }), providerId)
    checkDefaultEdit(signal)
    await client.put('/api/effort', { level: effortLevel, expectedProviderId: providerId, ...version })
  }
}

export async function readDefaultModel(client: ApiClient, signal: AbortSignal) {
  const [current, effort] = await Promise.all([
    client.get<CurrentModel>('/api/models/current', { signal }),
    client.get<{ level: string }>('/api/effort', { signal }),
  ])
  return { modelId: currentModelId(current), effortLevel: effort.level, providerId: current.providerId }
}

async function sourceAccess(
  client: ApiClient,
  signal: AbortSignal | undefined,
  provider: PairedProvider,
  defaults?: RuntimeDirectory['defaults']
): Promise<PairedProviderAccess<Model>> {
  if (client.host?.id === phoneId) return { auth: 'ready' }
  try {
    return await readPairedProviderAccess(
      provider,
      id => client.get<{ hasAuth: boolean }>(`/api/providers/auth-status?providerId=${encodeURIComponent(id)}`, { signal }),
      async id => defaults?.provider?.id === id
        ? defaults
        : client.get<ModelCatalog>(`/api/models/catalog?provider=${encodeURIComponent(id)}`, { signal }),
    )
  } catch (error) {
    if (signal?.aborted) throw error
    return { auth: 'error' }
  }
}

export async function loadRuntimeDirectory(
  client: ApiClient,
  signal: AbortSignal,
  includeCurrent = false
): Promise<RuntimeDirectory> {
  // An unconfigured phone would otherwise read the server's fallback model.
  const providers = client.get<ProviderList>('/api/providers', { signal })
  const phone = client.host?.id === phoneId ? await providers : undefined
  const configured = !phone || hasPhoneProvider(phone)
  const [saved, defaults, presets, current, official] = await Promise.all([
    // The runtime can only offer keyed sources. Settings still needs every saved row.
    phone ? { ...phone, providers: phone.providers.filter(hasPhoneProviderKey) } : providers,
    configured
      ? client.get<RuntimeDirectory['defaults']>('/api/models', { signal })
      : { models: [], provider: null },
    phone?.providers.length === 0
      ? { presets: [] }
      : client.get<{ presets: ProviderPreset[] }>('/api/providers/presets', { signal }),
    includeCurrent && configured ? readDefaultModel(client, signal) : undefined,
    Promise.all(
      (client.host?.id === phoneId ? [] : OFFICIAL_RUNTIME_SOURCES).map(async (source) => ({
        id: source.id,
        name: source.name,
        builtin: true,
        ...await sourceAccess(client, signal, { id: source.authId }),
      }))
    ),
  ])
  if (configured) {
    const catalogOwner = defaults.provider === null ? null : defaults.provider?.id
    checkRuntimeProvider(saved.activeId, catalogOwner, current?.providerId)
  }
  const savedSources = await Promise.all(
    saved.providers
      .filter(provider => !official.some(source => source.id === runtimeProviderIdentity(provider.id)))
      .map(async (provider): Promise<RuntimeSource> => {
        const source = { id: provider.id, name: provider.name, builtin: false }
        if (ambiguousPairedSource(client, provider))
          return { ...source, auth: 'ambiguous', ordinaryProvider: false }
        return {
          ...source,
          ordinaryProvider: isOrdinaryRuntimeProvider(provider),
          ...providerRevision(provider),
          ...await sourceAccess(client, signal, provider, defaults),
        }
      })
  )
  return {
    providers: phone?.providers ?? saved.providers,
    presets: presets.presets,
    activeId: runtimeProviderIdentity(saved.activeId),
    defaults,
    current,
    sources: [...official, ...savedSources],
  }
}

/** Same preset capability resolver and context suffix semantics as the desktop model selector. */
export function savedProviderModels(
  provider: Provider,
  presets: ProviderPreset[]
): Model[] {
  if (hasProjectedCatalog(provider) || !provider.models) return []
  const preset = presets.find((value) => value.id === provider.presetId)
  const { mapping, byId } = mappedProviderModels(provider, slot => slot)
  applyAccountCatalog(provider, byId)
  const apiFormat = ['anthropic', 'openai_chat', 'openai_responses'].includes(
    provider.apiFormat
  )
    ? (provider.apiFormat as ModelReasoningApiFormat)
    : undefined
  return [...byId.values()].map(({ id, labels }) => {
    const profile = suppressesModelEffort(provider, id) ? undefined : resolveModelReasoningProfile(
      id,
      resolveEchoFlowSiHubFormat(provider.credentialSource, id) ?? apiFormat,
      getModelReasoningCapabilityOverride(
        id,
        mapping,
        preset?.defaultEnv ?? {}
      ),
      preset?.reasoningProviderKind
    )
    return {
      id,
      name: id,
      description: labels.join(' · '),
      supportedReasoningEfforts: [
        ...(profile?.supportedReasoningEfforts ?? []),
      ],
      ...(profile?.defaultReasoningEffort
        ? { defaultReasoningEffort: profile.defaultReasoningEffort }
        : {}),
    }
  })
}

export async function loadRuntimeModels(
  client: ApiClient,
  directory: RuntimeDirectory,
  providerId: string | null,
  signal: AbortSignal
): Promise<Model[]> {
  const source = directory.sources.find((value) => value.id === providerId)
  if (!source || source.auth !== 'ready') return []
  if (source.models) return source.models
  const saved = directory.providers.find((value) => value.id === providerId)
  if (
    providerId ===
    runtimeProviderIdentity(directory.defaults.provider?.id ?? null)
  ) {
    const models = normalizeCatalogModels(directory.defaults.models, saved)
    if (!saved || !isAccountCatalog(saved)) return models
    // Older LAN hosts publish allowed IDs inline. Only show models still listed by both reads.
    const allowed = new Map<string, { id: string; labels: string[] }>()
    applyAccountCatalog(saved, allowed)
    return models.filter(model => allowed.has(model.id))
  }
  if (saved) return savedProviderModels(saved, directory.presets)
  const result = await client.get<ModelCatalog>(
    `/api/models/catalog?provider=${encodeURIComponent(providerId ?? 'claude-official')}`,
    { signal }
  )
  return normalizeCatalogModels(result.models)
}

/** OpenAI/Grok startup chooses its account catalog default, ignoring the global /api/effort value. */
export function canSetRuntimeEffort(
  providerId: string | null,
  defaultScope: boolean
): boolean {
  return (
    !defaultScope ||
    !['openai-official', 'grok-official'].includes(providerId ?? '')
  )
}

export function runtimeSelection(
  providerId: string | null,
  model: Model,
  effort: string | undefined,
  defaultScope: boolean
): RuntimeConfig {
  return {
    providerId,
    modelId: model.id,
    ...(canSetRuntimeEffort(providerId, defaultScope) &&
    effort && isModelReasoningEffort(effort) &&
    model.supportedReasoningEfforts?.includes(effort)
      ? { effortLevel: effort }
      : {}),
  }
}

/** Desktop catalogs report context as a tier ("200k", "1m") or a raw token count. */
export function contextLabel(context?: string): string | undefined {
  const raw = context?.trim()
  if (!raw || raw.toLowerCase() === 'unknown') return undefined
  const tier = raw.match(/^(\d+(?:\.\d+)?)\s*([km])$/i)
  if (tier) return `${tier[1]}${tier[2]!.toUpperCase()} 上下文`
  if (/^\d+$/.test(raw)) {
    const tokens = Number(raw)
    if (!tokens) return undefined
    if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M 上下文`
    if (tokens >= 1000) return `${Math.round(tokens / 1000)}K 上下文`
    return `${tokens} 上下文`
  }
  return `${raw} 上下文`
}

/** Second line of a model row: description · context, omitting whatever the computer did not report. */
export function modelDetail(model: Pick<Model, 'description' | 'context'>) {
  const description = model.description?.trim()
    .replace(/^Main model$/, '主模型')
    .replace(/^(Haiku|Sonnet|Opus|Fable) model$/, '$1 模型')
  return [description, contextLabel(model.context)]
    .filter(Boolean)
    .join(' · ')
}

/** A model change preserves compatible composer effort and same-account fast mode. */
export function runtimeModelSelection(
  providerId: string | null,
  model: Model,
  previous: RuntimeConfig | undefined,
  defaultScope = false,
): RuntimeConfig {
  const supported = model.supportedReasoningEfforts
  const effort = previous?.effortLevel && isModelReasoningEffort(previous.effortLevel) && supported?.includes(previous.effortLevel)
    ? previous.effortLevel
    : model.defaultReasoningEffort
  return {
    ...runtimeSelection(providerId, model, effort, defaultScope),
    ...(providerId === 'openai-official' && previous?.providerId === providerId && previous.openAIFastMode !== undefined
      ? { openAIFastMode: previous.openAIFastMode }
      : {}),
  }
}

/**
 * 当前模型可调的思考强度，和桌面端模型选择器一致：先按 id 找，再忽略 1M 上下文后缀找；
 * 列表里没有这个模型也不报错，给通用档位。只有模型明确声明没有可调强度时才为空。
 */
export function currentModelEfforts(
  models: readonly Model[],
  modelId: string
): { efforts: string[]; defaultEffort?: string } {
  const model =
    models.find((value) => value.id === modelId) ??
    models.find((value) => baseProviderModelId(value.id) === baseProviderModelId(modelId))
  const efforts = catalogEfforts(model?.supportedReasoningEfforts)
  const defaultEffort = efforts.find(level => level === model?.defaultReasoningEffort)
  return {
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
  }
}

/** 思考强度调不了时的原因；模型不在列表里不算（见 currentModelEfforts）。 */
export function effortUnavailableReason(choice: {
  source?: { auth: RuntimeSource['auth'] }
  canSetEffort: boolean
}): string {
  return choice.source?.auth === 'missing'
    ? '请先在电脑上登录或配置此供应商，再重新读取。'
    : choice.source?.auth === 'error'
      ? '尚未确认此供应商的授权状态，请重新读取。'
      : !choice.source
        ? '当前供应商已不可用，请重新选择模型。'
        : !choice.canSetEffort
          ? '此账号的新任务沿用电脑默认强度，可在会话中调整。'
          : '当前模型没有可调的思考强度。'
}
