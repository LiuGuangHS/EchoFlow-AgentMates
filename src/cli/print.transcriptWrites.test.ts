import type { BetaRawMessageDeltaEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { afterAll, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import type { SDKAssistantMessage, SDKCompactBoundaryMessage, SDKResultMessage } from '../entrypoints/agentSdkTypes.js'
import type { QueryParams } from '../query.js'
import type { QueryUsage } from '../query/requestUsage.js'
import type { Message, StreamEvent } from '../types/message.js'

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
const { asAgentId } = await import('../types/ids.js')
const { createAttachmentMessage } = await import('../utils/attachments.js')
const {
  createAssistantMessage,
  createCompactBoundaryMessage,
  createProgressMessage,
  createSystemStreamingFallbackMessage,
  createUserMessage,
} = await import('../utils/messages.js')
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

function createEngine(initialMessages?: Message[]) {
  let state = getDefaultAppState()
  return new QueryEngine({
    cwd: home, tools: [], commands: [], mcpClients: [], agents: [], initialMessages,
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
  expect(segments).toStrictEqual([
    { uuid: ids[1], prompt: 'left\nright', origin: { kind: 'channel', server: 'one' } },
    { uuid: ids[2], prompt: 'other', origin: { kind: 'channel', server: 'two' } },
    { uuid: ids[3], prompt: 'notice', origin: { kind: 'channel', server: 'two' }, isSynthetic: true },
  ])
})

test.each([
  'manual reopen', 'session handoff', 'block while off', 'watched cycle',
  'preference edit', 'same value', 'temporary session',
])(
  'streamed transcript retention with Trace and snapshots off: %s', async mode => {
    const state = await import('../bootstrap/state.js')
    const settings = await import('../utils/settings/settingsCache.js')
    const { loadMessagesFromJsonlPath } = await import('../utils/conversationRecovery.js')
    const deps = await import('../query/deps.js')
    const env = { ...process.env }
    const session = state.getSessionId()
    const project = state.getSessionProjectDir()
    const prompt = state.getPromptId()
    const disabled = state.isSessionPersistenceDisabled()
    const root = mkdtempSync(join(home, 'retention-'))
    Object.assign(process.env, {
      CLAUDE_CONFIG_DIR: root, TEST_ENABLE_SESSION_PERSISTENCE: '1',
      ECHOFLOW_TRACE_API_CALLS: '0', ECHOFLOW_PROMPT_SNAPSHOT: '0',
    })
    state.regenerateSessionId()
    state.setSessionPersistenceDisabled(mode === 'temporary session')
    storage.resetProjectForTesting()
    settings.resetSettingsCache()
    const path = storage.getTranscriptPath()
    function save(days: number, theme?: string) {
      const file = join(root, 'settings.json')
      writeFileSync(file + '.tmp', JSON.stringify({ cleanupPeriodDays: days, theme }))
      renameSync(file + '.tmp', file)
    }
    save(365)
    let calls = 0
    const model = spyOn(deps, 'productionDeps').mockReturnValue({
      ...deps.productionDeps(),
      callModel: async function* () {
        if (++calls === 1) {
          await storage.flushSessionStorage()
          if (mode === 'manual reopen' || mode === 'session handoff' || mode === 'block while off') save(0)
          if (mode === 'preference edit') save(365, 'dark')
          if (mode === 'same value') save(365)
          if (mode === 'watched cycle') {
            settings.setSessionSettingsCache({ settings: { cleanupPeriodDays: 0 }, errors: [] })
            settings.setSessionSettingsCache({ settings: { cleanupPeriodDays: 365 }, errors: [] })
          }
          yield {
            type: 'stream_event', event: {
              type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'private delta' },
            },
          }
          if (mode === 'manual reopen' || mode === 'session handoff') save(365)
          if (mode === 'session handoff') {
            state.regenerateSessionId()
            state.setPromptId(crypto.randomUUID())
            await storage.resetSessionFilePointer()
          }
          yield createAssistantMessage({ content: 'assembled private delta' })
          if (mode === 'block while off') save(365)
          yield createAssistantMessage({ content: 'same turn tail' })
        } else {
          yield createAssistantMessage({ content: 'next answer' })
        }
      },
    })
    try {
      const old = createUserMessage({ content: 'clean prefix' })
      const prefix = JSON.stringify({ ...old, sessionId: state.getSessionId(), parentUuid: null }) + '\n'
      if (mode !== 'temporary session') {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, prefix)
      }
      const previous = existsSync(path) ? (await loadMessagesFromJsonlPath(path)).messages : []
      const engine = createEngine(previous)
      const replies: string[] = []
      for (const question of ['first question', 'next question']) {
        for await (const event of engine.submitMessage(question)) {
          if (event.type === 'result' && event.subtype === 'success') replies.push(event.result)
        }
        await storage.flushSessionStorage()
      }
      expect(replies).toEqual(['same turn tail', 'next answer'])
      if (mode === 'temporary session') {
        expect(existsSync(path)).toBe(false)
        return
      }
      const original = readFileSync(path, 'utf8')
      expect(original.startsWith(prefix)).toBe(true)
      const current = storage.getTranscriptPath()
      if (mode === 'session handoff') {
        expect(current).not.toBe(path)
        expect(original).not.toMatch(/private delta|same turn tail/)
      }
      const raw = readFileSync(current, 'utf8')
      const recovered = JSON.stringify((await loadMessagesFromJsonlPath(current)).messages)
      const allowed = mode === 'preference edit' || mode === 'same value'
      for (const data of [raw, recovered]) {
        expect(data.includes('private delta')).toBe(allowed)
        expect(data.includes('same turn tail')).toBe(allowed)
        expect(data).toContain('clean prefix')
        expect(data).toContain('next question')
        expect(data).toContain('next answer')
      }
    } finally {
      model.mockRestore()
      storage.resetProjectForTesting()
      storage.clearSessionMessagesCache()
      settings.resetSettingsCache()
      state.setSessionPersistenceDisabled(disabled)
      state.setPromptId(prompt)
      state.switchSession(session, project)
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, env)
    }
  },
)

test('streaming continues while an assistant write is pending, flush and result wait for it', async () => {
  const events: string[] = []
  const gate = Promise.withResolvers<void>()
  const finishedStreaming = Promise.withResolvers<void>()
  const model = spyOn(query, 'query').mockImplementation(async function* () {
    yield createAssistantMessage({ content: 'first' })
    yield createAssistantMessage({ content: 'second' })
    finishedStreaming.resolve()
    return { reason: 'completed' } as const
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

test('compaction checkpoints the preserved tail before writing the boundary and the next reply', async () => {
  const tail = createAssistantMessage({ content: 'preserved' })
  const boundary = createCompactBoundaryMessage('auto', 120, tail.uuid)
  boundary.compactMetadata.preservedSegment = {
    headUuid: tail.uuid, tailUuid: tail.uuid, anchorUuid: boundary.uuid,
  }
  const reply = createAssistantMessage({ content: 'after compaction' })
  const model = spyOn(query, 'query').mockImplementation(async function* () {
    yield tail
    yield boundary
    yield reply
    return { reason: 'completed' } as const
  })
  const writes: string[][] = []
  const record = spyOn(storage, 'recordTranscript').mockImplementation(async messages => {
    writes.push(messages.map(message => message.uuid))
    return null
  })
  const flush = spyOn(storage, 'flushSessionStorage').mockResolvedValue(undefined)
  try {
    const boundaries: SDKCompactBoundaryMessage[] = []
    const results: SDKResultMessage[] = []
    for await (const event of createEngine().submitMessage('notice', { isMeta: true })) {
      if (event.type === 'system' && event.subtype === 'compact_boundary') boundaries.push(event)
      if (event.type === 'result') results.push(event)
    }
    expect(boundaries).toMatchObject([{
      uuid: boundary.uuid,
      compact_metadata: {
        trigger: 'auto', pre_tokens: 120,
        preserved_segment: { head_uuid: tail.uuid, tail_uuid: tail.uuid, anchor_uuid: boundary.uuid },
      },
    }])
    expect(writes.map(write => write.at(-1))).toEqual([
      expect.any(String), tail.uuid, tail.uuid, boundary.uuid, reply.uuid,
    ])
    expect(writes.at(-1)).toEqual([boundary.uuid, reply.uuid])
    expect(flush).toHaveBeenCalledTimes(1)
    expect(results).toMatchObject([{ subtype: 'success', result: 'after compaction' }])
  } finally {
    flush.mockRestore()
    record.mockRestore()
    model.mockRestore()
  }
})

test('a failed background transcript write is logged and releases the result', async () => {
  const failure = new Error('fixture write failed')
  const model = spyOn(query, 'query').mockImplementation(async function* () {
    yield createAssistantMessage({ content: 'response' })
    return { reason: 'completed' } as const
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
  // The gateway reports only output tokens in a usage-only delta.
  type Frame = Parameters<QueryUsage['observe']>[0] | {
    type: 'stream_event'
    event: {
      type: 'message_delta'
      delta: Partial<BetaRawMessageDeltaEvent['delta']>
      usage: Pick<BetaRawMessageDeltaEvent['usage'], 'output_tokens'>
    }
  }
  const source: { query(params: QueryParams): AsyncIterable<Frame> } = query
  const request = { type: 'stream_request_start' } as const
  const start = (tokens: number): StreamEvent => ({
    type: 'stream_event',
    event: {
      type: 'message_start',
      message: {
        id: 'reused', type: 'message', role: 'assistant', model: 'fixture', content: [],
        container: null, context_management: null, diagnostics: null,
        stop_reason: null, stop_sequence: null, stop_details: null,
        usage: normalizeUsage({ input_tokens: tokens, output_tokens: 0 }),
      },
    },
  })
  const delta = (tokens: number): Frame => ({
    type: 'stream_event',
    event: { type: 'message_delta', delta: {}, usage: { output_tokens: tokens } },
  })
  const stop = { type: 'stream_event', event: { type: 'message_stop' } } as const
  const fallback = normalizeUsage({ input_tokens: 11, output_tokens: 13 })
  const reply = createAssistantMessage({ content: 'reply', usage: fallback })
  reply.message.model = 'fixture'
  const model = spyOn(source, 'query').mockImplementation(async function* (params) {
    yield request
    yield start(37)
    yield stop
    yield createSystemStreamingFallbackMessage('stream_retry')
    yield start(7)
    yield delta(2)
    yield delta(9)
    yield createSystemStreamingFallbackMessage('stream_error')
    yield reply
    yield reply
    params.onNonStreamingFallbackUsage?.(fallback)
    yield request
    yield start(3)
    yield delta(5)
    yield stop
    yield stop
    yield reply
    return { reason: 'completed' } as const
  })
  try {
    const engine = createEngine()
    const results: SDKResultMessage[] = []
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
    yield createProgressMessage({
      parentToolUseID: 'agent', toolUseID: 'read',
      data: { type: 'agent_progress', message: child, agentId: asAgentId('worker'), prompt: 'Read' },
    })
    yield child
    yield createAssistantMessage({ content: 'done' })
    return { reason: 'completed' } as const
  })
  const totals = spyOn(await import('../cost-tracker.js'), 'getModelUsage').mockReturnValue({ helper: otherUsage })
  try {
    const results: SDKResultMessage[] = []
    const parents: SDKAssistantMessage['parent_tool_use_id'][] = []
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
    yield createSystemStreamingFallbackMessage('404_stream_creation')
    for (const content of ['first', 'last']) {
      const block = createAssistantMessage({ content, usage })
      block.message.model = 'fixture'
      yield block
    }
    yield createAttachmentMessage({ type: 'max_turns_reached', turnCount: 1, maxTurns: 1 })
    return { reason: 'completed' } as const
  })
  try {
    const results: SDKResultMessage[] = []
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
