import { createHash } from 'node:crypto'
import * as nativeFs from 'node:fs'
import { lstatSync, readdirSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { homedir } from 'node:os'
import * as nativePath from 'node:path'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isMobileSidecar } from '../utils/desktopBundledCli.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { findNativeGitRoot, resolveCanonicalNativeGitRoot } from '../utils/git/projectRoot.js'
import { resolveManagedStoragePath } from '../utils/managedStoragePath.js'
import { sanitizePath } from '../utils/path.js'

export function getMemoryBaseDir(): string {
  const remote = process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR
  return remote
    ? resolveManagedStoragePath(remote, 'CLAUDE_CODE_REMOTE_MEMORY_DIR')
    : getClaudeConfigHomeDir()
}

function projectRoot(cwd: string): string {
  try {
    const physical = realpathSync.native(cwd)
    // Named phone projects own separate memories even when their parent is a repository.
    if (isMobileSidecar()) return physical
    // A worktree can be replaced in a running desktop process. Revalidate
    // the backlink before using another directory as the memory root.
    const { root } = findNativeGitRoot(physical, nativeFs, nativePath)
    if (!root) return physical
    if (!statSync(join(root, '.git')).isFile()) return root
    return realpathSync.native(resolveCanonicalNativeGitRoot(root, nativeFs, nativePath))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return resolve(cwd)
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

export function memoryDirectoryIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

// The path prefix groups recovery candidates after a disk move. Only the full
// ID (including the checkout's physical identity) can activate a memory.
export function projectMemoryIdentity(cwd: string) {
  const root = projectRoot(cwd)
  const git = statSync(join(root, '.git'), { bigint: true, throwIfNoEntry: false })
  const anchor = git ?? statSync(root, { bigint: true, throwIfNoEntry: false })
  const identity = anchor ? memoryDirectoryIdentity(anchor) : 'missing'
  const prefix = 'memory~' + digest(root)
  const checkout = digest((git ? 'git:' : 'dir:') + identity).slice(0, 24)
  const label = Buffer.from(root).toString('base64url')
  const id = prefix + '~v2-' + checkout + (label.length <= 180 ? '~' + label : '')
  return { root, id, prefix, legacyId: sanitizePath(root.normalize('NFC')) }
}

export function memoryProjectLabel(id: string): string | undefined {
  const match = /^memory~([a-f0-9]{32})(?:~v2-[a-f0-9]{24})?(?:~([a-zA-Z0-9_-]+))?$/.exec(id)
  if (!match) return undefined
  if (!match[2]) return id
  const label = Buffer.from(match[2], 'base64url').toString()
  return isAbsolute(label) && digest(label) === match[1] ? label : id
}

// A project alias could borrow another project's entire memory. An alias
// within a project (e.g. memory -> saved-memory) is still supported.
export function checkMemoryLink(parent: string, child: string): void {
  if (!lstatSync(child, { throwIfNoEntry: false })?.isSymbolicLink()) return
  const suffix = relative(realpathSync(parent), realpathSync(child))
  if (!suffix || suffix === '..' || suffix.startsWith('..' + sep) || isAbsolute(suffix)) {
    throw new Error('Link escapes memory directory')
  }
}

export function checkProjectMemoryDirectory(project: string): void {
  const projects = dirname(project)
  checkMemoryLink(dirname(projects), projects)
  if (lstatSync(project, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Linked memory project directory')
  }
  const memory = join(project, 'memory')
  checkMemoryLink(project, memory)
}

// Preserve the historical settings list's current-project hint only for
// simple, unambiguous paths. This hint never selects a CLI memory directory.
function uniquePlainPath(root: string): boolean {
  const home = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME
  let parent = realpathSync.native(home || homedir())
  const parts = relative(parent, root).split(sep)
  if (!parts.every(part => /^[a-zA-Z0-9]+$/.test(part))) return false
  for (const part of parts) {
    const suffix = sanitizePath(relative(parent, root)).toLowerCase()
    const entries = readdirSync(parent, { withFileTypes: true })
    if (entries.some(entry => {
      if (entry.name === part || (!entry.isDirectory() && !entry.isSymbolicLink())) return false
      const slug = sanitizePath(entry.name).toLowerCase()
      return suffix === slug || suffix.startsWith(slug + '-')
    })) return false
    parent = join(parent, part)
  }
  return parent === root
}

// The settings API uses this for display labels only. A session can span
// multiple working directories, and its messages do not prove ownership.
export function parseMemorySession(text: string) {
  let owner: string | undefined
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const record: unknown = JSON.parse(line)
    if (!record || typeof record !== 'object' || Array.isArray(record)) return
    const fields = record as Record<string, unknown>
    for (const candidate of [fields.cwd, fields.workDir, fields.projectPath]) {
      if (candidate === undefined) continue
      if (typeof candidate !== 'string' || !isAbsolute(candidate) || candidate.includes('\0')) return
      const path = resolve(candidate)
      if (owner && path !== owner) return
      owner = path
    }
  }
  if (owner) return { owner }
}

export function resolveProjectMemory(cwd: string, projects: string) {
  const { root, id, legacyId } = projectMemoryIdentity(cwd)
  const current = { root, id, legacyId, legacyOwner: undefined }
  try {
    if (!lstatSync(join(projects, id), { throwIfNoEntry: false }) &&
        lstatSync(join(projects, legacyId), { throwIfNoEntry: false })?.isDirectory() &&
        uniquePlainPath(root)) {
      return { ...current, id: legacyId }
    }
  } catch {
    // An unavailable working directory cannot supply a display hint.
  }
  return current
}
