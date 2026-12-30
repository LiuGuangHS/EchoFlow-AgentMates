import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom'

const { sessionsApiMock, skillsApiMock } = vi.hoisted(() => ({
  sessionsApiMock: {
    getInspection: vi.fn(),
  },
  skillsApiMock: {
    list: vi.fn(),
  },
}))

vi.mock('../../api/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/sessions')>()
  return {
    ...actual,
    sessionsApi: {
      getInspection: sessionsApiMock.getInspection,
    },
  }
})

vi.mock('../../api/skills', () => ({
  skillsApi: {
    list: skillsApiMock.list,
  },
}))

import { LocalSlashCommandPanel } from './LocalSlashCommandPanel'
import { mcpApi } from '../../api/mcp'
import * as phone from '../../lib/phoneWorkspace'
import { useSessionStore } from '../../stores/sessionStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTabStore, SETTINGS_TAB_ID } from '../../stores/tabStore'
import { useUIStore } from '../../stores/uiStore'
import { useSkillStore } from '../../stores/skillStore'
import type { SessionContextSnapshot, SessionInspectionResponse } from '../../api/sessions'

const baseContext: SessionContextSnapshot = {
  categories: [
    {
      name: 'memory',
      tokens: 120,
      color: '#14b8a6',
    },
  ],
  totalTokens: 120,
  maxTokens: 200000,
  rawMaxTokens: 200000,
  percentage: 0.06,
  gridRows: [],
  model: 'Claude Test',
  memoryFiles: [],
  mcpTools: [],
  agents: [],
  messageBreakdown: {
    toolCallTokens: 0,
    toolResultTokens: 0,
    attachmentTokens: 0,
    assistantMessageTokens: 0,
    userMessageTokens: 0,
    toolCallsByType: [],
    attachmentsByType: [],
  },
}

const baseInspection: SessionInspectionResponse = {
  active: true,
  status: {
    sessionId: 'session-1',
    workDir: '/workspace/demo',
    permissionMode: 'default',
    model: 'Claude Test',
    tools: [],
    mcpServers: [],
  },
}

function inspectionWithContext(context: SessionContextSnapshot): SessionInspectionResponse {
  return { ...baseInspection, context }
}

describe('LocalSlashCommandPanel', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    sessionsApiMock.getInspection.mockReset()
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState(useTabStore.getInitialState(), true)
    useUIStore.setState({
      pendingMemoryPath: null,
      pendingSettingsTab: null,
    })
    useSkillStore.setState({
      skills: [],
      selectedSkill: null,
      selectedSkillReturnTab: 'skills',
      isLoading: false,
      isDetailLoading: false,
      error: null,
      fetchSkills: vi.fn(),
      fetchSkillDetail: vi.fn().mockResolvedValue(undefined),
      clearSelection: vi.fn(),
    })
  })

  describe('/mcp', () => {
    const sessionId = 'aaaaaaaa-1111-2222-3333-444444444444'
    const status = {
      ...baseInspection.status,
      sessionId,
      mcpServers: [{ name: 'Project tools', status: 'connected' }, { name: 'Offline tools', status: 'failed' }],
    }

    afterEach(() => {
      cleanup()
      useSessionStore.setState(useSessionStore.getInitialState(), true)
    })

    beforeEach(() => {
      vi.spyOn(mcpApi, 'list').mockResolvedValue({ servers: [] })
      vi.spyOn(mcpApi, 'status').mockRejectedValue(new Error('Unexpected MCP management request'))
      useTabStore.setState({
        activeTabId: sessionId,
        tabs: [{ sessionId, title: 'Project', type: 'session', status: 'idle' }],
      })
      useSessionStore.setState({
        activeSessionId: sessionId,
        sessions: [{
          id: sessionId, title: 'Project', createdAt: '', modifiedAt: '', messageCount: 1,
          projectPath: '/repo', workDir: '/repo', workDirExists: true,
        }],
      })
    })

    it.each(['local', 'lan', 'remote'])('reads only the current session status on %s, including refresh and empty state', async host => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      workspace.remote = host === 'remote'
      if (host === 'local') workspace.projectRoot = '/phone'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
      const request = vi.spyOn(workspace, 'request').mockResolvedValueOnce(Response.json({ active: true, status }))
      const { sessionsApi } = await vi.importActual<typeof import('../../api/sessions')>('../../api/sessions')
      sessionsApiMock.getInspection
        .mockImplementationOnce(sessionsApi.getInspection)
        .mockResolvedValueOnce({ active: true, status: { ...status, mcpServers: [] } })

      render(<LocalSlashCommandPanel command="mcp" sessionId={sessionId} onClose={vi.fn()} />)
      expect(sessionsApiMock.getInspection).toHaveBeenCalledExactlyOnceWith(sessionId, {
        statusOnly: true, signal: expect.any(AbortSignal),
      })
      expect(await screen.findByText('Project tools')).toBeVisible()
      expect(request).toHaveBeenCalledExactlyOnceWith(
        'GET', `/api/sessions/${sessionId}/inspection?statusOnly=1`, expect.any(AbortSignal), undefined,
      )
      expect(screen.getByText('Offline tools')).toBeVisible()
      expect(screen.getByRole('tab', { name: 'Status' })).toHaveAttribute('aria-selected', 'true')
      expect(screen.getByRole('button', { name: 'Refresh' })).toHaveClass('min-h-11')
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      expect(await screen.findByText('No MCP servers available')).toBeVisible()
      expect(screen.queryByText('Project tools')).toBeNull()
      expect(sessionsApiMock.getInspection).toHaveBeenCalledTimes(2)
      expect(sessionsApiMock.getInspection).toHaveBeenLastCalledWith(sessionId, {
        statusOnly: true, signal: expect.any(AbortSignal),
      })
      expect(mcpApi.list).not.toHaveBeenCalled()
      expect(mcpApi.status).not.toHaveBeenCalled()
    })

    it.each(['mcp', 'status'] as const)('opens safe details in /%s and refreshes without replaying stale connections', async command => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      sessionsApiMock.getInspection
        .mockResolvedValueOnce({
          active: true,
          status: { ...status, mcpServers: [
            { name: 'Project tools', status: 'connected', transport: 'stdio', scope: 'user', toolCount: 17 },
          ] },
        })
        .mockResolvedValueOnce({ active: true, status, errors: { mcp: 'private-error' } })
      render(<LocalSlashCommandPanel command={command} sessionId={sessionId} onClose={vi.fn()} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Open Project tools' }))
      expect(screen.getByText('STDIO')).toBeVisible()
      expect(screen.getByText('User')).toBeVisible()
      expect(screen.getByText('17')).toBeVisible()
      expect(sessionsApiMock.getInspection).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      expect(await screen.findByRole('alert')).not.toHaveTextContent('private-error')
      expect(screen.queryByText('Project tools')).toBeNull()
      expect(screen.queryByText('No MCP servers available')).toBeNull()
      expect(screen.queryByText('17')).toBeNull()
      expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled()
      expect(sessionsApiMock.getInspection).toHaveBeenCalledTimes(2)
      expect(mcpApi.list).not.toHaveBeenCalled()
      expect(mcpApi.status).not.toHaveBeenCalled()
    })

    it('uses localized connection states without printing untrusted status details', async () => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      sessionsApiMock.getInspection.mockResolvedValueOnce({
        active: true,
        status: {
          ...status,
          mcpServers: [
            {
              name: 'Login', status: 'needs-auth', config: { command: 'private-command' },
              scope: 'private-scope', transport: 'private-transport', toolCount: 1234,
            },
            { name: 'Starting', status: 'pending' },
            { name: 'Off', status: 'disabled' },
            { name: 'Unknown server', status: 'private-status-detail' },
            null,
          ],
        },
      })
      render(<LocalSlashCommandPanel command="mcp" sessionId={sessionId} onClose={vi.fn()} />)
      expect(await screen.findByText('Login')).toBeVisible()
      expect(screen.getByText('Sign-in required')).toBeVisible()
      expect(screen.getByText('Pending')).toBeVisible()
      expect(screen.getByText('Disabled')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Open Login' }))
      expect(screen.queryByText('1234')).toBeNull()
      expect(document.body.textContent).not.toContain('private-')
    })

    it('rejects an inspection for another session and lets the user retry', async () => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      sessionsApiMock.getInspection
        .mockResolvedValueOnce({ active: true, status: { ...status, sessionId: 'other' } })
        .mockResolvedValueOnce({ active: true, status })
      render(<LocalSlashCommandPanel command="mcp" sessionId={sessionId} onClose={vi.fn()} />)
      expect(mcpApi.list).not.toHaveBeenCalled()
      expect(await screen.findByRole('alert')).toBeVisible()
      expect(screen.queryByText('Project tools')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(await screen.findByText('Project tools')).toBeVisible()
    })

    it('never loads desktop configuration or another tab from a stale phone panel', () => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      const { rerender } = render(<LocalSlashCommandPanel command="mcp" onClose={vi.fn()} />)
      expect(screen.getByRole('alert')).toHaveTextContent('No active session selected.')
      rerender(<LocalSlashCommandPanel command="mcp" sessionId="bbbbbbbb-1111-2222-3333-444444444444" onClose={vi.fn()} />)
      expect(screen.getByRole('alert')).toHaveTextContent('No active session selected.')
      expect(mcpApi.list).not.toHaveBeenCalled()
      expect(sessionsApiMock.getInspection).not.toHaveBeenCalled()
    })

    it.each(['tab', 'session', 'archive state'])('retires an open phone panel when its %s changes', async change => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      sessionsApiMock.getInspection.mockResolvedValueOnce({ active: true, status })
      render(<LocalSlashCommandPanel command="mcp" sessionId={sessionId} onClose={vi.fn()} />)
      expect(await screen.findByText('Project tools')).toBeVisible()

      act(() => {
        if (change === 'tab') useTabStore.setState({ activeTabId: SETTINGS_TAB_ID })
        if (change === 'session') useSessionStore.setState({ activeSessionId: null })
        if (change === 'archive state') {
          useSessionStore.setState(state => ({ sessions: state.sessions.map(item => ({ ...item, archived: true })) }))
        }
      })
      expect(screen.queryByText('Project tools')).toBeNull()
      expect(screen.getByRole('alert')).toHaveTextContent('No active session selected.')
      expect(sessionsApiMock.getInspection).toHaveBeenCalledOnce()
      expect(mcpApi.list).not.toHaveBeenCalled()
    })

    it('keeps a missing phone port out of the desktop management API', () => {
      vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(null)
      render(<LocalSlashCommandPanel command="mcp" sessionId={sessionId} onClose={vi.fn()} />)
      expect(mcpApi.list).not.toHaveBeenCalled()
      expect(sessionsApiMock.getInspection).not.toHaveBeenCalled()
      expect(screen.getByRole('alert')).toBeVisible()
    })

    it('does not show an inactive CLI initialization snapshot as a live phone connection', async () => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      sessionsApiMock.getInspection.mockResolvedValueOnce({ active: false, status })
      render(<LocalSlashCommandPanel command="mcp" sessionId={sessionId} onClose={vi.fn()} />)
      expect(await screen.findByText('Not running')).toBeVisible()
      expect(screen.queryAllByRole('listitem')).toHaveLength(0)
      expect(screen.queryByText('No MCP servers available')).toBeNull()
      expect(screen.queryByText('Project tools')).toBeNull()
      expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled()
    })

    it('keeps the desktop global and project MCP panel', async () => {
      render(<LocalSlashCommandPanel command="mcp" cwd="/repo" onClose={vi.fn()} />)
      expect(await screen.findByText('No MCP servers available')).toBeVisible()
      expect(mcpApi.list).toHaveBeenCalledExactlyOnceWith('/repo')
      expect(sessionsApiMock.getInspection).not.toHaveBeenCalled()
    })
  })

  it('keeps the older host model, context and composer command fallbacks in /status', async () => {
    sessionsApiMock.getInspection.mockResolvedValueOnce({
      ...baseInspection,
      status: { ...baseInspection.status, model: undefined, tools: ['Read', 'Edit'] },
      contextEstimate: baseContext,
    })
    render(<LocalSlashCommandPanel command="status" sessionId="session-1"
      commands={[{ name: 'status', description: 'Status' }]} onClose={vi.fn()} />)
    expect(await screen.findByText(baseContext.model!)).toBeVisible()
    expect(screen.getByText('Context window: 200,000')).toBeVisible()
    expect(screen.getByText('2 / 1 commands')).toBeVisible()
    expect(sessionsApiMock.getInspection).toHaveBeenCalledExactlyOnceWith('session-1', {
      statusOnly: true, signal: expect.any(AbortSignal),
    })
  })

  it('loads status independently of historical usage and context', async () => {
    const usageError = 'Transcript inspection contains records above the semantic read limit'
    sessionsApiMock.getInspection
      .mockResolvedValueOnce({
        ...baseInspection,
        status: { ...baseInspection.status, contextWindow: 1_000_000 },
      })
      .mockResolvedValueOnce({ ...baseInspection, active: false, errors: { usage: usageError } })
      .mockResolvedValueOnce({ ...baseInspection, active: false, contextEstimate: baseContext })

    render(<LocalSlashCommandPanel command="status" sessionId="session-1" onClose={vi.fn()} />)

    expect(await screen.findByText('Claude Test')).toBeInTheDocument()
    expect(sessionsApiMock.getInspection).toHaveBeenCalledExactlyOnceWith('session-1', {
      statusOnly: true,
      signal: expect.any(AbortSignal),
    })
    expect(screen.getByText('Context window: 1,000,000')).toBeInTheDocument()

    const status = screen.getByRole('tab', { name: 'Status' })
    const usage = screen.getByRole('tab', { name: 'Usage' })
    const statusPanel = screen.getByRole('tabpanel', { name: 'Status' })
    expect(statusPanel).toContainElement(screen.getByText('Context window: 1,000,000'))
    expect(status).toHaveAttribute('aria-controls', statusPanel.id)
    expect(usage).not.toHaveAttribute('aria-controls')
    fireEvent.click(usage)
    expect(await screen.findByRole('alert')).toHaveTextContent(usageError)
    const usagePanel = screen.getByRole('tabpanel', { name: 'Usage' })
    expect(usagePanel).toContainElement(screen.getByRole('alert'))
    expect(usagePanel).toHaveAttribute('aria-labelledby', usage.id)
    expect(usage).toHaveAttribute('aria-controls', usagePanel.id)
    expect(status).not.toHaveAttribute('aria-controls')
    expect(sessionsApiMock.getInspection).toHaveBeenNthCalledWith(2, 'session-1', {
      includeContext: false,
      signal: expect.any(AbortSignal),
    })

    fireEvent.click(screen.getByRole('tab', { name: 'Context' }))
    expect(await screen.findByText('Memory files')).toBeInTheDocument()
    expect(sessionsApiMock.getInspection).toHaveBeenNthCalledWith(3, 'session-1', {
      includeContext: true,
      contextOnly: true,
      timeout: 45_000,
      signal: expect.any(AbortSignal),
    })

    fireEvent.click(screen.getByRole('tab', { name: 'Status' }))
    expect(screen.getByText('Context window: 1,000,000')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(sessionsApiMock.getInspection).toHaveBeenCalledTimes(3)
  })

  describe('session cost provenance', () => {
    const model = {
      model: 'legacy', displayName: 'Legacy', inputTokens: 1, outputTokens: 0,
      cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0,
      contextWindow: 0, maxOutputTokens: 0, costUSD: 0.0002, costDisplay: '$0.0002',
    }
    const usage = {
      source: 'transcript', totalCostUSD: model.costUSD, costDisplay: model.costDisplay,
      hasUnknownModelCost: false, totalAPIDuration: 0, totalDuration: 0,
      totalLinesAdded: 0, totalLinesRemoved: 0, totalInputTokens: 1, totalOutputTokens: 0,
      totalCacheReadInputTokens: 0, totalCacheCreationInputTokens: 0, totalWebSearchRequests: 0,
      models: [model],
    }

    it('keeps known legacy session and model prices labelled as estimates', async () => {
      sessionsApiMock.getInspection.mockResolvedValueOnce({ ...baseInspection, usage })
      render(<LocalSlashCommandPanel command="cost" sessionId="session-1" onClose={vi.fn()} />)

      expect(await screen.findByText('Legacy')).toBeVisible()
      expect(screen.getAllByText(/Estimated cost/)).toHaveLength(2)
      expect(screen.getAllByText(/\$0\.0002/)).toHaveLength(2)
    })

    it('hides ambiguous totals and legacy model charges but keeps identified prices', async () => {
      useSettingsStore.setState({ locale: 'zh' })
      sessionsApiMock.getInspection.mockResolvedValueOnce({
        ...baseInspection,
        usage: {
          ...usage, hasUnknownModelCost: true, totalInputTokens: 4, totalCostUSD: 99.99, costDisplay: '$99.99',
          models: [
            { ...model, costUSD: 88.88, costDisplay: '$88.88' },
            { ...model, model: 'unpriced', displayName: 'Unpriced', costUSD: 11.1098, costDisplay: 'n/a' },
            { ...model, model: 'free', displayName: 'Free', costUSD: 0, costDisplay: '0 USD', costKind: 'reported' },
            { ...model, model: 'priced', displayName: 'Priced', costKind: 'estimate' },
          ],
        },
      })
      const { container } = render(<LocalSlashCommandPanel command="cost" sessionId="session-1" onClose={vi.fn()} />)

      expect(await screen.findByText('Legacy')).toBeVisible()
      expect(container).not.toHaveTextContent(/99\.99|88\.88|11\.1098/)
      expect(container).toHaveTextContent(/价格未知|报价未知/)
      expect(container).toHaveTextContent(/Free.*服务商回报费用.*0 USD/)
      expect(container).toHaveTextContent(/Priced.*估算成本.*\$0\.0002/)
    })

    it('keeps zero-token reported currencies when the context tab supplies token counts', async () => {
      const apiUsage = { input_tokens: 321, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
      sessionsApiMock.getInspection
        .mockResolvedValueOnce(inspectionWithContext({ ...baseContext, apiUsage }))
        .mockResolvedValueOnce({
          ...baseInspection,
          usage: {
            ...usage, totalInputTokens: 0, totalCostUSD: 0.2, costDisplay: '0.2 USD + 2 JPY', costKind: 'reported',
            models: [],
          },
        })
      render(<LocalSlashCommandPanel command="context" sessionId="session-1" onClose={vi.fn()} />)
      await screen.findByText('Memory files')
      fireEvent.click(screen.getByRole('tab', { name: 'Usage' }))

      expect(await screen.findByText('0.2 USD + 2 JPY')).toBeVisible()
      expect(screen.getAllByText('321')[0]).toBeVisible()
      expect(screen.queryByText('Estimated cost')).not.toBeInTheDocument()
    })
  })

  it('discards in-flight inspection results when switching tabs or sessions', async () => {
    let resolveOldUsage!: (value: SessionInspectionResponse) => void
    let resolveOldContext!: (value: SessionInspectionResponse) => void
    sessionsApiMock.getInspection
      .mockReturnValueOnce(new Promise<SessionInspectionResponse>(resolve => { resolveOldUsage = resolve }))
      .mockReturnValueOnce(new Promise<SessionInspectionResponse>(resolve => { resolveOldContext = resolve }))
      .mockResolvedValueOnce({
        ...baseInspection,
        status: { ...baseInspection.status, sessionId: 'session-2' },
        errors: { usage: 'Current usage message' },
      })

    const onClose = vi.fn()
    const { rerender } = render(<LocalSlashCommandPanel command="cost" sessionId="session-1" onClose={onClose} />)
    expect(sessionsApiMock.getInspection).toHaveBeenCalledExactlyOnceWith('session-1', {
      includeContext: false,
      signal: expect.any(AbortSignal),
    })
    const usageSignal = sessionsApiMock.getInspection.mock.calls[0]?.[1].signal

    fireEvent.click(screen.getByRole('tab', { name: 'Context' }))
    expect(usageSignal.aborted).toBe(true)
    expect(sessionsApiMock.getInspection).toHaveBeenCalledTimes(2)
    const contextSignal = sessionsApiMock.getInspection.mock.calls[1]?.[1].signal

    rerender(<LocalSlashCommandPanel command="cost" sessionId="session-2" onClose={onClose} />)
    expect(contextSignal.aborted).toBe(true)
    expect(await screen.findByRole('alert')).toHaveTextContent('Current usage message')
    expect(sessionsApiMock.getInspection).toHaveBeenNthCalledWith(3, 'session-2', {
      includeContext: false,
      signal: expect.any(AbortSignal),
    })

    await act(async () => {
      resolveOldUsage({ ...baseInspection, errors: { usage: 'Stale usage message' } })
      resolveOldContext(inspectionWithContext(baseContext))
    })
    expect(screen.getByRole('alert')).toHaveTextContent('Current usage message')
    expect(screen.queryByText('Memory files')).not.toBeInTheDocument()
  })

  it('keeps phone context offline when the workspace is disconnected', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    render(<LocalSlashCommandPanel command="context" sessionId="session-1" onClose={vi.fn()} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load workspace data.')
    expect(sessionsApiMock.getInspection).not.toHaveBeenCalled()
  })

  it.each([true, false])('links phone context to memory only on a device with memory access (local=%s)', async local => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    if (local) workspace.projectRoot = '/app/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    sessionsApiMock.getInspection.mockResolvedValueOnce(inspectionWithContext({
      ...baseContext,
      memoryFiles: local ? [] : [{ path: '/repo/MEMORY.md', type: 'project', tokens: 12 }],
    }))

    render(<LocalSlashCommandPanel command="context" sessionId="session-1" onClose={vi.fn()} />)

    expect(await screen.findByText(local ? 'No memory files are loaded in this session.' : 'MEMORY.md')).toBeVisible()
    const openMemory = screen.queryByRole('button', { name: 'Open Memory' })
    if (local) {
      fireEvent.click(openMemory!)
      expect(useUIStore.getState().pendingSettingsTab).toBe('memory')
    } else {
      expect(openMemory).toBeNull()
    }
  })

  it('shows loaded memory files and opens the selected project memory in settings', async () => {
    sessionsApiMock.getInspection.mockResolvedValue(inspectionWithContext({
      ...baseContext,
      memoryFiles: [
        {
          path: '/Users/test/.claude/projects/demo/memory/MEMORY.md',
          type: 'project',
          tokens: 4321,
        },
        {
          path: '/Users/test/.claude/projects/demo/memory/feedback/reuse.md',
          type: 'feedback',
          tokens: 98,
        },
      ],
    }))

    render(
      <LocalSlashCommandPanel
        command="context"
        sessionId="session-1"
        onClose={vi.fn()}
      />,
    )

    expect(await screen.findByText('Memory files')).toBeInTheDocument()
    expect(sessionsApiMock.getInspection).toHaveBeenCalledExactlyOnceWith('session-1', {
      includeContext: true,
      contextOnly: true,
      timeout: 45_000,
      signal: expect.any(AbortSignal),
    })
    expect(screen.getByText('MEMORY.md')).toBeInTheDocument()
    expect(screen.getByText('/Users/test/.claude/projects/demo/memory/MEMORY.md')).toBeInTheDocument()
    expect(screen.getByText('feedback')).toBeInTheDocument()
    expect(screen.getByText('4,321 tokens')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open Memory' }))

    await waitFor(() => {
      expect(useUIStore.getState().pendingSettingsTab).toBe('memory')
      expect(useUIStore.getState().pendingMemoryPath).toBe('/Users/test/.claude/projects/demo/memory/MEMORY.md')
      expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    })
  })

  it('keeps the memory settings entry available when no memory files are loaded', async () => {
    sessionsApiMock.getInspection.mockResolvedValue(inspectionWithContext({
      ...baseContext,
      memoryFiles: [],
    }))

    render(
      <LocalSlashCommandPanel
        command="context"
        sessionId="session-1"
        onClose={vi.fn()}
      />,
    )

    expect(await screen.findByText('No memory files are loaded in this session.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open Memory' }))

    await waitFor(() => {
      expect(useUIStore.getState().pendingSettingsTab).toBe('memory')
      expect(useUIStore.getState().pendingMemoryPath).toBeNull()
      expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    })
  })

  it('opens skill details in the unified Skill Center', async () => {
    const onClose = vi.fn()
    const fetchSkillDetail = vi.fn().mockResolvedValue(undefined)
    useSkillStore.setState({ fetchSkillDetail })
    skillsApiMock.list.mockResolvedValue({
      skills: [{
        name: 'ppt-generator',
        displayName: 'PPT Generator',
        description: 'Create slide decks.',
        source: 'user',
        userInvocable: true,
        contentLength: 100,
        hasDirectory: true,
      }],
    })

    render(
      <LocalSlashCommandPanel
        command="skills"
        cwd="/workspace/demo"
        onClose={onClose}
      />,
    )

    fireEvent.click(await screen.findByText('/ppt-generator'))

    await waitFor(() => {
      expect(fetchSkillDetail).toHaveBeenCalledWith('user', 'ppt-generator', '/workspace/demo', 'skills')
      expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    })
    expect(useUIStore.getState().pendingSettingsTab).toBe('skills')
    expect(onClose).toHaveBeenCalled()
  })
})
