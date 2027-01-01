import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { EventEmitter } from 'node:events'
import * as sockets from 'ws'
import { WsBridge, type ServerMessage } from '../ws-bridge.js'
import { submitImPermissionDecision, syncImPermissionState } from '../permission-sync.js'
import { restoreSelectedSession } from '../session-selection.js'
import { restoreStoredSessionBinding } from '../session-recovery.js'
import { enqueueInboundPowerActivity } from '../inbound-power-activity.js'
import { WebSocketServer, type WebSocket as WsServerSocket } from 'ws'
import { createServer, type Socket } from 'node:net'

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return predicate()
}

describe('WsBridge stop targets and approval instances', () => {
  let transport: { mockRestore(): void }
  let bridge: WsBridge
  let now: number
  const peers: Peer[] = []

  class Peer extends EventEmitter {
    static OPEN = 1
    static CLOSED = 3
    readyState = Peer.OPEN
    sent: unknown[] = []

    constructor() {
      super()
      peers.push(this)
    }

    receive(message: object) { this.emit('message', JSON.stringify(message)) }
    send(payload: string) { this.sent.push(JSON.parse(payload)) }
    close(code: number) {
      this.readyState = Peer.CLOSED
      this.emit('close', code, 'fixture')
    }
  }

  beforeEach(() => {
    now = 0
    // Spy only on the constructor so ws keeps its CommonJS exports for subsequent tests.
    const ws = sockets as unknown as { default: () => Peer }
    const socket = spyOn(ws, 'default').mockImplementation(() => new Peer())
    transport = Object.assign(socket, { OPEN: Peer.OPEN, CLOSED: Peer.CLOSED })
  })

  afterEach(() => {
    try {
      bridge?.destroy()
    } finally {
      transport.mockRestore()
      peers.length = 0
    }
  })

  function open(platform: string) {
    bridge = new WsBridge('fixture://offline', platform, '', { idleReleaseMs: 100, now: () => now })
    bridge.connectSession('chat', 'session')
    return peers[0]!
  }

  it.each(['cleared', 'failed', 'timeout', 'disconnect', 'same ID', 'reset'])('binds /clear to one request and socket: %s', async outcome => {
    const peer = open('tg')
    const delivered: ServerMessage[] = []
    bridge.onServerMessage('chat', frame => { delivered.push(frame) })
    peer.receive({ type: 'connected', sessionId: 'session', clearReceipts: true })
    const result = bridge.sendClear('chat', undefined, outcome === 'timeout' ? 15 : 500)
    const request = peer.sent[0] as { clearRequestId: string }
    expect(request).toMatchObject({ type: 'user_message', content: '/clear' })
    expect(request.clearRequestId).toBeString()
    const receipt = { type: 'system_notification', subtype: 'session_cleared', clearRequestId: request.clearRequestId }
    const failure = { type: 'error', code: 'SESSION_CLEAR_FAILED', message: 'fixture' }
    peer.receive({ type: 'system_notification', subtype: 'session_cleared' })
    peer.receive({ ...receipt, clearRequestId: 'other' })
    peer.receive({ ...receipt, sessionId: 'other' })
    peer.receive({ ...failure, clearRequestId: 'other' })
    peer.receive({ type: 'message_complete' })
    if (outcome === 'cleared') peer.receive(receipt)
    if (outcome === 'failed') peer.receive({ ...failure, clearRequestId: request.clearRequestId })
    if (outcome === 'disconnect') peer.close(1000)
    if (outcome === 'reset') bridge.resetSession('chat')
    if (outcome === 'same ID') {
      peer.receive(receipt)
      peer.close(1006)
      bridge.connectSession('chat', 'session')
      peers[1]!.receive(receipt)
      expect(peers[1]!.sent).toEqual([])
    }
    expect(await result).toBe(outcome === 'cleared' || outcome === 'failed' ? outcome : 'unknown')
    peer.receive(receipt)
    await Bun.sleep(0)
    expect(peer.sent).toHaveLength(1)
    expect(delivered.some(frame => frame.clearRequestId || frame.code === 'SESSION_CLEAR_FAILED')).toBe(false)
  })

  it('sends /clear on a legacy connection without inferring success from a broadcast', async () => {
    const peer = open('tg')
    const delivered: string[] = []
    bridge.onServerMessage('chat', frame => { delivered.push(frame.type) })
    peer.receive({ type: 'connected', sessionId: 'session' })
    const result = bridge.sendClear('chat')
    peer.receive({ type: 'system_notification', subtype: 'session_cleared' })
    peer.receive({ type: 'message_complete' })
    expect(await result).toBe('unconfirmed')
    expect(peer.sent).toEqual([{ type: 'user_message', content: '/clear' }])
    await Bun.sleep(0)
    expect(delivered).toEqual(['connected'])
  })

  it('keeps /clear receipts in delivery order and ignores a previous request and another chat', async () => {
    const peer = open('qq')
    bridge.connectSession('other', 'session')
    const other = peers[1]!
    const connected = { type: 'connected', sessionId: 'session', clearReceipts: true }
    peer.receive(connected)
    other.receive(connected)
    const id = (index: number) => (peer.sent[index] as { clearRequestId: string }).clearRequestId
    const receipt = (index: number) => ({ type: 'system_notification', subtype: 'session_cleared', clearRequestId: id(index) })
    const first = bridge.sendClear('chat', undefined, 10)
    expect(await first).toBe('unknown')
    const events: string[] = []
    const hold = Promise.withResolvers<void>()
    bridge.onServerMessage('chat', async frame => {
      if (frame.type === 'content_delta') await hold.promise
      events.push(frame.type)
    })
    const second = bridge.sendClear('chat', { replyAnchor: 'thread', powerActivityLeaseId: 'lease' }, 500)
    expect(id(0)).not.toBe(id(1))
    expect(await bridge.sendClear('chat')).toBe('not_sent')
    expect(bridge.sendUserMessage('chat', '/clear')).toBe(false)
    expect(peer.sent[1]).toMatchObject({ replyAnchor: 'thread', powerActivityLeaseId: 'lease' })
    other.receive(receipt(1))
    peer.receive(receipt(0))
    peer.receive({ type: 'message_complete' })
    peer.receive({ type: 'error', code: 'SESSION_CLEAR_FAILED', message: 'other client' })
    peer.receive({ type: 'status', state: 'idle' })
    peer.receive({ type: 'content_delta', text: 'previous' })
    void second.then(result => events.push(result))
    peer.receive(receipt(1))
    peer.receive({ type: 'message_complete' })
    peer.receive({ type: 'permission_request', toolName: 'Read', requestId: 'new', requestInstanceId: 'next' })
    await Bun.sleep(0)
    expect(events).toEqual([])
    hold.resolve()
    expect(await second).toBe('cleared')
    await Bun.sleep(0)
    expect(events).toEqual(['content_delta', 'cleared', 'message_complete', 'permission_request'])
    expect(peer.sent).toHaveLength(2)
    expect(other.sent).toEqual([])
    bridge.sendPermissionResponse('chat', 'new', true)
    expect(peer.sent[2]).toMatchObject({ requestInstanceId: 'next' })
  })

  it('never replays /clear if the transport throws after writing', async () => {
    const peer = open('tg')
    peer.receive({ type: 'connected', clearReceipts: true })
    const send = peer.send.bind(peer)
    peer.send = raw => {
      send(raw)
      throw new Error('fixture lost receipt')
    }
    expect(await bridge.sendClear('chat')).toBe('unknown')
    peer.close(1006)
    bridge.connectSession('chat', 'session')
    expect(peer.sent).toHaveLength(1)
    expect(peers[1]!.sent).toEqual([])
  })

  it('does not let a duplicate /clear receipt retire a newer approval on the same socket', async () => {
    const peer = open('tg')
    peer.receive({ type: 'connected', clearReceipts: true })
    const result = bridge.sendClear('chat')
    const { clearRequestId } = peer.sent[0] as { clearRequestId: string }
    const receipt = { type: 'system_notification', subtype: 'session_cleared', clearRequestId }
    peer.receive(receipt)
    peer.receive({ type: 'permission_request', toolName: 'Read', requestId: 'after', requestInstanceId: 'new' })
    peer.receive(receipt)
    expect(await result).toBe('cleared')
    bridge.sendPermissionResponse('chat', 'after', true)
    expect(peer.sent[1]).toMatchObject({ requestInstanceId: 'new' })
  })

  it('binds a four-argument callback to the visible approval instance while the next prompt is queued', async () => {
    const peer = open('tg')
    const pending = new Map<string, Set<string>>()
    const submittingPermissions = new Map<string, Set<string>>()
    const runtime = { state: 'idle' as const, pendingPermissionCount: 0 }
    const request = { type: 'permission_request', toolName: 'Read', requestId: 'r', requestInstanceId: 'a' }
    const snapshot = { type: 'permission_requests_snapshot', toolRequestIds: ['r'], turnActive: false }
    const submit = () => submitImPermissionDecision(
      'chat', { requestId: 'r', allowed: true, rule: 'always' }, pending.get('chat'), submittingPermissions, {
        sendPermissionResponse: (id, requestId, allowed, rule) => bridge.sendPermissionResponse(id, requestId, allowed, rule),
      },
    )
    const received: ServerMessage[] = []
    const deliver = (...events: ServerMessage[]) => new Promise<void>(resolve => {
      bridge.onServerMessage('chat', message => {
        if (message.type === 'status') return resolve()
        received.push(message)
        syncImPermissionState('chat', message, runtime, pending, {
          submittingPermissions, requestSyncState: id => bridge.requestSyncState(id),
        })
      })
      for (const event of events) peer.receive(event)
      peer.receive({ type: 'status', state: 'idle' })
    })
    await deliver(request, snapshot)
    const queued = deliver({ ...request, requestInstanceId: 'b' }, snapshot)
    expect(submit()).toBe('send_failed')
    await queued
    const rejected = {
      type: 'error', permissionType: 'tool', requestId: 'r', code: 'DROPPED', message: 'late', approvalOutcome: 'rejected',
    }
    // A broadcast received before this local submission cannot be its refusal.
    const buffered = deliver({ ...rejected, requestInstanceId: 'b' })
    expect(submit()).toBe('sent')
    await buffered
    expect(submit()).toBe('submitting')
    const response = { type: 'permission_response', requestId: 'r', requestInstanceId: 'b', allowed: true, rule: 'always' }
    expect(peer.sent).toEqual([response])

    const resolved = { type: 'permission_resolved', permissionType: 'tool', requestId: 'r' }
    received.length = 0
    await deliver(
      { ...request, submitting: true },
      { ...request, requestInstanceId: 'bad id' },
      { ...request, requestInstanceId: 'other', permissionType: 'computer_use' },
      { ...resolved, requestInstanceId: 'a' },
      { ...resolved, requestInstanceId: 'a', allowed: false },
      { ...rejected, requestInstanceId: 'a' },
      resolved,
    )
    expect(received).toEqual([])
    expect(peer.sent).toEqual([response, { type: 'sync_state' }])
    expect(submit()).toBe('submitting')
    now += 100
    expect(bridge.releaseIdleSessions()).toEqual([])
    await deliver({ ...rejected, requestInstanceId: 'b' })
    expect(submittingPermissions.has('chat')).toBe(false)
    expect(peer.sent).toEqual([response, { type: 'sync_state' }])
    await deliver({ ...resolved, requestInstanceId: 'b', allowed: true })
    expect(submit()).toBe('not_pending')
    now += 100
    expect(bridge.releaseIdleSessions()).toEqual(['chat'])
  })

  it('discards malformed approval receipts before changing or presenting socket state', async () => {
    const peer = open('tg')
    const received: ServerMessage[] = []
    const delivered = Promise.withResolvers<void>()
    bridge.onServerMessage('chat', message => {
      if (message.type === 'status') delivered.resolve()
      else received.push(message)
    })
    const request = { type: 'permission_request', requestId: 'approval', toolName: 'ExitPlanMode' }
    const error = { type: 'error', code: 'INVALID', message: 'rejected' }
    for (const message of [
      { ...request, rejectedInputAttemptIds: 'attempt' },
      { ...request, rejectedInputAttemptIds: ['a', 'b'.repeat(129)] },
      { ...error, requestId: 'approval', permissionType: 'tool', approvalOutcome: 'rejected',
        inputAttemptId: 'attempt', rejectedInputAttemptIds: ['attempt', 'invalid id'] },
      { ...error, rejectedInputAttemptIds: [1] },
      { type: 'permission_resolved', requestId: 'approval', permissionType: 'computer_use', requestInstanceId: 'bad id' },
    ]) peer.receive(message)
    peer.receive({ type: 'status', state: 'idle' })
    await delivered.promise
    expect(received).toEqual([])
    now += 100
    expect(bridge.releaseIdleSessions()).toEqual(['chat'])
  })

  describe('IM approval attempts', () => {
    type ApprovalFrame =
      | { type: 'sync_state'; inputAttemptId?: never; requestInstanceId?: never }
      | {
          type: 'permission_response'
          requestId: string
          allowed: boolean
          rule?: string
          inputAttemptId?: string
          requestInstanceId?: string
        }

    function isApprovalFrame(frame: unknown): frame is ApprovalFrame {
      if (!frame || typeof frame !== 'object' || !('type' in frame)) return false
      if (frame.type === 'sync_state') return !('inputAttemptId' in frame) && !('requestInstanceId' in frame)
      return frame.type === 'permission_response' &&
        'requestId' in frame && typeof frame.requestId === 'string' &&
        'allowed' in frame && typeof frame.allowed === 'boolean' &&
        (!('rule' in frame) || typeof frame.rule === 'string') &&
        (!('inputAttemptId' in frame) || typeof frame.inputAttemptId === 'string') &&
        (!('requestInstanceId' in frame) || typeof frame.requestInstanceId === 'string')
    }

    const rejected = {
      type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'rejected',
      permissionType: 'tool', requestId: 'r', approvalOutcome: 'rejected',
    }
    const snapshot = { type: 'permission_requests_snapshot', toolRequestIds: ['r'], turnActive: true }
    const submitting = { type: 'permission_request', requestId: 'r', toolName: 'Read', input: {}, submitting: true }
    let pending: Map<string, Set<string>>
    let locks: Map<string, Set<string>>

    beforeEach(() => {
      bridge = new WsBridge('fixture://offline', 'test', 'fixture-token')
      pending = new Map()
      locks = new Map()
    })

    async function openApproval(chatId: string, inputAttemptIds: unknown = true, sessionId = 'shared') {
      const runtime = { state: 'idle' as const, pendingPermissionCount: 0 }
      const sync = (message: ServerMessage) => syncImPermissionState(chatId, message, runtime, pending, {
        submittingPermissions: locks, requestSyncState: id => bridge.requestSyncState(id),
      })
      bridge.connectSession(chatId, sessionId)
      const socket = peers.at(-1)!
      function deliver(...events: ServerMessage[]) {
        // The marker follows all prior messages through the bridge's per-chat FIFO.
        return new Promise<void>(resolve => {
          bridge.onServerMessage(chatId, message => {
            if (message.type === 'status') return resolve()
            sync(message)
          })
          for (const event of events) socket.receive(event)
          socket.receive({ type: 'status', state: 'thinking' })
        })
      }
      await deliver({ type: 'connected', sessionId, inputAttemptIds }, snapshot)
      const submit = () => submitImPermissionDecision(
        chatId, { requestId: 'r', allowed: true, rule: 'always' }, pending.get(chatId), locks, {
          // Telegram forwards only these four arguments for button callbacks.
          sendPermissionResponse: (id, request, allowed, rule) => bridge.sendPermissionResponse(id, request, allowed, rule),
          requestSyncState: id => bridge.requestSyncState(id),
        },
      )
      return {
        socket, deliver, submit, sync,
        get sent() {
          if (!socket.sent.every(isApprovalFrame)) throw new Error('Unexpected outbound approval frame')
          return socket.sent
        },
      }
    }

    it.each([true, false])('returns the approval instance through four arguments with attempt IDs %s', async capability => {
      const chat = await openApproval('instance', capability)
      await chat.deliver({ ...submitting, submitting: false, requestInstanceId: 'first' }, snapshot)
      expect(chat.submit()).toBe('sent')
      expect(chat.sent).toHaveLength(1)
      expect(chat.sent[0]).toMatchObject({ requestId: 'r', requestInstanceId: 'first', rule: 'always' })
      expect(Boolean(chat.sent[0]!.inputAttemptId)).toBe(capability)
    })

    it('keeps the approval instance locked across wrong-type frames and waits for the new handler', async () => {
      const chat = await openApproval('buffered')
      const next = { ...submitting, requestInstanceId: 'next', submitting: false }
      await chat.deliver(
        { ...submitting, requestInstanceId: 'first' },
        { ...next, permissionType: 'computer_use' },
        { ...next, requestInstanceId: 'bad id' },
      )
      expect(chat.submit()).toBe('submitting')
      await chat.deliver({ ...rejected, requestInstanceId: 'first' })
      const buffered: ServerMessage[] = []
      bridge.onServerMessage('buffered', message => { buffered.push(message) })
      chat.socket.receive(next)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(buffered).toHaveLength(1)
      expect(chat.submit()).toBe('send_failed')
      chat.sync(buffered[0]!)
      expect(chat.submit()).toBe('sent')
      expect(chat.sent).toHaveLength(1)
      expect(chat.sent[0]!.requestInstanceId).toBe('next')
    })

    it('replaces an uncertain approval instance across reconnect without accepting old receipts', async () => {
      const first = await openApproval('instance')
      const request = { type: 'permission_request', toolName: 'ExitPlanMode', requestId: 'r', input: {}, requestInstanceId: 'a' }
      await first.deliver(request)
      expect(first.submit()).toBe('sent')
      expect(first.sent).toHaveLength(1)
      const old = first.sent[0]!.inputAttemptId!
      await first.deliver({ ...rejected, requestInstanceId: 'a', inputAttemptId: old, approvalOutcome: 'uncertain' })
      first.socket.close(1000)
      expect(bridge.hasSession('instance')).toBe(false)
      const next = await openApproval('instance')
      await next.deliver({ ...request, rejectedInputAttemptIds: [old] }, snapshot)
      expect(next.submit()).toBe('submitting')
      const replacement = { ...request, requestInstanceId: 'b' }
      await next.deliver(replacement, snapshot)
      expect(next.sent).toHaveLength(0)
      expect(next.submit()).toBe('sent')
      expect(next.sent).toHaveLength(1)
      const current = next.sent[0]!.inputAttemptId!
      expect(next.sent[0]!.requestInstanceId).toBe('b')
      await next.deliver(
        { ...rejected, requestInstanceId: 'a', inputAttemptId: current },
        { ...rejected, requestInstanceId: 'a', approvalOutcome: 'uncertain' },
        { ...request, rejectedInputAttemptIds: [old] },
        { type: 'permission_resolved', permissionType: 'tool', requestId: 'r', requestInstanceId: 'a' },
        { ...replacement, submitting: true, rejectedInputAttemptIds: [current] },
      )
      expect(next.submit()).toBe('submitting')
      expect(next.sent).toHaveLength(1)
      await next.deliver({ ...replacement, rejectedInputAttemptIds: [current] }, snapshot)
      expect(next.submit()).toBe('sent')
      expect(next.sent).toHaveLength(2)
      expect(next.sent[1]!.requestInstanceId).toBe('b')
      expect(next.sent[1]!.inputAttemptId).not.toBe(current)
      await next.deliver({ type: 'permission_resolved', permissionType: 'tool', requestId: 'r', requestInstanceId: 'b' })
      expect(next.submit()).toBe('not_pending')
    })

    it('releases only the submitting chat and its current attempt across broadcasts', async () => {
      const a = await openApproval('a')
      const b = await openApproval('b')
      expect(a.submit()).toBe('sent')
      expect(b.submit()).toBe('sent')
      expect(a.sent).toHaveLength(1)
      expect(b.sent).toHaveLength(1)
      const first = a.sent[0]!.inputAttemptId
      const other = b.sent[0]!.inputAttemptId
      await a.deliver({ ...rejected, inputAttemptId: first })
      await b.deliver({ ...rejected, inputAttemptId: first })
      expect(b.submit()).toBe('submitting')
      expect(a.submit()).toBe('sent')
      expect(a.sent).toHaveLength(2)
      const retry = a.sent[1]!.inputAttemptId
      for (const id of [first, other, retry]) expect(id).toMatch(/^[\w-]{1,128}$/)
      expect(new Set([first, other, retry]).size).toBe(3)
      await a.deliver(
        { type: 'permission_resolved', requestId: 'r', permissionType: 'computer_use' },
        { type: 'permission_requests_snapshot', turnActive: true, computerUseRequestIds: [] },
        { ...snapshot, toolRequestIds: [null] }, snapshot, submitting,
        { ...rejected, inputAttemptId: first }, rejected,
      )
      expect(a.submit()).toBe('submitting')
      await a.deliver({ ...rejected, inputAttemptId: retry })
      expect(a.submit()).toBe('sent')
      await b.deliver({ type: 'permission_resolved', permissionType: 'tool', requestId: 'r' })
      expect(b.submit()).toBe('not_pending')
      expect(b.sent).toHaveLength(1)
    })

    it.each(['permission_request', 'error'])('recovers a coalesced plan refusal from %s after socket loss without replay', async type => {
      const request = { type: 'permission_request', requestId: 'r', toolName: 'ExitPlanMode', input: {} }
      const first = await openApproval('plan')
      await first.deliver(request)
      expect(first.submit()).toBe('sent')
      expect(first.sent).toHaveLength(1)
      const local = first.sent[0]!.inputAttemptId!
      first.socket.close(1000)
      expect(bridge.hasSession('plan')).toBe(false)

      const resumed = await openApproval('plan')
      const ids = ['desktop', local]
      const refusal = type === 'error'
        ? { ...rejected, inputAttemptId: 'desktop', rejectedInputAttemptIds: ids }
        : { ...request, rejectedInputAttemptIds: ids }
      await resumed.deliver(
        { ...request, submitting: true, rejectedInputAttemptIds: ids }, snapshot,
        { ...refusal, requestId: 'other' },
        { ...refusal, rejectedInputAttemptIds: ['desktop'] },
        { ...refusal, rejectedInputAttemptIds: local },
        { ...refusal, rejectedInputAttemptIds: [local, null] },
        { ...rejected, permissionType: 'computer_use', rejectedInputAttemptIds: ids },
      )
      expect(resumed.submit()).toBe('submitting')
      await resumed.deliver(refusal, snapshot)
      expect(resumed.sent).toEqual([])
      expect(resumed.submit()).toBe('sent')
      expect(resumed.sent).toHaveLength(1)
      expect(resumed.sent[0]!.inputAttemptId).not.toBe(local)
      await resumed.deliver(refusal, { ...request, rejectedInputAttemptIds: ids })
      expect(resumed.submit()).toBe('submitting')
      expect(resumed.sent).toHaveLength(1)
    })

    it('ignores coalesced plan receipts on a different session binding', async () => {
      const old = await openApproval('switch')
      expect(old.submit()).toBe('sent')
      expect(old.sent).toHaveLength(1)
      const rejectedInputAttemptIds = [old.sent[0]!.inputAttemptId]
      bridge.resetSession('switch')
      const next = await openApproval('switch', true, 'other')
      await next.deliver(
        { type: 'permission_request', toolName: 'ExitPlanMode', requestId: 'r', input: {}, rejectedInputAttemptIds },
        { ...rejected, inputAttemptId: rejectedInputAttemptIds[0], rejectedInputAttemptIds },
      )
      expect(next.submit()).toBe('submitting')
      expect(next.sent).toEqual([])
    })

    it.each([true, false])('checks ownership when a buffered refusal reaches the handler with attempt IDs %s', async capability => {
      const chat = await openApproval('restoring', capability)
      const buffered: ServerMessage[] = []
      bridge.onServerMessage('restoring', message => { buffered.push(message) })
      chat.socket.receive(rejected)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(buffered).toHaveLength(1)
      expect(chat.submit()).toBe('sent')
      chat.sync(buffered[0]!)
      expect(chat.submit()).toBe('submitting')
    })

    it('keeps an outstanding attempt across socket loss and releases observer locks after settlement', async () => {
      const chat = await openApproval('reopen')
      expect(chat.submit()).toBe('sent')
      expect(chat.sent).toHaveLength(1)
      chat.socket.close(1000)
      expect(bridge.hasSession('reopen')).toBe(false)
      const resumed = await openApproval('reopen')
      const foreign = { ...rejected, inputAttemptId: 'foreign' }
      await resumed.deliver(submitting, foreign)
      expect(resumed.submit()).toBe('submitting')
      await resumed.deliver({ ...rejected, approvalOutcome: 'uncertain', inputAttemptId: chat.sent[0]!.inputAttemptId })
      expect(resumed.sent).toHaveLength(1)
      expect(resumed.sent).toEqual([{ type: 'sync_state' }])
      await resumed.deliver(snapshot, rejected)
      expect(resumed.submit()).toBe('submitting')
      await resumed.deliver({ ...snapshot, toolRequestIds: [] })
      expect(resumed.submit()).toBe('not_pending')
      await resumed.deliver(submitting, { ...rejected, inputAttemptId: 'invalid id' })
      expect(resumed.submit()).toBe('submitting')
      await resumed.deliver(foreign)
      expect(resumed.submit()).toBe('sent')
    })

    it('preserves legacy wire format and explicit refusal without a true capability', async () => {
      const chat = await openApproval('legacy', 'true')
      expect(chat.submit()).toBe('sent')
      expect(chat.sent).toHaveLength(1)
      expect(chat.sent).toEqual([{ type: 'permission_response', requestId: 'r', allowed: true, rule: 'always' }])
      await chat.deliver(rejected)
      expect(chat.submit()).toBe('sent')
    })
  })

  it('accepts fresh frames after a disconnect while presenting a history approval', async () => {
    bridge = new WsBridge('fixture://offline', 'qq', '')
    const events: string[] = []
    const selection = restoreSelectedSession({
      bridge,
      httpClient: { sessionExists: async () => true },
      sessionStore: { get: () => null, set() {}, delete() {} },
      clearTransientState() {},
      onServerMessage(chatId, message) {
        events.push(message.type)
        if (message.type === 'permission_request') {
          peers.at(-1)!.close(1006)
          bridge.connectSession(chatId, 'session')
        }
      },
    }, 'chat', { id: 'session', workDir: '/fixture', title: 'history' })
    await new Promise<void>(resolve => setImmediate(resolve))
    peers[0]!.receive({ type: 'permission_request', requestId: 'r', toolName: 'Read' })
    peers[0]!.receive({ type: 'permission_requests_snapshot', toolRequestIds: ['r'], turnActive: true })
    expect((await selection).ok).toBe(false)
    peers[1]!.receive({ type: 'status', state: 'idle' })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(events).toEqual(['permission_request', 'status'])
  })

  it('keeps the original binding across reconnect before the first frame and releases it on explicit reset', async () => {
    bridge = new WsBridge('fixture://offline', 'qq', '')
    const binding = { sessionId: 'session', workDir: '/fixture', updatedAt: 1 }
    let current = binding
    const restore = () => restoreStoredSessionBinding({
      chatId: 'chat', bridge, logPrefix: '[fixture]',
      sessionStore: { get: () => current, delete() {} },
      httpClient: { sessionExists: async () => true },
      onServerMessage() {},
    })
    expect((await restore()).status).toBe('restored')
    peers.at(-1)!.close(1006)
    bridge.connectSession('chat', 'session')
    expect((await restore()).status).toBe('restored')
    current = { ...binding, updatedAt: 2 }
    expect((await restore()).status).toBe('unavailable')
    peers.at(-1)!.close(1006)
    expect((await restore()).status).toBe('unavailable')
    bridge.resetSession('chat')
    expect((await restore()).status).toBe('restored')
  })

  it('retains the approval instance across reconnect and preserves untagged legacy responses', () => {
    const first = open('wechat')
    first.receive({ type: 'permission_request', toolName: 'Read', requestId: 'r', requestInstanceId: 'original' })
    first.close(1006)
    bridge.connectSession('chat', 'session')
    const peer = peers[1]!
    peer.receive({ type: 'permission_requests_snapshot', toolRequestIds: ['r'], turnActive: false })
    expect(bridge.sendPermissionResponse('chat', 'r', false)).toBe(true)
    peer.receive({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false })
    peer.receive({ type: 'permission_request', toolName: 'Read', requestId: 'r' })
    peer.receive({ type: 'permission_request', toolName: 'Read', requestId: 'r', requestInstanceId: 'original' })
    expect(bridge.sendPermissionResponse('chat', 'r', true)).toBe(true)
    expect(first.sent).toEqual([])
    expect(peer.sent).toEqual([
      { type: 'permission_response', requestId: 'r', requestInstanceId: 'original', allowed: false },
      { type: 'permission_response', requestId: 'r', allowed: true },
    ])
  })

  it.each(['feishu', 'dingtalk', 'qq', 'slack', 'tg', 'wechat', 'wecom', 'whatsapp'])(
    '%s binds stops to the live turn and keeps its replacement busy after a delayed refusal',
    platform => {
      const peer = open(platform)
      const stop = () => bridge.sendStopGeneration('chat')
      const beforeHandshake = stop()
      peer.receive({ type: 'connected', sessionId: 'session', stopTurnId: 'A', teamStopApproval: true })
      const first = stop()
      peer.receive({ type: 'message_complete' })
      const idle = stop()
      peer.receive({ type: 'status', state: 'thinking', stopTurnId: 'B' })
      peer.receive({ type: 'error', code: 'STOP_TARGET_CHANGED', message: 'old request' })
      now += 100
      const released = bridge.releaseIdleSessions()
      const second = stop()
      expect(peer.sent).toEqual([
        { type: 'stop_generation', target: { sessionId: 'session', turnId: 'A' } },
        { type: 'stop_generation', target: { sessionId: 'session', turnId: 'B' } },
      ])
      expect([beforeHandshake, first, idle, second]).toEqual([false, true, false, true])
      expect(released).toEqual([])
      peer.receive({ type: 'stop_accepted' })
      now += 100
      expect(bridge.releaseIdleSessions()).toEqual([])
      peer.receive({ type: 'status', state: 'idle' })
      now += 100
      expect(bridge.releaseIdleSessions()).toEqual(['chat'])
    },
  )

  it('requires a matching handshake and never downgrades missing or invalid modern targets', () => {
    const peer = open('qq')
    peer.receive({ type: 'connected', sessionId: 'other', stopTurnId: 'foreign' })
    peer.receive({ type: 'status', state: 'thinking', stopTurnId: 'before-handshake' })
    expect(bridge.sendStopGeneration('chat')).toBe(false)
    peer.receive({ type: 'connected', sessionId: 'session', teamStopApproval: true })
    expect(bridge.sendStopGeneration('chat')).toBe(false)
    for (const boundary of [
      { type: 'status', state: 'idle', stopTurnId: 'old' },
      { type: 'status', stopTurnId: 'old' },
      { type: 'status', state: 'unknown', stopTurnId: 'old' },
      { type: 'status', state: 'thinking', stopTurnId: null },
      { type: 'status', state: 'thinking', stopTurnId: '  ' },
      { type: 'status', state: 'thinking', stopTurnId: 42 },
      { type: 'status', state: 'thinking' },
      { type: 'session_state', turnState: 'running' },
      { type: 'session_state', turnState: 'idle', stopTurnId: 'old' },
      { type: 'permission_requests_snapshot', turnActive: false },
      { type: 'message_complete' },
      { type: 'error', code: 'FAILED', message: 'failed' },
    ]) {
      peer.receive({ type: 'status', state: 'streaming', stopTurnId: 'old' })
      peer.receive(boundary)
      expect(bridge.sendStopGeneration('chat')).toBe(false)
    }
    expect(peer.sent).toEqual([])
  })

  it('keeps a local send busy across the opening snapshot and honors the next sync', () => {
    const peer = open('slack')
    expect(bridge.sendUserMessage('chat', 'first')).toBe(true)
    peer.receive({ type: 'connected', sessionId: 'session', stopTurnId: null })
    peer.receive({ type: 'permission_requests_snapshot', turnActive: false })
    now += 100
    expect(bridge.releaseIdleSessions()).toEqual([])
    expect(bridge.sendStopGeneration('chat')).toBe(false)
    peer.receive({ type: 'status', state: 'permission_pending', stopTurnId: 'A' })
    peer.receive({ type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: ['p'] })
    peer.receive({ type: 'status', sessionId: 'other', state: 'thinking', stopTurnId: 'B' })
    expect(bridge.sendStopGeneration('chat')).toBe(true)
    expect(peer.sent.at(-1)).toEqual({ type: 'stop_generation', target: { sessionId: 'session', turnId: 'A' } })
    peer.receive({ type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: [] })
    expect(bridge.sendStopGeneration('chat')).toBe(false)
    now += 100
    expect(bridge.releaseIdleSessions()).toEqual(['chat'])
  })

  it('permits legacy stops only on the negotiated socket and upgrades on a targeted snapshot', () => {
    const legacy = open('tg')
    bridge.connectSession('modern', 'second')
    const modern = peers[1]!
    legacy.receive({ type: 'connected' })
    legacy.receive({ type: 'status', state: 'thinking' })
    legacy.receive({ type: 'message_complete' })
    modern.receive({ type: 'connected', sessionId: 'second', stopTurnId: null })
    expect(bridge.sendStopGeneration('chat')).toBe(true)
    expect(bridge.sendStopGeneration('modern')).toBe(false)
    legacy.receive({ type: 'session_state', turnState: 'running', stopTurnId: 'A' })
    expect(bridge.sendStopGeneration('chat')).toBe(true)
    legacy.receive({ type: 'status', state: 'thinking' })
    expect(bridge.sendStopGeneration('chat')).toBe(false)
    expect(legacy.sent).toEqual([
      { type: 'stop_generation' },
      { type: 'stop_generation', target: { sessionId: 'session', turnId: 'A' } },
    ])
    expect(modern.sent).toEqual([])
  })

  it('drops the old socket target on reconnect and never replays a stop', () => {
    const old = open('wechat')
    old.receive({ type: 'connected', sessionId: 'session', stopTurnId: 'A' })
    old.close(1006)
    expect(bridge.getStopTurnId('chat')).toBeUndefined()
    expect(bridge.sendStopGeneration('chat')).toBe(false)
    bridge.connectSession('chat', 'session')
    const peer = peers[1]!
    old.receive({ type: 'status', state: 'thinking', stopTurnId: 'A' })
    expect(bridge.sendStopGeneration('chat')).toBe(false)
    peer.receive({ type: 'connected', sessionId: 'session', stopTurnId: null })
    expect(bridge.sendStopGeneration('chat')).toBe(false)
    peer.receive({ type: 'session_state', turnState: 'running', stopTurnId: 'B' })
    expect(bridge.sendStopGeneration('chat')).toBe(true)
    expect(peer.sent).toEqual([{ type: 'stop_generation', target: { sessionId: 'session', turnId: 'B' } }])
    expect(old.sent).toEqual([])
  })
})

describe('WsBridge', () => {
  let bridge: WsBridge

  beforeEach(() => {
    bridge = new WsBridge('ws://127.0.0.1:19999', 'test')
  })

  afterEach(() => {
    bridge.destroy()
  })

  it('connectSession connects with provided sessionId', () => {
    const result = bridge.connectSession('chat-1', 'my-uuid-session-id')
    expect(result).toBe(true)
    expect(bridge.hasSession('chat-1')).toBe(true)
    expect(bridge.getSessionId('chat-1')).toBe('my-uuid-session-id')
    expect(bridge.isSessionOpen('chat-1', 'my-uuid-session-id')).toBe(false)
  })

  it('connectSession for different chatIds creates separate sessions', () => {
    bridge.connectSession('chat-1', 'uuid-1')
    bridge.connectSession('chat-2', 'uuid-2')
    expect(bridge.hasSession('chat-1')).toBe(true)
    expect(bridge.hasSession('chat-2')).toBe(true)
  })

  it('resetSession removes the session', () => {
    bridge.connectSession('chat-reset', 'uuid-reset')
    bridge.resetSession('chat-reset')
    expect(bridge.hasSession('chat-reset')).toBe(false)
  })

  it('sendUserMessage returns false when no open connection', () => {
    bridge.connectSession('chat-offline', 'uuid-offline')
    expect(bridge.sendUserMessage('chat-offline', 'hello')).toBe(false)
  })

  it('sendPermissionResponse returns false when no open connection', () => {
    bridge.connectSession('chat-perm', 'uuid-perm')
    expect(bridge.sendPermissionResponse('chat-perm', 'req-1', true)).toBe(false)
  })

  it('sendStopGeneration returns false when no open connection', () => {
    bridge.connectSession('chat-stop', 'uuid-stop')
    expect(bridge.sendStopGeneration('chat-stop')).toBe(false)
  })

  it.each(['destroy', 'resetSession'] as const)('%s aborts a handshake that never receives a response', async operation => {
    const peers: Socket[] = []
    let requested!: () => void
    const handshake = new Promise<void>(resolve => { requested = resolve })
    const server = createServer(socket => {
      peers.push(socket)
      socket.once('data', () => requested())
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const pending = new WsBridge(`ws://127.0.0.1:${(server.address() as { port: number }).port}`, 'test')
    try {
      pending.connectSession('stalled', 'stalled-session')
      await handshake
      const ws = (pending as any).sessions.get('stalled').ws
      expect(ws.readyState).toBe(ws.CONNECTING)
      if (operation === 'destroy') pending.destroy()
      else pending.resetSession('stalled')
      // closeSocket detaches public listeners; observe completion through state.
      expect(await waitFor(() => ws.readyState === ws.CLOSED)).toBe(true)
      expect(pending.hasSession('stalled')).toBe(false)
      expect(ws.listenerCount('open')).toBe(0)
      expect(ws.listenerCount('error')).toBe(0)
      expect(ws.listenerCount('close')).toBe(0)
    } finally {
      pending.destroy()
      for (const socket of peers) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('destroy cleans up all sessions without leaking connecting-socket errors', async () => {
    bridge.connectSession('a', 'uuid-a')
    bridge.connectSession('b', 'uuid-b')
    const sockets = [...(bridge as any).sessions.values()]
      .map((session: any) => session.ws)
    bridge.destroy()
    expect(bridge.hasSession('a')).toBe(false)
    expect(bridge.hasSession('b')).toBe(false)

    for (const ws of sockets) {
      const settled = await waitFor(() => (
        ws.readyState === ws.CLOSED
        && ws.listenerCount('open') === 0
        && ws.listenerCount('error') === 0
        && ws.listenerCount('close') === 0
      ))
      expect(settled).toBe(true)
      expect(ws.readyState).toBe(ws.CLOSED)
      expect(ws.listenerCount('open')).toBe(0)
      expect(ws.listenerCount('error')).toBe(0)
      expect(ws.listenerCount('close')).toBe(0)
    }
  })
})

// ---------------------------------------------------------------------------
// Integration: per-chat handler serialization
//
// Reproduces the feishu text→tool→text race: a slow handler on msg 1 must
// complete BEFORE msg 2's handler starts, otherwise msg 2 reads the stale
// state msg 1's continuation is about to clear.
// ---------------------------------------------------------------------------

describe('WsBridge: handler serialization', () => {
  let server: WebSocketServer
  let port: number
  let connections: WsServerSocket[]
  let serverUrl: string

  beforeEach(async () => {
    connections = []
    // port 0 → let the OS pick a free one
    server = new WebSocketServer({ port: 0 })
    server.on('connection', (ws) => {
      connections.push(ws)
    })
    await new Promise<void>((resolve) => server.on('listening', () => resolve()))
    port = (server.address() as { port: number }).port
    serverUrl = `ws://127.0.0.1:${port}`
  })

  afterEach(async () => {
    // Forcibly kill any server-side sockets (not graceful close) so
    // WebSocketServer.close() doesn't wait for client FIN.
    for (const ws of connections) {
      try { ws.terminate() } catch {}
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => resolve(), 500) // hard cap
      server.close(() => {
        clearTimeout(t)
        resolve()
      })
    })
  })

  async function waitForServerConnection(): Promise<WsServerSocket> {
    if (connections[0]) return connections[0]
    await new Promise<void>((resolve, reject) => {
      const onConnection = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        server.off('connection', onConnection)
        reject(new Error('Timed out waiting for test WebSocket connection'))
      }, 500)
      server.once('connection', onConnection)
    })
    return connections[0]!
  }

  it('keeps the reply owner header across reconnects and separates chats sharing a session', async () => {
    const owners: Array<string | string[] | undefined> = []
    server.on('connection', (_ws, request) => { owners.push(request.headers['x-echoflow-reply-owner']) })
    const bridge = new WsBridge(serverUrl, 'test', 'fixture-token')
    try {
      bridge.connectSession('chat-a', 'shared-session')
      expect(await bridge.waitForOpen('chat-a')).toBe(true)
      connections[0]!.terminate()
      expect(await waitFor(() => owners.length === 2, 2_000)).toBe(true)
      bridge.connectSession('chat-b', 'shared-session')
      expect(await bridge.waitForOpen('chat-b')).toBe(true)
      expect(typeof owners[0]).toBe('string')
      expect(owners[1]).toBe(owners[0])
      expect(typeof owners[2]).toBe('string')
      expect(owners[2]).not.toBe(owners[0])
    } finally { bridge.destroy() }
  })

  it.each(['peer', 'failed', 'legacy'])('reconciles a busy chat after a filtered /clear terminal (%s)', async origin => {
    const bridge = new WsBridge(serverUrl, 'test', '')
    const received: string[] = []
    const sent: Array<{ type: string; clearRequestId?: string }> = []
    try {
      bridge.connectSession('chat', 'session')
      bridge.onServerMessage('chat', msg => { received.push(msg.type) })
      expect(await bridge.waitForOpen('chat')).toBe(true)
      const socket = await waitForServerConnection()
      socket.on('message', raw => sent.push(JSON.parse(raw.toString())))
      socket.send(JSON.stringify({
        type: 'connected', sessionId: 'session', stopTurnId: 'old', clearReceipts: origin !== 'legacy',
      }))
      expect(await waitFor(() => bridge.getStopTurnId('chat') === 'old')).toBe(true)

      const clear = origin === 'peer' ? undefined : bridge.sendClear('chat', {}, 1000)
      if (clear) expect(await waitFor(() => sent.length === 1)).toBe(true)
      if (origin === 'failed') {
        socket.send(JSON.stringify({
          type: 'error', code: 'SESSION_CLEAR_FAILED', message: 'disk full', clearRequestId: sent[0]!.clearRequestId,
        }))
        socket.send(JSON.stringify({ type: 'status', state: 'idle' }))
        expect(await clear).toBe('failed')
      } else {
        socket.send(JSON.stringify({ type: 'system_notification', subtype: 'session_cleared' }))
        socket.send(JSON.stringify({ type: 'message_complete' }))
        if (clear) expect(await clear).toBe('unconfirmed')
      }

      expect(await waitFor(() => sent.at(-1)?.type === 'sync_state')).toBe(true)
      expect(sent.map(msg => msg.type)).toEqual(clear ? ['user_message', 'sync_state'] : ['sync_state'])
      expect(received).toEqual(['connected'])
      expect(bridge.getStopTurnId('chat')).toBe('old')
      // Another input can already own the session by the time the host replies.
      const next = origin === 'peer' ? 'next' : null
      socket.send(JSON.stringify({ type: 'session_state', turnState: next ? 'running' : 'idle', stopTurnId: next }))
      expect(await waitFor(() => bridge.getStopTurnId('chat') === next)).toBe(true)
    } finally { bridge.destroy() }
  })

  it('keeps bridge and helper pending projections aligned through partial snapshots and sends', async () => {
    let now = 0
    const bridge = new WsBridge(serverUrl, 'test', 'fixture-token', { now: () => now, idleReleaseMs: 10 })
    const pending = new Map<string, Set<string>>()
    const runtime = { state: 'permission_pending' as const, pendingPermissionCount: 0 }
    const received: string[] = []
    try {
      bridge.connectSession('approval', 'approval-session')
      bridge.onServerMessage('approval', msg => {
        received.push(msg.type)
        if (msg.type === 'permission_request') pending.set('approval', new Set([msg.requestId]))
        syncImPermissionState('approval', msg, runtime, pending)
      })
      expect(await bridge.waitForOpen('approval')).toBe(true)
      const socket = await waitForServerConnection()
      for (const message of [
        { type: 'permission_request', requestId: 'r', toolName: 'Read', input: {} },
        { type: 'computer_use_permission_request', requestId: 'cu', request: {} },
        { type: 'permission_requests_snapshot', computerUseRequestIds: [], turnActive: false },
        { type: 'permission_requests_snapshot', toolRequestIds: [1], turnActive: false },
      ]) socket.send(JSON.stringify(message))
      expect(await waitFor(() => received.length >= 3)).toBe(true)
      expect([...pending.get('approval')!]).toEqual(['r'])
      now = 20
      expect(bridge.releaseIdleSessions()).toEqual([])
      expect(bridge.sendPermissionResponse('approval', 'r', true)).toBe(true)
      now = 40
      expect(bridge.releaseIdleSessions()).toEqual([])
      socket.send(JSON.stringify({ type: 'permission_requests_snapshot', toolRequestIds: [], computerUseRequestIds: [], turnActive: false }))
      expect(await waitFor(() => !pending.has('approval'))).toBe(true)
      now = 60
      expect(bridge.releaseIdleSessions()).toEqual(['approval'])
    } finally { bridge.destroy() }
  })

  it('requests state only from the bound owner without resending a permission decision', async () => {
    const bridge = new WsBridge(serverUrl, 'test', 'fixture-token')
    try {
      expect(bridge.requestSyncState('missing')).toBe(false)
      bridge.connectSession('approval', 'original-owner')
      expect(await bridge.waitForOpen('approval')).toBe(true)
      const socket = await waitForServerConnection()
      const messages: unknown[] = []
      socket.on('message', raw => messages.push(JSON.parse(raw.toString())))
      expect(bridge.requestSyncState('approval')).toBe(true)
      expect(await waitFor(() => messages.length === 1)).toBe(true)
      expect(messages).toEqual([{ type: 'sync_state' }])
      expect(bridge.getSessionId('approval')).toBe('original-owner')
      expect(connections).toHaveLength(1)
    } finally { bridge.destroy() }
  })

  it('drops malformed reply routing frames before they can change the output target', async () => {
    const bridge = new WsBridge(serverUrl, 'test', 'fixture-token')
    const received: string[] = []
    try {
      bridge.connectSession('chat', 'session')
      bridge.onServerMessage('chat', msg => { received.push(msg.type) })
      expect(await bridge.waitForOpen('chat')).toBe(true)
      const socket = await waitForServerConnection()
      for (const msg of [
        { type: 'input_committed', messageUuid: 'one', replyAnchor: {} },
        { type: 'input_turn_start', messageUuids: 'one' },
        { type: 'input_turn_snapshot', messageUuids: [3] },
        { type: 'user_message_replay', messageUuid: [], content: 'next' },
        { type: 'error', code: 'CLI_START_FAILED', message: 'failed', replyAnchor: [] },
        { type: 'permission_request', requestId: 'approval', toolName: 'Read', submitting: 'true' },
        { type: 'status', state: 'idle' },
      ]) socket.send(JSON.stringify(msg))
      expect(await waitFor(() => received.includes('status'))).toBe(true)
      expect(received).toEqual(['status'])
    } finally { bridge.destroy() }
  })

  it('transfers only an acquired inbound power lease with the exact user message', async () => {
    const bridge = new WsBridge(serverUrl, 'test', 'fixture-token')
    try {
      bridge.connectSession('lease-chat', 'lease-session')
      expect(await bridge.waitForOpen('lease-chat')).toBe(true)
      const socket = await waitForServerConnection()
      const messages: unknown[] = []
      socket.on('message', raw => messages.push(JSON.parse(raw.toString())))
      expect(bridge.sendUserMessage('lease-chat', 'protected', undefined, 'adapter:message', 'opaque-id')).toBe(true)
      expect(bridge.sendUserMessage('lease-chat', 'legacy')).toBe(true)
      expect(bridge.sendUserMessage('lease-chat', 'main chat', undefined, undefined, null)).toBe(true)
      expect(await waitFor(() => messages.length === 3)).toBe(true)
      expect(messages).toEqual([
        { type: 'user_message', content: 'protected', powerActivityLeaseId: 'adapter:message', replyAnchor: 'opaque-id' },
        { type: 'user_message', content: 'legacy' },
        { type: 'user_message', content: 'main chat', replyAnchor: null },
      ])
    } finally {
      bridge.destroy()
    }
  })

  it('hands off a legacy queued message using its async activity context', async () => {
    const bridge = new WsBridge(serverUrl, 'test', 'fixture-token')
    const acquired: string[] = []
    const released: string[] = []
    const leaseClient = {
      acquirePowerActivityLease: async (id: string) => { acquired.push(id); return true },
      releasePowerActivityLease: async (id: string) => { released.push(id) },
    }
    try {
      bridge.connectSession('legacy-chat', 'legacy-session')
      expect(await bridge.waitForOpen('legacy-chat')).toBe(true)
      const socket = await waitForServerConnection()
      const messages: Array<{ powerActivityLeaseId?: string }> = []
      socket.on('message', raw => messages.push(JSON.parse(raw.toString())))
      await enqueueInboundPowerActivity(leaseClient, 'legacy-chat', async () => {
        await Promise.resolve()
        expect(bridge.sendUserMessage('legacy-chat', 'after attachment download')).toBe(true)
      })
      expect(await waitFor(() => messages.length === 1)).toBe(true)
      expect(messages[0]?.powerActivityLeaseId).toBe(acquired[0])
      expect(acquired).toHaveLength(1)
      expect(released).toEqual([])
    } finally {
      bridge.destroy()
    }
  })

  it('authenticates websocket connections with the desktop local access token', async () => {
    let requestUrl = ''
    server.once('connection', (_ws, request) => {
      requestUrl = request.url || ''
    })
    const bridge = new WsBridge(serverUrl, 'test', 'adapter secret/with spaces')

    bridge.connectSession('chat-auth', 'sess-auth')
    expect(await bridge.waitForOpen('chat-auth')).toBe(true)
    await waitForServerConnection()

    expect(new URL(requestUrl, serverUrl).searchParams.get('token'))
      .toBe('adapter secret/with spaces')
    bridge.destroy()
  })

  it('processes handler calls in strict FIFO order per chatId', async () => {
    const bridge = new WsBridge(serverUrl, 'test')
    const events: string[] = []

    // The handler simulates an async side effect that takes varying time.
    // If handlers ran concurrently, fast msgs could finish before slow ones,
    // producing an out-of-order `events` array.
    bridge.onServerMessage('chat-1', async (msg: any) => {
      const tag = msg.tag as string
      const delay = msg.delay as number
      events.push(`start:${tag}`)
      await new Promise((r) => setTimeout(r, delay))
      events.push(`end:${tag}`)
    })

    bridge.connectSession('chat-1', 'sess-1')
    const ok = await bridge.waitForOpen('chat-1')
    expect(ok).toBe(true)
    const serverWs = await waitForServerConnection()

    // Blast three messages back-to-back. msg1 is slow, msg2/msg3 are fast.
    // With serialization: start:1, end:1, start:2, end:2, start:3, end:3
    // Without serialization: start:1, start:2, start:3, end:2, end:3, end:1
    serverWs.send(JSON.stringify({ type: 'content_delta', text: '1', tag: '1', delay: 40 }))
    serverWs.send(JSON.stringify({ type: 'content_delta', text: '2', tag: '2', delay: 5 }))
    serverWs.send(JSON.stringify({ type: 'content_delta', text: '3', tag: '3', delay: 5 }))

    // Wait long enough for all three handlers to run serially
    await new Promise((r) => setTimeout(r, 200))

    expect(events).toEqual([
      'start:1', 'end:1',
      'start:2', 'end:2',
      'start:3', 'end:3',
    ])

    bridge.destroy()
  })

  it('handler error does not break the chain (subsequent messages still run)', async () => {
    const bridge = new WsBridge(serverUrl, 'test')
    const events: string[] = []

    bridge.onServerMessage('chat-err', async (msg: any) => {
      if (msg.throw) {
        events.push('throwing')
        throw new Error('boom')
      }
      events.push(`ok:${msg.tag}`)
    })

    bridge.connectSession('chat-err', 'sess-err')
    await bridge.waitForOpen('chat-err')
    const serverWs = await waitForServerConnection()

    serverWs.send(JSON.stringify({ type: 'content_delta', text: 'throw', throw: true }))
    serverWs.send(JSON.stringify({ type: 'content_delta', text: 'after', tag: 'after' }))

    await new Promise((r) => setTimeout(r, 80))

    expect(events).toEqual(['throwing', 'ok:after'])

    bridge.destroy()
  })

  it('forgets a chat when the server closes the session normally', async () => {
    const bridge = new WsBridge(serverUrl, 'test')
    bridge.onServerMessage('chat-deleted', () => {})
    bridge.connectSession('chat-deleted', 'sess-deleted')
    await bridge.waitForOpen('chat-deleted')

    const serverWs = await waitForServerConnection()
    serverWs.close(1000, 'session deleted')

    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(bridge.hasSession('chat-deleted')).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    expect(connections).toHaveLength(1)

    bridge.destroy()
  })

  it('resetSession clears the handler chain', async () => {
    const bridge = new WsBridge(serverUrl, 'test')
    bridge.onServerMessage('chat-reset', () => {})
    bridge.connectSession('chat-reset', 'sess-reset')
    await bridge.waitForOpen('chat-reset')
    const staleSession = (bridge as any).sessions.get('chat-reset')
    expect(staleSession.ws.listenerCount('message')).toBeGreaterThan(0)

    bridge.resetSession('chat-reset')
    expect(bridge.hasSession('chat-reset')).toBe(false)
    expect(staleSession.ws.listenerCount('message')).toBe(0)
    await new Promise<void>((resolve) => {
      if (staleSession.ws.readyState === staleSession.ws.CLOSED) {
        resolve()
        return
      }
      staleSession.ws.once('close', () => resolve())
    })
    expect(staleSession.ws.listenerCount('close')).toBe(0)
    expect(staleSession.ws.listenerCount('error')).toBe(0)

    bridge.destroy()
  })

  it('drops old permission and status messages already queued when a session is replaced', async () => {
    const bridge = new WsBridge(serverUrl, 'test', '')
    const events: string[] = []
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const firstStarted = new Promise<void>((resolve) => { started = resolve })
    try {
      bridge.onServerMessage('chat-queued', async (message) => {
        if (message.tag === 'first') {
          started()
          await gate
        }
        events.push(message.tag)
      })
      bridge.connectSession('chat-queued', 'old')
      expect(await bridge.waitForOpen('chat-queued')).toBe(true)
      const oldServerSocket = await waitForServerConnection()
      oldServerSocket.send(JSON.stringify({ type: 'message_complete', tag: 'first' }))
      await firstStarted

      const oldClientSocket = (bridge as any).sessions.get('chat-queued').ws
      let received = 0
      const queued = new Promise<void>((resolve) => {
        oldClientSocket.on('message', () => {
          received++
          if (received === 2) resolve()
        })
      })
      oldServerSocket.send(JSON.stringify({ type: 'permission_request', requestId: 'old-request', toolName: 'Read', input: {}, tag: 'old-permission' }))
      oldServerSocket.send(JSON.stringify({ type: 'status', tag: 'old-status' }))
      await queued
      const oldChain = (bridge as any).handlerChains.get('chat-queued') as Promise<void>

      bridge.resetSession('chat-queued')
      bridge.onServerMessage('chat-queued', (message) => { events.push(message.tag) })
      bridge.connectSession('chat-queued', 'selected')
      expect(await bridge.waitForOpen('chat-queued')).toBe(true)
      connections[1]!.send(JSON.stringify({ type: 'status', tag: 'selected-status' }))
      expect(await waitFor(() => events.includes('selected-status'))).toBe(true)
      release()
      await oldChain

      // An already-running callback may complete; its queued successors must
      // not restore old permissions or overwrite the selected session state.
      expect(events).toEqual(['selected-status', 'first'])
    } finally {
      release()
      bridge.destroy()
    }
  })

  it.each([true, false])('waits for a delayed history snapshot (active=%s) before accepting another selection', async active => {
    const bridge = new WsBridge(serverUrl, 'test', '')
    const runtime: Parameters<typeof syncImPermissionState>[2] = { state: 'idle', pendingPermissionCount: 0 }
    const sent: string[] = []
    const saved: string[] = []
    const select = (id: string) => restoreSelectedSession({
      bridge,
      httpClient: { sessionExists: async () => true },
      sessionStore: { get: () => null, set(_chat, id) { saved.push(id) }, delete() {} },
      clearTransientState() { runtime.state = 'idle' },
      onServerMessage(chat, message) {
        syncImPermissionState(chat, message, runtime, new Map())
        if (message.type === 'message_complete') runtime.state = 'idle'
      },
      isBusy: () => runtime.state !== 'idle',
    }, 'history', { id, title: id, workDir: '/fixture' })
    try {
      const restoring = select('selected')
      const socket = await waitForServerConnection()
      socket.on('message', raw => sent.push(JSON.parse(raw.toString()).type))
      socket.send(JSON.stringify({ type: 'connected', sessionId: 'selected' }))
      expect(await bridge.waitForOpen('history')).toBe(true)
      await new Promise<void>(resolve => setImmediate(() => resolve()))
      expect(saved).toEqual([])
      socket.send(JSON.stringify({ type: 'permission_requests_snapshot', turnActive: active, toolRequestIds: [] }))
      expect((await restoring).ok).toBe(true)
      expect(runtime.state).toBe(active ? 'thinking' : 'idle')
      if (!active) {
        expect(bridge.sendUserMessage('history', 'Continue')).toBe(true)
        runtime.state = 'thinking'
        expect(await waitFor(() => sent.length > 0)).toBe(true)
      }
      expect((await select('other')).ok).toBe(false)
      expect(saved).toEqual(['selected'])
      expect(sent).toEqual(active ? [] : ['user_message'])
      socket.send(JSON.stringify({ type: 'message_complete' }))
      expect(await waitFor(() => runtime.state === 'idle')).toBe(true)
    } finally { bridge.destroy() }
  })

  it.each([true, false])('allows snapshot-free legacy servers but rejects incomplete current state (legacy=%s)', async legacy => {
    const bridge = new WsBridge(serverUrl, 'test', '')
    const sent: string[] = []
    server.once('connection', socket => {
      socket.on('message', raw => sent.push(raw.toString()))
      socket.send(JSON.stringify({ type: 'connected', sessionId: 'selected', ...(!legacy && { stopTurnId: null }) }))
      if (!legacy) socket.send(JSON.stringify({ type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: [null] }))
    })
    try {
      const result = await restoreSelectedSession({
        bridge,
        httpClient: { sessionExists: async () => true },
        sessionStore: { get: () => null, set() {}, delete() {} },
        clearTransientState() {},
        onServerMessage() {},
      }, 'legacy', { id: 'selected', title: 'Selected', workDir: '/fixture' })
      expect(result.ok).toBe(legacy)
      expect(bridge.getSessionId('legacy')).toBe(legacy ? 'selected' : null)
      expect(sent).toEqual([])
    } finally { bridge.destroy() }
  }, 1500)

  it.each(['selected', 'replacement'])('does not overwrite a newer connection to %s while waiting for the initial snapshot', async replacement => {
    const bridge = new WsBridge(serverUrl, 'test', '')
    const saved: string[] = []
    try {
      const restoring = restoreSelectedSession({
        bridge,
        httpClient: { sessionExists: async () => true },
        sessionStore: { get: () => null, set(_chat, id) { saved.push(id) }, delete() {} },
        clearTransientState() {},
        onServerMessage() {},
      }, 'replaced', { id: 'selected', title: 'Selected', workDir: '/fixture' })
      await waitForServerConnection()
      expect(await bridge.waitForOpen('replaced')).toBe(true)
      bridge.resetSession('replaced')
      bridge.connectSession('replaced', replacement)
      expect(await bridge.waitForOpen('replaced')).toBe(true)
      expect((await restoring).ok).toBe(false)
      expect(saved).toEqual([])
      expect(bridge.getSessionId('replaced')).toBe(replacement)
    } finally { bridge.destroy() }
  })

  it('discards buffered events if the selected socket is replaced during presentation', async () => {
    const bridge = new WsBridge(serverUrl, 'test', '')
    const events: string[] = []
    server.once('connection', socket => {
      socket.send(JSON.stringify({ type: 'connected', sessionId: 'original' }))
      socket.send(JSON.stringify({ type: 'permission_requests_snapshot', turnActive: true }))
    })
    try {
      const result = await restoreSelectedSession({
        bridge,
        httpClient: { sessionExists: async () => true },
        sessionStore: { get: () => null, set() {}, delete() {} },
        clearTransientState() {},
        async onServerMessage(chatId, message) {
          events.push(message.type)
          if (message.type === 'connected') {
            bridge.resetSession(chatId)
            bridge.connectSession(chatId, 'next')
            await bridge.waitForOpen(chatId)
          }
        },
      }, 'rotated', { id: 'original', title: 'Original', workDir: '/fixture' })
      expect(events).toEqual(['connected'])
      expect(bridge.isSessionOpen('rotated', 'next')).toBe(true)
      expect(result.ok).toBe(false)
    } finally { bridge.destroy() }
  })

  it('delivers immediate connection state after history restoration replaces its buffering handler', async () => {
    server.once('connection', (socket) => {
      socket.send(JSON.stringify({ type: 'status', state: 'permission_pending' }))
      socket.send(JSON.stringify({ type: 'permission_request', requestId: 'selected-permission', toolName: 'Read', input: {} }))
    })
    const bridge = new WsBridge(serverUrl, 'test', '')
    const events: string[] = []
    let savedId: string | undefined
    try {
      const result = await restoreSelectedSession({
        bridge,
        httpClient: { sessionExists: async () => true },
        sessionStore: { get: () => null, set(_chatId, id) { savedId = id }, delete() {} },
        clearTransientState() { events.push('clear') },
        onServerMessage(_chatId, message) { events.push(message.type) },
      }, 'chat-immediate', { id: 'selected', title: 'Selected session', workDir: '/fixture/project' })
      expect(result.ok).toBe(true)
      expect(savedId).toBe('selected')
      expect(await waitFor(() => events.length === 3)).toBe(true)
      expect(events).toEqual(['clear', 'status', 'permission_request'])
    } finally {
      bridge.destroy()
    }
  })

  it('does not dispatch stale messages from a socket reset before reconnect', async () => {
    const bridge = new WsBridge(serverUrl, 'test')
    const events: string[] = []

    bridge.onServerMessage('chat-resume', (msg: any) => {
      events.push(String(msg.tag))
    })
    bridge.connectSession('chat-resume', 'sess-old')
    expect(await bridge.waitForOpen('chat-resume')).toBe(true)
    const oldServerWs = await waitForServerConnection()

    bridge.resetSession('chat-resume')
    bridge.onServerMessage('chat-resume', (msg: any) => {
      events.push(String(msg.tag))
    })
    bridge.connectSession('chat-resume', 'sess-new')
    expect(await bridge.waitForOpen('chat-resume')).toBe(true)
    const newServerWs = connections[1]!

    oldServerWs.send(JSON.stringify({ type: 'content_delta', text: 'old', tag: 'stale-old' }))
    newServerWs.send(JSON.stringify({ type: 'content_delta', text: 'new', tag: 'fresh-new' }))

    await new Promise((resolve) => setTimeout(resolve, 80))

    expect(events).toEqual(['fresh-new'])

    bridge.destroy()
  })
})

// Issue #1485: an IM chat's socket keeps its session's CLI and MCP servers
// alive on the desktop host. A chat quiet for long enough lets them go; its
// next message reconnects through restoreStoredSessionBinding.
describe('WsBridge: idle release', () => {
  const IDLE_MS = 1_000
  let server: WebSocketServer
  let serverUrl: string
  let connections: WsServerSocket[]
  let closeCodes: number[]
  let now: number
  let bridge: WsBridge

  beforeEach(async () => {
    connections = []
    closeCodes = []
    now = 0
    server = new WebSocketServer({ port: 0 })
    server.on('connection', (ws) => {
      connections.push(ws)
      ws.on('close', (code) => closeCodes.push(code))
    })
    await new Promise<void>((resolve) => server.on('listening', () => resolve()))
    serverUrl = `ws://127.0.0.1:${(server.address() as { port: number }).port}`
    bridge = new WsBridge(serverUrl, 'test', undefined, { idleReleaseMs: IDLE_MS, now: () => now })
  })

  afterEach(async () => {
    bridge.destroy()
    for (const ws of connections) {
      try { ws.terminate() } catch {}
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => resolve(), 500)
      server.close(() => {
        clearTimeout(t)
        resolve()
      })
    })
  })

  const cliRun = (state: 'running' | 'idle') => ({
    type: 'system_notification',
    subtype: 'session_state_changed',
    data: { type: 'system', subtype: 'session_state_changed', state },
  })

  /** Opens a chat and returns a way to push server frames it has seen. */
  async function openChat(chatId: string, sessionId: string) {
    const received: string[] = []
    bridge.onServerMessage(chatId, (msg) => { received.push(msg.type) })
    bridge.connectSession(chatId, sessionId)
    expect(await bridge.waitForOpen(chatId)).toBe(true)
    expect(await waitFor(() => connections.length > 0)).toBe(true)
    const serverWs = connections[connections.length - 1]!
    const say = async (...messages: object[]) => {
      const before = received.length
      for (const message of messages) serverWs.send(JSON.stringify(message))
      expect(await waitFor(() => received.length === before + messages.length)).toBe(true)
    }
    return { say }
  }

  function restore(chatId: string, sessionId: string) {
    return restoreStoredSessionBinding({
      chatId,
      bridge,
      sessionStore: { get: () => ({ sessionId, workDir: '/tmp/im-chat' }), delete: () => {} } as any,
      httpClient: { sessionExists: async () => true },
      onServerMessage: () => {},
      logPrefix: '[test]',
    })
  }

  it.each(['RUNTIME_BUSY', 'RUNTIME_GUIDE_UNSUPPORTED'])('keeps the active turn after %s', async code => {
    const chat = await openChat('busy', 'session')
    expect(bridge.sendUserMessage('busy', 'first')).toBe(true)
    await chat.say({ type: 'status', state: 'streaming' })
    expect(bridge.sendUserMessage('busy', 'second')).toBe(true)
    await chat.say({ type: 'error', code, message: 'busy' })
    now += IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual([])
    await chat.say({ type: 'message_complete' })
    now += IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual(['busy'])
  })

  it('closes a quiet chat, and its next message reconnects the same session', async () => {
    const chat = await openChat('chat-quiet', 'sess-quiet')
    expect(bridge.sendUserMessage('chat-quiet', 'hello')).toBe(true)
    await chat.say(cliRun('running'), { type: 'status', state: 'thinking' }, { type: 'message_complete' }, cliRun('idle'))

    now = IDLE_MS - 1
    expect(bridge.releaseIdleSessions()).toEqual([])
    now = IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual(['chat-quiet'])
    expect(bridge.hasSession('chat-quiet')).toBe(false)
    expect(await waitFor(() => closeCodes.length === 1)).toBe(true)
    expect(closeCodes).toEqual([1000])

    const restored = await restore('chat-quiet', 'sess-quiet')
    expect(restored.status).toBe('restored')
    expect(bridge.isSessionOpen('chat-quiet', 'sess-quiet')).toBe(true)
    expect(connections).toHaveLength(2)
  })

  it('keeps a missing approval category and same-id Computer Use request through bridge and helper', async () => {
    const runtime = { state: 'permission_pending' as const, pendingPermissionCount: 1 }
    const pending = new Map([['partial', new Set(['same'])]])
    const chat = await openChat('partial', 'partial-session')
    bridge.onServerMessage('partial', msg => { syncImPermissionState('partial', msg, runtime, pending) })
    const socket = connections[connections.length - 1]!
    const send = async (message: object) => {
      socket.send(JSON.stringify(message))
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    await send({ type: 'permission_request', requestId: 'same', toolName: 'Bash', input: {} })
    await send({ type: 'computer_use_permission_request', requestId: 'same', request: {} })
    await send({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false })
    expect(pending.has('partial')).toBe(false)
    now = 10 * IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual([])
    await send({ type: 'permission_resolved', permissionType: 'tool', requestId: 'same' })
    now += IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual([])
    await send({ type: 'permission_requests_snapshot', computerUseRequestIds: [], turnActive: false })
    now += IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual(['partial'])
  })

  it('keeps a chat whose CLI still works on background tasks', async () => {
    const chat = await openChat('chat-background', 'sess-background')
    await chat.say(cliRun('running'), { type: 'message_complete' })

    now = 10 * IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual([])

    // The task's result arrives, the CLI replies about it and goes idle.
    await chat.say({ type: 'message_complete' }, cliRun('idle'))
    now += IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual(['chat-background'])
  })

  it('keeps a chat that waits on an approval until it is answered', async () => {
    const chat = await openChat('chat-approval', 'sess-approval')
    expect(bridge.sendUserMessage('chat-approval', 'push it')).toBe(true)
    await chat.say({ type: 'permission_request', requestId: 'req-1', toolName: 'Bash' })

    now = 10 * IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual([])

    expect(bridge.sendPermissionResponse('chat-approval', 'req-1', true)).toBe(true)
    await chat.say({ type: 'message_complete' })
    now += IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual([])
    await chat.say({ type: 'permission_resolved', requestId: 'req-1', permissionType: 'tool' })
    now += IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual(['chat-approval'])
  })

  it('keeps a chat with an approval waiting even without a turn of its own', async () => {
    // A team member's request reaches the user through the lead's socket.
    const chat = await openChat('chat-lead', 'sess-lead')
    await chat.say({ type: 'permission_requests_snapshot', toolRequestIds: ['member-req'], computerUseRequestIds: [], turnActive: false })

    now = 10 * IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual([])

    await chat.say({ type: 'permission_resolved', requestId: 'member-req', permissionType: 'tool' })
    now += IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual(['chat-lead'])
  })

  it('disconnects a half-open socket and restores the same binding without replaying the accepted message', async () => {
    bridge.destroy()
    bridge = new WsBridge(serverUrl, 'wechat', undefined, { heartbeatIntervalMs: 15, heartbeatTimeoutMs: 70 })
    await openChat('stalled', 'session')
    const frames: string[] = []
    connections[0]!.on('message', data => frames.push(JSON.parse(data.toString()).type))
    expect(bridge.sendUserMessage('stalled', 'one')).toBe(true)
    expect(await waitFor(() => !bridge.isSessionOpen('stalled'))).toBe(true)
    expect(bridge.getSessionId('stalled')).toBe('session')
    expect(await waitFor(() => bridge.isSessionOpen('stalled'), 1800)).toBe(true)
    expect(frames.filter(type => type === 'user_message')).toHaveLength(1)
    expect(connections).toHaveLength(2)
  })

  it('sweeps on its heartbeat without anyone asking', async () => {
    bridge.destroy()
    bridge = new WsBridge(serverUrl, 'test', undefined, { idleReleaseMs: 50, heartbeatIntervalMs: 20 })
    await openChat('chat-swept', 'sess-swept')

    expect(await waitFor(() => !bridge.hasSession('chat-swept'), 2_000)).toBe(true)
    expect(await waitFor(() => closeCodes.length === 1)).toBe(true)
    expect(closeCodes).toEqual([1000])
  })

  it('keeps a local send across the opening idle snapshot but honors the next sync', async () => {
    await openChat('late', 'history')
    const runtime: Parameters<typeof syncImPermissionState>[2] = { state: 'thinking', pendingPermissionCount: 0 }
    let snapshots = 0
    const pending = new Map<string, Set<string>>()
    bridge.onServerMessage('late', msg => {
      syncImPermissionState('late', msg, runtime, pending)
      snapshots++
    })
    expect(bridge.sendUserMessage('late', 'Continue')).toBe(true)
    const socket = connections[0]!
    pending.set('late', new Set(['old-approval']))
    const idle = JSON.stringify({ type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: [] })
    socket.send(idle)
    expect(await waitFor(() => snapshots === 1)).toBe(true)
    expect(runtime.state).toBe('thinking')
    expect(pending.has('late')).toBe(false)
    now += IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual([])
    socket.send(idle)
    expect(await waitFor(() => snapshots === 2)).toBe(true)
    expect(runtime.state).toBe('idle')
    now += IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual(['late'])
  })

  it('keeps a chat with a turn in progress', async () => {
    const chat = await openChat('chat-busy', 'sess-busy')
    expect(bridge.sendUserMessage('chat-busy', 'refactor this')).toBe(true)
    await chat.say({ type: 'status', state: 'thinking' })

    now = 10 * IDLE_MS
    expect(bridge.releaseIdleSessions()).toEqual([])
  })

  it('counts traffic either way, and a restore about to send, as activity', async () => {
    const chat = await openChat('chat-active', 'sess-active')
    now = IDLE_MS - 100
    await chat.say({ type: 'session_title_updated', title: 'Mirrored desktop work' })
    now = IDLE_MS + 100
    expect(bridge.releaseIdleSessions()).toEqual([])

    now = 2 * IDLE_MS - 100
    expect((await restore('chat-active', 'sess-active')).status).toBe('restored')
    now = 2 * IDLE_MS + 100
    expect(bridge.releaseIdleSessions()).toEqual([])
    expect(connections).toHaveLength(1)
  })
})
