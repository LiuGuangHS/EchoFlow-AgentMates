import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { QuerySource } from '../constants/querySource.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import type { ToolUseContext } from '../Tool.js'
import { asAgentId } from '../types/ids.js'
import { runWithAgentContext } from '../utils/agentContext.js'
import { createFileStateCacheWithSizeLimit } from '../utils/fileStateCache.js'
import { getLastCacheSafeParams, saveCacheSafeParams } from '../utils/forkedAgent.js'
import { asSystemPrompt } from '../utils/systemPromptType.js'
import {
  formatGoalContinuationStatusOutput,
  handleStopHooks,
  shouldLetGoalPromptHookContinue,
} from './stopHooks.js'

describe('side question snapshot ownership', () => {
  let previous: ReturnType<typeof getLastCacheSafeParams>
  let simple: string | undefined

  beforeEach(() => {
    previous = getLastCacheSafeParams()
    simple = process.env.CLAUDE_CODE_SIMPLE
    process.env.CLAUDE_CODE_SIMPLE = '1'
    saveCacheSafeParams(null)
  })

  afterEach(() => {
    saveCacheSafeParams(previous)
    if (simple === undefined) delete process.env.CLAUDE_CODE_SIMPLE
    else process.env.CLAUDE_CODE_SIMPLE = simple
  })

  async function finishTurn(source: QuerySource, agentId?: ToolUseContext['agentId']) {
    const state = getDefaultAppState()
    const context: ToolUseContext = {
      agentId,
      options: {
        commands: [], debug: false, mainLoopModel: 'fixture', tools: [],
        verbose: false, thinkingConfig: { type: 'disabled' },
        mcpClients: [], mcpResources: {}, isNonInteractiveSession: true,
        agentDefinitions: { activeAgents: [], allAgents: [] },
      },
      abortController: new AbortController(),
      readFileState: createFileStateCacheWithSizeLimit(1),
      getAppState: () => state,
      setAppState: () => {},
      setInProgressToolUseIDs: () => {},
      setResponseLength: () => {},
      updateFileHistoryState: () => {},
      updateAttributionState: () => {},
      messages: [],
    }
    for await (const _ of handleStopHooks([], [], asSystemPrompt([source]), {}, {}, context, source)) {
      // Drain the same hook sequence used by query().
    }
  }

  test('styled REPL turns update the main snapshot', async () => {
    const styled = 'repl_main_thread:outputStyle:Learning'
    await finishTurn(styled)
    expect(getLastCacheSafeParams()?.systemPrompt).toEqual(asSystemPrompt([styled]))
  })

  test('subagent turns cannot overwrite the SDK snapshot', async () => {
    await finishTurn('sdk')
    const foreground = getLastCacheSafeParams()
    expect(foreground?.systemPrompt).toEqual(asSystemPrompt(['sdk']))
    await finishTurn('agent:builtin:Explore')
    await finishTurn('sdk', asAgentId('a0000000000000001'))
    expect(getLastCacheSafeParams()).toBe(foreground)
  })

  test('a backgrounded REPL turn cannot overwrite the foreground snapshot', async () => {
    await finishTurn('repl_main_thread')
    const foreground = getLastCacheSafeParams()
    await runWithAgentContext({ agentId: 'background', agentType: 'subagent' }, () =>
      finishTurn('repl_main_thread'),
    )
    expect(getLastCacheSafeParams()).toBe(foreground)
  })
})

describe('stop hook goal continuation', () => {
  test('converts unmet managed /goal prompt hooks into normal blocking continuation', () => {
    expect(
      shouldLetGoalPromptHookContinue({
        preventContinuation: true,
        blockingError: {
          blockingError: 'Prompt hook condition was not met: keep working',
          command: '<agentmates-goal-hook>\nship the feature',
        },
      }),
    ).toBe(true)
  })

  test('preserves prevent-continuation semantics for non-goal hooks', () => {
    expect(
      shouldLetGoalPromptHookContinue({
        preventContinuation: true,
        blockingError: {
          blockingError: 'Prompt hook condition was not met: stop',
          command: 'ordinary prompt hook',
        },
      }),
    ).toBe(false)

    expect(
      shouldLetGoalPromptHookContinue({
        preventContinuation: false,
        blockingError: {
          blockingError: 'Prompt hook condition was not met: keep working',
          command: '<agentmates-goal-hook>\nship the feature',
        },
      }),
    ).toBe(false)
  })

  test('formats goal continuation status output for visible transcript separators', () => {
    expect(
      formatGoalContinuationStatusOutput(
        'Prompt hook condition was not met: finish <release> & verify',
      ),
    ).toBe('Goal continuing: finish release verify')
  })
})
