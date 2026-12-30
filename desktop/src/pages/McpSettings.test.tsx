import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { sessionsApi, type SessionInspectionResponse } from '@/api/sessions'
import * as phone from '@/lib/phoneWorkspace'
import { useMcpStore } from '@/stores/mcpStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { SETTINGS_TAB_ID, useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import type { McpServerRecord } from '@/types/mcp'
import { McpSettings } from './McpSettings'

const first = {
  id: 'aaaaaaaa-1111-2222-3333-444444444444', title: 'First project', messageCount: 1,
  createdAt: '', modifiedAt: '', workDir: '/repo', projectPath: '/repo', workDirExists: true,
}
const second = { ...first, id: 'bbbbbbbb-1111-2222-3333-444444444444', title: 'Second project' }

function inspection(sessionId: string, name = 'Project tools') {
  return {
    active: true,
    status: {
      sessionId, workDir: '/repo', permissionMode: 'default',
      mcpServers: [{ name, status: 'connected' }],
    },
  }
}

describe('McpSettings session inspection and desktop management', () => {
  const locale = useSettingsStore.getState().locale
  const originalGetInspection = sessionsApi.getInspection
  let workspace: phone.PhoneWorkspace

  beforeEach(() => {
    workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
    vi.spyOn(sessionsApi, 'getInspection').mockResolvedValue(inspection(first.id))
    vi.spyOn(useMcpStore.getState(), 'fetchServersForKnownProjects').mockResolvedValue(undefined)
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState({
      activeTabId: SETTINGS_TAB_ID,
      tabs: [
        { type: 'session', sessionId: first.id, title: first.title, status: 'idle' },
        { type: 'settings', sessionId: SETTINGS_TAB_ID, title: 'Settings', status: 'idle' },
      ],
    })
    useSessionStore.setState({ activeSessionId: first.id, sessions: [second, first] })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useMcpStore.setState(useMcpStore.getInitialState(), true)
    useSessionStore.setState(useSessionStore.getInitialState(), true)
    useTabStore.setState(useTabStore.getInitialState(), true)
    useUIStore.setState({ activeModal: null })
    useSettingsStore.setState({ locale })
  })

  it.each(['local', 'lan', 'remote'])('reads only session status on %s while Settings has focus', async host => {
    if (host === 'local') workspace.projectRoot = '/repo'
    workspace.remote = host === 'remote'
    const request = vi.spyOn(workspace, 'request').mockResolvedValue(Response.json(inspection(first.id)))
    vi.mocked(sessionsApi.getInspection).mockImplementationOnce(originalGetInspection)
    render(<McpSettings />)
    expect(useMcpStore.getState().fetchServersForKnownProjects).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledExactlyOnceWith(
      'GET', `/api/sessions/${first.id}/inspection?statusOnly=1`, expect.any(AbortSignal), undefined,
    )
    expect(await screen.findByText('Project tools')).toBeVisible()
    expect(screen.getByText('connected')).toBeVisible()
    expect(screen.getByRole('combobox', { name: 'Choose a chat' })).toHaveValue(first.id)
    expect(screen.getByRole('button', { name: 'Refresh' })).toHaveClass('min-h-11')
    expect(screen.queryByRole('button', { name: /Import|Add server|Reconnect/ })).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
  })

  it('drops a completed status when the same chat id is restored on a different phone host', async () => {
    const get = vi.mocked(sessionsApi.getInspection)
      .mockResolvedValueOnce(inspection(first.id, 'Old connection'))
      .mockResolvedValueOnce(inspection(first.id, 'Current connection'))
    const view = render(<McpSettings />)
    expect(await screen.findByText('Old connection')).toBeVisible()
    const next = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    next.connected = true
    vi.mocked(phone.getPhoneWorkspace).mockReturnValue(next)
    vi.mocked(phone.getPhoneTransport).mockReturnValue(next)
    view.rerender(<McpSettings />)
    expect(screen.queryByText('Old connection')).toBeNull()
    expect(await screen.findByText('Current connection')).toBeVisible()
    expect(get).toHaveBeenCalledTimes(2)
    expect(get).toHaveBeenLastCalledWith(first.id, { statusOnly: true, signal: expect.any(AbortSignal) })
  })

  it('does not carry a manually selected chat or its pending response to another host', async () => {
    useSessionStore.setState({ activeSessionId: null })
    let finish!: (value: SessionInspectionResponse) => void
    const get = vi.mocked(sessionsApi.getInspection).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const view = render(<McpSettings />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: first.id } })
    const signal = get.mock.calls[0]![1]!.signal!
    const next = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    next.connected = true
    vi.mocked(phone.getPhoneWorkspace).mockReturnValue(next)
    vi.mocked(phone.getPhoneTransport).mockReturnValue(next)
    view.rerender(<McpSettings />)
    expect(signal.aborted).toBe(true)
    await act(async () => finish(inspection(first.id, 'Previous host')))
    expect(screen.getByRole('combobox')).toHaveValue('')
    expect(screen.queryByText('Previous host')).toBeNull()
    expect(screen.queryByRole('button', { name: 'View conversation' })).toBeNull()
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('uses the restored active chat after reconnecting through the same phone port', async () => {
    const get = vi.mocked(sessionsApi.getInspection)
      .mockResolvedValueOnce(inspection(second.id, 'Previous choice'))
      .mockResolvedValueOnce(inspection(first.id, 'Restored chat'))
    useSessionStore.setState({ activeSessionId: null })
    render(<McpSettings />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: second.id } })
    expect(await screen.findByText('Previous choice')).toBeVisible()

    act(() => endConnection())
    act(() => useSessionStore.setState({ activeSessionId: first.id, sessions: [second, first] }))
    expect(screen.getByRole('combobox')).toHaveValue(first.id)
    expect(await screen.findByText('Restored chat')).toBeVisible()
    expect(screen.queryByText('Previous choice')).toBeNull()
    expect(get).toHaveBeenCalledTimes(2)
    expect(get).toHaveBeenLastCalledWith(first.id, { statusOnly: true, signal: expect.any(AbortSignal) })
  })

  it('expands only public connection details without probing servers or opening management', async () => {
    const server = {
      name: 'Project tools', status: 'connected', transport: 'http', scope: 'project', toolCount: 0,
      configLocation: '/fixture/config', statusDetail: 'private-detail',
      config: { url: 'private-host', headers: { Authorization: 'private-key' } },
    }
    const get = vi.mocked(sessionsApi.getInspection)
      .mockResolvedValueOnce({ active: true, status: { ...inspection(first.id).status, mcpServers: [server] } })
      .mockResolvedValueOnce(inspection(second.id))
    const probe = vi.spyOn(useMcpStore.getState(), 'refreshServerStatus').mockRejectedValue(new Error('Unexpected probe'))
    const reconnect = vi.spyOn(useMcpStore.getState(), 'reconnectServer').mockRejectedValue(new Error('Unexpected reconnect'))
    render(<McpSettings />)
    const row = await screen.findByRole('button', { name: 'Open Project tools' })
    expect(row).toHaveClass('min-h-11')
    expect(row).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(row)
    expect(row).toHaveAttribute('aria-expanded', 'true')
    const details = within(document.getElementById(row.getAttribute('aria-controls')!)!)
    expect(details.getByText('Streamable HTTP')).toBeVisible()
    expect(details.getByText('Project')).toBeVisible()
    expect(details.getByText('connected')).toBeVisible()
    expect(details.getByText('Registered Tools')).toBeVisible()
    expect(details.getByText('0')).toBeVisible()
    expect(document.body.textContent).not.toMatch(/private-|fixture\/config/)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('button', { name: /Import|Add server|Reconnect/ })).toBeNull()
    fireEvent.click(row)
    expect(screen.queryByText('Registered Tools')).toBeNull()
    fireEvent.click(row)
    expect(get).toHaveBeenCalledTimes(1)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: second.id } })
    const next = await screen.findByRole('button', { name: 'Open Project tools' })
    expect(next).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(next)
    expect(screen.getAllByText('Unknown')).toHaveLength(2)
    expect(screen.queryByText('Registered Tools')).toBeNull()
    expect(get).toHaveBeenCalledTimes(2)
    expect(useMcpStore.getState().fetchServersForKnownProjects).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    expect(reconnect).not.toHaveBeenCalled()
  })

  it('distinguishes a failed or missing MCP lookup from a confirmed empty list', async () => {
    const previous = inspection(first.id)
    const get = vi.mocked(sessionsApi.getInspection)
      .mockResolvedValueOnce({ ...previous, errors: { mcp: 'private-reason' } })
      .mockResolvedValueOnce({ active: true, status: { ...previous.status, mcpServers: undefined } })
      .mockResolvedValueOnce({ active: true, status: { ...previous.status, mcpServers: [] } })
    render(<McpSettings />)
    expect(await screen.findByRole('alert')).not.toHaveTextContent('private-reason')
    expect(screen.queryByText('Project tools')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.queryByText('No MCP servers available')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('No MCP servers available')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(get).toHaveBeenCalledTimes(3)
  })

  it('aborts stale selections without activating a chat or changing the Settings tab', async () => {
    useSessionStore.setState({
      activeSessionId: null,
      sessions: [first, second, { ...first, id: 'team-member:synthetic', title: 'Synthetic member' }],
    })
    let finish!: (value: SessionInspectionResponse) => void
    const get = vi.mocked(sessionsApi.getInspection)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(inspection(second.id, 'Current server'))
    render(<McpSettings />)
    const picker = screen.getByRole('combobox', { name: 'Choose a chat' })
    expect(picker).toHaveValue('')
    expect(picker).toHaveClass('min-h-11')
    expect(screen.queryByText('Synthetic member')).toBeNull()
    expect(get).not.toHaveBeenCalled()
    fireEvent.change(picker, { target: { value: first.id } })
    const signal = get.mock.calls[0]![1]!.signal!
    fireEvent.change(picker, { target: { value: second.id } })
    expect(signal.aborted).toBe(true)
    expect(await screen.findByText('Current server')).toBeVisible()
    await act(async () => finish(inspection(first.id, 'Stale server')))
    expect(screen.queryByText('Stale server')).toBeNull()
    expect(useSessionStore.getState().activeSessionId).toBeNull()
    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    act(() => useSessionStore.setState({ sessions: [first] }))
    expect(screen.queryByText('Current server')).toBeNull()
    expect(picker).toHaveValue('')
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('follows a restored Lean chat and allows selecting a standard chat', async () => {
    useSessionStore.setState({ activeSessionId: null, sessions: [first, { ...second, agentProfile: 'lean' }] })
    render(<McpSettings />)
    act(() => useSessionStore.setState({ activeSessionId: second.id }))
    expect(screen.getByText(/Lean mode, which does not use MCP servers/)).toBeVisible()
    expect(sessionsApi.getInspection).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: first.id } })
    expect(await screen.findByText('Project tools')).toBeVisible()
    expect(sessionsApi.getInspection).toHaveBeenCalledTimes(1)
  })

  it('offers retry and search for unavailable history without inspecting a stale active id', () => {
    const fetchSessions = vi.fn().mockResolvedValue(undefined)
    useSessionStore.setState({ sessions: [], isLoading: true, fetchSessions })
    render(<McpSettings />)
    expect(screen.getByRole('status')).toBeVisible()
    act(() => useSessionStore.setState({ isLoading: false, error: 'private-error' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Session list failed to load')
    expect(screen.getByRole('alert')).not.toHaveTextContent('private-error')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(fetchSessions).toHaveBeenCalledTimes(1)
    act(() => useSessionStore.setState({ error: null }))
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
    expect(useUIStore.getState().activeModal).toBe('globalSearch')
    expect(sessionsApi.getInspection).not.toHaveBeenCalled()
  })

  it.each(['disconnected', 'missing'])('keeps management unmounted when the phone host is %s', host => {
    vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
    workspace.connected = false
    if (host === 'missing') vi.mocked(phone.getPhoneWorkspace).mockReturnValue(null)
    render(<McpSettings />)
    expect(useMcpStore.getState().fetchServersForKnownProjects).not.toHaveBeenCalled()
    expect(sessionsApi.getInspection).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Add server' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'View conversation' })).toBeNull()
  })

  it('distinguishes identical titles and id prefixes and excludes archived sessions', () => {
    const other = { ...first, id: 'aaaaaaaa-1111-2222-3333-444444444445' }
    useSessionStore.setState({ activeSessionId: null, sessions: [first, other, { ...second, archived: true }] })
    render(<McpSettings />)
    const options = screen.getAllByRole('option', { name: /First project/ })
    expect(options).toHaveLength(2)
    expect(options[0]!.textContent).not.toBe(options[1]!.textContent)
    expect(screen.queryByRole('option', { name: /Second project/ })).toBeNull()
    expect(sessionsApi.getInspection).not.toHaveBeenCalled()
  })

  it('hides inactive CLI snapshots and opens the selected chat only on demand', async () => {
    const open = vi.spyOn(useSessionStore.getState(), 'openHistoricalSession').mockImplementation(() => {})
    vi.mocked(sessionsApi.getInspection).mockResolvedValueOnce({ ...inspection(second.id), active: false })
    useSessionStore.setState({ activeSessionId: null })
    render(<McpSettings />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: second.id } })
    expect(await screen.findByText('Not running')).toBeVisible()
    expect(screen.queryByText('connected')).toBeNull()
    expect(screen.queryByText('No MCP servers available')).toBeNull()
    expect(open).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'View conversation' }))
    expect(open).toHaveBeenCalledExactlyOnceWith(second)
  })

  it('rejects mismatched responses, hides sensitive errors and refreshes the current chat', async () => {
    const get = vi.mocked(sessionsApi.getInspection)
      .mockResolvedValueOnce(inspection(second.id, 'Wrong server'))
      .mockRejectedValueOnce(new Error('private-command --token test-only-value'))
      .mockResolvedValueOnce(inspection(first.id))
      .mockResolvedValueOnce({ active: true, status: { ...inspection(first.id).status, mcpServers: [] } })
    render(<McpSettings />)
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.queryByText('Wrong server')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('alert')).not.toHaveTextContent('test-only-value')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Project tools')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('No MCP servers available')).toBeVisible()
    expect(screen.queryByText('Project tools')).toBeNull()
    expect(get).toHaveBeenCalledTimes(4)
    expect(get).toHaveBeenLastCalledWith(first.id, { statusOnly: true, signal: expect.any(AbortSignal) })
  })

  it('keeps the desktop configuration location, reconnect and redaction in shared details', async () => {
    vi.mocked(phone.getPhoneWorkspace).mockReturnValue(null)
    vi.mocked(phone.getPhoneTransport).mockReturnValue(null)
    const server: McpServerRecord = {
      name: 'Docs', scope: 'local', projectPath: first.workDir, transport: 'stdio',
      status: 'connected', statusLabel: 'Connected', enabled: true, summary: 'node --token private-summary',
      configLocation: '/repo/.mcp.json', canEdit: false, canRemove: false, canReconnect: true, canToggle: true,
      config: { type: 'stdio', command: 'node', args: [], env: { TOKEN: 'private-token' } },
    }
    useMcpStore.setState({ servers: [server] })
    render(<McpSettings />)
    expect(useMcpStore.getState().fetchServersForKnownProjects).toHaveBeenCalledExactlyOnceWith(first.workDir)
    expect(screen.getByRole('button', { name: 'Import' })).toBeEnabled()
    expect(screen.getByRole('switch', { name: 'Docs' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Open Docs' }))
    expect(await screen.findByText('/repo/.mcp.json')).toBeVisible()
    expect(screen.getByText('STDIO')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeEnabled()
    expect(document.body.textContent).not.toContain('private-')
    expect(sessionsApi.getInspection).not.toHaveBeenCalled()
  })
})
