import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ServerWebSocket } from 'bun'
import { createQualityGateSandbox, type QualityGateSandbox } from '../../../scripts/quality-gate/sandbox.js'
import { createOfflineTestEnvironment } from '../../../scripts/pr/test-environment.js'
import type { TeamPlanRecord } from '../../shared/teamPlan.js'
import type { ServerMessage } from '../ws/events.js'
import type { WebSocketData } from '../ws/handler.js'

let sandbox: QualityGateSandbox
let originalEnv: NodeJS.ProcessEnv
let cleanupHarness: (() => Promise<void>) | undefined

beforeEach(() => {
  originalEnv = { ...process.env }
  sandbox = createQualityGateSandbox({
    label: 'team-power',
    source: createOfflineTestEnvironment({}, process.env),
    envOverrides: {
      NODE_ENV: 'test',
      CLAUDE_CLI_PATH: join(import.meta.dir, 'fixtures', 'team-power-cli.ts'),
    },
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, sandbox.env)
})

afterEach(async () => {
  try {
    await cleanupHarness?.()
    const runtime = await import('../services/teamPlanRuntime.js')
    runtime.setTeamRuntimeTimingForTests(null)
    const { __resetWebSocketHandlerStateForTests } = await import('../ws/handler.js')
    __resetWebSocketHandlerStateForTests()
    expect(sandbox.detectUserStateMutations()).toEqual([])
  } finally {
    mock.restore()
    cleanupHarness = undefined
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, originalEnv)
    sandbox.cleanup()
  }
})

async function waitFor(condition: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 8_000
  while (!(await condition()) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  if (!(await condition())) throw new Error(`Timed out waiting for ${label}`)
}

async function getLiveStatus(includeTeamWorkers?: boolean) {
  const { handleSessionsApi } = await import('../api/sessions.js')
  const url = new URL('http://127.0.0.1/api/sessions/live-status')
  if (includeTeamWorkers !== undefined) url.searchParams.set('includeTeamWorkers', includeTeamWorkers ? '1' : '0')
  const response = await handleSessionsApi(new Request(url), url, ['api', 'sessions', 'live-status'])
  expect(response.status).toBe(200)
  return (await response.json() as { sessions: Array<{ id: string; activityState: string }> }).sessions
}

async function getPowerSnapshot() {
  const { handleSessionsApi } = await import('../api/sessions.js')
  const url = new URL('http://127.0.0.1/api/sessions/power-activity')
  const response = await handleSessionsApi(new Request(url), url, ['api', 'sessions', 'power-activity'])
  expect(response.status).toBe(200)
  return response.json() as Promise<{ busy: boolean; completionSequence: number; scheduledCompletionSequence: number; revision: number }>
}

/** Exercise the real team launch and SDK handler, without synthetic activity marks. */
async function startHarness(teamName = `Power.${crypto.randomUUID()}`) {
  const { resetTerminalShellEnvironmentCacheForTests } = await import('../../utils/terminalShellEnvironment.js')
  resetTerminalShellEnvironmentCacheForTests()
  const { conversationService } = await import('../services/conversationService.js')
  const { ProviderService } = await import('../services/providerService.js')
  const { sessionService } = await import('../services/sessionService.js')
  const { teamService } = await import('../services/teamService.js')
  const runtime = await import('../services/teamPlanRuntime.js')
  const { handleWebSocket, getSessionChatActivityState, listMobileSessionActivity } = await import('../ws/handler.js')
  const { writeTeamFileAsync, readTeamFile, getTeamDir, sanitizeName } = await import('../../utils/swarm/teamHelpers.js')
  const { beginTaskListLifecycle, withTaskListLifecycleLock, getCanonicalTeamTaskListId } = await import('../../utils/tasks.js')

  const requests: Array<{ prompt: string; reply: (text: string) => void }> = []
  const leadPrompts: string[] = []
  const leadReplies: (Response | Promise<Response>)[] = []
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.json() as { agent: string; prompt: unknown }
      if (body.agent === 'lead') {
        leadPrompts.push(JSON.stringify(body.prompt))
        return leadReplies.shift() ?? new Response('Lead finished coordinating')
      }
      const text = await new Promise<string>(reply => {
        requests.push({ prompt: JSON.stringify(body.prompt), reply })
      })
      return new Response(text)
    },
  })
  const states = new Map<string, string>()
  const bridge = Bun.serve<WebSocketData>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url)
      const sessionId = url.pathname.split('/').pop()!
      const sdkToken = url.searchParams.get('token')
      if (!conversationService.authorizeSdkConnection(sessionId, sdkToken)) {
        return new Response('denied', { status: 401 })
      }
      return server.upgrade(request, { data: {
        sessionId, sdkToken, channel: 'sdk', connectedAt: Date.now(),
        serverHost: '127.0.0.1', serverPort: server.port!,
      } }) ? undefined : new Response('bad upgrade', { status: 400 })
    },
    websocket: {
      open: handleWebSocket.open,
      message(ws, payload) {
        for (const line of String(payload).trim().split('\n')) {
          const message = JSON.parse(line)
          if (message.type === 'system' && message.subtype === 'session_state_changed') {
            states.set(ws.data.sessionId, message.state)
          }
        }
        handleWebSocket.message(ws, String(payload))
      },
      close: handleWebSocket.close,
    },
  })
  const oldPort = ProviderService.getServerPort()
  ProviderService.setServerPort(bridge.port!)
  const planId = crypto.randomUUID()
  cleanupHarness = async () => {
    for (const request of requests) request.reply('fixture cleanup')
    try {
      await runtime.stopTeamPlanRuntime(planId)
        .finally(() => conversationService.stopAllSessionsAndWait(1_000))
      expect(conversationService.getProcessIds()).toEqual([])
    } finally {
      ProviderService.setServerPort(oldPort)
      resetTerminalShellEnvironmentCacheForTests()
      await Promise.all([bridge.stop(true), upstream.stop(true)])
    }
  }

  const provider = await new ProviderService().addProvider({
    presetId: 'custom', name: 'fixture', baseUrl: upstream.url.toString(), apiKey: 'fixture-only',
    models: { main: 'cheap', sonnet: 'cheap', opus: 'capable', haiku: 'cheap' },
  })
  const parentId = `power-lead-${crypto.randomUUID()}`
  const createdAt = Date.now()
  await writeTeamFileAsync(teamName, {
    name: teamName, createdAt, leadAgentId: `team-lead@${teamName}`, leadSessionId: parentId, members: [],
  })
  const taskListId = getCanonicalTeamTaskListId(teamName)
  await withTaskListLifecycleLock(taskListId, () => beginTaskListLifecycle(taskListId, { teamName, createdAt, leadSessionId: parentId }))
  await conversationService.startSession(parentId, sandbox.home, `ws://127.0.0.1:${bridge.port}/sdk/${parentId}?token=lead-fixture`, {
    providerId: provider.id, model: 'cheap',
  })
  const parentPid = conversationService.getProcessIds()[0]!
  // Foreground turns must not issue an unrelated title-generation request.
  spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Fixture team')
  const leadFrames: ServerMessage[] = []
  const client = {
    data: {
      sessionId: parentId, channel: 'client', clientKind: 'full', sdkToken: null,
      connectedAt: Date.now(), serverHost: '127.0.0.1', serverPort: bridge.port!,
    },
    send(payload: string) {
      const frame: ServerMessage = JSON.parse(payload)
      if (frame.type === 'api_retry' || frame.type === 'error' || frame.type === 'message_complete') {
        leadFrames.push(frame)
      }
    },
    close() {},
  } as unknown as ServerWebSocket<WebSocketData>
  handleWebSocket.open(client)

  const member = {
    id: 'reader', name: 'reader', agentType: 'research', prompt: 'Inspect the fixture',
    runtime: { providerId: provider.id, modelId: 'cheap' },
    agentSnapshot: { systemPrompt: 'Read only', tools: ['Read'] },
  }
  const tasks = [{ id: 'inspect', subject: 'Inspect', ownerId: member.id, dependencies: [] }]
  const plan: TeamPlanRecord = {
    schemaVersion: 1, planId, sessionId: parentId, teamName,
    incarnationId: createHash('sha256').update(JSON.stringify([teamName, parentId, createdAt])).digest('hex'),
    revision: 2, state: 'launching', workDir: sandbox.home, members: [member], tasks,
    leaderRuntime: member.runtime, createdAt, updatedAt: createdAt,
    approvedSnapshot: {
      revision: 1, members: [member], tasks, leaderRuntime: member.runtime,
      approvedAt: createdAt, requestId: 'fixture-approval',
    },
  }
  await writeFile(join(getTeamDir(teamName), 'plan.json'), JSON.stringify(plan))
  const { memberIds } = await runtime.launchTeamPlanRuntime(plan)
  await writeFile(join(getTeamDir(teamName), 'plan.json'), JSON.stringify({
    ...plan, state: 'running', revision: 3, launch: { status: 'running', memberIds },
  }))
  const workerId = memberIds.reader!
  await waitFor(() => requests.length === 1 && states.get(workerId) === 'running' && states.get(parentId) === 'idle', 'running worker after lead idle')
  return {
    conversationService, runtime, parentId, parentPid, planId, workerId, requests, states, teamName,
    leadPrompts, leadFrames,
    sendLeadTurn(content: string, ...replies: (Response | Promise<Response>)[]) {
      leadFrames.length = 0
      leadReplies.push(...replies)
      handleWebSocket.message(client, JSON.stringify({ type: 'user_message', content }))
    },
    async waitForLeadResult() {
      await waitFor(() => leadFrames.some(frame => frame.type === 'message_complete')
        && states.get(parentId) === 'idle', 'lead result and subsequent SDK idle')
    },
    async stop() {
      handleWebSocket.message(client, JSON.stringify({ type: 'stop_generation' }))
      await conversationService.waitForTeamWorkersStopped(parentId)
    },
    member: () => readTeamFile(teamName)?.members.find(entry => entry.sessionId === workerId),
    async workerDetail() {
      const team = await teamService.getTeam(sanitizeName(teamName))
      return team.members.find(entry => entry.sessionId === workerId)
    },
    async expectWorkingTeam(leadState: 'idle' | 'failed' | 'running' = 'idle') {
      expect((await getPowerSnapshot()).busy).toBe(true)
      expect(runtime.hasActiveTeamWorkForParent(parentId)).toBe(true)
      expect(getSessionChatActivityState(parentId)).toBe(leadState)
      const runningLead = [{ id: parentId, activityState: 'running' }]
      const visible = leadState === 'running' ? runningLead : []
      expect(await getLiveStatus()).toEqual(visible)
      expect(await getLiveStatus(false)).toEqual(visible)
      expect(await getLiveStatus(true)).toEqual(runningLead)
      const mobile = listMobileSessionActivity()
      expect(mobile).toContainEqual(expect.objectContaining({ id: parentId, activityState: leadState }))
      expect(mobile.some(row => row.id === workerId)).toBe(false)
    },
  }
}

test('prevent sleep follows real team work through an idle lead, retry backoff, continuation and completion', async () => {
  const { setTeamRuntimeTimingForTests } = await import('../services/teamPlanRuntime.js')
  setTeamRuntimeTimingForTests({ autoContinueDelaysMs: [500] })
  const h = await startHarness()
  const initial = await getPowerSnapshot()
  await h.expectWorkingTeam()

  h.requests[0]!.reply('FIXTURE_ERROR:API Error: 502 Bad Gateway')
  await waitFor(() => h.member()?.autoRetry?.attempt === 1 && h.member()?.isActive === false && h.states.get(h.workerId) === 'idle', 'automatic continuation backoff')
  await h.expectWorkingTeam()

  await waitFor(() => h.requests.length === 2 && h.member()?.isActive === true && h.states.get(h.workerId) === 'running', 'automatic continuation turn')
  expect(h.requests[1]!.prompt).toContain('[Team runtime notice]')
  await h.expectWorkingTeam()

  h.requests[1]!.reply('Review finished')
  await waitFor(() => !h.runtime.hasActiveTeamWorkForParent(h.parentId) && h.states.get(h.workerId) === 'idle' && h.states.get(h.parentId) === 'idle', 'all team work to finish')
  expect(h.conversationService.hasSession(h.workerId)).toBe(true)
  expect(await getLiveStatus(true)).toEqual([])
  expect(await getLiveStatus()).toEqual([])
  const completed = await getPowerSnapshot()
  expect(completed.busy).toBe(false)
  expect(completed.completionSequence).toBeGreaterThan(initial.completionSequence)
  expect(completed.scheduledCompletionSequence).toBe(initial.scheduledCompletionSequence)
}, 20_000)

test('power remains busy after retry timer fires while its async roster handoff is blocked', async () => {
  const runtime = await import('../services/teamPlanRuntime.js')
  runtime.setTeamRuntimeTimingForTests({ autoContinueDelaysMs: [150] })
  const h = await startHarness()
  h.requests[0]!.reply('FIXTURE_ERROR:API Error: 502 Bad Gateway')
  await waitFor(() => h.member()?.autoRetry !== undefined && h.member()?.isActive === false, 'retry backoff')
  const helpers = await import('../../utils/swarm/teamHelpers.js')
  const original = helpers.mutateTeamFileAsync
  let held = false
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const mutation = spyOn(helpers, 'mutateTeamFileAsync').mockImplementation(async (...args) => {
    if (!held) { held = true; await gate }
    return original(...args)
  })
  try {
    await waitFor(() => held, 'retry roster write')
    expect(h.member()?.isActive).toBe(false)
    expect(h.runtime.hasActiveTeamWorkForParent(h.parentId)).toBe(true)
    expect((await getPowerSnapshot()).busy).toBe(true)
  } finally {
    release()
    mutation.mockRestore()
  }
  await waitFor(() => h.requests.length === 2, 'continued worker')
  h.requests[1]!.reply('Retry finished')
  await waitFor(async () => !(await getPowerSnapshot()).busy, 'completed team')
}, 20_000)

test('power owns a paused member message from admission through queued resume and completed delivery', async () => {
  const h = await startHarness(`power-${crypto.randomUUID()}`)
  h.conversationService.sendInterrupt(h.parentId)
  await h.conversationService.waitForTeamWorkersStopped(h.parentId)
  await waitFor(async () => !(await getPowerSnapshot()).busy, 'paused team to drain')
  const initial = await getPowerSnapshot()
  const { teamService } = await import('../services/teamService.js')
  const mailbox = await import('../../utils/teammateMailbox.js')
  const { TEAM_LEAD_NAME } = await import('../../utils/swarm/constants.js')
  const originalRead = mailbox.readUnreadMessages
  const originalWrite = mailbox.writeToMailbox
  const originalAcknowledge = mailbox.markMessagesAsReadByPredicate
  let releaseSupervisor!: () => void
  let releaseWrite!: () => void
  let releaseAcknowledgement!: () => void
  let releaseResultNotification!: () => void
  const supervisorGate = new Promise<void>(resolve => { releaseSupervisor = resolve })
  const writeGate = new Promise<void>(resolve => { releaseWrite = resolve })
  const acknowledgementGate = new Promise<void>(resolve => { releaseAcknowledgement = resolve })
  const resultNotificationGate = new Promise<void>(resolve => { releaseResultNotification = resolve })
  let supervisorHeld = false
  let writeHeld = false
  let acknowledgementHeld = false
  let resultNotificationHeld = false
  // Hold one supervisor read. Activity snapshots still read the actual inbox.
  const read = spyOn(mailbox, 'readUnreadMessages').mockImplementation(async (...args) => {
    if (args[0] === 'reader' && args[1] === h.teamName && !supervisorHeld) {
      supervisorHeld = true
      await supervisorGate
    }
    return originalRead(...args)
  })
  const write = spyOn(mailbox, 'writeToMailbox').mockImplementation(async (...args) => {
    if (args[0] === 'reader' && args[1].from === 'user' && args[2] === h.teamName) {
      writeHeld = true
      await writeGate
    }
    // Roster and SDK idle precede this awaited lead notification. Hold the real
    // write so those earlier signals cannot accidentally observe completion.
    if (args[0] === TEAM_LEAD_NAME && args[1].from === 'reader' && args[2] === h.teamName
      && mailbox.isIdleNotification(args[1].text)?.result === 'Resumed task complete') {
      resultNotificationHeld = true
      await resultNotificationGate
    }
    return originalWrite(...args)
  })
  const acknowledge = spyOn(mailbox, 'markMessagesAsReadByPredicate').mockImplementation(async (...args) => {
    const result = await originalAcknowledge(...args)
    if (args[0] === 'reader' && args[2] === h.teamName) {
      acknowledgementHeld = true
      await acknowledgementGate
    }
    return result
  })
  let sending: Promise<void> | undefined
  try {
    await waitFor(() => supervisorHeld, 'paused supervisor read')
    sending = teamService.sendMemberMessage(h.teamName, h.member()!.agentId, 'Resume with the next task')
    void sending.catch(() => {})
    await waitFor(() => writeHeld, 'member message disk admission')
    const admitted = await getPowerSnapshot()
    expect(admitted.busy).toBe(true)
    expect(admitted.revision).toBeGreaterThan(initial.revision)
    expect(admitted.completionSequence).toBe(initial.completionSequence)
    expect(await originalRead('reader', h.teamName)).toEqual([])

    releaseWrite()
    await sending
    const queued = await getPowerSnapshot()
    expect(queued.busy).toBe(true)
    expect(queued.revision).toBeGreaterThan(admitted.revision)
    expect(queued.completionSequence).toBe(initial.completionSequence)
    expect(h.conversationService.hasSession(h.workerId)).toBe(false)
    expect((await originalRead('reader', h.teamName)).some(message => message.from === 'user')).toBe(true)

    releaseSupervisor()
    await waitFor(() => acknowledgementHeld && h.requests.length === 2, 'resumed worker to consume queued message')
    expect(await originalRead('reader', h.teamName)).toEqual([])
    expect((await getPowerSnapshot()).busy).toBe(true)
    h.requests[1]!.reply('Resumed task complete')
    await waitFor(() => resultNotificationHeld && h.member()?.isActive === false
      && h.states.get(h.workerId) === 'idle', 'resumed result notification')
    const notifying = await getPowerSnapshot()
    expect(notifying.busy).toBe(true)
    expect(notifying.completionSequence).toBe(initial.completionSequence)
    releaseResultNotification()
    await waitFor(async () => (await getPowerSnapshot()).completionSequence > initial.completionSequence, 'resumed completion publication')
    const delivering = await getPowerSnapshot()
    expect(delivering.busy).toBe(true)
    expect(delivering.completionSequence).toBeGreaterThan(initial.completionSequence)
    releaseAcknowledgement()
    await waitFor(async () => !(await getPowerSnapshot()).busy, 'completed mailbox handoff')
    expect((await getPowerSnapshot()).completionSequence).toBe(delivering.completionSequence)
  } finally {
    releaseWrite()
    releaseSupervisor()
    releaseAcknowledgement()
    releaseResultNotification()
    await sending?.catch(() => {})
    read.mockRestore()
    write.mockRestore()
    acknowledge.mockRestore()
  }
}, 20_000)

test('Stop covers member instructions admitted before an asynchronous mailbox write', async () => {
  const h = await startHarness(`power-${crypto.randomUUID()}`)
  const { teamService } = await import('../services/teamService.js')
  const { readUnreadMessages } = await import('../../utils/teammateMailbox.js')
  const memberId = h.member()!.agentId
  const sending = teamService.sendMemberMessage(h.teamName, memberId, 'Queued before Stop')
  expect(teamService.hasPendingMemberMessages()).toBe(true)
  h.conversationService.sendInterrupt(h.parentId)
  await sending
  await h.conversationService.waitForTeamWorkersStopped(h.parentId)
  // Give the real supervisor several polls to consume the late write.
  await new Promise(resolve => setTimeout(resolve, 350))
  expect(h.requests).toHaveLength(1)
  expect((await readUnreadMessages('reader', h.teamName)).map(m => m.text)).toEqual(['Queued before Stop'])
  expect((await getPowerSnapshot()).busy).toBe(false)
  await teamService.sendMemberMessage(h.teamName, memberId, 'New instruction')
  await waitFor(() => h.requests.length === 2, 'explicit resume')
  expect(h.requests[1]!.prompt).toContain('New instruction')
  h.requests[1]!.reply('Done')
}, 20_000)

test('paused teams ignore old user instructions and non-resuming teammate or lead mail', async () => {
  const h = await startHarness()
  h.conversationService.sendInterrupt(h.parentId)
  await h.conversationService.waitForTeamWorkersStopped(h.parentId)
  await waitFor(async () => !(await getPowerSnapshot()).busy, 'paused team to drain')
  const initial = await getPowerSnapshot()
  const { writeToMailbox } = await import('../../utils/teammateMailbox.js')
  const { TEAM_LEAD_NAME } = await import('../../utils/swarm/constants.js')
  for (const message of [
    { from: 'user', text: 'Old user instruction', timestamp: new Date(Date.now() - 60_000).toISOString() },
    { from: TEAM_LEAD_NAME, text: 'Old lead instruction', timestamp: new Date(Date.now() - 60_000).toISOString() },
    { from: TEAM_LEAD_NAME, text: 'Lead has not received a new user instruction', timestamp: new Date().toISOString() },
    { from: 'another-worker', text: 'New teammate result', timestamp: new Date().toISOString() },
  ]) {
    expect(await writeToMailbox('reader', message, h.teamName)).toBe(true)
    expect((await getPowerSnapshot()).busy).toBe(false)
  }
  await new Promise(resolve => setTimeout(resolve, 350))
  expect(h.conversationService.hasSession(h.workerId)).toBe(false)
  expect(h.requests).toHaveLength(1)
  const final = await getPowerSnapshot()
  expect(final.busy).toBe(false)
  expect(final.completionSequence).toBe(initial.completionSequence)
}, 20_000)

test('real worker permissions retain waiting priority in both power and default projections', async () => {
  const h = await startHarness()
  h.requests[0]!.reply('FIXTURE_PERMISSION')
  await waitFor(() => h.conversationService.getPendingPermissionRequests(h.parentId).length === 1, 'worker permission to reach the lead')
  expect(h.runtime.hasActiveTeamWorkForParent(h.parentId)).toBe(true)
  expect(await getLiveStatus()).toEqual([{ id: h.parentId, activityState: 'waiting' }])
  expect(await getLiveStatus(false)).toEqual([{ id: h.parentId, activityState: 'waiting' }])
  expect(await getLiveStatus(true)).toEqual([
    { id: h.parentId, activityState: 'waiting' },
    { id: h.workerId, activityState: 'waiting' },
  ])

  expect(h.conversationService.respondToPermission(h.parentId, 'fixture-permission', true)).toBe(true)
  await waitFor(() => !h.runtime.hasActiveTeamWorkForParent(h.parentId) && h.states.get(h.workerId) === 'idle', 'permission turn to finish')
  expect(await getLiveStatus()).toEqual([])
  expect(await getLiveStatus(true)).toEqual([])
}, 20_000)

test('power keeps ownership while a removed team launch is still stopping its worker process', async () => {
  const h = await startHarness()
  const initial = await getPowerSnapshot()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const original = h.conversationService.stopSessionAndWait.bind(h.conversationService)
  const stopWorker = spyOn(h.conversationService, 'stopSessionAndWait').mockImplementation(async (...args) => {
    await gate
    return original(...args)
  })
  const stopping = h.runtime.stopTeamPlanRuntime(h.planId)
  try {
    expect(h.runtime.hasActiveTeamWorkForParent(h.parentId)).toBe(false)
    expect(h.conversationService.hasSession(h.workerId)).toBe(true)
    expect((await getPowerSnapshot()).busy).toBe(true)
  } finally {
    release()
    await stopping
    stopWorker.mockRestore()
  }
  const stopped = await getPowerSnapshot()
  expect(stopped.busy).toBe(false)
  expect(stopped.completionSequence).toBe(initial.completionSequence)
}, 20_000)

test('a successful lead retry completes once while the original member keeps working', async () => {
  const h = await startHarness()
  const initial = await getPowerSnapshot()
  const launchPrompts = h.leadPrompts.length
  h.sendLeadTurn('Check progress', new Response('FIXTURE_RETRY', { status: 429 }), new Response('Still working'))
  await h.waitForLeadResult()
  expect(h.leadFrames.map(frame => frame.type)).toEqual(['api_retry', 'message_complete'])
  expect(h.leadPrompts.slice(launchPrompts)).toEqual([
    expect.stringContaining('Check progress'), expect.stringContaining('Check progress'),
  ])
  await h.expectWorkingTeam()
  expect(h.requests).toHaveLength(1)
  expect(await h.workerDetail()).toMatchObject({ status: 'running', activity: 'active' })
  expect((await getPowerSnapshot()).completionSequence).toBe(initial.completionSequence + 1)
}, 20_000)

test.each([
  ['429', 'API Error: Request rejected (429) · Too many requests', 429],
  ['timeout', 'Request timed out', null],
  ['network', 'API Error: Connection error: ECONNRESET', null],
] as const)('lead API failure (%s) keeps the original worker active through retry and recovery', async (_kind, message, status) => {
  const h = await startHarness()
  const { readMailbox, isIdleNotification } = await import('../../utils/teammateMailbox.js')
  const { TEAM_LEAD_NAME } = await import('../../utils/swarm/constants.js')
  const processes = h.conversationService.getProcessIds()
  expect(processes).toHaveLength(2)
  expect(processes).toContain(h.parentPid)
  const member = { agentId: h.member()!.agentId, sessionId: h.workerId }
  const launchPrompts = h.leadPrompts.length
  const initial = await getPowerSnapshot()

  // Hold the retry at the local upstream until both activity projections have been read.
  const retry = Promise.withResolvers<Response>()
  const responseInit = { status: status ?? 200 }
  h.sendLeadTurn('Check review progress', new Response('FIXTURE_RETRY', responseInit), retry.promise)
  try {
    await waitFor(() => h.leadFrames.length > 0, 'lead retry frame')
    expect(h.leadFrames).toMatchObject([{
      type: 'api_retry', attempt: 1, maxRetries: 1,
      errorStatus: status, errorType: status === 429 ? 'rate_limit' : 'connection_error',
    }])
    await h.expectWorkingTeam('running')
    expect(h.member()).toMatchObject({ ...member, isActive: true })
  } finally {
    retry.resolve(new Response(`FIXTURE_ERROR:${message}`, responseInit))
  }
  await h.waitForLeadResult()
  expect(h.leadFrames.map(frame => frame.type)).toEqual(['api_retry', 'error', 'message_complete'])
  expect(h.leadFrames[1]).toMatchObject({ code: status === 429 ? 'rate_limit' : 'unknown', message })
  await h.expectWorkingTeam('failed')
  expect((await getPowerSnapshot()).completionSequence).toBe(initial.completionSequence)
  expect(h.conversationService.getProcessIds()).toEqual(processes)
  expect(h.conversationService.hasSession(h.workerId)).toBe(true)
  expect(h.states.get(h.workerId)).toBe('running')
  expect(h.member()).toMatchObject({ ...member, isActive: true })
  expect(await h.workerDetail()).toMatchObject({ ...member, status: 'running', activity: 'active' })
  expect(h.member()?.autoRetry).toBeUndefined()

  h.sendLeadTurn('Continue coordinating')
  await h.waitForLeadResult()
  expect(h.leadFrames.map(frame => frame.type)).toEqual(['message_complete'])
  await h.expectWorkingTeam()
  expect(h.conversationService.getProcessIds()).toEqual(processes)
  expect(h.member()).toMatchObject({ ...member, isActive: true })
  const recovered = await getPowerSnapshot()
  expect(recovered.completionSequence).toBe(initial.completionSequence + 1)

  h.requests[0]!.reply('Original review complete')
  await waitFor(() => h.states.get(h.workerId) === 'idle' && !h.runtime.hasActiveTeamWorkForParent(h.parentId),
    'original worker to finish and publish its result')
  expect(h.leadPrompts.slice(launchPrompts)).toEqual([
    expect.stringContaining('Check review progress'),
    expect.stringContaining('Check review progress'),
    expect.stringContaining('Continue coordinating'),
  ])
  expect(h.requests).toHaveLength(1)
  expect(h.conversationService.getProcessIds()).toEqual(processes)
  expect(h.member()).toMatchObject({ ...member, isActive: false })
  expect(await h.workerDetail()).toMatchObject({ ...member, status: 'idle', activity: 'idle' })
  const reports = (await readMailbox(TEAM_LEAD_NAME, h.teamName))
    .filter(item => item.from === 'reader')
    .map(item => isIdleNotification(item.text))
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({ idleReason: 'available', result: 'Original review complete' })
  expect(await getLiveStatus()).toEqual([])
  expect(await getLiveStatus(true)).toEqual([])
  expect(await getPowerSnapshot()).toMatchObject({ busy: false, completionSequence: recovered.completionSequence + 1 })
}, 20_000)

test.each(['completes', 'is stopped'] as const)('power retains real team work after the lead exits until its worker %s', async ending => {
  const h = await startHarness()
  await h.expectWorkingTeam()
  // A natural process loss preserves independent workers. stopSession would
  // exercise the explicit close path, which intentionally stops the whole team.
  process.kill(h.parentPid, 'SIGKILL')
  await waitFor(() => !h.conversationService.hasSession(h.parentId), 'natural lead exit')
  expect(h.conversationService.hasSession(h.workerId)).toBe(true)
  expect(h.states.get(h.workerId)).toBe('running')
  expect(h.runtime.hasActiveTeamWorkForParent(h.parentId)).toBe(true)
  expect(await getLiveStatus()).toEqual([])
  expect(await getLiveStatus(true)).toEqual([{ id: h.parentId, activityState: 'running' }])

  if (ending === 'completes') {
    h.requests[0]!.reply('Review finished without the lead')
    await waitFor(() => h.member()?.isActive === false && h.states.get(h.workerId) === 'idle'
      && !h.runtime.hasActiveTeamWorkForParent(h.parentId), 'independent worker completion and result bookkeeping')
    expect(h.conversationService.hasSession(h.workerId)).toBe(true)
  } else {
    await h.runtime.stopTeamPlanRuntime(h.planId)
    expect(h.conversationService.hasSession(h.workerId)).toBe(false)
  }
  expect(h.runtime.hasActiveTeamWorkForParent(h.parentId)).toBe(false)
  expect(await getLiveStatus(true)).toEqual([])
  expect(await getLiveStatus()).toEqual([])
}, 20_000)

test.each(['running', 'retry backoff', 'running after lead failure'] as const)('Stop clears prevent-sleep activity during real worker %s', async phase => {
  const { setTeamRuntimeTimingForTests } = await import('../services/teamPlanRuntime.js')
  setTeamRuntimeTimingForTests({ autoContinueDelaysMs: [500] })
  const h = await startHarness()
  if (phase === 'retry backoff') {
    h.requests[0]!.reply('FIXTURE_ERROR:API Error: 502 Bad Gateway')
    await waitFor(() => h.member()?.autoRetry !== undefined && h.member()?.isActive === false && h.states.get(h.workerId) === 'idle', 'retry backoff before Stop')
  } else if (phase === 'running after lead failure') {
    h.sendLeadTurn('Check review progress', new Response('FIXTURE_ERROR:Request timed out'))
    await h.waitForLeadResult()
  }
  await h.expectWorkingTeam(phase === 'running after lead failure' ? 'failed' : 'idle')
  const beforeStop = await getPowerSnapshot()

  await h.stop()
  expect(h.runtime.hasActiveTeamWorkForParent(h.parentId)).toBe(false)
  expect(h.conversationService.hasSession(h.workerId)).toBe(false)
  expect(h.conversationService.getProcessIds()).toEqual([h.parentPid])
  expect(h.member()).toMatchObject({ isActive: false, terminated: true })
  expect(await h.workerDetail()).toMatchObject({ status: 'idle', activity: 'stopped' })
  expect(await getPowerSnapshot()).toMatchObject({ busy: false, completionSequence: beforeStop.completionSequence })
  expect(await getLiveStatus(true)).toEqual([])
  expect(await getLiveStatus()).toEqual([])
  if (phase === 'retry backoff') {
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(h.requests).toHaveLength(1)
    expect(await getLiveStatus(true)).toEqual([])
    expect((await getPowerSnapshot()).busy).toBe(false)
  }
}, 20_000)
