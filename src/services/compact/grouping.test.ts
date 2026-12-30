import { expect, test } from 'bun:test'
import type { AssistantMessage, UserMessage } from '../../types/message.js'
import {
  createAssistantAPIErrorMessage,
  createAssistantMessage,
  createUserMessage,
  ensureToolResultPairing,
  normalizeMessagesForAPI,
} from '../../utils/messages.js'
import { truncateHeadForPTLRetry } from './compact.js'
import { groupMessagesByApiRound } from './grouping.js'
import { adjustIndexToPreserveAPIInvariants } from './sessionMemoryCompact.js'

function toolRound(id: string): [AssistantMessage, UserMessage] {
  const call = createAssistantMessage({
    content: [{ type: 'tool_use', id, name: 'Read', input: {} }],
  })
  call.message.id = 'reused'
  delete call.message.stop_reason
  const result = createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
  })
  return [call, result]
}

test('overflow retry can drop a completed legacy batch and keep the last pair', () => {
  const first = toolRound('a')
  const last = toolRound('b')
  const history = [...first, ...last]
  const error = createAssistantAPIErrorMessage({ content: 'Prompt is too long' })
  expect(normalizeMessagesForAPI(history)).toEqual(history)
  const retry = truncateHeadForPTLRetry(history, error)
  expect(retry?.slice(1)).toEqual(last)
  expect(retry?.[0]).toMatchObject({ type: 'user', isMeta: true })
  expect(retry).toEqual(ensureToolResultPairing(normalizeMessagesForAPI(retry!)))
  expect(truncateHeadForPTLRetry(retry!, error)).toBeNull()
  expect(groupMessagesByApiRound(history)).toEqual([first, last])
})

test('the retention cut preserves a whole stream without pulling in an earlier completed batch', () => {
  const first = toolRound('a')
  const fast = toolRound('b')
  fast[0].message.stop_reason = null
  const last = toolRound('c')
  last[0].message.stop_reason = 'tool_use'
  const history = [...first, ...fast, ...last]
  expect(adjustIndexToPreserveAPIInvariants(history, 5)).toBe(2)
  expect(adjustIndexToPreserveAPIInvariants(history, 2)).toBe(2)
  expect(groupMessagesByApiRound(history)).toEqual([first, [...fast, ...last]])
  expect(normalizeMessagesForAPI(history.slice(2))).toHaveLength(2)
})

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
