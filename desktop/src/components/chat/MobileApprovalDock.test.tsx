import { act, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../api/websocket', () => ({
  wsManager: {
    connect: vi.fn(),
    disconnect: vi.fn(),
    onConnectionState: vi.fn(() => () => {}),
    onMessage: vi.fn(() => () => {}),
    clearHandlers: vi.fn(),
    send: vi.fn(),
  },
}))

import { wsManager } from '../../api/websocket'
import { t } from '../../i18n'
import { useChatStore, type PendingPermission } from '../../stores/chatStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTabStore } from '../../stores/tabStore'
import { MobileApprovalDock } from './MobileApprovalDock'
import { AskUserQuestion } from './AskUserQuestion'
import { PermissionDialog } from './PermissionDialog'

const SESSION = 'session-1'
const respondToPermission = vi.fn()

const bash: PendingPermission = {
  requestId: 'perm-bash',
  toolName: 'Bash',
  toolUseId: 'toolu-bash',
  input: { command: 'bun run build', description: 'Build the app' },
}
const edit: PendingPermission = {
  requestId: 'perm-edit',
  toolName: 'Edit',
  toolUseId: 'toolu-edit',
  input: { file_path: '/repo/src/LoginForm.tsx', old_string: 'a', new_string: 'b' },
}
const question: PendingPermission = {
  requestId: 'perm-question',
  toolName: 'AskUserQuestion',
  toolUseId: 'toolu-question',
  input: {
    questions: [{
      question: 'Which channel should the release go to?',
      header: 'Channel',
      options: [{ label: 'Stable' }, { label: 'Beta' }],
    }],
  },
}
const plan: PendingPermission = {
  requestId: 'perm-plan',
  toolName: 'ExitPlanMode',
  toolUseId: 'toolu-plan',
  input: { plan: '# Plan\n\n1. Split the dialog.', allowedPrompts: [] },
  description: 'Exit plan mode?',
}

const sendPermission = useChatStore.getInitialState().respondToPermission

function seed(pending: PendingPermission[], respond: typeof sendPermission = respondToPermission) {
  useChatStore.setState({
    respondToPermission: respond,
    sessions: {
      [SESSION]: {
        messages: [],
        chatState: 'permission_pending',
        connectionState: 'connected',
        connectionSnapshotReady: true,
        pendingPermission: pending[0] ?? null,
        pendingPermissions: Object.fromEntries(pending.map((request) => [request.requestId, request])),
      },
    },
  } as never)
}

describe('MobileApprovalDock', () => {
  beforeEach(() => {
    respondToPermission.mockReset()
    vi.mocked(wsManager.send).mockClear()
    useChatStore.setState({ askUserQuestionDrafts: {} })
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState({ activeTabId: SESSION, tabs: [] })
    document.documentElement.setAttribute('data-touch-h5', 'true')
    return () => document.documentElement.removeAttribute('data-touch-h5')
  })

  it('shows a failed send on the active tool in both approval surfaces', () => {
    seed([{ ...bash, approvalError: 'permission.notSent' }])
    const view = render(<MobileApprovalDock sessionId={SESSION} />)
    expect(screen.getByRole('alert')).toHaveTextContent(t('permission.notSent'))
    view.rerender(<PermissionDialog sessionId={SESSION} {...bash} />)
    expect(screen.getByRole('alert')).toHaveTextContent(t('permission.notSent'))
  })

  it('uses the engine’s approval scope and hides persistent approval when unavailable', () => {
    seed([{ ...bash, allowAlwaysLabel: 'Always allow ls in this folder' }])
    const { unmount } = render(<MobileApprovalDock sessionId={SESSION} />)
    fireEvent.click(screen.getByRole('button', { name: 'Always allow ls in this folder' }))
    expect(respondToPermission).toHaveBeenCalledWith(SESSION, 'perm-bash', true, { rule: 'always' })
    unmount()
    seed([{ ...bash, allowAlwaysLabel: null }])
    render(<MobileApprovalDock sessionId={SESSION} />)
    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    expect(screen.queryByRole('button', { name: /Allow for session/ })).toBeNull()
  })

  describe.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('approval sheets in %s', (locale) => {
    it.each([bash, edit, question])('names the $toolName dialog and shows the product once', (request) => {
      useSettingsStore.setState({ locale })
      seed([request])
      render(<MobileApprovalDock sessionId={SESSION} />)

      const title = screen.getByRole('heading', { name: /EchoFlow AgentMates/ }).textContent!
      const action = t(request === question ? 'mobile.approval.answer' : 'mobile.approval.viewDetails')
      const trigger = screen.getByRole('button', { name: action })
      trigger.focus()
      fireEvent.click(trigger)

      const sheet = screen.getByRole('dialog', { name: title })
      expect(sheet).toHaveFocus()
      expect(within(sheet).getByText(action)).toBeVisible()
      expect(within(sheet).getByText(request === question ? t('question.needsInput') : title)).toBeVisible()
      expect(sheet.textContent?.match(/EchoFlow AgentMates/g)).toHaveLength(1)
      fireEvent.keyDown(sheet, { key: 'Escape' })
      expect(trigger).toHaveFocus()
    })
  })

  it('keeps a named agent as the actor in both approval surfaces', () => {
    seed([{ ...bash, displayName: 'Reviewer' }])
    render(<MobileApprovalDock sessionId={SESSION} />)
    expect(screen.getByRole('region', { name: 'Allow Reviewer to run this command?' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    const sheet = screen.getByRole('dialog', { name: 'Allow Reviewer to run this command?' })
    expect(within(sheet).getByRole('group', { name: /^Allow Reviewer to run this command/ })).toBeVisible()
    expect(within(sheet).getByText('Allow Reviewer to run this command?')).toBeVisible()
    expect(sheet).not.toHaveTextContent('EchoFlow AgentMates')
  })

  it('distinguishes same-name member approvals in the dock and its details', () => {
    const first = { ...bash, displayName: 'Sam', agentId: 'alpha@team' }
    const second = { ...first, requestId: 'other', agentId: 'beta@team' }
    seed([first, second], sendPermission)
    render(<MobileApprovalDock sessionId={SESSION} />)
    expect(screen.getByTestId('mobile-approval-dock')).toHaveTextContent('alpha@team')
    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    const sheet = screen.getByTestId('mobile-approval-sheet')
    expect(sheet).toHaveTextContent('alpha@team')
    fireEvent.click(within(sheet).getByRole('button', { name: /^Allow: / }))
    expect(screen.getByTestId('mobile-approval-dock')).toHaveTextContent('beta@team')
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(vi.mocked(wsManager.send).mock.calls.map(([, frame]) => frame)).toEqual([
      { type: 'permission_response', requestId: first.requestId, allowed: true },
      { type: 'permission_response', requestId: second.requestId, allowed: false },
    ])
  })

  it('keeps same-tool member answers and attachments with their own submitting request', async () => {
    const first = { ...question, displayName: 'Sam', agentId: 'alpha@team', attachmentAttemptId: null }
    const second = { ...first, requestId: 'other', agentId: 'beta@team' }
    seed([first, second], sendPermission)
    render(<MobileApprovalDock sessionId={SESSION} />)
    const answer = () => fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    answer()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'draft alpha' } })
    const image = new File(['pixels'], 'alpha.png', { type: 'image/png' })
    fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [image] } })
    expect(await screen.findByAltText('alpha.png')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    answer()
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.queryByAltText('alpha.png')).toBeNull()
    expect(screen.getByTestId('mobile-approval-sheet')).toHaveTextContent('beta@team')
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    const responses = vi.mocked(wsManager.send).mock.calls.flatMap(([, frame]) =>
      frame.type === 'permission_response' ? [frame] : [])
    expect(responses).toMatchObject([
      { requestId: first.requestId, attachments: [{ name: 'alpha.png' }] },
      { requestId: second.requestId, updatedInput: { answers: { 'Which channel should the release go to?': 'Beta' } } },
    ])
    expect(responses[1]).not.toHaveProperty('attachments')
    expect(screen.getByTestId('mobile-approval-dock')).toHaveTextContent('alpha@team')
  })

  it('shows the confirmed answer after the sheet advances to a different member', () => {
    const first = { ...question, displayName: 'Sam', agentId: 'alpha@team' }
    const next = { ...first, requestId: 'other', agentId: 'beta@team' }
    seed([first, next], sendPermission)
    render(<>
      <AskUserQuestion sessionId={SESSION} requestId={first.requestId} agentId={first.agentId}
        toolUseId={first.toolUseId!} input={first.input} markerWhenPending />
      <MobileApprovalDock sessionId={SESSION} />
    </>)
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stable' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(screen.getByTestId('mobile-approval-dock')).toHaveTextContent('beta@team')
    expect(screen.queryByText('Stable', { selector: 'strong' })).toBeNull()
    const responses = vi.mocked(wsManager.send).mock.calls.filter(([, frame]) => frame.type === 'permission_response')
    expect(responses).toMatchObject([[SESSION, {
      type: 'permission_response', requestId: first.requestId, allowed: true,
      updatedInput: { answers: { 'Which channel should the release go to?': 'Stable' } },
    }]])
    act(() => useChatStore.getState().handleServerMessage(SESSION, {
      type: 'permission_resolved', requestId: first.requestId, permissionType: 'tool', allowed: true,
    }))
    expect(screen.getByText('Stable', { selector: 'strong' })).toBeVisible()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('keeps the active member draft when a transcript marker remounts behind the sheet', () => {
    const request = { ...question, agentId: 'alpha@team', displayName: 'Sam' }
    seed([request], sendPermission)
    const view = (withMarker: boolean) => <>
      {withMarker && <AskUserQuestion sessionId={SESSION} requestId={request.requestId}
        toolUseId={request.toolUseId!} input={request.input} markerWhenPending />}
      <MobileApprovalDock sessionId={SESSION} />
    </>
    const { rerender } = render(view(false))
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'my unfinished answer' } })
    rerender(view(true))
    expect(vi.mocked(wsManager.send).mock.calls.filter(([, frame]) => frame.type === 'ask_user_question_activity')).toHaveLength(1)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'edited after hydration' } })
    act(() => useChatStore.getState().handleServerMessage(SESSION, { type: 'permission_request', ...request }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    expect(screen.getByRole('textbox')).toHaveValue('edited after hydration')
    expect(vi.mocked(wsManager.send).mock.calls.filter(([, frame]) => frame.type === 'permission_response')).toEqual([])
  })

  it('disables every decision path while the tool request is submitting', () => {
    seed([{ ...bash, submitting: true }])
    render(<MobileApprovalDock sessionId={SESSION} />)
    for (const name of ['Allow', 'Deny', 'Allow for session', 'Deny and explain why']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    expect(within(screen.getByTestId('mobile-approval-sheet')).getByRole('button', { name: /^Allow: / })).toBeDisabled()
  })

  it('answers a tool request in one tap from where the composer was', () => {
    seed([bash])
    render(<MobileApprovalDock sessionId={SESSION} />)

    const dock = screen.getByTestId('mobile-approval-dock')
    expect(dock).toHaveAttribute('data-kind', 'tool')
    expect(dock).toHaveAccessibleName('Allow EchoFlow AgentMates to run this command?')
    expect(dock).toHaveTextContent('bun run build')

    fireEvent.click(within(dock).getByRole('button', { name: 'Allow' }))
    expect(respondToPermission).toHaveBeenLastCalledWith(SESSION, 'perm-bash', true)

    fireEvent.click(within(dock).getByRole('button', { name: 'Deny' }))
    expect(respondToPermission).toHaveBeenLastCalledWith(SESSION, 'perm-bash', false)

    fireEvent.click(within(dock).getByRole('button', { name: 'Allow for session' }))
    expect(respondToPermission).toHaveBeenLastCalledWith(SESSION, 'perm-bash', true, { rule: 'always' })
  })

  it('retires the denial draft and old decision buttons when an approval instance is replaced', () => {
    seed([], sendPermission)
    const prompt = (requestInstanceId: string) => useChatStore.getState().handleServerMessage(SESSION, {
      type: 'permission_request', ...bash, requestInstanceId,
    })
    prompt('first')
    render(<MobileApprovalDock sessionId={SESSION} />)
    const allow = screen.getByRole('button', { name: 'Allow' })
    const deny = screen.getByRole('button', { name: 'Deny' })
    fireEvent.click(screen.getByRole('button', { name: 'Deny and explain why' }))
    fireEvent.change(screen.getByLabelText('Reason for denying'), { target: { value: 'Old feedback' } })
    act(() => prompt('first'))
    expect(screen.getByLabelText('Reason for denying')).toHaveValue('Old feedback')
    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    expect(screen.getByRole('dialog')).toBeVisible()
    act(() => prompt('second'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByLabelText('Reason for denying')).toBeNull()
    fireEvent.click(allow)
    fireEvent.click(deny)
    expect(wsManager.send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Deny and explain why' }))
    expect(screen.getByLabelText('Reason for denying')).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(SESSION, {
      type: 'permission_response', requestId: bash.requestId, requestInstanceId: 'second', allowed: false,
    })
  })

  it('denies with the reason the person types, which reaches the model', () => {
    seed([bash])
    render(<MobileApprovalDock sessionId={SESSION} />)

    fireEvent.click(screen.getByRole('button', { name: 'Deny and explain why' }))
    const field = screen.getByLabelText('Reason for denying')
    expect(field).toHaveFocus()
    fireEvent.change(field, { target: { value: '   ' } })
    expect(screen.getByRole('button', { name: 'Deny with this reason' })).toBeDisabled()
    fireEvent.change(field, { target: { value: 'Run the tests first' } })
    fireEvent.click(screen.getByRole('button', { name: 'Deny with this reason' }))

    expect(respondToPermission).toHaveBeenCalledWith(SESSION, 'perm-bash', false, { denyMessage: 'Run the tests first' })
  })

  it('works through queued requests in arrival order and says how many wait', () => {
    seed([bash, edit])
    const { rerender } = render(<MobileApprovalDock sessionId={SESSION} />)

    expect(screen.getByTestId('mobile-approval-dock')).toHaveTextContent('1 of 2')
    expect(screen.getByTestId('mobile-approval-dock')).toHaveTextContent('bun run build')

    act(() => seed([edit]))
    rerender(<MobileApprovalDock sessionId={SESSION} />)
    expect(screen.getByTestId('mobile-approval-dock')).toHaveTextContent('/repo/src/LoginForm.tsx')
    expect(screen.getByTestId('mobile-approval-dock')).not.toHaveTextContent('of 2')
  })

  it.each([
    { first: question, next: bash },
    { first: bash, next: question },
  ])('lets $next.toolName through while $first.toolName awaits confirmation, then returns to it', ({ first, next }) => {
    seed([first], sendPermission)
    const store = useChatStore.getState()
    const approve = (request: PendingPermission) => {
      if (request.toolName === 'AskUserQuestion') {
        fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
        fireEvent.click(screen.getByRole('button', { name: 'Stable' }))
        fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
      }
    }
    render(<MobileApprovalDock sessionId={SESSION} />)
    approve(first)
    act(() => {
      store.handleServerMessage(SESSION, { type: 'permission_request', ...first, submitting: true })
      store.handleServerMessage(SESSION, { type: 'permission_request', ...next })
    })

    const dock = screen.getByTestId('mobile-approval-dock')
    expect(dock).toHaveTextContent('2 of 2')
    expect(screen.queryByTestId('mobile-approval-sheet')).not.toBeInTheDocument()
    approve(next)
    expect(dock).toHaveTextContent('1 of 2')
    act(() => store.handleServerMessage(SESSION, {
      type: 'permission_resolved', requestId: next.requestId, permissionType: 'tool', allowed: true,
    }))
    expect(dock).not.toHaveTextContent('of 2')
    expect(within(dock).getByRole('alert')).toHaveTextContent(t('permission.outcomeUnknown'))
    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    const sheet = within(screen.getByTestId('mobile-approval-sheet'))
    if (first === question) {
      expect(sheet.getByText('View details')).toBeVisible()
      expect(sheet.getByRole('button', { name: 'Stable' })).toHaveAttribute('aria-pressed', 'true')
      expect(sheet.getByRole('button', { name: 'Submit' })).toBeDisabled()
    } else {
      expect(sheet.getByRole('button', { name: /^Allow: / })).toBeDisabled()
    }
    const frames = vi.mocked(wsManager.send).mock.calls.flatMap(([, message]) =>
      message.type === 'permission_response' ? [message.requestId] : [])
    expect(frames).toEqual([first.requestId, next.requestId])
  })

  it('keeps a retryable tool ahead of later requests even with a same-ID Computer Use submission', () => {
    seed([{ ...plan, submitting: true }, { ...bash, approvalError: 'permission.notSent' }, edit], sendPermission)
    const store = useChatStore.getState()
    store.handleServerMessage(SESSION, {
      type: 'computer_use_permission_request', requestId: bash.requestId,
      request: { requestId: bash.requestId, reason: 'fixture', apps: [], requestedFlags: {}, screenshotFiltering: 'native' },
    })
    store.respondToComputerUsePermission(SESSION, bash.requestId, {
      granted: [], denied: [], flags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false },
    })
    render(<MobileApprovalDock sessionId={SESSION} />)
    expect(screen.getByTestId('mobile-approval-dock')).toHaveTextContent('2 of 3')
    expect(screen.getByRole('alert')).toHaveTextContent(t('permission.notSent'))
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(vi.mocked(wsManager.send).mock.calls.map(([, frame]) => frame.type))
      .toEqual(['computer_use_permission_response', 'permission_response'])
    expect(wsManager.send).toHaveBeenLastCalledWith(SESSION, {
      type: 'permission_response', requestId: bash.requestId, allowed: true,
    })
    expect(useChatStore.getState().sessions[SESSION]?.pendingComputerUsePermission?.submitting).toBe(true)
  })

  it('opens the full card in a sheet to read an edit before allowing it', async () => {
    seed([edit])
    render(<MobileApprovalDock sessionId={SESSION} />)

    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    const sheet = await screen.findByRole('dialog', { name: 'Allow EchoFlow AgentMates to Edit LoginForm.tsx?' })
    // The full card, with the same Allow the dock has.
    expect(within(sheet).getByRole('button', { name: /^Allow: / })).toBeInTheDocument()
  })

  it('opens a question in a sheet instead of squeezing it into the bar', () => {
    seed([question])
    render(<MobileApprovalDock sessionId={SESSION} />)

    const dock = screen.getByTestId('mobile-approval-dock')
    expect(dock).toHaveAttribute('data-kind', 'question')
    expect(dock).toHaveTextContent('Which channel should the release go to?')
    expect(within(dock).queryByRole('button', { name: 'Allow' })).not.toBeInTheDocument()

    fireEvent.click(within(dock).getByRole('button', { name: 'Answer' }))
    expect(within(screen.getByTestId('mobile-approval-sheet')).getByText('Stable')).toBeInTheDocument()
  })

  it('sends a plan to a full-height sheet to review', () => {
    seed([plan])
    render(<MobileApprovalDock sessionId={SESSION} />)

    expect(screen.getByTestId('mobile-approval-dock')).toHaveAttribute('data-kind', 'plan')
    fireEvent.click(screen.getByRole('button', { name: 'Review the plan' }))
    expect(within(screen.getByTestId('mobile-approval-sheet')).getByText('Split the dialog.')).toBeInTheDocument()
  })

  it('goes away once nothing is waiting', () => {
    seed([])
    render(<MobileApprovalDock sessionId={SESSION} />)
    expect(screen.queryByTestId('mobile-approval-dock')).not.toBeInTheDocument()
  })
})

describe('PermissionDialog marker mode', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState({ activeTabId: SESSION, tabs: [] })
  })

  it('leaves one marker line in the transcript while the dock holds the live card', () => {
    seed([bash])
    render(<PermissionDialog sessionId={SESSION} requestId="perm-bash" toolName="Bash" input={bash.input} markerWhenPending />)

    expect(screen.getByTestId('pending-decision-marker')).toHaveTextContent('Answer below')
    expect(screen.queryByRole('button', { name: /^Allow: / })).not.toBeInTheDocument()
  })

  it('goes back to the answered row once the request is resolved', () => {
    seed([])
    render(<PermissionDialog sessionId={SESSION} requestId="perm-bash" toolName="Bash" input={bash.input} markerWhenPending />)

    expect(screen.queryByTestId('pending-decision-marker')).not.toBeInTheDocument()
    expect(screen.getByText('Responded')).toBeInTheDocument()
  })
})
