import React from 'react'
import '@testing-library/jest-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, screen } from '@testing-library/react'
import { browserHost } from './lib/desktopHost/browserHost'

const mocks = vi.hoisted(() => ({
  runDesktopPersistenceMigrations: vi.fn(),
}))

vi.mock('./lib/persistenceMigrations', () => ({
  runDesktopPersistenceMigrations: mocks.runDesktopPersistenceMigrations,
}))

vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('./theme/globals.css', () => ({}))

vi.mock('./App', () => ({
  App: () => <div>Auto boot app</div>,
}))

vi.mock('./features/theme/ThemeWindow', () => ({
  ThemeWindow: () => <div>Standalone theme editor</div>,
}))

vi.mock('./components/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('./lib/diagnosticsCapture', () => ({
  installClientDiagnosticsCapture: vi.fn(),
}))

vi.mock('./stores/uiStore', () => ({
  initializeTheme: vi.fn(),
}))

describe('desktop bootstrap', () => {
  afterEach(() => {
    cleanup()
    document.body.innerHTML = ''
    delete window.__AGENTMATES_BOOTSTRAPPED__
    delete window.__AGENTMATES_SHOW_STARTUP_ERROR__
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('runs startup migrations and renders the app without top-level await', async () => {
    document.body.innerHTML = '<div id="root"></div>'

    await act(async () => {
      await import('./main')
      await Promise.resolve()
    })

    expect(await screen.findByText('Auto boot app')).toBeInTheDocument()
    expect(mocks.runDesktopPersistenceMigrations).toHaveBeenCalledTimes(1)
    expect(window.__AGENTMATES_BOOTSTRAPPED__).toBe(true)
  })

  it('recognizes only the dedicated pet window query', async () => {
    const { isPetWindowLocation } = await import('./main')

    expect(isPetWindowLocation('?petWindow=1')).toBe(true)
    expect(isPetWindowLocation('?petWindow=0')).toBe(false)
  })

  it('boots the separate editor only on desktop and excludes it from workspace writes', async () => {
    const { isPrimaryWorkspaceWindow, bootstrapDesktopApp } = await import('./main')
    const previous = window.desktopHost
    const url = location.href
    try {
      history.replaceState(null, '', '?themeWindow=1')
      expect(isPrimaryWorkspaceWindow()).toBe(true)
      window.desktopHost = { ...browserHost, isDesktop: true, kind: 'electron' }
      expect(isPrimaryWorkspaceWindow()).toBe(false)
      expect(isPrimaryWorkspaceWindow('?themeWindow=0')).toBe(true)
      const root = document.body.appendChild(document.createElement('div'))
      await act(async () => { await bootstrapDesktopApp(root) })
      expect(await screen.findByText('Standalone theme editor')).toBeVisible()
      expect(screen.queryByText('Auto boot app')).toBeNull()
    } finally {
      window.desktopHost = previous
      history.replaceState(null, '', url)
    }
  })

  it('boots a viewer without a workspace writer and streams its authenticated target after health', async () => {
    const { isPrimaryWorkspaceWindow, bootstrapDesktopApp } = await import('./main')
    const { getBaseUrl, setAuthToken, setBaseUrl } = await import('./api/client')
    const server = getBaseUrl()
    const previous = window.desktopHost
    const url = location.href
    const target = {
      hostId: 'local', sessionId: 'a/b', turnId: 't', messageId: 'm', runId: 'r', tabId: 'tab', driver: 'builtin',
    } as const
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ status: 'ok' }))
      .mockResolvedValue(new Response(null, { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    try {
      history.replaceState(null, '', '?browserWindow=1')
      expect(isPrimaryWorkspaceWindow()).toBe(true)
      window.desktopHost = {
        ...browserHost, kind: 'electron', isDesktop: true,
        browserWindow: { open: vi.fn(), target: async () => target },
        runtime: { ...browserHost.runtime, getServerUrl: async () => 'http://127.0.0.1:32123', getLocalAccessToken: async () => 'fixture' },
      }
      expect(isPrimaryWorkspaceWindow()).toBe(false)
      const root = document.body.appendChild(document.createElement('div'))
      await act(async () => { await bootstrapDesktopApp(root) })
      expect(await screen.findByRole('main')).toBeVisible()
      expect(screen.queryByText('Auto boot app')).toBeNull()
      expect(fetch).toHaveBeenLastCalledWith('http://127.0.0.1:32123/api/sessions/a%2Fb/workspace/browser?tabId=tab&runId=r',
        expect.objectContaining({ headers: { Authorization: 'Bearer fixture', Accept: 'text/event-stream' } }))
    } finally {
      vi.unstubAllGlobals()
      window.desktopHost = previous
      history.replaceState(null, '', url)
      await act(async () => {
        setAuthToken(null)
        setBaseUrl(server)
      })
    }
  })

  it('surfaces bootstrap failures in the root element', async () => {
    const { bootstrapDesktopApp } = await import('./main')
    const root = document.createElement('div')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    await bootstrapDesktopApp(root, async () => {
      throw new Error('bootstrap failed')
    })

    expect(root.textContent).toBe('bootstrap failed')
    expect(consoleError).toHaveBeenCalledWith('[desktop] Failed to bootstrap app', expect.any(Error))
  })

  it('delegates bootstrap failures to the HTML startup watchdog when available', async () => {
    const { bootstrapDesktopApp } = await import('./main')
    const root = document.createElement('div')
    const showStartupError = vi.fn()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    window.__AGENTMATES_SHOW_STARTUP_ERROR__ = showStartupError

    await bootstrapDesktopApp(root, async () => {
      throw new Error('module failed')
    })

    expect(showStartupError).toHaveBeenCalledWith(expect.any(Error))
    expect(root.textContent).toBe('')
    expect(consoleError).toHaveBeenCalledWith('[desktop] Failed to bootstrap app', expect.any(Error))
  })
})
