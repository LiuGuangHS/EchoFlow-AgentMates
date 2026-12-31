import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import * as phone from '@/lib/phoneWorkspace'
import { ExtensionMarket } from '@/pages/ExtensionMarket'
import { InstalledSkills } from '@/pages/InstalledSkills'
import { DesktopSettings } from '@/pages/Settings'
import { useAgentStore } from '@/stores/agentStore'
import { useConnectorStore } from '@/stores/connectorStore'
import { usePluginStore } from '@/stores/pluginStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSkillStore } from '@/stores/skillStore'
import { MARKET_TAB_ID, SETTINGS_TAB_ID, useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import type { PluginDetail as Plugin } from '@/types/plugin'
import type { SkillDetail as Skill } from '@/types/skill'
import { SkillDetail } from '../skills/SkillDetail'
import { SkillList } from '../skills/SkillList'
import { PluginDetail } from './PluginDetail'
import { PluginList } from './PluginList'

vi.mock('../markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}))
vi.mock('../chat/CodeViewer', () => ({ CodeViewer: () => null }))

const root = '/app/project'
const draft = { workDir: root + '/draft', revision: 1, hasContent: false }
const session = {
  id: 'active', title: 'Active', createdAt: '', modifiedAt: '', messageCount: 1,
  projectPath: root, workDir: root + '/A & B', workDirExists: true,
}
const skill: Skill = {
  meta: {
    name: 'review', displayName: 'Review code', source: 'user', description: 'Check changes',
    userInvocable: true, hasDirectory: true, contentLength: 12,
  },
  skillRoot: '/fixture/review', tree: [],
  files: [{ path: 'SKILL.md', content: 'Skill instructions', language: 'markdown', isEntry: true }],
  marketMeta: { id: 'local/review', source: 'local', slug: 'review' },
}
const plugin: Plugin = {
  id: 'sample@local', name: 'sample', marketplace: 'local', scope: 'project',
  enabled: true, hasErrors: false, isBuiltin: false, errors: [],
  componentCounts: { skills: 1, agents: 1, mcpServers: 1, commands: 0, hooks: 1, lspServers: 0 },
  capabilities: { skills: ['sample:review'], agents: ['sample:reviewer'], mcpServers: ['docs'], commands: [], hooks: ['Stop'], lspServers: [] },
  skillEntries: [{ name: 'sample:review', displayName: 'Review code', description: 'Check changes', pluginName: 'sample' }],
  agentEntries: [{ name: 'sample:reviewer', displayName: 'Reviewer', description: 'Inspect changes' }],
  mcpServerEntries: [{ name: 'docs', transport: 'stdio', summary: 'private-command' }],
  commandEntries: [], hookEntries: [{ event: 'Stop', actions: ['private-action'] }],
}
const pluginSkill = {
  ...skill, marketMeta: undefined,
  meta: { ...skill.meta, source: 'plugin', name: 'sample:review', pluginName: 'sample' },
}
const agent = { agentType: 'sample:reviewer', source: 'plugin', isActive: true } as const

function connect(host: 'local' | 'lan' | 'remote' = 'local') {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.connected = true
  workspace.remote = host === 'remote'
  if (host === 'local') workspace.projectRoot = root
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
  vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
  const request = vi.spyOn(workspace, 'request').mockRejectedValue(new Error('Unexpected request'))
  const requests = () => request.mock.calls.map(([method, path]) => {
    const url = new URL(path, 'http://fixture')
    return [method, url.pathname, Object.fromEntries(url.searchParams)] as const
  })
  return { workspace, request, requests }
}

function Skills() {
  return useSkillStore(state => state.selectedSkill) ? <SkillDetail /> : <SkillList />
}

function Plugins() {
  return usePluginStore(state => state.selectedPlugin) ? <PluginDetail /> : <PluginList />
}

function openPlugin(detail = plugin) {
  useSessionStore.setState({ activeSessionId: session.id, sessions: [{ ...session, workDir: root }] })
  usePluginStore.setState({ selectedPlugin: detail, selectedPluginContext: root })
  return render(<ExtensionMarket />)
}

function pendingResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected browser fetch')))
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
  useSettingsStore.setState({ locale: 'en' })
  useSessionStore.setState({ activeSessionId: null, sessions: [] })
  useUIStore.setState({ activeSettingsTab: 'plugins', pendingSettingsTab: null, newSessionDraft: null })
  useTabStore.setState({ saveTabs: vi.fn() })
  useTabStore.getState().openTab(MARKET_TAB_ID, 'Extensions', 'market')
})

afterEach(() => {
  cleanup()
  useAgentStore.setState(useAgentStore.getInitialState(), true)
  useConnectorStore.setState(useConnectorStore.getInitialState(), true)
  usePluginStore.setState(usePluginStore.getInitialState(), true)
  useSkillStore.setState(useSkillStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('reads the active session skill, previews its files locally and drops it on fallback to the draft', async () => {
  const { request, requests } = connect()
  useSessionStore.setState({ activeSessionId: session.id, sessions: [session] })
  useUIStore.setState({ newSessionDraft: draft })
  request.mockResolvedValueOnce(Response.json({ skills: [skill.meta, { ...skill.meta, name: 'missing', displayName: 'Missing', hasDirectory: false }] }))
    .mockResolvedValueOnce(Response.json({ detail: {
      ...skill,
      marketMeta: { id: 'skillhub:review', source: 'skillhub', slug: 'review' },
      marketUninstallToken: 'a'.repeat(64),
      localUninstall: { dirName: 'review', instanceId: 'b'.repeat(64) },
    } }))
    .mockResolvedValueOnce(Response.json({ skills: [] }))
  render(<Skills />)
  expect(await screen.findByRole('button', { name: /Missing/ })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: /Review code/ }))
  expect(await screen.findByText('Skill instructions')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Uninstall/ })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: /Files/ }))
  expect(await screen.findByText('Skill instructions')).toBeInTheDocument()
  act(() => useSessionStore.setState({ sessions: [{ ...session, workDirExists: false }] }))
  expect(await screen.findByText('No skills installed')).toBeInTheDocument()
  expect(screen.queryByText(/~\/\.claude/)).toBeNull()
  expect(requests()).toEqual([
    ['GET', '/api/skills', { cwd: session.workDir }],
    ['GET', '/api/skills/detail', { source: 'user', name: 'review', cwd: session.workDir }],
    ['GET', '/api/skills', { cwd: draft.workDir }],
  ])
})

it('uses the project of a removed worktree in the embedded browser and returns to its own list', async () => {
  const { request, requests } = connect()
  useSessionStore.setState({
    activeSessionId: session.id,
    sessions: [{ ...session, workDirExists: false, workspaceState: 'worktree_removed', projectRoot: draft.workDir }],
  })
  const list = { skills: [skill.meta] }
  request.mockResolvedValueOnce(Response.json(list))
    .mockResolvedValueOnce(Response.json({ detail: {
      ...skill, marketMeta: { id: 'skillhub:review', source: 'skillhub', slug: 'review' },
    } }))
    .mockResolvedValueOnce(Response.json(list))
  render(<InstalledSkills />)
  fireEvent.click(await screen.findByRole('button', { name: /Review code/ }))
  expect(await screen.findByText('Skill instructions')).toBeInTheDocument()
  expect(screen.queryByText(skill.skillRoot)).toBeNull()
  expect(screen.queryByRole('button', { name: /Copy path|Check again|Uninstall/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
  expect(await screen.findByRole('searchbox')).toBeInTheDocument()
  expect(requests().map(([, , params]) => params.cwd)).toEqual([draft.workDir, draft.workDir, draft.workDir])
  expect(useUIStore.getState().pendingSettingsTab).toBeNull()
})

it('shows projected plugin health without treating missing marketplace information as a count', async () => {
  const { request } = connect()
  const detail = {
    ...plugin, hasErrors: true, enabled: false,
    agentEntries: [{ name: 'sample:reviewer', displayName: 'Reviewer', description: '' }],
    skillEntries: [{ name: 'sample:review', displayName: 'Review code', description: '' }],
    mcpServerEntries: [{ name: 'docs', transport: 'stdio', summary: '' }],
    hookEntries: [{ event: 'Stop', actions: [] }],
  }
  request.mockResolvedValueOnce(Response.json({
    plugins: [detail], marketplaces: [], summary: { total: 1, enabled: 0, errorCount: 2, marketplaceCount: 0 },
  })).mockResolvedValueOnce(Response.json({ detail }))
  render(<Plugins />)
  const row = await screen.findByRole('button', { name: /sample/ })
  expect(screen.queryByText('Marketplaces')).toBeNull()
  expect(row).toHaveTextContent('Attention')
  expect(row).toHaveTextContent('Disabled')
  fireEvent.click(row)
  await screen.findByRole('heading', { name: 'sample' })
  expect(screen.getByText('Attention')).toBeInTheDocument()
  expect(screen.getByText('Disabled')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Review code|Reviewer|docs|Enable/ })).toBeNull()
})

it('keeps plugin search and refresh, with read-only details, capability metadata and back navigation', async () => {
  const { request, requests } = connect()
  useUIStore.setState({ newSessionDraft: draft })
  const list = { plugins: [plugin], marketplaces: [] }
  request.mockResolvedValueOnce(Response.json(list)).mockResolvedValueOnce(Response.json(list))
    .mockResolvedValueOnce(Response.json({ detail: plugin })).mockResolvedValueOnce(Response.json(list))
  render(<Plugins />)
  const search = await screen.findByRole('searchbox', { name: 'Search plugins' })
  fireEvent.change(search, { target: { value: 'missing' } })
  expect(screen.getByText('No matching extensions')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByRole('button', { name: /selected|Apply changes/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  fireEvent.click(await screen.findByRole('button', { name: /sample/ }))
  expect(await screen.findByRole('heading', { name: 'sample' })).toBeInTheDocument()
  expect(screen.getByText('docs')).toBeInTheDocument()
  expect(screen.getByText('Stop')).toBeInTheDocument()
  expect(screen.queryByText(/private-/)).toBeNull()
  expect(screen.queryByRole('button', { name: /docs|^Disable$|^Update$|Apply changes|Uninstall/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
  await screen.findByRole('searchbox')
  const read = ['GET', '/api/plugins', { cwd: draft.workDir }]
  expect(requests()).toEqual([read, read, ['GET', '/api/plugins/detail', { id: plugin.id, cwd: draft.workDir }], read])
})

it.each(['lan', 'remote'] as const)('cannot load local lists or display a stale selection on %s', host => {
  const { request } = connect(host)
  if (host === 'remote') phone.getPhoneWorkspace()!.projectRoot = root
  useSessionStore.setState({ activeSessionId: session.id, sessions: [session] })
  useSkillStore.setState({ selectedSkill: skill, selectedSkillContext: session.workDir })
  usePluginStore.setState({ selectedPlugin: plugin, selectedPluginContext: session.workDir })
  render(<><Skills /><Plugins /></>)
  expect(screen.queryByText('Skill instructions')).toBeNull()
  expect(screen.queryByText('sample')).toBeNull()
  expect(request).not.toHaveBeenCalled()
})

it('drops the paired connector detail on disconnect and waits for the new device’s own catalog', async () => {
  const first = connect('lan')
  const item = {
    id: 'docs', displayName: 'Docs', description: 'First device', supported: true,
    installed: true, connection: 'connected', status: 'ready', accountLabel: 'First label',
  }
  first.request.mockResolvedValueOnce(Response.json({ skills: [] }))
    .mockResolvedValueOnce(Response.json({ items: [item] }))
  render(<ExtensionMarket />)
  await screen.findByText('No matching references')
  act(() => useUIStore.getState().setPendingMarketTarget({ section: 'connectors', connectorId: item.id }))
  expect(await screen.findByRole('dialog', { name: 'Docs' })).toHaveTextContent('First label')
  first.workspace.connected = false
  await act(async () => endConnection())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('First device')).toBeNull()
  expect(first.requests()).toEqual([['GET', '/api/skills/mentions', {}], ['GET', '/api/connectors', {}]])

  const next = connect('remote')
  const pending = pendingResponse()
  next.request.mockResolvedValueOnce(Response.json({ skills: [] })).mockReturnValueOnce(pending.promise)
  await act(async () => endConnection())
  fireEvent.click(screen.getByRole('radio', { name: 'Connectors' }))
  expect(screen.queryByText('First device')).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => pending.resolve(Response.json({
    items: [{ ...item, description: 'Next device', accountLabel: 'Next label' }],
  })))
  expect(screen.getByText('Next device')).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Docs' }))
  expect(screen.getByRole('dialog')).toHaveTextContent('Next label')
  expect(next.requests()).toEqual([['GET', '/api/skills/mentions', {}], ['GET', '/api/connectors', {}]])
  expect(fetch).not.toHaveBeenCalled()
})

it('retires a pending connector lookup and ignores a late reply after switching paired devices', async () => {
  const first = connect('remote')
  const pending = pendingResponse()
  first.request.mockResolvedValueOnce(Response.json({ skills: [] })).mockReturnValueOnce(pending.promise)
  render(<ExtensionMarket />)
  await screen.findByText('No matching references')
  fireEvent.click(screen.getByRole('radio', { name: 'Connectors' }))
  const signal = first.request.mock.calls[1]?.[2]
  expect(signal?.aborted).toBe(false)
  const next = connect('lan')
  next.request.mockResolvedValueOnce(Response.json({ skills: [] })).mockResolvedValueOnce(Response.json({ items: [] }))
  await act(async () => endConnection())
  expect(signal?.aborted).toBe(true)
  fireEvent.click(screen.getByRole('radio', { name: 'Connectors' }))
  expect(await screen.findByText('No matching connectors')).toBeVisible()
  await act(async () => pending.resolve(Response.json({
    items: [{ id: 'late', displayName: 'Late device', supported: true, connection: 'connected' }],
  })))
  expect(screen.queryByText('Late device')).toBeNull()
  expect(screen.getByText('No matching connectors')).toBeVisible()
  expect(next.requests()).toEqual([['GET', '/api/skills/mentions', {}], ['GET', '/api/connectors', {}]])
  expect(fetch).not.toHaveBeenCalled()
})

it('revalidates paired connector status before showing a cached row when a directory reopens', async () => {
  const { request, requests } = connect('lan')
  const pending = pendingResponse()
  request.mockResolvedValueOnce(Response.json({ skills: [] }))
    .mockResolvedValueOnce(Response.json({ items: [{
      id: 'docs', displayName: 'Docs', supported: true, installed: true, connection: 'connected', status: 'ready',
    }] }))
    .mockReturnValueOnce(pending.promise)
  render(<ExtensionMarket />)
  const directory = screen.getByRole('radio', { name: 'Connectors' })
  fireEvent.click(directory)
  expect(await screen.findByRole('button', { name: 'Docs' })).toBeVisible()
  fireEvent.click(screen.getByRole('radio', { name: 'Installed' }))
  fireEvent.click(directory)
  expect(screen.queryByRole('button', { name: 'Docs' })).toBeNull()
  await act(async () => pending.resolve(Response.json({ message: 'private host error' }, { status: 403 })))
  expect(await screen.findByRole('alert')).not.toHaveTextContent('private')
  expect(screen.queryByRole('button', { name: 'Docs' })).toBeNull()
  expect(requests()).toEqual([
    ['GET', '/api/skills/mentions', {}], ['GET', '/api/connectors', {}], ['GET', '/api/connectors', {}],
  ])
})

it('retires same-named plugin details when the paired port changes at the same directory', async () => {
  const first = connect('lan')
  useUIStore.setState({ newSessionDraft: draft })
  const common = { kind: 'plugin', displayName: 'Docs', name: 'docs' }
  first.request.mockResolvedValueOnce(Response.json({
    skills: [], plugins: [
      { ...common, id: 'docs@one', source: 'docs@one', skillNames: ['docs:first'] },
      { ...common, id: 'docs@two', source: 'docs@two', skillNames: ['docs:second'] },
    ],
  }))
  const view = render(<ExtensionMarket />)
  const [, second] = await screen.findAllByText('Docs')
  if (!second) throw new Error('Missing second source')
  fireEvent.click(second)
  const detail = screen.getByRole('dialog', { name: 'Docs' })
  expect(detail).toHaveTextContent('docs@two')
  expect(detail).toHaveTextContent('docs:second')
  expect(detail).not.toHaveTextContent('docs:first')
  const next = connect('remote')
  next.request.mockResolvedValueOnce(Response.json({ skills: [] }))
  view.rerender(<ExtensionMarket />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(await screen.findByText('No matching references')).toBeVisible()
  expect(screen.queryByText('Docs')).toBeNull()
  const read = ['GET', '/api/skills/mentions', { cwd: draft.workDir }]
  expect(first.requests()).toEqual([read])
  expect(next.requests()).toEqual([read])
  expect(fetch).not.toHaveBeenCalled()
})

it('does not fall back to the desktop browser while the phone host is unavailable', async () => {
  const { request } = connect()
  vi.mocked(phone.getPhoneWorkspace).mockReturnValue(null)
  await act(async () => { render(<><Skills /><Plugins /></>) })
  expect(request).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it.each(['skills', 'plugins'])('can return immediately while a %s detail is loading', async kind => {
  const { request } = connect()
  const pending = pendingResponse()
  const list = { skills: [skill.meta], plugins: [plugin], marketplaces: [] }
  request.mockResolvedValueOnce(Response.json(list)).mockReturnValueOnce(pending.promise)
  render(kind === 'skills' ? <Skills /> : <Plugins />)
  const name = kind === 'skills' ? /Review code/ : /sample/
  fireEvent.click(await screen.findByRole('button', { name }))
  fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
  expect(screen.getByRole('button', { name })).toBeEnabled()
  await act(async () => pending.resolve(Response.json({ detail: kind === 'skills' ? skill : plugin })))
  expect(screen.getByRole('button', { name })).toBeEnabled()
  expect(request).toHaveBeenCalledTimes(2)
})

it.each(['skills', 'plugins'])('invalidates late %s details on a project change and on leaving the list', async kind => {
  const { request, requests } = connect()
  const pending = pendingResponse()
  const leaving = pendingResponse()
  const list = { skills: [skill.meta], plugins: [plugin], marketplaces: [] }
  request.mockResolvedValueOnce(Response.json(list)).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json(list)).mockReturnValueOnce(leaving.promise)
  const view = render(kind === 'skills' ? <Skills /> : <Plugins />)
  const name = kind === 'skills' ? /Review code/ : /sample/
  const detail = kind === 'skills' ? skill : plugin
  fireEvent.click(await screen.findByRole('button', { name }))
  expect(screen.getByRole('status')).toHaveTextContent(/Loading/)
  act(() => useUIStore.setState({ newSessionDraft: draft }))
  await act(async () => pending.resolve(Response.json({ detail })))
  fireEvent.click(await screen.findByRole('button', { name }))
  view.unmount()
  await act(async () => leaving.resolve(Response.json({ detail })))
  expect(useSkillStore.getState().selectedSkill).toBeNull()
  expect(usePluginStore.getState().selectedPlugin).toBeNull()
  expect(requests().map(([, , params]) => params.cwd)).toEqual([root, root, draft.workDir, draft.workDir])
})

it('ignores a list from the old project, clears the previous filter and retries a plugin detail in place', async () => {
  const { request, requests } = connect()
  const late = pendingResponse()
  const list = { plugins: [plugin], marketplaces: [] }
  request.mockResolvedValueOnce(Response.json(list)).mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(Response.json(list)).mockRejectedValueOnce(new Error('Cannot read plugin'))
    .mockResolvedValueOnce(Response.json({ detail: plugin }))
  render(<Plugins />)
  fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'old search' } })
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  act(() => useUIStore.setState({ newSessionDraft: draft }))
  expect(await screen.findByRole('searchbox')).toHaveValue('')
  await act(async () => late.resolve(Response.json({ plugins: [], marketplaces: [] })))
  fireEvent.click(screen.getByRole('button', { name: /sample/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Cannot read plugin')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByRole('heading', { name: 'sample' })).toBeInTheDocument()
  const read = ['GET', '/api/plugins/detail', { cwd: draft.workDir, id: plugin.id }]
  expect(requests().slice(-2)).toEqual([read, read])
})

it('recovers from list and detail errors without exposing old rows or falling back to an unscoped request', async () => {
  const { request, requests } = connect()
  useUIStore.setState({ newSessionDraft: { ...draft, workDir: '/outside' } })
  request.mockRejectedValueOnce(new Error('List unavailable')).mockResolvedValueOnce(Response.json({ skills: [skill.meta] }))
    .mockRejectedValueOnce(new Error('Skill unavailable')).mockResolvedValueOnce(Response.json({ detail: skill }))
  render(<Skills />)
  expect(await screen.findByRole('alert')).toHaveTextContent('List unavailable')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  fireEvent.click(await screen.findByRole('button', { name: /Review code/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Skill unavailable')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Skill instructions')).toBeInTheDocument()
  expect(requests().every(([, , params]) => params.cwd === root)).toBe(true)
})

it('opens Settings from the market only after loading the plugin skill and returns to plugins', async () => {
  const { request, requests } = connect()
  request.mockResolvedValueOnce(Response.json({ detail: pluginSkill }))
  const view = openPlugin()
  fireEvent.click(screen.getByRole('button', { name: /Review code/ }))
  expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  expect(useTabStore.getState().activeTabId).toBe(MARKET_TAB_ID)
  await waitFor(() => expect(useUIStore.getState().pendingSettingsTab).toBe('skills'))
  expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
  expect(useTabStore.getState().tabs).toContainEqual(expect.objectContaining({ sessionId: SETTINGS_TAB_ID, type: 'settings' }))
  view.rerender(<DesktopSettings compact />)
  expect(screen.getByText('Skill instructions')).toBeInTheDocument()
  expect(useUIStore.getState()).toMatchObject({ activeSettingsTab: 'skills', pendingSettingsTab: null })
  fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
  expect(useUIStore.getState().activeSettingsTab).toBe('plugins')
  expect(screen.getByRole('heading', { name: 'sample' })).toBeInTheDocument()
  expect(requests()).toEqual([['GET', '/api/skills/detail', { source: 'plugin', name: 'sample:review', cwd: root }]])
})

it('focuses the existing Settings tab from the market only for a matching plugin Agent', async () => {
  const { request, requests } = connect()
  useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
  useTabStore.getState().openTab(MARKET_TAB_ID, 'Extensions', 'market')
  const other = { ...agent, source: 'userSettings' }
  request.mockResolvedValueOnce(Response.json({ allAgents: [other], activeAgents: [other] }))
    .mockResolvedValueOnce(Response.json({ allAgents: [other, agent], activeAgents: [other] }))
  const view = openPlugin()
  fireEvent.click(screen.getByRole('button', { name: /Reviewer/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('sample:reviewer')
  expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  expect(useTabStore.getState().activeTabId).toBe(MARKET_TAB_ID)
  fireEvent.click(screen.getByRole('button', { name: /Reviewer/ }))
  await waitFor(() => expect(useUIStore.getState().pendingSettingsTab).toBe('agents'))
  expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
  expect(useTabStore.getState().tabs).toHaveLength(2)
  expect(useAgentStore.getState()).toMatchObject({ selectedAgent: agent, selectedAgentReturnTab: 'plugins' })
  expect(requests()).toEqual([['GET', '/api/agents', { cwd: root }], ['GET', '/api/agents', { cwd: root }]])
  request.mockResolvedValueOnce(Response.json({ allAgents: [other, agent], activeAgents: [other] }))
  await act(async () => view.rerender(<DesktopSettings compact />))
  expect(useUIStore.getState()).toMatchObject({ activeSettingsTab: 'agents', pendingSettingsTab: null })
  expect(useAgentStore.getState().selectedAgent).toEqual(agent)
  fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
  expect(useUIStore.getState().activeSettingsTab).toBe('plugins')
  expect(screen.getByRole('heading', { name: 'sample' })).toBeInTheDocument()
})

it('keeps the plugin visible after a failed link and never opens a stale skill or Agent', async () => {
  const { request } = connect()
  useAgentStore.setState({ resolvedCwd: root, allAgents: [agent] })
  useSkillStore.setState({ selectedSkill: skill, selectedSkillContext: root })
  request.mockRejectedValueOnce(new Error('Agents unavailable')).mockRejectedValueOnce(new Error('Skill unavailable'))
  openPlugin()
  fireEvent.click(screen.getByRole('button', { name: /Reviewer/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Agents unavailable')
  fireEvent.click(screen.getByRole('button', { name: /Review code/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Skill unavailable')
  expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  expect(useAgentStore.getState().selectedAgent).toBeNull()
  expect(useSkillStore.getState().selectedSkill).toBeNull()
})

it('rejects an unrelated plugin skill, and lets the user retry the exact entry', async () => {
  const { request } = connect()
  request.mockResolvedValueOnce(Response.json({ detail: skill }))
    .mockResolvedValueOnce(Response.json({ detail: pluginSkill }))
  openPlugin()
  fireEvent.click(screen.getByRole('button', { name: /Review code/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('sample:review')
  expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  expect(useSkillStore.getState().selectedSkill).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(useUIStore.getState().pendingSettingsTab).toBe('skills'))
  expect(useSkillStore.getState().selectedSkill).toEqual(pluginSkill)
})

it('only links unambiguous capabilities owned by the selected plugin', () => {
  const { request } = connect()
  usePluginStore.setState({ plugins: [plugin, { ...plugin, id: 'sample@other' }], pluginsContext: root })
  openPlugin()
  expect(screen.queryByRole('button', { name: /Review code|Reviewer/ })).toBeNull()
  act(() => usePluginStore.setState({
    plugins: [plugin],
    selectedPlugin: {
      ...plugin,
      agentEntries: [{ name: 'other:reviewer', description: '' }],
      skillEntries: [{ name: 'other:review', description: '' }],
    },
  }))
  expect(screen.getByText('other:reviewer')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /other:/ })).toBeNull()
  expect(request).not.toHaveBeenCalled()
})

it.each(['skills', 'agents'])('does not follow a pending %s link after leaving plugin detail', async kind => {
  const { request } = connect()
  const pending = pendingResponse()
  request.mockReturnValueOnce(pending.promise)
  const view = openPlugin()
  fireEvent.click(screen.getByRole('button', { name: kind === 'skills' ? /Review code/ : /Reviewer/ }))
  view.unmount()
  await act(async () => pending.resolve(Response.json({ detail: pluginSkill, allAgents: [agent], activeAgents: [agent] })))
  expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  expect(useTabStore.getState().activeTabId).toBe(MARKET_TAB_ID)
  expect(useSkillStore.getState().selectedSkill).toBeNull()
  expect(useAgentStore.getState().selectedAgent).toBeNull()
})

it('preserves the linked skill when the market unmounts its embedded skills list', async () => {
  const { request } = connect()
  request.mockResolvedValueOnce(Response.json({ skills: [] })).mockResolvedValueOnce(Response.json({ detail: pluginSkill }))
  usePluginStore.setState({ selectedPlugin: plugin, selectedPluginContext: root })
  const view = render(<><div hidden><InstalledSkills /></div><Plugins /></>)
  await screen.findByText('No skills installed')
  fireEvent.click(screen.getByRole('button', { name: /Review code/ }))
  await waitFor(() => expect(useUIStore.getState().pendingSettingsTab).toBe('skills'))
  view.rerender(<SkillDetail />)
  expect(screen.getByText('Skill instructions')).toBeInTheDocument()
  expect(useSkillStore.getState().selectedSkillReturnTab).toBe('plugins')
})

it('stays in the market if the project changes while loading an Agent', async () => {
  const { request } = connect()
  const pending = pendingResponse()
  request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json({ plugins: [], marketplaces: [] }))
  openPlugin()
  fireEvent.click(screen.getByRole('button', { name: /Reviewer/ }))
  act(() => useSessionStore.setState({ sessions: [{ ...session, workDir: draft.workDir }] }))
  await screen.findByText('No plugins installed')
  await act(async () => pending.resolve(Response.json({ allAgents: [agent], activeAgents: [agent] })))
  expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  expect(useTabStore.getState().activeTabId).toBe(MARKET_TAB_ID)
  expect(useAgentStore.getState().selectedAgent).toBeNull()
})

it.each([{ enabled: false }, { isBuiltin: true }])('keeps unavailable capabilities informational (%o)', flags => {
  const { request } = connect()
  openPlugin({ ...plugin, ...flags })
  expect(screen.getByText('Review code')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Review code|Reviewer|docs/ })).toBeNull()
  expect(request).not.toHaveBeenCalled()
})
