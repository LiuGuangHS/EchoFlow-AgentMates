import { createHash } from 'node:crypto'
import { z } from 'zod/v4'
import type { QueuedCommand } from '../types/textInputTypes.js'
import { scheduledTaskMessageInputSchema, type ScheduledTaskMetadata } from './scheduledTaskMessage.js'
import { formatSessionCollaborationPrompt, parseSessionCollaborationEnvelope } from './sessionCollaborationEnvelope.js'

export const sessionMessageInputSchema = z.strictObject({
  subtype: z.literal('enqueue_session_message'),
  message_id: z.string().min(1).max(200),
  sender_session_id: z.string().min(1).max(200),
  text: z.string().min(1).max(32_000),
  start_if_idle: z.boolean().optional(),
})

type Receipt = { message_id: string; status: 'queued' | 'consumed'; duplicate: boolean }
type DeliveryResult = Receipt | { message_id: string; status: 'unknown'; duplicate?: never }
const consumers = new Map<string, () => void>()
const scheduledMessages = new Map<string, ScheduledTaskMetadata>()

export function getPendingScheduledTask(uuid: string | undefined): ScheduledTaskMetadata | undefined {
  return uuid ? scheduledMessages.get(uuid) : undefined
}

/** Called only where the existing command lifecycle marks a prompt started. */
export function consumeSessionMessage(uuid: string): void {
  consumers.get(uuid)?.()
  consumers.delete(uuid)
  scheduledMessages.delete(uuid)
}

export function sessionMessageUuid(messageId: string): `${string}-${string}-${string}-${string}-${string}` {
  const hash = createHash('sha256').update('desktop-session-message:' + messageId).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

export function isPendingSessionMessage(uuid: string | undefined): boolean {
  return uuid !== undefined && consumers.has(uuid)
}

export function createSessionMessageInbox(
  enqueue: (command: QueuedCommand) => void,
  receipt: (value: Receipt & { status: 'consumed' }) => void,
  history: readonly unknown[] = [],
) {
  const deliveryHistory = new Map<string, 'consumed' | 'unknown'>()
  function restore(raw: unknown) {
    if (!raw || typeof raw !== 'object') return
    const message = raw as {
      type?: string; uuid?: string; operation?: string; source_uuid?: string; content?: unknown
      attachment?: { type?: string; source_uuid?: string }
    }
    if (message.type === 'user' && message.uuid) deliveryHistory.set(message.uuid, 'consumed')
    if (message.type === 'attachment' && message.attachment?.type === 'queued_command' && message.attachment.source_uuid) {
      deliveryHistory.set(message.attachment.source_uuid, 'consumed')
    }
    if (message.type !== 'queue-operation') return
    if (message.operation === 'consumed' && message.source_uuid) {
      deliveryHistory.set(message.source_uuid, 'consumed')
    } else if (message.operation === 'enqueue') {
      // Older external transcripts kept only the enqueue envelope for a
      // mid-turn delivery. It cannot prove either consumption or cancellation.
      const legacy = parseSessionCollaborationEnvelope(message.content)
      const uuid = legacy ? sessionMessageUuid(legacy.messageId) : message.source_uuid
      if (uuid && !deliveryHistory.has(uuid)) deliveryHistory.set(uuid, 'unknown')
    }
  }
  for (const raw of history) restore(raw)
  const messages = new Map<string, { sender: string; text: string; status: Receipt['status']; uuid: string }>()
  return {
    restore,
    accept(raw: unknown, persisted: boolean | 'unknown' = false): DeliveryResult {
      const input = z.union([sessionMessageInputSchema, scheduledTaskMessageInputSchema]).parse(raw)
      const scheduled = input.subtype === 'enqueue_scheduled_task' ? input.scheduled_task : undefined
      const sender = input.subtype === 'enqueue_session_message' ? input.sender_session_id : JSON.stringify(scheduled)
      const uuid = sessionMessageUuid(input.message_id)
      const prior = deliveryHistory.get(uuid)
      if (persisted === 'unknown' || (!persisted && prior === 'unknown')) {
        return { message_id: input.message_id, status: 'unknown' }
      }
      if (persisted || prior === 'consumed') {
        return { message_id: input.message_id, status: 'consumed', duplicate: true }
      }
      const existing = messages.get(input.message_id)
      if (existing) {
        if (existing.sender !== sender || existing.text !== input.text) {
          throw new Error('Session message ID already belongs to different content')
        }
        return { message_id: input.message_id, status: existing.status, duplicate: true }
      }
      if (messages.size >= 10_000 || [...messages.values()].filter(m => m.status === 'queued').length >= 50) {
        throw new Error('Session message inbox is full')
      }
      const entry = { sender, text: input.text, status: 'queued' as Receipt['status'], uuid }
      messages.set(input.message_id, entry)
      if (scheduled) scheduledMessages.set(uuid, scheduled)
      consumers.set(uuid, () => {
        entry.status = 'consumed'
        receipt({ message_id: input.message_id, status: 'consumed', duplicate: false })
      })
      try {
        enqueue({
          mode: 'prompt', priority: 'next', uuid, isMeta: !scheduled, skipSlashCommands: true,
          origin: { kind: 'channel', server: scheduled ? 'scheduled-task' : 'session-collaboration' },
          value: input.subtype === 'enqueue_scheduled_task' ? input.text : formatSessionCollaborationPrompt({ senderSessionId: input.sender_session_id, messageId: input.message_id, text: input.text }),
        })
      } catch (error) {
        consumers.delete(uuid)
        scheduledMessages.delete(uuid)
        messages.delete(input.message_id)
        throw error
      }
      return { message_id: input.message_id, status: 'queued', duplicate: false }
    },
    cancelQueued(remove: (predicate: (command: QueuedCommand) => boolean) => QueuedCommand[]) {
      const queued = new Map([...messages].filter(([, entry]) => entry.status === 'queued').map(([id, entry]) => [entry.uuid, id]))
      const removed = remove(command => command.uuid !== undefined && queued.has(command.uuid))
      for (const command of removed) {
        const id = queued.get(command.uuid!)!
        consumers.delete(command.uuid!)
        scheduledMessages.delete(command.uuid!)
        messages.delete(id)
      }
      return removed.length
    },
    dispose() {
      for (const { uuid } of messages.values()) {
        consumers.delete(uuid)
        scheduledMessages.delete(uuid)
      }
      messages.clear()
    },
  }
}
