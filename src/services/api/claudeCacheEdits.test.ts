import { expect, spyOn, test } from 'bun:test'
import * as state from '../../bootstrap/state.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import * as microCompact from '../compact/microCompact.js'
import {
  addCacheBreakpoints,
  type CachedMCEditsBlock,
  type CachedMCPinnedEdits,
} from './claude.js'

function deletions(...references: string[]): CachedMCEditsBlock {
  return {
    type: 'cache_edits',
    edits: references.map(reference => ({ type: 'delete', cache_reference: reference })),
  }
}

test.each([
  { enabled: true, skip: false, expected: [3] },
  { enabled: false, skip: false, expected: [] },
  { enabled: true, skip: true, expected: [2] },
])('cache breakpoints replace old tool and result markers on the outgoing request ($enabled, $skip)', ({
  enabled, skip, expected,
}) => {
  using eligibility = spyOn(state, 'getPromptCache1hEligible').mockReturnValue(false)
  const stored = { cache_control: { type: 'ephemeral' as const, ttl: '1h' as const } }
  const messages = [
    createUserMessage({ content: 'inspect' }),
    createAssistantMessage({ content: [
      { type: 'tool_use', id: 'read', name: 'Read', input: {}, ...stored },
    ] }),
    createUserMessage({ content: [
      { type: 'tool_result', tool_use_id: 'read', content: 'ok', ...stored },
      { type: 'text', text: 'follow up' },
    ] }),
    createAssistantMessage({ content: 'answer' }),
  ]
  const original = structuredClone(messages)
  const request = addCacheBreakpoints(messages, enabled, 'repl_main_thread', false, null, undefined, skip)
  const locations = request.flatMap(({ content }, index) =>
    Array.isArray(content) ? content.flatMap(block => 'cache_control' in block ? [index] : []) : [])
  expect(locations).toEqual([...expected])
  expect(request[1]?.content).toEqual([{ type: 'tool_use', id: 'read', name: 'Read', input: {} }])
  expect(messages).toEqual(original)
})

test('cache edits deduplicate by reference and replay at the original user positions', () => {
  using eligibility = spyOn(state, 'getPromptCache1hEligible').mockReturnValue(false)
  using pin = spyOn(microCompact, 'pinCacheEdits')
  const messages = [
    createUserMessage({ content: 'Read both files' }),
    createAssistantMessage({
      content: [
        { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'a' } },
        { type: 'tool_use', id: 'b', name: 'Read', input: { file_path: 'b' } },
      ],
    }),
    createUserMessage({
      content: [
        { type: 'tool_result', tool_use_id: 'a', content: 'first' },
        { type: 'tool_result', tool_use_id: 'b', content: 'second' },
      ],
    }),
    createAssistantMessage({ content: 'Done' }),
    createUserMessage({ content: 'Continue' }),
  ]
  const original = structuredClone(messages)
  const source = 'repl_main_thread'
  const pinned: CachedMCPinnedEdits[] = [
    { userMessageIndex: 2, block: deletions('a', 'a') },
  ]
  const pending = deletions('a', 'b', 'b')
  const request = addCacheBreakpoints(messages, true, source, true, pending, pinned)
  expect(request[2]).toHaveProperty('content', [
    { type: 'tool_result', tool_use_id: 'a', content: 'first', cache_reference: 'a' },
    { type: 'tool_result', tool_use_id: 'b', content: 'second', cache_reference: 'b' },
    deletions('a'),
    { type: 'text', text: '.' },
  ])
  expect(request[4]).toHaveProperty('content', [
    deletions('b'),
    { type: 'text', text: 'Continue', cache_control: { type: 'ephemeral' } },
  ])
  expect(pin).toHaveBeenCalledTimes(1)
  const [userMessageIndex, block] = pin.mock.calls[0]
  expect(userMessageIndex).toBe(4)
  expect(block).toEqual(deletions('a', 'b', 'b'))

  const nextTurn = [
    ...messages,
    createAssistantMessage({ content: 'OK' }),
    createUserMessage({ content: 'Next' }),
  ]
  const next = addCacheBreakpoints(nextTurn, true, source, true, pending, [
    ...pinned,
    { userMessageIndex, block },
  ])
  expect(next[2]).toEqual(request[2])
  expect(next[4]).toHaveProperty('content', [
    deletions('b'),
    { type: 'text', text: 'Continue' },
  ])
  expect(next[6]).toHaveProperty('content', [
    { type: 'text', text: 'Next', cache_control: { type: 'ephemeral' } },
  ])
  const plain = addCacheBreakpoints(messages, true, source, false, pending, pinned)
  expect(plain[2]).toHaveProperty('content', original[2].message.content)
  expect(plain[4]).toHaveProperty('content', [
    { type: 'text', text: 'Continue', cache_control: { type: 'ephemeral' } },
  ])
  expect(pin).toHaveBeenCalledTimes(1)
  expect(messages).toEqual(original)
})
