import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { useChatStore } from '../../desktop/src/stores/chatStore'
import { useSessionCliRuntimeStore } from '../../desktop/src/stores/sessionCliRuntimeStore'
import { useTeamPlanStore } from '../../desktop/src/stores/teamPlanStore'
import { useTeamStore } from '../../desktop/src/stores/teamStore'
import { notificationPermissionResponse } from '../../mobile/src/core/chatActions'
import { SessionTransport, type SocketLike } from '../../mobile/src/core/sessionTransport'
import type { PermissionRequest } from '../../mobile/src/core/types'
import { decisionResponse, type DecisionResponse } from '../../mobile/src/ui/approvalData'
import { PLAN_REJECTION_MESSAGE } from '../../src/constants/messages'
import { conversationService } from '../../src/server/services/conversationService'
import { sessionService } from '../../src/server/services/sessionService'
import { __resetWebSocketHandlerStateForTests, handleWebSocket, type SessionConnection } from '../../src/server/ws/handler'
import { createResumableSocketHandler, parseResumeRequest } from '../../src/server/ws/resumableStreams'

type DecisionWrite = { source: 'phone' | 'desktop'; requestInstanceId?: string }

function loopback(decisions: DecisionWrite[]) {
  const server = createResumableSocketHandler(handleWebSocket)
  const frames: Array<() => void> = []
  return class Socket implements SocketLike {
    static desktop: Socket
    static phone: Socket
    readonly incoming: Array<{ type: string; approvalOutcome?: string }> = []
    syncStart = 0
    static readonly submissionIds: string[] = []
    static readonly responses: DecisionResponse[] = []
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    readyState = Socket.CONNECTING
    onopen: SocketLike['onopen'] = null
    onmessage: SocketLike['onmessage'] = null
    onclose: SocketLike['onclose'] = null
    onerror: SocketLike['onerror'] = null
    readonly peer: SessionConnection

    // A desktop sync triggered by a receipt is a later socket event. It cannot
    // re-enter the server between a plan transition and its promise cleanup.
    static async flush() {
      for (;;) {
        await new Promise<void>(resolve => setImmediate(resolve))
        if (!frames.length) return
        for (const deliver of frames.splice(0)) deliver()
      }
    }

    constructor(address: string) {
      const url = new URL(address)
      this.peer = {
        data: {
          sessionId: decodeURIComponent(url.pathname.split('/').at(-1)!),
          connectedAt: Date.now(), channel: 'client', clientKind: 'full', sdkToken: null,
          serverPort: 0, serverHost: '127.0.0.1', resume: parseResumeRequest(url.searchParams),
        },
        send: data => {
          if (typeof data === 'string') this.incoming.push(JSON.parse(data))
          frames.push(() => {
            if (this.readyState === Socket.OPEN) this.onmessage?.({ data })
          })
          return 1
        },
        close: () => this.close(),
      }
      if (this.peer.data.resume) Socket.phone = this
      else Socket.desktop = this
      queueMicrotask(() => {
        if (this.readyState !== Socket.CONNECTING) return
        this.readyState = Socket.OPEN
        server.open(this.peer)
        this.onopen?.()
      })
    }

    send(raw: string) {
      const frame = JSON.parse(raw)
      if (frame.type === 'sync_state') this.syncStart = this.incoming.length
      if (frame.type === 'permission_response') {
        Socket.submissionIds.push(frame.inputAttemptId)
        Socket.responses.push(frame)
        decisions.push({ source: this.peer.data.resume ? 'phone' : 'desktop', requestInstanceId: frame.requestInstanceId })
      }
      server.message(this.peer, raw)
    }

    close() {
      if (this.readyState === Socket.CLOSED) return
      this.readyState = Socket.CLOSED
      this.peer.data.terminal = true
      server.close(this.peer, 1000, 'fixture')
      this.onclose?.({ code: 1000 })
    }
  }
}

const modeUpdate = { type: 'setMode', mode: 'default', destination: 'session' }
const approvals = [
  { toolName: 'Read', input: { file_path: 'fixture.txt' } },
  { toolName: 'Read', input: { file_path: 'fixture.txt' }, requestInstanceId: 'read-instance', scenario: 'instance-bound Read' },
  {
    toolName: 'AskUserQuestion',
    input: { questions: [{ question: 'Which?', options: [{ label: 'blue' }, { label: 'red' }] }] },
  },
  {
    toolName: 'ExitPlanMode',
    input: { plan: 'Summarize the fixture.' },
    planUpdates: [modeUpdate],
  },
  {
    toolName: 'ExitPlanMode',
    input: {
      plan: '# Update the report\n1. Edit the fixture.\n2. Run the fixture tests.',
      planFilePath: '/fixture/report-plan.md',
      allowedPrompts: [{ tool: 'Bash', prompt: 'run the fixture tests' }],
    },
    execution: { providerId: null, modelId: 'claude-sonnet-5', effortLevel: 'high' },
    planUpdates: [
      modeUpdate,
      {
        type: 'addRules', destination: 'session', behavior: 'allow',
        rules: [{ toolName: 'Bash', ruleContent: 'prompt: run the fixture tests' }],
      },
    ],
  },
]

// Keep React and native view doubles out of the desktop store's process.
// Use the actual phone controls and Approval's send callback to build the frame.
function approvePlan(request: PermissionRequest, execution: (typeof approvals)[number]['execution']): DecisionResponse {
  const script = `
    import assert from 'node:assert/strict'
    import { resolve } from 'node:path'
    import { mock } from 'bun:test'
    const ui = resolve('../../mobile/src/ui')
    const states = []
    const layoutEffects = []
    const cleanups = []
    let cursor = 0
    mock.module(Bun.resolveSync('react', ui), () => ({
      useRef: initial => states[cursor++] ??= { current: initial },
      useLayoutEffect(effect, deps) {
        // The fixture keeps a single plan card mounted until it submits.
        assert.deepEqual(deps, [])
        const index = cursor++
        if (index in states) return
        states[index] = deps
        layoutEffects.push(effect)
      },
      useState(initial) {
        const index = cursor++
        if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
        return [states[index], next => {
          states[index] = typeof next === 'function' ? next(states[index]) : next
        }]
      },
    }))
    const controls = new Map()
    const jsx = (type, props) => {
      controls.set(type === 'Button' ? props.title : type, props)
      return { type, props }
    }
    mock.module(Bun.resolveSync('react/jsx-runtime', ui), () => ({ jsx, jsxs: jsx }))
    mock.module(Bun.resolveSync('react/jsx-dev-runtime', ui), () => ({ jsxDEV: jsx }))
    const views = (...names) => Object.fromEntries(names.map(name => [name, name]))
    mock.module('react-native', () => views('Pressable', 'ScrollView', 'View'))
    mock.module(Bun.resolveSync('./kit', ui), () => ({
      ...views('Button', 'Callout', 'Card', 'Icon', 'InlineError', 'Mono', 'PageSheet', 'Segmented', 'TextButton'),
      useColors: () => ({}),
    }))
    mock.module(Bun.resolveSync('./decision/parts', ui), () => ({
      ...views('DecisionHeader', 'DecisionSurface', 'NoteInput', 'SubmittedRow'), useBottomInset: () => 0,
    }))
    for (const name of ['Text', 'KeyboardViewport', 'EffortControl', 'decision/QuestionDecision', 'decision/ToolDecision', 'decision/PlanDocument']) {
      mock.module(Bun.resolveSync('./' + name, ui), () => views(name.split('/').at(-1)))
    }
    mock.module(Bun.resolveSync('./RuntimePicker', ui), () => views('RuntimeSheet'))
    const { Approval } = require('../../mobile/src/ui/Approval')
    const sent = []
    function render() {
      cursor = 0
      controls.clear()
      const page = Approval({
        request: ${JSON.stringify(request)}, ready: true, client: {},
        send: frame => { sent.push(frame); return true },
      })
      page.type(page.props)
      for (const effect of layoutEffects.splice(0)) cleanups.push(effect())
    }
    render()
    const mode = controls.get('Segmented')
    assert.equal(mode.value, 'acceptEdits')
    mode.onChange(mode.options.find(option => option.value === 'default').value)
    const execution = ${JSON.stringify(execution)}
    if (execution) {
      controls.get('Pressable').onPress()
      render()
      assert.equal(controls.get('RuntimeSheet').visible, true)
      controls.get('RuntimeSheet').onApply(execution)
    }
    render()
    const approve = controls.get('批准并执行')
    assert.equal(approve.disabled, false)
    approve.onPress()
    assert.equal(sent.length, 1)
    for (const cleanup of cleanups) cleanup?.()
    console.log(JSON.stringify(sent[0]))
  `
  return JSON.parse(execFileSync(process.execPath, ['--no-env-file', '--no-install', '-e', script], {
    cwd: import.meta.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  }))
}

type HandoffOptions = {
  outcome: 'delivered' | 'dropped' | 'before receipt' | 'after receipt'
  pending?: Map<string, unknown>
  permissionMode?: 'default' | 'plan'
  execution?: (typeof approvals)[number]['execution']
}

function createHandoff({ outcome, pending = new Map<string, unknown>(), permissionMode = 'default', execution }: HandoffOptions) {
  const sessionId = crypto.randomUUID()
  const received: unknown[] = []
  const attempts: unknown[] = []
  const sdkSocket = {
    send(raw: string) {
      const frame = JSON.parse(raw)
      attempts.push(frame)
      if (attempts.length === 1 && outcome === 'dropped') return 0
      if (outcome === 'before receipt') throw new Error('SDK write failed')
      received.push(frame.response)
      if (outcome === 'after receipt') throw new Error('SDK receipt lost')
      return 1
    },
  }
  const sessions: Map<string, unknown> = conversationService['sessions']
  const decisions: DecisionWrite[] = []
  const Socket = loopback(decisions)
  const originalSocket = globalThis.WebSocket
  const desktop = useChatStore.getState()
  const runtime = useSessionCliRuntimeStore.getState()
  const connect = () => desktop.connectToSession(sessionId, { minimalBootstrap: true, prewarm: false })
  const createPhone = (stream: string) => new SessionTransport({
    client: {
      host: { id: 'desk', name: 'Desktop', auth: 'lan', url: 'http://127.0.0.1:3456' },
      history: async () => ({ messages: [] }), verify: async () => ({ ok: true }),
    },
    sessionId, credential: 'fixture', platform: 'native', newStreamId: () => stream.repeat(22),
    socketFactory: ({ url }) => new Socket(url),
    onState() {}, onConnection() {}, onError(error) { throw error },
  })
  let phone = createPhone('R')
  const title = spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
  // Re-selecting the running model enters the plan transition without starting another process.
  const launch = execution ? spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
    filePath: '/fixture/session.jsonl', projectDir: '/fixture', workDir: '/fixture',
    transcriptMessageCount: 1, customTitle: null, permissionMode: 'plan',
    runtimeProviderId: execution.providerId, runtimeModelId: execution.modelId, effortLevel: execution.effortLevel,
  }) : undefined
  const team = spyOn(useTeamStore.getState(), 'fetchTeamForSession').mockResolvedValue()
  const plan = spyOn(useTeamPlanStore.getState(), 'refresh').mockResolvedValue()
  const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected HTTP request'))

  function startDesktop() {
    sessions.set(sessionId, {
      pendingPermissionRequests: pending, sdkSocket, sdkMessages: [], outputCallbacks: [],
      cliRuntime: { cliRuntimeId: 'bundled' }, permissionMode,
    })
    globalThis.WebSocket = Socket as unknown as typeof WebSocket
    connect()
  }

  async function start() {
    startDesktop()
    phone.start()
    await Socket.flush()
  }

  async function reopenClients() {
    phone.dispose()
    Socket.desktop.close()
    desktop.disconnectSession(sessionId)
    connect()
    phone = createPhone('T')
    phone.start()
    await Socket.flush()
    return phone
  }

  async function dispose() {
    try {
      // The phone retains unresolved submissions across page disposal.
      pending.clear()
      phone.send({ type: 'sync_state' })
      await Socket.flush()
    } finally {
      phone.dispose()
      desktop.disconnectSession(sessionId)
      globalThis.WebSocket = originalSocket
      useSessionCliRuntimeStore.setState(runtime, true)
      __resetWebSocketHandlerStateForTests()
      sessions.delete(sessionId)
      title.mockRestore()
      launch?.mockRestore()
      team.mockRestore()
      plan.mockRestore()
      network.mockRestore()
    }
  }

  return {
    sessionId, Socket, desktop,
    get phone() { return phone },
    decisions, attempts, received, launch, network, connect, startDesktop, start, reopenClients, dispose,
  }
}

for (const { toolName, input, execution, planUpdates, requestInstanceId, scenario } of approvals) {
  const approvingPlan = toolName === 'ExitPlanMode'
  // Without an override the server sends the approval directly, outside the runtime transition.
  const modeOnly = approvingPlan && !execution
  const name = modeOnly ? 'mode-only ExitPlanMode' : scenario ?? toolName
  const outcomes: HandoffOptions['outcome'][] = modeOnly ? ['after receipt'] : ['dropped', 'before receipt', 'after receipt']
  test.each(outcomes)(
    `desktop consumes live and cold ${name} approvals after a phone write (%s)`, async outcome => {
      const requestId = 'approval'
      const question = toolName === 'AskUserQuestion'
      const instance = requestInstanceId ? { requestInstanceId } : {}
      const pending = new Map([[requestId, { toolName, input, ...instance, autoAnswerCancelled: true }]])
      const {
        sessionId, desktop, phone, Socket, connect, decisions, attempts, received, launch, network, start, dispose,
      } = createHandoff({ outcome, pending, permissionMode: approvingPlan ? 'plan' : 'default', execution })
      const card = () => desktop.getSession(sessionId).pendingPermission
      const phoneWrite: DecisionWrite = { source: 'phone', requestInstanceId }
      const desktopWrite: DecisionWrite = { source: 'desktop', requestInstanceId }
      try {
        await start()
        expect(phone.connection).toBe('ready')
        expect(card()).toMatchObject({ requestId, toolName, input, ...instance, submitting: false })
        expect(phone.state.permissions).toMatchObject([{ requestId, toolName, input, ...instance }])
        const request = phone.state.permissions[0]!
        const decision = approvingPlan ? approvePlan(request, execution) : decisionResponse({
          requestId: request.requestId, toolName: request.toolName,
          input: request.input as Record<string, unknown>, allowed: true,
          answers: question ? { 'Which?': 'blue' } : undefined,
        })
        const answer = request.requestInstanceId
          ? notificationPermissionResponse(phone.state, 'allow', requestId, request.requestInstanceId)!
          : decision
        if (requestInstanceId) {
          expect(notificationPermissionResponse(phone.state, 'allow', requestId, 'previous-instance')).toBeNull()
          expect(answer).toEqual({ ...decision, ...instance })
        }
        if (approvingPlan) {
          expect(answer).toEqual({
            type: 'permission_response', requestId, allowed: true,
            permissionUpdates: planUpdates, ...(execution && { runtimeOverride: execution }),
          })
          expect(notificationPermissionResponse(phone.state, 'allow', requestId)).toBeNull()
          expect(notificationPermissionResponse(phone.state, 'deny', requestId)).toBeNull()
        }
        expect(phone.send(answer)).toBe(true)
        expect(phone.send(answer)).toBe(false)
        await Socket.flush()
        const retryable = outcome === 'dropped'
        expect(card()).toMatchObject({ requestId, ...instance, submitting: !retryable })
        expect(phone.state.error).toMatchObject({
          requestId, ...instance, permissionType: 'tool', approvalOutcome: retryable ? 'rejected' : 'uncertain',
        })
        if (!retryable) expect(desktop.respondToPermission(sessionId, requestId, false)).toBe(false)
        expect(decisions).toEqual([phoneWrite])
        expect(Socket.submissionIds[0]).toMatch(/^[\w-]{1,128}$/)
        if (approvingPlan) {
          if (execution) expect(launch).toHaveBeenCalledWith(sessionId)
          expect(attempts).toEqual([{
            type: 'control_response',
            response: {
              subtype: 'success', request_id: requestId,
              response: { behavior: 'allow', updatedInput: {}, updatedPermissions: planUpdates },
            },
          }])
        }

        Socket.desktop.close()
        expect(desktop.getSession(sessionId).connectionState).toBe('reconnecting')
        expect(desktop.respondToPermission(sessionId, requestId, false)).toBe(false)
        // The new renderer missed the error. Its only authority is the owner's replay.
        desktop.disconnectSession(sessionId)
        expect(useChatStore.getState().sessions[sessionId]).toBeUndefined()
        connect()
        expect(desktop.respondToPermission(sessionId, requestId, false)).toBe(false)
        await Socket.flush()
        expect(card()).toMatchObject({ requestId, toolName, input, ...instance })
        expect(Boolean(card()?.submitting)).toBe(!retryable)
        expect(notificationPermissionResponse(phone.state, 'allow', requestId, requestInstanceId))
          .toEqual(retryable && toolName === 'Read' ? answer : null)
        if (!retryable) {
          expect(phone.send(answer)).toBe(false)
          if (question) expect(phone.send({ type: 'ask_user_question_activity', requestId })).toBe(false)
        }
        expect(desktop.respondToPermission(sessionId, requestId, false)).toBe(retryable)
        expect(desktop.respondToPermission(sessionId, requestId, false)).toBe(false)
        await Socket.flush()
        expect(decisions).toEqual(retryable ? [phoneWrite, desktopWrite] : [phoneWrite])
        if (retryable) {
          expect(Socket.submissionIds[1]).toMatch(/^[\w-]{1,128}$/)
          expect(Socket.submissionIds[1]).not.toBe(Socket.submissionIds[0])
        }
        expect(attempts).toHaveLength(retryable ? 2 : 1)
        expect(network).not.toHaveBeenCalled()
        if (retryable) {
          const denial = { behavior: 'deny', ...(approvingPlan && { message: PLAN_REJECTION_MESSAGE }) }
          expect(received).toMatchObject([{ request_id: requestId, response: denial }])
          expect(card()).toBeNull()
          expect(phone.state.permissions).toEqual([])
        } else {
          expect(card()?.approvalError).toBe('permission.outcomeUnknown')
          expect(phone.state.permissions).toMatchObject([{ requestId, submitting: true }])
          const response = {
            behavior: 'allow',
            ...(question && { updatedInput: { answers: { 'Which?': 'blue' } } }),
            ...(approvingPlan && { updatedPermissions: planUpdates }),
          }
          expect(received).toMatchObject(outcome === 'before receipt' ? [] : [{ request_id: requestId, response }])
        }
      } finally {
        await dispose()
      }
    },
  )
}

test.each([
  ['Read', 'ready', 'fresh'],
  ['Read', 'before receipt', 'uncertain'],
  ['Read', 'after receipt', 'uncertain'],
  ['AskUserQuestion', 'prepare', 'rejected'],
  ['AskUserQuestion', 'before receipt', 'uncertain'],
  ['AskUserQuestion', 'after receipt', 'uncertain'],
] as const)('cold phone replays a desktop %s decision at %s', async (toolName, stage, expectedOutcome) => {
  const requestId = 'fixture-question'
  const question = toolName === 'AskUserQuestion'
  const input = question
    ? { questions: [{ question: 'Which?', options: [{ label: 'Blue' }], multiSelect: false }] }
    : { file_path: 'fixture.txt' }
  const answer = {
    type: 'permission_response', requestId, allowed: true,
    ...(question && { updatedInput: { answers: { 'Which?': 'Blue' } } }),
  } as const
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } }
  const attachments = [{ type: 'image', name: 'blue.png', data: 'data:image/png;base64,YQ==' }]
  const uncertain = stage === 'before receipt' || stage === 'after receipt'
  const handoff = createHandoff({
    outcome: uncertain ? stage : 'delivered',
    pending: new Map([[requestId, { toolName, input, autoAnswerCancelled: true }]]),
  })
  const { sessionId, desktop, phone, Socket, attempts, received, decisions } = handoff
  const prepare = spyOn(conversationService, 'materializePermissionAttachments').mockResolvedValue([image])
  if (stage === 'prepare') prepare.mockRejectedValueOnce(new Error('fixture image preparation'))
  try {
    handoff.startDesktop()
    await Socket.flush()
    if (stage !== 'ready') {
      Socket.desktop.send(JSON.stringify({
        ...answer,
        ...(question && { attachmentAttemptId: 'image-one', attachments }),
      }))
      await Socket.flush()
    }
    const receipt = Socket.desktop.incoming.find(frame => frame.approvalOutcome)
    expect(receipt?.approvalOutcome ?? 'fresh').toBe(expectedOutcome)
    if (stage === 'prepare') {
      expect(receipt).toMatchObject({ code: 'ATTACHMENT_PROCESSING_FAILED', attachmentAttemptId: 'image-one' })
    }
    expect(prepare).toHaveBeenCalledTimes(question ? 1 : 0)
    if (question) expect(prepare).toHaveBeenCalledWith(sessionId, attachments)
    expect(attempts).toHaveLength(uncertain ? 1 : 0)

    // The phone missed the first decision. Inspect the sync_state reply separately from open.
    phone.start()
    await Socket.flush()
    expect(phone.connection).toBe('ready')
    expect(Socket.phone.syncStart).toBeGreaterThan(0)
    const replay = Socket.phone.incoming.slice(Socket.phone.syncStart)
    const requests = replay.filter(frame => frame.type === 'permission_request')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ requestId, toolName })
    expect(replay.find(frame => frame.type === 'permission_requests_snapshot')).toMatchObject({ toolRequestIds: [requestId] })
    expect(phone.state.permissions).toMatchObject([{ requestId, toolName, input }])
    expect(Boolean(phone.state.permissions[0]?.submitting)).toBe(uncertain)
    expect(Boolean(notificationPermissionResponse(phone.state, 'allow', requestId))).toBe(!question && !uncertain)
    expect(phone.send(answer)).toBe(!uncertain)
    expect(phone.send(answer)).toBe(false)
    await Socket.flush()
    expect(decisions.filter(write => write.source === 'phone')).toHaveLength(uncertain ? 0 : 1)
    expect(attempts).toHaveLength(1)
    expect(received).toHaveLength(stage === 'before receipt' ? 0 : 1)
    expect(attempts).toMatchObject([{
      type: 'control_response',
      response: {
        request_id: requestId,
        response: {
          behavior: 'allow',
          ...(question && { updatedInput: { answers: { 'Which?': 'Blue' } } }),
          ...(question && uncertain && { contentBlocks: [image] }),
        },
      },
    }])
    if (stage === 'prepare') expect(attempts[0]).not.toHaveProperty('response.response.contentBlocks')
    expect(conversationService.getPendingPermissionRequests(sessionId)).toHaveLength(uncertain ? 1 : 0)
    if (uncertain) {
      expect(phone.state.permissions).toMatchObject([{ requestId, submitting: true }])
      expect(desktop.respondToPermission(sessionId, requestId, false)).toBe(false)
      conversationService.handleSdkPayload(sessionId, JSON.stringify({
        type: 'control_response', response: { request_id: requestId, response: { behavior: 'allow' } },
      }))
      await Socket.flush()
    }
    expect(phone.state.permissions).toEqual([])
    expect(phone.send({ type: 'sync_state' })).toBe(true)
    await Socket.flush()
    expect(conversationService.getPendingPermissionRequests(sessionId)).toEqual([])
    for (let i = 0; i < 2; i++) {
      const reopened = await handoff.reopenClients()
      expect(reopened.connection).toBe('ready')
      expect(reopened.state.permissions).toEqual([])
      expect(desktop.getSession(sessionId).pendingPermissions).toEqual({})
    }
    expect(decisions.map(write => write.source)).toEqual(
      uncertain ? ['desktop'] : question ? ['desktop', 'phone'] : ['phone'],
    )
    expect(attempts).toHaveLength(1)
    expect(received).toHaveLength(stage === 'before receipt' ? 0 : 1)
    expect(handoff.network).not.toHaveBeenCalled()
  } finally {
    prepare.mockRestore()
    await handoff.dispose()
  }
})

type FileApproval = {
  requestId: string
  toolUseId: string
  toolName: 'Edit' | 'Write'
  input: Record<string, string>
}

// The SDK owns the requests. Only the server can assign their instances.
function requestFileApproval(sessionId: string, { requestId, toolUseId, toolName, input }: FileApproval) {
  conversationService.handleSdkPayload(sessionId, JSON.stringify({
    type: 'control_request', request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: toolName, tool_use_id: toolUseId, input },
  }))
}

function expectFileCard(handoff: ReturnType<typeof createHandoff>, expected: FileApproval) {
  const request = handoff.phone.state.permissions.find(item => item.requestId === expected.requestId)
  expect(request).toMatchObject(expected)
  const requestInstanceId = request!.requestInstanceId
  expect(requestInstanceId).toBeString()
  const cards = handoff.desktop.getSession(handoff.sessionId).pendingPermissions
  expect(cards?.[expected.requestId]).toMatchObject({ ...expected, requestInstanceId, submitting: false })
  return requestInstanceId
}

test.each(['Edit', 'Write'] as const)('same-name %s requests keep the phone denial of A and one desktop approval of B', async toolName => {
  const handoff = createHandoff({ outcome: 'delivered' })
  const { sessionId, desktop, phone, Socket, decisions, received } = handoff
  const request = (id: string): FileApproval => {
    const file_path = `/fixture/${id}/说明.txt`
    return {
      requestId: id, toolUseId: 'tool-' + id, toolName,
      input: toolName === 'Edit'
        ? { file_path, old_string: 'before\n', new_string: 'after\n' }
        : { file_path, content: 'after\n' },
    }
  }
  const a = request('A')
  const b = request('B')
  try {
    await handoff.start()
    requestFileApproval(sessionId, b)
    requestFileApproval(sessionId, a)
    await Socket.flush()
    expect(phone.state.permissions.map(item => item.requestId)).toEqual(['B', 'A'])
    const instanceA = expectFileCard(handoff, a)
    const instanceB = expectFileCard(handoff, b)
    expect(instanceA).not.toBe(instanceB)
    const deny = notificationPermissionResponse(phone.state, 'deny', a.requestId, instanceA)
    expect(deny).toEqual({ type: 'permission_response', requestId: 'A', requestInstanceId: instanceA, allowed: false })
    expect(phone.send(deny!)).toBe(true)
    // Keep the desktop receipt queued until its opposite decision reaches the server.
    expect(received).toMatchObject([{ request_id: 'A', response: { behavior: 'deny' } }])
    expect(desktop.respondToPermission(sessionId, a.requestId, true)).toBe(true)
    await Socket.flush()
    expect(received).toHaveLength(1)
    expect(desktop.respondToPermission(sessionId, a.requestId, true)).toBe(false)
    expect(Object.keys(desktop.getSession(sessionId).pendingPermissions!)).toEqual(['B'])
    expect(phone.state.permissions.map(item => item.requestId)).toEqual(['B'])
    const remaining = expectFileCard(handoff, b)
    expect(remaining).toBe(instanceB)
    expect(desktop.respondToPermission(sessionId, b.requestId, true)).toBe(true)
    await Socket.flush()
    expect(decisions).toEqual([
      { source: 'phone', requestInstanceId: instanceA },
      { source: 'desktop', requestInstanceId: instanceA },
      { source: 'desktop', requestInstanceId: instanceB },
    ])
    expect(Socket.responses).toMatchObject([
      { requestId: 'A', allowed: false },
      { requestId: 'A', allowed: true },
      { requestId: 'B', allowed: true },
    ])
    expect(received).toEqual([
      { subtype: 'success', request_id: 'A', response: { behavior: 'deny', message: expect.any(String) } },
      { subtype: 'success', request_id: 'B', response: { behavior: 'allow', updatedInput: {} } },
    ])
    expect(desktop.getSession(sessionId).pendingPermissions).toEqual({})
    expect(phone.state.permissions).toEqual([])
    expect(handoff.network).not.toHaveBeenCalled()
  } finally {
    await handoff.dispose()
  }
})

const editPreview: FileApproval = {
  requestId: 'preview', toolUseId: 'first-edit', toolName: 'Edit',
  input: { file_path: '/fixture/B/说明.txt', old_string: 'before\n', new_string: 'after\n' },
}

test('a withdrawn Edit preview requires a fresh decision when the SDK reissues the changed target', async () => {
  const handoff = createHandoff({ outcome: 'delivered' })
  const { sessionId, desktop, phone, Socket, decisions, received } = handoff
  const revised = {
    ...editPreview, requestId: 'revised', toolUseId: 'second-edit',
    input: { ...editPreview.input, old_string: 'external\n' },
  }
  try {
    await handoff.start()
    requestFileApproval(sessionId, editPreview)
    await Socket.flush()
    const previous = expectFileCard(handoff, editPreview)
    const stale = notificationPermissionResponse(phone.state, 'allow', editPreview.requestId, previous)
    expect(stale).not.toBeNull()

    conversationService.handleSdkPayload(sessionId, JSON.stringify({
      type: 'control_cancel_request', request_id: editPreview.requestId,
    }))
    requestFileApproval(sessionId, revised)
    await Socket.flush()
    const current = expectFileCard(handoff, revised)
    expect(current).not.toBe(previous)
    expect(phone.state.permissions.map(item => item.requestId)).toEqual(['revised'])
    expect(Object.keys(desktop.getSession(sessionId).pendingPermissions!)).toEqual(['revised'])
    expect(phone.send(stale!)).toBe(false)
    expect(desktop.respondToPermission(sessionId, editPreview.requestId, true)).toBe(false)
    expect(notificationPermissionResponse(phone.state, 'allow', revised.requestId, current)).toMatchObject({
      requestId: revised.requestId, requestInstanceId: current, allowed: true,
    })
    expect(decisions).toEqual([])
    expect(received).toEqual([])

    expect(desktop.respondToPermission(sessionId, revised.requestId, true)).toBe(true)
    await Socket.flush()
    expect(decisions).toEqual([{ source: 'desktop', requestInstanceId: current }])
    expect(received).toEqual([{
      subtype: 'success', request_id: 'revised', response: { behavior: 'allow', updatedInput: {} },
    }])
    expect(phone.state.permissions).toEqual([])
    expect(desktop.getSession(sessionId).pendingPermissions).toEqual({})
    expect(handoff.network).not.toHaveBeenCalled()
  } finally {
    await handoff.dispose()
  }
})

test('a lost SDK receipt keeps an Edit locked across both clients reopening until the owner settles it', async () => {
  const handoff = createHandoff({ outcome: 'after receipt' })
  const { sessionId, desktop, phone, Socket, decisions, attempts, received } = handoff
  const { requestId } = editPreview
  try {
    await handoff.start()
    requestFileApproval(sessionId, editPreview)
    await Socket.flush()
    const requestInstanceId = expectFileCard(handoff, editPreview)
    const answer = notificationPermissionResponse(phone.state, 'allow', requestId, requestInstanceId)
    expect(answer).not.toBeNull()
    expect(desktop.respondToPermission(sessionId, requestId, true)).toBe(true)
    await Socket.flush()
    expect(desktop.getSession(sessionId).pendingPermission).toMatchObject({
      requestId, requestInstanceId, submitting: true, approvalError: 'permission.outcomeUnknown',
    })
    expect(received).toEqual([{
      subtype: 'success', request_id: requestId, response: { behavior: 'allow', updatedInput: {} },
    }])

    const reopened = await handoff.reopenClients()
    expect(reopened.connection).toBe('ready')
    const locked = { ...editPreview, requestInstanceId, submitting: true }
    expect(reopened.state.permissions).toMatchObject([locked])
    expect(desktop.getSession(sessionId).pendingPermission).toMatchObject(locked)
    expect(notificationPermissionResponse(reopened.state, 'allow', requestId, requestInstanceId)).toBeNull()
    expect(reopened.send(answer!)).toBe(false)
    expect(desktop.respondToPermission(sessionId, requestId, true)).toBe(false)

    conversationService.handleSdkPayload(sessionId, JSON.stringify({
      type: 'control_response', response: { request_id: requestId, response: { behavior: 'allow' } },
    }))
    await Socket.flush()
    expect(reopened.state.permissions).toEqual([])
    expect(desktop.getSession(sessionId).pendingPermissions).toEqual({})
    expect(reopened.send({ type: 'sync_state' })).toBe(true)
    await Socket.flush()
    expect(reopened.state.permissions).toEqual([])
    expect(decisions).toEqual([{ source: 'desktop', requestInstanceId }])
    expect(attempts).toHaveLength(1)
    expect(received).toHaveLength(1)
    expect(handoff.network).not.toHaveBeenCalled()
  } finally {
    await handoff.dispose()
  }
})
