import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, type Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod/v4'
import { clearSkillCaches } from '../../../skills/loadSkillsDir.js'
import { getEchoFlowInternalDir } from '../../../utils/echoFlowConfigRoot.js'
import * as lockfile from '../../../utils/lockfile.js'
import { resolveManagedStoragePath } from '../../../utils/managedStoragePath.js'
import { ApiError } from '../../middleware/errorHandler.js'
import {
  getMarketSkillsDir,
  MARKET_META_FILENAME,
  parseMarketMeta,
  readLocalMarketInstall,
  type MarketMeta,
} from './marketService.js'
import { MARKET_ERROR_CODES, MARKET_LIMITS, MARKET_OWNER_PATTERN, sanitizeDirName, type NormalizedSkill } from './types.js'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const receiptSchema = z.strictObject({
  schemaVersion: z.literal(1),
  instance: z.uuid(),
  id: z.string(),
  owner: z.string().regex(MARKET_OWNER_PATTERN).optional(),
  version: z.string().optional(),
  // Older v1 receipts recorded how the publisher was selected. Never use it as a removal grant.
  pinned: z.boolean().optional(),
  marker: digest,
  content: digest,
})

function hash(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

function store() {
  const internal = getEchoFlowInternalDir()
  const root = resolveManagedStoragePath(join(internal, 'market-installations'), 'Market installations')
  for (const path of [internal, root]) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Error('Invalid market installation store')
  }
  return root
}

function conflict() {
  return new ApiError(409, 'The installed skill has changed or cannot be identified. Reopen its local details.', MARKET_ERROR_CODES.notManaged)
}

async function statIfPresent(path: string) {
  try {
    return await fs.lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function directory(path: string) {
  const stat = await fs.lstat(path)
  if (!stat.isDirectory()) throw conflict()
  return stat
}

// A read may update atime. Keep only fields that identify the original object.
function fileStamp(stat: Stats) {
  return [stat.dev, stat.ino, stat.birthtimeMs, stat.ctimeMs, stat.size].join(':')
}

export function sameDirectory(current: Stats | undefined, original: Pick<Stats, 'dev' | 'ino' | 'birthtimeMs'>) {
  return current?.isDirectory() && current.dev === original.dev && current.ino === original.ino &&
    current.birthtimeMs === original.birthtimeMs
}

async function discardReceipt(file: string, stamp: string) {
  try {
    const current = await statIfPresent(file)
    if (!current?.isFile() || fileStamp(current) !== stamp) return
    lockfile.assertHeld()
    await fs.unlink(file)
  } catch {
    console.warn('[Market] Installation receipt cleanup incomplete')
  }
}

// Include hidden files. The skill browser omits them and truncates large files,
// so its projection cannot establish the identity of a recursive deletion.
async function readRegularFile(path: string, limit: number) {
  const before = await fs.lstat(path)
  if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw conflict()
  const handle = await fs.open(path, 'r')
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1) throw conflict()
    const buffer = Buffer.alloc(before.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const after = await handle.stat()
    if (offset !== before.size || after.size !== before.size || after.ctimeMs !== before.ctimeMs) throw conflict()
    return { bytes: buffer.subarray(0, offset), stat: before }
  } finally {
    await handle.close()
  }
}

async function contentDigest(folder: string, fileCount: number, signal?: AbortSignal) {
  const records: string[] = []
  let bytesLeft = MARKET_LIMITS.maxTotalSize
  let files = 0
  let hasSkill = false
  async function visit(prefix: string) {
    const path = join(folder, prefix)
    await directory(path)
    for await (const entry of await fs.opendir(path)) {
      signal?.throwIfAborted()
      const name = prefix ? prefix + '/' + entry.name : entry.name
      if (name === MARKET_META_FILENAME) continue
      // A permitted 512-character path can contain at most 256 components.
      if (name.length > 512 || records.length >= MARKET_LIMITS.maxFileCount * 256) throw conflict()
      if (entry.isDirectory()) {
        records.push(JSON.stringify([name, 'directory']))
        await visit(name)
      } else {
        if (++files > MARKET_LIMITS.maxFileCount) throw conflict()
        const { bytes, stat } = await readRegularFile(join(folder, name), Math.min(bytesLeft, MARKET_LIMITS.maxFileSize))
        bytesLeft -= bytes.length
        if (name === 'SKILL.md') hasSkill = true
        records.push(JSON.stringify([name, hash(bytes), Boolean(stat.mode & 0o111)]))
      }
    }
  }
  await visit('')
  if (!hasSkill || files !== fileCount) throw conflict()
  return hash(JSON.stringify(records.sort()))
}

// A receipt is immutable and addressed by the original marker bytes. Write it
// before publishing the directory. A failed publish never replaces an older
// installation's record, even when the directory was moved aside by its owner.
export async function publishWithReceipt(
  folder: string, meta: MarketMeta, marker: string, signal: AbortSignal | undefined,
  publish: (confirm: (from: string) => Promise<string>) => Promise<string>,
) {
  const dirName = sanitizeDirName(meta.slug)
  if (!dirName) throw conflict()
  const receipt = receiptSchema.parse({
    schemaVersion: 1, instance: randomUUID(), id: meta.id,
    ...(meta.owner !== undefined ? { owner: meta.owner } : {}),
    ...(meta.version !== undefined ? { version: meta.version } : {}),
    marker: hash(marker), content: await contentDigest(folder, meta.fileCount, signal),
  })
  const file = join(store(), receipt.marker + '.json')
  signal?.throwIfAborted()
  lockfile.assertHeld()
  const handle = await fs.open(file, 'wx', 0o600)
  let receiptStamp: string | undefined
  let requirementStamp: string | undefined
  try {
    try {
      await handle.writeFile(JSON.stringify(receipt) + '\n')
      await handle.sync()
    } finally {
      try {
        receiptStamp = fileStamp(await handle.stat())
      } finally {
        await handle.close()
      }
    }
    // Older installs can have the same public marker but no private receipt.
    // Record the requirement separately so losing a receipt cannot downgrade a new install.
    signal?.throwIfAborted()
    lockfile.assertHeld()
    const requirement = await fs.open(file + '.required', 'wx', 0o600)
    try {
      requirementStamp = fileStamp(await requirement.stat())
    } finally {
      await requirement.close()
    }
    lockfile.assertHeld()
    // Capture the directory and marker that will be renamed, including an
    // EXDEV staging copy. The live name may already be different on return.
    return await publish(async from => {
      const identity = await readIdentity(from, dirName)
      if (identity.receiptStamp !== receiptStamp || identity.requirementStamp !== requirementStamp ||
          !isDeepStrictEqual(identity.receipt, receipt)) throw conflict()
      return confirmation(from, identity, false, signal)
    })
  } catch (error) {
    if (requirementStamp) await discardReceipt(file + '.required', requirementStamp)
    if (receiptStamp) await discardReceipt(file, receiptStamp)
    throw error
  }
}

async function readIdentity(folder: string, dirName: string) {
  const dir = await directory(folder)
  const { bytes, stat } = await readRegularFile(join(folder, MARKET_META_FILENAME), 64 * 1024)
  const meta = parseMarketMeta(JSON.parse(bytes.toString('utf8')))
  if (!meta || sanitizeDirName(meta.slug) !== dirName) throw conflict()
  const marker = hash(bytes)
  const file = join(store(), marker + '.json')
  const requirement = await statIfPresent(file + '.required')
  if (requirement && (!requirement.isFile() || requirement.nlink !== 1 || requirement.size !== 0)) throw conflict()
  let receipt: z.infer<typeof receiptSchema> | undefined
  let receiptStamp: string | undefined
  if (await statIfPresent(file)) {
    const raw = await readRegularFile(file, 64 * 1024)
    receiptStamp = fileStamp(raw.stat)
    receipt = receiptSchema.parse(JSON.parse(raw.bytes.toString('utf8')))
    if (receipt.marker !== marker || receipt.id !== meta.id || receipt.version !== meta.version) throw conflict()
    if ((meta.source === 'clawhub') !== Boolean(receipt.owner)) throw conflict()
    if (meta.owner !== undefined && meta.owner !== receipt.owner) throw conflict()
    // Early v1 installations recorded the publisher only in the private receipt.
    if (receipt.owner) meta.owner = receipt.owner
  }
  // The on-disk receipt travels with a storage migration. A confirmation only
  // applies to the directory and marker that were actually opened on this host.
  const instance = [dir.dev, dir.ino, dir.birthtimeMs, stat.dev, stat.ino, stat.birthtimeMs]
  return {
    meta, receipt, file, marker, instance, receiptStamp,
    requirementStamp: requirement && fileStamp(requirement),
    dir: { dev: dir.dev, ino: dir.ino, birthtimeMs: dir.birthtimeMs },
  }
}

type Identity = Awaited<ReturnType<typeof readIdentity>>

/** Resolve the publisher before filtering market pages, without issuing a removal token. */
export async function readInstalledMarketMeta(dirName: string): Promise<MarketMeta | null> {
  if (sanitizeDirName(dirName) !== dirName) return null
  try {
    const root = getMarketSkillsDir()
    await directory(root)
    const identity = await readIdentity(join(root, dirName), dirName)
    return identity.requirementStamp && !identity.receipt ? null : identity.meta
  } catch {
    return null
  }
}

/** A sync receipt claims the installed release, including files hidden by the browser. */
export async function readMarketSyncMeta(dirName: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (sanitizeDirName(dirName) !== dirName) return
  try {
    const root = getMarketSkillsDir()
    await directory(root)
    const folder = join(root, dirName)
    const identity = await readIdentity(folder, dirName)
    if (!matchesOwner(identity, identity.meta.owner)) return
    const content = await contentDigest(folder, identity.meta.fileCount, signal)
    if (identity.receipt && content !== identity.receipt.content) return
    // A removal, reinstall or loss of the private proof during the scan invalidates it.
    if (root !== getMarketSkillsDir() || !isDeepStrictEqual(identity, await readIdentity(folder, dirName))) return
    return identity.meta
  } catch {
    return
  } finally {
    signal.throwIfAborted()
  }
}

function matchesOwner(identity: Identity, owner: string | undefined) {
  if (identity.requirementStamp && !identity.receipt) return false
  if (identity.meta.source === 'skillhub') return !owner
  return Boolean(owner && identity.meta.owner === owner)
}

async function confirmation(folder: string, identity: Identity, local: boolean, signal?: AbortSignal) {
  const content = await contentDigest(folder, identity.meta.fileCount, signal)
  if (identity.receipt && content !== identity.receipt.content) throw conflict()
  return hash(JSON.stringify([local, identity.instance, identity.marker, identity.receipt, content]))
}

export async function inspectLocalInstallation(dirName: string, signal?: AbortSignal) {
  if (sanitizeDirName(dirName) !== dirName) return
  try {
    const root = getMarketSkillsDir()
    await directory(root)
    const folder = join(root, dirName)
    const identity = await readIdentity(folder, dirName)
    const marketUninstallToken = await confirmation(folder, identity, true, signal)
    const install = await readLocalMarketInstall(dirName)
    if (!install || install.skillRoot !== folder) throw conflict()
    // Bind the host-local confirmation to all files, including hidden ones.
    const instanceId = hash(JSON.stringify([install.localUninstall.instanceId, marketUninstallToken]))
    return { skillRoot: folder, marketMeta: identity.meta, marketUninstallToken, localUninstall: { dirName, instanceId } }
  } catch {
    // Unreadable or future receipt formats never authorize removal.
    signal?.throwIfAborted()
    return
  }
}

/** Only a selected detail receives a confirmation. A list page reads small metadata only. */
export async function verifyMarketInstallation<T extends NormalizedSkill>(skill: T, selected = false): Promise<T> {
  if (skill.installState !== 'installed' || !skill.installedInfo) return skill
  const { dirName, installedAt, version } = skill.installedInfo
  try {
    const root = getMarketSkillsDir()
    await directory(root)
    const folder = join(root, dirName)
    const identity = await readIdentity(folder, dirName)
    const owner = skill.source === 'clawhub' ? skill.author.handle : undefined
    if (identity.meta.id !== skill.id || identity.meta.installedAt !== installedAt ||
        identity.meta.version !== version || !matchesOwner(identity, owner)) throw conflict()
    if (!selected) return skill
    const uninstallToken = await confirmation(folder, identity, false)
    return { ...skill, installedInfo: { ...skill.installedInfo, uninstallToken } }
  } catch {
    return { ...skill, installState: 'not-installable', notInstallableReason: 'name-conflict', installedInfo: undefined }
  }
}

async function restoreOriginal(pending: string, dirName: string) {
  const target = join(getMarketSkillsDir(), dirName)
  await directory(getMarketSkillsDir())
  if (await statIfPresent(target)) throw conflict()
  lockfile.assertHeld()
  await fs.rename(pending, target)
  clearSkillCaches()
}

async function pendingRemoval(dirName: string) {
  const staging = join(store(), 'removing')
  const parent = join(staging, dirName)
  if (!await statIfPresent(staging)) return
  await directory(staging)
  if (!await statIfPresent(parent)) return
  await directory(parent)
  const entries = await fs.readdir(parent)
  if (entries.length === 0) return
  return { parent, entries }
}

// Sync preview must never restore or claim a temporarily displaced installation.
export async function assertNoPendingMarketRemoval(name: string) {
  const dirName = sanitizeDirName(name)
  if (dirName && await pendingRemoval(dirName)) throw conflict()
}

// Pending names hold the original confirmation. After a restart, restore
// only that exact directory. Never replay the interrupted deletion.
async function restorePending(dirName: string) {
  const removal = await pendingRemoval(dirName)
  if (!removal) return
  const { parent, entries } = removal
  const match = /^(local|market)-([a-f0-9]{64})$/.exec(entries[0]!)
  if (entries.length !== 1 || !match) throw conflict()
  const pending = join(parent, match[0])
  const identity = await readIdentity(pending, dirName)
  if (await confirmation(pending, identity, match[1] === 'local') !== match[2]) throw conflict()
  await restoreOriginal(pending, dirName)
  await fs.rmdir(parent).catch(() => {})
}

export async function withInstallationLock<T>(
  dirName: string, action: () => Promise<T>, operation: 'market' | 'sync' = 'market', signal?: AbortSignal,
): Promise<T> {
  let completed: { result: T } | undefined
  try {
    const root = store()
    await fs.mkdir(root, { recursive: true, mode: 0o700 })
    await directory(root)
    return await lockfile.withLease(onCompromised => lockfile.lock(join(root, hash(dirName)), {
      realpath: false, retries: 0, onCompromised,
    }), async () => {
      signal?.throwIfAborted()
      const { assertNoPendingSkillReplacement } = await import('../remoteHostSkillSync.js')
      await assertNoPendingSkillReplacement(getMarketSkillsDir(), dirName).catch(() => {
        throw new ApiError(409, 'Skill replacement pending', MARKET_ERROR_CODES.installInProgress)
      })
      if (operation === 'sync') await assertNoPendingMarketRemoval(dirName)
      else await restorePending(dirName)
      const result = await action()
      completed = { result }
      return result
    })
  } catch (error) {
    // A late lease release failure cannot make an accepted write retryable.
    if (completed) return completed.result
    if (signal?.aborted && error === signal.reason) throw error
    if (error instanceof ApiError || (error as Error).name === 'AbortError') throw error
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
      throw new ApiError(409, 'Skill installation is busy', MARKET_ERROR_CODES.installInProgress)
    }
    throw new ApiError(500, 'Cannot update the local market installation', MARKET_ERROR_CODES.diskError)
  }
}

export async function recoverMarketRemovals(dirName?: string) {
  try {
    const pending = join(store(), 'removing')
    if (!(await statIfPresent(pending))?.isDirectory()) return
    const names = dirName ? [dirName] : await fs.readdir(pending)
    for (const name of names) {
      if (sanitizeDirName(name) !== name || !(await statIfPresent(join(pending, name)))?.isDirectory()) continue
      // A live removal holds the same lease. An occupied target stays blocked.
      await withInstallationLock(name, async () => {}).catch(() => {})
    }
  } catch {
    // A damaged private store cannot prevent browsing unrelated skills.
  }
}

export type UninstallConfirmation = { owner?: string; uninstallToken?: string; local?: boolean }

export async function removeConfirmedInstallation(
  dirName: string, id: string, expected: UninstallConfirmation, signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const root = getMarketSkillsDir()
  const target = join(root, dirName)
  if (!await statIfPresent(target)) {
    throw new ApiError(404, 'Skill is not installed', MARKET_ERROR_CODES.notInstalled)
  }
  const local = expected.local === true
  let identity: Identity
  let token: string
  try {
    await directory(root)
    identity = await readIdentity(target, dirName)
    if (identity.meta.id !== id || !expected.uninstallToken) throw conflict()
    if (local ? expected.owner !== undefined : !matchesOwner(identity, expected.owner)) throw conflict()
    token = await confirmation(target, identity, local, signal)
    if (token !== expected.uninstallToken) throw conflict()
  } catch {
    signal?.throwIfAborted()
    throw conflict()
  }

  signal?.throwIfAborted()
  const staging = join(store(), 'removing')
  await fs.mkdir(staging, { recursive: true, mode: 0o700 })
  await directory(staging)
  const parent = join(staging, dirName)
  await fs.mkdir(parent, { recursive: true, mode: 0o700 })
  await directory(parent)
  const pending = join(parent, (local ? 'local-' : 'market-') + token)
  const removed = join(store(), randomUUID() + '.removed')
  try {
    signal?.throwIfAborted()
    lockfile.assertHeld()
    await fs.rename(target, pending)
    let displacedPath = pending
    try {
      signal?.throwIfAborted()
      // Never recursively delete the live name. Recheck the displaced
      // directory in case it was replaced between validation and rename.
      const displaced = await readIdentity(pending, dirName)
      if (await confirmation(pending, displaced, local, signal) !== token) throw conflict()
      // The final rename commits the removal. Later cancellation must not
      // interrupt cleanup or turn the completed operation into a retry.
      signal?.throwIfAborted()
      lockfile.assertHeld()
      await fs.rename(pending, removed)
      displacedPath = removed
      if (!sameDirectory(await statIfPresent(removed), identity.dir)) throw conflict()
    } catch (error) {
      await restoreOriginal(displacedPath, dirName)
      throw error
    }
  } finally {
    await fs.rmdir(parent).catch(() => {})
  }
  clearSkillCaches()
  // Publication is complete. A cleanup failure cannot justify replaying the
  // removal or restoring a partially deleted directory.
  await fs.rm(removed, { recursive: true, force: true }).catch(() => {
    console.warn('[Market] Removed skill cleanup incomplete')
  })
  if (identity.receiptStamp) await discardReceipt(identity.file, identity.receiptStamp)
  if (identity.requirementStamp) await discardReceipt(identity.file + '.required', identity.requirementStamp)
  return { removedPath: target, owner: identity.meta.owner }
}
