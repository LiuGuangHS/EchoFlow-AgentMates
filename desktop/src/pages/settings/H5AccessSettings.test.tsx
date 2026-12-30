import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { endConnection } from '@/api/connectionLifetime'
import { h5AccessApi, type H5AccessSettings as AccessSettings } from '@/api/h5Access'
import { useSettingsStore } from '@/stores/settingsStore'
import { H5AccessSettings } from './H5AccessSettings'

vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,fixture' } }))

const saved: AccessSettings = {
  enabled: true,
  token: 'fixture-original',
  tokenPreview: 'orig…',
  allowedOrigins: [],
  publicBaseUrl: 'http://192.168.1.10:3456',
  fixedPort: null,
  disconnectGraceSeconds: 30,
}

describe('H5 advanced settings', () => {
  beforeEach(async () => {
    useSettingsStore.setState({ locale: 'en', h5Access: saved })
    vi.spyOn(h5AccessApi, 'get').mockResolvedValue({ settings: saved })
    render(<H5AccessSettings />)
    fireEvent.click(screen.getByText('Advanced connection settings'))
    await screen.findByAltText('H5 access QR code')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  })

  it('links each connection tab to its own mounted panel while switching visibility', () => {
    const local = screen.getByRole('tab', { name: 'Same Wi-Fi' })
    const remote = screen.getByRole('tab', { name: 'Away from home' })
    const localPanel = screen.getByRole('tabpanel', { name: 'Same Wi-Fi' })
    expect(localPanel).toContainElement(screen.getByLabelText('Fixed port'))
    expect(local).toHaveAttribute('aria-controls', localPanel.id)
    expect(localPanel).toHaveAttribute('aria-labelledby', local.id)
    const remotePanel = document.getElementById(remote.getAttribute('aria-controls')!)
    expect(remotePanel).toHaveAttribute('role', 'tabpanel')
    expect(remotePanel).toHaveAttribute('aria-labelledby', remote.id)
    expect(remotePanel).not.toBeVisible()
    fireEvent.click(remote)
    expect(screen.getByRole('tabpanel', { name: 'Away from home' })).toBe(remotePanel)
    expect(document.getElementById(local.getAttribute('aria-controls')!)).toBe(localPanel)
    expect(localPanel).not.toBeVisible()
  })

  it('retains advanced drafts across token regeneration and submits the refreshed untouched host', async () => {
    const refreshed = { ...saved, token: 'fixture-new', tokenPreview: 'new…', publicBaseUrl: 'http://192.168.1.20:4567' }
    vi.spyOn(h5AccessApi, 'regenerate').mockResolvedValue({ token: refreshed.token, settings: refreshed })
    const update = vi.spyOn(h5AccessApi, 'update').mockResolvedValue({
      settings: { ...refreshed, fixedPort: 28670, disconnectGraceSeconds: 600 },
    })
    const port = screen.getByLabelText('Fixed port')
    const grace = screen.getByLabelText('Disconnect grace (sec)')
    fireEvent.change(port, { target: { value: '28670' } })
    fireEvent.change(grace, { target: { value: '600' } })
    fireEvent.click(screen.getByRole('button', { name: 'Show token' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Regenerate token' })) })
    expect(screen.getByRole('button', { name: 'Show token' })).toBeEnabled()
    expect(screen.getByLabelText('Access host / IP')).toHaveValue('192.168.1.20')
    expect(port).toHaveValue('28670')
    expect(grace).toHaveValue('600')
    const save = screen.getByRole('button', { name: 'Save H5 settings' })
    await act(async () => { fireEvent.click(save) })
    expect(update).toHaveBeenCalledExactlyOnceWith({
      publicBaseUrl: refreshed.publicBaseUrl,
      fixedPort: 28670,
      disconnectGraceSeconds: 600,
    })
    expect(save).toBeDisabled()
    act(() => useSettingsStore.setState({ h5Access: { ...refreshed, disconnectGraceSeconds: 90 } }))
    expect(grace).toHaveValue('90')
  })

  it('keeps validation attached to the field and resets unsaved values on a connection change', () => {
    const port = screen.getByRole('textbox', { name: 'Fixed port' })
    const grace = screen.getByRole('textbox', { name: 'Disconnect grace (sec)' })
    fireEvent.change(port, { target: { value: '8' } })
    fireEvent.change(grace, { target: { value: '300' } })
    expect(port).toHaveAccessibleDescription(/Without a fixed port.*Port must be a browser-safe integer/)
    expect(grace).toHaveAccessibleDescription(/When a phone locks/)
    expect(screen.getByRole('alert')).toHaveTextContent(/browser-safe integer/)
    expect(screen.getByRole('button', { name: 'Save H5 settings' })).toBeDisabled()
    act(() => endConnection())
    expect(screen.getByLabelText('Fixed port')).toHaveValue('')
    expect(screen.getByLabelText('Disconnect grace (sec)')).toHaveValue('30')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('preserves newer input while a previous save completes', async () => {
    let finish!: () => void
    vi.spyOn(h5AccessApi, 'update').mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ settings: { ...saved, disconnectGraceSeconds: 90 } })
    }))
    const grace = screen.getByLabelText('Disconnect grace (sec)')
    fireEvent.change(grace, { target: { value: '90' } })
    const save = screen.getByRole('button', { name: 'Save H5 settings' })
    fireEvent.click(save)
    fireEvent.change(grace, { target: { value: '120' } })
    await act(async () => finish())
    expect(grace).toHaveValue('120')
    expect(save).toBeEnabled()
  })
})
