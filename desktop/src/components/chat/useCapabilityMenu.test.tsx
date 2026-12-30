import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectorDto } from '@/types/connector'
import type { NormalizedSkill } from '@/types/market'
import * as phone from '@/lib/phoneWorkspace'
import { agentsApi } from '@/api/agents'
import { endConnection } from '@/api/connectionLifetime'
import { connectorsApi } from '@/api/connectors'
import { computerUseApi } from '@/api/computerUse'
import { workflowsApi } from '@/api/workflows'
import { AGENT_TEAMS_NOTICE_STORAGE_KEY, dismissAgentTeamsNotice, isAgentTeamsNoticeDismissed } from '@/lib/agentTeamsNotice'
import { useMarketStore } from '@/stores/marketStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { MARKET_TAB_ID, SETTINGS_TAB_ID, useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import { pickPopularSkills, resetPopularSkillsCache, useCapabilityMenu, type CapabilityMenuComposerHandlers } from './useCapabilityMenu'

const mocks = vi.hoisted(() => ({
  marketList: vi.fn(),
  marketInstall: vi.fn(),
}))

vi.mock('@/api/agents', () => ({ agentsApi: { list: vi.fn().mockResolvedValue({ activeAgents: [], allAgents: [] }) } }))
vi.mock('@/api/connectors', () => ({ connectorsApi: { list: vi.fn().mockResolvedValue({ items: [] }), action: vi.fn() } }))
vi.mock('@/api/workflows', () => ({ workflowsApi: { list: vi.fn().mockResolvedValue({ workflows: [] }) } }))
vi.mock('@/api/computerUse', () => ({ computerUseApi: {
  getStatus: vi.fn().mockRejectedValue(new Error('off')),
  getAuthorizedApps: vi.fn(),
  setAuthorizedApps: vi.fn(),
} }))
vi.mock('@/api/market', () => ({ marketApi: { list: mocks.marketList, install: mocks.marketInstall } }))
vi.mock('@/stores/skillStore', () => ({ useSkillStore: { getState: () => ({ fetchSkills: vi.fn().mockResolvedValue(undefined) }) } }))

function marketSkill(id: string, overrides: Partial<NormalizedSkill> = {}): NormalizedSkill {
  return {
    id,
    source: 'clawhub',
    slug: id,
    name: id,
    summary: `${id} summary`,
    author: { handle: 'someone' },
    stats: { downloads: 1 },
    tags: [],
    securityStatus: 'verified',
    installState: 'installable',
    ...overrides,
  }
}

function handlers(): CapabilityMenuComposerHandlers {
  return {
    onInsertMention: vi.fn(),
    onInsertSlashText: vi.fn(),
    onAttachment: vi.fn(),
    onSlashTrigger: vi.fn(),
    onSaveWorkflow: vi.fn(),
    onReferencesChanged: vi.fn(),
    onClose: vi.fn(),
  }
}

function renderMenu(composer = handlers()) {
  const view = renderHook(() => useCapabilityMenu({ open: true, cwd: '/repo', references: [], handlers: composer }))
  return { ...view, composer }
}

function skillChildKeys(result: { current: ReturnType<typeof useCapabilityMenu> }) {
  return result.current.sections[0]!.items.find(item => item.key === 'skills')!.children!.map(item => item.key)
}

beforeEach(() => {
  localStorage.removeItem(AGENT_TEAMS_NOTICE_STORAGE_KEY)
  resetPopularSkillsCache()
  mocks.marketList.mockReset().mockResolvedValue({ items: [marketSkill('excalidraw'), marketSkill('pptx')], nextCursor: null, sources: {} })
  mocks.marketInstall.mockReset()
  useMarketStore.setState({ installingIds: new Set(), installError: null })
  useSettingsStore.setState({ agentTeamsEnabled: true, locale: 'en' })
  useUIStore.setState({ pendingMarketTarget: null, toasts: [] })
  useTabStore.setState({ tabs: [], activeTabId: null })
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('pickPopularSkills', () => {
  it('keeps installable, cleanly scanned skills that need no key, editor picks first', () => {
    const picked = pickPopularSkills([
      marketSkill('plain'),
      marketSkill('installed', { installState: 'installed' }),
      marketSkill('flagged', { securityStatus: 'flagged' }),
      marketSkill('unknown', { securityStatus: 'unknown' }),
      marketSkill('benign', { securityStatus: 'benign' }),
      marketSkill('needs-key', { requiresApiKey: true }),
      marketSkill('pick', { featured: true }),
    ])
    expect(picked.map(skill => skill.id)).toEqual(['pick', 'plain', 'benign'])
  })
})

describe('useCapabilityMenu', () => {
  it('opens the market at a connector and closes the menu', async () => {
    const { result, composer } = renderMenu()
    await act(async () => result.current.onAction({ type: 'market', section: 'plugins', connectorId: 'github' }))
    expect(useUIStore.getState().pendingMarketTarget).toEqual({ section: 'plugins', connectorId: 'github' })
    expect(useTabStore.getState().activeTabId).toBe(MARKET_TAB_ID)
    expect(composer.onClose).toHaveBeenCalled()
  })

  it('reads the curated catalog once for every composer', async () => {
    const first = renderMenu()
    await waitFor(() => expect(skillChildKeys(first.result)).toContain('market-skill:excalidraw'))
    const second = renderMenu()
    await waitFor(() => expect(skillChildKeys(second.result)).toContain('market-skill:excalidraw'))
    expect(mocks.marketList).toHaveBeenCalledTimes(1)
    expect(mocks.marketList).toHaveBeenCalledWith({ scope: 'catalog', installed: 'installable', limit: 30 })
  })

  it('retires suggestions and their install handlers when the browser connects to another host', async () => {
    const { result } = renderMenu()
    await waitFor(() => expect(skillChildKeys(result)).toContain('market-skill:excalidraw'))
    const previous = result.current.onAction
    mocks.marketList.mockResolvedValueOnce({ items: [marketSkill('notes')] })
    await act(async () => { endConnection() })

    expect(skillChildKeys(result)).toContain('market-skill:notes')
    expect(skillChildKeys(result)).not.toContain('market-skill:excalidraw')
    act(() => previous({ type: 'installSkill', id: 'excalidraw', name: 'excalidraw' }))
    expect(mocks.marketInstall).not.toHaveBeenCalled()
  })

  it('cannot confirm a previous host’s Computer Use dialog on a new connection', async () => {
    vi.mocked(computerUseApi.getStatus).mockResolvedValueOnce({
      supported: true, platform: 'win32',
    } as Awaited<ReturnType<typeof computerUseApi.getStatus>>)
    vi.mocked(computerUseApi.getAuthorizedApps).mockResolvedValueOnce({
      enabled: false, authorizedApps: [], pythonPath: null,
      grantFlags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false },
    })
    const { result } = renderMenu()
    await act(async () => {})
    act(() => result.current.onAction({ type: 'toggleComputerUse' }))
    const previous = result.current.computerUseConsent
    expect(previous.open).toBe(true)
    expect(previous.platform).toBe('win32')
    await act(async () => { endConnection() })
    expect(result.current.computerUseConsent.open).toBe(false)
    await act(async () => previous.onConfirm())
    expect(computerUseApi.setAuthorizedApps).not.toHaveBeenCalled()
  })

  it('installs a suggested skill in place and reloads the mention list', async () => {
    mocks.marketInstall.mockResolvedValue({ ok: true, installedPath: '/skills/excalidraw', skill: marketSkill('excalidraw', { installState: 'installed' }) })
    const { result, composer } = renderMenu()
    await waitFor(() => expect(skillChildKeys(result)).toContain('market-skill:excalidraw'))

    await act(async () => {
      result.current.onAction({ type: 'installSkill', id: 'excalidraw', name: 'excalidraw' })
    })
    await waitFor(() => expect(composer.onReferencesChanged).toHaveBeenCalledTimes(1))
    expect(mocks.marketInstall).toHaveBeenCalledWith('excalidraw', undefined)
    expect(composer.onClose).not.toHaveBeenCalled()
    expect(skillChildKeys(result)).not.toContain('market-skill:excalidraw')
    expect(skillChildKeys(result)).toContain('market-skill:pptx')
    expect(useUIStore.getState().toasts.at(-1)).toMatchObject({ type: 'success' })

    // Another composer opened later does not offer the installed skill again.
    const later = renderMenu()
    await waitFor(() => expect(skillChildKeys(later.result)).toContain('market-skill:pptx'))
    expect(skillChildKeys(later.result)).not.toContain('market-skill:excalidraw')
  })

  it('keeps the suggestion and reports why when an install fails', async () => {
    mocks.marketInstall.mockRejectedValue(new Error('network down'))
    const { result, composer } = renderMenu()
    await waitFor(() => expect(skillChildKeys(result)).toContain('market-skill:excalidraw'))

    await act(async () => {
      result.current.onAction({ type: 'installSkill', id: 'excalidraw', name: 'excalidraw' })
    })
    await waitFor(() => expect(useUIStore.getState().toasts.at(-1)).toMatchObject({ type: 'error' }))
    expect(composer.onReferencesChanged).not.toHaveBeenCalled()
    expect(skillChildKeys(result)).toContain('market-skill:excalidraw')
  })

  it('asks before arming Agent Team, and arms only after the user confirms', async () => {
    const { result, composer } = renderMenu()
    await act(async () => result.current.onAction({ type: 'toggleAgentTeam' }))
    expect(result.current.agentTeamArmed).toBe(false)
    expect(result.current.agentTeamsNotice.open).toBe(true)
    expect(composer.onClose).toHaveBeenCalled()

    act(() => result.current.agentTeamsNotice.onClose())
    expect(result.current.agentTeamsNotice.open).toBe(false)
    expect(result.current.agentTeamArmed).toBe(false)

    act(() => result.current.onAction({ type: 'toggleAgentTeam' }))
    act(() => result.current.agentTeamsNotice.onConfirm({ dontRemind: false }))
    expect(result.current.agentTeamsNotice.open).toBe(false)
    expect(result.current.agentTeamArmed).toBe(true)
    expect(isAgentTeamsNoticeDismissed()).toBe(false)

    // Turning it off never asks.
    act(() => result.current.onAction({ type: 'toggleAgentTeam' }))
    expect(result.current.agentTeamArmed).toBe(false)
    expect(result.current.agentTeamsNotice.open).toBe(false)
  })

  it('cancels an unconfirmed team request when the runtime loses team support', () => {
    const { result, rerender } = renderHook(({ supported }) => useCapabilityMenu({
      open: false, cwd: '/repo', references: [], handlers: handlers(),
      agentTeamDisabledReason: supported ? undefined : 'Unavailable',
    }), { initialProps: { supported: true } })
    act(() => result.current.onAction({ type: 'toggleAgentTeam' }))
    expect(result.current.agentTeamsNotice.open).toBe(true)
    rerender({ supported: false })
    expect(result.current.agentTeamsNotice.open).toBe(false)
    act(() => result.current.agentTeamsNotice.onConfirm({ dontRemind: true }))
    expect(isAgentTeamsNoticeDismissed()).toBe(false)
    act(() => result.current.onAction({ type: 'toggleAgentTeam' }))
    expect(result.current.agentTeamsNotice.open).toBe(false)
    rerender({ supported: true })
    expect(result.current.agentTeamArmed).toBe(false)
    expect(result.current.agentTeamsNotice.open).toBe(false)
  })

  it('stops asking once the user chose not to be reminded', async () => {
    const first = renderMenu()
    act(() => first.result.current.onAction({ type: 'toggleAgentTeam' }))
    act(() => first.result.current.agentTeamsNotice.onConfirm({ dontRemind: true }))
    expect(first.result.current.agentTeamArmed).toBe(true)
    first.unmount()

    const second = renderMenu()
    await act(async () => second.result.current.onAction({ type: 'toggleAgentTeam' }))
    expect(second.result.current.agentTeamsNotice.open).toBe(false)
    expect(second.result.current.agentTeamArmed).toBe(true)
  })

  it('arms Agent Team until disarmed, and never while Settings turns it off', async () => {
    dismissAgentTeamsNotice()
    const { result, rerender } = renderMenu()
    await act(async () => result.current.onAction({ type: 'toggleAgentTeam' }))
    expect(result.current.agentTeamArmed).toBe(true)
    act(() => result.current.disarmAgentTeam())
    expect(result.current.agentTeamArmed).toBe(false)

    act(() => result.current.onAction({ type: 'toggleAgentTeam' }))
    act(() => useSettingsStore.setState({ agentTeamsEnabled: false }))
    rerender()
    expect(result.current.agentTeamArmed).toBe(false)
    expect(result.current.sections[1]!.items[0]!.action).toEqual({ type: 'settings', tab: 'general' })
  })
})

it.each([true, false])('shares the composer with the Android workspace and uses the selected host (local %s)', async local => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  if (local) workspace.projectRoot = '/project'
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const skill = { id: 'review', name: 'review', displayName: 'Review', source: 'user', modelText: '/review', description: 'Review code', kind: 'skill' as const }
  const composer = handlers()
  try {
    const { result } = renderHook(() => useCapabilityMenu({ open: true, cwd: '/project', references: [skill], handlers: composer }))
    await act(async () => {})
    expect(mocks.marketList).not.toHaveBeenCalled()
    expect(connectorsApi.list).toHaveBeenCalledTimes(local ? 0 : 1)
    expect(computerUseApi.getStatus).toHaveBeenCalledTimes(local ? 0 : 1)
    const keys = result.current.sections.flatMap(section => section.items.map(item => item.key))
    expect(keys).toEqual(['skills', 'add-files', 'agent-team', ...(local ? [] : ['computer-use']), 'agents', 'slash-commands'])
    const skills = result.current.sections[0]!.items[0]!
    const all = skills.children!.find(item => item.key === 'skills:all')!
    expect(all.children?.map(row => row.key)).toEqual(['skill:review', 'skills:manage'])
    expect(all.count).toBe(1)
    expect(all.children?.[1]?.action).toEqual({ type: 'settings', tab: 'skills' })
    act(() => result.current.onAction(all.children![0]!.action!))
    expect(composer.onInsertMention).toHaveBeenCalledWith(skill)
    expect(composer.onClose).toHaveBeenCalledOnce()
    expect(useTabStore.getState().tabs).toEqual([])
  } finally {
    current.mockRestore()
  }
})

it.each(['phone', 'lan', 'remote'])('uses the current host’s skills, agent and network settings from the + menu on %s', async device => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  if (device === 'phone') workspace.projectRoot = '/repo'
  workspace.remote = device === 'remote'
  vi.mocked(agentsApi.list).mockResolvedValueOnce({
    activeAgents: [], allAgents: [],
    mobileAgentEditing: { cwd: '/repo', project: true, user: false },
  })
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  try {
    const { result } = renderMenu()
    await act(async () => {})
    const items = result.current.sections.flatMap(section => section.items)
    const allSkills = items.find(row => row.key === 'skills')?.children?.find(row => row.key === 'skills:all')
    const agentList = items.find(row => row.key === 'agents')
    expect(agentList?.count).toBe(0)
    expect(allSkills?.count).toBe(0)
    for (const [page, button] of [
      ['skills', allSkills?.children?.find(row => row.key === 'skills:manage')],
      ['agents', agentList?.children?.find(row => row.key === 'agents:manage')],
    ] as const) {
      expect(button?.label).toMatch(page === 'agents' && device === 'phone' ? /^Manage / : /^View /)
      act(() => result.current.onAction(button!.action!))
      expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
      expect(useUIStore.getState().pendingSettingsTab).toBe(page)
    }
    expect(useTabStore.getState().tabs).toHaveLength(1)
    act(() => result.current.onAction({ type: 'settings', tab: 'network' }))
    expect(useUIStore.getState().pendingSettingsTab).toBe(device === 'phone' ? 'network' : 'agents')
    act(() => result.current.onAction({ type: 'installSkill', id: 'review', name: 'review' }))
    expect(mocks.marketInstall).not.toHaveBeenCalled()
    expect(mocks.marketList).not.toHaveBeenCalled()
  } finally {
    current.mockRestore()
  }
})

it.each([
  { cwd: '/other', project: true, user: false },
  { cwd: '/repo', project: false, user: false },
])('keeps agent settings read-only without a grant for the current project: %j', async mobileAgentEditing => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.projectRoot = '/repo'
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.mocked(agentsApi.list).mockResolvedValueOnce({ activeAgents: [], allAgents: [], mobileAgentEditing })
  try {
    const { result } = renderMenu()
    await act(async () => {})
    const agents = result.current.sections.flatMap(group => group.items).find(item => item.key === 'agents')
    expect(agents?.children?.at(-1)?.label).toMatch(/^View /)
  } finally {
    current.mockRestore()
  }
})

it('drops agent rows and editing rights when the host changes at the same project path', async () => {
  const original = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  const replacement = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  original.projectRoot = '/repo'
  replacement.projectRoot = '/repo'
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(original)
  vi.mocked(agentsApi.list).mockResolvedValueOnce({
    activeAgents: [{ agentType: 'original', source: 'userSettings', isActive: true }], allAgents: [],
    mobileAgentEditing: { cwd: '/repo', project: false, user: true },
  }).mockRejectedValueOnce(new Error('unavailable'))
  try {
    const { result, rerender, composer } = renderMenu()
    const agents = () => result.current.sections.flatMap(group => group.items)
      .find(item => item.key === 'agents')!.children!
    await waitFor(() => expect(agents().at(-1)?.label).toMatch(/^Manage /))
    const originalAction = agents()[0]!.action!
    const dispatch = result.current.onAction
    current.mockReturnValue(replacement)
    act(() => dispatch(originalAction))
    expect(composer.onInsertSlashText).not.toHaveBeenCalled()
    rerender()
    await act(async () => {})
    expect(agents().map(item => item.key)).toEqual(['agents:manage'])
    expect(agents()[0]!.label).toMatch(/^View /)
  } finally {
    current.mockRestore()
  }
})

it.each(['phone', 'lan'])('only saves workflows for the current session and project on %s', async host => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  if (host === 'phone') workspace.projectRoot = '/repo'
  workspace.connected = true
  const sessionId = 'aaaaaaaa-1111-4222-8333-444444444444'
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const composer = handlers()
  useTabStore.setState({
    activeTabId: sessionId, tabs: [{ sessionId, type: 'session', title: 'Project', status: 'idle' }],
  })
  useSessionStore.setState({ activeSessionId: sessionId, sessions: [{
    id: sessionId, title: 'Project', createdAt: '', modifiedAt: '', messageCount: 1,
    projectPath: '/repo', workDir: '/repo', workDirExists: true,
  }] })
  try {
    const initialProps: { sessionId?: string; cwd: string } = { sessionId, cwd: '/repo' }
    const { result, rerender } = renderHook(props => useCapabilityMenu({
      open: true, ...props, references: [], handlers: composer,
    }), { initialProps })
    await act(async () => {})
    const save = () => result.current.sections.flatMap(group => group.items)
      .find(item => item.key === 'workflows')?.children?.find(row => row.key === 'workflows:save')
    expect(save()?.action).toEqual({ type: 'saveWorkflowPanel' })
    const action = save()!.action!
    const dispatch = result.current.onAction
    act(() => dispatch(action))
    expect(composer.onSaveWorkflow).toHaveBeenCalledOnce()

    act(() => useSessionStore.setState({ activeSessionId: null }))
    expect(save()).toBeUndefined()
    act(() => dispatch(action))
    act(() => useSessionStore.setState({ activeSessionId: sessionId }))
    expect(save()?.action).toEqual(action)
    act(() => useTabStore.setState({ activeTabId: null }))
    expect(save()).toBeUndefined()
    act(() => dispatch(action))
    act(() => useTabStore.setState({ activeTabId: sessionId }))
    expect(save()?.action).toEqual(action)
    rerender({ cwd: '/repo' })
    expect(save()).toBeUndefined()
    rerender({ sessionId, cwd: '/other' })
    expect(save()).toBeUndefined()
    workspace.remote = true
    rerender(initialProps)
    expect(save()).toBeUndefined()
    act(() => result.current.onAction(action))
    expect(composer.onSaveWorkflow).toHaveBeenCalledOnce()
    expect(composer.onClose).toHaveBeenCalledOnce()
    await act(async () => {})
  } finally {
    act(() => useSessionStore.setState(useSessionStore.getInitialState(), true))
    current.mockRestore()
  }
})

function connectedCatalog(id: string): { items: ConnectorDto[] } {
  return { items: [{
    id, pluginId: id, packageName: id, version: '1', homepage: '',
    credentialMode: 'shared', platforms: [], supported: true, installed: true, enabled: true,
    connection: 'connected', runtime: 'ready', status: 'ready',
  }] }
}

function renderConnectorMenu() {
  const composer = handlers()
  const { result, rerender } = renderHook(({ open, cwd }) => useCapabilityMenu({
    open, cwd, references: [], handlers: composer,
  }), { initialProps: { open: true, cwd: '/repo' } })
  const rows = (key: string) => result.current.sections.flatMap(section => section.items)
    .find(item => item.key === key)?.children ?? []
  return { result, rerender, rows }
}

it.each(['lan', 'remote'])('drops stale connector status after a failed refresh and recovers on %s', async host => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.remote = host === 'remote'
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const list = vi.mocked(connectorsApi.list)
  list.mockResolvedValueOnce(connectedCatalog('github'))
  try {
    const { result, rerender, rows } = renderConnectorMenu()
    await act(async () => {})
    expect(rows('connectors')[0]).toMatchObject({ key: 'connector:github', status: 'ok' })
    const previous = rows('connectors')[0]!.action!

    rerender({ open: false, cwd: '/repo' })
    list.mockRejectedValueOnce(new Error('offline'))
    vi.mocked(agentsApi.list).mockResolvedValueOnce({
      activeAgents: [{ agentType: 'reviewer', source: 'userSettings', isActive: true }], allAgents: [],
    })
    vi.mocked(workflowsApi.list).mockResolvedValueOnce({
      workflows: [{ name: 'audit', description: 'Review changes', source: 'projectSettings' }],
    })
    await act(async () => rerender({ open: true, cwd: '/repo' }))
    expect(rows('connectors')).toEqual([])
    expect(rows('agents')[0]?.key).toBe('agent:reviewer')
    expect(rows('workflows')[0]?.key).toBe('workflow:projectSettings:audit')
    act(() => result.current.onAction(previous))
    expect(useUIStore.getState().pendingMarketTarget).toBeNull()

    rerender({ open: false, cwd: '/repo' })
    list.mockResolvedValueOnce(connectedCatalog('notion'))
    await act(async () => rerender({ open: true, cwd: '/repo' }))
    expect(rows('connectors').map(row => row.key)).toEqual(['connector:notion', 'connectors:browse'])
    expect(connectorsApi.action).not.toHaveBeenCalled()
    expect(mocks.marketInstall).not.toHaveBeenCalled()
  } finally {
    current.mockRestore()
  }
})

it.each(['reopen', 'project', 'host'])('ignores late connector results after a menu, project or host change (%s)', async change => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const list = vi.mocked(connectorsApi.list)
  list.mockResolvedValueOnce(connectedCatalog('github'))
  try {
    const { rerender, rows } = renderConnectorMenu()
    await act(async () => {})
    expect(rows('connectors')[0]?.key).toBe('connector:github')

    let finish!: (catalog: ReturnType<typeof connectedCatalog>) => void
    list.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    rerender({ open: false, cwd: '/repo' })
    rerender({ open: true, cwd: '/repo' })
    expect(rows('connectors')).toEqual([])

    if (change === 'reopen') rerender({ open: false, cwd: '/repo' })
    if (change === 'host') {
      const next = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      next.remote = true
      current.mockReturnValue(next)
    }
    list.mockResolvedValueOnce(connectedCatalog('notion'))
    await act(async () => rerender({ open: true, cwd: change === 'project' ? '/other' : '/repo' }))
    expect(rows('connectors')[0]?.key).toBe('connector:notion')
    await act(async () => finish(connectedCatalog('feishu')))
    expect(rows('connectors').map(row => row.key)).toEqual(['connector:notion', 'connectors:browse'])
  } finally {
    current.mockRestore()
  }
})

it('opens paired connector summaries with view actions, keeping installation and authentication on the computer', async () => {
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
  const api = vi.mocked(connectorsApi.list)
  api.mockResolvedValueOnce({ items: [{
    id: 'github', pluginId: 'github', packageName: 'github', version: '1', homepage: '',
    credentialMode: 'shared', platforms: [], supported: true, installed: true, enabled: true,
    connection: 'needs-auth', runtime: 'missing', status: 'needs-auth',
  }] })
  try {
    const { result, composer } = renderMenu()
    await act(async () => {})
    const items = result.current.sections.flatMap(group => group.items)
    const connector = items.find(item => item.key === 'connectors')?.children?.find(item => item.key === 'connector:github')
    expect(connector?.button?.label).toBe('View')
    act(() => result.current.onAction(connector!.action!))
    expect(useUIStore.getState().pendingMarketTarget).toEqual({ section: 'connectors', connectorId: 'github' })
    expect(useTabStore.getState().activeTabId).toBe(MARKET_TAB_ID)
    expect(composer.onClose).toHaveBeenCalledOnce()
    expect(mocks.marketInstall).not.toHaveBeenCalled()
  } finally {
    current.mockRestore()
  }
})

it('lean exposes only file attachment and local commands, including after a standard menu', async () => {
  const composer = handlers()
  const { result, rerender } = renderHook(({ lean }) => useCapabilityMenu({ open: true, lean, cwd: '/repo', references: [], handlers: composer }), { initialProps: { lean: false } })
  await waitFor(() => expect(mocks.marketList).toHaveBeenCalled())
  rerender({ lean: true })
  const actions = result.current.sections.flatMap(section => section.items.map(item => item.action?.type))
  expect(actions).toEqual(['attachment', 'slashTrigger'])
  expect(result.current.sections.flatMap(section => section.searchOnly ?? [])).toEqual([])
  act(() => result.current.onAction({ type: 'toggleAgentTeam' }))
  expect(result.current.agentTeamArmed).toBe(false)
  act(() => result.current.onAction({ type: 'insertSlashText', command: 'agent forbidden' }))
  expect(composer.onInsertSlashText).not.toHaveBeenCalled()
})

it('keeps explicit installed skills in lean while blocking plugin mentions', () => {
  const composer = handlers()
  const skill = { id: 'review', name: 'review', displayName: 'Review', source: 'user', modelText: '/review', description: 'Review code', kind: 'skill' as const }
  const plugin = { id: 'browser', name: 'browser', displayName: 'Browser', source: 'plugin', modelText: '/browser', description: 'Browser', kind: 'plugin' as const }
  const { result } = renderHook(() => useCapabilityMenu({ open: true, lean: true, cwd: '/repo', references: [skill, plugin], handlers: composer }))
  expect(result.current.sections.flatMap(section => section.items).find(item => item.key === 'skills')?.children?.find(item => item.key === 'skills:all')?.children).toEqual([
    expect.objectContaining({ action: { type: 'insertMention', reference: skill } }),
  ])
  act(() => result.current.onAction({ type: 'insertMention', reference: skill }))
  expect(composer.onInsertMention).toHaveBeenCalledWith(skill)
  act(() => result.current.onAction({ type: 'insertMention', reference: plugin }))
  expect(composer.onInsertMention).toHaveBeenCalledTimes(1)
})

describe('the Agent mode row', () => {
  const runItems = (result: { current: ReturnType<typeof useCapabilityMenu> }) =>
    result.current.sections.flatMap(section => section.items).map(item => item.key)

  it('changes a draft to lean through the row, and drops an armed Agent Team with a notice', async () => {
    dismissAgentTeamsNotice()
    const onChange = vi.fn()
    const { result } = renderHook(() => useCapabilityMenu({
      open: true, cwd: '/repo', references: [], handlers: handlers(), agentProfile: { value: 'standard', onChange },
    }))
    await act(async () => result.current.onAction({ type: 'toggleAgentTeam' }))
    expect(result.current.agentTeamArmed).toBe(true)

    act(() => result.current.onAction({ type: 'setAgentProfile', profile: 'lean' }))
    expect(onChange).toHaveBeenCalledWith('lean')
    expect(result.current.agentTeamArmed).toBe(false)
    expect(useUIStore.getState().toasts.some(toast => toast.message.includes('Agent Teams'))).toBe(true)
  })

  it('does not announce anything for a switch that dropped nothing, nor re-pick the current mode', async () => {
    const onChange = vi.fn()
    const { result } = renderHook(() => useCapabilityMenu({
      open: true, cwd: '/repo', references: [], handlers: handlers(), agentProfile: { value: 'standard', onChange },
    }))
    await act(async () => result.current.onAction({ type: 'setAgentProfile', profile: 'standard' }))
    expect(onChange).not.toHaveBeenCalled()
    act(() => result.current.onAction({ type: 'setAgentProfile', profile: 'lean' }))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it('shows a locked row that ignores a change, whichever way the action arrives', () => {
    const { result } = renderHook(() => useCapabilityMenu({
      open: true, lean: true, cwd: '/repo', references: [], handlers: handlers(), agentProfile: { value: 'lean' },
    }))
    const row = result.current.sections.flatMap(section => section.items).find(item => item.key === 'agent-profile')!
    expect(row.choice).toMatchObject({ value: 'lean', locked: true })
    expect(() => act(() => result.current.onAction({ type: 'setAgentProfile', profile: 'standard' }))).not.toThrow()
  })

  it('keeps the row in a lean menu while everything lean cannot run leaves it', () => {
    const { result } = renderHook(() => useCapabilityMenu({
      open: true, lean: true, cwd: '/repo', references: [], handlers: handlers(), agentProfile: { value: 'lean', onChange: vi.fn() },
    }))
    const items = runItems(result)
    expect(items).toContain('agent-profile')
    expect(items).toContain('add-files')
    expect(items).toContain('slash-commands')
    for (const gone of ['agent-team', 'computer-use', 'connectors', 'agents', 'workflows']) expect(items).not.toContain(gone)
  })

  it('has no row when the composer offers none', async () => {
    const { result } = renderMenu()
    await waitFor(() => expect(skillChildKeys(result)).toContain('market-skill:excalidraw'))
    expect(runItems(result)).not.toContain('agent-profile')
  })
})
