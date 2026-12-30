import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceEvent, WorkspaceRequest } from '../../../src/shared/phoneWorkspace'

const clientMocks = vi.hoisted(() => ({
  baseUrl: 'http://127.0.0.1:3456',
  authToken: null as string | null,
}))

vi.mock('./client', () => ({
  getBaseUrl: () => clientMocks.baseUrl,
  getAuthToken: () => clientMocks.authToken,
}))

import { buildSessionWebSocketUrl, wsManager } from './websocket'

type SocketHandler = (() => void) | ((event: { data: string }) => void)

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: FakeWebSocket[] = []

  readonly url: string
  readyState = FakeWebSocket.CONNECTING
  onopen: SocketHandler | null = null
  onmessage: SocketHandler | null = null
  onclose: SocketHandler | null = null
  onerror: SocketHandler | null = null
  sent: string[] = []

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  delayClose = false

  close() {
    this.readyState = FakeWebSocket.CLOSING
    if (!this.delayClose) this.finishClose()
  }

  finishClose() {
    this.readyState = FakeWebSocket.CLOSED
    ;(this.onclose as (() => void) | null)?.()
  }

  open() {
    this.readyState = FakeWebSocket.OPEN
    ;(this.onopen as (() => void) | null)?.()
  }

  fail() {
    this.readyState = FakeWebSocket.CLOSED
    ;(this.onclose as (() => void) | null)?.()
  }

  receive(message: unknown) {
    ;(this.onmessage as ((event: { data: string }) => void) | null)?.({
      data: JSON.stringify(message),
    })
  }
}

describe('wsManager reconnect buffering', () => {
  const originalWebSocket = globalThis.WebSocket

  beforeEach(() => {
    vi.useFakeTimers()
    clientMocks.baseUrl = 'http://127.0.0.1:3456'
    clientMocks.authToken = null
    FakeWebSocket.instances = []
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    wsManager.disconnectAll()
  })

  afterEach(() => {
    wsManager.disconnectAll()
    globalThis.WebSocket = originalWebSocket
    vi.useRealTimers()
  })

  it('waits for the original socket without sending a first turn or opening a new connection', async () => {
    const id = 'initial-open'
    expect(await wsManager.waitForInitialOpen(id)).toBe(false)
    expect(FakeWebSocket.instances).toHaveLength(0)
    wsManager.connect(id)
    const socket = FakeWebSocket.instances[0]!
    const ready = wsManager.waitForInitialOpen(id)
    expect(wsManager.isSynchronized(id)).toBe(false)
    socket.open()
    expect(await ready).toBe(true)
    expect(await wsManager.waitForInitialOpen(id)).toBe(true)
    expect(socket.sent).toEqual([])
  })

  it('retires a failed first handshake and requires a valid state snapshot for manual retry', async () => {
    const id = 'failed-handshake'
    wsManager.connect(id)
    const ready = wsManager.waitForInitialOpen(id)
    FakeWebSocket.instances[0]!.fail()
    expect(await ready).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    const replacement = FakeWebSocket.instances[1]!
    replacement.open()
    replacement.receive({ type: 'session_state' })
    expect(wsManager.isSynchronized(id)).toBe(false)
    replacement.receive({ type: 'session_state', turnState: 'idle' })
    expect(wsManager.isSynchronized(id)).toBe(true)
    expect(replacement.sent.map(data => JSON.parse(data))).toEqual([{ type: 'sync_state' }])
  })

  it.each(['abort', 'timeout', 'replace'] as const)('rejects a late first open after %s', async reason => {
    const id = 'cancel-open'
    wsManager.connect(id)
    const controller = new AbortController()
    const ready = wsManager.waitForInitialOpen(id, controller.signal)
    if (reason === 'abort') controller.abort()
    if (reason === 'timeout') vi.advanceTimersByTime(12_000)
    if (reason === 'replace') {
      wsManager.disconnect(id)
      wsManager.connect(id)
    }
    expect(vi.getTimerCount()).toBe(0)
    FakeWebSocket.instances.at(-1)!.open()
    expect(await ready).toBe(false)
    expect(wsManager.isSynchronized(id)).toBe(true)
    controller.abort()
    expect(await wsManager.waitForInitialOpen(id, controller.signal)).toBe(false)
  })

  it('waits only for the requested intentional close and shares its confirmation', async () => {
    const id = 'delayed-close'
    wsManager.connect(id)
    const socket = FakeWebSocket.instances[0]!
    socket.open()
    socket.delayClose = true
    wsManager.disconnect(id)
    expect(wsManager.getConnectedSessionIds()).toEqual([])
    expect(wsManager.getDisconnectSignal('unopened')).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    const pending = wsManager.getDisconnectSignal(id)
    expect(pending).toBeInstanceOf(Promise)
    expect(wsManager.getDisconnectSignal(id)).toBe(pending)
    const confirmed = vi.fn()
    void Promise.resolve(pending).then(confirmed)
    await vi.advanceTimersByTimeAsync(100)
    expect(confirmed).not.toHaveBeenCalled()
    socket.finishClose()
    expect(await pending).toBe(true)
    expect(wsManager.getDisconnectSignal(id)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps a timed-out close unconfirmed until the late close arrives', async () => {
    const id = 'late-close'
    wsManager.connect(id)
    const socket = FakeWebSocket.instances[0]!
    socket.open()
    socket.delayClose = true
    wsManager.disconnect(id)
    const pending = wsManager.getDisconnectSignal(id)
    await vi.advanceTimersByTimeAsync(3000)
    expect(await pending).toBe(false)
    expect(await wsManager.getDisconnectSignal(id)).toBe(false)
    socket.finishClose()
    expect(await pending).toBe(false)
    expect(wsManager.getDisconnectSignal(id)).toBe(true)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('invalidates a close on reconnect and ignores its callback during the next close', async () => {
    const id = 'reopened'
    wsManager.connect(id)
    const first = FakeWebSocket.instances[0]!
    first.open()
    first.delayClose = true
    wsManager.disconnect(id)
    const previous = wsManager.getDisconnectSignal(id)
    wsManager.connect(id)
    expect(wsManager.getDisconnectSignal(id)).toBe(false)
    expect(await previous).toBe(false)
    const second = FakeWebSocket.instances[1]!
    second.open()
    second.delayClose = true
    wsManager.disconnect(id)
    const current = wsManager.getDisconnectSignal(id)
    first.finishClose()
    expect(wsManager.getDisconnectSignal(id)).toBe(current)
    second.finishClose()
    expect(await current).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves a replacement opened by a disconnected state listener', () => {
    const id = 'reentrant-close'
    wsManager.connect(id)
    wsManager.onConnectionState(id, state => {
      if (state === 'disconnected') wsManager.connect(id)
    })
    wsManager.disconnect(id)
    expect(wsManager.getDisconnectSignal(id)).toBe(false)
    expect(wsManager.getConnectedSessionIds()).toEqual([id])
    wsManager.disconnect(id)
    expect(wsManager.getDisconnectSignal(id)).toBe(true)
  })

  it('requires targeted stop support on this socket and never downgrades or replays the frame', async () => {
    const message = { type: 'stop_generation', target: { sessionId: 'lead', turnId: 'A' } } as const
    wsManager.connect('lead')
    const first = FakeWebSocket.instances[0]!
    first.open()
    first.receive({ type: 'connected', sessionId: 'lead', stopTurnId: 'A' })
    wsManager.send('lead', message)
    expect(first.sent.map(frame => JSON.parse(frame))).toEqual([message])
    first.fail()
    await vi.advanceTimersByTimeAsync(1000)
    const replacement = FakeWebSocket.instances[1]!
    replacement.open()
    replacement.receive({ type: 'connected', sessionId: 'lead' })
    replacement.receive({ type: 'session_state', turnState: 'running' })
    expect(() => wsManager.send('lead', message)).toThrow()
    expect(replacement.sent.map(frame => JSON.parse(frame))).toEqual([{ type: 'sync_state' }])
  })

  it('requires approval-aware team Stop on each connection without losing turn-only Stop', async () => {
    const sessionId = 'lead'
    const team = { planId: 'addition', parentPlanId: 'original', incarnationId: 'team', approval: null }
    const message = { type: 'stop_generation', target: { sessionId, turnId: 'turn', team } } as const
    wsManager.connect(sessionId)
    const received = vi.fn()
    wsManager.onMessage(sessionId, received)
    const first = FakeWebSocket.instances[0]!
    first.open()
    first.receive({ type: 'connected', sessionId, stopTurnId: 'turn', teamStopApproval: true })
    wsManager.send(sessionId, message)
    expect(first.sent.map(frame => JSON.parse(frame))).toEqual([message])
    first.fail()
    expect(() => wsManager.send(sessionId, message)).toThrow()
    await vi.advanceTimersByTimeAsync(1000)
    const replacement = FakeWebSocket.instances[1]!
    replacement.open()
    replacement.receive({ type: 'connected', sessionId, stopTurnId: 'turn' })
    replacement.receive({ type: 'session_state', turnState: 'running', stopTurnId: 'turn' })
    received.mockClear()
    first.receive({ type: 'connected', sessionId, stopTurnId: 'turn', teamStopApproval: true })
    expect(received).not.toHaveBeenCalled()
    expect(() => wsManager.send(sessionId, message)).toThrow()
    const turn = { type: 'stop_generation', target: { sessionId, turnId: 'turn' } } as const
    wsManager.send(sessionId, turn)
    expect(replacement.sent.map(frame => JSON.parse(frame))).toEqual([{ type: 'sync_state' }, turn])
    replacement.fail()
    await vi.advanceTimersByTimeAsync(1000)
    const current = FakeWebSocket.instances[2]!
    current.open()
    current.receive({ type: 'connected', sessionId, stopTurnId: 'turn', teamStopApproval: true })
    current.receive({ type: 'session_state', turnState: 'running', stopTurnId: 'turn' })
    received.mockClear()
    replacement.receive({ type: 'connected', sessionId })
    expect(received).not.toHaveBeenCalled()
    wsManager.send(sessionId, message)
    expect(current.sent.map(frame => JSON.parse(frame))).toEqual([{ type: 'sync_state' }, message])
  })

  it('resynchronizes a missing Stop receipt without replaying it or accepting a late reply', async () => {
    const sessionId = 'lead'
    const team = { planId: 'addition', parentPlanId: 'original', incarnationId: 'team', approval: null }
    const message = { type: 'stop_generation', target: { sessionId, turnId: null, team } } as const
    const hello = { type: 'connected', sessionId, stopTurnId: null, teamStopApproval: true }
    wsManager.connect(sessionId)
    const first = FakeWebSocket.instances[0]!
    first.open()
    first.receive(hello)
    const received = vi.fn()
    wsManager.onMessage(sessionId, received)
    wsManager.send(sessionId, message)
    expect(() => wsManager.send(sessionId, message)).toThrow()
    expect(first.sent).toHaveLength(1)
    first.receive({
      type: 'error', code: 'MIGRATION_IN_PROGRESS', message: 'approval declined',
      requestId: 'stale', requestInstanceId: 'previous', permissionType: 'tool', approvalOutcome: 'rejected',
    })
    first.receive({ type: 'pong' })
    await vi.advanceTimersByTimeAsync(16_000)
    expect(first.readyState).toBe(FakeWebSocket.CLOSED)
    const second = FakeWebSocket.instances[1]!
    second.open()
    second.receive(hello)
    expect(() => wsManager.send(sessionId, message)).toThrow()
    second.receive({ type: 'session_state', turnState: 'idle', stopTurnId: null })
    expect(second.sent.map(frame => JSON.parse(frame))).toEqual([{ type: 'sync_state' }])
    received.mockClear()
    first.receive({ type: 'stop_accepted' })
    expect(received).not.toHaveBeenCalled()
    wsManager.send(sessionId, message)
    second.receive({ type: 'error', code: 'STOP_TARGET_CHANGED', message: 'Changed' })
    await vi.advanceTimersByTimeAsync(16_000)
    expect(second.readyState).toBe(FakeWebSocket.OPEN)
    wsManager.send(sessionId, message)
    second.receive({ type: 'stop_accepted' })
    await vi.advanceTimersByTimeAsync(16_000)
    expect(second.readyState).toBe(FakeWebSocket.OPEN)
    expect(second.sent.filter(frame => JSON.parse(frame).type === 'stop_generation')).toHaveLength(2)
  })

  it('correlates CLI refusals before the handshake and keeps approval errors separate', () => {
    wsManager.connect('cli')
    const socket = FakeWebSocket.instances[0]!
    const receive = vi.fn()
    expect(wsManager.createClientMessageId('cli')).toBeUndefined()
    wsManager.onMessage('cli', receive)
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
    let clientMessageId: string | undefined
    try {
      clientMessageId = wsManager.createClientMessageId('cli')
      expect(clientMessageId).toBeTruthy()
      expect(wsManager.createClientMessageId('cli')).not.toBe(clientMessageId)
    } finally {
      vi.unstubAllGlobals()
    }
    wsManager.send('cli', { type: 'user_message', content: 'first', clientMessageId })
    socket.open()
    expect(socket.sent.map(raw => JSON.parse(raw))).toEqual([{ type: 'user_message', content: 'first', clientMessageId }])
    socket.receive({ type: 'connected', sessionId: 'cli' })
    const busy = { type: 'error', message: 'Busy', code: 'RUNTIME_BUSY', clientMessageId }
    socket.receive({ ...busy, requestId: 'approval', permissionType: 'tool' })
    socket.receive({ ...busy, attachmentAttemptId: 'approval-upload' })
    socket.receive({ ...busy, guideId: 'runtime-guide' })
    socket.receive({ ...busy, clientMessageId: '' })
    socket.receive({ type: 'input_turn_start', messageUuids: 'one' })
    socket.receive({ type: 'input_turn_snapshot', messageUuids: ['one', null] })
    socket.receive({ type: 'status', state: 'thinking', clientMessageId, stopTurnId: 42 })
    socket.receive(busy)
    expect(receive.mock.calls.map(([msg]) => msg)).toEqual([{ type: 'connected', sessionId: 'cli' }, busy])
  })

  it('accepts only definite CLI refusal frames and preserves untagged diagnostics', () => {
    const id = 'refused'
    wsManager.connect(id)
    const receive = vi.fn()
    wsManager.onMessage(id, receive)
    const socket = FakeWebSocket.instances[0]!
    socket.open()
    const error = { type: 'error', code: 'CLI_NOT_RUNNING', message: 'Not sent' }
    const input = { ...error, clientMessageId: 'draft-1' }
    for (const fields of [
      { code: 'UNKNOWN_DELIVERY', retryable: true }, { code: 'USER_TURN_FAILED', retryable: false },
      { code: 'CONFLICT' }, { code: 'STOP_TARGET_CHANGED' }, { code: 'CLI_RESTART_FAILED' },
      { code: 'MIGRATION_IN_PROGRESS', retryable: 'true' }, { clientMessageId: 'invalid id' },
      { clientMessageId: 'a'.repeat(129) }, { replyAnchor: null }, { guideId: 'guide' },
      { attachmentRequestId: 'upload' }, { nativeMessageUuid: 'native' }, { requestInstanceId: 'other' },
      { requestId: 'request', permissionType: 'tool' }, { approvalOutcome: 'uncertain' },
    ]) socket.receive({ ...input, ...fields })
    expect(receive).not.toHaveBeenCalled()
    const accepted = [
      error, input,
      ...['MIGRATION_IN_PROGRESS', 'SESSION_ADMISSION_CHANGED', 'SESSION_WORKER_CAPACITY', 'CONFLICT', 'USER_TURN_FAILED']
        .map(code => ({ ...input, code, retryable: true })),
      ...['WORKDIR_INVALID', 'CLI_AUTH_REQUIRED', 'CLI_SESSION_CONFLICT', 'LEAN_CAPABILITY_UNAVAILABLE',
        'SESSION_ENGINE_UNAVAILABLE', 'CLI_START_FAILED', 'CLI_SPAWN_FAILED', 'SESSION_DELETED']
        .map(code => ({ ...input, code, retryable: false })),
    ]
    for (const frame of accepted) socket.receive(frame)
    expect(receive.mock.calls.map(([msg]) => msg)).toEqual(accepted)
  })

  it('keeps the Stop timeout armed across a maintenance CLI refusal', async () => {
    const sessionId = 'stop-during-maintenance'
    wsManager.connect(sessionId)
    const socket = FakeWebSocket.instances[0]!
    socket.open()
    socket.receive({ type: 'connected', sessionId, stopTurnId: 'other' })
    const stop = { type: 'stop_generation', target: { sessionId, turnId: 'other' } } as const
    wsManager.send(sessionId, stop)
    socket.receive({
      type: 'error', code: 'MIGRATION_IN_PROGRESS', clientMessageId: 'input', message: 'Wait', retryable: true,
    })
    expect(() => wsManager.send(sessionId, stop)).toThrow()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED)
  })

  it('keeps Stop pending until maintenance rejects the Stop itself', async () => {
    const sessionId = 'stop-and-approval'
    wsManager.connect(sessionId)
    const socket = FakeWebSocket.instances[0]!
    socket.open()
    socket.receive({ type: 'connected', sessionId, stopTurnId: 'turn' })
    const stop = { type: 'stop_generation', target: { sessionId, turnId: 'turn' } } as const
    const error = { type: 'error', code: 'MIGRATION_IN_PROGRESS', message: 'Wait' }
    wsManager.send(sessionId, stop)
    socket.receive({ ...error, requestId: 'r', permissionType: 'tool', approvalOutcome: 'rejected' })
    expect(() => wsManager.send(sessionId, stop)).toThrow()
    socket.receive({ ...error, replyAnchor: 'thread' })
    expect(() => wsManager.send(sessionId, stop)).toThrow()
    socket.receive(error)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(socket.readyState).toBe(FakeWebSocket.OPEN)
  })

  it('transfers only unwritten inputs to the socket eligible for a CLI refusal', async () => {
    const id = 'queued-ids'
    const input = { type: 'user_message', content: 'Draft', clientMessageId: 'draft' } as const
    wsManager.connect(id)
    const first = FakeWebSocket.instances[0]!
    first.open()
    wsManager.send(id, { ...input, clientMessageId: 'written' })
    first.fail()
    wsManager.send(id, input)
    expect(wsManager.isQueuedInput(id, 'written')).toBe(false)
    expect(wsManager.isQueuedInput(id, 'draft')).toBe(true)
    expect(wsManager.isQueuedInput('other', 'draft')).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    const second = FakeWebSocket.instances[1]!
    expect(wsManager.isQueuedInput(id, 'draft')).toBe(true)
    second.open()
    expect(wsManager.isQueuedInput(id, 'draft')).toBe(false)
    expect(second.sent.map(frame => JSON.parse(frame))).toEqual([input, { type: 'sync_state' }])
  })

  it('replays queued messages after an unexpected reconnect', async () => {
    wsManager.connect('session-reconnect')
    const states: string[] = []
    wsManager.onConnectionState('session-reconnect', state => states.push(state))

    const firstSocket = FakeWebSocket.instances[0]
    expect(firstSocket?.url).toContain('/ws/session-reconnect')

    firstSocket!.open()
    wsManager.send('session-reconnect', { type: 'user_message', content: 'first' })
    expect(firstSocket!.sent).toEqual([
      JSON.stringify({ type: 'user_message', content: 'first' }),
    ])

    firstSocket!.fail()
    wsManager.send('session-reconnect', { type: 'user_message', content: 'queued while offline' })

    await vi.advanceTimersByTimeAsync(1000)

    const secondSocket = FakeWebSocket.instances[1]
    expect(secondSocket).toBeDefined()
    secondSocket!.open()

    expect(secondSocket!.sent).toEqual([
      JSON.stringify({ type: 'user_message', content: 'queued while offline' }),
      JSON.stringify({ type: 'sync_state' }),
    ])
    expect(states).toEqual(['connecting', 'connected', 'reconnecting', 'reconnecting', 'connected'])
  })

  it('drops superseded socket frames and never queues a native launch across a disconnect', async () => {
    wsManager.connect('native')
    const receive = vi.fn()
    wsManager.onMessage('native', receive)
    const first = FakeWebSocket.instances[0]!
    first.open()
    first.fail()
    expect(() => wsManager.send('native', { type: 'open_native_agent' })).toThrow()
    expect(() => wsManager.send('native', { type: 'user_message', content: 'ask', nativeMessageUuid: 'original' })).toThrow()
    expect(() => wsManager.send('native', { type: 'get_native_delivery', messageUuid: 'original' })).toThrow()
    first.receive({ type: 'native_agent_session', state: 'available' })
    await vi.advanceTimersByTimeAsync(1000)
    const second = FakeWebSocket.instances[1]!
    second.open()
    second.receive({ type: 'native_agent_session', state: 'resume' })
    first.receive({ type: 'content_delta', text: 'late' })
    first.receive({ type: 'status', state: 'idle' })
    expect(receive.mock.calls).toEqual([[{ type: 'native_agent_session', state: 'resume' }]])
    expect(second.sent.map(payload => JSON.parse(payload))).toEqual([{ type: 'sync_state' }])
  })

  it.each([
    { type: 'stop_generation' },
    { type: 'stop_background_task', taskId: 'shell' },
  ] as const)('never connects or buffers $type, and requires the replacement socket’s own session state', async (message) => {
    const stop = () => wsManager.send('lead', message)
    expect(stop).toThrow()
    expect(FakeWebSocket.instances).toHaveLength(0)
    wsManager.connect('lead')
    const first = FakeWebSocket.instances[0]!
    expect(stop).toThrow()
    first.open()
    stop()
    expect(first.sent).toEqual([JSON.stringify(message)])
    first.fail()
    expect(stop).toThrow()

    await vi.advanceTimersByTimeAsync(1000)
    const replacement = FakeWebSocket.instances[1]!
    expect(stop).toThrow()
    replacement.open()
    replacement.receive({ type: 'connected', sessionId: 'lead' })
    replacement.receive({ type: 'permission_requests_snapshot', turnActive: true })
    first.receive({ type: 'session_state', turnState: 'idle' })
    replacement.receive({ type: 'session_state', turnState: 'unknown' })
    expect(stop).toThrow()
    expect(replacement.sent).toEqual([JSON.stringify({ type: 'sync_state' })])

    replacement.receive({ type: 'session_state', turnState: 'running' })
    stop()
    expect(replacement.sent.map(data => JSON.parse(data))).toEqual([{ type: 'sync_state' }, message])
  })

  it('sends the approval image with its attempt id once, without replay on reconnect', async () => {
    const id = 'image-approval'
    wsManager.connect(id)
    const first = FakeWebSocket.instances[0]!
    first.open()
    const attachments = [{ type: 'image' as const, name: 'reply.png', data: 'data:image/png;base64,YQ==' }]
    wsManager.send(id, {
      type: 'permission_response',
      requestId: 'question',
      allowed: true,
      attachments,
      attachmentAttemptId: 'attempt-1',
    })
    expect(first.sent.map(payload => JSON.parse(payload))).toEqual([{
      type: 'permission_response', requestId: 'question', allowed: true, attachments, attachmentAttemptId: 'attempt-1',
    }])
    first.fail()
    await vi.advanceTimersByTimeAsync(1000)
    const replacement = FakeWebSocket.instances[1]!
    replacement.open()
    replacement.receive({ type: 'session_state', turnState: 'running' })
    expect(replacement.sent.map(payload => JSON.parse(payload))).toEqual([{ type: 'sync_state' }])
  })

  it('never queues offline approvals ahead of owner reconciliation', async () => {
    wsManager.connect('offline-approval')
    const first = FakeWebSocket.instances[0]!
    first.open()
    first.fail()
    expect(() => wsManager.send('offline-approval', { type: 'permission_response', requestId: 'stale', allowed: true })).toThrow()
    await vi.advanceTimersByTimeAsync(1000)
    const replacement = FakeWebSocket.instances[1]!
    replacement.open()
    const approve = () => wsManager.send('offline-approval', { type: 'permission_response', requestId: 'stale', allowed: true })
    const handler = vi.fn()
    wsManager.onMessage('offline-approval', handler)
    first.receive({ type: 'error', requestId: 'stale', permissionType: 'tool', approvalOutcome: 'rejected', code: 'REJECTED', message: 'retry' })
    expect(handler).not.toHaveBeenCalled()
    expect(approve).toThrow()
    replacement.receive({ type: 'session_state', turnState: 'running' })
    expect(replacement.sent.map(payload => JSON.parse(payload))).toEqual([{ type: 'sync_state' }])
  })

  it('rejects malformed approval snapshots without turning invalid arrays into authoritative empty sets', () => {
    wsManager.connect('invalid-approval')
    const handler = vi.fn()
    wsManager.onMessage('invalid-approval', handler)
    const socket = FakeWebSocket.instances[0]!
    for (const message of [null, { type: 'permission_request', requestId: 'r', toolName: 'Read', submitting: 'true' }, { type: 'permission_requests_snapshot', toolRequestIds: [1], turnActive: false }, { type: 'permission_resolved', requestId: 'r', permissionType: 'future' }]) socket.receive(message)
    expect(handler).not.toHaveBeenCalled()
    socket.receive({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: true })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('validates approval submission ids and keeps mixed CLI refusals out of the store', () => {
    const id = 'approval-attempts'
    wsManager.connect(id)
    const receive = vi.fn()
    wsManager.onMessage(id, receive)
    const socket = FakeWebSocket.instances[0]!
    socket.open()
    const plan = { type: 'permission_request', requestId: 'r', toolName: 'ExitPlanMode', input: {} }
    const refusal = {
      type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'retry', requestId: 'r',
      permissionType: 'tool', approvalOutcome: 'rejected', inputAttemptId: 'peer',
    }
    for (const rejectedInputAttemptIds of ['mine', ['mine', {}], ['mine', 'invalid id'], ['x'.repeat(129)]]) {
      socket.receive({ ...plan, rejectedInputAttemptIds })
      socket.receive({ ...refusal, rejectedInputAttemptIds })
    }
    for (const inputAttemptId of [null, 1, '', 'invalid id', 'x'.repeat(129)]) socket.receive({ ...refusal, inputAttemptId })
    const cli = { type: 'error', message: 'busy', code: 'RUNTIME_BUSY', clientMessageId: 'draft' }
    socket.receive({ ...cli, inputAttemptId: 'mine' })
    socket.receive({ ...cli, rejectedInputAttemptIds: ['mine'] })
    expect(receive).not.toHaveBeenCalled()
    const rejectedInputAttemptIds = ['peer', 'mine-1']
    const valid = [{ ...plan, rejectedInputAttemptIds }, { ...refusal, rejectedInputAttemptIds }, cli]
    for (const frame of valid) socket.receive(frame)
    expect(receive.mock.calls.map(([frame]) => frame)).toEqual(valid)
  })

  it('validates the optional approval instance on prompts, resolutions and refusals', () => {
    wsManager.connect('approval-instance')
    const receive = vi.fn()
    wsManager.onMessage('approval-instance', receive)
    const socket = FakeWebSocket.instances[0]!
    const frames = [
      { type: 'permission_request', requestId: 'r', toolName: 'Read', input: {} },
      { type: 'permission_resolved', requestId: 'r', permissionType: 'tool' },
      { type: 'error', code: 'REJECTED', message: 'retry', requestId: 'r', permissionType: 'tool', approvalOutcome: 'rejected' },
    ]
    for (const frame of frames) {
      for (const requestInstanceId of ['', ' ', 1, null, []]) socket.receive({ ...frame, requestInstanceId })
    }
    socket.receive({ type: 'error', code: 'REJECTED', message: 'missing owner', requestInstanceId: 'old' })
    socket.receive({ ...frames[1], permissionType: 'computer_use', requestInstanceId: 'old' })
    socket.receive({ ...frames[2], permissionType: 'computer_use', requestInstanceId: 'old' })
    expect(receive).not.toHaveBeenCalled()
    for (const frame of frames) {
      socket.receive(frame)
      socket.receive({ ...frame, requestInstanceId: 'instance-1' })
    }
    expect(receive).toHaveBeenCalledTimes(6)
  })

  it('checks open sockets on foreground without extending an outstanding heartbeat', async () => {
    wsManager.connect('sleeping')
    wsManager.connect('healthy')
    wsManager.connect('opening')
    const [sleeping, healthy, opening] = FakeWebSocket.instances
    sleeping!.open()
    healthy!.open()

    // A routine heartbeat does not block a first turn until the phone resumes.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(wsManager.isSynchronized('healthy')).toBe(true)
    wsManager.checkConnections()
    expect(wsManager.isConnected('healthy')).toBe(true)
    expect(wsManager.isSynchronized('healthy')).toBe(false)
    expect(await wsManager.waitForInitialOpen('sleeping')).toBe(false)
    await vi.advanceTimersByTimeAsync(5000)
    healthy!.receive({ type: 'pong' })
    expect(wsManager.isSynchronized('healthy')).toBe(true)
    wsManager.checkConnections()
    const ping = JSON.stringify({ type: 'ping' })
    expect(sleeping!.sent).toEqual([ping])
    expect(healthy!.sent).toEqual([ping, ping])
    expect(opening!.sent).toEqual([])
    await vi.advanceTimersByTimeAsync(5000)
    expect(sleeping!.readyState).toBe(FakeWebSocket.CLOSED)
    expect(healthy!.readyState).toBe(FakeWebSocket.OPEN)
  })

  it('requires the replacement socket’s own pong and session state without replaying a written prompt', async () => {
    const id = 'network-switch'
    wsManager.connect(id)
    const first = FakeWebSocket.instances[0]!
    first.open()
    wsManager.send(id, { type: 'user_message', content: 'first', clientMessageId: 'written' })
    wsManager.checkConnections()
    first.fail()
    await vi.advanceTimersByTimeAsync(1000)
    const replacement = FakeWebSocket.instances[1]!
    replacement.open()
    wsManager.checkConnections()
    replacement.receive({ type: 'pong' })
    expect(wsManager.isSynchronized(id)).toBe(false)
    wsManager.checkConnections()
    replacement.receive({ type: 'session_state', turnState: 'idle' })
    first.receive({ type: 'pong' })
    expect(wsManager.isSynchronized(id)).toBe(false)
    replacement.receive({ type: 'pong' })
    expect(wsManager.isSynchronized(id)).toBe(true)
    expect(replacement.sent.map(frame => JSON.parse(frame))).toEqual([
      { type: 'sync_state' }, { type: 'ping' }, { type: 'ping' },
    ])
  })

  it('checks only the phone transport on foreground and network changes and retires it on pagehide', async () => {
    const outbound: WorkspaceRequest[] = []
    const receive = (event: WorkspaceEvent) => {
      window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
    }
    wsManager.connect('browser')
    const browser = FakeWebSocket.instances[0]!
    browser.open()
    vi.resetModules()
    vi.stubEnv('MODE', 'phone-workspace')
    vi.stubGlobal('AgentMates', { postMessage: (data: string) => outbound.push(JSON.parse(data)) })
    try {
      const { initializePhoneWorkspace } = await import('../lib/phoneWorkspace')
      const { wsManager: phone } = await import('./websocket')
      const started = initializePhoneWorkspace()
      expect(outbound.shift()).toEqual({ type: 'hello' })
      receive({ type: 'welcome', name: 'Paired device', remote: true })
      await started
      phone.connect('paired')
      const connect = outbound.shift()
      if (connect?.type !== 'connect') throw new Error('Expected a native connection')
      const { id } = connect
      receive({ type: 'open', id })
      receive({ type: 'visibility', active: false })
      expect(outbound).toEqual([])
      for (const event of [{ type: 'visibility', active: true }, { type: 'networkChanged' }] as const) {
        receive(event)
        expect(phone.isSynchronized('paired')).toBe(false)
        expect(outbound.shift()).toEqual({ type: 'send', id, data: JSON.stringify({ type: 'ping' }) })
        receive({ type: 'message', id, data: JSON.stringify({ type: 'pong' }) })
        expect(phone.isSynchronized('paired')).toBe(true)
      }
      window.dispatchEvent(new Event('pagehide'))
      receive({ type: 'networkChanged' })
      expect(outbound).toEqual([{ type: 'close', id }])
      expect(phone.getConnectedSessionIds()).toEqual([])
      expect(browser.sent).toEqual([])
      expect(wsManager.isSynchronized('browser')).toBe(true)
    } finally {
      window.dispatchEvent(new Event('pagehide'))
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('closes and reconnects a half-open socket when a pong never arrives', async () => {
    wsManager.connect('session-half-open')
    const firstSocket = FakeWebSocket.instances[0]!
    firstSocket.open()

    await vi.advanceTimersByTimeAsync(30_000)
    expect(firstSocket.sent).toContain(JSON.stringify({ type: 'ping' }))

    await vi.advanceTimersByTimeAsync(10_000)
    expect(firstSocket.readyState).toBe(FakeWebSocket.CLOSED)

    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('keeps a healthy socket open when the server answers the heartbeat', async () => {
    wsManager.connect('session-heartbeat')
    const socket = FakeWebSocket.instances[0]!
    socket.open()

    await vi.advanceTimersByTimeAsync(30_000)
    socket.receive({ type: 'pong' })
    await vi.advanceTimersByTimeAsync(10_000)

    expect(socket.readyState).toBe(FakeWebSocket.OPEN)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('does not let a stale socket close stop the replacement heartbeat', async () => {
    wsManager.connect('session-stale-close')
    const firstSocket = FakeWebSocket.instances[0]!
    firstSocket.open()
    firstSocket.fail()

    await vi.advanceTimersByTimeAsync(1000)
    const secondSocket = FakeWebSocket.instances[1]!
    secondSocket.open()

    // A browser may deliver a duplicate or delayed close callback for the
    // replaced socket. It must not clear the replacement connection's timer.
    firstSocket.fail()
    await vi.advanceTimersByTimeAsync(30_000)

    expect(secondSocket.sent).toContain(JSON.stringify({ type: 'ping' }))
  })

  it('builds websocket URLs from http and encodes token query params', () => {
    clientMocks.baseUrl = 'http://10.0.0.2:3456'
    clientMocks.authToken = 'h5 token/with?chars'

    expect(buildSessionWebSocketUrl('session-reconnect')).toBe(
      'ws://10.0.0.2:3456/ws/session-reconnect?token=h5+token%2Fwith%3Fchars&suggestions=1',
    )
  })

  it('upgrades https backends to wss', () => {
    clientMocks.baseUrl = 'https://remote.example.com'

    expect(buildSessionWebSocketUrl('secure-session')).toBe(
      'wss://remote.example.com/ws/secure-session?suggestions=1',
    )
  })

  it('preserves reverse-proxy subpaths when building websocket URLs', () => {
    clientMocks.baseUrl = 'https://public.example.com/app'

    expect(buildSessionWebSocketUrl('s1')).toBe(
      'wss://public.example.com/app/ws/s1?suggestions=1',
    )
  })

  it('opts the desktop composer in to prompt suggestions but not touch H5', () => {
    clientMocks.baseUrl = 'http://127.0.0.1:3456'
    clientMocks.authToken = null

    expect(new URL(buildSessionWebSocketUrl('desk')).searchParams.get('suggestions')).toBe('1')

    document.documentElement.setAttribute('data-touch-h5', '')
    try {
      expect(new URL(buildSessionWebSocketUrl('touch')).searchParams.has('suggestions')).toBe(false)
    } finally {
      document.documentElement.removeAttribute('data-touch-h5')
    }
  })
})
