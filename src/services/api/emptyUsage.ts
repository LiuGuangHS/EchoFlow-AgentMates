import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { feature } from 'bun:bundle'
import { EMPTY_USAGE, type NonNullableUsage } from '../../entrypoints/sdk/sdkUtilityTypes.js'

export { EMPTY_USAGE }

export type ReportedCost = { amount: number; currency: string }
export const USAGE_COST_CURRENCY_HEADER = 'x-agentmates-usage-cost-currency'

// Only the OpenRouter API defines an unqualified usage.cost in USD credits.
export function usageCostCurrency(endpoint: string | undefined): 'USD' | undefined {
  const url = URL.parse(endpoint ?? '')
  if (!url || url.origin !== 'https://openrouter.ai' || url.username || url.password) return
  if (/^\/api(?:\/v1(?:\/messages|\/chat\/completions|\/responses)?)?\/?$/.test(url.pathname)) return 'USD'
}

export function validCostAmount(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER
}

// Resolve each receipt on its own. A later currency-only frame cannot supply
// the unit for an earlier amount.
export function reportedCost(usage: unknown, defaultCurrency?: 'USD'): ReportedCost | undefined {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return
  const { cost, cost_usd, currency } = usage as Record<string, unknown>
  const nested = cost && typeof cost === 'object' ? cost as Record<string, unknown> : undefined
  const amount = nested ? nested.amount : cost
  const unit = nested ? nested.currency : currency ?? defaultCurrency
  if (cost_usd != null) {
    if (!validCostAmount(cost_usd) || (cost != null && amount !== cost_usd)) return
    if (unit != null && (typeof unit !== 'string' || unit.toUpperCase() !== 'USD')) return
    return { amount: cost_usd, currency: 'USD' }
  }
  if (!validCostAmount(amount) || typeof unit !== 'string' || !/^[a-zA-Z]{3}$/.test(unit)) return
  return { amount, currency: unit.toUpperCase() }
}

export function validUsageCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function usageCount(value: unknown): number {
  return validUsageCount(value) ? value : 0
}

// This extension is absent from the SDK. Preserve the difference between a
// missing field and a reported zero without including it in external builds.
export function getCacheDeletedInputTokens(usage: unknown): number | undefined {
  if (
    feature('CACHED_MICROCOMPACT') &&
    usage !== null && typeof usage === 'object' &&
    'cache_deleted_input_tokens' in usage
  ) {
    return usageCount(usage.cache_deleted_input_tokens)
  }
}

type CacheUsage = {
  cache_creation_input_tokens?: number | null
  cache_creation?: Partial<NonNullableUsage['cache_creation']> | null
}

// Duration buckets can be absent, partial or zero-filled alongside a provider
// total. Both describe the same writes. A zero total may itself be a default.
export function cacheCreationTokens(usage?: CacheUsage | null): number {
  const total = usageCount(usage?.cache_creation_input_tokens)
  if (total > 0) return total
  const split = usage?.cache_creation
  const short = usageCount(split?.ephemeral_5m_input_tokens)
  const long = usageCount(split?.ephemeral_1h_input_tokens)
  return usageCount(short + long)
}

export function contextCacheCreationTokens(usage: CacheUsage & {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number | null
}): number {
  // A compacted transcript can retain the old duration buckets after the
  // four flat counters have been cleared to invalidate its context anchor.
  if (usage.input_tokens === 0 && usage.output_tokens === 0 &&
      usage.cache_read_input_tokens === 0 && usage.cache_creation_input_tokens === 0) return 0
  return cacheCreationTokens(usage)
}

/**
 * Some Anthropic-compatible providers omit usage in successful fallback
 * responses. Normalize at the provider boundary so transcript writes and cost
 * tracking can stay total-order safe instead of crashing on missing token fields.
 */
export function normalizeUsage(
  usage: (Partial<BetaUsage> & {
    cost?: unknown
    cost_usd?: unknown
    currency?: unknown
    cache_deleted_input_tokens?: unknown
  }) | null | undefined,
): NonNullableUsage {
  const cost = reportedCost(usage)
  const deleted = getCacheDeletedInputTokens(usage)
  return {
    ...(cost && { cost }),
    ...(feature('CACHED_MICROCOMPACT') && deleted !== undefined
      ? { cache_deleted_input_tokens: deleted }
      : {}),
    input_tokens: usage?.input_tokens ?? EMPTY_USAGE.input_tokens,
    cache_creation_input_tokens: cacheCreationTokens(usage),
    cache_read_input_tokens:
      usage?.cache_read_input_tokens ?? EMPTY_USAGE.cache_read_input_tokens,
    output_tokens: usage?.output_tokens ?? EMPTY_USAGE.output_tokens,
    output_tokens_details:
      usage?.output_tokens_details ?? EMPTY_USAGE.output_tokens_details,
    fallback_credit: usage?.fallback_credit ?? EMPTY_USAGE.fallback_credit,
    server_tool_use: {
      web_search_requests:
        usage?.server_tool_use?.web_search_requests ??
        EMPTY_USAGE.server_tool_use.web_search_requests,
      web_fetch_requests:
        usage?.server_tool_use?.web_fetch_requests ??
        EMPTY_USAGE.server_tool_use.web_fetch_requests,
    },
    service_tier: usage?.service_tier ?? EMPTY_USAGE.service_tier,
    cache_creation: {
      ephemeral_1h_input_tokens:
        usage?.cache_creation?.ephemeral_1h_input_tokens ??
        EMPTY_USAGE.cache_creation.ephemeral_1h_input_tokens,
      ephemeral_5m_input_tokens:
        usage?.cache_creation?.ephemeral_5m_input_tokens ??
        EMPTY_USAGE.cache_creation.ephemeral_5m_input_tokens,
    },
    inference_geo: usage?.inference_geo ?? EMPTY_USAGE.inference_geo,
    iterations: usage?.iterations ?? [],
    speed: usage?.speed ?? EMPTY_USAGE.speed,
  }
}
