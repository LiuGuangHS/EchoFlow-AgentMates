import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'

import { TaskRow } from './TaskRow'
import { ScheduledTasks } from '@/pages/ScheduledTasks'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { tasksApi } from '@/api/tasks'
import { ToastContainer } from '@/components/layout/Toast'
import { t } from '@/i18n'
import { useUIStore } from '@/stores/uiStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTaskStore } from '../../stores/taskStore'
import type { CronTask } from '../../types/task'

const task: CronTask = {
  id: 'task-1',
  name: 'daily-code-review',
  description: 'Review yesterday’s commits',
  cron: '*/20 * * * *',
  prompt: 'Look at the commits',
  enabled: true,
  createdAt: Date.parse('2026-07-26T09:00:00.000Z'),
  lastFiredAt: '2026-07-26T09:20:00.000Z',
}

function renderRow(props: Partial<Parameters<typeof TaskRow>[0]> = {}) {
  useSettingsStore.setState({ locale: 'en' })
  return render(
    <TaskRow task={task} showLogs={false} onToggleLogs={vi.fn()} {...props} />,
  )
}

const button = (name: string) => screen.getByRole('button', { name })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function confirmToggle(action: 'Enable' | 'Disable') {
  fireEvent.click(button('More actions'))
  fireEvent.click(button(action))
  return button(action)
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  useUIStore.setState(useUIStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useTaskStore.setState(useTaskStore.getInitialState(), true)
})

describe('TaskRow', () => {
  it('keeps the schedule and actions associated with the full task name on narrow rows', () => {
    const name = 'Review changes in the mobile workspace before the daily standup'
    renderRow({ task: { ...task, name } })
    const row = within(screen.getByRole('group', { name }))
    expect(row.getByText(name)).toBeVisible()
    expect(row.getByText('Runs every 20 minutes')).toBeVisible()
    expect(row.getByRole('button', { name: 'Run now' })).toBeEnabled()
    expect(row.getByRole('button', { name: 'More actions' })).toBeEnabled()
  })

  it('exposes the logs toggle as a pressed state rather than a background class', () => {
    // The open state used to be a bare `bg-[…]` override, which is invisible to
    // assistive tech and could lose to the tone's own hover fill depending on
    // stylesheet order.
    const { rerender } = renderRow()
    expect(screen.getByRole('button', { name: 'Logs' })).toHaveAttribute('aria-pressed', 'false')

    rerender(<TaskRow task={task} showLogs onToggleLogs={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Logs' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('reads the schedule out as one caption line with the raw cron on hover', () => {
    renderRow()
    expect(screen.getByTitle('*/20 * * * *')).toHaveTextContent('Runs every 20 minutes')
    // Created / last run / description used to be two stacked lines; the handoff
    // folds them into a single caption separated by middots.
    expect(screen.getByText(/Review yesterday/)).toHaveTextContent(/Created: .+ · Last run: .+ · Review/)
  })

  it('keeps the run button unavailable while the task is disabled', () => {
    renderRow({ task: { ...task, enabled: false } })
    expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled()
  })

  it('prevents a second run until the confirmed request settles', async () => {
    let finish!: () => void
    const runTask = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    useTaskStore.setState({ runTask })
    renderRow()
    const run = screen.getByRole('button', { name: 'Run now' })
    fireEvent.click(run)
    expect(runTask).not.toHaveBeenCalled()
    const confirm = screen.getAllByRole('button', { name: 'Run now' }).find(button => button !== run)
    act(() => {
      confirm!.click()
      confirm!.click()
    })
    expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id)
    expect(run).toBeDisabled()
    expect(run).toHaveAttribute('aria-busy', 'true')
    await act(async () => { finish() })
    expect(run).toBeEnabled()
    expect(run).not.toHaveAttribute('aria-busy')
  })

  it.each([
    [new ApiError(409, { error: 'SCHEDULED_SESSION_BUSY', message: 'private detail' }), 'Task is unavailable · Session running'],
    [new ApiError(409, { error: 'SCHEDULED_TASK_RUNNING', message: 'private detail' }), 'Task is unavailable · Task in progress'],
    [new ApiError(503, { error: 'SCHEDULED_TASK_UNAVAILABLE', message: 'private detail' }), 'Task is unavailable'],
    [new ApiError(500, { error: 'SCHEDULED_SESSION_BUSY', message: 'private detail' }), 'Task is unavailable'],
    [new Error('private detail'), 'Task is unavailable'],
  ] as const)('announces a refused manual run and waits for an explicit retry (case %#)', async (error, message) => {
    vi.useFakeTimers()
    const runTask = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(undefined)
    useTaskStore.setState({ runTask })
    renderRow()
    render(<ToastContainer />)
    const run = button('Run now')
    fireEvent.click(run)
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Run now' })[1]!) })

    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('data-tone', 'error')
    expect(alert.textContent).toBe(message)
    expect(screen.queryByText(/private detail/)).toBeNull()
    expect(run).toBeEnabled()
    expect(run).not.toHaveAttribute('aria-busy')
    expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id)

    fireEvent.click(run)
    expect(runTask).toHaveBeenCalledTimes(1)
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Run now' })[1]!) })
    expect(run).toBeEnabled()
    expect(runTask.mock.calls).toEqual([[task.id], [task.id]])
  })

  it('names the menu items by their label alone, not by the icon ligature', () => {
    // The material-symbols spans render their glyph name as text, so without
    // `aria-hidden` every menu item was announced as "edit Edit".
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
  })

  it('shows a finished one-time task as completed and offers no enable action', () => {
    renderRow({ task: { ...task, enabled: false, scheduleState: 'completed' } })
    expect(screen.getByLabelText('Completed')).toBeInTheDocument()
    expect(screen.queryByLabelText('Disabled')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Enable' })).not.toBeInTheDocument()
  })

  it.each([
    { change: 'revision', patch: { revision: 4 } },
    { change: 'revision and action', patch: { revision: 4, enabled: false } },
    { change: 'action alone', patch: { enabled: false } },
    { change: 'task ID', patch: { id: 'task-2' } },
  ])('retires an open confirmation after a change in $change', ({ patch }) => {
    const updateTask = vi.fn()
    useTaskStore.setState({ updateTask })
    const current = { ...task, revision: 3 }
    const { rerender } = renderRow({ task: current })
    const oldConfirm = confirmToggle('Disable')
    const next = { ...current, ...patch }
    rerender(<TaskRow task={next} showLogs={false} onToggleLogs={vi.fn()} />)
    act(() => oldConfirm.click())
    expect(updateTask).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(button('More actions')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByLabelText(next.enabled ? 'Active' : 'Disabled')).toBeInTheDocument()
  })

  describe.each(['Run now', 'Delete'])('%s confirmation', action => {
    function openConfirmation() {
      if (action === 'Delete') fireEvent.click(button('More actions'))
      fireEvent.click(button(action))
      return action === 'Delete' ? button(action) : screen.getAllByRole('button', { name: action })[1]!
    }

    it.each([
      { change: 'revision', patch: { revision: 4 } },
      { change: 'revision and enabled state', patch: { revision: 4, enabled: false } },
      { change: 'enabled state alone', patch: { enabled: false } },
      { change: 'task ID', patch: { id: 'task-2' } },
    ])('discards the old confirmation after a change in $change', async ({ patch }) => {
      const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }))
      const current = { ...task, revision: 3 }
      const { rerender } = renderRow({ task: current })
      const oldConfirm = openConfirmation()
      const next = { ...current, ...patch }
      rerender(<TaskRow task={next} showLogs={false} onToggleLogs={vi.fn()} />)
      await act(async () => { oldConfirm.click() })
      expect(request).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
      expect(button('More actions')).toHaveAttribute('aria-expanded', 'false')

      if (action === 'Run now' && !next.enabled) {
        expect(button('Run now')).toBeDisabled()
        return
      }
      const confirm = openConfirmation()
      expect(request).not.toHaveBeenCalled()
      await act(async () => { confirm.click() })
      const path = `/api/scheduled-tasks/${next.id}`
      expect(request).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(action === 'Delete' ? path : `${path}/run`),
        expect.objectContaining({ method: action === 'Delete' ? 'DELETE' : 'POST' }),
      )
      expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ expectedRevision: next.revision })
    })

    it('refreshes on a conflicting change before the row has rerendered and never replays', async () => {
      const submit = vi.fn().mockRejectedValue(new ApiError(409, { error: 'CONFLICT' }))
      const fetchTasks = vi.fn().mockResolvedValue(undefined)
      const addToast = vi.fn()
      useTaskStore.setState({ runTask: submit, deleteTask: submit, fetchTasks })
      useUIStore.setState({ addToast })
      renderRow({ task: { ...task, revision: 3 } })
      const confirm = openConfirmation()
      await act(async () => { confirm.click() })
      expect(submit).toHaveBeenCalledExactlyOnceWith(task.id, 3)
      expect(fetchTasks).toHaveBeenCalledTimes(1)
      expect(addToast).toHaveBeenCalledWith({ type: 'warning', message: t('tasks.toggleConflict') })
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    })

    it('keeps a legacy confirmation valid when only the last run changes', async () => {
      const submit = vi.fn().mockResolvedValue(undefined)
      useTaskStore.setState({ runTask: submit, deleteTask: submit })
      const { rerender } = renderRow()
      const confirm = openConfirmation()
      const updated = { ...task, lastFiredAt: '2026-07-26T10:00:00Z' }
      rerender(<TaskRow task={updated} showLogs={false} onToggleLogs={vi.fn()} />)
      await act(async () => { confirm.click() })
      expect(submit).toHaveBeenCalledExactlyOnceWith(task.id)
    })
  })

  it('keeps a pending launch and its missing receipt across page changes until a fresh confirmation', async () => {
    const pending = deferred<void>()
    const runTask = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(undefined)
    useTaskStore.setState({ runTask })
    useUIStore.setState({ addToast: vi.fn() })
    const current = { ...task, revision: 3 }
    const first = renderRow({ task: current })
    fireEvent.click(button('Run now'))
    const oldConfirm = screen.getAllByRole('button', { name: 'Run now' })[1]!
    fireEvent.click(oldConfirm)
    first.unmount()
    const second = renderRow({ task: { ...current } })
    expect(button('Run now')).toBeDisabled()
    second.unmount()
    await act(async () => pending.reject(new TypeError('lost receipt')))

    renderRow({ task: { ...current } })
    expect(screen.getByText(t('tasks.runUnconfirmed'))).toBeVisible()
    fireEvent.click(oldConfirm)
    fireEvent.click(button('Run now'))
    expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id, 3)
    await act(async () => { screen.getAllByRole('button', { name: 'Run now' })[1]!.click() })
    expect(runTask.mock.calls).toEqual([[task.id, 3], [task.id, 3]])
    expect(screen.queryByText(t('tasks.runUnconfirmed'))).toBeNull()
  })

  it('refreshes logs opened on the returning page when the old request settles', async () => {
    const pending = deferred<void>()
    const fetchTaskRuns = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{
      id: 'run', taskId: task.id, taskName: task.name, prompt: task.prompt,
      status: 'completed', startedAt: '2026-07-26T10:00:00Z',
    }])
    useTaskStore.setState({ runTask: () => pending.promise, fetchTaskRuns })
    const first = renderRow()
    fireEvent.click(button('Run now'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Run now' })[1]!)
    first.unmount()
    renderRow({ showLogs: true })
    await screen.findByText(t('tasks.noLogs'))
    await act(async () => pending.resolve())
    expect(screen.getByText(t('tasks.runStatus.completed'))).toBeVisible()
    expect(fetchTaskRuns).toHaveBeenCalledTimes(2)
  })

  it.each(['Disable', 'Delete'])('keeps %s pending when returning to the task list', async action => {
    const pending = deferred<void>()
    const submit = vi.fn(() => pending.promise)
    useTaskStore.setState({ updateTask: submit, deleteTask: submit })
    const first = renderRow()
    fireEvent.click(button('More actions'))
    fireEvent.click(button(action))
    fireEvent.click(button(action))
    first.unmount()
    renderRow()
    fireEvent.click(button('More actions'))
    expect(button(action)).toBeDisabled()
    await act(async () => pending.resolve())
    expect(button(action)).toBeEnabled()
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('retires a confirmation even if a replacement connection has the same task and revision', () => {
    const updateTask = vi.fn()
    useTaskStore.setState({ updateTask })
    renderRow({ task: { ...task, revision: 3 } })
    const old = confirmToggle('Disable')
    act(() => {
      endConnection()
      old.click()
    })
    expect(updateTask).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  })

  it.each(['Run now', 'Delete', 'Disable'])('ignores a late %s conflict on another connection', async action => {
    const pending = deferred<void>()
    const submit = vi.fn(() => pending.promise)
    const fetchTasks = vi.fn()
    const addToast = vi.fn()
    useTaskStore.setState({ runTask: submit, updateTask: submit, deleteTask: submit, fetchTasks })
    useUIStore.setState({ addToast })
    const view = renderRow({ task: { ...task, revision: 3 } })
    if (action !== 'Run now') fireEvent.click(button('More actions'))
    fireEvent.click(button(action))
    fireEvent.click(screen.getAllByRole('button', { name: action })[action === 'Run now' ? 1 : 0]!)
    expect(submit).toHaveBeenCalledTimes(1)
    view.unmount()
    endConnection()
    await act(async () => pending.reject(new ApiError(409, { error: 'CONFLICT' })))
    expect(fetchTasks).not.toHaveBeenCalled()
    expect(addToast).not.toHaveBeenCalled()
  })

  it('ignores a successful one-time receipt after leaving the previous connection', async () => {
    const pending = deferred<void>()
    const fetchTasks = vi.fn()
    useTaskStore.setState({ runTask: () => pending.promise, fetchTasks })
    const view = renderRow({ task: { ...task, recurring: false } })
    fireEvent.click(button('Run now'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Run now' })[1]!)
    view.unmount()
    endConnection()
    await act(async () => pending.resolve())
    expect(fetchTasks).not.toHaveBeenCalled()
  })

  it('releases the run control when the conflict refresh fails without replaying the write', async () => {
    const runTask = vi.fn().mockRejectedValue(new ApiError(409, { error: 'CONFLICT' }))
    const list = vi.spyOn(tasksApi, 'list').mockRejectedValue(new Error('offline'))
    const current = { ...task, revision: 3 }
    useTaskStore.setState({ tasks: [current], runTask })
    useUIStore.setState({ addToast: vi.fn() })
    renderRow({ task: current })
    fireEvent.click(button('Run now'))
    await act(async () => { screen.getAllByRole('button', { name: 'Run now' })[1]!.click() })
    expect(list).toHaveBeenCalledTimes(1)
    expect(useTaskStore.getState()).toMatchObject({ tasks: [current], error: 'offline', isLoading: false })
    expect(button('Run now')).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id, 3)
  })

  it('locks a pending deletion and reports failure before allowing a new confirmation', async () => {
    let refuse!: (error: Error) => void
    const pending = new Promise<void>((_resolve, reject) => { refuse = reject })
    const deleteTask = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(undefined)
    useTaskStore.setState({ deleteTask })
    renderRow({ task: { ...task, revision: 3 } })
    render(<ToastContainer />)
    fireEvent.click(button('More actions'))
    fireEvent.click(button('Delete'))
    const confirm = button('Delete')
    act(() => {
      confirm.click()
      confirm.click()
    })
    fireEvent.click(button('More actions'))
    expect(button('Delete')).toBeDisabled()
    await act(async () => { refuse(new Error('private detail')) })
    expect(screen.getByRole('alert').textContent).toBe(t('tasks.deleteFailed'))
    expect(deleteTask).toHaveBeenCalledExactlyOnceWith(task.id, 3)
    fireEvent.click(button('Delete'))
    expect(deleteTask).toHaveBeenCalledTimes(1)
    await act(async () => { button('Delete').click() })
    expect(deleteTask).toHaveBeenCalledTimes(2)
  })

  it.each([
    [new ApiError(503, { error: 'SCHEDULED_TASK_UNAVAILABLE' }), 'failed'],
    [new TypeError('lost receipt'), 'completed'],
  ] as const)('refreshes an already empty log after a manual run settles with %s', async (error, status) => {
    const runTask = vi.fn().mockRejectedValue(error)
    const fetchTaskRuns = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{
      id: 'run', taskId: task.id, taskName: task.name, prompt: task.prompt, status,
      startedAt: '2026-07-26T10:00:00Z',
    }])
    useTaskStore.setState({ runTask, fetchTaskRuns })
    renderRow({ showLogs: true })
    await screen.findByText(t('tasks.noLogs'))
    fireEvent.click(button('Run now'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Run now' })[1]!)
    await screen.findByText(t(`tasks.runStatus.${status}`))
    expect(runTask).toHaveBeenCalledTimes(1)
    if (status === 'completed') expect(screen.getByText(t('tasks.runUnconfirmed'))).toBeInTheDocument()
  })

  it.each(['accepted', 'lost'])('reconciles a one-time launch when the receipt is %s', async outcome => {
    const once: CronTask = {
      ...task, revision: 3, lastFiredAt: undefined, cron: '',
      schedule: { kind: 'once', runAt: '2099-01-01T12:00:00Z', timeZone: 'UTC' },
      nextRunAt: Date.parse('2099-01-01T12:00:00Z'),
    }
    const runTask = vi.fn(async () => {
      if (outcome === 'lost') throw new TypeError('lost receipt')
    })
    let finishRefresh!: () => void
    const fetchTasks = vi.fn(() => new Promise<void>(resolve => { finishRefresh = resolve }))
    useTaskStore.setState({ runTask, fetchTasks })
    const view = renderRow({ task: once })
    const run = button('Run now')
    fireEvent.click(run)
    expect(screen.getByText(t('tasks.confirmRunOnce'))).toBeInTheDocument()
    await act(async () => { screen.getAllByRole('button', { name: 'Run now' })[1]!.click() })
    expect(fetchTasks).toHaveBeenCalledTimes(1)
    expect(run).toBeDisabled()
    const claimed = { ...once, lastFiredAt: '2026-07-26T10:00:00Z', nextRunAt: undefined }
    view.rerender(<TaskRow task={claimed} showLogs={false} onToggleLogs={vi.fn()} />)
    await act(async () => { finishRefresh() })
    expect(run).toBeDisabled()
    expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id, 3)
    view.rerender(<TaskRow task={{ ...once, revision: 4, lastFiredAt: claimed.lastFiredAt }} showLogs={false} onToggleLogs={vi.fn()} />)
    expect(run).toBeEnabled()
    expect(screen.queryByText(t('tasks.runUnconfirmed'))).toBeNull()
  })

  it('reconciles a one-time run through the page and log polling after a missing receipt', async () => {
    vi.useFakeTimers()
    useSettingsStore.setState({ locale: 'en' })
    const startedAt = '2026-07-26T10:00:00Z'
    const once: CronTask = {
      ...task, revision: 3, lastFiredAt: undefined, cron: '',
      schedule: { kind: 'once', runAt: '2099-01-01T12:00:00Z', timeZone: 'UTC' },
      nextRunAt: Date.parse('2099-01-01T12:00:00Z'),
    }
    const claimed = { ...once, lastFiredAt: startedAt, nextRunAt: undefined }
    const run = { id: 'run', taskId: task.id, taskName: task.name, prompt: task.prompt, startedAt }
    vi.spyOn(tasksApi, 'list')
      .mockResolvedValueOnce({ tasks: [once] })
      .mockResolvedValueOnce({ tasks: [claimed] })
      .mockResolvedValue({ tasks: [{ ...claimed, revision: 4, enabled: false, scheduleState: 'completed' }] })
    const logs = vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [] })
    // Exercise the actual POST and acknowledgement check. The log starts empty.
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}))

    await act(async () => { render(<ScheduledTasks />) })
    fireEvent.click(button('Run now'))
    expect(screen.getByText(t('tasks.confirmRunOnce'))).toBeInTheDocument()
    await act(async () => { screen.getAllByRole('button', { name: 'Run now' })[1]!.click() })
    expect(button('Logs')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(t('tasks.noLogs'))).toBeInTheDocument()
    expect(screen.getByText(t('tasks.runUnconfirmed'))).toBeInTheDocument()
    expect(button('Run now')).toBeDisabled()

    logs.mockResolvedValue({ runs: [{ ...run, status: 'completed' }] })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.getByText(t('tasks.runStatus.completed'))).toBeInTheDocument()
    expect(screen.getByLabelText('Completed')).toBeInTheDocument()
    expect(screen.queryByText(t('tasks.runUnconfirmed'))).toBeNull()
    expect(button('Run now')).toBeDisabled()
    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\/api\/scheduled-tasks\/task-1\/run$/),
      expect.objectContaining({ method: 'POST' }),
    )
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ expectedRevision: 3 })
  })

  it('withdraws a pending resume when a one-time task completes', () => {
    const paused = { ...task, enabled: false, scheduleState: 'paused' as const }
    const { rerender } = renderRow({ task: paused })
    confirmToggle('Enable')
    rerender(<TaskRow task={{ ...paused, scheduleState: 'completed' }} showLogs={false} onToggleLogs={vi.fn()} />)
    expect(screen.getByLabelText('Completed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Enable' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  })

  it.each([3, undefined])('submits the observed revision %s exactly once through the task API', async revision => {
    const current = { ...task, revision }
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ task: { ...current, enabled: false } }))
    const { rerender } = renderRow({ task: current })
    confirmToggle('Disable')
    rerender(<TaskRow task={{ ...current, lastFiredAt: '2026-07-26T10:00:00Z' }} showLogs={false} onToggleLogs={vi.fn()} />)
    fireEvent.click(button('Disable'))
    await waitFor(() => expect(useTaskStore.getState().tasks[0]?.enabled).toBe(false))
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/api\/scheduled-tasks\/task-1$/), expect.objectContaining({ method: 'PUT' }))
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual(
      revision === undefined ? { enabled: false } : { enabled: false, expectedRevision: 3 },
    )
  })

  it('blocks repeated confirmations and a second toggle while the write is pending', async () => {
    const pending = deferred<void>()
    const updateTask = vi.fn(() => pending.promise)
    useTaskStore.setState({ updateTask })
    renderRow({ task: { ...task, revision: 3, enabled: false } })
    const confirm = confirmToggle('Enable')
    act(() => {
      confirm.click()
      confirm.click()
    })
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { enabled: true, revision: 3 })
    fireEvent.click(button('More actions'))
    expect(button('Enable')).toBeDisabled()
    await act(async () => pending.resolve())
    expect(button('Enable')).toBeEnabled()
  })

  it('refreshes after a 409 and requires a new confirmation against the returned version', async () => {
    const addToast = vi.fn()
    useUIStore.setState({ addToast })
    const current = { ...task, revision: 3 }
    const newer = { ...task, revision: 4, enabled: false }
    const refresh = deferred<Response>()
    const request = vi.fn<typeof fetch>()
      .mockRejectedValue(new Error('Unexpected request'))
      .mockResolvedValueOnce(Response.json({ error: 'CONFLICT' }, { status: 409 }))
      .mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce(Response.json({ task: { ...task, revision: 5 } }))
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) =>
      String(url).endsWith('/api/diagnostics/events') ? Promise.resolve(Response.json({})) : request(url, options))
    useTaskStore.setState({ tasks: [current] })
    useSettingsStore.setState({ locale: 'en' })
    function CurrentRow() {
      const latest = useTaskStore(state => state.tasks[0]!)
      return <TaskRow task={latest} showLogs={false} onToggleLogs={vi.fn()} />
    }
    render(<CurrentRow />)
    fireEvent.click(confirmToggle('Disable'))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ enabled: false, expectedRevision: 3 })
    expect(request).toHaveBeenLastCalledWith(expect.stringMatching(/\/api\/scheduled-tasks$/), expect.objectContaining({ method: 'GET' }))
    fireEvent.click(button('More actions'))
    expect(button('Disable')).toBeDisabled()
    await act(async () => refresh.resolve(Response.json({ tasks: [newer] })))
    expect(await screen.findByLabelText('Disabled')).toBeInTheDocument()
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ message: t('tasks.toggleConflict') }))
    expect(request).toHaveBeenCalledTimes(2)
    fireEvent.click(button('Enable'))
    expect(request).toHaveBeenCalledTimes(2)
    fireEvent.click(button('Enable'))
    await screen.findByLabelText('Active')
    expect(request).toHaveBeenCalledTimes(3)
    expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body))).toEqual({ enabled: true, expectedRevision: 4 })
  })

  it('reports a refused resume and allows an explicit retry without refreshing', async () => {
    const updateTask = vi.fn().mockRejectedValueOnce(new Error('One-time task must be scheduled in the future')).mockResolvedValueOnce(undefined)
    const fetchTasks = vi.fn()
    const addToast = vi.fn()
    useUIStore.setState({ addToast })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    useTaskStore.setState({ updateTask, fetchTasks })
    renderRow({ task: { ...task, enabled: false } })
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Enable' }))
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledWith('Failed to update task:', expect.any(Error)))
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ message: t('tasks.toggleFailed') }))
    expect(fetchTasks).not.toHaveBeenCalled()
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { enabled: true })
    const retry = confirmToggle('Enable')
    await act(async () => { fireEvent.click(retry) })
    expect(updateTask).toHaveBeenCalledTimes(2)
  })
})
