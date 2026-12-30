import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ApiError } from '../../api/client'
import { endConnection } from '../../api/connectionLifetime'
import { teamsApi } from '../../api/teams'
import * as phone from '../../lib/phoneWorkspace'
import { createDefaultSessionState, useChatStore } from '../../stores/chatStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTabStore } from '../../stores/tabStore'
import { useTeamStore } from '../../stores/teamStore'
import type { TeamMember, TeamWorkbenchSnapshot } from '../../types/team'
import { AgentTeamsWorkbenchTab } from './AgentTeamsWorkbenchTab'

vi.mock('../../api/teams', () => ({
  teamsApi: {
    list: vi.fn(), get: vi.fn(),
    getWorkbenchForSession: vi.fn().mockRejectedValue(new Error('no')),
    getWorkbench: vi.fn(), getMemberTranscript: vi.fn(), sendMemberMessage: vi.fn(), delete: vi.fn(),
  },
}))

const lead: TeamMember = {
  agentId: 'lead@t',
  name: 'lead',
  role: 'orchestrator',
  status: 'running',
}

const reviewer: TeamMember = {
  agentId: 'reviewer@t',
  name: 'reviewer',
  role: 'reviewer',
  status: 'running',
}

function workbenchSnapshot(overrides: Partial<TeamWorkbenchSnapshot> = {}): TeamWorkbenchSnapshot {
  return {
    version: 'v1',
    generatedAt: '2026-08-08T00:00:00.000Z',
    team: {
      name: 't',
      leadAgentId: lead.agentId,
      leadSessionId: 'lead-session',
      members: [lead, reviewer],
    },
    tasks: [{
      id: '1',
      subject: 'Review the implementation',
      description: '',
      status: 'in_progress',
      owner: reviewer.name,
      blocks: [],
      blockedBy: [],
      taskListId: 't',
    }],
    messages: [{
      id: 'm1',
      from: reviewer.name!,
      to: lead.name!,
      recipients: [lead.name!],
      kind: 'direct',
      text: 'Review is in progress.',
      timestamp: '2026-08-08T00:00:00.000Z',
    }],
    ...overrides,
  }
}

function installTimeline(snapshot = workbenchSnapshot(), ...rest: TeamWorkbenchSnapshot[]) {
  useTeamStore.setState({
    workbenchesBySession: {
      'lead-session': {
        teamName: 't',
        loading: false,
        error: null,
        snapshots: [snapshot, ...rest],
      },
    },
  })
}

describe('AgentTeamsWorkbenchTab', () => {
  beforeEach(() => {
    vi.mocked(teamsApi.getWorkbenchForSession).mockClear()
    useTeamStore.getState().clearTeam()
    useTabStore.setState({ tabs: [], activeTabId: null })
    useSettingsStore.setState({ locale: 'en' })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('native team requests', () => {
    const leadId = 'lead-session'
    const tool = { requestId: 'runtime:turn:tool', toolName: 'Read', input: {} }
    const question = { requestId: 'runtime:turn:ask', toolName: 'AskUserQuestion', input: {} }
    const unrelated = { ...tool, requestId: 'local-request' }

    function nativeSnapshot() {
      const frame = workbenchSnapshot()
      frame.team.incarnationId = 'run'
      frame.native = {
        state: 'running',
        pendingApprovalIds: [tool.requestId, question.requestId, tool.requestId, unrelated.requestId],
      }
      return frame
    }

    function open() {
      const { sessions, respondToPermission } = useChatStore.getState()
      const respond = vi.fn(() => true)
      const session = {
        ...createDefaultSessionState(), connectionState: 'connected' as const, connectionSnapshotReady: true,
        pendingPermission: question,
        pendingPermissions: { [tool.requestId]: tool, [question.requestId]: question, [unrelated.requestId]: unrelated },
      }
      useChatStore.setState({ sessions: { [leadId]: session }, respondToPermission: respond })
      onTestFinished(() => useChatStore.setState({ sessions, respondToPermission }))
      const tabs = useTabStore.getState()
      tabs.openTab(leadId, 'Leader')
      tabs.openTab('other', 'Other')
      const tabId = tabs.openTeamWorkbenchTab(leadId)
      const timeline = {
        teamName: 't', source: 'live' as const, snapshots: [nativeSnapshot(), nativeSnapshot()], loading: false, error: null,
      }
      useTeamStore.setState({ workbenchesBySession: { [leadId]: timeline } })
      const element = <AgentTeamsWorkbenchTab tabId={tabId} leadSessionId={leadId} />
      const view = render(element)
      return { session, timeline, respond, tabs, tabId, view, element }
    }

    it('counts unique actionable runtime tools and questions and returns to the leader without responding', () => {
      const { respond } = open()
      expect(screen.getByText('2 pending').getAttribute('role')).toBe('status')
      act(() => useChatStore.getState().handleServerMessage(leadId, {
        type: 'permission_resolved', requestId: tool.requestId, permissionType: 'tool', allowed: true,
      }))
      expect(screen.getByText('1 pending')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Back to session' }))
      expect(useTabStore.getState().activeTabId).toBe(leadId)
      expect(respond).not.toHaveBeenCalled()
    })

    it('ignores inaccessible sessions, duplicate sources, submissions and replaced requests', () => {
      const { session, tabs } = open()
      for (const change of [
        { connectionState: 'disconnected' as const }, { connectionSnapshotReady: false },
        { awaitingReconnectSync: true }, { pendingPermission: null, pendingPermissions: {} },
        { pendingPermission: null, pendingPermissions: {
          [tool.requestId]: { ...tool, sourceConflict: true }, [question.requestId]: { ...question, submitting: true },
        } },
        { pendingPermission: null, pendingPermissions: {
          [tool.requestId]: { ...tool, requestId: 'different' }, [question.requestId]: { ...question, agentId: 'other' },
        } },
      ]) {
        act(() => useChatStore.setState({ sessions: { other: session, [leadId]: { ...session, ...change } } }))
        expect(screen.queryByText(/^\d+ pending$/)).toBeNull()
      }
      act(() => useChatStore.setState({ sessions: { [leadId]: { ...session, pendingPermissions: undefined } } }))
      expect(screen.getByText('1 pending')).toBeTruthy()
      act(() => tabs.closeTab(leadId))
      expect(screen.queryByText('1 pending')).toBeNull()
    })

    it('scopes requests to the active team tab and its own leader when switching teams', () => {
      const { session, timeline, tabs, tabId, view, element } = open()
      const other = nativeSnapshot()
      other.team = { ...other.team, name: 'second', leadSessionId: 'other', incarnationId: 'another-run' }
      act(() => {
        useChatStore.setState({ sessions: { [leadId]: session, other: { ...session, pendingPermissions: undefined } } })
        useTeamStore.setState({ workbenchesBySession: {
          [leadId]: timeline, other: { ...timeline, teamName: other.team.name, snapshots: [other] },
        } })
        tabs.openTeamWorkbenchTab('other')
      })
      expect(screen.queryByText(/^\d+ pending$/)).toBeNull()
      const otherTab = useTabStore.getState().activeTabId!
      view.rerender(<AgentTeamsWorkbenchTab tabId={otherTab} leadSessionId="other" />)
      expect(screen.getByText('1 pending')).toBeTruthy()
      act(() => tabs.setActiveTab(tabId))
      view.rerender(element)
      expect(screen.getByText('2 pending')).toBeTruthy()
    })

    it('withdraws the badge on replay, failed reads, missing identity, stale native status and device replacement', () => {
      const { timeline, view, element, session } = open()
      const store = useTeamStore.getState()
      act(() => store.setWorkbenchHistoryIndex(leadId, 0))
      expect(screen.queryByText('2 pending')).toBeNull()
      act(() => store.setWorkbenchHistoryIndex(leadId, null))
      expect(screen.getByText('2 pending')).toBeTruthy()
      const frame = nativeSnapshot()
      for (const change of [
        { source: 'archive' as const }, { source: 'transcript' as const }, { loading: true }, { error: 'offline' },
        { disconnected: true as const }, { teamName: 'other-team' },
        { snapshots: [{ ...frame, deletedAt: frame.generatedAt }] },
        { snapshots: [{ ...frame, team: { ...frame.team, leadSessionId: 'other' } }] },
        { snapshots: [{ ...frame, team: { ...frame.team, incarnationId: undefined } }] },
        { snapshots: [{ ...frame, native: { ...frame.native!, state: 'unknown' as const } }] },
      ]) {
        act(() => useTeamStore.setState({ workbenchesBySession: { [leadId]: { ...timeline, ...change } } }))
        expect(screen.queryByText(/^\d+ pending$/)).toBeNull()
      }
      act(() => useTeamStore.setState({ workbenchesBySession: { [leadId]: timeline } }))
      expect(screen.getByText('2 pending')).toBeTruthy()
      view.unmount()
      endConnection()
      render(element)
      expect(screen.queryByText('2 pending')).toBeNull()
      act(() => useChatStore.setState({ sessions: { [leadId]: session } }))
      expect(screen.queryByText('2 pending')).toBeNull()
      act(() => useTeamStore.setState({ workbenchesBySession: { [leadId]: timeline } }))
      expect(screen.getByText('2 pending')).toBeTruthy()
    })
  })

  it('refreshes a cached Android workbench on opening and keeps its canvas and back action on failure', async () => {
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    const tabs = useTabStore.getState()
    tabs.openTab('lead-session', 'Lead')
    const tabId = tabs.openTeamWorkbenchTab('lead-session', 't')
    installTimeline()
    const read = vi.mocked(teamsApi.getWorkbenchForSession)
    read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      sessionId: 'lead-session', teamName: 't', source: 'live', snapshots: [workbenchSnapshot({ version: 'v2' })],
    })
    render(<AgentTeamsWorkbenchTab tabId={tabId} leadSessionId="lead-session" />)
    expect((await screen.findByRole('alert')).textContent).toContain('Refresh failed')
    expect(screen.getByTestId('agent-teams-canvas-member-reviewer@t')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('LIVE')
    expect(read.mock.calls).toEqual([['lead-session'], ['lead-session']])
    expect(useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots.at(-1)?.version).toBe('v2')
    fireEvent.click(screen.getByRole('button', { name: 'Back to session' }))
    expect(useTabStore.getState().activeTabId).toBe('lead-session')
  })

  it('offers a retry after a failed first read, distinguishes absence, then opens the recovered run', async () => {
    const read = vi.mocked(teamsApi.getWorkbenchForSession)
    read.mockRejectedValueOnce(new Error('Unavailable'))
      .mockRejectedValueOnce(new ApiError(404, {
        error: 'NOT_FOUND', message: 'No Agent Teams workbench for session: lead-session',
      }))
      .mockResolvedValueOnce({
        sessionId: 'lead-session', teamName: 't', source: 'live', snapshots: [workbenchSnapshot()],
      })
    render(<AgentTeamsWorkbenchTab tabId="__team__lead-session" leadSessionId="lead-session" />)
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load the team')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('No team records for this session')
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await screen.findByTestId('agent-teams-canvas')
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('opens the 400px communication feed from a collapsed 56px rail', () => {
    installTimeline()

    render(<AgentTeamsWorkbenchTab tabId="__team__lead-session" leadSessionId="lead-session" />)
    expect(screen.getByRole('button', { name: /Back to session/ }).parentElement!.parentElement!.className).toContain('min-w-0')

    expect(screen.getByTestId('agent-teams-canvas')).toBeTruthy()
    expect(screen.queryByTestId('agent-teams-communication')).toBeNull()
    expect(screen.queryByTestId('agent-teams-communication-pane')).toBeNull()

    const rail = screen.getByTestId('agent-teams-communication-rail')
    expect(rail.className).toContain('w-14')
    fireEvent.click(rail)

    const pane = screen.getByTestId('agent-teams-communication-pane')
    expect(pane.className).toContain('w-[400px]')
    expect(screen.queryByTestId('agent-teams-communication-rail')).toBeNull()
    expect(screen.getByTestId('agent-teams-communication').className).toContain('h-full')
    expect(screen.getByText('Review is in progress.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Open the workbench full screen/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'Back to session' })).toBeTruthy()
  })

  it('opens a member inspector before execution and returns focus to that member once', async () => {
    installTimeline()
    useTabStore.getState().openTab('lead-session', 'Lead session')
    const teamTabId = useTabStore.getState().openTeamWorkbenchTab('lead-session', 't')

    function RoutedWorkbench() {
      const activeTab = useTabStore((state) => (
        state.tabs.find((tab) => tab.sessionId === state.activeTabId)
      ))
      if (activeTab?.type === 'team-member') {
        return (
          <button
            type="button"
            onClick={() => useTabStore.getState().returnFromTeamMember(activeTab.sessionId)}
          >
            Return to workbench
          </button>
        )
      }
      return <AgentTeamsWorkbenchTab tabId={teamTabId} leadSessionId="lead-session" />
    }

    const view = render(<RoutedWorkbench />)
    const member = await screen.findByTestId('agent-teams-canvas-member-reviewer@t')

    expect(document.activeElement).not.toBe(member)
    member.focus()
    fireEvent.click(member)

    const inspector = screen.getByTestId('agent-teams-member-inspector')
    expect(inspector.getAttribute('data-member-id')).toBe('reviewer@t')
    expect(screen.getByTestId('agent-teams-communication-pane').className).toContain('w-[400px]')
    expect(useTabStore.getState().activeTabId).toBe(teamTabId)
    expect(screen.queryByRole('button', { name: 'Return to workbench' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'View reviewer execution' }))

    await waitFor(() => {
      expect(useTabStore.getState().activeTabId).toBe('team-member:reviewer@t')
    })
    const back = screen.getByRole('button', { name: 'Return to workbench' })
    back.focus()
    fireEvent.click(back)

    await waitFor(() => {
      expect(useTabStore.getState().activeTabId).toBe(teamTabId)
      expect(screen.getByTestId('agent-teams-canvas')).toBeTruthy()
    })
    expect(document.activeElement).toBe(screen.getByTestId('agent-teams-canvas-member-reviewer@t'))
    expect(screen.getByTestId('agent-teams-communication-rail').className).toContain('w-14')

    view.unmount()
    render(<RoutedWorkbench />)
    expect(document.activeElement).not.toBe(screen.getByTestId('agent-teams-canvas-member-reviewer@t'))
  })

  it.each([
    { incarnationId: 'run-a', focused: true },
    { incarnationId: 'run-b', focused: false },
  ])('scopes the returning member to the original run when showing $incarnationId', ({ incarnationId, focused }) => {
    const snapshot = workbenchSnapshot()
    const tabs = useTabStore.getState()
    const teamTabId = tabs.openTeamWorkbenchTab('lead-session')
    const memberTabId = tabs.openTeamMemberTab('lead-session', reviewer.agentId, 'Reviewer', teamTabId, 'run-a')
    installTimeline({ ...snapshot, team: { ...snapshot.team, incarnationId } })
    tabs.returnFromTeamMember(memberTabId)

    render(<AgentTeamsWorkbenchTab tabId={teamTabId} leadSessionId="lead-session" />)
    const member = screen.getByTestId('agent-teams-canvas-member-reviewer@t')
    expect(document.activeElement === member).toBe(focused)
  })

  it('discards a return superseded by another tab before the workbench mounts', () => {
    installTimeline()
    const tabs = useTabStore.getState()
    const teamTabId = tabs.openTeamWorkbenchTab('lead-session')
    const memberTabId = tabs.openTeamMemberTab('lead-session', reviewer.agentId)
    tabs.returnFromTeamMember(memberTabId)
    tabs.openTab('other', 'Other session')
    tabs.setActiveTab(teamTabId)

    render(<AgentTeamsWorkbenchTab tabId={teamTabId} leadSessionId="lead-session" />)
    expect(document.activeElement).not.toBe(screen.getByTestId('agent-teams-canvas-member-reviewer@t'))
  })

  it('discards a member return if the device changes before the workbench mounts', () => {
    const tabs = useTabStore.getState()
    const teamTabId = tabs.openTeamWorkbenchTab('lead-session')
    const memberTabId = tabs.openTeamMemberTab('lead-session', reviewer.agentId)
    tabs.returnFromTeamMember(memberTabId)
    endConnection()
    installTimeline()
    render(<AgentTeamsWorkbenchTab tabId={teamTabId} leadSessionId="lead-session" />)
    expect(document.activeElement).not.toBe(screen.getByTestId('agent-teams-canvas-member-reviewer@t'))
  })

  it('keeps focus off a replacement execution in the same roster slot', () => {
    const snapshot = workbenchSnapshot()
    const tabs = useTabStore.getState()
    const teamTabId = tabs.openTeamWorkbenchTab('lead-session')
    const memberTabId = tabs.openTeamMemberTab('lead-session', reviewer.agentId)
    useTeamStore.setState({ memberTeamBySession: {
      [memberTabId]: { ...snapshot.team, members: [lead, { ...reviewer, sessionId: 'cli-a' }] },
    } })
    installTimeline({ ...snapshot, team: { ...snapshot.team, members: [lead, { ...reviewer, sessionId: 'cli-b' }] } })
    tabs.returnFromTeamMember(memberTabId)
    render(<AgentTeamsWorkbenchTab tabId={teamTabId} leadSessionId="lead-session" />)
    expect(document.activeElement).not.toBe(screen.getByTestId('agent-teams-canvas-member-reviewer@t'))
  })

  it.each([
    { lastCli: 'cli-a', replay: false, focused: true },
    { lastCli: 'cli-b', replay: false, focused: false },
    { lastCli: 'cli-b', replay: true, focused: true },
  ])('matches return focus to the displayed execution after removal ($lastCli, replay=$replay)', ({
    lastCli, replay, focused,
  }) => {
    const first = workbenchSnapshot({ tasks: [], messages: [] })
    first.team.incarnationId = 'run-a'
    first.team.members = [lead, { ...reviewer, sessionId: 'cli-a' }]
    installTimeline(first)
    const tabs = useTabStore.getState()
    const teamTabId = tabs.openTeamWorkbenchTab('lead-session', 't')
    const page = <AgentTeamsWorkbenchTab tabId={teamTabId} leadSessionId="lead-session" />
    const view = render(page)
    const member = () => screen.getByTestId('agent-teams-canvas-member-reviewer@t')
    if (replay) fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    fireEvent.click(member())
    fireEvent.click(screen.getByRole('button', { name: 'View reviewer execution' }))
    const memberTabId = useTabStore.getState().activeTabId!
    expect(useTeamStore.getState().memberTeamBySession[memberTabId]?.members[1]?.sessionId).toBe('cli-a')
    view.unmount()

    installTimeline(first,
      { ...first, version: 'v2', team: { ...first.team, members: [lead, { ...reviewer, sessionId: lastCli }] } },
      { ...first, version: 'v3', team: { ...first.team, members: [lead] } },
    )
    tabs.returnFromTeamMember(memberTabId)
    render(page)
    expect(member().getAttribute('data-member-state')).toBe(replay ? 'working' : 'exited')
    expect(document.activeElement === member()).toBe(focused)
  })

  it('does not restore focus from a closed tab to another one with the same ID', () => {
    installTimeline()
    const tabs = useTabStore.getState()
    const teamTabId = tabs.openTeamWorkbenchTab('lead-session')
    const memberTabId = tabs.openTeamMemberTab('lead-session', reviewer.agentId)
    tabs.closeTab(teamTabId)
    tabs.openTeamWorkbenchTab('lead-session')
    tabs.setActiveTab(memberTabId)
    tabs.returnFromTeamMember(memberTabId)
    render(<AgentTeamsWorkbenchTab tabId={teamTabId} leadSessionId="lead-session" />)
    expect(document.activeElement).not.toBe(screen.getByTestId('agent-teams-canvas-member-reviewer@t'))
  })

  function openLongReport() {
    const snapshot = workbenchSnapshot()
    snapshot.messages[0]!.text = 'Long review. '.repeat(60)
    installTimeline(snapshot)
    const tabs = useTabStore.getState()
    const teamId = tabs.openTeamWorkbenchTab('lead-session')
    function Routes() {
      const active = useTabStore(state => state.activeTabId)
      return active === teamId
        ? <AgentTeamsWorkbenchTab tabId={teamId} leadSessionId="lead-session" />
        : <div>Other session</div>
    }
    render(<Routes />)
    const open = () => fireEvent.click(screen.getByTestId('agent-teams-communication-rail'))
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
    const leave = () => act(() => tabs.openTab('other', 'Other session'))
    const resume = () => act(() => tabs.setActiveTab(teamId))
    return { snapshot, teamId, open, leave, resume, tabs }
  }

  it('keeps the report and explicit collapse on the same tab across switches and title changes', () => {
    const { teamId, leave, resume, tabs } = openLongReport()
    const scroller = () => screen.getByRole('button', { name: /Show (more|less)/ }).closest('.overflow-y-auto')!
    scroller().scrollTop = 183
    leave()
    expect(screen.queryByTestId('agent-teams-communication')).toBeNull()
    act(() => tabs.updateTabTitle(teamId, 'Review'))
    resume()
    expect(screen.getByRole('button', { name: 'Show less', expanded: true })).toBeTruthy()
    expect(scroller().scrollTop).toBe(183)
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }))
    leave()
    resume()
    expect(screen.getByRole('button', { name: 'Show more', expanded: false })).toBeTruthy()
    expect(localStorage.getItem('agentmates-open-tabs')).not.toContain('Long review')
  })

  it.each(['close', 'run', 'device', 'active device'])('forgets the reading position after a %s change', change => {
    const { teamId, open, leave, resume, snapshot, tabs } = openLongReport()
    if (change !== 'active device') leave()
    act(() => {
      if (change === 'run') {
        installTimeline({ ...snapshot, team: { ...snapshot.team, incarnationId: 'other-run' } })
      } else if (change === 'close') {
        tabs.closeTab(teamId)
        tabs.openTeamWorkbenchTab('lead-session')
      } else {
        endConnection()
        installTimeline(snapshot)
      }
    })
    resume()
    open()
    expect(screen.getByRole('button', { name: 'Show more', expanded: false })).toBeTruthy()
  })
})
