import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import * as config from '../utils/config.js'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '../utils/messages.js'
import { fireCompanionObserver } from './observer.js'

beforeEach(() => {
  spyOn(config, 'getGlobalConfig').mockReturnValue({
    ...config.DEFAULT_GLOBAL_CONFIG,
    companion: { name: 'Test', personality: 'Curious', hatchedAt: 1 },
  })
  spyOn(Math, 'random').mockReturnValue(0)
})

afterEach(() => mock.restore())

test('the companion reacts to text blocks in the latest REPL assistant message', async () => {
  const react = mock()
  await fireCompanionObserver([
    createAssistantMessage({ content: 'Fix the bug' }),
    createAssistantMessage({ content: [
      { type: 'thinking', thinking: 'debug', signature: 'fixture' },
      { type: 'text', text: 'Here is an example', citations: null },
      { type: 'text', text: 'const value = 1', citations: null },
    ] }),
    createSystemMessage('error', 'warning'),
  ], react)

  expect(react.mock.calls).toEqual([['Fancy!']])
})

test('a tool-only assistant message and its result do not reuse an earlier reply', async () => {
  const react = mock()
  await fireCompanionObserver([
    createAssistantMessage({ content: 'Fix the bug' }),
    createAssistantMessage({ content: [
      { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: 'error.log' } },
    ] }),
    createUserMessage({ content: [
      { type: 'tool_result', tool_use_id: 'read', content: 'error' },
    ] }),
  ], react)

  expect(react).not.toHaveBeenCalled()
})
