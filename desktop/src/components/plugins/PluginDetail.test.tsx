import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { agentsApi, type AgentListResponse } from '@/api/agents'
import * as phone from '@/lib/phoneWorkspace'
import { useAgentStore } from '@/stores/agentStore'
import { usePluginStore } from '@/stores/pluginStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import type { PluginDetail as Plugin } from '@/types/plugin'
import { PluginDetail } from './PluginDetail'

const root = '/app/project'
const agent = { agentType: 'sample:reviewer', source: 'plugin', isActive: true } as const

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected browser fetch')))
  useSettingsStore.setState({ locale: 'en' })
  useTabStore.setState({ saveTabs: vi.fn() })
})

afterEach(() => {
  cleanup()
  usePluginStore.setState(usePluginStore.getInitialState(), true)
  useAgentStore.setState(useAgentStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function samplePlugin(): Plugin {
  return {
    id: 'sample@local',
    name: 'sample',
    marketplace: 'local',
    scope: 'user',
    enabled: false,
    hasErrors: false,
    isBuiltin: false,
    errors: [],
    componentCounts: { skills: 1, agents: 1, mcpServers: 1, commands: 0, hooks: 0, lspServers: 0 },
    capabilities: { skills: ['sample:review'], agents: ['reviewer'], mcpServers: ['docs'], commands: [], hooks: [], lspServers: [] },
    skillEntries: [{ name: 'sample:review', displayName: 'Review code', description: 'Review changes', version: '1.2' }],
    agentEntries: [{ name: 'reviewer', displayName: 'Code reviewer', description: 'Inspect changes' }],
    mcpServerEntries: [{ name: 'docs', displayName: 'Documentation', transport: 'stdio', summary: 'docs-server' }],
    commandEntries: [],
    hookEntries: [],
  }
}

function pluginWithAgent(): Plugin {
  const plugin = samplePlugin()
  return {
    ...plugin, enabled: true,
    capabilities: { ...plugin.capabilities, agents: [agent.agentType] },
    agentEntries: [{ name: agent.agentType, displayName: 'Code reviewer', description: 'Inspect changes' }],
  }
}

function openOnPhone(plugin: Plugin) {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.projectRoot = root
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
  useSessionStore.setState({
    activeSessionId: 'active',
    sessions: [{
      id: 'active', title: 'Active', createdAt: '', modifiedAt: '', messageCount: 1,
      projectPath: root, workDir: root, workDirExists: true,
    }],
  })
  usePluginStore.setState({ selectedPlugin: plugin, selectedPluginContext: root, plugins: [plugin], pluginsContext: root })
  render(<PluginDetail />)
}

it('keeps capability metadata and enables all three navigation rows when the plugin becomes active', () => {
  const plugin = samplePlugin()
  usePluginStore.setState({ selectedPlugin: plugin })
  render(<PluginDetail />)
  const entries = [
    screen.getByRole('button', { name: /Review code.*v1.2.*sample:review.*Review changes/ }),
    screen.getByRole('button', { name: /Code reviewer.*Inspect changes/ }),
    screen.getByRole('button', { name: /Documentation.*stdio.*docs-server/ }),
  ]
  for (const entry of entries) expect(entry).toBeDisabled()
  act(() => usePluginStore.setState({ selectedPlugin: { ...plugin, enabled: true } }))
  for (const entry of entries) expect(entry).toBeEnabled()
})

it('shows names and health on the phone while withholding desktop diagnostics and runtime commands', () => {
  const plugin = samplePlugin()
  openOnPhone({
    ...plugin, enabled: true, hasErrors: true, errors: ['private diagnostic'],
    projectPath: '/private/project', installPath: '/private/install',
    componentCounts: { ...plugin.componentCounts, hooks: 1, lspServers: 2 },
    capabilities: { ...plugin.capabilities, hooks: ['Stop'], lspServers: ['python', 'typescript'] },
    hookEntries: [{ event: 'Stop', matcher: 'private matcher', actions: ['private action'] }],
  })
  expect(screen.getByText('Attention')).toBeInTheDocument()
  expect(screen.getByText('Enabled')).toBeInTheDocument()
  expect(screen.getByText('Stop')).toBeInTheDocument()
  expect(screen.getByText('Documentation')).toBeInTheDocument()
  expect(screen.queryByText(/private|docs-server/)).toBeNull()
  const servers = screen.getByRole('list', { name: 'LSP servers' })
  expect(within(servers).getAllByRole('listitem').map(row => row.textContent)).toEqual(['python', 'typescript'])
  expect(screen.queryByRole('button', { name: /Documentation|Apply changes|Uninstall|Disable|Update/ })).toBeNull()
})

it('keeps a legacy builtin marked as user-scoped read-only while allowing a desktop runtime reload', () => {
  usePluginStore.setState({ selectedPlugin: { ...samplePlugin(), isBuiltin: true } })
  render(<PluginDetail />)
  expect(screen.getByRole('button', { name: 'Apply changes' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: /^(Enable|Disable|Update|Uninstall)$/ })).toBeNull()
})

it('drops a pending Agent link if the same plugin name becomes ambiguous before the response arrives', async () => {
  const plugin = pluginWithAgent()
  let resolve!: (response: AgentListResponse) => void
  const pending = new Promise<AgentListResponse>(done => { resolve = done })
  vi.spyOn(agentsApi, 'list').mockReturnValue(pending)
  openOnPhone(plugin)
  fireEvent.click(screen.getByRole('button', { name: /Code reviewer/ }))
  expect(agentsApi.list).toHaveBeenCalledExactlyOnceWith(root)
  act(() => usePluginStore.setState({ plugins: [plugin, { ...plugin, id: 'sample@other' }] }))
  await act(async () => resolve({ allAgents: [agent], activeAgents: [agent] }))
  expect(screen.getByText('Code reviewer')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Code reviewer/ })).toBeNull()
  expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  expect(useAgentStore.getState().selectedAgent).toBeNull()
})

it('associates a duplicate Agent error with its row and only opens a unique match on retry', async () => {
  vi.spyOn(agentsApi, 'list')
    .mockResolvedValueOnce({ allAgents: [agent, { ...agent, isActive: false }], activeAgents: [agent] })
    .mockResolvedValueOnce({ allAgents: [agent], activeAgents: [agent] })
  openOnPhone(pluginWithAgent())
  const row = screen.getByRole('button', { name: /Code reviewer/ })
  fireEvent.click(row)
  expect(row).toBeDisabled()
  expect(row).toHaveAccessibleDescription('Loading...')
  expect(await screen.findByRole('alert')).toHaveTextContent('sample:reviewer')
  expect(row).toHaveAccessibleDescription(/Unavailable/)
  expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
  expect(useUIStore.getState().pendingSettingsTab).toBe('agents')
  expect(useAgentStore.getState()).toMatchObject({ selectedAgent: agent, selectedAgentReturnTab: 'plugins' })
  expect(screen.queryByRole('alert')).toBeNull()
})
