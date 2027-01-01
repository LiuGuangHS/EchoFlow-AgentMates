import { adapterMigrationLifecycle } from './migration-lifecycle.js'
/**
 * WebSocket Bridge
 *
 * 封装与 Claude Code Desktop 服务端 /ws/:sessionId 的通信。
 * 管理 chatId → sessionId 映射，自动重连，心跳。
 */

import WebSocket from 'ws'
import { currentInboundPowerLease } from './inbound-power-activity.js'
import { inheritSocketBinding } from './session-recovery.js'
import {
  imPermissionResponseInstance, replaceImPermissionIds, trackImPermissionInstance, validImPermissionReceipts,
} from './permission-sync.js'
import { readLegacyProductEnv } from '../../src/shared/brandCompatibility'

/** Attachment reference — mirrors src/server/ws/events.ts AttachmentRef.
 *  The server will either (a) write base64 `data` to
 *  <data-root>/uploads/{sessionId}/ and convert to ImageBlockParam, or
 *  (b) read `path` from disk and inject `@"path"` into the prompt. */
export type AttachmentRef = {
  type: 'file' | 'image'
  name?: string
  path?: string
  data?: string      // base64 payload (images)
  mimeType?: string
}

/** Server → Client message (mirrors src/server/ws/events.ts ServerMessage) */
export type ServerMessage = {
  type: string
  [key: string]: any
}

/** Refusing a follow-up or an outdated stop does not end the live turn. */
export function isRuntimeGuideRejection(message: ServerMessage): boolean {
  return message.type === 'error' && (
    message.code === 'RUNTIME_BUSY' || message.code === 'RUNTIME_GUIDE_UNSUPPORTED' || message.code === 'STOP_TARGET_CHANGED'
  )
}

function validServerMessage(message: ServerMessage): boolean {
  const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  const anchor = (value: unknown) => value === null || (id(value) && value.length <= 256)
  switch (message.type) {
    case 'input_committed':
      return id(message.messageUuid) && anchor(message.replyAnchor)
    case 'input_turn_start':
    case 'input_turn_snapshot':
      return Array.isArray(message.messageUuids) && message.messageUuids.every(id)
    case 'user_message_replay':
      return typeof message.content === 'string' && (message.messageUuid === undefined || id(message.messageUuid))
    case 'permission_requests_snapshot':
      return ['toolRequestIds', 'computerUseRequestIds'].every((key) =>
        message[key] === undefined ||
        (Array.isArray(message[key]) && message[key].every(id)),
      ) && typeof message.turnActive === 'boolean'
    case 'permission_request':
      return id(message.requestId) && typeof message.toolName === 'string' &&
        validImPermissionReceipts(message) &&
        (message.submitting === undefined || typeof message.submitting === 'boolean') &&
        (message.autoAnswerDeadline === undefined || message.autoAnswerDeadline === null ||
          (typeof message.autoAnswerDeadline === 'number' && Number.isFinite(message.autoAnswerDeadline)))
    case 'computer_use_permission_request':
      return id(message.requestId) && !!message.request && typeof message.request === 'object' && !Array.isArray(message.request)
    case 'permission_resolved':
      return id(message.requestId) && ['tool', 'computer_use'].includes(message.permissionType) &&
        validImPermissionReceipts(message) &&
        (message.allowed === undefined || typeof message.allowed === 'boolean')
    case 'error':
      return typeof message.message === 'string' && typeof message.code === 'string' &&
        validImPermissionReceipts(message) &&
        (message.replyAnchor === undefined || anchor(message.replyAnchor)) &&
        (message.requestId === undefined || (id(message.requestId) && ['tool', 'computer_use'].includes(message.permissionType))) &&
        (message.approvalOutcome === undefined || (message.requestId !== undefined && ['rejected', 'uncertain'].includes(message.approvalOutcome)))
    default:
      return true
  }
}

/** Callback for server messages */
export type MessageHandler = (msg: ServerMessage) => void

export const LEGACY_STOP = Symbol('legacy stop')

export type ClearResult = 'cleared' | 'failed' | 'not_sent' | 'unknown' | 'unconfirmed'

type Session = {
  sessionId: string
  ws: WebSocket
  replyOwner: string
  inputAttemptIds: boolean
  clearReceipts?: boolean
  pendingClear?: {
    id: string
    phase: 'sending' | 'sent' | 'received'
    isCurrent: () => boolean
    finish: (result: ClearResult) => void
  }
  reconnectAttempts: number
  reconnectTimer: ReturnType<typeof setTimeout> | null
  /** Last traffic either way; heartbeats do not count. */
  lastActivityAt: number
  lastInboundAt: number
  closed: AbortController
  /** A user turn the server has not finished yet. */
  turnActive: boolean
  /** Undefined before the handshake, null without a target, a local symbol on legacy peers. */
  stopTurnId?: string | null | symbol
  /** Only a send on this socket can outrun its opening snapshot. */
  openingSnapshot: 'pending' | 'sent' | 'done'
  /**
   * The CLI's own run state (`session_state_changed`). It stays running while
   * background tasks run and through the replies their results trigger.
   */
  cliRunning: boolean
  /** Approval requests still waiting for the user. */
  pendingRequests: Set<string>
  pendingComputerUseRequests: Set<string>
}

function readStopTurnId(session: Session, message: ServerMessage): Session['stopTurnId'] {
  if (session.stopTurnId === undefined && message.type !== 'connected') return undefined
  const turnId = message.stopTurnId
  if (turnId === undefined && message.teamStopApproval === undefined) {
    // Only a legacy handshake allows untargeted stops. Later frames can upgrade it.
    if (session.stopTurnId === undefined) return LEGACY_STOP
    if (typeof session.stopTurnId === 'symbol') return session.stopTurnId
  }
  if (message.type === 'status' &&
      !['thinking', 'compacting', 'tool_executing', 'streaming', 'permission_pending'].includes(message.state)) return null
  return typeof turnId === 'string' && turnId.trim() ? turnId : null
}

const HEARTBEAT_INTERVAL_MS = 30_000
const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 30_000
const MAX_RECONNECT_ATTEMPTS = 10
/**
 * A chat's socket keeps its session's CLI — and the MCP servers under it —
 * alive on the desktop host for as long as it stays open (#1485). After this
 * long without any traffic, with nothing running and nothing waiting for an
 * approval, the socket is closed; the chat's next message reopens it through
 * restoreStoredSessionBinding, at the cost of one CLI start.
 */
export const IDLE_SESSION_RELEASE_MS = 30 * 60_000

export type WsBridgeOptions = {
  idleReleaseMs?: number
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  onDisconnect?: (chatId: string) => void
  now?: () => number
}

export class WsBridge {
  private sessions = new Map<string, Session>()
  /** Single handler per chatId — separate from sessions so reconnect doesn't duplicate */
  private handlers = new Map<string, MessageHandler>()
  /** Per-chat FIFO queue of in-flight handler promises.
   *  Ensures an async handler for message N completes before handler for N+1
   *  starts, preventing state races at `await` points. */
  private handlerChains = new Map<string, Promise<void>>()
  private serverUrl: string
  private platform: string
  private localAccessToken: string | null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private destroyed = false
  private readonly idleReleaseMs: number
  private readonly heartbeatTimeoutMs: number
  private readonly onDisconnect?: (chatId: string) => void
  private readonly now: () => number

  constructor(
    serverUrl: string,
    platform: string,
    localAccessToken = readLegacyProductEnv('LOCAL_ACCESS_TOKEN'),
    options: WsBridgeOptions = {},
  ) {
    this.serverUrl = serverUrl.replace(/\/$/, '')
    this.platform = platform
    this.localAccessToken = localAccessToken?.trim() || null
    this.idleReleaseMs = options.idleReleaseMs ?? IDLE_SESSION_RELEASE_MS
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 3 * HEARTBEAT_INTERVAL_MS
    this.onDisconnect = options.onDisconnect
    this.now = options.now ?? Date.now
    this.startHeartbeat(options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS)
  }

  /** Connect to a session with a known sessionId. Returns false if already connected. */
  connectSession(chatId: string, sessionId: string): boolean {
    if (this.destroyed) return false
    const existing = this.sessions.get(chatId)
    if (existing && existing.ws.readyState === WebSocket.OPEN) {
      return false
    }
    this.connect(chatId, sessionId)
    return true
  }

  /** Send a user message to the session bound to chatId. */
  sendUserMessage(
    chatId: string,
    content: string,
    attachments?: AttachmentRef[],
    powerActivityLeaseId?: string,
    replyAnchor?: string | null,
  ): boolean {
    const lease = currentInboundPowerLease(chatId)
    const payload: Record<string, unknown> = { type: 'user_message', content }
    if (content === '/clear' && !attachments?.length) {
      const pending = this.sessions.get(chatId)?.pendingClear
      if (pending) {
        if (pending.phase !== 'sending') return false
        pending.phase = 'sent'
        payload.clearRequestId = pending.id
      }
    }
    if (replyAnchor !== undefined) payload.replyAnchor = replyAnchor
    if (attachments && attachments.length > 0) {
      payload.attachments = attachments
    }
    const leaseId = powerActivityLeaseId ?? lease?.id
    if (leaseId) payload.powerActivityLeaseId = leaseId
    const sent = this.send(chatId, payload)
    if (sent && lease && leaseId === lease.id) lease.transferred = true
    return sent
  }

  /** One attempt on this socket. Never carry a pending clear across a reconnect. */
  sendClear(
    chatId: string,
    options: { powerActivityLeaseId?: string; replyAnchor?: string | null; isCurrent?: () => boolean } = {},
    timeoutMs = 10_000,
  ): Promise<ClearResult> {
    const session = this.sessions.get(chatId)
    if (!session || session.closed.signal.aborted || session.pendingClear) return Promise.resolve('not_sent')
    const { powerActivityLeaseId, replyAnchor, isCurrent = () => true } = options
    const send = () => powerActivityLeaseId || replyAnchor !== undefined
      ? this.sendUserMessage(chatId, '/clear', undefined, powerActivityLeaseId, replyAnchor)
      : this.sendUserMessage(chatId, '/clear')
    return new Promise(resolve => {
      const id = crypto.randomUUID()
      const disconnected = () => finish('unknown')
      const finish = (result: ClearResult) => {
        clearTimeout(timer)
        session.closed.signal.removeEventListener('abort', disconnected)
        if (session.pendingClear?.id === id) session.pendingClear = undefined
        resolve(result)
      }
      const timer = setTimeout(disconnected, timeoutMs)
      session.closed.signal.addEventListener('abort', disconnected, { once: true })
      if (session.clearReceipts) session.pendingClear = { id, phase: 'sending', finish, isCurrent }
      try {
        if (!send()) finish('not_sent')
        else if (!session.clearReceipts) finish('unconfirmed')
      } catch {
        finish('unknown')
      }
    })
  }

  /** Respond to a permission request.
   *
   * @param rule - optional rule name to make the permission persistent.
   *   Currently the server supports `'always'`, which uses the CLI's
   *   permission_suggestions to produce updatedPermissions so the same
   *   tool call won't prompt again in this session. Omit for one-shot allow. */
  sendPermissionResponse(
    chatId: string,
    requestId: string,
    allowed: boolean,
    rule?: string,
  ): boolean {
    const message: Record<string, unknown> = {
      type: 'permission_response',
      requestId,
      allowed,
    }
    if (rule) message.rule = rule
    const session = this.sessions.get(chatId)
    if (session) {
      const { sessionId } = session
      const inputAttemptId = session.inputAttemptIds ? crypto.randomUUID() : undefined
      const instance = imPermissionResponseInstance(
        chatId, requestId, session.pendingRequests, inputAttemptId, () => this.getSessionId(chatId) === sessionId,
      )
      if (instance === false) return false
      if (instance) message.requestInstanceId = instance
      if (inputAttemptId) message.inputAttemptId = inputAttemptId
    }
    return this.send(chatId, message)
  }

  /** Ask the bound owner for authoritative state without replaying a decision. */
  requestSyncState(chatId: string): boolean {
    return this.send(chatId, { type: 'sync_state' })
  }

  /** Snapshot the turn before a stop command waits in the inbound FIFO. */
  getStopTurnId(chatId: string) {
    return this.sessions.get(chatId)?.stopTurnId
  }

  /** A cold restore can open the socket before its validated connected frame arrives. */
  waitForStopHandshake(chatId: string, timeoutMs = 250): Promise<void> {
    const session = this.sessions.get(chatId)
    if (!session || session.closed.signal.aborted || session.stopTurnId !== undefined) return Promise.resolve()
    return new Promise(resolve => {
      const check = () => {
        if (session.stopTurnId !== undefined) finish()
      }
      const finish = () => {
        clearTimeout(timer)
        session.ws.removeListener('message', check)
        session.closed.signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      session.closed.signal.addEventListener('abort', finish, { once: true })
      session.ws.on('message', check)
    })
  }

  sendStopGeneration(chatId: string): boolean {
    const session = this.sessions.get(chatId)
    if (!session?.stopTurnId) return false
    if (typeof session.stopTurnId === 'symbol') return this.send(chatId, { type: 'stop_generation' })
    const target = { sessionId: session.sessionId, turnId: session.stopTurnId }
    return this.send(chatId, { type: 'stop_generation', target })
  }

  /** Register (or replace) the handler for server messages on a specific chatId. */
  onServerMessage(chatId: string, handler: MessageHandler): void {
    this.handlers.set(chatId, handler)
  }

  getSessionId(chatId: string): string | null {
    return this.sessions.get(chatId)?.sessionId ?? null
  }

  /** Identifies one socket, even across reconnects with the same session ID. */
  getSessionSignal(chatId: string): AbortSignal | undefined {
    return this.sessions.get(chatId)?.closed.signal
  }

  isSessionOpen(chatId: string, sessionId?: string): boolean {
    const session = this.sessions.get(chatId)
    if (!session) return false
    if (sessionId && session.sessionId !== sessionId) return false
    return session.ws.readyState === WebSocket.OPEN
  }

  /** Reset session for a chatId (e.g. /new command). */
  resetSession(chatId: string): void {
    const session = this.sessions.get(chatId)
    if (session) {
      if (session.reconnectTimer) clearTimeout(session.reconnectTimer)
      this.closeSocket(session, 1000, 'session reset')
      this.sessions.delete(chatId)
    }
    this.handlers.delete(chatId)
    this.handlerChains.delete(chatId)
  }

  /** Has a session (connected or handler registered) for chatId. */
  hasSession(chatId: string): boolean {
    return this.sessions.has(chatId) || this.handlers.has(chatId)
  }

  /** Destroy all sessions. */
  destroy(): void {
    this.destroyed = true
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    for (const [, session] of this.sessions) {
      if (session.reconnectTimer) clearTimeout(session.reconnectTimer)
      this.closeSocket(session, 1000, 'bridge destroyed')
    }
    this.sessions.clear()
    this.handlers.clear()
    this.handlerChains.clear()
  }

  // ------- internal -------

  private connect(chatId: string, sessionId: string): void {
    const url = new URL(`${this.serverUrl}/ws/${sessionId}`)
    if (this.localAccessToken) {
      url.searchParams.set('token', this.localAccessToken)
    }
    const prev = this.sessions.get(chatId)
    const carried = prev?.sessionId === sessionId ? prev : undefined
    const replyOwner = carried?.replyOwner ?? crypto.randomUUID()
    const ws = new WebSocket(url, {
      handshakeTimeout: 10_000,
      headers: this.localAccessToken ? { 'x-echoflow-reply-owner': replyOwner } : undefined,
    })

    // Cancel any pending reconnect timer for this chatId
    if (prev) {
      if (prev.reconnectTimer) clearTimeout(prev.reconnectTimer)
      this.closeSocket(prev, 1000, 'session replaced')
    }

    // A reconnect to the same session is not new activity; its snapshot on
    // open refreshes the turn and approval state.
    const session: Session = {
      sessionId,
      ws,
      replyOwner,
      inputAttemptIds: false,
      reconnectAttempts: prev?.reconnectAttempts ?? 0,
      reconnectTimer: null,
      lastActivityAt: carried?.lastActivityAt ?? this.now(),
      lastInboundAt: this.now(),
      closed: new AbortController(),
      turnActive: carried?.turnActive ?? false,
      openingSnapshot: 'pending',
      cliRunning: false,
      pendingRequests: carried?.pendingRequests ?? new Set(),
      pendingComputerUseRequests: carried?.pendingComputerUseRequests ?? new Set(),
    }
    if (carried) inheritSocketBinding(carried.closed.signal, session.closed.signal)
    this.sessions.set(chatId, session)

    ws.on('open', () => {
      console.log(`[WsBridge] Connected: ${sessionId}`)
      session.lastInboundAt = this.now()
      session.reconnectAttempts = 0
    })

    // The host sends a clear result immediately followed by message_complete or
    // idle. An unowned pair must not finish this chat's live response.
    let ignoredTerminal: 'message_complete' | 'status' | undefined
    ws.on('message', (raw) => {
      let msg: ServerMessage
      try {
        msg = JSON.parse(raw.toString())
      } catch (err) {
        console.error('[WsBridge] Parse error:', err)
        return
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string' || !validServerMessage(msg)) return
      if (this.sessions.get(chatId) !== session) return
      const cleared = msg.type === 'system_notification' && msg.subtype === 'session_cleared'
      const failed = msg.type === 'error' && (msg.code === 'SESSION_CLEAR_FAILED' || msg.clearRequestId !== undefined)
      if ((msg.type === 'connected' || msg.type === 'session_state' || msg.type === 'status' || cleared || failed) &&
          msg.sessionId !== undefined && msg.sessionId !== sessionId) return
      session.lastInboundAt = this.now()
      if (msg.type === 'pong') return
      const skip = ignoredTerminal
      ignoredTerminal = undefined
      if (skip === msg.type && (skip === 'message_complete' || msg.state === 'idle')) {
        // Even a failed transcript write can stop the old turn. Ask the host
        // which turn and approvals still exist before retiring local state.
        if (session.turnActive || session.pendingRequests.size || session.pendingComputerUseRequests.size) {
          try { this.requestSyncState(chatId) } catch { /* Reconnect will refresh the snapshot. */ }
        }
        return
      }
      const pending = (cleared || failed) && session.pendingClear
      if (cleared || failed) {
        ignoredTerminal = cleared ? 'message_complete' : 'status'
        if (!pending || pending.phase !== 'sent' || msg.clearRequestId !== pending.id) return
        if (!pending.isCurrent()) {
          pending.finish('unknown')
          return
        }
        pending.phase = 'received'
        if (cleared) {
          ignoredTerminal = undefined
          // Track the wire order even if the preceding IM delivery is still queued.
          replaceImPermissionIds(session.pendingRequests, new Set())
          session.pendingComputerUseRequests.clear()
        }
      } else {
        if (trackImPermissionInstance(session.pendingRequests, msg) === 'stale') {
          if (msg.type === 'permission_resolved' && msg.requestInstanceId === undefined) {
            try { this.requestSyncState(chatId) } catch { /* Reconnect will refresh pending requests. */ }
          }
          return
        }
        this.trackInbound(session, msg)
        if (!this.handlers.has(chatId)) return
      }

      // Serialize per-chat handler calls: chain each message onto the previous
      // one so a slow handler (e.g. one awaiting im.message.create) fully
      // finishes before the next message's handler runs. This prevents state
      // races where a later message reads stale map entries set up by an
      // earlier-but-still-in-flight handler.
      const prev = this.handlerChains.get(chatId) ?? Promise.resolve()
      const next = adapterMigrationLifecycle.track(prev
        .catch(() => {}) // upstream errors must not poison the chain
        .then(() => {
          // Resetting a chat cannot cancel promises already queued for its old
          // socket. Recheck ownership when delivery actually starts, then use
          // the current handler so restoration's temporary buffer cannot trap
          // initial status/permission frames after the live handler replaces it.
          if (this.sessions.get(chatId) !== session) return
          if (pending) {
            if (pending === session.pendingClear) pending.finish(cleared ? 'cleared' : 'failed')
            return
          }
          return this.handlers.get(chatId)?.(msg)
        })
        .catch((err) => {
          console.error(`[WsBridge] Handler error on ${chatId}:`, err)
        }))
      this.handlerChains.set(chatId, next)
    })

    ws.on('close', (code, reason) => {
      console.log(`[WsBridge] Disconnected: ${sessionId} (${code}: ${reason})`)
      if (this.sessions.get(chatId) !== session) return
      session.stopTurnId = undefined
      session.closed.abort()
      this.onDisconnect?.(chatId)
      if (code === 1000) {
        if (session.reconnectTimer) clearTimeout(session.reconnectTimer)
        this.sessions.delete(chatId)
        this.handlers.delete(chatId)
        this.handlerChains.delete(chatId)
        return
      }
      this.scheduleReconnect(chatId, sessionId)
    })

    ws.on('error', (err) => {
      console.error(`[WsBridge] Error on ${sessionId}:`, err.message)
    })
  }

  private closeSocket(session: Session, code: number, reason: string): void {
    session.closed.abort()
    const ws = session.ws
    ws.removeAllListeners()
    if (ws.readyState === WebSocket.CLOSED) return

    // Keep a temporary error sink after detaching the session listeners so a
    // close-time transport error cannot surface as an unhandled EventEmitter
    // error.
    const swallowTeardownError = () => {}
    ws.on('error', swallowTeardownError)
    ws.once('close', () => {
      ws.removeListener('error', swallowTeardownError)
    })
    // A pending handshake may never settle; abort it rather than retaining it.
    if (ws.readyState === WebSocket.CONNECTING) ws.terminate()
    else ws.close(code, reason)
  }

  /** Wait until the WebSocket for chatId is open. Resolves false on timeout or error. */
  waitForOpen(chatId: string, timeoutMs = 10_000): Promise<boolean> {
    const session = this.sessions.get(chatId)
    if (!session || session.closed.signal.aborted) return Promise.resolve(false)
    if (session.ws.readyState === WebSocket.OPEN) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        cleanup()
        resolve(false)
      }, timeoutMs)
      const onOpen = () => { cleanup(); resolve(true) }
      const onError = () => { cleanup(); resolve(false) }
      const onClose = () => { cleanup(); resolve(false) }
      const cleanup = () => {
        clearTimeout(timer)
        session.ws.removeListener('open', onOpen)
        session.ws.removeListener('error', onError)
        session.ws.removeListener('close', onClose)
        session.closed.signal.removeEventListener('abort', onClose)
      }
      session.closed.signal.addEventListener('abort', onClose, { once: true })
      session.ws.once('open', onOpen)
      session.ws.once('error', onError)
      session.ws.once('close', onClose)
    })
  }

  private send(chatId: string, message: Record<string, unknown>): boolean {
    const session = this.sessions.get(chatId)
    if (!session || session.ws.readyState !== WebSocket.OPEN) {
      console.warn(`[WsBridge] Cannot send to ${chatId}: session not ready`)
      return false
    }
    session.ws.send(JSON.stringify(message))
    session.lastActivityAt = this.now()
    if (message.type === 'user_message' && message.content !== '/clear') {
      if (!session.turnActive && typeof session.stopTurnId === 'symbol') session.stopTurnId = Symbol('legacy stop')
      session.turnActive = true
      if (session.openingSnapshot === 'pending') session.openingSnapshot = 'sent'
    }
    return true
  }

  private trackInbound(session: Session, msg: ServerMessage): void {
    session.lastActivityAt = this.now()
    const wasActive = session.turnActive
    switch (msg.type) {
      case 'connected':
        session.inputAttemptIds = msg.inputAttemptIds === true
        session.clearReceipts = msg.clearReceipts === true
        session.stopTurnId = readStopTurnId(session, msg)
        if (typeof session.stopTurnId === 'string') session.turnActive = true
        break
      case 'session_state':
        session.turnActive = msg.turnState === 'running'
        session.stopTurnId = readStopTurnId(session, msg)
        break
      case 'status':
        session.openingSnapshot = 'done'
        session.turnActive = msg.state !== 'idle'
        session.stopTurnId = readStopTurnId(session, msg)
        break
      case 'message_complete':
        session.openingSnapshot = 'done'
        session.turnActive = false
        break
      case 'error':
        if (msg.requestId === undefined && !isRuntimeGuideRejection(msg)) {
          session.openingSnapshot = 'done'
          session.turnActive = false
        }
        break
      case 'permission_request':
        session.pendingRequests.add(msg.requestId)
        break
      case 'computer_use_permission_request':
        session.pendingComputerUseRequests.add(msg.requestId)
        break
      case 'permission_resolved':
        if (msg.permissionType === 'tool') session.pendingRequests.delete(msg.requestId)
        else session.pendingComputerUseRequests.delete(msg.requestId)
        break
      case 'permission_requests_snapshot':
        // The server takes its opening snapshot before processing any input on this socket.
        // Reconcile approval IDs as usual and expose the same activity to the IM handler.
        if (session.openingSnapshot === 'sent' && session.turnActive) msg.turnActive = true
        session.openingSnapshot = 'done'
        session.turnActive = msg.turnActive
        if (msg.toolRequestIds !== undefined) replaceImPermissionIds(session.pendingRequests, new Set(msg.toolRequestIds))
        if (msg.computerUseRequestIds !== undefined) session.pendingComputerUseRequests = new Set(msg.computerUseRequestIds)
        break
      case 'system_notification':
        if (msg.subtype === 'session_state_changed') {
          session.cliRunning = msg.data?.state === 'running'
        }
        break
    }
    // Legacy peers cannot identify turns on the wire. Invalidate queued stops across observed boundaries.
    if (typeof session.stopTurnId === 'symbol' && (wasActive !== session.turnActive || msg.type === 'message_complete')) {
      session.stopTurnId = Symbol('legacy stop')
    }
    if (!session.turnActive && typeof session.stopTurnId === 'string') session.stopTurnId = null
  }

  /**
   * Counts as activity for a chat whose socket is about to be used, so the
   * idle sweep cannot close it between a caller's check and its send.
   */
  markActive(chatId: string): void {
    const session = this.sessions.get(chatId)
    if (session) session.lastActivityAt = this.now()
  }

  /**
   * Closes the sockets of chats quiet for the idle period (see
   * IDLE_SESSION_RELEASE_MS). A chat whose turn runs, whose CLI still works on
   * background tasks, or that waits on an approval keeps its socket. The
   * chat's binding is the adapter's and stays, so its next message reconnects.
   */
  releaseIdleSessions(): string[] {
    const released: string[] = []
    const now = this.now()
    for (const [chatId, session] of this.sessions) {
      if (
        session.ws.readyState !== WebSocket.OPEN ||
        session.pendingClear ||
        session.turnActive ||
        session.cliRunning ||
        session.pendingRequests.size > 0 ||
        session.pendingComputerUseRequests.size > 0 ||
        now - session.lastActivityAt < this.idleReleaseMs
      ) continue
      console.log(`[WsBridge] Releasing idle session ${session.sessionId} (chat ${chatId})`)
      this.resetSession(chatId)
      released.push(chatId)
    }
    return released
  }

  private scheduleReconnect(chatId: string, sessionId: string): void {
    if (this.destroyed) return
    const session = this.sessions.get(chatId)
    if (!session) return
    if (session.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      console.error(`[WsBridge] Max reconnect attempts reached for ${sessionId}, giving up`)
      this.sessions.delete(chatId)
      this.handlers.delete(chatId)
      this.handlerChains.delete(chatId)
      return
    }

    session.reconnectAttempts++
    const delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, session.reconnectAttempts - 1),
      RECONNECT_MAX_MS,
    )
    console.log(`[WsBridge] Reconnecting ${sessionId} in ${delay}ms (attempt ${session.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`)
    session.reconnectTimer = setTimeout(() => {
      if (this.destroyed) return
      if (this.sessions.get(chatId) === session) {
        this.connect(chatId, sessionId)
      }
    }, delay)
  }

  private startHeartbeat(intervalMs: number): void {
    this.heartbeatTimer = setInterval(() => {
      this.releaseIdleSessions()
      for (const [, session] of this.sessions) {
        if (session.ws.readyState === WebSocket.OPEN) {
          if (this.now() - session.lastInboundAt >= this.heartbeatTimeoutMs) {
            session.ws.terminate()
            continue
          }
          try {
            session.ws.send(JSON.stringify({ type: 'ping' }))
          } catch {
            session.ws.terminate()
          }
        }
      }
    }, intervalMs)
  }
}
