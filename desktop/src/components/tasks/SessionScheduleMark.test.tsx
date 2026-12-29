import { afterEach, expect, it } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { SessionScheduleMark } from './SessionScheduleMark'
import { useTaskStore } from '@/stores/taskStore'
import { useSettingsStore } from '@/stores/settingsStore'

afterEach(() => {
  cleanup()
  useTaskStore.setState(useTaskStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

const once = {
  id: 'once', name: 'Check', cron: '', prompt: 'Check', createdAt: 1,
  execution: { kind: 'session' as const, targetSessionId: 'session' },
  schedule: { kind: 'once' as const, runAt: '2099-01-01T02:00:00Z', timeZone: 'Asia/Shanghai' },
}

it('formats the earliest eligible run in its own time zone', () => {
  useSettingsStore.setState({ locale: 'en' })
  const nextRunAt = Date.parse(once.schedule.runAt)
  useTaskStore.setState({ tasks: [
    { ...once, id: 'later', nextRunAt: nextRunAt + 3600000, schedule: { ...once.schedule, timeZone: 'UTC' } },
    { ...once, id: 'paused', enabled: false, nextRunAt: nextRunAt - 5000 },
    { ...once, nextRunAt, scheduleState: 'active' },
  ] })
  render(<SessionScheduleMark sessionId="session" />)
  const mark = screen.getByRole('img', { name: /Scheduled tasks \(3\)/ })
  expect(mark).toHaveAccessibleName(/Next run: .*10:00.*Asia\/Shanghai/)
  expect(mark.getAttribute('title')).toBe(mark.getAttribute('aria-label'))
})

it('falls back to the original instant only on unclaimed legacy records', () => {
  useSettingsStore.setState({ locale: 'en' })
  useTaskStore.setState({ tasks: [once] })
  render(<SessionScheduleMark sessionId="session" />)
  expect(screen.getByRole('img')).toHaveAccessibleName(/10:00.*Asia\/Shanghai/)
  for (const task of [
    { ...once, lastFiredAt: '2098-12-31T01:00:00Z' },
    { ...once, revision: 1 },
    { ...once, nextRunAt: Date.parse('2001-01-01T02:00:00Z') },
    { ...once, schedule: { ...once.schedule, runAt: '2001-01-01T02:00:00Z' } },
    { ...once, scheduleState: 'active' as const },
    { ...once, scheduleState: 'active' as const, lastFiredAt: '2098-12-31T01:00:00Z' },
  ]) {
    act(() => useTaskStore.setState({ tasks: [task] }))
    expect(screen.getByRole('img')).toHaveAccessibleName('Scheduled tasks (1)')
  }
})

it('ignores next-run timestamps from a paused snapshot even when the enabled flag is missing', () => {
  useSettingsStore.setState({ locale: 'en' })
  useTaskStore.setState({ tasks: [
    { ...once, scheduleState: 'paused', nextRunAt: Date.parse(once.schedule.runAt) },
  ] })
  render(<SessionScheduleMark sessionId="session" />)
  expect(screen.getByRole('img')).toHaveAccessibleName('Scheduled tasks (1) · Paused')
})

it('marks only attached unfinished tasks, including paused tasks, without nested buttons', () => {
  useSettingsStore.setState({ locale: 'en' })
  const task = { id: 'task', name: 'Check', cron: '0 9 * * *', prompt: 'Check', enabled: false, createdAt: 1, execution: { kind: 'session' as const, targetSessionId: 'session' } }
  useTaskStore.setState({ tasks: [task] })
  const { rerender } = render(<button><SessionScheduleMark sessionId="session" /></button>)
  expect(screen.getByRole('img', { name: /Paused/ })).toBeInTheDocument()
  expect(screen.getAllByRole('button')).toHaveLength(1)
  act(() => useTaskStore.setState({ tasks: [{ ...task, scheduleState: 'completed' }] }))
  rerender(<button><SessionScheduleMark sessionId="session" /></button>)
  expect(screen.queryByRole('img')).not.toBeInTheDocument()
})
