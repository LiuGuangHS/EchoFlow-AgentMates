import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { h5AccessApi } from '@/api/h5Access'
import { modelsApi } from '@/api/models'
import { settingsApi } from '@/api/settings'
import { tracesApi } from '@/api/traces'
import { t } from '@/i18n'
import * as notifications from '@/lib/desktopNotifications'
import { useOpenTargetStore } from '@/stores/openTargetStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { GeneralSettings } from './GeneralSettings'

beforeEach(() => {
  useSettingsStore.setState({
    locale: 'zh',
    fetchOutputStyles: async () => {},
    fetchAppMode: async () => {},
  })
  useOpenTargetStore.setState({ ensureTargets: async () => {} })
  vi.spyOn(notifications, 'getDesktopNotificationPermission').mockResolvedValue('default')
  vi.spyOn(settingsApi, 'updateUser').mockResolvedValue({ ok: true })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
})

function controls() {
  const row = within(screen.getByTestId('auto-compact-percent'))
  return {
    input: row.getByRole('textbox', { name: t('settings.general.autoCompactPercentTitle') }),
    save: row.getByRole('button', { name: t('common.save') }),
  }
}

it('loads old and saved settings without letting an earlier refresh overwrite a save', async () => {
  vi.spyOn(settingsApi, 'getPermissionMode').mockResolvedValue({ mode: 'default' })
  const read = vi.spyOn(settingsApi, 'getUser').mockResolvedValue({})
  vi.spyOn(modelsApi, 'list').mockResolvedValue({ models: [], provider: null })
  vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model: { id: 'fixture', name: 'Fixture', description: '', context: '' } })
  vi.spyOn(modelsApi, 'getEffort').mockResolvedValue({ level: 'low', available: ['low'] })
  vi.spyOn(h5AccessApi, 'get').mockResolvedValue({ settings: { enabled: false } } as Awaited<ReturnType<typeof h5AccessApi.get>>)
  vi.spyOn(tracesApi, 'getSettings').mockResolvedValue({ enabled: true, storageDir: '' })
  const { fetchAll, setAutoCompactPercent } = useSettingsStore.getState()
  useSettingsStore.setState({ autoCompactPercent: 75 })
  await fetchAll()
  expect(useSettingsStore.getState().autoCompactPercent).toBeNull()
  read.mockResolvedValue({ autoCompactPercent: 42 })
  await fetchAll()
  expect(useSettingsStore.getState().autoCompactPercent).toBe(42)
  expect(settingsApi.updateUser).not.toHaveBeenCalled()
  let finishRead!: (settings: { autoCompactPercent: number }) => void
  read.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve }))
  const refresh = fetchAll()
  await setAutoCompactPercent(65)
  finishRead({ autoCompactPercent: 42 })
  await refresh
  expect(useSettingsStore.getState().autoCompactPercent).toBe(65)
})

it('saves the percentage, restores it on remount and clears only that setting', async () => {
  const view = render(<GeneralSettings />)
  const { input, save } = controls()
  expect(input).toHaveValue('')
  fireEvent.change(input, { target: { value: '60' } })
  fireEvent.click(save)
  await waitFor(() => expect(useSettingsStore.getState().autoCompactPercent).toBe(60))
  expect(settingsApi.updateUser).toHaveBeenCalledWith({ autoCompactPercent: 60 })
  view.unmount()
  render(<GeneralSettings />)
  const restored = controls()
  expect(restored.input).toHaveValue('60')
  fireEvent.change(restored.input, { target: { value: '' } })
  fireEvent.click(restored.save)
  await waitFor(() => expect(useSettingsStore.getState().autoCompactPercent).toBeNull())
  expect(settingsApi.updateUser).toHaveBeenLastCalledWith({ autoCompactPercent: null })
})

it('keeps the saved value and allows retry after invalid input or a failed save', async () => {
  useSettingsStore.setState({ autoCompactPercent: 80 })
  render(<GeneralSettings />)
  const { input, save } = controls()
  for (const value of ['0', '101', '2.5', '1e1', 'abc']) {
    fireEvent.change(input, { target: { value } })
    fireEvent.click(save)
    expect(input).toHaveAccessibleDescription(t('settings.general.autoCompactPercentInvalid'))
  }
  expect(settingsApi.updateUser).not.toHaveBeenCalled()
  vi.mocked(settingsApi.updateUser).mockRejectedValueOnce(new Error('offline'))
  fireEvent.change(input, { target: { value: '100' } })
  fireEvent.click(save)
  expect(await screen.findByRole('alert')).toHaveTextContent(t('settings.general.autoCompactPercentSaveFailed'))
  expect(input).toHaveValue('100')
  expect(useSettingsStore.getState().autoCompactPercent).toBe(80)
  fireEvent.click(save)
  await waitFor(() => expect(useSettingsStore.getState().autoCompactPercent).toBe(100))
})
