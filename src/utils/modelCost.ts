import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from 'src/services/analytics/index.js'
import { logEvent } from 'src/services/analytics/index.js'
import { setHasUnknownModelCost } from '../bootstrap/state.js'
import { cacheCreationTokens, reportedCost, validCostAmount } from '../services/api/emptyUsage.js'
import { isFastModeEnabled } from './fastMode.js'
import {
  CLAUDE_3_5_HAIKU_CONFIG,
  CLAUDE_3_5_V2_SONNET_CONFIG,
  CLAUDE_3_7_SONNET_CONFIG,
  CLAUDE_FABLE_5_CONFIG,
  CLAUDE_FABLE_5_1_CONFIG,
  CLAUDE_FABLE_5_2_CONFIG,
  CLAUDE_HAIKU_4_5_CONFIG,
  CLAUDE_HAIKU_5_5_CONFIG,
  CLAUDE_OPUS_4_1_CONFIG,
  CLAUDE_OPUS_4_5_CONFIG,
  CLAUDE_OPUS_4_6_CONFIG,
  CLAUDE_OPUS_4_8_CONFIG,
  CLAUDE_OPUS_4_CONFIG,
  CLAUDE_OPUS_5_5_CONFIG,
  CLAUDE_OPUS_5_CONFIG,
  CLAUDE_SONNET_4_5_CONFIG,
  CLAUDE_SONNET_4_6_CONFIG,
  CLAUDE_SONNET_4_CONFIG,
  CLAUDE_SONNET_5_5_CONFIG,
  CLAUDE_SONNET_5_CONFIG,
} from './model/configs.js'
import {
  firstPartyNameToCanonical,
  getDefaultMainLoopModelSetting,
  type ModelShortName,
} from './model/model.js'
import { resolveOverriddenModel } from './model/modelStrings.js'

// @see https://platform.claude.com/docs/en/about-claude/pricing
export type ModelCosts = {
  inputTokens: number
  outputTokens: number
  promptCacheWriteTokens: number
  promptCacheReadTokens: number
  webSearchRequests: number
}

// Pricing tier for Sonnet 4.x and earlier: $3 input / $15 output per Mtok
export const COST_TIER_3_15 = {
  inputTokens: 3,
  outputTokens: 15,
  promptCacheWriteTokens: 3.75,
  promptCacheReadTokens: 0.3,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Sonnet 5 and Sonnet 5.5: $2 input / $10 output per Mtok.
// Sonnet 5 launched at this price as introductory pricing; Anthropic made it the
// standard price and cancelled the announced $3/$15 increase, so do not restore it.
export const COST_TIER_2_10 = {
  inputTokens: 2,
  outputTokens: 10,
  promptCacheWriteTokens: 2.5,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Opus 4/4.1: $15 input / $75 output per Mtok
export const COST_TIER_15_75 = {
  inputTokens: 15,
  outputTokens: 75,
  promptCacheWriteTokens: 18.75,
  promptCacheReadTokens: 1.5,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Opus 4.5: $5 input / $25 output per Mtok
export const COST_TIER_5_25 = {
  inputTokens: 5,
  outputTokens: 25,
  promptCacheWriteTokens: 6.25,
  promptCacheReadTokens: 0.5,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Fable 5: $10 input / $50 output per Mtok
export const COST_TIER_10_50 = {
  inputTokens: 10,
  outputTokens: 50,
  promptCacheWriteTokens: 12.5,
  promptCacheReadTokens: 1,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Fable 5.1 keeps Fable 5 input/output pricing but reduces cache reads by 75%.
export const COST_FABLE_51 = {
  ...COST_TIER_10_50,
  promptCacheReadTokens: 0.25,
} as const satisfies ModelCosts

export const COST_FABLE_52 = {
  inputTokens: 8,
  outputTokens: 40,
  promptCacheWriteTokens: 10,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

export const COST_FABLE_52_FAST = {
  inputTokens: 16,
  outputTokens: 80,
  promptCacheWriteTokens: 20,
  promptCacheReadTokens: 0.4,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Opus 5.5 standard pricing from the official Claude Code model catalog.
export const COST_OPUS_55 = {
  inputTokens: 4,
  outputTokens: 20,
  promptCacheWriteTokens: 5,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Opus 5.5 fast mode (research preview): $8 input / $40 output per Mtok, with the cache
// multipliers stacked on top (1.25x writes, 0.05x reads on Opus 5.5).
export const COST_OPUS_55_FAST = {
  inputTokens: 8,
  outputTokens: 40,
  promptCacheWriteTokens: 10,
  promptCacheReadTokens: 0.4,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Fast mode pricing for Opus 4.7: $30 input / $150 output per Mtok
export const COST_TIER_30_150 = {
  inputTokens: 30,
  outputTokens: 150,
  promptCacheWriteTokens: 37.5,
  promptCacheReadTokens: 3,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing for Haiku 3.5: $0.80 input / $4 output per Mtok
export const COST_HAIKU_35 = {
  inputTokens: 0.8,
  outputTokens: 4,
  promptCacheWriteTokens: 1,
  promptCacheReadTokens: 0.08,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing for Haiku 4.5: $1 input / $5 output per Mtok
export const COST_HAIKU_45 = {
  inputTokens: 1,
  outputTokens: 5,
  promptCacheWriteTokens: 1.25,
  promptCacheReadTokens: 0.1,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Haiku 5.5 is priced by prompt length: a request whose prompt (input, cache
// reads and cache writes) is over 100K tokens pays the higher rates throughout.
export const HAIKU_55_LONG_PROMPT_THRESHOLD = 100_000

export const COST_HAIKU_55 = {
  inputTokens: 0.1,
  outputTokens: 0.5,
  promptCacheWriteTokens: 0.125,
  promptCacheReadTokens: 0.01,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

export const COST_HAIKU_55_LONG_PROMPT = {
  inputTokens: 0.5,
  outputTokens: 2.5,
  promptCacheWriteTokens: 0.625,
  promptCacheReadTokens: 0.05,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

/** Rates for one request whose prompt spans `promptTokens`. */
export function getPromptLengthCosts(
  costs: ModelCosts,
  promptTokens: number,
): ModelCosts {
  return costs === COST_HAIKU_55 && promptTokens > HAIKU_55_LONG_PROMPT_THRESHOLD
    ? COST_HAIKU_55_LONG_PROMPT
    : costs
}

const DEFAULT_UNKNOWN_MODEL_COST = COST_TIER_5_25

/**
 * Get the cost tier for Opus 4.7 based on fast mode.
 */
export function getOpus46CostTier(fastMode: boolean): ModelCosts {
  if (isFastModeEnabled() && fastMode) {
    return COST_TIER_30_150
  }
  return COST_TIER_5_25
}

// @[MODEL LAUNCH]: Add a pricing entry for the new model below.
// Costs from https://platform.claude.com/docs/en/about-claude/pricing
// Web search cost: $10 per 1000 requests = $0.01 per request
export const MODEL_COSTS: Record<ModelShortName, ModelCosts> = {
  [firstPartyNameToCanonical(CLAUDE_OPUS_5_5_CONFIG.firstParty)]: COST_OPUS_55,
  [firstPartyNameToCanonical(CLAUDE_OPUS_5_CONFIG.firstParty)]: COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_FABLE_5_1_CONFIG.firstParty)]:
    COST_FABLE_51,
  [firstPartyNameToCanonical(CLAUDE_FABLE_5_2_CONFIG.firstParty)]:
    COST_FABLE_52,
  [firstPartyNameToCanonical(CLAUDE_FABLE_5_CONFIG.firstParty)]:
    COST_TIER_10_50,
  [firstPartyNameToCanonical(CLAUDE_3_5_HAIKU_CONFIG.firstParty)]:
    COST_HAIKU_35,
  [firstPartyNameToCanonical(CLAUDE_HAIKU_5_5_CONFIG.firstParty)]:
    COST_HAIKU_55,
  [firstPartyNameToCanonical(CLAUDE_HAIKU_4_5_CONFIG.firstParty)]:
    COST_HAIKU_45,
  [firstPartyNameToCanonical(CLAUDE_3_5_V2_SONNET_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_3_7_SONNET_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_5_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_6_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_5_5_CONFIG.firstParty)]:
    COST_TIER_2_10,
  [firstPartyNameToCanonical(CLAUDE_SONNET_5_CONFIG.firstParty)]:
    COST_TIER_2_10,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_CONFIG.firstParty)]: COST_TIER_15_75,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_1_CONFIG.firstParty)]:
    COST_TIER_15_75,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_5_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_6_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_8_CONFIG.firstParty)]:
    COST_TIER_5_25,
  // Historical transcripts also include models outside the selectable catalog.
  'claude-opus-4-6': COST_TIER_5_25,
  'claude-mythos-5': COST_TIER_10_50,
  'claude-3-haiku': COST_HAIKU_35,
  'claude-3-opus': COST_TIER_15_75,
}

const FAST_MODEL_COSTS: Record<string, ModelCosts> = {
  'claude-opus-5-5': COST_OPUS_55_FAST,
  'claude-opus-5': COST_TIER_10_50,
  'claude-opus-4-8': COST_TIER_10_50,
  'claude-opus-4-7': COST_TIER_30_150,
  'claude-fable-5-2': COST_FABLE_52_FAST,
}

/**
 * Strip the decorations third-party gateways and dated snapshots add to an otherwise standard
 * model id: `claude-opus-4-8-20260101`, `claude-opus-4-8-r`, `anthropic/claude-sonnet-5`.
 */
export function normalizePricingModelId(model: string): string {
  const trimmed = model.trim().toLowerCase().replace(/\[1m\]$/, '')
  if (!trimmed) return ''
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
    .replace(/^(?:(?:global|us|eu|apac|jp|au)\.)?anthropic\./, '')
    .replace(/^(claude-[a-z]+-\d+)\.(\d+)\b/, '$1-$2')
    .replace(/-(r|thinking|latest)$/, '')
    .replace(/(?:-v\d+(?::\d+)?|[-@]\d{8}){1,2}$/, '')
}

export function knownModelCosts(shortName: string, speed?: string): ModelCosts | undefined {
  if (speed === 'fast' && Object.hasOwn(FAST_MODEL_COSTS, shortName)) {
    return FAST_MODEL_COSTS[shortName]
  }
  return Object.hasOwn(MODEL_COSTS, shortName) ? MODEL_COSTS[shortName] : undefined
}

// Only the live CLI resolves explicit local aliases. Keep unrecognized
// provider IDs distinct even if they contain a familiar model name.
export function getPricingModelName(model: string): string {
  const id = normalizePricingModelId(resolveOverriddenModel(model))
  return knownModelCosts(id) ? id : model
}

/**
 * Calculates the USD cost based on token usage and model cost configuration
 */
function tokensToUSDCost(modelCosts: ModelCosts, usage: Usage): number {
  return (
    (usage.input_tokens / 1_000_000) * modelCosts.inputTokens +
    (usage.output_tokens / 1_000_000) * modelCosts.outputTokens +
    ((usage.cache_read_input_tokens ?? 0) / 1_000_000) *
      modelCosts.promptCacheReadTokens +
    (cacheCreationTokens(usage) / 1_000_000) *
      modelCosts.promptCacheWriteTokens +
    (usage.server_tool_use?.web_search_requests ?? 0) *
      modelCosts.webSearchRequests
  )
}

export function getModelCosts(model: string, usage: Usage, hasReceipt = !!reportedCost(usage)): ModelCosts {
  const shortName = getPricingModelName(model)
  const costs = knownModelCosts(shortName, usage.speed ?? undefined)
  if (!costs) {
    if (!hasReceipt) trackUnknownModelCost(model, shortName)
    return (
      knownModelCosts(getPricingModelName(getDefaultMainLoopModelSetting())) ??
      DEFAULT_UNKNOWN_MODEL_COST
    )
  }
  return getPromptLengthCosts(
    costs,
    usage.input_tokens +
      (usage.cache_read_input_tokens ?? 0) +
      cacheCreationTokens(usage),
  )
}

function trackUnknownModelCost(model: string, shortName: ModelShortName): void {
  logEvent('tengu_unknown_model_cost', {
    model: model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    shortName:
      shortName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  setHasUnknownModelCost()
}

// Keep the numeric USD budget compatible with existing consumers. When a
// request reports a receipt, only its original currency belongs in the UI.
export type CostTotals = {
  costUSD: number
  reportedCosts?: Record<string, number>
  estimatedCostUSD?: number
  costUnavailable?: boolean
}

export type CostDisplay = {
  costKind?: 'reported' | 'estimate' | 'mixed'
  costDisplay: string
}

export function validReportedCosts(value: unknown): value is Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  return entries.length > 0 && entries.every(([unit, amount]) =>
    /^[A-Z]{3}$/.test(unit) && validCostAmount(amount))
}

export function addCosts(total: CostTotals, addition: CostTotals): void {
  if (total.reportedCosts || addition.reportedCosts) {
    // Legacy all-estimate rows stored just costUSD. Once a receipt arrives,
    // keep the estimate portion independent of the budget for non-USD calls.
    const before = total.estimatedCostUSD ?? (total.reportedCosts || total.costUnavailable ? 0 : total.costUSD)
    const extra = addition.estimatedCostUSD ?? (addition.reportedCosts || addition.costUnavailable ? 0 : addition.costUSD)
    if (before + extra > 0) total.estimatedCostUSD = before + extra
    if (addition.reportedCosts) {
      const amounts = total.reportedCosts ??= {}
      for (const [unit, amount] of Object.entries(addition.reportedCosts)) {
        amounts[unit] = (amounts[unit] ?? 0) + amount
        if (!validCostAmount(amounts[unit])) total.costUnavailable = true
      }
    }
  }
  if (addition.costUnavailable) total.costUnavailable = true
  total.costUSD += addition.costUSD
}

export function formatCost(cost: number, maxDecimalPlaces: number = 4): string {
  return `$${cost > 0.5 ? (Math.round(cost * 100) / 100).toFixed(2) : cost.toFixed(maxDecimalPlaces)}`
}

export function displayCosts({ costUSD, reportedCosts, estimatedCostUSD, costUnavailable }: CostTotals): CostDisplay {
  if (costUnavailable || !validCostAmount(costUSD) ||
      (estimatedCostUSD !== undefined && !validCostAmount(estimatedCostUSD))) return { costDisplay: 'n/a' }
  if (reportedCosts === undefined) return { costKind: 'estimate', costDisplay: formatCost(costUSD) }
  if (!validReportedCosts(reportedCosts)) return { costDisplay: 'n/a' }
  const units = Object.keys(reportedCosts).sort((a, b) =>
    a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b),
  )
  const parts = units.map(unit => {
    const amount = reportedCosts[unit]!
    return `${Number.isInteger(amount) ? amount : Number(amount.toPrecision(15))} ${unit}`
  })
  const mixed = estimatedCostUSD !== undefined
  if (mixed) parts.push('~' + formatCost(estimatedCostUSD))
  return { costKind: mixed ? 'mixed' : 'reported', costDisplay: parts.join(' + ') }
}

// Calculate the cost of a query in US dollars.
// If the model's costs are not found, use the default model's costs.
export function calculateUSDCost(resolvedModel: string, usage: Usage): number {
  const cost = reportedCost(usage)
  if (cost?.currency === 'USD') return cost.amount
  // A non-USD receipt stays in its own currency. Existing USD-only budget
  // limits continue to use the token estimate without implying an FX rate.
  const modelCosts = getModelCosts(resolvedModel, usage, !!cost)
  return tokensToUSDCost(modelCosts, usage)
}

/**
 * Calculate cost from raw token counts without requiring a full BetaUsage object.
 * Useful for side queries (e.g. classifier) that track token counts independently.
 */
export function calculateCostFromTokens(
  model: string,
  tokens: {
    inputTokens: number
    outputTokens: number
    cacheReadInputTokens: number
    cacheCreationInputTokens: number
  },
): number {
  const usage: Usage = {
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_read_input_tokens: tokens.cacheReadInputTokens,
    cache_creation_input_tokens: tokens.cacheCreationInputTokens,
  } as Usage
  return calculateUSDCost(model, usage)
}

function formatPrice(price: number): string {
  // Format price: integers without decimals, others with 2 decimal places
  // e.g., 3 -> "$3", 0.8 -> "$0.80", 22.5 -> "$22.50"
  if (Number.isInteger(price)) {
    return `$${price}`
  }
  return `$${price.toFixed(2)}`
}

/**
 * Format model costs as a pricing string for display
 * e.g., "$3/$15 per Mtok"
 */
export function formatModelPricing(costs: ModelCosts): string {
  return `${formatPrice(costs.inputTokens)}/${formatPrice(costs.outputTokens)} per Mtok`
}

/**
 * Get formatted pricing string for a model
 * Accepts either a short name or full model name
 * Returns undefined if model is not found
 */
export function getModelPricingString(model: string): string | undefined {
  const costs = knownModelCosts(getPricingModelName(model))
  if (!costs) return undefined
  return formatModelPricing(costs)
}
