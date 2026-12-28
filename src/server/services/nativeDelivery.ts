import { createHash } from 'node:crypto'
import { z } from 'zod/v4'
import { NativeHistoryMismatchError, type ResumeSessionInput } from '../runtime/contract.js'
import type { ServerMessage } from '../ws/events.js'

export type NativeDelivery = Omit<Extract<ServerMessage, { type: 'native_delivery' }>, 'type'>
export type NativeCheckpoint = NonNullable<ResumeSessionInput['nativeCheckpoint']>
export const nativeHistory = Symbol('nativeHistory')

// Keep the exact version read before opening off the wire and out of session metadata.
export const runtimeTranscriptVersion = Symbol('runtimeTranscriptVersion')

const receipt = z.object({
  schemaVersion: z.literal(1),
  nativeSessionId: z.string(),
  messageUuid: z.string().min(1).max(512),
  state: z.enum(['prepared', 'not_sent', 'accepted', 'consumed', 'completed', 'cancelled', 'error']),
  requiresDispatch: z.literal(true).optional(),
  recovered: z.boolean().optional(),
})

type StoredReceipt = Pick<z.infer<typeof receipt>, 'messageUuid' | 'state' | 'recovered'>
export type NativeReceipt = Omit<StoredReceipt, 'recovered'> & { requiresDispatch?: true }

export function terminalDelivery(state: NativeDelivery['state'] | 'prepared') {
  return state === 'completed' || state === 'cancelled' || state === 'error' || state === 'not_sent'
}

export function validateReceipt(previous: NativeDelivery | undefined, next: StoredReceipt) {
  if (!previous || previous.messageUuid !== next.messageUuid || terminalDelivery(previous.state)) {
    throw new NativeHistoryMismatchError()
  }
  if (next.state === 'not_sent') {
    if (previous.state === 'unknown' && !next.recovered) return
    throw new NativeHistoryMismatchError()
  }
  if (next.recovered) {
    if (terminalDelivery(next.state)) return
    throw new NativeHistoryMismatchError()
  }
  if (next.state === 'accepted' && previous.state === 'unknown') return
  if (next.state === 'consumed' && previous.state === 'accepted') return
  if (terminalDelivery(next.state) && previous.state === 'consumed') return
  throw new NativeHistoryMismatchError()
}

// Reduce the product transcript in file order. Keep hashes and one receipt,
// never a second copy of the conversation or an unbounded set of input IDs.
export function nativeHistoryReader(nativeSessionId: string, lookup?: string) {
  const inputs = createHash('sha256')
  let reply = createHash('sha256')
  let replyLength = 0
  let tail: string | null = null
  let last: NativeDelivery | undefined
  let prepared: string | undefined
  let requiresDispatch = false
  let tracked = false
  let found: NativeDelivery | undefined
  let pending: { messageUuid: string; text: string; tracked: boolean } | undefined
  let unsent: string | undefined

  // Only new reservations promise a synced dispatch record before host.send.
  // Legacy user-only tails must still participate in the worker checkpoint.
  function includeInput() {
    if (!pending) return
    if (requiresDispatch) throw new NativeHistoryMismatchError()
    const { messageUuid, text } = pending
    tracked = pending.tracked
    pending = undefined
    inputs.update(JSON.stringify([messageUuid, text]))
    reply = createHash('sha256')
    replyLength = 0
    last = { messageUuid, state: 'unknown' }
    if (lookup === messageUuid) found = last
  }

  function consume(entry: Record<string, unknown>) {
    if (entry.type === 'native-dispatch') {
      if (!requiresDispatch || !pending || entry.schemaVersion !== 1 ||
          entry.nativeSessionId !== nativeSessionId || pending.messageUuid !== entry.messageUuid) {
        throw new NativeHistoryMismatchError()
      }
      requiresDispatch = false
      return
    }
    if (entry.type === 'native-delivery') {
      const parsed = receipt.safeParse(entry)
      if (!parsed.success || parsed.data.nativeSessionId !== nativeSessionId) throw new NativeHistoryMismatchError()
      const { messageUuid, state, recovered } = parsed.data
      if (state !== 'prepared' && parsed.data.requiresDispatch) throw new NativeHistoryMismatchError()
      if (state === 'not_sent') {
        if (!pending?.tracked || pending.messageUuid !== messageUuid || recovered) throw new NativeHistoryMismatchError()
        requiresDispatch = false
        pending = undefined
        unsent = messageUuid
        if (lookup === messageUuid) found = { messageUuid, state }
        return
      }
      includeInput()
      if (state === 'prepared') {
        if (recovered || prepared === messageUuid || unsent === messageUuid || last?.messageUuid === messageUuid ||
            (tracked && last && !terminalDelivery(last.state))) throw new NativeHistoryMismatchError()
        prepared = messageUuid
        requiresDispatch = !!parsed.data.requiresDispatch
        if (lookup === messageUuid) found = { messageUuid, state: 'not_sent' }
        return
      }
      if (unsent) throw new NativeHistoryMismatchError()
      validateReceipt(last, parsed.data)
      last = { messageUuid, state, ...(recovered && { recovered }) }
      if (lookup === messageUuid) found = last
      return
    }
    if (entry.type !== 'user' && entry.type !== 'assistant') return
    if (entry.isMeta || entry.isSynthetic || entry.isSidechain) return
    if (typeof entry.uuid !== 'string' || !entry.uuid || entry.parentUuid !== tail || entry.forkedFrom) {
      throw new NativeHistoryMismatchError()
    }
    tail = entry.uuid
    const message = entry.message as { role?: unknown; content?: unknown } | undefined
    if (message?.role !== entry.type) throw new NativeHistoryMismatchError()
    includeInput()
    if (entry.type === 'user') {
      if (typeof message.content !== 'string' || (prepared && prepared !== tail) ||
          (tracked && last && !terminalDelivery(last.state))) {
        throw new NativeHistoryMismatchError()
      }
      unsent = undefined
      pending = { messageUuid: tail, text: message.content, tracked: prepared === tail }
      prepared = undefined
      return
    }
    if (unsent || !last || terminalDelivery(last.state) || !Array.isArray(message.content)) throw new NativeHistoryMismatchError()
    for (const block of message.content) {
      if (block?.type !== 'text' || typeof block.text !== 'string') throw new NativeHistoryMismatchError()
      reply.update(block.text)
      replyLength += block.text.length
    }
  }

  function finish() {
    const staged = requiresDispatch ? pending?.messageUuid : undefined
    if (!staged) includeInput()
    else if (lookup === staged) found = { messageUuid: staged, state: 'unknown' }
    const checkpoint: NativeCheckpoint = { inputsHash: inputs.digest('hex') }
    if (last) checkpoint.last = { messageUuid: last.messageUuid, replyLength, replyHash: reply.digest('hex') }
    return { checkpoint, last, prepared, staged, tracked, found, unsent }
  }
  return { consume, finish }
}

export type NativeHistory = ReturnType<ReturnType<typeof nativeHistoryReader>['finish']>
