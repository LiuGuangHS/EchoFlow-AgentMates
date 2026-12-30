import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsStore } from '../../stores/settingsStore'
import type { TeamWorkbenchSnapshot, TeamWorkbenchTask } from '../../types/team'
import { AgentTeamsCanvas, type AgentTeamsCanvasProps } from './AgentTeamsCanvas'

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
    taskListId: 'canvas-team',
  }
}

function snapshot(version: 'previous' | 'current'): TeamWorkbenchSnapshot {
  const current = version === 'current'
  return {
    version,
    generatedAt: current ? '2026-08-12T02:30:00.000Z' : '2026-08-12T02:29:00.000Z',
    team: {
      name: 'canvas-team',
      leadAgentId: 'team-lead@canvas-team',
      members: [
        { agentId: 'team-lead@canvas-team', name: 'team-lead', role: 'Lead', status: 'running' },
        { agentId: 'builder@canvas-team', name: 'builder', role: 'Frontend', status: 'running', activity: 'active' },
        { agentId: 'reviewer@canvas-team', name: 'reviewer', role: 'Review', status: 'idle', activity: 'idle' },
        { agentId: 'qa@canvas-team', name: 'qa', role: 'QA', status: current ? 'completed' : 'running', activity: current ? 'exited' : 'idle' },
      ],
    },
    tasks: current
      ? [
          task('1', 'completed', [], 'builder'),
          task('2', 'in_progress', ['1'], 'builder'),
          task('3', 'pending', ['2'], 'reviewer'),
          task('4', 'completed', ['1'], 'qa'),
        ]
      : [
          task('1', 'in_progress', [], 'builder'),
          task('2', 'pending', ['1'], 'builder'),
          task('3', 'pending', ['2'], 'reviewer'),
          task('4', 'pending', ['1'], 'qa'),
        ],
    messages: [
      {
        id: 'peer-message',
        from: 'builder',
        to: 'reviewer',
        recipients: ['reviewer'],
        kind: 'direct',
        text: 'The first task is ready for review.',
        timestamp: '2026-08-12T02:29:30.000Z',
      },
      {
        id: 'lead-message',
        from: 'team-lead',
        to: 'builder',
        recipients: ['builder'],
        kind: 'system',
        text: '{"type":"task_assignment","taskId":"2","subject":"Task 2"}',
        protocolType: 'task_assignment',
        taskId: '2',
        timestamp: '2026-08-12T02:29:40.000Z',
      },
      {
        id: 'claim-message',
        from: 'builder',
        to: 'builder',
        recipients: ['builder'],
        kind: 'system',
        text: '{"type":"task_assignment","taskId":"2","subject":"Task 2"}',
        protocolType: 'task_assignment',
        taskId: '2',
        timestamp: '2026-08-12T02:29:50.000Z',
      },
    ],
  }
}

function props(overrides: Partial<AgentTeamsCanvasProps> = {}): AgentTeamsCanvasProps {
  const previousSnapshot = snapshot('previous')
  const currentSnapshot = snapshot('current')
  return {
    snapshots: [previousSnapshot, currentSnapshot],
    selectedIndex: 1,
    snapshot: currentSnapshot,
    previousSnapshot,
    leadIsStreaming: true,
    activeMessageId: 'peer-message',
    selectedMemberId: null,
    onSelectMember: vi.fn(),
    onSelectTask: vi.fn(),
    ...overrides,
  }
}

function canvasAt(snapshots: TeamWorkbenchSnapshot[], selectedIndex = snapshots.length - 1) {
  return <AgentTeamsCanvas {...props({
    snapshots,
    selectedIndex,
    snapshot: snapshots[selectedIndex]!,
    previousSnapshot: snapshots[selectedIndex - 1],
    activeMessageId: null,
  })} />
}

describe('AgentTeamsCanvas', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
  })

  describe('initial canvas position', () => {
    const getViewport = () => screen.getByTestId('agent-teams-canvas-viewport')

    function canvasProps(tasks = [task('1', 'in_progress', [], 'builder')]) {
      const current = snapshot('current')
      current.team.members = current.team.members.slice(0, 2)
      current.tasks = tasks
      current.messages = []
      return props({
        snapshots: [current],
        selectedIndex: 0,
        snapshot: current,
        previousSnapshot: undefined,
        activeMessageId: null,
      })
    }

    function expectVisible(id: string, width: number) {
      const viewport = getViewport()
      const node = screen.getByTestId(`agent-teams-canvas-${id}`)
      const left = Number.parseFloat(node.style.left) - viewport.scrollLeft
      expect(left, id).toBeGreaterThanOrEqual(0)
      expect(left + width, id).toBeLessThanOrEqual(viewport.clientWidth)
    }

    afterEach(() => {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    })

    it('reveals a partially focused card in both axes and preserves a fully visible one', () => {
      render(<AgentTeamsCanvas {...props()} />)
      const viewport = getViewport()
      vi.spyOn(viewport, 'clientWidth', 'get').mockReturnValue(320)
      vi.spyOn(viewport, 'clientHeight', 'get').mockReturnValue(240)
      vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 80, 320, 240))
      viewport.scrollLeft = 500
      viewport.scrollTop = 320
      const task = screen.getByTestId('agent-teams-canvas-task-3')
      vi.spyOn(task, 'getBoundingClientRect').mockReturnValue(new DOMRect(336, 266, 200, 92))
      act(() => task.focus())
      expect(viewport.scrollLeft).toBeGreaterThanOrEqual(500 + 196)
      expect(viewport.scrollTop).toBeGreaterThanOrEqual(320 + 38)
      const position = [viewport.scrollLeft, viewport.scrollTop]
      const visible = screen.getByTestId('agent-teams-canvas-task-4')
      vi.spyOn(visible, 'getBoundingClientRect').mockReturnValue(new DOMRect(36, 96, 200, 92))
      act(() => visible.focus())
      expect([viewport.scrollLeft, viewport.scrollTop]).toEqual(position)
      const member = screen.getByTestId('agent-teams-canvas-member-builder@canvas-team')
      vi.spyOn(member, 'getBoundingClientRect').mockReturnValue(new DOMRect(-56, 15, 176, 166))
      act(() => member.focus())
      expect(viewport.scrollLeft).toBeLessThanOrEqual(position[0]! - 76)
      expect(viewport.scrollTop).toBeLessThanOrEqual(position[1]! - 65)
      expect(document.activeElement).toBe(member)
    })

    describe('keyboard focus on resize', () => {
      function renderResizableCanvas(splitView = false) {
        const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1280)
        const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(900)
        let notify = () => {}
        vi.stubGlobal('ResizeObserver', class {
          constructor(listener: () => void) { notify = listener }
          observe() {}
          disconnect() {}
        })
        const current = canvasProps([
          task('1', 'completed'), task('2', 'completed'), task('3', 'pending', ['1', '2']),
        ])
        render(
          <>
            <button type="button">Outside</button>
            <AgentTeamsCanvas {...current} focusedTaskId="3" splitView={splitView} />
          </>,
        )
        const viewport = getViewport()
        vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
          () => new DOMRect(20, 80, viewport.clientWidth, viewport.clientHeight),
        )

        function focusCard(id: string, cardWidth = 200, cardHeight = 92) {
          const node = screen.getByTestId(`agent-teams-canvas-${id}`)
          vi.spyOn(node, 'getBoundingClientRect').mockImplementation(() => new DOMRect(
            20 + parseFloat(node.style.left) - viewport.scrollLeft,
            80 + parseFloat(node.style.top) - viewport.scrollTop,
            cardWidth, cardHeight,
          ))
          act(() => node.focus())
          return node
        }

        function resize(nextWidth: number, nextHeight: number) {
          width.mockReturnValue(nextWidth)
          height.mockReturnValue(nextHeight)
          act(() => notify())
        }

        return { viewport, focusCard, resize }
      }

      it('keeps the same task visible through successive width changes without a second Tab', () => {
        const { viewport, focusCard, resize } = renderResizableCanvas()
        const target = focusCard('task-3')
        resize(960, 900)
        expect(viewport.scrollLeft).toBe(0)
        resize(390, 900)
        expect(viewport.scrollLeft).toBe(476)
        fireEvent.scroll(viewport)
        resize(320, 900)
        expect(viewport.scrollLeft).toBe(546)
        expect(viewport.scrollTop).toBe(0)
        expect(document.activeElement).toBe(target)
      })

      it('reveals a lower row on a height-only resize after a keyboard pan', () => {
        const { viewport, focusCard, resize } = renderResizableCanvas()
        resize(390, 900)
        const target = focusCard('task-2')
        fireEvent.scroll(viewport)
        const left = viewport.scrollLeft
        resize(390, 320)
        expect(viewport.scrollTop).toBe(328)
        expect(viewport.scrollLeft).toBe(left)
        expect(document.activeElement).toBe(target)
      })

      it('keeps the focused lead in view when framing the first row would hide it', () => {
        const { viewport, focusCard, resize } = renderResizableCanvas()
        const lead = focusCard('member-team-lead@canvas-team', 176, 130)
        resize(390, 280)
        expect(viewport.scrollTop).toBe(0)
        expect(viewport.scrollLeft).toBe(346)
        expect(document.activeElement).toBe(lead)
      })

      it.each([false, true])('follows focus again after widening clamps both scroll offsets (split: %s)', split => {
        const { viewport, focusCard, resize } = renderResizableCanvas(split)
        const target = focusCard('task-3')
        resize(390, 320)
        expect([viewport.scrollLeft, viewport.scrollTop]).toEqual([476, 222])
        fireEvent.scroll(viewport)

        // The browser clamps both axes before delivering the resize.
        viewport.scrollLeft = 0
        viewport.scrollTop = 0
        resize(1280, 900)
        fireEvent.scroll(viewport)
        resize(320, 280)
        expect([viewport.scrollLeft, viewport.scrollTop]).toEqual([546, 262])
        expect(document.activeElement).toBe(target)
      })

      it('respects a manual pan away from the still focused card', () => {
        const { viewport, focusCard, resize } = renderResizableCanvas()
        const target = focusCard('task-3')
        resize(390, 640)
        viewport.scrollLeft = 109
        viewport.scrollTop = 25
        fireEvent.scroll(viewport)
        resize(320, 350)
        expect([viewport.scrollLeft, viewport.scrollTop]).toEqual([109, 25])
        expect(document.activeElement).toBe(target)
      })

      it('ignores external keyboard focus and a highlighted task without DOM focus', () => {
        const { viewport, focusCard, resize } = renderResizableCanvas()
        focusCard('task-3')
        const outside = screen.getByText('Outside')
        act(() => outside.focus())
        resize(390, 760)
        expect([viewport.scrollLeft, viewport.scrollTop]).toEqual([0, 0])
        expect(document.activeElement).toBe(outside)
      })
    })

    it.each([334, 544, 712])('shows the lead, worker and task in a %ipx pane without moving focus', width => {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width)
      const focused = document.activeElement
      render(<AgentTeamsCanvas {...canvasProps()} />)

      expectVisible('member-team-lead@canvas-team', 176)
      expectVisible('member-builder@canvas-team', 176)
      expectVisible('task-1', 200)
      expect(getViewport().scrollTop).toBe(0)
      expect(document.activeElement).toBe(focused)
    })

    it.each([false, true])('shows both independent tasks and their owners at 544px (staged: %s)', staged => {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(544)
      const initial = canvasProps([])
      const current = canvasProps([
        task('1', 'in_progress', [], 'builder'),
        task('2', 'in_progress', [], 'reviewer'),
      ])
      const members = snapshot('current').team.members.slice(0, 3)
      initial.snapshot.team.members = members
      current.snapshot.team.members = members
      const { rerender } = render(<AgentTeamsCanvas {...(staged ? initial : current)} />)
      if (staged) rerender(<AgentTeamsCanvas {...current} />)
      expectVisible('member-team-lead@canvas-team', 176)
      expectVisible('member-builder@canvas-team', 176)
      expectVisible('member-reviewer@canvas-team', 176)
      expectVisible('task-1', 200)
      expectVisible('task-2', 200)
    })

    it('shows the lead and worker while waiting for the first task', () => {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(334)
      render(<AgentTeamsCanvas {...canvasProps([])} />)

      expectVisible('member-team-lead@canvas-team', 176)
      expectVisible('member-builder@canvas-team', 176)
    })

    it.each([
      { width: 276, height: 360 },
      { width: 346, height: 735 },
      { width: 712, height: 481 },
      { width: 788, height: 278 },
    ])('frames the active lane and a teammate after three completed lanes in a $width × $height pane', ({ width, height }) => {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width)
      vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(height)
      const current = canvasProps(Array.from({ length: 16 }, (_, index) => task(
        String(index + 1),
        index < 9 ? 'completed' : index < 12 ? 'in_progress' : 'pending',
        index < 3 ? [] : [String(index - 2)],
        'builder',
      )))
      current.snapshot.team.members.push(
        ...snapshot('current').team.members.slice(2),
        { agentId: 'api@canvas-team', name: 'api', role: 'Backend', status: 'running' },
        { agentId: 'ops@canvas-team', name: 'ops', role: 'Operations', status: 'running' },
      )
      const { rerender } = render(<AgentTeamsCanvas {...current} />)
      const viewport = getViewport()
      expectVisible('task-10', 200)
      const top = parseFloat(screen.getByTestId('agent-teams-canvas-task-10').style.top) - viewport.scrollTop
      expect(top).toBeGreaterThanOrEqual(0)
      expect(top + 92).toBeLessThanOrEqual(height)
      expect(screen.getAllByTestId(/^agent-teams-canvas-member-[^@]+@/).some(node => {
        const left = parseFloat(node.style.left) - viewport.scrollLeft
        return left >= 0 && left + 176 <= width
      })).toBe(true)
      if (height >= 534) expectVisible('member-team-lead@canvas-team', 176)
      viewport.scrollTop = 0
      viewport.scrollLeft = 0
      fireEvent.scroll(viewport)
      rerender(<AgentTeamsCanvas {...current} snapshot={{ ...current.snapshot, version: 'refresh' }} />)
      expectVisible('task-1', 200)
      expect(viewport.scrollTop).toBe(0)
    })

    it.each([334, 730, 1044])('shows the first task arriving after the roster in a %ipx pane', width => {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width)
      const { rerender } = render(<AgentTeamsCanvas {...canvasProps([])} />)
      rerender(<AgentTeamsCanvas {...canvasProps()} />)

      expectVisible('task-1', 200)
      expectVisible('member-team-lead@canvas-team', 176)
      expectVisible('member-builder@canvas-team', 176)
      if (width === 1044) expect(getViewport().scrollLeft).toBe(0)
    })

    it.each([0, 198])('keeps a manual pan to %ipx across the first task and replay', offset => {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(334)
      const before = canvasProps([])
      const current = canvasProps()
      const snapshots = [before.snapshot, current.snapshot]
      const { rerender } = render(<AgentTeamsCanvas {...before} />)
      getViewport().scrollLeft = offset

      rerender(<AgentTeamsCanvas {...current} snapshots={snapshots} selectedIndex={1} previousSnapshot={before.snapshot} />)
      expect(getViewport().scrollLeft).toBe(offset)
      rerender(<AgentTeamsCanvas {...before} snapshots={snapshots} />)
      expect(getViewport().scrollLeft).toBe(offset)
    })

    it('leaves a fully visible task in place and skips repositioning when the pane later narrows', () => {
      const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1044)
      const { rerender } = render(<AgentTeamsCanvas {...canvasProps()} />)
      expect(getViewport().scrollLeft).toBe(0)

      width.mockReturnValue(334)
      rerender(<AgentTeamsCanvas {...canvasProps()} />)
      expect(getViewport().scrollLeft).toBe(0)
    })

    it.each([392, 624, 966])('keeps a team visible when communication leaves a %ipx pane', splitWidth => {
      const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(splitWidth + 344)
      const current = canvasProps([
        task('1', 'completed', [], 'builder'),
        task('2', 'in_progress', ['1'], 'reviewer'),
      ])
      current.snapshot.team.members = snapshot('current').team.members.slice(0, 3)
      const { rerender } = render(<AgentTeamsCanvas {...current} />)
      const initial = getViewport().scrollLeft
      width.mockReturnValue(splitWidth)
      rerender(<AgentTeamsCanvas {...current} splitView />)
      const taskLabel = screen.getByTestId('agent-teams-task-layer').getAttribute('aria-label')!
      expect(screen.getByText(taskLabel).closest('[hidden]')).not.toBeNull()
      expectVisible('member-team-lead@canvas-team', 176)
      expectVisible('member-builder@canvas-team', 176)
      expectVisible('task-1', 200)
      if (splitWidth >= 452) {
        expectVisible('task-2', 200)
        expectVisible('member-reviewer@canvas-team', 176)
      }
      width.mockReturnValue(splitWidth + 344)
      rerender(<AgentTeamsCanvas {...current} />)
      expect(getViewport().scrollLeft).toBe(initial)
    })

    it('preserves manual panning when opening and closing communication', () => {
      const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(736)
      const current = canvasProps()
      const { rerender } = render(<AgentTeamsCanvas {...current} />)
      getViewport().scrollLeft = 424
      width.mockReturnValue(392)
      rerender(<AgentTeamsCanvas {...current} splitView />)
      expect(getViewport().scrollLeft).toBe(424)
      getViewport().scrollLeft = 317
      width.mockReturnValue(736)
      rerender(<AgentTeamsCanvas {...current} />)
      expect(getViewport().scrollLeft).toBe(317)
    })

    it('restores a manual pan that the browser clamped when communication closed', () => {
      const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(624)
      const current = canvasProps()
      const { rerender } = render(<AgentTeamsCanvas {...current} splitView />)
      const viewport = getViewport()
      const canvasWidth = parseFloat(screen.getByTestId('agent-teams-canvas').style.width)
      viewport.scrollLeft = 457
      fireEvent.scroll(viewport)

      width.mockReturnValue(968)
      viewport.scrollLeft = canvasWidth - 968
      rerender(<AgentTeamsCanvas {...current} />)
      fireEvent.scroll(viewport)
      expect(viewport.scrollLeft).toBe(canvasWidth - 968)

      width.mockReturnValue(624)
      rerender(<AgentTeamsCanvas {...current} splitView />)
      expect(viewport.scrollLeft).toBe(457)
    })

    it('keeps a split view framed on resize until the reader pans', () => {
      const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(960)
      let resize: () => void = () => {}
      vi.stubGlobal('ResizeObserver', class {
        constructor(listener: () => void) { resize = listener }
        observe() {}
        disconnect() {}
      })
      render(<AgentTeamsCanvas {...canvasProps()} splitView />)
      width.mockReturnValue(392)
      resize()
      expectVisible('task-1', 200)
      getViewport().scrollLeft = 321
      width.mockReturnValue(544)
      resize()
      expect(getViewport().scrollLeft).toBe(321)
    })

    it('keeps the first row visible as the playback header grows until the reader scrolls', () => {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(788)
      const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(325)
      let resize = () => {}
      vi.stubGlobal('ResizeObserver', class {
        constructor(listener: () => void) { resize = listener }
        observe() {}
        disconnect() {}
      })
      render(<AgentTeamsCanvas {...canvasProps()} />)
      const viewport = getViewport()
      const first = screen.getByTestId('agent-teams-canvas-task-1')
      const bottom = () => parseFloat(first.style.top) + 92 - viewport.scrollTop
      const initial = viewport.scrollTop
      expect(bottom()).toBeLessThanOrEqual(325)
      fireEvent.scroll(viewport)
      height.mockReturnValue(273)
      resize()
      expect(bottom()).toBeLessThanOrEqual(273)
      height.mockReturnValue(325)
      resize()
      expect(viewport.scrollTop).toBe(initial)
      viewport.scrollTop = 0
      fireEvent.scroll(viewport)
      height.mockReturnValue(273)
      resize()
      expect(viewport.scrollTop).toBe(0)
    })

    function mockHiddenPane() {
      const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(0)
      const observers = new Set<() => void>()
      vi.stubGlobal('ResizeObserver', class {
        constructor(private notify: () => void) {}
        observe() { observers.add(this.notify) }
        disconnect() { observers.delete(this.notify) }
      })
      return () => {
        expect(observers.size).toBe(1)
        width.mockReturnValue(334)
        observers.forEach(notify => notify())
        expect(observers.size).toBe(0)
      }
    }

    it.each([0, 123])('waits for a measurable pane and respects its existing offset of %ipx', offset => {
      const reveal = mockHiddenPane()
      render(<AgentTeamsCanvas {...canvasProps()} />)
      expect(getViewport().scrollLeft).toBe(0)

      getViewport().scrollLeft = offset
      reveal()
      if (offset) expect(getViewport().scrollLeft).toBe(offset)
      else expectVisible('task-1', 200)
    })

    it('uses the latest frame when the first task arrives while hidden', () => {
      const reveal = mockHiddenPane()
      const { rerender } = render(<AgentTeamsCanvas {...canvasProps([])} />)
      rerender(<AgentTeamsCanvas {...canvasProps()} />)
      expect(getViewport().scrollLeft).toBe(0)

      reveal()
      expectVisible('member-builder@canvas-team', 176)
      expectVisible('task-1', 200)
    })

    it('preserves panning, including a return to the left edge, across refreshes and pane changes', () => {
      const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(334)
      const base = canvasProps()
      const { rerender } = render(<AgentTeamsCanvas {...base} />)
      getViewport().scrollLeft = 198
      const next = { ...base.snapshot, version: 'next', tasks: [task('1', 'completed', [], 'builder')] }
      rerender(<AgentTeamsCanvas {...base} snapshots={[base.snapshot, next]} selectedIndex={1} snapshot={next} />)
      expect(getViewport().scrollLeft).toBe(198)

      getViewport().scrollLeft = 0
      width.mockReturnValue(544)
      rerender(<AgentTeamsCanvas {...base} focusedTaskId="1" />)
      expect(getViewport().scrollLeft).toBe(0)
    })

    it.each([
      { count: 16, rows: 3, width: 334, staged: false },
      { count: 16, rows: 3, width: 334, staged: true },
      { count: 100, rows: 1, width: 334, staged: false },
      { count: 100, rows: 1, width: 1310, staged: false },
    ])('keeps the first dependency lane visible for $count tasks at $width px (staged: $staged)', ({ count, rows, width, staged }) => {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width)
      const tasks = Array.from({ length: count }, (_, index) => task(
        String(index + 1),
        index === 0 ? 'in_progress' : 'pending',
        index < rows ? [] : [String(index + 1 - rows)],
        'builder',
      ))
      const { rerender } = render(<AgentTeamsCanvas {...canvasProps(staged ? [] : tasks)} />)
      if (staged) rerender(<AgentTeamsCanvas {...canvasProps(tasks)} />)
      expect(getViewport().scrollLeft).toBe(0)
      expectVisible('task-1', 200)
    })
  })

  it.each([undefined, ' Builder@canvas-team '])('connects an active task with recovered or normalized owner %s', (owner) => {
    const current = snapshot('current')
    current.tasks[1]!.owner = owner
    render(<AgentTeamsCanvas {...props({ snapshots: [current], selectedIndex: 0, snapshot: current })} />)
    expect(screen.getByTestId('agent-teams-canvas-task-2').textContent).toContain('builder')
    expect(screen.getByTestId('agent-teams-canvas-tether-builder@canvas-team')).toBeTruthy()
  })

  it('does not describe an ownerless running task as waiting to be claimed', () => {
    const current = snapshot('current')
    current.tasks.push(task('5', 'in_progress'))
    render(<AgentTeamsCanvas {...props({ snapshots: [current], selectedIndex: 0, snapshot: current })} />)
    const card = screen.getByTestId('agent-teams-canvas-task-5')
    expect(card.getAttribute('data-state')).toBe('running')
    expect(card.textContent).toContain('Owner not recorded')
    expect(card.textContent).not.toContain('Waiting for a teammate')
  })

  it('removes the current task and tether when its owner is explicitly cleared, then restores a new assignment', () => {
    const assigned = snapshot('current')
    const cleared = structuredClone(assigned)
    cleared.tasks[1]!.owner = ''
    const { rerender } = render(<AgentTeamsCanvas {...props({ snapshots: [assigned], selectedIndex: 0, snapshot: assigned })} />)
    expect(screen.getByTestId('agent-teams-canvas-tether-builder@canvas-team')).toBeTruthy()

    rerender(<AgentTeamsCanvas {...props({ snapshots: [assigned, cleared], selectedIndex: 1, snapshot: cleared })} />)
    expect(screen.queryByTestId('agent-teams-canvas-tether-builder@canvas-team')).toBeNull()
    expect(screen.getByTestId('agent-teams-canvas-member-builder@canvas-team').textContent).not.toContain('Executing #2')
    expect(screen.getByTestId('agent-teams-canvas-task-2').textContent).toContain('Owner not recorded')

    const reassigned = structuredClone(cleared)
    reassigned.tasks[1]!.owner = 'builder'
    rerender(<AgentTeamsCanvas {...props({ snapshots: [assigned, cleared, reassigned], selectedIndex: 2, snapshot: reassigned })} />)
    expect(screen.getByTestId('agent-teams-canvas-tether-builder@canvas-team').getAttribute('data-task-id')).toBe('2')
    expect(screen.getByTestId('agent-teams-canvas-member-builder@canvas-team').textContent).toContain('Executing #2')
  })

  it('renders the fixed formation over horizontal dependency lanes with one node per member', () => {
    const { container } = render(<AgentTeamsCanvas {...props()} />)

    expect(screen.getByTestId('agent-teams-formation-layer')).toBeTruthy()
    expect(screen.getByTestId('agent-teams-task-layer')).toBeTruthy()
    expect(screen.getByText('1 · Formation — lead centered, teammates below')).toBeTruthy()
    expect(screen.getByText('2 · Shared task list — dependency layers, left → right')).toBeTruthy()

    const lead = screen.getByTestId('agent-teams-canvas-member-team-lead@canvas-team')
    const builder = screen.getByTestId('agent-teams-canvas-member-builder@canvas-team')
    expect(lead.style.top).toBe('20px')
    expect(builder.style.top).toBe('222px')
    expect(lead.textContent).toContain('Coordinating · awaiting reports')
    expect(builder.textContent).toContain('Executing #2')
    expect(container.querySelectorAll('[data-testid="agent-teams-canvas-member-builder@canvas-team"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-testid^="agent-teams-canvas-member-"]')).toHaveLength(4)

    expect(container.querySelectorAll('[data-testid^="agent-teams-canvas-lane-"]')).toHaveLength(3)
    expect(screen.getByTestId('agent-teams-canvas-task-1').style.top).toBe('442px')
    expect(screen.getByTestId('agent-teams-canvas-task-1').className).toContain('h-[92px]')
    expect(screen.getByTestId('agent-teams-canvas-task-1').className).toContain('w-[200px]')
    expect(screen.getByTestId('agent-teams-legend').style.top).toBe('684px')
  })

  describe('dependency layers and unlocks', () => {
    function frame(tasks: TeamWorkbenchTask[]): TeamWorkbenchSnapshot {
      return { ...snapshot('current'), tasks, messages: [] }
    }

    const card = (id: string) => screen.getByTestId(`agent-teams-canvas-task-${id}`)
    const edge = (from: string, to: string) => screen.getByTestId(`agent-teams-canvas-edge-${from}-${to}`)

    it('labels a single layer by depth and completion count for both completed and mixed tasks', () => {
      const done = task('1', 'completed', [], 'builder')
      const { rerender } = render(canvasAt([frame([done])]))
      expect(screen.getByText('Layer 1').parentElement?.textContent).toContain('1/1')

      rerender(canvasAt([frame([done, task('2', 'in_progress', [], 'builder'), task('3', 'pending')])]))
      expect(screen.getByText('Layer 1').parentElement?.textContent).toContain('1/3')
      expect(card('3').textContent).toContain('Waiting for a teammate')
    })

    it('numbers all six layers even when the last task is still blocked', () => {
      const chain = Array.from({ length: 6 }, (_, index) => index === 0
        ? task('1', 'in_progress', [], 'builder')
        : task(String(index + 1), 'pending', [String(index)]))
      render(canvasAt([frame(chain)]))

      for (let layer = 1; layer <= 6; layer++) {
        expect(screen.getByText(`Layer ${layer}`).parentElement?.textContent).toContain('0/1')
      }
      expect(card('6').getAttribute('data-state')).toBe('blocked')
      expect(card('6').style.left).toBe('1220px')
    })

    it('omits empty cycle headings and counts without changing task coordinates', () => {
      render(canvasAt([frame([task('1', 'pending', ['2']), task('2', 'pending', ['1'])])]))
      expect(card('2').style.left).toBe('540px')
      expect(card('1').style.left).toBe('776px')
      expect(screen.queryByText('0/0')).toBeNull()
      expect(screen.queryByText('Layer 1')).toBeNull()
      expect(screen.getByText('Layer 2')).toBeTruthy()
      expect(screen.getByText('Layer 3')).toBeTruthy()
    })

    it('reserves the waiting-to-claim hint for open tasks without an owner', () => {
      const current = frame([
        task('1', 'pending'), task('2', 'pending', ['1']), task('3', 'pending', [], 'builder'),
        task('4', 'pending', ['1'], 'reviewer'), task('5', 'pending', ['missing']),
      ])
      const { rerender } = render(canvasAt([current]))
      expect(card('1').textContent).toContain('Waiting for a teammate')
      expect(card('5').textContent).toContain('Waiting for a teammate')
      expect(card('2').textContent).toContain('Unassigned')
      expect(card('2').textContent).toContain('Depends on #1')
      expect(card('2').textContent).not.toContain('Waiting for a teammate')
      expect(card('3').textContent).toContain('builder')
      expect(card('3').textContent).not.toContain('Waiting for a teammate')
      expect(card('4').textContent).toContain('reviewer')
      expect(card('4').textContent).not.toContain('Unassigned')

      const inferred = snapshot('current')
      inferred.tasks = [task('2', 'pending')]
      rerender(canvasAt([inferred]))
      expect(card('2').textContent).toContain('builder (inferred)')
      expect(card('2').textContent).not.toContain('Waiting for a teammate')
    })

    it('keeps an already satisfied edge quiet on first load and when its source first appears', () => {
      const target = task('2', 'pending', ['1'])
      const current = frame([task('1', 'completed'), target])
      const { rerender } = render(canvasAt([current]))
      expect(edge('1', '2').getAttribute('data-edge-satisfied')).toBe('true')
      expect(edge('1', '2').getAttribute('data-edge-fresh')).toBe('false')
      expect(edge('1', '2').classList.contains('agent-teams-unlocked')).toBe(false)
      expect(card('2').textContent).not.toContain('Just unlocked')

      rerender(canvasAt([frame([target]), current]))
      expect(edge('1', '2').getAttribute('data-edge-fresh')).toBe('false')
    })

    it('marks only the last newly satisfied prerequisite and follows the selected replay frame', () => {
      const target = task('3', 'pending', ['1', '2'])
      const frames = [
        frame([task('1', 'pending'), task('2', 'pending'), target]),
        frame([task('1', 'completed'), task('2', 'pending'), target]),
        frame([task('1', 'completed'), task('2', 'completed'), target]),
      ]
      const { rerender } = render(canvasAt(frames, 1))
      expect(card('3').getAttribute('data-state')).toBe('blocked')
      expect(card('3').textContent).toContain('Depends on #2')
      expect(card('3').textContent).not.toContain('Just unlocked')
      expect(edge('1', '3').getAttribute('data-edge-satisfied')).toBe('true')
      expect(edge('1', '3').getAttribute('data-edge-fresh')).toBe('false')
      expect(edge('1', '3').classList.contains('agent-teams-unlocked')).toBe(false)

      rerender(canvasAt(frames, 2))
      expect(card('3').getAttribute('data-state')).toBe('open')
      expect(card('3').textContent).toContain('Just unlocked')
      expect(card('3').querySelector('[title="#1 #2"]')?.textContent).toBe('← #1 #2')
      expect(edge('1', '3').getAttribute('data-edge-fresh')).toBe('false')
      expect(edge('2', '3').getAttribute('data-edge-fresh')).toBe('true')
      expect(edge('2', '3').classList.contains('agent-teams-unlocked')).toBe(true)

      rerender(canvasAt(frames, 0))
      expect(card('3').getAttribute('data-state')).toBe('blocked')
      expect(card('3').textContent).not.toContain('Just unlocked')
      expect(edge('2', '3').getAttribute('data-edge-satisfied')).toBe('false')
      expect(edge('2', '3').getAttribute('data-edge-fresh')).toBe('false')
    })

    it('keeps a previously satisfied edge quiet when another blocker disappears', () => {
      const done = task('1', 'completed')
      const target = task('3', 'pending', ['1', '2'])
      render(canvasAt([frame([done, task('2', 'pending'), target]), frame([done, target])]))
      expect(card('3').textContent).toContain('Just unlocked')
      expect(edge('1', '3').getAttribute('data-edge-satisfied')).toBe('true')
      expect(edge('1', '3').getAttribute('data-edge-fresh')).toBe('false')
    })

    it('ignores blockers from a different run or task list that reused the same ids', () => {
      const current = frame([task('1', 'completed'), task('2', 'pending', ['1'])])
      const oldRun = frame([task('1', 'pending'), task('2', 'pending', ['1'])])
      oldRun.team.incarnationId = 'older'
      const oldList = frame(oldRun.tasks.map(item => ({ ...item, taskListId: 'other' })))
      const { rerender } = render(canvasAt([oldRun, current]))
      expect(card('2').textContent).not.toContain('Just unlocked')
      expect(edge('1', '2').getAttribute('data-edge-fresh')).toBe('false')

      rerender(canvasAt([oldList, current]))
      expect(card('2').textContent).not.toContain('Just unlocked')
      expect(edge('1', '2').getAttribute('data-edge-fresh')).toBe('false')
    })
  })

  it('draws dependency state, a maximum-one-per-active-member tether, and indeterminate real work', () => {
    const { container } = render(<AgentTeamsCanvas {...props()} />)

    expect(container.querySelectorAll('[data-testid^="agent-teams-canvas-edge-"]')).toHaveLength(3)
    const unlocked = screen.getByTestId('agent-teams-canvas-edge-1-2')
    expect(unlocked.getAttribute('data-edge-satisfied')).toBe('true')
    expect(unlocked.getAttribute('data-edge-fresh')).toBe('true')
    expect(unlocked.getAttribute('stroke')).toBe('var(--color-success)')
    expect(screen.getByTestId('agent-teams-canvas-edge-2-3').getAttribute('data-edge-satisfied')).toBe('false')

    expect(screen.getByTestId('agent-teams-canvas-tether-builder@canvas-team').getAttribute('data-task-id')).toBe('2')
    expect(screen.queryByTestId('agent-teams-canvas-tether-reviewer@canvas-team')).toBeNull()
    expect(
      screen.getByTestId('agent-teams-canvas-task-2').querySelector('[data-progress="indeterminate"]')?.className,
    ).toContain('agent-teams-task-running-fill')

    fireEvent.mouseEnter(screen.getByTestId('agent-teams-canvas-task-3'))
    expect(container.querySelectorAll('[data-edge-active="true"]').length).toBeGreaterThan(0)
    fireEvent.mouseLeave(screen.getByTestId('agent-teams-canvas-task-3'))
    expect(container.querySelectorAll('[data-edge-active="true"]')).toHaveLength(0)
  })

  it('uses the transient unlocked label only while the task is actually open', () => {
    const previousSnapshot = snapshot('previous')
    const openSnapshot = snapshot('current')
    openSnapshot.tasks = openSnapshot.tasks.map(entry => (
      entry.id === '2' ? { ...entry, status: 'pending' as const } : entry
    ))
    const { rerender } = render(<AgentTeamsCanvas {...props({
      snapshots: [previousSnapshot, openSnapshot],
      snapshot: openSnapshot,
      previousSnapshot,
      activeMessageId: null,
    })} />)

    const unlockedTask = screen.getByTestId('agent-teams-canvas-task-2')
    expect(unlockedTask.textContent).toContain('Just unlocked')
    expect(unlockedTask.classList.contains('agent-teams-unlocked')).toBe(false)
    const unlockedPill = Array.from(unlockedTask.querySelectorAll('span'))
      .find(element => element.textContent === 'Just unlocked') as HTMLElement
    expect(unlockedPill.classList.contains('agent-teams-unlocked')).toBe(true)
    expect(unlockedPill.style.color).toBe('var(--color-on-success-container)')

    const completedTask = screen.getByTestId('agent-teams-canvas-task-1')
    const completedPill = Array.from(completedTask.querySelectorAll('span'))
      .find(element => element.textContent === 'Completed') as HTMLElement
    expect(completedPill.style.color).toBe('var(--color-on-success-container)')

    const runningSnapshot = snapshot('current')
    rerender(<AgentTeamsCanvas {...props({
      snapshots: [previousSnapshot, runningSnapshot],
      snapshot: runningSnapshot,
      previousSnapshot,
      activeMessageId: null,
    })} />)

    expect(screen.getByTestId('agent-teams-canvas-task-2').textContent).toContain('In progress')
    expect(screen.getByTestId('agent-teams-canvas-task-2').textContent).not.toContain('Just unlocked')
  })

  it('uses accessible controls and calls the task and member selection contracts', () => {
    const onSelectMember = vi.fn()
    const onSelectTask = vi.fn()
    render(<AgentTeamsCanvas {...props({ onSelectMember, onSelectTask, selectedMemberId: 'builder' })} />)

    const builder = screen.getByRole('button', { name: /^builder Executing #2.*#1.*#2/ })
    expect(builder.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(builder)
    expect(onSelectMember).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'builder@canvas-team' }),
      false,
    )

    fireEvent.click(screen.getByRole('button', { name: /^team-lead Lead Coordinating/ }))
    expect(onSelectMember).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'team-lead@canvas-team' }),
      true,
    )

    const runningTask = screen.getByRole('button', { name: '#2 In progress Task 2 builder ← #1' })
    fireEvent.focus(runningTask)
    fireEvent.click(runningTask)
    expect(onSelectTask).toHaveBeenCalledWith(expect.objectContaining({ id: '2' }))
  })

  it('routes the active capsule through peer, lead, and self-claim channels', () => {
    const base = props()
    const { rerender } = render(<AgentTeamsCanvas {...base} />)

    expect(screen.getByTestId('agent-teams-active-flight').getAttribute('data-flight-channel')).toBe('peer')
    expect(screen.getByTestId('agent-teams-active-flight').textContent).toContain('DIRECT')
    expect(screen.getByTestId('agent-teams-active-flight').className).toContain('agent-teams-flight')
    expect(screen.getByTestId('agent-teams-canvas-member-builder@canvas-team').querySelector('.agent-teams-member-ring')).toBeTruthy()
    expect(screen.getByTestId('agent-teams-canvas-member-reviewer@canvas-team').querySelector('.agent-teams-member-ring')).toBeTruthy()

    rerender(<AgentTeamsCanvas {...base} activeMessageId="lead-message" />)
    expect(screen.getByTestId('agent-teams-active-flight').getAttribute('data-flight-channel')).toBe('lead')
    expect(screen.getByTestId('agent-teams-active-flight').textContent).toContain('Assignments')

    rerender(<AgentTeamsCanvas {...base} activeMessageId="claim-message" />)
    expect(screen.getByTestId('agent-teams-active-flight').getAttribute('data-flight-channel')).toBe('claim')
    expect(screen.getByTestId('agent-teams-active-flight-path').getAttribute('data-flight-channel')).toBe('claim')
  })

  it('routes a broadcast to every recipient on the matching lead or peer channel', () => {
    const current = snapshot('current')
    current.messages = [
      ...current.messages,
      {
        id: 'lead-broadcast',
        from: 'team-lead',
        to: '*',
        recipients: ['builder', 'reviewer', 'qa'],
        kind: 'broadcast',
        text: 'Check in now.',
        timestamp: '2026-08-12T02:29:55.000Z',
      },
      {
        id: 'worker-broadcast',
        from: 'builder',
        to: '*',
        recipients: ['team-lead', 'reviewer', 'qa'],
        kind: 'broadcast',
        text: 'The implementation is ready.',
        timestamp: '2026-08-12T02:29:56.000Z',
      },
    ]
    const base = props({
      snapshots: [current],
      selectedIndex: 0,
      snapshot: current,
      previousSnapshot: undefined,
    })
    const { rerender } = render(<AgentTeamsCanvas {...base} activeMessageId="lead-broadcast" />)

    expect(screen.getAllByTestId('agent-teams-active-flight')).toHaveLength(3)
    expect(screen.getAllByTestId('agent-teams-active-flight').map(element => (
      element.getAttribute('data-flight-channel')
    ))).toEqual(['lead', 'lead', 'lead'])
    expect(screen.getAllByTestId('agent-teams-active-flight').every(element => (
      element.textContent?.includes('Assignments')
    ))).toBe(true)

    rerender(<AgentTeamsCanvas {...base} activeMessageId="worker-broadcast" />)
    expect(screen.getAllByTestId('agent-teams-active-flight')).toHaveLength(3)
    expect(screen.getAllByTestId('agent-teams-active-flight').map(element => (
      element.getAttribute('data-flight-channel')
    )).sort()).toEqual(['lead', 'peer', 'peer'])
    expect(screen.getAllByTestId('agent-teams-active-flight').every(element => (
      element.textContent?.includes('Reports')
    ))).toBe(true)
  })

  it('moves the member label and tether together as a second assigned task starts and is replayed', () => {
    const previous = snapshot('previous')
    const current = snapshot('current')
    current.tasks = [task('2', 'in_progress'), task('1', 'in_progress', [], 'builder')]
    const snapshots = [previous, current]
    const { rerender } = render(<AgentTeamsCanvas {...props({ snapshots, snapshot: current })} />)
    const member = screen.getByTestId('agent-teams-canvas-member-builder@canvas-team')
    const tether = screen.getByTestId('agent-teams-canvas-tether-builder@canvas-team')
    expect(member.textContent).toContain('Executing #2')
    expect(tether.getAttribute('data-task-id')).toBe('2')

    rerender(<AgentTeamsCanvas {...props({ snapshots, snapshot: previous, selectedIndex: 0, previousSnapshot: undefined })} />)
    expect(member.textContent).toContain('Executing #1')
    expect(tether.getAttribute('data-task-id')).toBe('1')
  })

  it('highlights only upstream and downstream paths through cycles while keeping siblings readable', () => {
    const current = snapshot('current')
    current.tasks = [
      task('2', 'in_progress', [], 'builder'),
      task('3', 'pending', ['99', '2', '5'], 'reviewer'),
      task('4', 'pending', ['2']),
      task('5', 'pending', ['3']),
    ]
    render(<AgentTeamsCanvas {...props({ snapshots: [current], snapshot: current, selectedIndex: 0 })} />)
    const card = (id: string) => screen.getByTestId(`agent-teams-canvas-task-${id}`)
    const restingBorder = card('5').style.borderColor
    fireEvent.focus(card('3'))
    expect(card('2').getAttribute('data-chain-active')).toBe('true')
    expect(card('5').getAttribute('data-chain-active')).toBe('true')
    expect(card('5').style.borderColor).not.toBe(restingBorder)
    expect(card('4').getAttribute('data-chain-active')).toBe('false')
    expect(card('4').style.borderColor).toBe(restingBorder)
    expect(Number(card('4').style.opacity || 1)).toBe(1)
    expect(screen.getByTestId('agent-teams-canvas-edge-2-3').getAttribute('data-edge-active')).toBe('true')
    expect(screen.getByTestId('agent-teams-canvas-edge-2-4').getAttribute('data-edge-active')).toBe('false')
    fireEvent.blur(card('3'))
    expect(card('5').style.borderColor).toBe(restingBorder)
    expect(Number(card('4').style.opacity || 1)).toBe(1)
  })

  it('shows the first real blocker of the earliest blocked task in the member and task cards', () => {
    const current = snapshot('current')
    current.tasks = [
      task('10', 'pending', ['5'], 'reviewer'),
      task('1', 'completed'),
      task('2', 'in_progress', [], 'builder'),
      task('3', 'pending', ['99', '1', '2'], 'reviewer'),
      task('5', 'pending'),
    ]
    render(<AgentTeamsCanvas {...props({ snapshots: [current], snapshot: current, selectedIndex: 0 })} />)
    expect(screen.getByTestId('agent-teams-canvas-member-reviewer@canvas-team').textContent).toContain('Idle · waiting for #2')
    const card = screen.getByTestId('agent-teams-canvas-task-3')
    expect(card.textContent).toContain('Depends on #2')
    expect(card.textContent).not.toContain('#99')
  })

  it('keeps external task focus until an internal card hover temporarily takes over', () => {
    const current = snapshot('current')
    current.tasks = [...current.tasks, task('5', 'pending', [], 'qa')]
    const base = props({
      snapshots: [current],
      selectedIndex: 0,
      snapshot: current,
      previousSnapshot: undefined,
      activeMessageId: null,
      focusedTaskId: '3',
    })
    render(<AgentTeamsCanvas {...base} />)

    const externalFocus = screen.getByTestId('agent-teams-canvas-task-3')
    const independentTask = screen.getByTestId('agent-teams-canvas-task-5')
    expect(externalFocus.getAttribute('data-chain-active')).toBe('true')
    expect(independentTask.getAttribute('data-chain-active')).toBe('false')
    expect(Number(independentTask.style.opacity || 1)).toBe(1)

    fireEvent.mouseEnter(independentTask)
    expect(independentTask.getAttribute('data-chain-active')).toBe('true')
    expect(externalFocus.getAttribute('data-chain-active')).toBe('false')
    expect(Number(externalFocus.style.opacity || 1)).toBe(1)

    fireEvent.focus(independentTask)
    fireEvent.mouseLeave(independentTask)
    expect(independentTask.getAttribute('data-chain-active')).toBe('true')
    expect(externalFocus.getAttribute('data-chain-active')).toBe('false')
    expect(Number(externalFocus.style.opacity || 1)).toBe(1)

    fireEvent.blur(independentTask)
    expect(externalFocus.getAttribute('data-chain-active')).toBe('true')
    expect(independentTask.getAttribute('data-chain-active')).toBe('false')
    expect(Number(independentTask.style.opacity || 1)).toBe(1)
  })

  it('draws every active member tether even when more than five workers are running', () => {
    const current = snapshot('current')
    const workers = Array.from({ length: 6 }, (_, index) => ({
      agentId: `worker-${index + 1}@canvas-team`,
      name: `worker-${index + 1}`,
      role: 'Reviewer',
      status: 'running' as const,
      activity: 'active' as const,
    }))
    current.team.members = [current.team.members[0]!, ...workers]
    current.tasks = workers.map((member, index) => task(
      String(index + 1),
      'in_progress',
      [],
      member.name,
    ))
    current.messages = []

    const { container } = render(<AgentTeamsCanvas {...props({
      snapshots: [current],
      selectedIndex: 0,
      snapshot: current,
      previousSnapshot: undefined,
      activeMessageId: null,
    })} />)

    expect(container.querySelectorAll('[data-testid^="agent-teams-canvas-member-worker-"]')).toHaveLength(6)
    expect(container.querySelectorAll('[data-testid^="agent-teams-canvas-tether-worker-"]')).toHaveLength(6)
  })

  it('hides indeterminate fill under reduced motion instead of implying a fixed percentage', () => {
    const css = readFileSync(join(__dirname, '../../theme/globals.css'), 'utf8')
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.agent-teams-task-running-fill\s*\{[^}]*opacity:\s*0;/,
    )
  })

  it('loops every flowing line by whole dash periods so the dashes never snap back', () => {
    const css = readFileSync(join(__dirname, '../../theme/globals.css'), 'utf8')
    const offset = Number(css.match(/@keyframes agent-teams-flow\s*\{\s*to\s*\{\s*stroke-dashoffset:\s*(-?[\d.]+);/)?.[1])
    expect(offset).not.toBe(0)

    const { container } = render(<AgentTeamsCanvas {...props()} />)
    const flowing = [...container.querySelectorAll('.agent-teams-flow')]
    expect(flowing.some(path => path.getAttribute('data-testid')?.startsWith('agent-teams-canvas-tether-'))).toBe(true)
    expect(flowing.some(path => path.getAttribute('data-testid') === 'agent-teams-active-flight-path')).toBe(true)
    expect(flowing.some(path => path.closest('[data-testid="agent-teams-legend"]'))).toBe(true)

    for (const path of flowing) {
      const period = path.getAttribute('stroke-dasharray')!.split(/[\s,]+/).map(Number).reduce((sum, dash) => sum + dash, 0)
      expect({ dasharray: path.getAttribute('stroke-dasharray'), remainder: Math.abs(offset) % period }).toEqual({
        dasharray: path.getAttribute('stroke-dasharray'),
        remainder: 0,
      })
    }
  })

  it('chips each member card with its model family and keeps the full id on hover', () => {
    const current = snapshot('current')
    const withModels: TeamWorkbenchSnapshot = {
      ...current,
      team: {
        ...current.team,
        members: current.team.members.map(member => (
          member.agentId === 'team-lead@canvas-team'
            ? { ...member, model: 'claude-opus-4-8' }
            : member.agentId === 'builder@canvas-team'
              ? { ...member, model: 'claude-sonnet-5' }
              : member
        )),
      },
    }

    render(<AgentTeamsCanvas {...props({
      snapshots: [withModels],
      selectedIndex: 0,
      snapshot: withModels,
      previousSnapshot: undefined,
      activeMessageId: null,
    })} />)

    // A member with its own model shows the short family, full id on hover.
    const builder = screen.getByTestId('agent-teams-canvas-member-model-builder@canvas-team')
    expect(builder.textContent).toBe('sonnet')
    expect(builder.getAttribute('title')).toBe('claude-sonnet-5')
    expect(builder.getAttribute('data-model-inherited')).toBe('false')

    // The lead shows its own model, and a member with none inherits it.
    const lead = screen.getByTestId('agent-teams-canvas-member-model-team-lead@canvas-team')
    expect(lead.textContent).toBe('opus')
    const reviewer = screen.getByTestId('agent-teams-canvas-member-model-reviewer@canvas-team')
    expect(reviewer.textContent).toBe('opus')
    expect(reviewer.getAttribute('data-model-inherited')).toBe('true')
  })

  it('renders no model chip at all when neither the member nor the lead has one', () => {
    render(<AgentTeamsCanvas {...props()} />)

    const builder = screen.queryByTestId('agent-teams-canvas-member-model-builder@canvas-team')
    expect(builder).toBeNull()
    const lead = screen.queryByTestId('agent-teams-canvas-member-model-team-lead@canvas-team')
    expect(lead).toBeNull()
  })

  it('chips what each member has done, is doing and does next, with the subject on hover', () => {
    render(<AgentTeamsCanvas {...props()} />)
    const chips = (agentId: string) => Array.from(
      screen.getByTestId(`agent-teams-canvas-member-${agentId}`).querySelectorAll('[data-member-task]'),
    ).map(chip => ({
      id: chip.getAttribute('data-member-task'),
      status: chip.getAttribute('data-task-status'),
      next: chip.getAttribute('data-task-next') === 'true',
      title: chip.getAttribute('title'),
    }))

    expect(chips('builder@canvas-team')).toEqual([
      { id: '1', status: 'completed', next: false, title: 'Task 1' },
      { id: '2', status: 'in_progress', next: false, title: 'Task 2' },
    ])
    // Nothing started yet, but the member's next task is already known.
    expect(chips('reviewer@canvas-team')).toEqual([
      { id: '3', status: 'pending', next: true, title: 'Task 3' },
    ])
    // The connector line runs behind the chip row; a see-through chip lets
    // it strike through the label.
    const next = screen.getByTestId('agent-teams-canvas-member-reviewer@canvas-team').querySelector<HTMLElement>('[data-task-next]')!
    expect(next.style.backgroundColor).not.toBe('transparent')
    expect(next.style.backgroundColor).not.toBe('')
  })

  it('keeps the selected member focused and distinguishes a failed exit from a normal exit', () => {
    const previous = snapshot('previous')
    const current = snapshot('current')
    current.team.members[1] = {
      ...current.team.members[1]!, status: 'error', activity: 'exited', lastError: 'Worker failed',
    }
    const base = props({ snapshots: [previous, current], snapshot: current, previousSnapshot: previous, selectedMemberId: 'builder' })
    const { rerender } = render(
      <AgentTeamsCanvas {...base} snapshot={previous} previousSnapshot={undefined} selectedIndex={0} />,
    )
    const builder = screen.getByTestId('agent-teams-canvas-member-builder@canvas-team')
    act(() => builder.focus())
    rerender(<AgentTeamsCanvas {...base} />)

    expect(document.activeElement).toBe(builder)
    expect(builder.dataset.memberId).toBe('builder@canvas-team')
    expect(builder.getAttribute('data-member-state')).toBe('exited')
    expect(builder.getAttribute('aria-pressed')).toBe('true')
    expect(builder.textContent).toContain('Error · Exited')
    expect(screen.getByText('Error · Exited').title).toBe('Worker failed')
    expect(screen.getByTestId('agent-teams-canvas-member-qa@canvas-team').textContent).not.toContain('Error')
    expect(screen.queryByTestId('agent-teams-canvas-tether-builder@canvas-team')).toBeNull()
  })

  describe('restarting task owner', () => {
    function restartingFrame() {
      const frame = snapshot('current')
      frame.team.members[1]!.activity = 'restarting'
      return frame
    }

    const card = () => screen.getByTestId('agent-teams-canvas-task-2')

    it('pauses the running animation and tether until work resumes, keeping the same focused card', () => {
      const restarting = restartingFrame()
      restarting.tasks[1]!.owner = ' Builder@canvas-team '
      const frames = [restarting, snapshot('current')]
      const { rerender } = render(canvasAt(frames, 0))
      const target = card()
      expect(screen.getByTestId('agent-teams-canvas-member-builder@canvas-team').getAttribute('data-member-state')).toBe('restarting')
      expect(target.getAttribute('data-state')).toBe('running')
      expect(target.getAttribute('data-stalled')).toBeNull()
      expect(target.textContent).toContain('Restarting')
      expect(target.textContent).not.toContain('In progress')
      expect(target.querySelector('[data-progress]')).toBeNull()
      expect(screen.queryByTestId('agent-teams-canvas-tether-builder@canvas-team')).toBeNull()
      expect(screen.getByTestId('agent-teams-canvas-task-1').getAttribute('data-state')).toBe('completed')
      expect(screen.getByTestId('agent-teams-canvas-task-3').getAttribute('data-state')).toBe('blocked')

      act(() => target.focus())
      rerender(canvasAt(frames, 1))
      expect(document.activeElement).toBe(target)
      expect(target.textContent).toContain('In progress')
      expect(target.querySelector('[data-progress="indeterminate"]')).toBeTruthy()
      expect(screen.getByTestId('agent-teams-canvas-tether-builder@canvas-team').getAttribute('data-task-id')).toBe('2')
    })

    it.each([
      { metadata: { progressPercent: 0 }, percent: 0 },
      { metadata: { completedSteps: 3, totalSteps: 5 }, percent: 60 },
    ])('keeps recorded $percent% progress while restarting after a failure', ({ metadata, percent }) => {
      const frame = restartingFrame()
      frame.team.members[1] = {
        ...frame.team.members[1]!, status: 'error', lastError: 'Worker failed',
        autoRetry: { attempt: 2, max: 3, nextAt: Date.parse('2026-08-12T02:30:45.000Z') },
      }
      frame.tasks[1]!.metadata = metadata
      render(canvasAt([frame]))

      expect(card().getAttribute('data-stalled')).toBeNull()
      expect(card().querySelector<HTMLElement>('[data-progress]')?.style.width).toBe(`${percent}%`)
      expect(card().textContent).toContain('Restarting')
      expect(card().textContent).not.toMatch(/Auto-retry|Error/)
    })

    it('shows inferred ownership until an assignment is cleared or replaced', () => {
      const inferred = restartingFrame()
      delete inferred.tasks[1]!.owner
      const { rerender } = render(canvasAt([inferred]))
      expect(card().textContent).toContain('builder (inferred)')
      expect(card().textContent).toContain('Restarting')
      expect(card().querySelector('[data-progress="indeterminate"]')).toBeNull()

      for (const owner of [' ', 'reviewer', 'team-lead', 'absent']) {
        const updated = restartingFrame()
        updated.tasks[1]!.owner = owner
        rerender(canvasAt([updated]))
        expect(card().textContent).not.toMatch(/Restarting|inferred/)
        expect(card().getAttribute('data-stalled')).toBeNull()
      }
    })

    it.each(['Archived', 'Exited'])('replaces an unfinished restart with %s and hides the running animation', label => {
      const ended = restartingFrame()
      if (label === 'Archived') {
        ended.deletedAt = ended.generatedAt
      } else {
        ended.team.members[1] = {
          ...ended.team.members[1]!, status: 'error', activity: 'exited', lastError: 'Worker failed',
        }
      }
      const frames = [restartingFrame(), ended]
      const { rerender } = render(canvasAt(frames, 0))
      rerender(canvasAt(frames, 1))
      expect(card().getAttribute('data-state')).toBe('running')
      expect(card().getAttribute('data-stalled')).toBeNull()
      expect(card().textContent).toContain(label)
      expect(card().textContent).not.toContain('Restarting')
      expect(card().querySelector('[data-progress]')).toBeNull()
    })
  })

  it('labels stopped, retrying and failed members and keeps their failure on hover', () => {
    const current = snapshot('current')
    const recovering: TeamWorkbenchSnapshot = {
      ...current,
      team: {
        ...current.team,
        members: current.team.members.map(member => (
          member.agentId === 'builder@canvas-team'
            ? {
                ...member,
                status: 'idle' as const,
                activity: 'idle' as const,
                lastError: 'API Error: 529 overloaded',
                autoRetry: { attempt: 2, max: 5, nextAt: Date.parse('2026-08-12T02:30:45.000Z') },
              }
            : member.agentId === 'reviewer@canvas-team'
              ? { ...member, status: 'idle' as const, activity: 'stopped' as const }
              : member.agentId === 'qa@canvas-team'
                ? { ...member, status: 'error' as const, activity: 'idle' as const, lastError: 'Credit balance is too low' }
                : member
        )),
      },
    }

    render(<AgentTeamsCanvas {...props({
      snapshots: [recovering],
      selectedIndex: 0,
      snapshot: recovering,
      previousSnapshot: undefined,
      activeMessageId: null,
    })} />)

    const builder = screen.getByTestId('agent-teams-canvas-member-builder@canvas-team')
    expect(builder.getAttribute('data-member-state')).toBe('retrying')
    // It names the task it stopped on, not just that it stopped.
    expect(screen.getByText('Auto-retry 2/5 · at #2').getAttribute('title')).toBe('API Error: 529 overloaded')
    // The task list still says in progress; the card must not animate work
    // nobody is doing.
    const stalledTask = screen.getByTestId('agent-teams-canvas-task-2')
    expect(stalledTask.getAttribute('data-stalled')).toBe('retrying')
    expect(stalledTask.textContent).toContain('Auto-retry 2/5')
    expect(stalledTask.textContent).not.toContain('In progress')
    expect(stalledTask.querySelector('[data-progress="indeterminate"]')).toBeNull()

    const reviewer = screen.getByTestId('agent-teams-canvas-member-reviewer@canvas-team')
    expect(reviewer.getAttribute('data-member-state')).toBe('stopped')
    expect(reviewer.textContent).toContain('Stopped')
    expect(screen.getByText(/^Stopped/).parentElement?.style.color).toBe('var(--color-text-secondary)')

    const qa = screen.getByTestId('agent-teams-canvas-member-qa@canvas-team')
    expect(qa.getAttribute('data-member-state')).toBe('error')
    expect(screen.getByText('Error').getAttribute('title')).toBe('Credit balance is too low')
    expect(screen.getByText('Error').parentElement?.style.color).toBe('var(--color-text-primary)')
  })
})
