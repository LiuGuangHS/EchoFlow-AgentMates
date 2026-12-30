import { describe, expect, it } from 'vitest'
import type { TeamMember, TeamWorkbenchSnapshot, TeamWorkbenchTask } from '../../types/team'
import {
  currentTaskForMember,
  endedBeforeAnyMemberJoined,
  formatWorkbenchMessageTime,
  getMemberWorkState,
  getWorkbenchPhase,
  getWorkbenchProgress,
  getWorkbenchTaskState,
  getMemberAvatarKey,
  inferTaskOwner,
  layoutWorkbenchTasks,
  memberName,
  memberWaitingDependency,
  parseWorkbenchMessageBody,
  resolveMemberModel,
  resolveTeamMemberIdentity,
  runningTaskForMember,
  shortModelLabel,
  snapshotWithHistoricalMembers,
  stalledTaskOwnerState,
  taskOwnedByMember,
  taskOwnerDisplayState,
  WORKBENCH_TASK_WIDTH,
} from './agentTeamsModel'

function task(
  id: string,
  status: TeamWorkbenchTask['status'],
  blockedBy: string[] = [],
  owner?: string,
): TeamWorkbenchTask {
  return {
    id,
    subject: `Task ${id}`,
    description: `Description ${id}`,
    status,
    owner,
    blocks: [],
    blockedBy,
    taskListId: 'team-a',
  }
}

function snapshot(tasks: TeamWorkbenchTask[]): TeamWorkbenchSnapshot {
  return {
    version: 'v1',
    generatedAt: '2026-08-08T00:00:00.000Z',
    team: {
      name: 'team-a',
      leadAgentId: 'lead@team-a',
      leadSessionId: 'session-a',
      members: [],
    },
    tasks,
    messages: [],
  }
}

describe('Agent Teams workbench model', () => {
  it('uses the member name, role, short id and full id in that order', () => {
    const worker: TeamMember = { agentId: 'builder@team-a', role: 'Frontend', status: 'idle' }
    expect(memberName({ ...worker, name: 'Lin' })).toBe('Lin')
    expect(memberName({ ...worker, name: '' })).toBe('Frontend')
    expect(memberName({ ...worker, role: '' })).toBe('builder')
    expect(memberName({ ...worker, role: '', agentId: '@team-a' })).toBe('@team-a')
  })

  it('lays out dependency depth as horizontal lanes and keeps edge states honest', () => {
    const tasks = [
      task('1', 'completed'),
      task('2', 'in_progress'),
      task('3', 'pending', ['1', '2']),
      task('4', 'pending', ['missing']),
    ]
    const layout = layoutWorkbenchTasks(tasks, 604)
    const byId = new Map(tasks.map((entry) => [entry.id, entry]))

    expect(layout.columns).toBe(2)
    expect(layout.tasks.every((entry) => entry.x >= 0 && entry.x + WORKBENCH_TASK_WIDTH <= layout.width)).toBe(true)
    expect(layout.byId.get('3')!.x).toBeGreaterThan(layout.byId.get('1')!.x)
    expect(layout.byId.get('3')!.x).toBeGreaterThan(layout.byId.get('2')!.x)
    expect(layout.byId.get('1')!.row).toBe(0)
    expect(layout.byId.get('2')!.row).toBe(1)
    expect(layout.byId.get('4')!.row).toBe(2)
    expect(layout.byId.get('3')!.row).toBe(0)
    expect(layout.height).toBe(824)
    expect(layout.lanes).toEqual([
      { depth: 0, x: 76, y: 410, width: 216, height: 368, count: 3 },
      { depth: 1, x: 312, y: 410, width: 216, height: 368, count: 1 },
    ])
    expect(layout.legendY).toBe(790)
    expect(getWorkbenchTaskState(tasks[2]!, byId)).toBe('blocked')
    // A blocker that is no longer in the task list was deleted. `claimTask`
    // only counts blockers it can still find and that are not completed
    // (src/utils/tasks.ts), so this task is claimable rather than stranded --
    // and `layoutWorkbenchTasks` already ignores dependencies outside the list.
    expect(getWorkbenchTaskState(tasks[3]!, byId)).toBe('open')

    tasks[1] = task('2', 'completed')
    const completedParents = new Map(tasks.map((entry) => [entry.id, entry]))
    expect(getWorkbenchTaskState(tasks[2]!, completedParents)).toBe('open')
  })

  it('keeps a task blocked while a dependency it can still see is unfinished', () => {
    const tasks = [task('1', 'in_progress'), task('2', 'pending', ['1'])]
    const byId = new Map(tasks.map((entry) => [entry.id, entry]))

    expect(getWorkbenchTaskState(tasks[1]!, byId)).toBe('blocked')
  })

  it('lists only actual blockers, then shows surviving prerequisites when the task unlocks', () => {
    const tasks = [task('1', 'completed'), task('2', 'pending'), task('3', 'pending', ['99', '1', '2'])]
    expect(layoutWorkbenchTasks(tasks, 604).byId.get('3')).toMatchObject({
      state: 'blocked', dependencyIds: ['2'],
    })
    tasks[1]!.status = 'completed'
    expect(layoutWorkbenchTasks(tasks, 604).byId.get('3')).toMatchObject({
      state: 'open', dependencyIds: ['1', '2'],
    })
    expect(tasks[2]!.blockedBy).toEqual(['99', '1', '2'])
  })

  it('recovers an ownerless task attribution from its assignment envelope', () => {
    const orphan = task('7', 'completed')
    const base = snapshot([task('2', 'completed', [], 'backend-dev'), orphan])
    const withAssignment: TeamWorkbenchSnapshot = {
      ...base,
      messages: [{
        id: 'mailbox-1',
        from: 'backend-dev',
        to: 'backend-dev',
        recipients: ['backend-dev'],
        kind: 'system',
        protocolType: 'task_assignment',
        taskId: '7',
        text: '{"type":"task_assignment","taskId":"7"}',
        timestamp: '2026-08-08T00:00:01.000Z',
      }],
    }

    expect(inferTaskOwner(orphan, withAssignment)).toEqual({
      identity: 'backend-dev',
      inferred: true,
    })
    // A recorded owner is fact and must never be relabelled as a guess.
    expect(inferTaskOwner(withAssignment.tasks[0]!, withAssignment)).toEqual({
      identity: 'backend-dev',
      inferred: false,
    })
    // Nothing to recover from leaves the task unattributed rather than guessing.
    expect(inferTaskOwner(orphan, base)).toBeUndefined()
  })

  it('uses the latest assignment when an ownerless task was reassigned', () => {
    const orphan = task('7', 'completed')
    const withReassignment: TeamWorkbenchSnapshot = {
      ...snapshot([orphan]),
      messages: [
        {
          id: 'mailbox-first-owner',
          from: 'team-lead',
          to: 'backend-dev',
          recipients: ['backend-dev'],
          kind: 'system',
          protocolType: 'task_assignment',
          taskId: '7',
          text: 'Build the API',
          timestamp: '2026-08-08T00:00:01.000Z',
        },
        {
          id: 'mailbox-final-owner',
          from: 'team-lead',
          to: 'reviewer',
          recipients: ['reviewer'],
          kind: 'system',
          protocolType: 'task_assignment',
          taskId: '7',
          text: 'Build the API',
          timestamp: '2026-08-08T00:00:02.000Z',
        },
      ],
    }

    expect(inferTaskOwner(orphan, withReassignment)).toEqual({
      identity: 'reviewer',
      inferred: true,
    })
  })

  it.each(['pending', 'in_progress', 'completed'] as const)('does not infer an explicitly cleared owner for a %s task', (status) => {
    const cleared = task('7', status, [], '')
    const frame = snapshot([cleared])
    frame.messages = [{
      id: 'old-assignment', from: 'team-lead', to: 'backend-dev', recipients: ['backend-dev'],
      kind: 'system', protocolType: 'task_assignment', taskId: '7', text: 'Task 7',
      timestamp: frame.generatedAt,
    }]

    expect(inferTaskOwner(cleared, frame)).toBeUndefined()
    expect(inferTaskOwner({ ...cleared, owner: '  ' }, frame)).toBeUndefined()
    // Only an absent field permits reconstruction of older task records.
    expect(inferTaskOwner({ ...cleared, owner: undefined }, frame)).toEqual({
      identity: 'backend-dev', inferred: true,
    })
  })

  it('falls back deterministically for cyclic dependencies instead of recursing forever', () => {
    const tasks = [
      task('a', 'pending', ['b']),
      task('b', 'pending', ['a']),
    ]

    const layout = layoutWorkbenchTasks(tasks, 440)
    const reversed = layoutWorkbenchTasks([...tasks].reverse(), 440)

    expect(layout.tasks.map((entry) => entry.task.id).sort()).toEqual(['a', 'b'])
    expect(layout.columns).toBeGreaterThan(0)
    expect(layout.tasks.map(({ task: entry, depth, row, x }) => ({
      id: entry.id,
      depth,
      row,
      x,
    }))).toEqual(reversed.tasks.map(({ task: entry, depth, row, x }) => ({
      id: entry.id,
      depth,
      row,
      x,
    })))
    expect(layout.tasks.every((entry) => entry.x >= 0 && entry.x + WORKBENCH_TASK_WIDTH <= layout.width)).toBe(true)
    expect(layout.height).toBeGreaterThan(0)
  })

  it('uses the six prototype lanes at their natural 1460px width', () => {
    const tasks = [
      task('1', 'completed'),
      task('2', 'completed', ['1']),
      task('3', 'completed', ['2']),
      task('4', 'completed', ['3']),
      task('5', 'completed', ['4']),
      task('6', 'pending', ['5']),
    ]

    const layout = layoutWorkbenchTasks(tasks, 604)

    expect(layout.columns).toBe(6)
    expect(layout.width).toBe(1460)
    expect(layout.lanes.map(({ depth, x, count }) => ({ depth, x, count }))).toEqual([
      { depth: 0, x: 32, count: 1 },
      { depth: 1, x: 268, count: 1 },
      { depth: 2, x: 504, count: 1 },
      { depth: 3, x: 740, count: 1 },
      { depth: 4, x: 976, count: 1 },
      { depth: 5, x: 1212, count: 1 },
    ])
    expect(layout.tasks.map(({ depth, row, x, y }) => ({ depth, row, x, y }))).toEqual([
      { depth: 0, row: 0, x: 40, y: 442 },
      { depth: 1, row: 0, x: 276, y: 442 },
      { depth: 2, row: 0, x: 512, y: 442 },
      { depth: 3, row: 0, x: 748, y: 442 },
      { depth: 4, row: 0, x: 984, y: 442 },
      { depth: 5, row: 0, x: 1220, y: 442 },
    ])
  })

  it('stacks same-depth tasks naturally and centers lanes inside a requested minimum width', () => {
    const tasks = [
      task('task-10', 'pending'),
      task('task-2', 'pending'),
      task('task-1', 'pending'),
      task('next', 'pending', ['task-1']),
    ]

    const layout = layoutWorkbenchTasks(tasks, 800)

    expect(layout.width).toBe(800)
    expect(layout.lanes.map(({ x }) => x)).toEqual([174, 410])
    expect(layout.tasks.map(({ task: entry, depth, row, x, y }) => ({
      id: entry.id,
      depth,
      row,
      x,
      y,
    }))).toEqual([
      { id: 'task-1', depth: 0, row: 0, x: 182, y: 442 },
      { id: 'task-2', depth: 0, row: 1, x: 182, y: 548 },
      { id: 'task-10', depth: 0, row: 2, x: 182, y: 654 },
      { id: 'next', depth: 1, row: 0, x: 418, y: 442 },
    ])
    expect(layout.height).toBe(824)
  })

  it('normalizes bare owner names and full agent ids for active work', () => {
    const member: TeamMember = {
      agentId: 'reviewer@team-a',
      name: 'reviewer',
      role: 'security-reviewer',
      status: 'running',
    }
    const bareOwner = task('1', 'in_progress', [], 'reviewer')
    const fullOwner = task('2', 'pending', [], 'reviewer@team-a')

    expect(taskOwnedByMember(bareOwner, member)).toBe(true)
    expect(taskOwnedByMember(fullOwner, member)).toBe(true)
    expect(runningTaskForMember([fullOwner, bareOwner], member)?.id).toBe('1')
  })

  it('does not treat a shared role label as a member ownership identity', () => {
    const first: TeamMember = {
      agentId: 'reviewer-a@team-a',
      name: 'reviewer-a',
      role: 'security-reviewer',
      status: 'running',
    }
    const second: TeamMember = {
      agentId: 'reviewer-b@team-a',
      name: 'reviewer-b',
      role: 'security-reviewer',
      status: 'running',
    }
    const ambiguous = task('role-owned', 'in_progress', [], 'security-reviewer')

    expect(taskOwnedByMember(ambiguous, first)).toBe(false)
    expect(taskOwnedByMember(ambiguous, second)).toBe(false)
  })

  it('assigns generated occupational characters and preserves unknown-member identity', () => {
    const member = (agentId: string, role: string): TeamMember => ({
      agentId,
      name: agentId.split('@')[0],
      role,
      status: 'running',
    })

    expect(getMemberAvatarKey(member('lead@team-a', 'orchestrator'), true)).toBe('team-lead')
    expect(getMemberAvatarKey(member('watcher-runtime@team-a', 'backend'))).toBe('server-engineer')
    expect(getMemberAvatarKey(member('desktop-workbench@team-a', 'frontend'))).toBe('ui-designer')
    expect(getMemberAvatarKey(member('test-engineer@team-a', 'quality'))).toBe('qa-engineer')
    expect(getMemberAvatarKey(member('security-reviewer@team-a', 'reviewer'))).toBe('security-reviewer')
    expect(getMemberAvatarKey(member('release-auditor@team-a', 'release'))).toBe('release-engineer')
    expect(getMemberAvatarKey(member('unknown-specialist@team-a', 'general-purpose')))
      .toBe(getMemberAvatarKey(member('unknown-specialist@team-a', 'general-purpose')))
  })

  it('resolves bare transcript senders to the same full teammate identity as the workbench', () => {
    const team = {
      name: 'team-a',
      leadAgentId: 'team-lead@team-a',
      members: [
        { agentId: 'team-lead@team-a', name: 'team-lead', role: 'orchestrator', status: 'running' as const },
        { agentId: 'server-reviewer@team-a', name: 'server-reviewer', role: 'server engineer', status: 'idle' as const },
      ],
    }

    const lead = resolveTeamMemberIdentity(team, 'team-lead')
    const reviewer = resolveTeamMemberIdentity(team, 'server-reviewer@team-a')

    expect(lead.member.agentId).toBe('team-lead@team-a')
    expect(lead.isLead).toBe(true)
    expect(getMemberAvatarKey(lead.member, lead.isLead)).toBe('team-lead')
    expect(reviewer.member.agentId).toBe('server-reviewer@team-a')
    expect(getMemberAvatarKey(reviewer.member, reviewer.isLead)).toBe('security-reviewer')
  })

  it('replays roster transitions so shutdown cannot orphan a completed task owner', () => {
    const lead: TeamMember = {
      agentId: 'team-lead@team-a',
      name: 'team-lead',
      role: 'orchestrator',
      status: 'running',
    }
    const owner: TeamMember = {
      agentId: 'builder@team-a',
      name: 'builder',
      role: 'frontend',
      status: 'running',
    }
    const observer: TeamMember = {
      agentId: 'observer@team-a',
      name: 'observer',
      role: 'reviewer',
      status: 'idle',
    }
    const beforeRemoval = {
      ...snapshot([task('1', 'in_progress', [], 'builder')]),
      version: 'roster-1',
      team: { ...snapshot([]).team, members: [lead, owner, observer] },
    }
    const afterRemoval = {
      ...snapshot([task('1', 'completed', [], 'builder')]),
      version: 'roster-2',
      deletedAt: '2026-08-08T00:01:00.000Z',
      team: {
        ...snapshot([]).team,
        members: [
          { ...lead, status: 'completed' as const },
          { ...observer, status: 'completed' as const },
        ],
      },
    }

    const repaired = snapshotWithHistoricalMembers([beforeRemoval, afterRemoval], 1)!
    const repairedOwner = repaired.team.members.find(member => taskOwnedByMember(repaired.tasks[0]!, member))

    expect(repaired.team.members.map(member => ({
      name: member.name,
      status: member.status,
    }))).toEqual([
      { name: 'team-lead', status: 'completed' },
      { name: 'builder', status: 'completed' },
      { name: 'observer', status: 'completed' },
    ])
    expect(repairedOwner?.agentId).toBe('builder@team-a')
  })

  it('derives forming, running, finishing, and completed phases from real transitions', () => {
    expect(getWorkbenchPhase(snapshot([]))).toBe('forming')
    expect(getWorkbenchPhase(snapshot([task('1', 'in_progress')]))).toBe('running')

    const finished = snapshot([task('1', 'completed'), task('2', 'completed')])
    expect(getWorkbenchPhase(finished)).toBe('finishing')
    expect(getWorkbenchProgress(finished)).toEqual({ completed: 2, total: 2, percent: 100 })

    expect(getWorkbenchPhase({
      ...finished,
      deletedAt: '2026-08-08T00:01:00.000Z',
    })).toBe('completed')
    // A team removed with work left (the user ended it, or /clear) did not complete.
    expect(getWorkbenchPhase({
      ...snapshot([task('1', 'completed'), task('2', 'in_progress')]),
      deletedAt: '2026-08-08T00:01:00.000Z',
    })).toBe('ended')
    expect(getWorkbenchPhase({ ...snapshot([]), deletedAt: '2026-08-08T00:01:00.000Z' })).toBe('completed')
  })

  it('treats a team removed before any member joined as having nothing to report', () => {
    const lead: TeamMember = { agentId: 'lead@team-a', name: 'team-lead', role: 'team-lead', status: 'idle' }
    const worker: TeamMember = { agentId: 'worker@team-a', name: 'worker', role: 'worker', status: 'completed' }
    // A launch that failed before any member started leaves tasks and the lead only.
    const unstarted = { ...snapshot([task('1', 'pending', [], 'worker')]), team: { ...snapshot([]).team, members: [lead] } }
    const deletedAt = '2026-08-08T00:01:00.000Z'

    expect(endedBeforeAnyMemberJoined({ ...unstarted, deletedAt })).toBe(true)
    expect(endedBeforeAnyMemberJoined(unstarted)).toBe(false)
    expect(endedBeforeAnyMemberJoined({ ...unstarted, deletedAt, team: { ...unstarted.team, members: [lead, worker] } })).toBe(false)
  })

  it('narrates protocol payloads instead of leaking their raw JSON into the feed', () => {
    // This exact shape was rendering verbatim in the communication feed.
    const idle = parseWorkbenchMessageBody({
      text: '{"type":"idle_notification","from":"release-engineer","timestamp":"2026-08-08T07:42:16.666Z","idleReason":"available"}',
    })
    expect(idle).toEqual({ kind: 'lifecycle', type: 'idle_notification', detail: 'available' })

    // protocolType wins over the body, and is enough on its own.
    expect(parseWorkbenchMessageBody({ text: 'shutting down', protocolType: 'shutdown_request' }))
      .toEqual({ kind: 'lifecycle', type: 'shutdown_request', detail: undefined })

    // `TeamService.toWorkbenchMessage` replaces the assignment JSON body with
    // its subject while retaining the protocol metadata and routing fields.
    expect(parseWorkbenchMessageBody({
      text: 'Repair queue',
      protocolType: 'task_assignment',
      from: 'team-lead',
      recipients: ['builder'],
    })).toEqual({
      kind: 'assignment',
      selfClaim: false,
      subject: 'Repair queue',
    })
    expect(parseWorkbenchMessageBody({
      text: '{"type":"task_assignment","taskId":"7"}',
      protocolType: 'task_assignment',
      from: 'team-lead',
      recipients: ['builder'],
    })).toEqual({
      kind: 'assignment',
      selfClaim: false,
      taskId: '7',
    })

    // Authored prose is never reclassified.
    expect(parseWorkbenchMessageBody({ text: 'Race condition confirmed in queue.ts' }))
      .toEqual({ kind: 'text', text: 'Race condition confirmed in queue.ts' })
  })

  it('keeps the short status for the member inspector when a notice carries a full turn result', () => {
    expect(parseWorkbenchMessageBody({
      protocolType: 'idle_notification',
      text: JSON.stringify({
        type: 'idle_notification', idleReason: 'failed', failureReason: 'Access denied', result: 'Partial output',
      }),
    })).toEqual({ kind: 'lifecycle', type: 'idle_notification', detail: 'failed' })
  })

  it('surfaces readable fields from unrecognised JSON rather than printing braces', () => {
    expect(parseWorkbenchMessageBody({ text: '{"type":"custom_event","message":"handoff ready"}' }))
      .toEqual({ kind: 'text', text: 'handoff ready' })

    // Nothing prose-like inside: keep the payload rather than silently dropping it.
    const opaque = '{"type":"custom_event","count":3}'
    expect(parseWorkbenchMessageBody({ text: opaque })).toEqual({ kind: 'text', text: opaque })

    // Malformed JSON must not throw or be mistaken for a protocol signal.
    expect(parseWorkbenchMessageBody({ text: '{not json' })).toEqual({ kind: 'text', text: '{not json' })
  })

  it('stamps messages with their own send time, not a shared snapshot index', () => {
    const first = formatWorkbenchMessageTime('2026-08-08T07:42:16.666Z')
    const second = formatWorkbenchMessageTime('2026-08-08T09:15:00.000Z')
    expect(first).toBeTruthy()
    // Two messages inside one snapshot used to render an identical `T+0`.
    expect(first).not.toBe(second)
    expect(formatWorkbenchMessageTime('not-a-date')).toBe('')
  })
})

describe('currentTaskForMember', () => {
  const builder: TeamMember = {
    agentId: 'builder@team-a', name: 'builder', role: 'Frontend', status: 'running',
  }
  const first = task('1', 'in_progress', [], 'builder')
  const second = task('2', 'in_progress', [], 'builder')

  it('follows a reopened task in both replay directions and returns the selected version', () => {
    const reopened = { ...first, blocks: ['3'], subject: 'Reopened' }
    const frames = [
      snapshot([first]),
      snapshot([first, second]),
      snapshot([task('1', 'completed', [], 'builder'), second]),
      snapshot([reopened, second, task('3', 'pending', ['1'])]),
      snapshot([second, { ...reopened, subject: 'Updated' }, task('3', 'pending', ['1'])]),
    ]
    const current = (index: number) => currentTaskForMember(frames, index, builder)
    expect([0, 1, 2, 3, 4, 3, 2, 1, 0].map(index => current(index)?.id))
      .toEqual(['1', '2', '2', '1', '1', '1', '2', '2', '1'])
    expect(current(4)).toBe(frames[4]!.tasks[1])
  })

  it('counts a transfer as a fresh start and treats owner aliases as continuous ownership', () => {
    const other = { ...first, owner: 'reviewer' }
    const frames = [
      snapshot([other]),
      snapshot([other, second]),
      snapshot([first, second]),
      snapshot([first, { ...second, owner: ' Builder@team-a ' }]),
      snapshot([other, second]),
    ]
    expect(frames.map((_, index) => currentTaskForMember(frames, index, builder)?.id))
      .toEqual([undefined, '2', '1', '1', '2'])
  })

  it('honors assignments and explicit unassignment per frame without reading ahead', () => {
    function assigned(to: string, owner?: string) {
      const frame = snapshot([{ ...first, owner }, second])
      frame.messages = [{
        id: 'assignment', from: 'lead', to, recipients: [to], kind: 'system',
        protocolType: 'task_assignment', taskId: '1', text: 'Task 1', timestamp: frame.generatedAt,
      }]
      return frame
    }
    const frames = [
      assigned('reviewer'), assigned('builder'), assigned('builder', ''), assigned('builder'),
    ]
    Object.defineProperty(frames, 4, { get() { throw new Error('Read a future frame') } })
    expect([3, 2, 1, 0].map(index => currentTaskForMember(frames, index, builder)?.id))
      .toEqual(['1', '2', '1', '2'])
  })

  it('prefers a leaf on a cold start or simultaneous entry, then breaks ties by natural id', () => {
    const umbrella = { ...first, blocks: ['3'] }
    const later = task('10', 'in_progress', [], 'builder')
    const older = task('0', 'in_progress', [], 'builder')
    const tasks = [second, later, umbrella, task('3', 'pending', ['1'])]
    for (const order of [tasks, [...tasks].reverse()]) {
      expect(currentTaskForMember([snapshot(order)], 0, builder)).toBe(second)
      const frames = [snapshot([older]), snapshot([...order, older])]
      expect(currentTaskForMember(frames, 1, builder)).toBe(second)
    }
    // Older TaskList frames can carry just the reverse edges.
    const reverseOnly = snapshot([second, first, task('3', 'pending', ['1'])])
    expect(currentTaskForMember([reverseOnly], 0, builder)).toBe(second)
  })

  it('keeps the same fallback when a dependency cycle has no leaf and the frame is reordered', () => {
    const left = { ...first, blocks: ['2'], blockedBy: ['2'] }
    const right = { ...second, blocks: ['1'], blockedBy: ['1'] }
    expect(currentTaskForMember([snapshot([left, right])], 0, builder)).toBe(right)
    expect(currentTaskForMember([snapshot([right, left])], 0, builder)).toBe(right)
  })

  it('counts a return from pending or removal as a fresh start and scopes ids to a task list', () => {
    const current = snapshot([first, second])
    for (const gap of [snapshot([second]), snapshot([task('1', 'pending', [], 'builder'), second])]) {
      expect(currentTaskForMember([current, gap, current], 2, builder)).toBe(first)
    }
    const otherList = snapshot([{ ...first, taskListId: 'older-list' }])
    expect(currentTaskForMember([otherList, current], 1, builder)).toBe(first)
  })

  it.each(['name', 'incarnationId', 'createdAt', 'leadSessionId'] as const)(
    'starts fresh when a new %s reuses task numbers',
    (key) => {
      const before = snapshot([first])
      const after = snapshot([first, { ...second, blocks: ['3'] }, task('3', 'pending', ['2'])])
      before.team[key] = 'previous'
      after.team[key] = 'current'
      expect(currentTaskForMember([before, after], 1, builder)).toBe(first)
    },
  )

  it('keeps turn activity distinct from open tasks, unfinished prerequisites and the team phase', () => {
    const done = task('1', 'completed', [], 'builder')
    const queued = task('3', 'pending', ['1', 'missing', '2'], 'builder')
    const active = snapshot([done, second, queued])
    active.team.members = [{ ...builder, status: 'idle', activity: 'active' }]
    const idle = snapshot([done, second, queued])
    idle.team.members = [{ ...builder, activity: 'idle' }]
    const legacy = snapshot([done, second, queued])
    legacy.team.members = [builder]
    const frames = [active, idle, legacy]
    const work = (index: number) => {
      const frame = snapshotWithHistoricalMembers(frames, index)!
      return getMemberWorkState(frame.team.members[0]!)
    }

    expect(currentTaskForMember(frames, 0, builder)).toBe(second)
    expect(getWorkbenchPhase(idle)).toBe('running')
    expect(memberWaitingDependency(layoutWorkbenchTasks(idle.tasks, 604).tasks)).toBe('2')
    expect(currentTaskForMember([snapshot([done, queued])], 0, builder)).toBeUndefined()
    expect([work(0), work(1), work(2)]).toEqual(['working', 'idle', 'working'])
  })
})

describe('Agent Teams stalled tasks', () => {
  const member = (name: string, extra: Partial<TeamMember>): TeamMember => ({
    agentId: `${name}@team-a`, name, role: name, status: 'idle', ...extra,
  })
  const withMembers = (tasks: TeamWorkbenchTask[], members: TeamMember[]): TeamWorkbenchSnapshot => {
    const base = snapshot(tasks)
    return { ...base, team: { ...base.team, members } }
  }

  it("reports the owner's state for an in-progress task its owner is no longer working on", () => {
    // The task list keeps `in_progress` until the member itself updates it,
    // so a stopped or failed owner would otherwise look busy on the board.
    const frame = withMembers(
      [task('1', 'in_progress', [], 'stopper'), task('2', 'in_progress', [], 'failer'), task('3', 'in_progress', [], 'retrier'), task('4', 'in_progress', [], 'worker')],
      [
        member('stopper', { activity: 'stopped' }),
        member('failer', { status: 'error', activity: 'idle', lastError: 'Credit balance is too low' }),
        member('retrier', { activity: 'idle', lastError: 'overloaded', autoRetry: { attempt: 1, max: 5, nextAt: 1 } }),
        member('worker', { status: 'running', activity: 'active' }),
      ],
    )
    expect(frame.tasks.map(item => stalledTaskOwnerState(item, frame))).toEqual(['stopped', 'error', 'retrying', undefined])
    expect(frame.tasks.map(item => taskOwnerDisplayState(item, frame))).toEqual(['stopped', 'error', 'retrying', undefined])
  })

  it('never marks finished, unstarted or unowned work as stalled', () => {
    const owner = member('stopper', { activity: 'stopped' })
    const frame = withMembers([task('1', 'completed', [], 'stopper'), task('2', 'pending', [], 'stopper'), task('3', 'in_progress')], [owner])
    expect(frame.tasks.map(item => stalledTaskOwnerState(item, frame))).toEqual([undefined, undefined, undefined])
  })

  describe('restarting task owner', () => {
    const tasks = [
      task('1', 'completed', [], 'builder'),
      task('2', 'in_progress', ['1'], ' Builder@team-a '),
      task('3', 'pending', ['2'], 'builder'),
    ]

    it('only shows a restart for started work owned by a teammate in the selected frame', () => {
      const frame = withMembers(tasks, [
        member('lead', { activity: 'restarting' }),
        member('builder', { status: 'error', activity: 'restarting', lastError: 'Worker failed' }),
      ])
      expect(tasks.map(item => taskOwnerDisplayState(item, frame))).toEqual([undefined, 'restarting', undefined])
      for (const owner of ['lead', 'missing', '', undefined]) {
        expect(taskOwnerDisplayState({ ...tasks[1]!, owner }, frame)).toBeUndefined()
      }
      expect(taskOwnerDisplayState(tasks[1]!, { ...frame, deletedAt: frame.generatedAt })).toBeUndefined()
    })

    it('replays stopped, restarting and active turns without changing task counts or dependencies', () => {
      const frames = [
        withMembers(tasks, [member('builder', { activity: 'stopped' })]),
        withMembers(tasks, [member('builder', { status: 'running', activity: 'restarting' })]),
        withMembers(tasks, [member('builder', { status: 'running', activity: 'active' })]),
      ]
      function read(index: number) {
        const frame = snapshotWithHistoricalMembers(frames, index)!
        const byId = new Map(frame.tasks.map(item => [item.id, item]))
        expect(frame.tasks.map(item => getWorkbenchTaskState(item, byId))).toEqual(['completed', 'running', 'blocked'])
        expect(getWorkbenchProgress(frame)).toEqual({ completed: 1, total: 3, percent: 33 })
        return [getMemberWorkState(frame.team.members[0]!), stalledTaskOwnerState(frame.tasks[1]!, frame)]
      }

      expect(read(2)).toEqual(['working', undefined])
      expect(read(1)).toEqual(['restarting', undefined])
      expect(read(0)).toEqual(['stopped', 'stopped'])
    })

    it('retires a restart when the owner leaves the roster and preserves the earlier failure', () => {
      const restarting = member('builder', { status: 'error', activity: 'restarting', lastError: 'Worker failed' })
      const frames = [withMembers(tasks, [restarting]), withMembers(tasks, [])]
      const removed = snapshotWithHistoricalMembers(frames, 1)!
      const historical = removed.team.members[0]!

      expect(historical).toMatchObject({ status: 'error', lastError: 'Worker failed' })
      expect(getMemberWorkState(historical)).toBe('exited')
      expect(taskOwnerDisplayState(removed.tasks[1]!, removed)).toBeUndefined()
      expect(stalledTaskOwnerState(removed.tasks[1]!, removed)).toBeUndefined()
      expect(getMemberWorkState(snapshotWithHistoricalMembers(frames, 0)!.team.members[0]!)).toBe('restarting')
    })
  })
})

describe('Agent Teams member model display', () => {
  const worker: TeamMember = {
    agentId: 'builder@team-a',
    name: 'builder',
    role: 'Frontend',
    status: 'running',
  }

  function memberSnapshot(generatedAt: string, members: TeamMember[]): TeamWorkbenchSnapshot {
    return {
      version: generatedAt,
      generatedAt,
      team: {
        name: 'team-a',
        leadAgentId: 'lead@team-a',
        leadSessionId: 'session-a',
        members,
      },
      tasks: [],
      messages: [],
    }
  }

  it('shortens a full model id to its family and passes unknown ids through', () => {
    expect(shortModelLabel('claude-opus-4-8')).toBe('opus')
    expect(shortModelLabel('eu.anthropic.claude-sonnet-5')).toBe('sonnet')
    expect(shortModelLabel('claude-haiku-4-5')).toBe('haiku')
    expect(shortModelLabel('claude-fable-5')).toBe('fable')
    expect(shortModelLabel('sonnet')).toBe('sonnet')
    // An unknown family is preserved rather than forced into a known one.
    expect(shortModelLabel('gpt-5')).toBe('gpt-5')
  })

  it('keeps the full id for the tooltip while the chip shows the short family', () => {
    expect(resolveMemberModel({ ...worker, model: 'claude-opus-4-8' }))
      .toEqual({ label: 'opus', full: 'claude-opus-4-8', inherited: false })
  })

  it('trims the stored id so no padding leaks into the label or the tooltip', () => {
    expect(resolveMemberModel({ ...worker, model: '  claude-opus-4-8  ' }))
      .toEqual({ label: 'opus', full: 'claude-opus-4-8', inherited: false })
  })

  it('drops the context-window tag from the chip while the tooltip keeps it', () => {
    // `[1m]` is a routing detail, and leaving it on made the chip wide enough to
    // squeeze the member name out of the card.
    expect(shortModelLabel('qwen3.7-plus[1m]')).toBe('qwen3.7-plus')
    expect(shortModelLabel('claude-opus-4-8[1m]')).toBe('opus')
    expect(resolveMemberModel({ ...worker, model: 'qwen3.7-plus[1m]' }))
      .toEqual({ label: 'qwen3.7-plus', full: 'qwen3.7-plus[1m]', inherited: false })
    // A value that is nothing but a tag must not collapse to an empty label.
    expect(shortModelLabel('[1m]')).toBe('[1m]')
  })

  it('marks a member with no model of its own as inheriting the lead model', () => {
    expect(resolveMemberModel({ ...worker }, 'claude-sonnet-5'))
      .toEqual({ label: 'sonnet', full: 'claude-sonnet-5', inherited: true })
  })

  it('treats an explicit inherit alias as inheritance, not as a model name', () => {
    expect(resolveMemberModel({ ...worker, model: 'inherit' }, 'claude-opus-4-8'))
      .toEqual({ label: 'opus', full: 'claude-opus-4-8', inherited: true })
    expect(resolveMemberModel({ ...worker, model: 'INHERIT' }, 'claude-opus-4-8'))
      .toEqual({ label: 'opus', full: 'claude-opus-4-8', inherited: true })
  })

  it('returns undefined when nothing is known, so callers render no empty label', () => {
    expect(resolveMemberModel({ ...worker })).toBeUndefined()
    expect(resolveMemberModel({ ...worker, model: '' })).toBeUndefined()
    expect(resolveMemberModel({ ...worker, model: '   ' })).toBeUndefined()
    expect(resolveMemberModel({ ...worker, model: 'inherit' })).toBeUndefined()
    // A blank lead model must not be promoted into an inherited label either.
    expect(resolveMemberModel({ ...worker }, '   ')).toBeUndefined()
  })

  it('keeps a model learned from an earlier frame when a later frame omits it', () => {
    const earlier = memberSnapshot('2026-08-08T07:00:00.000Z', [
      { ...worker, model: 'claude-opus-4-8' },
    ])
    const later = memberSnapshot('2026-08-08T07:05:00.000Z', [{ ...worker }])

    const merged = snapshotWithHistoricalMembers([earlier, later], 1)

    expect(merged?.team.members[0]?.model).toBe('claude-opus-4-8')
  })

  describe('member execution snapshots', () => {
    const original = {
      ...worker, sessionId: 'cli-A', model: 'model-a', providerId: 'alpha', providerName: 'Alpha', effortLevel: 'high',
    }
    const earlier = memberSnapshot('2026-08-08T07:00:00.000Z', [original])
    const later = (member: TeamMember) => memberSnapshot('2026-08-08T07:05:00.000Z', [member])

    it('shows the selected CLI and preserves its own runtime after exit and on rewind', () => {
      const next = { ...worker, sessionId: 'cli-B', providerId: null }
      const updated = { ...next, model: 'model-b', providerName: 'Claude', effortLevel: 'low' }
      const frames = [earlier, later(next), later(updated), memberSnapshot('2026-08-08T07:15:00.000Z', [])]
      const at = (index: number) => snapshotWithHistoricalMembers(frames, index)!.team.members[0]!
      expect(at(3)).toMatchObject({ ...updated, status: 'completed' })
      expect(at(2)).toMatchObject(updated)
      expect(at(1)).toEqual(next)
      expect(at(0)).toEqual(original)
    })

    it('fills omitted runtime fields only for a matching member and session', () => {
      const sparse = {
        ...worker, sessionId: 'cli-A', model: undefined, providerId: undefined,
        providerName: undefined, effortLevel: undefined,
      }
      const merge = (member: TeamMember) => snapshotWithHistoricalMembers([earlier, later(member)], 1)!.team.members[0]
      expect(merge(sparse)).toMatchObject(original)
      expect(merge(worker)).toEqual(worker)
      const replacement = { ...worker, agentId: 'other@team-a', sessionId: 'cli-A' }
      expect(merge(replacement)).toEqual(replacement)
      expect(snapshotWithHistoricalMembers([later({ ...original, sessionId: undefined }), later(sparse)], 1)!
        .team.members[0]).toEqual(sparse)
    })

    it.each([null, 'beta'])('discards the previous provider details when switching to %s', providerId => {
      const changed = { ...worker, sessionId: 'cli-A', model: 'model-b', providerId }
      const member = snapshotWithHistoricalMembers([earlier, later(changed)], 1)!.team.members[0]!
      expect(member).toEqual(changed)
    })

    it('keeps automatic effort when a full runtime snapshot omits it', () => {
      const { effortLevel: _effort, ...automatic } = original
      const frame = snapshotWithHistoricalMembers([earlier, later(automatic)], 1)!
      expect(frame.team.members[0]).toEqual(automatic)
    })

    it('starts a fresh roster on a new team run even for matching member and CLI ids', () => {
      const next = { ...worker, sessionId: 'cli-A' }
      const frame = later(next)
      frame.team.incarnationId = 'new-run'
      const old = memberSnapshot(earlier.generatedAt, [original, { ...worker, agentId: 'old', name: 'old' }])
      old.team.incarnationId = 'old-run'
      expect(snapshotWithHistoricalMembers([old, frame], 1)!.team.members).toEqual([next])
    })
  })

  it('lets a later frame update the model when it actually carries one', () => {
    const earlier = memberSnapshot('2026-08-08T07:00:00.000Z', [
      { ...worker, model: 'claude-opus-4-8' },
    ])
    const later = memberSnapshot('2026-08-08T07:05:00.000Z', [
      { ...worker, model: 'claude-haiku-4-5' },
    ])

    const merged = snapshotWithHistoricalMembers([earlier, later], 1)

    expect(merged?.team.members[0]?.model).toBe('claude-haiku-4-5')
  })

  it('drops a failure an earlier frame recorded once a later frame clears it', () => {
    // The roster records a recovered member by leaving the failure out, so
    // replaying the earlier frame underneath must not resurrect it.
    const failed = memberSnapshot('2026-08-08T07:00:00.000Z', [{
      ...worker,
      status: 'idle',
      activity: 'idle',
      lastError: 'API Error: 529 overloaded',
      autoRetry: { attempt: 1, max: 5, nextAt: Date.parse('2026-08-08T07:00:15.000Z') },
    }])
    const recovered = memberSnapshot('2026-08-08T07:05:00.000Z', [{
      ...worker,
      status: 'idle',
      activity: 'idle',
    }])

    const replayed = snapshotWithHistoricalMembers([failed, recovered], 1)!.team.members[0]!
    expect(replayed.lastError).toBeUndefined()
    expect(replayed.autoRetry).toBeUndefined()
    expect(getMemberWorkState(replayed)).toBe('idle')

    const earlier = snapshotWithHistoricalMembers([failed, recovered], 0)!.team.members[0]!
    expect(getMemberWorkState(earlier)).toBe('retrying')
  })
})

describe('getMemberWorkState', () => {
  const retry = { attempt: 2, max: 5, nextAt: Date.parse('2026-08-08T07:00:45.000Z') }

  function member(overrides: Partial<TeamMember>): TeamMember {
    return {
      agentId: 'builder@team-a',
      name: 'builder',
      role: 'Frontend',
      status: 'running',
      ...overrides,
    }
  }

  it('keeps stopped, retrying and failed members on the team rather than idle or gone', () => {
    expect(getMemberWorkState(member({ status: 'idle', activity: 'stopped' }))).toBe('stopped')
    expect(getMemberWorkState(member({
      status: 'idle',
      activity: 'idle',
      lastError: 'Provider stream ended without message_stop',
      autoRetry: retry,
    }))).toBe('retrying')
    expect(getMemberWorkState(member({
      status: 'error',
      activity: 'idle',
      lastError: 'Credit balance is too low',
    }))).toBe('error')
    expect(getMemberWorkState(member({ status: 'completed', activity: 'exited' }))).toBe('exited')
    expect(getMemberWorkState(member({ status: 'idle', activity: 'exited' }))).toBe('exited')
  })

  it('lets a live turn and a gone process outrank the failure record', () => {
    // The runtime keeps the reason until the turn a message started succeeds,
    // so a failed member that is mid-turn again is recovering, not failed.
    expect(getMemberWorkState(member({
      status: 'error',
      activity: 'active',
      lastError: 'Credit balance is too low',
    }))).toBe('working')
    // An automatic continuation in flight still carries its schedule.
    expect(getMemberWorkState(member({ activity: 'active', autoRetry: retry }))).toBe('working')
    // A stopped process never runs the retry it had scheduled, and a message,
    // not the failure, is what brings it back.
    expect(getMemberWorkState(member({ status: 'idle', activity: 'stopped', autoRetry: retry }))).toBe('stopped')
    expect(getMemberWorkState(member({
      status: 'error',
      activity: 'stopped',
      lastError: 'Restart failed: spawn ENOENT',
    }))).toBe('stopped')
    // Leaving the team stays final whatever else was recorded.
    expect(getMemberWorkState(member({
      status: 'completed',
      activity: 'stopped',
      lastError: 'Restart failed',
      autoRetry: retry,
    }))).toBe('exited')
  })

  it('shows a member whose process the runtime is bringing back as restarting', () => {
    // The runtime already marks the entry active so the lead keeps the team
    // alive; the restarting marker keeps the UI from reading that as work.
    expect(getMemberWorkState(member({ status: 'running', activity: 'restarting' }))).toBe('restarting')
    // A restart the runtime never finished leaves the member stopped, and the
    // stale failure reason must not turn the restart into a retry or an error.
    expect(getMemberWorkState(member({
      status: 'running',
      activity: 'restarting',
      lastError: 'The member process exited',
      autoRetry: retry,
    }))).toBe('restarting')
    const restarting = member({ activity: 'restarting' })
    const snapshot = {
      version: 'v1',
      generatedAt: '2026-08-08T07:00:00.000Z',
      team: { name: 'team-a', members: [restarting] },
      tasks: [{ id: '1', subject: 'Build', description: '', owner: 'builder', status: 'in_progress', blocks: [], blockedBy: [], taskListId: 'list' }],
      messages: [],
    } satisfies TeamWorkbenchSnapshot
    expect(stalledTaskOwnerState(snapshot.tasks[0]!, snapshot)).toBeUndefined()
  })

  it('reads the lead from its own session, not from member turn markers', () => {
    const lead = member({ agentId: 'lead@team-a', activity: 'stopped', autoRetry: retry })
    expect(getMemberWorkState(lead, { isLead: true, leadIsStreaming: true })).toBe('working')
    expect(getMemberWorkState(lead, { isLead: true, leadIsStreaming: false })).toBe('idle')
  })
})
