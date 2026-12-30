import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { browserHost } from '@/lib/desktopHost/browserHost'
import { CURRENT_DESKTOP_PERSISTENCE_SCHEMA_VERSION, DESKTOP_PERSISTENCE_VERSION_KEY } from '@/lib/legacyPreferenceMigration'
import { useSettingsStore } from '@/stores/settingsStore'
import { useWorkbenchPreferences, watchWorkbenchPreferences } from '@/stores/workbenchPreferences'
import { WorkbenchSettings } from './WorkbenchSettings'
import { t } from '@/i18n'

const play = vi.hoisted(() => vi.fn())
vi.mock('@/lib/completionSound', () => ({ playCompletionSound: play }))

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
  play.mockClear()
})
afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'desktopHost')
  localStorage.clear()
  useWorkbenchPreferences.setState(useWorkbenchPreferences.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

it('saves file actions and reloads older or unknown values as automatic', () => {
  window.desktopHost = { ...browserHost, isDesktop: true, kind: 'electron' }
  const key = 'echoflow-file-link-action'
  const stop = watchWorkbenchPreferences()
  try {
    render(<WorkbenchSettings />)
    const action = screen.getByRole('combobox', { name: t('settings.general.fileLinkAction') })
    expect(action).toHaveValue('auto')
    action.focus()
    expect(action).toHaveFocus()
    fireEvent.change(action, { target: { value: 'system' } })
    expect(localStorage.getItem(key)).toBe('system')
    for (const value of ['preview', 'system', 'future']) {
      localStorage.setItem(key, value)
      act(() => { window.dispatchEvent(new StorageEvent('storage', { key })) })
      expect(action).toHaveValue(value === 'future' ? 'auto' : value)
      expect(localStorage.getItem(key)).toBe(value)
    }
  } finally { stop() }
})

const historyKey = 'echoflow-prompt-history-arrows'
const historyLabel = 'Browse prompt history with ↑ and ↓'

it('prompt history arrows default on and follow explicit false, changes and clears from other windows', () => {
  const stop = watchWorkbenchPreferences()
  try {
    render(<WorkbenchSettings />)
    const toggle = screen.getByRole('switch', { name: historyLabel })
    expect(toggle).toBeChecked()
    expect(screen.getByText(t('settings.general.promptHistoryArrowsDescription'))).toBeVisible()
    expect(localStorage.getItem(historyKey)).toBeNull()
    fireEvent.click(toggle)
    expect(toggle).not.toBeChecked()
    expect(localStorage.getItem(historyKey)).toBe('false')
    fireEvent.click(toggle)
    expect(localStorage.getItem(historyKey)).toBe('true')
    for (const value of ['false', '0', 'FALSE', 'future', 'true', 'false']) {
      localStorage.setItem(historyKey, value)
      act(() => { window.dispatchEvent(new StorageEvent('storage', { key: historyKey })) })
      expect(toggle).toHaveProperty('checked', value !== 'false')
      expect(localStorage.getItem(historyKey)).toBe(value)
    }
    localStorage.clear()
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null })) })
    expect(toggle).toBeChecked()
    expect(localStorage.getItem(historyKey)).toBeNull()
  } finally { stop() }
})

it('prompt history arrows respect a future desktop schema introduced after the settings page opened', () => {
  const before = localStorage.getItem(DESKTOP_PERSISTENCE_VERSION_KEY)
  render(<WorkbenchSettings />)
  const toggle = screen.getByRole('switch', { name: historyLabel })
  fireEvent.click(toggle)
  expect(localStorage.getItem(historyKey)).toBe('false')
  expect(localStorage.getItem(DESKTOP_PERSISTENCE_VERSION_KEY)).toBe(before)
  const future = String(CURRENT_DESKTOP_PERSISTENCE_SCHEMA_VERSION + 1)
  localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, future)
  fireEvent.click(toggle)
  expect(localStorage.getItem(historyKey)).toBe('false')
  expect(localStorage.getItem(DESKTOP_PERSISTENCE_VERSION_KEY)).toBe(future)
})

it('prompt history arrows retire a delayed off event without overriding a more recent local choice', () => {
  const stop = watchWorkbenchPreferences()
  const changes: boolean[] = []
  const unsubscribe = useWorkbenchPreferences.subscribe(state => changes.push(state.promptHistoryArrows))
  try {
    localStorage.setItem(historyKey, 'true')
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: historyKey, newValue: 'false' })) })
    expect(changes).toContain(false)
    expect(useWorkbenchPreferences.getState().promptHistoryArrows).toBe(true)
  } finally {
    unsubscribe()
    stop()
  }
})

it('prompt history arrows remain usable in the current window when storage rejects the write', () => {
  render(<WorkbenchSettings />)
  const toggle = screen.getByRole('switch', { name: historyLabel })
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage unavailable', 'QuotaExceededError')
  })
  try {
    fireEvent.click(toggle)
    expect(toggle).not.toBeChecked()
    expect(localStorage.getItem(historyKey)).toBeNull()
  } finally { write.mockRestore() }
})

it('prompt history arrows appear only in the desktop workbench controls', () => {
  const view = render(<WorkbenchSettings />)
  expect(screen.getByRole('switch', { name: historyLabel })).toBeChecked()
  view.rerender(<WorkbenchSettings mobile />)
  expect(screen.queryByRole('switch', { name: historyLabel })).toBeNull()
})

it('uses acknowledged login preferences and keeps the saved value after a rejected change', async () => {
  const get = vi.fn(async () => ({ enabled: false, hidden: false }))
  const set = vi.fn(async (value: { enabled: boolean; hidden: boolean }) => value)
  window.desktopHost = {
    ...browserHost, isDesktop: true, kind: 'electron',
    runtime: { ...browserHost.runtime, getLaunchAtLogin: get, setLaunchAtLogin: set },
  }
  render(<WorkbenchSettings />)
  const login = await screen.findByRole('switch', { name: /at login/ })
  const hidden = screen.getByRole('switch', { name: /window hidden/ })
  expect(hidden).toBeDisabled()
  fireEvent.click(login)
  await waitFor(() => expect(hidden).toBeEnabled())
  expect(set).toHaveBeenCalledWith({ enabled: true, hidden: false })
  set.mockRejectedValueOnce(new Error('fixture'))
  fireEvent.click(hidden)
  expect(set).toHaveBeenLastCalledWith({ enabled: true, hidden: true })
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save this setting.')
  expect(hidden).not.toBeChecked()
  expect(login).toBeChecked()
})

it('keeps mobile display and sound choices, previews without toggling, and listens to other windows', () => {
  const stop = watchWorkbenchPreferences()
  try {
    render(<WorkbenchSettings mobile />)
    expect(screen.queryByRole('combobox', { name: t('settings.general.fileLinkAction') })).toBeNull()
    expect(screen.queryByText('Sidebar position')).toBeNull()
    expect(screen.getByText('Activity display')).toBeVisible()
    const toggle = screen.getByRole('switch', { name: 'Task completion sound' })
    expect(toggle).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Preview sound' }))
    expect(play).toHaveBeenCalledWith(true)
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    expect(localStorage.getItem('echoflow-completion-sound')).toBe('true')
    localStorage.setItem('echoflow-completion-sound', 'false')
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'echoflow-completion-sound' })) })
    expect(toggle).not.toBeChecked()
  } finally { stop() }
})
