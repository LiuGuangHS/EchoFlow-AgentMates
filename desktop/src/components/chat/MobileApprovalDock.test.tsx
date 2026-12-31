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
    isConnected: vi.fn(() => true),
    send: vi.fn(),
  },
}))

import { wsManager } from '../../api/websocket'
import { t } from '../../i18n'
import * as phone from '../../lib/phoneWorkspace'
import { useChatStore, type PendingPermission } from '../../stores/chatStore'
import type { ServerMessage } from '../../types/chat'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTabStore } from '../../stores/tabStore'
import { MobileApprovalDock, PairedComputerUseNotice } from './MobileApprovalDock'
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

const runtime = {
  sessionId: SESSION, runId: 'run', turnId: '00000000-0000-4000-8000-000000000001',
  source: 'engine', origin: 'user', eventId: 'approval', at: 100, seq: 3,
  kind: 'approval.requested', requestId: 'cmd', toolUseId: bash.toolUseId,
} as const
const runtimeCard = {
  ...bash, type: 'permission_request', requestId: `runtime:${runtime.turnId}:cmd`,
} as const
const once = { id: 'once', effect: 'allow-once', label: 'Once' } as const
const deny = { id: 'no', effect: 'deny', label: 'No' } as const
const always = { id: 'persist', effect: 'allow-always', label: 'Always in this folder' } as const
type RuntimeTurn = Extract<ServerMessage, { type: 'runtime_turn' }>['runtime']
function offer(options: NonNullable<RuntimeTurn['approval']>['options'], patch: Partial<RuntimeTurn> = {}): ServerMessage {
  return { type: 'runtime_turn', runtime: {
    ...runtime, approval: { kind: 'tool', title: 'Build', options }, ...patch,
  } }
}

function receive(...frames: ServerMessage[]) {
  act(() => {
    for (const frame of frames) useChatStore.getState().handleServerMessage(SESSION, frame)
  })
}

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

  describe('runtime approvals', () => {
    beforeEach(() => seed([], sendPermission))

    it('binds only the offered denial before the runtime snapshot and enforces it in details', () => {
      receive(offer([deny]))
      render(<MobileApprovalDock sessionId={SESSION} />)
      expect(screen.queryByRole('region')).toBeNull()
      receive(runtimeCard, { type: 'antigravity_session', state: 'active', snapshot: { runId: 'run', seq: 9 } })
      expect(screen.queryByRole('button', { name: /Allow|Deny and explain/ })).toBeNull()
      expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled()
      fireEvent.click(screen.getByRole('button', { name: 'View details' }))
      const sheet = within(screen.getByRole('dialog'))
      expect(sheet.queryByRole('button', { name: /^Allow/ })).toBeNull()
      fireEvent.click(sheet.getByRole('button', { name: /^Deny: / }))
      expect(sendPermission(SESSION, runtimeCard.requestId, false)).toBe(false)
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(SESSION, {
        type: 'permission_response', requestId: runtimeCard.requestId, allowed: false,
      })
    })

    it('keeps unknown, ambiguous and missing offers read-only without blocking a later decision', () => {
      const invalid = [
        { id: 'x', effect: 'other', label: 'Allow' }, { id: 'y', effect: 'allow-session', label: 'Session' },
        once, { ...once, id: 'also' }, deny, { ...deny, id: 'no2' }, always, { ...always, id: 'another' },
      ] as const
      receive(offer([...invalid]), { ...runtimeCard, allowAlwaysLabel: always.label })
      render(<MobileApprovalDock sessionId={SESSION} stopButton={<button>Stop</button>} />)
      expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
      expect(screen.queryByRole('button', { name: /Allow|Deny|Always/ })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'View details' }))
      expect(within(screen.getByRole('dialog')).queryByRole('button', { name: /Allow|Deny|Always/ })).toBeNull()
      receive({ ...runtimeCard, requestId: 'legacy', toolName: 'RuntimeTool' }, { ...edit, type: 'permission_request' })
      expect(screen.getByTestId('mobile-approval-dock')).toHaveTextContent('3 of 3')
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(sendPermission(SESSION, 'legacy', true)).toBe(false)
      expect(wsManager.send).not.toHaveBeenCalled()
    })

    it('matches the only persistent scope on a replay older than the active snapshot', () => {
      receive({ type: 'antigravity_session', state: 'active', snapshot: { runId: 'run', seq: 9 } },
        offer([always, once, { ...once, id: 'second' }]), { ...runtimeCard, allowAlwaysLabel: 'Different' })
      render(<PermissionDialog sessionId={SESSION} {...runtimeCard} />)
      expect(screen.queryByRole('button', { name: /Different|Allow|Deny/ })).toBeNull()
      expect(sendPermission(SESSION, runtimeCard.requestId, true, { rule: 'always' })).toBe(false)
      receive(offer([always]), { ...runtimeCard, allowAlwaysLabel: always.label })
      expect(screen.queryByRole('button', { name: /^(Allow:|Deny:)/ })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /^Always in this folder:/ }))
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(SESSION, {
        type: 'permission_response', requestId: runtimeCard.requestId, allowed: true, rule: 'always',
      })
      expect(useChatStore.getState().sessions[SESSION]?.runtimeSnapshot?.seq).toBe(9)
    })

    it('rejects unsupported direct responses before sending or applying an override', () => {
      const id = runtimeCard.requestId
      receive(runtimeCard)
      expect(sendPermission(SESSION, id, true)).toBe(false)
      receive(offer([once, deny]), runtimeCard)
      expect(sendPermission(SESSION, id, true, { rule: 'always' })).toBe(false)
      expect(sendPermission(SESSION, id, false, { denyMessage: 'why' })).toBe(false)
      expect(sendPermission(SESSION, id, true, { updatedInput: { answers: { q: 'x' } } })).toBe(false)
      expect(sendPermission(SESSION, id, true, { runtimeOverride: { providerId: null, modelId: 'other' } })).toBe(false)
      expect(sendPermission(SESSION, id, true, { attachments: [{ type: 'image', data: 'eA==' }] })).toBe(false)
      expect(sendPermission(SESSION, id, true, { permissionUpdates: [{ type: 'setMode', mode: 'plan', destination: 'session' }] })).toBe(false)
      expect(wsManager.send).not.toHaveBeenCalled()
      expect(sendPermission(SESSION, id, true)).toBe(true)
    })

    it('closes stale details and waits for the matching replacement card before accepting a decision', () => {
      receive(offer([once]), runtimeCard)
      render(<MobileApprovalDock sessionId={SESSION} />)
      fireEvent.click(screen.getByRole('button', { name: 'View details' }))
      const stale = screen.getByRole('button', { name: /^Allow: / })
      receive(offer([deny], { seq: 4 }))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(sendPermission(SESSION, runtimeCard.requestId, false)).toBe(false)
      receive({ ...runtimeCard, input: { command: 'other' } })
      fireEvent.click(stale)
      expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Deny' })).toBeVisible()
      expect(wsManager.send).not.toHaveBeenCalled()
    })

    it('never applies a click on the old command to a replacement with the same action', () => {
      receive(offer([once]), runtimeCard)
      render(<>
        <MobileApprovalDock sessionId={SESSION} />
        <PermissionDialog sessionId={SESSION} {...runtimeCard} />
      </>)
      const oldDock = screen.getByRole('button', { name: 'Allow' })
      const oldDetail = screen.getByRole('button', { name: /^Allow: bun run build/ })
      receive(offer([once], { seq: 4 }), { ...runtimeCard, input: { command: 'replacement' } })
      fireEvent.click(oldDock)
      fireEvent.click(oldDetail)
      expect(wsManager.send).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: /^Allow: replacement/ }))
      expect(wsManager.send).toHaveBeenCalledTimes(1)
    })

    it('requires an offered form and answers and preserves the existing question submission', () => {
      const card = { ...runtimeCard, toolName: 'AskUserQuestion', input: question.input }
      receive(offer([], { approval: { kind: 'user-input', title: 'Channel', options: [once, deny] } }), card)
      expect(sendPermission(SESSION, card.requestId, true)).toBe(false)
      expect(sendPermission(SESSION, card.requestId, true, { updatedInput: { answers: {} } })).toBe(false)
      expect(sendPermission(SESSION, card.requestId, true, {
        updatedInput: { answers: { q: 'a' } }, attachments: [{ type: 'image', data: 'eA==' }],
      })).toBe(false)
      render(<MobileApprovalDock sessionId={SESSION} />)
      fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
      fireEvent.click(screen.getByRole('button', { name: 'Stable' }))
      fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
      expect(wsManager.send).toHaveBeenLastCalledWith(SESSION, expect.objectContaining({
        type: 'permission_response', requestId: card.requestId, allowed: true,
        updatedInput: expect.objectContaining({ answers: { 'Which channel should the release go to?': 'Stable' } }),
      }))
    })

    it('expires an offer on resolution even if a stale replay beats the permission receipt', () => {
      const stale = offer([once])
      receive(stale, runtimeCard, offer([], { kind: 'approval.resolved', seq: 4 }), stale, runtimeCard)
      expect(sendPermission(SESSION, runtimeCard.requestId, true)).toBe(false)
      expect(wsManager.send).not.toHaveBeenCalled()
    })

    it('retires an inline answer when the runtime replaces the form behind the same request id', () => {
      const card = { ...runtimeCard, toolName: 'AskUserQuestion', input: question.input }
      const form = (seq: number) => offer([], {
        seq, approval: { kind: 'user-input', title: 'Channel', options: [once, deny] },
      })
      receive(form(3), card)
      render(<AskUserQuestion sessionId={SESSION} requestId={card.requestId} toolUseId={bash.toolUseId!} input={card.input} />)
      fireEvent.click(screen.getByRole('button', { name: 'Stable' }))
      receive(form(3), card)
      const stale = screen.getByRole('button', { name: 'Submit' })
      expect(stale).toBeEnabled()
      receive(form(4))
      fireEvent.click(stale)
      expect(vi.mocked(wsManager.send).mock.calls.some(([, message]) => message.type === 'permission_response')).toBe(false)
      receive(card)
      expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: 'Beta' }))
      fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
      expect(wsManager.send).toHaveBeenLastCalledWith(SESSION, expect.objectContaining({
        type: 'permission_response', requestId: card.requestId, allowed: true,
        updatedInput: expect.objectContaining({ answers: { 'Which channel should the release go to?': 'Beta' } }),
      }))
    })

    it.each([
      { type: 'antigravity_session', state: 'resume' },
      { type: 'permission_resolved', requestId: runtimeCard.requestId, permissionType: 'tool', allowed: false },
      { type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false },
      { type: 'message_complete', usage: { input_tokens: 0, output_tokens: 0 } },
    ] satisfies ServerMessage[])('does not reauthorize a late replay after $type', terminal => {
      receive(offer([once]), runtimeCard, terminal, offer([once]), runtimeCard)
      expect(sendPermission(SESSION, runtimeCard.requestId, true)).toBe(false)
      expect(wsManager.send).not.toHaveBeenCalled()
    })

    it('drops a completed turn before the engine snapshot without retiring another turn', () => {
      const turnId = '00000000-0000-4000-8000-000000000002'
      const requestId = `runtime:${turnId}:cmd`
      receive(offer([once]), runtimeCard, offer([deny], { turnId, seq: 4 }), { ...runtimeCard, requestId },
        offer([], { kind: 'turn.completed', seq: 5 }))
      expect(sendPermission(SESSION, runtimeCard.requestId, true)).toBe(false)
      expect(sendPermission(SESSION, requestId, false)).toBe(true)
    })

    it('does not carry approvals across runs, resolutions or authoritative removal', () => {
      const active = { type: 'antigravity_session', state: 'active', snapshot: { runId: 'run', seq: 1 } } as const
      const id = runtimeCard.requestId
      receive(active, offer([once]), runtimeCard, { ...active, snapshot: { runId: 'new', seq: 1 } })
      expect(sendPermission(SESSION, id, true)).toBe(false)
      receive(offer([once]), runtimeCard)
      expect(sendPermission(SESSION, id, true)).toBe(false)
      receive(offer([once], { runId: 'new', requestId: 'later' }), { ...runtimeCard, requestId: id + '2' })
      expect(sendPermission(SESSION, id + '2', true)).toBe(false)
      const later = `runtime:${runtime.turnId}:later`
      receive({ ...runtimeCard, requestId: later }, offer([], { kind: 'approval.resolved', requestId: 'later', runId: 'new', seq: 4 }))
      expect(sendPermission(SESSION, later, true)).toBe(false)
      receive({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false }, { ...runtimeCard, requestId: later })
      expect(sendPermission(SESSION, later, true)).toBe(false)
      expect(wsManager.send).not.toHaveBeenCalled()
    })

    it('cannot inherit a missing scope or tool identity, or decide a replacement card alone', () => {
      const id = runtimeCard.requestId
      receive(offer([always]), { ...runtimeCard, allowAlwaysLabel: always.label },
        offer([always], { seq: 4 }), runtimeCard)
      expect(sendPermission(SESSION, id, true, { rule: 'always' })).toBe(false)
      receive(offer([once], { seq: 5 }), { ...runtimeCard, toolUseId: undefined })
      expect(sendPermission(SESSION, id, true)).toBe(false)
      receive(offer([once], { seq: 6 }), runtimeCard, { ...runtimeCard, input: { command: 'different' } })
      expect(sendPermission(SESSION, id, true)).toBe(false)
      expect(wsManager.send).not.toHaveBeenCalled()
    })

    it.each([
      { ...runtimeCard, toolUseId: 'another' },
      { ...runtimeCard, requestInstanceId: 'sdk' },
      { ...runtimeCard, toolName: 'ExitPlanMode', input: plan.input },
      { ...runtimeCard, toolName: 'AskUserQuestion', input: question.input },
    ])('never falls through to ordinary $toolName actions on a mismatched runtime card', card => {
      receive(offer([once, deny]), card)
      render(<MobileApprovalDock sessionId={SESSION} />)
      expect(screen.queryByRole('button', { name: /Allow|Deny|Answer|Review the plan/ })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'View details' }))
      expect(within(screen.getByRole('dialog')).queryByRole('button', { name: /Allow|Deny|Approve|Submit/ })).toBeNull()
      expect(sendPermission(SESSION, card.requestId, true)).toBe(false)
      expect(wsManager.send).not.toHaveBeenCalled()
    })
  })

  it('shows a failed send on the active tool in both approval surfaces', () => {
    seed([{ ...bash, approvalError: 'permission.notSent' }])
    const view = render(<MobileApprovalDock sessionId={SESSION} />)
    expect(screen.getByRole('alert')).toHaveTextContent(t('permission.notSent'))
    view.rerender(<PermissionDialog sessionId={SESSION} {...bash} />)
    expect(screen.getByRole('alert')).toHaveTextContent(t('permission.notSent'))
  })

  it('describes the current approval error on refocus and clears it when retrying', () => {
    seed([bash], sendPermission)
    render(<MobileApprovalDock sessionId={SESSION} />)
    const deny = screen.getByRole('button', { name: 'Deny' })
    vi.mocked(wsManager.send).mockImplementationOnce(() => { throw new Error('offline') })
    fireEvent.click(deny)
    const error = screen.getByRole('alert')
    const group = screen.getByRole('group')
    deny.focus()
    expect(deny).toHaveFocus()
    expect(group).toHaveAttribute('aria-describedby', error.id)
    expect(group).toHaveAccessibleDescription(t('permission.notSent'))
    expect(deny).toHaveAccessibleDescription(t('permission.notSent'))
    fireEvent.click(screen.getByRole('button', { name: 'Deny and explain why' }))
    expect(screen.getByLabelText('Reason for denying')).toHaveAccessibleDescription(t('permission.notSent'))
    fireEvent.click(deny)
    expect(wsManager.send).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(group).not.toHaveAttribute('aria-describedby')
    expect(deny).not.toHaveAttribute('aria-describedby')
    expect(screen.getByLabelText('Reason for denying')).not.toHaveAttribute('aria-describedby')
    receive({ type: 'permission_request', ...edit })
    expect(screen.getByRole('group')).not.toHaveAttribute('aria-describedby')
    expect(screen.getByRole('button', { name: 'Deny' })).not.toHaveAccessibleDescription()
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

  it('keeps the denial field outside the scrolling actions and resets the scroll only for a new request', () => {
    const current = {
      ...bash, requestInstanceId: 'first', allowAlwaysLabel: 'scope/'.repeat(70),
      displayName: 'Agent'.repeat(60), approvalError: 'permission.notSent' as const,
    }
    seed([current])
    const stop = vi.fn()
    render(<MobileApprovalDock sessionId={SESSION} stopButton={<button onClick={stop}>Stop</button>} />)
    const dock = screen.getByTestId('mobile-approval-dock')
    expect(dock.className).toContain('var(--touch-h5-viewport-height,100dvh)')
    const body = screen.getByRole('heading').closest('.overflow-y-auto')!
    expect(body).toHaveClass('min-h-0', 'overscroll-contain')
    for (const name of ['Stop', 'Allow', 'Deny', 'View details', current.allowAlwaysLabel]) {
      expect(body).toContainElement(screen.getByRole('button', { name }))
    }
    expect(body).toContainElement(screen.getByRole('alert'))
    fireEvent.click(screen.getByRole('button', { name: 'Deny and explain why' }))
    const field = screen.getByLabelText('Reason for denying')
    expect(field).toHaveFocus()
    expect(body).not.toContainElement(field)
    expect(field.closest('form')).toHaveClass('shrink-0')
    expect(screen.getByRole('button', { name: 'Deny with this reason' })).toHaveClass('h-11', 'w-11', 'shrink-0')
    body.scrollTop = 100
    fireEvent.change(field, { target: { value: 'Check the path' } })
    act(() => seed([{ ...current }]))
    expect(body.scrollTop).toBe(100)
    expect(field).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(stop).toHaveBeenCalledOnce()
    expect(respondToPermission).not.toHaveBeenCalled()
    act(() => seed([{ ...current, requestInstanceId: 'second' }]))
    expect(screen.getByRole('heading').closest('.overflow-y-auto')?.scrollTop).toBe(0)
    expect(screen.queryByLabelText('Reason for denying')).toBeNull()
  })

  it('shares short-screen space with a legacy Computer Use notice without mixing same-ID decisions', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    try {
      seed([bash])
      receive({
        type: 'computer_use_permission_request', requestId: bash.requestId,
        request: { requestId: bash.requestId, reason: 'Read the screen '.repeat(50), apps: [], requestedFlags: {}, screenshotFiltering: 'native' },
      })
      render(<><div><PairedComputerUseNotice sessionId={SESSION} /></div><MobileApprovalDock sessionId={SESSION} /></>)
      const notice = screen.getByRole('region', { name: 'Computer Use' })
      expect(notice.className).toContain('var(--touch-h5-viewport-height,100dvh)')
      expect(notice).toHaveClass('only:overflow-y-auto')
      const dock = screen.getByTestId('mobile-approval-dock')
      expect(dock).toHaveClass('max-h-[calc(var(--touch-h5-viewport-height,100dvh)*0.3)]')
      fireEvent.click(within(dock).getByRole('button', { name: 'Deny and explain why' }))
      const field = screen.getByLabelText('Reason for denying')
      fireEvent.change(field, { target: { value: 'Check first' } })
      fireEvent.click(within(notice).getByRole('button', { name: 'Deny' }))
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(SESSION, expect.objectContaining({
        type: 'computer_use_permission_response', requestId: bash.requestId,
      }))
      receive({ type: 'permission_resolved', permissionType: 'computer_use', requestId: bash.requestId, allowed: false })
      expect(notice).not.toBeInTheDocument()
      expect(dock).toHaveClass('max-h-[calc(var(--touch-h5-viewport-height,100dvh)*0.4)]')
      expect(field).toHaveValue('Check first')
      fireEvent.click(screen.getByRole('button', { name: 'Deny with this reason' }))
      expect(respondToPermission).toHaveBeenCalledExactlyOnceWith(SESSION, bash.requestId, false, { denyMessage: 'Check first' })
    } finally {
      host.mockRestore()
    }
  })

  it('disables stale decisions until the connected session finishes its snapshot', () => {
    seed([bash])
    const sync = (ready: boolean) => act(() => useChatStore.setState(state => ({
      sessions: { [SESSION]: { ...state.sessions[SESSION]!, connectionSnapshotReady: ready } },
    })))
    render(<MobileApprovalDock sessionId={SESSION} />)
    sync(false)
    for (const name of ['Allow', 'Deny', 'Allow for session', 'Deny and explain why']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    const action = screen.getByRole('button', { name: /^Allow: / })
    expect(action).toBeDisabled()
    fireEvent.click(action)
    expect(respondToPermission).not.toHaveBeenCalled()
    sync(true)
    fireEvent.click(screen.getByRole('button', { name: /^Allow: / }))
    expect(respondToPermission).toHaveBeenCalledExactlyOnceWith(SESSION, bash.requestId, true)
  })

  it('associates a Computer Use send error with only its own refusal until a successful retry', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    try {
      seed([])
      for (const requestId of ['first', 'second']) {
        receive({
          type: 'computer_use_permission_request', requestId,
          request: { requestId, reason: requestId, apps: [], requestedFlags: {}, screenshotFiltering: 'native' },
        })
      }
      render(<PairedComputerUseNotice sessionId={SESSION} />)
      const [first, second] = screen.getAllByRole('button', { name: 'Deny' })
      if (!first || !second) throw new Error('Expected both pending refusals')
      vi.mocked(wsManager.send).mockImplementationOnce(() => { throw new Error('offline') })
      fireEvent.click(second)
      const alert = screen.getByRole('alert')
      first.focus()
      expect(first).not.toHaveAccessibleDescription()
      second.focus()
      expect(second).toHaveFocus()
      expect(second).toHaveAttribute('aria-describedby', alert.id)
      expect(second).toHaveAccessibleDescription(t('permission.notSent'))
      receive({ type: 'permission_resolved', permissionType: 'computer_use', requestId: 'first', allowed: false })
      expect(second).toHaveAccessibleDescription(t('permission.notSent'))
      fireEvent.click(second)
      expect(wsManager.send).toHaveBeenCalledTimes(2)
      expect(wsManager.send).toHaveBeenLastCalledWith(SESSION, expect.objectContaining({
        type: 'computer_use_permission_response', requestId: 'second',
      }))
      expect(screen.queryByRole('alert')).toBeNull()
      expect(second).not.toHaveAttribute('aria-describedby')
    } finally {
      host.mockRestore()
    }
  })

  it('keeps paired Computer Use refusal bound to the current host, request and snapshot', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    try {
      seed([])
      const prompt = (name: string) => receive({
        type: 'computer_use_permission_request', requestId: 'screen',
        request: {
          requestId: 'screen', reason: 'Check this document', requestedFlags: {}, screenshotFiltering: 'native',
          apps: [{ requestedName: name, isSentinel: false, alreadyGranted: true, proposedTier: 'full' }],
        },
      })
      prompt('Private app A')
      render(<PairedComputerUseNotice sessionId={SESSION} />)
      const notice = within(screen.getByRole('region', { name: 'Computer Use' }))
      const deny = () => notice.getByRole('button', { name: 'Deny' })
      const refresh = () => notice.getByRole('button', { name: 'Recheck Status' })
      const previous = deny()
      prompt('Private app B')
      fireEvent.click(previous)
      expect(wsManager.send).not.toHaveBeenCalled()
      expect(notice.queryByText(/Private app/)).toBeNull()
      expect(notice.getAllByRole('button')).toHaveLength(2)
      act(() => useChatStore.setState(state => ({
        sessions: { [SESSION]: { ...state.sessions[SESSION]!, connectionSnapshotReady: false } },
      })))
      expect(deny()).toBeDisabled()
      fireEvent.click(refresh())
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(SESSION, { type: 'sync_state' })
      receive({ type: 'permission_requests_snapshot', computerUseRequestIds: ['screen'], turnActive: true })
      expect(deny()).toBeEnabled()
      const second = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      second.connected = true
      host.mockReturnValue(second)
      fireEvent.click(deny())
      fireEvent.click(refresh())
      expect(wsManager.send).toHaveBeenCalledTimes(1)
      host.mockReturnValue(workspace)
      fireEvent.click(deny())
      fireEvent.click(deny())
      expect(wsManager.send).toHaveBeenCalledTimes(2)
      expect(wsManager.send).toHaveBeenLastCalledWith(SESSION, {
        type: 'computer_use_permission_response', requestId: 'screen', response: {
          granted: [], denied: [{ bundleId: 'Private app B', reason: 'user_denied' }], userConsented: false,
          flags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false },
        },
      })
    } finally {
      host.mockRestore()
    }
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

  it('keeps IME candidate keys and implicit submissions from sending a denial', () => {
    seed([{ ...bash, requestInstanceId: 'active' }], sendPermission)
    const outside = vi.fn()
    render(<div onKeyDown={outside}><MobileApprovalDock sessionId={SESSION} /></div>)
    fireEvent.click(screen.getByRole('button', { name: 'Deny and explain why' }))
    const field = screen.getByLabelText('Reason for denying')
    fireEvent.compositionStart(field)
    fireEvent.change(field, { target: { value: '先检查路径' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })
    fireEvent.submit(field.closest('form')!)
    expect(wsManager.send).not.toHaveBeenCalled()
    expect(outside).not.toHaveBeenCalled()
    expect(field).toHaveFocus()
    expect(field).toHaveValue('先检查路径')
    fireEvent.compositionEnd(field)
    fireEvent.submit(field.closest('form')!)
    expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(SESSION, {
      type: 'permission_response', requestId: bash.requestId, requestInstanceId: 'active',
      allowed: false, denyMessage: '先检查路径',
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

  it('keeps a long plan identity out of the scrolling feedback and actions in the shared sheet', () => {
    const actor = 'reviewer-'.repeat(50)
    seed([{ ...plan, agentId: actor }])
    render(<MobileApprovalDock sessionId={SESSION} />)
    const trigger = screen.getByRole('button', { name: 'Review the plan' })
    trigger.focus()
    fireEvent.click(trigger)
    const sheet = screen.getByRole('dialog')
    expect(sheet).toHaveAccessibleName(expect.stringContaining(actor))
    expect(sheet.querySelector('.line-clamp-2')).toHaveTextContent(actor)
    const body = within(sheet).getByRole('textbox').closest('.overflow-y-auto')
    if (!body) throw new Error('Missing scrollable plan feedback')
    expect(body).toHaveClass('min-h-0', 'overscroll-contain', '[&_.workbench-multiline]:h-auto')
    expect(body).toContainElement(within(sheet).getByRole('button', { name: t('permission.planKeepPlanning') }))
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(respondToPermission).not.toHaveBeenCalled()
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
