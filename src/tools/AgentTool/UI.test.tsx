import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { expect, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import React from 'react'
import { Message } from '../../components/Message.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen, scanPositions } from '../../ink/render-to-screen.js'
import { renderSync } from '../../ink/root.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import { asAgentId } from '../../types/ids.js'
import type { AssistantMessage, ProgressMessage } from '../../types/message.js'
import type { AgentToolProgress } from '../../types/tools.js'
import * as messages from '../../utils/messages.js'
import { BashTool } from '../BashTool/BashTool.js'
import { AgentTool } from './AgentTool.js'
import type { AgentToolResult } from './agentToolResult.js'
import { renderGroupedAgentToolUse, renderToolResultMessage, renderToolUseProgressMessage } from './UI.js'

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

function renderProgress(mode: 'compact' | 'grouped', progressMessages: ReturnType<typeof agentProgress>[]) {
  if (mode === 'compact') {
    return render(renderToolUseProgressMessage(progressMessages, {
      tools: [], verbose: false, terminalSize: { columns: 120, rows: 8 },
    }))
  }
  return render(renderGroupedAgentToolUse([{
    param: { type: 'tool_use', name: 'Agent', id: 'agent', input: { description: 'Review', prompt: 'Review' } },
    isResolved: false, isError: false, isInProgress: true, progressMessages,
  }], { tools: [], shouldAnimate: false }))
}

for (const mode of ['compact', 'grouped'] as const) {
  test(`${mode} progress hides the prior token count when the last tool call has no usage`, () => {
    const first = messages.createAssistantMessage({ content: 'Reading' })
    if (!first.message.usage) throw new Error('Missing fixture usage')
    Object.assign(first.message.usage, { input_tokens: 37, cache_read_input_tokens: 4, output_tokens: 2 })
    const progress = [agentProgress(first)]
    expect(scanPositions(renderProgress(mode, progress), '43 tokens')).toHaveLength(1)
    const call = messages.createAssistantMessage({
      content: [{ type: 'tool_use', id: 'read', name: 'Read', input: {}, caller: { type: 'direct' } }],
    })
    delete call.message.usage
    const screen = renderProgress(mode, [...progress, agentProgress(call)])
    expect(scanPositions(screen, mode === 'compact' ? '1 tool use' : '0 tool uses')).toHaveLength(1)
    expect(scanPositions(screen, 'tokens')).toHaveLength(0)
  })

  test(`${mode} progress shows the unit for measured zero`, () => {
    const zero = agentProgress(messages.createAssistantMessage({ content: 'Reading' }))
    expect(scanPositions(renderProgress(mode, [zero]), '0 tool uses · 0 tokens')).toHaveLength(1)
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

function backgroundBash(command: string) {
  return messages.createAssistantMessage({
    content: [{
      type: 'tool_use', name: 'Bash', id: 'shared', caller: { type: 'direct' },
      input: { command, run_in_background: true },
    }],
  })
}

function bashReceipt(issuer: AssistantMessage, isError = false) {
  return messages.createUserMessage({
    sourceToolAssistantUUID: issuer.uuid,
    content: [{
      type: 'tool_result', tool_use_id: 'shared', is_error: isError,
      content: 'private result body',
    }],
    toolUseResult: isError ? undefined : {
      stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'task-1',
    },
  })
}

function mountAgent() {
  const parent = messages.normalizeMessages([messages.createAssistantMessage({
    content: [{
      type: 'tool_use', name: 'Agent', id: 'agent', caller: { type: 'direct' },
      input: { description: 'Review', prompt: 'Review' },
    }],
  })])[0]!
  const store = createStore(getDefaultAppState())
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let frame = ''
  stdout.setEncoding('utf8')
  stdout.on('data', chunk => { frame = Bun.stripANSI(chunk) })
  const app = renderSync(null, { stdin, stdout, stderr: stdout, patchConsole: false })
  return {
    render(updates: ProgressMessage[]) {
      const lookups = messages.buildMessageLookups([parent, ...updates], [parent])
      app.rerender(
        <AppStoreContext.Provider value={store}>
          <Message
            message={parent}
            lookups={lookups}
            progressMessagesForMessage={messages.getProgressMessagesFromLookup(parent, lookups)}
            tools={[AgentTool, BashTool]}
            commands={[]}
            inProgressToolUseIDs={new Set(['agent'])}
            verbose={false}
            addMargin={false}
            shouldAnimate={false}
            shouldShowDot={false}
            isTranscriptMode={false}
            isStatic={false}
          />
        </AppStoreContext.Provider>,
      )
      return frame.split('\n').slice(1).map(line => line.trim().replace(/^⎿\s*/, ''))
    },
    async [Symbol.asyncDispose]() {
      try {
        app.unmount()
        await app.waitUntilExit()
      } finally {
        stdin.destroy()
        stdout.destroy()
      }
    },
  }
}

test.each(['replay', 'live'])(
  'Agent shows only the completed background Bash call (%s)',
  async mode => {
    await using view = mountAgent()
    const call = backgroundBash('echo done')
    const updates = messages.normalizeMessages([call, bashReceipt(call)]).map(agentProgress)
    if (mode === 'live') {
      expect(view.render(updates.slice(0, 1))).toEqual(['Bash(echo done)', 'Running…'])
    }
    expect(view.render(updates)).toEqual(['Bash(echo done)'])
  },
)

test('Agent repaints only the issuing Bash call when two turns reuse its ID', async () => {
  await using view = mountAgent()
  const old = backgroundBash('echo old')
  const current = backgroundBash('echo current')
  const updates = messages.normalizeMessages([
    old, messages.createUserMessage({ content: 'Next turn' }), current,
    bashReceipt(old, true), bashReceipt(current),
  ]).map(agentProgress)
  expect(view.render(updates.slice(0, 3))).toEqual([
    'Bash(echo old)', 'Running…', 'Bash(echo current)', 'Running…',
  ])
  expect(view.render(updates.slice(0, 4))).toEqual([
    'Bash(echo old)', 'Bash(echo current)', 'Running…',
  ])
  expect(view.render(updates)).toEqual(['Bash(echo old)', 'Bash(echo current)'])
})
