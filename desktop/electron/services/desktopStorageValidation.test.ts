// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { buildEchoFlowOwnershipMarker, resolveStorageBinding } from '../../../src/utils/echoFlowConfigRoot'
import { PRODUCT_IDENTITY } from '../../../src/utils/productIdentity.generated'
import { completeStorageMigration, executeStorageMigration } from '../../../src/services/storageMigration'
import * as inventory from '../../../src/server/migrationInventory'
import { createStorageMigrationHooks } from '../../../src/services/storageMigrationValidation'
import { CURRENT_PROVIDER_INDEX_SCHEMA_VERSION } from '../../../src/server/services/persistentStorageMigrations'
import { APP_ZOOM_STORAGE_KEY, LEGACY_UI_ZOOM_STORAGE_KEY } from '../../src/lib/appZoomLevel'
import { CURRENT_DESKTOP_PERSISTENCE_SCHEMA_VERSION, DESKTOP_PERSISTENCE_VERSION_KEY, runDesktopPersistenceMigrations } from '../../src/lib/persistenceMigrations'
import { WORKSPACE_STORAGE_KEY, WORKSPACE_STORAGE_VERSION } from '../../src/lib/workspace/storageKey'
import { LEGACY_WORKSPACE_BROWSER_PARTITION, WORKSPACE_BROWSER_PARTITION } from '../../src/lib/workspace/browserGuestContract'
import { discoverDesktopStorage, initializeDesktopStorage } from './desktopStorageStartup'
import { assertDesktopStoragePreserved, createDesktopStorageHooks, isBrowserNetworkState, runRestrictedStorageChild, validateDesktopSQLite, validateDesktopStorageSnapshot, validateRestrictedDesktopStorage, type NativeStorageSnapshot } from './desktopStorageValidation'

const directories: string[] = []
afterEach(async () => { for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true }) })
async function fixture(): Promise<string> {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-native-validation-')))
  directories.push(directory)
  return directory
}
function snapshot(localStorage: Record<string, string> = {}): NativeStorageSnapshot { return { localStorage, indexedDB: [] } }
async function digest(file: string) { return createHash('sha256').update(await fs.readFile(file)).digest('hex') }

describe('production desktop storage validators', () => {
  it.skipIf(process.platform !== 'linux')('only desktop bootstrap requests zygote inspection with the current host PID', async () => {
    const binding = resolveStorageBinding({ env: {}, roots: [await fixture()] })
    const check = vi.spyOn(inventory, 'assertMigrationQuiescent').mockRejectedValue(new Error('occupied'))
    try {
      const roots = [binding.root, path.join(binding.root, 'source')]
      await expect(createDesktopStorageHooks(binding).assertQuiescent(roots)).rejects.toThrow('occupied')
      expect(check).toHaveBeenLastCalledWith(roots, [process.pid], undefined, 'desktop-bootstrap')
      await expect(createStorageMigrationHooks(binding).assertQuiescent(roots)).rejects.toThrow('occupied')
      expect(check).toHaveBeenLastCalledWith(roots, [process.pid])
    } finally { check.mockRestore() }
  })

  it('wires the production JSON schema owner and rejects a future provider schema', async () => {
    const binding = resolveStorageBinding({ env: {}, roots: [await fixture()] })
    const hooks = createDesktopStorageHooks(binding)
    const upgraded = hooks.upgradeJson!('echoflow-code/providers.json', { schemaVersion: 1, providers: [], activeId: null, unknown: { preserved: true } }) as Record<string, unknown>
    expect(upgraded.schemaVersion).toBe(CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
    expect(upgraded.unknown).toEqual({ preserved: true })
    expect(() => hooks.upgradeJson!('echoflow-code/providers.json', { schemaVersion: 999, providers: [] })).toThrow(/schema/)
    expect(hooks.permissions?.preflight).toBeTypeOf('function')
    if (process.platform !== 'darwin') expect(hooks.prepareResources).toBeUndefined()
  })

  it('validates real SQLite WAL records without changing any frozen bytes', async () => {
    const directory = await fixture()
    const database = path.join(directory, 'saved.sqlite')
    const writer = new DatabaseSync(database)
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE saved (value TEXT); INSERT INTO saved VALUES ('retained')")
    const frozen = path.join(directory, 'frozen')
    await fs.mkdir(frozen)
    for (const suffix of ['', '-wal', '-shm']) await fs.copyFile(database + suffix, path.join(frozen, 'saved.sqlite') + suffix)
    writer.close()
    const files = await fs.readdir(frozen)
    const before = await Promise.all(files.map(name => digest(path.join(frozen, name))))
    await validateDesktopSQLite(path.join(frozen, 'saved.sqlite'), copy => {
      expect(copy).not.toBe(path.join(frozen, 'saved.sqlite'))
      const consumer = new DatabaseSync(copy, { readOnly: true })
      try { expect(consumer.prepare('SELECT value FROM saved').get()).toEqual({ value: 'retained' }) } finally { consumer.close() }
    })
    await expect(validateDesktopSQLite(path.join(frozen, 'saved.sqlite'), () => { throw new Error('consumer rejected snapshot') })).rejects.toThrow('consumer rejected snapshot')
    expect(await fs.readdir(frozen)).toEqual(files)
    expect(await Promise.all(files.map(name => digest(path.join(frozen, name))))).toEqual(before)
    const reader = new DatabaseSync(path.join(frozen, 'saved.sqlite'), { readOnly: true })
    try { expect(reader.prepare('SELECT value FROM saved').get()).toEqual({ value: 'retained' }) } finally { reader.close() }
  })

  it.each(['wal', 'wal and shm', 'orphan', 'unknown', 'invalid database', 'directory'])('checks a 0.7.7 login DIPS database with %s', { timeout: 20_000 }, async variant => {
    const home = await fixture()
    const source = path.join(home, 'source')
    const binding = resolveStorageBinding({ env: {}, roots: [path.join(home, 'target')] })
    const relative = path.join('Partitions', 'echoflow-dedicated-login', 'DIPS')
    const database = path.join(source, relative)
    await fs.mkdir(path.dirname(database), { recursive: true })
    await fs.writeFile(path.join(source, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
    const writer = new DatabaseSync(path.join(home, 'live'))
    const suffixes = variant === 'wal and shm' ? ['', '-wal', '-shm'] : ['', '-wal']
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE bounces(site TEXT); INSERT INTO bounces VALUES ('fixture')")
      for (const suffix of suffixes) await fs.copyFile(path.join(home, 'live') + suffix, database + suffix)
    } finally { writer.close() }
    expect((await fs.stat(database + '-wal')).size).toBeGreaterThan(0)
    const hooks = { ...createDesktopStorageHooks(binding), platform: 'linux' as const, assertQuiescent: async () => {} }
    const migration = await executeStorageMigration({ binding, sources: [{ directory: source, markerRoot: source }], hooks })
    expect(migration.state, migration.issues.join('\n')).toBe('validation-required')
    const published = path.join(binding.root, relative)
    if (variant === 'orphan') await fs.unlink(published)
    if (variant === 'unknown') await fs.writeFile(published + '-other', 'unrecognized')
    if (variant === 'invalid database') await fs.writeFile(published, 'invalid')
    if (variant === 'directory') await fs.mkdir(published + '-shm')
    const childEntry = path.join(home, 'reader.cjs')
    // Only the empty renderer and login responses are simulated. SQLite and migration use real files.
    await fs.writeFile(childEntry, `
      const { login } = JSON.parse(require('node:fs').readFileSync('request.json', 'utf8'))
      const result = { localStorage: {}, indexedDB: [] }
      if (login) result.login = {
        cookieCount: 0, localCount: 0, indexedCount: 0, cookieDigest: 'empty', storageDigest: 'empty',
        cookieExpiryDigest: require('node:crypto').createHmac('sha256', Buffer.from(login.proofKey, 'hex')).update('[]').digest('hex')
      }
      require('node:fs').writeFileSync('result.json', JSON.stringify(result))
    `)
    const validation = validateRestrictedDesktopStorage(binding, { executable: process.execPath, childEntry })
    if (variant !== 'wal' && variant !== 'wal and shm') {
      await expect(validation).rejects.toThrow(/login partition|DIPS|Invalid Chromium SQLite/)
      return
    }
    await validation
    for (const suffix of suffixes) expect(await digest(published + suffix)).toBe(await digest(database + suffix))
    await validateDesktopSQLite(published, copy => {
      const db = new DatabaseSync(copy, { readOnly: true })
      try { expect(db.prepare('SELECT site FROM bounces').get()?.site).toBe('fixture') } finally { db.close() }
    })
  })

  it('rejects corrupt SQLite and removes its disposable snapshot', async () => {
    const directory = await fixture()
    const file = path.join(directory, 'broken.sqlite')
    await fs.writeFile(file, Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(1024, 0xff)]))
    await expect(validateDesktopSQLite(file)).rejects.toThrow()
    expect(await fs.readdir(directory)).toEqual(['broken.sqlite'])
  })

  it('rejects linked SQLite inputs without following them', async () => {
    const directory = await fixture()
    const original = path.join(directory, 'original')
    await fs.writeFile(original, 'not a database')
    const linked = path.join(directory, 'linked')
    await fs.symlink(original, linked)
    await expect(validateDesktopSQLite(linked)).rejects.toThrow(/independent/)
    expect(await fs.readFile(original, 'utf8')).toBe('not a database')
  })

  it('consumes saved current-schema values while retaining unknown fields and input bytes', () => {
    const stored = snapshot({ [DESKTOP_PERSISTENCE_VERSION_KEY]: String(CURRENT_DESKTOP_PERSISTENCE_SCHEMA_VERSION),
      [WORKSPACE_STORAGE_KEY]: JSON.stringify({ version: WORKSPACE_STORAGE_VERSION, sessions: { saved: { tabs: [{ id: 'file', kind: 'file', path: '/fixture', unknown: true }] } }, unknown: { keep: [1, 2] } }),
      'cc-haha-open-target-preferences': '{"editor":"vscode","unknown":{"keep":true}}',
      'third-party-key': '{"unknown":true}', 'opaque-value': 'retained',
    })
    const before = JSON.stringify(stored)
    validateDesktopStorageSnapshot(stored)
    expect(JSON.stringify(stored)).toBe(before)
  })

  it.each([
    [WORKSPACE_STORAGE_KEY, '{"version":2,"sideWidth":640,"bottomHeight":300,"sessions":{},"extra":1}'],
    ['agentmates-open-tabs', '{"openTabs":[],"activeTabId":null}'],
    ['agentmates-session-runtime', '{}'],
  ])('accepts an empty %s saved by the renderer on both cold starts', (key, bytes) => {
    const stored = snapshot({ [key]: bytes })
    for (const launch of [1, 2]) {
      expect(() => validateDesktopStorageSnapshot(stored), `launch ${launch}`).not.toThrow()
      expect(stored.localStorage[key]).toBe(bytes)
    }
  })

  it('allows the workspace owner to advance v1 metadata while retaining saved tabs and unknown fields', () => {
    const workspace = { version: 1, unknown: { keep: true }, sessions: { saved: { unknown: 'kept', tabs: [
      { id: 'file', kind: 'file', path: '/fixture', unknown: { preserved: true } },
      { id: 'review', kind: 'review', unknown: [1, 2] },
    ] } } }
    const stored = snapshot({ [WORKSPACE_STORAGE_KEY]: JSON.stringify(workspace) })
    const before = JSON.stringify(stored)
    expect(() => validateDesktopStorageSnapshot(stored)).not.toThrow()
    expect(JSON.stringify(stored)).toBe(before)
    const stale = { ...workspace, sessions: { saved: { tabs: [...workspace.sessions.saved.tabs, { id: 'stale', kind: 'terminal', runtimeId: 'not-live', unknown: true }] } } }
    expect(() => validateDesktopStorageSnapshot(snapshot({ [WORKSPACE_STORAGE_KEY]: JSON.stringify(stale) }))).toThrow(/discard/)
  })

  it('allows legacy UI zoom retirement only when its value survives in canonical app zoom', () => {
    const stored = snapshot({ [LEGACY_UI_ZOOM_STORAGE_KEY]: '1.25' })
    expect(() => validateDesktopStorageSnapshot(stored)).not.toThrow()
    expect(stored.localStorage).toEqual({ [LEGACY_UI_ZOOM_STORAGE_KEY]: '1.25' })

    const values = new Map(Object.entries(stored.localStorage))
    const report = runDesktopPersistenceMigrations({
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value) },
      removeItem: key => { values.delete(key) },
    })
    expect(report.status).toBe('completed')
    expect(values.get(APP_ZOOM_STORAGE_KEY)).toBe('1.25')
    expect(values.has(LEGACY_UI_ZOOM_STORAGE_KEY)).toBe(false)
    expect(() => validateDesktopStorageSnapshot(snapshot({ ...stored.localStorage, 'agentmates-open-tabs': '{broken' }))).toThrow(/discard/)
    expect(() => validateDesktopStorageSnapshot(snapshot({ [LEGACY_UI_ZOOM_STORAGE_KEY]: '4' }))).toThrow(/discard/)
    expect(() => validateDesktopStorageSnapshot(snapshot({ [LEGACY_UI_ZOOM_STORAGE_KEY]: '1.25', [APP_ZOOM_STORAGE_KEY]: '1.5' }))).toThrow(/discard/)
    expect(() => validateDesktopStorageSnapshot(snapshot({ [LEGACY_UI_ZOOM_STORAGE_KEY]: '1.251', [APP_ZOOM_STORAGE_KEY]: '1.25' }))).not.toThrow()
  })

  it.each(['999', '-1', 'corrupt'])('blocks unsupported desktop schema %s rather than pretending the getter succeeded', version => {
    expect(() => validateDesktopStorageSnapshot(snapshot({ [DESKTOP_PERSISTENCE_VERSION_KEY]: version }))).toThrow(/schema/)
  })

  it('rejects a pending preference copy whose destination is missing without changing the snapshot', () => {
    const stored = snapshot({
      'echoflow-code-app-zoom': '1.25',
      [`agentmates.persistence.legacyCopied.${APP_ZOOM_STORAGE_KEY}`]: 'pending',
    })
    const before = JSON.stringify(stored)
    expect(() => validateDesktopStorageSnapshot(stored)).toThrow(/persistence migration.*blocked/)
    expect(JSON.stringify(stored)).toBe(before)
  })

  it('blocks corrupt saved JSON, destructive normalization and future workspace versions', () => {
    expect(() => validateDesktopStorageSnapshot(snapshot({ 'agentmates-open-tabs': '{broken' }))).toThrow(/discard/)
    expect(() => validateDesktopStorageSnapshot(snapshot({ 'agentmates-session-runtime': '{"saved":{"modelId":"a","providerId":null,"unknown":true},"broken":{}}' }))).toThrow(/discard/)
    expect(() => validateDesktopStorageSnapshot(snapshot({ [WORKSPACE_STORAGE_KEY]: '{"version":999,"sessions":{}}' }))).toThrow(/schema/)
  })

  it('requires every original localStorage value and IDB schema, record and count', () => {
    const source: NativeStorageSnapshot = { localStorage: { saved: 'value' }, indexedDB: [{ name: 'saved', version: 2, stores: [{ name: 'records', keyPath: 'id', autoIncrement: false, indexes: [], records: [{ id: 1, unknown: 'kept' }] }] }] }
    const target = structuredClone(source)
    target.localStorage.extra = 'allowed'
    expect(() => assertDesktopStoragePreserved(source, target)).not.toThrow()
    target.indexedDB[0]!.stores[0]!.records = []
    expect(() => assertDesktopStoragePreserved(source, target)).toThrow(/IndexedDB/)
    expect(() => assertDesktopStoragePreserved(source, snapshot())).toThrow(/localStorage/)
  })

  it('never opens selective shared parents or archived roots as complete Chromium profiles', async () => {
    const home = await fixture()
    const root = path.join(home, 'selected')
    const shared = path.join(home, '.claude')
    const old = path.join(home, 'obsolete-root')
    const binding = resolveStorageBinding({ env: {}, roots: [root] })
    const resident = path.join(root, 'Partitions', 'echoflow-code-browser-app', 'Preferences')
    await fs.mkdir(path.dirname(resident), { recursive: true })
    await fs.writeFile(resident, '{"fixture":"resident browser state"}')
    for (const directory of [shared, old]) {
      await fs.mkdir(path.join(directory, 'Partitions'), { recursive: true })
      await fs.writeFile(path.join(directory, 'Partitions/foreign'), 'foreign partition, never opened')
    }
    await fs.writeFile(path.join(old, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
    await fs.writeFile(path.join(shared, 'terminal-config.json'), '{"bash_path":null,"future":7}')
    await fs.writeFile(path.join(root, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
    await fs.writeFile(path.join(root, '.config.json'), '{"future":7}')
    const receiptFile = path.join(shared, 'data-migration-v1.json')
    await fs.writeFile(receiptFile, '{"version":1,"unknown":7}')
    const stat = await fs.lstat(receiptFile, { bigint: true })
    const hooks = { platform: 'linux' as const, assertQuiescent: async () => {} }
    const result = await executeStorageMigration({ binding, sources: [
      { directory: root, markerRoot: root, layout: 'root-config' },
      { directory: shared, markerRoot: shared, layout: 'desktop-state' },
      { directory: shared, markerRoot: shared, layout: 'legacy-controls', controls: { 'data-migration-v1.json': { digest: await digest(receiptFile), dev: String(stat.dev), ino: String(stat.ino) } } },
      { directory: old, markerRoot: old, archive: true },
    ], hooks })
    expect(result.state).toBe('validation-required')
    const childEntry = path.join(home, 'app/electron/storage-validation.cjs')
    await fs.mkdir(path.dirname(childEntry), { recursive: true })
    // Offline protocol fixture only; this is not evidence of a native Chromium read.
    await fs.writeFile(childEntry, `const fs = require('node:fs'); const path = require('node:path');
      const request = JSON.parse(fs.readFileSync(process.argv.find(arg => arg.startsWith('--echoflow-storage-validation-request=')).split('=').slice(1).join('='), 'utf8'));
      fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify(request.profile) + '\\n');
      fs.writeFileSync(path.join(request.directory, 'result.json'), JSON.stringify({ localStorage: {}, indexedDB: [] }));`)
    const malformed = path.join(root, 'Partitions', 'cc-haha-browser-app')
    await fs.writeFile(malformed, 'fixture file in place of a directory')
    await expect(validateRestrictedDesktopStorage(binding, { executable: process.execPath, childEntry })).rejects.toThrow('ordinary directories')
    await fs.unlink(malformed)
    await validateRestrictedDesktopStorage(binding, { executable: process.execPath, childEntry })
    const calls = (await fs.readFile(path.join(path.dirname(childEntry), 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain(`${path.sep}published${path.sep}profile`)
    expect((await completeStorageMigration(binding, result.id!, hooks)).state).toBe('ready')
    expect(await fs.readFile(resident, 'utf8')).toBe('{"fixture":"resident browser state"}')
    expect(await fs.readFile(path.join(shared, 'Partitions/foreign'), 'utf8')).toBe('foreign partition, never opened')
  })

  // Each case durably migrates a full LevelDB partition and two SQLite databases.
  // Keep the sandbox alive through validation and cleanup on slower filesystems.
  it.each(['empty', 'dictionary download', 'other host', 'extra network data', 'saved origin', 'saved token', 'saved dictionary', 'extra preference', 'unknown file'])('validates a 0.7.7 browser partition with %s', { timeout: 20_000 }, async variant => {
    const home = await fixture()
    const source = path.join(home, 'source')
    const binding = resolveStorageBinding({ env: {}, roots: [path.join(home, 'target')] })
    const relative = path.join('Partitions', 'cc-haha-browser-app')
    const browser = path.join(source, relative)
    const local = path.join(browser, 'Local Storage', 'leveldb')
    await fs.mkdir(local, { recursive: true })
    await fs.writeFile(path.join(source, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
    await fs.writeFile(path.join(local, 'CURRENT'), 'MANIFEST-000001\n')
    await fs.writeFile(path.join(local, 'MANIFEST-000001'), Buffer.from('957cb9c5220001011a6c6576656c64622e4279746577697365436f6d70617261746f72020003020400', 'hex'))
    await fs.writeFile(path.join(local, '000003.log'), Buffer.from('9a1bdc35170001010000000000000001000000010756455253494f4e0131', 'hex'))
    await fs.writeFile(path.join(local, 'LOG'), 'database opened')
    await fs.writeFile(path.join(local, 'LOCK'), '')
    if (variant === 'saved origin') await fs.appendFile(path.join(local, '000003.log'), 'site-data')
    await fs.writeFile(path.join(browser, 'Preferences'), JSON.stringify({
      spellcheck: { dictionaries: ['en-US'], dictionary: '' },
      ...(variant === 'extra preference' && { saved: true }),
    }))
    const downloaded = ['dictionary download', 'other host', 'extra network data'].includes(variant)
    const servers = [
      { anonymization: [], server: 'https://redirector.gvt1.com', supports_spdy: true },
      {
        server: variant === 'other host' ? 'https://gvt1.com.example.org' : 'https://rr3---sn-vgqskndz.gvt1.com',
        anonymization: [], network_stats: { srtt: 23262 },
        alternative_service: [{ advertised_alpns: ['h3'], expiration: '13445320530146869', port: 443, protocol_str: 'quic' }],
        ...(variant === 'extra network data' && { saved: true }),
      },
    ]
    const properties = downloaded
      ? { servers, supports_quic: { address: '192.0.2.1', used_quic: true }, version: 5 }
      : { servers: [], version: 5 }
    await fs.writeFile(path.join(browser, 'Network Persistent State'), JSON.stringify({
      net: { http_server_properties: properties, network_qualities: { fixture: '4G' } },
    }))
    if (variant === 'unknown file') await fs.writeFile(path.join(browser, 'unrecognized'), 'unknown')
    await fs.mkdir(path.join(browser, 'Shared Dictionary', 'cache'), { recursive: true })
    await fs.writeFile(path.join(browser, 'Shared Dictionary', 'cache', 'index'), 'cache')
    for (const [name, version, tables] of [
      ['Trust Tokens', 2, ['trust_tokens_issuer_config', 'trust_tokens_toplevel_config', 'trust_tokens_issuer_toplevel_pair_config']],
      ['Shared Dictionary/db', 4, ['dictionaries']],
    ] as const) {
      const file = path.join(browser, name)
      const db = new DatabaseSync(file)
      try {
        db.exec("CREATE TABLE meta(key TEXT, value TEXT)")
        db.prepare("INSERT INTO meta VALUES ('version', ?)").run(String(version))
        for (const table of tables) db.exec(`CREATE TABLE ${table} (value TEXT)`)
        if ((version === 2 && variant === 'saved token') || (version === 4 && variant === 'saved dictionary')) {
          db.exec(`INSERT INTO ${tables[0]} VALUES ('saved')`)
        }
      } finally { db.close() }
      await fs.writeFile(file + '-journal', '')
    }
    const hooks = { ...createDesktopStorageHooks(binding), assertQuiescent: async () => {} }
    const result = await executeStorageMigration({ binding, sources: [{ directory: source, markerRoot: source }], hooks })
    expect(result.state, result.issues.join('\n')).toBe('validation-required')
    const childEntry = path.join(home, 'reader.cjs')
    await fs.writeFile(childEntry, `require('node:fs').writeFileSync('result.json', '{"localStorage":{},"indexedDB":[]}')`)
    const validation = validateRestrictedDesktopStorage(binding, { executable: process.execPath, childEntry })
    if (variant !== 'empty' && variant !== 'dictionary download') {
      await expect(validation).rejects.toThrow(/browser partition/i)
      expect(await fs.readdir(local)).toContain('000003.log')
      return
    }
    await validation
    for (const file of await fs.readdir(browser, { recursive: true })) {
      if ((await fs.lstat(path.join(browser, file))).isFile()) {
        expect(await digest(path.join(binding.root, relative, file))).toBe(await digest(path.join(browser, file)))
      }
    }
    expect((await completeStorageMigration(binding, result.id!, hooks)).state).toBe('ready')
  })

  // Electron 42.7.0 persisted this v5 record after an isolated HTTP/2 navigation over TLS.
  const httpsServer = { anonymization: [], server: 'https://origin.fixture.test:32901', supports_spdy: true }
  function networkBytes(servers: unknown[], extra: Record<string, unknown> = {}) {
    return Buffer.from(JSON.stringify({
      net: { http_server_properties: { servers, version: 5, ...extra }, network_qualities: { 'CAYSABiAgICA+P////8B': 'Offline' } },
    }))
  }
  const networkState = networkBytes([httpsServer])
  const legacyPartition = LEGACY_WORKSPACE_BROWSER_PARTITION.slice('persist:'.length)

  it.skipIf(process.platform !== 'linux').each(['visited', 'checkpointed', 'orphan', 'future', 'unknown table', 'saved popup', 'broken log', 'unknown file'])(
    'validates 0.7.7 browser navigation metadata before accepting the profile: %s', { timeout: 20_000 }, async variant => {
      const home = await fixture()
      const source = path.join(home, 'source')
      const binding = resolveStorageBinding({ env: { XDG_DATA_HOME: home }, platform: 'linux', homeDir: home })
      const partition = path.join('Partitions', legacyPartition)
      const browser = path.join(source, partition)
      const sessions = path.join(browser, 'Session Storage')
      await fs.mkdir(sessions, { recursive: true })
      await fs.writeFile(path.join(source, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
      await fs.writeFile(path.join(browser, 'Network Persistent State'), networkState)
      await fs.writeFile(path.join(sessions, 'CURRENT'), 'MANIFEST-000001\n')
      await fs.writeFile(path.join(sessions, 'MANIFEST-000001'), Buffer.from('957cb9c5220001011a6c6576656c64622e4279746577697365436f6d70617261746f72020003020400', 'hex'))
      const log = Buffer.from('f9be6a2b170001010000000000000001000000010776657273696f6e0131', 'hex')
      if (variant === 'broken log') log[0] = 0
      await fs.writeFile(path.join(sessions, '000003.log'), log)
      if (variant === 'unknown file') await fs.writeFile(path.join(sessions, 'unknown'), 'saved')
      const file = path.join(browser, 'DIPS')
      const db = new DatabaseSync(file)
      try {
        db.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
          INSERT INTO meta VALUES ('version', '11'), ('last_compatible_version', '11'), ('mmap_status', '-1');
          CREATE TABLE config(key TEXT PRIMARY KEY, int_value INTEGER);
          INSERT INTO config VALUES ('timer_last_fired', 13443213005986654);
          CREATE TABLE bounces(site TEXT PRIMARY KEY, first_user_activation_time INTEGER, last_user_activation_time INTEGER,
            first_bounce_time INTEGER, last_bounce_time INTEGER, first_web_authn_assertion_time INTEGER, last_web_authn_assertion_time INTEGER);
          INSERT INTO bounces VALUES ('fixture.test', 13443213006026033, 13443213006026033, NULL, NULL, NULL, NULL);
          CREATE TABLE popups(opener_site TEXT, popup_site TEXT, access_id INT64, last_popup_time INTEGER,
            is_current_interaction BOOLEAN, is_authentication_interaction BOOLEAN, PRIMARY KEY(opener_site, popup_site))`)
        if (variant === 'future') db.exec("UPDATE meta SET value='12' WHERE key='version'")
        if (variant === 'unknown table') db.exec('CREATE TABLE extra(value TEXT)')
        if (variant === 'saved popup') db.exec("INSERT INTO popups VALUES ('a.test','b.test',1,2,1,1)")
        if (variant === 'checkpointed') db.exec('PRAGMA journal_mode=WAL')
      } finally { db.close() }
      if (variant === 'checkpointed') {
        const reader = new DatabaseSync(file, { readOnly: true })
        try { reader.prepare('SELECT site FROM bounces').get() } finally { reader.close() }
        expect((await fs.stat(file + '-wal')).size).toBe(0)
        expect((await fs.stat(file + '-shm')).size).toBeGreaterThan(0)
      }
      if (variant === 'orphan') await fs.rename(file, file + '-wal')
      const retained = variant === 'orphan' ? file + '-wal' : file
      const original = await digest(retained)
      const hooks = { ...createDesktopStorageHooks(binding), assertQuiescent: async () => {} }
      const result = await executeStorageMigration({ binding, sources: [{ directory: source, markerRoot: source }], hooks })
      if (variant === 'orphan') {
        expect(result.state).toBe('blocked')
        expect(result.issues.join('\n')).toContain('Incomplete SQLite snapshot')
        expect(await digest(retained)).toBe(original)
        expect(existsSync(path.join(binding.root, partition, 'DIPS-wal'))).toBe(false)
        return
      }
      expect(result.state, result.issues.join('\n')).toBe('validation-required')
      const childEntry = path.join(home, 'reader.cjs')
      await fs.writeFile(childEntry, `require('node:fs').writeFileSync('result.json', '{"localStorage":{},"indexedDB":[]}')`)
      const validation = validateRestrictedDesktopStorage(binding, { executable: process.execPath, childEntry })
      const valid = variant === 'visited' || variant === 'checkpointed'
      if (valid) await validation
      else await expect(validation).rejects.toThrow(/browser partition|sessionStorage/i)
      expect(await digest(retained)).toBe(original)
      expect(await digest(path.join(binding.root, partition, path.basename(retained)))).toBe(original)
      expect(await fs.readFile(path.join(binding.root, partition, 'Session Storage', '000003.log'))).toEqual(log)
      if (valid) expect((await completeStorageMigration(binding, result.id!, hooks)).state).toBe('ready')
    },
  )

  it.skipIf(process.platform !== 'linux')('accepts only the exact 0.7.7 HTTPS transport record in the old workspace partition', () => {
    expect(isBrowserNetworkState(networkState, legacyPartition)).toBe(true)
    expect(isBrowserNetworkState(networkBytes([{ ...httpsServer, server: 'https://origin.fixture.test' }]), legacyPartition)).toBe(true)
    expect(isBrowserNetworkState(networkState, WORKSPACE_BROWSER_PARTITION.slice('persist:'.length))).toBe(false)
    expect(isBrowserNetworkState(networkBytes([httpsServer, httpsServer]), legacyPartition)).toBe(false)
    for (const extra of [{ version: 6 }, { saved: true }, { supports_quic: { address: '192.0.2.1', used_quic: true } }]) {
      expect(isBrowserNetworkState(networkBytes([httpsServer], extra), legacyPartition)).toBe(false)
    }
    for (const fields of [
      { anonymization: ['https://example.org'] }, { supports_spdy: false }, { supports_spdy: 1 },
      { saved: true }, { network_stats: { srtt: 1 } }, { alternative_service: [] },
    ]) {
      expect(isBrowserNetworkState(networkBytes([{ ...httpsServer, ...fields }]), legacyPartition)).toBe(false)
    }
    const text = networkState.toString()
    const corrupt = Buffer.from(networkState)
    corrupt[corrupt.indexOf('Offline')] = 0xff
    expect(isBrowserNetworkState(corrupt, legacyPartition)).toBe(false)
    for (const damaged of [
      text.slice(1), text.replace('"server":', '"server":"https://other.test","server":'),
      text.replace('"version":5', '"version":5.0000000000000001'),
    ]) expect(isBrowserNetworkState(Buffer.from(damaged), legacyPartition)).toBe(false)
  })

  it.skipIf(process.platform !== 'linux').each([
    'http://origin.test', 'wss://origin.test', 'https://user@origin.test', 'https://Origin.test',
    'https://origin.test/', 'https://origin.test/path', 'https://origin.test?q', 'https://origin.test#x',
    'https://origin.test:443', 'https://origin.test:0444', 'https://origin.test:0', 'https://origin.test:65536',
    'https://origin..test', 'https://origin.test.', 'https://-origin.test', 'https://origin.test\n',
    'https://gvt1.com.example.org', 'https://redirector.gvt1.com.example.org', 'https://rr2---sn-abc.gvt1.com:444',
  ])('rejects a noncanonical or reserved HTTPS transport origin %j', server => {
    expect(isBrowserNetworkState(networkBytes([{ ...httpsServer, server }]), legacyPartition)).toBe(false)
  })

  const invalidCookies: Record<string, string> = {
    'null expiry': 'expires_utc = NULL',
    'text expiry': "expires_utc = 'invalid'",
    'fractional expiry': 'expires_utc = 1.5',
    'zero expiry': 'expires_utc = 0',
    'negative expiry': 'expires_utc = -1',
    'expired session': 'is_persistent = 0',
    'unknown persistence': 'has_expires = 2',
    'unknown same site': 'samesite = 3',
    'ambiguous value': "encrypted_value = X'01'",
  }
  it.skipIf(process.platform !== 'linux').each([
    'retained', 'missing row', 'changed value', 'changed expiry', 'partitioned', 'paired', 'explicit', 'wrong source',
    'mixed expiry', 'all expired', 'bad empty proof', 'expired partitioned', 'expired duplicate', 'HTTPS transport', ...Object.keys(invalidCookies),
  ])(
    'proves saved 0.7.7 workspace browser cookies on independent copies: %s', { timeout: 20_000 }, async variant => {
      const home = await fixture()
      const env = { XDG_DATA_HOME: home, XDG_CONFIG_HOME: path.join(home, 'config') }
      const binding = resolveStorageBinding({ env, platform: 'linux', homeDir: home })
      const source = variant === 'paired' ? path.join(env.XDG_CONFIG_HOME, PRODUCT_IDENTITY.storageName) : path.join(home, 'source')
      const relative = path.join('Partitions', 'cc-haha-browser-app', 'Cookies')
      const file = path.join(source, relative)
      await fs.mkdir(path.dirname(file), { recursive: true })
      if (variant === 'paired') {
        await fs.mkdir(binding.root)
        await fs.writeFile(path.join(binding.root, 'app.json'), JSON.stringify({ owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1 }))
        for (const name of ['echoflow-site-login', 'echoflow-dedicated-login']) await fs.mkdir(path.join(source, 'Partitions', name))
      } else await fs.writeFile(path.join(source, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
      const cutoff = Date.now()
      const db = new DatabaseSync(file)
      try {
        db.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('version','24'),('last_compatible_version','24')")
        db.exec(`CREATE TABLE cookies(
          creation_utc INTEGER, host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
          path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, last_access_utc INTEGER,
          has_expires INTEGER, is_persistent INTEGER, priority INTEGER, samesite INTEGER, source_scheme INTEGER,
          source_port INTEGER, last_update_utc INTEGER, source_type INTEGER, has_cross_site_ancestor INTEGER
        )`)
        const boundary = (BigInt(cutoff) + 11_644_473_600_000n) * 1000n
        let expires = boundary + 60_000_000n
        if (variant === 'mixed expiry') expires = boundary
        if (['all expired', 'bad empty proof', 'expired duplicate'].includes(variant)) expires = boundary - 1n
        const insert = db.prepare("INSERT INTO cookies VALUES (1, ?, ?, ?, 'fixture', X'', ?, ?, 1, 1, 1, 1, 1, 1, 1, 2, 443, 1, 1, 0)")
        if (variant === 'HTTPS transport') {
          insert.run('origin.fixture.test', '', 'visitor', '/', expires)
          db.exec('UPDATE cookies SET source_port = 32901')
        } else {
          insert.run('anonymous.invalid', '', 'visitor', '/', expires)
          insert.run('login.invalid', variant === 'partitioned' ? 'https://fixture.invalid' : '', 'auth', '/api', expires + 1n)
        }
        if (variant === 'expired duplicate') db.exec("INSERT INTO cookies SELECT * FROM cookies WHERE name = 'visitor'")
        if (variant === 'expired partitioned' || invalidCookies[variant]) {
          insert.run('old.invalid', variant === 'expired partitioned' ? 'https://fixture.invalid' : '', 'old', '/', boundary - 1n)
          if (invalidCookies[variant]) db.exec(`UPDATE cookies SET ${invalidCookies[variant]} WHERE name = 'old'`)
        }
      } finally { db.close() }
      const network = path.join(path.dirname(relative), 'Network Persistent State')
      if (variant === 'HTTPS transport') await fs.writeFile(path.join(source, network), networkState)
      const before = await digest(file)
      const hooks = { ...createDesktopStorageHooks(binding), assertQuiescent: async () => {} }
      const childEntry = path.join(home, 'reader.cjs')
      // Exercise the private-copy protocol with a fixture in place of Electron.
      await fs.writeFile(childEntry, `
        const fs = require('node:fs'), path = require('node:path')
        const { profile, workspaceCookieKey, login } = JSON.parse(fs.readFileSync('request.json', 'utf8'))
        const result = { localStorage: {}, indexedDB: [] }
        if (login) result.login = {
          cookieCount: 0, localCount: 0, indexedCount: 0, cookieDigest: 'empty', storageDigest: 'empty',
          cookieExpiryDigest: require('node:crypto').createHmac('sha256', Buffer.from(login.proofKey, 'hex')).update('[]').digest('hex')
        }
        if (workspaceCookieKey) {
          const file = path.join(profile, ${JSON.stringify(relative)})
          const db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true })
          const rows = db.prepare('SELECT name, value, expires_utc / 1000000 - 11644473600 AS expiry FROM cookies ORDER BY name').all()
          db.close()
          const marker = path.join(__dirname, 'copies')
          const variant = ${JSON.stringify(variant)}
          if (variant === 'HTTPS transport' && (rows.length !== 1 || rows[0].name !== 'visitor' || rows[0].value !== 'fixture')) process.exit(1)
          if (variant === 'mixed expiry' && (rows.length !== 1 || rows[0].name !== 'auth')) process.exit(1)
          if (variant === 'all expired' && rows.length) process.exit(1)
          if (fs.existsSync(marker) && variant === 'changed value') rows[0].value = 'changed'
          if (variant === 'missing row') rows.pop()
          if (variant === 'changed expiry') rows[0].expiry++
          fs.appendFileSync(marker, profile + '\\n')
          const digest = data => require('node:crypto').createHmac('sha256', Buffer.from(workspaceCookieKey, 'hex')).update(JSON.stringify(data)).digest('hex')
          result.browserCookies = { cookieCount: rows.length, cookieDigest: digest(rows), cookieExpiryDigest: digest(rows.map(row => row.expiry).sort()) }
          if (variant === 'bad empty proof') result.browserCookies.cookieDigest = digest(['unexpected'])
        }
        fs.writeFileSync('result.json', JSON.stringify(result))
      `)
      const reader = { executable: process.execPath, childEntry }
      if (variant === 'paired') {
        vi.stubEnv('XDG_CONFIG_HOME', env.XDG_CONFIG_HOME)
        vi.stubEnv('XDG_DATA_HOME', env.XDG_DATA_HOME)
        try {
          const launch = discoverDesktopStorage({
            getPath: name => name === 'userData' ? source : name === 'home' ? home : path.join(home, 'install', 'echo'),
            commandLine: { hasSwitch: name => name === 'user-data-dir', getSwitchValue: () => source },
          }, env, 'linux', home)
          const lease = await initializeDesktopStorage(structuredClone(launch), hooks, async (selected, options) => {
            expect(selected.selection).toBe('explicit')
            await validateRestrictedDesktopStorage(selected, { ...options, ...reader })
            expect(await digest(file)).toBe(before)
            expect(await digest(path.join(binding.root, relative))).toBe(before)
          })
          await lease.release()
          expect((await fs.readFile(path.join(home, 'copies'), 'utf8')).trim().split('\n')).toHaveLength(2)
        } finally { vi.unstubAllEnvs() }
        return
      }
      const result = await executeStorageMigration({ binding, sources: [{ directory: source, markerRoot: source }], hooks })
      expect(result.state, result.issues.join('\n')).toBe('validation-required')
      const explicit = variant === 'explicit' || variant === 'wrong source'
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => existsSync(path.join(home, 'copies')) ? cutoff + 1 : cutoff)
      const validation = validateRestrictedDesktopStorage(explicit ? { ...binding, selection: 'explicit' } : binding, {
        ...reader, pairedLinuxProfile: variant === 'wrong source' ? path.join(home, 'other') : undefined,
      }).finally(() => clock.mockRestore())
      if (['retained', 'mixed expiry', 'all expired', 'HTTPS transport'].includes(variant)) {
        await validation
        const copies = (await fs.readFile(path.join(home, 'copies'), 'utf8')).trim().split('\n')
        expect(new Set(copies).size).toBe(2)
        for (const copy of copies) expect(await fs.stat(copy).catch(() => null)).toBeNull()
      } else {
        const reasons: Record<string, RegExp> = {
          'changed value': /browser cookies changed/i,
          'missing row': /read all saved browser cookies/i,
          'changed expiry': /browser cookie expiry/i,
          partitioned: /partitioned/i,
          'expired partitioned': /partitioned/i,
          'expired duplicate': /ambiguous browser cookie/i,
          'bad empty proof': /browser cookie/i,
          explicit: /restricted Chromium consumer/,
          'wrong source': /restricted Chromium consumer/,
        }
        await expect(validation).rejects.toThrow(invalidCookies[variant] ? /Invalid browser cookie|consumer for this schema/i : reasons[variant]!)
      }
      expect(await digest(file)).toBe(before)
      expect(await digest(path.join(binding.root, relative))).toBe(before)
      if (variant === 'HTTPS transport') {
        for (const directory of [source, binding.root]) expect(await fs.readFile(path.join(directory, network))).toEqual(networkState)
      }
    },
  )

  it.each(['unchanged', 'changed leaf', 'missing companion', 'missing empty directory', 'extra leaf', 'missing source leaf', 'saved cookie', 'saved site data', 'unknown partition'])('checks complete named browser partitions across roots: %s', async variant => {
    const home = await fixture()
    const source = path.join(home, 'source')
    const root = path.join(home, 'selected')
    const binding = resolveStorageBinding({ env: {}, roots: [root] })
    const legacy = path.join('Partitions', 'echoflow-code-browser-app')
    const current = path.join('Partitions', 'cc-haha-browser-app')
    const cookies = path.join(legacy, 'Network', 'Cookies')
    const empty = path.join(current, 'empty')
    const cache = path.join(current, 'Cache', 'fixture')
    await fs.mkdir(path.join(source, empty), { recursive: true })
    await fs.mkdir(path.dirname(path.join(source, cache)), { recursive: true })
    await fs.mkdir(path.dirname(path.join(source, cookies)), { recursive: true })
    await fs.writeFile(path.join(source, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
    await fs.writeFile(path.join(source, cache), 'regenerable cache')
    const live = path.join(home, 'sqlite')
    const writer = new DatabaseSync(live)
    try {
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE cookies (encrypted_value BLOB)')
      if (variant === 'saved cookie') writer.exec("INSERT INTO cookies VALUES (X'010203')")
      for (const suffix of ['', '-wal', '-shm']) await fs.copyFile(live + suffix, path.join(source, cookies) + suffix)
    } finally { writer.close() }
    if (variant === 'saved site data') await fs.writeFile(path.join(source, legacy, 'Preferences'), 'unvalidated persistent state')
    if (variant === 'unknown partition') await fs.writeFile(path.join(source, 'Partitions', 'unrecognized'), 'unvalidated partition')
    const hooks = { ...createDesktopStorageHooks(binding), platform: 'linux' as const, assertQuiescent: async () => {} }
    const migration = await executeStorageMigration({ binding, sources: [{ directory: source, markerRoot: source }], hooks })
    expect(migration.issues).toEqual([])
    expect(migration.state).toBe('validation-required')
    if (variant === 'changed leaf') await fs.writeFile(path.join(root, cache), 'different bytes')
    if (variant === 'missing companion') await fs.unlink(path.join(root, cookies) + '-shm')
    if (variant === 'missing empty directory') await fs.rmdir(path.join(root, empty))
    if (variant === 'extra leaf') await fs.writeFile(path.join(root, current, 'Cache', 'extra'), 'target-only cache')
    if (variant === 'missing source leaf') await fs.unlink(path.join(source, cache))
    const childEntry = path.join(home, 'empty-reader.cjs')
    // The default-renderer protocol is mocked. Browser partition checks use real files and SQLite.
    await fs.writeFile(childEntry, `require('node:fs').writeFileSync('result.json', '{"localStorage":{},"indexedDB":[]}');`)
    const validation = validateRestrictedDesktopStorage(binding, { executable: process.execPath, childEntry })
    if (variant === 'unchanged') {
      await validation
      for (const leaf of [cache, cookies, cookies + '-wal', cookies + '-shm']) {
        expect(await digest(path.join(root, leaf))).toBe(await digest(path.join(source, leaf)))
      }
      expect(await fs.readdir(path.join(root, empty))).toEqual([])
      expect((await completeStorageMigration(binding, migration.id!, hooks)).state).toBe('ready')
    } else {
      const expected = variant === 'saved cookie' ? /browser cookies.*consumer/i :
        variant === 'saved site data' ? /browser partition.*persistence owner/i :
        variant === 'unknown partition' ? /no lossless Partitions persistence owner/ : /browser partition.*(?:changed|missing)/i
      await expect(validation).rejects.toThrow(expected)
      expect((await fs.lstat(path.join(source, 'app.json'))).isFile()).toBe(true)
    }
  })

  it.skipIf(process.platform !== 'linux').each([undefined, '', 'session/Xauthority', '/fixture/alias/../Xauthority'])('keeps Linux display access under the isolated home with XAUTHORITY=%s', async authority => {
    const parentHome = await fixture()
    const directory = await fixture()
    const profile = path.join(directory, 'profile')
    await fs.mkdir(profile)
    const entry = path.join(directory, 'reader.cjs')
    await fs.writeFile(entry, `const { env } = process;
      require('node:fs').writeFileSync('result.json', JSON.stringify({ localStorage: {
        home: env.HOME, authority: env.XAUTHORITY, display: env.DISPLAY, privateValue: env.ECHOFLOW_VALIDATION_TEST_SECRET,
      }, indexedDB: [] }));`)
    const env = { HOME: parentHome, DISPLAY: ':123', XAUTHORITY: authority, ECHOFLOW_VALIDATION_TEST_SECRET: 'fixture-only' }
    const original = Object.keys(env).map(key => [key, process.env[key]] as const)
    try {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      // Bun can cache the process home at startup, while Node uses the current HOME.
      const expected = authority === undefined ? path.join(os.homedir(), '.Xauthority') : authority === 'session/Xauthority' ? path.join(process.cwd(), authority) : authority
      await expect(runRestrictedStorageChild({ version: 1, directory, profile, url: 'file:///fixture.html' }, process.execPath, entry))
        .resolves.toEqual(snapshot({ home: path.join(directory, 'home'), authority: expected, display: ':123' }))
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('refuses to run a native reader outside an actual migration transaction', async () => {
    const root = await fixture()
    await expect(validateRestrictedDesktopStorage(resolveStorageBinding({ env: {}, roots: [root] }))).rejects.toThrow(/current published/)
    expect(await fs.readdir(root)).toEqual([])
  })
})
