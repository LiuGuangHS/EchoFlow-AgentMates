import { Profiler } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { tasksApi } from '@/api/tasks'
import { t } from '@/i18n'
import { useTaskStore } from '@/stores/taskStore'
import { useUIStore } from '@/stores/uiStore'
import { ScheduledTasks } from './ScheduledTasks'

// Keep provider discovery out of the task dialog's open/close cycle.
vi.mock('@/components/controls/ModelSelector', () => ({ ModelSelector: () => null }))

const task = { id: 'review', name: 'Daily review', cron: '0 9 * * *', prompt: 'Review commits', createdAt: 1 }

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useTaskStore.setState(useTaskStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
})

it('ignores unrelated toasts but renders refreshed scheduled tasks', async () => {
  vi.spyOn(tasksApi, 'list')
    .mockResolvedValueOnce({ tasks: [task] })
    .mockResolvedValue({ tasks: [{ ...task, name: 'Updated review' }] })
  const onRender = vi.fn()
  render(<Profiler id="scheduled-tasks" onRender={onRender}><ScheduledTasks /></Profiler>)
  expect(await screen.findByRole('group', { name: task.name })).toBeVisible()

  onRender.mockClear()
  const { addToast, removeToast } = useUIStore.getState()
  act(() => addToast({ type: 'info', message: 'Unrelated', duration: 0 }))
  act(() => removeToast(useUIStore.getState().toasts[0]!.id))
  expect(onRender).not.toHaveBeenCalled()

  await act(() => useTaskStore.getState().fetchTasks())
  expect(onRender).toHaveBeenCalled()
  expect(screen.getByRole('group', { name: 'Updated review' })).toBeVisible()
})

it('opens, closes and switches away from the new task dialog', async () => {
  vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [task] })
  await act(async () => { render(<ScheduledTasks />) })
  const create = screen.getByRole('button', { name: t('tasks.newTask') })
  fireEvent.click(create)
  const dialog = screen.getByRole('dialog', { name: t('newTask.title') })
  fireEvent.click(within(dialog).getByRole('button', { name: t('common.cancel') }))
  expect(screen.queryByRole('dialog')).toBeNull()

  fireEvent.click(create)
  expect(screen.getByRole('dialog', { name: t('newTask.title') })).toBeVisible()
  act(() => useUIStore.getState().openModal('globalSearch'))
  expect(screen.queryByRole('dialog')).toBeNull()
})
