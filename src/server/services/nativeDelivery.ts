import { createHash } from 'node:crypto'
import { z } from 'zod/v4'
import { NativeHistoryMismatchError, type ResumeSessionInput } from '../runtime/contract.js'
import type { ServerMessage } from '../ws/events.js'

export type NativeDelivery = Omit<Extract<ServerMessage, { type: 'native_delivery' }>, 'type'>
export type NativeCheckpoint = NonNullable<ResumeSessionInput['nativeCheckpoint']>
export const nativeHistory = Symbol('nativeHistory')

const receipt = z.object({
  schemaVersion: z.literal(1),
  nativeSessionId: z.string(),
  messageUuid: z.string().min(1).max(512),
  state: z.enum(['prepared', 'accepted', 'consumed', 'completed', 'cancelled', 'error']),
  recovered: z.boolean().optional(),
})

type StoredReceipt = Pick<z.infer<typeof receipt>, 'messageUuid' | 'state' | 'recovered'>
export type NativeReceipt = Omit<StoredReceipt, 'recovered'>

export function terminalDelivery(state: NativeDelivery['state'] | 'prepared') {
  return state === 'completed' || state === 'cancelled' || state === 'error'
}

export function validateReceipt(previous: NativeDelivery | undefined, next: StoredReceipt) {
  if (!previous || previous.messageUuid !== next.messageUuid || terminalDelivery(previous.state) ||
      previous.state === 'not_sent') throw new NativeHistoryMismatchError()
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
  let tracked = false
  let found: NativeDelivery | undefined

  function consume(entry: Record<string, unknown>) {
    if (entry.type === 'native-delivery') {
      const parsed = receipt.safeParse(entry)
      if (!parsed.success || parsed.data.nativeSessionId !== nativeSessionId) throw new NativeHistoryMismatchError()
      const { messageUuid, state, recovered } = parsed.data
      if (state === 'prepared') {
        if (recovered || prepared === messageUuid || last?.messageUuid === messageUuid ||
            (tracked && last && !terminalDelivery(last.state))) throw new NativeHistoryMismatchError()
        prepared = messageUuid
        if (lookup === messageUuid) found = { messageUuid, state: 'not_sent' }
        return
      }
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
    if (entry.type === 'user') {
      if (typeof message.content !== 'string' || (prepared && prepared !== tail) ||
          (tracked && last && !terminalDelivery(last.state))) {
        throw new NativeHistoryMismatchError()
      }
      tracked = prepared === tail
      prepared = undefined
      inputs.update(JSON.stringify([tail, message.content]))
      reply = createHash('sha256')
      replyLength = 0
      last = { messageUuid: tail, state: 'unknown' }
      if (lookup === tail) found = last
      return
    }
    if (!last || terminalDelivery(last.state) || !Array.isArray(message.content)) throw new NativeHistoryMismatchError()
    for (const block of message.content) {
      if (block?.type !== 'text' || typeof block.text !== 'string') throw new NativeHistoryMismatchError()
      reply.update(block.text)
      replyLength += block.text.length
    }
  }

  function finish() {
    const checkpoint: NativeCheckpoint = { inputsHash: inputs.digest('hex') }
    if (last) checkpoint.last = { messageUuid: last.messageUuid, replyLength, replyHash: reply.digest('hex') }
    return { checkpoint, last, prepared, tracked, found }
  }
  return { consume, finish }
}

export type NativeHistory = ReturnType<ReturnType<typeof nativeHistoryReader>['finish']>
