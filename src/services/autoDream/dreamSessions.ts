import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { getOriginalCwd, getSessionId } from '../../bootstrap/state.js'
import { getMemoryLaunchOptions } from '../../memdir/paths.js'
import { projectMemoryIdentity } from '../../memdir/projectMemory.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { getErrnoCode } from '../../utils/errors.js'
import { readSessionArchiveSnapshot, resolveSessionArchive } from '../../utils/sessionArchiveStore.js'
import { getProjectDir } from '../../utils/sessionStorage.js'
import { validateUuid } from '../../utils/uuid.js'

type Candidate = {
  id: string
  path: string
  file: BigIntStats
  projectId: string
  checkoutCreated: number
}

export type DreamSession = {
  id: string
  path: string
  isCurrent(): Promise<boolean>
}

// A removed or replaced entry is ineligible. Other I/O failures leave the
// scan incomplete, even when enough other sessions passed the threshold.
function missingEntry(error: unknown): boolean {
  const code = getErrnoCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP'
}

async function plainDirectory(path: string) {
  return (await lstat(dirname(path))).isDirectory() && (await lstat(path)).isDirectory()
}

function unchanged(file: BigIntStats, current: BigIntStats): boolean {
  return current.isFile() && current.nlink === 1n && current.dev === file.dev &&
    current.ino === file.ino && current.size === file.size &&
    current.ctimeNs === file.ctimeNs && current.mtimeNs === file.mtimeNs
}

// The session slug can collide across projects. Verify every row on the same
// descriptor, retaining only one chunk and the unfinished JSONL record.
async function* transcriptLines({ path, file }: Candidate, signal?: AbortSignal) {
  const flags = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK
  const handle = await open(path, constants.O_RDONLY | flags)
  try {
    signal?.throwIfAborted()
    if (!unchanged(file, await handle.stat({ bigint: true }))) return
    const size = Number(file.size)
    const chunk = Buffer.alloc(Math.min(size, 64 * 1024))
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let offset = 0
    let pending = ''
    while (offset < size) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - offset), offset)
      signal?.throwIfAborted()
      if (!bytesRead) throw new Error('Transcript truncated during consolidation scan')
      offset += bytesRead
      const text = decoder.decode(chunk.subarray(0, bytesRead), { stream: offset < size })
      const lines = text.split('\n')
      lines[0] = pending + lines[0]
      pending = lines.pop()!
      yield* lines
    }
    if (pending) yield pending
  } finally {
    await handle.close()
  }
}

async function transcriptOwners(candidate: Candidate, signal?: AbortSignal) {
  const { id, checkoutCreated } = candidate
  const owners = new Set<string>()
  let archived = false
  let hasDesktopOwner = false
  let hasMessages = false
  for await (const line of transcriptLines(candidate, signal)) {
    if (!line.trim()) continue
    const row: Record<string, unknown> = JSON.parse(line)
    if (!row || typeof row !== 'object' || Array.isArray(row)) return
    if (row.isSidechain || (row.sessionId !== undefined && row.sessionId !== id)) return
    const paths = [row.cwd, row.workDir, row.projectPath]
    if (row.type === 'worktree-state' && row.worktreeSession !== null) {
      const tree = row.worktreeSession
      if (!tree || typeof tree !== 'object' || !('originalCwd' in tree) || !('worktreePath' in tree)) return
      paths.push(tree.originalCwd, tree.worktreePath)
    }
    for (const path of paths) {
      if (path === undefined) continue
      if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') ||
          path.length > 4096 || /^[\\/]{2}/.test(path)) return
      owners.add(path)
    }
    if (row.type === 'session-archive' || (row.type === 'session-meta' && 'archived' in row)) {
      if (typeof row.archived !== 'boolean') return
      archived = row.archived
    }
    // Legacy desktop messages sometimes have only a leading session-meta workDir.
    if (row.type === 'session-meta' && row.workDir !== undefined) hasDesktopOwner = true
    if (row.type !== 'user' && row.type !== 'assistant') continue
    if (!hasDesktopOwner && paths.every(path => path === undefined)) return
    if (row.timestamp !== undefined) {
      const time = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : row.timestamp
      if (typeof time !== 'number' || !Number.isFinite(time) || time < checkoutCreated) return
    }
    if (row.message && typeof row.message === 'object' && 'content' in row.message) hasMessages = true
  }
  if (hasMessages) return { owners, archived }
}

async function* candidatesSince(since: number, signal?: AbortSignal): AsyncGenerator<Candidate> {
  const cwd = getOriginalCwd()
  const directory = getProjectDir(cwd)
  if (signal?.aborted || !(await plainDirectory(directory).catch(() => false))) return
  const project = projectMemoryIdentity(getMemoryLaunchOptions().cwd)
  if (projectMemoryIdentity(cwd).id !== project.id) return
  const anchor = await stat(join(project.root, '.git')).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return stat(project.root)
  })
  const created = Math.floor(anchor.birthtimeMs)
  const archive = readSessionArchiveSnapshot(getClaudeConfigHomeDir())
  for await (const entry of await opendir(directory)) {
    if (signal?.aborted) return
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
    const id = validateUuid(entry.name.slice(0, -6))
    if (!id || id.toLowerCase() === getSessionId().toLowerCase()) continue
    if (resolveSessionArchive(archive, id) === true) continue
    const path = join(directory, entry.name)
    const file = await lstat(path, { bigint: true }).catch(error => {
      if (!missingEntry(error)) throw error
      return undefined
    })
    if (!file?.isFile() || file.nlink !== 1n || file.size === 0n) continue
    // A newly appended transcript can share the filesystem tick of the
    // previous lock, even if it arrived after that scan had enumerated it.
    if (Number(file.mtimeNs) / 1e6 < since || file.mtimeMs < created ||
        (file.birthtimeMs > 0n && file.birthtimeMs < created)) continue
    yield { id, path, file, projectId: project.id, checkoutCreated: created }
  }
}

// A cheap preflight only. The full scan after acquisition must meet the same
// threshold with verified owners and legacy archive decisions.
export async function hasDreamCandidates(since: number, minimum: number, signal: AbortSignal) {
  let count = 0
  for await (const _candidate of candidatesSince(since, signal)) {
    if (++count >= minimum) return true
  }
  return false
}

export async function selectDreamSessions(since: number, signal?: AbortSignal): Promise<DreamSession[]> {
  const candidates: Candidate[] = []
  for await (const candidate of candidatesSince(since, signal)) candidates.push(candidate)
  if (signal?.aborted) return []
  candidates.sort((a, b) => Number(b.file.mtimeNs - a.file.mtimeNs))
  const selected: DreamSession[] = []
  for (const candidate of candidates) {
    if (signal?.aborted) return []
    const { id, path, file, projectId } = candidate
    const directory = dirname(path)
    const evidence = await transcriptOwners(candidate, signal).catch(error => {
      // JSON.parse and the fatal UTF-8 decoder reject malformed records.
      if (signal?.aborted || missingEntry(error) ||
          error instanceof SyntaxError || error instanceof TypeError) return
      throw error
    })
    if (!evidence) continue
    // The fork may read a file several turns later. Recheck its identity,
    // every owning checkout and the user's latest archive choice.
    const isCurrent = async () => {
      try {
        if (signal?.aborted || id.toLowerCase() === getSessionId().toLowerCase()) return false
        if (directory !== getProjectDir(getOriginalCwd()) || !(await plainDirectory(directory))) return false
        if (!unchanged(file, await lstat(path, { bigint: true }))) return false
        const roots = [getOriginalCwd(), getMemoryLaunchOptions().cwd, ...evidence.owners]
        if (!roots.every(root => projectMemoryIdentity(root).id === projectId)) return false
        const snapshot = readSessionArchiveSnapshot(getClaudeConfigHomeDir())
        return resolveSessionArchive(snapshot, id, evidence.archived) === false
      } catch (error) {
        if (missingEntry(error)) return false
        throw error
      }
    }
    if (await isCurrent()) selected.push({ id, path, isCurrent })
  }
  return signal?.aborted ? [] : selected
}
