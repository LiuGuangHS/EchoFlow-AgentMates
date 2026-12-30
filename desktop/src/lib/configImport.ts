import type { ShareableConfig, ShareableProvider } from '../types/configShare'
import type { CreateProviderInput, SavedProvider } from '../types/provider'
import { withoutClientIdentityOption } from '../../../src/shared/modelApiFormats'

export type ConfigImportResult = { imported: number; skipped: number; skippedNames: string[] }

export function providerToCreateInput(provider: ShareableProvider, apiKey = ''): CreateProviderInput {
  return {
    presetId: provider.presetId,
    name: provider.name,
    apiKey,
    baseUrl: provider.baseUrl,
    apiFormat: provider.apiFormat,
    authStrategy: provider.authStrategy,
    runtimeKind: provider.runtimeKind,
    models: provider.models,
    model1mSupport: provider.model1mSupport,
    autoCompactWindow: provider.autoCompactWindow,
    modelContextWindows: provider.modelContextWindows,
    toolSearchEnabled: provider.toolSearchEnabled,
    disableExperimentalBetas: provider.disableExperimentalBetas,
    supportsNestedToolResultMedia: provider.supportsNestedToolResultMedia,
    requestCompatibility: withoutClientIdentityOption(provider.requestCompatibility),
    imageGeneration: provider.imageGeneration,
    notes: provider.notes,
  }
}

export async function importConfig(
  config: ShareableConfig,
  stores: {
    providers: SavedProvider[]
    createProvider: (input: CreateProviderInput) => Promise<unknown>
  },
  options: { apiKey?: string; requireReceipt?: boolean } = {},
): Promise<ConfigImportResult> {
  if (options.apiKey && config.config.providers.length !== 1) {
    throw new Error('A provider key requires a single destination')
  }
  const existing = new Set(stores.providers.map(providerIdentity))
  const result: ConfigImportResult = { imported: 0, skipped: 0, skippedNames: [] }

  for (const provider of config.config.providers) {
    const identity = providerIdentity(provider)
    if (existing.has(identity)) {
      result.skipped += 1
      result.skippedNames.push(provider.name)
      continue
    }
    const saved = await stores.createProvider(providerToCreateInput(provider, options.apiKey))
    // Legacy callers can supply a void writer. The desktop store returns the
    // saved provider, so its caller can distinguish a lost receipt from success.
    if (options.requireReceipt && !matchesReceipt(saved, identity)) {
      throw new Error('Unconfirmed provider creation')
    }
    existing.add(identity)
    result.imported += 1
  }
  return result
}

function matchesReceipt(saved: unknown, identity: string) {
  if (!saved || typeof saved !== 'object' ||
      !('id' in saved) || typeof saved.id !== 'string' || !saved.id.trim() ||
      !('name' in saved) || typeof saved.name !== 'string' ||
      !('baseUrl' in saved) || typeof saved.baseUrl !== 'string') return false
  return providerIdentity({ name: saved.name, baseUrl: saved.baseUrl }) === identity
}

export function providerIdentity(provider: Pick<SavedProvider, 'name' | 'baseUrl'>): string {
  return `${provider.name.trim().toLocaleLowerCase()}\n${normalizeBaseUrl(provider.baseUrl)}`
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '').toLocaleLowerCase()
}
