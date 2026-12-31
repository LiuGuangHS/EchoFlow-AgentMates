import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useMcpStore } from '@/stores/mcpStore'
import { usePluginStore } from '@/stores/pluginStore'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useSessionStore } from '@/stores/sessionStore'
import { draftRuntimeKey, useSessionRuntimeStore } from '@/stores/sessionRuntimeStore'
import { MARKET_TAB_ID, useTabStore } from '@/stores/tabStore'
import { mcpApi } from '@/api/mcp'
import '@testing-library/jest-dom'
import { it, expect, vi } from 'vitest'
import { ExtensionMarket, InstalledReferences } from './ExtensionMarket'
import * as phone from '@/lib/phoneWorkspace'
import { api } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { composerReferencesApi } from '@/api/composerReferences'
import { useUIStore } from '@/stores/uiStore'
vi.mock('@/i18n', () => ({ useTranslation: () => (key: string) => key }))
vi.mock('@/pages/Connectors', () => ({
  Connectors: (props: React.ComponentProps<typeof import('./Connectors').Connectors> = {}) => (
    <div data-testid={`catalog-${props.mode || 'plugins'}`} data-management={props.management}
      data-embedded={props.embedded} data-query={props.externalQuery} data-filter={props.installedFilter}
      data-focus={props.focusConnectorId} data-readonly={props.readOnly} />
  ),
}))
vi.mock('@/pages/InstalledSkills', () => ({ InstalledSkills: () => <div data-testid="installed-skills" /> }))
vi.mock('@/components/plugins/MarketplaceBrowser', () => ({ MarketplaceBrowser: () => <div data-testid="legacy-marketplace" /> }))
vi.mock('@/pages/Market', () => ({ Market: ({ featured }: { featured: React.ReactNode }) => <div data-testid="existing-skill-market">{featured}</div> }))
vi.mock('@/components/expertMarket/ExpertMarket', () => ({ ExpertMarket: () => <div data-testid="expert-market" /> }))

function connectedPhone() {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.connected = true
  return workspace
}

it('uses the original installed plugin and skill browsers for the local phone project', () => {
  const workspace = connectedPhone()
  workspace.projectRoot = '/phone/project'
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const plugins = usePluginStore.getState()
  const fetchPlugins = vi.fn().mockResolvedValue(undefined)
  usePluginStore.setState({ fetchPlugins, pluginsContext: workspace.projectRoot })
  const list = vi.spyOn(composerReferencesApi, 'list').mockResolvedValue({ skills: [], plugins: [] })
  const view = render(<ExtensionMarket />)
  try {
    expect(fetchPlugins).toHaveBeenCalledWith('/phone/project')
    expect(screen.getByText('settings.plugins.empty')).toBeVisible()
    expect(screen.queryByTestId('catalog-plugins')).toBeNull()
    expect(screen.queryByRole('radio', { name: 'mainStationExt.tabConnectors' })).toBeNull()
    expect(screen.queryByRole('radio', { name: 'expertMarket.tabLabel' })).toBeNull()
    expect(screen.queryByRole('radio', { name: 'mainStationExt.tabScenes' })).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'extensions.mySkills' }))
    expect(screen.getByTestId('installed-skills')).toBeVisible()
    act(() => useUIStore.getState().setPendingMarketTarget({ section: 'plugins' }))
    expect(screen.getByRole('radio', { name: 'extensions.myPlugins' })).toHaveAttribute('aria-checked', 'true')
    expect(list).not.toHaveBeenCalled()
  } finally {
    view.unmount()
    usePluginStore.setState(plugins, true)
    list.mockRestore()
    current.mockRestore()
  }
})

it('uses installed references and their desktop details on the paired phone without requesting the installation catalog', async () => {
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(connectedPhone())
  const previous = useUIStore.getState().newSessionDraft
  useUIStore.setState({ newSessionDraft: { workDir: '/phone/project', revision: 1, hasContent: false } })
  const list = vi.spyOn(composerReferencesApi, 'list').mockResolvedValue({
    plugins: [{ kind: 'plugin', id: 'docs', name: 'docs', displayName: 'Docs', source: 'plugin', modelText: 'Docs', description: 'Explain APIs' }],
    skills: [{ kind: 'skill', id: 'notes', name: 'notes', displayName: 'Notes', source: 'user', modelText: 'Notes', description: 'Review notes' }],
  })
  const view = render(<ExtensionMarket />)
  try {
    expect(screen.queryByTestId('catalog-plugins')).toBeNull()
    expect(screen.getByRole('radio', { name: 'mainStationExt.tabConnectors' })).toBeVisible()
    expect(screen.queryByRole('radio', { name: 'expertMarket.tabLabel' })).toBeNull()
    expect(screen.queryByRole('radio', { name: 'mainStationExt.tabScenes' })).toBeNull()
    expect(await screen.findByText('Docs')).toBeVisible()
    expect(list).toHaveBeenCalledWith('/phone/project')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Notes' } })
    expect(screen.queryByText('Docs')).toBeNull()
    fireEvent.click(screen.getByText('Notes'))
    expect(screen.getByRole('dialog', { name: 'Notes' })).toHaveTextContent('Review notes')
    expect(screen.queryByRole('alert')).toBeNull()
  } finally {
    view.unmount()
    useUIStore.setState({ newSessionDraft: previous })
    list.mockRestore()
    current.mockRestore()
  }
})

it('does not switch to desktop installation flows while the native workspace is missing', () => {
  const mode = vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
  const read = vi.spyOn(api, 'get').mockResolvedValue({ skills: [], plugins: [] })
  const view = render(<ExtensionMarket />)
  try {
    expect(screen.queryByTestId('catalog-plugins')).toBeNull()
    expect(screen.queryByTestId('existing-skill-market')).toBeNull()
    expect(read).not.toHaveBeenCalled()
  } finally {
    view.unmount()
    read.mockRestore()
    mode.mockRestore()
  }
})

it('shows skills and a settled empty plugin list when an older LAN computer omits plugins', async () => {
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(connectedPhone())
  const read = vi.spyOn(api, 'get').mockResolvedValue({
    skills: [{ kind: 'skill', id: 'notes', name: 'notes', displayName: 'Notes', source: 'user', description: 'Read notes' }],
  })
  const view = render(<ExtensionMarket />)
  try {
    expect(await screen.findByText('Notes')).toBeVisible()
    view.rerender(<InstalledReferences kind="plugin" />)
    expect(await screen.findByText('chat.referencesEmpty')).toBeVisible()
    expect(screen.getByRole('listbox')).toHaveAttribute('aria-busy', 'false')
    expect(read.mock.calls.map(([path]) => path)).toEqual(['/api/skills/mentions', '/api/skills/mentions'])
  } finally {
    view.unmount()
    read.mockRestore()
    current.mockRestore()
  }
})

it('only displays visible references from the current connection when the project does not change', async () => {
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(connectedPhone())
  const draft = useUIStore.getState().newSessionDraft
  useUIStore.setState({ newSessionDraft: { workDir: '/repo', revision: 1, hasContent: false } })
  const hidden = 'office-canvas-design@haha-connectors'
  let finish!: (value: unknown) => void
  const read = vi.spyOn(api, 'get')
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValue({
      skills: [
        { kind: 'skill', name: 'Design', id: 'design', source: 'project' },
        { kind: 'skill', name: 'Hidden skill', id: 'hidden', source: hidden },
      ],
      plugins: [{ kind: 'plugin', name: 'Hidden plugin', id: hidden }],
    })
  const view = render(<InstalledReferences />)
  try {
    await act(async () => endConnection())
    expect(await screen.findByText('Design')).toBeVisible()
    await act(async () => finish({ skills: [{ kind: 'skill', name: 'Old host', id: 'old' }], plugins: [] }))
    expect(screen.getByText('Design')).toBeVisible()
    expect(screen.queryByText(/Old host|Hidden/)).toBeNull()
    expect(read.mock.calls.map(([path]) => path)).toEqual([
      '/api/skills/mentions?cwd=%2Frepo', '/api/skills/mentions?cwd=%2Frepo',
    ])
  } finally {
    view.unmount()
    useUIStore.setState({ newSessionDraft: draft })
    read.mockRestore()
    current.mockRestore()
  }
})

const chat = {
  id: 'chat', title: 'Chat', createdAt: '', modifiedAt: '', messageCount: 1,
  projectPath: '/repo', workDir: '/repo/old', workDirExists: false, workspaceState: 'worktree_removed', projectRoot: '/repo',
} as const

it('suppresses paired discovery for a subagent or a native session', async () => {
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(connectedPhone())
  const sessions = useSessionStore.getState()
  const tabs = useTabStore.getState()
  const conversations = useChatStore.getState()
  const read = vi.spyOn(api, 'get').mockResolvedValue({ skills: [], plugins: [] })
  useSessionStore.setState({ activeSessionId: chat.id, sessions: [chat] })
  useTabStore.setState({ tabs: [{ sessionId: chat.id, title: 'Inspect', type: 'subagent', status: 'idle' }] })
  const view = render(<ExtensionMarket />)
  try {
    expect(screen.getByText('settings.runtime.antigravity.unsupported')).toBeVisible()
    await act(async () => {
      useChatStore.setState({ sessions: { [chat.id]: { ...createDefaultSessionState(), nativeAgent: { state: 'active' } } } })
      useTabStore.setState({ tabs: [] })
    })
    expect(screen.getByText('settings.runtime.antigravity.unsupported')).toBeVisible()
    expect(read).not.toHaveBeenCalled()
  } finally {
    view.unmount()
    read.mockRestore()
    current.mockRestore()
    useSessionStore.setState(sessions, true)
    useTabStore.setState(tabs, true)
    useChatStore.setState(conversations, true)
  }
})

it('uses the current project, session provider and Lean profile, discarding late results for the same directory', async () => {
  const workspace = connectedPhone()
  workspace.remote = true
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const sessions = useSessionStore.getState()
  const runtime = useSessionRuntimeStore.getState()
  const previous = useUIStore.getState().newSessionDraft
  const draft = { origin: '/origin', workDir: '/draft', revision: 1, hasContent: false }
  useUIStore.setState({ newSessionDraft: draft })
  useSessionStore.setState({ activeSessionId: chat.id, sessions: [chat] })
  const selections = {
    [chat.id]: { providerId: 'api-a', modelId: 'main' },
    [draftRuntimeKey(draft.origin)]: { providerId: null, modelId: 'main' },
    [draftRuntimeKey(draft.workDir)]: { providerId: 'other-draft', modelId: 'main' },
  }
  useSessionRuntimeStore.setState({ selections })
  const skill = { kind: 'skill', id: 'check', name: 'check', displayName: 'Review', source: 'project', description: 'Review code' }
  const plugin = { kind: 'plugin', id: 'tools', name: 'tools', displayName: 'Tools', source: 'tools' }
  let finish!: (value: unknown) => void
  const read = vi.spyOn(api, 'get')
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValue({ skills: [skill], plugins: [plugin] })
  const view = render(<ExtensionMarket />)
  try {
    expect(read.mock.calls[0]?.[0]).toBe('/api/skills/mentions?cwd=%2Frepo&providerId=api-a')
    await act(async () => useSessionRuntimeStore.setState({ selections: {
      ...selections, [chat.id]: { providerId: 'api-b', modelId: 'main' },
    } }))
    expect(read.mock.calls[1]?.[0]).toBe('/api/skills/mentions?cwd=%2Frepo&providerId=api-b')
    fireEvent.click(screen.getByText('Tools'))
    expect(screen.getByRole('dialog')).toBeVisible()
    await act(async () => useSessionStore.setState({ sessions: [{ ...chat, agentProfile: 'lean' }] }))
    await act(async () => finish({ skills: [], plugins: [plugin] }))
    expect(read.mock.calls[2]?.[0]).toBe('/api/skills/mentions?cwd=%2Frepo&providerId=api-b&agentProfile=lean')
    expect(screen.getByText('Review')).toBeVisible()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText('Tools')).toBeNull()
    await act(async () => useSessionStore.setState({ activeSessionId: null }))
    expect(read.mock.calls[3]?.[0]).toBe('/api/skills/mentions?cwd=%2Fdraft&providerId=claude-official')
    expect(screen.getByText('Tools')).toBeVisible()
  } finally {
    view.unmount()
    read.mockRestore()
    current.mockRestore()
    useSessionStore.setState(sessions, true)
    useSessionRuntimeStore.setState(runtime, true)
    useUIStore.setState({ newSessionDraft: previous })
  }
})

it('uses an empty chat’s launch folder and only requests Antigravity skills when the bound engine supports them', async () => {
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(connectedPhone())
  const sessions = useSessionStore.getState()
  const conversations = useChatStore.getState()
  const session = { ...chat, workDir: '/repo', workDirExists: true, workspaceState: 'available' as const, messageCount: 0 }
  useSessionStore.setState({ activeSessionId: session.id, sessions: [session] })
  const state = createDefaultSessionState()
  state.repositoryLaunchDraft = { workDir: '/launch', branch: null, useWorktree: false }
  useChatStore.setState({ sessions: { [session.id]: state } })
  const read = vi.spyOn(api, 'get').mockResolvedValue({
    skills: [{ kind: 'skill', id: 'review', name: 'review', displayName: 'Review', source: 'user' }],
    plugins: [{ kind: 'plugin', id: 'tools', name: 'tools', displayName: 'Tools' }],
  })
  const view = render(<ExtensionMarket />)
  try {
    expect(await screen.findByText('Tools')).toBeVisible()
    expect(read.mock.calls[0]?.[0]).toBe('/api/skills/mentions?cwd=%2Flaunch')
    await act(async () => useChatStore.setState({ sessions: {
      [session.id]: { ...state, antigravity: { state: 'active', localSkills: false } },
    } }))
    expect(screen.queryByText('Tools')).toBeNull()
    expect(screen.queryByText('Review')).toBeNull()
    expect(read).toHaveBeenCalledTimes(1)
    await act(async () => useChatStore.setState({ sessions: {
      [session.id]: { ...state, antigravity: { state: 'active', localSkills: true } },
    } }))
    expect(screen.getByText('Review')).toBeVisible()
    expect(screen.queryByText('Tools')).toBeNull()
    expect(read.mock.calls[1]?.[0]).toBe('/api/skills/mentions?cwd=%2Frepo&engine=antigravity')
  } finally {
    view.unmount()
    read.mockRestore()
    current.mockRestore()
    useChatStore.setState(conversations, true)
    useSessionStore.setState(sessions, true)
  }
})

it.each(['lan', 'remote'])('shows only the %s plugin’s returned capabilities and opens the read-only connector directory', async transport => {
  const workspace = connectedPhone()
  workspace.remote = transport === 'remote'
  if (workspace.remote) workspace.projectRoot = '/stale/phone/project'
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const tabs = useTabStore.getState()
  const previous = useUIStore.getState().pendingMarketTarget
  useTabStore.setState({ saveTabs: vi.fn() })
  const read = vi.spyOn(api, 'get').mockResolvedValue({
    skills: [{ kind: 'skill', id: 'docs', name: 'docs', displayName: 'Other skill', source: 'user' }],
    plugins: [{
      kind: 'plugin', id: 'docs', name: 'docs', displayName: 'Docs', description: 'Explain APIs',
      skillNames: ['docs:lookup', ' docs:lookup ', null, ''], mcpServerNames: ['plugin:docs:search'],
      path: '/private/plugin', modelText: 'private invocation',
    }],
  })
  const view = render(transport === 'lan' ? <InstalledReferences kind="plugin" /> : <ExtensionMarket />)
  try {
    fireEvent.click(await screen.findByText('Docs'))
    const detail = within(screen.getByRole('dialog', { name: 'Docs' }))
    expect(detail.getByText('Explain APIs')).toBeVisible()
    expect(detail.getByRole('list', { name: 'settings.plugins.capabilityLabel.skills' })).toHaveTextContent('docs:lookup')
    expect(detail.getAllByText('docs:lookup')).toHaveLength(1)
    expect(detail.getByRole('list', { name: 'settings.plugins.capabilityLabel.mcpServers' })).toHaveTextContent('plugin:docs:search')
    expect(detail.queryByText(/private/)).toBeNull()
    fireEvent.click(detail.getByRole('button', { name: 'chat.capabilities.connectorsBrowse' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(useTabStore.getState().activeTabId).toBe(MARKET_TAB_ID)
    if (transport === 'lan') view.rerender(<ExtensionMarket />)
    expect(await screen.findByTestId('catalog-plugins')).toHaveAttribute('data-readonly', 'true')
    expect(useUIStore.getState().pendingMarketTarget).toBeNull()
    expect(read.mock.calls.every(([path]) => path === '/api/skills/mentions')).toBe(true)
  } finally {
    view.unmount()
    read.mockRestore()
    current.mockRestore()
    useTabStore.setState(tabs, true)
    useUIStore.setState({ pendingMarketTarget: previous })
  }
})

it('retries failed plugin discovery in place and keeps the connector directory reachable on older hosts', async () => {
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(connectedPhone())
  const read = vi.spyOn(api, 'get').mockRejectedValueOnce(new Error('/private/host'))
    .mockResolvedValue({ skills: [], plugins: [{ kind: 'plugin', id: 'p', name: 'Docs', description: 'Older plugin' }] })
  const view = render(<InstalledReferences kind="plugin" />)
  try {
    expect(await screen.findByRole('alert')).toHaveTextContent('chat.referencesLoadFailed')
    expect(screen.queryByText(/private/)).toBeNull()
    expect(screen.getByRole('button', { name: 'chat.capabilities.connectorsBrowse' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    fireEvent.click(await screen.findByText('Docs'))
    const detail = within(screen.getByRole('dialog', { name: 'Docs' }))
    expect(detail.getByText('Older plugin')).toBeVisible()
    expect(detail.queryByRole('list')).toBeNull()
    expect(read.mock.calls.map(([path]) => path)).toEqual(['/api/skills/mentions', '/api/skills/mentions'])
  } finally {
    view.unmount()
    read.mockRestore()
    current.mockRestore()
  }
})

it('opens the paired read-only catalog from the composer and keeps the installed search across sections', async () => {
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(connectedPhone())
  const list = vi.spyOn(composerReferencesApi, 'list').mockResolvedValue({ plugins: [], skills: [] })
  try {
    await act(async () => { render(<ExtensionMarket />) })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'notes' } })
    act(() => useUIStore.getState().setPendingMarketTarget({ section: 'connectors', connectorId: 'github' }))
    expect(useUIStore.getState().pendingMarketTarget).toBeNull()
    const catalog = screen.getByTestId('catalog-plugins')
    expect(catalog).toHaveAttribute('data-readonly', 'true')
    expect(catalog).toHaveAttribute('data-focus', 'github')
    expect(screen.getByRole('radio', { name: 'mainStationExt.tabConnectors' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('radio', { name: 'market.installedFilter.installed' }))
    expect(screen.getByRole('searchbox')).toHaveValue('notes')
    expect(screen.queryByTestId('catalog-plugins')).toBeNull()
    expect(list).toHaveBeenCalledTimes(1)
  } finally {
    list.mockRestore()
    current.mockRestore()
    useUIStore.setState({ pendingMarketTarget: null })
  }
})

it.each([true, false])('discards a paired connector shortcut queued just before the connection ends (mounted: %s)', async mounted => {
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(connectedPhone())
  const list = vi.spyOn(composerReferencesApi, 'list').mockResolvedValue({ skills: [], plugins: [] })
  const view = render(mounted ? <ExtensionMarket /> : null)
  try {
    if (mounted) await screen.findByText('chat.referencesEmpty')
    await act(async () => {
      useUIStore.getState().setPendingMarketTarget({ section: 'connectors', connectorId: 'docs' })
      endConnection()
    })
    if (!mounted) await act(async () => view.rerender(<ExtensionMarket />))
    expect(screen.queryByTestId('catalog-plugins')).toBeNull()
    expect(useUIStore.getState().pendingMarketTarget).toBeNull()
    act(() => useUIStore.getState().setPendingMarketTarget({ section: 'connectors', connectorId: 'current' }))
    expect(screen.getByTestId('catalog-plugins')).toHaveAttribute('data-focus', 'current')
    expect(screen.getByTestId('catalog-plugins')).toHaveAttribute('data-readonly', 'true')
  } finally {
    view.unmount()
    list.mockRestore()
    current.mockRestore()
    useUIStore.setState({ pendingMarketTarget: null })
  }
})

it('filters the same installed directory in settings and refreshes when the project changes', async () => {
  const list = vi.spyOn(composerReferencesApi, 'list').mockResolvedValue({
    plugins: [{ kind: 'plugin', id: 'docs', name: 'docs', displayName: 'Docs', source: 'plugin', modelText: 'Docs', description: 'Explain APIs' }],
    skills: [{ kind: 'skill', id: 'notes', name: 'notes', displayName: 'Notes', source: 'user', modelText: 'Notes', description: 'Review notes' }],
  })
  const previous = useUIStore.getState().newSessionDraft
  try {
    useUIStore.setState({ newSessionDraft: { workDir: '/A', revision: 1, hasContent: false } })
    const page = render(<InstalledReferences kind="skill" />)
    expect(await screen.findByText('Notes')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'settings.tab.skills' })).toBeVisible()
    expect(list).toHaveBeenCalledWith('/A')
    expect(screen.queryByText('Docs')).toBeNull()
    page.rerender(<InstalledReferences kind="plugin" />)
    expect(screen.getByRole('heading', { name: 'settings.tab.plugins' })).toBeVisible()
    expect(await screen.findByText('Docs')).toBeVisible()
    expect(screen.queryByText('Notes')).toBeNull()
    await act(async () => useUIStore.setState({ newSessionDraft: { workDir: '/B', revision: 2, hasContent: false } }))
    expect(list).toHaveBeenLastCalledWith('/B')
  } finally {
    list.mockRestore()
    act(() => useUIStore.setState({ newSessionDraft: previous }))
  }
})

it('defaults to plugins and shows only the skill market on the skills tab', () => {
  render(<ExtensionMarket />)
  expect(screen.getByRole('heading', { name: 'sidebar.extensions' })).toBeInTheDocument()
  expect(screen.getByTestId('catalog-plugins')).toBeInTheDocument()
  expect(screen.queryByTestId('existing-skill-market')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('radio', { name: 'extensions.skills' }))
  expect(screen.getByTestId('existing-skill-market')).toBeInTheDocument()
  // Curated skill packages are withdrawn from the market for now: the skills
  // tab must not mount the connector catalog again.
  expect(screen.queryByTestId('catalog-skills')).not.toBeInTheDocument()
  expect(screen.queryByTestId('catalog-plugins')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('radio', { name: 'extensions.plugins' }))
  expect(screen.getByTestId('catalog-plugins')).toBeInTheDocument()
})

it('保留连接器目录并让已注册市场浏览入口可达', () => {
  render(<ExtensionMarket />)
  expect(screen.getByTestId('catalog-plugins')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.marketplacesTitle' }))
  expect(screen.getByTestId('legacy-marketplace')).toBeInTheDocument()
  expect(screen.queryByTestId('catalog-plugins')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'extensions.plugins' }))
  expect(screen.getByTestId('catalog-plugins')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.marketplacesTitle' }))
  act(() => useUIStore.getState().setPendingMarketTarget({ section: 'plugins', connectorId: 'github' }))
  expect(screen.queryByTestId('legacy-marketplace')).not.toBeInTheDocument()
  expect(screen.getByTestId('catalog-plugins')).toHaveAttribute('data-focus', 'github')
})

it('opens installed management from the current section without adding another navigation row', () => {
  render(<ExtensionMarket />)
  fireEvent.click(screen.getByRole('button', { name: 'extensions.myPlugins' }))
  expect(screen.getByRole('heading', { name: 'extensions.myPlugins' })).toBeInTheDocument()
  expect(screen.getByTestId('catalog-plugins')).toHaveAttribute('data-management', 'true')
  expect(screen.getAllByRole('radiogroup')).toHaveLength(1)
  fireEvent.click(screen.getByRole('radio', { name: 'extensions.skills' }))
  expect(screen.getByTestId('installed-skills')).toBeInTheDocument()
  expect(screen.queryByTestId('existing-skill-market')).not.toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'extensions.mySkills' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'extensions.browse' }))
  expect(screen.getByTestId('existing-skill-market')).toBeInTheDocument()
  expect(screen.queryByTestId('installed-skills')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'extensions.mySkills' }))
  expect(screen.getByTestId('installed-skills')).toBeInTheDocument()
})

it('manages installed plugins and reads back an imported MCP server from the market', async () => {
  const previous = useMcpStore.getState()
  const plugins = usePluginStore.getState()
  const fetchPlugins = vi.fn()
  usePluginStore.setState({ fetchPlugins })
  const config = { type: 'http' as const, url: 'https://fixture.invalid/mcp', headers: {} }
  const send = vi.spyOn(mcpApi, 'importServers')
    .mockResolvedValueOnce({ items: [{ name: 'orders', status: 'add' }] })
    .mockResolvedValueOnce({ items: [{ name: 'orders', status: 'added' }] })
  const reload = vi.fn(async () => {
    if (send.mock.calls.length === 2) useMcpStore.setState({ servers: [{
      name: 'orders', scope: 'user', transport: 'http', enabled: true, status: 'connected',
      statusLabel: 'Connected', summary: 'Orders', configLocation: 'fixture', config,
      canEdit: true, canRemove: true, canReconnect: true, canToggle: true,
    }] })
  })
  useMcpStore.setState({ fetchServersForKnownProjects: reload })
  const view = render(<ExtensionMarket />)
  try {
    fireEvent.click(screen.getByRole('button', { name: 'extensions.myPlugins' }))
    const type = screen.getByRole('combobox', { name: 'extensions.manageType' })
    fireEvent.change(type, { target: { value: 'plugins' } })
    expect(fetchPlugins).toHaveBeenCalled()
    expect(screen.getByText('settings.plugins.empty')).toBeVisible()
    fireEvent.change(type, { target: { value: 'mcp' } })
    fireEvent.click(await screen.findByRole('button', { name: 'configImport.import' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.change(dialog.getByLabelText('settings.mcp.form.scope'), { target: { value: 'user' } })
    const file = new File([JSON.stringify({ mcpServers: { orders: config } })], 'mcp.json')
    fireEvent.change(dialog.getByLabelText('mcp.json'), { target: { files: [file] } })
    expect(await dialog.findByRole('checkbox', { name: 'orders' })).toBeChecked()
    fireEvent.click(dialog.getByRole('button', { name: 'configImport.import' }))
    fireEvent.click(await dialog.findByRole('button', { name: 'common.close' }))
    expect(send).toHaveBeenLastCalledWith('apply', 'user', { orders: config }, undefined)
    expect(await screen.findByRole('switch', { name: 'orders' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'extensions.browse' }))
    expect(screen.getByTestId('catalog-plugins')).toBeVisible()
  } finally {
    view.unmount()
    send.mockRestore()
    useMcpStore.setState(previous)
    usePluginStore.setState(plugins)
  }
})

it('opens at the section and connector the composer menu asked for, once', () => {
  useUIStore.setState({ pendingMarketTarget: null })
  render(<ExtensionMarket />)
  fireEvent.click(screen.getByRole('radio', { name: 'extensions.skills' }))
  fireEvent.click(screen.getByRole('button', { name: 'extensions.mySkills' }))
  expect(screen.getByTestId('installed-skills')).toBeInTheDocument()

  // Already open in a tab: the request still lands, in the catalog view.
  act(() => useUIStore.getState().setPendingMarketTarget({ section: 'plugins', connectorId: 'github' }))
  expect(screen.getByTestId('catalog-plugins')).toHaveAttribute('data-focus', 'github')
  expect(screen.getByTestId('catalog-plugins')).not.toHaveAttribute('data-management', 'true')
  expect(useUIStore.getState().pendingMarketTarget).toBeNull()

  act(() => useUIStore.getState().setPendingMarketTarget({ section: 'skills' }))
  expect(screen.getByTestId('existing-skill-market')).toBeInTheDocument()
})

it('switches to the experts market tab without the installed management button', () => {
  render(<ExtensionMarket />)
  expect(screen.getByTestId('catalog-plugins')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('radio', { name: 'expertMarket.tabLabel' }))
  expect(screen.getByTestId('expert-market')).toBeInTheDocument()
  expect(screen.queryByTestId('catalog-plugins')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'expertMarket.tabLabel' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('radio', { name: 'extensions.skills' }))
  expect(screen.getByTestId('existing-skill-market')).toBeInTheDocument()
})
