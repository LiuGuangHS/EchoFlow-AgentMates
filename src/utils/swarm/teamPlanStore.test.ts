import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approveTeamPlan, ensureTeamDraft, findTeamPlanForSession, listTeamPlansAwaitingReview, mutateTeamPlan, mutateTeamPlanWithReceipt, readTeamPlan, replaceTeamPlan, stageMember, startIfTeamPlanPending, submitTeamPlan, updateTeamPlanCleanup, verifyPendingEndReceipt } from './teamPlanStore.js'
import { getTeamDir, writeTeamFileAsync } from './teamHelpers.js'
import type { TeamPlanRecord } from '../../shared/teamPlan.js'
let root: string
const saved = { home: process.env.HOME, config: process.env.CLAUDE_CONFIG_DIR }
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'team-plan-store-'))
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
const runtime = { providerId: 'fake', modelId: 'fixture' }
const identity = (plan: TeamPlanRecord) => ({ planId: plan.planId, sessionId: plan.sessionId, incarnationId: plan.incarnationId, expectedRevision: plan.revision })
async function draft() {
  await ensureTeamDraft('review', 'session', runtime)
  const memberPlan = await stageMember('review', { id: 'worker', name: 'Worker', agentType: 'general-purpose', prompt: 'Do fixture work', runtime })
  return replaceTeamPlan('review', identity(memberPlan), { tasks: [{ id: 't1', subject: 'fixture task', ownerId: 'worker', dependencies: [] }] })
}
test('legacy team has no inferred plan or approval; additive plan preserves unknown fields', async () => {
  expect(await readTeamPlan('review')).toBeNull()
  const plan = await draft()
  const path = join(getTeamDir('review'), 'plan.json')
  await writeFile(path, JSON.stringify({ ...plan, futureField: { preserve: true } }))
  const next = await replaceTeamPlan('review', identity(plan), { feedback: 'Change allocation' })
  expect(next.futureField).toEqual({ preserve: true })
  expect(JSON.parse(await readFile(path, 'utf8')).schemaVersion).toBe(1)
  expect((await findTeamPlanForSession('session'))?.planId).toBe(plan.planId)
})
test('staged edits reject stale revisions and graph corruption without partial writes', async () => {
  const plan = await draft()
  await expect(replaceTeamPlan('review', identity(plan), { tasks: [{ id: 't', subject: 'cycle', dependencies: ['t'] }] })).rejects.toThrow('cycle')
  expect((await readTeamPlan('review'))?.revision).toBe(plan.revision)
  await replaceTeamPlan('review', identity(plan), { feedback: 'new' })
  await expect(submitTeamPlan('review', identity(plan))).rejects.toThrow('changed')
})
test('old invalid teammate names cannot be approved or saved from review', async () => {
  const plan = await draft()
  await expect(replaceTeamPlan('review', identity(plan), { members: [{ ...plan.members[0]!, name: 'README Reader' }] })).rejects.toThrow('Invalid teammate name')
  const submitted = await submitTeamPlan('review', identity(plan))
  await expect(approveTeamPlan('review', identity(submitted), 'invalid', { ...submitted, members: [{ ...submitted.members[0]!, name: 'README Reader' }] })).rejects.toThrow('Invalid teammate name')
  expect((await readTeamPlan('review'))?.state).toBe('review_pending')
})
test('approval has frozen snapshot, idempotent retries, and concurrent admission once', async () => {
  const plan = await draft()
  const submitted = await submitTeamPlan('review', identity(plan))
  const results = await Promise.all([1, 2].map(() => approveTeamPlan('review', identity(submitted), 'request', submitted)))
  expect(results.filter(result => result.committed)).toHaveLength(1)
  const approved = results[0].plan
  expect(approved.approvedSnapshot?.members[0]?.runtime).toEqual(runtime)
  await expect(replaceTeamPlan('review', identity(approved), { members: [] })).rejects.toThrow('Only a draft')
})

test('approval request history survives a fresh read and rejects changed parameters', async () => {
  const plan = await draft()
  const submitted = await submitTeamPlan('review', identity(plan))
  const first = await approveTeamPlan('review', identity(submitted), 'persistent-approval', submitted)
  expect(first.committed).toBe(true)
  expect((await readTeamPlan('review'))?.requestHistory).toMatchObject([{
    requestId: 'persistent-approval', operation: 'approve', revision: first.plan.revision, state: 'launching',
  }])
  const replay = await approveTeamPlan('review', identity(submitted), 'persistent-approval', submitted)
  expect(replay.committed).toBe(false)
  expect(replay.plan.revision).toBe(first.plan.revision)
  const changed = structuredClone(submitted)
  changed.members[0]!.prompt = 'changed after approval'
  await expect(approveTeamPlan('review', identity(submitted), 'persistent-approval', changed)).rejects.toThrow('conflicts')
  expect((await readTeamPlan('review'))?.revision).toBe(first.plan.revision)
})

test('a legacy approval without request history still requires the frozen approval fingerprint', async () => {
  const submitted = await submitTeamPlan('review', identity(await draft()))
  const { plan } = await approveTeamPlan('review', identity(submitted), 'original', submitted)
  const path = join(getTeamDir('review'), 'plan.json')
  const legacy = { ...plan, requestHistory: undefined }
  await writeFile(path, JSON.stringify(legacy))
  const action = { ...identity(submitted), requestId: ' original ' }
  let starts = 0
  const start = async () => { starts++ }
  await startIfTeamPlanPending('review', action, submitted, start)
  const replay = await approveTeamPlan('review', identity(submitted), ' original ', submitted)
  expect(replay.committed).toBe(false)
  expect(replay.plan.approvedSnapshot).toEqual(plan.approvedSnapshot)
  const changed = { ...submitted, tasks: [{ ...submitted.tasks[0]!, subject: 'Changed' }] }
  await expect(startIfTeamPlanPending('review', action, changed, start)).rejects.toThrow('conflicts')
  await expect(approveTeamPlan('review', identity(submitted), 'original', changed)).rejects.toThrow('conflicts')
  expect(starts).toBe(0)
  expect(await readFile(path, 'utf8')).toBe(JSON.stringify(legacy))
})

test('lead preparation can reenter the plan store without retaining approval or a stale lease', async () => {
  const submitted = await submitTeamPlan('review', identity(await draft()))
  const action = { ...identity(submitted), requestId: 'first' }
  const prepared = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const preparing = startIfTeamPlanPending('review', action, submitted, async () => {
    prepared.resolve()
    await release.promise
    // The roster writer checks the current lease before taking its own lock.
    await writeTeamFileAsync('review', { name: 'review', createdAt: 2, leadAgentId: 'lead', leadSessionId: 'session', members: [] })
  })
  try {
    await Promise.race([preparing, prepared.promise])
    await replaceTeamPlan('review', action, { feedback: 'New review' }, { preserveReview: true })
  } finally {
    release.resolve()
    await preparing
  }
  const current = (await readTeamPlan('review'))!
  expect(current.revision).toBe(submitted.revision + 1)
  await expect(startIfTeamPlanPending('review', action, submitted, async () => {
    throw new Error('stale start')
  })).rejects.toThrow('identity changed')
  expect(await readTeamPlan('review')).toEqual(current)
})

test('plan action request history replays without calling the updater and detects conflicts', async () => {
  const plan = await draft()
  const submitted = await submitTeamPlan('review', identity(plan))
  const action = { requestId: 'return-1', operation: 'return', feedback: 'send back' } as const
  const returned = await mutateTeamPlanWithReceipt('review', identity(submitted), current => ({
    ...current, state: 'draft', feedback: action.feedback,
  }), action)
  expect(returned.committed).toBe(true)
  expect(returned.plan.requestHistory).toMatchObject([{ requestId: 'return-1', operation: 'return', state: 'draft' }])
  const replay = await mutateTeamPlanWithReceipt('review', identity(submitted), () => {
    throw new Error('replay must not run the updater')
  }, action)
  expect(replay.committed).toBe(false)
  expect(replay.plan.revision).toBe(returned.plan.revision)
  await expect(mutateTeamPlanWithReceipt('review', identity(submitted), current => current, {
    ...action, feedback: 'different',
  })).rejects.toThrow('conflicts')
})

test('pending end checks the stored action fingerprint without committing or replaying cleanup', async () => {
  const initial = await draft()
  const interrupted = await mutateTeamPlan('review', identity(initial), current => ({ ...current, state: 'interrupted' }))
  const action = { ...identity(interrupted), requestId: 'finish', feedback: '' }
  const { plan } = await mutateTeamPlanWithReceipt('review', action, current => ({
    ...current, pendingEnd: { version: 1, ...action },
  }), { operation: 'end', requestId: action.requestId, feedback: action.feedback })
  const saved = (await readTeamPlan('review'))!
  expect(() => verifyPendingEndReceipt(saved, { ...action, requestId: ' finish ' })).not.toThrow()
  expect(() => verifyPendingEndReceipt({ ...saved, requestHistory: undefined }, action)).not.toThrow()
  for (const change of [
    { feedback: undefined }, { feedback: 'changed' }, { requestId: 'another' },
    { expectedRevision: saved.revision }, { incarnationId: 'other' }, { sessionId: 'other' }, { planId: 'other' },
  ]) {
    expect(() => verifyPendingEndReceipt(saved, { ...action, ...change })).toThrow('conflicts')
  }
  const receipt = saved.requestHistory![0]!
  for (const requestHistory of [
    [receipt, receipt], [{ ...receipt, revision: 1 }], [{ ...receipt, state: 'cancelled' as const }],
    [{ ...receipt, operation: 'cancel' as const }], [{ ...receipt, requestId: 'other' }],
  ]) {
    expect(() => verifyPendingEndReceipt({ ...saved, requestHistory }, action)).toThrow('conflicts')
  }
  expect(await readTeamPlan('review')).toEqual(plan)
})

test('retry, cancel and end actions record distinct durable results', async () => {
  let plan = await draft()
  plan = await submitTeamPlan('review', identity(plan))
  plan = await mutateTeamPlan('review', identity(plan), current => ({ ...current, state: 'launch_failed' }))
  plan = (await mutateTeamPlanWithReceipt('review', identity(plan), current => ({ ...current, state: 'review_pending' }), {
    requestId: 'retry-1', operation: 'retry',
  })).plan
  plan = (await mutateTeamPlanWithReceipt('review', identity(plan), current => ({ ...current, state: 'cancelled' }), {
    requestId: 'cancel-1', operation: 'cancel',
  })).plan
  plan = await mutateTeamPlan('review', identity(plan), current => ({ ...current, state: 'interrupted' }))
  plan = (await mutateTeamPlanWithReceipt('review', identity(plan), current => ({ ...current, state: 'cancelled' }), {
    requestId: 'end-1', operation: 'end',
  })).plan
  expect(plan.requestHistory?.map(request => [request.requestId, request.operation, request.state])).toEqual([
    ['retry-1', 'retry', 'review_pending'],
    ['cancel-1', 'cancel', 'cancelled'],
    ['end-1', 'end', 'cancelled'],
  ])
})
test('pending end checks the stored action fingerprint without committing or replaying cleanup', async () => {
  const initial = await draft()
  const interrupted = await mutateTeamPlan('review', identity(initial), current => ({ ...current, state: 'interrupted' }))
  const action = { ...identity(interrupted), requestId: 'finish', feedback: '' }
  const { plan } = await mutateTeamPlanWithReceipt('review', action, current => ({
    ...current, pendingEnd: { version: 1, ...action },
  }), { operation: 'end', requestId: action.requestId, feedback: action.feedback })
  const saved = (await readTeamPlan('review'))!
  expect(() => verifyPendingEndReceipt(saved, { ...action, requestId: ' finish ' })).not.toThrow()
  expect(() => verifyPendingEndReceipt({ ...saved, requestHistory: undefined }, action)).not.toThrow()
  for (const change of [
    { feedback: undefined }, { feedback: 'changed' }, { requestId: 'another' },
    { expectedRevision: saved.revision }, { incarnationId: 'other' }, { sessionId: 'other' }, { planId: 'other' },
  ]) {
    expect(() => verifyPendingEndReceipt(saved, { ...action, ...change })).toThrow('conflicts')
  }
  const receipt = saved.requestHistory![0]!
  for (const requestHistory of [
    [receipt, receipt], [{ ...receipt, revision: 1 }], [{ ...receipt, state: 'cancelled' as const }],
    [{ ...receipt, operation: 'cancel' as const }], [{ ...receipt, requestId: 'other' }],
  ]) {
    expect(() => verifyPendingEndReceipt({ ...saved, requestHistory }, action)).toThrow('conflicts')
  }
  expect(await readTeamPlan('review')).toEqual(plan)
})

test('cleanup checkpoints preserve plan and receipt extensions and reject unknown stages', async () => {
  const plan = await draft()
  const request = { requestId: 'cancel', operation: 'cancel', cleanupStage: 'stopping' } as const
  const { plan: cancelled } = await mutateTeamPlanWithReceipt('review', identity(plan),
    current => ({ ...current, state: 'cancelled' }), request)
  const path = join(getTeamDir('review'), 'plan.json')
  const persisted = {
    ...cancelled, futurePlan: 123,
    requestHistory: [{ ...cancelled.requestHistory![0]!, futureReceipt: { keep: true } }],
  }
  await writeFile(path, JSON.stringify(persisted))
  await updateTeamPlanCleanup(cancelled, request.requestId, 'pending')
  const pending = (await readTeamPlan('review'))!
  expect(pending.requestHistory?.[0]?.cleanupStage).toBe('pending')
  await updateTeamPlanCleanup(pending, request.requestId, 'done')
  const completed = (await readTeamPlan('review'))!
  expect(completed).toMatchObject({ futurePlan: 123, revision: cancelled.revision, requestHistory: [{ futureReceipt: { keep: true } }] })
  expect(completed.requestHistory?.[0]?.cleanupStage).toBeUndefined()
  const future = JSON.stringify({ ...persisted, requestHistory: [{ ...persisted.requestHistory[0], cleanupStage: 'future' }] })
  await writeFile(path, future)
  await expect(readTeamPlan('review')).rejects.toThrow('Unsupported or invalid persisted team plan')
  await expect(updateTeamPlanCleanup(pending, request.requestId, 'done')).rejects.toThrow('Unsupported or invalid persisted team plan')
  expect(await readFile(path, 'utf8')).toBe(future)
})

test('same-name recreation fences stale approvals and does not inherit previous consent', async () => {
  const plan = await draft()
  const submitted = await submitTeamPlan('review', identity(plan))
  await writeTeamFileAsync('review', { name: 'review', createdAt: 2, leadAgentId: 'lead', leadSessionId: 'session', members: [] })
  await expect(approveTeamPlan('review', identity(submitted), 'request', submitted)).rejects.toThrow('identity changed')
  const replacement = await ensureTeamDraft('review', 'session', runtime)
  expect(replacement.planId).not.toBe(plan.planId)
  expect(replacement.state).toBe('draft')
})

test('unrelated corrupt plan is isolated from session lookup', async () => {
  const plan = await draft()
  await writeTeamFileAsync('broken', { name: 'broken', createdAt: 1, leadAgentId: 'other', leadSessionId: 'other-session', members: [] })
  await writeFile(join(getTeamDir('broken'), 'plan.json'), '{broken')
  expect((await findTeamPlanForSession('session'))?.planId).toBe(plan.planId)
})
test('submission requires assigned work for every member', async () => {
  const plan = await draft()
  const empty = await replaceTeamPlan('review', identity(plan), { tasks: [] })
  await expect(submitTeamPlan('review', identity(empty))).rejects.toThrow('assigned tasks')
  const unassigned = await replaceTeamPlan('review', identity(empty), { tasks: [{ id: 't', subject: 'unassigned', dependencies: [] }] })
  await expect(submitTeamPlan('review', identity(unassigned))).rejects.toThrow('Every member')
})
test('multiple incremental rosters retain all existing members and reject duplicate starts', async () => {
  const { mutateTeamPlan, isTeamExecutionApproved } = await import('./teamPlanStore.js')
  let plan = await draft()
  for (let i = 0; i < 3; i++) {
    const ready = await submitTeamPlan('review', identity(plan))
    const approved = (await approveTeamPlan('review', identity(ready), `req-${i}`, ready)).plan
    const running = await mutateTeamPlan('review', identity(approved), current => ({ ...current, state: 'running' }))
    expect(await isTeamExecutionApproved('review', 'Worker')).toBe(true)
    await expect(stageMember('review', { id: 'duplicate', name: 'Worker', agentType: 'general-purpose', prompt: 'duplicate', runtime })).rejects.toThrow('already has')
    if (i < 2) {
      const increment = await stageMember('review', { id: `worker-${i}`, name: `Worker-${i}`, agentType: 'general-purpose', prompt: 'new work', runtime })
      plan = await replaceTeamPlan('review', identity(increment), { tasks: [{ id: `t-${i}`, subject: 'new task', ownerId: `worker-${i}`, dependencies: [] }] })
    } else expect(running.parentPlanId).toBeDefined()
  }
})

test('replace and submit is atomic and failed replacement preserves the prior review', async () => {
  const plan = await draft()
  const initial = await submitTeamPlan('review', identity(plan))
  await expect(submitTeamPlan('review', identity(initial), { members: [] })).rejects.toThrow('members')
  expect((await readTeamPlan('review'))?.revision).toBe(initial.revision)
  const next = await submitTeamPlan('review', identity(initial), { tasks: [{ id: 'next', subject: 'replacement', ownerId: 'worker', dependencies: [] }] })
  expect(next.revision).toBe(initial.revision + 1)
  expect(next.state).toBe('review_pending')
  expect(next.tasks[0]?.subject).toBe('replacement')
  const edited = await replaceTeamPlan('review', identity(next), { feedback: 'model revision' })
  expect(edited.state).toBe('draft')
})


test('nested persisted extensions survive runtime replacement and approval without retaining obsolete effort', async () => {
  const plan = await draft()
  const path = join(getTeamDir('review'), 'plan.json')
  const member = plan.members[0]!
  await writeFile(path, JSON.stringify({ ...plan,
    leaderRuntime: { ...runtime, futureLeader: true },
    members: [{ ...member, futureMember: true, runtime: { ...runtime, effortLevel: 'high', futureRoute: { retained: true } } }],
    tasks: [{ ...plan.tasks[0], futureTask: true }],
    launch: { status: 'pending', futureLaunch: true },
  }))
  const changed = await replaceTeamPlan('review', identity(plan), { members: [{ ...member, runtime: { providerId: 'other', modelId: 'economy' } }] })
  expect(changed.members[0]?.runtime).toEqual({ providerId: 'other', modelId: 'economy', futureRoute: { retained: true } })
  const submitted = await submitTeamPlan('review', identity(changed))
  const approved = (await approveTeamPlan('review', identity(submitted), 'nested', submitted)).plan
  expect(approved.launch?.futureLaunch).toBe(true)
  expect(approved.approvedSnapshot?.members[0]?.futureMember).toBe(true)
  expect(approved.approvedSnapshot?.tasks[0]?.futureTask).toBe(true)
  expect(approved.approvedSnapshot?.leaderRuntime.futureLeader).toBe(true)
  expect((await readTeamPlan('review'))?.approvedSnapshot?.members[0]?.runtime.futureRoute).toEqual({ retained: true })
})


test('draft permits unfinished allocation but submission rejects extra unassigned work', async () => {
  const plan = await draft()
  const unassigned = await replaceTeamPlan('review', identity(plan), { tasks: [...plan.tasks, { id: 'extra', subject: 'Still needs an owner', dependencies: [] }] })
  expect(unassigned.state).toBe('draft')
  expect((await readTeamPlan('review'))?.tasks).toHaveLength(2)
  await expect(submitTeamPlan('review', identity(unassigned))).rejects.toThrow('Every task needs an assigned member')
  expect((await readTeamPlan('review'))?.revision).toBe(unassigned.revision)
  const complete = await submitTeamPlan('review', identity(unassigned), { tasks: unassigned.tasks.map(task => ({ ...task, ownerId: 'worker' })) })
  expect(complete.state).toBe('review_pending')
})

test('only submitted plans of the current team incarnation wait for review, corrupt ones are skipped', async () => {
  const plan = await draft()
  expect(await listTeamPlansAwaitingReview()).toEqual([])
  const submitted = await submitTeamPlan('review', identity(plan))
  await writeTeamFileAsync('broken', { name: 'broken', createdAt: 1, leadAgentId: 'other', leadSessionId: 'other-session', members: [] })
  await writeFile(join(getTeamDir('broken'), 'plan.json'), '{broken')
  expect((await listTeamPlansAwaitingReview()).map(item => [item.sessionId, item.planId])).toEqual([['session', submitted.planId]])
  await approveTeamPlan('review', identity(submitted), 'request', submitted)
  expect(await listTeamPlansAwaitingReview()).toEqual([])
})
