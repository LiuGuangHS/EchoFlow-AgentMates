import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_STORAGE_KEY_MAP } from '../../../../src/shared/brandCompatibility'
import { endConnection } from '../../api/connectionLifetime'
import { H5_SERVER_URL_STORAGE_KEY, H5_TOKEN_STORAGE_KEY } from '../../lib/desktopRuntime'
import {
  isMobileH5Available,
  MOBILE_H5_MARKER_PATH,
  phoneAppCanAuthenticate,
  servesItsOwnServer,
  useMobileH5Handoff,
} from './mobileH5Handoff'

function marker(body: unknown, { ok = true, type = 'application/json; charset=utf-8' } = {}) {
  return vi.fn(async () => ({
    ok,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? type : null) },
    json: async () => body,
  }))
}

describe('isMobileH5Available', () => {
  it('trusts only the marker the phone build writes', async () => {
    const fetchMarker = marker({ app: 'agentmates-mobile', version: '0.1.2' })
    expect(await isMobileH5Available(fetchMarker)).toBe(true)
    expect(fetchMarker).toHaveBeenCalledWith(MOBILE_H5_MARKER_PATH, { cache: 'no-store', credentials: 'same-origin' })
  })

  it('treats a dev server index page, a 404 or another JSON as no phone build', async () => {
    expect(await isMobileH5Available(marker('<!doctype html>', { type: 'text/html' }))).toBe(false)
    expect(await isMobileH5Available(marker({ app: 'agentmates-mobile' }, { ok: false }))).toBe(false)
    expect(await isMobileH5Available(marker({ app: 'something-else' }))).toBe(false)
    expect(await isMobileH5Available(vi.fn(async () => { throw new TypeError('offline') }))).toBe(false)
  })
})

describe('servesItsOwnServer', () => {
  it('hands off only when the page and its API are the same computer', () => {
    expect(servesItsOwnServer('http://192.168.1.8:3456', 'http://192.168.1.8:3456')).toBe(true)
    expect(servesItsOwnServer('http://192.168.1.8:3456/', 'http://192.168.1.8:3456')).toBe(true)
    expect(servesItsOwnServer('http://192.168.1.8:3456///', 'http://192.168.1.8:3456')).toBe(true)
    expect(servesItsOwnServer('http://192.168.1.9:3456', 'http://192.168.1.8:3456')).toBe(false)
    expect(servesItsOwnServer('not a url', 'http://192.168.1.8:3456')).toBe(false)
  })
})

describe('phoneAppCanAuthenticate', () => {
  const pageOrigin = 'http://192.168.1.8:3456'

  it.each([
    pageOrigin + '/other/', pageOrigin + '/%2F', pageOrigin + '?base=other', pageOrigin + '#other',
    pageOrigin.replace('://', '://user@'), 'blob:' + pageOrigin + '/', 'http://192.168.1.8:3457',
  ])('requires both the active and the stored base to be the root, rejecting %s', serverUrl => {
    expect.soft(servesItsOwnServer(serverUrl, pageOrigin)).toBe(false)
    expect(phoneAppCanAuthenticate({
      storagePersistent: true, authToken: 'paired', stored: { serverUrl, token: 'paired' }, pageOrigin,
    })).toBe(false)
  })

  it('keeps the cookie or loopback role when the next page would read a local bearer', () => {
    for (const serverUrl of [pageOrigin, pageOrigin + '/other']) {
      expect(phoneAppCanAuthenticate({
        storagePersistent: true, authToken: null, stored: { serverUrl, token: 'paired' }, pageOrigin,
      })).toBe(false)
    }
  })

  it('checks the address hidden by /remote without reading the bearer or reviving a retired pair', () => {
    const storage = window.localStorage
    const marker = CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + H5_TOKEN_STORAGE_KEY
    const read = vi.spyOn(Storage.prototype, 'getItem')
    const allowed = () => phoneAppCanAuthenticate({
      storagePersistent: true, authToken: null, stored: { serverUrl: null, token: null }, pageOrigin,
    })
    try {
      storage.setItem(LEGACY_STORAGE_KEY_MAP.h5ServerUrl, pageOrigin + '/other')
      storage.setItem(LEGACY_STORAGE_KEY_MAP.h5Token, 'old')
      expect(allowed()).toBe(false)
      storage.setItem(marker, '1')
      expect(allowed()).toBe(true)
      storage.setItem(H5_SERVER_URL_STORAGE_KEY, pageOrigin)
      storage.setItem(H5_TOKEN_STORAGE_KEY, 'new')
      expect(allowed()).toBe(false)
      storage.setItem(H5_SERVER_URL_STORAGE_KEY, 'http://192.168.1.9:3456')
      expect(allowed()).toBe(true)
      expect(read).not.toHaveBeenCalledWith(H5_TOKEN_STORAGE_KEY)
      expect(read).not.toHaveBeenCalledWith(LEGACY_STORAGE_KEY_MAP.h5Token)
    } finally {
      read.mockRestore()
      for (const key of [marker, H5_SERVER_URL_STORAGE_KEY, H5_TOKEN_STORAGE_KEY, LEGACY_STORAGE_KEY_MAP.h5ServerUrl, LEGACY_STORAGE_KEY_MAP.h5Token]) {
        storage.removeItem(key)
      }
    }
  })

  it('stays on the current entry if the token would be rejected by the phone page', () => {
    expect(phoneAppCanAuthenticate({
      storagePersistent: true, authToken: 'bad token', stored: { serverUrl: pageOrigin, token: 'bad token' }, pageOrigin,
    })).toBe(false)
  })

  it('requires the LAN token to be readable from this origin\'s storage', () => {
    expect(phoneAppCanAuthenticate({
      storagePersistent: true,
      authToken: 'h5_token',
      stored: { serverUrl: 'http://192.168.1.8:3456', token: 'h5_token' },
      pageOrigin,
    })).toBe(true)
    // Storage blocked or full: the token only lives in this page's memory.
    expect(phoneAppCanAuthenticate({ storagePersistent: true, authToken: 'h5_token', stored: { serverUrl: null, token: null }, pageOrigin })).toBe(false)
    // An older token, or one paired with another server.
    expect(phoneAppCanAuthenticate({
      storagePersistent: true,
      authToken: 'h5_token',
      stored: { serverUrl: 'http://192.168.1.8:3456', token: 'h5_old' },
      pageOrigin,
    })).toBe(false)
    expect(phoneAppCanAuthenticate({
      storagePersistent: true,
      authToken: 'h5_token',
      stored: { serverUrl: 'http://192.168.1.9:3456', token: 'h5_token' },
      pageOrigin,
    })).toBe(false)
  })

  it('needs nothing stored for the remote device cookie or a loopback page', () => {
    expect(phoneAppCanAuthenticate({ storagePersistent: true, authToken: null, stored: { serverUrl: null, token: null }, pageOrigin })).toBe(true)
  })

  it('never hands over from a browser that denied web storage, whatever this page holds in memory', () => {
    // index.html swapped in an in-memory storage: the token reads back here, but the phone app is a new page.
    const stored = { serverUrl: 'http://192.168.1.8:3456', token: 'h5_token' }
    expect(phoneAppCanAuthenticate({ storagePersistent: false, authToken: 'h5_token', stored, pageOrigin })).toBe(false)
    expect(phoneAppCanAuthenticate({ storagePersistent: false, authToken: null, stored, pageOrigin })).toBe(false)
  })
})

describe('useMobileH5Handoff', () => {
  const origin = window.location.origin
  const serverUrl = () => origin

  it('leaves for the phone app once the connection is ready and the build is there', async () => {
    const leave = vi.fn()
    const available = vi.fn(async () => true)
    const { result, rerender } = renderHook(
      ({ ready }) => useMobileH5Handoff({ ready, eligible: () => true, serverUrl, available, leave }),
      { initialProps: { ready: false } },
    )
    // Not before the H5 token page or remote pairing has finished.
    expect(available).not.toHaveBeenCalled()
    rerender({ ready: true })
    await waitFor(() => expect(result.current).toBe('leaving'))
    expect(leave).toHaveBeenCalledTimes(1)
  })

  it('decides once: a desktop window narrowed later stays in this app', async () => {
    const leave = vi.fn()
    const available = vi.fn(async () => true)
    let phoneLayout = false
    // Fresh callbacks on every render, as AppShell passes them.
    const { result, rerender } = renderHook(() =>
      useMobileH5Handoff({
        ready: true,
        eligible: () => phoneLayout,
        serverUrl: () => origin,
        available: () => available(),
        leave: () => leave(),
      }),
    )
    await waitFor(() => expect(result.current).toBe('unavailable'))
    // The window is dragged below the phone breakpoint mid-use.
    phoneLayout = true
    rerender()
    rerender()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(result.current).toBe('unavailable')
    expect(available).not.toHaveBeenCalled()
    expect(leave).not.toHaveBeenCalled()
  })

  it('keeps the built-in phone shell when the phone app is not served', async () => {
    const leave = vi.fn()
    const { result } = renderHook(() =>
      useMobileH5Handoff({ ready: true, eligible: () => true, serverUrl, available: async () => false, leave }),
    )
    await waitFor(() => expect(result.current).toBe('unavailable'))
    expect(leave).not.toHaveBeenCalled()
  })

  it('never leaves a page that talks to a different server', async () => {
    const leave = vi.fn()
    const available = vi.fn(async () => true)
    const { result } = renderHook(() =>
      useMobileH5Handoff({ ready: true, eligible: () => true, serverUrl: () => 'http://10.0.0.2:3456', available, leave }),
    )
    await waitFor(() => expect(result.current).toBe('unavailable'))
    expect(available).not.toHaveBeenCalled()
    expect(leave).not.toHaveBeenCalled()
  })

  it('keeps a subpath on the built-in shell without even probing the root phone app', async () => {
    const leave = vi.fn()
    const available = vi.fn(async () => true)
    const { result } = renderHook(() =>
      useMobileH5Handoff({ ready: true, eligible: () => true, serverUrl: () => origin + '/other', available, leave }),
    )
    await waitFor(() => expect(result.current).toBe('unavailable'))
    expect(available).not.toHaveBeenCalled()
    expect(leave).not.toHaveBeenCalled()
  })

  it.each(['base', 'pairing', 'reconnect', 'unmount', 'not ready'])('discards a late phone marker after %s', async change => {
    let release!: (ok: boolean) => void
    const pending = new Promise<boolean>(resolve => { release = resolve })
    const leave = vi.fn()
    const available = vi.fn(() => pending)
    const initialProps = { url: origin, allowed: true, ready: true }
    const { result, rerender, unmount } = renderHook(
      ({ url, allowed, ready }) => useMobileH5Handoff({
        ready, eligible: () => allowed, serverUrl: () => url, available, leave,
      }),
      { initialProps },
    )
    expect(available).toHaveBeenCalledTimes(1)
    if (change === 'base') rerender({ ...initialProps, url: origin + '/other' })
    if (change === 'pairing') rerender({ ...initialProps, allowed: false })
    if (change === 'reconnect') endConnection()
    if (change === 'unmount') unmount()
    if (change === 'not ready') rerender({ ...initialProps, ready: false })
    await act(async () => release(true))
    expect(leave).not.toHaveBeenCalled()
    if (change !== 'unmount') expect(result.current).toBe('unavailable')
  })
})
