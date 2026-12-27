import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '@/api/client'
import { useSettingsStore } from '@/stores/settingsStore'
import { BrowserUseSettings, RemoteBrowserSettings } from './BrowserUseSettings'

const status = {
  driver: 'builtin', enabled: false, revision: 4, available: { builtin: true, system: true }, headless: false,
}
beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
  vi.spyOn(api, 'get').mockResolvedValue(status)
  vi.spyOn(api, 'put').mockImplementation(async (_, input) => ({
    ...status, ...input as object, revision: (input as typeof status).revision + 1,
  }))
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('opens confirmation before granting or changing a browser and revokes immediately', async () => {
  render(<BrowserUseSettings />)
  const checkbox = await screen.findByRole('switch', { name: 'Allow browser control' })
  const button = (name: string) => within(screen.getByRole('dialog')).getByRole('button', { name })
  fireEvent.click(checkbox)
  expect(screen.getByRole('dialog')).toHaveTextContent('Built-in browser')
  expect(api.put).not.toHaveBeenCalled()
  fireEvent.click(button('Cancel'))
  expect(checkbox).not.toBeChecked()
  fireEvent.click(checkbox)
  fireEvent.click(button('Enable'))
  await waitFor(() => expect(checkbox).toBeChecked())
  expect(api.put).toHaveBeenCalledWith('/api/browser-use', { enabled: true, driver: 'builtin', confirmed: true, revision: 4 })
  fireEvent.click(screen.getByRole('radio', { name: 'System browser' }))
  expect(screen.getByRole('dialog')).toHaveTextContent('System browser')
  expect(api.put).toHaveBeenCalledTimes(1)
  fireEvent.click(button('Enable'))
  await waitFor(() => expect(screen.getByRole('radio', { name: 'System browser' })).toBeChecked())
  fireEvent.click(checkbox)
  await waitFor(() => expect(checkbox).not.toBeChecked())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.put).toHaveBeenLastCalledWith('/api/browser-use', { enabled: false, driver: 'system', confirmed: false, revision: 6 })
})

it('confirms the named system browser before switching and preserves the current choice on cancel', async () => {
  const current = { ...status, driver: 'system', enabled: true, systemBrowsers: ['chrome', 'edge'], systemBrowser: 'chrome' }
  vi.mocked(api.get).mockResolvedValueOnce(current)
  vi.mocked(api.put).mockResolvedValueOnce({ ...current, systemBrowser: 'edge', revision: 5 })
  render(<BrowserUseSettings />)
  const picker = await screen.findByRole('combobox')
  expect(picker).toHaveValue('chrome')
  const choose = () => fireEvent.change(picker, { target: { value: 'edge' } })
  choose()
  expect(screen.getByRole('dialog')).toHaveTextContent('Microsoft Edge')
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
  expect(picker).toHaveValue('chrome')
  expect(api.put).not.toHaveBeenCalled()
  choose()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Enable' }))
  await waitFor(() => expect(picker).toHaveValue('edge'))
  expect(api.put).toHaveBeenCalledWith('/api/browser-use', {
    driver: 'system', enabled: true, systemBrowser: 'edge', revision: 4, confirmed: true,
  })
})

it('keeps a missing selection visible until the user replaces it', async () => {
  vi.mocked(api.get).mockResolvedValueOnce({
    ...status, driver: 'system', systemBrowser: 'edge', systemBrowsers: ['chromium'], available: { builtin: true, system: false },
  })
  render(<BrowserUseSettings />)
  const picker = await screen.findByRole('combobox')
  expect(picker).toHaveValue('edge')
  expect(screen.getByRole('option', { name: 'Microsoft Edge' })).toBeDisabled()
  expect(screen.getByRole('switch')).toBeDisabled()
  fireEvent.change(picker, { target: { value: 'chromium' } })
  expect(api.put).toHaveBeenCalledWith('/api/browser-use', {
    driver: 'system', enabled: false, systemBrowser: 'chromium', revision: 4, confirmed: false,
  })
  await waitFor(() => expect(screen.getByRole('switch')).toBeEnabled())
})

it('requires confirmation for a dedicated endpoint and disconnects by connection identity', async () => {
  const endpoint = 'ws://127.0.0.1:9222/devtools/browser/' + crypto.randomUUID()
  const connectionId = crypto.randomUUID()
  vi.mocked(api.put).mockResolvedValueOnce({ ...status, enabled: true, external: { state: 'connected', connectionId } })
    .mockResolvedValueOnce(status)
  render(<BrowserUseSettings />)
  const field = await screen.findByRole('textbox')
  const button = screen.getByRole('button', { name: /connect test browser|browserUse.connect/i })
  expect(button).toBeDisabled()
  fireEvent.change(field, { target: { value: endpoint } })
  fireEvent.click(button)
  expect(api.put).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Enable' }))
  const disconnect = await screen.findByRole('button', { name: /disconnect/i })
  expect(api.put).toHaveBeenCalledWith('/api/browser-use', { action: 'connect', endpoint, confirmed: true, revision: 4 })
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(disconnect)
  expect(api.put).toHaveBeenLastCalledWith('/api/browser-use', { action: 'disconnect', connectionId })
  expect(await screen.findByRole('textbox')).toHaveValue('')
})

it('grants a named device the current browser switch and limits remote changes to that switch', async () => {
  vi.mocked(api.get).mockImplementation(async path => path === '/api/public-access'
    ? { devices: [{ id: 'paired-1', name: 'Tablet' }] } : { ...status, enabled: true })
  const desktop = render(<BrowserUseSettings />)
  fireEvent.click(await screen.findByRole('switch', { name: /Tablet/ }))
  expect(api.put).toHaveBeenCalledWith('/api/public-access/browser-settings', { id: 'paired-1', enabled: true, revision: 4 })
  desktop.unmount()
  render(<RemoteBrowserSettings />)
  const toggle = await screen.findByRole('switch')
  expect(screen.queryByRole('radio')).toBeNull()
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(toggle)
  expect(api.put).toHaveBeenLastCalledWith('/api/browser-use', { enabled: false, confirmed: false, revision: 4 })
  await waitFor(() => expect(toggle).not.toBeChecked())
  fireEvent.click(toggle)
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Enable' }))
  expect(api.put).toHaveBeenLastCalledWith('/api/browser-use', { enabled: true, confirmed: true, revision: 5 })
  await waitFor(() => expect(toggle).toBeChecked())
})

it('preserves the confirmed target on a stale revision and reloads the current host', async () => {
  vi.mocked(api.put).mockRejectedValueOnce(new Error('Conflict'))
  render(<BrowserUseSettings />)
  fireEvent.click(await screen.findByRole('radio', { name: 'System browser' }))
  const alert = await screen.findByRole('alert')
  expect(screen.getByRole('radio', { name: 'Built-in browser' })).toBeChecked()
  vi.mocked(api.get).mockResolvedValueOnce({ ...status, driver: 'system', headless: true, revision: 7 })
  fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText(/headless mode/)).toBeVisible()
  expect(screen.getByRole('radio', { name: 'System browser' })).toBeChecked()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('keeps disable available when the configured driver disappears', async () => {
  const available = { builtin: false, system: false }
  vi.mocked(api.get).mockResolvedValueOnce({ ...status, enabled: true, available })
  vi.mocked(api.put).mockResolvedValueOnce({ ...status, revision: 5, available })
  render(<BrowserUseSettings />)
  expect(await screen.findByText(/unavailable on the current host/)).toBeVisible()
  expect(screen.getByRole('radio', { name: 'System browser' })).toBeDisabled()
  fireEvent.click(screen.getByRole('switch'))
  await waitFor(() => expect(screen.getByRole('switch')).not.toBeChecked())
  expect(screen.getByRole('switch')).toBeDisabled()
  expect(api.put).toHaveBeenCalledWith('/api/browser-use', expect.objectContaining({ enabled: false }))
})
