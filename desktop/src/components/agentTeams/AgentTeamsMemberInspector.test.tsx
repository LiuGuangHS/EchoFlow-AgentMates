import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { teamPlansApi, type TeamRuntimeControl } from '@/api/teamPlans'
import { AgentTeamsMemberInspector, type AgentTeamsMemberInspectorProps } from '@/components/agentTeams/AgentTeamsMemberInspector'
import { FindInPageModal } from '@/components/search/FindInPageModal'
import { formatWorkbenchMessageTime, snapshotWithHistoricalMembers } from '@/components/agentTeams/agentTeamsModel'
import { REVEAL_PAGE_SIZE } from '@/components/agentTeams/useProgressiveReveal'
import { t } from '@/i18n'
import * as phone from '@/lib/phoneWorkspace'
import { createDefaultSessionState, useChatStore, type PendingPermission, type PerSessionState } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTeamPlanStore, type TeamPlanEntry } from '@/stores/teamPlanStore'
import { useTeamStore } from '@/stores/teamStore'
import { teamMemberSessionId } from '@/types/team'
import type {
  TeamMember,
  TeamWorkbenchMessage,
  TeamWorkbenchSnapshot,
  TeamWorkbenchTask,
} from '@/types/team'

const builder: TeamMember = {
  agentId: 'builder@team-a',
  name: 'builder',
  role: 'server engineer',
  status: 'running',
  activity: 'idle',
}

const reviewer: TeamMember = {
  agentId: 'reviewer@team-a',
  name: 'reviewer',
  role: 'qa engineer',
  status: 'running',
  activity: 'active',
}

function task(status: TeamWorkbenchTask['status']): TeamWorkbenchTask {
  return {
    id: '7',
    subject: 'Build API routes',
    description: '',
    owner: 'builder',
    status,
    blocks: [],
    blockedBy: [],
    taskListId: 'team-a',
  }
}

function message(overrides: Partial<TeamWorkbenchMessage> & { id: string }): TeamWorkbenchMessage {
  return {
    from: 'builder',
    to: 'reviewer',
    recipients: ['reviewer'],
    kind: 'direct',
    text: 'body',
    timestamp: '2026-08-08T07:10:00.000Z',
    ...overrides,
  }
}

function snapshot(
  generatedAt: string,
  status: TeamWorkbenchTask['status'],
  messages: TeamWorkbenchMessage[] = [],
): TeamWorkbenchSnapshot {
  return {
    version: 'v1',
    generatedAt,
    team: {
      name: 'team-a',
      leadAgentId: 'lead@team-a',
      leadSessionId: 'lead-session',
      members: [builder, reviewer],
    },
    tasks: [task(status)],
    messages,
  }
}

function renderInspector(options: {
  snapshots?: TeamWorkbenchSnapshot[]
  selectedIndex?: number
  snapshot?: TeamWorkbenchSnapshot
  onBack?: () => void
  onClose?: () => void
  onOpenExecution?: () => void
} = {}) {
  const snapshots = options.snapshots ?? [snapshot('2026-08-08T07:00:00.000Z', 'pending')]
  const selectedIndex = options.selectedIndex ?? snapshots.length - 1
  const selected = options.snapshot ?? snapshots[selectedIndex]!
  return render(inspectMember(builder, selected, { ...options, snapshots, selectedIndex }))
}

function inspectMember(
  member: TeamMember,
  frame: TeamWorkbenchSnapshot,
  options: Partial<AgentTeamsMemberInspectorProps> = {},
) {
  return (
    <AgentTeamsMemberInspector
      snapshots={[frame]}
      selectedIndex={0}
      snapshot={frame}
      member={member}
      isLead={false}
      leadIsStreaming={false}
      onBack={vi.fn()}
      onClose={vi.fn()}
      onOpenExecution={vi.fn()}
      {...options}
    />
  )
}

describe('AgentTeamsMemberInspector', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
  })

  it('points members with no team messages to their execution progress', () => {
    const onOpenExecution = vi.fn()
    renderInspector({ onOpenExecution })
    expect(screen.getByText(/Approved tasks are delivered directly; use the execution button below/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /execution/i }))
    expect(onOpenExecution).toHaveBeenCalledOnce()
  })

  it('reveals the exact assignment and report outside the mounted page without opening or waking a member', () => {
    const timestamp = '2026-08-08T07:10:00.000Z'
    const frame = snapshot(timestamp, 'completed', [
      message({
        id: 'assign', taskId: '7', from: 'lead', to: 'builder', recipients: ['builder'],
        kind: 'system', protocolType: 'task_assignment',
      }),
      message({
        id: 'result', kind: 'system', protocolType: 'idle_notification', to: 'lead', recipients: ['lead'],
        text: JSON.stringify({ type: 'idle_notification', completedTaskId: '7', result: 'Checked both endpoints' }),
      }),
      ...Array.from({ length: REVEAL_PAGE_SIZE }, (_, index) => message({ id: `m${index}` })),
    ])
    frame.team.incarnationId = 'run'
    const session = teamMemberSessionId(builder.agentId, 'run')
    const { memberTeamBySession, memberTaskAnchorsBySession } = useTeamStore.getState()
    useTeamStore.setState({
      memberTeamBySession: { [session]: frame.team },
      memberTaskAnchorsBySession: { [session]: [{ taskId: '7', messageId: 'update', status: 'completed', timestamp }] },
    })
    onTestFinished(() => useTeamStore.setState({ memberTeamBySession, memberTaskAnchorsBySession }))
    const onOpenExecution = vi.fn()
    renderInspector({ snapshots: [frame], onOpenExecution })
    const toggle = screen.getByRole('button', { name: 'Handoff summary for task #7' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Member update').nextElementSibling?.textContent).toContain(formatWorkbenchMessageTime(timestamp))
    expect(screen.getByText('Checked both endpoints')).toBeTruthy()
    expect(screen.queryByTestId('agent-teams-member-message-result')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Go to report' }))
    const row = screen.getByTestId('agent-teams-member-message-result')
    expect(document.activeElement).toBe(row)
    expect(row.textContent).toContain('Checked both endpoints')
    fireEvent.click(screen.getByRole('button', { name: 'Go to assignment' }))
    expect(document.activeElement).toBe(screen.getByTestId('agent-teams-member-message-assign'))
    expect(onOpenExecution).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    expect(screen.queryByRole('region', { name: 'Handoff summary' })).toBeNull()
  })

  it('isolates history and message attribution across team rebuilds and duplicate display names', () => {
    const earlier = snapshot('2026-08-08T07:00:00Z', 'completed')
    earlier.team.incarnationId = 'old'
    earlier.tasks[0]!.id = 'old'
    const frame = snapshot('2026-08-08T07:10:00Z', 'in_progress', [
      message({ id: 'ambiguous', from: 'builder', to: 'lead', recipients: ['lead'] }),
      message({ id: 'other', from: reviewer.agentId, to: 'lead', recipients: ['lead'] }),
      message({ id: 'own', from: builder.agentId, to: 'lead', recipients: ['lead'] }),
    ])
    frame.team.incarnationId = 'current'
    frame.team.members = [{ ...reviewer, name: 'builder' }, builder]
    frame.tasks.push({ ...task('pending'), id: '8', owner: builder.agentId })
    renderInspector({ snapshots: [earlier, frame] })
    expect(screen.getByRole('button', { name: 'View builder@team-a execution' })).toBeTruthy()
    expect(screen.queryByTestId('agent-teams-member-task-old')).toBeNull()
    expect(screen.queryByTestId('agent-teams-member-task-7')).toBeNull()
    expect(screen.getByTestId('agent-teams-member-task-8')).toBeTruthy()
    expect(screen.queryByTestId('agent-teams-member-message-ambiguous')).toBeNull()
    expect(screen.queryByTestId('agent-teams-member-message-other')).toBeNull()
    expect(screen.getByTestId('agent-teams-member-message-own')).toBeTruthy()
  })

  it('honors a handoff message target and task callback when replacing the focused reader', () => {
    const frame = snapshot('2026-08-08T07:10:00Z', 'in_progress', [message({ id: 'report' })])
    const view = render(inspectMember(reviewer, frame))
    screen.getByRole('button', { name: 'View reviewer execution' }).focus()
    const onOpenTask = vi.fn()
    const onOpenExecution = vi.fn()
    view.rerender(inspectMember(builder, frame, {
      messageTarget: { messageId: 'report' }, onOpenTask, onOpenExecution, readOnly: true,
    }))
    expect(document.activeElement).toBe(screen.getByTestId('agent-teams-member-message-report'))
    fireEvent.click(screen.getByRole('button', { name: 'Handoff summary for task #7' }))
    const taskLink = screen.getByRole('button', { name: 'View task #7' })
    fireEvent.click(taskLink)
    expect(onOpenTask).toHaveBeenCalledExactlyOnceWith('7', taskLink)
    expect(onOpenExecution).not.toHaveBeenCalled()
  })

  it('uses only the selected historical frame when expanding a task', () => {
    const first = snapshot('2026-08-08T07:00:00Z', 'in_progress')
    const later = snapshot('2026-08-08T07:12:00Z', 'completed', [
      message({ id: 'later', taskId: '7', to: 'lead', recipients: ['lead'], text: 'Later report' }),
    ])
    renderInspector({ snapshots: [first, later], selectedIndex: 0 })
    fireEvent.click(screen.getByRole('button', { name: 'Handoff summary for task #7' }))
    expect(screen.getByText('Task status').nextElementSibling?.textContent).toBe('In progress')
    expect(screen.getByText('Report evidence').nextElementSibling?.textContent).toBe('Unknown')
    expect(screen.queryByText('Later report')).toBeNull()
  })

  describe('long message histories', () => {
    function history(count: number): TeamWorkbenchMessage[] {
      const start = Date.parse('2026-08-08T07:00:00.000Z')
      return Array.from({ length: count }, (_, index) => message({
        id: `m-${index}`,
        text: `Update ${index}`,
        timestamp: new Date(start + index * 1000).toISOString(),
      }))
    }

    function mounted(): Array<string | null> {
      return Array.from(
        screen.getByTestId('agent-teams-member-messages').querySelectorAll('li'),
      ).map((row) => row.getAttribute('data-find-row'))
    }

    function renderFor(member: TeamMember, messages: TeamWorkbenchMessage[], now?: number) {
      const selected = snapshot('2026-08-08T08:00:00.000Z', 'in_progress', messages)
      return inspectMember(member, selected, { now })
    }

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('mounts a page at a time', () => {
      renderInspector({ snapshots: [snapshot('2026-08-08T08:00:00.000Z', 'in_progress', history(474))] })

      expect(mounted()).toHaveLength(REVEAL_PAGE_SIZE)
      expect(mounted()[0]).toBe('m-473')

      fireEvent.click(screen.getByRole('button', {
        name: `Show earlier messages (${474 - REVEAL_PAGE_SIZE} more)`,
      }))
      expect(mounted()).toHaveLength(REVEAL_PAGE_SIZE * 2)
      expect(mounted()[0]).toBe('m-473')
    })

    it('mounts the next page as the end nears the inspector scroller', () => {
      const observers: Array<{ callback: IntersectionObserverCallback; root: Element | Document | null | undefined; disconnected: boolean }> = []
      vi.stubGlobal('IntersectionObserver', class {
        private readonly record: (typeof observers)[number]
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          this.record = { callback, root: options?.root, disconnected: false }
          observers.push(this.record)
        }
        observe() {}
        unobserve() {}
        disconnect() { this.record.disconnected = true }
        takeRecords() { return [] }
      })
      renderInspector({ snapshots: [snapshot('2026-08-08T08:00:00.000Z', 'in_progress', history(100))] })

      const live = observers.filter((observer) => !observer.disconnected)
      expect(live).toHaveLength(1)
      // The drawer's own scroller, so the prefetch margin is measured there.
      const root = live[0]!.root as HTMLElement
      expect(root.className).toContain('overflow-y-auto')
      expect(root.contains(screen.getByTestId('agent-teams-member-messages'))).toBe(true)

      act(() => {
        live[0]!.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
      })
      expect(mounted()).toHaveLength(REVEAL_PAGE_SIZE * 2)
    })

    it('starts another member from their newest page', () => {
      const messages = history(200)
      const view = render(renderFor(builder, messages))
      fireEvent.click(screen.getByRole('button', { name: /Show earlier messages/ }))
      expect(mounted()).toHaveLength(REVEAL_PAGE_SIZE * 2)

      view.rerender(renderFor(reviewer, messages))
      expect(mounted()).toHaveLength(REVEAL_PAGE_SIZE)
    })

    it('returns focus to navigation on replacement and leaves external focus alone', () => {
      const frame = snapshot('2026-08-08T08:00:00Z', 'in_progress', history(2))
      const reader = (member: TeamMember, incarnationId = 'first') => {
        const team = { ...frame.team, incarnationId, members: [member] }
        return <><input aria-label="Replay" />{inspectMember(member, { ...frame, team })}</>
      }
      const view = render(reader(builder))
      const execution = screen.getByRole('button', { name: 'View builder execution' })
      execution.focus()
      view.rerender(reader({ ...builder }))
      expect(document.activeElement).toBe(execution)
      view.rerender(reader({ ...builder, sessionId: 'replacement' }))
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back to communication' }))
      view.rerender(reader(reviewer))
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back to communication' }))
      const replay = screen.getByRole('textbox', { name: 'Replay' })
      replay.focus()
      view.rerender(reader(reviewer, 'second'))
      expect(document.activeElement).toBe(replay)
    })

    it('restores the workbench bookmark only for the same execution and keeps it across a read failure', () => {
      const frame = snapshot('2026-08-08T08:00:00Z', 'in_progress', history(3))
      const positions: AgentTeamsMemberInspectorProps['positions'] = new Map()
      const reader = (incarnationId: string, readOnly = false) => inspectMember(builder, {
        ...frame, team: { ...frame.team, incarnationId },
      }, { positions, viewingLatest: true, readOnly, now: readOnly ? undefined : 1000 })
      const root = () => screen.getByTestId('agent-teams-member-messages').closest<HTMLElement>('.overflow-y-auto')!
      const first = render(reader('run-a'))
      root().scrollTop = 112
      fireEvent.scroll(root())
      first.rerender(reader('run-a', true))
      expect(root().scrollTop).toBe(112)
      first.unmount()
      const reopened = render(reader('run-a'))
      expect(root().scrollTop).toBe(112)
      reopened.rerender(reader('run-b'))
      expect(root().scrollTop).toBe(0)
    })

    it('keeps the first visible member message across a page boundary and a round trip to another member', () => {
      const view = render(renderFor(builder, history(REVEAL_PAGE_SIZE)))
      const root = () => screen.getByTestId('agent-teams-member-messages').closest<HTMLElement>('.overflow-y-auto')!
      const oldest = () => screen.getByTestId('agent-teams-member-message-m-0')
      const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (!this.hasAttribute('data-find-row')) return new DOMRect(0, 0, 300, 80)
        const index = Array.from(this.parentElement!.children).indexOf(this)
        return new DOMRect(0, index * 100 - root().scrollTop, 300, 100)
      })
      onTestFinished(() => rect.mockRestore())
      const hit = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: oldest })
      onTestFinished(() => {
        if (hit) Object.defineProperty(document, 'elementFromPoint', hit)
        else Reflect.deleteProperty(document, 'elementFromPoint')
      })
      root().scrollTop = (REVEAL_PAGE_SIZE - 1) * 100 + 13
      fireEvent.scroll(root())
      view.rerender(renderFor(builder, history(REVEAL_PAGE_SIZE + 3)))
      expect(oldest().getBoundingClientRect().top).toBe(-13)
      view.rerender(renderFor(reviewer, history(100)))
      expect(root().scrollTop).toBe(0)
      expect(mounted()).toHaveLength(REVEAL_PAGE_SIZE)
      view.rerender(renderFor(builder, history(100)))
      expect(oldest().getBoundingClientRect().top).toBe(-13)
      root().scrollTop = 0
      fireEvent.scroll(root())
      view.rerender(renderFor(builder, history(101)))
      expect(root().scrollTop).toBe(0)
      view.rerender(renderFor({ ...builder, sessionId: 'replacement' }, history(101)))
      expect(mounted()).toHaveLength(REVEAL_PAGE_SIZE)
      expect(root().scrollTop).toBe(0)
    })

    it('returns to the newest member page on leaving replay and lets the scroller take keyboard focus', () => {
      const view = render(renderFor(builder, history(90)))
      const root = () => screen.getByTestId('agent-teams-member-messages').closest<HTMLElement>('.overflow-y-auto')!
      fireEvent.click(screen.getByRole('button', { name: /Show earlier messages/ }))
      root().scrollTop = 125
      fireEvent.scroll(root())
      view.rerender(renderFor(builder, history(103), 1000))
      expect(root().scrollTop).toBe(0)
      expect(mounted()).toHaveLength(REVEAL_PAGE_SIZE)
      expect(mounted()[0]).toBe('m-102')
      root().focus()
      expect(document.activeElement).toBe(root())
      root().scrollTop = 50
      fireEvent.scroll(root())
      view.rerender(renderFor(builder, history(103), 2000))
      expect(root().scrollTop).toBe(50)
      expect(document.activeElement).toBe(root())
      view.rerender(renderFor(builder, history(90)))
      view.rerender(renderFor(builder, history(110), 3000))
      expect(root().scrollTop).toBe(0)
      expect(mounted()[0]).toBe('m-109')
    })

    it('scopes the exact find occurrence to the member execution and the open search', async () => {
      const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
      onTestFinished(() => {
        if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scroll)
        else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
      })
      const highlights = new Map<string, { ranges: Range[] }>()
      vi.stubGlobal('CSS', { highlights })
      vi.stubGlobal('Highlight', class {
        ranges: Range[] = []
        add(range: Range) { this.ranges.push(range) }
      })
      const historyWithHits = history(95)
      historyWithHits[85]!.text = 'marker'
      historyWithHits[2]!.text = 'marker and marker'
      const reader = (member: TeamMember, open = true) => (
        <>{renderFor(member, [...historyWithHits])}<FindInPageModal open={open} onClose={vi.fn()} /></>
      )
      const view = render(reader(builder))
      const field = () => screen.getByPlaceholderText('Find')
      const count = () => document.querySelector('[data-find-bar] span.font-mono')?.textContent
      const range = () => highlights.get('cc-find-active')?.ranges[0]
      fireEvent.change(field(), { target: { value: 'marker' } })
      await waitFor(() => expect(count()).toBe('1 / 3'))
      fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true })
      expect(count()).toBe('3 / 3')
      expect(range()?.startOffset).toBe(11)
      view.rerender(reader(reviewer))
      expect(count()).toBe('1 / 3')
      historyWithHits.push(message({ id: 'newer', text: 'marker' }))
      view.rerender(reader(builder))
      expect(count()).toBe('4 / 4')
      expect(range()?.startContainer.parentElement?.closest('[data-find-row]')?.getAttribute('data-find-row')).toBe('m-2')
      expect(range()?.startOffset).toBe(11)
      view.rerender(reader(reviewer, false))
      view.rerender(reader(builder))
      fireEvent.change(field(), { target: { value: 'marker' } })
      await waitFor(() => expect(count()).toBe('1 / 4'))
    })

    it('finds a message that is not mounted yet', async () => {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
      const highlights = new Map<string, { ranges: Range[] }>()
      vi.stubGlobal('CSS', { highlights })
      vi.stubGlobal('Highlight', class {
        ranges: Range[] = []
        priority?: number
        add(range: Range) { this.ranges.push(range) }
      })
      const messages = history(REVEAL_PAGE_SIZE + 10)
      messages[0] = { ...messages[0]!, text: 'Kickoff checklist for the release' }
      render(<>
        {renderFor(builder, messages)}
        <FindInPageModal open onClose={() => {}} />
      </>)
      expect(mounted()).not.toContain('m-0')

      fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'kickoff checklist' } })

      await waitFor(() => expect(
        document.querySelector('[data-find-bar] span.font-mono')?.textContent,
      ).toBe('1 / 1'))
      expect(mounted()).toContain('m-0')
      expect(highlights.get('cc-find-active')?.ranges[0]?.startContainer.parentElement
        ?.closest('[data-find-row]')?.getAttribute('data-find-row')).toBe('m-0')
    })
  })

  it('derives the first start and elapsed duration from task state transitions', () => {
    const snapshots = [
      snapshot('2026-08-08T07:00:00.000Z', 'pending'),
      snapshot('2026-08-08T07:05:00.000Z', 'in_progress'),
      snapshot('2026-08-08T07:12:00.000Z', 'completed'),
    ]
    renderInspector({ snapshots })

    const row = screen.getByTestId('agent-teams-member-task-7')
    const expectedStart = formatWorkbenchMessageTime('2026-08-08T07:05:00.000Z')
    expect(row.textContent).toContain('#7')
    expect(row.textContent).toContain('Build API routes')
    expect(row.textContent).toContain('Completed')
    expect(row.textContent).toContain(`${expectedStart} +7:00`)
    expect(row.getAttribute('data-task-state')).toBe('completed')
    expect(screen.getByText('1/1', { selector: 'dd' })).toBeTruthy()
  })

  it.each(['pending', 'in_progress'] as const)('does not keep a transferred %s task on its former member', (status) => {
    const before = snapshot('2026-08-08T07:00:00.000Z', status)
    const after = snapshot('2026-08-08T07:05:00.000Z', 'in_progress')
    after.tasks[0]!.owner = 'reviewer'
    const { rerender } = renderInspector({ snapshots: [before, after] })

    expect(screen.queryByTestId('agent-teams-member-task-7')).toBeNull()
    expect(screen.queryByText('0/1', { selector: 'dd' })).toBeNull()

    rerender(<AgentTeamsMemberInspector
      snapshots={[before, after]} selectedIndex={1} snapshot={after} member={reviewer}
      isLead={false} leadIsStreaming={false} onBack={vi.fn()} onClose={vi.fn()} onOpenExecution={vi.fn()}
    />)
    expect(screen.getByTestId('agent-teams-member-task-7').getAttribute('data-task-state')).toBe('running')

    rerender(<AgentTeamsMemberInspector
      snapshots={[before, after]} selectedIndex={0} snapshot={before} member={builder}
      isLead={false} leadIsStreaming={false} onBack={vi.fn()} onClose={vi.fn()} onOpenExecution={vi.fn()}
    />)
    expect(screen.getByTestId('agent-teams-member-task-7').getAttribute('data-task-state')).toBe(status === 'pending' ? 'open' : 'running')
  })

  it('does not restore a cleared assignment from the member mailbox', () => {
    const before = snapshot('2026-08-08T07:00:00.000Z', 'in_progress', [message({
      id: 'assignment', from: 'team-lead', to: 'builder', recipients: ['builder'],
      kind: 'system', protocolType: 'task_assignment', taskId: '7',
    })])
    const after = structuredClone(before)
    after.tasks[0]!.owner = ''
    renderInspector({ snapshots: [before, after] })

    expect(screen.queryByTestId('agent-teams-member-task-7')).toBeNull()
    expect(screen.getByText('0/0', { selector: 'dd' })).toBeTruthy()
    expect(screen.getByTestId('agent-teams-member-message-assignment')).toBeTruthy()
  })

  it('shows only unfinished dependencies present in the selected frame', () => {
    const frame = snapshot('2026-08-08T07:00:00.000Z', 'pending')
    frame.tasks = [
      { ...task('pending'), id: '10', blockedBy: ['5'] },
      { ...task('pending'), id: '3', blockedBy: ['99', '1', '2'] },
      { ...task('completed'), id: '1', owner: 'reviewer' },
      { ...task('in_progress'), id: '2', owner: 'reviewer' },
      { ...task('pending'), id: '5', owner: 'reviewer' },
    ]
    renderInspector({ snapshots: [frame] })
    expect(screen.getByText('Idle · waiting for #2')).toBeTruthy()
    const row = screen.getByTestId('agent-teams-member-task-3')
    expect(row.textContent).toContain('Depends on #2')
    expect(row.textContent).not.toContain('#99')
  })

  it('follows the latest running task and restores the earlier one during replay', () => {
    const before = snapshot('2026-08-08T07:00:00.000Z', 'in_progress')
    before.tasks = [{ ...task('in_progress'), id: '1', owner: 'reviewer' }]
    const after = snapshot('2026-08-08T07:05:00.000Z', 'in_progress')
    after.tasks = [{ ...task('in_progress'), id: '2', owner: 'reviewer' }, ...before.tasks]
    const snapshots = [before, after]
    const inspector = (selectedIndex: number) => (
      <AgentTeamsMemberInspector
        snapshots={snapshots} selectedIndex={selectedIndex} snapshot={snapshots[selectedIndex]!}
        member={reviewer} isLead={false} leadIsStreaming={false}
        onBack={vi.fn()} onClose={vi.fn()} onOpenExecution={vi.fn()}
      />
    )
    const { rerender } = render(inspector(1))
    expect(screen.getByText('Executing #2')).toBeTruthy()
    rerender(inspector(0))
    expect(screen.getByText('Executing #1')).toBeTruthy()
    expect(screen.queryByTestId('agent-teams-member-task-2')).toBeNull()
  })

  it('groups what a member is doing, will do next and has done, and says where a stopped member stopped', () => {
    const memberTask = (id: string, status: TeamWorkbenchTask['status'], blockedBy: string[] = []): TeamWorkbenchTask => ({
      id, subject: `Task ${id}`, description: '', owner: 'builder', status, blocks: [], blockedBy, taskListId: 'team-a',
    })
    const stopped: TeamMember = { ...builder, activity: 'stopped' }
    const frame = (generatedAt: string, tasks: TeamWorkbenchTask[]): TeamWorkbenchSnapshot => ({
      version: 'v1',
      generatedAt,
      team: { name: 'team-a', leadAgentId: 'lead@team-a', leadSessionId: 'lead-session', members: [stopped, reviewer] },
      tasks,
      messages: [],
    })
    const snapshots = [
      frame('2026-08-08T07:00:00.000Z', [memberTask('1', 'pending'), memberTask('2', 'pending'), memberTask('3', 'pending', ['2']), memberTask('4', 'pending')]),
      // #1 started and finished between two polls: its duration is unknown,
      // not zero.
      frame('2026-08-08T07:05:00.000Z', [memberTask('1', 'completed'), memberTask('2', 'in_progress'), memberTask('3', 'pending', ['2']), memberTask('4', 'pending')]),
    ]
    render(
      <AgentTeamsMemberInspector
        snapshots={snapshots}
        selectedIndex={1}
        snapshot={snapshots[1]!}
        member={stopped}
        isLead={false}
        leadIsStreaming={false}
        onBack={vi.fn()}
        onClose={vi.fn()}
        onOpenExecution={vi.fn()}
      />,
    )

    const group = (name: string) => screen.getByTestId(`agent-teams-member-task-group-${name}`)
    const ids = (name: string) => Array.from(group(name).querySelectorAll('[data-task-state]')).map(row => row.getAttribute('data-testid'))
    expect(screen.getAllByTestId(/^agent-teams-member-task-group-/).map(node => node.getAttribute('data-testid'))).toEqual([
      'agent-teams-member-task-group-running',
      'agent-teams-member-task-group-upcoming',
      'agent-teams-member-task-group-completed',
    ])
    expect(ids('running')).toEqual(['agent-teams-member-task-2'])
    expect(ids('upcoming')).toEqual(['agent-teams-member-task-3', 'agent-teams-member-task-4'])
    expect(ids('completed')).toEqual(['agent-teams-member-task-1'])

    // The task list still says in progress, but nobody is working on it.
    expect(screen.getByTestId('agent-teams-member-task-2-state').textContent).toBe('Stopped')
    expect(screen.getByText('Stopped · at #2')).toBeTruthy()
    expect(screen.getByTestId('agent-teams-member-task-3').textContent).toContain('Depends on #2')
    expect(screen.getByTestId('agent-teams-member-task-1').textContent).toContain(formatWorkbenchMessageTime('2026-08-08T07:05:00.000Z'))
    expect(screen.getByTestId('agent-teams-member-task-1').textContent).not.toContain('+0:00')
    expect(screen.getByText('1/4', { selector: 'dd' })).toBeTruthy()
  })

  it('shows message direction, renders human Markdown, and narrates protocol payloads', () => {
    const messages = [
      message({
        id: 'human',
        text: '## Finding A\n\n**Key evidence**',
      }),
      message({
        id: 'protocol',
        from: 'reviewer',
        to: 'builder',
        recipients: ['builder'],
        kind: 'system',
        protocolType: 'idle_notification',
        text: '{"type":"idle_notification","idleReason":"available"}',
        timestamp: '2026-08-08T07:11:00.000Z',
      }),
    ]
    const selected = snapshot('2026-08-08T07:12:00.000Z', 'in_progress', messages)
    renderInspector({ snapshots: [selected] })

    const human = screen.getByTestId('agent-teams-member-message-human')
    expect(human.getAttribute('data-message-direction')).toBe('sent')
    expect(human.textContent).toContain('Sent')
    expect(human.textContent).toContain('reviewer')
    expect(human.querySelector('h2')?.textContent).toBe('Finding A')
    expect(human.querySelector('strong')?.textContent).toBe('Key evidence')

    const protocol = screen.getByTestId('agent-teams-member-message-protocol')
    expect(protocol.getAttribute('data-message-direction')).toBe('received')
    expect(protocol.getAttribute('data-message-body')).toBe('lifecycle')
    expect(protocol.className).toContain('color-tertiary')
    expect(protocol.textContent).toContain('Received')
    expect(protocol.textContent).toContain('Went idle, waiting for work · available')
    expect(protocol.textContent).not.toContain('idle_notification')
  })

  it('gives inspector navigation and execution buttons 44px touch targets on H5', () => {
    document.documentElement.setAttribute('data-touch-h5', 'true')
    onTestFinished(() => document.documentElement.removeAttribute('data-touch-h5'))
    renderInspector()

    const back = screen.getByRole('button', { name: 'Back to communication' })
    const close = screen.getByRole('button', { name: 'Close communication panel' })
    expect(back.className).toContain('min-h-11 min-w-11')
    expect(close.className).toContain('h-11 w-11')
    expect(screen.getByRole('button', { name: 'View builder execution' }).className).toContain('min-h-11')
  })

  it('calls back for the feed, close control, and explicit execution handoff', () => {
    const onBack = vi.fn()
    const onClose = vi.fn()
    const onOpenExecution = vi.fn()
    renderInspector({ onBack, onClose, onOpenExecution })

    const back = screen.getByRole('button', { name: 'Back to communication' })
    const close = screen.getByRole('button', { name: 'Close communication panel' })
    expect(back.className).not.toContain('min-h-11')
    expect(back.classList.contains('h-6')).toBe(true)
    expect(close.className).toContain('h-7 w-7')
    fireEvent.click(back)
    fireEvent.click(close)
    fireEvent.click(screen.getByRole('button', { name: 'View builder execution' }))

    expect(onBack).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onOpenExecution).toHaveBeenCalledTimes(1)
  })

  it('reports the model a teammate runs on, and flags one that inherits the lead', () => {
    const lead: TeamMember = {
      agentId: 'lead@team-a',
      name: 'lead',
      role: 'Lead',
      status: 'running',
      model: 'claude-opus-4-8',
    }
    const base = snapshot('2026-08-08T07:00:00.000Z', 'pending')
    const withLead: TeamWorkbenchSnapshot = {
      ...base,
      team: { ...base.team, members: [lead, builder, reviewer] },
    }
    const renderMember = (member: TeamMember) => render(
      <AgentTeamsMemberInspector
        snapshots={[withLead]}
        selectedIndex={0}
        snapshot={withLead}
        member={member}
        isLead={false}
        leadIsStreaming={false}
        onBack={vi.fn()}
        onClose={vi.fn()}
        onOpenExecution={vi.fn()}
      />,
    )

    // A teammate with its own model shows the full id, not the short family.
    const own = renderMember({ ...builder, model: 'claude-haiku-4-5' })
    const ownCell = screen.getByTestId('agent-teams-member-model')
    expect(ownCell.textContent).toBe('claude-haiku-4-5')
    expect(ownCell.getAttribute('data-model-inherited')).toBe('false')
    own.unmount()

    // One with no model of its own names where the model comes from.
    renderMember({ ...builder })
    const inheritedCell = screen.getByTestId('agent-teams-member-model')
    expect(inheritedCell.textContent).toBe('Inherit from lead · claude-opus-4-8')
    expect(inheritedCell.getAttribute('data-model-inherited')).toBe('true')
  })

  it('shows the actual provider snapshot alongside its model', () => {
    const frame = snapshot('2026-08-08T07:00:00.000Z', 'pending')
    render(<AgentTeamsMemberInspector
      snapshots={[frame]} selectedIndex={0} snapshot={frame}
      member={{ ...builder, model: 'same-model-id', providerId: 'saved-provider', providerName: 'Execution provider' }}
      isLead={false} leadIsStreaming={false} onBack={vi.fn()} onClose={vi.fn()} onOpenExecution={vi.fn()}
    />)
    expect(screen.getByTestId('agent-teams-member-provider').textContent).toBe('Execution provider')
    expect(screen.getByTestId('agent-teams-member-model').textContent).toBe('same-model-id')
  })

  it('never leaves the model cell blank when nothing is known', () => {
    renderInspector()

    const cell = screen.getByTestId('agent-teams-member-model')
    expect(cell.textContent).toBe('Unknown')
    expect(cell.textContent).not.toContain('undefined')
  })

  describe('recovery states', () => {
    const now = Date.parse('2026-08-08T07:00:00.000Z')

    function memberFrame(member: TeamMember, incarnationId?: string): TeamWorkbenchSnapshot {
      const base = snapshot('2026-08-08T07:00:00.000Z', 'in_progress')
      return {
        ...base,
        team: { ...base.team, incarnationId, members: [member, reviewer] },
      }
    }

    function renderMember(member: TeamMember, clock?: number, frame = memberFrame(member)) {
      return render(inspectMember(member, frame, { now: clock }))
    }

    it.each([
      ['restarting', false, 'Restarting', null],
      ['exited', false, 'Exited', null],
      ['restarting', true, 'Archived', null],
      ['active', false, 'In progress', null],
      ['stopped', false, 'Stopped', 'stopped'],
    ] as const)('matches the canvas task status when its owner is %s (archived %s)', (activity, archived, label, stalled) => {
      const member = { ...builder, activity }
      const frame = memberFrame(member)
      if (archived) frame.deletedAt = frame.generatedAt
      frame.tasks.push({ ...task('completed'), id: '8' })
      renderMember(member, now, frame)

      const row = screen.getByTestId('agent-teams-member-task-7')
      expect(row.getAttribute('data-task-state')).toBe('running')
      expect(row.getAttribute('data-task-stalled')).toBe(stalled)
      expect(screen.getByTestId('agent-teams-member-task-7-state').textContent).toBe(label)
      expect(screen.getByTestId('agent-teams-member-task-8-state').textContent).toBe('Completed')
    })

    describe('plan recovery guidance', () => {
      const approval = { requestId: 'request', toolName: 'Read', input: {}, agentId: builder.agentId }
      const question = { ...approval, requestId: 'question', toolName: 'AskUserQuestion' }

      function leader(...pending: PendingPermission[]): PerSessionState {
        return {
          ...createDefaultSessionState(), connectionState: 'connected', connectionSnapshotReady: true,
          pendingPermissions: Object.fromEntries(pending.map(request => [request.requestId, request])),
          pendingPermission: pending.at(-1) ?? null,
        }
      }

      async function showControlledMember(state: 'paused' | 'start_failed' | 'waiting_approval') {
        const runtime = { providerId: 'fixture', modelId: 'model' }
        const worker = { id: 'build', name: 'builder', agentType: 'worker', prompt: 'Build', runtime }
        const plan = {
          schemaVersion: 1, sessionId: 'lead-session', planId: 'plan', teamName: 'team-a', incarnationId: 'run-a',
          revision: 3, state: 'running', workDir: '/fixture', createdAt: now - 2000, updatedAt: now - 1000,
          leaderRuntime: runtime, members: [worker], tasks: [],
          launch: { status: 'running', memberIds: { build: 'cli-a' } },
        } satisfies NonNullable<TeamPlanEntry['plan']>
        const control: TeamRuntimeControl = {
          revision: 4, state: 'partial',
          members: [{
            id: worker.id, name: worker.name, sessionId: 'cli-a', runtime, state,
            selectable: state !== 'waiting_approval', requestIds: state === 'waiting_approval' ? [approval.requestId] : [],
          }],
        }
        const member: TeamMember = {
          ...builder, sessionId: 'cli-a', activity: 'stopped',
          status: state === 'start_failed' ? 'error' : 'idle',
          lastError: state === 'start_failed' ? 'Prompt is too long' : undefined,
        }
        const frame = memberFrame(member, plan.incarnationId)
        const timeline = { teamName: plan.teamName, snapshots: [frame], loading: false, error: null }
        const { bySession } = useTeamPlanStore.getState()
        const { sessions } = useChatStore.getState()
        const { workbenchesBySession } = useTeamStore.getState()
        const get = vi.spyOn(teamPlansApi, 'get').mockImplementation(async () => structuredClone({ plan, control }))
        onTestFinished(() => {
          get.mockRestore()
          useTeamPlanStore.setState({ bySession })
          useChatStore.setState({ sessions })
          useTeamStore.setState({ workbenchesBySession })
        })
        useChatStore.setState({ sessions: { [plan.sessionId]: leader(approval) } })
        useTeamStore.setState({ workbenchesBySession: { [plan.sessionId]: timeline } })
        await useTeamPlanStore.getState().refresh(plan.sessionId)
        const snapshot = snapshotWithHistoricalMembers(timeline.snapshots, 0)!
        const view = render(inspectMember(member, snapshot, { now, snapshots: timeline.snapshots }))
        expect(get).toHaveBeenCalledOnce()
        return { plan, control, member, frame, timeline, view, get }
      }

      it.each([
        ['paused', 'Paused'],
        ['start_failed', 'Launch failed'],
      ] as const)('points a %s member to the original team roster', async (state, label) => {
        await showControlledMember(state)
        expect(screen.getByText('Current').nextElementSibling?.textContent).toBe(label)
        const advice = screen.getByTestId('agent-teams-member-recovery-hint').textContent
        expect(advice).toBe(t('agentTeams.member.planResumeHint'))
        expect(advice).not.toMatch(/send a message|\/compact/i)
        if (state === 'start_failed') {
          expect(screen.getByTestId('agent-teams-member-last-error').textContent).toBe('Prompt is too long')
        }
      })

      it('respects the phone workspace permission to resume a team', async () => {
        const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
        workspace.remote = true
        const mock = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
        onTestFinished(() => { mock.mockRestore() })
        const { view, frame, member } = await showControlledMember('paused')
        expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent).toBe('Read only')
        workspace.remote = false
        view.rerender(inspectMember(member, frame, { now }))
        expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent).toBe(t('agentTeams.member.planResumeHint'))
      })

      it('withdraws approval instructions as soon as the leader resolves the request', async () => {
        const { plan, get } = await showControlledMember('waiting_approval')
        expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent).toBe(t('agentTeams.member.planApprovalHint'))
        act(() => useChatStore.getState().handleServerMessage(plan.sessionId, {
          type: 'permission_resolved', requestId: approval.requestId, permissionType: 'tool', allowed: true,
        }))
        expect(screen.queryByTestId('agent-teams-member-recovery-hint')).toBeNull()
        expect(screen.getByText('Awaiting approval')).toBeTruthy()
        expect(get).toHaveBeenCalledOnce()
      })

      it('requires an actionable request for this member in the synchronized lead session', async () => {
        const { plan, get } = await showControlledMember('waiting_approval')
        const live = leader(approval)
        for (const session of [
          undefined, leader(), leader({ ...approval, submitting: true }), leader({ ...approval, sourceConflict: true }),
          leader({ ...approval, agentId: undefined }), leader({ ...approval, agentId: reviewer.agentId }),
          { ...live, connectionState: 'disconnected' as const }, { ...live, connectionSnapshotReady: false },
          { ...live, awaitingReconnectSync: true },
        ]) {
          act(() => useChatStore.setState({ sessions: session ? { other: live, [plan.sessionId]: session } : { other: live } }))
          expect(screen.queryByTestId('agent-teams-member-recovery-hint')).toBeNull()
        }
        act(() => useChatStore.setState({ sessions: { [plan.sessionId]: { ...live, pendingPermissions: undefined } } }))
        expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent).toBe(t('agentTeams.member.planApprovalHint'))
        expect(get).toHaveBeenCalledOnce()
      })

      it('rejects a request shared by two members or reserved for the native runtime', async () => {
        const { plan, control } = await showControlledMember('waiting_approval')
        const row = control.members[0]!
        control.members.push({ ...row, name: 'reviewer', id: 'review', sessionId: 'cli-b' })
        await act(async () => useTeamPlanStore.getState().refresh(plan.sessionId))
        expect(screen.queryByTestId('agent-teams-member-recovery-hint')).toBeNull()
        control.members.pop()
        const native = { ...approval, requestId: 'runtime:review:read' }
        row.requestIds = [native.requestId]
        act(() => useChatStore.setState({ sessions: { [plan.sessionId]: leader(native) } }))
        await act(async () => useTeamPlanStore.getState().refresh(plan.sessionId))
        expect(screen.queryByTestId('agent-teams-member-recovery-hint')).toBeNull()
      })

      it('prioritizes the member question and falls back to an outstanding approval without another read', async () => {
        const { plan, control, get } = await showControlledMember('waiting_approval')
        control.members[0]!.requestIds.push(question.requestId)
        await act(async () => useTeamPlanStore.getState().refresh(plan.sessionId))
        act(() => useChatStore.setState({ sessions: { [plan.sessionId]: leader(approval, question) } }))
        const hint = () => screen.getByTestId('agent-teams-member-recovery-hint').textContent
        expect(screen.getByText(t('delegation.blocked'))).toBeTruthy()
        expect(hint()).toBe(t('agentTeams.member.planQuestionHint'))
        act(() => useChatStore.getState().handleServerMessage(plan.sessionId, {
          type: 'permission_resolved', requestId: question.requestId, permissionType: 'tool', allowed: true,
        }))
        expect(screen.getByText('Awaiting approval')).toBeTruthy()
        expect(hint()).toBe(t('agentTeams.member.planApprovalHint'))
        expect(get).toHaveBeenCalledTimes(2)
      })

      it.each(['time', 'roster'])('requires a fresh read when a frame with the same version changes %s', async change => {
        const { frame, member, plan, timeline, view, get } = await showControlledMember('paused')
        const store = useTeamPlanStore.getState()
        const next = change === 'time'
          ? { ...frame, generatedAt: new Date(now + 1000).toISOString() }
          : { ...frame, team: { ...frame.team, members: [member] } }
        await act(async () => {
          const pending = store.refresh(plan.sessionId)
          useTeamStore.setState({ workbenchesBySession: { [plan.sessionId]: { ...timeline, snapshots: [next] } } })
          expect(store.refresh(plan.sessionId)).toBe(pending)
          await pending
        })
        view.rerender(inspectMember(member, next, { now: now + 1000 }))
        expect(screen.queryByTestId('agent-teams-member-recovery-hint')).toBeNull()
        await act(async () => store.refresh(plan.sessionId))
        expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent).toBe(t('agentTeams.member.planResumeHint'))
        expect(get).toHaveBeenCalledTimes(3)
      })

      it('restores guidance on a successful read after a temporary failure', async () => {
        const { plan, get } = await showControlledMember('paused')
        get.mockRejectedValueOnce(new Error('Offline'))
        await act(async () => useTeamPlanStore.getState().refresh(plan.sessionId))
        expect(screen.queryByTestId('agent-teams-member-recovery-hint')).toBeNull()
        await act(async () => useTeamPlanStore.getState().refresh(plan.sessionId))
        expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent).toBe(t('agentTeams.member.planResumeHint'))
      })

      it('withdraws advice when the control is stale, ambiguous or unavailable', async () => {
        const { plan, control, get } = await showControlledMember('paused')
        const original = useTeamPlanStore.getState().bySession[plan.sessionId]!
        const row = control.members[0]!
        for (const flag of [{ loading: true }, { error: 'offline' }, { busy: true }, { conflict: true }]) {
          act(() => useTeamPlanStore.setState({ bySession: { [plan.sessionId]: { ...original, ...flag } } }))
          expect(screen.queryByTestId('agent-teams-member-recovery-hint'), JSON.stringify(flag)).toBeNull()
        }
        const changes: Partial<Pick<TeamPlanEntry, 'plan' | 'control'>>[] = [
          { plan: { ...plan, incarnationId: 'run-b' } },
          { plan: { ...plan, teamName: 'team-b' } },
          { plan: { ...plan, sessionId: 'other-lead' } },
          { plan: { ...plan, state: 'interrupted' } },
          { control: undefined },
          { control: { ...control, state: 'resuming' } },
          { control: { ...control, state: 'pausing' } },
          { control: { ...control, members: [{ ...row, sessionId: 'cli-b' }] } },
          { control: { ...control, members: [{ ...row, name: 'reviewer' }] } },
          { control: { ...control, members: [row, { ...row, id: 'duplicate' }] } },
          { control: { ...control, members: [{ ...row, state: 'unknown', selectable: false }] } },
          { control: { ...control, members: [{ ...row, state: 'waiting_approval', selectable: false }] } },
          { control: { ...control, members: [{ ...row, requestIds: ['unexpected'] }] } },
          { control: { ...control, members: [{ ...row, selectable: false }] } },
        ]
        for (const change of changes) {
          get.mockResolvedValueOnce({ plan, control, ...change })
          await act(async () => useTeamPlanStore.getState().refresh(plan.sessionId))
          expect(screen.queryByTestId('agent-teams-member-recovery-hint'), JSON.stringify(change)).toBeNull()
        }
      })
    })

    it('keeps native stops and failed exits readable without offering recovery by message', () => {
      const onOpenExecution = vi.fn()
      const inspect = (member: TeamMember, state: 'running' | 'stopped') => inspectMember(member, {
        ...memberFrame(member), native: { state, pendingApprovalIds: [] },
      }, { now, onOpenExecution })
      const view = render(inspect({ ...builder, status: 'idle', activity: 'stopped' }, 'stopped'))
      expect(screen.queryByTestId('agent-teams-member-recovery-hint')).toBeNull()
      view.rerender(inspect({ ...builder, status: 'error', activity: 'exited', lastError: 'Worker failed' }, 'running'))
      expect(screen.getByText('Error · Exited')).toBeTruthy()
      expect(screen.getByTestId('agent-teams-member-last-error').textContent).toBe('Worker failed')
      expect(screen.queryByTestId('agent-teams-member-recovery-hint')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'View builder execution' }))
      expect(onOpenExecution).toHaveBeenCalledOnce()
      view.rerender(inspect({ ...builder, status: 'completed', activity: 'exited' }, 'running'))
      expect(screen.getByText('Current').nextElementSibling?.textContent).toBe('Exited')
      expect(screen.queryByTestId('agent-teams-member-recovery')).toBeNull()
    })

    it('withholds recovery instructions for replay, read-only and departed or ambiguous executions', () => {
      const member: TeamMember = { ...builder, sessionId: 'cli-a', status: 'error', lastError: 'Prompt is too long' }
      const frame = memberFrame(member, 'run-a')
      const view = renderMember(member, now, frame)
      expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent).toContain('/compact')
      const withRoster = (...members: TeamMember[]) => ({ ...frame, team: { ...frame.team, members } })
      const cases: Partial<AgentTeamsMemberInspectorProps>[] = [
        { readOnly: true }, { viewingLatest: false }, { snapshots: [frame, frame], selectedIndex: 0 },
        { snapshots: [withRoster(reviewer)] },
        { snapshots: [withRoster({ ...member, sessionId: 'cli-b' })] },
        { snapshots: [withRoster(member, { ...reviewer, sessionId: member.sessionId })] },
        { snapshots: [withRoster(member, { ...member, sessionId: 'cli-b' })] },
        { snapshots: [withRoster({ ...member, activity: 'unknown' })] },
      ]
      for (const props of cases) {
        view.rerender(inspectMember(member, frame, { now, ...props }))
        expect(screen.getByTestId('agent-teams-member-last-error').textContent).toBe('Prompt is too long')
        expect(screen.queryByTestId('agent-teams-member-recovery-hint'), JSON.stringify(props)).toBeNull()
      }
    })

    it('keeps the Android execution and retry countdown without suggesting a member write', () => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      const mock = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      onTestFinished(() => { mock.mockRestore() })
      const failure = 'prompt is too long: 215000 tokens > 200000 maximum'
      const failed = renderMember({ ...builder, status: 'error', lastError: failure })
      expect(screen.getByTestId('agent-teams-member-last-error').textContent).toBe(failure)
      expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent).toBe('Read only')
      expect(screen.getByRole('button', { name: 'View builder execution' })).toBeTruthy()
      failed.unmount()
      const stopped = renderMember({ ...builder, status: 'idle', activity: 'stopped' })
      expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent).toBe('Read only')
      stopped.unmount()
      renderMember({
        ...builder, status: 'idle', activity: 'idle', lastError: 'overloaded',
        autoRetry: { attempt: 2, max: 5, nextAt: now + 45_000 },
      }, now)
      expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent).toBe('Retrying automatically in 45s')
    })

    it('says a stopped member resumes from its saved conversation when messaged', () => {
      const onOpenExecution = vi.fn()
      const frame = snapshot('2026-08-08T07:00:00.000Z', 'in_progress')
      const stopped: TeamMember = { ...builder, status: 'idle', activity: 'stopped' }
      render(
        <AgentTeamsMemberInspector
          snapshots={[frame]}
          selectedIndex={0}
          snapshot={frame}
          member={stopped}
          isLead={false}
          leadIsStreaming={false}
          onBack={vi.fn()}
          onClose={vi.fn()}
          onOpenExecution={onOpenExecution}
        />,
      )

      // Where it stopped, not just that it stopped.
      expect(screen.getByText('Stopped · at #7')).toBeTruthy()
      const notice = screen.getByTestId('agent-teams-member-recovery')
      expect(notice.getAttribute('data-member-state')).toBe('stopped')
      expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent)
        .toBe('Send a message to resume it from its saved conversation')
      expect(screen.queryByTestId('agent-teams-member-last-error')).toBeNull()

      // The way back is the member's own conversation, where the composer lives.
      const execution = screen.getByRole('button', { name: 'View builder execution' }) as HTMLButtonElement
      expect(execution.disabled).toBe(false)
      fireEvent.click(execution)
      expect(onOpenExecution).toHaveBeenCalledOnce()
    })

    it('counts down to the next automatic retry and names the failure behind it', () => {
      const retrying: TeamMember = {
        ...builder,
        status: 'idle',
        activity: 'idle',
        lastError: 'API Error: 529 overloaded',
        autoRetry: { attempt: 2, max: 5, nextAt: now + 45_000 },
      }
      const view = renderMember(retrying, now)

      expect(screen.getByText('Auto-retry 2/5')).toBeTruthy()
      expect(screen.getByTestId('agent-teams-member-recovery').getAttribute('data-member-state'))
        .toBe('retrying')
      expect(screen.getByTestId('agent-teams-member-last-error').textContent)
        .toBe('API Error: 529 overloaded')
      expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent)
        .toBe('Retrying automatically in 45s')

      view.rerender(
        <AgentTeamsMemberInspector
          snapshots={[]}
          selectedIndex={0}
          snapshot={snapshot('2026-08-08T07:00:00.000Z', 'in_progress')}
          member={{ ...retrying, autoRetry: { attempt: 3, max: 5, nextAt: now + 125_000 } }}
          isLead={false}
          leadIsStreaming={false}
          now={now}
          onBack={vi.fn()}
          onClose={vi.fn()}
          onOpenExecution={vi.fn()}
        />,
      )
      expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent)
        .toBe('Retrying automatically in about 2 min')
      view.unmount()

      // Past its schedule, the retry is due rather than counting negative.
      renderMember(retrying, now + 46_000)
      expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent)
        .toBe('Retrying automatically now')
    })

    it('shows no countdown while replaying, where the present clock means nothing', () => {
      renderMember({
        ...builder,
        status: 'idle',
        activity: 'idle',
        lastError: 'API Error: 529 overloaded',
        autoRetry: { attempt: 1, max: 5, nextAt: now + 15_000 },
      })

      expect(screen.getByText('Auto-retry 1/5')).toBeTruthy()
      expect(screen.getByTestId('agent-teams-member-last-error').textContent)
        .toBe('API Error: 529 overloaded')
      expect(screen.queryByTestId('agent-teams-member-recovery-hint')).toBeNull()
    })

    it('keeps a long failure reason on one line with the full text on hover', () => {
      const reason = 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 215000 tokens > 200000 maximum"}}'
      renderMember({ ...builder, status: 'error', activity: 'idle', lastError: reason })

      expect(screen.getByText('Error')).toBeTruthy()
      expect(screen.getByTestId('agent-teams-member-recovery').getAttribute('data-member-state'))
        .toBe('error')
      const lastError = screen.getByTestId('agent-teams-member-last-error')
      expect(lastError.textContent).toBe(reason)
      expect(lastError.getAttribute('title')).toBe(reason)
      expect(lastError.className).toContain('truncate')
      // Resending into a full context fails the same way, so the hint names /compact.
      expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent)
        .toBe('Its context is full. Type /compact in its conversation, then send a message to let it continue')
    })

    it('points a stopped member whose context is full at /compact too', () => {
      renderMember({ ...builder, status: 'idle', activity: 'stopped', lastError: 'Prompt is too long' })

      expect(screen.getByTestId('agent-teams-member-recovery').getAttribute('data-member-state'))
        .toBe('stopped')
      expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent)
        .toBe('Its context is full. Type /compact in its conversation, then send a message to let it continue')
    })

    it('keeps the plain recovery hint for any other failure', () => {
      renderMember({ ...builder, status: 'error', activity: 'idle', lastError: 'Credit balance is too low' })

      expect(screen.getByTestId('agent-teams-member-recovery-hint').textContent)
        .toBe('Once the problem is fixed, send a message to let it continue')
    })

    it('drops the failure notice while a failed member works its way back', () => {
      renderMember({ ...builder, status: 'error', activity: 'active', lastError: 'Credit balance is too low' })

      expect(screen.getByText('Executing #7')).toBeTruthy()
      expect(screen.queryByTestId('agent-teams-member-recovery')).toBeNull()
    })
  })
})
