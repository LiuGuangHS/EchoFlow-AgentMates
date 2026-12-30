import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { endConnection } from '../../api/connectionLifetime'
import * as phone from '../../lib/phoneWorkspace'
import { useSettingsStore } from '../../stores/settingsStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useSkillStore } from '../../stores/skillStore'
import { useUIStore } from '../../stores/uiStore'
import type { SkillMeta } from '../../types/skill'
import { SkillList } from './SkillList'

const fetchSkills = vi.fn()
const fetchSkillDetail = vi.fn()

describe('SkillList', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSettingsStore.setState({ locale: 'en' })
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
    useSkillStore.setState({
      skills: [],
      selectedSkill: null,
      selectedSkillReturnTab: 'skills',
      isLoading: false,
      isDetailLoading: false,
      error: null,
      fetchSkills,
      fetchSkillDetail,
      clearSelection: vi.fn(),
    })
  })

  it('renders browser summary and grouped skill cards', () => {
    useSkillStore.setState({
      skills: [
        {
          name: 'alpha',
          displayName: 'Alpha Skill',
          description: 'First skill description',
          source: 'user',
          userInvocable: true,
          version: '1.0.0',
          contentLength: 400,
          hasDirectory: true,
        },
        {
          name: 'beta',
          description: 'Second skill description',
          source: 'project',
          userInvocable: false,
          contentLength: 200,
          hasDirectory: true,
        },
        {
          name: 'telegram:access',
          displayName: 'Telegram Access',
          description: 'Plugin-provided access workflow',
          source: 'plugin',
          pluginName: 'telegram',
          userInvocable: true,
          contentLength: 280,
          hasDirectory: true,
        },
      ],
    })

    render(<SkillList />)

    // The host page head names the browser; the list opens on search and its
    // numbers rather than a second title block.
    expect(screen.queryByText('Browse installed skills')).not.toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: 'Search skills' })).toBeInTheDocument()
    expect(screen.getByText('Total skills')).toBeInTheDocument()
    expect(screen.getByText('Alpha Skill')).toBeInTheDocument()
    expect(screen.getByText('Second skill description')).toBeInTheDocument()
    expect(screen.getAllByText('Plugin').length).toBeGreaterThan(0)
    expect(screen.getByText('Telegram Access')).toBeInTheDocument()
  })

  it('filters installed skills locally by keyword and clears the search', () => {
    useSkillStore.setState({
      skills: [
        {
          name: 'alpha',
          displayName: 'Alpha Skill',
          description: 'First skill description',
          source: 'user',
          userInvocable: true,
          contentLength: 400,
          hasDirectory: true,
        },
        {
          name: 'telegram:access',
          displayName: 'Telegram Access',
          description: 'Plugin-provided access workflow',
          source: 'plugin',
          pluginName: 'telegram',
          userInvocable: true,
          contentLength: 280,
          hasDirectory: true,
        },
      ],
    })

    render(<SkillList />)

    const searchInput = screen.getByPlaceholderText('Search skills by name, description, or source...')
    fireEvent.change(searchInput, { target: { value: 'telegram' } })

    expect(screen.getByText('Telegram Access')).toBeInTheDocument()
    expect(screen.queryByText('Alpha Skill')).not.toBeInTheDocument()
    expect(screen.getByText('1 of 2 skills match')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Clear skill search'))

    expect(screen.getByText('Telegram Access')).toBeInTheDocument()
    expect(screen.getByText('Alpha Skill')).toBeInTheDocument()
  })

  it('uses the active session workDir for project-scoped skills', () => {
    render(<SkillList />)

    expect(fetchSkills).toHaveBeenCalledWith('/workspace/project')
  })

  it('installed skill version searches the recorded release and keeps the same-name project version independent', () => {
    const common = {
      name: 'demo', description: 'Workflow', version: '0.7', hasDirectory: true,
      userInvocable: true, contentLength: 40, rootFlavor: 'claude' as const,
    }
    useSkillStore.setState({ skills: [
      { ...common, source: 'user', displayName: 'Local copy', installedVersion: '1.3' },
      { ...common, source: 'project', displayName: 'Project copy' },
    ] })
    render(<SkillList />)
    expect(screen.getByRole('button', { name: /Local copy/ })).toHaveTextContent('v1.3')
    expect(screen.getByRole('button', { name: /Project copy/ })).toHaveTextContent('v0.7')
    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: '1.3' } })
    expect(screen.getByText('Local copy')).toBeInTheDocument()
    expect(screen.queryByText('Project copy')).toBeNull()
    fireEvent.change(search, { target: { value: '0.7' } })
    expect(screen.queryByText('Local copy')).toBeNull()
    expect(screen.getByText('Project copy')).toBeInTheDocument()
  })

  it('installed skill version leaves old protocol rows readable without filling in an unknown market version', () => {
    const common = {
      source: 'user' as const, description: 'Workflow', version: '0.7',
      userInvocable: true, contentLength: 40, hasDirectory: true,
    }
    useSkillStore.setState({ skills: [
      { ...common, name: 'legacy' },
      { ...common, name: 'unversioned', rootFlavor: 'claude', installedVersion: null },
    ] })
    render(<SkillList compact />)
    expect(screen.getByRole('button', { name: /legacy/ })).toHaveTextContent('v0.7')
    const unversioned = screen.getByRole('button', { name: /unversioned/ })
    expect(unversioned).toHaveTextContent('Unknown version')
    expect(unversioned).not.toHaveTextContent('v0.7')
  })

  it('flags skills from the cross-client .agents directory', () => {
    useSkillStore.setState({
      skills: [
        {
          name: 'native',
          displayName: 'Native Skill',
          description: 'Lives in .claude/skills',
          source: 'user',
          rootFlavor: 'claude',
          userInvocable: true,
          contentLength: 400,
          hasDirectory: true,
        },
        {
          name: 'shared',
          displayName: 'Shared Skill',
          description: 'Lives in .agents/skills',
          source: 'user',
          rootFlavor: 'agents',
          userInvocable: true,
          contentLength: 400,
          hasDirectory: true,
        },
      ],
    })

    render(<SkillList />)

    // Only the `.agents` entry is badged — badging `.claude` would put a label
    // on every skill an existing user already has.
    const badges = screen.getAllByText('.agents')
    expect(badges).toHaveLength(1)
    expect(screen.getByRole('button', { name: /Shared Skill/ })).toContainElement(badges[0]!)
  })

  it('tells a repository-supplied .agents skill apart from one in the home directory', () => {
    // The same badge covers both scopes, so a hint that always names
    // ~/.agents/skills would describe a skill that shipped with the repository
    // as though the user had installed it themselves.
    useSkillStore.setState({
      skills: [
        {
          name: 'mine',
          displayName: 'Home Skill',
          description: 'Installed by another tool under $HOME',
          source: 'user',
          rootFlavor: 'agents',
          userInvocable: true,
          contentLength: 400,
          hasDirectory: true,
        },
        {
          name: 'theirs',
          displayName: 'Repo Skill',
          description: 'Shipped inside the checked-out project',
          source: 'project',
          rootFlavor: 'agents',
          userInvocable: true,
          contentLength: 400,
          hasDirectory: true,
        },
      ],
    })

    render(<SkillList />)

    const hintOf = (name: RegExp) =>
      screen.getByRole('button', { name }).querySelector('[title]')?.getAttribute('title') ?? ''

    expect(hintOf(/Home Skill/)).toContain('~/.agents/skills/')
    expect(hintOf(/Repo Skill/)).not.toContain('~/.agents/skills/')
    expect(hintOf(/Repo Skill/)).toMatch(/project/i)
  })

  it('leaves skills without a rootFlavor unbadged', () => {
    // Older servers omit the field entirely; the list must not break or
    // mislabel them.
    useSkillStore.setState({
      skills: [
        {
          name: 'legacy',
          displayName: 'Legacy Skill',
          description: 'Server predating rootFlavor',
          source: 'user',
          userInvocable: true,
          contentLength: 400,
          hasDirectory: true,
        },
      ],
    })

    render(<SkillList />)

    expect(screen.getByText('Legacy Skill')).toBeInTheDocument()
    expect(screen.queryByText('.agents')).not.toBeInTheDocument()
  })
})

describe('phone skill list', () => {
  const root = '/app/project'
  const draft = { workDir: root + '/draft', revision: 1, hasContent: false }
  const session = {
    id: 'active', title: 'Active', createdAt: '', modifiedAt: '', messageCount: 1,
    projectPath: root, workDir: root + '/A & B', workDirExists: true,
  }
  const skill: SkillMeta = {
    name: 'review', source: 'user', rootFlavor: 'claude', description: 'Review code',
    version: '0.7', installedVersion: '1.3', userInvocable: true, contentLength: 12, hasDirectory: true,
  }

  function connect() {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    workspace.projectRoot = root
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
    vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
    const request = vi.spyOn(workspace, 'request').mockRejectedValue(new Error('Unexpected request'))
    const requests = () => request.mock.calls.map(([method, path]) => {
      const url = new URL(path, 'http://fixture')
      return [method, url.pathname, Object.fromEntries(url.searchParams)]
    })
    return { workspace, request, requests }
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected browser fetch')))
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    useSettingsStore.setState({ locale: 'en' })
    useSkillStore.setState(useSkillStore.getInitialState(), true)
    useSessionStore.setState({ activeSessionId: null, sessions: [] })
    useUIStore.setState({ newSessionDraft: null, pendingSettingsTab: null })
  })

  afterEach(() => {
    cleanup()
    useSkillStore.setState(useSkillStore.getInitialState(), true)
    useSessionStore.setState(useSessionStore.getInitialState(), true)
    useUIStore.setState(useUIStore.getInitialState(), true)
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['no local root', 'disconnected', 'returning to plugins'])('hides cached rows and skips reads when %s', async state => {
    const { workspace, request } = connect()
    if (state === 'no local root') workspace.projectRoot = undefined
    if (state === 'disconnected') {
      vi.mocked(phone.getPhoneWorkspace).mockReturnValue(null)
      vi.mocked(phone.getPhoneTransport).mockReturnValue(null)
    }
    if (state === 'returning to plugins') useUIStore.setState({ pendingSettingsTab: 'plugins' })
    useSkillStore.setState({ skills: [skill], skillsContext: root })
    await act(async () => { render(<SkillList />) })
    expect(request).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(screen.queryByText(skill.name)).toBeNull()
  })

  it('reads the session before the draft and refreshes an empty draft without desktop setup hints', async () => {
    const { request, requests } = connect()
    useSessionStore.setState({ activeSessionId: session.id, sessions: [session] })
    useUIStore.setState({ newSessionDraft: draft })
    request.mockResolvedValueOnce(Response.json({ skills: [skill, { ...skill, name: 'missing', hasDirectory: false }] }))
      .mockResolvedValueOnce(Response.json({ skills: [] }))
      .mockResolvedValueOnce(Response.json({ skills: [{ ...skill, name: 'draft-only' }] }))
    render(<SkillList compact />)
    expect(await screen.findByRole('button', { name: /missing/ })).toBeDisabled()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '1.3' } })
    expect(screen.getByRole('button', { name: /review/ })).toHaveTextContent('v1.3')
    act(() => useSessionStore.setState({ sessions: [{ ...session, workDirExists: false }] }))
    expect(await screen.findByText('No skills installed')).toBeInTheDocument()
    expect(screen.queryByText(/~\//)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('draft-only')).toBeInTheDocument()
    expect(screen.getByRole('searchbox')).toHaveValue('')
    expect(requests()).toEqual([
      ['GET', '/api/skills', { cwd: session.workDir }],
      ['GET', '/api/skills', { cwd: draft.workDir }],
      ['GET', '/api/skills', { cwd: draft.workDir }],
    ])
  })

  it.each(['/outside', root + '/nested/project'])('scopes list and detail retries to the local root for %s', async workDir => {
    const { request, requests } = connect()
    useUIStore.setState({ newSessionDraft: { ...draft, workDir } })
    request.mockRejectedValueOnce(new Error('List unavailable'))
      .mockResolvedValueOnce(Response.json({ skills: [skill] }))
      .mockRejectedValueOnce(new Error('Skill unavailable'))
      .mockResolvedValueOnce(Response.json({ detail: { meta: skill, files: [], tree: [], skillRoot: root } }))
    render(<SkillList />)
    expect(await screen.findByRole('alert')).toHaveTextContent('List unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    fireEvent.click(await screen.findByRole('button', { name: /review/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Skill unavailable')
    expect(screen.getByRole('button', { name: /review/ })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(useSkillStore.getState().selectedSkill?.meta).toEqual(skill))
    const list = ['GET', '/api/skills', { cwd: root }]
    const detail = ['GET', '/api/skills/detail', { source: 'user', name: skill.name, cwd: root }]
    expect(requests()).toEqual([list, list, detail, detail])
  })

  it.each(['back', 'unmount', 'swap host'])('discards a late detail on %s', async action => {
    const { request, requests } = connect()
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    request.mockResolvedValueOnce(Response.json({ skills: [skill] }))
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(Response.json({ skills: [{ ...skill, name: 'new-host' }] }))
    const view = render(<SkillList />)
    fireEvent.click(await screen.findByRole('button', { name: /review/ }))
    try {
      if (action === 'back') fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
      if (action === 'unmount') view.unmount()
      if (action === 'swap host') act(() => endConnection())
    } finally {
      await act(async () => finish(Response.json({ detail: { meta: skill, files: [], tree: [], skillRoot: root } })))
    }
    expect(useSkillStore.getState().selectedSkill).toBeNull()
    expect(useSkillStore.getState().isDetailLoading).toBe(false)
    if (action === 'back') expect(screen.getByRole('button', { name: /review/ })).toBeEnabled()
    if (action === 'swap host') expect(await screen.findByText('new-host')).toBeInTheDocument()
    const list = ['GET', '/api/skills', { cwd: root }]
    const detail = ['GET', '/api/skills/detail', { source: 'user', name: skill.name, cwd: root }]
    expect(requests()).toEqual(action === 'swap host' ? [list, detail, list] : [list, detail])
  })
})
