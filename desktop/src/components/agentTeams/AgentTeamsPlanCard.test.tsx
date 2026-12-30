import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as phone from '@/lib/phoneWorkspace'
import { endConnection } from '@/api/connectionLifetime'
import { teamPlansApi, type TeamRuntimeControl } from '@/api/teamPlans'
import { wsManager } from '@/api/websocket'
import { ToastContainer } from '@/components/layout/Toast'
import { t } from '@/i18n'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useUIStore } from '@/stores/uiStore'
import { useTeamPlanStore } from '@/stores/teamPlanStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSessionRuntimeStore } from '@/stores/sessionRuntimeStore'
import { useProviderStore } from '@/stores/providerStore'
import { AgentTeamsPlanCard } from './AgentTeamsPlanCard'
import type { TeamPlanRecord } from '../../../../src/shared/teamPlan'

vi.mock('@/api/teamPlans', () => ({ teamPlansApi: { get: vi.fn(), save: vi.fn(), act: vi.fn(), control: vi.fn() } }))
vi.mock('@/components/controls/ModelSelector', () => ({
  ModelSelector: (props: { ariaLabel: string; runtimeSelection: { providerId: string | null; modelId: string; effortLevel?: string }; onRuntimeSelectionChange: (value: { providerId: string | null; modelId: string; effortLevel?: string }) => void; onEffortChange?: (level: string) => void; disabled?: boolean; runtimeKey?: string; effortEditable?: boolean }) => (
    <>
      <button aria-label={props.ariaLabel} disabled={props.disabled} data-runtime-key={props.runtimeKey} onClick={() => props.onRuntimeSelectionChange({ providerId: 'economy', modelId: 'cheap' })}>
        {props.runtimeSelection.providerId ?? 'official'} / {props.runtimeSelection.modelId}
      </button>
      {/* The real selector's effort pill: same runtime, new effort. */}
      {props.effortEditable && (
        <button aria-label={`${props.ariaLabel} effort`} disabled={props.disabled} onClick={() => props.onEffortChange ? props.onEffortChange('low') : props.onRuntimeSelectionChange({ ...props.runtimeSelection, effortLevel: 'low' })}>
          {props.runtimeSelection.effortLevel ?? 'default'}
        </button>
      )}
    </>
  ),
}))

function fixture(): TeamPlanRecord {
  return {
    schemaVersion: 1, planId: 'plan', sessionId: 'session', teamName: 'Test team', incarnationId: 'incarnation', revision: 1,
    state: 'review_pending', workDir: '/tmp/fixture', createdAt: 1, updatedAt: 1,
    leaderRuntime: { providerId: 'claude-official', modelId: 'leader' },
    agentCatalog: { engineer: { systemPrompt: 'Engineer', source: 'built-in' }, reviewer: { systemPrompt: 'Review', source: 'userSettings' } },
    members: [
      { id: 'build', name: 'Builder', agentType: 'engineer', prompt: 'Implement', runtime: { providerId: 'fast', modelId: 'small' }, suggestedRuntime: { providerId: 'fast', modelId: 'small' } },
      { id: 'review', name: 'Reviewer', agentType: 'reviewer', prompt: 'Review', runtime: { providerId: 'strong', modelId: 'large' }, suggestedRuntime: { providerId: 'strong', modelId: 'large' } },
    ],
    tasks: [{ id: 'task', subject: 'Implement task', ownerId: 'build', dependencies: [] }],
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useSettingsStore.setState({ locale: 'en' })
  useTeamPlanStore.setState({ bySession: {}, reviewTarget: undefined })
  useProviderStore.setState({ providers: [] })
  useSessionRuntimeStore.setState({ selections: {} })
  vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: fixture() })
})

async function open() {
  render(<AgentTeamsPlanCard sessionId="session" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Review configuration' }))
}

describe('AgentTeamsPlanCard', () => {
  it.each([
    { planId: 'plan', incarnationId: 'incarnation', expectedRevision: 1, opens: true },
    { planId: 'replaced', incarnationId: 'incarnation', expectedRevision: 1, opens: false },
    { planId: 'plan', incarnationId: 'previous-team', expectedRevision: 1, opens: false },
    { planId: 'plan', incarnationId: 'incarnation', expectedRevision: 2, opens: false },
  ])('opens only the exact pending plan requested from the task list $planId/$incarnationId/$expectedRevision', async ({ opens, ...identity }) => {
    useTeamPlanStore.setState({ reviewTarget: { sessionId: 'session', ...identity } })
    render(<AgentTeamsPlanCard sessionId="session" />)
    await waitFor(() => expect(useTeamPlanStore.getState().reviewTarget).toBeUndefined())
    expect(!!screen.queryByRole('dialog')).toBe(opens)
    expect(teamPlansApi.act).not.toHaveBeenCalled()
    expect(teamPlansApi.save).not.toHaveBeenCalled()
  })

  it.each(['local', 'LAN', 'public'])('offers only reachable Android plan actions on %s', async device => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (device === 'local') workspace.projectRoot = '/projects'
    workspace.remote = device === 'public'
    const mock = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    onTestFinished(() => { mock.mockRestore() })
    const interrupted = { ...fixture(), state: 'interrupted' as const }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: interrupted })
    await open()
    const recover = screen.queryByRole('button', { name: 'Restore paused team' })
    if (workspace.remote) expect(recover).toBeNull()
    else expect(recover).toBeEnabled()
    vi.mocked(teamPlansApi.act).mockResolvedValueOnce({ plan: { ...interrupted, revision: 2, state: 'cancelled' } })
    fireEvent.click(screen.getByRole('button', { name: 'End team' }))
    await waitFor(() => expect(useTeamPlanStore.getState().bySession.session?.plan?.state).toBe('cancelled'))
    expect(teamPlansApi.act).toHaveBeenCalledExactlyOnceWith(interrupted, 'end', expect.any(String), undefined)
    const plan = { ...fixture(), state: 'running' as const, planId: 'next' }
    const control: TeamRuntimeControl = { revision: 2, state: 'partial', members: [
      { ...plan.members[0]!, sessionId: 'worker', state: 'start_failed', requestIds: [], selectable: true },
      { ...plan.members[1]!, sessionId: 'reviewer', state: 'running', requestIds: [], selectable: false },
    ] }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan, control })
    await act(async () => useTeamPlanStore.getState().refresh('session'))
    expect(screen.getByRole('status')).toHaveTextContent('Paused · 1/2')
    expect(Boolean(screen.queryByRole('button', { name: 'Pause' }))).toBe(!workspace.remote)
    expect(Boolean(screen.queryByRole('button', { name: /Resume/ }))).toBe(!workspace.remote)
    expect(teamPlansApi.control).not.toHaveBeenCalled()
  })

  it.each(['LAN', 'public'])('counts confirmed holds separately from unknown exits on %s', async device => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.remote = device === 'public'
    const mock = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    onTestFinished(() => { mock.mockRestore() })
    const plan: TeamPlanRecord = { ...fixture(), state: 'running' }
    const control: TeamRuntimeControl = { revision: 1, state: 'partial', members: [
      { ...plan.members[0]!, sessionId: 'worker', state: 'paused', requestIds: [], selectable: true },
      { ...plan.members[1]!, sessionId: 'reviewer', state: 'waiting_approval', requestIds: ['approval'], selectable: false },
      { ...plan.members[1]!, id: 'check', name: 'Check', sessionId: 'check', state: 'unknown', requestIds: [], selectable: false },
    ] }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan, control })
    render(<AgentTeamsPlanCard sessionId="session" />)
    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('Paused · 2/3')
    if (workspace.remote) {
      expect(status).toHaveTextContent('Read only')
      expect(status).not.toHaveTextContent('available to resume')
      expect(screen.queryByRole('button', { name: /Resume/ })).toBeNull()
    } else {
      expect(status).toHaveTextContent('1 available to resume')
      expect(screen.getByRole('checkbox', { name: 'Check' })).toBeDisabled()
      expect(screen.getByRole('checkbox', { name: 'Reviewer' })).toBeDisabled()
      expect(screen.getByRole('button', { name: /Resume/ })).toBeDisabled()
    }

    vi.mocked(teamPlansApi.get).mockResolvedValue({
      plan, control: { ...control, revision: 2, members: [control.members[2]!] },
    })
    await act(async () => useTeamPlanStore.getState().refresh('session'))
    expect(screen.getByRole('status')).toHaveTextContent('Paused · 0/1')
    expect(screen.queryByRole('button', { name: /Resume/ })).toBeNull()
    expect(teamPlansApi.control).not.toHaveBeenCalled()
  })

  it.each(['local', 'LAN'])('keeps Android team recovery on %s paused until the user resumes a selected member', async device => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (device === 'local') workspace.projectRoot = '/projects'
    const mock = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    onTestFinished(() => { mock.mockRestore() })
    const interrupted: TeamPlanRecord = { ...fixture(), state: 'interrupted' }
    const plan: TeamPlanRecord = { ...interrupted, state: 'running', revision: 2 }
    const control: TeamRuntimeControl = { revision: 1, state: 'paused', members: [
      { ...plan.members[0]!, sessionId: 'worker', state: 'paused', requestIds: [], selectable: true },
      { ...plan.members[1]!, sessionId: 'reviewer', state: 'unknown', requestIds: [], selectable: false },
    ] }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: interrupted })
    await open()
    const recover = screen.getByRole('button', { name: 'Restore paused team' })
    vi.mocked(teamPlansApi.act).mockResolvedValueOnce({ plan, control })
    fireEvent.click(recover)
    const resume = await screen.findByRole('button', { name: /Resume/ })
    expect(teamPlansApi.act).toHaveBeenCalledExactlyOnceWith(interrupted, 'recover', expect.any(String), undefined)
    expect(screen.getByRole('status')).toHaveTextContent('Paused')
    expect(screen.getByRole('checkbox', { name: 'Reviewer' })).toBeDisabled()
    expect(resume).toBeDisabled()
    expect(teamPlansApi.control).not.toHaveBeenCalled()
    vi.mocked(teamPlansApi.control).mockResolvedValueOnce({ plan, control: { ...control, state: 'partial', revision: 2 } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Builder' }))
    fireEvent.click(resume)
    await waitFor(() => expect(useTeamPlanStore.getState().bySession.session?.control?.revision).toBe(2))
    expect(teamPlansApi.control).toHaveBeenCalledExactlyOnceWith(plan, 'resume', 1, expect.any(String), [
      { id: 'build', sessionId: 'worker' },
    ])
  })

  it('freezes a running roster and resumes only the failed member with the selected model', async () => {
    const plan: TeamPlanRecord = { ...fixture(), state: 'running' }
    const runtime = plan.members[0]!.runtime
    const control: TeamRuntimeControl = { revision: 4, state: 'running', members: [
      { id: 'build', name: 'Builder', sessionId: 'worker-b', runtime, state: 'start_failed', selectable: false, requestIds: [] },
      { id: 'review', name: 'Reviewer', sessionId: 'worker-r', runtime, state: 'waiting_approval', selectable: false, requestIds: ['approval'] },
      { id: 'test', name: 'Tester', sessionId: 'worker-t', runtime, state: 'completed', selectable: false, requestIds: [] },
    ] }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan, control })
    vi.mocked(teamPlansApi.control).mockResolvedValueOnce({ plan, control: {
      revision: 5, state: 'paused', members: control.members.map(member => ({ ...member, selectable: member.id === 'build' })),
    } }).mockResolvedValueOnce({ plan, control: { ...control, revision: 6 } })
    render(<AgentTeamsPlanCard sessionId="session" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Pause' }))
    expect(teamPlansApi.control).toHaveBeenCalledWith(plan, 'pause', 4, expect.any(String), undefined)
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Builder' })).toBeEnabled())
    expect(screen.getByRole('checkbox', { name: 'Reviewer' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: 'Tester' })).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Builder' }))
    fireEvent.click(screen.getByRole('button', { name: 'Builder · Provider and model' }))
    fireEvent.click(screen.getByRole('button', { name: /Resume/ }))
    expect(teamPlansApi.control).toHaveBeenLastCalledWith(plan, 'resume', 5, expect.any(String), [
      { id: 'build', sessionId: 'worker-b', runtime: { providerId: 'economy', modelId: 'cheap' } },
    ])
    await waitFor(() => expect(useTeamPlanStore.getState().bySession.session?.control?.revision).toBe(6))
    expect(teamPlansApi.act).not.toHaveBeenCalled()
  })

  it('keeps a long team name inside the inherited conversation width', async () => {
    const plan = fixture()
    plan.teamName = 'repository-validation-'.repeat(20)
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    render(<AgentTeamsPlanCard sessionId="session" />)
    const name = await screen.findByRole('heading', { name: plan.teamName })
    expect(name).toHaveClass('truncate')
    expect(name).toHaveAttribute('title', plan.teamName)
    expect(name.closest('section')).toHaveClass('min-w-0', 'max-w-full')
    expect(screen.getByTestId('team-plan-open').parentElement).toHaveClass('flex-wrap')
  })

  it('uses the modal content width for its roster and detail columns', async () => {
    await open()
    const editor = screen.getByRole('dialog').querySelector('.team-plan-editor')!
    expect(editor).toHaveClass('@container')
    const roster = screen.getByRole('navigation')
    const layout = roster.closest('aside')!.parentElement!
    expect(layout).toHaveClass('@min-[760px]:grid-cols-[244px_minmax(0,1fr)]')
    // Detail fields must respond to the remaining column, not the modal width.
    expect(layout.lastElementChild).toHaveClass('@container')
    expect(editor.innerHTML).not.toMatch(/(?:sm|md):grid-cols/)
    const model = screen.getByRole('button', { name: 'Builder · Provider and model' })
    expect(model.parentElement!.parentElement).toHaveClass('@min-[560px]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]')
  })

  it('focuses one member at a time and preserves edits when navigating the roster', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Builder · Provider and model' }))
    fireEvent.click(screen.getByRole('button', { name: 'Configure Reviewer' }))
    expect(screen.queryByRole('button', { name: 'Builder · Provider and model' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reviewer · Provider and model' })).toHaveTextContent('strong / large')
    fireEvent.click(screen.getByRole('button', { name: 'Configure Builder' }))
    expect(screen.getByRole('button', { name: 'Builder · Provider and model' })).toHaveTextContent('economy / cheap')
    expect(teamPlansApi.act).not.toHaveBeenCalled()
  })

  it('restores a pending plan with read-only lead and controlled member selection', async () => {
    await open()
    expect(screen.getByText('Lead agent (read-only): Claude official · leader')).toBeInTheDocument()
    expect(screen.getByText('Task complexity: Not provided')).toBeInTheDocument()
    const member = screen.getByRole('button', { name: 'Builder · Provider and model' })
    expect(member).not.toHaveAttribute('data-runtime-key')
    fireEvent.click(member)
    const draft = useTeamPlanStore.getState().bySession.session!.draft!
    expect(draft.members[0]!.runtime).toEqual({ providerId: 'economy', modelId: 'cheap' })
    expect(draft.members[1]!.runtime.modelId).toBe('large')
    expect(useTeamPlanStore.getState().bySession.session!.plan?.leaderRuntime.modelId).toBe('leader')
    expect(teamPlansApi.save).not.toHaveBeenCalled()
  })

  it('allows task assignment, preset changes, batch model selection and restoration', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Builder · Agent preset' }))
    fireEvent.click(screen.getByRole('option', { name: /reviewer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Implement task · Assigned member' }))
    fireEvent.click(screen.getByRole('option', { name: /^Reviewer/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all members' }))
    fireEvent.click(screen.getByRole('button', { name: 'Set model for selected members' }))
    let draft = useTeamPlanStore.getState().bySession.session!.draft!
    expect(draft.members.every(member => member.runtime.providerId === 'economy')).toBe(true)
    expect(draft.members[0]!.agentType).toBe('reviewer')
    expect(draft.tasks[0]!.ownerId).toBe('review')
    fireEvent.click(screen.getByRole('button', { name: 'Restore suggested models' }))
    draft = useTeamPlanStore.getState().bySession.session!.draft!
    expect(draft.members.map(member => member.runtime.modelId)).toEqual(['small', 'large'])
  })

  it.each([undefined, 'removed-member'])('shows an unassigned task accurately and blocks approval until assigned (%s)', async ownerId => {
    const plan = fixture()
    plan.tasks[0]!.ownerId = ownerId
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    await open()
    const owner = screen.getByRole('button', { name: 'Implement task · Assigned member' })
    expect(owner).toHaveTextContent('Unassigned')
    expect(screen.getByRole('alert')).toHaveTextContent('Assign this task to a member before approving.')
    expect(screen.getByRole('button', { name: 'Approve and launch' })).toBeDisabled()
    expect(teamPlansApi.act).not.toHaveBeenCalled()
    fireEvent.click(owner)
    fireEvent.click(screen.getByRole('option', { name: /^Reviewer/ }))
    expect(owner).toHaveTextContent('Reviewer')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve and launch' })).toBeEnabled()
  })

  it.each([
    ['Home', 'Builder', 'build'],
    ['End', 'Reviewer', 'review'],
    ['ArrowDown', 'Builder', 'build'],
    ['ArrowUp', 'Reviewer', 'review'],
  ])('navigates to an assignable member with %s from an unassigned task', async (key, name, id) => {
    const plan = fixture()
    plan.tasks[0]!.ownerId = undefined
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    await open()
    const owner = screen.getByRole('button', { name: 'Implement task · Assigned member' })
    fireEvent.keyDown(owner, { key: 'Enter' })
    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(owner).toHaveTextContent('Unassigned')
    expect(screen.getByTestId('team-plan-approve')).toBeDisabled()
    fireEvent.keyDown(list, { key })
    fireEvent.keyDown(list, { key: 'Enter', isComposing: true })
    expect(list).toHaveFocus()
    expect(screen.getByTestId('team-plan-save')).toBeDisabled()
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(owner).toHaveTextContent(name)
    expect(owner).toHaveFocus()
    expect(screen.getByTestId('team-plan-approve')).toBeEnabled()
    expect(useTeamPlanStore.getState().bySession.session!.draft!.tasks[0]!.ownerId).toBe(id)
    expect(teamPlansApi.save).not.toHaveBeenCalled()
    expect(teamPlansApi.act).not.toHaveBeenCalled()
  })

  it('keeps the owner list within the dialog scroller and returns focus on Escape', async () => {
    await open()
    const owner = screen.getByRole('button', { name: 'Implement task · Assigned member' })
    const anchor = owner.parentElement!
    const panel = owner.closest<HTMLElement>('.overflow-y-auto')!
    panel.style.overflowY = 'auto'
    panel.getBoundingClientRect = () => new DOMRect(0, 100, 480, 220)
    anchor.getBoundingClientRect = () => new DOMRect(240, 120, 160, 32)
    const offset = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) {
      return this.parentElement === anchor ? anchor : null
    })
    try {
      fireEvent.click(owner)
      const list = screen.getByRole('listbox')
      expect(panel).toContainElement(list)
      expect(list).toHaveStyle({ width: '100%' })
      expect(list).toHaveClass('top-full', 'overflow-y-auto')
      expect(parseFloat(list.style.maxHeight)).toBeGreaterThan(100)
      expect(parseFloat(list.style.maxHeight)).toBeLessThanOrEqual(320 - 152)

      // Prefer the requested side once the 200px list fits, even if there
      // is more space below the trigger.
      panel.getBoundingClientRect = () => new DOMRect(0, 100, 480, 620)
      anchor.getBoundingClientRect = () => new DOMRect(240, 340, 160, 32)
      fireEvent.scroll(panel)
      expect(list).toHaveClass('bottom-full')
      expect(list).toHaveStyle({ maxHeight: '200px' })
      expect(list).toHaveFocus()

      fireEvent.keyDown(list, { key: 'Escape', isComposing: true })
      expect(list).toHaveFocus()
      fireEvent.keyDown(list, { key: 'Escape' })
      expect(owner).toHaveFocus()
      expect(screen.queryByRole('listbox')).toBeNull()
      expect(screen.getByTestId('team-plan-save')).toBeDisabled()
    } finally {
      offset.mockRestore()
    }
  })

  it('blocks an old review with an unlaunchable member name and points to revision', async () => {
    const plan = fixture()
    plan.members[0]!.name = 'README Reader'
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    await open()
    expect(screen.getByRole('button', { name: 'Approve and launch' })).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent('README Reader')
    expect(screen.getByRole('alert')).toHaveTextContent('Request a revision')
    expect(teamPlansApi.act).not.toHaveBeenCalled()
  })

  it('follows the current session runtime without switching the lead and falls back to the plan snapshot', async () => {
    await open()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all members' }))
    fireEvent.click(screen.getByRole('button', { name: 'Use lead model for selected' }))
    expect(useTeamPlanStore.getState().bySession.session!.draft!.members[0]!.runtime).toEqual(fixture().leaderRuntime)
    const current = { providerId: 'new-provider', modelId: 'new-leader', effortLevel: 'high' as const }
    act(() => { useSessionRuntimeStore.setState({ selections: { session: current } }) })
    expect(screen.getByText('Lead agent (read-only): new-provider · new-leader')).toBeInTheDocument()
    const switchRuntime = vi.spyOn(useChatStore.getState(), 'setSessionRuntime')
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Use lead model for selected' }))
      expect(useTeamPlanStore.getState().bySession.session!.draft!.members.every(member => member.runtime.modelId === 'new-leader' && member.runtime.providerId === 'new-provider' && member.runtime.effortLevel === 'high')).toBe(true)
      expect(useSessionRuntimeStore.getState().selections.session).toBe(current)
      expect(useTeamPlanStore.getState().bySession.session!.plan!.leaderRuntime).toEqual(fixture().leaderRuntime)
      expect(switchRuntime).not.toHaveBeenCalled()
    } finally {
      switchRuntime.mockRestore()
    }
  })

  it('saves before confirming and dismisses the review card and dialog after approval', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Builder · Provider and model' }))
    vi.mocked(teamPlansApi.save).mockResolvedValue({ plan: { ...fixture(), revision: 2 } })
    vi.mocked(teamPlansApi.act).mockResolvedValue({ plan: { ...fixture(), revision: 3, state: 'launching' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve and launch' }))
    await waitFor(() => expect(teamPlansApi.act).toHaveBeenCalledOnce())
    expect(vi.mocked(teamPlansApi.act).mock.calls[0]![0].revision).toBe(2)
    expect(screen.queryByRole('button', { name: 'Approve and launch' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Review configuration' })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('does not approve on a replacement connection after an old draft save succeeds', async () => {
    let finish!: (reply: { plan: TeamPlanRecord }) => void
    const saving = new Promise<{ plan: TeamPlanRecord }>(resolve => { finish = resolve })
    vi.mocked(teamPlansApi.save).mockReturnValueOnce(saving)
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Builder · Provider and model' }))
    fireEvent.click(screen.getByTestId('team-plan-approve'))
    expect(teamPlansApi.save).toHaveBeenCalledOnce()

    const saved = { ...fixture(), revision: 2 }
    saved.members[0]!.runtime = { providerId: 'economy', modelId: 'cheap' }
    await act(async () => {
      endConnection()
      vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), planId: 'new-plan' } })
      await useTeamPlanStore.getState().refresh('session')
      finish({ plan: saved })
    })
    expect(teamPlansApi.act).not.toHaveBeenCalled()
    expect(useTeamPlanStore.getState().bySession.session).toMatchObject({
      plan: { planId: 'new-plan', revision: 1 }, busy: false, error: null,
    })
  })

  it('sets one effort for the selected members without copying a provider or model onto them', async () => {
    await open()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all members' }))
    fireEvent.click(screen.getByRole('button', { name: 'Set model for selected members effort' }))
    const draft = useTeamPlanStore.getState().bySession.session!.draft!
    expect(draft.members.map(member => member.runtime)).toEqual([
      { providerId: 'fast', modelId: 'small', effortLevel: 'low' },
      { providerId: 'strong', modelId: 'large', effortLevel: 'low' },
    ])
  })

  it('lets the reviewer set a member effort and saves it with the provider and model before approval', async () => {
    await open()
    expect(screen.getByRole('button', { name: 'Builder · Provider and model effort' })).toHaveTextContent('default')
    fireEvent.click(screen.getByRole('button', { name: 'Builder · Provider and model effort' }))
    expect(screen.getByRole('button', { name: 'Builder · Provider and model effort' })).toHaveTextContent('low')
    vi.mocked(teamPlansApi.save).mockResolvedValue({ plan: { ...fixture(), revision: 2 } })
    vi.mocked(teamPlansApi.act).mockResolvedValue({ plan: { ...fixture(), revision: 3, state: 'launching' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve and launch' }))

    await waitFor(() => expect(teamPlansApi.act).toHaveBeenCalledOnce())
    const [, edits] = vi.mocked(teamPlansApi.save).mock.calls[0]!
    expect(edits.members[0]!.runtime).toEqual({ providerId: 'fast', modelId: 'small', effortLevel: 'low' })
    expect(edits.members[1]!.runtime).toEqual({ providerId: 'strong', modelId: 'large' })
  })

  it('keeps local choices after background revision change and blocks stale approval', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Builder · Provider and model' }))
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), revision: 2 } })
    await act(async () => { await useTeamPlanStore.getState().refresh('session') })
    expect(screen.getByRole('button', { name: 'Approve and launch' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Builder · Provider and model' })).toHaveTextContent('economy / cheap')
    fireEvent.click(screen.getByRole('button', { name: 'Apply my edits to latest plan' }))
    expect(screen.getByRole('button', { name: 'Approve and launch' })).toBeEnabled()
  })

  it.each([
    ['Builder · Agent preset', 'Replacement · Agent preset'],
    ['Implement task · Assigned member', 'Replacement task · Assigned member'],
  ])('retires %s when the refreshed draft reuses the row ID', async (before, after) => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: before }))
    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    const option = screen.getByRole('option', { name: /^reviewer/i })
    const refresh = () => act(async () => useTeamPlanStore.getState().refresh('session'))
    await refresh()
    expect(list).toHaveFocus()
    expect(list).toHaveAttribute('aria-activedescendant', option.id)

    const plan = fixture()
    plan.revision++
    plan.members[0]!.name = 'Replacement'
    plan.tasks[0]!.subject = 'Replacement task'
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    await refresh()
    fireEvent.keyDown(list, { key: 'Enter' })
    fireEvent.click(option)
    expect(useTeamPlanStore.getState().bySession.session!.draft).toMatchObject({
      revision: 2, dirty: false, members: plan.members, tasks: plan.tasks,
    })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement)
    expect(screen.getByTestId('team-plan-save')).toBeDisabled()
    expect(teamPlansApi.save).not.toHaveBeenCalled()

    const trigger = screen.getByRole('button', { name: after })
    fireEvent.keyDown(trigger, { key: 'Enter' })
    const current = screen.getByRole('listbox')
    fireEvent.keyDown(current, { key: 'ArrowDown' })
    fireEvent.keyDown(current, { key: 'Enter' })
    expect(trigger).toHaveFocus()
    vi.mocked(teamPlansApi.save).mockResolvedValueOnce({ plan: { ...plan, revision: 3 } })
    fireEvent.click(screen.getByTestId('team-plan-save'))
    await waitFor(() => expect(teamPlansApi.save).toHaveBeenCalledOnce())
    const [target, edits] = vi.mocked(teamPlansApi.save).mock.calls[0]!
    expect(target).toEqual(plan)
    if (after.includes('Agent preset')) expect(edits.members[0]!.agentType).toBe('reviewer')
    else expect(edits.tasks[0]!.ownerId).toBe('review')
  })

  it('ignores a task confirmation between the store refresh and the editor render', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Implement task · Assigned member' }))
    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    const plan = fixture()
    plan.revision++
    plan.tasks[0]!.subject = 'Replacement task'
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    const unsubscribe = useTeamPlanStore.subscribe((state, previous) => {
      if (state.bySession.session?.draft?.revision !== previous.bySession.session?.draft?.revision) {
        fireEvent.keyDown(list, { key: 'Enter' })
      }
    })
    try {
      await act(async () => useTeamPlanStore.getState().refresh('session'))
    } finally {
      unsubscribe()
    }
    expect(useTeamPlanStore.getState().bySession.session!.draft).toMatchObject({
      revision: 2, dirty: false, tasks: plan.tasks,
    })
    expect(teamPlansApi.save).not.toHaveBeenCalled()
  })

  it('requires a fresh batch selection after a draft replacement with the same member IDs', async () => {
    await open()
    const selectAll = screen.getByRole('checkbox', { name: 'Select all members' })
    fireEvent.click(selectAll)
    const batch = screen.getByRole('button', { name: 'Set model for selected members' })
    await act(async () => useTeamPlanStore.getState().refresh('session'))
    expect(selectAll).toBeChecked()
    const plan = fixture()
    plan.revision++
    plan.members.reverse()
    plan.members[0]!.name = 'Replacement'
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    await act(async () => useTeamPlanStore.getState().refresh('session'))
    fireEvent.click(batch)
    expect(useTeamPlanStore.getState().bySession.session!.draft?.dirty).toBe(false)
    expect(selectAll).not.toBeChecked()
    expect(batch).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Replacement' }))
    fireEvent.click(screen.getByRole('button', { name: 'Set model for selected members' }))
    expect(useTeamPlanStore.getState().bySession.session!.draft!.members.map(member => member.runtime.modelId))
      .toEqual(['cheap', 'small'])
  })

  it('retires a member model choice when the draft reuses the member ID', async () => {
    await open()
    const model = screen.getByRole('button', { name: 'Builder · Provider and model' })
    model.focus()
    const plan = fixture()
    plan.revision++
    plan.members[0]!.name = 'Replacement'
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    await act(async () => useTeamPlanStore.getState().refresh('session'))
    fireEvent.click(model)
    expect(useTeamPlanStore.getState().bySession.session!.draft?.dirty).toBe(false)
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: 'Replacement · Provider and model' }))
    expect(useTeamPlanStore.getState().bySession.session!.draft!.members[0]!.runtime.modelId).toBe('cheap')
  })

  it('retires a batch model choice when the checked members change within a revision', async () => {
    await open()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all members' }))
    const batch = screen.getByRole('button', { name: 'Set model for selected members' })
    const builder = screen.getByRole('checkbox', { name: 'Builder' })
    builder.focus()
    fireEvent.click(builder)
    fireEvent.click(batch)
    expect(useTeamPlanStore.getState().bySession.session!.draft?.dirty).toBe(false)
    expect(builder).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Set model for selected members' }))
    expect(useTeamPlanStore.getState().bySession.session!.draft!.members.map(member => member.runtime.modelId))
      .toEqual(['small', 'cheap'])
  })

  it('requires saving preset changes before approval and never retries interrupted execution', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Builder · Agent preset' }))
    fireEvent.click(screen.getByRole('option', { name: /reviewer/ }))
    expect(screen.getByRole('button', { name: 'Approve and launch' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled()
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), revision: 2, state: 'interrupted' } })
    await act(async () => { await useTeamPlanStore.getState().refresh('session') })
    expect(screen.queryByRole('button', { name: 'Approve and launch' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Review again' })).not.toBeInTheDocument()
  })

  it.each(['planId', 'incarnationId'] as const)('keeps feedback through a refresh but clears it on a new %s', async field => {
    await open()
    const feedback = () => screen.getByRole('textbox', { name: 'Revision feedback (required to return)' })
    fireEvent.click(screen.getByText('Request revision', { selector: 'summary' }))
    fireEvent.change(feedback(), { target: { value: 'Review the original plan' } })
    await act(async () => useTeamPlanStore.getState().refresh('session'))
    expect(feedback()).toHaveValue('Review the original plan')

    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), [field]: 'replacement' } })
    await act(async () => useTeamPlanStore.getState().refresh('session'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('team-plan-open'))
    fireEvent.click(screen.getByText('Request revision', { selector: 'summary' }))
    expect(feedback()).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Request revision' })).toBeDisabled()
    expect(teamPlansApi.act).not.toHaveBeenCalled()
  })

  it('requires feedback to request revision and does not launch on close', async () => {
    await open()
    fireEvent.click(screen.getByText('Request revision', { selector: 'summary' }))
    expect(screen.getByRole('button', { name: 'Request revision' })).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox', { name: 'Revision feedback (required to return)' }), { target: { value: 'Split implementation and review' } })
    vi.mocked(teamPlansApi.act).mockResolvedValue({ plan: { ...fixture(), revision: 2, state: 'draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Request revision' }))
    await waitFor(() => expect(teamPlansApi.act).toHaveBeenCalled())
    expect(vi.mocked(teamPlansApi.act).mock.calls[0]!.slice(1)).toEqual(['return', expect.any(String), 'Split implementation and review'])
  })
  it('does not expand a team Stop to a turn that starts during the click', async () => {
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), parentPlanId: 'parent' } })
    const { sessions, handleServerMessage } = useChatStore.getState()
    useChatStore.setState({ sessions: { session: {
      ...createDefaultSessionState(), connectionState: 'connected', stopTurnId: null,
    } } })
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    try {
      await open()
      const button = screen.getByTestId('team-plan-stop')
      button.addEventListener('click', () => {
        handleServerMessage('session', { type: 'status', state: 'thinking', stopTurnId: 'replacement' })
      }, { once: true })
      fireEvent.click(button)
      expect(send).not.toHaveBeenCalled()
      expect(button).toBeEnabled()
      fireEvent.click(button)
      expect(send).toHaveBeenCalledExactlyOnceWith('session', {
        type: 'stop_generation',
        target: {
          sessionId: 'session', turnId: 'replacement',
          team: { incarnationId: 'incarnation', planId: 'plan', parentPlanId: 'parent', approval: null },
        },
      })
    } finally {
      send.mockRestore()
      act(() => {
        useChatStore.setState({ sessions })
        useUIStore.setState({ toasts: [] })
      })
    }
  })

  it.each(['draft', 'review_pending', 'cancelled'] as const)('keeps Stop available for existing workers while the incremental plan is %s', async state => {
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), state, parentPlanId: 'previous-running-plan' } })
    const { sessions, stopGeneration } = useChatStore.getState()
    useChatStore.setState({ sessions: { session: {
      ...createDefaultSessionState(), connectionState: 'connected', stopTurnId: null,
    } } })
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const stop = vi.spyOn(useChatStore.getState(), 'stopGeneration')
    try {
      await open()
      fireEvent.click(screen.getByRole('button', { name: 'Stop team and main task' }))
      expect(stop).toHaveBeenCalledExactlyOnceWith('session', {
        turnId: null,
        team: { incarnationId: 'incarnation', planId: 'plan', parentPlanId: 'previous-running-plan', approval: null },
      })
      expect(send).toHaveBeenCalledExactlyOnceWith('session', {
        type: 'stop_generation',
        target: {
          sessionId: 'session', turnId: null,
          team: { incarnationId: 'incarnation', planId: 'plan', parentPlanId: 'previous-running-plan', approval: null },
        },
      })
      expect(screen.getByRole('button', { name: 'Stopping team and main task…' })).toBeDisabled()
      await act(async () => useChatStore.getState().handleServerMessage('session', {
        type: 'error', code: 'STOP_TARGET_CHANGED', message: 'Changed',
      }))
      expect(screen.getByRole('button', { name: 'Stop team and main task' })).toBeEnabled()
      expect(send).toHaveBeenCalledTimes(1)
      expect(teamPlansApi.act).not.toHaveBeenCalled()
    } finally {
      send.mockRestore()
      stop.mockRestore()
      act(() => {
        useChatStore.setState({ sessions, stopGeneration })
        useUIStore.setState({ toasts: [] })
      })
    }
  })

  it('keeps Stop retryable offline and never replays it against a replacement run on the same lead', async () => {
    const sockets: Socket[] = []
    class Socket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSED = 3
      readyState = Socket.CONNECTING
      onopen?: () => void
      onclose?: () => void
      sent: unknown[] = []
      constructor() { sockets.push(this) }
      open() {
        this.readyState = Socket.OPEN
        this.onopen?.()
      }
      close() {
        this.readyState = Socket.CLOSED
        this.onclose?.()
      }
      send(data: string) { this.sent.push(JSON.parse(data)) }
    }

    const plan = { ...fixture(), incarnationId: 'run-A', parentPlanId: 'parent-A' }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    vi.stubGlobal('WebSocket', Socket)
    try {
      useChatStore.getState().connectToSession('session', { minimalBootstrap: true, prewarm: false })
      const first = sockets[0]!
      first.open()
      await open()
      render(<ToastContainer />)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      first.close()
      wsManager.send('session', { type: 'user_message', content: 'first' })
      const stop = screen.getByRole('button', { name: 'Stop team and main task' })
      fireEvent.click(stop)
      wsManager.send('session', { type: 'user_message', content: 'second' })
      expect.soft(stop).toBeEnabled()
      expect.soft(screen.queryByRole('alert')?.textContent).toContain(t('chat.stopUnavailable'))

      vi.mocked(teamPlansApi.get).mockResolvedValue({
        plan: { ...fixture(), planId: 'plan-B', incarnationId: 'run-B', state: 'running' },
      })
      await act(async () => { await useTeamPlanStore.getState().refresh('session') })
      expect(useTeamPlanStore.getState().bySession.session?.plan?.incarnationId).toBe('run-B')
      await vi.advanceTimersByTimeAsync(1000)
      const replacement = sockets[1]!
      replacement.open()
      expect(replacement.sent).toEqual([
        { type: 'user_message', content: 'first' },
        { type: 'user_message', content: 'second' },
        { type: 'sync_state' },
      ])
    } finally {
      useChatStore.getState().disconnectSession('session')
      act(() => useUIStore.setState({ toasts: [] }))
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it.each(['launching', 'running'] as const)('does not restore the pinned review for an already approved %s plan', async state => {
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), state } })
    const { container } = render(<AgentTeamsPlanCard sessionId="session" />)
    await waitFor(() => expect(useTeamPlanStore.getState().bySession.session?.plan?.state).toBe(state))
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('lets a failed launch be cancelled, after which the card goes away', async () => {
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), state: 'launch_failed', launch: { status: 'failed', error: 'CLI session exited before the control request completed' } } })
    const { container } = render(<AgentTeamsPlanCard sessionId="session" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Review configuration' }))
    expect(screen.getByRole('button', { name: 'Review again' })).toBeEnabled()
    vi.mocked(teamPlansApi.act).mockResolvedValue({ plan: { ...fixture(), revision: 2, state: 'cancelled' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel team' }))
    await waitFor(() => expect(container).toBeEmptyDOMElement())
    expect(vi.mocked(teamPlansApi.act).mock.calls[0]!.slice(1)).toEqual(['cancel', expect.any(String), undefined])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('recovers interrupted work into a paused team without launching members', async () => {
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), state: 'interrupted' } })
    vi.mocked(teamPlansApi.act).mockResolvedValue({
      plan: { ...fixture(), state: 'running', revision: 2 },
      control: { revision: 1, state: 'paused', members: [] },
    })
    render(<AgentTeamsPlanCard sessionId="session" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Review configuration' }))
    fireEvent.click(screen.getByRole('button', { name: 'Restore paused team' }))
    await waitFor(() => expect(useTeamPlanStore.getState().bySession.session?.control?.state).toBe('paused'))
    expect(vi.mocked(teamPlansApi.act).mock.calls.map(call => call[1])).toEqual(['recover'])
  })

  it('lets an interrupted team be ended', async () => {
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), state: 'interrupted', launch: { status: 'failed', error: 'The worker runtime was interrupted.' } } })
    const { container } = render(<AgentTeamsPlanCard sessionId="session" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Review configuration' }))
    expect(screen.queryByRole('button', { name: 'Cancel team' })).not.toBeInTheDocument()
    vi.mocked(teamPlansApi.act).mockResolvedValue({ plan: { ...fixture(), revision: 2, state: 'cancelled' } })
    fireEvent.click(screen.getByRole('button', { name: 'End team' }))
    await waitFor(() => expect(container).toBeEmptyDOMElement())
    expect(vi.mocked(teamPlansApi.act).mock.calls[0]!.slice(1)).toEqual(['end', expect.any(String), undefined])
  })

  it('offers retryEnd after a failed end and keeps the interrupted plan through refresh', async () => {
    const plan: TeamPlanRecord = { ...fixture(), state: 'interrupted', parentPlanId: 'parent' }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    await open()
    const pendingEnd = {
      version: 1, sessionId: plan.sessionId, planId: plan.planId, incarnationId: plan.incarnationId,
      expectedRevision: plan.revision, requestId: 'original',
    }
    const pending: TeamPlanRecord = {
      ...plan, revision: 2, pendingEnd,
      requestHistory: [{
        requestId: pendingEnd.requestId, operation: 'end', state: 'interrupted', revision: 2,
        committedAt: 2, fingerprint: 'a'.repeat(64),
      }],
    }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: pending })
    vi.mocked(teamPlansApi.act).mockRejectedValueOnce(new Error('end failed'))
      .mockResolvedValueOnce({ plan: { ...pending, state: 'cancelled', pendingEnd: undefined } })
    expect(screen.getByRole('dialog', { name: t('agentTeams.name') })).toHaveTextContent(plan.teamName)
    expect(screen.queryByText(t('teamPlan.reviewHint'))).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('team-plan-end'))
    await screen.findByText('end failed')
    await act(async () => useTeamPlanStore.getState().refresh('session'))
    expect(screen.queryByRole('button', { name: 'Restore paused team' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('team-plan-stop')).not.toBeInTheDocument()
    expect(teamPlansApi.act).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: t('teamPlan.retryEnd') }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.queryByTestId('team-plan-open')).not.toBeInTheDocument()
    expect(teamPlansApi.act).toHaveBeenLastCalledWith(pending, 'end', expect.any(String), undefined)
  })

  it('closes a failed end dialog when a same-name plan replaces the interrupted run', async () => {
    const plan: TeamPlanRecord = { ...fixture(), state: 'interrupted' }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    await open()
    vi.mocked(teamPlansApi.act).mockRejectedValueOnce(new Error('old cleanup failed'))
    fireEvent.click(screen.getByTestId('team-plan-end'))
    await screen.findByText('old cleanup failed')
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...plan, incarnationId: 'new', planId: 'next' } })
    await act(async () => useTeamPlanStore.getState().refresh('session'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('team-plan-open'))
    expect(screen.queryByText('old cleanup failed')).not.toBeInTheDocument()
    expect(teamPlansApi.act).toHaveBeenCalledTimes(1)
  })

  it.each(['pending', 'stopping'] as const)('keeps cancellation cleanup visible after polling (%s)', async cleanupStage => {
    const plan = { ...fixture(), parentPlanId: 'parent' }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan })
    await open()
    const pending: TeamPlanRecord = {
      ...plan, revision: 2, state: 'cancelled',
      requestHistory: [{
        requestId: 'original', operation: 'cancel', revision: 2, state: 'cancelled',
        cleanupStage, committedAt: 2, fingerprint: 'a'.repeat(64),
      }],
    }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: pending })
    vi.mocked(teamPlansApi.act).mockRejectedValueOnce(new Error('cancel failed'))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel team' }))
    await screen.findByText('cancel failed')
    await act(async () => useTeamPlanStore.getState().refresh('session'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByTestId('team-plan-stop')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: t('agentTeams.name') })).toHaveTextContent(t('agentTeams.name'))
    expect(screen.queryByText(t('teamPlan.title'))).not.toBeInTheDocument()
    expect(teamPlansApi.act).toHaveBeenCalledTimes(1)
    if (cleanupStage === 'stopping') {
      expect(screen.getByRole('status')).toHaveTextContent(t('teamPlan.cleanupStopping'))
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
      return
    }
    expect(screen.getByRole('status')).toHaveTextContent(t('teamPlan.cleanupCancelPending'))
    vi.mocked(teamPlansApi.act).mockResolvedValueOnce({ plan: { ...pending, requestHistory: [] } })
    fireEvent.click(screen.getByRole('button', { name: t('teamPlan.retryCleanup') }))
    fireEvent.click(await screen.findByTestId('team-plan-open'))
    expect(screen.getByTestId('team-plan-stop')).toBeEnabled()
    expect(screen.queryByText('cancel failed')).not.toBeInTheDocument()
    expect(teamPlansApi.act).toHaveBeenLastCalledWith({ ...pending, revision: 1 }, 'cancel', 'original', undefined)
  })

  it('restores a pending cancellation without a parent and retires it after another window finishes', async () => {
    const pending: TeamPlanRecord = {
      ...fixture(), revision: 2, state: 'cancelled',
      requestHistory: [{
        requestId: 'original', operation: 'cancel', revision: 2, state: 'cancelled',
        cleanupStage: 'pending', committedAt: 2, fingerprint: 'a'.repeat(64),
      }],
    }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: pending })
    const { container } = render(<AgentTeamsPlanCard sessionId="session" />)
    await waitFor(() => expect(useTeamPlanStore.getState().bySession.session?.plan).toEqual(pending))
    expect(screen.getByRole('button', { name: t('teamPlan.retryCleanup') })).toBeEnabled()
    vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: null })
    await act(async () => useTeamPlanStore.getState().refresh('session'))
    expect(container).toBeEmptyDOMElement()
    expect(teamPlansApi.act).not.toHaveBeenCalled()
  })

  it('shows nothing for a cancelled team plan', async () => {
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), state: 'cancelled' } })
    const { container } = render(<AgentTeamsPlanCard sessionId="session" />)
    await waitFor(() => expect(useTeamPlanStore.getState().bySession.session?.plan?.state).toBe('cancelled'))
    expect(container).toBeEmptyDOMElement()
  })

  it('restores review access after a launch failure or new review without reopening the approved dialog', async () => {
    await open()
    vi.mocked(teamPlansApi.act).mockResolvedValue({ plan: { ...fixture(), revision: 2, state: 'launching' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve and launch' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Review configuration' })).not.toBeInTheDocument())
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), revision: 3, state: 'launch_failed', launch: { status: 'failed', error: 'Launch unavailable' } } })
    await act(async () => { await useTeamPlanStore.getState().refresh('session') })
    expect(screen.getByRole('button', { name: 'Review configuration' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Review configuration' }))
    expect(screen.getByRole('button', { name: 'Review again' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Launch unavailable')
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...fixture(), revision: 4, state: 'review_pending' } })
    await act(async () => { await useTeamPlanStore.getState().refresh('session') })
    expect(screen.getByRole('button', { name: 'Approve and launch' })).toBeEnabled()
  })

})
