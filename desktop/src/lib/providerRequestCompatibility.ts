import type { RequestCompatibility } from '../types/provider'

export const PROVIDER_OUTPUT_BUDGET_ENV_KEY = 'CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS'
export const COMPATIBILITY_CAPABILITIES = ['sampling', 'reasoning', 'parallelTools', 'structuredOutput'] as const

export type RequestCompatibilityForm = {
  maxOutputTokens: string
  outputTokenLimit: string
  options: RequestCompatibility
}

export function compatibilityForm(value?: RequestCompatibility | null): RequestCompatibilityForm {
  const { maxOutputTokens, outputTokenLimit } = value ?? {}
  return {
    maxOutputTokens: maxOutputTokens === undefined ? '' : String(maxOutputTokens),
    outputTokenLimit: outputTokenLimit === undefined ? '' : String(outputTokenLimit),
    // Keep the saved key order for ProviderSettings' serialized probe comparison.
    options: { ...value },
  }
}

export function invalidCompatibilityNumber(value: string): boolean {
  return !!value.trim() && (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0)
}

export function parseCompatibilityForm(form: RequestCompatibilityForm): RequestCompatibility | undefined {
  if (invalidCompatibilityNumber(form.maxOutputTokens) || invalidCompatibilityNumber(form.outputTokenLimit)) {
    throw new Error('settings.providers.compatibilityNumberError')
  }
  const result = { ...form.options }
  if (form.maxOutputTokens.trim()) result.maxOutputTokens = Number(form.maxOutputTokens)
  else delete result.maxOutputTokens
  if (form.outputTokenLimit.trim()) result.outputTokenLimit = Number(form.outputTokenLimit)
  else delete result.outputTokenLimit
  return Object.keys(result).length > 0 ? result : undefined
}

/** Keep the local prompt choice and budget when switching away from an OpenAI format. */
export function parseAnthropicBudgetForm(form: RequestCompatibilityForm): RequestCompatibility | undefined {
  if (invalidCompatibilityNumber(form.maxOutputTokens)) {
    throw new Error('settings.providers.compatibilityNumberError')
  }
  return pickOutputBudget({
    ...form.options,
    maxOutputTokens: form.maxOutputTokens.trim() ? Number(form.maxOutputTokens) : undefined,
  })
}

/** Same reduction as parseAnthropicBudgetForm, for an already-parsed object
 *  coming from the raw Settings JSON editor rather than the form controls. */
export function pickOutputBudget(value: RequestCompatibility | undefined): RequestCompatibility | undefined {
  const picked = Object.entries(value ?? {}).filter(([key, option]) =>
    (key === 'maxOutputTokens' && option !== undefined) || (key === 'omitClientIdentity' && option === true),
  )
  return picked.length ? Object.fromEntries(picked) : undefined
}

export function readCompatibilityJson(value: unknown): RequestCompatibility | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('settings.providers.compatibilityJsonError')
  const result = value as RequestCompatibility
  if (result.omitClientIdentity !== undefined && typeof result.omitClientIdentity !== 'boolean') {
    throw new Error('settings.providers.compatibilityJsonError')
  }
  for (const key of ['maxOutputTokens', 'outputTokenLimit'] as const) {
    const number = result[key]
    if (number !== undefined && (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0)) {
      throw new Error('settings.providers.compatibilityNumberError')
    }
  }
  if (result.serviceTier !== undefined && !['auto', 'default', 'flex', 'priority'].includes(result.serviceTier)) {
    throw new Error('settings.providers.compatibilityJsonError')
  }
  if (result.outputTokenField !== undefined && !['auto', 'max_tokens', 'max_completion_tokens', 'omit'].includes(result.outputTokenField)) {
    throw new Error('settings.providers.compatibilityJsonError')
  }
  for (const key of COMPATIBILITY_CAPABILITIES) {
    if (result[key] !== undefined && !['auto', 'supported', 'unsupported'].includes(result[key])) throw new Error('settings.providers.compatibilityJsonError')
  }
  return Object.keys(result).length > 0 ? { ...result } : undefined
}

/** The top-level object belongs to the provider editor, not global settings. */
export function writeCompatibilityJson(
  settings: Record<string, unknown>,
  value: RequestCompatibility | undefined,
): Record<string, unknown> {
  const result = { ...settings }
  const env = settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
    ? { ...settings.env as Record<string, unknown> } : {}
  // The server derives the policy from the saved provider and its model routes.
  delete env.CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY
  if (value) result.requestCompatibility = value
  else delete result.requestCompatibility
  if (value?.maxOutputTokens !== undefined) env[PROVIDER_OUTPUT_BUDGET_ENV_KEY] = String(value.maxOutputTokens)
  else delete env[PROVIDER_OUTPUT_BUDGET_ENV_KEY]
  result.env = env
  return result
}

export function readCompatibilityEditorJson(
  settings: Record<string, unknown>,
  previousRaw: string,
): RequestCompatibility | undefined {
  let previous: Record<string, unknown> = {}
  try { previous = JSON.parse(previousRaw) } catch { /* The previous edit can be incomplete JSON. */ }
  const value = readCompatibilityJson(settings.requestCompatibility)
  // An explicit edit/removal of the provider object takes precedence over its
  // mirrored budget environment variable, including resetting the whole panel.
  if (JSON.stringify(settings.requestCompatibility) !== JSON.stringify(previous.requestCompatibility)) return value
  const env = settings.env as Record<string, unknown> | undefined
  const previousEnv = previous.env as Record<string, unknown> | undefined
  const budget = env?.[PROVIDER_OUTPUT_BUDGET_ENV_KEY]
  if (budget === previousEnv?.[PROVIDER_OUTPUT_BUDGET_ENV_KEY]) return value
  const next = { ...value }
  if (budget === undefined || (typeof budget === 'string' && !budget.trim())) delete next.maxOutputTokens
  else {
    if (typeof budget !== 'string' || invalidCompatibilityNumber(budget)) throw new Error('settings.providers.compatibilityNumberError')
    next.maxOutputTokens = Number(budget)
  }
  return Object.keys(next).length ? next : undefined
}
