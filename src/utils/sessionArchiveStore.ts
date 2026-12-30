import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { decodeJsonText, parseStoredJson, stringifyJsonUpdate } from './jsonRead.js'
import { assertHeld, lock, lockDirectoryGuard, withLease } from './lockfile.js'
import { listLegacyArchiveTranscripts, migrateArchiveState, parseSessionArchiveMarker, readLegacyArchiveTranscript, sessionArchiveMarkerName, sessionArchiveStateName, type ArchiveRecord, type ArchiveState } from './sessionArchiveData.js'

type Snapshot = { revision: string; state: ArchiveState; ids: ReadonlySet<string>; raw?: Buffer }
const cache = new Map<string, Snapshot>()
const mutationQueues = new Map<string, Promise<void>>()

function statePath(configDir: string): string {
  return join(getEchoFlowInternalDir(configDir), sessionArchiveStateName)
}

/** Cleanup and archive mutations share this lock, including across CLI/server
 * processes. Each caller locks only one candidate, never an entire sweep. */
export async function withSessionArchiveLock<T>(configDir: string, action: () => Promise<T>): Promise<T> {
  const filePath = statePath(configDir)
  const previous = mutationQueues.get(filePath) ?? Promise.resolve()
  const operation = previous.catch(() => {}).then(async () => {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
    const lockfilePath = filePath + '.lock'
    const guard = lockDirectoryGuard(lockfilePath)
    return withLease(onCompromised => lock(filePath, {
      realpath: false, lockfilePath, fs: guard.fs, onCompromised,
      retries: { retries: 30, minTimeout: 10, maxTimeout: 100 },
    }), action, guard.inspect)
  })
  const queued = operation.then(() => {}, () => {})
  mutationQueues.set(filePath, queued)
  try { return await operation } finally {
    if (mutationQueues.get(filePath) === queued) mutationQueues.delete(filePath)
  }
}

export function readSessionArchives(configDir: string): Snapshot {
  const filePath = statePath(configDir)
  let revision: string
  try {
    const stat = statSync(filePath, { bigint: true })
    revision = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { revision: 'missing', state: { schemaVersion: 1, sessions: {} }, ids: new Set() }
  }
  const previous = cache.get(filePath)
  if (previous?.revision === revision) return previous
  const raw = readFileSync(filePath)
  const state = migrateArchiveState(parseStoredJson(decodeJsonText(raw)))
  const snapshot = { revision, state, raw, ids: new Set(Object.entries(state.sessions).filter(([, value]) => value.archived).map(([id]) => id)) }
  cache.delete(filePath)
  cache.set(filePath, snapshot)
  while (cache.size > 16) cache.delete(cache.keys().next().value!)
  return snapshot
}

function legacyMigrationPath(configDir: string): string {
  return join(getEchoFlowInternalDir(configDir), sessionArchiveMarkerName)
}

function readLegacyMigrationMarker(configDir: string) {
  let raw: Buffer
  try { raw = readFileSync(legacyMigrationPath(configDir)) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const revision = decodeJsonText(raw)
  const marker = parseSessionArchiveMarker(parseStoredJson(revision))
  if (marker.archiveStateRequired && readSessionArchives(configDir).revision === 'missing') {
    throw new Error('Migrated session archive state is missing; cleanup was stopped')
  }
  return { revision, raw, archiveStateRequired: marker.archiveStateRequired }
}

function legacyMigrationComplete(configDir: string): boolean {
  return readLegacyMigrationMarker(configDir) !== null
}

export type SessionArchiveSnapshot = Snapshot & { migrationComplete: boolean; markerRaw?: Buffer }

/** Browsing observes validated state without importing transcripts or publishing completion. */
export function readSessionArchiveSnapshot(configDir: string): SessionArchiveSnapshot {
  const marker = readLegacyMigrationMarker(configDir)
  const snapshot = readSessionArchives(configDir)
  if (marker?.archiveStateRequired && snapshot.revision === 'missing') {
    throw new Error('Migrated session archive state is missing; cleanup was stopped')
  }
  return { ...snapshot, markerRaw: marker?.raw, migrationComplete: marker !== null, revision: JSON.stringify([snapshot.revision, marker?.revision ?? null]) }
}

export function resolveSessionArchive(snapshot: SessionArchiveSnapshot, sessionId: string, legacyArchived?: boolean | null): boolean | null {
  if (Object.hasOwn(snapshot.state.sessions, sessionId)) return snapshot.state.sessions[sessionId]!.archived
  if (snapshot.migrationComplete) return false
  return legacyArchived ?? null
}

/** An identity is known only when every copy agrees; explicit choices still win. */
export function classifySessionArchives(snapshot: SessionArchiveSnapshot, rows: Iterable<{ id: string; legacyArchived?: boolean | null }>): Map<string, boolean | null> {
  const states = new Map<string, boolean | null>()
  for (const row of rows) {
    const value = resolveSessionArchive(snapshot, row.id, row.legacyArchived)
    states.set(row.id, states.has(row.id) && states.get(row.id) !== value ? null : value)
  }
  return states
}

async function scanLegacySessionArchives(configDir: string, state: ArchiveState): Promise<Map<string, boolean>> {
  const imported = new Map<string, boolean>()
  for await (const file of listLegacyArchiveTranscripts(configDir)) {
    const sessionId = basename(file, '.jsonl')
    const archived = await readLegacyArchiveTranscript(file)
    if (archived === undefined || Object.hasOwn(state.sessions, sessionId)) continue
    if (imported.has(sessionId) && imported.get(sessionId) !== archived) throw new Error('Conflicting legacy session archive states')
    imported.set(sessionId, archived)
  }
  return imported
}

/** Preview validates the same legacy evidence as migration without publishing it. */
export async function readSessionArchiveRetentionIds(configDir: string): Promise<ReadonlySet<string>> {
  const snapshot = readSessionArchiveSnapshot(configDir)
  if (snapshot.migrationComplete) return snapshot.ids

  const ids = new Set(snapshot.ids)
  for (const [id, archived] of await scanLegacySessionArchives(configDir, snapshot.state)) {
    if (archived) ids.add(id)
  }
  return ids
}

/** Import once under the same lock as retention and archive changes. The marker
 * is published last, so interrupted imports retry without overriding explicit state. */
export async function ensureSessionArchivesMigrated(configDir: string): Promise<void> {
  if (legacyMigrationComplete(configDir)) return
  await withSessionArchiveLock(configDir, async () => {
    if (legacyMigrationComplete(configDir)) return
    const snapshot = readSessionArchives(configDir)
    const { state, revision } = snapshot
    let raw = snapshot.raw
    const imported = await scanLegacySessionArchives(configDir, state)
    if (revision !== 'missing' || imported.size > 0) {
      const sessions: Record<string, ArchiveRecord> = Object.assign(Object.create(null), state.sessions)
      for (const [id, archived] of imported) sessions[id] = { archived }
      raw = writeArchiveJson(configDir, sessionArchiveStateName, { ...state, sessions }, snapshot)
    }
    writeArchiveJson(configDir, sessionArchiveMarkerName, { schemaVersion: 1, archiveStateRequired: raw !== undefined }, { raw })
  })
}

/** Synchronous read-modify-rename keeps the final activity check and mutation
 * in one server turn. Archives never rewrite, move, or remove transcripts. */
export function writeSessionArchive(configDir: string, sessionId: string, archived: boolean): void {
  const snapshot = readSessionArchiveSnapshot(configDir)
  const { state } = snapshot
  writeArchiveJson(configDir, sessionArchiveStateName, {
    ...state,
    sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], archived } },
  }, snapshot)
}

/** Explicit deletion retires the decision itself, including a prior restore.
 * Keep the state file even when empty, as the migration marker may require it. */
export function removeSessionArchive(configDir: string, sessionId: string, expected: SessionArchiveSnapshot): void {
  if (!Object.hasOwn(expected.state.sessions, sessionId)) return
  const current = readSessionArchiveSnapshot(configDir)
  if (current.revision !== expected.revision) throw new Error('Session archives changed during deletion')
  const sessions = { ...current.state.sessions }
  delete sessions[sessionId]
  writeArchiveJson(configDir, sessionArchiveStateName, { ...current.state, sessions }, current)
}

function assertArchiveUnchanged(filePath: string, expected?: Buffer) {
  try {
    const latest = readFileSync(filePath)
    if (expected?.equals(latest)) return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (!expected) return
  }
  throw new Error('Session archive data changed during publication')
}

function writeArchiveJson(
  configDir: string,
  name: typeof sessionArchiveStateName | typeof sessionArchiveMarkerName,
  value: unknown,
  expected: { raw?: Buffer; markerRaw?: Buffer },
): Buffer {
  const filePath = join(getEchoFlowInternalDir(configDir), name)
  const previous = name === sessionArchiveStateName ? expected.raw : expected.markerRaw
  const bytes = Buffer.from(stringifyJsonUpdate(value, previous) + '\n')
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const temporary = `${filePath}.${randomUUID()}.tmp`
  const file = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(file, bytes)
      fsyncSync(file)
    } finally { closeSync(file) }
    // Legacy writers may replace either participant while transcripts are
    // being scanned or while this file is flushed.
    assertArchiveUnchanged(statePath(configDir), expected.raw)
    assertArchiveUnchanged(legacyMigrationPath(configDir), expected.markerRaw)
    assertHeld()
    renameSync(temporary, filePath)
    if (process.platform !== 'win32') {
      const directory = openSync(dirname(filePath), 'r')
      try { fsyncSync(directory) } finally { closeSync(directory) }
      // The lock may have created the internal directory on this first write.
      const parent = openSync(dirname(dirname(filePath)), 'r')
      try { fsyncSync(parent) } finally { closeSync(parent) }
    }
  } finally {
    try { unlinkSync(temporary) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  cache.delete(filePath)
  return bytes
}
