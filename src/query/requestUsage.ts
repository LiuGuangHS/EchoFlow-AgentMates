import type { query } from '../query.js'
import { accumulateUsage, updateUsage } from '../services/api/claude.js'
import { cacheCreationTokens } from '../services/api/emptyUsage.js'
import { EMPTY_USAGE, normalizeUsage, type NonNullableUsage } from '../services/api/logging.js'
import { SYNTHETIC_MODEL } from '../utils/messages.js'

type QueryEvent = ReturnType<typeof query> extends AsyncIterable<infer Event> ? Event : never

/**
 * Track only this query's own provider calls. Deltas are cumulative snapshots.
 * Keep the latest snapshot until the next request or retry, since message_stop
 * can repeat or be absent on a terminal EOF.
 */
export class QueryUsage {
  private completed?: NonNullableUsage
  private stream?: NonNullableUsage
  private pending?: Readonly<NonNullableUsage>
  private fallback = false

  constructor(private readonly source: 'sdk' | 'fork') {}

  get total(): NonNullableUsage {
    if (!this.pending) return this.completed ?? normalizeUsage(undefined)
    // Reconcile each request before adding it to the previous ones. Keep the
    // stream raw so a later duration update can replace an earlier estimate.
    return accumulateUsage(this.completed ?? EMPTY_USAGE, {
      ...this.pending,
      cache_creation_input_tokens: cacheCreationTokens(this.pending),
    })
  }

  // A truncated tool-only fallback can be filtered before any assistant
  // block is emitted. The provider receipt replaces any visible snapshot.
  readonly onNonStreamingFallbackUsage = (usage: Readonly<NonNullableUsage>) => {
    this.pending = usage
    this.fallback = false
  }

  observe(message: QueryEvent) {
    if (
      message.type === 'stream_request_start' ||
      (message.type === 'system' && message.subtype === 'streaming_fallback')
    ) {
      if (this.pending) this.completed = this.total
      this.pending = undefined
      this.stream = undefined
      this.fallback = message.type === 'system' && message.cause !== 'stream_retry'
    } else if (message.type === 'stream_event') {
      const { event } = message
      if (event?.type === 'message_start') {
        // Opening counters are provisional until the first delta, but a
        // provider may already have supplied a complete receipt.
        if (!this.stream) this.pending = undefined
        this.stream = updateUsage(this.stream ?? EMPTY_USAGE, event.message?.usage)
        if (this.stream.cost) this.pending = this.stream
      } else if (event?.type === 'message_delta') {
        this.stream = updateUsage(this.stream ?? EMPTY_USAGE, event.usage)
        this.pending = this.stream
      }
    } else if (
      message.type === 'assistant' &&
      !this.stream &&
      (this.fallback || this.source === 'fork') &&
      !message.isApiErrorMessage &&
      message.message?.usage &&
      message.message.model !== SYNTHETIC_MODEL
    ) {
      // Forks also accept assistant-only responses. In the SDK, assistant
      // blocks outside a fallback may be replayed history.
      this.pending = normalizeUsage(message.message.usage)
    }
  }
}
