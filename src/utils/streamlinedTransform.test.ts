import { expect, test } from 'bun:test'
import { makeResultMessage } from '../bridge/bridgeMessaging.js'
import { asAgentId } from '../types/ids.js'
import { createAssistantMessage, createProgressMessage } from './messages.js'
import { normalizeMessage } from './queryHelpers.js'
import { createStreamlinedTransformer, shouldIncludeInStreamlined } from './streamlinedTransform.js'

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

function read(parent: string | null, sessionId: string = base.session_id) {
  return {
    ...base, session_id: sessionId, parent_tool_use_id: parent,
    message: { content: [{ type: 'tool_use', name: 'Read' }] },
  }
}

test('normalizes interleaved agent progress without counting or resetting the parent', () => {
  const transform = createStreamlinedTransformer()
  const file = (id: string) => createAssistantMessage({
    content: [{ type: 'tool_use', name: 'Read', id, input: { file_path: id } }],
  })
  const child = (message: ReturnType<typeof createAssistantMessage>) => createProgressMessage({
    parentToolUseID: 'agent-call', toolUseID: crypto.randomUUID(),
    data: { type: 'agent_progress', message, agentId: asAgentId('worker'), prompt: 'Read' },
  })
  const frames = [
    file('parent-one'), child(file('child-one')),
    child(createAssistantMessage({ content: 'child done' })), file('parent-two'),
    child(file('child-two')),
  ].flatMap(message => Array.from(normalizeMessage(message)))
  expect(frames.map(frame => frame.type === 'assistant' && frame.parent_tool_use_id)).toEqual([
    null, 'agent-call', 'agent-call', null, 'agent-call',
  ])
  const envelopes = frames.map(({ session_id, uuid }) => {
    if (session_id === undefined || uuid === undefined) throw new Error('Missing normalized frame identifiers')
    return { session_id, uuid }
  })
  expect(frames.map(transform)).toEqual([
    { ...envelopes[0], type: 'streamlined_tool_use_summary', tool_summary: 'Read 1 file' },
    { ...envelopes[1], type: 'streamlined_tool_use_summary', tool_summary: 'Read 1 file' },
    { ...envelopes[2], type: 'streamlined_text', text: 'child done' },
    { ...envelopes[3], type: 'streamlined_tool_use_summary', tool_summary: 'Read 2 files' },
    { ...envelopes[4], type: 'streamlined_tool_use_summary', tool_summary: 'Read 1 file' },
  ])
})

test('parent text and stream recovery leave sibling tool counts intact', () => {
  const transform = createStreamlinedTransformer()
  const names = ['Grep', 'Read', 'Write', 'Bash', 'Custom']
  const tools = names.map(name => ({ type: 'tool_use', name }))
  const mixed = { ...base, parent_tool_use_id: 'a', message: { content: [null, ...tools, { type: 'future' }] } }
  expect(transform(mixed)).toMatchObject({
    tool_summary: 'Searched 1 pattern, read 1 file, wrote 1 file, ran 1 command, 1 other tool',
  })
  expect(transform({ ...base, parent_tool_use_id: 'b', message: { content: [{ type: 'future' }] } })).toBeNull()
  expect(transform(read('b'))).toMatchObject({ tool_summary: 'Read 1 file' })
  const content = [{ type: 'text', text: 'parent' }, { type: 'future' }, { type: 'text', text: 'reply' }]
  expect(transform({ ...base, message: { content } })).toMatchObject({ text: 'parent\nreply' })
  expect(transform({ ...base, type: 'stream_event', parent_tool_use_id: 'a', event: { type: 'message_stop' } })).toBeNull()
  expect(transform({
    type: 'system', subtype: 'streaming_fallback', cause: 'stream_retry', session_id: 'test', uuid: 'retry',
  })).toBeNull()
  expect(transform(mixed)).toMatchObject({
    tool_summary: 'Searched 2 patterns, read 2 files, wrote 2 files, ran 2 commands, 2 other tools',
  })
  expect(transform(read('b'))).toMatchObject({ tool_summary: 'Read 2 files' })
})

test('only a live top-level tool result retires the matching synchronous child', () => {
  const transform = createStreamlinedTransformer()
  const receipt = {
    ...base, type: 'user' as const,
    message: { content: [null, { type: 'tool_result', tool_use_id: 'skill' }] },
  }
  expect(transform(read(null))).toMatchObject({ tool_summary: 'Read 1 file' })
  expect(transform(read('skill'))).toMatchObject({ tool_summary: 'Read 1 file' })
  expect(shouldIncludeInStreamlined(receipt)).toBe(false)
  expect(transform({ ...receipt, message: { content: 'a prompt' } })).toBeNull()
  expect(transform({ ...receipt, isReplay: true })).toBeNull()
  expect(transform({ ...receipt, parent_tool_use_id: 'agent' })).toBeNull()
  expect(transform(read('skill'))).toMatchObject({ tool_summary: 'Read 2 files' })
  expect(transform(receipt)).toBeNull()
  expect(transform(read('skill'))).toMatchObject({ tool_summary: 'Read 1 file' })
  expect(transform(read(null))).toMatchObject({ tool_summary: 'Read 2 files' })
})

test.each(['completed', 'failed', 'stopped'] as const)('retires only the %s task by tool ID after background launch', status => {
  const transform = createStreamlinedTransformer()
  const notification = {
    type: 'system', subtype: 'task_notification', task_id: 'other', session_id: 'test',
    uuid: 'terminal', output_file: '', summary: '', status,
  } as const
  expect(transform(read('other'))).toMatchObject({ tool_summary: 'Read 1 file' })
  expect(transform(read('agent'))).toMatchObject({ tool_summary: 'Read 1 file' })
  expect(transform({
    ...base, type: 'user', tool_use_result: { status: 'async_launched' },
    message: { content: [{ type: 'tool_result', tool_use_id: 'agent' }] },
  })).toBeNull()
  expect(transform(notification)).toBeNull()
  expect(transform(read('agent'))).toMatchObject({ tool_summary: 'Read 2 files' })
  expect(transform({ ...notification, tool_use_id: 'agent' })).toBeNull()
  expect(transform(read('agent'))).toMatchObject({ tool_summary: 'Read 1 file' })
  expect(transform(read('other'))).toMatchObject({ tool_summary: 'Read 2 files' })
})

test('passes the result through and drops only counts of the finished session', () => {
  const transform = createStreamlinedTransformer()
  const result = makeResultMessage('test')
  expect(shouldIncludeInStreamlined(result)).toBe(true)
  expect(shouldIncludeInStreamlined(read(null))).toBe(true)
  for (const parent of [null, 'agent']) {
    expect(transform(read(parent))).toMatchObject({ tool_summary: 'Read 1 file' })
    expect(transform(read(parent, 'parallel'))).toMatchObject({ tool_summary: 'Read 1 file' })
  }
  expect(transform(result)).toBe(result)
  for (const parent of [null, 'agent']) {
    expect(transform(read(parent))).toMatchObject({ tool_summary: 'Read 1 file' })
    expect(transform(read(parent, 'parallel'))).toMatchObject({ tool_summary: 'Read 2 files' })
  }
})
