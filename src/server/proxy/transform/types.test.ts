import { expect, test } from 'bun:test'
import { hoistToolResultMediaForCompatibility } from './anthropicMediaHoist.js'
import type { AnthropicContentBlock } from './types.js'

for (const toolset_name of ['files', null]) {
  test(`Anthropic proxy preserves toolset ${toolset_name} and cache markers on both sides of a tool call`, () => {
    const call = {
      type: 'tool_use', id: 'call', name: 'Read', input: {}, toolset_name,
      cache_control: { type: 'ephemeral', ttl: '1h' },
    } satisfies AnthropicContentBlock
    const result = {
      type: 'tool_result', tool_use_id: call.id, toolset_name,
      cache_control: { type: 'ephemeral', ttl: '5m' },
      content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'ok' } }],
    } satisfies AnthropicContentBlock
    const before = structuredClone({ call, result })
    const request = hoistToolResultMediaForCompatibility({
      model: 'fixture', max_tokens: 64,
      messages: [
        { role: 'assistant', content: [call] },
        { role: 'user', content: [result] },
      ],
    })

    expect(request.messages).toEqual([
      { role: 'assistant', content: [before.call] },
      { role: 'user', content: [{ ...before.result, content: [{ type: 'text', text: 'ok' }] }] },
    ])
    expect({ call, result }).toEqual(before)
  })
}
