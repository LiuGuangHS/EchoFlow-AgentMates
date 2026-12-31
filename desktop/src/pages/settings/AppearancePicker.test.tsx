import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settingsStore'
import { useThemeStore } from '@/stores/themeStore'
import { useUIStore } from '@/stores/uiStore'
import { AppearancePicker } from './AppearancePicker'

it('keeps both system preferences behind a custom preview until the preview is dismissed', async () => {
  const previousSettings = useSettingsStore.getState()
  const previousUI = useUIStore.getState()
  const previousTheme = useThemeStore.getState()
  const setTheme = vi.fn()
  const apply = vi.fn().mockResolvedValue(false)
  try {
    useSettingsStore.setState({ locale: 'en', setTheme })
    useUIStore.setState({ followSystemTheme: true, lightTheme: 'paper', darkTheme: 'ink-blue' })
    useThemeStore.setState({
      hostId: 'local', preview: true, apply,
      snapshot: { schemaVersion: 1, revision: 0, activeId: null, themes: [] },
    })
    render(<AppearancePicker />)
    expect(screen.queryByRole('button', { pressed: true })).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Celadon' })) })
    expect(apply).toHaveBeenCalledExactlyOnceWith(null)
    expect(setTheme).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { pressed: true })).toBeNull()

    act(() => useThemeStore.setState({ preview: false }))
    expect(screen.getAllByRole('button', { pressed: true }).map(button => button.textContent)).toEqual(['Paper', 'Ink Blue'])
    for (const selected of screen.getAllByRole('button', { pressed: true })) {
      expect(selected.querySelector('svg')).toHaveAttribute('stroke-width', '1.75')
    }
    fireEvent.click(screen.getByRole('button', { name: 'Celadon' }))
    expect(setTheme).toHaveBeenCalledExactlyOnceWith('celadon')
  } finally {
    cleanup()
    useThemeStore.setState(previousTheme, true)
    useUIStore.setState(previousUI, true)
    useSettingsStore.setState(previousSettings, true)
  }
})
