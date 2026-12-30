import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { ReportedCost } from '../../services/api/emptyUsage.js'

export type { ReportedCost }

// normalizeUsage fills in counters and defaults. A missing credit decision or
// output breakdown has no equivalent zero value.
export type NonNullableUsage = {
  [K in keyof BetaUsage]: K extends 'fallback_credit' | 'output_tokens_details'
    ? BetaUsage[K]
    : NonNullable<BetaUsage[K]>
} & { cost?: ReportedCost }

export const EMPTY_USAGE: Readonly<NonNullableUsage> = {
  input_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 0,
  output_tokens_details: null,
  fallback_credit: null,
  server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
  service_tier: 'standard',
  cache_creation: {
    ephemeral_1h_input_tokens: 0,
    ephemeral_5m_input_tokens: 0,
  },
  inference_geo: '',
  iterations: [],
  speed: 'standard',
}
