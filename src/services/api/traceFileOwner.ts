import { constants, promises as fs, type Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { parseStoredJson } from '../../utils/jsonRead.js'
import type { TraceCallRecord, TraceEventRecord } from './traceCaptureTypes.js'

export const TRACE_RECORD_BYTES_LIMIT = 2 * 1024 * 1024

export function traceFileIdentity(stats: Pick<Stats, 'dev' | 'ino'>): string | null {
  if (process.platform === 'win32' || stats.ino === 0) return null
  return `${stats.dev}:${stats.ino}`
}

export function sameTraceFileSnapshot(left: Stats, right: Stats): boolean {
  const leftIdentity = traceFileIdentity(left)
  const rightIdentity = traceFileIdentity(right)
  return left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    (leftIdentity === null || rightIdentity === null || leftIdentity === rightIdentity)
}

export const traceOpenFlags = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

// A shared directory can contain unrelated JSONL, including files with a
// generic "call" or "event" tag. Only inspect the first record, never the log.
export async function readTraceOwner(handle: FileHandle, stat: Stats): Promise<string | null> {
  if (!sameTraceFileSnapshot(stat, await handle.stat())) return null
  const limit = Math.min(stat.size, TRACE_RECORD_BYTES_LIMIT + 1)
  const chunks: Buffer[] = []
  let offset = 0
  while (offset < limit) {
    const length = Math.min(limit - offset, offset === 0 ? 4096 : 64 * 1024)
    const buffer = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    if (!bytesRead) return null
    const chunk = buffer.subarray(0, bytesRead)
    const newline = chunk.indexOf(0x0a)
    if (newline !== -1) {
      chunks.push(chunk.subarray(0, newline))
      break
    }
    chunks.push(chunk)
    offset += bytesRead
  }
  if (offset > TRACE_RECORD_BYTES_LIMIT) return null
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  const entry = parseStoredJson(text)
  if (!entry || typeof entry !== 'object') return null
  if ('type' in entry) {
    if (entry.type === 'event' && 'event' in entry && isTraceEventRecordLike(entry.event)) return entry.event.sessionId
    if (entry.type === 'call' && 'record' in entry && isTraceCallRecordLike(entry.record)) return entry.record.sessionId
    return null
  }
  return isTraceCallRecordLike(entry) ? entry.sessionId : null
}

export async function traceFileOwner(filePath: string, stat: Stats): Promise<string | null> {
  if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0) return null
  const handle = await fs.open(filePath, constants.O_RDONLY | traceOpenFlags)
  try {
    return await readTraceOwner(handle, stat)
  } finally {
    await handle.close()
  }
}

export function isTraceCallRecordLike(value: unknown): value is TraceCallRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<TraceCallRecord>
  return typeof record.id === 'string'
    && typeof record.sessionId === 'string'
    && typeof record.source === 'string'
    && typeof record.startedAt === 'string'
    && record.request != null && typeof record.request === 'object'
    && (record.response == null || typeof record.response === 'object')
}

export function isTraceEventRecordLike(value: unknown): value is TraceEventRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<TraceEventRecord>
  return typeof record.id === 'string'
    && typeof record.sessionId === 'string'
    && typeof record.timestamp === 'string'
    && typeof record.phase === 'string'
    && typeof record.severity === 'string'
}

export function sanitizeTraceFileName(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
}
