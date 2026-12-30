import { open, stat, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { HISTORY_RECORD_BYTES as MAX_RECORD_BYTES, withHistoryReadBudget } from './boundedSessionHistory.js'
import { ApiError } from '../middleware/errorHandler.js'
import { LEGACY_PERSISTED_TAGS } from '../../shared/brandCompatibility.js'

const MAX_PROJECTION_BYTES = 3 * 1024 * 1024
const MAX_PROJECTION_ENTRIES = 10_000
const CHUNK_BYTES = 128 * 1024
type Projection = {
  messages: Record<string, unknown>[]
  complete: boolean
  sourceVersion: string
  /** Bytes scanned for records, excluding the consistency check of cached bytes. */
  readBytes: number
}
type CachedProjection = Projection & {
  completeRecords: boolean
  identity: string
  size: number
  indexedBytes: number
  contentHash: string
  bytes: number
}
const cache = new Map<string, CachedProjection>()
type Scan = { result: Promise<Projection>; controller: AbortController; readers: number }
const pending = new Map<string, Scan>()

function historyChanged() {
  return new ApiError(503, 'Workflow history changed during the read', 'WORKFLOW_HISTORY_INCOMPLETE')
}

// Same-inode growth does not prove a pure append. A rewrite can introduce
// workflow evidence (or malformed JSON) anywhere in a previously ordinary row.
// Verify the prefix sequentially, without parsing or retaining its bodies.
async function verifiedPrefix(handle: FileHandle, previous: CachedProjection, chunk: Buffer, signal: AbortSignal) {
  const hash = createHash('sha256')
  let position = 0
  while (position < previous.size) {
    signal.throwIfAborted()
    const length = Math.min(chunk.length, previous.size - position)
    const { bytesRead } = await handle.read(chunk, 0, length, position)
    if (!bytesRead) throw historyChanged()
    hash.update(chunk.subarray(0, bytesRead))
    position += bytesRead
  }
  return hash.copy().digest('hex') === previous.contentHash ? hash : undefined
}

function indexRecord(line: Buffer, state: CachedProjection) {
  let entry: unknown
  try { entry = JSON.parse(line.toString('utf8')) } catch { state.complete = false }
  if (entry && typeof entry === 'object') collectWorkflowEvidence(entry as Record<string, unknown>, state)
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
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES)
    const prefix = previous?.identity === identity && size > previous.size
      ? await verifiedPrefix(handle, previous, chunk, signal)
      : undefined
    const canAppend = previous !== undefined && prefix !== undefined
    const hash = prefix ?? createHash('sha256')
    const hashedBytes = canAppend ? previous.size : 0
    const state: CachedProjection = {
      messages: canAppend ? [...previous.messages] : [],
      complete: canAppend ? previous.completeRecords : true,
      completeRecords: canAppend ? previous.completeRecords : true,
      bytes: canAppend ? previous.bytes : 0,
      indexedBytes: canAppend ? previous.indexedBytes : 0,
      sourceVersion, identity, size, contentHash: '', readBytes: 0,
    }
    let position = state.indexedBytes
    let parts: Buffer[] = []
    let lineBytes = 0
    let skipping = false
    while (position < size) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position)
      if (!bytesRead) throw historyChanged()
      const bytes = chunk.subarray(0, bytesRead)
      // An unfinished tail is parsed again, but is already in the prefix hash.
      if (position + bytesRead > hashedBytes) {
        hash.update(bytes.subarray(Math.max(0, hashedBytes - position)))
      }
      state.readBytes += bytesRead
      let start = 0
      while (start < bytesRead) {
        const newline = bytes.indexOf(10, start)
        const end = newline < 0 ? bytesRead : newline
        lineBytes += end - start
        if (lineBytes > MAX_RECORD_BYTES) { skipping = true; parts = [] }
        if (!skipping) parts.push(Buffer.from(bytes.subarray(start, end)))
        if (end < bytesRead) {
          if (skipping) {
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
    state.contentHash = hash.digest('hex')
    const after = await handle.stat({ bigint: true })
    const current = await stat(filePath, { bigint: true })
    if (after.dev !== before.dev || after.ino !== before.ino || current.dev !== before.dev || current.ino !== before.ino ||
      after.size < before.size || current.size < before.size ||
      (after.size === before.size && (after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs)) ||
      (current.size === before.size && (current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs))) {
      throw historyChanged()
    }
    // Accept a concurrent append only if the bytes in this snapshot still match.
    if (current.size > before.size) {
      if (!await verifiedPrefix(handle, state, chunk, signal)) throw historyChanged()
      const verified = await stat(filePath, { bigint: true })
      if (verified.dev !== current.dev || verified.ino !== current.ino || verified.size !== current.size ||
        verified.mtimeNs !== current.mtimeNs || verified.ctimeNs !== current.ctimeNs) throw historyChanged()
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
