import type {
  BetaMessage,
  BetaMessageDeltaUsage,
  BetaRawMessageDeltaEvent,
  BetaUsage,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { describe, expect, spyOn, test } from 'bun:test'
import type { PromptCommand } from '../commands.js'
import type { QueryParams } from '../query.js'
import type { QueryUsage } from '../query/requestUsage.js'
import { normalizeUsage } from '../services/api/emptyUsage.js'
import type { ToolUseContext } from '../Tool.js'
import type { AgentDefinition } from '../tools/AgentTool/loadAgentsDir.js'
import { createFileStateCacheWithSizeLimit } from './fileStateCache.js'
import {
  createSubagentContext,
  prepareForkedCommandContext,
  runForkedAgent,
} from './forkedAgent.js'
import { createAssistantMessage, createSystemStreamingFallbackMessage } from './messages.js'
import { asSystemPrompt } from './systemPromptType.js'

const makeAgent = (agentType: string): AgentDefinition => ({
  agentType,
  whenToUse: `Use ${agentType}`,
  source: 'built-in',
  baseDir: 'built-in',
  getSystemPrompt: () => `${agentType} prompt`,
})

function makeContext(activeAgents: AgentDefinition[]): ToolUseContext {
  return {
    getAppState: () => ({
      toolPermissionContext: {
        alwaysAllowRules: { command: [] },
      },
    }),
    options: {
      agentDefinitions: { activeAgents },
    },
  } as unknown as ToolUseContext
}

test('subagent actions keep the parent’s Computer Use turn identity', () => {
  const parent = {
    ...makeContext([]),
    abortController: new AbortController(),
    computerUseTurn: Symbol(),
    readFileState: createFileStateCacheWithSizeLimit(1),
  }
  const child = createSubagentContext(parent)
  expect(child.computerUseTurn).toBe(parent.computerUseTurn)
  expect(child.abortController).not.toBe(parent.abortController)
})

describe('prepareForkedCommandContext', () => {
  const command: PromptCommand = {
    type: 'prompt',
    progressMessage: 'running',
    contentLength: 0,
    source: 'builtin',
    getPromptForCommand: async (args) => [{ type: 'text', text: args }],
  }

  test('uses explicit agent and prompt overrides for dynamic forked commands', async () => {
    const prepared = await prepareForkedCommandContext(
      command,
      'debugger fix tests',
      makeContext([makeAgent('general-purpose'), makeAgent('debugger')]),
      {
        agentType: 'debugger',
        promptArgs: 'fix tests',
        requireAgentType: true,
      },
    )

    expect(prepared.baseAgent.agentType).toBe('debugger')
    expect(prepared.skillContent).toBe('fix tests')
  })

  test('throws when a required explicit agent is unavailable', async () => {
    await expect(
      prepareForkedCommandContext(
        command,
        'debugger fix tests',
        makeContext([makeAgent('general-purpose')]),
        {
          agentType: 'debugger',
          promptArgs: 'fix tests',
          requireAgentType: true,
        },
      ),
    ).rejects.toThrow('Agent not available: debugger')
  })
})

describe('runForkedAgent usage', () => {
  // Gateways can omit output at start and send only changed counters in deltas.
  type StartUsage = Pick<BetaUsage, 'input_tokens'> & Partial<BetaUsage>
  type DeltaUsage = Pick<BetaMessageDeltaUsage, 'output_tokens'> & Partial<BetaMessageDeltaUsage>
  type Frame = Parameters<QueryUsage['observe']>[0] | {
    type: 'stream_event'
    event:
      | { type: 'message_start'; message: Omit<BetaMessage, 'usage'> & { usage: StartUsage } }
      | { type: 'message_delta'; delta: Partial<BetaRawMessageDeltaEvent['delta']>; usage: DeltaUsage }
  }
  const request = { type: 'stream_request_start' } as const
  const stop = { type: 'stream_event', event: { type: 'message_stop' } } as const
  const start = (usage: StartUsage): Frame => ({
    type: 'stream_event',
    event: {
      type: 'message_start',
      message: {
        id: 'reused', type: 'message', role: 'assistant', model: 'fixture', content: [],
        container: null, context_management: null, diagnostics: null,
        stop_reason: null, stop_sequence: null, stop_details: null, usage,
      },
    },
  })
  const delta = (usage: DeltaUsage): Frame => ({
    type: 'stream_event',
    event: { type: 'message_delta', delta: {}, usage },
  })

  function reply(usage: Partial<BetaUsage>) {
    const response = createAssistantMessage({ content: 'reply', usage: normalizeUsage(usage) })
    response.message.id = 'reused'
    response.message.model = 'fixture'
    return response
  }

  async function replay(...frames: Frame[]) {
    const source: { query(params: QueryParams): AsyncIterable<Frame> } = await import('../query.js')
    const query = spyOn(source, 'query').mockImplementation(
      async function* () {
        yield* frames
        return { reason: 'completed' } as const
      },
    )
    try {
      return await runForkedAgent({
        promptMessages: [],
        skipTranscript: true,
        forkLabel: 'usage-fixture',
        querySource: 'insights',
        canUseTool: async () => {
          throw new Error('Unexpected tool call')
        },
        cacheSafeParams: {
          systemPrompt: asSystemPrompt([]),
          userContext: {},
          systemContext: {},
          forkContextMessages: [],
          toolUseContext: {
            ...makeContext([]),
            abortController: new AbortController(),
            readFileState: createFileStateCacheWithSizeLimit(1),
          },
        },
      })
    } finally {
      query.mockRestore()
    }
  }

  test('empty forks own separate usage counters', async () => {
    const first = await replay()
    const second = await replay()
    expect(first.totalUsage.server_tool_use).not.toBe(second.totalUsage.server_tool_use)
    expect(first.totalUsage.cache_creation).not.toBe(second.totalUsage.cache_creation)
    expect(first.totalUsage.iterations).not.toBe(second.totalUsage.iterations)
  })

  test('merges cumulative deltas with initial cache and tool usage exactly once', async () => {
    const initial = {
      input_tokens: 7,
      output_tokens: 0,
      cache_read_input_tokens: 11,
      cache_creation_input_tokens: 8,
      cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 5 },
      server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
    }
    const tail = { output_tokens: 9, output_tokens_details: { thinking_tokens: 4 } }
    const early = reply(initial)
    const late = reply({ ...initial, ...tail })
    const { totalUsage, messages } = await replay(
      request, start(initial), early, delta({ output_tokens: 2 }),
      delta(tail), delta(tail), stop, stop, late,
    )
    expect(totalUsage).toMatchObject({ ...initial, ...tail })
    expect(messages).toEqual([early, late])
  })

  test('replayed start and stop frames within one request do not bill another turn', async () => {
    const header = start({ input_tokens: 7, output_tokens: 0 })
    const { totalUsage } = await replay(
      request, header, delta({ output_tokens: 2 }), stop,
      header, delta({ output_tokens: 9 }), stop,
    )
    expect(totalUsage).toMatchObject({ input_tokens: 7, output_tokens: 9 })
  })

  test('keeps separate requests when a gateway reuses message ids or omits the stop', async () => {
    const { totalUsage } = await replay(
      request, start({ input_tokens: 7, cache_read_input_tokens: 6 }),
      delta({ output_tokens: 2 }),
      request, start({ input_tokens: 3 }), delta({ output_tokens: 5 }), stop,
    )
    expect(totalUsage).toMatchObject({
      input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 6,
    })
  })

  test('counts a broken stream and its non-streaming fallback once each', async () => {
    const fallback = createSystemStreamingFallbackMessage('stream_error')
    const response = reply({ input_tokens: 11, output_tokens: 13 })
    const { totalUsage, messages } = await replay(
      request, start({ input_tokens: 7 }), delta({ output_tokens: 5 }),
      fallback, response, response,
    )
    expect(totalUsage).toMatchObject({ input_tokens: 18, output_tokens: 18 })
    expect(messages).toEqual([fallback, response, response])
  })

  test('counts assistant-only requests and ignores synthetic errors', async () => {
    const { totalUsage } = await replay(
      request, reply({ input_tokens: 4, output_tokens: 6 }),
      { ...reply({ input_tokens: 20 }), isApiErrorMessage: true },
      createAssistantMessage({ content: 'synthetic', usage: normalizeUsage({ input_tokens: 30 }) }),
      request, reply({ input_tokens: 8, output_tokens: 1 }),
    )
    expect(totalUsage).toMatchObject({ input_tokens: 12, output_tokens: 7 })
  })

  test('keeps deltas through EOF and skips a start-only attempt before retry', async () => {
    const { totalUsage } = await replay(
      request, start({ input_tokens: 31, cache_read_input_tokens: 8 }),
      reply({ input_tokens: 31 }),
      createSystemStreamingFallbackMessage('stream_retry'),
      start({ input_tokens: 7 }), delta({ output_tokens: 2 }), delta({ output_tokens: 9 }),
    )
    expect(totalUsage).toMatchObject({
      input_tokens: 7, output_tokens: 9, cache_read_input_tokens: 0,
    })
  })

  test('keeps a provider receipt on an interrupted opening frame and replaces it on later deltas', async () => {
    const opening = start(normalizeUsage({ input_tokens: 31, cost_usd: 0.5 }))
    const correction = delta(normalizeUsage({ output_tokens: 2, cost_usd: 0.2 }))
    const { totalUsage } = await replay(
      request, opening, createSystemStreamingFallbackMessage('stream_retry'),
      opening, correction, correction, stop, stop,
    )
    expect(totalUsage).toMatchObject({
      input_tokens: 62, output_tokens: 2, cost: { amount: 0.7, currency: 'USD' },
    })
  })
})
