import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import type { Tool, ToolUseContext } from '../Tool.js'
import type { QueryParams } from '../query.js'
import type { ForkedAgentResult } from '../utils/forkedAgent.js'
import { readLegacyProductEnv } from '../shared/brandCompatibility.js'

const outputCases = {
  'limit-on': [8000, 64000],
  'limit-off': [32000],
  'limit-explicit': [12000],
  'limit-context': [8000],
  'limit-abort': [8000],
  'limit-repeat': [8000, 64000],
}
const fallbackCases = {
  'fallback-404-on': [8000, 8000, 64000, 64000],
  'fallback-eof-on': [8000, 8000, 64000, 64000],
  'fallback-404-repeat': [8000, 8000, 64000, 64000],
  'fallback-eof-off': [32000, 32000],
  'fallback-404-explicit': [12000, 12000],
  'fallback-eof-context': [8000, 8000],
  'fallback-404-abort': [8000, 8000],
  'fallback-404-tool': [8000, 8000],
  'fallback-eof-tool-only': [8000, 8000],
  'fallback-404-fork-tool-only': [8000, 8000],
  'fallback-eof-fork-tool-only': [8000, 8000],
  'fallback-eof-fork-text-tool': [8000, 8000],
  'fallback-eof-server-tool': [8000, 8000],
  'fallback-404-tool-complete': [8000, 8000, 8000, 8000],
}
const scenarios = [...Object.keys(outputCases) as (keyof typeof outputCases)[], ...Object.keys(fallbackCases) as (keyof typeof fallbackCases)[], 'chat-eof', 'chat-length', 'chat-error', 'chat-completed', 'responses-incomplete', 'responses-failed', 'responses-done-only', 'anthropic-duplicate', 'anthropic-eof', 'anthropic-terminal-without-stop', 'anthropic-truncated', 'chat-malformed-corrected', 'chat-malformed-repeated', 'chat-mixed-corrected'] as const
type Scenario = typeof scenarios[number]
const resultPrefix = 'PROXY_TOOL_COMMIT_RESULT:'
const childScenario = readLegacyProductEnv('PROXY_TOOL_COMMIT_SCENARIO')

// Loading the real query graph in a shared Bun test process can cache runtime
// modules before later mock.module tests install their fixtures. Keep every
// production import and process-global bootstrap mutation in a fresh child.
async function runScenario(root: string, scenario: Scenario) {
  ;(globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }).MACRO = { BUILD_TIME: '' }
  const { randomUUID } = await import('node:crypto')
  const { mkdir, writeFile } = await import('node:fs/promises')
  const budgets: number[] = []
  const streams: boolean[] = []
  const replies: string[] = []
  const errors: string[] = []
  let tombstones = 0
  let resumed = false
  if (scenario in outputCases || scenario in fallbackCases || scenario === 'anthropic-truncated') {
    const config = process.env.CLAUDE_CONFIG_DIR!
    await mkdir(config, { recursive: true })
    await writeFile(join(config, 'settings.json'), JSON.stringify({
      outputLimitRetry: scenario.endsWith('-off') ? 'off' : 'on',
    }))
    if (scenario.endsWith('-explicit')) process.env.CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS = '12000'
  }
  const { z } = await import('zod')
  const { openaiChatStreamToAnthropic } = await import('../server/proxy/streaming/openaiChatStreamToAnthropic.js')
  const { openaiResponsesStreamToAnthropic } = await import('../server/proxy/streaming/openaiResponsesStreamToAnthropic.js')
  const bootstrap = await import('../bootstrap/state.js')
  bootstrap.setCwdState(root)
  bootstrap.setOriginalCwd(root)
  bootstrap.setProjectRoot(root)
  process.chdir(root)
  const { query } = await import('../query.js')
  const { queryModelWithStreaming: callModel } = await import('../services/api/claude.js')
  const { getDefaultAppState } = await import('../state/AppStateStore.js')
  const { createUserMessage } = await import('../utils/messages.js')
  const { asSystemPrompt } = await import('../utils/systemPromptType.js')
  const { enableConfigs } = await import('../utils/config.js')
  enableConfigs()
  let executions = 0
  const committedToolIds: string[] = []
  let requests = 0
  let maxTurnsReached = false
  const executedPaths: string[] = []
  const feedback: Array<{ request: number; id: string; error: boolean; content: string }> = []
  const correctionScenario = scenario === 'chat-malformed-corrected' || scenario === 'chat-mixed-corrected'
  const repeatedMalformed = scenario === 'chat-malformed-repeated'
  const malformedScenario = correctionScenario || repeatedMalformed
  const target = join(root, `${scenario}.txt`)
  const input = { file_path: target, content: 'written exactly once' }
  const args = JSON.stringify(input)
  const malformedArgs = JSON.stringify({ file_path: target }).slice(0, -1) + ',"content": invalid}'
  const isChat = scenario.startsWith('chat-')
  let wire = isChat
    ? chatTool(args, scenario === 'chat-completed' ? 'tool_calls' : scenario === 'chat-length' ? 'length' : undefined)
    : responsesTool(args, scenario === 'responses-done-only' ? 'completed' : scenario === 'responses-failed' ? 'failed' : 'incomplete', scenario === 'responses-done-only')
  if (scenario.startsWith('anthropic-')) {
    wire = event('message_start', { message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-model',
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } })
    const blocks = scenario === 'anthropic-duplicate' ? [0, 1] : [0]
    for (const index of blocks) {
      wire += event('content_block_start', { index, content_block: { type: 'tool_use', id: 'call_fixture', name: 'FixtureWrite', input: {} } })
        + event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: args } })
        + event('content_block_stop', { index })
        + event('content_block_stop', { index })
    }
    // anthropic-eof ends before any stop_reason; anthropic-terminal-without-stop
    // sends the terminal stop_reason but loses message_stop (#1481).
    if (scenario !== 'anthropic-eof') wire += event('message_delta', { delta: { stop_reason: scenario === 'anthropic-truncated' ? 'max_tokens' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } })
    if (scenario === 'anthropic-duplicate') wire += event('message_stop', {})
  }
  if (scenario === 'chat-error') wire += `data: ${JSON.stringify({ error: { type: 'server_error', message: 'fixture upstream failure' } })}\n\n`
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json() as { stream?: boolean; max_tokens: number; messages?: Array<{ content?: unknown }> }
    budgets.push(body.max_tokens)
    requests++
    if (scenario in fallbackCases) {
      streams.push(Boolean(body.stream))
      if (body.stream) return scenario.startsWith('fallback-404')
        ? Response.json({ type: 'error', error: { type: 'not_found_error', message: 'No stream' } }, { status: 404 })
        : new Response('', { headers: { 'content-type': 'text/event-stream' } })
      if (requests > 2) resumed = JSON.stringify(body.messages).includes('part-1')
      const context = scenario.endsWith('-context') ||
        (scenario.startsWith('fallback-eof') && scenario.endsWith('-tool-only'))
      const tool = requests === 2 && scenario.includes('-tool')
      const stopReason = context ? 'model_context_window_exceeded'
        : tool && scenario.endsWith('-complete') ? 'tool_use'
        : requests === 2 || scenario.endsWith('-repeat') ? 'max_tokens' : 'end_turn'
      const content = [
        ...(!scenario.endsWith('-tool-only') ? [{ type: 'text', text: requests === 2 ? 'part-1' : 'part-2' }] : []),
        ...(tool ? [{ type: scenario.endsWith('-server-tool') ? 'server_tool_use' : 'tool_use', id: 'call_fixture', name: 'FixtureWrite', input }] : []),
      ]
      return Response.json({
        id: 'msg_' + requests, type: 'message', role: 'assistant', model: 'fixture-model', content,
        stop_reason: stopReason,
        stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 },
      })
    }
    if (scenario in outputCases) {
      if (requests === 2) resumed = JSON.stringify(body.messages).includes('part-1')
      const reason = scenario === 'limit-context' ? 'model_context_window_exceeded'
        : requests === 1 || scenario === 'limit-repeat' ? 'max_tokens' : 'end_turn'
      const response = event('message_start', { message: { id: 'msg_' + requests, type: 'message', role: 'assistant',
        model: 'fixture-model', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })
        + event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'part-' + requests } })
        + event('content_block_stop', { index: 0 })
        + event('message_delta', { delta: { stop_reason: reason }, usage: { output_tokens: 5 } })
        + event('message_stop', {})
      return new Response(response, { headers: { 'content-type': 'text/event-stream' } })
    }
    for (const message of body.messages ?? []) {
      if (!Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (block?.type === 'tool_result') feedback.push({ request: requests, id: block.tool_use_id, error: block.is_error === true, content: JSON.stringify(block.content) })
      }
    }
    if (malformedScenario) {
      let calls: Array<{ id: string; arguments: string }> = []
      if (requests === 1 || repeatedMalformed) {
        calls = [{ id: repeatedMalformed ? `call_invalid_${requests}` : 'call_fixture', arguments: malformedArgs }]
        if (scenario === 'chat-mixed-corrected') calls.unshift({ id: 'call_valid', arguments: JSON.stringify({ ...input, file_path: join(root, 'already-written.txt') }) })
      } else if (requests === 2) calls = [{ id: 'call_corrected', arguments: args }]
      const correctedWire = calls.length
        ? chatTools(calls)
        : `data: ${JSON.stringify({ choices: [{ delta: { content: 'complete' }, finish_reason: 'stop' }] })}\n\n`
      return new Response(openaiChatStreamToAnthropic(upstream(correctedWire), 'fixture-model'), { headers: { 'content-type': 'text/event-stream' } })
    }
    const stream = requests === 1
      ? (scenario.startsWith('anthropic-') ? upstream(wire) : isChat ? openaiChatStreamToAnthropic(upstream(wire), 'fixture-model') : openaiResponsesStreamToAnthropic(upstream(wire), 'fixture-model'))
      : openaiChatStreamToAnthropic(upstream(`data: ${JSON.stringify({ choices: [{ delta: { content: 'complete' }, finish_reason: 'stop' }] })}\n\n`), 'fixture-model')
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  } })
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.port}`
  const tool = {
    name: 'FixtureWrite', inputSchema: z.object({ file_path: z.string(), content: z.string() }),
    prompt: async () => 'Write a fixture file', maxResultSizeChars: 1000, isConcurrencySafe: () => false, isReadOnly: () => false,
    isEnabled: () => true, userFacingName: () => 'fixture write', description: async () => 'Write a fixture file',
    call: async (value: typeof input) => {
      executions++
      executedPaths.push(value.file_path)
      await writeFile(value.file_path, value.content)
      return { data: 'written' }
    },
    mapToolResultToToolResultBlockParam: (data: string, id: string) => ({ type: 'tool_result', tool_use_id: id, content: data }),
  } as unknown as Tool
  let state = getDefaultAppState()
  const toolUseContext = {
    options: { commands: [], debug: false, mainLoopModel: 'fixture-model', tools: [tool], verbose: false,
      thinkingConfig: { type: 'disabled' }, mcpClients: [], mcpResources: {}, isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: [], allAgents: [] } },
    abortController: new AbortController(), readFileState: new Map(),
    getAppState: () => state, setAppState: (update: (value: typeof state) => typeof state) => { state = update(state) },
    setInProgressToolUseIDs: () => {}, setResponseLength: () => {},
    updateFileHistoryState: () => {}, updateAttributionState: () => {}, messages: [],
  } as unknown as ToolUseContext
  const params: QueryParams = {
    messages: [createUserMessage({ content: 'Run the fixture write once' })],
    systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
    canUseTool: async (_tool, value) => ({ behavior: 'allow', updatedInput: value }),
    toolUseContext, querySource: 'sdk', maxTurns: malformedScenario ? 3 : 2,
    deps: { callModel, microcompact: async messages => ({ messages }), autocompact: async () => ({}), uuid: randomUUID },
  }
  try {
    let fork: ForkedAgentResult | undefined
    const forkEvents: string[] = []
    if (scenario.includes('-fork-')) {
      const { runForkedAgent } = await import('../utils/forkedAgent.js')
      const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
      fork = await runForkedAgent({
        promptMessages: params.messages,
        cacheSafeParams: {
          systemPrompt: params.systemPrompt, userContext: {}, systemContext: {}, forkContextMessages: [],
          toolUseContext: { ...toolUseContext, readFileState: createFileStateCacheWithSizeLimit(1) },
        },
        canUseTool: params.canUseTool,
        querySource: 'insights',
        forkLabel: 'fallback-usage',
        skipTranscript: true,
        maxTurns: params.maxTurns,
        onStreamEvent: event => forkEvents.push(event.type),
        onMessage: message => {
          if (message.type === 'system') forkEvents.push(message.subtype)
          else if (message.type === 'assistant') forkEvents.push(message.error ?? 'assistant')
          else forkEvents.push(message.type)
        },
      })
    }
    for await (const message of fork?.messages ?? query(params)) {
      if (message.type === 'tombstone') tombstones++
      if (message.type === 'attachment' && message.attachment.type === 'max_turns_reached') maxTurnsReached = true
      if (message.type === 'assistant') {
        if (scenario.endsWith('-abort')) toolUseContext.abortController.abort()
        if (scenario in fallbackCases) {
          const text = message.message.content.map(block => block.type === 'text' ? block.text : '').join('')
          if (message.isApiErrorMessage) errors.push(text)
          else replies.push(text)
        }
        for (const block of message.message.content) {
          if (block.type === 'tool_use') committedToolIds.push(block.id)
        }
      }
    }
    return {
      budgets, streams, replies, errors, tombstones, resumed, executions, requests,
      committedToolIds, executedPaths, feedback, maxTurnsReached,
      input: bootstrap.getTotalInputTokens(), output: bootstrap.getTotalOutputTokens(),
      forkEvents, forkUsage: fork?.totalUsage,
    }
  } finally {
    toolUseContext.abortController.abort()
    server.stop(true)
  }
}

function upstream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

function event(type: string, fields: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
}

function chatTools(calls: Array<{ id: string; arguments: string }>): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: calls.map((call, index) => ({
    index, id: call.id, type: 'function', function: { name: 'FixtureWrite', arguments: call.arguments },
  })) }, finish_reason: 'tool_calls' }] })}\n\n`
}

function chatTool(argumentsJson: string, finish?: string): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{
    index: 0, id: 'call_fixture', type: 'function',
    function: { name: 'FixtureWrite', arguments: argumentsJson },
  }] }, finish_reason: finish ?? null }] })}\n\n`
}

function responsesTool(argumentsJson: string, terminal: 'completed' | 'incomplete' | 'failed', doneOnly = false): string {
  return event('response.created', { response: { id: 'resp_fixture', model: 'fixture-model' } })
    + event('response.output_item.added', { output_index: 0, item: {
      id: 'fc_fixture', type: 'function_call', call_id: 'call_fixture', name: 'FixtureWrite', arguments: '',
    } })
    + (doneOnly ? '' : event('response.function_call_arguments.delta', { item_id: 'fc_fixture', delta: argumentsJson }))
    + event('response.function_call_arguments.done', { item_id: 'fc_fixture', arguments: argumentsJson })
    + event(`response.${terminal}`, { response: {
      status: terminal,
      ...(terminal === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
      ...(terminal === 'failed' ? { error: { type: 'server_error', message: 'fixture upstream failure' } } : {}),
      usage: { input_tokens: 10, output_tokens: 5 },
    } })
}

for (const scenario of scenarios) {
  if (childScenario && childScenario !== scenario) continue
  test(`real API and query executor commit boundary: ${scenario}`, async () => {
    if (childScenario) {
      const result = await runScenario(process.env.HOME!, scenario)
      console.log(resultPrefix + JSON.stringify(result))
      return
    }
    const root = await mkdtemp(join(tmpdir(), 'proxy-tool-commit-'))
    const child = Bun.spawn([process.execPath, '--no-env-file', 'test', fileURLToPath(import.meta.url)], {
      cwd: root,
      env: createSandboxedTestEnvironment(root, {
        ECHOFLOW_PROXY_TOOL_COMMIT_SCENARIO: scenario,
        NODE_ENV: 'production',
        CLAUDE_CODE_SIMPLE: '1',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
        CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: scenario in fallbackCases ? '0' : '1',
        CLAUDE_CODE_MAX_RETRIES: '0',
        CLAUDE_STREAM_TRANSIENT_RETRY_MAX: '0',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ANTHROPIC_API_KEY: 'loopback-fixture-key',
        ANTHROPIC_MODEL: 'fixture-model',
      }),
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    })
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000)
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ])
      expect(exitCode, stderr).toBe(0)
      const resultLine = stdout.split('\n').find(line => line.startsWith(resultPrefix))
      expect(resultLine, stdout + stderr).toBeDefined()
      const result = JSON.parse(resultLine!.slice(resultPrefix.length))
      if (scenario in fallbackCases) {
        const budgets = fallbackCases[scenario as keyof typeof fallbackCases]
        const complete = scenario === 'fallback-404-tool-complete'
        expect(result.tombstones).toBe(0)
        expect(result.committedToolIds).toEqual(complete ? ['call_fixture'] : [])
        expect(result.executions).toBe(complete ? 1 : 0)
        expect(await Bun.file(join(root, `${scenario}.txt`)).exists()).toBe(complete)
        expect(result.budgets).toEqual(budgets)
        expect(result.streams).toEqual(budgets.map((_, index) => index % 2 === 0))
        expect(result.resumed).toBe(budgets.length === 4)
        expect(result.output).toBe(5 * budgets.length / 2)
        expect(result.replies).toEqual(scenario.endsWith('-tool-only') ? [] : budgets.length === 4 ? ['part-1', 'part-2'] : ['part-1'])
        if (scenario.includes('-fork-')) {
          expect(result.forkEvents).toEqual(scenario.endsWith('-tool-only')
            ? ['streaming_fallback', 'max_output_tokens']
            : ['streaming_fallback', 'assistant', 'max_output_tokens'])
          expect(result.input).toBe(10)
          expect(result.forkUsage).toMatchObject({ input_tokens: 10, output_tokens: 5 })
        }
        if (complete || scenario.endsWith('-on') || scenario.endsWith('-abort')) expect(result.errors).toEqual([])
        else {
          expect(result.errors).toHaveLength(1)
          expect(result.errors[0]).toContain(scenario.endsWith('-tool-only') || scenario === 'fallback-404-tool'
            ? 'not executed' : scenario.endsWith('-context') ? 'context window limit' : 'truncated')
        }
        return
      }
      if (scenario in outputCases) {
        expect(result.budgets).toEqual(outputCases[scenario as keyof typeof outputCases])
        expect(result.resumed).toBe(result.requests === 2)
        if (scenario !== 'limit-abort') expect(result.output).toBe(5 * result.requests)
        expect(result.executions).toBe(0)
        return
      }
      if (scenario === 'chat-malformed-corrected' || scenario === 'chat-mixed-corrected' || scenario === 'chat-malformed-repeated') {
        const mixed = scenario === 'chat-mixed-corrected'
        const repeated = scenario === 'chat-malformed-repeated'
        expect(result.requests).toBe(3)
        expect(result.maxTurnsReached).toBe(repeated)
        expect(result.executions).toBe(repeated ? 0 : mixed ? 2 : 1)
        expect(result.committedToolIds).toEqual(repeated
          ? ['call_invalid_1', 'call_invalid_2', 'call_invalid_3']
          : mixed ? ['call_valid', 'call_fixture', 'call_corrected'] : ['call_fixture', 'call_corrected'])
        const invalidId = repeated ? 'call_invalid_1' : 'call_fixture'
        expect(result.feedback).toContainEqual({ request: 2, id: invalidId, error: true, content: expect.stringContaining('InputValidationError') })
        const target = join(root, `${scenario}.txt`)
        if (repeated) {
          expect(result.executedPaths).toEqual([])
          expect(await Bun.file(target).exists()).toBe(false)
          expect(result.feedback).toContainEqual({ request: 3, id: 'call_invalid_2', error: true, content: expect.stringContaining('InputValidationError') })
        } else {
          expect(await readFile(target, 'utf8')).toBe('written exactly once')
          expect(result.executedPaths).toEqual(mixed ? [join(root, 'already-written.txt'), target] : [target])
          expect(result.feedback).toContainEqual({ request: 3, id: 'call_corrected', error: false, content: JSON.stringify('written') })
          if (mixed) {
            expect(await readFile(join(root, 'already-written.txt'), 'utf8')).toBe('written exactly once')
            expect(result.feedback).toContainEqual({ request: 2, id: 'call_valid', error: false, content: JSON.stringify('written') })
          }
        }
        return
      }
      const success = scenario === 'chat-completed' || scenario === 'responses-done-only' || scenario === 'anthropic-duplicate' || scenario === 'anthropic-terminal-without-stop'
      expect(result.executions).toBe(success ? 1 : 0)
      expect(result.committedToolIds).toEqual(success ? ['call_fixture'] : [])
      const target = join(root, `${scenario}.txt`)
      if (success) expect(await readFile(target, 'utf8')).toBe('written exactly once')
      else expect(await Bun.file(target).exists()).toBe(false)
      expect(result.requests).toBe(success ? 2 : 1)
    } finally {
      clearTimeout(timeout)
      child.kill()
      await child.exited
      await rm(root, { recursive: true, force: true })
    }
  }, 20_000)
}
