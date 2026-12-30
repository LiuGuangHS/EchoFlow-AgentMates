import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { expect, expectTypeOf, test } from 'bun:test'
import { makeResultMessage } from '../../bridge/bridgeMessaging.js'
import { accumulateUsage, updateUsage } from '../../services/api/claude.js'
import { EMPTY_USAGE, normalizeUsage } from '../../services/api/emptyUsage.js'
import type { NonNullableUsage } from '../agentSdkTypes.js'
import type { ReportedCost } from './sdkUtilityTypes.js'

test('independent results and missing provider usage own their mutable counters', () => {
  const first = makeResultMessage('first').usage
  const second = makeResultMessage('second').usage
  for (const usage of [second, EMPTY_USAGE, normalizeUsage(null)]) {
    expect(first.server_tool_use).not.toBe(usage.server_tool_use)
    expect(first.cache_creation).not.toBe(usage.cache_creation)
    expect(first.iterations).not.toBe(usage.iterations)
  }
  expect(normalizeUsage(null).iterations).not.toBe(EMPTY_USAGE.iterations)
})

test('SDK usage defaults missing counters without inventing provider details', () => {
  const usage: NonNullableUsage = normalizeUsage(null)
  expectTypeOf(usage.cache_read_input_tokens).toEqualTypeOf<number>()
  expectTypeOf(usage.server_tool_use).toEqualTypeOf<NonNullable<BetaUsage['server_tool_use']>>()
  expect(usage).toMatchObject({
    cache_read_input_tokens: 0,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    fallback_credit: null,
    output_tokens_details: null,
  })
  expect(normalizeUsage({ cache_creation: null, server_tool_use: null })).toEqual(usage)
})

test('SDK usage distinguishes a reported zero from a missing price', () => {
  const free: NonNullableUsage = normalizeUsage({ cost: 0, currency: 'eur' })
  expectTypeOf(free.cost).toEqualTypeOf<ReportedCost | undefined>()
  expect(free.cost).toEqual({ amount: 0, currency: 'EUR' })
  expect(normalizeUsage({ input_tokens: 4 }).cost).toBeUndefined()
  expect(EMPTY_USAGE).not.toHaveProperty('cost')
})

test('stream snapshots replace counters and preserve matching provider details', () => {
  const reported: BetaUsage = normalizeUsage({
    input_tokens: 10,
    output_tokens: 4,
    cache_read_input_tokens: 6,
    fallback_credit: { status: { type: 'redeemed' } },
    output_tokens_details: { thinking_tokens: 2 },
  })
  const start = updateUsage(EMPTY_USAGE, reported)
  const tail = updateUsage(start, {
    ...normalizeUsage({ output_tokens: 4 }),
    cache_read_input_tokens: null,
    server_tool_use: null,
  })
  expect(tail).toMatchObject({
    input_tokens: 10,
    cache_read_input_tokens: 6,
    output_tokens: 4,
    fallback_credit: { status: { type: 'redeemed' } },
    output_tokens_details: { thinking_tokens: 2 },
  })
  const changed = updateUsage(tail, normalizeUsage({ output_tokens: 9 }))
  expect(changed.output_tokens).toBe(9)
  expect(changed.output_tokens_details).toBeNull()
})

test('message totals include thinking tokens only in the output breakdown', () => {
  const one = normalizeUsage({
    input_tokens: 5,
    output_tokens: 7,
    cache_read_input_tokens: 3,
    output_tokens_details: { thinking_tokens: 2 },
  })
  const two = normalizeUsage({
    input_tokens: 8,
    output_tokens: 9,
    cache_read_input_tokens: 4,
    output_tokens_details: { thinking_tokens: 3 },
    fallback_credit: { status: { type: 'redeemed' } },
  })
  const total = accumulateUsage(accumulateUsage(EMPTY_USAGE, one), two)
  expect(total).toMatchObject({
    input_tokens: 13,
    output_tokens: 16,
    cache_read_input_tokens: 7,
    output_tokens_details: { thinking_tokens: 5 },
    fallback_credit: { status: { type: 'redeemed' } },
  })
  expect(accumulateUsage(total, EMPTY_USAGE).output_tokens_details).toEqual({ thinking_tokens: 5 })
  const unknown = normalizeUsage({ output_tokens: 1 })
  expect(accumulateUsage(total, unknown).output_tokens_details).toBeNull()
  expect(accumulateUsage(unknown, total).output_tokens_details).toBeNull()
})
