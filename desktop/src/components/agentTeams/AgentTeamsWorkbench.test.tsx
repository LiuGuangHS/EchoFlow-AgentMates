import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTeamStore } from '@/stores/teamStore'
import { useTabStore } from '@/stores/tabStore'
import { getConversationFindController } from '@/components/search/conversationFindBridge'
import { FindInPageModal } from '@/components/search/FindInPageModal'
import type { TeamWorkbenchSnapshot, TeamWorkbenchTask } from '@/types/team'

import { AgentTeamsWorkbench } from './AgentTeamsWorkbench'
import { REVEAL_PAGE_SIZE } from './useProgressiveReveal'

const { getWorkbenchForSessionMock, getWorkbenchMock } = vi.hoisted(() => ({
  getWorkbenchForSessionMock: vi.fn(),
  getWorkbenchMock: vi.fn(),
}))

vi.mock('@/api/teams', () => ({
  teamsApi: {
    list: vi.fn(),
    get: vi.fn(),
    getWorkbenchForSession: getWorkbenchForSessionMock,
    getWorkbench: getWorkbenchMock,
    getMemberTranscript: vi.fn(),
    sendMemberMessage: vi.fn(),
    delete: vi.fn(),
  },
}))

function task(
  id: string,
  status: TeamWorkbenchTask['status'],
  blockedBy: string[] = [],
  owner?: string,
): TeamWorkbenchTask {
  return {
    id,
    subject: `Task ${id}`,
    description: `Task ${id} detail`,
    activeForm: status === 'in_progress' ? `Working on task ${id}` : undefined,
    owner,
    status,
    blocks: [],
    blockedBy,
    taskListId: 'visual-team',
  }
}

function workbench(
  version: string,
  statuses: [TeamWorkbenchTask['status'], TeamWorkbenchTask['status'], TeamWorkbenchTask['status']],
): TeamWorkbenchSnapshot {
  return {
    version,
    generatedAt: `2026-08-08T00:00:0${version.slice(-1)}.000Z`,
    team: {
      name: 'visual-team',
      leadAgentId: 'team-lead@visual-team',
      leadSessionId: 'lead-session',
      members: [
        { agentId: 'team-lead@visual-team', name: 'team-lead', role: 'lead', status: 'running' },
        { agentId: 'builder@visual-team', name: 'builder', role: 'frontend', status: 'running' },
        { agentId: 'reviewer@visual-team', name: 'reviewer', role: 'reviewer', status: 'idle' },
      ],
    },
    tasks: [
      task('1', statuses[0], [], 'builder'),
      task('2', statuses[1], ['1'], 'reviewer'),
      task('3', statuses[2], ['1', '2']),
    ],
    messages: [{
      id: `message-${version}`,
      from: 'builder',
      to: 'reviewer',
      recipients: ['reviewer'],
      kind: 'direct',
      text: `Snapshot ${version} ready`,
      timestamp: `2026-08-08T00:00:0${version.slice(-1)}.000Z`,
    }],
  }
}

function unownedWorkbench(
  version: string,
  builderStatus: 'running' | 'idle',
): TeamWorkbenchSnapshot {
  const snapshot = workbench(version, ['pending', 'pending', 'pending'])
  snapshot.tasks = snapshot.tasks.map((entry) => ({ ...entry, owner: undefined }))
  snapshot.team.members = snapshot.team.members.map((member) => (
    member.name === 'builder'
      ? { ...member, status: builderStatus }
      : member
  ))
  return snapshot
}

function headerStats(label: 'Members' | 'Tasks') {
  return within(screen.getByRole('group', { name: label }))
}

function installTimeline(first: TeamWorkbenchSnapshot, ...rest: TeamWorkbenchSnapshot[]) {
  const { name, leadSessionId } = first.team
  act(() => {
    useTeamStore.setState(state => ({
      workbenchesBySession: {
        ...state.workbenchesBySession,
        [leadSessionId!]: { teamName: name, snapshots: [first, ...rest], loading: false, error: null },
      },
    }))
  })
}

describe('AgentTeamsWorkbench', () => {
  beforeEach(() => {
    getWorkbenchMock.mockReset()
    getWorkbenchForSessionMock.mockReset()
    useTeamStore.getState().clearTeam()
    useTabStore.setState({ tabs: [], activeTabId: null })
    useSettingsStore.setState({ locale: 'en' })
  })

  it('keeps the last frame on refresh failure and retries the open session', async () => {
    const frame = workbench('v1', ['in_progress', 'pending', 'pending'])
    useTeamStore.setState({ workbenchesBySession: {
      'lead-session': { teamName: frame.team.name, snapshots: [frame], loading: false, error: 'Unavailable' },
    } })
    getWorkbenchForSessionMock.mockResolvedValueOnce({
      sessionId: 'lead-session', teamName: frame.team.name, source: 'live',
      snapshots: [frame, workbench('v2', ['completed', 'in_progress', 'pending'])],
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    expect(screen.queryByText('LIVE')).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('Refresh failed')
    expect(screen.getByTestId('agent-teams-canvas-task-1').getAttribute('data-state')).toBe('running')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('LIVE')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByTestId('agent-teams-canvas-task-1').getAttribute('data-state')).toBe('completed')
    expect(getWorkbenchForSessionMock).toHaveBeenCalledExactlyOnceWith('lead-session')
  })

  it('shows member recovery guidance only while following the live frame', async () => {
    const frame = workbench('v1', ['in_progress', 'pending', 'pending'])
    Object.assign(frame.team.members[1]!, { status: 'error', activity: 'idle', lastError: 'Prompt is too long' })
    installTimeline(frame)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    fireEvent.click(screen.getByTestId('agent-teams-canvas-member-builder@visual-team'))
    const hint = () => screen.queryByTestId('agent-teams-member-recovery-hint')
    expect(hint()?.textContent).toContain('/compact')

    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    expect(screen.getByTestId('agent-teams-member-last-error').textContent).toBe('Prompt is too long')
    expect(hint()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back to live' }))
    expect(hint()?.textContent).toContain('/compact')

    getWorkbenchMock.mockRejectedValueOnce(new Error('offline'))
    await act(async () => useTeamStore.getState().fetchWorkbench(frame.team.name))
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(hint()).toBeNull()
    getWorkbenchForSessionMock.mockResolvedValueOnce({
      sessionId: 'lead-session', teamName: frame.team.name, source: 'live', snapshots: [frame],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(hint()?.textContent).toContain('/compact'))
  })

  it.each(['live', 'history'])('keeps the %s member reader through a failed refresh and retry', async mode => {
    const first = workbench('v1', ['in_progress', 'pending', 'pending'])
    const latest = workbench('v2', ['completed', 'in_progress', 'pending'])
    for (const frame of [first, latest]) {
      Object.assign(frame.team.members[1]!, { status: 'error', activity: 'idle', lastError: 'Prompt is too long' })
      frame.messages = Array.from({ length: REVEAL_PAGE_SIZE + 1 }, (_, index) => ({
        ...frame.messages[0]!, id: String(index), text: `Note ${index}`,
      }))
    }
    installTimeline(first, latest)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    if (mode === 'history') {
      fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
      fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowLeft' })
    }
    fireEvent.click(screen.getByTestId('agent-teams-canvas-member-builder@visual-team'))
    fireEvent.click(screen.getByRole('button', { name: /Show earlier messages/ }))
    const list = () => screen.getByTestId('agent-teams-member-messages').closest<HTMLElement>('[tabindex="0"]')!
    const reader = list()
    reader.focus()
    reader.scrollTop = 706
    fireEvent.scroll(reader)
    const reading = () => ({
      top: list().scrollTop,
      focused: document.activeElement === reader,
      secondPage: Boolean(screen.queryByTestId('agent-teams-member-message-0')),
      task: screen.getByTestId('agent-teams-canvas-task-1').getAttribute('data-state'),
    })
    const before = reading()
    expect(before).toEqual({
      top: 706, focused: true, secondPage: true, task: mode === 'live' ? 'completed' : 'running',
    })
    const hint = () => screen.queryByTestId('agent-teams-member-recovery-hint')
    expect(Boolean(hint())).toBe(mode === 'live')

    getWorkbenchMock.mockRejectedValueOnce(new Error('offline'))
    await act(async () => useTeamStore.getState().fetchWorkbench(first.team.name))
    expect(screen.getByRole('alert').textContent).toContain('Refresh failed')
    expect(screen.queryByText('LIVE')).toBeNull()
    expect(hint()).toBeNull()
    expect.soft(reading()).toEqual(before)

    getWorkbenchForSessionMock.mockResolvedValueOnce({
      sessionId: 'lead-session', teamName: first.team.name, source: 'live', snapshots: [first, latest],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(Boolean(screen.queryByText('LIVE'))).toBe(mode === 'live')
    expect(Boolean(hint())).toBe(mode === 'live')
    expect(reading()).toEqual(before)
  })

  it('retains a closed member bookmark through a refresh failure without reviving a removed member', async () => {
    const first = workbench('v1', ['in_progress', 'pending', 'pending'])
    Object.assign(first.team.members[1]!, { status: 'error', activity: 'idle', lastError: 'Prompt is too long' })
    installTimeline(first)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    const open = () => fireEvent.click(screen.getByTestId('agent-teams-canvas-member-builder@visual-team'))
    const list = () => screen.getByTestId('agent-teams-member-messages').closest<HTMLElement>('[tabindex="0"]')!
    open()
    list().scrollTop = 120
    fireEvent.scroll(list())
    fireEvent.keyDown(list(), { key: 'Escape' })
    const next = workbench('v2', ['completed', 'in_progress', 'pending'])
    next.messages = first.messages
    next.team.members.splice(1, 1)
    getWorkbenchMock.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(next)
    await act(async () => useTeamStore.getState().fetchWorkbench(first.team.name))
    expect(screen.getByRole('alert')).toBeTruthy()
    await act(async () => useTeamStore.getState().fetchWorkbench(first.team.name))
    expect(screen.queryByRole('alert')).toBeNull()
    open()
    expect(screen.queryByTestId('agent-teams-member-recovery-hint')).toBeNull()
    expect(screen.getByTestId('agent-teams-member-last-error').textContent).toBe('Prompt is too long')
    expect(list().scrollTop).toBe(120)
  })

  it.each([
    ['archive', 'Last saved view'],
    ['transcript', 'Reconstructed from conversation'],
  ] as const)('labels %s frames without inferring that the team is live', (source, label) => {
    const frame = workbench('v1', ['in_progress', 'pending', 'pending'])
    useTeamStore.setState({ workbenchesBySession: {
      'lead-session': { teamName: frame.team.name, source, snapshots: [frame], loading: false, error: null },
    } })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    expect(screen.queryByText('LIVE')).toBeNull()
    expect(screen.getByText(label)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Back to live' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy()
  })

  it.each([
    ['archive', undefined, 'Last saved view'],
    ['transcript', undefined, 'Reconstructed from conversation'],
    ['live', 'stopped', 'Stopped'],
    ['live', 'observed', 'Observed'],
    ['live', 'unknown', 'Status unknown'],
  ] as const)('keeps %s / %s records reachable when reviewing and checking again', async (source, state, label) => {
    const first = workbench('v1', ['in_progress', 'pending', 'pending'])
    const last = workbench('v2', ['completed', 'in_progress', 'pending'])
    if (state) last.native = { state, pendingApprovalIds: [] }
    useTeamStore.setState({ workbenchesBySession: {
      'lead-session': { teamName: first.team.name, source, snapshots: [first, last], loading: false, error: null },
    } })
    const current = workbench('v3', ['completed', 'completed', 'in_progress'])
    getWorkbenchForSessionMock.mockResolvedValueOnce({
      sessionId: 'lead-session', teamName: first.team.name, source: 'live', snapshots: [first, last, current],
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    expect(screen.getByText(label)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowLeft' })
    expect(screen.queryByRole('button', { name: 'Back to live' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back to latest record' }))
    expect(screen.queryByRole('slider')).toBeNull()
    expect(screen.getByTestId('agent-teams-canvas-task-1').getAttribute('data-state')).toBe('completed')
    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowLeft' })
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    const back = await screen.findByRole('button', { name: 'Back to live' })
    expect(screen.getByTestId('agent-teams-canvas-task-1').getAttribute('data-state')).toBe('running')
    fireEvent.click(back)
    expect(screen.getByText('LIVE')).toBeTruthy()
    expect(screen.getByTestId('agent-teams-canvas-task-3').getAttribute('data-state')).toBe('running')
  })

  it('explains an evicted replay frame and clears the notice after an explicit seek', () => {
    const first = workbench('v1', ['in_progress', 'pending', 'pending'])
    const next = workbench('v2', ['completed', 'in_progress', 'pending'])
    useTeamStore.setState({
      workbenchHistoryIndexBySession: { 'lead-session': 0 },
      workbenchesBySession: {
        'lead-session': { teamName: first.team.name, snapshots: [first, next], loading: false, error: null, historyEvicted: true },
      },
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    expect(screen.getByText(/Showing the earliest available frame/)).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowRight' })
    expect(screen.queryByText(/Showing the earliest available frame/)).toBeNull()
    expect(screen.getByTestId('agent-teams-canvas-task-1').getAttribute('data-state')).toBe('completed')
  })

  it('keeps live controls simple, then supports seeking, speed, playback, and returning live', async () => {
    getWorkbenchMock
      .mockResolvedValueOnce(workbench('v1', ['completed', 'in_progress', 'pending']))
      .mockResolvedValueOnce(workbench('v2', ['completed', 'completed', 'in_progress']))
      .mockResolvedValueOnce(workbench('v3', ['completed', 'completed', 'completed']))

    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    expect(screen.getByTestId('agent-teams-live-controls')).toBeTruthy()
    expect(screen.queryByTestId('agent-teams-replay-controls')).toBeNull()
    expect(screen.queryByRole('slider', { name: 'Replay timeline · click to seek' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^(Play|Pause|Replay)$/ })).toBeNull()
    expect(screen.getByTestId('agent-teams-communication-rail').className).toContain('w-14')
    expect(screen.getByRole('button', { name: 'Communication 1' })).toBe(screen.getByTestId('agent-teams-communication-rail'))
    expect(screen.getByTestId('agent-teams-canvas-task-2').getAttribute('data-state')).toBe('completed')
    expect(screen.getByTestId('agent-teams-canvas-task-3').getAttribute('data-state')).toBe('running')

    // A narrow pane wraps the controls onto their own row rather than forcing
    // a fixed-width header that scrolls sideways and squeezes button labels.
    const headerRow = screen.getByTestId('agent-teams-live-controls').parentElement!
    expect(headerRow.className).toContain('flex-wrap')
    const counters = headerRow.children[1] as HTMLElement
    expect(counters.className).toContain('flex-wrap')
    expect(counters.className).toContain('min-w-0')
    expect(headerRow.closest('section')!.className).toContain('min-w-0')
    expect(headerRow.className).not.toMatch(/\bmin-w-\[\d+px\]/)
    expect(headerRow.parentElement!.className).not.toContain('overflow-x-auto')

    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    expect(screen.queryByTestId('agent-teams-live-controls')).toBeNull()
    expect(screen.getByTestId('agent-teams-replay-controls')).toBeTruthy()
    for (const name of [/^(Play|Pause|Replay)$/, 'Back to live']) {
      expect(screen.getByRole('button', { name }).className).toMatch(/(?=.*\bshrink-0\b)(?=.*\bwhitespace-nowrap\b)/)
    }

    const timeline = screen.getByRole('slider', { name: 'Replay timeline · click to seek' }) as HTMLInputElement
    expect(timeline.value).toBe('1000')
    fireEvent.change(timeline, { target: { value: '0' } })
    expect(screen.getByTestId('agent-teams-canvas-task-2').getAttribute('data-state')).toBe('running')
    expect(screen.getByTestId('agent-teams-canvas-task-3').getAttribute('data-state')).toBe('blocked')

    const quadrupleSpeed = screen.getByRole('radio', { name: '4×' })
    fireEvent.click(quadrupleSpeed)
    expect(quadrupleSpeed.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    expect(timeline.max).toBe('2000')
    expect(timeline.value).toBe('0')
    expect(screen.getByTestId('agent-teams-canvas-task-2').getAttribute('data-state')).toBe('running')

    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Play' }))
      expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy()
      act(() => {
        vi.advanceTimersByTime(251)
      })
      expect(screen.getByTestId('agent-teams-canvas-task-2').getAttribute('data-state')).toBe('completed')
      expect(screen.getByTestId('agent-teams-canvas-task-3').getAttribute('data-state')).toBe('running')
      fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    } finally {
      vi.useRealTimers()
    }

    fireEvent.click(screen.getByRole('button', { name: 'Back to live' }))
    expect(screen.getByTestId('agent-teams-live-controls')).toBeTruthy()
    expect(screen.getByTestId('agent-teams-canvas-task-3').getAttribute('data-state')).toBe('completed')
  })

  it('keeps replay speed at one tab stop and moves selection with focus', async () => {
    const user = userEvent.setup()
    installTimeline(
      workbench('v1', ['in_progress', 'pending', 'pending']),
      workbench('v2', ['completed', 'in_progress', 'pending']),
    )
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    await user.click(screen.getByRole('button', { name: 'Review history' }))
    const speeds = within(screen.getByRole('radiogroup', { name: 'Replay speed' }))
    expect(speeds.getAllByRole('radio')).toHaveLength(4)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Replay' }))
    await user.tab()
    expect(document.activeElement).toBe(speeds.getByRole('radio', { name: '1×', checked: true }))
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(speeds.getByRole('radio', { name: '2×', checked: true }))
    await user.keyboard('{End}{ArrowRight}')
    expect(document.activeElement).toBe(speeds.getByRole('radio', { name: '0.5×', checked: true }))
    await user.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(speeds.getByRole('radio', { name: '4×', checked: true }))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('slider'))
    await user.tab({ shift: true })
    expect(document.activeElement).toBe(speeds.getByRole('radio', { name: '4×', checked: true }))
    await user.tab()
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back to live' }))
    await user.keyboard('{Enter}')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Review history' }))
  })

  it('returns focus from a single frame and leaves passive timeline changes alone', async () => {
    const user = userEvent.setup()
    installTimeline(workbench('v1', ['in_progress', 'pending', 'pending']))
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    screen.getByRole('button', { name: 'Review history' }).focus()
    await user.keyboard('{Enter}')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back to live' }))
    await user.keyboard('{Enter}')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Review history' }))
    const rail = screen.getByTestId('agent-teams-communication-rail')
    rail.focus()
    act(() => useTeamStore.getState().setWorkbenchHistoryIndex('lead-session', 0))
    expect(document.activeElement).toBe(rail)
  })

  it('positions and plays replay snapshots by their real timestamps', async () => {
    vi.useFakeTimers()
    try {
      const first = workbench('v1', ['in_progress', 'pending', 'pending'])
      const middle = workbench('v2', ['completed', 'in_progress', 'pending'])
      const last = workbench('v3', ['completed', 'completed', 'completed'])
      first.generatedAt = '2026-08-08T00:00:00.000Z'
      middle.generatedAt = '2026-08-08T00:00:01.000Z'
      last.generatedAt = '2026-08-08T00:01:40.000Z'
      middle.messages = [...first.messages, ...middle.messages]
      last.messages = [...middle.messages, ...last.messages]
      getWorkbenchMock
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(middle)
        .mockResolvedValueOnce(last)

      await act(async () => {
        await useTeamStore.getState().fetchWorkbench('visual-team')
        await useTeamStore.getState().fetchWorkbench('visual-team')
        await useTeamStore.getState().fetchWorkbench('visual-team')
      })
      render(<AgentTeamsWorkbench sessionId="lead-session" />)
      fireEvent.click(screen.getByRole('button', { name: 'Review history' }))

      const timeline = screen.getByRole('slider', { name: 'Replay timeline · click to seek' }) as HTMLInputElement
      expect(timeline.max).toBe('100000')
      fireEvent.change(timeline, { target: { value: '1000' } })
      expect(screen.getByTestId('agent-teams-replay-progress').getAttribute('style')).toContain('width: 1%')
      expect(screen.getByTestId('agent-teams-replay-thumb').getAttribute('style')).toContain('left: 1%')

      fireEvent.change(timeline, { target: { value: '0' } })
      fireEvent.click(screen.getByRole('button', { name: 'Play' }))
      act(() => vi.advanceTimersByTime(1001))
      expect(screen.getByTestId('agent-teams-canvas-task-2').getAttribute('data-state')).toBe('running')
      act(() => vi.advanceTimersByTime(98_000))
      expect(screen.getByTestId('agent-teams-canvas-task-3').getAttribute('data-state')).toBe('blocked')
      act(() => vi.advanceTimersByTime(1001))
      expect(screen.getByTestId('agent-teams-canvas-task-3').getAttribute('data-state')).toBe('completed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts assigned and unassigned tasks that are ready to start separately from blocked work', () => {
    const frame = workbench('v1', ['completed', 'pending', 'pending'])
    frame.tasks.push(task('4', 'pending', ['missing']), task('5', 'in_progress', [], 'builder'))
    frame.team.members[1]!.activity = 'restarting'
    installTimeline(frame)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    const tasks = headerStats('Tasks')
    for (const label of ['Done 1/5', 'In progress 1', 'Blocked 1', 'Ready to start 2']) {
      expect(tasks.getByText(label)).toBeTruthy()
    }
    expect(headerStats('Members').getByText('Restarting 1')).toBeTruthy()
    expect(headerStats('Members').getByText('Working 0')).toBeTruthy()
    const assigned = within(screen.getByTestId('agent-teams-canvas-task-2'))
    const unassigned = within(screen.getByTestId('agent-teams-canvas-task-4'))
    expect(assigned.getByText('Ready to start')).toBeTruthy()
    expect(assigned.getByText('reviewer')).toBeTruthy()
    expect(unassigned.getByText('Ready to start')).toBeTruthy()
    expect(unassigned.getByText('Waiting for a teammate')).toBeTruthy()
    fireEvent.click(screen.getByTestId('agent-teams-canvas-task-2'))
    expect(within(screen.getByTestId('agent-teams-task-detail')).getByText('Ready to start')).toBeTruthy()
  })

  it.each([
    ['zh', '待开始'],
    ['zh-TW', '待開始'],
    ['jp', '開始待ち'],
    ['kr', '시작 대기'],
  ] as const)('uses the same ready status on the card, detail and count in %s with a blocked cycle', (locale, label) => {
    useSettingsStore.setState({ locale })
    const frame = workbench('v1', ['pending', 'pending', 'pending'])
    frame.tasks[1]!.blockedBy = ['3']
    frame.tasks[2]!.blockedBy = ['2']
    installTimeline(frame)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    expect(screen.getByText(`${label} 1`)).toBeTruthy()
    const ready = screen.getByTestId('agent-teams-canvas-task-1')
    expect(within(ready).getByText(label)).toBeTruthy()
    for (const id of ['2', '3']) {
      expect(screen.getByTestId(`agent-teams-canvas-task-${id}`).getAttribute('data-state')).toBe('blocked')
    }
    fireEvent.click(ready)
    expect(within(screen.getByTestId('agent-teams-task-detail')).getByText(label)).toBeTruthy()
  })

  it('separates unfinished tasks from worker activity and follows the selected replay frame', async () => {
    const previous = workbench('v1', ['completed', 'pending', 'pending'])
    const current = workbench('v2', ['in_progress', 'in_progress', 'in_progress'])
    current.tasks[2]!.owner = 'tester'
    current.team.members = [
      current.team.members[0]!,
      { ...current.team.members[1]!, status: 'error', activity: 'idle' },
      { ...current.team.members[2]!, activity: 'stopped' },
      {
        agentId: 'tester', role: 'test', status: 'error', activity: 'idle',
        autoRetry: { attempt: 1, max: 3, nextAt: Date.now() + 60_000 },
      },
      { agentId: 'writer', role: 'docs', status: 'idle', activity: 'restarting' },
    ]
    getWorkbenchMock.mockResolvedValueOnce(previous).mockResolvedValueOnce(current)
    await useTeamStore.getState().fetchWorkbench('visual-team')
    await useTeamStore.getState().fetchWorkbench('visual-team')
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    expect(headerStats('Tasks').getByText('In progress 3')).toBeTruthy()
    for (const label of ['Working 0', 'Error 1', 'Stopped 1', 'Auto-retry 1', 'Restarting 1']) {
      expect(headerStats('Members').getByText(label)).toBeTruthy()
    }
    expect(screen.queryByText(/waiting for teammates|replay controls open after/i)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowLeft' })
    expect(headerStats('Members').getByText('Working 1')).toBeTruthy()
    expect(headerStats('Members').getByText('Idle 1')).toBeTruthy()
    expect(headerStats('Members').queryByText('Error 1')).toBeNull()
    expect(headerStats('Tasks').getByText('Done 1/3')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back to live' }))
    expect(headerStats('Members').getByText('Error 1')).toBeTruthy()
  })

  it('counts each worker once with the same legacy lead fallback as the canvas', async () => {
    const snapshot = workbench('v1', ['in_progress', 'in_progress', 'completed'])
    snapshot.team.leadAgentId = undefined
    const [lead, builder] = snapshot.team.members
    snapshot.team.members = [builder!, lead!, { ...builder!, activity: 'idle' }]
    getWorkbenchMock.mockResolvedValueOnce(snapshot)
    await useTeamStore.getState().fetchWorkbench('visual-team')
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    const members = headerStats('Members')
    expect(members.getByText('Idle 1')).toBeTruthy()
    expect(members.getByText('Working 0')).toBeTruthy()
  })

  it('keeps the remaining worker when the lead and a failed teammate leave the live roster', async () => {
    const previous = workbench('v1', ['in_progress', 'pending', 'pending'])
    previous.team.members[2]!.status = 'error'
    const current = workbench('v2', ['in_progress', 'pending', 'pending'])
    current.team.members = current.team.members.filter(member => member.name === 'builder')
    getWorkbenchMock.mockResolvedValueOnce(previous).mockResolvedValueOnce(current)
    await useTeamStore.getState().fetchWorkbench('visual-team')
    await useTeamStore.getState().fetchWorkbench('visual-team')
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    expect(headerStats('Members').getByText('Working 1')).toBeTruthy()
    expect(headerStats('Members').queryByText(/Error/)).toBeNull()
    expect(screen.getByTestId('agent-teams-canvas-member-reviewer@visual-team')).toBeTruthy()
  })

  it('shows zero workers while the lead is forming a team', async () => {
    const snapshot = workbench('v1', ['pending', 'pending', 'pending'])
    snapshot.team.members = snapshot.team.members.slice(0, 1)
    snapshot.tasks = []
    getWorkbenchMock.mockResolvedValueOnce(snapshot)
    await useTeamStore.getState().fetchWorkbench('visual-team')
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    expect(headerStats('Members').getByText('Working 0')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Review history' })).toBeTruthy()
  })

  it('follows server-driven idle to running to idle member lifecycle without an owned task', async () => {
    getWorkbenchMock
      .mockResolvedValueOnce(unownedWorkbench('lifecycle-1', 'idle'))
      .mockResolvedValueOnce(unownedWorkbench('lifecycle-2', 'running'))
      .mockResolvedValueOnce(unownedWorkbench('lifecycle-3', 'idle'))

    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    const builder = () => screen.getByTestId('agent-teams-canvas-member-builder@visual-team')
    expect(builder().getAttribute('data-member-state')).toBe('idle')

    act(() => {
      useChatStore.getState().handleServerMessage('lead-session', {
        type: 'team_workbench_updated',
        teamName: 'visual-team',
      })
    })
    await waitFor(() => {
      expect(builder().getAttribute('data-member-state')).toBe('working')
    })

    act(() => {
      useChatStore.getState().handleServerMessage('lead-session', {
        type: 'team_workbench_updated',
        teamName: 'visual-team',
      })
    })
    await waitFor(() => {
      expect(builder().getAttribute('data-member-state')).toBe('idle')
    })
  })

  it('keeps a member idle while it still owns an in-progress task', async () => {
    const snapshot = workbench('v1', ['in_progress', 'pending', 'pending'])
    snapshot.team.members = snapshot.team.members.map((member) => (
      member.name === 'builder'
        ? { ...member, status: 'running' as const, activity: 'idle' as const }
        : member
    ))
    getWorkbenchMock.mockResolvedValueOnce(snapshot)

    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    expect(
      screen.getByTestId('agent-teams-canvas-member-builder@visual-team').getAttribute('data-member-state'),
    ).toBe('idle')
    expect(screen.getByTestId('agent-teams-canvas-task-1').getAttribute('data-state')).toBe('running')
    expect(headerStats('Tasks').getByText('In progress 1')).toBeTruthy()
    expect(headerStats('Members').getByText('Working 0')).toBeTruthy()
  })

  it('shows a member working while it owns no task at all', async () => {
    const snapshot = unownedWorkbench('v1', 'idle')
    snapshot.team.members = snapshot.team.members.map((member) => (
      member.name === 'builder'
        ? { ...member, activity: 'active' as const }
        : member
    ))
    getWorkbenchMock.mockResolvedValueOnce(snapshot)

    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    expect(
      screen.getByTestId('agent-teams-canvas-member-builder@visual-team').getAttribute('data-member-state'),
    ).toBe('working')
    expect(headerStats('Tasks').getByText('In progress 0')).toBeTruthy()
    expect(headerStats('Members').getByText('Working 1')).toBeTruthy()
  })

  it('opens a 400px member inspector before the explicit execution handoff', async () => {
    getWorkbenchMock.mockResolvedValueOnce(workbench('v1', ['completed', 'in_progress', 'pending']))
    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    const reviewer = screen.getByTestId('agent-teams-canvas-member-reviewer@visual-team')
    fireEvent.click(reviewer)

    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(reviewer.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('agent-teams-member-inspector')).toBeTruthy()
    expect(screen.getByTestId('agent-teams-communication-pane').className).toContain('w-[400px]')

    fireEvent.click(screen.getByRole('button', { name: 'View reviewer execution' }))
    expect(useTabStore.getState().activeTabId).toBe('team-member:reviewer@visual-team')
    expect(useTabStore.getState().tabs.find((tab) => tab.sessionId === 'team-member:reviewer@visual-team')).toMatchObject({
      type: 'team-member',
      teamLeadSessionId: 'lead-session',
    })
  })

  it('closes an open member inspector when the selected member is clicked again', async () => {
    getWorkbenchMock.mockResolvedValueOnce(workbench('v1', ['completed', 'in_progress', 'pending']))
    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    const reviewer = screen.getByTestId('agent-teams-canvas-member-reviewer@visual-team')
    fireEvent.click(reviewer)
    expect(screen.getByTestId('agent-teams-member-inspector')).toBeTruthy()
    fireEvent.click(reviewer)
    expect(screen.queryByTestId('agent-teams-member-inspector')).toBeNull()
    expect(screen.getByTestId('agent-teams-communication-rail')).toBeTruthy()
  })

  it('returns to the real lead session instead of creating a synthetic lead member run', async () => {
    getWorkbenchMock.mockResolvedValueOnce(workbench('v1', ['completed', 'in_progress', 'pending']))
    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    fireEvent.click(screen.getByTestId('agent-teams-canvas-member-team-lead@visual-team'))
    fireEvent.click(screen.getByRole('button', { name: 'View team-lead execution' }))

    expect(useTabStore.getState().activeTabId).toBe('lead-session')
    expect(useTabStore.getState().tabs).toContainEqual(expect.objectContaining({
      sessionId: 'lead-session',
      type: 'session',
    }))
    expect(useTabStore.getState().tabs.some(tab => tab.type === 'team-member')).toBe(false)
  })

  it('opens task details without navigating to a member execution', async () => {
    getWorkbenchMock.mockResolvedValueOnce(workbench('v1', ['completed', 'in_progress', 'pending']))
    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    fireEvent.click(screen.getByTestId('agent-teams-canvas-task-1'))
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(screen.getByTestId('agent-teams-task-detail').getAttribute('data-task-id')).toBe('1')
    expect(screen.getByTestId('agent-teams-task-detail').textContent).toContain('Task 1 detail')

    fireEvent.click(screen.getByTestId('agent-teams-canvas-task-2'))
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(screen.getByTestId('agent-teams-task-detail').getAttribute('data-task-id')).toBe('2')
  })

  it('keeps handoff links after the owner leaves and a teammate starts another task', () => {
    const completed = workbench('v1', ['completed', 'pending', 'pending'])
    completed.tasks = [completed.tasks[0]!]
    completed.team.members[1]!.sessionId = 'builder-1'
    completed.messages = [{
      id: 'assigned', taskId: '1', from: 'team-lead', to: 'builder', recipients: ['builder'],
      kind: 'system', protocolType: 'task_assignment', text: 'Task 1', timestamp: '2026-08-08T00:00:00.000Z',
    }, {
      id: 'reported', taskId: '1', from: 'builder', to: 'team-lead', recipients: ['team-lead'],
      kind: 'direct', text: 'Build verified', timestamp: completed.generatedAt,
    }]
    const departed = {
      ...completed, version: 'v2', generatedAt: '2026-08-08T00:00:02.000Z',
      team: { ...completed.team, members: completed.team.members.filter(member => member.name !== 'builder') },
    }
    installTimeline(completed, departed, {
      ...departed, version: 'v3', generatedAt: '2026-08-08T00:00:03.000Z',
      tasks: [...departed.tasks, task('2', 'in_progress', ['1'], 'reviewer')],
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    fireEvent.click(screen.getByTestId('agent-teams-canvas-task-1'))
    const detail = within(screen.getByTestId('agent-teams-task-detail'))
    expect(detail.getByText('builder')).toBeTruthy()
    expect(detail.queryAllByRole('button', { name: /^Go to (assignment|report)$/ })).toHaveLength(2)
    fireEvent.click(detail.getByRole('button', { name: 'Go to report' }))
    expect(document.activeElement).toBe(screen.getByTestId('agent-teams-member-message-reported'))
    const inspector = within(screen.getByTestId('agent-teams-member-inspector'))
    fireEvent.click(inspector.getByRole('button', { name: 'Handoff summary for task #1' }))
    fireEvent.click(inspector.getByRole('button', { name: 'Go to assignment' }))
    expect(document.activeElement).toBe(screen.getByTestId('agent-teams-member-message-assigned'))
  })

  it.each([390, 1100])('navigates from a handoff to the downstream task and back to the owner report at %ipx', width => {
    const measured = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(width)
    onTestFinished(() => measured.mockRestore())
    const frame = workbench('v1', ['completed', 'pending', 'pending'])
    frame.messages = [{
      ...frame.messages[0]!, taskId: '1', id: 'evidence', to: 'team-lead',
      recipients: ['team-lead'], text: 'Both builds passed',
    }]
    installTimeline(frame)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    fireEvent.click(screen.getByTestId('agent-teams-canvas-member-builder@visual-team'))
    fireEvent.click(screen.getByRole('button', { name: 'Handoff summary for task #1' }))
    const inspector = screen.getByTestId('agent-teams-member-inspector')
    const downstream = within(inspector).getByRole('button', { name: 'View task #2' })
    fireEvent.click(downstream)
    const detail = () => within(screen.getByTestId('agent-teams-task-detail'))
    expect(detail().getByText('Task 2 detail')).toBeTruthy()
    expect(document.activeElement).toBe(detail().getByRole('button', { name: 'Close task details' }))
    fireEvent.click(detail().getByRole('button', { name: 'View task #1' }))
    expect(detail().getByText('Both builds passed')).toBeTruthy()
    fireEvent.click(detail().getByRole('button', { name: 'Go to report' }))
    expect(document.activeElement).toBe(screen.getByTestId('agent-teams-member-message-evidence'))
    expect(useTabStore.getState().activeTabId).toBeNull()
  })

  it('shows the same remaining dependency as the canvas when an earlier task is missing', () => {
    const snapshot = workbench('v1', ['completed', 'in_progress', 'pending'])
    snapshot.tasks[2]!.blockedBy.unshift('99')
    installTimeline(snapshot)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    fireEvent.click(screen.getByTestId('agent-teams-canvas-task-3'))
    const detail = screen.getByTestId('agent-teams-task-detail')
    expect(detail.textContent).toContain('#2')
    expect(detail.textContent).not.toMatch(/#99|#1/)
  })

  it('keeps the heading and close action outside the scrollable description and returns focus to the task', () => {
    const snapshot = workbench('v1', ['in_progress', 'pending', 'pending'])
    snapshot.tasks[0]!.description = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`).join('\n')
    installTimeline(snapshot)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    const task = screen.getByTestId('agent-teams-canvas-task-1')
    fireEvent.click(task)

    const detail = screen.getByTestId('agent-teams-task-detail')
    const close = within(detail).getByRole('button', { name: 'Close task details' })
    const body = within(detail).getByText(/Line 100/).closest('.overflow-y-auto')
    expect(body).toBeTruthy()
    expect(body?.contains(close)).toBe(false)
    expect(body?.contains(within(detail).getByRole('heading'))).toBe(false)
    expect(document.activeElement).toBe(close)
    fireEvent.click(close)
    expect(document.activeElement).toBe(task)
  })

  it.each([390, 447, 448, 791, 792, 1100])('uses the %ipx workbench width for panels and unwinds one layer per Escape', width => {
    const measured = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(width)
    onTestFinished(() => measured.mockRestore())
    installTimeline(workbench('v1', ['in_progress', 'pending', 'pending']))
    const outerEscape = vi.fn()
    render(<div onKeyDown={outerEscape}><AgentTeamsWorkbench sessionId="lead-session" /></div>)
    const canvas = screen.getByTestId('agent-teams-canvas-viewport')
    canvas.scrollLeft = 476
    const task = screen.getByTestId('agent-teams-canvas-task-1')
    fireEvent.click(task)
    const detail = screen.getByTestId('agent-teams-task-detail')
    expect(detail.className).toContain('max-w-')
    expect(detail.className).toContain('max-h-')
    fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
    const closeFeed = screen.getByRole('button', { name: 'Close communication panel' })
    expect(document.activeElement).toBe(closeFeed)
    expect(Boolean(screen.queryByRole('button', { name: 'Close task details' }))).toBe(width >= 792)
    expect(Boolean(screen.queryByRole('button', { name: /^builder Executing #1/ }))).toBe(width >= 792)
    fireEvent.keyDown(closeFeed, { key: 'Escape' })
    expect(screen.queryByTestId('agent-teams-communication-pane')).toBeNull()
    const closeTask = screen.getByRole('button', { name: 'Close task details' })
    expect(document.activeElement).toBe(closeTask)
    fireEvent.keyDown(closeTask, { key: 'Escape' })
    expect(screen.queryByTestId('agent-teams-task-detail')).toBeNull()
    expect(document.activeElement).toBe(task)
    expect(screen.getByTestId('agent-teams-canvas-viewport')).toBe(canvas)
    expect(canvas.scrollLeft).toBe(476)
    expect(outerEscape).not.toHaveBeenCalled()
  })

  it('keeps touch close targets at 44px and returns focus to the rail', () => {
    document.documentElement.setAttribute('data-touch-h5', 'true')
    onTestFinished(() => document.documentElement.removeAttribute('data-touch-h5'))
    installTimeline(workbench('v1', ['in_progress', 'pending', 'pending']))
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    fireEvent.click(screen.getByTestId('agent-teams-canvas-task-1'))
    const closeTask = screen.getByRole('button', { name: 'Close task details' })
    expect(closeTask.className).toContain('h-11 w-11')
    fireEvent.click(closeTask)
    fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
    const closeFeed = screen.getByRole('button', { name: 'Close communication panel' })
    expect(closeFeed.className).toContain('h-11 w-11')
    fireEvent.click(closeFeed)
    expect(document.activeElement).toBe(screen.getByTestId('agent-teams-communication-rail'))
  })

  it('returns to the same filtered messages and reading position after inspecting teammates', () => {
    const frame = workbench('v1', ['in_progress', 'pending', 'pending'])
    frame.messages.push({ ...frame.messages[0]!, id: 'notice', kind: 'system', text: 'System notice' })
    installTimeline(frame)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
    fireEvent.click(screen.getByTestId('agent-teams-filter-peer'))
    const scroller = screen.getByText('Snapshot v1 ready').closest('.overflow-y-auto')!
    scroller.scrollTop = 140
    fireEvent.click(screen.getByTestId('agent-teams-canvas-member-builder@visual-team'))
    fireEvent.click(screen.getByTestId('agent-teams-canvas-member-reviewer@visual-team'))
    fireEvent.click(screen.getByRole('button', { name: 'Back to communication' }))
    const feed = screen.getByTestId('agent-teams-communication')
    expect(within(feed).queryByText('System notice')).toBeNull()
    expect(within(feed).getByText('Snapshot v1 ready').closest('.overflow-y-auto')?.scrollTop).toBe(140)
  })

  it('restores the second page of filtered messages after closing the narrow feed to reach a member', () => {
    const measured = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(390)
    onTestFinished(() => measured.mockRestore())
    const frame = workbench('v1', ['in_progress', 'pending', 'pending'])
    const message = frame.messages[0]!
    frame.messages = Array.from({ length: 41 }, (_, i) => ({ ...message, id: String(i), text: `Note ${i}` }))
    installTimeline(frame)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
    fireEvent.click(screen.getByTestId('agent-teams-filter-peer'))
    expect(screen.queryByText('Note 0')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /show earlier/i }))
    const scroller = screen.getByText('Note 0').closest('.overflow-y-auto')!
    scroller.scrollTop = 706
    fireEvent.click(screen.getByRole('button', { name: 'Close communication panel' }))
    expect(getConversationFindController()).toBeNull()
    fireEvent.click(screen.getByTestId('agent-teams-canvas-member-builder@visual-team'))
    fireEvent.click(screen.getByRole('button', { name: 'Back to communication' }))
    expect(screen.getByTestId('agent-teams-filter-peer').closest('button')?.getAttribute('aria-checked')).toBe('true')
    const feed = screen.getByTestId('agent-teams-communication')
    expect(within(feed).getByText('Note 0').closest('.overflow-y-auto')?.scrollTop).toBe(706)
  })

  it('restores the second member page after closing to reach another member on a narrow workbench', () => {
    const measured = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(390)
    onTestFinished(() => measured.mockRestore())
    const frame = workbench('v1', ['in_progress', 'pending', 'pending'])
    const message = frame.messages[0]!
    frame.messages = Array.from({ length: REVEAL_PAGE_SIZE + 1 }, (_, i) => ({
      ...message, id: String(i), text: `Note ${i}`,
    }))
    installTimeline(frame)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    const canvas = screen.getByTestId('agent-teams-canvas-viewport')
    canvas.scrollLeft = 115
    fireEvent.scroll(canvas)
    const builder = screen.getByTestId('agent-teams-canvas-member-builder@visual-team')
    const list = () => screen.getByTestId('agent-teams-member-messages').closest<HTMLElement>('.overflow-y-auto')!
    const close = () => fireEvent.click(screen.getByRole('button', { name: 'Close communication panel' }))
    fireEvent.click(builder)
    fireEvent.click(screen.getByRole('button', { name: /Show earlier messages/ }))
    list().scrollTop = 706
    fireEvent.scroll(list())
    close()
    expect(document.activeElement).toBe(builder)
    expect(getConversationFindController()).toBeNull()
    fireEvent.click(screen.getByTestId('agent-teams-canvas-member-reviewer@visual-team'))
    expect(list().scrollTop).toBe(0)
    expect(screen.queryByTestId('agent-teams-member-message-0')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back to communication' }))
    close()
    fireEvent.click(builder)
    expect(list().scrollTop).toBe(706)
    expect(screen.getByTestId('agent-teams-member-message-0')).toBeTruthy()
    expect(screen.getByTestId('agent-teams-canvas-viewport')).toBe(canvas)
    expect(canvas.scrollLeft).toBe(115)
  })

  it('drops member bookmarks on a new execution, a mode or run change, and leaving the workbench', () => {
    const frame = workbench('v1', ['in_progress', 'pending', 'pending'])
    frame.team.incarnationId = 'first-run'
    installTimeline(frame)
    const view = { openedAt: 1 }
    const page = <AgentTeamsWorkbench sessionId="lead-session" tabView={view} />
    const { rerender } = render(page)
    const list = () => screen.getByTestId('agent-teams-member-messages').closest<HTMLElement>('.overflow-y-auto')!
    const open = () => fireEvent.click(screen.getByTestId('agent-teams-canvas-member-builder@visual-team'))
    const remember = () => {
      list().scrollTop = 250
      fireEvent.scroll(list())
      fireEvent.keyDown(list(), { key: 'Escape' })
    }
    open()
    remember()
    open()
    expect(list().scrollTop).toBe(250)
    remember()
    const replacement = {
      ...frame.team,
      members: frame.team.members.map(member => ({ ...member, sessionId: `new-${member.agentId}` })),
    }
    installTimeline({ ...frame, team: replacement })
    open()
    expect(list().scrollTop).toBe(0)
    remember()
    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back to live' }))
    open()
    expect(list().scrollTop).toBe(0)
    remember()
    installTimeline({ ...frame, team: { ...replacement, incarnationId: 'second-run' } })
    open()
    expect(list().scrollTop).toBe(0)
    remember()
    rerender(<></>)
    rerender(page)
    open()
    expect(list().scrollTop).toBe(0)
  })

  it('keeps an expanded report after closing communication to visit a member on narrow screens', () => {
    const measured = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(390)
    onTestFinished(() => measured.mockRestore())
    const frame = workbench('v1', ['in_progress', 'pending', 'pending'])
    frame.messages[0]!.text = 'Progress report '.repeat(24)
    installTimeline(frame)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    const feed = () => within(screen.getByTestId('agent-teams-communication'))
    fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
    fireEvent.click(feed().getByRole('button', { name: 'Show more' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close communication panel' }))
    fireEvent.click(screen.getByTestId('agent-teams-canvas-member-builder@visual-team'))
    fireEvent.click(screen.getByRole('button', { name: 'Back to communication' }))
    fireEvent.click(feed().getByRole('button', { name: 'Show less', expanded: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Close communication panel' }))
    fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
    expect(feed().getByRole('button', { name: 'Show more', expanded: false })).toBeTruthy()
  })

  it('returns from the narrow member panel via the feed and restores the originating member', () => {
    const measured = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(390)
    onTestFinished(() => measured.mockRestore())
    installTimeline(workbench('v1', ['in_progress', 'pending', 'pending']))
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    const member = screen.getByTestId('agent-teams-canvas-member-builder@visual-team')
    fireEvent.click(member)
    expect(screen.queryByRole('button', { name: /^builder Executing #1/ })).toBeNull()
    const back = screen.getByRole('button', { name: 'Back to communication' })
    expect(document.activeElement).toBe(back)
    fireEvent.click(back)
    const close = screen.getByRole('button', { name: 'Close communication panel' })
    expect(document.activeElement).toBe(close)
    fireEvent.click(close)
    expect(document.activeElement).toBe(member)
  })

  it('shows the current frame of a selected task when returning from communication', () => {
    const first = workbench('v1', ['in_progress', 'pending', 'pending'])
    const latest = workbench('v2', ['completed', 'in_progress', 'pending'])
    latest.tasks[0]!.description = 'Updated detail'
    installTimeline(first)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    fireEvent.click(screen.getByTestId('agent-teams-canvas-task-1'))
    fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
    installTimeline(first, latest)
    fireEvent.click(screen.getByRole('button', { name: 'Close communication panel' }))
    expect(within(screen.getByTestId('agent-teams-task-detail')).getByText('Updated detail')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    fireEvent.change(screen.getByRole('slider'), { target: { value: '0' } })
    expect(within(screen.getByTestId('agent-teams-task-detail')).getByText('Task 1 detail')).toBeTruthy()
  })

  it('opens an overview across lead sessions with matching IDs and returns to the saved frame', () => {
    const first = workbench('v1', ['in_progress', 'pending', 'pending'])
    const latest = workbench('v2', ['completed', 'in_progress', 'pending'])
    const other = workbench('v3', ['completed', 'completed', 'pending'])
    other.team.leadSessionId = 'other-session'
    installTimeline(first, latest)
    installTimeline(other)
    const { rerender } = render(<AgentTeamsWorkbench sessionId="lead-session" />)

    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowLeft' })
    fireEvent.click(screen.getByTestId('agent-teams-canvas-member-builder@visual-team'))
    fireEvent.click(screen.getByTestId('agent-teams-canvas-task-1'))
    fireEvent.mouseEnter(screen.getByTestId('agent-teams-canvas-task-1'))
    expect(screen.getByTestId('agent-teams-member-inspector')).toBeTruthy()
    expect(screen.getByTestId('agent-teams-task-detail')).toBeTruthy()
    expect(screen.getByTestId('agent-teams-canvas-task-1').getAttribute('data-chain-active')).toBe('true')
    expect(getConversationFindController()).toBeTruthy()

    rerender(<AgentTeamsWorkbench sessionId="other-session" />)
    expect(screen.getByTestId('agent-teams-live-controls')).toBeTruthy()
    expect(screen.queryByTestId('agent-teams-task-detail')).toBeNull()
    expect(screen.queryByTestId('agent-teams-communication-pane')).toBeNull()
    expect(screen.getByTestId('agent-teams-canvas-member-builder@visual-team').getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByTestId('agent-teams-canvas-task-1').getAttribute('data-chain-active')).toBe('false')
    expect(screen.queryByTestId('agent-teams-active-flight-path')).toBeNull()
    expect(getConversationFindController()).toBeNull()

    rerender(<AgentTeamsWorkbench sessionId="lead-session" />)
    expect((screen.getByRole('slider') as HTMLInputElement).value).toBe('0')
    expect(screen.queryByTestId('agent-teams-task-detail')).toBeNull()
    expect(screen.getByTestId('agent-teams-communication-rail')).toBeTruthy()
  })

  it.each([
    ['incarnation', { incarnationId: 'run-a' }, { incarnationId: 'run-b' }],
    ['legacy creation time', { createdAt: '1000' }, { createdAt: '2000' }],
    ['team name without an identity', {}, { name: 'other-team' }],
  ] as const)('resets the feed, task and animation when the %s changes', (_, before, after) => {
    const first = workbench('v1', ['in_progress', 'pending', 'pending'])
    const latest = workbench('v2', ['completed', 'in_progress', 'pending'])
    first.team = { ...first.team, ...before }
    latest.team = { ...latest.team, ...before }
    first.messages[0]!.text = 'Delivery report '.repeat(20)
    latest.messages = [...first.messages, ...latest.messages]
    installTimeline(first)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
    fireEvent.click(screen.getByTestId('agent-teams-filter-peer'))
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
    fireEvent.click(screen.getByTestId('agent-teams-canvas-task-1'))

    installTimeline(first, latest)
    expect(screen.getByRole('button', { name: 'Show less', expanded: true })).toBeTruthy()
    expect(screen.getByTestId('agent-teams-filter-peer').closest('[role="radio"]')?.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('agent-teams-task-detail')).toBeTruthy()
    expect(screen.getByTestId('agent-teams-active-flight-path')).toBeTruthy()

    installTimeline({ ...latest, team: { ...latest.team, ...after } })
    expect(screen.queryByTestId('agent-teams-active-flight-path')).toBeNull()
    expect(screen.queryByTestId('agent-teams-task-detail')).toBeNull()
    fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
    expect(screen.getByTestId('agent-teams-filter-all').closest('[role="radio"]')?.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('button', { name: 'Show more', expanded: false })).toBeTruthy()
  })

  it('keeps selection while seeking within a run and cancels playback on a run change', () => {
    const first = workbench('v1', ['in_progress', 'pending', 'pending'])
    const latest = workbench('v2', ['completed', 'in_progress', 'pending'])
    latest.team.incarnationId = 'run-a'
    installTimeline(first, latest)
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    fireEvent.click(screen.getByTestId('agent-teams-canvas-member-builder@visual-team'))
    fireEvent.click(screen.getByTestId('agent-teams-canvas-task-1'))
    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    fireEvent.click(screen.getByRole('radio', { name: '4×' }))

    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Replay' }))
      expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy()
      expect(screen.getByTestId('agent-teams-member-inspector')).toBeTruthy()
      expect(screen.getByTestId('agent-teams-task-detail')).toBeTruthy()
      expect(screen.getByRole('radio', { name: '4×', checked: true })).toBeTruthy()

      // Give both runs the same cursor so a leaked timer would advance the new run.
      installTimeline(first, { ...latest, team: { ...latest.team, incarnationId: 'run-b' } })
      act(() => vi.advanceTimersByTime(1100))
      expect((screen.getByRole('slider') as HTMLInputElement).value).toBe('0')
      expect(screen.getByRole('radio', { name: '1×', checked: true })).toBeTruthy()
      expect(screen.queryByTestId('agent-teams-member-inspector')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not leak a selected task into replay frames before that task existed', async () => {
    const beforeCreation = workbench('v1', ['completed', 'pending', 'pending'])
    beforeCreation.tasks = beforeCreation.tasks.filter(entry => entry.id !== '3')
    const afterCreation = workbench('v2', ['completed', 'completed', 'in_progress'])
    getWorkbenchMock.mockResolvedValueOnce(beforeCreation).mockResolvedValueOnce(afterCreation)
    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    fireEvent.click(screen.getByTestId('agent-teams-canvas-task-3'))
    expect(screen.getByTestId('agent-teams-task-detail')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    const slider = screen.getByRole('slider', { name: 'Replay timeline · click to seek' })
    slider.focus()
    fireEvent.change(slider, { target: { value: '0' } })
    expect(screen.queryByTestId('agent-teams-task-detail')).toBeNull()
    fireEvent.change(slider, { target: { value: '1000' } })
    expect(screen.getByTestId('agent-teams-task-detail')).toBeTruthy()
    expect(document.activeElement).toBe(slider)
  })

  it('draws a teammate once while retaining its owner labels across several tasks', async () => {
    const snapshot = workbench('v1', ['in_progress', 'in_progress', 'pending'])
    snapshot.tasks = snapshot.tasks.map((entry) => ({ ...entry, owner: 'builder' }))
    getWorkbenchMock.mockResolvedValueOnce(snapshot)
    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    const { container } = render(<AgentTeamsWorkbench sessionId="lead-session" />)

    expect(
      container.querySelectorAll('[data-testid="agent-teams-canvas-member-builder@visual-team"]'),
    ).toHaveLength(1)
    expect(within(screen.getByTestId('agent-teams-canvas-task-2')).getByText('builder')).toBeTruthy()
    expect(headerStats('Members').getByText('Working 1')).toBeTruthy()
  })

  it('restores archived roster members and task owners across replay snapshots', async () => {
    const beforeRemoval = workbench('roster-1', ['in_progress', 'in_progress', 'pending'])
    beforeRemoval.team.members.push({
      agentId: 'observer@visual-team',
      name: 'observer',
      role: 'researcher',
      status: 'idle',
    })
    const afterRemoval: TeamWorkbenchSnapshot = {
      ...workbench('roster-2', ['completed', 'completed', 'completed']),
      deletedAt: '2026-08-08T00:10:00.000Z',
      team: {
        ...beforeRemoval.team,
        members: beforeRemoval.team.members
          .filter((member) => member.name !== 'builder')
          .map((member) => ({ ...member, status: 'completed' as const })),
      },
      tasks: workbench('roster-2', ['completed', 'completed', 'completed']).tasks.map((entry) => (
        entry.id === '3' ? { ...entry, owner: 'legacy-owner' } : entry
      )),
    }
    getWorkbenchForSessionMock.mockResolvedValueOnce({
      sessionId: 'lead-session',
      teamName: 'visual-team',
      source: 'archive',
      snapshots: [beforeRemoval, afterRemoval],
    })

    await act(async () => {
      await useTeamStore.getState().fetchTeamForSession('lead-session', { force: true })
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    expect(within(screen.getByTestId('agent-teams-canvas-task-1')).getByText('builder')).toBeTruthy()
    expect(within(screen.getByTestId('agent-teams-canvas-task-3')).getByText('legacy-owner')).toBeTruthy()

    const restoredBuilder = screen.getByTestId('agent-teams-canvas-member-builder@visual-team')
    const observer = screen.getByTestId('agent-teams-canvas-member-observer@visual-team')
    expect(restoredBuilder.getAttribute('data-member-state')).toBe('exited')
    expect(observer.getAttribute('data-member-state')).toBe('exited')
    const members = headerStats('Members')
    expect(members.getByText('Exited 3')).toBeTruthy()
    expect(members.getByText('Working 0')).toBeTruthy()
    expect(restoredBuilder.querySelector('img')).toBeTruthy()

    fireEvent.click(restoredBuilder)
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(screen.getByTestId('agent-teams-member-inspector').getAttribute('data-member-id')).toBe('builder@visual-team')
    fireEvent.click(screen.getByRole('button', { name: 'View builder execution' }))
    expect(useTabStore.getState().activeTabId).toBe('team-member:builder@visual-team')
  })

  it('expands the 56px communication rail to a fixed panel and closes it again', async () => {
    getWorkbenchMock.mockResolvedValueOnce(workbench('v1', ['completed', 'in_progress', 'pending']))
    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    const rail = screen.getByTestId('agent-teams-communication-rail')
    expect(rail.className).toContain('w-14')
    expect(screen.queryByTestId('agent-teams-communication-pane')).toBeNull()

    fireEvent.click(rail)
    const pane = screen.getByTestId('agent-teams-communication-pane')
    expect(pane.className).toContain('w-[400px]')
    expect(screen.getByTestId('agent-teams-communication').className).toContain('h-full')
    expect(screen.queryByTestId('agent-teams-communication-rail')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Close communication panel' }))
    expect(screen.queryByTestId('agent-teams-communication-pane')).toBeNull()
    expect(screen.getByTestId('agent-teams-communication-rail')).toBeTruthy()
  })

  it('lights the dependency chain while a task-linked communication row is hovered', async () => {
    const snapshot = workbench('v1', ['completed', 'in_progress', 'pending'])
    snapshot.messages[0] = { ...snapshot.messages[0]!, taskId: '2' }
    getWorkbenchMock.mockResolvedValueOnce(snapshot)
    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
    const row = screen.getByTestId('agent-teams-message-message-v1')
    fireEvent.mouseEnter(row)
    expect(screen.getByTestId('agent-teams-canvas-task-1').getAttribute('data-chain-active')).toBe('true')
    expect(screen.getByTestId('agent-teams-canvas-task-2').getAttribute('data-chain-active')).toBe('true')
    fireEvent.mouseLeave(row)
    expect(screen.getByTestId('agent-teams-canvas-task-2').getAttribute('data-chain-active')).toBe('false')
    fireEvent.mouseEnter(row)
    fireEvent.click(screen.getByRole('button', { name: 'Close communication panel' }))
    expect(screen.getByTestId('agent-teams-canvas-task-2').getAttribute('data-chain-active')).toBe('false')
  })

  it('animates every message in a CLI polling batch in arrival order', async () => {
    const first = workbench('v1', ['completed', 'in_progress', 'pending'])
    const second = workbench('v2', ['completed', 'in_progress', 'pending'])
    const peerMessage = {
      ...first.messages[0]!,
      id: 'batch-peer',
      from: 'reviewer',
      to: 'builder',
      recipients: ['builder'],
      taskId: '2',
    }
    const reportMessage = {
      ...first.messages[0]!,
      id: 'batch-report',
      from: 'builder',
      to: 'team-lead',
      recipients: ['team-lead'],
      taskId: '1',
    }
    second.messages = [...first.messages, peerMessage, reportMessage]
    getWorkbenchMock.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    vi.useFakeTimers()
    try {
      await act(async () => {
        await useTeamStore.getState().fetchWorkbench('visual-team')
      })
      expect(screen.getByTestId('agent-teams-active-flight-path').getAttribute('data-flight-channel')).toBe('peer')
      act(() => vi.advanceTimersByTime(1501))
      expect(screen.getByTestId('agent-teams-active-flight-path').getAttribute('data-flight-channel')).toBe('lead')
      act(() => vi.advanceTimersByTime(1501))
      expect(screen.queryByTestId('agent-teams-active-flight-path')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('never describes an ownerless completed task as waiting to be claimed', async () => {
    const snapshot = workbench('v1', ['completed', 'pending', 'completed'])
    snapshot.tasks = snapshot.tasks.map((entry) => (
      entry.id === '1' || entry.id === '2'
        ? { ...entry, owner: undefined }
        : entry
    ))
    getWorkbenchMock.mockResolvedValueOnce(snapshot)
    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })

    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    const completed = screen.getByTestId('agent-teams-canvas-task-1')
    expect(within(completed).getByText('Completed · owner not recorded')).toBeTruthy()
    expect(within(completed).queryByText('Waiting for a teammate')).toBeNull()

    const available = screen.getByTestId('agent-teams-canvas-task-2')
    expect(within(available).getByText('Waiting for a teammate')).toBeTruthy()
    expect(within(available).queryByText('Completed · owner not recorded')).toBeNull()
  })

  it('finds canvas text and unmounted messages together while the communication panel is open', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
    const highlights = new Map<string, { ranges: Range[] }>()
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal('Highlight', class {
      ranges: Range[] = []
      priority?: number
      add(range: Range) { this.ranges.push(range) }
    })
    try {
      const snapshot = workbench('v1', ['completed', 'in_progress', 'pending'])
      snapshot.tasks[2] = { ...snapshot.tasks[2]!, subject: 'Zebra migration' }
      const start = Date.parse('2026-08-08T00:00:00.000Z')
      snapshot.messages = Array.from({ length: REVEAL_PAGE_SIZE + 10 }, (_, index) => ({
        id: `m-${index}`,
        from: 'builder',
        to: 'team-lead',
        recipients: ['team-lead'],
        kind: 'direct' as const,
        text: index === 0 ? 'Zebra migration rollout notes' : `Update ${index}`,
        timestamp: new Date(start + index * 1000).toISOString(),
      }))
      useTeamStore.setState({
        workbenchesBySession: {
          'lead-session': { teamName: 'visual-team', snapshots: [snapshot], loading: false, error: null },
        },
      })
      render(<>
        <AgentTeamsWorkbench sessionId="lead-session" />
        <FindInPageModal open onClose={() => {}} />
      </>)
      fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
      expect(screen.queryByTestId('agent-teams-message-m-0')).toBeNull()

      fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'zebra migration' } })

      const counter = () => document.querySelector('[data-find-bar] span.font-mono')?.textContent
      const active = () => highlights.get('cc-find-active')?.ranges[0]?.startContainer.parentElement
      await waitFor(() => expect(counter()).toMatch(/^1 \/ \d+$/))
      expect(active()?.closest('[data-testid="agent-teams-canvas-task-3"]')).toBeTruthy()

      // Messages follow the rest of the page, so wrapping back lands on the oldest one.
      fireEvent.click(screen.getByRole('button', { name: 'Previous match' }))
      expect(screen.getByTestId('agent-teams-message-m-0')).toBeTruthy()
      expect(active()?.closest('[data-find-row]')?.getAttribute('data-find-row')).toBe('m-0')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
