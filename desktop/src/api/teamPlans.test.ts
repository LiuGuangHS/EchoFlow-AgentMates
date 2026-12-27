import { describe, expect, it, vi } from 'vitest'
import { api } from '@/api/client'
import { teamPlansApi } from './teamPlans'
import type { TeamPlanRecord } from '../../../src/shared/teamPlan'

vi.mock('@/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(), post: vi.fn() } }))

describe('team plan wire contract', () => {
  it('reuses the durable end request after reload but never for a replacement team', () => {
    const pendingEnd = { version: 1, sessionId: 's', planId: 'p', incarnationId: 'original', expectedRevision: 3, requestId: 'first' }
    const plan = { ...pendingEnd, teamName: 'team', revision: 4, pendingEnd } as unknown as TeamPlanRecord
    teamPlansApi.act(plan, 'end', 'second')
    expect(api.post).toHaveBeenCalledWith('/api/teams/team/plan/end', {
      sessionId: 's', planId: 'p', incarnationId: 'original', expectedRevision: 3, requestId: 'first',
    })
    expect(() => teamPlansApi.act({ ...plan, incarnationId: 'new' }, 'end', 'third')).toThrow()
  })

  it('keeps the original cleanup feedback and refuses an invalid pending request before sending', () => {
    const pendingEnd = { version: 1, sessionId: 's', planId: 'p', incarnationId: 'original', expectedRevision: 3, requestId: ' first ', feedback: '' }
    const plan = { ...pendingEnd, teamName: 'team', revision: 4, pendingEnd } as unknown as TeamPlanRecord
    vi.mocked(api.post).mockClear()
    for (const requestId of [' ', 'x'.repeat(257)]) {
      expect(() => teamPlansApi.act({ ...plan, pendingEnd: { ...pendingEnd, requestId } }, 'end', 'new')).toThrow()
    }
    expect(api.post).not.toHaveBeenCalled()
    teamPlansApi.act(plan, 'end', 'new', 'not original')
    expect(api.post).toHaveBeenCalledWith('/api/teams/team/plan/end', {
      sessionId: 's', planId: 'p', incarnationId: 'original', expectedRevision: 3, requestId: 'first', feedback: '',
    })
  })

  it('sends only approved editable fields and full revision identity', () => {
    const plan = {
      teamName: 'team / one', sessionId: 'session', planId: 'plan', incarnationId: 'incarnation', revision: 7, members: [], tasks: [],
    } as unknown as TeamPlanRecord
    teamPlansApi.save(plan, {
      members: [{ id: 'one', name: 'One', agentType: 'reviewer', prompt: 'Do not send prompt', runtime: { providerId: 'provider', modelId: 'model' }, agentSnapshot: { systemPrompt: 'Do not send snapshot' } }],
      tasks: [{ id: 'task', subject: 'Do not send subject', dependencies: ['other'], ownerId: 'one' }],
    })
    expect(api.patch).toHaveBeenCalledWith('/api/teams/team%20%2F%20one/plan', {
      sessionId: 'session', planId: 'plan', incarnationId: 'incarnation', expectedRevision: 7,
      members: [{ id: 'one', agentType: 'reviewer', runtime: { providerId: 'provider', modelId: 'model' } }],
      tasks: [{ id: 'task', ownerId: 'one' }],
    })
  })

  it('omits unchanged runtimes so preset edits do not become human model overrides', () => {
    vi.mocked(api.patch).mockClear()
    const member = { id: 'one', name: 'One', agentType: 'engineer', prompt: 'Implement', runtime: { providerId: 'provider', modelId: 'balanced' } }
    const plan = { teamName: 'team', sessionId: 'session', planId: 'plan', incarnationId: 'incarnation', revision: 7, members: [member], tasks: [] } as unknown as TeamPlanRecord
    teamPlansApi.save(plan, { members: [{ ...member, agentType: 'reviewer' }], tasks: [] })
    expect(vi.mocked(api.patch).mock.calls[0]![1]).toMatchObject({ members: [{ id: 'one', agentType: 'reviewer' }] })
    expect((vi.mocked(api.patch).mock.calls[0]![1] as { members: unknown[] }).members).toEqual([{ id: 'one', agentType: 'reviewer' }])
  })

  it('sends an effort-only change as a human runtime choice', () => {
    vi.mocked(api.patch).mockClear()
    const member = { id: 'one', name: 'One', agentType: 'engineer', prompt: 'Implement', runtime: { providerId: 'provider', modelId: 'balanced' } }
    const plan = { teamName: 'team', sessionId: 'session', planId: 'plan', incarnationId: 'incarnation', revision: 7, members: [member], tasks: [] } as unknown as TeamPlanRecord
    teamPlansApi.save(plan, { members: [{ ...member, runtime: { ...member.runtime, effortLevel: 'max' } }], tasks: [] })
    expect((vi.mocked(api.patch).mock.calls[0]![1] as { members: unknown[] }).members).toEqual([
      { id: 'one', runtime: { providerId: 'provider', modelId: 'balanced', effortLevel: 'max' } },
    ])
  })

  it('scopes reads to the requested session and includes idempotency on actions', () => {
    teamPlansApi.get('session/one')
    expect(api.get).toHaveBeenCalledWith('/api/teams/session/session%2Fone/plan')
    teamPlansApi.act({ teamName: 'team', sessionId: 'session', planId: 'plan', incarnationId: 'incarnation', revision: 2 } as TeamPlanRecord, 'approve', 'request')
    expect(api.post).toHaveBeenCalledWith('/api/teams/team/plan/approve', {
      sessionId: 'session', planId: 'plan', incarnationId: 'incarnation', expectedRevision: 2, requestId: 'request',
    })
  })
})
