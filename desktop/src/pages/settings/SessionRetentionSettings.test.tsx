import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { settingsApi } from '@/api/settings'
import * as notifications from '@/lib/desktopNotifications'
import { useOpenTargetStore } from '@/stores/openTargetStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import type { SessionCleanupResult } from '@/types/settings'
import { DataSettings } from './DataSettings'
import { GeneralSettings } from './GeneralSettings'

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en', fetchAppMode: async () => {}, fetchOutputStyles: async () => {} })
  useOpenTargetStore.setState({ ensureTargets: async () => {} })
  vi.spyOn(notifications, 'getDesktopNotificationPermission').mockResolvedValue('default')
  vi.spyOn(settingsApi, 'updateUser').mockResolvedValue({ ok: true })
  vi.spyOn(settingsApi, 'cleanupSessions').mockImplementation(async (days, dryRun = false) => ({
    ok: true, days, dryRun, files: 4, errors: 0,
  }))
  useSessionStore.setState({ fetchSessions: vi.fn(async () => {}) })
  useUIStore.setState({ addToast: vi.fn() })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
})

function controls() {
  const input = screen.getByRole('spinbutton', { name: 'Keep session history for' })
  const save = within(input.closest('section')!).getByRole('button', { name: 'Save' })
  return { input, save }
}

it.each([
  ['General', GeneralSettings, 30],
  ['Data', DataSettings, 0],
] as const)('discards the old preview when editing the days in %s', async (_page, Panel, days) => {
  const preview = Promise.withResolvers<SessionCleanupResult>()
  vi.mocked(settingsApi.cleanupSessions).mockReturnValueOnce(preview.promise)
  const user = userEvent.setup()
  render(<Panel />)
  const { input, save } = controls()
  await user.clear(input)
  await user.type(input, String(days))
  await user.click(save)
  expect(settingsApi.cleanupSessions).toHaveBeenCalledExactlyOnceWith(days, true)
  expect(save).toBeDisabled()
  await user.clear(input)
  await user.type(input, '120')
  await act(async () => preview.resolve({ ok: true, days, dryRun: true, files: 9, errors: 0 }))
  expect(screen.queryAllByRole('dialog')).toHaveLength(0)
  expect(input).toHaveValue(120)
  expect(save).toBeEnabled()
  expect(settingsApi.updateUser).not.toHaveBeenCalled()
  fireEvent.click(save)
  const dialog = await screen.findByRole('dialog', { name: 'Change session history retention?' })
  expect(dialog).toHaveTextContent('Sessions older than 120 days')
  expect(dialog).toHaveTextContent('4 files currently match this cutoff.')
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(input).toHaveValue(120)
  expect(settingsApi.cleanupSessions).toHaveBeenCalledTimes(2)
  expect(settingsApi.updateUser).not.toHaveBeenCalled()
})

it('keeps the latest preview busy when a superseded attempt fails for the same cutoff', async () => {
  const first = Promise.withResolvers<SessionCleanupResult>()
  const latest = Promise.withResolvers<SessionCleanupResult>()
  vi.mocked(settingsApi.cleanupSessions)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(latest.promise)
  render(<DataSettings />)
  const { input, save } = controls()
  fireEvent.change(input, { target: { value: '0' } })
  fireEvent.click(save)
  fireEvent.change(input, { target: { value: '120' } })
  fireEvent.change(input, { target: { value: '0' } })
  expect(save).toBeEnabled()
  fireEvent.click(save)
  await act(async () => first.reject(new Error('stale failure')))
  expect(save).toBeDisabled()
  expect(screen.queryByText('stale failure')).toBeNull()
  await act(async () => latest.resolve({ ok: true, days: 0, dryRun: true, files: 2, errors: 0 }))
  const dialog = screen.getByRole('dialog')
  expect(dialog).toHaveTextContent('2 files currently match this cutoff.')
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(settingsApi.cleanupSessions).toHaveBeenCalledTimes(2)
  expect(settingsApi.updateUser).not.toHaveBeenCalled()
})

it('links preview errors to the input and only accepts a matching dry run on retry', async () => {
  vi.mocked(settingsApi.cleanupSessions)
    .mockRejectedValueOnce(new Error('preview failed'))
    .mockResolvedValueOnce({ ok: true, days: 0, dryRun: true, files: 8, errors: 0 })
    .mockResolvedValueOnce({ ok: true, days: 30, dryRun: true, files: 1, errors: 2 })
  render(<DataSettings />)
  const { input, save } = controls()
  fireEvent.change(input, { target: { value: '30' } })
  await act(async () => fireEvent.click(save))
  expect(screen.getByRole('alert')).toHaveTextContent('preview failed')
  expect(input).toHaveAccessibleDescription('preview failed')
  expect(save).toBeEnabled()
  await act(async () => fireEvent.click(save))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('alert')).not.toHaveTextContent('preview failed')
  await act(async () => fireEvent.click(save))
  expect(screen.queryAllByRole('dialog')).toHaveLength(0)
  expect(screen.getByRole('alert')).toBeVisible()
  fireEvent.change(input, { target: { value: '120' } })
  expect(screen.queryByRole('alert')).toBeNull()
  await act(async () => fireEvent.click(save))
  expect(screen.getByRole('dialog')).toHaveTextContent('Sessions older than 120 days')
  expect(settingsApi.updateUser).not.toHaveBeenCalled()
})

it('invalidates a ready cleanup preview when the saved cutoff changes before confirmation', async () => {
  render(<DataSettings />)
  const { input, save } = controls()
  fireEvent.change(input, { target: { value: '30' } })
  await act(async () => fireEvent.click(save))
  expect(screen.getByRole('dialog')).toHaveTextContent('Sessions older than 30 days')
  act(() => useSettingsStore.setState({ cleanupPeriodDays: 120 }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(input).toHaveValue(120)
  expect(save).toBeDisabled()
  expect(settingsApi.updateUser).not.toHaveBeenCalled()
  expect(settingsApi.cleanupSessions).toHaveBeenCalledExactlyOnceWith(30, true)
  fireEvent.change(input, { target: { value: '30' } })
  await act(async () => fireEvent.click(save))
  expect(settingsApi.cleanupSessions).toHaveBeenCalledTimes(2)
  expect(settingsApi.cleanupSessions).toHaveBeenLastCalledWith(30, true)
})

it.each(['refresh', 'connection'])('keeps the new retention after a late save failure across a %s', async change => {
  const write = Promise.withResolvers<{ ok: true }>()
  vi.mocked(settingsApi.updateUser).mockReturnValueOnce(write.promise)
  render(<DataSettings />)
  const { input, save } = controls()
  fireEvent.change(input, { target: { value: '30' } })
  await act(async () => fireEvent.click(save))
  fireEvent.click(screen.getByRole('button', { name: 'Delete and save' }))
  const newerDays = change === 'connection' ? 30 : 120
  act(() => {
    if (change === 'connection') endConnection()
    useSettingsStore.setState({ cleanupPeriodDays: newerDays })
  })
  await act(async () => write.reject(new Error('previous write failed')))
  expect(useSettingsStore.getState().cleanupPeriodDays).toBe(newerDays)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(settingsApi.cleanupSessions).toHaveBeenCalledExactlyOnceWith(30, true)
})

it('stops before deletion when the settings service rejects the update', async () => {
  vi.mocked(settingsApi.updateUser).mockRestore()
  const put = vi.spyOn(api, 'put').mockResolvedValue({ ok: false })
  render(<DataSettings />)
  const { input, save } = controls()
  fireEvent.change(input, { target: { value: '0' } })
  await act(async () => fireEvent.click(save))
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Delete and save' })))
  expect(put).toHaveBeenCalledExactlyOnceWith('/api/settings/user', { cleanupPeriodDays: 0 })
  expect(settingsApi.cleanupSessions).toHaveBeenCalledExactlyOnceWith(0, true)
  expect(useSettingsStore.getState().cleanupPeriodDays).toBeNull()
  expect(within(screen.getByRole('dialog')).getByRole('alert')).toBeVisible()
})

it('retries cleanup at the confirmed cutoff without rewriting an already saved preference', async () => {
  vi.mocked(settingsApi.cleanupSessions)
    .mockResolvedValueOnce({ ok: true, days: 30, dryRun: true, files: 4, errors: 0 })
    .mockRejectedValueOnce(new Error('cleanup failed'))
  render(<DataSettings />)
  const { input, save } = controls()
  fireEvent.change(input, { target: { value: '30' } })
  await act(async () => fireEvent.click(save))
  const confirm = screen.getByRole('button', { name: 'Delete and save' })
  await act(async () => fireEvent.click(confirm))
  expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('cleanup failed')
  const cancel = screen.getByRole('button', { name: 'Cancel' })
  cancel.focus()
  expect(cancel).not.toHaveAccessibleDescription()
  confirm.focus()
  expect(confirm).toHaveFocus()
  expect(confirm).toHaveAccessibleDescription('cleanup failed')
  await act(async () => fireEvent.click(confirm))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(settingsApi.updateUser).toHaveBeenCalledExactlyOnceWith({ cleanupPeriodDays: 30 })
  expect(vi.mocked(settingsApi.cleanupSessions).mock.calls).toEqual([[30, true], [30], [30]])
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('deduplicates rapid actions and retries only the confirmed days after a rollback', async () => {
  vi.mocked(settingsApi.updateUser).mockRejectedValueOnce(new Error('write failed'))
  render(<DataSettings />)
  const { input, save } = controls()
  fireEvent.change(input, { target: { value: '120' } })
  await act(async () => {
    save.click()
    save.click()
  })
  expect(settingsApi.cleanupSessions).toHaveBeenCalledExactlyOnceWith(120, true)
  const dialog = within(screen.getByRole('dialog'))
  const confirm = dialog.getByRole('button', { name: 'Delete and save' })
  await act(async () => {
    confirm.click()
    confirm.click()
  })
  expect(settingsApi.updateUser).toHaveBeenCalledExactlyOnceWith({ cleanupPeriodDays: 120 })
  expect(settingsApi.cleanupSessions).toHaveBeenCalledTimes(1)
  expect(dialog.getByRole('alert')).toHaveTextContent('write failed')
  expect(confirm).toHaveAccessibleDescription('write failed')
  expect(dialog.getByText(/Sessions older than 120 days/)).toBeVisible()
  expect(useSettingsStore.getState().cleanupPeriodDays).toBeNull()
  await act(async () => {
    confirm.click()
    confirm.click()
  })
  expect(settingsApi.updateUser).toHaveBeenCalledTimes(2)
  expect(settingsApi.cleanupSessions).toHaveBeenCalledTimes(2)
  expect(settingsApi.cleanupSessions).toHaveBeenLastCalledWith(120)
  expect(useSessionStore.getState().fetchSessions).toHaveBeenCalledOnce()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(input).toHaveValue(120)
})

it.each(['connection', 'retention'])('stops before deletion if the %s changes during persistence', async change => {
  const write = Promise.withResolvers<{ ok: true }>()
  vi.mocked(settingsApi.updateUser).mockReturnValueOnce(write.promise)
  render(<DataSettings />)
  const { input, save } = controls()
  fireEvent.change(input, { target: { value: '0' } })
  await act(async () => fireEvent.click(save))
  const confirm = screen.getByRole('button', { name: 'Delete and save' })
  fireEvent.click(confirm)
  expect(confirm).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  expect(settingsApi.updateUser).toHaveBeenCalledExactlyOnceWith({ cleanupPeriodDays: 0 })
  act(() => {
    if (change === 'connection') endConnection()
    else useSettingsStore.setState({ cleanupPeriodDays: 120 })
  })
  await act(async () => write.resolve({ ok: true }))
  expect(settingsApi.cleanupSessions).toHaveBeenCalledExactlyOnceWith(0, true)
  expect(screen.queryByRole('dialog')).toBeNull()
})
