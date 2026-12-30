import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom'

import { translate } from '@/i18n'
import { useSettingsStore } from '@/stores/settingsStore'
import type { CronTask } from '@/types/task'
import { ScheduleConversion } from './ScheduleConversion'

const task: CronTask = {
  id: 'task', name: 'Check', prompt: 'Check the build', createdAt: 1,
  cron: '*/5 2-4/2 */3 * 5-7/2', recurring: false,
}

afterEach(() => {
  cleanup()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('explains the affected device rules and names both actions in %s', locale => {
  useSettingsStore.setState({ locale })
  const onClose = vi.fn()
  const onConfirm = vi.fn()
  render(<ScheduleConversion
    task={task}
    next={{ kind: 'cron', expression: task.cron, timeZone: 'Asia/Tokyo' }}
    onClose={onClose}
    onConfirm={onConfirm}
  />)
  const dialog = within(screen.getByRole('dialog', { name: translate(locale, 'scheduledChat.review') }))
  expect(dialog.getByText(translate(locale, 'scheduledChat.originalRule'))).toBeVisible()
  expect(dialog.getByText(translate(locale, 'scheduledChat.newRule'))).toBeVisible()
  expect(dialog.getAllByText(task.cron)).toHaveLength(2)
  const [current, next] = dialog.getAllByRole('definition')
  expect(current).toHaveTextContent(translate(locale, 'scheduledChat.once'))
  expect(current).toHaveTextContent(translate(locale, 'scheduledChat.deviceTime'))
  expect(next).toHaveTextContent(translate(locale, 'scheduledChat.repeating'))
  expect(next).toHaveTextContent('Asia/Tokyo')
  for (const note of [
    'hostSunday', 'zonedSunday', 'hostCalendarStep', 'zonedCalendarStep', 'zeroStep', 'rangeStep', 'dayIntersection',
  ] as const) {
    expect(dialog.getByText(translate(locale, `scheduledChat.${note}`))).toBeVisible()
  }
  fireEvent.click(dialog.getByRole('button', { name: translate(locale, 'common.cancel') }))
  expect(onClose).toHaveBeenCalledOnce()
  expect(onConfirm).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: translate(locale, 'scheduledChat.confirm') }))
  expect(onConfirm).toHaveBeenCalledOnce()
})

it('describes a malformed saved date and zone without inventing a wall time or falling back to the cron mirror', () => {
  useSettingsStore.setState({ locale: 'en' })
  const schedule = { kind: 'once' as const, runAt: '2030-02-30T09:00Z', timeZone: 'UTC' }
  Object.assign(schedule, { timeZone: { old: 'UTC' } })
  render(<ScheduleConversion
    task={{ ...task, schedule }}
    next={{ kind: 'cron', expression: '0 8 * * *', timeZone: 'UTC' }}
    onClose={vi.fn()}
    onConfirm={vi.fn()}
  />)
  const dialog = screen.getByRole('dialog', { name: 'Review schedule' })
  expect(dialog).toHaveTextContent('Invalid time zone')
  expect(dialog).toHaveTextContent('Invalid date')
  expect(dialog).not.toHaveTextContent('2030-03')
  expect(dialog).not.toHaveTextContent(task.cron)
  expect(dialog).toHaveTextContent('0 8 * * *')
  expect(within(dialog).queryByRole('list')).toBeNull()
})
