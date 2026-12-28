import { expect, test } from 'bun:test'
import type { SDKPartialAssistantMessage } from '../../entrypoints/sdk/controlTypes.js'
import {
  accumulateStreamEvents,
  clearStreamAccumulatorForMessage,
  createStreamAccumulator,
} from './ccrClient.js'

function frame(uuid: string, event: unknown, parent: string | null = null): SDKPartialAssistantMessage {
  return { type: 'stream_event', session_id: 'test', parent_tool_use_id: parent, uuid, event }
}

function text(uuid: string, value: string, parent: string | null = null) {
  return frame(uuid, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } }, parent)
}

test('coalesces text by scope even when a child reuses the parent message ID', () => {
  const state = createStreamAccumulator()
  const main = frame('a', { type: 'message_start', message: { id: 'one' } })
  const nested = frame('b', { type: 'message_start', message: { id: 'one' } }, 'tool')
  const nonText = frame('c', { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'hidden' } })
  const output = accumulateStreamEvents([
    main, nested, text('first', 'A'), text('child', 'X', 'tool'), nonText, text('next', 'B'),
  ], state)
  expect(output).toEqual([main, nested, text('first', 'AB'), text('child', 'X', 'tool'), nonText])
  clearStreamAccumulatorForMessage(state, { session_id: 'test', parent_tool_use_id: null, message: { id: 'one' } })
  expect(accumulateStreamEvents([text('after', 'C'), text('tail', 'Y', 'tool')], state))
    .toEqual([text('after', 'C'), text('tail', 'XY', 'tool')])
})

test('separates session and parent IDs containing delimiters and ignores a late completion', () => {
  const state = createStreamAccumulator()
  const start = frame('a', { type: 'message_start', message: { id: 'old' } }, 'nested:tool')
  const other = {
    ...frame('b', { type: 'message_start', message: { id: 'other' } }, 'tool'),
    session_id: 'test:nested',
  }
  const otherText = (uuid: string, value: string) => ({
    ...text(uuid, value, 'tool'),
    session_id: other.session_id,
  })
  accumulateStreamEvents([start, other, text('c', 'old', 'nested:tool'), otherText('d', 'X')], state)
  const replacement = frame('e', { type: 'message_start', message: { id: 'new' } }, 'nested:tool')
  accumulateStreamEvents([replacement, text('f', 'A', 'nested:tool')], state)
  clearStreamAccumulatorForMessage(state, { ...start, message: { id: 'old' } })
  expect(accumulateStreamEvents([text('g', 'B', 'nested:tool'), otherText('h', 'Y')], state))
    .toEqual([text('g', 'AB', 'nested:tool'), otherText('h', 'XY')])
})

test('opaque events pass through without corrupting active text or swallowing later frames', () => {
  const state = createStreamAccumulator()
  const main = frame('a', { type: 'message_start', message: { id: 'one' } })
  accumulateStreamEvents([main, text('b', 'before')], state)
  const opaque = [
    frame('unknown', { type: 'vendor_extension', extra: { ok: true } }),
    frame('missing', null),
    frame('partial', { type: 'message_start', message: {} }),
    frame('incomplete', { type: 'content_block_delta', index: 0 }),
    frame('invalid', { type: 'content_block_delta', index: -1, delta: { type: 'text_delta', text: 'skip' } }),
  ]
  expect(accumulateStreamEvents([...opaque, text('tail', ' after')], state))
    .toEqual([...opaque, text('tail', 'before after')])
})
