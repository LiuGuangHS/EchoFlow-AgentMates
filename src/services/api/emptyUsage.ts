import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { EMPTY_USAGE, type NonNullableUsage } from '../../entrypoints/sdk/sdkUtilityTypes.js'

export { EMPTY_USAGE }

/**
 * Some Anthropic-compatible providers omit usage in successful fallback
 * responses. Normalize at the provider boundary so transcript writes and cost
 * tracking can stay total-order safe instead of crashing on missing token fields.
 */
export function normalizeUsage(
  usage: Partial<BetaUsage> | null | undefined,
): NonNullableUsage {
  return {
    input_tokens: usage?.input_tokens ?? EMPTY_USAGE.input_tokens,
    cache_creation_input_tokens:
      usage?.cache_creation_input_tokens ??
      EMPTY_USAGE.cache_creation_input_tokens,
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
