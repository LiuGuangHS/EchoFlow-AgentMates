import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { browserHost } from '@/lib/desktopHost/browserHost'
import type { RemoteConnection, RemoteHostRequest, RemoteHostResult } from '@/lib/desktopHost/remoteHosts'
import { RemoteHostBoundary } from './RemoteHostBoundary'

vi.mock('@/i18n', () => ({ useTranslation: () => (key: string) => key }))

afterEach(() => {
  cleanup()
  delete window.desktopHost
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function fixture() {
  const previous = {
    generation: 1, revision: 1, activeId: 'a', profiles: [{ id: 'a', hostId: 'a', expiresAt: null, name: 'A', baseUrl: 'https://a.test' }],
  }
  let connection: RemoteConnection = { ...previous, error: 'offline' }
  let changed: (value: RemoteConnection) => void = () => {}
  const unsubscribe = vi.fn()
  const request = vi.fn(async (input: RemoteHostRequest): Promise<RemoteHostResult> => {
    if (input.action === 'switch') connection = { ...previous, generation: 3, activeId: input.id }
    return { connection }
  })
  window.desktopHost = {
    ...browserHost, isDesktop: true, kind: 'electron',
    remoteHosts: { request, onChange: async listener => { changed = listener; return unsubscribe } },
  }
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 48, width: 600, height: 480 } as DOMRect)
  return { request, unsubscribe, previous, change(next: RemoteConnection) { connection = next; changed(next) } }
}

it('reserves space for unscaled macOS window buttons when the remote workbench zooms', async () => {
  fixture()
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
  render(<RemoteHostBoundary>local shell</RemoteHostBoundary>)
  await screen.findByRole('alert')
  expect(document.querySelector('header')?.style.paddingLeft).toBe('calc(80px / var(--app-zoom, 1))')
})

it('does not enter the local shell until the user explicitly chooses local even when the remote is unreachable', async () => {
  const f = fixture()
  render(<RemoteHostBoundary><span>local shell</span></RemoteHostBoundary>)
  expect(screen.queryByText('local shell')).toBeNull()
  expect(await screen.findByRole('alert')).toHaveTextContent('remoteHost.offline')
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.switchLocal' }))
  expect(await screen.findByText('local shell')).toBeVisible()
  expect(f.request).toHaveBeenCalledWith({ action: 'switch', generation: 1, id: 'local' })
  act(() => f.change({ ...f.previous, error: 'expired' }))
  expect(screen.getByText('local shell')).toBeVisible()
})

it('removes the live view slot on expiry, dropping a previous generation that arrives after revocation', async () => {
  const f = fixture()
  const { unmount } = render(<RemoteHostBoundary>local shell</RemoteHostBoundary>)
  await screen.findByRole('alert')
  const connected = { ...f.previous, generation: 2, hello: { hostId: 'a' } } as RemoteConnection
  act(() => f.change(connected))
  await waitFor(() => expect(f.request).toHaveBeenCalledWith({
    action: 'bounds', id: 'a', generation: 2, bounds: { x: 0, y: 48, width: 600, height: 480 },
  }))
  act(() => f.change({ ...f.previous, generation: 3, error: 'expired' }))
  expect(f.request).toHaveBeenCalledWith({ action: 'bounds', id: 'a', generation: 2, bounds: null })
  act(() => f.change(connected))
  expect(screen.getByRole('alert')).toHaveTextContent('remoteHost.expired')
  unmount()
  await waitFor(() => expect(f.unsubscribe).toHaveBeenCalledOnce())
})

it('opens a trusted provider panel without starting authorization and restores the workspace on return', async () => {
  const host = fixture()
  render(<RemoteHostBoundary>local shell</RemoteHostBoundary>)
  await screen.findByRole('alert')
  const active = { ...host.previous, generation: 2, hello: { capabilities: { login: true } } } as RemoteConnection
  act(() => host.change(active))
  act(() => host.change({ ...active, revision: 2, loginPanel: 2 }))
  expect(screen.getAllByRole('button', { name: 'remoteHost.manualLogin' })).toHaveLength(4)
  expect(host.request).toHaveBeenLastCalledWith({ action: 'bounds', id: 'a', generation: 2, bounds: null })
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.workspace' }))
  expect(host.request).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'bounds', bounds: expect.any(Object) }))
  act(() => host.change({ ...active, revision: 3, loginPanel: 2 }))
  expect(screen.queryByText('remoteHost.manualLogin')).toBeNull()
})

it.each(['offline', 'originRejected'] as const)('keeps the new address and claim visible on %s mid-pairing', async error => {
  const host = fixture()
  const listeners = new Set<(value: RemoteConnection) => void>()
  const connected = {
    ...host.previous, generation: 2, hello: { hostId: 'a', capabilities: {}, diagnostics: {} },
  } as RemoteConnection
  const disconnected = { ...host.previous, generation: 3, revision: 2, error } as const
  let finish!: (reply: RemoteHostResult) => void
  window.desktopHost!.remoteHosts = {
    request: host.request,
    onChange: async listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  host.request.mockImplementation(async input => {
    if (input.action === 'pair') return new Promise(resolve => { finish = resolve })
    if (input.action === 'claim') return { connection: disconnected, pairing: 'approved' }
    return { connection: connected }
  })
  const { unmount } = render(<RemoteHostBoundary>local shell</RemoteHostBoundary>)
  fireEvent.click(await screen.findByRole('button', { name: 'remoteHost.manage' }))
  fireEvent.change(await screen.findByLabelText('remoteHost.name'), { target: { value: 'New' } })
  const link = 'https://b.test/remote#pair=' + 's'.repeat(43)
  fireEvent.change(screen.getByLabelText('remoteHost.pairLink'), { target: { value: link } })
  fireEvent.click(screen.getByRole('button', { name: 'publicAccess.requestPair' }))
  act(() => listeners.forEach(listener => listener(disconnected)))
  await act(async () => finish({ connection: disconnected, pairing: 'pending' }))
  expect(screen.getByText('publicAccess.phonePending')).toBeVisible()
  expect(screen.getByText('https://b.test')).toBeVisible()
  expect(screen.queryByDisplayValue(link)).toBeNull()
  expect(host.request).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'cancelPair' }))
  await waitFor(() => expect(host.request).toHaveBeenCalledWith(expect.objectContaining({ action: 'claim' })), { timeout: 2000 })
  await waitFor(() => expect(screen.getByLabelText('remoteHost.name')).toHaveValue(''))
  expect(host.request).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'switch' }))
  unmount()
  await waitFor(() => expect(listeners.size).toBe(0))
})

it('passes browser and H5 children through without reading a desktop profile', () => {
  render(<RemoteHostBoundary><span>browser shell</span></RemoteHostBoundary>)
  expect(screen.getByText('browser shell')).toBeVisible()
})

it('preserves local history and navigation state across remote views and a late same-session event', async () => {
  const f = fixture()
  const previous = { state: window.history.state, url: window.location.href }
  try {
    const state = { host: 'local', sessionId: 'same', scrollTop: 480 }
    window.history.replaceState(state, '', '/?sessionId=same#local')
    const length = window.history.length
    render(<RemoteHostBoundary>local shell</RemoteHostBoundary>)
    await screen.findByRole('alert')
    const first = { ...f.previous, generation: 2, hello: { hostId: 'a' } } as RemoteConnection
    act(() => f.change(first))
    await waitFor(() => expect(f.request).toHaveBeenCalledWith(expect.objectContaining({ action: 'bounds', id: 'a' })))
    fireEvent.click(screen.getByRole('button', { name: 'remoteHost.switchLocal' }))
    expect(await screen.findByText('local shell')).toBeVisible()
    act(() => f.change(first))
    expect(window.history.state).toEqual(state)
    expect(window.history.length).toBe(length)
    expect(window.location.search + window.location.hash).toBe('?sessionId=same#local')
    expect(screen.getByText('local shell')).toBeVisible()
  } finally {
    window.history.replaceState(previous.state, '', previous.url)
  }
})

it('keeps the current host visible when an old reconnect fails with the new snapshot', async () => {
  const f = fixture()
  render(<RemoteHostBoundary>local shell</RemoteHostBoundary>)
  await screen.findByRole('alert')
  let resolve!: (value: RemoteHostResult) => void
  f.request.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
  const current = {
    ...f.previous, generation: 3, revision: 5, activeId: 'b', hello: { hostId: 'b' },
  } as RemoteConnection
  act(() => f.change(current))
  await act(async () => resolve({ connection: current, error: 'failed' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(f.request).not.toHaveBeenCalledWith({ action: 'bounds', id: 'b', generation: 3, bounds: null })
})

it('ignores a failed startup read after a newer connection has already arrived', async () => {
  const f = fixture()
  let reject!: (error: Error) => void
  f.request.mockImplementationOnce(() => new Promise((_, failed) => { reject = failed }))
  render(<RemoteHostBoundary>local shell</RemoteHostBoundary>)
  await waitFor(() => expect(f.request).toHaveBeenCalledWith({ action: 'status' }))
  act(() => f.change({ ...f.previous, generation: 2, hello: { hostId: 'a' } } as RemoteConnection))
  await act(async () => reject(new Error('late read')))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(f.request).not.toHaveBeenCalledWith({ action: 'bounds', id: 'a', generation: 2, bounds: null })
})

it('keeps the negotiated workspace when a loading snapshot arrives late in the same generation', async () => {
  const f = fixture()
  render(<RemoteHostBoundary>local shell</RemoteHostBoundary>)
  await screen.findByRole('alert')
  const loading = { ...f.previous, generation: 2, revision: 2 }
  act(() => f.change({ ...loading, revision: 3, hello: { hostId: 'a' } } as RemoteConnection))
  await waitFor(() => expect(f.request).toHaveBeenCalledWith(expect.objectContaining({ action: 'bounds', id: 'a' })))
  act(() => f.change(loading))
  expect(f.request).not.toHaveBeenCalledWith({ action: 'bounds', id: 'a', generation: 2, bounds: null })
})
