import { describe, expect, test } from 'bun:test'
import type { OpenAIChatStreamChunk, OpenAIChatStreamFrame } from '../transform/types.js'
import { openaiChatStreamToAnthropic } from './openaiChatStreamToAnthropic.js'

function chunk(delta: Record<string, unknown>, finish: string | null = null, usage?: OpenAIChatStreamChunk['usage']): string {
  return `data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }], usage })}\n\n`
}

async function collect(input: string, bytewise = false, costCurrency?: 'USD') {
  const bytes = new TextEncoder().encode(input)
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytewise) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      else controller.enqueue(bytes)
      controller.close()
    },
  })
  const output = await new Response(openaiChatStreamToAnthropic(source, 'fixture', costCurrency)).text()
  return output.split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.split('\ndata: ')[1]))
}

function tool(index = 0, extra: Record<string, unknown> = {}) {
  return { index, id: `call_${index}`, function: { name: 'Read', arguments: '{}' }, ...extra }
}

describe('Chat stream protocol boundaries', () => {
  test('SSE data without space, multiline JSON, CRLF and split UTF-8 preserve content', async () => {
    const input = 'event: message\r\ndata:{"id":"fixture",\r\ndata:"choices":[{"delta":{"content":"你好"},"finish_reason":null}]}\r\n\r\n'
      + chunk({}, 'stop') + 'data:[DONE]\n\n'
    const events = await collect(input, true)
    expect(events.filter(e => e.delta?.text).map(e => e.delta.text)).toEqual(['你好'])
    expect(events.at(-1).type).toBe('message_stop')
  })

  test('reasoning, text and tools in one delta are all preserved', async () => {
    const events = await collect(chunk({ reasoning_content: 'Think', content: 'Act', tool_calls: [tool()] }) + chunk({}, 'tool_calls'))
    expect(events.filter(e => e.type === 'content_block_start').map(e => e.content_block.type)).toEqual(['thinking', 'text', 'tool_use'])
    expect(events.filter(e => e.delta?.thinking).map(e => e.delta.thinking)).toEqual(['Think'])
    expect(events.filter(e => e.delta?.text).map(e => e.delta.text)).toEqual(['Act'])
  })

  for (const suffix of ['', 'data:[DONE]\n\n']) {
    test(`missing finish reason fails with ${suffix ? 'DONE' : 'EOF'}`, async () => {
      const events = await collect(chunk({ content: 'Partial' }) + suffix)
      expect(events.at(-1).error.type).toBe('stream_truncated')
      expect(events.some(e => e.type === 'message_stop')).toBe(false)
    })
  }

  test('upstream error envelope is an error without success', async () => {
    const events = await collect('data: {"error":{"type":"server_error","message":"Fixture backend failed"}}\n\ndata: [DONE]\n\n')
    expect(events.at(-1).error.message).toContain('Fixture backend failed')
    expect(events.some(e => e.type === 'message_stop')).toBe(false)
  })

  test('non-object JSON frames produce a single invalid response error', async () => {
    for (const value of [null, false, 42, 'context_length_exceeded', []]) {
      const events = await collect(`data: ${JSON.stringify(value)}\n\ndata: [DONE]\n\n`)
      expect(events).toEqual([{
        type: 'error',
        error: { type: 'api_error', message: 'OpenAI Chat upstream returned an invalid response' },
      }])
    }
  })

  test('unknown error shapes never identify a rejected request or complete a pending tool', async () => {
    const partial = chunk({ tool_calls: [tool()] })
    for (const error of [false, [], 401, { code: ['invalid_prompt'], message: { text: 'bad' } }]) {
      const events = await collect(partial + `data: ${JSON.stringify({ error })}\n\n` + chunk({}, 'tool_calls'))
      expect(events.at(-1)).toEqual({
        type: 'error',
        error: { type: 'api_error', message: 'OpenAI Chat upstream reported an error' },
      })
      expect(events.some(e => ['content_block_stop', 'message_delta', 'message_stop'].includes(e.type))).toBe(false)
    }
  })

  test('a numeric provider failure wins over the accompanying choice and any held success', async () => {
    const failure = {
      id: 'fixture', object: 'chat.completion.chunk', created: 123, model: 'fixture',
      error: { code: 502, message: 'Provider disconnected' },
      choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }],
    } satisfies OpenAIChatStreamChunk
    const events = await collect(chunk({ content: 'partial' }, 'stop')
      + `data: ${JSON.stringify(failure)}\n\ndata: [DONE]\n\n`, true)
    expect(events.filter(e => e.type === 'error')).toEqual([{
      type: 'error', error: { type: 'api_error', message: 'Provider disconnected' },
    }])
    expect(events.some(e => e.type === 'message_delta' || e.type === 'message_stop')).toBe(false)
  })

  test('a null error field and a standalone usage tail preserve the successful response', async () => {
    const frame = { error: null, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }
    const tail = { usage: { completion_tokens: 3 } } satisfies OpenAIChatStreamFrame
    const events = await collect(`data: ${JSON.stringify(frame)}\n\ndata: ${JSON.stringify(tail)}\n\ndata: [DONE]\n\n`)
    expect(events.filter(e => e.delta?.text).map(e => e.delta.text)).toEqual(['ok'])
    expect(events.find(e => e.type === 'message_delta').usage.output_tokens).toBe(3)
    expect(events.at(-1).type).toBe('message_stop')
  })

  test('only a request the upstream rejected is reported as one, so the client re-sends the rest', async () => {
    const rejected = {
      error: { code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' },
    } satisfies OpenAIChatStreamFrame
    const tooLong = await collect(`data: ${JSON.stringify(rejected)}\n\n`)
    expect(tooLong.at(-1).error).toEqual({
      type: 'invalid_request_error',
      message: 'Your input exceeds the context window of this model.',
    })
    const serverFault = await collect('data: {"error":{"code":"server_error","message":"Fixture backend failed"}}\n\n')
    expect(serverFault.at(-1).error.type).toBe('api_error')
  })

  for (const broken of [tool(0, { id: '' }), tool(0, { function: { name: '', arguments: '{}' } }), tool(0, { function: { name: 'Read', arguments: '[]' } })]) {
    test(`rejects completed invalid tool ${JSON.stringify(broken)}`, async () => {
      const events = await collect(chunk({ tool_calls: [broken] }) + chunk({}, 'tool_calls'))
      expect(events.at(-1).type).toBe('error')
      expect(events.some(e => e.type === 'message_stop')).toBe(false)
    })
  }

  test('completed malformed arguments reach CLI validation unchanged', async () => {
    const raw = '{"path":'
    const events = await collect(chunk({ tool_calls: [tool(0, { function: { name: 'Read', arguments: raw } })] }) + chunk({}, 'tool_calls'))
    expect(events.at(-1).type).toBe('message_stop')
    expect(events.find(e => e.type === 'message_delta').delta.stop_reason).toBe('tool_use')
    expect(events.find(e => e.content_block?.type === 'tool_use').content_block.id).toBe('call_0')
    expect(events.filter(e => e.delta?.partial_json).map(e => e.delta.partial_json).join('')).toBe(raw)
    expect(events.some(e => e.type === 'error')).toBe(false)
  })

  test('length retains truncation cause without synthesizing tool success', async () => {
    const events = await collect(chunk({ tool_calls: [tool(0, { function: { name: 'Read', arguments: '{"path":' } })] }) + chunk({}, 'length'))
    expect(events.find(e => e.type === 'message_delta').delta.stop_reason).toBe('max_tokens')
  })

  test('content filter cannot commit a partial tool', async () => {
    const events = await collect(chunk({ tool_calls: [tool()] }) + chunk({}, 'content_filter'))
    expect(events.at(-1).type).toBe('error')
    expect(events.some(e => e.type === 'content_block_stop')).toBe(false)
  })

  test('unknown finish reason and malformed SSE JSON cannot become success', async () => {
    for (const input of [chunk({ content: 'text' }, 'future_reason'), 'data: {broken}\n\ndata: [DONE]\n\n']) {
      const events = await collect(input)
      expect(events.at(-1).type).toBe('error')
      expect(events.some(e => e.type === 'message_stop')).toBe(false)
    }
  })

  test('late provider error after finish reason prevents terminal success', async () => {
    const events = await collect(chunk({ content: 'text' }, 'stop') + 'data: {"error":"late failure"}\n\n')
    expect(events.at(-1).error.message).toBe('late failure')
    expect(events.some(e => e.type === 'message_delta')).toBe(false)
  })

  test('DONE terminates without waiting for an open socket', async () => {
    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(chunk({ content: 'done' }, 'stop') + 'data:[DONE]\n\n')) },
      cancel() { cancelled = true },
    })
    const result = await new Response(openaiChatStreamToAnthropic(source, 'fixture')).text()
    expect(result).toContain('message_stop')
    expect(cancelled).toBe(true)
  })

  test('tool identity cannot change or collide across indexes', async () => {
    for (const second of [tool(0, { id: 'other' }), tool(0, { function: { name: 'Write', arguments: '' } }), tool(1, { id: 'call_0' }), { function: { arguments: '{}' } }]) {
      const events = await collect(chunk({ tool_calls: [tool()] }) + chunk({ tool_calls: [second] }) + chunk({}, 'tool_calls'))
      expect(events.at(-1).type).toBe('error')
      expect(events.some(e => e.type === 'message_stop')).toBe(false)
    }
  })

  test('empty reasoning placeholders do not fragment text blocks', async () => {
    const events = await collect(chunk({ reasoning_content: '', content: 'one' }) + chunk({ reasoning_content: '', content: 'two' }) + chunk({}, 'stop'))
    expect(events.filter(e => e.type === 'content_block_start').map(e => e.content_block.type)).toEqual(['text'])
  })

  test('parallel tool arguments remain associated across interleaved text and usage tail', async () => {
    const events = await collect(chunk({ tool_calls: [tool(0, { function: { name: 'Read', arguments: '{"a":' } }), tool(1, { function: { name: 'Read', arguments: '{"b":' } })] })
      + chunk({ content: 'working' })
      + chunk({ tool_calls: [{ index: 1, function: { arguments: '2}' } }, { index: 0, function: { arguments: '1}' } }] })
      + chunk({}, 'tool_calls')
      + 'data:{"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5}}\n\ndata:[DONE]\n\n')
    const starts = events.filter(e => e.content_block?.type === 'tool_use')
    expect(starts).toHaveLength(2)
    expect(starts.map(e => events.filter(d => d.index === e.index && d.delta?.partial_json).map(d => d.delta.partial_json).join(''))).toEqual(['{"a":1}', '{"b":2}'])
    expect(events.filter(e => e.type === 'content_block_stop').map(e => e.index).sort()).toEqual([0, 1, 2])
    expect(events.find(e => e.type === 'message_delta').usage.output_tokens).toBe(5)
  })

  test('downstream cancellation cancels pending upstream read', async () => {
    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(chunk({ content: 'hello' }))) },
      cancel() { cancelled = true },
    })
    const reader = openaiChatStreamToAnthropic(source, 'fixture').getReader()
    await reader.read()
    await reader.cancel()
    expect(cancelled).toBe(true)
  })
})

test('nested prompt cache survives zero direct cache creation in streaming usage (#1327)', async () => {
  const usage = { prompt_tokens: 149293, completion_tokens: 551, cache_creation_input_tokens: 0, prompt_tokens_details: { cached_tokens: 147840 } }
  const events = await collect(chunk({ content: 'Done' }) + chunk({}, 'stop')
    + `data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`)
  expect(events.find(e => e.type === 'message_delta').usage).toMatchObject({ input_tokens: 1453, output_tokens: 551, cache_read_input_tokens: 147840 })
})

describe('Chat stream usage snapshots', () => {
  const done = 'data: [DONE]\n\n'
  const tail = (usage: unknown) => `data: ${JSON.stringify({ usage })}\n\n`

  async function terminalUsage(input: string, costCurrency?: 'USD') {
    const events = await collect(input, false, costCurrency)
    const terminal = events.filter(e => ['message_delta', 'message_stop', 'error'].includes(e.type))
    expect(terminal.map(e => e.type)).toEqual(['message_delta', 'message_stop'])
    return terminal[0].usage
  }

  test('retains usage on content and standalone frames preceding finish at EOF', async () => {
    const input = chunk({ content: 'ok' }, null, { prompt_tokens: 100 })
      + tail({ completion_tokens: 20 }) + chunk({}, 'stop')
    expect(await terminalUsage(input)).toEqual({ input_tokens: 100, output_tokens: 20 })
  })

  test('repeated completion snapshots replace the output alias without losing the prompt', async () => {
    const finish = chunk({ content: 'ok' }, 'stop', { prompt_tokens: 100, output_tokens: 3 })
    const update = 'data: {"choices":[],"usage":{"completion_tokens":20}}\n\n'
    expect(await terminalUsage(finish + update + update + done)).toEqual({ input_tokens: 100, output_tokens: 20 })
  })

  test('new Chat counters replace older input, output and cache aliases, including explicit zeros', async () => {
    const finish = chunk({ content: 'ok' }, 'stop', {
      input_tokens: 90, output_tokens: 3, input_tokens_details: { cached_tokens: 10 },
    })
    const update = tail({ prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } })
    expect(await terminalUsage(finish + update)).toEqual({
      input_tokens: 60, output_tokens: 20, cache_read_input_tokens: 40,
    })
    const clear = tail({ completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } })
    expect(await terminalUsage(finish + update + clear)).toEqual({ input_tokens: 100, output_tokens: 0 })
  })

  test('an empty detail or usage tail preserves late cached tokens while resolving the total', async () => {
    const input = chunk({ content: 'ok' }, 'stop', { total_tokens: 120 })
      + tail({ prompt_tokens_details: { cached_tokens: 40 } })
      + chunk({}, null, { completion_tokens: 20, prompt_tokens_details: {} })
      + tail({}) + tail(null) + tail([]) + done
    expect(await terminalUsage(input)).toEqual({ input_tokens: 60, output_tokens: 20, cache_read_input_tokens: 40 })
  })

  test('malformed counters cannot erase valid counts or block valid updates', async () => {
    const finish = chunk({ content: 'ok' }, 'stop', {
      input_tokens: 80, output_tokens: 7, cache_read_input_tokens: 10, cache_creation_input_tokens: 4,
    })
    const update = tail({ input_tokens: '2', output_tokens: 0, cache_read_input_tokens: -1, cache_creation_input_tokens: null })
    expect(await terminalUsage(finish + update + done)).toEqual({
      input_tokens: 80, output_tokens: 0, cache_read_input_tokens: 10, cache_creation_input_tokens: 4,
    })
  })

  test('deducts a cache split once across duplicate and malformed usage tails', async () => {
    const prompt = { prompt_tokens: 800, prompt_cache_hit_tokens: 640 }
    const finish = chunk({ content: 'ok' }, 'stop', prompt)
    const update = tail({ prompt_cache_miss_tokens: 160, completion_tokens: 20 })
    const invalid = tail({ prompt_cache_hit_tokens: -1, prompt_cache_miss_tokens: 'wrong' })
    expect(await terminalUsage(finish + update + update + invalid + done)).toEqual({
      input_tokens: 160, output_tokens: 20, cache_read_input_tokens: 640,
    })
  })

  test('cost needs one complete receipt, survives sparse updates and can be explicitly zeroed', async () => {
    const finish = chunk({ content: 'ok' }, 'stop', { prompt_tokens: 6 })
    const ambiguous = tail({ cost: 5 }) + tail({ currency: 'USD', completion_tokens: 2 })
    const complete = tail({ cost: 1.5, currency: 'EUR' })
    const zero = tail({ cost_usd: 0 })
    const tokens = { input_tokens: 6, output_tokens: 2 }
    expect(await terminalUsage(finish + ambiguous + done)).toEqual(tokens)
    expect(await terminalUsage(finish + ambiguous + done, 'USD')).toEqual({
      ...tokens, cost: { amount: 5, currency: 'USD' },
    })
    const invalid = tail({ cost_usd: 4, cost: 3 }) + tail({ cost: -1, currency: 'USD' })
    expect(await terminalUsage(finish + complete + ambiguous + invalid + done)).toEqual({
      ...tokens, cost: { amount: 1.5, currency: 'EUR' },
    })
    expect(await terminalUsage(finish + ambiguous + complete + zero + zero + done)).toEqual({
      ...tokens, cost: { amount: 0, currency: 'USD' },
    })
  })

  test('a late error discards pending usage and a same-id retry starts with no counters', async () => {
    const finish = chunk({ content: 'first' }, 'stop', { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 } })
    const failure = 'data: {"usage":{"completion_tokens":20},"error":{"message":"tail failed"}}\n\n'
    const events = await collect(finish + tail({ completion_tokens: 3 }) + failure + done, true)
    expect(events.filter(e => e.type === 'error').map(e => e.error.message)).toEqual(['tail failed'])
    expect(events.some(e => e.type === 'message_delta' || e.type === 'message_stop')).toBe(false)
    const retry = chunk({ content: 'retry' }, 'stop') + tail({ completion_tokens: 2 }) + done
    expect(await terminalUsage(retry)).toEqual({ input_tokens: 0, output_tokens: 2 })
  })

  test('usage alone cannot complete a stream without a finish reason', async () => {
    const events = await collect(chunk({ content: 'partial' }) + tail({ prompt_tokens: 100, completion_tokens: 20 }) + done)
    expect(events.at(-1).error.type).toBe('stream_truncated')
    expect(events.some(e => e.type === 'message_delta' || e.type === 'message_stop')).toBe(false)
  })
})
