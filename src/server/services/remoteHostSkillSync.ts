import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, opendir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { z } from 'zod/v4'
import { getMarketSkillsDir, MARKET_META_FILENAME, parseMarketMeta } from './market/marketService.js'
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
}).refine(value => value.digest ? !value.marketId && value.version === undefined : Boolean(value.marketId))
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
    check(offset === stat.size)
    return { bytes: bytes.subarray(0, offset), executable: Boolean(stat.mode & 0o111) }
  } finally {
    await handle.close()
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
  if (!await exists(root)) return 'missing'
  await directory(root)
  const folder = join(root, name)
  if (!await exists(folder)) return 'missing'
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
  const { bytes } = await readSkillFile(metadata, 64 * 1024, signal)
  const meta = parseMarketMeta(JSON.parse(bytes.toString('utf8')))
  check(meta && meta.slug === name)
  if (meta.id !== input.marketId) return 'conflict'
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

async function recoverInterruptedPublish(root: string, requested: string | undefined, signal: AbortSignal) {
  const storage = join(dirname(root), '.skill-sync')
  if (!await exists(storage)) return
  await directory(storage)
  await directory(root)
  for (const entry of await readdir(storage, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^upload-[a-zA-Z0-9]{6}$/.test(entry.name)) continue
    const workspace = join(storage, entry.name)
    const files = await readdir(workspace)
    const marker = files.find(file => file.startsWith('pending-'))
    const match = marker?.match(/^pending-([1-9]\d{0,9})-(old|backup)-([a-f0-9]{64})-(.+)$/)
    if (!match || !portableSkillName(match[4]) || (requested && match[4] !== requested)) continue
    const name = match[4]
    const owner = Number(match[1])
    if (owner === process.pid) {
      if (requested !== undefined) continue
    } else {
      try {
        process.kill(owner, 0)
        continue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
      }
    }
    const backup = join(storage, name + '-' + match[3])
    const old = match[2] === 'old' ? join(workspace, 'old') : backup
    const target = join(root, name)
    if (await exists(old)) {
      check(hash(await snapshot(old, signal)) === match[3])
      if (files.includes('new') && !await exists(target)) {
        const caches = requested ? await import('../../skills/loadSkillsDir.js') : undefined
        if (await currentVersion(root, name, signal) !== undefined) continue
        signal.throwIfAborted()
        await rename(old, target)
        caches?.clearSkillCaches()
      } else if (old !== backup) {
        check(hash(await snapshot(backup, signal)) === match[3])
      }
    }
    await rm(workspace, { recursive: true, force: true })
  }
}

await recoverInterruptedPublish(getMarketSkillsDir(), undefined, new AbortController().signal).catch(() => {})

async function publish(root: string, name: string, bytes: Buffer, previous: string | undefined, signal: AbortSignal) {
  const files = manifest.parse(JSON.parse(bytes.toString()))
  check(encode(files).equals(bytes))
  const { clearSkillCaches } = await import('../../skills/loadSkillsDir.js')
  const storage = join(dirname(root), '.skill-sync')
  await directory(root, true)
  await directory(storage, true)
  const workspace = await mkdtemp(join(storage, 'upload-'))
  const staging = join(workspace, 'new')
  const target = join(root, name)
  const backup = previous && join(storage, name + '-' + previous)
  let displaced: string | undefined
  let preserveWorkspace = false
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
    if (backup) {
      let destination = backup
      if (await exists(backup)) {
        check(hash(await snapshot(backup, signal)) === previous)
        destination = join(workspace, 'old')
      }
      const location = destination === backup ? 'backup' : 'old'
      await writeFile(join(workspace, `pending-${process.pid}-${location}-${previous}-${name}`), '', {
        mode: 0o600, flag: 'wx', signal,
      })
      signal.throwIfAborted()
      await rename(target, destination)
      displaced = destination
      check(hash(await snapshot(displaced, signal)) === previous)
    }
    signal.throwIfAborted()
    await rename(staging, target)
  } catch (error) {
    if (displaced) {
      preserveWorkspace = displaced !== backup
      if (!await exists(target)) {
        await rename(displaced, target)
        preserveWorkspace = false
      }
    }
    throw error
  } finally {
    if (!preserveWorkspace) await rm(workspace, { recursive: true, force: true })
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
  name: string, data: unknown, apply: boolean, signal: AbortSignal, grant: AbortSignal,
): Promise<Result> {
  const parsed = command.safeParse(data)
  if (!portableSkillName(name) || !parsed.success || signal.aborted || grant.aborted) return { status: 'unsupported' }
  const input = parsed.data
  if (input.action === 'verify') {
    if (apply) return { status: 'unsupported' }
    const status = await verifySkill(name, input, signal)
    signal.throwIfAborted()
    return { status }
  }
  const transfer = transfers.get(grant)
  const matches = transfer?.name === name && transfer.version === input.version
  if (input.action === 'cancel') {
    if (apply && matches) transfers.delete(grant)
    return { status: apply ? 'added' : 'ready' }
  }
  const root = getMarketSkillsDir()
  await recoverInterruptedPublish(root, name, signal)
  const previous = await currentVersion(root, name, signal)
  const receipt = replacements.get(grant)?.get(name)
  const replacement = receipt?.root === root && receipt.current === previous ? receipt : undefined
  if (previous === input.version) {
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
  if (!apply) {
    check(encode(manifest.parse(JSON.parse(bytes.toString()))).equals(bytes))
    return { status: 'ready', next: matches ? transfer.chunks.length : 0 }
  }
  if (!await publish(root, name, bytes, previous, signal)) return { status: 'conflict' }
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
