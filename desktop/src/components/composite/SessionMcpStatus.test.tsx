import '@testing-library/jest-dom'
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { sessionsApi, type SessionInspectionResponse } from '@/api/sessions'
import { useSettingsStore } from '@/stores/settingsStore'
import { SessionMcpStatus, useSessionInspection, type SessionInspectorTab } from './SessionMcpStatus'

function inspection(sessionId: string, name: string) {
  return {
    active: true,
    status: {
      sessionId, workDir: '/repo', permissionMode: 'default',
      mcpServers: [{ name, status: 'connected' }],
    },
  }
}

describe('SessionMcpStatus', () => {
  const originalLocale = useSettingsStore.getState().locale

  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useSettingsStore.setState({ locale: originalLocale })
  })

  it('announces the connection and keeps keyboard focus while toggling details', async () => {
    const user = userEvent.setup()
    render(<SessionMcpStatus servers={[{ name: 'Docs', status: 'needs-auth', transport: 'sse' }]} />)
    const row = screen.getByRole('button', { name: 'Open Docs' })
    expect(row).toHaveAccessibleDescription('Sign-in required')
    await user.tab()
    expect(row).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(row).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('SSE')).toBeVisible()
    await user.keyboard(' ')
    expect(row).toHaveFocus()
    expect(row).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('SSE')).toBeNull()
  })

  it('keeps expanded details with the same scope when identical names change order', async () => {
    const user = userEvent.setup()
    const project = { name: 'Docs', scope: 'project', status: 'connected', toolCount: 2 } as const
    const personal = { name: 'Docs', scope: 'user', status: 'failed' } as const
    const { rerender } = render(<SessionMcpStatus servers={[project, personal]} />)
    await user.click(screen.getAllByRole('button', { name: 'Open Docs' })[0]!)
    expect(screen.getByText('Project')).toBeVisible()
    rerender(<SessionMcpStatus servers={[personal, project]} />)
    expect(screen.getByText('Project')).toBeVisible()
    expect(screen.queryByText('User')).toBeNull()
    expect(screen.getByText('2')).toBeVisible()
  })

  it('uses localized labels for in-flight, disabled and unrecognized states', () => {
    render(<SessionMcpStatus servers={[
      { name: 'Starting', status: 'pending' },
      { name: 'Checking', status: 'checking' },
      { name: 'Offline', status: 'disabled' },
      { name: 'Future', status: 'private-status' },
    ]} />)
    expect(screen.getByRole('list', { name: 'MCP servers' })).toBeVisible()
    expect(screen.getAllByText('Pending')).toHaveLength(2)
    expect(screen.getByText('Disabled')).toBeVisible()
    expect(screen.getByText('Unknown')).toBeVisible()
    expect(document.body.textContent).not.toContain('private-status')
  })

  it('caches each inspection tab and refreshes just the displayed result', async () => {
    const get = vi.spyOn(sessionsApi, 'getInspection')
      .mockResolvedValueOnce(inspection('one', 'Initial'))
      .mockResolvedValueOnce(inspection('one', 'Usage'))
      .mockResolvedValueOnce(inspection('one', 'Context'))
      .mockResolvedValueOnce(inspection('one', 'Refreshed'))
    const { result, rerender } = renderHook((tab: SessionInspectorTab) => useSessionInspection('one', tab), {
      initialProps: 'status' as SessionInspectorTab,
    })
    await waitFor(() => expect(result.current.result?.data).toEqual(inspection('one', 'Initial')))
    rerender('usage')
    await waitFor(() => expect(result.current.result?.data).toEqual(inspection('one', 'Usage')))
    rerender('context')
    await waitFor(() => expect(result.current.result?.data).toEqual(inspection('one', 'Context')))
    rerender('status')
    expect(result.current.result?.data).toEqual(inspection('one', 'Initial'))
    expect(get).toHaveBeenCalledTimes(3)
    expect(get).toHaveBeenNthCalledWith(2, 'one', { includeContext: false, signal: expect.any(AbortSignal) })
    expect(get).toHaveBeenNthCalledWith(3, 'one', {
      includeContext: true, contextOnly: true, timeout: 45_000, signal: expect.any(AbortSignal),
    })
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.result?.data).toEqual(inspection('one', 'Refreshed')))
    expect(get).toHaveBeenCalledTimes(4)
    expect(get).toHaveBeenLastCalledWith('one', { statusOnly: true, signal: expect.any(AbortSignal) })
    expect(result.current.tabResults.usage?.data).toEqual(inspection('one', 'Usage'))
    expect(result.current.tabResults.context?.data).toEqual(inspection('one', 'Context'))
  })

  it('invalidates completed and pending results across sessions and connection lifetimes', async () => {
    let finish!: (data: SessionInspectionResponse) => void
    const get = vi.spyOn(sessionsApi, 'getInspection')
      .mockResolvedValueOnce(inspection('one', 'Original'))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(inspection('two', 'Current'))
    const { result, rerender } = renderHook((id: string) => useSessionInspection(id, 'status'), {
      initialProps: 'one',
    })
    await waitFor(() => expect(result.current.result?.data).toEqual(inspection('one', 'Original')))
    rerender('two')
    expect(result.current.result).toBeUndefined()
    const oldSignal = get.mock.calls[1]![1]!.signal!
    act(() => endConnection())
    expect(oldSignal.aborted).toBe(true)
    await waitFor(() => expect(result.current.result?.data).toEqual(inspection('two', 'Current')))
    await act(async () => finish(inspection('two', 'Stale')))
    expect(result.current.result?.data).toEqual(inspection('two', 'Current'))
    expect(get).toHaveBeenCalledTimes(3)
  })
})
