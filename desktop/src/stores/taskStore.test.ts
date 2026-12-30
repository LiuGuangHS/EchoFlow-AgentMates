import { afterEach, expect, it, vi } from 'vitest'
import { useTaskStore } from './taskStore'
import { tasksApi } from '@/api/tasks'
import { endConnection } from '@/api/connectionLifetime'
import type { CronTask } from '@/types/task'

const task: CronTask = { id: 'task', name: 'Check', prompt: 'Check', cron: '0 9 * * *', enabled: true, createdAt: 1 }
afterEach(() => { vi.restoreAllMocks(); useTaskStore.setState(useTaskStore.getInitialState(), true) })

it('does not resurrect a deleted task from a request started before deletion', async () => {
  let resolve!: (value: { tasks: CronTask[] }) => void
  vi.spyOn(tasksApi, 'list').mockImplementationOnce(() => new Promise(r => { resolve = r })).mockResolvedValue({ tasks: [] })
  vi.spyOn(tasksApi, 'delete').mockResolvedValue({ ok: true })
  useTaskStore.setState({ tasks: [task], loaded: true })
  const fetch = useTaskStore.getState().fetchTasks()
  await useTaskStore.getState().deleteTask(task.id)
  resolve({ tasks: [task] })
  await fetch
  expect(useTaskStore.getState().tasks).toEqual([])
  expect(useTaskStore.getState().loaded).toBe(true)
})

it('keeps stale tasks on failure and does not interpret a failed initial load as empty', async () => {
  vi.spyOn(tasksApi, 'list').mockRejectedValue(new Error('offline'))
  useTaskStore.setState({ tasks: [task] })
  await useTaskStore.getState().fetchTasks()
  expect(useTaskStore.getState()).toMatchObject({ loaded: false, tasks: [task], error: 'offline', isLoading: false })
})

it('ignores an older list response after a newer response completes', async () => {
  let resolve!: (value: { tasks: CronTask[] }) => void
  vi.spyOn(tasksApi, 'list').mockImplementationOnce(() => new Promise(r => { resolve = r })).mockResolvedValue({ tasks: [] })
  const first = useTaskStore.getState().fetchTasks()
  await useTaskStore.getState().fetchTasks()
  resolve({ tasks: [task] })
  await first
  expect(useTaskStore.getState().tasks).toEqual([])
})

it('preserves the original phone payloads for actions without a revision', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }))
  await useTaskStore.getState().runTask(task.id)
  await useTaskStore.getState().deleteTask(task.id)
  expect(request.mock.calls.map(([, options]) => [options?.method, options?.body])).toEqual([
    ['POST', '{}'], ['DELETE', undefined],
  ])
})

it('does not accept a missing launch or deletion acknowledgement as success', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}))
  useTaskStore.setState({ tasks: [task] })
  await expect(useTaskStore.getState().runTask(task.id, 2)).rejects.toThrow()
  await expect(useTaskStore.getState().deleteTask(task.id, 2)).rejects.toThrow()
  expect(useTaskStore.getState().tasks).toEqual([task])
})

it.each([true, undefined])('reconciles a terminal one-shot from logs when enabled is %s', async enabled => {
  const once: CronTask = {
    ...task, enabled, revision: 2, cron: '', lastFiredAt: '2026-07-26T10:00:00Z',
    schedule: { kind: 'once', runAt: '2099-01-01T12:00:00Z', timeZone: 'UTC' },
  }
  const completed = { ...once, revision: 3, enabled: false, scheduleState: 'completed' as const }
  const run = { id: 'run', taskId: task.id, taskName: task.name, prompt: task.prompt, startedAt: once.lastFiredAt! }
  vi.spyOn(tasksApi, 'getTaskRuns')
    .mockResolvedValueOnce({ runs: [{ ...run, status: 'running' }] })
    .mockResolvedValue({ runs: [{ ...run, status: 'completed' }] })
  const list = vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [completed] })
  useTaskStore.setState({ tasks: [once] })
  const poll = () => useTaskStore.getState().fetchTaskRuns(task.id, { summaryOnly: true })
  await poll()
  expect(list).not.toHaveBeenCalled()
  await poll()
  await vi.waitFor(() => expect(useTaskStore.getState().tasks).toEqual([completed]))
  await poll()
  expect(list).toHaveBeenCalledTimes(1)
})

it.each([false, undefined])('returns history arrays but reconciles one-shots only on the head or a cursor reset (recurring %s)', async recurring => {
  const runs = [{
    id: 'older', taskId: task.id, taskName: task.name, prompt: task.prompt,
    startedAt: '2026-07-26T10:00:00Z', status: 'completed' as const,
  }]
  const read = vi.spyOn(tasksApi, 'getTaskRuns')
    .mockResolvedValueOnce({ runs, nextCursor: 'next', revisionToken: 'v1' })
    .mockResolvedValueOnce({ runs, reset: true, revisionToken: 'v2' })
  const list = vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [] })
  useTaskStore.setState({ tasks: [{ ...task, recurring }] })
  const { fetchTaskRuns } = useTaskStore.getState()
  const onPage = vi.fn()
  await expect(fetchTaskRuns(task.id, { cursor: 'older', summaryOnly: true }, onPage)).resolves.toEqual(runs)
  expect(list).not.toHaveBeenCalled()
  expect(read).toHaveBeenCalledWith(task.id, { cursor: 'older', summaryOnly: true })
  expect(onPage).toHaveBeenCalledWith(expect.objectContaining({ nextCursor: 'next', revisionToken: 'v1' }))
  await expect(fetchTaskRuns(task.id, { cursor: 'next', summaryOnly: true }, onPage)).resolves.toEqual(runs)
  expect(onPage).toHaveBeenLastCalledWith(expect.objectContaining({ reset: true, revisionToken: 'v2' }))
  expect(list).toHaveBeenCalledOnce()
})

it('reconciles legacy one-time schedules on admission and completion by ID only', async () => {
  const startedAt = '2026-07-26T10:00:00Z'
  const run = { id: 'run', taskId: task.id, taskName: task.name, prompt: task.prompt, startedAt }
  const current = { ...task, enabled: undefined, createdAt: 0 }
  const running = { ...current, lastFiredAt: startedAt }
  const paused = { ...running, enabled: false, scheduleState: 'paused' as const }
  const other = { ...task, id: 'same-name', recurring: true }
  const history = vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [{ ...run, status: 'running' }] })
  const list = vi.spyOn(tasksApi, 'list')
    .mockResolvedValueOnce({ tasks: [other, running] })
    .mockResolvedValue({ tasks: [other, paused] })
  useTaskStore.setState({ tasks: [other, current] })
  const poll = () => useTaskStore.getState().fetchTaskRuns(task.id, { summaryOnly: true })
  await poll()
  expect(useTaskStore.getState().tasks).toEqual([other, running])
  await poll()
  expect(list).toHaveBeenCalledOnce()
  history.mockResolvedValue({ runs: [{ ...run, status: 'failed' }] })
  await poll()
  expect(useTaskStore.getState().tasks).toEqual([other, paused])
  await poll()
  expect(list).toHaveBeenCalledTimes(2)
})

it.each([undefined, { kind: 'cron' as const, expression: task.cron, timeZone: 'UTC' }])(
  'reconciles a projected one-shot against the current anchor after a pending history read for %j', async schedule => {
    const startedAt = '2031-01-01T09:00:00Z'
    const started = Date.parse(startedAt)
    const run = { id: 'r', taskId: task.id, taskName: task.name, prompt: task.prompt, startedAt, status: 'completed' as const }
    const claimed = { ...task, schedule, cronRunsOnce: true as const, lastFiredAt: startedAt }
    const paused = { ...claimed, enabled: false, scheduleState: 'paused' as const }
    vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [run] })
    const list = vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [paused] })
    useTaskStore.setState({ tasks: [claimed] })
    const poll = () => useTaskStore.getState().fetchTaskRuns(task.id)
    const previous = poll()
    useTaskStore.setState({ tasks: [{ ...claimed, scheduleAnchorAt: started + 1 }] })
    await expect(previous).resolves.toEqual([run])
    useTaskStore.setState({ tasks: [{ ...claimed, createdAt: started + 1, lastFiredAt: undefined }] })
    await poll()
    expect(list).not.toHaveBeenCalled()

    useTaskStore.setState({ tasks: [{ ...claimed, scheduleAnchorAt: started, lastFiredAt: new Date(started).toISOString() }] })
    await poll()
    expect(list).toHaveBeenCalledOnce()
    expect(useTaskStore.getState().tasks).toEqual([paused])
  },
)

it('skips history reconciliation for partial snapshots and repeating schedules', async () => {
  const list = vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [] })
  vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [{
    id: 'run', taskId: task.id, taskName: task.name, prompt: task.prompt,
    startedAt: '2026-07-26T10:00:00Z', status: 'completed',
  }] })
  const schedule = { kind: 'cron' as const, expression: task.cron, timeZone: 'UTC' }
  for (const patch of [{ recurring: true }, { schedule }, { schedule, recurring: false }, { createdAt: NaN }, { cron: '' }]) {
    useTaskStore.setState({ tasks: [{ ...task, ...patch }] })
    await useTaskStore.getState().fetchTaskRuns(task.id)
  }
  expect(list).not.toHaveBeenCalled()
})

it('does not apply old task writes to the same ID on a replacement connection', async () => {
  vi.spyOn(tasksApi, 'update').mockResolvedValue({ task: { ...task, enabled: false } })
  vi.spyOn(tasksApi, 'delete').mockResolvedValue({ ok: true })
  useTaskStore.setState({ tasks: [task] })
  const updating = useTaskStore.getState().updateTask(task.id, { enabled: false })
  const deleting = useTaskStore.getState().deleteTask(task.id)
  endConnection()
  const replacement = { ...task, name: 'Replacement' }
  useTaskStore.setState({ tasks: [replacement], loaded: true })
  await expect(updating).rejects.toMatchObject({ name: 'AbortError' })
  await expect(deleting).rejects.toMatchObject({ name: 'AbortError' })
  expect(useTaskStore.getState().tasks).toEqual([replacement])
})

it.each(['success', 'failure'])('discards a stale task list %s after a connection change', async outcome => {
  const list = vi.spyOn(tasksApi, 'list')
  if (outcome === 'success') list.mockResolvedValue({ tasks: [task] })
  else list.mockRejectedValue(new Error('old host offline'))
  const loading = useTaskStore.getState().fetchTasks()
  endConnection()
  const replacement = { ...task, name: 'Replacement' }
  useTaskStore.setState({ tasks: [replacement], loaded: true })
  await loading
  expect(useTaskStore.getState()).toMatchObject({ tasks: [replacement], loaded: true, error: null, isLoading: false })
})

it('never reconciles a one-time task from a log poll started on another connection', async () => {
  vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [{
    id: 'old', taskId: task.id, taskName: task.name, prompt: task.prompt,
    startedAt: '2026-07-26T10:00:00Z', status: 'completed',
  }] })
  const list = vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [] })
  const previous = useTaskStore.getState().fetchTaskRuns(task.id)
  endConnection()
  useTaskStore.setState({ tasks: [{ ...task, recurring: false }] })
  await expect(previous).rejects.toMatchObject({ name: 'AbortError' })
  expect(list).not.toHaveBeenCalled()
})

it('ignores an aborted log read even if the transport returns a one-time run', async () => {
  const controller = new AbortController()
  const list = vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [] })
  vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [{
    id: 'late', taskId: task.id, taskName: task.name, prompt: task.prompt,
    startedAt: '2026-07-26T10:00:00Z', status: 'completed',
  }] })
  useTaskStore.setState({ tasks: [{ ...task, recurring: false }] })
  const previous = useTaskStore.getState().fetchTaskRuns(task.id, { signal: controller.signal })
  controller.abort()
  await expect(previous).rejects.toMatchObject({ name: 'AbortError' })
  expect(list).not.toHaveBeenCalled()
})

it('rejects malformed or unrelated history before reconciling a one-time task', async () => {
  const list = vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [] })
  vi.spyOn(tasksApi, 'getTaskRuns')
    .mockResolvedValueOnce({ runs: {} as never })
    .mockResolvedValueOnce({ runs: [{
      id: 'run', taskId: 'another', taskName: 'Other', prompt: 'Other',
      startedAt: '2026-07-26T10:00:00Z', status: 'completed',
    }] })
  useTaskStore.setState({ tasks: [{ ...task, recurring: false }] })
  const { fetchTaskRuns } = useTaskStore.getState()
  await expect(fetchTaskRuns(task.id)).rejects.toThrow()
  await expect(fetchTaskRuns(task.id)).rejects.toThrow()
  expect(list).not.toHaveBeenCalled()
})

it.each(['removed', 'newer'])('keeps the refreshed list when a delayed update arrives for a %s task', async outcome => {
  const current = { ...task, revision: 3 }
  const latest = outcome === 'removed' ? [] : [{ ...task, revision: 5 }]
  let finish!: (value: { task: CronTask }) => void
  vi.spyOn(tasksApi, 'update').mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: latest })
  useTaskStore.setState({ tasks: [current], loaded: true })
  const updating = useTaskStore.getState().updateTask(task.id, { revision: 3, enabled: false })
  await useTaskStore.getState().fetchTasks()
  finish({ task: { ...task, revision: 4, enabled: false } })
  await updating
  expect(useTaskStore.getState().tasks).toEqual(latest)
})
