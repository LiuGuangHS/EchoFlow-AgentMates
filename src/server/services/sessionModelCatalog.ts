import { createHash, createHmac } from 'node:crypto'
import type { SessionRuntimeSelection, SessionModelOption } from '../../shared/sessionDelegation.js'
import { resolveEchoFlowSiHubFormat } from '../../shared/modelApiFormats.js'
import { resolveModelReasoningProfile, getModelReasoningCapabilityOverride } from '../../shared/modelReasoning.js'
import { applyAccountCatalog } from '../../shared/pairedProviderCatalog.js'
import { mappedProviderModels } from '../../shared/providerModelSlots.js'
import { legacyMainSource, providerEditRevision, ProviderService } from './providerService.js'
import { echoFlowAccountService } from './echoflowApiService.js'
import { echoFlowMainFreeService } from './echoFlowMainFreeService.js'
import { echoFlowSiHubOAuthService, sameSiHubGrant } from './echoFlowSiHubOAuthService.js'
import { hahaOAuthService } from './hahaOAuthService.js'
import { hahaOpenAIOAuthService } from './hahaOpenAIOAuthService.js'
import { hahaGrokOAuthService } from './hahaGrokOAuthService.js'
import { hahaDeepSeekOAuthService } from './hahaDeepSeekOAuthService.js'
import { CLAUDE_OFFICIAL_DEFAULT_MODELS, normalizeExplicitClaudeOfficialModelId } from './claudeOfficialRuntime.js'
import { CLAUDE_MODEL_CATALOG } from './claudeModelCatalog.js'
import { OPENAI_CODEX_MODEL_CATALOG, OPENAI_DEFAULT_MAIN_MODEL } from '../../services/openaiAuth/models.js'
import { GROK_MODEL_CATALOG, GROK_DEFAULT_MAIN_MODEL } from '../../services/grokAuth/models.js'
import { DEEPSEEK_ACCOUNT_MODEL_CATALOG } from '../../services/deepseekAuth/modelCatalog.js'
import { getPresetDefaultEnv, getPresetReasoningProviderKind, resolveProviderApiFormat } from './providerRuntimeEnv.js'
import { ApiError } from '../middleware/errorHandler.js'
import type { SavedProvider } from '../types/provider.js'
import { getCachedMagpieModels, isMagpieProvider, type MagpieModel } from './magpieGateway.js'

const providers = new ProviderService()
const slots = ['main', 'fable', 'opus', 'sonnet', 'haiku'] as const

// A different account can be signed in while the old provider row is unchanged.
// Inspect local credentials only. Reading the task catalog must not renew a grant.
export async function hasCurrentProviderAccount(provider: SavedProvider): Promise<boolean> {
  const source = provider.credentialSource
  if (source?.kind === 'echoflow-main-free') {
    return echoFlowMainFreeService.canResolveInference(source.accountId, source.tokenId)
  }
  if (source?.kind === 'echoflowsihub-app-oauth') {
    const current = await echoFlowSiHubOAuthService.requestBinding().catch(() => null)
    return sameSiHubGrant(source, current)
  }
  return true
}

// A v0.7.7 row can already identify its owner before explicit paid setup.
// Use the same snapshot for both session checks. Editor revisions still
// cover the actual saved row and expire when the owner is filled in.
function sessionProvider(provider: SavedProvider): SavedProvider {
  const source = legacyMainSource(provider)
  if (!source) return provider
  const accountId = echoFlowAccountService.storedMainKeyOwner(source.tokenId, provider.apiKey)
  return accountId ? { ...provider, credentialSource: { ...source, accountId } } : provider
}

export function runtimeProviderBinding(saved: SavedProvider) {
  const provider = sessionProvider(saved)
  const source = provider.credentialSource
  if (!source) return
  // Missing fields retain their position in legacy records as JSON null.
  const identity: (string | boolean | undefined)[] = [source.kind]
  switch (source.kind) {
    case 'echoflowsihub-app-oauth':
      identity.push(source.subject, source.bindingId, source.grantId)
      break
    case 'echoflow-main-free':
      identity.push(source.accountId, source.tokenId, source.keyRevision)
      break
    case 'echoflow-token':
      identity.push(source.endpoint, source.accountId, source.tokenId, source.personal, source.keyRevision)
      break
  }
  // An older editor may rotate a Key without setting keyRevision. Bind the
  // local marker to the actual Key across restarts, without serializing it.
  const account = source.kind === 'echoflow-token'
    ? createHmac('sha256', provider.apiKey)
    : createHash('sha256')
  return {
    providerBinding: source.kind === 'echoflow-token' ? providerEditRevision(provider) : JSON.stringify(identity),
    runtimeAccountRevision: account.update(JSON.stringify([provider.id, ...identity])).digest('hex'),
  }
}

// The public selection is also sent to clients and collaboration tools.
// Keep the exact host-side binding only for the lifetime of that selection.
const launchRevisions = new WeakMap<SessionRuntimeSelection, string>()

export function sessionRuntimeMetadata(selection: SessionRuntimeSelection) {
  const runtimeAccountRevision = launchRevisions.get(selection)
  return {
    runtimeProviderId: selection.providerId,
    runtimeModelId: selection.modelId,
    effortLevel: selection.effortLevel,
    openAIFastMode: selection.openAIFastMode ?? false,
    ...(runtimeAccountRevision && { runtimePreserveProvider: true, runtimeAccountRevision }),
  }
}

/** Only local account presence is inspected; catalog discovery never refreshes tokens or calls a provider. */
async function sessionModelSnapshot() {
  const [index, claude, openai, grok, deepseek] = await Promise.all([
    providers.listProviders(), hahaOAuthService.loadTokens(), hahaOpenAIOAuthService.loadTokens(),
    hahaGrokOAuthService.loadTokens(), hahaDeepSeekOAuthService.loadTokens(),
  ])
  // Magpie's catalog as last fetched (settings, model picker or a session start), never refetched here.
  const catalog = buildSessionModelCatalog(index.providers, { claude: !!claude, openai: !!openai, grok: !!grok, deepseek: !!deepseek }, index.activeId)
  // Official accounts also have user-configured slot mappings. Keep those
  // concrete choices and defaults without consulting a remote model catalog.
  for (const providerId of [null, 'openai-official', 'grok-official', 'deepseek-account']) {
    const first = catalog.find(item => item.providerId === providerId)
    if (!first) continue
    const mapping = await providers.getOfficialProviderModels(providerId ?? 'claude-official')
    for (const modelId of Object.values(mapping)) {
      if (!modelId || catalog.some(item => item.providerId === providerId && item.modelId === modelId)) continue
      const profile = resolveModelReasoningProfile(modelId)
      catalog.push({ providerId, providerName: first.providerName, modelId, modelName: modelId,
        supportedEfforts: [...(profile?.supportedReasoningEfforts ?? [])],
        ...(profile?.defaultReasoningEffort ? { defaultEffort: profile.defaultReasoningEffort } : {}), isDefault: false })
    }
    for (const item of catalog) if (item.providerId === providerId) {
      item.isProviderDefault = item.modelId === mapping.main
      item.isDefault = item.isProviderDefault && providerId === index.activeId
    }
  }
  return { catalog, providers: index.providers }
}

export async function listSessionModels(): Promise<SessionModelOption[]> {
  const snapshot = await sessionModelSnapshot()
  const unavailable = new Set<string>()
  const verified = new Map<string, Set<string>>()
  for (const provider of snapshot.providers) {
    if (!await hasCurrentProviderAccount(provider)) {
      unavailable.add(provider.id)
      continue
    }
    const source = provider.credentialSource
    if (source?.kind !== 'echoflowsihub-app-oauth') continue
    try {
      const models = echoFlowSiHubOAuthService.selectionModels(source, { verifyGrant: true })
      verified.set(provider.id, new Set(models.map(model => model.id)))
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      unavailable.add(provider.id)
    }
  }
  return snapshot.catalog.filter(({ providerId, modelId }) =>
    !providerId || (!unavailable.has(providerId) && verified.get(providerId)?.has(modelId) !== false))
}

export function buildSessionModelCatalog(saved: SavedProvider[], accounts: { claude: boolean; openai: boolean; grok: boolean; deepseek: boolean }, activeProviderId?: string | null, magpieModels?: readonly MagpieModel[]): SessionModelOption[] {
  const result: SessionModelOption[] = []
  const add = (providerId: string | null, providerName: string, modelId: string, modelName: string, isDefault: boolean, supportedEfforts?: readonly string[], defaultEffort?: string) => {
    if (!modelId || result.some(item => item.providerId === providerId && item.modelId === modelId)) return
    const profile = resolveModelReasoningProfile(modelId)
    result.push({ providerId, providerName, modelId, modelName, isProviderDefault: isDefault, isDefault: isDefault && providerId === activeProviderId,
      supportedEfforts: [...(supportedEfforts ?? profile?.supportedReasoningEfforts ?? [])],
      ...(defaultEffort ?? profile?.defaultReasoningEffort ? { defaultEffort: defaultEffort ?? profile?.defaultReasoningEffort } : {}),
    })
  }
  if (accounts.claude) {
    const ids = new Set([...Object.values(CLAUDE_OFFICIAL_DEFAULT_MODELS), ...CLAUDE_MODEL_CATALOG.map(model => model.id)])
    for (const id of ids) {
      const model = CLAUDE_MODEL_CATALOG.find(entry => entry.id === id)
      add(null, 'Claude Official', id, id, id === CLAUDE_OFFICIAL_DEFAULT_MODELS.main,
        model?.supportedReasoningEfforts, model?.defaultReasoningEffort)
    }
  }
  if (accounts.openai) for (const model of OPENAI_CODEX_MODEL_CATALOG) add('openai-official', 'ChatGPT Official', model.value, model.label, model.value === OPENAI_DEFAULT_MAIN_MODEL, model.supportedReasoningEfforts, model.defaultReasoningEffort)
  if (accounts.grok) for (const model of GROK_MODEL_CATALOG) add('grok-official', 'Grok Official', model.value, model.label, model.value === GROK_DEFAULT_MAIN_MODEL, model.reasoningEfforts ?? [], model.reasoningEffort)
  if (accounts.deepseek) for (const [i, model] of DEEPSEEK_ACCOUNT_MODEL_CATALOG.entries()) add('deepseek-account', 'DeepSeek Account', model.id, model.name, i === 0)
  for (const provider of saved) {
    const source = provider.credentialSource
    if (source?.kind === 'echoflowsihub-app-oauth' || source?.kind === 'echoflow-main-free') {
      // The bound catalog determines availability. Slots only supply aliases and the default.
      const { mapping, byId } = mappedProviderModels(provider, slot => slot)
      applyAccountCatalog(provider, byId)
      const presetEnv = getPresetDefaultEnv(provider.presetId)
      const providerKind = getPresetReasoningProviderKind(provider.presetId)
      for (const { id, labels: aliases } of byId.values()) {
        const format = source.kind === 'echoflowsihub-app-oauth'
          ? resolveEchoFlowSiHubFormat(source, id)
          : resolveProviderApiFormat(provider)
        if (!format) continue
        const capabilities = getModelReasoningCapabilityOverride(id, mapping, presetEnv)
        const profile = resolveModelReasoningProfile(id, format, capabilities, providerKind)
        const isProviderDefault = id === mapping.main
        if (isProviderDefault) aliases.push('default')
        result.push({
          providerId: provider.id, providerName: provider.name, modelId: id, modelName: id,
          isProviderDefault, isDefault: isProviderDefault && provider.id === activeProviderId,
          ...(aliases.length ? { aliases } : {}),
          supportedEfforts: [...(profile?.supportedReasoningEfforts ?? [])],
          ...(profile?.defaultReasoningEffort ? { defaultEffort: profile.defaultReasoningEffort } : {}),
        })
      }
      continue
    }
    const format = resolveProviderApiFormat(provider)
    for (const slot of slots) {
      let modelId = provider.models[slot]?.trim()
      if (!modelId) continue
      const support = provider.model1mSupport?.[slot]
      if (support !== undefined) modelId = modelId.replace(/(?:\[1m\]|:1m)$/i, '') + (support ? '[1m]' : '')
      const profile = resolveModelReasoningProfile(modelId, format,
        getModelReasoningCapabilityOverride(modelId, provider.models, getPresetDefaultEnv(provider.presetId)), getPresetReasoningProviderKind(provider.presetId))
      add(provider.id, provider.name, modelId, modelId, slot === 'main', profile?.supportedReasoningEfforts ?? [], profile?.defaultReasoningEffort)
      const candidate = result.find(item => item.providerId === provider.id && item.modelId === modelId)!
      candidate.aliases = [...(candidate.aliases ?? []), slot, ...(slot === 'main' ? ['default'] : [])]
    }
    // Every model Magpie serves can run a session, not only the mapped slots.
    if (isMagpieProvider(provider)) for (const model of magpieModels ?? getCachedMagpieModels(provider)) {
      const profile = resolveModelReasoningProfile(model.runtimeId, format,
        getModelReasoningCapabilityOverride(model.runtimeId, provider.models, getPresetDefaultEnv(provider.presetId)), getPresetReasoningProviderKind(provider.presetId))
      add(provider.id, provider.name, model.runtimeId, model.displayName, false, profile?.supportedReasoningEfforts ?? [], profile?.defaultReasoningEffort)
    }
  }
  const identitiesByName = new Map<string, Set<string>>()
  for (const item of result) {
    const identities = identitiesByName.get(item.providerName) ?? new Set<string>()
    identities.add(item.providerId ?? 'claude-official')
    identitiesByName.set(item.providerName, identities)
  }
  for (const item of result) {
    const identities = identitiesByName.get(item.providerName)!
    if (identities.size < 2) continue
    const id = item.providerId ?? 'claude-official'
    const short = id.slice(-6)
    const label = [...identities].filter(value => value.endsWith(short)).length === 1 ? short : id
    item.providerName = `${item.providerName} (${label})`
  }
  return result
}

export type SessionRuntimeInput = { runtime?: SessionRuntimeSelection; model?: string; providerId?: string | null }
const providerIdentity = (id: string | null) => id === 'claude-official' ? null : id

export function resolveSessionRuntimeFromCatalog(input: SessionRuntimeInput, parent: SessionRuntimeSelection, catalog: SessionModelOption[]): SessionRuntimeSelection {
  if (input.runtime && (input.model !== undefined || input.providerId !== undefined)) throw ApiError.badRequest('Use runtime or legacy model/providerId, not both')
  let selection: SessionRuntimeSelection
  if (input.runtime) selection = { ...input.runtime, providerId: providerIdentity(input.runtime.providerId), modelId: input.runtime.modelId.trim() }
  else if (input.providerId === undefined && input.model === undefined) selection = { ...parent, providerId: providerIdentity(parent.providerId) }
  else {
    const providerId = input.providerId === undefined ? undefined : providerIdentity(input.providerId)
    const requested = input.model?.trim()
    const model = providerId === null && requested ? normalizeExplicitClaudeOfficialModelId(requested) ?? requested : requested
    const candidates = catalog.filter(item => (providerId === undefined || item.providerId === providerId) && (model !== undefined ? item.modelId === model || item.aliases?.includes(model) : item.isProviderDefault ?? item.isDefault))
    if (candidates.length !== 1) throw new ApiError(400, candidates.length ? 'Model is ambiguous; choose a provider and model from ListSessionModels' : 'Requested provider/model is unavailable; choose from ListSessionModels', candidates.length ? 'SESSION_MODEL_AMBIGUOUS' : 'SESSION_MODEL_UNAVAILABLE')
    const candidate = candidates[0]!
    selection = { providerId: candidate.providerId, modelId: candidate.modelId }
  }
  if (selection.providerId === null) selection.modelId = normalizeExplicitClaudeOfficialModelId(selection.modelId) ?? selection.modelId
  if (selection.modelId === 'default' || selection.modelId === 'main') {
    selection.modelId = catalog.find(item => item.providerId === selection.providerId && (item.isProviderDefault ?? item.isDefault))?.modelId ?? selection.modelId
  }
  const candidate = catalog.find(item => item.providerId === selection.providerId && item.modelId === selection.modelId)
    ?? catalog.find(item => item.providerId === selection.providerId && item.aliases?.includes(selection.modelId))
  if (!candidate) throw new ApiError(400, 'Requested provider/model is unavailable; choose from ListSessionModels', 'SESSION_MODEL_UNAVAILABLE')
  selection.modelId = candidate.modelId
  if (selection.effortLevel !== undefined && !candidate.supportedEfforts.includes(selection.effortLevel)) {
    if (!input.runtime && input.model === undefined && input.providerId === undefined) delete selection.effortLevel
    else throw new ApiError(400, 'Unsupported reasoning effort for the selected model', 'SESSION_MODEL_EFFORT_INVALID')
  }
  if (selection.openAIFastMode && selection.providerId !== 'openai-official') throw ApiError.badRequest('Fast mode requires ChatGPT Official')
  return selection
}

export async function resolveSessionRuntime(input: SessionRuntimeInput, parent: SessionRuntimeSelection): Promise<SessionRuntimeSelection> {
  const snapshot = await sessionModelSnapshot()
  const selection = resolveSessionRuntimeFromCatalog(input, parent, snapshot.catalog)
  const provider = snapshot.providers.find(item => item.id === selection.providerId)
  const revision = provider && runtimeProviderBinding(provider)?.runtimeAccountRevision
  const inherited = input.runtime ?? (input.providerId === undefined && input.model === undefined ? parent : undefined)
  const previous = inherited && launchRevisions.get(inherited)
  // Resolve against the complete list first. Losing access must not turn
  // an ambiguous model name into a match on a different billing route.
  const source = provider?.credentialSource
  if ((previous && previous !== revision) || (provider && !await hasCurrentProviderAccount(provider)) ||
      (source?.kind === 'echoflowsihub-app-oauth' && !echoFlowSiHubOAuthService.canRunModel(source, selection.modelId))) {
    throw new ApiError(409, 'Account changed; choose the provider and model again', 'SESSION_MODEL_UNAVAILABLE')
  }
  if (revision) launchRevisions.set(selection, revision)
  return selection
}

export async function validateSessionRuntime(runtime: SessionRuntimeSelection): Promise<SessionRuntimeSelection> {
  return resolveSessionRuntime({ runtime }, runtime)
}
