import { createHash, randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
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

async function contentDigest(folder: string, fileCount: number) {
  const records: string[] = []
  let bytesLeft = MARKET_LIMITS.maxTotalSize
  let files = 0
  let hasSkill = false
  async function visit(prefix: string) {
    const path = join(folder, prefix)
    await directory(path)
    for await (const entry of await fs.opendir(path)) {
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
  folder: string, meta: MarketMeta, marker: string, owner: string | undefined,
  publish: () => Promise<void>,
) {
  const receipt = receiptSchema.parse({
    schemaVersion: 1, instance: randomUUID(), id: meta.id, owner, version: meta.version,
    marker: hash(marker), content: await contentDigest(folder, meta.fileCount),
  })
  const file = join(store(), receipt.marker + '.json')
  lockfile.assertHeld()
  const handle = await fs.open(file, 'wx', 0o600)
  let createdRequirement = false
  try {
    try {
      await handle.writeFile(JSON.stringify(receipt) + '\n')
      await handle.sync()
    } finally {
      await handle.close()
    }
    // Older installs can have the same public marker but no private receipt.
    // Record the requirement separately so losing a receipt cannot downgrade a new install.
    const requirement = await fs.open(file + '.required', 'wx', 0o600)
    createdRequirement = true
    await requirement.close()
    lockfile.assertHeld()
    await publish()
  } catch (error) {
    if (createdRequirement) await fs.unlink(file + '.required').catch(() => {})
    await fs.unlink(file).catch(() => {})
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
  if (await statIfPresent(file)) {
    const raw = await readRegularFile(file, 64 * 1024)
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
  return { meta, receipt, file, marker, instance, required: !!requirement }
}

type Identity = Awaited<ReturnType<typeof readIdentity>>

/** Resolve the publisher before filtering market pages, without issuing a removal token. */
export async function readInstalledMarketMeta(dirName: string): Promise<MarketMeta | null> {
  if (sanitizeDirName(dirName) !== dirName) return null
  try {
    const root = getMarketSkillsDir()
    await directory(root)
    const identity = await readIdentity(join(root, dirName), dirName)
    return identity.required && !identity.receipt ? null : identity.meta
  } catch {
    return null
  }
}

function matchesOwner(identity: Identity, owner: string | undefined) {
  if (identity.required && !identity.receipt) return false
  if (identity.meta.source === 'skillhub') return !owner
  return Boolean(owner && identity.meta.owner === owner)
}

async function confirmation(folder: string, identity: Identity, local: boolean) {
  const content = await contentDigest(folder, identity.meta.fileCount)
  if (identity.receipt && content !== identity.receipt.content) throw conflict()
  return hash(JSON.stringify([local, identity.instance, identity.marker, identity.receipt, content]))
}

export async function inspectLocalInstallation(dirName: string) {
  if (sanitizeDirName(dirName) !== dirName) return
  try {
    const root = getMarketSkillsDir()
    await directory(root)
    const folder = join(root, dirName)
    const identity = await readIdentity(folder, dirName)
    const marketUninstallToken = await confirmation(folder, identity, true)
    const install = await readLocalMarketInstall(dirName)
    if (!install || install.skillRoot !== folder) throw conflict()
    // Bind the host-local confirmation to all files, including hidden ones.
    const instanceId = hash(JSON.stringify([install.localUninstall.instanceId, marketUninstallToken]))
    return { skillRoot: folder, marketMeta: identity.meta, marketUninstallToken, localUninstall: { dirName, instanceId } }
  } catch {
    // Unreadable or future receipt formats never authorize removal.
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

// Pending names hold the original confirmation. After a restart, restore
// only that exact directory. Never replay the interrupted deletion.
async function restorePending(dirName: string) {
  const staging = join(store(), 'removing')
  const parent = join(staging, dirName)
  if (!await statIfPresent(staging)) return
  await directory(staging)
  if (!await statIfPresent(parent)) return
  await directory(parent)
  const entries = await fs.readdir(parent)
  if (entries.length === 0) return
  const match = /^(local|market)-([a-f0-9]{64})$/.exec(entries[0]!)
  if (entries.length !== 1 || !match) throw conflict()
  const pending = join(parent, match[0])
  const identity = await readIdentity(pending, dirName)
  if (await confirmation(pending, identity, match[1] === 'local') !== match[2]) throw conflict()
  await restoreOriginal(pending, dirName)
  await fs.rmdir(parent).catch(() => {})
}

export async function withInstallationLock<T>(dirName: string, action: () => Promise<T>): Promise<T> {
  try {
    const root = store()
    await fs.mkdir(root, { recursive: true, mode: 0o700 })
    await directory(root)
    return await lockfile.withLease(onCompromised => lockfile.lock(join(root, hash(dirName)), {
      realpath: false, retries: 0, onCompromised,
    }), async () => {
      await restorePending(dirName)
      return action()
    })
  } catch (error) {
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

export async function removeConfirmedInstallation(dirName: string, id: string, expected: UninstallConfirmation) {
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
    token = await confirmation(target, identity, local)
    if (token !== expected.uninstallToken) throw conflict()
  } catch {
    throw conflict()
  }

  const staging = join(store(), 'removing')
  await fs.mkdir(staging, { recursive: true, mode: 0o700 })
  await directory(staging)
  const parent = join(staging, dirName)
  await fs.mkdir(parent, { recursive: true, mode: 0o700 })
  await directory(parent)
  const pending = join(parent, (local ? 'local-' : 'market-') + token)
  const removed = join(store(), randomUUID() + '.removed')
  try {
    lockfile.assertHeld()
    await fs.rename(target, pending)
    try {
      // Never recursively delete the live name. Recheck the displaced
      // directory in case it was replaced between validation and rename.
      const displaced = await readIdentity(pending, dirName)
      if (await confirmation(pending, displaced, local) !== token) throw conflict()
      lockfile.assertHeld()
      await fs.rename(pending, removed)
    } catch (error) {
      await restoreOriginal(pending, dirName)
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
  if (identity.receipt) await fs.unlink(identity.file).catch(() => {
    console.warn('[Market] Removed skill receipt cleanup incomplete')
  })
  if (identity.required) await fs.unlink(identity.file + '.required').catch(() => {
    console.warn('[Market] Removed skill receipt requirement cleanup incomplete')
  })
  return { removedPath: target, owner: identity.meta.owner }
}
