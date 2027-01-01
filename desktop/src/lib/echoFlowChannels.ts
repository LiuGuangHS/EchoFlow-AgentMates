import { ApiError } from '@/api/client'
import { echoflowApi, ECHOFLOW_BASE_URLS, type EchoFlowAccount, type EchoFlowChannelSource, type EchoFlowEndpoint, type EchoFlowFreeSelection, type EchoFlowProviderTarget, type EchoFlowTokenOption, type EchoFlowTokenSource } from '@/api/echoflow'
import type { TranslationKey } from '@/i18n'
import { PRODUCT_IDENTITY } from './productIdentity.generated'
import { reloadProviderDefaults, useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { ApiFormat, SavedProvider } from '@/types/provider'
import type { RuntimeSelection } from '@/types/runtime'
import { baseProviderModelId, MODEL_SLOTS, resolveProviderSlotModelId } from '../../../src/shared/providerModelSlots'
import { matchesProviderIntent, normalizeRuntimeSelection, providerIntent, setProviderIntent } from './runtimeSelection'

export type MainUse = 'free' | 'paid'
export type MainSetupState = {
  userId: string
  receipt?: MainSetup
  input?: EchoFlowFreeSelection
  syncOnly?: boolean
  error?: TranslationKey
}

export function stationKeyLabel(endpoint: EchoFlowEndpoint, name: string, t: (key: TranslationKey) => string) {
  return endpoint === 'main' && PRODUCT_IDENTITY.legacyCliCommands.some(previous => previous === name)
    ? t('echoflowsihub.legacyAppKey') : name
}

export function tokenIssue(token: EchoFlowTokenOption): TranslationKey | undefined {
  if (token.keyState === 'pending_listing') return 'echoflowsihub.keyPendingListing'
  if (token.keyState === 'key_mismatch') return 'echoflowsihub.keyChanged'
  if (token.pendingProviderSync) return 'echoflowsihub.keySyncPending'
  if (/^(?:0|2|3|4|disabled|inactive|revoked|expired|exhausted)$/i.test(token.status?.trim() ?? '') ||
      (token.unlimitedQuota === false && token.remainQuota !== undefined && token.remainQuota <= 0)) {
    return 'echoflowsihub.unavailable'
  }
  if (!(token.hasKey ?? token.keyPreview)) return 'echoflowsihub.keyNotStored'
}

function hasKey(token: EchoFlowTokenOption | undefined) {
  return !!token && !tokenIssue(token)
}

export function channelFormat(protocol: string, source: EchoFlowChannelSource): ApiFormat | undefined {
  if (protocol === 'anthropic_messages') return 'anthropic'
  if (protocol === 'openai_responses') return protocol
  if (source.kind !== 'oauth' && (protocol === 'anthropic' || protocol === 'openai_chat')) return protocol
}

export type MainSetup = {
  kind: 'echoflow-main-free' | 'echoflow-token'
  userId: string
  providerId: string
  tokenId: string
  model: string
  explicitModel?: boolean
  editRevision?: string
}

const channelMessages: Record<string, TranslationKey> = {
  rate_limited: 'echoflowsihub.rateLimited',
  grant_changed: 'echoflowsihub.accountChanged',
  CONFLICT: 'echoflowsihub.providerConflict',
  model_unavailable: 'echoflowsihub.modelUnavailable',
  no_models: 'echoflowsihub.noModels',
  key_sync_pending: 'echoflowsihub.keySyncPending',
}

export const setupMessages: Record<string, TranslationKey> = {
  ...channelMessages,
  session_required: 'echoflowApiOfficialLogin.needsRelogin',
  token_invalid: 'echoflowsihub.keyFailedFree',
  token_unavailable: 'echoflowsihub.keyFailedFree',
  token_list_failed: 'echoflowsihub.keyListFailed',
  quota_exhausted: 'echoflowsihub.freeExhausted',
  attest_failed: 'echoflowsihub.attestFailed',
  status_failed: 'settings.echoflowAPIOfficialLogin.freeStatusFailed',
  free_not_enabled: 'settings.echoflowAPIOfficialLogin.freeNoModels',
  model_not_free: 'echoflowsihub.modelUnavailable',
  catalog_failed: 'echoflowsihub.catalogFailed',
  store_unreadable: 'echoflowsihub.keyListFailed',
}

function readFailure(error: unknown, messages: Record<string, TranslationKey>) {
  if (!(error instanceof ApiError)) return
  const body = error.body
  const code = body && typeof body === 'object' && 'error' in body ? body.error : undefined
  if (typeof code === 'string' && Object.hasOwn(messages, code)) return messages[code]
  if (error.status === 429) return 'echoflowsihub.rateLimited'
}

export function channelFailure(error: unknown) {
  return readFailure(error, channelMessages)
}

export function mainSetupError(error: unknown, use: MainUse): TranslationKey {
  return readFailure(error, setupMessages) ?? (use === 'paid' ? 'echoflowsihub.saveFailed' : 'echoflowsihub.freeSetupFailed')
}

export function isStationKey(provider: SavedProvider) {
  const source = provider.credentialSource
  return source?.kind === 'echoflow-token' && provider.presetId === 'echoflowai' &&
    provider.baseUrl === ECHOFLOW_BASE_URLS[source.endpoint]
}

function isBenefitProvider(provider: SavedProvider) {
  return provider.presetId === 'echoflowai' && provider.baseUrl === ECHOFLOW_BASE_URLS.main + '/desktop/v1'
}

function paidSourceMatches(provider: SavedProvider, userId: string, tokenId: string) {
  const source = provider.credentialSource
  return isStationKey(provider) && source?.kind === 'echoflow-token' && source.endpoint === 'main' && !source.personal &&
    source.accountId === userId && source.tokenId === tokenId
}

// Older hosts return just the token or catalog. A verified legacy target
// always carries both the host's provider ID and its opaque edit revision.
export function mainKeyTarget({ providerId, editRevision }: EchoFlowProviderTarget) {
  if (providerId === undefined && editRevision === undefined) return
  if (typeof providerId !== 'string' || !providerId.trim() ||
      typeof editRevision !== 'string' || !editRevision.trim()) {
    throw new ApiError(409, { error: 'CONFLICT' })
  }
  return { providerId, expectedRevision: editRevision }
}

/** An explicit paid action can reuse the app key. Never overwrite an existing custom mapping. */
export async function preparePaidModels(userId: string, isCurrent: () => boolean): Promise<MainSetup | EchoFlowTokenSource> {
  const prepared = await echoflowApi.prepareMainToken(userId)
  const { token } = prepared
  if (!isCurrent() || !token.id || !hasKey(token)) throw new ApiError(400, { error: 'token_unavailable' })
  const target = mainKeyTarget(prepared)
  const source = { kind: 'account', endpoint: 'main', userId, id: token.id } as const
  const { models, group, supportsProviderTarget } = await echoflowApi.channel(source)
  if (!isCurrent()) throw new ApiError(409, { error: 'grant_changed' })
  await useProviderStore.getState().fetchProviders()
  const state = useProviderStore.getState()
  if (!isCurrent() || !state.hasLoadedProviders || state.isLoading || state.error) throw new ApiError(503, { error: 'catalog_failed' })
  const existing = boundProvider(state.providers.filter(provider => paidSourceMatches(provider, userId, token.id)), state.activeId)
  // A host that adopted a v0.7.7 mapping pins its receipt across the catalog
  // lookup. A deleted or replaced mapping must never fall through to creation.
  if (target && (!existing || existing.id !== target.providerId || existing.editRevision !== target.expectedRevision)) {
    throw new ApiError(409, { error: 'CONFLICT' })
  }
  const supported = models.find(model => model.id.trim() && model.protocol && channelFormat(model.protocol, source))
  const receipt = { kind: 'echoflow-token', userId, tokenId: token.id } as const
  if (existing) {
    const model = models.find(entry => entry.id === baseProviderModelId(existing.models.main))
    if (!model || (model.protocol && channelFormat(model.protocol, source) !== existing.apiFormat)) {
      throw new ApiError(409, { error: 'model_unavailable' })
    }
    return { ...receipt, providerId: existing.id, model: existing.models.main, editRevision: existing.editRevision }
  }
  if (!models.length) throw new ApiError(400, { error: 'catalog_failed' })
  if (!supported) {
    return {
      endpoint: 'main', userId, tokenId: token.id, tokenName: token.name, keyPreview: token.keyPreview,
      remainQuota: token.remainQuota, remainQuotaText: token.remainQuotaText, unlimitedQuota: token.unlimitedQuota,
    }
  }
  const result = await echoflowApi.channel(source, {
    model: supported.id, group, ...(supportsProviderTarget && { providerId: null }),
  })
  if (!result.id) throw new ApiError(502, { error: 'invalid_response' })
  return { ...receipt, providerId: result.id, model: supported.id }
}

export async function prepareFreeModels(userId: string, input: EchoFlowFreeSelection = {}): Promise<MainSetup> {
  const { model, tokenId, providerId } = input
  const { provider } = await echoflowApi.createFreeProvider({ userId, ...input })
  if (providerId && provider.id !== providerId) throw new ApiError(409, { error: 'CONFLICT' })
  const source = provider.credentialSource
  if (source?.kind !== 'echoflow-main-free' || !isBenefitProvider(provider) ||
      source.accountId !== userId || (tokenId && tokenId !== source.tokenId)) {
    throw new ApiError(409, { error: 'grant_changed' })
  }
  return {
    kind: source.kind, userId, providerId: provider.id, tokenId: source.tokenId,
    model: model ?? provider.models.main, explicitModel: !!model, editRevision: provider.editRevision,
  }
}

/** A successful POST is a receipt. A failed confirmation retries reads only. */
export async function readMainSelection(receipt: MainSetup, isCurrent: () => boolean) {
  const loaded = await reloadProviderDefaults(receipt.kind, receipt.providerId)
  if (!loaded || !isCurrent()) throw new Error('Provider refresh incomplete')
  const { accounts, account: legacy } = await echoflowApi.getAccounts()
  const account = accounts ? accounts.main : legacy
  const { providers, hasLoadedProviders, isLoading, error, activeId } = useProviderStore.getState()
  const provider = providers.find(item => item.id === receipt.providerId)
  const source = provider?.credentialSource
  const token = account?.tokens?.find(item => item.id === receipt.tokenId)
  if (!isCurrent() || !account || account.live === false || account.userId !== receipt.userId ||
      !token || !hasKey(token) || !hasLoadedProviders || isLoading || error ||
      !provider || (receipt.editRevision && provider.editRevision !== receipt.editRevision) ||
      source?.kind !== receipt.kind || source.accountId !== account.userId ||
      source.tokenId !== receipt.tokenId || provider.models.main !== receipt.model) {
    throw new Error('Main account or model changed')
  }
  const settings = useSettingsStore.getState()
  const model = receipt.explicitModel ? receipt.model : channelModel(provider, activeId, settings)
  if (!model || !mainProviderModels(provider).includes(model) ||
      (source.kind === 'echoflow-main-free' ? !isBenefitProvider(provider) : !paidSourceMatches(provider, account.userId, token.id))) {
    throw new Error('Main model unavailable')
  }
  return { account, selection: siHubSelection(provider, model) }
}

export function boundProvider(matches: SavedProvider[], activeId: string | null) {
  return matches.find(provider => provider.id === activeId) ?? (matches.length === 1 ? matches[0] : undefined)
}

/** Mirror boundMainToken: an active binding or a single unambiguous one for this account and purpose. */
export function mainProvider(use: MainUse, account: EchoFlowAccount, providers: SavedProvider[], activeId: string | null) {
  const matches = providers.filter(provider => {
    const source = provider.credentialSource
    if (source?.kind === 'echoflow-main-free') return use === 'free' && isBenefitProvider(provider) && source.accountId === account.userId
    return use === 'paid' && source?.kind === 'echoflow-token' && paidSourceMatches(provider, account.userId, source.tokenId)
  })
  const provider = boundProvider(matches, activeId)
  const source = provider?.credentialSource
  if (!source || source.kind === 'echoflowsihub-app-oauth') return
  if (hasKey(account.tokens?.find(token => token.id === source.tokenId))) return provider
}

export function mainProviderModels(provider: SavedProvider) {
  const source = provider.credentialSource
  if (source?.kind === 'echoflow-main-free') return source.freeModels
  return [...new Set(MODEL_SLOTS.map(slot => resolveProviderSlotModelId(provider, slot)).filter(Boolean))]
}

/** A versioned active channel must use the model confirmed for that exact record. */
export function channelModel(
  provider: SavedProvider | undefined,
  activeId: string | null,
  settings: ReturnType<typeof useSettingsStore.getState>,
): string | undefined {
  if (!provider) return
  if (activeId !== provider.id) return resolveProviderSlotModelId(provider, 'main')
  if (settings.modelSelectionPending) return
  if (settings.modelCatalogProviderId !== provider.id) {
    // Older clients have no revision and may only know the provider's main slot.
    if (provider.editRevision === undefined) return resolveProviderSlotModelId(provider, 'main')
    return
  }
  if (settings.modelCatalogRevision !== provider.editRevision) return
  const source = provider.credentialSource
  if (source?.kind === 'echoflowsihub-app-oauth' && settings.modelCatalogGrantId !== undefined &&
      settings.modelCatalogGrantId !== (source.grantId ?? null)) return
  return settings.currentModel?.id
}

export function channelSelectionIssue(provider: SavedProvider, models: readonly string[], selection?: RuntimeSelection) {
  if (!selection) return
  if (selection.providerId !== provider.id || !matchesProviderIntent(selection, provider)) {
    return 'echoflowsihub.providerConflict'
  }
  if (!models.includes(selection.modelId)) return 'echoflowsihub.modelUnavailable'
}

export function siHubSelection(provider: SavedProvider, modelId: string, effortLevel = useSettingsStore.getState().effortLevel): RuntimeSelection {
  const selection = normalizeRuntimeSelection({
    providerId: provider.id, modelId, effortLevel,
  }, provider.apiFormat, undefined, { provider })
  setProviderIntent(selection, providerIntent(provider))
  return selection
}
