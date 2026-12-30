import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'

import { DesktopSettings as Settings } from '../pages/Settings'
import { ApiError } from '../api/client'
import { endConnection } from '../api/connectionLifetime'
import { pluginsApi } from '../api/plugins'
import { PluginList } from '../components/plugins/PluginList'
import type { PluginSummary } from '../types/plugin'
import { usePluginStore } from '../stores/pluginStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useSessionStore } from '../stores/sessionStore'
import { useUIStore } from '../stores/uiStore'

const MOCK_FETCH_SKILLS = vi.fn()
const MOCK_FETCH_SKILL_DETAIL = vi.fn()
const MOCK_FETCH_AGENTS = vi.fn()
const MOCK_FETCH_SERVERS = vi.fn()

vi.mock('../api/agents', () => ({
  agentsApi: {
    list: vi.fn().mockResolvedValue({ activeAgents: [], allAgents: [] }),
  },
}))

vi.mock('../stores/providerStore', async () => {
  const { create } = await import('zustand')
  return {
    useProviderStore: create(() => ({
      providers: [],
      activeId: null,
      presets: [],
      isLoading: false,
      fetchProviders: vi.fn().mockResolvedValue(undefined),
      deleteProvider: vi.fn(),
      activateProvider: vi.fn(),
      activateOfficial: vi.fn(),
      testProvider: vi.fn(),
      createProvider: vi.fn(),
      updateProvider: vi.fn(),
      testConfig: vi.fn(),
    })),
  }
})

vi.mock('../pages/AdapterSettings', () => ({
  AdapterSettings: () => <div>Adapter Settings Mock</div>,
}))

vi.mock('../stores/agentStore', () => ({
  useAgentStore: Object.assign((selector?: (state: any) => unknown) => {
    const state = {
      activeAgents: [],
      allAgents: [],
      isLoading: false,
      error: null,
      selectedAgent: null,
      fetchAgents: MOCK_FETCH_AGENTS,
      selectAgent: vi.fn(),
    }
    return selector ? selector(state) : state
  }, {
    getState: () => ({
      activeAgents: [],
      allAgents: [],
      isLoading: false,
      error: null,
      selectedAgent: null,
      fetchAgents: MOCK_FETCH_AGENTS,
      selectAgent: vi.fn(),
    }),
  }),
}))

vi.mock('../stores/skillStore', () => ({
  useSkillStore: Object.assign((selector?: (state: any) => unknown) => {
    const state = {
      skills: [],
      selectedSkill: null,
      isLoading: false,
      isDetailLoading: false,
      error: null,
      fetchSkills: MOCK_FETCH_SKILLS,
      fetchSkillDetail: MOCK_FETCH_SKILL_DETAIL,
      clearSelection: vi.fn(),
    }
    return selector ? selector(state) : state
  }, {
    getState: () => ({
      skills: [],
      selectedSkill: null,
      isLoading: false,
      isDetailLoading: false,
      error: null,
      fetchSkills: MOCK_FETCH_SKILLS,
      fetchSkillDetail: MOCK_FETCH_SKILL_DETAIL,
      clearSelection: vi.fn(),
    }),
  }),
}))

vi.mock('../stores/mcpStore', () => ({
  useMcpStore: Object.assign((selector?: (state: any) => unknown) => {
    const state = {
      servers: [],
      selectedServer: null,
      isLoading: false,
      error: null,
      fetchServers: MOCK_FETCH_SERVERS,
      createServer: vi.fn(),
      updateServer: vi.fn(),
      deleteServer: vi.fn(),
      toggleServer: vi.fn(),
      reconnectServer: vi.fn(),
      selectServer: vi.fn(),
    }
    return selector ? selector(state) : state
  }, {
    getState: () => ({
      servers: [],
      selectedServer: null,
      isLoading: false,
      error: null,
      fetchServers: MOCK_FETCH_SERVERS,
      createServer: vi.fn(),
      updateServer: vi.fn(),
      deleteServer: vi.fn(),
      toggleServer: vi.fn(),
      reconnectServer: vi.fn(),
      selectServer: vi.fn(),
    }),
  }),
}))

const noop = vi.fn()

function switchToPluginsTab() {
  fireEvent.click(screen.getByText('Plugins'))
}

describe('PluginList batch actions', () => {
  const cwd = '/workspace/project'
  const session = {
    id: 'session-1', title: 'Fixture', projectPath: cwd, workDir: cwd, workDirExists: true,
    createdAt: '2026-04-20T00:00:00.000Z', modifiedAt: '2026-04-20T00:00:00.000Z', messageCount: 1,
  }
  const toast = vi.fn()
  const originalToast = useUIStore.getState().addToast
  let rows: PluginSummary[]

  function plugin(name: string, overrides: Partial<PluginSummary> = {}): PluginSummary {
    return {
      name, id: name + '@fixture', marketplace: 'fixture', scope: 'project',
      enabled: false, hasErrors: false, isBuiltin: false, errors: [],
      componentCounts: { commands: 0, agents: 0, skills: 0, hooks: 0, mcpServers: 0, lspServers: 0 },
      ...overrides,
    }
  }

  function list() {
    return {
      plugins: rows, marketplaces: [],
      summary: { total: rows.length, enabled: rows.filter(row => row.enabled).length, errorCount: 0, marketplaceCount: 0 },
    }
  }

  const applied = {
    ok: true as const,
    summary: { enabled: 1, disabled: 0, skills: 1, agents: 0, hooks: 0, mcpServers: 0, lspServers: 0, errors: 0 },
    session: { applied: true, commands: 1, agents: 0, plugins: 1, mcpServers: 0, errors: 0 },
  }

  beforeEach(() => {
    rows = [plugin('x'), plugin('y')]
    toast.mockClear()
    useSettingsStore.setState({ locale: 'en' })
    useUIStore.setState({ addToast: toast })
    useSessionStore.setState({ activeSessionId: session.id, sessions: [session, { ...session, id: 'session-2' }] })
    usePluginStore.setState(usePluginStore.getInitialState(), true)
    vi.spyOn(pluginsApi, 'list').mockImplementation(async () => list())
    vi.spyOn(pluginsApi, 'enable').mockResolvedValue({ ok: true, message: 'enabled' })
    vi.spyOn(pluginsApi, 'disable').mockResolvedValue({ ok: true, message: 'disabled' })
    vi.spyOn(pluginsApi, 'reload').mockResolvedValue(applied)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useUIStore.setState({ addToast: originalToast })
    usePluginStore.setState(usePluginStore.getInitialState(), true)
    useSessionStore.setState({ activeSessionId: null, sessions: [] })
  })

  async function confirmSelection(action: 'Enable' | 'Disable' = 'Enable') {
    render(<PluginList />)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select x' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select y' }))
    fireEvent.click(screen.getByRole('button', { name: action + ' selected' }))
    return screen.getByRole('button', { name: action })
  }

  it.each(['scope', 'missing', 'enabled', 'installation', 'project', 'session', 'session round trip', 'connection'])(
    'invalidates the whole confirmation after a change of %s',
    async change => {
      const original = await confirmSelection()
      await act(async () => {
        if (change === 'connection') {
          endConnection()
        } else if (change === 'project') {
          useSessionStore.setState({ sessions: [{ ...session, workDir: '/other' }] })
        } else if (change.startsWith('session')) {
          useSessionStore.setState({ activeSessionId: 'session-2' })
          if (change === 'session round trip') useSessionStore.setState({ activeSessionId: session.id })
        } else {
          if (change === 'scope') rows = [plugin('x', { scope: 'user' }), plugin('y')]
          if (change === 'missing') rows = [plugin('y')]
          if (change === 'enabled') rows = [plugin('x', { enabled: true }), plugin('y')]
          if (change === 'installation') rows = [plugin('x', { installPath: '/other-copy' }), plugin('y')]
          await usePluginStore.getState().fetchPlugins(cwd)
        }
      })
      const confirm = screen.queryByRole('button', { name: 'Enable' })
      await act(async () => { fireEvent.click(confirm ?? original) })
      expect(pluginsApi.enable).not.toHaveBeenCalled()
      expect(pluginsApi.disable).not.toHaveBeenCalled()
      expect(pluginsApi.reload).not.toHaveBeenCalled()
      expect(confirm).toBeNull()
      if (change !== 'missing') expect(screen.getByRole('checkbox', { name: 'Select x' })).not.toBeChecked()
    },
  )

  it('never selects read-only scopes or builtin plugins returned with a user scope', async () => {
    rows = [plugin('x'), plugin('managed', { scope: 'managed' }), plugin('builtin', { scope: 'builtin' }),
      plugin('legacy', { isBuiltin: true, scope: 'user' })]
    render(<PluginList />)
    expect(await screen.findAllByRole('checkbox')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Enable selected' })).toBeDisabled()
  })

  it('does not resurrect confirmation when a project installation changes scope and back in one render', async () => {
    await confirmSelection()
    act(() => {
      usePluginStore.setState({ plugins: [plugin('x', { scope: 'user' }), plugin('y')] })
      usePluginStore.setState({ plugins: rows })
    })
    expect(screen.queryByRole('button', { name: 'Enable' })).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'Select x' })).not.toBeChecked()
    expect(pluginsApi.enable).not.toHaveBeenCalled()
  })

  async function submit(button: HTMLElement) {
    await act(async () => { fireEvent.click(button) })
    await waitFor(() => expect(usePluginStore.getState().isApplying).toBe(false))
  }

  it('requires a fresh confirmation after recovering from a failed list refresh', async () => {
    await confirmSelection()
    vi.mocked(pluginsApi.list).mockRejectedValueOnce(new Error('list offline'))
    await act(() => usePluginStore.getState().fetchPlugins(cwd))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByRole('checkbox', { name: 'Select x' })).toBeChecked()
    expect(screen.queryByRole('button', { name: 'Enable' })).toBeNull()
    expect(pluginsApi.enable).not.toHaveBeenCalled()
    expect(pluginsApi.reload).not.toHaveBeenCalled()
  })

  it('keeps the refused item after a failed refresh and never resubmits the accepted prefix', async () => {
    const button = await confirmSelection()
    vi.mocked(pluginsApi.enable).mockResolvedValueOnce({ ok: true, message: 'saved' })
      .mockRejectedValueOnce(new ApiError(400, { message: 'refused y' }))
    vi.mocked(pluginsApi.list).mockRejectedValueOnce(new Error('list offline'))
    await submit(button)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByRole('checkbox', { name: 'Select x' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select y' })).toBeChecked()
    expect(pluginsApi.enable).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Enable selected' }))
    await submit(screen.getByRole('button', { name: 'Enable' }))
    expect(vi.mocked(pluginsApi.enable).mock.calls.map(([target]) => target.id)).toEqual(['x@fixture', 'y@fixture', 'y@fixture'])
  })

  it.each(['Enable', 'Disable'] as const)('%s retries only the rejected target after a failed reload', async action => {
    const enabled = action === 'Disable'
    rows = [plugin('x', { enabled, scope: 'user' }), plugin('y', { enabled, scope: 'local' })]
    const write = vi.mocked(enabled ? pluginsApi.disable : pluginsApi.enable)
    write.mockResolvedValueOnce({ ok: true, message: 'saved' })
      .mockRejectedValueOnce(new ApiError(400, { message: 'refused y' }))
    vi.mocked(pluginsApi.reload).mockRejectedValueOnce(new Error('runtime offline'))
    await submit(await confirmSelection(action))

    expect(write.mock.calls.map(([target]) => target.id)).toEqual(['x@fixture', 'y@fixture'])
    expect(screen.getByRole('checkbox', { name: 'Select x' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select y' })).toBeChecked()
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('refused y') }))
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('runtime offline') }))
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }))

    fireEvent.click(screen.getByRole('button', { name: action + ' selected' }))
    await submit(screen.getByRole('button', { name: action }))
    expect(write.mock.calls.map(([target]) => target)).toEqual([
      { id: 'x@fixture', scope: 'user', cwd: undefined },
      { id: 'y@fixture', scope: 'local', cwd },
      { id: 'y@fixture', scope: 'local', cwd },
    ])
    expect(pluginsApi.reload).toHaveBeenCalledTimes(2)
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'success' }))
  })

  it.each(['Enable', 'Disable'] as const)('%s reads back a lost response and keeps only unsent items selected', async action => {
    const enabled = action === 'Disable'
    rows = [plugin('x', { enabled }), plugin('y', { enabled })]
    const write = vi.mocked(enabled ? pluginsApi.disable : pluginsApi.enable)
    write.mockImplementationOnce(async () => {
      rows = [plugin('x', { enabled: !enabled }), plugin('y', { enabled })]
      throw new TypeError('lost response')
    })
    await submit(await confirmSelection(action))
    expect(pluginsApi.list).toHaveBeenCalledTimes(2)
    expect(usePluginStore.getState().plugins[0]?.enabled).toBe(!enabled)
    expect(screen.getByRole('checkbox', { name: 'Select x' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select y' })).toBeChecked()
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }))
    fireEvent.click(screen.getByRole('button', { name: action + ' selected' }))
    await submit(screen.getByRole('button', { name: action }))
    expect(write.mock.calls.map(([target]) => target.id)).toEqual(['x@fixture', 'y@fixture'])
  })

  it('never includes an unknown result in a retry even if the list still shows the old state', async () => {
    vi.mocked(pluginsApi.enable).mockRejectedValueOnce(new Error('Request timed out'))
    await submit(await confirmSelection())
    expect(screen.getByRole('checkbox', { name: 'Select x' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select y' })).toBeChecked()
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }))
    fireEvent.click(screen.getByRole('button', { name: 'Enable selected' }))
    await submit(screen.getByRole('button', { name: 'Enable' }))
    expect(vi.mocked(pluginsApi.enable).mock.calls.map(([target]) => target.id)).toEqual(['x@fixture', 'y@fixture'])
  })

  it('reads after a lost second response and a failed reload without offering either item for retry', async () => {
    vi.mocked(pluginsApi.enable).mockResolvedValueOnce({ ok: true, message: 'saved' })
      .mockRejectedValueOnce(new ApiError(502, 'gateway closed'))
    vi.mocked(pluginsApi.reload).mockRejectedValueOnce(new Error('reload offline'))
    await submit(await confirmSelection())
    expect(pluginsApi.list).toHaveBeenCalledTimes(2)
    expect(pluginsApi.reload).toHaveBeenCalledTimes(1)
    expect(pluginsApi.enable).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Enable selected' })).toBeDisabled()
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('y@fixture') }))
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('reload offline') }))
  })

  it('checks the session receipt when explicitly applying changes without replaying a configuration write', async () => {
    vi.mocked(pluginsApi.reload).mockResolvedValueOnce({
      ...applied, session: { ...applied.session, applied: false, reason: 'failed', error: 'chat offline' },
    })
    render(<PluginList />)
    await submit(await screen.findByRole('button', { name: 'Apply changes' }))
    expect(toast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('chat offline') }))
    expect(pluginsApi.enable).not.toHaveBeenCalled()
    expect(pluginsApi.disable).not.toHaveBeenCalled()
    expect(pluginsApi.reload).toHaveBeenCalledExactlyOnceWith(cwd, session.id)
  })

  it.each(['reload', 'invalid receipt', 'session', 'not running', 'missing receipt', 'plugin errors', 'session errors', 'list'])(
    'warns after a saved batch with a failed or incomplete %s',
    async kind => {
      const button = await confirmSelection()
      const reload = vi.mocked(pluginsApi.reload)
      if (kind === 'reload') reload.mockRejectedValueOnce(new Error('runtime offline'))
      if (kind === 'invalid receipt') reload.mockResolvedValueOnce({ ...applied, ok: false } as unknown as typeof applied)
      if (kind === 'list') vi.mocked(pluginsApi.list).mockRejectedValueOnce(new Error('list offline'))
      if (kind === 'session') reload.mockResolvedValueOnce({
        ...applied, session: { ...applied.session, applied: false, reason: 'failed', error: 'session refused' },
      })
      if (kind === 'not running') reload.mockResolvedValueOnce({
        ...applied, session: { ...applied.session, applied: false, reason: 'not_running' },
      })
      if (kind === 'missing receipt') reload.mockResolvedValueOnce({ ok: true, summary: applied.summary })
      if (kind === 'plugin errors') reload.mockResolvedValueOnce({ ...applied, summary: { ...applied.summary, errors: 1 } })
      if (kind === 'session errors') reload.mockResolvedValueOnce({ ...applied, session: { ...applied.session, errors: 1 } })
      await submit(button)
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }))
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Enabled') }))
      if (kind === 'list') {
        fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
        await screen.findByRole('checkbox', { name: 'Select x' })
      }
      expect(screen.getByRole('button', { name: 'Enable selected' })).toBeDisabled()
      expect(pluginsApi.enable).toHaveBeenCalledTimes(2)
      expect(reload).toHaveBeenCalledTimes(1)
      expect(reload).toHaveBeenCalledWith(cwd, session.id)
    },
  )

  it('permits a clean reload without a session receipt when no chat is selected', async () => {
    useSessionStore.setState({ activeSessionId: null })
    rows = [plugin('x', { scope: 'user' }), plugin('y', { scope: 'user' })]
    vi.mocked(pluginsApi.reload).mockResolvedValueOnce({ ok: true, summary: applied.summary })
    await submit(await confirmSelection())
    expect(pluginsApi.reload).toHaveBeenCalledWith(undefined, undefined)
    expect(toast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'success' }))
  })

  it('keeps the accepted session target and drops a late toast after switching chats', async () => {
    let finish!: () => void
    vi.mocked(pluginsApi.enable).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, message: 'saved' })
    }))
    fireEvent.click(await confirmSelection())
    await waitFor(() => expect(pluginsApi.enable).toHaveBeenCalledTimes(1))
    await act(async () => {
      useSessionStore.setState({ activeSessionId: 'session-2' })
      finish()
    })
    await waitFor(() => expect(usePluginStore.getState().isApplying).toBe(false))
    expect(pluginsApi.reload).toHaveBeenCalledExactlyOnceWith(cwd, session.id)
    expect(toast).not.toHaveBeenCalled()
  })
})

describe('Settings > Plugins tab', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSettingsStore.setState({ locale: 'en' })
    useUIStore.setState({ activeSettingsTab: 'providers', pendingSettingsTab: null })
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          title: 'Active session',
          createdAt: '2026-04-20T00:00:00.000Z',
          modifiedAt: '2026-04-20T00:00:00.000Z',
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
      ],
      activeSessionId: 'session-1',
      isLoading: false,
      error: null,
    })
    usePluginStore.setState({
      plugins: [],
      marketplaces: [],
      summary: { total: 0, enabled: 0, errorCount: 0, marketplaceCount: 0 },
      selectedPlugin: null,
      selectedPluginContext: null,
      lastReloadSummary: null,
      isLoading: false,
      isDetailLoading: false,
      isApplying: false,
      error: null,
      fetchPlugins: noop,
      fetchPluginDetail: noop,
      reloadPlugins: vi.fn().mockResolvedValue({
        enabled: 1,
        disabled: 0,
        skills: 2,
        agents: 1,
        hooks: 0,
        mcpServers: 1,
        lspServers: 0,
        errors: 0,
      }),
      enablePlugin: vi.fn().mockResolvedValue('enabled'),
      disablePlugin: vi.fn().mockResolvedValue('disabled'),
      bulkEnablePlugins: vi.fn().mockResolvedValue(0),
      bulkDisablePlugins: vi.fn().mockResolvedValue(0),
      updatePlugin: vi.fn().mockResolvedValue('updated'),
      uninstallPlugin: vi.fn().mockResolvedValue('uninstalled'),
      clearSelection: vi.fn(),
    })
  })

  it('renders plugin browser summary and grouped cards', () => {
    usePluginStore.setState({
      plugins: [
        {
          id: 'github@claude-plugins-official',
          name: 'github',
          marketplace: 'claude-plugins-official',
          scope: 'user',
          enabled: true,
          hasErrors: false,
          isBuiltin: false,
          version: '1.2.3',
          description: 'GitHub integration',
          authorName: 'Anthropic',
          componentCounts: {
            commands: 1,
            agents: 1,
            skills: 2,
            hooks: 0,
            mcpServers: 1,
            lspServers: 0,
          },
          errors: [],
        },
        {
          id: 'pyright-lsp@claude-plugins-official',
          name: 'pyright-lsp',
          marketplace: 'claude-plugins-official',
          scope: 'project',
          enabled: false,
          hasErrors: true,
          isBuiltin: false,
          description: 'Python language tooling',
          componentCounts: {
            commands: 0,
            agents: 0,
            skills: 0,
            hooks: 0,
            mcpServers: 0,
            lspServers: 1,
          },
          errors: ['Executable not found in $PATH'],
        },
      ],
      marketplaces: [
        {
          name: 'claude-plugins-official',
          source: 'github:anthropics/claude-plugins-official',
          autoUpdate: true,
          installedCount: 2,
        },
      ],
      summary: { total: 2, enabled: 1, errorCount: 1, marketplaceCount: 1 },
    })

    render(<Settings />)
    switchToPluginsTab()

    // The settings page head names the page; the list opens on its numbers
    // instead of repeating a second title block under it.
    expect(screen.queryByText('Browse installed plugins')).not.toBeInTheDocument()
    expect(screen.getByText('Total plugins')).toBeInTheDocument()
    expect(screen.getAllByText('Needs attention').length).toBeGreaterThan(0)
    expect(screen.getByText('github')).toBeInTheDocument()
    expect(screen.getByText('Python language tooling')).toBeInTheDocument()
    expect(screen.getByText('Known marketplaces')).toBeInTheDocument()
  })

  it('bulk enables selected disabled plugins from the list after confirmation', async () => {
    const bulkEnablePlugins = vi.fn().mockResolvedValue(2)
    usePluginStore.setState({
      plugins: [
        {
          id: 'drawing@claude-plugins-official',
          name: 'drawing',
          marketplace: 'claude-plugins-official',
          scope: 'user',
          enabled: false,
          hasErrors: false,
          isBuiltin: false,
          description: 'Render diagrams.',
          componentCounts: {
            commands: 0,
            agents: 0,
            skills: 1,
            hooks: 0,
            mcpServers: 0,
            lspServers: 0,
          },
          errors: [],
        },
        {
          id: 'review@claude-plugins-official',
          name: 'review',
          marketplace: 'claude-plugins-official',
          scope: 'project',
          enabled: false,
          hasErrors: false,
          isBuiltin: false,
          description: 'Review pull requests.',
          componentCounts: {
            commands: 0,
            agents: 1,
            skills: 0,
            hooks: 0,
            mcpServers: 0,
            lspServers: 0,
          },
          errors: [],
        },
        {
          id: 'github@claude-plugins-official',
          name: 'github',
          marketplace: 'claude-plugins-official',
          scope: 'user',
          enabled: true,
          hasErrors: false,
          isBuiltin: false,
          description: 'GitHub integration',
          componentCounts: {
            commands: 1,
            agents: 0,
            skills: 0,
            hooks: 0,
            mcpServers: 1,
            lspServers: 0,
          },
          errors: [],
        },
      ],
      summary: { total: 3, enabled: 1, errorCount: 0, marketplaceCount: 1 },
      bulkEnablePlugins,
    })

    render(<Settings />)
    switchToPluginsTab()

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select drawing' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select review' }))
    fireEvent.click(screen.getByRole('button', { name: 'Enable selected' }))

    expect(screen.getByText('Enable 2 selected plugins?')).toBeInTheDocument()
    expect(screen.getByText('This will enable drawing, review and apply plugin changes to the current desktop runtime.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Enable' }))

    await waitFor(() => {
      expect(bulkEnablePlugins).toHaveBeenCalledWith(
        [
          { id: 'drawing@claude-plugins-official', scope: 'user' },
          { id: 'review@claude-plugins-official', scope: 'project' },
        ],
        '/workspace/project',
        'session-1',
      )
    })

    await waitFor(() => {
      expect(screen.getByRole('checkbox', { name: 'Select drawing' })).not.toBeChecked()
      expect(screen.queryByText('2 selected')).not.toBeInTheDocument()
    })
  })

  it('bulk disables selected enabled plugins from the list after confirmation', async () => {
    const bulkDisablePlugins = vi.fn().mockResolvedValue(1)
    usePluginStore.setState({
      plugins: [
        {
          id: 'github@claude-plugins-official',
          name: 'github',
          marketplace: 'claude-plugins-official',
          scope: 'user',
          enabled: true,
          hasErrors: false,
          isBuiltin: false,
          description: 'GitHub integration',
          componentCounts: {
            commands: 1,
            agents: 0,
            skills: 0,
            hooks: 0,
            mcpServers: 1,
            lspServers: 0,
          },
          errors: [],
        },
        {
          id: 'drawing@claude-plugins-official',
          name: 'drawing',
          marketplace: 'claude-plugins-official',
          scope: 'user',
          enabled: false,
          hasErrors: false,
          isBuiltin: false,
          description: 'Render diagrams.',
          componentCounts: {
            commands: 0,
            agents: 0,
            skills: 1,
            hooks: 0,
            mcpServers: 0,
            lspServers: 0,
          },
          errors: [],
        },
      ],
      summary: { total: 2, enabled: 1, errorCount: 0, marketplaceCount: 1 },
      bulkDisablePlugins,
    })

    render(<Settings />)
    switchToPluginsTab()

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select github' }))
    fireEvent.click(screen.getByRole('button', { name: 'Disable selected' }))

    expect(screen.getByText('Disable 1 selected plugins?')).toBeInTheDocument()
    expect(screen.getByText('This will disable github and apply plugin changes to the current desktop runtime.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Disable' }))

    await waitFor(() => {
      expect(bulkDisablePlugins).toHaveBeenCalledWith(
        [
          { id: 'github@claude-plugins-official', scope: 'user' },
        ],
        '/workspace/project',
        'session-1',
      )
    })
  })

  it('renders plugin detail with bundled capability sections', () => {
    usePluginStore.setState({
      selectedPlugin: {
        id: 'github@claude-plugins-official',
        name: 'github',
        marketplace: 'claude-plugins-official',
        scope: 'user',
        enabled: true,
        hasErrors: false,
        isBuiltin: false,
        version: '1.2.3',
        description: 'GitHub integration',
        authorName: 'Anthropic',
        installPath: '/Users/test/.claude/plugins/cache/github',
        componentCounts: {
          commands: 1,
          agents: 1,
          skills: 2,
          hooks: 1,
          mcpServers: 1,
          lspServers: 0,
        },
        capabilities: {
          commands: ['review-pr'],
          agents: ['pr-reviewer'],
          skills: ['commit', 'create-pr'],
          hooks: ['SessionStart'],
          mcpServers: ['github-api'],
          lspServers: [],
        },
        commandEntries: [
          {
            name: 'review-pr',
            description: 'Review the current pull request.',
          },
        ],
        agentEntries: [
          {
            name: 'pr-reviewer',
            description: 'Review pull request quality and risk.',
          },
        ],
        hookEntries: [
          {
            event: 'SessionStart',
            matcher: 'Write',
            actions: ['echo preparing plugin runtime'],
          },
        ],
        skillEntries: [
          {
            name: 'create-pr',
            description: 'Create a pull request from the current branch.',
          },
          {
            name: 'commit',
            description: 'Commit the current staged changes.',
            version: '1.0.0',
          },
        ],
        mcpServerEntries: [
          {
            name: 'plugin:github:github-api',
            displayName: 'github-api',
            transport: 'http',
            summary: 'https://api.github.com/mcp',
          },
        ],
        errors: [],
      },
    })

    render(<Settings />)
    switchToPluginsTab()

    expect(screen.getByText('Plugin Detail')).toBeInTheDocument()
    expect(screen.getByText('GitHub integration')).toBeInTheDocument()
    expect(screen.getByText('Bundled capabilities')).toBeInTheDocument()
    expect(screen.getByText('/review-pr')).toBeInTheDocument()
    expect(screen.getByText('Review pull request quality and risk.')).toBeInTheDocument()
    expect(screen.getByText('echo preparing plugin runtime')).toBeInTheDocument()
    expect(screen.getByText('Create a pull request from the current branch.')).toBeInTheDocument()
    expect(screen.getByText('https://api.github.com/mcp')).toBeInTheDocument()
    expect(screen.getByText('Apply changes')).toBeInTheDocument()
    expect(screen.getByText('Uninstall')).toBeInTheDocument()
    act(() => {
      usePluginStore.setState({ selectedPluginContext: '/workspace/project' })
      useSessionStore.setState({ activeSessionId: null })
    })
    expect(screen.queryByText('Uninstall')).not.toBeInTheDocument()
    expect(usePluginStore.getState().clearSelection).toHaveBeenCalled()
  })

  it('keeps plugin detail hook order stable while the selected plugin reloads', () => {
    usePluginStore.setState({
      selectedPlugin: {
        id: 'github@claude-plugins-official',
        name: 'github',
        marketplace: 'claude-plugins-official',
        scope: 'user',
        enabled: false,
        hasErrors: false,
        isBuiltin: false,
        description: 'GitHub integration',
        componentCounts: {
          commands: 1,
          agents: 0,
          skills: 0,
          hooks: 0,
          mcpServers: 0,
          lspServers: 0,
        },
        capabilities: {
          commands: ['review-pr'],
          agents: [],
          skills: [],
          hooks: [],
          mcpServers: [],
          lspServers: [],
        },
        commandEntries: [
          {
            name: 'review-pr',
            description: 'Review the current pull request.',
          },
        ],
        agentEntries: [],
        hookEntries: [],
        skillEntries: [],
        mcpServerEntries: [],
        errors: [],
      },
    })

    const { container } = render(<Settings />)
    switchToPluginsTab()

    expect(screen.getByText('GitHub integration')).toBeInTheDocument()

    act(() => {
      usePluginStore.setState({ isDetailLoading: true })
    })

    expect(container.querySelector('.animate-spin')).toBeInTheDocument()
  })

  it('navigates plugin skills into the shared Skills page flow', () => {
    usePluginStore.setState({
      selectedPlugin: {
        id: 'telegram@claude-plugins-official',
        name: 'telegram',
        marketplace: 'claude-plugins-official',
        scope: 'user',
        enabled: true,
        hasErrors: false,
        isBuiltin: false,
        description: 'Telegram integration',
        componentCounts: {
          commands: 0,
          agents: 0,
          skills: 1,
          hooks: 0,
          mcpServers: 0,
          lspServers: 0,
        },
        capabilities: {
          commands: [],
          agents: [],
          skills: ['telegram:access'],
          hooks: [],
          mcpServers: [],
          lspServers: [],
        },
        commandEntries: [],
        agentEntries: [],
        hookEntries: [],
        skillEntries: [
          {
            name: 'telegram:access',
            displayName: 'access',
            description: 'Manage Telegram access.',
            pluginName: 'telegram',
          },
        ],
        mcpServerEntries: [],
        errors: [],
      },
    })

    render(<Settings />)
    switchToPluginsTab()

    fireEvent.click(screen.getByText('access'))

    expect(MOCK_FETCH_SKILL_DETAIL).toHaveBeenCalledWith('plugin', 'telegram:access', '/workspace/project', 'plugins')
  })

  it('disables shared navigation cards for disabled plugins', () => {
    usePluginStore.setState({
      selectedPlugin: {
        id: 'codex@openai-codex',
        name: 'codex',
        marketplace: 'openai-codex',
        scope: 'user',
        enabled: false,
        hasErrors: false,
        isBuiltin: false,
        description: 'Use Codex from Claude Code',
        componentCounts: {
          commands: 0,
          agents: 1,
          skills: 1,
          hooks: 0,
          mcpServers: 0,
          lspServers: 0,
        },
        capabilities: {
          commands: [],
          agents: ['codex:codex-rescue'],
          skills: ['codex:gpt-5-4-prompting'],
          hooks: [],
          mcpServers: [],
          lspServers: [],
        },
        commandEntries: [],
        agentEntries: [
          {
            name: 'codex:codex-rescue',
            displayName: 'codex-rescue',
            description: 'Delegate to Codex.',
          },
        ],
        hookEntries: [],
        skillEntries: [
          {
            name: 'codex:gpt-5-4-prompting',
            displayName: 'gpt-5-4-prompting',
            description: 'Prompting guide.',
          },
        ],
        mcpServerEntries: [],
        errors: [],
      },
    })

    render(<Settings />)
    switchToPluginsTab()

    expect(screen.getAllByText('Enable this plugin and apply changes before opening its skills, agents, or MCP entries in the shared management pages.').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: /codex-rescue/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /gpt-5-4-prompting/i })).toBeDisabled()
  })

  // The store records a failed post-change runtime reload in `refreshWarning`
  // and still resolves, so the action itself reads as a success. Without the
  // warning surfacing, "disabled the plugin but the runtime never reloaded"
  // looks identical to a clean success.
  it('warns when a plugin change succeeds but the runtime reload fails', async () => {
    usePluginStore.setState({
      selectedPlugin: {
        id: 'github@claude-plugins-official',
        name: 'github',
        marketplace: 'claude-plugins-official',
        scope: 'user',
        enabled: true,
        hasErrors: false,
        isBuiltin: false,
        description: 'GitHub integration',
        componentCounts: {
          commands: 0, agents: 0, skills: 0, hooks: 0, mcpServers: 0, lspServers: 0,
        },
        capabilities: {
          commands: [], agents: [], skills: [], hooks: [], mcpServers: [], lspServers: [],
        },
        commandEntries: [],
        agentEntries: [],
        hookEntries: [],
        skillEntries: [],
        mcpServerEntries: [],
        errors: [],
      },
      disablePlugin: async () => {
        usePluginStore.setState({ refreshWarning: 'runtime refresh failed' })
        return 'Plugin disabled'
      },
    })

    render(<Settings />)
    switchToPluginsTab()

    fireEvent.click(screen.getByRole('button', { name: 'Disable' }))

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(
        toasts.some(t => t.type === 'warning' && t.message.includes('runtime refresh failed')),
        `expected a warning toast, got ${JSON.stringify(toasts)}`,
      ).toBe(true)
    })
  })
})
