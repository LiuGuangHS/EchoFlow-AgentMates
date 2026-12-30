import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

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

export function isEchoFlowOwnershipMarker(value: unknown, directory?: string): value is EchoFlowOwnershipMarker | PreviousMarker {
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
      && realpathSync.native(root) === canonical)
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

const browserDirectories = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Dictionaries',
  'Local Storage', 'Network', 'Partitions', 'Session Storage', 'Shared Dictionary', 'blob_storage',
  'IndexedDB', 'WebStorage', 'ShaderCache', 'GrShaderCache', 'Crashpad',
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

function readWindowsProfileMarker(root: string): unknown {
  const directory = lstatSync(root, { throwIfNoEntry: false })
  if (!directory) return
  if (!directory.isDirectory()) throw new Error('Linked or invalid previous Windows profile')
  const marker = getEchoFlowMarkerPath(root)
  const file = lstatSync(marker, { throwIfNoEntry: false })
  if (!file) return
  if (!file.isFile() || file.nlink !== 1) throw new Error('Linked or invalid previous Windows marker')
  return parseStoredJson(decodeJsonText(readFileSync(marker)))
}

/** v0.7.7 used Local for storage. Its separate Roaming profile is never proof of ownership elsewhere. */
export function retainedWindowsProfile(root: string, options: ResolveOptions = {}): { roaming: string; sharedHost?: string } | undefined {
  if ((options.platform ?? process.platform) !== 'win32') return
  const env = options.env ?? process.env
  const home = options.homeDir ?? os.homedir()
  const local = path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), PRODUCT_IDENTITY.storageName)
  if (root !== local) return
  const roaming = path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), PRODUCT_IDENTITY.legacyDesktopPackageNames[0])
  if (!path.isAbsolute(roaming) || !isPreviousMarker(readWindowsProfileMarker(roaming))) return
  const marker = readWindowsProfileMarker(local)
  if (!isPreviousMarker(marker) && !(isEchoFlowOwnershipMarker(marker, local) && marker.owner === PRODUCT_NAME)) return
  if (realpathSync.native(local) !== local || realpathSync.native(roaming) !== roaming) return
  const shared = path.join(home, '.claude')
  return { roaming, sharedHost: hasOnlyLegacyHostState(shared) ? shared : undefined }
}

/** The old host left window state, diagnostics and disposable indexes in the shared home. */
function hasOnlyLegacyHostState(shared: string): boolean {
  if (!lstatSync(shared, { throwIfNoEntry: false })?.isDirectory() || realpathSync.native(shared) !== shared) return false
  if (lstatSync(getEchoFlowMarkerPath(shared), { throwIfNoEntry: false }) ||
    lstatSync(path.join(shared, PRODUCT_CONFIG_DIR, 'providers.json'), { throwIfNoEntry: false })) return false
  const directory = path.join(shared, LEGACY_INTERNAL_DIRNAMES[0])
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  if (!stat) return true
  if (!stat.isDirectory()) return false
  return readdirSync(directory, { withFileTypes: true }).every(entry =>
    entry.isDirectory() && (entry.name === 'diagnostics' || entry.name === 'db'))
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

export function upgradeEchoFlowOwnershipMarker(value: unknown, directory: string): EchoFlowOwnershipMarker {
  if (!isEchoFlowOwnershipMarker(value, directory)) {
    throw new Error('Storage ownership marker is foreign, invalid, or from a future version')
  }
  return { ...value, ...buildEchoFlowOwnershipMarker() }
}

// Concurrent startup consumers must not both create a marker or replace the
// inode another consumer is validating. A later startup always checks again.
const pendingRootChecks = new Map<string, Promise<void>>()

export async function ensureEchoFlowConfigRoot(configDir = getEchoFlowConfigDir()): Promise<void> {
  const active = pendingRootChecks.get(configDir)
  if (active) return active
  const check = ensureOwnershipMarker(configDir).finally(() => pendingRootChecks.delete(configDir))
  pendingRootChecks.set(configDir, check)
  return check
}

async function ensureOwnershipMarker(configDir: string): Promise<void> {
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
  const next = upgradeEchoFlowOwnershipMarker(existing, configDir)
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
