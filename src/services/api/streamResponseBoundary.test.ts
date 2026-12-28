import { describe, expect, test } from 'bun:test'
import type { AssistantMessage } from '../../types/message.js'
import { createAssistantMessage } from '../../utils/messages.js'
import { StreamAssistantCommitBuffer } from './streamAssistantCommitBuffer.js'
import {
  commitOutputLimitResponse,
  createOutputLimitErrorMessage,
} from './streamResponseBoundary.js'

function toolMessage() {
  return createAssistantMessage({
    content: [{ type: 'tool_use', id: 'tool_fixture', name: 'Bash', input: {} }],
  })
}

describe('stream response boundary', () => {
  test('does not report an internal requested budget as a proven upstream limit', () => {
    for (const truncatedToolUse of [true, false]) {
      const error = createOutputLimitErrorMessage({
        stopReason: 'max_tokens', maxOutputTokens: 32_000, truncatedToolUse,
      })
      const text = JSON.stringify(error.message.content)
      expect(text).not.toContain('32000')
      expect(text).toContain('upstream length limit')
      if (truncatedToolUse) expect(text).toContain('not executed')
    }
  })
  test('drops a local tool block when max_tokens proves it was truncated', () => {
    const buffer = new StreamAssistantCommitBuffer<AssistantMessage>({
      deferToolUseCommit: true,
    })
    const thinking = createAssistantMessage({
      content: [{ type: 'thinking', thinking: 'plan', signature: 'fixture' }],
    })
    buffer.add(thinking, 'thinking')
    buffer.add(toolMessage(), 'tool_use')

    const result = commitOutputLimitResponse(buffer, 'max_tokens')
    const error = createOutputLimitErrorMessage({
      stopReason: 'max_tokens',
      maxOutputTokens: 131_072,
      truncatedToolUse: result?.truncatedToolUse ?? false,
    })

    expect(result).toEqual({
      messages: [thinking],
      truncatedToolUse: true,
    })
    expect(error).toMatchObject({
      isApiErrorMessage: true,
      error: 'max_output_tokens',
      apiError: undefined,
    })
  })

  test('keeps ordinary output-limit recovery when no tool is pending', () => {
    const buffer = new StreamAssistantCommitBuffer<AssistantMessage>()
    const text = createAssistantMessage({ content: 'text' })
    buffer.add(text, 'text')

    const result = commitOutputLimitResponse(buffer, 'max_tokens')
    const error = createOutputLimitErrorMessage({
      stopReason: 'max_tokens',
      maxOutputTokens: 32_000,
      truncatedToolUse: result?.truncatedToolUse ?? false,
    })

    expect(result).toEqual({
      messages: [text],
      truncatedToolUse: false,
    })
    expect(error.apiError).toBe('max_output_tokens')
  })

  test('handles context-window truncation and ignores normal stops', () => {
    const buffer = new StreamAssistantCommitBuffer<AssistantMessage>({
      deferToolUseCommit: true,
    })
    buffer.add(toolMessage(), 'tool_use')

    expect(commitOutputLimitResponse(buffer, 'tool_use')).toBeNull()
    const result = commitOutputLimitResponse(
      buffer,
      'model_context_window_exceeded',
    )
    const error = createOutputLimitErrorMessage({
      stopReason: 'model_context_window_exceeded',
      maxOutputTokens: 32_000,
      truncatedToolUse: result?.truncatedToolUse ?? false,
    })

    expect(result).toEqual({ messages: [], truncatedToolUse: true })
    expect(error.apiError).toBeUndefined()
  })
})
