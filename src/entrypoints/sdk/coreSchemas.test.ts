import { expect, test } from 'bun:test'
import { makeResultMessage } from '../../bridge/bridgeMessaging.js'
import { normalizeUsage } from '../../services/api/emptyUsage.js'
import { ModelUsageSchema, SDKResultMessageSchema } from './coreSchemas.js'
import type { ModelUsage, SDKResultMessage } from './coreTypes.js'

const legacy: ModelUsage = {
  inputTokens: 8, outputTokens: 3, cacheReadInputTokens: 2, cacheCreationInputTokens: 1,
  webSearchRequests: 0, costUSD: 0.125, contextWindow: 200_000, maxOutputTokens: 8192,
}

test('SDK results keep reported currencies separate from estimates and unavailable prices', () => {
  const { result, ...base } = makeResultMessage('usage-fixture')
  const envelope = {
    ...base,
    total_cost_usd: 0.25,
    usage: normalizeUsage({ input_tokens: 8, cost: 0, currency: 'cad' }),
    modelUsage: {
      legacy,
      combined: {
        ...legacy, reportedCosts: { EUR: 1.5, USD: 0, CAD: 0 }, estimatedCostUSD: 0.125, costUnavailable: true,
      },
      free: { ...legacy, costUSD: 0, reportedCosts: { JPY: 0 }, estimatedCostUSD: 0, costUnavailable: false },
      unknown: { ...legacy, costUSD: 0, costUnavailable: true },
    },
  }
  const frames: SDKResultMessage[] = [
    { ...envelope, result },
    { ...envelope, subtype: 'error_max_turns', is_error: true, errors: ['Turn limit'] },
  ]
  for (const frame of frames) {
    expect(SDKResultMessageSchema().parse(frame)).toEqual(frame)
  }
  expect(ModelUsageSchema().parse(legacy)).toEqual(legacy)
})

test('model usage rejects malformed currency codes, amounts and price flags', () => {
  for (const fields of [
    { reportedCosts: { usd: 1 } }, { reportedCosts: { CREDITS: 1 } },
    { reportedCosts: { USD: 0, EUR: -1 } }, { reportedCosts: { CAD: '0' } },
    { reportedCosts: { JPY: Infinity } }, { estimatedCostUSD: -1 }, { estimatedCostUSD: NaN },
    { costUnavailable: 'false' },
  ]) {
    expect(ModelUsageSchema().safeParse({ ...legacy, ...fields }).success).toBe(false)
  }
})
