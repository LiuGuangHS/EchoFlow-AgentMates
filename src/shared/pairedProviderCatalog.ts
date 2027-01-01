import { isOpenAIReasoningModel, MODEL_REASONING_EFFORTS, type ModelReasoningEffort } from './modelReasoning'

/** Public routing information for paired clients. Account and credential identifiers stay on the host. */
export type AccountRoute = 'main-free' | 'main-key' | 'dedicated-oauth' | 'dedicated-key' | 'dedicated-legacy'

/** Older LAN lists can carry the catalog inline. */
type ProviderCapabilities = {
  accountRoute?: AccountRoute
  hasModelCatalog?: boolean
  hasApiKey?: boolean
  apiFormat?: string
  disableExperimentalBetas?: boolean
  credentialSource?: {
    kind: string
    endpoint?: string
    personal?: boolean
    models?: readonly { id: string; protocol: string }[]
    freeModels?: readonly string[]
  }
}

export type PairedProvider = ProviderCapabilities & { id: string }

export function providerAccountRoute(provider: ProviderCapabilities): AccountRoute | undefined {
  const source = provider.credentialSource
  if (!source) return provider.accountRoute
  if (source.kind === 'echoflow-main-free') return 'main-free'
  if (source.kind === 'echoflowsihub-app-oauth') return 'dedicated-oauth'
  if (source.kind !== 'echoflow-token') return
  if (source.endpoint === 'main') return 'main-key'
  return source.personal ? 'dedicated-key' : 'dedicated-legacy'
}

export function isProtectedProvider(provider: ProviderCapabilities) {
  return hasProjectedCatalog(provider) || providerAccountRoute(provider) !== undefined
}

export function hasProjectedCatalog(provider: ProviderCapabilities) {
  return provider.hasModelCatalog === true
}

export function isAccountCatalog(provider: ProviderCapabilities) {
  const kind = provider.credentialSource?.kind
  return hasProjectedCatalog(provider) || kind === 'echoflowsihub-app-oauth' || kind === 'echoflow-main-free'
}

export function hasPhoneProviderKey(provider: ProviderCapabilities) {
  return provider.hasApiKey === true && !isAccountCatalog(provider)
}

export function isLegacyKeyedProvider(provider: PairedProvider) {
  return provider.hasModelCatalog === undefined && hasPhoneProviderKey(provider)
}

function inlineAccountIds(provider: PairedProvider) {
  const source = provider.credentialSource
  if (hasProjectedCatalog(provider) || !source || !isAccountCatalog(provider)) return
  const ids = source.kind === 'echoflow-main-free'
    ? source.freeModels
    : source.models?.map(model => model.id)
  return new Set(ids)
}

/** Match the server's saved catalog order: mapped models still present, then unmapped ids. */
export function applyAccountCatalog(
  provider: PairedProvider,
  byId: Map<string, { id: string; labels: string[] }>,
  keepUnlisted = false,
) {
  const available = inlineAccountIds(provider)
  if (!available) return
  if (!keepUnlisted) {
    for (const id of byId.keys()) {
      if (!available.has(id)) byId.delete(id)
    }
  }
  for (const id of available) {
    if (id && !byId.has(id)) byId.set(id, { id, labels: [] })
  }
}

type CatalogModel = {
  id: string
  name: string
  supportedReasoningEfforts?: readonly string[]
  defaultReasoningEffort?: string
}

/** Missing metadata allows the compatibility levels. An explicit empty list disables effort. */
export function catalogEfforts(supported?: readonly string[]): ModelReasoningEffort[] {
  if (supported === undefined) return MODEL_REASONING_EFFORTS.filter(level => level !== 'xhigh')
  return MODEL_REASONING_EFFORTS.filter(level => Array.isArray(supported) && supported.includes(level))
}

export function suppressesModelEffort(provider: ProviderCapabilities | undefined, modelId: string) {
  return !!provider?.disableExperimentalBetas && (provider.apiFormat ?? 'anthropic') === 'anthropic' &&
    !isOpenAIReasoningModel(modelId)
}

export function normalizeCatalogModels<T extends CatalogModel>(models: readonly T[], provider?: PairedProvider): T[] {
  const seen = new Set<string>()
  const result: T[] = []
  for (const model of models) {
    if (typeof model?.id !== 'string' || !model.id.trim() || seen.has(model.id)) continue
    seen.add(model.id)
    const row = { ...model }
    if (typeof row.name !== 'string' || !row.name) row.name = row.id
    if (suppressesModelEffort(provider, model.id)) row.supportedReasoningEfforts = []
    const levels = catalogEfforts(row.supportedReasoningEfforts)
    if (row.supportedReasoningEfforts !== undefined) row.supportedReasoningEfforts = levels
    if (!levels.some(level => level === row.defaultReasoningEffort)) delete row.defaultReasoningEffort
    result.push(row)
  }
  return result
}

export type PairedProviderAccess<T> = {
  auth: 'ready' | 'missing' | 'error'
  models?: T[]
}

export function canUsePairedModel(provider: PairedProvider, access: PairedProviderAccess<{ id: string }>, modelId: string) {
  if (access.auth !== 'ready') return false
  if (hasProjectedCatalog(provider)) return access.models?.some(model => model.id === modelId) === true
  return inlineAccountIds(provider)?.has(modelId) ?? true
}

/** A saved catalog carries its own authorization. Never substitute a key flag or a global login. */
export async function readPairedProviderAccess<T extends CatalogModel>(
  provider: PairedProvider,
  authStatus: (id: string) => Promise<{ hasAuth: boolean }>,
  catalog: (id: string) => Promise<{ hasAuth?: boolean | null; models: T[] }>,
): Promise<PairedProviderAccess<T>> {
  if (isLegacyKeyedProvider(provider)) return { auth: 'ready' }
  if (hasProjectedCatalog(provider)) {
    const reply = await catalog(provider.id)
    if (reply.hasAuth === false) return { auth: 'missing' }
    if (reply.hasAuth !== true || !Array.isArray(reply.models)) return { auth: 'error' }
    return { auth: 'ready', models: normalizeCatalogModels(reply.models, provider) }
  }
  const status = await authStatus(provider.id)
  if (typeof status.hasAuth !== 'boolean') return { auth: 'error' }
  return { auth: status.hasAuth ? 'ready' : 'missing' }
}
