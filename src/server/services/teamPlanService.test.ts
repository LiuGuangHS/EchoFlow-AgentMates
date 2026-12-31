import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TeamPlanService } from './teamPlanService.js'
import { approveTeamPlan, ensureTeamDraft, readTeamPlan, replaceTeamPlan, stageMember, submitTeamPlan } from '../../utils/swarm/teamPlanStore.js'
import * as teamPlanStore from '../../utils/swarm/teamPlanStore.js'
import { readTeamFile, writeTeamFileAsync } from '../../utils/swarm/teamHelpers.js'
import type { TeamPlanRecord } from '../../shared/teamPlan.js'
const saved = { home: process.env.HOME, config: process.env.CLAUDE_CONFIG_DIR }
let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'team-plan-service-'))
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = root
  await writeTeamFileAsync('review', { name: 'review', createdAt: 1, leadAgentId: 'lead', leadSessionId: 'session', members: [] })
})
afterEach(async () => {
  if (saved.home === undefined) delete process.env.HOME
  else process.env.HOME = saved.home
  if (saved.config === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = saved.config
  await rm(root, { recursive: true, force: true })
})
const identity = (plan: TeamPlanRecord, requestId = 'request') => ({ planId: plan.planId, sessionId: plan.sessionId, incarnationId: plan.incarnationId, expectedRevision: plan.revision, requestId })
async function ready() {
  const runtime = { providerId: 'fake', modelId: 'fixture' }
  await ensureTeamDraft('review', 'session', runtime)
  const plan = await stageMember('review', { id: 'worker', name: 'Worker', agentType: 'general-purpose', prompt: 'fixture', runtime })
  const complete = await replaceTeamPlan('review', identity(plan), { tasks: [{ id: 't1', subject: 'fixture task', ownerId: 'worker', dependencies: [] }] })
  return submitTeamPlan('review', identity(complete))
}
async function settle(state: string) {
  for (let i = 0; i < 100; i++) {
    const plan = await readTeamPlan('review')
    if (plan?.state === state) return plan
    await Bun.sleep(5)
  }
  throw new Error(`Plan did not reach ${state}`)
}
test('approval launches once and returns frozen selected runtime to executor', async () => {
  let calls = 0
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const service = new TeamPlanService({ validate: async plan => plan, launch: async plan => {
    calls++
    expect(plan.approvedSnapshot?.members[0]?.runtime.modelId).toBe('fixture')
    await barrier
    return { memberIds: { worker: 'child-1' } }
  }, stop: async () => {} })
  const plan = await ready()
  expect((await service.approve('review', identity(plan))).state).toBe('launching')
  await service.approve('review', identity(plan))
  expect(calls).toBe(1)
  release()
  expect((await settle('running')).launch?.memberIds).toEqual({ worker: 'child-1' })
})
test.each(['replacement', 'edit', 'same request', 'other request'])('approval rechecks %s after validation before waking the lead', async change => {
  const plan = await ready()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const starts: string[] = []
  const service = new TeamPlanService({
    validate: async item => {
      entered.resolve()
      await release.promise
      return item
    },
    launch: async () => { starts.push('member'); return { memberIds: {} } },
    stop: async () => {},
  })
  const approval = service.approve('review', identity(plan), { startLeader: async id => { starts.push(id) } })
  try {
    await Promise.race([entered.promise, approval])
    if (change === 'replacement') {
      await writeTeamFileAsync('review', { name: 'review', createdAt: 2, leadAgentId: 'lead', leadSessionId: plan.sessionId, members: [] })
      expect((await ready()).planId).not.toBe(plan.planId)
    } else if (change === 'edit') {
      await replaceTeamPlan('review', identity(plan), { tasks: [{ ...plan.tasks[0]!, subject: 'Revised' }] }, { preserveReview: true })
    } else {
      await approveTeamPlan('review', identity(plan), change === 'same request' ? ' request ' : 'other', plan)
    }
    const winner = await readTeamPlan('review')
    if (!winner) throw new Error(`Expected a persisted team plan after ${change}`)
    release.resolve()
    if (change === 'same request') expect(await approval).toEqual(winner)
    else await expect(approval).rejects.toMatchObject({ status: 409 })
    expect(await readTeamPlan('review')).toEqual(winner)
    expect(starts).toEqual([])
  } finally {
    release.resolve()
    await approval.catch(() => {})
  }
})

test('retry cannot reuse a prior action id to wake the lead on a new review', async () => {
  const plan = await ready()
  const service = new TeamPlanService({
    validate: async item => item,
    launch: async () => { throw new Error('worker failed before release') },
    stop: async () => {},
  })
  await service.approve('review', identity(plan))
  const failed = await settle('launch_failed')
  const pending = await service.action('review', 'retry', identity(failed, 'retry'))
  const starts: string[] = []
  for (const id of [' request ', 'retry']) {
    await expect(service.approve('review', identity(pending, id), {
      startLeader: async sessionId => { starts.push(sessionId) },
    })).rejects.toThrow('conflicts with an earlier request')
  }
  expect(await readTeamPlan('review')).toEqual(pending)
  expect(starts).toEqual([])
})

test.each(['poll', 'replay then poll'])('a plan read while the approval is committing does not orphan the launch: %s', async order => {
  let launches = 0
  const service = new TeamPlanService({ validate: async item => item, launch: async () => {
    launches++
    return { memberIds: { worker: 'child-1' } }
  }, stop: async () => {} })
  const plan = await ready()
  const commit = teamPlanStore.approveTeamPlan
  // The UI polls the plan while the approval runs: this read lands after the
  // plan already says `launching` but before the launch is registered.
  const approval = spyOn(teamPlanStore, 'approveTeamPlan').mockImplementation(async (...args: Parameters<typeof commit>) => {
    const result = await commit(...args)
    if (order === 'replay then poll' && result.committed) {
      expect(await service.approve('review', identity(plan, ' request '))).toEqual(result.plan)
    }
    expect((await service.getForSession('session'))?.state).toBe('launching')
    return result
  })
  try {
    expect((await service.approve('review', identity(plan))).state).toBe('launching')
  } finally {
    approval.mockRestore()
  }
  expect((await settle('running')).launch?.memberIds).toEqual({ worker: 'child-1' })
  expect(launches).toBe(1)
})
test('a lost running-state commit after launch cannot make accepted work retryable', async () => {
  const plan = await ready()
  const service = new TeamPlanService({
    validate: async item => item,
    launch: async () => ({ memberIds: { worker: 'accepted' } }),
    stop: async () => {},
  })
  const commit = spyOn(teamPlanStore, 'mutateTeamPlan').mockRejectedValueOnce(new Error('lost running commit'))
  try {
    await service.approve('review', identity(plan))
    while (service.hasActiveOperations()) await Bun.sleep(5)
    const current = await readTeamPlan('review')
    expect(current?.state).toBe('interrupted')
    await expect(service.action('review', 'retry', identity(current!, 'retry'))).rejects.toThrow('Only failed launches')
  } finally { commit.mockRestore() }
})
test('a failed launch with unconfirmed worker exit cannot return to approval', async () => {
  const plan = await ready()
  const service = new TeamPlanService({
    validate: async item => item,
    launch: async () => { throw new Error('failed during startup') },
    stop: async () => { throw new Error('worker exit unconfirmed') },
  })
  await service.approve('review', identity(plan))
  while (service.hasActiveOperations()) await Bun.sleep(5)
  const current = (await readTeamPlan('review'))!
  expect(current.state).toBe('interrupted')
  expect(current.launch?.error).toContain('worker exit unconfirmed')
  await expect(service.action('review', 'retry', identity(current, 'retry'))).rejects.toThrow('Only failed launches')
})
test('validation failure starts no process; launch failure requires explicit review retry', async () => {
  let calls = 0
  const plan = await ready()
  const invalid = new TeamPlanService({ validate: async () => { throw new Error('missing model') }, launch: async () => { calls++; return { memberIds: {} } }, stop: async () => {} })
  await expect(invalid.approve('review', identity(plan))).rejects.toThrow('missing model')
  expect(calls).toBe(0)
  expect((await readTeamPlan('review'))?.state).toBe('review_pending')
  const service = new TeamPlanService({ validate: async item => item, launch: async () => { throw new Error('fixture launch failed') }, stop: async () => {} })
  await service.approve('review', identity(plan))
  const failed = await settle('launch_failed')
  expect(failed.launch?.error).toBe('fixture launch failed')
  expect((await service.action('review', 'retry', identity(failed, 'retry'))).state).toBe('review_pending')
})
test('approving after an app restart starts the disconnected lead before launching', async () => {
  // The real launch refuses a lead without a process ("Team leader must be
  // connected before launching"); after a restart nothing had started it.
  let leaderConnected = false
  const started: string[] = []
  const service = new TeamPlanService({ validate: async item => item, launch: async () => {
    if (!leaderConnected) throw new Error('Team leader must be connected before launching')
    return { memberIds: { worker: 'child-1' } }
  }, stop: async () => {} })
  const startLeader = async (sessionId: string) => { started.push(sessionId); leaderConnected = true }
  const plan = await ready()
  expect((await service.approve('review', identity(plan), { startLeader })).state).toBe('launching')
  expect((await settle('running')).launch?.memberIds).toEqual({ worker: 'child-1' })
  // A replayed approval is already launching: it starts no second lead.
  await service.approve('review', identity(plan, ' request '), { startLeader })
  expect(started).toEqual(['session'])
})
test('a lead that cannot start leaves the plan reviewable and launches nothing', async () => {
  let launches = 0
  const service = new TeamPlanService({ validate: async item => item, launch: async () => { launches++; return { memberIds: {} } }, stop: async () => {} })
  const plan = await ready()
  await expect(service.approve('review', identity(plan), { startLeader: async () => { throw new Error('CLI runtime crashed during startup (code 3)') } }))
    .rejects.toThrow('Team leader could not start: CLI runtime crashed during startup (code 3)')
  expect(launches).toBe(0)
  const pending = await readTeamPlan('review')
  expect(pending?.state).toBe('review_pending')
  // Once the lead can start, the same reviewed plan approves without a retry step.
  expect((await service.approve('review', identity(pending!), { startLeader: async () => {} })).state).toBe('launching')
  await settle('running')
  expect(launches).toBe(1)
})
test('cold server observes durable pending launch as interrupted instead of replaying', async () => {
  const plan = await ready()
  await approveTeamPlan('review', identity(plan), 'request', plan)
  const service = new TeamPlanService({ validate: async item => item, launch: async () => { throw new Error('must never launch') }, stop: async () => {} })
  expect((await service.getForSession('session'))?.state).toBe('interrupted')
})
test('a launch cut off before any member started fails like any launch and can be approved again', async () => {
  const plan = await ready()
  await approveTeamPlan('review', identity(plan), 'request', plan)
  const reclaimed: string[] = []
  const cold = new TeamPlanService({
    validate: async item => item, launch: async () => { throw new Error('must never launch') }, stop: async () => {},
    reclaimUnstarted: async item => { reclaimed.push(item.planId); return true },
  })
  const failed = await cold.getForSession('session')
  expect(failed?.state).toBe('launch_failed')
  expect(failed?.launch?.error).toContain('before any member started')
  expect(reclaimed).toEqual([plan.planId])
  // Nothing replays by itself; the user's retry goes back to review.
  expect((await cold.action('review', 'retry', identity(failed!, 'retry'))).state).toBe('review_pending')

  // One that may have started a member stays interrupted.
  const started = await readTeamPlan('review')
  await approveTeamPlan('review', identity(started!), 'second-request', started!)
  const maybeStarted = new TeamPlanService({
    validate: async item => item, launch: async () => { throw new Error('must never launch') }, stop: async () => {},
    reclaimUnstarted: async () => false,
  })
  expect((await maybeStarted.getForSession('session'))?.state).toBe('interrupted')
})

test('UI update only edits allocation, freezes catalog preset and marks human route', async () => {
  const plan = await ready()
  const withCatalog = await replaceTeamPlan('review', identity(plan), { agentCatalog: { specialist: { systemPrompt: 'specialist system', tools: ['Read'] } } })
  const service = new TeamPlanService({ validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {} })
  const edited = await service.update('review', identity(withCatalog), { members: [{ id: 'worker', agentType: 'specialist', runtime: { providerId: 'cheap', modelId: 'economy' } }] })
  expect(edited.members[0]?.agentSnapshot?.systemPrompt).toBe('specialist system')
  expect(edited.members[0]?.prompt).toBe('fixture')
  expect(edited.members[0]?.runtimeSource).toBe('human')
  const { teamPlanPatchRequestSchema } = await import('./teamPlanService.js')
  expect(teamPlanPatchRequestSchema.safeParse({ ...identity(plan), requestId: undefined, members: [{ id: 'worker', prompt: 'injected' }] }).success).toBe(false)
  expect(teamPlanPatchRequestSchema.safeParse({ ...identity(plan), leaderRuntime: { providerId: 'other', modelId: 'other' } }).success).toBe(false)
})
test('return and cancel send trusted leader control exactly once per revision', async () => {
  const controls: string[] = []
  const service = new TeamPlanService({ validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {}, notifyLeader: async (_plan, kind) => { controls.push(kind) } })
  const plan = await ready()
  const returnAction = { ...identity(plan), feedback: 'Use economy model' }
  const returned = await service.action('review', 'return', returnAction)
  expect(returned.feedback).toBe('Use economy model')
  await expect(service.action('review', 'return', identity(plan))).rejects.toThrow('conflicts')
  expect((await service.action('review', 'return', returnAction)).revision).toBe(returned.revision)
  const cancelAction = identity(returned, 'cancel')
  await service.action('review', 'cancel', cancelAction)
  expect((await service.action('review', 'cancel', cancelAction)).revision).toBe(returned.revision + 1)
  expect(controls).toEqual(['returned', 'cancelled'])
})

test('a failed launch can be cancelled, which removes a team no member joined', async () => {
  const notices: string[] = []
  const ended: Array<{ planId: string; options?: { unlessStarted?: boolean } }> = []
  const service = new TeamPlanService({
    validate: async item => item, launch: async () => { throw new Error('CLI session exited before the control request completed') }, stop: async () => {},
    end: async (plan, options) => { ended.push({ planId: plan.planId, options }); return true },
    notifyLeader: async (_plan, kind) => { notices.push(kind) },
  })
  await service.approve('review', identity(await ready()))
  const failed = await settle('launch_failed')
  expect((await service.action('review', 'cancel', identity(failed, 'cancel'))).state).toBe('cancelled')
  expect(ended).toEqual([{ planId: failed.planId, options: { unlessStarted: true } }])
  expect(notices).toEqual(['removed'])
})

test('interrupted end reserves one normalized receipt and rejects conflicting requests before cleanup', async () => {
  let attempts = 0
  const notices: string[] = []
  const runtime = {
    validate: async (item: TeamPlanRecord) => item,
    launch: async () => { throw Object.assign(new Error('interrupted'), { executionStarted: true }) },
    stop: async () => {},
    end: async () => ++attempts === 2,
    notifyLeader: async (_plan: TeamPlanRecord, kind: string) => { notices.push(kind) },
  }
  const service = new TeamPlanService(runtime)
  await service.approve('review', identity(await ready(), 'approved'))
  const interrupted = await settle('interrupted')
  const action = { ...identity(interrupted, 'finish'), feedback: 'original' }
  await expect(service.action('review', 'end', { ...action, requestId: ' approved ' })).rejects.toMatchObject({ status: 409 })
  await expect(service.action('review', 'end', { ...action, requestId: ' ' })).rejects.toMatchObject({ status: 400 })
  expect(await readTeamPlan('review')).toEqual(interrupted)
  expect(attempts).toBe(0)
  await expect(service.action('review', 'end', { ...action, requestId: ' finish ' })).rejects.toThrow('not confirmed')
  const pending = (await readTeamPlan('review'))!
  expect(pending).toMatchObject({
    state: 'interrupted', revision: interrupted.revision + 1, pendingEnd: { ...action, version: 1 },
    requestHistory: [{ operation: 'approve' }, {
      requestId: 'finish', operation: 'end', state: 'interrupted', revision: interrupted.revision + 1,
    }],
  })
  expect(notices).toEqual([])
  const cold = new TeamPlanService(runtime)
  for (const change of [{ feedback: 'changed' }, { requestId: 'other' }, { expectedRevision: pending.revision }]) {
    await expect(cold.action('review', 'end', { ...action, ...change })).rejects.toMatchObject({ status: 409 })
  }
  await expect(cold.action('review', 'cancel', identity(pending, 'finish'))).rejects.toThrow('conflicts')
  expect(await readTeamPlan('review')).toEqual(pending)
  const result = await cold.action('review', 'end', action)
  expect(result.state).toBe('cancelled')
  expect(result.revision).toBe(pending.revision)
  expect(result.requestHistory).toEqual(pending.requestHistory)
  expect(attempts).toBe(2)
  expect(notices).toEqual(['ended'])
})

test('interrupted end replays a mainline cancelled receipt without repeating cleanup or notification', async () => {
  const plan = await ready()
  const interrupted = await teamPlanStore.mutateTeamPlan('review', identity(plan), current => ({ ...current, state: 'interrupted' }))
  const action = { ...identity(interrupted, 'finish'), feedback: 'done' }
  const { plan: cancelled } = await teamPlanStore.mutateTeamPlanWithReceipt('review', action, current => ({
    ...current, state: 'cancelled', feedback: action.feedback,
  }), { operation: 'end', requestId: action.requestId, feedback: action.feedback })
  const effects: string[] = []
  const service = new TeamPlanService({
    validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {},
    end: async () => { effects.push('cleanup'); return true },
    notifyLeader: async () => { effects.push('notify') },
  })
  expect(await service.action('review', 'end', action)).toEqual(cancelled)
  await expect(service.action('review', 'end', { ...action, feedback: 'other' })).rejects.toMatchObject({ status: 409 })
  await expect(service.action('review', 'end', { ...action, requestId: 'other' })).rejects.toMatchObject({ status: 409 })
  expect(effects).toEqual([])
  expect(await readTeamPlan('review')).toEqual(cancelled)
})

test('interrupted end accepts a legacy pending intent but refuses a conflicting durable receipt', async () => {
  const plan = await ready()
  const action = identity(plan, 'end')
  const pending = await teamPlanStore.mutateTeamPlan('review', action, current => ({
    ...current, state: 'interrupted', pendingEnd: { ...action, version: 1 },
  }))
  const service = new TeamPlanService({
    validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {},
    end: async () => true,
  })
  expect((await service.action('review', 'end', action)).state).toBe('cancelled')
  const next = identity(pending, 'different')
  await teamPlanStore.mutateTeamPlanWithReceipt('review', next, current => ({
    ...current, pendingEnd: { ...next, version: 1 },
  }), { operation: 'end', requestId: next.requestId, feedback: 'not the pending feedback' })
  await expect(service.action('review', 'end', next)).rejects.toMatchObject({ status: 409 })
})

test('interrupted end rejects concurrent cleanup and a replacement plan after an unconfirmed stop', async () => {
  const { mutateTeamPlan } = teamPlanStore
  const plan = await ready()
  const interrupted = await mutateTeamPlan('review', identity(plan), current => ({ ...current, state: 'interrupted' }))
  const action = identity(interrupted)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<boolean>()
  let attempts = 0
  const runtime = {
    validate: async (item: TeamPlanRecord) => item,
    launch: async () => ({ memberIds: {} }),
    stop: async () => {},
    end: async () => {
      attempts++
      entered.resolve()
      return release.promise
    },
  }
  const service = new TeamPlanService(runtime)
  const ending = service.action('review', 'end', action)
  await entered.promise
  try {
    await expect(service.action('review', 'end', action)).rejects.toThrow('already in progress')
  } finally {
    release.resolve(false)
  }
  await expect(ending).rejects.toThrow('not confirmed')
  const pending = (await readTeamPlan('review'))!
  expect(pending.state).toBe('interrupted')
  await expect(service.action('review', 'cancel', identity(pending, 'cancel'))).rejects.toThrow('cleanup is pending')
  await writeTeamFileAsync('review', { name: 'review', createdAt: 2, leadAgentId: 'lead', leadSessionId: 'session', members: [] })
  const replacement = await ensureTeamDraft('review', 'session', plan.leaderRuntime)
  await expect(new TeamPlanService(runtime).action('review', 'end', action)).rejects.toThrow('identity changed')
  expect(await readTeamPlan('review')).toEqual(replacement)
  expect(attempts).toBe(1)
})

test('only an interrupted team can be ended, and ending removes it', async () => {
  const notices: string[] = []
  const ended: Array<{ options?: { unlessStarted?: boolean } }> = []
  const service = new TeamPlanService({
    validate: async item => item, launch: async () => { throw Object.assign(new Error('release interrupted'), { executionStarted: true }) }, stop: async () => {},
    end: async (_plan, options) => { ended.push({ options }); return true },
    notifyLeader: async (_plan, kind) => { notices.push(kind) },
  })
  const plan = await ready()
  await expect(service.action('review', 'end', identity(plan, 'end'))).rejects.toThrow('Only an interrupted team can be ended')
  await service.approve('review', identity(plan))
  const interrupted = await settle('interrupted')
  expect((await service.action('review', 'end', identity(interrupted, 'end'))).state).toBe('cancelled')
  // Its members did start, so it is ended whole rather than only if unstarted.
  expect(ended).toEqual([{ options: undefined }])
  expect(notices).toEqual(['ended'])
})

test.each(['cancel', 'end'] as const)('%s resumes only unfinished cleanup across restart and concurrent retries', async kind => {
  let plan = await ready()
  if (kind === 'end') plan = await teamPlanStore.mutateTeamPlan('review', identity(plan), current => ({ ...current, state: 'interrupted' }))
  const action = identity(plan, 'cleanup')
  const calls: string[] = []
  let fail = true
  const runtime = {
    validate: async (item: TeamPlanRecord) => item, launch: async () => ({ memberIds: {} }),
    stop: async () => { calls.push('stop') },
    end: async (item: TeamPlanRecord, options?: { unlessStarted?: boolean }) => {
      expect(item.incarnationId).toBe(plan.incarnationId)
      expect(options?.unlessStarted).toBe(kind === 'cancel' ? true : undefined)
      calls.push('cleanup')
      if (fail) throw new Error('fixture cleanup interrupted')
      return true
    },
    notifyLeader: async (_item: TeamPlanRecord, notice: string) => { calls.push(notice) },
  }
  const run = () => new TeamPlanService(runtime).action('review', kind, action)
  await expect(run()).rejects.toThrow('fixture cleanup interrupted')
  const pending = (await readTeamPlan('review'))!
  expect(pending.state).toBe(kind === 'end' ? 'interrupted' : 'cancelled')
  if (kind === 'end') expect(pending.pendingEnd).toEqual({ ...action, version: 1 })
  await expect(new TeamPlanService(runtime).action('review', kind, { ...action, feedback: 'changed' })).rejects.toThrow('conflicts')
  const unavailable = new TeamPlanService({ ...runtime, end: undefined })
  await expect(unavailable.action('review', kind, action)).rejects.toThrow(/cleanup/i)
  fail = false
  const results = await Promise.all([run(), run()])
  expect(results.map(item => item.revision)).toEqual([pending.revision, pending.revision])
  await run()
  expect(calls).toEqual(kind === 'cancel' ? ['stop', 'cleanup', 'cleanup', 'removed'] : ['cleanup', 'cleanup', 'ended'])
})

test('legacy cancellation receipts never authorize cleanup or a second notification', async () => {
  const plan = await ready()
  const action = identity(plan)
  const legacy = await teamPlanStore.mutateTeamPlanWithReceipt('review', action,
    current => ({ ...current, state: 'cancelled' }), { operation: 'cancel', requestId: action.requestId })
  const calls: string[] = []
  const service = new TeamPlanService({
    validate: async item => item, launch: async () => ({ memberIds: {} }),
    stop: async () => { calls.push('stop') },
    end: async () => { calls.push('cleanup'); return true },
    notifyLeader: async () => { calls.push('notice') },
  })
  expect(await service.action('review', 'cancel', action)).toEqual(legacy.plan)
  expect(calls).toEqual([])
})

test('an unconfirmed stop stays visible and is never replayed or followed by removal', async () => {
  const action = identity(await ready())
  const calls: string[] = []
  const run = () => new TeamPlanService({
    validate: async item => item, launch: async () => ({ memberIds: {} }),
    stop: async () => { calls.push('stop'); throw new Error('stop outcome unknown') },
    end: async () => { calls.push('cleanup'); return true },
    notifyLeader: async () => { calls.push('notice') },
  }).action('review', 'cancel', action)
  await expect(run()).rejects.toThrow('stop outcome unknown')
  await expect(run()).rejects.toThrow(/stop/i)
  expect(calls).toEqual(['stop'])
})

test.each(['config', 'lifecycle'])('cleanup stops when the same name has a new %s after a failed cancellation', async changed => {
  const action = identity(await ready())
  let attempts = 0
  const controls: string[] = []
  const service = new TeamPlanService({
    validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {},
    end: async (_plan, options) => {
      expect(options?.unlessStarted).toBe(true)
      if (++attempts === 1) throw new Error('cleanup failed')
      return false
    },
    notifyLeader: async (_plan, notice) => { controls.push(notice) },
  })
  await expect(service.action('review', 'cancel', action)).rejects.toThrow('cleanup failed')
  if (changed === 'config') {
    await writeTeamFileAsync('review', { name: 'review', createdAt: 2, leadAgentId: 'lead', leadSessionId: 'session', members: [] })
  } else {
    const { beginTaskListLifecycle } = await import('../../utils/tasks.js')
    await beginTaskListLifecycle('review', { teamName: 'review', createdAt: 2, leadSessionId: 'session' })
  }
  await expect(service.action('review', 'cancel', action)).rejects.toThrow('identity changed')
  expect(attempts).toBe(1)
  expect(controls).toEqual([])
})

test('cancel retries physical cleanup after the terminal receipt without reopening task writes', async () => {
  const tasks = await import('../../utils/tasks.js')
  const token = await tasks.beginTaskListLifecycle('review', { teamName: 'review', createdAt: 1, leadSessionId: 'session' })
  const action = identity(await ready())
  const service = new TeamPlanService({
    validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {},
    end: async () => {
      await tasks.completeTaskListLifecycle('review', await tasks.readTaskListSnapshot('review'), token)
      throw new Error('directory removal interrupted')
    },
  })
  await expect(service.action('review', 'cancel', action)).rejects.toThrow('directory removal interrupted')
  const before = await tasks.readTaskListLifecycleState('review')
  expect(before.deleted).toBe(true)
  expect((await readTeamPlan('review'))?.requestHistory?.at(-1)?.cleanupStage).toBe('pending')
  await expect(tasks.assertTaskListLifecycleActive('review')).rejects.toThrow('deleted')
  const finished = await new TeamPlanService().action('review', 'cancel', action)
  expect(finished.requestHistory?.at(-1)?.cleanupStage).toBeUndefined()
  expect(readTeamFile('review')).toBeNull()
  expect(await readTeamPlan('review')).toBeNull()
  expect(await tasks.readTaskListLifecycleState('review')).toEqual(before)
})

test('a cancelled addition keeps its team and never retries an uncertain notification', async () => {
  const action = identity(await ready())
  const calls: string[] = []
  const run = () => new TeamPlanService({
    validate: async item => item, launch: async () => ({ memberIds: {} }),
    stop: async () => { calls.push('stop') },
    end: async (_plan, options) => {
      expect(options?.unlessStarted).toBe(true)
      calls.push('keep')
      return false
    },
    notifyLeader: async (_plan, notice) => { calls.push(notice); throw new Error('lost acknowledgement') },
  }).action('review', 'cancel', action)
  await run()
  expect((await run()).controlDeliveryError).toBe('lost acknowledgement')
  expect(calls).toEqual(['stop', 'keep', 'cancelled'])
})

test('partial execution failure and lost running process cannot replay approved work', async () => {
  const plan = await ready()
  const service = new TeamPlanService({ validate: async item => item, launch: async () => { throw Object.assign(new Error('release interrupted'), { executionStarted: true }) }, stop: async () => {} })
  await service.approve('review', identity(plan))
  const interrupted = await settle('interrupted')
  await expect(service.action('review', 'retry', identity(interrupted, 'retry'))).rejects.toThrow('Only failed launches')
  const { mutateTeamPlan } = await import('../../utils/swarm/teamPlanStore.js')
  await mutateTeamPlan('review', identity(interrupted), current => ({ ...current, state: 'running' }))
  const restarted = new TeamPlanService({ validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {}, isRunning: () => false })
  expect((await restarted.getForSession('session'))?.state).toBe('interrupted')
})

test('preset switches recalculate suggestion under same provider and preserve human selections', async () => {
  const plan = await ready()
  const withCatalog = await replaceTeamPlan('review', identity(plan), { agentCatalog: { specialist: { systemPrompt: 'specialist', model: 'fast-model', effortLevel: 'low' }, architect: { systemPrompt: 'architect', model: 'large-model', effortLevel: 'high' } } })
  const service = new TeamPlanService({ validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {} })
  const changed = await service.update('review', identity(withCatalog), { members: [{ id: 'worker', agentType: 'specialist' }] })
  expect(changed.members[0]?.runtime).toEqual({ providerId: 'fake', modelId: 'fast-model', effortLevel: 'low' })
  const human = await service.update('review', identity(changed), { members: [{ id: 'worker', runtime: { providerId: 'other', modelId: 'chosen' } }] })
  const switched = await service.update('review', identity(human), { members: [{ id: 'worker', agentType: 'architect' }] })
  expect(switched.members[0]?.runtime).toEqual({ providerId: 'other', modelId: 'chosen' })
  expect(switched.members[0]?.suggestedRuntime).toEqual({ providerId: 'other', modelId: 'large-model', effortLevel: 'high' })
})

test.each([
  ['fake', 'leader-model'],
  ['other', 'member-model'],
])('an inherit preset keeps the correct model under provider %s', async (providerId, expectedModel) => {
  const plan = await ready()
  const withCatalog = await replaceTeamPlan('review', identity(plan), {
    leaderRuntime: { providerId: 'fake', modelId: 'leader-model' },
    agentCatalog: { inherited: { systemPrompt: 'inherited instructions', model: 'inherit' } },
    members: [{ ...plan.members[0]!, runtime: { providerId, modelId: 'member-model' } }],
  })
  const service = new TeamPlanService({ validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {} })
  const changed = await service.update('review', identity(withCatalog), { members: [{ id: 'worker', agentType: 'inherited' }] })
  expect(changed.members[0]?.runtime).toEqual({ providerId, modelId: expectedModel })
  expect(changed.members[0]?.suggestedRuntime).toEqual({ providerId, modelId: expectedModel })
})


test('launch transitions preserve future persisted launch metadata', async () => {
  const { mutateTeamPlan } = await import('../../utils/swarm/teamPlanStore.js')
  const plan = await ready()
  const enriched = await mutateTeamPlan('review', identity(plan), current => ({ ...current, launch: { status: 'pending', futureLaunch: { retained: true } } }))
  const service = new TeamPlanService({ validate: async item => item, launch: async () => ({ memberIds: { worker: 'fixture-child' } }), stop: async () => {} })
  await service.approve('review', identity(enriched))
  const running = await settle('running')
  expect(running.launch?.futureLaunch).toEqual({ retained: true })
  const cold = new TeamPlanService({ validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {}, isRunning: () => false })
  const interrupted = await cold.getForSession('session')
  expect(interrupted?.launch?.futureLaunch).toEqual({ retained: true })
  expect(interrupted?.state).toBe('interrupted')
})

test('temporary recovery lock loss leaves the running review intact for a later read', async () => {
  const plan = await ready()
  const adapter = {
    validate: async (item: typeof plan) => item,
    launch: async () => ({ memberIds: { worker: 'fixture-child' } }),
    stop: async () => {},
  }
  await new TeamPlanService(adapter).approve('review', identity(plan))
  const running = await settle('running')
  let owned = false
  let blocked = true
  const cold = new TeamPlanService({
    ...adapter, isRunning: () => owned,
    rehydrate: async () => {
      if (blocked) throw new Error('roster lock unavailable')
      owned = true
      return true
    },
  })
  await expect(cold.getForSession('session')).rejects.toThrow('roster lock unavailable')
  expect(await readTeamPlan('review')).toEqual(running)
  blocked = false
  expect(await cold.getForSession('session')).toEqual(running)
})

test('a running team whose owner was lost is re-owned instead of being marked interrupted', async () => {
  const plan = await ready()
  const service = new TeamPlanService({ validate: async item => item, launch: async () => ({ memberIds: { worker: 'fixture-child' } }), stop: async () => {} })
  await service.approve('review', identity(plan))
  await settle('running')
  let owned = false
  const rehydrated: string[] = []
  const restarted = new TeamPlanService({
    validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {},
    isRunning: () => owned,
    rehydrate: async item => { rehydrated.push(item.planId); owned = true; return true },
  })
  expect((await restarted.getForSession('session'))?.state).toBe('running')
  expect(rehydrated).toHaveLength(1)
  expect((await readTeamPlan('review'))?.state).toBe('running')

  owned = false
  const unrecoverable = new TeamPlanService({
    validate: async item => item, launch: async () => ({ memberIds: {} }), stop: async () => {},
    isRunning: () => false, rehydrate: async () => false,
  })
  expect((await unrecoverable.getForSession('session'))?.state).toBe('interrupted')
})
