import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useMcpStore } from '@/stores/mcpStore'
import { usePluginStore } from '@/stores/pluginStore'
import { mcpApi } from '@/api/mcp'
import '@testing-library/jest-dom'
import { it, expect, vi } from 'vitest'
import { ExtensionMarket, InstalledReferences } from './ExtensionMarket'
import * as phone from '@/lib/phoneWorkspace'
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
it('uses installed references and their desktop details on the phone without requesting the installation catalog', async () => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.projectRoot = '/phone/project'
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const list = vi.spyOn(composerReferencesApi, 'list').mockResolvedValue({
    plugins: [{ kind: 'plugin', id: 'docs', name: 'docs', displayName: 'Docs', source: 'plugin', modelText: 'Docs', description: 'Explain APIs' }],
    skills: [{ kind: 'skill', id: 'notes', name: 'notes', displayName: 'Notes', source: 'user', modelText: 'Notes', description: 'Review notes' }],
  })
  try {
    render(<ExtensionMarket />)
    expect(screen.queryByTestId('catalog-plugins')).toBeNull()
    expect(screen.queryByRole('radio', { name: 'mainStationExt.tabConnectors' })).toBeNull()
    expect(await screen.findByText('Docs')).toBeVisible()
    expect(list).toHaveBeenCalledWith('/phone/project')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Notes' } })
    expect(screen.queryByText('Docs')).toBeNull()
    fireEvent.click(screen.getByText('Notes'))
    expect(screen.getByRole('dialog', { name: 'Notes' })).toHaveTextContent('Review notes')
    expect(screen.queryByRole('alert')).toBeNull()
  } finally {
    list.mockRestore()
    current.mockRestore()
  }
})

it('opens the paired read-only catalog from the composer and keeps the installed search across sections', async () => {
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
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
