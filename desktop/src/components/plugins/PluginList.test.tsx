import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { pluginsApi } from '@/api/plugins'
import * as phone from '@/lib/phoneWorkspace'
import { usePluginStore } from '@/stores/pluginStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import type { PluginListResponse } from '@/types/plugin'
import { PluginList } from './PluginList'

const root = '/app/project'
const session = {
  id: 'active', title: 'Active', createdAt: '', modifiedAt: '', messageCount: 1,
  workDir: root + '/current', projectPath: root, workDirExists: true,
}
const list: PluginListResponse = {
  plugins: [{
    id: 'draw@fixture', name: 'Draw', marketplace: 'Local catalog', description: 'Create diagrams',
    scope: 'project', enabled: false, isBuiltin: false, hasErrors: true, errors: ['private diagnostic'],
    componentCounts: { commands: 0, agents: 0, skills: 1, hooks: 0, mcpServers: 0, lspServers: 0 },
  }],
  marketplaces: [{ name: 'Local catalog', source: 'private source', installedCount: 1, autoUpdate: false }],
  summary: { total: 1, enabled: 0, errorCount: 3, marketplaceCount: 1 },
}

beforeEach(() => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.projectRoot = root
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
  vi.spyOn(pluginsApi, 'list').mockResolvedValue(list)
  useSettingsStore.setState({ locale: 'en' })
  useSessionStore.setState({ activeSessionId: session.id, sessions: [session] })
  useUIStore.setState({ newSessionDraft: { workDir: root + '/draft', revision: 1, hasContent: false } })
})

afterEach(() => {
  cleanup()
  usePluginStore.setState(usePluginStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
  vi.restoreAllMocks()
})

it('searches phone rows locally by identifier, description and catalog without exposing desktop management', async () => {
  render(<PluginList />)
  const row = await screen.findByRole('button', { name: /Draw/ })
  expect(row).toHaveTextContent('Attention')
  expect(row).toHaveTextContent('Disabled')
  expect(row).not.toHaveTextContent(/errors|private diagnostic/)
  expect(screen.queryByText(/Marketplaces|private source/)).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByRole('button', { name: /selected|Apply changes/ })).toBeNull()
  const search = screen.getByRole('searchbox', { name: 'Search plugins' })
  for (const value of [' @FIXTURE ', 'diagram', 'CATALOG']) {
    fireEvent.change(search, { target: { value } })
    expect(screen.getByRole('button', { name: /Draw/ })).toBeInTheDocument()
  }
  fireEvent.change(search, { target: { value: 'unknown' } })
  expect(screen.getByText('No matching extensions')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Draw/ })).toBeNull()
  expect(pluginsApi.list).toHaveBeenCalledExactlyOnceWith(session.workDir)
})

it('retries a failed refresh in the current project and confines a fallback draft to the phone root', async () => {
  render(<PluginList />)
  await screen.findByRole('button', { name: /Draw/ })
  vi.mocked(pluginsApi.list).mockRejectedValueOnce(new Error('List unavailable'))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('List unavailable')
  expect(screen.queryByRole('button', { name: /Draw/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByRole('button', { name: /Draw/ })
  await act(async () => {
    useUIStore.setState({ newSessionDraft: { workDir: '/outside', revision: 2, hasContent: false } })
    useSessionStore.setState({ sessions: [{ ...session, workDirExists: false }] })
  })
  expect(vi.mocked(pluginsApi.list).mock.calls).toEqual([[session.workDir], [session.workDir], [session.workDir], [root]])
})
