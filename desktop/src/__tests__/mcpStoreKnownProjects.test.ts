import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/sessions')>()
  return {
    ...actual,
    sessionsApi: {
      ...actual.sessionsApi,
      getRecentProjects: vi.fn(),
    },
  }
})

vi.mock('../api/mcp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/mcp')>()
  return {
    ...actual,
    mcpApi: {
      ...actual.mcpApi,
      projectPaths: vi.fn(),
      list: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      toggle: vi.fn(),
      reconnect: vi.fn(),
      status: vi.fn(),
      saveProjectSharing: vi.fn(),
    },
  }
})

import { getAuthToken, getBaseUrl, setApiConnection } from '../api/client'
import { mcpApi } from '../api/mcp'
import { sessionsApi } from '../api/sessions'
import { useMcpStore } from '../stores/mcpStore'
import type { McpServerRecord } from '../types/mcp'

const record = (
  name: string,
  scope: McpServerRecord['scope'],
  overrides: Partial<McpServerRecord> = {},
): McpServerRecord => ({
  name,
  scope,
  transport: 'stdio',
  enabled: true,
  status: 'checking',
  statusLabel: 'Checking',
  configLocation: '',
  summary: 'echo hi',
  canEdit: true,
  canRemove: true,
  canReconnect: true,
  canToggle: true,
  config: { type: 'stdio', command: 'echo', args: ['hi'], env: {} },
  ...overrides,
})

describe('fetchServersForKnownProjects', () => {
  beforeEach(() => {
    useMcpStore.setState({ servers: [], selectedServer: null, isLoading: false, error: null })
    vi.mocked(sessionsApi.getRecentProjects).mockReset()
    vi.mocked(mcpApi.projectPaths).mockReset()
    vi.mocked(mcpApi.list).mockReset()
    vi.mocked(mcpApi.create).mockReset()
    vi.mocked(mcpApi.update).mockReset()
    vi.mocked(mcpApi.remove).mockReset()
    vi.mocked(mcpApi.saveProjectSharing).mockReset()
    vi.mocked(mcpApi.toggle).mockReset()
    vi.mocked(mcpApi.reconnect).mockReset()
    vi.mocked(mcpApi.status).mockReset()
  })

  describe('MCP connection ownership', () => {
    const host = 'https://a.invalid'
    const previous = record('tools', 'local', { projectPath: '/proj/a' })
    let previousUrl: string
    let previousToken: string | null

    beforeEach(() => {
      previousUrl = getBaseUrl()
      previousToken = getAuthToken()
      setApiConnection(host, 'fake-a')
      vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({ projects: [] })
      vi.mocked(mcpApi.projectPaths).mockResolvedValue({ projectPaths: ['/proj/configured'] })
      vi.mocked(mcpApi.list).mockResolvedValue({ servers: [] })
    })

    afterEach(() => {
      setApiConnection(previousUrl, previousToken)
    })

    it.each(['A-B-A', 'token', 'role'])('stops old project discovery before querying paths across %s', async change => {
      const reading = useMcpStore.getState().fetchServersForKnownProjects('/proj/a', '/proj/imported')
      if (change === 'A-B-A') setApiConnection('https://b.invalid', 'fake-b')
      setApiConnection(host, change === 'token' ? 'fake-b' : 'fake-a', change === 'role')
      await reading
      expect(mcpApi.list).not.toHaveBeenCalled()
    })

    it('keeps the import target and project union on an unchanged connection', async () => {
      const reading = useMcpStore.getState().fetchServersForKnownProjects('/proj/a', '/proj/imported')
      setApiConnection(host, 'fake-a')
      await reading
      expect(vi.mocked(mcpApi.list).mock.calls).toEqual([['/proj/a'], ['/proj/configured'], ['/proj/imported']])
    })

    it.each(['success', 'error'])('ends loading immediately and ignores a late list %s', async outcome => {
      useMcpStore.setState({ servers: [previous], selectedServer: previous })
      const { selectionVersion, fetchServers } = useMcpStore.getState()
      if (outcome === 'error') vi.mocked(mcpApi.list).mockRejectedValueOnce(new Error('old list failed'))
      else vi.mocked(mcpApi.list).mockResolvedValueOnce({ servers: [previous] })
      const pending = fetchServers(['/proj/a'])
      expect(useMcpStore.getState().isLoading).toBe(true)
      setApiConnection(host, 'fake-b')
      const cleared = { servers: [], selectedServer: null, error: null, isLoading: false }
      expect.soft(useMcpStore.getState()).toMatchObject(cleared)
      expect.soft(useMcpStore.getState().selectionVersion).toBeGreaterThan(selectionVersion)
      await pending
      expect(useMcpStore.getState()).toMatchObject(cleared)
    })

    it('keeps the new list pending when an earlier connection settles first', async () => {
      const { fetchServers } = useMcpStore.getState()
      vi.mocked(mcpApi.list).mockRejectedValueOnce(new Error('old list failed'))
      const old = fetchServers(['/proj/a'])
      setApiConnection(host, 'fake-b')
      let finish!: (result: { servers: McpServerRecord[] }) => void
      vi.mocked(mcpApi.list).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      const current = fetchServers(['/proj/b'])
      await old
      expect(useMcpStore.getState()).toMatchObject({ isLoading: true, error: null })
      finish({ servers: [record('current', 'project')] })
      await current
      expect(useMcpStore.getState()).toMatchObject({ servers: [{ name: 'current' }], isLoading: false, error: null })
    })

    it.each(['save', 'discovery'])('returns the sharing receipt without refreshing old paths after switching during %s', async phase => {
      const target = { projectPath: '/proj/target', selected: true, expectedRevision: null }
      const receipt = { results: [{ ...target, success: true }] }
      vi.mocked(mcpApi.saveProjectSharing).mockResolvedValue(receipt)
      const saved = useMcpStore.getState().saveProjectSharing('tools', {
        config: previous.config, targets: [target],
      }, '/proj/a')
      if (phase === 'discovery') {
        await Promise.resolve()
        expect(mcpApi.projectPaths).toHaveBeenCalledOnce()
      }
      setApiConnection('https://b.invalid', 'fake-b')
      expect(await saved).toBe(receipt)
      expect(mcpApi.saveProjectSharing).toHaveBeenCalledOnce()
      expect.soft(mcpApi.projectPaths).toHaveBeenCalledTimes(phase === 'save' ? 0 : 1)
      expect(mcpApi.list).not.toHaveBeenCalled()
    })

    it.each(['create', 'update', 'delete', 'toggle'] as const)('keeps a same-name row on the new connection after a late %s', async action => {
      const store = useMcpStore.getState()
      const payload = { scope: 'local' as const, config: previous.config }
      vi.mocked(mcpApi.create).mockResolvedValue({ server: previous })
      vi.mocked(mcpApi.update).mockResolvedValue({ server: previous })
      vi.mocked(mcpApi.remove).mockResolvedValue({ ok: true })
      vi.mocked(mcpApi.toggle).mockResolvedValue({ server: previous })
      const requests = {
        create: () => store.createServer('tools', payload, previous.projectPath),
        update: () => store.updateServer(previous, payload, previous.projectPath),
        delete: () => store.deleteServer(previous, previous.projectPath),
        toggle: () => store.toggleServer(previous, previous.projectPath),
      }
      const pending = requests[action]()
      setApiConnection(host, 'fake-b')
      const current = { ...previous, summary: 'new connection' }
      useMcpStore.setState({ servers: [current], selectedServer: current, error: 'current error' })
      await pending
      expect(useMcpStore.getState()).toMatchObject({ servers: [current], selectedServer: current, error: 'current error' })
    })

    it.each(['status', 'reconnect'] as const)('does not restore an old project from a late %s before the list loads', async action => {
      const store = useMcpStore.getState()
      store.selectServer(previous)
      vi.mocked(mcpApi[action]).mockResolvedValue({ server: { ...previous, status: 'connected' } })
      const request = action === 'status'
        ? store.refreshServerStatus(previous, previous.projectPath)
        : store.reconnectServer(previous, previous.projectPath)
      setApiConnection(host, 'fake-b')
      const result = await request
      if (action === 'reconnect') expect.soft(result).toMatchObject({ stale: true })
      expect(useMcpStore.getState()).toMatchObject({ servers: [], selectedServer: null, error: null })
    })
  })

  it('ignores an older project discovery that resolves after a newer readback', async () => {
    let finish!: (result: { projectPaths: string[] }) => void
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({ projects: [] })
    vi.mocked(mcpApi.projectPaths).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValue({ projectPaths: [] })
    vi.mocked(mcpApi.list).mockImplementation(async cwd => ({ servers: [record(cwd!, 'project')] }))
    const first = useMcpStore.getState().fetchServersForKnownProjects('/previous')
    await useMcpStore.getState().fetchServersForKnownProjects('/current')
    finish({ projectPaths: [] })
    await first
    expect(useMcpStore.getState().servers.map(server => server.name)).toEqual(['/current'])
  })

  it('queries the union of current cwd, recent projects, and configured MCP paths', async () => {
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({
      projects: [{ realPath: '/proj/recent' }],
    } as Awaited<ReturnType<typeof sessionsApi.getRecentProjects>>)
    vi.mocked(mcpApi.projectPaths).mockResolvedValue({ projectPaths: ['/proj/with-mcp'] })
    vi.mocked(mcpApi.list).mockImplementation(async (cwd?: string) => ({
      servers: cwd === '/proj/with-mcp' ? [record('shared-tools', 'project')] : [],
    }))

    await useMcpStore.getState().fetchServersForKnownProjects('/proj/current')

    const queried = vi.mocked(mcpApi.list).mock.calls.map(([cwd]) => cwd)
    expect(queried).toEqual(['/proj/current', '/proj/recent', '/proj/with-mcp'])
    expect(useMcpStore.getState().servers.map((s) => s.name)).toEqual(['shared-tools'])
  })

  it('reloads actual projects after a partial sharing save without optimistic changes', async () => {
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({ projects: [] })
    vi.mocked(mcpApi.projectPaths).mockResolvedValue({ projectPaths: ['/proj/a', '/proj/b'] })
    vi.mocked(mcpApi.list).mockImplementation(async cwd => ({
      servers: cwd === '/proj/a' ? [record('shared-tools', 'project', { projectPath: cwd })] : [],
    }))
    const result = { results: [
      { projectPath: '/proj/a', selected: true, success: true, revision: 'a1' },
      { projectPath: '/proj/b', selected: true, success: false, error: 'Not writable' },
    ] }
    vi.mocked(mcpApi.saveProjectSharing).mockResolvedValue(result)
    const payload = { config: record('shared-tools', 'project').config, targets: [
      { projectPath: '/proj/a', selected: true, expectedRevision: null },
      { projectPath: '/proj/b', selected: true, expectedRevision: null },
    ] }
    expect(await useMcpStore.getState().saveProjectSharing('shared-tools', payload)).toEqual(result)
    expect(mcpApi.saveProjectSharing).toHaveBeenCalledWith('shared-tools', payload)
    expect(useMcpStore.getState().servers).toEqual([expect.objectContaining({ projectPath: '/proj/a' })])
  })

  it('still reads the saved target when registry discovery is temporarily unavailable', async () => {
    vi.mocked(sessionsApi.getRecentProjects).mockRejectedValue(new Error('Offline'))
    vi.mocked(mcpApi.projectPaths).mockRejectedValue(new Error('Offline'))
    vi.mocked(mcpApi.saveProjectSharing).mockResolvedValue({ results: [
      { projectPath: '/proj/saved', selected: true, success: true, revision: 'saved' },
    ] })
    vi.mocked(mcpApi.list).mockResolvedValue({ servers: [record('shared', 'project', { projectPath: '/proj/saved' })] })
    await useMcpStore.getState().saveProjectSharing('shared', { config: record('shared', 'project').config, targets: [
      { projectPath: '/proj/saved', selected: true, expectedRevision: null },
    ] })
    expect(mcpApi.list).toHaveBeenCalledWith('/proj/saved')
    expect(useMcpStore.getState().servers.map(server => server.projectPath)).toEqual(['/proj/saved'])
  })

  it('does not collapse the list to a single-project view when discovery sources fail (GH #1126)', async () => {
    // Both discovery calls fail — the refresh must still include the current
    // cwd rather than silently fetching nothing.
    vi.mocked(sessionsApi.getRecentProjects).mockRejectedValue(new Error('boom'))
    vi.mocked(mcpApi.projectPaths).mockRejectedValue(new Error('boom'))
    vi.mocked(mcpApi.list).mockResolvedValue({ servers: [record('only-local', 'local')] })

    await useMcpStore.getState().fetchServersForKnownProjects('/proj/current')

    expect(vi.mocked(mcpApi.list).mock.calls.map(([cwd]) => cwd)).toEqual(['/proj/current'])
    expect(useMcpStore.getState().servers.map((s) => s.name)).toEqual(['only-local'])
  })

  it('collapses Windows slash variants to one active project server (GH #1165)', async () => {
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({
      projects: [{ realPath: 'C:\\UE\\StrangeAutumn' }],
    } as Awaited<ReturnType<typeof sessionsApi.getRecentProjects>>)
    vi.mocked(mcpApi.projectPaths).mockResolvedValue({
      projectPaths: ['C:/UE/StrangeAutumn'],
    })
    vi.mocked(mcpApi.list).mockResolvedValue({
      servers: [record('StrangeAutumn', 'project', {
        projectPath: 'C:/UE/StrangeAutumn',
      })],
    })

    await useMcpStore.getState().fetchServersForKnownProjects('C:\\UE\\StrangeAutumn')

    expect(vi.mocked(mcpApi.list).mock.calls.map(([cwd]) => cwd)).toEqual([
      'C:\\UE\\StrangeAutumn',
    ])
    expect(useMcpStore.getState().servers).toEqual([
      expect.objectContaining({
        name: 'StrangeAutumn',
        projectPath: 'C:/UE/StrangeAutumn',
        activeInCurrentContext: true,
      }),
    ])
  })

  it('keeps one row and one toggle state across refresh for Windows path variants', async () => {
    let enabled = true
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({
      projects: [{ realPath: 'C:\\UE\\StrangeAutumn' }],
    } as Awaited<ReturnType<typeof sessionsApi.getRecentProjects>>)
    vi.mocked(mcpApi.projectPaths).mockResolvedValue({
      projectPaths: ['C:/UE/StrangeAutumn'],
    })
    vi.mocked(mcpApi.list).mockImplementation(async () => ({
      servers: [record('StrangeAutumn', 'project', {
        enabled,
        status: enabled ? 'connected' : 'disabled',
        projectPath: 'C:/UE/StrangeAutumn',
      })],
    }))
    vi.mocked(mcpApi.toggle).mockImplementation(async () => {
      enabled = !enabled
      return {
        server: record('StrangeAutumn', 'project', {
          enabled,
          status: enabled ? 'connected' : 'disabled',
          projectPath: 'C:/UE/StrangeAutumn',
        }),
      }
    })

    const store = useMcpStore.getState()
    await store.fetchServersForKnownProjects('C:\\UE\\StrangeAutumn')
    const server = useMcpStore.getState().servers[0]!
    const toggled = await useMcpStore.getState().toggleServer(server, server.projectPath)

    expect(toggled.server.activeInCurrentContext).toBe(true)
    expect(useMcpStore.getState().servers).toHaveLength(1)
    expect(useMcpStore.getState().servers[0]).toMatchObject({
      enabled: false,
      activeInCurrentContext: true,
    })

    await useMcpStore.getState().fetchServersForKnownProjects('C:\\UE\\StrangeAutumn')
    expect(useMcpStore.getState().servers).toHaveLength(1)
    expect(useMcpStore.getState().servers[0]?.enabled).toBe(false)
  })

  it('preserves the saved state and failed runtime receipt after toggling', async () => {
    const server = record('echo', 'project', { projectPath: '/tmp/qa-005-project' })
    const disabled = { ...server, enabled: false, status: 'disabled' as const }
    const sessionSync = { applied: false, reason: 'failed' as const, error: 'Control timeout' }
    vi.mocked(mcpApi.toggle).mockResolvedValue({ server: disabled, sessionSync })
    useMcpStore.setState({ servers: [server], selectedServer: server })

    const result = await useMcpStore.getState().toggleServer(server, server.projectPath, 'session-1')

    expect(result).toEqual({ server: disabled, sessionSync })
    expect(useMcpStore.getState().servers).toEqual([disabled])
    expect(useMcpStore.getState().selectedServer).toEqual(disabled)
    expect(mcpApi.toggle).toHaveBeenCalledWith('echo', server.projectPath, 'session-1')
  })

  it('does not let an older connection check overwrite a completed disable', async () => {
    const server = record('echo', 'project', { projectPath: '/tmp/qa-005-project' })
    let finishCheck!: (response: { server: McpServerRecord }) => void
    vi.mocked(mcpApi.status).mockReturnValue(new Promise((resolve) => { finishCheck = resolve }))
    const disabled = { ...server, enabled: false, status: 'disabled' as const }
    vi.mocked(mcpApi.toggle).mockResolvedValue({ server: disabled, sessionSync: { applied: true } })
    useMcpStore.setState({ servers: [server], selectedServer: server })

    const checking = useMcpStore.getState().refreshServerStatus(server, server.projectPath)
    await useMcpStore.getState().toggleServer(server, server.projectPath, 'session-1')
    finishCheck({ server: { ...server, status: 'connected' } })

    expect(await checking).toMatchObject({ enabled: false, status: 'disabled' })
    expect(useMcpStore.getState().servers).toEqual([disabled])
    expect(useMcpStore.getState().selectedServer).toEqual(disabled)
  })

  it.each(['/proj/a', '/proj/b'])('keeps a saved edit at %s when the previous reconnect finishes', async target => {
    const server = record('echo', 'local', { projectPath: '/proj/a' })
    const saved = { ...server, projectPath: target, config: { ...server.config, command: 'new' } }
    let finish!: (response: { server: McpServerRecord }) => void
    vi.mocked(mcpApi.reconnect).mockReturnValue(new Promise(resolve => { finish = resolve }))
    vi.mocked(mcpApi.update).mockResolvedValue({ server: saved })
    useMcpStore.setState({ servers: [server], selectedServer: server })

    const store = useMcpStore.getState()
    const reconnecting = store.reconnectServer(server, server.projectPath)
    await store.updateServer(server, { scope: 'local', config: saved.config }, target)
    finish({ server: { ...server, status: 'connected' } })
    await reconnecting

    expect(useMcpStore.getState().servers).toEqual([saved])
    expect(useMcpStore.getState().selectedServer).toEqual(saved)
  })

  it('discards the previous reconnect when the same entry is selected again', async () => {
    const server = record('echo', 'local', { projectPath: '/proj/a' })
    let finish!: (response: { server: McpServerRecord }) => void
    vi.mocked(mcpApi.reconnect).mockReturnValue(new Promise(resolve => { finish = resolve }))
    useMcpStore.setState({ servers: [server], selectedServer: server })
    const store = useMcpStore.getState()
    const reconnecting = store.reconnectServer(server, server.projectPath)
    store.selectServer(null)
    store.selectServer(server)
    finish({ server: { ...server, status: 'failed', statusDetail: 'Old failure' } })
    await reconnecting

    expect(useMcpStore.getState().selectedServer).toEqual(server)
    expect(useMcpStore.getState().servers).toEqual([server])
  })

  it('accepts reconnect when the initial list read finds the same preselected configuration', async () => {
    const server = record('echo', 'local', { projectPath: '/proj/a' })
    let finish!: (response: { server: McpServerRecord }) => void
    vi.mocked(mcpApi.reconnect).mockReturnValue(new Promise(resolve => { finish = resolve }))
    vi.mocked(mcpApi.list).mockResolvedValue({ servers: [record('echo', 'local', { projectPath: '/proj/a' })] })
    const store = useMcpStore.getState()
    store.selectServer(server)
    const reconnecting = store.reconnectServer(server, server.projectPath)
    await store.fetchServers(['/proj/a'], '/proj/a')
    finish({ server: { ...server, status: 'connected' } })
    await reconnecting

    expect(useMcpStore.getState().selectedServer?.status).toBe('connected')
    expect(useMcpStore.getState().servers).toMatchObject([{ status: 'connected', activeInCurrentContext: true }])
  })

  it.each(['status', 'reconnect'] as const)('ignores a %s response for a different same-name project', async action => {
    const server = record('echo', 'local', { projectPath: '/proj/a' })
    useMcpStore.setState({ servers: [server], selectedServer: server })
    vi.mocked(mcpApi[action]).mockResolvedValue({ server: { ...server, projectPath: '/proj/b', status: 'connected' } })
    const store = useMcpStore.getState()
    if (action === 'status') await store.refreshServerStatus(server, server.projectPath)
    else await store.reconnectServer(server, server.projectPath)
    expect(useMcpStore.getState().selectedServer).toEqual(server)
    expect(useMcpStore.getState().servers).toEqual([server])
  })

  it('keeps an inherited project server active when a later context finds the same declaration', async () => {
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({
      projects: [{ realPath: '/repo/root/packages/desktop' }],
    } as Awaited<ReturnType<typeof sessionsApi.getRecentProjects>>)
    vi.mocked(mcpApi.projectPaths).mockResolvedValue({ projectPaths: [] })
    vi.mocked(mcpApi.list).mockResolvedValue({
      servers: [record('shared-tools', 'project', {
        projectPath: '/repo/root',
      })],
    })

    await useMcpStore.getState().fetchServersForKnownProjects('/repo/root')

    expect(vi.mocked(mcpApi.list).mock.calls.map(([cwd]) => cwd)).toEqual([
      '/repo/root',
      '/repo/root/packages/desktop',
    ])
    expect(useMcpStore.getState().servers).toEqual([
      expect.objectContaining({
        name: 'shared-tools',
        projectPath: '/repo/root',
        activeInCurrentContext: true,
      }),
    ])
  })

  it('preserves an inactive project marker through edit, reconnect, and status responses', async () => {
    const inactive = record('maya', 'project', {
      projectPath: '/workspace/maya',
      activeInCurrentContext: false,
    })
    const response = {
      server: record('maya', 'project', {
        projectPath: '/workspace/maya',
      }),
    }
    vi.mocked(mcpApi.update).mockResolvedValue(response)
    vi.mocked(mcpApi.reconnect).mockResolvedValue(response)
    vi.mocked(mcpApi.status).mockResolvedValue(response)
    useMcpStore.setState({ servers: [inactive], selectedServer: inactive })

    const updated = await useMcpStore.getState().updateServer(inactive, {
      scope: 'project',
      config: inactive.config,
    }, inactive.projectPath)
    const { server: reconnected } = await useMcpStore.getState().reconnectServer(updated, inactive.projectPath)
    const refreshed = await useMcpStore.getState().refreshServerStatus(reconnected, inactive.projectPath)

    expect(updated.activeInCurrentContext).toBe(false)
    expect(reconnected.activeInCurrentContext).toBe(false)
    expect(refreshed.activeInCurrentContext).toBe(false)
    expect(useMcpStore.getState().selectedServer?.activeInCurrentContext).toBe(false)
  })
  it('preserves a failed runtime reconnect receipt while recording the connected settings probe', async () => {
    const server = record('late-server', 'project', { projectPath: '/tmp/project' })
    const connected = { ...server, status: 'connected' as const }
    const sessionSync = { applied: false, reason: 'failed' as const, error: 'CLI reconnect failed' }
    vi.mocked(mcpApi.reconnect).mockResolvedValue({ server: connected, sessionSync })
    useMcpStore.setState({ servers: [server], selectedServer: server })

    const result = await useMcpStore.getState().reconnectServer(server, server.projectPath, 'chat-1')

    expect(result).toEqual({ server: connected, sessionSync })
    expect(mcpApi.reconnect).toHaveBeenCalledWith('late-server', server.projectPath, 'chat-1')
    expect(useMcpStore.getState().selectedServer).toEqual(connected)
  })

})
