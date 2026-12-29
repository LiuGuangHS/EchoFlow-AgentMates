import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TeamPlanRecord } from '../../shared/teamPlan.js'
import { writeTeamFileAsync } from '../../utils/swarm/teamHelpers.js'
import { approveTeamPlan, ensureTeamDraft, readTeamPlan, submitTeamPlan } from '../../utils/swarm/teamPlanStore.js'
import { handleTeamsApi } from '../api/teams.js'
import { conversationService } from '../services/conversationService.js'
import { sessionService } from '../services/sessionService.js'
import * as teamRuntime from '../services/teamPlanRuntime.js'
import { teamPlanService, TeamPlanService } from '../services/teamPlanService.js'
import { CLAUDE_OFFICIAL_PROVIDER_ID } from '../types/provider.js'
import { __resetWebSocketHandlerStateForTests } from '../ws/handler.js'

test('team plan HTTP rejects malformed JSON, schema violations and client-owned execution fields', async () => {
  for (const body of ['{', JSON.stringify({ sessionId: 's', planId: 'p', incarnationId: 'i', expectedRevision: 1, members: [{ id: 'm', agentSnapshot: { systemPrompt: 'replace' } }] }), JSON.stringify({ sessionId: 's', planId: 'p', incarnationId: 'i', expectedRevision: 1, tasks: [{ id: 't', description: 'overwrite' }] })]) {
    const req = new Request('http://localhost/api/teams/fixture/plan', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body })
    const response = await handleTeamsApi(req, new URL(req.url), ['api', 'teams', 'fixture', 'plan'])
    expect(response.status).toBe(400)
  }
  const req = new Request('http://localhost/api/teams/fixture/plan/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 's', planId: 'p', incarnationId: 'i', expectedRevision: 1 }) })
  expect((await handleTeamsApi(req, new URL(req.url), ['api', 'teams', 'fixture', 'plan', 'approve'])).status).toBe(400)
})

test('HTTP plan review edits only allocation, handles stale clients and resumes through trusted actions', async () => {
  const oldHome = process.env.HOME, oldConfig = process.env.CLAUDE_CONFIG_DIR
  const root = await mkdtemp(join(tmpdir(), 'team-plan-http-'))
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = root
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const startedLeaders: string[] = []
  const runtime = new TeamPlanService({ validate: async plan => plan, launch: async () => { await barrier; return { memberIds: { worker: 'session-child' } } }, stop: async () => {} })
  const spies = [
    spyOn(teamPlanService, 'getForSession').mockImplementation(id => runtime.getForSession(id)),
    // The route must hand approval a way to start a disconnected lead; the
    // fixture records the start instead of spawning a CLI.
    spyOn(teamPlanService, 'approve').mockImplementation((name, action, options) => {
      expect(typeof options?.startLeader).toBe('function')
      return runtime.approve(name, action, { startLeader: async id => { startedLeaders.push(id) } })
    }),
    spyOn(teamPlanService, 'action').mockImplementation((name, kind, action) => runtime.action(name, kind, action)),
  ]
  const request = async (method: string, pathname: string, body?: unknown) => {
    const req = new Request(`http://localhost${pathname}`, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
    return handleTeamsApi(req, new URL(req.url), pathname.split('/').filter(Boolean))
  }
  const identity = (plan: { sessionId: string; planId: string; incarnationId: string; revision: number }) => ({ sessionId: plan.sessionId, planId: plan.planId, incarnationId: plan.incarnationId, expectedRevision: plan.revision })
  try {
    expect(await (await request('GET', '/api/teams/session/leader/plan')).json()).toEqual({ plan: null })
    await writeTeamFileAsync('review', { name: 'review', createdAt: 1, leadAgentId: 'lead', leadSessionId: 'leader', members: [] })
    const route = { providerId: 'fixture', modelId: 'suggested' }
    const draft = await ensureTeamDraft('review', 'leader', route, { agentCatalog: { general: { systemPrompt: 'fixture preset' } }, members: [{ id: 'worker', name: 'worker', agentType: 'general', prompt: 'Original scoped work', runtime: route }], tasks: [{ id: 't1', subject: 'fixture work', ownerId: 'worker', dependencies: [] }] })
    const plan = await submitTeamPlan('review', identity(draft))
    const savedResponse = await request('PATCH', '/api/teams/review/plan', { ...identity(plan), members: [{ id: 'worker', runtime: { providerId: 'fixture', modelId: 'economy' } }], tasks: [{ id: 't1', ownerId: 'worker' }] })
    expect(savedResponse.status).toBe(200)
    const { plan: saved } = await savedResponse.json()
    expect(saved.members[0].prompt).toBe('Original scoped work')
    expect(saved.members[0].runtime.modelId).toBe('economy')
    expect((await request('PATCH', '/api/teams/review/plan', { ...identity(plan), members: [] })).status).toBe(409)
    expect((await request('POST', '/api/teams/review/plan/unknown', { ...identity(saved), requestId: 'unknown' })).status).toBe(400)
    const returned = await request('POST', '/api/teams/review/plan/return', { ...identity(saved), requestId: 'return', feedback: 'Revise proposal' })
    expect(returned.status).toBe(200)
    const { plan: changed } = await returned.json()
    expect(changed.state).toBe('draft')
    const returnedReplay = await request('POST', '/api/teams/review/plan/return', { ...identity(saved), requestId: 'return', feedback: 'Revise proposal' })
    expect(returnedReplay.status).toBe(200)
    expect((await returnedReplay.json()).plan.revision).toBe(changed.revision)
    const pending = await submitTeamPlan('review', identity(changed))
    const approveBody = { ...identity(pending), requestId: 'approve' }
    expect((await request('POST', '/api/teams/review/plan/approve', approveBody)).status).toBe(200)
    expect((await request('POST', '/api/teams/review/plan/approve', approveBody)).status).toBe(200)
    expect(startedLeaders).toEqual(['leader'])
    release()
    for (let i = 0; i < 100 && (await readTeamPlan('review'))?.state !== 'running'; i++) await Bun.sleep(5)
    const resumed = await request('GET', '/api/teams/session/leader/plan')
    expect((await resumed.json()).plan.state).toBe('running')
  } finally {
    release()
    spies.forEach(spy => spy.mockRestore())
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = oldConfig
    await rm(root, { recursive: true, force: true })
  }
})

describe('approval during cold lead preparation', () => {
  const teamName = 'cold-review'
  const sessionId = 'cold-lead'
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }
  let root: string
  let plan: TeamPlanRecord
  let release: PromiseWithResolvers<void>
  let entered: PromiseWithResolvers<void>
  let joined: PromiseWithResolvers<void>
  let requests: Promise<Response>[]
  let starts: string[]
  let launches: string[]
  let spies: Array<{ mockRestore(): void }>

  function request(item: TeamPlanRecord, requestId: string, action = 'approve') {
    const url = new URL(`http://127.0.0.1/api/teams/${teamName}/plan/${action}`)
    const body = { sessionId, planId: item.planId, incarnationId: item.incarnationId, expectedRevision: item.revision, requestId }
    const result = handleTeamsApi(new Request(url, { method: 'POST', body: JSON.stringify(body) }), url, url.pathname.slice(1).split('/'))
    requests.push(result)
    return result
  }

  async function review(createdAt: number) {
    await writeTeamFileAsync(teamName, { name: teamName, createdAt, leadAgentId: 'lead', leadSessionId: sessionId, members: [] })
    const runtime = { providerId: CLAUDE_OFFICIAL_PROVIDER_ID, modelId: 'claude-opus-4-6' }
    const draft = await ensureTeamDraft(teamName, sessionId, runtime, {
      workDir: root,
      agentCatalog: { fixture: { systemPrompt: 'Offline', source: 'flagSettings', sourceIdentity: { kind: 'session' } } },
      members: [{ id: 'worker', name: 'worker', agentType: 'fixture', prompt: 'Work', runtime }],
      tasks: [{ id: 'task', subject: 'Task', ownerId: 'worker', dependencies: [] }],
    })
    return submitTeamPlan(teamName, { ...draft, expectedRevision: draft.revision })
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'approval-start-'))
    process.env.HOME = root
    process.env.CLAUDE_CONFIG_DIR = root
    requests = []
    starts = []
    launches = []
    entered = Promise.withResolvers<void>()
    release = Promise.withResolvers<void>()
    joined = Promise.withResolvers<void>()
    let claims = 0
    spies = [
      spyOn(sessionService, 'claimPlaceholder').mockImplementation(() => {
        if (++claims === 2) joined.resolve()
      }),
      spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null),
      spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(root).mockImplementationOnce(async () => {
        entered.resolve()
        await release.promise
        return join(root, 'first')
      }),
      spyOn(conversationService, 'hasSession').mockReturnValue(false),
      spyOn(conversationService, 'startSession').mockImplementation(async (_id, cwd) => { starts.push(cwd) }),
      spyOn(teamRuntime, 'notifyTeamPlanLeader').mockResolvedValue(undefined),
      spyOn(teamRuntime, 'launchTeamPlanRuntime').mockImplementation(async item => {
        launches.push(item.planId)
        return { memberIds: { worker: 'child' } }
      }),
    ]
    plan = await review(1)
  })

  async function settle() {
    const deadline = Date.now() + 2000
    while (teamPlanService.hasActiveOperations() && Date.now() < deadline) await Bun.sleep(5)
    expect(teamPlanService.hasActiveOperations()).toBe(false)
  }

  async function waitForPreparation(signal: Promise<void>, response: Promise<Response>) {
    await Promise.race([signal, response.then(result => {
      throw new Error(`Approval returned ${result.status} before reaching the startup barrier`)
    })])
  }

  afterEach(async () => {
    release.resolve()
    try {
      await Promise.allSettled(requests)
      await settle()
    } finally {
      __resetWebSocketHandlerStateForTests()
      for (const spy of spies.reverse()) spy.mockRestore()
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  test.each(['return', 'replacement', 'replay'])('%s can win while the workdir is pending, before startSession', async change => {
    const pending = request(plan, 'first')
    await waitForPreparation(entered.promise, pending)
    if (change === 'return') {
      expect((await request(plan, 'return', 'return')).status).toBe(200)
    } else if (change === 'replacement') {
      expect((await review(2)).planId).not.toBe(plan.planId)
    } else {
      await approveTeamPlan(teamName, { ...plan, expectedRevision: plan.revision }, ' first ', await teamRuntime.validateTeamPlanRuntime(plan))
    }
    const current = await readTeamPlan(teamName)
    release.resolve()
    expect((await pending).status).toBe(change === 'replay' ? 200 : 409)
    expect(await readTeamPlan(teamName)).toEqual(current)
    expect(starts).toEqual([])
    expect(launches).toEqual([])
  })

  test('a waiting approval for the replacement uses its own preparation after the old one is revoked', async () => {
    const previous = request(plan, 'first')
    await waitForPreparation(entered.promise, previous)
    const replacement = await review(2)
    const next = request(replacement, 'second')
    await waitForPreparation(joined.promise, next)
    release.resolve()
    expect((await previous).status).toBe(409)
    expect((await next).status).toBe(200)
    await settle()
    expect((await readTeamPlan(teamName))?.state).toBe('running')
    expect(starts).toEqual([root])
    expect(launches).toEqual([replacement.planId])
  })

  test.each(['success', 'failure'])('concurrent copies share one startSession call and its %s', async outcome => {
    if (outcome === 'failure') {
      spyOn(conversationService, 'startSession').mockImplementationOnce(async (_id, cwd) => {
        starts.push(cwd)
        throw new Error('lead unavailable')
      })
    }
    const first = request(plan, 'first')
    await waitForPreparation(entered.promise, first)
    const duplicate = request(plan, ' first ')
    await waitForPreparation(joined.promise, duplicate)
    release.resolve()
    const responses = await Promise.all([first, duplicate])
    expect(starts).toEqual([join(root, 'first')])
    if (outcome === 'failure') {
      for (const response of responses) {
        expect(response.status).toBe(409)
        expect(await response.text()).toContain('lead unavailable')
      }
      expect(await readTeamPlan(teamName)).toEqual(plan)
      expect(launches).toEqual([])
      expect((await request(plan, 'first')).status).toBe(200)
      expect(starts).toEqual([join(root, 'first'), root])
    } else {
      expect(responses.map(response => response.status)).toEqual([200, 200])
    }
    await settle()
    expect(launches).toEqual([plan.planId])
  })
})
