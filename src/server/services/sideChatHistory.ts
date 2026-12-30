import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs'
import { open, readdir, stat, type FileHandle } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { createPrivateStorageTempDirectory } from '../../utils/cachePaths.js'
import { ApiError } from '../middleware/errorHandler.js'
import { withHistoryReadBudget } from './boundedSessionHistory.js'
import { ECHOFLOW_APP_ID, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'

export type SideChatHistory = {
  path: string
  source: string
  bytes: number
  digest: string
  resumeAt: string
  checkParent: () => Promise<void>
}

const identity = (file: BigIntStats) => `${file.dev}:${file.ino}:${file.birthtimeNs}`
const revision = (file: BigIntStats) => `${identity(file)}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`
const changed = () => ApiError.conflict('Parent session history changed. Open a new side chat.')

async function currentRevision(path: string) {
  return stat(path, { bigint: true }).then(revision, () => undefined)
}

// Hash exactly the bytes the CLI will read, retaining neither the parsed
// transcript nor a file descriptor while the user leaves the side chat idle.
async function readPrefix(
  path: string, signal: AbortSignal, history?: SideChatHistory, output?: FileHandle,
) {
  return withHistoryReadBudget(signal, async () => {
    const parent = await open(path, 'r').catch(() => { throw changed() })
    try {
      const before = await parent.stat({ bigint: true })
      const bytes = history?.bytes ?? Number(before.size)
      if (!before.isFile() || !Number.isSafeInteger(bytes) || before.size < BigInt(bytes)) throw changed()
      if (history && history.source !== identity(before)) throw changed()
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, bytes))
      let offset = 0
      while (offset < bytes) {
        signal.throwIfAborted()
        const { bytesRead } = await parent.read(buffer, 0, Math.min(buffer.length, bytes - offset), offset)
        if (!bytesRead) throw changed()
        hash.update(buffer.subarray(0, bytesRead))
        if (output) await writeChunk(output, buffer, bytesRead, offset, signal)
        offset += bytesRead
      }
      signal.throwIfAborted()
      const digest = hash.digest('hex')
      if (history && history.digest !== digest) throw changed()
      return { source: identity(before), bytes, digest, version: revision(before) }
    } finally {
      await parent.close()
    }
  }, 'recovery')
}

async function writeChunk(file: FileHandle, data: Buffer, size: number, offset: number, signal?: AbortSignal) {
  let written = 0
  while (written < size) {
    signal?.throwIfAborted()
    const { bytesWritten } = await file.write(data, written, size - written, offset + written)
    if (!bytesWritten) throw new Error('Incomplete side chat resume input')
    written += bytesWritten
  }
}

export async function captureSideChatHistory(
  path: string, checkParent: () => Promise<void>, signal: AbortSignal,
): Promise<SideChatHistory> {
  signal.throwIfAborted()
  await recoverAbandonedInputs()
  const { source, bytes, digest, version } = await readPrefix(path, signal)
  const resumeAt = await withHistoryReadBudget(signal, async () => {
    const { loadMessagesFromJsonlPath } = await import('../../utils/conversationRecovery.js')
    const { messages } = await loadMessagesFromJsonlPath(path)
    return messages.findLast(message => message.type !== 'system')?.uuid
  }, 'recovery')
  signal.throwIfAborted()
  if (await currentRevision(path) !== version) throw changed()
  if (!resumeAt) throw ApiError.conflict('Start a conversation before opening a side chat')
  return { path, source, bytes, digest, resumeAt, checkParent }
}

const inputName = 'resume.jsonl'
const markerName = '.echoflow-side-chat'
const ownedInputs = new Map<string, string>()

function scratchRoot() {
  const internal = getEchoFlowInternalDir()
  const root = join(internal, 'tmp')
  if (lstatSync(internal, { throwIfNoEntry: false })?.isDirectory() &&
      lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return root
}

function ownerRecord(directory: string, pid: number, folder: BigIntStats, input: BigIntStats, marker: BigIntStats) {
  return {
    owner: ECHOFLOW_APP_ID, purpose: 'side-chat', version: 1, host: hostname(), pid, directory,
    folder: identity(folder), input: identity(input), marker: identity(marker),
  }
}

function readMarker(path: string, marker: BigIntStats) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (!opened.isFile() || opened.nlink !== 1n || revision(opened) !== revision(marker)) return
    const data = Buffer.alloc(Number(marker.size))
    if (readSync(fd, data, 0, data.length, 0) === data.length) return data.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

// A copying marker is valid before the first transcript byte lands. A completed
// marker additionally pins the closed file's revision. Never adopt a new marker
// while finishing a copy, admitting the first turn or releasing a live input.
function inspectInput(directory: string, pid: number, expected?: string) {
  const root = dirname(directory)
  if (root !== scratchRoot()) return
  const folder = lstatSync(directory, { bigint: true, throwIfNoEntry: false })
  if (!folder?.isDirectory() || !folder.ino || folder.dev !== lstatSync(root, { bigint: true }).dev) return
  const uid = process.geteuid?.()
  if (uid !== undefined && folder.uid !== BigInt(uid)) return
  const names = readdirSync(directory)
  if (names.length !== 2 || !names.includes(inputName) || !names.includes(markerName)) return
  const path = join(directory, inputName)
  const markerPath = join(directory, markerName)
  const input = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  const marker = lstatSync(markerPath, { bigint: true, throwIfNoEntry: false })
  if (!input?.isFile() || !marker?.isFile() || input.nlink !== 1n || marker.nlink !== 1n ||
      !input.ino || !marker.ino || input.dev !== folder.dev || marker.dev !== folder.dev ||
      input.uid !== folder.uid || marker.uid !== folder.uid) return
  const owner = ownerRecord(directory, pid, folder, input, marker)
  const copying = JSON.stringify(owner)
  const complete = JSON.stringify({ ...owner, revision: revision(input) })
  if (marker.size !== BigInt(Buffer.byteLength(copying)) && marker.size !== BigInt(Buffer.byteLength(complete))) return
  const record = readMarker(markerPath, marker)
  if ((expected && record !== expected) || (record !== copying && record !== complete)) return
  if (root !== scratchRoot()) return
  for (const [item, before] of [[directory, folder], [markerPath, marker], [path, input]] as const) {
    const current = lstatSync(item, { bigint: true, throwIfNoEntry: false })
    if (!current || current.nlink !== before.nlink || revision(current) !== revision(before)) return
  }
  return { path, markerPath, input, complete }
}

function removeInput(directory: string, pid = process.pid) {
  const expected = ownedInputs.get(directory)
  if (pid === process.pid && !expected) return
  ownedInputs.delete(directory)
  try {
    const owned = inspectInput(directory, pid, expected)
    if (!owned) return
    unlinkSync(owned.path)
    unlinkSync(owned.markerPath)
    rmdirSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    if (expected) ownedInputs.set(directory, expected)
    console.warn('Could not release side chat resume input', error)
  }
}

async function recoverAbandonedInputs() {
  try {
    const root = scratchRoot()
    if (!root) return
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const match = /^side-chat-([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/.exec(entry.name)
      if (!entry.isDirectory() || !match) continue
      const pid = Number(match[1])
      if (pid === process.pid || pid > 0x7fffffff) continue
      try {
        process.kill(pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') removeInput(join(root, entry.name), pid)
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Could not recover side chat inputs', error)
  }
}

process.once('exit', () => {
  for (const directory of [...ownedInputs.keys()]) removeInput(directory)
})

async function copyPrefix(directory: string, history: SideChatHistory, signal: AbortSignal) {
  const folder = lstatSync(directory, { bigint: true })
  if (!folder.isDirectory()) throw changed()
  const path = join(directory, inputName)
  const marker = await open(join(directory, markerName), 'wx', 0o600)
  try {
    async function stamp(record: string) {
      const data = Buffer.from(record)
      await writeChunk(marker, data, data.length, 0)
      ownedInputs.set(directory, record)
    }
    const input = await open(path, 'wx', 0o600)
    let copying: string
    let version: string
    try {
      const owner = ownerRecord(directory, process.pid, folder, await input.stat({ bigint: true }), await marker.stat({ bigint: true }))
      // Establish ownership before writing even a partial transcript.
      copying = JSON.stringify(owner)
      await stamp(copying)
      if (!inspectInput(directory, process.pid, copying)) throw changed()
      version = (await readPrefix(history.path, signal, history, input)).version
    } finally {
      await input.close()
    }
    // Windows may finalize the write timestamp only when the handle closes.
    signal.throwIfAborted()
    const owned = inspectInput(directory, process.pid, copying)
    if (!owned || owned.input.size !== BigInt(history.bytes)) throw changed()
    await stamp(owned.complete)
    return { path, version, complete: owned.complete }
  } finally {
    await marker.close()
  }
}

// The CLI rebuilds the active chain before it applies --resume-session-at.
// A later compact boundary can retain the same leaf under a new summary.
export async function prepareSideChatHistory(history: SideChatHistory, signal: AbortSignal) {
  signal.throwIfAborted()
  const directory = await createPrivateStorageTempDirectory(`side-chat-${process.pid}-`)
  try {
    const copy = await copyPrefix(directory, history, signal)
    return {
      path: copy.path,
      release() { removeInput(directory) },
      async verify() {
        signal.throwIfAborted()
        await history.checkParent()
        if (await currentRevision(history.path) !== copy.version) {
          // An append is safe only if the captured prefix still matches.
          copy.version = (await readPrefix(history.path, signal, history)).version
          await history.checkParent()
          if (await currentRevision(history.path) !== copy.version) throw changed()
        }
        signal.throwIfAborted()
        if (!inspectInput(directory, process.pid, copy.complete)) throw changed()
      },
    }
  } catch (error) {
    removeInput(directory)
    throw error
  }
}
