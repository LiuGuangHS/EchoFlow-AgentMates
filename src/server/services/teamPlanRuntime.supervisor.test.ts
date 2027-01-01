import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { teamStopTarget, type TeamStopTarget } from '../../shared/stopTarget.js'
import type { TeamPlanRecord } from '../../shared/teamPlan.js'
import { resetTerminalShellEnvironmentCacheForTests } from '../../utils/terminalShellEnvironment.js'

type CliRuntime = 'bundled' | 'installed' | 'legacy'
const fixtureProvider = { presetId: 'custom', apiFormat: 'anthropic', runtimeKind: 'anthropic_compatible' } as const

let home: string
let originalEnv: NodeJS.ProcessEnv
beforeEach(async () => {
  originalEnv = { ...process.env }
  home = await realpath(await mkdtemp(join(tmpdir(), 'team-supervisor-')))
  process.env.HOME = home
  process.env.CLAUDE_CONFIG_DIR = home
  process.env.ECHOFLOW_DISABLE_TERMINAL_SHELL_ENV = '1'
  delete process.env.ECHOFLOW_CLAUDE_CODE_RUNTIME_CONFIG
  // The lead fixture's own model call lands mid-test, as it does on a loaded CI
  // runner. Assertions about members must not depend on when the lead speaks.
  process.env.FIXTURE_LEAD_MODEL_DELAY_MS = '300'
  process.env.CLAUDE_CLI_PATH = join(import.meta.dir, '__fixtures__', 'team-worker-cli.ts')
  resetTerminalShellEnvironmentCacheForTests()
})
afterEach(async () => {
  const runtime = await import('./teamPlanRuntime.js')
  runtime.setTeamRuntimeTimingForTests(null)
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  resetTerminalShellEnvironmentCacheForTests()
  await rm(home, { recursive: true, force: true })
})

test('worker failures are classified as transient only for provider and transport hiccups', async () => {
  const { isTransientWorkerFailure } = await import('./teamPlanRuntime.js')
  for (const text of [
    'API Error: {"type":"error","error":{"type":"stream_truncated","message":"OpenAI Chat upstream stream ended without finish_reason"}}',
    'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}',
    'API Error: 502 Bad Gateway',
    'Request timed out',
    'API Error: Connection error.',
    'Repeated 529 Overloaded errors',
    'API Error: 429 Too Many Requests',
  ]) expect(isTransientWorkerFailure(text)).toBe(true)
  for (const text of [
    '',
    'Prompt is too long',
    'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
    'Credit balance is too low',
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"bad tool"}}',
    'Reached maximum turns',
    'Done: everything reviewed.',
  ]) expect(isTransientWorkerFailure(text)).toBe(false)
})

type Harness = Awaited<ReturnType<typeof startHarness>>

/**
 * A real ConversationService with fixture worker CLIs over a loopback SDK
 * bridge. `respond` decides how each upstream "model" call ends.
 */
async function startHarness(memberNames: string[], options: {
  tasks?: Array<{ id: string; subject: string; ownerId: string; dependencies: string[] }>
  /** Members expected to get their instructions at launch (default: all). */
  instructedAtLaunch?: string[]
  /** Hold the initial member reply while an independently delayed lead speaks. */
  initialMemberReply?: Promise<void>
  /** Keep user turns in flight after the lead's initial launch notice. */
  followupLeadReply?: Promise<void>
  cliRuntime?: CliRuntime
} = {}) {
  const { conversationService: service } = await import('./conversationService.js')
  const { ProviderService } = await import('./providerService.js')
  const { launchTeamPlanRuntime } = await import('./teamPlanRuntime.js')
  const { writeTeamFileAsync, getTeamDir } = await import('../../utils/swarm/teamHelpers.js')
  const { beginTaskListLifecycle, withTaskListLifecycleLock, getCanonicalTeamTaskListId } = await import('../../utils/tasks.js')
  // Only members' model calls are recorded and answered from `replies`. The lead
  // fixture calls the same upstream (launch tells it the team is running) at a
  // time of its own choosing; counted together, its late request became the
  // "last" request or took a reply scripted for a member.
  const requests: Array<{ agent: string; resumed: string | null; prompt: string; model?: string }> = []
  const leadRequests: Array<{ prompt: string }> = []
  const replies: string[] = []
  let held: Promise<void> | undefined
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json() as { agent?: string | null; resumed?: string | null; prompt?: unknown; model?: string }
    if (!body.agent || !memberNames.includes(body.agent)) {
      leadRequests.push({ prompt: JSON.stringify(body.prompt ?? '') })
      if (leadRequests.length > 1 && options.followupLeadReply) await options.followupLeadReply
      return new Response('fixture result')
    }
    const initialMemberRequest = !requests.some(item => item.agent === body.agent)
    requests.push({ agent: body.agent, resumed: body.resumed ?? null, prompt: JSON.stringify(body.prompt ?? ''), model: body.model })
    if (initialMemberRequest) await options.initialMemberReply
    await held
    return new Response(replies.shift() ?? 'fixture result')
  } })
  const sockets = new Map<string, Parameters<typeof service.attachSdkConnection>[1]>()
  const bridge = Bun.serve<{ id: string }>({ hostname: '127.0.0.1', port: 0,
    fetch(request, server) {
      const url = new URL(request.url)
      const id = url.pathname.split('/').pop()!
      if (!service.authorizeSdkConnection(id, url.searchParams.get('token'))) return new Response('denied', { status: 401 })
      return server.upgrade(request, { data: { id } }) ? undefined : new Response('bad', { status: 400 })
    },
    websocket: {
      open(ws) {
        sockets.set(ws.data.id, ws)
        service.attachSdkConnection(ws.data.id, ws)
      },
      message(ws, msg) { service.handleSdkPayload(ws.data.id, String(msg)) },
      close(ws) {
        if (sockets.get(ws.data.id) === ws) sockets.delete(ws.data.id)
        service.detachSdkConnection(ws.data.id, ws)
      },
    },
  })
  const oldPort = ProviderService.getServerPort()
  ProviderService.setServerPort(bridge.port!)
  const provider = await new ProviderService().addProvider({ ...fixtureProvider, name: 'local', baseUrl: upstream.url.toString(), apiKey: 'fake', models: { main: 'cheap', sonnet: 'cheap', opus: 'capable', haiku: 'cheap' } })
  const parentId = `parent-${crypto.randomUUID()}`
  const teamName = `team-${crypto.randomUUID().slice(0, 8)}`
  const createdAt = Date.now()
  await writeTeamFileAsync(teamName, { name: teamName, createdAt, leadAgentId: `team-lead@${teamName}`, leadSessionId: parentId, members: [] } as any)
  const taskListId = getCanonicalTeamTaskListId(teamName)
  await withTaskListLifecycleLock(taskListId, () => beginTaskListLifecycle(taskListId, { teamName, createdAt, leadSessionId: parentId }))
  const config = join(home, 'claude-code-runtime.json')
  if (options.cliRuntime && options.cliRuntime !== 'legacy') process.env.ECHOFLOW_CLAUDE_CODE_RUNTIME_CONFIG = config
  // The lead is a fixture process too; it only needs to answer control requests.
  await service.startSession(parentId, home, `ws://127.0.0.1:${bridge.port}/sdk/${parentId}?token=parent`, {
    providerId: provider.id, model: 'cheap',
    cliRuntimeId: options.cliRuntime === 'legacy' ? undefined : options.cliRuntime,
    teamWorker: { parentSessionId: 'external', teamName: 'lead-fixture', memberId: 'lead', name: 'leader', systemPrompt: 'lead fixture' },
  })
  // A lead started via the legacy override can outlive a later global selection.
  if (options.cliRuntime === 'legacy') process.env.ECHOFLOW_CLAUDE_CODE_RUNTIME_CONFIG = config
  const leaderRuntime = { providerId: provider.id, modelId: 'cheap' }
  const memberRuntime = options.cliRuntime
    ? {
        providerId: (await new ProviderService().addProvider({
          ...fixtureProvider, name: 'member', baseUrl: new URL('/member', upstream.url).href, apiKey: 'fake-member',
          models: { main: 'member-model', sonnet: 'member-model', opus: 'member-model', haiku: 'member-model' },
        })).id,
        modelId: 'member-model', effortLevel: 'high',
      }
    : leaderRuntime
  const members = memberNames.map(name => ({ id: name, name, agentType: 'research', prompt: `Work as ${name}`, runtime: memberRuntime, agentSnapshot: { systemPrompt: 'Read only', tools: ['Read'] } }))
  const tasks = options.tasks ?? memberNames.map(name => ({ id: `task-${name}`, subject: `Task for ${name}`, ownerId: name, dependencies: [] }))
  const planId = crypto.randomUUID()
  const plan = { schemaVersion: 1, planId, sessionId: parentId, teamName, incarnationId: createHash('sha256').update(JSON.stringify([teamName, parentId, createdAt])).digest('hex'), revision: 2, state: 'launching', workDir: home, members, tasks, leaderRuntime, createdAt, updatedAt: createdAt, approvedSnapshot: { revision: 1, members, tasks, leaderRuntime, approvedAt: Date.now(), requestId: 'approve' } } as any
  await writeFile(join(getTeamDir(teamName), 'plan.json'), JSON.stringify(plan))
  const { memberIds } = await launchTeamPlanRuntime(plan)
  // The service records the running state the way TeamPlanService does after launch.
  await writeFile(join(getTeamDir(teamName), 'plan.json'), JSON.stringify({ ...plan, state: 'running', revision: 3, launch: { status: 'running', memberIds } }))
  const waitFor = async (condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 8000) => {
    const end = Date.now() + timeoutMs
    while (!(await condition()) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20))
    if (!(await condition())) throw new Error(`Timed out waiting for ${label}`)
  }
  const instructed = options.instructedAtLaunch ?? memberNames
  await waitFor(() => instructed.every(name => requests.some(request => request.prompt.includes(`Work as ${name}`))), 'initial member turns')
  return {
    service, teamName, parentId, planId, memberIds, requests, leadRequests, replies, waitFor, providerId: provider.id, upstreamUrl: upstream.url.toString(),
    memberRequests(name: string) {
      return requests.filter(request => request.agent === name)
    },
    detachSdk(id: string) {
      const socket = sockets.get(id)
      if (!socket) throw new Error('Fixture SDK is not attached')
      service.detachSdkConnection(id, socket)
      return () => service.attachSdkConnection(id, socket)
    },
    /** Keeps model replies (and so member turns) pending until released. */
    holdReplies() {
      let release!: () => void
      held = new Promise(resolve => { release = resolve })
      return () => { held = undefined; release() }
    },
    async teamMember(name: string) {
      const { readTeamFile } = await import('../../utils/swarm/teamHelpers.js')
      return readTeamFile(teamName)?.members.find(member => member.name === name)
    },
    async leadNotifications() {
      const { readMailbox } = await import('../../utils/teammateMailbox.js')
      return (await readMailbox('team-lead', teamName)).map(message => {
        try { return { from: message.from, ...JSON.parse(message.text) } } catch { return { from: message.from, text: message.text } }
      })
    },
    async cleanup() {
      const runtime = await import('./teamPlanRuntime.js')
      await runtime.stopTeamPlanRuntime(planId)
      await service.stopAllSessionsAndWait(1000)
      ProviderService.setServerPort(oldPort)
      bridge.stop(true)
      upstream.stop(true)
    },
  }
}

/**
 * The user sends the lead a message. The lead here is a fixture whose turns
 * would call the fake model too, so what the runtime tells it is recorded
 * instead of delivered.
 */
async function userMessagesLead(h: Harness, toLead: string[] = []) {
  const { noteLeadUserMessage } = await import('./teamPlanRuntime.js')
  const send = h.service.sendMessage.bind(h.service)
  const spy = spyOn(h.service, 'sendMessage').mockImplementation(async (...args: Parameters<typeof send>) => {
    if (args[0] !== h.parentId) return send(...args)
    toLead.push(String(args[1]))
    return true
  })
  try {
    await noteLeadUserMessage(h.parentId)
  } finally {
    spy.mockRestore()
  }
  return toLead
}

async function messageMember(h: Harness, to: string, from: string, text: string) {
  const { writeToMailbox } = await import('../../utils/teammateMailbox.js')
  await writeToMailbox(to, { from, text, timestamp: new Date().toISOString() }, h.teamName)
}

async function planRequest(h: Harness, action?: 'pause' | 'resume' | 'recover' | 'end' | 'approve', body?: object) {
  const { handleTeamsApi } = await import('../api/teams.js')
  const url = new URL(action
    ? `http://127.0.0.1/api/teams/${h.teamName}/plan/${action}`
    : `http://127.0.0.1/api/teams/session/${h.parentId}/plan`)
  const response = await handleTeamsApi(new Request(url, action
    ? { method: 'POST', body: JSON.stringify(body) } : {}), url, url.pathname.slice(1).split('/'))
  return { status: response.status, ...await response.json() as {
    plan: TeamPlanRecord
    control?: ReturnType<typeof import('./teamPlanRuntime.js').teamRuntimeView>
  } }
}

function requireControl({ status, control }: Awaited<ReturnType<typeof planRequest>>) {
  if (!control) throw new Error(`Expected team runtime control (HTTP ${status})`)
  return control
}

function requireApprovedSnapshot(plan: TeamPlanRecord) {
  if (!plan.approvedSnapshot) throw new Error(`Expected approved snapshot for plan ${plan.planId}`)
  return plan.approvedSnapshot
}

async function interruptTeam(harness: Harness) {
  const runtime = await import('./teamPlanRuntime.js')
  await runtime.stopTeamPlanRuntimesForParent(harness.parentId)
  const { plan } = await planRequest(harness)
  expect(plan.state).toBe('interrupted')
  return {
    sessionId: plan.sessionId, planId: plan.planId, incarnationId: plan.incarnationId,
    expectedRevision: plan.revision, requestId: 'recover-once',
  }
}

test('interrupted recovery freezes uncertain mail, repairs accepted mail and resumes only the selection', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { mutateTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
  const { readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  const { receiptKey } = await import('./teamRuntimeControl.js')
  const harness = await startHarness(['reader', 'writer', 'review'])
  try {
    const action = await interruptTeam(harness)
    for (const name of ['reader', 'writer', 'review']) {
      await messageMember(harness, name, 'user', 'Prior ' + name)
      const keys = (await readUnreadMessages(name, harness.teamName)).map(receiptKey)
      await mutateTeamFileAsync(harness.teamName, team => ({
        ...team, members: team.members.map(entry => entry.name !== name || name === 'writer' ? entry : {
          ...entry, mailDelivery: { id: name, keys, brief: false, state: name === 'review' ? 'sending' : 'accepted' },
        }),
      }))
    }
    const results = await Promise.all([planRequest(harness, 'recover', action), planRequest(harness, 'recover', action)])
    expect(results.some(result => result.status === 200)).toBe(true)
    expect(results.every(result => [200, 409].includes(result.status))).toBe(true)
    runtime.forgetTeamPlanRuntimesForTests()
    const restored = await planRequest(harness, 'recover', action)
    expect(restored.plan.revision).toBe(action.expectedRevision + 1)
    expect(restored.control).toMatchObject({ state: 'paused', revision: 1, members: [
      { id: 'reader', state: 'paused', selectable: true },
      { id: 'writer', state: 'paused', selectable: true },
      { id: 'review', state: 'unknown', selectable: false },
    ] })
    expect(await readUnreadMessages('reader', harness.teamName)).toHaveLength(0)
    expect(harness.requests).toHaveLength(3)
    const resume = { ...action, expectedRevision: restored.plan.revision, controlRevision: 1, requestId: 'continue' }
    expect((await planRequest(harness, 'resume', { ...resume, members: [{ id: 'review', sessionId: harness.memberIds.review }] })).status).toBe(409)
    expect((await planRequest(harness, 'resume', { ...resume, members: [{ id: 'writer', sessionId: harness.memberIds.writer }] })).status).toBe(200)
    await harness.waitFor(() => harness.requests.length > 3, 'selected member')
    expect(harness.requests.slice(3)).toMatchObject([{ agent: 'writer', prompt: expect.stringContaining('Prior writer') }])
  } finally {
    await harness.cleanup()
  }
}, 30_000)

test('interrupted recovery survives restart between the paused roster and the plan commit', async () => {
  const locks = await import('../../utils/lockfile.js')
  const runtime = await import('./teamPlanRuntime.js')
  const { getTeamDir, readTeamFile } = await import('../../utils/swarm/teamHelpers.js')
  const harness = await startHarness(['reader'])
  try {
    const action = await interruptTeam(harness)
    const replace = locks.replaceLockedFile
    const failure = spyOn(locks, 'replaceLockedFile').mockImplementation(async (path, content) => {
      if (path === join(getTeamDir(harness.teamName), 'plan.json')) throw new Error('fixture interrupted commit')
      await replace(path, content)
    })
    try {
      expect((await planRequest(harness, 'recover', action)).status).toBe(500)
    } finally {
      failure.mockRestore()
    }
    expect(readTeamFile(harness.teamName)).toMatchObject({ runtimeControl: { state: 'paused', revision: 1 } })
    runtime.forgetTeamPlanRuntimesForTests()
    expect((await planRequest(harness)).plan.state).toBe('interrupted')
    const restored = await planRequest(harness, 'recover', action)
    expect(restored.control).toMatchObject({ state: 'paused', revision: 1 })
    expect(harness.requests).toHaveLength(1)
  } finally {
    await harness.cleanup()
  }
}, 30_000)

test('interrupted recovery keeps an archived parent dormant until the whole roster is paused', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { getTeamDir } = await import('../../utils/swarm/teamHelpers.js')
  const harness = await startHarness(['reader', 'writer'])
  try {
    const action = await interruptTeam(harness)
    const { plan } = await planRequest(harness)
    const parentPlanId = crypto.randomUUID()
    const directory = getTeamDir(harness.teamName)
    const snapshot = requireApprovedSnapshot(plan)
    await writeFile(join(directory, 'plan-' + parentPlanId + '.json'), JSON.stringify({
      ...plan, planId: parentPlanId, state: 'running', approvedSnapshot: { ...snapshot, members: snapshot.members.slice(0, 1) },
    }))
    await writeFile(join(directory, 'plan.json'), JSON.stringify({
      ...plan, parentPlanId, approvedSnapshot: { ...snapshot, members: snapshot.members.slice(1) },
    }))
    expect(await runtime.rehydrateTeamPlanRuntimesForSession(harness.parentId)).toBe(false)
    expect(runtime.isTeamPlanRuntimeActive(parentPlanId)).toBe(false)
    const recovered = await planRequest(harness, 'recover', action)
    expect(recovered.control?.members.map(member => member.state)).toEqual(['paused', 'paused'])
    expect(runtime.isTeamPlanRuntimeActive(parentPlanId)).toBe(true)
  } finally {
    await runtime.stopTeamPlanRuntimesForParent(harness.parentId)
    await harness.cleanup()
  }
}, 30_000)

test('interrupted recovery refuses a missing approved member before changing the plan', async () => {
  const { mutateTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
  const harness = await startHarness(['reader', 'writer'])
  try {
    const action = await interruptTeam(harness)
    await mutateTeamFileAsync(harness.teamName, team => {
      team.members = team.members.filter(entry => entry.name !== 'writer')
    })
    const refused = await planRequest(harness, 'recover', action)
    expect(refused.status).toBe(409)
    expect(refused.control).toBeUndefined()
    expect(() => requireControl(refused)).toThrow('Expected team runtime control (HTTP 409)')
    expect((await planRequest(harness)).plan).toMatchObject({ state: 'interrupted', revision: action.expectedRevision })
  } finally {
    await harness.cleanup()
  }
}, 30_000)

test('pause reports partial when a member process has not confirmed exit', async () => {
  const h = await startHarness(['reader'])
  try {
    const { plan } = await planRequest(h)
    const stop = h.service.stopSessionAndWait.bind(h.service)
    const shutdown = spyOn(h.service, 'stopSessionAndWait').mockImplementation(async (...args) => {
      if (args[2]?.requireExit) throw new Error('exit unconfirmed')
      await stop(...args)
    })
    try {
      const pause = await planRequest(h, 'pause', {
        sessionId: h.parentId, planId: h.planId, incarnationId: plan.incarnationId,
        expectedRevision: plan.revision, requestId: 'pause-without-exit', controlRevision: 0,
      })
      expect(pause.control?.state).toBe('partial')
      expect(h.service.hasSession(h.memberIds.reader!)).toBe(true)
      expect((await h.teamMember('reader'))?.terminated).not.toBe(true)
    } finally {
      shutdown.mockRestore()
    }
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a late worker exit releases only the pending pause, never an unrelated unknown hold', async () => {
  const { mutateTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
  const { ProcessExitUnconfirmedError } = await import('./conversationService.js')
  const h = await startHarness(['reader', 'writer'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 2, 'initial results')
    await mutateTeamFileAsync(h.teamName, team => ({
      ...team, members: team.members.map(entry => entry.name === 'writer' ? { ...entry, hold: 'unknown' } : entry),
    }))
    const { plan } = await planRequest(h)
    const identity = { sessionId: h.parentId, planId: h.planId, incarnationId: plan.incarnationId, expectedRevision: plan.revision }
    const shutdown = spyOn(h.service, 'stopSessionAndWait').mockImplementation(async id => {
      throw new ProcessExitUnconfirmedError(id)
    })
    try {
      const pause = await planRequest(h, 'pause', { ...identity, requestId: 'pause', controlRevision: 0 })
      expect(pause.control).toMatchObject({ state: 'partial', members: [
        { id: 'reader', state: 'unknown', selectable: false },
        { id: 'writer', state: 'unknown', selectable: false },
      ] })
      expect(h.service.hasSession(h.memberIds.reader!)).toBe(true)
    } finally {
      shutdown.mockRestore()
    }
    const reader = { id: 'reader', sessionId: h.memberIds.reader! }
    const writer = { id: 'writer', sessionId: h.memberIds.writer! }
    await h.service.stopSessionAndWait(writer.sessionId, undefined, { requireExit: true })
    await h.service.stopSessionAndWait(reader.sessionId, undefined, { requireExit: true })
    await h.waitFor(async () => requireControl(await planRequest(h)).members.some(member =>
      member.id === reader.id && member.selectable), 'late exit reconciled')
    const control = requireControl(await planRequest(h))
    expect(control.members).toMatchObject([
      { ...reader, state: 'paused', selectable: true },
      { ...writer, state: 'unknown', selectable: false },
    ])
    expect(await h.teamMember('reader')).toMatchObject({ terminated: true, isActive: false })
    expect(h.requests).toHaveLength(2)
    const resume = { ...identity, controlRevision: control.revision }
    expect((await planRequest(h, 'resume', { ...resume, requestId: 'blocked', members: [writer] })).status).toBe(409)
    expect((await planRequest(h, 'resume', { ...resume, requestId: 'continue', members: [reader] })).status).toBe(200)
    await messageMember(h, 'reader', 'user', 'Continue after late exit')
    await h.waitFor(() => h.memberRequests('reader').length === 2, 'selected reader resumed')
    expect(h.memberRequests('writer')).toHaveLength(1)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('end retains the original intent and roster until the worker confirms exit', async () => {
  const { mutateTeamPlan } = await import('../../utils/swarm/teamPlanStore.js')
  const tasks = await import('../../utils/tasks.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'reader result')
    const { plan } = await planRequest(h)
    const interrupted = await mutateTeamPlan(h.teamName, { ...plan, expectedRevision: plan.revision },
      current => ({ ...current, state: 'interrupted' }))
    const action = {
      sessionId: h.parentId, planId: h.planId, incarnationId: plan.incarnationId,
      expectedRevision: interrupted.revision, requestId: 'end-after-exit',
    }
    const shutdown = spyOn(h.service, 'stopSessionAndWait').mockRejectedValue(new Error('exit unconfirmed'))
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect((await planRequest(h, 'end', action)).status).toBeGreaterThanOrEqual(400)
        expect((await planRequest(h)).plan).toMatchObject({
          state: 'interrupted', pendingEnd: action, revision: action.expectedRevision + 1,
        })
        expect(h.service.hasSession(h.memberIds.reader!)).toBe(true)
        expect((await h.teamMember('reader'))?.sessionId).toBe(h.memberIds.reader)
        expect((await tasks.readTaskListLifecycleState(tasks.getCanonicalTeamTaskListId(h.teamName))).deleted).toBe(false)
      }
      expect(shutdown).toHaveBeenCalledWith(h.memberIds.reader, undefined, expect.objectContaining({ requireExit: true }))
      expect((await planRequest(h, 'end', { ...action, requestId: 'different' })).status).toBe(409)
    } finally {
      shutdown.mockRestore()
    }
    expect((await planRequest(h, 'end', action)).plan.state).toBe('cancelled')
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(false)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('an old launch cannot stop a replacement process using its former member session', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { ProviderService } = await import('./providerService.js')
  const h = await startHarness(['reader'])
  const id = h.memberIds.reader!
  try {
    await h.service.stopSessionAndWait(id, undefined, { requireExit: true })
    await h.service.startSession(id, home, `ws://127.0.0.1:${ProviderService.getServerPort()}/sdk/${id}?token=new`, {
      providerId: h.providerId, model: 'cheap',
      teamWorker: {
        parentSessionId: h.parentId, teamName: h.teamName, memberId: 'reader',
        name: 'reader', systemPrompt: 'Replacement', planId: crypto.randomUUID(),
      },
    })
    await expect(runtime.stopTeamPlanRuntime(h.planId)).rejects.toThrow('Team worker changed')
    expect(h.service.hasSession(id)).toBe(true)
  } finally {
    await h.service.stopSessionAndWait(id, undefined, { requireExit: true })
    await h.cleanup()
  }
}, 30_000)

test('a stale approval for the same plan cannot stop its current worker', async () => {
  const h = await startHarness(['reader'])
  try {
    const { plan } = await planRequest(h)
    const previous = { ...plan, approvedSnapshot: { ...requireApprovedSnapshot(plan), requestId: 'previous' } }
    h.service.sendInterrupt(h.parentId, previous)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(true)
    expect((await h.teamMember('reader'))?.terminated).not.toBe(true)
  } finally {
    await h.cleanup()
  }
}, 30_000)

async function openStopClient(sessionId: string) {
  const { handleWebSocket, __resetWebSocketHandlerStateForTests } = await import('../ws/handler.js')
  const channel = Bun.serve<import('../ws/handler.js').WebSocketData>({
    hostname: '127.0.0.1', port: 0,
    fetch(request, server) {
      return server.upgrade(request, { data: {
        sessionId, channel: 'client', clientKind: 'full', connectedAt: Date.now(),
        sdkToken: null, serverPort: server.port!, serverHost: '127.0.0.1',
      } }) ? undefined : new Response('Upgrade failed', { status: 400 })
    },
    websocket: handleWebSocket,
  })
  const client = new WebSocket(`ws://127.0.0.1:${channel.port}/ws/${sessionId}`)
  const replies: import('../ws/events.js').ServerMessage[] = []
  const turnIds: string[] = []
  client.onmessage = event => {
    const message = JSON.parse(String(event.data))
    if (message.type === 'stop_accepted' || message.type === 'error') replies.push(message)
    if (message.type === 'status' && message.state === 'thinking' && message.stopTurnId) turnIds.push(message.stopTurnId)
  }
  return {
    client, replies, turnIds,
    async close() {
      client.close()
      await channel.stop(true)
      __resetWebSocketHandlerStateForTests()
    },
  }
}

test('a legacy socket can still pause the original team before any addition', async () => {
  const h = await startHarness(['reader'])
  const { client, replies, close } = await openStopClient(h.parentId)
  try {
    await h.waitFor(() => client.readyState === WebSocket.OPEN, 'legacy client')
    client.send(JSON.stringify({ type: 'stop_generation' }))
    await h.waitFor(() => !h.service.hasSession(h.memberIds.reader!) || replies.length > 0, 'original team Stop')
    await h.service.waitForTeamWorkersStopped(h.parentId)
    expect(replies).toEqual([])
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(false)
    expect(await h.teamMember('reader')).toMatchObject({ terminated: true, userStop: { planId: h.planId } })
  } finally {
    await close()
    await h.cleanup()
  }
}, 30_000)

test('a delayed Stop from pending review spares the approved addition until a refreshed Stop', async () => {
  const store = await import('../../utils/swarm/teamPlanStore.js')
  const runtime = await import('./teamPlanRuntime.js')
  const harness = await startHarness(['reader'])
  const sessionId = harness.parentId
  const { client, replies, close } = await openStopClient(sessionId)
  let additionId: string | undefined
  try {
    await harness.waitFor(() => client.readyState === WebSocket.OPEN, 'reviewing window')
    const { plan } = await planRequest(harness)
    await store.mutateTeamPlan(harness.teamName, { ...plan, expectedRevision: plan.revision }, current => ({
      ...current, agentCatalog: { research: { systemPrompt: 'Read only', tools: ['Read'], source: 'built-in', sourceIdentity: { kind: 'builtin' } } },
    }))
    const addition = await store.stageMember(harness.teamName, { ...plan.members[0]!, id: 'writer', name: 'writer', prompt: 'Work as writer' })
    additionId = addition.planId
    const review = await store.submitTeamPlan(harness.teamName, { ...addition, expectedRevision: addition.revision }, {
      tasks: [{ id: 'write', subject: 'Write', ownerId: 'writer', dependencies: [] }],
    })
    const { incarnationId, planId, parentPlanId } = review
    const stop = (team: TeamStopTarget) => JSON.stringify({
      type: 'stop_generation', target: { sessionId, turnId: null, team },
    })
    const delayed = [
      stop(teamStopTarget(review)!),
      stop({ incarnationId, planId, parentPlanId }),
      JSON.stringify({ type: 'stop_generation' }),
    ]
    const approved = await planRequest(harness, 'approve', {
      sessionId, incarnationId, planId, expectedRevision: review.revision, requestId: 'approve-writer',
    })
    expect(approved.status).toBe(200)
    await harness.waitFor(async () => (await store.readTeamPlan(harness.teamName))?.state === 'running' &&
      (await harness.leadNotifications()).some(report => report.from === 'writer'), 'new member result')
    const writer = (await harness.teamMember('writer'))!.sessionId!
    expect(harness.service.hasSession(writer)).toBe(true)
    for (const [index, message] of delayed.entries()) {
      client.send(message)
      await harness.waitFor(() => replies.length > index || !harness.service.hasSession(writer), 'delayed Stop response')
      await harness.service.waitForTeamWorkersStopped(sessionId)
      expect({ reply: replies[index], writerRunning: harness.service.hasSession(writer) }).toMatchObject({
        reply: { type: 'error', code: 'STOP_TARGET_CHANGED' }, writerRunning: true,
      })
      expect(harness.service.hasSession(harness.memberIds.reader!)).toBe(true)
    }
    const { plan: refreshed } = await planRequest(harness)
    client.send(stop(teamStopTarget(refreshed)!))
    await harness.waitFor(() => replies.length > delayed.length, 'refreshed Stop response')
    await harness.service.waitForTeamWorkersStopped(sessionId)
    expect(replies[delayed.length]).toEqual({ type: 'stop_accepted' })
    expect(harness.service.hasSession(writer)).toBe(false)
    expect(harness.service.hasSession(harness.memberIds.reader!)).toBe(false)
  } finally {
    await close()
    if (additionId) await runtime.stopTeamPlanRuntime(additionId)
    await harness.cleanup()
  }
}, 30_000)

test('a legacy Stop revokes a waiting approval and admission rejects a second copy', async () => {
  const store = await import('../../utils/swarm/teamPlanStore.js')
  const runtime = await import('./teamPlanRuntime.js')
  const h = await startHarness(['reader'])
  const drain = Promise.withResolvers<void>()
  const wait = spyOn(h.service, 'waitForTeamWorkersStopped').mockImplementation(() => drain.promise)
  try {
    const { plan } = await planRequest(h)
    const addition = await store.stageMember(h.teamName, { ...plan.members[0]!, id: 'writer', name: 'writer' })
    const draft = await store.replaceTeamPlan(h.teamName, { ...addition, expectedRevision: addition.revision }, {
      tasks: [{ id: 'write', subject: 'Write', ownerId: 'writer', dependencies: [] }],
    })
    const review = await store.submitTeamPlan(h.teamName, { ...draft, expectedRevision: draft.revision })
    const { plan: next } = await store.approveTeamPlan(h.teamName,
      { ...review, expectedRevision: review.revision }, 'before-stop', review)
    const attempts = Promise.allSettled([
      runtime.launchTeamPlanRuntime(next),
      runtime.launchTeamPlanRuntime(structuredClone(next)),
    ])
    const admissions = wait.mock.calls.length
    wait.mockRestore()
    h.service.sendInterrupt(h.parentId)
    drain.resolve()
    await h.service.waitForTeamWorkersStopped(h.parentId)
    const [first, duplicate] = await attempts
    expect(admissions).toBe(1)
    expect(first).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'Team launch authorization has been revoked' }) })
    expect(duplicate).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'Team plan already has a launch in progress' }) })
    expect(await store.readTeamPlan(h.teamName)).toMatchObject({ planId: next.planId, state: 'cancelled' })
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(false)
    expect(h.memberRequests('writer')).toHaveLength(0)
  } finally {
    drain.resolve()
    wait.mockRestore()
    await h.cleanup()
  }
}, 30_000)

test('a legacy Stop cannot revoke an addition approved while the earlier stop drains', async () => {
  const store = await import('../../utils/swarm/teamPlanStore.js')
  const runtime = await import('./teamPlanRuntime.js')
  const h = await startHarness(['reader'])
  const drain = Promise.withResolvers<void>()
  const stop = runtime.stopTeamPlanRuntimesForParent
  const delayed = spyOn(runtime, 'stopTeamPlanRuntimesForParent').mockImplementationOnce(async (...args) => {
    await drain.promise
    return stop(...args)
  })
  try {
    const { plan } = await planRequest(h)
    const addition = await store.stageMember(h.teamName, { ...plan.members[0]!, id: 'writer', name: 'writer' })
    const draft = await store.replaceTeamPlan(h.teamName, { ...addition, expectedRevision: addition.revision }, {
      tasks: [{ id: 'write', subject: 'Write', ownerId: 'writer', dependencies: [] }],
    })
    const review = await store.submitTeamPlan(h.teamName, { ...draft, expectedRevision: draft.revision })
    h.service.sendInterrupt(h.parentId)
    const { plan: next } = await store.approveTeamPlan(h.teamName,
      { ...review, expectedRevision: review.revision }, 'explicit-after-stop', review)
    drain.resolve()
    await h.service.waitForTeamWorkersStopped(h.parentId)
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(false)
    expect(await store.readTeamPlan(h.teamName)).toEqual(next)
  } finally {
    drain.resolve()
    delayed.mockRestore()
    await h.cleanup()
  }
}, 30_000)

test.each(['approved', 'released'])('targeted Stop preserves a later %s plan under the same lead', async phase => {
  const store = await import('../../utils/swarm/teamPlanStore.js')
  const runtime = await import('./teamPlanRuntime.js')
  const h = await startHarness(['reader'])
  let nextId: string | undefined
  try {
    const { plan } = await planRequest(h)
    const addition = await store.stageMember(h.teamName, { ...plan.members[0]!, id: 'writer', name: 'writer' })
    const draft = await store.replaceTeamPlan(h.teamName, { ...addition, expectedRevision: addition.revision }, {
      tasks: [{ id: 'write', subject: 'Write', ownerId: 'writer', dependencies: [] }],
    })
    const review = await store.submitTeamPlan(h.teamName, { ...draft, expectedRevision: draft.revision })
    const { plan: next } = await store.approveTeamPlan(h.teamName,
      { ...review, expectedRevision: review.revision }, 'approve-writer', review)
    nextId = next.planId
    const writer = phase === 'released' ? (await runtime.launchTeamPlanRuntime(next)).memberIds.writer : undefined
    // The WS lookup returned the old plan while the new approval was being committed.
    h.service.sendInterrupt(h.parentId, plan)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(false)
    if (phase === 'released') {
      expect(writer).toBeDefined()
      expect(h.service.hasSession(writer!)).toBe(true)
    }
    expect(await store.readTeamPlan(h.teamName)).toEqual(next)
  } finally {
    if (nextId) await runtime.stopTeamPlanRuntime(nextId)
    await h.cleanup()
  }
}, 30_000)

test('interrupted end retries physical cleanup after the terminal receipt with the original request', async () => {
  const files = await import('node:fs/promises')
  const tasks = await import('../../utils/tasks.js')
  const harness = await startHarness(['reader'])
  try {
    const action = await interruptTeam(harness)
    const listId = tasks.getCanonicalTeamTaskListId(harness.teamName)
    expect((await planRequest(harness, 'end', { ...action, requestId: 'approve' })).status).toBe(409)
    const remove = files.rm
    const failure = spyOn(files, 'rm').mockImplementation(async (path, options) => {
      if (String(path) === tasks.getTasksDir(listId)) throw new Error('fixture cleanup failure')
      await remove(path, options)
    })
    try {
      expect((await planRequest(harness, 'end', action)).status).toBeGreaterThanOrEqual(400)
    } finally {
      failure.mockRestore()
    }
    const terminal = await tasks.readTaskListLifecycleState(listId)
    expect(terminal.deleted).toBe(true)
    const pending = (await planRequest(harness)).plan
    expect(pending).toMatchObject({
      state: 'interrupted', pendingEnd: { requestId: action.requestId },
      requestHistory: [{ operation: 'end', requestId: action.requestId, revision: action.expectedRevision + 1 }],
    })
    expect((await planRequest(harness, 'end', { ...action, feedback: 'changed' })).status).toBe(409)
    expect((await planRequest(harness, 'recover', { ...action, expectedRevision: action.expectedRevision + 1 })).status).toBe(409)
    expect((await planRequest(harness, 'end', { ...action, requestId: 'other' })).status).toBe(409)
    const ended = (await planRequest(harness, 'end', action)).plan
    expect(ended.state).toBe('cancelled')
    expect(ended.requestHistory).toEqual(pending.requestHistory)
    expect((await planRequest(harness)).plan).toBeNull()
    expect((await tasks.readTaskListLifecycleState(listId)).terminals).toEqual(terminal.terminals)
  } finally {
    await harness.cleanup()
  }
}, 30_000)

test('pause and cold recovery only restart a selected pre-delivery failure, keeping approvals and completed tasks frozen', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const locks = await import('../../utils/lockfile.js')
  const { getTeamFilePath } = await import('../../utils/swarm/teamHelpers.js')
  const { readUnreadMessages, readMailboxHistory } = await import('../../utils/teammateMailbox.js')
  const { listTasks, updateTask, getCanonicalTeamTaskListId } = await import('../../utils/tasks.js')
  const h = await startHarness(['done', 'review', 'reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 3, 'initial turns')
    const list = getCanonicalTeamTaskListId(h.teamName)
    const done = (await listTasks(list)).find(task => task.owner === 'done')!
    await updateTask(list, done.id, { status: 'completed' })
    h.service.handleSdkPayload(h.memberIds.review!, JSON.stringify({
      type: 'control_request', request_id: 'approval-1',
      request: { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'tool-1', input: { path: 'fixture' } },
    }))
    expect(h.service.getPendingPermissionRequests(h.parentId)).toMatchObject([{ requestId: 'approval-1' }])
    await h.service.stopSessionAndWait(h.memberIds.reader!)
    process.env.FIXTURE_EXIT_ON_SET_MODEL = 'reader'
    // The roster is visible before the restart finishes releasing its write lock.
    const release = Promise.withResolvers<void>()
    const replace = locks.replaceLockedFile
    const writing = spyOn(locks, 'replaceLockedFile').mockImplementation(async (path, content) => {
      await replace(path, content)
      if (path === getTeamFilePath(h.teamName) && content.includes('Restart failed:')) await release.promise
    })
    try {
      await messageMember(h, 'reader', 'user', 'Unsent instruction')
      await h.waitFor(async () => !!(await h.teamMember('reader'))?.lastError?.includes('Restart failed'), 'failed startup')
      const during = requireControl(await planRequest(h))
      expect(during.state).toBe('resuming')
      expect(during.members.find(member => member.id === 'reader')?.selectable).toBe(false)
    } finally {
      release.resolve()
      writing.mockRestore()
    }
    await h.waitFor(async () => requireControl(await planRequest(h)).members.some(member =>
      member.id === 'reader' && member.state === 'start_failed' && member.selectable), 'restart settled')
    const [unsent] = await readUnreadMessages('reader', h.teamName)
    if (!unsent?.id) throw new Error('Expected the queued instruction with its mailbox ID')
    expect(unsent).toMatchObject({ from: 'user', text: 'Unsent instruction' })
    const { plan } = await planRequest(h)
    const identity = { sessionId: h.parentId, planId: h.planId, incarnationId: plan.incarnationId, expectedRevision: plan.revision }
    const pause = await planRequest(h, 'pause', { ...identity, requestId: 'freeze-1', controlRevision: 0 })
    expect(pause.status).toBe(200)
    expect(pause.control).toMatchObject({ state: 'paused', members: [
      { id: 'done', state: 'completed', selectable: false },
      { id: 'review', state: 'waiting_approval', requestIds: ['approval-1'], selectable: false },
      { id: 'reader', state: 'start_failed', selectable: true },
    ] })
    runtime.forgetTeamPlanRuntimesForTests()
    delete process.env.FIXTURE_EXIT_ON_SET_MODEL
    await messageMember(h, 'done', 'user', 'Do not run this')
    await messageMember(h, 'review', 'team-lead', 'Do not bypass approval')
    const starts = spyOn(h.service, 'startSession')
    try {
      const restored = await planRequest(h)
      expect(restored.control).toEqual(pause.control)
      await Bun.sleep(600)
      expect(starts).not.toHaveBeenCalled()
      const resume = { ...identity, controlRevision: requireControl(restored).revision, requestId: 'continue-1',
        members: [{ id: 'reader', sessionId: h.memberIds.reader, runtime: { providerId: h.providerId, modelId: 'opus' } }] }
      const wrong = await planRequest(h, 'resume', { ...resume, members: [{ id: 'review', sessionId: h.memberIds.review }] })
      expect(wrong.status).toBe(409)
      const rejected = await planRequest(h, 'resume', { ...resume, requestId: 'bad-model', members: [
        { ...resume.members[0], runtime: { providerId: h.providerId, modelId: 'inherit' } },
      ] })
      expect(rejected.status).toBe(400)
      expect((await planRequest(h)).plan).toEqual(plan)
      const result = await planRequest(h, 'resume', resume)
      expect(result.status).toBe(200)
      expect(requireControl(result).state).toBe('partial')
      const approvedSnapshot = requireApprovedSnapshot(result.plan)
      expect(approvedSnapshot.requestId).toBe('approve')
      expect(approvedSnapshot.members.map(member => member.runtime.modelId)).toEqual(['cheap', 'cheap', 'capable'])
      expect((await planRequest(h, 'resume', resume)).status).toBe(200)
      expect((await planRequest(h, 'resume', { ...resume, members: [{ id: 'review', sessionId: h.memberIds.review }] })).status).toBe(409)
      await h.waitFor(async () => h.requests.length > 3 && !(await readUnreadMessages('reader', h.teamName)).length, 'one accepted instruction')
      expect(starts.mock.calls.map(([id]) => id)).toEqual([h.memberIds.reader])
      expect(h.requests.slice(3)).toMatchObject([{ agent: 'reader', model: 'capable', resumed: h.memberIds.reader, prompt: expect.stringContaining('Unsent instruction') }])
      expect((await readMailboxHistory('reader', h.teamName)).filter(message => message.id === unsent.id)).toMatchObject([{ read: true }])
      expect((await listTasks(list)).find(task => task.id === done.id)?.status).toBe('completed')
      expect(requireControl(await planRequest(h)).members[1]).toMatchObject({ state: 'waiting_approval', requestIds: ['approval-1'] })
    } finally { starts.mockRestore() }
  } finally { await h.cleanup() }
}, 30_000)

test('cold recovery without a pause freezes finished work and unresolved approvals, including direct model edits', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { listTasks, updateTask, getCanonicalTeamTaskListId } = await import('../../utils/tasks.js')
  const { handleTeamsApi } = await import('../api/teams.js')
  const h = await startHarness(['done', 'review', 'reader'])
  const updateModel = async (agent: string, fields: object = {}) => {
    const url = new URL(`http://127.0.0.1/api/teams/${h.teamName}/members/${agent}/runtime`)
    return handleTeamsApi(new Request(url, { method: 'PATCH', body: JSON.stringify({
      providerId: h.providerId, modelId: 'opus', ...fields,
    }) }), url, url.pathname.slice(1).split('/'))
  }
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 3, 'initial turns')
    const list = getCanonicalTeamTaskListId(h.teamName)
    const done = (await listTasks(list)).find(task => task.owner === 'done')!
    await updateTask(list, done.id, { status: 'completed' })
    h.service.handleSdkPayload(h.memberIds.review!, JSON.stringify({
      type: 'control_request', request_id: 'pending-tool',
      request: { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'tool', input: {} },
    }))
    await h.waitFor(async () => JSON.stringify(await h.teamMember('review')).includes('pending-tool'), 'approval persisted')
    expect((await updateModel('review')).status).toBe(409)
    expect((await updateModel('reader@another-team')).status).toBe(409)
    expect((await updateModel('reader', { sessionId: 'retired' })).status).toBe(409)
    expect((await updateModel('reader', { incarnationId: 'retired' })).status).toBe(409)
    runtime.forgetTeamPlanRuntimesForTests()
    await Promise.all(Object.values(h.memberIds).map(id => h.service.stopSessionAndWait(id)))
    await messageMember(h, 'done', 'user', '/compact')
    await messageMember(h, 'review', 'user', 'unresolved request')
    const starts = spyOn(h.service, 'startSession')
    try {
      const restored = await planRequest(h)
      expect(requireControl(restored).members).toMatchObject([
        { state: 'completed', selectable: false },
        { state: 'waiting_approval', requestIds: ['pending-tool'], selectable: false },
        { state: 'stopped', selectable: false },
      ])
      expect((await updateModel('done')).status).toBe(409)
      expect((await updateModel('review')).status).toBe(409)
      await Bun.sleep(650)
      expect(starts).not.toHaveBeenCalled()
      expect((await planRequest(h)).plan.approvedSnapshot?.members.map(member => member.runtime.modelId)).toEqual(['cheap', 'cheap', 'cheap'])
    } finally { starts.mockRestore() }
  } finally { await h.cleanup() }
}, 30_000)

test('each selected restart settles independently and a rejected model keeps its original review', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { mutateTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
  const h = await startHarness(['reader', 'writer', 'later'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 3, 'initial turns')
    runtime.forgetTeamPlanRuntimesForTests()
    await Promise.all(Object.values(h.memberIds).map(id => h.service.stopSessionAndWait(id)))
    await mutateTeamFileAsync(h.teamName, team => ({
      ...team, members: team.members.map(entry => ({ ...entry, hold: 'start_failed', terminated: true })),
    }))
    const current = await planRequest(h)
    const { plan } = current
    const control = requireControl(current)
    const identity = { sessionId: h.parentId, planId: h.planId, incarnationId: plan.incarnationId,
      expectedRevision: plan.revision, controlRevision: control.revision, requestId: 'two-at-once' }
    const request = { ...identity, members: ['reader', 'writer'].map(id => ({
      id, sessionId: h.memberIds[id], runtime: { providerId: h.providerId, modelId: 'opus' },
    })) }
    process.env.FIXTURE_EXIT_ON_SET_MODEL = 'writer'
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    const start = h.service.startSession.bind(h.service)
    const starts = spyOn(h.service, 'startSession').mockImplementation(async (...args: Parameters<typeof start>) => {
      if (args[0] === h.memberIds.writer) await wait
      return start(...args)
    })
    const applying = planRequest(h, 'resume', request)
    try {
      await h.waitFor(async () => (await h.teamMember('reader'))?.model === 'capable', 'independent successful restart')
      const during = requireControl(await planRequest(h))
      expect(during.state).toBe('resuming')
      expect(during.members[0]?.finishedAt).toBeNumber()
      expect(during.members[1]?.finishedAt).toBeUndefined()
      expect(during.members[1]?.runtime.modelId).toBe('cheap')
      expect((await planRequest(h, 'resume', request)).status).toBe(409)
      release()
      const result = await applying
      expect(result.control).toMatchObject({ state: 'partial', members: [
        { id: 'reader', state: 'idle', runtime: { modelId: 'capable' } },
        { id: 'writer', state: 'start_failed', selectable: true, runtime: { modelId: 'cheap' } },
        { id: 'later', state: 'start_failed', selectable: true, runtime: { modelId: 'cheap' } },
      ] })
      const [reader, writer, later] = requireControl(result).members
      if (reader?.finishedAt === undefined || writer?.finishedAt === undefined || !later) {
        throw new Error('Expected reader and writer completion times and the deferred member')
      }
      expect(writer.finishedAt).toBeGreaterThanOrEqual(reader.finishedAt)
      expect(later.startedAt).toBeUndefined()
      const original = requireApprovedSnapshot(plan)
      const resumed = requireApprovedSnapshot(result.plan)
      expect(original.members[1]?.id).toBe('writer')
      expect(resumed.members[1]).toEqual(original.members[1])
      expect(resumed.tasks).toEqual(original.tasks)
      expect((await planRequest(h, 'resume', request)).status).toBe(200)
      expect(starts.mock.calls.map(([id]) => id).sort()).toEqual([h.memberIds.reader, h.memberIds.writer].sort())
      expect(h.requests).toHaveLength(3)
    } finally {
      release()
      await applying
      starts.mockRestore()
    }
  } finally { await h.cleanup() }
}, 30_000)

test('a frozen team refuses direct commands and model changes until the chosen member is released', async () => {
  const h = await startHarness(['reader', 'writer'])
  const runtime = await import('./teamPlanRuntime.js')
  const { handleTeamsApi } = await import('../api/teams.js')
  const { readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 2, 'initial reports')
    const { plan } = await planRequest(h)
    const identity = { sessionId: h.parentId, planId: h.planId, incarnationId: plan.incarnationId, expectedRevision: plan.revision }
    expect((await planRequest(h, 'pause', { ...identity, requestId: 'pause', controlRevision: 0 })).status).toBe(200)
    const send = async (member: string, sessionId: string) => {
      const url = new URL(`http://127.0.0.1/api/teams/${h.teamName}/members/${member}@${h.teamName}/messages`)
      return (await handleTeamsApi(new Request(url, { method: 'POST', body: JSON.stringify({
        content: '/compact', sessionId, incarnationId: plan.incarnationId,
      }) }), url, url.pathname.slice(1).split('/'))).status
    }
    expect(await send('reader', h.memberIds.reader!)).toBe(409)
    expect(await readUnreadMessages('reader', h.teamName)).toHaveLength(0)
    await expect(runtime.changeTeamMemberRuntime(h.teamName, 'writer', { modelId: 'opus', providerId: h.providerId })).rejects.toThrow()
    const resumed = await planRequest(h, 'resume', { ...identity, requestId: 'one', controlRevision: 1,
      members: [{ id: 'reader', sessionId: h.memberIds.reader, runtime: { providerId: h.providerId, modelId: 'opus' } }],
    })
    expect(resumed.control).toMatchObject({ state: 'partial', members: [
      { id: 'reader', state: 'stopped', runtime: { modelId: 'capable' } },
      { id: 'writer', state: 'paused', runtime: { modelId: 'cheap' } },
    ] })
    expect(await send('writer', h.memberIds.writer!)).toBe(409)
    expect(await send('reader', h.memberIds.writer!)).toBe(409)
    await Bun.sleep(550)
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(false)
    expect(h.service.hasSession(h.memberIds.writer!)).toBe(false)
    expect(await send('reader', h.memberIds.reader!)).toBe(200)
    await h.waitFor(() => h.memberRequests('reader').length > 1, 'explicit command')
    expect(h.requests.slice(2)).toMatchObject([{ agent: 'reader', resumed: h.memberIds.reader, model: 'capable' }])
  } finally { await h.cleanup() }
}, 30_000)

test('an in-flight direct model change excludes another edit and pause and clears answered permission identities', async () => {
  const h = await startHarness(['reader'])
  const { changeTeamMemberRuntime } = await import('./teamPlanRuntime.js')
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial report')
    h.service.handleSdkPayload(h.memberIds.reader!, JSON.stringify({
      type: 'control_request', request_id: 'answer-once',
      request: { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'read', input: {} },
    }))
    await h.waitFor(async () => JSON.stringify(await h.teamMember('reader')).includes('answer-once'), 'request identity')
    expect(h.service.respondToPermission(h.parentId, 'answer-once', false)).toBe(true)
    await h.waitFor(async () => !JSON.stringify(await h.teamMember('reader')).includes('answer-once'), 'permission settlement')
    const { plan } = await planRequest(h)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const control = h.service.requestControl.bind(h.service)
    const request = spyOn(h.service, 'requestControl').mockImplementation(async (...args: Parameters<typeof control>) => {
      if (args[0] === h.memberIds.reader) await pending
      return control(...args)
    })
    const change = (modelId: string) => changeTeamMemberRuntime(h.teamName, 'reader', { providerId: h.providerId, modelId })
    const applying = change('opus')
    try {
      await h.waitFor(() => request.mock.calls.length > 0, 'model confirmation')
      await expect(change('sonnet')).rejects.toThrow('already in progress')
      expect((await planRequest(h, 'pause', {
        sessionId: h.parentId, planId: h.planId, incarnationId: plan.incarnationId,
        expectedRevision: plan.revision, requestId: 'pause', controlRevision: 0,
      })).status).toBe(409)
    } finally {
      release()
      await applying
      request.mockRestore()
    }
    expect(requireControl(await planRequest(h)).members[0]).toMatchObject({ state: 'idle', requestIds: [], runtime: { modelId: 'capable' } })
  } finally { await h.cleanup() }
}, 30_000)

test('detached workers keep unread mail until a live SDK write, then deliver exactly once', async () => {
  const { readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    const id = h.memberIds.reader!
    const session = h.service['sessions'].get(id)
    if (!session?.sdkSocket) throw new Error('Missing worker SDK connection')
    const socket = session.sdkSocket
    h.service.detachSdkConnection(id, socket)
    const send = h.service.sendMessage.bind(h.service)
    let detachedWrite: boolean | undefined
    const sender = spyOn(h.service, 'sendMessage').mockImplementation(async (...args: Parameters<typeof send>) => {
      const sent = await send(...args)
      if (args[0] === id) detachedWrite = sent
      return sent
    })
    try {
      await messageMember(h, 'reader', 'user', 'Read after reconnect')
      await h.waitFor(() => detachedWrite !== undefined, 'disconnected admission')
      expect(detachedWrite).toBe(false)
      expect(session.pendingOutbound.some(pending =>
        (typeof pending === 'string' ? pending : pending.line).includes('Read after reconnect'),
      )).toBe(false)
      expect(await readUnreadMessages('reader', h.teamName)).toHaveLength(1)
    } finally {
      sender.mockRestore()
      h.service.attachSdkConnection(id, socket)
    }
    await h.waitFor(async () => (await h.leadNotifications()).length === 2, 'reconnected worker result')
    expect(h.requests.filter(req => req.prompt.includes('Read after reconnect'))).toHaveLength(1)
    expect(await readUnreadMessages('reader', h.teamName)).toHaveLength(0)
  } finally { await h.cleanup() }
}, 30_000)

test.each(['live', 'restarted'])('a refused worker retry keeps the %s worker failure and unread instruction until SDK acceptance', async state => {
  const { memberControl } = await import('./teamRuntimeControl.js')
  const { readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    h.replies.push(state === 'live' ? 'FIXTURE_ERROR:Credit balance is too low' : 'FIXTURE_CRASH')
    await messageMember(h, 'reader', 'team-lead', 'Review')
    await h.waitFor(async () => (await h.leadNotifications()).some(item => item.idleReason === 'failed'), 'failure')
    const lastError = (await h.teamMember('reader'))?.lastError
    expect(lastError).toBeTruthy()
    let reconnect: (() => boolean) | undefined
    const send = h.service.sendMessage.bind(h.service)
    const sender = spyOn(h.service, 'sendMessage').mockImplementation((...args: Parameters<typeof send>) => {
      if (args[0] === h.memberIds.reader) reconnect ??= h.detachSdk(args[0])
      return send(...args)
    })
    try {
      await messageMember(h, 'reader', 'user', 'Try the review again')
      await h.waitFor(async () => !!reconnect &&
        !memberControl((await h.teamMember('reader'))!).mailDelivery, 'refused reservation released')
      expect(await h.teamMember('reader')).toMatchObject({ isActive: false, lastError })
      expect(await readUnreadMessages('reader', h.teamName)).toMatchObject([{ text: 'Try the review again' }])
    } finally {
      sender.mockRestore()
      reconnect?.()
    }
    await h.waitFor(async () => (await h.leadNotifications()).length === 3, 'accepted retry')
    expect(h.memberRequests('reader').filter(item => item.prompt.includes('Try the review again'))).toHaveLength(1)
    expect((await h.teamMember('reader'))?.lastError).toBeUndefined()
  } finally { await h.cleanup() }
}, 30_000)

test('an offline automatic continuation reports failure without buffering the retry', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  runtime.setTeamRuntimeTimingForTests({ autoContinueDelaysMs: [40] })
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    const release = h.holdReplies()
    let reconnect: (() => boolean) | undefined
    const writes: boolean[] = []
    const send = h.service.sendMessage.bind(h.service)
    const sender = spyOn(h.service, 'sendMessage').mockImplementation(async (...args: Parameters<typeof h.service.sendMessage>) => {
      if (!args[1].includes('[Team runtime notice]')) return send(...args)
      if (args[0] === h.memberIds.reader) reconnect = h.detachSdk(args[0])
      const sent = await send(...args)
      writes.push(sent)
      return sent
    })
    try {
      h.replies.push('FIXTURE_ERROR:API Error: 502 Bad Gateway')
      await messageMember(h, 'reader', 'team-lead', 'Review')
      await h.waitFor(async () => h.requests.length === 2 && !(await readUnreadMessages('reader', h.teamName)).length, 'mail receipt')
      release()
      await h.waitFor(() => writes.length > 0, 'offline continuation')
      expect(writes).toEqual([false])
      await h.waitFor(async () => (await h.leadNotifications()).some(item => item.idleReason === 'failed'), 'failure notice')
      expect((await h.teamMember('reader'))?.autoRetry).toBeUndefined()
      expect((await h.teamMember('reader'))?.isActive).toBe(false)
    } finally {
      release()
      sender.mockRestore()
      reconnect?.()
    }
    await runtime.noteLeadUserMessage(h.parentId)
    await h.waitFor(() => h.leadRequests.some(item => item.prompt.includes('could not continue automatically')), 'lead sees failed retry')
    expect(h.memberRequests('reader')).toHaveLength(2)
  } finally { await h.cleanup() }
}, 30_000)

test('an older inbox acknowledgement cannot clear a different admission with the same message keys', async () => {
  const mailbox = await import('../../utils/teammateMailbox.js')
  const { mutateTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
  const { memberControl } = await import('./teamRuntimeControl.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    const mark = mailbox.markMessagesAsReadByPredicate
    let replaced = false
    const acknowledge = spyOn(mailbox, 'markMessagesAsReadByPredicate').mockImplementation(async (...args: Parameters<typeof mark>) => {
      const result = await mark(...args)
      if (args[0] !== 'reader' || replaced) return result
      await mutateTeamFileAsync(h.teamName, team => ({
        ...team, members: team.members.map(raw => {
          const prior = memberControl(raw).mailDelivery
          return prior ? { ...raw, mailDelivery: { ...prior, id: 'new-admission', state: 'sending' } } : raw
        }),
      }))
      replaced = true
      return result
    })
    try {
      await messageMember(h, 'reader', 'user', 'Once')
      await h.waitFor(() => replaced && h.requests.length === 2, 'first receipt')
      await Bun.sleep(550)
      expect(await h.teamMember('reader')).toMatchObject({ mailDelivery: { id: 'new-admission', state: 'sending' } })
      expect(requireControl(await planRequest(h)).members[0]).toMatchObject({ state: 'unknown', selectable: false })
    } finally { acknowledge.mockRestore() }
  } finally { await h.cleanup() }
}, 30_000)

test.each(['accepted', 'uncertain'])('a cold restart never replays %s mail after an interrupted receipt', async outcome => {
  const runtime = await import('./teamPlanRuntime.js')
  const locks = await import('../../utils/lockfile.js')
  const { getTeamFilePath } = await import('../../utils/swarm/teamHelpers.js')
  const { memberControl, receiptKey } = await import('./teamRuntimeControl.js')
  const { migrationMaintenance } = await import('../migrationMaintenance.js')
  const { getInboxPath, readMailboxHistory, readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    const reader = h.memberIds.reader
    if (!reader) throw new Error('Missing reader session')
    const inbox = getInboxPath('reader', h.teamName)
    const roster = getTeamFilePath(h.teamName)
    const lock = locks.lock
    const send = h.service.sendMessage.bind(h.service)
    const writes: boolean[] = []
    let resultSeen = false
    const onResult = (message: { type: string; parent_tool_use_id?: string }) => {
      if (message.type === 'result' && !message.parent_tool_use_id) resultSeen = true
    }
    h.service.onOutput(reader, onResult)
    const resumeRoster = Promise.withResolvers<void>()
    let inboxAttempts = 0
    const blocked = spyOn(locks, 'lock').mockImplementation(async (file, options) => {
      // A fast worker can finish while the roster still shows the previous idle turn.
      if (file === roster && writes.length) await resumeRoster.promise
      if (file === inbox && writes.length) {
        inboxAttempts++
        throw Object.assign(new Error('receipt unavailable'), { code: 'ELOCKED' })
      }
      return lock(file, options)
    })
    const sender = spyOn(h.service, 'sendMessage').mockImplementation(async (...args: Parameters<typeof send>) => {
      const accepted = await send(...args)
      if (args[0] === reader) {
        writes.push(accepted)
        if (outcome === 'uncertain') throw new Error('fixture socket disconnected after write')
      }
      return accepted
    })
    try {
      await messageMember(h, 'reader', 'user', 'Only once')
      await h.waitFor(() => resultSeen && h.requests.some(item => item.prompt.includes('Only once')), 'worker result before receipt')
      expect(writes).toEqual([true])
      expect(await h.teamMember('reader')).toMatchObject({ mailDelivery: { state: 'sending' } })
      resumeRoster.resolve()
      // Finish the tracked send and result writes before discarding the owner.
      // Only a durable acceptance can authorize receipt repair on restart.
      await migrationMaintenance.drain()
      const unread = await readUnreadMessages('reader', h.teamName)
      expect(unread).toMatchObject([{ text: 'Only once' }])
      expect(await h.teamMember('reader')).toMatchObject({
        isActive: false,
        mailDelivery: { state: outcome === 'accepted' ? 'accepted' : 'sending', keys: unread.map(receiptKey) },
      })
      expect(inboxAttempts > 0).toBe(outcome === 'accepted')
      runtime.forgetTeamPlanRuntimesForTests()
      await h.service.stopSessionAndWait(reader)
    } finally {
      resumeRoster.resolve()
      h.service.removeOutputCallback(reader, onResult)
      blocked.mockRestore()
      sender.mockRestore()
    }
    using starts = spyOn(h.service, 'startSession')
    expect(await runtime.rehydrateTeamPlanRuntimesForSession(h.parentId)).toBe(true)
    // Every pass checks the lead, even when an uncertain delivery freezes the worker.
    // Allow the receipt pass and subsequent opportunities to pick up the same mail.
    using live = spyOn(h.service, 'hasSession')
    await h.waitFor(() => live.mock.calls.filter(([id]) => id === h.parentId).length >= 3, 'recovered supervisor passes')
    await migrationMaintenance.drain()
    expect(starts).not.toHaveBeenCalled()
    expect(h.requests.filter(item => item.prompt.includes('Only once'))).toHaveLength(1)
    expect(h.service.hasSession(reader)).toBe(false)
    expect(await readUnreadMessages('reader', h.teamName)).toHaveLength(outcome === 'accepted' ? 0 : 1)
    expect(await readMailboxHistory('reader', h.teamName)).toMatchObject([{ text: 'Only once', read: outcome === 'accepted' }])
    const member = await h.teamMember('reader')
    if (!member) throw new Error('Missing recovered reader')
    if (outcome === 'accepted') {
      expect(memberControl(member).mailDelivery).toBeUndefined()
    } else {
      expect(memberControl(member).mailDelivery?.state).toBe('sending')
      expect(requireControl(await planRequest(h)).members[0]).toMatchObject({ state: 'unknown', selectable: false })
    }
  } finally { await h.cleanup() }
}, 30_000)

test.each(['running', 'paused'])('roster lock loss holds a %s member until its instruction can be admitted', async state => {
  const locks = await import('../../utils/lockfile.js')
  const { getTeamFilePath } = await import('../../utils/swarm/teamHelpers.js')
  const { readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    if (state === 'paused') {
      h.service.sendInterrupt(h.parentId)
      await h.service.waitForTeamWorkersStopped(h.parentId)
      await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === true, 'paused roster')
    }
    const lock = locks.lock
    let denied = 0
    const unavailable = spyOn(locks, 'lock').mockImplementation(async (path, options) => {
      if (path !== getTeamFilePath(h.teamName)) return lock(path, options)
      denied++
      throw Object.assign(new Error('fixture roster lock lost'), { code: 'ECOMPROMISED' })
    })
    try {
      await messageMember(h, 'reader', 'user', 'Run only after recovery')
      await h.waitFor(() => denied >= 2 || h.requests.length > 1, 'roster admission attempts')
      expect(h.service.hasSession(h.memberIds.reader!)).toBe(state === 'running')
      expect(h.requests).toHaveLength(1)
      expect((await readUnreadMessages('reader', h.teamName)).map(message => message.text)).toEqual(['Run only after recovery'])
    } finally {
      unavailable.mockRestore()
    }
    await h.waitFor(async () => h.requests.length > 1 && !(await readUnreadMessages('reader', h.teamName)).length, 'recovered delivery')
    expect(h.requests.slice(1)).toMatchObject([{ agent: 'reader', prompt: expect.stringContaining('Run only after recovery') }])
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('losing the roster lock on retry commit requires an explicit continuation after reacquisition', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const locks = await import('../../utils/lockfile.js')
  const { getTeamFilePath, readTeamFile } = await import('../../utils/swarm/teamHelpers.js')
  runtime.setTeamRuntimeTimingForTests({ autoContinueDelaysMs: [150] })
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    const lock = locks.lock
    let lost = false
    const compromised = spyOn(locks, 'lock').mockImplementation(async (path, options) => {
      const release = await lock(path, options)
      if (path !== getTeamFilePath(h.teamName)) return release
      return async () => {
        await release()
        if (!lost && readTeamFile(h.teamName)?.members.some(member => member.autoRetry)) {
          lost = true
          throw Object.assign(new Error('fixture lost the roster lock at release'), { code: 'ECOMPROMISED' })
        }
      }
    })
    try {
      h.replies.push('FIXTURE_ERROR:API Error: 502 Bad Gateway')
      await messageMember(h, 'reader', 'user', 'Review the runner')
      await h.waitFor(() => lost, 'lock loss while recording retry')
    } finally {
      compromised.mockRestore()
    }
    await h.waitFor(async () => h.requests.length > 2 || (await h.teamMember('reader'))?.retryInterrupted === true, 'retry reconciliation')
    expect(h.requests).toHaveLength(2)
    expect(await h.teamMember('reader')).toMatchObject({ isActive: false, retryInterrupted: true, lastError: expect.stringContaining('502') })
    expect((await h.teamMember('reader'))?.autoRetry).toBeUndefined()
    await messageMember(h, 'reader', 'user', 'Continue after checking the failure')
    await h.waitFor(async () => h.requests.length === 3 && !(await h.teamMember('reader'))?.retryInterrupted, 'explicit continuation')
    expect(h.requests[2]!.prompt).toContain('Continue after checking the failure')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test.each(['Review once', '/compact'])('a lost inbox acknowledgement retries only the receipt for %s', async instruction => {
  const locks = await import('../../utils/lockfile.js')
  const { getInboxPath, readUnreadMessages, readMailboxHistory } = await import('../../utils/teammateMailbox.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    const inbox = getInboxPath('reader', h.teamName)
    const lock = locks.lock
    let inboxWrites = 0
    const contention = spyOn(locks, 'lock').mockImplementation(async (path, options) => {
      // Admit the user message, then fail the first acknowledgement after the SDK accepted it.
      if (path === inbox && ++inboxWrites === 2) {
        throw Object.assign(new Error('fixture inbox busy'), { code: 'ELOCKED' })
      }
      return lock(path, options)
    })
    try {
      await messageMember(h, 'reader', 'user', instruction)
      await h.waitFor(async () => inboxWrites >= 3 && !(await readUnreadMessages('reader', h.teamName)).length, 'inbox lock recovery')
    } finally {
      contention.mockRestore()
    }
    await messageMember(h, 'reader', 'user', 'Next independent instruction')
    await h.waitFor(() => h.requests.some(item => item.prompt.includes('Next independent instruction')), 'new delivery')
    expect(h.requests.filter(item => item.prompt.includes(instruction))).toHaveLength(1)
    expect((await readMailboxHistory('reader', h.teamName)).filter(item => item.text === instruction)).toMatchObject([{ read: true }])
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('rehydration checks archived receipts before waking a member on a stale live inbox', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { migrationMaintenance } = await import('../migrationMaintenance.js')
  const { memberControl } = await import('./teamRuntimeControl.js')
  const { getInboxPath, readUnreadMessages, readMailboxHistory } = await import('../../utils/teammateMailbox.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    const inbox = getInboxPath('reader', h.teamName)
    await messageMember(h, 'reader', 'user', 'Already accepted')
    await h.waitFor(async () => (await h.leadNotifications()).length === 2 && !(await readUnreadMessages('reader', h.teamName)).length, 'archived delivery')
    // The inbox clears before the roster drops the accepted delivery. The
    // legacy repair fixture below requires an idle member with no live receipt.
    await migrationMaintenance.drain()
    const reader = await h.teamMember('reader')
    if (!reader) throw new Error('Missing reader after delivery')
    expect(reader.isActive).toBe(false)
    expect(memberControl(reader).mailDelivery).toBeUndefined()
    runtime.forgetTeamPlanRuntimesForTests()
    await h.service.stopSessionAndWait(h.memberIds.reader!)
    // A crash after history append and before the atomic inbox replacement leaves both copies.
    const [archived] = await readMailboxHistory('reader', h.teamName)
    expect(archived).toMatchObject({ text: 'Already accepted', read: true })
    await writeFile(inbox, JSON.stringify([{ ...archived, read: false }]))
    await messageMember(h, 'reader', 'user', 'New work after restart')
    expect(await runtime.rehydrateTeamPlanRuntimesForSession(h.parentId)).toBe(true)
    await h.waitFor(() => h.requests.some(item => item.prompt.includes('New work after restart')), 'new work after recovery')
    expect(h.requests.filter(item => item.prompt.includes('Already accepted'))).toHaveLength(1)
    expect(h.requests.at(-1)?.resumed).toBe(h.memberIds.reader)
  } finally {
    await h.cleanup()
  }
}, 30_000)

// shortcut: executable worker fixtures use POSIX shebangs; add native .exe fixtures for Windows.
const restartRuntimes = ['default', ...(process.platform === 'win32' ? [] : ['installed', 'bundled', 'legacy'] as const)] as const
test.each(restartRuntimes)('a member restarts from its own transcript on the lead CLI (%s)', async runtime => {
  const cliRuntime = runtime === 'default' ? undefined : runtime
  const execPathDescriptor = Object.getOwnPropertyDescriptor(process, 'execPath')!
  const capturePath = join(home, 'cli-launches.jsonl')
  const executables = { bundled: join(home, 'claude-cli'), installed: join(home, 'installed-claude'), legacy: join(home, 'legacy-cli.ts') }
  let cleanup: Harness['cleanup'] | undefined
  try {
    if (cliRuntime) {
      const worker = new URL('./__fixtures__/team-worker-cli.ts', import.meta.url).href
      for (const executable of Object.values(executables)) {
        await writeFile(executable, `#!${process.execPath}
import { appendFile } from 'node:fs/promises'
const args = process.argv.slice(2)
const arg = name => args.includes(name) ? args[args.indexOf(name) + 1] : null
await appendFile(${JSON.stringify(capturePath)}, JSON.stringify({ executable: process.argv[1], agent: arg('--agent-name'), model: arg('--model'), effort: arg('--effort'), providerPath: new URL(process.env.ANTHROPIC_BASE_URL).pathname }) + '\\n')
await import(${JSON.stringify(worker)})
`, { mode: 0o755 })
      }
      const defaultRuntimeId = cliRuntime === 'installed' ? 'bundled' : 'installed'
      await writeFile(join(home, 'claude-code-runtime.json'), JSON.stringify({ schemaVersion: 1, defaultRuntimeId, installedPath: executables.installed }))
      process.env.CLAUDE_CLI_PATH = executables.legacy
      Object.defineProperty(process, 'execPath', { ...execPathDescriptor, value: join(home, 'claude-server') })
    }
    const h = await startHarness(['reader'], { cliRuntime })
    cleanup = h.cleanup
    const sessionId = h.memberIds.reader!
    h.replies.push('FIXTURE_CRASH')
    await messageMember(h, 'reader', 'team-lead', 'Check one more file')
    await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === true, 'crash to be recorded')
    expect(h.service.hasSession(sessionId)).toBe(false)
    // The runtime records `terminated` before it notifies the lead, so wait for the
    // notice itself rather than reading the mailbox the moment the flag flips.
    const crashNotice = async () => (await h.leadNotifications()).find(item => item.type === 'idle_notification' && item.idleReason === 'failed')
    await h.waitFor(async () => (await crashNotice()) !== undefined, 'crash notice to reach the lead')
    expect((await crashNotice())?.failureReason).toContain('restarts it from its saved conversation')

    const before = h.requests.length
    await messageMember(h, 'reader', 'team-lead', 'Please continue')
    await h.waitFor(() => h.requests.length > before, 'restarted member turn')
    expect(h.requests.at(-1)?.resumed).toBe(sessionId)
    expect(h.requests.at(-1)?.prompt).toContain('Please continue')
    await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === false, 'restart to be recorded')
    expect(h.service.hasSession(sessionId)).toBe(true)
    if (cliRuntime) {
      const executable = executables[cliRuntime]
      const member = { executable, agent: 'reader', model: 'member-model', effort: 'high', providerPath: '/member' }
      const launches = (await readFile(capturePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      expect(launches).toEqual([
        { executable, agent: 'leader', model: 'cheap', effort: null, providerPath: '/' },
        member,
        member,
      ])
    }
  } finally {
    if (cliRuntime) Object.defineProperty(process, 'execPath', execPathDescriptor)
    await cleanup?.()
  }
}, 30_000)

test('transient turn failures are continued automatically and only exhausted retries reach the lead', async () => {
  const { setTeamRuntimeTimingForTests } = await import('./teamPlanRuntime.js')
  setTeamRuntimeTimingForTests({ autoContinueDelaysMs: [40, 40] })
  const h = await startHarness(['reader'])
  try {
    const truncated = 'FIXTURE_ERROR:API Error: {"type":"error","error":{"type":"stream_truncated","message":"OpenAI Chat upstream stream ended without finish_reason"}}'
    h.replies.push(truncated, truncated, truncated)
    const before = h.requests.length
    await messageMember(h, 'reader', 'team-lead', 'Review the runner')
    await h.waitFor(() => h.requests.length >= before + 3, 'two automatic continuations')
    const continuations = h.requests.slice(before + 1).filter(request => request.prompt.includes('[Team runtime notice]'))
    expect(continuations).toHaveLength(2)
    await h.waitFor(async () => (await h.leadNotifications()).some(item => item.idleReason === 'failed'), 'exhaustion notice')
    const failures = (await h.leadNotifications()).filter(item => item.idleReason === 'failed')
    expect(failures).toHaveLength(1)
    expect(failures[0].failureReason).toContain('automatic retries exhausted')
    // The member stayed alive throughout: a message still reaches it directly.
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(true)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a successful turn reports its result to the lead and resets the retry budget', async () => {
  const { setTeamRuntimeTimingForTests } = await import('./teamPlanRuntime.js')
  setTeamRuntimeTimingForTests({ autoContinueDelaysMs: [40] })
  const h = await startHarness(['reader'])
  try {
    h.replies.push('FIXTURE_ERROR:API Error: 502 Bad Gateway', 'Found 3 issues in runner.ts')
    const before = h.requests.length
    await messageMember(h, 'reader', 'team-lead', 'Review the runner')
    await h.waitFor(async () => (await h.leadNotifications()).some(item => item.result === 'Found 3 issues in runner.ts'), 'result notification')
    expect(h.requests.length).toBe(before + 2)
    expect((await h.leadNotifications()).filter(item => item.idleReason === 'failed')).toHaveLength(0)
    const entry = await h.teamMember('reader') as any
    expect(entry.lastError).toBeUndefined()
    expect(entry.autoRetry).toBeUndefined()
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a message to a failed member clears its failure as soon as the member starts on it', async () => {
  const h = await startHarness(['reader'])
  try {
    h.replies.push('FIXTURE_ERROR:API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}')
    await messageMember(h, 'reader', 'team-lead', 'Review the runner')
    await h.waitFor(async () => (await h.teamMember('reader') as any)?.lastError !== undefined, 'failure to be recorded')
    const release = h.holdReplies()
    try {
      await messageMember(h, 'reader', 'user', 'The key is fixed, please retry')
      await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === true, 'recovery turn to start')
      const entry = await h.teamMember('reader') as any
      expect(entry.lastError).toBeUndefined()
      expect(entry.autoRetry).toBeUndefined()
    } finally {
      release()
    }
    await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === false, 'recovery turn to finish')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('an automatic continuation that cannot be sent reports the failure instead of a stale countdown', async () => {
  const { setTeamRuntimeTimingForTests } = await import('./teamPlanRuntime.js')
  setTeamRuntimeTimingForTests({ autoContinueDelaysMs: [40, 40] })
  const h = await startHarness(['reader'])
  try {
    h.replies.push('FIXTURE_ERROR:API Error: {"type":"error","error":{"type":"stream_truncated","message":"upstream stream ended without finish_reason"}}')
    const send = h.service.sendMessage.bind(h.service)
    const spy = spyOn(h.service, 'sendMessage').mockImplementation(async (...args: Parameters<typeof send>) =>
      String(args[1]).includes('[Team runtime notice]') ? false : send(...args))
    try {
      await messageMember(h, 'reader', 'team-lead', 'Review the runner')
      await h.waitFor(async () => (await h.leadNotifications()).some(item => item.idleReason === 'failed'), 'failure notice')
    } finally {
      spy.mockRestore()
    }
    const entry = await h.teamMember('reader') as any
    expect(entry.autoRetry).toBeUndefined()
    expect(entry.lastError).toContain('stream_truncated')
    expect(entry.isActive).toBe(false)
    const failure = (await h.leadNotifications()).find(item => item.idleReason === 'failed')
    expect(failure.failureReason).toContain('could not continue automatically')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test("the user's Stop pauses the team instead of ending it, and only an instruction resumes members", async () => {
  const h = await startHarness(['reader', 'writer'])
  try {
    const { isTeamPlanRuntimeActive } = await import('./teamPlanRuntime.js')
    const { getTeamDir } = await import('../../utils/swarm/teamHelpers.js')
    await h.waitFor(async () => (await h.leadNotifications()).length === 2, 'initial turn reports')
    const reportsBeforeStop = await h.leadNotifications()
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(false)
    expect(h.service.hasSession(h.memberIds.writer!)).toBe(false)
    expect(isTeamPlanRuntimeActive(h.planId)).toBe(true)
    expect(JSON.parse(await readFile(join(getTeamDir(h.teamName), 'plan.json'), 'utf8')).state).toBe('running')
    await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === true && (await h.teamMember('writer'))?.terminated === true, 'members recorded as stopped')
    // Nothing new reaches the lead's mailbox: a delivered notice would start a
    // lead turn right after the user stopped everything.
    expect(await h.leadNotifications()).toEqual(reportsBeforeStop)

    const before = h.requests.length
    await messageMember(h, 'writer', 'reader', 'peer note sent before the user stopped')
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(h.requests.length).toBe(before)
    expect(h.service.hasSession(h.memberIds.writer!)).toBe(false)

    // A lead message the user did not ask for (one the lead was sending as the
    // user pressed Stop, or a turn it started on its own) must not undo the Stop.
    await messageMember(h, 'writer', 'team-lead', 'Lead message from before the user spoke again')
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(h.requests.length).toBe(before)
    expect(h.service.hasSession(h.memberIds.writer!)).toBe(false)

    await userMessagesLead(h)
    await messageMember(h, 'writer', 'team-lead', 'The user wants you to continue')
    await h.waitFor(() => h.requests.length > before, 'resumed member turn')
    expect(h.requests.at(-1)?.resumed).toBe(h.memberIds.writer)
    expect(h.requests.at(-1)?.prompt).toContain('peer note sent before the user stopped')
    expect(h.requests.at(-1)?.prompt).toContain('The user wants you to continue')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('Stop survives repeated plan reads after restart and only a new envelope wakes its member', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { teamService } = await import('./teamService.js')
  const { readUnreadMessages, writeToMailbox } = await import('../../utils/teammateMailbox.js')
  const initial = Promise.withResolvers<void>()
  const h = await startHarness(['reader', 'writer'], { initialMemberReply: initial.promise })
  try {
    const at = Date.now()
    const timestamp = new Date(at).toISOString()
    const message = { from: 'user', timestamp, text: 'Check the release' }
    expect(await writeToMailbox('reader', { ...message, id: 'queued' }, h.teamName)).toBe(true)
    // The writer's envelope has been admitted, but its inbox does not exist yet.
    const sending = teamService.sendMemberMessage(h.teamName, (await h.teamMember('writer'))!.agentId, '/compact')
    const clock = spyOn(Date, 'now').mockReturnValue(at)
    try {
      h.service.sendInterrupt(h.parentId)
    } finally { clock.mockRestore() }
    await sending
    await h.service.waitForTeamWorkersStopped(h.parentId)
    await h.waitFor(async () => !!(await h.teamMember('reader'))?.terminated && !!(await h.teamMember('writer'))?.terminated, 'stopped workers')
    initial.resolve()
    const starts = spyOn(h.service, 'startSession')
    try {
      for (let restart = 0; restart < 2; restart++) {
        runtime.forgetTeamPlanRuntimesForTests()
        expect((await planRequest(h)).plan.state).toBe('running')
        expect((await planRequest(h)).plan.state).toBe('running')
        await Bun.sleep(650)
        expect(h.memberRequests('reader')).toHaveLength(1)
        expect(starts).not.toHaveBeenCalled()
        expect(await runtime.hasPendingTeamPowerWork()).toBe(false)
      }
      expect(await readUnreadMessages('reader', h.teamName)).toMatchObject([{ id: 'queued' }])
      expect(await readUnreadMessages('writer', h.teamName)).toMatchObject([{ text: '/compact' }])
      // Same sender, text and millisecond, distinct envelope. The other member stays stopped.
      expect(await writeToMailbox('reader', { ...message, id: 'new' }, h.teamName)).toBe(true)
      await h.waitFor(async () => h.memberRequests('reader').length > 1 && !(await readUnreadMessages('reader', h.teamName)).length, 'new instruction')
      await Bun.sleep(550)
      expect(starts.mock.calls.map(([id]) => id)).toEqual([h.memberIds.reader])
      expect(h.memberRequests('reader')).toHaveLength(2)
      expect(h.memberRequests('reader')[1]?.prompt).toContain(message.text)
      expect(h.memberRequests('writer')).toHaveLength(1)
      await messageMember(h, 'writer', 'user', 'Continue the review')
      await h.waitFor(() => h.memberRequests('writer').some(request => request.prompt.includes('Continue the review')), 'writer resumes')
      expect(h.memberRequests('writer')).toHaveLength(2)
    } finally { starts.mockRestore() }
  } finally {
    initial.resolve()
    await h.cleanup()
  }
}, 30_000)

test('a late instruction and a lead message already queued when the user speaks cannot undo Stop', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { writeToMailbox } = await import('../../utils/teammateMailbox.js')
  const h = await startHarness(['reader'])
  try {
    const before = new Date(Date.now() - 1_000).toISOString()
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    await h.waitFor(async () => !!(await h.teamMember('reader'))?.terminated, 'stopped worker')
    runtime.forgetTeamPlanRuntimesForTests()
    await planRequest(h)
    expect(await writeToMailbox('reader', { from: 'user', text: 'Late', timestamp: before }, h.teamName)).toBe(true)
    const at = Date.now()
    const message = { from: 'team-lead', text: 'Review the plan', timestamp: new Date(at).toISOString() }
    expect(await writeToMailbox('reader', message, h.teamName)).toBe(true)
    const clock = spyOn(Date, 'now').mockReturnValue(at)
    try {
      await userMessagesLead(h)
    } finally { clock.mockRestore() }
    expect(await runtime.hasPendingTeamPowerWork()).toBe(false)
    await Bun.sleep(600)
    expect(h.requests).toHaveLength(1)
    expect(await writeToMailbox('reader', message, h.teamName)).toBe(true)
    await userMessagesLead(h)
    await h.waitFor(() => h.requests.length === 2, 'fresh lead instruction')
  } finally { await h.cleanup() }
}, 30_000)

test('an unreadable inbox at Stop holds even clock-skewed mail for review', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { getInboxPath, writeToMailbox, readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  const initial = Promise.withResolvers<void>()
  const h = await startHarness(['reader'], { initialMemberReply: initial.promise })
  try {
    const inbox = getInboxPath('reader', h.teamName)
    const mail = { from: 'user', text: 'Queued before Stop', timestamp: new Date(Date.now() + 60_000).toISOString() }
    expect(await writeToMailbox('reader', mail, h.teamName)).toBe(true)
    const original = await readFile(inbox)
    await writeFile(inbox, '[')
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    await h.waitFor(async () => !!(await h.teamMember('reader'))?.terminated, 'stopped worker')
    runtime.forgetTeamPlanRuntimesForTests()
    await writeFile(inbox, original)
    initial.resolve()
    const control = requireControl(await planRequest(h))
    await Bun.sleep(700)
    expect(h.requests).toHaveLength(1)
    expect(control.members).toMatchObject([{ state: 'paused', selectable: true }])
    expect(await readUnreadMessages('reader', h.teamName)).toMatchObject([mail])
  } finally {
    initial.resolve()
    await h.cleanup()
  }
}, 30_000)

test('Stop records the boundary while a member is still draining', async () => {
  const { memberControl } = await import('./teamRuntimeControl.js')
  const h = await startHarness(['reader'])
  const drain = Promise.withResolvers<void>()
  const stop = h.service.stopSessionAndWait.bind(h.service)
  const delayed = spyOn(h.service, 'stopSessionAndWait').mockImplementation(async (...args) => {
    if (args[0] === h.memberIds.reader) await drain.promise
    return stop(...args)
  })
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'idle member')
    h.service.sendInterrupt(h.parentId)
    await h.waitFor(async () => !!memberControl((await h.teamMember('reader'))!).userStop, 'durable Stop before exit', 2_000)
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(true)
    expect((await h.teamMember('reader'))?.terminated).not.toBe(true)
    drain.resolve()
    await h.service.waitForTeamWorkersStopped(h.parentId)
    expect(await h.teamMember('reader')).toMatchObject({ isActive: false, terminated: true })
  } finally {
    drain.resolve()
    delayed.mockRestore()
    await h.service.waitForTeamWorkersStopped(h.parentId)
    await h.cleanup()
  }
}, 30_000)

async function interruptWithoutRosterWrite(h: Harness) {
  const runtime = await import('./teamPlanRuntime.js')
  const { migrationMaintenance } = await import('../migrationMaintenance.js')
  const { getTeamFilePath } = await import('../../utils/swarm/teamHelpers.js')
  const locks = await import('../../utils/lockfile.js')
  const lock = locks.lock
  let denied = 0
  const unavailable = spyOn(locks, 'lock').mockImplementation(async (file, options) => {
    if (file !== getTeamFilePath(h.teamName)) return lock(file, options)
    denied++
    throw new Error('fixture: roster unavailable during Stop')
  })
  try {
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    await migrationMaintenance.drain()
    expect(denied).toBeGreaterThan(0)
    runtime.forgetTeamPlanRuntimesForTests()
  } finally { unavailable.mockRestore() }
}

test.each(['busy', 'idle'])('an interrupted Stop write leaves %s legacy mail available for manual recovery', async activity => {
  const { mutateTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
  const initial = Promise.withResolvers<void>()
  const h = await startHarness(['reader'], { initialMemberReply: initial.promise })
  try {
    if (activity === 'idle') {
      initial.resolve()
      await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'idle member')
      expect((await h.teamMember('reader'))?.isActive).toBe(false)
    }
    await mutateTeamFileAsync(h.teamName, team => ({
      ...team, members: team.members.map(member => ({ ...member, extension: 'keep' })),
    }))
    await messageMember(h, 'reader', 'user', 'Wait for my review')
    await interruptWithoutRosterWrite(h)
    initial.resolve()
    const current = await planRequest(h)
    const { plan } = current
    const control = requireControl(current)
    await Bun.sleep(700)
    expect(h.requests).toHaveLength(1)
    expect(control.members).toMatchObject([{ state: 'paused', selectable: true }])
    expect(await h.teamMember('reader')).toMatchObject({ extension: 'keep' })
    const resume = await planRequest(h, 'resume', {
      sessionId: h.parentId, planId: h.planId, incarnationId: plan.incarnationId,
      expectedRevision: plan.revision, controlRevision: control.revision, requestId: 'reviewed',
      members: [{ id: 'reader', sessionId: h.memberIds.reader }],
    })
    expect(resume.status).toBe(200)
    await h.waitFor(() => h.requests.length === 2, 'explicit recovery')
    expect(h.requests[1]?.prompt).toContain('Wait for my review')
  } finally {
    initial.resolve()
    await h.cleanup()
  }
}, 30_000)

test('an offline lead keeps its wake notice until a current turn reaches the SDK', async () => {
  const { noteLeadUserMessage } = await import('./teamPlanRuntime.js')
  const h = await startHarness(['reader'])
  try {
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    const reconnect = h.detachSdk(h.parentId)
    try { await noteLeadUserMessage(h.parentId) } finally { reconnect() }
    const writes: boolean[] = []
    let current = true
    const send = h.service.sendMessage.bind(h.service)
    const sender = spyOn(h.service, 'sendMessage').mockImplementation(async (...args: Parameters<typeof send>) => {
      if (!writes.length) current = false
      const sent = await send(...args)
      writes.push(sent)
      return sent
    })
    try {
      await noteLeadUserMessage(h.parentId, () => current)
      await noteLeadUserMessage(h.parentId)
      await noteLeadUserMessage(h.parentId)
      expect(writes).toEqual([false, true])
      await h.waitFor(() => h.leadRequests.some(request => request.prompt.includes("The user's Stop")), 'accepted notice')
    } finally { sender.mockRestore() }
  } finally { await h.cleanup() }
}, 30_000)

test('a failed launch without workers checks the user turn after lookup and at the SDK write', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { readTeamPlan, mutateTeamPlan } = await import('../../utils/swarm/teamPlanStore.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    await runtime.stopTeamPlanRuntime(h.planId)
    const plan = (await readTeamPlan(h.teamName))!
    await mutateTeamPlan(h.teamName, { ...plan, expectedRevision: plan.revision }, current => ({
      ...current, state: 'launch_failed', launch: { status: 'failed', error: 'fixture launch refused' },
    }))
    let current = true
    let stopAtWrite = false
    const writes: boolean[] = []
    const send = h.service.sendMessage.bind(h.service)
    const sender = spyOn(h.service, 'sendMessage').mockImplementation(async (...args: Parameters<typeof send>) => {
      if (stopAtWrite) current = false
      const sent = await send(...args)
      writes.push(sent)
      return sent
    })
    try {
      const note = () => runtime.noteLeadUserMessage(h.parentId, () => current)
      const pending = note()
      current = false
      await pending
      expect(writes).toEqual([])
      current = true
      stopAtWrite = true
      await note()
      expect(writes).toEqual([false])
      current = true
      stopAtWrite = false
      const reconnect = h.detachSdk(h.parentId)
      try { await note() } finally { reconnect() }
      await note()
      await note()
      expect(writes).toEqual([false, false, true])
      await h.waitFor(() => h.leadRequests.some(request => request.prompt.includes('fixture launch refused')), 'fresh notice')
    } finally { sender.mockRestore() }
  } finally { await h.cleanup() }
}, 30_000)

test('WS Stop and a replacement turn revoke late launch notices before the SDK write', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { readTeamPlan, mutateTeamPlan } = await import('../../utils/swarm/teamPlanStore.js')
  const { sessionService } = await import('./sessionService.js')
  const repliesHeld = Promise.withResolvers<void>()
  const h = await startHarness(['reader'], { followupLeadReply: repliesHeld.promise })
  const { client, replies, turnIds, close } = await openStopClient(h.parentId)
  const title = spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Team launch')
  const notices = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const replacement = Promise.withResolvers<void>()
  const writes: boolean[] = []
  let attempts = 0
  let replacing = false
  const send = h.service.sendMessage.bind(h.service)
  const sender = spyOn(h.service, 'sendMessage').mockImplementation(async (...args: Parameters<typeof h.service.sendMessage>) => {
    if (args[0] !== h.parentId) return send(...args)
    if (args[1] === 'Replacement turn') {
      // The new turn owns the socket while the previous notice is still reserved.
      replacing = true
      await replacement.promise
    }
    if (!args[3]?.synthetic || !args[1].includes('fixture launch refused')) return send(...args)
    const pending = notices[attempts++]
    if (pending) await pending.promise
    const sent = await send(...args)
    writes.push(sent)
    return sent
  })
  try {
    await h.waitFor(() => client.readyState === WebSocket.OPEN &&
      h.service.getRecentSdkMessages(h.parentId).some(message => message.type === 'result'), 'lead launch result')
    await runtime.stopTeamPlanRuntime(h.planId)
    const plan = (await readTeamPlan(h.teamName))!
    await mutateTeamPlan(h.teamName, { ...plan, expectedRevision: plan.revision }, current => ({
      ...current, state: 'launch_failed', launch: { status: 'failed', error: 'fixture launch refused' },
    }))
    const speak = (content: string) => client.send(JSON.stringify({ type: 'user_message', content }))
    speak('First turn')
    await h.waitFor(() => attempts === 1 && turnIds.length > 0, 'first notice pending')
    client.send(JSON.stringify({ type: 'stop_generation', target: { sessionId: h.parentId, turnId: turnIds[0] } }))
    await h.waitFor(() => replies.length > 0, 'targeted Stop')
    expect(replies).toEqual([{ type: 'stop_accepted' }])
    notices[0]!.resolve()
    await h.waitFor(() => writes.length === 1, 'stopped notice settled')
    expect(writes).toEqual([false])

    speak('Second turn')
    await h.waitFor(() => attempts === 2, 'second notice pending')
    speak('Replacement turn')
    await h.waitFor(() => replacing, 'replacement owns the turn')
    notices[1]!.resolve()
    await h.waitFor(() => writes.length === 2, 'displaced notice settled')
    expect(writes).toEqual([false, false])
    replacement.resolve()
    await h.waitFor(() => h.leadRequests.some(item => item.prompt.includes('fixture launch refused')) &&
      h.leadRequests.some(item => item.prompt.includes('Replacement turn')), 'replacement and current notice delivered')
    expect(writes).toEqual([false, false, true])
    expect(h.leadRequests.filter(item => item.prompt.includes('fixture launch refused'))).toHaveLength(1)
    expect(h.leadRequests.some(item => item.prompt.includes('Replacement turn'))).toBe(true)
    expect(replies).toEqual([{ type: 'stop_accepted' }])
  } finally {
    for (const notice of notices) notice.resolve()
    replacement.resolve()
    repliesHeld.resolve()
    sender.mockRestore()
    title.mockRestore()
    await close()
    await h.cleanup()
  }
}, 30_000)

test.each(['plan lookup', 'notice delivery'])('Stop during %s revokes a pending lead message', async phase => {
  const runtime = await import('./teamPlanRuntime.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(() => h.leadRequests.length === 1, 'initial lead request')
    if (phase === 'notice delivery') {
      h.service.sendInterrupt(h.parentId)
      await h.service.waitForTeamWorkersStopped(h.parentId)
    }
    const send = h.service.sendMessage.bind(h.service)
    const delayed = spyOn(h.service, 'sendMessage').mockImplementation(async (...args: Parameters<typeof send>) => {
      if (phase === 'notice delivery' && args[0] === h.parentId) h.service.sendInterrupt(h.parentId)
      return send(...args)
    })
    try {
      const pending = runtime.noteLeadUserMessage(h.parentId)
      if (phase === 'plan lookup') h.service.sendInterrupt(h.parentId)
      await pending
      await h.service.waitForTeamWorkersStopped(h.parentId)
    } finally { delayed.mockRestore() }
    await messageMember(h, 'reader', 'team-lead', 'Stale lead turn')
    await Bun.sleep(750)
    expect(h.requests).toHaveLength(1)
    expect(h.leadRequests).toHaveLength(1)
    expect(await userMessagesLead(h)).toHaveLength(1)
    await messageMember(h, 'reader', 'team-lead', 'Fresh lead turn')
    await h.waitFor(() => h.requests.length === 2, 'newly authorized lead')
  } finally { await h.cleanup() }
}, 30_000)

test('Stop during reservation releases only the unsent mail before cold recovery', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const locks = await import('../../utils/lockfile.js')
  const { migrationMaintenance } = await import('../migrationMaintenance.js')
  const { getTeamFilePath } = await import('../../utils/swarm/teamHelpers.js')
  const { readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  const { memberControl } = await import('./teamRuntimeControl.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'idle member')
    const gate = Promise.withResolvers<void>()
    const replace = locks.replaceLockedFile
    let reserved = false
    const write = spyOn(locks, 'replaceLockedFile').mockImplementation(async (path, content) => {
      await replace(path, content)
      if (!reserved && path === getTeamFilePath(h.teamName) &&
          memberControl((await h.teamMember('reader'))!).mailDelivery?.state === 'sending') {
        reserved = true
        await gate.promise
      }
    })
    try {
      await messageMember(h, 'reader', 'user', 'Reserved before Stop')
      await h.waitFor(() => reserved, 'sending reservation on disk')
      h.service.sendInterrupt(h.parentId)
      gate.resolve()
      await h.service.waitForTeamWorkersStopped(h.parentId)
      await migrationMaintenance.drain()
    } finally {
      gate.resolve()
      write.mockRestore()
    }
    runtime.forgetTeamPlanRuntimesForTests()
    const control = requireControl(await planRequest(h))
    expect(control.members).toMatchObject([{ state: 'stopped' }])
    await Bun.sleep(600)
    expect(h.requests).toHaveLength(1)
    expect(await readUnreadMessages('reader', h.teamName)).toMatchObject([{ text: 'Reserved before Stop' }])
    await messageMember(h, 'reader', 'user', 'Continue after Stop')
    await h.waitFor(() => h.requests.length === 2, 'fresh instruction after cancelled reservation')
    expect(h.requests[1]?.prompt).toContain('Continue after Stop')
  } finally { await h.cleanup() }
}, 30_000)

test.each(['idle', 'terminated'])('legacy Stop recovery separates pending mail from an accepted delivery (%s)', async state => {
  const runtime = await import('./teamPlanRuntime.js')
  const { mutateTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
  const { readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  const { receiptKey } = await import('./teamRuntimeControl.js')
  const h = await startHarness(['reader', 'writer'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 2, 'initial reports')
    runtime.forgetTeamPlanRuntimesForTests()
    await h.service.stopSessionAndWait(h.memberIds.reader!)
    await h.service.stopSessionAndWait(h.memberIds.writer!)
    await messageMember(h, 'writer', 'user', 'Already accepted')
    const [accepted] = await readUnreadMessages('writer', h.teamName)
    await messageMember(h, 'writer', 'user', 'Queued before Stop')
    await messageMember(h, 'reader', 'user', 'Pending with no activity flag')
    await mutateTeamFileAsync(h.teamName, team => ({
      ...team, members: team.members.map(entry => entry.name === 'writer'
        ? { ...entry, terminated: state === 'terminated', mailDelivery: { id: 'accepted', state: 'accepted', brief: false, keys: [receiptKey(accepted!)] } }
        : { ...entry, terminated: false, isActive: undefined }),
    }))
    await planRequest(h)
    await h.waitFor(async () => (await readUnreadMessages('writer', h.teamName)).length === 1, 'accepted receipt repair')
    await Bun.sleep(650)
    expect(h.requests).toHaveLength(2)
    expect((await readUnreadMessages('writer', h.teamName)).map(mail => mail.text)).toEqual(['Queued before Stop'])
    expect(requireControl(await planRequest(h)).members).toMatchObject([
      { state: 'paused', selectable: true }, { state: 'paused', selectable: true },
    ])
  } finally { await h.cleanup() }
}, 30_000)

test('unknown or mismatched Stop records block rehydration without rewriting the roster', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { getTeamFilePath, mutateTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
  const { memberControl } = await import('./teamRuntimeControl.js')
  const h = await startHarness(['reader'])
  try {
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    await h.waitFor(async () => !!(await h.teamMember('reader'))?.terminated, 'stopped worker')
    runtime.forgetTeamPlanRuntimesForTests()
    const stop = memberControl((await h.teamMember('reader'))!).userStop
    if (!stop || typeof stop !== 'object') throw new Error('Missing Stop record')
    for (const change of [{ version: 2 }, { incarnationId: 'previous-team' }, { planId: 'other-plan' }, { sessionId: 'other-worker' }]) {
      await mutateTeamFileAsync(h.teamName, team => ({
        ...team, members: team.members.map(entry => ({ ...entry, userStop: { ...stop, ...change } })),
      }))
      const path = getTeamFilePath(h.teamName)
      const before = await readFile(path, 'utf8')
      expect((await planRequest(h)).status).toBe(409)
      expect(runtime.isTeamPlanRuntimeActive(h.planId)).toBe(false)
      expect(await readFile(path, 'utf8')).toBe(before)
    }
  } finally { await h.cleanup() }
}, 30_000)

test("a user's direct message resumes a stopped member without waiting for the lead", async () => {
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    const before = h.requests.length
    await messageMember(h, 'reader', 'user', 'Keep going on your own')
    await h.waitFor(() => h.requests.length > before, 'resumed member turn')
    expect(h.requests.at(-1)?.resumed).toBe(h.memberIds.reader)
    expect(h.requests.at(-1)?.prompt).toContain('Keep going on your own')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a member being restarted counts as running until its process is up', async () => {
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    const sessionId = h.memberIds.reader!
    await h.service.stopSessionAndWait(sessionId)
    await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === true, 'stopped member to be recorded')
    const start = h.service.startSession.bind(h.service)
    let release!: () => void
    const released = new Promise<void>(resolve => { release = resolve })
    let restarting = false
    const spy = spyOn(h.service, 'startSession').mockImplementation(async (...args: Parameters<typeof start>) => {
      if (args[0] === sessionId) {
        restarting = true
        await released
      }
      return start(...args)
    })
    try {
      const before = h.requests.length
      await messageMember(h, 'reader', 'team-lead', 'Check one more file')
      await h.waitFor(() => restarting, 'restart to begin')
      // TeamDelete only waits for members that are not terminated, and a lead
      // whose team looks finished is told to end it.
      expect(await h.teamMember('reader')).toMatchObject({ isActive: true, terminated: false })
      // The roster must also say the member is being restarted, so the UI
      // does not read the entry as a member that is already working.
      expect((await h.teamMember('reader'))?.restarting).toBe(true)
      release()
      await h.waitFor(() => h.requests.length > before, 'restarted member turn')
      await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === false, 'restarted turn to end')
      expect(await h.teamMember('reader')).toMatchObject({ terminated: false, restarting: false })
    } finally {
      release()
      spy.mockRestore()
    }
  } finally {
    await h.cleanup()
  }
}, 30_000)

test.each(['model', 'stop'])('an unconfirmed restart shutdown keeps its process registered (%s)', async phase => {
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    const id = h.memberIds.reader!
    await h.service.stopSessionAndWait(id, undefined, { requireExit: true })
    const control = h.service.requestControl.bind(h.service)
    const model = spyOn(h.service, 'requestControl').mockImplementation(async (...args) => {
      if (args[0] === id && args[1].subtype === 'set_model') {
        if (phase === 'model') throw new Error('model setup failed')
        const result = await control(...args)
        h.service.sendInterrupt(h.parentId)
        return result
      }
      return control(...args)
    })
    const shutdown = spyOn(h.service, 'stopSessionAndWait').mockRejectedValue(new Error('exit unconfirmed'))
    try {
      await messageMember(h, 'reader', 'user', 'Keep this queued')
      await h.waitFor(async () => shutdown.mock.calls.length > 0 &&
        (await h.teamMember('reader'))?.restarting === false, 'failed shutdown recorded')
      await h.service.waitForTeamWorkersStopped(h.parentId)
      expect(h.service.hasSession(id)).toBe(true)
      expect(await h.teamMember('reader')).toMatchObject({ sessionId: id, terminated: false, hold: 'unknown' })
      expect(requireControl(await planRequest(h)).members[0]).toMatchObject({ state: 'unknown', selectable: false })
      expect(h.memberRequests('reader')).toHaveLength(1)
    } finally {
      shutdown.mockRestore()
      model.mockRestore()
    }
    const { stopTeamPlanRuntime } = await import('./teamPlanRuntime.js')
    await stopTeamPlanRuntime(h.planId)
    expect(h.service.hasSession(id)).toBe(false)
    expect((await h.teamMember('reader'))?.terminated).toBe(true)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a Stop while a member is restarting leaves that member stopped', async () => {
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    const sessionId = h.memberIds.reader!
    await h.service.stopSessionAndWait(sessionId)
    const start = h.service.startSession.bind(h.service)
    let stopped = false
    const spy = spyOn(h.service, 'startSession').mockImplementation(async (...args: Parameters<typeof start>) => {
      // The user presses Stop after the restart began but before its process
      // exists, so Stop's kill pass cannot see it.
      if (args[0] === sessionId && !stopped) {
        stopped = true
        h.service.sendInterrupt(h.parentId)
      }
      return start(...args)
    })
    try {
      await messageMember(h, 'reader', 'team-lead', 'Check one more file')
      await h.waitFor(() => stopped, 'restart to begin')
      await h.service.waitForTeamWorkersStopped(h.parentId)
      await new Promise(resolve => setTimeout(resolve, 800))
      expect(h.service.hasSession(sessionId)).toBe(false)
      expect(await h.teamMember('reader')).toMatchObject({ terminated: true, restarting: false })
    } finally {
      spy.mockRestore()
    }
  } finally {
    await h.cleanup()
  }
}, 30_000)

test("after a Stop, the lead's next message tells it which members stopped and how to resume them", async () => {
  const h = await startHarness(['reader', 'writer'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 2, 'initial turn reports')
    // Without a Stop or a failure there is nothing to tell.
    expect(await userMessagesLead(h)).toEqual([])

    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    const notices = await userMessagesLead(h)
    await userMessagesLead(h, notices)

    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain("[Team runtime notice] The user's Stop also stopped your team")
    expect(notices[0]).toMatch(/- reader: #\d+ Task for reader \(pending\)/)
    expect(notices[0]).toMatch(/- writer: #\d+ Task for writer \(pending\)/)
    expect(notices[0]).toContain('SendMessage each member that still has work')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a rejected wake notice waits for the next user message but an uncertain one stays consumed', async () => {
  const { noteLeadUserMessage } = await import('./teamPlanRuntime.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    const rejected = spyOn(h.service, 'sendMessage').mockResolvedValue(false)
    try {
      await noteLeadUserMessage(h.parentId)
      expect(rejected).toHaveBeenCalledTimes(1)
    } finally { rejected.mockRestore() }
    const uncertain = spyOn(h.service, 'sendMessage').mockRejectedValue(new Error('connection closed after write'))
    try {
      await expect(noteLeadUserMessage(h.parentId)).rejects.toThrow('connection closed after write')
      expect(uncertain).toHaveBeenCalledTimes(1)
    } finally { uncertain.mockRestore() }
    expect(await userMessagesLead(h)).toEqual([])
  } finally { await h.cleanup() }
}, 30_000)

test("after any failure, the user's next message tells the lead which members to wake, once per failure", async () => {
  const { setTeamRuntimeTimingForTests } = await import('./teamPlanRuntime.js')
  setTeamRuntimeTimingForTests({ autoContinueDelaysMs: [40] })
  const h = await startHarness(['billing', 'network', 'crash', 'healthy'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 4, 'initial turn reports')
    const notices: string[] = []
    const failureCount = async () => (await h.leadNotifications()).filter(item => item.idleReason === 'failed').length
    // Model calls are answered in arrival order, so members fail one at a
    // time: billing is final, a dropped connection exhausts its one retry,
    // and a crash ends the process.
    for (const [name, replies] of [
      ['billing', ['FIXTURE_ERROR:Credit balance is too low']],
      ['network', ['FIXTURE_ERROR:API Error: Connection error.', 'FIXTURE_ERROR:API Error: Connection error.']],
      ['crash', ['FIXTURE_CRASH']],
    ] as const) {
      const count = await failureCount()
      h.replies.push(...replies)
      await messageMember(h, name, 'team-lead', 'Keep working')
      await h.waitFor(async () => await failureCount() > count, `${name} failure`)
    }

    // No Stop happened, yet the user's next message names every member
    // that stopped on an error.
    await userMessagesLead(h, notices)
    expect(notices).toHaveLength(1)
    const notice = notices[0]!
    expect(notice).toContain('[Team runtime notice]')
    expect(notice).toMatch(/- billing \(stopped on an error: Credit balance is too low\): #\d+ Task for billing \(pending\)/)
    expect(notice).toMatch(/- network \(stopped on an error: [^)]*Connection error[^\n]*\): #\d+ Task for network/)
    expect(notice).toMatch(/- crash \(stopped on an error: [^\n]*exited[^\n]*\): #\d+ Task for crash/)
    expect(notice).not.toContain('healthy')
    expect(notice).toContain('SendMessage each member that still has work')

    // Each failure is announced once.
    await userMessagesLead(h, notices)
    expect(notices).toHaveLength(1)

    // The lead wakes a member: it continues in its own conversation.
    const before = h.requests.length
    await messageMember(h, 'billing', 'team-lead', 'Billing is fixed, continue')
    await h.waitFor(() => h.requests.length > before, 'woken member turn')
    expect(h.requests.at(-1)?.prompt).toContain('Billing is fixed, continue')
    await h.waitFor(async () => (await h.teamMember('billing'))?.isActive === false, 'woken turn to finish')

    // A new failure is announced again, alone.
    const count = await failureCount()
    h.replies.push('FIXTURE_ERROR:Credit balance is too low')
    await messageMember(h, 'billing', 'team-lead', 'One more thing')
    await h.waitFor(async () => await failureCount() > count, 'second billing failure')
    await userMessagesLead(h, notices)
    expect(notices).toHaveLength(2)
    expect(notices[1]).toContain('- billing (stopped on an error')
    expect(notices[1]).not.toContain('- network')
  } finally {
    await h.cleanup()
  }
}, 60_000)

test('a fast member failure survives a delayed delivery receipt and reaches the lead once', async () => {
  const { memberControl } = await import('./teamRuntimeControl.js')
  const harness = await startHarness(['reader'])
  try {
    await harness.waitFor(async () => (await harness.leadNotifications()).length === 1, 'initial turn report')
    const send = harness.service.sendMessage.bind(harness.service)
    let failedBeforeReceipt = false
    const delayed = spyOn(harness.service, 'sendMessage').mockImplementation(async (...args: Parameters<typeof send>) => {
      const accepted = await send(...args)
      if (accepted && args[0] === harness.memberIds.reader) {
        await harness.waitFor(async () => (await harness.leadNotifications()).some(item => item.idleReason === 'failed'), 'fast failure')
        failedBeforeReceipt = true
      }
      return accepted
    })
    try {
      harness.replies.push('FIXTURE_ERROR:Credit balance is too low')
      await messageMember(harness, 'reader', 'team-lead', 'Check the report')
      await harness.waitFor(async () => failedBeforeReceipt && !memberControl((await harness.teamMember('reader'))!).mailDelivery, 'delivery receipt')
    } finally {
      delayed.mockRestore()
    }
    const notices = await userMessagesLead(harness)
    await userMessagesLead(harness, notices)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('reader (stopped on an error: Credit balance is too low)')
    expect(harness.memberRequests('reader')).toHaveLength(2)
  } finally {
    await harness.cleanup()
  }
}, 30_000)

test('stopping and resuming the team repeatedly is never mistaken for a crash loop', async () => {
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    // More Stop/resume cycles than the crash-loop guard allows restarts.
    for (let cycle = 1; cycle <= 4; cycle++) {
      h.service.sendInterrupt(h.parentId)
      await h.service.waitForTeamWorkersStopped(h.parentId)
      await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === true, `stop ${cycle} to be recorded`)
      const before = h.requests.length
      await userMessagesLead(h)
      await messageMember(h, 'reader', 'team-lead', `Continue after stop ${cycle}`)
      await h.waitFor(() => h.requests.length > before, `resume ${cycle}`)
      expect(h.requests.at(-1)?.prompt).toContain(`Continue after stop ${cycle}`)
      await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === false, `resume ${cycle} to be recorded`)
    }
    expect((await h.leadNotifications()).filter(item => item.idleReason === 'failed')).toEqual([])
    expect((await h.teamMember('reader') as any).lastError).toBeUndefined()
  } finally {
    await h.cleanup()
  }
}, 60_000)

test('replacing the lead process keeps members working and restores the roster on the next lead start', async () => {
  const h = await startHarness(['reader'])
  try {
    const control = spyOn(h.service, 'requestControl')
    h.service.stopSession(h.parentId, { keepTeamWorkers: true })
    expect(h.service.hasSession(h.parentId)).toBe(false)
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(true)
    const { ProviderService } = await import('./providerService.js')
    await h.service.startSession(h.parentId, home, `ws://127.0.0.1:${ProviderService.getServerPort()}/sdk/${h.parentId}?token=parent-2`, { teamWorker: { parentSessionId: 'external', teamName: 'lead-fixture', memberId: 'lead', name: 'leader', systemPrompt: 'lead fixture' } })
    await h.waitFor(() => control.mock.calls.some(([sessionId, request]) => sessionId === h.parentId && (request as { subtype?: string }).subtype === 'team_runtime_snapshot'), 'team snapshot after lead restart')
    const before = h.requests.length
    await messageMember(h, 'reader', 'team-lead', 'Still there?')
    await h.waitFor(() => h.requests.length > before, 'member turn after lead restart')
    expect(h.requests.at(-1)?.resumed).toBeNull()
    control.mockRestore()
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('two restarts retire a lost automatic retry until an explicit instruction to that member', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  runtime.setTeamRuntimeTimingForTests({ autoContinueDelaysMs: [30_000] })
  const h = await startHarness(['reader', 'writer'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 2, 'initial results')
    const { listTasks, getCanonicalTeamTaskListId, updateTask } = await import('../../utils/tasks.js')
    const listId = getCanonicalTeamTaskListId(h.teamName)
    const done = (await listTasks(listId)).find(task => task.owner === 'writer')!
    await updateTask(listId, done.id, { status: 'completed' })
    h.replies.push('FIXTURE_ERROR:API Error: 502 Bad Gateway')
    await messageMember(h, 'reader', 'team-lead', 'Check the runner')
    await h.waitFor(async () => !!(await h.teamMember('reader'))?.autoRetry, 'retry scheduled')
    const { mutateTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
    await mutateTeamFileAsync(h.teamName, team => ({
      ...team,
      members: team.members.map(entry => entry.name === 'reader' ? { ...entry, extension: { keep: true } } : entry),
    }))
    const error = (await h.teamMember('reader'))!.lastError
    expect(error).toContain('502')
    runtime.forgetTeamPlanRuntimesForTests()
    await h.service.stopSessionAndWait(h.memberIds.reader!)
    await h.service.stopSessionAndWait(h.memberIds.writer!)
    const before = h.requests.length
    await messageMember(h, 'reader', 'writer', 'Background handoff')
    expect(await runtime.rehydrateTeamPlanRuntimesForSession(h.parentId)).toBe(true)
    const reader = await h.teamMember('reader')
    expect(reader?.autoRetry).toBeUndefined()
    expect(reader).toMatchObject({ lastError: error, terminated: true, isActive: false })
    expect((await userMessagesLead(h)).join(' ')).toContain(error!)
    await new Promise(resolve => setTimeout(resolve, 650))
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(false)
    expect(h.requests).toHaveLength(before)

    runtime.forgetTeamPlanRuntimesForTests()
    expect(await runtime.rehydrateTeamPlanRuntimesForSession(h.parentId)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 650))
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(false)
    expect(h.requests).toHaveLength(before)
    expect(await h.teamMember('reader')).toMatchObject({ lastError: error, retryInterrupted: true, extension: { keep: true } })

    // The SDK result can arrive before acceptance and wait longer for the roster lock.
    const locks = await import('../../utils/lockfile.js')
    const { getTeamFilePath } = await import('../../utils/swarm/teamHelpers.js')
    const { memberControl } = await import('./teamRuntimeControl.js')
    const roster = getTeamFilePath(h.teamName)
    const lock = locks.lock
    const send = h.service.sendMessage.bind(h.service)
    const releaseResult = Promise.withResolvers<void>()
    let resultWaiting = false
    using blocked = spyOn(locks, 'lock').mockImplementation(async (file, options) => {
      if (file === roster && h.requests.length > before && !resultWaiting) {
        resultWaiting = true
        await releaseResult.promise
      }
      return lock(file, options)
    })
    using delayed = spyOn(h.service, 'sendMessage').mockImplementation(async (...args: Parameters<typeof send>) => {
      const accepted = await send(...args)
      if (accepted && args[0] === h.memberIds.reader) await h.waitFor(() => resultWaiting, 'fast result')
      return accepted
    })
    try {
      await messageMember(h, 'reader', 'user', 'Retry just this review')
      await h.waitFor(async () => resultWaiting && !memberControl((await h.teamMember('reader'))!).mailDelivery, 'receipt ahead of result')
      const accepted = await h.teamMember('reader')
      expect(accepted?.lastError).toBeUndefined()
      expect(accepted).not.toHaveProperty('retryInterrupted')
      expect(accepted?.isActive).toBe(false)
    } finally {
      releaseResult.resolve()
    }
    await h.waitFor(() => h.requests.length > before, 'explicit retry')
    expect(h.requests.slice(before)).toMatchObject([{ agent: 'reader', resumed: h.memberIds.reader }])
    expect(h.requests.at(-1)?.prompt).toContain('Retry just this review')
    await h.waitFor(async () => (await h.teamMember('reader'))?.retryInterrupted === undefined, 'retry acceptance recorded')
    const resumed = await h.teamMember('reader')
    expect(resumed?.lastError).toBeUndefined()
    expect(resumed).not.toHaveProperty('retryInterrupted')
    expect(resumed).toMatchObject({ extension: { keep: true } })
    expect(h.service.hasSession(h.memberIds.writer!)).toBe(false)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('rehydration honors queued lead retries and keeps ordinary stopped members resumable by teammates', async () => {
  const runtime = await import('./teamPlanRuntime.js')
  const { mutateTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
  const h = await startHarness(['reader', 'writer', 'reviewer'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 3, 'initial results')
    runtime.forgetTeamPlanRuntimesForTests()
    await h.service.stopSessionAndWait(h.memberIds.reader!)
    await h.service.stopSessionAndWait(h.memberIds.writer!)
    await h.service.stopSessionAndWait(h.memberIds.reviewer!)
    await mutateTeamFileAsync(h.teamName, team => ({
      ...team,
      members: team.members.map(entry => {
        if (entry.name === 'reader') return { ...entry, lastError: '502', autoRetry: { attempt: 1, max: 2, nextAt: Date.now() + 30_000 } }
        if (entry.name === 'writer') return { ...entry, terminated: true, lastError: 'Process exited' }
        return entry
      }),
    }))
    await messageMember(h, 'reader', 'team-lead', 'Retry the review')
    await messageMember(h, 'writer', 'reader', 'Use this handoff')
    await messageMember(h, 'reviewer', 'writer', 'Handoff to an idle member')
    expect(await runtime.rehydrateTeamPlanRuntimesForSession(h.parentId)).toBe(true)
    await h.waitFor(() => ['reader', 'writer', 'reviewer'].every(name => h.memberRequests(name).length === 2), 'queued instructions')
    expect(h.memberRequests('reader')[1]?.prompt).toContain('Retry the review')
    expect(h.memberRequests('writer')[1]?.prompt).toContain('Use this handoff')
    expect(h.memberRequests('reviewer')[1]?.prompt).toContain('Handoff to an idle member')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a team whose owner was lost is rehydrated dormant and its members restart on demand', async () => {
  let releaseInitialMember!: () => void
  const initialMemberReply = new Promise<void>(resolve => { releaseInitialMember = resolve })
  const h = await startHarness(['reader'], { initialMemberReply })
  try {
    await h.waitFor(() => h.leadRequests.length > 0, 'delayed lead model request')
    expect(h.memberRequests('reader')).toHaveLength(1)
    releaseInitialMember()
    // The fixture persists its reply before sending the result that produces
    // this notice. A provider request alone does not guarantee a resume file.
    await h.waitFor(async () => (await h.leadNotifications()).some(item =>
      item.from === 'reader' && item.type === 'idle_notification' && item.idleReason !== 'failed',
    ), 'initial reader transcript to be written before losing its owner')
    const runtime = await import('./teamPlanRuntime.js')
    // Simulate a server restart: the processes and the in-memory owner are gone.
    await h.service.stopSessionAndWait(h.memberIds.reader!)
    runtime.forgetTeamPlanRuntimesForTests()
    expect(runtime.isTeamPlanRuntimeActive(h.planId)).toBe(false)
    expect(await runtime.rehydrateTeamPlanRuntimesForSession(h.parentId)).toBe(true)
    expect(runtime.isTeamPlanRuntimeActive(h.planId)).toBe(true)
    await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === true, 'dormant member state')
    const before = h.memberRequests('reader').length
    await messageMember(h, 'reader', 'team-lead', 'Resume after restart')
    const restartedTurn = () => h.memberRequests('reader').slice(before)
      .find(request => request.prompt.includes('Resume after restart'))
    await h.waitFor(() => restartedTurn() !== undefined, 'reader restarted after losing its owner')
    expect(restartedTurn()?.resumed).toBe(h.memberIds.reader)
  } finally {
    releaseInitialMember()
    await h.cleanup()
  }
}, 30_000)

test("after a server restart, the user's next message tells the lead which members the restart stopped, once", async () => {
  const h = await startHarness(['reader', 'writer'])
  try {
    const { createShutdownRequestMessage } = await import('../../utils/teammateMailbox.js')
    await h.waitFor(async () => (await h.leadNotifications()).length === 2, 'initial turn reports')
    // writer agreed to leave before the restart; reader was still at work.
    await messageMember(h, 'writer', 'team-lead', JSON.stringify(createShutdownRequestMessage({ requestId: 'stop-writer', from: 'team-lead', reason: 'FIXTURE_APPROVE_SHUTDOWN' })))
    await h.waitFor(async () => (await h.teamMember('writer'))?.terminated === true, 'writer gone')
    const runtime = await import('./teamPlanRuntime.js')
    // The server restarts: the in-memory owner and every process are gone, and
    // nothing recorded reader's end (its supervisor died with the server).
    runtime.forgetTeamPlanRuntimesForTests()
    await h.service.stopSessionAndWait(h.memberIds.reader!)
    expect(await runtime.rehydrateTeamPlanRuntimesForSession(h.parentId)).toBe(true)

    // Nothing wakes reader by itself; the lead, waiting for its report, is told.
    const notices = await userMessagesLead(h)
    await userMessagesLead(h, notices)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('[Team runtime notice] The app restarted, which stopped these members of your team')
    expect(notices[0]).toMatch(/- reader: #\d+ Task for reader \(pending\)/)
    expect(notices[0]).not.toContain('- writer')
    expect(notices[0]).toContain('SendMessage each member that still has work')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test.each(['active', 'retired'])('the first lead input joins cold recovery once for the %s team', async state => {
  const runtime = await import('./teamPlanRuntime.js')
  const { migrationMaintenance } = await import('../migrationMaintenance.js')
  const { ProviderService } = await import('./providerService.js')
  const mailbox = await import('../../utils/teammateMailbox.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    await h.service.stopSessionAndWait(h.parentId)
    runtime.forgetTeamPlanRuntimesForTests()
    const gate = Promise.withResolvers<void>()
    const read = mailbox.readUnreadMessages
    let restoring = false
    const blocked = spyOn(mailbox, 'readUnreadMessages').mockImplementation(async (name, team) => {
      if (!restoring && team === h.teamName && name === 'reader') {
        restoring = true
        await gate.promise
      }
      return read(name, team)
    })
    const send = spyOn(h.service, 'sendMessage')
    const control = spyOn(h.service, 'requestControl')
    try {
      await h.service.startSession(h.parentId, home, `ws://127.0.0.1:${ProviderService.getServerPort()}/sdk/${h.parentId}?token=cold`, {
        providerId: h.providerId, model: 'cheap',
      })
      await h.waitFor(() => restoring, 'cold mailbox read')
      expect(await h.service.sendMessage(h.parentId, 'Continue the review')).toBe(true)
      let current = true
      const first = runtime.noteLeadUserMessage(h.parentId, () => current)
      const next = runtime.noteLeadUserMessage(h.parentId, () => current)
      if (state === 'retired') {
        // The plan page recovered first. Session teardown then retired that owner.
        expect((await planRequest(h)).plan.state).toBe('running')
        current = false
        await runtime.stopTeamPlanRuntimesForParent(h.parentId)
      }
      gate.resolve()
      await Promise.all([first, next, migrationMaintenance.drain()])
      if (state === 'retired') {
        expect(runtime.isTeamPlanRuntimeActive(h.planId)).toBe(false)
        expect(control.mock.calls.filter(([, request]) => request.subtype === 'team_runtime_snapshot')).toHaveLength(0)
        expect(send.mock.calls.filter(([, text]) => text.includes("The user's Stop"))).toHaveLength(0)
        return
      }
      expect(control.mock.calls.filter(([, request]) => request.subtype === 'team_runtime_snapshot')).toHaveLength(1)
      expect(send.mock.calls.filter(([id, text]) => id === h.parentId && text.includes("The user's Stop"))).toHaveLength(1)
      expect(h.memberRequests('reader')).toHaveLength(1)
      await messageMember(h, 'reader', 'team-lead', 'Continue after the restart')
      await h.waitFor(async () => (await h.leadNotifications()).length === 2, 'authorized instruction')
      expect(h.memberRequests('reader').slice(1)).toMatchObject([{ resumed: h.memberIds.reader, prompt: expect.stringContaining('Continue after the restart') }])
      await runtime.stopTeamPlanRuntime(h.planId)
      await runtime.noteLeadUserMessage(h.parentId)
      expect(runtime.isTeamPlanRuntimeActive(h.planId)).toBe(false)
    } finally {
      gate.resolve()
      blocked.mockRestore()
      send.mockRestore()
      control.mockRestore()
      await migrationMaintenance.drain()
    }
  } finally { await h.cleanup() }
}, 30_000)

test('after a server restart the next lead start re-owns the team and restores its roster', async () => {
  let releaseInitialMember!: () => void
  const initialMemberReply = new Promise<void>(resolve => { releaseInitialMember = resolve })
  const h = await startHarness(['reader'], { initialMemberReply })
  try {
    // Keep the member's initial result pending until the delayed launch notice
    // has reached the lead's model; its request must not count as a member turn.
    await h.waitFor(() => h.leadRequests.length > 0, 'delayed lead model request')
    expect(h.memberRequests('reader')).toHaveLength(1)
    releaseInitialMember()
    // Resume requires an existing transcript. A request reaching the provider
    // does not mean the fixture has written its result or finished the turn.
    await h.waitFor(async () => (await h.leadNotifications()).some(item =>
      item.from === 'reader' && item.type === 'idle_notification' && item.idleReason !== 'failed',
    ), 'initial reader turn to finish')
    const runtime = await import('./teamPlanRuntime.js')
    const { ProviderService } = await import('./providerService.js')
    await h.service.stopSessionAndWait(h.memberIds.reader!)
    h.service.stopSession(h.parentId, { keepTeamWorkers: true })
    runtime.forgetTeamPlanRuntimesForTests()
    const control = spyOn(h.service, 'requestControl')
    // A real lead is an ordinary session, never a team worker.
    await h.service.startSession(h.parentId, home, `ws://127.0.0.1:${ProviderService.getServerPort()}/sdk/${h.parentId}?token=parent-3`, {})
    await h.waitFor(() => runtime.isTeamPlanRuntimeActive(h.planId), 're-owned team', 20_000)
    await h.waitFor(() => control.mock.calls.some(([sessionId, request]) => sessionId === h.parentId && (request as { subtype?: string }).subtype === 'team_runtime_snapshot'), 'restored roster')
    control.mockRestore()
    const before = h.memberRequests('reader').length
    await messageMember(h, 'reader', 'team-lead', 'Pick up where you left off')
    const restartedTurn = () => h.memberRequests('reader').slice(before)
      .find(request => request.prompt.includes('Pick up where you left off'))
    await h.waitFor(() => restartedTurn() !== undefined, 'reader restarted after server restart')
    expect(restartedTurn()?.resumed).toBe(h.memberIds.reader)
  } finally {
    releaseInitialMember()
    await h.cleanup()
  }
}, 30_000)

test('ending a lead (/clear or deletion) stops its team and removes only its reviewed team', async () => {
  const h = await startHarness(['reader'])
  try {
    const runtime = await import('./teamPlanRuntime.js')
    const { getTeamDir, writeTeamFileAsync, readTeamFile } = await import('../../utils/swarm/teamHelpers.js')
    // Another session's team and an unreviewed (CLI) team of the same lead stay.
    await writeTeamFileAsync('other-team', { name: 'other-team', createdAt: 1, leadAgentId: 'team-lead@other-team', leadSessionId: 'someone-else', reviewRequired: true, members: [] })
    const { mutateTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
    await mutateTeamFileAsync(h.teamName, team => ({ ...team, reviewRequired: true }))
    await runtime.endTeamsForParent(h.parentId)
    expect(runtime.isTeamPlanRuntimeActive(h.planId)).toBe(false)
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(false)
    expect(readTeamFile(h.teamName)).toBeNull()
    await expect(readFile(join(getTeamDir(h.teamName), 'plan.json'), 'utf8')).rejects.toThrow()
    expect(readTeamFile('other-team')?.name).toBe('other-team')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test.each(['plan', 'parent'])('ending the old %s cannot remove a same-name replacement during worker shutdown', async target => {
  const runtime = await import('./teamPlanRuntime.js')
  const { cleanupTeamDirectories, readTeamFile, writeTeamFileAsync } = await import('../../utils/swarm/teamHelpers.js')
  const { readTeamPlan, ensureTeamDraft } = await import('../../utils/swarm/teamPlanStore.js')
  const tasks = await import('../../utils/tasks.js')
  const h = await startHarness(['reader'])
  const release = Promise.withResolvers<void>()
  const stop = h.service.stopSessionAndWait.bind(h.service)
  let draining = false
  const shutdown = spyOn(h.service, 'stopSessionAndWait').mockImplementation(async (...args) => {
    await stop(...args)
    if (args[0] === h.memberIds.reader) {
      draining = true
      await release.promise
    }
  })
  const control = spyOn(h.service, 'requestControl')
  let ending: Promise<unknown> | undefined
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial result')
    const old = (await readTeamPlan(h.teamName))!
    const team = readTeamFile(h.teamName)!
    ending = target === 'plan' ? runtime.endTeamOfPlan(old) : runtime.endTeamsForParent(h.parentId)
    await h.waitFor(() => draining, 'old worker shutdown')
    await cleanupTeamDirectories(h.teamName)
    const listId = tasks.getCanonicalTeamTaskListId(h.teamName)
    const createdAt = team.createdAt + 1
    await tasks.withTaskListLifecycleLock(listId, async () => {
      await tasks.beginTaskListLifecycle(listId, { teamName: h.teamName, leadSessionId: h.parentId, createdAt })
      await writeTeamFileAsync(h.teamName, { ...team, createdAt, members: [] })
    })
    const replacement = await ensureTeamDraft(h.teamName, h.parentId, old.leaderRuntime, { workDir: home })
    await tasks.createTask(listId, { subject: 'Replacement task', description: '', status: 'pending', blocks: [], blockedBy: [] })
    release.resolve()
    await ending
    expect(readTeamFile(h.teamName)?.createdAt).toBe(createdAt)
    expect((await readTeamPlan(h.teamName))?.planId).toBe(replacement.planId)
    expect((await tasks.listTasks(listId)).map(task => task.subject)).toEqual(['Replacement task'])
    expect(control.mock.calls.some(([, request]) => request.subtype === 'team_runtime_ended')).toBe(false)
  } finally {
    release.resolve()
    await ending?.catch(() => {})
    shutdown.mockRestore()
    control.mockRestore()
    await h.cleanup()
  }
}, 30_000)

test('a newly unblocked task wakes its idle owner once', async () => {
  const { setTeamRuntimeTimingForTests } = await import('./teamPlanRuntime.js')
  setTeamRuntimeTimingForTests({ unblockedTaskWakeDelayMs: 0 })
  const h = await startHarness(['reader'])
  try {
    const { createTask, updateTask, getCanonicalTeamTaskListId } = await import('../../utils/tasks.js')
    const taskListId = getCanonicalTeamTaskListId(h.teamName)
    const blocker = await createTask(taskListId, { subject: 'Blocker', description: '', status: 'in_progress', blocks: [], blockedBy: [] })
    const follow = await createTask(taskListId, { subject: 'Follow-up review', description: '', status: 'pending', owner: 'reader', blocks: [], blockedBy: [blocker] })
    await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === false, 'member idle')
    const before = h.requests.length
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(h.requests.length).toBe(before)
    await updateTask(taskListId, blocker, { status: 'completed' })
    await h.waitFor(() => h.requests.length > before, 'wake for the ready task')
    expect(h.requests.at(-1)?.prompt).toContain(`Task #${follow}`)
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(h.requests.filter(request => request.prompt.includes(`Task #${follow}`))).toHaveLength(1)
  } finally {
    await h.cleanup()
  }
}, 30_000)

/** recon maps the release; analyst reviews it once the map exists. */
async function startDependentTeam() {
  const h = await startHarness(['recon', 'analyst'], {
    tasks: [
      { id: 'map', subject: 'Map the release', ownerId: 'recon', dependencies: [] },
      { id: 'review', subject: 'Review the release', ownerId: 'analyst', dependencies: ['map'] },
    ],
    instructedAtLaunch: ['recon'],
  })
  const { listTasks, getCanonicalTeamTaskListId } = await import('../../utils/tasks.js')
  const taskListId = getCanonicalTeamTaskListId(h.teamName)
  const tasks = await listTasks(taskListId)
  return {
    ...h,
    taskListId,
    map: tasks.find(task => task.subject === 'Map the release')!.id,
    review: tasks.find(task => task.subject === 'Review the release')!.id,
    analystBriefs: () => h.requests.filter(request => request.prompt.includes('Work as analyst')),
  }
}

test('a member whose tasks all wait on other tasks gets its instructions only once one is ready', async () => {
  const { setTeamRuntimeTimingForTests } = await import('./teamPlanRuntime.js')
  // A redundant "task is ready" wake after the instructions would come at once.
  setTeamRuntimeTimingForTests({ unblockedTaskWakeDelayMs: 0 })
  const h = await startDependentTeam()
  try {
    const { updateTask } = await import('../../utils/tasks.js')
    expect(await h.teamMember('analyst')).toMatchObject({ isActive: false, awaitingDependencies: true })
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(h.analystBriefs()).toHaveLength(0)

    await updateTask(h.taskListId, h.map, { status: 'completed' })
    await h.waitFor(() => h.analystBriefs().length > 0, 'instructions once the review is ready')
    expect(h.analystBriefs()[0]!.prompt).toContain(`#${h.review} Review the release`)
    // recon completed without sending anything: the analyst is told, so it
    // asks instead of working without the result it depends on.
    expect(h.analystBriefs()[0]!.prompt).toContain('Nothing has reached you from recon yet')
    await h.waitFor(async () => (await h.teamMember('analyst'))?.awaitingDependencies === undefined, 'instructions recorded as delivered')
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(h.requests.filter(request => request.prompt.includes(`#${h.review}`))).toHaveLength(1)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test("only the user's own message starts a waiting member early; the lead's waits and arrives with its instructions", async () => {
  const h = await startDependentTeam()
  try {
    // A lead relays results as they come in; that must not start the member.
    await messageMember(h, 'analyst', 'team-lead', 'Forwarded: the inventory so far')
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(h.analystBriefs()).toHaveLength(0)
    expect(await h.teamMember('analyst')).toMatchObject({ isActive: false, awaitingDependencies: true })

    await messageMember(h, 'analyst', 'user', 'Start now, on my word')
    await h.waitFor(() => h.analystBriefs().length > 0, 'instructions with the user message')
    expect(h.analystBriefs()[0]!.prompt).toContain('Start now, on my word')
    expect(h.analystBriefs()[0]!.prompt).toContain('Forwarded: the inventory so far')
    await h.waitFor(async () => (await h.teamMember('analyst'))?.awaitingDependencies === undefined, 'instructions recorded as delivered')

    await messageMember(h, 'analyst', 'team-lead', 'One more thing')
    await h.waitFor(() => h.requests.some(request => request.prompt.includes('One more thing')), 'second message')
    expect(h.analystBriefs()).toHaveLength(1)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a shutdown request reaches a member that has not started yet, without its instructions', async () => {
  const h = await startDependentTeam()
  try {
    const { updateTask } = await import('../../utils/tasks.js')
    const { createShutdownRequestMessage } = await import('../../utils/teammateMailbox.js')
    await messageMember(h, 'analyst', 'team-lead', JSON.stringify(createShutdownRequestMessage({ requestId: 'shutdown-1', from: 'team-lead' })))
    await h.waitFor(() => h.requests.some(request => request.prompt.includes('shutdown-1')), 'shutdown request delivered')
    expect(h.analystBriefs()).toHaveLength(0)
    await h.waitFor(async () => (await h.teamMember('analyst'))?.isActive === false, 'member idle again')
    expect((await h.teamMember('analyst'))?.awaitingDependencies).toBe(true)

    // Declined or ignored, it still starts properly once its task is ready.
    await updateTask(h.taskListId, h.map, { status: 'completed' })
    await h.waitFor(() => h.analystBriefs().length > 0, 'instructions once the review is ready')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('after a Stop, a member that has not started yet starts once the team runs again and its task is ready', async () => {
  const h = await startDependentTeam()
  try {
    const { updateTask } = await import('../../utils/tasks.js')
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'recon report')
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    const notices = await userMessagesLead(h)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatch(/- recon: #\d+ Map the release \(pending\)/)
    expect(notices[0]).toContain(`- analyst: not started yet; it starts by itself once #${h.map} is completed, and messages to it wait until then`)

    await updateTask(h.taskListId, h.map, { status: 'completed' })
    await new Promise(resolve => setTimeout(resolve, 700))
    // A finished dependency does not undo the user's Stop.
    expect(h.analystBriefs()).toHaveLength(0)

    // The lead's instruction resumes the team even when it goes to the member
    // that has not started; that member then starts because its task is ready.
    await messageMember(h, 'analyst', 'team-lead', 'The user wants you to continue')
    await h.waitFor(() => h.analystBriefs().length > 0, 'analyst starts once the team runs again')
    expect(h.analystBriefs()[0]!.prompt).toContain('The user wants you to continue')
    // It never had a turn, so its own session starts afresh rather than resuming.
    expect(h.service.hasSession(h.memberIds.analyst!)).toBe(true)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('an interrupted Stop write holds queued user mail for a member waiting on dependencies', async () => {
  const { readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  const h = await startDependentTeam()
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'recon report')
    expect(await h.teamMember('analyst')).toMatchObject({ isActive: false, awaitingDependencies: true })
    await messageMember(h, 'analyst', 'user', 'Start the review now')
    await interruptWithoutRosterWrite(h)

    const current = await planRequest(h)
    const { plan } = current
    const control = requireControl(current)
    await Bun.sleep(700)
    expect(h.service.hasSession(h.memberIds.analyst!)).toBe(false)
    expect(h.memberRequests('analyst')).toHaveLength(0)
    expect(control.members.find(member => member.id === 'analyst')).toMatchObject({ state: 'paused', selectable: true })
    expect(await readUnreadMessages('analyst', h.teamName)).toMatchObject([{ text: 'Start the review now' }])

    const resume = await planRequest(h, 'resume', {
      sessionId: h.parentId, planId: h.planId, incarnationId: plan.incarnationId,
      expectedRevision: plan.revision, controlRevision: control.revision, requestId: 'reviewed',
      members: [{ id: 'analyst', sessionId: h.memberIds.analyst }],
    })
    expect(resume.status).toBe(200)
    await h.waitFor(async () => h.analystBriefs().length === 1 && !(await readUnreadMessages('analyst', h.teamName)).length, 'reviewed instruction')
    expect(h.memberRequests('analyst')).toMatchObject([{ prompt: expect.stringContaining('Start the review now') }])
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a member still waiting after a server restart gets its approved instructions once a task is ready', async () => {
  const h = await startDependentTeam()
  try {
    const runtime = await import('./teamPlanRuntime.js')
    const { updateTask } = await import('../../utils/tasks.js')
    await h.service.stopSessionAndWait(h.memberIds.recon!)
    await h.service.stopSessionAndWait(h.memberIds.analyst!)
    runtime.forgetTeamPlanRuntimesForTests()
    await messageMember(h, 'analyst', 'recon', 'Inventory for review')
    expect(await runtime.rehydrateTeamPlanRuntimesForSession(h.parentId)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(h.analystBriefs()).toHaveLength(0)

    await updateTask(h.taskListId, h.map, { status: 'completed' })
    await h.waitFor(() => h.analystBriefs().length > 0, 'instructions after the restart')
    expect(h.service.hasSession(h.memberIds.analyst!)).toBe(true)
    expect(h.analystBriefs()[0]!.prompt).toContain('Inventory for review')
    // The rebuilt instructions carry the live task ids.
    expect(h.analystBriefs()[0]!.prompt).toContain(`\\"id\\":\\"${h.review}\\"`)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('members written before deferred instructions rehydrate as already instructed', async () => {
  const h = await startHarness(['reader'])
  try {
    const runtime = await import('./teamPlanRuntime.js')
    // An older team file never carries awaitingDependencies.
    expect(await h.teamMember('reader')).not.toHaveProperty('awaitingDependencies')
    await h.service.stopSessionAndWait(h.memberIds.reader!)
    runtime.forgetTeamPlanRuntimesForTests()
    expect(await runtime.rehydrateTeamPlanRuntimesForSession(h.parentId)).toBe(true)
    const before = h.requests.length
    await messageMember(h, 'reader', 'team-lead', 'Resume after restart')
    await h.waitFor(() => h.requests.length > before, 'restarted member turn')
    expect(h.requests.at(-1)?.prompt).toContain('Resume after restart')
    expect(h.requests.at(-1)?.prompt).not.toContain('Work as reader')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test("a teammate's note does not start a waiting member and arrives with its instructions", async () => {
  const h = await startDependentTeam()
  try {
    const { updateTask } = await import('../../utils/tasks.js')
    const { readUnreadMessages } = await import('../../utils/teammateMailbox.js')
    // recon hands its result over before it closes the task.
    await messageMember(h, 'analyst', 'recon', 'Release map: three feature groups')
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(h.analystBriefs()).toHaveLength(0)
    expect(await readUnreadMessages('analyst', h.teamName)).toHaveLength(1)
    expect(await h.teamMember('analyst')).toMatchObject({ isActive: false, awaitingDependencies: true })

    await updateTask(h.taskListId, h.map, { status: 'completed' })
    await h.waitFor(() => h.analystBriefs().length > 0, 'instructions once the review is ready')
    expect(h.analystBriefs()[0]!.prompt).toContain('Release map: three feature groups')
    expect(h.analystBriefs()[0]!.prompt).toContain(`#${h.review} Review the release`)
    // The result it depends on is in hand, so nothing is reported missing.
    expect(h.analystBriefs()[0]!.prompt).not.toContain('Nothing has reached you')
    await h.waitFor(async () => (await readUnreadMessages('analyst', h.teamName)).length === 0, 'note marked as read')
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(h.requests.filter(request => request.prompt.includes('Release map: three feature groups'))).toHaveLength(1)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('the release-review plan that started its second layer first now runs layer by layer', async () => {
  const { setTeamRuntimeTimingForTests } = await import('./teamPlanRuntime.js')
  setTeamRuntimeTimingForTests({ unblockedTaskWakeDelayMs: 0 })
  // The approved plan of the reported run: one inventory, three analyses that
  // depend on it, a verification of all three, and a report by one analyst.
  const names = ['recon', 'perf-analyst', 'sec-analyst', 'ux-analyst', 'verifier']
  const h = await startHarness(names, {
    tasks: [
      { id: 't1', subject: 'Inventory', ownerId: 'recon', dependencies: [] },
      { id: 't2', subject: 'Performance', ownerId: 'perf-analyst', dependencies: ['t1'] },
      { id: 't3', subject: 'Security', ownerId: 'sec-analyst', dependencies: ['t1'] },
      { id: 't4', subject: 'Interaction', ownerId: 'ux-analyst', dependencies: ['t1'] },
      { id: 't5', subject: 'Verification', ownerId: 'verifier', dependencies: ['t2', 't3', 't4'] },
      { id: 't6', subject: 'Report', ownerId: 'perf-analyst', dependencies: ['t2', 't3', 't4', 't5'] },
    ],
    instructedAtLaunch: ['recon'],
  })
  try {
    const { listTasks, updateTask, getCanonicalTeamTaskListId } = await import('../../utils/tasks.js')
    const taskListId = getCanonicalTeamTaskListId(h.teamName)
    const id = Object.fromEntries((await listTasks(taskListId)).map(task => [task.subject, task.id]))
    const complete = (subject: string) => updateTask(taskListId, id[subject]!, { status: 'completed' })
    const briefs = (name: string) => h.requests.filter(request => request.prompt.includes(`Work as ${name}`))
    const instructed = () => names.filter(name => briefs(name).length > 0)
    const settle = () => new Promise(resolve => setTimeout(resolve, 600))

    await settle()
    expect(instructed()).toEqual(['recon'])
    // Each member is told who waits on its task, and to hand its result over
    // before completing it: the inventory goes to the three analysts.
    expect(briefs('recon')[0]!.prompt).toContain(`\\"handOffTo\\":[\\"perf-analyst\\",\\"sec-analyst\\",\\"ux-analyst\\"]`)
    expect(briefs('recon')[0]!.prompt).toContain('first SendMessage its result to each member listed there, then mark it completed')
    await h.waitFor(() => h.leadRequests.some(request => request.prompt.includes(`Approved team ${h.teamName} is running`)), 'launch notice to the lead')
    expect(h.leadRequests.find(request => request.prompt.includes(`Approved team ${h.teamName} is running`))!.prompt)
      .toContain('Every task of perf-analyst, sec-analyst, ux-analyst, verifier waits on other tasks')

    await complete('Inventory')
    await h.waitFor(() => instructed().length === 4, 'the three analysts to start')
    await settle()
    expect(instructed()).toEqual(['recon', 'perf-analyst', 'sec-analyst', 'ux-analyst'])

    await complete('Performance')
    await complete('Security')
    await settle()
    expect(briefs('verifier')).toHaveLength(0)
    await complete('Interaction')
    await h.waitFor(() => briefs('verifier').length > 0, 'the verifier to start')
    expect(briefs('verifier')[0]!.prompt).toContain(`#${id.Verification} Verification`)
    // An analyst hands its analysis to the verifier; its own report task is not a hand-off.
    expect(briefs('perf-analyst')[0]!.prompt).toContain(`\\"handOffTo\\":[\\"verifier\\"]`)
    // The verification goes to the analyst who writes the report.
    expect(briefs('verifier')[0]!.prompt).toContain(`\\"handOffTo\\":[\\"perf-analyst\\"]`)

    // The analyst that also owns the report is woken for it, not instructed twice.
    await h.waitFor(async () => (await h.teamMember('perf-analyst'))?.isActive === false, 'perf-analyst idle')
    await complete('Verification')
    await h.waitFor(() => h.requests.some(request => request.prompt.includes(`Task #${id.Report}`)), 'wake for the report')
    await settle()
    for (const name of names) expect(briefs(name)).toHaveLength(1)
  } finally {
    await h.cleanup()
  }
}, 60_000)

test('a transient lead mailbox read failure still requires a real shutdown approval', async () => {
  const mailbox = await import('../../utils/teammateMailbox.js')
  const { migrationMaintenance } = await import('../migrationMaintenance.js')
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    const history = mailbox.readMailboxHistory
    let attempts = 0
    using reads = spyOn(mailbox, 'readMailboxHistory').mockImplementation(async (name, team) => {
      if (name === 'team-lead' && team === h.teamName) {
        attempts++
        if (attempts === 1) throw new Error('Mailbox busy')
      }
      return history(name, team)
    })
    const request = mailbox.createShutdownRequestMessage({
      requestId: 'retry-read', from: 'team-lead', reason: 'FIXTURE_APPROVE_SHUTDOWN',
    })
    await messageMember(h, 'reader', 'team-lead', JSON.stringify(request))
    await h.waitFor(() => attempts > 0, 'lead inbox read')
    await migrationMaintenance.drain()
    expect(attempts).toBe(2)
    expect((await h.teamMember('reader'))?.terminated).toBe(true)
    expect((await h.teamMember('reader'))?.lastError).toBeUndefined()
    expect(await h.leadNotifications()).toContainEqual(expect.objectContaining({ from: 'reader', type: 'shutdown_approved' }))
  } finally {
    await h.cleanup()
  }
})

test('a member that leaves after approving a shutdown request is not reported as a failure', async () => {
  const h = await startHarness(['reader', 'writer'])
  try {
    const { createShutdownRequestMessage } = await import('../../utils/teammateMailbox.js')
    await h.waitFor(async () => (await h.leadNotifications()).length === 2, 'initial turn reports')
    const request = (marker: string) => JSON.stringify(createShutdownRequestMessage({ requestId: `stop-${marker}`, from: 'team-lead', reason: marker }))
    // reader agrees and leaves; writer's process disappears without answering.
    await messageMember(h, 'reader', 'team-lead', request('FIXTURE_APPROVE_SHUTDOWN'))
    await messageMember(h, 'writer', 'team-lead', request('FIXTURE_SHUTDOWN'))
    await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === true && (await h.teamMember('writer'))?.terminated === true, 'both processes gone')
    await h.waitFor(async () => (await h.leadNotifications()).some(item => item.from === 'writer' && item.idleReason === 'failed'), 'failure notice for the member that vanished')

    // An exit that is not recognised as approved is recorded a moment later,
    // so give that time to happen before asserting it did not.
    await new Promise(resolve => setTimeout(resolve, 900))
    expect((await h.teamMember('reader'))?.lastError).toBeUndefined()
    expect((await h.teamMember('writer'))?.lastError).toContain('exited')
    const notices = await h.leadNotifications()
    expect(notices.some(item => item.from === 'reader' && item.type === 'shutdown_approved')).toBe(true)
    expect(notices.filter(item => item.from === 'reader' && item.idleReason === 'failed')).toEqual([])
    // With the user's next message the lead hears about the failure only.
    const told = await userMessagesLead(h)
    expect(told).toHaveLength(1)
    expect(told[0]).toContain('- writer (stopped on an error')
    expect(told[0]).not.toContain('- reader')

    // The approval covers that one exit: a later crash is a failure again.
    const sessionId = h.memberIds.reader!
    await messageMember(h, 'reader', 'team-lead', 'One more check, please')
    await h.waitFor(() => h.service.hasSession(sessionId), 'reader restarted by the message')
    await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === false, 'reader idle after the message')
    h.replies.push('FIXTURE_CRASH')
    await messageMember(h, 'reader', 'team-lead', 'And another')
    await h.waitFor(async () => (await h.leadNotifications()).some(item => item.from === 'reader' && item.idleReason === 'failed'), 'failure notice for the later crash')
    expect((await h.teamMember('reader'))?.lastError).toBeTruthy()
  } finally {
    await h.cleanup()
  }
}, 30_000)

test("a slash command the user types in a member's conversation runs in the member's own CLI, and the lead is not told", async () => {
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    // The member failed the way an overflowing context does.
    h.replies.push('FIXTURE_ERROR:Prompt is too long')
    await messageMember(h, 'reader', 'team-lead', 'Read every file')
    await h.waitFor(async () => (await h.teamMember('reader') as any)?.lastError === 'Prompt is too long', 'failure to be recorded')
    // The roster records the failure before the lead is notified of it; count from the notice.
    await h.waitFor(async () => (await h.leadNotifications()).some(item => item.idleReason === 'failed'), 'failure notice')
    const notices = (await h.leadNotifications()).length

    const before = h.memberRequests('reader').length
    // The CLI can reach the fixture while the roster still shows the failed turn as idle.
    const release = h.holdReplies()
    try {
      await messageMember(h, 'reader', 'user', '/compact')
      await h.waitFor(() => h.memberRequests('reader').length > before, 'command turn')
      await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === true, 'command turn to start')
    } finally {
      release()
    }
    await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === false, 'command turn to end')
    // As typed, not a teammate message the model would read as text.
    expect(JSON.parse(h.memberRequests('reader').at(-1)!.prompt)).toEqual([{ type: 'text', text: '/compact' }])
    // The command answered the failure it was run for, and no turn report reached the lead.
    expect((await h.teamMember('reader') as any)?.lastError).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 600))
    expect((await h.leadNotifications()).length).toBe(notices)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test.each(['batch', 'replay', 'earlier error'])('accepted follow-ups keep the member working until consumed: %s', async mode => {
  const initial = Promise.withResolvers<void>()
  const harness = await startHarness(['reader'], { initialMemberReply: initial.promise })
  const release = harness.holdReplies()
  const sessionId = harness.memberIds.reader!
  const output = (frame: object) => harness.service.handleSdkPayload(sessionId, JSON.stringify(frame))
  const start = (ids: string[]) => output({ type: 'system', subtype: 'input_turn_start', message_uuids: ids })
  const send = spyOn(harness.service, 'sendMessage')
  try {
    start([])
    for (const instruction of ['Check the build', 'Check the exports']) {
      await messageMember(harness, 'reader', 'user', instruction)
      await harness.waitFor(() => harness.memberRequests('reader').some(request => request.prompt.includes(instruction)), instruction)
    }
    const ids = send.mock.calls.filter(([target]) => target === sessionId).map(call => call[3]!.messageUuid!)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    start(['unrelated'])
    const result = mode === 'earlier error' ? 'API Error: 502 Bad Gateway' : 'partial findings'
    output({ type: 'result', is_error: mode === 'earlier error', result })
    await harness.waitFor(async () => (await harness.leadNotifications()).length > 0 ||
      (await harness.teamMember('reader'))?.isActive === false, 'first turn settled')
    expect((await harness.teamMember('reader'))?.isActive).toBe(true)
    const interim = await harness.leadNotifications()
    expect(interim.some(item => item.type === 'idle_notification')).toBe(false)
    expect(interim[0]?.text).toContain(result)
    if (mode === 'replay') {
      start(ids.slice(0, 1))
      output({ type: 'user', isReplay: true, uuid: ids[1] })
    } else start(ids)
    output({ type: 'result', is_error: false, result: 'final findings' })
    await harness.waitFor(async () => (await harness.leadNotifications()).some(item => item.result === 'final findings'), 'final idle notice')
    expect((await harness.teamMember('reader'))?.isActive).toBe(false)
    expect((await harness.leadNotifications()).filter(item => item.type === 'idle_notification')).toHaveLength(1)
    expect(harness.memberRequests('reader')).toHaveLength(3)
  } finally {
    send.mockRestore()
    await harness.cleanup()
    initial.resolve()
    release()
  }
}, 30_000)

test('workers without input receipts keep follow-ups in the mailbox until the current turn finishes', async () => {
  const initial = Promise.withResolvers<void>()
  const harness = await startHarness(['reader'], { initialMemberReply: initial.promise })
  try {
    await messageMember(harness, 'reader', 'user', 'Review the second change')
    await harness.waitFor(() => harness.leadRequests.length > 0, 'lead startup')
    await Bun.sleep(700)
    expect(harness.memberRequests('reader')).toHaveLength(1)
    initial.resolve()
    await harness.waitFor(async () => (await harness.leadNotifications()).length === 2, 'separate worker results')
    expect(harness.memberRequests('reader')[1]?.prompt).toContain('Review the second change')
    expect((await harness.teamMember('reader'))?.isActive).toBe(false)
  } finally {
    initial.resolve()
    await harness.cleanup()
  }
}, 30_000)

test('a command waits until the member is idle, and what the user sends after it waits for it', async () => {
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    const release = h.holdReplies()
    const before = h.memberRequests('reader').length
    await messageMember(h, 'reader', 'team-lead', 'Review the runner')
    await h.waitFor(() => h.memberRequests('reader').length === before + 1, 'busy turn')
    await messageMember(h, 'reader', 'user', '/compact')
    await messageMember(h, 'reader', 'user', 'Then continue')
    // Queued behind a turn in flight, a command would be read as that turn's text.
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(h.memberRequests('reader').length).toBe(before + 1)
    release()
    await h.waitFor(() => h.memberRequests('reader').length >= before + 3, 'command, then the message')
    const [command, message] = h.memberRequests('reader').slice(before + 1).map(request => request.prompt)
    expect(JSON.parse(command!)).toEqual([{ type: 'text', text: '/compact' }])
    expect(message).toContain('Then continue')
    expect(message).toContain('teammate-message')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a member that cannot even answer a shutdown request is stopped, so the lead can end the team', async () => {
  const h = await startHarness(['reader'])
  const mailbox = await import('../../utils/teammateMailbox.js')
  const { TEAM_LEAD_NAME } = await import('../../utils/swarm/constants.js')
  const originalWrite = mailbox.writeToMailbox
  let releaseNotice!: () => void
  const noticeGate = new Promise<void>(resolve => { releaseNotice = resolve })
  let noticeHeld = false
  let noticeWrite: ReturnType<typeof originalWrite> | undefined
  const write = spyOn(mailbox, 'writeToMailbox').mockImplementation((...args) => {
    const notice = mailbox.isIdleNotification(args[1].text)
    if (args[0] === TEAM_LEAD_NAME && args[1].from === 'reader' && args[2] === h.teamName
      && notice?.idleReason === 'failed' && notice.failureReason?.includes('could not answer the shutdown request')) {
      noticeHeld = true
      noticeWrite = noticeGate.then(() => originalWrite(...args))
      return noticeWrite
    }
    return originalWrite(...args)
  })
  const failureNotice = async () => (await h.leadNotifications()).find(item => item.from === 'reader' && item.type === 'idle_notification' && item.idleReason === 'failed')
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    h.replies.push('FIXTURE_ERROR:Prompt is too long')
    await messageMember(h, 'reader', 'team-lead', JSON.stringify(mailbox.createShutdownRequestMessage({ requestId: 'stop-reader', from: 'team-lead', reason: 'done' })))
    await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === true, 'member to be stopped')
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(false)
    // Stopping the member is recorded before its failure notice is published.
    await h.waitFor(() => noticeHeld, 'shutdown failure notice write to begin')
    expect(await h.teamMember('reader')).toMatchObject({ terminated: true, isActive: false })
    expect(await failureNotice()).toBeUndefined()
    releaseNotice()
    await h.waitFor(async () => (await failureNotice()) !== undefined, 'shutdown failure notice to reach the lead')
    const failure = await failureNotice()
    expect(failure?.failureReason).toContain('could not answer the shutdown request')
  } finally {
    releaseNotice()
    try {
      // Drain the real write before cleanup can remove the mailbox.
      await noticeWrite
    } finally {
      write.mockRestore()
      await h.cleanup()
    }
  }
}, 30_000)

test("switching a running member's model applies at once and survives its restart", async () => {
  const h = await startHarness(['reader'])
  try {
    const { changeTeamMemberRuntime } = await import('./teamPlanRuntime.js')
    const { getTeamDir } = await import('../../utils/swarm/teamHelpers.js')
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    const controls: unknown[] = []
    const control = h.service.requestControl.bind(h.service)
    const spy = spyOn(h.service, 'requestControl').mockImplementation(async (...args: Parameters<typeof control>) => {
      if (args[0] === h.memberIds.reader) controls.push(args[1])
      return control(...args)
    })
    try {
      // "opus" on this provider maps to its capable model.
      const member = await changeTeamMemberRuntime(h.teamName, `reader@${h.teamName}`, { providerId: h.providerId, modelId: 'opus' })
      expect(member.model).toBe('capable')
    } finally {
      spy.mockRestore()
    }
    // Same provider: switched in place, the process keeps running.
    expect(controls).toEqual([{ subtype: 'set_model', model: 'capable' }])
    expect(h.service.hasSession(h.memberIds.reader!)).toBe(true)
    expect((await h.teamMember('reader'))?.model).toBe('capable')
    const plan = JSON.parse(await readFile(join(getTeamDir(h.teamName), 'plan.json'), 'utf8'))
    expect(plan.approvedSnapshot.members.find((item: any) => item.id === 'reader').runtime.modelId).toBe('capable')

    // A restart rebuilds the member from the approved record with the new model.
    h.replies.push('FIXTURE_CRASH')
    await messageMember(h, 'reader', 'team-lead', 'Check one more file')
    await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === true, 'crash')
    const before = h.memberRequests('reader').length
    await messageMember(h, 'reader', 'team-lead', 'Please continue')
    await h.waitFor(() => h.memberRequests('reader').length > before, 'restarted turn')
    expect(h.memberRequests('reader').at(-1)?.resumed).toBe(h.memberIds.reader!)
    expect(h.memberRequests('reader').at(-1)?.model).toBe('capable')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test("an idle member switched to another provider restarts from its own conversation on that provider", async () => {
  const h = await startHarness(['reader'])
  try {
    const { changeTeamMemberRuntime } = await import('./teamPlanRuntime.js')
    const { ProviderService } = await import('./providerService.js')
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === false, 'idle member')
    // Same loopback upstream, different provider: its model name shows which one the member uses.
    const other = await new ProviderService().addProvider({ ...fixtureProvider, name: 'other', baseUrl: h.upstreamUrl, apiKey: 'fake', models: { main: 'other-model', sonnet: 'other-model', opus: 'other-model', haiku: 'other-model' } })
    const member = await changeTeamMemberRuntime(h.teamName, `reader@${h.teamName}`, { providerId: other.id, modelId: 'other-model' })
    expect(member).toMatchObject({ model: 'other-model', providerId: other.id, providerName: 'other' })
    await h.waitFor(() => h.service.hasSession(h.memberIds.reader!), 'member restarted')
    expect(await h.teamMember('reader')).toMatchObject({ model: 'other-model', providerId: other.id, terminated: false })

    const before = h.memberRequests('reader').length
    await messageMember(h, 'reader', 'team-lead', 'Please continue')
    await h.waitFor(() => h.memberRequests('reader').length > before, 'turn on the new provider')
    expect(h.memberRequests('reader').at(-1)).toMatchObject({ resumed: h.memberIds.reader!, model: 'other-model' })
  } finally {
    await h.cleanup()
  }
}, 30_000)

test("a busy member's provider is not switched under it", async () => {
  const h = await startHarness(['reader'])
  try {
    const { changeTeamMemberRuntime } = await import('./teamPlanRuntime.js')
    const { ProviderService } = await import('./providerService.js')
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    const other = await new ProviderService().addProvider({ ...fixtureProvider, name: 'other', baseUrl: 'http://127.0.0.1:9', apiKey: 'fake', models: { main: 'other-model', sonnet: 'other-model', opus: 'other-model', haiku: 'other-model' } })
    const release = h.holdReplies()
    try {
      await messageMember(h, 'reader', 'team-lead', 'Review the runner')
      const { memberControl } = await import('./teamRuntimeControl.js')
      await h.waitFor(async () => {
        const member = await h.teamMember('reader')
        return member?.isActive === true && !memberControl(member).mailDelivery
      }, 'busy turn after delivery acknowledgement')
      // The team file is updated before the supervisor clears its in-memory acknowledgement.
      const { migrationMaintenance } = await import('../migrationMaintenance.js')
      await migrationMaintenance.drain()
      await expect(changeTeamMemberRuntime(h.teamName, `reader@${h.teamName}`, { providerId: other.id, modelId: 'other-model' })).rejects.toThrow('change its provider once it is idle')
      expect((await h.teamMember('reader'))?.model).toBe('cheap')
    } finally {
      release()
    }
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a command run on a member the user stopped leaves it stopped, and the lead is still told so', async () => {
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    await h.waitFor(async () => (await h.teamMember('reader'))?.terminated === true, 'stopped')
    const before = h.memberRequests('reader').length
    await messageMember(h, 'reader', 'user', '/compact')
    await h.waitFor(() => h.memberRequests('reader').length > before, 'command turn')
    await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === false, 'command turn to end')
    await new Promise(resolve => setTimeout(resolve, 400))
    const told = await userMessagesLead(h)
    expect(told).toHaveLength(1)
    expect(told[0]).toContain("The user's Stop")
    expect(told[0]).toContain('- reader: #1 Task for reader (pending)')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('in a stopped team a command runs even behind a held note, and the user message after it still resumes the member', async () => {
  const h = await startHarness(['reader', 'writer'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 2, 'initial turn reports')
    h.service.sendInterrupt(h.parentId)
    await h.service.waitForTeamWorkersStopped(h.parentId)
    // A teammate's note that arrived around the Stop waits for the team to resume.
    await messageMember(h, 'writer', 'reader', 'peer note sent around the Stop')
    await new Promise(resolve => setTimeout(resolve, 300))
    const before = h.memberRequests('writer').length
    await messageMember(h, 'writer', 'user', '/compact')
    await messageMember(h, 'writer', 'user', 'Now continue your task')
    await h.waitFor(() => h.memberRequests('writer').length >= before + 2, 'the command, then the resumed turn')
    const [command, resumed] = h.memberRequests('writer').slice(before).map(request => request.prompt)
    expect(JSON.parse(command!)).toEqual([{ type: 'text', text: '/compact' }])
    expect(resumed).toContain('peer note sent around the Stop')
    expect(resumed).toContain('Now continue your task')
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('nothing else reaches a member while a command it runs is under way', async () => {
  const h = await startHarness(['reader'])
  try {
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === false, 'idle member')
    const release = h.holdReplies()
    const before = h.memberRequests('reader').length
    await messageMember(h, 'reader', 'user', '/my-skill check the routes')
    await h.waitFor(() => h.memberRequests('reader').length === before + 1, 'command turn')
    // Sent mid-command, the CLI would fold it into the command's turn and the lead would never hear back.
    await messageMember(h, 'reader', 'team-lead', 'Also check the tests')
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(h.memberRequests('reader').length).toBe(before + 1)
    h.replies.push('skill done', 'tests checked')
    release()
    await h.waitFor(() => h.memberRequests('reader').length === before + 2, "the lead's message on its own turn")
    expect(h.memberRequests('reader').at(-1)!.prompt).toContain('Also check the tests')
    await h.waitFor(async () => (await h.leadNotifications()).some(item => item.result === 'tests checked'), "the lead's turn reported")
    expect((await h.leadNotifications()).some(item => item.result === 'skill done')).toBe(false)
  } finally {
    await h.cleanup()
  }
}, 30_000)

test("a reasoning effort change reaches the roster the desktop reads", async () => {
  const h = await startHarness(['reader'])
  try {
    const { changeTeamMemberRuntime } = await import('./teamPlanRuntime.js')
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === false, 'idle member')
    await changeTeamMemberRuntime(h.teamName, `reader@${h.teamName}`, { providerId: h.providerId, modelId: 'cheap', effortLevel: 'high' })
    expect(await h.teamMember('reader')).toMatchObject({ model: 'cheap', effortLevel: 'high' })
    await changeTeamMemberRuntime(h.teamName, `reader@${h.teamName}`, { providerId: h.providerId, modelId: 'cheap' })
    expect((await h.teamMember('reader') as any).effortLevel).toBeUndefined()
  } finally {
    await h.cleanup()
  }
}, 30_000)

test('a model switch the member cannot take changes nothing, and a failed restart keeps the previous provider', async () => {
  const h = await startHarness(['reader'])
  try {
    const { changeTeamMemberRuntime } = await import('./teamPlanRuntime.js')
    const { ProviderService } = await import('./providerService.js')
    const { getTeamDir } = await import('../../utils/swarm/teamHelpers.js')
    await h.waitFor(async () => (await h.leadNotifications()).length === 1, 'initial turn report')
    await h.waitFor(async () => (await h.teamMember('reader'))?.isActive === false, 'idle member')
    const planRuntime = async () => JSON.parse(await readFile(join(getTeamDir(h.teamName), 'plan.json'), 'utf8')).approvedSnapshot.members[0].runtime
    // The live member refuses the switch.
    const control = h.service.requestControl.bind(h.service)
    const spy = spyOn(h.service, 'requestControl').mockImplementation(async (...args: Parameters<typeof control>) => {
      if (args[0] === h.memberIds.reader && (args[1] as { subtype?: string }).subtype === 'set_model') throw new Error('Control request timed out')
      return control(...args)
    })
    try {
      await expect(changeTeamMemberRuntime(h.teamName, `reader@${h.teamName}`, { providerId: h.providerId, modelId: 'opus' })).rejects.toThrow('Could not switch reader')
    } finally {
      spy.mockRestore()
    }
    expect((await h.teamMember('reader'))?.model).toBe('cheap')
    expect((await planRuntime()).modelId).toBe('cheap')

    // A restart on another provider that fails (the fixture member dies when a new process is told its model).
    const other = await new ProviderService().addProvider({ ...fixtureProvider, name: 'other', baseUrl: h.upstreamUrl, apiKey: 'fake', models: { main: 'other-model', sonnet: 'other-model', opus: 'other-model', haiku: 'other-model' } })
    process.env.FIXTURE_EXIT_ON_SET_MODEL = 'reader'
    await expect(changeTeamMemberRuntime(h.teamName, `reader@${h.teamName}`, { providerId: other.id, modelId: 'other-model' })).rejects.toThrow('could not start on other')
    expect(await h.teamMember('reader')).toMatchObject({ model: 'cheap', providerId: h.providerId })
    expect(await planRuntime()).toMatchObject({ providerId: h.providerId, modelId: 'cheap' })
  } finally {
    delete process.env.FIXTURE_EXIT_ON_SET_MODEL
    await h.cleanup()
  }
}, 30_000)
