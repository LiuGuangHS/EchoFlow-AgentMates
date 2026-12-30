import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { endConnection } from '@/api/connectionLifetime'
import { settingsApi } from '@/api/settings'
import { useOpenTargetStore } from '@/stores/openTargetStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { GeneralSettings } from './GeneralSettings'
import { NetworkSettings } from './NetworkSettings'

const original = { aiRequestTimeoutMs: 60_000, proxy: { mode: 'manual' as const, url: 'http://alpha.invalid:8000' } }

function controls() {
  const input = screen.getByRole('spinbutton', { name: 'AI request timeout' })
  const section = input.closest('section')
  return {
    input,
    proxy: screen.getByLabelText('Proxy URL'),
    increase: screen.getByRole('button', { name: 'Increase by 30 seconds' }),
    decrease: screen.getByRole('button', { name: 'Decrease by 30 seconds' }),
    save: section ? within(section).getByRole('button', { name: 'Save' }) : screen.getAllByRole('button', { name: 'Save' })[0]!,
  }
}

describe.each([
  ['General', GeneralSettings],
  ['Network', NetworkSettings],
] as const)('network timeout in %s', (_, Panel) => {
  beforeEach(() => {
    const initial = useSettingsStore.getState()
    const targets = useOpenTargetStore.getState()
    const ui = useUIStore.getState()
    useOpenTargetStore.setState({ ensureTargets: async () => {} })
    useUIStore.setState({ addToast: vi.fn() })
    useSettingsStore.setState({
      locale: 'en', network: original, fetchOutputStyles: async () => {}, fetchAppMode: async () => {},
    })
    vi.spyOn(settingsApi, 'updateUser').mockResolvedValue({ ok: true })
    return () => {
      cleanup()
      useSettingsStore.setState(initial)
      useOpenTargetStore.setState(targets)
      useUIStore.setState(ui)
    }
  })

  afterEach(() => { vi.restoreAllMocks() })

  it('keeps invalid input visible and steps from the last valid seconds without submitting', async () => {
    await act(async () => { render(<Panel />) })
    const { input, save, increase, decrease } = controls()
    expect(input).toHaveAttribute('step', '1')
    expect(input).toHaveAttribute('min', '30')
    expect(input).toHaveAttribute('max', '2147483')
    fireEvent.change(input, { target: { value: '90' } })
    for (const value of ['60.5', '1e2', '29', '2147484', '']) {
      fireEvent.change(input, { target: { value } })
      fireEvent.blur(input)
      expect(input).toHaveProperty('value', value)
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(input).toHaveAccessibleDescription(screen.getByRole('alert').textContent!)
      expect(save).toBeDisabled()
    }
    fireEvent.click(increase)
    expect(input).toHaveValue(120)
    expect(input).toHaveAccessibleDescription(/Applies to provider requests/)
    fireEvent.change(input, { target: { value: '30' } })
    fireEvent.click(decrease)
    expect(input).toHaveValue(30)
    fireEvent.change(input, { target: { value: '2147483' } })
    fireEvent.click(increase)
    expect(input).toHaveValue(2147483)
    expect(save).toBeEnabled()
    expect(settingsApi.updateUser).not.toHaveBeenCalled()
  })

  it('preserves both fields on failure, retries explicitly and keeps edits made during the retry', async () => {
    const retry = Promise.withResolvers<{ ok: true }>()
    const update = vi.mocked(settingsApi.updateUser)
      .mockRejectedValueOnce(new Error('save declined'))
      .mockReturnValueOnce(retry.promise)
    render(<Panel />)
    const { input, proxy, save } = controls()
    const url = '  http://alpha.invalid:9000  '
    fireEvent.change(proxy, { target: { value: url } })
    fireEvent.change(input, { target: { value: '90' } })
    await act(async () => { fireEvent.click(save) })
    expect(useSettingsStore.getState().network).toEqual(original)
    expect(input).toHaveValue(90)
    expect(proxy).toHaveValue(url)
    expect(screen.getByRole('alert')).toHaveTextContent('save declined')
    expect(save).toHaveAccessibleDescription('save declined')
    expect(save).toBeEnabled()
    expect(update).toHaveBeenCalledOnce()
    fireEvent.click(save)
    expect(save).toBeDisabled()
    fireEvent.change(input, { target: { value: '120' } })
    fireEvent.change(proxy, { target: { value: 'http://alpha.invalid:9100' } })
    await act(async () => retry.resolve({ ok: true }))
    const network = { aiRequestTimeoutMs: 90_000, proxy: { mode: 'manual', url: url.trim() } }
    expect(update.mock.calls).toEqual([[{ network }], [{ network }]])
    expect(useSettingsStore.getState().network).toEqual(network)
    expect(input).toHaveValue(120)
    expect(proxy).toHaveValue('http://alpha.invalid:9100')
    expect(save).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(useUIStore.getState().addToast).toHaveBeenCalledOnce()
  })

  it('recovers a one-second keyboard step from invalid input and leaves IME candidates alone', async () => {
    await act(async () => { render(<Panel />) })
    const { input, increase, save } = controls()
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'ArrowUp', isComposing: true })
    expect(input).toHaveValue(null)
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(input).toHaveValue(61)
    fireEvent.change(input, { target: { value: '29' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input).toHaveValue(60)
    expect(save).toBeDisabled()
    expect(fireEvent.keyDown(increase, { key: 'Enter', repeat: true })).toBe(false)
    expect(settingsApi.updateUser).not.toHaveBeenCalled()
  })

  it('keeps edits made before a failed save returns, including the last valid step base', async () => {
    const first = Promise.withResolvers<{ ok: true }>()
    vi.mocked(settingsApi.updateUser).mockReturnValueOnce(first.promise)
    render(<Panel />)
    const { input, save, increase } = controls()
    fireEvent.change(input, { target: { value: '90' } })
    await act(async () => { fireEvent.click(save) })
    fireEvent.change(input, { target: { value: '120' } })
    fireEvent.change(input, { target: { value: '' } })
    await act(async () => first.reject(new Error('save failed')))
    expect(useSettingsStore.getState().network).toEqual(original)
    expect(input).toHaveValue(null)
    expect(save).toBeDisabled()
    fireEvent.click(increase)
    expect(input).toHaveValue(150)
    expect(save).toBeEnabled()
    expect(settingsApi.updateUser).toHaveBeenCalledOnce()
  })

  it('retires a dirty proxy and timeout immediately on connection change', async () => {
    await act(async () => { render(<Panel />) })
    const { input, proxy, save, increase } = controls()
    fireEvent.change(input, { target: { value: '97' } })
    fireEvent.change(proxy, { target: { value: 'http://alpha.invalid:9000' } })
    expect(save).toBeEnabled()
    const key = screen.getByLabelText('Tavily API key')
    const preflight = screen.getByRole(Panel === GeneralSettings ? 'switch' : 'checkbox', { name: 'Skip WebFetch domain preflight' })
    fireEvent.change(key, { target: { value: 'fixture-only' } })
    await act(async () => endConnection())
    expect(screen.queryByLabelText('Proxy URL')).toBeNull()
    expect(preflight).toBeDisabled()
    expect(key).toBeDisabled()
    expect(key).toHaveValue('')
    expect(input).toHaveValue(null)
    expect(input).toBeDisabled()
    expect(increase).toBeDisabled()
    expect(save).toBeDisabled()
    expect(settingsApi.updateUser).not.toHaveBeenCalled()
  })

  it('lets a new panel save on the same connection without a stale confirmation from the first one', async () => {
    const first = Promise.withResolvers<{ ok: true }>()
    const update = vi.mocked(settingsApi.updateUser).mockReturnValueOnce(first.promise)
    const view = render(<Panel />)
    const { input, save } = controls()
    fireEvent.change(input, { target: { value: '90' } })
    await act(async () => { fireEvent.click(save) })
    const Other = Panel === GeneralSettings ? NetworkSettings : GeneralSettings
    view.rerender(<Other />)
    const current = controls()
    expect(current.input).toHaveValue(90)
    fireEvent.change(current.input, { target: { value: '120' } })
    fireEvent.click(current.save)
    await act(async () => first.resolve({ ok: true }))
    expect(update.mock.calls.map(([patch]) => patch.network?.aiRequestTimeoutMs)).toEqual([90_000, 120_000])
    expect(current.input).toHaveValue(120)
    expect(current.save).toBeDisabled()
    expect(useSettingsStore.getState().network.aiRequestTimeoutMs).toBe(120_000)
    expect(useUIStore.getState().addToast).toHaveBeenCalledOnce()
  })
})
