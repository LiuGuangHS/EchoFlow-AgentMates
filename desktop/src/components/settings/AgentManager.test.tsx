import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const apiListMock = vi.hoisted(() => vi.fn())
const apiCreateMock = vi.hoisted(() => vi.fn())
const apiUpdateMock = vi.hoisted(() => vi.fn())
const apiDeleteMock = vi.hoisted(() => vi.fn())
const apiReloadMock = vi.hoisted(() => vi.fn())
const apiSetOverrideMock = vi.hoisted(() => vi.fn())
const apiClearOverrideMock = vi.hoisted(() => vi.fn())
const recentProjectsMock = vi.hoisted(() => vi.fn())

vi.mock('../../api/agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/agents')>()
  return {
    ...actual,
    agentsApi: {
      list: apiListMock,
      create: apiCreateMock,
      update: apiUpdateMock,
      delete: apiDeleteMock,
      reload: apiReloadMock,
      setOverride: apiSetOverrideMock,
      clearOverride: apiClearOverrideMock,
    },
  }
})

vi.mock('../../api/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/sessions')>()
  return {
    ...actual,
    sessionsApi: {
      ...actual.sessionsApi,
      getRecentProjects: recentProjectsMock,
    },
  }
})

vi.mock('../markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}))

import type { AgentDefinition, AgentListResponse } from '../../api/agents'
import { useAgentStore } from '../../stores/agentStore'
import { useProviderStore } from '../../stores/providerStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useUIStore } from '../../stores/uiStore'
import { t } from '../../i18n'
import { AgentManager } from './AgentManager'
import * as phone from '../../lib/phoneWorkspace'

const EMPTY_RESPONSE = { activeAgents: [], allAgents: [] }

function makeAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    agentType: 'code_reviewer',
    description: 'Review code',
    systemPrompt: 'Review carefully.',
    model: 'opus',
    modelDisplay: 'claude-opus-4-6',
    effort: 'xhigh',
    tools: ['Read'],
    color: 'blue',
    source: 'userSettings',
    baseDir: '/Users/test/.claude/agents',
    target: 'nested/custom-agent-file.md',
    isActive: true,
    editable: true,
    ...overrides,
  }
}

function makeBuiltInAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    agentType: 'Explore',
    description: 'Explore the codebase',
    source: 'built-in',
    baseDir: 'built-in',
    isActive: true,
    // Built-ins are never file-editable; only model and effort can change.
    editable: false,
    overridable: true,
    defaults: { model: 'haiku' },
    model: 'haiku',
    modelDisplay: 'haiku',
    ...overrides,
  }
}

function setProjectSession(cwd?: string) {
  useSessionStore.setState({
    sessions: cwd ? [{
      id: 'session-1',
      title: 'Project',
      createdAt: '',
      modifiedAt: '',
      messageCount: 0,
      projectPath: cwd,
      workDir: cwd,
      workDirExists: true,
    }] : [],
    activeSessionId: cwd ? 'session-1' : null,
  })
}

async function renderManager(response: AgentListResponse = EMPTY_RESPONSE) {
  apiListMock.mockResolvedValue(response)
  render(<AgentManager />)
  await waitFor(() => expect(apiListMock).toHaveBeenCalled())
}

function chooseAgentSelect(label: string, option: string) {
  const select = screen.getByRole('combobox', { name: label })
  const selectedOption = within(select).getByRole('option', { name: option }) as HTMLOptionElement
  fireEvent.change(select, { target: { value: selectedOption.value } })
}

function chooseAgentModel(option: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name: 'Model' }))
  const picker = screen.getByTestId('model-selector-dropdown')
  fireEvent.click(within(picker).getByRole('option', { name: option }))
}

/** The effort track's stops, in order, as the user sees them. */
function openAgentEffort() {
  fireEvent.click(screen.getByRole('button', { name: /^Reasoning effort:/ }))
  const popover = screen.getByTestId('reasoning-effort-popover')
  return within(popover).getAllByTestId('reasoning-effort-stop').map((stop) => stop.getAttribute('title'))
}

function chooseAgentEffort(option: string) {
  const stops = openAgentEffort()
  const slider = screen.getByRole('slider', { name: 'Reasoning effort' })
  const target = stops.indexOf(option)
  expect(target).toBeGreaterThanOrEqual(0)
  const current = Number(slider.getAttribute('aria-valuenow'))
  for (let step = 0; step < Math.abs(target - current); step++) {
    fireEvent.keyDown(slider, { key: target > current ? 'ArrowRight' : 'ArrowLeft' })
  }
  fireEvent.keyDown(slider, { key: 'Escape' })
}

const SAVED_PROVIDERS = [
  {
    id: 'custom-provider',
    presetId: 'custom',
    name: 'Custom Provider',
    apiKey: '',
    baseUrl: 'https://custom.example/anthropic',
    apiFormat: 'anthropic' as const,
    models: { main: 'provider/custom-model', haiku: 'provider/custom-model', sonnet: 'provider/custom-model', opus: 'provider/custom-model' },
  },
  {
    id: 'deepseek-direct',
    presetId: 'deepseek',
    name: 'DeepSeek',
    apiKey: '',
    baseUrl: 'https://api.deepseek.example/anthropic',
    apiFormat: 'anthropic' as const,
    models: { main: 'deepseek-v4-pro', haiku: 'deepseek-v4-flash', sonnet: 'deepseek-v4-pro', opus: 'deepseek-v4-pro' },
  },
  {
    id: 'zhipu',
    presetId: 'zhipuglm',
    name: 'Zhipu',
    apiKey: '',
    baseUrl: 'https://open.bigmodel.example/api/anthropic',
    apiFormat: 'anthropic' as const,
    models: { main: 'glm-5.3', haiku: 'glm-5.3', sonnet: 'glm-5.3', opus: 'glm-5.3' },
  },
]

describe('AgentManager', () => {
  it('uses the phone project and keeps the desktop agent list and detail read-only', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = '/private/project'
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    try {
      setProjectSession()
      const agents = [makeAgent(), makeBuiltInAgent()]
      await renderManager({ activeAgents: agents, allAgents: agents })
      expect(apiListMock).toHaveBeenCalledWith('/private/project')
      expect(await screen.findByText('code_reviewer')).toBeVisible()
      expect(screen.queryByRole('button', { name: /create|edit|delete|override/i })).toBeNull()
      fireEvent.click(screen.getByText('code_reviewer'))
      expect(screen.getByText('Review carefully.')).toBeVisible()
      expect(screen.queryByRole('button', { name: /edit|delete/i })).toBeNull()
      expect(apiReloadMock).not.toHaveBeenCalled()
    } finally {
      host.mockRestore()
    }
  })

  beforeEach(() => {
    vi.resetAllMocks()
    apiReloadMock.mockResolvedValue({
      ok: true,
      session: {
        applied: true,
        commands: 0,
        agents: 1,
        plugins: 0,
        mcpServers: 0,
        errors: 0,
      },
    })
    recentProjectsMock.mockResolvedValue({ projects: [] })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: [
        {
          id: 'provider/custom-model',
          name: 'Provider Custom',
          description: 'Current provider model',
          context: '200k',
        },
        {
          id: 'deepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          description: 'Current provider model',
          context: '200k',
        },
      ],
    })
    setProjectSession('/workspace/project')
    useProviderStore.setState({
      providers: SAVED_PROVIDERS,
      activeId: 'custom-provider',
      hasLoadedProviders: true,
      isLoading: false,
    })
    useAgentStore.setState({
      activeAgents: [],
      allAgents: [],
      availableTools: [],
      isLoading: false,
      isMutating: false,
      error: null,
      mutationError: null,
      mutationWarning: null,
      selectedAgent: null,
      selectedAgentReturnTab: 'agents',
      mobileAgentEditing: undefined,
      requestedCwd: undefined,
      resolvedCwd: undefined,
      isContextStale: false,
    })
  })

  describe('phone agent editing', () => {
    const cwd = '/workspace/project'
    const editing = { cwd, user: true, project: true }
    const projectAgent = makeAgent({
      source: 'projectSettings',
      baseDir: cwd + '/.claude/agents',
      target: cwd + '/.claude/agents/nested/reviewer.md',
    })

    function connect(host: 'local' | 'lan' | 'remote' = 'local') {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      if (host === 'local') workspace.projectRoot = '/workspace'
      workspace.connected = true
      workspace.remote = host === 'remote'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      return workspace
    }

    function fillCreateForm() {
      fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'code_reviewer' } })
      fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Review code' } })
      fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'Review carefully.' } })
    }

    afterEach(() => {
      cleanup()
      useUIStore.setState({ newSessionDraft: null, toasts: [] })
      vi.restoreAllMocks()
    })

    it('keeps desktop actions unavailable while the native workspace is missing', () => {
      vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(null)
      render(<AgentManager />)
      expect(screen.getByRole('alert')).toHaveTextContent('Failed to load agents')
      expect(screen.queryByRole('button', { name: /create|edit|delete|adjust/i })).toBeNull()
      expect(apiListMock).not.toHaveBeenCalled()
    })

    it('uses the restored native draft when opening settings before the composer mounts', async () => {
      const workspace = connect()
      workspace.newDraft = { input: '', attachments: [], workDir: cwd, team: false }
      setProjectSession()
      await renderManager({ ...EMPTY_RESPONSE, mobileAgentEditing: editing })
      expect(apiListMock).toHaveBeenCalledExactlyOnceWith(cwd)
      expect(screen.getByRole('button', { name: 'Create Agent' })).toBeVisible()
    })

    it.each([
      ['local', '/workspace/project'],
      ['lan', 'C:\\Users\\user\\long workspace\\project\\'],
      ['remote', '/home/user/a long workspace/project'],
    ] as const)('reveals the selectable %s working directory under a compact project name', async (host, path) => {
      connect(host)
      setProjectSession(path)
      await renderManager(host === 'local' ? { ...EMPTY_RESPONSE, mobileAgentEditing: editing } : EMPTY_RESPONSE)
      const directory = screen.getByText(path)
      expect(directory).not.toBeVisible()
      const summary = screen.getByText('project', { selector: 'summary' })
      expect(summary).toHaveClass('min-h-11', 'truncate')
      fireEvent.click(summary)
      expect(directory).toBeVisible()
      expect(directory).toHaveClass('select-text', '[overflow-wrap:anywhere]')
      fireEvent.click(summary)
      expect(directory).not.toBeVisible()
      expect(apiListMock).toHaveBeenCalledExactlyOnceWith(path)
      expect(recentProjectsMock).not.toHaveBeenCalled()
      if (host === 'local') expect(screen.getByRole('button', { name: 'Create Agent' })).toBeVisible()

      fireEvent.click(summary)
      await act(async () => setProjectSession('/workspace/next'))
      expect(directory).not.toBeInTheDocument()
      expect(screen.getByText('next', { selector: 'summary' })).toBeVisible()
      expect(screen.getByText('/workspace/next')).not.toBeVisible()
    })

    it.each(['lan', 'remote', 'wrong project', 'disabled'] as const)(
      'keeps %s list and detail read-only even with editable files',
      async (host) => {
        connect(host === 'lan' || host === 'remote' ? host : 'local')
        const agents = [projectAgent, makeBuiltInAgent()]
        const mobileAgentEditing = host === 'wrong project' ? { ...editing, cwd: '/workspace/other' }
          : host === 'disabled' ? { cwd, user: false, project: false } : editing
        await renderManager({ activeAgents: agents, allAgents: agents, mobileAgentEditing })
        expect(screen.queryByRole('button', { name: /create|edit|delete|adjust/i })).toBeNull()
        fireEvent.click(screen.getByText('code_reviewer'))
        expect(screen.queryByRole('button', { name: /edit|delete/i })).toBeNull()
        if (host === 'remote') expect(screen.queryByText('Review carefully.')).toBeNull()
      },
    )

    it('creates only in the granted draft project and selects the exact refreshed file without a reload', async () => {
      connect()
      setProjectSession()
      useUIStore.setState({ newSessionDraft: { workDir: cwd, revision: 1, hasContent: true } })
      const mobileAgentEditing = { ...editing, user: false }
      const refreshed = { ...projectAgent, description: 'Refreshed project file' }
      const other = { ...projectAgent, target: cwd + '/.claude/agents/other.md' }
      apiListMock.mockResolvedValueOnce({ ...EMPTY_RESPONSE, mobileAgentEditing })
        .mockResolvedValueOnce({ activeAgents: [other], allAgents: [other, refreshed], mobileAgentEditing })
      apiCreateMock.mockResolvedValue({ agent: projectAgent })
      render(<AgentManager />)
      fireEvent.click(await screen.findByRole('button', { name: 'Create Agent' }))
      expect(screen.queryByRole('button', { name: 'User' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Project' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByText('Target project: ' + cwd)).toBeVisible()
      expect(screen.queryByTitle(cwd)).toBeNull()
      expect(recentProjectsMock).not.toHaveBeenCalled()
      fillCreateForm()
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(await screen.findByText('Refreshed project file')).toBeVisible()
      expect(apiCreateMock).toHaveBeenCalledExactlyOnceWith({
        scope: 'project', cwd, name: 'code_reviewer', description: 'Review code', systemPrompt: 'Review carefully.',
      })
      expect(apiListMock.mock.calls).toEqual([[cwd], [cwd]])
      expect(apiReloadMock).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
      expect(useUIStore.getState().toasts).toContainEqual(expect.objectContaining({
        type: 'success', message: t('settings.agents.mobileSaved'),
      }))
    })

    it('uses the default phone project for a saved path outside the project picker', async () => {
      connect()
      setProjectSession('/workspace/project/nested')
      await renderManager({ ...EMPTY_RESPONSE, mobileAgentEditing: editing })
      expect(apiListMock).toHaveBeenCalledExactlyOnceWith('/workspace')
      expect(screen.queryByRole('button', { name: 'Create Agent' })).toBeNull()
    })

    it('creates a personal agent with a saved local provider and explicit empty tools', async () => {
      connect()
      useProviderStore.setState({ providers: SAVED_PROVIDERS.map(provider => ({ ...provider, hasApiKey: true })) })
      const created = makeAgent({ tools: [], model: 'glm-5.3', provider: 'zhipu' })
      apiListMock.mockResolvedValueOnce({ ...EMPTY_RESPONSE, mobileAgentEditing: editing })
        .mockResolvedValueOnce({ activeAgents: [created], allAgents: [created], mobileAgentEditing: editing })
      apiCreateMock.mockResolvedValue({ agent: created })
      render(<AgentManager />)
      fireEvent.click(await screen.findByRole('button', { name: 'Create Agent' }))
      fillCreateForm()
      chooseAgentModel(/glm-5\.3/)
      chooseAgentSelect('Tools', 'No tools')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(await screen.findByText('Agent Profile')).toBeVisible()
      expect(apiCreateMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        scope: 'user', cwd, model: 'glm-5.3', provider: 'zhipu', tools: [],
      }))
      expect(apiReloadMock).not.toHaveBeenCalled()
    })

    it('edits a nested target without changing hidden tools, numeric effort or a saved provider, and retries GET only', async () => {
      connect()
      const agent = {
        ...projectAgent, effort: 4096, provider: 'former-provider', model: 'legacy-v2',
        tools: ['Agent(worker, researcher)', 'Read', 'mcp__hidden__lookup'],
      }
      const initial = { activeAgents: [agent], allAgents: [agent], mobileAgentEditing: editing, availableTools: ['Read'] }
      const updated = { ...agent, description: 'Updated' }
      apiListMock.mockResolvedValueOnce(initial)
        .mockRejectedValueOnce(new Error('GET interrupted'))
        .mockResolvedValueOnce({ ...initial, allAgents: [{ ...agent, target: 'other.md' }, updated] })
      apiUpdateMock.mockResolvedValue({ agent: updated })
      render(<AgentManager />)
      const edit = await screen.findByRole('button', { name: 'Edit code_reviewer' })
      expect(edit).toHaveClass('h-11', 'w-11')
      fireEvent.click(edit)
      expect(screen.getByRole('button', { name: 'Project' })).toBeDisabled()
      expect(screen.getByLabelText(/^Name/)).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('legacy-v2')
      expect(screen.getByRole('button', { name: 'Reasoning effort: 4096' })).toBeVisible()
      fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Updated' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(useAgentStore.getState().selectedAgent).toBe(updated))
      expect(apiUpdateMock).toHaveBeenCalledExactlyOnceWith('code_reviewer', expect.objectContaining({
        cwd, scope: 'project', target: agent.target, description: 'Updated', tools: agent.tools,
        effort: 4096, model: 'legacy-v2', provider: 'former-provider',
      }))
      expect(apiListMock.mock.calls).toEqual([[cwd], [cwd], [cwd]])
      expect(apiReloadMock).not.toHaveBeenCalled()
    })

    it('keeps a filtered provider pin and leaves unrecognized options untouched on a personal edit', async () => {
      connect()
      const agent = makeAgent({
        provider: 'custom-provider', model: 'saved-only', effort: 'future-effort', color: 'future-color',
        tools: ['FutureTool', 'Read'],
      })
      const response = {
        activeAgents: [agent], allAgents: [agent], availableTools: ['Read', 'Grep'],
        mobileAgentEditing: { ...editing, project: false },
      }
      apiUpdateMock.mockResolvedValue({ agent })
      await renderManager(response)
      fireEvent.click(screen.getByText('code_reviewer'))
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      expect(screen.queryByRole('button', { name: 'Project' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('saved-only')
      fireEvent.click(screen.getByRole('checkbox', { name: /^Grep/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      const [, payload] = apiUpdateMock.mock.calls[0]!
      expect(payload).toMatchObject({
        scope: 'user', cwd, target: agent.target, provider: 'custom-provider', model: 'saved-only',
        tools: expect.arrayContaining(['Read', 'Grep', 'FutureTool']),
      })
      expect(payload).not.toHaveProperty('color')
      expect(payload).not.toHaveProperty('effort')
    })

    it('keeps inherited tools, no tools and a deliberate reset distinct when editing', async () => {
      connect()
      const agent = makeAgent({ tools: [] })
      apiUpdateMock.mockResolvedValue({ agent })
      await renderManager({ activeAgents: [agent], allAgents: [agent], mobileAgentEditing: editing })
      fireEvent.click(screen.getByRole('button', { name: 'Edit code_reviewer' }))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(apiUpdateMock.mock.calls[0]![1].tools).toEqual([])
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      chooseAgentSelect('Tools', 'All tools')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(apiUpdateMock.mock.calls[1]![1].tools).toBeNull()
      expect(apiReloadMock).not.toHaveBeenCalled()
    })

    it('rechecks the current project before a click from the previous render can write', async () => {
      connect()
      await renderManager({ ...EMPTY_RESPONSE, mobileAgentEditing: editing })
      fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }))
      fillCreateForm()
      const save = screen.getByRole('button', { name: 'Save' })
      await act(async () => {
        setProjectSession('/workspace/next')
        save.click()
      })
      expect(apiCreateMock).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('locks other scopes, missing targets and built-ins, and closes a stale editor on project change', async () => {
      connect()
      const agents = [
        makeAgent(), makeBuiltInAgent(), { ...projectAgent, agentType: 'no-target', target: undefined },
        { ...projectAgent, agentType: 'wrong-project', baseDir: '/workspace/other/.claude/agents' }, projectAgent,
      ]
      apiListMock.mockResolvedValueOnce({
        activeAgents: agents, allAgents: agents, mobileAgentEditing: { ...editing, user: false },
      }).mockResolvedValueOnce({ activeAgents: agents, allAgents: agents })
      render(<AgentManager />)
      await screen.findByText('Explore')
      expect(screen.getAllByRole('button', { name: /^Edit / })).toHaveLength(1)
      expect(screen.queryByRole('button', { name: /delete|adjust/i })).toBeNull()
      fireEvent.click(screen.getByText('Explore'))
      expect(screen.queryByRole('button', { name: /adjust/i })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /back to list/i }))
      fireEvent.click(screen.getByRole('button', { name: 'Edit code_reviewer' }))
      expect(screen.getByRole('dialog')).toBeVisible()
      await act(async () => setProjectSession('/workspace/next'))
      expect(apiListMock).toHaveBeenLastCalledWith('/workspace/next')
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryByRole('button', { name: /create|edit/i })).toBeNull()
      expect(apiUpdateMock).not.toHaveBeenCalled()
    })

    it('does not rebind a late project save to the project opened while it was pending', async () => {
      connect()
      let finish!: (value: { agent: AgentDefinition }) => void
      apiUpdateMock.mockReturnValue(new Promise(resolve => { finish = resolve }))
      apiListMock.mockResolvedValueOnce({
        activeAgents: [projectAgent], allAgents: [projectAgent], mobileAgentEditing: editing,
      }).mockResolvedValue({ ...EMPTY_RESPONSE, mobileAgentEditing: { ...editing, cwd: '/workspace/next' } })
      render(<AgentManager />)
      fireEvent.click(await screen.findByRole('button', { name: 'Edit code_reviewer' }))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await act(async () => setProjectSession('/workspace/next'))
      await act(async () => finish({ agent: projectAgent }))
      fireEvent.click(screen.getByText('next', { selector: 'summary' }))
      expect(screen.getByText('/workspace/next')).toBeVisible()
      expect(screen.queryByText('code_reviewer')).toBeNull()
      expect(useUIStore.getState().toasts).toHaveLength(0)
      expect(apiReloadMock).not.toHaveBeenCalled()
    })
  })

  it('uses the shared project picker even when there is no active project', async () => {
    setProjectSession()
    recentProjectsMock.mockResolvedValue({
      projects: [{
        projectPath: '/workspace/selected',
        realPath: '/workspace/selected',
        projectName: 'Selected Project',
        repoName: 'Selected Project',
        isGit: true,
        sessionCount: 1,
        lastModified: '',
      }],
    })
    await renderManager()

    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    expect(screen.getByRole('button', { name: 'Select a project...' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Select a project...' }).tagName).toBe('BUTTON')
    fireEvent.click(screen.getByRole('button', { name: 'Select a project...' }))
    fireEvent.click(await screen.findByRole('option', { name: /Selected Project/ }))
    expect(screen.getByText('Target project: /workspace/selected')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    const modelPicker = screen.getByTestId('model-selector-dropdown')
    const modelMenuOption = within(modelPicker).getByRole('option', { name: /fable/i })
    expect(modelMenuOption).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Create Agent' })).not.toContainElement(modelPicker)
    expect(modelPicker).toHaveClass('fixed', 'z-[var(--z-dropdown)]')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('heading', { name: 'Create Agent' })).toBeInTheDocument()
    expect(screen.queryByTestId('model-selector-dropdown')).not.toBeInTheDocument()
    expect(screen.getByLabelText('System prompt').parentElement).toHaveTextContent('System prompt*')
  })

  it('keeps the selected project context when creating and editing across projects', async () => {
    const created = makeAgent({
      source: 'projectSettings',
      baseDir: '/workspace/b/.claude/agents',
      target: '/workspace/b/.claude/agents/code_reviewer.md',
    })
    apiListMock
      .mockResolvedValueOnce({ ...EMPTY_RESPONSE, availableTools: ['Read', 'Grep', 'Bash'] })
      .mockResolvedValueOnce({ activeAgents: [created], allAgents: [created], availableTools: ['Read', 'Grep', 'Bash'] })
      .mockResolvedValueOnce({ activeAgents: [created], allAgents: [created] })
    apiCreateMock.mockResolvedValue({ agent: created })
    apiUpdateMock.mockResolvedValue({ agent: created })
    recentProjectsMock.mockResolvedValue({
      projects: [{
        projectPath: '/workspace/b',
        realPath: '/workspace/b',
        projectName: 'Project B',
        repoName: 'Project B',
        isGit: true,
        sessionCount: 1,
        lastModified: '',
      }],
    })
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-a',
          title: 'Project A',
          createdAt: '',
          modifiedAt: '',
          messageCount: 0,
          projectPath: '/workspace/a',
          workDir: '/workspace/a',
          workDirExists: true,
        },
        {
          id: 'session-b',
          title: 'Project B',
          createdAt: '',
          modifiedAt: '',
          messageCount: 0,
          projectPath: '/workspace/b',
          workDir: '/workspace/b',
          workDirExists: true,
        },
      ],
      activeSessionId: 'session-a',
    })

    await renderManager()
    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    fireEvent.click(screen.getByTitle('/workspace/a'))
    fireEvent.click(await screen.findByRole('option', { name: /Project B/ }))
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'code_reviewer' } })
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Review code' } })
    fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'Review carefully.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Agent Profile')).toBeInTheDocument()
    expect(apiListMock).toHaveBeenNthCalledWith(2, '/workspace/b')
    expect(apiReloadMock).toHaveBeenCalledWith('session-b')

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByText('Target project: /workspace/b')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiUpdateMock).toHaveBeenCalledWith(
      'code_reviewer',
      expect.objectContaining({ cwd: '/workspace/b' }),
    ))
    expect(apiListMock).toHaveBeenNthCalledWith(3, '/workspace/b')
  })

  it('creates an underscore slug with a configured provider model and effort, then selects the refreshed agent', async () => {
    const created = makeAgent({
      source: 'projectSettings',
      model: 'provider/custom-model',
      modelDisplay: 'provider/custom-model',
      tools: ['Read', 'Agent(worker, researcher)'],
      color: 'purple',
    })
    apiListMock
      .mockResolvedValueOnce({ ...EMPTY_RESPONSE, availableTools: ['Read', 'Grep', 'Bash'] })
      .mockResolvedValueOnce({
        activeAgents: [created],
        allAgents: [created],
        availableTools: ['Read', 'Grep', 'Bash'],
      })
    apiCreateMock.mockResolvedValue({ agent: created })

    render(<AgentManager />)
    await waitFor(() => expect(useAgentStore.getState().availableTools).toContain('Read'))
    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    expect(screen.getByText('Target project: /workspace/project')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'code_reviewer' } })
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Review code' } })
    fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'Review carefully.' } })
    chooseAgentModel(/provider\/custom-model/)
    chooseAgentEffort('X-High')
    chooseAgentSelect('Tools', 'Custom list')
    fireEvent.click(screen.getByRole('checkbox', { name: /Read/ }))
    fireEvent.change(screen.getByLabelText('Other tool names or permission patterns'), {
      target: { value: 'Agent(worker, researcher), Agent(worker, researcher)' },
    })
    chooseAgentSelect('Color', 'purple')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiCreateMock).toHaveBeenCalledWith({
      scope: 'project',
      cwd: '/workspace/project',
      name: 'code_reviewer',
      description: 'Review code',
      systemPrompt: 'Review carefully.',
      model: 'provider/custom-model',
      provider: 'custom-provider',
      effort: 'xhigh',
      tools: ['Read', 'Agent(worker, researcher)'],
      color: 'purple',
    }))
    expect(apiReloadMock).toHaveBeenCalledWith('session-1')
    expect(await screen.findByText('Agent Profile')).toBeInTheDocument()
    expect(useAgentStore.getState().selectedAgent).toEqual(created)
  })

  it('lets users discover and select built-in tools without memorizing their names', async () => {
    const created = makeAgent({
      tools: ['Read', 'Grep', 'mcp__docs__search', 'Bash(git:*)'],
    })
    apiListMock
      .mockResolvedValueOnce({
        ...EMPTY_RESPONSE,
        availableTools: ['Read', 'Grep', 'Bash', 'Edit'],
      })
      .mockResolvedValueOnce({
        activeAgents: [created],
        allAgents: [created],
        availableTools: ['Read', 'Grep', 'Bash', 'Edit'],
      })
    apiCreateMock.mockResolvedValue({ agent: created })

    render(<AgentManager />)
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }))
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'code_reviewer' } })
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Review code' } })
    fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'Review carefully.' } })
    chooseAgentSelect('Tools', 'Custom list')

    expect(screen.getByText('Built-in tools')).toBeInTheDocument()
    expect(screen.getByText('Read files and directories')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Search tools'), { target: { value: 'search files' } })
    expect(screen.getByRole('checkbox', { name: /Grep/ })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /Edit/ })).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Search tools'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /Read/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Grep/ }))
    fireEvent.change(screen.getByLabelText('Other tool names or permission patterns'), {
      target: { value: 'mcp__docs__search, Bash(git:*)' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: ['Read', 'Grep', 'mcp__docs__search', 'Bash(git:*)'],
      }),
    ))
  })

  it('uses the source project when the active worktree is no longer available', async () => {
    useSessionStore.setState({
      sessions: [{
        id: 'session-1',
        title: 'Removed worktree',
        createdAt: '',
        modifiedAt: '',
        messageCount: 0,
        projectPath: '/workspace/removed-worktree',
        projectRoot: '/workspace/source-project',
        workDir: '/workspace/removed-worktree',
        workDirExists: false,
        workspaceState: 'worktree_removed',
      }],
      activeSessionId: 'session-1',
    })
    await renderManager()

    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Project' }))

    expect(screen.getByText('Target project: /workspace/source-project')).toBeInTheDocument()
  })

  it('focuses the first editable error on each save without moving focus while editing', async () => {
    const user = userEvent.setup()
    await renderManager()
    await user.click(screen.getByRole('button', { name: 'Create Agent' }))
    const save = screen.getByRole('button', { name: 'Save' })
    const name = screen.getByRole('textbox', { name: 'Name' })
    const description = screen.getByRole('textbox', { name: 'Description' })
    const prompt = screen.getByRole('textbox', { name: 'System prompt' })

    await user.click(save)
    expect(screen.getAllByRole('alert')).toHaveLength(3)
    expect(name).toBeInvalid()
    expect(name).toHaveAccessibleDescription(/lowercase/)
    expect(name).toHaveFocus()
    await user.keyboard('reviewer')
    expect(name).toHaveFocus()
    await user.click(save)
    expect(description).toHaveFocus()
    await user.keyboard('Review code')
    await user.click(save)
    expect(prompt).toHaveFocus()
    await user.keyboard('Review carefully.')
    chooseAgentSelect('Tools', 'Custom list')
    await user.click(save)
    expect(screen.getByLabelText('Other tool names or permission patterns')).toHaveFocus()
    expect(apiCreateMock).not.toHaveBeenCalled()
  })

  it('targets the project picker before the name when the project is missing', async () => {
    setProjectSession()
    await renderManager()
    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByRole('button', { name: 'Select a project...' })).toHaveFocus()
    expect(apiCreateMock).not.toHaveBeenCalled()
  })

  it('links the required system prompt to its label and validation message', async () => {
    await renderManager()
    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }))
    const prompt = screen.getByRole('textbox', { name: 'System prompt' })
    expect(prompt).toBeRequired()
    expect(screen.getByText('System prompt', { selector: 'label' })).toHaveAttribute('for', prompt.id)

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(prompt).toHaveAttribute('aria-invalid', 'true')
    expect(prompt).toHaveAccessibleDescription('Enter a system prompt.')
    expect(apiCreateMock).not.toHaveBeenCalled()
  })

  it('rejects names longer than 64 characters before calling the API', async () => {
    await renderManager()
    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }))
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: `a${'b'.repeat(64)}` } })
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Review code' } })
    fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'Review carefully.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.getByText(/1–64 lowercase letters/)).toBeInTheDocument()
    expect(apiCreateMock).not.toHaveBeenCalled()
  })

  it('keeps same-name definitions with different targets independently selectable', async () => {
    const rootAgent = makeAgent({ description: 'Root definition', target: 'code-reviewer.md' })
    const nestedAgent = makeAgent({ description: 'Nested definition', target: 'nested/custom-agent-file.md' })
    await renderManager({
      activeAgents: [rootAgent, nestedAgent],
      allAgents: [rootAgent, nestedAgent],
    })

    expect(screen.getAllByText('code_reviewer')).toHaveLength(2)
    fireEvent.click(screen.getByText('Nested definition').closest('button')!)

    expect(useAgentStore.getState().selectedAgent).toBe(nestedAgent)
    expect(screen.getByText('nested/custom-agent-file.md')).toBeInTheDocument()
  })

  it('distinguishes inherited, disabled, and custom tool access', async () => {
    const inherited = makeAgent({
      agentType: 'all_tools',
      description: 'All tools',
      target: '/agents/all-tools.md',
      tools: undefined,
    })
    const disabled = makeAgent({
      agentType: 'no_tools',
      description: 'No tools',
      target: '/agents/no-tools.md',
      tools: [],
    })
    const custom = makeAgent({
      agentType: 'custom_tools',
      description: 'Custom tools',
      target: '/agents/custom-tools.md',
      tools: ['Read', 'Grep'],
    })
    await renderManager({
      activeAgents: [inherited, disabled, custom],
      allAgents: [inherited, disabled, custom],
    })

    expect(screen.getByText('No tool restriction')).toBeInTheDocument()
    expect(screen.getByText('No tools allowed')).toBeInTheDocument()
    expect(screen.getByText('2 tools')).toBeInTheDocument()

    fireEvent.click(screen.getByText('No tools').closest('button')!)
    expect(screen.getByText('/agents/no-tools.md')).toBeInTheDocument()
    expect(screen.getByText('No tools allowed')).toBeInTheDocument()
  })

  it('sends explicit nulls when an editable agent returns to inherited defaults', async () => {
    const agent = makeAgent()
    const updated = makeAgent({ model: undefined, effort: undefined, tools: undefined, color: undefined })
    apiListMock
      .mockResolvedValueOnce({ activeAgents: [agent], allAgents: [agent] })
      .mockResolvedValueOnce({ activeAgents: [updated], allAgents: [updated] })
    apiUpdateMock.mockResolvedValue({ agent: updated })
    useAgentStore.setState({ selectedAgent: agent, activeAgents: [agent], allAgents: [agent] })

    render(<AgentManager />)
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    chooseAgentModel(/Inherit from parent/)
    chooseAgentEffort('Inherit')
    chooseAgentSelect('Tools', 'All tools')
    chooseAgentSelect('Color', 'Default')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiUpdateMock).toHaveBeenCalledWith('code_reviewer', {
      scope: 'user',
      cwd: '/workspace/project',
      target: 'nested/custom-agent-file.md',
      name: 'code_reviewer',
      description: 'Review code',
      systemPrompt: 'Review carefully.',
      model: null,
      provider: null,
      effort: null,
      tools: null,
      color: null,
    }))
    expect(screen.getAllByText('Inherit').length).toBeGreaterThanOrEqual(2)
  })

  it('pins an Agent to a saved provider and offers only the effort levels its model accepts', async () => {
    const agent = makeAgent({ model: 'opus', effort: undefined })
    apiListMock.mockResolvedValue({ activeAgents: [agent], allAgents: [agent] })
    apiUpdateMock.mockResolvedValue({ agent })
    useAgentStore.setState({ selectedAgent: agent, activeAgents: [agent], allAgents: [agent] })

    render(<AgentManager />)
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    const picker = screen.getByTestId('model-selector-dropdown')
    // Session rows first, then each saved provider; account sign-ins never appear.
    expect(within(picker).getByText('Session provider')).toBeInTheDocument()
    expect(within(picker).getByText('DeepSeek')).toBeInTheDocument()
    fireEvent.click(within(picker).getByRole('option', { name: /glm-5\.3/ }))
    expect(screen.getByRole('button', { name: 'Model' })).toHaveAccessibleName('Model')
    expect(screen.getByTitle(/^Zhipu · glm-5\.3/)).toBeInTheDocument()

    expect(openAgentEffort()).toEqual(['Inherit', 'Low', 'High', 'Max'])
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Reasoning effort' }), { key: 'Escape' })
    chooseAgentEffort('Max')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiUpdateMock).toHaveBeenCalledWith(
      'code_reviewer',
      expect.objectContaining({ model: 'glm-5.3', provider: 'zhipu', effort: 'max' }),
    ))
    expect(screen.queryByTestId('reasoning-effort-popover')).not.toBeInTheDocument()
  })

  it('still offers the session provider\'s own models without pinning a provider', async () => {
    const agent = makeAgent({ model: 'opus', effort: undefined })
    apiListMock.mockResolvedValue({ activeAgents: [agent], allAgents: [agent] })
    apiUpdateMock.mockResolvedValue({ agent })
    useAgentStore.setState({ selectedAgent: agent, activeAgents: [agent], allAgents: [agent] })

    render(<AgentManager />)
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    // Account sign-ins have no saved provider group; their listing stays here.
    chooseAgentModel(/Provider Custom.*Current provider model/)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiUpdateMock).toHaveBeenCalledWith(
      'code_reviewer',
      expect.objectContaining({ model: 'provider/custom-model', provider: null }),
    ))
  })

  it('warns that a project Agent\'s pinned provider exists only on this computer', async () => {
    await renderManager()
    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    expect(screen.queryByText(/exists only on this computer/)).not.toBeInTheDocument()
    chooseAgentModel(/deepseek-v4-flash/)
    expect(screen.getByText(/exists only on this computer/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'User' }))
    expect(screen.queryByText(/exists only on this computer/)).not.toBeInTheDocument()
  })

  it('keeps a deleted provider choice visible instead of falling back to another provider', async () => {
    const agent = makeAgent({ model: 'gone-model', provider: 'deleted-provider', providerName: undefined })
    apiListMock.mockResolvedValue({ activeAgents: [agent], allAgents: [agent] })
    useAgentStore.setState({ selectedAgent: agent, activeAgents: [agent], allAgents: [agent] })

    render(<AgentManager />)
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(1))
    // The profile names the pinned provider even after it was removed.
    expect(screen.getByText(/gone-model · deleted-provider/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    expect(screen.getByTitle(/^deleted-provider · gone-model · .*no longer exists/)).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('no longer exists')
    chooseAgentModel(/Inherit from parent/)
    expect(screen.queryByText(/no longer exists/)).not.toBeInTheDocument()
  })

  it('preserves a saved model ID that the current provider no longer lists', async () => {
    const agent = makeAgent({ model: 'legacy/provider-model' })
    apiListMock.mockResolvedValue({ activeAgents: [agent], allAgents: [agent] })
    apiUpdateMock.mockResolvedValue({ agent })
    useAgentStore.setState({ selectedAgent: agent, activeAgents: [agent], allAgents: [agent] })

    render(<AgentManager />)
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    const picker = screen.getByTestId('model-selector-dropdown')
    expect(within(picker).getByRole('option', { name: /legacy\/provider-model.*not listed by the current provider/i })).toBeInTheDocument()
    fireEvent.click(within(picker).getByRole('option', { name: /legacy\/provider-model/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiUpdateMock).toHaveBeenCalledWith(
      'code_reviewer',
      expect.objectContaining({ model: 'legacy/provider-model' }),
    ))
  })

  it('preserves an explicit empty tools list when editing only the description', async () => {
    const agent = makeAgent({ tools: [] })
    const updated = makeAgent({ tools: [], description: 'Updated review' })
    apiListMock.mockResolvedValue({
      activeAgents: [updated],
      allAgents: [updated],
      availableTools: ['Read'],
    })
    apiUpdateMock.mockResolvedValue({ agent: updated })
    useAgentStore.setState({ selectedAgent: agent, activeAgents: [agent], allAgents: [agent] })

    render(<AgentManager />)
    await waitFor(() => expect(useAgentStore.getState().availableTools).toContain('Read'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('combobox', { name: 'Tools' })).toHaveValue('none')
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Updated review' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiUpdateMock).toHaveBeenCalled())
    expect(apiUpdateMock.mock.calls[0]?.[1]).toMatchObject({
      description: 'Updated review',
      tools: [],
    })
  })

  it('preserves parenthesized tool names with commas when editing only the description', async () => {
    const originalTools = ['Agent(worker, researcher)', 'Read']
    const agent = makeAgent({ tools: originalTools })
    const updated = makeAgent({ tools: originalTools, description: 'Updated review' })
    apiListMock.mockResolvedValue({
      activeAgents: [updated],
      allAgents: [updated],
      availableTools: ['Read'],
    })
    apiUpdateMock.mockResolvedValue({ agent: updated })
    useAgentStore.setState({ selectedAgent: agent, activeAgents: [agent], allAgents: [agent] })

    render(<AgentManager />)
    await waitFor(() => expect(useAgentStore.getState().availableTools).toContain('Read'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('checkbox', { name: /Read/ })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByLabelText('Other tool names or permission patterns')).toHaveValue(
      'Agent(worker, researcher)',
    )
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Updated review' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiUpdateMock).toHaveBeenCalled())
    expect(apiUpdateMock.mock.calls[0]?.[1]).toMatchObject({
      description: 'Updated review',
      tools: originalTools,
    })
  })

  it('preserves a legacy numeric effort when editing another field', async () => {
    const agent = makeAgent({ effort: 7 })
    apiListMock.mockResolvedValue({ activeAgents: [agent], allAgents: [agent] })
    apiUpdateMock.mockResolvedValue({ agent })
    useAgentStore.setState({ selectedAgent: agent, activeAgents: [agent], allAgents: [agent] })

    render(<AgentManager />)
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('button', { name: 'Reasoning effort: 7' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Updated review' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiUpdateMock).toHaveBeenCalled())
    expect(apiUpdateMock.mock.calls[0]?.[1]).toMatchObject({ effort: 7, description: 'Updated review' })
  })

  it('allows a metadata-only edit when the existing system prompt body is empty', async () => {
    const agent = makeAgent({ systemPrompt: '', effort: 'medium' })
    const updated = makeAgent({ systemPrompt: '', effort: 'high' })
    apiListMock.mockResolvedValue({ activeAgents: [updated], allAgents: [updated] })
    apiUpdateMock.mockResolvedValue({ agent: updated })
    useAgentStore.setState({ selectedAgent: agent, activeAgents: [agent], allAgents: [agent] })

    render(<AgentManager />)
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('heading', { level: 2, name: agent.agentType })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const prompt = screen.getByLabelText('System prompt')
    expect(prompt).not.toBeRequired()
    expect(prompt).toHaveValue('')
    expect(prompt.parentElement).not.toHaveTextContent('System prompt*')
    chooseAgentEffort('High')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiUpdateMock).toHaveBeenCalled())
    expect(apiUpdateMock.mock.calls[0]?.[1]).toMatchObject({
      systemPrompt: '',
      effort: 'high',
    })
  })

  it('deletes an editable project agent and returns to the refreshed list', async () => {
    const agent = makeAgent({ source: 'projectSettings' })
    apiListMock
      .mockResolvedValueOnce({ activeAgents: [agent], allAgents: [agent] })
      .mockResolvedValueOnce(EMPTY_RESPONSE)
    apiDeleteMock.mockResolvedValue(undefined)
    useAgentStore.setState({ selectedAgent: agent, activeAgents: [agent], allAgents: [agent] })

    render(<AgentManager />)
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.getByText('File: nested/custom-agent-file.md')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Agent' }))

    await waitFor(() => expect(apiDeleteMock).toHaveBeenCalledWith(
      'code_reviewer',
      'project',
      '/workspace/project',
      'nested/custom-agent-file.md',
    ))
    expect(apiReloadMock).toHaveBeenCalledWith('session-1')
    expect(await screen.findByText('No agents available yet.')).toBeInTheDocument()
    expect(useAgentStore.getState().selectedAgent).toBeNull()
  })

  it('keeps non-user and non-project agents read-only even if the API marks them editable', async () => {
    const agent = makeAgent({ source: 'built-in', editable: true })
    apiListMock.mockResolvedValue({ activeAgents: [agent], allAgents: [agent] })
    useAgentStore.setState({ selectedAgent: agent, activeAgents: [agent], allAgents: [agent] })

    await act(async () => render(<AgentManager />))

    expect(screen.getByText('Read only')).toBeInTheDocument()
    expect(screen.getByText('Configured model')).toBeInTheDocument()
    expect(screen.getByText('Configured effort')).toBeInTheDocument()
    expect(screen.getByText('Runtime may lower or omit this value when the selected model does not support it.')).toBeInTheDocument()
    expect(screen.getByText('opus')).toBeInTheDocument()
    expect(screen.queryByText('Resolved model')).not.toBeInTheDocument()
    expect(screen.queryByText('claude-opus-4-6')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
  })

  it('shows a non-blocking refresh warning with a retry action', async () => {
    const agent = makeAgent()
    await renderManager({ activeAgents: [agent], allAgents: [agent] })

    act(() => useAgentStore.setState({ mutationWarning: 'Refresh unavailable' }))

    expect(screen.getByRole('status')).toHaveTextContent(
      'The change was saved, but the latest agent configuration could not be fully applied.',
    )
    expect(screen.getByRole('status')).not.toHaveTextContent('Refresh unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(2))
    expect(apiReloadMock).toHaveBeenCalledWith('session-1')
  })

  it('keeps the form open and shows a mutation error', async () => {
    apiCreateMock.mockRejectedValue(new Error('Agent already exists'))
    await renderManager()
    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }))
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'reviewer' } })
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Review code' } })
    fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'Review carefully.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to save agent')
    expect(screen.getByRole('alert')).not.toHaveTextContent('Agent already exists')
    expect(apiCreateMock.mock.calls[0]?.[0]).not.toHaveProperty('tools')
    expect(screen.getByRole('dialog', { name: 'Create Agent' })).toBeInTheDocument()
  })

  it('offers edit and delete on the row itself without nesting buttons', async () => {
    const agent = makeAgent()
    await renderManager({ activeAgents: [agent], allAgents: [agent] })

    const editButton = screen.getByRole('button', { name: 'Edit code_reviewer' })
    expect(editButton).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete code_reviewer' })).toBeInTheDocument()

    // The structural assertion is the one that matters: nested buttons still
    // render and still fire in jsdom, so behaviour alone cannot catch them.
    const row = editButton.closest('div.group')
    expect(row).not.toBeNull()
    expect(row!.querySelector('button button')).toBeNull()
  })

  it('keeps the row body clickable now that it is no longer the outer element', async () => {
    const agent = makeAgent()
    await renderManager({ activeAgents: [agent], allAgents: [agent] })

    fireEvent.click(screen.getByText('code_reviewer'))

    expect(await screen.findByRole('button', { name: 'Back to list' })).toBeInTheDocument()
    expect(useAgentStore.getState().selectedAgent?.agentType).toBe('code_reviewer')
  })

  it('deletes straight from the row with that row exact target', async () => {
    const agent = makeAgent({ source: 'projectSettings' })
    apiListMock
      .mockResolvedValueOnce({ activeAgents: [agent], allAgents: [agent] })
      .mockResolvedValueOnce(EMPTY_RESPONSE)
    apiDeleteMock.mockResolvedValue(undefined)

    render(<AgentManager />)
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Delete code_reviewer' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete Agent' }))

    await waitFor(() => expect(apiDeleteMock).toHaveBeenCalledWith(
      'code_reviewer',
      'project',
      '/workspace/project',
      'nested/custom-agent-file.md',
    ))
  })

  it('offers no row actions on sources that can be neither edited nor overridden', async () => {
    const plugin = makeAgent({
      agentType: 'plugin_agent',
      source: 'plugin',
      editable: false,
      target: undefined,
    })
    await renderManager({ activeAgents: [plugin], allAgents: [plugin] })

    expect(screen.queryByRole('button', { name: 'Edit plugin_agent' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete plugin_agent' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Adjust the model/ })).toBeNull()
  })

  it('localizes built-in agent labels and preserves user definitions with matching IDs', async () => {
    const guide = makeBuiltInAgent({ agentType: 'claude-code-guide' })
    const custom = makeAgent({ agentType: guide.agentType, description: 'Custom guide' })
    const status = makeBuiltInAgent({ agentType: 'statusline-setup' })
    const agents = [guide, status, custom]
    await renderManager({ activeAgents: [custom, status], allAgents: agents })

    expect(screen.getByText('CLI and API guide')).toBeInTheDocument()
    expect(screen.getByText('Configures the CLI status line.')).toBeInTheDocument()
    expect(screen.getByText('Custom guide')).toBeInTheDocument()
    expect(screen.getByText(custom.agentType)).toBeInTheDocument()

    fireEvent.click(screen.getByText('CLI and API guide'))
    expect(screen.getByRole('heading', { level: 2, name: 'CLI and API guide' })).toBeVisible()
    expect(screen.getByText('Answers questions about CLI settings, hooks, MCP servers, SDKs and APIs.')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
    fireEvent.click(await screen.findByText('Custom guide'))
    expect(screen.getByRole('heading', { level: 2, name: custom.agentType })).toBeVisible()
    expect(screen.getByText('Custom guide')).toBeVisible()
  })

  it('offers a built-in row model adjustment but never a delete', async () => {
    const builtIn = makeBuiltInAgent()
    await renderManager({ activeAgents: [builtIn], allAgents: [builtIn] })

    expect(
      screen.getByRole('button', { name: 'Adjust the model and effort for Explore' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete Explore' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit Explore' })).toBeNull()
  })

  it('saves and resets an override through the active same-project session without a warning', async () => {
    const shipped = makeBuiltInAgent()
    const overridden = makeBuiltInAgent({
      model: 'deepseek-v4-pro',
      modelDisplay: 'deepseek-v4-pro',
      override: { model: 'deepseek-v4-pro', source: 'userSettings' },
    })
    let listedAgent = shipped
    apiListMock.mockImplementation(async () => ({
      activeAgents: [listedAgent],
      allAgents: [listedAgent],
    }))
    apiSetOverrideMock.mockImplementation(async () => {
      listedAgent = overridden
      return { agent: overridden }
    })
    apiClearOverrideMock.mockImplementation(async () => {
      listedAgent = shipped
      return { agent: shipped }
    })
    apiReloadMock.mockImplementation(async (sessionId: string) => ({
      ok: true,
      session: sessionId === 'running-session'
        ? {
            applied: true,
            commands: 0,
            agents: 1,
            plugins: 0,
            mcpServers: 0,
            // These are shared plugin/hook errors, not an Agent apply result.
            errors: 2,
          }
        : {
            applied: false,
            reason: 'not_running' as const,
            commands: 0,
            agents: 0,
            plugins: 0,
            mcpServers: 0,
            errors: 0,
          },
    }))
    useSessionStore.setState({
      sessions: [
        {
          id: 'stale-session',
          title: 'Older project session',
          createdAt: '',
          modifiedAt: '',
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
        {
          id: 'running-session',
          title: 'Running project session',
          createdAt: '',
          modifiedAt: '',
          messageCount: 1,
          projectPath: '/workspace/project',
          workDir: '/workspace/project',
          workDirExists: true,
        },
      ],
      activeSessionId: 'running-session',
    })

    render(<AgentManager />)
    await waitFor(() => expect(apiListMock).toHaveBeenCalledTimes(1))
    fireEvent.click(
      screen.getByRole('button', { name: 'Adjust the model and effort for Explore' }),
    )
    chooseAgentModel(/deepseek-v4-pro/)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiSetOverrideMock).toHaveBeenCalledWith('Explore', {
      cwd: '/workspace/project',
      model: 'deepseek-v4-pro',
      provider: 'deepseek-direct',
      effort: null,
    }))
    await waitFor(() => expect(apiReloadMock).toHaveBeenCalledWith('running-session'))
    expect(apiReloadMock).not.toHaveBeenCalledWith('stale-session')
    await waitFor(() => expect(useAgentStore.getState()).toMatchObject({
      selectedAgent: overridden,
      mutationWarning: null,
    }))
    expect(screen.queryByText(
      'The change was saved, but the latest agent configuration could not be fully applied.',
    )).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Adjust model' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reset to built-in default' }))

    await waitFor(() => expect(apiReloadMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(useAgentStore.getState()).toMatchObject({
      selectedAgent: shipped,
      mutationWarning: null,
    }))
    expect(screen.queryByText(
      'The change was saved, but the latest agent configuration could not be fully applied.',
    )).toBeNull()
  })

  it('separates the built-in default from inherit and sends null for the default', async () => {
    const builtIn = makeBuiltInAgent()
    await renderManager({ activeAgents: [builtIn], allAgents: [builtIn] })
    apiSetOverrideMock.mockResolvedValue({ agent: builtIn })
    apiListMock.mockResolvedValue({ activeAgents: [builtIn], allAgents: [builtIn] })

    fireEvent.click(
      screen.getByRole('button', { name: 'Adjust the model and effort for Explore' }),
    )

    // Both entries must exist. For Explore the shipped default is haiku while
    // inherit means "follow the main session" — collapsing them would make
    // inherit unreachable, and the default label is read from the server.
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    const modelPicker = screen.getByTestId('model-selector-dropdown')
    expect(within(modelPicker).getByRole('option', { name: /Built-in default \(haiku\)/ })).toBeInTheDocument()
    expect(within(modelPicker).getByRole('option', { name: /Inherit from parent/ })).toBeInTheDocument()
    fireEvent.click(within(modelPicker).getByRole('option', { name: /Built-in default \(haiku\)/ }))

    expect(screen.getByRole('button', { name: 'Reasoning effort: Built-in default' })).toBeInTheDocument()
    chooseAgentEffort('High')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    // `null`, never the literal 'haiku': writing today's default into
    // settings.json would freeze it there forever.
    await waitFor(() => expect(apiSetOverrideMock).toHaveBeenCalledWith('Explore', {
      cwd: '/workspace/project',
      model: null,
      provider: null,
      effort: 'high',
    }))
  })

  it('sends inherit as a real value when the user picks it', async () => {
    const builtIn = makeBuiltInAgent()
    await renderManager({ activeAgents: [builtIn], allAgents: [builtIn] })
    apiSetOverrideMock.mockResolvedValue({ agent: builtIn })
    apiListMock.mockResolvedValue({ activeAgents: [builtIn], allAgents: [builtIn] })

    fireEvent.click(
      screen.getByRole('button', { name: 'Adjust the model and effort for Explore' }),
    )
    chooseAgentModel(/Inherit from parent/)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiSetOverrideMock).toHaveBeenCalledWith('Explore', {
      cwd: '/workspace/project',
      model: 'inherit',
      provider: null,
      effort: null,
    }))
  })

  it('resets a built-in through the server instead of writing the default back', async () => {
    const overridden = makeBuiltInAgent({
      model: 'sonnet',
      modelDisplay: 'sonnet',
      override: { model: 'sonnet', source: 'userSettings' },
    })
    await renderManager({ activeAgents: [overridden], allAgents: [overridden] })
    apiClearOverrideMock.mockResolvedValue({ agent: makeBuiltInAgent() })
    apiListMock.mockResolvedValue({ activeAgents: [overridden], allAgents: [overridden] })

    fireEvent.click(
      screen.getByRole('button', { name: 'Adjust the model and effort for Explore' }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Reset to built-in default' }))

    await waitFor(() => expect(apiClearOverrideMock).toHaveBeenCalledWith(
      'Explore',
      '/workspace/project',
    ))
    // Reset must clear the setting, not write the current default back as a
    // value — that would pin today's default into settings.json permanently.
    expect(apiSetOverrideMock).not.toHaveBeenCalled()
    // A running session caches agent definitions, so the write alone is not
    // enough for the change to take effect.
    expect(apiReloadMock).toHaveBeenCalledWith('session-1')
  })

  it('locks the controls when the override comes from managed settings', async () => {
    const managed = makeBuiltInAgent({
      model: 'opus',
      override: { model: 'opus', source: 'policySettings' },
    })
    await renderManager({ activeAgents: [managed], allAgents: [managed] })

    fireEvent.click(
      screen.getByRole('button', { name: 'Adjust the model and effort for Explore' }),
    )

    expect(screen.getByRole('button', { name: 'Model' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /^Reasoning effort:/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    // Resetting would write to the user file, which cannot win over a policy.
    expect(screen.queryByRole('button', { name: 'Reset to built-in default' })).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent(
      'Set by Managed settings and not editable here.',
    )
  })

  it('warns that a shadowed built-in will not take effect yet', async () => {
    // Editing a built-in that a same-named user agent shadows would look like
    // it worked and change nothing at spawn time.
    const shadowed = makeBuiltInAgent({ overriddenBy: 'userSettings', isActive: false })
    await renderManager({ activeAgents: [], allAgents: [shadowed] })

    fireEvent.click(
      screen.getByRole('button', { name: 'Adjust the model and effort for Explore' }),
    )

    expect(screen.getByRole('status')).toHaveTextContent(
      'An agent of the same name from User is active',
    )
  })

  it('keeps the override modal open when saving fails', async () => {
    const builtIn = makeBuiltInAgent()
    await renderManager({ activeAgents: [builtIn], allAgents: [builtIn] })
    apiSetOverrideMock.mockRejectedValue(new Error('AGENT_CUSTOMIZATION_LOCKED'))

    fireEvent.click(
      screen.getByRole('button', { name: 'Adjust the model and effort for Explore' }),
    )
    chooseAgentModel(/^sonnet/i)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to save the override')
    expect(screen.getByRole('alert')).not.toHaveTextContent('AGENT_CUSTOMIZATION_LOCKED')
    expect(screen.getByRole('dialog', { name: 'Adjust built-in agent' })).toBeInTheDocument()
  })

  it('localizes load failures without exposing raw server errors', async () => {
    useSettingsStore.setState({ locale: 'zh' })
    apiListMock.mockRejectedValue(new Error('HTTP 500: internal agent path leaked'))

    render(<AgentManager />)

    expect(await screen.findByText('加载 Agent 失败')).toBeInTheDocument()
    expect(screen.queryByText(/internal agent path leaked/)).not.toBeInTheDocument()
  })
})
