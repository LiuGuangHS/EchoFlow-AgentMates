import { isClientMessageId, isCliInputRefusal, isStopError, type ClientMessage, type ServerMessage } from '../types/chat'
import { getPhoneTransport, type SessionSocket } from '../lib/phoneWorkspace'
import { getAuthToken, getBaseUrl } from './client'
import { isTouchH5Document } from '../lib/touchH5'

type MessageHandler = (msg: ServerMessage) => void
export type WebSocketConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected'
type ConnectionStateHandler = (state: WebSocketConnectionState) => void

const HEARTBEAT_INTERVAL_MS = 30_000
const HEARTBEAT_TIMEOUT_MS = 10_000
const STOP_RECEIPT_TIMEOUT_MS = 15_000
const DISCONNECT_TIMEOUT_MS = 2_000
const INITIAL_OPEN_TIMEOUT_MS = 12_000

type PendingClose = {
  signal?: Promise<boolean>
  finish?: (confirmed: boolean) => void
}

type Connection = {
  ws: SessionSocket
  handlers: Set<MessageHandler>
  stateHandlers: Set<ConnectionStateHandler>
  state: WebSocketConnectionState
  reconnectTimer: ReturnType<typeof setTimeout> | null
  reconnectAttempt: number
  awaitingReconnectSync: boolean
  checkingReachability: boolean
  supportsTargetedStop: boolean
  supportsTeamStopApproval: boolean
  stopTimeout?: ReturnType<typeof setTimeout>
  pingInterval: ReturnType<typeof setInterval> | null
  pongTimeout: ReturnType<typeof setTimeout> | null
  intentionalClose: boolean
  pendingMessages: ClientMessage[]
}

function isValidControlMessage(message: ServerMessage): boolean {
  const ids = (value: unknown) => value === undefined || (Array.isArray(value) && value.every(id => typeof id === 'string' && id.length > 0))
  if ('rejectedInputAttemptIds' in message && message.rejectedInputAttemptIds !== undefined) {
    if (!Array.isArray(message.rejectedInputAttemptIds) || !message.rejectedInputAttemptIds.every(isClientMessageId)) return false
    if (message.type !== 'permission_request' && (message.permissionType !== 'tool' || message.approvalOutcome !== 'rejected')) return false
  }
  if ('requestInstanceId' in message && message.requestInstanceId !== undefined) {
    if (typeof message.requestInstanceId !== 'string' || !message.requestInstanceId.trim()) return false
    if (message.type !== 'permission_request' && (message.permissionType !== 'tool' || !message.requestId)) return false
  }
  switch (message.type) {
    case 'input_turn_start':
    case 'input_turn_snapshot':
      return Array.isArray(message.messageUuids) && ids(message.messageUuids)
    case 'status':
      return message.clientMessageId === undefined || (message.state === 'thinking' &&
        isClientMessageId(message.clientMessageId) &&
        typeof message.stopTurnId === 'string' && message.stopTurnId.length > 0)
    case 'session_state':
      return (message.turnState === 'running' || message.turnState === 'idle') && ids(message.activeBackgroundTaskIds)
    case 'permission_requests_snapshot':
      return ids(message.toolRequestIds) && ids(message.computerUseRequestIds) && typeof message.turnActive === 'boolean'
    case 'permission_request':
      return typeof message.requestId === 'string' && message.requestId.length > 0 && typeof message.toolName === 'string' &&
        (message.submitting === undefined || typeof message.submitting === 'boolean') &&
        (message.autoAnswerDeadline === undefined || message.autoAnswerDeadline === null || (typeof message.autoAnswerDeadline === 'number' && Number.isFinite(message.autoAnswerDeadline)))
    case 'computer_use_permission_request':
      return typeof message.requestId === 'string' && message.requestId.length > 0 && !!message.request && typeof message.request === 'object'
    case 'permission_resolved':
      return typeof message.requestId === 'string' && message.requestId.length > 0 &&
        (message.permissionType === 'tool' || message.permissionType === 'computer_use') &&
        (message.allowed === undefined || typeof message.allowed === 'boolean')
    case 'error':
      if (message.clientMessageId !== undefined) return isCliInputRefusal(message)
      return typeof message.message === 'string' && typeof message.code === 'string' &&
        (message.inputAttemptId === undefined || (isClientMessageId(message.inputAttemptId) && message.approvalOutcome !== undefined)) &&
        (message.requestId === undefined || (typeof message.requestId === 'string' && message.requestId.length > 0 &&
          (message.permissionType === 'tool' || message.permissionType === 'computer_use'))) &&
        (message.approvalOutcome === undefined || (message.requestId !== undefined &&
          (message.approvalOutcome === 'rejected' || message.approvalOutcome === 'uncertain')))
    default:
      return true
  }
}

class WebSocketManager {
  private connections = new Map<string, Connection>()
  private closing = new Map<string, PendingClose>()

  // Only placeholder cleanup waits. A live or reconnecting socket vetoes it.
  getDisconnectSignal(sessionId: string): boolean | Promise<boolean> {
    if (this.connections.has(sessionId)) return false
    const pending = this.closing.get(sessionId)
    if (!pending) return true

    // Timeout ends this wait, but only the socket's close event confirms closure.
    pending.signal ??= new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), DISCONNECT_TIMEOUT_MS)
      pending.finish = confirmed => {
        clearTimeout(timer)
        resolve(confirmed)
      }
    })
    return pending.signal
  }

  isConnected(sessionId: string): boolean {
    const conn = this.connections.get(sessionId)
    return conn?.ws.readyState === WebSocket.OPEN
  }

  isSynchronized(sessionId: string): boolean {
    const conn = this.connections.get(sessionId)
    return conn?.state === 'connected' && !conn.awaitingReconnectSync && !conn.checkingReachability &&
      conn.ws.readyState === WebSocket.OPEN
  }

  // Only the socket opened for this click may accept the first turn.
  // Reconnects inherit the subscribers and offline queue, but not this wait.
  async waitForInitialOpen(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    const conn = this.connections.get(sessionId)
    if (!conn || signal?.aborted) return false
    if (conn.state === 'connecting') {
      const opened = await new Promise<boolean>(resolve => {
        const finish = (ready: boolean) => {
          clearTimeout(timer)
          conn.stateHandlers.delete(onChange)
          signal?.removeEventListener('abort', cancel)
          resolve(ready)
        }
        const onChange: ConnectionStateHandler = state => finish(state === 'connected')
        const cancel = () => finish(false)
        const timer = setTimeout(cancel, INITIAL_OPEN_TIMEOUT_MS)
        conn.stateHandlers.add(onChange)
        signal?.addEventListener('abort', cancel)
      })
      if (!opened) return false
    }
    return !signal?.aborted && this.connections.get(sessionId) === conn && this.isSynchronized(sessionId)
  }

  // A first prompt can be buffered before the handshake. Only request
  // directed replies on connections with a receiver for them.
  createClientMessageId(sessionId: string): string | undefined {
    if (this.connections.get(sessionId)?.handlers.size) {
      return crypto.getRandomValues(new Uint32Array(4)).join('-')
    }
  }

  isQueuedInput(sessionId: string, clientMessageId: string): boolean {
    return this.connections.get(sessionId)?.pendingMessages.some(message =>
      message.type === 'user_message' && message.clientMessageId === clientMessageId) ?? false
  }

  getConnectedSessionIds(): string[] {
    return [...this.connections.keys()]
  }

  connect(sessionId: string) {
    const existing = this.connections.get(sessionId)
    if (
      existing &&
      !existing.intentionalClose &&
      (
        existing.ws.readyState === WebSocket.OPEN ||
        existing.ws.readyState === WebSocket.CONNECTING ||
        existing.reconnectTimer !== null
      )
    ) {
      return
    }

    const ws: SessionSocket = getPhoneTransport()?.connect(sessionId) ?? new WebSocket(buildSessionWebSocketUrl(sessionId))

    const conn: Connection = {
      ws,
      handlers: existing?.handlers ?? new Set(),
      stateHandlers: existing?.stateHandlers ?? new Set(),
      state: existing && existing.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
      reconnectTimer: null,
      reconnectAttempt: existing?.reconnectAttempt ?? 0,
      awaitingReconnectSync: false,
      checkingReachability: false,
      supportsTargetedStop: false,
      supportsTeamStopApproval: false,
      pingInterval: null,
      pongTimeout: null,
      intentionalClose: false,
      pendingMessages: existing?.pendingMessages ?? [],
    }
    this.closing.get(sessionId)?.finish?.(false)
    this.closing.delete(sessionId)
    this.connections.set(sessionId, conn)
    this.emitConnectionState(conn, conn.state)

    ws.onopen = () => {
      if (conn.intentionalClose || this.connections.get(sessionId) !== conn) return
      const isReconnect = conn.reconnectAttempt > 0
      conn.awaitingReconnectSync = isReconnect
      conn.reconnectAttempt = 0
      this.emitConnectionState(conn, 'connected')
      this.startPingLoop(sessionId, conn)
      while (conn.pendingMessages.length > 0) {
        const msg = conn.pendingMessages.shift()!
        ws.send(JSON.stringify(msg))
      }
      // Ask for authoritative turn state only on an automatic reconnect. This
      // is deliberately queued after pending user messages so the server sees
      // those turns before deciding whether the session is running or idle.
      if (isReconnect) {
        ws.send(JSON.stringify({ type: 'sync_state' } satisfies ClientMessage))
      }
    }

    ws.onmessage = (event) => {
      // Reconnects share subscribers, but frames belong to one transport.
      if (conn.intentionalClose || this.connections.get(sessionId) !== conn || ws.readyState >= WebSocket.CLOSING) return
      try {
        const msg = JSON.parse(event.data as string) as ServerMessage
        if (!msg || typeof msg !== 'object' || !isValidControlMessage(msg)) return
        if (msg.type === 'connected') {
          // An old server ignores extra stop fields and would stop its current turn.
          conn.supportsTargetedStop = msg.sessionId === sessionId &&
            (msg.stopTurnId === null || typeof msg.stopTurnId === 'string')
          conn.supportsTeamStopApproval = conn.supportsTargetedStop && msg.teamStopApproval === true
        }
        if (msg.type === 'session_state') {
          if (conn.state !== 'connected') return
          conn.awaitingReconnectSync = false
        }
        if (msg.type === 'pong') {
          conn.checkingReachability = false
          this.clearPongTimeout(conn)
        }
        if (msg.type === 'stop_accepted' || (msg.type === 'error' && isStopError(msg))) {
          this.clearStopTimeout(conn)
        }
        for (const handler of conn.handlers) {
          handler(msg)
        }
      } catch {
        // Ignore malformed messages
      }
    }

    ws.onclose = () => {
      this.stopPingLoopForConnection(conn)
      if (!conn.intentionalClose && this.connections.get(sessionId) === conn) {
        this.emitConnectionState(conn, 'reconnecting')
        this.scheduleReconnect(sessionId, conn)
      }
    }

    ws.onerror = () => {
      // onclose will fire after onerror
    }
  }

  disconnect(sessionId: string) {
    const conn = this.connections.get(sessionId)
    if (!conn) return

    conn.intentionalClose = true
    this.stopPingLoopForConnection(conn)
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer)
      conn.reconnectTimer = null
    }
    conn.pendingMessages = []
    this.connections.delete(sessionId)
    if (conn.ws.readyState !== WebSocket.CLOSED) {
      const pending: PendingClose = {}
      this.closing.set(sessionId, pending)
      conn.ws.onclose = () => {
        if (this.closing.get(sessionId) !== pending) return
        this.closing.delete(sessionId)
        pending.finish?.(true)
      }
    }
    // Listeners may synchronously reconnect. Close only the detached socket.
    this.emitConnectionState(conn, 'disconnected')
    conn.ws.close()
  }

  disconnectAll() {
    for (const sessionId of [...this.connections.keys()]) {
      this.disconnect(sessionId)
    }
  }

  send(sessionId: string, message: ClientMessage) {
    const native = message.type === 'open_native_agent' || message.type === 'get_native_delivery' ||
      (message.type === 'user_message' && message.nativeMessageUuid !== undefined)
    if (native && !this.isConnected(sessionId)) {
      throw new Error('Native delivery requires a connected session')
    }
    let conn = this.connections.get(sessionId)
    if (message.type === 'permission_response' || message.type === 'computer_use_permission_response' ||
        message.type === 'ask_user_question_activity') {
      if (conn?.state !== 'connected' || conn.awaitingReconnectSync || conn.ws.readyState !== WebSocket.OPEN) {
        throw new Error('Approval requires a connected session')
      }
    }
    // Stops must never open a socket or follow queued prompts into another run.
    if (message.type === 'stop_generation' || message.type === 'stop_background_task') {
      if (conn?.state !== 'connected' || conn.awaitingReconnectSync || conn.ws.readyState !== WebSocket.OPEN) {
        throw new Error('Stop requires a synchronized session')
      }
      if (message.type === 'stop_generation' && message.target &&
          (!conn.supportsTargetedStop || (message.target.team && !conn.supportsTeamStopApproval))) {
        throw new Error('Server does not support targeted stop')
      }
    }
    if (!conn) {
      this.connect(sessionId)
      conn = this.connections.get(sessionId)
      if (!conn) return
    }

    if (conn.ws.readyState === WebSocket.OPEN) {
      const targetedStop = message.type === 'stop_generation' && message.target
      if (targetedStop && conn.stopTimeout !== undefined) throw new Error('Stop is awaiting a receipt')
      conn.ws.send(JSON.stringify(message))
      if (targetedStop) {
        const socket = conn.ws
        conn.stopTimeout = setTimeout(() => {
          if (this.connections.get(sessionId)?.ws === socket && socket.readyState === WebSocket.OPEN) socket.close()
        }, STOP_RECEIPT_TIMEOUT_MS)
      }
      return
    }

    conn.pendingMessages.push(message)

    if (
      conn.ws.readyState === WebSocket.CLOSED ||
      conn.ws.readyState === WebSocket.CLOSING
    ) {
      if (!conn.intentionalClose && !conn.reconnectTimer) {
        this.scheduleReconnect(sessionId, conn)
      }
    }
  }

  onMessage(sessionId: string, handler: MessageHandler): () => void {
    const conn = this.connections.get(sessionId)
    if (!conn) return () => {}
    conn.handlers.add(handler)
    return () => { conn.handlers.delete(handler) }
  }

  onConnectionState(sessionId: string, handler: ConnectionStateHandler): () => void {
    const conn = this.connections.get(sessionId)
    if (!conn) return () => {}
    conn.stateHandlers.add(handler)
    handler(conn.state)
    return () => { conn.stateHandlers.delete(handler) }
  }

  clearHandlers(sessionId: string) {
    const conn = this.connections.get(sessionId)
    if (conn) {
      conn.handlers.clear()
      conn.stateHandlers.clear()
    }
  }

  private emitConnectionState(conn: Connection, state: WebSocketConnectionState) {
    conn.state = state
    for (const handler of conn.stateHandlers) handler(state)
  }

  // After a phone resumes or changes networks, OPEN alone cannot confirm reachability.
  checkConnections() {
    for (const [sessionId, conn] of this.connections) {
      if (conn.ws.readyState !== WebSocket.OPEN) continue
      conn.checkingReachability = true
      this.ping(sessionId, conn)
    }
  }

  private ping(sessionId: string, conn: Connection) {
    if (this.connections.get(sessionId) !== conn || conn.ws.readyState !== WebSocket.OPEN || conn.pongTimeout !== null) return
    try {
      conn.ws.send(JSON.stringify({ type: 'ping' } satisfies ClientMessage))
    } catch {
      conn.ws.close()
      return
    }
    conn.pongTimeout = setTimeout(() => {
      conn.pongTimeout = null
      if (this.connections.get(sessionId) === conn && conn.ws.readyState === WebSocket.OPEN) conn.ws.close()
    }, HEARTBEAT_TIMEOUT_MS)
  }

  private startPingLoop(sessionId: string, conn: Connection) {
    this.stopPingLoopForConnection(conn)
    if (this.connections.get(sessionId) !== conn) return
    conn.pingInterval = setInterval(() => this.ping(sessionId, conn), HEARTBEAT_INTERVAL_MS)
  }

  private stopPingLoopForConnection(conn: Connection) {
    if (conn.pingInterval) {
      clearInterval(conn.pingInterval)
      conn.pingInterval = null
    }
    this.clearPongTimeout(conn)
    this.clearStopTimeout(conn)
  }

  private clearStopTimeout(conn: Connection) {
    if (conn.stopTimeout === undefined) return
    clearTimeout(conn.stopTimeout)
    conn.stopTimeout = undefined
  }

  private clearPongTimeout(conn: Connection) {
    if (conn.pongTimeout) {
      clearTimeout(conn.pongTimeout)
      conn.pongTimeout = null
    }
  }

  private scheduleReconnect(sessionId: string, conn: Connection) {
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer)
    }

    const delay = Math.min(1000 * 2 ** conn.reconnectAttempt, 30_000)
    conn.reconnectAttempt++

    conn.reconnectTimer = setTimeout(() => {
      if (this.connections.get(sessionId) === conn && !conn.intentionalClose) {
        conn.reconnectTimer = null
        this.connect(sessionId)
      }
    }, delay)
  }
}

export function buildSessionWebSocketUrl(sessionId: string) {
  const url = new URL(getBaseUrl())
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const basePath = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '')
  url.pathname = `${basePath}/ws/${encodeURIComponent(sessionId)}`

  const token = getAuthToken()
  if (token) {
    url.searchParams.set('token', token)
  } else {
    url.searchParams.delete('token')
  }
  // Tells the server this composer can show next-prompt suggestions. The
  // touch composer has no Tab key, so it never opts in to the extra request.
  if (isTouchH5Document()) {
    url.searchParams.delete('suggestions')
  } else {
    url.searchParams.set('suggestions', '1')
  }

  return url.toString()
}

export const wsManager = new WebSocketManager()

if (import.meta.env?.MODE === 'phone-workspace') {
  const check = () => wsManager.checkConnections()
  window.addEventListener('phone-foreground', check)
  window.addEventListener('phone-network-changed', check)
  window.addEventListener('pagehide', () => {
    window.removeEventListener('phone-foreground', check)
    window.removeEventListener('phone-network-changed', check)
    wsManager.disconnectAll()
  }, { once: true, capture: true })
}
