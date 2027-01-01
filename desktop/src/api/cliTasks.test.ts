import { afterEach, describe, expect, it, vi } from 'vitest'
import { useCLITaskStore } from '../stores/cliTaskStore'
import { api } from './client'
import { endConnection } from './connectionLifetime'

const listId = 'session-1'
const path = '/api/tasks/lists/session-1'
const task = {
  taskListId: listId, id: '1', subject: 'Review', description: '',
  status: 'completed', blocks: [], blockedBy: [],
}
const cleanup = { revision: 0, generation: 0, taskIds: ['1'] }
const store = useCLITaskStore.getState

describe('desktop task auto-cleanup', () => {
  afterEach(() => {
    store().clearTasks()
    vi.restoreAllMocks()
  })

  it('only dismisses locally on a legacy host or after a TodoWrite replaces the list', async () => {
    vi.spyOn(api, 'get')
      .mockResolvedValueOnce({ tasks: [task] })
      .mockResolvedValueOnce({ tasks: [task], cleanup })
    const post = vi.spyOn(api, 'post').mockResolvedValue({ ok: true })
    await store().fetchSessionTasks(listId)
    await store().resetCompletedTasks()
    expect(store().tasks).toEqual([])
    expect(post).not.toHaveBeenCalled()

    await store().refreshTasks()
    store().setTasksFromTodos([{ content: task.subject, status: 'completed' }])
    await store().resetCompletedTasks()
    expect(post).not.toHaveBeenCalled()
  })

  it('sends the observed targets to a distinct route and re-reads once on conflict', async () => {
    const pending = { ...task, id: '2', status: 'pending' }
    const get = vi.spyOn(api, 'get')
      .mockResolvedValueOnce({ tasks: [task], cleanup })
      .mockResolvedValueOnce({ tasks: [task, pending] })
    const post = vi.spyOn(api, 'post').mockRejectedValue({ status: 409 })
    await store().fetchSessionTasks(listId)
    await store().resetCompletedTasks()
    expect(post.mock.calls).toEqual([[`${path}/clear-completed`, cleanup]])
    expect(get.mock.calls).toEqual([[path], [path]])
    expect(store()).toMatchObject({
      tasks: [task, pending], resetting: false, completedAndDismissed: false,
    })
  })

  it('does not use a completion from a previous host on the new connection', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ tasks: [task], cleanup })
    const post = vi.spyOn(api, 'post').mockResolvedValue({ ok: true })
    await store().fetchSessionTasks(listId)
    endConnection()
    await store().resetCompletedTasks()
    expect(post).not.toHaveBeenCalled()
  })

  it('never retries a rejected cleanup as a reset or overwrites a newer local task', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ tasks: [task], cleanup })
    const post = vi.spyOn(api, 'post').mockRejectedValue({ status: 405 })
    await store().fetchSessionTasks(listId)
    const clearing = store().resetCompletedTasks()
    store().setTasksFromTodos([{ content: 'Next', status: 'pending' }])
    await clearing
    expect(post.mock.calls).toEqual([[`${path}/clear-completed`, cleanup]])
    expect(get).toHaveBeenCalledTimes(1)
    expect(store()).toMatchObject({ tasks: [{ subject: 'Next' }], resetting: false })
  })
})
