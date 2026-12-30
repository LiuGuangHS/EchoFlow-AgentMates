import { afterEach, beforeEach, describe, expect, expectTypeOf, spyOn, test } from 'bun:test'
import { getIsInteractive, getSessionId, setIsInteractive } from '../bootstrap/state.js'
import { StdinMessageSchema, StdoutMessageSchema } from '../entrypoints/sdk/controlSchemas.js'
import type { StdoutMessage } from '../entrypoints/sdk/controlTypes.js'
import { streamJsonOptions, unexpectedToolCall } from './__tests__/headlessFixtures.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { emitAgentToolActivitiesForMessage } from '../tools/AgentTool/agentToolUtils.js'
import * as cleanupRegistry from '../utils/cleanupRegistry.js'
import { createAssistantMessage, createUserMessage } from '../utils/messages.js'
import {
  type AgentRunMessageEvent,
  type AgentToolActivity,
  drainSdkEvents,
  emitAgentRunMessage,
  setAgentRunMessageSink,
} from '../utils/sdkEventQueue.js'
import { Stream } from '../utils/stream.js'
import { ndjsonSafeStringify } from './ndjsonSafeStringify.js'
import {
  __runHeadlessStreamingForTests,
  bindAgentRunMessageSink,
  bindBackgroundTaskNotifications,
} from './print.js'
import { RemoteIO } from './remoteIO.js'
import { StructuredIO } from './structuredIO.js'

async function* emptyInput(): AsyncGenerator<string> {}

async function readBeforeSentinel(iterator: AsyncIterator<StdoutMessage>, sentinel: StdoutMessage) {
  const frames: StdoutMessage[] = []
  for (;;) {
    const next = await iterator.next()
    if (next.done) throw new Error('Headless output closed before the sentinel')
    if (next.value === sentinel) return frames
    frames.push(next.value)
  }
}

describe('headless Agent stream outbound binding', () => {
  let wasInteractive = true

  beforeEach(() => {
    wasInteractive = getIsInteractive()
    setIsInteractive(false)
    setAgentRunMessageSink(undefined)
    drainSdkEvents()
  })

  afterEach(() => {
    setAgentRunMessageSink(undefined)
    drainSdkEvents()
    setIsInteractive(wasInteractive)
  })

  test('sends the private child stream directly through RemoteIO only', async () => {
    const regular = new StructuredIO(emptyInput())
    const removeRegular = bindAgentRunMessageSink(regular)
    try {
      emitAgentRunMessage({
        runAgentId: 'regular-agent',
        streamId: 'regular-stream',
        targetAgentId: 'regular-agent',
      }, { kind: 'complete' })
    } finally {
      removeRegular()
      regular.outbound.done()
    }
    expect(await regular.outbound.next()).toEqual({ done: true, value: undefined })

    const remote = new StructuredIO(emptyInput())
    Object.setPrototypeOf(remote, RemoteIO.prototype)
    const removeRemote = bindAgentRunMessageSink(remote)
    try {
      emitAgentRunMessage({
        runAgentId: 'desktop-agent',
        streamId: 'desktop-stream',
        targetAgentId: 'desktop-agent',
      }, {
        kind: 'message',
        message: { type: 'stream_event', event: { type: 'content_block_delta' } },
      })
    } finally {
      removeRemote()
      remote.outbound.done()
    }

    const frame = await remote.outbound.next()
    if (frame.done) throw new Error('Missing directed Agent frame')
    expect(frame.value).toMatchObject({
      type: 'system',
      subtype: 'agent_run_message',
      run_agent_id: 'desktop-agent',
      stream_id: 'desktop-stream',
      target_agent_id: 'desktop-agent',
      event_kind: 'message',
    })
    expect((await remote.outbound.next()).done).toBe(true)
  })

  test('flushes owned child tool calls and errors before the task notification', async () => {
    const io = new StructuredIO(emptyInput())
    const input = { file_path: 'main.ts', options: { lines: [1, 2] } }
    const content = [{ type: 'text' as const, text: 'missing file' }]
    const call = createAssistantMessage({
      content: [{ type: 'tool_use', name: 'Read', id: 'child', input }],
    })
    const result = createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: 'child', is_error: true, content }],
    })
    const binding = bindBackgroundTaskNotifications(io)
    try {
      emitAgentToolActivitiesForMessage(call, 'task', 'parent', 'owner')
      emitAgentToolActivitiesForMessage(result, 'task', 'parent', 'owner')
      binding.publish({
        mode: 'task-notification',
        value: '<task-notification><task-id>task</task-id><status>failed</status><summary>Failed</summary></task-notification>',
      })
    } finally {
      binding.unsubscribe()
      io.outbound.done()
    }

    const frames: StdoutMessage[] = []
    for await (const frame of io.outbound) {
      const wire = JSON.parse(ndjsonSafeStringify(frame))
      const parsed = StdoutMessageSchema().parse(wire)
      expect(parsed).toEqual(wire)
      frames.push(parsed)
    }
    const parent = {
      type: 'system', subtype: 'agent_tool_activity', task_id: 'task',
      tool_use_id: 'parent', owner_agent_id: 'owner',
      session_id: getSessionId(), uuid: expect.any(String),
    }
    expect(frames).toMatchObject([
      { ...parent, activity: { kind: 'tool_use', tool_name: 'Read', tool_use_id: 'child', input } },
      { ...parent, activity: { kind: 'tool_result', tool_use_id: 'child', is_error: true, content } },
      { subtype: 'task_notification', task_id: 'task', status: 'failed' },
    ])
    expect(drainSdkEvents()).toEqual([])
  })

  test('requires directed agent routes, matching payloads and tool identities on stdout only', () => {
    expectTypeOf<Extract<AgentRunMessageEvent, { event_kind: 'message' }>>()
      .toExtend<{ message: unknown }>()
    expectTypeOf<Extract<AgentRunMessageEvent, { event_kind: 'error' }>>()
      .toExtend<{ error: string }>()
    expectTypeOf<Extract<AgentToolActivity, { kind: 'tool_use' }>>()
      .toExtend<{ input: unknown }>()
    expectTypeOf<Extract<AgentToolActivity, { kind: 'tool_result' }>>()
      .toExtend<{ content: unknown }>()

    const envelope = { type: 'system', session_id: 'session', uuid: crypto.randomUUID() } as const
    const run = {
      ...envelope, subtype: 'agent_run_message', run_agent_id: 'run',
      stream_id: 'stream', target_agent_id: 'worker', event_kind: 'complete',
    } as const satisfies StdoutMessage
    const activity = { kind: 'tool_use', tool_name: 'Read', tool_use_id: 'child', input: {} } as const
    const tool = {
      ...envelope, subtype: 'agent_tool_activity', task_id: 'task', tool_use_id: 'parent', activity,
    } as const satisfies StdoutMessage
    const schema = StdoutMessageSchema()
    for (const frame of [run, tool]) {
      expect(schema.parse(frame)).toEqual(frame)
      expect(StdinMessageSchema().safeParse(frame).success).toBe(false)
    }
    for (const invalid of [
      { ...run, run_agent_id: '' },
      { ...run, stream_id: ' ' },
      { ...run, target_agent_id: undefined },
      { ...run, event_kind: 'message' },
      { ...run, event_kind: 'message', message: { type: 'stream_event' } },
      { ...run, event_kind: 'message', message: { type: 'assistant', message: {} } },
      { ...run, event_kind: 'message', message: { type: 'system', subtype: 'init' } },
      { ...run, event_kind: 'message', message: { type: 'attachment' } },
      { ...run, event_kind: 'error' },
      { ...run, error: 'contradictory terminal' },
      { ...tool, task_id: '' },
      { ...tool, tool_use_id: undefined },
      { ...tool, activity: undefined },
      { ...tool, activity: { ...activity, tool_use_id: '' } },
      { ...tool, activity: { ...activity, input: undefined } },
      { ...tool, activity: { kind: 'tool_result', tool_use_id: 'child', is_error: false } },
      { ...tool, activity: { kind: 'tool_result', tool_use_id: 'child', content: 'bad' } },
    ]) {
      expect(schema.safeParse(invalid).success).toBe(false)
    }
  })

  test('rejects headless output that closes before the sentinel', async () => {
    const output = new Stream<StdoutMessage>()
    output.done()
    await expect(readBeforeSentinel(output, { type: 'keep_alive', uuid: crypto.randomUUID() }))
      .rejects.toThrow('Headless output closed before the sentinel')
  })

  test('binds the real headless RemoteIO stream to the same outbound FIFO', async () => {
    const input = new Stream<string>()
    const remote = new StructuredIO(input)
    Object.setPrototypeOf(remote, RemoteIO.prototype)

    let appState = getDefaultAppState()
    const sigintListenersBefore = new Set(process.listeners('SIGINT'))
    const registrations = spyOn(cleanupRegistry, 'registerCleanup')
    try {
      const output = __runHeadlessStreamingForTests(
        remote, [], [], [], [], unexpectedToolCall, {},
        () => appState,
        update => { appState = update(appState) },
        [], streamJsonOptions,
      )
      const iterator = output[Symbol.asyncIterator]()
      try {
        emitAgentRunMessage({
          runAgentId: 'joined-agent',
          streamId: 'joined-stream',
          targetAgentId: 'joined-agent',
        }, { kind: 'complete' })
        const sentinel: StdoutMessage = { type: 'keep_alive', uuid: crypto.randomUUID() }
        remote.outbound.enqueue(sentinel)
        const beforeSentinel = await readBeforeSentinel(iterator, sentinel)
        expect(beforeSentinel).toContainEqual(expect.objectContaining({
          type: 'system',
          subtype: 'agent_run_message',
          event_kind: 'complete',
          run_agent_id: 'joined-agent',
          stream_id: 'joined-stream',
          target_agent_id: 'joined-agent',
        }))
      } finally {
        input.done()
        while (!(await iterator.next()).done) {
          // Drain until the real headless input loop removes its sink and closes.
        }
      }
    } finally {
      for (const listener of process.listeners('SIGINT')) {
        if (!sigintListenersBefore.has(listener)) process.off('SIGINT', listener)
      }
      for (const registration of registrations.mock.results) {
        if (registration.type === 'return') registration.value()
      }
      registrations.mockRestore()
    }
  })
})
