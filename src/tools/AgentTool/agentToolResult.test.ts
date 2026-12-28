import { expect, test } from 'bun:test'
// Start with the helpers, as callers outside the tool registry do.
import { agentToolResultSchema, type AgentToolResult } from './agentToolUtils.js'
import { outputSchema } from './AgentTool.js'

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
