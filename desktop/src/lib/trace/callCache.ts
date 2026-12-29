import { sessionsApi } from '../../api/sessions'
import { getBaseUrl } from '../../api/client'
import { connectionSignal } from '../../api/connectionLifetime'
import { getCallStatus } from '../traceViewModel'
import type { TraceCallRecord } from '../../types/trace'

const callCache = new Map<string, { call: TraceCallRecord; bytes: number }>()
const pendingReads = new Map<string, { owner: AbortSignal; promise: Promise<TraceCallRecord | null> }>()
let cachedBytes = 0
const TRACE_CALL_CACHE_MAX_BYTES = 16 * 1024 * 1024
const TRACE_CALL_CACHE_MAX_ENTRIES = 32

export async function fetchTraceCallDetail(
  sessionId: string,
  callId: string,
  revisionKey?: string,
  /** Record locator from `/trace/near`; reaches calls outside the indexed window. */
  at?: string,
): Promise<TraceCallRecord | null> {
  // revisionKey is the call's own content, not the session revision. Callers pass
  // the same key for an unchanged call, so a sibling span does not bust this cache.
  const prefix = `${getBaseUrl()}\0${sessionId}\0${callId}\0`
  const key = `${prefix}${JSON.stringify([revisionKey, at])}`
  const cached = callCache.get(key)
  if (cached) {
    callCache.delete(key)
    callCache.set(key, cached)
    return cached.call
  }
  const owner = connectionSignal()
  const pending = pendingReads.get(key)
  if (pending?.owner === owner) return pending.promise
  for (const existingKey of callCache.keys()) {
    if (existingKey.startsWith(prefix)) removeCachedCall(existingKey)
  }

  const promise = read().catch(() => null)
  pendingReads.set(key, { owner, promise })
  try {
    return await promise
  } finally {
    if (pendingReads.get(key)?.promise === promise) pendingReads.delete(key)
  }

  async function read(): Promise<TraceCallRecord | null> {
    const result = await sessionsApi.getTraceCall(sessionId, callId, at)
    if (owner.aborted || pendingReads.get(key)?.promise !== promise) return null
    const call = result?.call
    if (!call) return null
    if (call.id !== callId || call.sessionId !== sessionId || getCallStatus(call) === 'pending') return call
    const bytes = estimateRetainedBytes(call)
    if (bytes <= TRACE_CALL_CACHE_MAX_BYTES) {
      removeCachedCall(key)
      callCache.set(key, { call, bytes })
      cachedBytes += bytes
      while (callCache.size > TRACE_CALL_CACHE_MAX_ENTRIES || cachedBytes > TRACE_CALL_CACHE_MAX_BYTES) {
        const oldestKey = callCache.keys().next().value
        if (oldestKey === undefined) break
        removeCachedCall(oldestKey)
      }
    }
    return call
  }
}

export function clearTraceCallCache(): void {
  pendingReads.clear()
  callCache.clear()
  cachedBytes = 0
}

function removeCachedCall(key: string): void {
  const entry = callCache.get(key)
  if (!entry) return
  cachedBytes -= entry.bytes
  callCache.delete(key)
}

// Count strings and parsed semantic payloads without serializing a second copy.
// This is a conservative retention budget, not an exact JS heap measurement.
function estimateRetainedBytes(value: unknown): number {
  let bytes = 0
  const seen = new WeakSet<object>()
  function visit(item: unknown, depth: number): void {
    if (bytes > TRACE_CALL_CACHE_MAX_BYTES) return
    if (typeof item === 'string') bytes += 32 + item.length * 2
    else if (item && typeof item === 'object') {
      if (seen.has(item)) return
      seen.add(item)
      if (depth > 128) {
        bytes = TRACE_CALL_CACHE_MAX_BYTES + 1
        return
      }
      bytes += 64
      for (const key in item) {
        if (!Object.prototype.hasOwnProperty.call(item, key)) continue
        bytes += 16 + key.length * 2
        visit((item as Record<string, unknown>)[key], depth + 1)
        if (bytes > TRACE_CALL_CACHE_MAX_BYTES) break
      }
    } else bytes += 8
  }
  visit(value, 0)
  return bytes
}
