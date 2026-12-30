import * as fs from 'fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { ApiError } from '../middleware/errorHandler.js'
import { assertHeld, lock, lockDirectoryGuard, withLease } from '../../utils/lockfile.js'
import { AmbiguousJsonError, decodeJsonText, parseStoredJson, stringifyJsonUpdate, type VersionField } from '../../utils/jsonRead.js'

export type JsonFileSnapshot = { raw?: Buffer }
export type JsonFileUpdate = { filePath: string; previous: Buffer | undefined; contents: Buffer }
export type CommitJsonUpdate = (update: JsonFileUpdate) => Promise<void>

type RecoverableJsonFileOptions<T> = {
  filePath: string
  label: string
  defaultValue: T
  normalize: (value: unknown, raw: string) => T | null
  isVersionField?: VersionField
  snapshot?: JsonFileSnapshot
}

export async function withJsonFileLease<T>(filePath: string, run: () => Promise<T>): Promise<T> {
  await fs.mkdir(dirname(filePath), { recursive: true })
  const lockfilePath = filePath + '.lock'
  const guard = lockDirectoryGuard(lockfilePath)
  return withLease(async onCompromised => {
    // Each attempt owns a separate local renewal timer even after stale takeover.
    const release = await lock(filePath + '.' + randomBytes(8).toString('hex'), {
      lockfilePath, fs: guard.fs, realpath: false, onCompromised,
      retries: { retries: 10, minTimeout: 25, maxTimeout: 250 },
    })
    try { guard.claim() } catch (error) {
      await release()
      throw error
    }
    return release
  }, run, guard.inspect)
}

export async function readOptionalBytes(filePath: string): Promise<Buffer | undefined> {
  return fs.readFile(filePath).catch(error => {
    if (errnoCode(error) === 'ENOENT') return undefined
    throw error
  })
}

/** Writers from older versions may replace a file without taking our lease. */
export async function assertJsonFileUnchanged(filePath: string, previous: Buffer | undefined): Promise<void> {
  const latest = await readOptionalBytes(filePath)
  const unchanged = previous === undefined ? latest === undefined : latest && previous.equals(latest)
  if (!unchanged) {
    throw ApiError.conflict('Stored data changed during the update. Reload before retrying.')
  }
  assertHeld()
}

export async function replaceSnapshot(
  { filePath, previous, contents }: JsonFileUpdate,
  signal?: AbortSignal,
  verifyParticipants?: () => Promise<void>,
) {
  const tmpFile = `${filePath}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
  signal?.throwIfAborted()
  let staged = false
  try {
    await fs.writeFile(tmpFile, contents, { mode: 0o600, flag: 'wx', flush: true })
    staged = true
    await verifyParticipants?.()
    await assertJsonFileUnchanged(filePath, previous)
    signal?.throwIfAborted()
    await fs.rename(tmpFile, filePath)
  } catch (error) {
    if (staged || errnoCode(error) !== 'EEXIST') await fs.unlink(tmpFile).catch(() => {})
    throw error
  }
}

/** A provider change needs all participating leases before its first publication. */
export async function publishJsonFile(
  filePath: string,
  previous: Buffer | undefined,
  value: unknown,
  commit: CommitJsonUpdate = replaceSnapshot,
): Promise<void> {
  const contents = Buffer.from(stringifyJsonUpdate(value, previous) + '\n')
  await commit({ filePath, previous, contents })
}

function cloneDefault<T>(value: T): T {
  if (value && typeof value === 'object') {
    return JSON.parse(JSON.stringify(value)) as T
  }
  return value
}

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

async function quarantineInvalidJsonFile(
  filePath: string,
  label: string,
  reason: string,
  original: Buffer,
): Promise<void> {
  const backupPath = `${filePath}.invalid-${Date.now()}-${randomBytes(3).toString('hex')}`
  await assertJsonFileUnchanged(filePath, original)
  try {
    await fs.rename(filePath, backupPath)
    console.warn(`[desktop] Recovered invalid ${label}; moved ${filePath} to ${backupPath}: ${reason}`)
  } catch (error) {
    console.warn(
      `[desktop] Recovered invalid ${label} from ${filePath}, but failed to quarantine it: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
}

export function normalizeJsonObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  return value as Record<string, unknown>
}

export async function readRecoverableJsonFile<T>({
  filePath,
  label,
  defaultValue,
  normalize,
  isVersionField,
  snapshot,
}: RecoverableJsonFileOptions<T>): Promise<T> {
  let raw: Buffer
  try {
    raw = await fs.readFile(filePath)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return cloneDefault(defaultValue)
    }
    throw ApiError.internal(`Failed to read ${label} from ${filePath}: ${error}`)
  }

  let text: string
  let parsed: unknown
  try {
    text = decodeJsonText(raw)
    if (text.trim() === '') {
      if (snapshot) snapshot.raw = raw
      return cloneDefault(defaultValue)
    }
    parsed = parseStoredJson(text, { isVersionField })
  } catch (error) {
    if (error instanceof AmbiguousJsonError) throw ApiError.conflict(error.message)
    await quarantineInvalidJsonFile(
      filePath,
      label,
      error instanceof Error ? error.message : String(error),
      raw,
    )
    return cloneDefault(defaultValue)
  }

  const normalized = normalize(parsed, text)
  if (normalized === null) {
    await quarantineInvalidJsonFile(filePath, label, 'unexpected JSON shape', raw)
    return cloneDefault(defaultValue)
  }

  if (snapshot) snapshot.raw = raw
  return normalized
}
