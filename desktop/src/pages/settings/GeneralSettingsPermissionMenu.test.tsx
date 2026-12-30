import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useOpenTargetStore } from '@/stores/openTargetStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { GeneralSettings } from './GeneralSettings'

describe('General settings default permission menu', () => {
  beforeEach(() => {
    useSettingsStore.setState({
      locale: 'zh',
      permissionMode: 'default',
      fetchOutputStyles: async () => {},
      fetchAppMode: async () => {},
    })
    useOpenTargetStore.setState({ ensureTargets: async () => {} })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
    useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
  })

  // The trigger sits at the end of a settings row, against the right edge of
  // the scrolling content column. A menu growing rightwards from the trigger's
  // left edge ran past the window and was clipped (#1474).
  it('opens the menu leftwards from the trigger at the end of the row', async () => {
    await act(async () => { render(<GeneralSettings />) })

    const trigger = screen.getByRole('button', { name: '询问权限' })
    const rect = new DOMRect(window.innerWidth - 180, 100, 100, 32)
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(rect)
    fireEvent.click(trigger)

    const menu = screen.getByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: /询问权限/ })).toBeInTheDocument()
    const left = Number.parseFloat(menu.style.left)
    expect(left).toBeLessThan(rect.left)
    expect(left + Number.parseFloat(menu.style.width)).toBe(rect.right)
  })
})
