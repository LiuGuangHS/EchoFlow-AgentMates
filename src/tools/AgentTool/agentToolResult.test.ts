import { expect, test } from 'bun:test'
// Start with the helpers, as callers outside the tool registry do.
import { agentToolResultSchema, type AgentToolResult, finalizeAgentTool } from './agentToolUtils.js'
import { outputSchema } from './AgentTool.js'
import { createAssistantMessage } from '../../utils/messages.js'

test('an unmetered final reply satisfies the result schema without reusing an earlier count', () => {
  const first = createAssistantMessage({ content: 'Reviewing' })
  if (!first.message.usage) throw new Error('Missing fixture usage')
  first.message.usage.input_tokens = 53
  const last = createAssistantMessage({ content: 'Review complete' })
  delete last.message.usage
  const result = finalizeAgentTool([first, last], 'agent-1', {
    prompt: 'Review', resolvedAgentModel: 'fixture', agentType: 'general-purpose',
    startTime: Date.now(), isBuiltInAgent: true, isAsync: false,
  })
  expect(outputSchema().parse({ ...result, status: 'completed', prompt: 'Review' })).toMatchObject({
    content: [{ type: 'text', text: 'Review complete' }],
    totalTokens: 0,
    usage: {
      input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: null,
      cache_read_input_tokens: null, server_tool_use: null, service_tier: null, cache_creation: null,
    },
  })
  expect(last.message).not.toHaveProperty('usage')
})

test('the tool and its helpers can read a completed result from before agentType was recorded', () => {
  const result: AgentToolResult = {
    agentId: 'agent-1',
    content: [{ type: 'text', text: 'Done' }],
    totalToolUseCount: 1,
    totalDurationMs: 50,
    totalTokens: 5,
    usage: {
      input_tokens: 3,
      output_tokens: 2,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      server_tool_use: null,
      service_tier: null,
      cache_creation: null,
    },
  }
  expect(agentToolResultSchema().parse(result)).toEqual(result)
  const completed = { ...result, status: 'completed' as const, prompt: 'Read the file' }
  expect(outputSchema().parse(completed)).toEqual(completed)
})
