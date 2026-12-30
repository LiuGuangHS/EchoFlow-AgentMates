import * as fs from 'fs/promises'
import type { BigIntStats } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, resolve } from 'node:path'
import { ApiError } from '../middleware/errorHandler.js'
import { assertHeld, lock, lockDirectoryGuard, withLease } from '../../utils/lockfile.js'
import { AmbiguousJsonError, decodeJsonText, parseStoredJson, stringifyJsonUpdate, type VersionField } from '../../utils/jsonRead.js'

export type SettingsTarget = {
  path: string
  linkIdentity?: string
  mode?: number
  identity?: string
  changedAt?: bigint
}
export type JsonFileSnapshot = { raw?: Buffer; settingsTarget?: SettingsTarget }
export type JsonFileUpdate = {
  filePath: string
  previous: Buffer | undefined
  contents: Buffer
  settingsTarget?: SettingsTarget
  // Recheck the initiating request after all asynchronous file checks.
  beforePublish?: () => void
}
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

function isSettingsPath(filePath: string) {
  const name = basename(filePath)
  return name === 'settings.json' || name === 'settings.local.json'
}

// A rename changes ctime. Keep it separate from the identity of a staged file.
function fileIdentity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.mode].join(':')
}

// Match the CLI: lock the logical settings path, stage beside the actual file.
export async function resolveSettingsTarget(filePath: string, quarantinedPath?: string): Promise<SettingsTarget> {
  let path = filePath
  const links: string[] = []
  let stat: BigIntStats | undefined
  for (;;) {
    stat = await fs.lstat(path, { bigint: true }).catch(error => {
      if (errnoCode(error) === 'ENOENT') return undefined
      throw error
    })
    if (!stat?.isSymbolicLink()) break
    const identity = fileIdentity(stat)
    if (links.includes(identity)) throw ApiError.conflict('Circular settings link.')
    links.push(identity)
    path = resolve(await fs.realpath(dirname(path)), await fs.readlink(path))
  }
  const linkIdentity = links.length ? links.join('/') : undefined
  if (!stat) {
    // Only a direct link or the exact file we just quarantined may be recreated.
    if (links.length > 1 && path !== quarantinedPath) throw ApiError.conflict('Broken settings link chain.')
    return { path, linkIdentity }
  }
  if (!stat.isFile()) throw ApiError.conflict('Expected a regular settings file.')
  return {
    path,
    linkIdentity,
    mode: Number(stat.mode & 0o777n),
    identity: fileIdentity(stat),
    changedAt: stat.ctimeNs,
  }
}

export async function assertSettingsTargetUnchanged(filePath: string, target: SettingsTarget) {
  const latest = await resolveSettingsTarget(filePath, target.identity === undefined ? target.path : undefined)
  if (target.path !== latest.path || target.linkIdentity !== latest.linkIdentity ||
      target.identity !== latest.identity || target.changedAt !== latest.changedAt) {
    throw ApiError.conflict('Settings target changed during the update. Reload before retrying.')
  }
  assertHeld()
}

export async function replaceSnapshot(
  { filePath, previous, contents, settingsTarget, beforePublish }: JsonFileUpdate,
  signal?: AbortSignal,
  verifyParticipants?: (stagedPath: string) => Promise<void>,
) {
  signal?.throwIfAborted()
  const target = settingsTarget ?? (isSettingsPath(filePath) ? await resolveSettingsTarget(filePath) : undefined)
  const destination = target?.path ?? filePath
  const tmpFile = `${destination}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
  let staged = false
  try {
    await fs.writeFile(tmpFile, contents, { mode: 0o600, flag: 'wx', flush: true })
    staged = true
    if (target?.mode !== undefined) await fs.chmod(tmpFile, target.mode)
    await verifyParticipants?.(tmpFile)
    await assertJsonFileUnchanged(filePath, previous)
    if (target) await assertSettingsTargetUnchanged(filePath, target)
    beforePublish?.()
    signal?.throwIfAborted()
    await fs.rename(tmpFile, destination)
  } catch (error) {
    if (staged || errnoCode(error) !== 'EEXIST') await fs.unlink(tmpFile).catch(() => {})
    throw error
  }
}

/** A provider change needs all participating leases before its first publication. */
export async function publishJsonFile(
  filePath: string,
  source: Buffer | JsonFileSnapshot | undefined,
  value: unknown,
  commit: CommitJsonUpdate = replaceSnapshot,
): Promise<void> {
  const { raw: previous, settingsTarget }: JsonFileSnapshot = Buffer.isBuffer(source) ? { raw: source } : source ?? {}
  const contents = Buffer.from(stringifyJsonUpdate(value, previous) + '\n')
  const update: JsonFileUpdate = { filePath, previous, contents }
  if (isSettingsPath(filePath)) update.settingsTarget = settingsTarget ?? await resolveSettingsTarget(filePath)
  await commit(update)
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
  target?: SettingsTarget,
): Promise<void> {
  const source = target?.path ?? filePath
  const backupPath = `${source}.invalid-${Date.now()}-${randomBytes(3).toString('hex')}`
  await assertJsonFileUnchanged(filePath, original)
  if (target) await assertSettingsTargetUnchanged(filePath, target)
  try {
    await fs.rename(source, backupPath)
    // A subsequent write recreates the quarantined file with its original mode.
    if (target) {
      target.identity = undefined
      target.changedAt = undefined
    }
    console.warn(`[desktop] Recovered invalid ${label}; moved ${source} to ${backupPath}: ${reason}`)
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
  // Pin the destination before reading. An async updater may outlive a link
  // redirection or a same-content replacement made by a previous client.
  const target = isSettingsPath(filePath) ? await resolveSettingsTarget(filePath) : undefined
  if (snapshot && target) snapshot.settingsTarget = target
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
      target,
    )
    return cloneDefault(defaultValue)
  }

  const normalized = normalize(parsed, text)
  if (normalized === null) {
    await quarantineInvalidJsonFile(filePath, label, 'unexpected JSON shape', raw, target)
    return cloneDefault(defaultValue)
  }

  if (snapshot) snapshot.raw = raw
  return normalized
}
