import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, opendir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { z } from 'zod/v4'
import { assertHeld } from '../../utils/lockfile.js'
import { getMarketSkillsDir, MARKET_META_FILENAME, matchesMarketInstall } from './market/marketService.js'
import { MARKET_OWNER_PATTERN } from './market/types.js'
import type { RemoteSyncStatus } from './remoteHostProtocol.js'

const maxEntries = 256
const maxBytes = 4 * 1024 * 1024
const chunkBytes = 768 * 1024
const maxChunks = 8
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const part = z.strictObject({
  action: z.literal('upload'), confirmed: z.literal(true), version: digest,
  replace: digest.optional(), index: z.int().min(0).lt(maxChunks),
  count: z.int().min(1).max(maxChunks), chunkHash: digest, content: z.string().max(chunkBytes * 4 / 3),
})
const verification = z.strictObject({
  action: z.literal('verify'), digest: digest.optional(),
  marketId: z.string().min(1).max(160).optional(), version: z.string().max(256).optional(),
  owner: z.string().regex(MARKET_OWNER_PATTERN).optional(),
}).refine(value => value.digest ? !value.marketId && value.version === undefined && !value.owner : Boolean(value.marketId))
const command = z.discriminatedUnion('action', [
  verification,
  part,
  z.strictObject({ action: z.literal('rollback'), confirmed: z.literal(true), version: digest, replace: digest }),
  z.strictObject({ action: z.literal('cancel'), version: digest }),
])
const manifest = z.array(z.strictObject({
  path: z.string().max(240), content: z.string().nullable(), executable: z.boolean(),
})).max(maxEntries)
type Files = z.infer<typeof manifest>
type Upload = z.infer<typeof part>
type Result = { status: RemoteSyncStatus | 'matched' | 'missing'; version?: string; previous?: string; next?: number }
type Transfer = { name: string; version: string; count: number; chunks: Buffer[] }
type Replacement = { root: string; current: string; previous: string }
const transfers = new WeakMap<AbortSignal, Transfer>()
const replacements = new WeakMap<AbortSignal, Map<string, Replacement>>()
const watched = new WeakSet<AbortSignal>()

function watchGrant(grant: AbortSignal) {
  grant.throwIfAborted()
  if (watched.has(grant)) return
  watched.add(grant)
  grant.addEventListener('abort', () => {
    transfers.delete(grant)
    replacements.delete(grant)
  }, { once: true })
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Invalid skill bundle')
}

function validSegment(segment: string) {
  return segment.length > 0 && segment.length <= 120 && Buffer.byteLength(segment) <= 255 &&
    segment === segment.normalize('NFC') && Buffer.from(segment).toString() === segment &&
    !/[<>:"/\\|?*\x00-\x1f\x7f]|[. ]$/.test(segment) &&
    !/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(segment)
}

export function portableSkillName(name: string) {
  return typeof name === 'string' && /^[a-z0-9_-][\w.-]{0,99}$/i.test(name) && validSegment(name)
}

function hash(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

function decode(content: string) {
  const bytes = Buffer.from(content, 'base64')
  check(bytes.toString('base64') === content)
  return bytes
}

function encode(files: Files) {
  const paths = new Set<string>()
  const directories = new Set(['.'])
  let size = 0
  let skill = false
  files.sort((left, right) => left.path < right.path ? -1 : left.path === right.path ? 0 : 1)
  for (const file of files) {
    const segments = file.path.split('/')
    const key = file.path.toUpperCase()
    check(file.path.length <= 240 && segments.length <= 16 && segments.every(validSegment))
    check(!paths.has(key) && directories.has(posix.dirname(file.path)))
    check(key !== '.MARKET-META.JSON')
    paths.add(key)
    if (file.content === null) {
      check(!file.executable)
      directories.add(file.path)
    } else {
      const bytes = decode(file.content)
      size += bytes.length
      check(size <= maxBytes)
      if (file.path === 'SKILL.md') skill = Boolean(bytes.toString().trim())
    }
  }
  check(skill)
  return Buffer.from(JSON.stringify(files))
}

async function directory(path: string, create = false) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 })
  check((await lstat(path)).isDirectory())
}

async function readSkillFile(path: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const stat = await lstat(path)
  check(stat.isFile() && stat.nlink === 1 && stat.size <= limit)
  const handle = await open(path, 'r')
  try {
    const opened = await handle.stat()
    check(opened.ino === stat.ino && opened.dev === stat.dev && opened.isFile() && opened.nlink === 1)
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const current = await lstat(path)
    check(offset === stat.size && current.isFile() && current.nlink === 1 &&
      current.ino === stat.ino && current.dev === stat.dev && current.size === stat.size &&
      current.ctimeMs === stat.ctimeMs && current.mtimeMs === stat.mtimeMs)
    signal.throwIfAborted()
    return { bytes: bytes.subarray(0, offset), executable: Boolean(stat.mode & 0o111) }
  } finally {
    await handle.close()
  }
}

/** The legacy one-file format is lossless only for a standalone UTF-8 document. */
export async function readSkillDocument(name: string, signal: AbortSignal) {
  check(portableSkillName(name))
  signal.throwIfAborted()
  const root = getMarketSkillsDir()
  const folder = join(root, name)
  const file = join(folder, 'SKILL.md')
  try {
    await directory(root)
    const before = await lstat(folder)
    check(before.isDirectory())
    const entries = await readdir(folder)
    check(entries.length === 1 && entries[0] === 'SKILL.md')
    const { bytes } = await readSkillFile(file, 512 * 1024, signal)
    await directory(root)
    const after = await lstat(folder)
    check(root === getMarketSkillsDir() && before.dev === after.dev && before.ino === after.ino &&
      before.ctimeMs === after.ctimeMs && after.isDirectory())
    const text = bytes.toString('utf8')
    if (text.trim() && Buffer.from(text).equals(bytes)) return { text, digest: hash(bytes) }
  } catch {
    return
  } finally {
    signal.throwIfAborted()
  }
}

async function snapshot(path: string, signal: AbortSignal) {
  const files: Files = []
  let remaining = maxBytes
  async function visit(prefix: string) {
    const folder = join(path, prefix)
    await directory(folder)
    for await (const entry of await opendir(folder)) {
      signal.throwIfAborted()
      const relative = prefix ? prefix + '/' + entry.name : entry.name
      check(validSegment(entry.name) && files.length < maxEntries && relative.length <= 240 && relative.split('/').length <= 16)
      if (entry.isDirectory()) {
        files.push({ path: relative, content: null, executable: false })
        await visit(relative)
        continue
      }
      const { bytes, executable } = await readSkillFile(join(path, relative), remaining, signal)
      remaining -= bytes.length
      files.push({ path: relative, content: bytes.toString('base64'), executable })
    }
  }
  await visit('')
  return encode(files)
}

export async function exportSkillBundle(name: string, confirmed: boolean, signal: AbortSignal) {
  check(confirmed === true && portableSkillName(name))
  signal.throwIfAborted()
  const root = getMarketSkillsDir()
  await recoverInterruptedPublish(root, name, signal)
  await directory(root)
  const bytes = await snapshot(join(root, name), signal)
  const version = hash(bytes)
  const count = Math.ceil(bytes.length / chunkBytes)
  check(count <= maxChunks)
  return Array.from({ length: count }, (_, index) => {
    const chunk = bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes)
    const data: Upload = {
      action: 'upload', confirmed: true, version, index, count,
      chunkHash: hash(chunk), content: chunk.toString('base64'),
    }
    return { kind: 'skill' as const, name, data }
  })
}

async function exists(path: string) {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function verifySkill(name: string, input: z.infer<typeof verification>, signal: AbortSignal): Promise<Result['status']> {
  const root = getMarketSkillsDir()
  if (await exists(root)) await directory(root)
  const folder = join(root, name)
  if (!await exists(folder)) {
    await assertNoPendingSkillReplacement(root, name)
    const { assertNoPendingMarketRemoval } = await import('./market/installationIdentity.js')
    await assertNoPendingMarketRemoval(name)
    return 'missing'
  }
  await directory(folder)
  if (input.digest) {
    for await (const entry of await opendir(folder)) {
      if (entry.name !== 'SKILL.md') return 'conflict'
    }
    const { bytes } = await readSkillFile(join(folder, 'SKILL.md'), 512 * 1024, signal)
    return hash(bytes) === input.digest ? 'matched' : 'conflict'
  }
  const metadata = join(folder, MARKET_META_FILENAME)
  if (!await exists(metadata)) return 'conflict'
  const document = await lstat(join(folder, 'SKILL.md'))
  check(document.isFile() && document.nlink === 1 && document.size > 0)
  const { readMarketSyncMeta } = await import('./market/installationIdentity.js')
  const meta = await readMarketSyncMeta(name, signal)
  if (!meta || !input.marketId || !matchesMarketInstall(meta, input.marketId, input.owner)) return 'conflict'
  if (!meta.version?.trim() || !input.version?.trim()) return 'failed'
  return meta.version === input.version ? 'matched' : 'conflict'
}

async function currentVersion(root: string, name: string, signal: AbortSignal) {
  if (!await exists(root)) return
  await directory(root)
  const names = await readdir(root)
  check(!names.some(other => other !== name && other.toUpperCase() === name.toUpperCase()))
  if (names.includes(name)) return hash(await snapshot(join(root, name), signal))
}

type PendingReplacement = {
  name: string
  version: string
  backup: string
  old: string
  workspace: string
  staged: boolean
  owner: number
}

// A marker owned by our PID can still belong to a live operation. Only retry
// workspaces whose own publish has already returned, or those found at startup.
const deferredCleanup = new Set<string>()
const activeWorkspaces = new Set<string>()

async function pendingReplacements(root: string, requested?: string, signal?: AbortSignal) {
  const pending = new Map<string, PendingReplacement | null>()
  const storage = join(dirname(root), '.skill-sync')
  if (!await exists(storage)) return pending
  await directory(storage)
  for (const entry of await readdir(storage, { withFileTypes: true })) {
    signal?.throwIfAborted()
    if (!entry.isDirectory() || !/^upload-[a-zA-Z0-9]{6}$/.test(entry.name)) continue
    const workspace = join(storage, entry.name)
    let files: string[]
    try {
      files = await readdir(workspace)
    } catch (error) {
      // A concurrent publisher may finish cleanup between directory reads.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const markers = files.filter(file => file.startsWith('pending-'))
    for (const marker of markers) {
      const match = marker.match(/^pending-([1-9]\d{0,9})-(old|backup)-([a-f0-9]{64})-(.+)$/)
      if (!match || !portableSkillName(match[4])) continue
      const name = match[4]
      const key = name.toUpperCase()
      if (requested && key !== requested.toUpperCase()) continue
      if (markers.length !== 1 || pending.has(key) || (match[2] === 'backup' && files.includes('old'))) {
        pending.set(key, null)
        continue
      }
      const version = match[3]
      const backup = join(storage, name + '-' + version)
      const old = match[2] === 'old' ? join(workspace, 'old') : backup
      pending.set(key, { name, version, backup, old, workspace, staged: files.includes('new'), owner: Number(match[1]) })
    }
  }
  return pending
}

// Between the two renames the destination can be absent while the original
// still belongs to a live writer or an interrupted replacement.
export async function assertNoPendingSkillReplacement(root: string, name: string) {
  if ((await pendingReplacements(root, name)).size) throw new Error('Skill replacement pending')
}

function canRecover({ owner, workspace }: PendingReplacement, startup = false) {
  if (activeWorkspaces.has(workspace)) return false
  if (owner === process.pid) return startup || deferredCleanup.has(workspace)
  try {
    process.kill(owner, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

// A desktop retry can only reach apply through a ready preview. Compare the
// displaced original in place, leaving restoration and cleanup to the writer.
async function previewDisplacedVersion(root: string, name: string, signal: AbortSignal) {
  const pending = await pendingReplacements(root, name, signal)
  if (!pending.size) return
  const entry = pending.get(name.toUpperCase())
  check(entry && entry.name === name && entry.staged && canRecover(entry))
  check(hash(await snapshot(entry.old, signal)) === entry.version)
  return entry.version
}

async function recoverInterruptedPublish(root: string, requested: string | undefined, signal: AbortSignal) {
  signal.throwIfAborted()
  const pending = await pendingReplacements(root, requested, signal)
  for (const entry of pending.values()) {
    signal.throwIfAborted()
    try {
      check(entry)
      if (requested && entry.name !== requested) continue
      if (!canRecover(entry, !requested)) continue
      activeWorkspaces.add(entry.workspace)
      try {
        await recoverWorkspace(root, entry, signal)
      } finally {
        activeWorkspaces.delete(entry.workspace)
      }
    } catch (error) {
      if (entry?.owner === process.pid) deferredCleanup.add(entry.workspace)
      if (requested || signal.aborted) throw error
      console.warn('[RemoteHost] Unresolved skill replacement retained for recovery')
    }
  }
}

async function recoverWorkspace(root: string, entry: PendingReplacement, signal: AbortSignal) {
  const { name, version, backup, old, workspace, staged } = entry
  if (await exists(root)) await directory(root)
  const target = join(root, name)
  // Without staging or a published destination the outcome is unknown.
  if (!staged) check(await exists(target))
  if (await exists(old)) {
    check(hash(await snapshot(old, signal)) === version)
    if (staged && !await exists(target)) {
      const { assertNoPendingMarketRemoval } = await import('./market/installationIdentity.js')
      await assertNoPendingMarketRemoval(name)
      const { clearSkillCaches } = await import('../../skills/loadSkillsDir.js')
      signal.throwIfAborted()
      await directory(root, true)
      if (await currentVersion(root, name, signal) !== undefined) return
      signal.throwIfAborted()
      await rename(old, target)
      clearSkillCaches()
    } else if (old !== backup) {
      check(hash(await snapshot(backup, signal)) === version)
    }
  } else if (staged) {
    // The marker may have been written just before displacement, or a
    // rollback may have restored the old file. Both require the original.
    check(await currentVersion(root, name, signal) === version)
  }
  signal.throwIfAborted()
  await rm(workspace, { recursive: true, force: true })
  deferredCleanup.delete(workspace)
}

export async function recoverInterruptedSkillPublishes(signal: AbortSignal) {
  await recoverInterruptedPublish(getMarketSkillsDir(), undefined, signal)
}

function checkDestination(root: string, signal: AbortSignal, isCurrent?: () => boolean) {
  signal.throwIfAborted()
  check(root === getMarketSkillsDir() && isCurrent?.() !== false)
  assertHeld()
}

async function publish(
  root: string, name: string, files: Files, bytes: Buffer, previous: string | undefined,
  signal: AbortSignal, isCurrent?: () => boolean,
) {
  const { clearSkillCaches } = await import('../../skills/loadSkillsDir.js')
  checkDestination(root, signal, isCurrent)
  const storage = join(dirname(root), '.skill-sync')
  await directory(root, true)
  await directory(storage, true)
  const workspace = await mkdtemp(join(storage, 'upload-'))
  const staging = join(workspace, 'new')
  const target = join(root, name)
  const backup = previous && join(storage, name + '-' + previous)
  let marker: string | undefined
  let displaced: string | undefined
  let preserveWorkspace = false
  activeWorkspaces.add(workspace)
  try {
    await mkdir(staging, { mode: 0o700 })
    for (const file of files) {
      signal.throwIfAborted()
      const path = join(staging, file.path)
      if (file.content === null) await mkdir(path, { mode: 0o700 })
      else await writeFile(path, decode(file.content), { mode: file.executable ? 0o700 : 0o600, flag: 'wx', signal })
    }
    check((await snapshot(staging, signal)).equals(bytes))
    if (await currentVersion(root, name, signal) !== previous) return false
    await assertNoPendingSkillReplacement(root, name)
    if (backup) {
      let destination = backup
      if (await exists(backup)) {
        check(hash(await snapshot(backup, signal)) === previous)
        destination = join(workspace, 'old')
      }
      const location = destination === backup ? 'backup' : 'old'
      marker = join(workspace, `pending-${process.pid}-${location}-${previous}-${name}`)
      await writeFile(marker, '', {
        mode: 0o600, flag: 'wx', signal,
      })
      checkDestination(root, signal, isCurrent)
      await rename(target, destination)
      displaced = destination
      check(hash(await snapshot(displaced, signal)) === previous)
    }
    checkDestination(root, signal, isCurrent)
    await rename(staging, target)
  } catch (error) {
    if (displaced) {
      // Keep the marker until a failed publish has a confirmed rollback.
      preserveWorkspace = true
      if (!await exists(target)) {
        await rename(displaced, target)
        preserveWorkspace = false
      }
    }
    throw error
  } finally {
    if (preserveWorkspace) {
      deferredCleanup.add(workspace)
    } else {
      // Revocation can leave a marker even before the first rename.
      await rm(workspace, { recursive: true, force: true }).catch(async () => {
        if (marker && await exists(marker).catch(() => true)) deferredCleanup.add(workspace)
        console.warn('[RemoteHost] Skill synchronization cleanup deferred')
      })
    }
    activeWorkspaces.delete(workspace)
  }
  clearSkillCaches()
  return true
}

async function readBackup(root: string, name: string, version: string, signal: AbortSignal) {
  const storage = join(dirname(root), '.skill-sync')
  try {
    await directory(storage)
    const bytes = await snapshot(join(storage, name + '-' + version), signal)
    if (hash(bytes) === version) return bytes
  } catch {
    signal.throwIfAborted()
  }
}

export async function syncSkillBundle(
  name: string, data: unknown, apply: boolean, signal: AbortSignal, grant: AbortSignal, isCurrent?: () => boolean,
): Promise<Result> {
  const parsed = command.safeParse(data)
  if (!portableSkillName(name) || !parsed.success || signal.aborted || grant.aborted) return { status: 'unsupported' }
  const input = parsed.data
  if (input.action === 'verify') {
    if (apply) return { status: 'unsupported' }
    const status = await verifySkill(name, input, signal)
    signal.throwIfAborted()
    check(isCurrent?.() !== false)
    return { status }
  }
  const transfer = transfers.get(grant)
  const matches = transfer?.name === name && transfer.version === input.version
  if (input.action === 'cancel') {
    if (apply && matches) transfers.delete(grant)
    return { status: apply ? 'added' : 'ready' }
  }
  const root = getMarketSkillsDir()
  const { assertNoPendingMarketRemoval, withInstallationLock } = await import('./market/installationIdentity.js')
  await assertNoPendingMarketRemoval(name)
  checkDestination(root, signal, isCurrent)
  if (apply) await recoverInterruptedPublish(root, name, signal)
  const installed = await currentVersion(root, name, signal)
  let previous = installed
  if (!installed) {
    if (apply) await assertNoPendingSkillReplacement(root, name)
    else previous = await previewDisplacedVersion(root, name, signal)
  }
  checkDestination(root, signal, isCurrent)
  const receipt = replacements.get(grant)?.get(name)
  const replacement = receipt?.root === root && receipt.current === previous ? receipt : undefined
  if (previous === input.version) {
    if (!installed) return { status: 'ready', next: 0 }
    if (apply && matches) transfers.delete(grant)
    if (input.action === 'upload' && replacement && await readBackup(root, name, replacement.previous, signal)) {
      signal.throwIfAborted()
      return { status: 'added', version: previous, previous: replacement.previous }
    }
    return { status: 'added', version: previous }
  }
  if (previous !== input.replace) return { status: 'conflict', version: previous }
  let bytes: Buffer
  if (input.action === 'upload') {
    const chunk = decode(input.content)
    if (hash(chunk) !== input.chunkHash) return { status: 'failed', next: matches ? transfer.chunks.length : 0 }
    check(input.index < input.count && chunk.length > 0)
    check(input.index === input.count - 1 || chunk.length === chunkBytes)
    const state = matches ? transfer : { name, version: input.version, count: input.count, chunks: [] as Buffer[] }
    check(state.count === input.count)
    const next = state.chunks.length
    if (input.index < next) check(state.chunks[input.index].equals(chunk))
    if (input.index !== next) return { status: 'ready', next }
    if (next + 1 < input.count) {
      if (!apply) return { status: 'ready', next }
      signal.throwIfAborted()
      watchGrant(grant)
      state.chunks.push(chunk)
      transfers.set(grant, state)
      return { status: 'ready', next: next + 1 }
    }
    bytes = Buffer.concat([...state.chunks, chunk])
    if (hash(bytes) !== input.version) {
      if (apply && matches) transfers.delete(grant)
      return { status: 'failed', next: 0 }
    }
  } else {
    if (replacement?.previous !== input.version) return { status: 'conflict' }
    const backup = await readBackup(root, name, input.version, signal)
    if (!backup) return { status: 'conflict' }
    bytes = backup
  }
  // Taking the installation lock creates its store, even on a fresh host.
  const files = manifest.parse(JSON.parse(bytes.toString()))
  check(encode(files).equals(bytes))
  if (!apply) return { status: 'ready', next: matches ? transfer.chunks.length : 0 }
  // New names also belong to the market installer. Existing replacements
  // have their own recoverable marker across the two renames.
  const write = () => publish(root, name, files, bytes, previous, signal, isCurrent)
  const published = previous ? await write() : await withInstallationLock(name.toLowerCase(), write, 'sync', signal)
  if (!published) return { status: 'conflict' }
  if (matches) transfers.delete(grant)
  if (input.action === 'upload' && previous && !grant.aborted) {
    watchGrant(grant)
    const entries = replacements.get(grant) ?? new Map<string, Replacement>()
    entries.set(name, { root, current: input.version, previous })
    replacements.set(grant, entries)
  } else {
    replacements.get(grant)?.delete(name)
  }
  return { status: 'added', version: input.version, previous }
}
