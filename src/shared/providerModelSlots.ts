export const MODEL_SLOTS = ['main', 'fable', 'haiku', 'sonnet', 'opus'] as const
export type ModelSlot = typeof MODEL_SLOTS[number]

// Only a complete generated preview can express a deletion by omission.
// Fable is optional in older mappings.
export function isFullProviderSettingsEnv(env: Record<string, unknown> | undefined): boolean {
  return !!env && [
    'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  ].every(key => Object.prototype.hasOwnProperty.call(env, key))
}

type ProviderMapping = {
  models: Partial<Record<ModelSlot, string>>
  model1mSupport?: Partial<Record<ModelSlot, boolean>>
}

export function baseProviderModelId(modelId: string): string {
  return modelId.trim().replace(/\[1m\]$/i, '').replace(/:1m$/i, '').trim()
}

export function resolveProviderSlotModelId(provider: ProviderMapping, slot: ModelSlot): string {
  const modelId = provider.models[slot]?.trim() ?? ''
  const enabled = provider.model1mSupport?.[slot]
  // Missing flags are legacy configuration: preserve explicit model suffixes.
  if (!modelId || enabled === undefined) return modelId
  const base = baseProviderModelId(modelId)
  return enabled ? base + '[1m]' : base
}

/** Group the picker rows by runtime ID, keeping the slot map for reasoning overrides. */
export function mappedProviderModels(provider: ProviderMapping, label: (slot: ModelSlot) => string) {
  const mapping: Partial<Record<ModelSlot, string>> = {}
  const byId = new Map<string, { id: string; labels: string[] }>()
  for (const slot of MODEL_SLOTS) {
    const id = resolveProviderSlotModelId(provider, slot)
    mapping[slot] = id
    if (!id) continue
    const name = label(slot)
    const row = byId.get(id)
    if (!row) byId.set(id, { id, labels: [name] })
    else if (!row.labels.includes(name)) row.labels.push(name)
  }
  return { mapping, byId }
}
