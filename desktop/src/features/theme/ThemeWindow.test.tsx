import '@testing-library/jest-dom'
import { StrictMode } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '@/api/client'
import { initializeDesktopServerUrl } from '@/lib/desktopRuntime'
import { useThemeStore } from '@/stores/themeStore'
import { ThemeWindow } from './ThemeWindow'

vi.mock('@/lib/desktopRuntime', async original => ({
  ...await original<typeof import('@/lib/desktopRuntime')>(),
  initializeDesktopServerUrl: vi.fn(async () => 'http://127.0.0.1:3456'),
}))
vi.mock('@/i18n', () => ({ useTranslation: () => (key: string) => key }))

const title = document.title
afterEach(() => {
  cleanup()
  document.title = title
  vi.restoreAllMocks()
})

it('boots independently, edits all six palettes and protects the draft when another window saves', async () => {
  const entry = {
    id: 'fixture', createdAt: '', updatedAt: '',
    manifest: { schemaVersion: 1, name: 'Original', base: 'white', baseGround: 'light', tokens: {} },
  }
  const snapshot = { schemaVersion: 1, revision: 4, activeId: null, themes: [entry] }
  const load = vi.spyOn(api, 'get').mockResolvedValue(snapshot)
  const view = render(<StrictMode><ThemeWindow /></StrictMode>)
  fireEvent.click(await screen.findByRole('button', { name: 'settings.memory.edit' }))
  expect(initializeDesktopServerUrl).toHaveBeenCalledOnce()
  expect(screen.queryByText('trace.openWindow')).toBeNull()
  const base = screen.getByLabelText('settings.themes.base')
  for (const value of ['paper', 'warm-classic', 'celadon', 'dark', 'ink-blue', 'white']) {
    fireEvent.change(base, { target: { value } })
    expect(document.documentElement.dataset.theme).toBe(value)
    expect(screen.queryByRole('alert')).toBeNull()
  }
  fireEvent.change(screen.getByLabelText('settings.mcp.form.name'), { target: { value: 'Local draft' } })
  load.mockResolvedValue({ ...snapshot, revision: 5 })
  fireEvent.focus(window)
  expect(await screen.findByRole('alert')).toHaveTextContent('settings.themes.conflict')
  expect(screen.getByLabelText('settings.mcp.form.name')).toHaveValue('Local draft')
  expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'settings.themes.copy' })).toBeEnabled()
  view.unmount()
  await waitFor(() => expect(useThemeStore.getState().hostId).toBeNull())
})
