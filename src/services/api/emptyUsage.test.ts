import { describe, expect, test } from 'bun:test'
import { calculateUSDCost } from '../../utils/modelCost.js'
import { EMPTY_USAGE, normalizeUsage } from './emptyUsage.js'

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
