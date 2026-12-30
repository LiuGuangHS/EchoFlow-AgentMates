import { afterAll, beforeAll, describe, expect, expectTypeOf, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { startMockLlmServer, type MockLlmServer } from '../../../scripts/quality-gate/mock-llm/server.js'
import type { MockReply, MockRequest } from '../../../scripts/quality-gate/mock-llm/scriptedModel.js'
import type { QuerySource } from '../../constants/querySource.js'
import type { ToolUseContext } from '../../Tool.js'
import { createAgentId } from '../../utils/uuid.js'

let recovery: typeof import('./promptTooLongRecovery.js')
let memory: typeof import('../SessionMemory/sessionMemoryUtils.js')
let getDefaultAppState: typeof import('../../state/AppStateStore.js')['getDefaultAppState']
let messagesModule: typeof import('../../utils/messages.js')
let asSystemPrompt: typeof import('../../utils/systemPromptType.js')['asSystemPrompt']
let bootstrap: typeof import('../../bootstrap/state.js')
let originalPaths: { cwd: string, originalCwd: string, projectRoot: string }
let originalCwd: string
let originalEnv: NodeJS.ProcessEnv
let root: string
let upstream: MockLlmServer
type MacroGlobal = typeof globalThis & { MACRO?: { BUILD_TIME: string } }
let definedMacro = false

// The summary request is what the provider sees here; each test scripts its answers.
let replies: Array<(request: MockRequest) => MockReply> = []

beforeAll(async () => {
  if ((globalThis as MacroGlobal).MACRO === undefined) {
    ;(globalThis as MacroGlobal).MACRO = { BUILD_TIME: '' }
    definedMacro = true
  }
  upstream = startMockLlmServer(request => {
    const next = replies.shift()
    if (!next) return { kind: 'error', status: 500, errorType: 'api_error', message: 'unexpected request' }
    return next(request)
  })
  originalCwd = process.cwd()
  originalEnv = { ...process.env }
  root = await mkdtemp(join(tmpdir(), 'prompt-too-long-recovery-'))
  const env = createSandboxedTestEnvironment(root, {
    ANTHROPIC_BASE_URL: upstream.url,
    ANTHROPIC_API_KEY: 'sk-ant-test-fake',
    CLAUDE_CODE_MODEL_CONTEXT_WINDOWS: JSON.stringify({ 'mock-model': 200_000 }),
    CLAUDE_CODE_SIMPLE: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // Under test, model calls go through recorded fixtures (src/services/vcr.ts) and
    // in CI a missing one fails before any request is sent. These calls are meant to
    // reach the loopback provider above; what VCR records lands in this temp root.
    CLAUDE_CODE_TEST_FIXTURES_ROOT: root,
    VCR_RECORD: '1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
  bootstrap = await import('../../bootstrap/state.js')
  originalPaths = {
    cwd: bootstrap.getCwdState(),
    originalCwd: bootstrap.getOriginalCwd(),
    projectRoot: bootstrap.getProjectRoot(),
  }
  bootstrap.setCwdState(root)
  bootstrap.setOriginalCwd(root)
  bootstrap.setProjectRoot(root)
  process.chdir(root)
  recovery = await import('./promptTooLongRecovery.js')
  memory = await import('../SessionMemory/sessionMemoryUtils.js')
  getDefaultAppState = (await import('../../state/AppStateStore.js')).getDefaultAppState
  messagesModule = await import('../../utils/messages.js')
  asSystemPrompt = (await import('../../utils/systemPromptType.js')).asSystemPrompt
})

afterAll(async () => {
  if (definedMacro) delete (globalThis as MacroGlobal).MACRO
  process.chdir(originalCwd)
  bootstrap.setCwdState(originalPaths.cwd)
  bootstrap.setOriginalCwd(originalPaths.originalCwd)
  bootstrap.setProjectRoot(originalPaths.projectRoot)
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  await upstream.stop()
  await rm(root, { recursive: true, force: true })
})

function context(): ToolUseContext {
  return createToolUseContext(getDefaultAppState(), { mainLoopModel: 'mock-model' })
}

/** A history long enough that dropping its oldest rounds still leaves something to summarize. */
function history(label = '') {
  return Array.from({ length: 6 }, (_, round) => [
    messagesModule.createUserMessage({ content: `${label} Read part ${round} and note its marker.`.trim() }),
    messagesModule.createAssistantMessage({ content: `Part ${round} marker is CODE-${round}.` }),
  ]).flat()
}

function recover(messages: ReturnType<typeof history>, toolUseContext = context(), querySource: QuerySource = 'sdk') {
  return recovery.compactAfterPromptTooLong({
    messages,
    toolUseContext,
    cacheSafeParams: {
      systemPrompt: asSystemPrompt(['You are a test agent.']),
      userContext: {},
      systemContext: {},
      toolUseContext,
      forkContextMessages: messages,
    },
    querySource,
  })
}

const summary = (): MockReply => ({ kind: 'message', content: [{ type: 'text', text: '<summary>The user had six parts read; markers CODE-0 to CODE-5.</summary>' }], stopReason: 'end_turn' })

describe('compacting a history the provider rejected as too long', () => {
  test('summarizes it, dropping the oldest rounds when the summary request is itself too long', async () => {
    const sent: number[] = []
    replies = [
      request => {
        sent.push(request.messages?.length ?? 0)
        return { kind: 'error', status: 400, errorType: 'invalid_request_error', message: 'prompt is too long: 250000 tokens > 200000 maximum' }
      },
      request => {
        sent.push(request.messages?.length ?? 0)
        return summary()
      },
    ]

    const result = await recover(history())

    expect(result).not.toBeNull()
    expect(JSON.stringify(result!.summaryMessages)).toContain('CODE-5')
    expect(result!.boundaryMarker.type).toBe('system')
    // The retry carried less of the history than the rejected summary request.
    expect(sent).toHaveLength(2)
    expect(sent[1]!).toBeLessThan(sent[0]!)
  })

  for (const source of ['agent:custom', 'sdk', 'repl_main_thread:outputStyle:Learning'] as const) {
    test(`recovering a background ${source} history preserves foreground prompt and microcompact state`, async () => {
      const { runWithAgentContext } = await import('../../utils/agentContext.js')
      const microCompact = await import('./microCompact.js')
      using reset = spyOn(microCompact, 'resetMicrocompactState')
      const agentId = createAgentId()
      const child = context()
      if (source === 'agent:custom' || source === 'sdk') child.agentId = agentId
      const compact = () => recover(history(`background ${source}`), child, source)
      const previous = memory.getLastSummarizedMessageId()
      const foregroundHistory = history(`foreground ${source}`)
      const boundary = foregroundHistory.at(-1)!.uuid
      const before = upstream.requests.length
      replies = [summary, summary]
      memory.setLastSummarizedMessageId(boundary)
      bootstrap.setThinkingClearLatched(true)
      bootstrap.setSystemPromptSectionCacheEntry('foreground', 'original prompt')
      try {
        // Ctrl+B keeps the REPL source and identifies the task via async context.
        const result = child.agentId
          ? await compact()
          : await runWithAgentContext(
              { agentType: 'subagent', agentId, subagentName: 'main-session' },
              compact,
            )
        expect(result?.boundaryMarker.subtype).toBe('compact_boundary')
        expect(upstream.requests.length - before).toBe(1)
        expect(bootstrap.getThinkingClearLatched()).toBe(true)
        expect(bootstrap.getSystemPromptSectionCache().get('foreground')).toBe('original prompt')
        expect(reset).not.toHaveBeenCalled()
        expect(memory.getLastSummarizedMessageId()).toBe(boundary)

        const foreground = source === 'agent:custom' ? 'sdk' : source
        const next = await recover(foregroundHistory, context(), foreground)
        expect(next?.boundaryMarker.subtype).toBe('compact_boundary')
        expect(upstream.requests.length - before).toBe(2)
        expect(bootstrap.getThinkingClearLatched()).toBeNull()
        expect(bootstrap.getSystemPromptSectionCache().has('foreground')).toBe(false)
        expect(reset).toHaveBeenCalledTimes(1)
        expect(memory.getLastSummarizedMessageId()).toBeUndefined()
      } finally {
        memory.setLastSummarizedMessageId(previous)
        bootstrap.getSystemPromptSectionCache().delete('foreground')
        bootstrap.clearBetaHeaderLatches()
      }
    })
  }

  test.each(['model', 'session memory'])('automatic %s compaction preserves foreground state for SDK agents', async strategy => {
    const { autoCompactIfNeeded, getAutoCompactThreshold } = await import('./autoCompact.js')
    const { runWithAgentContext } = await import('../../utils/agentContext.js')
    const { getSessionMemoryPath } = await import('../../utils/permissions/filesystem.js')
    const { resetSessionMemoryCompactConfig } = await import('./sessionMemoryCompact.js')
    const microCompact = await import('./microCompact.js')
    using reset = spyOn(microCompact, 'resetMicrocompactState')
    const messages = history(`automatic ${strategy}`)
    const last = messages.at(-1)
    if (last?.type !== 'assistant' || !last.message.usage) throw new Error('Expected an assistant usage record')
    const foreground = context()
    const child = context()
    child.agentId = createAgentId()
    last.message.model = foreground.options.mainLoopModel
    last.message.usage.input_tokens = getAutoCompactThreshold(last.message.model)
    const compact = (toolUseContext: ToolUseContext) => autoCompactIfNeeded(messages, toolUseContext, {
      systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
      toolUseContext, forkContextMessages: messages,
    }, 'sdk')
    const previous = memory.getLastSummarizedMessageId()
    const enabled = process.env.ENABLE_CLAUDE_CODE_SM_COMPACT
    const file = strategy === 'session memory' ? getSessionMemoryPath() : undefined
    if (file && !file.startsWith(root + sep)) throw new Error('Session memory outside test sandbox')
    const before = upstream.requests.length
    replies = file ? [] : [summary]
    try {
      if (file) {
        await Bun.write(file, 'Summary from session memory')
        process.env.ENABLE_CLAUDE_CODE_SM_COMPACT = '1'
      }
      // A background task can inherit the entire foreground history, including its boundary.
      memory.setLastSummarizedMessageId(last.uuid)
      bootstrap.setThinkingClearLatched(true)
      bootstrap.setSystemPromptSectionCacheEntry('foreground', 'original prompt')
      for (const background of [
        () => compact(child),
        () => runWithAgentContext({ agentType: 'subagent', agentId: createAgentId() }, () => compact(context())),
      ]) {
        const result = await background()
        expect(result.wasCompacted).toBe(true)
        expect(JSON.stringify(result.compactionResult?.summaryMessages)).toContain(file ? 'Summary from session memory' : 'CODE-5')
        expect(memory.getLastSummarizedMessageId()).toBe(last.uuid)
        expect(bootstrap.getThinkingClearLatched()).toBe(true)
        expect(bootstrap.getSystemPromptSectionCache().get('foreground')).toBe('original prompt')
        expect(reset).not.toHaveBeenCalled()
      }
      expect((await compact(foreground)).wasCompacted).toBe(true)
      expect(memory.getLastSummarizedMessageId()).toBeUndefined()
      expect(bootstrap.getThinkingClearLatched()).toBeNull()
      expect(bootstrap.getSystemPromptSectionCache().has('foreground')).toBe(false)
      expect(reset).toHaveBeenCalledTimes(1)
      // Identical inputs replay the first temporary recording for model compaction.
      expect(upstream.requests.length - before).toBe(file ? 0 : 1)
      expect(replies).toHaveLength(0)
    } finally {
      memory.setLastSummarizedMessageId(previous)
      bootstrap.getSystemPromptSectionCache().delete('foreground')
      bootstrap.clearBetaHeaderLatches()
      if (enabled === undefined) delete process.env.ENABLE_CLAUDE_CODE_SM_COMPACT
      else process.env.ENABLE_CLAUDE_CODE_SM_COMPACT = enabled
      if (file) {
        resetSessionMemoryCompactConfig()
        await rm(file, { force: true })
      }
    }
  })

  test('a background SDK query retries a text-only 413 once without resetting foreground state', async () => {
    const { query } = await import('../../query.js')
    const microCompact = await import('./microCompact.js')
    using reset = spyOn(microCompact, 'resetMicrocompactState')
    const child = context()
    child.agentId = createAgentId()
    const previous = memory.getLastSummarizedMessageId()
    const boundary = history('foreground').at(-1)!.uuid
    const before = upstream.requests.length
    replies = [
      () => ({ kind: 'error', status: 413, errorType: 'request_too_large', message: 'Request body too large' }),
      summary,
      () => ({ kind: 'message', content: [{ type: 'text', text: 'finished' }], stopReason: 'end_turn' }),
    ]
    try {
      memory.setLastSummarizedMessageId(boundary)
      bootstrap.setThinkingClearLatched(true)
      bootstrap.setSystemPromptSectionCacheEntry('foreground', 'original prompt')
      const answers: string[] = []
      let boundaries = 0
      for await (const message of query({
        messages: history('SDK text rejection'), toolUseContext: child, querySource: 'sdk',
        systemPrompt: asSystemPrompt([]), systemContext: {}, userContext: {},
        canUseTool: async () => { throw new Error('Unexpected tool request') },
      })) {
        if (message.type === 'assistant') {
          for (const block of message.message.content) {
            if (block.type === 'text') answers.push(block.text)
          }
        }
        if (message.type === 'system' && message.subtype === 'compact_boundary') boundaries++
      }
      expect(boundaries).toBe(1)
      expect(answers).toEqual(['finished'])
      expect(upstream.requests.length - before).toBe(3)
      expect(memory.getLastSummarizedMessageId()).toBe(boundary)
      expect(bootstrap.getThinkingClearLatched()).toBe(true)
      expect(bootstrap.getSystemPromptSectionCache().get('foreground')).toBe('original prompt')
      expect(reset).not.toHaveBeenCalled()
    } finally {
      memory.setLastSummarizedMessageId(previous)
      bootstrap.getSystemPromptSectionCache().delete('foreground')
      bootstrap.clearBetaHeaderLatches()
    }
  })

  test('reading context after /compact keeps the warning suppressed without another model call', async () => {
    const { call } = await import('../../commands/compact/compact.js')
    const { collectContextData } = await import('../../commands/context/context-noninteractive.js')
    const { buildPostCompactMessages } = await import('./compact.js')
    const { compactWarningStore } = await import('./compactWarningState.js')
    const previous = compactWarningStore.getState()
    const toolUseContext = context()
    toolUseContext.messages = history()
    const before = upstream.requests.length
    replies = [summary]
    bootstrap.setThinkingClearLatched(true)
    try {
      const result = await call('Retain the markers', {
        ...toolUseContext,
        options: { ...toolUseContext.options, ideInstallationStatus: null, theme: 'dark' },
        setMessages: update => { toolUseContext.messages = update(toolUseContext.messages) },
        onChangeAPIKey: () => { throw new Error('Unexpected API key change') },
      })
      if (result.type !== 'compact') throw new Error('Expected a completed /compact')
      expect(bootstrap.getThinkingClearLatched()).toBeNull()
      expect(compactWarningStore.getState()).toBe(true)
      const usage = await collectContextData({
        messages: buildPostCompactMessages(result.compactionResult),
        getAppState: toolUseContext.getAppState,
        options: { ...toolUseContext.options, estimateOnly: true },
      })
      expect(usage.totalTokens).toBeGreaterThan(0)
      expect(upstream.requests.length - before).toBe(1)
      expect(compactWarningStore.getState()).toBe(true)
    } finally {
      compactWarningStore.setState(() => previous)
      bootstrap.clearBetaHeaderLatches()
    }
  })

  test('/clear still resets the foreground caches when background tasks survive', async () => {
    const { clearSessionCaches } = await import('../../commands/clear/caches.js')
    const microCompact = await import('./microCompact.js')
    using reset = spyOn(microCompact, 'resetMicrocompactState')
    const previous = memory.getLastSummarizedMessageId()
    memory.setLastSummarizedMessageId(history().at(-1)!.uuid)
    bootstrap.setThinkingClearLatched(true)
    bootstrap.setSystemPromptSectionCacheEntry('foreground', 'original prompt')
    try {
      clearSessionCaches(new Set(['background']))
      expect(memory.getLastSummarizedMessageId()).toBeUndefined()
      expect(bootstrap.getThinkingClearLatched()).toBeNull()
      expect(bootstrap.getSystemPromptSectionCache().has('foreground')).toBe(false)
      expect(reset).toHaveBeenCalledTimes(1)
    } finally {
      memory.setLastSummarizedMessageId(previous)
      bootstrap.getSystemPromptSectionCache().delete('foreground')
      bootstrap.clearBetaHeaderLatches()
    }
  })

  test('gives up without asking the provider when the turn was already stopped', async () => {
    replies = []
    const toolUseContext = context()
    toolUseContext.abortController.abort()
    const before = upstream.requests.length

    expect(await recover(history(), toolUseContext)).toBeNull()
    expect(upstream.requests.length).toBe(before)
  })

  test('reports no compaction when the summary cannot be produced', async () => {
    replies = []
    expect(await recover([])).toBeNull()
  })
})

describe('which rejections the query loop recovers from', () => {
  test('only agent loops, and only while automatic compaction is on', () => {
    expectTypeOf<Parameters<typeof recovery.canRecoverFromPromptTooLong>[0]>().toEqualTypeOf<QuerySource>()
    expectTypeOf<'repl_main_thread:outputStyle'>().not.toExtend<QuerySource>()
    for (const source of [
      'sdk', 'repl_main_thread', 'repl_main_thread:outputStyle:custom', 'repl_main_thread:outputStyle:Learning',
      'agent:custom', 'agent:default', 'agent:builtin', 'agent:builtin:Explore',
    ] as const) {
      expect(recovery.canRecoverFromPromptTooLong(source)).toBe(true)
    }
    for (const source of [
      'prompt_suggestion', 'compact', 'session_memory', 'side_question', 'extract_memories',
      'agent_summary', 'agent_creation', 'hook_agent', 'verification_agent', 'workflow_agent',
    ] as const) {
      expect(recovery.canRecoverFromPromptTooLong(source)).toBe(false)
    }
    process.env.DISABLE_AUTO_COMPACT = '1'
    try {
      expect(recovery.canRecoverFromPromptTooLong('sdk')).toBe(false)
    } finally {
      delete process.env.DISABLE_AUTO_COMPACT
    }
  })

  test('a document in a tool result counts as media even when its file reference has no inline bytes', async () => {
    const { APIError } = await import('@anthropic-ai/sdk')
    const { getAssistantMessageFromError } = await import('../api/errors.js')
    const media = messagesModule.createUserMessage({
      content: [{
        type: 'tool_result',
        tool_use_id: 'read-document',
        content: [{ type: 'document', source: { type: 'file', file_id: 'file_fixture' } }],
      }],
    })
    const error = new APIError(413, undefined, 'Request body too large', undefined)
    const withMedia = getAssistantMessageFromError(error, 'mock-model', { messagesForAPI: [media] })
    const textOnly = getAssistantMessageFromError(error, 'mock-model', { messagesForAPI: history() })
    const unmeasured = getAssistantMessageFromError(error, 'mock-model')

    expect(recovery.isRecoverableContextRejection(withMedia, history())).toBe(false)
    expect(recovery.isRecoverableContextRejection(textOnly, [media])).toBe(true)
    expect(recovery.isRecoverableContextRejection(unmeasured, [media])).toBe(false)
    expect(recovery.isRecoverableContextRejection(unmeasured, history())).toBe(true)
  })

  test('reads the limit an OpenAI-style or Anthropic-style rejection states', () => {
    const rejection = (details: string) => messagesModule.createAssistantAPIErrorMessage({
      content: 'Prompt is too long', error: 'invalid_request', errorDetails: details,
    })
    expect(recovery.getProviderContextLimit(rejection("This model's maximum context length is 131072 tokens. However, you requested 140000 tokens."), 140_000)).toBe(131_072)
    expect(recovery.getProviderContextLimit(rejection('prompt is too long: 210000 tokens > 200000 maximum'), 210_000)).toBe(200_000)
    expect(recovery.getProviderContextLimit(rejection('Request too large'), 0)).toBeUndefined()
    expect(recovery.getProviderContextLimit(rejection('Request too large'), 100_000)).toBe(100_000)
    expect(recovery.isPromptTooLongApiError(rejection('x'))).toBe(true)
    expect(recovery.isPromptTooLongApiError(messagesModule.createAssistantMessage({ content: 'fine' }))).toBe(false)
  })
})
