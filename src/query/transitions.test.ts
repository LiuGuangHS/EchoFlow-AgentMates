import { afterAll, beforeAll, expect, expectTypeOf, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { buildTool } from '../Tool.js'
import type { Continue, Terminal } from './transitions.js'

test('query continuations and terminal reasons have distinct payloads', () => {
  expectTypeOf<Extract<Continue['reason'], Terminal['reason']>>().toBeNever()
  expectTypeOf<string>().not.toExtend<Continue['reason']>()
  expectTypeOf<string>().not.toExtend<Terminal['reason']>()

  type Recovery = Extract<Continue, { reason: 'max_output_tokens_recovery' }>
  type Drain = Extract<Continue, { reason: 'collapse_drain_retry' }>
  expectTypeOf<Recovery['attempt']>().toEqualTypeOf<number>()
  expectTypeOf<Drain['committed']>().toEqualTypeOf<number>()
  expectTypeOf<Omit<Recovery, 'attempt'>>().not.toExtend<Continue>()
  expectTypeOf<Omit<Drain, 'committed'>>().not.toExtend<Continue>()

  type Limit = Extract<Terminal, { reason: 'max_turns' }>
  type Failure = Extract<Terminal, { reason: 'model_error' }>
  expectTypeOf<Limit['turnCount']>().toEqualTypeOf<number>()
  expectTypeOf<Failure['error']>().toBeUnknown()
  expectTypeOf<Omit<Limit, 'turnCount'>>().not.toExtend<Terminal>()
  expectTypeOf<Omit<Failure, 'error'>>().not.toExtend<Terminal>()
})

const originalEnv = { ...process.env }
const originalCwd = process.cwd()
let sandbox: string
let restorePaths: () => void

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'query-transitions-'))
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, createSandboxedTestEnvironment(sandbox, {
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    ANTHROPIC_API_KEY: 'offline-fixture',
    CLAUDE_CODE_SIMPLE: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
  }, originalEnv))
  const state = await import('../bootstrap/state.js')
  const { resetSettingsCache } = await import('../utils/settings/settingsCache.js')
  const cwd = state.getCwdState()
  const project = state.getProjectRoot()
  const original = state.getOriginalCwd()
  restorePaths = () => {
    state.setCwdState(cwd)
    state.setProjectRoot(project)
    state.setOriginalCwd(original)
    resetSettingsCache()
  }
  process.chdir(sandbox)
  state.setCwdState(sandbox)
  state.setProjectRoot(sandbox)
  state.setOriginalCwd(sandbox)
  resetSettingsCache()
})

afterAll(async () => {
  restorePaths?.()
  process.chdir(originalCwd)
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  await rm(sandbox, { recursive: true, force: true })
})

async function runTurn(maxTurns: number) {
  const { query } = await import('../query.js')
  const { getDefaultAppState } = await import('../state/AppStateStore.js')
  const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
  const { createAssistantAPIErrorMessage, createAssistantMessage, createUserMessage } =
    await import('../utils/messages.js')
  const { asSystemPrompt } = await import('../utils/systemPromptType.js')
  const { markOutputRetry } = await import('../services/api/outputBudget.js')
  let state = getDefaultAppState()
  let executions = 0
  const tool = buildTool({
    name: 'RecordStep',
    inputSchema: z.object({}),
    maxResultSizeChars: 100,
    description: async () => 'Record a step',
    prompt: async () => 'Record a step',
    renderToolUseMessage: () => null,
    call: async () => {
      executions++
      return { data: 'recorded' }
    },
    mapToolResultToToolResultBlockParam: (data: string, id: string) => ({
      type: 'tool_result', tool_use_id: id, content: data,
    }),
  })
  const failure = { code: 'fixture_model_failure' }
  const budgets: Array<number | undefined> = []
  const stream = query({
    messages: [createUserMessage({ content: 'Record one step' })],
    systemPrompt: asSystemPrompt([]),
    userContext: {},
    systemContext: {},
    querySource: 'sdk',
    maxTurns,
    canUseTool: async (_tool, input) => ({ behavior: 'allow', updatedInput: input }),
    toolUseContext: {
      options: {
        commands: [], debug: false, mainLoopModel: 'fixture', tools: [tool],
        verbose: false, thinkingConfig: { type: 'disabled' },
        mcpClients: [], mcpResources: {}, isNonInteractiveSession: true,
        agentDefinitions: { activeAgents: [], allAgents: [] },
      },
      abortController: new AbortController(),
      readFileState: createFileStateCacheWithSizeLimit(16),
      getAppState: () => state,
      setAppState: update => { state = update(state) },
      setInProgressToolUseIDs: () => {},
      setResponseLength: () => {},
      updateFileHistoryState: () => {},
      updateAttributionState: () => {},
      messages: [],
    },
    deps: {
      uuid: randomUUID,
      microcompact: async messages => ({ messages }),
      autocompact: async () => ({ wasCompacted: false }),
      callModel: async function* ({ options }) {
        budgets.push(options.maxOutputTokensOverride)
        if (budgets.length === 1) {
          yield markOutputRetry(createAssistantAPIErrorMessage({
            content: 'Output limit reached', apiError: 'max_output_tokens',
          }), 16_000)
        } else if (budgets.length === 2) {
          yield createAssistantMessage({ content: [
            { type: 'tool_use', id: 'step-1', name: tool.name, input: {} },
          ] })
        } else {
          throw failure
        }
      },
    },
  })
  const limits: number[] = []
  let visibleErrors = 0
  while (true) {
    const step = await stream.next()
    if (step.done === true) {
      expectTypeOf(step.value).toEqualTypeOf<Terminal>()
      return { terminal: step.value, limits, budgets, executions, failure, visibleErrors }
    }
    const event = step.value
    if (event.type === 'assistant' && event.isApiErrorMessage) visibleErrors++
    if (event.type === 'attachment' && event.attachment.type === 'max_turns_reached') {
      limits.push(event.attachment.turnCount)
    }
  }
}

test('output recovery stays in the same turn and only the tool advances the limit', async () => {
  const result = await runTurn(1)
  expect(result.budgets).toEqual([undefined, 16_000])
  expect(result.executions).toBe(1)
  expect(result.visibleErrors).toBe(0)
  expect(result.limits).toEqual([2])
  expect(result.terminal).toEqual({ reason: 'max_turns', turnCount: 2 })
})

test('the next turn clears the recovery budget and preserves a non-Error model failure', async () => {
  const result = await runTurn(2)
  expect(result.budgets).toEqual([undefined, 16_000, undefined])
  expect(result.executions).toBe(1)
  expect(result.visibleErrors).toBe(1)
  expect(result.limits).toEqual([])
  if (result.terminal.reason !== 'model_error') throw new Error(result.terminal.reason)
  expect(result.terminal.error).toBe(result.failure)
})
