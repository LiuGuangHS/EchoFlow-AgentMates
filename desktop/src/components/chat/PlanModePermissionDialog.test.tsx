import '@testing-library/jest-dom'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

const { sendMock } = vi.hoisted(() => ({
  sendMock: vi.fn(),
}))

vi.mock('../../api/websocket', () => ({
  wsManager: {
    connect: vi.fn(),
    disconnect: vi.fn(),
    onConnectionState: vi.fn((_sessionId: string, handler: (state: string) => void) => {
      handler('connecting')
      return () => {}
    }),
    onMessage: vi.fn(() => () => {}),
    clearHandlers: vi.fn(),
    send: sendMock,
  },
}))

import { t } from '../../i18n'
import { useChatStore } from '../../stores/chatStore'

import { useSettingsStore } from '../../stores/settingsStore'

import { useTabStore } from '../../stores/tabStore'

import { useProviderStore } from '../../stores/providerStore'

import { useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'

import { useHahaOAuthStore } from '../../stores/hahaOAuthStore'

import { PermissionDialog } from './PermissionDialog'

import { ToolCallBlock } from './ToolCallBlock'

const PLAN = [
  '# Release checklist',
  '',
  '1. Update the desktop plan modal.',
  '2. Run `bun run check:desktop`.',
  '',
  '```bash',
  'bun test desktop/src/components/chat/PlanModePermissionDialog.test.tsx',
  '```',
].join('\n')

function seedPendingPlanPermission() {
  useChatStore.setState({
    sessions: {
      'session-1': {
        messages: [],
        chatState: 'permission_pending',
        connectionState: 'connected',
        streamingText: '',
        streamingToolInput: '',
        activeToolUseId: null,
        activeToolName: null,
        activeThinkingId: null,
        pendingPermission: {
          requestId: 'perm-plan',
          toolName: 'ExitPlanMode',
          toolUseId: 'toolu-plan',
          input: {
            plan: PLAN,
            planFilePath: '/tmp/claude-plan.md',
            allowedPrompts: [{ tool: 'Bash', prompt: 'run tests' }],
          },
          description: 'Exit plan mode?',
        },
        pendingComputerUsePermission: null,
        tokenUsage: { input_tokens: 0, output_tokens: 0 },
        streamingResponseChars: 0,
        elapsedSeconds: 0,
        statusVerb: '',
        slashCommands: [],
        agentTaskNotifications: {},
        backgroundAgentTasks: {},
        elapsedTimer: null,
        composerPrefill: null,
        composerInsertion: null,
        composerDraft: null,
      },
    },
  })
}

describe('plan mode permission UI', () => {
  beforeEach(() => {
    sendMock.mockReset()
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState({
      activeTabId: 'session-1',
      tabs: [{ sessionId: 'session-1', title: 'Test', type: 'session' as const, status: 'idle' }],
    })
    seedPendingPlanPermission()
    useProviderStore.setState({
      providers: [{
        id: 'deepseek',
        presetId: 'custom',
        name: 'DeepSeek',
        apiKey: '***',
        baseUrl: 'https://api.deepseek.com',
        apiFormat: 'anthropic',
        models: {
          main: 'deepseek-v4-pro',
          haiku: '',
          sonnet: '',
          opus: '',
        },
      }],
      activeId: 'deepseek',
      hasLoadedProviders: true,
      isLoading: false,
      fetchProviders: async () => {},
    })
    useSessionRuntimeStore.setState({ selections: {} })
    useHahaOAuthStore.setState({
      status: {
        loggedIn: true,
        expiresAt: null,
        scopes: [],
        subscriptionType: 'pro',
      },
      fetchStatus: async () => {},
    })
    useSettingsStore.setState({
      currentModel: {
        id: 'claude-opus-4-8',
        name: 'Opus 4.8',
        description: '',
        context: '',
      },
      activeProviderName: null,
      availableModels: [
        { id: 'claude-opus-4-8', name: 'Opus 4.8', description: '', context: '' },
        { id: 'claude-sonnet-5', name: 'Sonnet 5', description: '', context: '' },
        { id: 'claude-haiku-4-5', name: 'Haiku 4.5', description: '', context: '' },
      ],
    })
  })

  it('isolates plan feedback and the staged execution model by approval instance', async () => {
    const input = { plan: PLAN }
    const prompt = (requestInstanceId: string) => useChatStore.getState().handleServerMessage('session-1', {
      type: 'permission_request', requestId: 'perm-plan', requestInstanceId, toolName: 'ExitPlanMode',
      toolUseId: 'toolu-plan', input,
    })
    prompt('first')
    render(<PermissionDialog sessionId="session-1" requestId="perm-plan" toolName="ExitPlanMode" input={input} />)
    const feedback = () => screen.getByRole('textbox', { name: 'What should change?' })
    const model = () => screen.getByRole('button', { name: 'Execution model' })
    fireEvent.change(feedback(), { target: { value: 'For the old plan only' } })
    fireEvent.click(model())
    fireEvent.click(await screen.findByRole('option', { name: /^Sonnet 5(?![.\d])/ }))
    act(() => prompt('first'))
    expect(feedback()).toHaveValue('For the old plan only')
    expect(model()).toHaveTextContent('Sonnet 5')
    act(() => prompt('second'))
    expect(feedback()).toHaveValue('')
    expect(model()).not.toHaveTextContent('Sonnet 5')
    fireEvent.click(screen.getByRole('button', { name: 'Keep planning' }))
    expect(sendMock).toHaveBeenCalledExactlyOnceWith('session-1', {
      type: 'permission_response', requestId: 'perm-plan', requestInstanceId: 'second', allowed: false,
    })
  })

  it('locks the plan and its draft until a correlated rejection restores editing', async () => {
    render(<PermissionDialog sessionId="session-1" requestId="perm-plan" toolName="ExitPlanMode" input={{ plan: PLAN }} />)
    const feedback = screen.getByRole('textbox', { name: 'What should change?' })
    const model = screen.getByRole('button', { name: 'Execution model' })
    const approve = screen.getByRole('button', { name: 'Approve plan' })
    const keepPlanning = screen.getByRole('button', { name: 'Keep planning' })
    fireEvent.change(feedback, { target: { value: '  Include rollback steps.  ' } })
    fireEvent.click(model)
    fireEvent.click(await screen.findByRole('option', { name: /^Sonnet 5(?![.\d])/ }))
    fireEvent.click(model)
    await screen.findByTestId('model-selector-dropdown')
    fireEvent.click(approve)
    expect(approve).toBeDisabled()
    expect(keepPlanning).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Approve & auto-accept edits' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Approve & bypass permissions' })).toBeDisabled()
    expect(feedback).toBeDisabled()
    expect(model).toBeDisabled()
    expect(screen.queryByTestId('model-selector-dropdown')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent(t('trace.waitingForResult'))
    expect(screen.queryByText('Responded')).toBeNull()
    act(() => useChatStore.getState().handleServerMessage('session-1', {
      type: 'error', code: 'CLI_ERROR', message: 'unconfirmed', requestId: 'perm-plan', permissionType: 'tool', approvalOutcome: 'uncertain',
    }))
    expect(screen.getByRole('alert')).toHaveTextContent(t('permission.outcomeUnknown'))
    expect(feedback).toBeDisabled()
    expect(model).toBeDisabled()
    expect(approve).toBeDisabled()
    act(() => useChatStore.getState().handleServerMessage('session-1', {
      type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'invalid model', requestId: 'perm-plan', permissionType: 'tool', approvalOutcome: 'rejected',
    }))
    expect(approve).not.toBeDisabled()
    expect(feedback).toBeEnabled()
    expect(feedback).toHaveValue('  Include rollback steps.  ')
    expect(model).toBeEnabled()
    expect(model).toHaveTextContent('Sonnet 5')
    expect(model).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('status')).toHaveTextContent(t('permission.awaitingApproval'))
    expect(useChatStore.getState().sessions['session-1']?.messages).toContainEqual(expect.objectContaining({ type: 'error', message: 'invalid model' }))
    fireEvent.click(keepPlanning)
    expect(sendMock).toHaveBeenLastCalledWith('session-1', {
      type: 'permission_response', requestId: 'perm-plan', allowed: false, denyMessage: 'Include rollback steps.',
    })
    expect(feedback).toBeDisabled()
    expect(model).toBeDisabled()
  })

  it('cannot approve or deny a replacement from an older command card', () => {
    const first = {
      requestId: 'perm-command', requestInstanceId: 'first', toolName: 'Bash', input: { command: 'echo old' },
    }
    const second = { ...first, requestInstanceId: 'second', input: { command: 'echo current' } }
    const receive = useChatStore.getState().handleServerMessage
    receive('session-1', { type: 'permission_request', ...first })
    const view = render(<PermissionDialog sessionId="session-1" {...first} />)
    const allow = screen.getByRole('button', { name: 'Allow: echo old' })
    const deny = screen.getByRole('button', { name: 'Deny: echo old' })
    act(() => receive('session-1', { type: 'permission_request', ...second }))
    fireEvent.click(allow)
    fireEvent.click(deny)
    expect(sendMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /^Allow/ })).toBeNull()
    view.rerender(<PermissionDialog sessionId="session-1" {...second} />)
    fireEvent.click(screen.getByRole('button', { name: 'Allow: echo current' }))
    expect(screen.getByRole('button', { name: 'Deny: echo current' })).toBeDisabled()
    expect(sendMock).toHaveBeenCalledExactlyOnceWith('session-1', {
      type: 'permission_response', requestId: 'perm-command', requestInstanceId: 'second', allowed: true,
    })
  })

  it('keeps a concurrent command and its exact approval scope actionable while a plan is submitting', () => {
    const command = {
      requestId: 'perm-status',
      toolName: 'Bash',
      input: { command: 'git status --short', description: 'Inspect working tree' },
      description: 'Inspect working tree',
      allowAlwaysLabel: 'Always allow git status in this folder',
    }
    useChatStore.getState().handleServerMessage('session-1', { type: 'permission_request', ...command })
    render(
      <>
        <PermissionDialog sessionId="session-1" requestId="perm-plan" toolName="ExitPlanMode" input={{ plan: PLAN }} />
        <PermissionDialog sessionId="session-1" {...command} />
      </>,
    )
    const bypass = screen.getByRole('button', { name: 'Approve & bypass permissions' })
    expect(bypass).toHaveAccessibleDescription(t('permMode.badge.risky'))
    fireEvent.click(bypass)
    expect(screen.getByRole('textbox', { name: 'What should change?' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Execution model' })).toBeDisabled()
    expect(screen.getByText('Inspect working tree')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Allow: git status --short' })).toBeEnabled()
    const deny = screen.getByRole('button', { name: 'Deny: git status --short' })
    expect(deny).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Always allow git status in this folder: git status --short' }))
    expect(deny).toBeDisabled()
    expect(sendMock).toHaveBeenCalledTimes(2)
    expect(sendMock).toHaveBeenLastCalledWith('session-1', {
      type: 'permission_response', requestId: 'perm-status', allowed: true, rule: 'always',
    })
  })

  it('offers only a single decision for a command without a persistent approval scope', () => {
    const command = {
      requestId: 'perm-once',
      toolName: 'Bash',
      input: { command: 'git diff' },
      allowAlwaysLabel: null,
    }
    useChatStore.getState().handleServerMessage('session-1', { type: 'permission_request', ...command })
    render(<PermissionDialog sessionId="session-1" {...command} />)
    expect(screen.getByText('git diff')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Allow: git diff' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /Allow for session/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Deny: git diff' }))
    expect(sendMock).toHaveBeenCalledExactlyOnceWith('session-1', {
      type: 'permission_response', requestId: 'perm-once', allowed: false,
    })
  })

  it('renders ExitPlanMode as a plan preview instead of raw tool input', () => {
    const { container } = render(
      <PermissionDialog
        sessionId="session-1"
        requestId="perm-plan"
        toolName="ExitPlanMode"
        input={{
          plan: PLAN,
          planFilePath: '/tmp/claude-plan.md',
          allowedPrompts: [{ tool: 'Bash', prompt: 'run tests' }],
        }}
        description="Exit plan mode?"
      />,
    )

    expect(container.textContent).toContain('Ready to code?')
    expect(container.textContent).toContain('Release checklist')
    expect(container.textContent).toContain('Update the desktop plan modal.')
    expect(container.textContent).toContain('/tmp/claude-plan.md')
    expect(container.textContent).toContain('Requested permissions')
    expect(container.textContent).toContain('Bash')
    expect(container.textContent).toContain('run tests')
    expect(screen.getByRole('button', { name: 'Approve plan' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Keep planning' })).toBeTruthy()
    expect(container.textContent).not.toContain('"allowedPrompts"')
  })

  it('sends typed feedback when the user keeps planning', () => {
    render(
      <PermissionDialog
        sessionId="session-1"
        requestId="perm-plan"
        toolName="ExitPlanMode"
        input={{ plan: PLAN, planFilePath: '/tmp/claude-plan.md' }}
      />,
    )

    expect(screen.getByText('Plan from EchoFlow AgentMates')).toBeTruthy()
    const feedback = screen.getByPlaceholderText('What should change?')
    expect(feedback).toHaveAccessibleName('What should change?')
    expect(feedback).toHaveAttribute('rows', '3')
    fireEvent.change(feedback, {
      target: { value: 'Add a rollback step before implementation.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Keep planning' }))

    expect(sendMock).toHaveBeenCalledWith('session-1', {
      type: 'permission_response',
      requestId: 'perm-plan',
      allowed: false,
      denyMessage: 'Add a rollback step before implementation.',
    })
  })

  it('includes requested prompt permissions when approving the plan', () => {
    render(
      <PermissionDialog
        sessionId="session-1"
        requestId="perm-plan"
        toolName="ExitPlanMode"
        input={{
          plan: PLAN,
          allowedPrompts: [{ tool: 'Bash', prompt: 'run tests' }],
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }))

    expect(sendMock).toHaveBeenCalledWith('session-1', {
      type: 'permission_response',
      requestId: 'perm-plan',
      allowed: true,
      permissionUpdates: [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'prompt: run tests' }],
          behavior: 'allow',
          destination: 'session',
        },
      ],
    })
  })

  it('approves with an explicit bypass permission update', () => {
    render(
      <PermissionDialog
        sessionId="session-1"
        requestId="perm-plan"
        toolName="ExitPlanMode"
        input={{ plan: PLAN, planFilePath: '/tmp/claude-plan.md' }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Approve & bypass permissions' }))

    // The CLI resumes implementation with the session mode pinned here; without
    // it a session that launched in plan mode falls back to `default` and
    // prompts for every tool call.
    expect(sendMock).toHaveBeenCalledWith('session-1', {
      type: 'permission_response',
      requestId: 'perm-plan',
      allowed: true,
      permissionUpdates: [
        { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
      ],
    })
  })

  it('approves with auto-accept edits and keeps the requested prompt rules', () => {
    render(
      <PermissionDialog
        sessionId="session-1"
        requestId="perm-plan"
        toolName="ExitPlanMode"
        input={{
          plan: PLAN,
          allowedPrompts: [{ tool: 'Bash', prompt: 'run tests' }],
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Approve & auto-accept edits' }))

    // Order matters: the mode rides first, the prompt rules follow it.
    expect(sendMock).toHaveBeenCalledWith('session-1', {
      type: 'permission_response',
      requestId: 'perm-plan',
      allowed: true,
      permissionUpdates: [
        { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'prompt: run tests' }],
          behavior: 'allow',
          destination: 'session',
        },
      ],
    })
  })

  it('renders approved ExitPlanMode results as a markdown plan card', () => {
    const { container } = render(
      <ToolCallBlock
        toolName="ExitPlanMode"
        input={{ plan: PLAN, planFilePath: '/tmp/claude-plan.md' }}
        result={{
          isError: false,
          content: [
            'User has approved your plan. You can now start coding.',
            '',
            'Your plan has been saved to: /tmp/claude-plan.md',
            '',
            '## Approved Plan:',
            PLAN,
          ].join('\n'),
        }}
      />,
    )

    expect(container.textContent).toContain('Plan approved')
    expect(container.textContent).toContain('Release checklist')
    expect(container.textContent).toContain('Update the desktop plan modal.')
    expect(container.textContent).toContain('/tmp/claude-plan.md')
    expect(container.textContent).not.toContain('Tool Output')
  })

  it('does not render an empty plan preview for interrupted ExitPlanMode results', () => {
    const { container } = render(
      <ToolCallBlock
        toolName="ExitPlanMode"
        input={{}}
        result={{
          isError: true,
          content: 'Tool permission request failed: AbortError',
        }}
      />,
    )

    expect(container.textContent).toContain('Plan rejected')
    expect(container.textContent).toContain('Tool permission request failed: AbortError')
    expect(container.textContent).not.toContain('Plan from EchoFlow AgentMates')
    expect(container.textContent).not.toContain('No plan content available.')
  })

  it('renders EnterPlanMode as a compact status instead of raw model instructions', () => {
    const { container } = render(
      <ToolCallBlock
        toolName="EnterPlanMode"
        input={{}}
        result={{
          isError: false,
          content: [
            'Entered plan mode. You should now focus on exploring the codebase and designing an implementation approach.',
            '',
            'In plan mode, you should:',
            '1. Thoroughly explore the codebase',
            '2. Ask clarifying questions if needed',
            '',
            'Remember: DO NOT write or edit files until the user approves your plan.',
          ].join('\n'),
        }}
      />,
    )

    expect(container.textContent).toContain('Plan mode')
    expect(container.textContent).not.toContain('Tool Output')
    expect(container.textContent).not.toContain('Thoroughly explore the codebase')
    expect(container.textContent).not.toContain('Remember: DO NOT write or edit files')
  })

  it('sends runtimeOverride with the staged execution model on approve', async () => {
    useProviderStore.setState({
      providers: [{
        id: 'deepseek',
        presetId: 'custom',
        name: 'DeepSeek',
        apiKey: '***',
        baseUrl: 'https://api.deepseek.com',
        apiFormat: 'anthropic',
        models: {
          main: 'deepseek-v4-pro',
          haiku: '',
          sonnet: '',
          opus: '',
        },
      }],
      activeId: 'deepseek',
      hasLoadedProviders: true,
      isLoading: false,
    })
    useSettingsStore.setState({
      currentModel: { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro', description: '', context: '' },
      activeProviderName: 'DeepSeek',
    })
    useSessionRuntimeStore.setState({
      selections: {
        'session-1': { providerId: 'deepseek', modelId: 'deepseek-v4-pro' },
      },
    })

    render(
      <PermissionDialog
        sessionId="session-1"
        requestId="perm-plan"
        toolName="ExitPlanMode"
        input={{ plan: PLAN, planFilePath: '/tmp/claude-plan.md' }}
      />,
    )

    // The chip shows the planning model by default and no staged badge.
    expect(screen.getByTestId('plan-execution-model').textContent).toContain('deepseek-v4-pro')
    expect(screen.getByTestId('plan-execution-model').textContent).not.toContain('applies on approve')
    expect(screen.getByText('Execution model')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Execution model' }))
    await waitFor(() => {
      expect(screen.getByTestId('model-selector-dropdown')).toBeTruthy()
    })
    // Anchored so the official catalog's "Sonnet 5.5" is not also matched.
    fireEvent.click(screen.getByRole('option', { name: /^Sonnet 5(?![.\d])/ }))

    await waitFor(() => {
      expect(screen.getByTestId('plan-execution-model').textContent).toContain('applies on approve')
    })
    expect(screen.getByTestId('plan-execution-model').textContent).toContain('Sonnet 5')

    const persistedBeforeSend = localStorage.getItem('agentmates-session-runtime')
    sendMock.mockImplementationOnce(() => {
      expect(useSessionRuntimeStore.getState().selections['session-1']).toEqual({
        providerId: 'deepseek', modelId: 'deepseek-v4-pro',
      })
      expect(localStorage.getItem('agentmates-session-runtime')).toBe(persistedBeforeSend)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }))

    expect(sendMock).toHaveBeenCalledWith('session-1', {
      type: 'permission_response',
      requestId: 'perm-plan',
      allowed: true,
      runtimeOverride: {
        providerId: null,
        modelId: 'claude-sonnet-5',
      },
    })
    // Local echo: the composer pill now reflects the staged execution model.
    expect(useSessionRuntimeStore.getState().selections['session-1']).toEqual({
      providerId: null,
      modelId: 'claude-sonnet-5',
    })
    act(() => {
      useChatStore.getState().handleServerMessage('session-1', {
        type: 'runtime_config_applied', providerId: null, modelId: 'claude-sonnet-5',
      })
      useSessionRuntimeStore.getState().syncFromSessions([{
        id: 'session-1', runtimeProviderId: 'deepseek', runtimeModelId: 'deepseek-v4-flash',
      } as never])
    })
    expect(useSessionRuntimeStore.getState().selections['session-1']?.modelId).toBe('deepseek-v4-flash')
  })

  it.each(['snapshot', 'runtime', 'sessions', 'newer choice'] as const)('reconciles a rejected execution model with %s', async recovery => {
    const planning = { providerId: 'deepseek', modelId: 'deepseek-v4-pro' }
    const newer = { providerId: null, modelId: 'claude-haiku-4-5' }
    const runtime = useSessionRuntimeStore.getState()
    runtime.setSelection('session-1', planning)
    runtime.settleSelection('session-1')
    render(<PermissionDialog sessionId="session-1" requestId="perm-plan" toolName="ExitPlanMode" input={{ plan: PLAN }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Execution model' }))
    await screen.findByTestId('model-selector-dropdown')
    fireEvent.click(screen.getByRole('option', { name: /^Sonnet 5(?![.\d])/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }))
    expect(useSessionRuntimeStore.getState().selections['session-1']?.modelId).toBe('claude-sonnet-5')
    act(() => {
      if (recovery === 'newer choice') runtime.setSelection('session-1', newer)
      const store = useChatStore.getState()
      store.handleServerMessage('session-1', {
        type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'invalid model',
        requestId: 'perm-plan', permissionType: 'tool', approvalOutcome: 'rejected',
      })
      store.handleServerMessage('session-1', {
        type: 'permission_requests_snapshot', toolRequestIds: ['perm-plan'], computerUseRequestIds: [], turnActive: true,
      })
      if (recovery === 'runtime' || recovery === 'newer choice') {
        store.handleServerMessage('session-1', { type: 'runtime_config_applied', ...planning })
      }
      if (recovery === 'sessions' || recovery === 'newer choice') {
        runtime.syncFromSessions([{ id: 'session-1', runtimeProviderId: planning.providerId, runtimeModelId: planning.modelId } as never])
      }
    })
    expect(useSessionRuntimeStore.getState().selections['session-1']).toEqual(recovery === 'newer choice' ? newer : planning)
    expect(sendMock.mock.calls.filter(([, frame]) => frame.type === 'permission_response')).toHaveLength(1)
  })

  it.each(['offline', 'missing', 'submitting'] as const)('does not echo or persist the staged runtime when approval is %s', async (outcome) => {
    const originalRespond = useChatStore.getState().respondToPermission
    const planningRuntime = { providerId: 'deepseek', modelId: 'deepseek-v4-pro' }
    useSessionRuntimeStore.getState().setSelection('session-1', planningRuntime)
    const persisted = localStorage.getItem('agentmates-session-runtime')
    const errors: string[] = []
    const onError = (event: ErrorEvent) => {
      errors.push(event.message)
      event.preventDefault()
    }
    window.addEventListener('error', onError)
    if (outcome === 'offline') {
      sendMock.mockImplementationOnce(() => { throw new Error('Approval requires a connected session') })
    } else {
      // The rendered button can become stale before the store action runs.
      useChatStore.setState({ respondToPermission: (...args) => {
        useChatStore.setState((state) => {
          const session = state.sessions['session-1']!
          const pending = { ...session.pendingPermission!, submitting: true }
          const pendingPermissions: NonNullable<typeof session.pendingPermissions> = outcome === 'missing' ? {} : { 'perm-plan': pending }
          return { sessions: { ...state.sessions, 'session-1': {
            ...session,
            pendingPermission: outcome === 'missing' ? null : pending,
            pendingPermissions,
          } } }
        })
        return originalRespond(...args)
      } })
    }
    try {
      render(<PermissionDialog sessionId="session-1" requestId="perm-plan" toolName="ExitPlanMode" input={{ plan: PLAN }} />)
      fireEvent.click(screen.getByRole('button', { name: 'Execution model' }))
      await waitFor(() => expect(screen.getByTestId('model-selector-dropdown')).toBeTruthy())
      fireEvent.click(screen.getByRole('option', { name: /^Sonnet 5(?![.\d])/ }))
      await waitFor(() => expect(screen.getByTestId('plan-execution-model').textContent).toContain('applies on approve'))
      const feedback = screen.getByRole('textbox', { name: 'What should change?' })
      fireEvent.change(feedback, { target: { value: 'Keep this draft.' } })
      fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }))

      expect(errors).toEqual([])
      expect(sendMock).toHaveBeenCalledTimes(outcome === 'offline' ? 1 : 0)
      expect(useSessionRuntimeStore.getState().selections['session-1']).toEqual(planningRuntime)
      expect(localStorage.getItem('agentmates-session-runtime')).toBe(persisted)
      const pending = useChatStore.getState().sessions['session-1']?.pendingPermission
      if (outcome === 'offline') {
        expect(screen.getByRole('alert')).toHaveTextContent(t('permission.notSent'))
        expect(pending?.requestId).toBe('perm-plan')
        expect(pending?.submitting).toBeFalsy()
        expect(screen.getByRole('button', { name: 'Approve plan' })).not.toBeDisabled()
        expect(feedback).toBeEnabled()
        expect(feedback).toHaveValue('Keep this draft.')
        const model = screen.getByRole('button', { name: 'Execution model' })
        expect(model).toBeEnabled()
        expect(model).toHaveTextContent('Sonnet 5')
      } else if (outcome === 'submitting') {
        expect(pending?.submitting).toBe(true)
      } else {
        expect(pending).toBeNull()
      }
    } finally {
      window.removeEventListener('error', onError)
      act(() => useChatStore.setState({ respondToPermission: originalRespond }))
    }
  })

  it('keeps the approval plain when the user re-selects the current model', async () => {
    useSessionRuntimeStore.setState({
      selections: {
        'session-1': { providerId: null, modelId: 'claude-opus-4-8' },
      },
    })
    useSettingsStore.setState({
      currentModel: { id: 'claude-opus-4-8', name: 'Opus 4.8', description: '', context: '' },
      activeProviderName: null,
    })

    render(
      <PermissionDialog
        sessionId="session-1"
        requestId="perm-plan"
        toolName="ExitPlanMode"
        input={{ plan: PLAN, planFilePath: '/tmp/claude-plan.md' }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Execution model' }))
    await waitFor(() => {
      expect(screen.getByTestId('model-selector-dropdown')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('option', { name: /^Sonnet 5(?![.\d])/ }))
    await waitFor(() => {
      expect(screen.getByTestId('plan-execution-model').textContent).toContain('applies on approve')
    })

    // Open again and pick the current model back.
    fireEvent.click(screen.getByRole('button', { name: 'Execution model' }))
    await waitFor(() => {
      expect(screen.getByTestId('model-selector-dropdown')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('option', { name: /Opus 4\.8/ }))

    await waitFor(() => {
      expect(screen.getByTestId('plan-execution-model').textContent).not.toContain('applies on approve')
    })
    expect(screen.getByTestId('plan-execution-model').textContent).toContain('Opus 4.8')

    fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }))

    expect(sendMock).toHaveBeenCalledWith('session-1', {
      type: 'permission_response',
      requestId: 'perm-plan',
      allowed: true,
    })
    expect(sendMock).not.toHaveBeenCalledWith('session-1', expect.objectContaining({
      runtimeOverride: expect.anything(),
    }))
  })
})
