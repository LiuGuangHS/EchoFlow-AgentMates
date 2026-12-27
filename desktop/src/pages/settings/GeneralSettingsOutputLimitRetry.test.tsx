import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { h5AccessApi } from '@/api/h5Access'
import { modelsApi } from '@/api/models'
import { settingsApi } from '@/api/settings'
import { tracesApi } from '@/api/traces'
import { t } from '@/i18n'
import * as notifications from '@/lib/desktopNotifications'
import { useOpenTargetStore } from '@/stores/openTargetStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { UserSettings } from '@/types/settings'
import { GeneralSettings } from './GeneralSettings'

beforeEach(() => {
  vi.spyOn(settingsApi, 'getPermissionMode').mockResolvedValue({ mode: 'default' })
  vi.spyOn(settingsApi, 'getUser').mockResolvedValue({})
  vi.spyOn(settingsApi, 'updateUser').mockResolvedValue({ ok: true })
  vi.spyOn(modelsApi, 'list').mockResolvedValue({ models: [], provider: null })
  vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model: { id: 'fixture', name: 'Fixture', description: '', context: '' } })
  vi.spyOn(modelsApi, 'getEffort').mockResolvedValue({ level: 'low', available: ['low'] })
  vi.spyOn(h5AccessApi, 'get').mockResolvedValue({ settings: { enabled: false } } as Awaited<ReturnType<typeof h5AccessApi.get>>)
  vi.spyOn(tracesApi, 'getSettings').mockResolvedValue({ enabled: true, storageDir: '' })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
})

it('restores the saved choice after failure and lets the user select it again', async () => {
  useSettingsStore.setState({ locale: 'en', fetchOutputStyles: async () => {}, fetchAppMode: async () => {} })
  useOpenTargetStore.setState({ ensureTargets: async () => {} })
  vi.spyOn(notifications, 'getDesktopNotificationPermission').mockResolvedValue('default')
  vi.mocked(settingsApi.updateUser).mockRejectedValueOnce(new Error('offline'))
  render(<GeneralSettings />)
  const select = screen.getByRole('combobox', { name: t('settings.general.outputLimitRetryTitle') })
  expect(select).toHaveValue('auto')
  select.focus()
  fireEvent.change(select, { target: { value: 'off' } })
  expect(select).toHaveAttribute('aria-disabled', 'true')
  fireEvent.change(select, { target: { value: 'on' } })
  expect(await screen.findByRole('alert')).toHaveTextContent(t('settings.general.outputLimitRetrySaveFailed'))
  expect(settingsApi.updateUser).toHaveBeenCalledOnce()
  expect(select).toHaveFocus()
  expect(select).toHaveAccessibleDescription(t('settings.general.outputLimitRetrySaveFailed'))
  expect(select).toHaveValue('auto')
  for (const value of ['off', 'on', 'auto']) {
    fireEvent.change(select, { target: { value } })
    await waitFor(() => expect(select).toHaveAttribute('aria-busy', 'false'))
    expect(select).toHaveFocus()
    expect(select).toHaveValue(value)
    expect(settingsApi.updateUser).toHaveBeenLastCalledWith({ outputLimitRetry: value })
    expect(screen.queryByRole('alert')).toBeNull()
  }
})

it('loads user settings after a restart and defaults missing or damaged choices without writing', async () => {
  const { fetchAll } = useSettingsStore.getState()
  for (const value of ['on', 'off', 'auto', 'future', undefined]) {
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
    vi.mocked(settingsApi.getUser).mockResolvedValue({ outputLimitRetry: value } as UserSettings)
    await fetchAll()
    expect(useSettingsStore.getState().outputLimitRetry).toBe(value === 'on' || value === 'off' ? value : 'auto')
  }
  expect(settingsApi.updateUser).not.toHaveBeenCalled()
})

it('preserves the last confirmed choice across overlapping writes and an older read', async () => {
  let finishRead!: (value: UserSettings) => void
  vi.mocked(settingsApi.getUser).mockReturnValueOnce(new Promise(resolve => { finishRead = resolve }))
  const { fetchAll, setOutputLimitRetry } = useSettingsStore.getState()
  const refresh = fetchAll()
  let finishSave!: (result: { ok: true }) => void
  vi.mocked(settingsApi.updateUser).mockReturnValueOnce(new Promise(resolve => { finishSave = resolve }))
  const first = setOutputLimitRetry('on')
  const second = setOutputLimitRetry('off')
  await waitFor(() => expect(settingsApi.updateUser).toHaveBeenCalledOnce())
  finishSave({ ok: true })
  await Promise.all([first, second])
  finishRead({ outputLimitRetry: 'auto' })
  await refresh
  expect(settingsApi.updateUser).toHaveBeenLastCalledWith({ outputLimitRetry: 'off' })
  expect(useSettingsStore.getState().outputLimitRetry).toBe('off')
})
