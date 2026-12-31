import type { SessionDelegationBatch, SessionModelChange, SessionRuntimeSelection } from '../../shared/sessionDelegation.js'

export type CollaborationState = 'queued' | 'running' | 'idle' | 'blocked' | 'completed' | 'failed' | 'stopped'
export type CollaborationMessage = {
  id: string
  sourceSessionId: string
  targetSessionId: string
  content: string
  kind: 'message' | 'assignment' | 'completed' | 'blocked' | 'failed'
  status: 'queued' | 'accepted' | 'consumed' | 'cancelled'
  createdAt: string
  revision?: number
  error?: string
  errorCode?: string
  /** Persisted immediately before writing to the CLI. A crash here leaves delivery uncertain. */
  deliveryStarted?: true
  deliveryOutcome?: 'unknown'
}

export type CollaborationMember = {
  sessionId: string
  rootSessionId: string
  parentSessionId: string | null
  state: CollaborationState
  stopped: boolean
  result?: string
  /** Observed successful root result; absent on historical records with no evidence. */
  completedAt?: string
  completionResultId?: string
  /** This completion uses the scheduled run's notification policy. */
  scheduledResult?: true
  /** Display title, attached at snapshot time so tool results render names immediately. */
  title?: string
  runtime?: SessionRuntimeSelection
  continuationId?: string
  continuationSourceSessionId?: string
}

export type StoredBatch = SessionDelegationBatch & { input: string; stopEpoch: number }

export type CollaborationStore = {
  version: 1
  revision: number
  members: Record<string, CollaborationMember>
  messages: CollaborationMessage[]
  stopEpochs?: Record<string, number>
  batches?: Record<string, StoredBatch>
  modelChanges?: Record<string, SessionModelChange & { input: string; continuations?: string[]; stopEpoch?: number }>
  creations?: Record<string, {
    input: string
    rootSessionId?: string
    stopEpoch?: number
    result?: { sessionId: string; workDir?: string; messageId: string; title?: string }
    failure?: { message: string; code: string; status: number }
  }>
}

/** Versionless fixtures are the forward-compatible pre-release v0 shape. Unknown fields survive writes. */
export function migrateCollaborationStore(value: unknown): CollaborationStore {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid collaboration state')
  const source = value as Record<string, unknown>
  if (source.version !== undefined && source.version !== 1) throw new Error('Unsupported collaboration state version')
  if (!source.members || typeof source.members !== 'object' || Array.isArray(source.members) || !Array.isArray(source.messages)) {
    throw new Error('Invalid collaboration state records')
  }
  for (const [id, member] of Object.entries(source.members)) {
    if (!member || typeof member !== 'object' || member.sessionId !== id || typeof member.rootSessionId !== 'string' ||
      !['queued', 'running', 'idle', 'blocked', 'completed', 'failed', 'stopped'].includes(member.state) ||
      (member.title !== undefined && typeof member.title !== 'string') ||
      (member.scheduledResult !== undefined && member.scheduledResult !== true) ||
      (member.completedAt !== undefined && (typeof member.completedAt !== 'string' || !Number.isFinite(Date.parse(member.completedAt)))) ||
      (member.completionResultId !== undefined && typeof member.completionResultId !== 'string')) throw new Error('Invalid collaboration member')
  }
  for (const message of source.messages) {
    if (!message || typeof message.id !== 'string' || typeof message.sourceSessionId !== 'string' ||
      typeof message.targetSessionId !== 'string' || typeof message.content !== 'string' ||
      !['queued', 'accepted', 'consumed', 'cancelled'].includes(message.status) ||
      (message.deliveryStarted !== undefined && (message.deliveryStarted !== true || message.status !== 'accepted')) ||
      (message.deliveryOutcome !== undefined && message.deliveryOutcome !== 'unknown')) throw new Error('Invalid collaboration message')
  }
  for (const field of ['batches', 'modelChanges'] as const) {
    if (source[field] !== undefined && (!source[field] || typeof source[field] !== 'object' || Array.isArray(source[field]))) throw new Error(`Invalid collaboration ${field}`)
  }
  const revision = Math.max(typeof source.revision === 'number' ? source.revision : 0, source.messages.length ? 1 : 0)
  return { ...source, version: 1, revision, batches: (source.batches ?? {}) as CollaborationStore['batches'], modelChanges: (source.modelChanges ?? {}) as CollaborationStore['modelChanges'],
    members: source.members as CollaborationStore['members'], messages: source.messages.map(message => ({ ...message, revision: message.revision ?? revision })) as CollaborationMessage[] }
}
