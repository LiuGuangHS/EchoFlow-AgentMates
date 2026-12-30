import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'

import { McpSettings } from '../pages/McpSettings'
import { api, getAuthToken, getBaseUrl, setApiConnection } from '../api/client'
import { sessionsApi } from '../api/sessions'
import { mcpApi } from '../api/mcp'
import * as desktopRuntime from '../lib/desktopRuntime'
import { useUIStore } from '../stores/uiStore'
import { useMcpStore } from '../stores/mcpStore'
import { useSessionStore } from '../stores/sessionStore'
import { useSettingsStore } from '../stores/settingsStore'
import type { McpReconnectResult, McpServerRecord, McpSessionSync, McpToggleResult } from '../types/mcp'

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
      projectSharing: vi.fn(),
    },
  }
})

const originalAddToast = useUIStore.getState().addToast

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function localServer(name: string, project: string): McpServerRecord {
  const url = `https://${project}.invalid/mcp`
  return {
    name, scope: 'local', projectPath: `/workspace/${project}`, transport: 'http',
    enabled: true, status: 'connected', statusLabel: 'Connected', summary: url,
    configLocation: '/fixture/config', canEdit: true, canRemove: true, canReconnect: true, canToggle: true,
    config: { type: 'http', url, headers: { Authorization: `fake-${project}` }, oauth: { clientId: project } },
  }
}

async function renderLoadedMcpSettings() {
  const result = render(<McpSettings />)
  await waitFor(() => {
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
  return result
}

describe('McpSettings', () => {
  beforeEach(() => {
    useUIStore.setState({ addToast: originalAddToast, toasts: [] })
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({
      projects: [{
        projectPath: '/workspace/selected-project',
        realPath: '/workspace/selected-project',
        projectName: 'selected-project',
        repoName: 'org/selected-project',
        branch: 'main',
        isGit: true,
        modifiedAt: '2026-05-25T00:00:00.000Z',
        sessionCount: 1,
      }],
    })
    vi.mocked(mcpApi.projectPaths).mockResolvedValue({
      projectPaths: ['/workspace/config-project'],
    })
    vi.mocked(mcpApi.projectSharing).mockImplementation(async (_name, paths, sourceCwd) => ({
      projects: paths.map(projectPath => ({ projectPath, revision: null, selected: projectPath === sourceCwd })),
    }))
    useSettingsStore.setState({ locale: 'en' })
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          title: 'Test Session',
          createdAt: '',
          modifiedAt: '',
          messageCount: 0,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
      ],
      activeSessionId: 'session-1',
      isLoading: false,
      error: null,
      fetchSessions: vi.fn(),
      createSession: vi.fn(),
      deleteSession: vi.fn(),
      renameSession: vi.fn(),
      updateSessionTitle: vi.fn(),
      setActiveSession: vi.fn(),
    })
    useMcpStore.setState({
      servers: [],
      selectedServer: null,
      isLoading: false,
      error: null,
      fetchServers: vi.fn().mockResolvedValue(undefined),
      createServer: vi.fn(),
      updateServer: vi.fn(),
      deleteServer: vi.fn(),
      toggleServer: vi.fn(),
      reconnectServer: vi.fn(),
      refreshServerStatus: vi.fn(),
      selectServer: vi.fn(),
    })
  })

  it('names the selected import file and keeps it visible when picking another file is cancelled', async () => {
    await renderLoadedMcpSettings()
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    const dialog = within(screen.getByRole('dialog'))
    const choose = dialog.getByRole('button', { name: 'Choose file' })
    expect(choose).toHaveAccessibleDescription('mcp.json')
    const input = dialog.getByLabelText('mcp.json')
    fireEvent.change(input, { target: { files: [new File(['{}'], 'project.settings.json')] } })
    expect(await dialog.findByRole('alert')).toBeVisible()
    expect(choose).toHaveAccessibleDescription('project.settings.json')
    fireEvent.change(input, { target: { files: [] } })
    expect(choose).toHaveAccessibleDescription('project.settings.json')
    expect(dialog.getByRole('button', { name: 'Import' })).toBeDisabled()
  })

  it('previews a file without exposing credentials and waits for the accepted write before a cancelled import reloads', async () => {
    const first = { command: 'node', env: { TOKEN: 'private-value' } }
    const mcpServers = { first, second: first, old: first, bad: {} }
    let finish!: () => void
    const send = vi.spyOn(mcpApi, 'importServers').mockResolvedValueOnce({ items: [
      { name: 'first', status: 'add' }, { name: 'second', status: 'add' },
      { name: 'old', status: 'conflict' }, { name: 'bad', status: 'invalid' },
    ] }).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ items: [{ name: 'first', status: 'added' }] })
    }))
    try {
      await renderLoadedMcpSettings()
      fireEvent.click(screen.getByRole('button', { name: 'Import' }))
      const dialog = within(screen.getByRole('dialog'))
      const file = new File([JSON.stringify({ mcpServers })], 'mcp.json')
      fireEvent.change(dialog.getByLabelText('mcp.json'), { target: { files: [file] } })
      expect(await dialog.findByRole('checkbox', { name: 'first' })).toBeChecked()
      expect(dialog.getByRole('checkbox', { name: 'old' })).toBeDisabled()
      expect(dialog.getByRole('checkbox', { name: 'bad' })).toBeDisabled()
      expect(document.body.textContent).not.toContain('private-value')
      expect(send).toHaveBeenCalledTimes(1)
      const reload = vi.mocked(useMcpStore.getState().fetchServers)
      reload.mockClear()
      fireEvent.click(dialog.getByRole('button', { name: 'Import' }))
      expect(dialog.getByRole('button', { name: 'Choose file' })).toBeDisabled()
      fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
      expect(reload).not.toHaveBeenCalled()
      await act(async () => finish())
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
      expect(send).toHaveBeenLastCalledWith('apply', 'local', { first }, '/workspace/project')
      expect(send).toHaveBeenCalledTimes(2)
    } finally {
      send.mockRestore()
    }
  })

  describe('MCP import targets', () => {
    const host = 'https://a.invalid'
    const entry = { command: 'node', env: { TOKEN: 'private-value' } }
    const preview = { items: [{ name: 'first', status: 'add' }, { name: 'second', status: 'add' }] }
    const accepted = { items: [{ name: 'first', status: 'added' }] }
    let previousUrl: string
    let previousToken: string | null

    beforeEach(() => {
      // Desktop reconnects can retain the active project and its dialog key.
      vi.spyOn(desktopRuntime, 'isDesktopRuntime').mockReturnValue(true)
      previousUrl = getBaseUrl()
      previousToken = getAuthToken()
      setApiConnection(host, 'fake-a')
    })

    afterEach(() => {
      cleanup()
      vi.restoreAllMocks()
      setApiConnection(previousUrl, previousToken)
    })

    function openImport(names = ['first', 'second']) {
      fireEvent.click(screen.getByRole('button', { name: 'Import' }))
      const dialog = within(screen.getByRole('dialog'))
      const mcpServers = Object.fromEntries(names.map(name => [name, entry]))
      const file = new File([JSON.stringify({ mcpServers })], 'mcp.json')
      fireEvent.change(dialog.getByLabelText('mcp.json'), { target: { files: [file] } })
      return dialog
    }

    function applyCall(name: string) {
      return ['/api/mcp/import/apply', {
        scope: 'local', cwd: '/workspace/project', config: { mcpServers: { [name]: entry } },
      }]
    }

    it.each(['A-B-A', 'same URL, new token', 'same URL, new role'])('stops the batch across %s', async change => {
      const first = deferred<typeof accepted>()
      const post = vi.spyOn(api, 'post').mockResolvedValueOnce(preview).mockReturnValueOnce(first.promise)
        .mockResolvedValue({ items: [{ name: 'second', status: 'added' }] })
      await renderLoadedMcpSettings()
      const dialog = openImport()
      expect(await dialog.findByRole('checkbox', { name: 'first' })).toBeChecked()
      const reload = vi.mocked(useMcpStore.getState().fetchServers)
      reload.mockClear()
      fireEvent.click(dialog.getByRole('button', { name: 'Import' }))
      expect(post.mock.calls.slice(1)).toEqual([applyCall('first')])
      act(() => {
        if (change === 'A-B-A') setApiConnection('https://b.invalid', 'fake-b')
        setApiConnection(host, change === 'same URL, new token' ? 'fake-b' : 'fake-a', change === 'same URL, new role')
      })
      await act(async () => first.resolve(accepted))
      expect.soft(post.mock.calls.slice(1)).toEqual([applyCall('first')])
      expect.soft(reload).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('discards a pending preview when the identity changes and leaves the new dialog untouched', async () => {
      const pending = deferred<typeof preview>()
      const post = vi.spyOn(api, 'post').mockReturnValueOnce(pending.promise)
      await renderLoadedMcpSettings()
      openImport()
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
      act(() => setApiConnection(host, 'fake-b'))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Import' }))
      await act(async () => pending.resolve(preview))
      const fresh = within(screen.getByRole('dialog'))
      expect(fresh.queryByRole('checkbox')).not.toBeInTheDocument()
      expect(fresh.getByRole('button', { name: 'Import' })).toBeDisabled()
      expect(post).toHaveBeenCalledTimes(1)
    })

    it('prevents submitting a ready preview under another identity at the same address', async () => {
      const post = vi.spyOn(api, 'post').mockResolvedValueOnce(preview).mockResolvedValue(accepted)
      await renderLoadedMcpSettings()
      const dialog = openImport()
      await dialog.findByRole('checkbox', { name: 'first' })
      const submit = dialog.getByRole('button', { name: 'Import' })
      act(() => {
        setApiConnection(host, 'fake-b')
        fireEvent.click(submit)
      })
      expect(post).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('rejects a duplicate preview before it can replay an unconfirmed write', async () => {
      const post = vi.spyOn(api, 'post').mockResolvedValueOnce({ items: [preview.items[0], preview.items[0]] })
        .mockResolvedValue({ items: [] })
      await renderLoadedMcpSettings()
      const dialog = openImport()
      await waitFor(() => expect(dialog.queryByRole('status')).not.toBeInTheDocument())
      await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Import' })) })
      expect(post).toHaveBeenCalledTimes(1)
      expect(dialog.getByRole('alert')).toHaveTextContent('Failed to import configuration')
    })

    it.each(['Escape', 'unmount', 'cancel then reconnect'])('settles the accepted write after %s', async action => {
      const first = deferred<typeof accepted>()
      const post = vi.spyOn(api, 'post').mockResolvedValueOnce(preview).mockReturnValue(first.promise)
      const view = await renderLoadedMcpSettings()
      const dialog = openImport()
      await dialog.findByRole('checkbox', { name: 'first' })
      const reload = vi.mocked(useMcpStore.getState().fetchServers)
      reload.mockClear()
      fireEvent.click(dialog.getByRole('button', { name: 'Import' }))
      if (action === 'unmount') view.unmount()
      else fireEvent.keyDown(document, { key: 'Escape' })
      if (action === 'cancel then reconnect') act(() => setApiConnection(host, 'fake-b'))
      expect(reload).not.toHaveBeenCalled()
      await act(async () => first.resolve(accepted))
      expect(post.mock.calls.slice(1)).toEqual([applyCall('first')])
      expect(reload).toHaveBeenCalledTimes(action === 'cancel then reconnect' ? 0 : 1)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('only retries a matching failed receipt after manual selection on the same connection', async () => {
      const post = vi.spyOn(api, 'post').mockResolvedValueOnce(preview).mockResolvedValueOnce(accepted)
        .mockResolvedValueOnce({ items: [{ name: 'second', status: 'failed' }] })
        .mockResolvedValueOnce({ items: [{ name: 'second', status: 'added' }] })
      await renderLoadedMcpSettings()
      const dialog = openImport()
      const first = await dialog.findByRole('checkbox', { name: 'first' })
      const second = dialog.getByRole('checkbox', { name: 'second' })
      act(() => setApiConnection(host, 'fake-a'))
      fireEvent.click(dialog.getByRole('button', { name: 'Import' }))
      await dialog.findByText('Failed to import configuration')
      expect(post.mock.calls.slice(1)).toEqual([applyCall('first'), applyCall('second')])
      expect(first).toBeChecked()
      expect(first).toBeDisabled()
      expect(second).not.toBeChecked()
      expect(second).toBeEnabled()
      expect(dialog.getByRole('button', { name: 'Import' })).toBeDisabled()
      fireEvent.click(second)
      fireEvent.click(dialog.getByRole('button', { name: 'Import' }))
      await waitFor(() => expect(dialog.getAllByText('Configuration imported successfully')).toHaveLength(2))
      expect(second).toBeChecked()
      expect(post.mock.calls.slice(1)).toEqual([applyCall('first'), applyCall('second'), applyCall('second')])
    })

    it('keeps unconfirmed writes separate from conflicts and failures without replaying them', async () => {
      const names = ['lost', 'empty', 'mismatch', 'multiple', 'preview', 'existing', 'invalid']
      const post = vi.spyOn(api, 'post').mockResolvedValueOnce({ items: names.map(name => ({ name, status: 'add' })) })
        .mockRejectedValueOnce(new Error('private-value'))
        .mockResolvedValueOnce({ items: [] })
        .mockResolvedValueOnce({ items: [{ name: 'other', status: 'failed' }] })
        .mockResolvedValueOnce({ items: [{ name: 'multiple', status: 'failed' }, { name: 'extra', status: 'added' }] })
        .mockResolvedValueOnce({ items: [{ name: 'preview', status: 'add' }] })
        .mockResolvedValueOnce({ items: [{ name: 'existing', status: 'conflict' }] })
        .mockResolvedValueOnce({ items: [{ name: 'invalid', status: 'invalid' }] })
      await renderLoadedMcpSettings()
      const dialog = openImport(names)
      await dialog.findByRole('checkbox', { name: 'lost' })
      fireEvent.click(dialog.getByRole('button', { name: 'Import' }))
      await dialog.findByText('Invalid configuration')
      expect(post.mock.calls.slice(1)).toEqual(names.map(applyCall))
      expect(dialog.getByText('Name already exists. Existing configuration kept.')).toBeVisible()
      expect(document.body.textContent).not.toContain('private-value')
      for (const name of names.slice(0, 5)) {
        const row = dialog.getByRole('checkbox', { name })
        expect.soft(row).toHaveAccessibleDescription(/Sent without confirmation/)
        expect.soft(row).toBeDisabled()
      }
      expect(dialog.getByRole('button', { name: 'Import' })).toBeDisabled()
    })

    it('does not reselect an unconfirmed write when returning to the same file and scope', async () => {
      const post = vi.spyOn(api, 'post').mockResolvedValueOnce(preview)
        .mockResolvedValueOnce({ items: [] })
        .mockResolvedValueOnce(preview).mockResolvedValueOnce(preview)
        .mockResolvedValue({ items: [{ name: 'second', status: 'added' }] })
      await renderLoadedMcpSettings()
      const dialog = openImport()
      fireEvent.click(await dialog.findByRole('checkbox', { name: 'second' }))
      fireEvent.click(dialog.getByRole('button', { name: 'Import' }))
      await dialog.findByText(/Sent without confirmation/)
      const scope = dialog.getByRole('combobox')
      fireEvent.change(scope, { target: { value: 'user' } })
      expect(await dialog.findByRole('checkbox', { name: 'first' })).toBeChecked()
      fireEvent.change(scope, { target: { value: 'local' } })
      const first = await dialog.findByRole('checkbox', { name: 'first' })
      expect.soft(first).not.toBeChecked()
      expect.soft(first).toBeDisabled()
      expect(dialog.getByRole('checkbox', { name: 'second' })).toBeChecked()
      await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Import' })) })
      expect(post.mock.calls.filter(([path]) => path.endsWith('/apply'))).toEqual([
        applyCall('first'), applyCall('second'),
      ])
      post.mockResolvedValueOnce({ items: [preview.items[0]] })
      const replacement = new File([JSON.stringify({ mcpServers: { first: { command: 'other' } } })], 'other.json')
      fireEvent.change(dialog.getByLabelText('mcp.json'), { target: { files: [replacement] } })
      expect(await dialog.findByRole('checkbox', { name: 'first' })).toBeChecked()
      expect(post).toHaveBeenCalledTimes(6)
    })
  })

  it('loads MCP servers for the active and recent projects on mount', async () => {
    const fetchServers = vi.fn().mockResolvedValue(undefined)
    useMcpStore.setState({ fetchServers })

    render(<McpSettings />)

    await waitFor(() => {
      expect(fetchServers).toHaveBeenCalledWith(
        ['/workspace/project', '/workspace/selected-project', '/workspace/config-project'],
        '/workspace/project',
      )
    })
  })

  it('shows a loading state before project MCP paths and servers finish loading', async () => {
    let resolveRecentProjects!: (value: Awaited<ReturnType<typeof sessionsApi.getRecentProjects>>) => void
    const fetchServers = vi.fn().mockResolvedValue(undefined)
    vi.mocked(sessionsApi.getRecentProjects).mockImplementation(() => new Promise((resolve) => {
      resolveRecentProjects = resolve
    }))
    useMcpStore.setState({ fetchServers })

    render(<McpSettings />)

    expect(screen.getByRole('status')).toHaveTextContent('Loading...')
    expect(screen.queryByText('No MCP servers configured yet')).not.toBeInTheDocument()
    expect(screen.queryByText('Total servers')).not.toBeInTheDocument()

    await act(async () => {
      resolveRecentProjects({ projects: [] })
    })

    await waitFor(() => {
      expect(fetchServers).toHaveBeenCalledWith(['/workspace/project', '/workspace/config-project'], '/workspace/project')
    })
    await waitFor(() => {
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })
  })

  it('keeps cached MCP servers visible while a remount refresh is pending', async () => {
    vi.mocked(sessionsApi.getRecentProjects).mockImplementation(() => new Promise(() => {}))
    useMcpStore.setState({
      servers: [{
        name: 'cached-user',
        scope: 'user',
        transport: 'http',
        enabled: true,
        status: 'connected',
        statusLabel: 'Connected',
        configLocation: '/tmp/config',
        summary: 'https://example.com/mcp',
        canEdit: true,
        canRemove: true,
        canReconnect: true,
        canToggle: true,
        config: { type: 'http', url: 'https://example.com/mcp', headers: {} },
      }],
    })

    render(<McpSettings />)

    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.getByText('cached-user')).toBeInTheDocument()
  })

  it('renders the empty state and add button', async () => {
    await renderLoadedMcpSettings()

    expect(screen.getByText('MCP servers')).toBeInTheDocument()
    expect(screen.getByText('No MCP servers configured yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /add server/i })).toBeInTheDocument()
  })

  it('shows plugin and user MCP servers in grouped sections', async () => {
    useMcpStore.setState({
      servers: [
        {
          name: 'plugin:telegram:telegram',
          scope: 'dynamic',
          transport: 'stdio',
          enabled: true,
          status: 'connected',
          statusLabel: 'Connected',
          configLocation: '/tmp/config',
          summary: 'npx @telegram/mcp',
          canEdit: false,
          canRemove: false,
          canReconnect: true,
          canToggle: true,
          config: { type: 'stdio', command: 'npx', args: ['@telegram/mcp'], env: {} },
        },
        {
          name: 'global-user',
          scope: 'user',
          transport: 'http',
          enabled: true,
          status: 'connected',
          statusLabel: 'Connected',
          configLocation: '/tmp/config',
          summary: 'https://example.com/mcp',
          canEdit: true,
          canRemove: true,
          canReconnect: true,
          canToggle: true,
          config: { type: 'http', url: 'https://example.com/mcp', headers: {} },
        },
      ],
    })

    await renderLoadedMcpSettings()

    expect(screen.getAllByText('Plugin').length).toBeGreaterThan(0)
    expect(screen.getAllByText('User').length).toBeGreaterThan(0)
    expect(screen.getByText('plugin:telegram:telegram')).toBeInTheDocument()
    expect(screen.getByText('global-user')).toBeInTheDocument()
  })

  it('redacts sensitive MCP command details from the list and details views', async () => {
    const server = {
      name: 'context7',
      scope: 'local',
      transport: 'stdio',
      enabled: true,
      status: 'connected',
      statusLabel: 'Connected',
      configLocation: '/workspace/project/.mcp.json',
      summary: 'npx context7 --api-key sk-summary-secret',
      canEdit: false,
      canRemove: false,
      canReconnect: true,
      canToggle: true,
      projectPath: '/workspace/project',
      config: {
        type: 'stdio',
        command: 'npx',
        args: ['context7', '--api-key', 'sk-argument-secret'],
        env: { CONTEXT7_API_KEY: 'sk-env-secret' },
      },
    } as const

    useMcpStore.setState({ servers: [server] })

    await renderLoadedMcpSettings()

    expect(document.body.textContent).not.toContain('sk-summary-secret')
    expect(document.body.textContent).not.toContain('sk-argument-secret')
    expect(document.body.textContent).not.toContain('sk-env-secret')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open context7' }))
    })

    expect(document.body.textContent).not.toContain('sk-summary-secret')
    expect(document.body.textContent).not.toContain('sk-argument-secret')
    expect(document.body.textContent).not.toContain('sk-env-secret')
  })

  it('redacts editable MCP secrets without replacing unchanged values on save', async () => {
    const server = {
      name: 'context7',
      scope: 'local',
      transport: 'stdio',
      enabled: true,
      status: 'connected',
      statusLabel: 'Connected',
      configLocation: '/workspace/project/.mcp.json',
      summary: 'npx context7 --api-key sk-summary-edit-secret',
      canEdit: true,
      canRemove: true,
      canReconnect: true,
      canToggle: true,
      projectPath: '/workspace/project',
      config: {
        type: 'stdio',
        command: 'npx',
        args: ['context7', '--api-key', 'sk-argument-edit-secret'],
        env: {
          CONTEXT7_API_KEY: 'sk-env-edit-secret',
          LOG_LEVEL: 'debug',
        },
      },
    } as const
    const updateServer = vi.fn().mockResolvedValue(server)

    useMcpStore.setState({ servers: [server], updateServer })

    await renderLoadedMcpSettings()

    expect(document.body.textContent).not.toContain('sk-summary-edit-secret')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open context7' }))
    })

    expect(document.body.textContent).not.toContain('sk-summary-edit-secret')
    expect(document.body.textContent).not.toContain('sk-argument-edit-secret')
    expect(document.body.textContent).not.toContain('sk-env-edit-secret')
    expect(screen.queryByDisplayValue('sk-argument-edit-secret')).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('sk-env-edit-secret')).not.toBeInTheDocument()
    expect(screen.getByDisplayValue('debug')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })

    expect(updateServer).toHaveBeenCalledWith(
      server,
      {
        scope: 'local',
        config: {
          type: 'stdio',
          command: 'npx',
          args: ['context7', '--api-key', 'sk-argument-edit-secret'],
          env: {
            CONTEXT7_API_KEY: 'sk-env-edit-secret',
            LOG_LEVEL: 'debug',
          },
        },
      },
      '/workspace/project',
    )
  })

  it('uses the server MCP name rules before enabling Save', async () => {
    await renderLoadedMcpSettings()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /add server/i }))
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^User/i }))
    })

    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'bad name' } })
    fireEvent.change(screen.getByLabelText(/Command to launch/), { target: { value: 'echo' } })

    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'bad/name' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'bad.name' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: '某某服务器' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('names each dynamic MCP input and deletes only the selected row', async () => {
    await renderLoadedMcpSettings()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /add server/i })) })

    fireEvent.click(screen.getByRole('button', { name: 'Add argument' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Arguments 2' }), { target: { value: '--verbose' } })
    fireEvent.click(screen.getByRole('button', { name: 'Delete Arguments 1' }))
    expect(screen.getByRole('textbox', { name: 'Arguments 1' })).toHaveValue('--verbose')
    expect(screen.queryByRole('textbox', { name: 'Arguments 2' })).toBeNull()

    for (const [title, addLabel] of [['Environment variables', 'Add environment variable'], ['Headers', 'Add header']] as const) {
      if (title === 'Headers') fireEvent.click(screen.getByRole('radio', { name: 'Streamable HTTP' }))
      fireEvent.click(screen.getByRole('button', { name: addLabel }))
      fireEvent.change(screen.getByRole('textbox', { name: `${title} 2 Key` }), { target: { value: 'fixture' } })
      fireEvent.change(screen.getByRole('textbox', { name: `${title} 2 Value` }), { target: { value: 'retained' } })
      fireEvent.click(screen.getByRole('button', { name: `Delete ${title} 1` }))
      expect(screen.getByRole('textbox', { name: `${title} 1 Key` })).toHaveValue('fixture')
      expect(screen.getByRole('textbox', { name: `${title} 1 Value` })).toHaveValue('retained')
      expect(screen.queryByRole('button', { name: `Delete ${title} 2` })).toBeNull()
    }
  })

  it('switches transport from the segmented control on create and locks it while editing', async () => {
    const server = {
      name: 'global-user',
      scope: 'user',
      transport: 'http',
      enabled: true,
      status: 'connected',
      statusLabel: 'Connected',
      configLocation: '/tmp/config',
      summary: 'https://example.com/mcp',
      canEdit: true,
      canRemove: true,
      canReconnect: true,
      canToggle: true,
      config: { type: 'http', url: 'https://example.com/mcp', headers: {} },
    } as const
    useMcpStore.setState({ servers: [server] })

    await renderLoadedMcpSettings()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /add server/i }))
    })

    const transport = screen.getByRole('radiogroup', { name: 'Transport' })
    expect(screen.getByRole('radio', { name: 'STDIO' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByLabelText(/Command to launch/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('radio', { name: 'Streamable HTTP' }))
    expect(screen.getByRole('radio', { name: 'Streamable HTTP' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByLabelText(/Command to launch/)).not.toBeInTheDocument()
    expect(screen.getByLabelText(/^URL/)).toBeInTheDocument()
    expect(transport).not.toHaveTextContent(/expand_more|check/)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /back/i }))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open global-user' }))
    })

    for (const radio of screen.getAllByRole('radio')) expect(radio).toBeDisabled()
    expect(screen.getByRole('radio', { name: 'Streamable HTTP' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('If you would like to switch MCP server type, uninstall first.')).toBeInTheDocument()
  })

  it('keeps same-name project MCP servers distinct by project path', async () => {
    useMcpStore.setState({
      servers: [
        {
          name: 'context7',
          scope: 'local',
          transport: 'stdio',
          enabled: true,
          status: 'connected',
          statusLabel: 'Connected',
          configLocation: '/workspace/project-a/.claude.json',
          summary: 'npx @upstash/context7-mcp',
          canEdit: true,
          canRemove: true,
          canReconnect: true,
          canToggle: true,
          projectPath: '/workspace/project-a',
          config: { type: 'stdio', command: 'npx', args: ['@upstash/context7-mcp'], env: {} },
        },
        {
          name: 'context7',
          scope: 'local',
          transport: 'stdio',
          enabled: true,
          status: 'connected',
          statusLabel: 'Connected',
          configLocation: '/workspace/project-b/.claude.json',
          summary: 'npx @upstash/context7-mcp',
          canEdit: true,
          canRemove: true,
          canReconnect: true,
          canToggle: true,
          projectPath: '/workspace/project-b',
          config: { type: 'stdio', command: 'npx', args: ['@upstash/context7-mcp'], env: {} },
        },
      ],
    })

    await renderLoadedMcpSettings()

    expect(screen.getAllByText('context7')).toHaveLength(2)
    expect(screen.getByText('/workspace/project-a')).toBeInTheDocument()
    expect(screen.getByText('/workspace/project-b')).toBeInTheDocument()
  })

  it('starts background status refresh after the fast list render', async () => {
    const server = {
      name: 'deepwiki',
      scope: 'user',
      transport: 'http',
      enabled: true,
      status: 'checking' as const,
      statusLabel: 'Checking',
      configLocation: '/tmp/config',
      summary: 'https://example.com/mcp',
      canEdit: true,
      canRemove: true,
      canReconnect: true,
      canToggle: true,
      config: { type: 'http' as const, url: 'https://example.com/mcp', headers: {} },
    }
    const refreshServerStatus = vi.fn().mockResolvedValue({
      ...server,
      status: 'connected' as const,
      statusLabel: 'Connected',
    })

    useMcpStore.setState({
      servers: [server],
      refreshServerStatus,
    })

    await renderLoadedMcpSettings()

    expect(screen.getByText('Checking')).toBeInTheDocument()

    await waitFor(() => {
      expect(refreshServerStatus).toHaveBeenCalledWith(server, '/workspace/project')
    })
  })

  it('shows another project server as configured without probing or counting it as connected', async () => {
    const refreshServerStatus = vi.fn()
    useMcpStore.setState({
      servers: [{
        name: 'maya',
        scope: 'project',
        transport: 'stdio',
        enabled: true,
        status: 'connected',
        statusLabel: 'Connected',
        configLocation: '/workspace/maya/.mcp.json',
        summary: 'python maya_server.py',
        canEdit: true,
        canRemove: true,
        canReconnect: true,
        canToggle: true,
        projectPath: '/workspace/maya',
        activeInCurrentContext: false,
        config: { type: 'stdio', command: 'python', args: ['maya_server.py'], env: {} },
      }],
      refreshServerStatus,
    })

    await renderLoadedMcpSettings()

    expect(screen.getByText('Configured')).toBeInTheDocument()
    expect(screen.getByText('Not loaded in the current chat. Open a chat in this project to use it.')).toBeInTheDocument()
    expect(screen.queryByText('Connected')).not.toBeInTheDocument()
    expect(screen.getByText('Connection checks for current project').parentElement?.parentElement).toHaveTextContent('0')
    expect(refreshServerStatus).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open maya' }))
    })

    expect(screen.getByText('Not loaded in the current chat. Open a chat in this project to use it.')).toBeInTheDocument()
    expect(screen.queryByText('Connected')).not.toBeInTheDocument()
  })

  it('opens the delete confirmation modal from the edit view and deletes with the active cwd', async () => {
    const deleteServer = vi.fn().mockResolvedValue(undefined)
    const server = {
      name: 'global-user',
      scope: 'user',
      transport: 'http',
      enabled: true,
      status: 'connected',
      statusLabel: 'Connected',
      configLocation: '/tmp/config',
      summary: 'https://example.com/mcp',
      canEdit: true,
      canRemove: true,
      canReconnect: true,
      canToggle: true,
      config: { type: 'http', url: 'https://example.com/mcp', headers: {} },
    } as const

    useMcpStore.setState({
      servers: [server],
      deleteServer,
    })

    await renderLoadedMcpSettings()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open global-user' }))
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /uninstall/i }))
    })

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('Delete MCP server')).toBeInTheDocument()
    expect(screen.getByText('Delete MCP server "global-user"? This action cannot be undone.')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    })

    expect(deleteServer).toHaveBeenCalledWith(server, '/workspace/project')
  })

  it('uses a neutral title when configuring an editable MCP server', async () => {
    const server = {
      name: 'filesystem',
      scope: 'user',
      transport: 'stdio',
      enabled: true,
      status: 'connected',
      statusLabel: 'Connected',
      configLocation: '/tmp/config',
      summary: 'npx @modelcontextprotocol/server-filesystem',
      canEdit: true,
      canRemove: true,
      canReconnect: true,
      canToggle: true,
      config: {
        type: 'stdio',
        command: 'npx',
        args: ['@modelcontextprotocol/server-filesystem'],
        env: {},
      },
    } as const

    useMcpStore.setState({ servers: [server] })

    await renderLoadedMcpSettings()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open filesystem' }))
    })

    expect(screen.getByRole('heading', { name: 'Configure filesystem MCP' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Update filesystem MCP' })).not.toBeInTheDocument()
  })

  it('uses the active cwd when toggling a server', async () => {
    const toggleServer = vi.fn()
    const server = {
      name: 'global-user',
      scope: 'user',
      transport: 'http',
      enabled: true,
      status: 'connected',
      statusLabel: 'Connected',
      configLocation: '/tmp/config',
      summary: 'https://example.com/mcp',
      canEdit: true,
      canRemove: true,
      canReconnect: true,
      canToggle: true,
      config: { type: 'http', url: 'https://example.com/mcp', headers: {} },
    } as const

    toggleServer.mockResolvedValue({ server: { ...server, enabled: false }, sessionSync: { applied: true } })
    useMcpStore.setState({
      servers: [server],
      toggleServer,
    })

    await renderLoadedMcpSettings()

    await act(async () => {
      fireEvent.click(screen.getByRole('switch'))
    })

    expect(toggleServer).toHaveBeenCalledWith(server, '/workspace/project', 'session-1')
  })

  it.each([
    [{ applied: false, reason: 'failed', error: 'Control timeout' }, 'warning', 'Control timeout'],
    [{ applied: false, reason: 'not_running' }, 'warning', 'chat is not running'],
    [{ applied: false, reason: 'different_project' }, 'warning', 'different project'],
    [{ applied: false, reason: 'no_session' }, 'warning', 'No chat was selected'],
    [{ applied: false, reason: 'lean_profile' }, 'warning', 'Lean mode, which does not use MCP servers'],
    [undefined, 'warning', 'not confirmed'],
    [{ applied: true }, 'success', 'Disabled MCP server'],
  ] as const)('reports the runtime receipt after a saved toggle: %j', async (sessionSync, type, message) => {
    const server = {
      name: 'echo', scope: 'project', transport: 'stdio', enabled: true,
      status: 'connected', statusLabel: 'Connected', configLocation: '/tmp/config', summary: 'echo',
      canEdit: true, canRemove: true, canReconnect: true, canToggle: true,
      config: { type: 'stdio', command: 'echo', args: [], env: {} },
    } as const
    const addToast = vi.fn()
    useUIStore.setState({ addToast })
    useMcpStore.setState({
      servers: [server],
      toggleServer: vi.fn().mockResolvedValue({
        server: { ...server, enabled: false, status: 'disabled' }, sessionSync,
      }),
    })
    await renderLoadedMcpSettings()
    await act(async () => { fireEvent.click(screen.getByRole('switch')) })
    expect(addToast).toHaveBeenCalledWith({ type, message: expect.stringContaining(message) })
    if (type === 'warning') {
      expect(addToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }))
    }
  })

  it('warns when enabling saved settings could not connect the server', async () => {
    const server = {
      name: 'echo', scope: 'project', transport: 'stdio', enabled: false,
      status: 'disabled', statusLabel: 'Disabled', configLocation: '/tmp/config', summary: 'echo',
      canEdit: true, canRemove: true, canReconnect: true, canToggle: true,
      config: { type: 'stdio', command: 'echo', args: [], env: {} },
    } as const
    const addToast = vi.fn()
    useUIStore.setState({ addToast })
    useMcpStore.setState({
      servers: [server],
      toggleServer: vi.fn().mockResolvedValue({
        server: { ...server, enabled: true, status: 'failed', statusDetail: 'Command is unavailable' },
        sessionSync: { applied: true },
      }),
    })
    await renderLoadedMcpSettings()
    await act(async () => { fireEvent.click(screen.getByRole('switch')) })
    expect(addToast).toHaveBeenCalledWith({ type: 'warning', message: 'Command is unavailable' })
  })

  it('clears the selected MCP server when returning to the list', async () => {
    const selectServer = vi.fn()
    const server = {
      name: 'global-user',
      scope: 'user',
      transport: 'http',
      enabled: true,
      status: 'connected',
      statusLabel: 'Connected',
      configLocation: '/tmp/config',
      summary: 'https://example.com/mcp',
      canEdit: true,
      canRemove: true,
      canReconnect: true,
      canToggle: true,
      config: { type: 'http', url: 'https://example.com/mcp', headers: {} },
    } as const

    useMcpStore.setState({
      servers: [server],
      selectServer,
    })

    await renderLoadedMcpSettings()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open global-user' }))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /back/i }))
    })

    expect(selectServer).toHaveBeenLastCalledWith(null)
  })

  it('requires an explicitly selected project before creating local MCP servers', async () => {
    const createdServer = {
      name: 'context7',
      scope: 'local',
      transport: 'stdio',
      enabled: true,
      status: 'checking' as const,
      statusLabel: 'Checking',
      configLocation: '/workspace/project/.claude.json',
      summary: 'npx @upstash/context7-mcp',
      canEdit: true,
      canRemove: true,
      canReconnect: true,
      canToggle: true,
      projectPath: '/workspace/project',
      config: { type: 'stdio' as const, command: 'npx', args: ['@upstash/context7-mcp'], env: {} },
    }
    const createServer = vi.fn().mockResolvedValue(createdServer)

    useMcpStore.setState({ createServer })

    await renderLoadedMcpSettings()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /add server/i }))
    })

    expect(screen.getByText('Select a project...')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'context7' } })
    fireEvent.change(screen.getByLabelText(/Command to launch/), { target: { value: 'npx' } })
    fireEvent.change(screen.getByPlaceholderText('chrome-devtools-mcp@latest'), {
      target: { value: '@upstash/context7-mcp' },
    })

    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Select a project/i }))
    })

    await act(async () => {
      fireEvent.click(await screen.findByText('org/selected-project'))
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })

    expect(createServer).toHaveBeenCalledWith(
      'context7',
      {
        scope: 'local',
        config: {
          type: 'stdio',
          command: 'npx',
          args: ['@upstash/context7-mcp'],
          env: {},
        },
      },
      '/workspace/selected-project',
    )
  })

  it('moves local MCP servers to the explicitly selected shared project', async () => {
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({
      projects: [{
        projectPath: '/workspace/moved-project',
        realPath: '/workspace/moved-project',
        projectName: 'moved-project',
        repoName: 'org/moved-project',
        branch: 'main',
        isGit: true,
        modifiedAt: '2026-05-25T00:00:00.000Z',
        sessionCount: 1,
      }],
    })
    const updateServer = vi.fn().mockResolvedValue({
      name: 'shared-tools',
      scope: 'project',
      transport: 'stdio',
      enabled: true,
      status: 'checking' as const,
      statusLabel: 'Checking',
      configLocation: '/workspace/moved-project/.mcp.json',
      summary: 'npx shared-tools',
      canEdit: true,
      canRemove: true,
      canReconnect: true,
      canToggle: true,
      projectPath: '/workspace/moved-project',
      config: { type: 'stdio' as const, command: 'npx', args: ['shared-tools'], env: {} },
    })
    const server = {
      name: 'shared-tools',
      scope: 'local',
      transport: 'stdio',
      enabled: true,
      status: 'connected',
      statusLabel: 'Connected',
      configLocation: '/workspace/project/.mcp.json',
      summary: 'npx shared-tools',
      canEdit: true,
      canRemove: true,
      canReconnect: true,
      canToggle: true,
      projectPath: '/workspace/project',
      config: { type: 'stdio' as const, command: 'npx', args: ['shared-tools'], env: {} },
    } as const

    useMcpStore.setState({
      servers: [server],
      updateServer,
    })

    await renderLoadedMcpSettings()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open shared-tools' }))
    })

    fireEvent.click(screen.getByRole('button', { name: /^Project Shared/ }))

    expect(screen.getByText('project')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByTitle('/workspace/project'))
    })

    await act(async () => {
      fireEvent.click(await screen.findByText('org/moved-project'))
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })

    expect(updateServer).toHaveBeenCalledWith(
      server,
      {
        scope: 'project',
        config: {
          type: 'stdio',
          command: 'npx',
          args: ['shared-tools'],
          env: {},
        },
      },
      '/workspace/moved-project',
    )
  })

  describe('MCP editor ownership', () => {
    const alpha = localServer('alpha', 'a')
    const beta = localServer('beta', 'b')
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

    beforeEach(() => {
      useUIStore.setState({ addToast: vi.fn() })
      useMcpStore.setState({
        ...useMcpStore.getInitialState(),
        servers: [alpha, beta],
        fetchServers: vi.fn().mockResolvedValue(undefined),
      })
    })

    afterEach(() => {
      cleanup()
      vi.restoreAllMocks()
      useMcpStore.setState(useMcpStore.getInitialState())
      useUIStore.setState({ addToast: originalAddToast })
    })

    it.each(['beta', 'alpha'])('keeps the save bound to %s in project B after a late reconnect in A', async name => {
      const target = localServer(name, 'b')
      useMcpStore.setState({ servers: [alpha, target] })
      const request = deferred<McpReconnectResult>()
      vi.spyOn(mcpApi, 'reconnect').mockReturnValue(request.promise)
      const put = vi.spyOn(api, 'put').mockResolvedValue({ server: target })
      await renderLoadedMcpSettings()
      fireEvent.click(screen.getAllByRole('button', { name: 'Open alpha' })[0]!)
      click('Reconnect')
      click('Back to servers')
      fireEvent.click(screen.getAllByRole('button', { name: /^Open / })[1]!)
      const url = 'https://edited-b.invalid/mcp'
      fireEvent.change(screen.getByDisplayValue(beta.summary), { target: { value: url } })
      await act(async () => request.resolve({ server: alpha, sessionSync: { applied: true } }))

      expect.soft(useUIStore.getState().addToast).not.toHaveBeenCalled()
      expect(screen.getByDisplayValue(url)).toBeVisible()
      expect(screen.getByDisplayValue('[redacted]')).toBeVisible()
      expect(screen.queryByDisplayValue('fake-b')).not.toBeInTheDocument()
      await act(async () => { click('Save') })
      expect(put).toHaveBeenCalledTimes(1)
      expect(put).toHaveBeenCalledWith(`/api/mcp/${name}`, {
        previousCwd: '/workspace/b', cwd: '/workspace/b', scope: 'local',
        config: { type: 'http', url, headers: { Authorization: 'fake-b' }, oauth: { clientId: 'b' } },
      })
    })

    it.each(['back', 'unmount'])('ignores reconnect completion after leaving via %s', async exit => {
      const request = deferred<McpReconnectResult>()
      vi.spyOn(mcpApi, 'reconnect').mockReturnValue(request.promise)
      const page = await renderLoadedMcpSettings()
      click('Open alpha')
      click('Reconnect')
      if (exit === 'back') click('Back to servers')
      else page.unmount()
      await act(async () => request.resolve({ server: alpha, sessionSync: { applied: true } }))

      expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
      if (exit === 'back') expect(screen.getByRole('button', { name: 'Open alpha' })).toBeVisible()
    })

    it.each(['resolved', 'rejected'])('ignores a %s reconnect after reopening the same server', async outcome => {
      const first = deferred<McpReconnectResult>()
      const second = deferred<McpReconnectResult>()
      const reconnect = vi.spyOn(mcpApi, 'reconnect').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      await renderLoadedMcpSettings()
      click('Open alpha')
      click('Reconnect')
      click('Back to servers')
      if (outcome === 'resolved') {
        click('Open beta')
        click('Back to servers')
      }
      click('Open alpha')
      const url = 'https://new-draft.invalid/mcp'
      fireEvent.change(screen.getByDisplayValue(alpha.summary), { target: { value: url } })
      click('Reconnect')
      await act(async () => {
        if (outcome === 'resolved') first.resolve({ server: { ...alpha, status: 'failed', statusDetail: 'Old failure' } })
        else first.reject(new Error('Old failure'))
      })
      expect(reconnect).toHaveBeenCalledTimes(2)
      expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
      expect(screen.getByText('Reconnecting...')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Reconnect' })).toBeDisabled()
      await act(async () => second.resolve({ server: alpha, sessionSync: { applied: true } }))
      expect(screen.getByDisplayValue(url)).toBeVisible()
      expect(screen.getByText('Connected')).toBeVisible()
      expect(useUIStore.getState().addToast).toHaveBeenCalledTimes(1)
    })

    it('keeps the new editor open when a save finishes after switching servers', async () => {
      const request = deferred<{ server: McpServerRecord }>()
      vi.spyOn(mcpApi, 'update').mockReturnValue(request.promise)
      await renderLoadedMcpSettings()
      click('Open alpha')
      click('Save')
      click('Back to servers')
      click('Open beta')
      await act(async () => request.resolve({ server: alpha }))
      expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
      expect(screen.getByDisplayValue(beta.summary)).toBeVisible()
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    })

    it('keeps a new reconnect busy and silent when a previous list toggle finishes', async () => {
      const toggle = deferred<McpToggleResult>()
      const reconnect = deferred<McpReconnectResult>()
      vi.spyOn(mcpApi, 'toggle').mockReturnValue(toggle.promise)
      vi.spyOn(mcpApi, 'reconnect').mockReturnValue(reconnect.promise)
      await renderLoadedMcpSettings()
      fireEvent.click(screen.getByRole('switch', { name: 'alpha' }))
      click('Open beta')
      click('Reconnect')
      await act(async () => toggle.resolve({ server: { ...alpha, enabled: false, status: 'disabled' }, sessionSync: { applied: true } }))
      expect(screen.getByRole('button', { name: 'Reconnect' })).toBeDisabled()
      expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
      await act(async () => reconnect.resolve({ server: beta, sessionSync: { applied: true } }))
      expect(useUIStore.getState().addToast).toHaveBeenCalledTimes(1)
    })

    it('preserves an external selection while an accepted deletion completes', async () => {
      const removal = deferred<{ ok: true }>()
      vi.spyOn(mcpApi, 'remove').mockReturnValue(removal.promise)
      await renderLoadedMcpSettings()
      click('Open alpha')
      click('Uninstall')
      click('Delete')
      act(() => useMcpStore.getState().selectServer(beta))
      await act(async () => removal.resolve({ ok: true }))
      expect(useMcpStore.getState().servers).toEqual([beta])
      expect(useMcpStore.getState().selectedServer).toEqual(beta)
      expect(screen.getByDisplayValue(beta.summary)).toBeVisible()
      expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
    })

    it('keeps the current connection when settings remount during a reconnect', async () => {
      const request = deferred<McpReconnectResult>()
      vi.spyOn(mcpApi, 'reconnect').mockReturnValue(request.promise)
      useMcpStore.getState().selectServer(alpha)
      const page = await renderLoadedMcpSettings()
      click('Reconnect')
      page.unmount()
      await renderLoadedMcpSettings()
      await act(async () => request.resolve({ server: { ...alpha, status: 'failed', statusDetail: 'Old failure' } }))
      expect(screen.queryByText('Old failure')).not.toBeInTheDocument()
      expect(screen.getByDisplayValue(alpha.summary)).toBeVisible()
      expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
    })

    it('shows the explicit reconnect result when an earlier passive check finishes first', async () => {
      const probe = deferred<McpReconnectResult>()
      const request = deferred<McpReconnectResult>()
      vi.spyOn(mcpApi, 'status').mockReturnValue(probe.promise)
      vi.spyOn(mcpApi, 'reconnect').mockReturnValue(request.promise)
      useMcpStore.setState({ servers: [{ ...alpha, status: 'checking', statusLabel: 'Checking' }] })
      await renderLoadedMcpSettings()
      click('Open alpha')
      click('Reconnect')
      await act(async () => probe.resolve({ server: { ...alpha, status: 'failed', statusDetail: 'Old failure' } }))
      expect(screen.getByText('Reconnecting...')).toBeVisible()
      await act(async () => request.resolve({ server: alpha, sessionSync: { applied: true } }))
      expect(screen.queryByText('Old failure')).not.toBeInTheDocument()
      expect(screen.getByText('Connected')).toBeVisible()
      expect(useUIStore.getState().addToast).toHaveBeenCalledWith({ type: 'success', message: expect.stringContaining('alpha') })
    })

    it('restores the status and retains the command when reconnect is rejected', async () => {
      const server = {
        ...alpha, transport: 'stdio', config: { type: 'stdio', command: 'original', args: [], env: {} },
      }
      useMcpStore.setState({ servers: [server] })
      const request = deferred<McpReconnectResult>()
      vi.spyOn(mcpApi, 'reconnect').mockReturnValue(request.promise)
      await renderLoadedMcpSettings()
      click('Open alpha')
      click('Reconnect')
      fireEvent.change(screen.getByDisplayValue('original'), { target: { value: 'edited' } })
      await act(async () => request.reject(new Error('Offline')))
      expect(screen.getByText('Connected')).toBeVisible()
      expect(screen.getByDisplayValue('edited')).toBeVisible()
      expect(useUIStore.getState().addToast).toHaveBeenCalledWith({ type: 'error', message: 'Offline' })
    })

    it.each(['reconnect', 'status'] as const)('retains unsaved edits when %s updates the connection', async action => {
      const request = deferred<McpReconnectResult>()
      vi.spyOn(mcpApi, action).mockReturnValue(request.promise)
      const server = { ...alpha, status: 'checking' as const, statusLabel: 'Checking' }
      if (action === 'status') useMcpStore.setState({ servers: [server] })
      await renderLoadedMcpSettings()
      click('Open alpha')
      if (action === 'reconnect') click('Reconnect')
      const url = 'https://edited-a.invalid/mcp'
      fireEvent.change(screen.getByDisplayValue(alpha.summary), { target: { value: url } })
      await act(async () => request.resolve({
        server: { ...alpha, status: 'failed', statusLabel: 'Unavailable', statusDetail: 'Probe failed' },
      }))

      expect(screen.getByText('Probe failed')).toBeVisible()
      expect(screen.getByDisplayValue(url)).toBeVisible()
      expect(screen.getByRole('button', { name: 'Reconnect' })).toBeEnabled()
      if (action === 'status') expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
      else expect(useUIStore.getState().addToast).toHaveBeenCalledWith({ type: 'warning', message: 'Probe failed' })
    })
  })

  it('shows reconnecting status immediately in the detail view', async () => {
    let resolveReconnect: ((value: McpReconnectResult) => void) | null = null
    const server = {
      name: 'plugin:telegram:telegram',
      scope: 'dynamic',
      transport: 'stdio',
      enabled: true,
      status: 'failed' as 'connected' | 'needs-auth' | 'failed' | 'disabled' | 'checking',
      statusLabel: 'Unavailable',
      statusDetail: 'Timed out' as string | undefined,
      configLocation: '/tmp/config',
      summary: 'bun run start',
      canEdit: false,
      canRemove: false,
      canReconnect: true,
      canToggle: true,
      config: { type: 'stdio' as const, command: 'bun', args: ['run', 'start'], env: {} },
    }
    const reconnectServer = vi.fn().mockImplementation(() => new Promise<McpReconnectResult>((resolve) => {
      resolveReconnect = resolve
    }))

    useMcpStore.setState({
      servers: [server],
      reconnectServer,
    })

    await renderLoadedMcpSettings()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open plugin:telegram:telegram' }))
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /reconnect/i }))
    })

    expect(screen.getAllByText('Reconnecting...').length).toBeGreaterThan(0)
    expect(reconnectServer).toHaveBeenCalledWith(server, '/workspace/project', 'session-1')

    await act(async () => {
      resolveReconnect?.({
        server: { ...server, status: 'connected', statusLabel: 'Connected', statusDetail: undefined },
        sessionSync: { applied: true },
      })
    })
  })
  it.each([
    [{ applied: true }, 'success', 'Reconnected MCP server "late-server"'],
    [{ applied: false, reason: 'failed', error: 'CLI reconnect failed' }, 'warning', 'Chat synchronization failed: CLI reconnect failed'],
    [{ applied: false, reason: 'different_project' }, 'warning', 'The current chat uses a different project'],
    [{ applied: false, reason: 'not_running' }, 'warning', 'The current chat is not running'],
    [{ applied: false, reason: 'no_session' }, 'warning', 'No chat was selected'],
    [{ applied: false, reason: 'lean_profile' }, 'warning', 'The current chat uses Lean mode'],
    [undefined, 'warning', 'The current chat update was not confirmed'],
  ] as Array<[McpSessionSync | undefined, string, string]>)('reports reconnect receipt %j without mistaking the settings probe for chat success', async (sessionSync, type, message) => {
    const addToast = vi.fn()
    useUIStore.setState({ addToast })
    const server = {
      name: 'late-server', scope: 'local', transport: 'http', enabled: true,
      status: 'connected' as const, statusLabel: 'Connected', configLocation: '/tmp/config',
      summary: 'http://127.0.0.1/mcp', canEdit: true, canRemove: true, canReconnect: true, canToggle: true,
      projectPath: '/workspace/project', config: { type: 'http' as const, url: 'http://127.0.0.1/mcp', headers: {} },
    }
    const reconnectServer = vi.fn().mockResolvedValue({ server, sessionSync })
    useMcpStore.setState({ servers: [server], reconnectServer })
    await renderLoadedMcpSettings()
    fireEvent.click(screen.getByRole('button', { name: 'Open late-server' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /reconnect/i })) })
    expect(reconnectServer).toHaveBeenCalledWith(server, '/workspace/project', 'session-1')
    expect(addToast).toHaveBeenCalledWith({ type, message: expect.stringContaining(message) })
    expect(screen.queryByText('Reconnecting...')).not.toBeInTheDocument()
  })

})
