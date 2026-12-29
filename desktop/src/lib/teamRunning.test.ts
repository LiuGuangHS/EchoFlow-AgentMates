import { describe, expect, it } from 'vitest'
import type { TeamRuntimeControl } from '../api/teamPlans'
import type { TeamMember, TeamWorkbenchSnapshot } from '../types/team'
import { areTeamMembersAllStopped, isTeamPlanActive, isTeamRunning } from './teamRunning'

const LEAD: TeamMember = { agentId: 'lead', role: 'Lead', status: 'idle', activity: 'idle' }

function snapshot(...members: TeamMember[]): Pick<TeamWorkbenchSnapshot, 'team'> {
  return {
    team: {
      name: 'review-team',
      leadAgentId: 'lead',
      leadSessionId: 'lead-session',
      createdAt: '2026-10-18T00:00:00.000Z',
      members: [LEAD, ...members],
    },
  }
}

const worker = (patch: Partial<TeamMember>): TeamMember => ({
  agentId: 'worker', role: 'Worker', status: 'running', activity: 'active', ...patch,
})

describe('isTeamPlanActive', () => {
  it.each(['launching', 'running'])('is true while the plan is %s', (state) => {
    expect(isTeamPlanActive({ state })).toBe(true)
  })

  it.each(['draft', 'review_pending', 'launch_failed', 'cancelled', 'interrupted'])(
    'is false once the plan is %s',
    (state) => {
      expect(isTeamPlanActive({ state })).toBe(false)
    },
  )

  it('is false without a plan', () => {
    expect(isTeamPlanActive(undefined)).toBe(false)
    expect(isTeamPlanActive(null)).toBe(false)
  })
})

describe('isTeamRunning (#1524)', () => {
  const running = { state: 'running' }

  it('is true while a teammate is mid-turn even though the lead is idle', () => {
    expect(isTeamRunning(running, snapshot(worker({})))).toBe(true)
  })

  it('stays true while a teammate is merely idle: the team is launched and can pick up work', () => {
    expect(isTeamRunning(running, snapshot(worker({ status: 'idle', activity: 'idle' })))).toBe(true)
  })

  it('is false after Stop paused the team: every member stopped', () => {
    expect(isTeamRunning(running, snapshot(worker({ status: 'idle', activity: 'stopped' })))).toBe(false)
  })

  it('is false when every member has exited', () => {
    expect(isTeamRunning(running, snapshot(worker({ activity: 'exited' })))).toBe(false)
    expect(isTeamRunning(running, snapshot(worker({ status: 'completed', activity: 'idle' })))).toBe(false)
  })

  it('is true when only some members are stopped', () => {
    const roster = snapshot(
      worker({ agentId: 'a', activity: 'stopped', status: 'idle' }),
      worker({ agentId: 'b', activity: 'active' }),
    )
    expect(isTeamRunning(running, roster)).toBe(true)
  })

  it('is false once the plan is no longer running, whatever the roster says', () => {
    expect(isTeamRunning({ state: 'cancelled' }, snapshot(worker({})))).toBe(false)
    expect(isTeamRunning(null, snapshot(worker({})))).toBe(false)
  })

  it('trusts the plan when no roster has loaded yet', () => {
    expect(isTeamRunning(running, undefined)).toBe(true)
  })

  const plan = { ...running, sessionId: 'lead-session', teamName: 'review-team', incarnationId: 'current' }
  const stopped = snapshot(worker({ status: 'idle', activity: 'stopped', sessionId: 'worker-1' }))

  it.each([
    { incarnationId: 'previous' },
    { name: 'previous-team' },
    { leadSessionId: 'other-lead' },
  ])('ignores a stopped roster for a different team or lead %o', identity => {
    expect(isTeamRunning(plan, { team: { ...stopped.team, ...identity } })).toBe(true)
  })

  it('matches a legacy roster but not a previous launch with a different worker session', () => {
    expect(isTeamRunning(plan, stopped)).toBe(false)
    const launch = { status: 'running' as const, memberIds: { worker: 'worker-2' } }
    expect(isTeamRunning({ ...plan, launch }, stopped)).toBe(true)
    expect(isTeamRunning({ ...plan, state: 'launching' }, stopped)).toBe(true)
  })

  it('honors a terminal workbench only for this team', () => {
    const live = snapshot(worker({}))
    const deletedAt = '2026-10-18T00:10:00.000Z'
    expect(isTeamRunning(plan, { ...live, deletedAt })).toBe(false)
    expect(isTeamRunning(plan, { ...live, native: { state: 'stopped', pendingApprovalIds: [] } })).toBe(false)
    expect(isTeamRunning(plan, { team: { ...live.team, incarnationId: 'old' }, deletedAt })).toBe(true)
  })

  it.each<[TeamRuntimeControl['state'], TeamRuntimeControl['members'][number]['state'], boolean]>([
    ['paused', 'waiting_approval', false],
    ['paused', 'paused', false],
    ['paused', 'unknown', false],
    ['paused', 'idle', true],
    ['paused', 'running', true],
    ['partial', 'waiting_approval', false],
    ['partial', 'start_failed', false],
    ['partial', 'unknown', true],
    ['partial', 'idle', true],
    ['running', 'waiting_approval', true],
    ['running', 'stopped', false],
    ['running', 'completed', false],
    ['running', 'running', true],
    ['pausing', 'paused', true],
    ['resuming', 'paused', true],
  ])('uses %s control with a %s member before a missing or lagging roster', (state, memberState, active) => {
    const control: TeamRuntimeControl = { state, revision: 3, members: [{
      id: 'worker', name: 'Worker', sessionId: 'worker-1', state: memberState,
      runtime: { providerId: 'fixture', modelId: 'model' }, requestIds: memberState === 'waiting_approval' ? ['req'] : [],
      selectable: memberState === 'paused' || memberState === 'start_failed',
    }] }
    expect(isTeamRunning(plan, undefined, control)).toBe(active)
    expect(isTeamRunning(plan, active ? stopped : snapshot(worker({})), control)).toBe(active)
    expect(isTeamRunning({ ...plan, state: 'interrupted' }, undefined, control)).toBe(false)
  })
})

describe('areTeamMembersAllStopped', () => {
  it('ignores the lead and refuses to judge an empty roster', () => {
    expect(areTeamMembersAllStopped(snapshot().team)).toBe(false)
    expect(areTeamMembersAllStopped(undefined)).toBe(false)
  })
})
