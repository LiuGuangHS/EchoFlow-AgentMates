import '@testing-library/jest-dom'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as phone from '@/lib/phoneWorkspace'
import { useSettingsStore } from '@/stores/settingsStore'
import { PluginStatus } from './PluginStatus'

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
})

afterEach(() => {
  cleanup()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  vi.restoreAllMocks()
})

it.each([
  { enabled: true, label: 'Enabled' },
  { enabled: false, label: 'Disabled' },
])('keeps the $label state alongside phone health and prioritizes desktop errors', ({ enabled, label }) => {
  const plugin = { enabled, hasErrors: true }
  const view = render(<PluginStatus plugin={plugin} />)
  expect(screen.getByText('Attention')).toBeInTheDocument()
  expect(screen.queryByText(label)).toBeNull()

  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  view.rerender(<PluginStatus plugin={plugin} />)
  expect(screen.getByText('Attention')).toBeInTheDocument()
  expect(screen.getByText(label)).toBeInTheDocument()

  view.rerender(<PluginStatus plugin={{ ...plugin, hasErrors: false }} />)
  expect(screen.queryByText('Attention')).toBeNull()
  expect(screen.getByText(label)).toBeInTheDocument()
})
