import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { ApiError } from '../middleware/errorHandler.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import type { RuntimeEvent } from '../runtime/contract.js'
import type { RuntimeTurnMessage } from '../ws/events.js'
import { redactDiagnosticText } from './diagnosticRedaction.js'
import { sanitizeRetryDiagnosticText } from '../../services/api/errorUtils.js'

export function runtimeToolName(name: string): string {
  return sanitizeRetryDiagnosticText(redactDiagnosticText(name.slice(0, 256))).trim() || 'tool'
}

// The outer seq belongs to resumable WebSocket delivery. Only expose known
// product fields, never the engine's native records or approval payloads.
export function runtimeTurnMessage(event: RuntimeEvent, turnId: string, origin: 'user' | 'engine'): RuntimeTurnMessage {
  const { sessionId, runId, eventId, at, seq, source, kind } = event
  const runtime: RuntimeTurnMessage['runtime'] = { sessionId, runId, eventId, at, seq, source, kind, turnId, origin }
  switch (event.kind) {
    case 'assistant.delta':
    case 'assistant.thinking':
    case 'assistant.message': runtime.text = event.text; break
    case 'session.state': runtime.state = event.state; break
    case 'commands.changed': runtime.commands = event.commands; break
    case 'session.title': runtime.title = event.title; break
    case 'plan':
      runtime.plan = event.entries
      if (event.planId) runtime.planId = event.planId
      if (event.removed) runtime.removed = true
      break
    case 'turn.completed':
      runtime.reason = event.reason
      if (event.sessionUsage) {
        const { inputTokens, outputTokens } = event.sessionUsage
        runtime.sessionUsage = { inputTokens, outputTokens }
      }
      break
    case 'usage':
      if (event.contextUsed !== undefined) runtime.contextUsed = event.contextUsed
      if (event.contextSize !== undefined) runtime.contextSize = event.contextSize
      if (event.cost) runtime.cost = { amount: event.cost.amount, currency: event.cost.currency }
      break
    case 'tool.started':
      runtime.toolCallId = event.toolCallId
      if (event.toolUseId) runtime.toolUseId = event.toolUseId
      runtime.toolName = runtimeToolName(event.name)
      break
    case 'tool.updated': runtime.toolCallId = event.toolCallId; break
    case 'tool.completed':
      runtime.toolCallId = event.toolCallId
      runtime.isError = event.isError
      if (event.incomplete) runtime.incomplete = true
      if (event.resultSummary) runtime.resultSummary = event.resultSummary
      break
    case 'approval.requested':
      runtime.requestId = event.request.requestId
      if (event.request.toolUseId) runtime.toolUseId = event.request.toolUseId
      runtime.approval = {
        title: event.request.title,
        kind: event.request.kind,
        options: event.request.options.map(({ id, label, effect }) => ({ id, label, effect })),
      }
      break
    case 'approval.resolved':
      runtime.requestId = event.requestId
      runtime.optionId = event.decision.optionId
      break
  }
  return { type: 'runtime_turn', runtime }
}

export function emitRuntimeTurnEvent(event: RuntimeEvent, turnId: string, origin: 'user' | 'engine'): RuntimeTurnMessage {
  const message = runtimeTurnMessage(event, turnId, origin)
  emitSessionTurnEvent({ type: 'output', sessionId: event.sessionId, message })
  return message
}

export type SessionTurnEvent =
  | { type: 'user-input' | 'input-committed' | 'stopped' | 'deleted'; sessionId: string }
  | { type: 'output'; sessionId: string; message: Record<string, any>; scheduledResult?: true }

// The transport owns turn admission. Collaboration observes it without making
// the WebSocket handler depend on its persistence or HTTP implementation.
const events = new EventEmitter()

export function emitSessionTurnEvent(event: SessionTurnEvent): void {
  events.emit('event', event)
}

export function observeSessionTurns(listener: (event: SessionTurnEvent) => void): () => void {
  events.on('event', listener)
  return () => { events.off('event', listener) }
}

type Reservation = { release(): Promise<void> }
export type SessionTurnAdmissionLease = Reservation & { isCurrent?(): boolean }
type AdmissionGuard = (sessionId: string, canAdmit: () => boolean) => Promise<Reservation>
type CapacityProbe = (sessionId: string) => Promise<boolean>
// Even an unconfigured interval needs an identity. A host can start and stop
// while a previously unguarded turn is still preparing its input.
let admissionGuard: { reserve?: AdmissionGuard; hasCapacity?: CapacityProbe } = {}

export function registerSessionTurnAdmissionGuard(reserve: AdmissionGuard, hasCapacity?: CapacityProbe): () => void {
  const guard = { reserve, hasCapacity }
  admissionGuard = guard
  return () => { if (admissionGuard === guard) admissionGuard = {} }
}

export async function hasSessionWorkerCapacity(sessionId: string): Promise<boolean> {
  return admissionGuard.hasCapacity?.(sessionId) ?? true
}

export async function admitSessionUserTurn(
  sessionId: string,
  canAdmit: () => boolean,
  scheduledSignal?: AbortSignal,
): Promise<SessionTurnAdmissionLease> {
  migrationMaintenance.assertAvailable()
  const guard = admissionGuard
  const isCurrent = () => guard === admissionGuard
  const canReserve = () => isCurrent() && !scheduledSignal?.aborted && canAdmit()
  if (!guard.reserve) return { release: async () => {}, isCurrent }
  for (;;) {
    scheduledSignal?.throwIfAborted()
    let lease: Reservation
    try {
      lease = await guard.reserve(sessionId, canReserve)
    } catch (error) {
      // A sibling can claim the last slot after the scheduler's preflight.
      // Only this explicit pre-write refusal can wait under the same occurrence.
      if (!scheduledSignal || !(error instanceof ApiError) || error.code !== 'SESSION_WORKER_CAPACITY') throw error
      await delay(250, undefined, { signal: scheduledSignal })
      migrationMaintenance.assertAvailable()
      if (!canReserve()) throw error
      continue
    }
    if (canReserve()) return { release: () => lease.release(), isCurrent }
    await lease.release()
    throw new ApiError(409, 'Session admission changed before delivery. Retry the turn.', 'SESSION_ADMISSION_CHANGED')
  }
}
