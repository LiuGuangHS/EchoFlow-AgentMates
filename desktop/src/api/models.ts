import { api } from './client'
import { connectionSignal, subscribeConnection } from './connectionLifetime'
import type { ModelInfo, EffortLevel } from '../types/settings'

type ModelsResponse = { models: ModelInfo[]; provider: { id: string; name: string } | null }
type ModelCatalogResponse = { models: ModelInfo[] }
type CurrentModelResponse = { model: ModelInfo }
type EffortResponse = { level: EffortLevel; available: EffortLevel[] }

// PUT /models/current writes to whichever provider is active when it runs.
// Order it with provider changes, but never hold up a switch for a catalog read.
let pendingWrite: Promise<unknown> | undefined
let pendingActivation: Promise<unknown> | undefined
let choiceVersion = 0
let committedVersion = 0

subscribeConnection(() => {
  pendingWrite = undefined
  pendingActivation = undefined
})

export function modelChoiceVersion() {
  return choiceVersion
}

export async function queueModelWrite<T>(write: () => Promise<T>, kind: 'activate' | 'select' | 'update' = 'update') {
  const owner = connectionSignal()
  const previous = pendingWrite
  // A choice made during a failed switch must not fall through to the old provider.
  const target = kind === 'select' ? pendingActivation : undefined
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
  if (kind === 'activate') pendingActivation = request
  try {
    return await request
  } finally {
    if (pendingWrite === request) pendingWrite = undefined
    if (pendingActivation === request) pendingActivation = undefined
  }
}

function putCurrent(modelId: string) {
  return api.put<{ ok: true; model: string }>('/api/models/current', { modelId })
}

export function applyProviderModel(modelId: string, isCurrent: () => boolean) {
  return queueModelWrite(async () => {
    if (isCurrent()) await putCurrent(modelId)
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
      if (version === committedVersion) return response
    }
  },

  setCurrent(modelId: string) {
    choiceVersion++
    return queueModelWrite(() => putCurrent(modelId), 'select')
  },

  getEffort() {
    return api.get<EffortResponse>('/api/effort')
  },

  setEffort(level: EffortLevel) {
    return api.put<{ ok: true; level: EffortLevel }>('/api/effort', { level })
  },
}
