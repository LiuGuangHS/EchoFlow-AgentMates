import { createHash } from 'node:crypto'
import * as nativeFs from 'node:fs'
import { lstatSync, readdirSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { homedir } from 'node:os'
import * as nativePath from 'node:path'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isMobileSidecar } from '../utils/desktopBundledCli.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { isENOENT } from '../utils/errors.js'
import { readFileSync } from '../utils/fileRead.js'
import { findNativeGitRoot, resolveCanonicalNativeGitRoot } from '../utils/git/projectRoot.js'
import { safeParseJSONWithoutCache } from '../utils/json.js'
import { resolveManagedStoragePath } from '../utils/managedStoragePath.js'
import { sanitizePath } from '../utils/path.js'
import { getManagedSettingsDropInDir } from '../utils/settings/managedPath.js'
import { getSettingsFilePathForSource, getSettingsForSource } from '../utils/settings/settings.js'
import { getCachedParsedFile, setCachedParsedFile, setCachedSettingsForSource } from '../utils/settings/settingsCache.js'
import { SettingsSchema } from '../utils/settings/types.js'
import { filterInvalidPermissionRules, formatZodError } from '../utils/settings/validation.js'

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

// Recovery accepts the native spelling used by older desktop launches as
// well as the NFC slug. A labelled checkout must describe this exact root.
export function matchesMemoryProject(project: ReturnType<typeof projectMemoryIdentity>, id: string): boolean {
  if (id === project.legacyId || id === sanitizePath(project.root) || id === project.prefix) return true
  if (!id.startsWith(project.prefix + '~')) return false
  return memoryProjectLabel(id) === project.root || /^v2-[a-f0-9]{24}$/.test(id.slice(project.prefix.length + 1))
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

// A local recovery belongs to the launch directory, never to a linked settings file.
export function checkMemoryLocalSettings(file: string) {
  const parent = lstatSync(dirname(file), { throwIfNoEntry: false })
  if (parent && !parent.isDirectory()) throw new Error('Choose a regular local settings directory.')
  const entry = lstatSync(file, { throwIfNoEntry: false })
  if (entry && (!entry.isFile() || entry.nlink !== 1)) {
    throw new Error('Choose a regular local settings file.')
  }
  return entry
}

// Even a missing settings file is cached by path. A CLI in another process
// can save or remove the choice without notifying this process.
function refreshCachedMemoryFile(file: string) {
  if (getCachedParsedFile(file)) {
    try {
      const text = readFileSync(file)
      const raw = text.trim() ? safeParseJSONWithoutCache(text, false) : {}
      const { data, warnings } = filterInvalidPermissionRules(raw, file)
      const parsed = SettingsSchema().safeParse(data)
      setCachedParsedFile(file, parsed.success
        ? { settings: parsed.data, errors: warnings }
        : { settings: null, errors: [...warnings, ...formatZodError(parsed.error, file)] })
    } catch (error) {
      if (!isENOENT(error)) throw error
      setCachedParsedFile(file, { settings: null, errors: [] })
    }
  }
}

function refreshMemorySource(source: 'localSettings' | 'userSettings' | 'flagSettings' | 'policySettings', cwd: string) {
  const file = getSettingsFilePathForSource(source, cwd)
  if (file) refreshCachedMemoryFile(file)
  if (source === 'policySettings') {
    // The policy loader merges these files over managed-settings.json. Recheck
    // cached fragments too, leaving precedence and discovery to the loader.
    const dir = getManagedSettingsDropInDir()
    if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.json') && !entry.name.startsWith('.')) {
          refreshCachedMemoryFile(join(dir, entry.name))
        }
      }
    }
  }
  const settings = getSettingsForSource(source, cwd)
  // Local entries are keyed by launch directory, never install one as the
  // process-wide local settings of a different project.
  if (source !== 'localSettings') setCachedSettingsForSource(source, settings)
  return settings?.autoMemoryDirectory
}

export function refreshMemorySettings(cwd: string) {
  checkMemoryLocalSettings(getSettingsFilePathForSource('localSettings', cwd)!)
  refreshMemorySource('policySettings', cwd)
  const local = refreshMemorySource('localSettings', cwd)
  const flag = refreshMemorySource('flagSettings', cwd)
  if (local === undefined && flag === undefined) refreshMemorySource('userSettings', cwd)
  return local
}

// Preserve the historical settings list's current-project hint only for
// simple, unambiguous paths. This hint never selects a CLI memory directory.
function uniquePlainPath(root: string): boolean {
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return false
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

export function resolveProjectMemory(cwd: string, projects: string, entries?: nativeFs.Dirent[]) {
  const project = projectMemoryIdentity(cwd)
  const { root, id, legacyId } = project
  const current = { ...project, checkoutId: id }
  try {
    // A previous physical checkout at this path invalidates the old display hint.
    if (!lstatSync(join(projects, id), { throwIfNoEntry: false }) &&
        lstatSync(join(projects, legacyId), { throwIfNoEntry: false })?.isDirectory() &&
        uniquePlainPath(root) &&
        !(entries ?? readdirSync(projects, { withFileTypes: true })).some(entry =>
          entry.isDirectory() && entry.name.startsWith(project.prefix + '~v2-'))) {
      return { ...current, id: legacyId }
    }
  } catch {
    // An unavailable working directory cannot supply a display hint.
  }
  return current
}
