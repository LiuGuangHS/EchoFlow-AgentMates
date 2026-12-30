/**
 * Usage mapping: OpenAI-compatible → Anthropic Messages semantics.
 * Derived from cc-switch (https://github.com/farion1231/cc-switch)
 * Original work by Jason Young, MIT License
 */

import { reportedCost, validUsageCount, type ReportedCost } from '../../../services/api/emptyUsage.js'
import type { AnthropicResponse, OpenAICompatibleUsage } from './types.js'

export type UsageSnapshot = Omit<OpenAICompatibleUsage, 'cost' | 'currency' | 'cost_usd'> & {
  cost?: ReportedCost
}

/**
 * Stream reports are cumulative snapshots. Merge raw counts before deriving
 * missing totals or subtracting any inclusive cache hits.
 */
export function mergeUsage(
  previous: UsageSnapshot | undefined,
  report: OpenAICompatibleUsage | null | undefined,
  costCurrency?: 'USD',
): UsageSnapshot | undefined {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return previous
  const next: UsageSnapshot = {}
  const cost = reportedCost(report, costCurrency)
  if (cost) next.cost = cost
  for (const key of [
    'input_tokens', 'prompt_tokens', 'output_tokens', 'completion_tokens', 'total_tokens',
    'cache_read_input_tokens', 'cache_creation_input_tokens', 'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens',
  ] as const) {
    const count = report[key]
    if (validUsageCount(count)) next[key] = count
  }
  for (const key of ['input_tokens_details', 'prompt_tokens_details'] as const) {
    const cached = report[key]?.cached_tokens
    if (validUsageCount(cached)) next[key] = { cached_tokens: cached }
  }

  // Responses aliases win within a report, but cannot shadow a later Chat update.
  const merged = { ...previous, ...next }
  if (next.prompt_tokens !== undefined && next.input_tokens === undefined) delete merged.input_tokens
  if (next.completion_tokens !== undefined && next.output_tokens === undefined) delete merged.output_tokens
  if (next.prompt_tokens_details && !next.input_tokens_details) delete merged.input_tokens_details
  return merged
}

export function openaiUsageToAnthropic(
  usage: OpenAICompatibleUsage | null | undefined,
  costCurrency?: 'USD',
): AnthropicResponse['usage'] {
  return usageSnapshotToAnthropic(mergeUsage(undefined, usage, costCurrency))
}

/**
 * Map an OpenAI-compatible usage object to Anthropic usage.
 *
 * Direct Anthropic-style cache fields normally use exclusive input semantics.
 * Nested cache details and prompt cache hits are included in input/prompt.
 * They describe the same reads, so use only one breakdown.
 *
 * Exception (#1516): some openai_chat relays return OpenAI-shaped usage
 * (`prompt_tokens` already includes cache hits) and also copy the hit count into
 * a top-level `cache_read_input_tokens`. Treating that field as proof of
 * exclusive semantics counts the hit twice (input and cache_read) and pins the
 * cache hit rate near 50%. Such a payload is read as inclusive when ALL of:
 *   - there is no `input_tokens` (an Anthropic-named input is exclusive),
 *   - the read fits inside the reported prompt or its fallback derived
 *     from the total or the cache split,
 *   - `total_tokens`, when present, does not already include the cache count on
 *     top of prompt + completion (that would be exclusive accounting).
 * Then input_tokens = prompt_tokens - cache_read_input_tokens and cache_read is
 * kept as reported. `cache_creation_input_tokens` is NOT deducted from the
 * prompt: there is no evidence about whether relays include it, so it keeps the
 * previous behavior.
 *
 * Limitation: this cannot be proven from the numbers alone. A relay that really
 * reports a `prompt_tokens` excluding cache hits, with a total that also omits
 * them, would have its input_tokens underestimated. No such relay is known, and
 * the effect is limited to usage/cache-hit statistics display.
 */
export function usageSnapshotToAnthropic(usage: UsageSnapshot | undefined): AnthropicResponse['usage'] {
  if (!usage) return { input_tokens: 0, output_tokens: 0 }

  const total = usage.total_tokens
  const hits = usage.prompt_cache_hit_tokens
  const misses = usage.prompt_cache_miss_tokens
  let input = usage.input_tokens ?? usage.prompt_tokens
  let output = usage.output_tokens ?? usage.completion_tokens

  // Independent totals take precedence over a stale or partial cache split.
  if (total !== undefined && input === undefined && output !== undefined) {
    input = Math.max(0, total - output)
  }
  if (input === undefined && hits !== undefined && misses !== undefined) {
    const prompt = hits + misses
    if (validUsageCount(prompt) && (total === undefined || prompt <= total)) input = prompt
  }
  if (total !== undefined && output === undefined && input !== undefined) {
    output = Math.max(0, total - input)
  }

  // A total-only context anchor also includes output. Never derive cache hits
  // from misses against that fallback.
  const cacheHits = hits ?? (input !== undefined && misses !== undefined ? input - misses : 0)
  input ??= total ?? 0
  output ??= 0

  const directCacheRead = usage.cache_read_input_tokens
  const directCacheCreation = usage.cache_creation_input_tokens
  const hasDirectCacheUsage =
    (directCacheRead ?? 0) > 0 || (directCacheCreation ?? 0) > 0
  const nestedCacheRead = usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens
  const promptCacheRead = cacheHits >= 0 && cacheHits <= input &&
    (misses === undefined || cacheHits + misses === input) ? cacheHits : 0

  // OpenAI-shaped prompt_tokens with a redundant direct cache_read (#1516):
  // see the function comment. Only the cache_read count is deducted.
  const directCacheReadIsInclusive =
    usage.input_tokens === undefined &&
    directCacheRead !== undefined && directCacheRead > 0 &&
    directCacheRead <= input &&
    !(
      total !== undefined &&
      (total === input + output + directCacheRead ||
        total ===
          input + output + directCacheRead + (directCacheCreation ?? 0))
    )

  // Positive direct cache_* fields otherwise use Anthropic's exclusive-input
  // semantics. Some Chat gateways include zero placeholders alongside real
  // nested counts; those placeholders must not suppress the nested cache hit
  // accounting. Nested OpenAI details are inclusive in input/prompt and must be
  // subtracted. Cap malformed nested cache counts at the reported input to
  // preserve totals.
  const cacheRead = hasDirectCacheUsage
    ? (directCacheRead ?? 0)
    : Math.min(nestedCacheRead ?? promptCacheRead, input)
  const cacheCreation = directCacheCreation ?? 0
  const nonCacheInput =
    directCacheReadIsInclusive || !hasDirectCacheUsage
      ? Math.max(0, input - cacheRead)
      : input

  return {
    input_tokens: nonCacheInput,
    output_tokens: output,
    ...(cacheRead > 0 && { cache_read_input_tokens: cacheRead }),
    ...(cacheCreation > 0 && { cache_creation_input_tokens: cacheCreation }),
    ...(usage.cost && { cost: usage.cost }),
  }
}
