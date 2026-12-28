import { afterAll, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'

const home = mkdtempSync(join(tmpdir(), 'print-transcript-writes-'))
const previousEnv = { ...process.env }
const macros = globalThis as { MACRO?: unknown }
const previousMacro = macros.MACRO
macros.MACRO = { VERSION: 'fixture', BUILD_TIME: 'fixture' }
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, createSandboxedTestEnvironment(home, {
  CLAUDE_CODE_SIMPLE: '1', CLAUDE_CODE_EAGER_FLUSH: '1', DISABLE_TELEMETRY: '1',
}, previousEnv))

const storage = await import('../utils/sessionStorage.js')
const query = await import('../query.js')
const log = await import('../utils/log.js')
const { QueryEngine } = await import('../QueryEngine.js')
const { partitionBatchSegments } = await import('./print.js')
const { createAssistantMessage } = await import('../utils/messages.js')
const { normalizeUsage } = await import('../services/api/emptyUsage.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { getCwd } = await import('../utils/cwd.js')
const { setCwd } = await import('../utils/Shell.js')
const previousCwd = getCwd()

afterAll(() => {
  setCwd(previousCwd)
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, previousEnv)
  if (previousMacro === undefined) delete macros.MACRO
  else macros.MACRO = previousMacro
  rmSync(home, { recursive: true, force: true })
})

function createEngine() {
  let state = getDefaultAppState()
  return new QueryEngine({
    cwd: home, tools: [], commands: [], mcpClients: [], agents: [],
    readFileCache: createFileStateCacheWithSizeLimit(4), customSystemPrompt: 'fixture',
    userSpecifiedModel: 'claude-sonnet-4-5', thinkingConfig: { type: 'disabled' },
    canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
    getAppState: () => state, setAppState: update => { state = update(state) },
  })
}

test('origin equality ignores key order but preserves channel and notice boundaries', () => {
  const ids = Array.from({ length: 4 }, () => crypto.randomUUID())
  const segments = partitionBatchSegments([
    { mode: 'prompt', uuid: ids[0], origin: { kind: 'channel', server: 'one' }, value: 'left' },
    { mode: 'prompt', uuid: ids[1], origin: { server: 'one', kind: 'channel' }, value: 'right' },
    { mode: 'prompt', uuid: ids[2], origin: { kind: 'channel', server: 'two' }, value: 'other' },
    { mode: 'prompt', uuid: ids[3], origin: { kind: 'channel', server: 'two' }, value: 'notice', isSynthetic: true },
  ])
  expect(segments.map(segment => [segment.uuid, segment.prompt, segment.origin?.server, segment.isSynthetic])).toEqual([
    [ids[1], 'left\nright', 'one', undefined],
    [ids[2], 'other', 'two', undefined],
    [ids[3], 'notice', 'two', true],
  ])
})

test('streaming continues while an assistant write is pending, flush and result wait for it', async () => {
  const events: string[] = []
  const gate = Promise.withResolvers<void>()
  const finishedStreaming = Promise.withResolvers<void>()
  const model = spyOn(query, 'query').mockImplementation(async function* () {
    yield createAssistantMessage({ content: 'first' })
    yield createAssistantMessage({ content: 'second' })
    finishedStreaming.resolve()
    return { reason: 'completed' } as never
  })
  let assistantBlocks = 0
  const record = spyOn(storage, 'recordTranscript').mockImplementation(async messages => {
    if (messages.at(-1)?.type === 'assistant' && ++assistantBlocks === 1) {
      await gate.promise
      events.push('write')
    }
    return null
  })
  const flush = spyOn(storage, 'flushSessionStorage').mockImplementation(async () => {
    if (assistantBlocks) events.push('flush')
  })
  const turn = (async () => {
    for await (const event of createEngine().submitMessage('background message', { isMeta: true })) {
      if (event.type === 'result') events.push(event.subtype)
    }
  })()
  try {
    await Promise.race([finishedStreaming.promise, turn])
    await Bun.sleep(0)
    expect(assistantBlocks).toBe(2)
    expect(events).toEqual([])
    gate.resolve()
    await turn
    expect(events).toEqual(['write', 'flush', 'success'])
  } finally {
    gate.resolve()
    await turn.finally(() => {
      flush.mockRestore()
      record.mockRestore()
      model.mockRestore()
    })
  }
})

test('a failed background transcript write is logged and releases the result', async () => {
  const failure = new Error('fixture write failed')
  const model = spyOn(query, 'query').mockImplementation(async function* () {
    yield createAssistantMessage({ content: 'response' })
    return { reason: 'completed' } as never
  })
  const record = spyOn(storage, 'recordTranscript').mockImplementation(async messages => {
    if (messages.at(-1)?.type === 'assistant') throw failure
    return null
  })
  const flush = spyOn(storage, 'flushSessionStorage').mockResolvedValue(undefined)
  const logged = spyOn(log, 'logError').mockImplementation(() => {})
  try {
    const results: string[] = []
    for await (const event of createEngine().submitMessage('notice', { isSynthetic: true })) {
      if (event.type === 'result') results.push(event.subtype)
    }
    expect(results).toEqual(['success'])
    expect(logged).toHaveBeenCalledWith(failure)
  } finally {
    logged.mockRestore()
    flush.mockRestore()
    record.mockRestore()
    model.mockRestore()
  }
})

test('print counts each request across retries, fallbacks and subsequent submissions', async () => {
  const request = { type: 'stream_request_start' } as const
  const start = (tokens: number) => ({
    type: 'stream_event', event: { type: 'message_start', message: {
      id: 'reused', usage: { input_tokens: tokens, output_tokens: 0 },
    } },
  } as const)
  const delta = (tokens: number) => ({
    type: 'stream_event', event: { type: 'message_delta', delta: {}, usage: { output_tokens: tokens } },
  } as const)
  const stop = { type: 'stream_event', event: { type: 'message_stop' } } as const
  const fallback = normalizeUsage({ input_tokens: 11, output_tokens: 13 })
  const reply = createAssistantMessage({ content: 'reply', usage: fallback })
  reply.message.model = 'fixture'
  const model = spyOn(query, 'query').mockImplementation(async function* (params) {
    yield request
    yield start(37)
    yield stop
    yield { type: 'system', subtype: 'streaming_fallback', cause: 'stream_retry' }
    yield start(7)
    yield delta(2)
    yield delta(9)
    yield { type: 'system', subtype: 'streaming_fallback', cause: 'stream_error' }
    yield reply
    yield reply
    params.onNonStreamingFallbackUsage?.(fallback)
    yield request
    yield start(3)
    yield delta(5)
    yield stop
    yield stop
    yield reply
    return { reason: 'completed' } as never
  })
  try {
    const engine = createEngine()
    const results = []
    for (const prompt of ['first', 'second']) {
      for await (const event of engine.submitMessage(prompt, { isMeta: true })) {
        if (event.type === 'result') results.push(event)
      }
    }
    expect(results).toMatchObject([
      { subtype: 'success', usage: { input_tokens: 21, output_tokens: 27 } },
      { subtype: 'success', usage: { input_tokens: 42, output_tokens: 54 } },
    ])
  } finally {
    model.mockRestore()
  }
})

test('print excludes child progress, history and other model totals from parent usage', async () => {
  const otherUsage = {
    inputTokens: 41, outputTokens: 29, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
    webSearchRequests: 0, costUSD: 0, contextWindow: 10000, maxOutputTokens: 100,
  }
  const child = createAssistantMessage({
    content: 'child', usage: normalizeUsage({ input_tokens: 101, output_tokens: 57 }),
  })
  child.message.model = 'fixture'
  const model = spyOn(query, 'query').mockImplementation(async function* () {
    yield { type: 'stream_request_start' }
    yield {
      type: 'progress', uuid: crypto.randomUUID(), parentToolUseID: 'agent', toolUseID: 'read',
      data: { type: 'agent_progress', message: child },
    }
    yield child
    yield createAssistantMessage({ content: 'done' })
    return { reason: 'completed' } as never
  })
  const totals = spyOn(await import('../cost-tracker.js'), 'getModelUsage').mockReturnValue({ helper: otherUsage })
  try {
    const results = []
    const parents = []
    for await (const event of createEngine().submitMessage('notice', { isMeta: true })) {
      if (event.type === 'assistant') parents.push(event.parent_tool_use_id)
      if (event.type === 'result') results.push(event)
    }
    expect(parents).toEqual(['agent', null, null])
    expect(results).toMatchObject([{
      subtype: 'success',
      modelUsage: { helper: otherUsage },
      usage: { input_tokens: 0, output_tokens: 0 },
    }])
  } finally {
    totals.mockRestore()
    model.mockRestore()
  }
})

test('a turn limit reports the non-streaming reply once even without a separate receipt', async () => {
  const usage = normalizeUsage({ input_tokens: 7, output_tokens: 9 })
  const model = spyOn(query, 'query').mockImplementation(async function* () {
    yield { type: 'stream_request_start' }
    yield { type: 'system', subtype: 'streaming_fallback', cause: '404_stream_creation' }
    for (const content of ['first', 'last']) {
      const block = createAssistantMessage({ content, usage })
      block.message.model = 'fixture'
      yield block
    }
    yield { type: 'attachment', attachment: { type: 'max_turns_reached', turnCount: 1, maxTurns: 1 } }
    return { reason: 'completed' } as never
  })
  try {
    const results = []
    for await (const event of createEngine().submitMessage('limit', { isMeta: true })) {
      if (event.type === 'result') results.push(event)
    }
    expect(results).toMatchObject([{
      subtype: 'error_max_turns', num_turns: 1, usage: { input_tokens: 7, output_tokens: 9 },
    }])
  } finally {
    model.mockRestore()
  }
})
