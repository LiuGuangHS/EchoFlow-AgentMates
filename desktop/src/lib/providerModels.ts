// desktop/src/lib/providerModels.ts

import type { EchoFlowSiHubStatus } from '@/api/echoflow'
import { ApiError } from '../api/client'
import { isLocalSiHubHost, modelsApi } from '../api/models'
import { providersApi } from '../api/providers'
import { hasPhoneProviderKey, readPairedProviderAccess, type PairedProvider } from '../../../src/shared/pairedProviderCatalog'
import { getServerBaseUrl, isDesktopRuntime, isLoopbackServerUrl } from './desktopRuntime'
import { getDesktopHost } from './desktopHost'
import { getPhoneWorkspace } from './phoneWorkspace'
import { isPublicAccessRuntime } from './publicAccessRuntime'
import { BUILT_IN_PROVIDER_IDS } from '../constants/openaiOfficialProvider'
import type { TranslationKey } from '../i18n'
import type { CredentialSource, ProviderModelInfo, ProviderModelsErrorCode, SavedProvider } from '../types/provider'

export function usesPairedProviderApi(providers: PairedProvider[]) {
  const workspace = getPhoneWorkspace()
  if (workspace) return !workspace.projectRoot
  return providers.some(provider => provider.hasModelCatalog !== undefined) ||
    isPublicAccessRuntime() || (!isDesktopRuntime() && !isLoopbackServerUrl(getServerBaseUrl()))
}

export function supportsSiHubSignIn() {
  const host = getDesktopHost()
  return isLocalSiHubHost() && (host.capabilities.echoFlowAccount || !host.isDesktop)
}

/** Only a local SiHub record carries an expectation. Null pins a legacy grant. */
export function localSiHubGrantId(providers: SavedProvider[], id: string | null | undefined) {
  if (!id) return
  const source = providers.find(provider => provider.id === id)?.credentialSource
  if (source?.kind !== 'echoflowsihub-app-oauth' || !isLocalSiHubHost() || usesPairedProviderApi(providers)) return
  return source.grantId ?? null
}

/** Preserve a host's grant expectation, including legacy accounts on a versioned host. */
export function siHubGrantExpectation(status: Extract<EchoFlowSiHubStatus, { loggedIn: true }>) {
  return status.grantId ?? (status.supportsGrantId ? null : undefined)
}

export function providerRevision(providers: SavedProvider[], id: string | null | undefined) {
  return providers.find(provider => provider.id === id)?.editRevision
}

export function checkProviderRevision(expected: string | undefined, actual: string | undefined) {
  if (expected !== actual) {
    throw new ApiError(409, { error: 'CONFLICT', message: 'This provider changed. Reload it before retrying.' })
  }
}

export function checkSiHubGrant(expected: string | null | undefined, actual: string | null | undefined) {
  if (expected !== actual) throw new ApiError(409, { error: 'grant_changed' })
}

export function pairedProviderAccess(provider: SavedProvider) {
  return readPairedProviderAccess(provider, providersApi.authStatus, modelsApi.catalog)
}

export { hasPhoneProviderKey }

/** A restored draft must never silently move to a different provider. */
export function canUsePhoneDraftProvider(providerId: string | null, providers: SavedProvider[], local: boolean) {
  if (!local && (providerId === null || BUILT_IN_PROVIDER_IDS.some(id => id === providerId))) return true
  const provider = providers.find(entry => entry.id === providerId)
  return !!provider && (!local || hasPhoneProviderKey(provider))
}

export function needsSiHubLogin(source: CredentialSource | undefined, account: EchoFlowSiHubStatus | null | undefined) {
  return source?.kind === 'echoflowsihub-app-oauth' && (
    account?.loggedIn !== true || !account.subject || !account.bindingId ||
    account.subject !== source.subject || account.bindingId !== source.bindingId || account.grantId !== source.grantId
  )
}

export type SiHubProvider = SavedProvider & {
  credentialSource: Extract<CredentialSource, { kind: 'echoflowsihub-app-oauth' }>
}

export function findSiHubProvider(providers: SavedProvider[], account: EchoFlowSiHubStatus | null, activeId: string | null) {
  const matches = providers.filter((provider): provider is SiHubProvider =>
    provider.credentialSource?.kind === 'echoflowsihub-app-oauth' &&
    !needsSiHubLogin(provider.credentialSource, account))
  return matches.find(provider => provider.id === activeId) ?? matches[0]
}

export type ProviderModelGroup = {
  /** `ownedBy` when the provider reports one, otherwise the caller's fallback. */
  group: string
  models: ProviderModelInfo[]
}

/**
 * Buckets a fetched model list by `ownedBy`.
 *
 * Groups are sorted alphabetically (case-insensitively, so `OpenAI` and
 * `openai` do not end up on opposite ends of the list); models keep the order
 * the provider returned them in, which is usually newest-first.
 *
 * Duplicate ids are dropped — a repeated id would collide as a React key, and
 * several gateways list the same model under more than one page of results.
 */
export function groupProviderModels(
  models: ProviderModelInfo[],
  fallbackGroup: string,
): ProviderModelGroup[] {
  const seen = new Set<string>()
  const groups = new Map<string, ProviderModelInfo[]>()

  for (const model of models) {
    const id = model.id?.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)

    const group = model.ownedBy?.trim() || fallbackGroup
    const bucket = groups.get(group)
    if (bucket) bucket.push({ ...model, id })
    else groups.set(group, [{ ...model, id }])
  }

  return [...groups.entries()]
    .map(([group, groupModels]) => ({ group, models: groupModels }))
    .sort((a, b) => a.group.localeCompare(b.group, undefined, { sensitivity: 'base' }))
}

/**
 * One message per `errorCode`.
 *
 * The server's `message` is free text that changes with the upstream response,
 * so matching on it is how a working error path silently stops matching. The
 * code is the contract.
 */
export const PROVIDER_MODELS_ERROR_KEYS: Record<ProviderModelsErrorCode, TranslationKey> = {
  'missing-config': 'settings.providers.fetchModelsErrorMissingConfig',
  'auth-failed': 'settings.providers.fetchModelsErrorAuthFailed',
  'endpoint-not-found': 'settings.providers.fetchModelsErrorEndpointNotFound',
  timeout: 'settings.providers.fetchModelsErrorTimeout',
  'not-supported': 'settings.providers.fetchModelsErrorNotSupported',
  network: 'settings.providers.fetchModelsErrorNetwork',
  unknown: 'settings.providers.fetchModelsErrorUnknown',
}

/** Falls back to the generic message for a code the server added after us. */
export function providerModelsErrorKey(code: ProviderModelsErrorCode): TranslationKey {
  return PROVIDER_MODELS_ERROR_KEYS[code] ?? PROVIDER_MODELS_ERROR_KEYS.unknown
}
