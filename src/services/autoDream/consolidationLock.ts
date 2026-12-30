// Lock file whose mtime is the consolidation timestamp. Legacy PID-only and
// empty bodies retain that meaning. New attempts explicitly record their
// in-progress state and prior timestamp, so crashes can be recovered safely.
//
// Lives inside the memory dir (getAutoMemPath) so it keys on git-root
// like memory does, and so it's writable even when the memory path comes
// from an env/settings override whose parent may not be.

import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, rm, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { getAutoMemPath } from '../../memdir/paths.js'
import { logForDebugging } from '../../utils/debug.js'
import { isProcessRunning } from '../../utils/genericProcessUtils.js'
import { assertHeld, lock, replaceLockedFile, withLease } from '../../utils/lockfile.js'
import { selectDreamSessions } from './dreamSessions.js'

const LOCK_FILE = '.consolidate-lock'

type InProgressLock = { pid: number; priorMtime: number }

function parseInProgressLock(raw: string): InProgressLock | null {
  const match = /^(\d+) auto-dream-v1 (\d+(?:\.\d+)?)$/.exec(raw.trim())
  if (!match) return null
  const pid = Number(match[1])
  const priorMtime = Number(match[2])
  return Number.isSafeInteger(pid) && pid > 1 && Number.isFinite(priorMtime)
    ? { pid, priorMtime }
    : null
}

// Stale past this even if the PID is live (PID reuse guard).
const HOLDER_STALE_MS = 60 * 60 * 1000

function lockPath(): string {
  return join(getAutoMemPath(), LOCK_FILE)
}

// A stopped task may finish after a manual consolidation or another attempt
// from this same process. Bind its controller to the exact stamp it acquired.
const owners = new WeakMap<AbortController, { path: string; identity: string }>()

async function readStamp(path: string) {
  const entry = await lstat(path, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (!entry) return
  if (!entry.isFile() || entry.nlink !== 1n) throw new Error('Invalid consolidation stamp')
  const flags = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK
  const handle = await open(path, constants.O_RDONLY | flags)
  try {
    const file = await handle.stat({ bigint: true })
    if (entry.dev !== file.dev || entry.ino !== file.ino || file.nlink !== 1n || file.size > 256n) {
      throw new Error('Consolidation stamp changed while opening')
    }
    const raw = (await handle.readFile('utf8')).trim()
    const attempt = parseInProgressLock(raw)
    const pid = attempt?.pid ?? (raw ? Number(raw) : undefined)
    if (!attempt && raw && (!/^\d+$/.test(raw) || !Number.isSafeInteger(pid))) {
      throw new Error('Unknown consolidation stamp')
    }
    return {
      identity: `${file.dev}:${file.ino}:${file.ctimeNs}`,
      time: Number(file.mtimeNs) / 1e6,
      pid,
      attempt,
    }
  } finally {
    await handle.close()
  }
}

type Stamp = Awaited<ReturnType<typeof readStamp>>

function hasLiveHolder(stamp: Stamp): boolean {
  return !!stamp?.pid && Date.now() - stamp.time < HOLDER_STALE_MS && isProcessRunning(stamp.pid)
}

// Serialize short stamp mutations, never the model call. Recheck the selected
// project after waiting for a concurrent manual or automatic update.
async function changeStamp<T>(update: (path: string, stamp: Stamp) => Promise<T>): Promise<T> {
  const path = lockPath()
  await mkdir(dirname(path), { recursive: true })
  return withLease(
    onCompromised => lock(path, {
      realpath: false, onCompromised, retries: { retries: 5, minTimeout: 10, maxTimeout: 100 },
    }),
    async () => {
      if (path !== lockPath()) throw new Error('Memory directory changed during consolidation')
      return update(path, await readStamp(path))
    },
  )
}

// Publish the body and its timestamp together. An interruption between a
// truncate and utimes would otherwise look like a recent successful dream.
async function publishTime(path: string, time: number, signal?: AbortSignal) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.utimes(time / 1000, time / 1000)
    } finally {
      await handle.close()
    }
    assertHeld()
    signal?.throwIfAborted()
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

/**
 * mtime of the lock file = lastConsolidatedAt. 0 if absent.
 * Only explicitly marked attempts can be identified as interrupted. A legacy
 * dead PID may represent a successful run, so its timestamp stays authoritative.
 */
export async function readLastConsolidatedAt(): Promise<number> {
  const stamp = await readStamp(lockPath())
  if (stamp?.attempt && !hasLiveHolder(stamp)) return stamp.attempt.priorMtime
  return stamp?.time ?? 0
}

/**
 * Acquire: write a versioned PID + prior timestamp → mtime = now. Returns the pre-acquire mtime
 * (for rollback), or null if blocked / lost a race.
 *
 *   Success → completeConsolidationLock() clears PID, keeping mtime.
 *   Failure → rollbackConsolidationLock(priorMtime) rewinds mtime.
 *   Crash   → mtime stuck, dead PID → next process reclaims.
 */
export async function tryAcquireConsolidationLock(
  owner?: AbortController,
  scannedSince?: number,
): Promise<number | null> {
  return changeStamp(async (path, stamp) => {
    if (hasLiveHolder(stamp)) return null
    const prior = stamp?.attempt?.priorMtime ?? stamp?.time ?? 0
    if (scannedSince !== undefined && prior !== scannedSince) return null
    owner?.signal.throwIfAborted()
    await replaceLockedFile(path, `${process.pid} auto-dream-v1 ${prior}`)
    const acquired = await readStamp(path)
    if (acquired?.attempt?.pid !== process.pid || acquired.attempt.priorMtime !== prior) return null
    if (owner) owners.set(owner, { path, identity: acquired.identity })
    return prior
  })
}

function ownsStamp(path: string, stamp: Stamp, owner?: AbortController) {
  if (!owner) return stamp?.attempt?.pid === process.pid
  const held = owners.get(owner)
  return held?.path === path && held.identity === stamp?.identity
}

/** A lost or unwritable stamp cannot acknowledge a successful run. */
export async function completeConsolidationLock(owner?: AbortController): Promise<boolean> {
  if (owner && owners.get(owner)?.path !== lockPath()) return false
  return changeStamp(async (path, stamp) => {
    if (!stamp?.attempt || !ownsStamp(path, stamp, owner)) return false
    await publishTime(path, stamp.time, owner?.signal)
    // Cancellation can arrive during rename or lease release. A waiting kill
    // may rewind only this exact publication, never a newer manual stamp.
    if (owner) {
      const published = await readStamp(path)
      if (!published || published.pid !== undefined) return false
      owners.set(owner, { path, identity: published.identity })
    }
    return true
  })
}

export async function rollbackConsolidationLock(priorMtime: number, owner?: AbortController): Promise<void> {
  try {
    if (owner && (!owners.has(owner) || owners.get(owner)?.path !== lockPath())) return
    await changeStamp(async (path, stamp) => {
      if (!ownsStamp(path, stamp, owner)) return
      if (!stamp?.attempt && !owner?.signal.aborted) return
      if (priorMtime === 0) {
        assertHeld()
        await unlink(path)
      } else {
        await publishTime(path, priorMtime)
      }
      if (owner) owners.delete(owner)
    })
  } catch (error) {
    logForDebugging(`[autoDream] rollback failed: ${error}`)
  }
}

/** Preserve the ID-only API for callers that do not need an access check. */
export async function listSessionsTouchedSince(sinceMs: number): Promise<string[]> {
  return (await selectDreamSessions(sinceMs)).map(session => session.id)
}

/**
 * Stamp from manual /dream. Optimistic — fires at prompt-build time,
 * no post-skill completion hook. Best-effort.
 */
export async function recordConsolidation(): Promise<void> {
  try {
    await changeStamp(path => replaceLockedFile(path, ''))
  } catch (e: unknown) {
    logForDebugging(
      `[autoDream] recordConsolidation write failed: ${(e as Error).message}`,
    )
  }
}
