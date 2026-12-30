import { describe, expect, test } from 'bun:test'
import { addCacheBreakpoints } from '../services/api/claude.js'
import { asAgentId } from '../types/ids.js'
import {
  createAssistantAPIErrorMessage,
  createAssistantMessage,
  createProgressMessage,
  createUserInterruptionMessage,
  createUserMessage,
  ensureToolResultPairing,
  INTERRUPT_MESSAGE_FOR_TOOL_USE,
  normalizeMessages,
  normalizeMessagesForAPI,
} from './messages.js'
import { isResultSuccessful, normalizeMessage } from './queryHelpers.js'

describe('isResultSuccessful', () => {
  test('treats user interruption during tool use as a normal terminal result', () => {
    const interruption = createUserInterruptionMessage({ toolUse: true })

    expect(isResultSuccessful(interruption, 'tool_use')).toBe(true)
  })

  test('does not treat an ordinary user prompt as successful after tool_use', () => {
    const ordinaryPrompt = createUserInterruptionMessage({ toolUse: true })
    ordinaryPrompt.message.content = [
      {
        type: 'text',
        text: `${INTERRUPT_MESSAGE_FOR_TOOL_USE} keep going`,
      },
    ]

    expect(isResultSuccessful(ordinaryPrompt, 'tool_use')).toBe(false)
  })
})

describe('normalizeMessage', () => {
  const call = { type: 'tool_use', id: 'Read:0', name: 'Read', input: {} } as const
  const result = { type: 'tool_result', tool_use_id: call.id, content: 'ok' } as const

  test('keeps the issuing UUID on the SDK receipt alone when splitting a user turn', () => {
    const issuer = createAssistantMessage({ content: [call] })
    const receipt = createUserMessage({
      content: [result, { type: 'text', text: 'continue' }],
      sourceToolAssistantUUID: issuer.uuid,
      toolUseResult: 'output',
      mcpMeta: { _meta: { traceId: 'fixture' } },
    })
    const [frame, prompt] = [...normalizeMessage(receipt)]
    expect(frame).toMatchObject({
      type: 'user',
      parent_tool_use_id: null,
      sourceToolAssistantUUID: issuer.uuid,
      tool_use_result: { content: 'output', _meta: { traceId: 'fixture' } },
      message: { role: 'user', content: [result] },
    })
    expect(prompt).not.toHaveProperty('sourceToolAssistantUUID')
    const paired = ensureToolResultPairing(normalizeMessagesForAPI([issuer, receipt]))
    const request = addCacheBreakpoints(paired, false)
    expect(request[1]?.content[0]).toEqual(result)
    expect(JSON.stringify(request)).not.toContain('sourceToolAssistantUUID')
  })

  test('ignores blank or invalid issuers and never substitutes the receipt or its parent', () => {
    const receipt = createUserMessage({ content: [result] })
    for (const sourceToolAssistantUUID of [undefined, null, '  ', 42]) {
      const restored = JSON.parse(JSON.stringify({
        ...receipt, parentUuid: crypto.randomUUID(), sourceToolAssistantUUID,
      }))
      const [frame] = [...normalizeMessage(restored)]
      expect(frame).toHaveProperty('uuid', receipt.uuid)
      expect(frame).not.toHaveProperty('sourceToolAssistantUUID')
    }
  })

  test.each(['agent_progress', 'skill_progress'] as const)(
    'keeps explicit issuers across repeated tool IDs in %s and leaves legacy receipts unassigned',
    type => {
      const first = createAssistantMessage({ content: [call] })
      const second = createAssistantMessage({ content: [call] })
      const parallel = createAssistantMessage({ content: [call, { ...call, id: 'Read:1' }] })
      for (const message of normalizeMessages([parallel])) {
        const progress = createProgressMessage({
          parentToolUseID: 'parent', toolUseID: 'progress',
          data: { type, message, agentId: asAgentId('worker'), prompt: 'Read' },
        })
        const [frame] = [...normalizeMessage(progress)]
        expect(frame).toMatchObject({
          type: 'assistant', parent_tool_use_id: 'parent', uuid: message.uuid,
          sourceToolAssistantUUID: parallel.uuid,
        })
      }
      for (const sourceToolAssistantUUID of [second.uuid, first.uuid, undefined]) {
        const receipt = createUserMessage({ content: [result], sourceToolAssistantUUID })
        const [row] = normalizeMessages([receipt])
        expect(row?.sourceToolAssistantUUID).toBe(sourceToolAssistantUUID)
        const progress = createProgressMessage({
          parentToolUseID: 'parent', toolUseID: 'progress',
          data: { type, message: row!, agentId: asAgentId('worker'), prompt: 'Read' },
        })
        const [frame] = [...normalizeMessage(progress)]
        expect(frame).toMatchObject({ type: 'user', parent_tool_use_id: 'parent', uuid: receipt.uuid })
        if (sourceToolAssistantUUID) {
          expect(frame).toHaveProperty('sourceToolAssistantUUID', sourceToolAssistantUUID)
        } else {
          expect(frame).not.toHaveProperty('sourceToolAssistantUUID')
        }
      }
    },
  )

  // The desktop server localizes synthetic errors by the code on the SDK
  // assistant frame; dropping it here left them in English (#1544).
  test('keeps the business error code on synthetic API errors', () => {
    const [frame] = [...normalizeMessage(createAssistantAPIErrorMessage({
      content: 'Auto-compact is thrashing',
      error: 'invalid_request',
      businessErrorCode: 'autocompact_thrashing',
    }))]

    expect(frame).toMatchObject({
      type: 'assistant',
      error: 'invalid_request',
      businessErrorCode: 'autocompact_thrashing',
    })
  })

  test('does not add a code to ordinary API errors', () => {
    const [frame] = [...normalizeMessage(createAssistantAPIErrorMessage({
      content: 'upstream failed',
      error: 'unknown',
    }))]

    expect(frame).not.toHaveProperty('businessErrorCode')
  })
})
