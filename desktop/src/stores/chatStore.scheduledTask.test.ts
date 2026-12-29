import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendReplayedUserMessage, createDefaultSessionState, mapHistoryMessagesToUiMessages, useChatStore } from './chatStore'
import { useTaskStore } from './taskStore'
import type { ScheduledTaskTrigger, TaskNotificationPolicy } from '@/types/task'
import type { UIMessage } from '@/types/chat'
import { wsManager } from '@/api/websocket'
import { sessionsApi } from '@/api/sessions'
import { tasksApi } from '@/api/tasks'
import { endConnection } from '@/api/connectionLifetime'
import { useWorkflowStore } from './workflowStore'

const { notify } = vi.hoisted(() => ({ notify: vi.fn(async () => true) }))
vi.mock('@/lib/desktopNotifications', () => ({ notifyDesktop: notify }))

const scheduledTask = { taskId: 'task', runId: 'run', taskName: 'Check build', scheduledFor: '2030-01-01T01:00:00Z' }

describe('trusted scheduled trigger metadata', () => {
  it('deduplicates by run ID without collapsing distinct scheduled runs with the same prompt', () => {
    const first = appendReplayedUserMessage([], 'Check build', 1, undefined, undefined, scheduledTask)
    expect(first[0]).toMatchObject({ type: 'user_text', scheduledTask })
    expect(appendReplayedUserMessage(first, 'Check build', 2, undefined, undefined, scheduledTask)).toBe(first)
    expect(appendReplayedUserMessage(first, 'Check build', 3, undefined, undefined, { ...scheduledTask, runId: 'run-2' })).toHaveLength(2)
  })

  it('keeps the same metadata after history loads for string and text-block inputs', () => {
    for (const content of ['Check build', [{ type: 'text', text: 'Check build' }]]) {
      const history = mapHistoryMessagesToUiMessages([{ id: 'message', type: 'user', content, scheduledTask, timestamp: '2030-01-01T01:00:00Z' }])
      expect(history).toHaveLength(1)
      expect(history[0]).toMatchObject({ type: 'user_text', scheduledTask })
    }
  })

  it('never upgrades user-authored text into a trusted scheduled event', () => {
    const content = JSON.stringify({ scheduledTask })
    const replay = appendReplayedUserMessage([], content, 1)
    expect(replay[0]).not.toHaveProperty('scheduledTask')
    const history = mapHistoryMessagesToUiMessages([{ id: 'message', type: 'user', content, timestamp: '2030-01-01T01:00:00Z' }])
    expect(history[0]).not.toHaveProperty('scheduledTask')
  })
})

describe('historical task result ownership', () => {
  const timestamp = '2030-01-01T01:00:00Z'
  const call = { type: 'tool_use', id: 'call', name: 'ScheduledTask', input: { action: 'view', id: 'task' } }
  const result = { type: 'tool_result', tool_use_id: call.id, content: 'Original result' }
  const once = { kind: 'once', timeZone: 'UTC', runAt: '2030-01-01T09:00:00Z' }
  const task = { id: 'task', prompt: 'Fixture only', schedule: once }
  const old = { schemaVersion: 1, kind: 'scheduled_task', operation: 'viewed', taskId: task.id, task }
  const current = { ...old, task: { ...task, cron: '' } }
  const use = { type: 'tool_use' as const, id: 'request', timestamp, content: [call] }
  const reply = { type: 'tool_result' as const, id: 'response', timestamp, content: [result], toolUseResult: current }

  it('preserves Bash output and failed task results even when metadata describes a valid task', () => {
    const bash = { ...call, id: 'bash', name: 'Bash' }
    const output = [{ type: 'text', text: 'Public output' }]
    const messages = mapHistoryMessagesToUiMessages([
      { ...use, type: 'assistant', content: [call, bash] },
      { ...reply, type: 'user', content: [{ ...result, tool_use_id: bash.id, content: output }] },
      { ...reply, id: 'error', content: [{ ...result, content: 'Request failed', is_error: true }] },
    ])
    expect(messages.slice(2)).toMatchObject([
      { toolUseId: 'bash', isError: false, content: output },
      { toolUseId: call.id, isError: true, content: 'Request failed' },
    ])
  })

  it('requires a unique prior call and a single result in the same parent scope', () => {
    for (const entries of [
      [reply], [reply, use],
      [{ ...use, content: [{ ...call, id: 'different', original_tool_use_id: call.id }] }, reply],
      [{ ...use, parentToolUseId: 'other' }, reply],
      [{ ...use, content: [call, { ...call, name: 'Bash' }] }, reply],
      [use, reply, { ...use, id: 'other', content: [{ ...call, name: 'Bash' }] }],
      [use, { ...reply, content: [result, { ...result, tool_use_id: 'other' }] }],
      [{ ...use, content: [{ ...call, id: '' }] }, { ...reply, content: [{ ...result, tool_use_id: '' }] }],
    ]) {
      const messages = mapHistoryMessagesToUiMessages(entries)
      const results = messages.filter(message => message.type === 'tool_result')
      expect(results.length).toBeGreaterThan(0)
      for (const row of results) expect(row.content).toBe(result.content)
    }
  })

  it('recovers only validated, named task snapshots and leaves the original history untouched', () => {
    const schedule = { kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'Asia/Tokyo' }
    const list = { schemaVersion: 1, kind: 'scheduled_task_list', tasks: [{ id: 'other', schedule }] }
    const history = [
      { ...use, content: [call, { ...call, id: 'list', input: { action: 'list' } }] },
      { ...reply, content: [{ ...result, tool_use_id: 'list' }], toolUseResult: list },
      { ...reply, id: 'single', toolUseResult: old },
    ]
    const original = JSON.stringify(history)
    const messages = mapHistoryMessagesToUiMessages(history)
    expect(messages.slice(2)).toMatchObject([
      { toolUseId: 'list', content: { ...list, tasks: [{ ...list.tasks[0], cron: schedule.expression }] } },
      { toolUseId: 'call', content: current },
    ])
    expect(JSON.stringify(history)).toBe(original)
    for (const toolUseResult of [
      { ...old, schemaVersion: 2 }, { ...old, taskId: 'other' },
      { ...old, task: { ...task, schedule: { ...once, kind: 'future' } } },
      { ...old, task: { ...task, schedule: { ...once, timeZone: 'Invalid/Zone' } } },
    ]) {
      expect(mapHistoryMessagesToUiMessages([use, { ...reply, toolUseResult }])[1]).toMatchObject({ content: result.content })
    }
  })

  it('matches namespaced IDs without treating an original ID as the parent call', () => {
    const parentToolUseId = 'parent'
    const id = 'parent/agent/call'
    const entries = [
      { ...use, content: [{ ...call, name: 'Bash' }] },
      { ...use, id: 'child', parentToolUseId, content: [{ ...call, id, original_tool_use_id: call.id }] },
      { ...reply, parentToolUseId, content: [{ ...result, tool_use_id: id, original_tool_use_id: call.id }], toolUseResult: old },
      { ...reply, id: 'root' },
    ]
    expect(mapHistoryMessagesToUiMessages(entries).slice(2)).toMatchObject([
      { toolUseId: id, parentToolUseId, originalToolUseId: call.id, content: current },
      { toolUseId: call.id, content: result.content },
    ])
  })

  it('preserves the actual result when a parent displays child tools as plain output', () => {
    const parent = { ...call, name: 'Agent', id: 'parent' }
    const messages = mapHistoryMessagesToUiMessages([
      { ...use, id: 'parent-call', content: [parent] },
      { ...use, parentToolUseId: parent.id },
      { ...reply, parentToolUseId: parent.id },
    ])
    expect(messages[2]).toMatchObject({ content: result.content })
  })

  it('uses the recorded body before other metadata and projects a verified raw historical body', () => {
    const other = { ...current, task: { ...current.task, prompt: 'Other snapshot' } }
    const recorded = JSON.stringify(old)
    const messages = mapHistoryMessagesToUiMessages([use, { ...reply, content: [{ ...result, content: recorded }], toolUseResult: other }])
    expect(messages[1]).toMatchObject({ content: recorded })
    const raw = mapHistoryMessagesToUiMessages([use, { ...reply, content: [{ ...result, content: old }], toolUseResult: undefined }])
    expect(raw[1]).toMatchObject({ content: current })
  })
})

describe('scheduled tool results and the live task list', () => {
  const saved = { id: 't', revision: 2, createdAt: 1, name: 'Current', prompt: 'Check', cron: '0 9 * * *' }
  const old = { ...saved, name: 'Earlier', revision: 1 }
  beforeEach(() => {
    useChatStore.setState({ sessions: { target: createDefaultSessionState() } })
    useTaskStore.setState({ tasks: [saved], loaded: true })
  })
  afterEach(() => {
    useChatStore.setState({ sessions: {} })
    useTaskStore.setState(useTaskStore.getInitialState(), true)
    vi.restoreAllMocks()
  })

  function receive(operation: string, task = old) {
    const { handleServerMessage } = useChatStore.getState()
    handleServerMessage('target', { type: 'tool_use_complete', toolName: 'ScheduledTask', toolUseId: 'result', input: {} })
    const content = JSON.stringify({ kind: 'scheduled_task', schemaVersion: 1, operation, taskId: task.id, task })
    handleServerMessage('target', { type: 'tool_result', toolUseId: 'result', content, isError: false })
    expect(useChatStore.getState().sessions.target?.messages.at(-1)).toMatchObject({ type: 'tool_result', content })
  }

  it.each(['viewed', 'updated', 'deleted', 'created'])('keeps the last reliable snapshot when a late %s result cannot refresh', async operation => {
    const list = vi.spyOn(tasksApi, 'list').mockRejectedValue(new Error('offline'))
    receive(operation)
    expect(useTaskStore.getState().tasks).toEqual([saved])
    await vi.waitFor(() => expect(useTaskStore.getState().error).toBe('offline'))
    expect(list).toHaveBeenCalledOnce()
    expect(useTaskStore.getState().tasks).toEqual([saved])
  })

  it('does not undo a claim at the same revision or resurrect a removed task', async () => {
    const claimed = { ...saved, lastFiredAt: '2026-08-12T09:00:00Z' }
    useTaskStore.setState({ tasks: [claimed] })
    vi.spyOn(tasksApi, 'list').mockResolvedValueOnce({ tasks: [] }).mockRejectedValue(new Error('offline'))
    receive('updated', saved)
    expect(useTaskStore.getState().tasks).toEqual([claimed])
    await vi.waitFor(() => expect(useTaskStore.getState().tasks).toEqual([]))
    receive('viewed', saved)
    await vi.waitFor(() => expect(useTaskStore.getState().error).toBe('offline'))
    expect(useTaskStore.getState().tasks).toEqual([])
  })

  it('removes a task after the list confirms a successful deletion', async () => {
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [] })
    receive('deleted', saved)
    expect(useTaskStore.getState().tasks).toEqual([saved])
    await vi.waitFor(() => expect(useTaskStore.getState().tasks).toEqual([]))
    expect(useTaskStore.getState()).toMatchObject({ loaded: true, error: null, isLoading: false })
  })

  it('loads a new task from its host and discards a refresh that outlives the connection', async () => {
    useTaskStore.setState({ tasks: [] })
    const list = vi.spyOn(tasksApi, 'list').mockResolvedValueOnce({ tasks: [saved] }).mockResolvedValue({ tasks: [old] })
    receive('created')
    await vi.waitFor(() => expect(useTaskStore.getState().tasks).toEqual([saved]))
    receive('updated')
    endConnection()
    const replacement = { ...saved, name: 'Other host' }
    useTaskStore.setState({ tasks: [replacement], loaded: true })
    await Promise.resolve()
    expect(list).toHaveBeenCalledTimes(2)
    expect(useTaskStore.getState().tasks).toEqual([replacement])
  })
})

describe('scheduled turn completion notifications', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    notify.mockClear()
    useChatStore.setState({ sessions: { target: {
      ...createDefaultSessionState(), connectionState: 'connected',
      historyBootstrapDisabled: true, chatState: 'thinking',
    } } })
  })
  afterEach(() => {
    useChatStore.setState({ sessions: {} })
    useTaskStore.setState({ tasks: [] })
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const replayScheduled = () => useChatStore.getState().handleServerMessage('target', {
    type: 'user_message_replay', content: 'Check build', scheduledTask,
  })
  const complete = (text = 'No change', completedScheduledTask?: ScheduledTaskTrigger) => {
    useChatStore.setState(state => ({ sessions: { ...state.sessions, target: {
      ...state.sessions.target!, chatState: 'streaming', streamingText: text,
    } } }))
    useChatStore.getState().handleServerMessage('target', { type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 },
      ...(completedScheduledTask ? { scheduledTask: completedScheduledTask } : {}),
    })
  }

  // Scheduled notifications already have their own policy-aware polling path.
  // The ordinary reply path used to notify too, bypassing even `none`/`silent`.
  it.each<TaskNotificationPolicy>(['none', 'failed', 'important', 'all'])('leaves %s scheduled notifications to the task notifier', policy => {
    useTaskStore.setState({ tasks: [{ id: 'task', name: 'Check build', prompt: 'Check', cron: '* * * * *', createdAt: 1, enabled: true,
      notificationPolicy: policy, notification: { enabled: policy !== 'none', channels: ['desktop'] } }] })
    replayScheduled()
    complete()
    expect(notify).not.toHaveBeenCalled()
  })

  it('does not let a queued user guide enable generic notifications for the running scheduled turn', () => {
    replayScheduled()
    useChatStore.getState().handleServerMessage('target', { type: 'user_message_replay', content: 'Also check the tests' })
    complete()
    expect(notify).not.toHaveBeenCalled()
  })

  it('notifies normally for the next ordinary turn after a scheduled turn', () => {
    replayScheduled()
    complete()
    notify.mockClear()
    useChatStore.getState().handleServerMessage('target', { type: 'user_message_replay', content: 'Explain the result' })
    complete('Here is the explanation')
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ cooldownScope: 'agent-completion', body: 'Here is the explanation' }))
  })

  it.each([true, false])('uses the current history turn, not any old scheduled message (current scheduled: %s)', currentScheduled => {
    const messages = mapHistoryMessagesToUiMessages([{ id: 'trigger', type: 'user', content: 'Check', scheduledTask, timestamp: '2030-01-01T01:00:00Z' }])
    if (!currentScheduled) messages.push({ id: 'human', type: 'user_text', content: 'Explain', timestamp: 2 })
    messages.push({ id: 'queued', type: 'user_text', content: 'Not yet consumed', timestamp: 3, optimisticQueued: true } as UIMessage)
    // A previous completed turn can leave the in-memory marker false while
    // newly loaded history belongs to a scheduled turn started while offline.
    useChatStore.setState(state => ({ sessions: { target: { ...state.sessions.target!, messages, scheduledTaskTurn: false } } }))
    complete()
    expect(notify).toHaveBeenCalledTimes(currentScheduled ? 0 : 1)
  })

  it.each([
    { currentScheduled: true, failed: false },
    { currentScheduled: true, failed: true },
    { currentScheduled: false, failed: false },
  ])('reconciles completion provenance after a consumed guide and reconnect ($currentScheduled / failed: $failed)', async ({ currentScheduled, failed }) => {
    let onConnectionState!: Parameters<typeof wsManager.onConnectionState>[1]
    vi.spyOn(wsManager, 'connect').mockImplementation(() => {})
    vi.spyOn(wsManager, 'clearHandlers').mockImplementation(() => {})
    vi.spyOn(wsManager, 'onMessage').mockImplementation(() => () => {})
    vi.spyOn(wsManager, 'onConnectionState').mockImplementation((_id, callback) => {
      onConnectionState = callback
      return () => {}
    })
    vi.spyOn(useWorkflowStore.getState(), 'hydrateSession').mockResolvedValue()
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [{
      id: 'history-input', type: 'user', content: 'Current input', timestamp: '2030-01-01T01:00:00Z',
      ...(currentScheduled ? { scheduledTask } : {}),
    }, ...(currentScheduled ? [{ id: 'consumed-guide', type: 'user' as const, content: 'Also check tests', timestamp: '2030-01-01T01:01:00Z' }] : [])] })
    useChatStore.setState(state => ({ sessions: { target: {
      ...state.sessions.target!, connectionState: 'disconnected', scheduledTaskTurn: true,
    } } }))
    useChatStore.getState().connectToSession('target', { minimalBootstrap: true, prewarm: false, applyRuntimeSelection: false })
    expect(useChatStore.getState().sessions.target!.scheduledTaskTurn).toBeUndefined()
    onConnectionState('connected')
    useChatStore.setState(state => ({ sessions: { target: {
      ...state.sessions.target!, historyHydrated: true, scheduledTaskTurn: !currentScheduled,
    } } }))
    onConnectionState('reconnecting')
    expect(useChatStore.getState().sessions.target!.scheduledTaskTurn).toBeUndefined()
    await useChatStore.getState().loadHistory('target')
    expect(useChatStore.getState().sessions.target!.messages.some(message => message.type === 'user_text' && message.content === 'Current input')).toBe(true)
    if (failed) useChatStore.getState().handleServerMessage('target', { type: 'error', message: 'Scheduled check failed', code: 'SDK_ERROR' })
    // The latest durable user input is a human guide; only the host knows that
    // this result still terminates the scheduled run after renderer reconnect.
    complete(failed ? 'Check failed' : 'No change', currentScheduled ? scheduledTask : undefined)
    expect(notify).toHaveBeenCalledTimes(currentScheduled ? 0 : 1)
  })
})
