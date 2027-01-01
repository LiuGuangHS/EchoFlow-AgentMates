import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { parseTree, type ParseError } from 'jsonc-parser/lib/esm/main.js'

import { PRODUCT_IDENTITY, PRODUCT_NAME, PRODUCT_APP_ID, PRODUCT_CONFIG_DIR } from './productIdentity.generated'
import { LEGACY_INTERNAL_DIRNAMES } from '../shared/brandCompatibility'
import { decodeJsonText, parseStoredJson, stringifyJsonUpdate } from './jsonRead'

export const ECHOFLOW_APP_NAME = PRODUCT_NAME
export const ECHOFLOW_APP_ID = PRODUCT_APP_ID
export const ECHOFLOW_INTERNAL_DIR = PRODUCT_CONFIG_DIR
export const ECHOFLOW_MARKER_FILE = 'app.json'
export const ECHOFLOW_DATA_ENV = 'CLAUDE_CONFIG_DIR'

export type ResolveOptions = {
  env?: Readonly<Record<string, string | undefined>>
  platform?: NodeJS.Platform
  homeDir?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export type EchoFlowOwnershipMarker = {
  owner: string
  appId: typeof ECHOFLOW_APP_ID
  schemaVersion: 1
}

export const LEGACY_OWNERSHIP_NAMES: readonly string[] = [PRODUCT_IDENTITY.storageName, ...PRODUCT_IDENTITY.legacyDesktopNames]

type PreviousMarker = { owner: string; appId: 'com.echoflow.code.desktop'; schemaVersion: 1 }

function isPreviousMarker(value: unknown): value is PreviousMarker {
  return isRecord(value) && value.owner === PRODUCT_IDENTITY.storageName && value.appId === 'com.echoflow.code.desktop' && value.schemaVersion === 1
}

// An old app.json could have been copied by a cancelled move. Only accept a
// selected, used desktop root. Cold migration verifies both database schemas
// before this marker can be replaced, while the original namespace is intact.
function selectedPreviousDesktop(directory: string, selected: StorageBinding, home: string): boolean {
  if (selected.selection !== 'explicit' || selected.root !== directory ||
    selected.internalDir !== path.join(directory, ECHOFLOW_INTERNAL_DIR) || realpathSync.native(directory) !== directory) return false
  const shared = path.join(home, '.claude')
  const overlaps = (parent: string, child: string) => {
    const relative = path.relative(parent, child)
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
  }
  if (overlaps(directory, shared) || overlaps(shared, directory) ||
    directory === path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), PRODUCT_NAME) ||
    directory === path.join(home, 'Library', 'Application Support', PRODUCT_NAME)) return false
  const internal = path.join(directory, LEGACY_INTERNAL_DIRNAMES[0])
  const db = path.join(internal, 'db')
  const logs = path.join(internal, 'diagnostics')
  for (const folder of [internal, db, logs]) {
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return false
  }
  const stateFile = path.join(directory, 'desktop-server-state.json')
  for (const file of [stateFile, path.join(logs, 'electron-host.log'), path.join(db, 'index-v1.sqlite'), path.join(db, 'search-index-v1.sqlite')]) {
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.nlink !== 1 || !stat.size || (file === stateFile && stat.size > 4096)) return false
  }
  const state = parseStoredJson(decodeJsonText(readFileSync(stateFile)))
  return isRecord(state) && !('version' in state) && !('schemaVersion' in state) &&
    typeof state.lastPort === 'number' && Number.isInteger(state.lastPort) && state.lastPort > 0 && state.lastPort <= 65535
}

export function isEchoFlowOwnershipMarker(value: unknown, directory?: string, selected?: StorageBinding): value is EchoFlowOwnershipMarker | PreviousMarker {
  if (directory && isPreviousMarker(value)) {
    const home = os.homedir()
    const previousRoots = [
      path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), PRODUCT_IDENTITY.storageName),
      path.join(home, 'Library', 'Application Support', PRODUCT_IDENTITY.storageName),
      getDefaultEchoFlowConfigDir({ platform: 'linux', homeDir: home }),
    ]
    if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return false
    const canonical = realpathSync.native(directory)
    return previousRoots.some(root => lstatSync(root, { throwIfNoEntry: false })?.isDirectory()
      && realpathSync.native(root) === canonical) || (!!selected && selectedPreviousDesktop(directory, selected, home))
  }
  return isRecord(value)
    && typeof value.owner === 'string'
    && (value.owner === PRODUCT_NAME || LEGACY_OWNERSHIP_NAMES.includes(value.owner))
    && value.appId === PRODUCT_APP_ID
    && value.schemaVersion === 1
}

function namedDefaultRoot(local: string, platform: 'win32' | 'darwin'): string {
  const current = path.join(local, ECHOFLOW_APP_NAME)
  const previous = path.join(local, PRODUCT_IDENTITY.storageName)
  // macOS Electron can create an empty default profile even after userData
  // was bound to the verified 0.7.7 root. Keep that binding on relaunch.
  const profile = lstatSync(current, { throwIfNoEntry: false })
  if (profile && (platform !== 'darwin' || !profile.isDirectory() || readdirSync(current).length > 0)) return current
  const directory = lstatSync(previous, { throwIfNoEntry: false })
  if (!directory) return current
  if (!directory.isDirectory()) throw new Error('Linked or invalid previous desktop profile')
  const marker = getEchoFlowMarkerPath(previous)
  const file = lstatSync(marker, { throwIfNoEntry: false })
  if (!file) return current
  if (!file.isFile() || file.nlink !== 1) throw new Error('Linked or invalid previous desktop marker')
  const value = parseStoredJson(decodeJsonText(readFileSync(marker)))
  return isPreviousMarker(value) || isEchoFlowOwnershipMarker(value) ? previous : current
}

const browserCaches = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'ShaderCache', 'GrShaderCache',
])
const browserDirectories = new Set([
  ...browserCaches, 'Dictionaries',
  'Local Storage', 'Network', 'Partitions', 'Session Storage', 'Shared Dictionary', 'blob_storage',
  'IndexedDB', 'WebStorage', 'Crashpad',
])
const browserFiles = new Set([
  '.updaterId', 'Local State', 'Preferences', 'lockfile', 'DIPS', 'DIPS-wal', 'DIPS-shm', 'DIPS-journal',
  'SharedStorage', 'SharedStorage-wal', 'SharedStorage-shm', 'SharedStorage-journal',
])

/** v0.7.7 used populated Local even when Chromium left a separate package profile in Roaming.
 * Leave that browser state untouched. Any app state or unknown entry still requires resolution. */
export function retainedWindowsBrowserProfile(root: string, options: ResolveOptions = {}): string | undefined {
  if ((options.platform ?? process.platform) !== 'win32') return
  const env = options.env ?? process.env
  if (!env.APPDATA || !env.LOCALAPPDATA || !path.isAbsolute(env.APPDATA) || !path.isAbsolute(env.LOCALAPPDATA)) return
  if (root !== path.join(env.LOCALAPPDATA, PRODUCT_IDENTITY.storageName)) return
  const browser = path.join(env.APPDATA, PRODUCT_IDENTITY.legacyDesktopPackageNames[0])
  if (!lstatSync(browser, { throwIfNoEntry: false })?.isDirectory()) return
  if (namedDefaultRoot(env.LOCALAPPDATA, 'win32') !== root ||
    realpathSync.native(root) !== root || realpathSync.native(browser) !== browser) return
  // Login partitions and the updater ID are optional in earlier installations.
  const required = new Set(['Local State', 'Preferences'])
  for (const entry of readdirSync(browser, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!browserDirectories.has(entry.name)) return
    } else {
      if (!entry.isFile() || (!browserFiles.has(entry.name) && !/^[a-z]{2}-[A-Z]{2}-\d+-\d+\.bdic$/.test(entry.name))) return
      if (lstatSync(path.join(browser, entry.name)).nlink !== 1) return
    }
    required.delete(entry.name)
  }
  if (!required.size) return browser
}

const legacyCaches = new Set([...browserCaches, 'Crashpad', 'logs'])
const emptyCacheLeaves = new Set(['Cache/Cache_Data', 'Code Cache/js', 'Code Cache/wasm'])

// Portable v0.7.7 also put project logs under Cache. Keep the flat Chromium
// block-file rule separate from the entirely empty legacy directory layout.
function hasOnlyBrowserCaches(directory: string, previousLocal: boolean): boolean {
  const entries = readdirSync(directory)
  const allowed = previousLocal ? legacyCaches : browserCaches
  if (!entries.length || entries.some(name => !allowed.has(name))) return false
  let allowBlocks = entries.every(name => browserCaches.has(name))
  let allowEmptyLeaves = previousLocal
  for (const name of entries) {
    const cache = path.join(directory, name)
    if (!lstatSync(cache).isDirectory()) return false
    for (const file of readdirSync(cache)) {
      const item = path.join(cache, file)
      if (allowBlocks && /^(?:index|data_[0-3]|f_[0-9a-f]{6})$/.test(file)) {
        const stat = lstatSync(item)
        if (!stat.isFile() || stat.nlink !== 1) return false
        allowEmptyLeaves = false
      } else if (allowEmptyLeaves && emptyCacheLeaves.has(`${name}/${file}`)) {
        if (!lstatSync(item).isDirectory() || readdirSync(item).length) return false
        allowBlocks = false
      } else return false
    }
  }
  return true
}

const legacyProfileNames = new Set([...LEGACY_OWNERSHIP_NAMES, ...PRODUCT_IDENTITY.legacyDesktopPackageNames])

/** Match the Windows installer's profile candidates, including competing current names. */
export function desktopStorageProfileNames(platform: NodeJS.Platform): string[] {
  const names = new Set(legacyProfileNames)
  if (platform === 'win32') {
    names.add(PRODUCT_NAME)
    names.add(PRODUCT_IDENTITY.slug)
  }
  return [...names]
}

function readWindowsProfileMarker(root: string): unknown {
  const directory = lstatSync(root, { throwIfNoEntry: false })
  if (!directory) return
  if (!directory.isDirectory() || realpathSync.native(root) !== root) throw new Error('Linked or invalid previous Windows profile')
  const marker = getEchoFlowMarkerPath(root)
  const file = lstatSync(marker, { throwIfNoEntry: false })
  // An unmarked populated profile still participates in conflict detection.
  if (!file) return readdirSync(root).length ? null : undefined
  if (!file.isFile() || file.nlink !== 1) throw new Error('Linked or invalid previous Windows marker')
  return parseStoredJson(decodeJsonText(readFileSync(marker)))
}

/** v0.7.7 used Local with or without a separate Roaming profile. Never merge the two. */
export function retainedWindowsProfile(root: string, options: ResolveOptions = {}): { roaming?: string; sharedHost?: string } | undefined {
  if ((options.platform ?? process.platform) !== 'win32') return
  const env = options.env ?? process.env
  const home = options.homeDir ?? os.homedir()
  const localParent = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
  const roamingParent = env.APPDATA || path.join(home, 'AppData', 'Roaming')
  const current = path.join(localParent, PRODUCT_NAME)
  const previousLocal = root === path.join(localParent, PRODUCT_IDENTITY.storageName)
  if (!path.isAbsolute(root) || !path.isAbsolute(roamingParent) || path.relative(localParent, roamingParent) === '') return
  if (!previousLocal && root !== current) return
  if (previousLocal && lstatSync(current, { throwIfNoEntry: false })) return
  const marker = readWindowsProfileMarker(root)
  const currentMarker = isEchoFlowOwnershipMarker(marker) && marker.owner === PRODUCT_NAME
  if (!currentMarker && !(previousLocal && isPreviousMarker(marker))) return
  let roaming: string | undefined
  for (const name of legacyProfileNames) {
    const candidate = path.join(roamingParent, name)
    const previous = readWindowsProfileMarker(candidate)
    if (previous === undefined) continue
    const cacheOnly = previous === null && hasOnlyBrowserCaches(candidate, previousLocal)
    if (!cacheOnly) {
      // The old package slug is a normal migration source outside the cache-only case.
      if (name !== PRODUCT_IDENTITY.legacyDesktopPackageNames[0] && name !== PRODUCT_IDENTITY.storageName) continue
      if (!previousLocal) return
      if (!isPreviousMarker(previous) && retainedWindowsBrowserProfile(root, options) !== candidate) return
    }
    if (roaming || candidate === root || candidate.startsWith(root + path.sep) || root.startsWith(candidate + path.sep)) return
    roaming = candidate
  }
  if (!previousLocal) return roaming ? { roaming } : undefined
  const shared = path.join(home, '.claude')
  return { roaming, sharedHost: hasOnlyLegacyHostState(shared) ? shared : undefined }
}

const windowFields = ['x', 'y', 'width', 'height', 'maximized']
const appearanceFields = ['isDark', 'background', 'lightBackground', 'followSystem']

function interruptedUiWrite(name: string, text: string): boolean {
  const fields = name === 'window-state.json' ? windowFields
    : name === 'appearance-state.json' ? appearanceFields : undefined
  if (!fields) return false
  if (!text.trim()) return true

  // Only a prefix of the old flat object qualifies. An incomplete final
  // string, boolean or negative coordinate can end in the middle of a token.
  const errors: ParseError[] = []
  const partial = parseTree(text, errors, { disallowComments: true })
  if (partial?.type !== 'object' || errors.at(-1)?.offset !== text.length) return false
  for (const { offset, length } of errors) {
    if (offset + length !== text.length) return false
    if (!length || text[offset] === '"') continue
    if (!text.slice(0, offset).trimEnd().endsWith(':') ||
      !['true', 'false', '-'].some(token => token.startsWith(text.slice(offset)))) return false
  }
  const remaining = new Set(fields)
  for (const property of partial.children ?? []) {
    const [key, value] = property.children ?? []
    if (!key || value?.type === 'object' || value?.type === 'array') return false
    if (key.offset + key.length === text.length) {
      return [...remaining].some(field => JSON.stringify(field).startsWith(text.slice(key.offset)))
    }
    if (!remaining.delete(key.value)) return false
  }
  return true
}

/** Only for a verified Windows Local profile. An interrupted UI write can be
 * left in place, but cannot establish ownership or seed the new desktop. */
export function parseRetainedWindowsState(name: string, text: string): unknown {
  try {
    return parseStoredJson(text)
  } catch (error) {
    if (error instanceof SyntaxError && interruptedUiWrite(name, text)) return undefined
    throw error
  }
}

function knownDesktopState(shared: string, name: string): boolean {
  const file = path.join(shared, name)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return true
  if (stat.isSymbolicLink()) throw new Error(`Linked legacy storage requires explicit resolution: ${file}`)
  if (!stat.isFile() || stat.nlink !== 1) return false
  const state = parseRetainedWindowsState(name, decodeJsonText(readFileSync(file)))
  if (state === undefined) return true
  if (!isRecord(state) || 'version' in state || 'schemaVersion' in state) return false
  if (name === 'window-state.json') {
    return ['x', 'y', 'width', 'height'].every(key => Number.isFinite(state[key])) &&
      Number(state.width) > 0 && Number(state.height) > 0 && typeof state.maximized === 'boolean'
  }
  if (name === 'appearance-state.json') {
    return typeof state.isDark === 'boolean' && typeof state.followSystem === 'boolean' &&
      [state.background, state.lightBackground].every(color => typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color))
  }
  return name === 'terminal-config.json' && (state.bash_path === null || typeof state.bash_path === 'string')
}

const hostLogs = new Set(['diagnostics.jsonl', 'cli-diagnostics.jsonl', 'runtime-errors.log', 'electron-host.log'])

function hasOnlyHostFiles(directory: string, name: 'diagnostics' | 'db'): boolean {
  const files = readdirSync(directory)
  return files.every(file => {
    const item = path.join(directory, file)
    const stat = lstatSync(item)
    if (name === 'diagnostics' && file === 'exports') return stat.isDirectory() && !readdirSync(item).length
    if (!stat.isFile() || stat.nlink !== 1) return false
    if (name === 'diagnostics') return hostLogs.has(file)
    const index = /^((?:index-v1|search-index-v1|trace-index-v1)\.sqlite)(?:-(?:wal|shm|journal))?$/.exec(file)
    return !!index && files.includes(index[1]!)
  })
}

function populatedOrInvalid(directory: string): boolean {
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  return !!stat && (!stat.isDirectory() || readdirSync(directory).length > 0)
}

/** Leave only host residue in place. Migration needs the whole snapshot, including
 * desktop state, whenever the session index can identify shared transcripts. */
function hasOnlyLegacyHostState(shared: string): boolean {
  if (!lstatSync(shared, { throwIfNoEntry: false })?.isDirectory() || realpathSync.native(shared) !== shared) return false
  if (lstatSync(getEchoFlowMarkerPath(shared), { throwIfNoEntry: false }) || populatedOrInvalid(path.join(shared, PRODUCT_CONFIG_DIR))) return false
  const directory = path.join(shared, LEGACY_INTERNAL_DIRNAMES[0])
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  if (stat) {
    if (!stat.isDirectory()) return false
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || (entry.name !== 'diagnostics' && entry.name !== 'db')) return false
      if (!hasOnlyHostFiles(path.join(directory, entry.name), entry.name)) return false
    }
    if (lstatSync(path.join(directory, 'db', 'index-v1.sqlite'), { throwIfNoEntry: false }) &&
      populatedOrInvalid(path.join(shared, 'projects'))) return false
  }
  return ['window-state.json', 'appearance-state.json', 'terminal-config.json'].every(name => knownDesktopState(shared, name))
}

export function getDefaultEchoFlowConfigDir(options: ResolveOptions = {}): string {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()

  if (platform === 'win32') {
    return namedDefaultRoot(env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'), platform)
  }

  if (platform === 'darwin') {
    return namedDefaultRoot(path.join(homeDir, 'Library', 'Application Support'), platform)
  }

  return path.join(env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share'), PRODUCT_CONFIG_DIR)
}

export type StorageBinding = Readonly<{
  root: string
  internalDir: string
  selection: 'default' | 'explicit'
  /** Launch context for storage maintenance, never a source of business data. */
  location?: { file: string; moveSource?: string }
}>

let boundRoot: StorageBinding | undefined

/** All launch controls must describe the same complete root. */
export function resolveStorageBinding(options: ResolveOptions & { roots?: readonly string[] } = {}): StorageBinding {
  const env = options.env ?? process.env
  const candidates = [env[ECHOFLOW_DATA_ENV], ...(options.roots ?? [])].filter((value): value is string => !!value)
  const normalize = (value: string): string => {
    if (value.includes('\0') || !path.isAbsolute(value)) throw new Error('Storage root must be an absolute directory')
    return path.resolve(value)
  }
  const root = normalize(candidates[0] ?? getDefaultEchoFlowConfigDir(options))
  if (candidates.some(candidate => normalize(candidate) !== root)) throw new Error('Conflicting storage root selections')
  return Object.freeze({ root, internalDir: path.join(root, ECHOFLOW_INTERNAL_DIR), selection: candidates.length ? 'explicit' : 'default' })
}

/** Call only after migration/validation, before importing any business writer. */
export function bindStorageRoot(binding: StorageBinding): void {
  const resolved = resolveStorageBinding({ env: {}, roots: [binding.root] })
  if (resolved.internalDir !== binding.internalDir) throw new Error('Invalid storage binding')
  if (boundRoot && boundRoot.root !== binding.root) throw new Error('Storage root is already bound; restart before changing it')
  const selected = process.env[ECHOFLOW_DATA_ENV]
  if (selected && path.resolve(selected) !== binding.root) throw new Error('Storage binding conflicts with launch environment')
  boundRoot = Object.freeze({ ...binding })
  process.env[ECHOFLOW_DATA_ENV] = binding.root
}

export function getEchoFlowConfigDir(options: ResolveOptions = {}): string {
  if (boundRoot && !options.env && !options.platform && !options.homeDir) {
    if (process.env[ECHOFLOW_DATA_ENV] !== boundRoot.root) throw new Error('Storage root changed after binding')
    return boundRoot.root
  }
  return resolveStorageBinding(options).root
}

export function getEchoFlowInternalDir(configDir = getEchoFlowConfigDir()): string {
  return path.join(configDir, ECHOFLOW_INTERNAL_DIR)
}

export function getEchoFlowMarkerPath(configDir = getEchoFlowConfigDir()): string {
  return path.join(configDir, ECHOFLOW_MARKER_FILE)
}

export function buildEchoFlowOwnershipMarker(): EchoFlowOwnershipMarker {
  return {
    owner: ECHOFLOW_APP_NAME,
    appId: ECHOFLOW_APP_ID,
    schemaVersion: 1,
  }
}

export function upgradeEchoFlowOwnershipMarker(value: unknown, directory: string, selected?: StorageBinding): EchoFlowOwnershipMarker {
  if (!isEchoFlowOwnershipMarker(value, directory, selected)) {
    throw new Error('Storage ownership marker is foreign, invalid, or from a future version')
  }
  return { ...value, ...buildEchoFlowOwnershipMarker() }
}

// Concurrent startup consumers must not both create a marker or replace the
// inode another consumer is validating. A later startup always checks again.
const pendingRootChecks = new Map<string, Promise<void>>()

export async function ensureEchoFlowConfigRoot(configDir = getEchoFlowConfigDir(), selected?: StorageBinding): Promise<void> {
  const active = pendingRootChecks.get(configDir)
  if (active) return active
  const check = ensureOwnershipMarker(configDir, selected).finally(() => pendingRootChecks.delete(configDir))
  pendingRootChecks.set(configDir, check)
  return check
}

async function ensureOwnershipMarker(configDir: string, selected?: StorageBinding): Promise<void> {
  await fs.mkdir(configDir, { recursive: true })
  const markerPath = getEchoFlowMarkerPath(configDir)
  const file = await fs.lstat(markerPath, { bigint: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
  if (!file) {
    await fs.writeFile(markerPath, JSON.stringify(buildEchoFlowOwnershipMarker(), null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    return
  }
  if (!file.isFile() || file.nlink !== 1n) throw new Error('Linked or invalid storage ownership marker')
  const raw = await fs.readFile(markerPath)
  const existing = parseStoredJson(decodeJsonText(raw))
  const next = upgradeEchoFlowOwnershipMarker(existing, configDir, selected)
  if (JSON.stringify(existing) === JSON.stringify(next)) return
  const bytes = Buffer.from(stringifyJsonUpdate(next, raw) + '\n')
  const temporary = `${markerPath}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true })
    // A replacement can contain the same bytes. Only upgrade the observed file.
    const active = await fs.lstat(markerPath, { bigint: true })
    if (!active.isFile() || active.nlink !== 1n) throw new Error('Linked or invalid storage ownership marker')
    const current = await fs.readFile(markerPath)
    if (current.equals(bytes)) return
    if (active.dev !== file.dev || active.ino !== file.ino || !current.equals(raw)) {
      throw new Error('Storage ownership marker changed during upgrade')
    }
    await fs.rename(temporary, markerPath)
  } finally { await fs.rm(temporary, { force: true }) }
}
