import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../api/client'
import { endConnection } from '../../api/connectionLifetime'
import { teamsApi } from '../../api/teams'
import * as phone from '../../lib/phoneWorkspace'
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

function installTimeline(snapshot = workbenchSnapshot()) {
  useTeamStore.setState({
    workbenchesBySession: {
      'lead-session': {
        teamName: 't',
        loading: false,
        error: null,
        snapshots: [snapshot],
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
