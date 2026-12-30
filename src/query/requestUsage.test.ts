import { expect, test } from 'bun:test'
import { normalizeUsage } from '../services/api/emptyUsage.js'
import type { NonNullableUsage } from '../entrypoints/sdk/sdkUtilityTypes.js'
import type { StreamEvent } from '../types/message.js'
import { createAssistantMessage, createSystemStreamingFallbackMessage } from '../utils/messages.js'
import { QueryUsage } from './requestUsage.js'

const request = { type: 'stream_request_start' } as const
const stop = { type: 'stream_event', event: { type: 'message_stop' } } as const

function start(usage: NonNullableUsage): StreamEvent {
  return {
    type: 'stream_event',
    event: {
      type: 'message_start',
      message: {
        id: 'reused', type: 'message', role: 'assistant', model: 'fixture', content: [],
        container: null, context_management: null, diagnostics: null,
        stop_reason: null, stop_sequence: null, stop_details: null, usage,
      },
    },
  }
}

function delta(usage: NonNullableUsage): StreamEvent {
  return {
    type: 'stream_event',
    event: {
      type: 'message_delta', usage, context_management: null,
      delta: { container: null, stop_details: null, stop_reason: null, stop_sequence: null },
    },
  }
}

test('an interrupted opening receipt counts once and retry deltas replace their own snapshot', () => {
  const usage = new QueryUsage('sdk')
  usage.observe(request)
  usage.observe(start(normalizeUsage({ input_tokens: 99 })))
  usage.observe(createSystemStreamingFallbackMessage('stream_retry'))
  usage.observe(start(normalizeUsage({ input_tokens: 7, cost_usd: 0.5 })))
  expect(usage.total).toMatchObject({ input_tokens: 7, cost: { amount: 0.5, currency: 'USD' } })
  usage.observe(createSystemStreamingFallbackMessage('stream_retry'))
  usage.observe(start(normalizeUsage({ input_tokens: 11, cost_usd: 0.5 })))
  const correction = delta(normalizeUsage({ output_tokens: 2, cost_usd: 0.25 }))
  usage.observe(correction)
  usage.observe(correction)
  usage.observe(delta(normalizeUsage({ output_tokens: 5 })))
  usage.observe(stop)
  usage.observe(stop)
  expect(usage.total).toMatchObject({
    input_tokens: 18, output_tokens: 5, cost: { amount: 0.75, currency: 'USD' },
  })
})

test('zero-token requests preserve zero and cannot reset a mixed or incomplete total', () => {
  const usd = normalizeUsage({ cost_usd: 0.125 })
  for (const other of [normalizeUsage({ cost: 0, currency: 'EUR' }), normalizeUsage(null)]) {
    for (const requests of [[other, usd, usd], [usd, other, usd]]) {
      const usage = new QueryUsage('sdk')
      for (const receipt of requests) {
        usage.observe(request)
        usage.onNonStreamingFallbackUsage(receipt)
      }
      expect(usage.total.cost).toBeUndefined()
    }
  }
  const usage = new QueryUsage('fork')
  usage.observe(request)
  usage.onNonStreamingFallbackUsage(normalizeUsage({ cost_usd: 0 }))
  expect(usage.total.cost).toEqual({ amount: 0, currency: 'USD' })
  usage.observe(request)
  usage.onNonStreamingFallbackUsage(usd)
  expect(usage.total.cost).toEqual({ amount: 0.125, currency: 'USD' })
})

test('same-currency receipts exceeding the safe total keep tokens but omit cost', () => {
  const usage = new QueryUsage('sdk')
  const first = normalizeUsage({ input_tokens: 7, cost_usd: Number.MAX_SAFE_INTEGER })
  const second = normalizeUsage({ input_tokens: 3, cost_usd: 1 })
  usage.observe(request)
  usage.onNonStreamingFallbackUsage(first)
  expect(usage.total.cost).toEqual({ amount: Number.MAX_SAFE_INTEGER, currency: 'USD' })
  expect(second.cost).toEqual({ amount: 1, currency: 'USD' })
  usage.observe(request)
  usage.onNonStreamingFallbackUsage(second)
  expect(usage.total.input_tokens).toBe(10)
  expect(usage.total.cost).toBeUndefined()
})

test('SDK ignores replayed assistant usage and the fallback receipt supersedes visible blocks', () => {
  const usage = new QueryUsage('sdk')
  const visible = createAssistantMessage({
    content: 'reply', usage: normalizeUsage({ input_tokens: 20, cost_usd: 1 }),
  })
  visible.message.model = 'fixture'
  usage.observe(request)
  usage.observe(visible)
  expect(usage.total.input_tokens).toBe(0)
  expect(usage.total.cost).toBeUndefined()
  usage.observe(start(normalizeUsage({ input_tokens: 3, cost: 1, currency: 'CAD' })))
  usage.observe(createSystemStreamingFallbackMessage('stream_error'))
  usage.observe(visible)
  usage.observe(visible)
  usage.onNonStreamingFallbackUsage(normalizeUsage({ input_tokens: 4, cost: 2, currency: 'CAD' }))
  expect(usage.total).toMatchObject({ input_tokens: 7, cost: { amount: 3, currency: 'CAD' } })

  const fork = new QueryUsage('fork')
  fork.observe(request)
  fork.observe(visible)
  expect(fork.total).toMatchObject({ input_tokens: 20, cost: { amount: 1, currency: 'USD' } })
})
