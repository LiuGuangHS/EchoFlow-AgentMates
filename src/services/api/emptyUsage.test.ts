import { describe, expect, test } from 'bun:test'
import { calculateUSDCost } from '../../utils/modelCost.js'
import { EMPTY_USAGE, normalizeUsage, reportedCost, usageCostCurrency } from './emptyUsage.js'

test('a bare cost is USD only on the trusted API base or inference endpoints', () => {
  for (const path of ['/api', '/api/v1/', '/api/v1/messages', '/api/v1/chat/completions', '/api/v1/responses?route=west']) {
    expect(usageCostCurrency('https://openrouter.ai' + path)).toBe('USD')
  }
  for (const endpoint of [
    undefined, 'invalid', 'http://openrouter.ai/api', 'https://openrouter.ai:444/api',
    'https://user@openrouter.ai/api', 'https://openrouter.ai/api/v1/models',
    'https://openrouter.ai/relay/api/v1/messages', 'https://openrouter.ai/api/v1/responses/other',
  ]) {
    expect(usageCostCurrency(endpoint)).toBeUndefined()
  }
})

test('explicit units take precedence and ambiguous receipts cannot fall back to a guessed currency', () => {
  expect(reportedCost({ cost: 0 }, 'USD')).toEqual({ amount: 0, currency: 'USD' })
  expect(reportedCost({ cost: 1, currency: 'xyz' }, 'USD')).toEqual({ amount: 1, currency: 'XYZ' })
  expect(reportedCost({ cost: 1, currency: 'unknown' }, 'USD')).toBeUndefined()
  expect(reportedCost({ cost: 1, currency: 'usd', cost_usd: 0 })).toBeUndefined()
  expect(reportedCost({ cost: 1, currency: 'EUR', cost_usd: 1 })).toBeUndefined()
  expect(reportedCost({ cost: { amount: 1 } }, 'USD')).toBeUndefined()
  expect(reportedCost({ cost: Number.MAX_SAFE_INTEGER + 1, currency: 'USD' })).toBeUndefined()
})

describe('normalizeUsage', () => {
  test('fills missing provider usage with zero-valued usage', () => {
    expect(normalizeUsage(undefined)).toEqual(EMPTY_USAGE)
  })

  test('preserves reported token fields while defaulting missing nested fields', () => {
    expect(
      normalizeUsage({
        input_tokens: 12,
        output_tokens: 5,
        cache_read_input_tokens: 3,
      }),
    ).toEqual({
      ...EMPTY_USAGE,
      input_tokens: 12,
      output_tokens: 5,
      cache_read_input_tokens: 3,
    })
  })

  test('keeps cost calculation safe for provider responses without usage', () => {
    expect(() =>
      calculateUSDCost('anthropic/claude-opus-4.7', normalizeUsage(undefined)),
    ).not.toThrow()
  })

  test('preserves measured zero and the reported unit alongside legacy usage fields', () => {
    const legacy = {
      ...EMPTY_USAGE, input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 60,
      cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
      output_tokens_details: { thinking_tokens: 5 },
    }
    const tokens = { ...legacy, cache_creation_input_tokens: 300 }
    for (const [receipt, amount, currency] of [
      [{ cost_usd: 0 }, 0, 'USD'],
      [{ cost: 0, currency: 'CNY' }, 0, 'CNY'],
      [{ cost: 0.0028, currency: 'cad' }, 0.0028, 'CAD'],
      [{ cost: { amount: 4, currency: 'JPY', private: true } }, 4, 'JPY'],
    ] as const) {
      expect(normalizeUsage({ ...legacy, ...receipt })).toEqual({ ...tokens, cost: { amount, currency } })
    }
    expect(normalizeUsage(legacy)).toEqual(tokens)
    expect(legacy.cache_creation_input_tokens).toBe(0)
  })

  test('missing, malformed or conflicting receipts leave the unit and amount unknown', () => {
    for (const invalid of [
      { cost: 82 }, { cost: null, currency: 'USD' }, { cost_usd: -1 },
      { cost_usd: Infinity }, { cost_usd: '0.00' }, { cost_usd: NaN },
      { cost: { amount: 1, currency: 'US$' } }, { cost: 1, currency: 'CREDITS' },
      { cost: 4, currency: 'JPY', cost_usd: 4 }, { cost: { amount: 2 }, currency: 'EUR' },
      { total_cost_usd: 7 }, { cost_details: { upstream_inference_cost: 3 } },
    ]) {
      expect(normalizeUsage({ input_tokens: 5, ...invalid })).toEqual({ ...EMPTY_USAGE, input_tokens: 5 })
    }
  })

  test('recovers the cache write count and cost of a fallback with duration buckets only', () => {
    const usage = {
      ...EMPTY_USAGE, input_tokens: 100, output_tokens: 20,
      cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
    }
    expect(normalizeUsage(usage).cache_creation_input_tokens).toBe(300)
    expect(normalizeUsage({ ...usage, cache_creation_input_tokens: 500 }).cache_creation_input_tokens).toBe(500)
    expect(calculateUSDCost('claude-sonnet-4-6', usage)).toBeCloseTo(0.001725, 10)
    expect(usage.cache_creation_input_tokens).toBe(0)
  })
})
