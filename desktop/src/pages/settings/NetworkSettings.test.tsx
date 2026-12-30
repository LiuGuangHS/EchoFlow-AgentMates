import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { endConnection } from '@/api/connectionLifetime'
import { settingsApi } from '@/api/settings'
import * as phone from '@/lib/phoneWorkspace'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { NetworkSettings } from './NetworkSettings'

const original = {
  aiRequestTimeoutMs: 60_000,
  proxy: { mode: 'manual' as const, url: 'http://fixture:fake@proxy.invalid:8000' },
}

beforeEach(() => {
  const initial = useSettingsStore.getState()
  const ui = useUIStore.getState()
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  useUIStore.setState({ addToast: vi.fn() })
  useSettingsStore.setState({
    locale: 'en',
    network: original,
    networkPending: false,
    skipWebFetchPreflight: true,
    webSearch: { mode: 'tavily', tavilyApiKey: 'alpha-fixture' },
  })
  return () => {
    cleanup()
    useSettingsStore.setState(initial)
    useUIStore.setState(ui)
  }
})

afterEach(() => { vi.restoreAllMocks() })

function connectPhone(host: 'local' | 'lan' | 'remote', projectRoot?: string) {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.connected = true
  workspace.remote = host === 'remote'
  workspace.projectRoot = host === 'local' ? '/phone/project' : projectRoot
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
  vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
  return vi.spyOn(workspace, 'request').mockImplementation(async () => Response.json({ ok: true }))
}

describe('phone network settings', () => {
  it.each([
    ['lan', undefined],
    ['remote', undefined],
    ['remote', '/phone/project'],
  ] as const)('keeps the network editor off a paired %s host with project root %s', (host, projectRoot) => {
    const request = connectPhone(host, projectRoot)
    const { container } = render(<NetworkSettings />)
    expect(container).toBeEmptyDOMElement()
    expect(request).not.toHaveBeenCalled()
  })

  it('exposes only the local timeout and WebFetch controls and sends independent patches', async () => {
    const request = connectPhone('local')
    render(<NetworkSettings />)
    expect(screen.queryByText('Manual proxy')).toBeNull()
    expect(screen.queryByLabelText('Proxy URL')).toBeNull()
    expect(screen.queryByRole('group', { name: 'WebSearch' })).toBeNull()
    expect(document.querySelector('input[type="password"]')).toBeNull()
    const input = screen.getByRole('spinbutton', { name: 'AI request timeout' })
    const skip = screen.getByRole('checkbox', { name: 'Skip WebFetch domain preflight' })
    const save = screen.getByRole('button', { name: 'Save' })
    expect(input.closest('[data-setting-title]')).toHaveAttribute('data-setting-title', 'AI request timeout')
    expect(skip.closest('[data-setting-title]')).toHaveAttribute('data-setting-title', 'Skip WebFetch domain preflight')
    expect(input).toHaveClass('h-11')
    expect(save).toHaveClass('min-h-11')
    expect(save).toBeDisabled()
    const increase = screen.getByRole('button', { name: 'Increase by 30 seconds' })
    expect(increase).toHaveClass('min-h-11', 'w-11')
    fireEvent.click(increase)
    await act(async () => { fireEvent.click(save) })
    await act(async () => { fireEvent.click(skip) })
    expect(request.mock.calls.map(([method, path, , body]) => [method, path, body])).toEqual([
      ['PUT', '/api/settings/user', { network: { aiRequestTimeoutMs: 90_000 } }],
      ['PUT', '/api/settings/user', { skipWebFetchPreflight: false }],
    ])
    expect(useSettingsStore.getState().network).toEqual({ ...original, aiRequestTimeoutMs: 90_000 })
    expect(skip).not.toBeChecked()
    request.mockResolvedValueOnce(Response.json({ message: 'private host detail' }, { status: 403 }))
    await act(async () => { fireEvent.click(skip) })
    expect(skip).not.toBeChecked()
    expect(useUIStore.getState().addToast).toHaveBeenLastCalledWith({
      type: 'error', message: 'The action failed. Please retry.',
    })
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('validates seconds independently of a hidden manual proxy, locks a pending edit and allows an explicit retry', async () => {
    const first = Promise.withResolvers<Response>()
    const request = connectPhone('local').mockReturnValueOnce(first.promise)
    useSettingsStore.setState({ network: { ...original, proxy: { mode: 'manual', url: '' } } })
    render(<NetworkSettings />)
    const input = screen.getByRole('spinbutton', { name: 'AI request timeout' })
    const save = screen.getByRole('button', { name: 'Save' })
    const decrease = screen.getByRole('button', { name: 'Decrease by 30 seconds' })
    for (const value of ['29', '1e2', '60.5', '2147484', '']) {
      fireEvent.change(input, { target: { value } })
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(save).toBeDisabled()
    }
    fireEvent.click(decrease)
    expect(input).toHaveValue(30)
    expect(save).toBeEnabled()
    await act(async () => { fireEvent.click(save) })
    expect(input).toBeDisabled()
    expect(input).toHaveValue(30)
    expect(decrease).toBeDisabled()
    expect(save).toBeDisabled()
    await act(async () => first.resolve(Response.json({ message: 'private host detail' }, { status: 403 })))
    expect(screen.getByRole('alert')).toHaveTextContent('The action failed. Please retry.')
    expect(save).toHaveAccessibleDescription('The action failed. Please retry.')
    expect(input).toBeEnabled()
    expect(input).toHaveValue(30)
    expect(request).toHaveBeenCalledOnce()
    request.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await act(async () => { fireEvent.click(save) })
    expect(request.mock.calls.map(([, , , body]) => body)).toEqual([
      { network: { aiRequestTimeoutMs: 30_000 } },
      { network: { aiRequestTimeoutMs: 30_000 } },
    ])
    expect(screen.queryByRole('alert')).toBeNull()
    expect(save).toBeDisabled()
    expect(useSettingsStore.getState().network.aiRequestTimeoutMs).toBe(30_000)
  })

  it.each([200, 403])('ignores a late %i receipt after the replacement host starts editing', async status => {
    const first = Promise.withResolvers<Response>()
    const request = connectPhone('local').mockReturnValueOnce(first.promise)
    render(<NetworkSettings />)
    const input = screen.getByRole('spinbutton', { name: 'AI request timeout' })
    const save = screen.getByRole('button', { name: 'Save' })
    const skip = screen.getByRole('checkbox', { name: 'Skip WebFetch domain preflight' })
    fireEvent.change(input, { target: { value: '90' } })
    await act(async () => { fireEvent.click(save) })
    await act(async () => endConnection())
    expect(input).toHaveValue(null)
    expect(input).toBeDisabled()
    expect(skip).toBeDisabled()
    expect(save).toBeDisabled()
    const replacement = { aiRequestTimeoutMs: 120_000, proxy: { mode: 'direct' as const, url: '' } }
    act(() => useSettingsStore.setState({ network: replacement, networkPending: false, skipWebFetchPreflight: false }))
    expect(input).toHaveValue(120)
    fireEvent.change(input, { target: { value: '150' } })
    await act(async () => first.resolve(Response.json({ ok: status === 200 }, { status })))
    expect(useSettingsStore.getState().network).toEqual(replacement)
    expect(input).toHaveValue(150)
    expect(skip).not.toBeChecked()
    expect(save).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledOnce()
  })
})

describe('desktop WebSearch draft', () => {
  it('saves a proxy without rounding a legacy timeout or dropping an independent search edit', async () => {
    const first = Promise.withResolvers<{ ok: true }>()
    const update = vi.spyOn(settingsApi, 'updateUser').mockReturnValueOnce(first.promise)
    useSettingsStore.setState({ network: { ...original, aiRequestTimeoutMs: 60_501 } })
    render(<NetworkSettings />)
    const key = screen.getByLabelText('Tavily API key')
    const url = 'http://fixture:fake@proxy.invalid:9100'
    const [saveNetwork, saveSearch] = screen.getAllByRole('button', { name: 'Save' })
    fireEvent.change(screen.getByLabelText('Proxy URL'), { target: { value: url } })
    await act(async () => { fireEvent.click(saveNetwork!) })
    fireEvent.change(key, { target: { value: 'independent-draft' } })
    await act(async () => first.resolve({ ok: true }))
    expect(update).toHaveBeenCalledExactlyOnceWith({
      network: { aiRequestTimeoutMs: 60_501, proxy: { mode: 'manual', url } },
    })
    expect(key).toHaveValue('independent-draft')
    expect(saveSearch).toBeEnabled()
    expect(saveNetwork).toBeDisabled()
  })

  it('keeps a replacement host’s credentials when an earlier WebSearch save fails late', async () => {
    const first = Promise.withResolvers<{ ok: true }>()
    const update = vi.spyOn(settingsApi, 'updateUser').mockReturnValueOnce(first.promise)
    render(<NetworkSettings />)
    const key = screen.getByLabelText('Tavily API key')
    const save = screen.getAllByRole('button', { name: 'Save' })[1]!
    fireEvent.change(key, { target: { value: 'alpha-draft' } })
    await act(async () => { fireEvent.click(save) })
    expect(update).toHaveBeenCalledOnce()
    await act(async () => endConnection())
    const webSearch = { mode: 'brave' as const, tavilyApiKey: 'beta-fixture' }
    act(() => useSettingsStore.setState({ networkPending: false, webSearch }))
    await act(async () => first.reject(new Error('old host rejected the update')))
    expect(useSettingsStore.getState().webSearch).toEqual(webSearch)
    expect(key).toHaveValue('beta-fixture')
    expect(save).toBeDisabled()
    expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
  })

  it('retains edited fields across a refresh and a rejected save while taking untouched fields from the host', async () => {
    const first = Promise.withResolvers<{ ok: true }>()
    const update = vi.spyOn(settingsApi, 'updateUser').mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true })
    render(<NetworkSettings />)
    const key = screen.getByLabelText('Tavily API key')
    const brave = screen.getByLabelText('Brave Search API key')
    const save = screen.getAllByRole('button', { name: 'Save' })[1]!
    fireEvent.change(key, { target: { value: 'first-draft' } })
    act(() => useSettingsStore.setState({ webSearch: { mode: 'tavily', braveApiKey: 'refreshed-fixture' } }))
    expect(key).toHaveValue('first-draft')
    expect(brave).toHaveValue('refreshed-fixture')
    await act(async () => { fireEvent.click(save) })
    fireEvent.change(key, { target: { value: 'second-draft' } })
    await act(async () => first.reject(new Error('rejected')))
    expect(key).toHaveValue('second-draft')
    expect(save).toBeEnabled()
    await act(async () => { fireEvent.click(save) })
    expect(update).toHaveBeenLastCalledWith({
      webSearch: { mode: 'tavily', tavilyApiKey: 'second-draft', braveApiKey: 'refreshed-fixture', deepseekApiKey: '' },
    })
    expect(save).toBeDisabled()
    act(() => useSettingsStore.setState({ webSearch: { mode: 'auto', tavilyApiKey: 'latest-fixture' } }))
    expect(key).toHaveValue('latest-fixture')
  })
})
