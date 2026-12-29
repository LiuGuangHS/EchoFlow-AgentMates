import { expect, spyOn, test } from 'bun:test'
import { useChatStore } from '../../desktop/src/stores/chatStore'
import { useSessionCliRuntimeStore } from '../../desktop/src/stores/sessionCliRuntimeStore'
import { useTeamPlanStore } from '../../desktop/src/stores/teamPlanStore'
import { useTeamStore } from '../../desktop/src/stores/teamStore'
import { notificationPermissionResponse } from '../../mobile/src/core/chatActions'
import { SessionTransport, type SocketLike } from '../../mobile/src/core/sessionTransport'
import { decisionResponse } from '../../mobile/src/ui/approvalData'
import { PLAN_REJECTION_MESSAGE } from '../../src/constants/messages'
import { conversationService } from '../../src/server/services/conversationService'
import { sessionService } from '../../src/server/services/sessionService'
import { __resetWebSocketHandlerStateForTests, handleWebSocket, type SessionConnection } from '../../src/server/ws/handler'
import { createResumableSocketHandler, parseResumeRequest } from '../../src/server/ws/resumableStreams'

function loopback(decisions: string[]) {
  const server = createResumableSocketHandler(handleWebSocket)
  const frames: Array<() => void> = []
  return class Socket implements SocketLike {
    static desktop: Socket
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
      if (JSON.parse(raw).type === 'permission_response') decisions.push(this.peer.data.resume ? 'phone' : 'desktop')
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

for (const { toolName, input, execution, planUpdates } of approvals) {
  const approvingPlan = toolName === 'ExitPlanMode'
  // Without an override the server sends the approval directly, outside the runtime transition.
  const modeOnly = approvingPlan && !execution
  const scenario = modeOnly ? 'mode-only ExitPlanMode' : toolName
  const outcomes = modeOnly ? ['after receipt'] : ['dropped', 'before receipt', 'after receipt']
  test.each(outcomes)(
    `desktop consumes live and cold ${scenario} approvals after a phone write (%s)`, async outcome => {
      const sessionId = crypto.randomUUID()
      const requestId = 'approval'
      const question = toolName === 'AskUserQuestion'
      const pending = new Map([[requestId, { toolName, input, autoAnswerCancelled: true }]])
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
      const decisions: string[] = []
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
        sessions.set(sessionId, { pendingPermissionRequests: pending, sdkSocket, outputCallbacks: [], cliRuntime: { cliRuntimeId: 'bundled' } })
        globalThis.WebSocket = Socket as unknown as typeof WebSocket
        connect()
        phone.start()
        await Socket.flush()
        expect(phone.connection).toBe('ready')
        expect(card()).toMatchObject({ requestId, toolName, input })
        expect(phone.state.permissions).toMatchObject([{ requestId, toolName, input }])
        const request = phone.state.permissions[0]!
        const answer = decisionResponse({
          requestId: request.requestId, toolName: request.toolName,
          input: request.input as Record<string, unknown>, allowed: true,
          answers: question ? { 'Which?': 'blue' } : undefined,
          plan: approvingPlan ? { mode: 'default', runtime: execution } : undefined,
        })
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
        expect(card()).toMatchObject({ requestId, submitting: !retryable })
        expect(decisions).toEqual(['phone'])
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
        expect(card()).toMatchObject({ requestId, toolName, input })
        expect(Boolean(card()?.submitting)).toBe(!retryable)
        expect(notificationPermissionResponse(phone.state, 'allow', requestId)).toEqual(retryable && toolName === 'Read' ? answer : null)
        if (!retryable) {
          expect(phone.send(answer)).toBe(false)
          if (question) expect(phone.send({ type: 'ask_user_question_activity', requestId })).toBe(false)
        }
        expect(desktop.respondToPermission(sessionId, requestId, false)).toBe(retryable)
        expect(desktop.respondToPermission(sessionId, requestId, false)).toBe(false)
        await Socket.flush()
        expect(decisions).toEqual(retryable ? ['phone', 'desktop'] : ['phone'])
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
