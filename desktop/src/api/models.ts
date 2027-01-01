import { api, ApiError, getBaseUrl } from './client'
import { connectionSignal, subscribeConnection } from './connectionLifetime'
import { resolveTrustedRendererOrigin } from '../../../src/server/h5AccessPolicy'
import { getDesktopHost } from '../lib/desktopHost'
import { getPhoneWorkspace, isPhoneWorkspaceMode } from '../lib/phoneWorkspace'
import { isPublicAccessRuntime } from '../lib/publicAccessRuntime'
import type { ModelInfo, EffortLevel } from '../types/settings'

type ModelsResponse = { models: ModelInfo[]; provider: { id: string; name: string } | null }
type ModelCatalogResponse = { models: ModelInfo[] }
type CurrentModelResponse = { model: ModelInfo; providerId?: string | null; selectedModelId?: string }
type EffortResponse = { level: EffortLevel; available: EffortLevel[] }

export function isLocalSiHubHost() {
  if (getPhoneWorkspace() || isPhoneWorkspaceMode() || isPublicAccessRuntime() ||
      !resolveTrustedRendererOrigin(getBaseUrl())) return false
  return getDesktopHost().isDesktop || (typeof window !== 'undefined' && !!resolveTrustedRendererOrigin(window.location.origin))
}

export function supportsSiHubSignIn() {
  const host = getDesktopHost()
  return isLocalSiHubHost() && (host.capabilities.echoFlowAccount || !host.isDesktop)
}

/** Check at dispatch as a queued write can outlive the window that initiated it. */
export function siHubGrantExpectation(expectedGrantId: string | null | undefined) {
  if (expectedGrantId === undefined) return {}
  if (!isLocalSiHubHost()) throw new ApiError(403, { error: 'desktop_only' })
  return { expectedGrantId }
}

// Serialize local writes. The expected provider guards a switch in another window.
let pendingWrite: Promise<unknown> | undefined
let pendingActivation: { request: Promise<unknown>; providerId?: string | null } | undefined
let choiceVersion = 0
let committedVersion = 0

subscribeConnection(() => {
  pendingWrite = undefined
  pendingActivation = undefined
})

export function modelChoiceVersion() {
  return choiceVersion
}

/** A picker without a catalog waits for the queued activation and belongs to its target. */
export function modelChoiceProviderId(activeId: string | null) {
  return pendingActivation?.providerId === undefined ? activeId : pendingActivation.providerId
}

export async function queueModelWrite<T>(
  write: () => Promise<T>,
  kind: 'activate' | 'select' | 'update' = 'update',
  providerId?: string | null,
) {
  const owner = connectionSignal()
  const previous = pendingWrite
  // A choice made during a failed switch must not fall through to the old provider.
  const target = kind === 'select' ? pendingActivation?.request : undefined
  const run = async () => {
    if (previous) await previous.catch(() => {})
    if (target) await target
    owner.throwIfAborted()
    const result = await write()
    owner.throwIfAborted()
    committedVersion++
    return result
  }
  const request = run()
  pendingWrite = request
  if (kind === 'activate') pendingActivation = { request, providerId }
  try {
    return await request
  } finally {
    if (pendingWrite === request) pendingWrite = undefined
    if (pendingActivation?.request === request) pendingActivation = undefined
  }
}

// Only the bound PUT can tell us the selection was rejected. An activation
// or the readback may also conflict, even when the selection was accepted.
export class ModelWriteConflictError extends ApiError {}

async function putCurrent(
  modelId: string,
  expectedProviderId?: string | null,
  expectedGrantId?: string | null,
  expectedRevision?: string,
) {
  const body = {
    modelId,
    ...(expectedProviderId !== undefined && { expectedProviderId }),
    ...siHubGrantExpectation(expectedGrantId),
    ...(expectedRevision !== undefined && { expectedRevision }),
  }
  try {
    return await api.put<{ ok: true; model: string }>('/api/models/current', body)
  } catch (error) {
    if ((expectedProviderId !== undefined || expectedRevision !== undefined) && error instanceof ApiError && error.status === 409) {
      throw new ModelWriteConflictError(error.status, error.body)
    }
    throw error
  }
}

export function applyProviderModel(
  modelId: string,
  isCurrent: () => boolean,
  expectedProviderId?: string | null,
  expectedGrantId?: string | null,
  expectedRevision?: string,
) {
  return queueModelWrite(async () => {
    if (isCurrent()) await putCurrent(modelId, expectedProviderId, expectedGrantId, expectedRevision)
  })
}

export const modelsApi = {
  list() {
    return api.get<ModelsResponse>('/api/models')
  },

  /** Models one built-in OAuth provider's account offers, whether or not it is the active provider. */
  catalog(providerId: string, options?: { forceRefresh?: boolean }) {
    const refresh = options?.forceRefresh ? '&refresh=true' : ''
    return api.get<ModelCatalogResponse>(`/api/models/catalog?provider=${encodeURIComponent(providerId)}${refresh}`)
  },

  async getCurrent() {
    const owner = connectionSignal()
    // A model picker read can outlive a later PUT or activation.
    while (true) {
      const version = committedVersion
      const response = await api.get<CurrentModelResponse>('/api/models/current')
      owner.throwIfAborted()
      if (version !== committedVersion) continue
      if (!response.selectedModelId) return response
      return { ...response, model: { ...response.model, id: response.selectedModelId } }
    }
  },

  setCurrent(
    modelId: string,
    expectedProviderId?: string | null,
    expectedGrantId?: string | null,
    expectedRevision?: string,
    beforeWrite?: () => void,
  ) {
    choiceVersion++
    return queueModelWrite(() => {
      beforeWrite?.()
      return putCurrent(modelId, expectedProviderId, expectedGrantId, expectedRevision)
    }, 'select')
  },

  getEffort() {
    return api.get<EffortResponse>('/api/effort')
  },

  setEffort(level: EffortLevel, expectedProviderId?: string | null, expectedRevision?: string) {
    return api.put<{ ok: true; level: EffortLevel }>('/api/effort', {
      level,
      ...(expectedProviderId !== undefined && { expectedProviderId }),
      ...(expectedRevision !== undefined && { expectedRevision }),
    })
  },
}
