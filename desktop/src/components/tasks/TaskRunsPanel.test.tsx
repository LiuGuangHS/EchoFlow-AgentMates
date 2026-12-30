import { afterEach, describe, expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'

import { TaskRunsPanel } from './TaskRunsPanel'
import { endConnection } from '@/api/connectionLifetime'
import { tasksApi } from '@/api/tasks'
import { TaskList } from './TaskList'
import { isPhoneWorkspaceRoute } from '../../../../src/shared/phoneWorkspace'
import * as phoneWorkspace from '@/lib/phoneWorkspace'
import { useChatStore } from '@/stores/chatStore'
import { SCHEDULED_TAB_ID, useTabStore } from '@/stores/tabStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTaskStore } from '../../stores/taskStore'
import type { TaskRun } from '../../types/task'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  useChatStore.setState(useChatStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useTaskStore.setState(useTaskStore.getInitialState(), true)
})

const summary: TaskRun = {
  id: 'run-1', taskId: 'task-1', taskName: 'Check', startedAt: '2026-05-08T12:05:37Z',
  status: 'completed', prompt: 'Check', hasOutput: true,
}

describe('history reads', () => {
  it('shows the review range, quiet skips and unconfirmed deliveries in the task history', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const range = { branch: 'trunk', base: 'a'.repeat(40), head: 'b'.repeat(40), count: 100 }
    const read = vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({
      runs: [
        { ...summary, hasOutput: false, review: { outcome: 'skipped' } },
        { ...summary, id: 'run-2', status: 'timeout', review: { outcome: 'uncertain', range }, sessionId: 'target' },
      ],
    })
    render(<TaskRunsPanel taskId="task-1" review onClose={vi.fn()} />)
    expect(await screen.findByText('Skipped · No new commits')).toBeVisible()
    expect(read).toHaveBeenCalledWith('task-1', expect.objectContaining({ summaryOnly: false }))
    expect(screen.getByText('Needs attention')).toBeVisible()
    expect(screen.getByText(/trunk · a{12}\.\.b{12} · 100/)).toBeVisible()
    expect(screen.queryByText('Completed')).toBeNull()
  })

  it('refreshes a recurring review row once when polling discovers that delivery became uncertain', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const fetchTasks = vi.fn(async () => {})
    useTaskStore.setState({ fetchTasks, tasks: [{
      id: summary.taskId, createdAt: 1, name: 'Review', cron: '0 9 * * *', prompt: 'Inspect', recurring: true,
      execution: { kind: 'new-session' }, review: { branch: 'main' },
    }] })
    const read = vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce({ runs: [{ ...summary, status: 'running', review: { outcome: 'running' } }] })
      .mockResolvedValue({ runs: [{ ...summary, status: 'failed', review: { outcome: 'uncertain' } }] })
    const view = render(<TaskRunsPanel taskId={summary.taskId} review refreshKey={0} onClose={vi.fn()} />)
    await waitFor(() => expect(read).toHaveBeenCalledOnce())
    expect(fetchTasks).not.toHaveBeenCalled()
    await act(async () => { view.rerender(<TaskRunsPanel taskId={summary.taskId} review refreshKey={1} onClose={vi.fn()} />) })
    expect(await screen.findByText('Needs attention')).toBeVisible()
    await act(async () => { view.rerender(<TaskRunsPanel taskId={summary.taskId} review refreshKey={2} onClose={vi.fn()} />) })
    expect(fetchTasks).toHaveBeenCalledOnce()
  })

  it.each(['unknown', 'deferred', 'constructor'])('shows an unfamiliar run status (%s) without reporting failure', async status => {
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({
      runs: [{ ...summary, status: status as TaskRun['status'], output: 'Stored result' }],
    })

    render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    await screen.findByRole('button', { name: 'Summary' })
    expect(screen.getByText('Unknown')).toBeVisible()
    expect(screen.queryByText('Failed')).toBeNull()
    expect(screen.queryByText(/tasks\.runStatus\./)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Summary' }))
    expect(await screen.findByText('Stored result')).toBeVisible()
  })

  it('offers a read-only retry and shows empty only after a successful first read', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const runTask = vi.spyOn(tasksApi, 'runTask')
    const read = vi.spyOn(tasksApi, 'getTaskRuns')
      .mockRejectedValueOnce(new Error('private failure detail'))
      .mockResolvedValueOnce({ runs: [] })
    await act(async () => { render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />) })
    expect(screen.queryByText('No execution logs yet')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load execution logs.')
    expect(screen.getByRole('alert')).not.toHaveTextContent('private failure detail')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No execution logs yet')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(read).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenLastCalledWith('task-1', expect.objectContaining({ limit: 100, summaryOnly: true }))
    expect(runTask).not.toHaveBeenCalled()
  })

  it('keeps the expanded detail through refresh failure and retry', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const read = vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [summary] })
    const detail = vi.spyOn(tasksApi, 'getRunDetail').mockResolvedValue({ run: { ...summary, output: 'Kept detail' } })
    const view = render(<TaskRunsPanel taskId="task-1" refreshKey={0} onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    const output = await screen.findByText('Kept detail')
    read.mockRejectedValueOnce(new Error('offline'))
    await act(async () => { view.rerender(<TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} />) })
    expect(screen.getByRole('alert')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('Refresh failed. Showing the last loaded logs.')
    expect(output).toBeVisible()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
    expect(output).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(read).toHaveBeenCalledTimes(3)
    expect(detail).toHaveBeenCalledOnce()
  })

  it('allows one slow read across StrictMode and poll ticks, then recovers after a failed poll', async () => {
    vi.useFakeTimers()
    useSettingsStore.setState({ locale: 'en' })
    let finish!: (runs: TaskRun[]) => void
    const fetchTaskRuns = vi.fn()
      .mockReturnValueOnce(new Promise<TaskRun[]>(resolve => { finish = resolve }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue([])
    useTaskStore.setState({ fetchTaskRuns })
    await act(async () => {
      render(<StrictMode><TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} /></StrictMode>)
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(2100) })
    expect(fetchTaskRuns).toHaveBeenCalledOnce()
    await act(async () => { finish([]) })
    expect(screen.getByText('No execution logs yet')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.getByRole('alert')).toBeVisible()
    expect(screen.queryByText('No execution logs yet')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('No execution logs yet')).toBeVisible()
  })

  it('does not start the manual-run polling window when no refresh key was supplied', async () => {
    vi.useFakeTimers()
    const read = vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [] })
    await act(async () => { render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />) })
    await act(async () => { await vi.advanceTimersByTimeAsync(3100) })
    expect(read).toHaveBeenCalledOnce()
  })

  it.each(['task', 'connection'])('clears loaded data and ignores pending reads on a %s switch', async change => {
    useSettingsStore.setState({ locale: 'en' })
    const nextId = change === 'task' ? 'task-2' : 'task-1'
    let finish!: (value: { runs: TaskRun[] }) => void
    let signal: AbortSignal | undefined
    const read = vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce({ runs: [{ ...summary, output: 'Previous task' }] })
      .mockImplementationOnce((_id, options) => {
        signal = options?.signal
        return new Promise(resolve => { finish = resolve })
      })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ runs: [{ ...summary, taskId: nextId, hasOutput: false }] })
    const view = render(<TaskRunsPanel taskId="task-1" refreshKey={0} onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    expect(screen.getByText('Previous task')).toBeVisible()
    await act(async () => { view.rerender(<TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} />) })
    await act(async () => {
      if (change === 'connection') endConnection()
      else view.rerender(<TaskRunsPanel taskId={nextId} refreshKey={0} onClose={vi.fn()} />)
    })
    await act(async () => { finish({ runs: [summary] }) })
    expect(view.container.querySelector('time')).toBeNull()
    expect(screen.queryByText('Previous task')).toBeNull()
    expect(signal?.aborted).toBe(true)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
    expect(read).toHaveBeenLastCalledWith(nextId, expect.objectContaining({ summaryOnly: true }))
    expect(screen.queryByRole('button', { name: 'Summary' })).toBeNull()
    expect(screen.getByText('Completed')).toBeVisible()
  })
})

describe('history pagination', () => {
  const head = { runs: [summary], nextCursor: 'older', revisionToken: 'v1' }
  const older = { ...summary, id: 'run-2', status: 'failed' as const }
  const loadMore = () => screen.getByRole('button', { name: /Load more/i })

  it('reads the 101st legacy summary only on demand, deduplicates ties by id and lazily opens detail', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const first = Array.from({ length: 100 }, (_, i) => ({ ...summary, id: String(i), hasOutput: false }))
    const read = vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce({ runs: first, nextCursor: 'next /+?=' })
      .mockResolvedValueOnce({ runs: [first[99]!, older, older] })
    const detail = vi.spyOn(tasksApi, 'getRunDetail').mockResolvedValue({ run: { ...older, output: 'Tail detail' } })
    const view = render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    await waitFor(() => expect(view.container.querySelectorAll('time')).toHaveLength(100))
    expect(read).toHaveBeenCalledOnce()
    await act(async () => { fireEvent.click(loadMore()) })
    expect(read).toHaveBeenLastCalledWith('task-1', expect.objectContaining({
      limit: 100, summaryOnly: true, cursor: 'next /+?=', signal: expect.any(AbortSignal),
    }))
    expect(view.container.querySelectorAll('time')).toHaveLength(101)
    expect(screen.queryByRole('button', { name: /Load more/i })).toBeNull()
    expect(detail).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Summary' }))
    expect(await screen.findByText('Tail detail')).toBeVisible()
    expect(detail).toHaveBeenCalledWith(older.id, expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('retries a failed page at the same cursor without running the task or losing the expanded summary', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const run = vi.spyOn(tasksApi, 'runTask')
    const read = vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce({ ...head, runs: [{ ...summary, output: 'Retained output' }] })
      .mockRejectedValueOnce(new Error('private failure'))
      .mockResolvedValueOnce({ runs: [older], revisionToken: 'v1' })
    render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    await act(async () => { fireEvent.click(loadMore()) })
    expect(screen.getByRole('alert')).not.toHaveTextContent('private failure')
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveAccessibleDescription('Could not load older logs.')
    expect(screen.getByText('Retained output')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Failed')).toBeVisible()
    expect(screen.getByText('Retained output')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(read.mock.calls.map(([, options]) => options?.cursor)).toEqual([undefined, 'older', 'older'])
    expect(run).not.toHaveBeenCalled()
  })

  it('keeps a pending page single-flight and preserves its tail through unchanged head polls only', async () => {
    vi.useFakeTimers()
    useSettingsStore.setState({ locale: 'en' })
    let finish!: (value: { runs: TaskRun[], revisionToken: string }) => void
    const read = vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce(head)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(head)
      .mockResolvedValueOnce({ ...head, nextCursor: 'replacement', revisionToken: 'v2' })
    await act(async () => { render(<TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} />) })
    const button = loadMore()
    await act(async () => {
      fireEvent.click(button)
      fireEvent.click(button)
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(button).toBeDisabled()
    expect(read).toHaveBeenCalledTimes(2)
    await act(async () => { finish({ runs: [older], revisionToken: 'v1' }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.getByText('Failed')).toBeVisible()
    expect(screen.queryByRole('button', { name: /Load more/i })).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.queryByText('Failed')).toBeNull()
    expect(loadMore()).toBeEnabled()
    expect(read.mock.calls.map(([, options]) => options?.cursor)).toEqual([undefined, 'older', undefined, undefined])
  })

  it('drops the selected tail when a head refresh invalidates its version', async () => {
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce(head)
      .mockResolvedValueOnce({ runs: [older], revisionToken: 'v1' })
      .mockResolvedValueOnce({ ...head, nextCursor: 'new', revisionToken: 'v2' })
      .mockResolvedValueOnce({ runs: [older], revisionToken: 'v2' })
    const detail = vi.spyOn(tasksApi, 'getRunDetail').mockImplementation((_id, options) => new Promise((_, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
    }))
    const view = render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    await screen.findByText('Completed')
    await act(async () => { fireEvent.click(loadMore()) })
    fireEvent.click(screen.getAllByRole('button', { name: 'Summary' })[1]!)
    await act(async () => { view.rerender(<TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} />) })
    expect(detail.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await act(async () => { fireEvent.click(loadMore()) })
    expect(screen.queryByRole('button', { name: 'Hide' })).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('replaces all pages on reset, cancels detail and starts over at the returned cursor', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const read = vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce({ ...head, runs: [{ ...summary, output: 'Old cached output' }] })
      .mockResolvedValueOnce({ runs: [older], nextCursor: 'expired', revisionToken: 'v1' })
      .mockResolvedValueOnce({ runs: [summary, { ...older, status: 'timeout' }], reset: true, nextCursor: 'fresh', revisionToken: 'v2' })
      .mockResolvedValueOnce({ runs: [{ ...older, id: 'run-3' }], revisionToken: 'v2' })
    let finish!: (value: { run: TaskRun }) => void
    const detail = vi.spyOn(tasksApi, 'getRunDetail')
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ run: { ...summary, output: 'New detail' } })
    const view = render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    expect(screen.getByText('Old cached output')).toBeVisible()
    await act(async () => { fireEvent.click(loadMore()) })
    fireEvent.click(screen.getByRole('button', { name: 'Summary' }))
    await act(async () => { fireEvent.click(loadMore()) })
    expect(detail.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await act(async () => { finish({ run: { ...older, output: 'Late detail' } }) })
    expect(view.container.querySelectorAll('time')).toHaveLength(2)
    expect(screen.queryByText('Failed')).toBeNull()
    expect(screen.queryByText('Late detail')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Hide' })).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'Summary' })[0]!)
    expect(await screen.findByText('New detail')).toBeVisible()
    await act(async () => { fireEvent.click(loadMore()) })
    expect(view.container.querySelectorAll('time')).toHaveLength(3)
    expect(read.mock.calls.map(([, options]) => options?.cursor)).toEqual([undefined, 'older', 'expired', 'fresh'])
  })

  it.each(['task', 'refresh'])('discards a late older page after a %s change', async change => {
    useSettingsStore.setState({ locale: 'en' })
    let finish!: (value: { runs: TaskRun[] }) => void
    const read = vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce(head)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValue({ runs: [] })
    const view = render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    await screen.findByText('Completed')
    await act(async () => { fireEvent.click(loadMore()) })
    view.rerender(<TaskRunsPanel taskId={change === 'task' ? 'task-2' : 'task-1'} refreshKey={1} onClose={vi.fn()} />)
    expect(await screen.findByText('No execution logs yet')).toBeVisible()
    expect(read.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    await act(async () => { finish({ runs: [older] }) })
    expect(view.container.querySelector('time')).toBeNull()
    expect(screen.queryByRole('button', { name: /Load more/i })).toBeNull()
  })
})

describe('history response ownership', () => {
  it.each(['task', 'run'])('rejects a mismatched detail %s and retries only the requested row', async mismatch => {
    useSettingsStore.setState({ locale: 'en' })
    const sibling = { ...summary, id: 'other-run', hasOutput: false }
    const wrong = mismatch === 'task' ? { ...summary, taskId: 'other-task' } : sibling
    const list = vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [summary, sibling] })
    const detail = vi.spyOn(tasksApi, 'getRunDetail')
      .mockResolvedValueOnce({ run: { ...wrong, status: 'failed', error: 'Foreign error', sessionId: 'other-session' } })
      .mockResolvedValueOnce({ run: { ...summary, output: 'Requested detail' } })
    render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    const button = await screen.findByRole('button', { name: 'Summary' })
    await act(async () => { fireEvent.click(button) })
    expect(screen.getAllByText('Completed')).toHaveLength(2)
    expect(screen.queryByText('Foreign error')).toBeNull()
    expect(screen.queryByText('View conversation')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Requested detail')).toBeVisible()
    expect(detail.mock.calls.map(([id]) => id)).toEqual([summary.id, summary.id])
    expect(list).toHaveBeenCalledOnce()
  })

  it.each(['refresh', 'append'])('keeps the last valid page if %s includes another task', async mode => {
    useSettingsStore.setState({ locale: 'en' })
    const current = { ...summary, output: 'Current detail' }
    const foreign = { ...summary, taskId: 'other-task', error: 'Foreign error' }
    const list = vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce({ runs: [current], nextCursor: 'good' })
      .mockResolvedValueOnce({ runs: [{ ...summary, id: 'partial' }, foreign], reset: true, nextCursor: 'wrong' })
      .mockResolvedValueOnce({ runs: [current] })
    const view = render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    await act(async () => {
      if (mode === 'refresh') view.rerender(<TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} />)
      else fireEvent.click(screen.getByRole('button', { name: /Load more/i }))
    })
    expect(screen.getByText('Current detail')).toBeVisible()
    expect(screen.queryByText('Foreign error')).toBeNull()
    expect(view.container.querySelectorAll('time')).toHaveLength(1)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(list.mock.calls[2]?.[1]?.cursor).toBe(mode === 'refresh' ? undefined : 'good')
  })

  it.each(['summary', 'inline error', 'inline error during loading'])('keeps a newer detail when an older %s arrives with the same id', async kind => {
    useSettingsStore.setState({ locale: 'en' })
    let finish!: (value: { runs: TaskRun[] }) => void
    vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce({ runs: [summary] })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    let finishDetail!: (value: { run: TaskRun }) => void
    const detail = vi.spyOn(tasksApi, 'getRunDetail').mockImplementationOnce(() => new Promise(resolve => { finishDetail = resolve }))
    const complete = () => finishDetail({ run: { ...summary, durationMs: 19000, sessionId: 'current', output: 'Current detail' } })
    const view = render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    await screen.findByText('Completed')
    await act(async () => { view.rerender(<TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} />) })
    fireEvent.click(screen.getByRole('button', { name: 'Summary' }))
    if (kind !== 'inline error during loading') await act(async () => { complete() })
    const old: TaskRun = kind === 'summary'
      ? { ...summary, status: 'running', hasOutput: false }
      : { ...summary, status: 'failed', error: 'Old error' }
    await act(async () => { finish({ runs: [old, { ...summary, id: 'other', status: 'timeout' }] }) })
    if (kind === 'inline error during loading') {
      expect(detail.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
      await act(async () => { complete() })
    }
    expect(screen.getByText('Timeout')).toBeVisible()
    expect(screen.getByText('Current detail')).toBeVisible()
    expect(screen.getByText('Completed')).toBeVisible()
    expect(screen.getByText('19s')).toBeVisible()
    expect(screen.getByText('View conversation')).toBeVisible()
    expect(screen.queryByText('Old error')).toBeNull()
  })

  it('only fills the requested body when a newer summary arrives before detail', async () => {
    useSettingsStore.setState({ locale: 'en' })
    let finish!: (value: { run: TaskRun }) => void
    vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce({ runs: [summary] })
      .mockResolvedValueOnce({ runs: [{ ...summary, durationMs: 23000, sessionId: 'current', hasError: false }] })
    vi.spyOn(tasksApi, 'getRunDetail').mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const view = render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    await act(async () => { view.rerender(<TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} />) })
    await act(async () => { finish({ run: { ...summary, durationMs: 1000, output: 'Requested body', error: 'Old error' } }) })
    expect(screen.getByText('23s')).toBeVisible()
    expect(screen.getByText('View conversation')).toBeVisible()
    expect(screen.getByText('Requested body')).toBeVisible()
    expect(screen.queryByText('Old error')).toBeNull()
  })

  it('replaces the old inline error when a fresh list includes the current output', async () => {
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce({ runs: [{ ...summary, status: 'failed', error: 'Old error' }] })
      .mockResolvedValueOnce({ runs: [{ ...summary, output: 'Updated output' }] })
    const view = render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    await act(async () => { view.rerender(<TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} />) })
    expect(screen.queryByText('Old error')).toBeNull()
    expect(screen.getByText('Updated output')).toBeVisible()
  })

  it('ignores a late transport failure after a newer list supplied the selected output', async () => {
    useSettingsStore.setState({ locale: 'en' })
    let fail!: (reason: Error) => void
    vi.spyOn(tasksApi, 'getTaskRuns')
      .mockResolvedValueOnce({ runs: [summary] })
      .mockResolvedValueOnce({ runs: [{ ...summary, output: 'Confirmed result' }] })
    vi.spyOn(tasksApi, 'getRunDetail').mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    const view = render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    await act(async () => { view.rerender(<TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} />) })
    await act(async () => { fail(new Error('Synthetic transport error')) })
    expect(screen.getByText('Confirmed result')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })
})

describe('TaskRunsPanel', () => {
  const task = {
    id: '18ac92fd', name: 'Daily summary', cron: '0 9 * * *', prompt: 'Summarize',
    enabled: true, recurring: true, createdAt: 1,
  }
  const sessionId = 'af489fd0-735a-4022-a9ff-4f949bdba665'
  const runRecord = {
    id: '2fc38a09b46b480f8f51a856', taskId: task.id, taskName: task.name,
    startedAt: '2026-05-08T12:05:37.000Z', prompt: task.prompt,
  }

  function openLogs(row = task) {
    const connectToSession = vi.fn()
    const runTask = vi.fn()
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({ tasks: [row], runTask })
    useChatStore.setState({ connectToSession })
    useTabStore.setState({
      saveTabs: vi.fn(),
      tabs: [{ sessionId: SCHEDULED_TAB_ID, type: 'scheduled', title: 'Scheduled', status: 'idle' }],
      activeTabId: SCHEDULED_TAB_ID,
    })
    render(<TaskList tasks={[row]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }))
    return { connectToSession, runTask }
  }

  it('links the phone log and summary controls to their content and returns focus on close', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    useTaskStore.setState({
      fetchTaskRuns: async () => [{ ...runRecord, status: 'completed', output: 'Review output' }],
    })
    openLogs()
    const trigger = screen.getByRole('button', { name: 'Logs' })
    const logs = screen.getByRole('region', { name: 'Execution logs' })
    expect(trigger).toHaveAttribute('aria-controls', logs.id)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const summary = await screen.findByRole('button', { name: 'Summary' })
    fireEvent.click(summary)
    const output = document.getElementById(summary.getAttribute('aria-controls')!)
    expect(output).toHaveTextContent('Review output')
    const close = screen.getByRole('button', { name: 'Close' })
    expect(close).toHaveClass('h-11', 'w-11')
    fireEvent.click(close)
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(logs).not.toBeInTheDocument()
  })

  it.each(['running', 'completed', 'failed', 'timeout'] as const)(
    'opens the recorded %s session from Logs without loading output or rerunning the task', async status => {
      const fetchTaskRunDetail = vi.fn()
      useTaskStore.setState({
        fetchTaskRuns: async () => [{ ...runRecord, sessionId, status, hasOutput: true }],
        fetchTaskRunDetail,
      })
      const { connectToSession, runTask } = openLogs()
      const view = await screen.findByRole('button', { name: 'View conversation' })
      fireEvent.click(view)
      expect(useTabStore.getState().activeTabId).toBe(sessionId)
      expect(useTabStore.getState().tabs).toHaveLength(2)
      expect(useTabStore.getState().tabs[1]).toMatchObject({ type: 'session', sessionId, title: task.name })
      expect(connectToSession).toHaveBeenCalledExactlyOnceWith(sessionId)
      expect(fetchTaskRunDetail).not.toHaveBeenCalled()
      expect(runTask).not.toHaveBeenCalled()
    },
  )

  it('opens a running session as soon as polling resolves its ID and reuses its tab', async () => {
    vi.useFakeTimers()
    const pending = { ...runRecord, status: 'running' as const }
    useTaskStore.setState({
      fetchTaskRuns: vi.fn().mockResolvedValueOnce([pending]).mockResolvedValue([{ ...pending, sessionId }]),
    })
    const { connectToSession, runTask } = openLogs()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText('Running')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'View conversation' })).toBeNull()
    useTabStore.setState(state => ({
      tabs: [...state.tabs, { type: 'session', sessionId, title: 'Existing conversation', status: 'running' }],
    }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(connectToSession).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'View conversation' }))
    expect(useTabStore.getState().activeTabId).toBe(sessionId)
    expect(useTabStore.getState().tabs).toHaveLength(2)
    expect(useTabStore.getState().tabs[1]).toMatchObject({ title: 'Existing conversation', status: 'running' })
    expect(connectToSession).toHaveBeenCalledExactlyOnceWith(sessionId)
    expect(runTask).not.toHaveBeenCalled()
  })

  it.each(['9bcd0330f82e', runRecord.id])('loads a sessionless phone summary by its original run ID %s', async id => {
    vi.stubEnv('MODE', 'phone-workspace')
    const phone = new phoneWorkspace.PhoneWorkspace({ postMessage: vi.fn() })
    phone.connected = true
    vi.spyOn(phoneWorkspace, 'getPhoneTransport').mockReturnValue(phone)
    const summary = { id, taskId: task.id, status: 'completed', startedAt: runRecord.startedAt }
    const request = vi.spyOn(phone, 'request')
      .mockResolvedValueOnce(Response.json({ runs: [summary] }))
      .mockResolvedValueOnce(Response.json({ run: { ...summary, output: 'Stored result', sessionId } }))
    const { connectToSession, runTask } = openLogs()
    await screen.findByText('Completed')
    expect(screen.queryByRole('button', { name: 'View conversation' })).toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
    const show = screen.getByRole('button', { name: 'Summary' })
    expect(show).toHaveClass('min-h-11')
    fireEvent.click(show)
    expect(await screen.findByText('Stored result')).toBeVisible()
    expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
      ['GET', `/api/scheduled-tasks/${task.id}/runs?limit=100&summaryOnly=true`],
      ['GET', `/api/scheduled-tasks/runs/${id}`],
    ])
    for (const [method, path] of request.mock.calls) {
      const route = path.split('?')[0]!
      expect(isPhoneWorkspaceRoute(method, route, true)).toBe(true)
      expect(isPhoneWorkspaceRoute(method, route, false)).toBe(true)
    }
    expect(connectToSession).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'View conversation' }))
    expect(connectToSession).toHaveBeenCalledExactlyOnceWith(sessionId)
    expect(useTabStore.getState().tabs[1]).toMatchObject({ sessionId, title: task.name })
    expect(runTask).not.toHaveBeenCalled()
  })

  it('reconciles a phone one-shot while keeping its recorded session available without a rerun', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    const phone = new phoneWorkspace.PhoneWorkspace({ postMessage: vi.fn() })
    phone.connected = true
    vi.spyOn(phoneWorkspace, 'getPhoneTransport').mockReturnValue(phone)
    const once = { ...task, recurring: false }
    const finished = { ...once, enabled: false, lastFiredAt: runRecord.startedAt }
    const request = vi.spyOn(phone, 'request')
      .mockResolvedValueOnce(Response.json({ runs: [{ ...runRecord, sessionId, status: 'completed' }] }))
      .mockResolvedValueOnce(Response.json({ tasks: [finished] }))
    const { connectToSession, runTask } = openLogs(once)
    await waitFor(() => expect(useTaskStore.getState().tasks).toEqual([finished]))
    expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
      ['GET', '/api/scheduled-tasks/' + task.id + '/runs?limit=100&summaryOnly=true'],
      ['GET', '/api/scheduled-tasks'],
    ])
    fireEvent.click(screen.getByRole('button', { name: 'View conversation' }))
    expect(connectToSession).toHaveBeenCalledExactlyOnceWith(sessionId)
    expect(runTask).not.toHaveBeenCalled()
  })

  it.each([{ taskId: 'd37ec09f' }, { id: '9bcd0330f82e' }])(
    'rejects a detail from a different task or run before exposing its conversation (%j)', async mismatch => {
      const summary = { ...runRecord, status: 'completed' as const, hasOutput: true }
      useTaskStore.setState({
        fetchTaskRuns: async () => [summary],
        fetchTaskRunDetail: async () => ({ ...summary, ...mismatch, sessionId, output: 'Other result' }),
      })
      openLogs()
      fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
      expect(await screen.findByRole('button', { name: 'Retry' })).toBeEnabled()
      expect(screen.queryByText('Other result')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'View conversation' })).toBeNull()
    },
  )

  it('keeps a resolved session when a later summary omits it and clears the previous output', async () => {
    const initial = { ...runRecord, status: 'completed' as const, hasOutput: true }
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({
      fetchTaskRuns: vi.fn().mockResolvedValueOnce([initial]).mockResolvedValue([{ ...initial, hasOutput: false }]),
      fetchTaskRunDetail: async () => ({ ...initial, sessionId, output: 'Previous output' }),
    })
    const view = render(<TaskRunsPanel taskId={task.id} onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    expect(await screen.findByText('Previous output')).toBeVisible()
    await act(async () => { view.rerender(<TaskRunsPanel taskId={task.id} refreshKey={1} onClose={vi.fn()} />) })
    expect(screen.getByRole('button', { name: 'View conversation' })).toBeEnabled()
    expect(screen.queryByText('Previous output')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }))
    expect(screen.queryByRole('button', { name: 'Summary' })).toBeNull()
  })

  it('keeps the session and terminal status from a newer poll when a pending detail arrives', async () => {
    const pending = { ...runRecord, status: 'running' as const, hasOutput: true }
    let resolveDetail!: (value: TaskRun) => void
    const detail = new Promise<TaskRun>(resolve => { resolveDetail = resolve })
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({
      fetchTaskRuns: vi.fn().mockResolvedValueOnce([pending]).mockResolvedValue([{ ...pending, sessionId, status: 'completed' }]),
      fetchTaskRunDetail: () => detail,
    })
    const view = render(<TaskRunsPanel taskId={task.id} refreshKey={0} onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    view.rerender(<TaskRunsPanel taskId={task.id} refreshKey={1} onClose={vi.fn()} />)
    await screen.findByText('Completed')
    await act(async () => {
      resolveDetail({ ...pending, output: 'Stored result' })
      await detail
    })
    expect(screen.getByText('Completed')).toBeVisible()
    expect(screen.getByRole('button', { name: 'View conversation' })).toBeEnabled()
    expect(screen.getByText('Stored result')).toBeVisible()
  })

  it('renders scheduled task summaries as markdown', async () => {
    const run: TaskRun = {
      id: 'run-1',
      taskId: 'task-1',
      taskName: 'Daily summary',
      startedAt: '2026-05-08T12:05:37.000Z',
      status: 'completed',
      prompt: 'Summarize recent commits',
      output: '最近7天有3个commit，主要改动：\n\n**1. 2865d50 - UI无障碍改进**\n- 添加 theme-color meta 标签\n- 修复 select 标签问题',
      durationMs: 12000,
      sessionId: 'session-1',
    }
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({
      fetchTaskRuns: vi.fn(async () => [run]),
    } as Partial<ReturnType<typeof useTaskStore.getState>>)

    const { container } = render(
      <TaskRunsPanel taskId="task-1" onClose={vi.fn()} />,
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Summary' })).toBeInTheDocument())
    expect(container.querySelector('time')).toHaveAttribute('datetime', run.startedAt)
    expect(container.querySelector('time')).toHaveTextContent(new Date(run.startedAt).toLocaleString())
    fireEvent.click(screen.getByRole('button', { name: 'Summary' }))

    expect(screen.getByText('1. 2865d50 - UI无障碍改进')).toBeInTheDocument()
    expect(container.querySelector('strong')).toHaveTextContent('1. 2865d50 - UI无障碍改进')
    expect(screen.getByText('添加 theme-color meta 标签')).toBeInTheDocument()
    expect(container.querySelector('li')).toHaveTextContent('添加 theme-color meta 标签')
    expect(container.textContent).not.toContain('**1. 2865d50')
  })

  it('keeps large output out of the list response and loads detail only when expanded', async () => {
    const summary: TaskRun = {
      id: 'run-summary',
      taskId: 'task-1',
      taskName: 'Daily summary',
      startedAt: '2026-05-08T12:05:37.000Z',
      status: 'completed',
      prompt: 'Summarize',
      hasOutput: true,
      outputPreview: 'preview only',
    }
    let resolveDetail: (run: TaskRun) => void = () => {}
    const detail = new Promise<TaskRun>((resolve) => { resolveDetail = resolve })
    const fetchDetail = vi.fn(() => detail)
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({
      fetchTaskRuns: vi.fn(async () => [summary]),
      fetchTaskRunDetail: fetchDetail,
    } as Partial<ReturnType<typeof useTaskStore.getState>>)

    render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)

    const summaryButton = await screen.findByRole('button', { name: 'Summary' })
    expect(screen.queryByText('full detail loaded lazily')).not.toBeInTheDocument()
    expect(fetchDetail).not.toHaveBeenCalled()
    fireEvent.click(summaryButton)
    await waitFor(() => expect(fetchDetail).toHaveBeenCalledWith(
      'run-summary',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ))
    expect(screen.getByText('Loading...')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Loading...')
    expect(screen.queryByText('No output')).not.toBeInTheDocument()
    resolveDetail({
      ...summary,
      output: '**full detail loaded lazily**',
    })
    expect(await screen.findByText('full detail loaded lazily')).toBeInTheDocument()
  })

  it('aborts an in-flight detail request on collapse', async () => {
    const summary: TaskRun = {
      id: 'run-abort',
      taskId: 'task-1',
      taskName: 'Task',
      startedAt: '2026-05-08T12:05:37.000Z',
      status: 'completed',
      prompt: 'prompt',
      hasOutput: true,
    }
    let detailSignal: AbortSignal | undefined
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({
      fetchTaskRuns: vi.fn(async () => [summary]),
      fetchTaskRunDetail: vi.fn((_runId: string, options?: { signal?: AbortSignal }) => {
        detailSignal = options?.signal
        return new Promise<TaskRun>(() => {})
      }),
    } as Partial<ReturnType<typeof useTaskStore.getState>>)

    render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    await waitFor(() => expect(detailSignal).toBeDefined())
    expect(detailSignal?.aborted).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }))
    expect(detailSignal?.aborted).toBe(true)
  })

  it('shows a detail failure and retries without requiring collapse', async () => {
    const summary: TaskRun = {
      id: 'run-retry',
      taskId: 'task-1',
      taskName: 'Task',
      startedAt: '2026-05-08T12:05:37.000Z',
      status: 'completed',
      prompt: 'prompt',
      hasOutput: true,
    }
    const fetchDetail = vi.fn()
      .mockRejectedValueOnce(new Error('detail unavailable'))
      .mockResolvedValueOnce({ ...summary, output: 'detail after retry' })
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({
      fetchTaskRuns: vi.fn(async () => [summary]),
      fetchTaskRunDetail: fetchDetail,
    } as Partial<ReturnType<typeof useTaskStore.getState>>)

    render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    expect(await screen.findByText('Error')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('detail after retry')).toBeInTheDocument()
    expect(fetchDetail).toHaveBeenCalledTimes(2)
  })

  it('ignores a stale list response after the selected task changes', async () => {
    let resolveOld: (runs: TaskRun[]) => void = () => {}
    const oldRequest = new Promise<TaskRun[]>((resolve) => { resolveOld = resolve })
    const fetchRuns = vi.fn((taskId: string) => taskId === 'old-task'
      ? oldRequest
      : Promise.resolve([{
        id: 'new-run',
        taskId: 'new-task',
        taskName: 'New',
        startedAt: '2026-05-08T12:05:37.000Z',
        status: 'failed' as const,
        prompt: 'new',
      }]))
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({ fetchTaskRuns: fetchRuns } as Partial<ReturnType<typeof useTaskStore.getState>>)

    const view = render(<TaskRunsPanel taskId="old-task" onClose={vi.fn()} />)
    view.rerender(<TaskRunsPanel taskId="new-task" onClose={vi.fn()} />)
    await screen.findByText('Failed')
    resolveOld([{
      id: 'old-run',
      taskId: 'old-task',
      taskName: 'Old',
      startedAt: '2025-05-08T12:05:37.000Z',
      status: 'completed',
      prompt: 'old',
    }])
    await Promise.resolve()

    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.queryByText('Completed')).not.toBeInTheDocument()
  })

  it('does not let a slow detail response overwrite a newer list generation', async () => {
    const summary: TaskRun = {
      id: 'same-run',
      taskId: 'task-1',
      taskName: 'Task',
      startedAt: '2026-05-08T12:05:37.000Z',
      status: 'completed',
      prompt: 'prompt',
      hasOutput: true,
    }
    let resolveDetail: (run: TaskRun) => void = () => {}
    const detailRequest = new Promise<TaskRun>((resolve) => { resolveDetail = resolve })
    let listCalls = 0
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({
      fetchTaskRuns: vi.fn(async () => {
        listCalls += 1
        return listCalls === 1 ? [summary] : [{ ...summary, output: 'newer list output' }]
      }),
      fetchTaskRunDetail: vi.fn(() => detailRequest),
    } as Partial<ReturnType<typeof useTaskStore.getState>>)

    const view = render(<TaskRunsPanel taskId="task-1" refreshKey={0} onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    view.rerender(<TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} />)
    expect(await screen.findByText('newer list output')).toBeInTheDocument()

    await act(async () => {
      resolveDetail({ ...summary, output: 'stale detail output' })
      await detailRequest
    })

    await waitFor(() => expect(screen.getByText('newer list output')).toBeInTheDocument())
    expect(screen.queryByText('stale detail output')).not.toBeInTheDocument()
  })

  it('keeps loaded detail visible across later summary-only polls', async () => {
    const summary: TaskRun = {
      id: 'run-cached-detail',
      taskId: 'task-1',
      taskName: 'Task',
      startedAt: '2026-05-08T12:05:37.000Z',
      status: 'completed',
      prompt: 'prompt',
      hasOutput: true,
    }
    const fetchRuns = vi.fn(async () => [summary])
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({
      fetchTaskRuns: fetchRuns,
      fetchTaskRunDetail: vi.fn(async () => ({
        ...summary,
        output: 'cached detail output',
      })),
    } as Partial<ReturnType<typeof useTaskStore.getState>>)

    const view = render(<TaskRunsPanel taskId="task-1" refreshKey={0} onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    expect(await screen.findByText('cached detail output')).toBeInTheDocument()

    view.rerender(<TaskRunsPanel taskId="task-1" refreshKey={1} onClose={vi.fn()} />)
    await waitFor(() => expect(fetchRuns).toHaveBeenCalledTimes(2))
    expect(screen.getByText('cached detail output')).toBeInTheDocument()
  })

  it('discards a slow detail response after collapse and retries on the next expansion', async () => {
    const summary: TaskRun = {
      id: 'run-collapse',
      taskId: 'task-1',
      taskName: 'Task',
      startedAt: '2026-05-08T12:05:37.000Z',
      status: 'completed',
      prompt: 'prompt',
      hasOutput: true,
    }
    let resolveFirst: (run: TaskRun) => void = () => {}
    const firstDetail = new Promise<TaskRun>((resolve) => { resolveFirst = resolve })
    const fetchDetail = vi.fn()
      .mockReturnValueOnce(firstDetail)
      .mockReturnValue(new Promise<TaskRun>(() => {}))
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({
      fetchTaskRuns: vi.fn(async () => [summary]),
      fetchTaskRunDetail: fetchDetail,
    } as Partial<ReturnType<typeof useTaskStore.getState>>)

    render(<TaskRunsPanel taskId="task-1" onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }))
    await act(async () => {
      resolveFirst({ ...summary, output: 'discarded detail' })
      await firstDetail
    })

    fireEvent.click(screen.getByRole('button', { name: 'Summary' }))
    expect(fetchDetail).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('discarded detail')).not.toBeInTheDocument()
  })

  it('resets selection and rejects old detail after the selected task changes', async () => {
    const summary = (taskId: string): TaskRun => ({
      id: 'shared-run-id',
      taskId,
      taskName: taskId,
      startedAt: '2026-05-08T12:05:37.000Z',
      status: 'completed',
      prompt: taskId,
      hasOutput: true,
    })
    let resolveOldDetail: (run: TaskRun) => void = () => {}
    const oldDetail = new Promise<TaskRun>((resolve) => { resolveOldDetail = resolve })
    const fetchDetail = vi.fn(() => oldDetail)
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({
      fetchTaskRuns: vi.fn(async (taskId: string) => [summary(taskId)]),
      fetchTaskRunDetail: fetchDetail,
    } as Partial<ReturnType<typeof useTaskStore.getState>>)

    const view = render(<TaskRunsPanel taskId="old-task" onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))
    view.rerender(<TaskRunsPanel taskId="new-task" onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Summary' })).toBeInTheDocument())
    await act(async () => {
      resolveOldDetail({ ...summary('old-task'), output: 'old task detail' })
      await oldDetail
    })

    expect(screen.queryByText('old task detail')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Hide' })).not.toBeInTheDocument()
  })

  it('keeps lazy detail functional through the StrictMode effect lifecycle', async () => {
    const summary: TaskRun = {
      id: 'strict-run',
      taskId: 'task-1',
      taskName: 'Task',
      startedAt: '2026-05-08T12:05:37.000Z',
      status: 'completed',
      prompt: 'prompt',
      hasOutput: true,
    }
    useSettingsStore.setState({ locale: 'en' })
    useTaskStore.setState({
      fetchTaskRuns: vi.fn(async () => [summary]),
      fetchTaskRunDetail: vi.fn(async () => ({ ...summary, output: 'strict detail' })),
    } as Partial<ReturnType<typeof useTaskStore.getState>>)

    render(
      <StrictMode>
        <TaskRunsPanel taskId="task-1" onClose={vi.fn()} />
      </StrictMode>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Summary' }))

    expect(await screen.findByText('strict detail')).toBeInTheDocument()
  })
})
