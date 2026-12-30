import { envNamesWithLegacy } from '../../../src/shared/brandCompatibility'
import type { ProviderSettingsChange } from '../../../src/server/types/provider'
import { PROVIDER_DERIVED_ENV_KEYS } from '../../../src/utils/managedEnvConstants'
import {
  parseCompatibilityForm, PROVIDER_OUTPUT_BUDGET_ENV_KEY, readCompatibilityEditorJson,
  readCompatibilityJson, type RequestCompatibilityForm,
} from './providerRequestCompatibility'

export const API_KEY_JSON_PLACEHOLDER = '••••••••'

const API_KEY_JSON_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const
const PROXY_MANAGED_PLACEHOLDERS = new Set(['proxy-managed', 'proxy_managed'])

const PROVIDER_SETTINGS_JSON_ENV_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ENABLE_TOOL_SEARCH',
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  ...PROVIDER_DERIVED_ENV_KEYS,
  ...envNamesWithLegacy('SEND_DISABLED_THINKING'),
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  PROVIDER_OUTPUT_BUDGET_ENV_KEY,
  'CLAUDE_CODE_MODEL_CONTEXT_WINDOWS',
  'CLAUDE_CODE_SUBAGENT_MODEL',
])

export function readCompatibilityFragment(
  settings: Record<string, unknown>,
  previousRaw: string,
  current: RequestCompatibilityForm,
) {
  const patch = readCompatibilityJson(settings.requestCompatibility)
  if (settings.requestCompatibility !== undefined && !patch) return undefined
  const env = settings.env as Record<string, unknown> | undefined
  const budget = env?.[PROVIDER_OUTPUT_BUDGET_ENV_KEY]
  if (budget !== undefined && typeof budget !== 'string') throw new Error('settings.providers.compatibilityNumberError')

  // A second edit may change either side of a previously mirrored budget.
  if (patch?.maxOutputTokens !== undefined && budget !== undefined) {
    const requestCompatibility = { ...parseCompatibilityForm(current), ...patch }
    return readCompatibilityEditorJson({ ...settings, requestCompatibility }, previousRaw)
  }
  const retained = parseCompatibilityForm({ ...current, maxOutputTokens: budget ?? current.maxOutputTokens })
  return patch ? { ...retained, ...patch } : retained
}

function getEnvRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as { env?: unknown }
    if (!parsed.env || typeof parsed.env !== 'object' || Array.isArray(parsed.env)) {
      return null
    }
    return parsed.env as Record<string, unknown>
  } catch {
    return null
  }
}

function isSecretDisplayValue(value: unknown): value is string {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value !== API_KEY_JSON_PLACEHOLDER &&
    value !== '(your API key)' &&
    !PROXY_MANAGED_PLACEHOLDERS.has(normalized)
  )
}

export function maskSettingsJsonSecrets(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { env?: Record<string, unknown> }
    if (!parsed.env || typeof parsed.env !== 'object' || Array.isArray(parsed.env)) return raw
    let changed = false
    for (const key of API_KEY_JSON_KEYS) {
      if (isSecretDisplayValue(parsed.env[key])) {
        parsed.env[key] = API_KEY_JSON_PLACEHOLDER
        changed = true
      }
    }
    return changed ? JSON.stringify(parsed, null, 2) : raw
  } catch {
    return raw
  }
}

export function restoreSettingsJsonSecrets<T>(
  settings: T,
  previousRaw: string,
  fallbackApiKey = '',
): T {
  if (!settings || typeof settings !== 'object') return settings
  const parsed = settings as { env?: Record<string, unknown> }
  if (!parsed.env || typeof parsed.env !== 'object' || Array.isArray(parsed.env)) return settings

  const previousEnv = getEnvRecord(previousRaw)
  const fallback = fallbackApiKey.trim()

  for (const key of API_KEY_JSON_KEYS) {
    if (parsed.env[key] !== API_KEY_JSON_PLACEHOLDER) continue
    const previousValue = previousEnv?.[key]
    if (isSecretDisplayValue(previousValue)) {
      parsed.env[key] = previousValue
    } else if (fallback) {
      parsed.env[key] = fallback
    }
  }

  return settings
}

export function stripProviderSettingsJsonEnv(
  env: Record<string, string>,
  extraManagedKeys: Iterable<string> = [],
): Record<string, string> {
  const extraKeys = new Set(Array.from(extraManagedKeys, key => key.toUpperCase()))
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      const upperKey = key.toUpperCase()
      return !PROVIDER_SETTINGS_JSON_ENV_KEYS.has(upperKey) && !extraKeys.has(upperKey)
    }),
  )
}

/** Only explicit shared edits travel alongside a provider. Generated fields
 * come from the saved provider when it is active. A pasted fragment can omit
 * unrelated settings, so omission is never an instruction to erase them. */
export function providerSettingsChanges(
  original: Record<string, unknown>,
  edited: Record<string, unknown>,
  presetKeys: Iterable<string>,
  removeOmittedEnv = false,
): ProviderSettingsChange[] {
  const changes: ProviderSettingsChange[] = []
  for (const [key, value] of Object.entries(edited)) {
    if (value === undefined || ['env', 'model', 'modelContext', 'requestCompatibility', 'schemaVersion'].includes(key)) continue
    const previous = Object.hasOwn(original, key) ? original[key] : undefined
    if (key === 'skipWebFetchPreflight' && previous === undefined && value === true) continue
    if (JSON.stringify(value) !== JSON.stringify(previous)) changes.push({ key, previous, value })
  }
  const keys = [...presetKeys]
  const before = stripProviderSettingsJsonEnv((original.env ?? {}) as Record<string, string>, keys)
  const diff = providerSettingsEnvChanges(before, (edited.env ?? {}) as Record<string, string>, keys, removeOmittedEnv)
  if (diff) {
    for (const [key, value] of Object.entries(diff.updates)) {
      const previous = Object.hasOwn(before, key) ? before[key] : undefined
      changes.push({ env: true, key, previous, value })
    }
    for (const key of diff.removed) {
      const previous = before[key]
      if (typeof previous === 'string') changes.push({ env: true, key, previous, remove: true })
    }
  }
  return changes
}

/** Compare against the shared fields that were visible when the editor opened. */
export function providerSettingsEnvChanges(
  originalShared: Record<string, string>,
  edited: Record<string, string>,
  presetKeys: Iterable<string>,
  removeOmitted: boolean,
) {
  const shared = stripProviderSettingsJsonEnv(edited, presetKeys)
  const updates = Object.entries(shared).filter(([key, value]) =>
    !Object.hasOwn(originalShared, key) || JSON.stringify(value) !== JSON.stringify(originalShared[key]),
  )
  const removed = removeOmitted
    ? Object.keys(originalShared).filter(key => !Object.prototype.hasOwnProperty.call(shared, key))
    : []
  if (!updates.length && !removed.length) return undefined
  return { updates: Object.fromEntries(updates), removed }
}
