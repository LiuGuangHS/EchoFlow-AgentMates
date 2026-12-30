import { open, stat, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { HISTORY_RECORD_BYTES as MAX_RECORD_BYTES, withHistoryReadBudget } from './boundedSessionHistory.js'
import { ApiError } from '../middleware/errorHandler.js'
import { LEGACY_PERSISTED_TAGS } from '../../shared/brandCompatibility.js'

const MAX_PROJECTION_BYTES = 3 * 1024 * 1024
const MAX_PROJECTION_ENTRIES = 10_000
const WINDOW_BYTES = 4096
const CHUNK_BYTES = 128 * 1024
type RecordCheck = { start: number; end: number; hash: string | null }
type Projection = {
  messages: Record<string, unknown>[]
  complete: boolean
  sourceVersion: string
  readBytes: number
}
type CachedProjection = Projection & {
  completeRecords: boolean
  identity: string
  size: number
  indexedBytes: number
  firstHash: string
  boundaryHash: string
  checks: RecordCheck[]
  bytes: number
}
const cache = new Map<string, CachedProjection>()
type Scan = { result: Promise<Projection>; controller: AbortController; readers: number }
const pending = new Map<string, Scan>()

function historyChanged() {
  return new ApiError(503, 'Workflow history changed during the read', 'WORKFLOW_HISTORY_INCOMPLETE')
}

// Growth can accompany a rewrite between the two cached windows. Recheck
// adjacent evidence records in batches without retaining conversation bodies.
async function recordsUnchanged(handle: FileHandle, checks: RecordCheck[], signal: AbortSignal) {
  let index = 0
  while (index < checks.length) {
    signal.throwIfAborted()
    const { start } = checks[index]!
    let end = checks[index]!.end
    let next = index + 1
    while (next < checks.length) {
      const record = checks[next]!
      if (record.start !== end - 1 || record.end - start > CHUNK_BYTES) break
      end = record.end
      next++
    }
    const bytes = Buffer.allocUnsafe(end - start)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, start)
    if (bytesRead !== bytes.length) throw historyChanged()
    for (; index < next; index++) {
      const check = checks[index]!
      const line = bytes.subarray(check.start - start, check.end - start)
      if (check.hash === null) {
        // Oversized records remain invalid until their first excess byte is split off.
        if (line.includes(10)) return false
      } else if (createHash('sha256').update(line).digest('hex') !== check.hash) {
        return false
      }
    }
  }
  return true
}

function indexRecord(line: Buffer, state: CachedProjection) {
  const wasComplete = state.complete
  const count = state.messages.length
  let entry: unknown
  try { entry = JSON.parse(line.toString('utf8')) } catch { state.complete = false }
  if (entry && typeof entry === 'object') collectWorkflowEvidence(entry as Record<string, unknown>, state)
  // Only evidence and the first rejected record affect the projection. Include
  // both delimiters so joining the record to a neighbor invalidates the cache.
  if (state.messages.length === count && (!wasComplete || state.complete)) return
  const hash = createHash('sha256')
  if (state.indexedBytes) hash.update('\n')
  state.checks.push({
    start: Math.max(0, state.indexedBytes - 1),
    end: state.indexedBytes + line.length + 1,
    hash: hash.update(line).update('\n').digest('hex'),
  })
}

/** A bounded, incremental source for workflow lifecycle reconstruction. */
export async function readWorkflowTranscriptProjection(filePath: string, signal?: AbortSignal): Promise<Projection> {
  signal?.throwIfAborted()
  let scan = pending.get(filePath)
  if (!scan || scan.controller.signal.aborted) {
    const controller = new AbortController()
    const result = withHistoryReadBudget(controller.signal, () => readProjection(filePath, controller.signal), 'metadata')
      .finally(() => {
        if (pending.get(filePath)?.controller === controller) pending.delete(filePath)
      })
    scan = { controller, result, readers: 0 }
    pending.set(filePath, scan)
  }
  scan.readers++
  const { result, controller } = scan
  let cancel: (() => void) | undefined
  try {
    if (!signal) return await result
    return await new Promise<Projection>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      result.then(resolve, reject)
    })
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel)
    if (--scan.readers === 0 && signal?.aborted) controller.abort()
  }
}

async function readProjection(filePath: string, signal: AbortSignal): Promise<Projection> {
  const handle = await open(filePath, 'r')
  try {
    const before = await handle.stat({ bigint: true })
    const size = Number(before.size)
    const identity = `${before.dev}:${before.ino}`
    const sourceVersion = `${identity}:${size}:${before.mtimeNs}:${before.ctimeNs}`
    const previous = cache.get(filePath)
    if (previous?.sourceVersion === sourceVersion) {
      cache.delete(filePath)
      cache.set(filePath, previous)
      return { ...previous, readBytes: 0 }
    }
    async function windowHash(end: number) {
      const length = Math.min(WINDOW_BYTES, end)
      const bytes = Buffer.alloc(length)
      const result = await handle.read(bytes, 0, length, end - length)
      if (result.bytesRead !== length) throw historyChanged()
      return createHash('sha256').update(bytes).digest('hex')
    }
    const canAppend = previous?.identity === identity && size > previous.size &&
      await windowHash(Math.min(WINDOW_BYTES, previous.size)) === previous.firstHash &&
      await windowHash(previous.indexedBytes) === previous.boundaryHash &&
      await recordsUnchanged(handle, previous.checks, signal)
    const state: CachedProjection = {
      messages: canAppend ? [...previous.messages] : [],
      complete: canAppend ? previous.completeRecords : true,
      completeRecords: canAppend ? previous.completeRecords : true,
      bytes: canAppend ? previous.bytes : 0,
      indexedBytes: canAppend ? previous.indexedBytes : 0,
      checks: canAppend ? [...previous.checks] : [],
      sourceVersion, identity, size, firstHash: '', boundaryHash: '', readBytes: 0,
    }
    let position = state.indexedBytes
    let parts: Buffer[] = []
    let lineBytes = 0
    let skipping = false
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES)
    while (position < size) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position)
      if (!bytesRead) throw historyChanged()
      state.readBytes += bytesRead
      let start = 0
      while (start < bytesRead) {
        const newline = chunk.indexOf(10, start)
        const end = newline >= 0 && newline < bytesRead ? newline : bytesRead
        lineBytes += end - start
        if (lineBytes > MAX_RECORD_BYTES) { skipping = true; parts = [] }
        if (!skipping) parts.push(Buffer.from(chunk.subarray(start, end)))
        if (end < bytesRead) {
          if (skipping) {
            if (state.complete) {
              const offset = state.indexedBytes
              state.checks.push({ start: offset, end: offset + MAX_RECORD_BYTES + 1, hash: null })
            }
            state.complete = false
          } else if (lineBytes) {
            indexRecord(Buffer.concat(parts, lineBytes), state)
          }
          state.indexedBytes = position + end + 1
          parts = []; lineBytes = 0; skipping = false
        }
        start = end + 1
      }
      position += bytesRead
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    // A partial tail is retried from its start on the next append.
    state.completeRecords = state.complete
    if (lineBytes) state.complete = false
    state.firstHash = await windowHash(Math.min(WINDOW_BYTES, size))
    state.boundaryHash = await windowHash(state.indexedBytes)
    const after = await handle.stat({ bigint: true })
    const current = await stat(filePath, { bigint: true })
    if (after.dev !== before.dev || after.ino !== before.ino || current.dev !== before.dev || current.ino !== before.ino ||
      after.size < before.size || current.size < before.size ||
      (after.size === before.size && (after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs)) ||
      (current.size === before.size && (current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs))) {
      throw historyChanged()
    }
    signal.throwIfAborted()
    cache.delete(filePath)
    cache.set(filePath, state)
    while (cache.size > 4) cache.delete(cache.keys().next().value!)
    return state
  } finally { await handle.close() }
}

function collectWorkflowEvidence(entry: Record<string, unknown>, state: CachedProjection) {
  // Parse only bounded records; retain lifecycle evidence, never conversation bodies.
  // The existing service remains the structured interpreter for these candidates.
  const pending: unknown[] = [entry]
  let relevant = entry.type === LEGACY_PERSISTED_TAGS.taskNotificationEntryPrevious || entry.type === LEGACY_PERSISTED_TAGS.taskNotificationEntry || entry.type === 'agentmates-task-notification'
  let nodes = 0
  while (pending.length && !relevant && nodes++ < 16_384) {
    const value = pending.pop()
    if (typeof value === 'string') {
      relevant = value.includes('<task-notification>') || value.includes('local_workflow') || value.includes('async_launched')
    } else if (value && typeof value === 'object') {
      for (const nested of Object.values(value)) pending.push(nested)
    }
  }
  if (pending.length && !relevant) state.complete = false
  if (!relevant) return
  const bytes = Buffer.byteLength(JSON.stringify(entry))
  if (state.bytes + bytes > MAX_PROJECTION_BYTES || state.messages.length >= MAX_PROJECTION_ENTRIES) {
    state.complete = false
    return
  }
  state.bytes += bytes
  state.messages.push(entry)
}
