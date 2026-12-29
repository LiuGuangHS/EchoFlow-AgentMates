import { describe, expect, test } from 'bun:test'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { ToolUseContext } from '../../Tool.js'
import { createProgressMessage, createUserMessage } from '../../utils/messages.js'
import { createDenialTrackingState } from '../../utils/permissions/denialTracking.js'
import { hasPermissionsToUseTool } from '../../utils/permissions/permissions.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import type { ThinkingConfig } from '../../utils/thinking.js'
import { createAgentId } from '../../utils/uuid.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { TaskCreateTool } from '../TaskCreateTool/TaskCreateTool.js'
import type {
  AgentDefinition,
  BaseAgentDefinition,
  BuiltInAgentDefinition,
  CustomAgentDefinition,
} from './loadAgentsDir.js'
import {
  resolvePersistedAgentType,
  runAgent,
  selectInitialTranscriptMessages,
  selectUnrecordedTranscriptMessages,
  resolveSubagentEffortValue,
  resolveSubagentThinkingConfig,
} from './runAgent.js'

function createParentContext(
  agent: AgentDefinition,
  state = getDefaultAppState(),
  thinkingConfig: ThinkingConfig = { type: 'disabled' },
) {
  return createToolUseContext({
    ...state,
    agentDefinitions: { activeAgents: [agent], allAgents: [agent] },
  }, {
    mainLoopModel: 'sonnet',
    isNonInteractiveSession: false,
    thinkingConfig,
  })
}

describe('subagent runtime configuration', () => {
  test('keeps a resumed teammate identity while allowing ordinary agents to use their runtime type', () => {
    expect(
      resolvePersistedAgentType('id-worker-a', 'general-purpose'),
    ).toBe('id-worker-a')
    expect(resolvePersistedAgentType(undefined, 'Explore')).toBe('Explore')
    expect(resolvePersistedAgentType('  ', 'general-purpose')).toBe(
      'general-purpose',
    )
  })

  test('records only new continuation messages while keeping the persisted parent chain', () => {
    const persisted = createUserMessage({ content: 'old turn' })
    const continuation = createUserMessage({ content: 'new turn' })

    expect(selectInitialTranscriptMessages(
      [persisted, continuation],
      1,
    )).toEqual({
      messages: [continuation],
      startingParentUuid: persisted.uuid,
    })
    expect(selectInitialTranscriptMessages(
      [persisted, continuation],
      undefined,
    )).toEqual({
      messages: [persisted, continuation],
      startingParentUuid: undefined,
    })
  })

  test('appends only what follows the last recorded message of a long-lived transcript', () => {
    const recorded = createUserMessage({ content: 'old prompt' })
    const recordedAnswer = createUserMessage({ content: 'old tool result' })
    const notRecorded = createUserMessage({ content: 'kept in memory only' })
    const next = createUserMessage({ content: 'new prompt' })

    expect(selectUnrecordedTranscriptMessages(
      [recorded, notRecorded, recordedAnswer, next],
      new Set([recorded.uuid, recordedAnswer.uuid]),
    )).toEqual({
      messages: [next],
      startingParentUuid: recordedAnswer.uuid,
    })
    // Progress entries are recorded but never chained to
    const recordedProgress = createProgressMessage({
      toolUseID: 'toolu_wait',
      parentToolUseID: 'toolu_agent',
      data: { type: 'waiting_for_task', taskDescription: 'Review', taskType: 'local_agent' },
    })
    expect(selectUnrecordedTranscriptMessages(
      [recorded, recordedProgress, next],
      new Set([recorded.uuid, recordedProgress.uuid]),
    )).toEqual({
      messages: [next],
      startingParentUuid: recorded.uuid,
    })
    // Nothing recorded yet: a new teammate, or history replaced by compaction
    expect(selectUnrecordedTranscriptMessages(
      [notRecorded, next],
      new Set(),
    )).toEqual({
      messages: [notRecorded, next],
      startingParentUuid: undefined,
    })
  })

  test('inherits the parent thinking configuration for regular and fork agents', () => {
    const disabled: ThinkingConfig = { type: 'disabled' }
    const enabled: ThinkingConfig = { type: 'enabled', budgetTokens: 4096 }
    const adaptive: ThinkingConfig = { type: 'adaptive' }

    expect(resolveSubagentThinkingConfig(disabled)).toBe(disabled)
    expect(resolveSubagentThinkingConfig(enabled)).toBe(enabled)
    expect(resolveSubagentThinkingConfig(adaptive)).toBe(adaptive)
  })

  test('agent effort overrides the parent independently of disabled thinking', () => {
    const thinking = resolveSubagentThinkingConfig({ type: 'disabled' })
    const effort = resolveSubagentEffortValue('low', 'high')

    expect(thinking).toEqual({ type: 'disabled' })
    expect(effort).toBe('low')
    expect(resolveSubagentEffortValue(undefined, 'xhigh')).toBe('xhigh')
  })

  test('applies inherited thinking and definition effort to the constructed agent context', async () => {
    const thinkingConfig: ThinkingConfig = { type: 'enabled', budgetTokens: 2048 }
    const agentDefinition: CustomAgentDefinition = {
      agentType: 'runtime-reviewer',
      whenToUse: 'Review runtime propagation',
      rawSystemPrompt: 'Review carefully.',
      getSystemPrompt: () => 'Review carefully.',
      source: 'projectSettings',
      model: 'gpt-5.6-luna',
      effort: 'low',
    }
    const parentContext = createParentContext(agentDefinition, {
      ...getDefaultAppState(),
      effortValue: 'high',
    }, thinkingConfig)
    let capturedContext: ToolUseContext | undefined
    const stopAfterContext = new Error('context captured')

    const generator = runAgent({
      agentDefinition,
      promptMessages: [],
      toolUseContext: parentContext,
      canUseTool: hasPermissionsToUseTool,
      isAsync: false,
      querySource: 'agent:custom',
      override: {
        userContext: {},
        systemContext: {},
        systemPrompt: asSystemPrompt([]),
        agentId: createAgentId('runtime'),
      },
      availableTools: [],
      onCacheSafeParams: params => {
        capturedContext = params.toolUseContext
        throw stopAfterContext
      },
    })

    await expect(generator.next()).rejects.toBe(stopAfterContext)
    expect(capturedContext?.options.mainLoopModel).toBe('gpt-5.6-luna')
    expect(capturedContext?.options.thinkingConfig).toBe(thinkingConfig)
    expect(capturedContext?.getAppState().effortValue).toBe('low')
  })

  const transferModes: BuiltInAgentDefinition['permissionMode'][] = [undefined, 'bubble']
  test.each(transferModes)('switches a transferred worker to background interaction boundaries (%s) without rebuilding its context', async permissionMode => {
    let backgrounded = false
    let updates = 0
    let taskUpdates = 0
    const agentDefinition: BuiltInAgentDefinition = {
      agentType: 'transfer-reviewer',
      whenToUse: 'Review transfer',
      getSystemPrompt: () => 'Review.',
      source: 'built-in',
      baseDir: 'built-in',
      permissionMode,
    }
    const parentState = { ...getDefaultAppState(), denialTracking: createDenialTrackingState() }
    const context = createParentContext(agentDefinition, parentState)
    const parentContext: ToolUseContext = {
      ...context,
      setAppState(update) {
        updates += 1
        context.setAppState(update)
      },
      setAppStateForTasks(update) {
        taskUpdates += 1
        context.setAppState(update)
      },
    }
    let captured: ToolUseContext | undefined
    const stop = new Error('context captured')
    const generator = runAgent({
      agentDefinition, promptMessages: [], toolUseContext: parentContext,
      canUseTool: hasPermissionsToUseTool,
      isAsync: false, isBackgrounded: () => backgrounded, querySource: 'agent:builtin',
      override: { userContext: {}, systemContext: {}, systemPrompt: asSystemPrompt([]) },
      availableTools: [FileReadTool, TaskCreateTool],
      onCacheSafeParams: params => { captured = params.toolUseContext; throw stop },
    })
    await expect(generator.next()).rejects.toBe(stop)
    if (!captured) throw new Error('Expected a subagent context')
    expect(captured.options.tools.map(tool => tool.name)).toEqual(['Read', 'TaskCreate'])
    expect(captured.options.isNonInteractiveSession).toBe(false)
    expect(captured.getAppState().toolPermissionContext.shouldAvoidPermissionPrompts).not.toBe(true)
    captured.setAppState(state => state)
    expect(updates).toBe(1)
    // query 会复制上下文；拒绝计数必须跟随同一对象，不能靠 getter 在复制后切换。
    const queryContext = { ...captured }
    expect(queryContext.localDenialTracking).toEqual({ consecutiveDenials: 0, totalDenials: 0 })
    if (!queryContext.localDenialTracking) throw new Error('Missing local denial tracking')
    Object.assign(queryContext.localDenialTracking, { consecutiveDenials: 1, totalDenials: 1 })
    backgrounded = true
    expect(captured.options.tools.map(tool => tool.name)).toEqual(['Read'])
    expect(captured.options.isNonInteractiveSession).toBe(true)
    const permissions = captured.getAppState().toolPermissionContext
    if (permissionMode === 'bubble') expect(permissions.awaitAutomatedChecksBeforeDialog).toBe(true)
    else expect(permissions.shouldAvoidPermissionPrompts).toBe(true)
    captured.setAppState(state => state)
    if (!captured.setAppStateForTasks) throw new Error('Missing root task setter')
    captured.setAppStateForTasks(state => state)
    expect(updates).toBe(1)
    expect(taskUpdates).toBe(1)
    expect(captured.localDenialTracking).toBe(queryContext.localDenialTracking)
    expect(captured.localDenialTracking).toEqual({ consecutiveDenials: 1, totalDenials: 1 })
    Object.assign(queryContext.localDenialTracking, { consecutiveDenials: 2, totalDenials: 3 })
    expect(captured.localDenialTracking?.totalDenials).toBe(3)
    expect(parentState.denialTracking.totalDenials).toBe(0)
  })

  test('prevents repository agents from elevating a default parent to bypassPermissions', async () => {
    async function capturePermissionMode(
      source: CustomAgentDefinition['source'] | 'built-in',
    ): Promise<string | undefined> {
      const base: BaseAgentDefinition = {
        agentType: `permission-reviewer-${source}`,
        whenToUse: 'Review permission propagation',
        permissionMode: 'bypassPermissions',
      }
      const getSystemPrompt = () => 'Review carefully.'
      const agentDefinition: AgentDefinition = source === 'built-in'
        ? { ...base, source, baseDir: 'built-in', getSystemPrompt }
        : { ...base, source, rawSystemPrompt: getSystemPrompt(), getSystemPrompt }
      const parentContext = createParentContext(agentDefinition)
      let capturedContext: ToolUseContext | undefined
      const stopAfterContext = new Error('context captured')

      const generator = runAgent({
        agentDefinition,
        promptMessages: [],
        toolUseContext: parentContext,
        canUseTool: hasPermissionsToUseTool,
        isAsync: false,
        querySource: source === 'built-in' ? 'agent:builtin' : 'agent:custom',
        override: {
          userContext: {},
          systemContext: {},
          systemPrompt: asSystemPrompt([]),
          agentId: createAgentId(`permission-${source}`),
        },
        availableTools: [],
        onCacheSafeParams: params => {
          capturedContext = params.toolUseContext
          throw stopAfterContext
        },
      })

      await expect(generator.next()).rejects.toBe(stopAfterContext)
      return capturedContext?.getAppState().toolPermissionContext.mode
    }

    expect(await capturePermissionMode('projectSettings')).toBe('default')
    expect(await capturePermissionMode('localSettings')).toBe('default')
    expect(await capturePermissionMode('userSettings')).toBe(
      'bypassPermissions',
    )
    expect(await capturePermissionMode('policySettings')).toBe(
      'bypassPermissions',
    )
    expect(await capturePermissionMode('built-in')).toBe('bypassPermissions')
  })
})
