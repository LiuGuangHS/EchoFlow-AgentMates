import { createHash, randomUUID } from 'node:crypto'

import { homedir, hostname } from 'node:os'

import { DatabaseSync } from 'node:sqlite'

import { LOCAL_INDEX_SCHEMA_VERSION, migrateLocalIndexDatabase } from '../server/services/localIndex/migrations'
import { migratePublicAccessStore } from '../server/publicAccessStore'
import { captureSourceFingerprint, deserializeSourceFingerprint } from '../server/services/localIndex/sourceFingerprint'
import { isScheduledTaskRevision } from '../server/services/scheduledTaskMigrations'
import { migrateMobilePushStore } from '../server/services/mobilePushStore'
import { migrateCollaborationStore } from '../server/services/sessionCollaborationStore'
import { readTarGz } from '../server/services/expertMarket/targz'

import { constants, lstatSync, realpathSync } from 'node:fs'

import { ensureEchoFlowConfigRoot, getDefaultEchoFlowConfigDir, isEchoFlowOwnershipMarker, parseRetainedWindowsState, resolveStorageBinding, upgradeEchoFlowOwnershipMarker, type StorageBinding } from '../utils/echoFlowConfigRoot'
import { decodeJsonText, isRawJsonValue, parseStoredJson, preserveStoredNumber } from '../utils/jsonRead'
import { PRODUCT_IDENTITY } from '../utils/productIdentity.generated'

import { relocateManagedData } from '../utils/storageMigrationMetadata'

import { relocateManagedStoragePath } from '../utils/managedStoragePath'

import { parseStorageRelocations, readStorageRelocations } from '../utils/storageRelocations'

import { resolveWhatsAppAuthPath, validateStoredAdapterConfig } from '../../adapters/common/config'
import { validateStoredSessionMap } from '../../adapters/common/session-store'

import { listLegacyArchiveTranscripts, migrateArchiveState, parseSessionArchiveMarker, readLegacyArchiveTranscript, sessionArchiveMarkerName, sessionArchiveStateName } from '../utils/sessionArchiveData'

import { fileSuffixForOauthConfig } from '../constants/oauth'

import { normalizeTokenFile } from './openaiAuth/tokenFile'
import { parseStoredOAuthTokens } from './oauth/types'
import { normalizeTokenFile as normalizeDeepSeekAccount } from './deepseekAuth/storage'
import { sanitizeTraceFileName, traceFileOwner } from './api/traceFileOwner'

import { createReadStream, createWriteStream } from 'node:fs'

import { Transform } from 'node:stream'

import { pipeline } from 'node:stream/promises'

import fs from 'node:fs/promises'

import path from 'node:path'

import { LEGACY_INTERNAL_DIRNAMES, LEGACY_SESSION_PARTITIONS } from '../shared/brandCompatibility'

export type MigrationFile = {
  relative: string
  source: string
  kind: 'file' | 'directory' | 'link'
  size: number
  mode: number
  mtime: number
  link?: string
  digest?: string
}

const indexes = new Set(['index-v1.sqlite', 'trace-index-v1.sqlite', 'search-index-v1.sqlite', 'scheduled-runs-v1.sqlite'])

export function skipMigrationEntry(relative: string): boolean {
  const normalized = relative.split(path.sep).join('/')
  if (normalized.startsWith(`${LEGACY_INTERNAL_DIR_PREFIX}db/`)) {
    const name = normalized.slice(`${LEGACY_INTERNAL_DIR_PREFIX}db/`.length)
    if (indexes.has(name.replace(/-(wal|shm|journal)$/, ''))) return true
  }
  if (normalized === '.runtime/venv' || normalized.startsWith('.runtime/venv/')) return true
  if (/^\.runtime\/(?:requirements\.sha256|venv-base-interpreter\.txt)$/.test(normalized)) return true
  if (/^\.runtime\/cu-helper\.daemon\..*\.sock(?:\.pid)?$/.test(normalized)) return true
  if (/^sessions\/\d+\.json$/.test(normalized)) return true
  return normalized === '.credentials.json.lock' || normalized === '.config.json.lock' || /^\.claude(?:-.*)?\.json\.lock$/.test(normalized)
}

export function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export async function canonicalPath(input: string): Promise<string> {
  let current = path.resolve(input)
  const missing: string[] = []
  for (;;) {
    try { return path.join(await fs.realpath(current), ...missing) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) throw error
      missing.unshift(path.basename(current))
      current = parent
    }
  }
}

export type MigrationDirectoryIdentity = { canonical: string; dev: string; ino: string }

export async function migrationDirectoryIdentity(directory: string): Promise<MigrationDirectoryIdentity> {
  const canonical = await fs.realpath(directory)
  const stat = await fs.stat(directory, { bigint: true })
  if (!stat.isDirectory()) throw new Error('Migration directory is not a directory')
  return { canonical, dev: String(stat.dev), ino: String(stat.ino) }
}

export async function assertMigrationDirectory(directory: string, expected: MigrationDirectoryIdentity): Promise<void> {
  const actual = await migrationDirectoryIdentity(directory)
  // Some volumes do not expose an inode. Canonical paths still bind the root;
  // compare the volume and inode whenever the filesystem provides them.
  if (path.relative(actual.canonical, expected.canonical) !== '' || actual.dev !== expected.dev || (expected.ino !== '0' && actual.ino !== expected.ino)) {
    throw new Error('Migration directory was replaced; choose the directory again')
  }
}

export async function assertUnlinkedDirectoryPath(directory: string): Promise<void> {
  let current = path.resolve(directory)
  for (;;) {
    const stat = await fs.lstat(current)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Migration directory path contains a link')
    const parent = path.dirname(current)
    if (parent === current) return
    current = parent
  }
}

export async function scanMigrationFiles(sourceDir: string, homeDir?: string, signal?: AbortSignal): Promise<MigrationFile[]> {
  const files: MigrationFile[] = []
  async function visit(source: string, relative: string): Promise<void> {
    signal?.throwIfAborted()
    if (skipMigrationEntry(relative)) return
    const stat = await fs.lstat(source)
    if (stat.isSymbolicLink()) {
      files.push({ relative, source, kind: 'link', size: 0, mode: stat.mode, mtime: stat.mtimeMs, link: await fs.readlink(source) })
    } else if (stat.isDirectory()) {
      files.push({ relative, source, kind: 'directory', size: 0, mode: stat.mode, mtime: stat.mtimeMs })
      for (const name of (await fs.readdir(source)).sort()) await visit(path.join(source, name), path.join(relative, name))
    } else if (stat.isFile()) {
      files.push({ relative, source, kind: 'file', size: stat.size, mode: stat.mode, mtime: stat.mtimeMs })
    } else {
      throw new Error(`Unsupported data entry: ${relative}`)
    }
  }
  for (const name of (await fs.readdir(sourceDir)).sort()) await visit(path.join(sourceDir, name), name)
  if (homeDir && !files.some(file => file.relative === '.config.json')) {
    for (const suffix of ['', '-custom-oauth', '-staging-oauth', '-local-oauth']) {
      signal?.throwIfAborted()
      const name = `.claude${suffix}.json`
      const source = path.join(homeDir, name)
      try {
        const stat = await fs.lstat(source)
        if (!stat.isFile()) throw new Error(`Global configuration is not a regular file: ${name}`)
        if (files.some(file => file.relative === name)) throw new Error(`Global configuration collision: ${name}`)
        files.push({ relative: name, source, kind: 'file', size: stat.size, mode: stat.mode, mtime: stat.mtimeMs })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  return files
}

export async function hashFile(file: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
  return hash.digest('hex')
}

export async function copyMigrationFiles(
  files: MigrationFile[], sourceDir: string, targetDir: string, stagedDir: string,
  signal: AbortSignal, progress: (file: MigrationFile) => void,
  validateDirectories?: () => Promise<void>,
): Promise<void> {
  const sourceReal = await fs.realpath(sourceDir)
  for (const file of files) {
    signal.throwIfAborted()
    await validateDirectories?.()
    const output = path.join(stagedDir, file.relative)
    if (!isWithin(stagedDir, output)) throw new Error('Unsafe migration path')
    if (file.kind === 'directory') {
      // Keep the private copy writable until managed metadata has been updated.
      // Applying a read-only source directory mode here prevents copying its children.
      await fs.mkdir(output, { mode: 0o700 })
    } else if (file.kind === 'link') {
      const original = file.link!
      const resolved = path.resolve(path.dirname(file.source), original)
      const resolvedReal = await canonicalPath(resolved)
      const internalRoot = isWithin(sourceDir, resolved) ? sourceDir : isWithin(sourceReal, resolved) ? sourceReal : undefined
      const internal = internalRoot ? path.relative(internalRoot, resolved)
        : isWithin(sourceReal, resolvedReal) ? path.relative(sourceReal, resolvedReal) : undefined
      let link = path.isAbsolute(original) && internal !== undefined ? path.join(targetDir, internal) : original
      const targetStat = await fs.stat(file.source).catch(() => null)
      if (process.platform === 'win32' && targetStat?.isDirectory()) {
        link = internal !== undefined ? path.join(targetDir, internal) : resolved
      }
      await fs.symlink(link, output, targetStat?.isDirectory() ? 'junction' : 'file')
    } else {
      const hash = createHash('sha256')
      const hashing = new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk) } })
      await pipeline(createReadStream(file.source), hashing, createWriteStream(output, { flags: 'wx', mode: file.mode, flush: true }), { signal })
      await fs.chmod(output, file.mode)
      await fs.utimes(output, new Date(file.mtime), new Date(file.mtime))
      file.digest = hash.digest('hex')
      if (await hashFile(output, signal) !== file.digest) throw new Error(`Copy verification failed: ${file.relative}`)
    }
    progress(file)
  }
}

export async function restoreMigrationPermissions(files: MigrationFile[], stagedDir: string, signal: AbortSignal): Promise<void> {
  for (const file of [...files].reverse()) {
    signal.throwIfAborted()
    if (file.kind !== 'link') await fs.chmod(path.join(stagedDir, file.relative), file.mode)
  }
}

export async function verifyMigrationSource(files: MigrationFile[], current: MigrationFile[], signal: AbortSignal): Promise<void> {
  const shape = (entries: MigrationFile[]) => JSON.stringify(entries.map(({ relative, kind, size, mtime, link }) => ({ relative, kind, size, mtime, link })))
  if (shape(files) !== shape(current)) throw new Error('Source data changed during migration. Close other processes using this directory and retry.')
  for (const file of files) {
    signal.throwIfAborted()
    if (file.kind === 'file' && await hashFile(file.source, signal) !== file.digest) throw new Error(`Source data changed: ${file.relative}`)
  }
}

export type VerifiedMigrationFile = { relative: string; kind: MigrationFile['kind']; digest?: string; link?: string }

export async function migrationManifest(root: string, signal?: AbortSignal): Promise<VerifiedMigrationFile[]> {
  const files = await scanMigrationFiles(root, undefined, signal)
  const manifest: VerifiedMigrationFile[] = []
  for (const file of files) manifest.push({
    relative: file.relative, kind: file.kind,
    ...(file.kind === 'file' ? { digest: await hashFile(file.source, signal) } : {}),
    ...(file.kind === 'link' ? { link: file.link } : {}),
  })
  return manifest
}

export function assertMigrationManifest(manifest: unknown): asserts manifest is VerifiedMigrationFile[] {
  if (!Array.isArray(manifest)) throw new Error('Invalid migration manifest')
  const seen = new Set<string>()
  for (const file of manifest) {
    if (!file || typeof file !== 'object' || typeof file.relative !== 'string' || !file.relative || file.relative.includes('\0') ||
      path.isAbsolute(file.relative) || path.win32.isAbsolute(file.relative) || file.relative.split(/[\\/]/).some((part: string) => !part || part === '.' || part === '..') ||
      !['file', 'directory', 'link'].includes(file.kind) ||
      (file.kind === 'file' && (typeof file.digest !== 'string' || !/^[a-f0-9]{64}$/.test(file.digest))) ||
      (file.kind === 'link' && typeof file.link !== 'string')) throw new Error('Invalid migration manifest entry')
    const key = process.platform === 'win32' ? file.relative.toLowerCase() : file.relative
    if (seen.has(key)) throw new Error('Duplicate migration manifest entry')
    seen.add(key)
  }
}

export async function validateMigrationManifest(root: string, manifest: VerifiedMigrationFile[]): Promise<void> {
  assertMigrationManifest(manifest)
  // Validate each ancestor before reading a file: lstat(file) alone follows a
  // replaced parent junction and can hash data outside the copied tree.
  const checked = new Set<string>()
  for (const file of manifest) {
    const target = path.join(root, file.relative)
    if (!isWithin(root, target)) throw new Error('Invalid migration manifest path')
    let parent = path.dirname(target)
    while (isWithin(root, parent) && !checked.has(parent)) {
      const stat = await fs.lstat(parent)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Migration manifest parent was replaced')
      checked.add(parent)
      if (parent === root) break
      parent = path.dirname(parent)
    }
    const stat = await fs.lstat(target)
    if (file.kind === 'directory' && !stat.isDirectory()) throw new Error(`Migration directory missing: ${file.relative}`)
    if (file.kind === 'link' && (!stat.isSymbolicLink() || await fs.readlink(target) !== file.link)) throw new Error(`Migration link changed: ${file.relative}`)
    if (file.kind === 'file' && (!stat.isFile() || await hashFile(target) !== file.digest)) throw new Error(`Migration file changed: ${file.relative}`)
  }
}

export type StorageMigrationSource = {
  directory: string
  /** Existing, validated product marker, not a declaration of ownership. */
  markerRoot: string
  /** Legacy subtree proven by providers, a provider-owned sibling and index, or the exact 0.7.7 layout. */
  ownership?: 'legacy-internal'
  /** For an internal-only source, e.g. R/AgentMates -> R/echoflow-code. */
  destination?: string
  /** Fixed projections never claim or retire their parent directory. */
  layout?: 'flat-indexes' | 'root-config' | 'desktop-state' | 'legacy-controls' | 'approved-external' | 'indexed-sessions'
  /** Durable approval receipt id under I/storage-approvals. */
  approval?: string
  /** Exact files selected by that approval. */
  approvedFiles?: readonly string[]
  approvalCategory?: 'im-adapters' | 'whatsapp-auth'
  /** Inspector-validated control bytes; never installed as active launch controls. */
  controls?: Partial<Record<'data-migration-v1.json' | 'app-mode.json', { digest: string; dev: string; ino: string }>>
  /** Obsolete, independently owned v1 data is history, not an active merge input. */
  archive?: true
}

type WindowsSnapshotLock = {
  /** Additional destinations must remain read-locked with the sources until release. */
  check(additional?: readonly string[]): Promise<void>
  assertHeld?(): void
  release(): Promise<void>
}

export type StorageMigrationHooks = {
  /** Must drain/stop ALL known writers, including processes not using leases.
   * Throw if an external writer cannot be ruled out. Rechecked at boundaries. */
  assertQuiescent(roots: readonly string[]): Promise<void>
  lockWindowsSnapshot?(files: readonly string[], signal: AbortSignal): Promise<WindowsSnapshotLock>
  recoverProviderSettings?(root: string): Promise<void>
  /** Positive NSIS evidence applies only when selecting new startup sources. */
  hasIndependentWindowsInstall?(): Promise<boolean>
  /** Must validate a stopped SQLite snapshot including its WAL, without mutating it. */
  validateSQLite?(database: string, consume?: (copy: string) => void): Promise<void>
  /** Platform resources keep their receipts under transactionDir, never in old roots. */
  prepareResources?(transactionDir: string, sources: readonly StorageMigrationSource[]): Promise<void>
  validateResources?(transactionDir: string): Promise<void>
  cleanupResources?(transactionDir: string): Promise<void>
  signal?: AbortSignal
  /** Schema owner upgrades only known managed JSON; throws on future schemas. */
  upgradeJson?(relative: string, value: unknown): unknown
  /** Required on Windows; inherited ACLs are not a substitute for verification. */
  permissions?: {
    restrictStaging(directory: string, signal: AbortSignal): Promise<void>
    preflight(sources: string[], stagingDir: string, signal: AbortSignal): Promise<void>
    preserve(entries: { source: string; target: string }[], signal: AbortSignal): Promise<void>
  }
  platform?: NodeJS.Platform
}

export type StorageMigrationResult = {
  state: 'ready' | 'blocked' | 'validation-required' | 'cleanup-pending'
  id?: string
  issues: string[]
}

export type FileIdentity = { dev: string; ino: string; size: number; digest: string; mode: number }

type FilePublication = {
  destination: string
  baseline: FileIdentity | null
  published?: FileIdentity
  publicationIntent?: FileIdentity
  stagedDigest?: string
}

type ImportEntry = FilePublication & {
  source: number
  relative: string
  original: FileIdentity
  cleaned?: boolean
}

type SourceDirectory = { relative: string; identity: MigrationDirectoryIdentity; mode: number }

type SourceSnapshot = StorageMigrationSource & { identity: MigrationDirectoryIdentity; directories: SourceDirectory[]; handoff?: { relative: string; identity: FileIdentity; import?: true } }

type PublishedDirectory = { relative: string; identity: MigrationDirectoryIdentity; mode: number; source: string; created: boolean }

type LegacySelection = { directory: string; name: typeof legacyControlNames[number] }

type StorageJournal = {
  version: 2
  id: string
  root: string
  rootIdentity: MigrationDirectoryIdentity
  transactionIdentity: MigrationDirectoryIdentity
  /** Freeze the OAuth filename at planning time, including recovery under another environment. */
  globalConfigDestination?: string
  /** Digest of the completed, immutable v0.8.0 journal supplying this session-only import. */
  sessionIndexFrom?: string
  /** An empty selection is final too, even if a shared file appears later. */
  sessionIndexChecked?: true
  legacySelection?: LegacySelection
  attempt?: string
  directories: PublishedDirectory[]
  relocation?: { baseline: FileIdentity | null; intent: FileIdentity; published?: FileIdentity }
  /** Derived archive files with no corresponding source file to retire. */
  archiveFiles?: FilePublication[]
  state: StorageMigrationResult['state']
  phase: 'copying' | 'publishing' | 'validating' | 'accepted' | 'completed'
  sources: SourceSnapshot[]
  entries: ImportEntry[]
  issues: string[]
}

export type StorageMigrationInput = {
  binding: StorageBinding
  sources: readonly StorageMigrationSource[]
  hooks: StorageMigrationHooks
  /** A cold-inspected control that selected this root independently of launch overrides. */
  legacySelection?: LegacySelection
}

const journalName = 'journal.json'

export const legacyDesktopStateNames = ['window-state.json', 'terminal-config.json', 'appearance-state.json'] as const

export const legacyControlNames = ['data-migration-v1.json', 'app-mode.json'] as const

export const legacyStorageArchive = (directory: string): string => path.join('echoflow-code', 'migration-history', createHash('sha256').update(directory).digest('hex'))

function validControls(value: StorageMigrationSource['controls']): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0 &&
    Object.entries(value).every(([name, receipt]) => legacyControlNames.includes(name as typeof legacyControlNames[number]) && !!receipt &&
      typeof receipt.digest === 'string' && /^[a-f0-9]{64}$/.test(receipt.digest) && typeof receipt.dev === 'string' && /^\d+$/.test(receipt.dev) && typeof receipt.ino === 'string' && /^\d+$/.test(receipt.ino))
}

function selectedLegacyFile(source: StorageMigrationSource, name: string): boolean {
  return source.layout === 'legacy-controls' ? !!source.controls?.[name as typeof legacyControlNames[number]] :
    source.layout === 'desktop-state' && legacyDesktopStateNames.includes(name as typeof legacyDesktopStateNames[number])
}

async function selectedLegacyFiles(source: StorageMigrationSource) {
  const files: { relative: string; identity: FileIdentity }[] = []
  for (const relative of (await fs.readdir(source.directory)).sort()) {
    if (selectedLegacyFile(source, relative)) files.push({ relative, identity: await regularIdentity(path.join(source.directory, relative)) })
  }
  return files
}

async function assertLegacyDesktopState(file: string, digest: string, shared: boolean): Promise<void> {
  // Preferences are copied byte-for-byte. Validate their ordinary numeric values.
  const state = parseStoredJson(await readVerifiedJsonText(file, digest))
  assertDesktopStateFormat(path.basename(file), state, shared)
}

function assertDesktopStateFormat(name: string, state: unknown, shared: boolean) {
  if (!storedObject(state) || 'version' in state || 'schemaVersion' in state) {
    throw new Error(`Unproven legacy desktop state: ${name}`)
  }
  // A shared directory needs positive evidence of ownership. The desktop
  // also accepts an absent bash_path inside an already owned profile.
  const validTerminal = Object.hasOwn(state, 'bash_path')
    ? state.bash_path === null || typeof state.bash_path === 'string'
    : !shared
  const valid = name === 'window-state.json'
    ? ['x', 'y', 'width', 'height'].every(key => typeof state[key] === 'number' && Number.isFinite(state[key])) && Number(state.width) > 0 && Number(state.height) > 0 && typeof state.maximized === 'boolean'
    : name === 'appearance-state.json'
      ? typeof state.isDark === 'boolean' && typeof state.followSystem === 'boolean' && [state.background, state.lightBackground].every(color => typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color))
      : name === 'terminal-config.json' && validTerminal
  if (!valid) throw new Error(`Unproven legacy desktop state: ${name}`)
}

const isGlobalConfigName = (name: unknown): name is string => typeof name === 'string' && /^\.claude(?:-(?:custom|staging|local)-oauth)?\.json$/.test(name)

const safeRelative = (value: unknown): value is string => typeof value === 'string' && !!value && !value.includes('\0') &&
  !path.isAbsolute(value) && !path.win32.isAbsolute(value) && value.split(/[\\/]/).every(part => !!part && part !== '.' && part !== '..')

const INTERNAL_DIR = 'echoflow-code'

const archiveStateDestination = path.join(INTERNAL_DIR, sessionArchiveStateName)

const archiveMarkerDestination = path.join(INTERNAL_DIR, sessionArchiveMarkerName)

const archiveDestinations = [archiveStateDestination, archiveMarkerDestination]

const relocationDestination = path.join(INTERNAL_DIR, 'storage-relocations.json')
const deviceStoreDestination = path.join(INTERNAL_DIR, 'public-access-devices.json')
const mergedDestinations = new Set([relocationDestination, ...archiveDestinations])

const transactionHome = (binding: StorageBinding): string => path.join(binding.internalDir, 'migrations')

const issue = (error: unknown): string => error instanceof Error ? error.message : String(error)

const sqliteSuffixes = ['', '-wal', '-shm', '-journal'] as const

const sqliteSidecarBase = (relative: string): string => relative.replace(/-(wal|shm|journal)$/, '')

async function readFileHeader(file: string, length: number): Promise<Buffer> {
  const handle = await fs.open(file, 'r')
  try {
    const header = Buffer.alloc(length)
    const { bytesRead } = await handle.read(header, 0, length, 0)
    return header.subarray(0, bytesRead)
  } finally { await handle.close() }
}

async function isSQLiteFile(file: string): Promise<boolean> {
  return (await readFileHeader(file, 16)).equals(Buffer.from('SQLite format 3\0'))
}

async function present(file: string): Promise<boolean> {
  try { await fs.lstat(file); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await fs.open(directory, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

async function durableJson(file: string, value: unknown, beforeRename?: (temporary: string) => Promise<void>): Promise<void> {
  await assertUnlinkedDirectoryPath(path.dirname(file))
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    const handle = await fs.open(temporary, 'wx', 0o600)
    try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync() } finally { await handle.close() }
    await beforeRename?.(temporary)
    await fs.rename(temporary, file)
    await syncDirectory(path.dirname(file))
  } finally { await fs.rm(temporary, { force: true }) }
}

export async function regularIdentity(file: string): Promise<FileIdentity> {
  await assertUnlinkedDirectoryPath(path.dirname(file))
  const stat = await fs.lstat(file, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error(`Migration requires an independent regular file: ${file}`)
  const digest = await hashFile(file)
  const after = await fs.lstat(file, { bigint: true })
  if (stat.dev !== after.dev || stat.ino !== after.ino || stat.size !== after.size || stat.mtimeNs !== after.mtimeNs || stat.ctimeNs !== after.ctimeNs) throw new Error(`File changed while hashing: ${file}`)
  return { dev: String(stat.dev), ino: String(stat.ino), size: Number(stat.size), digest, mode: Number(stat.mode) }
}

export async function inspectOpenAiOauthFile(file: string): Promise<FileIdentity> {
  const identity = await regularIdentity(file)
  const invalid = () => new Error('Invalid OpenAI sign-in file')
  if (identity.size > 1024 * 1024) throw invalid()

  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const handle = await fs.open(file, flags)
  try {
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || String(stat.dev) !== identity.dev || String(stat.ino) !== identity.ino) {
      throw new Error('OpenAI sign-in file changed; choose it again')
    }
    const chunks: Buffer[] = []
    for await (const chunk of handle.createReadStream({ end: identity.size, autoClose: false })) chunks.push(chunk)
    const bytes = Buffer.concat(chunks)
    if (createHash('sha256').update(bytes).digest('hex') !== identity.digest) {
      throw new Error('OpenAI sign-in file changed; choose it again')
    }
    let value: unknown
    try { value = JSON.parse(bytes.toString('utf8')) } catch { throw invalid() }
    const tokens = normalizeTokenFile(value)
    if (!tokens?.accessToken.trim() || !tokens.refreshToken.trim()) throw invalid()
    return identity
  } finally { await handle.close() }
}

const imFileNames = ['adapters.json', 'adapter-sessions.json']

const maxImFileBytes = 16 * 1024 * 1024

export function assertImFileSelection(files: readonly string[]): void {
  if (!files.length || files.length > imFileNames.length || new Set(files).size !== files.length ||
    files.some(file => file.includes('\0') || !path.isAbsolute(file) || path.resolve(file) !== file ||
      path.dirname(file) !== path.dirname(files[0]!) || !imFileNames.includes(path.basename(file)))) {
    throw new Error('Choose adapters.json and/or adapter-sessions.json from one directory using absolute paths')
  }
}

async function inspectImFile(binding: StorageBinding, file: string, name: string, sourceDirectory: string): Promise<FileIdentity> {
  await assertUnlinkedDirectoryPath(path.dirname(file))
  const before = await fs.lstat(file, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || before.size > maxImFileBytes) throw new Error(`IM migration requires a regular file of at most 16 MiB: ${name}`)
  const handle = await fs.open(file, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK))
  const unchanged = (stat: typeof before) => stat.isFile() && stat.nlink === 1n && stat.dev === before.dev && stat.ino === before.ino &&
    stat.size === before.size && stat.mode === before.mode && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs
  let bytes: Buffer
  try {
    if (!unchanged(await handle.stat({ bigint: true }))) throw new Error(`IM storage file changed: ${name}`)
    bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error(`IM storage file changed: ${name}`)
      offset += bytesRead
    }
    if (!unchanged(await fs.lstat(file, { bigint: true }))) throw new Error(`IM storage file changed: ${name}`)
  } finally { await handle.close() }
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)) } catch { throw new Error(`Invalid IM JSON: ${name}`) }
  if (name === 'adapters.json') {
    const config = validateStoredAdapterConfig(value)
    await assertImAuthDependency(binding, sourceDirectory, config)
  } else {
    validateStoredSessionMap(value)
  }
  return { dev: String(before.dev), ino: String(before.ino), size: bytes.length, mode: Number(before.mode), digest: createHash('sha256').update(bytes).digest('hex') }
}

async function assertImAuthDependency(
  binding: StorageBinding, source: string, config: ReturnType<typeof validateStoredAdapterConfig>,
): Promise<void> {
  const managedDefault = resolveWhatsAppAuthPath('', binding.root)
  const legacyDefault = resolveWhatsAppAuthPath('', source)
  const unavailable = () => new Error('IM config depends on WhatsApp sign-in data that has not been verified in the selected directory; migrate the complete account first')
  const verify = async (configured: string, accountJid: string | undefined) => {
    const configuredPath = resolveWhatsAppAuthPath(configured, binding.root)
    const origin = !configured.trim() && await present(legacyDefault) ? legacyDefault : configuredPath
    const candidate = relocateManagedStoragePath(origin, 'WhatsApp sign-in directory', binding.root)
    if (!isWithin(binding.root, candidate) || candidate === binding.root) throw unavailable()
    if (!configured.trim() && candidate !== configuredPath) throw unavailable()
    const unboundDefault = origin === managedDefault && candidate === managedDefault && !accountJid
    if (unboundDefault && !await present(candidate)) {
      let ancestor = path.dirname(candidate)
      while (!await present(ancestor)) ancestor = path.dirname(ancestor)
      await assertUnlinkedDirectoryPath(ancestor)
      return
    }
    await assertUnlinkedDirectoryPath(candidate)
    const names = await fs.readdir(candidate)
    if (unboundDefault && names.length === 0) return
    if (!names.includes('creds.json')) throw unavailable()
    if (candidate !== origin) {
      const previous = (await readJournals(binding)).find(journal => journal.phase === 'completed' && journal.sources.some(item => !item.layout && !item.archive && isWithin(item.directory, origin)) &&
        names.every(name => journal.entries.some(entry => path.join(binding.root, entry.destination) === path.join(candidate, name) &&
          path.join(journal.sources[entry.source]!.directory, entry.relative) === path.join(origin, name) && entry.published && entry.cleaned)))
      if (!previous || !names.some(name => /^(session|pre-key|app-state-sync-key|sender-key)-.+\.json$/.test(name))) throw unavailable()
    }
    for (const name of names) {
      const stat = await fs.lstat(path.join(candidate, name))
      if (!stat.isFile() || stat.nlink !== 1) throw unavailable()
    }
  }
  try {
    const savedPath = config.whatsappAuthDir || ''
    const activePath = process.env.WHATSAPP_AUTH_DIR || savedPath
    const activeAccount = process.env.WHATSAPP_ACCOUNT_JID || config.whatsappAccountJid
    await verify(savedPath, config.whatsappAccountJid)
    if (activePath !== savedPath || activeAccount !== config.whatsappAccountJid) await verify(activePath, activeAccount)
  } catch { throw unavailable() }
}

type WhatsAppApproval = {
  directory: string
  identity: MigrationDirectoryIdentity
  destination: string
  config: string
  configIdentity: FileIdentity
}

type ApprovedStorageFile = { source: string; relative: string; identity: FileIdentity }

export class WhatsAppAdoptionConfigRequiredError extends Error {
  constructor() { super('Choose the saved adapters.json that binds this WhatsApp account') }
}

async function readWhatsAppAdoptionConfig(file: string, expected?: FileIdentity, allowSelection = false) {
  await assertUnlinkedDirectoryPath(path.dirname(file))
  const stat = await fs.lstat(file)
  if (!stat.isFile() || stat.size > maxImFileBytes) throw new Error('Invalid WhatsApp adapter configuration file')
  const identity = await regularIdentity(file)
  if (expected && !sameFile(expected, identity)) throw new Error('WhatsApp adapter configuration changed')
  const bytes = await fs.readFile(file)
  if (createHash('sha256').update(bytes).digest('hex') !== identity.digest) throw new Error('WhatsApp adapter configuration changed')
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { throw new Error('Invalid WhatsApp adapter configuration file') }
  const config = validateStoredAdapterConfig(value)
  if (!config.whatsappAccountJid?.trim()) {
    if (allowSelection) throw new WhatsAppAdoptionConfigRequiredError()
    throw new Error('No saved WhatsApp account binding; originals retained')
  }
  return { config, identity, jid: config.whatsappAccountJid }
}

function checkWhatsAppAdoptionConfig(binding: StorageBinding, account: WhatsAppApproval, config: Awaited<ReturnType<typeof readWhatsAppAdoptionConfig>>, published = false) {
  const savedPath = config.config.whatsappAuthDir || ''
  const selected = resolveWhatsAppAuthPath(savedPath, published ? binding.root : path.dirname(account.config))
  const override = process.env.WHATSAPP_AUTH_DIR
  const expected = published ? path.join(binding.root, account.destination) : account.directory
  const resolve = (candidate: string) => published ? relocateManagedStoragePath(candidate, 'WhatsApp sign-in directory', binding.root) : candidate
  if (resolve(selected) !== expected ||
    (override && resolve(resolveWhatsAppAuthPath(override, binding.root)) !== expected) ||
    (process.env.WHATSAPP_ACCOUNT_JID && process.env.WHATSAPP_ACCOUNT_JID !== config.jid)) {
    throw new Error('WhatsApp sign-in directory does not match the saved and effective account binding; originals retained')
  }
}

async function assertWhatsAppTarget(target: string, files: readonly ApprovedStorageFile[]): Promise<void> {
  if (!await present(target)) return
  await assertUnlinkedDirectoryPath(target)
  const names = new Set(await fs.readdir(target))
  if (names.size === 0) return
  if (names.size !== files.length || files.some(file => !names.has(file.relative)) ||
    !(await Promise.all(files.map(async file => (await regularIdentity(path.join(target, file.relative))).digest === file.identity.digest))).every(Boolean)) {
    throw new Error('Conflicting WhatsApp sign-in directories; originals retained')
  }
}

export async function previewWhatsAppAdoption(binding: StorageBinding, directory: string, sourceConfig?: string) {
  if (!path.isAbsolute(directory) || directory.includes('\0') || path.resolve(directory) !== directory ||
    isWithin(directory, binding.root) || isWithin(binding.root, directory)) throw new Error('Choose an absolute legacy WhatsApp directory outside the selected root')
  const config = sourceConfig ?? path.join(binding.root, 'adapters.json')
  if (path.basename(config) !== 'adapters.json' || !path.isAbsolute(config) || path.resolve(config) !== config || config.includes('\0') ||
    (sourceConfig && (isWithin(path.dirname(config), binding.root) || isWithin(binding.root, path.dirname(config)) || isWithin(directory, config)))) {
    throw new Error('Choose the original adapters.json outside the account and selected root')
  }
  await assertUnlinkedDirectoryPath(directory)
  const { isWhatsAppAuthFile } = await import('../../adapters/whatsapp/storageAdoption.js')
  if (!sourceConfig && !await present(config)) throw new WhatsAppAdoptionConfigRequiredError()
  const requested = await readWhatsAppAdoptionConfig(config, undefined, !sourceConfig)
  if (!sourceConfig && resolveWhatsAppAuthPath(requested.config.whatsappAuthDir || '', path.dirname(config)) !== directory) {
    throw new WhatsAppAdoptionConfigRequiredError()
  }
  const account: WhatsAppApproval = {
    directory, identity: await migrationDirectoryIdentity(directory), config, configIdentity: requested.identity,
    destination: whatsAppDestination(directory, Boolean(requested.config.whatsappAuthDir)),
  }
  checkWhatsAppAdoptionConfig(binding, account, requested)
  const names = (await fs.readdir(directory)).sort()
  if (!names.includes('creds.json') || names.some(name => !isWhatsAppAuthFile(name))) throw new Error('Incomplete or unrecognized WhatsApp sign-in directory; originals retained')
  const files: ApprovedStorageFile[] = []
  for (const relative of names) {
    const source = path.join(directory, relative)
    const stat = await fs.lstat(source)
    if (!stat.isFile() || stat.size > maxImFileBytes) throw new Error('Invalid WhatsApp sign-in file; originals retained')
    files.push({ source, relative, identity: await regularIdentity(source) })
  }
  await assertWhatsAppTarget(path.join(binding.root, account.destination), files)
  const activeConfig = path.join(binding.root, 'adapters.json')
  if (sourceConfig) {
    if (await present(activeConfig) && (await regularIdentity(activeConfig)).digest !== account.configIdentity.digest) {
      throw new Error('Conflicting IM adapter configuration; originals retained')
    }
    files.push({ source: config, relative: 'adapters.json', identity: account.configIdentity })
  }
  return { account, files }
}

export async function previewImAdoption(binding: StorageBinding, files: readonly string[]) {
  assertImFileSelection(files)
  const directory = path.dirname(files[0]!)
  if (isWithin(directory, binding.root) || isWithin(binding.root, directory)) throw new Error('Choose IM files in a separate source directory')
  let ancestor = binding.root
  while (!await present(ancestor)) ancestor = path.dirname(ancestor)
  await assertUnlinkedDirectoryPath(ancestor)
  return await Promise.all(files.map(async file => {
    const name = path.basename(file)
    const identity = await inspectImFile(binding, file, name, directory)
    const target = path.join(binding.root, name)
    if (await present(target) && (await regularIdentity(target)).digest !== identity.digest) throw new Error(`Conflicting IM storage file (originals retained): ${name}`)
    return { file, target, identity }
  }))
}

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.digest === b.digest && a.mode === b.mode
}

async function checkFile(file: string, expected: FileIdentity): Promise<void> {
  if (!sameFile(await regularIdentity(file), expected)) throw new Error(`Migration file identity or bytes changed: ${file}`)
}

/** Returns true only for a selected 0.7.7 root outside the historical defaults. */
async function ownership(markerRoot: string, selected?: StorageBinding): Promise<boolean> {
  await assertUnlinkedDirectoryPath(markerRoot)
  const file = path.join(markerRoot, 'app.json')
  let value: unknown
  try {
    const identity = await regularIdentity(file)
    value = await readManagedJson(file, identity.digest)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`Unproven or future storage ownership: ${markerRoot}`)
    throw error
  }
  if (isEchoFlowOwnershipMarker(value, markerRoot)) return false
  if (!selected || !isEchoFlowOwnershipMarker(value, markerRoot, selected)) {
    throw new Error(`Unproven or future storage ownership: ${markerRoot}`)
  }
  return true
}

// Linux 0.7.7 left Chromium in XDG_CONFIG_HOME even with an explicit data
// directory. Require the old desktop evidence and all three product partitions.
async function verifyImportOwner(directory: string, target: StorageBinding) {
  const profile = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), PRODUCT_IDENTITY.storageName)
  if (process.platform !== 'linux' || directory !== profile || await present(path.join(directory, 'app.json'))) {
    return ownership(directory)
  }
  const previousCustom = await ownership(target.root, target)
  if (!previousCustom && target.root !== getDefaultEchoFlowConfigDir()) return ownership(directory)
  const browser = LEGACY_SESSION_PARTITIONS.workspaceBrowser.replace(/^persist:/, '')
  for (const partition of [browser, 'echoflow-site-login', 'echoflow-dedicated-login']) {
    const location = path.join(directory, 'Partitions', partition)
    if (!await present(location)) throw new Error(`Unproven Linux profile ownership: ${directory}`)
    await assertUnlinkedDirectoryPath(location)
  }
}

const handoffDirectory = path.join('echoflow-code', 'storage-handoffs')

const handoffName = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.json$/

export type StorageHandoffLaunch = { source: string; id: string; proof: string }

export type StorageHandoffRequest = { version: 1; id: string; source: string; target: string; sourceIdentity: MigrationDirectoryIdentity; targetIdentity: MigrationDirectoryIdentity; state: 'pending' | 'cancelled'; desktop?: true; import?: true; [key: string]: unknown }

type SourceHandoff = { relative: string; identity: FileIdentity; target: MigrationDirectoryIdentity; desktop?: true; import?: true }

const handoffProof = (identity: FileIdentity): string => `${identity.digest}:${identity.dev}:${identity.ino}`

function parseStorageHandoff(bytes: string, name: string): StorageHandoffRequest {
  const request = JSON.parse(bytes) as StorageHandoffRequest
  if (!request || !handoffName.test(name) || name !== `${request.id}.json` || request.version !== 1 ||
    !validDirectoryIdentity(request.sourceIdentity) || !validDirectoryIdentity(request.targetIdentity) ||
    request.source !== request.sourceIdentity.canonical || request.target !== request.targetIdentity.canonical ||
    path.resolve(request.source) !== request.source || path.resolve(request.target) !== request.target ||
    isWithin(request.source, request.target) || isWithin(request.target, request.source) || !['pending', 'cancelled'].includes(request.state) ||
    (request.import !== undefined && (request.import !== true || request.desktop !== undefined))) throw new Error('Invalid storage handoff request')
  return request
}

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

const approvalDirectory = 'storage-approvals'

const approvalHome = (binding: StorageBinding): string => path.join(binding.internalDir, approvalDirectory)

type StorageApprovalReceipt = {
  version: 1
  id: string
  root: string
  destination?: string
  approvalCategory?: 'im-adapters' | 'whatsapp-auth'
  rootIdentity?: MigrationDirectoryIdentity
  state: 'pending' | 'cancelled'
  cohort?: string
  files: ApprovedStorageFile[]
  whatsapp?: WhatsAppApproval
  [key: string]: unknown
}

function whatsappApprovalSources(binding: StorageBinding, receipt: StorageApprovalReceipt): StorageMigrationSource[] {
  const account = receipt.whatsapp!
  const paths = receipt.files.map(file => file.source)
  const hasConfig = account.config !== path.join(binding.root, 'adapters.json')
  const create = (directory: string, approvedFiles: string[], destination?: string): StorageMigrationSource => ({
    directory, markerRoot: directory, layout: 'approved-external', approval: receipt.id, approvalCategory: 'whatsapp-auth', approvedFiles, destination,
  })
  return [create(account.directory, paths.filter(file => file !== account.config), account.destination),
    ...(hasConfig ? [create(path.dirname(account.config), [account.config])] : [])]
}

function whatsAppDestination(directory: string, custom: boolean): string {
  return path.join('whatsapp-auth', custom ? createHash('sha256').update(directory).digest('hex') : 'default')
}

function validWhatsAppDestination(directory: string, destination: string): boolean {
  return destination === whatsAppDestination(directory, false) || destination === whatsAppDestination(directory, true)
}

function parseStorageApproval(value: unknown, binding: StorageBinding, id: string): StorageApprovalReceipt {
  const receipt = value as StorageApprovalReceipt
  if (!receipt || receipt.version !== 1 || receipt.id !== id || !uuidPattern.test(id) ||
    receipt.root !== binding.root || !['pending', 'cancelled'].includes(receipt.state) ||
    (receipt.approvalCategory === 'im-adapters' || receipt.approvalCategory === 'whatsapp-auth'
      ? receipt.destination !== undefined || !validDirectoryIdentity(receipt.rootIdentity) || receipt.rootIdentity.canonical !== binding.root
      : receipt.approvalCategory !== undefined || !safeRelative(receipt.destination)) ||
    (receipt.cohort !== undefined && (typeof receipt.cohort !== 'string' || !receipt.cohort)) ||
    !Array.isArray(receipt.files) || !receipt.files.length ||
    !receipt.files.every(file => file && typeof file.source === 'string' && path.isAbsolute(file.source) && path.resolve(file.source) === file.source &&
      safeRelative(file.relative) && validIdentity(file.identity) && path.join(path.dirname(file.source), file.relative) === file.source)) throw new Error('Invalid storage approval receipt')
  if (new Set(receipt.files.map(file => file.source)).size !== receipt.files.length) throw new Error('Duplicate storage approval file')
  if (receipt.approvalCategory === 'whatsapp-auth') {
    const account = receipt.whatsapp
    if (!account || typeof account.directory !== 'string' || !validDirectoryIdentity(account.identity) ||
      account.identity.canonical !== account.directory || !validWhatsAppDestination(account.directory, account.destination) ||
      typeof account.config !== 'string' || path.basename(account.config) !== 'adapters.json' ||
      !path.isAbsolute(account.config) || path.resolve(account.config) !== account.config || !validIdentity(account.configIdentity) ||
      !receipt.files.some(file => file.source === path.join(account.directory, 'creds.json')) ||
      receipt.files.some(file => file.source !== account.config && path.dirname(file.source) !== account.directory)) {
      throw new Error('Invalid WhatsApp storage approval')
    }
    const storedConfig = receipt.files.find(file => file.source === account.config)
    if (account.config === path.join(binding.root, 'adapters.json') ? storedConfig : !storedConfig || !sameFile(storedConfig.identity, account.configIdentity)) {
      throw new Error('Invalid WhatsApp configuration approval')
    }
    for (const source of whatsappApprovalSources(binding, receipt)) assertSourceScope(source, binding)
  } else if (new Set(receipt.files.map(file => path.dirname(file.source))).size !== 1) {
    throw new Error('Approved files must share one directory')
  }
  return receipt
}

async function readApproval(binding: StorageBinding, id: string): Promise<StorageApprovalReceipt> {
  if (!uuidPattern.test(id)) throw new Error('Invalid storage approval id')
  const file = path.join(approvalHome(binding), `${id}.json`)
  await assertUnlinkedDirectoryPath(approvalHome(binding))
  const identity = await regularIdentity(file)
  const receipt = parseStorageApproval(JSON.parse(await fs.readFile(file, 'utf8')), binding, id)
  await checkFile(file, identity)
  if (receipt.approvalCategory) await assertMigrationDirectory(binding.root, receipt.rootIdentity!)
  return receipt
}

async function approvalForSource(binding: StorageBinding, source: StorageMigrationSource): Promise<StorageApprovalReceipt> {
  const receipt = await readApproval(binding, source.approval!)
  if (source.approvalCategory === 'whatsapp-auth' && receipt.approvalCategory === 'whatsapp-auth') {
    const match = whatsappApprovalSources(binding, receipt).find(item => item.directory === source.directory && item.destination === source.destination)
    if (!match || receipt.state !== 'pending' || JSON.stringify(match.approvedFiles) !== JSON.stringify(source.approvedFiles)) {
      throw new Error('WhatsApp storage source does not match its approval')
    }
    return { ...receipt, files: receipt.files.filter(file => match.approvedFiles!.includes(file.source)) }
  }
  if (receipt.state !== 'pending' || receipt.destination !== source.destination || receipt.approvalCategory !== source.approvalCategory ||
    receipt.files.length !== source.approvedFiles!.length ||
    receipt.files.some((file, index) => file.source !== source.approvedFiles![index])) throw new Error('Approved storage source is not pending or does not match its approval')
  return receipt
}

type ApprovedFileSelection = { files: readonly string[]; cohort?: string; expected?: readonly FileIdentity[] } & (
  { destination: string; approvalCategory?: undefined } | { approvalCategory: 'im-adapters'; destination?: undefined }
)

async function recordApprovedFileSource(binding: StorageBinding, id: string, options: ApprovedFileSelection): Promise<StorageMigrationSource> {
  if (!uuidPattern.test(id)) throw new Error('Invalid storage approval id')
  if (!options.files.length || (options.cohort !== undefined && (!options.cohort || typeof options.cohort !== 'string'))) throw new Error('Invalid approved storage source')
  const files = options.files.map(file => {
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file) throw new Error('Invalid approved storage file')
    return file
  })
  if (new Set(files).size !== files.length) throw new Error('Duplicate storage approval file')
  if (new Set(files.map(file => path.dirname(file))).size !== 1) throw new Error('Approved files must share one directory')
  const directory = path.dirname(files[0]!)
  if (isWithin(directory, binding.root)) throw new Error('The approved source cannot contain the selected root')
  const source: StorageMigrationSource = { directory, markerRoot: directory, layout: 'approved-external', approval: id, approvedFiles: files, destination: options.destination, approvalCategory: options.approvalCategory }
  assertSourceScope(source, binding)
  const receipts: ApprovedStorageFile[] = []
  for (const [index, file] of files.entries()) {
    const identity = options.approvalCategory === 'im-adapters'
      ? await inspectImFile(binding, file, path.basename(file), directory)
      : await regularIdentity(file)
    const expected = options.expected?.[index]
    if (options.expected && (!expected || !sameFile(identity, expected))) throw new Error('Approved storage file changed; choose it again')
    receipts.push({ source: file, relative: path.relative(directory, file), identity })
  }
  if (await present(path.join(approvalHome(binding), `${id}.json`))) throw new Error('Storage approval already exists')
  await assertUnlinkedDirectoryPath(binding.internalDir)
  await fs.mkdir(approvalHome(binding), { recursive: true, mode: 0o700 })
  await assertUnlinkedDirectoryPath(approvalHome(binding))
  await syncDirectory(binding.internalDir)
  await durableJson(path.join(approvalHome(binding), `${id}.json`), {
    version: 1, id, root: binding.root, state: 'pending', destination: options.destination, cohort: options.cohort,
    ...(options.approvalCategory ? { approvalCategory: options.approvalCategory, rootIdentity: await migrationDirectoryIdentity(binding.root) } : {}),
    files: receipts,
  } satisfies StorageApprovalReceipt)
  return source
}

export async function recordColdStorageApproval(binding: StorageBinding, options: ApprovedFileSelection): Promise<StorageMigrationSource> {
  const { release } = await lockStorageMigration(binding, true)
  try { return await recordApprovedFileSource(binding, randomUUID(), options) } finally { await release() }
}

export type WhatsAppAdoptionPreview = Awaited<ReturnType<typeof previewWhatsAppAdoption>>

type WhatsAppAdoptionLaunch = { id: string; proof: string }

function whatsappApprovalProof(account: WhatsAppApproval, files: readonly ApprovedStorageFile[]): string {
  return createHash('sha256').update(JSON.stringify([account, files])).digest('hex')
}

export async function armWhatsAppStorageApproval(binding: StorageBinding, preview: WhatsAppAdoptionPreview, cold = false): Promise<WhatsAppAdoptionLaunch> {
  const { release } = await lockStorageMigration(binding, cold)
  try {
    const { account, files } = await previewWhatsAppAdoption(binding, preview.account.directory,
      preview.account.config === path.join(binding.root, 'adapters.json') ? undefined : preview.account.config)
    const proof = whatsappApprovalProof(account, files)
    if (proof !== whatsappApprovalProof(preview.account, preview.files)) throw new Error('Approved WhatsApp files changed; choose the directory again')
    const id = randomUUID()
    const receipt: StorageApprovalReceipt = {
      version: 1, id, root: binding.root, state: 'pending', approvalCategory: 'whatsapp-auth',
      rootIdentity: await migrationDirectoryIdentity(binding.root), files, whatsapp: account,
    }
    parseStorageApproval(receipt, binding, id)
    await assertUnlinkedDirectoryPath(binding.internalDir)
    await fs.mkdir(approvalHome(binding), { recursive: true, mode: 0o700 })
    await assertUnlinkedDirectoryPath(approvalHome(binding))
    await syncDirectory(binding.internalDir)
    await durableJson(path.join(approvalHome(binding), `${id}.json`), receipt)
    return { id, proof }
  } finally { await release() }
}

export async function readApprovedWhatsAppSources(binding: StorageBinding, launch: WhatsAppAdoptionLaunch): Promise<StorageMigrationSource[]> {
  const receipt = await readApproval(binding, launch.id)
  if (receipt.approvalCategory !== 'whatsapp-auth' || receipt.state !== 'pending' ||
    whatsappApprovalProof(receipt.whatsapp!, receipt.files) !== launch.proof) throw new Error('WhatsApp storage request does not match its approval')
  return whatsappApprovalSources(binding, receipt)
}

export function imStorageApprovalProof(files: readonly { file: string; identity: FileIdentity }[]): string {
  return createHash('sha256').update(JSON.stringify(files.map(({ file, identity: { digest, dev, ino, size, mode } }) =>
    [file, digest, dev, ino, size, mode]))).digest('hex')
}

export async function readApprovedFileSource(binding: StorageBinding, id: string, expected:
  { file: string; destination: string; proof: string } | { approvalCategory: 'im-adapters'; proof: string },
): Promise<StorageMigrationSource> {
  const receipt = await readApproval(binding, id)
  if (receipt.state !== 'pending') throw new Error('Storage approval is no longer pending')
  const [file] = receipt.files
  const matches = 'approvalCategory' in expected
    ? receipt.approvalCategory === expected.approvalCategory && imStorageApprovalProof(receipt.files.map(item => ({ file: item.source, identity: item.identity }))) === expected.proof
    : receipt.approvalCategory === undefined && receipt.destination === expected.destination && receipt.files.length === 1 && file?.source === expected.file &&
      `${file.identity.digest}:${file.identity.dev}:${file.identity.ino}:${file.identity.size}` === expected.proof
  if (!matches) {
    throw new Error('Cold storage request does not match its approval')
  }
  const files = receipt.files.map(file => file.source)
  const directory = path.dirname(files[0]!)
  const source: StorageMigrationSource = { directory, markerRoot: directory, layout: 'approved-external', approval: id, approvedFiles: files, destination: receipt.destination, approvalCategory: receipt.approvalCategory }
  assertSourceScope(source, binding)
  return source
}

export async function armApprovedFileSource(binding: StorageBinding, id: string, options: ApprovedFileSelection): Promise<StorageMigrationSource> {
  const { release } = await lockStorageMigration(binding)
  try { return await recordApprovedFileSource(binding, id, options) } finally { await release() }
}

export function cancelApprovedFileSource(binding: StorageBinding, id: string): Promise<void> {
  return cancelStorageApproval(binding, id, false)
}

export function cancelColdStorageApproval(binding: StorageBinding, id: string): Promise<void> {
  return cancelStorageApproval(binding, id, true)
}

async function cancelStorageApproval(binding: StorageBinding, id: string, approvalOnly: boolean): Promise<void> {
  if (!uuidPattern.test(id)) throw new Error('Invalid storage approval id')
  const { release } = await lockStorageMigration(binding, approvalOnly)
  try {
    if ((await readJournals(binding)).some(journal => journal.sources.some(source => source.approval === id))) {
      throw new Error('Transaction-owned storage approval cannot be cancelled; recover it forward')
    }
    const receipt = await readApproval(binding, id)
    await durableJson(path.join(approvalHome(binding), `${id}.json`), { ...receipt, state: 'cancelled' })
  } finally { await release() }
}

async function pendingSourceHandoff(root: string): Promise<SourceHandoff | undefined> {
  const directory = path.join(root, handoffDirectory)
  if (!await present(directory)) return
  await assertUnlinkedDirectoryPath(directory)
  let pending: SourceHandoff | undefined
  for (const name of await fs.readdir(directory)) {
    if (!name.endsWith('.json')) continue
    const file = path.join(directory, name)
    const identity = await regularIdentity(file)
    const request = parseStorageHandoff(await fs.readFile(file, 'utf8'), name)
    await checkFile(file, identity)
    if (request.source !== root || request.state === 'cancelled') continue
    await assertMigrationDirectory(root, request.sourceIdentity)
    if (pending) throw new Error('Conflicting storage source handoffs')
    pending = { relative: path.join(handoffDirectory, name), identity, target: request.targetIdentity, desktop: request.desktop, import: request.import }
  }
  return pending
}

async function assertNoSourceHandoff(root: string): Promise<void> {
  if (await pendingSourceHandoff(root)) throw new Error('Storage source has a pending cold handoff; use its explicit target launch')
}

type StorageLocation = { version: 1; target: MigrationDirectoryIdentity; transaction: string }

export function storageLocationFile(home = homedir()): string {
  return path.join(realpathSync(home), '.echoflow-storage', 'active-root.sqlite')
}

function readLocation(database: DatabaseSync): StorageLocation | undefined {
  if (database.prepare('PRAGMA user_version').get()?.user_version !== 1 ||
    !database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'active_root'").get()) {
    throw new Error('Invalid active storage location database')
  }
  const row = database.prepare('SELECT receipt FROM active_root WHERE id = 1').get()
  if (!row) throw new Error('Missing active storage location receipt')
  if (row.receipt === null) return
  const record = JSON.parse(String(row.receipt)) as StorageLocation
  if (!record || record.version !== 1 || !validDirectoryIdentity(record.target) ||
    record.target.canonical !== path.resolve(record.target.canonical) || !handoffName.test(`${record.transaction}.json`)) {
    throw new Error('Invalid active storage location')
  }
  return record
}

function assertLocationFile(file: string): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(file) !== file) throw new Error('Invalid active storage location file')
  return true
}

function assertLocationTarget(target: MigrationDirectoryIdentity): void {
  const stat = lstatSync(target.canonical, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isDirectory() || realpathSync(target.canonical) !== target.canonical ||
    String(stat.dev) !== target.dev || (target.ino !== '0' && String(stat.ino) !== target.ino)) {
    throw new Error(`Active storage directory is unavailable or was replaced: ${target.canonical}`)
  }
}

export function readStorageLocation(file: string): string | undefined {
  if (!lstatSync(path.dirname(file), { throwIfNoEntry: false })) return
  if (!assertLocationFile(file)) throw new Error('Invalid active storage location: missing database')
  const database = openStorageLocation(file)
  try {
    const record = readLocation(database)
    if (record) assertLocationTarget(record.target)
    return record?.target.canonical
  } finally { database.close() }
}

function openStorageLocation(file: string): DatabaseSync {
  assertLocationFile(`${file}-journal`)
  if (lstatSync(`${file}-wal`, { throwIfNoEntry: false }) || lstatSync(`${file}-shm`, { throwIfNoEntry: false })) {
    throw new Error('Unexpected active storage location sidecar')
  }
  return new DatabaseSync(file)
}

export function selectStartupStorage(binding: StorageBinding, file: string): StorageBinding {
  const root = readStorageLocation(file)
  if (root && binding.selection === 'explicit' && binding.root !== root) throw new Error('Explicit storage root conflicts with the active storage directory')
  return { ...(root ? resolveStorageBinding({ env: {}, roots: [root] }) : binding), location: { file } }
}

function assertSeparateLocation(file: string, root: string): void {
  const directory = path.dirname(file)
  if (isWithin(root, directory) || isWithin(directory, root)) throw new Error('Storage root overlaps the active storage location')
}

async function withStorageLocation<T>(binding: StorageBinding, action: (database?: DatabaseSync) => Promise<T>): Promise<T> {
  if (!binding.location) return await action()
  const { file } = binding.location
  assertSeparateLocation(file, binding.root)
  if (binding.location.moveSource) assertSeparateLocation(file, binding.location.moveSource)
  const directory = path.dirname(file)
  if (!await present(directory)) {
    const home = path.dirname(directory)
    await assertUnlinkedDirectoryPath(home)
    const temporary = await fs.mkdtemp(`${directory}-`)
    try {
      const fresh = new DatabaseSync(path.join(temporary, path.basename(file)))
      try {
        fresh.exec(`PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
          CREATE TABLE active_root (id INTEGER PRIMARY KEY CHECK (id = 1), receipt TEXT);
          INSERT INTO active_root VALUES (1, NULL);
          PRAGMA user_version=1; COMMIT`)
      } finally { fresh.close() }
      await syncDirectory(temporary)
      try { await fs.rename(temporary, directory) } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code!) || !assertLocationFile(file)) throw error
      }
      await syncDirectory(home)
    } finally { await fs.rm(temporary, { recursive: true, force: true }) }
  }
  await assertUnlinkedDirectoryPath(directory)
  if (!assertLocationFile(file)) throw new Error('Invalid active storage location: missing database')
  const database = openStorageLocation(file)
  try {
    database.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=0')
    for (let attempt = 0;; attempt++) {
      try { database.exec('BEGIN IMMEDIATE'); break } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || attempt === 99) throw error
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    }
    try {
      const result = await action(database)
      database.exec('COMMIT')
      return result
    } catch (error) {
      try { database.exec('ROLLBACK') } catch { /* Preserve the original error if SQLite already rolled back. */ }
      throw error
    }
  } finally { database.close() }
}

async function assertLocationBinding(binding: StorageBinding, database?: DatabaseSync): Promise<void> {
  if (database && !binding.location?.moveSource &&
    database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'retired_import_root'").get() &&
    database.prepare('SELECT 1 FROM retired_import_root WHERE root = ?').get(binding.root)) {
    throw new Error('Retired storage root; use the current storage directory')
  }
  const current = database && readLocation(database)
  if (!current) return
  assertLocationTarget(current.target)
  if (current.target.canonical !== binding.root && current.target.canonical !== binding.location?.moveSource) {
    throw new Error('Active storage directory changed; restart with the active directory')
  }
  const active = current.target.canonical === binding.root ? binding : resolveStorageBinding({ env: {}, roots: [current.target.canonical] })
  const [journal] = await readJournals(active, current.transaction)
  if (!journal) throw new Error('Missing active storage transaction')
  if (!((journal.phase === 'accepted' && journal.state === 'cleanup-pending') || (journal.phase === 'completed' && journal.state === 'ready')) ||
    !(journal.legacySelection || journal.sources.some(source => source.handoff && !source.handoff.import))) {
    throw new Error('Invalid active storage transaction')
  }
}

async function publishStorageLocation(binding: StorageBinding, journal: StorageJournal): Promise<void> {
  const sources = journal.sources.filter(source => source.handoff && !source.handoff.import)
  const imports = journal.sources.filter(source => source.handoff?.import)
  const [source] = sources
  const legacySelection = journal.legacySelection
  if (!source && !legacySelection && !imports.length) return
  if (!binding.location && !legacySelection) return
  if (!binding.location || sources.length > 1 || (source && legacySelection) || !['accepted', 'completed'].includes(journal.phase)) {
    throw new Error('Cannot publish this storage selection')
  }
  const file = binding.location.file
  if (source || legacySelection) assertSeparateLocation(file, source?.directory ?? legacySelection!.directory)
  await withStorageLocation(binding, async connection => {
    const database = connection!
    await assertLocationBinding(binding, database)
    if (source && database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'retired_import_root'").get()) {
      // A verified explicit move can deliberately reuse a retired directory.
      database.prepare('DELETE FROM retired_import_root WHERE root = ?').run(binding.root)
    }
    if (imports.length) {
      // Retain the writer barrier after deleting the original handoff with its root.
      database.exec('CREATE TABLE IF NOT EXISTS retired_import_root (root TEXT PRIMARY KEY)')
      const record = database.prepare('INSERT OR IGNORE INTO retired_import_root (root) VALUES (?)')
      for (const imported of imports) {
        assertSeparateLocation(file, imported.directory)
        record.run(imported.directory)
      }
    }
    if (!source && !legacySelection) return
    const current = readLocation(database)
    if (current?.transaction === journal.id && current.target.canonical === binding.root) {
      assertLocationTarget(current.target)
      return
    }
    if (source) {
      if (binding.location?.moveSource !== source.directory || (current && current.target.canonical !== source.directory)) {
        throw new Error('Active storage location conflicts with this cold move')
      }
      if (current) {
        assertLocationTarget(current.target)
        await assertMigrationDirectory(source.directory, source.identity)
      }
    } else if (current) {
      assertLocationTarget(current.target)
      if (current.target.canonical !== binding.root) throw new Error('Active storage location conflicts with this legacy selection')
      return
    }
    assertLocationTarget(journal.rootIdentity)
    const control = legacySelectionEntry(journal)
    if (control) {
      const evidence = journal.sources[control.source]!
      await assertMigrationDirectory(evidence.directory, evidence.identity)
      await checkFile(path.join(evidence.directory, control.relative), control.original)
    }
    database!.prepare('INSERT OR REPLACE INTO active_root (id, receipt) VALUES (1, ?)').run(JSON.stringify({
      ...current, version: 1, target: journal.rootIdentity, transaction: journal.id,
    } satisfies StorageLocation))
  })
  await syncDirectory(path.dirname(file))
}

export async function recordCompletedStorageMove(binding: StorageBinding, id: string): Promise<void> {
  const journal = (await readJournals(binding)).find(item => item.id === id)
  if (!journal || journal.phase !== 'completed' || journal.state !== 'ready' || !journal.sources.some(source => source.handoff && !source.handoff.import)) {
    throw new Error('Missing completed storage move evidence')
  }
  await assertNoFork(journal)
  await publishStorageLocation(binding, journal)
}

async function ensureStorageTarget(binding: StorageBinding): Promise<void> {
  if (binding.internalDir !== path.join(binding.root, 'echoflow-code') || !path.isAbsolute(binding.root) || path.resolve(binding.root) !== binding.root) throw new Error('Invalid storage binding')
  await assertNoSourceHandoff(binding.root)
  await recoverIndexInspection(binding)
  // Reject ancestor links before mkdir, including a link to an otherwise empty root.
  let ancestor = binding.root
  while (!await present(ancestor)) ancestor = path.dirname(ancestor)
  await assertUnlinkedDirectoryPath(ancestor)
  const rootExists = await present(binding.root)
  if (rootExists) await assertUnlinkedDirectoryPath(binding.root)
  // A v1 restart manifest can still cover app.json until the new journal is durable.
  if (rootExists && (await fs.readdir(binding.root)).length) await ownership(binding.root, binding)
  else await ensureEchoFlowConfigRoot(binding.root)
  if (await present(binding.internalDir)) await assertUnlinkedDirectoryPath(binding.internalDir)
  await fs.mkdir(transactionHome(binding), { recursive: true, mode: 0o700 })
  await assertUnlinkedDirectoryPath(transactionHome(binding))
}

function processAlive(receipt: unknown): boolean {
  if (!storedObject(receipt) || receipt.version !== 1 || receipt.host !== hostname() ||
    typeof receipt.pid !== 'number' || !Number.isSafeInteger(receipt.pid) || receipt.pid <= 0 ||
    typeof receipt.token !== 'string' || !receipt.token.trim()) throw new Error('Unknown storage process receipt; manual recovery required')
  try { process.kill(receipt.pid, 0); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

async function readProcessReceipt(file: string, writer: boolean, identity: FileIdentity): Promise<Record<string, unknown>> {
  const bytes = await fs.readFile(file)
  if (createHash('sha256').update(bytes).digest('hex') !== identity.digest) throw new Error('Storage process receipt changed during inspection')
  let receipt: unknown
  try {
    // Only the exact UTF-8 receipt can establish which PID to probe.
    receipt = parseStoredJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), {
      isVersionField: keys => keys.length === 1 && keys[0] === 'pid',
    })
  } catch {
    throw new Error('Unknown storage process receipt; manual recovery required')
  }
  const name = path.basename(file)
  const writerName = /^([1-9]\d*)-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.json$/.exec(name)
  if (!storedObject(receipt) || Object.keys(receipt).sort().join(',') !== 'host,pid,token,version' ||
    (writer ? !writerName || Number(writerName[1]) !== receipt.pid : name !== 'lock.json')) throw new Error('Unknown storage process receipt; manual recovery required')
  return receipt
}

export async function stoppedReceipt(file: string, writer: boolean): Promise<FileIdentity | undefined> {
  const identity = await regularIdentity(file)
  if (processAlive(await readProcessReceipt(file, writer, identity))) return
  await checkFile(file, identity)
  return identity
}

async function reapStoppedReceipt(file: string, writer: boolean): Promise<boolean> {
  if (!await stoppedReceipt(file, writer)) return false
  await fs.unlink(file)
  return true
}

type ProcessLease = { assertHeld(): Promise<void>; release(): Promise<void> }

export async function processReceipt(file: string): Promise<ProcessLease> {
  const bytes = Buffer.from(JSON.stringify({ version: 1, host: hostname(), pid: process.pid, token: randomUUID() }))
  const handle = await fs.open(file, 'wx', 0o600)
  let identity: FileIdentity
  try {
    await handle.writeFile(bytes)
    await handle.sync()
    // A pathname can already refer to another registration by the time we close.
    const stat = await handle.stat({ bigint: true })
    identity = { dev: String(stat.dev), ino: String(stat.ino), size: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'), mode: Number(stat.mode) }
  } finally { await handle.close() }
  const assertHeld = () => checkFile(file, identity)
  await assertHeld()
  return {
    assertHeld,
    async release() {
      await assertHeld()
      await fs.unlink(file)
      await syncDirectory(path.dirname(file))
    },
  }
}

async function initializeTarget(binding: StorageBinding): Promise<void> {
  await withStorageLocation(binding, async database => {
    await assertLocationBinding(binding, database)
    await ensureStorageTarget(binding)
  })
}

async function lockStorageMigration(binding: StorageBinding, approvalOnly = false): Promise<ProcessLease> {
  let lease: ProcessLease | undefined
  return await withStorageLocation(binding, async database => {
    await assertLocationBinding(binding, database)
    if (approvalOnly) await ownership(binding.root)
    await ensureStorageTarget(binding)
    lease = await migrationLock(binding, approvalOnly)
    return lease
  }).catch(async error => { await lease?.release(); throw error })
}

async function migrationLock(binding: StorageBinding, approvalOnly: boolean): Promise<ProcessLease> {
  await assertNoSourceHandoff(binding.root)
  const lock = path.join(transactionHome(binding), 'lock.json')
  if (await present(lock) && !await reapStoppedReceipt(lock, false)) throw new Error('Storage migration already running')
  const lease = await processReceipt(lock)
  try {
    const writers = path.join(transactionHome(binding), 'writers')
    if (!approvalOnly && await present(writers)) {
      await assertUnlinkedDirectoryPath(writers)
      for (const name of await fs.readdir(writers)) {
        if (!await reapStoppedReceipt(path.join(writers, name), true)) throw new Error('Active storage writer; close it before migration')
      }
    }
    return lease
  } catch (error) { await lease.release(); throw error }
}

// The writer lease keeps this optional recovery pending until all writers drain.
// Retain only the verified transaction directory, never the index or journal.
const pendingSessionWriters = new Set<{ root: string; directory: string; identity: MigrationDirectoryIdentity }>()

export async function acquireStorageWriter(binding: StorageBinding): Promise<{ release(): Promise<void> }> {
  const lock = path.join(transactionHome(binding), 'lock.json')
  // Refuse an unowned root before creating per-user coordination files.
  if (binding.location && await present(binding.root) && !await present(inspectionDirectory(binding))) {
    await assertUnlinkedDirectoryPath(binding.root)
    if ((await fs.readdir(binding.root)).length) await ownership(binding.root)
  }
  let registered: ProcessLease | undefined
  let stoppedLock: FileIdentity | undefined
  const lease = await withStorageLocation(binding, async database => {
    if (binding.location?.moveSource) throw new Error('A cold move cannot admit an ordinary storage writer')
    await assertLocationBinding(binding, database)
    await ensureStorageTarget(binding)
    if (await present(lock)) {
      stoppedLock = await stoppedReceipt(lock, false)
      if (!stoppedLock) throw new Error('Storage migration maintenance barrier is active')
    }
    const writers = path.join(transactionHome(binding), 'writers')
    await fs.mkdir(writers, { recursive: true, mode: 0o700 })
    await assertUnlinkedDirectoryPath(writers)
    registered = await processReceipt(path.join(writers, `${process.pid}-${randomUUID()}.json`))
    return registered
  }).catch(async error => { await registered?.release(); throw error })
  try {
    await assertNoPendingWindowsImport(binding)
    // Register before reading readiness: maintenance could finish and release
    // its lock between an earlier journal read and this writer's registration.
    await assertNoSourceHandoff(binding.root)
    const journals = await readJournals(binding)
    for (const journal of journals) {
      if (journal.state !== 'ready') throw new Error(`Storage migration is ${journal.state}`)
      if (journal.phase !== 'completed') throw new Error('Incomplete storage migration journal')
      await assertNoFork(journal)
    }
    const pending = (await pendingSessionIndex(binding, journals))?.evidence.journal
    if (await present(lock)) {
      const current = stoppedLock && await stoppedReceipt(lock, false)
      if (!stoppedLock || !current || !sameFile(stoppedLock, current)) throw new Error('Storage migration maintenance barrier is active')
    }
    // A source maintenance lock can become a durable handoff during registration.
    await assertNoSourceHandoff(binding.root)
    await ensureEchoFlowConfigRoot(binding.root)
    await lease.assertHeld()
    if (!pending) return { release: lease.release }
    const writer = { root: binding.root, directory: transactionPath(binding, pending.id), identity: pending.transactionIdentity }
    pendingSessionWriters.add(writer)
    return {
      async release() {
        try { await lease.release() } finally { pendingSessionWriters.delete(writer) }
      },
    }
  } catch (error) { await lease.release(); throw error }
}

function transactionPath(binding: StorageBinding, id: string): string {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid storage transaction id')
  return path.join(transactionHome(binding), id)
}

function validIdentity(value: unknown): value is FileIdentity {
  const entry = value as FileIdentity
  return !!entry && /^\d+$/.test(entry.dev) && /^\d+$/.test(entry.ino) && Number.isSafeInteger(entry.size) && entry.size >= 0 &&
    /^[a-f0-9]{64}$/.test(entry.digest) && Number.isSafeInteger(entry.mode)
}

function validDirectoryIdentity(value: unknown): value is MigrationDirectoryIdentity {
  const entry = value as MigrationDirectoryIdentity
  return !!entry && typeof entry.canonical === 'string' && path.isAbsolute(entry.canonical) && !entry.canonical.includes('\0') &&
    typeof entry.dev === 'string' && /^\d+$/.test(entry.dev) && typeof entry.ino === 'string' && /^\d+$/.test(entry.ino)
}

function legacySelectionEntry(journal: Pick<StorageJournal, 'legacySelection' | 'sources' | 'entries'>): ImportEntry | undefined {
  if (journal.legacySelection === undefined) return
  const selection = journal.legacySelection
  if (!selection || !legacyControlNames.includes(selection.name) || journal.sources.some(source => source.handoff && !source.handoff.import)) {
    throw new Error('Invalid legacy storage selection receipt')
  }
  const entry = journal.entries.find(item => {
    const source = journal.sources[item.source]!
    return source.directory === selection.directory && !source.destination && source.controls?.[selection.name] && item.relative === selection.name
  })
  if (!entry) throw new Error('Missing legacy control for storage selection')
  return entry
}

function parseStorageJournal(value: unknown, binding: StorageBinding, id: string): StorageJournal {
  const journal = value as StorageJournal
  if (!journal || journal.version !== 2 || journal.id !== id || journal.root !== binding.root ||
    !['ready', 'blocked', 'validation-required', 'cleanup-pending'].includes(journal.state) ||
    !['copying', 'publishing', 'validating', 'accepted', 'completed'].includes(journal.phase) ||
    !Array.isArray(journal.sources) || !Array.isArray(journal.entries) || !Array.isArray(journal.issues) || !journal.issues.every(item => typeof item === 'string') ||
    !validDirectoryIdentity(journal.rootIdentity) || !validDirectoryIdentity(journal.transactionIdentity) ||
    (journal.globalConfigDestination !== undefined && !isGlobalConfigName(journal.globalConfigDestination)) ||
    (journal.sessionIndexChecked !== undefined && journal.sessionIndexChecked !== true) ||
    (journal.sessionIndexFrom !== undefined && (typeof journal.sessionIndexFrom !== 'string' ||
      !/^[a-f0-9]{64}$/.test(journal.sessionIndexFrom) || journal.legacySelection || journal.sessionIndexChecked ||
      (journal.entries.length ? journal.sources.length !== 1 || journal.sources[0]?.layout !== 'indexed-sessions'
        : journal.sources.length !== 0 || journal.phase !== 'completed' || journal.state !== 'ready'))) ||
    (journal.attempt !== undefined && !/^[a-f0-9-]{36}$/.test(journal.attempt)) || !Array.isArray(journal.directories) ||
    !journal.directories.every(item => item && safeRelative(item.relative) && !isWithin(transactionHome(binding), path.join(binding.root, item.relative)) &&
      validDirectoryIdentity(item.identity) && Number.isInteger(item.mode) && typeof item.created === 'boolean' && typeof item.source === 'string' && path.isAbsolute(item.source)) ||
    (journal.relocation !== undefined && (!journal.relocation || !validIdentity(journal.relocation.intent) ||
      (journal.relocation.baseline !== null && !validIdentity(journal.relocation.baseline)) ||
      (journal.relocation.published !== undefined && !validIdentity(journal.relocation.published))))) throw new Error('Unsupported storage transaction journal')
  for (const source of journal.sources) {
    if (!source || !path.isAbsolute(source.directory) || path.resolve(source.directory) !== source.directory ||
      !path.isAbsolute(source.markerRoot) || !isWithin(source.markerRoot, source.directory) || !validDirectoryIdentity(source.identity) ||
      !Array.isArray(source.directories) || !source.directories.every(item => item && safeRelative(item.relative) && validDirectoryIdentity(item.identity) && Number.isInteger(item.mode)) ||
      (source.destination !== undefined && !safeRelative(source.destination)) ||
      (source.ownership !== undefined && source.ownership !== 'legacy-internal') ||
      (source.controls !== undefined && !validControls(source.controls)) || (source.archive !== undefined && source.archive !== true) ||
      (source.handoff !== undefined && (!source.handoff || !isCompleteSource(source) ||
        (source.handoff.import === undefined ? source.archive === true : source.handoff.import !== true) || !validIdentity(source.handoff.identity) ||
        path.dirname(source.handoff.relative) !== handoffDirectory || !handoffName.test(path.basename(source.handoff.relative)))) ||
      (source.approval !== undefined && (typeof source.approval !== 'string' || !uuidPattern.test(source.approval) ||
        !Array.isArray(source.approvedFiles) || !source.approvedFiles.length || !source.approvedFiles.every(file => typeof file === 'string' && path.isAbsolute(file) && path.resolve(file) === file))) ||
      (source.layout !== undefined && !['flat-indexes', 'root-config', 'desktop-state', 'legacy-controls', 'approved-external', 'indexed-sessions'].includes(source.layout))) throw new Error('Invalid storage source receipt')
    assertSourceScope(source, binding)
    if (source.layout && source.directories.length) throw new Error('Invalid selective source directory receipt')
    if (source.layout === 'root-config' && !journal.globalConfigDestination) throw new Error('Missing global config destination receipt')
  }
  if (journal.archiveFiles !== undefined && (!Array.isArray(journal.archiveFiles) || journal.archiveFiles.length > 2 ||
    new Set(journal.archiveFiles.map(entry => entry?.destination)).size !== journal.archiveFiles.length ||
    !journal.archiveFiles.every(entry => entry && archiveDestinations.includes(entry.destination) &&
      (entry.baseline === null || validIdentity(entry.baseline)) &&
      (entry.published === undefined || validIdentity(entry.published)) &&
      (entry.publicationIntent === undefined || validIdentity(entry.publicationIntent)) &&
      /^[a-f0-9]{64}$/.test(entry.stagedDigest ?? '') && !journal.entries.some(source => source?.destination === entry.destination)))) {
    throw new Error('Invalid session archive publication receipt')
  }
  const seen = new Set<string>()
  for (const entry of journal.entries) {
    if (!entry || !Number.isInteger(entry.source) || !journal.sources[entry.source] || !safeRelative(entry.relative) || !safeRelative(entry.destination) ||
      entry.destination === 'echoflow-code/migrations' || entry.destination.startsWith(`echoflow-code${path.sep}migrations${path.sep}`) ||
      entry.destination === 'echoflow-code/storage-approvals' || entry.destination.startsWith(`echoflow-code${path.sep}storage-approvals${path.sep}`) ||
      !validIdentity(entry.original) || (entry.baseline !== null && !validIdentity(entry.baseline)) ||
      (entry.published !== undefined && !validIdentity(entry.published)) || (entry.publicationIntent !== undefined && !validIdentity(entry.publicationIntent)) ||
      (entry.stagedDigest !== undefined && !/^[a-f0-9]{64}$/.test(entry.stagedDigest)) || (entry.cleaned !== undefined && typeof entry.cleaned !== 'boolean')) throw new Error('Invalid storage operation receipt')
    const source = journal.sources[entry.source]!
    if (source.layout === 'flat-indexes' && (!isFlatIndexName(entry.relative) || entry.destination !== destinationFor(source, entry.relative))) throw new Error('Invalid flat index operation receipt')
    if (source.layout === 'root-config' && (entry.relative !== '.config.json' || entry.destination !== journal.globalConfigDestination)) throw new Error('Invalid root config operation receipt')
    if ((source.layout === 'desktop-state' || source.layout === 'legacy-controls' || source.archive) &&
      ((source.layout && !selectedLegacyFile(source, entry.relative)) || entry.destination !== destinationFor(source, entry.relative))) throw new Error('Invalid selective legacy operation receipt')
    const control = source.controls?.[entry.relative as typeof legacyControlNames[number]]
    if (control && (entry.original.digest !== control.digest || entry.original.dev !== control.dev || entry.original.ino !== control.ino || entry.destination !== destinationFor(source, entry.relative))) throw new Error('Invalid legacy control receipt')
    if (journal.globalConfigDestination && !source.destination && !source.archive && entry.relative === '.config.json' && entry.destination !== journal.globalConfigDestination) throw new Error('Invalid global config operation receipt')
    const key = `${entry.source}:${entry.relative}`
    if (seen.has(key)) throw new Error('Duplicate storage operation receipt')
    seen.add(key)
  }
  for (let index = 0; index < journal.sources.length; index++) {
    const entries = journal.entries.filter(entry => entry.source === index)
    const handoff = journal.sources[index]!.handoff
    if (handoff && !entries.some(entry => entry.relative === handoff.relative && sameFile(entry.original, handoff.identity))) throw new Error('Incomplete source handoff receipt')
    if (journal.sources[index]!.layout && !entries.length) throw new Error('Incomplete flat index operation receipt')
    if (journal.sources[index]!.layout === 'indexed-sessions') {
      const shared = journal.sources[index]!.directory
      const proof = journal.entries.some(entry => entry.relative === path.join('db', 'index-v1.sqlite') &&
        journal.sources[entry.source]!.directory === path.join(shared, LEGACY_INTERNAL_DIR))
      const paths = new Set(entries.filter(entry => splitTranscript(entry.relative)).map(entry => entry.relative))
      if ((!proof && !journal.sessionIndexFrom) || !paths.size) throw new Error('Missing published session index receipt')
      for (const { relative, destination, original, baseline, published, publicationIntent, stagedDigest } of entries) {
        if (journal.sessionIndexFrom && (baseline || (published && published.digest !== original.digest) ||
          (publicationIntent && publicationIntent.digest !== original.digest) || (stagedDigest && stagedDigest !== original.digest))) {
          throw new Error('Invalid recovered session publication')
        }
        const parts = relative.split(path.sep)
        const child = parts.length > 3 && paths.has(path.join(...parts.slice(0, 3)) + '.jsonl')
        if (destination !== relative || relative.includes(':') || !(paths.has(relative) || child)) {
          throw new Error('Invalid indexed session receipt')
        }
      }
    }
    for (const name of Object.keys(journal.sources[index]!.controls ?? {})) {
      if (!entries.some(entry => entry.relative === name)) throw new Error('Incomplete legacy control receipt')
    }
    for (const entry of entries) {
      const base = sqliteSidecarBase(entry.relative)
      if (base !== entry.relative && !historicalMaterial(entry.destination) && !entries.some(other => other.relative === base)) throw new Error('Incomplete SQLite operation receipt')
    }
  }
  legacySelectionEntry(journal)
  return journal
}

// Keep the observed file identity out of the persisted protocol. A writer may
// only replace the exact journal it read or last published under the lock.
const journalFiles = new WeakMap<StorageJournal, FileIdentity>()

function journalIdentity(journal: StorageJournal): FileIdentity {
  const identity = journalFiles.get(journal)
  if (!identity) throw new Error('Missing storage journal identity')
  return identity
}

// Only a complete, owned source can contribute named archives. Empty sibling
// directories alone are not evidence of history. Keep all bytes for collectSource.
async function assertSourceHistory(binding: StorageBinding, names: string[]) {
  await ownership(binding.root)
  let foundArchive = false
  for (const name of names) {
    if (name.startsWith('.') || name.length === 36 || /^[a-f0-9-]+$/i.test(name) || /^[a-f0-9]{8}-/i.test(name)) {
      throw new Error('Invalid storage transaction id')
    }
    const directory = path.join(transactionHome(binding), name)
    await assertUnlinkedDirectoryPath(directory)
    const entries = await fs.readdir(directory)
    if (!entries.length) continue
    if (!entries.includes(journalName) || entries.some(entry =>
      ['sources', 'staged', 'copying', 'target-before', 'relocations-next.json', sessionDeletionName].includes(entry))) {
      throw new Error(`Incomplete migration transaction requires inspection: ${name}`)
    }
    const file = path.join(directory, journalName)
    const identity = await regularIdentity(file)
    const text = (await readVerifiedJsonText(file, identity.digest)).trim()
    // A renamed or truncated transaction cannot become an archive. Legacy
    // metadata may carry its own version without any transaction fields.
    if (!text || text.startsWith('[')) throw new Error('Unsupported storage transaction journal')
    if (text.startsWith('{')) {
      const value = parseStoredJson(text)
      const transactionFields = ['id', 'root', 'rootIdentity', 'transactionIdentity', 'state', 'phase', 'sources', 'entries',
        'directories', 'issues', 'attempt', 'legacySelection', 'sessionIndexFrom', 'sessionIndexChecked', 'relocation', 'archiveFiles', 'globalConfigDestination']
      if (!storedObject(value) || value.version === 2 || !Object.keys(value).some(key => key !== 'version') ||
        transactionFields.some(key => key in value)) {
        throw new Error('Unsupported storage transaction journal')
      }
    }
    foundArchive = true
  }
  if (!foundArchive) throw new Error('Invalid storage transaction id')
}

async function readJournals(binding: StorageBinding, onlyId?: string, scope: 'active' | 'import-source' = 'active'): Promise<StorageJournal[]> {
  const directory = transactionHome(binding)
  if (!await present(directory)) return []
  await assertUnlinkedDirectoryPath(directory)
  const journals: StorageJournal[] = []
  const history: string[] = []
  for (const id of (await fs.readdir(directory)).sort()) {
    if (onlyId !== undefined && id !== onlyId) continue
    if (id === 'writers' || id === 'lock.json') continue
    if (/^\.pending-[a-f0-9-]{36}$/.test(id)) {
      // Migration cannot change business data before publishing its journal.
      await assertUnlinkedDirectoryPath(path.join(directory, id))
      continue
    }
    if (scope === 'import-source' && !uuidPattern.test(id)) {
      history.push(id)
      continue
    }
    const transaction = transactionPath(binding, id)
    await assertUnlinkedDirectoryPath(transaction)
    const file = path.join(transaction, journalName)
    if (!await present(file)) throw new Error(`Incomplete migration transaction requires inspection: ${id}`)
    const identity = await regularIdentity(file)
    const journal = parseStorageJournal(await readManagedJson(file, identity.digest), binding, id)
    journalFiles.set(journal, identity)
    await assertMigrationDirectory(binding.root, journal.rootIdentity)
    await assertMigrationDirectory(transaction, journal.transactionIdentity)
    for (const [index, source] of journal.sources.entries()) {
      if (source.layout !== 'approved-external') continue
      const receipt = await approvalForSource(binding, source)
      const entries = journal.entries.filter(entry => entry.source === index)
      const expected = new Map(receipt.files.map(file => [file.relative, file.identity]))
      if (entries.length !== expected.size || entries.some(entry => {
        const identity = expected.get(entry.relative)
        return !identity || !sameFile(entry.original, identity) || entry.destination !== destinationFor(source, entry.relative)
      })) throw new Error('Storage operations do not match their approval')
    }
    assertImTransactionScope(journal.sources, journal)
    await whatsappTransaction(binding, journal.sources, journal)
    journals.push(journal)
  }
  if (history.length) await assertSourceHistory(binding, history)
  for (const journal of journals) {
    if (!journal.sessionIndexFrom) continue
    await sessionIndexParent(binding, journals, journal.sessionIndexFrom)
  }
  return journals
}

async function writeTrackedJson(file: string, value: unknown, previous: FileIdentity | null): Promise<FileIdentity> {
  let next: FileIdentity
  await durableJson(file, value, async temporary => {
    next = await regularIdentity(temporary)
    if (previous) await checkFile(file, previous)
    else if (await present(file)) throw new Error('Storage receipt changed before publication')
  })
  return next!
}

async function saveJournal(binding: StorageBinding, journal: StorageJournal): Promise<void> {
  await assertMigrationDirectory(binding.root, journal.rootIdentity)
  const transaction = transactionPath(binding, journal.id)
  await assertMigrationDirectory(transaction, journal.transactionIdentity)
  const identity = await writeTrackedJson(path.join(transaction, journalName), journal, journalIdentity(journal))
  journalFiles.set(journal, identity)
}

async function blockTransaction(binding: StorageBinding, journal: StorageJournal, error: unknown): Promise<StorageMigrationResult> {
  journal.state = 'blocked'
  journal.issues = [issue(error)]
  try { await saveJournal(binding, journal) } catch (saveError) {
    if (issue(saveError) !== journal.issues[0]) journal.issues.push(issue(saveError))
  }
  return resultOf(journal)
}

function resultOf(journal: StorageJournal): StorageMigrationResult { return { state: journal.state, id: journal.id, issues: [...journal.issues] } }

async function assertNoFork(journal: StorageJournal): Promise<void> {
  for (let index = 0; index < journal.sources.length; index++) {
    const source = journal.sources[index]!
    if (source.layout === 'approved-external') {
      if (source.approvalCategory && !await present(source.directory)) continue
      if (source.approvalCategory === 'whatsapp-auth' && source.destination) throw new Error('Retired WhatsApp sign-in directory was recreated')
      await assertMigrationDirectory(source.directory, source.identity)
      for (const entry of journal.entries) {
        if (entry.source !== index) continue
        if (await present(path.join(source.directory, entry.relative))) throw new Error(`Retired approved file was recreated; possible old writer: ${entry.relative}`)
      }
    } else if (source.layout === 'indexed-sessions') {
      // A shared transcript is a one-time copy. Its owner can keep using the original.
      continue
    } else if (source.layout) {
      await assertMigrationDirectory(source.directory, source.identity)
      if (source.layout === 'root-config') {
        if (await present(path.join(source.directory, '.config.json'))) throw new Error('Retired global config was recreated; possible old writer: .config.json')
      } else for (const name of await fs.readdir(source.directory)) {
        if (source.layout === 'flat-indexes' ? isFlatIndexName(name) : selectedLegacyFile(source, name)) throw new Error(`Retired ${source.layout === 'flat-indexes' ? 'flat index' : 'legacy file'} was recreated; possible old writer: ${name}`)
      }
    } else if (await present(source.directory)) throw new Error(`Retired storage root was recreated or not emptied; possible old writer: ${source.directory}`)
  }
}

export async function readApprovedStorageTransaction(binding: StorageBinding, approval: string): Promise<StorageMigrationResult | undefined> {
  const journals = await readJournals(binding)
  const matching = journals.filter(journal => journal.sources.some(source => source.approval === approval))
  if (matching.length > 1 || journals.some(journal => journal.state !== 'ready' && journal !== matching[0])) {
    throw new Error('Conflicting storage transaction and cold approval')
  }
  const journal = matching[0]
  if (!journal) return
  if (journal.state === 'ready') await assertNoFork(journal)
  return resultOf(journal)
}

function isFlatIndexName(name: string): boolean {
  return indexes.has(name.replace(/-(wal|shm|journal)$/, ''))
}

function assertSourceScope(source: StorageMigrationSource, binding: StorageBinding): void {
  if (source.approval !== undefined || source.approvalCategory !== undefined || source.layout === 'approved-external') {
    if (source.layout !== 'approved-external' || typeof source.approval !== 'string' || !uuidPattern.test(source.approval) ||
      !Array.isArray(source.approvedFiles) || !source.approvedFiles.length ||
      !source.approvedFiles.every(file => typeof file === 'string' && path.isAbsolute(file) && path.resolve(file) === file) ||
      source.directory !== path.dirname(source.approvedFiles[0]!) ||
      source.approvedFiles.some(file => path.dirname(file) !== source.directory) ||
      source.directory !== source.markerRoot || source.ownership !== undefined || source.controls !== undefined || source.archive !== undefined ||
      isWithin(source.directory, binding.root) || isWithin(binding.root, source.directory)) throw new Error('Invalid approved external source scope')
    if (source.approvalCategory === 'im-adapters') {
      if (source.destination !== undefined) throw new Error('Invalid IM storage destination')
      assertImFileSelection(source.approvedFiles)
      return
    }
    if (source.approvalCategory === 'whatsapp-auth') {
      if (source.destination === undefined) {
        if (source.approvedFiles.length !== 1 || path.basename(source.approvedFiles[0]!) !== 'adapters.json') throw new Error('Invalid WhatsApp configuration scope')
      } else if (!validWhatsAppDestination(source.directory, source.destination) || !source.approvedFiles.includes(path.join(source.directory, 'creds.json'))) {
        throw new Error('Invalid WhatsApp sign-in scope')
      }
      return
    }
    if (source.approvalCategory !== undefined || !safeRelative(source.destination)) throw new Error('Invalid approved external destination')
    for (const file of source.approvedFiles) {
      const target = path.join(binding.root, source.destination, path.basename(file))
      if (!isWithin(binding.internalDir, target) ||
        ['migrations', approvalDirectory, 'migration-history', 'storage-handoffs', 'storage-relocations.json']
          .some(name => isWithin(path.join(binding.internalDir, name), target))) throw new Error('Invalid approved external destination')
    }
    return
  }
  if (!path.isAbsolute(source.directory) || path.resolve(source.directory) !== source.directory || !path.isAbsolute(source.markerRoot) || !isWithin(source.markerRoot, source.directory)) throw new Error('Invalid source ownership scope')
  if (source.controls !== undefined && !validControls(source.controls)) throw new Error('Invalid legacy control scope')
  if (source.layout === 'indexed-sessions') {
    if (source.directory !== path.join(homedir(), '.claude') || source.directory !== source.markerRoot ||
      source.destination || source.controls || source.ownership || source.archive ||
      isWithin(source.directory, binding.root) || isWithin(binding.root, source.directory)) throw new Error('Invalid indexed session scope')
    return
  }
  if (source.archive !== undefined && (source.archive !== true || source.layout === 'root-config' || source.layout === 'flat-indexes' || source.layout === 'legacy-controls')) throw new Error('Invalid historical source scope')
  if (source.layout === 'desktop-state' || source.layout === 'legacy-controls') {
    if (source.directory !== source.markerRoot || source.destination !== undefined || source.ownership !== undefined ||
      (source.layout === 'legacy-controls' && !validControls(source.controls)) ||
      (source.layout === 'desktop-state' && (source.directory === binding.root || source.controls !== undefined))) throw new Error('Invalid selective legacy ownership scope')
    return
  }
  if (source.layout === 'root-config') {
    if (source.directory !== binding.root || source.markerRoot !== binding.root || source.destination !== undefined || source.ownership !== undefined || source.controls !== undefined) throw new Error('Invalid root config ownership scope')
    return
  }
  if (source.layout !== undefined) {
    if (source.layout !== 'flat-indexes' || source.directory !== binding.internalDir || source.markerRoot !== binding.root || source.destination !== 'echoflow-code' || source.ownership !== undefined) throw new Error('Invalid flat index ownership scope')
    return
  }
  if (isWithin(source.directory, binding.root) || (isWithin(binding.root, source.directory) && source.directory !== path.join(binding.root, LEGACY_INTERNAL_DIR))) throw new Error('Storage source overlaps active target')
  if (source.destination !== undefined && (!safeRelative(source.destination) || isWithin(source.directory, path.join(binding.root, source.destination)))) throw new Error('Invalid or self-overlapping storage destination')
}

async function readVerifiedJsonText(file: string, digest?: string): Promise<string> {
  const bytes = await fs.readFile(file)
  if (digest !== undefined && createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error(`Migration file bytes changed: ${file}`)
  }
  return decodeJsonText(bytes)
}

async function readManagedJson(file: string, digest?: string): Promise<unknown> {
  return parseStoredJson(await readVerifiedJsonText(file, digest), {
    reviver: preserveStoredNumber,
    isVersionField: path.basename(file) === 'scheduled_tasks.json' ? isScheduledTaskRevision : undefined,
  })
}

function storedObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !isRawJsonValue(value)
}

async function readRelocationRecord(file: string, digest: string) {
  const record = parseStorageRelocations(await readManagedJson(file, digest))
  if (record.version === 1 && Object.hasOwn(record, 'mappings')) {
    throw new Error('Conflicting storage relocation metadata: v1 already owns mappings')
  }
  return record
}

async function assertDeviceStore(file: string, digest: string, publishedLegacy = false) {
  const saved = parseStoredJson(await readVerifiedJsonText(file, digest))
  // Only v1 proves ownership of the unmarked 0.7.7 subtree. A marked
  // profile can also contain earlier formats supported by the device owner.
  if (publishedLegacy && (!storedObject(saved) || saved.version !== 1)) throw new Error('Unsupported legacy remote device store')
  migratePublicAccessStore(saved)
}

async function assertLegacyProviders(directory: string): Promise<FileIdentity> {
  const file = path.join(directory, 'providers.json')
  const identity = await regularIdentity(file)
  const providers = await readManagedJson(file, identity.digest)
  if (!storedObject(providers) || !Array.isArray(providers.providers) ||
    !('activeId' in providers || 'activeProviderId' in providers) ||
    !providers.providers.every(provider => {
      if (!storedObject(provider)) return false
      const models = provider.models
      return typeof provider.id === 'string' && typeof provider.presetId === 'string' &&
        typeof provider.apiKey === 'string' && storedObject(models) &&
        ['main', 'haiku', 'sonnet', 'opus'].every(key => typeof models[key] === 'string')
    })) throw new Error('Unproven legacy product subtree')
  await checkFile(file, identity)
  return identity
}

const inspectionDirectory = (binding: StorageBinding): string => path.join(binding.root, '.echoflow-index-inspection')

const inspectionReceipt = 'owner.json'

async function clearIndexInspection(directory: string): Promise<void> {
  await assertUnlinkedDirectoryPath(directory)
  const names = await fs.readdir(directory)
  if (names.some(name => ![inspectionReceipt, 'index-v1.sqlite', 'index-v1.sqlite-wal', 'index-v1.sqlite-shm', 'index-v1.sqlite-journal'].includes(name))) throw new Error('Unknown ownership inspection material; manual recovery required')
  // Keep the process receipt until all private database material has gone.
  for (const name of names.filter(name => name !== inspectionReceipt)) {
    const file = path.join(directory, name)
    const identity = await regularIdentity(file)
    await checkFile(file, identity)
    await fs.unlink(file)
  }
  await syncDirectory(directory)
}

async function recoverIndexInspection(binding: StorageBinding): Promise<void> {
  const directory = inspectionDirectory(binding)
  if (!await present(directory)) return
  await assertUnlinkedDirectoryPath(directory)
  const receipt = path.join(directory, inspectionReceipt)
  if (await present(receipt)) {
    const identity = await regularIdentity(receipt)
    if (processAlive(JSON.parse(await fs.readFile(receipt, 'utf8')))) throw new Error('Storage ownership inspection already running')
    await clearIndexInspection(directory)
    await checkFile(receipt, identity)
    await fs.unlink(receipt)
  }
  // Without a receipt only an empty directory is safe, including an exit before registration.
  await fs.rmdir(directory)
  await syncDirectory(binding.root)
}

type PublishedIndex = {
  name: 'index-v1.sqlite' | 'search-index-v1.sqlite' | 'scheduled-runs-v1.sqlite' | 'trace-index-v1.sqlite'
  identity: FileIdentity
  checkpoint?: { wal: FileIdentity; shm: FileIdentity }
}

function publishedIndex(files: { relative: string; identity: FileIdentity }[], name: PublishedIndex['name']): PublishedIndex {
  const base = path.join('db', name)
  const identity = files.find(file => file.relative === base)?.identity
  if (!identity) throw new Error('Unproven legacy product subtree: missing 0.7.7 database')
  const wal = files.find(file => file.relative === base + '-wal')?.identity
  const shm = files.find(file => file.relative === base + '-shm')?.identity
  if (!wal && !shm) return { name, identity }
  // A clean exit can leave a truncated WAL. A killed process can leave
  // committed frames, which must match SQLite's private replay below.
  if (!wal || !shm || !shm.size || shm.size % 32768 || (wal.size === 0 ? shm.size !== 32768 : wal.size <= 32)) {
    throw new Error('Unproven legacy product subtree: unexpected SQLite sidecars')
  }
  return { name, identity, checkpoint: { wal, shm } }
}

async function assertReplayedWal(original: string, copy: string, size: number) {
  // SQLite can silently ignore a truncated or corrupt tail. Rebuild the
  // wal-index without the source SHM and compare both original header copies
  // to the recovered commit (page size, mxFrame, nPage, checksum and salts).
  const prior = await readFileHeader(original + '-shm', 96)
  const replay = await readFileHeader(copy + '-shm', 48)
  if (prior.length !== 96 || replay.length !== 48) throw new Error('Incomplete legacy SQLite WAL header')
  const encoded = replay.readUInt16LE(14)
  const pageSize = encoded === 1 ? 65536 : encoded
  const frames = replay.readUInt32LE(16)
  if (!frames || !pageSize || (size - 32) % (24 + pageSize) || frames > (size - 32) / (24 + pageSize) ||
    !prior.subarray(0, 48).equals(prior.subarray(48, 96)) ||
    !prior.subarray(0, 4).equals(replay.subarray(0, 4)) || !prior.subarray(12, 40).equals(replay.subarray(12, 40))) {
    throw new Error('Unproven legacy SQLite WAL commit')
  }
}

const scheduledSchema = '73e7b029868c11fd4bf3f09b1f746e0cbc4c9c9c1088f123c7c05d6e67e8dd4a'

const publishedSchemas = {
  'search-index-v1.sqlite': { version: 1, digest: '7da2102e7637ab8c83f7cd49cbfcd5a5872d4afa113c4f482318a82ace6f78d2' },
  'scheduled-runs-v1.sqlite': { version: 2, digest: scheduledSchema },
  'trace-index-v1.sqlite': { version: 6, digest: '7e75208b38c8d15476d7891cd242730f79a0761aebd2c147b8c78cafc0a259a9' },
}

// These projections reused schema numbers on separate branches. Only the
// snapshot reader can consume them. They cannot become an active database.
const splitIndexSchemas = new Map([
  [6, '63b3df43fd6a3cc802f23d1737837e8b6cec36c18e1e782507a35b73326f66c7'],
  [9, 'aaa40d0eeb49372c1ba9ab40d6fbc7ca02338a3eaba5ea3f106b2aba6c471fe9'],
])
const indexSchemaQuery = 'SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name'

function schemaDigest(rows: Record<string, unknown>[]) {
  const ddl = rows.map(row => [row.type, row.name, row.tbl_name, row.sql])
  return createHash('sha256').update(JSON.stringify(ddl)).digest('hex')
}

async function assertLegacyIndex(directory: string, binding: StorageBinding, published?: PublishedIndex, inspect?: (database: DatabaseSync) => void): Promise<void> {
  // Preview never claims R. Its only writes are a process-owned, recoverable private
  // snapshot inside R; ordinary completion restores a previously absent target.
  const created: string[] = []
  const temporary = inspectionDirectory(binding)
  let release: (() => Promise<void>) | undefined
  let acquired = false
  try {
    await withStorageLocation(binding, async database => {
      await assertLocationBinding(binding, database)
      await assertNoSourceHandoff(binding.root)
      let ancestor = binding.root
      while (!await present(ancestor)) { created.push(ancestor); ancestor = path.dirname(ancestor) }
      await assertUnlinkedDirectoryPath(ancestor)
      await fs.mkdir(binding.root, { recursive: true, mode: 0o700 })
      await assertUnlinkedDirectoryPath(binding.root)
      if (inspect) await recoverIndexInspection(binding)
      await fs.mkdir(temporary, { mode: 0o700 })
      acquired = true
      release = (await processReceipt(path.join(temporary, inspectionReceipt))).release
      await syncDirectory(temporary)
      await syncDirectory(binding.root)
    })
    const databasePath = path.join(directory, published?.name ?? 'index-v1.sqlite')
    const receipts: { file: string; identity: FileIdentity | null }[] = []
    const expected = published && new Map([
      ['', published.identity], ['-wal', published.checkpoint?.wal], ['-shm', published.checkpoint?.shm],
    ])
    for (const suffix of sqliteSuffixes) {
      if (!published && suffix === '-shm') continue
      const file = databasePath + suffix
      const identity = await present(file) ? await regularIdentity(file) : null
      if (expected) {
        const frozen = expected.get(suffix)
        if (identity ? !frozen || !sameFile(identity, frozen) : frozen) throw new Error('Legacy database changed during ownership inspection')
      }
      receipts.push({ file, identity })
      // SQLite rebuilds its own SHM for the private inspection copy.
      if (identity && suffix !== '-shm') {
        const copy = path.join(temporary, 'index-v1.sqlite' + suffix)
        await fs.copyFile(file, copy, constants.COPYFILE_EXCL)
        if (await hashFile(copy) !== identity.digest) throw new Error('Legacy database changed during ownership inspection')
      }
    }
    if (!receipts[0]!.identity) throw new Error('Unproven legacy product database')
    const copy = path.join(temporary, 'index-v1.sqlite')
    const database = new DatabaseSync(copy, { readOnly: true })
    const reference = new DatabaseSync(':memory:')
    try {
      const version = database.prepare('PRAGMA user_version').get()?.user_version
      const schema = indexSchemaQuery
      const rows = database.prepare(schema).all()
      if (published && published.name !== 'index-v1.sqlite') {
        // Frozen 0.7.7 schemas, including indexes and triggers.
        // Hash only ordered DDL, never the user's indexed content.
        const digest = schemaDigest(rows)
        const expected = publishedSchemas[published.name]
        if (version !== expected.version || digest !== expected.digest) {
          throw new Error(`Unproven legacy product database schema: ${published.name}`)
        }
      } else {
        if (typeof version !== 'number' || version < 1 || version > LOCAL_INDEX_SCHEMA_VERSION || (published && version !== 8)) {
          throw new Error('Unproven legacy product database schema')
        }
        // Build the exact historical schema through its owner, stopping at the source version.
        migrateLocalIndexDatabase({
          prepare: (sql: string) => ({ get: () => reference.prepare(sql).get(), finalize() {} }),
          exec: (sql: string) => {
            if (Number(reference.prepare('PRAGMA user_version').get()?.user_version) < version) reference.exec(sql)
          },
          transaction: (operation: () => void) => operation,
        } as unknown as Parameters<typeof migrateLocalIndexDatabase>[0])
        const actual = new Map(rows.map(row => [row.name, row]))
        const expected = reference.prepare(schema).all()
        const historical = inspect && splitIndexSchemas.get(version) === schemaDigest(rows)
        if (!historical && ((published && rows.length !== expected.length) || expected.some(row => JSON.stringify(actual.get(row.name)) !== JSON.stringify(row)))) {
          throw new Error('Unproven legacy product database schema')
        }
      }
      if (database.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('Unproven legacy product database schema')
      if (published?.checkpoint?.wal.size) await assertReplayedWal(databasePath, copy, published.checkpoint.wal.size)
      inspect?.(database)
    } finally { database.close(); reference.close() }
    for (const { file, identity } of receipts) {
      if (identity) await checkFile(file, identity)
      else if (await present(file)) throw new Error('Legacy database changed during ownership inspection')
    }
  } finally {
    if (acquired) {
      await clearIndexInspection(temporary)
      await release?.()
      await fs.rmdir(temporary)
      await syncDirectory(binding.root)
    }
    for (const directory of created) {
      await fs.rmdir(directory).catch(error => { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code!)) throw error })
    }
  }
}

function legacyInternalScope(source: StorageMigrationSource): boolean {
  return source.ownership === 'legacy-internal' && path.dirname(source.directory) === source.markerRoot &&
    [LEGACY_INTERNAL_DIR, INTERNAL_DIR].includes(path.basename(source.directory)) && source.destination === INTERNAL_DIR
}

async function knownSourceCoordination(file: string, writer: boolean): Promise<FileIdentity> {
  const identity = await regularIdentity(file)
  const receipt = await readProcessReceipt(file, writer, identity)
  if (processAlive(receipt) && (writer || receipt.pid !== process.pid)) throw new Error('Active storage writer; close it before migration')
  await checkFile(file, identity)
  return identity
}

function isCompleteSource(source: StorageMigrationSource): boolean {
  return !source.layout && !source.destination && source.directory === source.markerRoot
}

async function armImportSource(source: StorageMigrationSource, target: StorageBinding): Promise<void> {
  assertSourceScope(source, target)
  if (!isCompleteSource(source)) return
  const root = source.directory
  const sourceBinding = resolveStorageBinding({ env: {}, roots: [root] })
  await withStorageLocation(target, async database => {
    await assertLocationBinding(target, database)
    if (target.location) assertSeparateLocation(target.location.file, root)
    await verifyImportOwner(root, target)
    const pending = await pendingSourceHandoff(root)
    if (pending) {
      if (pending.target.canonical !== target.root) throw new Error('Storage handoff conflicts with migration target')
      await assertMigrationDirectory(target.root, pending.target)
      return
    }
    const sourceIdentity = await migrationDirectoryIdentity(root)
    const targetIdentity = await migrationDirectoryIdentity(target.root)
    const coordination = transactionHome(sourceBinding)
    await assertUnlinkedDirectoryPath(root)
    if (await present(sourceBinding.internalDir)) await assertUnlinkedDirectoryPath(sourceBinding.internalDir)
    await fs.mkdir(coordination, { recursive: true, mode: 0o700 })
    await assertUnlinkedDirectoryPath(coordination)
    const { release } = await migrationLock(sourceBinding, false)
    try {
      if (!source.archive) await preflightMovingSessionIndex(sourceBinding)
      await persistStorageHandoff({ version: 1, id: randomUUID(), source: root, target: target.root, sourceIdentity, targetIdentity, state: 'pending', import: true })
    } finally { await release() }
  })
}

async function assertHandoffRetirement(source: SourceSnapshot): Promise<void> {
  const walk = async (directory: string) => {
    for (const name of await fs.readdir(directory)) {
      const file = path.join(directory, name)
      const relative = path.relative(source.directory, file)
      if (relative === source.handoff!.relative) continue
      if (relative === path.join('echoflow-code', 'migrations', 'lock.json') || path.dirname(relative) === path.join('echoflow-code', 'migrations', 'writers')) {
        await knownSourceCoordination(file, relative !== path.join('echoflow-code', 'migrations', 'lock.json'))
        continue
      }
      const receipt = source.directories.find(item => item.relative === relative)
      if (!receipt) throw new Error(`Retired storage root contains unexpected source material; possible old writer: ${relative}`)
      await assertUnlinkedDirectoryPath(file)
      await assertMigrationDirectory(file, receipt.identity)
      await walk(file)
    }
  }
  await walk(source.directory)
}

async function cleanupSourceCoordination(source: SourceSnapshot): Promise<void> {
  if (!source.handoff) return
  const directory = path.join(source.directory, 'echoflow-code', 'migrations')
  const writers = path.join(directory, 'writers')
  if (await present(writers)) {
    await assertUnlinkedDirectoryPath(writers)
    for (const name of await fs.readdir(writers)) {
      const file = path.join(writers, name)
      await checkFile(file, await knownSourceCoordination(file, true))
      await fs.unlink(file)
    }
    await syncDirectory(writers)
  }
  const lock = path.join(directory, 'lock.json')
  if (await present(lock)) {
    await checkFile(lock, await knownSourceCoordination(lock, false))
    await fs.unlink(lock)
    await syncDirectory(directory)
  }
}

async function assertWhatsAppSource(receipt: StorageApprovalReceipt, files: readonly ApprovedStorageFile[], cleanup = false): Promise<void> {
  const account = receipt.whatsapp!
  await assertUnlinkedDirectoryPath(account.directory)
  await assertMigrationDirectory(account.directory, account.identity)
  const expected = files.filter(file => path.dirname(file.source) === account.directory)
  const names = await fs.readdir(account.directory)
  if ((!cleanup && names.length !== expected.length) || names.some(name => !expected.some(file => file.relative === name))) {
    throw new Error('Approved WhatsApp directory contents changed; originals retained')
  }
  for (const name of names) {
    const file = expected.find(item => item.relative === name)!
    await checkFile(file.source, file.identity)
  }
}

const collaborationFile = path.join('session-collaboration', 'state.json')

const diagnosticExportFiles = [
  'README.txt', 'app-info.json', 'diagnostics.jsonl', 'recent-errors.md', 'runtime-errors.log',
  'cli-diagnostics.jsonl', 'electron-host.log', 'providers-summary.json', 'sessions-summary.json', 'local-index-status.json',
]

function isPublishedCliSegment(name: string): boolean {
  if (/^cli-diagnostics\.jsonl\.[1-9]\d{0,9}\.(?:current|[1-9]\d{12}-[1-9]\d*)\.jsonl$/.test(name)) return true
  // Retention renamed both the original single log and retired per-process segments.
  const id = /^cli-diagnostics\.jsonl(?:\.[1-9]\d{0,9})?\.reclaimed\.([a-f0-9-]{36})\.jsonl$/.exec(name)?.[1]
  return !!id && uuidPattern.test(id) && id[14] === '4' && /[89ab]/.test(id[19]!)
}

function isDiagnosticTimestamp(value: unknown): boolean {
  return typeof value === 'string' && value.length === 24 && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
}

// The shared 0.7.7 store gains UI preferences on the first opened conversation.
// Only an exact reference from a recognised record can claim an image.
async function provePublishedDesktopFiles(
  directory: string, files: readonly SplitFile[], allowed: Set<string>, directories: Set<string>,
) {
  const identities = new Map(files.map(file => [file.relative, file.identity]))
  const invalid = () => new Error('Unproven legacy product subtree: invalid 0.7.7 desktop data')
  const read = async (relative: string, version?: number) => {
    const identity = identities.get(relative)!
    const file = path.join(directory, relative)
    const value = parseStoredJson(await readVerifiedJsonText(file, identity.digest))
    if (!storedObject(value) || (version === undefined ? 'version' in value : value.version !== version)) throw invalid()
    await checkFile(file, identity)
    allowed.add(relative)
    return value
  }
  const includeImage = async (relative: string, limit: number) => {
    const identity = identities.get(relative)
    if (!identity || identity.size < 12 || identity.size > limit) throw invalid()
    const file = path.join(directory, relative)
    const bytes = await fs.readFile(file)
    const extension = path.extname(relative).toLowerCase()
    const valid = (extension === '.webp' && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
      || (extension === '.png' && bytes.toString('hex', 0, 8) === '89504e470d0a1a0a')
      || (extension === '.jpg' && bytes.toString('hex', 0, 3) === 'ffd8ff')
    if (!valid) throw invalid()
    await checkFile(file, identity)
    allowed.add(relative)
    for (let parent = path.dirname(relative); parent !== '.'; parent = path.dirname(parent)) directories.add(parent)
  }
  if (identities.has('desktop-ui.json')) {
    const ui = await read('desktop-ui.json')
    if (ui.schemaVersion !== 7 || !storedObject(ui.sidebar) || !Array.isArray(ui.sidebar.projectOrder) ||
      !Array.isArray(ui.sidebar.pinnedProjects) || !Array.isArray(ui.sidebar.hiddenProjects) ||
      !storedObject(ui.profile) || typeof ui.profile.displayName !== 'string' ||
      !storedObject(ui.pet) || typeof ui.pet.selectedPetId !== 'string' || typeof ui.pet.enabled !== 'boolean' ||
      !storedObject(ui.voiceInput) || typeof ui.voiceInput.enabled !== 'boolean') throw invalid()
    const avatar = ui.profile.avatarFile
    if (avatar != null) {
      if (typeof avatar !== 'string' || !/^profile\/avatar\.(png|jpg|webp)$/.test(avatar)) throw invalid()
      await includeImage(path.normalize(avatar), 2_000_000)
    }
    directories.add('profile')
  }
  if (path.basename(directory) === LEGACY_INTERNAL_DIR && identities.has('voice-vocabulary.json')) {
    // The runtime reader drops malformed rows. Only the 0.7.7 writer's complete v1 format proves ownership.
    const vocabulary = await read('voice-vocabulary.json', 1)
    const { terms, suggestions, dismissed, history } = vocabulary
    const isTimestamp = (value: unknown) => typeof value === 'string' && new Date(value).toJSON() === value
    const isTerm = (value: unknown): value is string => typeof value === 'string' && value.length > 0 &&
      value.length <= 128 && [...value].length <= 64 && value === value.trim().replace(/\s+/gu, ' ')
    const uniqueKeys = (values: string[]) => new Set(values.map(value => value.toLowerCase())).size === values.length
    const validAliases = (name: string, values: unknown, limit: number) => Array.isArray(values) &&
      values.length <= limit && values.every(isTerm) && uniqueKeys([name, ...values])
    if ('schemaVersion' in vocabulary || !Array.isArray(terms) || terms.length > 500 ||
      !terms.every(item => storedObject(item) && isTerm(item.term) && validAliases(item.term, item.aliases, 10) &&
        (item.source === 'manual' || item.source === 'history' || item.source === 'correction') && isTimestamp(item.addedAt)) ||
      !uniqueKeys(terms.map(item => item.term))) throw invalid()
    if (!Array.isArray(suggestions) || suggestions.length > 100 ||
      !suggestions.every(item => storedObject(item) && isTerm(item.term) && /[A-Za-z]/.test(item.term) &&
        [...item.term].length <= 40 && item.term.split(' ').length <= 4 && validAliases(item.term, item.heardAs, 5) &&
        Number.isSafeInteger(item.count) && Number(item.count) > 0 && isTimestamp(item.lastSeenAt)) ||
      !uniqueKeys(suggestions.map(item => item.term))) throw invalid()
    // The writer checked length before lowercasing, which expands İ into i plus a combining dot.
    const isDismissedKey = (key: unknown) => typeof key === 'string' && key === key.toLowerCase() &&
      isTerm(key.replace(/i\u0307/g, 'İ'))
    if (!Array.isArray(dismissed) || dismissed.length > 1000 ||
      !dismissed.every(isDismissedKey) || !uniqueKeys(dismissed)) throw invalid()
    if (history !== null && (!storedObject(history) || !isTimestamp(history.lastRunAt) ||
      !Number.isSafeInteger(history.addedCount) || Number(history.addedCount) < 0)) throw invalid()
  }
  if (identities.has('pet-window.json')) {
    const state = await read('pet-window.json')
    const region = state.region
    if ('schemaVersion' in state || !Number.isFinite(state.x) || !Number.isFinite(state.y) ||
      (region !== undefined && (!storedObject(region) || !Number.isFinite(region.x) || !Number.isFinite(region.y) ||
        !Number.isFinite(region.width) || Number(region.width) <= 0 ||
        !Number.isFinite(region.height) || Number(region.height) <= 0))) throw invalid()
  }
  if (identities.has(sessionArchiveStateName)) {
    const archive = await read(sessionArchiveStateName)
    if (archive.schemaVersion !== 1) throw invalid()
    migrateArchiveState(archive)
  }
  if (identities.has(collaborationFile)) {
    const state = await read(collaborationFile, 1)
    if ('schemaVersion' in state || !Number.isSafeInteger(state.revision) || Number(state.revision) < 0) throw invalid()
    migrateCollaborationStore(state)
    directories.add('session-collaboration')
  }
  // Only the old desktop's own namespace is in scope. Use the readers
  // solely for format checks, then preserve the original bytes and mode.
  for (const name of ['oauth.json', 'openai-oauth.json', 'grok-oauth.json', 'deepseek-oauth.json', 'deepseek-device.json']) {
    const account = identities.get(name)
    if (!account) continue
    if (account.size > 1024 * 1024) throw invalid()
    const record = await read(name)
    if ('schemaVersion' in record) throw invalid()
    if (name === 'deepseek-device.json') {
      if (typeof record.id !== 'string' || !uuidPattern.test(record.id)) throw invalid()
    } else if (name === 'deepseek-oauth.json') {
      if (!normalizeDeepSeekAccount(record)) throw invalid()
    } else if (name === 'oauth.json') {
      if (!Array.isArray(record.scopes) || !parseStoredOAuthTokens(record)) throw invalid()
    } else {
      // The published OpenAI and Grok writers share these three required fields.
      const tokens = normalizeTokenFile(record)
      if (!tokens?.accessToken.trim() || !tokens.refreshToken.trim()) throw invalid()
    }
  }
  if (identities.has('mobile-push.json')) {
    const push = await read('mobile-push.json', 1)
    const key = identities.get('mobile-push.json.key')
    if ('schemaVersion' in push || !Array.isArray(push.registrations) || (push.registrations.length && !key)) throw invalid()
    if (migrateMobilePushStore(push).registrations.length !== push.registrations.length) throw invalid()
    if (key) {
      if (key.size !== 32) throw invalid()
      allowed.add('mobile-push.json.key')
    }
  }
  for (const { relative, identity } of files) {
    const folder = path.dirname(relative)
    const filename = path.basename(relative)
    if (folder === 'diagnostics' && (filename === 'corruption-evidence.json' || filename === 'corruption-evidence.pending.json')) {
      if (identity.size > 1024) throw invalid()
      // The pending record is renamed intact after compaction. Its digest describes the pre-compaction bytes.
      const record = await read(relative)
      if (Object.keys(record).length !== 3 || !Number.isSafeInteger(record.corruptLineCount) || Number(record.corruptLineCount) < 1 ||
        !Number.isSafeInteger(record.sourceBytes) || Number(record.sourceBytes) < 1 ||
        typeof record.sourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(record.sourceDigest)) throw invalid()
      continue
    }
    if (folder === 'diagnostics' && isPublishedCliSegment(filename)) {
      if (!identity.size || identity.size > 5 * 1024 * 1024) throw invalid()
      const file = path.join(directory, relative)
      const text = await readVerifiedJsonText(file, identity.digest)
      if (!text.endsWith('\n')) throw invalid()
      for (const line of text.slice(0, -1).split('\n')) {
        const entry = parseStoredJson(line)
        if (!storedObject(entry) || Object.keys(entry).length !== 4 || !isDiagnosticTimestamp(entry.timestamp) ||
          typeof entry.level !== 'string' || !['debug', 'info', 'warn', 'error'].includes(entry.level) ||
          typeof entry.event !== 'string' || !entry.event || !storedObject(entry.data)) throw invalid()
      }
      await checkFile(file, identity)
      allowed.add(relative)
      continue
    }
    if (folder === path.join('diagnostics', 'exports')) {
      const stamp = /^echoflow-code-diagnostics-(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)\.tar\.gz$/.exec(filename)
      if (!stamp || !isDiagnosticTimestamp(`${stamp[1]}:${stamp[2]}:${stamp[3]}.${stamp[4]}`) ||
        identity.size > 14 * 1024 * 1024) throw invalid()
      const file = path.join(directory, relative)
      const bytes = await fs.readFile(file)
      if (createHash('sha256').update(bytes).digest('hex') !== identity.digest) throw invalid()
      const bundle = readTarGz(bytes)
      const title = Buffer.from(PRODUCT_IDENTITY.storageName + ' diagnostics bundle\n')
      if (bundle.length !== diagnosticExportFiles.length ||
        bundle.some((entry, i) => entry.kind !== 'file' || entry.path !== diagnosticExportFiles[i]) ||
        !bundle[0]!.body.subarray(0, title.length).equals(title)) throw invalid()
      await checkFile(file, identity)
      allowed.add(relative)
      continue
    }
    if (path.dirname(relative) === 'agent-teams' && relative.endsWith('.json')) {
      const archive = await read(relative)
      if (archive.schemaVersion !== 1 || typeof archive.sessionId !== 'string' || !archive.sessionId ||
        !Array.isArray(archive.teams) || path.basename(relative) !== createHash('sha256').update(archive.sessionId).digest('hex') + '.json') {
        throw invalid()
      }
      directories.add('agent-teams')
      continue
    }
    if (path.dirname(relative) === 'traces' && relative.endsWith('.jsonl')) {
      const file = path.join(directory, relative)
      const owner = await traceFileOwner(file, await fs.lstat(file))
      if (!owner || path.basename(relative) !== sanitizeTraceFileName(owner) + '.jsonl') throw invalid()
      await checkFile(file, identity)
      allowed.add(relative)
      continue
    }
    const [parent, slug, name] = relative.split(path.sep)
    if (parent !== 'pets' || name !== 'pet.json' || relative !== path.join(parent, slug!, name)) continue
    if (!slug || slug.length > 73 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || identity.size > 64 * 1024) throw invalid()
    const pet = await read(relative)
    if (typeof pet.displayName !== 'string' || !pet.displayName.trim() || pet.displayName.length > 80 || 'schemaVersion' in pet) throw invalid()
    let image: unknown
    if (pet.manifestVersion === undefined && pet.renderer === undefined && pet.spriteVersionNumber === 2) {
      image = pet.spritesheetPath
    } else if (pet.manifestVersion === 1 && storedObject(pet.renderer) && pet.renderer.kind === 'single-image' &&
      pet.renderer.version === 1 && (pet.renderer.motionProfile ?? 'soft-spring-v1') === 'soft-spring-v1') {
      image = pet.renderer.imagePath
    }
    if (!safeRelative(image) || image.length > 512 || /[\\:]/.test(image) || !/\.(png|webp)$/i.test(image)) throw invalid()
    await includeImage(path.join(parent, slug, image), 8 * 1024 * 1024)
  }
}

type CollectedSource = { snapshot: SourceSnapshot; files: SplitFile[]; indexed?: Map<string, SplitTranscriptIndex> }

async function collectSource(source: StorageMigrationSource, binding: StorageBinding, sources: readonly StorageMigrationSource[], publishedSnapshot = false): Promise<CollectedSource> {
  if (source.layout === 'indexed-sessions') throw new Error('Shared history must be selected by a published product index')
  assertSourceScope(source, binding)
  if (source.layout === 'approved-external') {
    const receipt = await approvalForSource(binding, source)
    if (source.approvalCategory === 'whatsapp-auth' && source.destination) {
      await assertWhatsAppSource(receipt, receipt.files)
      const account = receipt.whatsapp!
      checkWhatsAppAdoptionConfig(binding, account, await readWhatsAppAdoptionConfig(account.config, account.configIdentity))
    }
    const files: { relative: string; identity: FileIdentity }[] = []
    for (const file of receipt.files) {
      await assertUnlinkedDirectoryPath(path.dirname(file.source))
      const identity = source.approvalCategory === 'im-adapters'
        ? await inspectImFile(binding, file.source, file.relative, source.directory)
        : await regularIdentity(file.source)
      if (!sameFile(identity, file.identity)) throw new Error('Approved storage file changed; re-approve it')
      files.push({ relative: file.relative, identity })
    }
    const snapshot: SourceSnapshot = { ...source, directory: path.resolve(source.directory), markerRoot: path.resolve(source.markerRoot), identity: await migrationDirectoryIdentity(source.directory), directories: [] }
    return { snapshot, files }
  }
  let published = false
  let collaborationSibling = false
  let previousCustom = false
  if (source.layout === 'legacy-controls' || source.layout === 'desktop-state') {
    // These fixed files carry their own narrow proof; no shared-parent adoption.
    await assertUnlinkedDirectoryPath(source.directory)
  } else if (source.ownership === 'legacy-internal' && !await present(path.join(source.markerRoot, 'app.json'))) {
    if (!legacyInternalScope(source)) throw new Error('Invalid legacy product ownership scope')
    await assertUnlinkedDirectoryPath(source.directory)
    if (await present(path.join(source.directory, 'providers.json'))) await assertLegacyProviders(source.directory)
    else {
      const namespaces = sources.filter(candidate => candidate.markerRoot === source.markerRoot && legacyInternalScope(candidate))
      const sibling = namespaces.find(candidate => candidate.directory !== source.directory)
      if (sibling) {
        assertSourceScope(sibling, binding)
        await assertUnlinkedDirectoryPath(sibling.directory)
      }
      if (sibling && await present(path.join(sibling.directory, 'providers.json'))) {
        await assertLegacyProviders(sibling.directory)
        const nested = path.join(source.directory, 'db')
        if (await present(nested)) await assertUnlinkedDirectoryPath(nested)
        const flat = await present(path.join(source.directory, 'index-v1.sqlite'))
        if (flat && await present(path.join(nested, 'index-v1.sqlite'))) throw new Error('Conflicting legacy product index layouts')
        await assertLegacyIndex(flat ? source.directory : nested, binding)
      } else {
        // In 0.7.7 the first user turn can write collaboration state under
        // the renamed namespace while the desktop indexes stay in the old one.
        // Both must participate in the same validated snapshot.
        published = path.basename(source.directory) === LEGACY_INTERNAL_DIR
        if (source.markerRoot !== path.join(homedir(), '.claude') ||
            (sibling && (namespaces.length !== 2 || namespaces.some(item => item.archive || item.controls || item.layout))) ||
            (!sibling && (!published || await present(path.join(source.markerRoot, INTERNAL_DIR))))) {
          throw new Error('Unproven legacy product subtree: no provider-owned sibling')
        }
        collaborationSibling = !published
      }
    }
  } else if (isCompleteSource(source)) await verifyImportOwner(source.directory, binding)
  else {
    const custom = await ownership(source.markerRoot, binding)
    previousCustom = custom && source.directory === path.join(binding.root, LEGACY_INTERNAL_DIR) && legacyInternalScope(source)
  }
  await assertUnlinkedDirectoryPath(source.directory)
  const snapshot: SourceSnapshot = { ...source, directory: path.resolve(source.directory), markerRoot: path.resolve(source.markerRoot), identity: await migrationDirectoryIdentity(source.directory), directories: [] }
  if (isCompleteSource(source)) {
    const handoff = await pendingSourceHandoff(source.directory)
    if (handoff) {
      if (handoff.target.canonical !== binding.root || (source.archive && !handoff.import)) throw new Error('Storage handoff conflicts with migration target')
      await assertMigrationDirectory(binding.root, handoff.target)
      snapshot.handoff = { relative: handoff.relative, identity: handoff.identity, ...(handoff.import ? { import: true } : {}) }
    }
  }
  const files: { relative: string; identity: FileIdentity }[] = []
  async function walk(directory: string) {
    for (const name of (await fs.readdir(directory)).sort()) {
      const file = path.join(directory, name)
      const relative = path.relative(source.directory, file)
      if (!safeRelative(relative)) throw new Error('Unsafe migration path')
      const stat = await fs.lstat(file)
      if (stat.isSymbolicLink()) throw new Error(`Linked product data requires explicit resolution: ${file}`)
      if (snapshot.handoff && (relative === path.join('echoflow-code', 'migrations', 'lock.json') || path.dirname(relative) === path.join('echoflow-code', 'migrations', 'writers'))) {
        await knownSourceCoordination(file, relative !== path.join('echoflow-code', 'migrations', 'lock.json'))
        continue
      }
      if (stat.isDirectory()) { snapshot.directories.push({ relative, identity: await migrationDirectoryIdentity(file), mode: stat.mode }); await walk(file) }
      else files.push({ relative, identity: await regularIdentity(file) })
    }
  }
  if (source.layout === 'root-config') {
    const file = path.join(source.directory, '.config.json')
    if (await present(file)) files.push({ relative: '.config.json', identity: await regularIdentity(file) })
  } else if (source.layout === 'flat-indexes') {
    for (const name of (await fs.readdir(source.directory)).sort()) {
      if (isFlatIndexName(name)) files.push({ relative: name, identity: await regularIdentity(path.join(source.directory, name)) })
    }
    for (const file of files) {
      if (!indexes.has(file.relative) && !files.some(base => base.relative === file.relative.replace(/-(wal|shm|journal)$/, ''))) throw new Error(`Incomplete flat index snapshot: ${file.relative}`)
    }
  } else if (source.layout === 'desktop-state' || source.layout === 'legacy-controls') {
    files.push(...await selectedLegacyFiles(source))
  } else await walk(source.directory)
  let indexed: Map<string, SplitTranscriptIndex> | undefined
  if (previousCustom && !publishedSnapshot) {
    const db = path.join(source.directory, 'db')
    for (const name of ['index-v1.sqlite', 'search-index-v1.sqlite'] as const) {
      await assertLegacyIndex(db, binding, publishedIndex(files, name))
    }
  }
  if (published || publishedSnapshot || collaborationSibling) {
    if (collaborationSibling && (!files.length || files.some(({ relative }) =>
      relative !== collaborationFile && path.dirname(relative) !== 'agent-teams'))) {
      throw new Error('Unproven legacy product subtree: unexpected collaboration files')
    }
    const databases = collaborationSibling ? [] : [publishedIndex(files, 'index-v1.sqlite'), publishedIndex(files, 'search-index-v1.sqlite')]
    for (const name of ['scheduled-runs-v1.sqlite', 'trace-index-v1.sqlite'] as const) {
      if (files.some(file => file.relative === path.join('db', name))) databases.push(publishedIndex(files, name))
    }
    const devices = files.find(file => file.relative === 'public-access-devices.json')
    const hostLog = path.join('diagnostics', 'electron-host.log')
    const directories = new Set<string>(collaborationSibling ? [] : ['db', 'diagnostics', path.join('diagnostics', 'exports'), 'pets', 'traces'])
    const allowed = new Set([hostLog, path.join('diagnostics', 'diagnostics.jsonl'), path.join('diagnostics', 'cli-diagnostics.jsonl'),
      path.join('diagnostics', 'runtime-errors.log'), 'public-access-devices.json'])
    for (const database of databases) {
      const base = path.join('db', database.name)
      allowed.add(base)
      if (database.checkpoint) {
        allowed.add(base + '-wal')
        allowed.add(base + '-shm')
      }
    }
    if (!collaborationSibling) {
      directories.add(indexBackupRoot)
      for (const { relative } of files) {
        if (!isPublishedIndexBackup(relative)) continue
        directories.add(path.dirname(relative))
        allowed.add(relative)
      }
    }
    await provePublishedDesktopFiles(source.directory, files, allowed, directories)
    if (snapshot.directories.some(item => !directories.has(item.relative)) ||
        files.some(file => !allowed.has(file.relative)) || (!collaborationSibling && !files.some(file => file.relative === hostLog))) {
      throw new Error('Unproven legacy product subtree: unexpected 0.7.7 layout')
    }
    if (devices) {
      const file = path.join(source.directory, devices.relative)
      await assertDeviceStore(file, devices.identity.digest, true)
      await checkFile(file, devices.identity)
    }
    const db = path.join(source.directory, 'db')
    for (const database of databases) {
      await assertLegacyIndex(db, binding, database, published && database.name === 'index-v1.sqlite' ? index => {
        indexed = new Map()
        addIndexedSessions(index, source.markerRoot, indexed, true)
      } : undefined)
    }
  }
  if (source.controls) {
    for (const [name, expected] of Object.entries(source.controls)) {
      const actual = files.find(file => file.relative === name)?.identity
      if (!actual || actual.digest !== expected.digest || actual.dev !== expected.dev || actual.ino !== expected.ino) throw new Error(`Legacy control changed after inspection: ${name}`)
    }
  }
  for (const file of files) {
    if (source.layout === 'desktop-state' || (!source.archive && isCompleteSource(source) && legacyDesktopStateNames.some(name => name === file.relative))) {
      await assertLegacyDesktopState(path.join(source.directory, file.relative), file.identity.digest, source.layout === 'desktop-state')
    }
    if (!source.destination && legacyControlNames.includes(file.relative as typeof legacyControlNames[number]) && !source.controls?.[file.relative as typeof legacyControlNames[number]]) throw new Error(`Legacy control requires cold inspection: ${file.relative}`)
    const base = sqliteSidecarBase(file.relative)
    if (base !== file.relative && !historicalMaterial(destinationFor(source, file.relative)) && !files.some(other => other.relative === base)) {
      throw new Error(`Incomplete SQLite snapshot: ${file.relative}`)
    }
  }
  return { snapshot, files, indexed }
}

async function collectIndexedSessions(binding: StorageBinding, directory: string, indexed: Map<string, SplitTranscriptIndex>, fromCompletedIndex = false) {
  const source = { directory, markerRoot: directory, layout: 'indexed-sessions' as const }
  assertSourceScope(source, binding)
  if (!indexed.size) return
  await assertUnlinkedDirectoryPath(directory)
  const snapshot: SourceSnapshot = { ...source, directories: [], identity: await migrationDirectoryIdentity(directory) }
  const files: SplitFile[] = []
  if (fromCompletedIndex) {
    // A shared owner may have changed or removed individual conversations
    // since acceptance. Verify each whole family before freezing a new intent.
    assertSplitTranscripts([...indexed.keys()].sort())
    for (const item of indexed) {
      try {
        const family = await publishedSessionFiles(directory, new Map([item]))
        for (const file of family) files.push(file)
      } catch { continue }
    }
    orderSplitFiles(files)
  } else {
    return { snapshot, files: await publishedSessionFiles(directory, indexed) }
  }
  if (files.length) return { snapshot, files }
}

async function* collectMigrationSources(binding: StorageBinding, sources: readonly StorageMigrationSource[], arm: boolean) {
  for (const source of sources) {
    if (arm) await armImportSource(source, binding)
    const collected = await collectSource(source, binding, sources)
    if (!arm && !source.archive && isCompleteSource(source) &&
      collected.snapshot.directories.some(item => item.relative === path.join(INTERNAL_DIR, 'migrations'))) {
      await preflightMovingSessionIndex(resolveStorageBinding({ env: {}, roots: [source.directory] }))
    }
    yield collected
    const { indexed } = collected
    if (!indexed?.size) continue
    const sessions = await collectIndexedSessions(binding, source.markerRoot, indexed)
    if (sessions?.files.length) yield sessions
  }
}

function destinationFor(source: StorageMigrationSource, relative: string, globalConfigDestination?: string): string {
  if (source.archive || (!source.destination && legacyControlNames.includes(relative as typeof legacyControlNames[number]))) return path.join(legacyStorageArchive(source.directory), relative)
  if (!source.destination && relative === '.config.json' && globalConfigDestination) return globalConfigDestination
  const parts = (source.destination ? path.join(source.destination, relative) : relative).split(path.sep)
  if (parts[0] === LEGACY_INTERNAL_DIR) parts[0] = INTERNAL_DIR
  if (parts[0] === 'echoflow-code' && (parts[1] === 'migrations' ||
    ((parts[1] === approvalDirectory || parts[1] === 'storage-handoffs') && !source.layout && !source.destination && source.directory === source.markerRoot))) {
    // Coordination from the previous root is history, not a barrier on the new root.
    const scope = source.destination ? '' : relative.split(path.sep)[0]!
    const archive = createHash('sha256').update(source.directory).update('\0').update(scope).digest('hex')
    return path.join('echoflow-code', 'migration-history', archive, ...parts.slice(1))
  }
  if (parts[0] === 'echoflow-code' && parts.length === 2 && indexes.has(parts[1]!.replace(/-(wal|shm|journal)$/, ''))) parts.splice(1, 0, 'db')
  return parts.join(path.sep)
}

const indexBackupRoot = path.join('db', 'backups')

// 0.7.7 recovery.ts moved whichever family members existed, even after corruption.
function isPublishedIndexBackup(relative: string): boolean {
  const directory = path.dirname(relative)
  if (path.dirname(directory) !== indexBackupRoot ||
      !/^index-v1\.sqlite(?:-wal|-shm)?$/.test(path.basename(relative))) return false
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)-(?:sqlite_corrupt|manual_rebuild)-[0-9a-f]{8}$/
    .exec(path.basename(directory))
  if (!match) return false
  const iso = `${match[1]}:${match[2]}:${match[3]}.${match[4]}`
  const time = Date.parse(iso)
  return Number.isFinite(time) && new Date(time).toISOString() === iso
}

function historicalMaterial(destination: string): boolean {
  const internal = INTERNAL_DIR + path.sep
  if (destination.startsWith(internal) && isPublishedIndexBackup(destination.slice(internal.length))) return true
  return destination.startsWith(path.join('echoflow-code', 'migration-history') + path.sep)
}

async function runMigrationBatches<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
  const batchSize = 8
  for (let start = 0; start < items.length; start += batchSize) {
    const results = await Promise.allSettled(items.slice(start, start + batchSize).map(run))
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
  }
}

async function assertBoundary(binding: StorageBinding, journal: StorageJournal, hooks: StorageMigrationHooks, lock: ProcessLease): Promise<void> {
  hooks.signal?.throwIfAborted()
  await assertMigrationDirectory(binding.root, journal.rootIdentity)
  await assertUnlinkedDirectoryPath(transactionPath(binding, journal.id))
  await assertMigrationDirectory(transactionPath(binding, journal.id), journal.transactionIdentity)
  await runMigrationBatches(journal.directories, directory =>
    assertMigrationDirectory(path.join(binding.root, directory.relative), directory.identity))
  await hooks.assertQuiescent([binding.root, ...journal.sources.map(source => source.directory)])
  await checkFile(path.join(transactionPath(binding, journal.id), journalName), journalIdentity(journal))
  for (const source of journal.sources) {
    if (!source.handoff) continue
    if (!['accepted', 'completed'].includes(journal.phase)) await checkFile(path.join(source.directory, source.handoff.relative), source.handoff.identity)
    // Cold recovery can legitimately replace a source lock. Validate its
    // current owner before acceptance, while the originals are still present.
    const sourceLock = path.join(source.directory, INTERNAL_DIR, 'migrations', 'lock.json')
    if (await present(sourceLock)) await knownSourceCoordination(sourceLock, false)
  }
  await lock.assertHeld()
}

export async function inspectStorageCopyLink(transaction: string, target: string, digest: string) {
  const scratch = path.join(transaction, 'copying')
  const temporary = path.join(scratch, createHash('sha256').update(target).digest('hex'))
  if (!await present(temporary) || !await present(target)) return { temporary, linked: false }
  await assertUnlinkedDirectoryPath(scratch)
  await assertUnlinkedDirectoryPath(path.dirname(target))
  const output = await fs.lstat(target, { bigint: true })
  const pending = await fs.lstat(temporary, { bigint: true })
  if (!output.isFile() || !pending.isFile() || output.nlink !== 2n || pending.nlink !== 2n ||
    output.dev !== pending.dev || output.ino !== pending.ino || await hashFile(temporary) !== digest) {
    throw new Error(`Unrecognized interrupted backup: ${target}`)
  }
  return { temporary, linked: true }
}

async function reconcileCopyLink(transaction: string, target: string, digest: string): Promise<string> {
  const { temporary, linked } = await inspectStorageCopyLink(transaction, target, digest)
  if (linked) await fs.unlink(temporary)
  return temporary
}

async function copyExclusive(source: string, target: string, digest: string, transaction: string, root: string, preserveTimes = false): Promise<FileIdentity> {
  const directory = path.dirname(target)
  if (!isWithin(root, directory)) throw new Error('Unsafe backup directory')
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  await assertUnlinkedDirectoryPath(directory)
  // A synced leaf does not make its newly created ancestor links durable.
  for (let current = directory;; current = path.dirname(current)) {
    await syncDirectory(path.dirname(current))
    if (current === root) break
  }
  // Keep scratch names out of user filenames; the journal owns this namespace.
  const scratch = path.join(transaction, 'copying')
  await fs.mkdir(scratch, { recursive: true, mode: 0o700 })
  await assertUnlinkedDirectoryPath(scratch)
  await syncDirectory(transaction)
  const temporary = await reconcileCopyLink(transaction, target, digest)
  if (!await present(target)) {
    if (await present(temporary)) {
      const pending = await regularIdentity(temporary)
      await checkFile(temporary, pending)
      await fs.unlink(temporary)
      await syncDirectory(scratch)
    }
    try {
      const times = preserveTimes ? await fs.stat(source) : undefined
      await fs.copyFile(source, temporary, constants.COPYFILE_EXCL)
      const mode = (await fs.lstat(temporary)).mode
      const readOnly = process.platform !== 'win32' && (mode & 0o200) === 0
      if (readOnly) await fs.chmod(temporary, mode | 0o200)
      const handle = await fs.open(temporary, 'r+')
      try {
        if (times) await handle.utimes(times.atime, times.mtime)
        if (readOnly) await handle.chmod(mode)
        await handle.sync()
      } finally { await handle.close() }
      if ((await regularIdentity(temporary)).digest !== digest) throw new Error(`Copy verification failed: ${target}`)
      await fs.link(temporary, target)
    } finally { await fs.rm(temporary, { force: true }) }
  }
  const identity = await regularIdentity(target)
  if (identity.digest !== digest) throw new Error(`Copy verification failed: ${target}`)
  // A recovered single-link backup may still lack a durable link or scratch unlink.
  await syncDirectory(directory)
  await syncDirectory(scratch)
  return identity
}

export type StorageMigrationPlan = {
  binding: StorageBinding
  sources: readonly StorageMigrationSource[]
  sourceIdentities: MigrationDirectoryIdentity[]
  targetIdentity?: MigrationDirectoryIdentity
  files: number
  bytes: number
}

export type StorageHandoffPreview = { plan: StorageMigrationPlan; sourceIndex: number; ancestor: MigrationDirectoryIdentity }

export async function prepareStorageHandoff(plan: StorageMigrationPlan): Promise<StorageHandoffPreview> {
  const indexes = plan.sources.flatMap((source, index) => !source.layout && !source.destination && !source.archive && source.directory === source.markerRoot ? [index] : [])
  if (indexes.length !== 1 || plan.sources.some((source, index) => index !== indexes[0] && !source.layout)) throw new Error('Storage handoff requires one complete owned source root')
  let ancestor = plan.binding.root
  while (!await present(ancestor)) ancestor = path.dirname(ancestor)
  const preview = { plan, sourceIndex: indexes[0]!, ancestor: await migrationDirectoryIdentity(ancestor) }
  await assertStorageHandoffPreview(preview)
  return preview
}

export async function assertStorageHandoffPreview(preview: StorageHandoffPreview): Promise<void> {
  const { plan, sourceIndex } = preview
  const source = plan.sources[sourceIndex]!
  if (!source || source.layout || source.destination || source.archive || source.directory !== source.markerRoot) throw new Error('Invalid complete-root handoff source')
  assertSourceScope(source, plan.binding)
  for (const [index, selected] of plan.sources.entries()) {
    await assertMigrationDirectory(selected.directory, plan.sourceIdentities[index]!)
    await assertUnlinkedDirectoryPath(selected.directory)
  }
  await assertMigrationDirectory(preview.ancestor.canonical, preview.ancestor)
  await assertUnlinkedDirectoryPath(preview.ancestor.canonical)
  if (await canonicalPath(plan.binding.root) !== plan.binding.root) throw new Error('Storage handoff target was replaced')
  if (plan.targetIdentity) {
    await assertMigrationDirectory(plan.binding.root, plan.targetIdentity)
    await assertUnlinkedDirectoryPath(plan.binding.root)
  } else if (await present(plan.binding.root)) throw new Error('Target appeared after preview; choose the directory again')
}

async function verifiedHandoff(source: string, pending: SourceHandoff): Promise<StorageHandoffLaunch> {
  await assertMigrationDirectory(pending.target.canonical, pending.target)
  return { source, id: path.basename(pending.relative, '.json'), proof: handoffProof(pending.identity) }
}

export async function readStorageHandoff(source: string, target: string): Promise<StorageHandoffLaunch | undefined> {
  const pending = await pendingSourceHandoff(source)
  if (!pending) return
  if (pending.target.canonical !== target) throw new Error('Conflicting storage handoff target')
  return await verifiedHandoff(source, pending)
}

export async function readPendingDesktopStorageHandoff(source: string): Promise<{ target: string; move: StorageHandoffLaunch } | undefined> {
  const pending = await pendingSourceHandoff(source)
  if (pending?.desktop !== true) return
  await ownership(source)
  return { target: pending.target.canonical, move: await verifiedHandoff(source, pending) }
}

export async function armStorageHandoff(preview: StorageHandoffPreview, id: string, options?: { desktop: true }): Promise<StorageHandoffLaunch> {
  if (!handoffName.test(`${id}.json`)) throw new Error('Invalid storage handoff id')
  const { plan, sourceIndex } = preview
  const source = plan.sources[sourceIndex]!.directory
  return await withStorageLocation(plan.binding, async database => {
    await assertLocationBinding(plan.binding, database)
    return await writeStorageHandoff(preview, id, source, options)
  })
}

async function writeStorageHandoff(preview: StorageHandoffPreview, id: string, source: string, options?: { desktop: true }): Promise<StorageHandoffLaunch> {
  const { plan, sourceIndex } = preview
  await assertNoSourceHandoff(source)
  await assertStorageHandoffPreview(preview)
  await ownership(source)
  if (!plan.targetIdentity) {
    await fs.mkdir(path.dirname(plan.binding.root), { recursive: true, mode: 0o700 })
    await assertUnlinkedDirectoryPath(path.dirname(plan.binding.root))
    await fs.mkdir(plan.binding.root, { mode: 0o700 })
    for (let directory = plan.binding.root; directory !== preview.ancestor.canonical; directory = path.dirname(directory)) await syncDirectory(path.dirname(directory))
  }
  await assertUnlinkedDirectoryPath(plan.binding.root)
  await assertMigrationDirectory(preview.ancestor.canonical, preview.ancestor)
  if (plan.targetIdentity) await assertMigrationDirectory(plan.binding.root, plan.targetIdentity)
  const targetIdentity = await migrationDirectoryIdentity(plan.binding.root)
  return await persistStorageHandoff({ version: 1, id, source, target: plan.binding.root, sourceIdentity: plan.sourceIdentities[sourceIndex]!, targetIdentity, state: 'pending', ...options })
}

async function persistStorageHandoff(request: StorageHandoffRequest): Promise<StorageHandoffLaunch> {
  const { source, target, sourceIdentity, targetIdentity, id } = request
  const directory = path.join(source, handoffDirectory)
  let parent = directory
  while (!await present(parent)) parent = path.dirname(parent)
  await assertUnlinkedDirectoryPath(parent)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  await assertUnlinkedDirectoryPath(directory)
  await syncDirectory(path.dirname(directory))
  await syncDirectory(source)
  await assertMigrationDirectory(source, sourceIdentity)
  await assertMigrationDirectory(target, targetIdentity)
  const file = path.join(directory, `${id}.json`)
  if (await present(file)) throw new Error('Storage handoff request already exists')
  await durableJson(file, request)
  return { source, id, proof: handoffProof(await regularIdentity(file)) }
}

export async function cancelStorageHandoff(launch: StorageHandoffLaunch): Promise<void> {
  if (!handoffName.test(`${launch.id}.json`)) throw new Error('Invalid storage handoff id')
  const relative = path.join(handoffDirectory, `${launch.id}.json`)
  const file = path.join(launch.source, relative)
  const identity = await regularIdentity(file)
  if (handoffProof(identity) !== launch.proof) throw new Error('Storage handoff request changed after admission')
  const request = parseStorageHandoff(await fs.readFile(file, 'utf8'), `${launch.id}.json`)
  if (request.source !== launch.source) throw new Error('Conflicting storage handoff source')
  await assertMigrationDirectory(launch.source, request.sourceIdentity)
  await assertMigrationDirectory(request.target, request.targetIdentity)
  const binding: StorageBinding = { root: request.target, internalDir: path.join(request.target, 'echoflow-code'), selection: 'explicit' }
  for (const journal of await readJournals(binding)) {
    if (journal.entries.some(entry => journal.sources[entry.source]?.directory === launch.source && entry.relative === relative && handoffProof(entry.original) === launch.proof)) throw new Error('Transaction-owned storage handoff cannot be cancelled; recover it forward')
  }
  await checkFile(file, identity)
  await durableJson(file, { ...request, state: 'cancelled' })
}

const splitHistory = (binding: StorageBinding) => path.join(binding.internalDir, 'migration-history', 'windows-split-v1')

async function splitReceiptState(history: string) {
  if (!await present(history)) return
  await assertUnlinkedDirectoryPath(history)
  const entries = await fs.readdir(history)
  if (entries.includes('pending.json')) return 'pending'
  if (entries.includes('accepted.json')) return 'accepted'
  if (entries.length) throw new Error('Missing Windows snapshot receipt')
}

// Split imports have a separate receipt, independent of ordinary migration journals.
export async function assertNoPendingWindowsImport(binding: StorageBinding): Promise<void> {
  const history = splitHistory(binding)
  const state = await splitReceiptState(history)
  if (state === 'pending') throw new Error('Windows profile import is pending')
  if (state === 'accepted') await readSplitReceipt(path.join(history, 'accepted.json'))
}

/** A populated Windows desktop already owns Local. The two unmarked shared
 * namespaces are historical snapshots, never complete profiles to move or retire. */
async function windowsSplitSources(input: StorageMigrationInput): Promise<'split' | 'retained-split' | undefined> {
  const { binding, sources, hooks } = input
  if ((hooks.platform ?? process.platform) !== 'win32' || input.legacySelection || !process.env.LOCALAPPDATA ||
      binding.root !== path.join(process.env.LOCALAPPDATA, PRODUCT_IDENTITY.storageName) ||
      binding.internalDir !== path.join(binding.root, INTERNAL_DIR)) return
  const shared = path.join(homedir(), '.claude')
  const names = new Set<string>([LEGACY_INTERNAL_DIR, INTERNAL_DIR])
  for (const source of sources) {
    if (source.markerRoot !== shared || source.archive || source.controls || source.approval) return
    if (source.layout === 'desktop-state') continue
    if (source.layout || !legacyInternalScope(source) || !names.delete(path.basename(source.directory))) return
  }
  if (names.has(INTERNAL_DIR) || await present(path.join(shared, 'app.json'))) return
  for (const source of sources) assertSourceScope(source, binding)
  // After acceptance the provider namespace may have been removed. Only its
  // private copy can supply the missing bytes, never a new import or a retry.
  const retained = names.has(LEGACY_INTERNAL_DIR)
  const history = splitHistory(binding)
  if (retained) {
    if (await present(path.join(shared, LEGACY_INTERNAL_DIR))) return
    const state = await splitReceiptState(history)
    if (state === 'pending') throw new Error('Windows profile import is pending')
    if (!state) return
  }
  const legacy = retained ? path.join(history, 'sources', LEGACY_INTERNAL_DIR) : path.join(shared, LEGACY_INTERNAL_DIR)
  for (const directory of [legacy, path.join(shared, INTERNAL_DIR)]) {
    await assertUnlinkedDirectoryPath(directory)
    if (!await present(path.join(directory, 'db')) || await present(path.join(directory, 'index-v1.sqlite'))) return
    await assertUnlinkedDirectoryPath(path.join(directory, 'db'))
  }
  if (await present(path.join(shared, INTERNAL_DIR, 'providers.json')) ||
    !await present(path.join(legacy, 'providers.json'))) return
  await ownership(binding.root)
  await assertUnlinkedDirectoryPath(binding.internalDir)
  return retained ? 'retained-split' : 'split'
}

type WindowsSnapshotKind = 'split' | 'retained-split' | 'shared' | 'custom'

// The 0.7.7 desktop indexes and optional collaboration records need the same
// read locks as the two-index importer, without any provider merge.
async function windowsSnapshotKind(input: StorageMigrationInput): Promise<WindowsSnapshotKind | undefined> {
  const { binding, hooks, sources } = input
  if ((hooks.platform ?? process.platform) !== 'win32' || input.legacySelection) return
  const split = await windowsSplitSources(input)
  if (split) return split
  const legacy = sources.find(source => legacyInternalScope(source) && path.basename(source.directory) === LEGACY_INTERNAL_DIR)
  if (!legacy) return
  const parent = legacy.markerRoot
  const custom = parent === binding.root
  const sibling = sources.find(source => legacyInternalScope(source) && source.directory === path.join(parent, INTERNAL_DIR))
  if (custom) {
    if (binding.selection !== 'explicit' || sources.length !== 1) return
  } else {
    if (!process.env.LOCALAPPDATA || binding.root !== path.join(process.env.LOCALAPPDATA, PRODUCT_IDENTITY.storageName) ||
      parent !== path.join(homedir(), '.claude') || await present(path.join(parent, 'app.json')) ||
      await present(path.join(parent, INTERNAL_DIR)) !== !!sibling) return
  }
  for (const source of sources) {
    if (source.markerRoot !== parent || source.controls || source.archive || source.approval ||
      (source !== legacy && source !== sibling && source.layout !== 'desktop-state')) return
    assertSourceScope(source, binding)
    await assertUnlinkedDirectoryPath(source.directory)
  }
  if (sibling && await present(path.join(sibling.directory, 'providers.json'))) return
  if (!await present(path.join(legacy.directory, 'db', 'index-v1.sqlite')) ||
    !await present(path.join(legacy.directory, 'db', 'search-index-v1.sqlite')) ||
    await present(path.join(legacy.directory, 'providers.json'))) return
  await ownership(binding.root, binding)
  return custom ? 'custom' : 'shared'
}

type SplitFile = { relative: string; identity: FileIdentity }
type SplitReceipt = { digest: string } & (
  { version: 1; provider: string } |
  ({ transcripts: string[]; sessions: string; preservedDesktopState?: Record<string, string> } &
    ({ version: 2; provider: string } | { version: 3; origin: 'shared' | 'custom' }))
)

function orderSplitFiles(files: SplitFile[]) {
  const seen = new Set<string>()
  for (const file of files) {
    const key = file.relative.toLowerCase()
    if (seen.has(key)) throw new Error('Duplicate Windows snapshot path')
    seen.add(key)
  }
  return files.sort((left, right) => left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0)
}

async function splitInventory(input: StorageMigrationInput): Promise<SplitFile[]> {
  const files: SplitFile[] = []
  for (const source of input.sources) {
    if (source.layout === 'desktop-state') {
      // Accepted snapshots are read-only. Verify their exact inventory even
      // when a newer desktop would refuse to import those preferences today.
      assertSourceScope(source, input.binding)
      await assertUnlinkedDirectoryPath(source.directory)
      files.push(...await selectedLegacyFiles(source))
      continue
    }
    const entries = await scanMigrationFiles(source.directory)
    for (const entry of entries) {
      if (entry.kind === 'link') throw new Error('Linked historical Windows data')
      if (entry.kind !== 'file') continue
      const relative = path.join(path.basename(source.directory), entry.relative)
      const base = sqliteSidecarBase(entry.relative)
      if (base !== entry.relative && !entries.some(other => other.relative === base)) {
        const legacyBackup = path.basename(source.directory) === LEGACY_INTERNAL_DIR && isPublishedIndexBackup(entry.relative)
        if (!legacyBackup) throw new Error('Incomplete Windows SQLite snapshot')
      }
      files.push({ relative, identity: await regularIdentity(entry.source) })
    }
  }
  const shared = path.join(homedir(), '.claude')
  if (input.sources.some(source => source.markerRoot === shared) && !input.sources.some(source => source.layout === 'desktop-state')) {
    for (const name of legacyDesktopStateNames) {
      if (await present(path.join(shared, name))) throw new Error('Windows legacy storage changed during snapshot')
    }
  }
  return orderSplitFiles(files)
}

function splitDigest(files: SplitFile[]): string {
  // Electron and the Bun sidecar report different Windows inode and mode values.
  const manifest = files.map(file => [file.relative, file.identity.size, file.identity.digest])
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
}

function splitTranscript(relative: string): boolean {
  const parts = relative.split(path.sep)
  return safeRelative(relative) && !relative.includes(':') && parts.length === 3 && parts[0] === 'projects' &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.jsonl$/i.test(parts[2]!)
}

function assertSplitTranscripts(paths: unknown): void {
  if (!Array.isArray(paths) || paths.some((file, index) =>
    typeof file !== 'string' || !splitTranscript(file) || (index > 0 && file <= paths[index - 1])) ||
    new Set(paths.map(file => file.toLowerCase())).size !== paths.length) {
    throw new Error('Invalid Windows snapshot receipt transcripts')
  }
}

// Each historical row binds its fingerprints to its own size_bytes.
type SplitTranscriptIndex = Map<number, Set<string>>

function addIndexedSessions(database: DatabaseSync, shared: string, transcripts: Map<string, SplitTranscriptIndex>, requireFingerprint: boolean) {
  const rows = database.prepare(`SELECT transcript_path, session_id, size_bytes, prefix_hash FROM sessions
    JOIN source_files ON source_files.path = sessions.transcript_path WHERE kind = 'transcript'`).all()
  for (const { transcript_path: file, session_id: id, size_bytes: size, prefix_hash: encoded } of rows) {
    if (typeof file !== 'string' || typeof id !== 'string' || typeof size !== 'number' || !path.isAbsolute(file)) continue
    const relative = path.relative(shared, file)
    if (!splitTranscript(relative) || path.basename(relative) !== id + '.jsonl') continue
    if (requireFingerprint && (typeof encoded !== 'string' || !deserializeSourceFingerprint(encoded))) continue
    const bySize = transcripts.get(relative) ?? new Map<number, Set<string>>()
    const fingerprints = bySize.get(size) ?? new Set<string>()
    if (typeof encoded === 'string' && encoded) fingerprints.add(encoded)
    bySize.set(size, fingerprints)
    transcripts.set(relative, bySize)
  }
}

async function indexedSessionPaths(
  input: StorageMigrationInput, shared: string, v1ChildParents?: Map<string, string>,
): Promise<Map<string, SplitTranscriptIndex>> {
  const transcripts = new Map<string, SplitTranscriptIndex>()
  for (const source of input.sources) {
    if (source.layout === 'desktop-state') continue
    await assertLegacyIndex(path.join(source.directory, 'db'), input.binding, undefined, database => {
      addIndexedSessions(database, shared, transcripts, false)
      // Only v3+ indexes record subagent transcripts. Metadata sidecars are optional.
      if (!v1ChildParents || Number(database.prepare('PRAGMA user_version').get()?.user_version) < 3) return
      // An unfinished last line leaves a pending row even after complete lines were indexed.
      const rows = database.prepare(`SELECT path, parent_session_id, project_path FROM activity_sources
        WHERE is_subagent = 1 AND (state = 'ready' OR (state = 'pending' AND indexed_bytes > 0))`).all()
      for (const { path: file, parent_session_id: id, project_path: project } of rows) {
        if (typeof file !== 'string' || !path.isAbsolute(file) || typeof project !== 'string' || typeof id !== 'string') continue
        const relative = path.relative(shared, file)
        const parts = relative.toLowerCase().split(path.sep)
        if (!safeRelative(relative) || relative.includes(':') || parts[0] !== 'projects' ||
            parts[1] !== project.toLowerCase() || parts[2] !== id.toLowerCase() || parts[3] !== 'subagents' ||
            !/^agent-.+\.jsonl$/.test(parts.at(-1)!)) continue
        v1ChildParents.set(relative, parts.slice(0, 3).join(path.sep) + '.jsonl')
      }
    })
  }
  return transcripts
}

async function publishedSessionFiles(shared: string, indexed: Map<string, SplitTranscriptIndex>) {
  const paths = [...indexed.keys()].sort()
  assertSplitTranscripts(paths)
  const files = await indexedSessionFiles(shared, paths, indexed)
  for (const { relative, identity } of files) {
    const fingerprints = indexed.get(relative)?.get(identity.size)
    if (fingerprints) await assertSplitTranscriptFingerprint(path.join(shared, relative), identity.size, fingerprints)
  }
  return files
}

async function assertSplitTranscriptFingerprint(file: string, size: number, fingerprints: Set<string>) {
  let requiresMatch = false
  for (const encoded of fingerprints) {
    const expected = deserializeSourceFingerprint(encoded)
    if (!expected) {
      if (encoded.includes('-source-fingerprint:')) requiresMatch = true
      continue
    }
    requiresMatch = true
    if (expected.size !== size) continue
    const actual = await captureSourceFingerprint({
      path: file, indexedBytes: expected.indexedBytes, parserVersion: expected.parserVersion,
    })
    if (
      actual.size === size &&
      actual.firstWindowHash === expected.firstWindowHash &&
      actual.lastWindowHash === expected.lastWindowHash &&
      actual.boundaryWindowHash === expected.boundaryWindowHash
    ) return
  }
  if (requiresMatch) throw new Error('Windows legacy storage changed: indexed session fingerprint mismatch')
}

async function indexedSessionFiles(shared: string, paths: readonly string[], indexed?: Map<string, SplitTranscriptIndex>): Promise<SplitFile[]> {
  const files: SplitFile[] = []
  for (const relative of paths) {
    if (!splitTranscript(relative)) throw new Error('Invalid Windows snapshot transcript')
    const file = path.join(shared, relative)
    const children = file.slice(0, -'.jsonl'.length)
    if (!await present(file)) {
      if (await present(children)) {
        await assertUnlinkedDirectoryPath(children)
        if ((await fs.readdir(children)).length) throw new Error('Missing indexed Windows transcript with retained session data')
      }
      continue
    }
    const identity = await regularIdentity(file)
    if (indexed && !indexed.get(relative)?.has(identity.size)) throw new Error('Indexed session changed since the last legacy snapshot')
    files.push({ relative, identity })
    if (!await present(children)) continue
    await assertUnlinkedDirectoryPath(children)
    for (const item of await scanMigrationFiles(children)) {
      if (item.kind === 'link') throw new Error('Linked session data requires explicit resolution')
      if (item.kind === 'file') files.push({ relative: path.relative(shared, item.source), identity: await regularIdentity(item.source) })
    }
  }
  return orderSplitFiles(files)
}

async function retainedSessionFiles(snapshots: string): Promise<SplitFile[]> {
  const projects = path.join(snapshots, 'projects')
  if (!await present(projects)) return []
  await assertUnlinkedDirectoryPath(projects)
  const files: SplitFile[] = []
  for (const item of await scanMigrationFiles(projects)) {
    if (item.kind === 'link') throw new Error('Linked Windows snapshot data')
    if (item.kind === 'file') files.push({ relative: path.relative(snapshots, item.source), identity: await regularIdentity(item.source) })
  }
  return orderSplitFiles(files)
}

async function readSplitReceipt(file: string, digest?: string): Promise<{ receipt: SplitReceipt; identity: FileIdentity }> {
  const identity = await regularIdentity(file)
  const receipt = await readManagedJson(file, identity.digest)
  await checkFile(file, identity)
  if (!storedObject(receipt) || typeof receipt.version !== 'number' || ![1, 2, 3].includes(receipt.version) ||
      typeof receipt.digest !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.digest)) throw new Error('Invalid Windows snapshot receipt')
  if (receipt.version === 3) {
    if ((receipt.origin !== 'shared' && receipt.origin !== 'custom') || 'provider' in receipt) throw new Error('Invalid Windows snapshot origin')
  } else if (typeof receipt.provider !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.provider)) throw new Error('Invalid Windows snapshot receipt')
  if (digest !== undefined && receipt.digest !== digest) throw new Error('Windows legacy storage changed after snapshot')
  if (receipt.version !== 1) {
    assertSplitTranscripts(receipt.transcripts)
    if (typeof receipt.sessions !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.sessions)) throw new Error('Invalid Windows snapshot receipt')
    const preserved = receipt.preservedDesktopState
    if (preserved !== undefined && (!preserved || typeof preserved !== 'object' || Array.isArray(preserved) ||
      Object.entries(preserved).some(([name, hash]) => !legacyDesktopStateNames.some(file => file === name) ||
        typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)))) {
      throw new Error('Invalid Windows desktop state receipt')
    }
  }
  return { receipt: receipt as SplitReceipt, identity }
}

// Only destinations known to predate the intent may differ from the source.
// Old pending receipts cannot prove ownership of a conflicting local file.
async function preservedSplitDesktopState(root: string, history: string, files: SplitFile[], previous?: SplitReceipt) {
  const recorded = previous?.version === 1 ? undefined : previous?.preservedDesktopState
  const preserved: Record<string, string> = {}
  const destinations = new Map<string, FileIdentity>()
  for (const file of files) {
    if (file.relative.includes(path.sep)) continue
    const target = path.join(root, file.relative)
    const expected = recorded?.[file.relative]
    if (!await present(target)) continue
    if (previous && !expected && (await inspectStorageCopyLink(history, target, file.identity.digest)).linked) continue
    const identity = await regularIdentity(target)
    if (previous && identity.digest !== (expected ?? file.identity.digest)) throw new Error('Windows desktop state destination changed')
    if (!previous || expected) {
      preserved[file.relative] = identity.digest
      destinations.set(target, identity)
    }
  }
  if (recorded && Object.keys(recorded).length !== Object.keys(preserved).length) {
    throw new Error('Windows desktop state destination changed')
  }
  return { preserved, destinations }
}

async function importWindowsSplitProfile(input: StorageMigrationInput, kind: WindowsSnapshotKind): Promise<StorageMigrationResult> {
  const { binding, hooks } = input
  const shared = kind === 'custom' ? binding.root : path.join(homedir(), '.claude')
  const history = splitHistory(binding)
  const snapshots = path.join(history, 'sources')
  const intent = path.join(history, 'pending.json')
  const accepted = path.join(history, 'accepted.json')
  const ready = { state: 'ready' as const, issues: [] }
  const retainedLegacy = kind === 'retained-split'
  const checkOrigin = (receipt: SplitReceipt) => {
    const origin = receipt.version === 3 ? receipt.origin : 'split'
    if (origin !== (retainedLegacy ? 'split' : kind)) throw new Error('Windows snapshot source layout changed')
  }
  const verifyAccepted = async () => {
    if (await present(intent)) throw new Error('Conflicting Windows snapshot receipts')
    // Keep the surviving index, desktop state and sessions bound to the live
    // shared home. The receipt covers the combined inventory byte for byte.
    const inventory = retainedLegacy
      ? { ...input, sources: [{ directory: path.join(snapshots, LEGACY_INTERNAL_DIR), markerRoot: snapshots }, ...input.sources] }
      : input
    const { receipt, identity } = await readSplitReceipt(accepted, splitDigest(await splitInventory(inventory)))
    checkOrigin(receipt)
    if (receipt.version === 1) {
      const retained = await retainedSessionFiles(snapshots)
      const paths = [...(await indexedSessionPaths(inventory, shared)).keys()]
      if (splitDigest(await indexedSessionFiles(shared, paths)) !== splitDigest(retained)) throw new Error('Windows indexed sessions changed after snapshot')
    } else if (splitDigest(await indexedSessionFiles(shared, receipt.transcripts)) !== receipt.sessions) {
      throw new Error('Windows indexed sessions changed after snapshot')
    }
    if (retainedLegacy) {
      if (await present(path.join(shared, LEGACY_INTERNAL_DIR)) || await present(intent)) throw new Error('Windows legacy storage changed after snapshot')
      await checkFile(accepted, identity)
    }
    if (kind === 'custom') await ensureEchoFlowConfigRoot(binding.root, binding)
    return ready
  }
  // Sidecars share the accepted root. Never replay a snapshot over subsequent user edits.
  if (retainedLegacy || await present(accepted)) return verifyAccepted()
  const { release } = await lockStorageMigration(binding)
  let snapshot: WindowsSnapshotLock | undefined
  try {
    if (await present(accepted)) return await verifyAccepted()
    for (const journal of await readJournals(binding)) {
      if (journal.state !== 'ready') return resultOf(journal)
      await assertNoFork(journal)
    }
    if (!hooks.permissions || !hooks.validateSQLite || !hooks.lockWindowsSnapshot || (kind === 'split' && !hooks.upgradeJson)) {
      throw new Error('Windows snapshot validators required')
    }
    const signal = hooks.signal ?? new AbortController().signal
    signal.throwIfAborted()
    const files = await splitInventory(input)
    const digest = splitDigest(files)
    const pending = await splitReceiptState(history) === 'pending' ? await readSplitReceipt(intent, digest) : undefined
    const previous = pending?.receipt
    if (previous) checkOrigin(previous)
    if (previous?.version === 1 && ['preservedDesktopState', 'transcripts', 'sessions'].some(key => Object.hasOwn(previous, key))) {
      throw new Error('Conflicting Windows snapshot receipt extensions')
    }
    const v1ChildParents = previous?.version === 1 ? new Map<string, string>() : undefined
    let indexed: Map<string, SplitTranscriptIndex>
    if (kind === 'split') {
      indexed = await indexedSessionPaths(input, shared, v1ChildParents)
    } else {
      const verified = new Map<string, FileIdentity>()
      indexed = new Map()
      for (const source of input.sources.filter(legacyInternalScope)) {
        const evidence = await collectSource(source, binding, input.sources, true)
        if (evidence.indexed) indexed = evidence.indexed
        for (const file of evidence.files) {
          verified.set(path.join(path.basename(source.directory), file.relative), file.identity)
        }
      }
      for (const file of files) {
        if (!file.relative.includes(path.sep)) continue
        const identity = verified.get(file.relative)
        if (!identity || !sameFile(identity, file.identity)) throw new Error('Windows legacy storage changed during inspection')
        verified.delete(file.relative)
      }
      if (verified.size) throw new Error('Incomplete Windows legacy snapshot')
    }
    const transcripts = [...indexed.keys()].sort()
    assertSplitTranscripts(transcripts)
    const sessions = await indexedSessionFiles(shared, transcripts, indexed)
    // A v1 intent has no session manifest. Both copies can omit the same indexed file.
    if (v1ChildParents) {
      // Fold only lookup keys. Different indexed spellings must not claim the same file.
      const missing = new Set(transcripts.map(file => file.toLowerCase()))
      for (const [file, parent] of v1ChildParents) {
        if (!missing.has(parent)) continue
        const key = file.toLowerCase()
        if (missing.has(key)) throw new Error('Duplicate Windows snapshot path')
        missing.add(key)
      }
      for (const file of sessions) missing.delete(file.relative.toLowerCase())
      if (missing.size) throw new Error('Windows indexed sessions changed after snapshot')
    }
    const sessionDigest = splitDigest(sessions)
    if (previous && (previous.version === 1
      ? splitDigest(await retainedSessionFiles(snapshots)) !== sessionDigest
      : previous.sessions !== sessionDigest || JSON.stringify(previous.transcripts) !== JSON.stringify(transcripts))) {
      throw new Error('Windows indexed sessions changed after snapshot')
    }
    const selected = [...files, ...sessions]
    const held = await hooks.lockWindowsSnapshot(selected.map(file => path.join(shared, file.relative)), signal)
    snapshot = held
    const verifySource = async () => {
      signal.throwIfAborted()
      const current = [...await splitInventory(input), ...await indexedSessionFiles(shared, transcripts)]
      if (await windowsSnapshotKind(input) !== kind || current.length !== selected.length || current.some((file, index) =>
        file.relative !== selected[index]!.relative || !sameFile(file.identity, selected[index]!.identity))) {
        throw new Error('Windows legacy storage changed during snapshot')
      }
      signal.throwIfAborted()
    }
    await held.check()
    await verifySource()
    // Once an intent exists, its retained bytes or v2 digest govern recovery.
    if (!previous) {
      for (const { relative, identity } of sessions) {
        const fingerprints = indexed.get(relative)?.get(identity.size)
        if (!fingerprints?.size) continue
        signal.throwIfAborted()
        await assertSplitTranscriptFingerprint(path.join(shared, relative), identity.size, fingerprints)
      }
      signal.throwIfAborted()
    }
    // Validate locked settings before a new intent binds the source digest.
    const upgrade = hooks.upgradeJson
    const historyOnly = new Set<string>()
    for (const { relative, identity } of files) {
      const parts = relative.split(path.sep)
      if (parts.length === 1) {
        const text = await readVerifiedJsonText(path.join(shared, relative), identity.digest)
        const state = parseRetainedWindowsState(relative, text)
        if (state === undefined) historyOnly.add(relative)
        else assertDesktopStateFormat(relative, state, true)
      } else if (parts.length === 2 && parts[1] === 'settings.json') {
        if (!upgrade) throw new Error('Windows snapshot validators required')
        upgrade(path.join(INTERNAL_DIR, 'settings.json'), await readManagedJson(path.join(shared, relative), identity.digest))
      }
    }
    const providers = path.join(binding.internalDir, 'providers.json')
    if (kind === 'split') await assertLegacyProviders(binding.internalDir)
    const legacyProviders = kind === 'split' ? await assertLegacyProviders(path.join(shared, LEGACY_INTERNAL_DIR)) : undefined
    // Recovery owns the index → managed → user leases. Resolve it under the
    // migration barrier before freezing Local, never over an existing intent.
    const providerIntent = providers + '.pending'
    if (legacyProviders && !previous && hooks.recoverProviderSettings && await present(providerIntent)) {
      await regularIdentity(providerIntent)
      await hooks.recoverProviderSettings(binding.root)
    }
    const assertProviderReady = async () => {
      if (legacyProviders && await present(providerIntent)) throw new Error('Pending provider update conflicts with Windows snapshot')
    }
    await assertProviderReady()
    const before = legacyProviders ? await regularIdentity(providers) : undefined
    if (await present(path.dirname(history))) await assertUnlinkedDirectoryPath(path.dirname(history))
    await fs.mkdir(history, { recursive: true, mode: 0o700 })
    await assertUnlinkedDirectoryPath(history)
    await hooks.permissions.restrictStaging(history, signal)
    const { preserved, destinations } = await preservedSplitDesktopState(binding.root, history, files, previous)
    await assertProviderReady()
    if (pending) await checkFile(intent, pending.identity)
    else if (await splitReceiptState(history)) throw new Error('Windows snapshot receipt changed during import')
    if (await present(accepted)) throw new Error('Conflicting Windows snapshot receipts')
    const receipt = {
      ...previous, digest, transcripts, sessions: sessionDigest,
      ...(kind === 'split'
        ? { version: 2, provider: previous && previous.version !== 3 ? previous.provider : before!.digest }
        : { version: 3, origin: kind }),
      ...(Object.keys(preserved).length ? { preservedDesktopState: preserved } : {}),
    }
    const intentIdentity = pending && pending.receipt.version !== 1
      ? pending.identity
      : await writeTrackedJson(intent, receipt, pending?.identity ?? null)
    const verifyIntent = async () => {
      await assertProviderReady()
      await checkFile(intent, intentIdentity)
      if (await present(accepted)) throw new Error('Conflicting Windows snapshot receipts')
      signal.throwIfAborted()
    }
    await verifyIntent()
    const saved = path.join(history, 'local-providers.json')
    if ('provider' in receipt) await copyExclusive(providers, saved, receipt.provider, history, binding.root)
    await runMigrationBatches(files, async file => {
      await copyExclusive(path.join(shared, file.relative), path.join(snapshots, file.relative), file.identity.digest, history, binding.root)
    })
    const providerPath = path.join(INTERNAL_DIR, 'providers.json')
    const readProviders = async (file: string, digest: string) => {
      const value = await readManagedJson(file, digest)
      if (!upgrade) throw new Error('Windows snapshot validators required')
      const upgraded = upgrade(providerPath, value) as { providers: { id: string }[]; providerOrder: string[]; activeId: string | null }
      if (!storedObject(value) || !Array.isArray(value.providers) || upgraded.providers.length !== value.providers.length) {
        throw new Error('Unsupported saved provider in Windows snapshot')
      }
      return upgraded
    }
    const staged = path.join(history, 'providers-next.json')
    let next: FileIdentity | undefined
    if (legacyProviders && before && 'provider' in receipt) {
      const current = await readProviders(saved, receipt.provider)
      const older = await readProviders(path.join(snapshots, LEGACY_INTERNAL_DIR, 'providers.json'), legacyProviders.digest)
      const merged = mergeProviderIndexes(current, { ...older, activeId: current.activeId }, providerPath)
      await durableJson(staged, merged)
      next = await regularIdentity(staged)
      if (before.digest !== receipt.provider && before.digest !== next.digest) throw new Error('Local provider changed during Windows snapshot')
    }
    const copies = new Map<string, SplitFile>()
    const scheduled = path.join('db', 'scheduled-runs-v1.sqlite')
    const scheduledOwners = files.filter(file => file.relative.endsWith(path.sep + scheduled))
    if (scheduledOwners.length > 1) throw new Error('Conflicting Windows task history snapshots')
    const checkTaskSidecars = async () => {
      if (!scheduledOwners.length) return
      for (const suffix of sqliteSuffixes) {
        const target = path.join(binding.internalDir, scheduled + suffix)
        if (await present(target) && !files.some(file => file.relative === scheduledOwners[0]!.relative + suffix)) {
          throw new Error('Conflicting Windows task history sidecar')
        }
      }
    }
    await checkTaskSidecars()
    for (const file of selected) {
      const parts = file.relative.split(path.sep)
      const source = path.join(snapshots, file.relative)
      if (parts.length === 3 && parts[1] === 'db' && indexes.has(parts[2]!)) {
        await hooks.validateSQLite(source, copy => {
          if (parts[2] === 'index-v1.sqlite') return
          const database = new DatabaseSync(copy, { readOnly: true })
          try {
            const version = database.prepare('PRAGMA user_version').get()?.user_version
            const scheduled = parts[2] === 'scheduled-runs-v1.sqlite'
            const expected = scheduled ? 2 : parts[2] === 'search-index-v1.sqlite' ? 1 : 6
            if (version !== expected || (scheduled && schemaDigest(database.prepare(indexSchemaQuery).all()) !== scheduledSchema)) {
              throw new Error('Unsupported Windows index schema')
            }
          } finally { database.close() }
        })
      }
      // Projections rebuild from transcripts. Keep both original DB/WAL sets and
      // conflicting preferences in the private history, never splice databases.
      let destination: string
      if (parts[0] === 'projects' || parts.length === 1) destination = file.relative
      else if (scheduledOwners.length && sqliteSidecarBase(file.relative) === scheduledOwners[0]!.relative) destination = path.join(INTERNAL_DIR, ...parts.slice(1))
      else if (kind !== 'split' && (parts[0] === LEGACY_INTERNAL_DIR || parts[0] === INTERNAL_DIR) &&
        parts[1] !== 'db' && parts[1] !== 'diagnostics') {
        destination = path.join(INTERNAL_DIR, ...parts.slice(1))
      }
      else continue
      const target = path.join(binding.root, destination)
      if (historyOnly.has(destination) || Object.hasOwn(preserved, destination)) continue
      let ancestor = path.dirname(target)
      while (!await present(ancestor)) ancestor = path.dirname(ancestor)
      await assertUnlinkedDirectoryPath(ancestor)
      if (await present(target) && !(pending && (await inspectStorageCopyLink(history, target, file.identity.digest)).linked)) {
        const existing = await regularIdentity(target)
        if (existing.digest !== file.identity.digest) throw new Error('Conflicting saved Windows session or task history')
      }
      if (copies.has(target) && copies.get(target)!.identity.digest !== file.identity.digest) throw new Error('Conflicting saved Windows session or task history')
      copies.set(target, file)
    }
    const publications = [...copies.entries()]
    await runMigrationBatches(sessions, async file => {
      await copyExclusive(path.join(shared, file.relative), path.join(snapshots, file.relative), file.identity.digest, history, binding.root, true)
    })
    if (next) await hooks.permissions.preserve([{ source: providers, target: staged }], signal)
    await held.check()
    await verifySource()
    await checkTaskSidecars()
    await verifyIntent()
    await runMigrationBatches(publications, async ([target, file]) => {
      signal.throwIfAborted()
      await checkFile(path.join(shared, file.relative), file.identity)
      const identity = await copyExclusive(path.join(snapshots, file.relative), target, file.identity.digest, history, binding.root, true)
      destinations.set(target, identity)
    })
    await held.check()
    if (next) await checkFile(staged, next)
    await verifyIntent()
    if (before) await checkFile(providers, before)
    held.assertHeld?.()
    signal.throwIfAborted()
    if (before && next) {
      if (before.digest !== next.digest) await fs.rename(staged, providers)
      else await fs.unlink(staged)
    }
    // Pin published files before checking them. The final source enumeration
    // can take long enough for an older writer to replace a verified target.
    const published = [...destinations.keys()]
    if (next) published.push(providers)
    await held.check(published.length ? published : undefined)
    await runMigrationBatches([...destinations], ([target, identity]) => checkFile(target, identity))
    await verifySource()
    await checkTaskSidecars()
    if (before && next) await checkFile(providers, before.digest === next.digest ? before : next)
    await verifyIntent()
    held.assertHeld?.()
    signal.throwIfAborted()
    await fs.rename(intent, accepted)
    await syncDirectory(history)
    if (kind === 'custom') await ensureEchoFlowConfigRoot(binding.root, binding)
    return ready
  } finally {
    try { await snapshot?.release() } finally { await release() }
  }
}

export async function migrateStartupStorage(input: StorageMigrationInput): Promise<StorageMigrationResult> {
  const split = await windowsSnapshotKind(input)
  const { binding, hooks, sources } = input
  const sharedLegacy = path.join(homedir(), '.claude', LEGACY_INTERNAL_DIR)
  const isSharedLegacy = (source: StorageMigrationSource) =>
    legacyInternalScope(source) && path.relative(sharedLegacy, source.directory) === ''
  if (hooks.hasIndependentWindowsInstall && sources.some(isSharedLegacy) && await hooks.hasIndependentWindowsInstall()) {
    if (await splitReceiptState(splitHistory(binding))) {
      if (!split) throw new Error('Windows legacy storage changed after snapshot')
    } else {
      // The split importer needs both namespaces as one snapshot. Never turn
      // the remaining index or desktop state into a destructive move.
      const remaining = split ? [] : sources.filter(source => !isSharedLegacy(source))
      if (!remaining.length) return { state: 'ready', issues: [] }
      input = { ...input, sources: remaining }
    }
  }
  if (split) return importWindowsSplitProfile(input, split)
  await prepareStorageMigration(input)
  return executeStorageMigration(input)
}

export async function prepareStorageMigration(input: Omit<StorageMigrationInput, 'hooks'>): Promise<StorageMigrationPlan> {
  const { binding, sources } = input
  for (const source of sources) assertSourceScope(source, binding)
  assertImTransactionScope(sources)
  if (binding.internalDir !== path.join(binding.root, 'echoflow-code') || !path.isAbsolute(binding.root) || path.resolve(binding.root) !== binding.root) throw new Error('Invalid storage binding')
  await recoverIndexInspection(binding)
  let ancestor = binding.root
  while (!await present(ancestor)) ancestor = path.dirname(ancestor)
  await assertUnlinkedDirectoryPath(ancestor)
  const targetIdentity = await present(binding.root) ? await migrationDirectoryIdentity(binding.root) : undefined
  if (targetIdentity && (await fs.readdir(binding.root)).length) await ownership(binding.root, binding)
  const plan: StorageMigrationPlan = { binding, sources, sourceIdentities: [], targetIdentity, files: 0, bytes: 0 }
  for await (const collected of collectMigrationSources(binding, sources, false)) {
    if (collected.snapshot.layout !== 'indexed-sessions') plan.sourceIdentities.push(collected.snapshot.identity)
    plan.files += collected.files.length
    plan.bytes += collected.files.reduce((sum, file) => sum + file.identity.size, 0)
  }
  const disk = await fs.statfs(ancestor)
  // Originals, staged transformations and target preimages all live in R.
  if (disk.bavail * disk.bsize < plan.bytes * 3) throw new Error('Not enough free space in the target directory')
  return plan
}

export async function readConsumedStorageControls(binding: StorageBinding, sources: readonly StorageMigrationSource[] = []): Promise<{ directory: string; name: typeof legacyControlNames[number]; digest: string }[]> {
  const controls: { directory: string; name: typeof legacyControlNames[number]; digest: string }[] = []
  const importing = sources.some(source => source.directory === binding.root && isCompleteSource(source) && !source.archive)
  for (const journal of await readJournals(binding, undefined, importing ? 'import-source' : 'active')) {
    for (const entry of journal.entries) {
      const source = journal.sources[entry.source]!
      if (source.destination || !legacyControlNames.includes(entry.relative as typeof legacyControlNames[number])) continue
      if (entry.destination !== destinationFor(source, entry.relative)) throw new Error('Invalid consumed legacy control destination')
      controls.push({ directory: source.directory, name: entry.relative as typeof legacyControlNames[number], digest: entry.original.digest })
    }
  }
  return controls
}

// v0.8.0 retired the published legacy internal subtree without selecting its indexed
// transcripts. Only the exact shared layout and its signed-off backup qualify.
function completedSessionIndex(journal: StorageJournal, owner = journal, moved?: MovedSessionFile) {
  if (journal.phase !== 'completed' || journal.state !== 'ready' || journal.sessionIndexChecked ||
    journal.sources.some(source => source.layout === 'indexed-sessions')) return
  const shared = path.join(homedir(), '.claude')
  const index = journal.sources.findIndex(source => source.directory === path.join(shared, LEGACY_INTERNAL_DIR) &&
    legacyInternalScope(source) && !source.archive && !source.layout && !source.controls)
  if (index < 0 || journal.sources.some(source => source.directory === path.join(shared, INTERNAL_DIR))) return
  const entries = journal.entries.filter(entry => entry.source === index)
  const names = new Set(entries.map(entry => entry.relative))
  if (!names.has(path.join('db', 'index-v1.sqlite')) || !names.has(path.join('db', 'search-index-v1.sqlite')) ||
    !names.has(path.join('diagnostics', 'electron-host.log'))) return
  const diagnostics = ['electron-host.log', 'diagnostics.jsonl', 'runtime-errors.log']
  if (entries.some(({ relative }) => relative !== 'public-access-devices.json' &&
    !(path.dirname(relative) === 'diagnostics' && diagnostics.includes(path.basename(relative))) &&
    !(path.dirname(relative) === 'db' && /^(?:index|search-index|scheduled-runs)-v1\.sqlite(?:-wal|-shm)?$/.test(path.basename(relative))))) return
  return { journal: owner, parent: journal, index, entries, shared, moved }
}

type SessionIndexEvidence = NonNullable<ReturnType<typeof completedSessionIndex>>
type MovedSessionFile = (relative: string, original?: FileIdentity) => { file: string; identity: FileIdentity }

const sessionDeletionName = 'deleted-sessions-v1.json'

function sessionDeletionKey(sessionId: string): string {
  return createHash('sha256').update(sessionId.toLowerCase()).digest('hex')
}

async function readSessionDeletions(file: string, expected?: FileIdentity) {
  if (expected) await checkFile(file, expected)
  const identity = expected ?? (await present(file) ? await regularIdentity(file) : null)
  const keys = identity ? await readManagedJson(file, identity.digest) : []
  if (!Array.isArray(keys) || !keys.every(key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key))) {
    throw new Error('Invalid session deletion record')
  }
  return { file, identity, keys: new Set<string>(keys) }
}

async function removeSessionDeletions(file: string, identity: FileIdentity) {
  await checkFile(file, identity)
  await fs.unlink(file)
  await syncDirectory(path.dirname(file))
}

// The archive lock serializes explicit deletes across processes. Save the
// exclusion before unlink, and undo only this addition if deletion fails.
export async function reservePendingSessionDeletion(root: string, sessionId: string) {
  const writer = [...pendingSessionWriters].find(item => item.root === root)
  if (!writer) return
  await assertMigrationDirectory(writer.directory, writer.identity)
  const { file, identity, keys } = await readSessionDeletions(path.join(writer.directory, sessionDeletionName))
  const key = sessionDeletionKey(sessionId)
  if (keys.has(key)) return
  const receipt = await writeTrackedJson(file, [...keys, key], identity)
  return async () => {
    if (identity) await writeTrackedJson(file, [...keys], receipt)
    else await removeSessionDeletions(file, receipt)
  }
}

function sameReceiptDirectory(actual: MigrationDirectoryIdentity, expected: MigrationDirectoryIdentity) {
  return actual.canonical === expected.canonical && actual.dev === expected.dev && actual.ino === expected.ino
}

// A path is only a discovery hint. Ordinary profiles keep opaque history even
// if some unrelated archived journal is missing or unreadable.
function mayCarrySessionIndex({ relative }: { relative: string }) {
  // Discover by the transaction itself, even when both index backups are missing.
  return path.basename(relative) === journalName &&
    path.dirname(path.dirname(relative)) === path.join(INTERNAL_DIR, 'migrations') &&
    uuidPattern.test(path.basename(path.dirname(relative)))
}

// Follow only former active transactions carried by completed, owned profile moves.
// A loose migration-history tree, selective import or archive never grants authority.
async function sessionIndexHistory(binding: StorageBinding, journals: StorageJournal[], digest?: string) {
  let damaged: unknown
  const receipts: StorageJournal[] = []
  const exclusions = new Set<string>()
  const parents: SessionIndexEvidence[] = []
  const transactions = path.join(INTERNAL_DIR, 'migrations')
  async function visit(journal: StorageJournal, owner: StorageJournal, moved?: MovedSessionFile) {
    if (journal.phase !== 'completed' || journal.state !== 'ready') return
    receipts.push(journal)
    const evidence = completedSessionIndex(journal, owner, moved)
    if (evidence) parents.push(evidence)
    for (const [index, source] of journal.sources.entries()) {
      if (source.archive || !isCompleteSource(source)) continue
      const entries = journal.entries.filter(entry => entry.source === index)
      // A completed child depends only on its own ancestry. Earlier moves
      // retain the exact former journal under their transaction's sources/.
      const required = digest && new Set(entries.filter(entry => entry.original.digest === digest)
        .map(entry => entry.relative.split(path.sep)[2]))
      const directories = source.directories.filter(({ relative }) => path.dirname(relative) === transactions &&
        uuidPattern.test(path.basename(relative)) && (!required || required.has(path.basename(relative))))
      if (!directories.length) continue
      const files = new Map(entries.map(entry => [entry.relative, entry]))
      if (!source.handoff || !files.get('app.json')?.cleaned || source.identity.canonical !== source.directory) {
        damaged = new Error('Unproven previous storage root')
        continue
      }
      // Across repeated moves the next source must be the exact file published
      // by this move. Never search by basename, transaction ID or digest alone.
      const published: MovedSessionFile = (relative, original) => {
        const entry = files.get(relative)
        if (!entry?.cleaned || !entry.published || entry.published.digest !== entry.original.digest ||
          entry.destination !== destinationFor(source, relative) || (original && !sameFile(original, entry.original))) {
          throw new Error(`Unverified moved storage file: ${relative}`)
        }
        return moved ? moved(entry.destination, entry.published) : { file: path.join(binding.root, entry.destination), identity: entry.published }
      }
      const previous = resolveStorageBinding({ env: {}, roots: [source.directory] })
      for (const directory of directories) {
        try {
          const id = path.basename(directory.relative)
          const { file, identity } = published(path.join(directory.relative, journalName))
          await checkFile(file, identity)
          const receipt = parseStorageJournal(await readManagedJson(file, identity.digest), previous, id)
          if (receipt.phase !== 'completed' || receipt.state !== 'ready' ||
            !sameReceiptDirectory(receipt.rootIdentity, source.identity) ||
            directory.identity.canonical !== transactionPath(previous, id) ||
            !sameReceiptDirectory(receipt.transactionIdentity, directory.identity)) {
            throw new Error(`Unverified previous storage transaction: ${id}`)
          }
          journalFiles.set(receipt, identity)
          await visit(receipt, owner, published)
          // A signed deletion must survive every hop, even if its final copy
          // disappears. A loose file alone cannot establish an exclusion.
          const relative = path.join(directory.relative, sessionDeletionName)
          if (!digest && (files.has(relative) || await present(path.join(path.dirname(file), sessionDeletionName)))) {
            const record = published(relative)
            const { keys } = await readSessionDeletions(record.file, record.identity)
            for (const key of keys) exclusions.add(key)
          }
        } catch (error) {
          // Never authorize a copy when a possible deletion claim is unreadable.
          damaged = error
        }
      }
    }
  }
  for (const journal of journals) await visit(journal, journal)
  return { receipts, parents, damaged, exclusions }
}

async function sessionIndexParent(binding: StorageBinding, journals: StorageJournal[], digest: string): Promise<SessionIndexEvidence> {
  const parent = journals.find(item => journalIdentity(item).digest === digest)
  if (parent) {
    const evidence = completedSessionIndex(parent)
    if (evidence) return evidence
  } else {
    const { parents, damaged } = await sessionIndexHistory(binding, journals, digest)
    if (damaged) throw damaged
    const matches = parents.filter(item => journalIdentity(item.parent).digest === digest)
    if (matches.length === 1) return matches[0]!
  }
  throw new Error('Missing original session index receipt')
}

async function pendingSessionIndex(binding: StorageBinding, journals: StorageJournal[]) {
  const finished = (journal: StorageJournal) => journal.sessionIndexFrom || journal.sessionIndexChecked ||
    journal.sources.some(source => source.layout === 'indexed-sessions')
  if (journals.some(journal => journal.phase !== 'completed' || journal.state !== 'ready' || finished(journal))) return
  if (!journals.some(journal => completedSessionIndex(journal) || journal.entries.some(mayCarrySessionIndex))) return
  const { receipts, parents, damaged, exclusions } = await sessionIndexHistory(binding, journals)
  if (!parents.length || receipts.some(finished)) return
  if (damaged) throw damaged
  if (parents.length > 1) throw new Error('Ambiguous original session index receipts')
  return { evidence: parents[0]!, receipts, exclusions }
}

// Desktop preview checks retained bytes before handoff. Only the destination
// may inspect a private SQLite copy and initiate the session-only transaction.
async function preflightMovingSessionIndex(binding: StorageBinding) {
  try {
    const journals = await readJournals(binding, undefined, 'import-source')
    if (journals.some(item => item.phase !== 'completed' || item.state !== 'ready')) throw new Error('Incomplete previous storage migration')
    const pending = await pendingSessionIndex(binding, journals)
    if (pending) {
      await retainedIndexFiles(binding, pending.evidence)
      await readSessionDeletions(path.join(transactionPath(binding, pending.evidence.journal.id), sessionDeletionName))
    }
  } catch (error) {
    throw new Error(`Restore the original migration receipts and backups in ${transactionHome(binding)}, then retry: ${issue(error)}`)
  }
}

async function retainedIndexFiles(binding: StorageBinding, evidence: SessionIndexEvidence) {
  const { parent, index, entries, moved } = evidence
  if (moved && await present(parent.sources[index]!.directory)) throw new Error('Retired session index source was recreated')
  const relativeTransaction = path.join(INTERNAL_DIR, 'migrations', parent.id)
  const archived = moved?.(path.join(relativeTransaction, journalName))
  const transaction = archived ? path.dirname(archived.file) : transactionPath(binding, parent.id)
  const backup = path.join(transaction, 'sources', String(index))
  const files: SplitFile[] = []
  for (const entry of entries) {
    const { relative, original } = entry
    if (!entry.cleaned || entry.published?.digest !== original.digest ||
      entry.destination !== destinationFor(parent.sources[index]!, relative)) throw new Error('Incomplete legacy session index receipt')
    const expected = moved?.(path.join(relativeTransaction, 'sources', String(index), relative))
    const file = path.join(backup, relative)
    const identity = await regularIdentity(file)
    if (identity.digest !== original.digest || (expected && (file !== expected.file || !sameFile(identity, expected.identity)))) {
      throw new Error(`Source backup changed: ${relative}`)
    }
    files.push({ relative, identity })
  }
  return { files, directory: path.join(backup, 'db'), archived }
}

async function retainedSessionIndex(binding: StorageBinding, evidence: SessionIndexEvidence) {
  const { journal, shared } = evidence
  const { files, directory, archived } = await retainedIndexFiles(binding, evidence)
  const indexed = new Map<string, SplitTranscriptIndex>()
  await assertLegacyIndex(directory, binding, publishedIndex(files, 'search-index-v1.sqlite'))
  await assertLegacyIndex(directory, binding, publishedIndex(files, 'index-v1.sqlite'), database =>
    addIndexedSessions(database, shared, indexed, true))
  if (archived) await checkFile(archived.file, archived.identity)
  await checkFile(path.join(transactionPath(binding, journal.id), journalName), journalIdentity(journal))
  // Delete and clear address a session by ID across projects. Never choose a
  // winner between two indexed paths, even if only one still has a file.
  const firstById = new Map<string, string>()
  for (const relative of indexed.keys()) {
    const id = path.basename(relative, '.jsonl').toLowerCase()
    const first = firstById.get(id)
    if (first) {
      indexed.delete(first)
      indexed.delete(relative)
    } else firstById.set(id, relative)
  }
  return indexed
}

// A deleted transcript can leave its subagents in a different project. Check
// both names in one shallow pass, without traversing the session directories.
async function occupiedSessionIds(root: string, signal?: AbortSignal, recovery?: StorageJournal) {
  const occupied = new Set<string>()
  const projects = path.join(root, 'projects')
  if (!await present(projects)) return occupied
  await assertUnlinkedDirectoryPath(projects)
  // A retry may already have linked a staged transcript. Only exempt exact
  // paths covered by this transaction's file or directory identity checks.
  const owned = new Set<string>()
  for (const entry of recovery?.entries ?? []) {
    if (entry.publicationIntent || entry.published) owned.add(entry.destination)
  }
  for (const directory of recovery?.directories ?? []) {
    if (directory.created) owned.add(directory.relative)
  }
  for (const project of await fs.readdir(projects, { withFileTypes: true })) {
    signal?.throwIfAborted()
    if (project.isSymbolicLink()) throw new Error('Cannot recover sessions from a linked project')
    if (!project.isDirectory()) continue
    for (const entry of await fs.readdir(path.join(projects, project.name), { withFileTypes: true })) {
      const name = entry.name.toLowerCase()
      const transcript = name.endsWith('.jsonl')
      if (transcript && !entry.isFile()) throw new Error('Cannot recover sessions from a non-file transcript')
      if (!transcript && !entry.isDirectory()) continue
      const id = path.basename(name, '.jsonl')
      if (uuidPattern.test(id) && !owned.has(path.join('projects', project.name, entry.name))) occupied.add(id)
    }
  }
  return occupied
}

async function recoverRetainedSessions(binding: StorageBinding, hooks: StorageMigrationHooks, lock: ProcessLease,
  pending: NonNullable<Awaited<ReturnType<typeof pendingSessionIndex>>>): Promise<StorageMigrationResult> {
  const { evidence, receipts, exclusions } = pending
  const { journal, shared } = evidence
  let retained: CollectedSource | undefined
  let deleted: Awaited<ReturnType<typeof readSessionDeletions>>
  try {
    if (await splitReceiptState(splitHistory(binding)) || await present(path.join(shared, 'app.json'))) return resultOf(journal)
    const indexed = await retainedSessionIndex(binding, evidence)
    deleted = await readSessionDeletions(path.join(transactionPath(binding, journal.id), sessionDeletionName))
    for (const key of deleted.keys) exclusions.add(key)
    // A complete profile could have imported the same session in this or
    // another transaction. A missing destination can be an intentional deletion.
    const claimed = indexed.size ? await occupiedSessionIds(binding.root, hooks.signal) : new Set<string>()
    for (const previous of receipts) {
      for (const { destination } of previous.entries) {
        const [root, , name] = destination.split(path.sep)
        if (root?.toLowerCase() === 'projects' && name) claimed.add(name.toLowerCase().replace(/\.jsonl$/, ''))
      }
    }
    if (indexed.size) {
      for (const relative of indexed.keys()) {
        const id = path.basename(relative, '.jsonl').toLowerCase()
        if (claimed.has(id) || (exclusions.size > 0 && exclusions.has(sessionDeletionKey(id))) ||
          await present(path.join(binding.root, relative.slice(0, -'.jsonl'.length)))) indexed.delete(relative)
      }
    }
    retained = await collectIndexedSessions(binding, shared, indexed, true)
    if (retained) {
      if (await hooks.hasIndependentWindowsInstall?.()) return resultOf(journal)
      await hooks.assertQuiescent([binding.root, shared])
      await assertMigrationDirectory(shared, retained.snapshot.identity)
      for (const file of retained.files) await checkFile(path.join(shared, file.relative), file.identity)
    }
  } catch (error) {
    // The old transaction already completed. Unavailable or changed shared
    // data cannot authorize a new import, or revoke an existing profile.
    hooks.signal?.throwIfAborted()
    // Collection can lose the shared root before it returns a snapshot.
    // Missing receipts, backups and deletion records still fail closed.
    const cause = error as NodeJS.ErrnoException
    const missingShared = cause?.code === 'ENOENT' && cause.path === shared
    if (evidence.moved && !retained && !missingShared) throw error
    return { ...resultOf(journal), issues: [issue(error)] }
  }
  await lock.assertHeld()
  await checkFile(path.join(transactionPath(binding, journal.id), journalName), journalIdentity(journal))
  const result = await startStorageTransaction({ binding, hooks, sources: [] }, lock, { parent: journalIdentity(evidence.parent).digest, retained })
  // The durable child journal fixes the selection, including an empty one.
  if (deleted.identity && (result.state === 'ready' || result.state === 'validation-required')) {
    try {
      await lock.assertHeld()
      await removeSessionDeletions(deleted.file, deleted.identity)
    } catch (error) { result.issues.push(issue(error)) }
  }
  return result
}

/** Only ordinary desktop startup may initiate this optional copy. */
export async function recoverDesktopSessionIndex(binding: StorageBinding, hooks: StorageMigrationHooks): Promise<StorageMigrationResult> {
  let lock: ProcessLease
  try {
    lock = await lockStorageMigration(binding)
  } catch (error) {
    // Existing writers defer the copy. Admission still checks all active transactions.
    if (issue(error) === 'Active storage writer; close it before migration') return { state: 'ready', issues: [issue(error)] }
    throw error
  }
  try {
    const journals = await readJournals(binding)
    for (const journal of journals) {
      if (journal.state !== 'ready') return resultOf(journal)
      await assertNoFork(journal)
    }
    const pending = await pendingSessionIndex(binding, journals)
    if (pending) return await recoverRetainedSessions(binding, hooks, lock, pending)
    return { state: 'ready', issues: [] }
  } finally { await lock.release() }
}

export async function readStorageMigrationStatus(binding: StorageBinding): Promise<(StorageMigrationResult & {
  sources: string[]; files: number; bytes: number; handoff: boolean; legacySelection?: true; sessionIndexPending?: true
}) | null> {
  const journals = await readJournals(binding)
  const journal = journals.find(item => item.state !== 'ready') ?? journals.at(-1)
  return journal ? {
    ...resultOf(journal),
    sources: journal.sources.map(source => source.directory),
    files: journal.entries.length,
    bytes: journal.entries.reduce((sum, entry) => sum + entry.original.size, 0),
    handoff: journal.sources.some(source => source.handoff && !source.handoff.import),
    ...(journal.legacySelection ? { legacySelection: true as const } : {}),
    ...(await pendingSessionIndex(binding, journals) ? { sessionIndexPending: true as const } : {}),
  } : null
}

export async function executeStorageMigration(input: StorageMigrationInput): Promise<StorageMigrationResult> {
  const { binding } = input
  let lock: ProcessLease | undefined
  try {
    assertImTransactionScope(input.sources)
    lock = await lockStorageMigration(binding)
    // Snapshot recovery owns the retained originals, including the historical
    // namespace inside a custom root. A retry must not retire those directories.
    const shared = path.join(homedir(), '.claude')
    if (input.sources.some(source =>
      (source.markerRoot === shared && (legacyInternalScope(source) || source.layout === 'desktop-state')) ||
      (source.markerRoot === binding.root && legacyInternalScope(source) && path.basename(source.directory) === LEGACY_INTERNAL_DIR))) {
      if (await splitReceiptState(splitHistory(binding))) {
        throw new Error('Windows legacy storage changed after snapshot')
      }
    }
    const previous = await readJournals(binding)
    for (const existing of previous) {
      if (existing.state !== 'ready') return resultOf(existing)
      await assertNoFork(existing)
    }
    return await startStorageTransaction(input, lock)
  } catch (error) {
    return { state: 'blocked', issues: [issue(error)] }
  } finally { await lock?.release() }
}

async function startStorageTransaction(input: StorageMigrationInput, lock: ProcessLease,
  recovery?: { parent: string; retained?: CollectedSource }): Promise<StorageMigrationResult> {
  const { binding, hooks } = input
  let journal: StorageJournal | undefined
  try {
    const whatsapp = await whatsappTransaction(binding, input.sources)
    if (!recovery) await hooks.assertQuiescent([binding.root, ...input.sources.map(source => source.directory)])
    await lock.assertHeld()
    const collected: AsyncIterable<CollectedSource> | CollectedSource[] = recovery
      ? recovery.retained ? [recovery.retained] : []
      : collectMigrationSources(binding, input.sources, true)
    let sessionIndexChecked = false
    const sources: SourceSnapshot[] = []
    const entries: ImportEntry[] = []
    const globalConfigDestination = `.claude${fileSuffixForOauthConfig()}.json`
    for await (const { snapshot: source, files, indexed } of collected) {
      if (indexed) sessionIndexChecked = true
      if (source.layout && !files.length) continue
      const signature = (item: SourceSnapshot): string => `${item.identity.canonical}:${item.layout ?? 'profile'}:${item.approval ?? ''}`
      if (sources.some(existing => signature(existing) === signature(source))) continue
      // Fixed projections may share a parent, but never select the same file twice.
      if (sources.some(existing => !existing.layout && !source.layout &&
        (isWithin(existing.directory, source.directory) || isWithin(source.directory, existing.directory)))) throw new Error('Overlapping migration sources')
      if (entries.some(entry => files.some(file => path.join(sources[entry.source]!.directory, entry.relative) === path.join(source.directory, file.relative)))) throw new Error('Overlapping migration files')
      const index = sources.length
      sources.push(source)
      for (const file of files) {
        const destination = destinationFor(source, file.relative, globalConfigDestination)
        if (isWithin(transactionHome(binding), path.join(binding.root, destination)) || isWithin(approvalHome(binding), path.join(binding.root, destination))) throw new Error('Reserved active transaction destination')
        const target = path.join(binding.root, destination)
        const baseline = await present(target) ? await regularIdentity(target) : null
        if (recovery && baseline) throw new Error(`Target appeared before session recovery: ${destination}`)
        if (source.layout === 'indexed-sessions' && baseline && baseline.digest !== file.identity.digest) {
          throw new Error(`Conflicting saved session (originals retained): ${destination}`)
        }
        if (source.approvalCategory && baseline && baseline.digest !== file.identity.digest) {
          throw new Error(`Conflicting IM storage file (originals retained): ${destination}`)
        }
        entries.push({ source: index, relative: file.relative, destination, original: file.identity, baseline })
      }
    }
    if (whatsapp && input.legacySelection) throw new Error('Invalid WhatsApp transaction scope')
    if (input.legacySelection && !binding.location) throw new Error('Missing location database for legacy storage selection')
    legacySelectionEntry({ legacySelection: input.legacySelection, sources, entries })
    if (!sources.length && !recovery) return { state: 'ready', issues: [] }
    if (whatsapp) {
      // Validate the stopped account before the journal takes ownership of its approval.
      const account = whatsapp.whatsapp!
      const config = await readWhatsAppAdoptionConfig(account.config, account.configIdentity)
      const { validateWhatsAppAuthDirectory } = await import('../../adapters/whatsapp/storageAdoption.js')
      await validateWhatsAppAuthDirectory(account.directory, config.jid, { readOnly: true })
      await assertWhatsAppTarget(path.join(binding.root, account.destination), whatsapp.files.filter(file => path.dirname(file.source) === account.directory))
      await assertWhatsAppSource(whatsapp, whatsapp.files)
    }
    hooks.signal?.throwIfAborted()
    await lock.assertHeld()
    const id = randomUUID()
    const transaction = transactionPath(binding, id)
    const pending = path.join(transactionHome(binding), `.pending-${id}`)
    await fs.mkdir(pending, { mode: 0o700 })
    const identity = await migrationDirectoryIdentity(pending)
    const initial: StorageJournal = { version: 2, id, root: binding.root, rootIdentity: await migrationDirectoryIdentity(binding.root),
      transactionIdentity: { ...identity, canonical: path.join(path.dirname(identity.canonical), id) }, globalConfigDestination,
      ...(input.legacySelection ? { legacySelection: input.legacySelection } : {}),
      ...(recovery ? { sessionIndexFrom: recovery.parent } : {}),
      ...(sessionIndexChecked ? { sessionIndexChecked: true } : {}),
      state: sources.length ? 'blocked' : 'ready', phase: sources.length ? 'copying' : 'completed', sources, entries, directories: [], issues: [] }
    journalFiles.set(initial, await writeTrackedJson(path.join(pending, journalName), initial, null))
    await assertMigrationDirectory(pending, identity)
    await assertMigrationDirectory(binding.root, initial.rootIdentity)
    if (await present(transaction)) throw new Error('Storage transaction already exists')
    hooks.signal?.throwIfAborted()
    await fs.rename(pending, transaction)
    await syncDirectory(transactionHome(binding))
    await assertMigrationDirectory(transaction, initial.transactionIdentity)
    if (!sources.length) return resultOf(initial)
    journal = initial
    return await advanceTransaction(binding, journal, hooks, lock)
  } catch (error) {
    if (journal) {
      await lock.assertHeld()
      return await blockTransaction(binding, journal, error)
    }
    return { state: 'blocked', issues: [issue(error)] }
  }
}

function stagedFile(binding: StorageBinding, journal: StorageJournal, entry: ImportEntry): string {
  if (!journal.attempt) throw new Error('Missing storage staging receipt')
  const relative = journal.archiveFiles && archiveDestinations.includes(entry.destination)
    ? path.join('archive-inputs', String(entry.source), entry.relative)
    : path.join(String(entry.source), entry.destination)
  return path.join(transactionPath(binding, journal.id), 'staged', journal.attempt, relative)
}

function mergeObject(a: unknown, b: unknown, label: string): unknown {
  if (JSON.stringify(a) === JSON.stringify(b)) return a
  if (!storedObject(a) || !storedObject(b)) throw new Error(`Conflicting storage entity (originals retained): ${label}`)
  const output: Record<string, unknown> = { ...a }
  for (const [key, value] of Object.entries(b)) {
    // Define own properties: legacy JSON may legally contain __proto__.
    Object.defineProperty(output, key, { value: Object.hasOwn(a, key) ? mergeObject(a[key], value, `${label}.${key}`) : value, enumerable: true, writable: true, configurable: true })
  }
  return output
}

async function assertPendingPreimages(binding: StorageBinding, journal: StorageJournal): Promise<void> {
  const before = path.join(transactionPath(binding, journal.id), 'target-before')
  if (journal.relocation?.baseline) {
    const file = path.join(before, relocationDestination)
    await regularIdentity(file)
    await readRelocationRecord(file, journal.relocation.baseline.digest)
  }
  // Multiple source namespaces can share one publication and one preimage.
  for (const destination of archiveDestinations) {
    const entries = journal.entries.filter(entry => entry.destination === destination)
    const entry = entries.find(item => item.publicationIntent) ?? entries[0] ??
      journal.archiveFiles?.find(item => item.destination === destination)
    if (!entry?.baseline) continue
    const file = path.join(entry.publicationIntent ? before : binding.root, destination)
    await regularIdentity(file)
    const value = await readManagedJson(file, entry.baseline.digest)
    if (destination === archiveStateDestination) migrateArchiveState(value)
    else parseSessionArchiveMarker(value)
  }
}

async function assertIndexedSessionSources(binding: StorageBinding, journal: StorageJournal, signal?: AbortSignal): Promise<void> {
  for (const [index, source] of journal.sources.entries()) {
    if (source.layout !== 'indexed-sessions') continue
    await assertMigrationDirectory(source.directory, source.identity)
    const entries = journal.entries.filter(entry => entry.source === index)
    const paths = entries.map(entry => entry.relative).filter(splitTranscript)
    let current: SplitFile[]
    if (journal.sessionIndexFrom) {
      const parent = await sessionIndexParent(binding, await readJournals(binding), journal.sessionIndexFrom)
      const indexed = await retainedSessionIndex(binding, parent)
      const selected = new Map<string, SplitTranscriptIndex>()
      for (const relative of paths) {
        const row = indexed.get(relative)
        if (!row) throw new Error('Recovered session missing from original index')
        selected.set(relative, row)
      }
      current = await publishedSessionFiles(source.directory, selected)
      const occupied = await occupiedSessionIds(binding.root, signal, journal)
      signal?.throwIfAborted()
      const conflict = paths.find(relative => occupied.has(path.basename(relative, '.jsonl').toLowerCase()))
      if (conflict) throw new Error(`Conflicting recovered session (originals retained): ${conflict}`)
    } else {
      current = await indexedSessionFiles(source.directory, paths)
    }
    if (current.length !== entries.length || current.some(({ relative, identity }, i) =>
      relative !== entries[i]!.relative || !sameFile(identity, entries[i]!.original))) {
      throw new Error('Indexed session files changed before acceptance')
    }
  }
}

async function assertMigrationInputs(binding: StorageBinding, journal: StorageJournal): Promise<void> {
  const cohorts = new Map<string, string>()
  const transaction = transactionPath(binding, journal.id)
  if (journal.phase !== 'copying') await assertPendingPreimages(binding, journal)
  for (const entry of journal.entries) {
    if (historicalMaterial(entry.destination)) continue
    const backup = path.join(transaction, 'sources', String(entry.source), entry.relative)
    if ((await regularIdentity(backup)).digest !== entry.original.digest) throw new Error(`Source backup changed: ${entry.relative}`)
    // Older pending transactions may have accepted lossy JSON reads. Check
    // their originals before publishing or accepting, including BOM-only edits.
    if (entry.destination === deviceStoreDestination || mergedDestinations.has(entry.destination)) {
      await checkFile(path.join(journal.sources[entry.source]!.directory, entry.relative), entry.original)
    }
    if (entry.destination === deviceStoreDestination) {
      await assertDeviceStore(backup, entry.original.digest)
    } else if (entry.destination === relocationDestination && journal.relocation) {
      await readRelocationRecord(backup, entry.original.digest)
    } else if (archiveDestinations.includes(entry.destination) && journal.phase !== 'copying') {
      const value = await readManagedJson(backup, entry.original.digest)
      if (entry.destination === archiveStateDestination) migrateArchiveState(value)
      else parseSessionArchiveMarker(value)
    } else if (entry.destination === 'app.json' || legacyDesktopStateNames.some(name => name === entry.destination)) {
      const source = journal.sources[entry.source]!
      await checkFile(path.join(source.directory, entry.relative), entry.original)
      if (entry.destination === 'app.json') {
        upgradeEchoFlowOwnershipMarker(await readManagedJson(backup, entry.original.digest), source.directory)
        if (entry.baseline && entry.publicationIntent) {
          const previous = path.join(transaction, 'target-before', entry.destination)
          await regularIdentity(previous)
          upgradeEchoFlowOwnershipMarker(await readManagedJson(previous, entry.baseline.digest), binding.root, binding)
        }
      } else await assertLegacyDesktopState(backup, entry.original.digest, source.layout === 'desktop-state')
    }
    if (!await isSQLiteFile(backup) && !(journal.sources[entry.source]!.layout && indexes.has(entry.relative))) continue
    const members = sqliteSuffixes.map(suffix => journal.entries.find(other => other.source === entry.source && other.relative === entry.relative + suffix))
    const shape = JSON.stringify(members.map(member => member?.original.digest ?? null))
    const key = process.platform === 'win32' ? entry.destination.toLowerCase() : entry.destination
    const conflict = () => new Error(`Conflicting storage database snapshot (originals retained): ${entry.destination}`)
    if (cohorts.has(key) && cohorts.get(key) !== shape) throw conflict()
    cohorts.set(key, shape)
    const targets = await Promise.all(sqliteSuffixes.map(suffix => present(path.join(binding.root, entry.destination + suffix))))
    for (const [index, suffix] of sqliteSuffixes.entries()) {
      const member = members[index]
      const sourceFile = path.join(journal.sources[entry.source]!.directory, entry.relative + suffix)
      if (!!member !== await present(sourceFile)) throw new Error(`Source SQLite snapshot changed: ${entry.relative}`)
      if (targets[index]) {
        if (!member) throw conflict()
        // Interrupted publication can leave staging linked to the target until recovery.
        const target = path.join(binding.root, entry.destination + suffix)
        await assertUnlinkedDirectoryPath(path.dirname(target))
        const stat = await fs.lstat(target)
        if (!stat.isFile() || await hashFile(target) !== member.stagedDigest) throw conflict()
      } else if (member && (journal.phase === 'validating' || (journal.phase === 'copying' && targets.some(Boolean)))) throw conflict()
    }
  }
}

function archiveStageFile(binding: StorageBinding, journal: StorageJournal, destination: string): string {
  if (!journal.attempt) throw new Error('Missing storage staging receipt')
  return path.join(transactionPath(binding, journal.id), 'staged', journal.attempt, path.basename(destination))
}

async function prepareMergedArchives(binding: StorageBinding, journal: StorageJournal, signal: AbortSignal): Promise<void> {
  const isTranscript = (relative: string) => {
    const parts = relative.split(path.sep)
    return parts.length === 3 && parts[0] === 'projects' && parts[2]!.endsWith('.jsonl')
  }
  const archiveEntries = journal.entries.filter(entry => archiveDestinations.includes(entry.destination))
  const transcripts = journal.entries.filter(entry => isTranscript(entry.destination))
  if (!archiveEntries.length && !transcripts.length) return

  type Input = { root: string; state?: ImportEntry; marker?: ImportEntry }
  const inputs = new Map<string, Input>()
  for (const entry of archiveEntries) {
    const source = journal.sources[entry.source]!
    const directory = path.dirname(path.join(source.directory, entry.relative))
    const input = inputs.get(directory) ?? { root: source.markerRoot }
    if (entry.destination === archiveStateDestination) input.state = entry
    else input.marker = entry
    inputs.set(directory, input)
  }

  const destinations = archiveDestinations
  const baselines = new Map<string, FileIdentity | null>()
  const readTarget = async (destination: string): Promise<unknown> => {
    const file = path.join(binding.root, destination)
    const entry = archiveEntries.find(entry => entry.destination === destination)
    const baseline = entry ? entry.baseline : await present(file) ? await regularIdentity(file) : null
    baselines.set(destination, baseline)
    if (!baseline) {
      if (await present(file)) throw new Error(`Target appeared during archive staging: ${destination}`)
      return undefined
    }
    await checkFile(file, baseline)
    return readManagedJson(file, baseline.digest)
  }
  const readStaged = async (entry?: ImportEntry): Promise<unknown> =>
    entry && readManagedJson(stagedFile(binding, journal, entry), entry.original.digest)
  const stateInput = await readTarget(archiveStateDestination)
  const markerInput = await readTarget(archiveMarkerDestination)
  let state = stateInput === undefined ? undefined : migrateArchiveState(stateInput)
  const markedRoots = new Set<string>()
  const markers: ReturnType<typeof parseSessionArchiveMarker>[] = []
  const collectMarker = (root: string, value: unknown, hasState: boolean) => {
    if (value === undefined) return
    const marker = parseSessionArchiveMarker(value)
    if (marker.archiveStateRequired && !hasState) throw new Error('Migrated session archive state is missing; originals retained')
    markers.push(marker)
    markedRoots.add(root)
  }
  collectMarker(binding.root, markerInput, state !== undefined)
  for (const input of inputs.values()) {
    if (input.state) {
      const next = migrateArchiveState(await readStaged(input.state))
      state = state ? migrateArchiveState(mergeObject(state, next, archiveStateDestination)) : next
    }
    collectMarker(input.root, await readStaged(input.marker), !!input.state)
  }

  let imported = false
  if (markers.length || transcripts.length) {
    const targetMarked = markedRoots.has(binding.root)
    if (!targetMarked || transcripts.some(entry => !markedRoots.has(journal.sources[entry.source]!.directory))) {
      const sessions = Object.assign(Object.create(null), state?.sessions) as ReturnType<typeof migrateArchiveState>['sessions']
      const matchingTargets: string[] = []
      const duplicateIds = new Set<string>()
      if (!markers.length) {
        const incoming = new Map<string, number>()
        for (const entry of transcripts) {
          signal.throwIfAborted()
          const id = path.basename(entry.destination, '.jsonl')
          const source = incoming.get(id)
          if (source !== undefined && source !== entry.source) duplicateIds.add(id)
          incoming.set(id, entry.source)
        }
        for await (const file of listLegacyArchiveTranscripts(binding.root, id => incoming.has(id))) {
          signal.throwIfAborted()
          duplicateIds.add(path.basename(file, '.jsonl'))
          matchingTargets.push(file)
        }
      }
      const scanned = new Set<string>()
      const legacy = new Map<string, boolean>()
      const collect = async (file: string, marked: boolean, target = false) => {
        signal.throwIfAborted()
        const id = path.basename(file, '.jsonl')
        if ((!markers.length && !duplicateIds.has(id)) || Object.hasOwn(sessions, id)) return
        if (marked) { scanned.add(id); return }
        const identity = target ? await regularIdentity(file) : undefined
        const archived = await readLegacyArchiveTranscript(file)
        if (identity) await checkFile(file, identity)
        if (archived === undefined) return
        if (legacy.has(id) && legacy.get(id) !== archived) throw new Error('Conflicting legacy session archive states; originals retained')
        legacy.set(id, archived)
      }
      for (const entry of transcripts) {
        await collect(stagedFile(binding, journal, entry), markedRoots.has(journal.sources[entry.source]!.directory))
      }
      for await (const file of markers.length ? listLegacyArchiveTranscripts(binding.root) : matchingTargets) await collect(file, targetMarked, true)
      for (const [id, archived] of legacy) {
        if (archived && scanned.has(id)) throw new Error('Conflicting legacy session archive states; originals retained')
        sessions[id] = { archived }
      }
      // Without a completion marker, validate the merge but leave legacy import to its normal owner.
      if (markers.length && legacy.size) {
        state = { ...state, schemaVersion: 1, sessions }
        imported = true
      }
    }
  }
  const required = state !== undefined
  const marker = markers.reduce<unknown>((merged, value) => mergeObject(merged, { ...value, archiveStateRequired: required }, archiveMarkerDestination), {})

  for (const destination of destinations) {
    const entries = archiveEntries.filter(entry => entry.destination === destination)
    const baseline = baselines.get(destination)!
    const digests = new Set([...(baseline ? [baseline.digest] : []), ...entries.map(entry => entry.stagedDigest)])
    const isState = destination === archiveStateDestination
    const value = isState ? state : markers.length ? marker : undefined
    const changed = isState ? imported : markers.some(value => value.archiveStateRequired !== required)
    if (!value) continue
    if (!changed && digests.size <= 1) {
      if (!entries.length && baseline) journal.archiveFiles!.push({ destination, baseline, stagedDigest: baseline.digest })
      continue
    }
    if (entries.length) {
      for (const entry of entries) {
        const file = stagedFile(binding, journal, entry)
        await durableJson(file, value)
        entry.stagedDigest = (await regularIdentity(file)).digest
      }
    } else {
      const file = archiveStageFile(binding, journal, destination)
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      await durableJson(file, value)
      await fs.chmod(file, baseline?.mode ?? 0o600)
      journal.archiveFiles!.push({ destination, baseline, stagedDigest: (await regularIdentity(file)).digest })
    }
  }
}

function mergeProviderIndexes(left: Record<string, unknown>, value: Record<string, unknown>, destination: string) {
  const providers = [...left.providers as Record<string, unknown>[]]
  for (const provider of value.providers as Record<string, unknown>[]) {
    if (!provider || typeof provider.id !== 'string') throw new Error('Invalid saved provider during merge')
    const index = providers.findIndex(item => item.id === provider.id)
    if (index >= 0) providers[index] = mergeObject(providers[index], provider, `provider ${provider.id}`) as Record<string, unknown>
    else providers.push(provider)
  }
  const { providers: _left, providerOrder: leftOrder, ...leftRest } = left
  const { providers: _right, providerOrder: rightOrder, ...rightRest } = value
  return { ...mergeObject(leftRest, rightRest, destination) as Record<string, unknown>, providers,
    ...((leftOrder !== undefined || rightOrder !== undefined) ? { providerOrder: [...new Set([...(leftOrder as string[] ?? []), ...(rightOrder as string[] ?? [])])] } : {}) }
}

async function prepareMergedFiles(binding: StorageBinding, journal: StorageJournal, hooks: StorageMigrationHooks, signal: AbortSignal): Promise<void> {
  await prepareMergedArchives(binding, journal, signal)
  await assertMigrationInputs(binding, journal)
  const groups = new Map<string, ImportEntry[]>()
  for (const entry of journal.entries) {
    const key = process.platform === 'win32' ? entry.destination.toLowerCase() : entry.destination
    groups.set(key, [...groups.get(key) ?? [], entry])
  }
  for (const entries of groups.values()) {
    const first = entries[0]!
    if (mergedDestinations.has(first.destination)) continue
    const target = path.join(binding.root, first.destination)
    const digests = new Set([...(first.baseline ? [first.baseline.digest] : []), ...entries.map(entry => entry.stagedDigest!)])
    if (digests.size <= 1) continue
    if (first.destination !== path.join('echoflow-code', 'settings.json') && first.destination !== path.join('echoflow-code', 'providers.json') && first.destination !== 'app.json') {
      throw new Error(`Conflicting storage entity (originals retained): ${first.destination}`)
    }
    const marker = first.destination === 'app.json'
    const initial: unknown = first.baseline
      ? await readManagedJson(target, first.baseline.digest)
      : await readManagedJson(stagedFile(binding, journal, first), first.stagedDigest)
    let merged: unknown = marker
      ? upgradeEchoFlowOwnershipMarker(initial, first.baseline ? binding.root : journal.sources[first.source]!.directory, first.baseline ? binding : undefined)
      : hooks.upgradeJson ? hooks.upgradeJson(first.destination, initial) : initial
    for (const entry of entries) {
      const staged = await readManagedJson(stagedFile(binding, journal, entry), entry.stagedDigest)
      const value = marker ? upgradeEchoFlowOwnershipMarker(staged, journal.sources[entry.source]!.directory) : staged
      if (first.destination.endsWith('providers.json') && storedObject(merged) && storedObject(value) && Array.isArray(merged.providers) && Array.isArray(value.providers)) {
        merged = mergeProviderIndexes(merged, value, first.destination)
      } else merged = mergeObject(merged, value, first.destination)
    }
    if (marker && first.baseline && JSON.stringify(initial) === JSON.stringify(merged)) {
      // The active marker already represents the merge. Keep its exact bytes.
      await checkFile(target, first.baseline)
      for (const entry of entries) entry.published = first.baseline
      continue
    }
    for (const entry of entries) {
      await durableJson(stagedFile(binding, journal, entry), merged)
      entry.stagedDigest = (await regularIdentity(stagedFile(binding, journal, entry))).digest
    }
  }
}

async function assertOpaqueStores(binding: StorageBinding, journal: StorageJournal): Promise<void> {
  const stores = new Map<string, Set<number>>()
  for (const entry of journal.entries) {
    if (historicalMaterial(entry.destination)) continue
    const segments = entry.destination.split(path.sep)
    const index = segments[0]?.toLowerCase() === 'whatsapp-auth' && segments.length > 2 ? 1
      : segments.findIndex(part => part === 'leveldb' || part.endsWith('.leveldb'))
    if (index < 0) continue
    const store = segments.slice(0, index + 1).join(path.sep)
    stores.set(store, new Set([...(stores.get(store) ?? []), entry.source]))
  }
  // A key store belongs to one stopped snapshot; matching individual files cannot prove a safe merge.
  for (const [store, owners] of stores) {
    const whatsapp = store.split(path.sep)[0]?.toLowerCase() === 'whatsapp-auth'
    const conflict = () => new Error(`Conflicting ${whatsapp ? 'WhatsApp sign-in directories' : 'LevelDB profiles'}: ${store}`)
    const expected = journal.entries.filter(entry => entry.source === [...owners][0] && isWithin(store, entry.destination))
    const shape = (entries: ImportEntry[]) => JSON.stringify(entries.map(entry => [entry.destination, entry.stagedDigest]).sort())
    for (const owner of owners) {
      if (shape(journal.entries.filter(entry => entry.source === owner && isWithin(store, entry.destination))) !== shape(expected)) throw conflict()
    }
    const target = path.join(binding.root, store)
    if (await present(target)) {
      const actual = await migrationManifest(target)
      if (whatsapp && !actual.length) continue
      const files = actual.filter(entry => entry.kind === 'file').map(entry => [path.join(store, entry.relative), entry.digest]).sort()
      if (JSON.stringify(files) !== shape(expected)) throw conflict()
    }
  }
}

async function publishFile(binding: StorageBinding, journal: StorageJournal, entry: FilePublication, staged: string): Promise<void> {
  const target = path.join(binding.root, entry.destination)
  await assertUnlinkedDirectoryPath(path.dirname(target))
  const sibling = journal.entries.find(other => other !== entry && other.destination === entry.destination && other.published)
  if (sibling && !entry.published) {
    await checkFile(target, sibling.published!)
    entry.published = sibling.published
  }
  // A process may have died immediately after link(), before unlinking staging.
  if (entry.publicationIntent && await present(target)) {
    const stat = await fs.lstat(target, { bigint: true })
    if (String(stat.dev) === entry.publicationIntent.dev && String(stat.ino) === entry.publicationIntent.ino) {
      await syncDirectory(path.dirname(target))
      if (await present(staged)) {
        const copy = await fs.lstat(staged, { bigint: true })
        if (stat.dev === copy.dev && stat.ino === copy.ino) await fs.unlink(staged)
      }
      await syncDirectory(path.dirname(staged))
      await checkFile(target, entry.publicationIntent)
      entry.published = entry.publicationIntent
    }
  }
  if (entry.published) { await checkFile(target, entry.published); await saveJournal(binding, journal); return }
  if (entry.baseline) {
    await checkFile(target, entry.baseline)
    if (entry.baseline.digest === entry.stagedDigest) {
      entry.published = entry.baseline
      await saveJournal(binding, journal)
      return
    }
    await copyExclusive(target, path.join(transactionPath(binding, journal.id), 'target-before', entry.destination), entry.baseline.digest, transactionPath(binding, journal.id), binding.root)
  } else if (await present(target)) throw new Error(`Target appeared during publication: ${entry.destination}`)
  entry.publicationIntent = await regularIdentity(staged)
  if (entry.publicationIntent.digest !== entry.stagedDigest) throw new Error('Staged file changed')
  await saveJournal(binding, journal)
  if (entry.baseline) {
    await checkFile(target, entry.baseline)
    await fs.rename(staged, target)
  } else await fs.link(staged, target)
  await syncDirectory(path.dirname(target))
  if (!entry.baseline) await fs.unlink(staged)
  await syncDirectory(path.dirname(staged))
  await checkFile(target, entry.publicationIntent)
  entry.published = entry.publicationIntent
  await saveJournal(binding, journal)
}

async function ensurePublishedDirectory(binding: StorageBinding, journal: StorageJournal, relative: string, source: string, mode: number): Promise<void> {
  if (!relative || relative === '.') return
  const target = path.join(binding.root, relative)
  if (!isWithin(binding.root, target) || isWithin(transactionHome(binding), target)) throw new Error('Unsafe publication directory')
  await ensurePublishedDirectory(binding, journal, path.dirname(relative), path.dirname(source), 0o700)
  const receipt = journal.directories.find(item => item.relative === relative)
  if (receipt) { await assertMigrationDirectory(target, receipt.identity); await syncDirectory(path.dirname(target)); return }
  const created = !await present(target)
  if (created) await fs.mkdir(target, { mode: 0o700 })
  await assertUnlinkedDirectoryPath(target)
  await syncDirectory(path.dirname(target))
  journal.directories.push({ relative, identity: await migrationDirectoryIdentity(target), mode: created ? mode : (await fs.stat(target)).mode, source, created })
  await saveJournal(binding, journal)
}

function assertImTransactionScope(sources: readonly StorageMigrationSource[], journal?: StorageJournal): boolean {
  if (!sources.some(source => source.approvalCategory === 'im-adapters')) return false
  if (sources.length !== 1 || journal?.legacySelection || journal?.archiveFiles?.length ||
    (journal && (journal.directories.length || journal.entries.some(entry =>
      [entry.baseline, entry.published, entry.publicationIntent].some(receipt => receipt && receipt.digest !== entry.original.digest) ||
      (entry.stagedDigest !== undefined && entry.stagedDigest !== entry.original.digest))))) {
    throw new Error('Invalid IM adoption transaction scope')
  }
  return true
}

async function whatsappTransaction(binding: StorageBinding, sources: readonly StorageMigrationSource[], journal?: StorageJournal) {
  const index = sources.findIndex(source => source.approvalCategory === 'whatsapp-auth')
  if (index < 0) return
  const receipt = await readApproval(binding, sources[index]!.approval!)
  if (receipt.approvalCategory !== 'whatsapp-auth' || receipt.state !== 'pending') throw new Error('Invalid WhatsApp transaction approval')
  const expected = whatsappApprovalSources(binding, receipt)
  const account = receipt.whatsapp!
  if (sources.length !== expected.length || sources.some((source, i) => {
    const match = expected[i]!
    return source.approval !== match.approval || source.approvalCategory !== match.approvalCategory ||
      source.directory !== match.directory || source.destination !== match.destination || JSON.stringify(source.approvedFiles) !== JSON.stringify(match.approvedFiles)
  }) || journal?.legacySelection || journal?.archiveFiles?.length || journal?.directories.some(item =>
    !isWithin(item.relative, account.destination)) || journal?.entries.some(entry =>
    [entry.baseline?.digest, entry.published?.digest, entry.publicationIntent?.digest, entry.stagedDigest].some(digest => digest !== undefined && digest !== entry.original.digest))) {
    throw new Error('Invalid WhatsApp transaction scope')
  }
  return receipt
}

async function validateWhatsAppPublication(binding: StorageBinding, journal: StorageJournal, receipt: StorageApprovalReceipt, staged: boolean): Promise<void> {
  const account = receipt.whatsapp!
  const target = path.join(binding.root, account.destination)
  const configEntry = journal.entries.find(entry => entry.destination === 'adapters.json')
  const configFile = configEntry && staged ? stagedFile(binding, journal, configEntry) : path.join(binding.root, 'adapters.json')
  const config = await readWhatsAppAdoptionConfig(configFile, configEntry ? undefined : account.configIdentity)
  if (config.identity.digest !== account.configIdentity.digest) throw new Error('WhatsApp adapter configuration changed before acceptance')
  const authDirectory = staged ? path.dirname(stagedFile(binding, journal, journal.entries.find(entry => entry.source === 0)!)) : target
  await assertUnlinkedDirectoryPath(authDirectory)
  const files = receipt.files.filter(file => path.dirname(file.source) === account.directory)
  const names = await fs.readdir(authDirectory)
  if (names.length !== files.length || names.some(name => !files.some(file => file.relative === name))) throw new Error('WhatsApp sign-in copy is incomplete or contains unapproved files')
  for (const file of files) {
    if ((await regularIdentity(path.join(authDirectory, file.relative))).digest !== file.identity.digest) throw new Error('WhatsApp sign-in copy changed')
  }
  const { validateWhatsAppAuthDirectory } = await import('../../adapters/whatsapp/storageAdoption.js')
  await validateWhatsAppAuthDirectory(authDirectory, config.jid)
  if (!staged) {
    checkWhatsAppAdoptionConfig(binding, account, config, true)
    if (!readStorageRelocations(binding.root).mappings?.some(mapping => mapping.from === account.directory && mapping.to === account.destination)) {
      throw new Error('WhatsApp relocation does not match approval')
    }
  }
}

async function advanceTransaction(binding: StorageBinding, journal: StorageJournal, hooks: StorageMigrationHooks, lock: ProcessLease): Promise<StorageMigrationResult> {
  const transaction = transactionPath(binding, journal.id)
  const signal = hooks.signal ?? new AbortController().signal
  await assertBoundary(binding, journal, hooks, lock)
  const im = assertImTransactionScope(journal.sources, journal)
  const whatsapp = await whatsappTransaction(binding, journal.sources, journal)
  if (journal.phase === 'copying') {
    // A crash between link and unlink can leave two names for a staged file.
    // Finish that unlink before retiring the attempt into future move history.
    const scratch = path.join(transaction, 'copying')
    if (journal.attempt && await present(scratch)) {
      await assertUnlinkedDirectoryPath(scratch)
      if ((await fs.readdir(scratch)).length) {
        for (const entry of journal.entries) {
          signal.throwIfAborted()
          await reconcileCopyLink(transaction, stagedFile(binding, journal, entry), entry.original.digest)
        }
      }
      await syncDirectory(scratch)
    }
    // Each interrupted transform gets a new private attempt; verified source
    // backups are reused, never overwritten with partially transformed bytes.
    journal.attempt = randomUUID()
    journal.archiveFiles = []
    await saveJournal(binding, journal)
    const stageRoot = path.join(transaction, 'staged', journal.attempt)
    await fs.mkdir(stageRoot, { recursive: true, mode: 0o700 })
    await syncDirectory(path.dirname(stageRoot))
    await syncDirectory(transaction)
    if ((hooks.platform ?? process.platform) === 'win32') {
      if (!hooks.permissions) throw new Error('Windows migration permission hooks are required')
      await hooks.permissions.restrictStaging(transaction, signal)
      const probe = path.join(stageRoot, 'permission-probe')
      await fs.mkdir(probe, { mode: 0o700 })
      await hooks.permissions.preflight(journal.entries.map(entry => path.join(journal.sources[entry.source]!.directory, entry.relative)), probe, signal)
      await fs.rmdir(probe)
    }
    const stageEntry = async (entry: ImportEntry) => {
      signal.throwIfAborted()
      const source = journal.sources[entry.source]!
      await assertMigrationDirectory(source.directory, source.identity)
      for (const directory of source.directories) await assertMigrationDirectory(path.join(source.directory, directory.relative), directory.identity)
      const original = path.join(source.directory, entry.relative)
      await checkFile(original, entry.original)
      const backup = path.join(transaction, 'sources', String(entry.source), entry.relative)
      // IM download expiry uses mtime; moving the profile must not extend it.
      const preserveTimes = source.layout === 'indexed-sessions' || entry.destination.startsWith(`im-downloads${path.sep}`)
      await copyExclusive(original, backup, entry.original.digest, transaction, binding.root, preserveTimes)
      await copyExclusive(backup, stagedFile(binding, journal, entry), entry.original.digest, transaction, binding.root, preserveTimes)
    }
    // The transaction merges relocation inputs itself. Keep them out of the
    // connector/plugin transform, which only handles a single root's mappings.
    const dataEntries = journal.entries.filter(entry => entry.destination !== relocationDestination)
    // A second move includes the previous transaction history. Only overlap
    // private copies for a single handoff with distinct staging destinations.
    const handoff = journal.sources.length === 1 ? journal.sources[0]!.handoff : undefined
    if (handoff && !handoff.import &&
      new Set(journal.entries.map(entry => entry.destination.toLowerCase())).size === journal.entries.length) {
      await runMigrationBatches(dataEntries, stageEntry)
    } else {
      for (const entry of dataEntries) await stageEntry(entry)
    }
    for (let index = 0; index < journal.sources.length; index++) {
      const source = journal.sources[index]!
      if (source.layout || source.archive) continue
      const stage = path.join(stageRoot, String(index))
      await fs.mkdir(stage, { recursive: true, mode: 0o700 })
      await relocateManagedData(source.directory, binding.root, stage, {
        internalDirectory: INTERNAL_DIR,
        sourceInternalDirectory: source.destination ? undefined : LEGACY_INTERNAL_DIR,
        internalOnly: !!source.destination,
        selected: binding,
        writeRelocations: false,
      })
    }
    for (const entry of journal.entries) {
      if (entry.destination === relocationDestination) await stageEntry(entry)
      const staged = stagedFile(binding, journal, entry)
      if (im && (await inspectImFile(binding, staged, entry.relative, journal.sources[0]!.directory)).digest !== entry.original.digest) {
        throw new Error('Staged IM file changed')
      }
      if (entry.relative === '.config.json' && entry.destination === journal.globalConfigDestination) {
        const value = await readManagedJson(staged, entry.original.digest)
        if (!storedObject(value)) throw new Error('Invalid legacy global configuration')
      }
      if (!historicalMaterial(entry.destination) && await isSQLiteFile(staged)) {
        if (!hooks.validateSQLite) throw new Error(`SQLite consistency validator required: ${entry.destination}`)
        await hooks.validateSQLite(staged)
      }
      // Validators must not checkpoint or mutate a frozen WAL snapshot.
      entry.stagedDigest = (await regularIdentity(staged)).digest
    }
    for (const entry of journal.entries) {
      if ([path.join('echoflow-code', 'providers.json'), path.join('echoflow-code', 'settings.json'), 'scheduled_tasks.json'].includes(entry.destination)) {
        const staged = stagedFile(binding, journal, entry)
        const value = await readManagedJson(staged, entry.stagedDigest)
        if (hooks.upgradeJson) await durableJson(staged, hooks.upgradeJson(entry.destination, value))
        else if (entry.destination.endsWith('providers.json') || entry.destination === 'scheduled_tasks.json' || (value && typeof value === 'object' && 'schemaVersion' in value)) throw new Error(`Schema migration hook required: ${entry.destination}`)
        entry.stagedDigest = (await regularIdentity(staged)).digest
      }
    }
    await prepareMergedFiles(binding, journal, hooks, signal)
    await assertOpaqueStores(binding, journal)
    if (whatsapp) await validateWhatsAppPublication(binding, journal, whatsapp, true)
    if ((hooks.platform ?? process.platform) === 'darwin' && !hooks.prepareResources) throw new Error('macOS credential migration hooks are required')
    await hooks.prepareResources?.(transaction, journal.sources.filter(source => !source.layout && !source.archive))
    for (const entry of journal.entries) {
      const staged = stagedFile(binding, journal, entry)
      await fs.chmod(staged, entry.original.mode)
    }
    if ((hooks.platform ?? process.platform) === 'win32') {
      const permissions = journal.entries.map(entry => ({ source: path.join(journal.sources[entry.source]!.directory, entry.relative), target: stagedFile(binding, journal, entry) }))
      for (const entry of journal.archiveFiles) {
        if (entry.baseline && entry.baseline.digest !== entry.stagedDigest) {
          permissions.push({ source: path.join(binding.root, entry.destination), target: archiveStageFile(binding, journal, entry.destination) })
        }
      }
      await hooks.permissions!.preserve(permissions, signal)
    }
    await assertBoundary(binding, journal, hooks, lock)
    for (const entry of journal.entries) await checkFile(path.join(journal.sources[entry.source]!.directory, entry.relative), entry.original)
    journal.phase = 'publishing'
    await saveJournal(binding, journal)
  }
  if (journal.phase === 'publishing') {
    if (whatsapp) {
      await assertWhatsAppSource(whatsapp, whatsapp.files)
      const account = whatsapp.whatsapp!
      checkWhatsAppAdoptionConfig(binding, account, await readWhatsAppAdoptionConfig(account.config, account.configIdentity))
    }
    if (im || whatsapp) {
      for (const entry of journal.entries) {
        await checkFile(path.join(journal.sources[entry.source]!.directory, entry.relative), entry.original)
        const target = path.join(binding.root, entry.destination)
        const current = await fs.lstat(target, { bigint: true }).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        })
        // publishFile verifies an interrupted hard-link publication after unlinking staging.
        if (current && entry.publicationIntent && String(current.dev) === entry.publicationIntent.dev &&
          String(current.ino) === entry.publicationIntent.ino) continue
        const expected = entry.published ?? entry.baseline
        if (expected) await checkFile(target, expected)
        else if (current) throw new Error(`IM target appeared during publication: ${entry.destination}`)
      }
    }
    await assertMigrationInputs(binding, journal)
    await assertIndexedSessionSources(binding, journal, signal)
    await prepareRelocations(binding, journal)
    for (const source of journal.sources) {
      for (const directory of source.directories) await ensurePublishedDirectory(binding, journal, destinationFor(source, directory.relative), path.join(source.directory, directory.relative), directory.mode)
    }
    for (const entry of journal.entries) {
      if (mergedDestinations.has(entry.destination)) continue
      await assertBoundary(binding, journal, hooks, lock)
      await ensurePublishedDirectory(binding, journal, path.dirname(entry.destination), path.dirname(path.join(journal.sources[entry.source]!.directory, entry.relative)), 0o700)
      await publishFile(binding, journal, entry, stagedFile(binding, journal, entry))
    }
    for (const destination of archiveDestinations) {
      for (const entry of journal.entries.filter(entry => entry.destination === destination)) {
        await assertBoundary(binding, journal, hooks, lock)
        await publishFile(binding, journal, entry, stagedFile(binding, journal, entry))
      }
      const derived = journal.archiveFiles?.find(entry => entry.destination === destination)
      if (derived) {
        await assertBoundary(binding, journal, hooks, lock)
        await publishFile(binding, journal, derived, archiveStageFile(binding, journal, destination))
      }
    }
    await publishRelocations(binding, journal)
    for (const directory of [...journal.directories].reverse()) {
      if (directory.created) await fs.chmod(path.join(binding.root, directory.relative), directory.mode)
    }
    if ((hooks.platform ?? process.platform) === 'win32') await hooks.permissions!.preserve(journal.directories.filter(directory => directory.created).map(directory => ({ source: directory.source, target: path.join(binding.root, directory.relative) })), signal)
    await hooks.validateResources?.(transaction)
    await lock.assertHeld()
    journal.phase = 'validating'
    journal.state = 'validation-required'
    journal.issues = []
    await saveJournal(binding, journal)
  }
  return resultOf(journal)
}

async function prepareRelocations(binding: StorageBinding, journal: StorageJournal): Promise<void> {
  const file = path.join(binding.root, relocationDestination)
  const transaction = transactionPath(binding, journal.id)
  const staged = path.join(transaction, 'relocations-next.json')
  const imported = journal.entries.filter(entry => entry.destination === relocationDestination)
  if (!journal.relocation) {
    const baseline = await present(file) ? await regularIdentity(file) : null
    const records = baseline ? [await readRelocationRecord(file, baseline.digest)] : []
    for (const entry of imported) {
      const backup = path.join(transaction, 'sources', String(entry.source), entry.relative)
      records.push(await readRelocationRecord(backup, entry.original.digest))
    }
    let unknown: unknown = {}
    const roots: string[] = []
    const mappings: { from: string; to: string }[] = []
    for (const record of records) {
      const { version: _version, previousRoots, mappings: previousMappings, ...rest } = record
      unknown = mergeObject(unknown, rest, 'storage relocation metadata')
      roots.push(...previousRoots)
      if (previousMappings) mappings.push(...previousMappings)
      // V1 roots implied the old internal namespace; retain that interpretation
      // when upgrading, rather than mapping older images back into AgentMates.
      for (const root of previousRoots) mappings.push({ from: path.join(root, LEGACY_INTERNAL_DIR), to: INTERNAL_DIR }, { from: root, to: '.' })
    }
    for (let index = 0; index < journal.sources.length; index++) {
      const source = journal.sources[index]!
      if (source.layout === 'approved-external') {
        if (source.approvalCategory === 'whatsapp-auth' && source.destination) {
          mappings.push({ from: source.directory, to: source.destination })
          continue
        }
        for (const entry of journal.entries) {
          if (entry.source === index) mappings.push({ from: path.join(source.directory, entry.relative), to: entry.destination })
        }
        continue
      }
      // Selective source directories remain active; only their fixed legacy files retire.
      if (source.layout || source.archive) continue
      mappings.push(...(source.destination ? [{ from: source.directory, to: source.destination }] : [{ from: path.join(source.directory, LEGACY_INTERNAL_DIR), to: INTERNAL_DIR }, { from: source.directory, to: '.' }]))
      if (!source.destination) roots.push(source.directory)
    }
    const unique = new Map<string, { from: string; to: string }>()
    for (const mapping of mappings) {
      const same = unique.get(mapping.from)
      if (same && same.to !== mapping.to) throw new Error(`Conflicting storage relocation mapping: ${mapping.from}`)
      unique.set(mapping.from, same ? mergeObject(same, mapping, 'storage relocation mapping') as typeof mapping : mapping)
    }
    if (baseline) await copyExclusive(file, path.join(transaction, 'target-before', relocationDestination), baseline.digest, transaction, binding.root)
    if (journal.sessionIndexFrom && baseline) {
      // This copy-only transaction adds no mapping to the accepted profile.
      journal.relocation = { baseline, intent: baseline, published: baseline }
      await saveJournal(binding, journal)
      return
    }
    await durableJson(staged, { ...unknown as Record<string, unknown>, version: 2, previousRoots: [...new Set(roots)], mappings: [...unique.values()] })
    journal.relocation = { baseline, intent: await regularIdentity(staged) }
    await saveJournal(binding, journal)
  }
}

async function publishRelocations(binding: StorageBinding, journal: StorageJournal): Promise<void> {
  const file = path.join(binding.root, relocationDestination)
  const staged = path.join(transactionPath(binding, journal.id), 'relocations-next.json')
  const receipt = journal.relocation
  if (!receipt) throw new Error('Missing storage relocation intent')
  if (!receipt.published) {
    const current = await present(file) ? await regularIdentity(file) : null
    if (!current || !sameFile(current, receipt.intent)) {
      if (receipt.baseline) await checkFile(file, receipt.baseline)
      else if (current) throw new Error('Storage relocation metadata changed during publication')
      await checkFile(staged, receipt.intent)
      await fs.rename(staged, file)
    }
    await syncDirectory(path.dirname(file))
    await checkFile(file, receipt.intent)
    receipt.published = receipt.intent
    await saveJournal(binding, journal)
  }
  await checkFile(file, receipt.published)
  for (const entry of journal.entries) {
    if (entry.destination === relocationDestination) entry.published = receipt.published
  }
  await saveJournal(binding, journal)
}

async function assertPublishedFiles(binding: StorageBinding, journal: StorageJournal): Promise<void> {
  for (const entry of [...journal.entries, ...(journal.archiveFiles ?? [])]) {
    if (!entry.published) throw new Error('Missing published file receipt')
    await checkFile(path.join(binding.root, entry.destination), entry.published)
  }
  if (!journal.relocation?.published) throw new Error('Missing storage relocation receipt')
  await checkFile(path.join(binding.internalDir, 'storage-relocations.json'), journal.relocation.published)
}

async function validatePublished(binding: StorageBinding, journal: StorageJournal, hooks: StorageMigrationHooks, lock: ProcessLease): Promise<void> {
  await assertBoundary(binding, journal, hooks, lock)
  await assertMigrationInputs(binding, journal)
  await assertPublishedFiles(binding, journal)
  const whatsapp = await whatsappTransaction(binding, journal.sources, journal)
  if (whatsapp) {
    await assertWhatsAppSource(whatsapp, whatsapp.files)
    await validateWhatsAppPublication(binding, journal, whatsapp, false)
  }
  await hooks.validateResources?.(transactionPath(binding, journal.id))
}

export async function recoverStorageMigration(binding: StorageBinding, hooks: StorageMigrationHooks, expectedId?: string): Promise<StorageMigrationResult> {
  let lock: ProcessLease | undefined
  try {
    await initializeTarget(binding)
    const journals = await readJournals(binding)
    if (!expectedId && journals.every(journal => journal.phase === 'completed' && journal.state === 'ready')) {
      for (const journal of journals) await assertNoFork(journal)
      // Startup is observational, not maintenance. The writer lease's final
      // barrier check closes the race with a migration starting after this read.
      const lock = path.join(transactionHome(binding), 'lock.json')
      if (!await present(lock)) return { state: 'ready', issues: [] }
      if (binding.location) {
        const ready = await withStorageLocation(binding, async database => {
          await assertLocationBinding(binding, database)
          await assertNoSourceHandoff(binding.root)
          for (const journal of await readJournals(binding)) {
            if (journal.phase !== 'completed' || journal.state !== 'ready') return false
            await assertNoFork(journal)
          }
          if (await present(lock) && !await reapStoppedReceipt(lock, false)) throw new Error('Storage migration already running')
          return true
        })
        if (ready) return { state: 'ready', issues: [] }
      }
    }
    lock = await lockStorageMigration(binding)
    const current = await readJournals(binding)
    if (expectedId && (!current.some(journal => journal.id === expectedId) || current.some(journal => journal.state !== 'ready' && journal.id !== expectedId))) {
      throw new Error('Conflicting storage transaction and cold approval')
    }
    for (const journal of current) {
      if (journal.phase === 'completed') {
        if (journal.state !== 'ready') return resultOf(journal)
        await assertNoFork(journal)
        if (journal.id === expectedId) return resultOf(journal)
        continue
      }
      if (journal.phase === 'accepted') return await cleanupTransaction(binding, journal, hooks, lock)
      if (journal.phase === 'validating') {
        await validatePublished(binding, journal, hooks, lock)
        return resultOf(journal)
      }
      try { return await advanceTransaction(binding, journal, hooks, lock) } catch (error) {
        await lock.assertHeld()
        return await blockTransaction(binding, journal, error)
      }
    }
    return { state: 'ready', issues: [] }
  } catch (error) { return { state: 'blocked', issues: [issue(error)] } } finally { await lock?.release() }
}

export async function completeStorageMigration(
  binding: StorageBinding, id: string, hooks: StorageMigrationHooks,
  validateStartup?: (binding: StorageBinding) => Promise<void>,
): Promise<StorageMigrationResult> {
  // Restricted full-profile startup may check writer admission itself.
  let startupValidated: FileIdentity | undefined
  if (validateStartup) {
    const journal = (await readJournals(binding)).find(entry => entry.id === id)
    if (journal?.phase === 'validating' && !assertImTransactionScope(journal.sources, journal) &&
      !journal.sources.some(source => source.approvalCategory === 'whatsapp-auth')) {
      await validateStartup(binding)
      startupValidated = journalIdentity(journal)
    }
  }
  let lock: ProcessLease | undefined
  try {
    lock = await lockStorageMigration(binding)
    const journal = (await readJournals(binding)).find(entry => entry.id === id)
    if (!journal) throw new Error('Storage transaction not found')
    if (startupValidated && !sameFile(startupValidated, journalIdentity(journal))) {
      throw new Error('Storage transaction changed during restricted startup validation')
    }
    if (journal.phase === 'completed') { await assertNoFork(journal); return resultOf(journal) }
    if (journal.phase !== 'validating' && journal.phase !== 'accepted') throw new Error('Storage transaction is not ready for validation')
    await assertBoundary(binding, journal, hooks, lock)
    if (journal.phase === 'validating') {
      await validatePublished(binding, journal, hooks, lock)
      if (assertImTransactionScope(journal.sources, journal)) {
        const relocations = readStorageRelocations(binding.root)
        for (const entry of journal.entries) {
          const source = path.join(journal.sources[0]!.directory, entry.relative)
          const published = await inspectImFile(binding, path.join(binding.root, entry.destination), entry.relative, path.dirname(source))
          if (!sameFile(published, entry.published!) || !relocations.mappings?.some(mapping => mapping.from === source && mapping.to === entry.destination)) {
            throw new Error('IM migration publication does not match its approval')
          }
        }
      } else if (validateStartup && !startupValidated && !journal.sources.some(source => source.approvalCategory === 'whatsapp-auth')) {
        throw new Error('Storage transaction changed before restricted startup validation')
      }
      // A validator can outlive the initial process and open-file inventory.
      await assertBoundary(binding, journal, hooks, lock)
      await assertIndexedSessionSources(binding, journal, hooks.signal)
      journal.phase = 'accepted'
      journal.state = 'cleanup-pending'
      await saveJournal(binding, journal)
    }
    return await cleanupTransaction(binding, journal, hooks, lock)
  } catch (error) { return { state: 'blocked', id, issues: [issue(error)] } } finally { await lock?.release() }
}

async function cleanupTransaction(binding: StorageBinding, journal: StorageJournal, hooks: StorageMigrationHooks, lock: ProcessLease): Promise<StorageMigrationResult> {
  const transaction = transactionPath(binding, journal.id)
  const issues: string[] = []
  await assertBoundary(binding, journal, hooks, lock)
  // A restart can find originals already retired. Check their published copies before any further cleanup.
  try { await assertPublishedFiles(binding, journal) } catch (error) {
    journal.issues = [issue(error)]
    await saveJournal(binding, journal)
    return resultOf(journal)
  }
  const im = assertImTransactionScope(journal.sources, journal)
  const whatsapp = await whatsappTransaction(binding, journal.sources, journal)
  if (whatsapp) {
    const source = journal.sources[0]!
    if (await present(source.directory) || journal.entries.some(entry => entry.source === 0 && !entry.cleaned)) {
      await assertWhatsAppSource(whatsapp, whatsapp.files, true)
    }
    await validateWhatsAppPublication(binding, journal, whatsapp, false)
  }
  if (im || whatsapp) {
    for (const [index, source] of journal.sources.entries()) {
      if (journal.entries.some(entry => entry.source === index && !entry.cleaned) || await present(source.directory)) {
        await assertMigrationDirectory(source.directory, source.identity)
      }
    }
    for (const entry of journal.entries) {
      const original = path.join(journal.sources[entry.source]!.directory, entry.relative)
      const backup = path.join(transaction, 'sources', String(entry.source), entry.relative)
      if (!entry.published || (await regularIdentity(backup)).digest !== entry.original.digest) throw new Error('Missing verified IM migration copy')
      await checkFile(path.join(binding.root, entry.destination), entry.published)
      if (await present(original)) {
        if (entry.cleaned) throw new Error('A retired IM file was recreated')
        await checkFile(original, entry.original)
      }
    }
  }
  // A v1 restart manifest can cover the old marker until acceptance is durable.
  if (!journal.entries.some(entry => entry.destination === 'app.json')) {
    await ensureEchoFlowConfigRoot(binding.root, binding)
  }
  await publishStorageLocation(binding, journal)
  const cleanEntry = async (entry: ImportEntry) => {
    if (entry.cleaned) return
    const source = journal.sources[entry.source]!
    if (source.layout === 'indexed-sessions') return
    const file = path.join(source.directory, entry.relative)
    try {
      await assertBoundary(binding, journal, hooks, lock)
      const backup = path.join(transaction, 'sources', String(entry.source), entry.relative)
      if ((await regularIdentity(backup)).digest !== entry.original.digest) throw new Error(`Source backup changed: ${entry.relative}`)
      if (await present(file)) {
        await assertMigrationDirectory(source.directory, source.identity)
        for (const directory of source.directories.filter(directory => isWithin(directory.relative, entry.relative))) await assertMigrationDirectory(path.join(source.directory, directory.relative), directory.identity)
        await checkFile(file, entry.original)
        await checkFile(path.join(binding.root, entry.destination), entry.published!)
        await fs.unlink(file)
        await syncDirectory(path.dirname(file))
      }
      entry.cleaned = true
      await saveJournal(binding, journal)
    } catch (error) { issues.push(issue(error)) }
  }
  const hasHandoff = journal.sources.some(source => source.handoff)
  for (const entry of journal.entries) {
    if (entry.relative !== journal.sources[entry.source]!.handoff?.relative) await cleanEntry(entry)
    if ((im || whatsapp) && issues.length) break
  }
  if (whatsapp && !issues.length && await present(whatsapp.whatsapp!.directory)) {
    try {
      const { directory, identity } = whatsapp.whatsapp!
      await assertBoundary(binding, journal, hooks, lock)
      await assertUnlinkedDirectoryPath(directory)
      await assertMigrationDirectory(directory, identity)
      await fs.rmdir(directory)
      await syncDirectory(path.dirname(directory))
    } catch (error) { issues.push(issue(error)) }
  }
  // Keep the durable source barrier through data/resource cleanup, even if the cold PID dies.
  if (hasHandoff && !issues.length) {
    try { await hooks.cleanupResources?.(transaction) } catch (error) { issues.push(issue(error)) }
  }
  for (const source of journal.sources) {
    if (source.layout) continue
    try {
      if (!await present(source.directory)) continue
      await assertMigrationDirectory(source.directory, source.identity)
      if (source.handoff) {
        if (issues.length) continue
        await assertHandoffRetirement(source)
        const entry = journal.entries.find(entry => journal.sources[entry.source] === source && entry.relative === source.handoff!.relative)!
        await cleanEntry(entry)
        if (issues.length) continue
        await cleanupSourceCoordination(source)
      }
      // Never recursively delete a source, and never traverse a replacement link.
      for (const receipt of [...source.directories].reverse()) {
        const directory = path.join(source.directory, receipt.relative)
        if (!await present(directory)) continue
        await assertUnlinkedDirectoryPath(directory)
        await assertMigrationDirectory(directory, receipt.identity)
        await fs.rmdir(directory).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error })
      }
      await fs.rmdir(source.directory)
    } catch (error) { issues.push(issue(error)) }
  }
  if (!hasHandoff && !issues.length) {
    try { await hooks.cleanupResources?.(transaction) } catch (error) { issues.push(issue(error)) }
  }
  await lock.assertHeld()
  journal.issues = issues
  journal.state = issues.length ? 'cleanup-pending' : 'ready'
  if (!issues.length) journal.phase = 'completed'
  await saveJournal(binding, journal)
  return resultOf(journal)
}

const LEGACY_INTERNAL_DIR = LEGACY_INTERNAL_DIRNAMES[0]

const LEGACY_INTERNAL_DIR_PREFIX = `${LEGACY_INTERNAL_DIR}/`
