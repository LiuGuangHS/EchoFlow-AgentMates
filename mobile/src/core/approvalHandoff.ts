import type { ChatState } from './chat'
import { acceptsRuntimeResponse, isRuntimeRequest, runtimeChoices } from './chatActions'
import type { NotificationTarget } from './notifications'
import type { ClientMessage, PermissionRequest, ServerEvent } from './types'

// Only the most recent tap can authorize a chat. A restored route has a
// location and a spent key, never the decision itself.
type NotificationApproval = NotificationTarget & {
  requestId: string
  action: 'allow' | 'deny'
  token: string
  current(): boolean
}
let pendingTap: NotificationApproval | undefined
let tapSequence = 0

export function pendingNotificationHost() {
  return pendingTap?.hostId
}

export function cancelNotificationApproval() {
  tapSequence++
  pendingTap = undefined
}

export function queueNotificationApproval({ hostId, sessionId, requestId, requestInstanceId, action }: NotificationTarget) {
  cancelNotificationApproval()
  if (!requestId || !action) return
  const sequence = tapSequence
  const token = `${Date.now()}-${sequence}`
  pendingTap = { hostId, sessionId, requestId, requestInstanceId, action, token, current: () => sequence === tapSequence }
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
export function approvalKey(request: { requestId: string; requestInstanceId?: string }) {
  return JSON.stringify([request.requestId, request.requestInstanceId])
}

export type ApprovalSubmission = {
  kind: Kind
  requestId: string
  requestInstanceId?: string
  inputAttemptId?: string
  sender: symbol
  cseq?: number
  /** null 表示旧协议的无编号附件，纯文本没有此字段。 */
  attachmentAttemptId?: string | null
}
type Decision = 'uncertain' | 'submitting' | ApprovalSubmission
type Attempt = {
  requestId: string
  generation: number
  plan?: boolean
  decision?: Decision
  releasedByBroadcast?: boolean
  rejection?: { id: string; seen: WeakSet<ApprovalHandoff> }
}
type Seen = { key: string; generation: number }
const category = () => ({ requests: new Map<string, Attempt>(), settled: new Set<string>() })
type Session = Record<Kind, ReturnType<typeof category>> & {
  pages: number
  toolInstances: Map<string, string>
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
    const key = approvalKey(request)
    const decision = tools?.requests.get(key)?.decision
    if (decision === 'uncertain') return 'uncertain'
    if (decision || request.submitting || tools?.settled.has(key)) return 'submitting'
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
  readonly #seen = { tool: new Map<string, Seen>(), computer_use: new Map<string, Seen>() }

  constructor(hostId: string, sessionId: string) {
    this.#key = sessionKey(hostId, sessionId)
    this.#session = sessions.get(this.#key) ?? {
      pages: 0, tool: category(), computer_use: category(), toolInstances: new Map(), listeners: new Set(),
    }
    this.#session.pages++
    sessions.set(this.#key, this.#session)
  }

  /** Capture the baseline before subscribing. History hydration can delay
   * application of the opening snapshot until after a different page submits. */
  beginStream() {
    for (const kind of ['tool', 'computer_use'] as const) {
      for (const [key, attempt] of this.#session[kind].requests) {
        this.#seen[kind].set(attempt.requestId, { key, generation: attempt.generation })
      }
    }
  }

  /** Two subscriptions can open before either has seen the original request. */
  observeInstance(request: PermissionRequest) {
    const { requestId } = request
    const key = approvalKey(request)
    const previous = this.#session.toolInstances.get(requestId)
    if (previous === key) return true
    if (this.#session.tool.settled.has(key) || (previous && !request.requestInstanceId)) return false
    if (previous) this.#settle('tool', requestId, previous)
    this.#session.toolInstances.set(requestId, key)
    if (previous) this.#notify('tool')
    return true
  }

  dispose() {
    if (--this.#session.pages) return
    for (const { requests, settled } of [this.#session.tool, this.#session.computer_use]) {
      settled.clear()
      for (const [id, attempt] of requests) {
        if (!unresolved.has(attempt)) requests.delete(id)
      }
    }
    for (const [id, key] of this.#session.toolInstances) {
      if (!this.#session.tool.requests.has(key)) this.#session.toolInstances.delete(id)
    }
    if (!this.#session.tool.requests.size && !this.#session.computer_use.requests.size) sessions.delete(this.#key)
  }

  #attempt(kind: Kind, id: string) {
    const requests = this.#session[kind].requests
    const key = this.#seen[kind].get(id)!.key
    const attempt: Attempt = requests.get(key) ?? { requestId: id, generation: 0 }
    requests.set(key, attempt)
    return attempt
  }

  #notify(kind: Kind) {
    if (kind === 'tool') this.#session.listeners.forEach(listener => listener())
  }

  #record(kind: Kind, id: string, decision: Decision) {
    const attempt = this.#attempt(kind, id)
    attempt.decision = decision
    attempt.rejection = undefined
    if (unresolved.size < MAX_UNRESOLVED) unresolved.add(attempt)
    this.#notify(kind)
  }

  #release(kind: Kind, attempt: Attempt) {
    attempt.decision = undefined
    unresolved.delete(attempt)
    this.#notify(kind)
  }

  #releaseRejected(kind: Kind, attempt: Attempt, id: string) {
    attempt.rejection = { id, seen: new WeakSet([this]) }
    this.#release(kind, attempt)
    return true
  }

  /** Release the shared decision once, but let each page clear its own submitting state. */
  #consumeRejection(kind: Kind, attempt: Attempt, direct?: string, rejected?: string[]) {
    const decision = attempt.decision
    const id = typeof decision === 'object' ? decision.inputAttemptId : attempt.rejection?.id
    if (!id || (id !== direct && !(attempt.plan && rejected?.includes(id)))) return false
    if (decision) return this.#releaseRejected(kind, attempt, id)
    if (!attempt.rejection || attempt.rejection.seen.has(this)) return false
    attempt.rejection.seen.add(this)
    return true
  }

  awaitingRemoteSubmission(request: PermissionRequest) {
    return this.#session.tool.requests.get(approvalKey(request))?.decision === 'submitting'
  }

  recoverRejectedSubmission(request: PermissionRequest) {
    const ids = request.rejectedInputAttemptIds
    if (request.toolName !== 'ExitPlanMode' || request.submitting || !ids?.length) return false
    const attempt = this.#session.tool.requests.get(approvalKey(request))
    if (!attempt?.plan) return false
    // Only a pending, no-longer-submitting plan snapshot can release a remote placeholder.
    if (attempt.decision === 'submitting') return this.#releaseRejected('tool', attempt, ids.at(-1)!)
    return this.#consumeRejection('tool', attempt, undefined, ids)
  }

  /** Keep the decision until the owner resolves it or explicitly rejects submission. */
  submitted(message: ClientMessage, cseq?: number): ApprovalSubmission | undefined {
    if (message.type !== 'permission_response' && message.type !== 'computer_use_permission_response') return
    const kind: Kind = message.type === 'permission_response' ? 'tool' : 'computer_use'
    const submission: ApprovalSubmission = {
      kind, requestId: message.requestId, sender: this.#sender, cseq, inputAttemptId: message.inputAttemptId,
      requestInstanceId: message.type === 'permission_response' ? message.requestInstanceId : undefined,
    }
    if (message.type === 'permission_response' && message.attachments?.length)
      submission.attachmentAttemptId = message.attachmentAttemptId ?? null
    this.#record(kind, message.requestId, submission)
    return submission
  }

  /** Only the original stream's receive cursor can prove a write never arrived. */
  releaseUndelivered(kind: Kind, requestId: string, cseq: number, cack: number, requestInstanceId?: string) {
    const attempt = this.#session[kind].requests.get(approvalKey({ requestId, requestInstanceId }))
    const decision = attempt?.decision
    if (!attempt || typeof decision !== 'object' || decision.sender !== this.#sender ||
        decision.cseq !== cseq || cseq <= cack) return false
    this.#release(kind, attempt)
    return true
  }

  awaitingToolResult(state: ChatState, cack: number) {
    return state.permissions.some(request => {
      const decision = this.#session.tool.requests.get(approvalKey(request))?.decision
      return decision === 'uncertain' || decision === 'submitting' || (typeof decision === 'object' && decision.sender === this.#sender &&
        decision.cseq !== undefined && decision.cseq <= cack)
    })
  }

  canSend(state: ChatState, message: ClientMessage, replaySeq?: number): boolean {
    if (message.type !== 'permission_response' && message.type !== 'computer_use_permission_response' &&
        message.type !== 'ask_user_question_activity') return true
    const kind = message.type === 'computer_use_permission_response' ? 'computer_use' : 'tool'
    const key = approvalKey(message)
    if (this.#seen[kind].get(message.requestId)?.key !== key || this.#session[kind].settled.has(key)) return false
    if (kind === 'tool' && this.#session.toolInstances.get(message.requestId) !== key) return false
    const decision = this.#session[kind].requests.get(key)?.decision
    if (kind === 'tool' && state.permissions.some(item => approvalKey(item) === key && item.submitting)) return false
    if (message.type === 'ask_user_question_activity') {
      return !decision && state.permissions.some(request =>
        approvalKey(request) === key && request.toolName === 'AskUserQuestion')
    }
    const requests = kind === 'tool' ? state.permissions : state.computerUsePermissions
    if (!requests.some(request => approvalKey(request) === key)) return false
    if (message.type === 'permission_response') {
      const request = state.permissions.find(item => approvalKey(item) === key)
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
        const key = approvalKey(event)
        if (event.type === 'permission_request' && !this.observeInstance(event)) return false
        if (this.#session[kind].settled.has(key)) return false
        const previous = this.#seen[kind].get(event.requestId)
        if (previous && previous.key !== key) {
          // A partial legacy projection cannot replace a known SDK instance.
          if (event.type !== 'permission_request' || !event.requestInstanceId) return false
          this.#settle(kind, event.requestId, previous.key)
          this.#notify(kind)
        }
        this.#remember(kind, event.requestId, key)
        if (event.type === 'permission_request') {
          const attempt = this.#attempt('tool', event.requestId)
          if (!attempt.decision) attempt.plan = event.toolName === 'ExitPlanMode'
          if (event.submitting && !attempt.decision) this.#record('tool', event.requestId, 'submitting')
        }
        break
      }
      case 'permission_resolved': {
        const key = approvalKey(event)
        const seen = this.#seen[event.permissionType].get(event.requestId)
        if (seen && seen.key !== key) return false
        this.#settle(event.permissionType, event.requestId, key)
        this.#notify(event.permissionType)
        break
      }
      case 'permission_requests_snapshot':
        this.#reconcile('tool', event.toolRequestIds)
        this.#reconcile('computer_use', event.computerUseRequestIds)
        if (event.toolRequestIds !== undefined) this.#notify('tool')
        break
      case 'error': {
        if (!event.requestId || !event.permissionType) break
        const { permissionType: kind, requestId: id } = event
        const seen = this.#seen[kind].get(id)
        if (!seen || this.#session[kind].settled.has(seen.key) ||
            seen.key !== approvalKey({ requestId: id, requestInstanceId: event.requestInstanceId })) return false
        if (event.approvalOutcome !== 'rejected') {
          this.#record(kind, id, 'uncertain')
          return true
        }
        const attempt = this.#attempt(kind, id)
        if (attempt.decision === 'uncertain') return false
        const decision = typeof attempt.decision === 'object' ? attempt.decision : undefined
        const attachment = event.code === 'ATTACHMENT_PROCESSING_FAILED' || event.attachmentAttemptId !== undefined
        const matches = kind !== 'tool' || !attachment || decision?.attachmentAttemptId === (event.attachmentAttemptId ?? null)
        if (event.inputAttemptId || event.rejectedInputAttemptIds || decision?.inputAttemptId) {
          if (decision && !matches) return false
          return this.#consumeRejection(kind, attempt, event.inputAttemptId, event.rejectedInputAttemptIds)
        }
        if (event.code === 'RUNTIME_APPROVAL_SYNC_REQUIRED') {
          // Runtime errors go only to the submitting socket.
          if (attempt.decision !== 'submitting' && attempt.decision?.sender !== this.#sender) return false
        } else {
          // Count broadcasts even before our first submission. Another device
          // may have tried first and a second page can still be behind.
          const generation = ++seen.generation
          if (generation <= attempt.generation) {
            return !attempt.decision && generation === attempt.generation && !!attempt.releasedByBroadcast
          }
          attempt.generation = generation
          // 同一问题的图片处理可能晚于另一端的文字作答。各页都计入广播，
          // 但只把真正释放了本次提交的拒绝转给卡片。
          attempt.releasedByBroadcast = !!attempt.decision && matches
          if (!attempt.releasedByBroadcast) return false
        }
        this.#release(kind, attempt)
        return true
      }
    }
    return true
  }

  #remember(kind: Kind, id: string, key = approvalKey({ requestId: id })) {
    if (!this.#seen[kind].has(id)) this.#seen[kind].set(id, { key, generation: 0 })
  }

  #settle(kind: Kind, id: string, key: string) {
    if (this.#seen[kind].get(id)?.key === key) this.#seen[kind].delete(id)
    if (kind === 'tool' && this.#session.toolInstances.get(id) === key) this.#session.toolInstances.delete(id)
    const { requests, settled } = this.#session[kind]
    const attempt = requests.get(key)
    if (attempt) unresolved.delete(attempt)
    requests.delete(key)
    settled.add(key)
    if (settled.size > MAX_SETTLED) settled.delete(settled.values().next().value!)
  }

  #reconcile(kind: Kind, ids?: string[]) {
    if (ids === undefined) return
    const pending = new Set(ids)
    for (const [id, seen] of this.#seen[kind]) {
      if (!pending.has(id)) this.#settle(kind, id, seen.key)
    }
    for (const id of pending) this.#remember(kind, id)
  }
}
