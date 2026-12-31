import { spawn } from 'node:child_process'

import { createHmac, randomBytes } from 'node:crypto'

import fs from 'node:fs/promises'

import { isIP } from 'node:net'

import { homedir } from 'node:os'

import path from 'node:path'

import { pathToFileURL } from 'node:url'

import { isDeepStrictEqual } from 'node:util'

import { assertUnlinkedDirectoryPath, migrationManifest, readStorageMigrationStatus, type StorageMigrationSource, type VerifiedMigrationFile } from '../../../src/services/storageMigration'

import { DatabaseSync } from 'node:sqlite'

import { createStorageMigrationHooks, validateStorageSQLite as validateDesktopSQLite } from '../../../src/services/storageMigrationValidation'

import { assertMigrationQuiescent } from '../../../src/server/migrationInventory'

export { validateDesktopSQLite }

import type { StorageBinding } from '../../../src/utils/echoFlowConfigRoot'

import { assertUnambiguousJson } from '../../../src/utils/jsonRead'

import { APP_ZOOM_STORAGE_KEY, LEGACY_UI_ZOOM_STORAGE_KEY, isValidStoredAppZoomLevel, normalizeAppZoomLevel } from '../../src/lib/appZoomLevel'

import { CURRENT_DESKTOP_PERSISTENCE_SCHEMA_VERSION, DESKTOP_PERSISTENCE_VERSION_KEY, runDesktopPersistenceMigrations } from '../../src/lib/persistenceMigrations'

import { INTERMEDIATE_WORKSPACE_BROWSER_PARTITION, LEGACY_WORKSPACE_BROWSER_PARTITION, WORKSPACE_BROWSER_PARTITION } from '../../src/lib/workspace/browserGuestContract'

import { WORKSPACE_STORAGE_KEY, WORKSPACE_STORAGE_VERSION } from '../../src/lib/workspace/storageKey'

import { ECHOFLOW_LOGIN_PROFILES, type EchoFlowLoginEndpoint } from './echoFlowLogin'

import { resolveRendererEntry } from './rendererEntry'

import { resolveWorkspaceBrowserPartition } from './workspaceBrowserGuest'

/** The cold bootstrap worker shares the Electron host PID, before application writers start. */
export function createDesktopStorageHooks(binding: StorageBinding) {
  const hooks = createStorageMigrationHooks(binding)
  if (process.platform === 'linux') {
    hooks.assertQuiescent = roots => assertMigrationQuiescent(roots, [process.pid], undefined, 'desktop-bootstrap')
  }
  return hooks
}

type CookieProof = { cookieDigest: string; cookieCount: number; cookieExpiryDigest: string }

export type NativeStorageSnapshot = {
  localStorage: Record<string, string>
  indexedDB: { name: string; version: number; stores: { name: string; keyPath: string | string[] | null; autoIncrement: boolean; indexes: unknown[]; records: unknown[] }[] }[]
  login?: CookieProof & { storageDigest: string; localCount: number; indexedCount: number }
  browserCookies?: CookieProof
}

export type StorageValidationRequest = {
  version: 1
  directory: string
  profile: string
  url: string
  login?: { endpoint: EchoFlowLoginEndpoint; proofKey: string }
  workspaceCookieKey?: string
}

function retained(before: unknown, after: unknown): boolean {
  if (Array.isArray(before)) return Array.isArray(after) && before.length === after.length && before.every((value, index) => retained(value, after[index]))
  if (before !== null && typeof before === 'object') return after !== null && typeof after === 'object' && !Array.isArray(after) &&
    Object.entries(before).every(([key, value]) => Object.hasOwn(after, key) && retained(value, (after as Record<string, unknown>)[key]))
  return before === after
}

export function validateDesktopStorageSnapshot(snapshot: NativeStorageSnapshot): void {
  if (!snapshot || !snapshot.localStorage || typeof snapshot.localStorage !== 'object' || Array.isArray(snapshot.localStorage) ||
    !Object.values(snapshot.localStorage).every(value => typeof value === 'string') || !Array.isArray(snapshot.indexedDB)) throw new Error('Invalid native storage snapshot')
  const values = new Map(Object.entries(snapshot.localStorage))
  const version = values.get(DESKTOP_PERSISTENCE_VERSION_KEY)
  if (version !== undefined && (!/^\d+$/.test(version) || Number(version) > CURRENT_DESKTOP_PERSISTENCE_SCHEMA_VERSION)) throw new Error('Unsupported desktop persistence schema')
  const workspace = values.get(WORKSPACE_STORAGE_KEY)
  if (workspace !== undefined) {
    const parsed = JSON.parse(workspace)
    if (!parsed || ![1, WORKSPACE_STORAGE_VERSION].includes(parsed.version)) throw new Error('Unsupported workspace persistence schema')
  }
  const report = runDesktopPersistenceMigrations({ getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value) }, removeItem: key => { values.delete(key) } })
  for (const [key, before] of Object.entries(snapshot.localStorage)) {
    if (key === DESKTOP_PERSISTENCE_VERSION_KEY) continue
    const after = values.get(key)
    if (before === after) continue
    if (key === LEGACY_UI_ZOOM_STORAGE_KEY && after === undefined && isValidStoredAppZoomLevel(before)) {
      const canonical = values.get(APP_ZOOM_STORAGE_KEY)
      if (canonical !== undefined && isValidStoredAppZoomLevel(canonical) &&
        normalizeAppZoomLevel(canonical) === normalizeAppZoomLevel(before)) continue
    }
    let preserved = false
    try {
      const expected = JSON.parse(before)
      // Only the workspace owner's declared version transition may replace metadata.
      if (key === WORKSPACE_STORAGE_KEY && expected?.version === 1) expected.version = WORKSPACE_STORAGE_VERSION
      preserved = after !== undefined && retained(expected, JSON.parse(after))
    } catch { /* Scalar changes are not lossless. */ }
    if (!preserved) throw new Error('Desktop schema owner would discard or replace saved data; migration requires explicit recovery')
  }
  if (report.status !== 'completed') throw new Error(`Desktop persistence migration is ${report.status}; migration requires explicit recovery`)
}

export function assertDesktopStoragePreserved(source: NativeStorageSnapshot, target: NativeStorageSnapshot): void {
  for (const [key, value] of Object.entries(source.localStorage)) {
    if (!Object.hasOwn(target.localStorage, key) || target.localStorage[key] !== value) throw new Error('Native localStorage lost saved values')
  }
  for (const database of source.indexedDB) {
    const actual = target.indexedDB.find(item => item.name === database.name)
    if (!actual || JSON.stringify(actual) !== JSON.stringify(database)) throw new Error('Native IndexedDB schema, count or saved values changed')
  }
}

async function exists(file: string): Promise<boolean> {
  try { await fs.lstat(file); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

const profileEntries = ['Local Storage', 'IndexedDB', 'Session Storage', 'WebStorage']

const loginPartitions = Object.values(ECHOFLOW_LOGIN_PROFILES)

const partitionDirectory = (partition: string) => partition.slice('persist:'.length)

const cookieFamily = /^Cookies(?:-journal|-wal|-shm)?$/

const browserPartitions = [INTERMEDIATE_WORKSPACE_BROWSER_PARTITION, LEGACY_WORKSPACE_BROWSER_PARTITION, WORKSPACE_BROWSER_PARTITION].map(partitionDirectory)

const browserCaches = new Set(['Cache', 'Code Cache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GPUCache'])

const loginRuntimeEntries = new Set([
  'Cache', 'Code Cache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GPUCache', 'blob_storage',
  'DIPS', 'DIPS-journal', 'Network Persistent State', 'Preferences', 'Shared Dictionary',
  'TransportSecurity', 'Trust Tokens', 'Trust Tokens-journal',
])

async function copyProfile(source: string, target: string, login?: EchoFlowLoginEndpoint): Promise<string> {
  await assertUnlinkedDirectoryPath(source)
  async function populated(file: string): Promise<boolean> {
    const stat = await fs.lstat(file)
    if (stat.isDirectory()) {
      for (const name of await fs.readdir(file)) if (await populated(path.join(file, name))) return true
      return false
    }
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unvalidated Chromium owner contains linked or special data')
    return stat.size > 0
  }
  for (const name of ['Service Worker', 'File System', 'Storage', 'databases']) {
    if (await exists(path.join(source, name)) && await populated(path.join(source, name))) throw new Error(`Restricted validation has no lossless ${name} persistence owner`)
  }
  await fs.mkdir(target, { mode: 0o700 })
  let profile = target
  if (login) {
    const partition = partitionDirectory(ECHOFLOW_LOGIN_PROFILES[login].partition)
    profile = path.join(target, 'Partitions', partition)
    await fs.mkdir(profile, { recursive: true, mode: 0o700 })
  } else {
    const partitions = path.join(source, 'Partitions')
    if (await exists(partitions)) {
      await assertUnlinkedDirectoryPath(partitions)
      for (const name of await fs.readdir(partitions)) {
        if (!browserPartitions.includes(name) && !loginPartitions.some(({ partition }) => partitionDirectory(partition) === name) && await populated(path.join(partitions, name))) {
          throw new Error('Restricted validation has no lossless Partitions persistence owner')
        }
      }
    }
  }
  async function copy(from: string, to: string): Promise<void> {
    const stat = await fs.lstat(from)
    if (stat.isDirectory()) {
      await fs.mkdir(to, { mode: 0o700 })
      for (const name of await fs.readdir(from)) await copy(path.join(from, name), path.join(to, name))
    } else {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Native profile validation rejects linked or special files')
      await fs.copyFile(from, to)
      await fs.chmod(to, 0o600)
    }
  }
  for (const name of profileEntries) if (await exists(path.join(source, name))) await copy(path.join(source, name), path.join(profile, name))
  if (login) {
    const entries = await fs.readdir(source)
    // A cold 0.7.7 login partition can have an uncheckpointed Chromium DIPS
    // database. Validate its SQLite family on the disposable profile only.
    const hasDipsWal = entries.includes('DIPS-wal') || entries.includes('DIPS-shm')
    if (hasDipsWal && !entries.includes('DIPS')) throw new Error('Incomplete login DIPS database')
    for (const name of entries) {
      if (profileEntries.includes(name) || name === 'Network' || cookieFamily.test(name)) continue
      if (hasDipsWal && /^DIPS(?:-wal|-shm|-journal)?$/.test(name)) {
        const file = path.join(source, name)
        const stat = await fs.lstat(file)
        if (!stat.isFile() || (name === 'DIPS' && !stat.size)) throw new Error('Invalid login DIPS database')
        await copy(file, path.join(profile, name))
        continue
      }
      if (await populated(path.join(source, name)) && !loginRuntimeEntries.has(name)) {
        throw new Error('Restricted validation has no lossless login partition persistence owner for this file')
      }
    }
    for (const prefix of ['', 'Network']) {
      const directory = path.join(source, prefix)
      if (!await exists(directory)) continue
      await assertUnlinkedDirectoryPath(directory)
      const names = await fs.readdir(directory)
      if (prefix) for (const name of names) {
        if (!cookieFamily.test(name) && !loginRuntimeEntries.has(name) && await populated(path.join(directory, name))) {
          throw new Error('Restricted validation has no lossless login network persistence owner for this file')
        }
      }
      const files = names.filter(name => cookieFamily.test(name))
      if (!files.length) continue
      if (!files.includes('Cookies')) throw new Error('Incomplete login cookie database')
      // An empty placeholder in the other layout must not shadow the real database.
      const contents = await Promise.all(files.map(name => populated(path.join(directory, name))))
      if (!contents.some(Boolean)) continue
      const destination = path.join(profile, prefix)
      if (prefix) await fs.mkdir(destination, { mode: 0o700 })
      for (const name of files) await copy(path.join(directory, name), path.join(destination, name))
    }
  }
  return profile
}

type DesktopValidationJournal = {
  sources: (StorageMigrationSource & { directories: { relative: string }[] })[]
  entries: { source: number; relative: string; destination: string; original: { digest: string }; published?: { digest: string } }[]
}

async function browserPartitionManifest(directory: string): Promise<VerifiedMigrationFile[] | undefined> {
  if (!await exists(directory)) return
  await assertUnlinkedDirectoryPath(directory)
  const tree = await fs.readdir(directory, { recursive: true, withFileTypes: true })
  for (const item of tree) {
    if (!item.isDirectory() && (!item.isFile() || (await fs.lstat(path.join(item.parentPath, item.name))).nlink !== 1)) {
      throw new Error('Browser partition contains linked or special data')
    }
  }
  const manifest = await migrationManifest(directory)
  if (manifest.length !== tree.length || manifest.some(item => item.kind === 'link')) throw new Error('Browser partition manifest does not cover the complete tree')
  return manifest
}

function matchesBrowserManifest(actual: VerifiedMigrationFile[] | undefined, expected: Map<string, VerifiedMigrationFile>): boolean {
  return actual !== undefined && actual.length === expected.size && actual.every(item => {
    const receipt = expected.get(item.relative)
    return receipt?.kind === item.kind && receipt.digest === item.digest
  })
}

const browserRuntimeDatabases = new Map([
  ['Trust Tokens', { version: '2', tables: ['trust_tokens_issuer_config', 'trust_tokens_toplevel_config', 'trust_tokens_issuer_toplevel_pair_config'] }],
  [path.join('Shared Dictionary', 'db'), { version: '4', tables: ['dictionaries'] }],
])

// The spellchecker can cache transport capabilities before the first navigation.
function isDictionaryServer(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  const { server, supports_spdy, network_stats, alternative_service } = entry
  if (typeof server !== 'string' || !/^https:\/\/(?:redirector|rr\d+---[a-z0-9-]+)\.gvt1\.com$/.test(server)) return false
  const stats = network_stats as { srtt?: number } | undefined
  if (stats && !Number.isSafeInteger(stats.srtt)) return false
  if (alternative_service !== undefined) {
    if (!Array.isArray(alternative_service) || !alternative_service.every(service =>
      typeof service?.expiration === 'string' && /^\d+$/.test(service.expiration) &&
      isDeepStrictEqual(service, { advertised_alpns: ['h3'], expiration: service.expiration, port: 443, protocol_str: 'quic' }))) return false
  }
  return isDeepStrictEqual(value, {
    server, anonymization: [],
    ...(supports_spdy !== undefined && { supports_spdy: true }),
    ...(stats && { network_stats: { srtt: stats.srtt } }),
    ...(alternative_service !== undefined && { alternative_service }),
  })
}

// Electron 42.7 on Linux persisted a single HTTPS origin after HTTP/2 negotiation.
function isHttpsTransportServer(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !('server' in value) || typeof value.server !== 'string') return false
  const { server } = value
  const url = URL.parse(server)
  if (url?.protocol !== 'https:' || url.origin !== server || url.port === '0') return false
  // Dictionary servers and lookalikes must never qualify through this fallback.
  const host = url.hostname
  if (host.includes('gvt1')) return false
  const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
  if (!host.startsWith('[') && (host.length > 253 || host.split('.').some(label => !dnsLabel.test(label)))) return false
  return isDeepStrictEqual(value, { server, anonymization: [], supports_spdy: true })
}

export function isBrowserNetworkState(data: Uint8Array, partition: string): boolean {
  let value
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
    value = JSON.parse(text)
    assertUnambiguousJson(text, fields => fields.at(-1) === 'version')
  } catch { return false }
  const qualities = value?.net?.network_qualities
  const properties = value?.net?.http_server_properties
  const servers = properties?.servers
  if (!Array.isArray(servers)) return false
  if (!servers.every(isDictionaryServer)) {
    if (process.platform !== 'linux' || partition !== partitionDirectory(LEGACY_WORKSPACE_BROWSER_PARTITION) ||
        servers.length !== 1 || !isHttpsTransportServer(servers[0]) || properties.supports_quic !== undefined) return false
  }
  const address = properties.supports_quic?.address
  const transport = typeof address === 'string' && isIP(address)
    ? { supports_quic: { address, used_quic: true } } : {}
  return !!qualities && typeof qualities === 'object' && !Array.isArray(qualities) &&
    Object.values(qualities).every(quality => typeof quality === 'string') &&
    isDeepStrictEqual(value, { net: { http_server_properties: { servers, version: 5, ...transport }, network_qualities: qualities } })
}

// A normal navigation creates a Chromium tracking-protection database, even
// when the site never saves any application data. Inspect only a private copy.
function assertBrowserNavigationMetadata(db: DatabaseSync) {
  const tables = {
    meta: ['key', 'value'],
    config: ['key', 'int_value'],
    bounces: ['site', 'first_user_activation_time', 'last_user_activation_time', 'first_bounce_time', 'last_bounce_time',
      'first_web_authn_assertion_time', 'last_web_authn_assertion_time'],
    popups: ['opener_site', 'popup_site', 'access_id', 'last_popup_time', 'is_current_interaction', 'is_authentication_interaction'],
  }
  const names = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all()
  if (!isDeepStrictEqual(names.map(row => row.name), Object.keys(tables).sort()) ||
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger', 'view') LIMIT 1").get() ||
    Object.entries(tables).some(([name, columns]) =>
      !isDeepStrictEqual(db.prepare(`PRAGMA main.table_xinfo('${name}')`).all().map(row => row.name), columns)) ||
    db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value !== '11' ||
    db.prepare("SELECT value FROM meta WHERE key = 'last_compatible_version'").get()?.value !== '11' ||
    db.prepare("SELECT 1 FROM meta WHERE key NOT IN ('version', 'last_compatible_version', 'mmap_status') LIMIT 1").get() ||
    db.prepare("SELECT 1 FROM config WHERE key IS NOT 'timer_last_fired' OR typeof(int_value) <> 'integer' LIMIT 1").get() ||
    db.prepare('SELECT 1 FROM popups LIMIT 1').get() ||
    db.prepare(`SELECT 1 FROM bounces WHERE typeof(site) <> 'text' OR site = ''
      OR typeof(first_user_activation_time) <> 'integer' OR typeof(last_user_activation_time) <> 'integer'
      OR first_user_activation_time <= 0 OR last_user_activation_time < first_user_activation_time
      OR first_bounce_time IS NOT NULL OR last_bounce_time IS NOT NULL
      OR first_web_authn_assertion_time IS NOT NULL OR last_web_authn_assertion_time IS NOT NULL LIMIT 1`).get()) {
    throw new Error('Browser partition contains unsupported navigation metadata')
  }
}

// Only admit known runtime files after both trees have matched the complete receipt.
async function browserRuntimeFile(directory: string, relative: string, work: string, legacyLinux: boolean): Promise<boolean> {
  const file = path.join(directory, relative)
  if (relative === 'Network Persistent State') return isBrowserNetworkState(await fs.readFile(file), path.basename(directory))
  if (relative === 'Preferences') {
    const data = await fs.readFile(file, 'utf8')
    let value
    try { value = JSON.parse(data) } catch { return false }
    const dictionaries = value?.spellcheck?.dictionaries
    return Array.isArray(dictionaries) && dictionaries.every(language => typeof language === 'string') &&
      isDeepStrictEqual(value, { spellcheck: { dictionaries, dictionary: '' } })
  }
  const parent = path.dirname(relative)
  const session = legacyLinux && parent === 'Session Storage'
  if (session || parent === path.join('Local Storage', 'leveldb')) {
    const name = path.basename(relative)
    if (name === 'LOG' || name === 'LOG.old') return true
    const size = (await fs.stat(file)).size
    if (name === 'LOCK') return size === 0
    const current = path.join(directory, parent, 'CURRENT')
    if (!await exists(current)) return false
    const manifest = (await fs.readFile(current, 'utf8')).trim()
    if (!/^MANIFEST-\d+$/.test(manifest) || !await exists(path.join(path.dirname(current), manifest))) return false
    if (name === 'CURRENT' || name === manifest) return true
    return session ? /^\d+\.log$/.test(name) : isLocalStorageVersionLog(file, size)
  }
  if (relative.startsWith(path.join('Shared Dictionary', 'cache') + path.sep)) return true
  // A read-only SQLite open can leave both of these alongside a checkpointed DIPS database.
  if (legacyLinux && (relative === 'DIPS-wal' || relative === 'DIPS-shm')) {
    return await exists(path.join(directory, 'DIPS')) && await exists(path.join(directory, 'DIPS-shm')) &&
      await exists(path.join(directory, 'DIPS-wal')) && (await fs.stat(path.join(directory, 'DIPS-wal'))).size === 0
  }
  const database = relative.replace(/-journal$/, '')
  const schema = browserRuntimeDatabases.get(database)
  if (!schema && !(legacyLinux && database === 'DIPS')) return false
  if (relative !== database) return (await fs.stat(file)).size === 0 && await exists(path.join(directory, database))
  const copy = await fs.mkdtemp(path.join(work, 'browser-runtime-'))
  const snapshot = path.join(copy, 'store')
  await fs.copyFile(file, snapshot)
  await validateDesktopSQLite(snapshot, checked => {
    const db = new DatabaseSync(checked, { readOnly: true })
    try {
      if (!schema) return assertBrowserNavigationMetadata(db)
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
      const allowed = new Set(['meta', 'sqlite_sequence', ...schema.tables])
      if (tables.some(row => !allowed.has(String(row.name))) ||
          db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value !== schema.version ||
          schema.tables.some(table => db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get())) {
        throw new Error('Browser partition contains unsupported or populated runtime storage')
      }
    } finally { db.close() }
  })
  return true
}

// Limit populated stores to the Chromium layout that the restricted reader can prove.
function assertBrowserCookieSchema(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA main.table_xinfo('cookies')").all().map(row => row.name)
  if (!isDeepStrictEqual(columns, [
    'creation_utc', 'host_key', 'top_frame_site_key', 'name', 'value', 'encrypted_value', 'path', 'expires_utc',
    'is_secure', 'is_httponly', 'last_access_utc', 'has_expires', 'is_persistent', 'priority', 'samesite',
    'source_scheme', 'source_port', 'last_update_utc', 'source_type', 'has_cross_site_ancestor',
  ]) || db.prepare("PRAGMA main.table_list('meta')").get()?.type !== 'table' ||
    db.prepare("SELECT value FROM main.meta WHERE key = 'version'").get()?.value !== '24' ||
    db.prepare("SELECT value FROM main.meta WHERE key = 'last_compatible_version'").get()?.value !== '24' ||
    db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type IN ('trigger', 'view') OR (type = 'table' AND name NOT IN ('meta', 'cookies')) LIMIT 1").get() ||
    db.prepare('SELECT 1 FROM main.cookies WHERE has_expires IS NOT 1 OR is_persistent IS NOT 1 LIMIT 1').get()) {
    throw new Error('Saved browser cookies require a restricted Chromium consumer for this schema')
  }
  // Expired rows must pass the same format checks before leaving either private copy.
  if (db.prepare("SELECT 1 FROM main.cookies WHERE top_frame_site_key IS NOT '' LIMIT 1").get()) {
    throw new Error('Restricted validation cannot verify partitioned browser cookies')
  }
  if (db.prepare(`SELECT 1 FROM main.cookies WHERE (
    typeof(expires_utc) = 'integer' AND expires_utc > 0 AND
    typeof(has_expires) = 'integer' AND typeof(is_persistent) = 'integer' AND
    typeof(creation_utc) = 'integer' AND typeof(last_access_utc) = 'integer' AND typeof(last_update_utc) = 'integer' AND
    typeof(host_key) = 'text' AND host_key <> '' AND typeof(path) = 'text' AND substr(path, 1, 1) = '/' AND
    typeof(name) = 'text' AND typeof(value) = 'text' AND typeof(encrypted_value) = 'blob' AND
    (length(encrypted_value) = 0 OR value = '') AND is_secure IN (0, 1) AND is_httponly IN (0, 1) AND
    samesite IN (-1, 0, 1, 2) AND priority IN (0, 1, 2) AND has_cross_site_ancestor IN (0, 1) AND
    source_scheme IN (0, 1, 2) AND source_type IN (0, 1, 2, 3) AND
    typeof(source_port) = 'integer' AND source_port BETWEEN -1 AND 65535
  ) IS NOT TRUE LIMIT 1`).get()) throw new Error('Invalid browser cookie record')
  // Match workspaceCookieRows' identity before expired duplicates can disappear.
  if (db.prepare(`SELECT 1 FROM main.cookies
    GROUP BY host_key, path, name, is_secure, is_httponly, samesite, expires_utc
    HAVING COUNT(*) > 1 LIMIT 1`).get()) throw new Error('Ambiguous browser cookie')
}

async function validateBrowserPartitions(binding: StorageBinding, journal: DesktopValidationJournal, work: string, pairedLinuxProfile?: string) {
  const { root } = binding
  const copies: { directory: string; profile: string; partition: string; count: number }[] = []
  for (const name of browserPartitions) {
    const relative = path.join('Partitions', name)
    const prefix = relative + path.sep
    const directory = path.join(root, relative)
    const sources: string[] = []
    let target: VerifiedMigrationFile[] | undefined
    for (const [index, source] of journal.sources.entries()) {
      if (source.destination || source.ownership === 'legacy-internal' || source.layout || source.archive) continue
      const original = await browserPartitionManifest(path.join(source.directory, relative))
      const recorded = source.directories.some(item => item.relative === relative)
      const expected = new Map<string, VerifiedMigrationFile>()
      for (const item of source.directories) {
        if (!item.relative.startsWith(prefix)) continue
        const leaf = item.relative.slice(prefix.length)
        expected.set(leaf, { relative: leaf, kind: 'directory' })
      }
      for (const entry of journal.entries) {
        if (entry.source !== index || !entry.relative.startsWith(prefix)) continue
        if (entry.destination !== entry.relative || entry.published?.digest !== entry.original.digest) throw new Error('Browser partition publication receipt changed')
        const leaf = entry.relative.slice(prefix.length)
        expected.set(leaf, { relative: leaf, kind: 'file', digest: entry.original.digest })
      }
      if (!recorded && !original && !expected.size) continue
      target ??= await browserPartitionManifest(directory)
      if (!recorded || !matchesBrowserManifest(original, expected) || !matchesBrowserManifest(target, expected)) {
        throw new Error(`Browser partition ${name} changed or is missing from the migration`)
      }
      sources.push(source.directory)
    }
    if (!target) continue

    const legacyLinux = process.platform === 'linux' && name === partitionDirectory(LEGACY_WORKSPACE_BROWSER_PARTITION) &&
      sources.length === 1 && (binding.selection === 'default' || sources[0] === pairedLinuxProfile)
    if (legacyLinux && target.some(item => item.relative === 'Session Storage' && item.kind === 'directory')) {
      await assertEmptySessionStorage(path.join(directory, 'Session Storage'))
    }
    // Every non-cookie store still needs its own lossless consumer.
    const databases = new Set<string>()
    for (const item of target) {
      if (item.kind !== 'file') continue
      const parent = path.dirname(item.relative)
      if (parent !== '.' && browserCaches.has(item.relative.split(path.sep)[0]!)) continue
      if ((parent !== '.' && parent !== 'Network') || !cookieFamily.test(path.basename(item.relative))) {
        if (await browserRuntimeFile(directory, item.relative, work, legacyLinux)) continue
        throw new Error('Restricted validation has no lossless browser partition persistence owner for this file')
      }
      databases.add(path.join(parent, 'Cookies'))
    }
    for (const database of databases) {
      const members = target.filter(item => item.kind === 'file' && path.dirname(item.relative) === path.dirname(database) && cookieFamily.test(path.basename(item.relative)))
      if (!members.some(item => item.relative === database)) throw new Error('Incomplete browser cookie database')
      const eligible = legacyLinux && databases.size === 1
      const stage = async (base: string) => {
        const directory = await fs.mkdtemp(path.join(work, 'browser-cookies-'))
        const profile = path.join(directory, 'profile')
        const partition = path.join(profile, relative)
        const file = path.join(partition, database)
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
        for (const item of members) await fs.copyFile(path.join(base, relative, item.relative), path.join(partition, item.relative))
        let count = 0
        await validateDesktopSQLite(file, checked => {
          const db = new DatabaseSync(checked, { readOnly: true })
          try {
            if (db.prepare("PRAGMA main.table_list('cookies')").get()?.type !== 'table') throw new Error('Unsupported browser cookie database schema')
            count = Number(db.prepare('SELECT COUNT(*) AS n FROM main.cookies').get()!.n)
            if (!count) return
            if (!eligible || resolveWorkspaceBrowserPartition(base) !== LEGACY_WORKSPACE_BROWSER_PARTITION) {
              throw new Error('Saved browser cookies require a restricted Chromium consumer')
            }
            assertBrowserCookieSchema(db)
          } finally { db.close() }
        })
        return { directory, profile, partition, count }
      }
      const published = await stage(root)
      if (published.count) copies.push(published, await stage(sources[0]!))
    }
  }
  return copies
}

async function prepareCookieRead(copy: string, cutoff: number, expiryMarkers: Map<bigint, number>, scope: 'login' | { browserCount: number }): Promise<number[]> {
  const owner = scope === 'login' ? 'login' : 'browser'
  const files = [path.join(copy, 'Cookies'), path.join(copy, 'Network', 'Cookies')]
  const databases: string[] = []
  for (const file of files) if (await exists(file)) databases.push(file)
  if (!databases.length) return []
  if (databases.length !== 1) throw new Error(`Conflicting ${owner} cookie databases`)
  // The caller has integrity-checked this private profile copy. Never rewrite a published database.
  const db = new DatabaseSync(databases[0]!, { enableForeignKeyConstraints: false })
  try {
    if (db.prepare("PRAGMA main.table_list('cookies')").get()?.type !== 'table' ||
      db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = 'cookies' COLLATE NOCASE LIMIT 1").get()) {
      throw new Error(`Unsupported ${owner} cookie database schema`)
    }
    // Chromium stores expiry in microseconds since 1601-01-01; Electron reports Unix seconds.
    const chromiumTime = (ms: bigint) => (ms + 11_644_473_600_000n) * 1000n
    const active = 'is_persistent = 1 AND expires_utc > ?'
    const since = chromiumTime(BigInt(cutoff))
    // shortcut: reject partitioned cookies until the native reader can prove their partition keys.
    if (scope === 'login' && db.prepare("SELECT 1 FROM pragma_table_info('cookies') WHERE name = 'top_frame_site_key'").get() &&
      db.prepare(`SELECT 1 FROM main.cookies WHERE ${active} AND top_frame_site_key IS NOT '' LIMIT 1`).get(since)) {
      throw new Error(`Restricted validation cannot verify partitioned ${owner} cookies`)
    }
    db.exec('BEGIN')
    const select = db.prepare(`SELECT rowid, expires_utc FROM main.cookies WHERE ${active}`)
    select.setReadBigInts(true)
    const rows = select.all(since)
    if (scope !== 'login') {
      // Keep Chromium's clock out of the proof, including when every saved row has expired.
      const expired = db.prepare(`DELETE FROM main.cookies WHERE is_persistent = 1 AND has_expires = 1
        AND typeof(expires_utc) = 'integer' AND expires_utc > 0 AND expires_utc <= ?`).run(since)
      if (!scope.browserCount || rows.length + Number(expired.changes) !== scope.browserCount ||
        db.prepare('SELECT COUNT(*) AS n FROM main.cookies').get()?.n !== rows.length) {
        throw new Error('Cannot verify all saved browser cookies')
      }
    }
    const expirations: number[] = []
    const update = db.prepare('UPDATE main.cookies SET expires_utc = ? WHERE rowid = ?')
    for (const { rowid, expires_utc } of rows) {
      if (typeof rowid !== 'bigint' || typeof expires_utc !== 'bigint') throw new Error(`Invalid ${owner} cookie expiry`)
      let marker = expiryMarkers.get(expires_utc)
      if (marker === undefined) {
        // A shared, injective mapping preserves exact original expiry in Chromium's per-cookie proof.
        marker = Math.floor(cutoff / 1000) + 86_400 + expiryMarkers.size
        expiryMarkers.set(expires_utc, marker)
      }
      if (update.run(chromiumTime(BigInt(marker) * 1000n), rowid).changes !== 1) throw new Error(`Could not prepare saved ${owner} cookie expiry`)
      expirations.push(marker)
    }
    db.exec('COMMIT')
    return expirations
  } finally { db.close() }
}

function levelDBChecksum(type: number, payload: Buffer): number {
  let crc = 0xffffffff
  for (const byte of Buffer.concat([Buffer.from([type]), payload])) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0)
  }
  crc = (~crc) >>> 0
  return (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0
}

export async function assertEmptySessionStorage(directory: string): Promise<void> {
  const saved = new Map<string, Buffer>()
  for (const name of (await fs.readdir(directory)).sort()) {
    if (/\.(?:ldb|sst)$/.test(name)) throw new Error('Compacted sessionStorage requires a namespace-aware recovery owner')
    if (!/^\d+\.log$/.test(name)) continue
    const log = await fs.readFile(path.join(directory, name))
    let fragments: Buffer[] = []
    for (let offset = 0; offset < log.length;) {
      const remaining = 32768 - offset % 32768
      if (remaining < 7) { offset += remaining; continue }
      if (offset + 7 > log.length) throw new Error('Truncated sessionStorage log')
      const checksum = log.readUInt32LE(offset)
      const length = log.readUInt16LE(offset + 4)
      const type = log[offset + 6]!
      if (!checksum && !length && !type) {
        if (log.subarray(offset, Math.min(log.length, offset + remaining)).some(byte => byte !== 0)) throw new Error('Invalid sessionStorage log padding')
        offset += remaining
        continue
      }
      if (length > remaining - 7 || offset + 7 + length > log.length || type < 1 || type > 4) throw new Error('Invalid sessionStorage log record')
      const payload = log.subarray(offset + 7, offset + 7 + length)
      if (levelDBChecksum(type, payload) !== checksum) throw new Error('Corrupt sessionStorage log checksum')
      offset += 7 + length
      if ((type === 1 || type === 2) && fragments.length || (type === 3 || type === 4) && !fragments.length) throw new Error('Invalid sessionStorage log fragments')
      fragments.push(payload)
      if (type === 2 || type === 3) continue
      const batch = Buffer.concat(fragments)
      fragments = []
      if (batch.length < 12) throw new Error('Invalid sessionStorage write batch')
      const count = batch.readUInt32LE(8)
      let cursor = 12
      const field = () => {
        let length = 0
        let shift = 0
        let byte: number
        do {
          if (cursor >= batch.length || shift > 28) throw new Error('Invalid sessionStorage field length')
          byte = batch[cursor++]!
          length += (byte & 127) * 2 ** shift
          shift += 7
        } while (byte & 128)
        if (cursor + length > batch.length) throw new Error('Truncated sessionStorage field')
        const result = batch.subarray(cursor, cursor + length)
        cursor += length
        return result
      }
      for (let index = 0; index < count; index++) {
        const tag = batch[cursor++]
        if (tag !== 0 && tag !== 1) throw new Error('Invalid sessionStorage write operation')
        const rawKey = field()
        const key = rawKey.toString('utf8')
        if (!Buffer.from(key).equals(rawKey)) throw new Error('Unsupported sessionStorage key')
        if (tag === 0) saved.delete(key)
        else saved.set(key, field())
      }
      if (cursor !== batch.length) throw new Error('Invalid sessionStorage batch count')
    }
    if (fragments.length) throw new Error('Incomplete sessionStorage log record')
  }
  for (const key of saved.keys()) {
    if (key !== 'version' && key !== 'next-map-id' && !key.startsWith('namespace-')) throw new Error('Saved sessionStorage requires a namespace-aware recovery owner')
  }
}

const localStorageVersionEntry = Buffer.from('\x01\x07VERSION\x011')

async function isLocalStorageVersionLog(file: string, size: number): Promise<boolean> {
  if (!/^\d+\.log$/.test(path.basename(file)) || size !== 19 + localStorageVersionEntry.length) return false
  const log = await fs.readFile(file)
  if (log.length !== size || log.readUInt16LE(4) !== size - 7 || log[6] !== 1 || log.readUInt32LE(15) !== 1) return false
  return log.subarray(19).equals(localStorageVersionEntry) && log.readUInt32LE(0) === levelDBChecksum(1, log.subarray(7))
}

async function validateProfileFiles(profile: string, url: string): Promise<{ local: boolean; indexed: boolean }> {
  let local = false
  let indexed = false
  async function inspect(directory: string): Promise<void> {
    const names = await fs.readdir(directory)
    for (const name of names) {
      const file = path.join(directory, name)
      const stat = await fs.lstat(file)
      if (name === 'CURRENT') {
        if (!stat.isFile()) throw new Error('Invalid Chromium LevelDB manifest pointer')
        const manifest = (await fs.readFile(file, 'utf8')).trim()
        if (!/^MANIFEST-\d+$/.test(manifest) || !names.includes(manifest) || !(await fs.lstat(path.join(directory, manifest))).isFile()) {
          throw new Error('Invalid Chromium LevelDB manifest')
        }
      }
      if (stat.isDirectory()) { await inspect(file); continue }
      if (/\.(?:ldb|sst|log)$/.test(name) && stat.size > 0) {
        if (file.startsWith(path.join(profile, 'Local Storage') + path.sep)) {
          if (await isLocalStorageVersionLog(file, stat.size)) {
            if (!names.includes('CURRENT')) throw new Error('Missing Chromium LevelDB manifest pointer')
          } else local = true
        }
        indexed ||= file.startsWith(path.join(profile, 'IndexedDB') + path.sep)
      }
      const handle = await fs.open(file, 'r')
      const header = Buffer.alloc(16)
      try { await handle.read(header, 0, 16, 0) } finally { await handle.close() }
      if (header.equals(Buffer.from('SQLite format 3\0'))) await validateDesktopSQLite(file)
      else if (['Cookies', 'Login Data', 'DIPS'].includes(name) && stat.size) throw new Error('Invalid Chromium SQLite database')
    }
  }
  await inspect(profile)
  const sessionStorage = path.join(profile, 'Session Storage')
  if (await exists(sessionStorage)) await assertEmptySessionStorage(sessionStorage)
  const webStorage = path.join(profile, 'WebStorage')
  if (await exists(webStorage)) {
    const files = await fs.readdir(webStorage)
    if (files.some(name => !/^QuotaManager(?:-journal|-wal|-shm)?$/.test(name))) throw new Error('Restricted validation has no lossless named-bucket storage owner')
    if (files.includes('QuotaManager')) {
      const quota = new DatabaseSync(path.join(webStorage, 'QuotaManager'), { readOnly: true })
      try {
        const version = quota.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value
        if (!/^\d+$/.test(String(version)) || Number(version) > 11) throw new Error('Unsupported Chromium quota schema')
        const origin = new URL(url).protocol === 'file:' ? 'file:///' : `${new URL(url).origin}/`
        for (const bucket of quota.prepare('SELECT storage_key, name FROM buckets').all()) {
          if (bucket.name !== '_default' || bucket.storage_key !== origin) throw new Error('Saved storage bucket or origin has no restricted persistence owner')
        }
      } finally { quota.close() }
    }
  }
  return { local, indexed }
}

async function rejectNativeCorruption(profile: string): Promise<void> {
  async function inspect(directory: string): Promise<void> {
    for (const name of await fs.readdir(directory)) {
      const file = path.join(directory, name)
      if ((await fs.lstat(file)).isDirectory()) await inspect(file)
      else if (/^LOG(?:\.old)?$/.test(name) && /corrupt|checksum mismatch|IO error|repairing|discarding/i.test(await fs.readFile(file, 'utf8'))) throw new Error('Chromium reported persistent storage corruption')
    }
  }
  await inspect(profile)
}

export async function runRestrictedStorageChild(request: StorageValidationRequest, executable: string, entry: string): Promise<NativeStorageSnapshot> {
  const requestFile = path.join(request.directory, 'request.json')
  await fs.writeFile(requestFile, JSON.stringify(request), { flag: 'wx', mode: 0o600 })
  const home = path.join(request.directory, 'home')
  await fs.mkdir(home, { mode: 0o700 })
  // Do not forward provider credentials, NODE_OPTIONS, Electron flags or launch controls.
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
    APPDATA: home, LOCALAPPDATA: home, TMPDIR: request.directory, TMP: request.directory, TEMP: request.directory }
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'LANG']) if (process.env[name]) env[name] = process.env[name]
  if (process.platform === 'linux' && env.DISPLAY) {
    // Xlib's default and relative authority paths must survive the isolated HOME and cwd.
    const authority = process.env.XAUTHORITY ?? path.join(homedir(), '.Xauthority')
    env.XAUTHORITY = authority && !path.isAbsolute(authority) ? path.resolve(authority) : authority
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, [entry, `--echoflow-storage-validation-request=${requestFile}`, '--disable-gpu', '--disable-dev-shm-usage'], {
      cwd: request.directory, env, stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
    })
    let diagnostic = ''
    let timedOut = false
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + String(chunk)).slice(-32_768) })
    const timeout = setTimeout(() => {
      timedOut = true
      if (process.platform !== 'win32' && child.pid) { try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') } }
      else if (child.pid) spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    }, 60_000)
    child.once('error', error => { clearTimeout(timeout); reject(error) })
    child.once('close', code => {
      clearTimeout(timeout)
      if (timedOut) reject(new Error('Restricted native storage validation timed out'))
      else if (code !== 0) reject(new Error('Restricted native storage validation failed; no ordinary runtime was started'))
      else if (/corrupt|checksum mismatch|IO error|Failed to open.*(?:database|leveldb)/i.test(diagnostic)) reject(new Error('Native profile reader reported storage corruption'))
      else resolve()
    })
  })
  await rejectNativeCorruption(request.profile)
  return JSON.parse(await fs.readFile(path.join(request.directory, 'result.json'), 'utf8')) as NativeStorageSnapshot
}

export async function validateRestrictedDesktopStorage(binding: StorageBinding, options: { executable?: string; childEntry?: string; pairedLinuxProfile?: string } = {}): Promise<void> {
  const status = await readStorageMigrationStatus(binding)
  if (status?.state !== 'validation-required' || !status.id || !/^[a-f0-9-]{36}$/.test(status.id)) throw new Error('Native validation requires the current published migration transaction')
  const transaction = path.join(binding.internalDir, 'migrations', status.id)
  await assertUnlinkedDirectoryPath(transaction)
  const cutoff = Date.now()
  const expiryMarkers = new Map<bigint, number>()
  const work = await fs.mkdtemp(path.join(transaction, 'native-validation-'))
  await fs.chmod(work, 0o700)
  try {
    const journal = JSON.parse(await fs.readFile(path.join(transaction, 'journal.json'), 'utf8')) as DesktopValidationJournal
    const browserCopies = await validateBrowserPartitions(binding, journal, work, options.pairedLinuxProfile)
    resolveWorkspaceBrowserPartition(binding.root)
    // Executed via the installed Electron binary, not a user-supplied script or renderer.
    const validatorModule = './storage-validation.cjs'
    const childEntry = options.childEntry ?? require.resolve(validatorModule)
    if (!await exists(childEntry)) throw new Error('Packaged restricted storage validator is missing')
    if (browserCopies.length) {
      const workspaceCookieKey = randomBytes(32).toString('hex')
      const browserExpiries = new Map<bigint, number>()
      let published: string | undefined
      for (const { directory, profile, partition, count } of browserCopies) {
        const expirations = await prepareCookieRead(partition, cutoff, browserExpiries, { browserCount: count })
        const request = { version: 1 as const, directory, profile, url: 'about:blank', workspaceCookieKey }
        const proof = (await runRestrictedStorageChild(request, options.executable ?? process.execPath, childEntry)).browserCookies
        if (!proof || proof.cookieCount !== expirations.length || typeof proof.cookieDigest !== 'string' || !/^[a-f0-9]{64}$/.test(proof.cookieDigest)) {
          throw new Error('Chromium could not read all saved browser cookies')
        }
        const expiryDigest = createHmac('sha256', Buffer.from(workspaceCookieKey, 'hex')).update(JSON.stringify(expirations.sort())).digest('hex')
        if (proof.cookieExpiryDigest !== expiryDigest) throw new Error('Chromium could not read saved browser cookie expiry')
        if (!expirations.length && proof.cookieDigest !== expiryDigest) throw new Error('Invalid empty browser cookie proof')
        if (published && proof.cookieDigest !== published) throw new Error('Native browser cookies changed during migration')
        published = proof.cookieDigest
      }
    }
    const desktopRoot = path.dirname(path.dirname(childEntry))
    const entry = resolveRendererEntry({ isPackaged: desktopRoot.endsWith('.asar'), appRoot: desktopRoot, env: process.env })
    const url = /^http:/.test(entry) ? new URL(entry).toString() : pathToFileURL(entry).toString()
    const consume = async (source: string, name: string) => {
      const directory = path.join(work, name)
      await fs.mkdir(directory, { mode: 0o700 })
      const profile = path.join(directory, 'profile')
      await copyProfile(source, profile)
      const disk = await validateProfileFiles(profile, url)
      const snapshot = await runRestrictedStorageChild({ version: 1, directory, profile, url }, options.executable ?? process.execPath, childEntry)
      validateDesktopStorageSnapshot(snapshot)
      // shortcut: Chromium has no independent LevelDB count API; refuse an empty
      // recovered store with saved disk records rather than certify data loss.
      if (disk.local && !Object.keys(snapshot.localStorage).length) throw new Error('Saved LevelDB records were not consumed at the actual renderer origin')
      if (disk.indexed && !snapshot.indexedDB.length) throw new Error('Saved IndexedDB databases were not consumed at the actual renderer origin')
      return snapshot
    }
    const proofKey = randomBytes(32).toString('hex')
    const consumeLogins = async (root: string, name: string) => {
      const snapshots = new Map<EchoFlowLoginEndpoint, NonNullable<NativeStorageSnapshot['login']>>()
      for (const login of loginPartitions) {
        const source = path.join(root, 'Partitions', partitionDirectory(login.partition))
        if (!await exists(source)) continue
        const directory = path.join(work, `${name}-${login.endpoint}`)
        await fs.mkdir(directory, { mode: 0o700 })
        const profile = path.join(directory, 'profile')
        const partition = await copyProfile(source, profile, login.endpoint)
        const disk = await validateProfileFiles(partition, login.url)
        const expirations = await prepareCookieRead(partition, cutoff, expiryMarkers, 'login')
        const result = (await runRestrictedStorageChild({ version: 1, directory, profile, url: login.url, login: { endpoint: login.endpoint, proofKey } }, options.executable ?? process.execPath, childEntry)).login
        if (!result) throw new Error('Missing restricted login storage proof')
        if (result.cookieCount !== expirations.length) throw new Error('Chromium could not read all saved login cookies')
        const expiryDigest = createHmac('sha256', Buffer.from(proofKey, 'hex')).update(JSON.stringify(expirations.sort())).digest('hex')
        if (result.cookieExpiryDigest !== expiryDigest) throw new Error('Chromium could not read saved login cookie expiry')
        if (disk.local && !result.localCount) throw new Error('Chromium could not read saved login localStorage')
        if (disk.indexed && !result.indexedCount) throw new Error('Chromium could not read saved login IndexedDB')
        snapshots.set(login.endpoint, result)
      }
      return snapshots
    }
    const target = await consume(binding.root, 'published')
    const targetLogins = await consumeLogins(binding.root, 'published')
    for (const [index, source] of journal.sources.entries()) {
      if (source.destination || source.ownership === 'legacy-internal' || source.layout || source.archive) continue
      const before = await consume(source.directory, `source-${index}`)
      assertDesktopStoragePreserved(before, target)
      for (const [endpoint, saved] of await consumeLogins(source.directory, `source-${index}`)) {
        const current = targetLogins.get(endpoint)
        if (!current || saved.cookieDigest !== current.cookieDigest) throw new Error('Native login cookies changed during migration')
        if (saved.storageDigest !== current.storageDigest) throw new Error('Native login localStorage or IndexedDB changed during migration')
      }
    }
  } finally { await fs.rm(work, { recursive: true, force: true }) }
}
