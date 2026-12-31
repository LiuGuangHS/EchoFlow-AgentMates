import { StrictMode } from 'react'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import '@testing-library/jest-dom'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSettingsStore } from '../stores/settingsStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { WorkspaceSurface } from '../components/workbench/WorkspaceSurface'
import type { TerminalSpawnResult } from '../api/terminal'

import { useUIStore } from '../stores/uiStore'

import { destroyTerminalRuntime, getTerminalRuntime } from '../lib/terminalRuntime'

import { browserHost } from '../lib/desktopHost/browserHost'

import { useChatAppearanceStore } from '../stores/chatAppearanceStore'

import { settingsApi } from '../api/settings'
import { endConnection } from '../api/connectionLifetime'

const terminalMocks = vi.hoisted(() => {
  const terminalInstance = {
    cols: 80,
    rows: 24,
    element: null as HTMLElement | null,
    // Real xterm terminals always expose `options`; the theme bridge assigns
    // `options.theme` when the app theme changes.
    options: {} as { theme?: Record<string, string>; fontFamily?: string; fontSize?: number },
    loadAddon: vi.fn(),
    open: vi.fn(),
    dispose: vi.fn(),
    onData: vi.fn(),
    onTitleChange: vi.fn((_listener: (title: string) => void) => ({ dispose: vi.fn() })),
    write: vi.fn(),
    writeln: vi.fn(),
    clear: vi.fn(),
    focus: vi.fn(),
    getSelection: vi.fn(),
    hasSelection: vi.fn(),
    paste: vi.fn(),
  }
  const fitInstance = {
    fit: vi.fn(),
  }
  return {
    available: false,
    terminalInstance,
    fitInstance,
    spawn: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onOutput: vi.fn(),
    onExit: vi.fn(),
    getBashPath: vi.fn(),
    setBashPath: vi.fn(),
  }
})

vi.mock('@/lib/workspace/useWorkspaceFileWatch', () => ({ useWorkspaceFileWatch: () => null }))

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(function () { return terminalMocks.terminalInstance }),
}))

vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: vi.fn() }))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(function () { return terminalMocks.fitInstance }),
}))

vi.mock('../api/terminal', () => ({
  terminalApi: {
    isAvailable: () => terminalMocks.available,
    spawn: terminalMocks.spawn,
    write: terminalMocks.write,
    resize: terminalMocks.resize,
    kill: terminalMocks.kill,
    onOutput: terminalMocks.onOutput,
    onExit: terminalMocks.onExit,
    getBashPath: terminalMocks.getBashPath,
    setBashPath: terminalMocks.setBashPath,
  },
}))

import { TerminalSettings } from './TerminalSettings'

const realSetDesktopTerminal = useSettingsStore.getState().setDesktopTerminal

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

describe('TerminalSettings', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    useSettingsStore.setState({
      desktopTerminal: {
        startupShell: 'system',
        customShellPath: '',
        fontFamily: '',
        fontSize: 13,
      },
      setDesktopTerminal: vi.fn().mockResolvedValue(undefined),
    })
    terminalMocks.available = false
    terminalMocks.spawn.mockReset()
    terminalMocks.write.mockReset()
    terminalMocks.resize.mockReset()
    terminalMocks.kill.mockReset()
    terminalMocks.onOutput.mockReset()
    terminalMocks.onExit.mockReset()
    terminalMocks.getBashPath.mockReset()
    terminalMocks.setBashPath.mockReset()
    terminalMocks.terminalInstance.loadAddon.mockClear()
    terminalMocks.terminalInstance.element = null
    terminalMocks.terminalInstance.open.mockReset()
    terminalMocks.terminalInstance.dispose.mockClear()
    terminalMocks.terminalInstance.onData.mockClear()
    terminalMocks.terminalInstance.write.mockClear()
    terminalMocks.terminalInstance.writeln.mockClear()
    terminalMocks.terminalInstance.clear.mockClear()
    terminalMocks.terminalInstance.focus.mockClear()
    terminalMocks.terminalInstance.getSelection.mockReset()
    terminalMocks.terminalInstance.hasSelection.mockReset()
    terminalMocks.terminalInstance.paste.mockClear()
    terminalMocks.terminalInstance.getSelection.mockReturnValue('')
    terminalMocks.terminalInstance.hasSelection.mockReturnValue(false)
    terminalMocks.fitInstance.fit.mockClear()
    terminalMocks.onOutput.mockResolvedValue(vi.fn())
    terminalMocks.onExit.mockResolvedValue(vi.fn())
    terminalMocks.getBashPath.mockResolvedValue(null)
    terminalMocks.setBashPath.mockResolvedValue(undefined)
    terminalMocks.write.mockResolvedValue(undefined)
    terminalMocks.resize.mockResolvedValue(undefined)
    terminalMocks.kill.mockResolvedValue(undefined)
    terminalMocks.spawn.mockResolvedValue({
      session_id: 7,
      shell: '/bin/zsh',
      cwd: '/Users/test',
    })
    Reflect.deleteProperty(window, 'desktopHost')
    vi.stubGlobal('ResizeObserver', class {
      observe = vi.fn()
      disconnect = vi.fn()
    })
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
  })

  it('resolves typography and enables links without forcing history scroll', async () => {
    terminalMocks.available = true
    document.documentElement.style.setProperty('--font-mono', '"Test Mono", monospace')
    render(<TerminalSettings />)
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())
    const { Terminal } = await import('@xterm/xterm')
    expect(Terminal).toHaveBeenLastCalledWith(expect.objectContaining({
      fontFamily: '"Test Mono", monospace', fontSize: 13, letterSpacing: 0, cursorStyle: 'bar',
      scrollOnEraseInDisplay: false,
    }))
    const { WebLinksAddon } = await import('@xterm/addon-web-links')
    expect(WebLinksAddon).toHaveBeenCalledWith(expect.any(Function))
    const open = vi.spyOn(browserHost.shell, 'open').mockResolvedValue(undefined)
    const handleLink = vi.mocked(WebLinksAddon).mock.calls.at(-1)![0]!
    handleLink(new MouseEvent('click'), 'https://example.com/docs')
    expect(open).toHaveBeenCalledWith('https://example.com/docs')
    handleLink(new MouseEvent('click'), 'javascript:alert(1)')
    expect(open).toHaveBeenCalledTimes(1)
    document.documentElement.style.removeProperty('--font-mono')
  })

  it('exposes live title and restart to workspace chrome without a second toolbar', async () => {
    terminalMocks.available = true
    const { unmount } = render(<TerminalSettings runtimeId="chrome-bridge" compactHeader />)
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())
    expect(screen.queryByTestId('settings-terminal-toolbar')).not.toBeInTheDocument()
    const runtime = getTerminalRuntime('chrome-bridge', 'idle')
    act(() => terminalMocks.terminalInstance.onTitleChange.mock.calls.at(-1)?.[0]('project — zsh'))
    expect(runtime.title).toBe('project — zsh')
    await act(async () => { runtime.restart?.() })
    expect(terminalMocks.spawn).toHaveBeenCalledTimes(2)
    expect(runtime.title).toBe('')
    unmount()
    expect(runtime.restart).toBeNull()
  })

  describe('workspace terminal lifecycle', () => {
    const session = 'terminal-workspace'
    const store = useWorkspaceStore.getState()
    const terminal = terminalMocks.terminalInstance
    const shell = { session_id: 7, shell: '/bin/sh', cwd: '/repo' }

    function openTerminal(dock: 'side' | 'bottom' = 'side', cwd = '/repo') {
      const id = store.openTarget(session, { kind: 'terminal', dock, cwd })!
      const tab = store.getTab(session, id)
      if (tab?.kind !== 'terminal') throw new Error('Expected terminal tab')
      return { id, runtime: getTerminalRuntime(tab.runtimeId, 'idle') }
    }

    function selectAction(id: string, name: string) {
      fireEvent.contextMenu(screen.getByTestId(`workspace-tab-${id}`))
      fireEvent.click(screen.getByRole('menuitem', { name }))
    }

    function typeInput(value: string) {
      fireEvent.input(screen.getByRole('textbox'), { target: { value } })
    }

    beforeEach(() => {
      terminalMocks.available = true
      terminal.open.mockImplementation((host: HTMLElement) => {
        const element = document.createElement('div')
        element.append(document.createElement('textarea'))
        host.append(element)
        terminal.element = element
      })
      terminal.write.mockImplementation((data: string) => terminal.element!.append(data))
      terminal.onData.mockImplementation((send: (data: string) => void) => {
        const input = terminal.element!.querySelector('textarea')!
        const listener = () => send(input.value)
        input.addEventListener('input', listener)
        return { dispose: () => input.removeEventListener('input', listener) }
      })
      terminal.dispose.mockImplementation(() => terminal.element?.remove())
    })

    afterEach(() => {
      cleanup()
      store.clearSession(session)
      terminal.open.mockReset()
      terminal.write.mockReset()
      terminal.onData.mockReset()
      terminal.dispose.mockReset()
      vi.unstubAllGlobals()
    })

    it.each([
      { dock: 'side', pending: false },
      { dock: 'bottom', pending: false },
      { dock: 'side', pending: true },
    ] as const)('isolates a reopened stopped tab in $dock (spawn pending: $pending)', async ({ dock, pending }) => {
      const start = deferred<TerminalSpawnResult>()
      if (pending) terminalMocks.spawn.mockReturnValueOnce(start.promise)
      const a = openTerminal(dock)
      const b = openTerminal(dock, '/other')
      store.closeTab(session, b.id)
      render(<StrictMode><WorkspaceSurface sessionId={session} dock={dock} cwd="/repo" /></StrictMode>)
      await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalledTimes(1))
      const input = screen.getByRole('textbox')
      const requestId = terminalMocks.spawn.mock.calls[0]![0].requestId
      terminalMocks.onOutput.mock.calls[0]![0]({ requestId, session_id: 7, data: 'history' })
      selectAction(a.id, 'Reopen closed tab')
      await act(async () => {
        start.resolve(shell)
        await a.runtime.startPromise
      })
      expect(screen.getByTestId('workspace-terminal-exited-2')).toBeInTheDocument()
      const restored = screen.getByTestId('workspace-terminal-host-2')
      const stray = restored.querySelector('textarea')
      if (stray) fireEvent.input(stray, { target: { value: 'wrong shell' } })
      expect(terminalMocks.write).not.toHaveBeenCalled()
      expect(restored).toBeEmptyDOMElement()
      expect(terminalMocks.resize).not.toHaveBeenCalled()
      expect(terminalMocks.kill).not.toHaveBeenCalled()

      fireEvent.click(screen.getByTestId(`workspace-tab-${a.id}`))
      expect(screen.getByTestId('workspace-terminal-host-1')).toHaveTextContent('history')
      expect(screen.getByRole('textbox')).toBe(input)
      typeInput('still running')
      expect(terminalMocks.write.mock.calls).toEqual([[7, 'still running']])
      fireEvent.click(screen.getByTestId(`workspace-tab-close-${a.id}`))
      expect(terminalMocks.kill.mock.calls).toEqual([[7]])
      expect(terminalMocks.spawn).toHaveBeenCalledTimes(1)
    })

    it('attaches a pending restart to the new dock while the old shell is stopping', async () => {
      const { id, runtime } = openTerminal()
      render(<>
        <WorkspaceSurface sessionId={session} dock="side" cwd="/repo" />
        <WorkspaceSurface sessionId={session} dock="bottom" cwd="/repo" />
      </>)
      await waitFor(() => expect(runtime.status).toBe('running'))
      const stop = deferred<void>()
      terminalMocks.kill.mockReturnValueOnce(stop.promise)
      terminalMocks.spawn.mockResolvedValueOnce({ ...shell, session_id: 8 })
      selectAction(id, 'Restart')
      await waitFor(() => expect(terminalMocks.kill).toHaveBeenCalledWith(7))
      selectAction(id, 'Move to bottom panel')
      await act(async () => {
        stop.resolve()
        await runtime.startPromise
      })
      expect(screen.getByTestId('workspace-surface-bottom')).toContainElement(screen.getByRole('textbox'))
      typeInput('moved')
      expect(terminalMocks.write.mock.calls).toEqual([[8, 'moved']])
      expect(terminalMocks.spawn).toHaveBeenCalledTimes(2)
      expect(terminalMocks.kill.mock.calls).toEqual([[7]])
    })

    it('waits for an explicit restart when a background start failed while another tab was active', async () => {
      const start = deferred<TerminalSpawnResult>()
      terminalMocks.spawn.mockReturnValueOnce(start.promise)
      const { id, runtime } = openTerminal()
      store.closeTab(session, openTerminal('side', '/other').id)
      render(<WorkspaceSurface sessionId={session} dock="side" cwd="/repo" />)
      await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalledTimes(1))
      selectAction(id, 'Reopen closed tab')
      await act(async () => {
        start.reject(new Error('start failed'))
        await runtime.startPromise
      })
      expect(screen.queryByText('start failed')).toBeNull()
      fireEvent.click(screen.getByTestId(`workspace-tab-${id}`))
      await act(async () => { await runtime.startPromise })
      expect(terminalMocks.spawn).toHaveBeenCalledTimes(1)
      expect(screen.getByText('start failed')).toBeInTheDocument()
      expect(screen.getByTestId('workspace-terminal-exited-1')).toBeInTheDocument()
      selectAction(id, 'Restart')
      await act(async () => { await runtime.startPromise })
      expect(screen.queryByText('start failed')).toBeNull()
      expect(terminalMocks.spawn).toHaveBeenCalledTimes(2)
      typeInput('retry')
      expect(terminalMocks.write.mock.calls).toEqual([[7, 'retry']])
    })

    it('closes during a restart without stopping the same PTY twice or starting its replacement', async () => {
      const { id, runtime } = openTerminal()
      render(<WorkspaceSurface sessionId={session} dock="side" cwd="/repo" />)
      await waitFor(() => expect(runtime.status).toBe('running'))
      const stop = deferred<void>()
      terminalMocks.kill.mockReturnValueOnce(stop.promise)
      selectAction(id, 'Restart')
      await waitFor(() => expect(terminalMocks.kill).toHaveBeenCalledWith(7))
      const pending = runtime.startPromise
      fireEvent.click(screen.getByTestId(`workspace-tab-close-${id}`))
      await act(async () => {
        stop.resolve()
        await pending
      })
      expect(terminalMocks.kill.mock.calls).toEqual([[7]])
      expect(terminalMocks.spawn).toHaveBeenCalledTimes(1)
    })

    it('keeps a late restart from focusing a hidden dock with nonzero dimensions', async () => {
      const { id, runtime } = openTerminal('bottom')
      const view = render(<WorkspaceSurface sessionId={session} dock="bottom" cwd="/repo" />)
      const host = screen.getByTestId('workspace-terminal-host-1')
      Object.defineProperties(host, { clientWidth: { value: 800 }, clientHeight: { value: 400 } })
      await waitFor(() => expect(runtime.status).toBe('running'))
      const start = deferred<TerminalSpawnResult>()
      terminalMocks.spawn.mockReturnValueOnce(start.promise)
      selectAction(id, 'Restart')
      await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalledTimes(2))
      view.rerender(<WorkspaceSurface sessionId={session} dock="bottom" cwd="/repo" visible={false} />)
      terminalMocks.resize.mockClear()
      await act(async () => {
        start.resolve({ ...shell, session_id: 8 })
        await runtime.startPromise
      })
      expect(terminal.focus).not.toHaveBeenCalled()
      expect(terminalMocks.resize).not.toHaveBeenCalled()
      view.rerender(<WorkspaceSurface sessionId={session} dock="bottom" cwd="/repo" />)
      await waitFor(() => expect(terminalMocks.resize).toHaveBeenCalledWith(8, 80, 24))
      expect(terminalMocks.spawn).toHaveBeenCalledTimes(2)
    })

    it('releases a late spawn once after closing its tab, leaving the restored tab stopped', async () => {
      const start = deferred<TerminalSpawnResult>()
      const offOutput = vi.fn()
      const offExit = vi.fn()
      terminalMocks.spawn.mockReturnValueOnce(start.promise)
      terminalMocks.onOutput.mockResolvedValueOnce(offOutput)
      terminalMocks.onExit.mockResolvedValueOnce(offExit)
      const { id, runtime } = openTerminal()
      render(<WorkspaceSurface sessionId={session} dock="side" cwd="/repo" />)
      await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalledTimes(1))
      const pending = runtime.startPromise
      fireEvent.click(screen.getByTestId(`workspace-tab-close-${id}`))
      act(() => { store.reopenClosedTab(session) })
      await act(async () => {
        start.resolve(shell)
        await pending
      })
      expect(screen.getByTestId('workspace-terminal-exited-1')).toBeInTheDocument()
      expect(screen.getByTestId('workspace-terminal-host-1')).toBeEmptyDOMElement()
      expect(terminalMocks.spawn).toHaveBeenCalledTimes(1)
      expect(terminalMocks.kill.mock.calls).toEqual([[7]])
      expect(offOutput).toHaveBeenCalledTimes(1)
      expect(offExit).toHaveBeenCalledTimes(1)
      expect(terminal.dispose).toHaveBeenCalledTimes(1)
    })

    it.each([8, 7])('ignores old input and a late write failure after restarting into PTY %i', async (nextId) => {
      const { id, runtime } = openTerminal()
      render(<WorkspaceSurface sessionId={session} dock="side" cwd="/repo" />)
      await waitFor(() => expect(runtime.status).toBe('running'))
      const oldInput = terminal.onData.mock.calls[0]![0]
      const write = deferred<void>()
      terminalMocks.write.mockReturnValueOnce(write.promise)
      typeInput('old')
      terminalMocks.spawn.mockResolvedValueOnce({ ...shell, session_id: nextId })
      selectAction(id, 'Restart')
      await act(async () => { await runtime.startPromise })
      await act(async () => { write.reject(new Error('late write')) })
      oldInput('delayed input')
      typeInput('new')
      expect(runtime).toMatchObject({ status: 'running', error: null, nativeSessionId: nextId })
      expect(store.getTab(session, id)).toMatchObject({ status: 'live' })
      expect(screen.queryByTestId('workspace-terminal-exited-1')).toBeNull()
      expect(terminalMocks.write.mock.calls).toEqual([[7, 'old'], [nextId, 'new']])
      expect(terminalMocks.spawn).toHaveBeenCalledTimes(2)
      expect(terminalMocks.kill.mock.calls).toEqual([[7]])
    })

    it.each(['exit', 'close', 'running'])('only reports a write failure for the current shell (%s)', async (state) => {
      const { id, runtime } = openTerminal()
      render(<WorkspaceSurface sessionId={session} dock="side" cwd="/repo" />)
      await waitFor(() => expect(runtime.status).toBe('running'))
      const write = deferred<void>()
      terminalMocks.write.mockReturnValueOnce(write.promise)
      typeInput('once')
      if (state === 'exit') {
        act(() => terminalMocks.onExit.mock.calls[0]![0]({ session_id: 7, code: 0 }))
        expect(screen.getByTestId('workspace-terminal-exited-1')).toBeInTheDocument()
        typeInput('after exit')
      }
      if (state === 'close') fireEvent.click(screen.getByTestId(`workspace-tab-close-${id}`))
      await act(async () => { write.reject(new Error('write failed')) })
      if (state === 'running') {
        expect(screen.getByText('write failed')).toBeInTheDocument()
        expect(runtime.status).toBe('error')
      } else {
        expect(runtime.error).toBeNull()
        if (state === 'exit') expect(runtime.status).toBe('exited')
      }
      expect(terminalMocks.write.mock.calls).toEqual([[7, 'once']])
      expect(terminalMocks.spawn).toHaveBeenCalledTimes(1)
    })
  })

  it('offers independent terminal typography on macOS and saves through desktopTerminal', async () => {
    const chatAppearance = useChatAppearanceStore.getState().appearance
    const save = useSettingsStore.getState().setDesktopTerminal
    render(<TerminalSettings showPreferences />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Terminal font family' }), {
      target: { value: 'MesloLGS NF' },
    })
    fireEvent.change(screen.getByRole('slider', { name: 'Terminal font size' }), {
      target: { value: '18' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save font settings' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith({ fontFamily: 'MesloLGS NF', fontSize: 18 }))
    expect(useChatAppearanceStore.getState().appearance).toEqual(chatAppearance)
  })

  it('starts with the saved font, hot-updates and refits without restarting the shell', async () => {
    terminalMocks.available = true
    useSettingsStore.setState({ desktopTerminal: {
      startupShell: 'system', customShellPath: '', fontFamily: 'MesloLGS NF', fontSize: 16,
    } })
    document.documentElement.style.setProperty('--font-mono', '"Test Mono", monospace')
    render(<TerminalSettings />)
    const host = screen.getByTestId('settings-terminal-host')
    Object.defineProperties(host, { clientWidth: { value: 800 }, clientHeight: { value: 400 } })
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalledTimes(1))
    const { Terminal } = await import('@xterm/xterm')
    expect(Terminal).toHaveBeenLastCalledWith(expect.objectContaining({
      fontFamily: '"MesloLGS NF", "Test Mono", monospace', fontSize: 16,
    }))
    terminalMocks.fitInstance.fit.mockClear()
    terminalMocks.resize.mockClear()
    act(() => useSettingsStore.setState({ desktopTerminal: {
      startupShell: 'system', customShellPath: '', fontFamily: 'Hack Nerd Font Mono', fontSize: 20,
    } }))
    expect(terminalMocks.terminalInstance.options).toMatchObject({
      fontFamily: '"Hack Nerd Font Mono", "Test Mono", monospace', fontSize: 20,
    })
    expect(terminalMocks.fitInstance.fit).toHaveBeenCalled()
    expect(terminalMocks.resize).toHaveBeenCalledWith(7, 80, 24)
    expect(terminalMocks.spawn).toHaveBeenCalledTimes(1)
    expect(terminalMocks.kill).not.toHaveBeenCalled()
    document.documentElement.style.removeProperty('--font-mono')
  })

  it('reports a failed font save and lets the user restore the defaults', async () => {
    vi.mocked(useSettingsStore.getState().setDesktopTerminal).mockRejectedValueOnce(new Error('Could not save settings'))
    render(<TerminalSettings showPreferences />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Terminal font family' }), { target: { value: 'Menlo' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save font settings' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save settings')
    expect(screen.queryByText('Font settings saved')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reset font' }))
    await waitFor(() => expect(useSettingsStore.getState().setDesktopTerminal).toHaveBeenLastCalledWith({ fontFamily: '', fontSize: 13 }))
  })

  it('keeps unsaved Windows shell edits when saving terminal typography', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    vi.spyOn(settingsApi, 'updateUser').mockResolvedValue({ ok: true })
    useSettingsStore.setState({
      desktopTerminal: { startupShell: 'custom', customShellPath: 'C:\\old-shell.exe', fontFamily: '', fontSize: 13 },
      setDesktopTerminal: realSetDesktopTerminal,
    })
    render(<TerminalSettings showPreferences />)
    const shellPath = screen.getByRole('textbox', { name: 'Custom shell path' })
    fireEvent.change(shellPath, { target: { value: 'C:\\new-shell.exe' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Terminal font family' }), { target: { value: 'Menlo' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save font settings' }))
    await screen.findByText('Font settings saved')
    expect(shellPath).toHaveValue('C:\\new-shell.exe')
    // Saving the independent shell form must also keep the persisted font.
    fireEvent.click(screen.getByRole('button', { name: 'Save shell' }))
    await waitFor(() => expect(settingsApi.updateUser).toHaveBeenLastCalledWith({ desktopTerminal: {
      startupShell: 'custom', customShellPath: 'C:\\new-shell.exe', fontFamily: 'Menlo', fontSize: 13,
    } }))
  })

  it('retires a shell save queued behind a font write when the connection changes', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    const font = deferred<{ ok: true }>()
    const write = vi.spyOn(settingsApi, 'updateUser').mockReturnValueOnce(font.promise).mockResolvedValue({ ok: true })
    useSettingsStore.setState({ setDesktopTerminal: realSetDesktopTerminal })
    render(<TerminalSettings showPreferences />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Terminal font family' }), { target: { value: 'Alpha' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save font settings' }))
    await waitFor(() => expect(write).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole('button', { name: 'System default' }))
    fireEvent.click(screen.getByRole('option', { name: /PowerShell 7/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save shell' }))
    expect(write).toHaveBeenCalledOnce()
    await act(async () => endConnection())
    try {
      expect(screen.getByRole('textbox', { name: 'Terminal font family' })).toBeEnabled()
    } finally {
      await act(async () => font.resolve({ ok: true }))
    }
    expect(write).toHaveBeenCalledOnce()
    expect(screen.queryByText('Font settings saved')).not.toBeInTheDocument()
    expect(screen.queryByText('Saved. Restart or open a new terminal to apply it.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'System default' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'System default' }))
    fireEvent.click(screen.getByRole('option', { name: /PowerShell 7/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save shell' }))
    await screen.findByText('Saved. Restart or open a new terminal to apply it.')
    expect(write).toHaveBeenCalledTimes(2)
    expect(write.mock.calls[1]?.[0].desktopTerminal).toMatchObject({ startupShell: 'pwsh' })
    expect(write.mock.calls[1]?.[0].desktopTerminal?.fontFamily).not.toBe('Alpha')
  })

  it('updates hidden terminal typography without shrinking its PTY and applies changes on reattach', async () => {
    terminalMocks.available = true
    const first = render(<TerminalSettings runtimeId="font-runtime" preserveOnUnmount active={false} />)
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalledTimes(1))
    terminalMocks.fitInstance.fit.mockClear()
    terminalMocks.resize.mockClear()
    act(() => useSettingsStore.setState({ desktopTerminal: {
      startupShell: 'system', customShellPath: '', fontFamily: 'Menlo', fontSize: 18,
    } }))
    expect(terminalMocks.terminalInstance.options.fontSize).toBe(18)
    expect(terminalMocks.resize).not.toHaveBeenCalled()
    expect(terminalMocks.fitInstance.fit).not.toHaveBeenCalled()
    first.unmount()
    act(() => useSettingsStore.setState({ desktopTerminal: {
      startupShell: 'system', customShellPath: '', fontFamily: '', fontSize: 13,
    } }))
    render(<TerminalSettings runtimeId="font-runtime" />)
    expect(terminalMocks.terminalInstance.options.fontSize).toBe(13)
    expect(terminalMocks.terminalInstance.options.fontFamily).not.toContain('Menlo')
    expect(terminalMocks.spawn).toHaveBeenCalledTimes(1)
    destroyTerminalRuntime('font-runtime')
  })

  it('shows a desktop-runtime empty state when terminal access is unavailable', () => {
    render(<TerminalSettings />)

    expect(screen.getByTestId('settings-terminal-toolbar')).toHaveTextContent('Terminal')
    expect(screen.getByText('Desktop runtime required')).toBeInTheDocument()
    expect(terminalMocks.spawn).not.toHaveBeenCalled()
  })

  it('starts a host terminal session when terminal access is available', async () => {
    terminalMocks.available = true

    render(<TerminalSettings />)

    await waitFor(() => {
      expect(terminalMocks.spawn).toHaveBeenCalledWith({ cols: 80, rows: 24, requestId: expect.any(String) })
    })
    expect(screen.getByText('/bin/zsh')).toBeInTheDocument()
    expect(screen.getByText('/Users/test')).toBeInTheDocument()
    expect(terminalMocks.terminalInstance.open).toHaveBeenCalled()
    expect(terminalMocks.fitInstance.fit).toHaveBeenCalled()
  })

  it('keeps the terminal runtime current across the StrictMode effect replay', async () => {
    terminalMocks.available = true

    render(
      <StrictMode>
        <TerminalSettings runtimeId="strict-mode-terminal" />
      </StrictMode>,
    )

    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalledTimes(1))
    expect(screen.getByText('Running')).toBeInTheDocument()

    destroyTerminalRuntime('strict-mode-terminal')
  })

  it('does not start duplicate xterm surfaces for one runtime', async () => {
    terminalMocks.available = true
    terminalMocks.terminalInstance.open.mockImplementation((host: HTMLElement) => {
      const element = document.createElement('div')
      element.className = 'xterm'
      terminalMocks.terminalInstance.element = element
      host.appendChild(element)
    })

    render(
      <>
        <TerminalSettings runtimeId="shared-terminal-runtime" preserveOnUnmount />
        <TerminalSettings runtimeId="shared-terminal-runtime" preserveOnUnmount testId="settings-terminal-host-secondary" />
      </>,
    )

    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())
    await vi.dynamicImportSettled()

    expect(terminalMocks.spawn).toHaveBeenCalledTimes(1)
    expect(terminalMocks.terminalInstance.open).toHaveBeenCalledTimes(1)
    expect(document.body.querySelectorAll('.settings-terminal-host .xterm')).toHaveLength(1)

    destroyTerminalRuntime('shared-terminal-runtime')
  })

  it('uses one compact toolbar instead of a nested terminal title bar', async () => {
    terminalMocks.available = true

    render(<TerminalSettings />)

    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())
    const toolbar = screen.getByTestId('settings-terminal-toolbar')
    expect(toolbar).toHaveTextContent('/bin/zsh')
    expect(screen.getByTestId('settings-terminal-frame')).toBeInTheDocument()
    expect(screen.queryByText('Host shell')).not.toBeInTheDocument()

    // Still one bar — but it is now the ink window's own title bar rather than
    // a second strip floating above it on the page ground (handoff §9).
    expect(toolbar.className).toContain('bg-[var(--color-terminal-header)]')
    const panel = toolbar.parentElement
    expect(panel?.className).toContain('bg-[var(--color-terminal-bg)]')
    expect(panel?.className).toContain('rounded-[var(--radius-lg)]')
    expect(panel).toContainElement(screen.getByTestId('settings-terminal-frame'))
  })

  it('uses a flush workspace surface while keeping shell status and actions when docked', async () => {
    terminalMocks.available = true
    render(<TerminalSettings docked />)
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())
    const toolbar = screen.getByTestId('settings-terminal-toolbar')
    expect(toolbar.querySelector('h2')).toBeNull()
    expect(toolbar.parentElement?.className).not.toContain('rounded-')
    expect(toolbar.parentElement?.className).not.toContain('shadow-')
    expect(toolbar).toHaveTextContent('/bin/zsh')
    expect(toolbar).toHaveTextContent('Running')
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(terminalMocks.terminalInstance.clear).toHaveBeenCalled()
  })

  it('puts the cwd and shell in mono and keeps the status a bare dot', async () => {
    terminalMocks.available = true

    render(<TerminalSettings />)

    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())
    // The cwd is the window title in §9, so it reads as a path, not prose.
    expect(screen.getByText('/Users/test').className).toContain('truncate')
    expect(screen.getByText('/Users/test').parentElement?.className).toContain('font-mono')
    expect(screen.getByText('Running')).toBeInTheDocument()
  })

  it('names the settings page once, in its page header rather than the terminal toolbar', async () => {
    terminalMocks.available = true

    render(<TerminalSettings showPreferences />)

    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())
    // One "Terminal" heading: the page header's. The toolbar keeps the cwd and
    // status, and the setup guidance moves from the info tooltip to the
    // page description.
    expect(screen.getByRole('heading', { name: 'Terminal' })).toBeInTheDocument()
    const toolbar = screen.getByTestId('settings-terminal-toolbar')
    expect(toolbar.querySelector('h2')).toBeNull()
    expect(toolbar).toHaveTextContent('/Users/test')
    expect(screen.getByText(/plugin, skill, and MCP setup/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Terminal setup help' })).not.toBeInTheDocument()
    // A bordered panel, without the old lifted shadow.
    expect(toolbar.parentElement?.className).toContain('border')
    expect(toolbar.parentElement?.className).not.toContain('shadow-')
  })

  it('drops the ink chrome when there is no session to frame', () => {
    render(<TerminalSettings />)

    // Page tokens are inverted against the terminal ground; framing the
    // "desktop runtime required" empty state in ink would leave it unreadable.
    const toolbar = screen.getByTestId('settings-terminal-toolbar')
    expect(toolbar.className).not.toContain('bg-[var(--color-terminal-header)]')
    expect(toolbar.parentElement?.className).not.toContain('bg-[var(--color-terminal-bg)]')
    expect(screen.getByText('Desktop runtime required')).toBeInTheDocument()
  })

  it('exposes the header actions as named icon buttons', async () => {
    terminalMocks.available = true

    render(<TerminalSettings onClose={vi.fn()} />)

    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())
    // Icon-only now, so the label is the only accessible name they have.
    for (const name of ['Clear', 'Restart', 'Close terminal panel']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: 'Clear' }).className)
      .toContain('hover:bg-[var(--color-terminal-selection)]')
  })

  it('shows setup guidance from the terminal info button', () => {
    render(<TerminalSettings />)

    const button = screen.getByRole('button', { name: 'Terminal setup help' })
    const help = screen.getByRole('tooltip')
    expect(button).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(button)

    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(help).toHaveTextContent('plugin, skill, and MCP setup')
    expect(help).toHaveTextContent('agentmates plugin install')
  })

  it('scrolls the settings page once per wheel and lets xterm consume focus and boundary events', async () => {
    terminalMocks.available = true
    const { unmount } = render(
      <StrictMode>
        <div data-testid="settings-scroll" style={{ overflowY: 'auto' }}>
          <TerminalSettings showPreferences />
        </div>
      </StrictMode>,
    )
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())
    const container = screen.getByTestId('settings-scroll')
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 100 })
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 300 })
    const input = document.createElement('textarea')
    screen.getByTestId('settings-terminal-host').append(input)
    const terminalWheel = vi.fn((event: WheelEvent) => event.preventDefault())
    input.addEventListener('wheel', terminalWheel, { passive: false })

    // jsdom omits both imperative and default scrolling. Model both so that
    // an ineffective preventDefault in a passive listener counts twice.
    Object.defineProperty(container, 'scrollBy', {
      value: ({ top }: ScrollToOptions) => { container.scrollTop += top ?? 0 },
    })
    const wheel = (deltaY: number) => {
      if (fireEvent.wheel(input, { deltaY, cancelable: true })) container.scrollTop += deltaY
    }
    wheel(48)
    expect(container.scrollTop).toBe(48)
    wheel(-24)
    expect(container.scrollTop).toBe(24)
    expect(terminalWheel).not.toHaveBeenCalled()

    input.focus()
    wheel(48)
    expect(container.scrollTop).toBe(24)
    expect(terminalWheel).toHaveBeenCalledOnce()
    input.blur()
    container.scrollTop = 200
    wheel(48)
    expect(container.scrollTop).toBe(200)
    expect(terminalWheel).toHaveBeenCalledTimes(2)
    wheel(-48)
    expect(container.scrollTop).toBe(152)
    expect(terminalWheel).toHaveBeenCalledTimes(2)
    container.scrollTop = 0
    wheel(-48)
    expect(container.scrollTop).toBe(0)
    expect(terminalWheel).toHaveBeenCalledTimes(3)

    input.removeEventListener('wheel', terminalWheel)
    unmount()
    await waitFor(() => expect(terminalMocks.terminalInstance.dispose).toHaveBeenCalledOnce())
    expect(terminalMocks.kill).toHaveBeenCalledWith(7)
  })

  it('starts in the provided cwd when embedded in a project session', async () => {
    terminalMocks.available = true

    render(<TerminalSettings cwd="/tmp/current-project" />)

    await waitFor(() => {
      expect(terminalMocks.spawn).toHaveBeenCalledWith({
        cols: 80,
        rows: 24,
        cwd: '/tmp/current-project',
        requestId: expect.any(String),
      })
    })
  })

  it('preserves output and exit delivered before the spawn IPC reply without reviving the process', async () => {
    terminalMocks.available = true
    terminalMocks.spawn.mockImplementation(async (input) => {
      expect(input.requestId).toEqual(expect.any(String))
      const output = terminalMocks.onOutput.mock.calls.at(-1)![0]
      const exit = terminalMocks.onExit.mock.calls.at(-1)![0]
      output({ session_id: 91, requestId: 'another-start', data: 'wrong terminal' })
      output({ session_id: 7, requestId: input.requestId, data: 'startup prompt' })
      exit({ session_id: 7, requestId: input.requestId, code: 0 })
      return { session_id: 7, shell: '/bin/zsh', cwd: '/fixture' }
    })
    render(<TerminalSettings />)
    await waitFor(() => expect(terminalMocks.terminalInstance.write).toHaveBeenCalledWith('startup prompt'))
    expect(terminalMocks.terminalInstance.write).not.toHaveBeenCalledWith('wrong terminal')
    expect(screen.getByText('Exited')).toBeInTheDocument()
    expect(screen.queryByText('Running')).toBeNull()
  })

  it('writes matching terminal output events into xterm', async () => {
    terminalMocks.available = true
    let outputHandler: ((payload: { session_id: number; data: string }) => void) | undefined
    terminalMocks.onOutput.mockImplementation(async (handler) => {
      outputHandler = handler
      return vi.fn()
    })

    render(<TerminalSettings />)
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())

    act(() => {
      outputHandler?.({ session_id: 7, data: 'hello\r\n' })
      outputHandler?.({ session_id: 8, data: 'ignored\r\n' })
    })

    expect(terminalMocks.terminalInstance.write).toHaveBeenCalledWith('hello\r\n')
    expect(terminalMocks.terminalInstance.write).not.toHaveBeenCalledWith('ignored\r\n')
  })

  it('copies the terminal selection through the desktop clipboard on Windows shortcuts', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    terminalMocks.available = true
    terminalMocks.terminalInstance.hasSelection.mockReturnValue(true)
    terminalMocks.terminalInstance.getSelection.mockReturnValue('Microsoft Windows [Version 10.0.19045]')
    const writeText = vi.fn().mockResolvedValue(undefined)
    window.desktopHost = {
      ...browserHost,
      capabilities: { ...browserHost.capabilities, clipboard: true },
      clipboard: {
        readText: vi.fn(),
        writeText,
      },
    }

    render(<TerminalSettings />)
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())

    fireEvent.keyDown(screen.getByTestId('settings-terminal-frame'), { key: 'c', ctrlKey: true })

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('Microsoft Windows [Version 10.0.19045]')
    })
    fireEvent.keyDown(screen.getByTestId('settings-terminal-frame'), { key: 'C', ctrlKey: true, shiftKey: true })
    fireEvent.keyDown(screen.getByTestId('settings-terminal-frame'), { key: 'Insert', ctrlKey: true })

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(3)
    })
    expect(terminalMocks.terminalInstance.focus).toHaveBeenCalled()
  })

  it('pastes clipboard text into xterm on Windows paste shortcuts', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    terminalMocks.available = true
    const readText = vi.fn().mockResolvedValue('dir')
    window.desktopHost = {
      ...browserHost,
      capabilities: { ...browserHost.capabilities, clipboard: true },
      clipboard: {
        readText,
        writeText: vi.fn(),
      },
    }

    render(<TerminalSettings />)
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())

    fireEvent.keyDown(screen.getByTestId('settings-terminal-frame'), { key: 'v', ctrlKey: true })

    await waitFor(() => {
      expect(terminalMocks.terminalInstance.paste).toHaveBeenCalledWith('dir')
    })
    fireEvent.keyDown(screen.getByTestId('settings-terminal-frame'), { key: 'V', ctrlKey: true, shiftKey: true })
    fireEvent.keyDown(screen.getByTestId('settings-terminal-frame'), { key: 'Insert', shiftKey: true })

    await waitFor(() => {
      expect(terminalMocks.terminalInstance.paste).toHaveBeenCalledTimes(3)
    })
    expect(terminalMocks.terminalInstance.focus).toHaveBeenCalled()
  })

  it('does not intercept Ctrl+C as copy when the Windows terminal has no selection', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    terminalMocks.available = true
    const writeText = vi.fn().mockResolvedValue(undefined)
    window.desktopHost = {
      ...browserHost,
      capabilities: { ...browserHost.capabilities, clipboard: true },
      clipboard: {
        readText: vi.fn(),
        writeText,
      },
    }

    render(<TerminalSettings />)
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalled())

    const event = new window.KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: 'c',
    })
    screen.getByTestId('settings-terminal-frame').dispatchEvent(event)

    expect(event.defaultPrevented).toBe(false)
    expect(writeText).not.toHaveBeenCalled()
  })

  it('can preserve and reattach a running terminal runtime across unmounts', async () => {
    terminalMocks.available = true

    const first = render(<TerminalSettings runtimeId="shared-runtime" preserveOnUnmount />)
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalledTimes(1))

    first.unmount()
    expect(terminalMocks.kill).not.toHaveBeenCalled()

    render(<TerminalSettings runtimeId="shared-runtime" />)

    await waitFor(() => {
      expect(terminalMocks.terminalInstance.open).toHaveBeenCalledTimes(2)
    })
    expect(terminalMocks.spawn).toHaveBeenCalledTimes(1)

    destroyTerminalRuntime('shared-runtime')
  })

  it('repaints a running terminal when the app theme changes', async () => {
    terminalMocks.available = true
    // Pick themes by hand here: while following the system the OS decides the
    // dark half, so setTheme('dark') would resolve back to the light theme.
    useUIStore.getState().setFollowSystemTheme(false)
    useUIStore.getState().setTheme('dark')

    render(<TerminalSettings runtimeId="theme-runtime" />)
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalledTimes(1))

    const darkTheme = terminalMocks.terminalInstance.options.theme
    expect(darkTheme).toBeDefined()

    // The runtime outlives the component, so a terminal opened under one theme
    // used to keep that palette for the rest of the session.
    act(() => { useUIStore.getState().setTheme('white') })

    await waitFor(() => {
      expect(terminalMocks.terminalInstance.options.theme).not.toBe(darkTheme)
    })
    expect(terminalMocks.terminalInstance.options.theme).toHaveProperty('background')

    destroyTerminalRuntime('theme-runtime')
  })

  it('shows Windows-only startup shell controls in settings mode', () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      platform: 'Win32',
      userAgent: 'Windows',
    })

    render(<TerminalSettings showPreferences />)

    expect(screen.getAllByText('Startup shell')).toHaveLength(2)
    expect(screen.getByText('Use for new terminal sessions and after restart.')).toBeInTheDocument()
  })

  it('discards the old shell menu on connection replacement without restarting the terminal', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    terminalMocks.available = true
    render(<TerminalSettings showPreferences />)
    await waitFor(() => expect(terminalMocks.spawn).toHaveBeenCalledTimes(1))
    const save = useSettingsStore.getState().setDesktopTerminal
    const trigger = () => screen.getByRole('button', { name: 'System default' })
    fireEvent.click(trigger())
    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    act(() => {
      endConnection()
      fireEvent.keyDown(list, { key: 'Enter' })
    })
    expect(list).not.toBeInTheDocument()
    expect(trigger()).toBeEnabled()
    expect(save).not.toHaveBeenCalled()

    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('option', { name: /PowerShell 7/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save shell' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenCalledWith({ startupShell: 'pwsh', customShellPath: '' })
    expect(terminalMocks.spawn).toHaveBeenCalledTimes(1)
    expect(terminalMocks.kill).not.toHaveBeenCalled()
  })

  it('invalidates unsaved shell edits and the old Save action on connection replacement', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    render(<TerminalSettings showPreferences />)
    fireEvent.click(screen.getByRole('button', { name: 'System default' }))
    fireEvent.click(screen.getByRole('option', { name: /PowerShell 7/ }))
    const save = screen.getByRole('button', { name: 'Save shell' })
    act(() => {
      endConnection()
      fireEvent.click(save)
    })
    expect(useSettingsStore.getState().setDesktopTerminal).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'System default' })).toBeEnabled()
  })

  it('saves a custom Windows bash path from the terminal settings panel', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    terminalMocks.available = true
    terminalMocks.getBashPath.mockResolvedValue('C:\\Program Files\\Git\\bin\\bash.exe')

    render(<TerminalSettings showPreferences />)

    const input = await screen.findByDisplayValue('C:\\Program Files\\Git\\bin\\bash.exe')
    fireEvent.change(input, { target: { value: ' C:\\Tools\\Git\\bin\\bash.exe ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(terminalMocks.setBashPath).toHaveBeenCalledWith('C:\\Tools\\Git\\bin\\bash.exe')
    })
    expect(await screen.findByRole('button', { name: 'Saved' })).toBeInTheDocument()
  })

  it('shows an invalid path message when native bash path validation fails', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    terminalMocks.available = true
    terminalMocks.setBashPath.mockRejectedValue(new Error('terminal bash path does not exist'))

    render(<TerminalSettings showPreferences />)

    const input = await screen.findByPlaceholderText('Bash Path')
    fireEvent.change(input, { target: { value: 'C:\\missing\\bash.exe' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Path does not exist. Select a valid Bash executable.')).toBeInTheDocument()
  })

  it('selects a Windows bash path through the injected desktop host', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    terminalMocks.available = true
    const open = vi.fn().mockResolvedValue('C:\\Program Files\\Git\\bin\\bash.exe')
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        dialogs: true,
      },
      dialogs: {
        ...browserHost.dialogs,
        open,
      },
    }

    render(<TerminalSettings showPreferences />)

    await screen.findByPlaceholderText('Bash Path')
    fireEvent.click(screen.getByRole('button', { name: 'Browse for a Bash executable' }))

    expect(await screen.findByDisplayValue('C:\\Program Files\\Git\\bin\\bash.exe')).toBeInTheDocument()
    expect(open).toHaveBeenCalledWith({
      title: 'Bash Path',
      multiple: false,
      filters: [{
        name: 'Bash Executable',
        extensions: ['exe', '', 'bat', 'cmd', 'ps1'],
      }],
    })
  })
})
