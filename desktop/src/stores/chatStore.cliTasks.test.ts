import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cliTasksApi } from '../api/cliTasks'
import { sessionsApi } from '../api/sessions'
import type { CLITask } from '../types/cliTask'
import { createDefaultSessionState, useChatStore } from './chatStore'
import { useCLITaskStore } from './cliTaskStore'
import { useWorkflowStore } from './workflowStore'

const id = 'session-with-tasks'
const task: CLITask = {
  taskListId: id, id: '1', subject: 'Finish review', description: '',
  status: 'in_progress', blocks: [], blockedBy: [],
}
const tasks = useCLITaskStore.getState
const row = { id: 'assistant', type: 'assistant' as const, timestamp: '2026-12-30T12:00:00Z' }

describe('CLI task lists during history restoration', () => {
  beforeEach(() => {
    vi.spyOn(useWorkflowStore.getState(), 'hydrateSession').mockResolvedValue()
    useChatStore.setState({ sessions: { [id]: createDefaultSessionState(id) } })
  })

  afterEach(() => {
    tasks().clearTasks()
    useChatStore.setState({ sessions: {} })
    vi.restoreAllMocks()
  })

  it.each(['loadHistory', 'reloadHistory'] as const)('keeps a slower task read when %s has no TodoWrite', async method => {
    const poll = Promise.withResolvers<{ tasks: CLITask[] }>()
    vi.spyOn(cliTasksApi, 'getTasksForList').mockReturnValueOnce(poll.promise)
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValueOnce({ messages: [] })

    const fetching = tasks().fetchSessionTasks(id)
    await useChatStore.getState()[method](id)
    poll.resolve({ tasks: [task] })
    await fetching

    expect(tasks().tasks).toEqual([task])
  })

  it.each(['loadHistory', 'reloadHistory'] as const)('preserves a known list across %s and applies the next completion and reopening', async method => {
    const completed = { ...task, status: 'completed' as const }
    vi.spyOn(cliTasksApi, 'getTasksForList')
      .mockResolvedValueOnce({ tasks: [task] })
      .mockResolvedValueOnce({ tasks: [completed] })
      .mockResolvedValueOnce({ tasks: [task] })
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValueOnce({ messages: [
      { ...row, parentToolUseId: 'child', content: [
        { type: 'tool_use', id: 'child-task', name: 'TodoWrite', input: { todos: [] } },
      ] },
    ] })

    await tasks().fetchSessionTasks(id)
    await useChatStore.getState()[method](id)
    expect(tasks().tasks).toEqual([task])
    await tasks().refreshTasks()
    tasks().markCompletedAndDismissed()
    expect(tasks().completedAndDismissed).toBe(true)
    await tasks().refreshTasks()
    expect(tasks()).toMatchObject({ tasks: [task], completedAndDismissed: false })
  })

  it('preserves a known list when background history recovery has no task evidence', async () => {
    vi.spyOn(cliTasksApi, 'getTasksForList').mockResolvedValueOnce({ tasks: [task] })
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValueOnce({ messages: [], page: {
      nextCursor: 'older', hasMore: true, historyComplete: false,
      sourceVersion: 'v1', scannedBytes: 10, omittedOversizedEntries: 0,
    } })
    vi.spyOn(sessionsApi, 'getHistoryRecovery').mockResolvedValueOnce({
      status: 'ready', messages: [], sourceVersion: 'v1', tokenUsage: null, omittedRecords: 0,
    })

    await tasks().fetchSessionTasks(id)
    await useChatStore.getState().loadHistory(id)
    await vi.waitFor(() => expect(useChatStore.getState().sessions[id]?.historyRecoveryStatus).toBe('ready'))
    expect(tasks().tasks).toEqual([task])
  })

  it('honors an explicit empty TodoWrite and discards the previous in-flight read', async () => {
    const poll = Promise.withResolvers<{ tasks: CLITask[] }>()
    vi.spyOn(cliTasksApi, 'getTasksForList').mockReturnValueOnce(poll.promise)
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValueOnce({ messages: [
      { ...row, content: [{ type: 'tool_use', id: 'clear', name: 'TodoWrite', input: { todos: [] } }] },
    ] })

    const fetching = tasks().fetchSessionTasks(id)
    await useChatStore.getState().loadHistory(id)
    poll.resolve({ tasks: [task] })
    await fetching
    expect(tasks().tasks).toEqual([])
  })
})
