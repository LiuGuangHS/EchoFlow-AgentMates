import { expect, test } from 'bun:test'
import { createStreamlinedTransformer } from './streamlinedTransform.js'

const base = { type: 'assistant', session_id: 'test', parent_tool_use_id: null, uuid: 'one' } as const

test('summarizes tools across frames and restarts counts after visible text', () => {
  const transform = createStreamlinedTransformer()
  const read = { type: 'tool_use', name: 'Read' }
  const summary = { type: 'streamlined_tool_use_summary', session_id: 'test', uuid: 'one' } as const
  const tool = { ...base, message: { content: [read] } }
  expect(transform(tool)).toEqual({ ...summary, tool_summary: 'Read 1 file' })
  expect(transform(tool)).toEqual({ ...summary, tool_summary: 'Read 2 files' })
  expect(transform({
    ...base, message: { content: [{ type: 'text', text: 'start' }, { type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'end' }] },
  })).toEqual({ type: 'streamlined_text', session_id: 'test', uuid: 'one', text: 'start\nend' })
  expect(transform(tool)).toEqual({ ...summary, tool_summary: 'Read 1 file' })
})

test('keeps valid blocks around malformed or unknown provider content', () => {
  const transform = createStreamlinedTransformer()
  expect(transform({ ...base, message: null })).toBeNull()
  const content = [
    null, { type: 'tool_use', name: 42 }, { type: 'vendor', text: 'internal' },
    { type: 'text', text: 'visible' }, { type: 'text', text: { internal: true } },
  ]
  expect(transform({ ...base, message: { content } })).toEqual({
    type: 'streamlined_text', session_id: 'test', uuid: 'one', text: 'visible',
  })
})
