import { describe, expect, it } from 'bun:test'
import { normalizeUsage } from '../services/api/emptyUsage.js'
import { ALL_MODEL_CONFIGS } from './model/configs.js'
import { firstPartyNameToCanonical } from './model/model.js'
import { MODEL_COSTS, calculateUSDCost, getModelPricingString } from './modelCost.js'
import { estimateCostUSD, resolveModelCosts } from './usageAccounting.js'

// All provider forms registered by the app must select the same rate in the
// live request, after resume, and when rebuilding activity from a transcript.
const claudeModels = Object.entries(ALL_MODEL_CONFIGS).filter(([, config]) =>
  config.firstParty.startsWith('claude-'),
)

describe('Claude model pricing tables', () => {
  it.each(claudeModels)('%s is priced identically in every registered form', (_key, config) => {
    const canonical = firstPartyNameToCanonical(config.firstParty)
    expect(MODEL_COSTS[canonical]).toBeDefined()
    for (const model of Object.values(config)) {
      expect(resolveModelCosts(model)).toEqual(MODEL_COSTS[canonical]!)
      expect(getModelPricingString(model)).toEqual(getModelPricingString(config.firstParty))
    }
  })

  it.each([
    ['claude-opus-5-5', 48, 24],
    ['anthropic/claude-opus-5.5', 48, 24],
    ['claude-opus-5', 60, 30],
    ['eu.anthropic.claude-opus-4-8-v1:0', 60, 30],
    ['claude-opus-4-7', 180, 30],
    ['claude-opus-4-6', 30, 30],
    ['claude-fable-5-2@20261211', 96, 48],
    ['claude-sonnet-5-5', 12, 12],
  ] as const)('%s uses the speed recorded by the request', (model, fast, standard) => {
    for (const speed of ['fast', 'standard'] as const) {
      const expected = speed === 'fast' ? fast : standard
      const usage = normalizeUsage({ input_tokens: 1_000_000, output_tokens: 1_000_000, speed })
      expect(calculateUSDCost(model, usage)).toBe(expected)
      expect(estimateCostUSD(model, {
        inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
        cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      }, speed)).toBe(expected)
    }
  })

  it.each([
    'vendor-claude-opus-5-proxy', 'claude-fable-5-3', 'claude-sonnet-5-9',
    'claude-opus-4-8-new-model', 'claude-opus-5.8', 'constructor',
  ])('does not borrow an estimate for %s from a shorter or embedded model name', model => {
    expect(resolveModelCosts(model, 'fast')).toBeNull()
    expect(getModelPricingString(model)).toBeUndefined()
  })

  // https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-09-29), $ per MTok.
  it.each([
    ['claude-fable-5-2', 8, 40, 0.2],
    ['claude-fable-5-1', 10, 50, 0.25],
    ['claude-fable-5', 10, 50, 1],
    ['claude-opus-5-5', 4, 20, 0.2],
    ['claude-opus-5', 5, 25, 0.5],
    ['claude-opus-4-8', 5, 25, 0.5],
    ['claude-sonnet-5-5', 2, 10, 0.2],
    ['claude-sonnet-5', 2, 10, 0.2],
    ['claude-sonnet-4-6', 3, 15, 0.3],
    ['claude-haiku-5-5', 0.1, 0.5, 0.01],
    ['claude-haiku-4-5', 1, 5, 0.1],
  ])('%s matches the published input/output/cache-read prices', (model, input, output, cacheRead) => {
    for (const costs of [MODEL_COSTS[firstPartyNameToCanonical(model)], resolveModelCosts(model)]) {
      expect(costs).toMatchObject({
        inputTokens: input,
        outputTokens: output,
        promptCacheReadTokens: cacheRead,
      })
    }
  })
})
