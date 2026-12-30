import { AsyncLocalStorage } from 'node:async_hooks'
import { parsePermissionCommand, type PermissionDecision } from './permission.js'
import type { ServerMessage } from './ws-bridge.js'

type PermissionRuntimeState = {
  state: 'idle' | 'thinking' | 'streaming' | 'tool_executing' | 'permission_pending'
  pendingPermissionCount: number
}

type PermissionTransport = {
  sendPermissionResponse: (chatId: string, requestId: string, allowed: boolean, rule?: string) => boolean
  requestSyncState?: (chatId: string) => boolean
}

export type ImPermissionSubmissionResult = 'sent' | 'submitting' | 'not_pending' | 'send_failed' | 'uncertain'

// The bridge and the queued adapter each own a pending set. Keep their instance
// histories separate so a frame on the socket cannot retarget a visible prompt.
type Attempt = {
  chatId: string
  requestId: string
  requestInstanceId?: string
  inputAttemptId?: string
  isCurrentSession?: () => boolean
  status: 'local' | 'observed' | 'uncertain'
}
type PermissionInstance = {
  id?: string
  local?: Attempt
}
const instances = new WeakMap<Set<string>, Map<string, PermissionInstance>>()
const sending = new AsyncLocalStorage<Attempt>()
const refusals = new WeakMap<ServerMessage, Attempt | undefined>()

// The adapter's lock set survives reconnects and is discarded when the chat is rebound.
const attempts = new WeakMap<Set<string>, Map<string, Attempt>>()

function rememberAttempt(locked: Set<string>, attempt: Attempt): void {
  let requests = attempts.get(locked)
  if (!requests) attempts.set(locked, requests = new Map())
  requests.set(attempt.requestId, attempt)
}

function unlock(locks: Map<string, Set<string>>, chatId: string, requestId: string): boolean {
  const submitting = locks.get(chatId)
  if (!submitting?.delete(requestId)) return false
  attempts.get(submitting)?.delete(requestId)
  if (!submitting.size) locks.delete(chatId)
  return true
}

function validAttemptId(id: unknown): id is string {
  return typeof id === 'string' && /^[\w-]{1,128}$/.test(id)
}

export function validImPermissionReceipts(message: ServerMessage): boolean {
  const ids = message.rejectedInputAttemptIds
  return (message.requestInstanceId === undefined || validAttemptId(message.requestInstanceId)) &&
    (ids === undefined || (Array.isArray(ids) && ids.every(validAttemptId))) &&
    (message.approvalOutcome !== 'rejected' || message.inputAttemptId === undefined || validAttemptId(message.inputAttemptId))
}

function matchesRefusal(message: ServerMessage, attempt: Attempt | undefined): boolean {
  if (attempt?.status === 'uncertain' || attempt?.isCurrentSession?.() === false ||
      (message.submitting !== undefined && message.submitting !== false)) return false
  if (message.rejectedInputAttemptIds !== undefined) {
    if (attempt?.status !== 'local' || !attempt.inputAttemptId) return false
    if (message.rejectedInputAttemptIds.includes(attempt.inputAttemptId)) return true
  }
  // On unnumbered peers the bridge captures the local submission before FIFO delivery.
  if (attempt?.status === 'local' && !attempt.inputAttemptId &&
      refusals.has(message) && refusals.get(message) !== attempt) return false
  return message.type === 'error' && (!attempt || attempt.inputAttemptId === message.inputAttemptId)
}

export function imPermissionInstance(pending: Set<string> | undefined, requestId: string): string | undefined {
  return pending && instances.get(pending)?.get(requestId)?.id
}

// An unnumbered prompt still has a local lifetime, ended by resolution or a snapshot.
function ensureInstance(pending: Set<string>, requestId: string): PermissionInstance {
  let requests = instances.get(pending)
  if (!requests) instances.set(pending, requests = new Map())
  let instance = requests.get(requestId)
  if (!instance) requests.set(requestId, instance = {})
  return instance
}

// The adapter drops its empty pending set between prompts. Keep recent owner
// UUIDs on the chat runtime (or the socket's stable set) across that gap.
type PermissionScope = PermissionRuntimeState | Set<string>
const retired = new WeakMap<PermissionScope, Set<string>>()
const MAX_RETIRED_INSTANCES = 256

function retireInstance(scope: PermissionScope, id: string): void {
  let ids = retired.get(scope)
  if (!ids) retired.set(scope, ids = new Set())
  if (ids.size >= MAX_RETIRED_INSTANCES) ids.delete(ids.values().next().value!)
  ids.add(id)
}

/** Existing button callbacks forward exactly four arguments to the bridge. */
export function recordImPermissionAttempt(
  chatId: string, requestId: string, inputAttemptId?: string, isCurrentSession?: () => boolean,
): Attempt | undefined {
  const attempt = sending.getStore()
  if (attempt?.chatId !== chatId || attempt.requestId !== requestId) return
  attempt.inputAttemptId = inputAttemptId
  attempt.isCurrentSession = isCurrentSession
  return attempt
}

export function imPermissionResponseInstance(
  chatId: string, requestId: string, pending: Set<string>, inputAttemptId?: string, isCurrentSession?: () => boolean,
): string | undefined | false {
  const current = instances.get(pending)?.get(requestId)
  const target = recordImPermissionAttempt(chatId, requestId, inputAttemptId, isCurrentSession)
  if (target) {
    if (target.requestInstanceId !== current?.id) return false
    // Even peers without instance IDs can queue a refusal before the local send.
    if (!inputAttemptId) ensureInstance(pending, requestId).local = target
  }
  return current?.id
}

export function trackImPermissionInstance(
  pending: Set<string>,
  message: ServerMessage,
  scope: PermissionScope = pending,
): 'current' | 'replaced' | 'stale' {
  if (message.type !== 'permission_request' && message.permissionType !== 'tool') return 'current'
  const { requestId, requestInstanceId } = message
  let requests = instances.get(pending)
  const current = requests?.get(requestId)
  if (message.type === 'permission_request') {
    if (message.permissionType !== undefined && message.permissionType !== 'tool') return 'stale'
    if (requestInstanceId === current?.id) return 'current'
    if (!validAttemptId(requestInstanceId) || retired.get(scope)?.has(requestInstanceId)) return 'stale'
    if (current?.id) retireInstance(scope, current.id)
    if (!requests) instances.set(pending, requests = new Map())
    requests.set(requestId, { id: requestInstanceId })
    return pending.has(requestId) ? 'replaced' : 'current'
  }
  if (message.type === 'permission_resolved' || message.type === 'error') {
    if (requestInstanceId !== current?.id) return 'stale'
    if (current && message.type === 'permission_resolved') {
      if (current.id) retireInstance(scope, current.id)
      requests?.delete(requestId)
    }
    if (scope === pending && message.type === 'error' && message.approvalOutcome === 'rejected') {
      refusals.set(message, current?.local)
    }
  }
  return 'current'
}

/** Owner snapshots enumerate IDs only. Retain the identity of each surviving request. */
export function replaceImPermissionIds(pending: Set<string>, ids: ReadonlySet<string>, scope: PermissionScope = pending): void {
  const requests = instances.get(pending)
  if (requests) {
    for (const [id, instance] of requests) {
      if (ids.has(id)) continue
      if (instance.id) retireInstance(scope, instance.id)
      requests.delete(id)
    }
  }
  pending.clear()
  for (const id of ids) pending.add(id)
}

type ImPermissionDecision = PermissionDecision & {
  target?: { pending?: Set<string>; requestInstanceId?: string; legacyInstance?: PermissionInstance }
}

/** Capture the visible prompts before the inbound FIFO or power lease can yield. */
export function captureImPermissionCommands(pending: Set<string> | undefined) {
  const visible = pending && new Map(Array.from(pending, id => [id, ensureInstance(pending, id)] as const))
  return (text: string): ImPermissionDecision | null => {
    const decision = parsePermissionCommand(text, visible?.keys())
    if (!decision) return null
    const instance = visible?.get(decision.requestId)
    return {
      ...decision,
      target: {
        pending: instance ? pending : undefined,
        requestInstanceId: instance?.id,
        ...(!instance?.id && instance ? { legacyInstance: instance } : {}),
      },
    }
  }
}

function requestOwnerSync(chatId: string, transport: Pick<PermissionTransport, 'requestSyncState'>): void {
  try { transport.requestSyncState?.(chatId) } catch { /* Keep the lock until an authoritative owner update. */ }
}

/** Transport acceptance is not owner resolution; text and callbacks share this lock. */
export function submitImPermissionDecision(
  chatId: string,
  decision: ImPermissionDecision,
  pendingRequestIds: Set<string> | undefined,
  submittingPermissions: Map<string, Set<string>>,
  transport: PermissionTransport,
): ImPermissionSubmissionResult {
  if (!pendingRequestIds?.has(decision.requestId)) return 'not_pending'
  const instance = instances.get(pendingRequestIds)?.get(decision.requestId)
  const requestInstanceId = instance?.id
  if (decision.target && (decision.target.pending !== pendingRequestIds ||
      decision.target.requestInstanceId !== requestInstanceId ||
      (decision.target.legacyInstance && decision.target.legacyInstance !== instance))) return 'not_pending'
  if (submittingPermissions.get(chatId)?.has(decision.requestId)) return 'submitting'
  const submitting = submittingPermissions.get(chatId) ?? new Set<string>()
  submitting.add(decision.requestId)
  submittingPermissions.set(chatId, submitting)
  const target: Attempt = { chatId, requestId: decision.requestId, requestInstanceId, status: 'local' }
  rememberAttempt(submitting, target)
  try {
    const sent = sending.run(target, () =>
      transport.sendPermissionResponse(chatId, decision.requestId, decision.allowed, decision.rule))
    if (sent) return 'sent'
    unlock(submittingPermissions, chatId, decision.requestId)
    return 'send_failed'
  } catch {
    // A throwing transport may already have delivered the decision. Never replay it.
    target.status = 'uncertain'
    requestOwnerSync(chatId, transport)
    return 'uncertain'
  }
}

export function formatImPermissionSubmissionNotice(result: ImPermissionSubmissionResult, requestId: string): string {
  if (result === 'not_pending') return `未找到待确认的权限请求：${requestId}`
  if (result === 'send_failed') return '权限响应发送失败，请检查会话状态。'
  if (result === 'uncertain') return '权限响应接收状态不确定，等待服务端确认。'
  if (result === 'submitting') return '权限响应正在等待服务端确认，请勿重复提交。'
  return '权限响应已发送，等待服务端确认。'
}

type PermissionSyncOptions = {
  submittingPermissions: Map<string, Set<string>>
  requestSyncState: (chatId: string) => boolean
  onSettled?: (requestId: string) => void
  onToolSnapshot?: (pending: ReadonlySet<string>) => void
}

/** Reconcile approvals handled by another client or while this IM was offline. */
export function syncImPermissionState(
  chatId: string,
  message: ServerMessage,
  runtime: PermissionRuntimeState,
  pendingPermissions: Map<string, Set<string>>,
  options?: PermissionSyncOptions,
): boolean {
  const requests = pendingPermissions.get(chatId)
  const submitting = options?.submittingPermissions.get(chatId)
  const settle = (requestId: string) => {
    const wasPending = requests?.delete(requestId)
    const wasSubmitting = options && unlock(options.submittingPermissions, chatId, requestId)
    if (wasPending || wasSubmitting) options?.onSettled?.(requestId)
  }

  if (message.type === 'permission_request' || message.type === 'permission_resolved' ||
      (message.type === 'error' && message.permissionType === 'tool')) {
    if (!validImPermissionReceipts(message)) return true
    const pending = requests ?? new Set<string>()
    const change = trackImPermissionInstance(pending, message, runtime)
    if (change === 'stale') {
      if (options && message.type === 'permission_resolved' && message.requestInstanceId === undefined) {
        requestOwnerSync(chatId, options)
      }
      return true
    }
    if (change === 'replaced') settle(message.requestId)
    if (message.type === 'permission_request') {
      if (message.requestInstanceId !== undefined || (options && message.submitting === true)) {
        pending.add(message.requestId)
        pendingPermissions.set(chatId, pending)
        runtime.pendingPermissionCount = pending.size
        runtime.state = 'permission_pending'
      }
      if (!options) return false
      if (message.submitting !== true) {
        if (message.rejectedInputAttemptIds === undefined || !submitting?.has(message.requestId)) return false
        // A re-announced plan remains pending after the owner rejects a batch.
        if (message.toolName === 'ExitPlanMode' && pending.has(message.requestId) &&
            matchesRefusal(message, attempts.get(submitting)?.get(message.requestId))) {
          unlock(options.submittingPermissions, chatId, message.requestId)
        }
        return true
      }
      // A different client already submitted this decision before we connected.
      const locked = submitting ?? new Set<string>()
      locked.add(message.requestId)
      options.submittingPermissions.set(chatId, locked)
      return true
    }
  }

  if (options && message.type === 'error' && typeof message.requestId === 'string' &&
    (message.permissionType === 'tool' || message.permissionType === 'computer_use')) {
    if (message.permissionType === 'tool' &&
      (requests?.has(message.requestId) || submitting?.has(message.requestId))) {
      const attempt = submitting && attempts.get(submitting)?.get(message.requestId)
      if (message.approvalOutcome === 'rejected') {
        if (requests?.has(message.requestId) && matchesRefusal(message, attempt)) {
          unlock(options.submittingPermissions, chatId, message.requestId)
        }
      } else if (message.approvalOutcome === 'uncertain') {
        const locked = submitting ?? new Set<string>()
        locked.add(message.requestId)
        if (attempt?.status === 'local' && (attempt.inputAttemptId || attempt.requestInstanceId) &&
            (message.inputAttemptId === undefined || message.inputAttemptId === attempt.inputAttemptId)) {
          attempt.status = 'uncertain'
        } else if (!attempt && validAttemptId(message.inputAttemptId)) {
          rememberAttempt(locked, { chatId, requestId: message.requestId, inputAttemptId: message.inputAttemptId, status: 'observed' })
        }
        options.submittingPermissions.set(chatId, locked)
        requestOwnerSync(chatId, options)
      }
    }
    return true
  }

  if (message.type === 'permission_resolved') {
    if (message.permissionType !== 'tool' || typeof message.requestId !== 'string' || !message.requestId) return true
    settle(message.requestId)
    runtime.pendingPermissionCount = pendingPermissions.get(chatId)?.size ?? 0
    if (!runtime.pendingPermissionCount) {
      pendingPermissions.delete(chatId)
      if (runtime.state === 'permission_pending') runtime.state = 'thinking'
    }
    return true
  }

  if (message.type !== 'permission_requests_snapshot') return false
  // Partial snapshots carry turn activity, but only valid explicit tool IDs can settle tools.
  if (typeof message.turnActive !== 'boolean' || !['toolRequestIds', 'computerUseRequestIds'].every(key =>
    message[key] === undefined || (Array.isArray(message[key]) &&
      message[key].every((id: unknown) => typeof id === 'string' && id.length > 0)),
  )) return true
  const pending = Array.isArray(message.toolRequestIds) ? new Set<string>(message.toolRequestIds) : undefined
  if (pending) {
    for (const id of new Set([...(requests ?? []), ...(submitting ?? [])])) {
      if (!pending.has(id)) settle(id)
    }
    if (requests) replaceImPermissionIds(requests, pending, runtime)
    if (pending.size) pendingPermissions.set(chatId, requests ?? pending)
    else pendingPermissions.delete(chatId)
  }
  runtime.pendingPermissionCount = pendingPermissions.get(chatId)?.size ?? 0
  if (runtime.pendingPermissionCount) {
    runtime.state = 'permission_pending'
  } else if (!message.turnActive) {
    runtime.state = 'idle'
  } else if (runtime.state === 'idle' || runtime.state === 'permission_pending') {
    runtime.state = 'thinking'
  }
  if (pending) options?.onToolSnapshot?.(pending)
  return true
}
