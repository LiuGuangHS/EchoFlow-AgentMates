import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as phone from '@/lib/phoneWorkspace'
import { api, ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { teamPlansApi } from '@/api/teamPlans'
import { teamsApi } from '@/api/teams'
import type { TeamWorkbenchSnapshot, TeamWorkbenchTimeline } from '@/types/team'
import { useTeamPlanStore } from './teamPlanStore'
import { useTeamStore } from './teamStore'
import type { TeamPlanRecord } from '../../../src/shared/teamPlan'

vi.mock('@/api/teamPlans', () => ({ teamPlansApi: { get: vi.fn(), save: vi.fn(), act: vi.fn(), control: vi.fn() } }))

function plan(revision = 1): TeamPlanRecord {
  return {
    schemaVersion: 1, planId: 'plan', sessionId: 'session', teamName: 'team', incarnationId: 'incarnation',
    revision, state: 'review_pending', workDir: '/tmp/fixture', createdAt: 1, updatedAt: revision,
    leaderRuntime: { providerId: 'claude-official', modelId: 'leader' },
    members: [{ id: 'member', name: 'Builder', agentType: 'general-purpose', prompt: 'Build', runtime: { providerId: 'first', modelId: 'small' } }],
    tasks: [{ id: 'task', subject: 'Build', ownerId: 'member', dependencies: [] }],
  }
}

async function load() {
  vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: plan() })
  await useTeamPlanStore.getState().refresh('session')
  useTeamPlanStore.getState().beginEdit('session')
}

beforeEach(() => {
  vi.clearAllMocks()
  useTeamPlanStore.setState({ bySession: {} })
})

describe('durable team plan review', () => {
  it.each(['refresh', 'control', 'act'])('%s binds controls to the live frame at dispatch across a same-version roster change', async operation => {
    const store = useTeamPlanStore.getState()
    const running = { ...plan(2), state: 'running' as const }
    const control = { revision: 1, state: 'running' as const, members: [] }
    if (operation !== 'refresh') {
      vi.mocked(teamPlansApi.get).mockResolvedValueOnce(operation === 'act' ? { plan: plan() } : { plan: running, control })
      await store.refresh('session')
    }
    const frame: TeamWorkbenchSnapshot = {
      version: 'same', generatedAt: '2026-12-30T08:00:00Z', tasks: [], messages: [],
      team: { name: 'team', leadSessionId: 'session', incarnationId: 'incarnation', members: [] },
    }
    const read = vi.spyOn(teamsApi, 'getWorkbench').mockResolvedValue({
      ...frame, team: { ...frame.team, members: [{ agentId: 'builder@team', role: 'worker', status: 'idle' }] },
    })
    onTestFinished(() => {
      read.mockRestore()
      useTeamStore.getState().clearTeam()
    })
    useTeamStore.setState({ workbenchesBySession: {
      session: { teamName: 'team', source: 'live', snapshots: [frame], loading: false, error: null },
    } })

    const result = { plan: running, control: { ...control, state: 'paused' as const, revision: 2 } }
    let finish!: (reply: typeof result) => void
    const response = new Promise<typeof result>(resolve => { finish = resolve })
    let pending: Promise<void | boolean>
    if (operation === 'refresh') {
      vi.mocked(teamPlansApi.get).mockReturnValueOnce(response)
      pending = store.refresh('session')
    } else if (operation === 'control') {
      vi.mocked(teamPlansApi.control).mockReturnValueOnce(response)
      pending = store.control('session', 'pause')
    } else {
      vi.mocked(teamPlansApi.act).mockReturnValueOnce(response)
      pending = store.act('session', 'approve')
    }
    await useTeamStore.getState().fetchWorkbench('team')
    const replacement = useTeamStore.getState().workbenchesBySession.session!.snapshots.at(-1)!
    expect(replacement).not.toBe(frame)
    expect(replacement.generatedAt).toBe(frame.generatedAt)
    if (operation === 'refresh') expect(store.refresh('session')).toBe(pending)
    finish(result)
    await pending
    const entry = () => useTeamPlanStore.getState().bySession.session!
    expect(entry().control).toEqual(result.control)
    expect(entry().controlFrame?.deref()).toBe(frame)
    vi.mocked(teamPlansApi.get).mockResolvedValueOnce(result).mockResolvedValueOnce({ plan: running })
    await store.refresh('session')
    expect(entry().controlFrame?.deref()).toBe(replacement)
    await store.refresh('session')
    expect(entry().controlFrame).toBeUndefined()
  })

  it('withholds control frame references for unavailable, historical and native workbenches', async () => {
    const frame: TeamWorkbenchSnapshot = {
      version: 'v1', generatedAt: '2026-12-30T08:00:00Z', tasks: [], messages: [],
      team: { name: 'team', leadSessionId: 'session', incarnationId: 'incarnation', members: [] },
    }
    const live: TeamWorkbenchTimeline = { teamName: 'team', snapshots: [frame], loading: false, error: null }
    const timelines: TeamWorkbenchTimeline[] = [
      { ...live, snapshots: [] }, { ...live, disconnected: true }, { ...live, error: 'offline' },
      { ...live, source: 'archive' }, { ...live, source: 'transcript' },
      { ...live, snapshots: [{ ...frame, deletedAt: frame.generatedAt }] },
      { ...live, snapshots: [{ ...frame, native: { state: 'running', pendingApprovalIds: [] } }] },
    ]
    const result = { plan: { ...plan(), state: 'running' as const }, control: { revision: 1, state: 'paused' as const, members: [] } }
    const { workbenchesBySession } = useTeamStore.getState()
    onTestFinished(() => useTeamStore.setState({ workbenchesBySession }))
    for (const session of timelines) {
      useTeamStore.setState({ workbenchesBySession: { session } })
      vi.mocked(teamPlansApi.get).mockResolvedValueOnce(result)
      await useTeamPlanStore.getState().refresh('session')
      const entry = useTeamPlanStore.getState().bySession.session!
      expect(entry.control).toEqual(result.control)
      expect(entry.controlFrame).toBeUndefined()
    }
  })

  it('clears a temporary plan read error on recovery and preserves a failed action through polling', async () => {
    const store = useTeamPlanStore.getState()
    const result = { plan: { ...plan(), state: 'running' as const }, control: { revision: 1, state: 'running' as const, members: [] } }
    const get = vi.mocked(teamPlansApi.get)
    get.mockResolvedValueOnce(result)
    await store.refresh('session')
    const poll = async () => {
      get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(result)
      await store.refresh('session')
      await store.refresh('session')
    }
    await poll()
    expect(useTeamPlanStore.getState().bySession.session?.error).toBeNull()
    vi.mocked(teamPlansApi.control).mockRejectedValueOnce(new Error('pause failed'))
    expect(await store.control('session', 'pause')).toBe(false)
    await poll()
    expect(useTeamPlanStore.getState().bySession.session?.error).toBe('pause failed')
  })

  it.each(['local', 'LAN', 'public'])('respects Android plan controls on %s and preserves the last roster on failure', async device => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (device === 'local') workspace.projectRoot = '/projects'
    workspace.remote = device === 'public'
    const mock = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    onTestFinished(() => { mock.mockRestore() })
    const store = useTeamPlanStore.getState()
    const interrupted: TeamPlanRecord = {
      ...plan(), state: 'interrupted',
      ...(workspace.remote ? {} : { pendingEnd: { version: 1, requestId: 'ending' } }),
    }
    vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: interrupted })
    await store.refresh('session')
    expect(await store.act('session', 'recover')).toBe(false)
    expect(teamPlansApi.act).not.toHaveBeenCalled()
    const running = { ...plan(2), state: 'running' as const }
    const member = { ...running.members[0]!, sessionId: 'worker', state: 'paused' as const, requestIds: [], selectable: true }
    const control = { revision: 2, state: 'partial' as const, members: [member] }
    vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: running, control }).mockRejectedValueOnce(new Error('offline'))
    await store.refresh('session')
    await store.refresh('session')
    expect(useTeamPlanStore.getState().bySession.session).toMatchObject({ plan: running, control, error: 'offline' })
    if (!workspace.remote) {
      vi.mocked(teamPlansApi.control).mockRejectedValueOnce(new Error('lost reply')).mockRejectedValueOnce(new Error('lost reply'))
    }
    expect(await store.control('session', 'pause')).toBe(false)
    expect(await store.control('session', 'resume', [{ id: member.id, sessionId: member.sessionId }])).toBe(false)
    expect(vi.mocked(teamPlansApi.control).mock.calls.map(call => call[1])).toEqual(workspace.remote ? [] : ['pause', 'resume'])
    expect(useTeamPlanStore.getState().bySession.session).toMatchObject({ plan: running, control, busy: false })
  })

  it.each(['local', 'LAN'])('retries Android team recovery on %s with the same identity and request ID after a lost reply', async device => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (device === 'local') workspace.projectRoot = '/projects'
    const mock = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const { teamPlansApi: wire } = await vi.importActual<typeof import('@/api/teamPlans')>('@/api/teamPlans')
    const post = vi.spyOn(api, 'post').mockRejectedValue(new Error('unexpected request'))
    const send = vi.mocked(teamPlansApi.act).mockImplementation(wire.act)
    onTestFinished(() => {
      send.mockReset()
      post.mockRestore()
      mock.mockRestore()
    })
    const store = useTeamPlanStore.getState()
    const interrupted: TeamPlanRecord = { ...plan(3), teamName: 'Test team', state: 'interrupted' }
    const restored = {
      plan: { ...interrupted, revision: 4, state: 'running' as const },
      control: { revision: 1, state: 'paused' as const, members: [] },
    }
    vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: interrupted })
    await store.refresh('session')
    post.mockRejectedValueOnce(new Error('lost reply')).mockResolvedValueOnce(restored)
    const first = store.act('session', 'recover')
    expect(await store.act('session', 'recover')).toBe(false)
    expect(await first).toBe(false)
    expect(useTeamPlanStore.getState().bySession.session).toMatchObject({ plan: interrupted, busy: false, error: 'lost reply' })
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/teams/Test%20team/plan/recover', {
      sessionId: 'session', planId: 'plan', incarnationId: 'incarnation', expectedRevision: 3, requestId: expect.any(String),
    })
    expect(await store.act('session', 'recover')).toBe(true)
    expect(post.mock.calls[1]).toEqual(post.mock.calls[0])
    expect(useTeamPlanStore.getState().bySession.session).toMatchObject({ ...restored, busy: false, error: null })
    expect(await store.act('session', 'recover')).toBe(false)
    expect(post).toHaveBeenCalledTimes(2)
    expect(teamPlansApi.control).not.toHaveBeenCalled()
  })

  it('rejects Android team recovery for a different lead, a non-interrupted plan or extra feedback', async () => {
    const mock = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    onTestFinished(() => { mock.mockRestore() })
    const store = useTeamPlanStore.getState()
    const interrupted: TeamPlanRecord = { ...plan(), state: 'interrupted' }
    for (const record of [plan(), { ...interrupted, sessionId: 'other' }]) {
      vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: record })
      await store.refresh('session')
      expect(await store.act('session', 'recover')).toBe(false)
    }
    vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: interrupted })
    await store.refresh('session')
    expect(await store.act('session', 'recover', 'extra')).toBe(false)
    expect(teamPlansApi.act).not.toHaveBeenCalled()
  })

  it('keeps the interrupted plan and recovery ID until the paused response matches the requested run', async () => {
    const mock = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    onTestFinished(() => { mock.mockRestore() })
    const store = useTeamPlanStore.getState()
    const interrupted: TeamPlanRecord = { ...plan(5), state: 'interrupted' }
    const running: TeamPlanRecord = { ...interrupted, state: 'running', revision: 6 }
    const paused = { state: 'paused' as const, revision: 1, members: [] }
    vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: interrupted })
    await store.refresh('session')
    const send = vi.mocked(teamPlansApi.act)
    for (const response of [
      { plan: { ...running, incarnationId: 'other' }, control: paused },
      { plan: { ...running, revision: 5 }, control: paused },
      { plan: running },
    ]) {
      send.mockResolvedValueOnce(response)
      expect(await store.act('session', 'recover')).toBe(false)
      expect(useTeamPlanStore.getState().bySession.session).toMatchObject({ plan: interrupted, busy: false, error: expect.any(String) })
    }
    send.mockResolvedValueOnce({ plan: running, control: paused })
    expect(await store.act('session', 'recover')).toBe(true)
    expect(new Set(send.mock.calls.map(call => call[2])).size).toBe(1)
    expect(teamPlansApi.control).not.toHaveBeenCalled()
  })

  it('refreshes a stale Android team recovery without applying it to the replacement run', async () => {
    const mock = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    onTestFinished(() => { mock.mockRestore() })
    const store = useTeamPlanStore.getState()
    const interrupted: TeamPlanRecord = { ...plan(7), state: 'interrupted' }
    const replacement = { ...interrupted, incarnationId: 'replacement' }
    vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: interrupted }).mockResolvedValueOnce({ plan: replacement })
    await store.refresh('session')
    const send = vi.mocked(teamPlansApi.act).mockRejectedValueOnce(new ApiError(409, { message: 'changed' }))
    expect(await store.act('session', 'recover')).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    expect(useTeamPlanStore.getState().bySession.session).toMatchObject({ plan: replacement, error: null, busy: false })
    send.mockRejectedValueOnce(new Error('lost reply'))
    await store.act('session', 'recover')
    expect(send.mock.calls[1]![2]).not.toBe(send.mock.calls[0]![2])
  })

  it('does not reuse an end request for omitted versus explicitly empty feedback', async () => {
    const interrupted = { ...plan(), state: 'interrupted' as const }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: interrupted })
    const store = useTeamPlanStore.getState()
    await store.refresh('session')
    const send = vi.mocked(teamPlansApi.act)
    send.mockRejectedValueOnce(new Error('lost response')).mockResolvedValueOnce({ plan: { ...interrupted, state: 'cancelled' } })
    expect(await store.act('session', 'end')).toBe(false)
    expect(await store.act('session', 'end', '')).toBe(true)
    expect(send.mock.calls[1]![2]).not.toBe(send.mock.calls[0]![2])
  })

  it('posts the original pendingEnd v1 identity and feedback and refuses a stale target', async () => {
    const { teamPlansApi: wire } = await vi.importActual<typeof import('@/api/teamPlans')>('@/api/teamPlans')
    const post = vi.spyOn(api, 'post').mockResolvedValue({})
    const pendingEnd = {
      version: 1, sessionId: 'session', planId: 'plan', incarnationId: 'incarnation',
      expectedRevision: 4, requestId: ' original ', feedback: '',
    }
    const current: TeamPlanRecord = { ...plan(5), state: 'interrupted', pendingEnd }
    try {
      await wire.act(current, 'end', 'new', 'changed')
      expect(post).toHaveBeenCalledExactlyOnceWith('/api/teams/team/plan/end', {
        sessionId: 'session', planId: 'plan', incarnationId: 'incarnation',
        expectedRevision: 4, requestId: 'original', feedback: '',
      })
      for (const change of [{ version: 2 }, { sessionId: 'other' }, { planId: 'old' }, { incarnationId: 'old' },
        { expectedRevision: 3 }, { requestId: ' ' }, { requestId: 'x'.repeat(257) }, { feedback: false }]) {
        expect(() => wire.act({ ...current, pendingEnd: { ...pendingEnd, ...change } }, 'end', 'new')).toThrow()
      }
      expect(post).toHaveBeenCalledTimes(1)
    } finally {
      post.mockRestore()
    }
  })

  it('recovers the original cancel cleanup after a cold read and a failed retry', async () => {
    const pending: TeamPlanRecord = {
      ...plan(5), state: 'cancelled', feedback: 'Original feedback',
      requestHistory: [{
        operation: 'cancel', requestId: 'original', fingerprint: 'a'.repeat(64), committedAt: 1,
        revision: 5, state: 'cancelled', cleanupStage: 'pending',
      }],
    }
    const store = useTeamPlanStore.getState()
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: pending })
    await store.refresh('session')
    expect(teamPlansApi.act).not.toHaveBeenCalled()
    vi.mocked(teamPlansApi.act).mockRejectedValueOnce(new Error('cleanup failed'))
      .mockResolvedValueOnce({ plan: { ...pending, requestHistory: [] } })
    const retry = store.act('session', 'cancel')
    expect(await store.act('session', 'cancel')).toBe(false)
    expect(await retry).toBe(false)
    expect(useTeamPlanStore.getState().bySession.session).toMatchObject({
      busy: false, loading: false, error: 'cleanup failed', plan: pending,
    })
    expect(await store.act('session', 'cancel')).toBe(true)
    expect(teamPlansApi.act).toHaveBeenCalledTimes(2)
    for (const call of vi.mocked(teamPlansApi.act).mock.calls) {
      expect(call).toEqual([{ ...pending, revision: 4 }, 'cancel', 'original', pending.feedback])
    }
    expect(useTeamPlanStore.getState().bySession.session?.error).toBeNull()
    expect(await store.act('session', 'cancel')).toBe(false)
  })

  it('refuses old, completed and unconfirmed cleanup receipts and releases errors on replacement', async () => {
    const store = useTeamPlanStore.getState()
    const receipt = {
      operation: 'cancel', requestId: 'old', fingerprint: 'a'.repeat(64), committedAt: 1,
      revision: 2, state: 'cancelled', cleanupStage: 'pending',
    } as const
    const pending: TeamPlanRecord = { ...plan(2), state: 'cancelled', requestHistory: [receipt] }
    for (const change of [{ revision: 1 }, { cleanupStage: undefined }, { cleanupStage: 'stopping' }, { operation: 'return' }] as const) {
      const current = { ...pending, requestHistory: [{ ...receipt, ...change }] }
      vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: current })
      await store.refresh('session')
      expect(await store.act('session', 'cancel')).toBe(false)
    }
    expect(teamPlansApi.act).not.toHaveBeenCalled()
    vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: pending })
    await store.refresh('session')
    const replacement = { ...plan(), planId: 'replacement', incarnationId: 'next' }
    vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: replacement })
    vi.mocked(teamPlansApi.act).mockRejectedValueOnce(new ApiError(409, { message: 'old run' }))
    expect(await store.act('session', 'cancel')).toBe(false)
    expect(useTeamPlanStore.getState().bySession.session).toMatchObject({ plan: replacement, error: null })
    expect(teamPlansApi.act).toHaveBeenCalledTimes(1)
  })

  it('reuses the request after a lost response only for identical feedback', async () => {
    await load()
    const act = useTeamPlanStore.getState().act
    const send = vi.mocked(teamPlansApi.act)
    send.mockRejectedValueOnce(new Error('lost response')).mockRejectedValueOnce(new Error('lost response'))
    send.mockResolvedValueOnce({ plan: { ...plan(2), state: 'draft' } })
    expect(await act('session', 'return', 'revise')).toBe(false)
    expect(await act('session', 'return', 'revise')).toBe(false)
    expect(await act('session', 'return', 'replace')).toBe(true)
    const ids = send.mock.calls.map(call => call[2])
    expect(ids[1]).toBe(ids[0])
    expect(ids[2]).not.toBe(ids[0])
  })

  it('freezes the submitted selection, scopes retries to model and member, and blocks pending approvals', async () => {
    const running = { ...plan(), state: 'running' as const }
    const member = { ...running.members[0]!, sessionId: 'child', state: 'start_failed' as const, requestIds: [], selectable: true }
    const control = { state: 'paused' as const, revision: 2, members: [
      member, { ...member, id: 'approval', sessionId: 'held', state: 'waiting_approval' as const, selectable: false, requestIds: ['req'] },
    ] }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: running, control })
    const state = useTeamPlanStore.getState()
    await state.refresh('session')
    expect(await state.control('session', 'resume', [{ id: 'approval', sessionId: 'held' }])).toBe(false)
    expect(teamPlansApi.control).not.toHaveBeenCalled()
    const selected = [{ id: 'member', sessionId: 'child', runtime: { providerId: 'first', modelId: 'initial' } }]
    vi.mocked(teamPlansApi.control).mockRejectedValue(new Error('lost response'))
    const first = state.control('session', 'resume', selected)
    selected[0]!.runtime.modelId = 'changed'
    expect(await first).toBe(false)
    await state.control('session', 'resume', selected)
    await state.control('session', 'resume', selected)
    const calls = vi.mocked(teamPlansApi.control).mock.calls
    expect(calls[0]?.[4]?.[0]?.runtime?.modelId).toBe('initial')
    expect(calls[0]?.[3]).not.toBe(calls[1]?.[3])
    expect(calls[1]?.[3]).toBe(calls[2]?.[3])
    expect(useTeamPlanStore.getState().bySession.session?.plan).toEqual(running)
  })
  it('recovers a plan after cold start and keeps edits scoped to their session', async () => {
    await load()
    const edited = { ...plan().members[0]!, runtime: { providerId: 'second', modelId: 'large' } }
    useTeamPlanStore.getState().edit('session', { members: [edited] })
    await useTeamPlanStore.getState().refresh('other')
    expect(useTeamPlanStore.getState().bySession.session!.draft?.members[0]!.runtime.providerId).toBe('second')
    expect(useTeamPlanStore.getState().bySession.other!.draft).toBeUndefined()
    expect(teamPlansApi.save).not.toHaveBeenCalled()
  })

  it('preserves unsaved edits on a revision conflict and requires explicit reapplication', async () => {
    await load()
    useTeamPlanStore.getState().edit('session', { members: [{ ...plan().members[0]!, runtime: { providerId: 'my-provider', modelId: 'my-model' } }] })
    vi.mocked(teamPlansApi.save).mockRejectedValue(new ApiError(409, { message: 'Revision conflict' }))
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: plan(2) })
    expect(await useTeamPlanStore.getState().save('session')).toBe(false)
    let entry = useTeamPlanStore.getState().bySession.session!
    expect(entry.conflict).toBe(true)
    expect(entry.draft?.members[0]!.runtime.modelId).toBe('my-model')
    expect(await useTeamPlanStore.getState().act('session', 'approve')).toBe(false)
    expect(teamPlansApi.act).not.toHaveBeenCalled()
    useTeamPlanStore.getState().reapply('session')
    entry = useTeamPlanStore.getState().bySession.session!
    expect(entry.conflict).toBe(false)
    expect(entry.draft?.revision).toBe(2)
    expect(entry.draft?.members[0]!.runtime.modelId).toBe('my-model')
  })

  it.each(['launching', 'running'] as const)('retires conflicting edits when another window reaches %s', async state => {
    await load()
    const store = useTeamPlanStore.getState()
    const edits = { members: [{ ...plan().members[0]!, runtime: { providerId: 'local', modelId: 'unsaved' } }] }
    store.edit('session', edits)
    vi.mocked(teamPlansApi.save).mockRejectedValueOnce(new ApiError(409, { message: 'Revision conflict' }))
    vi.mocked(teamPlansApi.get).mockResolvedValueOnce({ plan: plan(2) })
    expect(await store.save('session')).toBe(false)
    expect(useTeamPlanStore.getState().bySession.session!.conflict).toBe(true)

    const approved = { ...plan(3), state }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: approved })
    await store.refresh('session')
    const entry = useTeamPlanStore.getState().bySession.session!
    expect(entry.conflict).toBe(false)
    expect(entry.error).toBeNull()
    expect(entry.draft).toBeUndefined()

    store.reapply('session')
    store.beginEdit('session')
    store.edit('session', edits)
    expect(await store.save('session')).toBe(false)
    expect(await store.act('session', 'approve')).toBe(false)
    expect(teamPlansApi.save).toHaveBeenCalledTimes(1)
    expect(teamPlansApi.save).toHaveBeenCalledWith(plan(), expect.objectContaining(edits))
    expect(teamPlansApi.act).not.toHaveBeenCalled()
    expect(useTeamPlanStore.getState().bySession.session!.draft).toBeUndefined()
  })

  it('saves selected runtimes before approval and uses the saved revision', async () => {
    await load()
    const members = [{ ...plan().members[0]!, runtime: { providerId: 'second', modelId: 'large' } }]
    useTeamPlanStore.getState().edit('session', { members })
    vi.mocked(teamPlansApi.save).mockResolvedValue({ plan: { ...plan(2), members } })
    vi.mocked(teamPlansApi.act).mockResolvedValue({ plan: { ...plan(3), state: 'launching', members } })
    expect(await useTeamPlanStore.getState().act('session', 'approve')).toBe(true)
    expect(vi.mocked(teamPlansApi.act).mock.calls[0]![0].revision).toBe(2)
    expect(vi.mocked(teamPlansApi.act).mock.calls[0]![0].members[0]!.runtime.providerId).toBe('second')
    expect(useTeamPlanStore.getState().bySession.session!.plan?.state).toBe('launching')
    expect(useTeamPlanStore.getState().bySession.session!.draft).toBeUndefined()
  })

  it('keeps the replacement poll independent of an older read for the same session', async () => {
    const store = useTeamPlanStore.getState()
    let finishOld!: (reply: { plan: TeamPlanRecord }) => void
    let finishNew!: (reply: { plan: TeamPlanRecord }) => void
    vi.mocked(teamPlansApi.get)
      .mockReturnValueOnce(new Promise(resolve => { finishOld = resolve }))
      .mockReturnValueOnce(new Promise(resolve => { finishNew = resolve }))
    const old = store.refresh('session')
    endConnection()
    const current = store.refresh('session')
    finishOld({ plan: plan(10) })
    await old
    const beforeCurrent = useTeamPlanStore.getState().bySession.session?.plan
    const joined = store.refresh('session')
    finishNew({ plan: plan(2) })
    await Promise.all([current, joined])
    expect(beforeCurrent).toBeNull()
    expect(joined).toBe(current)
    expect(useTeamPlanStore.getState().bySession.session?.plan).toEqual(plan(2))
    expect(teamPlansApi.get).toHaveBeenCalledTimes(2)
  })

  it('does not refresh or report a late conflict against a replacement connection', async () => {
    await load()
    const store = useTeamPlanStore.getState()
    let fail!: (error: ApiError) => void
    vi.mocked(teamPlansApi.act).mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject }))
    const action = store.act('session', 'return', 'Revise')
    endConnection()
    await store.refresh('session')
    fail(new ApiError(409, { message: 'Old conflict' }))
    expect(await action).toBe(false)
    expect(teamPlansApi.get).toHaveBeenCalledTimes(2)
    expect(useTeamPlanStore.getState().bySession.session).toMatchObject({ plan: plan(), busy: false, error: null })
  })

  it('does not let an older read overwrite a successful save', async () => {
    await load()
    let resolveRead!: (result: { plan: TeamPlanRecord }) => void
    vi.mocked(teamPlansApi.get).mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve }))
    const read = useTeamPlanStore.getState().refresh('session')
    useTeamPlanStore.getState().edit('session', { members: [{ ...plan().members[0]!, prompt: 'Edited' }] })
    vi.mocked(teamPlansApi.save).mockResolvedValue({ plan: plan(2) })
    await useTeamPlanStore.getState().save('session')
    resolveRead({ plan: plan() })
    await read
    expect(useTeamPlanStore.getState().bySession.session!.plan?.revision).toBe(2)
  })

  it('never reapplies old edits to a different plan with the same team name', async () => {
    await load()
    useTeamPlanStore.getState().edit('session', { members: [{ ...plan().members[0]!, prompt: 'Old plan' }] })
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: { ...plan(2), planId: 'new-plan' } })
    await useTeamPlanStore.getState().refresh('session')
    useTeamPlanStore.getState().reapply('session')
    expect(useTeamPlanStore.getState().bySession.session!.conflict).toBe(true)
    expect(await useTeamPlanStore.getState().act('session', 'approve')).toBe(false)
  })
  it('reapplies only human-edited fields while preserving the latest instructions and other member models', async () => {
    await load()
    const original = plan().members[0]!
    useTeamPlanStore.getState().edit('session', { members: [{ ...original, runtime: { providerId: 'human', modelId: 'selected' } }] })
    const latest = {
      ...plan(2),
      members: [{ ...original, prompt: 'Revised responsibility from leader', agentType: 'new-preset' }],
      tasks: [{ ...plan().tasks[0]!, subject: 'Revised task', ownerId: 'new-owner' }],
    }
    vi.mocked(teamPlansApi.get).mockResolvedValue({ plan: latest })
    await useTeamPlanStore.getState().refresh('session')
    useTeamPlanStore.getState().reapply('session')
    const draft = useTeamPlanStore.getState().bySession.session!.draft!
    expect(draft.members[0]).toMatchObject({ prompt: 'Revised responsibility from leader', agentType: 'new-preset', runtime: { providerId: 'human', modelId: 'selected' } })
    expect(draft.tasks[0]).toMatchObject({ subject: 'Revised task', ownerId: 'new-owner' })
  })

  it.each(['save', 'approve'] as const)('invalidates an older poll started while %s is in flight', async action => {
    await load()
    let finishMutation!: (value: { plan: TeamPlanRecord }) => void
    const mutation = new Promise<{ plan: TeamPlanRecord }>(resolve => { finishMutation = resolve })
    if (action === 'save') {
      useTeamPlanStore.getState().edit('session', { members: [{ ...plan().members[0]!, runtime: { providerId: 'new', modelId: 'new' } }] })
      vi.mocked(teamPlansApi.save).mockReturnValueOnce(mutation)
    } else {
      vi.mocked(teamPlansApi.act).mockReturnValueOnce(mutation)
    }
    const commit = action === 'save' ? useTeamPlanStore.getState().save('session') : useTeamPlanStore.getState().act('session', 'approve')
    let finishRead!: (value: { plan: TeamPlanRecord }) => void
    vi.mocked(teamPlansApi.get).mockReturnValueOnce(new Promise(resolve => { finishRead = resolve }))
    const poll = useTeamPlanStore.getState().refresh('session')
    finishMutation({ plan: { ...plan(2), state: action === 'save' ? 'review_pending' : 'launching' } })
    await commit
    finishRead({ plan: plan() })
    await poll
    expect(useTeamPlanStore.getState().bySession.session!.plan?.revision).toBe(2)
    expect(useTeamPlanStore.getState().bySession.session!.plan?.state).toBe(action === 'save' ? 'review_pending' : 'launching')
  })

})
