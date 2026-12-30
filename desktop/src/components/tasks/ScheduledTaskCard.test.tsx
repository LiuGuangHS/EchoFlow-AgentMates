import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { ScheduledTaskCard } from './ScheduledTaskCard'
import { useTaskStore } from '@/stores/taskStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useChatStore } from '@/stores/chatStore'
import { parseScheduledTaskResult, type ScheduledTaskResult } from '@/lib/scheduledTask'

const result: ScheduledTaskResult = { schemaVersion: 1, kind: 'scheduled_task', operation: 'created', taskId: 'task', task: { id: 'task', name: 'Check build', cron: '0 9 * * *', prompt: 'Check', enabled: true, createdAt: 1 } }
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useTaskStore.setState(useTaskStore.getInitialState(), true)
  useChatStore.setState(useChatStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
})

it.each(['running', 'completed'] as const)('opens the %s conversation from the phone run result card', status => {
  vi.stubEnv('MODE', 'phone-workspace')
  const sessionId = 'af489fd0-735a-4022-a9ff-4f949bdba665'
  const connectToSession = vi.fn()
  const runTask = vi.fn()
  useSettingsStore.setState({ locale: 'en' })
  useTaskStore.setState({ runTask })
  useChatStore.setState({ connectToSession })
  useTabStore.setState({ saveTabs: vi.fn() })
  const run = {
    id: '9bcd0330f82e', taskId: '18ac92fd', taskName: 'Check build',
    startedAt: '2026-05-08T12:05:37.000Z', status, prompt: 'Check', sessionId,
  }
  render(<ScheduledTaskCard result={{ schemaVersion: 1, kind: 'scheduled_task_runs', runs: [
    run, { ...run, id: '2fc38a09b46b480f8f51a856', sessionId: undefined, output: 'Offline report' },
  ] }} />)
  expect(screen.getByText('Offline report')).toBeInTheDocument()
  const open = screen.getByRole('button', { name: 'Open session Check build' })
  expect(open).toHaveClass('min-h-11')
  fireEvent.click(open)
  expect(useTabStore.getState().activeTabId).toBe(sessionId)
  expect(connectToSession).toHaveBeenCalledExactlyOnceWith(sessionId)
  expect(runTask).not.toHaveBeenCalled()
})

it('keeps legacy one-time schedules tied to the live ID, original receipt or tool projection', () => {
  useSettingsStore.setState({ locale: 'en' })
  const repeat = { ...result.task, recurring: true }
  useTaskStore.setState({ tasks: [{ ...repeat, id: 'same-name' }, result.task], loaded: true })
  const { rerender } = render(<ScheduledTaskCard result={{ ...result, task: repeat }} />)
  expect(screen.getByText('Once · 09:00')).toBeVisible()

  const { id, name, cron } = result.task
  const list = parseScheduledTaskResult('ScheduledTask', JSON.stringify({
    schemaVersion: 1, kind: 'scheduled_task_list',
    tasks: [
      { id, name, cron, revision: 1, promptPreview: 'Check' },
      { ...result.task, id: 'partial', createdAt: undefined },
      { ...result.task, id: 'legacy', enabled: false },
    ],
  }))
  rerender(<ScheduledTaskCard result={list!} />)
  expect(screen.getAllByText('Runs daily at 09:00')).toHaveLength(2)
  expect(screen.getByText('Once · 09:00 · Paused')).toBeVisible()

  act(() => useTaskStore.setState({ tasks: [repeat] }))
  rerender(<ScheduledTaskCard result={{ ...result, operation: 'deleted' }} />)
  expect(screen.getByText('Once · 09:00')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Open task' })).toBeDisabled()
})

it('keeps the projected one-shot in list and deletion receipts when the live task now repeats', () => {
  useSettingsStore.setState({ locale: 'en' })
  const schedule = { kind: 'cron' as const, expression: '0 9 * * 7', timeZone: 'UTC' }
  const summary = { id: result.taskId, cron: '0 18 * * *', schedule, cronRunsOnce: true as const }
  const old = { ...result.task, ...summary }
  const live = { ...old, cronRunsOnce: undefined, recurring: true }
  useTaskStore.setState({ tasks: [live], loaded: true })
  const list = parseScheduledTaskResult('ScheduledTask', JSON.stringify({
    schemaVersion: 1, kind: 'scheduled_task_list', tasks: [summary],
  }))
  const { rerender } = render(<ScheduledTaskCard result={list!} />)
  expect(screen.getByText('Once · Sun · 09:00 · UTC')).toBeVisible()
  rerender(<ScheduledTaskCard result={{ ...result, task: old }} />)
  expect(screen.getByText('Runs every Sun at 09:00 · UTC')).toBeVisible()
  rerender(<ScheduledTaskCard result={{ ...result, task: old, operation: 'deleted' }} />)
  expect(screen.getByText('Once · Sun · 09:00 · UTC')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Open task' })).toBeDisabled()
})

it('shows a broken live plan while keeping its editor available for repair', () => {
  useSettingsStore.setState({ locale: 'en' })
  const schedule = { kind: 'once' as const, runAt: '2031-02-29T09:00:00Z', timeZone: 'UTC' }
  const openTaskEditor = vi.fn()
  useTaskStore.setState({ tasks: [{ ...result.task, schedule }], loaded: true, openTaskEditor })
  render(<ScheduledTaskCard result={result} />)
  expect(screen.getByText('Invalid date')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Open task' }))
  expect(openTaskEditor).toHaveBeenCalledExactlyOnceWith(result.taskId)
})

it('opens the shared editor and follows live paused/deleted state without losing history', () => {
  useSettingsStore.setState({ locale: 'en' })
  const openTaskEditor = vi.fn()
  useTaskStore.setState({ tasks: [{ ...result.task, enabled: false }], loaded: true, openTaskEditor })
  const { rerender } = render(<ScheduledTaskCard result={result} />)
  expect(screen.getByText('Paused')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Open task' }))
  expect(openTaskEditor).toHaveBeenCalledWith('task')
  act(() => useTaskStore.setState({ tasks: [] }))
  rerender(<ScheduledTaskCard result={result} />)
  expect(screen.getByText('Check build')).toBeInTheDocument()
  expect(screen.getByText('Task deleted')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Open task' })).toBeDisabled()
})

it('keeps a deletion receipt attached to the deleted version, even if the ID has been reused', () => {
  useSettingsStore.setState({ locale: 'en' })
  useTaskStore.setState({ tasks: [{ ...result.task, name: 'New task', revision: 3 }], loaded: true })
  render(<ScheduledTaskCard result={{ ...result, operation: 'deleted' }} />)
  expect(screen.getByText('Check build')).toBeVisible()
  expect(screen.queryByText('New task')).toBeNull()
  expect(screen.getByText('Task deleted')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Open task' })).toBeDisabled()
})

it('does not treat an unavailable task list as deletion', () => {
  useSettingsStore.setState({ locale: 'en' })
  useTaskStore.setState({ loaded: true, error: 'offline' })
  render(<ScheduledTaskCard result={result} />)
  expect(screen.queryByText('Task deleted')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Open task' })).toBeEnabled()
})

it('keeps a fresh result readable while checking the current list', () => {
  useSettingsStore.setState({ locale: 'en' })
  useTaskStore.setState({ loaded: true, isLoading: true })
  render(<ScheduledTaskCard result={result} />)
  expect(screen.getByText('Check build')).toBeInTheDocument()
  expect(screen.queryByText('Task deleted')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Open task' })).toBeEnabled()
})

it('distinguishes finished and paused schedules in list results with missing flags', () => {
  useSettingsStore.setState({ locale: 'en' })
  render(<ScheduledTaskCard result={{
    kind: 'scheduled_task_list', schemaVersion: 1,
    tasks: [
      { ...result.task, enabled: false, scheduleState: 'completed' },
      { ...result.task, id: 'later', enabled: undefined, scheduleState: 'paused' },
      { ...result.task, id: 'legacy', enabled: undefined },
    ],
  }} />)
  expect(screen.getAllByText(/ · Completed$/)).toHaveLength(1)
  expect(screen.getAllByText(/ · Paused$/)).toHaveLength(1)
})

it.each([
  ['timeout', 'Timeout'],
  ['failed', 'Failed'],
  ['running', 'Running'],
  ['completed', 'Completed'],
  ['unknown', 'Unknown'],
  ['interrupted', 'Unknown'],
])('shows the %s run result independently of the current schedule', (status, label) => {
  useSettingsStore.setState({ locale: 'en' })
  useTaskStore.setState({ tasks: [{ ...result.task, enabled: false, scheduleState: 'paused' }], loaded: true })
  const snapshot = parseScheduledTaskResult('ScheduledTask', JSON.stringify({
    schemaVersion: 1, kind: 'scheduled_task_runs',
    runs: [{ id: 'run', taskId: 'task', status, startedAt: '2031-01-01T00:00:00Z' }],
  }))
  expect(snapshot).not.toBeNull()
  render(<ScheduledTaskCard result={snapshot!} />)
  expect(screen.getByText(label)).toBeVisible()
  expect(screen.queryByText('Paused')).toBeNull()
})

it('keeps an older result without a timestamp readable with its session and error preview', () => {
  useSettingsStore.setState({ locale: 'en' })
  const snapshot = parseScheduledTaskResult('ScheduledTask', {
    schemaVersion: 1, kind: 'scheduled_task_runs',
    runs: [{ id: 'run', taskId: 'task', status: 'timeout', sessionId: 'session', errorPreview: 'Deadline reached' }],
  })
  expect(snapshot).not.toBeNull()
  render(<ScheduledTaskCard result={snapshot!} />)
  expect(screen.getByText('task')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Open session session' })).toBeEnabled()
  fireEvent.click(screen.getByText('Run results', { selector: 'summary' }))
  expect(screen.getByText('Deadline reached')).toBeVisible()
})
