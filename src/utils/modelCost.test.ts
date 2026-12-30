import { describe, expect, test } from 'bun:test'
import { addCosts, calculateCostFromTokens, calculateUSDCost, displayCosts, getModelPricingString } from './modelCost.js'

test('an unsafe reported currency total never becomes a quote or an explicit zero', () => {
  const totals = { costUSD: 0, reportedCosts: { XYZ: Number.MAX_SAFE_INTEGER, USD: 0 } }
  addCosts(totals, { costUSD: 0.25, reportedCosts: { XYZ: 1 } })
  expect(totals.costUSD).toBe(0.25)
  expect(displayCosts(totals)).toEqual({ costDisplay: 'n/a' })
  for (const amount of [Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, -1]) {
    expect(displayCosts({ costUSD: 0, reportedCosts: { CAD: amount } })).toEqual({ costDisplay: 'n/a' })
    expect(displayCosts({ costUSD: 0, reportedCosts: { USD: 0 }, estimatedCostUSD: amount }))
      .toEqual({ costDisplay: 'n/a' })
  }
  expect(displayCosts({ costUSD: 0, reportedCosts: { XYZ: 0 } }))
    .toEqual({ costKind: 'reported', costDisplay: '0 XYZ' })
  expect(displayCosts({ costUSD: 0, reportedCosts: { CAD: Number.MAX_SAFE_INTEGER } }))
    .toEqual({ costKind: 'reported', costDisplay: `${Number.MAX_SAFE_INTEGER} CAD` })
})

describe('Fable 5.1 query costs', () => {
  const cacheReads = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 1_000_000,
    cacheCreationInputTokens: 0,
  }

  test('charges $0.25 per million cached tokens for Fable 5.1', () => {
    for (const model of [
      'claude-fable-5-1',
      'claude-fable-5-1[1m]',
      'us.anthropic.claude-fable-5-1-v1:0',
    ]) {
      expect(calculateCostFromTokens(model, cacheReads)).toBe(0.25)
    }
    expect(calculateCostFromTokens('claude-fable-5', cacheReads)).toBe(1)
  })

  test('keeps input, output and cache-write pricing at the published rates', () => {
    expect(calculateCostFromTokens('claude-fable-5-1', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
    })).toBe(72.75)
    expect(getModelPricingString('claude-fable-5-1')).toBe('$10/$50 per Mtok')
  })
})

describe('Fable 5.2 query estimates', () => {
  test('prices fast mode independently from standard estimates', () => {
    expect(calculateCostFromTokens('claude-fable-5-2', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
    })).toBe(58.2)
    const usage = {
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
      speed: 'fast',
    } as Parameters<typeof calculateUSDCost>[1]
    expect(calculateUSDCost('anthropic.claude-fable-5-2', usage)).toBe(96.4)
    expect(getModelPricingString('claude-fable-5-2')).toBe('$8/$40 per Mtok')
  })
})
