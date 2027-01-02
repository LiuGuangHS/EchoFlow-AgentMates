import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import * as os from 'node:os'
import { basename, dirname, join } from 'node:path'
import { original, seedWindowsSplitProfile, session, transcript } from '../../scripts/quality-gate/package-smoke/windowsSplit'
import { captureSourceFingerprint, serializeSourceFingerprint } from '../server/services/localIndex/sourceFingerprint'
import { LEGACY_FINGERPRINT_PREFIXES } from '../shared/brandCompatibility'
import { upgradePersistentStorageValue } from '../server/services/persistentStorageMigrations'
import { buildEchoFlowOwnershipMarker, resolveStorageBinding } from '../utils/echoFlowConfigRoot'
import { PRODUCT_IDENTITY } from '../utils/productIdentity.generated'
import { acquireStorageWriter, assertNoPendingWindowsImport, completeStorageMigration, hashFile, inspectStorageCopyLink, migrateStartupStorage, prepareStorageMigration, type StorageMigrationHooks } from './storageMigration'
import { createStorageMigrationHooks, validateStorageSQLite } from './storageMigrationValidation'
import { discoverHeadlessStorageSources } from './storageStartup'

let home: string
let restoreHome: { mockRestore(): void }
const previousLocal = process.env.LOCALAPPDATA
const hooks: StorageMigrationHooks = {
  platform: 'win32',
  assertQuiescent: async () => { throw new Error('full Windows move unavailable') },
  lockWindowsSnapshot: async () => ({ check: async () => {}, release: async () => {} }),
  permissions: { preflight: async () => {}, preserve: async () => {}, restrictStaging: async () => {} },
  validateSQLite: validateStorageSQLite, upgradeJson: upgradePersistentStorageValue,
}

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(join(os.tmpdir(), 'win-split-')))
  restoreHome = spyOn(os, 'homedir').mockReturnValue(home)
  process.env.LOCALAPPDATA = join(home, 'Local')
})

afterEach(async () => {
  restoreHome.mockRestore()
  if (previousLocal === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = previousLocal
  await fs.rm(home, { recursive: true, force: true })
})

async function fixture(historical = true) {
  const root = join(process.env.LOCALAPPDATA!, PRODUCT_IDENTITY.storageName)
  const binding = resolveStorageBinding({ roots: [root], env: {} })
  const local = binding.internalDir
  await fs.mkdir(local, { recursive: true })
  await fs.writeFile(join(root, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
  const { old, sibling, shared } = await seedWindowsSplitProfile(home, local, historical)
  const sources = await discoverHeadlessStorageSources(binding)
  return { root, local, old, sibling, shared, binding, sources }
}

test('recognizes the nested product index using a private WAL snapshot', async () => {
  const f = await fixture(false)
  const wal = join(f.sibling, 'db', 'index-v1.sqlite-wal')
  const before = await fs.readFile(wal)
  expect((await prepareStorageMigration(f)).files).toBeGreaterThan(6)
  expect(await fs.readFile(wal)).toEqual(before)
})

const child = join('projects', 'example', session, 'subagents', 'agent-1.jsonl')
const late = join('projects', 'example', session, 'subagents', 'agent-late.jsonl')
const history = (local: string) => join(local, 'migration-history', 'windows-split-v1')

async function indexTranscript(directory: string, file: string, indexedBytes: number, legacy = false) {
  const fingerprint = await captureSourceFingerprint({ path: file, indexedBytes, parserVersion: 1 })
  const encoded = serializeSourceFingerprint(fingerprint)
  const db = new Database(join(directory, 'db', 'index-v1.sqlite'))
  try {
    db.run(`UPDATE source_files SET size_bytes = ?, mtime_ms = ?, prefix_hash = ?, indexed_bytes = ?
      WHERE path = ?`, [
      fingerprint.size, fingerprint.mtimeMs,
      legacy ? encoded.replace(/^.*:v2:/, LEGACY_FINGERPRINT_PREFIXES.source) : encoded,
      indexedBytes, file,
    ])
  } finally { db.close() }
}

test('a matching byte count cannot override a changed indexed transcript fingerprint', async () => {
  const profile = await fixture()
  const source = join(profile.shared, transcript)
  const run = () => migrateStartupStorage({ ...profile, hooks })
  const providers = await fs.readFile(join(profile.local, 'providers.json'))
  const rewritten = original.replace('offline', 'altered')
  expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(original))
  await indexTranscript(profile.old, source, Buffer.byteLength(original), true)
  await fs.writeFile(source, rewritten)
  await expect(run()).rejects.toThrow(/changed.*fingerprint/i)
  expect(await fs.readFile(source, 'utf8')).toBe(rewritten)
  expect(await fs.readFile(join(profile.local, 'providers.json'))).toEqual(providers)
  expect(await fs.exists(join(profile.root, transcript))).toBe(false)
  expect(await fs.exists(join(profile.root, 'projects/example/memory'))).toBe(false)
  expect(await fs.exists(join(history(profile.local), 'pending.json'))).toBe(false)
  expect(await fs.exists(join(history(profile.local), 'accepted.json'))).toBe(false)

  await indexTranscript(profile.sibling, source, Buffer.byteLength(rewritten))
  expect((await run()).state).toBe('ready')
  expect(await fs.readFile(join(profile.root, transcript), 'utf8')).toBe(rewritten)
  expect(await fs.readFile(join(history(profile.local), 'sources', transcript), 'utf8')).toBe(rewritten)
  expect(JSON.parse(await fs.readFile(join(history(profile.local), 'accepted.json'), 'utf8')).version).toBe(2)
})

test('split import checks the indexed boundary even when the first and last windows match', async () => {
  const profile = await fixture()
  const source = join(profile.shared, transcript)
  const padding = ' '.repeat(64 * 1024)
  const indexed = padding + original
  const contents = indexed + padding
  await fs.writeFile(source, contents)
  await indexTranscript(profile.sibling, source, Buffer.byteLength(indexed))
  await fs.writeFile(source, contents.replace('offline', 'altered'))
  await expect(migrateStartupStorage({ ...profile, hooks })).rejects.toThrow(/changed.*fingerprint/i)
  expect(await fs.exists(join(profile.root, transcript))).toBe(false)
  await fs.writeFile(source, contents)
  expect((await migrateStartupStorage({ ...profile, hooks })).state).toBe('ready')
  expect(await fs.readFile(join(profile.root, transcript), 'utf8')).toBe(contents)
})

test.each(['damaged', 'wrong row', 'wrong length'])('an inconsistent fingerprint cannot authorize another row: %s', async mismatch => {
  const profile = await fixture()
  const source = join(profile.shared, transcript)
  const size = Buffer.byteLength(original)
  if (mismatch === 'wrong row') {
    await indexTranscript(profile.sibling, source, size)
    await fs.writeFile(source, original.replace('offline', 'altered'))
  }
  if (mismatch === 'wrong length') await fs.writeFile(source, original + ' ')
  await indexTranscript(profile.old, source, size, mismatch === 'damaged')
  const database = new Database(join(profile.old, 'db', 'index-v1.sqlite'))
  try {
    database.run('UPDATE source_files SET size_bytes = ? WHERE path = ?', [mismatch === 'wrong row' ? size + 1 : size, source])
    if (mismatch === 'damaged') database.run('UPDATE source_files SET prefix_hash = substr(prefix_hash, 1, length(prefix_hash) - 8) WHERE path = ?', [source])
  } finally { database.close() }
  if (mismatch === 'wrong length') await fs.writeFile(source, original)
  await expect(migrateStartupStorage({ ...profile, hooks })).rejects.toThrow(/fingerprint/i)
  expect(await fs.exists(join(history(profile.local), 'pending.json'))).toBe(false)
  expect(await fs.exists(join(profile.root, transcript))).toBe(false)
})

test('an unknown fingerprint version cannot fall back to a size-only sibling', async () => {
  const f = await fixture()
  const source = join(f.shared, transcript)
  await indexTranscript(f.old, source, Buffer.byteLength(original))
  const db = new Database(join(f.old, 'db', 'index-v1.sqlite'))
  try { db.run("UPDATE source_files SET prefix_hash = replace(prefix_hash, ':v2:', ':v99:') WHERE path = ?", [source]) }
  finally { db.close() }
  await fs.writeFile(source, original.replace('offline', 'altered'))
  await expect(migrateStartupStorage({ ...f, hooks })).rejects.toThrow(/fingerprint/i)
  expect(await fs.exists(join(history(f.local), 'pending.json'))).toBe(false)
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
})

test.each(['partial', 'committed', 'conflict'])('split preflight reconciles a %s provider transaction before merging', async phase => {
  const f = await fixture()
  const index = join(f.local, 'providers.json')
  const receipt = index + '.pending'
  const managed = join(f.local, 'settings.json')
  const originalIndex = await fs.readFile(index)
  const previous = await fs.readFile(managed)
  const updated = Buffer.from('{"model":"new","custom":true}')
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const raw = JSON.stringify({
    version: 1,
    beforeIndex: phase === 'partial' ? hash(originalIndex) : 'a'.repeat(64),
    afterIndex: phase === 'committed' ? hash(originalIndex) : 'b'.repeat(64),
    managed: { before: previous.toString('base64'), beforeHash: hash(previous), afterHash: hash(updated) },
  })
  await fs.writeFile(managed, updated)
  await fs.writeFile(receipt, raw)
  const startup = { ...createStorageMigrationHooks(f.binding), ...hooks, hasIndependentWindowsInstall: async () => false }
  const run = () => migrateStartupStorage({ ...f, hooks: startup })
  if (phase === 'conflict') {
    await expect(run()).rejects.toThrow(/provider index changed/i)
    expect(await fs.readFile(receipt, 'utf8')).toBe(raw)
    expect(await fs.readFile(index)).toEqual(originalIndex)
    expect(await fs.readFile(managed)).toEqual(updated)
    expect(await fs.exists(join(history(f.local), 'pending.json'))).toBe(false)
    expect(await fs.exists(join(f.root, transcript))).toBe(false)
    return
  }
  expect((await run()).state).toBe('ready')
  expect(await fs.exists(receipt)).toBe(false)
  expect(await fs.readFile(managed)).toEqual(phase === 'committed' ? updated : previous)
  expect(await fs.readFile(join(history(f.local), 'local-providers.json'))).toEqual(originalIndex)
  expect(JSON.parse(await fs.readFile(index, 'utf8')).providers).toHaveLength(2)
  await fs.unlink(join(f.root, transcript))
  expect((await run()).state).toBe('ready')
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
})

test.each(['damaged', 'future'])('split preflight rejects %s legacy settings before freezing their digest', async kind => {
  const f = await fixture()
  const settings = join(f.old, 'settings.json')
  const raw = kind === 'damaged' ? Buffer.from('{"extra":"\xff"}', 'latin1') : Buffer.from('{"schemaVersion":999}')
  const index = await fs.readFile(join(f.local, 'providers.json'))
  await fs.writeFile(settings, raw)
  const run = () => migrateStartupStorage({ ...f, hooks })
  await expect(run()).rejects.toThrow()
  expect(await fs.readFile(settings)).toEqual(raw)
  expect(await fs.readFile(join(f.local, 'providers.json'))).toEqual(index)
  expect(await fs.exists(join(history(f.local), 'pending.json'))).toBe(false)
  await fs.writeFile(settings, '\uFEFF{"extra":"repaired"}')
  expect((await run()).state).toBe('ready')
})

test('split admission requires a bounded read snapshot, never a shared profile move', async () => {
  const fixtureData = await fixture()
  const { shared, local, root, sibling } = fixtureData
  const checked: string[][] = []
  const refuse: StorageMigrationHooks = { ...hooks, lockWindowsSnapshot: async files => {
    checked.push([...files])
    throw new Error('writer still active')
  } }
  const before = await fs.readFile(join(local, 'providers.json'))
  await expect(migrateStartupStorage({ ...fixtureData, hooks: refuse })).rejects.toThrow('writer still active')
  expect(checked).toHaveLength(1)
  expect(checked[0]).toContain(join(shared, transcript))
  expect(checked[0]).toContain(join(shared, child))
  expect(checked[0]).toContain(join(sibling, 'db', 'index-v1.sqlite-wal'))
  expect(checked[0]).not.toContain(shared)
  expect(checked[0]).not.toContain(join(shared, 'settings.json'))
  expect(checked[0]).not.toContain(join(shared, 'projects', 'example', 'unrelated.jsonl'))
  expect(await fs.readFile(join(local, 'providers.json'))).toEqual(before)
  expect(await fs.exists(join(root, transcript))).toBe(false)
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, lockWindowsSnapshot: undefined } })).rejects.toThrow(/snapshot/i)
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
})

test.each(['add', 'delete', 'rewrite', 'replace', 'wal', 'link'])('split import refuses a late %s before publishing a frozen session tree', async change => {
  const fixtureData = await fixture()
  const { shared, local, root, sibling, binding } = fixtureData
  const main = join(shared, transcript)
  const source = join(shared, child)
  const before = await fs.readFile(join(local, 'providers.json'))
  const permissions = { ...hooks.permissions!, preserve: async () => {
    if (change === 'add') await fs.writeFile(join(shared, late), 'later')
    if (change === 'delete') await fs.unlink(source)
    if (change === 'rewrite') await fs.writeFile(main, original.replace('offline', 'changed'))
    if (change === 'replace') {
      await fs.rename(source, join(home, 'saved-child'))
      await fs.writeFile(source, 'child')
    }
    if (change === 'wal') await fs.appendFile(join(sibling, 'db', 'index-v1.sqlite-wal'), 'late')
    if (change === 'link') await fs.symlink(local, join(shared, 'projects', 'example', session, 'late-link'), 'junction')
  } }
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, permissions } })).rejects.toThrow(/changed|link/i)
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
  expect(await fs.exists(join(root, transcript))).toBe(false)
  expect(await fs.readFile(join(local, 'providers.json'))).toEqual(before)
  await expect(acquireStorageWriter(binding)).rejects.toThrow('pending')
  if (change === 'add' || change === 'rewrite' || change === 'delete') {
    await expect(migrateStartupStorage({ binding, sources: await discoverHeadlessStorageSources(binding), hooks })).rejects.toThrow(/changed/i)
    expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
  }
})

test('late source or destination changes at the acceptance boundary cannot become a successful receipt', async () => {
  const fixtureData = await fixture()
  const { local, shared, root, binding } = fixtureData
  let released = false
  const delayed: StorageMigrationHooks = { ...hooks, lockWindowsSnapshot: async () => ({
    check: async () => {
      if (await fs.exists(join(root, child))) await fs.writeFile(join(shared, late), 'late')
    },
    release: async () => { released = true },
  }) }
  await expect(migrateStartupStorage({ ...fixtureData, hooks: delayed })).rejects.toThrow(/changed/i)
  expect(released).toBe(true)
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
  await expect(acquireStorageWriter(binding)).rejects.toThrow('pending')
  await fs.unlink(join(shared, late))
  const corrupt: StorageMigrationHooks = { ...hooks, lockWindowsSnapshot: async () => ({
    check: async () => {
      if (JSON.parse(await fs.readFile(join(local, 'providers.json'), 'utf8')).providers.length === 2) {
        await fs.writeFile(join(root, child), 'alter')
      }
    },
    release: async () => {},
  }) }
  await expect(migrateStartupStorage({ ...fixtureData, hooks: corrupt })).rejects.toThrow(/changed|conflict/i)
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
  await fs.writeFile(join(root, child), 'child')
  expect((await migrateStartupStorage({ ...fixtureData, hooks })).state).toBe('ready')
  expect(JSON.parse(await fs.readFile(join(local, 'providers.json'), 'utf8')).providers).toHaveLength(2)
})

test.each(['child', 'WAL', 'receipt'])('a new %s during the final snapshot probe blocks acceptance', async change => {
  const fixtureData = await fixture()
  const { shared, binding, local } = fixtureData
  const file = change === 'child' ? join(shared, late)
    : change === 'WAL' ? join(local, 'db', 'scheduled-runs-v1.sqlite-wal') : join(history(local), 'pending.json')
  const lockWindowsSnapshot = async () => ({
    check: async () => {
      if (JSON.parse(await fs.readFile(join(local, 'providers.json'), 'utf8')).providers.length === 2) {
        await fs.writeFile(file, 'late bytes')
      }
    },
    release: async () => {},
  })
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, lockWindowsSnapshot } })).rejects.toThrow(/changed|sidecar/i)
  expect(await fs.readFile(file, 'utf8')).toBe('late bytes')
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
  await expect(acquireStorageWriter(binding)).rejects.toThrow('pending')
})

test('a child arriving while published files are verified keeps the import pending', async () => {
  const fixtureData = await fixture()
  const { root, shared, local, binding } = fixtureData
  const nativeStat = fs.lstat
  const statSpy = spyOn(fs, 'lstat').mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
    if (args[0] === join(root, child) && JSON.parse(await fs.readFile(join(local, 'providers.json'), 'utf8')).providers.length === 2) {
      await fs.writeFile(join(shared, late), 'late')
    }
    return nativeStat(...args)
  }) as typeof fs.lstat)
  try {
    await expect(migrateStartupStorage({ ...fixtureData, hooks })).rejects.toThrow(/changed/i)
  } finally {
    statSpy.mockRestore()
  }
  expect(await fs.readFile(join(shared, late), 'utf8')).toBe('late')
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
  await expect(acquireStorageWriter(binding)).rejects.toThrow('pending')
})

test.each(['staging', 'acceptance'])('split fences a provider index replaced during final %s checks', async phase => {
  const f = await fixture()
  const providers = join(f.local, 'providers.json')
  const trigger = phase === 'staging' ? join(history(f.local), 'providers-next.json') : join(f.shared, transcript)
  const replacement = '{"activeId":null,"providers":[],"extra":"parallel"}'
  const stat = fs.lstat
  let changed = false
  const probe = spyOn(fs, 'lstat').mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
    if (!changed && args[0] === trigger && await fs.exists(join(f.root, transcript))) {
      changed = true
      await fs.writeFile(providers, replacement)
    }
    return stat(...args)
  }) as typeof fs.lstat)
  try {
    await expect(migrateStartupStorage({ ...f, hooks })).rejects.toThrow(/changed/i)
  } finally { probe.mockRestore() }
  expect(changed).toBe(true)
  expect(await fs.readFile(providers, 'utf8')).toBe(replacement)
  expect(await fs.exists(join(history(f.local), 'accepted.json'))).toBe(false)
  await expect(acquireStorageWriter(f.binding)).rejects.toThrow('pending')
})

test('split never signs a replacement written immediately after publishing the pending receipt', async () => {
  const f = await fixture()
  const intent = join(history(f.local), 'pending.json')
  const replacement = '{"version":99,"replacement":true}'
  const rename = fs.rename
  const probe = spyOn(fs, 'rename').mockImplementation(async (source, target) => {
    await rename(source, target)
    if (target === intent) await fs.writeFile(intent, replacement)
  })
  try {
    await expect(migrateStartupStorage({ ...f, hooks })).rejects.toThrow(/changed/i)
  } finally { probe.mockRestore() }
  expect(await fs.readFile(intent, 'utf8')).toBe(replacement)
  expect(await fs.exists(join(history(f.local), 'accepted.json'))).toBe(false)
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
})

test.each(['provider index', 'published transcript', 'preserved preference'])('split detects an identical %s swapped before the destination lock', async kind => {
  const f = await fixture()
  const window = join(f.root, 'window-state.json')
  await fs.writeFile(window, '{"extra":"local"}')
  const target = kind === 'provider index' ? join(f.local, 'providers.json')
    : kind === 'published transcript' ? join(f.root, transcript) : window
  const lockWindowsSnapshot = async () => ({
    check: async (additional?: readonly string[]) => {
      if (!additional) return
      await fs.copyFile(target, target + '.other')
      await fs.rename(target + '.other', target)
    },
    release: async () => {},
  })
  await expect(migrateStartupStorage({ ...f, hooks: { ...hooks, lockWindowsSnapshot } })).rejects.toThrow(/changed/i)
  expect(await fs.exists(join(history(f.local), 'accepted.json'))).toBe(false)
  await expect(acquireStorageWriter(f.binding)).rejects.toThrow('pending')
  expect((await migrateStartupStorage({ ...f, hooks })).state).toBe('ready')
})

test('split refuses a saved provider snapshot changed just before its merge', async () => {
  const f = await fixture()
  const saved = join(history(f.local), 'local-providers.json')
  const file = join(f.local, 'providers.json')
  const before = await fs.readFile(file)
  const read = fs.readFile
  let changed = false
  const probe = spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
    if (!changed && args[0] === saved) {
      changed = true
      await fs.writeFile(saved, JSON.stringify({ ...JSON.parse(before.toString()), extension: 'new' }))
    }
    return read(...args)
  }) as typeof fs.readFile)
  try {
    await expect(migrateStartupStorage({ ...f, hooks })).rejects.toThrow(/changed/i)
  } finally { probe.mockRestore() }
  expect(changed).toBe(true)
  expect(await fs.readFile(file)).toEqual(before)
  expect(await fs.exists(join(history(f.local), 'accepted.json'))).toBe(false)
  await expect(acquireStorageWriter(f.binding)).rejects.toThrow('pending')
})

test('split refuses a provider receipt arriving after the initial recovery', async () => {
  const f = await fixture()
  const index = join(f.local, 'providers.json')
  const before = await fs.readFile(index)
  const receipt = index + '.pending'
  const permissions = { ...hooks.permissions!, preserve: async () => { await fs.writeFile(receipt, '{"version":999}') } }
  await expect(migrateStartupStorage({ ...f, hooks: { ...hooks, permissions } })).rejects.toThrow(/provider/i)
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
  await expect(migrateStartupStorage({ ...f, hooks })).rejects.toThrow(/provider/i)
  expect(await fs.readFile(index)).toEqual(before)
  expect(await fs.readFile(receipt, 'utf8')).toBe('{"version":999}')
  expect(await fs.exists(join(history(f.local), 'accepted.json'))).toBe(false)
})

test('split holds published and preserved destinations through acceptance or leaves the intent pending', async () => {
  const f = await fixture()
  const window = join(f.root, 'window-state.json')
  await fs.writeFile(window, '{"extra":"local"}')
  const locked: string[] = []
  let released = false
  const lockWindowsSnapshot = async () => ({
    check: async (additional?: readonly string[]) => {
      if (!additional) return
      locked.push(...additional)
      throw new Error('destination still in use')
    },
    release: async () => { released = true },
  })
  await expect(migrateStartupStorage({ ...f, hooks: { ...hooks, lockWindowsSnapshot } })).rejects.toThrow('destination still in use')
  expect(locked).toEqual(expect.arrayContaining([window, join(f.root, child), join(f.root, transcript), join(f.local, 'providers.json')]))
  expect(released).toBe(true)
  expect(await fs.exists(join(history(f.local), 'accepted.json'))).toBe(false)
  await expect(acquireStorageWriter(f.binding)).rejects.toThrow('pending')
  expect((await migrateStartupStorage({ ...f, hooks })).state).toBe('ready')
  expect(await fs.readFile(window, 'utf8')).toBe('{"extra":"local"}')
})

test.each(['publication', 'acceptance'])('a lost read handle at %s leaves a resumable intent', async phase => {
  const fixtureData = await fixture()
  let released = false
  let published = false
  const lockWindowsSnapshot = async () => ({
    check: async (targets?: readonly string[]) => {
      if (targets?.includes(join(fixtureData.local, 'providers.json'))) published = true
    },
    assertHeld: () => {
      if (phase === 'publication' || published) throw new Error('snapshot lost')
    },
    release: async () => { released = true },
  })
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, lockWindowsSnapshot } })).rejects.toThrow('snapshot lost')
  const index = JSON.parse(await fs.readFile(join(fixtureData.local, 'providers.json'), 'utf8'))
  expect(index.providers).toHaveLength(phase === 'publication' ? 1 : 2)
  expect(released).toBe(true)
  expect(await fs.exists(join(history(fixtureData.local), 'accepted.json'))).toBe(false)
  await expect(acquireStorageWriter(fixtureData.binding)).rejects.toThrow('pending')
  expect((await migrateStartupStorage({ ...fixtureData, hooks })).state).toBe('ready')
})

test.each(['source', 'target'])('a late %s ownership change blocks publication', async side => {
  const fixtureData = await fixture()
  const { root, shared, local } = fixtureData
  const marker = join(side === 'source' ? shared : root, 'app.json')
  const before = await fs.readFile(join(local, 'providers.json'))
  const permissions = { ...hooks.permissions!, preserve: async () => { await fs.writeFile(marker, '{"owner":"different"}') } }
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, permissions } })).rejects.toThrow(/changed|ownership/i)
  expect(await fs.readFile(marker, 'utf8')).toBe('{"owner":"different"}')
  expect(await fs.readFile(join(local, 'providers.json'))).toEqual(before)
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
  expect(await fs.exists(join(root, transcript))).toBe(false)
})

test('a changed published child during the last source check cannot get an accepted receipt', async () => {
  const fixtureData = await fixture()
  const { local, root, shared } = fixtureData
  const target = join(root, child)
  const lockWindowsSnapshot = async () => ({
    check: async () => {
      if (await fs.exists(target)) await fs.writeFile(target, 'alter')
    },
    release: async () => {},
  })
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, lockWindowsSnapshot } })).rejects.toThrow(/changed/i)
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
  expect(await fs.readFile(join(shared, child), 'utf8')).toBe('child')
  expect(await fs.readFile(target, 'utf8')).toBe('alter')
  await expect(migrateStartupStorage({ ...fixtureData, hooks })).rejects.toThrow(/conflict/i)
})

test('cancelling a split import leaves a resumable intent and releases the maintenance lock', async () => {
  const fixtureData = await fixture()
  const controller = new AbortController()
  const permissions = { ...hooks.permissions!, preserve: async () => controller.abort(new Error('cancelled snapshot')) }
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, signal: controller.signal, permissions } })).rejects.toThrow('cancelled snapshot')
  await expect(acquireStorageWriter(fixtureData.binding)).rejects.toThrow('pending')
  expect((await migrateStartupStorage({ ...fixtureData, hooks })).state).toBe('ready')
  await fs.writeFile(join(fixtureData.shared, 'projects', 'example', 'unrelated.jsonl'), 'new unrelated bytes')
  expect((await migrateStartupStorage({ ...fixtureData, hooks })).state).toBe('ready')
  await fs.writeFile(join(fixtureData.shared, late), 'late')
  await expect(migrateStartupStorage({ ...fixtureData, hooks })).rejects.toThrow(/changed after snapshot/)
  expect(await fs.exists(join(fixtureData.root, late))).toBe(false)
})

test.each(['pending', 'accepted'])('interruption after provider publication respects the %s receipt on restart', async phase => {
  const fixtureData = await fixture()
  const { local, shared, root, binding } = fixtureData
  const controller = new AbortController()
  const providers = join(local, 'providers.json')
  const interrupted: StorageMigrationHooks = {
    ...hooks, signal: controller.signal,
    lockWindowsSnapshot: async () => ({
      check: async () => {
        if (phase === 'pending' && JSON.parse(await fs.readFile(providers, 'utf8')).providers.length === 2) {
          controller.abort(new Error('cancelled after provider publication'))
        }
      },
      release: async () => {
        if (phase === 'accepted') throw new Error('interrupted after acceptance')
      },
    }),
  }
  await expect(migrateStartupStorage({ ...fixtureData, hooks: interrupted })).rejects.toThrow(
    phase === 'pending' ? 'cancelled after provider publication' : 'interrupted after acceptance',
  )
  expect(await fs.exists(join(history(local), phase + '.json'))).toBe(true)
  const published = await fs.readFile(providers, 'utf8')
  expect(JSON.parse(published).providers).toHaveLength(2)
  if (phase === 'pending') await expect(acquireStorageWriter(binding)).rejects.toThrow('pending')
  else await fs.unlink(join(root, child))
  expect((await migrateStartupStorage({ ...fixtureData, hooks })).state).toBe('ready')
  expect(await fs.readFile(providers, 'utf8')).toBe(published)
  expect(await fs.exists(join(root, child))).toBe(phase === 'pending')
  expect(await fs.readFile(join(shared, child), 'utf8')).toBe('child')
  const writer = await acquireStorageWriter(binding)
  await writer.release()
})

async function interruptAfterProviderPublication(profile: Awaited<ReturnType<typeof fixture>>) {
  const lockWindowsSnapshot = async () => ({
    check: async () => {
      const index = JSON.parse(await fs.readFile(join(profile.local, 'providers.json'), 'utf8'))
      if (index.providers.length === 2) throw new Error('interrupted after publication')
    },
    release: async () => {},
  })
  await expect(migrateStartupStorage({ ...profile, hooks: { ...hooks, lockWindowsSnapshot } }))
    .rejects.toThrow('interrupted after publication')
}

test.each([
  ['window-state.json', '{"x":0,"y":0,"width":640,"height":480,"maximized":false}'],
  ['terminal-config.json', '{"bash_path":null}'],
  ['appearance-state.json', '{"isDark":true,"followSystem":false,"background":"#000000","lightBackground":"#ffffff"}'],
])('a pending import verifies the already published %s on restart', async (name, bytes) => {
  const profile = await fixture()
  const source = join(profile.shared, name)
  const target = join(profile.root, name)
  await fs.writeFile(source, bytes)
  await interruptAfterProviderPublication(profile)
  expect(await fs.readFile(target, 'utf8')).toBe(bytes)
  const changed = bytes + '\n'
  await fs.writeFile(target, changed)
  const run = () => migrateStartupStorage({ ...profile, hooks })
  await expect(run()).rejects.toThrow(/changed|conflict/i)
  expect(await fs.exists(join(history(profile.local), 'accepted.json'))).toBe(false)
  await expect(acquireStorageWriter(profile.binding)).rejects.toThrow('pending')
  expect(await fs.readFile(target, 'utf8')).toBe(changed)
  expect(await fs.readFile(source, 'utf8')).toBe(bytes)
  await fs.writeFile(target, bytes)
  expect((await run()).state).toBe('ready')
  await fs.unlink(target)
  expect((await run()).state).toBe('ready')
  expect(await fs.exists(target)).toBe(false)
})

test('split refuses ambiguous, foreign and versioned UI state before recording an intent', async () => {
  const f = await fixture()
  const file = join(f.shared, 'window-state.json')
  for (const [bytes, reason] of [
    ['{"x":1,"x":2}', /Duplicate JSON key/],
    ['{"x":1,"x":', SyntaxError],
    ['{"foreign":true}', /Unproven legacy desktop state/],
    ['{"schemaVersion":2', SyntaxError],
    ['{"version":2}', /Unproven legacy desktop state/],
    [Buffer.from([0xff]), TypeError],
  ] as const) {
    const raw = typeof bytes === 'string' ? Buffer.from(bytes) : bytes
    await fs.writeFile(file, raw)
    await expect(migrateStartupStorage({ ...f, hooks })).rejects.toThrow(reason)
    expect(await fs.readFile(file)).toEqual(raw)
    expect(await fs.exists(join(history(f.local), 'pending.json'))).toBe(false)
    expect(await fs.exists(join(f.root, transcript))).toBe(false)
  }
})

test('split retains interrupted UI writes as evidence without claiming or publishing them', async () => {
  const f = await fixture()
  const run = () => migrateStartupStorage({ ...f, hooks })
  const directory = history(f.local)
  const window = join(f.root, 'window-state.json')
  const appearance = join(f.root, 'appearance-state.json')
  const local = '{"isDark":true,"followSystem":false,"background":"#000000","lightBackground":"#ffffff"}'
  await fs.writeFile(appearance, local)
  const damaged = { 'window-state.json': '{', 'appearance-state.json': '' }
  for (const [name, bytes] of Object.entries(damaged)) await fs.writeFile(join(f.shared, name), bytes)
  const sources = f.sources.filter(source => source.layout === 'desktop-state')
  await expect(prepareStorageMigration({ binding: f.binding, sources })).rejects.toThrow(SyntaxError)
  await interruptAfterProviderPublication(f)
  expect(await fs.exists(window)).toBe(false)
  const source = join(f.shared, 'window-state.json')
  await fs.appendFile(source, ' ')
  await expect(run()).rejects.toThrow(/changed after snapshot/)
  expect(await fs.exists(join(directory, 'accepted.json'))).toBe(false)
  await fs.writeFile(source, damaged['window-state.json'])
  expect((await run()).state).toBe('ready')
  expect(await fs.readFile(join(f.root, transcript), 'utf8')).toBe(original)
  expect(await fs.readFile(appearance, 'utf8')).toBe(local)
  expect(await fs.exists(window)).toBe(false)
  const regenerated = '{"x":1,"y":2,"width":1200,"height":800,"maximized":false}'
  await fs.writeFile(window, regenerated)
  expect((await run()).state).toBe('ready')
  expect(await fs.readFile(window, 'utf8')).toBe(regenerated)
  for (const [name, bytes] of Object.entries(damaged)) {
    expect(await fs.readFile(join(f.shared, name), 'utf8')).toBe(bytes)
    expect(await fs.readFile(join(directory, 'sources', name), 'utf8')).toBe(bytes)
  }
  await fs.appendFile(join(f.shared, 'appearance-state.json'), '{')
  await expect(run()).rejects.toThrow(/changed after snapshot/)
})

test('split preference retry distinguishes a BOM edit from the pending bytes and preserves the Local marker', async () => {
  const f = await fixture()
  const source = join(f.shared, 'window-state.json')
  const original = await fs.readFile(source)
  const target = join(f.root, 'window-state.json')
  await interruptAfterProviderPublication(f)
  const intent = join(history(f.local), 'pending.json')
  const receipt = await fs.readFile(intent)
  const changed = Buffer.concat([Buffer.from('\uFEFF'), original])
  await fs.writeFile(source, changed)
  const run = () => migrateStartupStorage({ ...f, hooks })
  await expect(run()).rejects.toThrow(/changed after snapshot/)
  expect(await fs.readFile(intent)).toEqual(receipt)
  expect(await fs.readFile(source)).toEqual(changed)
  expect(await fs.readFile(target)).toEqual(original)
  await fs.writeFile(source, original)
  const marker = join(f.root, 'app.json')
  const bytes = Buffer.from('\uFEFF' + JSON.stringify({ ...buildEchoFlowOwnershipMarker(), extra: '本机' }) + '\r\n')
  await fs.writeFile(marker, bytes)
  expect((await run()).state).toBe('ready')
  expect(await fs.readFile(marker)).toEqual(bytes)
  expect(await fs.readFile(join(history(f.local), 'accepted.json'))).toEqual(receipt)
})

test('a historical split preference version blocks pending adoption but keeps a prior acceptance read-only', async () => {
  const f = await fixture()
  await interruptAfterProviderPublication(f)
  const directory = history(f.local)
  const intent = join(directory, 'pending.json')
  const receipt = JSON.parse(await fs.readFile(intent, 'utf8'))
  const retained = join(directory, 'sources')
  const name = 'window-state.json'
  const original = JSON.parse(await fs.readFile(join(f.shared, name), 'utf8'))
  // Pre-upgrade receipts covered the complete raw inventory, including
  // versioned preferences that the current desktop cannot consume.
  const bytes = JSON.stringify({ ...original, version: 2 })
  for (const root of [f.shared, retained, f.root]) await fs.writeFile(join(root, name), bytes)
  const entries: [relative: string, size: number, digest: string][] = []
  for (const relative of (await fs.readdir(retained, { recursive: true })).sort()) {
    const file = join(retained, relative)
    const stat = await fs.stat(file)
    if (stat.isFile() && !relative.startsWith('projects')) entries.push([relative, stat.size, await hashFile(file)])
  }
  receipt.digest = createHash('sha256').update(JSON.stringify(entries)).digest('hex')
  const frozen = JSON.stringify(receipt)
  await fs.writeFile(intent, frozen)
  const run = () => migrateStartupStorage({ ...f, hooks })
  await expect(run()).rejects.toThrow(/legacy desktop state/i)
  expect(await fs.readFile(intent, 'utf8')).toBe(frozen)
  const accepted = join(directory, 'accepted.json')
  await fs.rename(intent, accepted)
  await fs.unlink(join(f.root, name))
  expect((await run()).state).toBe('ready')
  expect(await fs.exists(join(f.root, name))).toBe(false)
  expect(await fs.readFile(accepted, 'utf8')).toBe(frozen)
  await fs.appendFile(join(f.shared, name), '\n')
  await expect(run()).rejects.toThrow(/changed after snapshot/)
})

test('a pending import preserves the original desktop destination across interruption and retry', async () => {
  const profile = await fixture()
  const target = join(profile.root, 'window-state.json')
  const original = '{"x":0,"y":0,"width":800,"height":600,"maximized":true,"extra":1}'
  await fs.writeFile(target, original)
  await interruptAfterProviderPublication(profile)
  expect(await fs.readFile(target, 'utf8')).toBe(original)
  await fs.writeFile(target, original + ' ')
  await expect(migrateStartupStorage({ ...profile, hooks })).rejects.toThrow(/changed/i)
  expect(await fs.readFile(target, 'utf8')).toBe(original + ' ')
  await fs.writeFile(target, original)
  const retained = join(home, 'retained-window.json')
  await fs.rename(target, retained)
  await expect(migrateStartupStorage({ ...profile, hooks })).rejects.toThrow(/changed|conflict/i)
  expect(await fs.exists(target)).toBe(false)
  await fs.rename(retained, target)
  expect((await migrateStartupStorage({ ...profile, hooks })).state).toBe('ready')
  expect(await fs.readFile(target, 'utf8')).toBe(original)
  await fs.writeFile(target, original + '\n')
  expect((await migrateStartupStorage({ ...profile, hooks })).state).toBe('ready')
  expect(await fs.readFile(target, 'utf8')).toBe(original + '\n')
})

test('an original desktop destination changed during publication cannot be certified', async () => {
  const profile = await fixture()
  const target = join(profile.root, 'window-state.json')
  const original = await fs.readFile(join(profile.shared, 'window-state.json'), 'utf8')
  await fs.writeFile(target, original)
  const permissions = { ...hooks.permissions!, preserve: async () => { await fs.writeFile(target, original + ' ') } }
  await expect(migrateStartupStorage({ ...profile, hooks: { ...hooks, permissions } })).rejects.toThrow(/changed/i)
  expect(await fs.readFile(target, 'utf8')).toBe(original + ' ')
  await expect(acquireStorageWriter(profile.binding)).rejects.toThrow('pending')
})

test.each([1, 2])('an old v%i pending receipt cannot establish ownership of a different desktop destination', async version => {
  const profile = await fixture()
  await interruptAfterProviderPublication(profile)
  const intent = join(history(profile.local), 'pending.json')
  const { digest, provider, transcripts, sessions } = JSON.parse(await fs.readFile(intent, 'utf8'))
  const legacy = JSON.stringify({ version, digest, provider, ...(version === 2 ? { transcripts, sessions } : {}), extra: true })
  await fs.writeFile(intent, legacy)
  const target = join(profile.root, 'window-state.json')
  const bytes = await fs.readFile(target, 'utf8')
  await fs.writeFile(target, bytes + ' ')
  await expect(migrateStartupStorage({ ...profile, hooks })).rejects.toThrow(/changed|conflict/i)
  expect(await fs.readFile(intent, 'utf8')).toBe(legacy)
  expect(await fs.readFile(target, 'utf8')).toBe(bytes + ' ')
  await fs.writeFile(target, bytes)
  expect((await migrateStartupStorage({ ...profile, hooks })).state).toBe('ready')
  expect(JSON.parse(await fs.readFile(join(history(profile.local), 'accepted.json'), 'utf8')).extra).toBe(true)
})

test('v1 recovery preserves conflicting extensions and invalid UTF-8 without publishing', async () => {
  const profile = await fixture()
  await interruptAfterProviderPublication(profile)
  const intent = join(history(profile.local), 'pending.json')
  const { digest, provider } = JSON.parse(await fs.readFile(intent, 'utf8'))
  const legacy = { version: 1, digest, provider }
  const reserved = ['preservedDesktopState', 'transcripts', 'sessions']
  for (const bytes of [
    ...reserved.flatMap(key => ['external', []].map(value => Buffer.from(JSON.stringify({ ...legacy, [key]: value })))),
    Buffer.from(JSON.stringify({ ...legacy, extra: '\xff' }), 'latin1'),
  ]) {
    await fs.writeFile(intent, bytes)
    await expect(migrateStartupStorage({ ...profile, hooks })).rejects.toThrow()
    expect(await fs.readFile(intent)).toEqual(bytes)
    expect(await fs.exists(join(history(profile.local), 'accepted.json'))).toBe(false)
    await expect(acquireStorageWriter(profile.binding)).rejects.toThrow('pending')
  }
})

test.each(['pending', 'accepted'])('v1 %s is checked against retained session bytes without replay', async phase => {
  const fixtureData = await fixture()
  const { local, shared, root } = fixtureData
  const run = () => migrateStartupStorage({ ...fixtureData, hooks })
  if (phase === 'pending') {
    const permissions = { ...hooks.permissions!, preserve: async () => { throw new Error('interrupted') } }
    await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, permissions } })).rejects.toThrow('interrupted')
  } else {
    await run()
    await fs.unlink(join(root, child))
  }
  const file = join(history(local), phase + '.json')
  const { digest, provider } = JSON.parse(await fs.readFile(file, 'utf8'))
  const legacy = JSON.stringify({ version: 1, digest, provider })
  await fs.writeFile(file, legacy)
  await fs.writeFile(join(shared, late), 'only on source')
  await expect(run()).rejects.toThrow(/changed/i)
  expect(await fs.readFile(file, 'utf8')).toBe(legacy)
  expect(await fs.exists(join(root, late))).toBe(false)
  await fs.unlink(join(shared, late))
  expect((await run()).state).toBe('ready')
  if (phase === 'pending') {
    expect(JSON.parse(await fs.readFile(join(history(local), 'accepted.json'), 'utf8')).version).toBe(2)
  } else {
    expect(await fs.readFile(file, 'utf8')).toBe(legacy)
    expect(await fs.exists(join(root, child))).toBe(false)
  }
})

async function stageV1Pending(f: Awaited<ReturnType<typeof fixture>>) {
  const permissions = { ...hooks.permissions!, preserve: async () => { throw new Error('interrupted') } }
  await expect(migrateStartupStorage({ ...f, hooks: { ...hooks, permissions } })).rejects.toThrow('interrupted')
  const intent = join(history(f.local), 'pending.json')
  const { digest, provider } = JSON.parse(await fs.readFile(intent, 'utf8'))
  const legacy = JSON.stringify({ version: 1, digest, provider })
  await fs.writeFile(intent, legacy)
  return { intent, legacy }
}

test.each(['transcript', 'subagent', 'empty index'])('v1 pending checks indexed paths even when both copies are absent: %s', async kind => {
  const f = await fixture()
  const directory = history(f.local)
  const providers = await fs.readFile(join(f.local, 'providers.json'))
  if (kind === 'empty index') {
    for (const dir of [f.old, f.sibling]) {
      const db = new Database(join(dir, 'db', 'index-v1.sqlite'))
      try { db.exec('DELETE FROM sessions; DELETE FROM source_files') } finally { db.close() }
    }
  } else if (kind === 'subagent') {
    const db = new Database(join(f.old, 'db', 'index-v1.sqlite'))
    try {
      db.run(`INSERT INTO activity_sources (path, parent_session_id, project_path, is_subagent, size_bytes,
        mtime_ms, prefix_hash, parser_version, state, updated_at_ms) VALUES (?, ?, 'example', 1, 5, 1, '', 1, 'ready', 1)`,
        [join(f.shared, child), session])
    } finally { db.close() }
  }
  const { intent, legacy } = await stageV1Pending(f)
  const run = () => migrateStartupStorage({ ...f, hooks })
  if (kind === 'empty index') {
    expect((await run()).state).toBe('ready')
    expect(JSON.parse(await fs.readFile(join(directory, 'accepted.json'), 'utf8')).transcripts).toEqual([])
    expect(await fs.exists(join(f.root, transcript))).toBe(false)
    return
  }

  const missing = kind === 'transcript' ? join('projects', 'example') : child
  await fs.rename(join(f.shared, missing), join(home, 'saved-source'))
  await fs.rename(join(directory, 'sources', missing), join(home, 'saved-copy'))
  await expect(run()).rejects.toThrow(/indexed sessions changed/i)
  expect(await fs.readFile(intent, 'utf8')).toBe(legacy)
  expect(await fs.exists(join(directory, 'accepted.json'))).toBe(false)
  expect(await fs.readFile(join(f.local, 'providers.json'))).toEqual(providers)
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
  await expect(acquireStorageWriter(f.binding)).rejects.toThrow('pending')

  await fs.rename(join(home, 'saved-source'), join(f.shared, missing))
  await fs.rename(join(home, 'saved-copy'), join(directory, 'sources', missing))
  expect((await run()).state).toBe('ready')
  expect(await fs.readFile(join(f.root, child), 'utf8')).toBe('child')
})

test.each(['pending prefix', 'parent case', 'leaf case', 'case collision'])('v1 pending matches indexed workflow transcripts: %s', async kind => {
  const f = await fixture()
  const directory = history(f.local)
  const workflow = join('subagents', 'workflows', 'wf01')
  const relative = join('projects', 'example', session, workflow, 'agent-a1.jsonl')
  const source = join(f.shared, relative)
  const retained = join(directory, 'sources', relative)
  const partial = kind === 'pending prefix'
  const contents = original + (partial ? '{"type":"assistant"' : '')
  await fs.mkdir(dirname(source), { recursive: true })
  await fs.writeFile(source, contents)

  const parent = kind === 'parent case' ? session.toUpperCase() : session
  const name = kind === 'leaf case' || kind === 'case collision' ? 'agent-A1.jsonl' : 'agent-a1.jsonl'
  const indexed = join(f.shared, 'projects', 'example', parent, workflow, name)
  const db = new Database(join(f.old, 'db', 'index-v1.sqlite'))
  try {
    const insert = `INSERT INTO activity_sources (path, parent_session_id, project_path, is_subagent,
      size_bytes, mtime_ms, prefix_hash, indexed_bytes, parser_version, state, updated_at_ms)
      VALUES (?, ?, 'example', 1, ?, 1, '', ?, 1, ?, 1)`
    const prefix = Buffer.byteLength(original)
    db.run(insert, [indexed, parent, Buffer.byteLength(contents), prefix, partial ? 'pending' : 'ready'])
    if (kind === 'case collision') db.run(insert, [source, parent, prefix, prefix, 'ready'])
    if (partial) db.run(insert, [join(dirname(source), 'agent-unindexed.jsonl'), parent, 1, 0, 'pending'])
  } finally { db.close() }

  const { intent, legacy } = await stageV1Pending(f)
  const run = () => migrateStartupStorage({ ...f, hooks })
  if (kind === 'leaf case') {
    await fs.writeFile(retained, contents.replace('offline', 'altered'))
  } else if (kind !== 'case collision') {
    await fs.unlink(source)
    await fs.unlink(retained)
  }
  const expected = kind === 'case collision' ? /duplicate Windows snapshot path/i : /indexed sessions changed/i
  await expect(run()).rejects.toThrow(expected)
  expect(await fs.readFile(intent, 'utf8')).toBe(legacy)
  expect(await fs.exists(join(directory, 'accepted.json'))).toBe(false)
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
  await expect(assertNoPendingWindowsImport(f.binding)).rejects.toThrow(/pending/i)
  await expect(acquireStorageWriter(f.binding)).rejects.toThrow(/pending/i)
  if (kind === 'case collision') return

  if (kind !== 'leaf case') await fs.writeFile(source, contents)
  await fs.writeFile(retained, contents)
  expect((await run()).state).toBe('ready')
  expect(await fs.readFile(join(f.root, relative), 'utf8')).toBe(contents)
  expect(JSON.parse(await fs.readFile(join(directory, 'accepted.json'), 'utf8')).transcripts).toEqual([transcript])
})

test('a v1 receipt cannot treat missing retained sessions as an empty index', async () => {
  const fixtureData = await fixture()
  const { local, root, shared } = fixtureData
  const run = () => migrateStartupStorage({ ...fixtureData, hooks })
  await run()
  const file = join(history(local), 'accepted.json')
  const { digest, provider } = JSON.parse(await fs.readFile(file, 'utf8'))
  const legacy = JSON.stringify({ version: 1, digest, provider })
  await fs.writeFile(file, legacy)
  await fs.rename(join(history(local), 'sources', 'projects'), join(home, 'retained-projects'))
  await fs.unlink(join(root, child))
  await expect(run()).rejects.toThrow(/changed after snapshot/)
  expect(await fs.readFile(file, 'utf8')).toBe(legacy)
  expect(await fs.readFile(join(shared, child), 'utf8')).toBe('child')
  expect(await fs.exists(join(root, child))).toBe(false)
})

test('invalid, conflicting and future split receipts stop before any replay', async () => {
  const fixtureData = await fixture()
  const { local, root } = fixtureData
  const run = () => migrateStartupStorage({ ...fixtureData, hooks })
  await run()
  const file = join(history(local), 'accepted.json')
  const receipt = JSON.parse(await fs.readFile(file, 'utf8'))
  await fs.unlink(join(root, child))
  for (const bytes of [
    '{', JSON.stringify({ ...receipt, version: 999 }), JSON.stringify({ ...receipt, provider: '' }),
    JSON.stringify({ ...receipt, preservedDesktopState: [] }),
    JSON.stringify({ ...receipt, preservedDesktopState: { 'window-state.json': 'invalid' } }),
    JSON.stringify({ ...receipt, preservedDesktopState: { 'other.json': receipt.digest } }),
  ]) {
    await fs.writeFile(file, bytes)
    await expect(run()).rejects.toThrow()
    expect(await fs.readFile(file, 'utf8')).toBe(bytes)
  }
  await fs.writeFile(file, JSON.stringify(receipt))
  await fs.copyFile(file, join(history(local), 'pending.json'))
  await expect(run()).rejects.toThrow('Conflicting Windows snapshot receipts')
  expect(await fs.exists(join(root, child))).toBe(false)
})

test.each([1, 2])('a v%i pending receipt replaced while taking the source lock is never published', async version => {
  const fixtureData = await fixture()
  const { local, root, binding } = fixtureData
  const permissions = { ...hooks.permissions!, preserve: async () => { throw new Error('interrupted') } }
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, permissions } })).rejects.toThrow('interrupted')
  const intent = join(history(local), 'pending.json')
  const pending = JSON.parse(await fs.readFile(intent, 'utf8'))
  if (version === 1) await fs.writeFile(intent, JSON.stringify({ version, digest: pending.digest, provider: pending.provider }))
  const provider = await fs.readFile(join(local, 'providers.json'))
  const future = JSON.stringify({ ...pending, version: 999 })
  const lockWindowsSnapshot: StorageMigrationHooks['lockWindowsSnapshot'] = async (files, signal) => {
    await fs.writeFile(intent, future)
    return hooks.lockWindowsSnapshot!(files, signal)
  }
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, lockWindowsSnapshot } })).rejects.toThrow(/changed/i)
  expect(await fs.readFile(intent, 'utf8')).toBe(future)
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
  expect(await fs.readFile(join(local, 'providers.json'))).toEqual(provider)
  expect(await fs.exists(join(root, transcript))).toBe(false)
  await expect(acquireStorageWriter(binding)).rejects.toThrow('pending')
})

test.each(['pending', 'accepted'])('a new %s receipt during staging blocks the first publication', async phase => {
  const fixtureData = await fixture()
  const { local, root } = fixtureData
  const file = join(history(local), phase + '.json')
  const contents = '{"version":99}'
  const permissions = { ...hooks.permissions!, preserve: async () => { await fs.writeFile(file, contents) } }
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, permissions } })).rejects.toThrow(/changed|conflict/i)
  expect(await fs.readFile(file, 'utf8')).toBe(contents)
  expect(await fs.exists(join(root, transcript))).toBe(false)
  expect(JSON.parse(await fs.readFile(join(local, 'providers.json'), 'utf8')).providers).toHaveLength(1)
})

test('an indexed child tree without its main transcript cannot be accepted as empty', async () => {
  const fixtureData = await fixture()
  const { local, shared, root } = fixtureData
  const main = join(shared, transcript)
  await fs.rename(main, join(home, 'saved-main'))
  const run = () => migrateStartupStorage({ ...fixtureData, hooks })
  await expect(run()).rejects.toThrow(/missing.*transcript/i)
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
  expect(await fs.readFile(join(shared, child), 'utf8')).toBe('child')
  await fs.rename(join(home, 'saved-main'), main)
  expect((await run()).state).toBe('ready')
  expect(await fs.readFile(join(root, child), 'utf8')).toBe('child')
})

test('a stale index with no retained session accepts only while the indexed tree stays empty', async () => {
  const fixtureData = await fixture()
  const { root, shared, local } = fixtureData
  const run = () => migrateStartupStorage({ ...fixtureData, hooks })
  await fs.rename(join(shared, transcript), join(home, 'saved-main'))
  await fs.rename(dirname(join(shared, child)), join(home, 'saved-subagents'))
  expect((await run()).state).toBe('ready')
  const receipt = join(history(local), 'accepted.json')
  const originalReceipt = await fs.readFile(receipt, 'utf8')
  const accepted = JSON.parse(originalReceipt)
  expect(accepted.transcripts).toEqual([transcript])
  await fs.writeFile(receipt, JSON.stringify({ ...accepted, transcripts: [transcript, transcript] }))
  await expect(run()).rejects.toThrow(/receipt transcripts/)
  await fs.writeFile(receipt, originalReceipt)
  await fs.rename(join(home, 'saved-main'), join(shared, transcript))
  await expect(run()).rejects.toThrow(/changed after snapshot/)
  expect(await fs.exists(join(root, transcript))).toBe(false)
  expect(await fs.readFile(receipt, 'utf8')).toBe(originalReceipt)
})

test('an orphaned history cannot resurrect a deleted session when its receipt is missing', async () => {
  const fixtureData = await fixture()
  const { root, local } = fixtureData
  const run = () => migrateStartupStorage({ ...fixtureData, hooks })
  await run()
  await fs.unlink(join(root, transcript))
  await fs.rename(join(history(local), 'accepted.json'), join(home, 'saved-receipt'))
  await expect(run()).rejects.toThrow(/Missing Windows snapshot receipt/)
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, hasIndependentWindowsInstall: async () => true } }))
    .rejects.toThrow(/Missing Windows snapshot receipt/)
  expect(await fs.exists(join(root, transcript))).toBe(false)
})

test.each(['session', 'desktop state', 'task history', 'unrelated link'])('recovers only the interrupted publication link for %s', async kind => {
  const fixtureData = await fixture()
  const { root, shared, local, old, binding } = fixtureData
  const permissions = { ...hooks.permissions!, preserve: async () => { throw new Error('interrupted') } }
  await expect(migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, permissions } })).rejects.toThrow('interrupted')
  const relative = kind === 'task history' ? join('db', 'scheduled-runs-v1.sqlite') : kind === 'desktop state' ? 'window-state.json' : child
  const source = join(kind === 'task history' ? old : shared, relative)
  const target = join(kind === 'task history' ? local : root, relative)
  const digest = await hashFile(source)
  const { temporary } = await inspectStorageCopyLink(history(local), target, digest)
  await fs.mkdir(dirname(target), { recursive: true })
  await fs.copyFile(source, target)
  const link = kind === 'unrelated link' ? join(home, 'unrelated-link') : temporary
  await fs.link(target, link)
  const run = () => migrateStartupStorage({ ...fixtureData, hooks })
  if (kind === 'unrelated link') {
    await expect(run()).rejects.toThrow(/independent regular file/)
    await expect(acquireStorageWriter(binding)).rejects.toThrow('pending')
    expect(await hashFile(link)).toBe(digest)
  } else {
    expect((await run()).state).toBe('ready')
    expect(await fs.exists(temporary)).toBe(false)
    expect((await fs.lstat(target)).nlink).toBe(1)
  }
  expect(await hashFile(target)).toBe(digest)
  expect(await hashFile(source)).toBe(digest)
})

test.each(['before', 'after'])('a target WAL appearing %s task history publication prevents acceptance', async phase => {
  const fixtureData = await fixture()
  const { local, binding } = fixtureData
  const directory = join(local, 'db')
  const database = join(directory, 'scheduled-runs-v1.sqlite')
  const wal = database + '-wal'
  const inject = async () => {
    await fs.mkdir(directory, { recursive: true })
    await fs.writeFile(wal, 'unrelated WAL')
  }
  const changed: StorageMigrationHooks = {
    ...hooks,
    permissions: { ...hooks.permissions!, preserve: async () => { if (phase === 'before') await inject() } },
    lockWindowsSnapshot: async () => ({
      check: async () => { if (phase === 'after' && await fs.exists(database)) await inject() },
      release: async () => {},
    }),
  }
  await expect(migrateStartupStorage({ ...fixtureData, hooks: changed })).rejects.toThrow(/sidecar/i)
  expect(await fs.exists(database)).toBe(phase === 'after')
  expect(await fs.readFile(wal, 'utf8')).toBe('unrelated WAL')
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
  await expect(acquireStorageWriter(binding)).rejects.toThrow('pending')
  await fs.rename(wal, join(home, 'retained-wal'))
  expect((await migrateStartupStorage({ ...fixtureData, hooks })).state).toBe('ready')
})

test('two simultaneous imports cannot both publish or admit a sidecar', async () => {
  const fixtureData = await fixture()
  const { binding } = fixtureData
  const permissions = { ...hooks.permissions!, preserve: async () => {
    await expect(migrateStartupStorage({ ...fixtureData, hooks })).rejects.toThrow(/already running/)
    await expect(acquireStorageWriter(binding)).rejects.toThrow(/maintenance barrier/)
  } }
  expect((await migrateStartupStorage({ ...fixtureData, hooks: { ...hooks, permissions } })).state).toBe('ready')
  const writer = await acquireStorageWriter(binding)
  await writer.release()
})

test('a new desktop state file cannot be omitted when there was no initial desktop-state source', async () => {
  const fixtureData = await fixture()
  const { shared, binding, local } = fixtureData
  const window = join(shared, 'window-state.json')
  await fs.rename(window, join(home, 'saved-window'))
  const sources = await discoverHeadlessStorageSources(binding)
  const permissions = { ...hooks.permissions!, preserve: async () => { await fs.rename(join(home, 'saved-window'), window) } }
  await expect(migrateStartupStorage({ binding, sources, hooks: { ...hooks, permissions } })).rejects.toThrow(/changed during snapshot/)
  expect(await fs.exists(join(history(local), 'accepted.json'))).toBe(false)
})

test('independent installation defers a new split import but cannot mask a changed accepted snapshot', async () => {
  const f = await fixture()
  const run = (installed: boolean) => migrateStartupStorage({ ...f, hooks: { ...hooks, hasIndependentWindowsInstall: async () => installed } })
  const local = await fs.readFile(join(f.local, 'providers.json'))
  const originalProviders = await fs.readFile(join(f.old, 'providers.json'))
  expect((await run(true)).state).toBe('ready')
  expect(await fs.readFile(join(f.local, 'providers.json'))).toEqual(local)
  expect(await fs.readFile(join(f.old, 'providers.json'))).toEqual(originalProviders)
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
  expect((await run(false)).state).toBe('ready')
  expect(await fs.readFile(join(f.root, transcript), 'utf8')).toBe(original)
  await fs.appendFile(join(f.old, 'settings.json'), ' ')
  await expect(run(true)).rejects.toThrow(/changed after snapshot/)
  await fs.rename(f.sibling, join(home, 'retained-index'))
  const sources = await discoverHeadlessStorageSources(f.binding)
  await expect(migrateStartupStorage({
    binding: f.binding, sources, hooks: { ...hooks, hasIndependentWindowsInstall: async () => true },
  })).rejects.toThrow(/changed after snapshot/)
  expect(await fs.readFile(join(f.old, 'providers.json'))).toEqual(originalProviders)
})

test.each(['utf8', 'utf16le'] as const)('Windows split provider import accepts %s BOM in both indexes and legacy settings', async encoding => {
  const f = await fixture()
  const local = join(f.local, 'providers.json')
  const legacy = join(f.old, 'providers.json')
  const settings = join(f.old, 'settings.json')
  const encoded = (json: string) => Buffer.from('\uFEFF' + json, encoding)
  const localBytes = encoded((await fs.readFile(local, 'utf8')).replace('"extension":42', '"extension":9007199254740993'))
  const legacyBytes = encoded((await fs.readFile(legacy, 'utf8')).replace('"extension":42', '"extension":0.10000000000000001'))
  const settingsBytes = encoded(await fs.readFile(settings, 'utf8'))
  await fs.writeFile(local, localBytes)
  await fs.writeFile(legacy, legacyBytes)
  await fs.writeFile(settings, settingsBytes)

  const result = await migrateStartupStorage({ ...f, hooks })
  expect(result.state, result.issues.join('\n')).toBe('ready')
  const saved = await fs.readFile(local, 'utf8')
  const index = JSON.parse(saved)
  expect(index.activeId).toBe('active')
  expect(index.providers.map((p: { id: string }) => p.id)).toEqual(['active', 'older'])
  expect(saved).toContain('"extension": 9007199254740993')
  expect(saved).toContain('"extension": 0.10000000000000001')
  expect(await fs.readFile(join(history(f.local), 'local-providers.json'))).toEqual(localBytes)
  expect(await fs.readFile(legacy)).toEqual(legacyBytes)
  expect(await fs.readFile(settings)).toEqual(settingsBytes)
})

test('Windows split provider import rejects ambiguous settings before binding the snapshot', async () => {
  const f = await fixture()
  const settings = join(f.old, 'settings.json')
  const local = join(f.local, 'providers.json')
  const before = await fs.readFile(local)
  const original = await fs.readFile(settings)
  const ambiguous = '{"schemaVersion":2,"schemaVersion":1}'
  await fs.writeFile(settings, ambiguous)
  await expect(migrateStartupStorage({ ...f, hooks })).rejects.toThrow('Duplicate JSON key')
  expect(await fs.readFile(local)).toEqual(before)
  expect(await fs.readFile(settings, 'utf8')).toBe(ambiguous)
  expect(await fs.exists(join(history(f.local), 'pending.json'))).toBe(false)
  expect(await fs.exists(join(history(f.local), 'accepted.json'))).toBe(false)
  await fs.writeFile(settings, original)
  expect((await migrateStartupStorage({ ...f, hooks })).state).toBe('ready')
})

test('Windows imports indexed sessions once, keeps the selected provider and preserves the original namespaces', async () => {
  const f = await fixture()
  const run = () => migrateStartupStorage({ ...f, hooks })
  const writer = await acquireStorageWriter(f.binding)
  await expect(run()).rejects.toThrow('Active storage writer')
  await writer.release()
  const wal = join(f.sibling, 'db', 'index-v1.sqlite-wal')
  const before = await fs.readFile(wal)
  const result = await run()
  expect(result.state).toBe('ready')
  const providers = JSON.parse(await fs.readFile(join(f.local, 'providers.json'), 'utf8'))
  expect(providers.activeId).toBe('active')
  const runs = new Database(join(f.local, 'db', 'scheduled-runs-v1.sqlite'), { readonly: true })
  try { expect(runs.query('SELECT status FROM scheduled_runs').get()).toEqual({ status: 'completed' }) } finally { runs.close() }
  expect(providers.providers.map((p: { id: string }) => p.id)).toEqual(['active', 'older'])
  expect(providers.providers[1].extension).toBe(42)
  expect(await fs.readFile(join(f.local, 'settings.json'), 'utf8')).toBe('{"env":{"choice":"local"}}')
  expect(await fs.readFile(join(f.shared, 'settings.json'), 'utf8')).toBe('{"foreign":true}')
  expect(await fs.readFile(join(f.root, transcript), 'utf8')).toBe(original)
  expect(await fs.readFile(join(f.shared, transcript), 'utf8')).toBe(original)
  expect(await fs.readFile(join(f.root, 'projects', 'example', session, 'subagents', 'agent-1.jsonl'), 'utf8')).toBe('child')
  expect(await fs.exists(join(f.root, 'projects', 'example', 'unrelated.jsonl'))).toBe(false)
  expect(await fs.readFile(wal)).toEqual(before)
  expect(await fs.exists(join(f.shared, 'app.json'))).toBe(false)
  expect(await fs.exists(join(f.root, 'window-state.json'))).toBe(true)
  await fs.unlink(join(f.root, transcript))
  await fs.writeFile(join(f.local, 'providers.json'), '{"activeId":null,"providers":[]}')
  const host = await acquireStorageWriter(f.binding)
  try { expect((await run()).state).toBe('ready') } finally { await host.release() }
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
  expect(JSON.parse(await fs.readFile(join(f.local, 'providers.json'), 'utf8')).providers).toEqual([])
  await fs.appendFile(join(f.old, 'settings.json'), ' ')
  await expect(run()).rejects.toThrow(/changed/)
})

test.each([1, 2])('accepted Windows split v%i verifies the missing provider directory from history without replay', async version => {
  const f = await fixture()
  await migrateStartupStorage({ ...f, hooks })
  const file = join(history(f.local), 'accepted.json')
  const { digest, provider } = JSON.parse(await fs.readFile(file, 'utf8'))
  if (version === 1) await fs.writeFile(file, JSON.stringify({ version, digest, provider }))
  const receipt = await fs.readFile(file)
  const local = join(f.local, 'providers.json')
  const edited = '{"activeId":null,"providers":[]}'
  await fs.writeFile(local, edited)
  await fs.unlink(join(f.root, transcript))
  await fs.rename(f.old, join(home, 'retired-provider-index'))
  const sources = await discoverHeadlessStorageSources(f.binding)
  const restart = () => migrateStartupStorage({ binding: f.binding, sources, hooks })
  expect((await restart()).state).toBe('ready')

  for (const path of [
    join(history(f.local), 'sources', basename(f.old), 'settings.json'),
    join(f.sibling, 'db', 'index-v1.sqlite-wal'),
    join(f.shared, 'window-state.json'),
    join(f.shared, child),
  ]) {
    const before = await fs.readFile(path)
    await fs.appendFile(path, ' ')
    await expect(restart()).rejects.toThrow(/changed after snapshot/)
    await fs.writeFile(path, before)
  }
  expect((await restart()).state).toBe('ready')
  expect(await fs.exists(f.old)).toBe(false)
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
  expect(await fs.readFile(local, 'utf8')).toBe(edited)
  expect(await fs.readFile(file)).toEqual(receipt)
})

test('a lone Windows index cannot use an unfinished, foreign or unproven split import', async () => {
  const f = await fixture()
  await migrateStartupStorage({ ...f, hooks })
  await fs.rename(f.old, join(home, 'retired-provider-index'))
  const sources = await discoverHeadlessStorageSources(f.binding)
  const restart = () => migrateStartupStorage({ binding: f.binding, sources, hooks })
  const accepted = join(history(f.local), 'accepted.json')
  const pending = join(history(f.local), 'pending.json')
  const bytes = await fs.readFile(accepted)
  const { digest, sessions, transcripts } = JSON.parse(bytes.toString())
  await fs.writeFile(accepted, JSON.stringify({ version: 3, origin: 'shared', digest, sessions, transcripts }))
  await expect(restart()).rejects.toThrow(/source layout changed/)
  await fs.writeFile(accepted, bytes)
  await fs.rename(accepted, pending)
  await expect(restart()).rejects.toThrow(/pending/)
  await expect(acquireStorageWriter(f.binding)).rejects.toThrow(/pending/)
  await fs.rename(history(f.local), join(home, 'removed-history'))
  await expect(restart()).rejects.toThrow(/no provider-owned sibling/)
})

test.each(['pending', 'accepted'])('Windows snapshot (%s) cannot fall back to retiring a replacement shared subtree', async phase => {
  const f = await fixture()
  if (phase === 'pending') {
    const permissions = { ...hooks.permissions!, preserve: async () => { throw new Error('copy interrupted') } }
    await expect(migrateStartupStorage({ ...f, hooks: { ...hooks, permissions } })).rejects.toThrow('copy interrupted')
  } else {
    expect((await migrateStartupStorage({ ...f, hooks })).state).toBe('ready')
  }
  const local = await fs.readFile(join(f.local, 'providers.json'))
  await fs.rename(f.sibling, join(home, 'retained-sibling'))
  await fs.rename(f.old, join(home, 'retained-old'))
  await fs.mkdir(f.old)
  await fs.writeFile(join(f.old, 'providers.json'), local)
  await fs.writeFile(join(f.old, 'new.bin'), 'replacement')
  const sources = await discoverHeadlessStorageSources(f.binding)
  const cold = { ...hooks, assertQuiescent: async () => {} }
  let result = await migrateStartupStorage({ binding: f.binding, sources, hooks: cold })
  if (result.state === 'validation-required') result = await completeStorageMigration(f.binding, result.id!, cold)
  expect(result.state, result.issues.join('\n')).toBe('blocked')
  expect(result.issues.join('\n')).toContain('Windows legacy storage changed after snapshot')
  expect(await fs.readFile(join(f.local, 'providers.json'))).toEqual(local)
  expect(await fs.exists(join(f.local, 'new.bin'))).toBe(false)
  expect(await fs.readFile(join(f.old, 'new.bin'), 'utf8')).toBe('replacement')
  expect(await fs.readFile(join(f.old, 'providers.json'))).toEqual(local)
})

test.each(['provider', 'transcript', 'future', 'link', 'other root', 'extra source'])('Windows split snapshot refuses %s conflicts', async conflict => {
  const f = await fixture(conflict !== 'other root' && conflict !== 'extra source')
  if (conflict === 'provider') {
    const file = join(f.old, 'providers.json')
    const provider = JSON.parse(await fs.readFile(file, 'utf8'))
    provider.providers[0].id = 'active'
    await fs.writeFile(file, JSON.stringify(provider))
  }
  if (conflict === 'transcript') {
    await fs.mkdir(join(f.root, 'projects', 'example'), { recursive: true })
    await fs.writeFile(join(f.root, transcript), 'different')
  }
  if (conflict === 'future') await fs.writeFile(join(f.old, 'settings.json'), '{"schemaVersion":999}')
  if (conflict === 'link') {
    await fs.rename(join(f.sibling, 'db'), join(home, 'renamed'))
    await fs.symlink(join(home, 'renamed'), join(f.sibling, 'db'), 'junction')
  }
  if (conflict === 'other root') process.env.LOCALAPPDATA = join(home, 'other')
  if (conflict === 'extra source') {
    const directory = join(home, 'extra')
    await fs.mkdir(directory)
    await fs.writeFile(join(directory, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
    f.sources.push({ directory, markerRoot: directory })
  }
  const originalProvider = await fs.readFile(join(f.local, 'providers.json'))
  const run = () => migrateStartupStorage({ ...f, hooks })
  if (conflict === 'other root' || conflict === 'extra source') expect((await run()).issues).toContain('full Windows move unavailable')
  else await expect(run()).rejects.toThrow(/conflict|schema|link/i)
  expect(await fs.readFile(join(f.local, 'providers.json'))).toEqual(originalProvider)
  expect(await fs.readFile(join(f.shared, transcript), 'utf8')).toBe(original)
  if (conflict === 'transcript') expect(await fs.readFile(join(f.root, transcript), 'utf8')).toBe('different')
})

test.each(['absent', 'present'])('Windows resumes a stopped snapshot without granting a writer or replaying an accepted import (independent install %s)', async evidence => {
  const f = await fixture()
  const permissions = { ...hooks.permissions!, preserve: async () => { throw new Error('copy interrupted') } }
  await expect(migrateStartupStorage({ ...f, hooks: { ...hooks, permissions } })).rejects.toThrow('copy interrupted')
  await expect(assertNoPendingWindowsImport(f.binding)).rejects.toThrow('Windows profile import is pending')
  await expect(acquireStorageWriter(f.binding)).rejects.toThrow('pending')
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
  const resumed = await migrateStartupStorage({ ...f, hooks: { ...hooks, hasIndependentWindowsInstall: async () => evidence === 'present' } })
  expect(resumed.state).toBe('ready')
  expect(await fs.readFile(join(f.root, transcript), 'utf8')).toBe(original)
})

test('Windows rejects a similar historical database with extra columns and retains all originals', async () => {
  const f = await fixture()
  const database = new Database(join(f.old, 'db', 'index-v1.sqlite'))
  try { database.exec('ALTER TABLE sessions ADD COLUMN unknown_extension TEXT') } finally { database.close() }
  await expect(migrateStartupStorage({ ...f, hooks })).rejects.toThrow(/database schema/)
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
  expect(await fs.readFile(join(f.shared, transcript), 'utf8')).toBe(original)
})

test('Windows does not combine a scheduled history database with an unrelated target WAL', async () => {
  const f = await fixture()
  await fs.mkdir(join(f.local, 'db'))
  const wal = join(f.local, 'db', 'scheduled-runs-v1.sqlite-wal')
  await fs.writeFile(wal, 'target')
  await expect(migrateStartupStorage({ ...f, hooks })).rejects.toThrow(/task history sidecar/)
  expect(await fs.readFile(wal, 'utf8')).toBe('target')
  expect(await fs.exists(join(f.root, transcript))).toBe(false)
})
