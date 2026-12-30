import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { SessionScheduleMark } from './SessionScheduleMark'
import { useTaskStore } from '@/stores/taskStore'
import { useSettingsStore } from '@/stores/settingsStore'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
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

it('schedule deferral: the oldest busy occurrence belongs to this session and yields to the next eligible run', () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-23T01:00:00Z'))
  useSettingsStore.setState({ locale: 'en' })
  const runAt = '2026-10-23T00:35:05.123Z'
  const waiting = {
    ...once, schedule: { ...once.schedule, runAt }, nextRunAt: Date.parse(runAt),
    deferredReason: 'session_busy' as const,
  }
  const other = {
    ...waiting, id: 'other', execution: { ...once.execution, targetSessionId: 'other' },
    schedule: { ...once.schedule, runAt: '2026-10-23T00:10:00Z' }, nextRunAt: Date.parse('2026-10-23T00:10:00Z'),
  }
  const future = { ...once, id: 'later', nextRunAt: Date.parse(once.schedule.runAt) }
  useTaskStore.setState({ tasks: [future, other, waiting] })
  render(<button><SessionScheduleMark sessionId="session" /></button>)
  const mark = screen.getByRole('img')
  expect(mark).toHaveAccessibleName(/Session busy.*deferred.*original.*8:35.*Asia\/Shanghai/i)
  expect(mark.getAttribute('title')).toBe(mark.getAttribute('aria-label'))
  expect(screen.getAllByRole('button')).toHaveLength(1)

  act(() => useTaskStore.getState().setRowState(waiting.id, { run: true }))
  expect(mark).toHaveAccessibleName(/Next run: .*10:00/)
  act(() => useTaskStore.setState({ rowStates: new Map(), tasks: [
    { ...waiting, id: 'off', enabled: false },
    { ...waiting, id: 'paused', scheduleState: 'paused' },
    { ...waiting, id: 'done', scheduleState: 'completed' },
    { ...waiting, id: 'claimed', lastFiredAt: runAt },
    other, future,
  ] }))
  expect(mark).not.toHaveAccessibleName(/busy|deferred|waiting|:35/i)
  expect(mark).toHaveAccessibleName(/Next run: .*10:00/)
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
