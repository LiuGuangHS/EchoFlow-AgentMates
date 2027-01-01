/**
 * Local staging directory for IM-downloaded resources.
 *
 * Layout: {root}/{platform}/{sessionId}/{safeName}
 * Default root: <selected root>/im-downloads
 *
 * Responsibilities:
 *  - Generate unique, safe paths from (platform, sessionId, originalName)
 *  - Publish complete downloads without replacing another writer's file
 *  - GC files that haven't been touched for `retentionMs` (default 24h)
 */

import { randomUUID } from 'node:crypto'
import * as fsSync from 'node:fs'
import type { Dirent } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { getEchoFlowConfigDir } from '../../../src/utils/echoFlowConfigRoot.js'
import { assertHeld, lock, lockDirectoryGuard, withLease } from '../../../src/utils/lockfile.js'
import { adapterMigrationLifecycle } from '../migration-lifecycle.js'
import type { ImPlatform } from './attachment-types.js'

export interface AttachmentStoreConfig {
  root: string
  retentionMs: number
  /** Grace window for a private transfer left by a crashed writer. Default 10 minutes. */
  orphanGraceMs: number
}

const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000
const DEFAULT_ORPHAN_GRACE_MS = 10 * 60 * 1000
const TEMP_FILE = 'download.part'
const TRANSFER_DIR = /^\.im-transfer-([1-9]\d*)-[a-zA-Z0-9]{6}$/
const MAX_FILENAME_BYTES = 255

function defaultRoot(): string {
  return path.join(getEchoFlowConfigDir(), 'im-downloads')
}

/** Strip path separators / .. / control chars from a filename. */
function sanitizeFilename(name: string): string {
  // eslint-disable-next-line no-control-regex
  const base = path.basename(name || '').replace(/[\x00-\x1f]/g, '')
  const cleaned = base.replace(/[\/\\:*?"<>|]/g, '_').replace(/\.\.+/g, '_')
    .trim().replace(/[. ]+$/, '')
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *(\.|$)/i.test(cleaned)) return '_' + cleaned
  return cleaned || 'unnamed'
}

function uniquePath(target: string): string {
  const id = randomUUID()
  const name = id + path.extname(target)
  return path.join(path.dirname(target), Buffer.byteLength(name) <= MAX_FILENAME_BYTES ? name : id)
}

function writerExited(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function stage<T>(target: string, use: (file: string) => Promise<T>): Promise<T> {
  const parent = path.dirname(target)
  await fs.mkdir(parent, { recursive: true })
  const dir = await fs.mkdtemp(path.join(parent, `.im-transfer-${process.pid}-`))
  const file = path.join(dir, TEMP_FILE)
  try {
    return await use(file)
  } finally {
    await fs.rm(file, { force: true })
    // A filesystem without hard links keeps its completed file in this directory.
    await fs.rmdir(dir).catch(error => {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error
    })
  }
}

export class AttachmentStore {
  private readonly root: string
  private readonly retentionMs: number
  private readonly orphanGraceMs: number

  constructor(config?: Partial<AttachmentStoreConfig>) {
    this.root = config?.root ?? defaultRoot()
    this.retentionMs = config?.retentionMs ?? DEFAULT_RETENTION_MS
    this.orphanGraceMs = config?.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS
  }

  /** Suggest a path. A concurrent publisher can still claim it before write(). */
  resolvePath(platform: ImPlatform, sessionId: string, name: string): string {
    const safeSession = sanitizeFilename(sessionId)
    const dir = path.join(this.root, platform, safeSession)
    fsSync.mkdirSync(dir, { recursive: true })
    const safeName = sanitizeFilename(name)
    const candidate = path.join(dir, safeName)
    if (Buffer.byteLength(safeName) > MAX_FILENAME_BYTES || fsSync.existsSync(candidate)) {
      return uniquePath(candidate)
    }
    return candidate
  }

  /** Keep SDK writes and cleanup inside the same shutdown boundary as local writes. */
  withTemporaryFile<T>(target: string, use: (file: string) => Promise<T>): Promise<T> {
    return adapterMigrationLifecycle.track(stage(target, use))
  }

  /** Publish atomically and return the actual path, including after a collision. */
  write(target: string, data: Buffer): Promise<string> {
    return this.withTemporaryFile(target, async file => {
      await fs.writeFile(file, data, { flag: 'wx' })
      try {
        await fs.link(file, target)
        return target
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EEXIST') {
          const alternate = uniquePath(target)
          await fs.link(file, alternate)
          return alternate
        }
        if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS') throw error
        // Rename only inside the directory reserved exclusively by this writer.
        const local = path.join(path.dirname(file), 'file' + path.extname(target))
        await fs.rename(file, local)
        return local
      }
    })
  }

  /** Remove files older than retentionMs. Returns summary. */
  gc(): Promise<{ removed: number; bytes: number }> {
    return adapterMigrationLifecycle.track(this.gcOnce())
  }

  private async gcOnce(): Promise<{ removed: number; bytes: number }> {
    let removed = 0
    let bytes = 0
    const now = Date.now()
    const lockfilePath = path.join(this.root, '.im-attachment-gc.lock')

    const walk = async (dir: string, depth: number): Promise<void> => {
      let entries: Dirent<string>[]
      try {
        // Pass encoding explicitly so Dirent stays string-typed under
        // newer @types/node where the Buffer overload becomes the default.
        entries = await fs.readdir(dir, { withFileTypes: true, encoding: 'utf8' })
      } catch {
        return
      }
      // Only a private directory immediately below a session can hold a temporary
      // download. Even legacy PID/timestamp suffixes can be real attachment names.
      const owner = depth === 3 ? TRANSFER_DIR.exec(path.basename(dir)) : null
      for (const entry of entries) {
        if (adapterMigrationLifecycle.isQuiescing) return
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (full !== lockfilePath) await walk(full, depth + 1)
        } else if (entry.isFile()) {
          try {
            const stat = await fs.lstat(full)
            if (!stat.isFile()) continue
            const age = now - stat.mtimeMs
            if (owner && entry.name === TEMP_FILE) {
              if (age <= this.orphanGraceMs || !writerExited(Number(owner[1]))) continue
            } else if (age <= this.retentionMs) continue
            assertHeld()
            await fs.unlink(full)
            bytes += stat.size
            removed++
            if (owner) await fs.rmdir(dir)
          } catch {
            // ignore races
          }
        }
      }
      if (owner && entries.length === 0 && writerExited(Number(owner[1]))) {
        assertHeld()
        await fs.rmdir(dir).catch(() => {})
      }
    }

    // Independent adapter processes share a root. A second sweep could otherwise
    // unlink a new attachment published between its stale stat and unlink.
    const guard = lockDirectoryGuard(lockfilePath)
    try {
      await withLease(
        onCompromised => lock(lockfilePath + '.' + randomUUID(), {
          realpath: false, lockfilePath, fs: guard.fs, onCompromised,
        }),
        () => walk(this.root, 0),
        guard.claim,
      )
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ELOCKED' && code !== 'ENOENT') throw error
    }
    return { removed, bytes }
  }
}
