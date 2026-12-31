import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TraceList } from './TraceList'
import { tracesApi } from '../api/traces'
import { useTabStore } from '../stores/tabStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useUIStore } from '../stores/uiStore'
import { TOUCH_H5_ATTRIBUTE } from '@/lib/touchH5'
import type { TraceSessionList } from '../types/trace'

vi.mock('../api/traces', () => ({
  tracesApi: {
    list: vi.fn(),
    deleteSession: vi.fn(),
    updateSettings: vi.fn(),
  },
}))

const { openTraceWindowMock, hostState } = vi.hoisted(() => ({
  openTraceWindowMock: vi.fn(async () => {}),
  /** Flipped per-test to model H5/browser, where there is no native window API. */
  hostState: { hasTraceHost: true },
}))

vi.mock('../lib/desktopHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/desktopHost')>()
  return {
    ...actual,
    getDesktopHost: () => ({
      ...actual.getDesktopHost(),
      trace: hostState.hasTraceHost ? { openWindow: openTraceWindowMock } : undefined,
    }),
  }
})

const traceList: TraceSessionList = {
  total: 1,
  storageDir: '/tmp/echoflow-code/traces',
  settings: {
    enabled: true,
    storageDir: '/tmp/echoflow-code/traces',
  },
  traces: [{
    sessionId: 'session-trace-list',
    session: {
      id: 'session-trace-list',
      title: 'Debug stuck agent',
      projectPath: '/tmp/project',
      workDir: '/tmp/project',
    },
    summary: {
      apiCalls: 3,
      failedCalls: 1,
      totalDurationMs: 4715,
      totalInputTokens: 1200,
      totalOutputTokens: 300,
      models: [
        { model: 'claude-sonnet-4-5-20250929', calls: 2 },
        { model: 'claude-haiku-4-5-20251001', calls: 1 },
        { model: 'gpt-5.5', calls: 1 },
      ],
      updatedAt: '2026-06-09T15:03:40.010Z',
    },
    fileSize: 2048,
    fileUpdatedAt: '2026-06-09T15:03:40.010Z',
  }],
}

const secondTraceList: TraceSessionList = {
  ...traceList,
  traces: [{
    ...traceList.traces[0]!,
    sessionId: 'session-trace-second-page',
    session: {
      id: 'session-trace-second-page',
      title: 'Second trace session',
      projectPath: '/tmp/second-project',
      workDir: '/tmp/second-project',
    },
    summary: {
      ...traceList.traces[0]!.summary,
      apiCalls: 1,
      failedCalls: 0,
      models: [{ model: 'gpt-5.5', calls: 1 }],
    },
  }],
}

async function findTraceRow(title: RegExp) {
  return await screen.findByRole('listitem', { name: title })
}

function confirmTraceDelete(row: HTMLElement) {
  fireEvent.click(within(row).getByRole('button', { name: 'Delete trace' }))
  const dialog = screen.getByRole('dialog', { name: 'Delete trace session' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
  return dialog
}

describe('TraceList', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState({ tabs: [], activeTabId: null })
    hostState.hasTraceHost = true
    vi.mocked(tracesApi.list).mockReset().mockResolvedValue(traceList)
    vi.mocked(tracesApi.deleteSession).mockReset().mockResolvedValue({ sessionId: 'session-trace-list', deleted: true })
    vi.mocked(tracesApi.updateSettings).mockReset().mockResolvedValue(traceList.settings)
    useSettingsStore.setState({
      traceCapture: { enabled: true, storageDir: '/tmp/echoflow-code/traces' },
    })
    useUIStore.setState({ toasts: [] })
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    useTabStore.setState({ tabs: [], activeTabId: null })
    useSettingsStore.setState({ locale: 'en' })
  })

  it('turns trace capture off from the list header and refreshes the badge', async () => {
    vi.mocked(tracesApi.updateSettings).mockResolvedValue({ ...traceList.settings, enabled: false })
    vi.mocked(tracesApi.list)
      .mockResolvedValueOnce(traceList)
      .mockResolvedValueOnce({ ...traceList, settings: { ...traceList.settings, enabled: false } })

    render(<TraceList />)
    await screen.findByText('Collecting')

    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Collect agent traces' }))
    })

    await waitFor(() => {
      expect(useSettingsStore.getState().traceCapture.enabled).toBe(false)
    })
    await screen.findByText('Paused')
  })

  it('keeps the capture switch on when the save fails and says so', async () => {
    vi.mocked(tracesApi.updateSettings).mockRejectedValue(new Error('server refused'))
    vi.mocked(tracesApi.list).mockResolvedValue(traceList)

    render(<TraceList />)
    await screen.findByText('Collecting')

    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Collect agent traces' }))
    })

    await waitFor(() => {
      expect(useUIStore.getState().toasts.at(-1)).toMatchObject({
        type: 'error',
        message: "Couldn't save the trace capture setting",
      })
    })
    expect(useSettingsStore.getState().traceCapture.enabled).toBe(true)
  })

  it('keeps the saved capture status visible when the subsequent refresh fails', async () => {
    vi.mocked(tracesApi.updateSettings).mockResolvedValue({ ...traceList.settings, enabled: false })
    vi.mocked(tracesApi.list).mockResolvedValueOnce(traceList).mockRejectedValueOnce(new Error('refresh failed'))
    render(<TraceList />)
    const row = await findTraceRow(/Debug stuck agent/)
    const capture = screen.getByRole('switch', { name: 'Collect agent traces' })
    fireEvent.click(capture)
    expect(await screen.findByRole('alert')).toHaveTextContent('refresh failed')
    expect(row).toBeInTheDocument()
    expect(capture).not.toBeChecked()
    expect(screen.getByText('Paused')).toBeInTheDocument()
  })

  it('keeps one poll in flight and aborts it when the settings page closes', async () => {
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      vi.mocked(tracesApi.list).mockResolvedValueOnce(traceList).mockImplementationOnce((_query, options) => {
        signal = options?.signal
        return new Promise(() => {})
      })
      const view = render(<TraceList />)
      await act(async () => { await Promise.resolve() })
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(tracesApi.list).toHaveBeenCalledTimes(2)
      expect(signal?.aborted).toBe(false)
      view.unmount()
      expect(signal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts an obsolete search and ignores its late response', async () => {
    let firstSignal: AbortSignal | undefined
    let resolveFirst!: (data: TraceSessionList) => void
    vi.mocked(tracesApi.list).mockImplementationOnce((_query, options) => {
      firstSignal = options?.signal
      return new Promise((resolve) => { resolveFirst = resolve })
    }).mockResolvedValueOnce(secondTraceList)
    render(<TraceList />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'second' } })
    await findTraceRow(/Second trace session/)
    expect(firstSignal?.aborted).toBe(true)
    await act(async () => { resolveFirst(traceList) })
    expect(screen.queryByRole('listitem', { name: /Debug stuck agent/ })).not.toBeInTheDocument()
  })

  it('renders rows with title, model chips, failure count and metrics', async () => {
    render(<TraceList />)

    const row = await findTraceRow(/Debug stuck agent/)
    expect(tracesApi.list).toHaveBeenCalledWith({ limit: 50, offset: 0, query: '' }, expect.objectContaining({ signal: expect.any(AbortSignal) }))

    // header: storage dir + collection badge + aggregate chips
    expect(screen.getByText('/tmp/echoflow-code/traces')).toBeInTheDocument()
    expect(screen.getByText('Collecting')).toBeInTheDocument()
    expect(screen.getByText('Sessions')).toBeInTheDocument()

    // row line 1: model chips use short names, capped at 2 with a "+N" overflow chip
    expect(within(row).getByText('sonnet-4-5')).toBeInTheDocument()
    expect(within(row).getByText('haiku-4-5')).toBeInTheDocument()
    expect(within(row).getByText('+1')).toBeInTheDocument()
    expect(within(row).queryByText('gpt-5.5')).not.toBeInTheDocument()
    expect(within(row).getByText('sonnet-4-5')).toHaveAttribute('title', 'claude-sonnet-4-5-20250929 x2')

    // row line 1: failed-call indicator
    expect(within(row).getByTitle('Failed')).toHaveTextContent('1')

    expect(within(row).getByText('session-trace-list')).toHaveAttribute('title', 'session-trace-list')
    expect(within(row).getByText('/tmp/project')).toBeInTheDocument()

    // right metrics: calls / duration / compact tokens
    expect(within(row).getByText('3')).toBeInTheDocument()
    // '4.71s', not '4.7s': the list used to carry its own formatter with one
    // decimal. It now shares formatDurationMs with the detail view, which is the
    // whole point — see the minutes case below.
    expect(within(row).getByText('4.71s')).toBeInTheDocument()
    expect(within(row).getByText('1.5k')).toBeInTheDocument()
  })

  it('keeps long capture guidance out of the filter bar and available on demand', async () => {
    render(<TraceList />)
    await findTraceRow(/Debug stuck agent/)

    const search = screen.getByRole('search')
    expect(within(search).getByRole('searchbox')).toHaveAccessibleName('Search title, session ID, or project path')
    expect(within(search).getByRole('button', { name: 'Refresh trace' })).toBeEnabled()
    expect(screen.queryByText(/New sessions write compact requests/)).not.toBeInTheDocument()
    const help = screen.getByRole('button', { name: 'What is Agent Trace?' })
    fireEvent.click(help)
    const dialog = await screen.findByRole('dialog', { name: 'What is Agent Trace?' })
    expect(dialog).toHaveTextContent(/New sessions write compact requests/)
    expect(screen.getByRole('switch', { name: 'Collect agent traces' })).toBeChecked()
    expect(tracesApi.updateSettings).not.toHaveBeenCalled()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(help).toHaveFocus()
  })

  it('retains long identifiers and exact metrics in a flexible inspectable row', async () => {
    const sessionId = 'session-' + '1a2b'.repeat(32)
    const title = 'Long trace ' + 'test'.repeat(100)
    const projectPath = '/tmp/' + 'nested/'.repeat(60)
    const model = 'provider/' + 'model'.repeat(60)
    const trace = traceList.traces[0]!
    vi.mocked(tracesApi.list).mockResolvedValue({
      ...traceList,
      storageDir: projectPath + 'traces',
      traces: [{
        ...trace,
        sessionId,
        session: { id: sessionId, title, projectPath, workDir: projectPath },
        summary: { ...trace.summary, models: [{ model, calls: 3 }], totalInputTokens: 123456789 },
      }],
    })
    render(<TraceList />)

    const row = await findTraceRow(/Long trace/)
    expect(screen.getByText(projectPath + 'traces')).toHaveClass('truncate')
    expect(within(row).getByText(title)).toHaveAttribute('title', title)
    expect(within(row).getByText(projectPath)).toHaveAttribute('title', projectPath)
    expect(within(row).getByText(sessionId)).toHaveAttribute('title', sessionId)
    expect(within(row).getByText(model)).toHaveClass('truncate')
    expect(within(row).getByText('123.5M')).toHaveAttribute('title', '123457089')
    const open = within(row).getByRole('button', { name: /Long trace/ })
    expect(open).toHaveClass('min-w-0', 'focus-visible:ring-2')
    fireEvent.click(open)
    expect(useTabStore.getState().activeTabId).toBe('__trace__' + sessionId)
  })

  it('exposes touch-sized filter and row actions without hover on H5', async () => {
    document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, 'true')
    try {
      render(<TraceList />)
      const row = await findTraceRow(/Debug stuck agent/)
      expect(screen.getByRole('searchbox')).toHaveClass('h-11')
      expect(screen.getByRole('button', { name: 'Refresh trace' })).toHaveClass('h-11', 'w-11')
      for (const name of ['Open in separate window', 'Delete trace']) {
        const action = within(row).getByRole('button', { name })
        expect(action).toHaveClass('h-11', 'w-11')
        expect(action.closest('.opacity-0')).toBeNull()
        action.focus()
        expect(action).toHaveFocus()
      }
      fireEvent.click(within(row).getByRole('button', { name: 'Delete trace' }))
      expect(screen.getByRole('dialog', { name: 'Delete trace session' })).toBeVisible()
      expect(useTabStore.getState().activeTabId).toBeNull()
    } finally {
      document.documentElement.removeAttribute(TOUCH_H5_ATTRIBUTE)
    }
  })

  it('localizes a trace whose session title is still the placeholder', async () => {
    vi.mocked(tracesApi.list).mockResolvedValue({
      ...traceList,
      traces: [{
        ...traceList.traces[0]!,
        session: {
          ...(traceList.traces[0]!.session ?? {}),
          id: traceList.traces[0]!.session?.id ?? '',
          projectPath: traceList.traces[0]!.session?.projectPath ?? '',
          workDir: traceList.traces[0]!.session?.workDir ?? null,
          title: 'New Session',
        },
      }],
    })

    render(<TraceList />)

    const row = await findTraceRow(/Untitled Session/)
    expect(within(row).queryByText('New Session')).not.toBeInTheDocument()
  })

  // Regression: the list had a private formatDuration that stopped at seconds, so a
  // 12-minute session read "739.0s" here while the detail view — same field, same
  // t('trace.modelTime') label, shared formatter — read "12m 19s". Anything over a
  // minute exposes the fork, which is why no existing fixture caught it.
  it('renders a duration over a minute the same way the detail view does', async () => {
    vi.mocked(tracesApi.list).mockResolvedValue({
      ...traceList,
      traces: [{
        ...traceList.traces[0]!,
        summary: { ...traceList.traces[0]!.summary, totalDurationMs: 739_000 },
      }],
    })

    render(<TraceList />)
    const row = await findTraceRow(/Debug stuck agent/)

    expect(within(row).getByText('12m 19s')).toBeInTheDocument()
  })

  it('opens a trace tab when the row is clicked or activated via keyboard', async () => {
    render(<TraceList />)

    fireEvent.click(await screen.findByText('Debug stuck agent'))

    expect(useTabStore.getState().activeTabId).toBe('__trace__session-trace-list')
    const traceTab = useTabStore.getState().tabs.find((tab) => tab.type === 'trace')
    expect(traceTab?.traceSessionId).toBe('session-trace-list')
    // Titled with the session itself — the tab bar's trace glyph carries the
    // type, so a "Model trace: " prefix would only eat the visible width.
    expect(traceTab?.title).toBe('Debug stuck agent')

    useTabStore.setState({ tabs: [], activeTabId: null })
    fireEvent.keyDown(within(await findTraceRow(/Debug stuck agent/)).getByRole('button', { name: /Debug stuck agent/ }), { key: 'Enter' })

    expect(useTabStore.getState().activeTabId).toBe('__trace__session-trace-list')
  })

  it('runs inline actions without triggering the row click', async () => {
    render(<TraceList />)

    const row = await findTraceRow(/Debug stuck agent/)
    expect(row).not.toHaveAttribute('role', 'button')
    fireEvent.click(within(row).getByRole('button', { name: 'Open in separate window' }))

    expect(openTraceWindowMock).toHaveBeenCalledWith('session-trace-list')
    expect(useTabStore.getState().activeTabId).toBeNull()

    // The row actions cover only what a row click cannot express. A separate
    // "open" button would just duplicate the click and crowd the hover strip.
    expect(within(row).getAllByRole('button').map((button) => button.getAttribute('aria-label')))
      .toEqual([null, 'Open in separate window', 'Delete trace'])
  })

  it('opens a browser tab instead of a dead button when there is no desktop shell', async () => {
    hostState.hasTraceHost = false
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    render(<TraceList />)

    const row = await findTraceRow(/Debug stuck agent/)
    fireEvent.click(within(row).getByRole('button', { name: 'Open in separate window' }))

    expect(openTraceWindowMock).not.toHaveBeenCalled()
    expect(openSpy).toHaveBeenCalledWith(
      expect.stringContaining('traceWindow=1'),
      '_blank',
      'noopener,noreferrer',
    )
    expect(openSpy.mock.calls[0]?.[0]).toContain('traceSessionId=session-trace-list')
    openSpy.mockRestore()
  })

  it('requires confirmation before deleting a trace session', async () => {
    vi.mocked(tracesApi.list)
      .mockResolvedValueOnce(traceList)
      .mockResolvedValueOnce({ ...traceList, traces: [], total: 0 })

    render(<TraceList />)

    const row = await findTraceRow(/Debug stuck agent/)
    fireEvent.click(within(row).getByRole('button', { name: 'Delete trace' }))

    expect(tracesApi.deleteSession).not.toHaveBeenCalled()
    expect(screen.getByText('Delete trace data for "Debug stuck agent"? Chat history is not deleted.')).toBeInTheDocument()

    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete trace session' })).getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(tracesApi.deleteSession).toHaveBeenCalledWith('session-trace-list')
    })
    await waitFor(() => {
      expect(screen.queryByText('Debug stuck agent')).not.toBeInTheDocument()
    })
    expect(tracesApi.list).toHaveBeenNthCalledWith(2, { limit: 50, offset: 0, query: '' }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(useTabStore.getState().activeTabId).toBeNull()
  })

  it('shows a delete failure inside the confirmation and keeps the list on cancel', async () => {
    vi.mocked(tracesApi.deleteSession).mockRejectedValueOnce(new Error('trace is locked'))
    render(<TraceList />)
    const row = await findTraceRow(/Debug stuck agent/)
    const dialog = confirmTraceDelete(row)

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('trace is locked')
    const remove = within(dialog).getByRole('button', { name: 'Delete' })
    remove.focus()
    expect(remove).toHaveFocus()
    expect(remove).toHaveAccessibleDescription('trace is locked')
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).not.toHaveAccessibleDescription()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(row).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(tracesApi.list).toHaveBeenCalledTimes(1)
    fireEvent.click(within(row).getByRole('button', { name: 'Delete trace' }))
    const retry = within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' })
    expect(retry).not.toHaveAttribute('aria-describedby')
    await act(async () => { fireEvent.click(retry) })
    expect(tracesApi.deleteSession).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('invalidates a pending page after deletion and keeps the remaining rows if refresh fails', async () => {
    let resolvePage!: (data: TraceSessionList) => void
    vi.mocked(tracesApi.list)
      .mockResolvedValueOnce({ ...traceList, traces: [...traceList.traces, ...secondTraceList.traces], total: 3 })
      .mockImplementationOnce(() => new Promise((resolve) => { resolvePage = resolve }))
      .mockRejectedValueOnce(new Error('refresh unavailable'))
      .mockResolvedValueOnce(secondTraceList)

    render(<TraceList />)
    const deletedRow = await findTraceRow(/Debug stuck agent/)
    const remainingRow = await findTraceRow(/Second trace session/)
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    confirmTraceDelete(deletedRow)
    await act(async () => { await Promise.resolve() })

    expect(vi.mocked(tracesApi.list).mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    await act(async () => { resolvePage(traceList) })
    expect(screen.queryByText('Debug stuck agent')).not.toBeInTheDocument()
    expect(remainingRow).toBeInTheDocument()
    expect(screen.getByText('Showing 1 of 2')).toBeInTheDocument()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('refresh unavailable')
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await screen.findByText('Showing 1 of 1')
    expect(tracesApi.deleteSession).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('refreshes the latest filter if the search debounce finishes during a delete', async () => {
    let finishDelete!: () => void
    vi.mocked(tracesApi.deleteSession).mockImplementationOnce((sessionId) => new Promise((resolve) => {
      finishDelete = () => resolve({ sessionId, deleted: true })
    }))
    vi.mocked(tracesApi.list).mockResolvedValueOnce(traceList).mockResolvedValue(secondTraceList)
    render(<TraceList />)
    const row = await findTraceRow(/Debug stuck agent/)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'second' } })
    confirmTraceDelete(row)
    await screen.findByText('Second trace session')

    await act(async () => { finishDelete() })
    expect(tracesApi.list).toHaveBeenLastCalledWith(
      { limit: 50, offset: 0, query: 'second' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(screen.getByRole('searchbox')).toHaveValue('second')
    expect(screen.getByText('Second trace session')).toBeInTheDocument()
  })

  it('announces a failed load and retries from inside the error', async () => {
    vi.mocked(tracesApi.list)
      .mockRejectedValueOnce(new Error('trace store unreachable'))
      .mockResolvedValueOnce(traceList)

    render(<TraceList />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('trace store unreachable')

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))

    expect(await findTraceRow(/Debug stuck agent/)).toBeInTheDocument()
    expect(screen.getByText('/tmp/echoflow-code/traces')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('loads additional trace pages instead of fetching all rows at once', async () => {
    vi.mocked(tracesApi.list)
      .mockResolvedValueOnce({ ...traceList, total: 2 })
      .mockResolvedValueOnce({ ...secondTraceList, total: 2 })

    render(<TraceList />)

    expect(await screen.findByText('Debug stuck agent')).toBeInTheDocument()
    expect(screen.getByText('Showing 1 of 2')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))

    expect(await screen.findByText('Second trace session')).toBeInTheDocument()
    expect(screen.getByText('Showing 2 of 2')).toBeInTheDocument()
    expect(tracesApi.list).toHaveBeenNthCalledWith(1, { limit: 50, offset: 0, query: '' }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(tracesApi.list).toHaveBeenNthCalledWith(2, { limit: 50, offset: 1, query: '' }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('keeps loaded rows and retries a failed page at the same filtered offset', async () => {
    vi.mocked(tracesApi.list)
      .mockResolvedValueOnce(traceList)
      .mockResolvedValueOnce({ ...traceList, total: 2 })
      .mockRejectedValueOnce(new Error('next page unavailable'))
      .mockResolvedValueOnce({ ...secondTraceList, total: 2 })

    render(<TraceList />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: ' session- ' } })
    const more = await screen.findByRole('button', { name: 'Load more' })
    const firstRow = await findTraceRow(/Debug stuck agent/)
    fireEvent.click(more)

    expect(await screen.findByRole('alert')).toHaveTextContent('next page unavailable')
    expect(firstRow).toBeInTheDocument()
    expect(screen.getByText('Showing 1 of 2')).toBeInTheDocument()
    const retry = screen.getByRole('button', { name: 'Retry' })
    expect(retry).toBe(more)
    expect(retry).toHaveAccessibleDescription(/next page unavailable/)
    fireEvent.click(retry)

    await findTraceRow(/Second trace session/)
    expect(tracesApi.list).toHaveBeenLastCalledWith(
      { limit: 50, offset: 1, query: 'session-' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(firstRow).toBeInTheDocument()
    expect(screen.getByText('Showing 2 of 2')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the loaded range when a refresh spans multiple server pages', async () => {
    const firstPage = { ...traceList, total: 2 }
    const lastPage = { ...secondTraceList, total: 2 }
    vi.mocked(tracesApi.list)
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(lastPage)
      .mockResolvedValueOnce(firstPage)
      .mockRejectedValueOnce(new Error('last refresh page unavailable'))
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(lastPage)

    render(<TraceList />)
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    const secondRow = await findTraceRow(/Second trace session/)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh trace' })) })

    expect(secondRow).toBeInTheDocument()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('last refresh page unavailable')
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByText('Showing 2 of 2')).toBeInTheDocument()
    expect(tracesApi.list).toHaveBeenLastCalledWith(
      { limit: 1, offset: 1, query: '' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
  })

  it('sends title search text to the trace list API', async () => {
    render(<TraceList />)

    await screen.findByText('Debug stuck agent')
    fireEvent.change(screen.getByPlaceholderText('Search title, session ID, or project path'), {
      target: { value: 'stuck agent' },
    })

    await waitFor(() => {
      expect(tracesApi.list).toHaveBeenLastCalledWith({ limit: 50, offset: 0, query: 'stuck agent' }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    })
  })

  it('distinguishes an empty filter from an empty trace store and clears the search', async () => {
    const empty = { ...traceList, traces: [], total: 0 }
    vi.mocked(tracesApi.list).mockResolvedValueOnce(traceList).mockResolvedValue(empty)
    render(<TraceList />)
    await findTraceRow(/Debug stuck agent/)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'unmatched' } })
    expect(await screen.findByText('No matching records')).toBeInTheDocument()
    expect(screen.queryByText('No trace records yet')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(await screen.findByText('No trace records yet')).toBeInTheDocument()
    expect(screen.getByRole('searchbox')).toHaveValue('')
  })

  it('shows the paused badge when capture is disabled', async () => {
    vi.mocked(tracesApi.list).mockResolvedValue({
      ...traceList,
      settings: { enabled: false, storageDir: '/tmp/echoflow-code/traces' },
    })

    render(<TraceList />)

    expect(await screen.findByText('Paused')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Collect agent traces' })).not.toBeChecked()
    expect(screen.queryByText('Collecting')).not.toBeInTheDocument()
  })
})
