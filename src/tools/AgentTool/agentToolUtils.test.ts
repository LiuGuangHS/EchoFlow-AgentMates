import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import {
  resetStateForTests,
  setIsInteractive,
  switchSession,
} from '../../bootstrap/state.js'
import * as sdkEventQueue from '../../utils/sdkEventQueue.js'
import { EMPTY_USAGE } from '../../services/api/emptyUsage.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { createTaskStateBase } from '../../Task.js'
import type { LocalAgentTaskState } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { asAgentId, asSessionId } from '../../types/ids.js'
import type { Message } from '../../types/message.js'
import {
  getCommandQueue,
  resetCommandQueue,
} from '../../utils/messageQueueManager.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { registerTask } from '../../utils/task/framework.js'
import {
  emitAgentToolActivitiesForMessage,
  extractAgentToolActivities,
  runAsyncAgentLifecycle,
} from './agentToolUtils.js'
import { SYNTHETIC_OUTPUT_TOOL_NAME } from '../SyntheticOutputTool/SyntheticOutputTool.js'

describe('runAsyncAgentLifecycle', () => {
  function runningTask(
    taskId: string,
    prompt: string,
    toolUseId: string,
    abortController: AbortController,
  ): LocalAgentTaskState {
    return {
      ...createTaskStateBase(taskId, 'local_agent', prompt, toolUseId),
      type: 'local_agent',
      status: 'running',
      agentId: taskId,
      prompt,
      agentType: 'general-purpose',
      abortController,
      retrieved: false,
      lastReportedToolCount: 0,
      lastReportedTokenCount: 0,
      isBackgrounded: true,
      pendingMessages: [],
      retain: false,
      diskLoaded: false,
    }
  }

  afterEach(() => {
    resetCommandQueue()
  })

  test('unmetered tool calls retain activity and the last measured progress in the notification', async () => {
    const taskId = 'agent-unmetered'
    const abortController = new AbortController()
    const task = runningTask(taskId, 'Review', 'toolu_agent', abortController)
    const context = createToolUseContext({ ...getDefaultAppState(), tasks: { [taskId]: task } })
    const call = createAssistantMessage({
      content: [{ type: 'tool_use', id: 'read', name: 'Read', input: {}, caller: { type: 'direct' } }],
    })
    const reply = createAssistantMessage({ content: 'Review complete' })
    delete call.message.usage
    delete reply.message.usage
    await runAsyncAgentLifecycle({
      taskId,
      abortController,
      async *makeStream() {
        yield createAssistantMessage({
          content: 'Reading',
          usage: { ...EMPTY_USAGE, input_tokens: 40, cache_read_input_tokens: 7, output_tokens: 3 },
        })
        yield call
        yield createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'read', content: 'file' }] })
        yield reply
      },
      metadata: {
        prompt: 'Review', resolvedAgentModel: 'fixture', agentType: 'general-purpose',
        startTime: Date.now(), isBuiltInAgent: true, isAsync: true,
      },
      description: 'Review',
      parentToolUseId: 'toolu_agent',
      toolUseContext: { ...context, toolUseId: 'toolu_agent' },
      rootSetAppState: context.setAppState,
      agentIdForCleanup: taskId,
      enableSummarization: false,
      getWorktreeResult: async () => ({}),
    })
    expect(context.getAppState().tasks[taskId]).toMatchObject({
      status: 'completed',
      progress: { tokenCount: 50, toolUseCount: 1, lastActivity: { toolName: 'Read' } },
      result: { totalTokens: 0, totalToolUseCount: 1 },
    })
    expect(call.message).not.toHaveProperty('usage')
    expect(reply.message).not.toHaveProperty('usage')
    expect(getCommandQueue()).toHaveLength(1)
    const notification = String(getCommandQueue()[0]?.value)
    expect(notification).toContain('Review complete')
    expect(notification).toContain('<total_tokens>50</total_tokens>')
  })

  test('notifies the parent before post-completion cleanup finishes', async () => {
    const taskId = 'agent-notify-first'
    const abortController = new AbortController()
    const task = runningTask(taskId, 'Review code', 'toolu_agent', abortController)
    const context = createToolUseContext({
      ...getDefaultAppState(),
      tasks: { [taskId]: task },
    })
    const message = createAssistantMessage({
      content: [{ type: 'text', text: 'Review complete.', citations: null }],
    })
    let cleanupStarted = false

    async function* makeStream(): AsyncGenerator<Message, void> {
      yield message
    }

    const result = await Promise.race([
      runAsyncAgentLifecycle({
        taskId,
        abortController,
        makeStream,
        metadata: {
          prompt: 'Review code',
          resolvedAgentModel: 'test-model',
          isBuiltInAgent: true,
          startTime: Date.now(),
          agentType: 'general-purpose',
          isAsync: true,
        },
        description: 'Review code',
        parentToolUseId: 'toolu_agent',
        toolUseContext: { ...context, toolUseId: 'toolu_agent' },
        rootSetAppState: context.setAppState,
        agentIdForCleanup: taskId,
        enableSummarization: false,
        getWorktreeResult: () => {
          cleanupStarted = true
          return new Promise(() => {})
        },
      }).then(() => 'completed'),
      new Promise(resolve => setTimeout(() => resolve('timed-out'), 50)),
    ])

    expect(result).toBe('completed')
    expect(cleanupStarted).toBe(true)
    expect(context.getAppState().tasks[taskId]?.status).toBe('completed')
    expect(getCommandQueue()).toHaveLength(1)
    expect(String(getCommandQueue()[0]?.value)).toContain(
      '<status>completed</status>',
    )
    expect(String(getCommandQueue()[0]?.value)).toContain(
      '<task-type>local_agent</task-type>',
    )
    expect(String(getCommandQueue()[0]?.value)).toContain('Review complete.')
  })

  test('streams a background agent\'s tool activity tagged with the parent tool_use id', async () => {
    const emitSpy = spyOn(sdkEventQueue, 'emitAgentToolActivity').mockImplementation(
      () => {},
    )
    try {
      const taskId = 'agent-activity'
      const abortController = new AbortController()
      const task = runningTask(taskId, 'Probe', 'toolu_parent', abortController)
      const context = createToolUseContext({
        ...getDefaultAppState(),
        tasks: { [taskId]: task },
      })
      const toolUseMsg = createAssistantMessage({
        content: [
          { type: 'tool_use', id: 'toolu_child', name: 'Bash', input: { command: 'ls' } },
        ],
      })
      const toolResultMsg = createUserMessage({
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_child', content: 'files', is_error: false },
        ],
      })
      async function* makeStream(): AsyncGenerator<Message, void> {
        yield toolUseMsg
        yield toolResultMsg
      }

      await Promise.race([
        runAsyncAgentLifecycle({
          taskId,
          abortController,
          makeStream,
          metadata: {
            prompt: 'Probe',
            resolvedAgentModel: 'test-model',
            isBuiltInAgent: true,
            startTime: Date.now(),
            agentType: 'general-purpose',
            isAsync: true,
          },
          description: 'Probe',
          parentToolUseId: 'toolu_parent',
          toolUseContext: { ...context, toolUseId: 'toolu_parent' },
          rootSetAppState: context.setAppState,
          agentIdForCleanup: taskId,
          enableSummarization: false,
          getWorktreeResult: () => new Promise(() => {}),
        }).then(() => 'completed'),
        new Promise(resolve => setTimeout(() => resolve('timed-out'), 50)),
      ])

      expect(emitSpy.mock.calls).toContainEqual([
        taskId,
        'toolu_parent',
        { kind: 'tool_use', tool_name: 'Bash', tool_use_id: 'toolu_child', input: { command: 'ls' } },
      ])
      expect(emitSpy.mock.calls).toContainEqual([
        taskId,
        'toolu_parent',
        { kind: 'tool_result', tool_use_id: 'toolu_child', content: 'files', is_error: false },
      ])
    } finally {
      emitSpy.mockRestore()
    }
  })

  test('files a resumed agent under its spawning Agent card, not the resuming tool', async () => {
    const emitSpy = spyOn(sdkEventQueue, 'emitAgentToolActivity').mockImplementation(
      () => {},
    )
    try {
      const taskId = 'agent-resumed'
      const abortController = new AbortController()
      const task = runningTask(taskId, 'Verify', 'toolu_agent', abortController)
      const context = createToolUseContext({
        ...getDefaultAppState(),
        tasks: { [taskId]: task },
      })
      async function* makeStream(): AsyncGenerator<Message, void> {
        yield createAssistantMessage({
          content: [
            { type: 'tool_use', id: 'toolu_child', name: 'Bash', input: { command: 'ls' } },
          ],
        })
      }

      await Promise.race([
        runAsyncAgentLifecycle({
          taskId,
          abortController,
          makeStream,
          metadata: {
            prompt: 'Verify',
            resolvedAgentModel: 'test-model',
            isBuiltInAgent: true,
            startTime: Date.now(),
            agentType: 'general-purpose',
            isAsync: true,
          },
          description: 'Verify',
          // The original Agent call, recovered from persisted metadata.
          parentToolUseId: 'toolu_agent',
          // SendMessage drove this resume, so the context carries its id.
          toolUseContext: { ...context, toolUseId: 'toolu_sendmessage' },
          rootSetAppState: context.setAppState,
          agentIdForCleanup: taskId,
          enableSummarization: false,
          getWorktreeResult: () => new Promise(() => {}),
        }).then(() => 'completed'),
        new Promise(resolve => setTimeout(() => resolve('timed-out'), 50)),
      ])

      const parents = emitSpy.mock.calls.map(call => call[1])
      expect(parents).toContain('toolu_agent')
      expect(parents).not.toContain('toolu_sendmessage')
      expect(String(getCommandQueue()[0]?.value)).toContain(
        '<tool-use-id>toolu_agent</tool-use-id>',
      )
    } finally {
      emitSpy.mockRestore()
    }
  })

  test('keeps start, progress, and terminal owned when root resumes a nested run', async () => {
    resetStateForTests()
    setIsInteractive(false)
    switchSession(asSessionId('nested-resume-owner-test'))
    sdkEventQueue.drainSdkEvents()
    const taskId = 'agent-owned-resume'
    const abortController = new AbortController()
    const ownerAgentId = asAgentId('parent-agent')
    const task = {
      ...runningTask(taskId, 'Resume nested work', 'toolu_agent', abortController),
      ownerAgentId,
    }
    const context = createToolUseContext(getDefaultAppState())

    try {
      registerTask(task, context.setAppState)
      async function* makeStream(): AsyncGenerator<Message, void> {
        yield createAssistantMessage({
          content: [{
            type: 'tool_use',
            id: 'toolu_child',
            name: 'Bash',
            input: { command: 'pwd' },
          }],
        })
      }

      await runAsyncAgentLifecycle({
        taskId,
        abortController,
        makeStream,
        metadata: {
          prompt: 'Resume nested work',
          resolvedAgentModel: 'test-model',
          isBuiltInAgent: true,
          startTime: Date.now(),
          agentType: 'general-purpose',
          isAsync: true,
        },
        description: 'Resume nested work',
        parentToolUseId: 'toolu_agent',
        // Deliberately a root continuation. Ownership must come from the
        // resumed run, not from the current caller.
        toolUseContext: { ...context, toolUseId: 'toolu_sendmessage' },
        rootSetAppState: context.setAppState,
        agentIdForCleanup: taskId,
        enableSummarization: false,
        getWorktreeResult: async () => ({}),
        ownerAgentId,
      })

      const events = sdkEventQueue.drainSdkEvents()
      const lifecycle = events.filter(event => (
        'task_id' in event
        && event.task_id === taskId
        && (
          event.subtype === 'task_started'
          || event.subtype === 'task_progress'
          || event.subtype === 'task_notification'
        )
      ))
      expect(lifecycle.map(event => event.subtype)).toEqual([
        'task_started',
        'task_progress',
        'task_notification',
      ])
      expect(lifecycle.every(event => (
        'owner_agent_id' in event && event.owner_agent_id === ownerAgentId
      ))).toBe(true)
      expect(events).toContainEqual(expect.objectContaining({
        subtype: 'agent_tool_activity',
        task_id: taskId,
        owner_agent_id: ownerAgentId,
      }))
      expect(getCommandQueue()[0]?.agentId).toBe(ownerAgentId)
    } finally {
      sdkEventQueue.drainSdkEvents()
      resetStateForTests()
    }
  })
})

describe('extractAgentToolActivities', () => {
  test('extracts tool_use blocks from an assistant message', () => {
    const message = createAssistantMessage({
      content: [
        { type: 'text', text: 'Running a command', citations: null },
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
      ],
    })
    expect(extractAgentToolActivities(message)).toEqual([
      { kind: 'tool_use', tool_name: 'Bash', tool_use_id: 'toolu_1', input: { command: 'ls' } },
    ])
  })

  test('skips the internal StructuredOutput tool', () => {
    const message = createAssistantMessage({
      content: [
        { type: 'tool_use', id: 'toolu_1', name: SYNTHETIC_OUTPUT_TOOL_NAME, input: {} },
        { type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: '/a' } },
      ],
    })
    expect(extractAgentToolActivities(message)).toEqual([
      { kind: 'tool_use', tool_name: 'Read', tool_use_id: 'toolu_2', input: { file_path: '/a' } },
    ])
  })

  test('extracts tool_result blocks from a user message', () => {
    const message = createUserMessage({
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'output', is_error: false },
      ],
    })
    expect(extractAgentToolActivities(message)).toEqual([
      { kind: 'tool_result', tool_use_id: 'toolu_1', content: 'output', is_error: false },
    ])
  })

  test('marks errored tool_result blocks', () => {
    const message = createUserMessage({
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'boom', is_error: true },
      ],
    })
    expect(extractAgentToolActivities(message)).toEqual([
      { kind: 'tool_result', tool_use_id: 'toolu_1', content: 'boom', is_error: true },
    ])
  })

  test('returns empty for string-only user content', () => {
    const message = createUserMessage({ content: 'just text' })
    expect(extractAgentToolActivities(message)).toEqual([])
  })

  test('returns empty for an assistant message with no tool_use', () => {
    const message = createAssistantMessage({
      content: [{ type: 'text', text: 'no tools here', citations: null }],
    })
    expect(extractAgentToolActivities(message)).toEqual([])
  })
})

describe('emitAgentToolActivitiesForMessage', () => {
  test('emits child tool activity for backgrounded sync agents', () => {
    const emitSpy = spyOn(sdkEventQueue, 'emitAgentToolActivity').mockImplementation(
      () => {},
    )
    try {
      const message = createAssistantMessage({
        content: [
          { type: 'tool_use', id: 'toolu_child', name: 'Bash', input: { command: 'pwd' } },
        ],
      })

      emitAgentToolActivitiesForMessage(
        message,
        'agent-foregrounded',
        'toolu_parent',
        'parent-agent',
      )

      expect(emitSpy.mock.calls).toEqual([
        [
          'agent-foregrounded',
          'toolu_parent',
          { kind: 'tool_use', tool_name: 'Bash', tool_use_id: 'toolu_child', input: { command: 'pwd' } },
          'parent-agent',
        ],
      ])
    } finally {
      emitSpy.mockRestore()
    }
  })

  test('does nothing without a parent tool use id', () => {
    const emitSpy = spyOn(sdkEventQueue, 'emitAgentToolActivity').mockImplementation(
      () => {},
    )
    try {
      const message = createAssistantMessage({
        content: [
          { type: 'tool_use', id: 'toolu_child', name: 'Bash', input: { command: 'pwd' } },
        ],
      })

      emitAgentToolActivitiesForMessage(message, 'agent-foregrounded', undefined)

      expect(emitSpy).not.toHaveBeenCalled()
    } finally {
      emitSpy.mockRestore()
    }
  })
})
