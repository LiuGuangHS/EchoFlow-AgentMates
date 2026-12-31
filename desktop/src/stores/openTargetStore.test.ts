import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OpenTargetList } from '../api/openTargets'

const apiMocks = vi.hoisted(() => ({
  list: vi.fn(),
  listForPath: vi.fn(),
  open: vi.fn(),
}))

vi.mock('../api/openTargets', () => ({
  openTargetsApi: apiMocks,
}))

function listing(id: string): OpenTargetList {
  return {
    platform: 'darwin',
    targets: [{ id, kind: 'ide', label: id, icon: 'vscode', platform: 'darwin' }],
    primaryTargetId: id, cachedAt: 1, ttlMs: 60_000,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept
    reject = decline
  })
  return { promise, resolve, reject }
}

describe('openTargetStore', () => {
  beforeEach(async () => {
    localStorage.clear()
    vi.resetModules()
    apiMocks.list.mockReset()
    apiMocks.listForPath.mockReset()
    apiMocks.open.mockReset()
  })

  it('opens the current project through the real desktop client after late discovery from another host', async () => {
    const { browserHost } = await import('../lib/desktopHost/browserHost')
    const { getBaseUrl, getAuthToken, setApiConnection } = await import('../api/client')
    const { openTargetsApi } = await vi.importActual<typeof import('../api/openTargets')>('../api/openTargets')
    apiMocks.list.mockImplementation(openTargetsApi.list)
    apiMocks.open.mockImplementation(openTargetsApi.open)
    const { OpenProjectMenu } = await import('../components/layout/OpenProjectMenu')
    const previousHost = window.desktopHost
    const previousUrl = getBaseUrl()
    const previousToken = getAuthToken()
    const first = deferred<Response>()
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === 'https://a.invalid/api/open-targets') return first.promise
      if (url === 'https://b.invalid/api/open-targets') return Response.json(listing('B'))
      if (url === 'https://b.invalid/api/open-targets/open' && init?.method === 'POST') {
        return Response.json({ ok: true, targetId: 'B', path: '/fake/b' })
      }
      throw new Error('Unexpected target request')
    })
    try {
      window.desktopHost = { ...browserHost, kind: 'electron', isDesktop: true }
      setApiConnection('https://a.invalid', null, true)
      const view = render(createElement(OpenProjectMenu, { path: '/fake/a' }))
      expect(fetch).toHaveBeenCalledOnce()
      await act(async () => { setApiConnection('https://b.invalid', null, true) })
      view.rerender(createElement(OpenProjectMenu, { path: '/fake/b' }))
      await act(async () => { first.resolve(Response.json(listing('A'))) })
      const button = view.getByRole('button')
      await act(async () => { fireEvent.click(button) })
      expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([
        ['https://b.invalid/api/open-targets/open', expect.objectContaining({
          body: JSON.stringify({ targetId: 'B', path: '/fake/b' }),
        })],
      ])
      expect(button.getAttribute('aria-label')).toContain('B')
      expect(fetch).toHaveBeenCalledTimes(3)
    } finally {
      cleanup()
      first.resolve(Response.json(listing('A')))
      setApiConnection(previousUrl, previousToken, true)
      if (previousHost) window.desktopHost = previousHost
      else Reflect.deleteProperty(window, 'desktopHost')
      fetch.mockRestore()
    }
  })

  it('waits for the shared discovery and retries after a failed refresh inside the TTL', async () => {
    const { useOpenTargetStore: store } = await import('./openTargetStore')
    const first = deferred<OpenTargetList>()
    apiMocks.list.mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(listing('retry'))
    const started = store.getState().ensureTargets()
    const joined = store.getState().ensureTargets().then(() => store.getState().primaryTargetId)
    await Promise.resolve()
    first.resolve(listing('first'))
    await started
    expect(await joined).toBe('first')
    expect(apiMocks.list).toHaveBeenCalledOnce()
    await store.getState().refreshTargets()
    expect(store.getState()).toMatchObject({ primaryTargetId: 'first', loading: false, error: 'offline' })
    await store.getState().ensureTargets()
    expect(store.getState()).toMatchObject({ primaryTargetId: 'retry', error: null })
  })

  it('waits for the current discovery when a reload supersedes a shared request', async () => {
    const { useOpenTargetStore: store } = await import('./openTargetStore')
    const first = deferred<OpenTargetList>()
    const next = deferred<OpenTargetList>()
    apiMocks.list.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
    const stale = store.getState().refreshTargets()
    const joined = store.getState().ensureTargets().then(() => store.getState().primaryTargetId)
    const current = store.getState().refreshTargets()
    await act(async () => {
      first.resolve(listing('old'))
      await stale
    })
    expect(store.getState()).toMatchObject({ loading: true, primaryTargetId: null })
    next.resolve(listing('latest'))
    await current
    expect(await joined).toBe('latest')
    expect(apiMocks.list).toHaveBeenCalledTimes(2)
  })

  it('releases discovery waiters on disconnect before the retired request completes', async () => {
    const { useOpenTargetStore: store } = await import('./openTargetStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const first = deferred<OpenTargetList>()
    apiMocks.list.mockReturnValueOnce(first.promise)
    const pending = store.getState().ensureTargets()
    endConnection()
    await pending
    expect(store.getState()).toMatchObject({ loading: false, targets: [], error: null })
    first.resolve(listing('old'))
    await first.promise
    expect(store.getState().targets).toEqual([])
  })

  it.each(['success', 'failure'])('ignores an older same-host refresh %s', async outcome => {
    const { useOpenTargetStore: store } = await import('./openTargetStore')
    const first = deferred<OpenTargetList>()
    apiMocks.list.mockReturnValueOnce(first.promise).mockResolvedValueOnce(listing('latest'))
    const stale = store.getState().refreshTargets()
    await store.getState().refreshTargets()
    if (outcome === 'failure') first.reject(new Error('old failure'))
    else first.resolve(listing('old'))
    await stale
    expect(store.getState()).toMatchObject({ primaryTargetId: 'latest', loading: false, error: null })
  })

  it('retires cached actions and transient choices across reconnects but preserves the editor preference', async () => {
    const { useOpenTargetStore: store } = await import('./openTargetStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const original = store.getState()
    apiMocks.list.mockResolvedValueOnce(listing('A')).mockResolvedValueOnce(listing('new'))
    original.setEditorTargetId('preferred')
    await original.ensureTargets()
    await original.openTarget('A', '/a')
    endConnection()
    endConnection()
    expect(store.getState()).toMatchObject({
      targets: [], platform: null, primaryTargetId: null, lastSuccessfulTargetId: null,
      fetchedAt: 0, error: null, loading: false, editorTargetId: 'preferred',
    })
    await original.ensureTargets()
    await original.refreshTargets()
    await expect(original.openTarget('A', '/a')).rejects.toMatchObject({ name: 'AbortError' })
    await expect(original.getTargetsForPath('/a')).rejects.toMatchObject({ name: 'AbortError' })
    expect(apiMocks.open).toHaveBeenCalledOnce()
    expect(apiMocks.listForPath).not.toHaveBeenCalled()
    expect(apiMocks.list).toHaveBeenCalledOnce()
    await store.getState().ensureTargets()
    expect(store.getState().primaryTargetId).toBe('new')
  })

  it.each(['success', 'failure'])('leaves the new connection alone on late list and open %s', async outcome => {
    const { useOpenTargetStore: store } = await import('./openTargetStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const first = deferred<OpenTargetList>()
    const next = deferred<OpenTargetList>()
    const opening = deferred<void>()
    const file = deferred<OpenTargetList>()
    apiMocks.list.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
    apiMocks.open.mockReturnValueOnce(opening.promise)
    apiMocks.listForPath.mockReturnValueOnce(file.promise)
    const staleList = store.getState().refreshTargets()
    const staleOpen = store.getState().openTarget('A', '/a')
    const stalePath = store.getState().getTargetsForPath('/a/file')
    endConnection()
    const current = store.getState().ensureTargets()
    expect(apiMocks.list).toHaveBeenCalledTimes(2)
    const error = new Error('A offline')
    if (outcome === 'failure') {
      first.reject(error)
      opening.reject(error)
      await expect(staleOpen).rejects.toBe(error)
    } else {
      first.resolve(listing('A'))
      opening.resolve()
      await staleOpen
    }
    await staleList
    file.resolve(listing('A'))
    await expect(stalePath).rejects.toMatchObject({ name: 'AbortError' })
    expect(apiMocks.list).toHaveBeenCalledTimes(2)
    expect(store.getState()).toMatchObject({ loading: true, targets: [], error: null, lastSuccessfulTargetId: null })
    next.resolve(listing('B'))
    await current
    expect(store.getState()).toMatchObject({ loading: false, primaryTargetId: 'B' })
  })

  it.each(['success', 'failure'])('keeps the latest successful choice when an earlier open ends in %s', async outcome => {
    const { useOpenTargetStore: store } = await import('./openTargetStore')
    const prior = deferred<void>()
    apiMocks.open.mockReturnValueOnce(prior.promise).mockResolvedValueOnce({ ok: true })
    const older = store.getState().openTarget('first', '/a')
    await store.getState().openTarget('second', '/a')
    if (outcome === 'failure') {
      const error = new Error('first failed')
      prior.reject(error)
      await expect(older).rejects.toBe(error)
    } else {
      prior.resolve()
      await older
    }
    expect(apiMocks.list).not.toHaveBeenCalled()
    expect(store.getState()).toMatchObject({ primaryTargetId: 'second', lastSuccessfulTargetId: 'second', error: null })
  })

  it('keeps the opening error after a failed recovery and allows another discovery', async () => {
    const { useOpenTargetStore: store } = await import('./openTargetStore')
    const failure = new Error('open failed')
    apiMocks.open.mockRejectedValueOnce(failure)
    apiMocks.list.mockRejectedValueOnce(new Error('list failed')).mockResolvedValueOnce(listing('retry'))
    await expect(store.getState().openTarget('first', '/a')).rejects.toBe(failure)
    expect(store.getState()).toMatchObject({ error: 'open failed', loading: false })
    await store.getState().ensureTargets()
    expect(store.getState()).toMatchObject({ primaryTargetId: 'retry', error: null, loading: false })
  })

  it.each(['success', 'failure'])('keeps a successful retry when a prior recovery ends in %s', async outcome => {
    const { useOpenTargetStore: store } = await import('./openTargetStore')
    const failure = new Error('first failed')
    const recovery = deferred<OpenTargetList>()
    apiMocks.open.mockRejectedValueOnce(failure).mockResolvedValueOnce({ ok: true })
    apiMocks.list.mockReturnValueOnce(recovery.promise)
    const first = store.getState().openTarget('first', '/a')
    await Promise.resolve()
    expect(apiMocks.list).toHaveBeenCalledOnce()
    await store.getState().openTarget('second', '/a')
    if (outcome === 'failure') recovery.reject(new Error('old refresh failed'))
    else recovery.resolve(listing('first'))
    await expect(first).rejects.toBe(failure)
    expect(store.getState()).toMatchObject({
      primaryTargetId: 'second', lastSuccessfulTargetId: 'second', error: null, loading: false,
    })
  })

  it('refreshes after a failed open without writing the failure into a reconnected host', async () => {
    const { useOpenTargetStore: store } = await import('./openTargetStore')
    const { endConnection } = await import('../api/connectionLifetime')
    const failure = new Error('open failed')
    const recovery = deferred<OpenTargetList>()
    apiMocks.open.mockRejectedValueOnce(failure)
    apiMocks.list.mockReturnValueOnce(recovery.promise).mockResolvedValueOnce(listing('B'))
    const opening = store.getState().openTarget('A', '/a')
    await Promise.resolve()
    expect(apiMocks.list).toHaveBeenCalledOnce()
    endConnection()
    await store.getState().refreshTargets()
    recovery.resolve(listing('A'))
    await expect(opening).rejects.toBe(failure)
    expect(store.getState()).toMatchObject({ primaryTargetId: 'B', error: null, loading: false })
  })

  it('caches detected targets inside the TTL', async () => {
    const { useOpenTargetStore } = await import('./openTargetStore')
    apiMocks.list.mockResolvedValue({
      platform: 'darwin',
      targets: [{ id: 'finder', kind: 'file_manager', label: 'Finder', icon: 'finder', platform: 'darwin' }],
      primaryTargetId: 'finder',
      cachedAt: 1,
      ttlMs: 60_000,
    })

    await useOpenTargetStore.getState().refreshTargets()
    await useOpenTargetStore.getState().ensureTargets()

    expect(apiMocks.list).toHaveBeenCalledTimes(1)
    expect(useOpenTargetStore.getState().primaryTargetId).toBe('finder')
  })

  it('remembers the last successful target for this runtime', async () => {
    const { useOpenTargetStore } = await import('./openTargetStore')
    apiMocks.list.mockResolvedValue({
      platform: 'darwin',
      targets: [{ id: 'vscode', kind: 'ide', label: 'VS Code', icon: 'vscode', platform: 'darwin' }],
      primaryTargetId: 'vscode',
      cachedAt: 1,
      ttlMs: 60_000,
    })
    apiMocks.open.mockResolvedValue({ ok: true, targetId: 'vscode', path: '/repo' })

    await useOpenTargetStore.getState().refreshTargets()
    await useOpenTargetStore.getState().openTarget('vscode', '/repo')

    expect(useOpenTargetStore.getState().lastSuccessfulTargetId).toBe('vscode')
  })

  it('falls back to no preferred editor when nothing was ever stored', async () => {
    // The key is new, so every existing installation reads it missing. That has
    // to be an ordinary "not configured", never an error.
    const { useOpenTargetStore, readOpenTargetPreferences } = await import('./openTargetStore')

    expect(readOpenTargetPreferences()).toEqual({ version: 1, editorTargetId: null })
    expect(useOpenTargetStore.getState().editorTargetId).toBeNull()
  })

  it('falls back when the stored preference is unreadable rather than throwing', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockReturnValue('{ not json')
    try {
      const { readOpenTargetPreferences } = await import('./openTargetStore')
      expect(readOpenTargetPreferences()).toEqual({ version: 1, editorTargetId: null })
    } finally {
      getItem.mockRestore()
    }
  })

  it('round-trips the preferred editor through storage', async () => {
    const store = new Map<string, string>()
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
      .mockImplementation((key) => store.get(key) ?? null)
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
      .mockImplementation((key, value) => { store.set(key, value) })
    try {
      const { useOpenTargetStore, readOpenTargetPreferences } = await import('./openTargetStore')

      useOpenTargetStore.getState().setEditorTargetId('sublime')

      expect(useOpenTargetStore.getState().editorTargetId).toBe('sublime')
      expect(readOpenTargetPreferences()).toEqual({ version: 1, editorTargetId: 'sublime' })
    } finally {
      getItem.mockRestore()
      setItem.mockRestore()
    }
  })

  it('keeps unknown migrated editor preference fields when changing or clearing the editor', async () => {
    const legacy = JSON.stringify({ version: 1, editorTargetId: 'sublime', extra: { keep: true } })
    localStorage.setItem('echoflow-code-open-target-preferences', legacy)
    const { runDesktopPersistenceMigrations } = await import('../lib/persistenceMigrations')
    runDesktopPersistenceMigrations()
    const { useOpenTargetStore } = await import('./openTargetStore')

    expect(useOpenTargetStore.getState().editorTargetId).toBe('sublime')
    for (const editorTargetId of ['vscode', null]) {
      useOpenTargetStore.getState().setEditorTargetId(editorTargetId)
      expect(JSON.parse(localStorage.getItem('agentmates-open-target-preferences')!)).toEqual({
        version: 1, editorTargetId, extra: { keep: true },
      })
    }
    runDesktopPersistenceMigrations()
    expect(useOpenTargetStore.getState().editorTargetId).toBeNull()
    expect(localStorage.getItem('echoflow-code-open-target-preferences')).toBe(legacy)
  })

  it('does not interpret or overwrite a future editor preference schema', async () => {
    const future = JSON.stringify({ version: 99, editorTargetId: 'future-editor', extra: { keep: true } })
    localStorage.setItem('cc-haha-open-target-preferences', future)
    const { useOpenTargetStore, readOpenTargetPreferences } = await import('./openTargetStore')

    expect(readOpenTargetPreferences()).toEqual({ version: 1, editorTargetId: null })
    expect(useOpenTargetStore.getState().editorTargetId).toBeNull()
    useOpenTargetStore.getState().setEditorTargetId('vscode')
    useOpenTargetStore.getState().setEditorTargetId(null)
    expect(localStorage.getItem('cc-haha-open-target-preferences')).toBe(future)
  })

  it('queries targets for the concrete path without replacing project targets', async () => {
    const { useOpenTargetStore } = await import('./openTargetStore')
    apiMocks.listForPath.mockResolvedValue({
      targets: [{ id: 'application:pages', kind: 'application', label: 'Pages', icon: 'application', platform: 'darwin' }],
    })

    await expect(useOpenTargetStore.getState().getTargetsForPath('/tmp/brief.docx'))
      .resolves.toMatchObject([{ kind: 'application', label: 'Pages' }])
    expect(apiMocks.listForPath).toHaveBeenCalledWith('/tmp/brief.docx')
  })
})
