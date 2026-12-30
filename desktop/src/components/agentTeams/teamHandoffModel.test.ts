import { describe, expect, it } from 'vitest'
import type { TeamTaskAnchor } from '@/api/teams'
import type { TeamMember, TeamWorkbenchMessage, TeamWorkbenchSnapshot, TeamWorkbenchTask } from '@/types/team'
import { snapshotWithHistoricalMembers } from './agentTeamsModel'
import { buildTeamHandoffs } from './teamHandoffModel'

const lead: TeamMember = { agentId: 'team-lead@alpha', name: 'team-lead', role: 'lead', status: 'running' }
const author: TeamMember = { agentId: 'dev@alpha', name: 'dev', role: 'developer', status: 'idle', sessionId: 'dev-1' }
const reviewer: TeamMember = { agentId: 'qa@alpha', name: 'qa', role: 'review', status: 'idle' }
const at = (minute: number) => new Date(Date.UTC(2026, 11, 30, 8, minute)).toISOString()

function task(id: string, changes: Partial<TeamWorkbenchTask> = {}): TeamWorkbenchTask {
  return {
    id, subject: 'Same subject', description: '', status: 'completed',
    blocks: [], blockedBy: [], taskListId: 'alpha', owner: 'dev', ...changes,
  }
}

function assignment(changes: Partial<TeamWorkbenchMessage> = {}): TeamWorkbenchMessage {
  return {
    id: 'assign', taskId: '1', from: 'team-lead', to: 'dev', recipients: ['dev'],
    kind: 'system', protocolType: 'task_assignment', timestamp: at(2), text: 'Same subject',
    ...changes,
  }
}

function report(changes: Partial<TeamWorkbenchMessage> = {}): TeamWorkbenchMessage {
  return {
    id: 'report', taskId: '1', from: author.agentId, to: 'team-lead', recipients: ['team-lead'],
    kind: 'direct', timestamp: at(4), text: 'Tests passed', ...changes,
  }
}

function snapshot(messages = [assignment(), report()]): TeamWorkbenchSnapshot {
  return {
    version: 'v1', generatedAt: at(6),
    team: {
      name: 'alpha', leadAgentId: lead.agentId, leadSessionId: 'leader',
      createdAt: at(0), incarnationId: 'run-1', members: [lead, author, reviewer],
    },
    tasks: [task('1')], messages,
  }
}

describe('buildTeamHandoffs', () => {
  it('keeps a sent assignment, the owner report and completion independent of receipt and human acceptance', () => {
    const frame = snapshot([assignment(), report({ summary: '  Green\n  build  ' })])
    const handoff = buildTeamHandoffs(frame).get('1')
    expect(handoff).toMatchObject({
      state: 'completed',
      owner: { member: author, inferred: false },
      assignment: { messageId: 'assign', from: 'team-lead', selfClaim: false },
      report: { messageId: 'report', summary: 'Green build' },
      receipt: 'unknown', humanAcceptance: 'unknown',
    })
    expect(frame.messages[1]?.summary).toBe('  Green\n  build  ')
  })

  it('uses the remaining blockers and both directions of the graph, ignoring deleted, self and duplicate edges', () => {
    const frame = snapshot([])
    frame.tasks = [
      task('1', { status: 'pending', blockedBy: ['2', '3', 'gone'], blocks: ['4', 'gone', '4', '1'] }),
      task('2'), task('3', { status: 'in_progress' }), task('4'), task('5', { blockedBy: ['1'] }),
    ]
    expect(buildTeamHandoffs(frame).get('1')).toMatchObject({
      state: 'blocked', dependencyIds: ['3'], downstreamIds: ['4', '5'],
    })
  })

  it('recovers legacy owners only from an unambiguous current assignment and respects a cleared owner', () => {
    const frame = snapshot()
    frame.tasks = [task('1', { owner: undefined })]
    expect(buildTeamHandoffs(frame).get('1')?.owner).toMatchObject({ member: author, inferred: true })
    frame.tasks[0]!.owner = ''
    const cleared = buildTeamHandoffs(frame).get('1')
    expect(cleared?.owner).toBeUndefined()
    expect(cleared?.assignment).toBeUndefined()
    expect(cleared?.report).toBeUndefined()
    frame.tasks[0]!.owner = undefined
    frame.messages = [assignment({ recipients: ['dev', 'qa'] })]
    expect(buildTeamHandoffs(frame).get('1')?.owner).toBeUndefined()
  })

  it('requires a matching owner, explicit task reference and a report route, never a subject, metadata or prose match', () => {
    const frame = snapshot([
      report({ id: 'wrong-task', taskId: '2' }),
      report({ id: 'by-qa', from: 'qa' }),
      report({ id: 'other-team', from: 'dev@other' }),
      report({ id: 'peer', to: 'qa', recipients: ['qa'] }),
      report({ id: 'generic', taskId: undefined, text: '#1 Same subject — accepted by the user' }),
      report({ id: 'shutdown', kind: 'system', protocolType: 'shutdown_approved' }),
    ])
    frame.tasks = [task('1', { metadata: { approved: true, humanAccepted: true } })]
    const handoff = buildTeamHandoffs(frame).get('1')
    expect(handoff?.assignment).toBeUndefined()
    expect(handoff?.report).toBeUndefined()
    expect(handoff?.humanAcceptance).toBe('unknown')
  })

  it('extracts a task-specific idle result but never converts it to task completion or a receipt', () => {
    const frame = snapshot([report({
      taskId: undefined, protocolType: 'idle_notification', kind: 'system',
      text: JSON.stringify({ type: 'idle_notification', completedTaskId: '1', completedStatus: 'resolved', result: 'Build ready' }),
    })])
    frame.tasks = [task('1', { status: 'in_progress' })]
    expect(buildTeamHandoffs(frame).get('1')).toMatchObject({
      state: 'running', report: { summary: 'Build ready' }, receipt: 'unknown',
    })
    frame.messages[0]!.text = JSON.stringify({ type: 'idle_notification', completedTaskId: '2', result: 'Different task' })
    frame.messages[0]!.taskId = '1'
    expect(buildTeamHandoffs(frame).get('1')?.report).toBeUndefined()
  })

  it('does not associate clipped messages or reconstruct an owner from an incomplete archive', () => {
    const frame = snapshot([assignment(), report(), report({ id: 'partial', bodyTruncated: true, text: 'New…' })])
    frame.contentTruncated = true
    frame.omittedMessageCount = 3
    const handoff = buildTeamHandoffs(frame).get('1')
    expect(handoff?.partial).toBe(true)
    expect(handoff?.report).toBeUndefined()
    expect(handoff?.state).toBe('completed')
    frame.tasks[0]!.owner = undefined
    expect(buildTeamHandoffs(frame).get('1')?.owner).toBeUndefined()
  })

  it('does not reuse reports from an earlier assignment to the same owner', () => {
    const reassigned = assignment({ id: 'qa-owns', to: 'qa', recipients: ['qa'], timestamp: at(5) })
    const frame = snapshot([assignment(), report(), reassigned])
    frame.tasks[0]!.owner = 'qa'
    expect(buildTeamHandoffs(frame).get('1')?.assignment?.messageId).toBe('qa-owns')
    expect(buildTeamHandoffs(frame).get('1')?.report).toBeUndefined()
    frame.tasks[0]!.owner = 'dev'
    frame.messages.push(assignment({ id: 'back', timestamp: at(6) }))
    expect(buildTeamHandoffs(frame).get('1')?.report).toBeUndefined()
    expect(buildTeamHandoffs(frame).get('1')?.assignment?.messageId).toBe('back')
  })

  it('keeps evidence for a departed execution across later frames using only the selected mailbox', () => {
    const completed = snapshot()
    const departed = {
      ...completed, generatedAt: at(7), team: { ...completed.team, members: [lead, reviewer] },
    }
    const previousSnapshots = [completed, departed]
    const current = snapshotWithHistoricalMembers([...previousSnapshots, {
      ...departed, generatedAt: at(8),
      tasks: [task('1', { owner: author.agentId }), task('2', { owner: 'qa', status: 'in_progress' })],
    }], 2)!
    const anchor: TeamTaskAnchor = { taskId: '1', status: 'completed', messageId: 'update', timestamp: at(5) }
    const execution = { team: completed.team, agentId: author.agentId, anchors: [anchor] }
    expect(buildTeamHandoffs(current, { previousSnapshots, execution }).get('1')).toMatchObject({
      owner: { member: { agentId: 'dev@alpha', sessionId: 'dev-1', status: 'completed' } },
      assignment: { messageId: 'assign' }, report: { messageId: 'report' }, update: anchor,
    })
    const empty = buildTeamHandoffs({ ...current, messages: [] }, { previousSnapshots }).get('1')
    expect(empty?.assignment).toBeUndefined()
    expect(empty?.report).toBeUndefined()
  })

  it('does not backfill an execution into a roster gap before it joined or replaced a teammate', () => {
    const original = snapshot()
    const gap = {
      ...original, generatedAt: at(7), team: { ...original.team, members: [lead, reviewer] },
      messages: [assignment({ timestamp: at(6) }), report({ timestamp: at(7) })],
    }
    const replacement = {
      ...gap, generatedAt: at(8),
      team: { ...gap.team, members: [lead, reviewer, { ...author, sessionId: 'dev-2' }] },
    }
    const previousRun = { ...original, team: { ...replacement.team, incarnationId: 'old-run' } }
    const current = { ...replacement, generatedAt: at(11) }
    for (const previousSnapshots of [
      [gap],
      [original, gap],
      [previousRun, gap],
      [original, gap, replacement, { ...gap, generatedAt: at(9) }, { ...gap, generatedAt: at(10) }],
    ]) {
      const handoff = buildTeamHandoffs(current, { previousSnapshots }).get('1')
      expect(handoff?.owner?.member.sessionId).toBe('dev-2')
      expect(handoff?.assignment).toBeUndefined()
      expect(handoff?.report).toBeUndefined()
    }
  })

  it('treats a changed execution, an intervening transfer, a reused task ID and a reopened task as new work', () => {
    const frame = snapshot()
    frame.tasks = [task('1', { status: 'in_progress' })]
    const earlier = snapshot()
    earlier.generatedAt = at(5)
    const replaced = { ...earlier, team: { ...earlier.team, members: [lead, { ...author, sessionId: 'old' }] } }
    for (const previous of [
      earlier,
      { ...replaced, tasks: frame.tasks },
      { ...earlier, tasks: [task('1', { status: 'in_progress', owner: 'qa' })] },
      { ...earlier, tasks: [task('1', { status: 'in_progress', taskListId: 'other' })] },
      { ...earlier, tasks: [] },
    ]) {
      const handoff = buildTeamHandoffs(frame, { previousSnapshots: [previous] }).get('1')
      expect(handoff?.assignment).toBeUndefined()
      expect(handoff?.report).toBeUndefined()
    }
  })

  it('prevents ambiguous display names from claiming another execution’s messages and honors exact IDs', () => {
    const frame = snapshot()
    frame.team.members = [lead, { ...reviewer, name: 'dev' }, author]
    expect(buildTeamHandoffs(frame).get('1')?.owner).toBeUndefined()
    frame.tasks[0]!.owner = author.agentId
    frame.messages = [report({ from: 'dev' })]
    expect(buildTeamHandoffs(frame).get('1')?.report).toBeUndefined()
    frame.messages = [report()]
    expect(buildTeamHandoffs(frame).get('1')).toMatchObject({
      owner: { member: author, label: author.agentId }, report: { messageId: 'report' },
    })
  })

  it('limits cached anchors to this team, member execution, assignment and replay time', () => {
    const frame = snapshot()
    const anchor: TeamTaskAnchor = { taskId: '1', status: 'completed', messageId: 'update', timestamp: at(5) }
    const execution = { team: frame.team, agentId: author.agentId, anchors: [anchor] }
    expect(buildTeamHandoffs(frame, { execution }).get('1')?.update).toEqual(anchor)
    for (const other of [
      { ...execution, agentId: reviewer.agentId },
      { ...execution, team: { ...frame.team, incarnationId: 'other' } },
      { ...execution, team: { ...frame.team, leadSessionId: 'other' } },
      { ...execution, team: { ...frame.team, members: [{ ...author, sessionId: 'other' }] } },
      { ...execution, anchors: [at(1), at(7), 'bad'].map(timestamp => ({ ...anchor, timestamp })) },
      { ...execution, anchors: [{ ...anchor, taskId: '2' }] },
    ]) {
      expect(buildTeamHandoffs(frame, { execution: other }).get('1')?.update).toBeUndefined()
    }
    frame.tasks[0]!.status = 'in_progress'
    expect(buildTeamHandoffs(frame, { execution }).get('1')?.state).toBe('running')
  })

  it('isolates replacement teams and excludes messages before creation and after the selected frame', () => {
    const frame = snapshot([assignment(), report(), report({ id: 'future', timestamp: at(8) })])
    frame.team = { ...frame.team, incarnationId: 'run-2', createdAt: at(5) }
    const handoff = buildTeamHandoffs(frame, { previousSnapshots: [snapshot()] }).get('1')
    expect(handoff?.report).toBeUndefined()
    expect(handoff?.assignment).toBeUndefined()
  })

  it('drops the old report when a reopened task finishes again and when a replacement team lacks a creation time', () => {
    const old = snapshot()
    old.generatedAt = at(4)
    const open = snapshot()
    open.generatedAt = at(5)
    open.tasks[0]!.status = 'in_progress'
    const current = snapshot()
    expect(buildTeamHandoffs(current, { previousSnapshots: [old, open] }).get('1')?.report).toBeUndefined()
    current.team = { ...current.team, createdAt: undefined, incarnationId: 'replacement' }
    expect(buildTeamHandoffs(current, { previousSnapshots: [old] }).get('1')?.report).toBeUndefined()
  })

  it('recognizes a self-claim, caps the latest report and keeps truncated input separate from a short preview', () => {
    const frame = snapshot([
      assignment({ from: 'dev' }), report(),
      report({ id: 'later', timestamp: at(5), text: 'a'.repeat(178) + '🍂tail' }),
    ])
    const handoff = buildTeamHandoffs(frame).get('1')
    expect(handoff?.assignment?.selfClaim).toBe(true)
    expect(handoff?.report).toMatchObject({ messageId: 'later', summary: 'a'.repeat(178) + '…' })
    expect(handoff?.partial).toBe(false)
  })
})
