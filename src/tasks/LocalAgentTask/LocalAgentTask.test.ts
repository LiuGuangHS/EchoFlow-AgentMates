import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  resetStateForTests,
  setIsInteractive,
  setSdkAgentProgressSummariesEnabled,
  switchSession,
} from '../../bootstrap/state.js'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { EMPTY_USAGE } from '../../services/api/emptyUsage.js'
import { type AppState, getDefaultAppState } from '../../state/AppStateStore.js'
import { createTaskStateBase } from '../../Task.js'
import type { CustomAgentDefinition } from '../../tools/AgentTool/loadAgentsDir.js'
import { asSessionId } from '../../types/ids.js'
import {
  dequeue,
  getCommandQueue,
  resetCommandQueue,
} from '../../utils/messageQueueManager.js'
import { createAssistantMessage } from '../../utils/messages.js'
import { drainSdkEvents } from '../../utils/sdkEventQueue.js'
import { _clearOutputsForTest, getTaskOutputPath } from '../../utils/task/diskOutput.js'
import { createAgentId } from '../../utils/uuid.js'
import {
  backgroundAgentTask,
  createProgressTracker,
  enqueueAgentNotification,
  getProgressUpdate,
  isLocalAgentTask,
  type LocalAgentTaskState,
  registerAgentForeground,
  registerAsyncAgent,
  unregisterAgentForeground,
  updateAgentSummary,
  updateProgressFromMessage,
} from './LocalAgentTask.js'

const selectedAgent = {
  agentType: 'general-purpose',
  whenToUse: 'Test task registration',
  rawSystemPrompt: 'Inspect ownership',
  getSystemPrompt: () => 'Inspect ownership',
  source: 'projectSettings',
} satisfies CustomAgentDefinition

function makeHarness(ownerAgentId?: string) {
  const taskId = ownerAgentId ? 'nested-agent' : 'root-agent'
  const task: LocalAgentTaskState = {
    ...createTaskStateBase(taskId, 'local_agent', 'Inspect ownership', 'toolu_agent'),
    type: 'local_agent',
    status: 'running',
    ownerAgentId,
    agentId: taskId,
    prompt: 'Inspect ownership',
    agentType: 'general-purpose',
    retrieved: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: true,
    pendingMessages: [],
    retain: false,
    diskLoaded: false,
  }
  const context = createToolUseContext({
    ...getDefaultAppState(),
    tasks: { [taskId]: task },
  })
  return { taskId, getAppState: context.getAppState, setAppState: context.setAppState }
}

function localTask(state: AppState, taskId: string) {
  const task = state.tasks[taskId]
  if (!isLocalAgentTask(task)) throw new Error(`Expected local agent task ${taskId}`)
  return task
}

beforeEach(() => {
  resetStateForTests()
  resetCommandQueue()
  setIsInteractive(false)
  switchSession(asSessionId('local-agent-owner-test'))
  drainSdkEvents()
})

afterEach(async () => {
  await _clearOutputsForTest()
  setSdkAgentProgressSummariesEnabled(false)
  drainSdkEvents()
  resetCommandQueue()
  resetStateForTests()
})

test('finishing a foreground agent releases only its own old session location', () => {
  const { getAppState, setAppState } = makeHarness()
  const original = localTask(getAppState(), 'root-agent')
  const { taskId } = registerAgentForeground({
    agentId: 'foreground-finished', description: 'Finishes in foreground',
    prompt: 'Inspect', selectedAgent, setAppState,
  })
  const before = getTaskOutputPath(taskId)
  switchSession(asSessionId('after-foreground'))
  unregisterAgentForeground(taskId, setAppState)
  unregisterAgentForeground(original.id, setAppState)
  expect(getAppState().tasks[taskId]).toBeUndefined()
  expect(getTaskOutputPath(taskId)).not.toBe(before)
  expect(getTaskOutputPath(original.id)).toBe(original.outputFile)
})

test('unmetered tool calls retain progress until the next reported input, including zero', () => {
  const tracker = createProgressTracker()
  updateProgressFromMessage(tracker, createAssistantMessage({
    content: 'Reading',
    usage: {
      ...EMPTY_USAGE, input_tokens: 40, cache_creation_input_tokens: 3,
      cache_read_input_tokens: 7, output_tokens: 2,
    },
  }))
  const call = createAssistantMessage({ content: [{
    type: 'tool_use', name: 'Read', id: 'read-1', caller: { type: 'direct' },
    input: { file_path: 'a.txt' },
  }] })
  delete call.message.usage
  updateProgressFromMessage(tracker, call, () => 'Reading a.txt')
  expect(getProgressUpdate(tracker)).toMatchObject({
    tokenCount: 52,
    toolUseCount: 1,
    lastActivity: { toolName: 'Read', activityDescription: 'Reading a.txt' },
  })
  expect(call.message).not.toHaveProperty('usage')

  updateProgressFromMessage(tracker, createAssistantMessage({
    content: 'Done', usage: { ...EMPTY_USAGE, input_tokens: 0, output_tokens: 4 },
  }))
  expect(getProgressUpdate(tracker)).toMatchObject({ tokenCount: 6, toolUseCount: 1 })
})

test('invalid cache counters cannot corrupt the measured input and output', () => {
  const tracker = createProgressTracker()
  const reply = createAssistantMessage({
    content: 'Done', usage: { ...EMPTY_USAGE, input_tokens: 8, output_tokens: 3 },
  })
  if (!reply.message.usage) throw new Error('Expected the reported input and output usage')
  Object.assign(reply.message.usage, {
    cache_creation_input_tokens: '20', cache_read_input_tokens: Infinity,
  })
  updateProgressFromMessage(tracker, reply)
  expect(getProgressUpdate(tracker).tokenCount).toBe(11)
})

describe('enqueueAgentNotification ownership', () => {
  test('keeps a root agent terminal notification on the main-thread path', () => {
    const harness = makeHarness()

    enqueueAgentNotification({
      taskId: harness.taskId,
      description: 'Inspect ownership',
      status: 'completed',
      setAppState: harness.setAppState,
      toolUseId: 'toolu_agent',
    })

    expect(getCommandQueue()).toHaveLength(1)
    expect(getCommandQueue()[0]?.agentId).toBeUndefined()
    expect(drainSdkEvents()).toEqual([])
  })

  test('routes a nested terminal to its parent and emits owned SDK metadata', () => {
    const ownerAgentId = createAgentId('parent-agent')
    const harness = makeHarness(ownerAgentId)

    enqueueAgentNotification({
      taskId: harness.taskId,
      description: 'Inspect ownership',
      status: 'completed',
      setAppState: harness.setAppState,
      toolUseId: 'toolu_agent',
      finalMessage: 'Ownership verified',
    })

    expect(getCommandQueue()).toHaveLength(1)
    expect(getCommandQueue()[0]?.agentId).toBe(ownerAgentId)
    expect(String(getCommandQueue()[0]?.value)).toContain(
      '<result>Ownership verified</result>',
    )
    expect(drainSdkEvents()).toEqual([
      expect.objectContaining({
        subtype: 'task_notification',
        task_id: 'nested-agent',
        tool_use_id: 'toolu_agent',
        status: 'completed',
        owner_agent_id: ownerAgentId,
      }),
    ])
    expect(
      dequeue(command => command.agentId === ownerAgentId)?.agentId,
    ).toBe(ownerAgentId)
    expect(getCommandQueue()).toEqual([])
  })

  test('keeps summary progress scoped to the nested agent owner', () => {
    const harness = makeHarness('parent-agent')
    setSdkAgentProgressSummariesEnabled(true)

    updateAgentSummary(
      harness.taskId,
      'Checked provider ownership',
      harness.setAppState,
    )

    expect(localTask(harness.getAppState(), harness.taskId).progress?.summary)
      .toBe('Checked provider ownership')
    expect(drainSdkEvents()).toEqual([
      expect.objectContaining({
        subtype: 'task_progress',
        task_id: 'nested-agent',
        summary: 'Checked provider ownership',
        owner_agent_id: 'parent-agent',
      }),
    ])
  })
})

describe('Agent task registration ownership', () => {
  test('persists the immediate owner for async and foreground registrations', async () => {
    const harness = createToolUseContext(getDefaultAppState())
    const asyncTask = registerAsyncAgent({
      agentId: 'async-owned-agent',
      description: 'Async owned task',
      prompt: 'Inspect async ownership',
      selectedAgent,
      setAppState: harness.setAppState,
      toolUseId: 'toolu_async_owned',
      ownerAgentId: 'parent-agent-run',
    })

    expect(asyncTask.ownerAgentId).toBe('parent-agent-run')
    expect(localTask(harness.getAppState(), 'async-owned-agent').ownerAgentId)
      .toBe('parent-agent-run')
    asyncTask.unregisterCleanup?.()

    const foreground = registerAgentForeground({
      agentId: 'foreground-owned-agent',
      description: 'Foreground owned task',
      prompt: 'Inspect foreground ownership',
      selectedAgent,
      setAppState: harness.setAppState,
      toolUseId: 'toolu_foreground_owned',
      ownerAgentId: 'parent-agent-run',
    })
    const foregroundTask = localTask(harness.getAppState(), 'foreground-owned-agent')

    expect(foregroundTask.ownerAgentId).toBe('parent-agent-run')
    foregroundTask.unregisterCleanup?.()
    expect(
      backgroundAgentTask(
        foreground.taskId,
        harness.getAppState,
        harness.setAppState,
      ),
    ).toBe(true)
    await foreground.backgroundSignal
  })
})
