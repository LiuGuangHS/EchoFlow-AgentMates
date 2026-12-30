import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom'

const { sessionsApiMock, skillsApiMock } = vi.hoisted(() => ({
  sessionsApiMock: {
    getInspection: vi.fn(),
  },
  skillsApiMock: {
    list: vi.fn(),
  },
}))

vi.mock('../../api/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/sessions')>()
  return {
    ...actual,
    sessionsApi: {
      getInspection: sessionsApiMock.getInspection,
    },
  }
})

vi.mock('../../api/skills', () => ({
  skillsApi: {
    list: skillsApiMock.list,
  },
}))

import { LocalSlashCommandPanel } from './LocalSlashCommandPanel'
import * as phone from '../../lib/phoneWorkspace'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTabStore, SETTINGS_TAB_ID } from '../../stores/tabStore'
import { useUIStore } from '../../stores/uiStore'
import { useSkillStore } from '../../stores/skillStore'
import type { SessionContextSnapshot, SessionInspectionResponse } from '../../api/sessions'

const baseContext: SessionContextSnapshot = {
  categories: [
    {
      name: 'memory',
      tokens: 120,
      color: '#14b8a6',
    },
  ],
  totalTokens: 120,
  maxTokens: 200000,
  rawMaxTokens: 200000,
  percentage: 0.06,
  gridRows: [],
  model: 'Claude Test',
  memoryFiles: [],
  mcpTools: [],
  agents: [],
  messageBreakdown: {
    toolCallTokens: 0,
    toolResultTokens: 0,
    attachmentTokens: 0,
    assistantMessageTokens: 0,
    userMessageTokens: 0,
    toolCallsByType: [],
    attachmentsByType: [],
  },
}

const baseInspection: SessionInspectionResponse = {
  active: true,
  status: {
    sessionId: 'session-1',
    workDir: '/workspace/demo',
    permissionMode: 'default',
    model: 'Claude Test',
    tools: [],
    mcpServers: [],
  },
}

function inspectionWithContext(context: SessionContextSnapshot): SessionInspectionResponse {
  return { ...baseInspection, context }
}

describe('LocalSlashCommandPanel', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    sessionsApiMock.getInspection.mockReset()
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState(useTabStore.getInitialState(), true)
    useUIStore.setState({
      pendingMemoryPath: null,
      pendingSettingsTab: null,
    })
    useSkillStore.setState({
      skills: [],
      selectedSkill: null,
      selectedSkillReturnTab: 'skills',
      isLoading: false,
      isDetailLoading: false,
      error: null,
      fetchSkills: vi.fn(),
      fetchSkillDetail: vi.fn().mockResolvedValue(undefined),
      clearSelection: vi.fn(),
    })
  })

  it('loads status independently of historical usage and context', async () => {
    const usageError = 'Transcript inspection contains records above the semantic read limit'
    sessionsApiMock.getInspection
      .mockResolvedValueOnce({
        ...baseInspection,
        status: { ...baseInspection.status, contextWindow: 1_000_000 },
      })
      .mockResolvedValueOnce({ ...baseInspection, active: false, errors: { usage: usageError } })
      .mockResolvedValueOnce({ ...baseInspection, active: false, contextEstimate: baseContext })

    render(<LocalSlashCommandPanel command="status" sessionId="session-1" onClose={vi.fn()} />)

    expect(await screen.findByText('Claude Test')).toBeInTheDocument()
    expect(sessionsApiMock.getInspection).toHaveBeenCalledExactlyOnceWith('session-1', {
      statusOnly: true,
      signal: expect.any(AbortSignal),
    })
    expect(screen.getByText('Context window: 1,000,000')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Usage' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(usageError)
    expect(sessionsApiMock.getInspection).toHaveBeenNthCalledWith(2, 'session-1', {
      includeContext: false,
      signal: expect.any(AbortSignal),
    })

    fireEvent.click(screen.getByRole('tab', { name: 'Context' }))
    expect(await screen.findByText('Memory files')).toBeInTheDocument()
    expect(sessionsApiMock.getInspection).toHaveBeenNthCalledWith(3, 'session-1', {
      includeContext: true,
      contextOnly: true,
      timeout: 45_000,
      signal: expect.any(AbortSignal),
    })

    fireEvent.click(screen.getByRole('tab', { name: 'Status' }))
    expect(screen.getByText('Context window: 1,000,000')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(sessionsApiMock.getInspection).toHaveBeenCalledTimes(3)
  })

  describe('session cost provenance', () => {
    const model = {
      model: 'legacy', displayName: 'Legacy', inputTokens: 1, outputTokens: 0,
      cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0,
      contextWindow: 0, maxOutputTokens: 0, costUSD: 0.0002, costDisplay: '$0.0002',
    }
    const usage = {
      source: 'transcript', totalCostUSD: model.costUSD, costDisplay: model.costDisplay,
      hasUnknownModelCost: false, totalAPIDuration: 0, totalDuration: 0,
      totalLinesAdded: 0, totalLinesRemoved: 0, totalInputTokens: 1, totalOutputTokens: 0,
      totalCacheReadInputTokens: 0, totalCacheCreationInputTokens: 0, totalWebSearchRequests: 0,
      models: [model],
    }

    it('keeps known legacy session and model prices labelled as estimates', async () => {
      sessionsApiMock.getInspection.mockResolvedValueOnce({ ...baseInspection, usage })
      render(<LocalSlashCommandPanel command="cost" sessionId="session-1" onClose={vi.fn()} />)

      expect(await screen.findByText('Legacy')).toBeVisible()
      expect(screen.getAllByText(/Estimated cost/)).toHaveLength(2)
      expect(screen.getAllByText(/\$0\.0002/)).toHaveLength(2)
    })

    it('hides ambiguous totals and legacy model charges but keeps identified prices', async () => {
      useSettingsStore.setState({ locale: 'zh' })
      sessionsApiMock.getInspection.mockResolvedValueOnce({
        ...baseInspection,
        usage: {
          ...usage, hasUnknownModelCost: true, totalInputTokens: 4, totalCostUSD: 99.99, costDisplay: '$99.99',
          models: [
            { ...model, costUSD: 88.88, costDisplay: '$88.88' },
            { ...model, model: 'unpriced', displayName: 'Unpriced', costUSD: 11.1098, costDisplay: 'n/a' },
            { ...model, model: 'free', displayName: 'Free', costUSD: 0, costDisplay: '0 USD', costKind: 'reported' },
            { ...model, model: 'priced', displayName: 'Priced', costKind: 'estimate' },
          ],
        },
      })
      const { container } = render(<LocalSlashCommandPanel command="cost" sessionId="session-1" onClose={vi.fn()} />)

      expect(await screen.findByText('Legacy')).toBeVisible()
      expect(container).not.toHaveTextContent(/99\.99|88\.88|11\.1098/)
      expect(container).toHaveTextContent(/价格未知|报价未知/)
      expect(container).toHaveTextContent(/Free.*服务商回报费用.*0 USD/)
      expect(container).toHaveTextContent(/Priced.*估算成本.*\$0\.0002/)
    })

    it('keeps zero-token reported currencies when the context tab supplies token counts', async () => {
      const apiUsage = { input_tokens: 321, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
      sessionsApiMock.getInspection
        .mockResolvedValueOnce(inspectionWithContext({ ...baseContext, apiUsage }))
        .mockResolvedValueOnce({
          ...baseInspection,
          usage: {
            ...usage, totalInputTokens: 0, totalCostUSD: 0.2, costDisplay: '0.2 USD + 2 JPY', costKind: 'reported',
            models: [],
          },
        })
      render(<LocalSlashCommandPanel command="context" sessionId="session-1" onClose={vi.fn()} />)
      await screen.findByText('Memory files')
      fireEvent.click(screen.getByRole('tab', { name: 'Usage' }))

      expect(await screen.findByText('0.2 USD + 2 JPY')).toBeVisible()
      expect(screen.getAllByText('321')[0]).toBeVisible()
      expect(screen.queryByText('Estimated cost')).not.toBeInTheDocument()
    })
  })

  it('discards in-flight inspection results when switching tabs or sessions', async () => {
    let resolveOldUsage!: (value: SessionInspectionResponse) => void
    let resolveOldContext!: (value: SessionInspectionResponse) => void
    sessionsApiMock.getInspection
      .mockReturnValueOnce(new Promise<SessionInspectionResponse>(resolve => { resolveOldUsage = resolve }))
      .mockReturnValueOnce(new Promise<SessionInspectionResponse>(resolve => { resolveOldContext = resolve }))
      .mockResolvedValueOnce({
        ...baseInspection,
        status: { ...baseInspection.status, sessionId: 'session-2' },
        errors: { usage: 'Current usage message' },
      })

    const onClose = vi.fn()
    const { rerender } = render(<LocalSlashCommandPanel command="cost" sessionId="session-1" onClose={onClose} />)
    expect(sessionsApiMock.getInspection).toHaveBeenCalledExactlyOnceWith('session-1', {
      includeContext: false,
      signal: expect.any(AbortSignal),
    })
    const usageSignal = sessionsApiMock.getInspection.mock.calls[0]?.[1].signal

    fireEvent.click(screen.getByRole('tab', { name: 'Context' }))
    expect(usageSignal.aborted).toBe(true)
    expect(sessionsApiMock.getInspection).toHaveBeenCalledTimes(2)
    const contextSignal = sessionsApiMock.getInspection.mock.calls[1]?.[1].signal

    rerender(<LocalSlashCommandPanel command="cost" sessionId="session-2" onClose={onClose} />)
    expect(contextSignal.aborted).toBe(true)
    expect(await screen.findByRole('alert')).toHaveTextContent('Current usage message')
    expect(sessionsApiMock.getInspection).toHaveBeenNthCalledWith(3, 'session-2', {
      includeContext: false,
      signal: expect.any(AbortSignal),
    })

    await act(async () => {
      resolveOldUsage({ ...baseInspection, errors: { usage: 'Stale usage message' } })
      resolveOldContext(inspectionWithContext(baseContext))
    })
    expect(screen.getByRole('alert')).toHaveTextContent('Current usage message')
    expect(screen.queryByText('Memory files')).not.toBeInTheDocument()
  })

  it.each([true, false])('links phone context to memory only on a device with memory access (local=%s)', async local => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (local) workspace.projectRoot = '/app/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    sessionsApiMock.getInspection.mockResolvedValueOnce(inspectionWithContext({
      ...baseContext,
      memoryFiles: local ? [] : [{ path: '/repo/MEMORY.md', type: 'project', tokens: 12 }],
    }))

    render(<LocalSlashCommandPanel command="context" sessionId="session-1" onClose={vi.fn()} />)

    expect(await screen.findByText(local ? 'No memory files are loaded in this session.' : 'MEMORY.md')).toBeVisible()
    const openMemory = screen.queryByRole('button', { name: 'Open Memory' })
    if (local) {
      fireEvent.click(openMemory!)
      expect(useUIStore.getState().pendingSettingsTab).toBe('memory')
    } else {
      expect(openMemory).toBeNull()
    }
  })

  it('shows loaded memory files and opens the selected project memory in settings', async () => {
    sessionsApiMock.getInspection.mockResolvedValue(inspectionWithContext({
      ...baseContext,
      memoryFiles: [
        {
          path: '/Users/test/.claude/projects/demo/memory/MEMORY.md',
          type: 'project',
          tokens: 4321,
        },
        {
          path: '/Users/test/.claude/projects/demo/memory/feedback/reuse.md',
          type: 'feedback',
          tokens: 98,
        },
      ],
    }))

    render(
      <LocalSlashCommandPanel
        command="context"
        sessionId="session-1"
        onClose={vi.fn()}
      />,
    )

    expect(await screen.findByText('Memory files')).toBeInTheDocument()
    expect(sessionsApiMock.getInspection).toHaveBeenCalledExactlyOnceWith('session-1', {
      includeContext: true,
      contextOnly: true,
      timeout: 45_000,
      signal: expect.any(AbortSignal),
    })
    expect(screen.getByText('MEMORY.md')).toBeInTheDocument()
    expect(screen.getByText('/Users/test/.claude/projects/demo/memory/MEMORY.md')).toBeInTheDocument()
    expect(screen.getByText('feedback')).toBeInTheDocument()
    expect(screen.getByText('4,321 tokens')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open Memory' }))

    await waitFor(() => {
      expect(useUIStore.getState().pendingSettingsTab).toBe('memory')
      expect(useUIStore.getState().pendingMemoryPath).toBe('/Users/test/.claude/projects/demo/memory/MEMORY.md')
      expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    })
  })

  it('keeps the memory settings entry available when no memory files are loaded', async () => {
    sessionsApiMock.getInspection.mockResolvedValue(inspectionWithContext({
      ...baseContext,
      memoryFiles: [],
    }))

    render(
      <LocalSlashCommandPanel
        command="context"
        sessionId="session-1"
        onClose={vi.fn()}
      />,
    )

    expect(await screen.findByText('No memory files are loaded in this session.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open Memory' }))

    await waitFor(() => {
      expect(useUIStore.getState().pendingSettingsTab).toBe('memory')
      expect(useUIStore.getState().pendingMemoryPath).toBeNull()
      expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    })
  })

  it('opens skill details in the unified Skill Center', async () => {
    const onClose = vi.fn()
    const fetchSkillDetail = vi.fn().mockResolvedValue(undefined)
    useSkillStore.setState({ fetchSkillDetail })
    skillsApiMock.list.mockResolvedValue({
      skills: [{
        name: 'ppt-generator',
        displayName: 'PPT Generator',
        description: 'Create slide decks.',
        source: 'user',
        userInvocable: true,
        contentLength: 100,
        hasDirectory: true,
      }],
    })

    render(
      <LocalSlashCommandPanel
        command="skills"
        cwd="/workspace/demo"
        onClose={onClose}
      />,
    )

    fireEvent.click(await screen.findByText('/ppt-generator'))

    await waitFor(() => {
      expect(fetchSkillDetail).toHaveBeenCalledWith('user', 'ppt-generator', '/workspace/demo', 'skills')
      expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    })
    expect(useUIStore.getState().pendingSettingsTab).toBe('skills')
    expect(onClose).toHaveBeenCalled()
  })
})
