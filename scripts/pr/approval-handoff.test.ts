import { expect, spyOn, test } from 'bun:test'
import { useChatStore } from '../../desktop/src/stores/chatStore'
import { useSessionCliRuntimeStore } from '../../desktop/src/stores/sessionCliRuntimeStore'
import { useTeamPlanStore } from '../../desktop/src/stores/teamPlanStore'
import { useTeamStore } from '../../desktop/src/stores/teamStore'
import { notificationPermissionResponse } from '../../mobile/src/core/chatActions'
import { SessionTransport, type SocketLike } from '../../mobile/src/core/sessionTransport'
import { decisionResponse } from '../../mobile/src/ui/approvalData'
import { conversationService } from '../../src/server/services/conversationService'
import { sessionService } from '../../src/server/services/sessionService'
import { __resetWebSocketHandlerStateForTests, handleWebSocket, type SessionConnection } from '../../src/server/ws/handler'
import { createResumableSocketHandler, parseResumeRequest } from '../../src/server/ws/resumableStreams'

// Queue owner frames until the submitting client has recorded its local send.
function loopback(decisions: string[]) {
  const server = createResumableSocketHandler(handleWebSocket)
  return class Socket implements SocketLike {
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

    constructor(address: string) {
      const url = new URL(address)
      this.peer = {
        data: {
          sessionId: decodeURIComponent(url.pathname.split('/').at(-1)!),
          connectedAt: Date.now(), channel: 'client', clientKind: 'full', sdkToken: null,
          serverPort: 0, serverHost: '127.0.0.1', resume: parseResumeRequest(url.searchParams),
        },
        send: data => {
          queueMicrotask(() => {
            if (this.readyState === Socket.OPEN) this.onmessage?.({ data })
          })
          return 1
        },
        close: () => this.close(),
      }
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

const flush = () => new Promise<void>(resolve => setImmediate(resolve))

const approvalInputs = {
  Read: { file_path: 'fixture.txt' },
  AskUserQuestion: { questions: [{ question: 'Which?', options: [{ label: 'blue' }, { label: 'red' }] }] },
  ExitPlanMode: { plan: 'Summarize the fixture.' },
}

for (const [toolName, input] of Object.entries(approvalInputs)) {
  const planApproval = toolName === 'ExitPlanMode'
  const outcomes = planApproval ? ['after receipt'] : ['dropped', 'before receipt', 'after receipt']
  test.each(outcomes)(
    `desktop consumes live and cold ${toolName} approvals after a phone write (%s)`, async outcome => {
      const sessionId = crypto.randomUUID()
      const requestId = 'approval'
      const question = toolName === 'AskUserQuestion'
      const pending = new Map([[requestId, { toolName, input, autoAnswerCancelled: true }]])
      const received: unknown[] = []
      let attempts = 0
      const sdkSocket = {
        send(raw: string) {
          attempts++
          if (attempts === 1 && outcome === 'dropped') return 0
          if (outcome === 'before receipt') throw new Error('SDK write failed')
          received.push(JSON.parse(raw).response)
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
      const team = spyOn(useTeamStore.getState(), 'fetchTeamForSession').mockResolvedValue()
      const plan = spyOn(useTeamPlanStore.getState(), 'refresh').mockResolvedValue()
      const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected HTTP request'))
      try {
        sessions.set(sessionId, { pendingPermissionRequests: pending, sdkSocket, outputCallbacks: [], cliRuntime: { cliRuntimeId: 'bundled' } })
        globalThis.WebSocket = Socket as unknown as typeof WebSocket
        connect()
        phone.start()
        await flush()
        expect(phone.connection).toBe('ready')
        expect(card()).toMatchObject({ requestId, toolName, input })
        expect(phone.state.permissions).toMatchObject([{ requestId, toolName, input }])
        const answer = decisionResponse({
          requestId, toolName, input, allowed: true,
          answers: question ? { 'Which?': 'blue' } : undefined,
          plan: planApproval ? { mode: 'default' } : undefined,
        })
        expect(phone.send(answer)).toBe(true)
        expect(phone.send(answer)).toBe(false)
        await flush()
        const retryable = outcome === 'dropped'
        expect(card()).toMatchObject({ requestId, submitting: !retryable })
        expect(decisions).toEqual(['phone'])

        // The new renderer missed the error. Its only authority is the owner's replay.
        desktop.disconnectSession(sessionId)
        connect()
        await flush()
        expect(card()).toMatchObject({ requestId, toolName })
        expect(Boolean(card()?.submitting)).toBe(!retryable)
        expect(notificationPermissionResponse(phone.state, 'allow', requestId)).toEqual(retryable && !question ? answer : null)
        if (!retryable) {
          expect(phone.send(answer)).toBe(false)
          if (question) expect(phone.send({ type: 'ask_user_question_activity', requestId })).toBe(false)
        }
        expect(desktop.respondToPermission(sessionId, requestId, false)).toBe(retryable)
        expect(desktop.respondToPermission(sessionId, requestId, false)).toBe(false)
        await flush()
        expect(decisions).toEqual(retryable ? ['phone', 'desktop'] : ['phone'])
        expect(attempts).toBe(retryable ? 2 : 1)
        expect(network).not.toHaveBeenCalled()
        if (retryable) {
          expect(received).toMatchObject([{ request_id: requestId, response: { behavior: 'deny' } }])
          expect(card()).toBeNull()
          expect(phone.state.permissions).toEqual([])
        } else {
          expect(card()?.approvalError).toBe('permission.outcomeUnknown')
          expect(phone.state.permissions).toMatchObject([{ requestId, submitting: true }])
          const response = {
            behavior: 'allow',
            ...(question && { updatedInput: { answers: { 'Which?': 'blue' } } }),
            ...(planApproval && { updatedPermissions: [{ type: 'setMode', mode: 'default', destination: 'session' }] }),
          }
          expect(received).toMatchObject(outcome === 'before receipt' ? [] : [{ request_id: requestId, response }])
        }
      } finally {
        try {
          // The phone retains unresolved submissions across page disposal.
          pending.clear()
          phone.send({ type: 'sync_state' })
          await flush()
        } finally {
          phone.dispose()
          desktop.disconnectSession(sessionId)
          globalThis.WebSocket = originalSocket
          useSessionCliRuntimeStore.setState(runtime, true)
          __resetWebSocketHandlerStateForTests()
          sessions.delete(sessionId)
          title.mockRestore()
          team.mockRestore()
          plan.mockRestore()
          network.mockRestore()
        }
      }
    },
  )
}
