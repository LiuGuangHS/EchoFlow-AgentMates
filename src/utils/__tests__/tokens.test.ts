import { describe, expect, test } from 'bun:test'
import { normalizeUsage } from '../../services/api/emptyUsage.js'
import { createAssistantMessage, createUserMessage } from '../messages.js'
import {
  getCurrentUsage,
  getTokenCountFromUsage,
  tokenCountWithEstimation,
} from '../tokens.js'

describe('getCurrentUsage', () => {
  test('reads duration-only cache writes without reviving the cleared fields of a preserved segment', () => {
    const message = (usage: object) => ({
      type: 'assistant', message: { model: 'fixture', content: [{ type: 'text', text: 'answer' }], usage },
    })
    const cache_creation = { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 }
    const answer = message({ input_tokens: 100, output_tokens: 20, cache_creation })
    const preserved = message({
      input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      cache_creation: { ...cache_creation, ephemeral_1h_input_tokens: 190_000 },
    })
    expect(getCurrentUsage([answer, preserved] as never)?.cache_creation_input_tokens).toBe(300)
    expect(getTokenCountFromUsage(answer.message.usage as never)).toBe(420)
    expect(getTokenCountFromUsage(preserved.message.usage as never)).toBe(0)
    expect(getCurrentUsage([preserved] as never)).toBeNull()
  })

  test('skips zero placeholder usage and returns the latest meaningful usage', () => {
    const messages = [
      {
        type: 'assistant',
        message: {
          model: 'gpt-5.5',
          content: [{ type: 'text', text: 'older' }],
          usage: {
            input_tokens: 123,
            output_tokens: 45,
            cache_creation_input_tokens: 6,
            cache_read_input_tokens: 7,
          },
        },
      },
      {
        type: 'assistant',
        message: {
          model: 'gpt-5.5',
          content: [{ type: 'text', text: 'placeholder' }],
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      },
    ] as const

    expect(getCurrentUsage(messages as never)).toEqual({
      input_tokens: 123,
      output_tokens: 45,
      cache_creation_input_tokens: 6,
      cache_read_input_tokens: 7,
    })
  })

  test('skips output-only relay usage and keeps the previous prompt anchor', () => {
    const messages = [
      {
        type: 'assistant',
        message: {
          model: 'relay-model',
          content: [{ type: 'text', text: 'trusted' }],
          usage: {
            input_tokens: 1_000,
            output_tokens: 100,
          },
        },
      },
      {
        type: 'assistant',
        message: {
          model: 'relay-model',
          content: [{ type: 'text', text: 'partial' }],
          usage: {
            input_tokens: 0,
            output_tokens: 20,
          },
        },
      },
    ] as const

    expect(getCurrentUsage(messages as never)).toMatchObject({
      input_tokens: 1_000,
      output_tokens: 100,
    })
  })
})

describe('tokenCountWithEstimation', () => {
  const realUsage = {
    input_tokens: 200_000,
    output_tokens: 1_000,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 40_000,
  }
  const zeroUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  }
  const assistant = (text: string, usage: object) => ({
    type: 'assistant',
    message: {
      model: 'k3-256k',
      content: [{ type: 'text', text }],
      usage,
    },
  })

  test('anchors on the last non-placeholder usage, skipping all-zero usage (#1162)', () => {
    const messages = [
      assistant('real answer', realUsage),
      assistant('tail after compaction placeholder', zeroUsage),
    ] as never

    // 241,000 from the real anchor, plus a rough estimate of the skipped tail.
    // Before the fix this anchored on the all-zero usage and returned ~0.
    expect(tokenCountWithEstimation(messages)).toBeGreaterThanOrEqual(241_000)
  })

  test('falls back to full estimation when only placeholder usage exists', () => {
    const messages = [
      { type: 'user', message: { content: 'x'.repeat(400_000) } },
      assistant('tail', zeroUsage),
    ] as never

    // A ~100K-token conversation must not read as empty just because a proxy
    // emitted an all-zero usage object on the last assistant message.
    expect(tokenCountWithEstimation(messages)).toBeGreaterThan(50_000)
  })

  test('does not let output-only relay usage discard the previous context anchor', () => {
    const messages = [
      assistant('trusted response', realUsage),
      { type: 'user', message: { content: 'next question' } },
      assistant('partial relay response', {
        input_tokens: 0,
        output_tokens: 50,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      }),
    ] as never

    expect(tokenCountWithEstimation(messages)).toBeGreaterThanOrEqual(241_000)
  })

  test('does not use invalid relay usage as a context anchor', () => {
    const messages = [
      assistant('trusted response', realUsage),
      assistant('invalid relay response', {
        input_tokens: '200000',
        output_tokens: -10,
        cache_creation_input_tokens: Number.NaN,
        cache_read_input_tokens: 0,
      }),
    ] as never

    expect(tokenCountWithEstimation(messages)).toBeGreaterThanOrEqual(241_000)
  })

  test('estimates visible output when a relay only reports prompt usage', () => {
    const messages = [assistant('x'.repeat(400), {
      input_tokens: 1_000,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    })] as never

    expect(tokenCountWithEstimation(messages)).toBeGreaterThan(1_000)
  })

  test('a reused response ID cannot pull older requests into the current usage estimate', () => {
    const prior = createAssistantMessage({ content: 'old'.repeat(500) })
    const next = createAssistantMessage({ content: 'new', usage: normalizeUsage(realUsage) })
    prior.message.model = next.message.model = 'gateway'
    prior.message.id = next.message.id = 'reused'
    prior.requestId = 'request-1'
    next.requestId = 'request-2'
    const result = createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: 'first', content: 'result'.repeat(100) }],
    })
    expect(tokenCountWithEstimation([prior, result, next])).toBe(241_000)
    next.message.usage = normalizeUsage({ ...realUsage, output_tokens: 0 })
    expect(tokenCountWithEstimation([prior, result, next])).toBe(tokenCountWithEstimation([next]))

    delete prior.requestId
    delete next.requestId
    const prompt = createUserMessage({ content: 'continue'.repeat(100) })
    expect(tokenCountWithEstimation([prior, prompt, next])).toBe(tokenCountWithEstimation([next]))
  })

  test('estimates unreported fragments on both sides of a prompt-only usage record', () => {
    const reply = createAssistantMessage({
      content: 'response', usage: normalizeUsage({ ...realUsage, output_tokens: 0 }),
    })
    const fragment = createAssistantMessage({ content: 'fragment'.repeat(100) })
    reply.message.model = fragment.message.model = 'gateway'
    fragment.message.id = reply.message.id
    delete fragment.message.usage
    const before = tokenCountWithEstimation([fragment, reply])
    expect(before).toBeGreaterThan(tokenCountWithEstimation([reply]))
    expect(tokenCountWithEstimation([reply, fragment])).toBe(before)

    reply.message.usage = normalizeUsage(realUsage)
    expect(tokenCountWithEstimation([reply, fragment])).toBe(241_000)
    const prompt = createUserMessage({ content: 'next turn' })
    expect(tokenCountWithEstimation([reply, prompt, fragment]))
      .toBeGreaterThan(tokenCountWithEstimation([reply, prompt]))
  })

  function legacyToolBatches() {
    const first = createAssistantMessage({
      content: [{ type: 'tool_use', id: 'a', name: 'Read', input: {} }],
    })
    const result = createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: 'a', content: 'r'.repeat(400) }],
    })
    const next = createAssistantMessage({
      content: [{ type: 'tool_use', id: 'b', name: 'Read', input: { path: 'x'.repeat(400) } }],
    })
    first.message.model = next.message.model = 'gateway'
    first.message.id = next.message.id = 'shared'
    next.message.stop_reason = null
    return [first, result, next] as const
  }

  test('a streamed usage anchor already includes the previous legacy tool batch with the same ID', () => {
    const history = legacyToolBatches()
    const [first, , next] = history
    delete first.message.stop_reason
    delete first.message.usage
    next.message.usage = normalizeUsage(realUsage)
    expect(tokenCountWithEstimation(history)).toBe(241_000)
    next.message.usage = normalizeUsage({ ...realUsage, output_tokens: 0 })
    expect(tokenCountWithEstimation(history)).toBe(tokenCountWithEstimation([next]))

    first.message.usage = normalizeUsage(zeroUsage)
    expect(tokenCountWithEstimation(history)).toBe(tokenCountWithEstimation([next]))
    first.message.stop_reason = null
    next.message.usage = normalizeUsage(realUsage)
    expect(tokenCountWithEstimation(history)).toBe(241_100)
  })

  test('counts a new unmetered call after a completed response, but only the fast result within a stream', () => {
    const history = legacyToolBatches()
    const [first, , next] = history
    first.message.usage = normalizeUsage(realUsage)
    first.message.stop_reason = 'tool_use'
    delete next.message.usage
    expect(tokenCountWithEstimation(history)).toBe(241_100 + tokenCountWithEstimation([next]))
    first.message.stop_reason = null
    expect(tokenCountWithEstimation(history)).toBe(241_100)
  })

  test('accounts for unrelated output between request-only fragments and rows without any identity', () => {
    const anchor = createAssistantMessage({ content: 'anchor', usage: normalizeUsage(realUsage) })
    const other = createAssistantMessage({ content: 'x'.repeat(400) })
    const tail = createAssistantMessage({ content: 'y'.repeat(400) })
    for (const row of [anchor, other, tail]) {
      row.message.model = 'gateway'
      delete row.message.id
    }
    anchor.requestId = tail.requestId = 'current'
    other.requestId = 'other'
    expect(tokenCountWithEstimation([anchor, other, tail])).toBe(241_100)
    delete anchor.requestId
    delete tail.requestId
    expect(tokenCountWithEstimation([anchor, other, tail])).toBe(241_200)
    expect(tokenCountWithEstimation([
      assistant('trusted', realUsage), assistant('x'.repeat(400), zeroUsage),
    ] as never)).toBe(241_100)
  })

  test('counts interleaved tool results without recounting assistant siblings', () => {
    const responseId = 'msg_parallel'
    const sibling = (content: object[], usage: object) => ({
      type: 'assistant',
      message: {
        id: responseId,
        model: 'gpt-5.6-terra',
        content,
        usage,
      },
    })
    const encryptedReasoning = {
      type: 'redacted_thinking',
      data: `cc-haha:openai-reasoning:v1:${JSON.stringify({
        summary: [],
        encrypted_content: 'x'.repeat(400_000),
      })}`,
    }
    const messages = [
      sibling([encryptedReasoning], zeroUsage),
      sibling(
        [{ type: 'tool_use', id: 'tool_1', name: 'Read', input: {} }],
        zeroUsage,
      ),
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool_1',
              content: 'r'.repeat(400),
            },
          ],
        },
      },
      sibling([encryptedReasoning], zeroUsage),
      sibling([{ type: 'text', text: 'done' }], {
        input_tokens: 2_000,
        output_tokens: 500,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 500,
      }),
      { type: 'user', message: { content: 'n'.repeat(40) } },
    ] as never

    expect(tokenCountWithEstimation(messages)).toBe(3_110)
  })
})

describe('getTokenCountFromUsage', () => {
  test('never concatenates strings or propagates invalid numeric usage', () => {
    expect(getTokenCountFromUsage({
      input_tokens: '120000',
      output_tokens: -5,
      cache_creation_input_tokens: Number.NaN,
      cache_read_input_tokens: Number.POSITIVE_INFINITY,
    } as never)).toBe(0)
  })
})
