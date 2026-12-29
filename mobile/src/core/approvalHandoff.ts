import type { ChatState } from './chat'
import { acceptsRuntimeResponse, isRuntimeRequest, runtimeChoices } from './chatActions'
import type { NotificationTarget } from './notifications'
import type { ClientMessage, PermissionRequest, ServerEvent } from './types'

// Only the most recent tap can authorize a chat. A restored route has a
// location and a spent key, never the decision itself.
type NotificationApproval = Required<NotificationTarget> & { token: string; current(): boolean }
let pendingTap: NotificationApproval | undefined
let tapSequence = 0

export function pendingNotificationHost() {
  return pendingTap?.hostId
}

export function cancelNotificationApproval() {
  tapSequence++
  pendingTap = undefined
}

export function queueNotificationApproval({ hostId, sessionId, requestId, action }: NotificationTarget) {
  cancelNotificationApproval()
  if (!requestId || !action) return
  const sequence = tapSequence
  const token = `${Date.now()}-${sequence}`
  pendingTap = { hostId, sessionId, requestId, action, token, current: () => sequence === tapSequence }
  return token
}

/** Claim on mount, before waiting for credentials, history or a permission snapshot. */
export function takeNotificationApproval(token: string) {
  if (pendingTap?.token !== token) return
  const tap = pendingTap
  pendingTap = undefined
  return tap
}

type Kind = 'tool' | 'computer_use'
export type ApprovalSubmission = {
  kind: Kind
  requestId: string
  sender: symbol
  cseq?: number
  /** null 表示旧协议的无编号附件，纯文本没有此字段。 */
  attachmentAttemptId?: string | null
}
type Decision = 'uncertain' | 'submitting' | ApprovalSubmission
type Attempt = { generation: number; decision?: Decision; releasedByBroadcast?: boolean }
const category = () => ({ requests: new Map<string, Attempt>(), settled: new Set<string>() })
type Session = Record<Kind, ReturnType<typeof category>> & {
  pages: number
  listeners: Set<() => void>
}

// Keep only unresolved identities across page lifetimes. Never evict an unknown
// submission to make room for another one.
const MAX_UNRESOLVED = 1024
const MAX_SETTLED = 256
const unresolved = new Set<Attempt>()
const sessions = new Map<string, Session>()
const sessionKey = (hostId: string, sessionId: string) => JSON.stringify([hostId, sessionId])

/** 同会话的其他页面可能先收到回执，或只在本地确认未送达。 */
export function watchToolApprovals(hostId: string, sessionId: string, listener: () => void) {
  const listeners = sessions.get(sessionKey(hostId, sessionId))?.listeners
  listeners?.add(listener)
  return () => { listeners?.delete(listener) }
}

/** 按到达顺序选择手机可以处理的请求，全部在等回执时保留最早一张。 */
export function selectToolApproval(hostId: string, state: ChatState) {
  const { permissions } = state
  if (!permissions.length) return
  const tools = sessions.get(sessionKey(hostId, state.sessionId))?.tool
  function waiting(request: PermissionRequest) {
    const decision = tools?.requests.get(request.requestId)?.decision
    if (decision === 'uncertain') return 'uncertain'
    if (decision || request.submitting || tools?.settled.has(request.requestId)) return 'submitting'
  }
  const index = Math.max(0, permissions.findIndex(request => {
    if (waiting(request)) return false
    if (!isRuntimeRequest(request)) return true
    const choices = runtimeChoices(state, request)
    return choices?.kind === 'user-input' ? choices.allow && choices.deny
      : !!(choices?.allow || choices?.deny || choices?.alwaysLabel)
  }))
  const request = permissions[index]!
  return { request, index, waiting: waiting(request) }
}

export class ApprovalHandoff {
  readonly #key: string
  readonly #session: Session
  readonly #sender = Symbol()
  // The server broadcasts one rejection per attempt, in order on each socket.
  readonly #seen = { tool: new Map<string, number>(), computer_use: new Map<string, number>() }

  constructor(hostId: string, sessionId: string) {
    this.#key = sessionKey(hostId, sessionId)
    this.#session = sessions.get(this.#key) ?? {
      pages: 0, tool: category(), computer_use: category(), listeners: new Set(),
    }
    this.#session.pages++
    sessions.set(this.#key, this.#session)
  }

  /** Capture the baseline before subscribing. History hydration can delay
   * application of the opening snapshot until after a different page submits. */
  beginStream() {
    for (const kind of ['tool', 'computer_use'] as const) {
      for (const [id, attempt] of this.#session[kind].requests) {
        this.#seen[kind].set(id, attempt.generation)
      }
    }
  }

  dispose() {
    if (--this.#session.pages) return
    for (const { requests, settled } of [this.#session.tool, this.#session.computer_use]) {
      settled.clear()
      for (const [id, attempt] of requests) {
        if (!unresolved.has(attempt)) requests.delete(id)
      }
    }
    if (!this.#session.tool.requests.size && !this.#session.computer_use.requests.size) sessions.delete(this.#key)
  }

  #attempt(kind: Kind, id: string) {
    const requests = this.#session[kind].requests
    const attempt: Attempt = requests.get(id) ?? { generation: 0 }
    requests.set(id, attempt)
    return attempt
  }

  #notify(kind: Kind) {
    if (kind === 'tool') this.#session.listeners.forEach(listener => listener())
  }

  #record(kind: Kind, id: string, decision: Decision) {
    const attempt = this.#attempt(kind, id)
    attempt.decision = decision
    if (unresolved.size < MAX_UNRESOLVED) unresolved.add(attempt)
    this.#notify(kind)
  }

  #release(kind: Kind, attempt: Attempt) {
    attempt.decision = undefined
    unresolved.delete(attempt)
    this.#notify(kind)
  }

  /** Keep the decision until the owner resolves it or explicitly rejects submission. */
  submitted(message: ClientMessage, cseq?: number): ApprovalSubmission | undefined {
    if (message.type !== 'permission_response' && message.type !== 'computer_use_permission_response') return
    const kind: Kind = message.type === 'permission_response' ? 'tool' : 'computer_use'
    const submission: ApprovalSubmission = { kind, requestId: message.requestId, sender: this.#sender, cseq }
    if (message.type === 'permission_response' && message.attachments?.length)
      submission.attachmentAttemptId = message.attachmentAttemptId ?? null
    this.#record(kind, message.requestId, submission)
    return submission
  }

  /** Only the original stream's receive cursor can prove a write never arrived. */
  releaseUndelivered(kind: Kind, requestId: string, cseq: number, cack: number) {
    const attempt = this.#session[kind].requests.get(requestId)
    const decision = attempt?.decision
    if (!attempt || typeof decision !== 'object' || decision.sender !== this.#sender ||
        decision.cseq !== cseq || cseq <= cack) return false
    this.#release(kind, attempt)
    return true
  }

  awaitingToolResult(state: ChatState, cack: number) {
    return state.permissions.some(request => {
      const decision = this.#session.tool.requests.get(request.requestId)?.decision
      return decision === 'uncertain' || decision === 'submitting' || (typeof decision === 'object' && decision.sender === this.#sender &&
        decision.cseq !== undefined && decision.cseq <= cack)
    })
  }

  canSend(state: ChatState, message: ClientMessage, replaySeq?: number): boolean {
    if (message.type !== 'permission_response' && message.type !== 'computer_use_permission_response' &&
        message.type !== 'ask_user_question_activity') return true
    const kind = message.type === 'computer_use_permission_response' ? 'computer_use' : 'tool'
    if (this.#session[kind].settled.has(message.requestId)) return false
    const decision = this.#session[kind].requests.get(message.requestId)?.decision
    if (kind === 'tool' && state.permissions.some(item => item.requestId === message.requestId && item.submitting)) return false
    if (message.type === 'ask_user_question_activity') {
      return !decision && state.permissions.some(request =>
        request.requestId === message.requestId && request.toolName === 'AskUserQuestion')
    }
    const requests = kind === 'tool' ? state.permissions : state.computerUsePermissions
    if (!requests.some(request => request.requestId === message.requestId)) return false
    if (message.type === 'permission_response') {
      const request = state.permissions.find(item => item.requestId === message.requestId)
      if (request && isRuntimeRequest(request) && !acceptsRuntimeResponse(state, request, message)) return false
    }
    if (replaySeq === undefined) return !decision && unresolved.size < MAX_UNRESOLVED
    // cseq is local to a stream. An ACK retires the frame, not the approval.
    return typeof decision === 'object' && decision.sender === this.#sender && decision.cseq === replaySeq
  }

  /** A leader completion can be followed by live worker requests. Only owner events settle them. */
  observe(event: ServerEvent): boolean {
    switch (event.type) {
      case 'permission_request':
      case 'computer_use_permission_request': {
        const kind = event.type === 'permission_request' ? 'tool' : 'computer_use'
        if (this.#session[kind].settled.has(event.requestId)) return false
        this.#remember(kind, event.requestId)
        if (event.type === 'permission_request' && event.submitting &&
            !this.#session.tool.requests.get(event.requestId)?.decision) {
          this.#record('tool', event.requestId, 'submitting')
        }
        break
      }
      case 'permission_resolved':
        this.#settle(event.permissionType, event.requestId)
        this.#notify(event.permissionType)
        break
      case 'permission_requests_snapshot':
        this.#reconcile('tool', event.toolRequestIds)
        this.#reconcile('computer_use', event.computerUseRequestIds)
        if (event.toolRequestIds !== undefined) this.#notify('tool')
        break
      case 'error': {
        if (!event.requestId || !event.permissionType) break
        const { permissionType: kind, requestId: id } = event
        const seen = this.#seen[kind].get(id)
        if (seen === undefined || this.#session[kind].settled.has(id)) return false
        if (event.approvalOutcome !== 'rejected') {
          this.#record(kind, id, 'uncertain')
          return true
        }
        const attempt = this.#attempt(kind, id)
        if (attempt.decision === 'uncertain') return false
        if (event.code === 'RUNTIME_APPROVAL_SYNC_REQUIRED') {
          // Runtime errors go only to the submitting socket.
          if (attempt.decision !== 'submitting' && attempt.decision?.sender !== this.#sender) return false
        } else {
          // Count broadcasts even before our first submission. Another device
          // may have tried first and a second page can still be behind.
          const generation = seen + 1
          this.#seen[kind].set(id, generation)
          if (generation <= attempt.generation) {
            return !attempt.decision && generation === attempt.generation && !!attempt.releasedByBroadcast
          }
          attempt.generation = generation
          // 同一问题的图片处理可能晚于另一端的文字作答。各页都计入广播，
          // 但只把真正释放了本次提交的拒绝转给卡片。
          const attachment = event.code === 'ATTACHMENT_PROCESSING_FAILED' || event.attachmentAttemptId !== undefined
          const matches = kind !== 'tool' || !attachment || (typeof attempt.decision === 'object' &&
            attempt.decision.attachmentAttemptId === (event.attachmentAttemptId ?? null))
          attempt.releasedByBroadcast = !!attempt.decision && matches
          if (!attempt.releasedByBroadcast) return false
        }
        this.#release(kind, attempt)
        return true
      }
    }
    return true
  }

  #remember(kind: Kind, id: string) {
    if (!this.#seen[kind].has(id)) this.#seen[kind].set(id, 0)
  }

  #settle(kind: Kind, id: string) {
    this.#seen[kind].delete(id)
    const { requests, settled } = this.#session[kind]
    const attempt = requests.get(id)
    if (attempt) unresolved.delete(attempt)
    requests.delete(id)
    settled.add(id)
    if (settled.size > MAX_SETTLED) settled.delete(settled.values().next().value!)
  }

  #reconcile(kind: Kind, ids?: string[]) {
    if (ids === undefined) return
    const pending = new Set(ids)
    for (const id of this.#seen[kind].keys()) {
      if (!pending.has(id)) this.#settle(kind, id)
    }
    for (const id of pending) this.#remember(kind, id)
  }
}
