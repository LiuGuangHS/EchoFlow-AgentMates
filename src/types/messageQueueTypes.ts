import type { SessionId } from './ids.js'

export type QueueOperation = 'enqueue' | 'dequeue' | 'remove' | 'popAll'

export type QueueOperationMessage = {
  type: 'queue-operation'
  timestamp: string
  sessionId: SessionId
} & (
  | { operation: QueueOperation; content?: string; source_uuid?: string }
  | { operation: 'consumed'; source_uuid: string; content?: never }
)
