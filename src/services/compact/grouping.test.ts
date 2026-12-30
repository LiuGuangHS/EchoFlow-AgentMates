import { expect, test } from 'bun:test'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { groupMessagesByApiRound } from './grouping.js'
import { adjustIndexToPreserveAPIInvariants } from './sessionMemoryCompact.js'

test('compaction keeps thinking with its request when response IDs are reused or missing', () => {
  const previous = createAssistantMessage({ content: 'old answer' })
  const thought = createAssistantMessage({
    content: [{ type: 'thinking', thinking: 'current', signature: 'fixture' }],
  })
  const reply = createAssistantMessage({ content: 'current answer' })
  previous.message.id = thought.message.id = reply.message.id = 'shared'
  previous.requestId = 'earlier'
  thought.requestId = reply.requestId = 'current'
  const history = [previous, thought, reply]
  expect(groupMessagesByApiRound(history)).toEqual([[previous], [thought, reply]])
  expect(adjustIndexToPreserveAPIInvariants(history, 2)).toBe(1)

  for (const row of history) delete row.message.id
  expect(groupMessagesByApiRound(history)).toEqual([[previous], [thought, reply]])
  expect(adjustIndexToPreserveAPIInvariants(history, 2)).toBe(1)

  for (const row of history) delete row.requestId
  expect(groupMessagesByApiRound(history)).toEqual([[previous], [thought], [reply]])
  expect(adjustIndexToPreserveAPIInvariants(history, 2)).toBe(2)
})

test('new prompts separate reused IDs while restored tool results stay in their round', () => {
  const previous = createAssistantMessage({ content: 'old answer' })
  const prompt = createUserMessage({ content: 'read both' })
  const first = createAssistantMessage({
    content: [{ type: 'tool_use', id: 'a', name: 'Read', input: {} }],
  })
  const result = createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: 'a', content: 'first result' }],
  })
  const second = createAssistantMessage({
    content: [{ type: 'tool_use', id: 'b', name: 'Read', input: {} }],
  })
  first.message.id = second.message.id = previous.message.id
  first.message.stop_reason = null
  const history = [previous, prompt, first, result, second]
  expect(groupMessagesByApiRound(history)).toEqual([[previous, prompt], [first, result, second]])
  expect(adjustIndexToPreserveAPIInvariants(history, 1)).toBe(1)
  expect(adjustIndexToPreserveAPIInvariants(history, 3)).toBe(2)
  expect(adjustIndexToPreserveAPIInvariants(history, 4)).toBe(2)
})
