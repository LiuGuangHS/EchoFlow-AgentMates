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
    static readonly submissionIds: string[] = []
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
          frames.push(() => {
            if (this.readyState === Socket.OPEN) this.onmessage?.({ data })
          })
          return 1
        },
        close: () => this.close(),
      }
      if (!this.peer.data.resume) Socket.desktop = this
      queueMicrotask(() => {
        if (this.readyState !== Socket.CONNECTING) return
        this.readyState = Socket.OPEN
        server.open(this.peer)
        this.onopen?.()
      })
    }

    send(raw: string) {
      const frame = JSON.parse(raw)
      if (frame.type === 'permission_response') {
        Socket.submissionIds.push(frame.inputAttemptId)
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

for (const { toolName, input, execution, planUpdates, requestInstanceId, scenario } of approvals) {
  const approvingPlan = toolName === 'ExitPlanMode'
  // Without an override the server sends the approval directly, outside the runtime transition.
  const modeOnly = approvingPlan && !execution
  const name = modeOnly ? 'mode-only ExitPlanMode' : scenario ?? toolName
  const outcomes = modeOnly ? ['after receipt'] : ['dropped', 'before receipt', 'after receipt']
  test.each(outcomes)(
    `desktop consumes live and cold ${name} approvals after a phone write (%s)`, async outcome => {
      const sessionId = crypto.randomUUID()
      const requestId = 'approval'
      const question = toolName === 'AskUserQuestion'
      const instance = requestInstanceId ? { requestInstanceId } : {}
      const pending = new Map([[requestId, { toolName, input, ...instance, autoAnswerCancelled: true }]])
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
      const phoneWrite: DecisionWrite = { source: 'phone', requestInstanceId }
      const desktopWrite: DecisionWrite = { source: 'desktop', requestInstanceId }
      const Socket = loopback(decisions)
      const originalSocket = globalThis.WebSocket
      const desktop = useChatStore.getState()
      const runtime = useSessionCliRuntimeStore.getState()
      const connect = () => desktop.connectToSession(sessionId, { minimalBootstrap: true, prewarm: false })
      const card = () => desktop.getSession(sessionId).pendingPermission
      const phone = new SessionTransport({
        client: {
          host: { id: 'desk', name: 'Desktop', auth: 'lan', url: 'http://127.0.0.1:3456' },
          history: async () => ({ messages: [] }), verify: async () => ({ ok: true }),
        },
        sessionId, credential: 'fixture', platform: 'native', newStreamId: () => 'R'.repeat(22),
        socketFactory: ({ url }) => new Socket(url),
        onState() {}, onConnection() {}, onError(error) { throw error },
      })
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
      try {
        sessions.set(sessionId, {
          pendingPermissionRequests: pending, sdkSocket, outputCallbacks: [], cliRuntime: { cliRuntimeId: 'bundled' },
          permissionMode: approvingPlan ? 'plan' : 'default',
        })
        globalThis.WebSocket = Socket as unknown as typeof WebSocket
        connect()
        phone.start()
        await Socket.flush()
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
    },
  )
}
