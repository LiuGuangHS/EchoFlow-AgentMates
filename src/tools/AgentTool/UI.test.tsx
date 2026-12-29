import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { expect, spyOn, test } from 'bun:test'
import React from 'react'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen, scanPositions } from '../../ink/render-to-screen.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import { asAgentId } from '../../types/ids.js'
import type { AgentToolProgress } from '../../types/tools.js'
import * as messages from '../../utils/messages.js'
import type { AgentToolResult } from './agentToolResult.js'
import { renderToolResultMessage, renderToolUseProgressMessage } from './UI.js'

const legacyUsage = {
  input_tokens: 21,
  output_tokens: 9,
  cache_creation_input_tokens: null,
  cache_read_input_tokens: 3,
  server_tool_use: null,
  service_tier: null,
  cache_creation: null,
} satisfies AgentToolResult['usage']

function render(node: React.ReactNode) {
  return renderToScreen(
    <TerminalSizeContext.Provider value={{ columns: 120, rows: 32 }}>
      <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
        {node}
      </AppStoreContext.Provider>
    </TerminalSizeContext.Provider>,
    120,
  ).screen
}

function completionUsage(usage: AgentToolResult['usage']) {
  const createMessage = spyOn(messages, 'createAssistantMessage')
  try {
    const result = renderToolResultMessage({
      status: 'completed',
      agentId: 'worker',
      prompt: 'Review',
      content: [],
      totalTokens: 33,
      totalToolUseCount: 1,
      totalDurationMs: 1200,
      usage,
    }, [], { tools: [], verbose: false, theme: 'dark' })
    const screen = render(result)
    expect(scanPositions(screen, 'Done (1 tool use · 33 tokens')).toHaveLength(1)
    expect(scanPositions(screen, 'API calls:')).toHaveLength(0)
    return createMessage.mock.calls[0]?.[0].usage
  } finally {
    createMessage.mockRestore()
  }
}

test('replayed Agent results preserve nullable counters and mark absent usage details as unknown', () => {
  expect(completionUsage(legacyUsage)).toEqual({
    ...legacyUsage,
    fallback_credit: null,
    output_tokens_details: null,
    inference_geo: null,
    iterations: null,
    speed: null,
  })
})

test('completed Agent results retain the assistant usage including reported credit and thinking tokens', () => {
  const usage: BetaUsage = {
    ...legacyUsage,
    fallback_credit: { status: { type: 'redeemed' } },
    output_tokens_details: { thinking_tokens: 5 },
    inference_geo: 'us',
    iterations: [],
    speed: 'fast',
  }
  expect(completionUsage(usage)).toEqual(usage)
})

function agentProgress(message: AgentToolProgress['message']) {
  return messages.createProgressMessage<AgentToolProgress>({
    toolUseID: 'assistant',
    parentToolUseID: 'agent',
    data: {
      type: 'agent_progress',
      agentId: asAgentId('a0123456789abcdef'),
      prompt: 'Review',
      message,
    },
  })
}

test('Agent progress skips forwarded shell output while keeping the assistant message visible', () => {
  const progress = renderToolUseProgressMessage([
    agentProgress(messages.createAssistantMessage({ content: 'Reviewing the parser' })),
    messages.createProgressMessage({
      toolUseID: 'shell',
      parentToolUseID: 'agent',
      data: {
        type: 'bash_progress',
        output: 'shell output',
        fullOutput: 'shell output',
        elapsedTimeSeconds: 1,
        totalLines: 1,
      },
    }),
  ], { tools: [], verbose: false })
  const screen = render(progress)
  expect(scanPositions(screen, 'Reviewing the parser')).toHaveLength(1)
  expect(scanPositions(screen, 'shell output')).toHaveLength(0)
})

test('only hidden tool calls count toward the progress overflow and results take no display rows', () => {
  const [result] = messages.normalizeMessages([messages.createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: 'read', content: 'file contents' }],
  })])
  const progress = renderToolUseProgressMessage([
    agentProgress(messages.createAssistantMessage({ content: 'Starting review' })),
    agentProgress(messages.createAssistantMessage({
      content: [{ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/fixture' }, caller: { type: 'direct' } }],
    })),
    agentProgress(result),
    ...['Parsing', 'Checking', 'Finishing'].map(content =>
      agentProgress(messages.createAssistantMessage({ content })),
    ),
  ], { tools: [], verbose: false })
  const screen = render(progress)
  expect(scanPositions(screen, '+1 more tool use')).toHaveLength(1)
  expect(scanPositions(screen, 'Starting review')).toHaveLength(0)
  expect(scanPositions(screen, 'file contents')).toHaveLength(0)
  for (const text of ['Parsing', 'Checking', 'Finishing']) {
    expect(scanPositions(screen, text)).toHaveLength(1)
  }
})
